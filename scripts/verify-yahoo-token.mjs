import assert from 'node:assert/strict';

// A dead Yahoo refresh token is the failure that takes every Yahoo league in
// the app down at once, and it did: production logged the same invalid_grant
// 80 times over sixteen days while the pages just rendered empty. Two things
// are checked here. First, that a burst of calls cannot race each other into
// writing a token Yahoo has already rotated past -- that is how a row goes
// permanently bad rather than just briefly stale. Second, that only the
// genuinely terminal failure asks the user to reconnect, because prompting an
// OAuth round trip for a 503 fixes nothing.
// api/yahoo-proxy.js builds its Supabase client at module load time, the same
// pattern every other api/*.js file uses, so reaching the exported token logic
// needs these set. Dummy values: nothing here ever talks to Supabase or Yahoo,
// every dependency is injected. The import has to be dynamic -- a static one
// is hoisted above these assignments and would see them too late.
process.env.VITE_SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'dummy-key-for-verify-script-only';

const { resolveAccessToken, EXPIRY_SAFETY_MARGIN_MS } = await import('../api/yahoo-proxy.js');
const { noteYahooResponse, isYahooSessionExpired, markYahooSessionHealthy } =
    await import('../src/utils/yahooAuthState.js');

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

const USER = 'user-1';
const NOW = 1_700_000_000_000;

// A stand-in for the user_integrations row, with the compare-and-swap the
// real writer does: the update only lands while the row still holds the token
// the refresh started from.
const makeStore = (row) => {
    const state = { row: { ...row }, writes: 0, rejectedWrites: 0, reads: 0 };
    return {
        state,
        readRow: async () => { state.reads++; return state.row ? { ...state.row } : null; },
        writeTokens: async ({ previousRefreshToken, accessToken, refreshToken, expiresAt }) => {
            if (state.row?.refresh_token !== previousRefreshToken) {
                state.rejectedWrites++;
                return false;
            }
            state.writes++;
            state.row = { ...state.row, access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt };
            return true;
        },
    };
};

const expiredRow = () => ({
    user_id: USER,
    access_token: 'stale-access',
    refresh_token: 'RT1',
    expires_at: new Date(NOW - 60_000).toISOString(),
});

// ---------------------------------------------------------------------------
// A still-valid token never touches Yahoo.
// ---------------------------------------------------------------------------
{
    const store = makeStore({ ...expiredRow(), access_token: 'good', expires_at: new Date(NOW + 3_600_000).toISOString() });
    let refreshes = 0;
    const deps = {
        cache: new Map(),
        readRow: store.readRow,
        writeTokens: store.writeTokens,
        refreshWithYahoo: async () => { refreshes++; return { ok: true, accessToken: 'x', refreshToken: 'y', expiresIn: 3600 }; },
        now: () => NOW,
    };
    const result = await resolveAccessToken(USER, deps);
    check('a live token is returned as-is', result.accessToken, 'good');
    check('a live token triggers no refresh', refreshes, 0);
}

// A token inside the safety margin is treated as already gone, or it expires
// in Yahoo's hands partway through the request it was handed to.
{
    const store = makeStore({ ...expiredRow(), expires_at: new Date(NOW + EXPIRY_SAFETY_MARGIN_MS - 1_000).toISOString() });
    let refreshes = 0;
    const deps = {
        cache: new Map(),
        readRow: store.readRow,
        writeTokens: store.writeTokens,
        refreshWithYahoo: async () => { refreshes++; return { ok: true, accessToken: 'fresh', refreshToken: 'RT2', expiresIn: 3600 }; },
        now: () => NOW,
    };
    await resolveAccessToken(USER, deps);
    check('a token inside the safety margin is refreshed early', refreshes, 1);
}

// ---------------------------------------------------------------------------
// The race: a burst of calls hitting an expired token at the same instant.
// ---------------------------------------------------------------------------
{
    const store = makeStore(expiredRow());
    let issued = 0;
    const deps = {
        cache: new Map(),
        readRow: store.readRow,
        writeTokens: store.writeTokens,
        // Yahoo rotates on every refresh: each caller would get its own token.
        refreshWithYahoo: async () => {
            issued++;
            await new Promise((r) => setTimeout(r, 1));
            return { ok: true, accessToken: `AT${issued}`, refreshToken: `RT${issued + 1}`, expiresIn: 3600 };
        },
        now: () => NOW,
    };

    const burst = await Promise.all(
        Array.from({ length: 12 }, () => resolveAccessToken(USER, deps))
    );

    check('a 12-call burst refreshes exactly once', issued, 1);
    check('the burst writes the row once', store.state.writes, 1);
    check('every caller in the burst gets the same token',
        new Set(burst.map((r) => r.accessToken)).size, 1);
    check('the row ends on the token Yahoo last issued', store.state.row.refresh_token, 'RT2');
}

// Two instances that each ran their own refresh: the loser must not overwrite
// the winner's tokens, and must end up using the winner's instead of its own.
{
    const store = makeStore(expiredRow());
    // The winner already rotated the row to RT2 / AT-winner.
    await store.writeTokens({
        previousRefreshToken: 'RT1',
        accessToken: 'AT-winner',
        refreshToken: 'RT2',
        expiresAt: new Date(NOW + 3_600_000).toISOString(),
    });

    const deps = {
        cache: new Map(),
        // The loser read the row before that write landed.
        readRow: async (...args) => {
            if (deps._first === undefined) { deps._first = true; return expiredRow(); }
            return store.readRow(...args);
        },
        writeTokens: store.writeTokens,
        refreshWithYahoo: async () => ({ ok: true, accessToken: 'AT-loser', refreshToken: 'RT-loser', expiresIn: 3600 }),
        now: () => NOW,
    };

    const result = await resolveAccessToken(USER, deps);
    check('the losing refresh is rejected by the compare-and-swap', store.state.rejectedWrites, 1);
    check('the losing refresh does not clobber the live token', store.state.row.refresh_token, 'RT2');
    check('the loser falls back to the winner’s access token', result.accessToken, 'AT-winner');
}

// Yahoo does not always return a refresh token on a refresh, and the existing
// one stays valid when it doesn't. Storing the undefined would brick the row.
{
    const store = makeStore(expiredRow());
    const deps = {
        cache: new Map(),
        readRow: store.readRow,
        writeTokens: store.writeTokens,
        refreshWithYahoo: async () => ({ ok: true, accessToken: 'AT9', refreshToken: undefined, expiresIn: 3600 }),
        now: () => NOW,
    };
    await resolveAccessToken(USER, deps);
    check('an omitted refresh token keeps the existing one', store.state.row.refresh_token, 'RT1');
    check('an omitted refresh token still stores the new access token', store.state.row.access_token, 'AT9');
}

// ---------------------------------------------------------------------------
// Which failures mean "reconnect", and which mean "try again later".
// ---------------------------------------------------------------------------
const refreshFailure = async (status, body) => {
    const store = makeStore(expiredRow());
    const deps = {
        cache: new Map(),
        readRow: store.readRow,
        writeTokens: store.writeTokens,
        refreshWithYahoo: async () => ({ ok: false, status, body }),
        now: () => NOW,
    };
    return resolveAccessToken(USER, deps);
};

{
    // The exact body production returned, 80 times.
    const dead = await refreshFailure(400, '{"error":"invalid_grant","error_description":"Invalid refresh token"}');
    check('invalid_grant answers 401', dead.error.status, 401);
    check('invalid_grant asks for a reconnect', dead.error.body.reauthRequired, true);

    const blip = await refreshFailure(503, 'Service Unavailable');
    check('a 503 answers 401 so the call still fails closed', blip.error.status, 401);
    check('a 503 does NOT ask for a reconnect', blip.error.body.reauthRequired, false);

    const throttled = await refreshFailure(429, 'Too Many Requests');
    check('a rate limit does NOT ask for a reconnect', throttled.error.body.reauthRequired, false);
}

// No row at all is the other half of "we cannot act as you", and the fix is
// the same reconnect.
{
    const deps = {
        cache: new Map(),
        readRow: async () => null,
        writeTokens: async () => true,
        refreshWithYahoo: async () => { throw new Error('must not reach Yahoo'); },
        now: () => NOW,
    };
    const result = await resolveAccessToken(USER, deps);
    check('an unlinked account answers 401', result.error.status, 401);
    check('an unlinked account asks for a reconnect', result.error.body.reauthRequired, true);
}

// ---------------------------------------------------------------------------
// The client-side signal the banner reads.
// ---------------------------------------------------------------------------
{
    markYahooSessionHealthy();
    check('nothing is flagged before a call fails', isYahooSessionExpired(), false);

    noteYahooResponse(503);
    check('a 503 does not raise the reconnect prompt', isYahooSessionExpired(), false);
    noteYahooResponse(429);
    check('a rate limit does not raise the reconnect prompt', isYahooSessionExpired(), false);

    noteYahooResponse(401);
    check('a 401 raises the reconnect prompt', isYahooSessionExpired(), true);

    noteYahooResponse(500);
    check('an unrelated 500 does not clear the prompt', isYahooSessionExpired(), true);

    noteYahooResponse(200);
    check('a successful call clears the prompt', isYahooSessionExpired(), false);

    // Subscribers are how the banner hears about it mid-session.
    let heard = [];
    const unsubscribe = ((await import('../src/utils/yahooAuthState.js')).subscribeYahooSession)((v) => heard.push(v));
    noteYahooResponse(401);
    noteYahooResponse(401);
    noteYahooResponse(200);
    unsubscribe();
    check('subscribers hear each change once, not each call', heard, [true, false]);
    markYahooSessionHealthy();
}

console.log(`OK: ${checks} yahoo-token checks passed`);
