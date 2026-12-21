// Who is actually making a request to one of the api/ routes.
//
// Server-side only -- imported by api/*.js, never by the app -- and kept free
// of its own Supabase client so it can be tested with a stand-in.
//
// The rule every route that acts on someone's behalf has to follow: the user
// is whoever the Supabase access token says, verified by Supabase Auth itself.
// Never a user id the request names. Several routes used to take `userId`
// from the body or query string and then act with that person's stored Yahoo
// tokens or ESPN cookies, which let anyone who learned a user id read that
// user's leagues. The repository is public, so "nobody knows the user id" was
// never a defence.

/** The bearer token on a request, or null. */
export const bearerToken = (req) => {
    const header = req?.headers?.authorization ?? req?.headers?.Authorization ?? '';
    const match = /^Bearer\s+(\S+)\s*$/i.exec(String(header));
    return match ? match[1] : null;
};

// Verified tokens, remembered briefly per server client. A single page can
// send dozens of proxy calls at once (Yahoo history walks, one roster fetch
// per team), and each would otherwise be its own round trip to Supabase Auth
// before any real work started. A warm function instance answers repeats
// from here for up to a minute -- never past the token's own expiry -- and a
// cold one simply asks again. Only successes are kept: a token Auth refused
// is asked about afresh every time. Keyed by client so separate clients
// (and separate test stand-ins) never share answers.
const CACHE_TTL_MS = 60 * 1000;
const CACHE_MAX = 500;
const cacheByClient = new WeakMap();

const tokenExpiryMs = (token) => {
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
        return Number.isFinite(payload?.exp) ? payload.exp * 1000 : null;
    } catch {
        return null;
    }
};

/**
 * The verified user behind a request, or null.
 *
 * `supabase` is a server client (service role is fine: getUser validates the
 * token against Supabase Auth, it does not trust the caller's key). Any
 * failure -- no token, an expired one, Auth unreachable -- is null: a route
 * that can't tell who is asking must not guess.
 */
export const verifiedUser = async (supabase, req, { now = Date.now() } = {}) => {
    const token = bearerToken(req);
    if (!token) return null;

    let cache = cacheByClient.get(supabase);
    const hit = cache?.get(token);
    if (hit && hit.until > now) return hit.user;
    if (hit) cache.delete(token);

    try {
        const { data, error } = await supabase.auth.getUser(token);
        if (error || !data?.user?.id) return null;
        const user = data.user;

        if (supabase && typeof supabase === 'object') {
            if (!cache) { cache = new Map(); cacheByClient.set(supabase, cache); }
            if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
            const exp = tokenExpiryMs(token);
            const until = Math.min(now + CACHE_TTL_MS, exp ?? now + CACHE_TTL_MS);
            if (until > now) cache.set(token, { user, until });
        }
        return user;
    } catch {
        return null;
    }
};

/**
 * The response for a request with no usable session.
 *
 * 403, not 401, on purpose: the app reads a 401 from the Yahoo proxy as
 * "Yahoo needs reconnecting" and shows a banner offering exactly that. A
 * missing Huddle session is a different problem and must not send someone
 * round Yahoo's consent screen to fix it.
 */
export const rejectUnauthenticated = (res) =>
    res.status(403).json({ error: 'Sign in to Huddle again.', sessionRequired: true });
