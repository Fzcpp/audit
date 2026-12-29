# audit-render-plan-kernel — PoC slice ABI, parity boundary and gaps

ADR-030 (重 Rust 轻 JS) first-slice prototype: a standalone Rust crate that
computes a narrow, self-contained part of the render-plan pipeline — paint
order, overflow clip inheritance, BOX + GLYPH item emission and 44-float
instance packing — from StyleRecord v2 paint rows, and produces output that
is byte-identical to the current JS reference on the covered feature set.

No runtime wiring: `src/air-runtime/render-plan.mjs`, `src/air-render/batch.mjs`
and the renderer are untouched. The crate is consumed only by its own Node
parity/ABI tests under `test/air-render-plan-kernel/`.

## Reference JS parity targets

All parity checks compare against the live JS implementation:

- `src/air-runtime/render-plan.mjs`
  - `visit` (:10213), `visitTextNode` (:9995), `paintBoxSurface` (:9013, combined
    background+border path only), `emitItem` (:8055)
  - `classifyChildren` (:6934), `contentClipRect` (:6583), `resolveBoxRadii`
    (:1277), `rectIntersectsClip` (:6165), `toScreenRect` (:6177)
  - `renderPlanItemToInstanceFields` (:10486), `packRenderPlan` (:11011)
- `src/air-contracts/instance-layout.mjs`: `INSTANCE_ATTRIBS` (:41, 44 floats /
  176 B), `writeInstance` (:73)
- `src/air-render/batch.mjs`: `computeBatchesInto` (:4222), `groupInstances`
  (:4367, default options)
- `src/air-contracts/style-record-v2.mjs` (layout words) and
  `src/air-style/style-record-v2-emit.mjs` `STYLE_V2_PAINT_WORD` (:178)

The parity tests (`test/air-render-plan-kernel/parity.test.mjs`) assert:
item rows deep-equal to a projection of JS `plan.items` (all numbers f32-rounded
as the item row stores f32), the instance buffer byte-identical to
`packRenderPlan(...).buffer`, and batch rows deep-equal to
`groupInstances(packed.buffer, packed.instanceCount).batches`.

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
   Words 120..127 must be 0. SideRef words 108..119 non-zero are recorded as
   `side_ref_feature` and fail closed (status 3, feature 1..12, offending node
   id) when the node is painted — element rows and text-node own style rows
   alike. `display:none` defers only the SideRef check for elements; the other
   paint-row validations (non-px border width unit 13, unknown enum 14,
   visibility 15) still fail closed during decode before the subtree is
   pruned.
3. **Box paint** (`paintBoxSurface` combined path, no shadows / gradients /
   images / layers / filters):
   - `borderVisible = borderWidth > 0 && borderStyle != none && borderColor.a > 0`
   - `bgVisible = bgColor.a > 0`; combined BOX item role `background` (or
     `border` when only the border is visible)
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
   aRadiusY). Identity matrix `[1,0,0,1,0,0]`, zero origin slots, `auxHandle =
   -1`, `clipRect` absent => `NO_CLIP [0,0,-1,0]`, UV fallback `[0,0,1,1]`,
   GLYPH stroke => `flags |= 64`, `aExtra [width, 1.5, 0, 0]`,
   `aBorderColor = stroke color`. `-0`/NaN normalize to `+0`, matching
   `Float32Array` store of `Number(v) || 0`.
7. **Batch grouping** (`computeBatchesInto` default options): programKey null,
   textureKey = texOrAtlasPage, gradKey default, scissor null => consecutive
   instances merge while `texturePage` matches. `kind` is NOT a merge key;
   mixed runs report `kind = -1` (JS `_mixKind`). `hasGradient` covers kinds
   2/3/10 and flag bit 256; `hasClipPath` covers flag bit 128.

## wasm ABI

Standalone crate (`[workspace]`, cdylib + rlib, no dependencies), artifact
`dist/audit_render_plan_kernel.wasm`, 0 imports. All exports take/return
u32/f32/pointers; no panics cross FFI (inputs validated before slicing).
Handle table is a thread-local `RefCell<Vec<Option<RenderSession>>>`; handle
0 is invalid; freed handles return `STATUS_INVALID_HANDLE`.

### Constants / status codes

- `air_render_abi_version()` = 1
- Strides: item 72 f32, instance 44 f32, batch 8 u32, node 12 u32,
  style 128 u32, run 16 u32, glyph 20 u32.
- Statuses: 0 OK, 1 INVALID_HANDLE, 2 PROTOCOL_ERROR, 3 UNSUPPORTED_FEATURE,
  4 INVALID_ARGUMENT.
- Unsupported feature codes: 1..12 = SideRef words 108..119 (gradient, shadow,
  transform, clipShape, filter, backdropFilter, bgLayers, gridTracks,
  animations, textExtras, tableStyle, images), 13 = non-px border width unit,
  14 = unknown enum/kind, 15 = visibility hidden/collapse.

### Export list (29 functions; plus `memory`, `__data_end`, `__heap_base`)

- Session lifecycle: `air_render_session_new`, `air_render_session_free`
- Version / strides: `air_render_abi_version`,
  `air_render_item_stride_floats`, `air_render_instance_stride_floats`,
  `air_render_batch_stride_u32`, `air_render_node_stride_u32`,
  `air_render_style_stride_u32`, `air_render_run_stride_u32`,
  `air_render_glyph_stride_u32`
- Input staging: `air_render_input_ensure_capacity`,
  `air_render_input_capacity_u32`, `air_render_set_viewport`,
  `air_render_set_tree`, `air_render_set_styles`, `air_render_set_text`
- Build and outputs: `air_render_build`, `air_render_item_count`,
  `air_render_items_ptr`, `air_render_instance_count`,
  `air_render_instances_ptr`, `air_render_batch_count`,
  `air_render_batches_ptr`
- Status / errors: `air_render_plan_version`, `air_render_last_status`,
  `air_render_unsupported_feature`, `air_render_unsupported_node`,
  `air_render_protocol_error_ptr`, `air_render_protocol_error_len`

### Input staging

- `air_render_input_ensure_capacity(bytes) -> ptr`: grows a persistent u32
  staging buffer capped at 1 GiB, returns a 4-byte-aligned pointer in wasm
  memory, or null (0) when `bytes` exceeds the cap (u64 word math, no wasm32
  wrap). The host must re-create views on `memory.buffer` after every call
  that can grow memory.
- `air_render_input_capacity_u32() -> u32`
- `air_render_set_viewport(h, width, height, dpr, scroll_x, scroll_y) -> u32`
- `air_render_set_tree(h, nodes_ptr, node_words, children_ptr, child_words) -> u32`
- `air_render_set_styles(h, rows_ptr, style_words) -> u32`
- `air_render_set_text(h, runs_ptr, run_words, glyphs_ptr, glyph_words) -> u32`
- `air_render_build(h) -> u32` (clears outputs on any failure; increments
  `plan_version` only on success)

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

### Output tables

- `air_render_item_count(h)`, `air_render_items_ptr(h)` — flat f32 rows, stride
  72; offsets are constants in `src/lib.rs` (`ITEM_OFF_*`) and mirrored in
  `test/air-render-plan-kernel/helpers.mjs`. Fields: kind, role (1 background,
  2 border, 3 glyph), nodeId, rect(4), radius(4), color(4), borderColor(4),
  borderWidth, clip present+rect(4), textureRef (word 67 present flag; raw
  numeric value in word 25), texOrAtlasPage,
  glyphUvs present+4, uvRect present+4, auxHandle, flags, opacity, extra(4),
  borderWidths present+4, aExtra present+4, borderStyle present+code,
  textStroke present+width+color(4), radiusY present+4; 68..71 reserved.
  Matrix is identity in this slice and is not stored.
- `air_render_instance_count(h)`, `air_render_instances_ptr(h)` — f32, stride
  44, direct contract layout for renderer upload.
- `air_render_batch_count(h)`, `air_render_batches_ptr(h)` — u32, stride 8:
  `[first_instance, instance_count, kind (i32, -1 mixed), texture_page (i32
  >= 0), has_gradient (0/1), has_clip_path (0/1), byte_offset, byte_length]`.
  Under the default batch rules (no meta / texture table) consecutive
  instances merge only when `texOrAtlasPage` is equal, so `texture_page` is
  never `-1`; only `kind` reports `-1` for a mixed-kind run.
- `air_render_plan_version(h)`, `air_render_last_status(h)`,
  `air_render_unsupported_feature(h)`, `air_render_unsupported_node(h)`,
  `air_render_protocol_error_ptr(h)` / `air_render_protocol_error_len(h)`
  (static ASCII protocol error code, e.g. `style-record-invalid`,
  `style-row-out-of-range`, `glyph-range-out-of-bounds`,
  `tree-cycle-or-duplicate-child`, `run-rect-non-finite`, `run-chain-cycle`,
  `run-row-out-of-range`).
- Zero-item builds leave the output `Vec`s empty, whose `as_ptr()` is a
  non-null dangling pointer (observed value 4) with count 0: callers must gate
  every read on `air_render_item_count` / `air_render_instance_count` /
  `air_render_batch_count` and must never dereference a pointer whose count is
  0.
- Output pointers are valid until the next mutating call on that session
  (including `air_render_build`) or `air_render_session_free`.

## Gaps / intentionally outside this PoC slice

These are not implemented and must fail closed or be supplied by a later
slice; they are listed so no caller mistakes the prototype for full parity:

- **Plan features**: gradients (legacy and background layers), box/text
  shadows, background images / `TEXTURE_QUAD` / `SVG_QUAD`, object-fit,
  backdrop blur, element filters, group markers (`mixBlendMode` / `isolation`
  / opacity group FBO semantics — opacity always multiplies per item),
  transforms and `transformOrigin` (matrix always identity, origin slots 0),
  clip-path shapes / clip table / clip ancestry, pseudo elements, selection
  highlights, text decorations, ellipsis, text fill / background-clip:text,
  text gradients, text-shadow, style-level `-webkit-text-stroke` (only glyph
  row strokes are supported), animations/transitions sampling, ellipsis.
- **Style inputs**: percent/em/rem/etc. border widths (fail closed with
  feature 13), percentage/raw border radius (numeric px only), `visibility:
  hidden/collapse` (feature 15), SideRef tables (features 1..12), box extras
  fields not present in the 128-word v2 record (mix-blend, isolation,
  clip-path, filter, transform-origin, text-decoration, etc.).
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
  `texturePages`, `gradTable`, `nodeParentIds`, `nodeClipShapes` are not
  produced.
- **Instance/batch prep**: no clip table (`clipRect` only), no gradient table,
  no draw-plan filtering (`createDrawRenderPlan` markers), no shadow/per-side
  instance expansion, no renderer-side canonicalization/repack, no `meta`
  program/texture/scissor resolution (batch keys are the default-options
  subset), no incremental dirty ranges / persistent double-buffer diff (every
  `build` is a full rebuild; `plan_version` is the only change counter).
- **Host boundary**: style resolution, layout, text shaping/rasterization,
  resource mapping, WebGL2 state and composite passes stay in JS/host. The
  adapter that fills the input rows (from StyleRecord v2 + layout rows +
  glyph quads) is not part of this slice; tests construct rows directly. The
  adapter contract: set run flag bit 2 (`has_rect`) only for a finite run
  rect (an absent/unparsable JS `run.rect` clears the bit so the kernel uses
  the glyph-bounds fallback), write `[0,0,1,1]` glyph UVs for glyphs without
  UVs (the kernel reads glyph UVs literally and only falls back on
  non-finite values), and link a node's runs through run word 12
  (`0xffffffff` on the last run).
- **Performance / cold start / bundle accounting**: not measured here
  【未证实待验】; no engineering size budget is claimed for this prototype
  (the wasm artifact size/sha is provenance only).

## Build / test

```bash
cargo test --offline --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cargo build --release --target wasm32-unknown-unknown --offline \
  --manifest-path crates/audit-render-plan-kernel/Cargo.toml
cp crates/audit-render-plan-kernel/target/wasm32-unknown-unknown/release/audit_render_plan_kernel.wasm \
  crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm
node --test test/air-render-plan-kernel/*.test.mjs
```
