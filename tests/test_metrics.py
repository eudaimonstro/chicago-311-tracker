import sqlite3
from datetime import datetime

from pipeline import fetch, metrics

AS_OF = datetime(2026, 6, 30)


def make_db(rows):
    conn = sqlite3.connect(":memory:")
    conn.executescript(fetch.SCHEMA)
    conn.executemany("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
    conn.execute("INSERT INTO meta VALUES ('fetched_at', '2026-06-30T00:00:00')")
    return conn


def row(n, sr_type="Pothole in Street Complaint", created="2026-06-01T08:00:00",
        closed=None, ward=1, dup=0):
    return (f"SR{n}", sr_type, "CDOT", "Completed" if closed else "Open", "Phone",
            created, closed, ward, 1, dup)


def test_percentile_interpolates():
    assert metrics.percentile([1, 2, 3, 4], 50) == 2.5
    assert metrics.percentile([5], 90) == 5
    assert metrics.percentile([], 50) is None


def test_row_to_record_normalizes_api_strings():
    rec = fetch.row_to_record({
        "sr_number": "SR1", "sr_type": "Graffiti Removal Request",
        "created_date": "2026-06-01T00:00:00.000", "ward": "42", "duplicate": True,
    })
    assert rec[7] == 42 and rec[9] == 1 and rec[6] is None


def test_medians_hidden_below_min_count():
    conn = make_db([row(i, closed="2026-06-02T08:00:00") for i in range(5)])
    out = metrics.build(conn, AS_OF)
    assert out["overall"]["count"] == 5
    assert out["overall"]["median_days"] is None


def test_open_requests_count_against_within7():
    closed_fast = [row(i, closed="2026-06-03T08:00:00") for i in range(30)]   # 2 days
    still_open = [row(100 + i) for i in range(30)]
    out = metrics.build(make_db(closed_fast + still_open), AS_OF)
    o = out["overall"]
    assert o["median_days"] == 2.0
    assert o["closed_pct"] == 50.0
    assert o["within7_pct"] == 50.0


def test_duplicates_and_bad_wards_excluded():
    rows = [row(i, closed="2026-06-02T08:00:00") for i in range(30)]
    rows += [row(100 + i, dup=1) for i in range(10)]
    rows += [row(200 + i, ward=None) for i in range(3)]
    out = metrics.build(make_db(rows), AS_OF)
    assert out["overall"]["count"] == 33
    ward1 = next(w for w in out["wards"] if w["ward"] == 1)
    assert ward1["count"] == 30
    assert len(out["wards"]) == 50


def test_partial_week_dropped_from_trend():
    rows = [row(1, created="2026-06-01T08:00:00"), row(2, created="2026-06-29T08:00:00")]
    out = metrics.build(make_db(rows), AS_OF)
    assert out["trend"]["weeks"] == ["2026-06-01"]


def test_partial_first_week_dropped_when_window_starts_midweek():
    rows = [row(1, created="2026-06-03T08:00:00"), row(2, created="2026-06-09T08:00:00")]
    conn = make_db(rows)
    conn.execute("INSERT INTO meta VALUES ('window_start', '2026-06-03T00:00:00')")
    out = metrics.build(conn, AS_OF)
    assert out["trend"]["weeks"] == ["2026-06-08"]


def test_auto_closed_types_set_aside():
    rows = [row(i, closed="2026-06-03T08:00:00") for i in range(30)]
    rows += [row(100 + i, sr_type="Aircraft Noise Complaint", closed="2026-06-01T08:00:05")
             for i in range(40)]
    out = metrics.build(make_db(rows), AS_OF)
    assert out["auto_closed_types"] == [{"type": "Aircraft Noise Complaint", "count": 40}]
    assert out["overall"]["count"] == 30
    assert out["overall"]["median_days"] == 2.0
    assert all(t["type"] != "Aircraft Noise Complaint" for t in out["types"])


def test_slim_geojson_rounds_and_dedupes():
    gj = {"features": [{"properties": {"ward": "7", "globalid": "x"}, "geometry": {
        "type": "MultiPolygon",
        "coordinates": [[[[-87.600001, 41.7], [-87.600002, 41.7], [-87.5, 41.8], [-87.600001, 41.7]]]]}}]}
    out = fetch.slim_geojson(gj)
    f = out["features"][0]
    assert f["properties"] == {"ward": "7"}
    assert f["geometry"]["coordinates"] == [[[[-87.6, 41.7], [-87.5, 41.8], [-87.6, 41.7]]]]


def test_weekly_within7_series():
    fast = [row(i, created="2026-06-02T08:00:00", closed="2026-06-04T08:00:00") for i in range(30)]
    slow = [row(100 + i, created="2026-06-02T08:00:00", closed="2026-06-20T08:00:00") for i in range(10)]
    recent = [row(200 + i, created="2026-06-23T08:00:00", closed="2026-06-24T08:00:00") for i in range(30)]
    out = metrics.build(make_db(fast + slow + recent), AS_OF)
    tr = out["trend"]
    assert tr["weeks"] == ["2026-06-01", "2026-06-22"]
    assert tr["within7"]["__all__"] == [75.0, None]   # last week too recent to judge
