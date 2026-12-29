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

No runtime wiring: `src/air-runtime/render-plan.mjs`, `src/air-render/batch.mjs`
and the renderer are untouched. The crate is consumed only by its own Node
parity/ABI tests under `test/air-render-plan-kernel/`.

## Reference JS parity targets

All parity checks compare against the live JS implementation:

- `src/air-runtime/render-plan.mjs`
  - `visit` (:11752), `visitTextNode` (:11534), `paintBoxSurface` (:10553,
    combined background+border path and the legacy single `GRAD_REF` gradient
    path), `emitItem` (:9589)
  - `classifyChildren` (:8377), `contentClipRect` (:8026), `resolveBoxRadii`
    (:1323), `rectIntersectsClip` (:7608), `toScreenRect` (:7620)
  - `normalizeGradient` (:7179), `resolveGradientStopOffsets` (:6588),
    `radialGeometryOf` (:7285) with `parseRadialPosition` (:7229), and
    `createGradientTableBuilder` (:7406, `addStops` / `build`)
  - `renderPlanItemToInstanceFields` (:12025), `packRenderPlan` (:12550)
  - Element transforms: `normalizeMatrix` (:1348),
    `resolveStyleTransformSide` (:1625), `elementLocalTransform` (:9287),
    `layoutBoxResolvedTransform` (:9272), `isPureTranslation` (:9282),
    `resolveTransformPercentMatrix` + `cleanMatrix`
    (`src/air-style/resolver.mjs` :1946 / :2052),
    `normalizeTransformOriginRecord` (:4444), `resolveOriginAxisPx` (:4502),
    `resolveTransformOriginPx` (:4526), and the `aMatLoc1` / `aMatLoc2`
    packing slots (`renderPlanItemToInstanceFields` :12025).
- `src/air-contracts/instance-layout.mjs`: `INSTANCE_ATTRIBS` (:41, 44 floats /
  176 B), `writeInstance` (:73), `RENDER_KIND` (:57)
- `src/air-render/batch.mjs`: `computeBatchesInto` (:4342), `groupInstances`
  (:4503, default options)
- `src/air-contracts/style-record-v2.mjs` (layout words; SideRef words 108..119
  are 1-based row ids, 0 = none) and
  `src/air-style/style-record-v2-emit.mjs` `STYLE_V2_PAINT_WORD` (:178)

The parity tests (`test/air-render-plan-kernel/parity.test.mjs`) assert:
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
   - visibility (word 87 must be 0; hidden/collapse is out of slice),
   - paint colors (words 89..92 background, 93..96 color, 97..100 border),
   - corner radii (words 101..104, numeric px).
   Words 120..127 must be 0. Word 108 is the gradient side-ref id (item 2b)
   and word 110 the transform side-ref id (item 2c); both use the same 0 /
   `0xffffffff` (`AUX_NONE`) = none convention. SideRef words 109 and 111..119
   non-zero are recorded as `side_ref_feature` and fail closed (status 3,
   feature 2 and 4..12, offending node id) when the node is painted — element
   rows and text-node own style rows alike. `display:none` defers only the
   SideRef check for elements; the other paint-row validations (non-px border
   width unit 13, unknown enum 14, visibility 15) still fail closed during
   decode before the subtree is pruned.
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
   layers / images / filters in the v1 slice; shadows and gradient
   backgroundLayers are enabled under Cargo feature `abi-v2`, see "ABI v2"
   below):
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

Standalone crate (`[workspace]`, cdylib + rlib, no dependencies), artifact
`dist/audit_render_plan_kernel.wasm`, 0 imports. All exports take/return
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
  no staged shadow rows or with text-shadow layers (box layers are supported
  under `abi-v2` when shadow rows are staged), 3 = transform ref (word 110)
  without any staged transform rows (pre-slice fail-closed behavior; supported
  when transform rows are staged), 4 = clipShapes ref (word 111) with no
  staged rows / unsupported clip kind, 5 = filter ref (word 112), 6 =
  backdropFilter ref (word 113), 7 = backgroundLayers ref (word 114) with no
  staged rows or an unsupported layer kind/gradient (gradient layers are
  supported under `abi-v2`), 8..12 = SideRef words 115..119 (gridTracks,
  animations, textExtras, tableStyle, images), 13 = non-px border width unit,
  14 = unknown enum/kind, 15 = visibility hidden/collapse.
- Protocol error codes added in v2: `gradient-ref-out-of-range`,
  `gradient-row-invalid`, `gradient-descriptor-invalid`,
  `gradient-stop-range-out-of-bounds`, `gradient-stop-row-invalid`.
- Protocol error codes added in v3: `transform-ref-out-of-range`,
  `transform-row-invalid`, `transform-origin-invalid`,
  `transform-baked-shift-not-translation`.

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
node_id i32, style_row, run_row (0xffffffff = none), kind (0 element / 1 text),
rect_flags (bit0 has_rect), rect x,y,w,h]`. Node 0 is the root (parent -1);
children CSR preserves document order.

Style row (stride 128): StyleRecord v2 as in `src/air-contracts/style-record-v2.mjs`
plus paint words 86..106.

Run row (stride 16): `[rect x,y,w,h, glyph_start, glyph_count,
flags (bit0 has_color, bit1 has_texture, bit2 has_rect), color r,g,b,a,
texture_ref, next_run (u32; 0xffffffff = last run of the node), 0,0,0]`.
Run rows of one text node are linked through `next_run` starting at the
node's `run_row`.

Glyph row (stride 20): `[rect x,y,w,h, uvs u0,v0,u1,v1, color r,g,b,a,
flags (bit0 has_color, bit1 has_texture), texture_ref, stroke_width,
stroke_color r,g,b,a, 0]`.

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
  2 border, 3 glyph, 4 gradient), nodeId, rect(4), radius(4), color(4),
  borderColor(4),
  borderWidth, clip present+rect(4), textureRef (word 67 present flag; raw
  numeric value in word 25), texOrAtlasPage,
  glyphUvs present+4, uvRect present+4, auxHandle, flags, opacity, extra(4),
  borderWidths present+4, aExtra present+4, borderStyle present+code,
  textStroke present+width+color(4), radiusY present+4; 68..71 reserved.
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

- **Plan features**: text shadows (`text-shadow` layers in shadow rows target
  text/combined fail closed feature 2; glyph items carry no `textShadow`
  metadata), repeating background-layer gradients and url/image background
  layers (`backgroundLayers` kinds 3/4, image layers; feature 7), conic
  gradients (kernel gradient rows only carry linear/radial), gradient
  descriptors outside the CSS Images 3 keyword / `px` / `%` grammar (e.g.
  `em`/`rem`/`calc`), `descriptor` strings that are not ASCII, percent/string
  stop positions (adapter-level normalization), background images /
  `TEXTURE_QUAD` / `SVG_QUAD`, object-fit, backdrop blur, element filters,
  group markers (`mixBlendMode` / `isolation` / opacity group FBO semantics —
  opacity always multiplies per item), 3D/perspective transforms or matrix
  decomposition (the transform row carries a 2D affine
  `[a, b, c, d, tx, ty]` only; percent `translate` coefficients resolve
  against the box, other percentage units stay adapter-normalized),
  `transform-origin` supplied without any transform side row (the kernel only
  reads origins through word 110 rows; see item 2c), clip-path shapes / clip
  table outside the `abi-v2` slice (legacy inputs carry no clip-shape rows so
  word 111 keeps its pre-slice feature 4 failure; under `abi-v2` table 3
  clipShapes resolve into the clip table — see Consumption; rectangular clips
  remain per-instance `aClipRect` like JS), pseudo elements, selection highlights, text decorations, ellipsis, text
  fill / background-clip:text, text gradients, style-level
  `-webkit-text-stroke` (only glyph row strokes are supported),
  animations/transitions sampling, ellipsis.
- **Style inputs**: percent/em/rem/etc. border widths (fail closed with
  feature 13), percentage/raw border radius (numeric px only), `visibility:
  hidden/collapse` (feature 15), SideRef tables 112/113 and 115..119 (features
  5/6 and 8..12; under `abi-v2` words 108 gradient, 109 shadow, 110 transform,
  111 clipShapes and 114 backgroundLayers are consumed), box extras fields
  not present in the 128-word v2 record (mix-blend, isolation, clip-path,
  filter, transform-origin tokens, text-decoration, etc.).
  Gradient refs: inline gradient objects are adapter-interned rows; the
  kernel's `auxHandle` is the resolver handle (`word 108 - 1`), not `-1`.
  Transform refs: transform records are adapter-interned transform rows
  (word 110 = row id + 1); `transform-origin` must be carried in that row.
  Shadow refs: box-shadow rows are adapter-interned UST1 shadow rows (word 109
  = row id + 1); text-shadow layers are outside the slice (feature 2).
  Background layer refs: UST1 backgroundLayers rows (word 114 = row id + 1)
  support non-repeating gradient layers only; url/image/color/text layers
  fail closed feature 7.
- **Text**: text-only runs without glyphs emit nothing; `textRuns`,
  `textDecorations`, `selectionHighlights` mirrors are not produced; run text
  string is not carried; inherited style-level text stroke and run-level
  stroke are not modelled (only per-glyph stroke row field); a text node's own
  style row with `display:none` does not prune the text (JS `visitTextNode`
  never checks display on text nodes — pruning happens on the element
  ancestor). Multi-run text nodes are carried as a `next_run` chain of run
  rows; fields with no row slot (run text, run textStroke, run decorations,
  selection, ellipsis) remain outside the slice.
- **Mirrors/metadata**: `boxes`, `textRuns`, `images`, `backdropBlurs`,
  `filters`, `groups`, `backgroundLayers`, `backgroundClipText`,
  `texturePages`, `nodeParentIds`, `nodeClipShapes` are not produced; the
  gradient table IS produced (`air_render_grad_table_*`) and the per-item
  transform matrix/origin table IS produced (`air_render_item_matrices_ptr`,
  mirroring `aMatLoc1` / `aMatLoc2`), while `boxes`
  mirrors and `plan.gradTable` metadata beyond data/width/stopCount/usedTexels/
  version (e.g. builder reuse across frames) are not modelled.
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

`Cargo.toml` declares `crate-type = ["cdylib", "rlib"]`. The standalone
`dist/audit_render_plan_kernel.wasm` remains the canonical single-kernel
artifact; `crates/audit-core` (or another embedding cdylib) instead depends on
this crate as a path/rlib dependency and calls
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
  `EXPORT_FUNCTION_COUNT = 43`, `WASM_EXPORT_COUNT = 46`,
  `WASM_IMPORT_COUNT = 0`, `NON_FUNCTION_EXPORT_NAMES`, sorted
  `EXPORT_FUNCTION_NAMES`, `export_symbols() -> [ExportSymbol; 43]`, and
  `init() -> u32` (idempotent, allocation-free, returns `STATUS_OK`, does not
  clear live sessions on the calling thread). `core_embed` is not itself a
  wasm export.
- `tests/core_embed.rs` covers the embed API, validates `init()` against live
  ABI sessions/staging, checks no extra `#[no_mangle]` / `#[export_name]`
  exists in `src/`, and parses the committed wasm to assert 0 imports /
  46 exports (43 functions matching `EXPORT_FUNCTION_NAMES` + `memory` +
  `__data_end` / `__heap_base`).

## Build / test

```bash
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --release --target wasm32-unknown-unknown --offline --locked \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm \
  crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm
node --test test/air-render-plan-kernel/*.test.mjs
```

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

Provenance (M127, 2026-12-29): committed `dist/audit_render_plan_kernel.wasm`
is 122,163 B, sha256
`af59047f9c4bc17e5500a19027497095d0122653c1eb88cc2f9c17977e2a2056`, 0 imports,
43 function exports + `memory` / `__data_end` / `__heap_base` (46 exports); three
fresh `CARGO_TARGET_DIR` offline `--locked` release rebuilds were byte-identical
to the committed artifact (same sha256; size/sha are provenance only — no exact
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
committed feature-off `dist/audit_render_plan_kernel.wasm` was rebuilt by M210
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
namespace keeps `air_render_abi_version() == 3` and adds 7 exports
(`CAP_RENDER_EXT` 0x800 in the core cutover), 50 functions / 53 exports total:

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
  `draw_i -> source item row index` (length `draw_item_count`). The slice
  emits no filter/backdrop/group composite markers (those families stay
  fail-closed), so the map is the identity over all item rows.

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
  Each box/gradient item emitted by the element carries the resolved shape;
  at the end of a successful build shapes are interned in item order (deduped
  by normalized geometry) into the clip table payload matching
  `ClipShapeTableBuilder.addShape`: row texel 0 = `[kind, fillRule,
  pointCount, 0]` (kind 1 polygon / 2 inset / 3 circle / 4 ellipse; fillRule
  1 evenodd else 0), polygon vertices at texel `1 + 2i` with paired texel
  zeroed, inset rect at texel 1, horizontal radii texel 2, vertical radii
  texel 3, circle `[cx, cy, r, 0]` / ellipse `[cx, cy, rx, ry]` at texel 1,
  unused columns zero. The owning items get `auxHandle = slot` (overwriting
  the gradient row handle like `packRenderPlan`) and `INSTANCE_FLAGS.CLIP_PATH`
  (bit 7 = 128), so instance `aParams.z/w` and batch `has_clip_path` follow.
- **Unported families fail closed with existing codes**: filters/backdropFilters
  (words 112/113 -> features 5/6), gridTracks (115 -> 8), animations (116 -> 9),
  textExtras (117 -> 10), tableStyles (118 -> 11), images (119 -> 12), with the
  offending node id in `unsupported_node`. Word 109 (shadows) and word 114
  (backgroundLayers) are consumed under `abi-v2` (see the two bullets above)
  and keep their pre-slice fail-closed codes (2 / 7) when the referenced UST1
  table is empty or no side tables are staged. Text-node own style rows ignore
  word 114 (like word 111 and word 108, JS `visitTextNode` never reads them);
  a distinct own style row with word 109 validates the shadow row (box layers
  are ignored for glyphs; text-shadow layers fail closed feature 2).
- **Shadows (table 1, word 109)**: a 1-based shadow row id resolves through
  `resolve_ust1_shadow` mirroring `v2ShadowLayerSplit` + `normalizeShadowLayers`:
  target 1 (`box`) uses every layer, target 2 (`text`) and target 3 (`combined`)
  carry text layers and fail closed as `STATUS_UNSUPPORTED_FEATURE` feature 2
  (text-shadow glyph metadata is outside the 72-float item row); an inconsistent
  combined row (`boxLayers`/`textLayers` counts) is a protocol error
  `shadow-row-invalid`. Each box layer decodes `offsetX`/`offsetY`/`blur`
  (clamped `>= 0`)/`spread`/`color` (clamped 0..1, fallback `[0,0,0,0.5]` on
  non-finite)/`inset`. Emission mirrors JS `paintBoxSurface`:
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
  `legacyBackgroundLayersFromV2Row` + `normalizeLayerGradient`. Only kind 2
  (`gradient`) layers whose `gradientRef` resolves to a supported
  non-repeating linear / default-geometry radial gradient are in slice;
  image/url layers (need the host resource map + texture pages), color/text
  layer kinds (not decoded by the JS v2 row decoder), repeating layer
  gradients, conic gradients and non-default radial geometry fail closed as
  `STATUS_UNSUPPORTED_FEATURE` feature 7. Stop offsets follow
  `normalizeLayerGradient`: percent(2) -> value/100; px(1) length stops scale
  by `1 / linearGradientLineLength(angle, w, h)` (`|w*sin| + |h*cos|` at the
  gradient angle) for linear gradients or by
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
`background-layers-ref-out-of-range`.

Build / verify commands:

```
cargo test --offline --locked --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo test --offline --locked --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --offline --locked --release --target wasm32-unknown-unknown --features abi-v2 --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm out/abi-v2/
node --test test/air-render-plan-kernel/abi-v2.test.mjs test/air-render-plan-kernel/abi-v2-shadows-bg.test.mjs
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
