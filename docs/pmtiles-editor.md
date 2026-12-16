# `pmtiles-editor.html` + `pmtiles-edit.mjs` — PMTiles map editor

## What it does

A browser tool for adding vector features to the shipped PMTiles v3 basemap
archive (`src/scak.pmtiles`) without an npm dependency. The main use case is
drawing a missing **crosswalk** (or path/point/polygon) on the map and
downloading a patched `.pmtiles` archive.

Open `pmtiles-editor.html` (served from `src/` or the branch site):

1. Load a local `.pmtiles` file (drag/drop or file picker), or click
   **Load ./scak.pmtiles** to fetch the served archive.
2. The **Crosswalk preset** selects source-layer `roads`, geometry
   `LineString`, and the Protomaps crossing properties:
   ```json
   {"kind":"path","kind_detail":"crossing","sort_rank":800,"min_zoom":28}
   ```
   These match the archive's existing OSM crossing features (`kind: path`
   renders through `roads_other` and is included in the walkable OSM path
   network when `osm-paths.json` is regenerated or decoded live).
   While an archive is loaded the editor decodes its OSM path graph and builds
   the same outdoor graph nodes as the router. Clicked points within the
   **Snap to path node (m)** radius (default 20 m; 0 disables) are moved to the
   nearest existing graph node, so a new crosswalk endpoint connects through
   normal vertex quantisation — no edge splitting in `campus.mjs` is needed.
3. Click **Draw on map**, click the line endpoints (or polygon/point vertices),
   then **Add feature**. Pending additions are shown in pink on the map and
   listed in the panel.
4. Click **Download patched .pmtiles**. The tool writes the modified tile(s),
   rebuilds the PMTiles header/root/leaf directories, and downloads
   `<name>.edited.pmtiles`. The in-memory archive is updated to the patched
   bytes so further edits do not duplicate earlier ones.

The map basemap preview is the served `./style.json` + `./scak.pmtiles`; the
pink overlay previews pending edits. After deploying the patched archive, run
`node gen-osm.mjs` if the new path should be in the cached `osm-paths.json`
outdoor network (otherwise clients without the cache decode the PMTiles live).

## How the archive is patched (`pmtiles-edit.mjs`)

- **PMTiles v3 read:** parses the 127-byte header, metadata, root directory and
  leaf directories (varint directory entries, Hilbert tile IDs), and reads
  compressed tile slices.
- **MVT patch:** modifies only the target source-layer in each touched tile.
  Existing layers/features/keys/values are preserved; new geometry is projected
  into the tile's local 4096-extent pixel space, clipped to the tile buffer, and
  appended. New keys/values are added only when missing. Metadata
  `vector_layers` is updated if a new layer/field is introduced.
- **PMTiles v3 write:** modified/new tiles are gzipped and appended to the end
  of the original tile-data section; directory entries are updated (splitting
  run-length entries when needed). Root/leaf directories are serialized with
  the compression enum of the input archive and the root directory is kept under
  the spec's 16 KiB limit. Because appended replacement tiles live at the end,
  the output header sets `clustered = 0`.
- Supports MVT vector archives with `none` or `gzip` internal/tile compression
  (the shipped `scak.pmtiles` is gzip/MVT). Other tile types/compressions throw
  a clear error.

Exports: `parsePmtiles`, `readTile`, `getCompressedTile`,
`addGeoJsonFeatureToMvt`, `patchPmtiles`, `lonLatToTile`, `zxyToTileId`,
`findTileEntry`, `hasLayer`.

## Tests

`node --test src/pmtiles-edit.test.mjs` parses the real 30 MB archive, patches a
test crossing into a z15 `roads` tile, verifies existing features and untouched
neighbour tiles are unchanged, and reads the generated archive back through the
dependency-free PMTiles v3 `pmtiles-node.mjs` reader over HTTP Range requests.

## Limitations

- Snapping uses the OSM path nodes decoded from the loaded PMTiles archive
  (campus bbox from `buildings-config.json`, without building-obstacle
  filtering); set the radius to 0 for freehand geometry.

- Add-feature editing only (no existing-feature inspector/delete UI yet).
- Default target zoom is the archive's `maxZoom` (15); MapLibre overzooms z15
  for campus detail, so adding at z15 is sufficient for a crosswalk. Creating
  tiles above `maxZoom` is rejected.
- Geometry clipping uses the tile buffer but no map-style renderer is involved
  in validation; inspect the patched archive after deploying.
- The `scak.pmtiles` archive is large (~30 MB); patching one tile rewrites the
  directory and appends the gzipped tile, growing the file by a few KiB.
