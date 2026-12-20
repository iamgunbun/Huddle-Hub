import assert from 'node:assert/strict';
import { chatPushPayload, isSameSitePath, PUSH_BODY_MAX, PUSH_FRESH_MS } from '../src/utils/chatPush.js';

// Chat push notifications are built on the server from the message the
// sender really posted -- never from words or links in the request.
let checks = 0;
const check = (name, actual, expected) => {
    try { assert.deepEqual(actual, expected); checks += 1; }
    catch (err) { console.error(`FAIL: ${name}\n  expected ${JSON.stringify(expected)}\n  got      ${JSON.stringify(actual)}`); process.exit(1); }
};

const NOW = Date.parse('2026-12-20T18:00:00Z');
const msg = (over = {}) => ({ content: 'Trade talk tonight?', author_name: 'Couch Commanders', created_at: new Date(NOW - 5_000).toISOString(), ...over });

check('a fresh text message', chatPushPayload(msg(), { leagueId: 'lg-1', now: NOW }), {
    title: 'New message from Couch Commanders', body: 'Trade talk tonight?', url: '/?league=lg-1',
});
check('an image', chatPushPayload(msg({ content: '', image_url: 'x' }), { leagueId: 'lg-1', now: NOW }).body, 'Sent an image');
check('a GIF', chatPushPayload(msg({ content: '', gif_url: 'x' }), { leagueId: 'lg-1', now: NOW }).body, 'Sent a GIF');
check('an empty message sends nothing', chatPushPayload(msg({ content: '  ' }), { leagueId: 'lg-1', now: NOW }), null);
check('no message sends nothing', chatPushPayload(null, { leagueId: 'lg-1', now: NOW }), null);
check('an old message is not re-sent',
    chatPushPayload(msg({ created_at: new Date(NOW - PUSH_FRESH_MS - 1).toISOString() }), { leagueId: 'lg-1', now: NOW }), null);
check('a message without a time is not sent', chatPushPayload(msg({ created_at: null }), { leagueId: 'lg-1', now: NOW }), null);

const long = chatPushPayload(msg({ content: 'x'.repeat(500) }), { leagueId: 'lg-1', now: NOW }).body;
check('long text is clipped', [long.length, long.endsWith('…')], [PUSH_BODY_MAX, true]);
check('whitespace is collapsed', chatPushPayload(msg({ content: 'a\n\n  b' }), { leagueId: 'lg-1', now: NOW }).body, 'a b');
check('a missing author still reads', chatPushPayload(msg({ author_name: '' }), { leagueId: 'lg-1', now: NOW }).title, 'New message from a league mate');
check('the link is always this league on this site',
    chatPushPayload(msg(), { leagueId: 'a&b=//evil', now: NOW }).url, '/?league=a%26b%3D%2F%2Fevil');

check('a site path is safe', isSameSitePath('/?league=1'), true);
check('another origin is not', isSameSitePath('https://evil.example/'), false);
check('a protocol-relative link is not', isSameSitePath('//evil.example/'), false);
check('a backslash trick is not', isSameSitePath('/\\evil.example'), false);
check('nothing is not', isSameSitePath(undefined), false);

console.log(`OK: ${checks} chat-push checks passed`);
