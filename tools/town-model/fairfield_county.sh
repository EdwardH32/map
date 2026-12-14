#!/bin/bash
# Model all 23 towns of Fairfield County, CT, two at a time (each run peaks around 5 GB of RAM).
# No buffer ring: every building belongs to exactly one town, so neighbouring models never overlap.
# Usage: ./fairfield_county.sh [work dir] [out dir]      (finished towns are skipped on re-runs)
set -u
cd "$(dirname "$0")"
WORK=${1:-.town-work}; OUT=${2:-../../public/models}
LIDAR=CT_Statewide_B1_2016,CT_Statewide_B3_2016,CT_Statewide_B5_2016,CT_Statewide_B7_2016
mkdir -p "$WORK" "$OUT"
printf '%s\n' Stamford Greenwich Newtown Danbury Norwalk Bridgeport Shelton Ridgefield Fairfield Stratford Trumbull \
  Monroe Redding Westport "New Canaan" Wilton Easton Weston Darien Brookfield "New Fairfield" Bethel Sherman |
  WORK="$WORK" OUT="$OUT" LIDAR="$LIDAR" xargs -P 2 -I{} bash -c '
    slug=$(echo "{}-us-ct" | tr "A-Z " "a-z-")
    [ -f "$OUT/$slug.json" ] && exit 0
    python model_town.py --town "{}" --region US-CT --lidar "$LIDAR" --buffer-km 0 --work "$WORK" --out "$OUT" \
      > "$WORK/log-$slug.txt" 2>&1 && echo "done {}" || echo "FAILED {} (see $WORK/log-$slug.txt)"'
# Parallel runs can race on index.json: rebuild it from the per-town records.
python - "$OUT" <<'PY'
import glob, json, sys
out = sys.argv[1]
towns = []
for p in sorted(glob.glob(f'{out}/*.json')):
    if p.endswith(('index.json', '.addr.json')): continue
    t = json.load(open(p)); t.pop('sources', None); towns.append(t)
json.dump({'towns': towns}, open(f'{out}/index.json', 'w'))
print(len(towns), 'towns in index.json')
PY
