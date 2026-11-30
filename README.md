# duckdb-zarr Landsat demo

An interactive map over the New England leaf-on Landsat composites (2000 to 2025)
with two readers of the same public Zarr pyramid:

- **The picture** is drawn by deck.gl-zarr and zarrita, straight from the chunks.
- **The numbers** come from SQL. DuckDB-Wasm loads the
  [duckdb-zarr](https://github.com/xqlsystems/duckdb-zarr) extension and reads the
  box on screen with `read_zarr`, in the browser. There is no server.

The state lines are the dataset's own `supplemental/tiger_states.parquet` (Census
TIGER 2024), read with hyparquet and drawn as one GeoArrow batch by
`GeoArrowPathLayer`. They are not read through DuckDB: the DuckDB-Wasm build this
extension is pinned to has no Parquet extension published for it.

## How it works

1. The map writes the pyramid level, the year and the box on screen into a
   `read_zarr(... group_path := ..., bounds := ...)` statement. One statement runs
   per year, newest first, and each inserts into a local table named `viewport`.
   Moving the map starts again.
2. An editable query runs over `viewport`. It reruns as each year lands, and on
   Run or Cmd/Ctrl + Enter.
3. The first two columns of the result are plotted. Clicking a point shows that
   year on the map.

The level is the finest one that keeps the box under about 150,000 pixels per
year (`?budget=` changes it), so the local table stays near 4 million rows at
most. In a headless Chromium test the opening view (240 m pixels, 51,505 per
year) loaded all 26 years, 1.3 million rows, in 9.4 s, and queries over the
local table ran in 17 to 47 ms.

Live: https://kentstephen.github.io/duckdb-zarr-landsat-demo/

## The code

The app is two files:

- [`main.js`](https://github.com/kentstephen/duckdb-zarr-landsat-demo/blob/main/main.js):
  the map and imagery layer, the state lines, DuckDB-Wasm startup, the per-year
  `read_zarr` loader, the query runner and the chart.
- [`index.html`](https://github.com/kentstephen/duckdb-zarr-landsat-demo/blob/main/index.html):
  the page, the panel and the styles.

## Run locally

Requires Node.js 20.19+.

```sh
npm install
npm run dev
```

Opens on http://localhost:5174/.

## The extension build

`public/zarr.duckdb_extension.wasm` is the `wasm_eh` build of
[duckdb-zarr](https://github.com/xqlsystems/duckdb-zarr) from its CI run
40233921996 (artifact `zarr-v2.0.0-extension-wasm_eh`), unmodified, with its
Apache-2.0 license next to it in `public/LICENSE-duckdb-zarr.txt`.
`shasum -a 256 --check extension.sha256` verifies it. It is a development
build, not signed by DuckDB, so the page opens the database with
`allowUnsignedExtensions`. It is pinned together with
`@duckdb/duckdb-wasm` 1.33.1-dev110.0, the same pair the duckdb-zarr biology demo
uses; change one and the other has to change with it.

Keys: `[` and `]` step the year, `F` is full screen, `L` turns the place labels on
and off.

URL parameters: `lng`, `lat`, `zoom`, `year`, `labels=0`, `budget`, `src` (another copy of the
pyramid), `states` (another boundary Parquet file), `basemap` (a MapLibre style URL).

## Sources

- Dataset: https://source.coop/kentstephen/landsat-mosaics-new-england (CC0-1.0).
  USGS Landsat Collection 2 Level-2 via the Microsoft Planetary Computer.
- duckdb-zarr geoscience guide: https://xql.systems/duckdb-zarr/examples/geoscience/

Built with DuckDB-Wasm, duckdb-zarr, deck.gl, deck.gl-zarr, zarrita, GeoArrow
deck.gl layers, hyparquet and MapLibre.
