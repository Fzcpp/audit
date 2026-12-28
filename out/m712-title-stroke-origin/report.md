# M712 — Brick title text-stroke + skew transform-origin

Mission: fix `.title-outline` `-webkit-text-stroke 1.6px rgba(237,245,250,.75)`
rendering thinner/lighter than Chrome, and `.title-slash` `skewX(-18deg)`
transform-origin reading ~13px left (M696 MEDIUM gap #3). Scope:
`audit/src/air-style/**`, `audit/test/air-style/**`, `audit/src/air-render/**`,
`audit/test/air-render/**`, `audit/src/air-font/**`, `audit/test/air-font/**`,
`audit/out/m712-title-stroke-origin/**`.

Base: branch `feat/fix-brick-title-text-stroke-skew-origin`, code commit
`bb711628` (prior worker). This takeover verified the commit, re-ran directed
tests, and added this report. No browser/Chrome used; all verdicts
【代码实证】(code read + pure Node tests this session, Node v24.15.0).

Probe baseline (from mission context, M696 survey): outline rect 140..368
w228, slash 375.2..400.2, solid 407.4..521.4 vs Chrome ink 140..376 (237),
slash 386..436, block 461..576 (-36/-52px). M710 owns air-layout
whitespace/letter-spacing; M711 owns air-texture. The remaining horizontal
drift after this mission is therefore layout-driven, not stroke/origin.

## 1. Text-stroke: flat-top band (air-render)

【代码实证】`src/air-render/shaders.mjs` GLYPH_STROKE fragment: coverage
falloff `soft` was `clamp(sdfRadius, 0.5, max(halfW*2.0, 0.5))` fed the
default `sdfRadius=1.5` (batch.mjs `aExtra=[width,1.5,0,0]`), so a 1.6px
stroke (halfW=0.8) reached full alpha only on the contour line and ~0.64
coverage at band edges — thinner/lighter than Chrome ink.

Fix (bb711628): `soft = clamp(sdfRadius, 0.5, 1.0)` device px (raster AA
scale). Perfect-SDF coverage 0.4px inside the contour: 0.9 (was 0.767);
band edge |d|=halfW stays 0.5; feather ends 0.5px past the band. Width/alpha
were already carried verbatim (resolver -> batch `aExtra`/`aBorderColor`);
M712 test `end-to-end fields` pins 1.6px and alpha .75 reaching the slots.

Existing tests updated in lockstep (CPU replicas of the shader formula):
`test/air-render/m613-text-stroke.test.mjs`,
`test/air-render/m668-text-stroke-hollow.test.mjs` (soft clamp + moved
unsaturated-falloff probes to avgRing 0.75/0.85).

Note on air-texture (M711-owned, finding only): the stroke band is derived
from the atlas coverage ring in the air-render shader; no air-texture change
was needed for the width/alpha defect. Glyph-body coverage itself is
unchanged (raw-texel fill, M613/M668 parity preserved).

## 2. Transform-origin: CSS-default center reaches paint (air-style + air-render)

Three-site chain, all in bb711628:

1. `src/air-style/resolver.mjs` `buildBoxExtras`: previously returned null
   for a transform-only element (no text-stroke, no box-extras longhand), so
   downstream origin fell back to (0,0). Now a non-`none` effective
   `transform` makes the record relevant and, absent an explicit
   `transform-origin` longhand, emits `{x:'50%', y:'50%', z:null}` (CSS
   initial value). Explicit origins still win; untransformed and
   `transform:none` elements stay record-free.
2. `src/air-style/resolver.mjs` `parseTransform`: `translateY(<len>)`
   single argument was dropped (`args.length > 1 ? args[1] : '0'` always
   '0'). `.title-slash` `translateY(.05em)` now contributes ty (5px at
   100px font in the test).
3. `src/air-render/batch.mjs` `createInstanceFields`: the origin reader
   only honored array origins; a `{x,y}` object origin fell through
   `origin.length` and silently became (0,0). Object axes now resolve:
   finite numbers verbatim; keyword/percentage/`px` strings against the
   instance rect (left/right/center, top/bottom/center), matching
   air-input `resolveTransformOrigin`. Array origins keep historical
   `[ox,oy]` px behavior byte-identically; bogus axes fall back per-axis to
   legacy `originX/originY` picks; explicit `aMatLoc2` still wins.

Verified sites: the slash skew matrix (`tan(-18deg)`) interns via the
resolver side table, and batch resolves `{x:'50%',y:'50%'}` on a 25x104 box
to `[12.5, 52]` — the center origin Chrome paints around (was top-left,
~13px left for the slash).

## 3. Render-plan wiring (round 2, rev-m712-r2 P2 — fixed)

Round 1 disclosed the live paint path dropped the token (`normalizeBoxExtras`
kept string fields + `textStroke` only; `renderPlanItemToInstanceFields`
hard-wrote `aMatLoc2.zw = [0, 0]`, pivoting the baked skew about the
top-left). Round 2 wires it end-to-end (【代码实证】, `src/air-runtime/render-plan.mjs`):

- `normalizeTransformOriginRecord` (new export) validates/clones any producer
  form (`{x, y, z}` resolver tokens, resolved pixel `{x, y}`, `[ox, oy]`
  arrays, bare CSS shorthands like `'left top'`) and returns null for
  absent/invalid/hostile input, so a bogus origin degrades to the legacy
  zero slots instead of throwing.
- `normalizeBoxExtras` now always carries `transformOrigin` (contract:
  the additive slot in `air-contracts/side-records.mjs` validates it in
  strict mode; array origins and the center token round-trip verbatim).
- `mergeBoxExtrasFields` merges explicit style origin over the extras token
  (explicit wins, mirroring textStroke/objectFit precedence) and the merged
  token lands on the normalized style (`style.transformOrigin`), from both
  the plain-object and StyleRecord paths (record normalization fills it from
  extras/explicit fields, since the packed record has no origin slot).
- `extrasItemFields` exposes a declared origin on every element/pseudo item
  (BOX/shadow/gradient/texture/backdrop-blur/pseudo-content all share the
  spread), emitted through `emitItem` as `item.transformOrigin`. GLYPH
  quads never carry it: a glyph rect is a sub-rect of the element box, so
  the element pivot cannot be expressed against it (identity glyph
  matrices also make the origin a shader no-op there).
- `renderPlanItemToInstanceFields` resolves the token against the item
  rect into `aMatLoc2.zw` via `resolveTransformOriginPx` (same
  keyword/%/px grammar as `air-render/batch.mjs` `originTokenPx`), so the
  shader pivots about the origin instead of the top-left. Absent/invalid
  origins keep `[0, 0]` byte-identically; explicit `originPx`/`originX`/
  `originY` fields on a hand-built item still win.

Verified: the slash (25x104, skewX matrix) packs `aMatLoc2=[0,5,12.5,52]`
and the shader CPU replica keeps its box center fixed, while the legacy
`[0,0]` pivot shifts it ~16.9px left — the exact defect from the survey.
Hit-testing (`air-input/transform.mjs`) already read `extras.transformOrigin`;
the composition/field-mapper path (`vec-layout.mjs`
`parseTransformOriginPair`) already accepts object origins.

## 4. Tests and verification

New: `test/air-style/m712-title-stroke-origin.test.mjs` (2 tests: default
center origin side record + skew/translateY matrix teeth; brick trio
stroke width/alpha + slash origin together) and
`test/air-render/m712-title-stroke-origin.test.mjs` (4 tests: shader soft
clamp + band math, object-origin resolution incl. keywords/%/bogus/explicit
aMatLoc2/legacy-zero paths, stroke width/alpha end-to-end slots, LF/no-node:
hygiene).

Directed runs (round 1, `audit/` cwd):

- Focused: `node --test test/air-style/m712-title-stroke-origin.test.mjs
  test/air-render/m712-title-stroke-origin.test.mjs
  test/air-render/m613-text-stroke.test.mjs
  test/air-render/m668-text-stroke-hollow.test.mjs
  test/air-font/m613-text-stroke.test.mjs` -> 25 pass / 0 fail, exit 0.
- Scoped suites: `node --test "test/air-style/*.test.mjs"
  "test/air-render/*.test.mjs" "test/air-font/*.test.mjs"` -> 722 pass /
  0 fail, exit 0 (!!! not re-run as directory args: on this Node/Windows
  shell, bare directory paths fail discovery — glob expansion required).

Round-2 runs (this session, `audit/` cwd, after the render-plan wiring):

- New directed suite `test/air-runtime/m712-title-stroke-origin.test.mjs`
  (10 tests: token keep/clone/bogus, style-merge precedence, px resolution
  parity, slash item + packed slots, center-pivot shader math, explicit
  left-top control, legacy byte-compat, glyph non-carry, pseudo path,
  LF/no-`node:` hygiene) -> 10 pass / 0 fail, exit 0.
- Scoped suites including air-runtime:
  `node --test "test/air-style/*.test.mjs" "test/air-render/*.test.mjs"
  "test/air-runtime/*.test.mjs" "test/air-font/*.test.mjs"` -> **1063 pass /
  0 fail, exit 0** (first run 1062/1: the air-runtime source-scan forbids
  air-render imports in its test files — the new suite now pins batch
  parity numerically instead; re-run green).
- Contracts guard: `node --test test/air-contracts/side-records.test.mjs`
  -> 31 pass / 0 fail, exit 0 (the always-carried `transformOrigin` field
  validates under the strict BoxExtras contract).
- Full `npm test` NOT run (scoped verification only; no hard-gate claim).

## 5. Residuals

- Horizontal title drift (-36/-52px vs Chrome ink) is layout-owned (M710
  whitespace/letter-spacing) and untouched here; this mission fixes the
  stroke band weight/alpha and the skew pivot only.
- GLYPH quads of a transformed element still paint with identity matrices
  (the plan path never baked ancestor transforms into glyph items); the
  element origin therefore pivots box-level paint only. Baking ancestor
  transforms into glyph items is a separate air-runtime concern.
- No browser pixel comparison this session (【未证实待验】for on-screen
  brick title parity; shader/batch/plan math is CPU-replica verified).
