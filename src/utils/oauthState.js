// The `state` round-tripped through Yahoo's consent screen.
//
// Server-side only (it needs Node's crypto); imported by api/yahoo-auth.js and
// api/yahoo-callback.js, never by the app.
//
// The callback has to know which Huddle account to attach the Yahoo tokens
// to, and the only thing it gets back from Yahoo is this string. It used to be
// the bare user id, taken from the URL that started the flow -- so anyone
// could start a Yahoo connect naming somebody else's id and have their own
// Yahoo account attached to that person's Huddle account. Now the user id is
// only ever written here after the session that asked has been verified, and
// signed so the callback can tell it was written here and nowhere else.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Long enough to get through Yahoo's sign-in and consent screens, short
// enough that a leaked link is useless soon after.
export const STATE_TTL_MS = 10 * 60 * 1000;

const encode = (value) => Buffer.from(value).toString('base64url');

// A key of its own, derived from the server secret, so a signature made here
// can never be mistaken for one made with that secret for anything else.
const stateKey = (secret) => createHmac('sha256', 'huddle-yahoo-oauth-state').update(String(secret)).digest();

const sign = (payload, secret) => createHmac('sha256', stateKey(secret)).update(payload).digest();

/** The nonce inside a state, unverified -- for pairing it with its cookie. */
export const stateNonce = (state) => {
    try {
        return String(JSON.parse(Buffer.from(String(state).split('.')[0], 'base64url').toString('utf8')).n || '') || null;
    } catch {
        return null;
    }
};

// The browser that started a connect gets this cookie holding the state's
// nonce, and the callback only accepts a state whose nonce matches it. That
// stops the other half of the attack: someone signing a valid state for
// THEIR OWN account and getting a victim to finish the Yahoo consent with it,
// which would attach the victim's Yahoo to the attacker's Huddle account.
export const STATE_COOKIE = 'huddle_yahoo_state';

/** A signed, expiring state naming the verified user who started the connect. */
export const signOAuthState = ({ userId, secret, now = Date.now(), ttlMs = STATE_TTL_MS }) => {
    if (!userId) throw new Error('signOAuthState: no user');
    if (!secret) throw new Error('signOAuthState: no secret');
    const payload = encode(JSON.stringify({
        u: String(userId),
        // Two states for the same user never look alike.
        n: randomBytes(12).toString('hex'),
        e: now + ttlMs,
    }));
    return `${payload}.${encode(sign(payload, secret))}`;
};

/**
 * Check a state that came back from Yahoo.
 *
 * Resolves to { ok: true, userId, nonce } or { ok: false, reason } with
 * reason one of: missing, malformed, bad_signature, expired. The signature is checked
 * before anything in the payload is believed, and compared in constant time.
 */
export const verifyOAuthState = ({ state, secret, now = Date.now() }) => {
    if (!state || typeof state !== 'string') return { ok: false, reason: 'missing' };
    if (!secret) return { ok: false, reason: 'bad_signature' };

    const parts = state.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: 'malformed' };
    const [payload, givenSig] = parts;

    const expected = sign(payload, secret);
    let given;
    try {
        given = Buffer.from(givenSig, 'base64url');
    } catch {
        return { ok: false, reason: 'malformed' };
    }
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return { ok: false, reason: 'bad_signature' };
    }

    let claims;
    try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
        return { ok: false, reason: 'malformed' };
    }
    if (!claims?.u || !claims?.n || !Number.isFinite(claims?.e)) return { ok: false, reason: 'malformed' };
    if (now > claims.e) return { ok: false, reason: 'expired' };

    return { ok: true, userId: String(claims.u), nonce: String(claims.n) };
};
