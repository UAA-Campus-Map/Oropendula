/**
 * pmtiles-edit.mjs — browser/Node helpers for reading and patching PMTiles v3
 * vector archives without an npm dependency.
 *
 * The campus basemap (`scak.pmtiles`) is a single Protomaps PMTiles v3 archive
 * whose tiles are gzipped Mapbox Vector Tiles (MVT). This module supports the
 * slice needed by the map editor:
 *
 *  - parse a PMTiles v3 header, root directory and leaf directories;
 *  - read a tile's compressed/decompressed bytes;
 *  - append one or more GeoJSON features to an MVT layer, preserving all
 *    existing layers/features byte-for-byte where possible;
 *  - recompress modified tiles and write a new PMTiles v3 archive with
 *    rebuilt directories (root + leaf dirs within the 16 KiB root limit).
 *
 * It uses the same environment-neutral CompressionStream API as
 * navgraph-codec-io.mjs, so it works in the browser tool and Node tests.
 */

const PMTILES_MAGIC = 'PMTiles';
const HEADER_SIZE = 127;
const MAX_ROOT_DIR_BYTES = 16384 - HEADER_SIZE;   // spec: header + root <= 16 KiB
const LEAF_DIR_ENTRIES = 4096;                    // matches the shipped archive
const TILE_EXTENT = 4096;

// --- byte / compression helpers -------------------------------------------

function asUint8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError('pmtiles-edit: expected binary data');
}

async function collect(stream) {
  const response = new Response(stream);
  return new Uint8Array(await response.arrayBuffer());
}

async function gzipBytes(bytes) {
  const input = asUint8(bytes);
  return collect(new Blob([input]).stream().pipeThrough(new CompressionStream('gzip')));
}

async function gunzipBytes(bytes) {
  const input = asUint8(bytes);
  if (input.byteLength < 2 || input[0] !== 0x1f || input[1] !== 0x8b) {
    throw new Error('pmtiles-edit: not a gzip stream');
  }
  return collect(new Blob([input]).stream().pipeThrough(new DecompressionStream('gzip')));
}

/** PMTiles v3 compression enum: 1 none, 2 gzip. */
async function decompress(bytes, kind) {
  const input = asUint8(bytes);
  if (kind === 1) return input;
  if (kind === 2) return gunzipBytes(input);
  throw new Error(`pmtiles-edit: unsupported compression ${kind} (only none/gzip are supported)`);
}

async function compress(bytes, kind) {
  const input = asUint8(bytes);
  if (kind === 1) return input;
  if (kind === 2) return gzipBytes(input);
  throw new Error(`pmtiles-edit: unsupported compression ${kind} (only none/gzip are supported)`);
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// --- varints / hilbert tile ids -------------------------------------------

function readVarint(buf, state) {
  let result = 0, shift = 0;
  for (;;) {
    if (state.p >= buf.length || shift > 49) {
      throw new Error('pmtiles-edit: truncated or oversized varint');
    }
    const b = buf[state.p++];
    result += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return result;
    shift += 7;
  }
}

function writeVarint(out, value) {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`pmtiles-edit: cannot encode varint ${value}`);
  }
  let v = Math.trunc(value);
  while (v >= 0x80) {
    out.push((v % 128) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
}

function rotate(a, x, y, rx, ry) {
  if (ry === 0) {
    if (rx !== 0) return [a - 1 - y, a - 1 - x];
    return [y, x];
  }
  return [x, y];
}

/** PMTiles v3 Hilbert-curve tile id from z/x/y. */
export function zxyToTileId(z, x, y) {
  let acc = ((1 << z) * (1 << z) - 1) / 3;
  let n = z - 1;
  let [sx, sy] = [x, y];
  for (let a = 1 << n; a > 0; a >>= 1) {
    const rx = sx & a, ry = sy & a;
    acc += (3 * rx ^ ry) * (1 << n);
    [sx, sy] = rotate(a, sx, sy, rx, ry);
    n--;
  }
  return acc;
}

/** Slippy tile x/y for a lon/lat at a zoom level. */
export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const latRad = lat * Math.PI / 180;
  return {
    x: Math.floor((lon + 180) / 360 * n),
    y: Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n),
  };
}

function lonLatToTilePixel(lon, lat, z, tx, ty, extent) {
  const n = 2 ** z;
  const xf = (lon + 180) / 360 * n;
  const latRad = lat * Math.PI / 180;
  const yf = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
  return [(xf - tx) * extent, (yf - ty) * extent];
}

// --- PMTiles header / directories -----------------------------------------

function getU64(view, off) {
  return view.getUint32(off + 4, true) * 2 ** 32 + view.getUint32(off, true);
}

function setU64(view, off, value) {
  const lo = value % 2 ** 32;
  const hi = Math.floor(value / 2 ** 32);
  view.setUint32(off, lo, true);
  view.setUint32(off + 4, hi, true);
}

function parseHeader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = new TextDecoder().decode(bytes.subarray(0, 7));
  if (magic !== PMTILES_MAGIC) throw new Error('pmtiles-edit: not a PMTiles archive');
  const version = view.getUint8(7);
  if (version !== 3) throw new Error(`pmtiles-edit: unsupported PMTiles version ${version}`);
  return {
    rootDirectoryOffset: getU64(view, 8),
    rootDirectoryLength: getU64(view, 16),
    metadataOffset: getU64(view, 24),
    metadataLength: getU64(view, 32),
    leafDirectoryOffset: getU64(view, 40),
    leafDirectoryLength: getU64(view, 48),
    tileDataOffset: getU64(view, 56),
    tileDataLength: getU64(view, 64),
    numAddressedTiles: getU64(view, 72),
    numTileEntries: getU64(view, 80),
    numTileContents: getU64(view, 88),
    clustered: view.getUint8(96),
    internalCompression: view.getUint8(97),
    tileCompression: view.getUint8(98),
    tileType: view.getUint8(99),
    minZoom: view.getUint8(100),
    maxZoom: view.getUint8(101),
    minLonE7: view.getInt32(102, true),
    minLatE7: view.getInt32(106, true),
    maxLonE7: view.getInt32(110, true),
    maxLatE7: view.getInt32(114, true),
    centerZoom: view.getUint8(118),
    centerLonE7: view.getInt32(119, true),
    centerLatE7: view.getInt32(123, true),
  };
}

function serializeHeader(header, dirs, metadataLength, tileDataLength) {
  const out = new Uint8Array(HEADER_SIZE);
  out.set(new TextEncoder().encode(PMTILES_MAGIC), 0);
  out[7] = 3;
  const view = new DataView(out.buffer);
  setU64(view, 8, HEADER_SIZE);
  setU64(view, 16, dirs.rootBytes.length);
  setU64(view, 24, HEADER_SIZE + dirs.rootBytes.length);
  setU64(view, 32, metadataLength);
  setU64(view, 40, HEADER_SIZE + dirs.rootBytes.length + metadataLength);
  setU64(view, 48, dirs.leafBytes.length);
  setU64(view, 56,
    HEADER_SIZE + dirs.rootBytes.length + metadataLength + dirs.leafBytes.length);
  setU64(view, 64, tileDataLength);
  setU64(view, 72, dirs.numAddressedTiles);
  setU64(view, 80, dirs.numTileEntries);
  setU64(view, 88, dirs.numTileContents);
  out[96] = header.clustered;
  out[97] = header.internalCompression;
  out[98] = header.tileCompression;
  out[99] = header.tileType;
  out[100] = header.minZoom;
  out[101] = header.maxZoom;
  view.setInt32(102, header.minLonE7, true);
  view.setInt32(106, header.minLatE7, true);
  view.setInt32(110, header.maxLonE7, true);
  view.setInt32(114, header.maxLatE7, true);
  out[118] = header.centerZoom;
  view.setInt32(119, header.centerLonE7, true);
  view.setInt32(123, header.centerLatE7, true);
  return out;
}

function deserializeDirectory(bytes) {
  const buf = asUint8(bytes);
  const state = { p: 0 };
  const n = readVarint(buf, state);
  const entries = [];
  let lastId = 0;
  for (let i = 0; i < n; i++) {
    const v = readVarint(buf, state);
    lastId += v;
    entries.push({ tileId: lastId, offset: 0, length: 0, runLength: 1 });
  }
  for (let i = 0; i < n; i++) entries[i].runLength = readVarint(buf, state);
  for (let i = 0; i < n; i++) entries[i].length = readVarint(buf, state);
  for (let i = 0; i < n; i++) {
    const v = readVarint(buf, state);
    if (v === 0 && i > 0) entries[i].offset = entries[i - 1].offset + entries[i - 1].length;
    else entries[i].offset = v - 1;
  }
  if (state.p !== buf.length) {
    throw new Error('pmtiles-edit: trailing bytes in tile directory');
  }
  return entries;
}

function serializeDirectory(entries) {
  const out = [];
  writeVarint(out, entries.length);
  let lastId = 0;
  for (const e of entries) {
    writeVarint(out, e.tileId - lastId);
    lastId = e.tileId;
  }
  for (const e of entries) writeVarint(out, e.runLength);
  for (const e of entries) writeVarint(out, e.length);
  let prevEnd = null;
  for (const e of entries) {
    if (prevEnd !== null && e.offset === prevEnd) writeVarint(out, 0);
    else writeVarint(out, e.offset + 1);
    prevEnd = e.offset + e.length;
  }
  return Uint8Array.from(out);
}

/** Find the directory entry covering a tile id (honours runLength). */
export function findTileEntry(entries, tileId) {
  let m = 0, n = entries.length - 1;
  while (m <= n) {
    const k = (n + m) >> 1;
    const cmp = tileId - entries[k].tileId;
    if (cmp > 0) m = k + 1;
    else if (cmp < 0) n = k - 1;
    else return entries[k];
  }
  if (n >= 0 && (entries[n].runLength === 0 || tileId - entries[n].tileId < entries[n].runLength)) {
    return entries[n];
  }
  return null;
}

/**
 * Parse a PMTiles v3 archive into its header, metadata, flat tile entries and
 * original tile-data slice. Directory decoding is async because internal
 * compression (gzip) uses the async DecompressionStream API.
 *
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {Promise<object>}
 */
export async function parsePmtiles(bytes) {
  const input = asUint8(bytes);
  if (input.byteLength < HEADER_SIZE) throw new Error('pmtiles-edit: truncated PMTiles header');
  const header = parseHeader(input);
  const metadataCompressed = input.subarray(
    header.metadataOffset, header.metadataOffset + header.metadataLength);
  const metadataBytes = await decompress(metadataCompressed, header.internalCompression);
  let metadata = {};
  try { metadata = JSON.parse(new TextDecoder().decode(metadataBytes)); }
  catch (e) { throw new Error(`pmtiles-edit: invalid JSON metadata: ${e.message}`); }

  const readDir = async (offset, length) => {
    const raw = input.subarray(offset, offset + length);
    return deserializeDirectory(await decompress(raw, header.internalCompression));
  };

  const entries = [];
  const visit = async (dirEntries, depth) => {
    for (const e of dirEntries) {
      if (e.runLength === 0) {
        if (depth >= 4) throw new Error('pmtiles-edit: directory nesting too deep');
        if (e.offset + e.length > header.leafDirectoryLength) {
          throw new Error('pmtiles-edit: leaf directory out of bounds');
        }
        const leaf = await readDir(header.leafDirectoryOffset + e.offset, e.length);
        await visit(leaf, depth + 1);
      } else {
        entries.push({ ...e });
      }
    }
  };
  const root = await readDir(header.rootDirectoryOffset, header.rootDirectoryLength);
  await visit(root, 0);
  entries.sort((a, b) => a.tileId - b.tileId);
  // Validate non-overlapping entries.
  for (let i = 1; i < entries.length; i++) {
    const prevEnd = entries[i - 1].tileId + entries[i - 1].runLength;
    if (entries[i].tileId < prevEnd) throw new Error('pmtiles-edit: overlapping tile directory entries');
  }
  const tileData = input.subarray(header.tileDataOffset, header.tileDataOffset + header.tileDataLength);
  return {
    bytes: input,
    header,
    metadata,
    metadataCompressed,
    entries,
    tileData,
  };
}

/** Compressed tile bytes from a parsed archive, or null when absent. */
export function getCompressedTile(archive, z, x, y) {
  const tileId = zxyToTileId(z, x, y);
  const entry = findTileEntry(archive.entries, tileId);
  if (!entry) return null;
  const start = entry.offset;
  const end = start + entry.length;
  if (start < 0 || end > archive.tileData.length) {
    throw new Error('pmtiles-edit: tile offset out of bounds');
  }
  return archive.tileData.subarray(start, end);
}

/** Decompressed tile bytes from a parsed archive, or null when absent. */
export async function readTile(archive, z, x, y) {
  const raw = getCompressedTile(archive, z, x, y);
  if (!raw) return null;
  return decompress(raw, archive.header.tileCompression);
}

// --- MVT reader / writer ---------------------------------------------------

class Reader {
  constructor(bytes, pos = 0, end = bytes.length) {
    this.b = bytes; this.p = pos; this.e = end;
  }
  get done() { return this.p >= this.e; }
  varint() {
    return readVarint(this.b, this);
  }
  skip(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) this.p += this.varint();
    else if (wire === 5) this.p += 4;
    else throw new Error(`pmtiles-edit: unsupported protobuf wire type ${wire}`);
    if (this.p > this.e) throw new Error('pmtiles-edit: field exceeds message');
  }
  sub() {
    const len = this.varint();
    if (len < 0 || this.p + len > this.e) throw new Error('pmtiles-edit: field length exceeds message');
    const r = new Reader(this.b, this.p, this.p + len);
    this.p += len;
    return r;
  }
  bytes() {
    const len = this.varint();
    if (len < 0 || this.p + len > this.e) throw new Error('pmtiles-edit: field length exceeds message');
    const out = this.b.subarray(this.p, this.p + len);
    this.p += len;
    return out;
  }
  string() {
    return new TextDecoder().decode(this.bytes());
  }
}

function zigzagDecode(n) {
  return n & 1 ? -((n + 1) >> 1) : n >> 1;
}

function zigzagEncode(n) {
  return n >= 0 ? n * 2 : -n * 2 - 1;
}

function fieldVarint(field, value) {
  const out = [];
  writeVarint(out, (field << 3) | 0);
  writeVarint(out, value);
  return Uint8Array.from(out);
}

function fieldBytes(field, payload) {
  const out = [];
  writeVarint(out, (field << 3) | 2);
  writeVarint(out, payload.length);
  return concatBytes([Uint8Array.from(out), payload]);
}

function fieldString(field, str) {
  return fieldBytes(field, new TextEncoder().encode(str));
}

function decodeValue(raw) {
  const r = new Reader(raw);
  const v = {};
  while (!r.done) {
    const tag = r.varint();
    const field = tag >> 3, wire = tag & 7;
    if (field === 1 && wire === 2) { v.type = 'string'; v.value = r.string(); }
    else if (field === 2 && wire === 5) {
      const slice = raw.slice(r.p, r.p + 4); r.p += 4;
      v.type = 'float';
      v.value = new DataView(slice.buffer, slice.byteOffset, 4).getFloat32(0, true);
    } else if (field === 3 && wire === 1) {
      const slice = raw.slice(r.p, r.p + 8); r.p += 8;
      v.type = 'double';
      v.value = new DataView(slice.buffer, slice.byteOffset, 8).getFloat64(0, true);
    } else if (field === 4 && wire === 0) {
      const n = r.varint();
      // Protobuf int64 is signed two's complement on the wire. Small positive
      // values are plain varints; negative/full-width values come in > 2^31.
      v.type = 'int';
      v.value = n >= 2 ** 63 ? n - 2 ** 64 : n;
      if (n > 2 ** 53) v.value = Number(BigInt.asIntN(64, BigInt(n)));
    } else if (field === 5 && wire === 0) { v.type = 'uint'; v.value = r.varint(); }
    else if (field === 6 && wire === 0) { v.type = 'sint'; v.value = zigzagDecode(r.varint()); }
    else if (field === 7 && wire === 0) { v.type = 'bool'; v.value = !!r.varint(); }
    else if (wire === 2) r.skip(wire);
    else r.skip(wire);
  }
  return v;
}

function encodeValue(value) {
  if (typeof value === 'string') return fieldString(1, value);
  if (typeof value === 'boolean') return fieldVarint(7, value ? 1 : 0);
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= 2 ** 32) {
      return fieldVarint(4, value);
    }
    if (Number.isInteger(value) && value < 0 && value >= -(2 ** 31)) {
      const out = [];
      writeVarint(out, (6 << 3) | 0);
      writeVarint(out, zigzagEncode(value));
      return Uint8Array.from(out);
    }
    const out = new Uint8Array(9);
    out[0] = (3 << 3) | 1;
    new DataView(out.buffer).setFloat64(1, value, true);
    return out;
  }
  throw new Error(`pmtiles-edit: unsupported property value type ${typeof value}`);
}

function valuesEqual(a, b) {
  return a && b && a.type === b.type && a.value === b.value;
}

function layerNameFromPayload(payload) {
  const r = new Reader(payload);
  while (!r.done) {
    const tag = r.varint();
    const field = tag >> 3, wire = tag & 7;
    if (field === 1 && wire === 2) return r.string();
    r.skip(wire);
  }
  return '';
}

function parseLayer(payload) {
  const r = new Reader(payload);
  const layer = {
    name: '', features: [], keys: [], values: [], extent: TILE_EXTENT,
    version: 2, other: [],
  };
  while (!r.done) {
    const start = r.p;
    const tag = r.varint();
    const field = tag >> 3, wire = tag & 7;
    if (field === 1 && wire === 2) layer.name = r.string();
    else if (field === 2 && wire === 2) layer.features.push(r.bytes());
    else if (field === 3 && wire === 2) layer.keys.push(r.string());
    else if (field === 4 && wire === 2) {
      const raw = r.bytes();
      layer.values.push({ raw, decoded: decodeValue(raw) });
    } else if (field === 5 && wire === 0) layer.extent = r.varint();
    else if (field === 15 && wire === 0) layer.version = r.varint();
    else {
      // Preserve unknown fields byte-for-byte.
      if (wire === 0) r.varint();
      else if (wire === 1) r.p += 8;
      else if (wire === 2) r.varint();
      else if (wire === 5) r.p += 4;
      else throw new Error(`pmtiles-edit: unsupported MVT layer wire type ${wire}`);
      if (r.p > r.e) throw new Error('pmtiles-edit: MVT layer field exceeds message');
      layer.other.push(payload.subarray(start, r.p));
    }
  }
  return layer;
}

function serializeLayer(layer) {
  const parts = [
    fieldString(1, layer.name),
    ...layer.features.map((f) => fieldBytes(2, f)),
    ...layer.keys.map((k) => fieldString(3, k)),
    ...layer.values.map((v) => fieldBytes(4, v.raw)),
  ];
  if (layer.extent !== undefined) parts.push(fieldVarint(5, layer.extent));
  if (layer.version !== undefined) parts.push(fieldVarint(15, layer.version));
  parts.push(...layer.other);
  return concatBytes(parts);
}

function clipSegment(a, b, minX, minY, maxX, maxY) {
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const p = [-dx, dx, -dy, dy];
  const q = [a[0] - minX, maxX - a[0], a[1] - minY, maxY - a[1]];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
      else { if (t < t0) return null; if (t < t1) t1 = t; }
    }
  }
  return [
    [a[0] + t0 * dx, a[1] + t0 * dy],
    [a[0] + t1 * dx, a[1] + t1 * dy],
  ];
}

function clipLineString(points, minX, minY, maxX, maxY) {
  const parts = [];
  let cur = null;
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
  for (let i = 1; i < points.length; i++) {
    const seg = clipSegment(points[i - 1], points[i], minX, minY, maxX, maxY);
    if (!seg) { cur = null; continue; }
    const [a, b] = seg;
    if (cur && same(cur[cur.length - 1], a)) cur.push(b);
    else { cur = [a, b]; parts.push(cur); }
  }
  return parts.filter((p) => p.length >= 2);
}

function clipRing(ring, minX, minY, maxX, maxY) {
  // Sutherland-Hodgman against four axis-aligned edges.
  let pts = ring.slice();
  const edges = [
    (p) => p[0] >= minX, (p) => p[0] <= maxX,
    (p) => p[1] >= minY, (p) => p[1] <= maxY,
  ];
  const intersect = (a, b, edge) => {
    if (edge === 0) { const t = (minX - a[0]) / (b[0] - a[0]); return [minX, a[1] + t * (b[1] - a[1])]; }
    if (edge === 1) { const t = (maxX - a[0]) / (b[0] - a[0]); return [maxX, a[1] + t * (b[1] - a[1])]; }
    if (edge === 2) { const t = (minY - a[1]) / (b[1] - a[1]); return [a[0] + t * (b[0] - a[0]), minY]; }
    const t = (maxY - a[1]) / (b[1] - a[1]);
    return [a[0] + t * (b[0] - a[0]), maxY];
  };
  for (let e = 0; e < 4 && pts.length; e++) {
    const inside = edges[e];
    const next = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ain = inside(a), bin = inside(b);
      if (ain) next.push(a);
      if (ain !== bin) next.push(intersect(a, b, e));
    }
    pts = next;
  }
  return pts;
}

function encodeGeometry(type, parts) {
  const geom = [];
  let cx = 0, cy = 0;
  const emitMove = (pt) => {
    const cmd = (1 << 3) | 1;
    writeVarint(geom, cmd);
    const x = Math.round(pt[0]), y = Math.round(pt[1]);
    writeVarint(geom, zigzagEncode(x - cx));
    writeVarint(geom, zigzagEncode(y - cy));
    cx = x; cy = y;
  };
  const emitLine = (pts) => {
    writeVarint(geom, ((pts.length - 1) << 3) | 2);
    for (let i = 1; i < pts.length; i++) {
      const x = Math.round(pts[i][0]), y = Math.round(pts[i][1]);
      writeVarint(geom, zigzagEncode(x - cx));
      writeVarint(geom, zigzagEncode(y - cy));
      cx = x; cy = y;
    }
  };
  if (type === 'Point') {
    emitMove(parts[0]);
  } else if (type === 'LineString') {
    for (const part of parts) {
      emitMove(part[0]);
      emitLine(part);
    }
  } else if (type === 'Polygon') {
    for (const ring of parts) {
      emitMove(ring[0]);
      emitLine(ring);
      writeVarint(geom, (1 << 3) | 7);   // ClosePath, count 1
    }
  }
  return Uint8Array.from(geom);
}

function normalizeFeature(geometry, properties) {
  if (!geometry || !geometry.type) throw new Error('pmtiles-edit: feature geometry is required');
  const props = properties && typeof properties === 'object' ? properties : {};
  return { geometry, properties: props };
}

function prepareParts(feature, tile, extent) {
  const { geometry } = feature;
  const buffer = Math.max(16, Math.round(extent / 32));
  const minX = -buffer, minY = -buffer, maxX = extent + buffer, maxY = extent + buffer;
  const toPx = (pt) => lonLatToTilePixel(pt[0], pt[1], tile.z, tile.x, tile.y, extent);
  if (geometry.type === 'Point') {
    const p = toPx(geometry.coordinates);
    if (p[0] < 0 || p[0] > extent || p[1] < 0 || p[1] > extent) return null;
    return { mvtType: 1, parts: [p] };
  }
  if (geometry.type === 'LineString') {
    const pts = geometry.coordinates.map(toPx);
    const parts = clipLineString(pts, minX, minY, maxX, maxY);
    if (!parts.length) return null;
    return { mvtType: 2, parts };
  }
  if (geometry.type === 'Polygon') {
    const rings = [];
    for (const ringLL of geometry.coordinates) {
      let ring = ringLL.map(toPx);
      if (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0]
          && ring[0][1] === ring[ring.length - 1][1]) ring = ring.slice(0, -1);
      const clipped = clipRing(ring, minX, minY, maxX, maxY);
      if (clipped.length >= 3) rings.push(clipped);
    }
    if (!rings.length) return null;
    return { mvtType: 3, parts: rings };
  }
  throw new Error(`pmtiles-edit: unsupported geometry type ${geometry.type}`);
}

/**
 * Add one GeoJSON feature to an MVT layer of a tile.
 *
 * Existing layers/features/values are preserved; only the target layer is
 * re-encoded with the new feature appended. The geometry is projected into the
 * tile's local pixel space and clipped to the tile buffer. Returns `modified:
 * false` when the feature does not intersect this tile.
 *
 * @param {Uint8Array} tileBytes decompressed MVT bytes
 * @param {string} layerName target source-layer name
 * @param {{type:string,coordinates:any}} geometry GeoJSON geometry in lon/lat
 * @param {object} properties feature properties
 * @param {{z:number,x:number,y:number}} tile
 * @param {{extent?:number}} [opts]
 */
export function addGeoJsonFeatureToMvt(tileBytes, layerName, geometry, properties,
  tile, opts = {}) {
  const bytes = asUint8(tileBytes);
  const feature = normalizeFeature(geometry, properties);
  const r = new Reader(bytes);
  const layers = [];   // {name, raw, payload}
  while (!r.done) {
    const start = r.p;
    const tag = r.varint();
    const field = tag >> 3, wire = tag & 7;
    if (field === 3 && wire === 2) {
      const payload = r.bytes();
      const raw = bytes.subarray(start, r.p);
      layers.push({ name: layerNameFromPayload(payload), raw, payload });
    } else {
      r.skip(wire);
      layers.push({ name: null, raw: bytes.subarray(start, r.p), payload: null });
    }
  }
  let target = layers.find((l) => l.name === layerName);
  let layer;
  let isNew = false;
  if (target) {
    layer = parseLayer(target.payload);
  } else {
    isNew = true;
    layer = {
      name: layerName, features: [], keys: [], values: [],
      extent: opts.extent ?? TILE_EXTENT, version: 2, other: [],
    };
  }
  const prepared = prepareParts(feature, tile, layer.extent);
  if (!prepared) return { bytes, modified: false };

  const keyIndex = new Map(layer.keys.map((k, i) => [k, i]));
  const tags = [];
  for (const [key, value] of Object.entries(feature.properties)) {
    if (value === null || value === undefined) continue;
    let ki = keyIndex.get(key);
    if (ki === undefined) {
      ki = layer.keys.length;
      layer.keys.push(key);
      keyIndex.set(key, ki);
    }
    const encoded = encodeValue(value);
    const decoded = decodeValue(encoded);
    let vi = layer.values.findIndex((v) => valuesEqual(v.decoded, decoded));
    if (vi < 0) {
      vi = layer.values.length;
      layer.values.push({ raw: encoded, decoded });
    }
    tags.push(ki, vi);
  }
  const tagBytes = [];
  for (const t of tags) writeVarint(tagBytes, t);
  const geomBytes = encodeGeometry(
    prepared.mvtType === 1 ? 'Point' : prepared.mvtType === 3 ? 'Polygon' : 'LineString',
    prepared.parts);
  const featurePayload = concatBytes([
    tags.length ? fieldBytes(2, Uint8Array.from(tagBytes)) : new Uint8Array(0),
    fieldVarint(3, prepared.mvtType),
    fieldBytes(4, geomBytes),
  ]);
  layer.features.push(featurePayload);
  const layerPayload = serializeLayer(layer);
  const layerField = fieldBytes(3, layerPayload);

  const outLayers = [];
  if (isNew) {
    for (const l of layers) outLayers.push(l.raw);
    outLayers.push(layerField);
  } else {
    for (const l of layers) outLayers.push(l === target ? layerField : l.raw);
  }
  return { bytes: concatBytes(outLayers), modified: true };
}

// Alias for readers that prefer a shorter name.
export const patchMvtTile = addGeoJsonFeatureToMvt;

// --- PMTiles archive patching ---------------------------------------------

function featureBBox(geometry) {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  const bump = (pt) => {
    if (pt[0] < minLon) minLon = pt[0];
    if (pt[0] > maxLon) maxLon = pt[0];
    if (pt[1] < minLat) minLat = pt[1];
    if (pt[1] > maxLat) maxLat = pt[1];
  };
  if (geometry.type === 'Point') bump(geometry.coordinates);
  else if (geometry.type === 'LineString') for (const p of geometry.coordinates) bump(p);
  else if (geometry.type === 'Polygon') for (const ring of geometry.coordinates) for (const p of ring) bump(p);
  else throw new Error(`pmtiles-edit: unsupported geometry type ${geometry.type}`);
  if (!isFinite(minLon)) throw new Error('pmtiles-edit: empty geometry');
  return { minLon, minLat, maxLon, maxLat };
}

function tileRangeForBBox(bbox, z) {
  const n = 2 ** z;
  const toY = (lat) => Math.floor((1 - Math.log(
    Math.tan(lat * Math.PI / 180) + 1 / Math.cos(lat * Math.PI / 180)) / Math.PI) / 2 * n);
  const yA = toY(bbox.minLat), yB = toY(bbox.maxLat);
  return {
    minX: Math.floor((bbox.minLon + 180) / 360 * n),
    maxX: Math.floor((bbox.maxLon + 180) / 360 * n),
    minY: Math.min(yA, yB),
    maxY: Math.max(yA, yB),
  };
}

function mergeEntries(entries) {
  const out = [];
  for (const e of entries) {
    const last = out[out.length - 1];
    if (last && last.runLength === e.runLength && last.runLength > 0
        && last.offset === e.offset && last.length === e.length
        && last.tileId + last.runLength === e.tileId) {
      last.runLength += e.runLength;
    } else out.push({ ...e });
  }
  return out;
}

function applyTilePatchesToEntries(entries, patches) {
  // patches: Map<tileId, {offset,length}>. Split run-length entries when a
  // patched tile falls inside a run, and insert new entries for absent tiles.
  const patchedIds = [...patches.keys()].sort((a, b) => a - b);
  let nextPatch = 0;
  const out = [];
  for (const e of entries) {
    const start = e.tileId;
    const end = e.tileId + e.runLength - 1;
    while (nextPatch < patchedIds.length && patchedIds[nextPatch] < start) {
      const id = patchedIds[nextPatch++];
      const p = patches.get(id);
      out.push({ tileId: id, offset: p.offset, length: p.length, runLength: 1 });
    }
    if (nextPatch >= patchedIds.length || patchedIds[nextPatch] > end) {
      out.push({ ...e });
      continue;
    }
    let cursor = start;
    while (nextPatch < patchedIds.length && patchedIds[nextPatch] <= end) {
      const id = patchedIds[nextPatch++];
      if (id > cursor) {
        out.push({ tileId: cursor, offset: e.offset, length: e.length, runLength: id - cursor });
      }
      const p = patches.get(id);
      out.push({ tileId: id, offset: p.offset, length: p.length, runLength: 1 });
      cursor = id + 1;
    }
    if (cursor <= end) {
      out.push({ tileId: cursor, offset: e.offset, length: e.length, runLength: end - cursor + 1 });
    }
  }
  while (nextPatch < patchedIds.length) {
    const id = patchedIds[nextPatch++];
    const p = patches.get(id);
    out.push({ tileId: id, offset: p.offset, length: p.length, runLength: 1 });
  }
  out.sort((a, b) => a.tileId - b.tileId);
  return mergeEntries(out);
}

async function buildDirectories(entries, internalCompression) {
  let leafSize = LEAF_DIR_ENTRIES;
  for (;;) {
    const useLeaves = entries.length > leafSize;
    let rootEntries;
    let leafChunks = [];
    let leafBytes = new Uint8Array(0);
    if (!useLeaves) {
      rootEntries = entries;
    } else {
      let leafOffset = 0;
      const leafParts = [];
      rootEntries = [];
      for (let i = 0; i < entries.length; i += leafSize) {
        const chunk = entries.slice(i, i + leafSize);
        leafChunks.push(chunk);
        const compressed = await compress(serializeDirectory(chunk), internalCompression);
        rootEntries.push({
          tileId: chunk[0].tileId,
          offset: leafOffset,
          length: compressed.length,
          runLength: 0,
        });
        leafParts.push(compressed);
        leafOffset += compressed.length;
      }
      leafBytes = concatBytes(leafParts);
    }
    const rootRaw = serializeDirectory(rootEntries);
    const rootBytes = await compress(rootRaw, internalCompression);
    if (rootBytes.length <= MAX_ROOT_DIR_BYTES) {
      return {
        rootBytes,
        leafBytes,
        numAddressedTiles: entries.reduce((sum, e) => sum + e.runLength, 0),
        numTileEntries: entries.length,
        numTileContents: new Set(entries.map((e) => `${e.offset}:${e.length}`)).size,
      };
    }
    // Root too large: use/fewer larger leaf directories so the root shrinks.
    if (!useLeaves) {
      if (entries.length <= 1) throw new Error('pmtiles-edit: root directory exceeds 16 KiB limit');
      leafSize = Math.max(1, Math.ceil(entries.length / 4));
    } else leafSize *= 2;
    if (leafSize > entries.length) throw new Error('pmtiles-edit: cannot fit directory in root size limit');
  }
}

/**
 * Patch a PMTiles archive by adding GeoJSON features to vector-tile layers.
 *
 * @param {Uint8Array|ArrayBuffer} archiveBytes original PMTiles bytes
 * @param {Array<{
 *   layer: string,
 *   geometry: {type:string, coordinates:any},
 *   properties?: object,
 *   zooms?: number[]
 * }>} edits
 * @param {{zooms?: number[]}} [opts]
 * @returns {Promise<{bytes:Uint8Array, stats:object}>}
 */
export async function patchPmtiles(archiveBytes, edits, opts = {}) {
  const archive = await parsePmtiles(archiveBytes);
  const { header } = archive;
  if (header.tileType !== 1 && header.tileType !== 6) {
    throw new Error(`pmtiles-edit: unsupported tile type ${header.tileType} (expected MVT)`);
  }
  if (!Array.isArray(edits) || !edits.length) {
    throw new Error('pmtiles-edit: no feature edits supplied');
  }
  // Group features by the tile they touch.
  const tileRequests = new Map();   // `${z}/${x}/${y}` -> {z,x,y,features:[]}
  const editedLayers = new Set();
  for (const edit of edits) {
    if (!edit?.layer || !edit?.geometry) throw new Error('pmtiles-edit: edit needs layer + geometry');
    const geometry = edit.geometry;
    featureBBox(geometry);   // validate early
    const zooms = edit.zooms ?? opts.zooms ?? [header.maxZoom];
    if (!Array.isArray(zooms) || !zooms.length) throw new Error('pmtiles-edit: no zooms selected');
    for (const z of zooms) {
      if (!Number.isInteger(z) || z < header.minZoom || z > header.maxZoom) {
        throw new Error(`pmtiles-edit: zoom ${z} is outside archive range ${header.minZoom}-${header.maxZoom}`);
      }
      const range = tileRangeForBBox(featureBBox(geometry), z);
      const tileCount = (range.maxX - range.minX + 1) * (range.maxY - range.minY + 1);
      if (tileCount > 512) throw new Error('pmtiles-edit: feature spans too many tiles; simplify it');
      for (let x = range.minX; x <= range.maxX; x++) {
        for (let y = range.minY; y <= range.maxY; y++) {
          if (x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) continue;
          const key = `${z}/${x}/${y}`;
          let req = tileRequests.get(key);
          if (!req) tileRequests.set(key, req = { z, x, y, features: [] });
          req.features.push({
            layer: edit.layer, geometry, properties: edit.properties ?? {},
          });
        }
      }
      editedLayers.add(edit.layer);
    }
  }

  // Process each touched tile once; append modified compressed tiles to the
  // end of the original tile-data section.
  const patches = new Map();   // tileId -> {offset,length}
  const newTileParts = [];
  let newTileBytes = 0;
  for (const req of tileRequests.values()) {
    const tileId = zxyToTileId(req.z, req.x, req.y);
    let tileBytes = new Uint8Array(0);
    const compressed = getCompressedTile(archive, req.z, req.x, req.y);
    if (compressed) tileBytes = await decompress(compressed, header.tileCompression);
    let modified = false;
    for (const f of req.features) {
      const res = addGeoJsonFeatureToMvt(
        tileBytes, f.layer, f.geometry, f.properties, { z: req.z, x: req.x, y: req.y });
      if (res.modified) { tileBytes = res.bytes; modified = true; }
    }
    if (!modified) continue;
    const outCompressed = await compress(tileBytes, header.tileCompression);
    const offset = archive.tileData.length + newTileBytes;
    patches.set(tileId, { offset, length: outCompressed.length });
    newTileParts.push(outCompressed);
    newTileBytes += outCompressed.length;
  }
  if (!patches.size) {
    return {
      bytes: asUint8(archiveBytes),
      stats: {
        tilesModified: 0, tilesAdded: 0, bytesBefore: archiveBytes.byteLength ?? archiveBytes.length,
        bytesAfter: archiveBytes.byteLength ?? archiveBytes.length,
      },
    };
  }

  const entries = applyTilePatchesToEntries(archive.entries, patches);
  const dirs = await buildDirectories(entries, header.internalCompression);

  // Update TileJSON metadata so any new layer/properties are advertised.
  const metadata = structuredClone(archive.metadata);
  if (!Array.isArray(metadata.vector_layers)) metadata.vector_layers = [];
  for (const layerName of editedLayers) {
    let vl = metadata.vector_layers.find((l) => l.id === layerName);
    if (!vl) {
      vl = { id: layerName, fields: {}, minzoom: header.minZoom, maxzoom: header.maxZoom };
      metadata.vector_layers.push(vl);
    }
    if (!vl.fields) vl.fields = {};
    for (const edit of edits) {
      if (edit.layer !== layerName) continue;
      for (const [k, v] of Object.entries(edit.properties ?? {})) {
        if (v == null) continue;
        const type = typeof v === 'string' ? 'String'
          : typeof v === 'boolean' ? 'Boolean' : 'Number';
        if (!vl.fields[k]) vl.fields[k] = type;
      }
    }
  }
  const metadataBytes = new TextEncoder().encode(JSON.stringify(metadata));
  const metadataCompressed = await compress(metadataBytes, header.internalCompression);

  const tileDataLength = archive.tileData.length + newTileBytes;
  // Appended replacement tile blobs live at the end of the tile-data section,
  // so the output is no longer guaranteed to be clustered by tile id.
  const outHeader = { ...header, clustered: 0 };
  const headerBytes = serializeHeader(outHeader, dirs, metadataCompressed.length, tileDataLength);
  const bytes = concatBytes([
    headerBytes,
    dirs.rootBytes,
    metadataCompressed,
    dirs.leafBytes,
    archive.tileData,
    ...newTileParts,
  ]);
  const bytesBefore = asUint8(archiveBytes).length;
  return {
    bytes,
    stats: {
      tilesModified: patches.size,
      tilesAdded: [...patches.keys()].filter((id) => !archive.entries.some(
        (e) => id >= e.tileId && id < e.tileId + e.runLength)).length,
      entriesBefore: archive.entries.length,
      entriesAfter: entries.length,
      bytesBefore,
      bytesAfter: bytes.length,
      metadataChanged: true,
    },
  };
}

/** True when a parsed archive declares a vector layer name. */
export function hasLayer(archive, name) {
  return (archive.metadata?.vector_layers ?? []).some((l) => l.id === name);
}
