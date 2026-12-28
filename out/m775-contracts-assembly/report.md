# M775 — Air contracts/assembly follow-ups after clip-path

Method: read M752 (`fix(air-contracts): add animation/transition list+envelope
validators, pin M732 fields in self-check`) and M745 (`feat(air-assembly):
resolve clip-path geometry + compositeOptions passthrough` + round-2 ellipse
fix) reports, sources and tests; probed real producer/resolver/assembly
outputs in pure Node against the air-style `resolveClipPath` oracle. No
Chrome run; pixel and wx outcomes are 【未证实待验】. Baseline before edits:
`node --test test/air-contracts/*.test.mjs` → 72 pass / **1 fail** / exit 1
(the M745 `resolvedClipPath`/`clipBox` pair rejected as undeclared fields in
strict mode); `test/air-assembly/m745-clip-path-wiring.test.mjs` → 13/13.

## Gaps found and fixed

### G1 — assembly clip resolution disagreed with the style oracle on radii (air-assembly)

`resolveClipPathForBox` failed closed to `null` whenever a circle/ellipse
radius or an inset `round` radius evaluated negative via `calc()`
(`circle(calc(50% - 2000px))` → `null`), and returned oversized inset round
radii unscaled (`inset(0 round 60px)` on 100×40 → 60px radii). The air-style
oracle `resolveClipPath` (values.mjs, M739 clamp contract) clamps negative
radii to 0 and scales corner radii by the CSS Backgrounds corner-overlap
rule (`inset(0 round 60px)` → 20px). Assembly and oracle therefore disagreed
on producer-reachable inputs, and `attachResolvedClipPath` silently dropped
the resolved geometry for negative-calc clips.

Fix (`src/air-assembly/clip-path.mjs`): `resolveRadius` and
`resolveFixedFour` clamp negative evaluated radii to 0; new
`scaleInsetRoundRadii` applies the corner-overlap scaling against the inset
rect (max(0, w/h), uniform scale, effective vertical = vertical || horizontal).
Pinned against the oracle in `test/air-assembly/m775-clip-clamp.test.mjs`
(5 tests incl. an end-to-end assembled-plan pin).

### G2 — BoxExtras contract rejected real M745/normalize outputs in strict mode (air-contracts)

`normalizeBoxExtras` always emits `resolvedClipPath`/`clipBox` (null when
unresolved) and `attachResolvedClipPath` attaches the pair, but neither field
was declared in `BOX_EXTRAS_FIELDS`. Strict `validateBoxExtrasRecord` —
the mode used for real resolver/normalize outputs — therefore failed with
`boxExtras.resolvedClipPath is not a declared field` (the 1 pre-existing red
above; dropping either M732-style declaration stayed green).

Fix (`src/air-contracts/side-records.mjs` + `validate.mjs`):
`resolvedClipPath`/`clipBox` declared in `BOX_EXTRAS_FIELDS`; the self-check
required list gains both with declaration-drop teeth, plus canonical-shape
checks for the new validators. New exported validators
`validateClipPathRecord` / `validateResolvedClipPathRecord` /
`validateClipBoxRecord` (barrel-reachable, hostile-input safe, never throw).

### G3 — symbolic `clipPath` was value-unchecked in BoxExtras (air-contracts)

`validateBoxExtrasRecord` declared `clipPath` but never validated its value:
a polygon with an unknown unit (`zz`), a bogus fillRule, or fewer than 3
points passed strict validation, although the producer (`parseClipPath`)
can never emit those shapes.

Fix: `validateClipPathInner` validates the four producer shapes (polygon /
inset / circle / ellipse): length carriers `{type:'length', value, unit,
expression?}` (units px/%/em/rem/vw/vh/calc; calc must carry value 0 + a
valid expression via the local math checker; strict-only rejection of
`expression` on non-calc lengths), radius/position keyword vocabularies,
negative-radius and provably-negative-calc rejection for radii/round
(negative inset offsets and polygon points stay legal), ≥3 polygon points
with a 4096 cap. `validateBoxExtrasInner` now runs the clip/resolved/box
checks alongside the existing sibling fields. Resolved geometry is checked
for plain finite numbers (polygon points, inset rect + non-negative round
arrays, circle/ellipse centers + non-negative radii); `clipBox` requires
finite `x/y` and `w/h > 0`. Cross-field pairing (resolved ⊆ symbolic clip)
stays with render-plan cleanup, as documented in the header — the contract
guarantees single-field shape legality only.

## Non-gaps checked (probed, no change)

- Ellipse `closest-corner`/`farthest-corner` per-axis radii (M745 round 2)
  already match the typora rule; the style oracle's symmetric form is the
  known divergence, left untouched (out of scope).
- `circle(calc(-10px))` / negative plain radii are rejected by the producer
  (`parseClipPath` → null) before either resolver sees them; no clamp needed.
- M745 composite ordering, pseudo strip/backdrop wiring, and
  `compositeOptions` passthrough re-verified green under the directed sweep
  (no regression from G1).

## Verification (real commands)

- New focused tests: `test/air-assembly/m775-clip-clamp.test.mjs` (5) +
  `test/air-contracts/m775-clip-path-contracts.test.mjs` (6) → 11/11 pass.
- Directed: `node --test "test/air-contracts/*.test.mjs"
  "test/air-assembly/*.test.mjs"` → **357/357 pass / exit 0**
  (73 contracts incl. the previously-red strict normalize pin + 273 assembly
  + 11 new).
- Consumer check (out of scope, read-only): `node --test
  "test/air-runtime/*.test.mjs" "test/air-style/*.test.mjs"` →
  **736/736 pass / exit 0**.
- Hygiene: `git diff --check` clean; LF-only; 0 `node:` imports in touched
  browser-safe sources. Full suite not run (directed-module mission).

## Remaining (out of scope)

- M745 follow-ups unchanged: paint consumption of `resolvedClipPath`
  (tessellation/stencil in air-render), descendant clip propagation
  (air-runtime/render-plan), live-canvas backdrop snapshot field test,
  pixel checks vs Chrome.
- `objectFit`/`filter`/`backdropFilter`/`fontVariantNumeric` shallow fields
  still value-unchecked (M752 precedent); deep validation belongs with
  their consumers.

## Files changed

- `audit/src/air-assembly/clip-path.mjs` — radius clamp + corner-overlap scaling.
- `audit/src/air-contracts/side-records.mjs` — `resolvedClipPath`/`clipBox`
  declarations, clip/resolved/box validators + exports, header docs.
- `audit/src/air-contracts/validate.mjs` — self-check required list +
  canonical checks for the new shapes.
- `audit/test/air-assembly/m775-clip-clamp.test.mjs` (new).
- `audit/test/air-contracts/m775-clip-path-contracts.test.mjs` (new).
- `audit/out/m775-contracts-assembly/report.md` (this report; probe/patch
  scratch scripts under the same dir are not committed).
