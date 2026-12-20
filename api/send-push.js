// api/send-push.js
//
// Tells a league's other members that someone posted in chat.
//
// The app only says which league; everything else is decided here. This used
// to accept the subscriptions and the whole notification from the request
// with no sign-in at all, which made it an open relay: anyone could push any
// text and any link to any device whose subscription they had seen (and the
// app logged every member's subscription to the browser console). Now the
// sender must be signed in and a member, the recipients are that league's
// other members, and the notification is built from the message the sender
// actually just posted.
import webPush from 'web-push';
import { createClient } from '@supabase/supabase-js';
import { verifiedUser, rejectUnauthenticated } from '../src/utils/requestAuth.js';
import { chatPushPayload } from '../src/utils/chatPush.js';

webPush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VITE_VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
);

const supabase = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const parseSubscription = (raw) => {
    if (!raw) return null;
    try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return null; }
};

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const caller = await verifiedUser(supabase, req);
    if (!caller) return rejectUnauthenticated(res);

    const rawLeagueId = req.body?.leagueId;
    const leagueId = (typeof rawLeagueId === 'string' || typeof rawLeagueId === 'number') ? String(rawLeagueId) : '';
    if (!leagueId) {
        return res.status(400).json({ error: 'Missing leagueId' });
    }

    try {
        const { data: membership } = await supabase
            .from('user_leagues')
            .select('user_id')
            .eq('league_id', leagueId)
            .eq('user_id', caller.id)
            .maybeSingle();
        if (!membership) return res.status(403).json({ error: 'Not a member of this league.' });

        const { data: latest } = await supabase
            .from('messages')
            .select('content, image_url, gif_url, author_name, created_at')
            .eq('league_id', leagueId)
            .eq('user_id', caller.id)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        const payload = chatPushPayload(latest, { leagueId });
        if (!payload) return res.status(200).json({ success: true, sent: 0 });

        const { data: others } = await supabase
            .from('user_leagues')
            .select('user_id')
            .eq('league_id', leagueId)
            .neq('user_id', caller.id);
        const memberIds = [...new Set((others || []).map(m => m.user_id).filter(Boolean))];
        if (!memberIds.length) return res.status(200).json({ success: true, sent: 0 });

        const { data: profiles } = await supabase
            .from('profiles')
            .select('id, web_push_subscription')
            .in('id', memberIds);

        const body = JSON.stringify(payload);
        let sent = 0;
        await Promise.all((profiles || []).map(async (profile) => {
            const sub = parseSubscription(profile.web_push_subscription);
            if (!sub?.endpoint) return;
            try {
                await webPush.sendNotification(sub, body);
                sent += 1;
            } catch (err) {
                // 404/410: the browser dropped this subscription for good.
                // Clear it so nobody keeps pushing to a dead endpoint.
                if (err?.statusCode === 404 || err?.statusCode === 410) {
                    await supabase.from('profiles').update({ web_push_subscription: null }).eq('id', profile.id);
                } else {
                    console.error('Push failed for a member:', err?.statusCode || err?.message);
                }
            }
        }));

        return res.status(200).json({ success: true, sent });
    } catch (error) {
        console.error('Error sending push:', error);
        return res.status(500).json({ error: 'Failed to send notifications' });
    }
}
