// What a league-chat push notification says, and where tapping it goes.
//
// Shared by api/send-push.js (which builds it) and kept pure so it is tested.
// The server builds every notification itself from the message row the
// sender actually posted: the route used to take the recipients, the title,
// the text and the link from the request, so anyone could push any words and
// any link to any subscription they had collected.

export const PUSH_BODY_MAX = 140;

// How recently the sender must have posted for a push to go out. Long enough
// for a slow image upload, short enough that an old message can't be re-sent.
export const PUSH_FRESH_MS = 2 * 60 * 1000;

const clip = (text, max) => {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

/** The notification for a chat message row, or null if it shouldn't send. */
export const chatPushPayload = (message, { leagueId, now = Date.now() } = {}) => {
    if (!message || !leagueId) return null;
    const sentAt = Date.parse(message.created_at);
    if (!Number.isFinite(sentAt) || now - sentAt > PUSH_FRESH_MS || sentAt - now > 60_000) return null;

    const body = message.content?.trim()
        ? clip(message.content, PUSH_BODY_MAX)
        : message.image_url ? 'Sent an image'
        : message.gif_url ? 'Sent a GIF'
        : null;
    if (!body) return null;

    const author = clip(message.author_name || 'a league mate', 40);
    return {
        title: `New message from ${author}`,
        body,
        url: `/?league=${encodeURIComponent(String(leagueId))}`,
    };
};

/**
 * Whether a notification link is safe for the service worker to open: a path
 * on this site, never another origin ("//evil.example" included).
 */
export const isSameSitePath = (url) =>
    typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\');
