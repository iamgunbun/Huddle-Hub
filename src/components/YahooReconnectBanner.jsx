import React, { useEffect, useState } from 'react';
import { startYahooConnect } from '../utils/authFetch';
import { isYahooSessionExpired, subscribeYahooSession } from '../utils/yahooAuthState';
import styles from './YahooReconnectBanner.module.css';

/**
 * Shown only once a Yahoo call has actually come back 401. It is not a
 * pre-flight check: nothing is rendered until the app has really been told
 * the link is dead, so a healthy account never sees it.
 */
export default function YahooReconnectBanner() {
    const [expired, setExpired] = useState(isYahooSessionExpired());
    const [working, setWorking] = useState(false);

    useEffect(() => {
        // Read once more on mount: a Yahoo call may have failed while this
        // was unmounted, and the state lives outside React.
        setExpired(isYahooSessionExpired());
        return subscribeYahooSession(setExpired);
    }, []);

    if (!expired) return null;

    const reconnect = async () => {
        setWorking(true);
        try {
            await startYahooConnect();
        } catch (err) {
            console.error('Could not start Yahoo reconnect:', err);
            setWorking(false);
        }
    };

    return (
        <div className={styles.banner} role="status">
            <i className={`material-icons ${styles.icon}`}>link_off</i>
            <div className={styles.copy}>
                <strong>Yahoo needs reconnecting</strong>
                Your Yahoo sign-in expired, so those leagues can&rsquo;t load right now.
                Reconnecting takes a few seconds and keeps your league history.
            </div>
            <button className={styles.action} onClick={reconnect} disabled={working}>
                {working ? 'Opening…' : 'Reconnect'}
            </button>
        </div>
    );
}
