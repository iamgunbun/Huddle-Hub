/**
 * Whether the stored Yahoo link is dead and needs fresh consent.
 *
 * Every Yahoo call in the app funnels through the proxy, and every one of
 * them turns a failure into `null` and a console line. That is right for a
 * single flaky request -- one missing roster should not take a page down --
 * but it is wrong for an expired link, where ALL of them fail at once and the
 * app renders empty tables with nothing on screen to say why. The refresh
 * token that broke in production sat dead for over two weeks before anybody
 * noticed, because nothing ever said so.
 *
 * This holds that one fact so the UI can offer a reconnect instead.
 */

let expired = false;
const listeners = new Set();

export const isYahooSessionExpired = () => expired;

export const subscribeYahooSession = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
};

// A listener that throws must not stop the others from hearing about it.
const emit = () => {
    listeners.forEach((listener) => {
        try { listener(expired); } catch (err) { console.error('Yahoo session listener failed:', err); }
    });
};

export const markYahooSessionExpired = () => {
    if (expired) return;
    expired = true;
    emit();
};

export const markYahooSessionHealthy = () => {
    if (!expired) return;
    expired = false;
    emit();
};

/**
 * Feed every Yahoo proxy response through here.
 *
 * Only 401 counts. The proxy answers 401 for both halves of "we cannot act as
 * you": no row at all, and a refresh token Yahoo has rejected -- and the fix
 * for both is the same reconnect. Everything else is left alone on purpose: a
 * 429 or a 503 is Yahoo having a moment and clears itself, and prompting a
 * re-link for those would send people through an OAuth round trip that fixes
 * nothing.
 */
export const noteYahooResponse = (status) => {
    if (status === 401) markYahooSessionExpired();
    else if (status >= 200 && status < 300) markYahooSessionHealthy();
};
