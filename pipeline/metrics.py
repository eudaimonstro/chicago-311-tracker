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

MIN_COUNT = 25
# A type whose 90th-percentile close time is under an hour is being closed by
# the system on intake (e.g. Aircraft Noise Complaints, which the city forwards
# to the airport), not worked by a crew. Including them would drag every median
# to zero, so they're set aside and listed on the site instead.
AUTO_CLOSE_P90_DAYS = 1 / 24  # hide medians computed from too few requests to mean much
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


def _week_within7(pair: list[int] | None, week: str, as_of: datetime) -> float | None:
    if datetime.fromisoformat(week) + timedelta(days=14) > as_of:
        return None  # the week's last requests aren't 7 days old yet
    if not pair or pair[0] < MIN_COUNT:
        return None
    return _pct(pair[1], pair[0])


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
    # week -> type -> [requests at least 7 days old, of those closed within 7 days]
    weekly7: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(lambda: [0, 0]))

    rows = [
        (t, d, _parse(c), _parse(cl), w)
        for t, d, c, cl, w in conn.execute(
            "SELECT sr_type, owner_department, created_date, closed_date, ward "
            "FROM requests WHERE duplicate = 0"
        )
    ]

    # First pass: find types that are closed automatically on intake.
    per_type_days: dict[str, list[float]] = defaultdict(list)
    per_type_count: dict[str, int] = defaultdict(int)
    for sr_type, _, created, closed, _ in rows:
        per_type_count[sr_type] += 1
        if closed is not None and closed >= created:
            per_type_days[sr_type].append((closed - created).total_seconds() / 86400)
    auto_closed = sorted(
        (
            t
            for t, days in per_type_days.items()
            if len(days) >= MIN_COUNT and percentile(days, 90) < AUTO_CLOSE_P90_DAYS
        ),
        key=lambda t: -per_type_count[t],
    )
    skip = set(auto_closed)

    for sr_type, dept, created, closed, ward in rows:
        if sr_type in skip:
            continue
        overall.add(created, closed, as_of)
        by_type[sr_type].add(created, closed, as_of)
        if dept:
            dept_of.setdefault(sr_type, dept)
        week = (created - timedelta(days=created.weekday())).strftime("%Y-%m-%d")
        weekly[week]["__all__"] += 1
        weekly[week][sr_type] += 1
        if as_of - created >= timedelta(days=7):
            fast = closed is not None and timedelta(0) <= closed - created <= timedelta(days=7)
            for key in ("__all__", sr_type):
                weekly7[week][key][0] += 1
                weekly7[week][key][1] += fast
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
        # Share closed within a week, by the week the request was filed. A week
        # is left as null until all its requests are at least 7 days old, or if
        # it has too few requests to mean much.
        "within7": {
            t: [_week_within7(weekly7[w].get(t), w, as_of) for w in weeks]
            for t in ["__all__", *top]
        },
    }

    return {
        "fetched_at": meta.get("fetched_at"),
        "window_start": meta.get("window_start"),
        "overall": overall.summary(),
        "auto_closed_types": [{"type": t, "count": per_type_count[t]} for t in auto_closed],
        "top_types": top,
        "types": type_rows,
        "wards": ward_rows,
        "trend": trend,
    }
