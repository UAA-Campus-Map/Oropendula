# `locate.mjs` — the pedestrian dead-reckoning particle filter

## What it does

Estimates **where the walker is** from steps + heading + the floor plan, with no
beacon or camera. It also finds a corridor's axis (to correct heading drift
indoors). On the minimal-nav `app.html`, `ensureLocator()` is removed and this
particle filter is not instantiated; the legacy `index.html` demo still uses
it. Exports:

- `ParticleFilter` — map-matching particle filter (PDR). Constructor/options
  include `seedWalkable`, `persistentHeadingDeg`, `segmentStepM`,
  `behindWeight`, `reversalDeg`, `stallEpsM`, `stallSteps`, `relaxSteps`,
  `respawnSpreadM`; `predict` accepts `{accuracyM}` in addition to
  `headingSigmaRad`, and methods include `snap()` and
  `correctHeadingBias()`.
- `corridorAxis(isWalkable, ll, opts)` — geometric ray-probe helper for a
  corridor bearing (null in an open room). It remains exported and tested as a
  standalone geometry helper, but the heading-field/CompassSnapper feature was
  removed so the app no longer calls it.
- `HeadingDriftCalibrator` — older corridor-axis trimmer, kept for
  reference/tests only.

## Theory: what a particle filter is

A particle filter represents a **probability distribution over a hidden state**
(here: the walker's position and heading) as a set of weighted samples —
"particles" — rather than as a formula. Each step runs the same loop:

1. **Predict.** Push every particle through the motion model with noise —
   "advance one step length along the heading, plus a little randomness."
2. **Weight.** Score every particle by how likely the newest observation is if
   that particle were the truth. Impossible particles get (near) zero weight.
3. **Normalise** so the weights sum to one.
4. **Resample.** When the weights concentrate — the *effective sample size*
   `1/Σw²` falls below half of `N` — draw a fresh generation in proportion to
   weight; low-weight particles die, high-weight ones reproduce.
5. **Estimate.** Report a summary (the weighted mean) as the position.

Particle filters are the right tool when the system is non-linear and/or
**multi-modal**, where a Kalman filter's single Gaussian is simply wrong — two
symmetric corridors, or both sides of a thin wall.

### Why this particular design

**The floor plan is the sensor.** There is no range/bearing measurement; what we
have is a precise map and one physical fact: a body cannot walk through a wall.
So the "measurement" is a binary `isWalkable` test (from `navgraph.mjs`) — the
building itself is the observation. This is **map matching**: grade each
hypothesis by whether it is physically possible. The filter and the router share
the same clearance raster, so they can never disagree about where a body fits.

**Motion model = step events.** On each detected step every particle advances
`stepLengthM` along its heading, with:

- a **bounded heading jitter** (`headingJitterDeg = 35`) that is an *offset of
  the measured heading*, never a full-circle draw;
- **along-track** distance noise (`distanceNoise = 0.22`) and **cross-track**
  lateral noise perpendicular to travel (`lateralNoiseM`), so the cloud spreads
  across a corridor rather than along it.

**Blocked ⇒ re-spawned, not merely down-weighted.** A particle whose step a wall
blocks is a wrong guess. It is destroyed and replaced by a **survivor's**
position (plus a small jitter) — never a fresh random point, which could sit in a
room the walker could not have reached. There is no sliding; the cloud cannot
pile up against a wall. Doorways work for particles whose step threads the gap.

**Cheap priors sharpen a weak signal.** A **forward-hemisphere** prior
down-weights particles behind the (measured) heading, and the arbiter's
**accuracy radius** bounds how far a particle may live from the cloud mean. A
U-turn step lifts the forward-hemisphere prior; a stall-recovery step lifts
both.

**It must be able to recover.** If the cloud is misplaced and *every* step is
blocked, a **last-resort recovery** re-seeds the cloud from a single anchor:
the last position at which the cloud was healthy (falling back to the walkable
particle with the highest weight, and only then to the nearest walkable cell).
Seeding is a swept spray from that anchor, so no particle can appear on the far
side of a wall. This matters: snapping each particle independently with
`nearestWalkable` would cross walls whenever the cloud sat just past a wall's
centreline. The **stall guard** below also relaxes the priors for a few steps
so the noise re-diffuses the cloud toward a doorway — while collision stays on,
so a particle still never crosses a wall.

**Never report an impossible point while the cloud is on-plan.** `estimate()`
averages only walkable particles (a cloud straddling a thin wall would otherwise
average *into* the wall) and falls back to the heaviest walkable particle. If
every particle is off-plan it deliberately reports the raw weighted mean so
there is still a fix (an anchor / GPS / the stall guard recovers).

**It is a tracker, not a global localiser.** With no absolute measurement the
filter is translation-invariant: a straight hallway is equally consistent with
every parallel hallway. It needs an anchor (a GPS fix or a manual "I'm Here")
between corrections; the floor plan is what stops it drifting through walls.
(Measured: over a square+hallway, pure PDR keeps ~4–8k of the 1 m bins occupied —
the belief does *not* collapse on its own.)

## Corridor heading helpers

- The heading-field/CompassSnapper corridor correction was removed along with
  `headingfield.mjs`. The app now uses the calibrated compass/trim and GPS
  course for headings. `HeadingDriftCalibrator` remains as an older
  axis-ray-cast reference class and `corridorAxis` as a tested geometry helper,
  neither used by the frontends.

## Implementation notes / invariants

- `setFreeRoam(on, isAllowed?)` lifts the floor-plan constraint outdoors
  (skybridges, gaps between buildings, unmapped walkways), optionally taking an
  `isAllowed(ll)` predicate. It does **not** hard-block forbidden footprints:
  wall collision is skipped in free roam and forbidden particles are strongly
  down-weighted (weight 0.02) rather than zeroed, so PDR flows around buildings
  but can briefly linger over them. Note that off-plan space is also free by
  default (see `pdrWalkable` in the app), so outdoor PDR works even without free
  roam / GPS.
- `points()` returns `{ lon, lat, w }` for the map overlay (`w` is relative
  weight); empty until seeded.
- `predict` accepts an optional `headingSigmaRad` (radians) from the fusion
  core; it narrows the per-step jitter when the compass is trusted and widens it
  while coasting on the gyro, never beyond the configured `headingJitterDeg`.
  `null` keeps the legacy fixed jitter. It also accepts an optional `accuracyM`
  cap for the cloud spread around the mean.
- **Recovery never teleports across a wall.** `_recover()` picks one anchor
  (`_recoveryAnchor`: last good mean -> best walkable particle -> nearest
  walkable) and re-seeds the whole cloud around it with a sweep, instead of
  calling `nearestWalkable` per particle. `lastGood` is updated only on a
  healthy step.
- `_pickSurvivor()` only returns walkable particles, and post-resample
  roughening re-anchors a non-walkable source to `lastGood`, so a particle that
  slipped into a wall cannot seed a new generation behind it.
- **Respawn and roughening jitter are swept, not endpoint-tested.** A wall-killed
  particle inherits a surviving particle's position and a Gaussian jitter; the
  jitter segment is walked with `_advance` so a larger spread (e.g. 0.3 m)
  cannot jump a thin wall into the next room. The post-resample roughening uses
  the same sweep.
- `version` is bumped whenever the cloud changes, so the renderer can skip
  rebuilding the overlay for GPS-only estimates.
- Fixed particle count (`DEFAULT_COUNT = 1000`, also the constructor default);
  arrays are sized once and the resample is allocation-free (ping-pong buffers).
  Per-step defaults: `headingJitterDeg = 35`, `distanceNoise = 0.22`,
  `lateralNoiseM = 0.25`, `roughenM = 0.20`. `predict` is O(N).

## See also

- [`navgraph.md`](navgraph.md) — supplies `isWalkable`.
- [`motion.md`](motion.md) — supplies steps and heading.
- [`arbiter.md`](arbiter.md) — decides GPS vs PDR and passes the accuracy radius.
- [`autocal.md`](autocal.md) — a stronger, GPS-based way to learn step length.
