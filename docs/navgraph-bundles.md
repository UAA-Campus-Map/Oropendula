# Cached navGraph bundles

This page documents the compact per-building navigation-graph format introduced
by `navgraph-codec.mjs`, plus the encode/decode/runtime methods that use it.

The bundle exists to remove the expensive on-device visibility-graph build from
boot. It stores the **serializable half** of `buildGraphState()` and deliberately
omits everything that can be recreated cheaply:

- node coordinates are stored exactly (`Float64`);
- each undirected edge is stored once (`j > i`);
- edge weights are **omitted** and recomputed from node positions;
- the clearance raster is run-length encoded;
- heading fields/passages are **omitted** (feature removed; never built);
- a per-floor `sourceHash` of the wall/door graph inputs lets boot reject a
  bundle that no longer matches its floor JSON;
- v2 bundles may also store an optional precomputed **same-floor macro-node
  distance matrix** (`sameFloor`) in hundredths of a second, avoiding the
  expensive one-attach + Dijkstra-per-macro-node computation at boot.

The currently shipped campus (26 buildings, 79 floors) is **version 2** with
`sameFloor` matrices on 73/79 floors (floors with fewer than two macro nodes
have none): about **158,523 nodes**, **5,013,186 undirected edges**,
**25.06 MiB raw**, and **2.77 MiB gzip** across the 26 per-building files.

## Files and configuration

Each building gets one file:

```
<buildingId>.nvg.gz
```

The building entry in `buildings-config.json` points at it:

```json
{
  "id": "AS127",
  "groundFloor": "01",
  "graphUrl": "AS127.nvg.gz",
  "floors": [ ... ]
}
```

`graphUrl` is building-level because one bundle contains all of that building's
floors. It is optional: if absent, the app uses the old on-device build path.
Config floor `url` and bundle `graphUrl` values are **relative** to the config /
site directory (no leading slash; `import-v2.html` strips legacy leading
slashes and the app fetches relative paths).

## Container format

The `.nvg.gz` file is a gzip stream. `decodeBundle()` expects the **decompressed**
bytes; the app calls `gunzipBytes()` first.

After decompression:

```
offset  size                  field
0       4                     magic "NGB1"
4       4                     headerLength (u32, little-endian)
8       headerLength          header JSON (UTF-8)
8+H     pad to 8              zero padding
P       ...                   floor payload blocks
```

Where:

```
P = align8(8 + headerLength)
```

All multi-byte integers and floating-point values are little-endian. The decoder
asserts a little-endian platform; all current target browsers/devices are.

### Header JSON

```json
{
  "format": "oropendula-navgraph",
  "version": 2,
  "building": "AS127",
  "floors": [
    {
      "floorId": "01",
      "offset": 0,
      "length": 12345678,
      "nodes": 8082,
      "edges": 479303,
      "runs": 4321,
      "sourceHash": "1p31r8q",
      "origin": [-149.8339, 61.1894],
      "scale": [111412.84, 111132.92],
      "OX": 12.34,
      "OY": 56.78,
      "W": 1400,
      "H": 1200,
      "sameFloor": { "n": 8, "descriptors": [ ... ], "edges": 28 },
      "sameFloorLength": 56
    }
  ]
}
```

- `format`: must equal `oropendula-navgraph`.
- `version`: current encoder writes **2**; the decoder accepts `SUPPORTED_VERSIONS = [1, 2]` and rejects unknown versions. V1 bundles simply lack the optional `sameFloor` fields.
- `building`: the `buildingId` passed to the encoder.
- `offset`: byte offset of this floor block **relative to the payload start**.
- `length`: block byte length, including its internal padding and any `sameFloor` bytes.
- `nodes`: node count `n`.
- `edges`: undirected edge count `E`.
- `runs`: number of `blocked` RLE runs.
- `origin`, `scale`: local metre frame from `buildGraphState()`.
- `OX`, `OY`, `W`, `H`: clearance raster origin and dimensions.
- `sourceHash`: `graphInputHash()` of the exact wall/door graph inputs used to build the block. It is stored in the bundle and recomputed on boot.
- `sameFloor` (optional): `{ n, descriptors, edges }` metadata for the appended upper-triangle matrix. `n` is the number of macro nodes on the floor, `descriptors` their `{kind, id}` list in row order, and `edges` the stored matrix cell count (for validation/documentation; the payload has all `n*(n-1)/2` cells).
- `sameFloorLength` (optional): byte length of the appended matrix (`n*(n-1)/2 * 2`).

Floor offsets are 8-byte aligned. The payload may contain padding between floor
blocks and at the end of a block.

### Floor block layout

For a floor with `n` nodes, `E` undirected edges, `R` blocked runs, and an
optional same-floor matrix of `M = nSF*(nSF-1)/2` `Uint16` cells:

```
block offset        type              count / meaning
0                   Float64           2n       node x/y pairs
16n                 Uint32            n+1      adjacency offsets
16n + 4(n+1)        Uint32            E        neighbour indices, j > i
16n + 4(n+1) + 4E   Uint8             R        blocked run values (0/1)
align4(...)         Uint32            R        blocked run lengths
align8(...)         Uint16            M        optional v2 sameFloor matrix
end                                        block length
```

Concretely, define:

```
nodesBytes      = 16n
offsetsBytes    = 4(n + 1)
neighboursBytes = 4E
valuesOffset    = nodesBytes + offsetsBytes + neighboursBytes
lengthsOffset   = align4(valuesOffset + R)
baseLength      = align8(lengthsOffset + 4R)
sameFloorLength = sameFloor ? nSF*(nSF-1)*2 : 0   // cells * 2 bytes
blockLength     = baseLength + sameFloorLength
```

`valuesOffset` is where the RLE values start. `lengthsOffset` is padded to a
4-byte boundary so the `Uint32Array` view is legal. The optional v2 matrix is
appended immediately after the aligned base block with no extra padding. Its
values are `Uint16` hundredths of a second (`SAME_FLOOR_SCALE = 100`), with
`SAME_FLOOR_UNREACHABLE = 0xffff`; the upper-triangle index for `(a, b)`
(`a < b`) is `a*(2*nSF - a - 1)/2 + (b - a - 1)`.

The encoder initialises the whole block to zero, so alignment/padding bytes are
zero.

### Nodes

`nodes` is a flat array of `Float64` pairs:

```js
[nodes * 2] = [x0, y0, x1, y1, ...]
```

These are the node centres in the local metre frame, in the same order as
`state.nodes`. `Float64` is used so decoded weights and routes are exactly equal
to the source graph.

### Undirected CSR adjacency

`adjOffsets` is a standard CSR offset array over node rows:

```
row i neighbours = adjNeighbors[adjOffsets[i] .. adjOffsets[i + 1] - 1]
```

Only edges with `j > i` are stored. Each row is sorted ascending. Therefore:

- `adjOffsets[0] === 0`
- `adjOffsets[n] === E`
- offsets are monotonic
- every neighbour is in `(i, n)`
- no duplicate edges

The source graph stores each edge twice (`adj[i]` and `adj[j]`). The bundle
stores the upper triangle once; the decoder expands both directions.

### Blocked raster RLE

`blocked` is a byte per raster cell (`1 = wall/clearance`, `0 = free`). It is
encoded as alternating runs:

```
values  = Uint8[R]    // 0 or 1
lengths = Uint32[R]   // run lengths in cells
```

The lengths must sum to `W * H`. The decoder fills the raster from the runs.
RLE is valuable because floor rasters are mostly long free/blocked spans; gzip
then shrinks the result further.

## Reconstructing the graph adjacency

The runtime is **CSR-native**: `graphFromState()` consumes the decoded
`adjOffsets`/`adjNeighbors` upper triangle directly and never expands nested
`[neighbour, distance]` arrays. On the first path query for a floor it lazily
builds reverse rows (`lower` neighbours) with `Uint32Array` offsets/neighbours,
preserving the canonical order:

- node `i`'s incoming neighbours (from smaller nodes) first, ascending by node;
- then outgoing neighbours (from the upper-triangle row `i`), ascending.

Edge distance is recomputed during relaxation with the same
`Math.sqrt(dx*dx + dy*dy)` formula from the `Float64` node coordinates. Legacy
`buildGraphState()` states (still used by the import/fallback path) still carry
nested `adj`; `graphFromState()` normalizes those to a full directed CSR once.
Face-sharing edges are appended after visibility edges by `buildGraphState()`,
so the codec tests compare sorted neighbour/weight sets rather than insertion
order; they no longer fail.

## Codec API

### `buildGraphState` option

```js
buildGraphState(walls, doors, { mask: null });
```

The graph topology comes from walls only; `doors` is accepted for call-site
compatibility (doors still feed `graphInputHash`, doorways and the router).
There is no heading-field/passage build anymore.

`mask` is the optional indoor-walkability raster from `walkable.mjs`
(`{x0, y0, cell, W, H, data}`, `data = 1` indoor). Every free cell whose mask
sample is 0 is blocked before nodes/edges are built. The import tool computes it
per floor *before* the bundle build and refuses on a leak (see
[`walkable.md`](walkable.md)). The CLI `gen-navgraphs.mjs` does **not** apply the
mask yet, so use the import tool for production bundles.

### `navgraph-codec.mjs`

```js
import {
  FORMAT, VERSION, SUPPORTED_VERSIONS,
  SAME_FLOOR_SCALE, SAME_FLOOR_UNREACHABLE,
  encodeFloorBlock, appendSameFloor,
  encodeBundleFromBlocks,
  encodeBundle,
  decodeBundle,
  decodeFloor,
  floorGraphState,
} from './navgraph-codec.mjs';
```

#### `encodeFloorBlock(state, { sourceHash, sameFloor } = {})`

```js
const { block, meta } = encodeFloorBlock(state, { sourceHash, sameFloor });
```

- `state` is a `buildGraphState()` result.
- `sourceHash` is optional; if present it must be a string and is stored in `meta`.
- `sameFloor` is optional `{ n, descriptors, edges }` where `edges` are
  `[a, b, seconds]` with `a < b`. It encodes an upper-triangle `Uint16` matrix
  of hundredths of a second (`SAME_FLOOR_SCALE = 100`), `0xffff` unreachable,
  appended after the aligned base block. Invalid `n`, descriptor count, edge
  range or seconds throw.
- Returns an 8-byte-aligned `Uint8Array` block and its metadata.
- `meta` contains `nodes`, `edges`, `runs`, `origin`, `scale`, `OX`, `OY`, `W`,
  `H`, `sourceHash?`, `sameFloor?`, `sameFloorLength?`, and `length`.
- Throws on malformed state, invalid adjacency, unsupported blocked length,
  duplicate edges, or a non-string `sourceHash`. Self and lower-triangle
  adjacency entries are ignored by the encoder (the bundle stores the upper
  triangle once).

This is the method used inside the import-tool bundle worker (without
`sameFloor`).

#### `appendSameFloor(block, meta, sameFloor)`

Appends a `sameFloor` matrix to an already-encoded floor block and returns
`{ block, meta }` with `length`, `sameFloor` and `sameFloorLength` updated. Used
by `import-v2.html` after the bundle worker returns blocks and it computes
`computeSameFloorMatrices()` from the assembled building. Throws if the meta
already has `sameFloor` (or on invalid descriptors/edges).

#### `encodeBundleFromBlocks({ buildingId, floors })`

```js
const bytes = encodeBundleFromBlocks({
  buildingId: 'AS127',
  floors: [{ floorId: '01', meta, block }, ...],
});
```

- Assembles already-encoded floor blocks into one **uncompressed** container.
- Pads floor blocks to 8-byte boundaries.
- Writes the `NGB1` magic, header length, JSON header and payload.
- Does not gzip; wrap with `gzipBytes()` for a `.nvg.gz` file.

This is the method used by the import tool after its worker returns blocks.

#### `encodeBundle({ buildingId, floors })`

```js
const bytes = encodeBundle({
  buildingId: 'AS127',
  floors: [{ floorId: '01', state }, ...],
});
```

Convenience wrapper that calls `encodeFloorBlock()` for each state (without
`sourceHash` or `sameFloor`), then `encodeBundleFromBlocks()`. Useful in
Node/tests; the import tool avoids it so it does not rebuild states that already
came back from the worker and so it can append `sameFloor` matrices.

#### `decodeBundle(bytes)`

```js
const { buildingId, floors, header } = decodeBundle(uncompressedBytes);
```

- Expects the **decompressed** container.
- Validates magic, version, header, floor ranges, offsets, neighbours and RLE.
- Returns `{ buildingId, floors, header }`.
- Each returned floor has the shape described under `decodeFloor()`.

The I/O layer should call `gunzipBytes()` first when reading a `.nvg.gz` file.

#### `decodeFloor(meta, block)`

```js
const floor = decodeFloor(meta, payload.subarray(meta.offset, meta.offset + meta.length));
```

Returns a state-shaped object with:

```js
{
  floorId, origin, scale, OX, OY, W, H,
  sourceHash,        // string | null
  nodes,             // Array<[x, y]>
  blocked,           // Uint8Array(W * H)
  adjOffsets,        // Uint32Array(n + 1)
  adjNeighbors,      // Uint32Array(E)
  sameFloor,         // { n, descriptors, data: Uint16Array } | null
  stats              // { cells, nodes, edges } (blockedPercent removed)
}
```

`sameFloor.data` is the decoded upper-triangle matrix in hundredths of a second
(`0xffff` = unreachable). It returns compact CSR adjacency (`adjOffsets`/
`adjNeighbors`); pass the floor/state directly to `graphFromState()` or
`floorGraphState()`. Codec validation rejects bad `sameFloor` descriptors,
wrong `sameFloorLength` (`n*(n-1)/2 * 2`), truncated sameFloor data, and
invalid floors.

#### `floorGraphState(floor)`

```js
const state = floorGraphState(floor);
const graph = graphFromState(state);
```

Creates the CSR-native state accepted by `graphFromState()`:

- includes `nodes`, `adjOffsets`, `adjNeighbors`, `blocked`, origin/scale/raster
  metadata and stats;
- no `adj` nested arrays and no `passages`/heading-field data.

### `navgraph-codec-io.mjs`

```js
import { gzipBytes, gunzipBytes, isGzip } from './navgraph-codec-io.mjs';
```

- `gzipBytes(bytes) -> Promise<Uint8Array>` — gzip via `CompressionStream`.
- `gunzipBytes(bytes) -> Promise<Uint8Array>` — validate gzip magic and decompress.
- `isGzip(bytes) -> boolean` — check the `1f 8b` magic.

The codec core is synchronous and environment-neutral; only these helpers use
the browser/Node stream APIs.

### `navgraph-bundle-runtime.mjs`

```js
import { makeBundleGraph } from './navgraph-bundle-runtime.mjs';
```

#### `makeBundleGraph(floor)`

```js
const graph = makeBundleGraph(decodedFloor);
```

- Calls `graphFromState(floorGraphState(floor))` on the compact CSR — no
  `expandAdjacency`, no heading-field closure, no eager metre mapping.
- Reverse CSR rows are built lazily per floor on the first path query.
- Returns the normal graph object (`findPath`, `attach`, `dijkstraFromAttach`,
  `isWalkable`, etc.).

This is what `app.html` uses for a cached floor.

### `navgraph-source.mjs`

```js
import { navGraphInputs, graphInputHash, graphFingerprint, linesBBox }
  from './navgraph-source.mjs';

const { lines, doors } = navGraphInputs(buildingConfig, floorConfig, data, toLL);
```

Shared wall/door extraction used by the app, import tool and generator. This
keeps bundle generation and fallback on-device builds from disagreeing about
which shapes are graph inputs. Also exports `graphInputHash({lines, doors})`
(the bundle `sourceHash`), `graphFingerprint(...)` for deploy-diff change
detection, and `linesBBox` for wall extents.

## Generating bundles

### Import tools and bundle worker

The production path is `import-v2.html`'s Deploy/Artifacts section (v1
`import.html` predates v2 matrices and does not append them):

- **Download navgraph bundle (current building)**
- **Download all navgraph bundles** (one `oropendula-navgraphs-<stamp>.zip`
  with a manifest)

The bundle worker protocol is:

```js
// main -> worker
{ id, floorId, walls, doors, sourceHash, mask }

// worker -> main
{ id, floorId, meta, block }   // block is a transferred ArrayBuffer
{ id, error }                  // on failure
```

Generation (`import-v2.html`):

1. For each floor, derive `lines`/`doors` with `navGraphInputs()`.
2. Flood the floor with `walkable.mjs` (same-level neighbour walls, doorways,
   exits, skybridges) and refuse on a leak; keep the returned `mask`.
3. Send `{ floorId, walls, doors, sourceHash, mask }` to
   `navgraph-bundle-worker.mjs`.
4. The worker runs `buildGraphState(..., { mask })` and
   `encodeFloorBlock(state, { sourceHash })`, transferring the block back.
5. After the building's blocks return, the main thread reconstructs a temporary
   building and calls `computeSameFloorMatrices([building])` from `campus.mjs`;
   each floor's matrix is appended with `appendSameFloor()`. Matrix failure is
   caught and leaves the blocks without a `sameFloor` matrix.
6. The main thread calls `encodeBundleFromBlocks()` (v2 header), then
   `gzipBytes()`; the file is `<buildingId>.nvg.gz`. The deploy ZIP includes
   changed bundles, all floor JSONs for affected buildings, config, OSM paths,
   manifest and `APPLY.txt`.
7. The building's `graphUrl` is set and `buildings-config.json` is downloaded
   separately with the usual button.

The import tool deletes `graphUrl` when graph inputs change (floor replacement,
placement/rotation, id change, floor removal), forcing regeneration.

### CLI

```sh
node gen-navgraphs.mjs                 # all buildings, write .nvg.gz + config
node gen-navgraphs.mjs --check         # measure only, write nothing
node gen-navgraphs.mjs AS127 AS154     # selected buildings only
```

The CLI uses the same codec/source extraction but **does not apply the walkable
mask and does not append `sameFloor` matrices**; it writes v2-header bundles
without the optional matrix. Use `import-v2.html` for production bundles, and
`--check` for CLI size measurement/format validation (its numbers differ from
the shipped import-tool output).

## App boot flow

`app.html`:

1. Starts floor-JSON and per-building bundle downloads in parallel.
2. For each bundle: fetch → `gunzipBytes()` → `decodeBundle()`.
3. Maps decoded floors by `floorId`.
4. For each floor, `loadFloor()` calls `makeBundleGraph(bundleFloor)` on the
   compact CSR and attaches `bundleFloor.sameFloor` (or null) to the floor.
5. If a bundle is missing, corrupt, has the wrong building id, lacks a floor, or
   its `sourceHash` differs from the current floor JSON's wall/door graph
   inputs, that floor falls back to the existing worker/synchronous
   `buildGraph()` path.
6. `buildCampusRouter()` consumes the same graph objects as before. For each
   floor it validates `floor.sameFloor` descriptors against the live macro nodes
   (doors/bridges by kind+id, connectors by kind prefix + order) and otherwise
   computes the macro-node matrix with one `campusAttachPortal` +
   `dijkstraFromAttach` per node. V1/absent or mismatched matrices take the
   computation fallback.
7. Heading fields are gone; no passages or heading closures exist in the
   runtime. Bundle caching is not implemented in the app; fetches use the
   browser/server's normal HTTP cache behaviour, and boots download bundles
   again.

## Validation and failure handling

`decodeBundle()`/`decodeFloor()` reject:

- wrong magic or unsupported version;
- header/floor ranges outside the payload;
- invalid `origin`, `scale`, `OX` or `OY`;
- non-monotonic offsets, wrong `off[n]`, out-of-range/self/duplicate neighbours;
- blocked runs that exceed or fail to cover `W * H`;
- unsupported platform endianness;
- truncated blocks (including truncated `sameFloor` data);
- a non-string `sourceHash`;
- invalid `sameFloor` descriptors, invalid `sameFloorLength`, or a floor block
  too short for its declared matrix.

Gzip corruption is detected by `gunzipBytes()`/the platform decompressor. The
app treats any decode failure as a signal to fall back to on-device graph
building, so a bad bundle cannot brick the app.

`smoke.mjs` enforces the same hash contract across the whole shipped set: it
loads floors through the bundles, verifies each floor's `sourceHash` against a
freshly computed `graphInputHash({ lines, doors })`, and **fails the gate**
(`navGraph bundles decode` / `every navGraph bundle matches its floor JSON`) if a
bundle is missing, undecodable, or stale, so a shipped cache cannot drift from
the floor JSONs unnoticed.

## Tests

```sh
node --test navgraph-codec.test.mjs
```

Covers:

- synthetic floor blocks;
- no heading-field state (`passages` absent) and CSR graph construction;
- multi-floor bundles and gzip round-trip;
- AS127-01 node/blocked/adjacency/weight/route parity (neighbour sets/weights
  compared order-independently because face-sharing edges append after
  visibility edges in `buildGraphState()`);
- corrupt magic, truncated blocks, invalid neighbours and invalid RLE.

It does **not** yet cover v2 `sameFloor`/`appendSameFloor`. For size
measurement:

```sh
node gen-navgraphs.mjs --check
```

That CLI output is **unmasked and has no sameFloor matrices**, so it is not the
shipped bundle set. Decoding the 26 shipped `.nvg.gz` files gives 79 floors,
158,523 nodes, 5,013,186 undirected edges, all version 2, 73 floors with
`sameFloor`, about **25.06 MiB raw** and **2.77 MiB gzip**.

## Versioning

`FORMAT` is `oropendula-navgraph`, current `VERSION` is **2**, and
`SUPPORTED_VERSIONS = [1, 2]`. V2 adds the optional trailing `sameFloor`
matrix and metadata; v1 bundles remain readable without it. Any incompatible
change to the container, header, floor layout, adjacency semantics or RLE must
bump `VERSION`; the decoder rejects versions it does not understand. Additive
header fields are safe for older decoders because they ignore unknown JSON
keys, but changing field meanings is not.

## Why this shape

- **No weights on the wire:** a weight is one `sqrt(dx² + dy²)` per edge, so it
  is cheap to rebuild and costly to store. Visibility edge generation is the
  expensive build step; weight recomputation is not.
- **Undirected once, CSR-native:** halves the edge payload; `graphFromState()`
  consumes the upper-triangle CSR directly and builds reverse CSR rows lazily
  on the first path query, never allocating millions of nested arrays.
- **RLE blocked:** the raster is mostly long runs; gzip then does the rest.
- **No heading field:** the heading-field feature is removed, so no passage
  segments or heading-field closures are built or stored.
- **Per-building bundles:** a failure or missing cache affects one building, not
  the whole campus, and each file can be regenerated independently.
