/**
 * What each team owes the league.
 *
 * A balance is two numbers, and only one of them is ever typed in: the
 * season's base dues, and whatever that team's moves have cost them. The
 * second one was being worked out on the home page, for the signed-in
 * manager only -- so the commissioner running the ledger could see what
 * everyone had PAID but had to count everyone's waiver claims by hand to know
 * what they owed. Both screens now read the counting rules from here, because
 * two copies of "what counts as a chargeable move" is how a league ends up
 * arguing about a number the app printed twice differently.
 */

// Drafting a player is an add too, and lineup and IR moves are adds in the
// raw feed as well. Charging for those turned two waiver claims into five.
const CHARGEABLE_TYPES = new Set(['trade', 'waiver', 'free_agent']);

/**
 * How many chargeable moves each roster has made, keyed by roster id.
 *
 * One pass over the league's transactions returns every team at once, rather
 * than re-walking the same feed per manager.
 */
export const countMovesByRoster = ({
    transactions = [],
    isDefense = () => false,
    excludeDefenses = false,
} = {}) => {
    const counts = {};
    const bump = (rosterId) => {
        const key = String(rosterId);
        counts[key] = (counts[key] || 0) + 1;
    };

    (transactions || []).forEach((txn) => {
        if (!txn || !CHARGEABLE_TYPES.has(txn.type)) return;

        // Sleeper reports vetoed and pending moves alongside completed ones.
        // ESPN's fetcher hands over only completed moves and sets no status at
        // all, so a MISSING status is not a reason to skip -- only a status
        // that is present and isn't 'complete'.
        if (txn.status && txn.status !== 'complete') return;

        if (txn.type === 'trade') {
            // One charge per side, however many players moved: a 3-for-1 is
            // still a single move for each team in it.
            const seen = new Set();
            (txn.roster_ids || []).forEach((rosterId) => {
                if (rosterId === null || rosterId === undefined) return;
                const key = String(rosterId);
                if (seen.has(key)) return;
                seen.add(key);
                bump(key);
            });
            return;
        }

        // A waiver or free-agent claim is charged per player added.
        Object.entries(txn.adds || {}).forEach(([playerId, rosterId]) => {
            if (rosterId === null || rosterId === undefined) return;
            if (excludeDefenses && isDefense(playerId)) return;
            bump(rosterId);
        });
    });

    return counts;
};

/**
 * The moves one roster was actually charged for.
 *
 * Only for explaining a total: a manager who disputes their bill gets the
 * list rather than an argument. Counting still goes through
 * countMovesByRoster so the two can never disagree.
 */
export const listMovesForRoster = ({
    transactions = [],
    rosterId,
    isDefense = () => false,
    excludeDefenses = false,
} = {}) => {
    const want = String(rosterId ?? '');
    const moves = [];

    (transactions || []).forEach((txn) => {
        if (!txn || !CHARGEABLE_TYPES.has(txn.type)) return;
        if (txn.status && txn.status !== 'complete') return;

        if (txn.type === 'trade') {
            if ((txn.roster_ids || []).some((rid) => String(rid) === want)) {
                moves.push({ type: 'trade', week: txn.leg ?? null });
            }
            return;
        }

        Object.entries(txn.adds || {}).forEach(([playerId, toRoster]) => {
            if (String(toRoster) !== want) return;
            const def = isDefense(playerId);
            if (excludeDefenses && def) return;
            moves.push({ type: txn.type, week: txn.leg ?? null, playerId, isDefense: def });
        });
    });

    return moves;
};

// Sleeper marks a defense with pos "DEF" in its player map.
export const sleeperIsDefense = (playersById) => (playerId) =>
    playersById?.[playerId]?.pos === 'DEF';

// ESPN and Yahoo both send their own player details alongside the feed,
// because neither one's ids line up with the shared Sleeper dictionary.
export const metaIsDefense = (playerMeta) => (playerId) =>
    playerMeta?.[playerId]?.pos === 'DEF';

// ESPN additionally encodes a defense as a negative pseudo-id, which is true
// even when its metadata is missing for that player.
export const espnIsDefense = (playerMeta) => (playerId) =>
    metaIsDefense(playerMeta)(playerId) || Number(playerId) < 0;

/**
 * One team's bill: dues, move charges, what they've paid, what's left.
 *
 * Every field is returned rather than just the balance, because the whole
 * point of showing this to a commissioner is that a manager can ask "why do I
 * owe that?" and get an itemised answer.
 */
export const teamBalance = ({
    baseDues = 0,
    moves = 0,
    txnFeeAmount = 1,
    enableTxnFees = false,
    paid = 0,
} = {}) => {
    const dues = Number(baseDues) || 0;
    // ?? not ||: a league that charges nothing per move has set 0 deliberately,
    // and falling back to 1 there would invent a fee it does not charge.
    const feePerMove = Number(txnFeeAmount ?? 1) || 0;
    const moveCount = Number(moves) || 0;
    const txnCharges = enableTxnFees ? moveCount * feePerMove : 0;
    const owed = dues + txnCharges;
    const paidAmount = Number(paid) || 0;

    return {
        dues,
        moves: moveCount,
        feePerMove,
        txnCharges,
        owed,
        paid: paidAmount,
        balance: owed - paidAmount,
    };
};

/**
 * The ledger table, one row per roster, already totalled.
 *
 * Rosters keep the order they were given; the caller decides that, because on
 * the dues screen it is the league's own roster order and reordering rows
 * under a commissioner mid-edit would be its own bug.
 */
export const buildDuesRows = ({
    rosters = [],
    movesByRoster = {},
    ledger = {},
    baseDues = 0,
    txnFeeAmount = 1,
    enableTxnFees = false,
} = {}) => (rosters || []).map((roster) => {
    const key = String(roster?.rosterId ?? '');
    return {
        ...roster,
        ...teamBalance({
            baseDues,
            moves: movesByRoster?.[key] || 0,
            txnFeeAmount,
            enableTxnFees,
            paid: ledger?.[key],
        }),
    };
});

/** League-wide totals for the footer row. */
export const duesTotals = (rows = []) => (rows || []).reduce((acc, row) => ({
    moves: acc.moves + (row.moves || 0),
    txnCharges: acc.txnCharges + (row.txnCharges || 0),
    owed: acc.owed + (row.owed || 0),
    paid: acc.paid + (row.paid || 0),
    balance: acc.balance + (row.balance || 0),
}), { moves: 0, txnCharges: 0, owed: 0, paid: 0, balance: 0 });

/** Money, the way a ledger shows it: no cents when there are none. */
export const money = (value) => {
    const n = Number(value) || 0;
    const whole = Number.isInteger(n);
    return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(whole ? 0 : 2)}`;
};
