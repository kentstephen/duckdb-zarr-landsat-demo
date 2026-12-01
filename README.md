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
4. The NDVI change picture puts a second query in the box, the map query. A
   slider with two handles sets a change window, 2000 to 2025 by default. The
   query returns `lat, lon` and one value per pixel: NDVI around the window's
   to-end minus NDVI around its from-end, each end the median of three years
   (a window shorter than six years compares its two single years). The result
   is painted over the imagery as a grid, orange for decline and blue for
   gain, on a scale symmetric about zero set from the view's 2nd and 98th
   percentiles. The years the query reads load first. The chart keeps running
   the chart query and shades the two ends of the window.
   The change view has a window, not a year, so the year controls are hidden
   while it is up. Clicking a point on the chart leaves it and shows that year
   in true color.
5. The box takes any query, and the shape of the result decides where it goes.
   Whatever it returns is printed as a table (row count and the first 50 rows).
   Two numeric columns are also plotted. A result that starts with `lat, lon`
   is drawn on the map: with a third numeric column the pixels are colored by
   it, and with only `lat, lon` they are highlighted in one color.

The level is the finest one that keeps the box under about 150,000 pixels per
year (`?budget=` changes it), so the local table stays near 4 million rows at
most. Queries over the local table run in tens of milliseconds, including the
per-pixel `GROUP BY lat, lon` over all 26 years (43 to 275 ms measured).

The load is the slow part, and it is bandwidth. In a headless Chromium test with
an empty cache, the opening view at 1357 x 769 (120 m pixels, about 81,000 per
year, 2.1 million rows) downloaded 838 MB and took 34 to 44 s for all 26 years;
the first year landed in 3 to 4 s and the NDVI change picture first painted at
about 11 s. Nearly all of that is DuckDB: the store is sharded, and the
extension reads each shard the box touches whole (26 years of two bands, 14 to
17 MB each), where the imagery reader fetches only the inner chunks it needs
(15 MB for six bands). A change to duckdb-zarr that reads only the touched inner
chunks is proposed in
[xqlsystems/duckdb-zarr#83](https://github.com/xqlsystems/duckdb-zarr/pull/83).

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

Keys: `[` and `]` step the year, `B` blinks between the most recent and the
earliest year, `-` `=` move the start of the change window and `_` `+` its end, `F` is full screen, `L` turns the place labels on
and off.

URL parameters: `lng`, `lat`, `zoom`, `year`, `labels=0`, `budget`, `src` (another copy of the
pyramid), `states` (another boundary Parquet file), `basemap` (a MapLibre style URL).

## Sources

- Dataset: https://source.coop/kentstephen/landsat-mosaics-new-england (CC0-1.0).
  USGS Landsat Collection 2 Level-2 via the Microsoft Planetary Computer.
- duckdb-zarr geoscience guide: https://xql.systems/duckdb-zarr/examples/geoscience/

Built with DuckDB-Wasm, duckdb-zarr, deck.gl, deck.gl-zarr, zarrita, GeoArrow
deck.gl layers, hyparquet and MapLibre.
