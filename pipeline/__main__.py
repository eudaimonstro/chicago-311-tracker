"""Run the full pipeline: fetch -> SQLite -> JSON for the static site.

    python -m pipeline                 # fetch last 180 days and build
    python -m pipeline --days 30       # smaller window for a quick test
    python -m pipeline --skip-fetch    # rebuild JSON from an existing database
"""

from __future__ import annotations

import argparse
import json
import os

from . import fetch, metrics


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days", type=int, default=180, help="rolling window in days (default 180)")
    ap.add_argument("--db", default="data/311.sqlite", help="SQLite database path")
    ap.add_argument("--out", default="site/data", help="directory for the site's JSON")
    ap.add_argument("--skip-fetch", action="store_true", help="reuse the existing database")
    args = ap.parse_args()

    os.makedirs(os.path.dirname(args.db) or ".", exist_ok=True)
    os.makedirs(args.out, exist_ok=True)
    conn = fetch.connect(args.db)

    if not args.skip_fetch:
        print(f"Fetching 311 requests from the last {args.days} days...")
        n = fetch.fetch_requests(conn, args.days)
        print(f"Stored {n:,} requests.")
        wards_path = os.path.join(args.out, "wards.geojson")
        print("Fetching ward boundaries...")
        fetch.fetch_wards(wards_path)
        with open(wards_path) as fh:
            feats = json.load(fh).get("features", [])
        keys = sorted(feats[0]["properties"]) if feats else []
        print(f"  {len(feats)} ward shapes; properties: {keys}")

    print("Computing metrics...")
    result = metrics.build(conn)
    with open(os.path.join(args.out, "metrics.json"), "w") as fh:
        json.dump(result, fh, separators=(",", ":"))
    print("\nMost common request types:")
    print(f"  {'type':45} {'count':>8} {'closed%':>8} {'median':>7} {'p90':>7} {'in7d%':>6}")
    for t in result["types"][:30]:
        print(
            f"  {t['type'][:45]:45} {t['count']:>8,} {t['closed_pct'] or 0:>8} "
            f"{t['median_days'] if t['median_days'] is not None else '-':>7} "
            f"{t['p90_days'] if t['p90_days'] is not None else '-':>7} "
            f"{t['within7_pct'] if t['within7_pct'] is not None else '-':>6}"
        )
    if result["auto_closed_types"]:
        print("\nSet aside as closed automatically on intake:")
        for a in result["auto_closed_types"]:
            print(f"  {a['type']} ({a['count']:,})")
    o = result["overall"]
    print(
        f"Done: {o['count']:,} requests, median {o['median_days']} days to close, "
        f"{o['within7_pct']}% closed within a week."
    )


if __name__ == "__main__":
    main()
