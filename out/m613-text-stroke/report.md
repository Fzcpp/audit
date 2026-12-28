# M613 — `-webkit-text-stroke` glyph outline rendering: research + localized fix

Mission: StyleResolver emits BoxExtras.textStroke; runtime `normalizeBoxExtras`
drops it; no stroke draw path (M598 report). Design/implement localized stroke
glyph support in air-font/air-render or document exact multi-module follow-up.

Labels: [C] code read, [T] Node run this mission. Base `c07d7a6a`, Node v24.15.0.

## 1. End-to-end map [C]

Producer (complete): `src/air-style/resolver.mjs:1649` `buildTextStroke`
(width em/rem/vw/calc, currentColor, inheritance); `buildBoxExtras`
(`resolver.mjs:1678-1753`) attaches `extras.textStroke` only when effective;
shorthand expands at `values.mjs:1151`. Contract `BOX_EXTRAS_FIELDS`
(`side-records.mjs:69`) + `validateTextStrokeRecord` (`side-records.mjs:312`).

Drop point G1 (severity: high — whole feature invisible downstream):
`src/air-runtime/render-plan.mjs:1161` `normalizeBoxExtras` returns 8 fields
without `textStroke`; `mergeBoxExtrasFields` (`render-plan.mjs:1207`) and
`explicitBoxFieldsFromStyle` (`render-plan.mjs:1245`) likewise have no stroke
field, so the value dies before per-node extras exist. Documented at
`side-records.mjs:50-51`; locked by test assertion
`test/air-contracts/side-records.test.mjs:548` ("normalizeBoxExtras drops
textStroke (documented gap)").

No consumer G2 (severity: high): `src/air-runtime/runtime.mjs:961`
`emitGlyphQuadsForLines` passes only `{lines, atlas, originX/Y, color, font,
keyResolver, skipMissing}`; `src/air-assembly/font-engine.mjs:704` delegates
unchanged; nothing reads BoxExtras.textStroke anywhere under `src/` [C,
grep-verified].

Atlas G3 (severity: medium): `src/air-font/glyph-atlas.mjs` `emitGlyphQuads`
had no stroke input; glyph cells store plain coverage (R8 or RGBA alpha),
keys are `family|weight|style|sizePx|cp` (`glyph-atlas.mjs:167`) with no
stroke dimension; `docs/04:661` anticipated a dedicated stroke bucket only
"if" single-tint cannot express fill+stroke. Platform rasterizer
`src/air-platform/browser-glyph-rasterizer.mjs:187` rasterizes fill-only
(`fillText`, alpha channel) with a stroke-less cache key — out of M613 scope.

Draw path G4 (severity: high): GLYPH fragment branch
`src/air-render/shaders.mjs` (texture branch) was
`toPremul(texel * vColor) * covOuter` — one coverage, one tint; no stroke
color/width inputs existed in the 40-float instance contract
(`src/air-contracts/instance-layout.mjs:35-46`: aExtra/aBorderColor unused
for GLYPH). Renderer `src/air-render/renderer.mjs` consumes packed instances
only, so it needed no change.

Consumers needing G1/G2 wiring [C]: GLYPH emitItem sites
`render-plan.mjs:3377`/`:3524` (flags:0, extra:ZERO4); `normalizeGlyph`
(`render-plan.mjs:2034`) keeps only rect/uvs/textureRef/color.

## 2. What M613 implements (in-scope, additive) [T]

air-font (`src/air-font/glyph-atlas.mjs`, `index.mjs`):
- `normalizeTextStrokeInput(textStroke, fallbackColor)` exported: accepts
  resolver shape `{width, color:{r,g,b,a}}`, array colors, missing alpha
  (defaults 1), missing color (falls back to fill). Returns
  `{width, color:[r,g,b,a], visible}` or null for width<=0/non-finite,
  alpha<=0, non-object/hostile input (getter throws -> null, never throws).
- `emitGlyphQuads({..., textStroke})`: per-glyph `glyph.textStroke` beats
  run-level option. No stroke => quads identical to legacy (enumerable keys
  and values). With stroke => quad rect expanded by width on all sides, UVs
  shifted by the same ratio (glyph body samples identically; ring samples
  transparent padding), plus non-enumerable `textStroke` +
  `strokeVisible:true` (enumerable key set unchanged — locked-shape tests
  stay green). Missing glyphs never emit stroke quads.

air-render (`src/air-render/shaders.mjs`, `batch.mjs`):
- New instance flag `GLYPH_STROKE = 64` (bit 6); `INSTANCE_FLAGS_KNOWN_MASK`
  0x3f -> 0x7f so `sanitizeInstanceFlags` keeps it. One pre-existing
  assertion updated (`test/air-render/review-fixes.test.mjs:635`).
- `createInstanceFields`: GLYPH spec `textStroke{width|widthPx,color,
  sdfRadius}` or flat `strokeWidth/strokeColor/sdfRadiusPx` sets the flag,
  `aExtra=[width, sdfRadiusPx(default 1.5),0,0]`, `aBorderColor`=stroke
  color. Invalid width/color or non-GLYPH kind => legacy-clean (no flag,
  zeroed slots). Explicit `aExtra` is overwritten only when a valid stroke
  spec is present; explicit borderColor is superseded by stroke color.
- Fragment: GLYPH+flag composites stroke (aBorderColor) under fill
  (aColor), premultiplied, clipped by covOuter. `fillCov` is the raw texel
  coverage (P1-1 fix r1: the original SDF-remapped fill term made hard-edged
  R8 interiors translucent 0.833 and tinted the ring 0.167 at the default
  sdfRadius 1.5; raw coverage keeps interior=1 and ring=0-fill parity with
  the legacy path). `strokeCov` is the coverage inflated outward by
  strokeWidth with an sdfRadius soft edge, floored at `fillCov`, so the
  stroke only adds coverage outside the ink. Non-stroke branches
  byte-identical. No renderer.mjs change (packed instances only).

Verification [T]: new `test/air-font/m613-text-stroke.test.mjs` (5) +
`test/air-render/m613-text-stroke.test.mjs` (5): legacy byte-identity,
expansion/UV math, per-glyph precedence + fallback, hostile inputs, missing
glyphs, mask teeth, mock-GL upload readback, 1000-glyph linear guards in
both modules. Directed run:
`node --test test/air-font/*.test.mjs test/air-render/*.test.mjs` ->
270/270 pass, exit 0. Adjacent `test/air-contracts`: 58/59 exit 1 both
before and after (pre-existing `boxExtras.fontStyle` strict failure,
verified on stashed clean tree; unrelated to M613).

## 3. Follow-up scopes for end-to-end rendering (not in M613 scope)

F1 air-runtime (medium): `normalizeBoxExtras` + `mergeBoxExtrasFields` +
`explicitBoxFieldsFromStyle` carry `textStroke` (validated/cloned);
`runtime.mjs emitGlyphQuadsForLines` passes node stroke into emit options;
`render-plan.mjs normalizeGlyph`/run normalization thread stroke onto GLYPH
items (`textStroke` spec field) so `createInstanceFields` fires. Update the
locking assertion at `side-records.test.mjs:548`.
F2 air-platform (medium): rasterizer stroke variants — either stroke-aware
cells (`strokeText` with lineWidth + dual-channel cell) for crisp CSS-parity
outlines, or SDF-baked alpha; cache key gains stroke dimension. The M613
shader path works with today's fill-only cells (padding ring) but outline
quality is SDF-approximate; pixel gates vs Chrome must measure before any
parity claim [未证实待验: no browser run in M613].
F3 air-assembly/font-engine (low): forward `options.textStroke` (already
pass-through by spread) + document; ensure atlas page padding >= max stroke
width or expansion samples neighbor cells (today: padding 2 default).
F4 contracts (low): note bit 6 in instance-layout header; TEXT_STROKE
consumer note in side-records.mjs:15-17 once F1 lands.

## 4. Limits of M613

Stroke draws only when a caller supplies it to emitGlyphQuads and maps quads
to GLYPH specs with `textStroke` — F1 required for production pages. SDF
softness approximates -webkit-text-stroke (Chrome: true centered stroke);
not pixel-identical (needs F2 + browser pixel gate). Transparent fill works:
fillPremul alpha 0, stroke remains.
