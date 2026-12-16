import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  parsePmtiles, patchPmtiles, readTile, getCompressedTile, lonLatToTile,
} from './pmtiles-edit.mjs';
import { decodeMvtRoads } from './osm.mjs';
import { pmtilesGetZxy } from './pmtiles-node.mjs';

const ARCHIVE = new URL('./scak.pmtiles', import.meta.url);
const bytes = new Uint8Array(readFileSync(ARCHIVE));

function serveWithRange(data) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
      if (!m) {
        res.writeHead(200, { 'Content-Length': data.length });
        res.end(Buffer.from(data));
        return;
      }
      const start = Number(m[1]);
      const end = Math.min(data.length, Number(m[2]) + 1);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${start}-${end - 1}/${data.length}`,
        'Content-Length': end - start,
      });
      res.end(Buffer.from(data.subarray(start, end)));
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/archive.pmtiles` });
    });
  });
}

test('parse real scak.pmtiles header and directory entries', async () => {
  const archive = await parsePmtiles(bytes);
  assert.equal(archive.header.minZoom, 0);
  assert.equal(archive.header.maxZoom, 15);
  assert.equal(archive.header.tileCompression, 2);
  assert.ok(archive.entries.length > 30000);
  assert.ok(archive.metadata.vector_layers.some((l) => l.id === 'roads'));
});

test('patch a roads crossing into scak.pmtiles and read it back via PMTiles', async () => {
  const lon = -149.83224, lat = 61.189856;
  const archive = await parsePmtiles(bytes);
  const z = archive.header.maxZoom;
  const tile = lonLatToTile(lon, lat, z);
  const geometry = {
    type: 'LineString',
    coordinates: [[lon - 0.00005, lat - 0.00003], [lon + 0.00005, lat + 0.00003]],
  };
  const properties = {
    kind: 'path', kind_detail: 'crossing', sort_rank: 800, min_zoom: 28,
    name: 'Editor Test Crosswalk',
  };
  const result = await patchPmtiles(bytes, [{ layer: 'roads', geometry, properties, zooms: [z] }]);
  assert.equal(result.stats.tilesModified, 1);
  assert.equal(result.stats.tilesAdded, 0);
  assert.ok(result.bytes.length > bytes.length);

  const patched = await parsePmtiles(result.bytes);
  assert.equal(patched.header.clustered, 0);
  assert.ok(127 + patched.header.rootDirectoryLength <= 16384);
  assert.equal(patched.entries.length, archive.entries.length);

  const newTileBytes = await readTile(patched, z, tile.x, tile.y);
  const roads = decodeMvtRoads(newTileBytes);
  const added = roads.find((f) => f.name === 'Editor Test Crosswalk');
  assert.ok(added, 'added feature is present');
  assert.equal(added.kind, 'path');
  assert.equal(added.kindDetail, 'crossing');
  assert.equal(added.polylines[0].length, 2);

  const oldTileBytes = await readTile(archive, z, tile.x, tile.y);
  const oldRoads = decodeMvtRoads(oldTileBytes);
  assert.equal(roads.length, oldRoads.length + 1);
  for (const old of oldRoads) {
    assert.ok(roads.some((f) => (f.name ?? '') === (old.name ?? '')
      && f.kind === old.kind && f.kindDetail === old.kindDetail),
    'existing road features are preserved');
  }

  // A neighbouring tile that was not touched should be byte-identical.
  const neighbour = { x: tile.x + 1, y: tile.y };
  const beforeRaw = getCompressedTile(archive, z, neighbour.x, neighbour.y);
  const afterRaw = getCompressedTile(patched, z, neighbour.x, neighbour.y);
  assert.ok(beforeRaw && afterRaw);
  assert.deepEqual(afterRaw, beforeRaw);

  // Validate with the dependency-free PMTiles v3 reader over HTTP Range.
  const { server, url } = await serveWithRange(result.bytes);
  try {
    const tileBuf = await pmtilesGetZxy(url, z, tile.x, tile.y);
    assert.ok(tileBuf);
    const fromReader = decodeMvtRoads(new Uint8Array(tileBuf));
    assert.ok(fromReader.some((f) => f.name === 'Editor Test Crosswalk'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('patch into a layer that does not exist in a tile metadata adds it', async () => {
  const lon = -149.83224, lat = 61.189856;
  const archive = await parsePmtiles(bytes);
  const z = archive.header.maxZoom;
  const tile = lonLatToTile(lon, lat, z);
  const result = await patchPmtiles(bytes, [{
    layer: 'crosswalks',
    geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { kind: 'crossing', width_m: 3.5 },
    zooms: [z],
  }]);
  const patched = await parsePmtiles(result.bytes);
  const vl = patched.metadata.vector_layers.find((l) => l.id === 'crosswalks');
  assert.ok(vl, 'metadata advertises the new layer');
  assert.equal(vl.fields.kind, 'String');
  assert.equal(vl.fields.width_m, 'Number');
  assert.equal(getCompressedTile(patched, z, tile.x, tile.y) != null, true);
});
