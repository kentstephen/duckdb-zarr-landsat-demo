// Two readers of one Zarr pyramid. deck.gl-zarr draws the imagery from the
// chunks; DuckDB-Wasm with the zarr extension pulls the box on screen into a
// local table, one year at a time, and SQL over that table feeds the chart.
import maplibregl from "maplibre-gl";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { ZarrLayer } from "@developmentseed/deck.gl-zarr";
import * as zarr from "zarrita";
import * as duckdb from "@duckdb/duckdb-wasm";
import duckdbWasm from "@duckdb/duckdb-wasm/dist/duckdb-base.wasm?url";
import duckdbWorker from "@duckdb/duckdb-wasm/dist/duckdb-browser-base.worker.js?url";
import { GeoArrowPathLayer } from "@geoarrow/deck.gl-layers";
import { Field, FixedSizeList, Float64, List, makeData, RecordBatch, Schema, Struct } from "apache-arrow";
import { asyncBufferFromUrl, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

const q = new URLSearchParams(location.search);
const ROOT = q.get("src") || "https://data.source.coop/kentstephen/landsat-mosaics-new-england/pyramid_v1";
const BANDS = ["red", "green", "blue", "nir", "swir1", "swir2"];
const idx = Object.fromEntries(BANDS.map((b, i) => [b, i]));
const SCALE = 0.0000275, OFFSET = -0.2;
const CLIM = [0.5, 0.92];
// NDVI ramp: Crameri's bamako in its own direction: low NDVI is dark, dense leaf
// cover is bright. Lightness rises steadily from one end to the other.
const BAMAKO = ["#00404d", "#134b42", "#265737", "#3a652a", "#52741c", "#71870b", "#969206", "#c5ae32", "#ffe599"];
const glsl = (hex) => `vec3(${[1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(4)).join(", ")})`;
const STATES = q.get("states") || ROOT.replace(/\/[^/]+$/, "/supplemental/tiger_states.parquet");
const BUDGET = Number(q.get("budget")) || 150000; // pixels per year in the local table
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const boot = (t) => { const b = $("boot"); if (t) { b.textContent = t; b.hidden = false; } else b.hidden = true; };

// ---- the store, for the picture ----
const store = await zarr.withConsolidatedMetadata(new zarr.FetchStore(ROOT));
const root = await zarr.open.v3(store, { kind: "group" });
const leafon = await zarr.open.v3(root.resolve("leafon"), { kind: "group" });
const attrs = leafon.attrs;
const layout = attrs.multiscales.layout;
const nLevels = layout.length;
const years = Array.from((await zarr.get(await zarr.open.v3(leafon.resolve("0/time"), { kind: "array" }))).data, Number);
const arrays = await Promise.all(layout.map(async (l) => Object.fromEntries(await Promise.all(
  BANDS.map(async (b) => [b, await zarr.open.v3(leafon.resolve(`${l.asset}/${b}`), { kind: "array" })])))));
// deck.gl-zarr wants each layout asset to be an array; these are groups of
// bands. Point it at red; getTileData reads the siblings itself.
const metadata = { ...attrs, multiscales: { ...attrs.multiscales, layout: layout.map((l) => ({ ...l, asset: `${l.asset}/red` })) } };
// per level: pixel size in degrees and the extent
const grid = layout.map((l, i) => {
  const [dx, , x0, , dy, y0] = l["spatial:transform"];
  const [, ny, nx] = arrays[i].red.shape;
  return { asset: l.asset, dx, dy: Math.abs(dy), w: x0, n: y0, e: x0 + dx * nx, s: y0 - Math.abs(dy) * ny, meters: Math.round(dx / 0.00025 * 30) };
});

// ---- state ----
let year = Number(q.get("year")) || years[years.length - 1]; if (!years.includes(year)) year = years[years.length - 1];
let mode = 1; // 0 NDVI, 1 true color, 2 false color

async function getTileData(arr, opts) {
  const { device, sliceSpec, width, height, signal, z } = opts;
  const bandArrs = arrays[nLevels - 1 - z];
  const n = width * height, data = new Float32Array(BANDS.length * n);
  await Promise.all(BANDS.map(async (b, i) => { data.set((await zarr.get(bandArrs[b], sliceSpec, { signal })).data, i * n); }));
  const texture = device.createTexture({
    dimension: "2d-array", format: "r32float", width, height, depth: BANDS.length, mipLevels: 1, data,
    sampler: { minFilter: "nearest", magFilter: "nearest", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" },
  });
  return { texture, width, height, byteLength: data.byteLength };
}

const M = "composite";
const Composite = {
  name: M,
  fs: `uniform ${M}Uniforms {
  float mode;
} ${M};
`,
  inject: {
    "fs:#decl": `precision highp sampler2DArray;
uniform sampler2DArray dataTex;
float bandAt(int i) { return texture(dataTex, vec3(geometry.uv, float(i))).r; }
const vec3 RAMP[${BAMAKO.length}] = vec3[${BAMAKO.length}](${BAMAKO.map(glsl).join(", ")});`,
    "fs:DECKGL_FILTER_COLOR": `
  float nirDN = bandAt(${idx.nir}), redDN = bandAt(${idx.red});
  if (nirDN == 0.0) discard;
  float nir = nirDN * ${SCALE} + (${OFFSET});
  float red = redDN * ${SCALE} + (${OFFSET});
  float ndvi = (nir - red) / max(nir + red, 1e-4);
  float norm = clamp((ndvi - ${CLIM[0]}) / (${CLIM[1]} - ${CLIM[0]}), 0.0, 1.0);
  float rt = norm * ${BAMAKO.length - 1}.0;
  int ri = int(min(floor(rt), ${BAMAKO.length - 2}.0));
  vec3 rgb = mix(RAMP[ri], RAMP[ri + 1], rt - float(ri));
  if (${M}.mode == 1.0) {
    vec3 sr = vec3(redDN, bandAt(${idx.green}), bandAt(${idx.blue})) * ${SCALE} + (${OFFSET});
    rgb = pow(clamp(sr / 0.30, 0.0, 1.0), vec3(1.0 / 2.0));
  } else if (${M}.mode == 2.0) {
    vec3 sr = vec3(bandAt(${idx.swir2}), nirDN, redDN) * ${SCALE} + (${OFFSET});
    rgb = pow(clamp(sr / 0.45, 0.0, 1.0), vec3(1.0 / 1.25));
  }
  color = vec4(rgb, 1.0);
`,
  },
  uniformTypes: { mode: "f32" },
  getUniforms: (p) => ({ mode: p.mode ?? 1, dataTex: p.dataTex }),
};

let beforeId;
function makeLayer() {
  return new ZarrLayer({
    id: `composite-${year}`, // the id carries the year so a year change refetches
    node: leafon, metadata,
    selection: { time: years.indexOf(year) },
    getTileData,
    renderTile: (t) => ({ renderPipeline: [{ module: Composite, props: { dataTex: t.texture, mode } }] }),
    onTileUnload: (t) => t.content?.texture?.destroy(),
    updateTriggers: { renderTile: [mode] },
    onError: (e) => boot(`Layer error: ${e?.message || e}`),
    beforeId,
  });
}

// ---- the state lines: the dataset's own TIGER boundary file, as one GeoArrow batch of rings ----
let stateLines;
async function loadStates() {
  const file = await asyncBufferFromUrl({ url: STATES });
  const rows = (await parquetReadObjects({ file, columns: ["kind", "geometry"], compressors })).filter((r) => r.kind === "state");
  const rings = rows.flatMap(({ geometry: g }) => (g.type === "Polygon" ? [g.coordinates] : g.coordinates).flat());
  const points = rings.reduce((n, r) => n + r.length, 0);
  const coords = new Float64Array(points * 2), starts = new Int32Array(rings.length + 1);
  let k = 0;
  rings.forEach((r, i) => { starts[i] = k / 2; for (const [x, y] of r) { coords[k++] = x; coords[k++] = y; } });
  starts[rings.length] = points;
  const XY = new FixedSizeList(2, new Field("xy", new Float64(), false));
  const LINE = new List(new Field("vertices", XY, false));
  const f = new Field("geometry", LINE, false, new Map([["ARROW:extension:name", "geoarrow.linestring"]]));
  const xy = makeData({ type: XY, length: points, nullCount: 0, child: makeData({ type: new Float64(), length: points * 2, nullCount: 0, data: coords }) });
  const line = makeData({ type: LINE, length: rings.length, nullCount: 0, valueOffsets: starts, child: xy });
  const batch = new RecordBatch(new Schema([f]), makeData({ type: new Struct([f]), length: rings.length, nullCount: 0, children: [line] }));
  stateLines = { batch, line, rings: rings.length, points };
}
// one stroke in the panel's ink color, under the basemap labels
const statesLayer = () => stateLines && new GeoArrowPathLayer({
  id: "states", data: stateLines.batch, getPath: stateLines.line,
  getColor: [239, 233, 222, 215], getWidth: 1.5, widthUnits: "pixels", jointRounded: true, capRounded: true, pickable: false, beforeId,
});
const layers = () => [makeLayer(), statesLayer()].filter(Boolean);

// ---- the map: fills the window, opens on the cutting north of Katahdin ----
const map = new maplibregl.Map({
  container: "map", style: q.get("basemap") || "https://tiles.openfreemap.org/styles/positron",
  center: [Number(q.get("lng") ?? -69.05), Number(q.get("lat") ?? 46.05)], zoom: Number(q.get("zoom") ?? 10.2), minZoom: 4.5, maxZoom: 15,
  attributionControl: false,
});
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Landsat: USGS, via Planetary Computer" }), "bottom-left");
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-left");
let overlay;
const rerender = () => overlay?.setProps({ layers: layers() });
map.on("error", (e) => boot(`Map error: ${e?.error?.message || e}`));

// ---- the panel: open by default, the map pads itself so the center stays in the clear part ----
const panel = $("panel");
const wide = () => matchMedia("(min-width: 821px)").matches;
function pad() {
  const open = !panel.hidden, r = panel.getBoundingClientRect();
  map.setPadding(open ? (wide() ? { right: r.width + 14, bottom: 0 } : { right: 0, bottom: r.height + 10 }) : { right: 0, bottom: 0 });
}
function setPanel(open) { panel.hidden = !open; $("panelOpen").hidden = open; pad(); schedule(); }
$("panelClose").addEventListener("click", () => setPanel(false));
$("panelOpen").addEventListener("click", () => setPanel(true));
// the box SQL reads: the part of the map not under the panel, clipped to the data
function viewBox() {
  const c = map.getContainer(), r = panel.getBoundingClientRect(), open = !panel.hidden;
  const W = c.clientWidth - (open && wide() ? r.width + 14 : 0), H = c.clientHeight - (open && !wide() ? r.height + 10 : 0);
  const sw = map.unproject([0, H]), ne = map.unproject([W, 0]), g = grid[0];
  const box = { w: Math.max(sw.lng, g.w), s: Math.max(sw.lat, g.s), e: Math.min(ne.lng, g.e), n: Math.min(ne.lat, g.n) };
  return box.w < box.e && box.s < box.n ? box : null;
}
// finest level whose share of the box fits the row budget
function pickLevel(box) {
  for (let l = 0; l < nLevels; l++) {
    const px = ((box.e - box.w) / grid[l].dx) * ((box.n - box.s) / grid[l].dy);
    if (px <= BUDGET) return { l, px: Math.round(px) };
  }
  const l = nLevels - 1;
  return { l, px: Math.round(((box.e - box.w) / grid[l].dx) * ((box.n - box.s) / grid[l].dy)) };
}

// ---- year and picture controls ----
const yearEl = $("year");
yearEl.min = 0; yearEl.max = years.length - 1; yearEl.value = years.indexOf(year);
$("yearOf").textContent = `of ${years[0]} to ${years[years.length - 1]}`;
$("yearOut").textContent = year;
let yearTimer;
yearEl.addEventListener("input", () => {
  year = years[Number(yearEl.value)]; $("yearOut").textContent = year; drawChart();
  clearTimeout(yearTimer); yearTimer = setTimeout(rerender, 120);
});
const setYear = (y) => { const i = years.indexOf(y); if (i < 0) return; yearEl.value = i; yearEl.dispatchEvent(new Event("input")); };
const stepYear = (d) => setYear(years[Math.min(years.length - 1, Math.max(0, Number(yearEl.value) + d))]);
$("yearPrev").addEventListener("click", () => stepYear(-1));
$("yearNext").addEventListener("click", () => stepYear(1));
const toggleFull = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
$("fsBtn").addEventListener("click", toggleFull);
// the basemap's place names, on or off
let labelsOn = q.get("labels") !== "0";
function setLabels(on) {
  labelsOn = on;
  for (const l of map.getStyle()?.layers ?? []) if (l.type === "symbol") map.setLayoutProperty(l.id, "visibility", on ? "visible" : "none");
  $("labelsBtn").setAttribute("aria-pressed", String(on)); $("labelsState").textContent = on ? "labels on" : "labels off";
}
$("labelsBtn").addEventListener("click", () => setLabels(!labelsOn));
document.addEventListener("fullscreenchange", () => { map.resize(); pad(); });
document.addEventListener("keydown", (e) => {
  if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) || e.metaKey || e.ctrlKey) return;
  if (e.key === "[" || e.key === "]") stepYear(e.key === "]" ? 1 : -1);
  if (e.key === "f" || e.key === "F") toggleFull();
  if (e.key === "l" || e.key === "L") setLabels(!labelsOn);
});
const modeButtons = [$("mColor"), $("mNdvi"), $("mFalse")];
$("ndviRamp").style.background = `linear-gradient(90deg, ${BAMAKO.join(", ")})`;
$("ndviLo").textContent = `${CLIM[0]} or less`; $("ndviHi").textContent = `${CLIM[1]} or more`;
function setMode(m) { mode = m; $("ndviKey").hidden = m !== 0; modeButtons.forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.mode) === m))); rerender(); }
modeButtons.forEach((b) => b.addEventListener("click", () => setMode(Number(b.dataset.mode))));

// ---- DuckDB-Wasm with the zarr extension ----
// The extension is a development build, not signed by DuckDB, so unsigned
// extensions are allowed. It is served next to this page.
let conn;
async function startDuckDB() {
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(duckdbWorker, { type: "module" }));
  await db.instantiate(duckdbWasm);
  await db.open({ allowUnsignedExtensions: true });
  conn = await db.connect();
  await conn.query(`LOAD '${new URL("zarr.duckdb_extension.wasm", location.href).href}'`);
}

// ---- step 1: one statement per year, the map's values marked ----
const fx = (v) => v.toFixed(4);
function pullSql(y, lvl, box, mark = (s) => s) {
  return `INSERT INTO viewport
SELECT time AS year, y AS lat, x AS lon,
       red * 0.0000275 - 0.2 AS red,
       nir * 0.0000275 - 0.2 AS nir
FROM read_zarr(
  '${ROOT}',
  group_path := '${mark(`leafon/${lvl}`)}',
  bounds := [['time', '${mark(y)}', '${mark(y)}'],
             ['y', '${mark(fx(box.s))}', '${mark(fx(box.n))}'],
             ['x', '${mark(fx(box.w))}', '${mark(fx(box.e))}']]
) AS pixels
WHERE pixels.red BETWEEN 1 AND 65455
  AND pixels.nir BETWEEN 1 AND 65455;`;
}
const showPull = (y, lvl, box) => { $("pullSql").innerHTML = pullSql(y, lvl, box, (s) => `\u0000${s}\u0001`).replace(/[&<>]/g, (c) => esc(c)).replaceAll("\u0000", "<mark>").replaceAll("\u0001", "</mark>"); };

let gen = 0, chain = Promise.resolve(), timer, loadedYears = 0;
function schedule() {
  if (!conn) return;
  clearTimeout(timer);
  timer = setTimeout(() => { const g = ++gen; chain = chain.then(() => load(g)).catch((e) => { $("pullStatus").textContent = `Could not load: ${e.message}`; }); }, 350);
}
async function load(g) {
  if (g !== gen) return;
  const box = viewBox();
  loadedYears = 0; points = []; $("prog").style.width = "0";
  if (!box) { $("pullStatus").textContent = "The view is outside the data."; $("pullMeta").textContent = ""; drawChart(); return; }
  const { l, px } = pickLevel(box);
  $("pullMeta").textContent = `${grid[l].meters} m pixels, about ${px.toLocaleString()} per year`;
  await conn.query("CREATE OR REPLACE TABLE viewport (year INTEGER, lat DOUBLE, lon DOUBLE, red DOUBLE, nir DOUBLE)");
  const t0 = performance.now();
  let rows = 0;
  for (const y of [...years].reverse()) {
    if (g !== gen) return;
    showPull(y, l, box);
    $("pullStatus").textContent = `Reading ${y} from the store. ${loadedYears} of ${years.length} years in.`;
    await conn.query(pullSql(y, l, box));
    if (g !== gen) return;
    loadedYears++;
    $("prog").style.width = `${(100 * loadedYears / years.length).toFixed(1)}%`;
    await ask();
  }
  rows = Number((await conn.query("SELECT count(*) AS n FROM viewport")).toArray()[0].n);
  if (g !== gen) return;
  $("pullStatus").textContent = `All ${years.length} years in: ${rows.toLocaleString()} rows in ${((performance.now() - t0) / 1000).toFixed(1)} s. The query below now runs on the local table.`;
}

// ---- step 2: the question, over the local table ----
const PRESETS = {
  mean: `SELECT year,
       avg((nir - red) / NULLIF(nir + red, 0)) AS mean_ndvi
FROM viewport
GROUP BY year
ORDER BY year;`,
  low: `-- share of the view with NDVI under 0.6:
-- rises when forest is cut, falls as it grows back
SELECT year,
       avg(((nir - red) / NULLIF(nir + red, 0) < 0.6)::INT) AS share_below_0_6
FROM viewport
GROUP BY year
ORDER BY year;`,
};
const askEl = $("askSql");
askEl.value = PRESETS.mean;
let points = [], yName = "", xName = "";
async function ask() {
  const sql = askEl.value.trim().replace(/;\s*$/, "");
  const err = $("askErr");
  try {
    const t = performance.now();
    const cols = (await conn.query(`DESCRIBE (${sql}\n)`)).toArray().map((r) => r.column_name);
    if (cols.length < 2) throw new Error("The query needs two columns: one to plot across, one up.");
    const qi = (c) => `"${c.replaceAll('"', '""')}"`;
    const res = await conn.query(`SELECT ${qi(cols[0])}::DOUBLE AS x, ${qi(cols[1])}::DOUBLE AS y FROM (${sql}\n) ORDER BY 1`);
    points = res.toArray().map((r) => ({ x: r.x, y: r.y })).filter((p) => p.x != null && p.y != null && Number.isFinite(p.y));
    [xName, yName] = cols;
    $("askMeta").textContent = `ran in ${Math.max(1, Math.round(performance.now() - t))} ms`;
    err.hidden = true;
  } catch (e) {
    err.textContent = String(e.message || e).split("\n").slice(0, 4).join("\n"); err.hidden = false; $("askMeta").textContent = "";
  }
  drawChart();
}
$("run").addEventListener("click", ask);
askEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ask(); } });
document.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => { askEl.value = PRESETS[b.dataset.preset]; ask(); }));

// ---- step 3: the chart ----
const fmt = (v) => Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3);
function drawChart() {
  const el = $("chart");
  $("chartMeta").textContent = points.length ? esc(yName) : "";
  if (!points.length) { el.innerHTML = `<p class="empty">${loadedYears ? "The query returned no rows to plot." : "Waiting for the first year."}</p>`; $("readout").textContent = ""; return; }
  const W = 420, H = 190, padL = 44, padR = 10, padT = 12, padB = 22;
  const isYears = points.every((p) => p.x >= years[0] && p.x <= years[years.length - 1]);
  const x0 = isYears ? years[0] : Math.min(...points.map((p) => p.x)), x1 = isYears ? years[years.length - 1] : Math.max(...points.map((p) => p.x));
  let lo = Math.min(...points.map((p) => p.y)), hi = Math.max(...points.map((p) => p.y));
  const span = Math.max(hi - lo, Math.abs(hi) * 0.02, 1e-6); lo -= span * 0.15; hi += span * 0.15;
  const xs = (v) => padL + ((v - x0) / Math.max(x1 - x0, 1e-9)) * (W - padL - padR);
  const ys = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const ticks = [0, 0.5, 1].map((f) => lo + span * 0.15 + f * (hi - lo - span * 0.3));
  const grid_ = ticks.map((v) => `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${ys(v).toFixed(1)}" y2="${ys(v).toFixed(1)}"></line><text x="${padL - 6}" y="${(ys(v) + 4).toFixed(1)}" text-anchor="end">${fmt(v)}</text>`).join("");
  const path = points.map((p, k) => `${k ? "L" : "M"}${xs(p.x).toFixed(1)},${ys(p.y).toFixed(1)}`).join(" ");
  const pts = points.map((p) => `<circle class="pt ${p.x === year ? "now" : ""}" cx="${xs(p.x).toFixed(1)}" cy="${ys(p.y).toFixed(1)}" r="3.5"></circle>`).join("");
  const now = isYears ? `<line class="now-line" x1="${xs(year).toFixed(1)}" x2="${xs(year).toFixed(1)}" y1="${padT}" y2="${H - padB}"></line>` : "";
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(yName)} by ${esc(xName)}">
    ${grid_}${now}<path class="line" d="${path}"></path>${pts}
    <line class="cursor" id="cursor" x1="0" x2="0" y1="${padT}" y2="${H - padB}" visibility="hidden"></line>
    <text x="${padL}" y="${H - 5}">${fmt(x0).replace(/\.0+$/, "")}</text><text x="${W - padR}" y="${H - 5}" text-anchor="end">${fmt(x1).replace(/\.0+$/, "")}</text>
    <rect class="hit" x="0" y="0" width="${W}" height="${H}"></rect></svg>`;
  const svg = el.querySelector("svg"), cursor = $("cursor");
  const near = (ev) => { const b = svg.getBoundingClientRect(), x = ((ev.clientX - b.left) / b.width) * W; return points.reduce((a, p) => Math.abs(xs(p.x) - x) < Math.abs(xs(a.x) - x) ? p : a); };
  const say = (p) => { $("readout").innerHTML = p ? `<span class="k">${esc(xName)}</span> ${p.x} &nbsp; <span class="k">${esc(yName)}</span> ${fmt(p.y)}` : ""; };
  svg.addEventListener("pointermove", (ev) => { const p = near(ev); cursor.setAttribute("x1", xs(p.x)); cursor.setAttribute("x2", xs(p.x)); cursor.setAttribute("visibility", "visible"); say(p); });
  svg.addEventListener("pointerleave", () => { cursor.setAttribute("visibility", "hidden"); say(points.find((p) => p.x === year)); });
  if (isYears) svg.addEventListener("click", (ev) => setYear(near(ev).x));
  say(points.find((p) => p.x === year));
}

// ---- go ----
map.on("load", async () => {
  beforeId = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  overlay = new MapboxOverlay({ interleaved: true, layers: layers() });
  map.addControl(overlay);
  loadStates().then(rerender).catch((e) => console.warn(`State lines did not load: ${e.message}`));
  pad();
  setLabels(labelsOn);
  boot("");
  try { await startDuckDB(); } catch (e) { $("pullStatus").textContent = `DuckDB did not start: ${e.message}`; return; }
  map.on("moveend", schedule);
  map.on("resize", () => { pad(); schedule(); });
  schedule();
  window.__demo = { map, years, get states() { return stateLines && { rings: stateLines.rings, points: stateLines.points }; }, sql: async (t) => (await conn.query(t)).toArray().map((r) => r.toJSON()), get loaded() { return loadedYears; }, get points() { return points; }, get gen() { return gen; } };
});
