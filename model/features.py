"""Builds one row per player-game with features drawn ONLY from earlier games.

NFL numbers  -> usage (snap share, targets, target share, air-yard share,
                carries, carry share), efficiency (yards per target/carry,
                catch rate), team context (plays, pass rate, team scoring),
                opponent defense (what it allowed to this position).
Fantasy side -> the targets are raw Sleeper stat keys, so any league's
                scoring can be applied afterwards.
"""
import gzip, json
import numpy as np
import pandas as pd

TARGETS = ['pass_att', 'pass_cmp', 'pass_yd', 'pass_td', 'pass_int',
           'rush_att', 'rush_yd', 'rush_td',
           'rec_tgt', 'rec', 'rec_yd', 'rec_td', 'fum_lost',
           'rush_fd', 'rec_fd', 'pass_fd']
USAGE = ['off_snp', 'tm_off_snp', 'rec_air_yd', 'rec_rz_tgt', 'rush_rz_att', 'pass_rz_att', 'pass_air_yd', 'pass_sack']

def load(kind):
    rows = []
    with gzip.open(f'raw/{kind}.jsonl.gz', 'rt') as fh:
        for line in fh:
            r = json.loads(line)
            st = r.pop('st')
            rows.append({**r, **st})
    return pd.DataFrame(rows)

def add_vacated(df):
    """Usage left behind by teammates who played earlier this season but not this week.

    At prediction time this is the injury report: a player ruled out is known
    before kickoff. Built only from who appears in the box score, so it can't
    see in-game injuries -- those still show up as a full week played.
    """
    share_cols = {'tgt_sh__sd': 'vac__tgt', 'car_sh__sd': 'vac__car', 'air_sh__sd': 'vac__air'}
    out = []
    for (s, team), g in df.groupby(['s', 'team'], sort=False):
        g = g.sort_values('w')
        last = {}  # player -> latest season-to-date shares
        for w, wk in g.groupby('w', sort=True):
            present = set(wk['id'])
            vac = {v: sum(sh[k] for pid, sh in last.items() if pid not in present and pd.notna(sh[k]))
                   for k, v in share_cols.items()}
            qb_gone = sum(1 for pid, sh in last.items() if pid not in present and sh['is_qb1'])
            for idx in wk.index:
                out.append((idx, vac['vac__tgt'], vac['vac__car'], vac['vac__air'], qb_gone))
            for _, r in wk.iterrows():
                last[r['id']] = {k: r[k] for k in share_cols}
                last[r['id']]['is_qb1'] = False
            # The team's main passer so far: most pass attempts per game.
            qbs = {pid: sh for pid, sh in last.items()}
            cand = wk[wk['pos'] == 'QB']
            if len(cand):
                top = cand.sort_values('pass_att', ascending=False).iloc[0]['id']
                for pid in last: last[pid]['is_qb1'] = (pid == top)
    v = pd.DataFrame(out, columns=['idx', 'vac__tgt', 'vac__car', 'vac__air', 'vac__qb1']).set_index('idx')
    return df.join(v)

PROJ_KEYS = TARGETS + ['pts_ppr']

def add_sleeper_projection(df):
    """Sleeper's own pre-game projection for the same week, as inputs."""
    rows = []
    with gzip.open('raw/projections.jsonl.gz', 'rt') as fh:
        for line in fh:
            r = json.loads(line)
            st = r['st']
            rows.append({'id': r['id'], 's': r['s'], 'w': r['w'], **{f'sp__{k}': st.get(k) for k in PROJ_KEYS}})
    proj = pd.DataFrame(rows).drop_duplicates(['id', 's', 'w'])
    return df.merge(proj, on=['id', 's', 'w'], how='left')

def build():
    df = load('stats')
    for c in TARGETS + USAGE + ['pts_ppr', 'pts_half_ppr', 'pts_std', 'gp', 'gms_active']:
        if c not in df.columns: df[c] = 0.0
        df[c] = pd.to_numeric(df[c], errors='coerce').fillna(0.0)
    # A game played: on the field for at least one offensive snap, or any production.
    df['played'] = ((df['off_snp'] > 0) | (df[TARGETS].abs().sum(axis=1) > 0)).astype(int)
    df = df[(df['played'] == 1) & df['team'].notna()].copy()
    df['t'] = df['s'] * 100 + df['w']

    # ---- team-week totals (built from the players themselves) ----
    team = df.groupby(['s', 'w', 'team']).agg(
        tm_pass_att=('pass_att', 'sum'), tm_rush_att=('rush_att', 'sum'), tm_tgt=('rec_tgt', 'sum'),
        tm_air=('rec_air_yd', 'sum'), tm_snp=('tm_off_snp', 'max'),
        tm_td=('pass_td', 'sum'), tm_rush_td=('rush_td', 'sum'),
        tm_pts_ppr=('pts_ppr', 'sum')).reset_index()
    team['tm_plays'] = team['tm_pass_att'] + team['tm_rush_att']
    team['tm_pass_rate'] = team['tm_pass_att'] / team['tm_plays'].replace(0, np.nan)
    team['tm_tds'] = team['tm_td'] + team['tm_rush_td']
    df = df.merge(team, on=['s', 'w', 'team'], how='left')

    df['snap_sh'] = df['off_snp'] / df['tm_off_snp'].replace(0, np.nan)
    df['tgt_sh'] = df['rec_tgt'] / df['tm_tgt'].replace(0, np.nan)
    df['air_sh'] = df['rec_air_yd'] / df['tm_air'].replace(0, np.nan)
    df['car_sh'] = df['rush_att'] / df['tm_rush_att'].replace(0, np.nan)

    # ---- opponent defense: fantasy points it allowed to this position, per game ----
    allowed = df.groupby(['s', 'w', 'opp', 'pos']).agg(
        allow_ppr=('pts_ppr', 'sum'), allow_yd=('rec_yd', 'sum'), allow_ryd=('rush_yd', 'sum'),
        allow_pyd=('pass_yd', 'sum')).reset_index().sort_values(['s', 'opp', 'pos', 'w'])
    g = allowed.groupby(['s', 'opp', 'pos'])
    for c in ['allow_ppr', 'allow_yd', 'allow_ryd', 'allow_pyd']:
        allowed[f'def__{c}'] = g[c].transform(lambda x: x.shift(1).expanding().mean())
    allowed['def__games'] = g.cumcount()
    df = df.merge(allowed[['s', 'w', 'opp', 'pos', 'def__allow_ppr', 'def__allow_yd', 'def__allow_ryd', 'def__allow_pyd', 'def__games']],
                  on=['s', 'w', 'opp', 'pos'], how='left')
    # League average per position-season-week to standardise the opponent.
    for c in ['def__allow_ppr', 'def__allow_yd', 'def__allow_ryd', 'def__allow_pyd']:
        avg = df.groupby(['s', 'w', 'pos'])[c].transform('mean')
        df[c + '__rel'] = df[c] / avg.replace(0, np.nan)

    # ---- the player's own history, strictly before this game ----
    df = df.sort_values(['id', 't']).reset_index(drop=True)
    df['pass_ypa'] = df['pass_yd'] / df['pass_att'].replace(0, np.nan)
    df['pass_att_sh'] = df['pass_att'] / df['tm_pass_att'].replace(0, np.nan)
    roll_cols = TARGETS + ['snap_sh', 'tgt_sh', 'air_sh', 'car_sh', 'rec_air_yd', 'rec_rz_tgt', 'rush_rz_att', 'pts_ppr',
                           'pass_air_yd', 'pass_sack', 'pass_rz_att', 'pass_ypa', 'pass_att_sh']
    gp = df.groupby(['id', 's'])
    feats = {}
    for c in roll_cols:
        shifted = gp[c].shift(1)
        feats[f'{c}__l3'] = shifted.groupby([df['id'], df['s']]).transform(lambda x: x.rolling(3, min_periods=1).mean())
        feats[f'{c}__sd'] = shifted.groupby([df['id'], df['s']]).transform(lambda x: x.expanding().mean())
    feats['games__sd'] = gp.cumcount()
    df = pd.concat([df, pd.DataFrame(feats)], axis=1)

    # Team context so far this season (what the offence looks like going in).
    tm_sorted = team.sort_values(['team', 's', 'w'])
    tg = tm_sorted.groupby(['team', 's'])
    for c in ['tm_plays', 'tm_pass_rate', 'tm_tds', 'tm_pts_ppr']:
        tm_sorted[f'{c}__sd'] = tg[c].transform(lambda x: x.shift(1).expanding().mean())
    df = df.merge(tm_sorted[['s', 'w', 'team', 'tm_plays__sd', 'tm_pass_rate__sd', 'tm_tds__sd', 'tm_pts_ppr__sd']],
                  on=['s', 'w', 'team'], how='left')
    # The other side of the game: a strong, fast opposing offense means a
    # shootout and more passing; a weak one means a lead and more running.
    opp_ctx = tm_sorted[['s', 'w', 'team', 'tm_plays__sd', 'tm_pass_rate__sd', 'tm_tds__sd', 'tm_pts_ppr__sd']].rename(
        columns={'team': 'opp', 'tm_plays__sd': 'opp__plays', 'tm_pass_rate__sd': 'opp__pass_rate',
                 'tm_tds__sd': 'opp__tds', 'tm_pts_ppr__sd': 'opp__pts_ppr'})
    df = df.merge(opp_ctx, on=['s', 'w', 'opp'], how='left')
    df['game__pts_ppr'] = df['tm_pts_ppr__sd'] + df['opp__pts_ppr']
    # What this defense gives up overall, all positions together.
    tot_allow = allowed.groupby(['s', 'w', 'opp'])['allow_ppr'].sum().reset_index().sort_values(['opp', 's', 'w'])
    tot_allow['def__allow_all'] = tot_allow.groupby(['opp', 's'])['allow_ppr'].transform(lambda x: x.shift(1).expanding().mean())
    df = df.merge(tot_allow[['s', 'w', 'opp', 'def__allow_all']], on=['s', 'w', 'opp'], how='left')

    # Last season, per game (carries a player into weeks 1-3).
    prev = df.groupby(['id', 's'])[TARGETS + ['snap_sh', 'tgt_sh', 'car_sh', 'pts_ppr']].mean().reset_index()
    prev['s'] = prev['s'] + 1
    prev = prev.rename(columns={c: f'{c}__prev' for c in prev.columns if c not in ('id', 's')})
    prev_games = df.groupby(['id', 's']).size().rename('games__prev').reset_index()
    prev_games['s'] += 1
    df = df.merge(prev, on=['id', 's'], how='left').merge(prev_games, on=['id', 's'], how='left')
    df['games__prev'] = df['games__prev'].fillna(0)

    df = add_vacated(df)
    df = add_sleeper_projection(df)

    df['yexp'] = pd.to_numeric(df['yexp'], errors='coerce')
    for p in ['QB', 'RB', 'WR', 'TE']:
        df[f'is_{p}'] = (df['pos'] == p).astype(int)
    return df

FEATURES_EXCLUDE = set(['s', 'w', 't', 'id', 'pos', 'team', 'opp', 'name', 'played', 'gp', 'gms_active'])

def feature_columns(df):
    # Only columns this file generated (double underscore -- no raw Sleeper stat
    # key has one) plus a few safe descriptors. Never a raw stat from the game
    # being predicted: those are the answer.
    return [c for c in df.columns if '__' in c] + ['yexp', 'w', 'is_QB', 'is_RB', 'is_WR', 'is_TE']

if __name__ == '__main__':
    df = build()
    df.to_pickle('features.pkl')
    print(df.shape, len(feature_columns(df)), 'features')
