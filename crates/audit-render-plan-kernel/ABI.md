# audit-render-plan-kernel — PoC slice ABI, parity boundary and gaps

ADR-030 (重 Rust 轻 JS) first-slice prototype: a standalone Rust crate that
computes a narrow, self-contained part of the render-plan pipeline — paint
order, overflow clip inheritance, BOX + GLYPH + legacy single-gradient item
emission, element transform matrices / transform-origin resolution (with the
M947 layout-baked pure-translation shift), 44-float instance packing, default
batch grouping, the `uGradTable` stop table and the per-item matrix/origin
output table — from StyleRecord v2 paint rows plus gradient and transform
side-table row inputs, and produces output byte-identical to the current JS
reference on the covered feature set.

No runtime wiring: the legacy monolithic JS render-plan planner
(`src/air-runtime/render-plan.mjs`) was retired from `src/` in M482
(kernel-only render-plan core, fail-closed); the remaining
`src/air-runtime/render-plan-*.mjs` helpers, `src/air-render/batch.mjs` and
the renderer are untouched. The crate is consumed only by its own Node
parity/ABI tests under `test/air-render-plan-kernel/`.

> Artifact note: the standalone `crates/audit-render-plan-kernel/dist/`
> directory is retired and not committed in the repo; every
> `dist/audit_render_plan_kernel.wasm` size/sha256 entry below is historical
> provenance only (a local dev build goes to the Cargo target directory). The
> unified runtime loads only `crates/audit-core/dist/audit_core.wasm` (ABI 5,
> 321 functions + 1 memory = 322 exports, caps 0x7ffffffe); historical ABI 1-4
> core profiles and their `dist-v1`..`dist-v5` directories are retired and
> deleted.

M231 (Phase 4b next families, 2026-12-30) extends the `abi-v2` feature (export
surface and behavior of the feature-off v1 artifact unchanged) with
filters/backdropFilters composite items (words 112/113), text-shadow targets
2/3, textExtras glyph stroke/fill (word 117), repeating backgroundLayers
single-item branches and the text-shadow output table — see "ABI v2" below.

M243 (2026-12-30) adds the default-off Cargo feature `abi-v3 = ["abi-v2"]`
with 3 `audit-arena` handoff segment consumer exports (55 functions / 58
exports with `abi-v3` on; the 52/55 `abi-v2` surface stays unchanged) and
StyleRecord v2 schema rev 1 acceptance under `abi-v3` — see "ABI v3" at the
end of this document.

M258 (2026-12-30) adds pseudo-element support (`::before` / `::after`) via
tree node kind 2 without changing any export surface (43/46 feature-off,
52/55 `abi-v2`, 55/58 `abi-v3`) — see "Pseudo elements (M258)" below.

M262 (2026-12-30) defines the S2a mirror / item-extra reattachment contract
and text-shadow halo / glyph-stroke expansion semantics against the frozen
export surfaces (43/46 feature-off, 52/55 `abi-v2`, 55/58 `abi-v3`, no new
exports or mirror tables), and closes three clip-shape attachment gaps
(pseudo content/placeholder own shape, shared-style text glyph shape,
tree-inherited ancestor shape on all descendant items) — see "S2a" at the end
of this document.

M297 (2026-12-30) adds the default-off Cargo feature `abi-v4 = ["abi-v3"]`
with the S2e filters / groups slice (68 functions / 71 exports with `abi-v4`
on; the 43/46, 52/55 and 55/58 lower-profile surfaces and the standalone
feature-off dev build stay unchanged; the crate `dist/` directory is retired
and not committed): `air_render_set_blend` per-node
blend/isolation input staging, full filter/backdrop state resolution
(drop-shadow / url / non-identity colour steps, 8-step truncation, opacity
alpha fold, backdrop RSS ignoring non-blur steps), group boundary markers
(kind 9 `LAYER_QUAD`, new role codes 11 group-open / 12 group-close), the
group descriptor table and the filter-state / step / function descriptor
tables — see "ABI v4" at the end of this document.

M335 (2026-12-30) adds the default-off Cargo feature `abi-v5 = ["abi-v4"]`
with the S2d images / inline-SVG / `object-fit` / background `url()` layer
slice on top of the `abi-v4` line (73 functions / 76 exports with `abi-v5`
on; the 43/46, 52/55, 55/58 and 68/71 lower-profile surfaces and the standalone
feature-off dev build stay unchanged; the crate `dist/` directory is retired
and not committed): `air_render_set_resources` +
`air_render_resource_stride_u32` (16-u32 resource input table), StyleRecord v2
word 119 `ImagesRow` decode (object-fit / object-position), `TEXTURE_QUAD`
(kind 4) emission for legacy background images (role 13), IMG nodes (role 14)
and inline SVG nodes (role 15, subtree suppressed), backgroundLayers url
layers in reverse order, and the image-item descriptor table
(`air_render_image_item_*`, stride 12 f32). Item row stride stays 72 f32 and
item words 70/71 stay as defined (word 70 = M268 text metadata bitfield, word
71 reserved 0); roles 13/14/15 append to the M268 / M297 roles 9..12 — see
"ABI v5" at the end of this document.

M346 (2026-12-30) implements the KG-vis visibility slice on every feature
profile (no export or stride change; 43/46, 52/55, 55/58, 68/71, 73/76 surfaces
unchanged): StyleRecord v2 word 87 decodes as the `VISIBILITY` enum (0 visible,
1 hidden, 2 collapse; > 2 fails closed as `FEATURE_UNKNOWN_ENUM` 14; feature
15 is retired / reserved). A hidden element skips its own paint and the
paint-only side-row resolutions (gradient, transform, backgroundLayers,
filters, backdropFilters, images; paint-only SideRef words 112/113/114/119 no
longer fail closed for a hidden node) while still walking children with the
hidden element's content clip, accumulated opacity and inherited text-shadow /
textExtras / clip-shape context. Hidden text nodes and hidden pseudo nodes
return early before side-ref / run resolution. `display:none` still prunes
first after decode validation — see "Visibility hidden / collapse (M346
KG-vis)" at the end of this document.

M378 (2026-12-30) adds the default-off Cargo feature `abi-v6 = ["abi-v5"]`
with the S2f conic / repeating tiled-clipped / unit-context slice on top of
the `abi-v5` line (77 functions / 80 exports with `abi-v6` on; the 43/46,
52/55, 55/58, 68/71 and 73/76 lower-profile surfaces stay unchanged):
conic gradients emit `KIND_CONIC_GRAD` (10) items, repeating backgroundLayers
tiled / clipped branches are implemented (features 19 / 22 / 23 retired),
layer stop lengths resolve em / rem / vw / vh through `air_render_set_context`
plus the element font size / viewport, and the background-layer info table
(`air_render_bg_layer_info_*`, stride 12 f32) reports per-item mirror
metadata — see "ABI v6" at the end of this document.

M381 (2026-12-30) adds the default-off Cargo feature `abi-v7 = ["abi-v6"]`
with the S2i Stage B kernel-side instance expansion and per-item
instance-range output table on top of the `abi-v6` line (80 functions / 83
exports with `abi-v7` on; the 43/46, 52/55, 55/58, 68/71, 73/76 and 77/80
lower-profile surfaces stay unchanged). The kernel expands the live
kernel-mode families itself (glyph text-shadow halo taps, glyph stroke split,
per-side solid border strips, glyph text-gradient fill with gradient-table
stop append) and exposes `air_render_item_instance_range_count` / `_ptr` /
`_stride_u32` — see "ABI v7" at the end of this document.

## Reference JS parity targets

All parity checks compare against the JS reference oracle. The legacy
monolithic JS render-plan planner (`src/air-runtime/render-plan.mjs`) was
retired from `src/` in M482 (commit `c30b51f3`, kernel-only render-plan core,
fail-closed) and does not exist in the repo. Its historical reference
functions now live solely as test oracle helpers in
`test/air-render-plan-kernel/helpers.mjs` (`visit`, `visitTextNode`,
`paintBoxSurface` — combined background+border path and the legacy single
`GRAD_REF` gradient path — `emitItem`, `classifyChildren`, `contentClipRect`,
`rectIntersectsClip`, `toScreenRect`, `normalizeGradient`,
`resolveGradientStopOffsets`, `radialGeometryOf` with `parseRadialPosition`,
`createGradientTableBuilder` (`addStops` / `build`), `elementLocalTransform`,
`layoutBoxResolvedTransform`, `isPureTranslation`, `emitPseudoContent`, plus
the `buildReference(scene)` entry point that drives them).

Live `src/` modules the parity oracle calls:

- `src/air-runtime/render-plan-style.mjs`: `resolveBoxRadii`,
  `normalizeTransformOriginRecord`
- `src/air-runtime/render-plan-pack.mjs`: `renderPlanItemToInstanceFields`,
  `packRenderPlan`, `resolveOriginAxisPx`, `resolveTransformOriginPx`
- `src/air-runtime/render-plan-base.mjs`: `normalizeMatrix`,
  `resolveStyleTransformSide`
- `src/air-style/transform-percent.mjs`: `resolveTransformPercentMatrix` +
  `cleanMatrix` (the legacy JS module `src/air-style/resolver.mjs` was retired
  and removed — the Rust kernel `air_style_resolve` /
  `src/air-style/value-core-adapter.mjs` is canonical)
- `src/air-runtime/render-plan-pseudo.mjs`: pseudo-element descriptor helpers
  (`normalizePseudoElementName`, `normalizePseudoDescriptor`,
  `preparePseudoElements`); `emitPseudoContent` itself lives in the test oracle
- `src/air-contracts/instance-layout.mjs`: `INSTANCE_ATTRIBS` (44 floats /
  176 B), `writeInstance`, `RENDER_KIND`
- `src/air-render/batch.mjs`: `computeBatchesInto`, `groupInstances` (default
  options)
- `src/air-contracts/style-record-v2.mjs` (layout words; SideRef words 108..119
  are 1-based row ids, 0 = none) and `STYLE_V2_PAINT_WORD`
  (`src/air-contracts/style-side-tables-core.mjs`; the legacy JS module
  `src/air-style/style-record-v2-emit.mjs` was retired and removed)
- Element transforms: `normalizeMatrix` + `resolveStyleTransformSide`
  (`src/air-runtime/render-plan-base.mjs`), `resolveTransformPercentMatrix` +
  `cleanMatrix` (`src/air-style/transform-percent.mjs`),
  `normalizeTransformOriginRecord` (`src/air-runtime/render-plan-style.mjs`),
  `resolveOriginAxisPx` + `resolveTransformOriginPx`
  (`src/air-runtime/render-plan-pack.mjs`), and the `aMatLoc1` / `aMatLoc2`
  packing slots (`renderPlanItemToInstanceFields`).

The kernel parity tests (`test/air-render-plan-kernel/fuzz.test.mjs` and the
`abi*.test.mjs` suites; item/instance parity runs through
`test/air-render-plan-kernel/helpers.mjs`, while `abi-v13-group-bounds.test.mjs`
tests group bounds directly) assert:
item rows deep-equal to a projection of JS `plan.items` (all numbers f32-rounded
as the item row stores f32), the item matrix / origin table deep-equal to
`[...aMatLoc1, ...aMatLoc2]` of `renderPlanItemToInstanceFields(item)` (f32),
the instance buffer byte-identical to `packRenderPlan(...).buffer`, batch rows
deep-equal to `groupInstances(packed.buffer, packed.instanceCount).batches`,
and the gradient table (`present`, `width`, `stopCount`, `usedTexels`,
`version` and the full float payload) equal to `plan.gradTable` (`null` when
the plan interns no stops). The parity harness maps a 0-based JS
`sideTables.gradient[i]` handle to kernel style word 108 = `i + 1` and a
0-based JS `sideTables.transforms[i]` handle to kernel style word 110 = `i + 1`
(the StyleRecord v2 1-based row id).

## Covered slice (per `build` call, full rebuild)

1. **Tree traversal / paint order** (`classifyChildren` semantics): parent box
   paints before its children; children sorted negative z ascending, zero z in
   document order, positive z ascending; ties keep document order.
   `display:none` (v2 word 1 code 1) prunes the subtree before paint and
   before the SideRef unsupported check.
2. **Style input**: StyleRecord v2 rows (128 u32 words, schema rev 0) read for
   - display (word 1, `STYLE_V2_ENUM.display`: 0/2..14 paint, 1 prune),
   - overflow / overflow-x / overflow-y (words 4/5/6, codes 0 unset, 1 visible
     .. 5 clip; non-zero words 5/6 win over word 4; anything != visible clips),
   - border widths (words 35..42 unit+value pairs; unit 0 unset, unit 1 px),
   - z-index (words 81 kind / 82 i32; kind 0/2 => 0),
   - opacity (words 83 kind / 84 f32; kind 0 => 1),
   - border style (word 86: 0 none, 1 solid, 2 dashed, 3 dotted),
   - visibility (word 87, `VISIBILITY` enum: 0 visible, 1 hidden, 2 collapse;
     any non-zero code hides the node's own paint, > 2 fails closed as unknown
     enum 14 — see "Visibility hidden / collapse (M346 KG-vis)"),
   - paint colors (words 89..92 background, 93..96 color, 97..100 border),
   - corner radii (words 101..104, numeric px).
   Words 120..127 must be 0 for rev0 rows (under `abi-v3` rev1/rev2/rev3 rows
   are accepted per "StyleRecord v2 schema rev 1 / rev 2 / rev 3 under
   `abi-v3`"). Word
   108 is the gradient side-ref id (item 2b)
   and word 110 the transform side-ref id (item 2c); both use the same 0 /
   `0xffffffff` (`AUX_NONE`) = none convention. SideRef words 109 and 111..119
   non-zero are recorded as `side_ref_feature` and fail closed (status 3,
   feature 2 and 4..12, offending node id) when the node is painted — element
   rows and text-node own style rows alike. `display:none` defers only the
   SideRef check for elements; the other paint-row validations (non-px border
   width unit 13, unknown enum 14) still fail closed during decode before the
   subtree is pruned. For a visibility-hidden element, paint-only SideRef words
   112 (filters), 113 (backdropFilters), 114 (backgroundLayers) and 119
   (images) are skipped instead of failing closed (own paint emits nothing),
   while the first non-paint-only unsupported word still fails closed — a
   paint-only word earlier in the row never masks a later inherited-context /
   non-paint word (e.g. hidden 114 + 117 -> feature 10, hidden 112 + 115 ->
   feature 8, hidden 113 + 118 -> feature 11; hidden 112 + 119 -> accepted).
   Visible-node attribution stays the first unsupported SideRef word
   (`side_ref_feature`); hidden nodes use `side_ref_non_paint_feature`.
2b. **Legacy single gradient** (`GRAD_REF`, style word 108, `paintBoxSurface`
   legacy `if (!backgroundEmitted)` branch):
   - word 108 = 0 or `0xffffffff` (`AUX_NONE`) => no gradient. Any other value
     is a 1-based StyleRecord v2 gradient row id (`id - 1` indexes the staged
     gradient rows). With zero gradient rows staged the ref fails closed as
     `STATUS_UNSUPPORTED_FEATURE` feature 1 (`FEATURE_GRADIENT_TABLE`), matching
     the pre-gradient slice; with rows staged but `id - 1` out of range it is a
     protocol error `gradient-ref-out-of-range`. A text node's own style row
     ignores word 108 (JS `visitTextNode` never reads `gradRef`), so text
     children sharing a gradient parent's row still paint.
   - The gradient row is decoded and validated when the element is visited
     (`display:none` prunes first); the normalized gradient follows JS
     `normalizeGradient` exactly: `<kind 0 linear | 1 radial>`, repeating flag,
     angle defaulting to 180, explicit radius only when finite > 0, optional
     `rx/ry/centerX/centerY` (non-finite word = absent), ASCII descriptor
     (non-ASCII byte => protocol `gradient-descriptor-invalid`, length > 64 =>
     `gradient-row-invalid`), stops with omitted (`non-finite`) offsets filled
     by CSS even distribution and clamped non-decreasing into `[0, 1]`
     (`resolveGradientStopOffsets`), colors clamped 0..1 with invalid color
     falling back to `[0, 0, 0, 1]`. A row with zero stops normalizes to "no
     gradient" (JS `normalizeGradient` returns null) and the normal box path
     runs.
   - Emission mirrors JS: when the element paints (positive rect, intersects
     the active clip), a valid gradient emits a `LINEAR_GRAD` (kind 2) or
     `RADIAL_GRAD` (kind 3) item, role `gradient` (code 4), replacing the
     background box; a visible border still paints as a border-only BOX item
     AFTER the gradient. If no gradient resolves, the combined background+border
     box path is unchanged. The gradient item carries `radius` = resolved box
     radii, `color` = first stop with alpha `clamp01(a * opacity)`,
     transparent border / zero border width, `auxHandle = id - 1` (resolver
     handle), `flags = 8` (`INSTANCE_FLAGS.GRADIENT_REPEAT`) when repeating,
     `extra = [angle, stopBase, stopCount, 0]` for linear and
     `[rx, ry, cx, cy]` for radial, `uvRect = [stopBase, stopCount, 0, 0]` for
     radial and absent for linear, `clipRect` = active clip.
   - Radial geometry ports `radialGeometryOf` / `parseRadialPosition`:
     descriptor keywords (`circle`/`ellipse`, `closest-side`/`farthest-side`/
     `closest-corner`/`farthest-corner`), explicit `px`/`%` sizes, `at
     <position>` with edge keywords, lengths and percentages; default ellipse
     farthest-corner at center.
   - Stops are interned into the `uGradTable` frame in emission order by
     `createGradientTableBuilder.addStops`: stop colors keep RGB and scale alpha
     by the element's accumulated opacity (`clamp01(a * opacity)`), identical
     stop lists dedupe (exact f64 equality after scaling, 64-stop cap per
     list), capacity grows in powers of two from 16 texels, each stop is 8
     floats `[r, g, b, a, offset, 0, 0, 0]`. Culled elements (`display:none`,
     zero rect, clipped away) never intern stops — matching JS, which only
     calls `addStops` inside `paintBoxSurface`.
2c. **Element transforms** (`elementLocalTransform` / `normalizeMatrix` /
   `resolveTransformPercentMatrix` / `resolveTransformOriginPx` /
   `renderPlanItemToInstanceFields`):
   - Word 110 = 0 or `0xffffffff` (`AUX_NONE`) => no transform (identity
     matrix, no origin). Any other value is a 1-based transform side-table row
     id (`id - 1` indexes the staged transform rows, set via
     `air_render_set_transforms`). With zero transform rows staged the ref
     fails closed as `STATUS_UNSUPPORTED_FEATURE` feature 3
     (`FEATURE_TRANSFORM_TABLE`, offending node id), preserving the pre-slice
     behavior; with rows staged but `id - 1` out of range it is a protocol
     error `transform-ref-out-of-range`.
   - Transform row decode (`src/transform.rs`): matrix words 0..6 must be
     finite f32 (else `transform-row-invalid`); percent words 6..10 decode as
     `finiteOr(..., 0)`; flags word 10 allows only bit 0
     (`ORIGIN_PRESENT`) and bit 1 (`BAKED_SHIFT`) — any other bit fails
     `transform-row-invalid`; reserved words 17..19 must be 0; when a flag is
     off its payload words (origin 11..14 / baked 15..16) must be 0; origin
     axis units 11/13 must be `<= 6` else `transform-origin-invalid`; a
     baked-shift flag requires a pure-translation base matrix
     (`a = d = 1`, `b = c = 0`) else `transform-baked-shift-not-translation`
     and finite baked-shift words (else `transform-row-invalid`). A short row
     (unaligned table) fails as `table-length-not-aligned` /
     `transform-row-invalid`.
   - Matrix resolution mirrors `resolveTransformPercentMatrix` +
     `cleanMatrix`: `tx += (pctW[0] * W + pctH[0] * H) / 100`,
     `ty += (pctW[1] * W + pctH[1] * H) / 100` with `W`/`H` the node rect
     width/height (0 when the node has no rect; non-finite box sizes count
     as 0); a percent word pair with non-finite words decodes through
     `finiteOr` as 0; then every `|v| < 1e-12` collapses to `+0`. Non-finite
     matrix entries fail closed instead of falling back to identity the way
     JS `normalizeMatrix` returns null -> identity.
   - Transform-origin px resolution mirrors `resolveTransformOriginPx` /
     `resolveOriginAxisPx` against the element box `(w, h)`
     (`max(0, finiteOr(w, 0))`): origin axis unit codes are 0 unset (= 50%),
     1 px (value), 2 percent (`value * base / 100`), 3 `center`
     (`base * 0.5`), 4 axis start (x `left` / y `top` -> 0), 5 axis end
     (x `right` / y `bottom` -> base), 6 unresolved length or wrong-axis
     keyword (-> 0, matching JS `resolveOriginAxisPx` returning null -> 0).
     Absent origin flag => `None` => legacy `[0, 0]` packing slots; a declared
     origin (even CSS-default `50% 50%` / `center`) requires setting bit 0.
     `-0` cleans to `+0`.
   - Every BOX item (background / border, including the border-only box
     after a legacy gradient) and every legacy gradient item emitted for the
     element carries the resolved matrix and (when present) resolved origin
     px. GLYPH items always carry `IDENTITY_MATRIX` and no origin (JS
     `visitTextNode` passes `IDENTITY_MATRIX`, and `emitItem` never attaches
     `transformOrigin` to `GLYPH` kind); a text node's own style row word 110
     is ignored exactly like word 108 — only element rows consume the
     transform side ref. An origin-only declaration (`transform-origin`
     without `transform`) is represented by a transform row with an identity
     matrix and the origin flag.
   - M947 baked shift: with flag bit 1 set the layout pass already baked the
     pure-translation matrix into the node (and descendant) layout rects. The
     element paints its box at `rect - bakedShift` (only when the shift is
     non-zero, matching JS `bakedShift[0] !== 0 || bakedShift[1] !== 0`), with
     the resolved matrix carrying the translation so the shader applies it
     once; culling and the child clip still use the original layout rect.
   - Error precedence for a visited element: side-ref unsupported check
     (words 109 / 111..119) -> gradient row resolution/validation -> transform
     row resolution/validation -> paint. `display:none` prunes before both
     row reads; other visited elements (even zero-rect or clipped-away ones)
     validate their transform row fail-closed, mirroring the gradient row
     behavior.
3. **Box paint** (`paintBoxSurface` combined path, no shadows / background
   layers / images / filters in the v1 slice; shadows, backgroundLayers,
   filters/backdropFilters and text-shadow/textExtras are enabled under Cargo
   feature `abi-v2`, see "ABI v2" below):
   - `borderVisible = borderWidth > 0 && borderStyle != none && borderColor.a > 0`
   - `bgVisible = bgColor.a > 0`; combined BOX item role `background` (or
     `border` when only the border is visible); when a legacy `GRAD_REF`
     gradient resolves, the gradient item is emitted before a border-only BOX
     item and the background box is suppressed (see item 2b).
   - color/border alpha multiplied by accumulated opacity, clamped 0..1;
     opacity is `clamp01(parentOpacity * ownOpacity)` per element
   - corner radii normalized with the CSS global overlap factor
     (`effectiveRadiiPair`); circular only (`radiusY` mirrors `radius`)
   - per-side border widths attached as `borderWidths` only when non-uniform,
     `borderWidth > 0` and scaled border alpha > 0
   - dashed/dotted: `aExtra = [borderWidth, pattern, 0, 0]`,
     `borderStyle = pattern`; for BOX the per-side widths ride `uvRect`
     (uniform writes the `[0,0,0,0]` sentinel) and `borderWidths` is dropped
4. **Overflow clip**: padding-box clip in layout px intersected with the parent
   clip, converted to screen px by subtracting viewport scroll; root/body
   (depth <= 1) degenerate clip rescue unions descendant extents (M710);
   `rectIntersectsClip` collapse/cull rules reproduced exactly.
5. **Text glyphs** (`visitTextNode` subset, no ellipsis/selection/decorations):
   - a text node's `run_row` is the head of a singly linked run chain (`run
     row word 12 = next_run`, `0xffffffff` terminates); every run in the chain
     is painted in order, matching JS `normalizeTextRuns` + the `visitTextNode`
     runs loop. A chain cycle or out-of-range link fails closed
     (`run-chain-cycle` / `run-row-out-of-range`)
   - run rect: when run flags bit 2 (`has_rect`) is set, the row's `rect` is
     authoritative — a finite rect with `w <= 0` or `h <= 0` drops the whole
     run (matching JS `normalizeTextRuns`), and a flagged non-finite rect
     fails closed (`run-rect-non-finite`); the adapter sets the bit only for a
     finite rect. Without the bit the run rect falls back to `boundsOfGlyphs`
     of the run's glyphs, then the node rect, then the parent rect, and the
     resolved rect must have `w > 0` and `h > 0`
   - run rect, optional run color, optional run texture ref; glyph rect, glyph
     UVs (taken literally from the glyph row; only non-finite values fall back
     to `[0,0,1,1]`, so the adapter must write `[0,0,1,1]` for absent UVs),
     optional glyph color, optional glyph texture ref, optional glyph
     `textStroke { width, color }`
   - run cull by run rect, per-glyph cull by glyph rect against the active clip
   - glyph color alpha = `clamp01(baseAlpha * accumulatedOpacity)`; RGB from
     glyph color > run color > effective style color
   - stroke valid only when width > 0 (finite) and color finite with scaled
     alpha > 0; stroke color alpha multiplied by accumulated opacity
   - a text node whose `style_row` equals its element parent's row is treated
     as inherited (`distinctOwn = false`): its own opacity is not applied a
     second time. A different style row is an own style (opacity multiplies).
     Text-node own style rows carrying SideRef words fail closed like elements.
6. **Instance packing** (`renderPlanItemToInstanceFields` + `writeInstance`):
   44 floats in `INSTANCE_ATTRIBS` order (aPosSize, aMatLoc1, aMatLoc2,
   aRadius, aColor, aParams, aExtra, aBorderColor, aClipRect, aUVRect,
   aRadiusY). `aMatLoc1 = [a, b, c, d]` and `aMatLoc2 = [tx, ty, originX,
   originY]` come from the item's resolved matrix and origin px (identity
   `[1,0,0,1,0,0]` + origin `[0,0]` when no transform/origin applies; GLYPH
   items always use identity + `[0,0]`), `auxHandle =
   -1` (gradient items carry `id - 1`), `clipRect` absent => `NO_CLIP [0,0,-1,0]`,
   UV fallback `[0,0,1,1]` (linear gradients keep the default UV; radial
   gradients put `[stopBase, stopCount, 0, 0]` in `aUVRect`), GLYPH stroke =>
   `flags |= 64`, `aExtra [width, 1.5, 0, 0]`, `aBorderColor = stroke color`.
   `-0`/NaN normalize to `+0`, matching `Float32Array` store of
   `Number(v) || 0`.
7. **Batch grouping** (`computeBatchesInto` default options): programKey null,
   textureKey = texOrAtlasPage, gradKey default, scissor null => consecutive
   instances merge while `texturePage` matches. `kind` is NOT a merge key;
   mixed runs report `kind = -1` (JS `_mixKind`). `hasGradient` covers kinds
   2/3/10 and flag bit 256; gradient items use texture page 0 and therefore
   merge with page-0 box/glyph runs into a mixed-kind `hasGradient` batch.
   `hasClipPath` covers flag bit 128.
8. **Gradient table** (`createGradientTableBuilder` fresh `begin()`/`build()`
   frame): a successful build with no interned stops yields no table
   (`present = 0`, `len = 0`); otherwise `width = data.len() / 4` (capacity in
   texels, powers of two from 16), `height = 1`, `stopCount`, `usedTexels =
   stopCount * 2`, `version = 1`, `texelsPerStop = 2`, `floatsPerStop = 8`.
   The float payload is the capacity-sized array with unused slots zero.
   Every kernel `build` is a full rebuild: the table restarts at stopBase 0 and
   failed builds clear it.

## wasm ABI

Standalone crate (`[workspace]`, cdylib + rlib, no dependencies); a local dev
build emits `target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm`
with 0 imports (the crate `dist/` directory is retired and not committed in
the repo). All exports take/return
u32/f32/pointers; no panics cross FFI (inputs validated before slicing).
Handle table is a thread-local `RefCell<Vec<Option<RenderSession>>>`; handle
0 is invalid; freed handles return `STATUS_INVALID_HANDLE`.

### Constants / status codes

- `air_render_abi_version()` = 3 (v3 is additive over v2: transform side-table
  input, transform matrix/origin resolution, the item matrix/origin output
  table and `aMatLoc1` / `aMatLoc2` packing; v2 added the legacy gradient
  side-table input, gradient item emission and `uGradTable` outputs over v1)
- Strides: item 72 f32, item matrix 8 f32, instance 44 f32, batch 8 u32,
  node 12 u32, style 128 u32, run 16 u32, glyph 20 u32, gradient 32 u32,
  gradient stop 8 u32, transform 20 u32.
- Statuses: 0 OK, 1 INVALID_HANDLE, 2 PROTOCOL_ERROR, 3 UNSUPPORTED_FEATURE,
  4 INVALID_ARGUMENT.
- Unsupported feature codes: 1 = gradient ref (word 108) without any staged
  gradient rows (pre-slice fail-closed behavior), 2 = shadow (word 109) with
  no staged shadow rows or a malformed/unsupported shadow row (box and
  text-shadow targets 1/2/3 are supported under `abi-v2` when shadow rows are
  staged), 3 = transform ref (word 110) without any staged transform rows
  (pre-slice fail-closed behavior; supported when transform rows are staged),
  4 = clipShapes ref (word 111) with no staged rows / unsupported clip kind,
  5 = filter ref (word 112) with no staged rows, 6 = backdropFilter ref
  (word 113) with no staged rows, 7 = backgroundLayers ref (word 114) with no
  staged rows or an unsupported layer kind/gradient (gradient layers and the
  repeating single-item branches are supported under `abi-v2`), 8..12 =
  SideRef words 115..119 (gridTracks, animations, textExtras, tableStyle,
  images; words 112/113/117 are consumed under `abi-v2`), 13 = non-px border
  width unit, 14 = unknown enum/kind, 15 = retired / reserved (`FEATURE_VISIBILITY`;
  visibility hidden/collapse is decoded, never returned).
  `abi-v2` explicit sub-family codes: 16 = filter/backdropFilter `url()` step
  (`FEATURE_FILTER_URL`), 17 = `drop-shadow()` step
  (`FEATURE_FILTER_DROP_SHADOW`), 18 = non-identity color-matrix / opacity
  step (`FEATURE_FILTER_COMPOSITE`), 19 = backgroundLayers conic gradient
  (`FEATURE_BG_LAYER_CONIC`), 20 = backgroundLayers image/url layer
  (`FEATURE_BG_LAYER_IMAGE`), 21 = backgroundLayers solid color/text layer
  (`FEATURE_BG_LAYER_COLOR`), 22 = backgroundLayers repeating tiled linear
  layer (`FEATURE_BG_LAYER_REPEATING_TILED`), 23 = backgroundLayers repeating
  clipped cycle-window layer (`FEATURE_BG_LAYER_REPEATING_CLIPPED`),
  24 = element opacity < 1 with a filter/backdrop-filter isolation trigger
  (`FEATURE_GROUP_ISOLATION`), 25 = pseudo content text-decoration
  (`FEATURE_PSEUDO_DECORATION`), 26 = pseudo content selection highlight
  (`FEATURE_PSEUDO_SELECTION`), 27 = pseudo content `background-clip: text`
  gradient fill (`FEATURE_PSEUDO_TEXT_GRADIENT`), 28 = non-px padding unit on
  a pseudo style row when the pseudo content box is computed
  (`FEATURE_PSEUDO_CONTENT_BOX_UNIT`).
  Under Cargo feature `abi-v4` (M297) codes 16 / 17 / 18 are no longer raised
  (url / drop-shadow / non-identity colour steps resolve into the full filter
  state descriptor tables instead) and code 24 is no longer raised (opacity
  isolation triggers emit group boundary markers + the group table instead);
  codes 5 / 6 (filter / backdropFilter ref with no staged rows), 25..28 and
  the `filter-ref-out-of-range` / `backdrop-filter-ref-out-of-range`
  protocol errors keep their meaning. New abi-v4 protocol errors:
  `blend-row-count-invalid`, `blend-row-invalid` and `filter-row-invalid`
  (unknown filter step kind / non-finite drop-shadow colour; the same code
  already covered unknown filter kinds under `abi-v2`).
- Protocol error codes added in v2: `gradient-ref-out-of-range`,
  `gradient-row-invalid`, `gradient-descriptor-invalid`,
  `gradient-stop-range-out-of-bounds`, `gradient-stop-row-invalid`.
- Protocol error codes added in v3: `transform-ref-out-of-range`,
  `transform-row-invalid`, `transform-origin-invalid`,
  `transform-baked-shift-not-translation`.
- Protocol error codes added under `abi-v2` (M231): `filter-ref-out-of-range`,
  `backdrop-filter-ref-out-of-range`, `text-extras-ref-out-of-range`.
- Protocol error codes added by M258 (pseudo nodes): `pseudo-code-invalid`,
  `pseudo-flags-invalid`, `pseudo-origin-invalid`,
  `pseudo-origin-node-id-mismatch`, `pseudo-node-has-children`,
  `pseudo-not-in-origin-children`, `pseudo-child-order-invalid`,
  `pseudo-clip-out-of-bounds`, `pseudo-clip-non-finite`.

### Export list (43 functions; plus `memory`, `__data_end`, `__heap_base`)

- Session lifecycle: `air_render_session_new`, `air_render_session_free`
- Version / strides: `air_render_abi_version`,
  `air_render_item_stride_floats`, `air_render_item_matrix_stride_floats`,
  `air_render_instance_stride_floats`, `air_render_batch_stride_u32`,
  `air_render_node_stride_u32`, `air_render_style_stride_u32`,
  `air_render_run_stride_u32`, `air_render_glyph_stride_u32`,
  `air_render_gradient_stride_u32`, `air_render_gradient_stop_stride_u32`,
  `air_render_transform_stride_u32`
- Input staging: `air_render_input_ensure_capacity`,
  `air_render_input_capacity_u32`, `air_render_set_viewport`,
  `air_render_set_tree`, `air_render_set_styles`, `air_render_set_text`,
  `air_render_set_gradients`, `air_render_set_transforms`
- Build and outputs: `air_render_build`, `air_render_item_count`,
  `air_render_items_ptr`, `air_render_item_matrices_ptr`,
  `air_render_instance_count`, `air_render_instances_ptr`,
  `air_render_batch_count`, `air_render_batches_ptr`,
  `air_render_grad_table_present`, `air_render_grad_table_len`,
  `air_render_grad_table_ptr`, `air_render_grad_table_width`,
  `air_render_grad_table_stop_count`, `air_render_grad_table_used_texels`,
  `air_render_grad_table_version`
- Status / errors: `air_render_plan_version`, `air_render_last_status`,
  `air_render_unsupported_feature`, `air_render_unsupported_node`,
  `air_render_protocol_error_ptr`, `air_render_protocol_error_len`

Under Cargo feature `abi-v2` 9 additive exports compile in (52 functions),
under `abi-v3` 3 handoff segment consumers (55), under `abi-v4` 13 S2e
exports (68), and under `abi-v5` 5 S2d exports (73; see "ABI v5").

### Input staging

- Input staging lives in the shared `audit-arena` thread-local singleton
  Render slot (slot 3, 64-byte aligned, `ARENA_MAX_BYTES` = 64 MiB total arena
  cap fail-closed). `air_render_input_ensure_capacity(bytes) -> ptr` calls
  `stage_ensure(RENDER_SLOT, bytes)`: it resets only the Render slot cursor
  (every call stages a fresh region at the slot base; the other three slots
  keep their cursors and staged bytes), grows the Render slot capacity under
  the 64 MiB total arena cap, and returns the 64-byte-aligned slot base
  pointer in wasm memory. It returns null (0) when `bytes` exceeds the 64 MiB
  canonical cap (`MAX_STAGE_BYTES` = `ARENA_MAX_BYTES`), when the total arena
  cap or the allocation fails, leaving layout, capacities and cursors
  unchanged. The host must re-create views on `memory.buffer` after every call
  that can grow memory.
- `air_render_input_capacity_u32() -> u32` reports the Render slot capacity in
  u32 words (64-byte-aligned slot capacity / 4, so a multiple of 16 words);
  an over-cap null return leaves it unchanged.
- Input table pointers passed to the `set_*` exports must be non-null and
  4-byte aligned when their word count is non-zero, and the whole
  `[ptr, ptr + count * 4)` range must lie inside the wasm linear memory;
  any violation (including countable over-the-end ranges and aligned pointers
  outside memory) returns `STATUS_INVALID_ARGUMENT` before any slicing. A
  zero word count never dereferences the pointer (null accepted).
- `air_render_set_viewport(h, width, height, dpr, scroll_x, scroll_y) -> u32`
- `air_render_set_tree(h, nodes_ptr, node_words, children_ptr, child_words) -> u32`
- `air_render_set_styles(h, rows_ptr, style_words) -> u32`
- `air_render_set_text(h, runs_ptr, run_words, glyphs_ptr, glyph_words) -> u32`
- `air_render_set_gradients(h, rows_ptr, row_words, stops_ptr, stop_words) -> u32`
  (replaces any previously staged gradient rows/stops; word counts must be
  aligned to the 32/8-word strides, else `STATUS_INVALID_ARGUMENT`)
- `air_render_set_transforms(h, rows_ptr, row_words) -> u32` (replaces any
  previously staged transform rows; the word count must be aligned to the
  20-word stride, else `STATUS_INVALID_ARGUMENT`)
- `air_render_build(h) -> u32` (clears outputs, the item matrix table and the
  gradient table on any failure; increments `plan_version` only on success)

### Input row layouts (all u32 words; float payloads are IEEE-754 f32 bits)

Node row (stride 12): `[parent i32 (-1 root), child_start, child_count,
node_id i32, style_row, run_row (0xffffffff = none), kind (0 element / 1 text
/ 2 pseudo), rect_flags (bit0 has_rect; text nodes: bits 1..7 must be zero,
bits 8..31 = 1-based TEXT_PAINT descriptor id, see "S2c" below; pseudo nodes:
pseudo flag bits, see "Pseudo elements"), rect x,y,w,h]`. Node 0 is the root
(parent -1, must be an element or text node); children CSR preserves document
order.

Pseudo node rows (kind 2, M258; see "Pseudo elements (M258)" below):
- `parent` is the origin element node index (must be kind 0 and list this
  pseudo index in its children CSR; the origin's `node_id` must equal the
  pseudo row's `node_id`, which is the emitted item `nodeId`).
- `node_id` is the origin node id (mirrors JS `item.nodeId` for pseudo items).
- `style_row` is the pseudo's own StyleRecord v2 row; `run_row` is the pseudo
  content run chain head (`0xffffffff` = no runs; same run/glyph row
  encoding as text nodes, run rect fallback is the pseudo content box).
- `rect_flags`: bit0 `has_rect` (absent = fall back to the origin layout
  rect), bits 1..2 pseudo code (`1 = ::before`, `2 = ::after`; 0 / 3 fail
  `pseudo-code-invalid`), bit3 content non-empty (placeholder eligible), bit4
  `PSEUDO_FLAG_EXTRA_CLIP` (descriptor `clipRect`: `child_start` is the index
  in the children CSR of 4 f32-bit words `[x, y, w, h]` and `child_count`
  must be 4), bit5 decoration requested (feature 25), bit6 selection
  requested (feature 26), bit7 text gradient requested (feature 27). Bits
  8..31 must be zero (`pseudo-flags-invalid`). Without bit4, `child_start`
  and `child_count` must be 0 (`pseudo-node-has-children`).
- Pseudo ordering contract: the origin's children CSR lists all `::before`
  pseudo nodes first (sorted by descriptor order), then real children in
  document order, then `::after` pseudo nodes (sorted by descriptor order).
  With that order the kernel's stable `(z-index, order-index)` sort matches
  JS `orderPaintEntries` exactly (JS gives `::before` order
  `i - beforeCount` and `::after` `children.length + i`, with `z` from the
  pseudo style row); any other arrangement fails `pseudo-child-order-invalid`.

Style row (stride 128): StyleRecord v2 as in `src/air-contracts/style-record-v2.mjs`
plus paint words 86..106.

Run row (stride 16): `[rect x,y,w,h, glyph_start, glyph_count,
flags (bit0 has_color, bit1 has_texture, bit2 has_rect), color r,g,b,a,
texture_ref, next_run (u32; 0xffffffff = last run of the node), decoration_ref
(1-based DECORATION descriptor id, 0 = none; M268 S2c), ellipsis_ref (1-based
ELLIPSIS descriptor id, 0 = none; M268 S2c), reserved 0]`.
Run rows of one text node are linked through `next_run` starting at the
node's `run_row`.

Glyph row (stride 20): `[rect x,y,w,h, uvs u0,v0,u1,v1, color r,g,b,a,
flags (bit0 has_color, bit1 has_texture, bit2 selected; bits 3..31 must be
zero), texture_ref, stroke_width, stroke_color r,g,b,a, 0]`.

Gradient row (stride 32): `[kind (0 linear / 1 radial), flags (bit0 repeating;
other bits must be 0), angle f32, radius f32, rx f32, ry f32, center_x f32,
center_y f32, stop_start, stop_count, descriptor_len (0..=64), reserved 0,
descriptor bytes words 12..28, reserved 0 words 28..32]`. Non-finite f32
(`NaN`/`Inf`) encodes an absent optional number: angle falls back to 180
(JS `finiteOr(..., 180)`), radius is used only when finite and > 0, and
`rx/ry/center_x/center_y` are absent. Descriptor bytes are ASCII stored
little-endian within each u32 word (byte `i` = `word[12 + i/4]` shifted by
`(i % 4) * 8`); non-ASCII bytes fail closed (`gradient-descriptor-invalid`),
length > 64 or reserved words non-zero fail closed (`gradient-row-invalid`).
Adapter contract for stops: encode an omitted/null position as a non-finite
offset word; string positions (`"50%"`) are adapter-level normalization and
outside this slice.

Gradient stop row (stride 8): `[offset f32, color r,g,b,a f32, 0,0,0]`.
Non-finite offset = omitted position (CSS even distribution applies);
non-finite color channel falls back to `[0, 0, 0, 1]`; reserved words 5..7
must be 0 (`gradient-stop-row-invalid`). Stop rows are addressed by
`stop_start`/`stop_count`; out-of-range (including u32 overflow) fails closed
(`gradient-stop-range-out-of-bounds`).

Transform row (stride 20): `[matrix a,b,c,d,tx,ty f32, pctW wx,wy f32,
pctH hx,hy f32, flags, originX_unit, originX_value f32, originY_unit,
originY_value f32, baked_x f32, baked_y f32, 0, 0, 0]`. Flags: bit 0
`ORIGIN_PRESENT` (origin words 11..14 valid), bit 1 `BAKED_SHIFT` (layout
already baked this pure-translation transform into node rects; words 15..16
are the shift). All other flag bits and reserved words 17..19 must be 0.
Non-finite pct words decode as 0. Origin axis units: 0 unset (= 50%),
1 px, 2 percent, 3 `center`, 4 axis start (x `left` / y `top`), 5 axis end
(x `right` / y `bottom`), 6 unresolved length or wrong-axis keyword (-> 0).
Adapter contract: pass the same `{ matrix, pctW: [wx, wy], pctH: [hx, hy] }`
record JS `resolveTransformPercentMatrix` consumes (value order matches
`resolveTransformPercentMatrix`: `tx += (wx*W + hx*H)/100`,
`ty += (wy*W + hy*H)/100`); normalize `transform-origin` with
`normalizeTransformOriginRecord` first and encode each axis token with the
unit table above; encode an origin-only declaration (no `transform`) as an
identity-matrix row with `ORIGIN_PRESENT`; for a layout-baked pure translation
(`layoutBoxResolvedTransform`), either pass the original matrix + percent
record or the already-resolved pure-translation matrix, and set
`BAKED_SHIFT` with the resolved `[tx, ty]` from the layout's
`resolvedTransform`.

### Output tables

- `air_render_item_count(h)`, `air_render_items_ptr(h)` — flat f32 rows, stride
  72; offsets are constants in `src/lib.rs` (`ITEM_OFF_*`) and mirrored in
  `test/air-render-plan-kernel/helpers.mjs`. Fields: kind, role (1 background,
  2 border, 3 glyph, 4 gradient, 5 shadow, 6 backdrop-blur, 7 filter, 8
  pseudo-content placeholder), nodeId, rect(4), radius(4), color(4),
  borderColor(4),
  borderWidth, clip present+rect(4), textureRef (word 67 present flag; raw
  numeric value in word 25), texOrAtlasPage,
  glyphUvs present+4, uvRect present+4, auxHandle, flags, opacity, extra(4),
  borderWidths present+4, aExtra present+4, borderStyle present+code,
  textStroke present+width+color(4), radiusY present+4; word 68 pseudo code
  (0 non-pseudo, 1 `::before`, 2 `::after`), word 69 pseudo-content
  placeholder marker (1 = placeholder BOX role 8), word 70 S2c text
  metadata bitfield (M268; see "S2c" below; 0 for non-S2c items), word 71
  reserved 0. Role codes: 1 background, 2 border, 3 glyph, 4 gradient, 5
  shadow, 6 backdrop-blur, 7 filter, 8 pseudo-content, 9 text-decoration, 10
  selection, 11 group-open, 12 group-close, 13 background-image (M335
  `abi-v5`), 14 image (`abi-v5`), 15 svg (`abi-v5`). Under `abi-v5` the
  `TEXTURE_QUAD` (kind 4) items carry their S2d per-item metadata in the
  separate image-item descriptor table (`air_render_image_item_*`), not in
  item words 70/71 (see "ABI v5").
  The item transform matrix/origin is stored in the separate item matrix table
  below (the 72-float item row itself stays unchanged from v2).
- `air_render_item_matrices_ptr(h)` — per-item transform table, f32, stride
  `air_render_item_matrix_stride_floats()` = 8: `[m0, m1, m2, m3, m4, m5,
  originX, originY]` (matrix `[a, b, c, d, tx, ty]` then resolved origin px;
  absent origin packs `[0, 0]`; GLYPH items always identity + `[0, 0]`). Row
  count equals `air_render_item_count(h)` (no separate count export; gate on
  `air_render_item_count`). The table is a direct f32 projection of the
  `aMatLoc1` / `aMatLoc2` fields `renderPlanItemToInstanceFields` produces,
  and failed builds clear it.
- `air_render_instance_count(h)`, `air_render_instances_ptr(h)` — f32, stride
  44, direct contract layout for renderer upload (`aMatLoc1` = `[m0..m3]`,
  `aMatLoc2` = `[m4, m5, originX, originY]`).
- `air_render_batch_count(h)`, `air_render_batches_ptr(h)` — u32, stride 8:
  `[first_instance, instance_count, kind (i32, -1 mixed), texture_page (i32
  >= 0), has_gradient (0/1), has_clip_path (0/1), byte_offset, byte_length]`.
  Under the default batch rules (no meta / texture table) consecutive
  instances merge only when `texOrAtlasPage` is equal, so `texture_page` is
  never `-1`; only `kind` reports `-1` for a mixed-kind run.
- Gradient table outputs: `air_render_grad_table_present(h)` (0/1),
  `air_render_grad_table_len(h)` (float count of the payload, 0 when absent),
  `air_render_grad_table_ptr(h)` (f32 pointer, gated on len — an absent table
  returns a dangling non-null pointer with len 0), `air_render_grad_table_width(h)`
  (texel width = len / 4), `air_render_grad_table_stop_count(h)`,
  `air_render_grad_table_used_texels(h)` (= stopCount * 2),
  `air_render_grad_table_version(h)` (1 for a fresh non-empty frame, 0 absent).
  JS `gradTable.height` is always 1, `texelsPerStop` 2, `floatsPerStop` 8; a
  plan without interned stops has `gradTable: null` (kernel `present = 0`).
- `air_render_plan_version(h)`, `air_render_last_status(h)`,
  `air_render_unsupported_feature(h)`, `air_render_unsupported_node(h)`,
  `air_render_protocol_error_ptr(h)` / `air_render_protocol_error_len(h)`
  (static ASCII protocol error code, e.g. `style-record-invalid`,
  `style-row-out-of-range`, `glyph-range-out-of-bounds`,
  `tree-cycle-or-duplicate-child`, `run-rect-non-finite`, `run-chain-cycle`,
  `run-row-out-of-range`, `gradient-ref-out-of-range`,
  `transform-ref-out-of-range`, `transform-row-invalid`,
  `transform-origin-invalid`, `transform-baked-shift-not-translation`,
  `table-length-not-aligned`).
- Zero-item builds leave the output `Vec`s empty, whose `as_ptr()` is a
  non-null dangling pointer (observed value 4) with count 0: callers must gate
  every read on `air_render_item_count` / `air_render_instance_count` /
  `air_render_batch_count` (and `air_render_item_count` for the item matrix
  table) and must never dereference a pointer whose count is 0.
- Output pointers are valid until the next mutating call on that session
  (including `air_render_build`) or `air_render_session_free`.

## Gaps / intentionally outside this PoC slice

These are not implemented and must fail closed or be supplied by a later
slice; they are listed so no caller mistakes the prototype for full parity:

- **Plan features**: glyph/run-level text-shadow overrides (`glyph.textShadow` /
  run-level lists are not carried by the kernel row inputs; style-level shadow
  rows target 2/3 drive the text-shadow output table), the full filter
  `filterState` descriptor (color-matrix steps / filterAlpha) and
  `plan.filters` / `plan.backdropBlurs` mirrors (only the composite items and
  the text-shadow table are output), backdrop-filter non-blur functions,
  repeating background-layer tiling / clipped cycle windows / conic / image /
  color / text layers (explicit feature codes 19..23), gradient descriptors
  outside the CSS Images 3 keyword / `px` / `%` grammar (e.g.
  `em`/`rem`/`calc`), `descriptor` strings that are not ASCII,
  percent/string stop positions (adapter-level normalization),
  background images / `TEXTURE_QUAD` / `SVG_QUAD` / object-fit — supported
  under `abi-v5` for the S2d slice below (legacy word-119 background image,
  node-bound IMG with object-fit/object-position geometry, inline SVG quad
  with subtree suppression, backgroundLayers url layers; SVG emits kind 4
  `TEXTURE_QUAD` for JS parity, `SVG_QUAD` kind 7 stays unused),
  group markers covered by M297 `abi-v4` below, 3D/perspective transforms or matrix
  decomposition (the transform row carries a 2D affine
  `[a, b, c, d, tx, ty]` only; percent `translate` coefficients resolve
  against the box, other percentage units stay adapter-normalized),
  `transform-origin` supplied without any transform side row (the kernel only
  reads origins through word 110 rows; see item 2c), clip-path shapes / clip
  table outside the `abi-v2` slice (legacy inputs carry no clip-shape rows so
  word 111 keeps its pre-slice feature 4 failure; under `abi-v2` table 3
  clipShapes resolve into the clip table — see Consumption; rectangular clips
  remain per-instance `aClipRect` like JS), style-level
  `-webkit-text-stroke` (only glyph row strokes / textExtras word 117 are
  supported), animations/transitions sampling. Text decoration / selection /
  ellipsis / background-clip:text gradient fill are supported as the M268 S2c
  slice below (text metadata descriptor rows); pseudo content decoration /
  selection / background-clip:text gradient (features 25..27) and the
  placeholder text string stay fail-closed or adapter-side, and run / glyph
  level overrides of those channels remain adapter-pre-scan or fail-closed.
- **Style inputs**: percent/em/rem/etc. border widths (fail closed with
  feature 13), percentage/raw border radius (numeric px only), SideRef tables
  115, 116, 118 (features
  8, 9, 11); word 119 keeps feature 12 outside `abi-v5` and is consumed as
  the UST1 images row under `abi-v5` (under `abi-v2` words 108 gradient, 109
  shadow, 110 transform, 111 clipShapes, 112 filters, 113 backdropFilters,
  114 backgroundLayers and 117 textExtras are consumed), box extras fields
  not present in the 128-word
  v2 record (mix-blend, isolation, clip-path, filter, transform-origin tokens,
  text-decoration, etc.).
  Gradient refs: inline gradient objects are adapter-interned rows; the
  kernel's `auxHandle` is the resolver handle (`word 108 - 1`), not `-1`.
  Transform refs: transform records are adapter-interned transform rows
  (word 110 = row id + 1); `transform-origin` must be carried in that row.
  Shadow refs: shadow rows are adapter-interned UST1 shadow rows (word 109 =
  row id + 1) covering box targets 1, text target 2 and combined target 3;
  text-shadow layers surface through the text-shadow output table.
  Background layer refs: UST1 backgroundLayers rows (word 114 = row id + 1)
  support gradient layers (non-repeating and the repeating single-item
  branches); url/image/color/text layers fail closed feature 20/21 outside
  `abi-v5` (under `abi-v5` url/image kind 3 layers resolve `image_ref` ->
  images row -> resource row and emit `TEXTURE_QUAD` role 13 items, see
  "ABI v5"; feature 20 stays for the malformed `image_ref == 0` case).
  Filter refs: UST1 filters rows (word 112 = row id + 1) support blur + exact
  identity steps; backdropFilters rows (word 113 = row id + 1) derive the
  backdrop blur RSS. textExtras rows (word 117 = row id + 1) supply the
  style-level glyph stroke/fill fallback.
- **Text**: text-only runs without glyphs emit nothing; run text string is not
  carried by the item row (the adapter owns it); `textRuns` is reconstructible
  from the staged runs + GLYPH item stream (see S2a); inherited style-level
  text stroke and run-level stroke are not modelled (only per-glyph stroke row
  field); a text node's own style row with `display:none` does not prune the
  text (JS `visitTextNode` never checks display on text nodes — pruning
  happens on the element ancestor). Multi-run text nodes are carried as a
  `next_run` chain of run rows; text decoration / selection / ellipsis /
  background-clip:text gradient fill are supported through the S2c descriptor
  rows below; run text, run textStroke / textFillColor, glyph-level
  decoration / text-gradient overrides remain outside the slice (adapter
  pre-scan). Pseudo content shares the same run/glyph rows; the placeholder
  `text` string, glyph `text`, pseudo textDecoration / selectionStyle /
  textGradient fields and per-glyph/run text-shadow overrides are not carried
  in the 72-float item row (see the Pseudo elements section).
- **Mirrors/metadata**: `boxes`, `textRuns`, `backdropBlurs`, `filters` and
  `texturePages` are not separate output tables; they are reconstructed from
  the item rows, clip table, text-shadow table and staged run/glyph rows by
  the documented adapter mapping in "S2a" below (verified against the JS
  oracle by parity tests). `images`, `groups`, `backgroundLayers`,
  `backgroundClipText`, `textDecorations`, `selectionHighlights`,
  `nodeParentIds`, `nodeClipShapes` are not produced (their features fail
  closed or stay adapter-pre-scan; clip ancestry is already stamped on items
  by the kernel; under `abi-v5` the image-item descriptor table carries the
  S2d per-item metadata the adapter needs to reconstruct `plan.images` and
  `plan.backgroundLayers`). The gradient table IS produced (`air_render_grad_table_*`),
  the per-item transform matrix/origin table IS produced
  (`air_render_item_matrices_ptr`, mirroring `aMatLoc1` / `aMatLoc2`), and the
  text-shadow layer table IS produced (`air_render_text_shadow_count` / `_ptr`,
  mirroring glyph `item.textShadow`); `plan.gradTable` metadata beyond
  data/width/stopCount/usedTexels/version (e.g. builder reuse across frames)
  is not modelled.
- **Instance/batch prep**: no clip table outside `abi-v2` (legacy rows carry
  `clipRect` only; under `abi-v2` the clip table is produced from word 111
  clipShapes — see Consumption), no draw-plan filtering
  (`createDrawRenderPlan` markers; shadow and backgroundLayers gradient items
  are ordinary drawable items in the identity draw map), no per-side instance
  expansion, no
  renderer-side canonicalization/repack, no `meta` program/texture/scissor
  resolution (batch keys are the default-options subset), no incremental dirty
  ranges / persistent double-buffer diff (every `build` is a full rebuild;
  `plan_version` is the only change counter; the gradient table restarts at
  stopBase 0 on every build).
- **Host boundary**: style resolution, layout, text shaping/rasterization,
  resource mapping, WebGL2 state and composite passes stay in JS/host. The
  adapter that fills the input rows (from StyleRecord v2 + layout rows +
  glyph quads + gradient/transform side rows) is not part of this slice; tests
  construct rows directly. The adapter contract: set run flag bit 2
  (`has_rect`) only for
  a finite run rect (an absent/unparsable JS `run.rect` clears the bit so the
  kernel uses the glyph-bounds fallback), write `[0,0,1,1]` glyph UVs for
  glyphs without UVs (the kernel reads glyph UVs literally and only falls back
  on non-finite values), link a node's runs through run word 12
  (`0xffffffff` on the last run), map a 0-based resolver gradient handle
  `g` to style word 108 = `g + 1` with gradient row `g` staged through
  `air_render_set_gradients` (0 or `0xffffffff` = no gradient), and map a
  0-based transform handle `t` to style word 110 = `t + 1` with transform row
  `t` staged through `air_render_set_transforms` (0 or `0xffffffff` = no
  transform).
- **Performance / cold start / bundle accounting**: not measured here
  【未证实待验】; no engineering size budget is claimed for this prototype
  (the wasm artifact size/sha is provenance only).

## Embedding in a shared core cdylib (`rlib` / `core_embed`)

`Cargo.toml` declares `crate-type = ["cdylib", "rlib"]`. The standalone crate
wasm is a local dev build target only (the crate `dist/` directory is retired
and not committed); the unified runtime loads only
`crates/audit-core/dist/audit_core.wasm` (ABI 5, 321 functions + 1 memory =
322 exports, caps 0x7ffffffe). `crates/audit-core` (or another embedding
cdylib) depends on this crate as a path/rlib dependency and calls
`audit_render_plan_kernel::core_embed::init()` at least once:

- Referencing the crate pulls the 43 `#[no_mangle] pub extern "C"`
  `air_render_*` functions from `src/wasm_abi.rs` into the embedding cdylib.
  An unreferenced Cargo dependency is not linked and exports none of them;
  `core_embed::init()` also observes `core_embed::export_symbols()` (name and
  function address for all 43 exports) so the table stays live under LTO /
  wasm section GC.
- The embedded module keeps the same 46 exports / 0 imports contract: 43
  `air_render_*` functions plus the single linker-emitted `memory`,
  `__data_end` and `__heap_base`. The rlib defines no memory, no
  `#[export_name]`, no `static mut`, and `core_embed` adds no `#[no_mangle]`
  symbols of its own; session state lives in the const-initialized
  `thread_local` `RefCell` session table in `wasm_abi.rs` and input staging
  lives in the shared `audit-arena` thread-local singleton Render slot.
  Linking multiple kernels into one cdylib therefore yields one shared memory,
  one shared arena per thread and disjoint export namespaces (`air_render_*` /
  `air_layout_*` / `air_style_*` / `fs_*`).
- `core_embed` API: `NAMESPACE_PREFIX = "air_render_"`, `ABI_VERSION = 3`,
  `EXPORT_FUNCTION_COUNT` / `WASM_EXPORT_COUNT` = 43/46 (feature off), 52/55
  (`abi-v2` only), 55/58 (`abi-v3`, M243 adds the 3 handoff segment consumer
  exports), 68/71 (`abi-v4`, M297 adds the 13 S2e exports), 73/76 (`abi-v5`,
  M335 adds the 5 S2d resource / image-item exports),
  `WASM_IMPORT_COUNT = 0`, `NON_FUNCTION_EXPORT_NAMES`, sorted
  `EXPORT_FUNCTION_NAMES`, `export_symbols() -> [ExportSymbol; EXPORT_FUNCTION_COUNT]`,
  and `init() -> u32` (idempotent, allocation-free, returns `STATUS_OK`, does
  not clear live sessions on the calling thread). `core_embed` is not itself a
  wasm export.
- `tests/core_embed.rs` covers the embed API, validates `init()` against live
  ABI sessions/staging, checks no extra `#[no_mangle]` / `#[export_name]`
  exists in `src/`, and parses the built wasm to assert 0 imports /
  46 exports (43 functions matching `V1_EXPORT_FUNCTION_NAMES` + `memory` +
  `__data_end` / `__heap_base`); the historical standalone artifact stays the
  feature-off v1 build under all feature profiles, while the active
  `EXPORT_FUNCTION_NAMES` / `export_symbols()` table follows the enabled
  feature (52/55 under `abi-v2`, 55/58 under `abi-v3`, 68/71 under `abi-v4`,
  73/76 under `abi-v5`).

## Build / test

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --release --target wasm32-unknown-unknown --offline --locked \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
node --test test/air-render-plan-kernel/*.test.mjs
```

M231 (Phase 4b next families, 2026-12-30) rebuilt the historical feature-off
`dist/audit_render_plan_kernel.wasm` from the current tree: 124,727 B, sha256
`039e165a78d31c068bac018e9f45a008d60b89e7b01544aa98c1102b2500cb53`, 0 imports,
46 exports (43 functions + `memory` / `__data_end` / `__heap_base`); identical
across two fresh `CARGO_TARGET_DIR` offline `--locked` release rebuilds (the
pre-M231 historical artifact was 124,754 B, sha256
`a40fdd62fb5624661356ab73309a6daae3cfff2ad4e3a0be7ca2f041936dd8d7`; behavior
is unchanged, the byte difference is codegen from the shared source changes
that compile away under the feature-off configuration; size/sha are provenance
only — no exact pin is asserted by tests). The M231 feature-on parity artifact
(not committed; built for `test/air-render-plan-kernel/abi-v2*.test.mjs`) is
277,775 B, sha256
`152673aa30f03c9fb6894c81f3f727d2730c81835d456bd6713da6ce87a2e3ce`, 0 imports,
55 exports (52 functions: v1 43 + Phase 4 7 + text-shadow output 2), also
byte-identical across two fresh `CARGO_TARGET_DIR` offline `--locked` release
rebuilds. The M210 r1 layer-gradient fix (linear
`linearGradientLineLength` / radial `radialGeometryOf` px-stop scaling) adds
the libm `sin`/`cos` code for non-axis linear angles, growing the feature-on
artifact from the M210 first-cut 244,120 B / `17c11740...`; M210 feature-on was
257,332 B / `4e3536eb0c031b09c07463bbbc5f336c31bc7967ad051df01baa24b902b0cb05`.

Deterministic fuzz / property coverage (M127): `tests/fuzz_property.rs` (fixed
SplitMix64 seeds, no external crates) drives random StyleRecord rows, gradient
and transform rows, `gradient::GradientTableBuilder` stop lists, plan builds
from raw and structured tables, instance packing / default batch grouping and
`session::RenderSession` staging/build sequences; every error path must be a
stable protocol code or an `Unsupported` feature and every success must be
internally consistent and replay byte-identically. `test/air-render-plan-kernel/fuzz.test.mjs`
adds 80 seeded randomized scenes checked for full parity against the JS
`buildRenderPlan` / `packRenderPlan` / `groupInstances` reference, 220
deterministic raw-table mutations (no trap; fail-closed clearing; deterministic
replay), u32 range-overflow tables (`child_start + child_count`,
`glyph_start + glyph_count`, `stop_start + stop_count`), ABI invalid-handle /
staging-cap / pointer-bounds edge cases, and randomized gradient builders
(64-stop cap, dedupe, power-of-two capacity).

Hardening added in M127: `node_children` and the `build_plan` precheck compute
child ranges in u64 (a `child_start + child_count` u32 sum used to wrap on
wasm32 and turn the `children-range-out-of-bounds` protocol error into an
out-of-range slice trap); the `set_*` staging copy validates that the pointer
range lies inside wasm linear memory before slicing (out-of-memory aligned
pointers return `STATUS_INVALID_ARGUMENT` instead of trapping); staging growth
originally used `Vec::try_reserve` so an allocation failure returns null
instead of aborting. M177 replaced that staging `Vec` with the shared
`audit-arena` singleton Render slot (`stage_ensure`, which reserves backing
storage with `try_reserve_exact`); the fail-closed null return and the
canonical 64 MiB arena cap are preserved.

Provenance (M127, 2026-12-29): historical `dist/audit_render_plan_kernel.wasm`
is 122,163 B, sha256
`af59047f9c4bc17e5500a19027497095d0122653c1eb88cc2f9c17977e2a2056`, 0 imports,
43 function exports + `memory` / `__data_end` / `__heap_base` (46 exports); three
fresh `CARGO_TARGET_DIR` offline `--locked` release rebuilds were byte-identical
to the historical artifact (same sha256; size/sha are provenance only — no exact
pin is asserted by tests). M97 added the `rlib` embedding API (`core_embed`)
without changing the ABI version or export names; its artifact was 121,888 B,
sha256 `f317c825c9c893bf866721c845117ba539492eb21b4dc6a2b6affe6c5e7ca129`
(same 46 exports / 0 imports). The M97 rebuild reordered function/code indices,
so its blob differs from the M70 artifact (121,888 B, sha256
`b188023afe81d512bf8b3f1bd879ac9bce8f44083158eb9508f6938f20792e1a`). Prior v2
artifact (M41): 116,355 B, sha256
`7f56c7cd614d11a6dc837d3c91a6491171bb22231a38ded0cfab949df3374ddb`, 39 function
exports.

Input staging moved onto the shared `audit-arena` singleton (M177, 2026-12-30):
`air_render_input_ensure_capacity(bytes)` calls `stage_ensure(RENDER_SLOT,
bytes)` and `air_render_input_capacity_u32()` reports the Render slot capacity
in u32 words (`capacity / 4`, 64-byte aligned so a multiple of 16 words);
`MAX_STAGE_BYTES` is the canonical `ARENA_MAX_BYTES` (64 MiB) and over-cap
requests return null with layout, capacities and cursors unchanged. Export
count stays 46 (43 functions + `memory` / `__data_end` / `__heap_base`) with 0
imports and unchanged signatures.

M206 (Phase 4 render ABI v2, 2026-12-30) adds the additive exports behind
Cargo feature `abi-v2` (default off) — see "ABI v2" below. M210 (Phase 4b,
2026-12-30) extends the `abi-v2` side-table consumption to shadows (word 109)
and backgroundLayers (word 114) without changing the export surface. The
historical feature-off `dist/audit_render_plan_kernel.wasm` was rebuilt by M210
from the current tree: 124,754 B, sha256
`a40fdd62fb5624661356ab73309a6daae3cfff2ad4e3a0be7ca2f041936dd8d7`, 0 imports,
46 exports (43 functions + `memory` / `__data_end` / `__heap_base`);
deterministic across fresh `CARGO_TARGET_DIR` offline `--locked` release
rebuilds (size/sha are provenance only — no exact pin is asserted by tests).
The pre-M210 M206 feature-off artifact was 124,747 B, sha256
`c8d210f6f178ab2f5e0efefd20d9f65367e39e214db219dffd029b8eb18e2663` (same 46
exports; byte difference is toolchain provenance, not a behavior change). The
feature-on parity artifact (not committed; built for
`test/air-render-plan-kernel/abi-v2*.test.mjs`) is 257,332 B, sha256
`4e3536eb0c031b09c07463bbbc5f336c31bc7967ad051df01baa24b902b0cb05`, 0 imports,
53 exports (50 functions); the M210 r1 layer-gradient fix (linear
`linearGradientLineLength` / radial `radialGeometryOf` px-stop scaling) adds
the libm `sin`/`cos` code for non-axis linear angles, growing the feature-on
artifact from the M210 first-cut 244,120 B / `17c11740...`.

## ABI v2 — Phase 4 render side tables, clip table, draw map (Cargo feature `abi-v2`)

All M199 §3 additive exports compile only with `--features abi-v2` (default
off). With the feature off the crate surface is the v1 43-function / 46-export
artifact described above and behavior is unchanged. With the feature on the
namespace keeps `air_render_abi_version() == 3` and adds 9 exports (7 Phase 4
exports, `CAP_RENDER_EXT` 0x800 in the core cutover, plus the 2 M231
text-shadow output exports), 52 functions / 55 exports total:

- `air_render_set_side_tables(handle, ptr, word_count) -> u32` — stages a
  complete **non-canonical** UST1 v1 stream (`word_count` = header
  `totalWords`) decoded through the shared `audit-ust1` codec. All 12 tables,
  string pool, directory offsets and the FNV-1a checksum are validated
  atomically; canonical streams (header flags bit0 set) are rejected because
  canonical row renumbering would break StyleRecord v2 ref-word alignment
  (words 108..119 = 1-based row ids in insertion order). Replaces all
  side-table slices and clears any legacy `set_gradients` / `set_transforms`
  override; failed calls leave the previous tables untouched. Returns
  `STATUS_OK`, `STATUS_PROTOCOL_ERROR` (diagnostic in `protocol_error`),
  `STATUS_INVALID_ARGUMENT` (pointer/alignment/count > 64 MiB word cap) or
  `STATUS_INVALID_HANDLE`.
- `air_render_clip_table_len(handle) -> u32` — clip table float count
  (`width * height * 4`); 0 absent.
- `air_render_clip_table_ptr(handle) -> *const f32` — clip table payload
  pointer (gate on len; valid until the next mutating call).
- `air_render_clip_table_width(handle) -> u32` — texel width =
  `clipTableWidthTexelsForMaxPoints(maxPoints)` (`1 + 2 * capacity`,
  capacity = power-of-two bucket `>= max(largest polygon point count, 64)`,
  widths 129..8193); 0 absent.
- `air_render_clip_table_height(handle) -> u32` — row count = deduped interned
  shape count; 0 absent.
- `air_render_draw_item_count(handle) -> u32` — drawable item count after
  composite-marker exclusion (mirror of `createDrawRenderPlan` `itemCount`).
- `air_render_draw_items_ptr(handle) -> *const u32` — draw index map
  `draw_i -> source item row index` (length `draw_item_count`). Composite
  markers mirroring `createDrawRenderPlan`: `kind = 8` (`BACKDROP_BLUR`) items
  and `kind = 9` (`LAYER_QUAD`) items with role `filter` (code 7) are excluded
  from the map; all other items keep their source row index. No group markers
  are emitted in the abi-v2/v3 profile, so with no filter/backdrop items the
  map is the identity. Under `abi-v4` the `kind = 9` group boundary markers
  (roles 11 / 12) are excluded as well (see "ABI v4" below).
- `air_render_text_shadow_count(handle) -> u32` — text-shadow output row count
  (M231). Each row is 8 f32 words (`TEXT_SHADOW_STRIDE_FLOATS`):
  `[itemIndex, x, y, blur, r, g, b, a]`, mirroring JS glyph
  `item.textShadow` layers (`scaledTextShadows`): layers ordered as authored,
  `alpha = clamp01(color.a * itemOpacity)`, layers with `alpha <= 0` dropped,
  `itemIndex` the glyph item row index. 0 when no glyph carries a visible
  layer; failed builds clear the table.
- `air_render_text_shadow_ptr(handle) -> *const f32` — text-shadow table
  payload pointer (gate on count; valid until the next mutating call).

### Consumption under `abi-v2`

- **Transforms (table 2, word 110)**: `matrix[6]` plus
  `translatePercentX`/`translatePercentCrossX` (width/height coefficients of
  `tx`) and `translatePercentCrossY`/`translatePercentY` (coefficients of
  `ty`) map to the same internal percent-translate resolution as the legacy
  20-word rows (`pctW = [tx, cy]`, `pctH = [cx, ty]`). `originX`/`originY`
  Length units: unset(0) -> unset, px(1) -> px, percent(2) -> percent,
  em/rem/vw/vh/autoKeyword/linear/ch(3..=9) -> unresolved (resolves to 0 px,
  mirroring `resolveOriginAxisPx` null). A non-zero `originZ` or `perspective`
  is a 3D request and fails closed as `STATUS_UNSUPPORTED_FEATURE` feature 3;
  a one-sided origin fails as `STATUS_PROTOCOL_ERROR`
  `transform-origin-invalid`; out-of-range refs are `transform-ref-out-of-range`.
- **Gradients (table 0, word 108)**: kinds linear(1)/radial(2) and repeating
  linear(4)/repeating radial(5) map to the normalized gradient
  (`legacyGradientFromV2Row` + `normalizeGradient` semantics): angle deg or
  unset (default 180), percent stop offsets -> value/100, unset and
  non-percent length stop units -> omitted position (the backgroundLayers
  word 114 path resolves px stops against the element rect instead; see
  Background layers below). Conic kinds (3/6),
  non-default radial geometry (anything other than center 50%/50%, ellipse,
  farthest-corner, unset sizes), non-deg angle units and linear(8) stop offsets
  fail closed as `STATUS_UNSUPPORTED_FEATURE` feature 1. Out-of-range refs are
  `gradient-ref-out-of-range`.
- **ClipShapes (table 3, word 111)**: polygon(1), inset(2), circle(3),
  ellipse(4) resolve against the row's stored reference box
  (`ref_box_x/y/w/h`) to absolute-px `ResolvedClipShape` mirroring
  `clipPathFromV2Row` + `resolveClipPath` + `normalizeResolvedClipShape`
  (point/inset/round percentages against box width/height, corner-overlap
  radius scaling, circle diagonal percentage base, radius keywords
  closest/farthest side/corner, zero radius / negative inset rect -> sentinel
  empty shape circle at `[-1e9, -1e9]` radius 0). Length units px(1),
  percent(2) and linear(8) are resolved; em/rem/vw/vh/autoKeyword/ch fail
  closed as feature 4; `rect`(5)/`xywh`(6) kinds (not decoded by the JS v2
  clip row decoder) fail closed as feature 4; out-of-range refs are
  `clip-shape-ref-out-of-range`; a clip ref with no staged UST1 clipShapes
  keeps the pre-slice feature 4 failure.
  Each item emitted in the clipped subtree carries the resolved shape
  (M262 S2a): the element / pseudo / text-node style row's own clip shape
  (word 111) applies to every item emitted by that visit — including pseudo
  content glyphs and the placeholder, and shared-style text-node glyphs
  (JS `visitTextNode` spreads `extrasItemFields(effectiveStyle)` onto glyph
  items); the nearest own-or-ancestor shape (`clipChainFor`) is inherited by
  every item of descendant visits (JS `emitItem` M1415 stamps it on composite
  item metadata and `packRenderPlan` applies the same tree ancestry shape to
  every descendant draw item through `nodeParentIds` / `nodeClipShapes`; the
  kernel has no separate pack pass, so the inherited shape is stamped on all
  descendant items and own shapes win over inherited ones).
  At the end of a successful build shapes are interned in item order (deduped
  by normalized geometry) into the clip table payload matching
  `ClipShapeTableBuilder.addShape`: row texel 0 = `[kind, fillRule,
  pointCount, 0]` (kind 1 polygon / 2 inset / 3 circle / 4 ellipse; fillRule
  1 evenodd else 0), polygon vertices at texel `1 + 2i` with paired texel
  zeroed, inset rect at texel 1, horizontal radii texel 2, vertical radii
  texel 3, circle `[cx, cy, r, 0]` / ellipse `[cx, cy, rx, ry]` at texel 1,
  unused columns zero. The owning items get `auxHandle = slot` (overwriting
  the gradient row handle like `packRenderPlan`) and `INSTANCE_FLAGS.CLIP_PATH`
  (bit 7 = 128), so instance `aParams.z/w` and batch `has_clip_path` follow.
  Item row `flags` / `auxHandle` are therefore post-clip-table (matching the
  packed instance `aParams[2..3]`), while the JS plan item pre-pack
  `flags` / `auxHandle` are 0 / -1 (or the gradient handle); the clip table
  plus per-item slot is the reattachment source for `item.resolvedClipPath`
  (see "S2a" below).
- **Remaining unported families fail closed with existing codes**: gridTracks
  (word 115 -> feature 8), animations (116 -> 9), tableStyles (118 -> 11),
  images (119 -> 12), with the offending node id in `unsupported_node`.
  Words 109 (shadows), 111 (clipShapes), 112 (filters), 113 (backdropFilters),
  114 (backgroundLayers), 117 (textExtras) are consumed under `abi-v2` and
  keep their pre-slice fail-closed codes (2 / 4 / 5 / 6 / 7 / 10) when no side
  tables are staged or the referenced UST1 table is empty. Text-node own style
  rows ignore words 108/112/113/114 (JS `visitTextNode` never reads them and
  emits no box/composite items for text nodes); word 111 resolves the
  effective style's clip geometry for glyph items (a shared-style text node
  stages its parent element's row, see S2a below); an own style row with word
  109 resolves the shadow row's text half, and word 117 resolves textExtras
  stroke/fill fallbacks.
- **Shadows (table 1, word 109)**: a 1-based shadow row id resolves through
  `resolve_ust1_shadow` mirroring `v2ShadowLayerSplit` + `normalizeShadowLayers`
  / `normalizeTextShadowLayers`: target 1 (`box`) uses every layer as box
  layers, target 2 (`text`) carries text layers only (source row for the
  glyph text-shadow table; an element with target 2 paints no box-shadow
  items), target 3 (`combined`) takes the first `boxLayers` entries as box
  layers and the next `textLayers` entries as text layers; an inconsistent
  combined row (`boxLayers`/`textLayers` counts, unreachable through the
  validating UST1 encoder) is a protocol error `shadow-row-invalid`. Each box
  layer decodes `offsetX`/`offsetY`/`blur` (clamped `>= 0`)/`spread`/`color`
  (clamped 0..1, fallback `[0,0,0,0.5]` on non-finite)/`inset`; text layers
  decode `x`/`y`/`blur` (clamped `>= 0`)/`color` (clamped 0..1, layers with
  alpha `<= 0` dropped; CSS text-shadow has no spread/inset). Text layers
  inherit like JS (`ctx.inheritedTextShadow`: nearest non-empty row wins; an
  own text-node style row with word 109 overrides the inherited list) and
  produce one `air_render_text_shadow_*` row per visible glyph layer scaled by
  the glyph item opacity. Glyph/run-level `textShadow` overrides are not
  carried by the kernel row inputs (see Gaps). Emission mirrors JS
  `paintBoxSurface`:
  outer shadows (flags `1` = `OUTER_SHADOW`) emit before the background/border;
  inset shadows (flags `2` = `INSET_SHADOW`) emit above the background/border
  (the legacy single-gradient path keeps its historical pre-gradient inset
  slot). Each shadow item is `kind = BOX` (1), role `5` (`ROLE_CODE_SHADOW`,
  JS `role: 'shadow'`), rect = element screen rect, radius = resolved box
  radii, color alpha `clamp01(color.a * opacity)`, transparent border / zero
  border width, `auxHandle = row id - 1`, `extra = [blur, spread, x, y]`, and
  is culled with the JS reach rect (`max(blur,0) + |spread| + hypot(x,y) + 1`)
  against the active clip. Out-of-range refs are `shadow-ref-out-of-range`.
- **Background layers (table 6, word 114)**: a 1-based backgroundLayers row id
  resolves through `resolve_ust1_background_layers` mirroring
  `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient` +
  `emitPreparedGradientLayer`. Subcase matrix:
  - gradient(2) layers with non-repeating linear / default-geometry radial
    gradients: implemented;
  - repeating linear / default radial gradient layers: implemented for the
    single-item JS branches — `inBoxOrdered` (stops in `[-eps, 1+eps]` with
    period `>= 1-eps`; stops clamped to `[0, 1]` unless exact 0..1),
    zero-period fallback (single stop / non-positive period), radial scaled
    (period < 1: cycle-relative stops `(offset - pFirst) / period` snapped at
    `1e-9` and geometry `rx/ry * period`, min `0.0001`), and the angled /
    rounded-corner single-item fallback (original stops + repeat flag) — with
    `flags = INSTANCE_FLAG_GRADIENT_REPEAT` (8). Repeating stop positions fill
    through `fillRepeatingStopPositions` (first 0 / last 1, even interior
    interpolation, forward clamp, no `[0, 1]` clamp) before branch selection.
    The multi-item tiled branch (axis-aligned unrounded linear, period < 1)
    fails closed `FEATURE_BG_LAYER_REPEATING_TILED` (22); the clipped
    cycle-window branch (period >= 1 with stops outside `[0, 1]`) fails closed
    `FEATURE_BG_LAYER_REPEATING_CLIPPED` (23);
  - conic gradients fail closed `FEATURE_BG_LAYER_CONIC` (19); image/url
    layers (kind 3, need the host resource map + texture pages) fail closed
    `FEATURE_BG_LAYER_IMAGE` (20); color(1) / text(4) layer kinds (not decoded
    by the JS v2 row decoder, no legacy extras fallback in the kernel) fail
    closed `FEATURE_BG_LAYER_COLOR` (21); non-default radial geometry,
    non-deg angles and em/rem/vw/vh/ch/autoKeyword/linear(8) stop units keep
    the generic feature 7 failure.
  Stop offsets follow `normalizeLayerGradient`: percent(2) -> value/100;
  px(1) length stops scale by `1 / linearGradientLineLength(angle, w, h)`
  (`|w*sin| + |h*cos|` at the gradient angle) for linear gradients or by
  `1 / radialGeometryOf(gradient, rect).rx` for default radial gradients,
  where `rect` is the element layout rect (so 100x100 linear 180deg with px
  10 / px 50 stops -> offsets `[0.1, 0.5]`); when the scale is unusable
  (zero-size rect) px stops become omitted positions like JS
  `hasUsableScale = false`; em/rem/vw/vh/ch, autoKeyword and linear(8) calc
  stop units need font/viewport context or decomposed lengths the slice does
  not carry and fail closed feature 7 (the legacy word 108 path keeps mapping
  non-percent length units to omitted positions like `normalizeGradient`).
  A gradient ref outside the gradients
  table is `background-layers-ref-out-of-range`. Emission mirrors JS:
  background color box first (`extra = [0,0,0,0]`, `auxHandle = -1`), then
  gradient layers bottom-to-top (last listed layer first; each item's
  `auxHandle` is `-1` for multi-layer rows and `numericHandle(style.gradRef)`
  for single-layer rows, `flags = 0` for non-repeating layers), then the
  border-only box when a border is visible, then inset shadows. Stops are
  interned into the `uGradTable` in emission order (alpha scaled by opacity).
  Out-of-range refs are `background-layers-ref-out-of-range`; `box`/`text`
  layer kinds and url/image layers are unsupported subcases (feature 7).
- **Filters (table 4, word 112)**: a 1-based filters row id resolves through
  `resolve_ust1_filter` mirroring JS `v2FilterChainFromRow` +
  `filterChainEntryToCompositeFunction` + `buildElementFilterState` /
  `buildFilterState` for the item-row-representable subset:
  - `blur(n)` (kind 1): represented; `blurPx` is the sum of the positive blur
    radii (JS `buildElementFilterState` `blurPxSum`). When the chain carries
    no paint work (all blur radii 0 / empty effective chain) JS emits no item
    and the kernel emits no item; otherwise the element emits one
    `RENDER_KIND.LAYER_QUAD` (kind 9) role `filter` (code 7) composite item
    AFTER its own paint and inset shadows (before descendants), with
    `color = [1, 1, 1, opacity]`, `borderColor` transparent, `borderWidth 0`,
    `uvRect = DEFAULT_UV`, `auxHandle = -1`, `flags = 0`,
    `extra = [blurPx, 0, 0, 0]`, resolved element matrix and no transform-origin
    token (JS emits this item without `transformOrigin`, origin slots `[0, 0]`).
  - color-matrix / opacity steps (kinds 2..9) are representable only when
    their JS `filterMatrixFor` output is the exact identity (brightness 1,
    contrast 1, grayscale 0, invert 0, opacity clamped to 1, saturate 1,
    sepia 0, hue-rotate with exact identity matrix at 0deg). Identity steps
    emit no item on their own and do not block a blur item; any non-identity
    step fails closed `FEATURE_FILTER_COMPOSITE` (18) because the step
    matrices / `filterAlpha` descriptor has no slot in the 72-float item row.
  - `url()` (kind 10) fails closed `FEATURE_FILTER_URL` (16);
    `drop-shadow()` (kind 11) fails closed `FEATURE_FILTER_DROP_SHADOW` (17).
    The first unsupported step in chain order decides the feature code.
  - A filter ref with no staged rows / empty filters table keeps feature 5;
    out-of-range refs are `filter-ref-out-of-range`.
- **Backdrop filters (table 5, word 113)**: a 1-based backdropFilters row id
  resolves through `resolve_ust1_backdrop_filter` mirroring JS
  `backdropBlurFromFilterChain`: `blurPx = sqrt(sum(v^2))` over the positive
  blur radii; when `> 0` the element emits one `RENDER_KIND.BACKDROP_BLUR`
  (kind 8) role `backdrop-blur` (code 6) item BEFORE its outer shadows /
  background / border, with the same composite-item field encoding as the
  filter item (`extra = [blurPx, 0, 0, 0]`, `color = [1,1,1,opacity]`,
  `uvRect = DEFAULT_UV`, `auxHandle = -1`, no transform-origin token).
  Step representability matches the filter rules (blur + exact-identity
  steps only; url 16, drop-shadow 17, non-identity composite 18); a zero
  blur RSS emits no item. An empty table / no side tables keeps feature 6;
  out-of-range refs are `backdrop-filter-ref-out-of-range`.
- **Group isolation fail-closed**: CSS promotes an element with own
  `opacity < 1` and a filter/backdrop-filter isolation trigger (itself or a
  descendant) to a group boundary (`group-open` / `group-close` items +
  `plan.groups`), which this slice does not emit. A positive-rect element with
  decoded own opacity `< 1` and either an emitted own filter/backdrop item or
  any descendant element whose raw style row carries a non-zero word 112/113
  fails closed with `FEATURE_GROUP_ISOLATION` (24) and the element's node id.
  The descendant scan is conservative (any non-zero word 112/113, including
  identity-only chains that JS would not treat as a trigger). Scenes with
  opacity `< 1` and no filter/backdrop trigger keep the per-item opacity
  multiplication. Parity fixtures for filter/backdrop items keep element
  opacity 1.
- **TextExtras (table 9, word 117)**: a 1-based textExtras row id resolves
  through `resolve_ust1_text_extras` mirroring `v2TextExtrasRowDecoded` for the
  glyph-representable fields: style-level text stroke (`hasTextStroke`,
  width > 0, clamped alpha > 0) and text fill color (`hasTextFillColor`,
  clamped 0..1). Elements with word 117 propagate stroke/fill to children
  through the walk context (`ctx.inheritedTextStroke` / `inheritedTextFill`),
  matching JS `childCtx`; text nodes use own textExtras over the inherited
  values. On each GLYPH item:
  - text stroke: a valid glyph-row stroke wins (`glyph.textStroke` ||
    `run.textStroke` || inherited style stroke); when the glyph row stroke is
    absent/zero the style stroke is used with `alpha = clamp01(a * opacity)`,
    dropped when `<= 0`;
  - text fill: a resolved style fill overrides glyph-row / run colors
    (`color = clamp01(fill)`, `alpha = clamp01(fill.a * opacity)`), matching
    JS `glyphFill` precedence over `glyph.color`;
  - other textExtras fields (textFillColor under `background-clip: text`,
    `fontVariantNumeric`, `fontStyle`, `whiteSpace`, `wordBreak`,
    `overflowWrap`, flex-basis, `fontFamilyId`, `fontChainId`) have no slot in
    the 72-float item row and are consumed without emission effect.
  A word 117 ref with no staged rows / empty table keeps feature 10;
  out-of-range refs are `text-extras-ref-out-of-range`.
- **Legacy compatibility**: `air_render_set_gradients` / `set_transforms`
  remain supported; each replaces its own slice when called after
  `set_side_tables` (a zero-row call overrides that slice to empty), while
  `set_side_tables` replaces all slices and clears both overrides.
- **Fail-closed outputs**: a failed build clears the clip table (len/width/
  height 0) and the draw map.

Protocol error codes added under `abi-v2`: `ust1-empty-stream`,
`ust1-unaligned-length`, `ust1-truncated-header`, `ust1-truncated-table-directory`,
`ust1-truncated`, `ust1-bad-magic`, `ust1-unsupported-version`,
`ust1-unsupported-schema-rev`, `ust1-unsupported-style-schema-rev`,
`ust1-unknown-flags`, `ust1-string-pool-flag-mismatch`,
`ust1-reserved-word-nonzero`, `ust1-word-count-overflow`,
`ust1-total-words-mismatch`, `ust1-bad-table-count`,
`ust1-bad-table-dir-offset`, `ust1-bad-table-dir-words`, `ust1-bad-table-kind`,
`ust1-unsupported-table-version`, `ust1-unknown-field-mask`,
`ust1-non-canonical-field-mask`, `ust1-row-count-limit`,
`ust1-row-count-overflow`, `ust1-rows-offset-mismatch`,
`ust1-string-pool-offset-mismatch`, `ust1-string-pool-size-mismatch`,
`ust1-string-count-mismatch`, `ust1-string-offsets-not-monotonic`,
`ust1-string-offset-out-of-bounds`, `ust1-string-pool-padding-nonzero`,
`ust1-invalid-utf8`, `ust1-duplicate-string`, `ust1-strings-not-sorted`,
`ust1-non-finite-f32`, `ust1-non-canonical-negative-zero`,
`ust1-invalid-bool`, `ust1-invalid-enum`, `ust1-invalid-ref`,
`ust1-limit-exceeded`, `ust1-invalid-value`, `ust1-duplicate-row`,
`ust1-rows-not-sorted`, `ust1-checksum-mismatch`, `ust1-trailing-words`,
`ust1-canonical-stream`, `transform-origin-invalid`,
`transform-ref-out-of-range`, `gradient-ref-out-of-range`,
`clip-shape-ref-out-of-range`, `clip-shape-invalid`,
`shadow-ref-out-of-range`, `shadow-row-invalid`,
`background-layers-ref-out-of-range`, `filter-ref-out-of-range`,
`backdrop-filter-ref-out-of-range`, `text-extras-ref-out-of-range`.

Build / verify commands:

```
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v2/
node --test test/air-render-plan-kernel/abi-v2.test.mjs test/air-render-plan-kernel/abi-v2-shadows-bg.test.mjs test/air-render-plan-kernel/abi-v2-filters-text-shadow.test.mjs
```

M210 (Phase 4b, 2026-12-30) coverage: `tests/abi_v2.rs` adds
`shadow_ust1_rows_expand_outer_and_inset_items`,
`legacy_gradient_keeps_inset_shadow_before_gradient_item`,
`shadow_rows_negative_matrix_fail_closed`,
`background_layers_ust1_rows_expand_layers_and_match_order`,
`background_layers_single_layer_uses_gradient_ref_aux_handle`,
`background_layers_px_length_stops_use_layer_gradient_semantics` (r1: px
stops resolve `[0.1, 0.5]` for 100x100 linear 180deg, radial rx scaling,
zero-size fallback to omitted positions, full-build gradient table check,
legacy word 108 keeps `[0, 1]`),
`background_layers_negative_matrix_fail_closed` (includes em and linear(8)
stop-unit fail-closed cases),
`text_node_own_style_rows_ignore_bg_layers_and_validate_shadow_rows` and
`filters_and_backdrop_filters_stay_fail_closed_with_rows_staged`;
`test/air-render-plan-kernel/abi-v2-shadows-bg.test.mjs` adds 13 tests
(8 JS-oracle parity scenes for shadow layers / legacy-gradient inset slot /
shared-style text child / multi-layer backgroundLayers / single-layer
backgroundLayers aux handle / px-length stop offsets linear + radial /
dashed-border layers / instance packing + 5 negative-matrix and text-node
tests). Run results at commit time: Rust feature-off 7 + 12 + 21 passed
(abi_v2 target only compiles with the feature), Rust feature-on 24 + 7 + 12 +
21 passed, `node --test test/air-render-plan-kernel/*.test.mjs` 60 passed / 0
failed (13 new + 47 existing, including the abi-v2 UST1/clip-table parity
suite).

M231 (Phase 4b next families, 2026-12-30) coverage: `tests/abi_v2.rs` adds
`filters_and_backdrop_filters_blur_rows_emit_composite_items`,
`filters_unsupported_functions_fail_closed_with_distinct_codes`,
`text_shadow_targets_drive_glyph_text_shadow_table`,
`text_extras_stroke_and_fill_apply_to_glyph_items`,
`background_layers_repeating_single_item_branches` and
`opacity_isolates_filter_composites_and_draw_map_skips_markers` (plus updated
shadow/filter/backgroundLayers negative-matrix expectations for the new
explicit codes 16..24); `test/air-render-plan-kernel/abi-v2-filters-text-shadow.test.mjs`
adds 8 JS-oracle tests (blur filter item parity vs `buildRenderPlan`/item
rows/instances/batches/draw map, identity filter steps, backdrop-filter RSS
item order, text-shadow targets 2/3 vs glyph `item.textShadow`, textExtras
stroke/fill inheritance and glyph-stroke precedence, repeating backgroundLayers
single-item branches, textExtras negative matrix, opacity<1 filter isolation
code 24); `abi-v2.test.mjs` and `tests/core_embed.rs` export counts move from
50/53 to 52/55 with `air_render_text_shadow_count` /
`air_render_text_shadow_ptr`. Run results at commit time: Rust feature-off
7 (core_embed) + 12 (fuzz) + 21 (plan_slice) passed; Rust feature-on 29
(abi_v2) + 7 + 12 + 21 passed; `node --test test/air-render-plan-kernel/*.test.mjs`
68 passed / 0 failed (8 new + 60 existing). Core rebuild
(`crates/audit-core` feature-on build; the historical `dist-v2` directory is
retired and deleted) follows after merge, out of this
mission's scope.

## ABI v3 — handoff segment consumers (Cargo feature `abi-v3`, M243)

M243 (2026-12-30) adds Cargo feature `abi-v3 = ["abi-v2"]` (default off). The
feature-off v1 surface (43 functions / 46 exports) and the `abi-v2`-only
surface (52 functions / 55 exports) are unchanged; `air_render_abi_version()`
stays 3 (handoff availability is a capability bit in the core ABI v3 profile,
`CAP_ARENA_HANDOFF` 0x1000). With `abi-v3` on the namespace adds 3 handoff
segment consumers (55 functions / 58 exports) that resolve live
`audit-arena` handoff segments and copy the borrowed words once into the
session without a JS round-trip or staging `Vec`:

- `air_render_set_styles_from_segment(handle, segment_id) -> u32` — resolves a
  live segment of kind `STYLE_ROWS` (1): length % 512 == 0, rows = length / 512
  <= 131072 (64 MiB / 512 B, M218 I1), required align 4. The borrowed `&[u32]`
  words are copied once into the session styles through the new
  `RenderSession::set_styles_from_slice` (no intermediate staging `Vec`); a
  zero-length segment clears the style rows.
- `air_render_set_side_tables_from_segment(handle, segment_id) -> u32` —
  resolves kind `STYLE_UST1` (2): length % 4 == 0, words <=
  `MAX_SIDE_TABLE_WORDS` (16 MiB words / 64 MiB), align 4, and feeds the
  borrowed words to the existing `abi-v2` `RenderSession::set_side_tables`
  consumer (non-canonical UST1 v1 stream; canonical, empty and malformed
  streams keep the existing `ust1-*` protocol diagnostics and atomically leave
  the previous side tables intact).
- `air_render_set_tree_from_segments(handle, nodes_segment_id, children_segment_id) -> u32`
  — resolves kind `LAYOUT_TREE_LINKS` (11) node rows (48 B = 12 u32 per node,
  length % 48 == 0, rows <= `MAX_NODES` = 1_000_000, align 4) and kind
  `LAYOUT_CHILDREN` (12) CSR words (length % 4 == 0, words <= `MAX_CHILDREN`
  = 4_000_000, align 4), and copies both once into the session tree
  (`RenderSession::set_tree`). Either segment failing leaves the previous
  nodes/children untouched.

Segment validation order: session handle first (null/invalid handle returns
`STATUS_INVALID_HANDLE` 1 without resolving the segment), then
`handoff::desc(id)` (live id / staleness), descriptor kind, byte length
aligned to the row/word stride, unit count <= kind cap, and
`handoff::resolve(id, kind, len, 4)` (descriptor align >= 4 and pointer
alignment). Every handoff failure returns `STATUS_PROTOCOL_ERROR` (2) and sets
the session `protocol_error` to a stable `handoff-*` string:

| `SegmentError` / check | code | `protocol_error` |
| --- | --- | --- |
| `InvalidId` (id 0, unknown, released) | 1 | `handoff-invalid-id` |
| `KindMismatch` | 2 | `handoff-kind` |
| `LenMismatch` / length not a multiple of the row stride | 3 | `handoff-len` |
| `Misaligned` (descriptor align < 4 or pointer unaligned) | 4 | `handoff-misaligned` |
| `StaleGeneration` / `StaleEpoch` | 5 / 6 | `handoff-stale` |
| `TableFullOrOom` / unit count above the kind cap | 7 | `handoff-capacity` |
| `InvalidOwner` | 8 | `handoff-owner` |
| `InvalidArgument` | 9 | `handoff-argument` |
| `Unsupported` | 10 | `handoff-unsupported` |

Failure semantics: a handoff failure sets only `protocol_error`; staged
inputs (tree / styles / side tables), `last_status` and every output table
stay untouched (no output clearing — the next successful `build` sees the
unchanged inputs). A successful segment setter clears `protocol_error`. The
borrowed segment slice is valid only for the duration of the call (producer
invalidation contract in `crates/audit-arena/src/handoff.rs`); zero-length
segments never dereference the pointer. The handoff registry and render
session table are both thread-local, so producer and consumer must run on the
same thread.

The standalone render kernel exports no producer/publish API (the 7
`air_arena_segment_*` exports live in the core ABI v3 profile): positive
segment paths are covered by Rust tests that publish synthetic segments
through `audit_arena::handoff::publish` on the test thread; the JS suite
covers the export surface, invalid-id/handle negatives and rev1.

### StyleRecord v2 schema rev 1 / rev 2 / rev 3 under `abi-v3`

`abi-v3` builds accept StyleRecord v2 rows with schema rev 1 (word 0 = 1, the
M112 extension payload in words 120..125) in both `decode_style` and
`decode_z_index`. Rev 0 rows keep the legacy rule (words 120..127 all zero);
rev 1 rows require reserved words 126/127 to be zero. Schema rev 4+ fails
closed as `STATUS_PROTOCOL_ERROR` `style-record-invalid`. The rev1 payload
words are not consumed by this slice (no silent reinterpretation; layout
fields such as `displayOverride` do not change render output), and
`abi-v2`-only / feature-off builds keep rejecting any non-zero schema rev
byte-identically.

M369 (W3.5 S4b) adds schema rev 2 under `abi-v3`: word 0 = 2 keeps the exact
rev1 payload in words 120..125 and uses reserved words 126/127 for the
extras-only slots (`crates/audit-style-kernel/src/rev1.rs`,
`src/air-contracts/style-record-v2.mjs`):

- word 126 `extrasFlags` (packed, bits 20..31 reserved zero):
  - bits 0..4 `mixBlendMode` code (0 normal/unset, 1 multiply .. 15
    luminosity, 16 plus-lighter; mirrors `BLEND_CODE_*`);
  - bits 5..6 `isolation` code (0 auto/unset, 1 isolate);
  - bits 7..8 `textDecoration` line bits (bit 7 underline, bit 8
    line-through);
  - bit 9 `selectionStyle` present (`::selection` style row);
  - bit 10 `textGradient` present (must equal word 127 != 0);
  - bits 11..14 `radiusPercent` per-corner mask (TL/TR/BR/BL);
  - bits 15..18 `outlineStyle` code (0 none/unset, 1 auto, 2 dotted,
    3 dashed, 4 solid, 5 double, 6 groove, 7 ridge, 8 inset, 9 outset);
  - bit 19 `outlineWidthPresent`.
- word 127 `textGradientRef`: 1-based gradients side-table row id of an
  explicit `text-gradient` declaration (0 = none).

M441 (M447 consumption) adds schema rev 3 under `abi-v3`: word 0 = 3 keeps
the exact rev2 payload in words 120..127 and assigns word 126 bit 20
(`EXTRAS_BACKGROUND_CLIP_TEXT_BIT`) to the node's own effective
`background-clip: text` single-keyword flag; bits 21..31 stay reserved zero
(rev3 known mask `0x1fffff`). Rev2 records keep their own mask `0xfffff` and
still reject bit 20. `decode_style` surfaces `background_clip_text` on
`DecodedStyle` (false for rev0/rev1/rev2) without changing plan output;
`decode_z_index` mirrors the same rev 0..3 gate. Rev4+ fails closed as
`STATUS_PROTOCOL_ERROR` `style-record-invalid`.

Provenance (M369, 2026-12-30): historical feature-off
`dist/audit_render_plan_kernel.wasm` rebuilt from this tree: 165,900 B, sha256
`55eb42490083ecb4998b962d5101765d066b405d86787d8ec494b8f8013703f6`,
0 imports, 43 functions / 46 exports (size/sha are provenance only).
Provenance (M447, 2026-12-31): historical feature-off
`dist/audit_render_plan_kernel.wasm` rebuilt from this tree with rev3
acceptance: 165,908 B, sha256
`8d1b4e4f0caeb751f4e91f195dccd8268a2a5f006184048038e87bb4c236b597`,
0 imports, 43 functions / 46 exports (clean-target-dir rebuild byte-identical;
size/sha are provenance only).

Rev 2 rows fail closed as `STATUS_PROTOCOL_ERROR` on reserved bits 20..31,
`mixBlendMode` > 16, `isolation` > 1, `outlineStyle` > 9, or a textGradient
presence/ref mismatch. `decode_style` surfaces the decoded slots on
`DecodedStyle` (`mix_blend_mode`, `isolation`, `text_decoration_bits`,
`selection_style`, `text_gradient_ref`, `radius_percent`, `outline_style`,
`outline_width_present`, `background_clip_text`; zero/false for rev0/rev1)
without changing plan output for rev0/rev1 rows. Rev 0/rev 1 acceptance and
byte-identical plan output are unchanged. Out-of-scope test files that still
assert "schema rev 3 rejected" (`tests/handoff.rs`, `tests/plan_slice.rs`,
`tests/fuzz_property.rs` under `--features abi-v3`/`abi-v5`) are the known
migration follow-up; M447 updated those three suites to accept rev3 and
reject rev4.

### Export surface / embedding under `abi-v3`

`core_embed::EXPORT_FUNCTION_COUNT` = 55, `WASM_EXPORT_COUNT` = 58,
`EXPORT_FUNCTION_NAMES` and `export_symbols()` include the 3 new names sorted
(`air_render_set_side_tables_from_segment`,
`air_render_set_styles_from_segment`,
`air_render_set_tree_from_segments`); cfg splits are 43/46 (default), 52/55
(`abi-v2` only), 55/58 (`abi-v3`). The historical standalone
`dist/audit_render_plan_kernel.wasm` remains the feature-off artifact (43
functions / 46 exports, 0 imports).

### Build / test (M243)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v3 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v3 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v3/
node --test test/air-render-plan-kernel/*.test.mjs
```

M243 coverage: `tests/handoff.rs` (cfg `abi-v3`) adds 7 tests — styles segment
parity vs staged `set_styles` + empty segment; styles negative matrix (id 0 /
unknown / wrong kind / short length / misaligned / row cap / stale generation
/ invalidated owner / invalidated slot / released) asserting outputs and
`last_status` stay untouched; side-table segment parity vs staged
`set_side_tables` plus canonical `ust1-canonical-stream`, empty
`ust1-empty-stream`, bad magic, length, kind, cap, misaligned and stale
negatives; tree segment parity vs staged `set_tree`, empty tree, invalid
ids/kinds/lengths/caps/misaligned/stale and valid-nodes + invalid-children
atomicity; rev1 `decode_style` / `decode_z_index` rules plus session build
parity and rev2 / reserved-word negatives; `core_embed` 55/58 surface.
`test/air-render-plan-kernel/abi-v3-handoff.test.mjs` adds 2 JS tests
(feature-off dist surface; `abi-v3` wasm surface + handoff invalid-id/handle
negatives + rev1 acceptance/negatives; the second skips when
`out/abi-v3/audit_render_plan_kernel.wasm` is not built). Run results at
commit time: feature-off 7 (core_embed) + 12 (fuzz) + 21 (plan_slice) passed;
`abi-v2` 28/29 (the single failure is the pre-existing
`js_encoded_ust1_fixture_decodes_and_resolves` stale UST1 fixture pin at base
`df442b51c`, unrelated to M243 — the JS UST1 fixture pin test fails
identically at base); `abi-v3` 7 (handoff) + 7 (core_embed) + 12 (fuzz) + 21
(plan_slice) passed, `abi_v2` 28/29 with the same pre-existing failure;
`node --test test/air-render-plan-kernel/*.test.mjs` with the abi-v2 and
abi-v3 feature artifacts built: 68 passed / 2 failed (both failures are the
pre-existing stale UST1 fixture pin in `abi-v2.test.mjs`, which also fails
with no Rust artifact built; 22 tests skip when the feature artifacts are
absent).

Provenance (M243, 2026-12-30): the default-feature source changed (cfg splits
in `style.rs` / `core_embed.rs`), so the historical feature-off
`dist/audit_render_plan_kernel.wasm` was rebuilt from this tree: 124,727 B,
sha256 `70f0d0544f54b6206a14d49ca44c64f27f508957f9595c17d35e82c7dc6ac35f`,
0 imports, 46 exports (43 functions + `memory` / `__data_end` /
`__heap_base`), byte-identical across two fresh `CARGO_TARGET_DIR` offline
`--locked` release rebuilds. (The pre-M243 M231 artifact was 124,727 B, sha256
`039e165a78d31c068bac018e9f45a008d60b89e7b01544aa98c1102b2500cb53`; it was
not byte-reproducible in this environment even from base source `df442b51c`,
whose same-path rebuild is 124,727 B / sha256
`b38c5d6d8b2db13712b46b2b577e92f86ab8d1bc8b41ea92890b218ec6a7c070` — wasm
bytes depend on source path/toolchain, size/sha are provenance only.) The
`abi-v3` feature-on parity artifact (not committed; built for
`test/air-render-plan-kernel/abi-v3-handoff.test.mjs`) is 283,119 B, sha256
`d213aa5079ccf4814aa6715f8f694d95595d76308c2ae9170dda62cea81324ee`,
0 imports, 58 exports (55 functions). Core rebuild (the historical
`abi-v3` / `dist-v3` directory is retired and deleted) follows after the
S5-1/S5-2/S5-5 missions, out of this
mission's scope.

## Pseudo elements (M258, default + abi-v2 + abi-v3 surface unchanged)

M258 extends the tree input with node kind 2 (`::before` / `::after`) and the
output with pseudo / placeholder item markers, mirroring JS `visitPseudo` and
`emitPseudoContent` (`test/air-render-plan-kernel/helpers.mjs`). No export is added:
the feature-off artifact stays 43 functions / 46 exports, `abi-v2` 52/55 and
`abi-v3` 55/58.

### Semantics (per pseudo node)

- **Origin binding / paint order**: the pseudo node's `parent` is its origin
  element index and the origin's children CSR lists the pseudo node (see the
  node row contract above). Because the CSR puts `::before` nodes first, real
  children next and `::after` nodes last (each bucket in descriptor order),
  the existing sibling sort (negative z ascending, z=0 document order,
  positive z ascending, ties by order index) reproduces JS
  `orderPaintEntries` exactly, including pseudo `zIndex` from the pseudo
  style row. A `display:none` origin prunes the pseudo with the rest of its
  subtree; a `display:none` pseudo style row is skipped after style decode
  (and before the pseudo subcase / SideRef checks, mirroring JS
  `visitPseudo` returning on `display:none`).
- **Box rect**: `node.rect` when `rect_flags` bit0 is set, else the origin
  node's layout rect (JS `entry.layoutBox ?? originRect`). A missing rect or
  `w <= 0` / `h <= 0` paints nothing (JS returns before paint).
- **Style / side tables**: the pseudo style row drives the same decode and
  fail-closed checks as an element row (`display`, `overflow`, border widths,
  z-index, opacity, border style, visibility, colors, radii, padding words
  27..34 px, SideRef words 108..119). Side-table refs resolve with the same
  rules as elements (legacy `set_gradients` / `set_transforms`, or the UST1
  tables under `abi-v2`; shadows, clipShapes, backgroundLayers, filters,
  backdropFilters, textExtras). Error precedence mirrors the element visit:
  decode -> `display:none` prune -> visibility-hidden early return (M346;
  mirroring JS `visitPseudo`'s early return before the pseudo subcase checks)
  -> pseudo subcase flags (25/26/27) -> `side_ref_feature` -> side row
  resolution (gradient, transform, clip shape, shadow, backgroundLayers,
  filters, backdropFilters, textExtras) -> opacity < 1 own filter/backdrop
  group-isolation check (feature 24) -> rect validity
  / zero-rect skip -> paint. Visited pseudo nodes therefore validate their
  side rows fail-closed even when their rect is missing or zero-sized, like
  elements.
- **Opacity**: `clamp01(origin accumulated opacity * pseudo style opacity)`;
  the pseudo's own paint items (box, gradient, shadows, composite items,
  content glyphs, placeholder) carry that opacity and scaled colors.
- **Transform**: word 110 resolves against the pseudo rect (percent translate
  uses the pseudo box `w`/`h`; origin axes resolve against the pseudo box).
  Mirroring JS `elementLocalTransform(originNode, style, rect, true)`, the
  layout-baked pure-translation shift (transform row flag bit 1) is ignored
  for pseudo nodes: the paint rect is never shifted by `baked_shift` (the
  matrix still applies). Box items carry the resolved origin px; placeholder
  items resolve their origin token against the content box (JS
  `renderPlanItemToInstanceFields` uses the item rect, which is the content
  box for placeholders); GLYPH items never carry an origin (JS `emitItem`
  drops `transformOrigin` for GLYPH kind), keeping `[0, 0]` origin slots.
- **Clip**: the origin's child clip (`ctx.clip_layout` -> screen px) further
  intersected with the descriptor `clipRect` carried by
  `PSEUDO_FLAG_EXTRA_CLIP` (children CSR 4 f32-bit words at `child_start`,
  `child_count` = 4). Items of the pseudo carry that `clip_rect`; box /
  shadow / glyph / placeholder culls use it.
- **Box paint**: the element `paintBoxSurface` path runs with the pseudo
  style, rect, matrix, origin, opacity and side-table extras (backdrop blur
  before, outer shadows, background color / backgroundLayers gradient layers /
  legacy gradient / border, inset shadows, filter after). Every item emitted
  for the pseudo (including clip-path interned items and shadow/gradient
  items) gets item row word 68 = pseudo code (1 before / 2 after).
- **Content runs**: when `run_row != 0xffffffff`, the linked run chain is
  walked like a text node's runs. Run rect resolution follows
  `normalizeTextRuns` with the pseudo **content box** (`contentBoxRect`:
  border box inset by border widths + padding words 27..34 px; falls back to
  the border box when the insets would invert it) as the fallback rect.
  JS `totalGlyphs` is mirrored by counting paintable glyphs (finite positive
  glyph rect, JS `normalizeGlyph`) across runs whose rect resolves valid:
  - if the count is `> 0`, each run emits GLYPH items through the element
    glyph path (run/glyph culling, run color > glyph color > effective style
    color, glyph UVs, texture ref / page, glyph-row stroke > pseudo style
    textExtras stroke via word 117, text-shadow layers from pseudo style word
    109 -> text-shadow output table). Pseudo content glyph items carry the
    **pseudo local matrix** (JS `emitPseudoContent` passes `localMatrix`)
    with `[0, 0]` origin slots, `clip_rect`, origin node id and pseudo code.
    A run chain whose glyphs are all clipped still emits nothing and no
    placeholder.
  - if the count is `0`, a non-empty content (`PSEUDO_FLAG_CONTENT`) emits
    one placeholder BOX item: `kind = 1`, `role = 8` (`pseudo-content`),
    `nodeId` = origin node id, rect = content box in screen px, radius =
    `resolveBoxRadii` against the pseudo border box (circular numeric radii;
    same radii -> `radiusY` absent), `color` = pseudo textExtras fill override
    (word 117, adapter contract: only when JS `background-clip: text` would
    apply it) else the pseudo style `color`, alpha `clamp01(a * opacity)`,
    transparent border / zero border width, pseudo matrix, origin px resolved
    against the content box (or `[0, 0]`), `auxHandle = -1`, `flags = 0`,
    word 68 = pseudo code, word 69 = 1 (`placeholder`). Empty content with no
    glyphs paints no placeholder.
  - The placeholder `text` string and glyph `text` are not carried by the
    72-float item row (no string slot); the adapter already owns the
    resolved content string.
- **Pseudo subcase fail-closed codes** (status 3, offending origin node id):
  - 25 `FEATURE_PSEUDO_DECORATION`: `rect_flags` bit 5 set (pseudo content
    has a `text-decoration` record; the decoration record has no slot in the
    128-word StyleRecord v2 row or the item row).
  - 26 `FEATURE_PSEUDO_SELECTION`: bit 6 set (`selectionStyle` / selection
    ranges not representable).
  - 27 `FEATURE_PSEUDO_TEXT_GRADIENT`: bit 7 set (`background-clip: text`
    gradient fill for pseudo content not representable; solid
    `textFillColor` without a gradient can travel through textExtras word
    117 per the adapter contract above).
  - 28 `FEATURE_PSEUDO_CONTENT_BOX_UNIT`: a padding unit word (27/29/31/33)
    on the pseudo style row is set to a non-px unit while the content box is
    needed (content non-empty or a run chain is supplied); without content /
    runs the padding unit is never inspected.
  - Side-ref words keep their existing feature codes on pseudo rows
    (gridTracks 8, animations 9, tableStyles 11, images 12, etc.); filter
    isolation with pseudo opacity < 1 keeps feature 24.
- **Adapter contract**: staging must (1) create a kind 2 node per descriptor
  with the origin element index as `parent`, origin node id as `node_id`, the
  pseudo's style row, and the descriptor layout box (bit0 clear when
  `layoutBox` is absent so the origin rect is used); (2) insert pseudo node
  indices into the origin's children CSR in descriptor order: `::before`
  bucket first, real children, `::after` bucket last; (3) set bit3 only when
  the normalized content string is non-empty (JS `normalizePseudoContent`
  result) and write the pseudo's glyph runs (provider output) into the
  shared run/glyph rows when available; (4) encode descriptor `clipRect` as
  4 f32-bit words appended to the children CSR with
  `PSEUDO_FLAG_EXTRA_CLIP`; (5) set bits 5/6/7 when the pseudo style
  declares text-decoration / selectionStyle / background-clip:text gradient
  so the kernel fails closed instead of silently dropping paint; (6) publish
  style-level pseudo text shadow through shadow row word 109 (target 2/3
  text layers) and style-level pseudo text stroke / text fill through
  textExtras word 117, with text fill only when JS `background-clip: text`
  would consume it.

### Coverage (M258)

- Rust `tests/pseudo.rs` (+`#[cfg(feature = "abi-v2")]` module; 13 default
  tests + 2 abi-v2 tests): before/after paint order and item words 68/69,
  z-index ordering of generated children, placeholder content box / radius /
  color / opacity / fallback rect / content-box inversion, origin opacity and
  display:none / zero-rect skips, content glyph runs (pseudo matrix, stroke,
  color, UV/texture, all-clipped no-placeholder, zero-glyph run placeholder,
  run rect fallback), transform baked-shift ignore + origin px, placeholder
  origin against content box, extra clip intersection and culling, feature
  codes 25..28 and SideRef fail-closed, protocol negatives (code 0/3, unknown
  flags, origin id mismatch, children words, not-in-origin-children, pseudo
  root / text origin, child order, clip count/range/non-finite, display:none
  origin prune). The abi-v2 module resolves UST1 transform + shadow (box +
  text layers) + textExtras stroke/fill on pseudo box, placeholder and glyph
  items.
- JS `test/air-render-plan-kernel/pseudo.test.mjs` (13 tests, feature-off
  historical dist): JS-oracle parity via `assertParity` for before/after box
  paint + opacity, z-index ordering, placeholder content box/radius/color,
  CSS content string literal / counter() / none / empty content forms,
  origin opacity accumulation + layout-box fallback + display:none origin /
  pseudo, content glyph runs with transform origin/stroke/pseudo matrix,
  all-glyphs-clipped vs zero-glyph run placeholder, extra descriptor clip
  intersection/cull, baked-shift ignore + placeholder origin against content
  box, legacy gradient pseudo box paint; plus negative tests for feature
  codes 25/26/27/28 with cleared outputs, protocol errors
  (`pseudo-code-invalid`, `pseudo-not-in-origin-children`,
  `pseudo-origin-node-id-mismatch`, `pseudo-child-order-invalid`) and the
  frozen 43/46 export surface.
- `test/air-render-plan-kernel/helpers.mjs`: `ITEM_OFF.PSEUDO` /
  `PLACEHOLDER`, `decodeItemRows` / `projectJsItem` pseudo markers,
  `stylePair` padding support, `SceneBuilder.addPseudo` + pseudo element
  descriptors (`pseudoElements`) + extra clip encoding.
- Run results at commit time: feature-off Rust 7 (core_embed) + 12
  (fuzz_property) + 21 (plan_slice) + 13 (pseudo) passed; `abi-v2` Rust 28/29
  (`js_encoded_ust1_fixture_decodes_and_resolves` is the pre-existing stale
  UST1 fixture pin documented in the ABI v3 section) + 7 + 12 + 21 + 15
  (pseudo incl. 2 abi-v2) passed; `abi-v3` Rust 28/29 (same pre-existing
  failure) + 7 (handoff) + 7 + 12 + 21 + 13 passed; `node --test
  test/air-render-plan-kernel/*.test.mjs` with `out/abi-v2` and `out/abi-v3`
  built: 83 tests / 81 pass / 2 fail (both the pre-existing stale UST1
  fixture pin in `abi-v2.test.mjs`), without `out/` artifacts 83 tests / 59
  pass / 1 fail (same fixture pin) / 23 skipped.

### Provenance (M258, 2026-12-30)

The default-feature source changed (pseudo node handling), so the historical
feature-off `dist/audit_render_plan_kernel.wasm` (retired, not committed) was rebuilt from this tree:
134,954 B, sha256
`ce437a02ee854bab8edb4a72272ec68ae59656c07b5ed25b5fd52c53f8f7561b`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`),
byte-identical across two fresh `CARGO_TARGET_DIR` offline `--locked` release
rebuilds (the pre-M258 M243 artifact was 124,727 B, sha256
`70f0d0544f54b6206a14d49ca44c64f27f508957f9595c17d35e82c7dc6ac35f`; size/sha
are provenance only — no exact pin is asserted by tests). Feature-on parity
artifacts (not committed): `abi-v2` 288,599 B, sha256
`6e0f9fce4f66757a31ac3d0d0e5eeffff0c422e3f6e9f3e1102bbfa160ab87c1`, 0
imports, 55 exports (52 functions); `abi-v3` 294,539 B, sha256
`8c2a9ea653f02587bd438fcb51e9f7734797a0469163b8b24eede00d5ddc67b3`, 0
imports, 58 exports (55 functions).

## S2a — mirror / item-extra reattachment contract and text-shadow halo semantics (M262)

M262 (2026-12-30) defines the S2a contract for the M259 production adapter
(`src/air-runtime/render-plan-core.mjs`): **no new exports and no new mirror
output tables**. The frozen surfaces stay 43 functions / 46 exports
(feature-off), 52/55 (`abi-v2`) and 55/58 (`abi-v3`). The JS plan mirrors and
item extras consumed by the renderer / composite passes are derived from the
existing kernel outputs by the mapping below, and the renderer's halo /
glyph-stroke expansion is reproduced from the reattached items through the JS
pack path (`expandShadowSpecs` / `writeInstanceWithTextShadow`). Kernel changes
in M262 are limited to the three clip-shape attachment fixes listed under
"Clip shape attachment" (cfg `abi-v2`, no surface change).

### Item row -> plan.items / item extras reattachment

- Decode `air_render_items_ptr` (72 f32 rows) and
  `air_render_item_matrices_ptr` (8 f32 rows: matrix `[a,b,c,d,tx,ty]` +
  resolved origin px); item `matrix` comes from the matrix table and
  `originPx` from the origin pair when non-zero (zero origin packs `[0, 0]`).
- Role codes map to JS role names: `1 background`, `2 border`, `3 glyph`,
  `4 gradient`, `5 shadow`, `6 backdrop-blur`, `7 filter`, `8 pseudo-content`.
  `kind` is the numeric `RENDER_KIND`. `pseudo` word 68 maps to
  `'::before'` / `'::after'`, placeholder word 69 to `placeholder: true`.
- **Item row `flags` / `auxHandle` are post-clip-table values**: when an item
  carries a clip shape (own or tree-inherited, see below) the kernel overwrites
  `auxHandle` with the clip table slot and sets flags bit 7 (128) — exactly
  the packed instance `aParams[2..3]` values `packRenderPlan` writes for the
  same plan. A JS plan item before packing has `flags` 0 / `auxHandle` -1 (or
  the gradient handle); the adapter either keeps the kernel post-pack values
  (renderer consumes kernel instances directly) or maps them from the packed
  instance fields. `resolvedClipPath` reattaches by decoding the clip table row
  at `round(auxHandle)` whenever bit 7 is set (same normalized shape object as
  JS `normalizeResolvedClipShape`: polygon `{type, fillRule, points:[[x,y]]}`,
  inset `{type, rect:[x,y,w,h], round:{horizontal,vertical}}`, circle
  `{type, center, radius}`, ellipse `{type, center, radiusX, radiusY}`;
  see the clip table encoding above).
- **`textShadow` reattachment**: rows of `air_render_text_shadow_ptr`
  (stride 8: `[itemIndex, x, y, blur, r, g, b, a]`) are grouped by
  `itemIndex` (f32-exact integer for < 2^24 items) in table order and attached
  as `item.textShadow = [{ x, y, blur, color: [r, g, b, a] }]`. Rows mirror JS
  `scaledTextShadows`: authored layer order, `alpha = clamp01(color.a * glyph
  item opacity)`, layers with `alpha <= 0` dropped, `blur` normalized `>= 0`
  without an upper clamp (JS `scaledTextShadows` uses the render-plan
  normalizer; the 256 px cap applies only inside the halo expansion below),
  and `r,g,b` equal the layer color channels. Pseudo content glyphs emit rows
  with the pseudo glyph's item index.
- Item fields with no kernel row slot stay adapter-owned (never invented from
  the kernel): `text`, `fontSize`, `letterSpacing`, `gradient` / `shadow`
  normalized objects (shader slots `extra` / `uvRect` / `flags` / `auxHandle`
  and the gradient table are authoritative), `filterState` / `filter`
  descriptors, `clipPath` symbolic token, `bounds` / `blur` (derive
  `bounds = rect`, `blur = extra[0]` for composite items), resource
  `resourceId` / `src`, `mixBlendMode` / `isolation` / group markers.

### Mirrors reconstructed from kernel outputs (adapter mapping)

- **`boxes`**: BOX items (`kind = 1`) with role `background` (1), `border` (2)
  or `pseudo-content` (8), in item order. Row fields: `nodeId`, `itemIndex`,
  `role` name, `rect`, `radius`, optional `radiusY` (word 62 present), `color`,
  `borderColor`, `borderWidth`, optional `pseudo`, and for placeholders
  `placeholder: true` + `text` (adapter-owned content string). Gradient (4),
  shadow (5), backdrop-blur (6) and filter (7) items are not in `boxes`
  (JS pushes only those three roles). The legacy-gradient border-only box and
  backgroundLayers color box are ordinary role 1/2 items.
- **`backdropBlurs`**: BACKDROP_BLUR items (`kind = 8`), in item order. Row:
  `nodeId`, `itemIndex`, `bounds` = `rect`, `rect`, `radius`, optional
  `radiusY`, `blur = extra[0]`, `opacity`, optional `pseudo`, optional
  `resolvedClipPath` (decoded from the clip table when bit 7 is set; JS
  M1415 copies the composite item's concrete clip shape onto the mirror).
- **`filters`**: LAYER_QUAD items (`kind = 9`) with role `filter` (7), in item
  order. Row: `nodeId`, `itemIndex`, `bounds` = `rect`, `rect`, `radius`,
  optional `radiusY`, `blur = extra[0]`, `opacity`, `filterAlpha = 1`,
  `alpha = 1`, `supported = true`, `needsOffscreenPass = blur > 0`, optional
  `pseudo`. Those four descriptor fields are exact for the supported subset
  (blur steps + exact-identity matrix/opacity steps: `buildElementFilterState`
  yields `filterAlpha = alpha = 1`, `supported = true`, and blur forces
  `needsOffscreenPass = true`; identity-only chains emit no item/mirror
  because `buildElementFilterState` returns null). `filters` rows carry no
  `resolvedClipPath` (JS mirror shape). `item.filterState` / `item.filter`
  are not reconstructed from the item row (only `blurPx = extra[0]` is
  carried); an adapter that needs `steps` can rebuild the descriptor from the
  staged UST1 filters row via JS `buildFilterState`.
- **`textRuns`**: reconstructed from the staged run/glyph rows plus the
  kernel GLYPH item stream. Emission-order contract: GLYPH items of a node are
  a subsequence of its staged run-chain / glyph-row order (run chain via
  `next_run`, glyph rows `glyph_start..glyph_start + glyph_count`), skipping
  glyphs with non-finite/non-positive rect or outside the active clip; each
  emitted item carries the node's `nodeId`, the glyph screen rect
  (`glyph rect - scroll`), and the pseudo code. The adapter walks the kernel
  GLYPH items in order against its staged glyphs per node (`nodeId`, pseudo
  code, screen rect f32 match): the first item matched to a run gives
  `instanceIndex` (= item row index); runs with no matched glyph emit no row.
  Row fields: `text` (staged string), `rect` (run screen rect),
  `glyphCount` (staged run glyph count), `source: 'air'`, `instanceIndex`;
  pseudo runs additionally carry `nodeId` and `pseudo` (text-node rows carry
  neither, matching JS `textRuns.push` shapes). Ambiguity only arises when two
  staged glyphs share the exact same screen rect across runs; the adapter's
  sequential match resolves to the earliest unmatched glyph.
- **`texturePages`**: sorted unique `texOrAtlasPage` values across items.
- **Not reconstructed (stay empty / adapter pre-scan)**: `images`,
  `backgroundLayers`, `backgroundClipText`, `groups`, `textDecorations`,
  `selectionHighlights` (their features fail closed or are adapter-pre-scan),
  `nodeParentIds` / `nodeClipShapes` (the kernel stamps clip shapes directly on
  items, see below, so pack/repack needs no ancestry pass), and `gradTable`
  beyond the exported data/width/stopCount/usedTexels/version fields.

### Clip shape attachment (kernel change under `abi-v2`)

- **Own shape**: an element, pseudo or text-node style row's word 111 resolves
  the clip shape and stamps it on every item emitted by that visit — element
  box / gradient / shadow / backdrop / filter items, pseudo box + content
  glyphs + placeholder, and text-node glyph items. JS mirrors this by
  spreading `styleExtras` (`resolvedClipPath`) into every `emitItem` call of
  the element / pseudo visit and `extrasItemFields(effectiveStyle)` into text
  node glyph items; a shared-style text node reuses the parent element's row
  (including its word 111) and therefore its clip shape.
- **Inherited shape**: the nearest own-or-ancestor clip shape (`clipChainFor`)
  is carried in the walk context and stamped on every item emitted by
  descendant visits, with an own shape on a descendant replacing the inherited
  one for that descendant's subtree. This matches JS `packRenderPlan` tree
  ancestry inheritance (`nodeParentIds` / `nodeClipShapes`: every descendant
  draw item without an own shape/slot gets the nearest clipped ancestor's
  shape slot) and JS `emitItem` M1415 (composite items copy the inherited
  shape onto item metadata). Items outside the clipped subtree stay unclipped.
  The clip table is interned in item order (deduped by normalized geometry),
  so slots and `has_clip_path` match the JS packed clip table / batches.
- Reattachment: decode `resolvedClipPath` from the clip table for every item
  with `flags & 128`; `auxHandle` is the slot. For items whose JS plan item
  metadata is own/inherited-composite (`item.resolvedClipPath` set in JS) the
  decoded shape equals that object; ordinary descendant items are
  metadata-free in JS and only carry the packed clip slot (the kernel item row
  exposes the same slot). Require non-negative unique `node_id`s on staged
  nodes when clip ancestry matters (JS ancestry maps are keyed by `nodeId`).
- Negatives unchanged: out-of-range ref is protocol `clip-shape-ref-out-of-range`;
  empty clipShapes table keeps feature 4; `clip-shape-invalid` for malformed
  resolved geometry.

### Text-shadow halo / glyph-stroke expansion semantics (renderer pack contract)

The kernel `instances` / `batches` tables mirror `packRenderPlan(plan)` one
instance per item (no shadow/stroke expansion; `air_render_instance_count ==
air_render_item_count`). The renderer's expanded instance buffer
(`WebGL2InstancedRenderer._repackLegacyPlanItems` /
`writeInstanceWithTextShadow`) is reproduced by reattaching `item.textShadow`
from the text-shadow table and running the JS pack functions
(`expandShadowSpecs` / `writeInstanceWithTextShadow` in
`src/air-render/batch.mjs`) on the item; kernel-side expansion is S2i scope.
Exact semantics pinned by the M262 parity tests:

- **Text-shadow halo** (`expandGlyphTextShadowSpecs`): GLYPH items only; layers
  drawn in reverse authored order (`i = layers.length - 1 .. 0`) beneath the
  fill, fill spec unchanged last. Per layer, `textShadowGaussianTaps(blur,
  layerAlpha)` normalizes `blur = clamp(blur, 0, 256)` (`MAX_TEXT_SHADOW_BLUR_PX`
  — the kernel table keeps authored blur, the pack clamps) and `a =
  clamp01(layerAlpha)`: `blur < 0.5` or `a <= 0` yields one sharp tap
  `{dx: 0, dy: 0, alphaFactor: a}`; otherwise 24 deterministic taps
  (`TEXT_SHADOW_SPLAT_TAPS`, three D4-symmetric polar rings of 4 / 8 / 12 taps
  at radius 0.5 / 1.1 / 2.0 x sigma, phase 45 / 0 / 15 degrees, sigma = blur / 2,
  weights `exp(-(ux^2+uy^2)/2)` normalized to sum 1), each with
  `alphaFactor = 1 - (1 - a)^w` so full-overlap source-over compositing is
  exactly `a`. `layerAlpha = layer.color[3] * haloFactor`, where `haloFactor =
  clamp01(item.color[3])` when the fill is visible (`> 0`) else `1` (plan items
  already fold item opacity into `color.a`; a hollow fill with a paintable
  stroke keeps the full layer alpha; a fill with alpha 0 and no stroke is the
  identity no-expansion path). Each tap copy is the fill item at
  `rect + (layer.x + dx, layer.y + dy)` with the same width/height and UV rect,
  `color = [layer.r, layer.g, layer.b, clamp01(alphaFactor)]`, stroke/gradient
  bits and payloads stripped (`flags & ~(64|256|8)`, `aExtra` /
  `aBorderColor` / `aRadius` / `aRadiusY` zeroed). Layers with `alpha <= 0`
  are already absent from the kernel table. Box-shadow layers are emitted by
  the kernel as explicit role-5 BOX items and are not expanded again.
- **Glyph stroke** (`expandGlyphStrokeSpecs`, used when a GLYPH item carries
  no text-shadow layers): a glyph with a paintable stroke (`textStroke.width >
  0`, alpha-scaled color alpha > 0) and visible fill (`clamp01(color.a) > 0`)
  expands to `[hollow copy, fill]` — the hollow copy keeps the stroke encoding
  with `color = [0, 0, 0, 0]` and gradient bits cleared. Hollow fill (alpha
  `<= 0`) or no stroke stays a single instance; with text-shadow layers present
  the stroke stays on the single fill instance (no split).
- **Precision contract**: the text-shadow table stores `alpha` as f32. The
  reattached layers therefore carry f32 alpha; running the expansion in f64
  over the reattached values matches the JS oracle byte-for-byte whenever
  `color.a * opacity` is exactly representable in f32 (e.g. opacity 1 or alpha
  1 — verified), and differs by at most 1 f32 ulp (observed max 3.7e-9 on
  `0.75 x 0.8`) from the unrounded JS plan otherwise. An adapter that needs
  byte identity for arbitrary opacity can recompute alpha in f64 from the
  staged shadow row and glyph item opacity; the kernel test parity compares
  f32-rounded reattached alpha and asserts the bounded drift against the
  unrounded oracle.

### Coverage (M262)

- Rust `tests/mirrors_halo.rs` (default 3 tests + `abi-v2` module 5 tests):
  box mirror fields (background/border/pseudo placeholder words 68/69) and
  textRuns emission-order contract; glyph stroke item row words 56..61 and
  instance packing (`flags |= 64`, `aExtra = [width, 1.5, 0, 0]`,
  `aBorderColor = stroke color`, hollow fill keeps stroke, zero-width /
  transparent strokes drop); feature-off word 109/111 fail-closed codes;
  `abi-v2` text-shadow table rows for combined target 3 (authored order,
  opacity-scaled alpha f32, transparent layer dropped, blur 300 unclamped) and
  pseudo content glyph indices; clip-shape attachment matrix (own element /
  shared-style text glyph / pseudo box / pseudo content glyph / pseudo
  placeholder / two-level inherited descendant / descendant with own override
  / unclipped sibling) with clip table slots, payload kinds and negative
  `clip-shape-ref-out-of-range` / feature 4; backdrop + filter composite item
  order, RSS / blur slots, mirror invariants, draw map exclusion and the
  filter/backdrop negative matrix (16/17/18, out-of-range refs, empty tables
  5/6, shadow-ref out of range).
- JS `test/air-render-plan-kernel/mirrors-halo.test.mjs` (3 feature-off tests
  + 5 `abi-v2` tests skipping without `out/abi-v2`): boxes / textRuns /
  texturePages reconstruction vs `buildRenderPlan`; glyph stroke expansion vs
  `expandShadowSpecs` byte parity; feature-off fail-closed codes; text-shadow
  targets 2/3 reattachment + halo expansion byte parity (f32-rounded alpha)
  and bounded drift vs unrounded oracle; transparent-layer drop / blur 300
  table + 256 pack clamp; clip-shape reattachment with byte-identical
  `packRenderPlan` instances and clip table prefix plus packed clip slot
  comparison for every item; backdropBlurs / filters mirror parity and draw
  map; negative matrix (clip ref out of range, empty clip table, shadow ref
  out of range, filter steps 16/17/18).
- `test/air-render-plan-kernel/helpers.mjs`: `stylePair` optional
  `clipPath` / `resolvedClipPath` JS style fields and `clipShapeRef` word 111
  encoding; `runKernelTables` now also decodes the clip table descriptor.
- Run results at commit time: feature-off Rust 7 (core_embed) + 12
  (fuzz_property) + 21 (plan_slice) + 13 (pseudo) + 3 (mirrors_halo) passed;
  `abi-v2` Rust 28/29 (`js_encoded_ust1_fixture_decodes_and_resolves` is the
  pre-existing stale UST1 fixture pin documented above) + 7 (core_embed) + 12
  (fuzz_property) + 21 (plan_slice) + 15 (pseudo incl. 2 abi-v2) + 8
  (mirrors_halo incl. 5 abi-v2) passed; `abi-v3` Rust same pre-existing
  abi_v2 28/29 + 7 (core_embed) + 12 (fuzz_property) + 7 (handoff) + 8
  (mirrors_halo) + 21 (plan_slice) + 15 (pseudo) passed; `node --test
  test/air-render-plan-kernel/*.test.mjs` with `out/abi-v2` and `out/abi-v3`
  built: 91 tests / 89 pass / 2 fail (both the pre-existing stale UST1 fixture
  pin in `abi-v2.test.mjs`) / 0 skipped.

### Provenance (M262, 2026-12-30)

The default-feature source changed (cfg-gated clip attachment paths and cfg
gating of the text-node item-start bookkeeping in `plan.rs`), so the historical
feature-off `dist/audit_render_plan_kernel.wasm` (retired, not committed) was rebuilt from this tree:
134,954 B, sha256
`32ee0409d8f6422287070bfd6dec5bbeceb0932ea379b255d61f8a0323f5ec4a`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`),
byte-identical across two fresh `CARGO_TARGET_DIR` offline `--locked` release
rebuilds (the pre-M262 M258 artifact was 134,954 B, sha256
`ce437a02ee854bab8edb4a72272ec68ae59656c07b5ed25b5fd52c53f8f7561b`; size/sha
are provenance only — no exact pin is asserted by tests). Feature-on parity
artifacts (not committed): `abi-v2` 290,209 B, sha256
`f022923d863b6003397134eb1a576dbcac0d2fa84eb4d74738f32d0154b94ac5`, 0
imports, 55 exports (52 functions); `abi-v3` 296,149 B, sha256
`7cbbce3a1f3e7e51b859c670c2d6d4277b355106257195248fda216963893b40`, 0
imports, 58 exports (55 functions). Core rebuild (the historical
`abi-v3` / `dist-v3` directory is retired and deleted) follows after the S5
missions, out of this mission's scope.


## S2c — text decoration / selection / ellipsis / text gradient (M268, default + abi-v2 + abi-v3 surface unchanged)

M268 adds the S2c text paint slice. No export is added and no row stride
changes: the feature-off artifact stays 43 functions / 46 exports, `abi-v2`
52/55 and `abi-v3` 55/58; the 44-float instance contract and item row stride
(72 f32) are unchanged. The slice works identically in the feature-off,
`abi-v2` and `abi-v3` builds (descriptor rows are plain style-table input).

### Staged input contract

The 128-word StyleRecord v2 row has no decoration / selection / ellipsis /
text-gradient slots, so S2c stages compact **text metadata descriptor rows**
appended to the styles input table (stride 128 u32 words, same table as
StyleRecords; a descriptor row is never referenced by a node `style_row`).
Row word 0 is `TEXT_META_MAGIC | kind` (`TEXT_META_MAGIC = 0x53430000`; kind
1 decoration, 2 selection, 3 ellipsis, 4 text gradient, 5 text paint).
Descriptor rows are referenced by 1-based style-row id; 0 = none:

- **Text node `rect_flags` (node row word 7)**: bit 0 stays `has_rect`, bits
  1..7 must be zero (`text-node-flags-invalid`), bits 8..31 carry the 1-based
  TEXT_PAINT descriptor id (`rect_flags >> 8`; 0 = none). A ref outside the
  styles table (or a magic/kind mismatch) fails closed as
  `text-meta-ref-out-of-range` / `text-meta-record-invalid`.
- **Run row word 13**: 1-based DECORATION descriptor id (0 = none).
- **Run row word 14**: 1-based ELLIPSIS descriptor id (0 = none).
- **Run row word 15**: reserved zero (`run-meta-reserved-nonzero`). Pseudo
  content runs (`allow_run_meta = false`) must keep run words 13..15 zero
  (`pseudo-run-meta-invalid`); pseudo decoration / selection / text gradient
  stay fail-closed with feature codes 25..27.
- **Glyph row flags word 12**: bit 2 (`GLYPH_FLAG_SELECTED = 4`) marks a
  selected glyph; flags bits 3..31 must be zero (`glyph-flags-invalid`).
- Descriptor refs must point at rows of the expected kind; malformed rows
  (unknown flags, reserved words non-zero, non-finite required floats) fail
  closed with the kind-specific protocol code
  (`text-meta-record-invalid`, `ellipsis-record-invalid`,
  `text-gradient-record-invalid`).

Descriptor row layouts (u32 words; float payloads are IEEE-754 f32 bits):

- **kind 1 DECORATION** — `[0] magic|1, [1] flags, [2] thickness f32,
  [3] offset f32, [4..7] color RGBA, [8..127] reserved 0`. Flags: bits 0..3
  lines (`1 underline, 2 overline, 4 line-through, 8 blink`; blink paints
  nothing like JS), bits 4..6 style (`0 solid, 1 double, 2 dotted, 3 dashed,
  4 wavy`; > 4 fails), bit 7 thickness present (finite; `<= 0`/absent = auto
  `max(1, 5% font size)`), bit 8 offset present (finite, may be negative),
  bit 9 color present (absent = style color, JS currentColor `originColor`).
  The geometry mirrors JS `textDecorationBars`: baseline at 0.8 * glyph line
  height, auto underline offset 0.1em, overline/line-through max(y, ...)
  clamps, dotted per-glyph bars step `thickness * 2`, segment merging across
  consecutive glyphs on the same baseline (`|dy|, |dh| <= 0.01`), dashed
  `dash = max(thickness * 2, 0.35 * size)`, double at `y` and `y + 2 *
  thickness`, wavy half-wavelength zigzag `max(size, thickness) / 2`.
  `font-size` is read from StyleRecord words 75/76 (kind 0 unset / non-finite
  -> 16 px, kind > 1 -> feature 14).
- **kind 2 SELECTION** — `[0] magic|2, [1] flags, [2..5] background RGBA,
  [6..9] foreground RGBA, [10..127] reserved 0`. Flags: bit 0 background
  present (absent -> platform default `[0.2, 0.45, 0.85, 0.45]`), bit 1
  foreground present (declared `::selection` color recolors selected glyphs
  when no solid text fill applies). A declared descriptor with both channels
  absent suppresses highlights while selected glyph items still carry the
  selected marker (JS `cloneSelectionStyle` null record behavior).
- **kind 3 ELLIPSIS** — `[0] magic|3, [1] flags, [2] rightEdge f32,
  [3] advance f32, [4] yRel f32, [5] w f32, [6] h f32, [7..10] uvs,
  [11] textureRef f32, [12..15] color RGBA, [16] strokeWidth f32,
  [17..20] strokeColor RGBA, [21..24] fill RGBA, [25] pinned prefix u32
  (0xffffffff = none), [26..127] reserved 0`. Flags: bit 0 color, bit 1
  stroke (width > 0, clamped alpha > 0), bit 2 yRel, bit 3 fill
  (textFillColor), bit 4 last-glyph-already-U+2026. `advance` must be finite
  > 0 unless bit 4 is set; `rightEdge` finite; w/h > 0, uvs finite,
  textureRef finite >= 0 (else `ellipsis-record-invalid`). Truncation mirrors
  JS `truncateRunGlyphs` (descriptor path): pen positions from glyph cell x
  deltas, overflow test `penOriginX + penRight(i+1) > rightEdge + 0.01`,
  already-present keep-run branch (`penEnd <= edge + 0.01` or missing advance
  -> run kept, `truncated = true`), nothing-fits branch (advance alone past
  the edge -> run paints nothing), prefix fit `penRight(k) + advance <=
  rightEdge + 0.01`, optional pinned prefix override (when it fits), appended
  ellipsis glyph rect `x = anchor + penRight(prefixCount)`, `y = runRect.y +
  yRel` when bit 2 else first glyph y, `w/h` from the descriptor. The
  adapter resolves the descriptor from the provider U+2026 probe or the JS
  legacy UV proxy; the kernel only implements the descriptor path. Ellipsis
  requires run flag bit 2 (`has_rect`) with a positive rect
  (`ellipsis-run-rect-missing` otherwise); an ancestor clip edge intersection
  is not representable and fails closed at the adapter (`ellipsis-clip`).
- **kind 4 TEXT GRADIENT** — `[0] magic|4, [1] flags, [2] angle f32,
  [3] radius f32, [4] rx f32, [5] ry f32, [6] centerX f32, [7] centerY f32,
  [8..11] frame x,y,w,h f32, [12] stopCount, [13] reserved 0, stops from
  word 14: 5 words each `[offset f32, r,g,b,a f32]`, tail reserved 0`.
  Flags: bit 0 repeating, bit 1 radial; non-finite optional geometry words
  encode "absent" (NaN). `stopCount > 22` (`TEXT_GRADIENT_MAX_STOPS`) fails
  closed as **feature 29** (`FEATURE_TEXT_GRADIENT_STOPS`, node id); 0 stops
  = no gradient. Stops are already resolved (the adapter applies the JS
  repeated/regular offset resolution). Per emitted glyph the kernel samples
  `gradientColorAtFramePosition` with the linear axis-aligned sin/cos formula
  or default radial geometry `radial_geometry_of(gradient, frame)` at the
  glyph layout-rect center and uses that color when no solid text fill wins.
- **kind 5 TEXT PAINT** — `[0] magic|5, [1] flags, [2] selection ref,
  [3] gradient ref, [4..127] reserved 0`. Flags: bit 0 selection descriptor
  present, bit 1 text gradient descriptor present. Referenced only from the
  text node `rect_flags >> 8`.

### Semantics / emission order

Per run, in item order: (1) selection highlight BOX items (role 10) for the
merged selected glyph segments over the surviving post-truncation glyph list
(consecutive selected glyphs on the same baseline, `|dy|,|dh| <= 0.01`, merged
into `[min x, max(x+w), y, h]`); (2) GLYPH items (role 3); (3) decoration BOX
items (role 9) computed over the painted glyph layout rects after glyphs
(JS `emitTextDecorationBars` ordering). Selection item color is the selection
background with `alpha = clamp01(a * opacity)` (skipped when alpha <= 0);
selected glyph items recolor to the selection foreground (when present and no
solid text fill) after gradient sampling. Decoration bar rects are converted
to screen px, culled against the active clip and intersected with a positive
clip rect exactly like JS; bar color is the decoration color (or style color)
with alpha scaled by opacity, skipped when alpha <= 0. Every emitted glyph
item of a truncated run carries the ellipsis marker; the appended ellipsis
quad is never selected and takes its color / fill / stroke from the
descriptor (stroke alpha scaled by opacity; a descriptor stroke with alpha
<= 0 suppresses the stroke without falling back to the inherited style
stroke).

### Item row word 70 text metadata bitfield

`ITEM_OFF_TEXT_META = 70` (f32-exact integer bitmask; word 71 stays reserved
0): bit 0 selected glyph (`TEXT_META_SELECTED`), bit 1 ellipsis glyph
(`TEXT_META_ELLIPSIS`, set on every glyph item of a truncated run), bit 2
text-gradient fill sampled (`TEXT_META_TEXT_GRADIENT`), bit 3 decoration item
(`TEXT_META_DECORATION`), bit 4 selection highlight item
(`TEXT_META_SELECTION`), bits 5..7 decoration line code (1 underline,
2 overline, 3 line-through), bits 8..10 decoration style code (0 solid,
1 double, 2 dotted, 3 dashed, 4 wavy), bits 11..31 reserved zero. Role codes
9 (`text-decoration`) and 10 (`selection`) are ordinary BOX-kind items for
instance packing / batch grouping / draw map (both stay in the draw map; no
marker exclusion). Glyph gradient fill does **not** change the packed
instance flags — matching JS `packRenderPlan` (item color carries the sampled
color, `item.flags` stays 0 for the plan item; the renderer/`batch.mjs`
repack derives `GLYPH_GRADIENT_FILL` from the reattached `item.textGradient`).
The kernel gradient table is not interned for text gradients (JS
`buildRenderPlan` interns stops only for gradient items/layers).

### Adapter mapping (`src/air-runtime/render-plan-core.mjs`)

- Staging: element/text styles inherit decoration (nearest declared record,
  `currentColor` resolved to the originating style color), `::selection`
  record (nearest declared) and the element-published `background-clip: text`
  gradient frame (`{normalized, frame}` from an explicit `textGradient`
  object) through the walk; the text node stages the TEXT_PAINT row (selection
  + gradient refs), per-run DECORATION rows (run-level `textDecoration`
  overrides supported through `normalizeTextDecoration`) and ELLIPSIS rows
  (layout `ellipsis: true` + nowrap effective `white-space`; edge = `contentX
  + contentW` or `rect.x + rect.w`; provider probe / legacy proxy / already
  present / pin prefix resolved mirroring JS) plus per-glyph selected flags
  (`selectionFlagsForRun` semantics: glyph flags, run/node ranges and scalar
  flags). Ellipsis staging mirrors JS `truncateRunGlyphs` exactly: the
  already-present keep-run flag (bit 4) is set only when the LAST glyph is
  U+2026; an interior U+2026 can still supply the appended-quad descriptor in
  the overflow path (already bit clear), and falls back to the legacy UV proxy
  when its descriptor is invalid (mirroring JS `ellipsisDescriptor`). The
  provider probe is lazy (invoked only when the last glyph is U+2026 or the
  run overflows). Text gradients mirror JS `normalizeLayerGradient`: object
  stop offsets parse percent / numeric strings via `readStopOffset` (array
  stop offsets keep `Number()` semantics), `angle: null` / absent uses
  `angleDeg`, and radial descriptors (`circle|ellipse|closest-side|... at
  <position>`) are resolved at staging through `radialGeometryOf` into the
  descriptor's radial geometry fields (`descriptor` is still kept on the
  reattached `item.textGradient`).
- Decode: item rows decode `textMeta`/`textMeta2` and role names
  `text-decoration` / `selection`; glyph items reattach `selected`,
  `ellipsis` and `textGradient` (cloned normalized gradient object),
  decoration items reattach `textDecoration: {line, style, color, thickness,
  offset}`, selection items reattach `selectionStyle: {backgroundColor,
  color}`; the `plan.textDecorations` (`{nodeId, itemIndex, line, style,
  rect, color, thickness}`, `pseudo` when applicable) and
  `plan.selectionHighlights` (`{nodeId, itemIndex, rect, color,
  backgroundColor, foregroundColor?}`) mirrors are materialized and remapped
  into the draw plan like `boxes`. Truncated `textRuns` rows are recovered
  from the kernel ellipsis markers when no glyph of the run is clipped
  (documented approximation: `glyphCount` = matched ellipsis-flagged items,
  text = prefix + U+2026).
- Adapter pre-scan fail-closed boundaries (`STAGING_UNSUPPORTED_TEXT`):
  `background-clip-text-layers` (backgroundLayers source),
  `background-clip-text-gradient-ref` (legacy gradient ref source),
  `text-gradient-direction`, `text-gradient-stop-length`, `text-gradient-stops`
  (> 22 stops), `ellipsis-clip` (ancestor overflow clip edge), `run-text-fill`,
  `run-text-stroke`, `run-text-shadow`, `run-text-gradient`,
  `glyph-text-shadow`, `glyph-text-fill`, `glyph-text-decoration`,
  `glyph-text-gradient`.

### Coverage (M268)

- Rust `tests/s2c_text.rs` (16 tests): decoration solid underline bar
  geometry / merged segments / word 70 meta, all line/style combinations
  (dashed / dotted / double / wavy / overline / line-through / blink),
  auto thickness + offset + color fallback + opacity alpha, alpha-zero skip,
  selection highlight ordering / segment merge / glyph recolor / default and
  null records, ellipsis truncation + appended glyph + selection flags,
  already-present keep-run / fallthrough, no-overflow / nothing-fits, pinned
  prefix override, linear/radial/repeating text gradient sampling, selection
  foreground over gradient, feature 29 (> 22 stops), protocol negatives
  (`text-node-flags-invalid`, `text-meta-ref-out-of-range`,
  `text-meta-record-invalid`, `run-meta-reserved-nonzero`,
  `glyph-flags-invalid`, `ellipsis-record-invalid`,
  `ellipsis-run-rect-missing`, `text-gradient-record-invalid`,
  `pseudo-run-meta-invalid`), zero meta for non-S2c items and dropped
  (invalid-rect) glyph rows with unknown flag bits still failing
  `glyph-flags-invalid` (every staged glyph row validates bits 3..31).
- JS `test/air-render-plan-kernel/s2c-text.test.mjs` (11 JS-oracle parity +
  negative tests, feature-off historical dist): decoration solid underline,
  15 line/style combinations, auto thickness/offset/color/opacity, selection
  declared/default records, ellipsis probe-descriptor truncation,
  already-present keep-run + fallthrough, legacy UV proxy descriptor, text
  gradient linear/radial/repeating, selection foreground over gradient,
  feature 29 + protocol negatives.
- Adapter tests `test/air-runtime/render-plan-core.test.mjs` (40 tests):
  staging contract (descriptor rows, refs, glyph selected flags,
  `preparePlanInput`), M268 end-to-end parity vs JS oracle through the
  standalone abi-v3 render kernel (`out/abi-v3/audit_render_plan_kernel.wasm`;
  skipped when not built) with `textDecorations` / `selectionHighlights`
  mirror + draw-plan remap assertions, updated pre-scan fail-closed matrix,
  and the r1 rework parity tests: interior U+2026 ellipsis (no-overflow
  untruncated + lazy probe, overflow descriptor with already bit clear,
  advance-less legacy UV proxy fallback), radial descriptor geometry
  (`20px at 10px 10px`, `ellipse 30px 10px at 50% 50%`), object percent-string
  stop offsets + array string-offset omission semantics, and `angle: null` /
  absent `angleDeg` precedence.
- Run results at commit time (r1 rework): Rust feature-off 7 (core_embed) +
  12 (fuzz_property) + 3 (mirrors_halo) + 21 (plan_slice) + 13 (pseudo) + 16
  (s2c_text) passed; `abi-v2` Rust 28/29 (`js_encoded_ust1_fixture_decodes_and_resolves`
  is the pre-existing stale UST1 fixture pin) + 7 + 12 + 8 + 21 + 15 + 16
  passed; `abi-v3` Rust same pre-existing abi_v2 28/29 + 7 (handoff) + 7 + 12
  + 8 + 21 + 15 + 16 passed; `node --test test/air-render-plan-kernel/*.test.mjs`
  with `out/abi-v2` + `out/abi-v3` built: 102 tests / 100 pass / 2 fail (both
  the pre-existing stale UST1 fixture pin in `abi-v2.test.mjs`) / 0 skipped;
  `node --test test/air-runtime/render-plan-core*.test.mjs` 40/40 pass (with
  `out/abi-v3` built for the standalone S2c adapter parity test).

### Rework (r1, 2026-12-30)

Review r1 P1 fixes (`src/air-runtime/render-plan-core.mjs`):
- P1-1: `resolveEllipsisDescriptorForRun` now mirrors JS `truncateRunGlyphs`
  exactly — the already-present keep-run bit (flag bit 4) is staged only when
  the LAST glyph is U+2026; an interior U+2026 only supplies the overflow-path
  appended-quad descriptor with `already: false`, validated like JS
  `ellipsisDescriptor()` (invalid geometry/advance falls back to the legacy UV
  proxy, not the probe). The provider probe is now lazy (invoked only when the
  last glyph is U+2026 or the run overflows), matching JS probe timing.
  Registry-free `glyph-flags-invalid` validation now covers every staged
  glyph row (including invalid-rect / dropped rows).
- P1-2: `buildTextGradient` mirrors JS `normalizeLayerGradient`: object stop
  offsets parse percent/numeric strings per `readStopOffset` (array stop
  offsets keep `Number()` semantics), `angle: null`/absent resolves through
  `angleDeg` (direction tokens still fail closed with
  `text-gradient-direction` only when no numeric angle resolves), radial
  `descriptor` geometry is resolved at staging via a `radialGeometryOf` mirror
  and staged as explicit rx/ry/cx/cy (the reattached `item.textGradient`
  keeps `descriptor` and raw radius/rx/ry/center fields).
- P2: `item.selectionStyle.backgroundColor` now stays `null` for a declared
  foreground-only `::selection` record (default background only when no record
  is declared); ABI.md generic node/run/glyph row layouts aligned with S2c
  words 13/14/15, rect_flags bits 8..31 and glyph flag bit 2. Remaining P2
  notes were filed as findings.

### Provenance (M268, 2026-12-30; r1 rework rebuild)

The default-feature source changed (S2c text paths + staged glyph-flags
validation), so the historical feature-off
`dist/audit_render_plan_kernel.wasm` was rebuilt from the r1 tree:
165,656 B, sha256
`1c47c53e096ee535a9f9b9ee36140e03e84c39b9a1468a67e6c255a51dfb7ef2`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`),
byte-identical across two fresh `CARGO_TARGET_DIR` offline `--locked` release
rebuilds (the r0 M268 artifact was 165,597 B, sha256
`5c22d651e7224d9e87ad20032c7db5f0d7866e8bed3eb7083cd2d0ca7005848c`; the
pre-M268 M262 artifact was 134,954 B, sha256
`32ee0409d8f6422287070bfd6dec5bbeceb0932ea379b255d61f8a0323f5ec4a`;
size/sha are provenance only — no exact pin is asserted by tests).
Feature-on parity artifacts (not committed): `abi-v2` 310,711 B, sha256
`31bb88cf96f64ad264f3a4aa95c52d8904bb1942cf12dfe228f8e3f0139deddb`, 0
imports, 55 exports (52 functions); `abi-v3` 316,620 B, sha256
`9d0ca86d2ccbd2f81feac08ede6d425531beac02088084a95be15e631b720033`, 0
imports, 58 exports (55 functions). Core rebuilds (`crates/audit-core`
v1/v2/v3) follow in the core rebuild mission, out of this mission's scope.


## ABI v4 — S2e filters / groups (Cargo feature `abi-v4`, M297)

M297 (2026-12-30) adds Cargo feature `abi-v4 = ["abi-v3"]` (default off): the
S2e slice — blend / isolation input staging, full element filter state
resolution, backdrop-filter non-blur relax, group boundary markers + opacity /
`groupOpacity` semantics + group descriptor table, and filter-state
descriptor tables. The feature-off v1 surface (43 functions / 46 exports), the
`abi-v2`-only surface (52/55) and the `abi-v3` surface (55/58) are unchanged;
`air_render_abi_version()` stays 3. With `abi-v4` on the namespace adds 13
exports, 68 functions / 71 exports total:

- `air_render_set_blend(handle, ptr, row_count) -> u32` — per-tree-node-row
  blend input staging.
- Group table: `air_render_group_count(handle)`,
  `air_render_group_ptr(handle)`, `air_render_group_stride_floats()` (12).
- Filter state tables: `air_render_filter_state_count` / `_ptr` /
  `_stride_floats` (8), `air_render_filter_step_count` / `_ptr` /
  `_stride_floats` (4), `air_render_filter_function_count` / `_ptr` /
  `_stride_floats` (12).

No item row stride change: the item row stays 72 f32; item words 70 (M268
text-meta bitfield) and 71 (reserved) are untouched. Role 9
(`text-decoration`) and role 10 (`selection`) stay M268 roles; the new group
markers use the next free role codes 11 (`group-open`) and 12 (`group-close`).
`build_plan_v4` is the Rust entry point accepting `V4Input`; under `abi-v4`
the v2 `build_plan_with_side` entry point uses the same v4 semantics with no
blend rows staged.

### Blend / isolation input (`air_render_set_blend`)

`air_render_set_blend(handle, ptr, row_count) -> u32` stages a table of
`row_count` rows, stride `BLEND_STRIDE_U32` = 2 u32 words per tree node row
index (`0..node_count-1`): `[blendCode, isolationCode]`.

- `blendCode` (`mix-blend-mode`): 0 `normal`, 1 multiply, 2 screen, 3 overlay,
  4 darken, 5 lighten, 6 color-dodge, 7 color-burn, 8 hard-light, 9 soft-light,
  10 difference, 11 exclusion, 12 hue, 13 saturation, 14 color, 15 luminosity
  (JS `LINEAR_BLEND_ID_BY_MODE` order), 16 `plus-lighter`.
- `isolationCode`: 0 `auto`, 1 `isolate`.
- `row_count` must be 0 (clear) or equal the current tree node row count
  (`nodes.len() / 12`); a mismatch fails closed with `STATUS_PROTOCOL_ERROR`
  (2) and protocol error `blend-row-count-invalid`. Codes above
  `BLEND_CODE_MAX` (16) / `ISOLATION_CODE_ISOLATE` (1) fail with
  `STATUS_PROTOCOL_ERROR` and `blend-row-invalid`. Pointer / alignment /
  memory-range violations return `STATUS_INVALID_ARGUMENT` (4); an invalid
  handle returns `STATUS_INVALID_HANDLE` (1). Failed calls leave the previous
  rows untouched; a successful call clears `protocol_error`. Absent rows (or
  row_count 0) mean `normal` / `auto` for every node. `build_plan_v4`
  re-validates the staged row count/codes at build start (a later `set_tree`
  resize fails `blend-row-count-invalid` at build). Rows are indexed by tree
  node row index; text rows are ignored, pseudo rows carry the pseudo
  blend/isolation.

### Group markers, opacity semantics and the group table

Under `abi-v4` the walk mirrors JS `visit` / `visitPseudo` M1474 group rules:

- `ownBlendGroup = blendCode != 0 || isolationCode == 1`.
- Element own isolation trigger: `ownBlendGroup || filterState != null ||
  backdropBlur > 0` (`filterState != null` = the resolved filter state emits
  a filter item: identity-only / url-only / blur(0)-only rows do NOT trigger;
  `backdropBlur > 0` = backdrop RSS over positive blur steps).
- `opacityGroup = style.opacity < 1 && (ownIsolationTrigger ||
  subtreeHasOpacityIsolationTrigger(node))`; the subtree scan walks element
  children and pseudo nodes (text nodes skipped), memoized per node, using the
  same resolved trigger predicate (and reads blend rows by node index).
- `formsGroup = ownBlendGroup || opacityGroup`; `groupEmitted = formsGroup &&
  visible && rect present && rect.w > 0 && rect.h > 0` (independent of
  `rectIntersectsClip`; M346: `visible = !style.visibility_hidden`, so a
  hidden element emits no group boundary and keeps the legacy per-item opacity
  multiply for its descendants).
- `opacity = groupEmitted ? 1 : clamp01(ctx.opacity * style.opacity)`;
  `groupOpacity = groupEmitted ? clamp01(ctx.opacity * style.opacity) :
  opacity`. When a group is emitted, all items inside paint at opacity 1 and
  the accumulated opacity applies once at the group boundary; nested groups
  fold the incoming `ctx.opacity` once (the child walk context opacity is 1
  inside an emitted outer group). Without an emitted group the legacy per-item
  multiply is kept.
- Pseudo elements use the own-trigger-only rule: `formsGroup = ownBlendGroup
  || (style.opacity < 1 && ownIsolationTrigger)`; pseudo early returns
  (`display:none`, empty/non-positive rect) happen before any marker.
- Text nodes never form groups and are skipped by the subtree scan.
- Emission: the `group-open` marker is pushed BEFORE the element's own
  backdrop / filter / paint items (even when the box is clipped away),
  followed by own items, descendants, and the `group-close` marker after the
  subtree (pseudo content included). Both markers are `kind = 9`
  (`LAYER_QUAD`), `role = 11` (open) / `12` (close), `rect` = screen rect
  (layout rect, not the M947 pre-bake paint rect), `radius` = resolved box
  radii (circular radii only; `radiusY` absent), `color = [1, 1, 1, 1]`,
  transparent border, `borderWidth = 0`, resolved local matrix, `clipRect` =
  inherited clip screen, `uvRect = [0, 0, 1, 1]` (present flag 1), `auxHandle
  = -1`, `flags = 0`, `opacity = groupOpacity`, `extra = [0, 0, 0, 0]`, item
  word 68 = pseudo code (0 / 1 / 2), words 70/71 stay 0. Own-or-inherited
  resolved clip shapes are stamped on both markers (own shape wins; inherited
  ancestor shape otherwise), so clip-table interning assigns both markers the
  same clip slot / `CLIP_PATH` flag as the subtree items.
- Group ids are plan-wide `0, 1, 2, ...` in open order (outer before inner).
- Draw map exclusion (`air_render_draw_items_ptr`): `kind = 9` items with role
  11 or 12 are excluded in addition to `kind = 8` and `kind = 9` role 7;
  source row indices are preserved.

Group output table (stride `GROUP_STRIDE_FLOATS` = 12 f32, one row per
emitted group in `plan.groups` open order):

| word | field |
| --- | --- |
| 0 | `groupId` |
| 1 | `nodeId` |
| 2 | `openItemIndex` |
| 3 | `closeItemIndex` |
| 4 | `itemStart` (`openItemIndex + 1`) |
| 5 | `itemEnd` (`closeItemIndex`) |
| 6 | `opacity` (`groupOpacity`) |
| 7 | `blendCode` |
| 8 | `isolationCode` |
| 9 | `isolated` (1) |
| 10 | `pseudoCode` (0 / 1 `::before` / 2 `::after`) |
| 11 | `flags` (reserved 0) |

The adapter reattaches `blendMode` / `mixBlendMode` (code -> keyword via the
JS `LINEAR_BLEND_ID_BY_MODE` + `plus-lighter` table), `isolation` (`auto` /
`isolate`), `isolated: true`, `bounds` / `rect` / `radius` (from the open
marker item row; `bounds == rect`) and `pseudo` to build the JS `plan.groups`
descriptors, and the marker items' `groupId` / `groupBoundary` / `itemStart` /
`itemEnd` metadata.

### Filter state resolution (filters table 4, word 112)

Under `abi-v4` `resolve_ust1_filter_state` mirrors JS
`buildElementFilterState` + `buildFilterState` over the `v2FilterChainFromRow`
chain:

- Every step kind 1..11 is accepted: 1 blur, 2 brightness, 3 contrast,
  4 grayscale, 5 invert, 6 opacity, 7 saturate, 8 sepia, 9 hue-rotate,
  10 url, 11 drop-shadow. Unknown kinds fail closed with protocol error
  `filter-row-invalid`.
- Value sanitization matches JS: colour-matrix / opacity `finiteOr(value, 0)`;
  blur function `value > 0 ? value : 0`; drop-shadow `offsetX` / `offsetY` =
  `finiteOr(..., 0)`, `blur = max(0, finiteOr(..., 0))`, `color =
  clamp01(rgba)` (non-finite drop-shadow colour fails closed
  `filter-row-invalid`); url keeps `resourceId` (1-based UST1 string-pool id;
  the kernel does not resolve the string).
- `filterChainHasPaintWork`: positive blur, drop-shadow, `opacity()` with
  value != 1, `hue-rotate()` with value != 0, or any colour-matrix function
  (even at its identity parameter). Chains without paint work (empty,
  url-only, blur(0)-only, opacity(1)-only, hue-rotate(0)-only) and chains
  whose steps are all exact identity with `alpha == 1`, `blurPx == 0` and no
  drop-shadow resolve to NO state (`Ok(None)`: no filter item, no descriptor
  rows).
- `steps` = the first `FILTER_MAX_OPS` (8) colour-matrix functions (kinds 2,
  3, 4, 5, 7, 8, 9) in chain order; more than 8 -> `truncated` (`chain>8`
  appended to `unsupported`, `supported = false`).
- `alpha` = product over every `opacity()` function in chain order of
  `clamp01(value)` (opacity never consumes a step and folds even past the
  truncation point).
- `blurPx` = sum of positive blur function values. `supported` = no
  drop-shadow, no url and not truncated. `needsOffscreenPass` = `blurPx > 0`
  or any blur / drop-shadow function in the chain (a blur(0) token counts).
- Emission predicate (`emits_item`): non-identity steps work, `alpha != 1`,
  `blurPx > 0`, or any drop-shadow function. Drop-shadow-only and
  drop-shadow + url chains still emit an item (with `supported = false`),
  mirroring JS (filter-exec allows drop-shadow-only and blocks url / truncated
  chains itself).

The filter item emitted under `abi-v4` is the existing `kind = 9`
(`LAYER_QUAD`) / role 7 item with `extra = [blurPx, 0, 0, 0]` (0 for non-blur
filters), `color = [1, 1, 1, opacity]`, `uvRect = DEFAULT_UV`, `auxHandle =
-1`, `flags = 0`, with the existing clip stamping. Its descriptor rows are
appended to the filter-state tables, item-ordered:

**Filter state table** (stride `FILTER_STATE_STRIDE_FLOATS` = 8 f32):

| word | field |
| --- | --- |
| 0 | `itemIndex` (filter item row index) |
| 1 | `stepCount` (`steps.length`, <= 8) |
| 2 | `functionCount` (all chain functions including blur / opacity / url / drop-shadow) |
| 3 | `blurPx` (f32) |
| 4 | `alpha` (f32 summary; adapter re-derives exact f64 from function rows) |
| 5 | `flags` (bitmask below) |
| 6 | reserved 0 |
| 7 | reserved 0 |

Flags (`FILTER_STATE_FLAG_*`, f32-exact integer bitmask): bit 0 `supported`,
bit 1 `truncated`, bit 2 `hasColorOps` (`stepCount > 0`), bit 3
`needsOffscreenPass`, bit 4 has drop-shadow function, bit 5 has url function,
bit 6 `hasStepsWork` (steps non-empty and not all exact identity), bit 7
`hasAlphaWork` (`alpha != 1`), bit 8 `hasBlurWork` (`blurPx > 0`).

**Filter step table** (stride `FILTER_STEP_STRIDE_FLOATS` = 4 f32, one row
per kept step): `[itemIndex, stepIndex, kind, value]` with `kind` one of 2,
3, 4, 5, 7, 8, 9.

**Filter function table** (stride `FILTER_FUNCTION_STRIDE_FLOATS` = 12 f32,
one row per chain function in authored order): `[itemIndex, functionIndex,
kind, value, offsetX, offsetY, blur, r, g, b, a, resourceId]`. `value` follows
JS `filterChainEntryToCompositeFunction` (blur positive radius or 0;
colour-matrix / opacity finite value; url / drop-shadow 0); drop-shadow
geometry / colour ride words 4..10 (0 otherwise); `resourceId` rides word 11
for url rows (0 otherwise). Index / kind fields are exact in f32;
`resourceId` is numeric f32 (exact up to 2^24; UST1 string ids in practice stay
far below).

Parity boundary (f32 tables vs f64 JS descriptor): the kernel owns the
structural decisions (step count / order, truncation, supported / unsupported
ordering, alpha-fold work, blurPx, drop-shadow geometry, paint-work predicate,
emission). The JS adapter re-derives the f64 `steps[].matrix` / `offset`,
`alpha` / `filterAlpha`, `colorMatrix` / `colorOffset` / `matrix` / `offset`
via the shared `filterMatrixFor` / `composeFilterMatrices` from the emitted
`(kind, value)` rows, reconstructs `functions[]` entries (`{name, value}` with
kind names 1 blur, 2 brightness, 3 contrast, 4 grayscale, 5 invert, 6 opacity,
7 saturate, 8 sepia, 9 hue-rotate, 10 url (`value` = string from
`resourceId`), 11 drop-shadow (`value` = `{type: 'drop-shadow', offsetX,
offsetY, blur, color: {r, g, b, a}}`)), and builds `unsupported` (first
occurrence order of `drop-shadow` / `url` in function order, then `chain>8`
when truncated) and `warnings` (`chain>8` when truncated). The default
`parseCssFilter('none')` scalar summaries (`brightness: 1, grayscale: 0,
contrast: 1, saturate: 1, sepia: 0, invert: 0, hueRotateDeg: 0, opacity: 1`)
stay defaults.

### Backdrop filter resolution (backdropFilters table 5, word 113)

Under `abi-v4` backdrop rows mirror JS `backdropBlurFromFilterChain`: only
positive blur steps contribute (`sqrt(sum(v^2))`); every non-blur step kind
(brightness / contrast / grayscale / invert / opacity / saturate / sepia /
hue-rotate, url, drop-shadow) is ignored and NEVER reports unsupported, so
`backdrop-filter: brightness(0.5)` / `url(...)` / `drop-shadow(...)` produce
no BACKDROP_BLUR item and build successfully. Unknown step kinds fail closed
with `filter-row-invalid`. Non-finite blur values sanitize to 0. The
BACKDROP_BLUR item (kind 8 role 6, `extra[0] = blurPx`) is emitted only when
the RSS is positive, before the element's own paint, otherwise unchanged.
Backdrop rows never produce filter-state / step / function descriptor rows.

### Export surface / embedding under `abi-v4`

`core_embed::EXPORT_FUNCTION_COUNT` = 68, `WASM_EXPORT_COUNT` = 71,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 13 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3` without
`abi-v4`), 68/71 (`abi-v4`). The historical standalone
`dist/audit_render_plan_kernel.wasm` (retired, not committed) remained the
feature-off artifact (43 functions / 46 exports, 0 imports) and was NOT
modified by M297; no abi-v4 wasm dist artifact was committed. Core profile
wiring (`crates/audit-core`) is a separate slice.

### Behavior notes for the v2 / v3 profiles

`abi-v2` / `abi-v3` builds keep their behavior: features 16/17/18/24 stay
fail-closed, no group markers / tables exist, and the `build_plan_with_side`
entry point keeps the v2 semantics. `tests/abi_v2.rs` gates its v2-only
fail-closed assertions with `cfg(not(feature = "abi-v4"))`;
`tests/mirrors_halo.rs` gates the v2 matrix cases likewise; `tests/handoff.rs`
gates the 55/58 surface test to `cfg(not(feature = "abi-v4"))`. Under
`--features abi-v4` session builds use the full S2e semantics (full filter
state, backdrop non-blur relax, group markers / table).

### Build / test (M297)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v4 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v4 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v4/
node --test test/air-render-plan-kernel/*.test.mjs
```

M297 coverage: Rust `tests/abi_v4.rs` (12 tests): export strides + blend
staging validation (mismatch / invalid codes / null pointer / invalid handle /
row-count at build / clear / max codes / nested group ordering / draw map),
full filter state tables (colour steps, alpha fold, blur, truncation,
identity and paint-work rules, url / drop-shadow geometry), backdrop non-blur
ignore + RSS, group markers / opacity semantics / trigger rules (own filter,
own backdrop, descendant element / pseudo, identity-only / url-only / blur(0)
non-triggers, nested group folding, zero-rect, clipped-away markers), pseudo
groups (blend / isolation / opacity + own trigger, pseudo code 1 / 2), text
nodes never group, clip stamping on markers (own and inherited), protocol
negatives and resolver-level unit rules (NaN sanitization, colour clamping,
unsupported flags, backdrop RSS). JS
`test/air-render-plan-kernel/abi-v4-filters-groups.test.mjs` (7 tests, skips
unless `out/abi-v4/audit_render_plan_kernel.wasm` is built): export surface
(68/71, 0 imports), full filter-state parity vs JS `item.filterState` through
adapter-style reconstruction (6 chains incl. truncation / drop-shadow / url /
identity / url-only), backdrop parity, group parity vs JS `plan.groups` /
items / draw map (blend, isolation, opacity, descendants, nested, pseudo,
plus-lighter, zero-rect), clipped-away markers, clip-slot stamping on markers,
blend staging / ref negatives. The parity harness (`helpers.mjs`) stages
`blendRows` from `SceneBuilder` style specs (`mixBlendMode` / `isolation`) and
decodes the group / filter-state / step / function tables.

Run results at commit time: default `cargo test` 7 (core_embed) + 12
(fuzz_property) + 3 (mirrors_halo) + 21 (plan_slice) + 13 (pseudo) + 16
(s2c_text) passed, exit 0; `--features abi-v2` and `--features abi-v3` each
pass all suites except the pre-existing stale `abi_v2.rs`
`js_encoded_ust1_fixture_decodes_and_resolves` pin (28/29, same failure at
base); `--features abi-v4` passes `abi_v4` 12/12 + core_embed 7 + fuzz 12 +
handoff 6 + mirrors_halo 8 + plan_slice 21 + pseudo 15 + s2c_text 16 and
`abi_v2.rs` 27/28 with the same pre-existing stale fixture failure;
`node --test test/air-render-plan-kernel/*.test.mjs` with `out/abi-v2`,
`out/abi-v3`, `out/abi-v4` built: 109 tests / 107 pass / 2 fail (both the
pre-existing stale UST1 fixture pins in `abi-v2.test.mjs`).

### Provenance (M297, 2026-12-30)

The historical feature-off `dist/audit_render_plan_kernel.wasm` is NOT modified
by M297 (sha256
`1c47c53e096ee535a9f9b9ee36140e03e84c39b9a1468a67e6c255a51dfb7ef2`, 165,656 B,
46 exports). Feature-on artifacts built for the JS suite (not committed):
`abi-v2` 310,711 B, 0 imports, 55 exports; `abi-v3` 316,620 B, 0 imports, 58
exports; `abi-v4` 329,614 B, 0 imports, 71 exports (68 functions), all built
with `--offline --locked --release --target wasm32-unknown-unknown` from this
tree.

Empty-dir feature-off rebuild check: building HEAD source vs the M297 tree at
the identical checkout path (fresh `CARGO_TARGET_DIR` for each) yields wasm
artifacts of the same 165,656 B with byte-identical `type` / `function` /
`table` / `memory` / `global` / `export` / `elem` / `code` sections (the
143,113-byte code section is byte-identical); only the data section differs in
62 bytes, all of them panic `Location` line-number fields shifted because M297
edits add lines in `src/plan.rs` (no code or behavior change). The historical
artifact additionally embeds its original checkout path
(`...\.tower\worktrees\wt-268\crates\audit-arena\src\lib.rs`) through the same
panic `Location` data; rebuilding at another path (e.g. `wt-297`) changes that
path string even for untouched HEAD source — wasm bytes are path / toolchain
provenance, not behavior (same caveat as M243 above).

## ABI v5 — S2d images / SVG / object-fit / background url layers (Cargo feature `abi-v5`, M335)

M335 (2026-12-30) adds Cargo feature `abi-v5 = ["abi-v4"]` (default off) on
top of the merged `abi-v4` line: the S2d kernel slice (resource input table,
StyleRecord v2 word 119 `ImagesRow` decode, `TEXTURE_QUAD` emission for
legacy background images / IMG nodes / inline SVG nodes / backgroundLayers url
layers, object-fit / object-position geometry, and the image-item descriptor
table). The feature-off v1 surface (43 functions / 46 exports), `abi-v2`
(52/55), `abi-v3` (55/58) and `abi-v4` (68/71) are unchanged;
`air_render_abi_version()` stays 3. With `abi-v5` on the namespace adds 5
exports, 73 functions / 76 exports total:

- `air_render_resource_stride_u32() -> 16` — S2d resource input row stride.
- `air_render_set_resources(handle, ptr, row_count) -> u32` — resource input
  row staging.
- Image-item descriptor table: `air_render_image_item_count(handle)`,
  `air_render_image_item_ptr(handle)`,
  `air_render_image_item_stride_floats()` (12).

### Re-verification against the current base (M268 / M297)

The M290 survey proposed role codes 9/10/11 and item words 70/71 for S2d;
at the M335 base those are already occupied: M268 S2c uses roles 9
(`text-decoration`) / 10 (`selection`) and item word 70 (text metadata
bitfield); M297 `abi-v4` uses roles 11 (`group-open`) / 12 (`group-close`) and
keeps word 71 reserved 0. The slice therefore appends role codes **13**
(`background-image`), **14** (`image`) and **15** (`svg`), keeps the 72-float
item row stride and words 70/71 untouched, and moves the S2d per-item
metadata into the new image-item descriptor table. SVG inline quads emit
kind 4 (`TEXTURE_QUAD`) exactly like the JS oracle (SVG_QUAD kind 7 stays
unused). No new Cargo capability bit is added; presence is observed through
the 5 new exports.

### Resource input table (`air_render_set_resources`)

`air_render_set_resources(handle, ptr, row_count) -> u32` stages `row_count`
rows, stride `s2d::RESOURCE_STRIDE_U32` = 16 u32 words (64 B), replacing the
staged table atomically; `row_count = 0` clears it. Row layout:

| word | field |
| --- | --- |
| 0 | `resource_id` (UST1 StringId, 1-based; 0 = none) |
| 1 | `node_id` (i32; -1 = unbound; node-bound quads: IMG/SVG) |
| 2 | `quad_kind`: 0 style-keyed only, 1 IMG, 2 SVG (3.. reserved) |
| 3 | `texture_ref` (raw numeric item `textureRef`) |
| 4 | `page` (item `texOrAtlasPage`) |
| 5..8 | `uv_rect[4]` f32 bits (u0, v0, u1, v1; flags bit 0 = present, else default `[0,0,1,1]`) |
| 9..10 | `natural_w`, `natural_h` f32 bits (both > 0 = known natural size, else unknown) |
| 11 | `flags`: bit 0 `uv_present`; bits 1..31 reserved zero |
| 12..15 | reserved zero |

Validation is fail-closed (`STATUS_PROTOCOL_ERROR`, stable protocol error
codes, previous rows untouched): malformed row / unknown flag bit / reserved
word non-zero / `quad_kind > 2` / `quad_kind` 1 or 2 with `node_id < 0` /
`quad_kind` 0 with `node_id != -1` / non-finite uv or natural floats ->
`resource-row-invalid`; duplicate non-zero `resource_id` or duplicate
`(node_id, quad_kind)` binding (quad_kind 1/2) -> `resource-duplicate`; more
than `MAX_RESOURCES` (262,144) rows -> `resource-limit-exceeded`.
Pointer/alignment/memory-range violations return `STATUS_INVALID_ARGUMENT`
and an invalid handle `STATUS_INVALID_HANDLE` (consistent with the other
staging exports, the pointer is validated before the handle). At build,
every non-zero `resource_id` must be `<= staged UST1 string count` (0 when no
UST1 side tables are staged) or the build fails with protocol error
`resource-string-ref-out-of-range`; resource rows are re-parsed/validated at
build so `build_plan_v5` is pure and fail-closed on direct callers.
Lookups: `by_resource_id` (any quad kind) and `by_node((node_id, quad_kind))`
(quad_kind 1/2).

### StyleRecord v2 word 119 (`images` row)

Under `abi-v5` style word 119 is consumed as the 1-based UST1 `images` side
row ref (`s2d::decode_images_row`): `object_fit` codes 0 unset / 1 fill / 2
contain / 3 cover / 4 none / 5 scale-down; `object_position_x` /
`object_position_y` axes convert to CSS `<position>` tokens (keyword, px /
percent length, edge keyword + offset; em/rem/vw/vh/ch become an `unknown`
token that invalidates the value -> centered fallback, matching JS
`classifyObjectPositionToken`). Both axes unset -> default centered position;
exactly one axis set or an undecodable unit (7 autoKeyword / 8 linear) ->
protocol error `images-row-invalid`; `object_position` declares when the
decoded axis pair string differs from the JS default `"50% 50%"` (percent 50
on both axes). A word-119 ref with no UST1 side tables / empty images table
keeps the pre-slice `STATUS_UNSUPPORTED_FEATURE` feature code 12; an
out-of-range ref is protocol error `images-ref-out-of-range`. Text nodes
validate a word-119 ref on their own style row (fail-closed) but never emit
image items. `s2d.rs` is the pure Rust module (resource parse/lookup maps,
images decode, object-position token grammar, `resolve_object_fit_geometry`
port, `ImageItemRecord`).

### Emission semantics (JS oracle parity)

- **Legacy background image** (role 13, kind 4): the word-119 images row with
  `resource_id != 0` looks up the resource row by `resource_id`; a resolved
  row supplies `texture_ref` / `page` / `uv` (`DEFAULT_UV` when the uv flag is
  clear), an unresolved `resource_id` emits the JS page-0 placeholder quad
  (`texture_ref = 0`, `page = 0`, `uv = [0,0,1,1]`, image-item flag
  `PLACEHOLDER`). Gradient (word 108) wins over the image. Item order: image
  item -> border-only box -> inset shadows -> node SVG/IMG quads -> filter
  item. A row with `resource_id == 0` emits no legacy image.
- **IMG node** (role 14, kind 4): resource row with `quad_kind = 1` and
  `node_id == node.node_id`; no matching row emits nothing. `object-fit`
  geometry is computed when the images row declares (`fit` not unset/fill, or
  non-default position) and `fit != unset` and the resource row has a positive
  natural size: `contentRect` = element box inset by the style border widths;
  the Rust port of JS `resolveObjectFitGeometry` + `objectPositionOffsets`
  yields the visible rect / UV mapped inside the resource UV; item
  `clip_rect` = parent clip ∩ content screen (content screen when unclipped)
  and image-item flag `OBJECT_FIT_GEOMETRY` + `object_fit` code are set.
  Otherwise the legacy full-image quad paints (element screen rect, resource
  uv, inherited clip). Item opacity / radius / matrix / clip-shape stamping
  follow the other box-family items.
- **Inline SVG node** (role 15, kind 4): resource row with `quad_kind = 2` and
  `node_id == node.node_id` emits one kind-4 role-15 quad over the element
  screen rect with the resource uv (default when absent) and suppresses the
  subtree walk when the element rect is positive (JS `visit` returns before
  children; group close / pseudo handling still runs). Without a binding row
  the normal element walk runs. SVG and IMG bindings on the same node are
  mutually exclusive in practice; SVG wins when both exist.
- **backgroundLayers url layers** (role 13, kind 4): `resolve_ust1_background_layers_v5`
  resolves gradient layers exactly like the `abi-v2` slice and image (kind 3)
  layers via `image_ref` -> UST1 images row -> `resource_id` (`image_ref == 0`
  keeps feature 20 for malformed rows; out-of-range `image_ref` is protocol
  error `background-layers-ref-out-of-range`). The layer path is taken under
  the JS `layerPrepared` predicate (`gradientReady || (paintableUrl &&
  (layerCount > 1 || !hasLegacyImageRef))`, where `hasLegacyImageRef` is a
  non-zero images-row `resource_id`); the background color box, layers in
  reverse order (last listed layer first), border-only box and inset shadows
  paint as before, and node SVG/IMG quads follow. Resolved url layers emit
  kind 4 role 13 items with image-item flag `LAYER`, `layer_index` (0-based
  row position) and `layer_count` (row layer count, unresolved layers
  included); unresolved `resource_id`s are skipped (adapter reconstructs the
  JS metadata-only mirror). When the predicate is false the legacy gradient /
  background-image / box path runs (e.g. the emitter's single-url shape with
  both word 114 and word 119 takes the legacy image path).
- **Item row contract**: kind 4, role 13/14/15, nodeId, rect, box radius,
  color `[1,1,1,opacity]`, transparent border, `borderWidth = 0`, local
  matrix, clip rect, `texture_ref` (word 67 present flag 1, raw in word 25),
  `texOrAtlasPage`, `uv_rect` present + 4, `auxHandle = -1`, `flags = 0`,
  `opacity`, `extra = [0,0,0,0]`, word 68 pseudo code, word 69 = 0, words
  70/71 remain 0. Pseudo elements get style-keyed legacy background images
  and url layer quads (pseudo code stamped on item word 68 and on the
  image-item record) but never IMG/SVG node bindings.
- **Draw map / batches / packing**: kind 4 items are ordinary drawable items
  (never excluded from `air_render_draw_items_ptr`); packing writes
  `aParams = [4, texPage, -1, 0]` and `aUVRect` from the item uv, batches merge
  by texture page.

### Image-item descriptor table (`air_render_image_item_*`)

One row (stride `IMAGE_ITEM_STRIDE_FLOATS` = 12 f32) per emitted
`TEXTURE_QUAD` item, item-ordered:

| word | field |
| --- | --- |
| 0 | `itemIndex` (row index into the item table) |
| 1 | `nodeId` |
| 2 | `role` (13 background-image, 14 image, 15 svg) |
| 3 | `resourceRow` (1-based resource row id; 0 = legacy placeholder) |
| 4 | `resourceId` (UST1 StringId the item resolved from; 0 = none) |
| 5 | `layerIndex` (0-based backgroundLayers index; 0 when not a layer item) |
| 6 | `layerCount` (backgroundLayers layer count; 0 when not a layer item) |
| 7 | `objectFit` (IMG geometry fit code when flag bit 0 set; 0 otherwise) |
| 8 | `flags` (bitmask below) |
| 9 | `pseudo` (0 non-pseudo, 1 `::before`, 2 `::after`) |
| 10..11 | reserved 0 |

Flags: bit 0 `OBJECT_FIT_GEOMETRY` (IMG geometry applied), bit 1
`PLACEHOLDER` (legacy background-image placeholder, no resource row), bit 2
`SVG`, bit 3 `LAYER` (backgroundLayers url layer item). The table is cleared
on failed builds; the adapter maps `resourceId` through the UST1 string pool
to the JS `resourceId`/`src` strings and uses `itemIndex` / `layerIndex` /
`layerCount` for the `plan.images` / `plan.backgroundLayers` mirrors.

### Export surface / embedding under `abi-v5`

`core_embed::EXPORT_FUNCTION_COUNT` = 73, `WASM_EXPORT_COUNT` = 76,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 5 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`). The
historical standalone `dist/audit_render_plan_kernel.wasm` remains the
feature-off artifact (43 functions / 46 exports, 0 imports) and is NOT
modified by M335; no abi-v5 wasm dist artifact is committed. Core profile
wiring (`crates/audit-core`) and the adapter staging slice (S2d-3) are
separate missions.

### Behavior notes for the default / abi-v2 / abi-v3 / abi-v4 profiles

`abi-v2` / `abi-v3` / `abi-v4` builds keep their behavior: word 119 keeps
feature 12, backgroundLayers kind 3 keeps feature 20, no role 13/14/15 items
or image-item table exist, and the v2/v4 entry points keep their semantics.
Under `--features abi-v5` session builds use `build_plan_v5` with the staged
resource rows; `build_plan_v4` / `build_plan_with_side` under an `abi-v5`
build keep v5 emission semantics with no staged resource rows (word 119
legacy images emit the page-0 placeholder; node bindings resolve nothing).

### Build / test (M335)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v5 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v5 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v5/
node --test test/air-render-plan-kernel/*.test.mjs
```

M335 coverage: Rust `tests/abi_v5.rs` (15 tests): export surface / stride
probes; resource staging validation matrix (flags/reserved/quad_kind/node
binding/non-finite uv+natural/duplicate resource_id/duplicate node binding/row
cap/null pointer/invalid handle/clear) plus build-time
`resource-string-ref-out-of-range`; word-119 decode and negatives (no UST1 /
empty table -> feature 12, out-of-range ref, one-axis position, linear unit,
fit codes 0..5); legacy background image placeholder + resolved resource,
gradient-wins precedence, border order; IMG object-fit geometry matrix
(contain / cover crop / none at 0px / scale-down / fill + 4-value edge
offsets), legacy quad (no word 119, fit unset + non-default position, unknown
natural), unresolved binding; SVG binding + subtree suppression and
no-binding / zero-rect fallbacks; backgroundLayers mixed
url+gradient+unresolved reverse order with layer metadata, single-url +
word-119 legacy path, layer path without word 119, all-unresolved fallback,
resolver negative codes (20/21/Unsupported/protocol); pseudo background image
+ item words 70/71 contract; draw map / instance `aParams` / batch grouping;
object-position token grammar vectors (1/2/4-value, 3-value and invalid
fallbacks, edge offsets, unknown unit, duplicate axis, none) and direct
`s2d` unit vectors (resource parse, images decode, geometry atlas UV).
Existing suites: the `abi_v2.rs` background-layer negative matrix is gated
`cfg(not(feature = "abi-v5"))` (kind 3 no longer fails feature 20 under
abi-v5), the fuzz style-decode word-119 loop asserts `images_ref`, and the
core_embed surface/source-scan assertions include the abi-v5 split. JS
`test/air-render-plan-kernel/abi-v5-images.test.mjs` (8 tests, skips unless
`out/abi-v5/audit_render_plan_kernel.wasm` is built) covers the 73/76 export
surface + stride probes, resource staging negatives, build-time string-ref
rejection, legacy background image parity (resolved, placeholder, gradient
precedence, border order), IMG object-fit geometry matrix parity vs JS
`buildRenderPlan` + `packRenderPlan` + `groupInstances` (7 cases), inline SVG
parity with subtree suppression / fallback, backgroundLayers url layer parity
(mixed gradient+url, multi-url unresolved skip, single-url legacy path,
all-unresolved box fallback), and word-119 negatives. `helpers.mjs` gains
`setStrings` / `addResource` / `encodeResources` / `buildResourceMap`,
`tagName` / `attributes` / `svgKey` element options, `resourcesWords`
staging, image-item table decoding and roles 13/14/15.

Run results at M335 commit time: default `cargo test` all suites pass; `abi-v2`
/ `abi-v3` / `abi-v4` / `abi-v5` pass all suites except the pre-existing stale
`abi_v2.rs` `js_encoded_ust1_fixture_decodes_and_resolves` pin (documented at
M243/M297); `node --test test/air-render-plan-kernel/*.test.mjs` with the
abi-v5 artifact built passes all tests except the pre-existing stale
`abi-v2.test.mjs` UST1 fixture pin (also fails at base).

### Provenance (M335, 2026-12-30)

The historical feature-off `dist/audit_render_plan_kernel.wasm` is NOT modified
by M335 (sha256
`1c47c53e096ee535a9f9b9ee36140e03e84c39b9a1468a67e6c255a51dfb7ef2`, 165,656 B,
46 exports). The `abi-v5` feature-on artifact built for the JS suite (not
committed, no new wasm dist added): 354,910 B, 0 imports, 76 exports (73
functions), built with `--offline --locked --release
--target wasm32-unknown-unknown --features abi-v5` from this tree. wasm bytes
are path / toolchain provenance, not behavior (same caveat as M243/M297).

## Visibility hidden / collapse (M346 KG-vis, default + abi-v2 + abi-v3 + abi-v4 + abi-v5 surface unchanged)

M346 (2026-12-30) replaces the `FEATURE_VISIBILITY` (15) fail-closed reject
with the JS oracle's `visibility` semantics on every feature profile. No
export, stride or ABI version changes: the historical feature-off artifact
stays 43 functions / 46 exports / 0 imports, `abi-v2` 52/55, `abi-v3` 55/58,
`abi-v4` 68/71, `abi-v5` 73/76.

### Input contract (StyleRecord v2 word 87)

- Word 87 is the computed `VISIBILITY` enum (`src/air-contracts/style-contract.mjs`:
  0 visible, 1 hidden, 2 collapse). The style resolver inherits visibility into
  each computed row, so a child row carries word 87 = 1/2 unless an explicit
  `visibility: visible` row sets 0.
- Decode: 0/1/2 are accepted and set `DecodedStyle::visibility_hidden =
  (code != 0)`; any code > 2 fails closed with `STATUS_UNSUPPORTED_FEATURE`
  feature 14 (`FEATURE_UNKNOWN_ENUM`). Feature 15 (`FEATURE_VISIBILITY`) is
  retired / reserved and never returned. This strict enum validation is a
  documented deviation from the JS raw-style fallback (`normalizeStyle` v2
  path compares `=== VISIBLE`, so any non-zero numeric hides; the kernel
  rejects > 2 instead).
- Decode still runs before the `display:none` prune: a `display:none` row with
  word 87 = 3 fails closed as feature 14; `display:none` with 0/1/2 prunes the
  subtree as before (no SideRef / visibility work for the pruned subtree).

### Element semantics (`visit_element`, mirrors JS `visit`)

- `visible = !style.visibility_hidden`.
- A hidden element emits no own paint: the own box / border / gradient /
  backgroundLayers / shadow / filter / backdrop / images block, the SVG
  subtree shortcut, `stamp_clip_shape` and the abi-v4 group boundary are
  skipped. Paint-only resolutions are skipped as well (`resolve_gradient`,
  `resolve_transform_box`, `resolve_background_layers`, `resolve_filters` /
  `resolve_filters_state`, `resolve_backdrop_filters`, `resolve_images_row`),
  and paint-only SideRef words 112 (filters, feature 5), 113
  (backdropFilters, 6), 114 (backgroundLayers, 7) and 119 (images, 12) no
  longer fail closed for a hidden element even when no side rows are staged.
  A hidden element still rejects the first non-paint-only unsupported SideRef
  word (`DecodedStyle::side_ref_non_paint_feature`), so a paint-only word
  earlier in the row cannot mask a later inherited-context / non-paint word
  (e.g. hidden 114 + 117 -> feature 10, 112 + 115 -> feature 8, 113 + 118 ->
  feature 11; 112 + 119 -> accepted). Visible nodes keep first-word
  attribution (`side_ref_feature`).
- The hidden element still walks its children with the full context: content
  clip from the post-layout rect (`content_clip_rect`), accumulated opacity
  `clamp01(ctx.opacity * style.opacity)` (no group is emitted, so the hidden
  element's own opacity multiplies descendants, JS M1474 rule), inherited
  text-shadow (word 109), textExtras (word 117) and clip-shape (word 111)
  resolution, ordered children recursion. An explicit `visibility: visible`
  descendant therefore paints with the hidden ancestor's clip, opacity
  multiplier and inherited text properties; a plain descendant whose computed
  row carries word 87 = 1 stays hidden.
- Inherited-context / non-paint SideRef words stay fail-closed for a hidden
  element: shadows 109 (feature 2), clipShapes 111 (4), textExtras 117 (10),
  gridTracks 115 (8), animations 116 (9), tableStyle 118 (11) — including
  mixed rows where a paint-only word precedes them. Missing side rows for
  109/111/117 still fail closed (documented limitation vs the JS oracle's
  no-op).
- abi-v2 (not abi-v4) group-isolation check (`FEATURE_GROUP_ISOLATION` 24) is
  gated on `visible`: a hidden `opacity < 1` element with its own filter no
  longer errors. The descendant trigger scan (`subtree_has_filter_trigger`) is
  visibility-agnostic (JS `subtreeHasOpacityIsolationTrigger` reads descendant
  styles regardless of visibility), so a visible `opacity < 1` ancestor with a
  hidden filter descendant still fails closed at the ancestor.
- abi-v4: `groupEmitted = formsGroup && visible && rect.w > 0 && rect.h > 0`
  (JS `visit` :11718). A hidden blend / opacity element emits no group-open /
  group-close markers and no group-table row; a visible `opacity < 1` ancestor
  still forms a group when a hidden descendant carries an isolation trigger
  (`subtree_has_isolation_trigger_v4` is visibility-agnostic).

### Text node semantics (`visit_text_node`, mirrors JS `visitTextNode`)

- After style decode, a text node whose row has `visibility_hidden` returns
  early before `side_ref_feature`, shadow / textExtras / clip-shape / images
  resolution and run emission (no glyph items, no textRuns). A text node
  sharing its hidden parent's style row carries the parent's computed hidden
  word 87; a text node with an own row word 87 = 0 under a hidden ancestor
  paints.

### Pseudo node semantics (`visit_pseudo`, mirrors JS `visitPseudo`)

- After decode and the `display:none` prune, a hidden pseudo row returns early
  before the pseudo subcase flags (decoration 25 / selection 26 / text
  gradient 27), `side_ref_feature` and side-row resolution. The pseudo row
  word 87 is computed visibility (inherits the origin's hidden state unless
  an explicit visible row); an explicit visible pseudo under a hidden origin
  paints, a hidden pseudo emits nothing.

### Coverage (M346)

- Rust `crates/audit-render-plan-kernel/tests/visibility.rs` (8 default tests,
  11 with `abi-v2`/`abi-v3`, 12 with `abi-v4`/`abi-v5`): enum decode 0/1/2 and
  >2 -> 14; hidden / collapse root emits no items; hidden ancestor + visible
  child keeps content clip and opacity (and hidden intermediate + visible
  grandchild); hidden text suppressed (shared parent row and own hidden row)
  and explicit visible text reappears; hidden text skips word 109 while the
  visible control fails closed feature 2; hidden pseudo suppressed, explicit
  visible pseudo paints placeholder role 8, hidden pseudo returns before the
  decoration flag while visible pseudo fails closed feature 25; paint-only
  SideRef 112/113/114/119 and gradient/transform refs skip for hidden and keep
  features 5/6/7/12/1/3 for visible; inherited-context words 109/111/117/
  115/116/118 stay fail-closed when hidden; `display:none` prune ordering;
  abi-v2 hidden element inherits shadow text layers + textExtras stroke to a
  visible child glyph (text-shadow output row alpha scaled by opacity 0.5);
  abi-v2 filter/backdrop/backgroundLayers skip and inherited-context
  fail-closed; abi-v2 group-isolation gating and visibility-agnostic subtree
  scan; abi-v4 hidden blend emits no group, hidden filter triggers visible
  ancestor group, hidden filter emits no item; hidden mixed SideRef rows
  reject on the first non-paint word (114+117 -> feature 10, 112+115 -> 8,
  113+118 -> 11; 112+119 -> OK; visible 114+117 -> feature 7). Updated
  `tests/plan_slice.rs` and `tests/fuzz_property.rs` visibility pins.
- JS `test/air-render-plan-kernel/visibility.test.mjs` (8 tests, feature-off
  `dist/` wasm + JS oracle `buildRenderPlan` parity): hidden/collapse root
  emits no items vs visible control; hidden ancestor + explicit visible
  child/grandchild clip + opacity parity; hidden text suppressed and explicit
  visible text reappears (textRuns parity); hidden pseudo suppressed and
  explicit visible pseudo paints; wasm ABI fail-closed negatives (word 87 = 3
  -> feature 14, hidden paint-only 112/114/119 skip vs visible features
  5/7/12, hidden 109 still feature 2, `display:none` decode-before-prune);
  hidden pseudo returns before decoration flag (visible -> feature 25);
  hidden mixed SideRef rows reject on the first non-paint word (114+117 ->
  feature 10, 112+115 -> 8, 113+118 -> 11; 112+119 -> OK; visible 114+117 ->
  feature 7); item stride 72 / instance stride 44 unchanged. `helpers.mjs`
  `stylePair` /
  `SceneBuilder` now propagate computed visibility into word 87 and the JS
  oracle style object. Updated `test/air-render-plan-kernel/abi.test.mjs`
  visibility block (hidden root leaves the explicit-visible text child
  painting; collapse + hidden text row yields 0 items; word 87 = 3 -> feature
  14).
- Run results at M346 commit time (r1 rework included): default `cargo test` all
  suites pass; `abi-v2` / `abi-v3` / `abi-v4` / `abi-v5` pass all suites except
  the pre-existing stale `abi_v2.rs`
  `js_encoded_ust1_fixture_decodes_and_resolves` pin (also fails at base
  4bf92825, documented at M243/M297/M335); `node --test
  test/air-render-plan-kernel/*.test.mjs` passes 81 tests with 43 feature-on
  artifact skips and only the pre-existing stale `abi-v2.test.mjs` UST1
  fixture pin failing (also fails at base).

### Provenance (M346, 2026-12-30; r1 rework)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,864 B**, sha256
`dd5ee027a6d52fc0cde5bc0dec34b99465204b9b4585f3f3be9998a265c6c2e1`, 0 imports,
46 exports (43 functions + `memory` / `__data_end` / `__heap_base`); two fresh
`CARGO_TARGET_DIR` offline `--locked` release rebuilds were byte-identical
(same sha256). The r1 first-cut artifact was 165,427 B, sha256
`57ec39d08f4992158035292a9b7e810201844b689d84512683a006666ae69ecc`; the
pre-M346 artifact was 165,656 B, sha256
`1c47c53e096ee535a9f9b9ee36140e03e84c39b9a1468a67e6c255a51dfb7ef2`; size/sha
are provenance only — no exact pin is asserted by tests. The r1 rework adds
`DecodedStyle::side_ref_non_paint_feature` (first non-paint-only unsupported
SideRef word) and the hidden-element mixed-row rejection. `core_embed` export
counts are unchanged (43/52/55/68/73 functions, 46/55/58/71/76 exports), so
`crates/audit-core` is not touched by this mission (the historical core
rebuild that embedded this kernel into the retired `dist-v2` / `dist-v3`
directories is a follow-up; those directories are deleted).

## ABI v6 — S2f conic / repeating tiled-clipped / unit context (Cargo feature `abi-v6`, M378)

M378 (2026-12-30) adds the default-off Cargo feature `abi-v6 = ["abi-v5"]`
on top of the `abi-v5` S2d line: the S2f kernel slice (conic gradients,
repeating tiled / clipped backgroundLayers branches, gradient unit / context
resolution, background-layer info output table). Lower-profile surfaces and
behavior stay unchanged: 43/46 (default), 52/55 (`abi-v2`), 55/58 (`abi-v3`),
68/71 (`abi-v4`), 73/76 (`abi-v5`); `air_render_abi_version()` stays 3. With
`abi-v6` on the namespace adds 4 exports (77 functions / 80 exports).
Item row stride stays 72 f32; item words 70/71 stay untouched.

### New exports (4)

- `air_render_set_context(handle: u32, root_font_size: f32, max_gradient_repeat_tiles: u32) -> u32`
  — stages the build-wide gradient context. `root_font_size` is CSS px and
  must be finite and `>= 0` (NaN / infinite / negative fails closed with
  `STATUS_INVALID_ARGUMENT` and leaves the previous context untouched);
  `max_gradient_repeat_tiles = 0` restores the default 512, values above 4096
  clamp to 4096 (JS `normalizeRepeatTileLimit`). Invalid handle returns
  `STATUS_INVALID_HANDLE`. Session defaults: `root_font_size = 16`
  (`DEFAULT_ROOT_FONT_SIZE`), `max_gradient_repeat_tiles = 512`
  (`DEFAULT_GRADIENT_REPEAT_MAX_TILES`). The element font size comes from
  style words 75/76 (`DecodedStyle::font_size`, default 16) and the viewport
  from `air_render_set_viewport`.
- `air_render_bg_layer_info_count(handle: u32) -> u32`,
  `air_render_bg_layer_info_ptr(handle: u32) -> *const f32`,
  `air_render_bg_layer_info_stride_floats() -> u32` (= 12) — the
  background-layer info output table, one row per emitted backgroundLayers
  gradient item in item order (cleared on failed builds; valid until the next
  mutating call).

### Background-layer info table (stride 12 f32)

`[itemIndex, nodeId, layerIndex, layerCount, paintCode, repeatCode,
fallbackCode, tileIndex, tileCount, pseudoCode, layerTypeCode, 0]`

- `paintCode`: 1 single, 2 tiles, 3 fallback, 4 scaled (JS mirror `paint`).
- `repeatCode`: 0 none (non-repeating), 1 single (`inBoxOrdered` repeating
  single item), 2 clipped, 3 tiles, 4 fallback, 5 scaled (JS mirror
  `gradientRepeat`).
- `fallbackCode`: 0 none, 1 length-stop-unresolved, 2 zero-period,
  3 cycle-phase, 4 angled-repeating, 5 rounded-corners, 6 tile-budget (JS
  mirror `gradientFallback`).
- `tileIndex` / `tileCount`: tiled repeating items (0/0 for single items).
- `pseudoCode`: 0 non-pseudo, 1 `::before`, 2 `::after`.
- `layerTypeCode`: 1 gradient (url / image layers keep reporting through the
  abi-v5 image-item table).

`layerIndex` is the 0-based CSS layer index (0 = topmost / first listed);
items are emitted in reverse layer order (last listed layer first), so rows
appear in item order with descending `layerIndex` for multi-layer rows.

### Conic gradients (UST1 gradient kinds 3 / 6 -> item kind 10 `CONIC_GRAD`)

Conic rows resolve on the backgroundLayers path and emit one `KIND_CONIC_GRAD`
(10) item with role 4 (`gradient`), `extra = [fromAngleDeg, centerX_px,
centerY_px, 0]`, `uvRect = [stopBase, stopCount, 0, 0]` (radial slot
discipline), `flags = 0`, box radii, and the single-layer aux handle
(`numericHandle(style.gradRef)`) or -1 for multi-layer rows.

- `fromAngleDeg`: authored `from` angle in degrees, raw (negative preserved);
  `0` when the row angle is unset. Non-deg / non-unset angle units fail closed
  feature 7.
- Center: `center_x` / `center_y` UST1 lengths resolved against the box axis:
  unset -> 50% of axis; percent(2) -> `v/100 * axis`; px(1) -> `v`; em(3) ->
  `v * fontSize`; rem(4) -> `v * rootFontSize`; vw(5) / vh(6) ->
  `v/100 * viewport`; ch(9) -> `v * 0.5 * fontSize`; linear(8) ->
  `v/100 * axis + pxTerm`; autoKeyword(7) -> feature 7; unknown units ->
  protocol `gradient-row-invalid`. Non-zero shape / sizeKind / sizeX / sizeY
  on a conic row fails closed feature 7.
- Stops: only `%` positions (unit 2) fold to fractions; every length unit
  (px / em / rem / vw / vh / linear / ch) stays an omitted position, matching
  JS `conicStopOffset`; then the non-repeating `resolveGradientStopOffsets`
  fixup applies (omitted runs interpolated, forward clamp, clamped to
  `[0, 1]`), matching the JS M974 runtime item (`conicPlanItemFromLinear`
  reads the normalized item stops, not `fixupConicStops`).
- Repeating-conic (kind 6) uses the M974 approximation: `repeating` cleared,
  one single sweep (`flags = 0`).
- The legacy word 108 `GRAD_REF` path keeps its behavior: a conic row there
  still fails closed feature 1.

### Repeating tiled / clipped layers (features 22 / 23 retired)

Repeating backgroundLayers rows mirror JS `normalizeLayerGradient` +
`emitPreparedGradientLayer` branch order:

1. `length_unresolved` (ch / linear stop length or unusable px scale) ->
   single fallback item `flags = 8` (`fallbackCode = 1`).
2. `!(period > 0)` -> zero-period fallback (`flags = 8`, `fallbackCode = 2`).
3. `inBoxOrdered` (first >= -1e-9, last <= 1+1e-9, period >= 1-1e-9) -> single
   repeating item `flags = 8`; stops clamped to `[0, 1]` unless exact 0..1
   (`repeatCode = 1`).
4. `period >= 1 - 1e-9` -> clipped cycle window (`sliceCycleWindow` port:
   authored cycle order, endpoint colors at the CSS cycle phase, float32-ulp
   join nudge): one item `flags = 0`, `repeatCode = 2`.
5. radial (period < 1): cycle-relative stops `(offset - pFirst) / period`
   snapped at 1e-9, geometry `rx/ry * period` (min 0.0001), `flags = 8`;
   `|pFirst| > 1e-9` -> cycle-phase fallback (`fallbackCode = 3`), else
   scaled (`paintCode = 4`, `repeatCode = 5`).
6. linear (period < 1): non-axis-aligned angle -> angled-repeating fallback
   (`fallbackCode = 4`); positive box radius -> rounded-corners fallback
   (`fallbackCode = 5`); otherwise `planRepeatingGradientTiles` port (head
   partial tile for phase-in-cycle, full period tiles, remainder tile; budget
   = `max_gradient_repeat_tiles`, over budget -> tile-budget fallback
   `fallbackCode = 6`). Per-tile stops = `sliceCycleWindow`, or the shared
   cycle-relative `fullStops` when `cycleAligned`. Tile items: kind 2
   `LINEAR_GRAD`, rect = tile rect, screen = tile - scroll, radius zero,
   `auxHandle = -1`, `flags = 0`, `extra = [angle, stopBase, stopCount, 0]`.

### Unit / context resolution (layer stop lengths)

`normalizeLayerGradient` stop units: percent(2) -> `v/100`; px(1) -> `v`;
em(3) -> `v * fontSize`; rem(4) -> `v * rootFontSize`; vw(5) / vh(6) ->
`v/100 * viewport`; unset(0) -> omitted; ch(9) and linear(8) -> unresolved
(JS `resolveGradientLengthPx` returns null; the v2 row decoder falls back to
the extras resolver which also yields null) -> `length_unresolved = true` and
an omitted offset (repeating -> single length-stop-unresolved fallback
`flags = 8`; non-repeating -> omitted position interpolated by the fixup);
autoKeyword(7) -> feature 7; unknown units -> protocol
`gradient-row-invalid`. Resolved px lengths scale by `1 / linearGradientLineLength(angle, w, h)`
(linear) or `1 / radialGeometryOf(...).rx` (radial) exactly like the abi-v2
slice. The legacy word 108 path is unchanged.

### Export surface / embedding under `abi-v6`

`core_embed::EXPORT_FUNCTION_COUNT` = 77, `WASM_EXPORT_COUNT` = 80,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 4 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6`). `crates/audit-core` is NOT touched by
M378; the core profile wiring (enabling `audit-render-plan-kernel/abi-v6` in
a core abi-v4 profile and updating the pinned export tables) is a follow-up
rebuild.

### Build / test (M378)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v6 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v6 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v6 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v6/
node --test test/air-render-plan-kernel/*.test.mjs
```

M378 coverage: Rust `tests/abi_v6.rs` (13 tests): export surface / stride
probes; `air_render_set_context` validation and defaults; conic kind 10 item
shape / grad table / flags / aux; repeating-conic kind 6 single sweep; conic
center unit matrix (unset / percent / px / em / rem / vw / vh / ch / linear)
and angle / shape / autoKeyword / legacy word 108 negatives; repeating tiled
linear vectors (`red 20% blue 60%` 3 tiles, px 10/50 4 tiles, `-20%/30%` join
nudge, `90%/130%` 4 tiles); clipped `50%/150%`; fallbacks (tile budget 2,
angled, zero-period, rounded corners, radial cycle-phase, length-unresolved);
layer stop unit matrix (em / rem / vw / vh resolved, ch / linear unresolved);
multi-layer order / aux handle / bg-layer-info rows and clear-on-fail; conic
instance packing (aParams kind 10, aExtra, aUVRect, batch kind 10); direct
`s2f::plan_repeating_gradient_tiles` / `s2f::slice_cycle_window` vectors.
M369 rev2 test-debt updates in `tests/fuzz_property.rs`, `tests/plan_slice.rs`,
`tests/handoff.rs` (rev2 accepted under `abi-v3` with valid extras; rev2
reserved bits / textGradient mismatch / rev >= 3 still fail closed).
M447 rev3 consumption: the same three suites plus `src/style.rs` unit tests
accept rev3 under `abi-v3` (background-clip:text bit decodes, rev2 keeps
rejecting bit 20, rev3 rejects bits 21..31) while rev >= 4 fails closed;
feature-off `dist/audit_render_plan_kernel.wasm` rebuilt at 165,908 B / sha256
`8d1b4e4f0caeb751f4e91f195dccd8268a2a5f006184048038e87bb4c236b597` (46 exports
unchanged; `tests/abi_v2.rs` `js_encoded_ust1_fixture_decodes_and_resolves`
remains the pre-existing stale UST1 fixture pin at base, unrelated to M447).
JS `test/air-render-plan-kernel/abi-v6-s2f.test.mjs` (9 tests, skips unless
`out/abi-v6/audit_render_plan_kernel.wasm` is built): 77/80 export surface +
stride 12; conic parity vs JS `applyBackgroundGeometryToPlan`; conic center
units and repeating-conic; repeating tiled / clipped / fallback parity via
`assertParity`; em/rem/vw/vh stop parity and ch unresolved; retired-feature /
legacy word 108 / context-validation negatives; conic instance packing
parity. `helpers.mjs` gains `options.context` staging in `runKernelTables`,
`bgLayerInfo*` result decoding and `rootFontSize` / `maxGradientRepeatTiles`
forwarding in `buildReference`.

Run results at M378 commit time: `cargo test` default profile all suites pass;
`abi-v2` / `abi-v3` / `abi-v4` / `abi-v5` / `abi-v6` pass all suites except
the pre-existing stale `abi_v2.rs` `js_encoded_ust1_fixture_decodes_and_resolves`
pin (documented at M243/M297/M335/M346); `abi_v6.rs` 13/13. `node --test
test/air-render-plan-kernel/*.test.mjs`: 134 tests / 90 pass / 43 feature-on
artifact skips / only the pre-existing stale `abi-v2.test.mjs` UST1 fixture
pin failing.

### Provenance (M378, 2026-12-30)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,900 B**, sha256
`f3288340069da56c3cf8c1ce2a16b12103742c9a63634f29ffebfd63ba32bd1d`, 0 imports,
46 exports (43 functions + `memory` / `__data_end` / `__heap_base`); two fresh
`CARGO_TARGET_DIR` offline `--locked` release rebuilds were byte-identical
(same sha256). The pre-M378 historical artifact was 165,900 B, sha256
`55eb42490083ecb4998b962d5101765d066b405d86787d8ec494b8f8013703f6`; the
rebuilt bytes differ in 77 bytes of function indices (the
`emit_gradient_item -> usize` return and the abi-v6 cfg-gated code shift
indices) with identical size / exports / behavior. Size / sha are provenance
only — no exact pin is asserted by tests (M429 policy). The `abi-v6`
feature-on artifact built for the JS suite (not committed, no new wasm dist
added): **377,829 B**, 0 imports, 80 exports (77 functions), sha256
`ddaaf0685ee5701fc06e51fe05cd48798ec67514421cd181b6a4b56a40284e9a`, built with
`--offline --locked --release --target wasm32-unknown-unknown --features
abi-v6` from this tree.

## ABI v7 — S2i Stage B instance expansion + per-item instance-range table (Cargo feature `abi-v7`, M381)

M381 (2026-12-30) adds the default-off Cargo feature `abi-v7 = ["abi-v6"]`
on top of the `abi-v6` S2f line: kernel-side instance expansion mirroring the
JS renderer canonical repack (`_repackLegacyPlanItems` -> `expandShadowSpecs`
-> `writeRenderInstance` -> `createInstanceFields`) plus an explicit per-item
instance-range output table. Lower-profile surfaces and behavior stay
unchanged: 43/46 (default), 52/55 (`abi-v2`), 55/58 (`abi-v3`), 68/71
(`abi-v4`), 73/76 (`abi-v5`), 77/80 (`abi-v6`); `air_render_abi_version()`
stays 3. With `abi-v7` on the namespace adds 3 exports (80 functions / 83
exports). Item row stride stays 72 f32; item words 70/71 stay untouched;
`air_render_item_count`, item rows, item matrices, the draw map, the clip
table and the text-shadow table stay per-item / 1:1 and unchanged.

### New exports (3)

- `air_render_item_instance_range_count(handle: u32) -> u32` — number of
  range rows (= `air_render_item_count` on a successful build; 0 when no
  items or after a failed build, where ranges are cleared with the other
  outputs).
- `air_render_item_instance_range_ptr(handle: u32) -> *const u32` — pointer
  to the range table (u32; gate on `_count`; valid until the next mutating
  call on the session).
- `air_render_item_instance_range_stride_u32() -> u32` — row stride in u32
  words (= 2).

### Instance-range table (u32 stride 2)

Row `i` = `[instanceStart, instanceCount]` for item row `i` (one row per
item row, `range_count == item_count`). Invariants: `count >= 1`;
`start[0] = 0`; `start[i+1] = start[i] + count[i]`; `sum(count) ==
air_render_instance_count`. Ranges are cleared on a failed build (with
`items`, `instances`, `batches`, gradient table, clip table and the other
output tables). Identity items (plain boxes, glyphs, gradients, images,
markers, etc.) get `[i, 1]`; composite/group markers count 1 and the draw
map is unchanged (item indices).

### Expanded instance stream (44-float contract)

`air_render_instances_ptr` / `air_render_instance_count` carry the expanded
stream (may exceed `air_render_item_count`); `air_render_batches_*` is
computed over the expanded stream with the same default-options grouping as
before (texPage merge, mixed kind -1, hasGradient / hasClipPath). Expansion
is `cfg(feature = "abi-v7")`; every lower profile stays byte-identical.
Live families (only those with a kernel style carrier, M304 §2):

1. **Glyph text-shadow halo taps** (`expandGlyphTextShadowSpecs`): each
   glyph item with text-shadow layers expands to the halo copies followed by
   the fill (fill last). Layers emit in reverse authored order. Per layer:
   `textShadowGaussianTaps(blur, layerAlpha * haloFactor)` — 24-tap normalized
   Gaussian splat (sigma = blur / 2, blur clamped 256, per-tap alpha
   `1 - (1 - a)^w`), blur < 0.5 or alpha <= 0 collapses to one sharp tap;
   `haloFactor = fillAlpha > 0 ? fillAlpha : 1` (hollow fill + paintable
   stroke keeps full layer alpha, M923). Copy: rect shifted by
   `(layer.x + dx, layer.y + dy)` at the same w/h and UV, color
   `[r, g, b, clamp01(alphaFactor)]`, flags with GLYPH_STROKE /
   GLYPH_GRADIENT_FILL / GRADIENT_REPEAT cleared, `aExtra` / `aBorderColor` /
   radius zeroed, no text stroke / gradient. A hollow fill (alpha 0) without
   paintable stroke stays identity (M700 carve-out). Layer alpha is computed
   in f64 (`clamp01(rawAlpha * opacity)`) from the staged shadow row.
2. **Glyph stroke split** (`expandGlyphStrokeSpecs` / `buildHollowStrokeCopy`):
   with no halo layers, a GLYPH item with a paintable `textStroke` (width > 0,
   color alpha > 0) and a visible fill (color alpha > 0) expands to
   `[hollow copy, fill]`: the hollow copy has color `[0, 0, 0, 0]`, gradient
   bits cleared, no text gradient, and the stroke payload (`width` clamped to
   1024, color) kept; the fill keeps its color / gradient / stroke. Partial
   fills split; hollow fills (alpha 0) and stroke-free items stay identity.
   Packing follows `createInstanceFields` semantics: `aExtra = [min(width,
   1024), 1.0, 0, 0]` (`sdfRadius` default 1.0, not the legacy 1.5),
   `aBorderColor = stroke color`, flags |= GLYPH_STROKE (M660 reconcile
   clears the bit without a complete payload).
3. **Per-side solid border strips** (`expandPerSideBorderSpecs` /
   `stripPerSideBorders`): a BOX item with non-uniform `borderWidths`, visible
   border color and no shadow/outline/form-control encoding expands to
   `[fill, top?, bottom?, left?, right?]` (emitted order: fill, top, bottom,
   left, right). Fill: border declaration cleared (`borderWidth = 0`,
   `extra[0] = 0`, `borderWidths` dropped), rect / radius / color / matrix /
   clip untouched. Strips: clamped disjoint bands (`topBand = min(top, h)`,
   `bottomBand = min(bottom, h - topBand)`, side height between them,
   `leftBand = min(left, w)`, `rightBand = min(right, w - leftBand)`), radii
   split (`top [TL,TR,0,0]`, `bottom [0,0,BR,BL]`, sides square; radiusY
   likewise), `color = borderColor`, `aExtra = 0`, `aBorderColor = 0`,
   `aMatLoc1` / `aMatLoc2` copied from the box, `aPosSize.xy = boxPos +
   aMatLoc1 * (dx, dy)` and `aPosSize.zw = strip size`. Uniform widths,
   dashed / dotted, invisible borders and shadow-flagged items stay identity.
4. **Glyph text-gradient fill** (`createInstanceFields` M820): a GLYPH item
   with `TEXT_META_TEXT_GRADIENT` and a normalized gradient payload packs one
   instance with `GLYPH_GRADIENT_FILL` (+ `GRADIENT_REPEAT` when repeating):
   `aColor = geom.color` (linear `[cx, cy, angle, len]` with
   `len = |w sin| + |h cos|`; radial `[cx + offX, cy + offY, rx, ry]` with
   farthest-corner defaults), `aRadius = [stopBase, stopCount, mode, 0]`
   (mode 0 linear / 1 radial), `aRadiusY = 0`. Geometry frame is the glyph
   rect `posSize` (the JS plan item carries no `textGradientFrame`). Shadow
   bits suppress the fill; gradient stops append to the gradient table after
   the plan stops (see below). Stroke + gradient compose (`aExtra` /
   `aBorderColor` stay the stroke encoding).
   **Dormant / unchanged families (M304 §2 / R13-R14)**: outline and
   form-control have no kernel style carrier (adapter pre-scan only; not
   ported to Rust); conic gradients (kind 10) are 1:1 geometry items packed
   by `abi-v6` (no count expansion); box-shadow role-5 items, composite /
   group markers, images / SVG / texture quads are 1:1.

### Gradient table append semantics (M970 / M304 R6)

The expanded gradient table starts from the plan table (seeded prefix copied
byte-for-byte at indices `[0..P)`); glyph-gradient stops append in item order
starting at `stopBase = P` with an EMPTY dedupe map: a duplicate of a plan
stop appends at the tail (never aliases into the prefix) and multi-stop
dedupe only applies among appended lists. Stop positions are normalized as JS
`normalizeStops` (explicit finite offsets, first/last default 0/1, interior
even distribution, clamp01 + non-decreasing, never reordered), truncated to
64 stops. The table keeps the kernel metadata contract (power-of-two
capacity from 16 texels, version 1, `used_texels = stop_count * 2`);
parity compares data bytes, `stop_count`, `used_texels` and stopBase
references, not builder width/version. No plan stops and no glyph-gradient
stops leaves the table absent.

### Export surface / embedding under `abi-v7`

`core_embed::EXPORT_FUNCTION_COUNT` = 80, `WASM_EXPORT_COUNT` = 83,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 3 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`).
`crates/audit-core` is NOT touched by M381; enabling
`audit-render-plan-kernel/abi-v7` in a core profile and updating the pinned
core export tables is a follow-up rebuild.

### Build / test (M381)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v6 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v7 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v7 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v7 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v7/
node --test test/air-render-plan-kernel/*.test.mjs
```

M381 coverage: Rust `tests/abi_v7.rs` (11 tests): export surface / stride
probes; identity ranges `[i, 1]` and instance parity; halo taps / ranges /
hollow-fill+stroke alpha / layer reversal; transparent layer drop + blur
clamp 256 + sub-0.5 sharp tap; glyph stroke split (visible / partial /
hollow / alpha-0 / width clamp 1024, sdfRadius 1.0); per-side strips
(4-side, zero sides, oversized bands, radii split, rotate+origin, uniform /
dashed / invisible identity); glyph text-gradient linear / radial /
repeating / stroke compose and grad-table append (plan stops seeded,
duplicate plan stop appended at tail); mixed-scene range invariants and
batches over the expanded stream; failed build clears ranges / instances /
items / batches. JS `test/air-render-plan-kernel/abi-v7-s2i.test.mjs` (9
tests, skips unless `out/abi-v7/audit_render_plan_kernel.wasm` is built):
83/80 export surface + stride 2 + 0 imports; identity byte parity; halo
byte parity (blur 0/0.5/2/12/300, f32-authored layers); stroke split parity;
per-side parity (7 cases); text-gradient parity (linear/radial/repeating/
3-stop); plan-stop duplicate append (stopBase 2 / stopCount 4); gradient +
stroke + halo; mixed scene + fail-closed clearing — all compared byte-exact
against the JS repack oracle (`expandShadowSpecs` -> `writeRenderInstance`
with seeded `GradientTableBuilder`), including expanded instance bytes,
ranges, gradient table prefix, batches via `groupInstances` and draw map.
`helpers.mjs` gains abi-v7 range-table decoding (`itemInstanceRangeCount`,
`itemInstanceRanges`, `itemInstanceRangeStride`) in `runKernelTables`.

### Provenance (M381, 2026-12-30)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,900 B**, sha256
`b85dbaa23978dc95286642cee26b04381ff39ae88cef74edba9f77df2bf32a85`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`);
two fresh empty `CARGO_TARGET_DIR` offline `--locked` release rebuilds were
byte-identical (same sha256). The pre-M381 historical artifact was 165,900 B,
sha256 `f3288340069da56c3cf8c1ce2a16b12103742c9a63634f29ffebfd63ba32bd1d`
(same size / exports; a clean `4875c41a` rebuild in this environment also
differs, `7e2b7e1359894acac4234cbbeb311b80cb1127af1d2705b123b4c520abc53e9e`,
so the byte difference is toolchain / environment provenance, not a behavior
change). Size / sha are provenance only — no exact pin is asserted by tests
(M429 policy). The `abi-v7` feature-on artifact built for the JS suite (not
committed, no new wasm dist added): **404,238 B**, 0 imports, 83 exports
(80 functions), sha256
`91007aaad79b33d2a77d1583b7e801b7698c7ee8ad6ec432b3774f012309f7ae`, built
with `--offline --locked --release --target wasm32-unknown-unknown --features
abi-v7` from this tree.

## ABI v8 — GEOM-1 clip-path resolution slice (Cargo feature `abi-v8`, M390)

Compiled only under Cargo feature `abi-v8 = ["abi-v7"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80) and abi-v7 (80/83) artifacts stay unchanged in behavior;
`abi-v8` adds 2 exports (82 functions / 85 exports). Item row stride stays 72
f32, words 70/71 stay untouched, the 44-float instance stride is unchanged and
`air_render_abi_version` stays 3.

This is the first Rust clip-path resolution slice of the M352 GEOM-1 plan: the
kernel now resolves the `rect()` / `xywh()` clip kinds, resolves `em` / `rem` /
`vw` / `vh` / `ch` clip lengths through the element font size / root font size
/ viewport context, and accepts a per-node clip reference box / border /
padding insets input so `padding-box` and `content-box` reference boxes no
longer depend on the clip row's stored (emitter-default viewport) `refBox`.

### New exports (2)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_set_clip_refbox` | `(handle: u32, ptr: *const u32, row_count: u32) -> u32` | Stage per-node clip reference box / border / padding insets rows (stride 16 u32 words). `row_count` must be 0 (clear) or the staged node count; rows are validated atomically and a failure leaves the previous rows untouched. |
| `air_render_clip_refbox_stride_u32` | `() -> u32` | Row stride = 16 u32 words (64 B). |

#### Clip reference box input row (stride 16 u32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `kind` | `0` none (keep the clip row's stored `refBox`), `1` border-box, `2` padding-box, `3` content-box, `4` fill-box, `5` stroke-box |
| 1..4 | `borderBox x, y, w, h` | Element border box (f32 bit patterns, layout px) |
| 5..8 | `border top, right, bottom, left` | Border insets (f32 bit patterns, px) |
| 9..12 | `padding top, right, bottom, left` | Padding insets (f32 bit patterns, px) |
| 13..15 | reserved | Must be 0 |

Rows are indexed by node row index (same indexing as the `abi-v4` blend rows),
one row per node row in the staged tree. Staging validation (and a build-time
re-validation) rejects:

- non-stride-aligned tables or a row count other than 0 / node count →
  `clip-refbox-row-count-invalid` (`STATUS_PROTOCOL_ERROR`);
- `kind > 5`, a non-zero reserved word or any non-finite float word →
  `clip-refbox-invalid` (`STATUS_PROTOCOL_ERROR`);
- at build time, `kind` 4 / 5 (fill-box / stroke-box) fail closed as
  unsupported feature `4` (`FEATURE_CLIP_SHAPE_TABLE`) on the clipped node
  (JS `resolveReferenceBox` returns null for both);
- at build time, a computed reference box with a non-positive extent fails
  closed as protocol `clip-shape-invalid` (JS `insetBox` returns null).

Effective reference box computation mirrors JS `resolveReferenceBox` +
`insetSide`/`insetBox`: border-box = staged box; padding-box = border box
inset by the border insets; content-box = border box inset by border +
padding insets; negative insets clamp to 0. A `kind` 0 row (or an absent /
empty table) keeps the clip row's stored `refBox` exactly like `abi-v2`.

### `rect()` / `xywh()` clip kinds (UST1 clipShapes kinds 5 / 6)

`resolve_ust1_clip_shape` now accepts UST1 clipShapes kinds `5` (`rect()`) and
`6` (`xywh()`) in addition to polygon(1) / inset(2) / circle(3) / ellipse(4).
Both reuse the `inset` fields (`insetTop/Right/Bottom/Left` + `round` lists)
and emit the same `ResolvedClipShape::Inset` geometry with the CSS Shapes kind
rules from the JS oracle (`convertResolvedInset`):

- `rect` (5): the canonical `rect(top right bottom left)` inset offsets; when
  the resolved `right` exceeds `refBox.w - left` it clamps to `refBox.w -
  left`, and `bottom` clamps to `refBox.h - top` (crossed edges become zero
  extent; CSS `right = max(right, left)`).
- `xywh` (6): the canonical synthesized inset offsets; a negative resolved
  extent (`w - left - right < 0` or `h - top - bottom < 0`) fails closed as
  protocol `clip-shape-invalid` (JS returns null); a zero extent stays a valid
  zero-size inset.
- `round` radii resolve exactly like `inset()` (per-axis percentages,
  negative clamp to 0, global corner-overlap scaling against the resolved
  inset extent).

### Clip length units (em / rem / vw / vh / ch)

Under `abi-v8`, clip lengths (polygon points, inset offsets, round radii,
circle/ellipse radii and positions) resolve units `3` em / `4` rem / `5` vw /
`6` vh / `9` ch through the clip context:

| Unit | Resolution |
| --- | --- |
| 3 `em` | `value * element font size` (style words 75/76; default 16 px) |
| 4 `rem` | `value * session root font size` (`air_render_set_context`; default 16 px) |
| 5 `vw` | `value / 100 * viewport width` (`air_render_set_viewport`) |
| 6 `vh` | `value / 100 * viewport height` |
| 9 `ch` | `value * 0.5 * element font size` (JS `resolveChBase` fallback when no measured ch advance exists) |

Units `0` unset and `7` autoKeyword stay fail-closed as unsupported feature
`4` (`auto` is rejected by the canonical clip parser; `rect()` auto edges are
normalized to 0px / 100% at parse time), and unknown unit codes fail closed
as protocol `clip-shape-invalid`. `px`(1), `%`(2) and `linear`(8) keep their
existing `abi-v2` semantics.

### Export surface / embedding under `abi-v8`

`core_embed::EXPORT_FUNCTION_COUNT` = 82, `WASM_EXPORT_COUNT` = 85,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 2 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8`). `crates/audit-core` is NOT touched by
M390: enabling `audit-render-plan-kernel/abi-v8` in a core profile and
updating the pinned core export tables / historical `dist-v2`..`dist-v4`
rebuild is a follow-up (those directories are retired and deleted).

### Build / test (M390)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v3 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v4 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v5 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v6 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v7 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v8 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v8 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v8 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v8/
node --test test/air-render-plan-kernel/abi-v8-clip-geom.test.mjs
```

M390 coverage: Rust `tests/abi_v8.rs` (6 tests): export surface / stride
probes; rect()/xywh() clamp + negative-extent rules and round scaling; em /
rem / vw / vh / ch units through the clip context (plus the context-free
default entry point and autoKeyword / unset / unknown-unit fail-closed);
refbox row decoding for border-box / padding-box / content-box, negative
inset clamp, fill-box / stroke-box fail-closed, malformed rows and staging
validation; end-to-end staging + build resolving a padding-box clip and a
kind-0 fallback to the row's stored refBox; clip-table payload parity against
`ClipTableBuilder` for rect()/xywh() + em units. JS
`test/air-render-plan-kernel/abi-v8-clip-geom.test.mjs` (6 tests, skips unless
`out/abi-v8/audit_render_plan_kernel.wasm` is built): 85/82 export surface +
stride 16 + 0 imports; rect() / xywh() parity against
`resolveClipPathForBox(parseBasicClipPath(...))` and `ClipShapeTableBuilder`;
em/rem/vw/vh/ch polygon + circle parity; padding-box / content-box parity
against JS `referenceInsets`; fail-closed parity for negative xywh extents,
fill-box / stroke-box refboxes and staging validation. `helpers.mjs`
`runKernelTables` gains `options.clipRefboxRows` staging. Pre-existing base
failure (unchanged by M390): `tests/abi_v2.rs`
`js_encoded_ust1_fixture_decodes_and_resolves` / JS UST1 fixture pin fail at
the base commit `923f22e0` with `ust1-non-canonical-field-mask`.

### Provenance (M390, 2026-12-30)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,900 B**, sha256
`04243b9de73745751268a7887529bc1f71748db6e37396010b5c68f45a77dd0c`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`);
two fresh empty `CARGO_TARGET_DIR` offline `--locked` release rebuilds were
byte-identical (same sha256). The pre-M390 historical artifact was 165,900 B,
sha256 `b85dbaa23978dc95286642cee26b04381ff39ae88cef74edba9f77df2bf32a85`
(a base `923f22e0` rebuild in this environment gives
`21f41a0a4ea193800364e80eedfd0a7dca133415f913d132c0067bb43176c78e`, so the
byte difference is the always-compiled clip-context refactor + toolchain
provenance, not a behavior change; every lower-profile test suite passes).
Size / sha are provenance only — no exact pin is asserted by tests (M429
policy). The `abi-v8` feature-on artifact built for the JS suite (not
committed, no new wasm dist added): **409,346 B**, 0 imports, 85 exports (82
functions), sha256
`f200c55d0e268d8ce7b796049755fd840de8fdf62aab9bfbdcf5d6b2941382de`, built
with `--offline --locked --release --target wasm32-unknown-unknown --features
abi-v8` from this tree; a fresh empty `CARGO_TARGET_DIR` rebuild is
byte-identical (same sha256).

## ABI v9 — COMP-1 phase 2 composed filter-matrix table (Cargo feature `abi-v9`, M415)

Compiled only under Cargo feature `abi-v9 = ["abi-v8"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80), abi-v7 (80/83) and abi-v8 (82/85) artifacts stay unchanged in
behavior; `abi-v9` adds 3 exports (85 functions / 88 exports). Every existing
table stride / offset is untouched (filter-state 8, filter-step 4,
filter-function 12, group 12, clip-refbox 16, item 72, instance 44), and
`air_render_abi_version` stays 3.

The kernel now composes the per-filter-state colour transform itself instead
of leaving the consumer to re-derive it through JS `filterMatrixFor` /
`composeFilterMatrices`: for every filter-state descriptor row (same order and
`itemIndex`) the kernel composes the 3x3 colour matrix + 3-element offset over
the resolved filter step list and emits one 20-float row.

### New exports (3)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_filter_matrix_count` | `(handle: u32) -> u32` | Number of filter-matrix rows; equals `air_render_filter_state_count` (one row per filter-state descriptor row, same order). |
| `air_render_filter_matrix_ptr` | `(handle: u32) -> *const f32` | f32 pointer to the matrix table (gate on `air_render_filter_matrix_count`; valid until the next mutating call; null for invalid handles). |
| `air_render_filter_matrix_stride_floats` | `() -> u32` | Row stride = 20 f32 words (80 B). |

#### Filter matrix row (stride 20 f32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `itemIndex` | Emitted filter item row index (same as the filter-state row word 0) |
| 1..9 | `matrix` | Composed 3x3 colour matrix, row-major (`m00,m01,m02,m10,m11,m12,m20,m21,m22`) |
| 10..12 | `offset` | Composed 3-element offset (`o0,o1,o2`) |
| 13 | `alpha` | Filter-state opacity fold (`state.alpha`; product of `clamp01(value)` over every `opacity()` function), identical to the filter-state row word 4 |
| 14 | `blurPx` | Sum of positive blur radii (`state.blur_px`), identical to the filter-state row word 3 |
| 15 | `flags` | Same bitfield as the filter-state row word 5 (`FILTER_STATE_FLAG_*`, mask `0x1FF`) |
| 16..19 | reserved | 0 |

Note: the mission brief lists `[itemIndex, matrix 9, offset 3, alpha, blurPx,
flags, reserved, reserved]` while fixing the stride at 20 f32; the 18 named
words occupy offsets 0..15 and words 16..19 are trailing reserved zeros
(`FILTER_MATRIX_RESERVED_FLOATS = 4`) so the stride stays exactly 20.

### Composition math and f32 / f64 parity bound

Each step matrix + offset is computed in `f64` with the same formulas as JS
`filterMatrixFor` (`src/air-composite/filters.mjs`): brightness/contrast/
saturate use `max(0, value)` (unclamped above 1), grayscale/sepia/invert use
`clamp01`, hue-rotate uses `deg * PI / 180` with `cos`/`sin`, contrast
`o = 0.5 - 0.5v`, invert `a = 1 - 2p` / offset `p`. The step list is composed
in `f64` exactly like JS `composeFilterMatrices`:
`nextMatrix = multiplyColorMatrices(stepMatrix, matrix)` (row-major 3x3
product) and `nextOffset[r] = stepMatrix[r*3]*offset[0] +
stepMatrix[r*3+1]*offset[1] + stepMatrix[r*3+2]*offset[2] + stepOffset[r]`.
Only the kept colour-matrix steps (`<= FILTER_MAX_OPS = 8`, chain order) enter
the composition; blur / opacity / url / drop-shadow never enter the step
list. An empty step list yields the identity matrix + zero offset (matching
JS `buildFilterState`), so an opacity+blur-only chain still emits an identity
matrix row with `alpha` / `blurPx` set.

The result is computed in `f64` and rounded once to `f32` when stored. Parity
bound versus the JS `f64` oracle: each stored entry is the round-to-nearest
`f32` of the `f64` value, so the relative error is `<= 2^-24` (~5.96e-8) and
the absolute error is `<= 2^-24 * |x|` (for filter matrices with entries
`<= 4`, `<= 2.4e-7`). The only additional divergence source is the platform
libm vs V8 `sin`/`cos` last-ulp difference in `hue-rotate` before the single
`f32` rounding. The JS parity test asserts matrix/offset entries within
`1e-6` absolute against both `composeFilterMatrices` over the kernel step
rows and the JS render-plan `item.filterState.matrix/offset`; `itemIndex`,
`flags`, reserved words and the integer bitfield are exact, and `alpha` /
`blurPx` are exact `f32` copies of the filter-state row. No `f64` output
variant is emitted — the `f32` table is within the documented bound.

### Export surface / embedding under `abi-v9`

`core_embed::EXPORT_FUNCTION_COUNT` = 85, `WASM_EXPORT_COUNT` = 88,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 3 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8` without `abi-v9`), 85/88 (`abi-v9`).
`crates/audit-core` is NOT touched by M415: enabling
`audit-render-plan-kernel/abi-v9` in a core profile and updating the pinned
core export tables / dist rebuild is a follow-up.

### Build / test (M415)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v9 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v9 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v9 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v9/
node --test test/air-render-plan-kernel/abi-v9-filter-matrix.test.mjs
```

M415 coverage: Rust `tests/abi_v9.rs` (7 tests): export surface / stride
probes (85/88, stride 20, existing strides 8/4/12/12/16/72, invalid handles);
per-kind `filter_step_matrix` parity with JS `filterMatrixFor` (clamps,
hue-rotate, invert/contrast offsets, non-colour kinds); `compose_filter_matrix`
order sensitivity + full-chain parity against an independent reference;
end-to-end build emitting matrix rows that mirror the filter-state row
(itemIndex / alpha / blurPx / flags / reserved zero) and match the composed
reference within the f32 bound; multi-filter truncation + identity chain rows;
empty / identity-only no-row cases; failed builds (NaN viewport, dangling
filter ref) clearing the matrix table. JS
`test/air-render-plan-kernel/abi-v9-filter-matrix.test.mjs` (3 tests, skips
unless `out/abi-v9/audit_render_plan_kernel.wasm` is built): 88/85 export
surface + stride 20 + 0 imports; composed matrix/offset parity against both
`composeFilterMatrices` over the kernel step rows and JS
`item.filterState.matrix/offset` within `1e-6`, with alpha/blurPx/flags
mirroring the filter-state row and reserved words 0; truncated / opacity-only
rows; empty table without filter states and clearing on failed build.
`helpers.mjs` `runKernelTables` gains `filterMatrixCount` / `filterMatrices` /
`filterMatrixStride` readback. Pre-existing base failure (unchanged by M415):
`tests/abi_v2.rs js_encoded_ust1_fixture_decodes_and_resolves` fails at the
base commit with `ust1-non-canonical-field-mask`.

### Provenance (M415, 2026-12-30)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,900 B**, sha256
`bd93c869b1d0d9a0e0eae5318566ee1ebded3d2acb5cef8e3eb2e9a3a1c1126a`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`);
size is unchanged from the pre-M415 historical artifact (165,900 B, sha256
`04243b9de73745751268a7887529bc1f71748db6e37396010b5c68f45a77dd0c`), the sha
difference is toolchain provenance only (no feature-off code path changed).
The `abi-v9` feature-on artifact built for the JS suite (not committed, no new
wasm dist added): **411,395 B**, 0 imports, 88 exports (85 functions), sha256
`ba98fdf7e04885b389b43efcb91abd4e91cc7b36fd6ecbaf0adb00279bb53251`, built with
`--offline --locked --release --target wasm32-unknown-unknown --features
abi-v9` from this tree. Size / sha are provenance only — no exact pin is
asserted by tests (M429 policy).

## ABI v10 — GEOM-2 G2-b background-layer geometry table (Cargo feature `abi-v10`, M424)

Compiled only under Cargo feature `abi-v10 = ["abi-v9"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85) and abi-v9 (85/88) artifacts
stay unchanged in behavior; `abi-v10` adds 3 exports (88 functions / 91
exports). Every existing table stride / offset is untouched (item 72,
instance 44, batch 8, bg-layer-info 12, filter-state 8, filter-step 4,
filter-function 12, filter-matrix 20, group 12, clip-refbox 16, image-item
12), and `air_render_abi_version` stays 3.

The kernel now consumes the UST1 `backgroundLayers` per-layer geometry
fields (`size_kind`, `size_x`, `size_y`, `position_x`, `position_y`,
`repeat_x`, `repeat_y`, `clip`, `origin`) and resolves the positioning area,
positioned image rect and per-tile rects itself instead of leaving the
consumer to re-run JS `resolveLayerTileRects` /
`resolveLayerImageGeometry` (`src/air-assembly/background-geometry.mjs`).

### New exports (3)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_bg_geometry_count` | `(handle: u32) -> u32` | Number of geometry rows (one row per concrete tile, or one summary row per layer when the layer resolves to keep-legacy / budget / empty). |
| `air_render_bg_geometry_ptr` | `(handle: u32) -> *const f32` | f32 pointer to the geometry table (gate on `air_render_bg_geometry_count`; valid until the next mutating call; null for invalid handles). |
| `air_render_bg_geometry_stride_floats` | `() -> u32` | Row stride = 24 f32 words (96 B). |

#### Geometry row (stride 24 f32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `nodeId` | Node id (pseudo nodes carry their own node id) |
| 1 | `layerIndex` | 0-based layer index in the UST1 `backgroundLayers` row |
| 2 | `layerCount` | Layer count of the row |
| 3 | `tileIndex` | 0-based tile index (`0` on summary rows) |
| 4 | `tileCount` | Concrete tile count (`0` on summary rows) |
| 5 | `layerKind` | UST1 `BackgroundLayer.kind` (2 gradient, 3 image) |
| 6 | `sizeKind` | UST1 `SIDE_V2_BG_SIZE_KIND` (0 unset, 1 auto, 2 cover, 3 contain, 4 explicit) |
| 7 | `repeatX` | UST1 `SIDE_V2_BG_REPEAT` (0 unset, 1 repeat, 2 no-repeat, 3 space, 4 round) |
| 8 | `repeatY` | same, y axis |
| 9 | `clip` | UST1 `SIDE_V2_BG_CLIP` (0 unset, 1 border-box, 2 padding-box, 3 content-box, 4 text) |
| 10 | `origin` | UST1 `SIDE_V2_BG_ORIGIN` (0 unset, 1 border-box, 2 padding-box, 3 content-box) |
| 11 | `flags` | `BG_GEOMETRY_FLAG_*` bitfield (see below) |
| 12..15 | `tileRect` | Clipped tile rect `[x, y, w, h]` in the input box coordinate space (zeros on summary rows) |
| 16..19 | `areaRect` | Positioning area rect `[x, y, w, h]` (zeros when the JS `resolveLayerImageGeometry` returns null) |
| 20..23 | `imageRect` | Positioned image rect `[x, y, w, h]` (`area.x + offset.x`, `area.y + offset.y`, image size; zeros when `resolveLayerImageGeometry` returns null) |

Flags (`BG_GEOMETRY_FLAG_*`):
- bit 0 `KEEP_LEGACY` (1): JS `resolveLayerTileRects` returned `null` (default
  full-box paint: the single clipped tile covers the whole clip area, so the
  consumer keeps the legacy full-box quad).
- bit 1 `EMPTY` (2): JS returned `[]` (empty positioning area / image size /
  no positive tile: the layer paints nothing).
- bit 2 `TILE_BUDGET` (4): the tile count would exceed `MAX_BACKGROUND_TILES`
  (1024); combined with `KEEP_LEGACY` (JS returns `null` for the budget case).
- bit 3 `CLIP_TEXT` (8): the layer `clip` code is `text` (4); the clip area
  falls back to the positioning area (JS `geom.clip !== 'text'` guard).

### Oracle math (JS `background-geometry.mjs` parity)

- **Box / insets**: the input box is the node's screen-space border box
  (`to_screen_rect`, same coordinate space as the emitted item rects).
  Border insets come from StyleRecord v2 words 35..42, padding insets from
  words 27..34 (px-only). A node resolving a `backgroundLayers` row with a
  non-px padding unit (`padding_non_px`) fails closed with feature code 30
  `FEATURE_BG_GEOMETRY_PADDING_UNIT` (`STATUS_UNSUPPORTED_FEATURE`,
  `unsupported_feature = 30`).
- **Positioning area**: `resolveOriginArea` — origin `border-box` = box,
  `content-box` = box inset by border + padding, every other code (unset /
  `padding-box`) = box inset by border (padding-box).
- **Clip area**: clip `border-box` / `padding-box` / `content-box` =
  `areaForBoxKeyword`; unset / `text` = the positioning area.
- **Image size**: `cover` / `contain` scale the natural size (image layers
  take `ResourceTable.natural` via the UST1 `images` row `resource_id`;
  gradient layers have no natural size → area size); explicit lengths use
  the CSS auto rules (auto axis takes the area axis unless a natural aspect
  ratio is known and the other axis is fixed). Unset / auto size = auto/auto.
- **Position**: `resolvePositionAxisPx` — CSS percentage formula
  `areaStart + (areaSize - imageSize) * pct`, edge keywords
  (`left`/`top` = start, `right`/`bottom` = end, `center` = span/2) with
  optional length offsets (UST1 axis kinds 1 keyword / 2 length /
  3 edgeOffset; unset = 0%).
- **Lengths**: `px`, `%` (against the area axis / position span), `em`
  (element font size, style words 75/76), `rem` (session root font size,
  `air_render_set_context`), `vw` / `vh` (session viewport,
  `air_render_set_viewport`), `ch` (0.5em fallback), `linear` (calc
  `pct% + pxTerm`). `unset` / `auto` units resolve to no concrete length.
- **Tiling**: per-axis intervals (`repeat` anchored at the positioned origin
  and extending both ways, `no-repeat` single interval, `space` distributed
  gaps, `round` rescaled tiles); tiles are the positive intersections of the
  x/y intervals with the clip area (y outer, x inner order). `tiles.length
  === 1` covering the whole clip area == box signals `KEEP_LEGACY`; more
  than `MAX_BACKGROUND_TILES` (1024) intervals/tiles signals `TILE_BUDGET`.
- Values are computed in `f64` and stored once as `f32`; the JS parity test
  asserts rects within `1e-4` absolute against `resolveLayerTileRects` /
  `resolveLayerImageGeometry` with the same numeric inputs.

### Export surface / embedding under `abi-v10`

`core_embed::EXPORT_FUNCTION_COUNT` = 88, `WASM_EXPORT_COUNT` = 91,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 3 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8` without `abi-v9`), 85/88 (`abi-v9`
without `abi-v10`), 88/91 (`abi-v10`). `crates/audit-core` is NOT touched by
M424: enabling `audit-render-plan-kernel/abi-v10` in a core profile and
updating the pinned core export tables / dist rebuild is a follow-up.

### Build / test (M424)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v10 --manifest-path crates/audit-render-plan-kernel/Cargo.toml --test abi_v10
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v10 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v10 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v10/
node --test test/air-render-plan-kernel/abi-v10-bg-geometry.test.mjs
```

M424 coverage: Rust `tests/abi_v10.rs` (21 tests): export surface / stride /
offset probes (88/91, stride 24, existing strides 72/44/8/20/8/16/12, invalid
handles); geometry math (`resolve_layer_geometry`) for default keep-legacy,
explicit size + positioned no-repeat tile, repeat tiling both ways, space /
round, cover / contain natural aspect ratio, position keywords / percentage /
edge offsets, origin / clip box insets with border + padding, clip text,
length units em / rem / vw / vh / ch / linear / percent, empty and tile
budget outcomes; end-to-end builds emitting the 24-float rows (single tiled
layer, keep-legacy summary row, multi-layer index order with insets, image
layer natural size via `air_render_set_resources`, non-px padding fail-closed
feature 30, hidden / plain node zero rows, failed build clearing the table,
tiled repeat rows + clip-text flag, budget summary flags, empty summary
flag). JS `test/air-render-plan-kernel/abi-v10-bg-geometry.test.mjs` (8
tests, skips unless `out/abi-v10/audit_render_plan_kernel.wasm` is built):
91/88 export surface + stride 24 + 0 imports; parity matrix against
`resolveLayerTileRects` / `resolveLayerImageGeometry` for default,
explicit/position/repeat/space/round, origin+clip insets, cover/contain
natural, unit context, empty size; tiled repeat row count + clip-text flag;
tile-budget summary flags; non-px padding fail-closed feature 30; hidden /
plain node zero rows and failed-build table clearing. `helpers.mjs`
`runKernelTables` gains `bgGeometryCount` / `bgGeometry` / `bgGeometryStride`
readback. Pre-existing base failures (unchanged by M424): `tests/abi_v8.rs`
`export_surface_and_stride_probes` (and the `#[cfg(feature = "abi-v8")]`
count arms in `tests/abi_v5.rs` / `abi_v6.rs` / `abi_v7.rs`) assert the
lower-profile export counts when a higher feature is enabled.

### Provenance (M424, 2026-12-30)

Historical feature-off `dist/audit_render_plan_kernel.wasm` rebuilt from this
tree: **165,900 B**, sha256
`496f8d57f6c041ea39dc62a0224979d91f9ab60d6561e38b640fbf33dc399d36`, 0
imports, 46 exports (43 functions + `memory` / `__data_end` / `__heap_base`);
size is unchanged from the pre-M424 historical artifact (165,900 B, sha256
`bd93c869b1d0d9a0e0eae5318566ee1ebded3d2acb5cef8e3eb2e9a3a1c1126a`), the 56
differing bytes are the embedded absolute worktree path (`wt-415` in the base
artifact vs `wt-424` here; no feature-off code path changed, all M424 code is
`cfg(feature = "abi-v10")`). The `abi-v10` feature-on artifact built for the
JS suite (not committed, no new wasm dist added): **423,072 B**, 0 imports,
91 exports (88 functions), sha256
`5407d120e10f447b96a876675623768dc499c520f57448a378c0e83a127946b9`, built
with `--offline --locked --release --target wasm32-unknown-unknown --features
abi-v10` from this tree. Size / sha are provenance only — no exact pin is
asserted by tests (M429 policy).

## ABI v11 — COMP-1a per-step filter-matrix table (Cargo feature `abi-v11`, M478)

Compiled only under Cargo feature `abi-v11 = ["abi-v10"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88) and abi-v10
(88/91) artifacts stay unchanged in behavior; `abi-v11` adds 3 exports (91
functions / 94 exports). Every existing table stride / offset is untouched
(item 72, instance 44, batch 8, bg-layer-info 12, filter-state 8, filter-step
4, filter-function 12, filter-matrix 20, group 12, clip-refbox 16, image-item
12, bg-geometry 24), and `air_render_abi_version` stays 3.

Alongside the 4-float filter-step table (`[itemIndex, stepIndex, kind, value]`)
the kernel now emits one 16-float row per resolved colour-matrix filter step
holding that step's own 3x3 colour matrix + 3-element offset, so the consumer
no longer needs to re-run JS `filterMatrixFor`
(`src/air-composite/filters.mjs`) per step to build `item.filterState.steps`
matrices.

### New exports (3)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_filter_step_matrix_count` | `(handle: u32) -> u32` | Number of per-step matrix rows; equals `air_render_filter_step_count` (one row per filter-step descriptor row, same order). |
| `air_render_filter_step_matrix_ptr` | `(handle: u32) -> *const f32` | f32 pointer to the per-step matrix table (gate on `air_render_filter_step_matrix_count`; valid until the next mutating call; null for invalid handles). |
| `air_render_filter_step_matrix_stride_floats` | `() -> u32` | Row stride = 16 f32 words (64 B). |

#### Per-step filter matrix row (stride 16 f32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `itemIndex` | Emitted filter item row index (same as the filter-step row word 0) |
| 1 | `stepIndex` | 0-based step index within the item (same as the filter-step row word 1) |
| 2..10 | `matrix` | That single step's 3x3 colour matrix, row-major (`m00,m01,m02,m10,m11,m12,m20,m21,m22`) |
| 11..13 | `offset` | That single step's 3-element offset (`o0,o1,o2`) |
| 14..15 | reserved | 0 (`FILTER_STEP_MATRIX_RESERVED_FLOATS = 2`) |

### Math and f32 / f64 parity bound

Each row's matrix + offset is `side_tables::filter_step_matrix(kind, value)` —
the exact same `f64` formulas as JS `filterMatrixFor`
(`src/air-composite/filters.mjs`): brightness/contrast/saturate use
`max(0, value)` (unclamped above 1), grayscale/sepia/invert use `clamp01`,
hue-rotate uses `deg * PI / 180` with `cos`/`sin`, contrast
`o = 0.5 - 0.5v`, invert `a = 1 - 2p` / offset `p`. `state.steps` only holds
the kept colour-matrix steps (`<= FILTER_MAX_OPS = 8`, chain order); a step
kind without a colour matrix (never produced by `resolve_ust1_filter_state`)
would keep the row count aligned with the filter-step table using the
identity matrix + zero offset.

The result is computed in `f64` and rounded once to `f32` when stored. Parity
bound versus the JS `f64` oracle is identical to abi-v9: each stored entry is
the round-to-nearest `f32` of the `f64` value, so the relative error is
`<= 2^-24` (~5.96e-8) and the absolute error is `<= 2^-24 * |x|` (for filter
matrix / offset entries `<= 4`, `<= 2.4e-7`). The only additional divergence
source is the platform libm vs V8 `sin`/`cos` last-ulp difference in
`hue-rotate` before the single `f32` rounding. The JS parity test asserts
matrix / offset entries within `1e-6` absolute against `filterMatrixFor` and
the JS render-plan `item.filterState.steps[].matrix/offset`; `itemIndex` /
`stepIndex` are exact and reserved words are 0. No `f64` output variant is
emitted — the `f32` table is within the documented bound.

### Export surface / embedding under `abi-v11`

`core_embed::EXPORT_FUNCTION_COUNT` = 91, `WASM_EXPORT_COUNT` = 94,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 3 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8` without `abi-v9`), 85/88 (`abi-v9`
without `abi-v10`), 88/91 (`abi-v10` without `abi-v11`), 91/94 (`abi-v11`).
`crates/audit-core` is NOT touched by M478: enabling
`audit-render-plan-kernel/abi-v11` in a core profile and updating the pinned
core export tables / dist rebuild is a follow-up.

### Build / test (M478)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v11 --manifest-path crates/audit-render-plan-kernel/Cargo.toml --test abi_v11
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v11 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v11 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v11/
node --test test/air-render-plan-kernel/abi-v11-filter-step-matrix.test.mjs
```

M478 coverage: Rust `tests/abi_v11.rs` (5 tests): export surface / stride /
offset probes (91/94, stride 16, existing strides 4/8/12/20/24/72/44/8, invalid
handles); per-kind parity of emitted rows against `filter_step_matrix` for
every colour-matrix kind (brightness, contrast, grayscale, saturate, sepia,
invert, hue-rotate + two-step chain) with the f32 parity bound
(`<= 2.4e-7` abs, `<= 2^-24` rel); truncated chain emits only the 8 kept
colour steps with contiguous step indices and zero reserved words; empty /
identity-only tables emit no rows; failed builds (NaN viewport, dangling
filter ref) clear the step-matrix table. JS
`test/air-render-plan-kernel/abi-v11-filter-step-matrix.test.mjs` (3 tests,
skips unless `out/abi-v11/audit_render_plan_kernel.wasm` is built): 91/94
export surface + stride 16 + 0 imports; per-step parity against JS
`filterMatrixFor` within `1e-6` with contiguous step indices and reserved
zeros; empty / failed-build clearing. `helpers.mjs` `runKernelTables` gains
`filterStepMatrixCount` / `filterStepMatrices` / `filterStepMatrixStride`
readback. Adapter
`test/air-runtime/render-plan-core-filter-step-matrix.test.mjs` (6 tests):
feature detection (partial surface / non-function / stride mismatch /
STRIDE_PROBE_FAILED / non-enumerable `describe()` field); lower cores stay
off and keep the JS `filterMatrixFor` re-derive path; synthetic abi-v11 core
rows decode into `item.filterState.steps` within `1e-6` with other descriptor
fields exact; kernel-authored step matrix lands verbatim; malformed tables
fail closed (count, itemIndex, stepIndex, reserved, non-finite matrix/offset,
null pointer); optional standalone abi-v11 kernel behind synthetic Core ABI 4
probes. Pre-existing base failures (unchanged by M478, present under any
higher feature): `tests/abi_v2.rs js_encoded_ust1_fixture_decodes_and_resolves`
(`ust1-non-canonical-field-mask`) and the lower-profile export-count arms in
`tests/abi_v5.rs` / `abi_v6.rs` / `abi_v7.rs` / `abi_v8.rs`.

### Provenance (M478, 2026-12-31)

Historical feature-off `dist/audit_render_plan_kernel.wasm` is NOT rebuilt by
M478 (all new code is `cfg(feature = "abi-v11")`): stays **165,908 B**, sha256
`8d1b4e4f0caeb751f4e91f195dccd8268a2a5f006184048038e87bb4c236b597`, 0
imports, 46 exports. A feature-off release rebuild from this tree for sanity
check measured 165,908 B / 46 exports / 0 imports (sha256
`acfba4c9c3fcc913b9e6e681888d30089cfa7be9c22b8d4e0ac0afb81ee5098b`, differing
only by the embedded worktree path). The `abi-v11` feature-on artifact built
for the JS suite (not committed, no new wasm dist added): **424,527 B**, 0
imports, 94 exports (91 functions), sha256
`714cf514997947f4f5d124a0c17f8436a64f56df5cede982369e3c020df8ef45`, built
with `--offline --locked --release --target wasm32-unknown-unknown --features
abi-v11` from this tree. Size / sha are provenance only — no exact pin is
asserted by tests (M429 policy).
## ABI v12 — COMP-1b conic procedural-params table (Cargo feature `abi-v12`, M488)

Compiled only under Cargo feature `abi-v12 = ["abi-v11"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88), abi-v10
(88/91) and abi-v11 (91/94) artifacts stay unchanged in behavior; `abi-v12`
adds 3 exports (94 functions / 97 exports). Every existing table stride /
offset is untouched (item 72, instance 44, batch 8, bg-layer-info 12,
filter-state 8, filter-step 4, filter-function 12, filter-matrix 20,
filter-step-matrix 16, group 12, clip-refbox 16, image-item 12, bg-geometry
24), and `air_render_abi_version` stays 3.

For every conic `backgroundLayers` layer (a layer of kind 2 — gradient —
whose referenced `gradients` row has UST1 kind 3 conic / 6 repeating-conic)
the kernel computes the JS `conicProceduralParams` shape from the already
staged `backgroundLayers` / `gradients` side tables
(`src/air-assembly/background-geometry.mjs`), so the consumer no longer
re-derives conic params from the resolver gradient record.

### New exports (3)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_bg_conic_count` | `(handle: u32) -> u32` | Number of conic header rows (one per painted conic `backgroundLayers` layer). Walks the flat table by each header's `stopCount`. Invalid handles return 0. |
| `air_render_bg_conic_ptr` | `(handle: u32) -> *const f32` | f32 pointer to the conic table payload (gate on `air_render_bg_conic_count`; valid until the next mutating call; null for invalid handles). |
| `air_render_bg_conic_stride_floats` | `() -> u32` | Header row stride = 16 f32 words (64 B). |

### Conic table layout

The table is a flat f32 vector: each conic layer emits one 16-float header
row followed by `stopCount` 8-float stop rows (so payload length is
`sum(16 + stopCount * 8)` floats per conic layer; there is no separate
byte-length export).

#### Header row (stride 16 f32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `nodeId` | Node id of the painted node row (a pseudo node row carries its own `node_id`, matching the `bg-geometry` table word 0) |
| 1 | `layerIndex` | 0-based CSS layer index within the `backgroundLayers` row |
| 2 | `layerCount` | Number of layers in the `backgroundLayers` row |
| 3 | `gradientKind` | UST1 gradients kind: 3 conic, 6 repeating-conic |
| 4 | `flags` | `BG_CONIC_FLAG_*` bitfield (below) |
| 5 | `fromAngleDeg` | Authored `from` angle in degrees (0 when omitted; see `FROM_ANGLE_NULL`) |
| 6 | `angleDeg` | `fromAngleDeg` wrapped into `[0, 360)` (0 when omitted) |
| 7..10 | `centerX` | X center token: `[unit, value, pxTerm, 0]` (UST1 `SIDE_V2_UNIT` code; unit 0 = `center` fallback) |
| 11..14 | `centerY` | Y center token: `[unit, value, pxTerm, 0]` |
| 15 | `stopCount` | Number of trailing 8-float stop rows for this layer |

`BG_CONIC_FLAG_*` bits:

| Bit | Name | Meaning |
| --- | --- | --- |
| 0 | `REPEATING` | `gradientKind == 6` (repeating-conic; the M974 single-sweep approximation applies at paint time) |
| 1 | `FROM_ANGLE_NULL` | The authored `from` angle was omitted (JS `fromAngleDeg: null`); words 5/6 are 0 |
| 2 | `CENTER_X_FALLBACK` | The X center token degraded to the `center` fallback (unit word 0) |
| 3 | `CENTER_Y_FALLBACK` | The Y center token degraded to the `center` fallback (unit word 0) |

#### Stop row (stride 8 f32 words)

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `offset` | CSS-fixed-up stop offset fraction in `[0, 1]` (0 when unresolved) |
| 1..4 | `color` | Clamped raw `r, g, b, a` channels |
| 5 | `flags` | `BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED` (bit 0) when the stop is a length stop kept as `offset: null` |
| 6..7 | reserved | 0 |

### Math and fail-closed behavior

- `fromAngleDeg` is the raw UST1 `gradients.angle` value when the unit is
  deg (1); unit 0 (unset) sets `FROM_ANGLE_NULL` and stores 0. Any other
  angle unit fails closed with `RowResolveError::Unsupported` (feature 7
  `FEATURE_BACKGROUND_LAYERS`).
- Center tokens come from the staged `gradients` row `center_x` /
  `center_y` lengths: unit 0 (unset) degrades to the `center` fallback (unit
  word 0 + `CENTER_X/Y_FALLBACK`), concrete units 1..=9 keep their symbolic
  unit (`px` 1, `%` 2, `em` 3, `rem` 4, `vw` 5, `vh` 6, `linear` 8 with
  `pxTerm`, `ch` 9); unknown units degrade to the `center` fallback,
  mirroring JS `parseConicCenter`.
- Stops mirror JS `conicStopOffset` + `fixupConicStops`: percent offsets
  (unit 2) fold to `value / 100`; length-unit stops (1, 3..=6, 8, 9) stay
  unresolved (`offset = 0`, `OFFSET_UNRESOLVED` flag set) and are excluded
  from the fixup (`resolvable = offset === null && !length`, evaluated
  against the mutated output array exactly like JS `resolvable(out[i])` — so
  the 0 / 1 defaults written by the first / last pass act as specified
  neighbors and are not overwritten by the spreading pass); the auto keyword
  unit (7) fails closed with `Unsupported` (feature 7); unknown units fail
  closed as protocol `gradient-row-invalid`. First / last resolvable stops
  default to 0 / 1, omitted resolvable runs spread evenly between specified
  neighbors, and numeric offsets clamp non-decreasing (length stops are
  skipped by the clamp pass).
- Colors clamp to `[0, 1]` (the UST1 validator already enforces finite
  `[0, 1]` channels).
- A layer whose `gradientRef` is out of range fails closed with protocol
  `background-layers-ref-out-of-range`; a non-conic gradient layer (linear /
  radial) emits no conic row.
- All arithmetic is f64; every stored word is rounded once to f32
  (`out_f32`, `-0` canonicalized to `+0`). Relative rounding bound `<= 2^-24`
  for non-zero entries; the JS parity test asserts header / stop values
  within `1e-6` absolute. No `f64` output variant is emitted.
- The table is cleared on a failed build (`session.fail` clears
  `bg_conic`), mirroring every other output table.

### Export surface / embedding under `abi-v12`

`core_embed::EXPORT_FUNCTION_COUNT` = 94, `WASM_EXPORT_COUNT` = 97,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 3 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8` without `abi-v9`), 85/88 (`abi-v9`
without `abi-v10`), 88/91 (`abi-v10` without `abi-v11`), 91/94 (`abi-v11`
without `abi-v12`), 94/97 (`abi-v12`). `crates/audit-core` is NOT touched by
M488: enabling `audit-render-plan-kernel/abi-v12` in a core profile and
updating the pinned core export tables / dist rebuild is a follow-up (the
historical `dist-v5` directory is retired and deleted; the unified runtime
loads only `crates/audit-core/dist/audit_core.wasm`).

### Build / test (M488)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v12 --manifest-path crates/audit-render-plan-kernel/Cargo.toml --test abi_v12
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v12 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v12 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v12/
node --test test/air-render-plan-kernel/abi-v12-bg-conic.test.mjs
```

M488 coverage: Rust `tests/abi_v12.rs` (10 tests): export surface / stride /
offset probes (94/97, header stride 16, stop stride 8, existing strides
untouched, invalid handles); conic header + stop row parity (from angle,
center tokens, percent stops, colors); omitted from angle + repeating kind 6
flags + negative angle wrap + em/rem center units; JS `fixupConicStops`
parity (concrete / length / omitted / clamp); non-conic layers emit no rows
and multi-layer indexes are preserved; empty table without conic layers and
cleared on a failed build; fail-closed on unsupported angle unit / auto stop
unit (feature 7) and non-conic layer (no row); linear (calc) center unit
carries `pxTerm`; module constant consistency. JS
`test/air-render-plan-kernel/abi-v12-bg-conic.test.mjs` (8 tests): historical
feature-off dist structure (46 exports / 43 functions / 0 imports, no abi-v12
exports — never skips); abi-v12 surface (94/97, 0 imports, stride 16, abi
version 3); header + stop parity; omitted angle / repeating flags / negative
wrap; stop fixup parity; only conic layers emit rows + empty/failed-build
clearing; fail-closed feature 7 rejections; multi-layer indexes + linear
center `pxTerm`. Pre-existing base failures (unchanged by M488, present under
any higher feature): `tests/abi_v2.rs
js_encoded_ust1_fixture_decodes_and_resolves` (`ust1-non-canonical-field-mask`)
and the lower-profile export-count arms in `tests/abi_v5.rs` / `abi_v6.rs` /
`abi_v7.rs` / `abi_v8.rs`.

### Provenance (M488, 2026-12-31)

Historical feature-off `dist/audit_render_plan_kernel.wasm` is NOT rebuilt by
M488 (all new code is `cfg(feature = "abi-v12")`): stays **165,908 B**, sha256
`8d1b4e4f0caeb751f4e91f195dccd8268a2a5f006184048038e87bb4c236b597`, 0
imports, 46 exports. A feature-off release rebuild from this tree for sanity
check measured 165,908 B / 46 exports / 0 imports (sha256
`e46c73e9c87b024bf35986bf134f2ccd732a5bc190f4a3014e2242fb1b749983`, differing
only by the embedded worktree path). The `abi-v12` feature-on artifact built
for the JS suite (not committed, no new wasm dist added): **431,131 B**, 0
imports, 97 exports (94 functions), sha256
`eb7308434f4db59fff282e386a82a76e93a28fd450559779a25045d34e908277`, built
with `--offline --locked --release --target wasm32-unknown-unknown --features
abi-v12` from this tree (r1 fix: `fixup_conic_stops` evaluates resolvability
against the mutated `offsets` slice, matching JS `fixupConicStops`). Size /
sha are provenance only — no exact pin is asserted by tests (M429 policy).

## ABI v13 — COMP-1d stateless group paint bounds / outsets (Cargo feature `abi-v13`, M506)

Compiled only under Cargo feature `abi-v13 = ["abi-v12"]` (default off). The
v1 (43/46), abi-v2 (52/55), abi-v3 (55/58), abi-v4 (68/71), abi-v5 (73/76),
abi-v6 (77/80), abi-v7 (80/83), abi-v8 (82/85), abi-v9 (85/88), abi-v10
(88/91), abi-v11 (91/94) and abi-v12 (94/97) artifacts stay unchanged in
behavior; `abi-v13` adds 7 exports (101 functions / 104 exports). Every
existing table stride / offset is untouched and `air_render_abi_version` stays
3. The 7 exports are stateless: no session handle, no thread-local output
table, no caller pointer wrapped in a `Vec` or freed. They port the JS
`src/air-composite/group-layer.mjs` outset / bounds math (`shadowOutsetFor`,
`filterBlurOutset`, `parseShadowOutset`, `filterOutsetsFor`,
`computeDesiredGroupPaintBounds`) into Rust so the group-layer outset / bounds
computation can be retired from the JS hot path (ADR-030 / ADR-032).

### New exports (7)

| Export | Signature | Contract |
| --- | --- | --- |
| `air_render_group_bounds_abi_version` | `() -> u32` | Always `1` (`GROUP_BOUNDS_ABI_VERSION`). |
| `air_render_group_shadow_outset` | `(dx: f32, dy: f32, blur: f32, spread: f32, inset_flag: u32) -> f32` | One shadow layer's paint outset (JS `shadowOutsetFor`). `inset_flag != 0` returns the skip sentinel `-1.0` (`GROUP_BOUNDS_INSET_SENTINEL`: an inset shadow contributes zero outset, JS `parseShadowOutset(..., { boxShadow: true }) === 0`). Non-finite `dx/dy/blur/spread`, or a reach that rounds to a non-finite f32, returns `16384.0` (`GROUP_BOUNDS_MAX_DIMENSION` = JS `GROUP_LAYER_MAX_DIMENSION`). Otherwise `3 * max(0, blur) / 2 + |spread| + hypot(dx, dy)` in f64 with one final f32 rounding (`out_f32`, `-0` canonicalized to `+0`); finite reaches are returned UNCLAMPED. |
| `air_render_group_blur_outset` | `(blur: f32) -> f32` | `blur()` filter reach `3 * max(0, blur) / 2` (JS `filterBlurOutset`) in f64 with one f32 rounding; non-finite input returns `16384.0`. |
| `air_render_group_bounds_in_stride_floats` | `() -> u32` | Input row stride = `8` f32 words (32 B). |
| `air_render_group_bounds_out_stride_floats` | `() -> u32` | Output row stride = `5` f32 words (20 B). |
| `air_render_group_bounds_compute` | `(in_ptr: u32, item_count: u32, out_ptr: u32) -> u32` | Union of the content rect plus child rects / outsets; writes one 5-f32 output row at `out_ptr` and returns a typed status (below). |
| `air_render_group_bounds_max_dimension` | `() -> u32` | `16384` (JS `GROUP_LAYER_MAX_DIMENSION`; the non-finite outset sentinel and the standalone `computeGroupPaintBounds` per-axis cap). |

### Input / output row layout

`in_ptr` points at `item_count` contiguous 8-f32 rows
(`GROUP_BOUNDS_IN_STRIDE_FLOATS`):

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `x` | Rect x (f32) |
| 1 | `y` | Rect y (f32) |
| 2 | `width` | Rect width (f32; `>= 0` required, else row is unreadable) |
| 3 | `height` | Rect height (f32; `>= 0` required, else row is unreadable) |
| 4 | `boxShadowOutset` | Box-shadow outset (f32; from `air_render_group_shadow_outset`, `-1.0` for inset, or the list max) |
| 5 | `textShadowOutset` | Text-shadow outset (f32) |
| 6 | `filterOutset` | Filter outset (f32; `blur()` / `drop-shadow()` max) |
| 7 | `validFlag` | `1.0` = row participates, `0.0` = row skipped; any other value fails closed with status `2` |

Row 0 is the content rect (`contentRect`); rows `1..item_count` are children
(`computeDesiredGroupPaintBounds(contentRect, children)`). `out_ptr` receives
one 5-f32 row (`GROUP_BOUNDS_OUT_STRIDE_FLOATS`):

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | `x` | `floor(minX)` |
| 1 | `y` | `floor(minY)` |
| 2 | `width` | `ceil(maxX) - floor(minX)` |
| 3 | `height` | `ceil(maxY) - floor(minY)` |
| 4 | `flags` | `1.0` (`GROUP_BOUNDS_OUT_FLAG_UNION`, bit 0) when a union rect was produced; `0.0` on every failure path |

### Status codes

| Code | Name | Meaning |
| --- | --- | --- |
| `0` | `GROUP_BOUNDS_STATUS_OK` | Union rect written (`flags = 1`). |
| `1` | `GROUP_BOUNDS_STATUS_EMPTY` | `item_count == 0`, unreadable / degenerate base or union (JS `null`); output row cleared to `0`. |
| `2` | `GROUP_BOUNDS_STATUS_INVALID_ARG` | `item_count > 65536` (`GROUP_BOUNDS_MAX_ITEMS`) or a `validFlag` outside `{0, 1}`; output row cleared to `0`. |
| `11` | `GROUP_BOUNDS_STATUS_OOB` | Null / out-of-bounds input or output span (checked `ptr + len` against wasm linear memory); output cleared when writable. |
| `12` | `GROUP_BOUNDS_STATUS_MISALIGNED` | In-bounds pointer not 4-byte aligned; output cleared when writable (a misaligned output pointer is never written). |

Bounds are checked before alignment (crate convention): a null or
out-of-window pointer always reports `11`, and an in-bounds unaligned pointer
reports `12`.

### Math and fail-closed behavior

- **Outsets** mirror JS `shadowOutsetFor` / `filterBlurOutset` (`blur` clamps
  to `>= 0`, `spread` takes `|spread|`, `hypot(dx, dy)`; all f64, single f32
  rounding). JS `finiteOrZero` reads non-finite geometry as zero reach; the
  kernel ABI widens the JS overflow guard to the f32 input domain: non-finite
  inputs return the `16384` sentinel instead of `0` so a hostile declaration
  cannot poison the union with NaN/Infinity. Finite reaches (including values
  above 16384) are returned UNCLAMPED, matching JS.
- **Union** mirrors JS `computeDesiredGroupPaintBounds` (unclamped): each
  readable child applies every outset column with the JS `grow` guard
  (`!Number.isFinite(g) || g <= 0` -> ignored, so the `-1` inset sentinel and
  `0` are skipped), then the child rect itself unions in. A row whose
  `x/y/width/height` is non-finite or has `width < 0` / `height < 0` is
  unreadable: row 0 yields `EMPTY` (JS `null`), a child row is skipped. The
  union is floored / ceiled to integers and returned UNCLAMPED (there is no
  16384 clamp on the bounds rect — JS `beginGroup` compares the desired rect
  against the effective limit and fails closed with `FBO_EXTENT_EXCEEDS_LIMIT`;
  only the standalone `computeGroupPaintBounds` helper caps per axis). A
  degenerate result (`!(x1 > x0 && y1 > y0)`) or a non-finite / non-f32-finite
  rect yields `EMPTY` with a cleared output row.
- All arithmetic is f64; every stored output word is rounded once to f32
  (`out_f32`, `-0` canonicalized to `+0`).
- No `Vec::from_raw_parts` on caller pointers: input rows are read
  element-wise after span validation and the output row is written
  element-wise; the ABI is stateless (no thread-local tables, no session).

### Export surface / embedding under `abi-v13`

`core_embed::EXPORT_FUNCTION_COUNT` = 101, `WASM_EXPORT_COUNT` = 104,
`EXPORT_FUNCTION_NAMES` / `export_symbols()` include the 7 new names sorted;
cfg splits are 43/46 (default), 52/55 (`abi-v2` only), 55/58 (`abi-v3`
without `abi-v4`), 68/71 (`abi-v4` without `abi-v5`), 73/76 (`abi-v5`
without `abi-v6`), 77/80 (`abi-v6` without `abi-v7`), 80/83 (`abi-v7`
without `abi-v8`), 82/85 (`abi-v8` without `abi-v9`), 85/88 (`abi-v9`
without `abi-v10`), 88/91 (`abi-v10` without `abi-v11`), 91/94 (`abi-v11`
without `abi-v12`), 94/97 (`abi-v12` without `abi-v13`), 101/104 (`abi-v13`).
`crates/audit-core` is NOT touched by M506: enabling
`audit-render-plan-kernel/abi-v13` in a core profile and updating the pinned
core export tables / dist rebuild is a follow-up.

### Build / test (M506)

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v13 --manifest-path crates/audit-render-plan-kernel/Cargo.toml --test abi_v13
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v13 \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
mkdir -p out/abi-v13 && cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v13/
node --test test/air-render-plan-kernel/abi-v13-group-bounds.test.mjs
```

M506 coverage: Rust `tests/abi_v13.rs` (6 tests): export surface / stride /
offset probes (101/104, strides 8/5, abi version 1, max dim 16384, existing
strides untouched); shadow / blur outset parity (JS examples 55 / 7 / 45,
negative blur/spread, fractional f64 rounding, inset `-1.0` sentinel,
non-finite `16384` guard, finite huge unclamped); compute union parity
(floor/ceil, mixed box/text/filter outsets, inset skip, unreadable child
skip, validFlag 0 skip, unclamped 16384 sentinel, non-finite outset guard);
empty / degenerate / fail-closed statuses (`EMPTY` on zero count, NaN base,
negative size, zero-area; `INVALID_ARG` on bad validFlag / count > 65536);
pointer validation (null in/out -> `OOB`, misaligned in/out -> `MISALIGNED`,
misaligned output untouched, off-wasm raw u32 entry -> `OOB`); module
constant consistency. JS
`test/air-render-plan-kernel/abi-v13-group-bounds.test.mjs` (8 tests,
self-contained; historical feature-off dist structure never skips, feature
wasm checks skip unless `out/abi-v13/audit_render_plan_kernel.wasm` or
`AUDIT_ABI_V13_WASM` is present): 46 exports / 43 functions / 0 imports and no
abi-v13 exports in historical dist; abi-v13 surface (101/104, 0 imports,
strides 8/5, abi version 1, max dim 16384); >= 150 outset differential cases
against JS `shadowOutsetFor` / `filterBlurOutset` (rel `<= 1e-5`), inset
sentinel, non-finite `16384`, huge finite unclamped; 120 differential bounds
cases against JS `computeGroupPaintBounds` (mixed children / box-shadow /
text-shadow / blur / drop-shadow / descriptor forms / inset lists, exact
floor/ceil union parity); fractional rects and out-of-parent children;
inset skip, zero children, `item_count == 0` -> `EMPTY` + cleared, unreadable
base; huge / non-finite reach behavior (unclamped desired rect vs JS 16384
standalone cap, grow guard ignores non-finite); hostile inputs (bad
validFlag, count > 65536, null / OOB / misaligned in/out pointers, typed
statuses 1/2/11/12, cleared output, misaligned output untouched, valid call
after failures). Pre-existing base failures (unchanged by M506, present under
any higher feature): `tests/abi_v2.rs
js_encoded_ust1_fixture_decodes_and_resolves` (`ust1-non-canonical-field-mask`)
and the lower-profile export-count arms in `tests/abi_v5.rs` / `abi_v6.rs` /
`abi_v7.rs` / `abi_v8.rs`.

### Provenance (M506, 2026-12-31)

Historical feature-off `dist/audit_render_plan_kernel.wasm` is NOT rebuilt by
M506 (all new code is `cfg(feature = "abi-v13")`): stays **165,908 B**, 0
imports, 46 exports (43 functions). The `abi-v13` feature-on artifact built
for the JS suite is not committed (no new wasm dist added). Size / sha are
provenance only — no exact pin is asserted by tests (M429 policy).
