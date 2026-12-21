"""Rest-of-season model: what a player will produce per remaining week.

A trade is a bet on the rest of the season, not on next week. This predicts,
from what is known at a given week, each player's average stat line over the
remaining fantasy weeks -- with weeks he misses counted as zeros, so health
and role security are part of the value, not an afterthought.

Snapshots are taken at every week from 3 to 13 (when trades actually happen)
in every season. Train on 2019-2024, test on 2025 and 2026.
"""
import gzip, json, sys
import numpy as np, pandas as pd, lightgbm as lgb
from features import TARGETS, load

FANTASY_END = 17           # fantasy playoffs end in week 17
SCORING = dict(pass_yd=0.04, pass_td=4, pass_int=-1, rush_yd=0.1, rush_td=6, rec=1.0, rec_yd=0.1, rec_td=6, fum_lost=-2)
def ppr(frame): return sum(frame[k] * v for k, v in SCORING.items())

FANTASY_END_DEFAULT = FANTASY_END
SLEEPER_WEIGHT = 0.45      # share of Sleeper's this-week projection in the final blend (chosen on 2024)
MEAN_COLS = TARGETS + ['ppr', 'tgt_sh', 'car_sh', 'air_sh', 'snap_sh', 'pass_sh', 'rec_rz_tgt', 'rush_rz_att']

def prepare(raw):
    """Played games, team-week totals and defense-allowed tables from raw stat rows."""
    raw = raw.copy()
    for c in TARGETS + ['off_snp', 'tm_off_snp', 'rec_air_yd', 'pass_air_yd', 'rec_rz_tgt', 'rush_rz_att']:
        if c not in raw.columns: raw[c] = 0.0
        raw[c] = pd.to_numeric(raw[c], errors='coerce').fillna(0.0)
    raw = raw[raw['team'].notna()]
    raw['played'] = (raw['off_snp'] > 0) | (raw[TARGETS].abs().sum(axis=1) > 0)
    games = raw[raw['played']].copy()
    games['ppr'] = ppr(games)
    team = games.groupby(['s', 'w', 'team']).agg(tm_pass=('pass_att', 'sum'), tm_rush=('rush_att', 'sum'),
                                                tm_tgt=('rec_tgt', 'sum'), tm_air=('rec_air_yd', 'sum'),
                                                tm_ppr=('ppr', 'sum'), opp=('opp', 'first')).reset_index()
    games = games.merge(team[['s', 'w', 'team', 'tm_pass', 'tm_rush', 'tm_tgt', 'tm_air']], on=['s', 'w', 'team'], how='left')
    games['tgt_sh'] = games['rec_tgt'] / games['tm_tgt'].replace(0, np.nan)
    games['car_sh'] = games['rush_att'] / games['tm_rush'].replace(0, np.nan)
    games['air_sh'] = games['rec_air_yd'] / games['tm_air'].replace(0, np.nan)
    games['snap_sh'] = games['off_snp'] / games['tm_off_snp'].replace(0, np.nan)
    games['pass_sh'] = games['pass_att'] / games['tm_pass'].replace(0, np.nan)
    allowed = games.groupby(['s', 'w', 'opp', 'pos'])['ppr'].sum().rename('allow').reset_index()
    return games, team, allowed

def load_projections():
    proj = []
    with gzip.open('raw/projections.jsonl.gz', 'rt') as fh:
        for line in fh:
            r = json.loads(line)
            proj.append({'id': r['id'], 's': r['s'], 'w': r['w'], 'team': r.get('team'), 'opp': r.get('opp'),
                         'sp_ppr': r['st'].get('pts_ppr'), **{f'sp_{k}': r['st'].get(k, 0) or 0 for k in TARGETS}})
    return pd.DataFrame(proj).drop_duplicates(['id', 's', 'w'])

def snapshot(games, team, allowed, proj, s, cut, end, schedule=None, with_targets=True):
    """Everything known about every player before week `cut`, one row each.

    `schedule` (team, w, opp) for the remaining weeks; taken from the games
    themselves when training, from Sleeper's upcoming-week projections live.
    """
    gs = games[games['s'] == s]
    prev = games[games['s'] == s - 1].groupby('id').agg(**{f'{c}__prev': (c, 'mean') for c in MEAN_COLS},
                                                        games__prev=('w', 'count')).reset_index()
    before = gs[gs['w'] < cut]
    horizon = end - cut + 1
    agg = before.groupby('id').agg(**{f'{c}__sd': (c, 'mean') for c in MEAN_COLS},
                                   games__sd=('w', 'count'), last_w=('w', 'max'))
    last3 = before[before['w'] >= cut - 3].groupby('id').agg(**{f'{c}__l3': (c, 'mean') for c in MEAN_COLS})
    latest = before.sort_values('w').groupby('id').tail(1).set_index('id')[['pos', 'team', 'yexp', 'name']]
    snap = agg.join(last3).join(latest).reset_index()
    team_games = before.groupby('team')['w'].nunique().rename('team_games')
    snap = snap.merge(team_games, left_on='team', right_index=True, how='left')
    snap['avail__sd'] = snap['games__sd'] / snap['team_games']
    snap['missed_last__sd'] = (cut - 1) - snap['last_w']
    tctx = team[(team['s'] == s) & (team['w'] < cut)].groupby('team').agg(
        tm_ppr__sd=('tm_ppr', 'mean'), tm_pass__sd=('tm_pass', 'mean'), tm_rush__sd=('tm_rush', 'mean')).reset_index()
    snap = snap.merge(tctx, on='team', how='left')
    def_so_far = allowed[(allowed['s'] == s) & (allowed['w'] < cut)].groupby(['opp', 'pos'])['allow'].mean()
    pos_avg = def_so_far.groupby('pos').mean()
    rel = (def_so_far / def_so_far.index.get_level_values('pos').map(pos_avg).values).rename('rel').reset_index()
    if schedule is None:
        schedule = team[(team['s'] == s) & (team['w'] >= cut) & (team['w'] <= end)][['team', 'w', 'opp']]
    sos = schedule.merge(rel, on='opp', how='left').groupby(['team', 'pos'])['rel'].mean().rename('sos__ros').reset_index()
    snap = snap.merge(sos, on=['team', 'pos'], how='left')
    snap = snap.merge(prev, on='id', how='left')
    now = proj[(proj['s'] == s) & (proj['w'] == cut)]
    snap = snap.merge(now[['id', 'sp_ppr'] + [f'sp_{k}' for k in TARGETS]].rename(columns={'sp_ppr': 'sp__now'}), on='id', how='left')
    if with_targets:
        after = gs[(gs['w'] >= cut) & (gs['w'] <= end)]
        tgt = after.groupby('id')[TARGETS + ['ppr']].sum() / horizon
        tgt.columns = [f'y_{c}' for c in tgt.columns]
        snap = snap.merge(tgt.reset_index(), on='id', how='left')
        for c in tgt.columns: snap[c] = snap[c].fillna(0.0)
    snap['s'], snap['cut'], snap['horizon'] = s, cut, horizon
    snap['yexp'] = pd.to_numeric(snap['yexp'], errors='coerce')
    for p in ['QB', 'RB', 'WR', 'TE']: snap[f'is_{p}'] = (snap['pos'] == p).astype(int)
    return snap

def feature_list(df):
    return list(dict.fromkeys([c for c in df.columns if '__' in c] + ['yexp', 'cut', 'horizon', 'is_QB', 'is_RB', 'is_WR', 'is_TE', 'games__sd']))

def blend(model_stats, snap):
    """Final per-week stat line: model, pulled toward Sleeper's this-week line where it has one."""
    out = {}
    for k in TARGETS:
        sp = snap[f'sp_{k}']
        out[k] = np.where(snap['sp__now'].notna(), (1 - SLEEPER_WEIGHT) * model_stats[k] + SLEEPER_WEIGHT * sp.fillna(0), model_stats[k])
    return out

if __name__ == '__main__':
    games, team, allowed = prepare(load('stats'))
    proj = load_projections()
    last_week = games.groupby('s')['w'].max().to_dict()
    rows = []
    for s in sorted(games['s'].unique()):
        if s < 2019: continue
        end = min(FANTASY_END, last_week[s])
        for cut in range(3, 14):
            if end - cut + 1 < 4: continue
            rows.append(snapshot(games, team, allowed, proj, s, cut, end))
    df = pd.concat(rows, ignore_index=True)
    FEATS = feature_list(df)
    df.to_pickle('ros.pkl')

    train = df[df['s'] <= 2024]
    test = df[df['s'] >= 2025].copy()
    PARAMS = dict(objective='poisson', learning_rate=0.03, num_leaves=15, min_data_in_leaf=100,
                  feature_fraction=0.8, bagging_fraction=0.8, bagging_freq=1, lambda_l2=2.0, verbose=-1)
    for t in TARGETS:
        m = lgb.train(PARAMS, lgb.Dataset(train[FEATS], train[f'y_{t}'].clip(lower=0)), num_boost_round=400)
        m.save_model(f'models/ros_{t}.txt')
        test[f'p_{t}'] = m.predict(test[FEATS])
    test['model'] = ppr({k: test[f'p_{k}'] for k in SCORING})
    test['actual'] = test['y_ppr']
    # Baselines a trade calculator might use, per remaining week:
    test['b_ppg'] = test['ppr__sd']                               # points per game played so far
    test['b_ppw'] = test['ppr__sd'] * test['avail__sd']           # ...times how often he's been available
    test['b_sleeper'] = test['sp__now']                           # Sleeper's projection for this week

    # Judge on players someone would actually trade for or away.
    ev = test[(test['ppr__sd'] >= 5) & test['sp__now'].notna()].copy()
    def mae(a, b): return float(np.mean(np.abs(a - b)))
    def rank(frame, col):
        v = [g[col].rank().corr(g['actual'].rank()) for _, g in frame.groupby(['s', 'cut', 'pos']) if len(g) >= 10]
        return float(np.nanmean(v))
    out = []
    for s in sorted(ev['s'].unique()):
        for pos in ['ALL', 'QB', 'RB', 'WR', 'TE']:
            g = ev[ev['s'] == s] if pos == 'ALL' else ev[(ev['s'] == s) & (ev['pos'] == pos)]
            out.append(dict(season=int(s), pos=pos, n=len(g),
                            **{f'mae_{k}': mae(g[c], g['actual']) for k, c in [('model', 'model'), ('ppg', 'b_ppg'), ('ppw', 'b_ppw'), ('sleeper_wk', 'b_sleeper')]},
                            **{f'rank_{k}': rank(g, c) for k, c in [('model', 'model'), ('ppg', 'b_ppg'), ('sleeper_wk', 'b_sleeper')]}))
    pd.set_option('display.width', 220)
    print(pd.DataFrame(out).round(3).to_string(index=False))
    test.to_pickle('ros_test.pkl')
