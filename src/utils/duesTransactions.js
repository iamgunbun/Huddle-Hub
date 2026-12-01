import { isEspnLeagueId, isYahooLeagueId } from './platformIds';
import { fetchESPNTransactions } from './espnService';
import { fetchYahooTransactions } from './yahooService';
import { sleeperIsDefense, espnIsDefense, metaIsDefense } from './leagueDues';

/**
 * One league's transaction feed, in the shape the dues maths expects.
 *
 * All three platforms are normalised to Sleeper's shape already -- a move is
 * { type, status, adds: { playerId: rosterId }, roster_ids } whichever one it
 * came from -- so the only thing that actually differs here is where the feed
 * is fetched from and how a defense is recognised in it.
 */

// Sleeper serves transactions a week at a time and has no "all weeks"
// endpoint. 0 is the pre-season leg, where off-season adds land.
const SLEEPER_LEGS = 19;

export const fetchDuesTransactions = async (leagueId, { playersById = {} } = {}) => {
    if (!leagueId) return { transactions: [], isDefense: () => false, platform: null, supported: false };

    try {
        if (isEspnLeagueId(leagueId)) {
            const { transactions, playerMeta } = await fetchESPNTransactions(leagueId);
            return {
                transactions: transactions || [],
                isDefense: espnIsDefense(playerMeta || {}),
                platform: 'espn',
                supported: true,
            };
        }

        if (isYahooLeagueId(leagueId)) {
            const { transactions, playerMeta } = await fetchYahooTransactions(leagueId);
            return {
                transactions: transactions || [],
                isDefense: metaIsDefense(playerMeta || {}),
                platform: 'yahoo',
                supported: true,
            };
        }

        // Sleeper. Legs are fetched together rather than in sequence: a
        // nineteen-deep await chain is most of this screen's load time.
        const legs = await Promise.all(
            Array.from({ length: SLEEPER_LEGS }, (_, leg) =>
                fetch(`https://api.sleeper.app/v1/league/${leagueId}/transactions/${leg}`)
                    .then((res) => (res.ok ? res.json() : []))
                    .catch(() => [])
            )
        );

        return {
            transactions: legs.flat().filter(Boolean),
            isDefense: sleeperIsDefense(playersById),
            platform: 'sleeper',
            supported: true,
        };
    } catch (err) {
        // A feed that can't be read must not silently read as "nobody owes
        // anything for moves" -- the caller is told so it can say so.
        console.error('Could not load transactions for dues', { leagueId, err });
        return { transactions: [], isDefense: () => false, platform: null, supported: false, failed: true };
    }
};
