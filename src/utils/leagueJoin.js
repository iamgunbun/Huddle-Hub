// Claiming your team in a league, on every platform.
//
// The invite page and the "which team is yours?" repair prompt both end the
// same way -- a user_leagues row naming the team -- but each platform proves
// who you are differently, so the work up to that point lives here rather
// than in either page. The matching itself is pure and lives in
// teamIdentity.js, where it is tested.

import { supabase } from '../supabaseClient';
import { authHeaders } from './authFetch';
import { parseYahooOwnTeams } from './yahooHistory';
import { fetchAndNormalizeYahooLeague } from './yahooService';
import { fetchAndNormalizeESPNLeague } from './espnService';
import { parseEspnLeagueRosters, toProxiedEspnImageUrl } from './espnParsers';
import { findOwnYahooTeam, findEspnTeamBySwid } from './teamIdentity';

// ---------------------------------------------------------------------------
// Yahoo
// ---------------------------------------------------------------------------

// Connecting Yahoo is a round trip through Yahoo's own consent screen, and
// Yahoo always sends the person back to Add League. This remembers where they
// actually were so Add League can hand them back. It expires, because a
// half-finished connect abandoned today must not hijack a normal one tomorrow.
const YAHOO_RETURN_KEY = 'huddle_yahoo_return';
const YAHOO_RETURN_TTL_MS = 15 * 60 * 1000;

export const rememberYahooReturn = (path) => {
    try {
        localStorage.setItem(YAHOO_RETURN_KEY, JSON.stringify({ path, at: Date.now() }));
    } catch { /* storage blocked -- they land on Add League instead, which still works */ }
};

/** The path to go back to after connecting Yahoo, once, or null. */
export const takeYahooReturn = () => {
    try {
        const raw = localStorage.getItem(YAHOO_RETURN_KEY);
        localStorage.removeItem(YAHOO_RETURN_KEY);
        if (!raw) return null;
        const { path, at } = JSON.parse(raw);
        if (!path || Date.now() - Number(at) > YAHOO_RETURN_TTL_MS) return null;
        // Only ever back to an invite. A stored value is ours, but this is
        // still a redirect target and is kept to the one place it is for.
        return /^\/invite\/[A-Za-z0-9-]+$/.test(path) ? path : null;
    } catch {
        return null;
    }
};

// How many seasons forward to follow a stored league before giving up. A
// league connected this season needs none; one connected years ago needs one
// per season since.
const MAX_RENEW_HOPS = 4;

/**
 * The signed-in account's own team in a Yahoo league.
 *
 * Resolves to one of:
 *   { status: 'found', team }   -- team: { leagueKey, teamKey, teamName, isCommissioner }
 *   { status: 'not_linked' }    -- no Yahoo connection, or one Yahoo rejects
 *   { status: 'not_member' }    -- connected, and has no team in this league
 *   { status: 'error' }         -- Yahoo couldn't be asked
 */
export const findMyYahooTeam = async (userId, storedLeagueKey) => {
    let res;
    try {
        // game_codes, not game_keys: every season the account has played,
        // not just this one -- the stored key may be an earlier season.
        res = await fetch('/api/yahoo-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
            body: JSON.stringify({ userId, endpoint: 'users;use_login=1/games;game_codes=nfl/teams' }),
        });
    } catch {
        return { status: 'error' };
    }
    if (res.status === 401) return { status: 'not_linked' };
    if (!res.ok) return { status: 'error' };

    const ownTeams = parseYahooOwnTeams(await res.json().catch(() => null));

    const direct = findOwnYahooTeam(ownTeams, [storedLeagueKey]);
    if (direct) return { status: 'found', team: direct };

    // Yahoo mints a new league key every season. Someone who joined after the
    // league was first connected only has a team in a later season's key,
    // reached by following the league's own "renewed" pointer forward.
    const seen = new Set([String(storedLeagueKey)]);
    let cursor = storedLeagueKey;
    for (let hop = 0; hop < MAX_RENEW_HOPS; hop++) {
        const league = await fetchAndNormalizeYahooLeague(cursor, userId).catch(() => null);
        const next = league?.renewed_league_id;
        if (!next || seen.has(String(next))) break;
        seen.add(String(next));
        const hit = findOwnYahooTeam(ownTeams, [next]);
        if (hit) return { status: 'found', team: hit };
        cursor = next;
    }

    return { status: 'not_member' };
};

// ---------------------------------------------------------------------------
// ESPN
// ---------------------------------------------------------------------------

/** The SWID this account has saved for ESPN, if any. */
export const fetchStoredEspnSwid = async (userId) => {
    if (!userId) return null;
    const { data } = await supabase
        .from('user_integrations')
        .select('refresh_token')
        .eq('user_id', userId)
        .eq('provider', 'espn')
        .maybeSingle();
    return data?.refresh_token || null;
};

/**
 * An ESPN league's teams, with the signed-in account's own team marked when
 * a SWID identifies it.
 *
 * `cookies` are only passed when the person has just typed them in for a
 * private league; otherwise the proxy uses whatever this account has saved,
 * and a public league needs nothing at all.
 *
 * Resolves to one of:
 *   { status: 'ok', rosters, mine, swid }  -- mine: the matched roster or null
 *   { status: 'private' }                  -- ESPN wants cookies we don't have
 *   { status: 'error', message }
 */
export const loadEspnTeams = async (leagueId, userId, cookies = {}) => {
    try {
        const league = await fetchAndNormalizeESPNLeague(leagueId, cookies, userId);
        const swid = cookies?.swid || await fetchStoredEspnSwid(userId).catch(() => null);
        const { rosters } = parseEspnLeagueRosters(league?.raw_espn, { resolvedSwid: swid });

        Object.values(rosters || {}).forEach(roster => {
            roster.avatar = toProxiedEspnImageUrl(roster.avatar, userId);
        });

        return { status: 'ok', rosters, mine: findEspnTeamBySwid(rosters, swid), swid };
    } catch (err) {
        const message = String(err?.message || '');
        if (/private espn league/i.test(message)) return { status: 'private' };
        return { status: 'error', message: message || "Couldn't reach ESPN." };
    }
};

/**
 * Save ESPN cookies the same way Add League does -- one row per account, so
 * they cover every private league that ESPN login is in.
 */
export const saveEspnCookies = async (userId, { espn_s2, swid }) => {
    if (!userId || !espn_s2 || !swid) return;
    const { error } = await supabase
        .from('user_integrations')
        .upsert({
            user_id: userId,
            provider: 'espn',
            access_token: espn_s2,
            refresh_token: swid,
            // ESPN cookies carry no readable expiry; this just satisfies the
            // NOT NULL column Yahoo's real expiry fills in the shared table.
            expires_at: new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString(),
            updated_at: new Date().toISOString(),
        }, { onConflict: 'user_id,provider' });
    if (error) console.warn("Couldn't save ESPN cookies:", error);
};

// ---------------------------------------------------------------------------
// Claiming, every platform
// ---------------------------------------------------------------------------

/**
 * Who has claimed which team in a league. Members can read this; someone not
 * yet in the league gets back only their own rows, so for an invitee every
 * team will look free and the database is what turns a taken one away.
 */
export const fetchLeagueClaims = async (dbLeagueId) => {
    const { data, error } = await supabase
        .from('user_leagues')
        .select('user_id, team_name')
        .eq('league_id', dbLeagueId);
    return error ? [] : (data || []);
};

/**
 * Record that this account holds this team.
 *
 * Joins the league if they aren't in it, or corrects the team on the
 * membership they already have. The two are kept apart on purpose:
 *   - a new membership states its commissioner flag outright, rather than
 *     relying on whatever default the column has;
 *   - an existing one never has the flag lowered here. A commissioner who
 *     opens their own invite link, or fixes their team, must not lose their
 *     tools for it. It is only ever raised, and the context sync corrects it
 *     against the platform on the next load either way.
 */
export const claimTeam = async ({ userId, dbLeagueId, platform, teamName, isCommissioner = false }) => {
    const { data: existing } = await supabase
        .from('user_leagues')
        .select('user_id')
        .eq('user_id', userId)
        .eq('league_id', dbLeagueId)
        .maybeSingle();

    let error;
    if (existing) {
        const patch = { platform, team_name: teamName };
        if (isCommissioner) patch.is_commissioner = true;
        ({ error } = await supabase
            .from('user_leagues')
            .update(patch)
            .eq('user_id', userId)
            .eq('league_id', dbLeagueId));
    } else {
        ({ error } = await supabase
            .from('user_leagues')
            .insert({
                user_id: userId,
                league_id: dbLeagueId,
                platform,
                team_name: teamName,
                is_commissioner: !!isCommissioner,
            }));
    }

    if (!error) return;

    // The one-account-per-team index. Said plainly, because "duplicate key
    // value violates unique constraint" means nothing to anyone holding a phone.
    if (error.code === '23505') {
        throw new Error(
            `"${teamName}" is already connected by another Huddle account. ` +
            `If that's you, sign in with that account; if not, ask your commissioner to sort it out.`
        );
    }
    throw error;
};
