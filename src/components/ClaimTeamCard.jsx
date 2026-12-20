import React, { useEffect, useState } from 'react';
import { claimableTeams } from '../utils/teamIdentity';
import { fetchLeagueClaims, claimTeam } from '../utils/leagueJoin';
import TeamPicker from './TeamPicker';
import styles from './ClaimTeamCard.module.css';

/**
 * "Which team is yours?" -- for a membership whose team was never identified.
 *
 * Until now an ESPN league connected without cookies was stored under the
 * league's OWN name, which no team is called. Everything that needs "my team"
 * -- the dues balance, the trade finder, Start/Sit, the sidebar preview --
 * then came up empty. This asks once, saves the answer on the membership, and
 * every one of those reads it from then on.
 */
export default function ClaimTeamCard({ league, rosters, userId, onClaimed }) {
    const [teams, setTeams] = useState([]);
    const [selected, setSelected] = useState(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        let alive = true;
        (async () => {
            // Members can read the league's claims, so teams other people
            // already hold show as taken rather than failing on save.
            const claims = await fetchLeagueClaims(league.id);
            if (alive) setTeams(claimableTeams(rosters, claims, userId));
        })();
        return () => { alive = false; };
    }, [league.id, rosters, userId]);

    if (!teams.length) return null;

    const save = async () => {
        if (!selected) return;
        setSaving(true);
        setError(null);
        try {
            await claimTeam({
                userId,
                dbLeagueId: league.id,
                platform: league.platform,
                teamName: selected.teamName,
            });
            onClaimed(selected.teamName);
        } catch (err) {
            setError(err.message || "Couldn't save your team.");
            setSaving(false);
        }
    };

    return (
        <div className={styles.card}>
            <div className={styles.header}>
                <i className="material-icons">help_outline</i>
                <span>Which team is yours?</span>
            </div>
            <p className={styles.copy}>
                Huddle doesn&rsquo;t know which team in {league.league_name || league.name || 'this league'} is
                yours yet, so your balance, trade ideas and lineup tools are missing. Pick it once and they&rsquo;ll fill in.
            </p>
            {error && <div className={styles.error}>{error}</div>}
            <TeamPicker
                teams={teams}
                selectedRosterId={selected?.rosterId}
                onSelect={setSelected}
                disabled={saving}
            />
            <button className={styles.save} onClick={save} disabled={!selected || saving}>
                {saving ? 'Saving\u2026' : selected ? `That\u2019s Me \u2014 ${selected.teamName}` : 'Pick Your Team'}
            </button>
        </div>
    );
}
