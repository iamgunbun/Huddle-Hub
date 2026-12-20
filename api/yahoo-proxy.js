import { createClient } from '@supabase/supabase-js';
import { verifiedUser, rejectUnauthenticated } from '../src/utils/requestAuth.js';

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// A page load fires many of these requests in a short burst -- a matchups or
// players view alone is a dozen-plus proxy calls -- and Vercel commonly
// reuses the same warm lambda instance for a burst like that. Without this,
// every single one of those calls re-reads the same still-valid token row
// from Supabase before ever talking to Yahoo, which is a wasted database
// round trip stacked onto each request's latency. Cached per user, and only
// trusted until the token's own expiry.
const tokenCache = new Map();

// Refreshes already running on THIS instance, keyed by user. The cache above
// only helps while a token is still good; the moment it expires, that same
// burst has a dozen calls all deciding to refresh at once. Yahoo answers each
// one separately and rotates the refresh token every time, so the row ends up
// holding whichever reply happened to be written last -- which is not
// necessarily the one Yahoo now considers current. That row is then dead for
// good: every later refresh comes back invalid_grant and the account has to be
// linked again by hand. One refresh per user per instance removes that.
const inFlightRefresh = new Map();

// Yahoo's own token lifetime is roughly an hour; refreshing a little early
// avoids handing out a token that expires mid-flight to Yahoo.
export const EXPIRY_SAFETY_MARGIN_MS = 60 * 1000;

const expiryMs = (row) => {
    const ms = new Date(row?.expires_at).getTime();
    return Number.isFinite(ms) ? ms : 0;
};

// Terminal means the stored refresh token will never work again -- only fresh
// consent replaces it, so the UI has to ask for a reconnect. A 5xx or a rate
// limit is Yahoo having a moment and the next request can simply try again,
// so those must NOT be reported as needing re-authorization.
const isTerminalRefreshFailure = (status, body) =>
    status === 400 && /invalid_grant/i.test(body || '');

const runRefresh = async (userId, row, deps) => {
    const { cache, readRow, writeTokens, refreshWithYahoo, now } = deps;
    const usedRefreshToken = row.refresh_token;

    const result = await refreshWithYahoo(usedRefreshToken);

    if (!result.ok) {
        console.error(`Yahoo token refresh failed (HTTP ${result.status}) for user ${userId}: ${result.body}`);
        cache.delete(userId);
        const terminal = isTerminalRefreshFailure(result.status, result.body);
        return {
            error: {
                status: 401,
                body: {
                    error: terminal
                        ? 'Yahoo access needs reconnecting.'
                        : 'Failed to refresh Yahoo session.',
                    reauthRequired: terminal,
                    yahooStatus: result.status,
                    yahooError: result.body,
                },
            },
        };
    }

    const expiresAtMs = now() + result.expiresIn * 1000;

    // Compare-and-swap. The write only lands while the row still holds the
    // token this refresh started from; if another instance got there first,
    // ITS tokens are the live ones and overwriting them with these would put
    // the row back out of step with Yahoo. Yahoo does not always return a
    // refresh token on a refresh, and the existing one stays valid when it
    // doesn't, so fall back to the one just used rather than storing nothing.
    const written = await writeTokens({
        userId,
        previousRefreshToken: usedRefreshToken,
        accessToken: result.accessToken,
        refreshToken: result.refreshToken || usedRefreshToken,
        expiresAt: new Date(expiresAtMs).toISOString(),
    });

    if (!written) {
        const fresh = await readRow(userId);
        if (fresh?.access_token) {
            cache.set(userId, { accessToken: fresh.access_token, expiresAtMs: expiryMs(fresh) });
            return { accessToken: fresh.access_token };
        }
    }

    cache.set(userId, { accessToken: result.accessToken, expiresAtMs });
    return { accessToken: result.accessToken };
};

/**
 * Resolves a usable access token for this user. Dependencies are injected so
 * the refresh path can be exercised without Supabase or Yahoo.
 */
export const resolveAccessToken = async (userId, deps, { bypassCache = false } = {}) => {
    const { cache, readRow, now = () => Date.now() } = deps;
    const withNow = { ...deps, now };

    if (!bypassCache) {
        const cached = cache.get(userId);
        if (cached && now() < cached.expiresAtMs - EXPIRY_SAFETY_MARGIN_MS) {
            return { accessToken: cached.accessToken };
        }
    }

    const row = await readRow(userId);
    if (!row) {
        return {
            error: {
                status: 401,
                body: { error: 'Yahoo account not linked.', reauthRequired: true },
            },
        };
    }

    if (now() < expiryMs(row) - EXPIRY_SAFETY_MARGIN_MS) {
        cache.set(userId, { accessToken: row.access_token, expiresAtMs: expiryMs(row) });
        return { accessToken: row.access_token };
    }

    const pending = inFlightRefresh.get(userId);
    if (pending) return pending;

    const started = runRefresh(userId, row, withNow)
        .finally(() => inFlightRefresh.delete(userId));
    inFlightRefresh.set(userId, started);
    return started;
};

const liveDeps = {
    cache: tokenCache,

    readRow: async (userId) => {
        const { data, error } = await supabase
            .from('user_integrations')
            .select('*')
            .eq('user_id', userId)
            .eq('provider', 'yahoo')
            .single();
        return error ? null : data;
    },

    writeTokens: async ({ userId, previousRefreshToken, accessToken, refreshToken, expiresAt }) => {
        const { data, error } = await supabase
            .from('user_integrations')
            .update({ access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt })
            .eq('user_id', userId)
            .eq('provider', 'yahoo')
            .eq('refresh_token', previousRefreshToken)
            .select('user_id');
        if (error) return false;
        return Array.isArray(data) && data.length > 0;
    },

    refreshWithYahoo: async (refreshToken) => {
        const credentials = Buffer.from(`${process.env.YAHOO_CLIENT_ID}:${process.env.YAHOO_CLIENT_SECRET}`).toString('base64');

        const tokenResponse = await fetch('https://api.login.yahoo.com/oauth2/get_token', {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${credentials}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                grant_type: 'refresh_token',
                redirect_uri: process.env.YAHOO_REDIRECT_URI,
                refresh_token: refreshToken
            })
        });

        if (!tokenResponse.ok) {
            const body = await tokenResponse.text().catch(() => '');
            return { ok: false, status: tokenResponse.status, body };
        }

        const tokenData = await tokenResponse.json();
        return {
            ok: true,
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresIn: tokenData.expires_in,
        };
    },
};

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        // Guarantee the body is parsed regardless of the server framework
        let body = req.body;
        if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch (e) {}
        } else if (body instanceof Buffer) {
            try { body = JSON.parse(body.toString()); } catch (e) {}
        }

        // Whose Yahoo account to act as comes from the verified session, never
        // the request: this used to read `userId` from the body, so anyone who
        // knew a user id could read that person's Yahoo leagues through here.
        // A body userId from an older client is ignored, not trusted.
        const caller = await verifiedUser(supabase, req);
        if (!caller) return rejectUnauthenticated(res);
        const userId = caller.id;

        const endpoint = body?.endpoint;
        if (!endpoint) {
            return res.status(400).json({ error: 'Missing endpoint.' });
        }

        const tokenResult = await resolveAccessToken(userId, liveDeps);
        if (tokenResult.error) {
            return res.status(tokenResult.error.status).json(tokenResult.error.body);
        }

        const callYahoo = (accessToken) => fetch(`https://fantasysports.yahooapis.com/fantasy/v2/${endpoint}?format=json`, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
        });

        let yahooResponse = await callYahoo(tokenResult.accessToken);

        // A cached token can go bad between requests (revoked, rotated by
        // another instance) without this instance's copy of its expiry ever
        // catching it. One bypass-and-retry self-heals that instead of
        // failing every call until the cache entry's original expiry passes.
        if (yahooResponse.status === 401) {
            tokenCache.delete(userId);
            const retryTokenResult = await resolveAccessToken(userId, liveDeps, { bypassCache: true });
            if (retryTokenResult.error) {
                return res.status(retryTokenResult.error.status).json(retryTokenResult.error.body);
            }
            yahooResponse = await callYahoo(retryTokenResult.accessToken);
        }

        if (!yahooResponse.ok) {
            const yahooErrorBody = await yahooResponse.text().catch(() => '');
            console.error(`Yahoo API error (HTTP ${yahooResponse.status}) for endpoint "${endpoint}": ${yahooErrorBody}`);
            return res.status(yahooResponse.status).json({
                error: `Yahoo returned status ${yahooResponse.status}`,
                endpoint,
                yahooError: yahooErrorBody
            });
        }

        const data = await yahooResponse.json();
        return res.status(200).json(data);

    } catch (error) {
        console.error("Yahoo Proxy Error:", error);
        return res.status(500).json({ error: 'Failed to securely fetch from Yahoo.' });
    }
}
