import assert from 'node:assert/strict';
import { nflSeasonForDate, sleeperSeasonsToSearch, followRenewals, rolloverDismissKey, rolloverNotice } from '../src/utils/seasonRollover.js';

let checks = 0;
const check = (name, actual, expected) => {
    try { assert.deepEqual(actual, expected); checks += 1; }
    catch { console.error(`FAIL: ${name}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`); process.exit(1); }
};

// ESPN's season by date. The bug this fixes: on Jan 1 the calendar year
// flips while the playoffs are still on, and ESPN was asked for next season.
check('mid-season December is that season', nflSeasonForDate(new Date(2026, 11, 20)), 2026);
check('January 1st is still last season', nflSeasonForDate(new Date(2027, 0, 1)), 2026);
check('Super Bowl February is still last season', nflSeasonForDate(new Date(2027, 1, 14)), 2026);
check('from March, the new season', nflSeasonForDate(new Date(2027, 2, 1)), 2027);
check('September is that season', nflSeasonForDate(new Date(2026, 8, 10)), 2026);
check('accepts a timestamp', nflSeasonForDate(new Date(2027, 0, 5).getTime()), 2026);

// Which Sleeper seasons to look in for a successor.
check('an in-progress current league needs no search',
    sleeperSeasonsToSearch({ leagueSeason: '2026', leagueStatus: 'in_season', stateSeason: '2026' }), []);
check('a finished league is checked for next year at once',
    sleeperSeasonsToSearch({ leagueSeason: '2026', leagueStatus: 'complete', stateSeason: '2026' }), [2027]);
check('a league behind Sleeper\u2019s season is checked in that season',
    sleeperSeasonsToSearch({ leagueSeason: '2025', leagueStatus: 'complete', stateSeason: '2027' }), [2027, 2026]);
check('a league behind but not marked complete still is',
    sleeperSeasonsToSearch({ leagueSeason: '2025', leagueStatus: 'in_season', stateSeason: '2026' }), [2026]);
check('no season, no search', sleeperSeasonsToSearch({ leagueSeason: null, stateSeason: '2026' }), []);

// Following Yahoo-style "renewed" pointers.
const chain = { a: 'b', b: 'c', c: null };
check('follows to the newest season', await followRenewals('a', async (id) => chain[id]), 'c');
check('not renewed is null', await followRenewals('c', async (id) => chain[id]), null);
check('a loop stops', await followRenewals('x', async (id) => ({ x: 'y', y: 'x' })[id]), 'y');
check('a failing lookup keeps what it has',
    await followRenewals('a', async (id) => { if (id === 'b') throw new Error('down'); return chain[id]; }), 'b');
check('hops are capped', await followRenewals('0', async (id) => String(Number(id) + 1), 3), '3');
check('no start, nothing', await followRenewals(null, async () => 'z'), null);

// The notice itself.
const league = { id: 'db-1', name: 'Couch Commanders League', platform: 'sleeper', sleeper_league_id: 'old-1', is_commissioner: true };
check('a commissioner can update', rolloverNotice({ league, found: { newLeagueId: 'new-1', newSeason: 2027 } }), {
    leagueName: 'Couch Commanders League', newLeagueId: 'new-1', seasonLabel: 'the 2027 season', canUpdate: true,
});
check('a member is told to ask',
    rolloverNotice({ league: { ...league, is_commissioner: false }, found: { newLeagueId: 'new-1', newSeason: 2027 } }).canUpdate, false);
check('already on the new id, no notice', rolloverNotice({ league, found: { newLeagueId: 'old-1' } }), null);
check('dismissed, no notice', rolloverNotice({ league, found: { newLeagueId: 'new-1' }, dismissed: true }), null);
check('nothing found, no notice', rolloverNotice({ league, found: null }), null);
check('ESPN never needs one', rolloverNotice({ league: { ...league, platform: 'espn' }, found: { newLeagueId: 'x' } }), null);
check('an unknown season still reads', rolloverNotice({ league, found: { newLeagueId: 'n' } }).seasonLabel, 'the new season');
check('dismissal is per league and per rollover', rolloverDismissKey('db-1', 'new-1'), 'huddle_rollover_dismissed:db-1:new-1');

console.log(`OK: ${checks} season-rollover checks passed`);
