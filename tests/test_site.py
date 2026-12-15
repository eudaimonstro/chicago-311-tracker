"""Browser smoke tests for the static site.

Builds metrics.json from a small *synthetic* dataset (random but seeded; not
real city data), serves the site, loads it in headless Chrome and checks the
rendered DOM. Skipped when Chrome isn't installed. GitHub's ubuntu runners
ship Chrome, so these run in CI.
"""

from __future__ import annotations

import functools
import http.server
import json
import random
import shutil
import sqlite3
import subprocess
import threading
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from pipeline import fetch, metrics

ROOT = Path(__file__).resolve().parent.parent
CHROME = next(
    (shutil.which(c) for c in ("google-chrome", "chromium", "chromium-browser") if shutil.which(c)),
    None,
)
pytestmark = pytest.mark.skipif(CHROME is None, reason="Chrome not installed")

TYPES = [
    "Pothole in Street Complaint", "Graffiti Removal Request", "Rodent Baiting/Rat Complaint",
    "Street Light Out Complaint", "Abandoned Vehicle Complaint", "Garbage Cart Maintenance",
] + [f"Synthetic Type {i}" for i in range(20)]
AS_OF = datetime(2026, 12, 15, 9, 0)


def synthetic_rows(n=20_000, seed=7):
    rnd = random.Random(seed)
    start = AS_OF - timedelta(days=180)
    rows = []
    for i in range(n):
        t = rnd.choice(TYPES[:6] * 4 + TYPES)
        created = start + timedelta(days=rnd.random() * 180)
        closed = created + timedelta(days=rnd.expovariate(1 / (1 + TYPES.index(t) % 7 * 4)))
        closed_s = closed.isoformat(timespec="seconds") if closed < AS_OF and rnd.random() < 0.9 else None
        rows.append((f"SR{i}", t, "Dept", "x", "Phone", created.isoformat(timespec="seconds"),
                     closed_s, rnd.randint(1, 50), 1, 0))
    # an auto-closed type, which should be set aside
    for i in range(200):
        c = start + timedelta(days=rnd.random() * 180)
        rows.append((f"AN{i}", "Aircraft Noise Complaint", "Aviation", "Completed", "Internet",
                     c.isoformat(timespec="seconds"), (c + timedelta(seconds=5)).isoformat(timespec="seconds"),
                     41, 76, 0))
    return rows


def ward_squares():
    feats = []
    for w in range(1, 51):
        r, c = divmod(w - 1, 5)
        x, y = -87.9 + c * 0.06, 42.0 - r * 0.04
        ring = [[x, y], [x + .06, y], [x + .06, y - .04], [x, y - .04], [x, y]]
        feats.append({"type": "Feature", "properties": {"ward": str(w)},
                      "geometry": {"type": "MultiPolygon", "coordinates": [[ring]]}})
    return {"type": "FeatureCollection", "features": feats}


@pytest.fixture(scope="module")
def site(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("site")
    shutil.copytree(ROOT / "site", tmp / "site", ignore=shutil.ignore_patterns("data"))
    (tmp / "site" / "data").mkdir()
    conn = sqlite3.connect(":memory:")
    conn.executescript(fetch.SCHEMA)
    conn.executemany("INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)", synthetic_rows())
    conn.execute("INSERT INTO meta VALUES ('fetched_at', ?)", (AS_OF.isoformat() + "+00:00",))
    conn.execute("INSERT INTO meta VALUES ('window_start', ?)",
                 ((AS_OF - timedelta(days=180)).strftime("%Y-%m-%dT00:00:00"),))
    (tmp / "site" / "data" / "metrics.json").write_text(json.dumps(metrics.build(conn)))
    (tmp / "site" / "data" / "wards.geojson").write_text(json.dumps(ward_squares()))
    # probe.html: the real page plus a test-only script that writes both CSV
    # exports into the DOM once the app has loaded, so --dump-dom can read them.
    probe = (
        "<script>window.addEventListener('load',()=>setTimeout(()=>{const p=document.createElement('pre');"
        "p.id='csv';p.textContent=window.__csv.wardsCSV()+'@@'+window.__csv.typesCSV();"
        "document.body.append(p)},500))</script></body>"
    )
    html = (tmp / "site" / "index.html").read_text()
    (tmp / "site" / "probe.html").write_text(html.replace("</body>", probe))

    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp / "site"))
    handler.log_message = lambda *a, **k: None
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}/"
    srv.shutdown()


def render(url: str) -> str:
    """Return the DOM after scripts run."""
    out = subprocess.run(
        [CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--window-size=1100,1400",
         "--virtual-time-budget=5000", "--dump-dom", url],
        capture_output=True, text=True, timeout=90,
    )
    return out.stdout


def test_page_renders_data(site):
    dom = render(site)
    assert "Couldn't load the data" not in dom
    assert 'id="t-count">–<' not in dom          # tiles filled
    assert "Data through December 15, 2026" in dom
    assert dom.count("<path") >= 50              # 50 wards drawn (plus trend line)
    assert "trend-line" in dom
    assert "type-row" in dom


def test_auto_closed_types_listed(site):
    dom = render(site)
    assert "Set aside:" in dom and "Aircraft Noise Complaint" in dom


def test_ward_panel_from_link(site):
    dom = render(site + "#type=Pothole+in+Street+Complaint&ward=7")
    assert "Ward 7: Pothole in Street Complaint" in dom
    assert "fastest of" in dom
    assert "vs citywide" in dom
    assert 'class="active"' in dom or "active" in dom


def test_bad_link_values_ignored(site):
    dom = render(site + "#type=Not+A+Type&metric=evil&ward=99")
    assert "Couldn't load the data" not in dom
    assert "by ward: all request types" in dom
    assert 'id="ward-panel" hidden' in dom or 'hidden="" aria-live' in dom


def test_within7_trend_from_link(site):
    dom = render(site + "#trend=within7")
    assert "Share closed within a week" in dom
    assert 'aria-pressed="true">Closed within a week' in dom
    assert ">100%<" in dom



def test_csv_export(site):
    dom = render(site + "probe.html#type=Pothole+in+Street+Complaint")
    start = dom.index('<pre id="csv">') + len('<pre id="csv">')
    wards, types = dom[start:dom.index("</pre>", start)].split("@@")
    w_lines = wards.strip().split("\n")
    assert w_lines[0] == "ward,request_type,requests,closed_pct,median_days,p90_days,closed_within_7d_pct"
    assert len(w_lines) == 51
    assert w_lines[1].startswith("1,Pothole in Street Complaint,")
    t_lines = types.strip().split("\n")
    assert t_lines[0].startswith("request_type,department,requests")
    assert not any("Aircraft Noise" in ln for ln in t_lines)
