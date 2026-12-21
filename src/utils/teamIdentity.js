// Which team in a league belongs to the person in front of us.
//
// Every platform answers this differently, and the strength of the answer
// differs too:
//
//   Yahoo   -- outright. OAuth proves the account, and Yahoo lists that
//              account's own teams. Nothing is taken on trust.
//   ESPN    -- by SWID when we have one: ESPN lists each team's owners by SWID,
//              so a stored or entered SWID names the team exactly. Without
//              one, the person picks their team from the league's list.
//   Sleeper -- the person types a username that is in the league. Usernames
//              are public, so this is the same trust level as ESPN's picker;
//              the one-account-per-team claim is what actually protects a team.
//
// Kept dependency-free apart from the two parser modules, so it can be checked
// directly by scripts/verify-team-identity.mjs.

import { espnSwidMatches } from './espnParsers.js';
import { teamClaimKey } from './leagueMembership.js';

/**
 * The account's own team in a Yahoo league.
 *
 * `ownTeamsByLeague` is parseYahooOwnTeams' output: league key -> team.
 * `candidateKeys` is the league as stored plus, if it has rolled over, each
 * season it was renewed into -- a stored key is the season the league was
 * first connected, and someone who joined later only has a team in a later
 * one. The first candidate with a team wins.
 *
 * A stored key may also be Yahoo's "nfl.l.<id>" alias, which means "this id in
 * the current season", so it matches any season's key with the same league id.
 */
export const findOwnYahooTeam = (ownTeamsByLeague, candidateKeys) => {
    const teams = ownTeamsByLeague || {};
    const keys = Object.keys(teams);
    if (!keys.length) return null;

    for (const raw of [].concat(candidateKeys || [])) {
        if (!raw) continue;
        const key = String(raw);
        if (teams[key]) return { leagueKey: key, ...teams[key] };

        if (key.startsWith('nfl.l.')) {
            const suffix = `.l.${key.slice('nfl.l.'.length)}`;
            const hit = keys.find(k => k.endsWith(suffix));
            if (hit) return { leagueKey: hit, ...teams[hit] };
        }
    }
    return null;
};

/**
 * The team an ESPN SWID owns, from normalised rosters (each carrying owner_id
 * and co_owners, which is ESPN's owners list split in two).
 *
 * Matching is brace- and case-tolerant, the same way the rest of the ESPN code
 * reads a SWID: one that lost its braces in a copy-paste is still the same
 * person.
 */
// A team ESPN lists with no owners is given "team-<id>" as a stand-in owner id
// by the roster parser, so every roster has one. It names nobody.
const isPlaceholderOwner = (owner) => /^team-/.test(String(owner ?? ''));

export const findEspnTeamBySwid = (rosters, swid) => {
    if (!swid) return null;
    return Object.values(rosters || {}).find(r =>
        [r?.owner_id, ...(Array.isArray(r?.co_owners) ? r.co_owners : [])]
            .filter(owner => owner && !isPlaceholderOwner(owner))
            .some(owner => espnSwidMatches(owner, swid))
    ) || null;
};

/**
 * Every team in a league, as something a person can pick from.
 *
 * A team someone else has already claimed is listed but marked, rather than
 * hidden: a person looking for their own team and not finding it would assume
 * the app is broken, when the real answer is "someone else has it" -- which is
 * worth seeing, and worth telling the commissioner about.
 */
export const claimableTeams = (rosters, claims = [], userId = null) => {
    const claimed = new Map();
    (claims || []).forEach(c => {
        const key = teamClaimKey(c?.team_name);
        if (key) claimed.set(key, c.user_id);
    });

    return Object.values(rosters || {})
        .filter(r => r && r.team_name)
        .map(r => {
            const owner = claimed.get(teamClaimKey(r.team_name));
            return {
                rosterId: String(r.roster_id),
                teamName: r.team_name,
                avatar: r.avatar || null,
                mine: owner !== undefined && userId !== null && String(owner) === String(userId),
                takenByOther: owner !== undefined && (userId === null || String(owner) !== String(userId)),
            };
        })
        .sort((a, b) => a.teamName.localeCompare(b.teamName));
};

/**
 * Whether this person's team in a league is still unknown.
 *
 * Nobody flagged as theirs by the platform, and no team whose name matches the
 * name they were connected under. The second half is what catches the ESPN
 * connections that were stored under the LEAGUE's own name, which no team is
 * ever called.
 */
export const teamIsUnresolved = (rosters, storedTeamName) => {
    const list = Object.values(rosters || {});
    if (!list.length) return false;   // can't tell -- don't nag on a failed load
    if (list.some(r => r?.is_owned_by_current_login)) return false;
    const wanted = teamClaimKey(storedTeamName);
    if (!wanted) return true;
    return !list.some(r => teamClaimKey(r?.team_name) === wanted);
};
