# `headingfield.mjs` — allowed compass directions & snapping

## What it does

Indoor dead reckoning drifts because a phone's compass is unreliable near
steel and concrete. The floor plan knows better: in a hallway you face one way
along the axis or the other; at a junction the passages point along two axes; a
doorway points into a room. So the plan defines a **set of plausible headings**
at every point — the *heading field* — and the app snaps the live compass to the
nearest member of that set, holding it until the walker deliberately turns.

Exports: `buildPassages`, `makeHeadingField`, `CompassSnapper`, `foldPi`,
`distPi`, `shortestDelta`.

Bearings are radians, clockwise from north (north = +y metres, east = +x).
Directions are **undirected**: every bearing is folded into `[0, PI)`.

## Where the directions come from

`buildPassages(nodes, adj, doorsM, segments)` packs each cue as a segment
`[x1,y1,x2,y2,w, ...]`:

- **Graph edges.** The navgraph's visibility edges already run along hallways
  and out to each branch at a junction, so a bearing histogram of the edges near
  a point *is* the corridor/junction direction set. Weight 1.
- **Doorways.** Each interior door leaf's midpoint, with a short stub along the
  door normal (perpendicular to the nearest wall). Weight 3 — "through the door"
  is a strong option.

It is built **per floor, client-side**. The fallback on-device build creates it
inside the navgraph worker and returns it in the graph state; cached `.nvg.gz`
bundles omit passages, so `makeBundleGraph()` installs `ensureHeadingField()`
and builds the field lazily on the **main thread** the first time the locator
needs directions near that plan. `graphFromState` rehydrates a supplied field
into a query closure (`graph.headingField`). Nothing is precomputed on the
server; boot never pays the full campus passage cost.

## Querying: `makeHeadingField(passages, { toM })`

Builds a spatial grid over the passage segments (each rasterised into the cells
it crosses, so a query cell finds crossing segments, not just midpoints). Then:

`query(ll) -> { candidates: number[], weights: number[], confidence, axis } | null`

- Gathers passages within `radiusM` (default 4.5 m) of the point.
- Bins their bearings (72 bins), smooths circularly, and returns the distinct
  peaks as `candidates` (strongest first) with `axis` = the strongest.
- The peaks come from a **structural** histogram that weights each passage by
  `(length / (distance + 0.5 m))²`. A long passage running past the point (the
  corridor itself) therefore outweighs the short cross links of the visibility
  graph, which used to fan the histogram out and made corridors look weak.
- `confidence` is the share of the **unweighted** nearby passage mass within
  ±20° of that structural axis: near 1 in a corridor, about 0.5 at a T junction
  (two exhaustive branches), about 0.3 in a square room (the fan covers the
  circle). The snapper ignores a field below `minConfidence`.

## Snapping: `CompassSnapper`

State machine `SEARCHING -> LOCKED(dir) -> (turn) -> SEARCHING`.

- **SEARCHING:** lock the nearest candidate within `snapTol` (35°) once the field
  is confident enough (`minConfidence`, 0.4).
- **Weak-field fallback (bridges):** at a skybridge landing the plan's bearing
  histogram can point the right way but still score under the gate, so the
  compass never locks. When the field is weak/absent AND the **bound floor's**
  walkable space is clearly elongated (`corridorAxis`, 6:1), that axis is used
  as the allowed direction. Test the bound plan, not the union of same-level
  plans: the union merges through the bridge doorway and hides the elongation.
  Open rooms fail the aspect test, so this cannot snap there.
- **LOCKED:** pull the heading toward `dir` with a small, bounded correction
  (`gain` 0.5, deadband 3°, clamp 3°/step, distrust > 50°) — never a hard
  quantise, so the readout stays continuous.
- **Turn release:** an *obvious turn* — a single-step change > `turnStepDeg`
  (25°) or a net change > `turnWindowDeg` (35°) over `turnWindowSteps` (3) steps
  — releases the lock *before* it can fight the turn. A **slow but sustained
  turn** (e.g. 90° over 4 s, ~11°/step) never trips those, so a longer trend
  window (`trendSteps` 6, `trendDeg` 20) releases it too, and once a turn is
  developing (`trendHoldFrac`) the snapper applies **no correction** even while
  still locked. Without that, the correction fought a legitimate slow turn and
  left the heading short of the true direction. At a junction the lock then
  re-snaps to the new branch.
- **Guards:** nothing outdoors / off-plan (free roam), during the calibration
  walk, or when the field is absent (open room, wide lobby). Free roam only
  disables snapping while the estimate is **off** the mapped plan; a stray
  indoor GPS fix must not switch the lock off over a skybridge or doorway band.

The correction is applied to the app's heading bias (session-only, like the old
corridor lock) — it never touches localStorage. While the snapper is **not
locked**, the app multiplies `baseHeadingBias` by **0.95 per step**, so a
correction (or a stale walk-calibration offset) eases back toward the raw
compass and can recover. The ±45° manual trim is separate and does not decay.
The Advanced panel's *Snap* row shows the locked direction and confidence, and
*Snap heading to corridors* disables it (which also freezes the decay).

## Why the snapper does not use the gyro to correct the compass

An earlier attempt used the gyro as a rotation reference to *predict* the
compass and fold the mismatch into an offset. It failed because the compass is
laggy and on a different scale from the gyro, so real turns looked like drift
and were suppressed.

That lesson stands, and it shapes the current fusion design (`motion.mjs`):
the gyro is **not** used to correct the compass's absolute value. Instead the
compass/gyro consistency gate operates on **rotation** over a short window with
a turn-rate-scaled tolerance, so lag cannot masquerade as drift, and it never
folds an offset into the bias. The snapper still gets its *directions* from the
plan; the gyro only releases the lock when it observes a real turn (steel
stairwells, elevators) that a disturbed compass could hide.

Indoors the heading field remains the magnetic-free absolute direction witness;
it is also what the app uses to re-bias after a long gyro-only coast.

## Debug overlay

Advanced Settings → **Compass & graph** → *Debug* → **Show heading field
(debug)** draws the field for the selected floor level: samples every 2 m on
walkable ground, queries the best-confidence plan at each point, and draws the
top three candidate bearings as 3 m lines through the sample. Colour runs grey
(0.1) → amber (0.3) → green (0.6) with confidence; samples with no passage
within 4.5 m stay blank. A second pass adds navGraph nodes in passages whose
walkable width is under 1.25 m (a 1.6 m hallway shrinks to a ~0.7 m strip after
clearance), so narrow corridors are not missed by the 2 m grid. The
**background** tiles the grid: green where the field meets the snapper's
`minConfidence` gate (the heading can actually be corrected there), amber where
a field exists but is too weak to snap. Amber cells can still be corrected by
the `corridorAxis` fallback when the space is clearly elongated; the overlay
shows only the plan field. Session-only and hidden in 3D.

## See also

- [`motion.md`](motion.md) — heading smoothing + gyro bridging.
- [`locate.md`](locate.md) — the particle filter that consumes heading.
- `navgraph.mjs` — builds and serialises the field per floor.
