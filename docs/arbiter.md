# `arbiter.mjs` — fusing GPS and dead reckoning

## What it does

Runs **GPS and PDR at the same time** and chooses a source by policy, so the
app transitions in and out of buildings on its own — no mode switch.
On minimal-nav `app.html`, `ensureLocator()` is removed and no arbiter is
instantiated; the legacy `index.html` demo still uses it.
Export: `PositionArbiter`.

Public API: `gps(fix)`, `step({ stepLengthM, headingRad, headingSigmaRad? })`,
`setHeading(rad)`, `anchor([lon,lat], opts)`, `clearGps()`, `estimate(t)`,
`pdrAccuracy()`, `insideBuilding(fix)`, `isPlausible(fix)`, `setAccuracyFloor(m)`,
`gpsCandidate(t)`, `courseWitness(t, { maxAgeS })`. `gps(fix)` reads
`lon`/`lat`/`accuracyM` plus optional `courseDeg`, `speedMps` and `t`, storing
the GPS course for outdoor heading witness.

`estimate(t)` returns
`{ lon, lat, source, accuracyM, heading, spreadM, gpsAccuracyM }`, where
`source` is `'gps'` or `'pdr'` in practice (`anchor()` sets `'pdr'`).

## Why it's built this way

**Both sources, always, PDR-first.** Switching modes is fragile (mode flaps,
stale transitions). Once PDR exists it is the default source. An
indoor/implausible GPS fix hands over to `pdr` immediately. Outdoors, GPS
overrides free-roaming PDR only when its fix accuracy is `<=
gpsOverrideAccuracyM` (default 3 m), or when PDR has not been initialized.
PDR still reports an uncertainty —
`max(accuracyFloorM, pdrBaseAccM + pdrDriftPerM · metresSinceCorrection)`,
with the floor raised after a manual anchor/seed — but that value is used for
the particle filter's accuracy cap, GPS re-seed decisions and displayed
accuracy, not as a generic "smaller accuracy wins" comparison against GPS.

**Automatic anchoring.** GPS re-seeds the particle cloud outdoors under
specific conditions: the filter is uninitialized, the first outdoor fix is
`<= gpsSeedAccuracyM` (20 m; only once per session, `_seededOutdoors`), or any
outdoor fix is more accurate than `pdrAccuracy()`. Outdoors the cloud is put
into free roam (`setFreeRoam`) so it is not tied to a floor plan the walker has
left; indoors an indoor/implausible fix must **not** re-seed the cloud, so a
hand-over to PDR happens immediately. The app also enables free roam when the
committed estimate is within **3 m of an exterior door** or already outside
every plan, so PDR can cross the doorway/bbox clearance band without waiting
for GPS.

**Hysteresis.** Non-immediate source changes commit only after the challenger
stays ahead for `hysteresisS`, so the marker does not flap at a doorway. It
does not delay the immediate indoor/implausible hand-over to PDR.

**Validity gate.** A fix near/at a building must land in the walkable area, not
in a wall (`isPlausible`); fixes worse than `gpsMaxAccuracyM` (or with no
accuracy) are ignored. `insideBuilding` uses the *bound floor's* own raster, so a
fix on it means "indoors here".

## What feeds it (and what must not)

The arbiter's inputs are the raw GPS fix and the raw steps + heading from
`motion.mjs`. The step-length auto-calibrator (`autocal.mjs`) deliberately does
**not** take the arbiter/PDR estimate as input — PDR must never calibrate itself.

## Implementation notes

- `metresSinceCorrection` grows by `stepLengthM` per step. It resets only when
  an outdoor GPS fix actually re-seeds the cloud, or on a manual anchor; a
  plausible fix that does not re-seed leaves it growing. It drives
  `pdrAccuracy()`.
- While committed to GPS, the last good fix is **held** for `gpsHoldS` through a
  switch window so the display neither jumps nor flaps before hysteresis commits
  to PDR.
- `anchor()` re-seeds with a known heading spread (±30°) and marks the source
  `pdr`; `clearGps()` forgets the fix so a wrong fix cannot win again after a
  manual anchor.

## See also

- [`locate.md`](locate.md) — the PDR filter it drives.
- [`autocal.md`](autocal.md) — GPS step-length calibration (kept separate).
- [`motion.md`](motion.md) — the heading for the forward-hemisphere prior.
