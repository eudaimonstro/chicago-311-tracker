"use strict";

const SEQ_STEPS = 7;
const METRIC = {
  median_days: { label: "Median days to close", fmt: (v) => `${v.toFixed(1)} days` },
  within7_pct: { label: "% closed within a week", fmt: (v) => `${v.toFixed(0)}%` },
  count: { label: "Requests", fmt: (v) => v.toLocaleString() },
};

const state = { data: null, wards: null, type: "", metric: "median_days" };
const $ = (id) => document.getElementById(id);
const tip = $("tooltip");

function showTip(evt, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const pad = 14;
  let x = evt.clientX + pad;
  let y = evt.clientY + pad;
  const r = tip.getBoundingClientRect();
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - pad;
  if (y + r.height > window.innerHeight - 8) y = evt.clientY - r.height - pad;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}
const hideTip = () => { tip.hidden = true; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const svgEl = (tag, attrs = {}) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};

async function load() {
  const [metrics, wards] = await Promise.all([
    fetch("data/metrics.json").then((r) => r.json()),
    fetch("data/wards.geojson").then((r) => r.json()),
  ]);
  state.data = metrics;
  state.wards = wards;

  const asUTC = (t) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(t) ? t : t + "Z");
  const fetched = asUTC(metrics.fetched_at);
  const start = asUTC(metrics.window_start);
  const days = Math.round((fetched - start) / 86400000);
  $("window-days").textContent = days;
  $("updated").textContent = `Data through ${fetched.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })}. Updated nightly.`;

  const auto = metrics.auto_closed_types || [];
  if (auto.length) {
    const li = $("auto-closed");
    li.hidden = false;
    li.innerHTML = `<strong>Set aside:</strong> ${auto.map((a) => `${esc(a.type)} (${a.count.toLocaleString()})`).join(", ")}. Nearly all of these close within an hour of being filed, which means the system closes them on intake rather than a crew working them, so they would pull every median toward zero.`;
  }

  const sel = $("type-select");
  for (const t of metrics.top_types) sel.append(new Option(t, t));
  sel.addEventListener("change", () => { state.type = sel.value; render(); });
  $("metric-select").addEventListener("change", (e) => { state.metric = e.target.value; render(); });
  render();
}

function selectType(t) {
  if (!state.data.top_types.includes(t)) {
    // Only the most common types have per-ward numbers; others can't be mapped.
    return;
  }
  state.type = t;
  $("type-select").value = t;
  render();
  $("map-title").scrollIntoView({ behavior: "smooth", block: "start" });
}

function currentSummary() {
  const d = state.data;
  if (!state.type) return d.overall;
  return d.types.find((x) => x.type === state.type) || {};
}

function wardStats(w) {
  return state.type ? w.by_type[state.type] || null : w;
}

function render() {
  renderTiles();
  renderMap();
  renderTable();
  renderTrend();
  renderTypes();
}

function renderTiles() {
  const s = currentSummary();
  $("t-count").textContent = s.count != null ? s.count.toLocaleString() : "–";
  $("t-median").textContent = s.median_days != null ? s.median_days.toFixed(1) : "–";
  $("t-week").textContent = s.within7_pct != null ? `${Math.round(s.within7_pct)}%` : "–";
}

// ---- Map ---------------------------------------------------------------

function project(features, width) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const lat0 = 41.84 * Math.PI / 180;
  const pt = ([lon, lat]) => [lon * Math.cos(lat0), -lat];
  const walk = (coords, fn) => (typeof coords[0] === "number" ? fn(coords) : coords.forEach((c) => walk(c, fn)));
  for (const f of features) walk(f.geometry.coordinates, (c) => {
    const [x, y] = pt(c);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  });
  const k = width / (maxX - minX);
  const height = (maxY - minY) * k;
  const toPath = (geom) => {
    const polys = geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates;
    return polys.map((rings) => rings.map((ring) => "M" + ring.map((c) => {
      const [x, y] = pt(c);
      return `${((x - minX) * k).toFixed(1)},${((y - minY) * k).toFixed(1)}`;
    }).join("L") + "Z").join("")).join("");
  };
  return { height, toPath };
}

function bins(values) {
  const v = values.filter((x) => x != null).sort((a, b) => a - b);
  if (!v.length) return [];
  const edges = [];
  for (let i = 1; i < SEQ_STEPS; i++) edges.push(v[Math.floor((v.length - 1) * i / SEQ_STEPS)]);
  return [...new Set(edges)];
}
const binOf = (val, edges) => edges.filter((e) => val > e).length;

function renderMap() {
  const svg = $("map");
  svg.replaceChildren();
  const width = 520;
  const feats = state.wards.features;
  const { height, toPath } = project(feats, width);
  svg.setAttribute("viewBox", `0 0 ${width} ${height.toFixed(0)}`);

  const m = state.metric;
  const byWard = new Map(state.data.wards.map((w) => [w.ward, w]));
  const vals = state.data.wards.map((w) => (wardStats(w) || {})[m] ?? null);
  const edges = bins(vals);

  const typeLabel = state.type || "all request types";
  $("map-title").textContent = `${METRIC[m].label} by ward: ${typeLabel}`;
  $("map-note").textContent = m === "within7_pct"
    ? "Darker means more requests closed within a week. Gray means too few requests to say."
    : m === "median_days" ? "Darker means slower. Gray means too few closed requests to say." : "Darker means more requests.";

  for (const f of feats) {
    const wardNum = parseInt(f.properties.ward ?? f.properties.ward_id, 10);
    const w = byWard.get(wardNum);
    const s = w ? wardStats(w) : null;
    const val = s ? s[m] : null;
    const fill = val == null ? "var(--no-data)" : `var(--seq-${binOf(val, edges) + 1})`;
    const p = svgEl("path", { d: toPath(f.geometry), fill, tabindex: 0, "aria-label": `Ward ${wardNum}` });
    const html = () => {
      const lines = [`<strong>Ward ${wardNum}</strong>`];
      if (!s) lines.push("No requests of this type");
      else {
        lines.push(`${s.count.toLocaleString()} requests`);
        lines.push(`Median: ${s.median_days != null ? s.median_days.toFixed(1) + " days" : "too few to say"}`);
        lines.push(`Closed within a week: ${s.within7_pct != null ? Math.round(s.within7_pct) + "%" : "too few to say"}`);
      }
      return lines.join("<br>");
    };
    p.addEventListener("mousemove", (e) => showTip(e, html()));
    p.addEventListener("mouseleave", hideTip);
    p.addEventListener("focus", () => { const r = p.getBoundingClientRect(); showTip({ clientX: r.right, clientY: r.top }, html()); });
    p.addEventListener("blur", hideTip);
    svg.append(p);
  }

  const legend = $("map-legend");
  legend.replaceChildren();
  const fmt = METRIC[m].fmt;
  const all = vals.filter((x) => x != null);
  if (all.length) {
    const lo = Math.min(...all), hi = Math.max(...all);
    const stops = [lo, ...edges, hi];
    for (let i = 0; i <= edges.length; i++) {
      const row = document.createElement("div");
      row.className = "legend-row";
      row.innerHTML = `<span class="swatch" style="background:var(--seq-${i + 1})"></span>${fmt(stops[i])} – ${fmt(stops[i + 1])}`;
      legend.append(row);
    }
  }
  const nd = document.createElement("div");
  nd.className = "legend-row";
  nd.innerHTML = `<span class="swatch" style="background:var(--no-data)"></span>Too few to say`;
  legend.append(nd);
}

let tableSort = { key: "ward", dir: 1 };
function renderTable() {
  const t = $("ward-table");
  const cols = [["ward", "Ward"], ["count", "Requests"], ["median_days", "Median days"], ["p90_days", "90th pct days"], ["within7_pct", "% within a week"]];
  const rows = state.data.wards.map((w) => ({ ward: w.ward, ...(wardStats(w) || {}) }));
  rows.sort((a, b) => ((a[tableSort.key] ?? -1) - (b[tableSort.key] ?? -1)) * tableSort.dir);
  t.innerHTML = `<thead><tr>${cols.map(([k, l]) => `<th data-k="${k}" scope="col">${l}${tableSort.key === k ? (tableSort.dir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>` +
    `<tbody>${rows.map((r) => `<tr>${cols.map(([k]) => `<td>${r[k] == null ? "–" : k === "count" ? r[k].toLocaleString() : r[k]}</td>`).join("")}</tr>`).join("")}</tbody>`;
  t.querySelectorAll("th").forEach((th) => th.addEventListener("click", () => {
    const k = th.dataset.k;
    tableSort = { key: k, dir: tableSort.key === k ? -tableSort.dir : 1 };
    renderTable();
  }));
}

// ---- Trend -------------------------------------------------------------

function renderTrend() {
  const svg = $("trend");
  svg.replaceChildren();
  const { weeks, series } = state.data.trend;
  const ys = series[state.type || "__all__"] || [];
  $("trend-note").textContent = `New ${state.type || "service"} requests reported each week (Monday start). Partial weeks at either end are left off.`;
  if (!weeks.length) return;

  const W = svg.clientWidth || 880, H = 220, L = 48, R = 12, T = 10, B = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const max = Math.max(...ys, 1);
  const nice = Math.pow(10, Math.floor(Math.log10(max)));
  const top = Math.ceil(max / nice) * nice;
  const x = (i) => L + (weeks.length === 1 ? 0 : (i * (W - L - R)) / (weeks.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);

  for (let i = 0; i <= 4; i++) {
    const v = (top * i) / 4;
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "gridline" }));
    const lbl = svgEl("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" });
    lbl.textContent = v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : v;
    svg.append(lbl);
  }
  const step = Math.ceil(weeks.length / 6);
  weeks.forEach((wk, i) => {
    if (i % step) return;
    const lbl = svgEl("text", { x: x(i), y: H - 6, "text-anchor": "middle" });
    lbl.textContent = new Date(wk + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
    svg.append(lbl);
  });
  svg.append(svgEl("path", { class: "trend-line", d: ys.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("") }));

  const cross = svgEl("line", { class: "crosshair", y1: T, y2: H - B, visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, fill: "var(--series-1)", stroke: "var(--surface-1)", "stroke-width": 2, visibility: "hidden" });
  const hit = svgEl("rect", { x: L, y: T, width: W - L - R, height: H - T - B, fill: "transparent" });
  svg.append(cross, dot, hit);
  hit.addEventListener("mousemove", (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(weeks.length - 1, Math.round(((px - L) / (W - L - R)) * (weeks.length - 1))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(ys[i])); dot.setAttribute("visibility", "visible");
    const d = new Date(weeks[i] + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    showTip(e, `<strong>Week of ${d}</strong><br>${ys[i].toLocaleString()} requests`);
  });
  hit.addEventListener("mouseleave", () => { cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); hideTip(); });
}

// ---- Request types -----------------------------------------------------

function renderTypes() {
  const box = $("types-chart");
  box.replaceChildren();
  const ranked = state.data.types.filter((t) => t.median_days != null).sort((a, b) => b.median_days - a.median_days);
  const max = ranked.length ? ranked[0].median_days : 1;
  const N = 10;
  const shown = ranked.length > 2 * N ? [...ranked.slice(0, N), null, ...ranked.slice(-N)] : ranked;
  for (const t of shown) {
    if (t === null) {
      const gap = document.createElement("div");
      gap.className = "types-gap";
      gap.textContent = `… ${ranked.length - 2 * N} more types in between …`;
      box.append(gap);
      continue;
    }
    const row = document.createElement("div");
    row.className = "type-row" + (t.type === state.type ? " active" : "");
    row.tabIndex = 0;
    row.innerHTML = `<span class="type-name">${esc(t.type)}</span><span><div class="type-bar" style="width:${(100 * t.median_days / max).toFixed(1)}%"></div></span><span class="type-val">${t.median_days.toFixed(1)}d</span>`;
    const html = `<strong>${esc(t.type)}</strong><br>${esc(t.department || "")}<br>${t.count.toLocaleString()} requests<br>Median ${t.median_days} days, 90th percentile ${t.p90_days} days<br>Closed within a week: ${t.within7_pct != null ? Math.round(t.within7_pct) + "%" : "too few to say"}` +
      (state.data.top_types.includes(t.type) ? "" : "<br><em>Not common enough to map by ward</em>");
    row.addEventListener("mousemove", (e) => showTip(e, html));
    row.addEventListener("mouseleave", hideTip);
    row.addEventListener("click", () => selectType(t.type));
    row.addEventListener("keydown", (e) => { if (e.key === "Enter") selectType(t.type); });
    box.append(row);
  }
}

window.addEventListener("resize", () => state.data && renderTrend());
load().catch((err) => {
  $("updated").textContent = "Couldn't load the data. Try refreshing.";
  console.error(err);
});
