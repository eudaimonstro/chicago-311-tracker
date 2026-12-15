"""Download Chicago 311 service requests into a local SQLite database.

Source: City of Chicago Data Portal, "311 Service Requests" (dataset v6vf-nfxy),
served through the Socrata SODA API. No API key is required for this volume,
but an app token can be supplied via SOCRATA_APP_TOKEN to raise rate limits.
"""

from __future__ import annotations

import json
import os
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

DATASET_URL = "https://data.cityofchicago.org/resource/v6vf-nfxy.json"
WARDS_URL = "https://data.cityofchicago.org/resource/p293-wvbd.geojson"
PAGE_SIZE = 20_000

# Request types that are not service work (information calls) and would swamp
# every count without telling us anything about how fast the city responds.
EXCLUDED_TYPES = ("311 INFORMATION ONLY CALL",)

COLUMNS = (
    "sr_number",
    "sr_type",
    "owner_department",
    "status",
    "origin",
    "created_date",
    "closed_date",
    "ward",
    "community_area",
    "duplicate",
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
    sr_number        TEXT PRIMARY KEY,
    sr_type          TEXT NOT NULL,
    owner_department TEXT,
    status           TEXT,
    origin           TEXT,
    created_date     TEXT NOT NULL,
    closed_date      TEXT,
    ward             INTEGER,
    community_area   INTEGER,
    duplicate        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_requests_type ON requests (sr_type);
CREATE INDEX IF NOT EXISTS idx_requests_ward ON requests (ward);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""


def _get(url: str, params: dict[str, str] | None = None, retries: int = 4) -> bytes:
    if params:
        url = f"{url}?{urllib.parse.urlencode(params)}"
    headers = {"Accept": "application/json", "User-Agent": "chicago-311-tracker"}
    token = os.environ.get("SOCRATA_APP_TOKEN")
    if token:
        headers["X-App-Token"] = token
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=300) as resp:
                return resp.read()
        except Exception as exc:  # network hiccups and 5xx from the portal
            if attempt == retries - 1:
                raise
            wait = 2 ** attempt * 5
            print(f"  request failed ({exc}); retrying in {wait}s", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError("unreachable")


def _to_int(value: str | None) -> int | None:
    if value in (None, ""):
        return None
    try:
        return int(float(value))
    except ValueError:
        return None


def row_to_record(row: dict) -> tuple:
    """Normalize one API row into a tuple matching the requests table."""
    dup = row.get("duplicate")
    is_dup = 1 if dup is True or str(dup).lower() == "true" else 0
    return (
        row["sr_number"],
        row["sr_type"],
        row.get("owner_department"),
        row.get("status"),
        row.get("origin"),
        row["created_date"],
        row.get("closed_date"),
        _to_int(row.get("ward")),
        _to_int(row.get("community_area")),
        is_dup,
    )


def connect(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.executescript(SCHEMA)
    return conn


def _fetch_range(conn: sqlite3.Connection, start: datetime, end: datetime) -> int:
    """Fetch requests created in [start, end). Paging inside a small date range
    keeps every query cheap; deep $offset paging over the whole window times
    out on the portal."""
    excluded = ", ".join(f"'{t}'" for t in EXCLUDED_TYPES)
    fmt = "%Y-%m-%dT%H:%M:%S"
    where = (
        f"created_date >= '{start.strftime(fmt)}' AND created_date < '{end.strftime(fmt)}' "
        f"AND sr_type NOT IN ({excluded})"
    )
    total = 0
    offset = 0
    while True:
        params = {
            "$select": ", ".join(COLUMNS),
            "$where": where,
            "$order": "created_date, sr_number",
            "$limit": str(PAGE_SIZE),
            "$offset": str(offset),
        }
        rows = json.loads(_get(DATASET_URL, params))
        records = [row_to_record(r) for r in rows if r.get("sr_number") and r.get("created_date")]
        conn.executemany(
            "INSERT OR REPLACE INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)", records
        )
        conn.commit()
        total += len(records)
        if len(rows) < PAGE_SIZE:
            return total
        offset += PAGE_SIZE


def fetch_requests(conn: sqlite3.Connection, days: int, chunk_days: int = 7) -> int:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    since = (now - timedelta(days=days)).replace(hour=0, minute=0, second=0, microsecond=0)
    total = 0
    start = since
    while start < now:
        end = min(start + timedelta(days=chunk_days), now + timedelta(days=1))
        n = _fetch_range(conn, start, end)
        total += n
        print(f"  {start:%Y-%m-%d} to {end:%Y-%m-%d}: {n:,} rows (total {total:,})")
        start = end
    conn.execute(
        "INSERT OR REPLACE INTO meta VALUES ('fetched_at', ?)",
        (datetime.now(timezone.utc).isoformat(timespec="seconds"),),
    )
    conn.execute(
        "INSERT OR REPLACE INTO meta VALUES ('window_start', ?)",
        (since.strftime("%Y-%m-%dT%H:%M:%S"),),
    )
    conn.commit()
    return total


def fetch_wards(out_path: str) -> None:
    """Save ward boundaries (2023 ward map) as GeoJSON for the site's map."""
    data = json.loads(_get(WARDS_URL, {"$limit": "100"}))
    data = slim_geojson(data)
    with open(out_path, "w") as fh:
        json.dump(data, fh, separators=(",", ":"))


def slim_geojson(data: dict, places: int = 4) -> dict:
    """Keep only the ward number and round coordinates (4 places is about 10 m),
    which cuts the file the browser downloads from ~3.5 MB to a fraction."""

    def rnd(c):
        return [round(c[0], places), round(c[1], places)] if isinstance(c[0], (int, float)) else [rnd(x) for x in c]

    def dedupe(ring):
        out = [ring[0]]
        for pt in ring[1:]:
            if pt != out[-1]:
                out.append(pt)
        return out

    def clean(coords, depth):
        # depth 1 = ring (list of points)
        return dedupe(coords) if depth == 1 else [clean(c, depth - 1) for c in coords]

    feats = []
    for f in data.get("features", []):
        g = f["geometry"]
        depth = 2 if g["type"] == "Polygon" else 3
        feats.append({
            "type": "Feature",
            "properties": {"ward": f["properties"].get("ward") or f["properties"].get("ward_id")},
            "geometry": {"type": g["type"], "coordinates": clean(rnd(g["coordinates"]), depth)},
        })
    return {"type": "FeatureCollection", "features": feats}
