import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { supabase } from '../supabaseClient';
import { useLeague } from '../context/LeagueContext';
import { isYahooLeagueId, toEspnLeagueId } from '../utils/platformIds';
import { isSleeperCommissioner } from '../utils/leagueMembership';
import { claimableTeams } from '../utils/teamIdentity';
import {
    rememberYahooReturn,
    findMyYahooTeam,
    loadEspnTeams,
    saveEspnCookies,
    fetchLeagueClaims,
    claimTeam,
} from '../utils/leagueJoin';
import TeamPicker from '../components/TeamPicker';
import { startYahooConnect } from '../utils/authFetch';
import styles from './Invite.module.css';

const PLATFORM_LABEL = { sleeper: 'Sleeper', yahoo: 'Yahoo', espn: 'ESPN' };

export default function Invite() {
    const { league_id } = useParams();
    const navigate = useNavigate();
    const { loadLeagueContext, switchActiveLeague } = useLeague();

    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    // { name, platform, platformId }. The platform is read from the league's
    // own record, never guessed from the id: an ESPN id is a bare number, the
    // same shape as a Sleeper id, and guessing sent ESPN invites to Sleeper --
    // which checked the invitee against whatever unrelated Sleeper league
    // happened to share the number.
    const [league, setLeague] = useState(null);
    const [currentUser, setCurrentUser] = useState(null);

    const [pageError, setPageError] = useState(null);
    const [formError, setFormError] = useState(null);

    // Sleeper
    const [sleeperUsername, setSleeperUsername] = useState('');
    // Yahoo: idle | checking | found | not_linked | not_member | error
    const [yahoo, setYahoo] = useState({ status: 'idle', team: null });
    // ESPN: idle | loading | ok | private | error
    const [espn, setEspn] = useState({ status: 'idle', teams: [], mine: null, message: null });
    const [selectedTeam, setSelectedTeam] = useState(null);
    // Only filled in for a private ESPN league, and only saved once they join.
    const [espnCookies, setEspnCookies] = useState({ swid: '', espn_s2: '' });

    useEffect(() => {
        const initInvite = async () => {
            setLoading(true);
            try {
                const { data: row, error: leagueErr } = await supabase
                    .from('leagues')
                    .select('league_name, sleeper_league_id, platform')
                    .eq('id', league_id)
                    .single();

                if (leagueErr || !row) {
                    setPageError("Invalid or expired invite link.");
                    return;
                }

                // Rows from before the platform column was filled in can only
                // be Sleeper or Yahoo -- ESPN support arrived with it -- and
                // Yahoo's keys are self-describing.
                const platform = row.platform
                    || (isYahooLeagueId(row.sleeper_league_id) ? 'yahoo' : 'sleeper');

                setLeague({ name: row.league_name, platform, platformId: row.sleeper_league_id });

                // getUser(), not getSession(): a server-side check, so a stale
                // local token for a deleted account can't get as far as an insert.
                const { data: { user }, error: authErr } = await supabase.auth.getUser();
                if (user && !authErr) {
                    setCurrentUser(user);
                } else {
                    await supabase.auth.signOut();
                    setCurrentUser(null);
                }
            } catch (err) {
                console.error("Couldn't load the invite:", err);
                setPageError("An error occurred loading the invite.");
            } finally {
                setLoading(false);
            }
        };
        initInvite();
    }, [league_id]);

    // ---- Yahoo: OAuth proves who they are; Yahoo names their team. ----
    const checkYahoo = useCallback(async () => {
        if (!currentUser || !league) return;
        setFormError(null);
        setYahoo({ status: 'checking', team: null });
        setYahoo(await findMyYahooTeam(currentUser.id, league.platformId));
    }, [currentUser, league]);

    // ---- ESPN: a SWID names their team; otherwise they pick it. ----
    const loadEspn = useCallback(async (cookies = {}) => {
        if (!currentUser || !league) return;
        setFormError(null);
        setEspn(prev => ({ ...prev, status: 'loading' }));

        const result = await loadEspnTeams(toEspnLeagueId(league.platformId), currentUser.id, cookies);
        if (result.status !== 'ok') {
            setEspn({ status: result.status, teams: [], mine: null, message: result.message || null });
            return;
        }

        const claims = await fetchLeagueClaims(league_id);
        const teams = claimableTeams(result.rosters, claims, currentUser.id);
        const mine = result.mine
            ? teams.find(t => t.rosterId === String(result.mine.roster_id)) || null
            : null;

        setEspn({ status: 'ok', teams, mine, message: null });
        setSelectedTeam(mine);
    }, [currentUser, league, league_id]);

    useEffect(() => {
        if (!currentUser || !league) return;
        if (league.platform === 'yahoo') checkYahoo();
        if (league.platform === 'espn') loadEspn();
    }, [currentUser, league, checkYahoo, loadEspn]);

    const handleLoginRedirect = () => {
        // Breadcrumb so Login/Signup sends them back here afterwards.
        localStorage.setItem('returnUrl', window.location.pathname);
        navigate('/login');
    };

    const connectYahoo = async () => {
        // Yahoo always returns to Add League; this tells Add League to send
        // them straight back to this invite instead of leaving them there.
        rememberYahooReturn(`/invite/${league_id}`);
        setFormError(null);
        try {
            await startYahooConnect();
        } catch (err) {
            setFormError(err.message);
        }
    };

    // Every platform ends here: one membership row naming the team.
    const finishJoin = async ({ teamName, isCommissioner = false, cookiesToSave = null }) => {
        setBusy(true);
        setFormError(null);
        try {
            await claimTeam({
                userId: currentUser.id,
                dbLeagueId: league_id,
                platform: league.platform,
                teamName,
                isCommissioner,
            });
            if (cookiesToSave) await saveEspnCookies(currentUser.id, cookiesToSave);

            await loadLeagueContext(currentUser.id, league_id);
            await switchActiveLeague(league_id);
            navigate('/');
        } catch (err) {
            setFormError(err.message || "Couldn't join the league.");
            setBusy(false);
        }
    };

    const joinSleeper = async () => {
        const username = sleeperUsername.trim();
        if (!username) {
            setFormError("Please enter your Sleeper username.");
            return;
        }

        setBusy(true);
        setFormError(null);
        try {
            const userRes = await fetch(`https://api.sleeper.app/v1/user/${encodeURIComponent(username)}`);
            const sleeperUser = await userRes.json().catch(() => null);
            if (!userRes.ok || !sleeperUser?.user_id) {
                throw new Error("Sleeper user not found. Please check your spelling.");
            }

            const leagueUsersRes = await fetch(`https://api.sleeper.app/v1/league/${league.platformId}/users`);
            const leagueUsers = await leagueUsersRes.json().catch(() => null);
            if (!leagueUsersRes.ok || !Array.isArray(leagueUsers)) {
                throw new Error("Could not verify league members with Sleeper.");
            }

            const matchedUser = leagueUsers.find(u => u.user_id === sleeperUser.user_id);
            if (!matchedUser) {
                throw new Error(`The username "${username}" is not a member of ${league.name}.`);
            }

            setBusy(false);
            await finishJoin({
                teamName: matchedUser.metadata?.team_name || matchedUser.display_name,
                isCommissioner: isSleeperCommissioner(matchedUser),
            });
        } catch (err) {
            setFormError(err.message);
            setBusy(false);
        }
    };

    const findEspnTeamWithCookies = async () => {
        const swid = espnCookies.swid.trim();
        const espn_s2 = espnCookies.espn_s2.trim();
        if (!swid || !espn_s2) {
            setFormError("Both SWID and espn_s2 are needed for a private ESPN league.");
            return;
        }
        await loadEspn({ swid, espn_s2 });
    };

    // ---------------------------------------------------------------- render

    if (pageError) {
        return (
            <div className={styles.container}>
                <div className={styles.glassBox}>
                    <i className="material-icons" style={{ fontSize: '48px', color: '#ef4444' }}>error_outline</i>
                    <h2 style={{ color: '#f8fafc' }}>Invite Error</h2>
                    <p style={{ color: '#94a3b8' }}>{pageError}</p>
                    <button className={styles.goldBtn} onClick={() => navigate('/')}>Go Home</button>
                </div>
            </div>
        );
    }

    if (loading) {
        return (
            <div className={styles.container}>
                <div className={styles.glassBox}>
                    <h2 style={{ color: '#eebf1c', textTransform: 'uppercase', letterSpacing: '2px' }}>Loading Invite...</h2>
                </div>
            </div>
        );
    }

    const platformName = PLATFORM_LABEL[league.platform] || 'your platform';
    const enteredCookies = espnCookies.swid.trim() && espnCookies.espn_s2.trim()
        ? { swid: espnCookies.swid.trim(), espn_s2: espnCookies.espn_s2.trim() }
        : null;

    const renderSleeper = () => (
        <div className={styles.formGroup}>
            <p className={styles.instructions}>Verify your identity to claim your team:</p>
            <input
                type="text"
                className={styles.inputField}
                placeholder="Sleeper Username"
                value={sleeperUsername}
                onChange={(e) => setSleeperUsername(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && joinSleeper()}
            />
            <button className={styles.goldBtn} onClick={joinSleeper} disabled={busy}>
                {busy ? 'Verifying...' : 'Verify & Join'}
            </button>
        </div>
    );

    const renderYahoo = () => {
        switch (yahoo.status) {
            case 'found':
                return (
                    <div className={styles.formGroup}>
                        <p className={styles.instructions}>
                            Your Yahoo account manages <strong className={styles.teamName}>{yahoo.team.teamName}</strong>.
                        </p>
                        <button
                            className={styles.goldBtn}
                            disabled={busy}
                            onClick={() => finishJoin({ teamName: yahoo.team.teamName, isCommissioner: yahoo.team.isCommissioner })}
                        >
                            {busy ? 'Joining...' : `Join as ${yahoo.team.teamName}`}
                        </button>
                    </div>
                );
            case 'not_linked':
                return (
                    <div className={styles.formGroup}>
                        <p className={styles.instructions}>
                            This is a Yahoo league. Connect your Yahoo account and we&rsquo;ll find your team for you.
                        </p>
                        <button className={styles.goldBtn} onClick={connectYahoo}>Connect Yahoo</button>
                    </div>
                );
            case 'not_member':
                return (
                    <div className={styles.formGroup}>
                        <div className={styles.errorBox}>
                            Your connected Yahoo account doesn&rsquo;t have a team in {league.name}.
                        </div>
                        <p className={styles.helpText}>
                            If you play on a different Yahoo account, connect that one instead.
                        </p>
                        <button className={styles.goldBtn} onClick={connectYahoo}>Connect a Different Yahoo Account</button>
                    </div>
                );
            case 'error':
                return (
                    <div className={styles.formGroup}>
                        <div className={styles.errorBox}>Couldn&rsquo;t reach Yahoo just now.</div>
                        <button className={styles.goldBtn} onClick={checkYahoo}>Try Again</button>
                    </div>
                );
            default:
                return <p className={styles.instructions}>Finding your team on Yahoo&hellip;</p>;
        }
    };

    const renderEspn = () => {
        if (espn.status === 'private') {
            return (
                <div className={styles.formGroup}>
                    <p className={styles.instructions}>
                        This ESPN league is private, so ESPN needs your login cookies before it will show us the league.
                    </p>
                    <input
                        type="text"
                        className={styles.inputField}
                        placeholder="SWID"
                        value={espnCookies.swid}
                        onChange={(e) => setEspnCookies(c => ({ ...c, swid: e.target.value }))}
                    />
                    <input
                        type="text"
                        className={styles.inputField}
                        placeholder="espn_s2"
                        value={espnCookies.espn_s2}
                        onChange={(e) => setEspnCookies(c => ({ ...c, espn_s2: e.target.value }))}
                    />
                    <p className={styles.helpText}>
                        On a computer, sign in at espn.com, open your browser&rsquo;s developer tools, and copy
                        both values from Application &rarr; Cookies.
                    </p>
                    <button className={styles.goldBtn} onClick={findEspnTeamWithCookies} disabled={busy}>
                        Find My Team
                    </button>
                </div>
            );
        }

        if (espn.status === 'error') {
            return (
                <div className={styles.formGroup}>
                    <div className={styles.errorBox}>{espn.message || "Couldn't load this league from ESPN."}</div>
                    <button className={styles.goldBtn} onClick={() => loadEspn(enteredCookies || {})}>Try Again</button>
                </div>
            );
        }

        if (espn.status !== 'ok') {
            return <p className={styles.instructions}>Loading the league&rsquo;s teams from ESPN&hellip;</p>;
        }

        // A SWID identified them: no picking needed.
        if (espn.mine) {
            return (
                <div className={styles.formGroup}>
                    <p className={styles.instructions}>
                        Your ESPN account manages <strong className={styles.teamName}>{espn.mine.teamName}</strong>.
                    </p>
                    <button
                        className={styles.goldBtn}
                        disabled={busy}
                        onClick={() => finishJoin({ teamName: espn.mine.teamName, cookiesToSave: enteredCookies })}
                    >
                        {busy ? 'Joining...' : `Join as ${espn.mine.teamName}`}
                    </button>
                </div>
            );
        }

        return (
            <div className={styles.formGroup}>
                <p className={styles.instructions}>Which team is yours?</p>
                <TeamPicker
                    teams={espn.teams}
                    selectedRosterId={selectedTeam?.rosterId}
                    onSelect={setSelectedTeam}
                    disabled={busy}
                />
                <button
                    className={styles.goldBtn}
                    disabled={busy || !selectedTeam}
                    onClick={() => finishJoin({ teamName: selectedTeam.teamName, cookiesToSave: enteredCookies })}
                >
                    {busy ? 'Joining...' : selectedTeam ? `Join as ${selectedTeam.teamName}` : 'Pick Your Team'}
                </button>
            </div>
        );
    };

    return (
        <div className={styles.container}>
            <div className={styles.glassBox}>
                <i className="material-icons" style={{ fontSize: '64px', color: '#eebf1c', marginBottom: '15px' }}>mark_email_read</i>
                <h1 className={styles.title}>You've been invited!</h1>
                <p className={styles.subtitle}>Join <strong>{league.name}</strong> on Huddle.</p>
                <p className={styles.platformTag}>{platformName} league</p>

                {formError && <div className={styles.errorBox}>{formError}</div>}

                {currentUser ? (
                    league.platform === 'yahoo' ? renderYahoo()
                        : league.platform === 'espn' ? renderEspn()
                        : renderSleeper()
                ) : (
                    <div className={styles.formGroup}>
                        <p className={styles.instructions} style={{ marginBottom: '15px' }}>
                            You need a Huddle account to accept this invite.
                        </p>
                        <button className={styles.goldBtn} onClick={handleLoginRedirect}>
                            Log in / Sign up to Claim
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
