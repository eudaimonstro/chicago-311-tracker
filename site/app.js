"use strict";

const SEQ_STEPS = 7;
const METRIC = {
  median_days: { label: "Median days to close", fmt: (v) => `${v.toFixed(1)} days` },
  within7_pct: { label: "% closed within a week", fmt: (v) => `${v.toFixed(0)}%` },
  count: { label: "Requests", fmt: (v) => v.toLocaleString() },
};

const state = { data: null, wards: null, type: "", metric: "median_days", ward: null, trend: "volume" };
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

  readHash();
  document.querySelectorAll("[data-trend]").forEach((b) => b.addEventListener("click", () => {
    state.trend = b.dataset.trend;
    renderTrend();
    writeHash();
  }));
  const sel = $("type-select");
  for (const t of metrics.top_types) sel.append(new Option(t, t));
  sel.value = state.type;
  $("metric-select").value = state.metric;
  sel.addEventListener("change", () => { state.type = sel.value; render(); });
  $("metric-select").addEventListener("change", (e) => { state.metric = e.target.value; render(); });
  const wsel = $("ward-select");
  for (let w = 1; w <= 50; w++) wsel.append(new Option(`Ward ${w}`, w));
  wsel.addEventListener("change", () => selectWard(wsel.value ? +wsel.value : null));
  wsel.value = state.ward || "";
  $("dl-wards").addEventListener("click", () => download(`chicago-311-wards${state.type ? "-" + slug(state.type) : ""}.csv`, wardsCSV()));
  $("dl-types").addEventListener("click", () => download("chicago-311-request-types.csv", typesCSV()));
  render();
}

// ---- CSV export ----------------------------------------------------------

const csvCell = (v) => {
  if (v == null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const toCSV = (header, rows) => [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function wardsCSV() {
  const rows = state.data.wards.map((w) => {
    const s = wardStats(w) || {};
    return [w.ward, state.type || "All request types", s.count ?? 0, s.closed_pct, s.median_days, s.p90_days, s.within7_pct];
  });
  return toCSV(["ward", "request_type", "requests", "closed_pct", "median_days", "p90_days", "closed_within_7d_pct"], rows);
}

function typesCSV() {
  const rows = state.data.types.map((t) => [t.type, t.department, t.count, t.closed_pct, t.median_days, t.p90_days, t.within7_pct]);
  return toCSV(["request_type", "department", "requests", "closed_pct", "median_days", "p90_days", "closed_within_7d_pct"], rows);
}

function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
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

// ---- Shareable state in the URL hash ----------------------------------

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const t = p.get("type");
  if (t && state.data.top_types.includes(t)) state.type = t;
  const m = p.get("metric");
  if (m && METRIC[m]) state.metric = m;
  const w = parseInt(p.get("ward"), 10);
  if (w >= 1 && w <= 50) state.ward = w;
  if (p.get("trend") === "within7") state.trend = "within7";
}

function writeHash() {
  const p = new URLSearchParams();
  if (state.type) p.set("type", state.type);
  if (state.metric !== "median_days") p.set("metric", state.metric);
  if (state.ward) p.set("ward", state.ward);
  if (state.trend !== "volume") p.set("trend", state.trend);
  const h = p.toString();
  history.replaceState(null, "", h ? `#${h}` : location.pathname + location.search);
}

function selectWard(w) {
  state.ward = w;
  $("ward-select").value = w || "";
  renderMap();
  renderWardPanel();
  writeHash();
}

function rankOf(ward, key, lowIsGood) {
  const vals = state.data.wards
    .map((w) => ({ w: w.ward, v: (wardStats(w) || {})[key] }))
    .filter((x) => x.v != null)
    .sort((a, b) => (lowIsGood ? a.v - b.v : b.v - a.v));
  const i = vals.findIndex((x) => x.w === ward);
  return i < 0 ? null : { rank: i + 1, of: vals.length };
}

function renderWardPanel() {
  const panel = $("ward-panel");
  $("ward-hint").hidden = !!state.ward;
  if (!state.ward) { panel.hidden = true; panel.replaceChildren(); return; }
  const w = state.data.wards.find((x) => x.ward === state.ward);
  const s = wardStats(w);
  const r = rankOf(state.ward, "median_days", true);
  const label = state.type || "all request types";
  let html = `<button class="close" type="button" aria-label="Close ward breakdown">Close</button>` +
    `<h3>Ward ${state.ward}: ${esc(label)}</h3>`;
  if (!s) {
    html += `<p class="note">No ${esc(label)} requests in this ward.</p>`;
  } else {
    html += `<p class="note">${s.count.toLocaleString()} requests · median ${s.median_days != null ? s.median_days.toFixed(1) + " days" : "too few to say"} · ${s.within7_pct != null ? Math.round(s.within7_pct) + "% closed within a week" : ""}` +
      (r && s.median_days != null ? ` · ${ordinal(r.rank)} fastest of ${r.of} wards` : "") + `</p>`;
  }
  const city = new Map(state.data.types.map((t) => [t.type, t]));
  const rows = state.data.top_types
    .map((t) => ({ t, ward: w.by_type[t], city: city.get(t) }))
    .filter((x) => x.ward && x.ward.median_days != null && x.city && x.city.median_days != null)
    .sort((a, b) => (b.t === state.type) - (a.t === state.type));
  if (rows.length) {
    html += `<div class="table-wrap"><table><thead><tr><th scope="col">Request type</th><th scope="col">Median days</th><th scope="col">vs citywide</th></tr></thead><tbody>` +
      rows.map(({ t, ward, city: c }) => {
        const d = ward.median_days - c.median_days;
        const cls = Math.abs(d) < 0.05 ? "" : d > 0 ? "diff-slower" : "diff-faster";
        const txt = Math.abs(d) < 0.05 ? "same" : `${Math.abs(d).toFixed(1)}d ${d > 0 ? "slower" : "faster"}`;
        return `<tr${t === state.type ? ' class="current"' : ""}><td>${esc(t)}</td><td>${ward.median_days.toFixed(1)}</td><td class="${cls}">${txt}</td></tr>`;
      }).join("") + `</tbody></table></div>`;
  }
  panel.innerHTML = html;
  panel.hidden = false;
  panel.querySelector(".close").addEventListener("click", () => selectWard(null));
}

const ordinal = (n) => n + ([, "st", "nd", "rd"][(n % 100 >> 3) ^ 1 && n % 10] || "th");

function render() {
  writeHash();
  renderTiles();
  renderWardPanel();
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
    const p = svgEl("path", { d: toPath(f.geometry), fill, tabindex: 0, role: "button", "aria-label": `Ward ${wardNum}` });
    if (wardNum === state.ward) p.classList.add("active");
    p.addEventListener("click", () => selectWard(wardNum === state.ward ? null : wardNum));
    p.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectWard(wardNum); } });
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
  const act = svg.querySelector("path.active");
  if (act) svg.append(act);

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
  const { weeks, series, within7 } = state.data.trend;
  const key = state.type || "__all__";
  const isPct = state.trend === "within7" && within7;
  document.querySelectorAll("[data-trend]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.trend === state.trend));
  const ys = (isPct ? within7[key] : series[key]) || [];
  const what = state.type || "service";
  $("trend-title").textContent = isPct ? "Share closed within a week" : "Requests per week";
  $("trend-note").textContent = isPct
    ? `Of the ${what} requests filed each week, the share the city closed within 7 days. Recent weeks appear once every request in them is a week old.`
    : `New ${what} requests reported each week (Monday start). Partial weeks at either end are left off.`;
  if (!weeks.length) return;

  const W = svg.clientWidth || 880, H = 220, L = 48, R = 12, T = 10, B = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const vals = ys.filter((v) => v != null);
  let top;
  if (isPct) top = 100;
  else {
    const max = Math.max(...vals, 1);
    const nice = Math.pow(10, Math.floor(Math.log10(max)));
    top = Math.ceil(max / nice) * nice;
  }
  const x = (i) => L + (weeks.length === 1 ? 0 : (i * (W - L - R)) / (weeks.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const tickFmt = (v) => isPct ? `${v}%` : v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : v;

  for (let i = 0; i <= 4; i++) {
    const v = (top * i) / 4;
    svg.append(svgEl("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "gridline" }));
    const lbl = svgEl("text", { x: L - 6, y: y(v) + 4, "text-anchor": "end" });
    lbl.textContent = tickFmt(v);
    svg.append(lbl);
  }
  const step = Math.ceil(weeks.length / 6);
  weeks.forEach((wk, i) => {
    if (i % step) return;
    const lbl = svgEl("text", { x: x(i), y: H - 6, "text-anchor": "middle" });
    lbl.textContent = new Date(wk + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
    svg.append(lbl);
  });
  // Draw the line in segments so missing weeks show as gaps, not as zeros.
  let d = "", pen = false;
  ys.forEach((v, i) => {
    if (v == null) { pen = false; return; }
    d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
    pen = true;
  });
  svg.append(svgEl("path", { class: "trend-line", d }));

  const cross = svgEl("line", { class: "crosshair", y1: T, y2: H - B, visibility: "hidden" });
  const dot = svgEl("circle", { r: 4, fill: "var(--series-1)", stroke: "var(--surface-1)", "stroke-width": 2, visibility: "hidden" });
  const hit = svgEl("rect", { x: L, y: T, width: W - L - R, height: H - T - B, fill: "transparent" });
  svg.append(cross, dot, hit);
  hit.addEventListener("mousemove", (e) => {
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(weeks.length - 1, Math.round(((px - L) / (W - L - R)) * (weeks.length - 1))));
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
    const v = ys[i];
    if (v != null) { dot.setAttribute("cx", x(i)); dot.setAttribute("cy", y(v)); dot.setAttribute("visibility", "visible"); }
    else dot.setAttribute("visibility", "hidden");
    const dt = new Date(weeks[i] + "T00:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    const body = v == null ? "Not enough data yet" : isPct ? `${v.toFixed(0)}% closed within a week` : `${v.toLocaleString()} requests`;
    showTip(e, `<strong>Week of ${dt}</strong><br>${body}`);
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

window.__csv = { wardsCSV: () => wardsCSV(), typesCSV: () => typesCSV() };
window.addEventListener("resize", () => state.data && renderTrend());
load().catch((err) => {
  $("updated").textContent = "Couldn't load the data. Try refreshing.";
  console.error(err);
});
