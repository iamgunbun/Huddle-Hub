import assert from 'node:assert/strict';

// Joining a league means claiming a team, and the database allows one account
// per team. That is exactly what broke ESPN: every ESPN member was stored under
// the LEAGUE's name, so the second person to join collided with the first and
// was turned away. These checks cover how each platform names a person's team,
// and the one rule the whole thing rests on -- a team is either yours,
// someone else's, or free, and the app has to know which.
const { findOwnYahooTeam, findEspnTeamBySwid, claimableTeams, teamIsUnresolved } =
    await import('../src/utils/teamIdentity.js');

let checks = 0;
const check = (name, actual, expected) => {
    try {
        assert.deepEqual(actual, expected);
        checks++;
    } catch (err) {
        console.error(`FAIL: ${name}`);
        throw err;
    }
};

// ---------------------------------------------------------------------------
// Yahoo: the account's own teams, keyed by league.
// ---------------------------------------------------------------------------
{
    const own = {
        '449.l.811308': { teamKey: '449.l.811308.t.4', teamName: 'Couch Commanders', isCommissioner: false },
        '461.l.902114': { teamKey: '461.l.902114.t.7', teamName: 'Couch Commanders', isCommissioner: true },
        '461.l.555000': { teamKey: '461.l.555000.t.2', teamName: 'Punt Intended', isCommissioner: false },
    };

    check('an exact league key finds the team',
        findOwnYahooTeam(own, '461.l.555000')?.teamName, 'Punt Intended');
    check('the matched league key is reported back',
        findOwnYahooTeam(own, '461.l.555000')?.leagueKey, '461.l.555000');
    check('commissioner status travels with the team',
        findOwnYahooTeam(own, '461.l.902114')?.isCommissioner, true);
    check('a league the account is not in finds nothing',
        findOwnYahooTeam(own, '461.l.123456'), null);

    // The "nfl.l.<id>" alias means "this id in the current season".
    check('the nfl alias matches the same league id',
        findOwnYahooTeam(own, 'nfl.l.555000')?.teamName, 'Punt Intended');
    check('the alias resolves to the real season key',
        findOwnYahooTeam(own, 'nfl.l.555000')?.leagueKey, '461.l.555000');
    check('the alias does not match a different league id',
        findOwnYahooTeam(own, 'nfl.l.5550'), null);

    // A stored key is the season the league was first connected. Someone who
    // joined a later season only has a team in that later season's key, which
    // is reached through the league's renewed pointer.
    check('a later season in the renew chain is found',
        findOwnYahooTeam(own, ['449.l.700000', '461.l.902114'])?.leagueKey, '461.l.902114');
    check('the earliest season with a team wins',
        findOwnYahooTeam(own, ['449.l.811308', '461.l.902114'])?.leagueKey, '449.l.811308');
    check('empty candidates find nothing', findOwnYahooTeam(own, []), null);
    check('an account with no teams finds nothing', findOwnYahooTeam({}, '461.l.555000'), null);
    check('a missing own-teams list finds nothing', findOwnYahooTeam(undefined, '461.l.555000'), null);
}

// ---------------------------------------------------------------------------
// ESPN: teams list their owners by SWID.
// ---------------------------------------------------------------------------
{
    const rosters = {
        1: { roster_id: 1, team_name: 'Gridiron Goblins', owner_id: '{AAAA-1111}', co_owners: [] },
        2: { roster_id: 2, team_name: 'Lawn Chair Legends', owner_id: '{BBBB-2222}', co_owners: ['{CCCC-3333}'] },
        3: { roster_id: 3, team_name: 'Hail Mary Hooligans', owner_id: 'team-3', co_owners: [] },
    };

    check('a SWID finds the team it owns',
        findEspnTeamBySwid(rosters, '{AAAA-1111}')?.team_name, 'Gridiron Goblins');
    check('a co-owner SWID finds the shared team',
        findEspnTeamBySwid(rosters, '{CCCC-3333}')?.team_name, 'Lawn Chair Legends');
    // Copy-pasted out of browser dev tools, a SWID often loses its braces.
    check('a SWID without its braces still matches',
        findEspnTeamBySwid(rosters, 'BBBB-2222')?.team_name, 'Lawn Chair Legends');
    check('a SWID in another case still matches',
        findEspnTeamBySwid(rosters, '{aaaa-1111}')?.team_name, 'Gridiron Goblins');
    check('a SWID that owns nothing finds nothing', findEspnTeamBySwid(rosters, '{DDDD-4444}'), null);
    check('no SWID finds nothing', findEspnTeamBySwid(rosters, null), null);
    check('an ownerless team is not matched by a placeholder',
        findEspnTeamBySwid(rosters, 'team-3'), null);
}

// ---------------------------------------------------------------------------
// The picker: every team, and whose it is.
// ---------------------------------------------------------------------------
{
    const rosters = {
        1: { roster_id: 1, team_name: 'Gridiron Goblins', avatar: 'g.png' },
        2: { roster_id: 2, team_name: 'Lawn Chair Legends' },
        3: { roster_id: 3, team_name: 'Bench Warmers Anon.' },
        4: { roster_id: 4, team_name: '' },
    };
    const claims = [
        { user_id: 'me', team_name: 'gridiron   GOBLINS' },
        { user_id: 'them', team_name: 'Lawn Chair Legends' },
    ];
    const list = claimableTeams(rosters, claims, 'me');

    check('a team with no name is not offered', list.length, 3);
    check('teams are listed alphabetically',
        list.map(t => t.teamName), ['Bench Warmers Anon.', 'Gridiron Goblins', 'Lawn Chair Legends']);
    check('my own claim is recognised despite case and spacing',
        list.find(t => t.teamName === 'Gridiron Goblins').mine, true);
    check('my own claim is not "taken"',
        list.find(t => t.teamName === 'Gridiron Goblins').takenByOther, false);
    check('another account\u2019s claim is marked taken',
        list.find(t => t.teamName === 'Lawn Chair Legends').takenByOther, true);
    check('an unclaimed team is free',
        [list[0].mine, list[0].takenByOther], [false, false]);
    check('the roster id comes through as text', list[0].rosterId, '3');
    check('the avatar comes through', list.find(t => t.teamName === 'Gridiron Goblins').avatar, 'g.png');

    // Signed out: nothing can be "mine", and every claim belongs to someone else.
    const anon = claimableTeams(rosters, claims, null);
    check('with no account, nothing is mine', anon.some(t => t.mine), false);
    check('with no account, every claim is taken', anon.filter(t => t.takenByOther).length, 2);
}

// ---------------------------------------------------------------------------
// Repairing a membership whose team was never identified.
// ---------------------------------------------------------------------------
{
    const rosters = {
        1: { roster_id: 1, team_name: 'Gridiron Goblins' },
        2: { roster_id: 2, team_name: 'Lawn Chair Legends' },
    };
    // The exact shape of the ESPN bug: stored under the league's name.
    check('a membership stored under the league name is unresolved',
        teamIsUnresolved(rosters, 'The Sunday Scaries League'), true);
    check('a membership with no team name is unresolved', teamIsUnresolved(rosters, null), true);
    check('a membership naming a real team is resolved',
        teamIsUnresolved(rosters, 'lawn chair  legends'), false);
    check('a team the platform flags as mine is resolved, whatever is stored',
        teamIsUnresolved({ ...rosters, 3: { roster_id: 3, team_name: 'X', is_owned_by_current_login: true } }, 'wrong'), false);
    // A failed load must not nag someone to re-pick a team they already have.
    check('no rosters loaded is not reported as unresolved', teamIsUnresolved({}, 'anything'), false);
}

console.log(`OK: ${checks} team-identity checks passed`);
