import { createClient } from '@supabase/supabase-js';
import { verifyOAuthState, STATE_COOKIE } from '../src/utils/oauthState.js';

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const readCookie = (req, name) => {
    const header = String(req.headers?.cookie || '');
    for (const part of header.split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
    }
    return null;
};

export default async function handler(req, res) {
    const { code, state } = req.query;

    // One use per connect, whatever happens next.
    res.setHeader('Set-Cookie', `${STATE_COOKIE}=; Path=/api/yahoo-callback; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);

    if (!code) {
        return res.status(400).json({ error: "Missing authorization code from Yahoo OAuth pipeline." });
    }

    // Which Huddle account these tokens belong to comes only from a state
    // this app signed for a verified session (api/yahoo-auth.js), returned to
    // the same browser that started it. Checked before the code is even
    // exchanged: a forged or replayed state gets nothing stored anywhere.
    const verified = verifyOAuthState({ state, secret: process.env.YAHOO_CLIENT_SECRET });
    const cookieNonce = readCookie(req, STATE_COOKIE);
    if (!verified.ok || !cookieNonce || cookieNonce !== verified.nonce) {
        console.warn('Yahoo callback refused:', verified.ok ? 'cookie_mismatch' : verified.reason);
        const reason = verified.reason === 'expired'
            ? 'That Yahoo sign-in took too long. Please try connecting again.'
            : 'That Yahoo sign-in could not be matched to your Huddle account. Please try connecting again from this browser.';
        return res.redirect('/add-league?integration=failed&reason=' + encodeURIComponent(reason));
    }

    try {
        const credentials = Buffer.from(`${process.env.YAHOO_CLIENT_ID}:${process.env.YAHOO_CLIENT_SECRET}`).toString('base64');
        
        const tokenResponse = await fetch('https://api.login.yahoo.com/oauth2/get_token', {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${credentials}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                redirect_uri: process.env.YAHOO_REDIRECT_URI,
                code: code
            })
        });

        if (!tokenResponse.ok) {
            const errData = await tokenResponse.json();
            throw new Error(errData.error_description || "Failed token validation exchange loop.");
        }

        const tokenData = await tokenResponse.json();
        const expirationDate = new Date(Date.now() + tokenData.expires_in * 1000).toISOString();
        const targetUserId = verified.userId;

        const { error: dbError } = await supabase
            .from('user_integrations')
            .upsert({
                user_id: targetUserId,
                provider: 'yahoo',
                access_token: tokenData.access_token,
                refresh_token: tokenData.refresh_token,
                expires_at: expirationDate,
                updated_at: new Date().toISOString()
            }, { onConflict: 'user_id,provider' });

        if (dbError) throw dbError;

        res.redirect('/add-league?linked=yahoo');

    } catch (error) {
        console.error("Yahoo OAuth Protocol Failure:", error);
        res.redirect('/add-league?integration=failed&reason=' + encodeURIComponent(error.message));
    }
}