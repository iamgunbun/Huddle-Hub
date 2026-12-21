"""Train one model per NFL stat, score the predicted stat lines, and backtest.

Train on 2019-2024. Test on 2025 (a full season the model never saw) and on
2026 to date. Every feature comes from games before the one predicted.
"""
import gzip, json, sys
import numpy as np, pandas as pd, lightgbm as lgb
from features import TARGETS, feature_columns

SCORING = {
    'ppr':  dict(pass_yd=0.04, pass_td=4, pass_int=-1, rush_yd=0.1, rush_td=6, rec=1.0, rec_yd=0.1, rec_td=6, fum_lost=-2),
    'half': dict(pass_yd=0.04, pass_td=4, pass_int=-1, rush_yd=0.1, rush_td=6, rec=0.5, rec_yd=0.1, rec_td=6, fum_lost=-2),
    'std':  dict(pass_yd=0.04, pass_td=4, pass_int=-1, rush_yd=0.1, rush_td=6, rec=0.0, rec_yd=0.1, rec_td=6, fum_lost=-2),
}
def score(frame, fmt):
    return sum(frame.get(k, 0) * v for k, v in SCORING[fmt].items())

df = pd.read_pickle('features.pkl')
df = df[df['s'] >= 2019]
ALL_FEATS = feature_columns(df)
VARIANT = next((a for a in sys.argv[1:] if not a.startswith('--')), 'full')
FEATS = [c for c in ALL_FEATS
         if (VARIANT in ('full', 'vacated') or not c.startswith('vac__'))
         and (VARIANT in ('full', 'sleeper') or not c.startswith('sp__'))]
print('variant', VARIANT, len(FEATS), 'features', file=sys.stderr)
train = df[df['s'] <= 2024]
test = df[df['s'] >= 2025].copy()

PARAMS = dict(objective='poisson', learning_rate=0.05, num_leaves=15, min_data_in_leaf=80,
              feature_fraction=0.8, bagging_fraction=0.8, bagging_freq=1, lambda_l2=1.0, verbose=-1)
SPLIT = '--split' in sys.argv
models = {}
for tgt in TARGETS:
    if SPLIT:
        # One model per position: a QB's passing and a receiver's targets are
        # different games, and QBs are only ~13% of rows in a shared model.
        test[f'pred_{tgt}'] = 0.0
        for pos in ['QB', 'RB', 'WR', 'TE']:
            tr = train[train['pos'] == pos]
            m = lgb.train({**PARAMS, 'min_data_in_leaf': 40}, lgb.Dataset(tr[FEATS], tr[tgt].clip(lower=0)), num_boost_round=300)
            models[(tgt, pos)] = m
            mask = test['pos'] == pos
            test.loc[mask, f'pred_{tgt}'] = m.predict(test.loc[mask, FEATS])
    elif '--residual' in sys.argv:
        # Start from Sleeper's projected stat and learn only the correction.
        # Weeks without a Sleeper projection fall back to the full model.
        base_tr = train[f'sp__{tgt}']
        has = base_tr.notna()
        RES = dict(objective='huber', alpha=max(1.0, float(train[tgt].std())), learning_rate=0.03, num_leaves=15,
                   min_data_in_leaf=150, feature_fraction=0.8, bagging_fraction=0.8, bagging_freq=1, lambda_l2=5.0, verbose=-1)
        m_res = lgb.train(RES, lgb.Dataset(train.loc[has, FEATS], (train.loc[has, tgt] - base_tr[has])), num_boost_round=200)
        m_full = lgb.train(PARAMS, lgb.Dataset(train[FEATS], train[tgt].clip(lower=0)), num_boost_round=300)
        models[(tgt, 'res')] = m_res; models[(tgt, 'full')] = m_full
        base_te = test[f'sp__{tgt}']
        test[f'pred_{tgt}'] = np.where(base_te.notna(), (base_te.fillna(0) + m_res.predict(test[FEATS])).clip(lower=0), m_full.predict(test[FEATS]))
    else:
        y = train[tgt].clip(lower=0)  # fum_lost etc. are counts; nothing negative to learn
        models[tgt] = lgb.train(PARAMS, lgb.Dataset(train[FEATS], y), num_boost_round=300)
        test[f'pred_{tgt}'] = models[tgt].predict(test[FEATS])
    print(f'trained {tgt}', file=sys.stderr)

pred_line = {t: test[f'pred_{t}'] for t in TARGETS}
for fmt in SCORING:
    test[f'model_{fmt}'] = score(pred_line, fmt)
    test[f'actual_{fmt}'] = score({t: test[t] for t in TARGETS}, fmt)

# Baseline 1: this season's average so far, falling back to last season's.
test['base_avg'] = test['pts_ppr__sd'].fillna(test['pts_ppr__prev'])

# Baseline 2: Sleeper's own projections for that week.
proj = []
with gzip.open('raw/projections.jsonl.gz', 'rt') as fh:
    for line in fh:
        r = json.loads(line)
        st = r['st']
        proj.append({'id': r['id'], 's': r['s'], 'w': r['w'], 'sleeper_ppr': st.get('pts_ppr'),
                     **{f'sp_{k}': st.get(k, 0) or 0 for k in SCORING['ppr']}})
proj = pd.DataFrame(proj)
test = test.merge(proj, on=['id', 's', 'w'], how='left')
test['sleeper_ppr_rescored'] = score({k: test[f'sp_{k}'] for k in SCORING['ppr']}, 'ppr')

# Compare on the same games: player played, Sleeper projected them, and they were
# someone a manager would think about (projected >= 3 points by Sleeper).
ev = test[test['sleeper_ppr'].notna() & (test['sleeper_ppr'] >= 3) & test['base_avg'].notna()].copy()

def mae(a, b): return float(np.mean(np.abs(a - b)))
def rank_corr(frame, col):
    # Start/sit is about order: within each week and position, how well does the
    # projection order players by what they actually scored?
    vals = []
    for _, g in frame.groupby(['s', 'w', 'pos']):
        if len(g) >= 8:
            vals.append(g[col].rank().corr(g['actual_ppr'].rank()))
    return float(np.nanmean(vals))

out = []
for season in sorted(ev['s'].unique()):
    for pos in ['ALL', 'QB', 'RB', 'WR', 'TE']:
        g = ev[ev['s'] == season] if pos == 'ALL' else ev[(ev['s'] == season) & (ev['pos'] == pos)]
        out.append(dict(season=int(season), pos=pos, n=len(g),
                        mae_model=mae(g['model_ppr'], g['actual_ppr']),
                        mae_sleeper=mae(g['sleeper_ppr_rescored'], g['actual_ppr']),
                        mae_avg=mae(g['base_avg'], g['actual_ppr']),
                        rank_model=rank_corr(g, 'model_ppr'),
                        rank_sleeper=rank_corr(g, 'sleeper_ppr_rescored'),
                        rank_avg=rank_corr(g, 'base_avg')))
res = pd.DataFrame(out)
pd.set_option('display.width', 200)
print(res.round(3).to_string(index=False))

# Per-stat accuracy on 2025: does it understand the NFL numbers too?
stat_rows = []
for tgt in TARGETS:
    g = ev[ev['s'] == 2025]
    stat_rows.append(dict(stat=tgt, mean_actual=g[tgt].mean(), mae_model=mae(g[f'pred_{tgt}'], g[tgt]),
                          mae_avg=mae(g[f'{tgt}__sd'].fillna(g[f'{tgt}__prev']).fillna(0), g[tgt])))
print(pd.DataFrame(stat_rows).round(3).to_string(index=False))

for k, m in models.items():
    m.save_model(f"models/{'_'.join(k) if isinstance(k, tuple) else k}.txt")
res.to_csv('backtest.csv', index=False)
rng = np.random.default_rng(7)
for season in (2025, 2026):
    g = ev[ev['s'] == season]
    d = (np.abs(g['model_ppr'] - g['actual_ppr']) - np.abs(g['sleeper_ppr_rescored'] - g['actual_ppr'])).to_numpy()
    weeks = g['w'].to_numpy(); uw = np.unique(weeks)
    boots = []
    for _ in range(2000):  # resample whole weeks: games in one week move together
        pick = rng.choice(uw, len(uw))
        boots.append(np.concatenate([d[weeks == k] for k in pick]).mean())
    lo, hi = np.percentile(boots, [2.5, 97.5])
    print(f'{season}: model minus Sleeper avg miss = {d.mean():+.3f} (95% range {lo:+.3f} to {hi:+.3f}); model closer on {np.mean(d < 0):.0%} of games')
blend = 0.5 * ev['model_ppr'] + 0.5 * ev['sleeper_ppr_rescored']
for season in (2025, 2026):
    m = ev['s'] == season
    print(season, '50/50 blend avg miss', round(mae(blend[m], ev.loc[m, 'actual_ppr']), 3))
