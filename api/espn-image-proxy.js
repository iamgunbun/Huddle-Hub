// api/espn-image-proxy.js
//
// A private ESPN league's custom team logos can require the viewer's own
// ESPN session to load, the same way the league/roster JSON itself does --
// which is why a public league's logos load fine directly from the browser
// while a private league's blink and fail: the browser has no ESPN cookies
// of its own for this app's domain to send along with a plain <img> request.
// This fetches the image server-side with this account's stored espn_s2/SWID
// cookies attached (same lookup espn-proxy.js already does for the JSON
// data) and streams the bytes back from this app's own origin instead.
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

// This fetches whatever host it's given server-side, so restricting it to
// ESPN's own image hosts is what stands between this and an open SSRF proxy.
// Two hosts, not one: espncdn.com serves the stock mascot/helmet art
// (logoType VECTOR); a manager's own uploaded logo (logoType CUSTOM_UPLOAD)
// is served from mystique-api.fantasy.espn.com instead -- see isEspnCdnUrl
// in espnParsers.js, which this must stay in sync with.
export const isAllowedEspnImageHost = (hostname) =>
    hostname === 'espncdn.com' || hostname.endsWith('.espncdn.com')
    || hostname === 'fantasy.espn.com' || hostname.endsWith('.fantasy.espn.com');

// What may come back out. The allowed hosts include ESPN's league API
// (lm-api-reads.fantasy.espn.com), so without this the proxy would hand back
// a private league's JSON fetched with someone's cookies -- or HTML, served
// from Huddle's own origin. Images only. SVG stays allowed because ESPN's
// stock logo packs are SVG; it can't run script from an <img>, and the CSP
// header set below sandboxes it if someone opens the URL directly.
const SAFE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp', 'image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);
export const safeImageType = (contentType) => {
    const type = String(contentType || '').split(';')[0].trim().toLowerCase();
    return SAFE_IMAGE_TYPES.has(type) ? type : null;
};

const MAX_REDIRECTS = 3;

// Follow redirects by hand so every hop is held to the same host list. A
// redirect is otherwise a way out of the allowlist, cookies still attached.
const fetchAllowedImage = async (startUrl, headers) => {
    let current = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await fetch(current.toString(), { headers, redirect: 'manual' });
        if (response.status < 300 || response.status >= 400) return response;
        const location = response.headers.get('location');
        if (!location) return response;
        let next;
        try { next = new URL(location, current); } catch { return null; }
        if (next.protocol !== 'https:' || !isAllowedEspnImageHost(next.hostname)) return null;
        current = next;
    }
    return null;
};

export default async function handler(req, res) {
    if (req.method !== 'GET') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        const { url, userId } = req.query;
        if (!url || typeof url !== 'string') {
            return res.status(400).json({ error: 'Missing url' });
        }

        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            return res.status(400).json({ error: 'Invalid url' });
        }

        if (parsed.protocol !== 'https:' || !isAllowedEspnImageHost(parsed.hostname)) {
            return res.status(400).json({ error: 'URL not allowed' });
        }

        // `userId` still comes from the query string: this sits in an <img
        // src>, which can't carry a session header. What that can reach is
        // now bounded by the checks below -- raster images from ESPN's image
        // hosts and nothing else -- so the most a stranger with someone's id
        // can get is a private league's team logos.
        const headers = {};
        if (userId && typeof userId === 'string') {
            const { data: stored } = await supabase
                .from('user_integrations')
                .select('access_token, refresh_token')
                .eq('user_id', userId)
                .eq('provider', 'espn')
                .maybeSingle();

            if (stored?.access_token && stored?.refresh_token) {
                headers['Cookie'] = `espn_s2=${stored.access_token}; SWID=${stored.refresh_token};`;
            }
        }

        const response = await fetchAllowedImage(parsed, headers);
        if (!response) {
            return res.status(400).json({ error: 'URL not allowed' });
        }
        if (!response.ok) {
            return res.status(response.status >= 400 ? response.status : 502).end();
        }

        const contentType = safeImageType(response.headers.get('content-type'));
        if (!contentType) {
            return res.status(415).json({ error: 'Not an image' });
        }
        const buffer = Buffer.from(await response.arrayBuffer());

        res.setHeader('Content-Type', contentType);
        // Belt and braces for the type check: never sniffed into something
        // else, and inert even if opened directly as a page.
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        // This endpoint's whole purpose is to sit in an <img src>, so it needs
        // to behave like a normal cacheable image request -- team logos rarely
        // change, but shouldn't be cached forever either. One fetched with
        // someone's ESPN cookies stays in their browser, never a shared cache.
        res.setHeader('Cache-Control', headers.Cookie
            ? 'private, max-age=3600'
            : 'public, max-age=3600, s-maxage=86400');
        return res.status(200).send(buffer);
    } catch (error) {
        console.error("ESPN Image Proxy Error:", error);
        return res.status(500).end();
    }
}
