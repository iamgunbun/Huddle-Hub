// Season rollover: noticing that a league has moved on to a new season.
//
// Sleeper and Yahoo mint a brand-new league id every season and leave the
// old one frozen in place. Huddle stores the id it was connected with, so
// when a league renews, Huddle carries on showing last season until someone
// points it at the new one. That is deliberately a person's call -- the
// commissioner's -- rather than something done silently: a renewal can be
// a fresh league with different members, and the commissioner is the one
// who knows. So Huddle finds the new season and offers the update.
//
// ESPN keeps the same league id across seasons and only the year changes,
// which Huddle works out by date (nflSeasonForDate), so ESPN never needs it.
//
// Everything here is pure and tested; the fetching lives in the banner.

/**
 * The NFL season a date belongs to. A season starts in September and its
 * playoffs run into January and the Super Bowl into February, so January and
 * February still belong to the previous year's season. From March, the new
 * year is the season to look for first (leagues renew over the offseason);
 * callers fall back a year when it doesn't exist yet.
 */
export const nflSeasonForDate = (date = new Date()) => {
    const d = date instanceof Date ? date : new Date(date);
    const year = d.getFullYear();
    return d.getMonth() <= 1 ? year - 1 : year;
};

/**
 * Which Sleeper seasons to search for a league's successor, newest first.
 *
 * Sleeper's own "current season" only flips in the offseason, but a
 * commissioner can renew the moment the championship is over, so a league
 * that is `complete` is checked for next year straight away.
 */
export const sleeperSeasonsToSearch = ({ leagueSeason, leagueStatus, stateSeason }) => {
    const league = parseInt(leagueSeason);
    if (!Number.isFinite(league)) return [];
    const state = parseInt(stateSeason);
    const seasons = new Set();
    if (Number.isFinite(state) && state > league) seasons.add(state);
    if (leagueStatus === 'complete') seasons.add(league + 1);
    return [...seasons].sort((a, b) => b - a);
};

/**
 * Follow a "renewed into" pointer as far as it goes and return the newest id,
 * or null if the league hasn't been renewed. `nextOf(id)` resolves to the id
 * that league was renewed into, or null. Stops on loops and after `maxHops`.
 */
export const followRenewals = async (startId, nextOf, maxHops = 4) => {
    if (!startId) return null;
    const seen = new Set([String(startId)]);
    let cursor = String(startId);
    let newest = null;
    for (let hop = 0; hop < maxHops; hop += 1) {
        let next = null;
        try { next = await nextOf(cursor); } catch { next = null; }
        if (!next || seen.has(String(next))) break;
        seen.add(String(next));
        newest = String(next);
        cursor = newest;
    }
    return newest;
};

/** The localStorage key remembering that this rollover notice was dismissed. */
export const rolloverDismissKey = (leagueDbId, newLeagueId) =>
    `huddle_rollover_dismissed:${leagueDbId}:${newLeagueId}`;

/**
 * What the notice should say, or null for no notice.
 *
 * `found` is { newLeagueId, newSeason } from the lookup. The notice appears
 * only when the new id really differs from the stored one and this exact
 * rollover hasn't been dismissed. Commissioners get the update button;
 * everyone else is told who can do it.
 */
export const rolloverNotice = ({ league, found, dismissed = false }) => {
    if (!league?.id || !found?.newLeagueId || dismissed) return null;
    if (league.platform === 'espn') return null;
    if (String(found.newLeagueId) === String(league.sleeper_league_id)) return null;
    const season = parseInt(found.newSeason);
    return {
        leagueName: league.name || 'Your league',
        newLeagueId: String(found.newLeagueId),
        seasonLabel: Number.isFinite(season) ? `the ${season} season` : 'the new season',
        canUpdate: !!league.is_commissioner,
    };
};
