import React, { useState, useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { supabase } from '../supabaseClient';
import { useLeague } from '../context/LeagueContext';
import { getLeagueTeamManagers, getAwards, getLeagueRecords, loadPlayers, getLeagueRosters, getLeagueData, getNflState } from '../utils/helper';
import { isSameLeagueChain } from '../utils/yahooHistory';
import { sleeperLeagueFormat, estimateLeagueFormatFromRosterSets, formatLabel } from '../utils/leagueFormat';
import { syncActiveLeague } from '../utils/leagueInfo';
import styles from './Managers.module.css';
import { resolveImageSrc, onImageError } from '../utils/imageFallback';
import { isYahooLeagueId } from '../utils/platformIds';
import { authHeaders } from '../utils/authFetch';

// The same season-by-season wins/losses walk the AI eval used to do inside
// the serverless function itself, via raw Sleeper-only fetches -- which is
// why it silently returned nothing for a Yahoo league (the fetch 404s, the
// loop breaks on the first iteration). Built here instead, with the app's own
// platform-aware helpers, so a Yahoo manager's real season history reaches
// the prompt the same way a Sleeper manager's does.
const buildManagerHistory = async (startLeagueId, managerId) => {
    const history = [];
    let currentLeagueId = startLeagueId;
    let targetRosterId = null;
    const visited = new Set();
    let successor = null;

    while (currentLeagueId && currentLeagueId !== "0" && currentLeagueId !== 0 && !visited.has(currentLeagueId)) {
        visited.add(currentLeagueId);
        const lData = await getLeagueData(currentLeagueId);
        if (!lData) break;

        // Same guard the records and trophy-room walks use: a bad renew
        // pointer would otherwise attribute another league's seasons to this
        // manager's history.
        if (successor && !isSameLeagueChain(lData, successor)) break;
        successor = lData;

        const rData = await getLeagueRosters(currentLeagueId, { teamsOnly: true });
        const rosters = Object.values(rData?.rosters || {});

        let roster;
        if (!targetRosterId) {
            roster = rosters.find(r => r.owner_id === managerId || r.co_owners?.includes(managerId));
            if (roster) targetRosterId = roster.roster_id;
        } else {
            roster = rosters.find(r => String(r.roster_id) === String(targetRosterId));
        }

        if (roster) {
            const wins = roster.settings?.wins || 0;
            const losses = roster.settings?.losses || 0;
            const wasDifferentOwner = roster.owner_id !== managerId && !(roster.co_owners || []).includes(managerId);
            if (wins > 0 || losses > 0) {
                history.push({
                    year: lData.season,
                    wins,
                    losses,
                    note: wasDifferentOwner ? "Inherited orphan team." : "Managed by current user.",
                });
            }
        }

        currentLeagueId = lData.previous_league_id || 0;
    }

    return history;
};

const parseAiResponse = (rawText) => {
    try {
        return JSON.parse(rawText);
    } catch (e) {
        let clean = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
        while (clean.endsWith('}')) {
            try {
                return JSON.parse(clean);
            } catch (err) {
                clean = clean.slice(0, -1).trim();
            }
        }
        throw new Error("Catastrophic JSON format error.");
    }
};

export default function Managers() {
    const { activeLeague, isPremium, setShowPremiumModal } = useLeague();
    const [searchParams, setSearchParams] = useSearchParams();
    
    const [loading, setLoading] = useState(true);
    const [mergedManagers, setMergedManagers] = useState([]);
    const [myManagerId, setMyManagerId] = useState(null);
    // How many seasons this league's own history actually covers -- a brand
    // new Sleeper or Yahoo league looks exactly like this the first time
    // through too, not just a first-season ESPN one.
    const [seasonsTracked, setSeasonsTracked] = useState(0);
    
    // Engine State
    const [evaluations, setEvaluations] = useState({});
    const [evalRecords, setEvalRecords] = useState({}); 
    const [evalLoading, setEvalLoading] = useState(false);
    const [uiErrorMessage, setUiErrorMessage] = useState(null);
    
    const selectedManagerId = searchParams.get('manager');
    const selectedManager = mergedManagers.find(m => m.managerId === selectedManagerId);
    
    const normalizeStr = (str) => (str || '').toLowerCase().replace(/[^a-z0-9]/g, '');

    useEffect(() => {
        const load = async () => {
            if (!activeLeague?.sleeper_league_id) return;
            setLoading(true);
            try {
                if (syncActiveLeague) {
                    syncActiveLeague(activeLeague.sleeper_league_id, activeLeague.league_name);
                }
                
                const [tmData, podiumsData, recordsData] = await Promise.all([
                    getLeagueTeamManagers(activeLeague.sleeper_league_id),
                    getAwards(true, activeLeague.sleeper_league_id),
                    getLeagueRecords(true, activeLeague.sleeper_league_id)
                ]);

                setSeasonsTracked(Object.keys(tmData?.teamManagersMap || {}).length);

                let foundMyManagerId = null;
                const { data: sessionData } = await supabase.auth.getSession();
                const { data: ulData } = await supabase.from('user_leagues').select('user_id, team_name').eq('league_id', activeLeague.id);
                const userIds = ulData?.map(u => u.user_id) || [];
                const { data: profilesData } = await supabase.from('profiles').select('id, favorite_team').in('id', userIds);
                
                const dbUsers = ulData?.map(ul => ({
                    ...ul,
                    favorite_team: profilesData?.find(p => p.id === ul.user_id)?.favorite_team
                }));

                if (sessionData?.session?.user) {
                    const myUlRecord = dbUsers?.find(u => u.user_id === sessionData.session.user.id);
                    const searchName = normalizeStr(myUlRecord?.team_name);
                    
                    if (searchName && searchName !== normalizeStr('commissioner team')) {
                        for (const [rId, rData] of Object.entries(tmData.teamManagersMap[tmData.currentSeason] || {})) {
                            if (normalizeStr(rData.team?.name) === searchName) {
                                foundMyManagerId = rData.managers?.[0];
                                break;
                            }
                        }
                    }
                }
                setMyManagerId(foundMyManagerId);

                const currentSeason = tmData.currentSeason;
                const activeRosters = tmData.teamManagersMap[currentSeason] || {};
                const formatted = [];

                for (const [rId, rData] of Object.entries(activeRosters)) {
                    const primaryManagerId = rData.managers?.[0];
                    if (!primaryManagerId) continue;
                    const sleeperUser = tmData.users[primaryManagerId] || {};
                    const teamName = rData.team.name;
                    
                    let supaUser = dbUsers?.find(u => {
                        const dbName = normalizeStr(u.team_name);
                        return dbName === normalizeStr(teamName) || dbName === normalizeStr(sleeperUser.display_name);
                    });

                    const rings = [];
                    const runnerUps = [];
                    const toiletBowls = [];

                    (podiumsData || []).forEach(p => {
                        const yearRosters = tmData.teamManagersMap[p.year] || {};
                        if (yearRosters[p.champion]?.managers?.includes(primaryManagerId)) rings.push(p.year);
                        if (yearRosters[p.second]?.managers?.includes(primaryManagerId)) runnerUps.push(p.year);
                        if (yearRosters[p.toilet]?.managers?.includes(primaryManagerId)) toiletBowls.push(p.year);
                    });

                    const managerRecord = recordsData?.regularSeasonData?.leagueManagerRecords?.[primaryManagerId] || { wins: 0, losses: 0, ties: 0 };

                    formatted.push({
                        rosterId: rId,
                        managerId: primaryManagerId,
                        teamName: teamName,
                        teamAvatar: rData.team.avatar,
                        username: sleeperUser.display_name || 'Unknown Manager',
                        favoriteTeam: supaUser?.favorite_team || null,
                        rings: rings,
                        runnerUps: runnerUps,
                        toiletBowls: toiletBowls,
                        record: managerRecord
                    });
                }
                formatted.sort((a, b) => b.rings.length - a.rings.length);
                setMergedManagers(formatted);

            } catch (e) {
                console.error("Failed to load managers layout:", e);
            } finally {
                setLoading(false);
            }
        };
        load();
    }, [activeLeague]);

    const runEvaluation = async (manager, forceRegenerate = false, autoCheckOnly = false) => {
        setEvalLoading(true);
        setUiErrorMessage(null);
        
        try {
            // Strict Premium Paywall - Block non-premium users from executing or fetching
            if (!isPremium) {
                if (!autoCheckOnly) {
                    setShowPremiumModal(true);
                }
                setEvalLoading(false);
                return;
            }

            const currentYear = new Date().getFullYear();
            
            const { data: existing } = await supabase
                .from('ai_evaluations')
                .select('*')
                .eq('manager_id', manager.managerId)
                .eq('league_id', activeLeague.sleeper_league_id)
                .eq('year', currentYear)
                .maybeSingle();

            const currentRegens = existing?.regen_count ?? (existing?.regenerated ? 1 : 0);
            const regenLimit = 5;

            // 1. Initial Cache Load (Silent Auto-Check on page load)
            if (existing && !forceRegenerate) {
                try {
                    const parsed = parseAiResponse(existing.evaluation_text);
                    setEvaluations(prev => ({ ...prev, [manager.managerId]: parsed }));
                    setEvalRecords(prev => ({ ...prev, [manager.managerId]: existing }));
                } catch (e) {
                    console.error("Cache Parsing Failed:", e);
                    setUiErrorMessage("The cached evaluation was corrupted. Please regenerate.");
                }
                setEvalLoading(false);
                return;
            }

            // 2. Limit Check for forced regeneration
            if (existing && forceRegenerate) {
                if (currentRegens >= regenLimit) {
                    alert(`You have reached the absolute maximum of ${regenLimit} scouting reports for this manager this season.`);
                    setEvalLoading(false);
                    return;
                }
            }

            // Stop here if we were only passively checking on mount
            if (autoCheckOnly) {
                setEvalLoading(false);
                return; 
            }

            setEvalLoading(true);

            const leagueId = activeLeague.sleeper_league_id;
            const [pData, rData, lData] = await Promise.all([
                loadPlayers(leagueId),
                getLeagueRosters(leagueId),
                getLeagueData(leagueId),
            ]);
            const playersMap = pData?.players || {};

            const targetRoster = Object.values(rData?.rosters || {}).find(
                r => r.owner_id === manager.managerId || r.co_owners?.includes(manager.managerId)
            );

            const mappedPlayerStrings = (targetRoster?.players || []).map(pId => {
                const player = playersMap[pId];
                return player ? `${player.fn} ${player.ln} (${player.pos} - ${player.t})` : 'Unknown Player';
            });

            // Sleeper says its league format directly. Yahoo's league object has
            // no such field -- there's nothing real to read -- so it's estimated
            // from how many players carried over from last season's rosters to
            // this one (src/utils/leagueFormat.js). Redraft is the fallback: the
            // common case, not a guess dressed up as Dynasty.
            let leagueFormat = 'redraft';
            if (!isYahooLeagueId(leagueId)) {
                leagueFormat = sleeperLeagueFormat(lData?.settings?.type);
            } else if (lData?.previous_league_id) {
                const priorRosters = await getLeagueRosters(lData.previous_league_id);
                const estimate = estimateLeagueFormatFromRosterSets(
                    Object.values(rData?.rosters || {}),
                    Object.values(priorRosters?.rosters || {})
                );
                if (estimate.format) leagueFormat = estimate.format;
            }

            const history = await buildManagerHistory(leagueId, manager.managerId);

            // The prompt used to hardcode "we are in the pre-season" year-round,
            // which goes wrong the moment games start being played -- the AI would
            // keep insisting a season with real wins and losses in the history
            // above hadn't started yet. The real NFL state fixes the timeline
            // framing to whatever's actually true when the report is generated.
            const nflState = await getNflState().catch(() => null);
            const seasonPhase = nflState?.season_type === 'post' ? 'postseason'
                : nflState?.season_type === 'off' ? 'offseason'
                : (nflState?.season_type === 'regular' ? 'in-season' : 'preseason');

            const response = await fetch('/api/evaluate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(await authHeaders()) },
                body: JSON.stringify({
                    action: 'manager',
                    managerId: manager.managerId,
                    leagueId,
                    teamName: manager.teamName,
                    currentRosterPlayers: mappedPlayerStrings,
                    leagueFormat: formatLabel(leagueFormat),
                    history,
                    season: lData?.season || nflState?.season,
                    seasonPhase,
                    currentWeek: nflState?.display_week || nflState?.week || null,
                }),
            });

            if (!response.ok) {
                const errJson = await response.json().catch(() => ({}));
                throw new Error(errJson.error || `Server API error ${response.status}`);
            }

            const data = await response.json();
            if (!data.evaluation) throw new Error("API completely executed but returned an empty response block.");
            
            let newEvalParsed = parseAiResponse(data.evaluation); 

            // Save to database and instantly update local state so UI unlocks
            if (existing && forceRegenerate) {
                const updatedRow = await supabase.from('ai_evaluations')
                    .update({ evaluation_text: data.evaluation, regen_count: currentRegens + 1 })
                    .eq('id', existing.id)
                    .select().single();
                    
                setEvalRecords(prev => ({ ...prev, [manager.managerId]: updatedRow.data }));
            } else if (!existing) {
                const newRow = await supabase.from('ai_evaluations')
                    .insert({
                        manager_id: manager.managerId,
                        league_id: activeLeague.sleeper_league_id,
                        year: currentYear,
                        evaluation_text: data.evaluation,
                        regen_count: 1
                    })
                    .select().single();
                    
                setEvalRecords(prev => ({ ...prev, [manager.managerId]: newRow.data }));
            }

            setEvaluations(prev => ({ ...prev, [manager.managerId]: newEvalParsed }));

        } catch (err) {
            console.error("Scouting Pipeline Root Error:", err);
            setUiErrorMessage(err.message || "Failed to parse system response.");
        } finally {
            setEvalLoading(false);
        }
    };

    useEffect(() => {
        if (selectedManager && !evaluations[selectedManager.managerId] && !evalLoading) {
            runEvaluation(selectedManager, false, true);
        }
    }, [selectedManager]);

    if (loading) return <div className={styles.loading}>Loading Franchise Owners...</div>;

    if (selectedManager) {
        const evalData = evaluations[selectedManager.managerId];
        const canRegenerate = activeLeague?.is_commissioner || myManagerId === selectedManager.managerId;
        
        const dbRecord = evalRecords[selectedManager.managerId];
        const usedRegens = dbRecord?.regen_count ?? (dbRecord?.regenerated ? 1 : 0);
        const maxRegens = 5;
        const remainingRegens = Math.max(0, maxRegens - usedRegens);
        const hasMaxedRegens = usedRegens >= maxRegens;

        return (
            <div className={styles.container}>
                <div className={styles.detailedView}>
                    <button className={styles.backBtn} onClick={() => setSearchParams({})}>
                        <i className="material-icons">arrow_back</i> Back to Managers
                    </button>
                    
                    <div className={styles.detailHeader}>
                        <img src={selectedManager.teamAvatar} alt="Team" className={styles.detailAvatar} />
                        <div className={styles.detailTitle}>
                            <h1>{selectedManager.teamName}</h1>
                            <h3>@{selectedManager.username}</h3>
                        </div>
                    </div>

                    <div className={styles.detailBody}>
                        <div className={styles.detailColumn}>
                            <h4 className={styles.sectionHeading}>Historical Accolades</h4>
                            <div className={styles.accoladesList}>
                                <div className={styles.accoladeItem}>
                                    <span className={styles.emoji}> </span> 
                                    <strong>Championships:</strong> {selectedManager.rings.length > 0 ? selectedManager.rings.join(', ') : 'None'}
                                </div>
                                <div className={styles.accoladeItem}>
                                    <span className={styles.emoji}> </span> 
                                    <strong>Runner-Ups:</strong> {selectedManager.runnerUps.length > 0 ? selectedManager.runnerUps.join(', ') : 'None'}
                                </div>
                                <div className={styles.accoladeItem}>
                                    <span className={styles.emoji}> </span> 
                                    <strong>Toilet Bowls:</strong> {selectedManager.toiletBowls.length > 0 ? selectedManager.toiletBowls.join(', ') : 'None'}
                                </div>
                            </div>

                            <h4 className={styles.sectionHeading} style={{marginTop: '30px'}}>All-Time Record</h4>
                            <div className={styles.recordBox}>
                                {selectedManager.record.wins}W - {selectedManager.record.losses}L {selectedManager.record.ties > 0 ? `- ${selectedManager.record.ties}T` : ''}
                            </div>
                        </div>

                        <div className={styles.detailColumn}>
                            <h4 className={styles.sectionHeading}>Franchise Analytics</h4>
                            <div className={styles.aiBox}>
                                {!isPremium ? (
                                    <div style={{ textAlign: 'center', padding: '20px 10px' }}>
                                        <i className="material-icons" style={{ fontSize: '40px', color: '#eebf1c', opacity: '0.9', marginBottom: '10px' }}>lock</i>
                                        <h4 style={{ margin: '0 0 8px 0', color: '#f8fafc', fontSize: '1.1em' }}>Premium AI Scouting</h4>
                                        <p style={{ fontSize: '0.85em', color: '#94a3b8', lineHeight: '1.5', marginBottom: '15px' }}>
                                            Unlock deep insights into manager tendencies, trade philosophies, and roster strategies.
                                        </p>
                                        <button 
                                            onClick={() => setShowPremiumModal(true)}
                                            style={{ background: '#eebf1c', border: 'none', color: '#121212', padding: '10px 20px', borderRadius: '6px', cursor: 'pointer', fontSize: '0.9em', fontWeight: 'bold' }}
                                        >
                                            Upgrade to Premium
                                        </button>
                                    </div>
                                ) : uiErrorMessage ? (
                                    <p style={{ color: '#ef4444', fontSize: '0.9em' }}><strong>Pipeline Failure:</strong> {uiErrorMessage}</p>
                                ) : !evalData && !evalLoading ? (
                                    <div style={{ textAlign: 'center', padding: '15px 0' }}>
                                        <button 
                                            onClick={() => runEvaluation(selectedManager, false, false)}
                                            style={{ background: '#eebf1c', border: 'none', color: '#121212', padding: '10px 15px', borderRadius: '6px', cursor: 'pointer', fontSize: '0.9em', fontWeight: 'bold', marginBottom: '15px' }}
                                        >
                                            Generate AI Scouting Report
                                        </button>
                                        <div style={{ fontSize: '0.75em', color: '#94a3b8', lineHeight: '1.5', padding: '0 10px' }}>
                                            <p style={{ margin: '0 0 6px 0', fontWeight: '500' }}>You are allotted 5 scouting reports per season.</p>
                                            <p style={{ margin: '0', fontStyle: 'italic', color: '#64748b' }}>*For Keeper & Redraft leagues, we highly recommend waiting until after your draft is complete to generate your evaluation for the most accurate results.</p>
                                        </div>
                                    </div>
                                ) : (
                                    <>
                                        <p><strong>Strategy Pattern:</strong> {evalData?.strategy} </p>
                                        <p><strong>Manager Profile:</strong> {evalData?.profile} </p>
                                        <p><strong>Trading Philosophy:</strong> {evalData?.philosophy} </p>
                                    </>
                                )}
                                
                                {isPremium && evalLoading && <span className={styles.aiSubtext}>Gemini Engine compiling records...</span>}
                                
                                {isPremium && evalData && !evalLoading && canRegenerate && !uiErrorMessage && (
                                    <div style={{ marginTop: '15px', paddingTop: '15px', borderTop: '1px solid rgba(255,255,255,0.1)' }}>
                                        {hasMaxedRegens ? (
                                            <span className={styles.aiSubtext} style={{ color: '#ef4444' }}>
                                                You have used all {maxRegens} of your evaluations for this manager ({usedRegens}/{maxRegens}).
                                            </span>
                                        ) : (
                                            <div style={{ textAlign: 'center' }}>
                                                <button 
                                                    onClick={() => runEvaluation(selectedManager, true, false)}
                                                    style={{ background: '#1e2530', border: '1px solid #eebf1c', color: '#eebf1c', padding: '8px 15px', borderRadius: '6px', cursor: 'pointer', fontSize: '0.85em', fontWeight: 'bold', marginBottom: '8px' }}
                                                >
                                                    Regenerate Scouting Report ({remainingRegens} Remaining)
                                                </button>
                                                <p style={{ fontSize: '0.7em', color: '#64748b', fontStyle: 'italic', margin: '0' }}>*Keeper & Redraft leagues: Ensure your draft is complete before using your final regeneration.</p>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className={styles.container}>
            <div className={styles.headerControls}>
                <h2 className={styles.title}>League Managers</h2>
            </div>

            {seasonsTracked <= 1 && (
                <div style={{ textAlign: 'center', color: '#94a3b8', background: 'rgba(255, 255, 255, 0.02)', border: '1px dashed rgba(255, 255, 255, 0.1)', borderRadius: '12px', padding: '24px 20px', marginBottom: '20px' }}>
                    <h3 style={{ color: '#f8fafc', margin: '0 0 8px 0' }}>Just Getting Started</h3>
                    <p style={{ margin: 0 }}>
                        This is your league's first tracked season, so there's no career history behind these
                        managers yet -- championships, runner-ups, and multi-year records will start building here
                        once your league carries over into a new season.
                    </p>
                </div>
            )}

            <div className={styles.managersGrid}>
                {mergedManagers.map(manager => (
                    <div 
                        key={manager.managerId} 
                        className={styles.managerCard} 
                        onClick={() => setSearchParams({ manager: manager.managerId })}
                    >
                        <div className={styles.cardHeader}>
                            <img src={resolveImageSrc(manager.teamAvatar, '/fallback.png')} alt="Avatar" className={styles.avatar} referrerPolicy="no-referrer" onError={onImageError(manager.teamAvatar, '/fallback.png')} />
                            <div className={styles.headerText}>
                                <h3 className={styles.teamName}>{manager.teamName}</h3>
                                <div className={styles.userName}>@{manager.username}</div>
                            </div>
                        </div>
                        
                        <div className={styles.metaStrip}>
                            <div className={styles.favTeamWrapper}>
                                {manager.favoriteTeam ? (
                                    <img 
                                        src={`https://sleepercdn.com/images/team_logos/nfl/${manager.favoriteTeam.toLowerCase()}.png`} 
                                        alt="Fav Team" 
                                        className={styles.favTeamIcon} 
                                    />
                                ) : (
                                    <div className={styles.noFavTeam}>No Team Link</div>
                                )}
                            </div>
                            <div className={styles.ringCount}>
                                  {manager.rings.length}
                            </div>
                        </div>

                        <div className={styles.aiSnippet}>
                            {isPremium ? (
                                <>
                                    <i className="material-icons">auto_awesome</i> 
                                    <span>Scouting report ready</span>
                                </>
                            ) : (
                                <>
                                    <i className="material-icons" style={{ color: '#eebf1c', fontSize: '16px' }}>lock</i> 
                                    <span style={{ color: '#eebf1c' }}>Pro Scouting Report</span>
                                </>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}