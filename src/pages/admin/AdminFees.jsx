import React, { useState, useEffect, useMemo } from 'react';
import { supabase } from '../../supabaseClient';
import { useLeague } from '../../context/LeagueContext';
import { getLeagueTeamManagers, loadPlayers } from '../../utils/helper';
import { updateLeagueSettings } from '../../utils/leagueAdmin';
import { fetchDuesTransactions } from '../../utils/duesTransactions';
import { isYahooLeagueId, isEspnLeagueId } from '../../utils/platformIds';
import { countMovesByRoster, buildDuesRows, duesTotals, money } from '../../utils/leagueDues';
import BackButton from '../../components/BackButton';
import styles from '../Settings.module.css';

export default function AdminFees() {
    const { activeLeague, patchActiveLeague } = useLeague();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState('');
    
    const [duesAmount, setDuesAmount] = useState(100);
    const [enableTxnFees, setEnableTxnFees] = useState(false);
    const [txnFeeAmount, setTxnFeeAmount] = useState(1);
    const [excludeDefs, setExcludeDefs] = useState(false);
    const [ledger, setLedger] = useState({});
    const [rosters, setRosters] = useState([]);
    // The feed is kept, not just a count: toggling "exclude defenses" has to
    // re-count what was already fetched rather than go back to the platform.
    const [feed, setFeed] = useState({ transactions: [], isDefense: () => false });
    // Charges can't be shown as $0 when the feed simply didn't load -- that
    // reads as "owes nothing for moves", which is the one wrong answer a dues
    // screen must never give. Tracked so the page can say which it is.
    const [movesProblem, setMovesProblem] = useState('');
    // A blank page is the worst outcome here: it looks identical whether the
    // league couldn't be read, its teams couldn't be loaded, or everything is
    // fine and the league is genuinely empty. Say which.
    const [loadProblem, setLoadProblem] = useState('');

    useEffect(() => {
        const loadData = async () => {
            if (!activeLeague?.id) return;
            setLoading(true);
            setLoadProblem('');
            try {
                const { data: dbLeague, error: leagueErr } = await supabase
                    .from('leagues')
                    .select('dues_amount, enable_txn_fees, txn_fee_amount, exclude_defenses_from_fees, financial_ledger')
                    .eq('id', activeLeague.id)
                    .maybeSingle();

                if (dbLeague) {
                    setDuesAmount(dbLeague.dues_amount ?? 100);
                    setEnableTxnFees(dbLeague.enable_txn_fees ?? false);
                    setTxnFeeAmount(dbLeague.txn_fee_amount ?? 1);
                    setExcludeDefs(dbLeague.exclude_defenses_from_fees ?? false);
                    setLedger(dbLeague.financial_ledger || {});
                } else {
                    // No row came back. Either it isn't there, or this account
                    // can't see it -- in which case saving won't work either.
                    console.warn("Couldn't read league financial settings", { leagueId: activeLeague.id, leagueErr });
                    setLoadProblem("This league's settings couldn't be loaded, so changes here may not save.");
                }

                if (activeLeague.sleeper_league_id) {
                    const platformId = activeLeague.sleeper_league_id;
                    const tmData = await getLeagueTeamManagers(platformId);
                    const currentYearRosters = tmData?.teamManagersMap?.[tmData.currentSeason] || {};
                    const formatted = Object.entries(currentYearRosters).map(([rId, rData]) => ({
                        rosterId: rId,
                        teamName: rData.team?.name || `Team ${rId}`,
                        avatar: rData.team?.avatar || 'https://sleepercdn.com/images/v2/icons/player_default.webp'
                    }));
                    setRosters(formatted);
                    if (!formatted.length) {
                        setLoadProblem(prev => prev || "Couldn't load this league's teams, so there's no ledger to fill in yet.");
                    }

                    // What everyone owes for their moves. Only Sleeper needs
                    // the shared player dictionary to recognise a defense --
                    // ESPN and Yahoo send their own details with the feed --
                    // and it is not worth blocking the ledger on either way.
                    const needsPlayerDict = !isYahooLeagueId(platformId) && !isEspnLeagueId(platformId);
                    const playerData = needsPlayerDict
                        ? await loadPlayers(platformId).catch(() => null)
                        : null;
                    const loadedFeed = await fetchDuesTransactions(platformId, {
                        playersById: playerData?.players || {},
                    });
                    setFeed(loadedFeed);
                    setMovesProblem(loadedFeed.supported
                        ? ''
                        : "Couldn't read this league's transactions, so move charges aren't counted below.");
                } else {
                    setLoadProblem(prev => prev || 'This league has no connected platform id, so its teams can\'t be listed.');
                }
            } catch (e) {
                console.error("Failed to load fees data", e);
                setLoadProblem('Something went wrong loading this league. Check the console for details.');
            } finally {
                setLoading(false);
            }
        };
        loadData();
    }, [activeLeague]);

    const movesByRoster = useMemo(() => countMovesByRoster({
        transactions: feed.transactions,
        isDefense: feed.isDefense,
        excludeDefenses: excludeDefs,
    }), [feed, excludeDefs]);

    const rows = useMemo(() => buildDuesRows({
        rosters,
        movesByRoster,
        ledger,
        baseDues: duesAmount,
        txnFeeAmount: txnFeeAmount,
        enableTxnFees: enableTxnFees,
    }), [rosters, movesByRoster, ledger, duesAmount, txnFeeAmount, enableTxnFees]);

    const totals = useMemo(() => duesTotals(rows), [rows]);

    const handleLedgerChange = (rosterId, amount) => {
        setLedger(prev => ({
            ...prev,
            [rosterId]: parseFloat(amount) || 0
        }));
    };

    const handleSave = async () => {
        if (!activeLeague?.id) return;
        setSaving(true);
        const result = await updateLeagueSettings(activeLeague.id, {
            dues_amount: duesAmount,
            enable_txn_fees: enableTxnFees,
            txn_fee_amount: txnFeeAmount,
            exclude_defenses_from_fees: excludeDefs,
            financial_ledger: ledger
        });

        if (result.ok) {
            patchActiveLeague({
                dues_amount: duesAmount,
                enable_txn_fees: enableTxnFees,
                txn_fee_amount: txnFeeAmount,
                exclude_defenses_from_fees: excludeDefs,
                financial_ledger: ledger,
            });
        }
        setMessage(result.ok ? 'Financial settings saved!' : result.message);
        if (result.ok) setTimeout(() => setMessage(''), 3000);
        setSaving(false);
    };

    if (loading) return <div className={styles.loading}>Loading Financials...</div>;

    return (
        <div className={styles.container}>
            <BackButton />
            <div className={styles.settingsCard}>
                <div className={styles.header}>
                    <i className="material-icons">payments</i>
                    <h1 className={styles.title}>League Financials</h1>
                </div>

                <div className={styles.settingsGrid}>
                    <div className={styles.infoGroup}>
                        <label>Base League Dues ($)</label>
                        <input 
                            type="number" 
                            className={styles.inputField} 
                            value={duesAmount} 
                            onChange={(e) => setDuesAmount(parseFloat(e.target.value) || 0)} 
                        />
                    </div>

                    <div className={styles.infoGroup}>
                        <label className={styles.checkboxLabel}>
                            <input 
                                type="checkbox" 
                                checked={enableTxnFees} 
                                onChange={(e) => setEnableTxnFees(e.target.checked)} 
                            />
                            Enable Transaction Fees
                        </label>
                        <p className={styles.helperText} style={{ margin: '8px 0 0 0' }}>
                            Moves are counted either way below &mdash; this only decides whether they cost anything.
                        </p>
                    </div>

                    {enableTxnFees && (
                        <>
                            <div className={styles.infoGroup}>
                                <label>Fee Per Transaction ($)</label>
                                <input 
                                    type="number" 
                                    className={styles.inputField} 
                                    value={txnFeeAmount} 
                                    onChange={(e) => setTxnFeeAmount(parseFloat(e.target.value) || 0)} 
                                />
                            </div>
                            <div className={styles.infoGroup}>
                                <label className={styles.checkboxLabel}>
                                    <input 
                                        type="checkbox" 
                                        checked={excludeDefs} 
                                        onChange={(e) => setExcludeDefs(e.target.checked)} 
                                    />
                                    Exclude Defenses from Fees
                                </label>
                            </div>
                        </>
                    )}
                </div>

                <div className={styles.divider}></div>

                <h2 className={styles.subHeading}>Payment Ledger</h2>
                <p className={styles.helperText}>
                    What each franchise owes is their base dues plus whatever their moves have cost them.
                    Enter what they have actually paid; the balance works itself out.
                </p>

                {loadProblem && <div className={styles.message}>{loadProblem}</div>}
                {movesProblem && <div className={styles.message}>{movesProblem}</div>}

                <div className={styles.ledgerList}>
                    {rows.map(r => (
                        <div key={r.rosterId} className={styles.ledgerRow}>
                            <div className={styles.ledgerTeam}>
                                <img src={r.avatar} alt="Team" className={styles.ledgerAvatar} />
                                <div className={styles.ledgerTeamText}>
                                    <span>{r.teamName}</span>
                                    {/* The move count shows whether or not the
                                        league charges for moves. Hiding it
                                        behind the fee toggle was the whole
                                        complaint: a commissioner who has not
                                        turned fees on still wants to see who
                                        has been churning the waiver wire. */}
                                    <span className={styles.ledgerBreakdown}>
                                        {money(r.dues)} dues
                                        {enableTxnFees
                                            ? <> + {r.moves} move{r.moves === 1 ? '' : 's'} &times; {money(r.feePerMove)} = {money(r.txnCharges)}</>
                                            : <> &middot; {r.moves} move{r.moves === 1 ? '' : 's'} (not charged)</>}
                                    </span>
                                </div>
                            </div>

                            <div className={styles.ledgerAmounts}>
                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Owed</span>
                                    <span className={styles.ledgerOwed}>{money(r.owed)}</span>
                                </div>

                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Paid</span>
                                    <div className={styles.ledgerInputWrapper}>
                                        <span className={styles.currencySymbol}>$</span>
                                        <input
                                            type="number"
                                            className={styles.ledgerInput}
                                            value={ledger[r.rosterId] || ''}
                                            onChange={(e) => handleLedgerChange(r.rosterId, e.target.value)}
                                            placeholder="0.00"
                                        />
                                    </div>
                                </div>

                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Balance</span>
                                    <span className={r.balance > 0 ? styles.balanceDue : styles.balanceClear}>
                                        {r.balance > 0 ? money(r.balance) : 'Paid up'}
                                    </span>
                                </div>
                            </div>
                        </div>
                    ))}

                    {rows.length > 0 && (
                        <div className={`${styles.ledgerRow} ${styles.ledgerTotals}`}>
                            <div className={styles.ledgerTeam}>
                                <div className={styles.ledgerTeamText}>
                                    <span>League total</span>
                                    <span className={styles.ledgerBreakdown}>
                                        {totals.moves} move{totals.moves === 1 ? '' : 's'}
                                        {enableTxnFees ? ' charged' : ' (not charged)'}
                                    </span>
                                </div>
                            </div>
                            <div className={styles.ledgerAmounts}>
                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Owed</span>
                                    <span className={styles.ledgerOwed}>{money(totals.owed)}</span>
                                </div>
                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Collected</span>
                                    <span className={styles.ledgerOwed}>{money(totals.paid)}</span>
                                </div>
                                <div className={styles.ledgerFigure}>
                                    <span className={styles.ledgerFigureLabel}>Outstanding</span>
                                    <span className={totals.balance > 0 ? styles.balanceDue : styles.balanceClear}>
                                        {totals.balance > 0 ? money(totals.balance) : 'All in'}
                                    </span>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {message && <div className={styles.message}>{message}</div>}
                
                <button className={styles.saveBtn} onClick={handleSave} disabled={saving}>
                    {saving ? 'Saving...' : 'Save Financials'}
                </button>
            </div>
        </div>
    );
}