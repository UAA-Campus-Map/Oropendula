# Tooling — workers, generators, and the test suite

These files are **not** part of the app's main runtime path, except the workers
the app spawns (`navgraph-worker.mjs`), `navgraph-bundle-runtime.mjs` (imported
by `app.html`), and `navgraph-bundle-worker.mjs` (spawned by the import tool).
They exist to build data, move work off the main thread, or verify behaviour.

## Web Workers

### `navgraph-worker.mjs`
Runs the expensive, serializable half of `navgraph.mjs` off the render thread.
Message protocol: `{ id, walls, doors }` in → `{ id, state }` out (the blocked
raster buffer is **transferred**, not copied), or `{ id, error }`. The main
thread rehydrates the query closures with `graphFromState(state)`. This is what
keeps boot responsive while floors are rasterised (~0.1–1.2 s each on desktop).
`app.html` spawns it lazily only when a cached bundle is missing/stale, so a
healthy bundle boot never creates the worker.

### `basis-worker.mjs`
Test-only (`smoke.mjs`). Builds **one floor's basis** on a worker thread: parse
the building JSON, derive the wall/door geometry, compute `graphInputHash` and
**validate the cached navGraph bundle's `sourceHash`**, and produce the floor's
portal set (fresh `extractPortals` for the `portals` category or whenever the
floor config has no cached portals, else the config cache). It returns the
decoded bundle floor when the hash matches (the main thread rehydrates with
`makeBundleGraph`) or the raw inputs to build on-device when it does not.
Everything in/out is structured-cloneable.

### `navgraph-bundle-worker.mjs`
Import-tool worker. Message protocol is roughly
`{ id, floorId, walls, doors, sourceHash, mask }` in →
`{ id, block, meta }`/`{ id, error }` out. It calls
`buildGraphState(walls, doors, { mask })` (the walkable flood mask is baked into
the raster) and returns an encoded `navgraph-codec` floor
block; the block is transferred to the main thread. `import-v2.html` decodes the
blocks, computes `sameFloor` matrices via `computeSameFloorMatrices()`, appends
them with `appendSameFloor()`, and assembles the v2 per-building bundle. A
matrix failure leaves blocks without a matrix. v1 `import.html` and
`gen-navgraphs.mjs` do not append `sameFloor` data.

### `navgraph-bundle-runtime.mjs`
App-side helper. Converts one decoded bundle floor into a CSR-native
`graphFromState()` object (`makeBundleGraph(floor)`) without expanding nested
adjacency arrays or heading fields. Reverse CSR rows are built lazily per floor
on the first path query; distances are computed from node coordinates.

## Data generators

### `gen-navgraphs.mjs`
Generates every per-building navGraph bundle and adds a relative `graphUrl` to
`buildings-config.json`:

```sh
node gen-navgraphs.mjs              # all buildings; writes .nvg.gz + config
node gen-navgraphs.mjs --check      # measure only, writes nothing
node gen-navgraphs.mjs AS127 AS154  # selected buildings only
```

**Important:** the CLI does **not** apply the walkable flood mask and does
**not** append v2 `sameFloor` matrices; `import-v2.html` is the production
bundle generator that bakes both in. `--check` measures the unmasked/no-matrix
CLI output, not the shipped import-tool bundles. Regenerate through the import
tool after changing floor JSON, placement, or any graph input; the import tool
removes `graphUrl`, floor hashes and the building fingerprint when it detects
such an edit. Each bundle floor stores a `sourceHash` of its wall/door graph
inputs (`graphInputHash({lines, doors})`), and boot falls back to an on-device
build when that hash no longer matches the floor JSON's graph inputs. A
data-only refresh still needs regeneration for every building whose
wall/window geometry changed, and the JSON and `.nvg.gz` should be deployed
together.

### `gen-floor-catalog.mjs`
Regenerates `src/floor-catalog.json` from the private Extraction-Tool
`Data Extraction/Floor Data` folder:

```sh
node gen-floor-catalog.mjs "<Floor Data dir>"
```

The catalog is the snapshot `import-progress.html` compares against the
deployed `buildings-config.json` to report missing floors.

### `zip.mjs`
Tiny dependency-free ZIP writer used by the import tool's deploy diff,
`import-v2.html`'s all-navgraph-bundles zip, and `floorjson.html`'s export-all
JSON zip. Entries attempt DEFLATE via `CompressionStream` when available and
use per-entry `compress` (callers store already-compressed `.nvg.gz` entries
with `compress: false`); DEFLATE is kept only when it shrinks the entry, and
the writer falls back to ZIP STORE if deflate is unavailable.

### `navgraph-codec.test.mjs`
Codec and round-trip tests:

```sh
node --test navgraph-codec.test.mjs
```

Covers synthetic graphs, a multi-floor bundle, gzip, AS127-01 route and CSR
neighbour/weight parity (order-independent where face-sharing edges differ),
corrupt/truncated data, and the absence of heading-field state. It does **not**
yet cover the v2 `sameFloor` block / `appendSameFloor`.

### `gen-osm.mjs`
Precomputes the walkable OSM road network for the campus into `osm-paths.json`,
so the app does not re-decode the PMTiles archive on every load. It reads the
local `src/scak.pmtiles` archive (via `pmtiles-edit.mjs`), so patch edits and
building/bbox changes both land in the generated cache. Re-run whenever the
building set/campus bbox or the archive changes, then ship `osm-paths.json`.
The app falls back to a live decode when the cache is missing or does not cover
the bbox.

### `gen-portals.mjs`
Populates the portal cache **inside `buildings-config.json`** using
`extractPortals` + `cachePortals`. Run it whenever a floor JSON changes. Only DXF
positions are stored, so the cache is independent of a floor's placement and
never goes stale when a plan is re-aligned. If a wall layer changed, also
regenerate that building's `.nvg.gz` with `gen-navgraphs.mjs` (or the import
tool) and deploy the JSON and bundle together.

## `smoke.mjs` — the test suite

`node smoke.mjs [categories]`; no arguments runs everything. CLI flags include
`--list`, `-h` / `--help`. Categories:

```
align, walkability, pdr, corridor, arbiter, portals, router, osm, multifloor,
motion, magnetometer, autocal, anchorcal, doorways, roompin,
walkable, places
```

The fast subset that avoids the **shared real-floor corpus** (though `doorways`
builds AS121-02 and `roompin` builds its own three floor fixtures):

```
node smoke.mjs motion magnetometer pdr arbiter autocal anchorcal doorways roompin walkable places
```

(`places` reads the floor JSONs' room labels but builds no navGraph; see
`places.md`. `roompin` builds three real floors: AS121-02, AS162-02 and
AS101-02.)

The shared-corpus categories are `walkability`, `portals`, `router`, `osm`,
`multifloor` and `corridor`; `align`, `magnetometer` and `walkable` run
synthetically and load no floors (shared floor loads use `basis-worker`).

The shared floor load uses the **shipped navGraph bundles** (`graphUrl`, the
same `.nvg.gz` the app loads) instead of rasterising walls: each floor's
wall/door geometry is hashed with `graphInputHash` and the bundle is used only
when its `sourceHash` matches its wall/door graph inputs, so a stale cache is
rebuilt and **fails the gate** (`navGraph bundles decode` / `every navGraph
bundle matches its floor JSON`). Portals come from the config cache unless the
`portals` category needs fresh extraction (or a floor has no cached portals).
`SMOKE_NO_WORKERS=1` runs basis work inline instead of spawning
`basis-worker.mjs`. This cuts the load from ~16 s to ~2.5 s (routing groups) or
~7.6 s when fresh portals are extracted.

Why it is shaped this way: the suite **builds its campuses the way the app
does** — same registration math, same wall filter, same bundles, same portal
extraction — so a green test means the deployed app behaves the same. Timestamps
are **off by default**; `SMOKE_TIMING=1` prefixes every line with elapsed
seconds. `pdr` exercises the particle
filter on **synthetic corridors and turns** (no sensors); `autocal` synthesises
GPS walks; `router`/`multifloor` route the real campus, checking invariants like
"outdoor legs never cross a wall" and "all building pairs route".

When you add a feature, add a synthetic test that would fail without it (the
step-length mixture tests are a good template), and keep the fast subset fast.

## See also

- [`apps.md`](apps.md) — the HTML entry points.
- [`navgraph-bundles.md`](navgraph-bundles.md) — binary bundle format and codec/runtime API.
- [`navgraph.md`](navgraph.md), [`campus.md`](campus.md), [`osm.md`](osm.md).
