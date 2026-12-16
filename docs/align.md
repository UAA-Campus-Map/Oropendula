# `align.mjs` — rigid floor alignment

## What it does

Aligns one floor onto a reference floor (usually the building's ground floor) by
matching their exterior perimeters. Pure geometry, unit-agnostic — points are
`[x, y]` pairs in any common frame. Exports:

- `convexHull(points)` (monotone chain), `meanPoint`, `ringSamples`,
  `hullSamples`.
- `bestFitRigid(current, reference, seed)` → a rigid transform (rotation +
  translation).
- `bestFitTranslation(current, reference)` → translation only (rotation is
  not a free variable).

## Why it's built this way

**Rigid, not scaled.** Both floors are drawn in inches, so the transform is
rotation + translation only (scale fixed at 1). Allowing scale would let a
mis-aligned floor "shrink to fit" and hide the error.

**Rotation follows the parent.** The import tools' *align to ground* forces the
selected floor's rotation to the ground floor's rotation first, then calls
`bestFitTranslation` for the position. Floors of one building share a
registration rotation, so leaving rotation free let a symmetric outline settle
on a 90°/180° twin. `bestFitRigid` remains available (and tested) for callers
that genuinely need the full pose.

**Seed, then refine.** A rigid fit from scratch can fall into a local minimum.
So `bestFitRigid` first finds a good seed, then refines:

1. **Seed.** Callers may supply a rotation and anchor pair (the historical
   two-elevator seed idea). `bestFitRigid` always also runs a coarse 5° scan;
   `import.html` and `import-v2.html` use the translation-only fit with the
   parent rotation, so they do not discover elevator anchors themselves.
2. **Refine.** A few trimmed nearest-neighbour / Procrustes passes, rejecting the
   worst outliers each round.

**Hulls, not raw walls.** Matching the **convex hull** of each floor's wall
endpoints, sampled into points, ignores interior partition differences and keys
on the building outline.

## Implementation notes

- Used by `import.html` and `import-v2.html` when stacking plans; the runtime
  router never calls it.
- Sampled points and hull are dependent on the input ordering only through the
  sort inside `convexHull`, so results are deterministic.
- The transform is returned in the caller's frame; the import tools apply the
  parent rotation to `offset.rot` and the translation to `origin`, the
  placement consumed by `geo.mjs`.

## See also

- [`geo.md`](geo.md) — the placement the alignment writes.
- [`apps.md`](apps.md) — `import.html` and `import-v2.html`.
