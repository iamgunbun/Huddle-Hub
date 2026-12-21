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
    ./venv/bin/python train.py full # train on 2019-2024, backtest on 2025 and 2026

`train.py base|vacated|sleeper|full` trains with different feature sets so
each addition can be measured on its own.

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

## Backtest (PPR, players Sleeper projected for 3+ points)

| Season (never trained on) | Avg miss: model | Avg miss: Sleeper | Avg miss: season avg | Rank corr: model | Rank corr: Sleeper |
|---|---|---|---|---|---|
| 2025 | **5.09** | 5.14 | 5.46 | 0.479 | 0.484 |
| 2026 (wks 1-15) | **5.14** | 5.17 | 5.66 | 0.472 | 0.475 |

The edge over Sleeper is small but holds up when whole weeks are resampled
(95% ranges entirely below zero in both seasons). WR and TE beat Sleeper;
RB ties; QB still trails.
