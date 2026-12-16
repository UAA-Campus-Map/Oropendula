/**
 * Runtime helper for cached navGraph bundles.
 *
 * Turns a decoded bundle floor into the CSR-native graph object used by the
 * app. Boot only retains the decoded compact adjacency; reverse rows are built
 * lazily per floor on the first path query.
 */
import { graphFromState } from './navgraph.mjs';
import { floorGraphState } from './navgraph-codec.mjs';

/**
 * Build a queryable CSR-native graph from one decoded bundle floor.
 *
 * @param {object} floor - result of `decodeBundle().floors[i]`
 * @returns {object} graphFromState result
 */
export function makeBundleGraph(floor) {
  return graphFromState(floorGraphState(floor));
}
