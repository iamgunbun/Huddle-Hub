import assert from 'node:assert/strict';

// What a team owes is the one number in this app that people argue about with
// real money attached, and it is now worked out in two places at once: the
// manager's own balance on the home page, and the commissioner's ledger. They
// read these functions rather than each counting moves themselves, so these
// checks are the contract between the two screens.
const {
    countMovesByRoster, listMovesForRoster, teamBalance, buildDuesRows, duesTotals, money,
    sleeperIsDefense, espnIsDefense, metaIsDefense,
} = await import('../src/utils/leagueDues.js');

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
// What counts as a chargeable move.
// ---------------------------------------------------------------------------
{
    const txns = [
        // A trade is ONE charge per side however many players move. Counting
        // it per player would bill a 3-for-1 four times.
        { type: 'trade', status: 'complete', roster_ids: [1, 2],
          adds: { p1: 1, p2: 1, p3: 1, p4: 2 } },
        { type: 'waiver', status: 'complete', adds: { p5: 1 } },
        { type: 'free_agent', status: 'complete', adds: { p6: 2, p7: 2 } },
    ];
    const counts = countMovesByRoster({ transactions: txns });
    check('a trade is one move for each side', counts['1'], 2);   // trade + waiver
    check('every add on a claim is charged', counts['2'], 3);     // trade + 2 free agents
}

{
    // Draft picks and lineup/IR moves arrive in the same feed and are adds
    // too. Charging for those turned two waiver claims into five.
    const txns = [
        { type: 'draft', status: 'complete', adds: { p1: 1 } },
        { type: 'commissioner', status: 'complete', adds: { p2: 1 } },
        { type: 'waiver', status: 'complete', adds: { p3: 1 } },
    ];
    check('only trades, waivers and free agents are charged',
        countMovesByRoster({ transactions: txns })['1'], 1);
}

{
    // Sleeper keeps failed and pending claims in the same feed; ESPN's fetcher
    // hands over only completed moves and sets no status at all, so a MISSING
    // status must still count or every ESPN league would owe nothing.
    const txns = [
        { type: 'waiver', status: 'complete', adds: { p1: 1 } },
        { type: 'waiver', status: 'failed', adds: { p2: 1 } },
        { type: 'waiver', status: 'pending', adds: { p3: 1 } },
        { type: 'waiver', adds: { p4: 1 } },
    ];
    check('a failed or pending claim is not charged',
        countMovesByRoster({ transactions: txns })['1'], 2);
}

{
    // Roster ids arrive as numbers from one platform and strings from another.
    const txns = [
        { type: 'waiver', status: 'complete', adds: { p1: 3 } },
        { type: 'waiver', status: 'complete', adds: { p2: '3' } },
        { type: 'trade', status: 'complete', roster_ids: ['3', 4] },
    ];
    check('number and string roster ids are the same team',
        countMovesByRoster({ transactions: txns })['3'], 3);
}

{
    // A malformed trade that names the same side twice must not double-bill.
    const txns = [{ type: 'trade', status: 'complete', roster_ids: [1, 1, 2] }];
    check('a repeated roster in one trade is charged once',
        countMovesByRoster({ transactions: txns })['1'], 1);
}

// ---------------------------------------------------------------------------
// Defenses, which plenty of leagues stream weekly and refuse to charge for.
// ---------------------------------------------------------------------------
{
    const players = { p1: { pos: 'DEF' }, p2: { pos: 'RB' } };
    const txns = [
        { type: 'waiver', status: 'complete', adds: { p1: 1 } },
        { type: 'waiver', status: 'complete', adds: { p2: 1 } },
    ];
    check('defenses are charged when the league charges for them',
        countMovesByRoster({ transactions: txns, isDefense: sleeperIsDefense(players) })['1'], 2);
    check('defenses are skipped when the league excludes them',
        countMovesByRoster({
            transactions: txns, isDefense: sleeperIsDefense(players), excludeDefenses: true,
        })['1'], 1);

    // A trade is charged per side, so excluding defenses cannot change it --
    // otherwise trading only a defense would be a free move.
    check('excluding defenses does not discount a trade',
        countMovesByRoster({
            transactions: [{ type: 'trade', status: 'complete', roster_ids: [1], adds: { p1: 1 } }],
            isDefense: sleeperIsDefense(players), excludeDefenses: true,
        })['1'], 1);
}

{
    // ESPN encodes a defense as a negative pseudo-id, which holds even when
    // its metadata is missing for that player; Yahoo only has the metadata.
    check('an ESPN negative id is a defense', espnIsDefense({})('-16'), true);
    check('an ESPN defense is caught by metadata too', espnIsDefense({ 5: { pos: 'DEF' } })('5'), true);
    check('an ESPN skill player is not a defense', espnIsDefense({ 5: { pos: 'WR' } })('5'), false);
    check('Yahoo reads a defense from its own metadata', metaIsDefense({ 9: { pos: 'DEF' } })('9'), true);
    check('a negative id alone is not a Yahoo defense', metaIsDefense({})('-16'), false);
}

// ---------------------------------------------------------------------------
// The bill.
// ---------------------------------------------------------------------------
{
    const bill = teamBalance({ baseDues: 100, moves: 12, txnFeeAmount: 1, enableTxnFees: true, paid: 50 });
    check('move charges are the count times the fee', bill.txnCharges, 12);
    check('owed is dues plus move charges', bill.owed, 112);
    check('balance is owed less paid', bill.balance, 62);
    check('the count is reported for the breakdown', bill.moves, 12);
    check('the fee is reported for the breakdown', bill.feePerMove, 1);
}

{
    check('fees off means no move charges however many moves',
        teamBalance({ baseDues: 100, moves: 30, txnFeeAmount: 5, enableTxnFees: false }).owed, 100);

    // ?? not ||: a league charging nothing per move has set 0 deliberately,
    // and falling back to 1 would invent a fee it does not charge.
    check('a zero fee is honoured, not defaulted',
        teamBalance({ baseDues: 100, moves: 30, txnFeeAmount: 0, enableTxnFees: true }).owed, 100);
    check('an unset fee falls back to a dollar',
        teamBalance({ baseDues: 0, moves: 4, txnFeeAmount: null, enableTxnFees: true }).owed, 4);
    check('a missing fee falls back to a dollar',
        teamBalance({ baseDues: 0, moves: 4, enableTxnFees: true }).owed, 4);

    check('overpaying shows as a negative balance',
        teamBalance({ baseDues: 100, paid: 120 }).balance, -20);
    check('a blank ledger entry counts as nothing paid',
        teamBalance({ baseDues: 100, paid: undefined }).balance, 100);
    check('a ledger entry stored as text still counts',
        teamBalance({ baseDues: 100, paid: '40' }).balance, 60);
}

// ---------------------------------------------------------------------------
// The table the commissioner actually reads.
// ---------------------------------------------------------------------------
{
    const rosters = [
        { rosterId: '1', teamName: 'Couch Commanders' },
        { rosterId: '2', teamName: 'Gridiron Goblins' },
        { rosterId: '3', teamName: 'Punt Intended' },
    ];
    const rows = buildDuesRows({
        rosters,
        movesByRoster: { 1: 12, 2: 3 },
        ledger: { 1: 50, 2: 125 },
        baseDues: 100,
        txnFeeAmount: 2,
        enableTxnFees: true,
    });

    check('a row is kept for every roster', rows.length, 3);
    check('rows keep the order they were given',
        rows.map(r => r.teamName), ['Couch Commanders', 'Gridiron Goblins', 'Punt Intended']);
    check('the team details survive the merge', rows[0].teamName, 'Couch Commanders');
    check('charges land on the right team', rows[0].owed, 124);
    check('a team that has overpaid shows negative', rows[1].balance, 106 - 125);
    check('a team with no moves still owes its dues', rows[2].owed, 100);
    check('a team with no ledger entry has paid nothing', rows[2].paid, 0);

    const totals = duesTotals(rows);
    check('totals add the moves', totals.moves, 15);
    check('totals add what is owed', totals.owed, 124 + 106 + 100);
    check('totals add what is collected', totals.paid, 175);
    check('totals add the outstanding balance', totals.balance, (124 + 106 + 100) - 175);
    check('totals of nothing are zero, not NaN', duesTotals([]).owed, 0);
}

// ---------------------------------------------------------------------------
// Explaining a total. The itemised list is what a disputed bill is checked
// against, so it has to agree with the count exactly -- a list that disagrees
// with the number beside it is worse than no list.
// ---------------------------------------------------------------------------
{
    const players = { p1: { pos: 'DEF' }, p2: { pos: 'RB' }, p3: { pos: 'WR' } };
    const txns = [
        { type: 'trade', status: 'complete', roster_ids: [1, 2], leg: 3 },
        { type: 'waiver', status: 'complete', adds: { p1: 1 }, leg: 4 },
        { type: 'free_agent', status: 'complete', adds: { p2: 1 }, leg: 5 },
        { type: 'waiver', status: 'failed', adds: { p3: 1 }, leg: 6 },
        { type: 'waiver', status: 'complete', adds: { p3: 2 }, leg: 7 },
    ];
    const args = { transactions: txns, isDefense: sleeperIsDefense(players) };

    const listed = listMovesForRoster({ ...args, rosterId: 1 });
    check('the list is only this roster\u2019s moves', listed.length, 3);
    check('the list agrees with the count',
        listed.length, countMovesByRoster(args)['1']);
    check('the list names the week a move happened', listed.map(m => m.week), [3, 4, 5]);
    check('the list marks which add was a defense',
        listed.filter(m => m.isDefense).map(m => m.playerId), ['p1']);

    const excluded = { ...args, excludeDefenses: true };
    check('excluding defenses drops them from the list too',
        listMovesForRoster({ ...excluded, rosterId: 1 }).length, 2);
    check('the excluded list still agrees with the count',
        listMovesForRoster({ ...excluded, rosterId: 1 }).length,
        countMovesByRoster(excluded)['1']);
    check('a roster with no moves lists nothing',
        listMovesForRoster({ ...args, rosterId: 99 }), []);
}

// ---------------------------------------------------------------------------
// Money, the way a ledger prints it.
// ---------------------------------------------------------------------------
{
    check('a whole amount drops the cents', money(112), '$112');
    check('a part amount keeps them', money(112.5), '$112.50');
    check('zero is zero', money(0), '$0');
    check('a negative keeps its sign outside the symbol', money(-20), '-$20');
    check('nothing at all is zero', money(undefined), '$0');
}

console.log(`OK: ${checks} league-dues checks passed`);
