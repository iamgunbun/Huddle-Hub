import React from 'react';
import styles from './TeamPicker.module.css';

/**
 * Pick your team from a league's list.
 *
 * `teams` is claimableTeams() output. A team someone else holds stays in the
 * list, disabled and labelled, rather than disappearing: not finding your own
 * team reads as the app being broken, when the real answer -- someone else
 * has it -- is worth knowing and worth taking to the commissioner.
 */
export default function TeamPicker({ teams, selectedRosterId, onSelect, disabled = false }) {
    if (!teams?.length) return null;

    return (
        <div className={styles.list} role="radiogroup" aria-label="Your team">
            {teams.map(team => {
                const isSelected = String(team.rosterId) === String(selectedRosterId);
                const unavailable = disabled || team.takenByOther;
                return (
                    <button
                        key={team.rosterId}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        className={`${styles.team} ${isSelected ? styles.selected : ''}`}
                        onClick={() => onSelect(team)}
                        disabled={unavailable}
                    >
                        <span className={styles.radio} />
                        {team.avatar && (
                            <img
                                src={team.avatar}
                                alt=""
                                className={styles.avatar}
                                onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }}
                            />
                        )}
                        <span className={styles.name}>{team.teamName}</span>
                        {team.mine && <span className={`${styles.tag} ${styles.tagMine}`}>Yours</span>}
                        {team.takenByOther && <span className={styles.tag}>Claimed</span>}
                    </button>
                );
            })}
        </div>
    );
}
