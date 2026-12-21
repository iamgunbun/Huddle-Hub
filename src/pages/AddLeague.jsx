import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { takeYahooReturn, fetchStoredEspnSwid } from '../utils/leagueJoin';
import { startYahooConnect, postAsUser } from '../utils/authFetch';
import { nflSeasonForDate } from '../utils/seasonRollover';
import { supabase } from '../supabaseClient';
import { useLeague } from '../context/LeagueContext';
import { fetchAndNormalizeESPNLeague } from '../utils/espnService';
import { parseEspnLeagueRosters } from '../utils/espnParsers';
import { parseYahooOwnTeams } from '../utils/yahooHistory';
import { findSleeperLeagueUser, isSleeperCommissioner, teamClaimKey } from '../utils/leagueMembership';
import { findEspnTeamBySwid, claimableTeams } from '../utils/teamIdentity';
import TeamPicker from '../components/TeamPicker';
import styles from './AddLeague.module.css';
import { resolveImageSrc, onImageError } from '../utils/imageFallback';

export default function AddLeague() {
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const { loadLeagueContext, isPremium, leagueCount, setShowPremiumModal } = useLeague();
    
    const [activeTab, setActiveTab] = useState('sleeper');
    
    // Sleeper State
    const [sleeperUsername, setSleeperUsername] = useState('');
    
    // Yahoo State
    const [isYahooLinked, setIsYahooLinked] = useState(false);
    
    // ESPN State
    const [espnLeagueId, setEspnLeagueId] = useState('');
    const [espnS2, setEspnS2] = useState('');
    const [swid, setSwid] = useState('');
    const [showPrivateFields, setShowPrivateFields] = useState(false);
    const [espnLinkCopied, setEspnLinkCopied] = useState(false);
    // The team picked from a found ESPN league when no SWID identified it.
    const [espnPick, setEspnPick] = useState(null);

    // UI States
    const [loading, setLoading] = useState(false);
    const [errorMsg, setErrorMsg] = useState(null);
    const [foundLeagues, setFoundLeagues] = useState([]);

    // The NFL season, not the calendar year: on January 1st the calendar
    // flips mid-playoffs and a search for "2027" would find nobody's league.
    const currentYear = nflSeasonForDate();

    useEffect(() => {
        if (searchParams.get('linked') === 'yahoo') {
            // Yahoo always sends people back here, even when they started
            // connecting from a league invite. If they did, carry on where
            // they actually were -- their team is waiting on the invite.
            const backToInvite = takeYahooReturn();
            if (backToInvite) {
                navigate(backToInvite, { replace: true });
                return;
            }
            setActiveTab('yahoo');
            setIsYahooLinked(true);
        } else if (searchParams.get('integration') === 'failed') {
            setActiveTab('yahoo');
            setErrorMsg(searchParams.get('reason') || 'Yahoo integration failed.');
        } else if (searchParams.get('tab') === 'espn') {
            // Where the "copy link to finish on a computer" button below sends
            // someone back to -- lands them straight on this tab instead of
            // making them re-select it.
            setActiveTab('espn');
        }
    }, [searchParams, navigate]);

    const searchSleeper = async (e) => {
        e.preventDefault();
        if (!sleeperUsername.trim()) return;
        setLoading(true);
        setErrorMsg(null);
        setFoundLeagues([]);

        try {
            const userRes = await fetch(`https://api.sleeper.app/v1/user/${sleeperUsername.trim()}`);
            if (!userRes.ok) throw new Error("Could not find Sleeper user.");
            const userData = await userRes.json();
            if (!userData || !userData.user_id) throw new Error("Invalid Sleeper username.");

            const leaguesFor = async (season) => {
                const res = await fetch(`https://api.sleeper.app/v1/user/${userData.user_id}/leagues/nfl/${season}`);
                if (!res.ok) throw new Error("Could not fetch Sleeper leagues.");
                return (await res.json()) || [];
            };
            // In the offseason the new season only has leagues that have
            // already renewed; until theirs has, last season's is current.
            let leaguesData = await leaguesFor(currentYear);
            if (!leaguesData.length) leaguesData = await leaguesFor(currentYear - 1);

            if (!leaguesData.length) {
                throw new Error(`No active leagues found for ${currentYear}.`);
            }

            const formattedLeagues = leaguesData.map(l => ({
                id: String(l.league_id),
                name: l.name,
                avatar: l.avatar ? `https://sleepercdn.com/avatars/thumbs/${l.avatar}` : '/fallback.png',
                platform: 'sleeper',
                managerName: userData.display_name, // Captures precise username for user_leagues insert
                sleeperUserId: userData.user_id // Identifies the account exactly when reading commissioner status
            }));

            setFoundLeagues(formattedLeagues);
        } catch (err) {
            setErrorMsg(err.message);
        } finally {
            setLoading(false);
        }
    };

    // Sleeper has no "my team" endpoint -- every member comes back the same --
    // so the account is found by its own user id, which is exact.
    //
    // This is also the membership check. The invite flow always verified that
    // the named account is genuinely in the league; connecting directly did not,
    // so anyone could type a league they had no part in and attach themselves
    // to it. Both paths now ask Sleeper the same question.
    const findMeInSleeperLeague = async (league) => {
        const res = await fetch(`https://api.sleeper.app/v1/league/${league.id}/users`);
        if (!res.ok) throw new Error("Could not verify league members with Sleeper. Try again in a moment.");

        const users = await res.json();
        const me = findSleeperLeagueUser(users, { userId: league.sleeperUserId, teamName: league.managerName });
        if (!me) {
            throw new Error(`"${league.managerName}" is not a member of ${league.name}.`);
        }
        return me;
    };

    // Whether a league is private is decided by whether cookies were actually
    // entered, not a separate toggle -- one fewer thing to get wrong.
    const searchESPN = async (e) => {
        e.preventDefault();
        if (!espnLeagueId.trim()) return;
        setLoading(true);
        setErrorMsg(null);
        setFoundLeagues([]);
        setEspnPick(null);

        try {
            const hasCookies = !!(espnS2.trim() && swid.trim());
            const cookies = hasCookies ? { espn_s2: espnS2.trim(), swid: swid.trim() } : {};
            const normalized = await fetchAndNormalizeESPNLeague(espnLeagueId, cookies);

            if (!normalized) {
                throw new Error("Could not locate ESPN league. Verify the ID and try again.");
            }

            // Which of the league's teams is theirs. ESPN never says on its
            // own -- this used to fall back to the LEAGUE's name, which then
            // stood in as everyone's team, so the second person to connect an
            // ESPN league was refused as "already connected by another
            // account". A SWID (typed in here or saved from an earlier
            // private league) names the team exactly; without one, they pick.
            const { data: { session } } = await supabase.auth.getSession();
            const knownSwid = cookies.swid
                || await fetchStoredEspnSwid(session?.user?.id).catch(() => null);
            const { rosters } = parseEspnLeagueRosters(normalized.raw_espn, { resolvedSwid: knownSwid });
            const mine = findEspnTeamBySwid(rosters, knownSwid);

            setFoundLeagues([{
                id: normalized.id,
                name: normalized.name,
                avatar: normalized.avatar,
                platform: 'espn',
                cookies: hasCookies ? cookies : null,
                managerName: mine?.team_name || null,
                teams: claimableTeams(rosters, [], session?.user?.id || null),
            }]);
        } catch (err) {
            setErrorMsg(err.message || "Failed to connect to ESPN league.");
        } finally {
            setLoading(false);
        }
    };

    // ESPN's own private-league cookies can only be read from a desktop
    // browser's developer tools -- there's no mobile equivalent. Rather than
    // making someone remember to come back on a computer, this hands them a
    // link straight back to this exact step.
    const shareEspnStepLink = async () => {
        const url = `${window.location.origin}/add-league?tab=espn`;

        if (navigator.share) {
            try {
                await navigator.share({ title: 'Connect your ESPN league to Huddle', url });
            } catch {
                // User closed the share sheet -- not an error worth surfacing.
            }
            return;
        }

        try {
            await navigator.clipboard.writeText(url);
            setEspnLinkCopied(true);
            setTimeout(() => setEspnLinkCopied(false), 2500);
        } catch {
            // Clipboard access can be blocked by browser permissions -- fall
            // back to something that still gets the link in front of them.
            window.prompt('Copy this link to finish on a computer:', url);
        }
    };

    const fetchYahooLeagues = useCallback(async () => {
        setLoading(true);
        setErrorMsg(null);
        setFoundLeagues([]);

        try {
            const { data: { session }, error: authErr } = await supabase.auth.getSession();
            if (authErr || !session?.user) throw new Error("You must be logged in.");

            // Fetch the account's leagues, and separately the account's own teams
            // (Yahoo's "teams" collection returns only teams owned by the current
            // login) so each league can be tagged with the user's real team name --
            // without this, "connect" has no way to know which roster is theirs.
            const proxyHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` };
            const [leaguesRes, teamsRes] = await Promise.all([
                fetch('/api/yahoo-proxy', {
                    method: 'POST',
                    headers: proxyHeaders,
                    body: JSON.stringify({
                        userId: session.user.id,
                        endpoint: 'users;use_login=1/games;game_keys=nfl/leagues'
                    })
                }),
                fetch('/api/yahoo-proxy', {
                    method: 'POST',
                    headers: proxyHeaders,
                    body: JSON.stringify({
                        userId: session.user.id,
                        endpoint: 'users;use_login=1/games;game_keys=nfl/teams'
                    })
                }).catch(() => null)
            ]);

            if (leaguesRes.status === 401) {
                setIsYahooLinked(false);
                return;
            }

            if (!leaguesRes.ok) throw new Error("Failed to fetch Yahoo leagues.");

            const data = await leaguesRes.json();
            setIsYahooLinked(true);

            // The account's own team in each league: its name, and whether the
            // account runs the league. Yahoo flags the commissioner on the
            // manager record, so this is the only place that answer exists.
            const ownTeamByLeagueKey = teamsRes?.ok
                ? parseYahooOwnTeams(await teamsRes.json())
                : {};

            const leaguesArray = [];
            const games = data?.fantasy_content?.users?.[0]?.user?.[1]?.games;

            if (games) {
                const gameCount = games.count || 0;
                for (let i = 0; i < gameCount; i++) {
                    const leaguesObj = games[i]?.game?.[1]?.leagues;
                    if (leaguesObj) {
                        const leagueCount = leaguesObj.count || 0;
                        for (let j = 0; j < leagueCount; j++) {
                            const leagueData = leaguesObj[j]?.league?.[0];
                            if (leagueData) {
                                const ownTeam = ownTeamByLeagueKey[String(leagueData.league_key)];
                                leaguesArray.push({
                                    id: String(leagueData.league_key),
                                    name: leagueData.name,
                                    avatar: leagueData.logo_url || '/fallback.png',
                                    platform: 'yahoo',
                                    managerName: ownTeam?.teamName || null,
                                    isCommissioner: !!ownTeam?.isCommissioner
                                });
                            }
                        }
                    }
                }
            }

            if (leaguesArray.length === 0) {
                throw new Error("No active NFL leagues found on this Yahoo account.");
            }

            setFoundLeagues(leaguesArray);
        } catch (err) {
            setErrorMsg(err.message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (activeTab === 'yahoo') {
            fetchYahooLeagues();
        }
    }, [activeTab, fetchYahooLeagues]);

    const initiateYahooOAuth = async () => {
        setLoading(true);
        try {
            await startYahooConnect();
        } catch (err) {
            setErrorMsg(err.message);
            setLoading(false);
        }
    };

    /**
     * Refuses a team another account already holds.
     *
     * Sleeper has no OAuth, so knowing someone's username is enough to list
     * their leagues -- the account itself can't be proven. What can be
     * guaranteed is that a team belongs to one app account: whoever connects it
     * first holds it, and a second attempt is turned away rather than quietly
     * creating two people who both think they manage the same roster.
     *
     * This check is for a clear message. It is NOT the guarantee -- anything the
     * app checks can be skipped by calling the API directly, so the real
     * enforcement is the unique index in supabase/schema-guards.sql.
     */
    const assertTeamUnclaimed = async ({ dbLeagueId, teamName, userId }) => {
        const claim = teamClaimKey(teamName);
        if (!claim) return;

        const { data: claims, error } = await supabase
            .from('user_leagues')
            .select('user_id, team_name')
            .eq('league_id', dbLeagueId);

        // Can't read the other claims: let the database's own constraint decide
        // rather than blocking a legitimate connection on a failed lookup.
        if (error) {
            console.warn("Couldn't check existing team claims:", error);
            return;
        }

        const taken = (claims || []).find(c => c.user_id !== userId && teamClaimKey(c.team_name) === claim);
        if (taken) {
            throw new Error(
                `"${teamName}" is already connected by another Huddle account. ` +
                `If that's you, sign in with that account; if not, ask your commissioner to sort it out.`
            );
        }
    };

    const connectLeague = async (league) => {
        // Before anything is written: an ESPN league needs to know which team
        // is theirs, and finding that out after the league row exists would
        // leave it behind for nobody.
        if (league.platform === 'espn' && !league.managerName && !espnPick) {
            setErrorMsg("Pick which team is yours first.");
            return;
        }

        setLoading(true);
        setErrorMsg(null);
        try {
            const { data: { session }, error: authErr } = await supabase.auth.getSession();
            if (authErr || !session?.user) throw new Error("You must be logged in to connect a league.");

            const userId = session.user.id;

            // A free account is limited to 2 connected leagues (see PremiumModal's
            // own feature list) -- checked fresh against the database rather than
            // only the cached context count, since this is the one gate in the app
            // that protects an actual paid limit rather than just a nicer feature.
            // On a failed check, the connection is allowed to proceed rather than
            // blocking a legitimate user over a transient network error -- there is
            // no harder guarantee behind this limit to fall back on either way.
            if (!isPremium) {
                const { count, error: countErr } = await supabase
                    .from('user_leagues')
                    .select('league_id', { count: 'exact', head: true })
                    .eq('user_id', userId);

                const currentCount = countErr ? leagueCount : (count ?? 0);
                if (currentCount >= 2) {
                    setLoading(false);
                    setShowPremiumModal(true);
                    return;
                }
            }

            let dbLeagueId;
            // Every platform's external id lives in `sleeper_league_id` --
            // named for the first platform this app supported, but read back
            // generically for all three in LeagueContext (`matchedLeague.
            // sleeper_league_id`). ESPN league ids are plain numbers, not the
            // table's UUID primary key, so this used to fall through to the
            // `id` branch below and either fail outright (a numeric string
            // isn't a valid UUID) or, worse, try to force the primary key to
            // that value.
            const queryColumn = (league.platform === 'sleeper' || league.platform === 'yahoo' || league.platform === 'espn')
                ? 'sleeper_league_id'
                : 'id';
            
            const { data: existingLeague, error: selectErr } = await supabase
                .from('leagues')
                .select('id')
                .eq(queryColumn, String(league.id)) // Forces string mapping to prevent malformed syntax errors
                .maybeSingle();

            if (selectErr) {
                console.error("Lookup error:", selectErr);
                throw new Error("Database query failed while checking league existence.");
            }

            if (existingLeague) {
                dbLeagueId = existingLeague.id;
            } else {
                const { data: newLeague, error: newLeagueErr } = await supabase
                    .from('leagues')
                    .insert({
                        [queryColumn]: String(league.id),
                        league_name: league.name, // Fixed column names 
                        avatar: league.avatar, // Fixed column names
                        platform: league.platform
                    })
                    .select('id')
                    .single();

                if (newLeagueErr) {
                    console.error("Insert error:", newLeagueErr);
                    throw new Error("Failed to register the new league in the database.");
                }
                dbLeagueId = newLeague.id;
            }

            const { data: existing } = await supabase
                .from('user_leagues')
                .select('*')
                .eq('user_id', userId)
                .eq('league_id', dbLeagueId)
                .maybeSingle();

            if (existing) {
                throw new Error("You are already connected to this league.");
            }

            // Commissioner status, recorded at connect time so the tools are
            // available straight away. Yahoo states it on the account's own team
            // (read when the league list was fetched); Sleeper marks the
            // commissioner as the league's owner, which is on the same call that
            // confirms membership.
            let isCommissioner = !!league.isCommissioner;
            // Never the league's own name. That stood in as a team name
            // whenever a platform's lookup came back empty, and the database
            // allows one account per team name -- so it locked a league to
            // whoever connected first. No name is safe: the database treats
            // it as "not identified yet", which several members can share.
            let teamName = league.managerName
                || (league.platform === 'sleeper' ? sleeperUsername.trim() : '')
                || null;

            if (league.platform === 'espn') {
                teamName = league.managerName || espnPick?.teamName || null;
            }

            if (league.platform === 'sleeper') {
                const me = await findMeInSleeperLeague(league);
                isCommissioner = isSleeperCommissioner(me);
                // The team's own name, the way the invite flow records it, so a
                // claim means the same thing however someone joined.
                teamName = me.metadata?.team_name || me.display_name || teamName;
            }

            await assertTeamUnclaimed({ dbLeagueId, teamName, userId });

            const { error: insertErr } = await supabase.from('user_leagues').insert({
                user_id: userId,
                league_id: dbLeagueId,
                platform: league.platform,
                team_name: teamName,
                is_commissioner: isCommissioner
            });

            if (insertErr) throw insertErr;

            // Transactional, not gated on the newsletter opt-in -- this is tied
            // to the connect action itself, not a marketing preference. Fire-
            // and-forget so a slow or misconfigured mail provider never holds
            // up finishing the connection.
            if (session.user.email) {
                postAsUser('/api/resend', { action: 'welcome', leagueName: league.name }).catch((err) => console.error("Welcome email error:", err));
            }

            // A private league's cookies were only ever used for this one
            // preview fetch and then discarded -- every other page in the app
            // asks for this league's data with no cookies at all, which is a
            // 401 the moment the very first page loads after connecting.
            // Stored the same way Yahoo's OAuth tokens are (one row per user
            // per provider), so the same account's stored cookies cover every
            // private ESPN league it connects, not just this one.
            if (league.platform === 'espn' && league.cookies?.espn_s2 && league.cookies?.swid) {
                // ESPN's cookies have no programmatic expiry to read the way an
                // OAuth token does; a far-future date just satisfies the same
                // NOT NULL column Yahoo's real expiry fills, since this table
                // is shared between both providers.
                const { error: espnCredErr } = await supabase
                    .from('user_integrations')
                    .upsert({
                        user_id: userId,
                        provider: 'espn',
                        access_token: league.cookies.espn_s2,
                        refresh_token: league.cookies.swid,
                        expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
                        updated_at: new Date().toISOString()
                    }, { onConflict: 'user_id,provider' });

                if (espnCredErr) {
                    console.warn("Couldn't save ESPN cookies -- this private league will need them re-entered next time:", espnCredErr);
                }
            }

            await loadLeagueContext(userId, dbLeagueId);
            navigate('/');
        } catch (err) {
            setErrorMsg(err.message);
            setLoading(false);
        }
    };

    return (
        <div className={styles.pageContainer}>
            <div className={styles.card}>
                <div className={styles.header}>
                    <i className="material-icons" style={{ fontSize: '40px', color: '#eebf1c' }}>link</i>
                    <h1 className={styles.title}>Connect League</h1>
                    <p className={styles.subtitle}>Select your fantasy platform to sync your rosters and data.</p>
                </div>

                {!isPremium && leagueCount >= 2 && (
                    <div style={{
                        marginBottom: '20px',
                        textAlign: 'center',
                        background: 'rgba(238, 191, 28, 0.1)',
                        border: '1px solid rgba(238, 191, 28, 0.3)',
                        borderRadius: '8px',
                        padding: '15px',
                        color: '#f8fafc',
                        fontSize: '0.9em',
                    }}>
                        You've connected {leagueCount} leagues, the limit on the free tier. Upgrade to Huddle Pro to connect more.
                        <div>
                            <button
                                type="button"
                                onClick={() => setShowPremiumModal(true)}
                                style={{ background: '#eebf1c', border: 'none', color: '#121212', padding: '8px 16px', borderRadius: '6px', cursor: 'pointer', fontSize: '0.85em', fontWeight: 'bold', marginTop: '10px' }}
                            >
                                Upgrade to Huddle Pro
                            </button>
                        </div>
                    </div>
                )}

                <div className={styles.tabContainer}>
                    <button 
                        type="button"
                        className={`${styles.tabBtn} ${activeTab === 'sleeper' ? styles.activeTab : ''}`}
                        onClick={() => { setActiveTab('sleeper'); setFoundLeagues([]); setErrorMsg(null); }}
                    >
                        Sleeper
                    </button>
                    <button 
                        type="button"
                        className={`${styles.tabBtn} ${activeTab === 'yahoo' ? styles.activeTab : ''}`}
                        onClick={() => { setActiveTab('yahoo'); setFoundLeagues([]); setErrorMsg(null); }}
                    >
                        Yahoo
                    </button>
                    <button
                        type="button"
                        className={`${styles.tabBtn} ${activeTab === 'espn' ? styles.activeTab : ''}`}
                        onClick={() => { setActiveTab('espn'); setFoundLeagues([]); setErrorMsg(null); }}
                    >
                        ESPN
                    </button>
                </div>

                {activeTab === 'sleeper' && (
                    <form onSubmit={searchSleeper} className={styles.searchForm}>
                        <label>Sleeper Username</label>
                        <div className={styles.inputWrapper}>
                            <input 
                                type="text" 
                                placeholder="e.g. FantasyChamp24" 
                                value={sleeperUsername}
                                onChange={(e) => setSleeperUsername(e.target.value)}
                                className={styles.inputField}
                            />
                            <button type="submit" className={styles.searchBtn} disabled={loading || !sleeperUsername}>
                                {loading ? 'Searching...' : 'Search'}
                            </button>
                        </div>
                    </form>
                )}

                {activeTab === 'yahoo' && (
                    <div style={{ textAlign: 'center', padding: '10px 0' }}>
                        <i className="material-icons" style={{ fontSize: '44px', color: '#7b00ff', marginBottom: '12px' }}>sports_football</i>
                        
                        {!isYahooLinked ? (
                            <>
                                <p style={{ color: '#cbd5e1', fontSize: '0.85em', lineHeight: '1.5', marginBottom: '20px' }}>
                                    To connect your Yahoo Fantasy leagues, Huddle requires secure authorization to access your roster and matchup data.
                                </p>
                                <button 
                                    onClick={initiateYahooOAuth} 
                                    disabled={loading}
                                    style={{ background: '#7b00ff', color: '#fff', border: 'none', padding: '12px 20px', borderRadius: '8px', fontWeight: '800', fontSize: '0.9em', textTransform: 'uppercase', cursor: 'pointer', width: '100%', transition: 'all 0.2s', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px' }}
                                >
                                    {loading ? 'Redirecting...' : 'Link Yahoo Account'}
                                </button>
                            </>
                        ) : (
                            <>
                                <p style={{ color: '#00ceb8', fontSize: '0.9em', fontWeight: '700', marginBottom: '15px' }}>
                                    Yahoo Account Linked
                                </p>
                                <button 
                                    onClick={fetchYahooLeagues} 
                                    disabled={loading}
                                    className={styles.searchBtn}
                                    style={{ width: '100%', padding: '12px 20px', fontSize: '0.9em' }}
                                >
                                    {loading ? 'Fetching Leagues...' : 'Refresh Yahoo Leagues'}
                                </button>
                            </>
                        )}
                    </div>
                )}

                {activeTab === 'espn' && (
                    <div>
                        <div className={styles.espnNotice}>
                            <i className="material-icons">computer</i>
                            <div>
                                <p className={styles.espnNoticeTitle}>Private leagues need a computer</p>
                                <p className={styles.espnNoticeText}>
                                    ESPN only lets you read a private league's login from a browser's developer tools, which isn't something a phone can do. If your league is private, finish this step on a laptop or desktop -- if it's public, just enter the League ID below.
                                </p>
                            </div>
                        </div>

                        <button type="button" className={styles.shareLinkBtn} onClick={shareEspnStepLink}>
                            <i className="material-icons" style={{ fontSize: '1.1em' }}>{espnLinkCopied ? 'check' : 'ios_share'}</i>
                            {espnLinkCopied ? 'Link Copied' : 'Send This Step to a Computer'}
                        </button>

                        <form onSubmit={searchESPN} className={styles.searchForm}>
                            <label>ESPN League ID</label>
                            <div className={styles.inputWrapper}>
                                <input
                                    type="text"
                                    placeholder="e.g. 123456789"
                                    value={espnLeagueId}
                                    onChange={(e) => setEspnLeagueId(e.target.value.replace(/\D/g, ''))}
                                    className={styles.inputField}
                                />
                            </div>

                            <div
                                className={styles.accordionToggle}
                                onClick={() => setShowPrivateFields(v => !v)}
                            >
                                {showPrivateFields ? 'Hide private league fields' : "My league is private -- I'm on a computer"}
                            </div>

                            {showPrivateFields && (
                                <div className={styles.privateBox}>
                                    <p className={styles.helperText} style={{ marginTop: 0 }}>
                                        On espn.com, signed in to your account: open Developer Tools (F12, or right-click &gt; Inspect) &rarr; Application (Chrome) or Storage (Firefox) &rarr; Cookies &rarr; espn.com, then copy these two values here.
                                    </p>
                                    <div className={styles.cookieInputGroup}>
                                        <label>SWID</label>
                                        <input
                                            type="text"
                                            placeholder="{81AB2197-...}"
                                            value={swid}
                                            onChange={(e) => setSwid(e.target.value)}
                                            className={styles.inputField}
                                        />
                                    </div>
                                    <div className={styles.cookieInputGroup}>
                                        <label>espn_s2</label>
                                        <textarea
                                            placeholder="Very long -- copy the entire value"
                                            value={espnS2}
                                            onChange={(e) => setEspnS2(e.target.value)}
                                            className={styles.inputField}
                                            rows={3}
                                            style={{ resize: 'vertical', fontFamily: 'inherit' }}
                                        />
                                    </div>
                                </div>
                            )}

                            <button type="submit" className={styles.searchBtn} disabled={loading || !espnLeagueId} style={{ width: '100%', padding: '12px', marginTop: '15px' }}>
                                {loading ? 'Connecting...' : 'Connect ESPN'}
                            </button>
                        </form>
                    </div>
                )}

                {errorMsg && (
                    <div className={styles.errorBox}>
                        <i className="material-icons">error_outline</i> {errorMsg}
                    </div>
                )}

                {foundLeagues.length > 0 && (
                    <div className={styles.resultsContainer}>
                        <h3 className={styles.resultsTitle}>Available Leagues</h3>
                        <div className={styles.leagueList}>
                            {foundLeagues.map(league => {
                                const needsPick = league.platform === 'espn' && !league.managerName;
                                return (
                                    <div key={league.id}>
                                        <div className={styles.leagueItem}>
                                            <div className={styles.leagueInfo}>
                                                <img src={resolveImageSrc(league.avatar, '/fallback.png')} alt="Logo" className={styles.leagueAvatar} referrerPolicy="no-referrer" onError={onImageError(league.avatar, '/fallback.png')} />
                                                <div className={styles.leagueMeta}>
                                                    <span className={styles.leagueName}>{league.name}</span>
                                                    <span className={styles.leaguePlatform}>
                                                        {league.platform === 'sleeper' ? 'Sleeper API' : league.platform === 'yahoo' ? 'Yahoo Fantasy' : 'ESPN Fantasy'}
                                                        {league.platform === 'espn' && league.managerName && ` \u00b7 Your team: ${league.managerName}`}
                                                    </span>
                                                </div>
                                            </div>
                                            <button
                                                type="button"
                                                className={styles.connectBtn}
                                                onClick={() => connectLeague(league)}
                                                disabled={loading || (needsPick && !espnPick)}
                                            >
                                                Connect
                                            </button>
                                        </div>
                                        {needsPick && league.teams?.length > 0 && (
                                            <div className={styles.teamPick}>
                                                <p className={styles.teamPickLabel}>Which team is yours?</p>
                                                <TeamPicker
                                                    teams={league.teams}
                                                    selectedRosterId={espnPick?.rosterId}
                                                    onSelect={setEspnPick}
                                                    disabled={loading}
                                                />
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}