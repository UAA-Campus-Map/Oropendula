/**
 * Campus router build worker.
 *
 * Builds the serialisable campus router index (macro graph, same-floor
 * matrices, outdoor graph + ground-door snaps) off the main thread so the
 * ~0.5 s build does not stall map interaction. The index is plain data and is
 * rehydrated into route()/buildingAt() closures on the main thread by
 * rehydrateCampusRouter().
 *
 * Protocol:
 *   in : { id, input }  — input from extractCampusRouterInput()
 *   out: { id, index } | { id, fallback: true } | { id, error }
 */
import { buildCampusRouterIndex } from './campus.mjs';

self.onmessage = (e) => {
  const { id, input } = e.data || {};
  try {
    const index = buildCampusRouterIndex(input);
    if (index && index.fallback) self.postMessage({ id, fallback: true });
    else self.postMessage({ id, index });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
