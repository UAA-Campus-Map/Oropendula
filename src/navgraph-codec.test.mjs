/**
 * Codec round-trip tests.
 *
 * Run: node --test navgraph-codec.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildGraphState, graphFromState } from './navgraph.mjs';
import {
  encodeFloorBlock, encodeBundle, encodeBundleFromBlocks,
  decodeBundle, decodeFloor, floorGraphState,
} from './navgraph-codec.mjs';
import { gzipBytes, gunzipBytes } from './navgraph-codec-io.mjs';
import { navGraphInputs } from './navgraph-source.mjs';
import { makeBundleGraph } from './navgraph-bundle-runtime.mjs';
import { makeToLL } from './geo.mjs';

const CONFIG = JSON.parse(readFileSync(new URL('./buildings-config.json', import.meta.url), 'utf8'));

function syntheticState() {
  const nodes = [[0, 0], [1, 0], [0.5, 1]];
  const adj = [
    [[1, 1]],
    [[0, 1], [2, Math.sqrt(1.25)]],
    [[1, Math.sqrt(1.25)]],
  ];
  const W = 4, H = 3;
  return {
    origin: { lon: -149.8, lat: 61.19 },
    scale: { lon: 111412.84, lat: 111132.92 },
    OX: -1, OY: -1, W, H,
    nodes,
    adj,
    blocked: Uint8Array.from([0, 0, 1, 1, 0, 1, 0, 0, 1, 0, 0, 0]),
    stats: { nodes: 3, edges: 2, cells: 12 },
  };
}

function realFloor(buildingId, floorId, opts = {}) {
  const building = CONFIG.find((b) => b.id === buildingId);
  assert.ok(building, `missing building ${buildingId}`);
  const floor = building.floors.find((f) => f.floorId === floorId);
  assert.ok(floor, `missing floor ${buildingId} ${floorId}`);
  const data = JSON.parse(readFileSync(new URL('./' + floor.url.replace(/^\//, ''), import.meta.url), 'utf8'));
  const toLL = makeToLL(building, floor);
  const { lines, doors } = navGraphInputs(building, floor, data, toLL);
  return { building, floor, inputs: { lines, doors }, state: buildGraphState(lines, doors, opts) };
}

function compareState(source, decoded) {
  assert.equal(decoded.nodes.length, source.nodes.length);
  for (let i = 0; i < source.nodes.length; i++) {
    assert.deepEqual(decoded.nodes[i], source.nodes[i], `node ${i}`);
  }
  assert.deepEqual(decoded.blocked, source.blocked, 'blocked raster');

  // Decoded adjacency is canonical upper-triangle CSR. Compare undirected
  // neighbour sets/weights per node, independent of insertion order (the
  // face-sharing pass appends edges after visibility edges in buildGraphState).
  const rows = Array.from({ length: source.adj.length }, () => []);
  const { nodes, adjOffsets, adjNeighbors } = decoded;
  for (let i = 0; i < nodes.length; i++) {
    for (let k = adjOffsets[i]; k < adjOffsets[i + 1]; k++) {
      const j = adjNeighbors[k];
      const dx = nodes[j][0] - nodes[i][0], dy = nodes[j][1] - nodes[i][1];
      const d = Math.sqrt(dx * dx + dy * dy);
      rows[i].push([j, d]);
      rows[j].push([i, d]);
    }
  }
  for (let i = 0; i < source.adj.length; i++) {
    const expected = source.adj[i].slice().sort((a, b) => a[0] - b[0]);
    const actual = rows[i].sort((a, b) => a[0] - b[0]);
    assert.equal(actual.length, expected.length, `degree ${i}`);
    for (let k = 0; k < actual.length; k++) {
      assert.equal(actual[k][0], expected[k][0], `neighbour ${i}/${k}`);
      assert.ok(Math.abs(actual[k][1] - expected[k][1]) < 1e-12, `weight ${i}/${k}`);
    }
  }
  return rows;
}

function llOf(state, node) {
  return [
    state.origin.lon + node[0] / state.scale.lon,
    state.origin.lat + node[1] / state.scale.lat,
  ];
}

function compareRoutes(source, decoded, points) {
  const a = graphFromState(source);
  const b = graphFromState(decoded);
  let checked = 0;
  for (const [start, end] of points) {
    const pa = a.findPath(start, end);
    const pb = b.findPath(start, end);
    assert.deepEqual(pb, pa, `route ${start} -> ${end}`);
    if (pa) checked++;
  }
  assert.ok(checked > 0, 'expected at least one reachable route');
}

test('synthetic floor block round-trip', () => {
  const state = syntheticState();
  const { block, meta } = encodeFloorBlock(state, { sourceHash: 'abc123' });
  assert.equal(meta.sourceHash, 'abc123');
  const decoded = decodeFloor({ ...meta, floorId: '01' }, block);
  assert.equal(decoded.sourceHash, 'abc123');
  compareState(state, decoded);
});

test('buildGraphState returns no heading-field state and CSR graph parity', () => {
  const cached = realFloor('AS102', '01');
  assert.equal('passages' in cached.state, false);
  const bytes = encodeBundle({ buildingId: 'AS102', floors: [{ floorId: '01', state: cached.state }] });
  const decoded = decodeBundle(bytes).floors[0];
  const graph = makeBundleGraph(decoded);
  assert.equal('headingField' in graph, false);
  assert.equal('ensureHeadingField' in graph, false);
  const sourceGraph = graphFromState(cached.state);
  const n = cached.state.nodes.length;
  const start = llOf(cached.state, cached.state.nodes[0]);
  const end = llOf(cached.state, cached.state.nodes[n - 1]);
  assert.deepEqual(graph.findPath(start, end), sourceGraph.findPath(start, end));
});

test('multi-floor bundle round-trip and gzip', async () => {
  const as102 = realFloor('AS102', '01');
  const as154 = realFloor('AS154', '01');
  const bytes = encodeBundle({
    buildingId: 'TEST',
    floors: [
      { floorId: '01', state: as102.state },
      { floorId: '02', state: as154.state },
    ],
  });
  const decoded = decodeBundle(bytes);
  assert.equal(decoded.buildingId, 'TEST');
  assert.deepEqual(decoded.floors.map((f) => f.floorId), ['01', '02']);
  compareState(as102.state, decoded.floors[0]);
  compareState(as154.state, decoded.floors[1]);

  const gz = await gzipBytes(bytes);
  const raw = await gunzipBytes(gz);
  assert.deepEqual(Buffer.from(raw), Buffer.from(bytes));
  assert.deepEqual(decodeBundle(raw).floors.map((f) => f.floorId), ['01', '02']);
});

test('real floor AS127-01 round-trip and route parity', () => {
  const { state } = realFloor('AS127', '01');
  const bytes = encodeBundle({ buildingId: 'AS127', floors: [{ floorId: '01', state }] });
  const decoded = decodeBundle(bytes).floors[0];
  compareState(state, decoded);

  const routeState = floorGraphState(decoded);
  const n = state.nodes.length;
  const pairs = [
    [llOf(state, state.nodes[0]), llOf(state, state.nodes[n - 1])],
    [llOf(state, state.nodes[1]), llOf(state, state.nodes[Math.floor(n / 2)])],
    [llOf(state, state.nodes[Math.floor(n / 3)]), llOf(state, state.nodes[Math.floor(2 * n / 3)])],
  ];
  compareRoutes(state, routeState, pairs);
});

test('rejects bad magic and truncated blocks', () => {
  const state = syntheticState();
  const bytes = encodeBundle({ buildingId: 'TEST', floors: [{ floorId: '01', state }] });
  const bad = bytes.slice();
  bad[0] = 0;
  assert.throws(() => decodeBundle(bad), /magic/);
  const { block, meta } = encodeFloorBlock(state);
  assert.throws(() => decodeFloor({ ...meta, floorId: '01' }, block.subarray(0, block.length - 8)), /truncated/);
});

test('rejects corrupt adjacency and blocked runs', () => {
  const state = syntheticState();
  const { block, meta } = encodeFloorBlock(state);
  const bad = block.slice();
  // First neighbour lives at nodes*16 + (nodes+1)*4.
  const neighbourOffset = meta.nodes * 16 + (meta.nodes + 1) * 4;
  new Uint32Array(bad.buffer, neighbourOffset, meta.edges)[0] = 0; // self-edge
  assert.throws(() => decodeFloor({ ...meta, floorId: '01' }, bad), /neighbour/);

  const badRuns = block.slice();
  const lengthsOffset = (meta.nodes * 16 + (meta.nodes + 1) * 4 + meta.edges * 4 + meta.runs + 3) & ~3;
  new Uint32Array(badRuns.buffer, lengthsOffset, meta.runs)[0] += 1;
  assert.throws(() => decodeFloor({ ...meta, floorId: '01' }, badRuns), /blocked/);
});
