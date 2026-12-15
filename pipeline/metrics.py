"""Turn raw 311 rows in SQLite into the small JSON files the site reads.

Response time = closed_date - created_date, in days. Two measures are used
because each has a blind spot:

* median_days / p90_days: over requests that have closed. Fast to read, but a
  type whose requests are mostly still open looks better than it is.
* within7_pct: of requests at least 7 days old, the share closed within 7 days.
  Open requests count against it, so a backlog can't hide.
"""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from datetime import datetime, timedelta

MIN_COUNT = 25  # hide medians computed from too few requests to mean much
TOP_TYPES = 15


def _parse(ts: str | None) -> datetime | None:
    if not ts:
        return None
    return datetime.fromisoformat(ts.replace("Z", "")[:19])


def percentile(values: list[float], pct: float) -> float | None:
    """Linear-interpolated percentile; pct in [0, 100]."""
    if not values:
        return None
    s = sorted(values)
    k = (len(s) - 1) * pct / 100
    lo = int(k)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


class Bucket:
    __slots__ = ("count", "closed_days", "eligible7", "within7")

    def __init__(self) -> None:
        self.count = 0
        self.closed_days: list[float] = []
        self.eligible7 = 0
        self.within7 = 0

    def add(self, created: datetime, closed: datetime | None, as_of: datetime) -> None:
        self.count += 1
        days = None
        if closed is not None and closed >= created:
            days = (closed - created).total_seconds() / 86400
            self.closed_days.append(days)
        if as_of - created >= timedelta(days=7):
            self.eligible7 += 1
            if days is not None and days <= 7:
                self.within7 += 1

    def summary(self) -> dict:
        enough = len(self.closed_days) >= MIN_COUNT
        med = percentile(self.closed_days, 50) if enough else None
        p90 = percentile(self.closed_days, 90) if enough else None
        return {
            "count": self.count,
            "closed_pct": _pct(len(self.closed_days), self.count),
            "median_days": _round(med),
            "p90_days": _round(p90),
            "within7_pct": _pct(self.within7, self.eligible7) if self.eligible7 >= MIN_COUNT else None,
        }


def _pct(n: int, d: int) -> float | None:
    return round(100 * n / d, 1) if d else None


def _round(v: float | None) -> float | None:
    return None if v is None else round(v, 1)


def build(conn: sqlite3.Connection, as_of: datetime | None = None) -> dict:
    meta = dict(conn.execute("SELECT key, value FROM meta").fetchall())
    if as_of is None:
        as_of = _parse(meta.get("fetched_at")) or datetime.utcnow()

    overall = Bucket()
    by_type: dict[str, Bucket] = defaultdict(Bucket)
    dept_of: dict[str, str] = {}
    by_ward: dict[int, Bucket] = defaultdict(Bucket)
    by_ward_type: dict[tuple[int, str], Bucket] = defaultdict(Bucket)
    weekly: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))

    rows = conn.execute(
        "SELECT sr_type, owner_department, created_date, closed_date, ward "
        "FROM requests WHERE duplicate = 0"
    )
    for sr_type, dept, created_s, closed_s, ward in rows:
        created = _parse(created_s)
        closed = _parse(closed_s)
        overall.add(created, closed, as_of)
        by_type[sr_type].add(created, closed, as_of)
        if dept:
            dept_of.setdefault(sr_type, dept)
        week = (created - timedelta(days=created.weekday())).strftime("%Y-%m-%d")
        weekly[week]["__all__"] += 1
        weekly[week][sr_type] += 1
        if ward is not None and 1 <= ward <= 50:
            by_ward[ward].add(created, closed, as_of)
            by_ward_type[(ward, sr_type)].add(created, closed, as_of)

    types = sorted(by_type, key=lambda t: by_type[t].count, reverse=True)
    top = types[:TOP_TYPES]

    type_rows = [
        {"type": t, "department": dept_of.get(t), **by_type[t].summary()} for t in types
    ]
    ward_rows = []
    for w in range(1, 51):
        b = by_ward.get(w, Bucket())
        ward_rows.append(
            {
                "ward": w,
                **b.summary(),
                "by_type": {
                    t: by_ward_type[(w, t)].summary() for t in top if (w, t) in by_ward_type
                },
            }
        )

    weeks = sorted(weekly)
    # The window rarely starts on a Monday, so the first week is partial too.
    window_start = _parse(meta.get("window_start"))
    if weeks and window_start and datetime.fromisoformat(weeks[0]) < window_start:
        weeks = weeks[1:]
    # Drop the current, partial week so the trend line doesn't dive at the end.
    if weeks and as_of - datetime.fromisoformat(weeks[-1]) < timedelta(days=7):
        weeks = weeks[:-1]
    trend = {
        "weeks": weeks,
        "series": {t: [weekly[w].get(t, 0) for w in weeks] for t in ["__all__", *top]},
    }

    return {
        "fetched_at": meta.get("fetched_at"),
        "window_start": meta.get("window_start"),
        "overall": overall.summary(),
        "top_types": top,
        "types": type_rows,
        "wards": ward_rows,
        "trend": trend,
    }
