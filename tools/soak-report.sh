#!/usr/bin/env bash
# Read a tools/soak.sh CSV and answer the two P4 questions: did it stay under
# 110 MB, and is it still climbing? Exit 0 only if both answers are good.
#
#   bash tools/soak-report.sh                       # /tmp/dotflowy-soak/soak.csv
#   bash tools/soak-report.sh path/to/soak.csv
set -uo pipefail
CSV=${1:-/tmp/dotflowy-soak/soak.csv}
[ -f "$CSV" ] || { echo "no csv at $CSV"; exit 2; }

awk -F, -v csv="$CSV" '
  NR == 1 { next }
  {
    rss = $2 + 0
    if (rss <= 0) next
    # epoch from the ISO timestamp ("2026-12-02T09:00:00Z") is not portable in
    # POSIX awk; use the sample index as the time axis instead and report the
    # first/last stamps verbatim.
    n += 1
    mb = rss / 1024
    sum += mb
    if (n == 1) { first_mb = mb; first_ts = $1 }
    last_mb = mb; last_ts = $1
    if (mb > max) { max = mb; max_ts = $1 }
    if (min == "" || mb < min) { min = mb; min_ts = $1 }
    if ($3 != "200") bad += 1
    # least squares against sample index
    sx += n; sy += mb; sxx += n * n; sxy += n * mb
  }
  END {
    if (n == 0) { print "no samples"; exit 2 }
    printf "samples   %d\n", n
    printf "window    %s .. %s\n", first_ts, last_ts
    printf "rss mb    min %.1f (%s)\n", min, min_ts
    printf "          mean %.1f\n", sum / n
    printf "          max  %.1f (%s)\n", max, max_ts
    printf "          last %.1f (%s)\n", last_mb, last_ts
    slope = (n > 1) ? (n * sxy - sx * sy) / (n * sxx - sx * sx) : 0
    printf "slope     %+.2f MB per 1000 samples\n", slope * 1000
    printf "delta     %+.2f MB first -> last\n", last_mb - first_mb
    printf "non-200   %d\n", bad + 0
    failed = 0
    if (max > 110) { print "FAIL max rss above the 110 MB budget"; failed = 1 }
    if (slope * 100 > 5) { print "FAIL rss still climbing (>0.5 MB per 100 samples)"; failed = 1 }
    if (bad + 0 > 0) { print "FAIL some samples were not HTTP 200"; failed = 1 }
    if (!failed) print "SOAK: PASS (under budget, no upward drift, all samples 200)"
    exit failed
  }
' "$CSV"
