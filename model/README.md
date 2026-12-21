# Huddle projection model

Predicts each player's NFL stat line for a week (pass/rush/receiving volume,
yards, touchdowns, first downs, fumbles). Fantasy points come from running
that line through a league's own scoring -- the same `scoreStatLine` the app
already uses -- so one model serves PPR, half, standard, TE premium,
first-down leagues and anything else built from these stats.

## Run it

    python -m venv venv && ./venv/bin/pip install -r requirements.txt
    python fetch.py                 # Sleeper weekly stats + projections, 2018-now -> raw/
    ./venv/bin/python features.py   # one row per player-game, features from earlier games only
    ./venv/bin/python train.py full --residual   # weekly model: train 2019-2024, backtest 2025-2026
    ./venv/bin/python ros.py                     # rest-of-season model: same split
    ./venv/bin/python predict_ros.py 2026 16 17  # live rest-of-season values -> ros_live.json

`train.py base|vacated|sleeper|full` trains with different feature sets so
each addition can be measured on its own; `--residual` starts from Sleeper's
projected stat and learns the correction (the version in use).

## What it looks at

- **Usage**: snap share, targets, target share, air-yard share, carries, carry
  share, red-zone looks -- last 3 games, season to date, and last season.
- **Efficiency**: yards per target/carry, catch rate (through the per-stat histories).
- **Team context**: plays per game, pass rate, team touchdowns and fantasy output.
- **Opponent**: fantasy points and yards the defense has allowed to the position,
  relative to league average.
- **Vacated usage**: targets, carries and air yards left behind by teammates
  who played earlier but are out this week; whether the team's main QB is out.
- **Sleeper's own projection** for the week, as one input among many.

Every feature is computed from games before the one being predicted.

## Weekly model backtest (PPR, players Sleeper projected for 3+ points)

The weekly model starts from Sleeper's projected stat line and learns the
correction from the features above (`--residual`).

| Season (never trained on) | Avg miss: Huddle | Avg miss: Sleeper | Avg miss: season avg | Huddle closer on |
|---|---|---|---|---|
| 2025 | **5.05** | 5.14 | 5.46 | 55% of games |
| 2026 (wks 1-15) | **5.08** | 5.17 | 5.66 | 56% of games |

Beats Sleeper at RB, WR and TE in both seasons. QB beats Sleeper's average
miss in 2026 and is within 0.04 in 2025; QB ranking is still slightly behind.
Both seasons' edges hold when whole weeks are resampled.

## Rest-of-season model (trade values)

Predicts each player's average stat line per remaining fantasy week (through
week 17), counting missed weeks as zero, so availability is part of the value.
Snapshots are taken at every week from 3 to 13. Adds availability so far,
weeks since last played, and remaining strength of schedule for the position.
The final line is 55% model / 45% Sleeper's this-week line; the weight was
chosen on 2024 (training on 2019-2023) before looking at the test seasons.

| Test season | Ranking: Huddle | Ranking: Sleeper | Ranking: PPG | Avg miss/wk: Huddle | Sleeper | PPG |
|---|---|---|---|---|---|---|
| 2025 | **0.569** | 0.554 | 0.494 | **3.47** | 4.23 | 4.34 |
| 2026 | **0.563** | 0.547 | 0.520 | **3.30** | 3.96 | 4.38 |

In a 1-for-1 swap of two random players at the same week, Huddle picks the
one who actually scores more the rest of the way **74.5%** of the time,
versus 73.7% for Sleeper's projection and 70.9% for points per game.

`predict_ros.py` trains on every complete season and writes the live values.
