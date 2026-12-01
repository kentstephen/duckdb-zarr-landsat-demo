// Two readers of one Zarr pyramid. deck.gl-zarr draws the imagery from the
// chunks; DuckDB-Wasm with the zarr extension pulls the box on screen into a
// local table, one year at a time, and SQL over that table feeds the chart
// and, in the NDVI change picture, a per-pixel grid painted on the map.
import maplibregl from "maplibre-gl";
import { MapboxOverlay } from "@deck.gl/mapbox";
import { BitmapLayer } from "@deck.gl/layers";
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
// NDVI change ramp: orange is decline, blue is gain, near-white is no change.
// The orange end stays lighter than the blue end, so the two also differ in lightness.
const DIVERGE = ["#d9690a", "#ee8d22", "#fdb863", "#fee0b6", "#f7f7f7", "#d1e5f0", "#92c5de", "#4393c3", "#134f93"];
const END = 3; // years at each end of the change window that stand for that end (their median)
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
let year = Number(q.get("year")) || years[0]; if (!years.includes(year)) year = years[0]; // opens on the first year
let mode = 1; // imagery: 0 NDVI, 1 true color, 2 false color
let change = false; // the NDVI change picture: SQL's per-pixel answer drawn over the imagery
let heat = null;    // { canvas, bounds, n, ms } from the last map query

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
// the map query's answer: one texel per pixel of the local table, drawn as is
const heatLayer = () => change && heat && new BitmapLayer({
  id: "ndvi-change", image: heat.canvas, bounds: heat.bounds, pickable: false, beforeId,
  textureParameters: { minFilter: "nearest", magFilter: "nearest", mipmapFilter: "none" },
});
const layers = () => [makeLayer(), heatLayer(), statesLayer()].filter(Boolean);

// ---- the map: fills the window, opens on the working forest west of Millinocket ----
const map = new maplibregl.Map({
  container: "map", style: q.get("basemap") || "https://tiles.openfreemap.org/styles/positron",
  center: [Number(q.get("lng") ?? -68.7574), Number(q.get("lat") ?? 45.8565)], zoom: Number(q.get("zoom") ?? 10.73), minZoom: 4.5, maxZoom: 15,
  attributionControl: false,
});
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: "Landsat: USGS, via Planetary Computer" }), "bottom-left");
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-left");
let overlay;
const rerender = () => overlay?.setProps({ layers: layers() });
function mountOverlay() {
  overlay = new MapboxOverlay({ interleaved: true, layers: layers() });
  map.addControl(overlay);
}
// MapLibre owns the canvas and resizes it. luma's record of the default
// framebuffer keeps the size the canvas had when deck attached, and deck clips
// every layer to it, so after a resize (full screen included) the imagery stops
// short of the new edges. Tell luma the new size each time the map resizes.
function syncDeckSize() {
  const cc = overlay?._deck?.device?.canvasContext, c = map.getCanvas();
  cc?._framebuffer?.resize([c.width, c.height]);
  map.triggerRepaint();
}
let sizeTimer;
const onSize = () => { syncDeckSize(); clearTimeout(sizeTimer); sizeTimer = setTimeout(schedule, 200); };
map.on("error", (e) => boot(`Map error: ${e?.error?.message || e}`));

// ---- the panel: open by default. The map is padded once, at the start, so the opening view sits in
// the clear part; showing or hiding the panel afterwards leaves the map where it is. ----
const panel = $("panel");
const wide = () => matchMedia("(min-width: 821px)").matches;
function pad() {
  const open = !panel.hidden, r = panel.getBoundingClientRect();
  map.setPadding(open ? (wide() ? { right: r.width + 14, bottom: 0 } : { right: 0, bottom: r.height + 10 }) : { right: 0, bottom: 0 });
}
function setPanel(open) { panel.hidden = !open; $("panelOpen").hidden = open; schedule(); }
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
// blink: jump to the most recent year, and from there to the earliest, back and forth
const blink = () => setYear(year === years[years.length - 1] ? years[0] : years[years.length - 1]);
$("blinkBtn").addEventListener("click", blink);
$("yearPrev").addEventListener("click", () => stepYear(-1));
$("yearNext").addEventListener("click", () => stepYear(1));
// the card folds down to the year, the picture's name and its key
const card = $("card");
$("cardToggle").addEventListener("click", () => { const min = card.classList.toggle("min"); for (const a of ["aria-label", "title"]) $("cardToggle").setAttribute(a, min ? "Expand" : "Collapse"); $("cardToggle").setAttribute("aria-expanded", String(!min)); });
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
document.addEventListener("fullscreenchange", () => map.resize());
document.addEventListener("keydown", (e) => {
  if (["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) || e.metaKey || e.ctrlKey) return;
  if (!change && (e.key === "[" || e.key === "]")) stepYear(e.key === "]" ? 1 : -1);
  if (!change && (e.key === "b" || e.key === "B")) blink();
  // the change window: - and = move its from-end, _ and + its to-end
  if (change && "-=_+".includes(e.key)) { const el = e.key === "-" || e.key === "=" ? earlyEl : recentEl; el.value = Number(el.value) + (e.key === "=" || e.key === "+" ? 1 : -1); el.dispatchEvent(new Event("input")); }
  if (e.key === "f" || e.key === "F") toggleFull();
  if (e.key === "l" || e.key === "L") setLabels(!labelsOn);
});
const modeButtons = [$("mColor"), $("mNdvi"), $("mFalse"), $("mChange")];
$("ndviRamp").style.background = `linear-gradient(90deg, ${BAMAKO.join(", ")})`;
$("ndviLo").textContent = `${CLIM[0]} or less`; $("ndviHi").textContent = `${CLIM[1]} or more`;
// 3 is NDVI change: the imagery stays as it was underneath, and the SQL box shows the map query
function setMode(m) {
  change = m === 3; if (!change) mode = m;
  $("ndviKey").hidden = m !== 0; $("changeKey").hidden = !change;
  card.classList.toggle("change", change); // the change view has a window, not a year: the year controls go away
  modeButtons.forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.mode) === m)));
  $("miniMode").textContent = modeButtons.find((b) => Number(b.dataset.mode) === m).textContent;
  setTab(change ? "map" : "chart");
  rerender(); drawChart();
  if (change) return paint();
}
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
let tableGrid = null, paintedGen = -1; const loadedSet = new Set();
function schedule() {
  if (!conn) return;
  clearTimeout(timer);
  timer = setTimeout(() => { const g = ++gen; chain = chain.then(() => load(g)).catch((e) => { $("pullStatus").textContent = `Could not load: ${e.message}`; }); }, 350);
}
async function load(g) {
  if (g !== gen) return;
  const box = viewBox();
  loadedYears = 0; loadedSet.clear(); points = []; $("prog").style.width = "0";
  if (!box) { $("pullStatus").textContent = "The view is outside the data."; $("pullMeta").textContent = ""; drawChart(); return; }
  const { l, px } = pickLevel(box);
  $("pullMeta").textContent = `${grid[l].meters} m pixels, about ${px.toLocaleString()} per year`;
  await conn.query("CREATE OR REPLACE TABLE viewport (year INTEGER, lat DOUBLE, lon DOUBLE, red DOUBLE, nir DOUBLE)");
  tableGrid = grid[l];
  const t0 = performance.now();
  let rows = 0;
  // newest first; in the NDVI change picture the years it compares go ahead of the rest, so the map can paint early
  const need = change ? windowYears() : [], newest = [...years].reverse();
  for (const y of [...newest.filter((v) => need.includes(v)), ...newest.filter((v) => !need.includes(v))]) {
    if (g !== gen) return;
    showPull(y, l, box);
    $("pullStatus").textContent = `Reading ${y} from the store. ${loadedYears} of ${years.length} years in.`;
    await conn.query(pullSql(y, l, box));
    if (g !== gen) return;
    loadedYears++; loadedSet.add(y);
    $("prog").style.width = `${(100 * loadedYears / years.length).toFixed(1)}%`;
    await ask();
    // the map query paints as soon as the years it compares are in
    if (change && paintedGen !== g && windowYears().every((v) => loadedSet.has(v))) { paintedGen = g; await paint(); }
  }
  if (g === gen && change) await paint();
  if (g === gen) await printOut();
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
// The map query: one value per pixel. One slider with two handles sets the change
// window, from one year to another, the whole run by default. The change is NDVI
// around the window's to-end minus NDVI around its from-end. Each end is the
// median of three years, so one hazy or dry composite does not read as change;
// a window too short to hold both ends compares its two single years.
const earlyEl = $("early"), recentEl = $("recent");
for (const el of [earlyEl, recentEl]) { el.min = 0; el.max = years.length - 1; }
earlyEl.value = 0; recentEl.value = years.length - 1;
const windows = () => {
  const i = Number(earlyEl.value), j = Number(recentEl.value), k = j - i + 1 >= 2 * END ? END : 1;
  return { from: [years[i], years[i + k - 1]], to: [years[j - k + 1], years[j]], k };
};
const windowYears = () => { const w = windows(); return years.filter((y) => (y >= w.from[0] && y <= w.from[1]) || (y >= w.to[0] && y <= w.to[1])); };
function changeSql() {
  const w = windows(), span = ([a, b]) => (a === b ? `year = ${a}` : `year BETWEEN ${a} AND ${b}`);
  return `-- NDVI change across the window ${w.from[0]} to ${w.to[1]}:
-- ${w.k > 1 ? `its last ${w.k} years minus its first ${w.k}, each end a median.` : `${w.to[1]} minus ${w.from[0]}.`}
-- The slider on the left writes the years.
SELECT lat, lon,
       median(ndvi) FILTER (WHERE ${span(w.to)})
     - median(ndvi) FILTER (WHERE ${span(w.from)}) AS ndvi_change
FROM (SELECT year, lat, lon,
             (nir - red) / NULLIF(nir + red, 0) AS ndvi
      FROM viewport)
GROUP BY lat, lon;`;
}
// the box holds one of two queries: the chart's, or the map's
const sqls = { chart: PRESETS.mean, map: changeSql() };
let tab = "chart";
const askEl = $("askSql");
askEl.value = sqls.chart;
askEl.addEventListener("input", () => { sqls[tab] = askEl.value; });
const tabButtons = [$("tabChart"), $("tabMap")];
function setTab(t) {
  tab = t; askEl.value = sqls[t];
  tabButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tab === t)));
  $("presets").hidden = t !== "chart"; $("mapNote").hidden = t !== "map";
  if (loadedYears) printOut();
}
tabButtons.forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
let sliderTimer;
function showWindows() {
  const w = windows();
  $("spanOut").textContent = `${w.from[0]} to ${w.to[1]}`;
  // the track is filled between the two handles, the way the year slider is filled up to its one
  const pc = (el) => (100 * Number(el.value)) / (years.length - 1);
  $("spanFill").style.left = `${pc(earlyEl).toFixed(2)}%`; $("spanFill").style.right = `${(100 - pc(recentEl)).toFixed(2)}%`;
}
for (const el of [earlyEl, recentEl]) el.addEventListener("input", () => {
  if (el === earlyEl) earlyEl.value = Math.min(Number(earlyEl.value), Number(recentEl.value) - 1);
  else recentEl.value = Math.max(Number(recentEl.value), Number(earlyEl.value) + 1);
  showWindows(); sqls.map = changeSql(); if (tab === "map") askEl.value = sqls.map;
  drawChart(); clearTimeout(sliderTimer); sliderTimer = setTimeout(paint, 200);
});
showWindows();

const qi = (c) => `"${c.replaceAll('"', '""')}"`;
// 256 colors along a ramp
const lutOf = (stops) => {
  const rgb = stops.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))), out = new Uint8Array(256 * 3);
  for (let k = 0; k < 256; k++) {
    const t = (k / 255) * (rgb.length - 1), i = Math.min(Math.floor(t), rgb.length - 2), f = t - i;
    for (let c = 0; c < 3; c++) out[k * 3 + c] = Math.round(rgb[i][c] + (rgb[i + 1][c] - rgb[i][c]) * f);
  }
  return out;
};
const DIV_LUT = lutOf(DIVERGE), SEQ_LUT = lutOf(BAMAKO), FLAG = [255, 209, 102];
// Rows of (lat, lon, value) on the table's pixel grid become an image. The rows
// of the image are spaced evenly in Web Mercator, which is how the map
// stretches it, so each one looks up the pixel row at its own latitude.
// With no values (v is null) every row is drawn in one highlight color.
function heatCanvas(lat, lon, v, g, sc) {
  let w = Infinity, e = -Infinity, s = Infinity, n = -Infinity;
  for (let i = 0; i < lat.length; i++) { if (lon[i] < w) w = lon[i]; if (lon[i] > e) e = lon[i]; if (lat[i] < s) s = lat[i]; if (lat[i] > n) n = lat[i]; }
  const nx = Math.round((e - w) / g.dx) + 1, ny = Math.round((n - s) / g.dy) + 1;
  const src = new Float32Array(nx * ny).fill(NaN);
  for (let i = 0; i < lat.length; i++) src[Math.round((n - lat[i]) / g.dy) * nx + Math.round((lon[i] - w) / g.dx)] = v ? v[i] : 1;
  const N = n + g.dy / 2, S = s - g.dy / 2;
  const merc = (d) => Math.log(Math.tan(Math.PI / 4 + (d * Math.PI) / 360));
  const mN = merc(N), mS = merc(S);
  const img = new ImageData(nx, ny), px = img.data;
  for (let r = 0; r < ny; r++) {
    const latR = ((2 * Math.atan(Math.exp(mN + ((r + 0.5) / ny) * (mS - mN))) - Math.PI / 2) * 180) / Math.PI;
    const sr = Math.min(ny - 1, Math.max(0, Math.floor((N - latR) / g.dy)));
    for (let c = 0; c < nx; c++) {
      const val = src[sr * nx + c];
      if (Number.isNaN(val)) continue;
      const o = (r * nx + c) * 4;
      if (!v) { px[o] = FLAG[0]; px[o + 1] = FLAG[1]; px[o + 2] = FLAG[2]; px[o + 3] = 255; continue; }
      const k = Math.round(Math.min(1, Math.max(0, (val - sc.lo) / (sc.hi - sc.lo))) * 255) * 3;
      px[o] = sc.lut[k]; px[o + 1] = sc.lut[k + 1]; px[o + 2] = sc.lut[k + 2]; px[o + 3] = 255;
    }
  }
  const canvas = document.createElement("canvas"); canvas.width = nx; canvas.height = ny;
  canvas.getContext("2d").putImageData(img, 0, 0);
  return { canvas, bounds: [w - g.dx / 2, S, e + g.dx / 2, N] };
}
// How a value column is colored: stretched over this view's 2nd to 98th
// percentiles. With both signs it is symmetric about zero, orange below and
// blue above; otherwise dark to light.
function scaleFor(name, v) {
  const sorted = Float32Array.from(v).sort(), at = (f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
  const lo = at(0.02), hi = at(0.98);
  if (lo < 0 && hi > 0) { const m = Math.max(-lo, hi, 0.02); return { kind: "div", lut: DIV_LUT, lo: -m, hi: m }; }
  return { kind: "seq", lut: SEQ_LUT, lo, hi: hi > lo ? hi : lo + 1e-6 };
}
const sig = (x) => String(+x.toPrecision(3));
function showKey(sc, name, n) {
  const flag = !sc;
  $("changeRamp").style.background = flag ? `rgb(${FLAG.join(",")})` : `linear-gradient(90deg, ${(sc.kind === "div" ? DIVERGE : BAMAKO).join(", ")})`;
  $("changeLo").textContent = flag ? "" : `${sig(sc.lo)} or less`; $("changeHi").textContent = flag ? "" : `${sc.hi > 0 && sc.kind === "div" ? "+" : ""}${sig(sc.hi)} or more`;
  $("changeName").textContent = flag ? `${n.toLocaleString()} pixels the query returned` : name;
  $("changeEnds").hidden = flag || sc.kind !== "div" || name.toLowerCase() !== "ndvi_change";
}
$("changeRamp").style.background = `linear-gradient(90deg, ${DIVERGE.join(", ")})`; // until the first paint sets the numbers
const clean = (t) => t.trim().replace(/;\s*$/, "");
const describe = async (sql) => (await conn.query(`DESCRIBE (${sql}\n)`)).toArray().map((r) => ({ name: r.column_name, type: String(r.column_type) }));
const isNum = (c) => /INT|DOUBLE|FLOAT|DECIMAL|REAL/.test(c.type);
const isMapShape = (cols) => cols.length >= 2 && cols[0].name.toLowerCase() === "lat" && cols[1].name.toLowerCase() === "lon";
const showErr = (el, e) => { el.textContent = String(e.message || e).split("\n").slice(0, 4).join("\n"); el.hidden = false; };

// Run the map query and draw its answer. The first two columns are lat and lon.
// A third numeric column is painted as color; without one the pixels are highlighted.
async function paint() {
  if (!conn || !tableGrid || !change) return;
  const g = gen, tg = tableGrid, st = $("mapStatus"), err = $("mapErr");
  const sql = clean(sqls.map);
  try {
    const t = performance.now();
    const cols = await describe(sql);
    if (cols.length < 2) throw new Error("The map query needs lat and lon as its first two columns.");
    const val = cols[2] && isNum(cols[2]) ? cols[2] : null;
    const res = await conn.query(val
      ? `SELECT ${qi(cols[0].name)}::DOUBLE AS lat, ${qi(cols[1].name)}::DOUBLE AS lon, ${qi(val.name)}::FLOAT AS v FROM (${sql}\n) WHERE ${qi(val.name)} IS NOT NULL`
      : `SELECT DISTINCT ${qi(cols[0].name)}::DOUBLE AS lat, ${qi(cols[1].name)}::DOUBLE AS lon FROM (${sql}\n)`);
    const ms = Math.max(1, Math.round(performance.now() - t));
    if (g !== gen) return; // the table was replaced while this ran
    err.hidden = true;
    if (res.numRows) {
      const v = val ? res.getChild("v").toArray() : null, sc = val ? scaleFor(val.name, v) : null;
      heat = { ...heatCanvas(res.getChild("lat").toArray(), res.getChild("lon").toArray(), v, tg, sc), n: res.numRows, ms, kind: sc ? sc.kind : "flag" };
      showKey(sc, val?.name, res.numRows);
      st.textContent = val ? `Painted ${res.numRows.toLocaleString()} pixels of ${val.name}. The map query ran in ${ms} ms.` : `Highlighted ${res.numRows.toLocaleString()} pixels. The map query ran in ${ms} ms.`;
    } else if (loadedYears < years.length) {
      st.textContent = "The map draws once the years the query reads are loaded.";
    } else { heat = null; st.textContent = "The map query returned no pixels."; }
  } catch (e) { showErr(err, e); st.textContent = ""; }
  rerender();
}

// The chart query. Two numeric columns are plotted. A result that starts with
// lat, lon belongs on the map, so it moves to the map query and is drawn there.
// Anything else is only printed.
let points = [], yName = "", xName = "", plottable = true, lastChart = PRESETS.mean;
async function ask() {
  const sql = clean(sqls.chart);
  const err = $("askErr");
  try {
    const t = performance.now();
    const cols = await describe(sql);
    if (isMapShape(cols)) { sqls.map = sqls.chart; sqls.chart = lastChart; err.hidden = true; setMode(3); return ask(); }
    plottable = cols.length >= 2 && isNum(cols[0]) && isNum(cols[1]);
    if (plottable) {
      const res = await conn.query(`SELECT ${qi(cols[0].name)}::DOUBLE AS x, ${qi(cols[1].name)}::DOUBLE AS y FROM (${sql}\n) ORDER BY 1`);
      points = res.toArray().map((r) => ({ x: r.x, y: r.y })).filter((p) => p.x != null && p.y != null && Number.isFinite(p.y));
      [xName, yName] = [cols[0].name, cols[1].name]; lastChart = sqls.chart;
    } else points = [];
    $("askMeta").textContent = `ran in ${Math.max(1, Math.round(performance.now() - t))} ms`;
    err.hidden = true;
  } catch (e) { showErr(err, e); $("askMeta").textContent = ""; }
  drawChart();
}
// Print what the query in the box returns: the row count and the first rows.
const PRINT = 50;
const cell = (v) => v == null ? "null" : typeof v === "number" ? (Number.isInteger(v) ? String(v) : String(+v.toPrecision(6))) : esc(String(v));
async function printOut() {
  const el = $("out"), sql = clean(sqls[tab]);
  if (!conn || !sql) return;
  try {
    const n = Number((await conn.query(`SELECT count(*) AS n FROM (${sql}\n)`)).toArray()[0].n);
    const res = await conn.query(`SELECT * FROM (${sql}\n) LIMIT ${PRINT}`);
    const names = res.schema.fields.map((f) => f.name);
    $("outMeta").textContent = `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}${n > PRINT ? `, first ${PRINT} shown` : ""}`;
    $("outTable").innerHTML = `<thead><tr>${names.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${res.toArray().map((r) => `<tr>${names.map((c) => `<td>${cell(r[c])}</td>`).join("")}</tr>`).join("")}</tbody>`;
    el.hidden = false;
  } catch { el.hidden = true; }
}
// Run runs whichever query is in the box; running the map query turns the map picture on
const runTab = async () => { await (tab === "chart" ? ask() : change ? paint() : setMode(3)); await printOut(); };
$("run").addEventListener("click", runTab);
askEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runTab(); } });
document.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => { sqls.chart = PRESETS[b.dataset.preset]; setTab("chart"); runTab(); }));


// ---- step 3: the chart ----
const fmt = (v) => Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3);
function drawChart() {
  const el = $("chart");
  $("chartMeta").textContent = points.length ? esc(yName) : "";
  if (!points.length) { el.innerHTML = `<p class="empty">${!loadedYears ? "Waiting for the first year." : plottable ? "The query returned no rows to plot." : "Nothing to plot: the chart takes two numeric columns. The rows are printed in step 2."}</p>`; $("readout").textContent = ""; return; }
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
  const pts = points.map((p) => `<circle class="pt ${!change && p.x === year ? "now" : ""}" cx="${xs(p.x).toFixed(1)}" cy="${ys(p.y).toFixed(1)}" r="3.5"></circle>`).join("");
  // in the NDVI change picture, the two spans of years the map compares
  const half = (W - padL - padR) / Math.max(x1 - x0, 1) / 2;
  const bands = change && isYears ? Object.entries(windows()).filter(([k]) => k !== "k").map(([k, [a, b]]) => `<rect class="band" x="${(xs(a) - half).toFixed(1)}" y="${padT}" width="${(xs(b) - xs(a) + 2 * half).toFixed(1)}" height="${H - padT - padB}"></rect><text x="${((xs(a) + xs(b)) / 2).toFixed(1)}" y="${padT + 11}" text-anchor="middle">${k}</text>`).join("") : "";
  const now = isYears && !change ? `<line class="now-line" x1="${xs(year).toFixed(1)}" x2="${xs(year).toFixed(1)}" y1="${padT}" y2="${H - padB}"></line>` : "";
  el.innerHTML = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(yName)} by ${esc(xName)}">
    ${bands}${grid_}${now}<path class="line" d="${path}"></path>${pts}
    <line class="cursor" id="cursor" x1="0" x2="0" y1="${padT}" y2="${H - padB}" visibility="hidden"></line>
    <text x="${padL}" y="${H - 5}">${fmt(x0).replace(/\.0+$/, "")}</text><text x="${W - padR}" y="${H - 5}" text-anchor="end">${fmt(x1).replace(/\.0+$/, "")}</text>
    <rect class="hit" x="0" y="0" width="${W}" height="${H}"></rect></svg>`;
  const svg = el.querySelector("svg"), cursor = $("cursor");
  const near = (ev) => { const b = svg.getBoundingClientRect(), x = ((ev.clientX - b.left) / b.width) * W; return points.reduce((a, p) => Math.abs(xs(p.x) - x) < Math.abs(xs(a.x) - x) ? p : a); };
  const say = (p) => { $("readout").innerHTML = p ? `<span class="k">${esc(xName)}</span> ${p.x} &nbsp; <span class="k">${esc(yName)}</span> ${fmt(p.y)}` : ""; };
  svg.addEventListener("pointermove", (ev) => { const p = near(ev); cursor.setAttribute("x1", xs(p.x)); cursor.setAttribute("x2", xs(p.x)); cursor.setAttribute("visibility", "visible"); say(p); });
  const rest = () => say(change ? null : points.find((p) => p.x === year));
  svg.addEventListener("pointerleave", () => { cursor.setAttribute("visibility", "hidden"); rest(); });
  // a click on a point shows that year; from the change view that means leaving it for true color
  if (isYears) svg.addEventListener("click", (ev) => { const y = near(ev).x; if (change) setMode(1); setYear(y); });
  rest();
}

// ---- go ----
map.on("load", async () => {
  beforeId = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  mountOverlay();
  loadStates().then(rerender).catch((e) => console.warn(`State lines did not load: ${e.message}`));
  pad();
  setLabels(labelsOn);
  boot("");
  try { await startDuckDB(); } catch (e) { $("pullStatus").textContent = `DuckDB did not start: ${e.message}`; return; }
  map.on("moveend", schedule);
  map.on("resize", onSize);
  schedule();
  window.__demo = { map, years, get overlay() { return overlay; }, rerender, get states() { return stateLines && { rings: stateLines.rings, points: stateLines.points }; }, sql: async (t) => (await conn.query(t)).toArray().map((r) => r.toJSON()), get loaded() { return loadedYears; }, get points() { return points; }, get gen() { return gen; }, get heat() { return heat && { n: heat.n, ms: heat.ms, w: heat.canvas.width, h: heat.canvas.height, bounds: heat.bounds }; } };
});
