# `floorjson.html` — floor JSON viewer & exporter

## What it does

A single static page for **inspecting a floor JSON visually** and downloading a
reduced copy of it. It renders one floor's raw DXF-extracted JSON (shapes, arcs,
circles, ellipses, text labels) on the MapLibre basemap at the floor's registered
placement, with per-layer visibility, a metadata dump, and two export buttons
that run the shared **size-reduction pipeline**.

No backend, no build step, no `localStorage`: the page is served from `src/`
alongside the rest of the site and reads the same `buildings-config.json` and
floor JSONs the app uses.

## Using it

1. Open `floorjson.html` (e.g. `https://uaa-campus-map.net/floorjson.html`, or
   under a branch subpath such as `/minimal-nav/floorjson.html`). It loads
   `buildings-config.json`, lists every registered building/floor, and opens
   the first floor.
2. Pick a **building** and **floor** in the left panel, or **drop / choose any
   floor JSON file**.
   - A file that matches a registered building/floor (by `building_code` /
     `ID` and `level`) is drawn at that floor's real placement.
   - An unregistered file is drawn at a synthetic campus anchor so its geometry
     is still visible.
3. The plan draws at once:
   - **shapes** — all five item ops in the corpus are flattened to lines:
     `line`, `polyline` (honouring `item.closed` or the shape's `closed`),
     `arc` (rotation/angle span, 0° = full circle), `circle`, and `ellipse`
     (major-axis vector + ratio, rotated with the axis). All lines are drawn
     **plain black** — the per-shape `stroke` RGB is not used.
   - **labels** — every `text_lines` entry as a symbol at its DXF position, its
     size scaled from the DXF `size`.
   - **click a shape** for a popup with its layer, op and bbox.
4. **Layers** — a checklist of every layer present in the loaded JSON with
   shape/label counts; check/uncheck to show/hide that layer's lines and
   labels; **all** / **none** buttons; swatches are black.
5. **File data** — a metadata table of every top-level field of the JSON
   (`building_code`, `ID`, `building_name`, `level`, `page_size`, `origin`,
   `rotation`, `likely_scanned`, `likely_vector_text`, `shape_count`,
   `shapes_filtered`, `shapes_dashed_dropped`, `unsupported_entity_types`,
   `source`, `page`, `format`, …) plus live counts: actual shapes with op
   breakdown, actual text lines, layer count, file size, and the source URL or
   filename.
6. **fit** / **clear** — zoom to the drawn plan; discard a dropped file and go
   back to the config floor.

## Export & size reduction

Both export buttons run **one shared pipeline** (`exportFloorJson`), so every
reduction tweak applies to both:

```
prepareFloorForExport(data)   // structural transforms
  →  stringifyExport(value)   // canonical minified JSON.stringify (no indentation)
```

Current `prepareFloorForExport` steps:

1. **Remove unused per-shape fields** — `stroke` (RGB tuple; only the viewer
   used it, and it now draws black), `fill` and `width` (always `null` in the
   data), and `wall_fix` (a one-off extractor flag). None is read by the
   production app.
2. **Drop shapes on layers the production app never reads** — `PROD_LAYER_WHITELIST`
   (case-insensitive):

   | purpose | layer names |
   |---|---|
   | walls (`isWallLayer`, `navGraphInputs`, `doorwaysFromShapes`) | `wall`, `walls`, `window`, `windows`, `glass`, `counters`, `new-walls` |
   | door leaves (`isDoorLayer`) | `door`, `doors` |
   | portals (`PORTAL_LAYERS` in `campus.mjs`) | `elevator`, `elevators`, `stair`, `stairs` |
   | flood envelope (`FLOOD_NAMES` in `campus.mjs`) | `panels`, `partition`, `partitions` |

   Everything else (furniture, fixtures, columns, grids, annotations, `0`,
   `fp-*`, …) is dropped. `text_lines` are kept in full.

Buttons:

- **export** — downloads the currently displayed floor JSON under its own
  filename (`AS124-02.json`, or the dropped file's name), pipeline applied.
- **export all json** — walks every building/floor in `buildings-config.json`,
  fetches and exports each with the same pipeline, and downloads one zip
  (`oropendula-floors-<stamp>.zip`) containing all floor JSONs plus a minified
  `buildings-config.json` (relative URLs). Failed floors are counted and
  reported in the status line.

## Why it exists

Before branch minification the raw floor JSONs were ~54.6 MB across 79 floors
(~3.5 MB gzipped): most of each file was per-shape wrapper schema (`bbox`,
`stroke`, `fill`, `width`, `closed`, `items`/`op`) and layers the app never
reads. The **currently shipped** files are already minified/redacted production
exports: together they are ~15.7 MB JSON / ~1.9 MB gzip, with shapes containing
only `bbox`, `closed`, `layer` and `items` and only whitelisted layers kept.
This page is the workbench for shrinking them safely: it shows what is actually
in a floor file, makes the redaction steps visible, and exports the result
through a single pipeline that can grow (whitespace removal, layer whitelist,
future coordinate rounding / schema compaction) without the single floor and
campus exports ever diverging.

The same unused-field stripping and layer whitelist are mirrored in the
production predicates in `campus.mjs` (`isWallLayer`, `isDoorLayer`,
`PORTAL_LAYERS`, `CLEAR_NAMES`/`FLOOD_NAMES`) and `doorways.mjs`, so an export
never drops a layer the app reads and never leaves one it doesn't.

## Internals (what to know before changing it)

- Imports only `maplibre-gl.mjs`, `geo.mjs` (`makeToLL`), and `zip.mjs`
  (`makeZip`); all URLs are relative (`./style.json`, `./maplibre-gl-worker.mjs`,
  the floor URLs from `buildings-config.json` stripped of any leading `/`).
- Two GeoJSON sources: `fj-shapes` (a line layer, black) and `fj-labels`
  (a symbol layer, `Noto Sans Medium`); the layer checklist applies an `any`
  filter on the feature's `l` (layer name) to both.
- Geometry flattening (`itemPoints`) is validated against the stored `bbox` of
  every real item — all five ops match.
- The export pipeline (`prepareFloorForExport`, `stringifyExport`,
  `exportFloorJson`, `PROD_LAYER_WHITELIST`, `isProdLayer`) and `exportCurrent`
  / `exportAll` are exposed on `window.floorJsonViewer` for console debugging.
- The page is **view + export only** right now: no editing of geometry, portals
  or placement. Editing lives in `import-v2.html`.
