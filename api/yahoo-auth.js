// Starts a Yahoo connect for the signed-in user.
//
// This used to be a GET that took `userId` from the query string and sent it
// to Yahoo as the OAuth `state`, which the callback then trusted -- so anyone
// could start a connect naming somebody else and have their own Yahoo account
// attached to that person's Huddle account. Now it is a POST from the app
// carrying the session token: the user is whoever that token says, the state
// is signed (see src/utils/oauthState.js), and this browser gets a cookie the
// callback checks the state against. It answers with the Yahoo URL and the
// app navigates there.
import { createClient } from '@supabase/supabase-js';
import { verifiedUser, rejectUnauthenticated } from '../src/utils/requestAuth.js';
import { signOAuthState, stateNonce, STATE_COOKIE, STATE_TTL_MS } from '../src/utils/oauthState.js';

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        // An old tab still linking straight here: send it somewhere that
        // explains, rather than to a bare error.
        return res.redirect('/add-league?integration=failed&reason=' + encodeURIComponent('Please try connecting Yahoo again.'));
    }

    const caller = await verifiedUser(supabase, req);
    if (!caller) return rejectUnauthenticated(res);

    const secret = process.env.YAHOO_CLIENT_SECRET;
    if (!process.env.YAHOO_CLIENT_ID || !secret || !process.env.YAHOO_REDIRECT_URI) {
        console.error('yahoo-auth: Yahoo OAuth is not configured.');
        return res.status(500).json({ error: 'Yahoo connect is not available right now.' });
    }

    const state = signOAuthState({ userId: caller.id, secret });
    const maxAge = Math.floor(STATE_TTL_MS / 1000);
    res.setHeader('Set-Cookie',
        `${STATE_COOKIE}=${stateNonce(state)}; Path=/api/yahoo-callback; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`);
    res.setHeader('Cache-Control', 'no-store');

    const params = new URLSearchParams({
        client_id: process.env.YAHOO_CLIENT_ID,
        redirect_uri: process.env.YAHOO_REDIRECT_URI,
        response_type: 'code',
        state,
    });
    return res.status(200).json({ url: `https://api.login.yahoo.com/oauth2/request_auth?${params}` });
}
