# Oropendula — Module Documentation

Instructive notes on each module in `src/`: **what it does**, **why we built it
that way**, and the **implementation details** (API, invariants, gotchas) you
need to change it safely.

Start with the monolith of hard-won context in [`src/agents.md`](../src/agents.md);
these pages expand it, one module at a time. This branch (`minimal-nav`) keeps
the module docs current with the branch code; where `app.html` differs from
`main`, `apps.md` describes the branch's two-point minimal-nav UI and marks the
retained live-navigation code as hidden/dormant.

## Canonical site

Production is served at **https://uaa-campus-map.net** (the previous hostname
is retired). On the server the static site root is `/usr/share/nginx/html` on
that host; the basemap/style/PMTiles assets resolve from the same domain.
Branch deployments may live in a subdirectory (e.g. `/minimal-nav/`):
`app.html` and the newer tools/config now use **relative URLs**
(`./style.json`, `./scak.pmtiles`, relative floor/bundle URLs), while legacy
pages such as `index.html` and `import.html` still use root-absolute paths.

## Reading order

The runtime pipeline runs **sensors → motion → locate → arbiter → app**:

| # | Page | Module | In one line |
|---|------|--------|-------------|
| 1 | [geo.md](geo.md) | `geo.mjs` | DXF↔lon/lat registration and metres-per-degree |
| 2 | [navgraph.md](navgraph.md) | `navgraph.mjs` | per-floor clearance raster + visibility graph + Dijkstra |
| 2a | [navgraph-bundles.md](navgraph-bundles.md) | `navgraph-codec.mjs` + runtime | cached binary navGraph format, hashes, exports and boot path |
| 2b | `navgraph-source.mjs` | shared graph inputs | wall/door extraction, input hash, wall bbox |
| 2c | [walkable.md](walkable.md) | `walkable.mjs` | indoor flood mask (courtyards, doors, leak refusal) |
| 3 | [campus.md](campus.md) | `campus.mjs` | portals, doors, skybridges, the outdoor graph, and the tiered router |
| 4 | [osm.md](osm.md) | `osm.mjs` | OpenStreetMap roads → the same shape format, for outdoor legs |
| 5 | [pmtiles-node.md](pmtiles-node.md) | `pmtiles-node.mjs` | dependency-free PMTiles reader for the tests |
| 5a | [pmtiles-editor.md](pmtiles-editor.md) | `pmtiles-edit.mjs` + `pmtiles-editor.html` | PMTiles v3 read/patch/write map editor (add crosswalks/paths) |
| 6 | [motion.md](motion.md) | `motion.mjs` | step detection, compass/gyro fusion heading, step-length model, sensor wiring |
| 6a | [magnetometer.md](magnetometer.md) | `magnetometer.mjs` | magnetic disturbance detection, hard/soft-iron fit, tilt heading |
| 6b | [doorways.md](doorways.md) | `doorways.mjs` | DOOR-leaf clustering, wall-aligned barriers, crossing tests |
| 6c | [roompin.md](roompin.md) | `roompin.mjs` | exact room -> watershed throat -> outside point |
| 6d | [watershed.md](watershed.md) | `watershed.mjs` | room/corridor segmentation, throats = doors, 4-colouring |
| 7 | [locate.md](locate.md) | `locate.mjs` | the map-matching **particle filter** (PDR) + corridor heading helper |
| 8 | [arbiter.md](arbiter.md) | `arbiter.mjs` | fuses GPS and PDR continuously (PDR default; accurate/outdoor GPS overrides) |
| 9 | [autocal.md](autocal.md) | `autocal.mjs` | online step-length calibration from GPS |
| 9a | [anchorcal.md](anchorcal.md) | `anchorcal.mjs` | step-length refinement from manual position pairs |
| 10 | [align.md](align.md) | `align.mjs` | rigid floor alignment for the import tool |
| 10a | [floors.md](floors.md) | `floors.mjs` | basement ordering, labels and 3D levels |
| 11 | [tooling.md](tooling.md) | workers + scripts | `gen-osm`, `gen-navgraphs`, `gen-portals`, `gen-floor-catalog`, `navgraph-worker`, `navgraph-bundle-worker`, `navgraph-bundle-runtime`, `zip`, `basis-worker`, `smoke.mjs` |
| 12 | [apps.md](apps.md) | HTML entry points | `app.html`, `index.html`, `import.html`, `import-v2.html`, `import-progress.html`, `floorjson.html`, `places.html`, `pmtiles-editor.html`, `locate-test.html`, `watershed.html` |
| 12a | [floorjson.md](floorjson.md) | `floorjson.html` | floor JSON viewer + size-reduction export (unused fields/layer whitelist) |
| 13 | [places.md](places.md) | `places.mjs` | place nicknames in search, favorites storage, form voting (minimal-nav hides Save/vote UI) |

## How to keep these true

- Each page mirrors the module's own top-of-file comment and its public exports.
  When you change an export or an invariant, update the page in the same commit.
- These docs are **explanatory**, not a second source of truth. If a doc and the
  code disagree, the code wins — then fix the doc.
- Internal math is **metric**; the user interface shows **Imperial** (see
  `apps.md`). Keep that boundary in mind when reading distances.
