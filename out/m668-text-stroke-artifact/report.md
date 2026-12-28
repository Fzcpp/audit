# M668 — Air render/font transparent text-stroke title artifact: research + localized fix

Scope: `audit/src/air-render/**`, `audit/test/air-render/**`, `audit/src/air-font/**`,
`audit/test/air-font/**`, `audit/out/m668-text-stroke-artifact/**`.
Labels: 【代码实证】 = static code / pure-Node run this mission; 【估算/推断】 = numeric simulation
without browser; 【未证实待验】 = requires Chrome pixel gate (Chrome not run per mission rules).
Base worktree HEAD `76c760dc`; pure Node only (no Chrome/cargo/npm install).

## 1. Artifact

M654 (`audit/out/m654-parity-recheck/report.md:74-82,96-99`): brick-breaker `.title-outline`
(`games/brick-breaker/index.html:77`, `打砖`) declares in `games/brick-breaker/styles.css:403-406`:
`color: transparent; -webkit-text-stroke: 1.6px rgba(237, 245, 250, .75);`
Chrome draws hollow light-grey outlines on a transparent background; AIR drew `打砖` as solid
light-grey glyphs inside a grey box. Sibling `.title-solid` (`块`, orange fill, no stroke) matched.

## 2. End-to-end trace 【代码实证】

1. Style (`src/air-style/resolver.mjs:638` strips `-webkit-`, `:1680` `buildTextStroke`):
   `boxExtras.textStroke = { width: 1.6, color: { r: 0.9294, g: 0.9608, b: 0.9804, a: 0.75 } }`;
   `color: transparent` resolves to `color` RGBA `[0,0,0,0]` (verified with Node `StyleResolver`).
2. Quad emission (`src/air-font/glyph-atlas.mjs:940` `emitGlyphQuads`, stroke normalize
   `:171-194`): each quad expands by `width` on all sides (`x/y -= width`, `w/h += 2*width`),
   UVs shift by matching UV delta (`:1080-1095`), `color = [0,0,0,0]` preserved (`:1122`),
   non-enumerable `textStroke` attached (`:1099-1106`). Node probe confirmed: no background quad
   is emitted by `emitGlyphQuads` or anywhere on the glyph path.
3. Atlas cells (`src/air-platform/browser-glyph-rasterizer.mjs:170-183` → `addGlyphFromPlatform`
   `glyph-atlas.mjs:819-883`): black `fillText` on a cleared canvas, alpha extracted into 1-byte
   R8 coverage (`data[i] = rgba[i*4+3]`). Rasterizer cell padding = 2 px
   (`DEFAULT_GLYPH_PADDING = 2`, `:25`); atlas shelf padding = 2 px (`ATLAS_DEFAULTS.padding`, `:66`);
   format `r8` uploaded via `air-assembly/texture-pipeline.mjs:38-43,252-259` (`R8`).
4. Instance packing:
   - `src/air-render/batch.mjs:878-928` (`createInstanceFields`): sets `GLYPH_STROKE` (bit 6 = 64),
     `aExtra = [1.6, 1.5, 0, 0]` (default `sdfRadiusPx` 1.5), `aBorderColor` = stroke color,
     `aColor = [0,0,0,0]`. M660 reconciliation (`:937-944`) keeps the bit.
   - `src/air-runtime/render-plan.mjs:5239-5246` (`renderPlanItemToInstanceFields`, out of scope):
     identical encoding (verified by Node probe). `runtime.mjs:1483-1530` packs via `packRenderPlan`
     and `renderer.mjs:1118` draws the packed buffer directly (`planItemRequiresCanonicalization`
     returns false for plain GLYPH items), so packed values reach GLSL unchanged.
5. Fragment input (`src/air-render/shaders.mjs:396-400`): `KIND_GLYPH` without `GLYPH_RGBA` maps
   R8 `texel` to `vec4(1,1,1,texel.r)`, so `texel.a` is raw glyph coverage (0 in transparent
   padding, 1 inside ink, ~1px AA ramp). A coverage map is **not** a signed distance field.

## 3. Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| R1 | `GLYPH_STROKE` fragment math treats raw R8 coverage as an SDF: `inflatedCov = clamp(texel.a + strokeW / sdfRadius * 0.5, 0.0, 1.0)` and `strokeCov = max(fillCov, inflatedCov)`. | `src/air-render/shaders.mjs:410-415` (pre-fix; header doc `:49-56`) | P1 — root cause of both M654 symptoms | **Yes** — localized `shaders.mjs` change (fixed) |
| S3 | Glyph cells are plain coverage (`fillText` alpha), not SDF or dual-stroke cells; ultimate crisp subpixel parity with Chrome needs SDF/stroke-baked cells (M613 follow-up F2). | `src/air-platform/browser-glyph-rasterizer.mjs:170-182` (out of scope) | P2 — residual outline fidelity | No (outside scope; documented follow-up) |
| S5 | `renderPlanItemToInstanceFields` hardcodes `sdfRadius` `1.5` rather than forwarding `textStroke.sdfRadiusPx`, unlike `batch.mjs:915-922`. Defaults agree (`1.5`), so brick-breaker default path is consistent. | `src/air-runtime/render-plan.mjs:5243` (out of scope) | P3 — custom radius alias only | No (outside scope; documented follow-up) |

### Why R1 produces exactly M654's "solid light-grey fill inside a grey box" 【代码实证 + numeric Node probe】

With `strokeW=1.6`, `sdfRadius=1.5`, stroke `[0.929,0.961,0.980,0.75]`, fill `vColor=[0,0,0,0]`:
- `strokeW / sdfRadius * 0.5 = 0.5333` is added **uniformly at every fragment**, even where
  `texel.a = 0`. Far outside ink (all transparent padding and the expanded ring): `strokeCov = 0.5333`,
  premul output alpha `0.75 * 0.5333 = 0.40`. Over a dark background `rgb(20,24,32)` that is
  `rgb(107,112,119)` across the entire quad rectangle — the **grey box**. Expanded neighbor quads
  (`letter-spacing: -.05em` ≈ −6px at 120px font, quad width `cell + 3.2px` > advance `cell − 6px`)
  overlap and merge into one continuous grey band over `打砖`. `块` has no stroke flag, no grey box.
- On glyph interior (`texel.a = 1`): `strokeCov = 1`, while `fillPremul = toPremul(vColor) * fillCov`
  has alpha `0` because `color: transparent`, so `outC = strokePremul` (alpha `0.75`, screen
  `rgb(183,190,195)`) uniformly over both the inner band and ink interior — **solid light-grey silhouette
  with no hollow center**.

## 4. Fix implemented (in scope, `air-render` only) 【代码实证】

`src/air-render/shaders.mjs` `GLYPH_STROKE` branch and header doc only (vertex shader, instance
layout, flags, batch packing, `air-font` quad expansion all unchanged):

- `fillCov = clamp(texel.a, 0.0, 1.0)` kept unchanged (M613 P1-1 raw-coverage fill preserved).
- Estimate local signed distance `dist` (device px, positive outside ink, negative inside) from an
  8-tap ring of coverage samples at radius `tapR = max(halfW + soft * 0.5, 1.0)`:
  `avgCov = mean(ring samples)`; `dist = tapR * cos(avgCov * PI)` (cosine mapping inversion:
  `avgCov = 0.5` → `dist = 0` on contour; `1` → `-tapR`; `0` → `+tapR`). This chord/cosine relation
  is scale-free, so stroke width in CSS px is DPR-invariant.
- Ring taps sample coverage via `dot(textureLod(uTexture, sampleUv, 0.0), covCh)` where `covCh` is
  `.r` for R8 (`coverageFromR`) and `.a` otherwise. `textureLod(..., 0.0)` avoids implicit-derivative
  non-uniform branch issues (glyph pages have no mipmaps, linear filtering).
- Offsets convert device px to UV via `uvSpan = vUVRect.zw - vUVRect.xy` (negated `y` under
  `FLAG_UV_FLIP_Y`) divided by `max(vSizePx.xy, vec2(1.0))` — exact for any page size, DPR, or quad
  expansion ratio, and safe under `wrap: clamp` (`texture-pipeline.mjs:257`).
- `halfW = strokeW * 0.5`; `soft = clamp(sdfRadius, 0.5, max(halfW * 2.0, 0.5))`;
  `strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0)` — a centered stroke band of total
  width `strokeW` around the 0.5 contour.
  - Transparent fill (`vColor.a = 0`): `fillPremul = 0`, `outC.a = strokeCov * vBorderColor.a`, which
    is `0` deep inside ink and in distant padding → both `discard` (`outC.a <= 0`). Result: hollow
    outline only, zero grey box, zero background quad.
  - Opaque fill: `fillPremul` covers ink interior; the outer half of `strokeCov` shows cleanly
    outside the contour (stroke under fill, premultiplied, same as before).
- Neighbor-cell safety at brick-breaker `width = 1.6` (DPR 1): `tapR = 1.55` device px is inside
  both the quad's `1.6px` UV expansion margin (`glyph-atlas.mjs:1088`) and the cell's own `2px`
  transparent padding (`DEFAULT_GLYPH_PADDING = 2`). Adjacent shelf cells have an additional `pad`
  gap (`glyph-atlas.mjs:516` `cursorX += width + pad`), so ink-to-ink distance on the shelf is
  `2*rasterPad + atlasPad = 6px` — well beyond `tapR`. Large strokes (>> 4px) can still exceed the
  quad's expansion margin; that limit is part of follow-up S3.

## 5. Tests and evidence limits

- `test/air-render/m668-text-stroke-hollow.test.mjs` (new, 7 tests): GLSL-fragment-locked CPU replica
  over synthetic R8/RGBA8 pages; `.title-outline` transparent fill hollow outline + zero grey box +
  legacy-formula mutation teeth on the same page; opaque fill over stroke; R8 `.r` vs RGBA8 `.a`;
  `UV_FLIP_Y` ring-tap direction; DPR width invariance; end-to-end `emitGlyphQuads` → `packRenderPlan`
  & `createInstanceFields` parity on `打砖` geometry; LF / no `node:` imports / 2000-instance linear perf.
- `m613-text-stroke.test.mjs` and `m660-stroke-flag-reconcile.test.mjs`: only the assertions that
  string-locked the broken `inflatedCov` expression were updated to the corrected contour-band
  formula (same maintenance pattern as M613 review-fix commit `33a7bc19`); M613 P1-1 and M660 guard
  assertions are unchanged. All other pre-existing tests untouched.
- Pure-Node results: `node --test test/air-render/*.test.mjs test/air-font/*.test.mjs` → **324/324 pass,
  exit 0**. `node --test test/air-runtime/text-stroke-pseudo-anchor.test.mjs` → **9/9 pass, exit 0**.
  Four in-place mutations of `shaders.mjs` (`strokeCov=fillCov`, `halfW=0`, dropping flip Y in `uvDir`,
  and wrong `pxToUv` divisor) each turned `m668-text-stroke-hollow.test.mjs` red (exit 1).
- 【未证实待验】 No Chrome/GPU launched per mission constraints; real browser pixel diff of
  `brick-breaker` hero title against Chrome remains to be rechecked by a browser-capable mission
  (M654-style runner). S3/S5 are recorded above as follow-ups for their owning scopes.
