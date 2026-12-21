import React, { useEffect, useState } from 'react';
import { useLeague } from '../context/LeagueContext';
import { supabase } from '../supabaseClient';
import { getNflState } from '../utils/helper';
import { findSuccessorLeagueId, pickOwnerId } from '../utils/leagueSeason';
import { fetchAndNormalizeYahooLeague } from '../utils/yahooService';
import { updateLeagueSettings } from '../utils/leagueAdmin';
import { sleeperSeasonsToSearch, followRenewals, rolloverDismissKey, rolloverNotice } from '../utils/seasonRollover';
import styles from './YahooReconnectBanner.module.css';

// One lookup per league per few hours, not one per page view: the answer
// only changes when a commissioner renews, a few times a year at most.
const CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const checkKey = (leagueDbId, storedId) => `huddle_rollover_check:${leagueDbId}:${storedId}`;

const readCachedCheck = (key) => {
    try {
        const cached = JSON.parse(sessionStorage.getItem(key) || 'null');
        return cached && Date.now() - cached.at < CHECK_TTL_MS ? cached : null;
    } catch {
        return null;
    }
};

const findSleeperSuccessor = async (storedId) => {
    const leagueRes = await fetch(`https://api.sleeper.app/v1/league/${storedId}`);
    if (!leagueRes.ok) return null;
    const league = await leagueRes.json();
    const state = await getNflState().catch(() => null);

    const seasons = sleeperSeasonsToSearch({ leagueSeason: league?.season, leagueStatus: league?.status, stateSeason: state?.season });
    if (!seasons.length) return null;

    const rostersRes = await fetch(`https://api.sleeper.app/v1/league/${storedId}/rosters`);
    const ownerId = rostersRes.ok ? pickOwnerId(await rostersRes.json()) : null;
    if (!ownerId) return null;

    for (const season of seasons) {
        const res = await fetch(`https://api.sleeper.app/v1/user/${ownerId}/leagues/nfl/${season}`);
        if (!res.ok) continue;
        const newLeagueId = findSuccessorLeagueId(await res.json(), storedId);
        if (newLeagueId) return { newLeagueId, newSeason: season };
    }
    return null;
};

const findYahooSuccessor = async (storedKey, userId) => {
    const newLeagueId = await followRenewals(storedKey, async (key) =>
        (await fetchAndNormalizeYahooLeague(key, userId))?.renewed_league_id || null);
    if (!newLeagueId) return null;
    // Only offer a season this account can actually open.
    const newest = await fetchAndNormalizeYahooLeague(newLeagueId, userId).catch(() => null);
    return newest ? { newLeagueId, newSeason: newest.season } : null;
};

/**
 * "Your league has a new season" -- shown when the league Huddle is pointed
 * at has been renewed on Sleeper or Yahoo, which give every season a new id.
 * The commissioner can move the league over in one tap; everyone else is
 * told who can. See src/utils/seasonRollover.js for why this asks instead of
 * doing it automatically.
 */
export default function SeasonRolloverBanner() {
    const { activeLeague, loadLeagueContext } = useLeague();
    const [found, setFound] = useState(null);
    const [dismissed, setDismissed] = useState(false);
    const [working, setWorking] = useState(false);
    const [error, setError] = useState(null);

    const leagueDbId = activeLeague?.id;
    const storedId = activeLeague?.sleeper_league_id;
    const platform = activeLeague?.platform;

    useEffect(() => {
        setFound(null);
        setError(null);
        if (!leagueDbId || !storedId || (platform !== 'sleeper' && platform !== 'yahoo')) return undefined;

        let cancelled = false;
        const key = checkKey(leagueDbId, storedId);
        const cached = readCachedCheck(key);
        if (cached) {
            setFound(cached.found);
            return undefined;
        }

        (async () => {
            try {
                let result = null;
                if (platform === 'sleeper') {
                    result = await findSleeperSuccessor(storedId);
                } else {
                    const { data: { session } } = await supabase.auth.getSession();
                    if (session?.user) result = await findYahooSuccessor(storedId, session.user.id);
                }
                try { sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), found: result })); } catch { /* storage full or blocked */ }
                if (!cancelled) setFound(result);
            } catch (err) {
                // A lookup failing is no reason to bother anyone.
                console.warn('Season rollover check failed:', err);
            }
        })();

        return () => { cancelled = true; };
    }, [leagueDbId, storedId, platform]);

    useEffect(() => {
        if (!leagueDbId || !found?.newLeagueId) { setDismissed(false); return; }
        try {
            setDismissed(localStorage.getItem(rolloverDismissKey(leagueDbId, found.newLeagueId)) === '1');
        } catch {
            setDismissed(false);
        }
    }, [leagueDbId, found]);

    const notice = rolloverNotice({ league: activeLeague, found, dismissed });
    if (!notice) return null;

    const dismiss = () => {
        try { localStorage.setItem(rolloverDismissKey(leagueDbId, notice.newLeagueId), '1'); } catch { /* ignore */ }
        setDismissed(true);
    };

    const update = async () => {
        setWorking(true);
        setError(null);
        const result = await updateLeagueSettings(leagueDbId, { sleeper_league_id: notice.newLeagueId });
        if (!result.ok) {
            setError(result.message || 'Could not update the league. Please try again.');
            setWorking(false);
            return;
        }
        try { sessionStorage.removeItem(checkKey(leagueDbId, storedId)); } catch { /* ignore */ }
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) await loadLeagueContext(session.user.id, leagueDbId);
        setWorking(false);
    };

    const platformName = platform === 'yahoo' ? 'Yahoo' : 'Sleeper';

    return (
        <div className={styles.banner} role="status">
            <i className={`material-icons ${styles.icon}`}>autorenew</i>
            <div className={styles.copy}>
                <strong>{notice.leagueName} has rolled over to {notice.seasonLabel}</strong>
                {notice.canUpdate
                    ? <>Your league was renewed on {platformName}. Update it in Huddle so everyone sees the new season. Past seasons stay in your league history.</>
                    : <>Your league was renewed on {platformName}. Huddle is still showing last season until your commissioner updates it here.</>}
                {error && <div style={{ color: '#fca5a5', marginTop: 6 }}>{error}</div>}
            </div>
            {notice.canUpdate ? (
                <button className={styles.action} onClick={update} disabled={working}>
                    {working ? 'Updating…' : 'Update league'}
                </button>
            ) : null}
            <button
                className={styles.action}
                onClick={dismiss}
                disabled={working}
                style={{ background: 'transparent', color: '#cbd5e1', border: '1px solid rgba(203,213,225,0.35)' }}
            >
                {notice.canUpdate ? 'Later' : 'Got it'}
            </button>
        </div>
    );
}
