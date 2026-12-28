# M700 — air-render text-shadow paint and color forms

Scope (mission): `audit/src/air-render/**`, `audit/test/air-render/**`,
`audit/src/field-mapper/**`, `audit/test/field-mapper/**`,
`audit/out/m700-air-render/**`.
Scope extension (one file, flagged to tower): `audit/src/air-runtime/render-plan.mjs`
+ `audit/test/air-runtime/m700-text-shadow-sampling.test.mjs` — the mission's task
text requires *animated text-shadow sampling consumption*, and the sampler lives
in air-runtime (`sampleAnimatedStyle`); there is no sampler in air-render. The
change there is additive-only (new `textShadowRef` behavior; see below).
New tests in air-render cover the batch side; the runtime test file carries the
sampler/plan pins.

Base: wt-700 branch `feat/air-render-text-shadow-paint-and-color-f`
(tower-base merges M684 + M685). No browser/Chrome/cargo used.
All verdicts 【代码实证】 (code read + pure Node probes/tests this session).

## Task 1 — glyph text-shadow paint emission (M684 F6)

M684 F6 said: animated `text-shadow` had no paint consumer ("no `textShadow`
paint emission"), so a sampler-only change would be dead code. Both halves land
here:

- **Paint (air-render/batch.mjs)**: `normalizeTextShadowLayers(raw)` accepts
  `{x|offsetX, y|offsetY, blur, color}` (spread/inset dropped — neither exists
  for text-shadow), flat `[x,y,blur,spread,color]` tuples, and string colors
  via `parseColor` (so hsl/lab/oklch work). `expandGlyphTextShadowSpecs(spec)`
  turns one GLYPH spec into `1 + layers` specs: shadow copies first (CSS
  paints the first-listed layer on top, so emission is reverse list order),
  each shifted by (x,y), expanded by blur on every side, same UV rect (glyph
  body samples identically; the ring samples the atlas neighborhood exactly
  like the M613 stroke expansion), layer color with alpha × fill alpha, and
  no `textStroke` (the fill keeps its stroke; copies must not). `RenderBatcher.push`
  and `groupInstances` expand automatically; `writeRenderInstance` stays
  single-instance (array/prepacked paths untouched — shadow copies need to be
  *additional* instances, which a single-slot write cannot express).
  Specs already carrying a box-shadow encoding (`shadow` object or shadow
  flags), non-GLYPH specs, transparent fills, and layer-less specs pass
  through by identity. `push` returns the fill index (copies precede it).
- **Sampling (air-runtime/render-plan.mjs)**: new `textShadow` kind in
  `sampleAnimatedStyle` reusing the box-shadow parser/interpolator, returning
  an additive `textShadowRef` key only when `text-shadow` animates. String
  layers carrying spread/inset reject the value (CSS: neither exists for
  text-shadow); `%` lengths reject via the existing M684 guard (discrete
  fallback). Missing endpoints synthesize from static layers — explicit
  `style.textShadow`/`textShadowRef`, else a grouped shadow side-table
  `{ textShadow: [...] }` entry. `normalizeStyle` /
  `defaultNormalizedStyle` carry `textShadowRef: []` statically, and
  `buildRenderPlan` glyph emission (both text-node and pseudo paths inherit
  via `inheritedTextShadow`, glyph > run > style, opacity-premultiplied like
  `scaledStroke`) stamps `textShadow` on GLYPH items only when non-empty.

Blur semantics (documented approximation): the copy is a hard-edged glyph
silhouette expanded by the blur radius with the same UVs — the ring samples
the (typically transparent) atlas padding, so blur softening itself is not
Gaussian; this matches the M613 stroke-expansion precedent. A true blurred
shadow needs multi-tap sampling in the shader (follow-up below).

## Task 2 — hsl/lab/oklch color forms (M685 G11)

- **air-render/batch.mjs `parseColor`**: accepts `hsl()/hsla()`, `hwb()`,
  `lab()`, `lch()`, `oklab()`, `oklch()`, `color(srgb …)` mirroring
  air-style/values.mjs exactly (comma + space/slash forms where CSS defines
  them, `none` → initial value, Lab/OKLab→sRGB conversion with gamut clamp).
  Malformed modern forms throw `RangeError` (consistent with the rgb branch);
  non-color strings still throw `TypeError`. Also exports `parseColorRGBA`
  alias (field-mapper naming) and restores the `parseColor` export lost in an
  intermediate edit (caught by probe: `b.parseColor is not a function`).
- **field-mapper/values.mjs `parseColor`**: adds `hwb/lab/lch/oklab/oklch`
  (space/slash only, per CSS Color 4) with the module's throwing contract and
  `none` support. `hsl()` already existed. One documented divergence remains:
  field-mapper's pre-existing hsl parser rejects `none` components (pinned by
  test) — left alone to keep the diff minimal.
- Gradient stops in batch (`normalizeStops`) accept the new forms through
  `parseColor`; field-mapper gradient paths flow through its `parseColor`.

Parity probes: 20 modern forms × 3 parsers (air-style, air-render,
field-mapper) agree to ≤1e-9 (except the pinned hsl(none) field-mapper
divergence); 8 malformed forms throw RangeError in both changed parsers.

## Round 2 (rev2 P2 fixes)

Review round 1 (`p2-2items`, fix-then-merge) found two blocking defects in the
paint half. Both fixed here, all inside mission scope:

- **P2-1 shadow copies inherited the fill stroke**: `expandGlyphTextShadowSpecs`
  deleted only top-level `textStroke`, so flat `strokeWidth`/`strokeColor`/
  `sdfRadiusPx` aliases, `fields`-nested `textStroke`/aliases, a raw
  `GLYPH_STROKE` bit in flags/aParams, and prepacked stroke slots all leaked
  into copies (probe-verified before the fix: flags 64, aExtra [2,1.5,0,0],
  green border). Copies now strip every stroke form (outer + nested), clear
  the bit in cloned flags/aParams, and zero aExtra/aBorderColor. Rect and
  fill-alpha resolution also mirror `createInstanceFields` pick order, which
  fixes the review's nits: string fills (`rgb(255 255 255 / 0.5)`) premultiply
  via `parseColor`, `fields.rect`/`x/y/w/h` specs expand, and nested fills
  work. Tests assert copy aExtra [0,0,0,0], transparent border, and cleared
  flag for each stroke shape (7 shapes), plus the fill-alpha cases.
- **P2-2 renderer repack dropped plan textShadow**: `drawPlan`'s
  `_repackLegacyPlanItems` packed legacy plan items one-per-instance with
  `writeRenderInstance`, so `textShadow` stamped by `buildRenderPlan` rendered
  nothing on the plan path. The repack now pre-counts via
  `expandGlyphTextShadowSpecs`, writes via `writeInstanceWithTextShadow`, and
  `planItemRequiresCanonicalization` treats any expanding GLYPH item as
  repack-required; `drawPlan` carries the expanded instance count through
  grouping, upload, and batch bounds. New renderer-level test:
  `test/air-render/m700-renderer-text-shadow.test.mjs` (a GLYPH plan item
  with one shadow layer yields 2 instances / 1 draw; no-shadow stays 1).
- Blur fidelity note stands: expanded-quad blur is the documented
  hard-edge approximation (gap 1 below), unchanged.

## Verification (real exit codes, Node v24.15.0)

- New tests: `test/air-render/m700-color-and-text-shadow.test.mjs` +
  `test/air-runtime/m700-text-shadow-sampling.test.mjs` (19 in round 1) plus
  round-2 additions (P2-1 stroke-shape test, fill-alpha test, 2 renderer
  tests) → **539/539 pass, exit 0** over
  `test/air-render/*.test.mjs test/field-mapper/*.test.mjs test/air-runtime/*.test.mjs`
  re-run on the rebased tip (539 = 517 + 22 tests that landed with the base;
  round-1 directed total was 513).
  Mutation teeth seen while developing: dropping the `parseColor` export,
  a `const n` reassignment in `groupInstances`, and a wrong test expectation
  each turned the suite red before the fix.
- Neighbor suites touching render-plan (`air-assembly`, `air-composite`,
  `air-contracts`, `air-texture`, `air-web-boot`): all green except one
  pre-existing wall-clock failure —
  `test/air-web-boot/m566-r2-review-fixes.test.mjs` "timer-dirty frame avg
  71.72ms must stay below 25ms". Reproduced identically on the unmodified base
  (98.03ms with my three source files stashed): host-load wall-clock tooth,
  unrelated to this change.

## Remaining gaps / follow-ups

1. **Gaussian blur for text-shadow**: hard-edge expanded silhouette only;
   true blur needs shader multi-tap sampling around the glyph cell.
2. **Pseudo-content glyphs**: `emitPseudoContent` does not stamp
   `textShadow` (text-node path only), mirroring how pseudo strokes needed
   their own anchor fix (M625); follow-up if pseudo text-shadow matters.
3. **field-mapper hsl `none`**: divergence from air-style/batch kept; align
   `parseFunctionalHsl` there in a small follow-up.
4. **`getBoxExtras` text-shadow channel**: resolver extras do not carry
   text-shadow today; static layers arrive via style fields / grouped side
   table. Wiring `resolver.getBoxExtras(...).textShadow` is air-style scope.
5. `color-mix()` in batch/field-mapper parseColor still rejected (air-style
   gradient-stop-only behavior unchanged).

## Self-review

- Mission mapping: text-shadow paint + animated sampling (both halves of F6)
  and hsl/lab/oklch parity in batch + field-mapper (G11) landed with tests;
  existing suites green (one pre-existing wall-clock red, proven on base).
- Backward compat: layer-less/plain specs byte-identical (`writeRenderInstance`
  untouched single-write; `sampleAnimatedStyle` gains keys only when
  animating; glyph items gain `textShadow` only when layers exist); the one
  behavior change is `groupInstances`/`RenderBatcher.push` now expanding
  GLYPH specs that declare `textShadow` (previously silently ignored).
- Hygiene: LF endings; zero `node:` imports in touched `src/` files; changes
  confined to mission scope + the one flagged air-runtime file.
