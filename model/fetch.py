import json, gzip, sys, time, urllib.request, concurrent.futures as cf
POS = {'QB','RB','WR','TE'}
def get(kind, season, week):
    url = f"https://api.sleeper.com/{kind}/nfl/{season}/{week}?season_type=regular"
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (compatible; data-research)', 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as e:
            err = e
            time.sleep(2 ** attempt)
    print('FAILED', url, repr(err)[:120], file=sys.stderr); return None
def slim(rows, season, week):
    out = []
    for x in rows or []:
        p = x.get('player') or {}
        pos = p.get('position')
        if pos not in POS: continue
        st = {k: v for k, v in (x.get('stats') or {}).items() if isinstance(v, (int, float)) and not k.startswith('pos_rank') and not k.endswith('_rank')}
        if not st: continue
        out.append({'s': int(season), 'w': int(week), 'id': x['player_id'], 'pos': pos, 'team': x.get('team'), 'opp': x.get('opponent'),
                    'name': f"{p.get('first_name','')} {p.get('last_name','')}".strip(), 'yexp': p.get('years_exp'), 'st': st})
    return out
jobs = [(k, s, w) for s in range(2018, 2027) for w in range(1, 19) for k in ('stats', 'projections') if not (s < 2021 and w > 17)]
res = {'stats': [], 'projections': []}
with cf.ThreadPoolExecutor(4) as ex:
    futs = {ex.submit(get, *j): j for j in jobs}
    for f in cf.as_completed(futs):
        k, s, w = futs[f]
        res[k].extend(slim(f.result(), s, w))
for k, rows in res.items():
    with gzip.open(f'raw/{k}.jsonl.gz', 'wt') as fh:
        for r in rows: fh.write(json.dumps(r) + '\n')
    print(k, len(rows))
