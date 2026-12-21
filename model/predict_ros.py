"""Live rest-of-season values: train on every complete season, predict now.

    ./venv/bin/python predict_ros.py 2026 16 17   # season, first remaining week, last fantasy week

Writes ros_live.json: per player, the expected stat line per remaining week
(blended with Sleeper's this-week line), ready to be scored with any league's
rules.
"""
import json, sys
import numpy as np, pandas as pd, lightgbm as lgb
from features import TARGETS, load
from ros import prepare, load_projections, snapshot, feature_list, blend, ppr

season, cut, end = (int(a) for a in sys.argv[1:4])
games, team, allowed = prepare(load('stats'))
proj = load_projections()
last_week = games.groupby('s')['w'].max().to_dict()

train_rows = []
for s in range(2019, season):
    e = min(17, last_week[s])
    for c in range(3, 14):
        if e - c + 1 >= 4: train_rows.append(snapshot(games, team, allowed, proj, s, c, e))
train = pd.concat(train_rows, ignore_index=True)
FEATS = feature_list(train)
PARAMS = dict(objective='poisson', learning_rate=0.03, num_leaves=15, min_data_in_leaf=100,
              feature_fraction=0.8, bagging_fraction=0.8, bagging_freq=1, lambda_l2=2.0, verbose=-1)

schedule = proj[(proj['s'] == season) & (proj['w'] >= cut) & (proj['w'] <= end)][['team', 'w', 'opp']].dropna().drop_duplicates()
live = snapshot(games, team, allowed, proj, season, cut, end, schedule=schedule, with_targets=False)
live = live[live['pos'].isin(['QB', 'RB', 'WR', 'TE'])].copy()

model_stats = {}
for t in TARGETS:
    m = lgb.train(PARAMS, lgb.Dataset(train[FEATS], train[f'y_{t}'].clip(lower=0)), num_boost_round=400)
    m.save_model(f'models/prod_ros_{t}.txt')
    model_stats[t] = m.predict(live[FEATS].reindex(columns=FEATS))
final = blend(model_stats, live)
for t in TARGETS: live[f'ros_{t}'] = final[t]
live['ros_ppr'] = ppr({k: live[f'ros_{k}'] for k in ['pass_yd', 'pass_td', 'pass_int', 'rush_yd', 'rush_td', 'rec', 'rec_yd', 'rec_td', 'fum_lost']})

out = {'season': season, 'from_week': cut, 'to_week': end, 'players': [
    {'id': r['id'], 'name': r['name'], 'pos': r['pos'], 'team': r['team'],
     'per_week': {t: round(float(r[f'ros_{t}']), 3) for t in TARGETS}}
    for _, r in live.iterrows()]}
json.dump(out, open('ros_live.json', 'w'))
pd.set_option('display.width', 200)
for pos in ['QB', 'RB', 'WR', 'TE']:
    top = live[live['pos'] == pos].sort_values('ros_ppr', ascending=False).head(8)
    print(pos, ' | '.join(f"{r['name']} ({r['team']}) {r['ros_ppr']:.1f}" for _, r in top.iterrows()))
print(len(out['players']), 'players written')
