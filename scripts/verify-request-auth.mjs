import assert from 'node:assert/strict';

// Several api/ routes used to act as whichever user a request NAMED: take a
// `userId` from the body and use that person's stored Yahoo tokens or ESPN
// cookies. The repository is public, so anyone could. These check the two
// pieces every such route now relies on: who the verified caller is, and a
// Yahoo connect `state` that can't be written for somebody else.
const { bearerToken, verifiedUser, rejectUnauthenticated } = await import('../src/utils/requestAuth.js');
const { signOAuthState, verifyOAuthState, stateNonce, STATE_TTL_MS } = await import('../src/utils/oauthState.js');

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
// Reading the bearer token.
// ---------------------------------------------------------------------------
check('a bearer token is read', bearerToken({ headers: { authorization: 'Bearer abc.def.ghi' } }), 'abc.def.ghi');
check('the scheme is case-insensitive', bearerToken({ headers: { authorization: 'bearer tok' } }), 'tok');
check('trailing space is tolerated', bearerToken({ headers: { authorization: 'Bearer tok  ' } }), 'tok');
check('no header is no token', bearerToken({ headers: {} }), null);
check('no request is no token', bearerToken(undefined), null);
check('another scheme is no token', bearerToken({ headers: { authorization: 'Basic dXNlcjpwYXNz' } }), null);
check('a bare "Bearer" is no token', bearerToken({ headers: { authorization: 'Bearer' } }), null);
check('two words after Bearer is no token', bearerToken({ headers: { authorization: 'Bearer a b' } }), null);

// ---------------------------------------------------------------------------
// The verified user: whatever Supabase Auth says the token belongs to.
// ---------------------------------------------------------------------------
const authWith = (handler) => ({ auth: { getUser: handler } });
const req = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {}, body: { userId: 'someone-else' } });

{
    let askedWith = null;
    const supabase = authWith(async (t) => { askedWith = t; return { data: { user: { id: 'real-user' } }, error: null }; });
    const user = await verifiedUser(supabase, req('good-token'));
    check('the verified user is the token\u2019s owner', user?.id, 'real-user');
    check('Auth is asked about the token, not the body', askedWith, 'good-token');

    let called = false;
    const untouched = authWith(async () => { called = true; return { data: { user: { id: 'x' } } }; });
    check('no token is no user', await verifiedUser(untouched, req(null)), null);
    check('no token never reaches Auth', called, false);

    check('a token Auth rejects is no user',
        await verifiedUser(authWith(async () => ({ data: { user: null }, error: { message: 'invalid JWT' } })), req('bad')), null);
    check('Auth being unreachable is no user',
        await verifiedUser(authWith(async () => { throw new Error('network'); }), req('tok')), null);
    check('a user with no id is no user',
        await verifiedUser(authWith(async () => ({ data: { user: {} }, error: null })), req('tok')), null);
}

{
    // The short cache: a burst of proxy calls asks Auth once, not once each.
    let asks = 0;
    const supabase = authWith(async () => { asks += 1; return { data: { user: { id: 'cached-user' } }, error: null }; });
    const T = 1_700_000_000_000;
    await verifiedUser(supabase, req('burst-token'), { now: T });
    const again = await verifiedUser(supabase, req('burst-token'), { now: T + 5_000 });
    check('a repeat inside a minute is answered from the cache', [asks, again?.id], [1, 'cached-user']);
    await verifiedUser(supabase, req('burst-token'), { now: T + 61_000 });
    check('after a minute Auth is asked again', asks, 2);

    // Never past the token's own expiry.
    const exp = Math.floor((T + 10_000) / 1000);
    const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
    await verifiedUser(supabase, req(jwt), { now: T });
    await verifiedUser(supabase, req(jwt), { now: T + 11_000 });
    check('a cached token is re-checked once it has expired', asks, 4);

    // Refusals are never remembered.
    let refusals = 0;
    const strict = authWith(async () => { refusals += 1; return { data: { user: null }, error: { message: 'bad' } }; });
    await verifiedUser(strict, req('nope'), { now: T });
    await verifiedUser(strict, req('nope'), { now: T + 1 });
    check('a refused token is asked about every time', refusals, 2);

    // Another client never sees this one's answers.
    let otherAsks = 0;
    const other = authWith(async () => { otherAsks += 1; return { data: { user: null }, error: { message: 'revoked' } }; });
    check('separate clients keep separate caches', await verifiedUser(other, req('burst-token'), { now: T + 1 }), null);
    check('so the other client asked Auth itself', otherAsks, 1);
}

{
    // 403, not 401: the app reads a 401 from the Yahoo proxy as "reconnect Yahoo".
    let status = null, body = null;
    const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
    rejectUnauthenticated(res);
    check('a missing session is a 403', status, 403);
    check('and says a session is what is missing', body.sessionRequired, true);
}

// ---------------------------------------------------------------------------
// The Yahoo connect state.
// ---------------------------------------------------------------------------
const SECRET = 'server-secret-for-tests';
const NOW = 1_800_000_000_000;

{
    const state = signOAuthState({ userId: 'user-42', secret: SECRET, now: NOW });
    const fresh = verifyOAuthState({ state, secret: SECRET, now: NOW + 1000 });
    check('a fresh state verifies', [fresh.ok, fresh.userId], [true, 'user-42']);
    check('and carries the nonce its cookie must match', fresh.nonce, stateNonce(state));
    check('the nonce is not empty', typeof fresh.nonce === 'string' && fresh.nonce.length >= 16, true);
    check('a junk state has no nonce', stateNonce('###'), null);
    check('it is still good just before expiry',
        verifyOAuthState({ state, secret: SECRET, now: NOW + STATE_TTL_MS }).ok, true);
    check('it expires', verifyOAuthState({ state, secret: SECRET, now: NOW + STATE_TTL_MS + 1 }).reason, 'expired');

    check('two states for the same user differ',
        signOAuthState({ userId: 'user-42', secret: SECRET, now: NOW }) === state, false);

    // The attack this exists to stop: naming someone else's user id.
    const [payload, sig] = state.split('.');
    const forged = Buffer.from(JSON.stringify({ u: 'victim', n: 'x', e: NOW + 60_000 })).toString('base64url');
    check('a payload naming another user is refused',
        verifyOAuthState({ state: `${forged}.${sig}`, secret: SECRET, now: NOW }).reason, 'bad_signature');
    check('a state signed with another secret is refused',
        verifyOAuthState({ state, secret: 'some-other-secret', now: NOW }).reason, 'bad_signature');
    check('a truncated signature is refused',
        verifyOAuthState({ state: `${payload}.${sig.slice(0, 10)}`, secret: SECRET, now: NOW }).reason, 'bad_signature');

    // What the old flow sent: a bare user id.
    check('a bare user id is refused', verifyOAuthState({ state: 'user-42', secret: SECRET, now: NOW }).reason, 'malformed');
    check('nothing is refused', verifyOAuthState({ state: '', secret: SECRET, now: NOW }).reason, 'missing');
    check('three parts is refused', verifyOAuthState({ state: 'a.b.c', secret: SECRET, now: NOW }).reason, 'malformed');
    check('no server secret refuses everything',
        verifyOAuthState({ state, secret: '', now: NOW }).ok, false);

    // A correctly signed payload that isn't ours in shape.
    const { createHmac } = await import('node:crypto');
    const key = createHmac('sha256', 'huddle-yahoo-oauth-state').update(SECRET).digest();
    const junk = Buffer.from('not json').toString('base64url');
    const junkSig = createHmac('sha256', key).update(junk).digest().toString('base64url');
    check('a signed payload that is not JSON is refused',
        verifyOAuthState({ state: `${junk}.${junkSig}`, secret: SECRET, now: NOW }).reason, 'malformed');

    let threw = false;
    try { signOAuthState({ userId: '', secret: SECRET }); } catch { threw = true; }
    check('signing needs a user', threw, true);
}

console.log(`OK: ${checks} request-auth checks passed`);
