# HTML entry points

The project has no build step and no npm dependencies: most pages are single
HTML files with inline CSS, markup and a `<script type="module">` that imports
the `src/*.mjs` modules (`import-progress.html` is a standalone dashboard with a
plain inline script). Serve the `src/` folder statically (e.g.
`python3 -m http.server 8765`) and open a page.

Production entry point: **https://uaa-campus-map.net** (the previous hostname
is retired). Basemap/style and PMTiles assets are served from the same domain.

## `app.html` — the minimal-nav "Navigator" frontend

On the `minimal-nav` branch `app.html` is a **two-point route planner**, not
the full live-navigation Navigator. `const MINIMAL_NAV = true` keeps the core
routing/PDR/search modules and the retained live-navigation code in the
bundle, but the GPS/PDR/compass controls, Follow, Room Pin, door blocking,
calibration modal, first-load tour, heading-lock/particle debug controls and
automatic prompts are hidden or disabled. The heading-field/snapper feature is
removed from the codebase entirely. The visible UI is the A/B
origin-destination workflow, place/room search, dropped pins, floor stepper,
2D/3D view, route card, Route preference, Share and the branded splash
(**Arctic Tern / Campus Navigation**). Presentation uses glass surfaces, CSS
custom properties, light/dark via `prefers-color-scheme`, safe-area insets, and
subtle haptics. `app.html` loads its config, style, PMTiles archive, worker and
modules via **relative URLs**, so it can be hosted under a subpath such as
`/minimal-nav/`.

- **Route preview** is a top-anchored expandable card (`showRoute` →
  `routePreviewSteps`/`routeStepEl`) with a separate chevron toggle and a
  `From <origin> to <destination>` title. Tappable legs fly the map to where
  each step happens and switch floors. Distance/time are reported in the status
  chip and per-step details; the old route-card meta row was removed.
- **Two-point (A/B) routing.** Two stacked search bars provide the origin
  (`#origin-input`, green A badge, `#origin-pin`) and destination
  (`#search-input`, B badge, `#dest-pin`), each with its own Search button and
  **Drop Pin** button. Either Search button commits both bars: destination
  search first applies a typed origin, and origin search resolves any typed
  destination. A destination without an origin produces a pin and the
  destination card/message ("set a Start Location to route") but **no route**.
  Origin search resolves places, rooms and buildings, shows its own suggestion
  dropdown, and clearing the box clears the origin pin.
- **Search order and suggestions.** Both bars use `places.json` nicknames plus
  rooms/buildings. Resolution tries the picked suggestion, an exact place name,
  `<code> <room>`, then `searchRoomsAndBuildings` (bare building codes,
  building names and room-number prefixes), then a partial place name.
  Suggestions merge place hits with room/building hits and appear after at
  least two normalized characters (`SUGGEST_MIN_CHARS = 2`); an empty box shows
  no favorites list. Existing localStorage favorites are still indexed and
  starred in suggestions, but the Save/remove control is hidden, and the
  **Request an Addition** row is a raw `forms.gle` link at the bottom of each
  suggestion list (no `{name}`/`{place}` prefill).
- **Floor and camera behavior.** A destination-only search selects the
  destination's floor and flies to the room; a route with an origin selects the
  **origin's** floor and frames the whole route with `fitBounds` (no delayed
  fly-to-origin). Setting an origin with no destination selects the origin
  floor, and dropped pins use the map-tap floor. Both origin and destination
  DOM markers remain visible in 2D even when their floor is not selected
  (`destinationRevealed` is legacy state, not a visibility gate). Tapping a
  route step still flies to it and switches floor.
- **Route preference and Advanced Settings.** The settings cog opens the
  **Advanced Settings** modal directly on its `advanced` screen; in this branch
  only **Route preference** (`#portal-ignore-select`: both, stairs only, or
  elevators only, which rebuilds the campus router) and **Show regions
  (debug)** are visible. Calibration method buttons, heading/walking-model/
  graph sections and other live-nav debug controls are `hidden`/`.live-nav-only`.
- **Share Destination.** The Share button moves into the route header when a
  destination exists. Rooms get a `?code=<building><room>` link and use the Web
  Share API → Clipboard API → legacy textarea copy fallback, flashing “Link
  copied”; buildings and dropped pins show the button disabled with the
  “Only rooms can be shared” tooltip.
- **2D/3D map presentation.** `createPortalLayer()` creates the route-only
  `portals` source plus `portal-labels`. In 2D, connector labels read “Stairs
  to floor N”/“Elevator to floor N”, follow the selected floor, and clicking a
  connector icon or label switches to the other end's floor. In 3D, all
  connector labels are shown with directional “stairs, floor x to y” text and
  lifted offset (clicks are a no-op). Building name/code labels appear at
  `BUILDING_LABEL_MIN_ZOOM = 15.5`, dark green `#1d6b3c` with no halo, with the
  ESC label shifted east. Route colours use fixed level hues
  (`LEVEL_HUES`: red 1, orange 2, green 3, blue 4; basements dark slate); 3D
  draws a raised green origin pin block matching the 2D marker.
- **First-load elements are retained but disabled.** `maybeStartTour()` and
  `autoOpenCalibrationModal()` immediately return under `MINIMAL_NAV`, and the
  live-navigation controls/calibration/heading/debug/Room-Pin/blocked-door UI
  is hidden in markup (`hidden` / `.live-nav-only`). The implementations remain
  for the full Navigator; see *Retained but disabled live-navigation code*
  below.

### Room deep links

`app.html` accepts **`?code=<building-code><room-number>`** — for example
`https://uaa-campus-map.net/?code=SU112` or `…?code=BMH114A`. The code is the
floor JSON `ID` (SU, BMH) or the registration id (AS119); a space, hyphen or
colon between code and room is tolerated (`SU-112`, `SU 112`). On boot the room
is resolved with the same `splitRoomQuery`/`findRoom` path as search, the app
switches to the room's floor, flies the map to it, fills the destination bar
with `<CODE> <room>` and places the destination pin. It also records the
resolved room as `lastDestHit`, so **adding an origin later immediately plans a
route without pressing Search again**; a cold load itself still plans no route.
An unknown building/room shows a transient status message and leaves the
normal UI. The splash hide regex also watches for those `destination` /
`unknown building` / `not found` statuses. (Tour/calibration are globally
disabled by `MINIMAL_NAV`, not only for deep links.)

### Units
Internal math is metric. The **UI shows Imperial**: `distanceText` (feet, miles
past ¼ mile), `stepLenText` (inches), `speedText` (ft/s). The height estimator
defaults to **ft·in** with a cm toggle, but the height/step calibration UI is
hidden in minimal-nav.

Route ETAs still honor a previously stored/calibrated step length and recent
walking cadence when available (`applyPersonalWalkTime`); the scale is:

```text
reference speed = 0.72 m × 1.8 steps/s
current speed   = stepModel.lengthFor(cadence) × cadence
seconds        *= reference speed / current speed
```

Recent sensor cadence (last ~10 s) is used when present; otherwise the model's
reference cadence. In minimal-nav there are no active sensor/calibration
controls to produce fresh cadence, so this mainly affects stored step lengths.
The router still chooses the route with its nominal speeds, so calibration
changes reported time, not the path. Elevator/stairs time remains fixed.

### Floor ids

Floor ids are strings. `floors.mjs` is the shared source of truth: `B1`/`B2`
sort **below** `01`, display as **Basement 1**/**Basement 2**, and map to 3D
levels `0`/`-1` (ground `01` is level `1`). The floor stepper starts on the
ground floor even when a building has a basement.

### Retained but disabled live-navigation code

The full live-navigation Navigator UI remains in `app.html` and is active on
`main`/full builds, but on this branch `MINIMAL_NAV = true` hides or disables
it. The hidden controls include `#location-btn` (GPS), `#anchor-btn` (“I’m
Here”), `#room-pin-btn`, `#block-door-btn`, `#follow-btn`, all three
calibration-method buttons, and the `.live-nav-only` Advanced Settings
sections (heading, walking model, graph, debug). `maybeStartTour()` and
`autoOpenCalibrationModal()` return immediately. The underlying implementations
still exist and are worth keeping documented for the full UI:

- **Room pin.** The **Locate by room** flow accepts a bare room number or
  `<building-code> <room>`, requires an exact unique room, derives the room's
  door from watershed throats (narrow throats `<0.6 m` and rooms `<8 m²` are
  rejected; multiple doors are refused), and places a manual PDR anchor 0.5 m
  beyond the throat, falling back to the nearest walkable point if that line
  hits a wall. When a floor cannot be watershed-segmented, it falls back to
  routing from the label to 6 seeded-random same-floor rooms and taking the
  majority first doorway crossed. Door-crossing tests use the tolerant
  `geo.crossBarrier` + `geo.nearestApproach` rule (barrier line ±0.4 m or within
  0.815 m, the 32 in ADA clear width); the same rule backs interior-door
  detection. The implementation is still tested even though the button is
  hidden in minimal-nav.
- **Blocked doors/staircases.** The modal blocks the next exterior door,
  interior door or staircase on the current route for the session and re-plans
  through `campusRouter.route(..., {avoidPortals})`; interior doors are
  wall-aligned barriers. The block set lasts until reload and has no unblock UI.
  The button is hidden in minimal-nav.
- **First-load tour and guided calibration.** The first-visit tour (Welcome →
  How positioning works → calibration modal → Correcting your position →
  interface spotlight → Summary), its Next-button cooldown, Back controls,
  “Step n of m” counters, and localStorage `interface-tour` completion remain
  implemented but never start in minimal-nav. Calibration still supports height
  estimate, GPS auto-calibration (`autocal.mjs`) and a guided indoor walk
  (start/end flags, `recordIndoorWalk` computing distance/steps); heading
  calibration/trim still composes base bias + ±45° trim (the old corridor
  snapper decay is gone with the heading field), and
  sensor-permission-on-method-choice belongs to that hidden UI. The
  capability-based `isDesktopDevice()` predicate still hides phone-only
  controls on desktop, but with the tour and calibration prompts disabled this
  has no first-run wizard effect in minimal-nav.
- **Live positioning/debug.** Live PDR/GPS estimates, skybridge floor
  auto-switching, the accuracy radius/particle cloud and heading-lock debug
  control remain in the retained code; they are not user-reachable in
  minimal-nav. The **Show regions (debug)** toggle is the one debug control
  still visible (see below). The heading-field overlay/snapper implementation
  and `headingfield.mjs` have been removed.

### Notable internals
- **Debug region overlay:** Advanced Settings → **Show regions (debug)** paints
  the watershed room/corridor territories in 4 colours over the selected floor
  (`watershed.mjs`). Only cells the navGraph can actually walk are coloured —
  walls, clearance, courtyards and outside bands stay transparent. Visual aid
  only — no labels or boundaries, off by default, hidden in 3D. This is the one
  debug toggle still visible/reachable in minimal-nav.
- **Retained live-nav debug controls:** Heading rotation lock (20 Hz bearing
  nudges, rotation gestures disabled while locked) and the particle cloud
  remain implemented but their `.live-nav-only` controls are hidden in
  minimal-nav. The live position accuracy radius (`location-radius`, clamped
  0.75–80 m, from RMS spread / GPS accuracy), `positionSeeded` re-routing guard
  and skybridge auto-floor switching also belong to that dormant
  live-navigation path.
- **Boot/loading and module preloads:** `app.html` preloads every statically
  imported local module with `<link rel="modulepreload">`; the list is manual,
  so update it when the import graph changes. It no longer loads the Turf CDN
  script — small geometry (accuracy discs, the 3D avatar disc, heading and
  wall line features) is built with the local `discRing` helper and plain
  GeoJSON Features. (`index.html` still uses Turf for its calibration walk.)
  The splash mirrors the live status line and hides when the status matches
  ready/fail/no walls/error/destination/unknown building/not found (or after
  its 20 s timeout). Floor loading yields in ~16 ms time slices
  (`scheduler.yield()` with MessageChannel fallback) so the status can paint
  without stacking one clamped timer per floor; after the last floor the app
  shows **`Preparing map...`** and waits two animation frames before the
  synchronous campus-router build and map setup block the main thread, so the
  final status is displayed instead of leaving the splash frozen on the last
  floor count. Each `floorPrefetch` entry is deleted as soon as its promise
  resolves, releasing the raw parsed floor JSON after `loadFloor()` extracts
  its data. The extruded 3D structure source/layers are built lazily by
  `ensureStructure3D()` on the first 3D toggle, not during 2D boot. Minimal-nav
  `app.html` also does not instantiate `ensureLocator()`/the particle filter at
  boot; the retained live-position code stays inert (`locator` is null).
- **Cached graphs:** boot fetches each building's `graphUrl` bundle in parallel,
  gunzips/decodes it, and builds a **CSR-native** `graphFromState` graph
  directly from the bundle's `adjOffsets`/`adjNeighbors`; reverse CSR rows are
  built lazily per floor on the first path query (no eager nested-array
  expansion). Each floor block stores a `sourceHash` of the wall/door inputs
  and, for v2 bundles, an optional precomputed `sameFloor` macro-node matrix;
  `buildCampusRouter` validates the matrix descriptors and falls back to one
  attach + Dijkstra per macro node when absent/invalid. A missing, corrupt,
  building-mismatched, or hash-mismatched bundle falls back to the
  worker/synchronous on-device build for that floor. Heading fields/passages
  are removed entirely.
- **Share link behavior:** `?code=` links are offered only when the destination
  is a resolved room; buildings/pinned points show Share disabled with the
  “Only rooms can be shared” tooltip. Copy feedback flashes “Link copied” and
  failures are reported in the status line.
- Map layers: `campus-3d*` (extruded structure/route/avatar), `navigation-route`
  and `navigation-route-ghost`, `portals`, `portal-labels`, `building-labels`,
  `pdr-particles`, `location-heading`, `location-radius`,
  per-floor `*-walls`/`*-roomnumbers`, plus the OSM basemap.

## `index.html` — the original demo

The older desktop-friendly UI, sharing the core routing/PDR modules but **not**
the app’s cached-bundle boot, place/favorites features, Room Pin, interior-door
blocking or calibration modal. It retains the line-walk "Calibrate walking
model" panel. `?dev=1` reveals the developer "Find Path" button; the particle cloud is the
production position indicator and is shown regardless. Unlike `app.html` and
`import-v2.html`, it still uses root-absolute module/asset URLs and CDN-hosted
style/PMTiles paths, so it requires root hosting. It still loads the Turf CDN
script for its calibration walk.

### Archived demos

`index2.html`, `index3.html`, `index_v1.html` and `index_v2.html` are older
experiments kept in the tree for reference. They are not part of the production
path, are not covered by the smoke suite, and some reference historical assets.
Do not deploy or document them as live entry points.

## `import.html` — the authoring tool

Loads an already-extracted floor JSON (the DXF extractor is external), places it
with `geo.mjs`, aligns stacked floors with `align.mjs`, tags portals, and writes
the `buildings-config.json` registration (including the cached portal set). Floor
JSONs themselves are uploaded separately. **Buildings are added through this
tool, never by hand-editing `index.html`.**

The Deploy section also generates per-building navGraph bundles
(`<buildingId>.nvg.gz`). Generating a bundle sets that building's `graphUrl` in
`buildings-config.json`; the bundle is gzipped and contains every floor in the
building. Use the current-building button for one bundle or "Download all
navgraph bundles" for a full regeneration. **v1 `import.html` still writes
leading-slash config URLs and does not append v2 same-floor matrices**;
`import-v2.html` is the production bundle generator for relative URLs and
cached same-floor matrices.

**Walkable (flood):** before each floor's graph is built, the tool floods the
outside from the wall-bbox ring, seals interior doorways, exterior exits and
skybridges, and masks everything the flood reached. The panel can preview the
mask (green indoor, grey outdoor), override the indoor/outdoor seeds, and add
two-point seals for openings the DXF door layer misses. Same-level buildings
whose bbox overlaps contribute their walls. A leak (the outdoor flood reaches
the auto indoor room label) **refuses bundle generation**; seal it or move the
seed, then regenerate. The mask is baked into the `.nvg.gz`; see
[`walkable.md`](walkable.md).

**Deploy diff:** "Check changes vs deployed" recomputes each building's
graph-input fingerprint from the local floor JSONs and compares the draft
config with the server's `buildings-config.json` (canonical JSON, by building
id); it reports added/changed/removed buildings. This catches a wall change even
when no config field was edited. "Download changed buildings (.zip)" builds a
single ZIP with the full `buildings-config.json`, full `osm-paths.json` (or a
freshly generated one if the cache is stale), and `.nvg.gz` files only for added
or changed buildings. Unchanged bundles are not included. In `import.html` v1,
floor JSONs are not put in this ZIP; upload those separately.

### `import-v2.html` — the step-based wizard

A six-step redesign of the authoring tool:

1. **Building** — select or create a building.
2. **Floors** — import/attach floor JSONs and pick the working floor.
3. **Placement** — drag/rotate, align to ground, fit/centre.
4. **Connections** — exterior doors, skybridges (destination building **and**
   floor), portal cache; connection edits re-run the walkable preview.
5. **Walkable** — auto-runs the flood; seeds (multiple outdoor seeds for
   disconnected outside areas), seals, outdoor-distance gradient and a blue
   leak path with its wall-entry point.
6. **Artifacts** — preflight all affected floors, generate bundles, and download
   one ZIP with `buildings-config.json`, `osm-paths.json`, changed `.nvg.gz`
   bundles, **all floor JSONs for the affected buildings**, a manifest, and
   apply instructions. Bundle generation runs `computeSameFloorMatrices` and
   appends v2 `sameFloor` matrices on a best-effort basis (failure leaves the
   blocks without a matrix); config URLs are normalized relative. The
   "Download all navgraph bundles" action is also a single
   `oropendula-navgraphs-<stamp>.zip` with a manifest.

Every step has an **Advanced** `<details>` block, so all v1 controls remain
available. The Building step's advanced **floor offset** shifts a building's
effective floor ids by N levels (for example an elevated skybridge whose plan
says `01` but sits at level 2: set `+1` so its basement shows at picker 1 and
its `01` plan at picker 2). Navigation is soft-gated: steps can be inspected in any order, but
artifact generation is blocked by specific issues (missing floor JSON, no walls,
no placement, walkable leak, duplicate id, name collision). A missing exterior
door is a warning on the **ground floor only**; upper floors do not need one.
Warnings and errors can be ignored; “Go to step” also selects the affected
building and floor before switching steps. Ignoring an error dismisses the
preflight blocker, but hard generation failures (walkable leaks, missing walls)
still stop the bundle. The tool shares the
same `localStorage` config key as v1, so edits carry over.

## `import-progress.html` — import dashboard

Compares the deployed `buildings-config.json` against `floor-catalog.json` and
shows how many buildings/floors are imported, per-building missing floors, and a
link into the import tool. The catalog is a snapshot of the private
Extraction-Tool `Data Extraction/Floor Data` folder; regenerate it with
`node gen-floor-catalog.mjs "<Floor Data dir>"`. The page can also read a local
folder directly (stored in `localStorage`) when the source changes.

## `floorjson.html` — floor JSON viewer & exporter

A read-only visualiser for one raw floor JSON (the shape/label graph the
extractor produced, before any navGraph or portal processing). Pick a registered
building and floor or drop any floor JSON; it draws every shape (line, polyline,
arc, circle, ellipse) in black at the floor's registered placement, shows every
`text_lines` label, offers a per-layer show/hide checklist, and prints every
top-level field of the file plus live counts. Two buttons export the JSON
through a shared size-reduction pipeline — remove unused per-shape fields
(`stroke`, `fill`, `width`, `wall_fix`), drop shapes on layers the production
app never reads (the whitelist mirrors `isWallLayer`/`isDoorLayer`/
`PORTAL_LAYERS`/`FLOOD_NAMES` in `campus.mjs`), and minify with no indentation
— either the displayed floor or the whole campus as one zip (`export all json`,
plus `buildings-config.json`). See [`floorjson.md`](floorjson.md).

## `places.html` — the places admin page

Edits `places.json`, the place nicknames the search box understands ("Subway",
"Robotics Club"). Add/edit/delete places, pick the room from the labels drawn
on each registered building's plans (a ✓/✗ column shows whether it resolves),
add the names students voted for in the suggestion form, then
**Download places.json** and upload it. Work in progress is kept in
localStorage like `import.html`. It is a static page with no server-side write
endpoint and is served without basic auth; publishing still requires the
download + upload step. See [`places.md`](places.md).

## `locate-test.html` — a positioning testbed

A test-only live map for PDR: loads floor plans + basemap, draws the GPS fix and
the GPS/PDR estimate with an uncertainty circle, heading arrow and breadcrumb
trail, and lets you tap to place an anchor. It imports the real modules, so it is
a convenient place to observe the filter without sensors.

## `watershed.html` — watershed test page

Test-only visualiser for `watershed.mjs`. Pick any registered building and floor
and it paints the room/corridor territories in 4 colours, with:
- **throats = region boundaries** as door markers (green = corridor-facing,
  orange = room↔room), sized by width;
- seeds (room labels vs corridor), and the source JSON layers colour-coded
  (walls black, windows cyan, doors red, stairs purple, elevators amber; other
  layers hashed) with a per-layer show/hide legend;
- a click-a-region popup with area and adjacent throats/widths.

It is a debugging aid for door/region behaviour, not a production entry point.
The same colouring is available inside `app.html` behind **Advanced Settings →
Show regions (debug)**.

## See also

- [`tooling.md`](tooling.md) — the test suite that verifies the shared logic.
- [`navgraph-bundles.md`](navgraph-bundles.md) — the cached binary graph format used by `app.html`.
- [`roompin.md`](roompin.md), [`watershed.md`](watershed.md), [`doorways.md`](doorways.md)
  — Room Pin, the segmentation it uses, and the DXF doorway geometry.
- [`locate.md`](locate.md), [`autocal.md`](autocal.md) — the algorithms the
  calibration flows drive.
