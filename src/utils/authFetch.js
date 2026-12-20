import { supabase } from '../supabaseClient';

/**
 * The signed-in session, as a header for this app's own api/ routes.
 *
 * Those routes now work out who is asking from this token, verified by
 * Supabase Auth, instead of from a user id in the request -- which anyone
 * could fill in with someone else's. Every call to them sends it.
 *
 * On a fresh page load this can run before Supabase has finished restoring
 * the session from storage, so it gives that one short chance to finish
 * (the same allowance espnService's getUserId makes) before giving up.
 */
export const authHeaders = async () => {
    let { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
        await new Promise(resolve => setTimeout(resolve, 300));
        ({ data: { session } } = await supabase.auth.getSession());
    }
    return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
};

/** POST JSON to one of this app's api/ routes as the signed-in user. */
export const postAsUser = async (path, body) => fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
    body: JSON.stringify(body),
});

/**
 * Send the signed-in user to Yahoo's consent screen.
 *
 * The connect is started by a POST carrying the session token rather than a
 * link with a user id in it (see api/yahoo-auth.js), so it can't be started
 * on someone else's behalf. Throws with a readable message if it can't start.
 */
export const startYahooConnect = async () => {
    const headers = await authHeaders();
    if (!headers.Authorization) throw new Error('Please sign in to connect Yahoo.');
    const res = await fetch('/api/yahoo-auth', { method: 'POST', headers });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.url) {
        throw new Error(body?.error || 'Could not start the Yahoo connection. Please try again.');
    }
    window.location.href = body.url;
};
