//! Audit render-plan PoC kernel (ADR-030 first slice).
//!
//! A narrow, self-contained Rust slice of the JS render-plan pipeline:
//! boxes + text glyphs + legacy single gradients from StyleRecord v2 paint
//! rows plus transform side rows. It covers
//! - tree traversal in CSS paint order (z-index sibling ordering),
//! - overflow clip inheritance (with the M710 root/body degenerate-clip rescue),
//! - BOX (background / border, solid / dashed / dotted, per-side widths),
//!   legacy single `GRAD_REF` gradient (linear / radial, stop normalization,
//!   radial descriptor geometry, `uGradTable` interning) and GLYPH item
//!   emission matching `src/air-runtime/render-plan.mjs` `emitItem`,
//! - element transform matrices (StyleRecord v2 word 110 side ref): percent
//!   translate resolution, `transform-origin` px resolution, the M947
//!   layout-baked pure-translation shift and the item matrix / origin output
//!   table,
//! - instance packing to the 44-float `INSTANCE_ATTRIBS` contract matching
//!   `renderPlanItemToInstanceFields` + `writeInstance` (including
//!   `aMatLoc1` / `aMatLoc2`),
//! - default-options batch grouping matching `groupInstances` /
//!   `computeBatchesInto`.
//!
//! Everything outside that slice (shadows, multi-layer background gradients,
//! images, filters, backdrop, groups, clip-path shapes / clip table,
//! animation/transition sampling) is intentionally out of scope; input rows
//! carrying the remaining SideRef words 109..119 (110 is the transform ref)
//! fail closed with status `STATUS_UNSUPPORTED_FEATURE`. See `ABI.md` for the
//! full input/output layout and the gap list.
//!
//! M268 S2c adds text decoration (underline/overline/line-through, solid /
//! double / dotted / dashed / wavy bars), selection highlights, ellipsis
//! truncation (staged ellipsis glyph descriptor) and background-clip:text
//! gradient fill: descriptor rows appended to the styles table carry the
//! records (magic 0x53430000 | kind), the text node rect_flags bits 8..31 hold
//! the TEXT_PAINT id, run row words 13/14 hold decoration / ellipsis ids and
//! item row word 70 carries the S2c text metadata bitfield (role 9
//! text-decoration, role 10 selection). No export is added and no stride
//! changes; feature code 29 covers oversized text-gradient stop lists.
//!
//! M258 adds pseudo-element support for tree node kind 2 (`::before` /
//! `::after`): pseudo nodes join their origin element's children CSR (so the
//! existing z-index / document-order sort matches JS `orderPaintEntries`),
//! carry the pseudo box rect or fall back to the origin layout rect, reuse the
//! element box paint path (background / border / gradient / shadow / clip
//! shape / filters / backdrop / backgroundLayers) with the pseudo style row,
//! emit pseudo content glyph runs through the existing run/glyph rows (with
//! the pseudo local matrix) or the `pseudo-content` placeholder BOX item
//! (role code 8) when no glyph paints, and expose pseudo code / placeholder
//! markers in item row words 68 / 69. Unsupported pseudo subcases
//! (decoration, selection, background-clip:text text gradients, non-px
//! padding for the content box) fail closed with feature codes 25..28.
//!
//! M346 KG-vis adds StyleRecord v2 word 87 `visibility` support on every
//! feature profile (no export or stride change): word 87 decodes as the
//! `VISIBILITY` enum (0 visible, 1 hidden, 2 collapse; > 2 fails closed as
//! `FEATURE_UNKNOWN_ENUM`). A hidden element skips its own paint (and the
//! paint-only resolutions: gradient, transform, backgroundLayers, filters,
//! backdropFilters, images; paint-only SideRef words 112/113/114/119 also stop
//! failing closed) while still walking children with the hidden element's
//! content clip, accumulated opacity and inherited text-shadow / textExtras /
//! clip-shape context (mirroring JS `visit`), so explicit `visibility: visible`
//! descendants paint. Hidden text nodes and hidden pseudo nodes return early
//! before their side-ref / run resolution (mirroring JS `visitTextNode` /
//! `visitPseudo`). `display:none` still prunes the subtree first after style
//! decode. Feature code 15 (`FEATURE_VISIBILITY`) is retired / reserved.
//!
//! Cargo feature `abi-v2` (default off, M199 §3 Phase 4) adds 7 exports
//! without changing the v1 43-export surface: `air_render_set_side_tables`
//! decodes a non-canonical UST1 v1 stream (12 tables + pool) and wires the
//! transforms / gradients / clipShapes tables into the plan, plus the clip
//! table (`air_render_clip_table_*`) and draw map (`air_render_draw_item_*`)
//! outputs. M210 (Phase 4b) also consumes the shadows (word 109, box-shadow
//! layers) and backgroundLayers (word 114, gradient layers) side tables.
//! M231 (Phase 4b next families) adds 2 exports
//! (`air_render_text_shadow_count` / `air_render_text_shadow_ptr`, 52
//! functions / 55 exports total with `abi-v2` on) and consumes filters /
//! backdropFilters (words 112/113, composite items for blur + exact-identity
//! chains), text-shadow targets 2/3 (text-shadow output table), textExtras
//! (word 117, glyph stroke/fill fallback) and the repeating backgroundLayers
//! single-item branches; unsupported filter functions, color-matrix filter
//! steps, conic/image/color/tiled/clipped background layers and opacity<1
//! filter isolation stay typed fail-closed (features 16..24). Words 115/116/
//! 118/119 and the remaining sub-families listed in `ABI.md` stay
//! fail-closed. `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v3 = ["abi-v2"]` (default off, M243) adds 3 handoff
//! segment consumer exports (55 functions / 58 exports with `abi-v3` on;
//! the 52/55 `abi-v2` surface stays unchanged): the render kernel resolves
//! `audit-arena` handoff segments (`STYLE_ROWS`, `STYLE_UST1`,
//! `LAYOUT_TREE_LINKS` + `LAYOUT_CHILDREN`) and copies them once into the
//! session without a JS round-trip or staging `Vec`. Under `abi-v3` the
//! StyleRecord v2 decoder also accepts schema rev 1 (words 120..125; rev >= 2
//! and reserved words 126/127 fail closed). `air_render_abi_version` stays 3
//! (handoff availability is a capability bit in the core ABI v3 profile).
//!
//! Cargo feature `abi-v4 = ["abi-v3"]` (default off, M297) adds the S2e
//! filters / groups slice (68 functions / 71 exports with `abi-v4` on; the
//! 43/46, 52/55 and 55/58 lower-profile surfaces stay unchanged):
//! `air_render_set_blend` (per-node-row `[blendCode, isolationCode]` input
//! staging), full filter/backdrop state resolution (drop-shadow / url /
//! non-identity color steps, 8-step truncation, opacity alpha fold, backdrop
//! RSS ignoring non-blur steps), group boundary markers (kind 9 LAYER_QUAD,
//! new role codes 11 group-open / 12 group-close), the group table
//! (`air_render_group_*`), the filter-state descriptor tables
//! (`air_render_filter_state_*`, `air_render_filter_step_*`,
//! `air_render_filter_function_*`) and draw-map exclusion of the markers.
//! Item row stride stays 72 f32; words 70/71 stay untouched. `air_render_abi_version`
//! stays 3 (abi-v4 is an additive, feature-gated export surface).
//!
//! Cargo feature `abi-v5 = ["abi-v4"]` (default off, M335) adds the S2d
//! images / inline-SVG / `object-fit` / background `url()` layer slice on top
//! of the `abi-v4` surface (73 functions / 76 exports with `abi-v5` on; the
//! 43/46, 52/55, 55/58 and 68/71 lower-profile surfaces stay unchanged):
//! `air_render_set_resources` + `air_render_resource_stride_u32` (16-u32-word
//! resource input table keyed by UST1 `StringId` and `(node_id, quad_kind)`),
//! StyleRecord v2 word 119 `ImagesRow` decode (object-fit / object-position),
//! `TEXTURE_QUAD` (kind 4) emission for legacy background images (role 13),
//! IMG nodes (role 14) and inline SVG nodes (role 15, subtree suppressed),
//! backgroundLayers url layers in reverse layer order, and the image-item
//! descriptor table (`air_render_image_item_*`, stride 12 f32). Item row
//! stride stays 72 f32 and words 70/71 stay as defined above; role codes
//! 13/14/15 append to the M268 / M297 roles 9..12. `air_render_abi_version`
//! stays 3.
//!
//! Cargo feature `abi-v6 = ["abi-v5"]` (default off, M378) adds the S2f
//! conic / repeating / unit-context slice on top of the `abi-v5` surface
//! (77 functions / 80 exports with `abi-v6` on; the 43/46, 52/55, 55/58,
//! 68/71 and 73/76 lower-profile surfaces stay unchanged): conic gradients
//! (UST1 kinds 3 / 6) emit `KIND_CONIC_GRAD` (10) items with
//! `extra = [fromAngleDeg, centerX, centerY, 0]` and `uvRect = [stopBase,
//! stopCount, 0, 0]`; repeating backgroundLayers tiled (feature 22) and
//! clipped cycle-window (feature 23) layers are implemented (features 19 /
//! 22 / 23 retired); layer stop lengths resolve em / rem / vw / vh through
//! the element font size, session root font size and viewport
//! (`air_render_set_context`, `air_render_set_viewport`); and the
//! background-layer info table (`air_render_bg_layer_info_*`, stride 12 f32)
//! reports per-item mirror metadata. Item row stride stays 72 f32 and words
//! 70/71 stay untouched. `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v7 = ["abi-v6"]` (default off, M381) adds the S2i
//! Stage B kernel-side instance expansion + per-item instance-range output
//! table (80 functions / 83 exports with `abi-v7` on; the 43/46, 52/55,
//! 55/58, 68/71, 73/76 and 77/80 lower-profile surfaces stay unchanged):
//! `air_render_item_instance_range_count` / `_ptr` / `_stride_u32` (u32
//! stride 2 rows `[instanceStart, instanceCount]`, one row per item row,
//! contiguous, `sum(count) == air_render_instance_count`, cleared on a
//! failed build). The kernel expands the live kernel-mode families itself —
//! glyph text-shadow halo taps (24-tap Gaussian splat), glyph stroke split
//! (`[hollow, fill]`), per-side solid border strips (`[fill, top, bottom,
//! left, right]`) and glyph text-gradient fill with gradient-table stop
//! append — so `air_render_instance_count` can exceed `air_render_item_count`
//! and batches are computed over the expanded stream; `air_render_item_count`,
//! item rows, item matrices, the draw map and every non-expanded profile stay
//! byte-identical. Item row stride stays 72 f32 and words 70/71 stay
//! untouched. `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v8 = ["abi-v7"]` (default off, M390 GEOM-1) adds the
//! first clip-path resolution slice (82 functions / 85 exports with `abi-v8`
//! on; the 43/46, 52/55, 55/58, 68/71, 73/76, 77/80 and 80/83 lower-profile
//! surfaces stay unchanged): UST1 clipShapes kinds 5 (`rect()`) / 6
//! (`xywh()`) resolve to the same `ResolvedClipShape::Inset` geometry as
//! `inset()` with the CSS Shapes kind rules (rect clamps crossed edges to
//! zero extent, xywh fails closed on a negative extent); clip length units
//! em(3) / rem(4) / vw(5) / vh(6) / ch(9) resolve through the element font
//! size (style words 75/76), the session root font size
//! (`air_render_set_context`) and the session viewport
//! (`air_render_set_viewport`); and the per-node clip reference box /
//! border / padding insets staged through `air_render_set_clip_refbox`
//! (stride 16 u32 words, `air_render_clip_refbox_stride_u32`) replace the
//! row's stored `refBox` for the border-box / padding-box / content-box
//! reference boxes (fill-box / stroke-box keep failing closed as feature 4).
//! Item row stride stays 72 f32, words 70/71 stay untouched, and
//! `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v9 = ["abi-v8"]` (default off, M415 COMP-1 phase 2)
//! adds the composed filter-matrix table (85 functions / 88 exports with
//! `abi-v9` on; the 43/46, 52/55, 55/58, 68/71, 73/76, 77/80, 80/83 and 82/85
//! lower-profile surfaces stay unchanged): for every filter-state descriptor
//! row the kernel composes the 3x3 colour matrix and 3-element offset from
//! the resolved filter step tables with the same f64 formulas as JS
//! `filterMatrixFor` / `composeFilterMatrices` (`src/air-composite/filters.mjs`)
//! and emits one 20-float row `[itemIndex, matrix 9, offset 3, alpha, blurPx,
//! flags, reserved x4]` exposed through `air_render_filter_matrix_count` /
//! `_ptr` / `_stride_floats`. Values are computed in f64 and stored once as
//! f32 (per-entry relative rounding bound 2^-24, absolute parity vs the JS
//! f64 oracle asserted within 1e-6). Existing table strides / offsets are
//! untouched and `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v10 = ["abi-v9"]` (default off, M424 GEOM-2 G2-b) adds
//! the background-layer geometry slice (88 functions / 91 exports with
//! `abi-v10` on; the 43/46, 52/55, 55/58, 68/71, 73/76, 77/80, 80/83, 82/85
//! and 85/88 lower-profile surfaces stay unchanged): for every UST1
//! `backgroundLayers` layer the kernel consumes the per-layer geometry fields
//! (`size_kind`, `size_x`, `size_y`, `position_x`, `position_y`, `repeat_x`,
//! `repeat_y`, `clip`, `origin`) plus the node border / padding insets (style
//! words 35..42 / 27..34, px-only — a non-px padding unit fails closed as
//! feature 30 `FEATURE_BG_GEOMETRY_PADDING_UNIT`) and the image layer natural
//! size (`ResourceTable.natural`), resolves the positioning area, positioned
//! image rect and per-tile rects with the same math as JS
//! `resolveLayerTileRects` / `resolveLayerImageGeometry`
//! (`src/air-assembly/background-geometry.mjs`) over the shared gradient
//! context / viewport, and emits per-tile geometry rows through
//! `air_render_bg_geometry_count` / `_ptr` / `_stride_floats` (stride 24 f32:
//! `[nodeId, layerIndex, layerCount, tileIndex, tileCount, layerKind,
//! sizeKind, repeatX, repeatY, clip, origin, flags, tileRect x/y/w/h,
//! areaRect x/y/w/h, imageRect x/y/w/h]`). Existing table strides / offsets
//! are untouched and `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v11 = ["abi-v10"]` (default off, M478 COMP-1a) adds the
//! per-step filter-matrix table (91 functions / 94 exports with `abi-v11` on;
//! the 43/46, 52/55, 55/58, 68/71, 73/76, 77/80, 80/83, 82/85, 85/88 and
//! 88/91 lower-profile surfaces stay unchanged): alongside the 4-float
//! filter-step table (`[itemIndex, stepIndex, kind, value]`) the kernel emits
//! one 16-float row per resolved colour-matrix filter step with that step's
//! own 3x3 colour matrix + 3-element offset (computed with the same f64
//! `filter_step_matrix` math as JS `filterMatrixFor`,
//! `src/air-composite/filters.mjs`): `[itemIndex, stepIndex, matrix 9,
//! offset 3, reserved x2]`, exposed through
//! `air_render_filter_step_matrix_count` / `_ptr` / `_stride_floats`. Rows
//! are in the same order as the filter-step table (one row per step row, same
//! `itemIndex` / `stepIndex`). Existing table strides / offsets are untouched
//! and `air_render_abi_version` stays 3.
//!
//! Cargo feature `abi-v12 = ["abi-v11"]` (default off, M488 COMP-1b) adds the
//! conic procedural-params table (94 functions / 97 exports with `abi-v12` on;
//! the 43/46, 52/55, 55/58, 68/71, 73/76, 77/80, 80/83, 82/85, 85/88, 88/91
//! and 91/94 lower-profile surfaces stay unchanged): for every conic
//! `backgroundLayers` layer (UST1 gradient kinds 3 / 6) the kernel computes
//! the JS `conicProceduralParams` shape from the staged `backgroundLayers` /
//! `gradients` side tables — one 16-float header row
//! `[nodeId, layerIndex, layerCount, gradientKind, flags, fromAngleDeg,
//! angleDeg, centerX unit/value/pxTerm/0, centerY unit/value/pxTerm/0,
//! stopCount]` plus `stopCount` 8-float stop rows
//! `[offset, r, g, b, a, flags, 0, 0]` — exposed through
//! `air_render_bg_conic_count` / `_ptr` / `_stride_floats` (header stride 16
//! f32). Stops mirror JS `fixupConicStops` (percent offsets fold to /100,
//! length stops stay unresolved, omitted runs spread, offsets clamp
//! non-decreasing); values are computed in f64 and rounded once to f32.
//! Existing table strides / offsets are untouched and
//! `air_render_abi_version` stays 3.

pub mod core_embed;
pub mod gradient;
pub mod pack;
pub mod plan;
pub mod session;
pub mod style;
pub mod transform;
pub mod wasm_abi;
#[cfg(feature = "abi-v2")]
pub mod side_tables;
#[cfg(feature = "abi-v5")]
pub mod s2d;
#[cfg(feature = "abi-v6")]
pub mod s2f;
#[cfg(feature = "abi-v7")]
pub mod s2i;
#[cfg(feature = "abi-v10")]
pub mod bg_geometry;
#[cfg(feature = "abi-v12")]
pub mod bg_conic;
#[cfg(feature = "abi-v13")]
pub mod group_bounds;
#[cfg(feature = "abi-v2")]
pub use side_tables::{
    FILTER_KIND_BLUR, FILTER_KIND_BRIGHTNESS, FILTER_KIND_CONTRAST, FILTER_KIND_DROP_SHADOW,
    FILTER_KIND_GRAYSCALE, FILTER_KIND_HUE_ROTATE, FILTER_KIND_INVERT, FILTER_KIND_OPACITY,
    FILTER_KIND_SATURATE, FILTER_KIND_SEPIA, FILTER_KIND_URL,
};

/// ABI v3: additive transform slice (transform side rows, item matrix /
/// origin output table) on top of v2 (legacy single-gradient `GRAD_REF` slice)
/// and v1 (boxes + glyphs + instance packing + default batch grouping).
pub const AIR_RENDER_ABI_VERSION: u32 = 3;

/// Flat output item row stride in f32 words (288 B).
pub const ITEM_STRIDE_FLOATS: usize = 72;
/// Instance stride from `src/air-contracts/instance-layout.mjs`.
pub const INSTANCE_STRIDE_FLOATS: usize = 44;
pub const INSTANCE_STRIDE_BYTES: u32 = 176;
/// Batch output row stride in u32 words (32 B).
pub const BATCH_STRIDE_U32: usize = 8;
/// Per-item instance-range output row stride in u32 words (`[instanceStart,
/// instanceCount]`; feature `abi-v7`).
#[cfg(feature = "abi-v7")]
pub const ITEM_INSTANCE_RANGE_STRIDE_U32: usize = crate::s2i::ITEM_INSTANCE_RANGE_STRIDE_U32;
/// Per-node clip reference box / insets input row stride in u32 words
/// (feature `abi-v8`): `[kind, borderBox x/y/w/h, border insets t/r/b/l,
/// padding insets t/r/b/l, reserved x3]`.
#[cfg(feature = "abi-v8")]
pub const CLIP_REFBOX_STRIDE_U32: usize = crate::side_tables::CLIP_REFBOX_STRIDE_U32;

/// Background-layer geometry output table row stride in f32 words (96 B,
/// feature `abi-v10`): `[nodeId, layerIndex, layerCount, tileIndex,
/// tileCount, layerKind, sizeKind, repeatX, repeatY, clip, origin, flags,
/// tileRect x/y/w/h, areaRect x/y/w/h, imageRect x/y/w/h]`.
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_STRIDE_FLOATS: usize = crate::bg_geometry::BG_GEOMETRY_STRIDE_FLOATS;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_NODE_ID: usize = crate::bg_geometry::BG_GEOMETRY_OFF_NODE_ID;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_LAYER_INDEX: usize = crate::bg_geometry::BG_GEOMETRY_OFF_LAYER_INDEX;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_LAYER_COUNT: usize = crate::bg_geometry::BG_GEOMETRY_OFF_LAYER_COUNT;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_TILE_INDEX: usize = crate::bg_geometry::BG_GEOMETRY_OFF_TILE_INDEX;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_TILE_COUNT: usize = crate::bg_geometry::BG_GEOMETRY_OFF_TILE_COUNT;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_LAYER_KIND: usize = crate::bg_geometry::BG_GEOMETRY_OFF_LAYER_KIND;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_SIZE_KIND: usize = crate::bg_geometry::BG_GEOMETRY_OFF_SIZE_KIND;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_REPEAT_X: usize = crate::bg_geometry::BG_GEOMETRY_OFF_REPEAT_X;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_REPEAT_Y: usize = crate::bg_geometry::BG_GEOMETRY_OFF_REPEAT_Y;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_CLIP: usize = crate::bg_geometry::BG_GEOMETRY_OFF_CLIP;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_ORIGIN: usize = crate::bg_geometry::BG_GEOMETRY_OFF_ORIGIN;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_FLAGS: usize = crate::bg_geometry::BG_GEOMETRY_OFF_FLAGS;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_TILE_RECT: usize = crate::bg_geometry::BG_GEOMETRY_OFF_TILE_RECT;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_AREA_RECT: usize = crate::bg_geometry::BG_GEOMETRY_OFF_AREA_RECT;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_OFF_IMAGE_RECT: usize = crate::bg_geometry::BG_GEOMETRY_OFF_IMAGE_RECT;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_FLAG_KEEP_LEGACY: u32 = crate::bg_geometry::BG_GEOMETRY_FLAG_KEEP_LEGACY;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_FLAG_EMPTY: u32 = crate::bg_geometry::BG_GEOMETRY_FLAG_EMPTY;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_FLAG_TILE_BUDGET: u32 = crate::bg_geometry::BG_GEOMETRY_FLAG_TILE_BUDGET;
#[cfg(feature = "abi-v10")]
pub const BG_GEOMETRY_FLAG_CLIP_TEXT: u32 = crate::bg_geometry::BG_GEOMETRY_FLAG_CLIP_TEXT;
#[cfg(feature = "abi-v10")]
pub const MAX_BACKGROUND_TILES: usize = crate::bg_geometry::MAX_BACKGROUND_TILES;

/// Conic procedural-params header row stride in f32 words (64 B, feature
/// `abi-v12`): `[nodeId, layerIndex, layerCount, gradientKind, flags,
/// fromAngleDeg, angleDeg, centerX unit/value/pxTerm/0, centerY
/// unit/value/pxTerm/0, stopCount]`, followed by `stopCount` 8-float stop
/// rows `[offset, r, g, b, a, flags, 0, 0]`.
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STRIDE_FLOATS: usize = crate::bg_conic::BG_CONIC_STRIDE_FLOATS;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_NODE_ID: usize = crate::bg_conic::BG_CONIC_OFF_NODE_ID;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_LAYER_INDEX: usize = crate::bg_conic::BG_CONIC_OFF_LAYER_INDEX;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_LAYER_COUNT: usize = crate::bg_conic::BG_CONIC_OFF_LAYER_COUNT;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_KIND: usize = crate::bg_conic::BG_CONIC_OFF_KIND;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_FLAGS: usize = crate::bg_conic::BG_CONIC_OFF_FLAGS;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_FROM_ANGLE_DEG: usize = crate::bg_conic::BG_CONIC_OFF_FROM_ANGLE_DEG;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_ANGLE_DEG: usize = crate::bg_conic::BG_CONIC_OFF_ANGLE_DEG;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_CENTER_X: usize = crate::bg_conic::BG_CONIC_OFF_CENTER_X;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_CENTER_Y: usize = crate::bg_conic::BG_CONIC_OFF_CENTER_Y;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_OFF_STOP_COUNT: usize = crate::bg_conic::BG_CONIC_OFF_STOP_COUNT;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STOP_STRIDE_FLOATS: usize = crate::bg_conic::BG_CONIC_STOP_STRIDE_FLOATS;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STOP_OFF_OFFSET: usize = crate::bg_conic::BG_CONIC_STOP_OFF_OFFSET;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STOP_OFF_COLOR: usize = crate::bg_conic::BG_CONIC_STOP_OFF_COLOR;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STOP_OFF_FLAGS: usize = crate::bg_conic::BG_CONIC_STOP_OFF_FLAGS;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_FLAG_REPEATING: u32 = crate::bg_conic::BG_CONIC_FLAG_REPEATING;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_FLAG_FROM_ANGLE_NULL: u32 = crate::bg_conic::BG_CONIC_FLAG_FROM_ANGLE_NULL;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_FLAG_CENTER_X_FALLBACK: u32 = crate::bg_conic::BG_CONIC_FLAG_CENTER_X_FALLBACK;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_FLAG_CENTER_Y_FALLBACK: u32 = crate::bg_conic::BG_CONIC_FLAG_CENTER_Y_FALLBACK;
#[cfg(feature = "abi-v12")]
pub const BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED: u32 =
    crate::bg_conic::BG_CONIC_STOP_FLAG_OFFSET_UNRESOLVED;

/// Group paint bounds / outset ABI version (`air_render_group_bounds_abi_version`,
/// feature `abi-v13`).
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_ABI_VERSION: u32 = crate::group_bounds::GROUP_BOUNDS_ABI_VERSION;
/// Group bounds input row stride in f32 words (8, feature `abi-v13`):
/// `[x, y, width, height, boxShadowOutset, textShadowOutset, filterOutset,
/// validFlag]`.
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_STRIDE_FLOATS: usize =
    crate::group_bounds::GROUP_BOUNDS_IN_STRIDE_FLOATS;
/// Group bounds output row stride in f32 words (5, feature `abi-v13`):
/// `[x, y, width, height, flags]`.
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_STRIDE_FLOATS: usize =
    crate::group_bounds::GROUP_BOUNDS_OUT_STRIDE_FLOATS;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_X: usize = crate::group_bounds::GROUP_BOUNDS_IN_OFF_X;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_Y: usize = crate::group_bounds::GROUP_BOUNDS_IN_OFF_Y;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_WIDTH: usize = crate::group_bounds::GROUP_BOUNDS_IN_OFF_WIDTH;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_HEIGHT: usize = crate::group_bounds::GROUP_BOUNDS_IN_OFF_HEIGHT;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET: usize =
    crate::group_bounds::GROUP_BOUNDS_IN_OFF_BOX_SHADOW_OUTSET;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET: usize =
    crate::group_bounds::GROUP_BOUNDS_IN_OFF_TEXT_SHADOW_OUTSET;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_FILTER_OUTSET: usize =
    crate::group_bounds::GROUP_BOUNDS_IN_OFF_FILTER_OUTSET;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_IN_OFF_VALID_FLAG: usize =
    crate::group_bounds::GROUP_BOUNDS_IN_OFF_VALID_FLAG;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_OFF_X: usize = crate::group_bounds::GROUP_BOUNDS_OUT_OFF_X;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_OFF_Y: usize = crate::group_bounds::GROUP_BOUNDS_OUT_OFF_Y;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_OFF_WIDTH: usize = crate::group_bounds::GROUP_BOUNDS_OUT_OFF_WIDTH;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_OFF_HEIGHT: usize = crate::group_bounds::GROUP_BOUNDS_OUT_OFF_HEIGHT;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_OFF_FLAGS: usize = crate::group_bounds::GROUP_BOUNDS_OUT_OFF_FLAGS;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_OUT_FLAG_UNION: u32 = crate::group_bounds::GROUP_BOUNDS_OUT_FLAG_UNION;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_INSET_SENTINEL: f32 = crate::group_bounds::GROUP_BOUNDS_INSET_SENTINEL;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_MAX_DIMENSION: u32 = crate::group_bounds::GROUP_BOUNDS_MAX_DIMENSION;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_MAX_ITEMS: u32 = crate::group_bounds::GROUP_BOUNDS_MAX_ITEMS;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_STATUS_OK: u32 = crate::group_bounds::GROUP_BOUNDS_STATUS_OK;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_STATUS_EMPTY: u32 = crate::group_bounds::GROUP_BOUNDS_STATUS_EMPTY;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_STATUS_INVALID_ARG: u32 =
    crate::group_bounds::GROUP_BOUNDS_STATUS_INVALID_ARG;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_STATUS_OOB: u32 = crate::group_bounds::GROUP_BOUNDS_STATUS_OOB;
#[cfg(feature = "abi-v13")]
pub const GROUP_BOUNDS_STATUS_MISALIGNED: u32 =
    crate::group_bounds::GROUP_BOUNDS_STATUS_MISALIGNED;

/// Input node row stride in u32 words (48 B).
pub const NODE_STRIDE_U32: usize = 12;
/// StyleRecord v2 row stride in u32 words (512 B).
pub const STYLE_STRIDE_U32: usize = 128;
/// Text run row stride in u32 words (64 B).
pub const RUN_STRIDE_U32: usize = 16;
/// Glyph row stride in u32 words (80 B).
pub const GLYPH_STRIDE_U32: usize = 20;
/// Gradient side-table row stride in u32 words (128 B).
pub const GRADIENT_STRIDE_U32: usize = 32;
/// Gradient stop row stride in u32 words (32 B).
pub const GRADIENT_STOP_STRIDE_U32: usize = 8;
/// Transform side-table row stride in u32 words (80 B).
pub const TRANSFORM_STRIDE_U32: usize = 20;

/// Per-item transform output row stride in f32 words: matrix 6 + origin 2.
pub const ITEM_MATRIX_STRIDE_FLOATS: usize = 8;
pub const ITEM_MATRIX_OFF_MATRIX: usize = 0;
pub const ITEM_MATRIX_OFF_ORIGIN: usize = 6;

/// `uGradTable` layout: 2 texels (8 floats) per stop, colors unpremultiplied.
pub const GRADIENT_TABLE_TEXELS_PER_STOP: usize = 2;
pub const GRADIENT_TABLE_FLOATS_PER_STOP: usize = 8;
pub const GRADIENT_TABLE_MAX_STOPS: usize = 64;
pub const GRADIENT_TABLE_INITIAL_TEXELS: usize = 16;
/// Shared sentinel for every StyleRecord v2 SideRef word (`AUX_NONE`): same
/// meaning as word value 0 (no side-table row referenced).
pub const SIDE_REF_NONE: u32 = u32::MAX;
/// StyleRecord v2 word 108 sentinel (`AUX_NONE`) — same as word 0: no gradient.
pub const GRADIENT_REF_NONE: u32 = SIDE_REF_NONE;

// Status codes returned by the wasm ABI.
pub const STATUS_OK: u32 = 0;
pub const STATUS_INVALID_HANDLE: u32 = 1;
pub const STATUS_PROTOCOL_ERROR: u32 = 2;
pub const STATUS_UNSUPPORTED_FEATURE: u32 = 3;
pub const STATUS_INVALID_ARGUMENT: u32 = 4;

/// StyleRecord v2 word 111: `clipShapes` side-table ref (1-based row id into
/// the UST1 clipShapes table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_CLIP_SHAPE_REF: usize = 111;
/// StyleRecord v2 word 109: `shadows` side-table ref (1-based row id into the
/// UST1 shadows table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_SHADOW_REF: usize = 109;
/// StyleRecord v2 word 114: `backgroundLayers` side-table ref (1-based row id
/// into the UST1 backgroundLayers table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_BACKGROUND_LAYERS_REF: usize = 114;
/// StyleRecord v2 word 112: `filters` side-table ref (1-based row id into the
/// UST1 filters table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_FILTER_REF: usize = 112;
/// StyleRecord v2 word 113: `backdropFilters` side-table ref (1-based row id
/// into the UST1 backdropFilters table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_BACKDROP_FILTER_REF: usize = 113;
/// StyleRecord v2 word 117: `textExtras` side-table ref (1-based row id into
/// the UST1 textExtras table) consumed under Cargo feature `abi-v2`.
#[cfg(feature = "abi-v2")]
pub const WORD_TEXT_EXTRAS_REF: usize = 117;
/// StyleRecord v2 word 119: `images` side-table ref (1-based row id into the
/// UST1 images table) consumed under Cargo feature `abi-v5`. With `abi-v5` off
/// word 119 keeps the pre-slice fail-closed behavior (feature 12).
#[cfg(feature = "abi-v5")]
pub const WORD_IMAGES_REF: usize = 119;

// Unsupported feature codes (SideRef word 108..119 map to 1..12).
pub const FEATURE_GRADIENT_TABLE: u32 = 1;
pub const FEATURE_SHADOW_TABLE: u32 = 2;
pub const FEATURE_TRANSFORM_TABLE: u32 = 3;
pub const FEATURE_CLIP_SHAPE_TABLE: u32 = 4;
pub const FEATURE_FILTER_CHAIN: u32 = 5;
pub const FEATURE_BACKDROP_FILTER_CHAIN: u32 = 6;
pub const FEATURE_BACKGROUND_LAYERS: u32 = 7;
pub const FEATURE_GRID_TRACKS: u32 = 8;
pub const FEATURE_ANIMATIONS: u32 = 9;
pub const FEATURE_TEXT_EXTRAS: u32 = 10;
pub const FEATURE_TABLE_STYLE: u32 = 11;
pub const FEATURE_IMAGES: u32 = 12;
pub const FEATURE_BORDER_WIDTH_UNIT: u32 = 13;
pub const FEATURE_UNKNOWN_ENUM: u32 = 14;
/// Retired / reserved feature code (M346 KG-vis): StyleRecord v2 word 87
/// `visibility` (0 visible, 1 hidden, 2 collapse) is now decoded and applied
/// (`DecodedStyle::visibility_hidden`); codes above 2 fail closed as
/// `FEATURE_UNKNOWN_ENUM` (14). This code is never returned.
pub const FEATURE_VISIBILITY: u32 = 15;
/// Filter / backdropFilter chain contains `url()` (host resource map is outside
/// the item-row slice). Feature `abi-v2`.
pub const FEATURE_FILTER_URL: u32 = 16;
/// Filter / backdropFilter chain contains `drop-shadow()` (composite shadow
/// geometry is outside the item-row slice). Feature `abi-v2`.
pub const FEATURE_FILTER_DROP_SHADOW: u32 = 17;
/// Filter / backdropFilter chain contains a non-identity color-matrix or
/// opacity step whose step matrices / filter alpha are outside the 72-float
/// item row. Feature `abi-v2`.
pub const FEATURE_FILTER_COMPOSITE: u32 = 18;
/// backgroundLayers gradient is a conic gradient (3 / 6) — outside the slice.
/// Feature `abi-v2`.
pub const FEATURE_BG_LAYER_CONIC: u32 = 19;
/// backgroundLayers image/url layer (kind 3) needs the host resource map and
/// texture pages — outside the slice. Feature `abi-v2`.
pub const FEATURE_BG_LAYER_IMAGE: u32 = 20;
/// backgroundLayers solid color (kind 1) / text (kind 4) layer — the JS v2 row
/// decoder does not decode these kinds and the kernel has no legacy extras
/// fallback, so they fail closed. Feature `abi-v2`.
pub const FEATURE_BG_LAYER_COLOR: u32 = 21;
/// backgroundLayers repeating gradient layer that the JS layer emitter expands
/// into multiple tiles (axis-aligned linear, unrounded, period < 1) — the
/// multi-item tiling emission is outside the slice. Feature `abi-v2`.
pub const FEATURE_BG_LAYER_REPEATING_TILED: u32 = 22;
/// backgroundLayers repeating gradient layer clipped through the cycle window
/// (`sliceCycleWindow`, period >= 1 with stops outside [0, 1]) — outside the
/// slice. Feature `abi-v2`.
pub const FEATURE_BG_LAYER_REPEATING_CLIPPED: u32 = 23;
/// Element opacity < 1 combined with a filter / backdrop-filter isolation
/// trigger (CSS group-boundary semantics; group markers are outside the
/// slice). Feature `abi-v2`.
pub const FEATURE_GROUP_ISOLATION: u32 = 24;
/// Pseudo content text-decoration requested (pseudo node rect_flags bit 5):
/// the decoration record (lines / style / thickness / offset) has no slot in
/// the 128-word StyleRecord v2 row or the item row.
pub const FEATURE_PSEUDO_DECORATION: u32 = 25;
/// Pseudo content selection highlight requested (pseudo node rect_flags bit
/// 6): `selectionStyle` / selection ranges have no slot in the input rows.
pub const FEATURE_PSEUDO_SELECTION: u32 = 26;
/// Pseudo content `background-clip: text` gradient fill requested (pseudo
/// node rect_flags bit 7): the text gradient source / geometry has no slot in
/// the input rows.
pub const FEATURE_PSEUDO_TEXT_GRADIENT: u32 = 27;
/// Pseudo content box computation encountered a non-px padding unit in style
/// words 27..34 (`contentBoxRect` needs resolved px padding).
pub const FEATURE_PSEUDO_CONTENT_BOX_UNIT: u32 = 28;

/// Tree node kinds (node row word 6).
pub const NODE_KIND_ELEMENT: u32 = 0;
pub const NODE_KIND_TEXT: u32 = 1;
pub const NODE_KIND_PSEUDO: u32 = 2;

/// Pseudo node `rect_flags` (node row word 7) fields beyond bit 0
/// (`has_rect`): bits 1..2 pseudo code, bit 3 content non-empty, bit 4 extra
/// descriptor clip rect stored in the children CSR (4 f32-bit words at
/// `child_start`, `child_count` = 4), bit 5 decoration requested (feature
/// 25), bit 6 selection requested (feature 26), bit 7 text gradient
/// requested (feature 27). Bits 8..31 must be zero.
pub const PSEUDO_FLAG_CODE_SHIFT: u32 = 1;
pub const PSEUDO_FLAG_CODE_MASK: u32 = 0b11 << PSEUDO_FLAG_CODE_SHIFT;
pub const PSEUDO_FLAG_CONTENT: u32 = 1 << 3;
pub const PSEUDO_FLAG_EXTRA_CLIP: u32 = 1 << 4;
pub const PSEUDO_FLAG_DECORATION: u32 = 1 << 5;
pub const PSEUDO_FLAG_SELECTION: u32 = 1 << 6;
pub const PSEUDO_FLAG_TEXT_GRADIENT: u32 = 1 << 7;
pub const PSEUDO_FLAGS_KNOWN: u32 = 0xFF;
pub const PSEUDO_CODE_BEFORE: u32 = 1;
pub const PSEUDO_CODE_AFTER: u32 = 2;

// Item output row field offsets (f32 words).
pub const ITEM_OFF_KIND: usize = 0;
pub const ITEM_OFF_ROLE: usize = 1;
pub const ITEM_OFF_NODE_ID: usize = 2;
pub const ITEM_OFF_RECT: usize = 3;
pub const ITEM_OFF_RADIUS: usize = 7;
pub const ITEM_OFF_COLOR: usize = 11;
pub const ITEM_OFF_BORDER_COLOR: usize = 15;
pub const ITEM_OFF_BORDER_WIDTH: usize = 19;
pub const ITEM_OFF_CLIP_PRESENT: usize = 20;
pub const ITEM_OFF_CLIP_RECT: usize = 21;
pub const ITEM_OFF_TEXTURE_REF: usize = 25;
pub const ITEM_OFF_TEX_PAGE: usize = 26;
pub const ITEM_OFF_GLYPH_UVS_PRESENT: usize = 27;
pub const ITEM_OFF_GLYPH_UVS: usize = 28;
pub const ITEM_OFF_UV_RECT_PRESENT: usize = 32;
pub const ITEM_OFF_UV_RECT: usize = 33;
pub const ITEM_OFF_AUX_HANDLE: usize = 37;
pub const ITEM_OFF_FLAGS: usize = 38;
pub const ITEM_OFF_OPACITY: usize = 39;
pub const ITEM_OFF_EXTRA: usize = 40;
pub const ITEM_OFF_BORDER_WIDTHS_PRESENT: usize = 44;
pub const ITEM_OFF_BORDER_WIDTHS: usize = 45;
pub const ITEM_OFF_A_EXTRA_PRESENT: usize = 49;
pub const ITEM_OFF_A_EXTRA: usize = 50;
pub const ITEM_OFF_BORDER_STYLE_PRESENT: usize = 54;
pub const ITEM_OFF_BORDER_STYLE: usize = 55;
pub const ITEM_OFF_TEXT_STROKE_PRESENT: usize = 56;
pub const ITEM_OFF_TEXT_STROKE_WIDTH: usize = 57;
pub const ITEM_OFF_TEXT_STROKE_COLOR: usize = 58;
pub const ITEM_OFF_RADIUS_Y_PRESENT: usize = 62;
pub const ITEM_OFF_RADIUS_Y: usize = 63;
/// Reserved word 67 carries the textureRef presence flag (1 = numeric ref at
/// `ITEM_OFF_TEXTURE_REF`, 0 = null); word 68 carries the pseudo code (0 =
/// non-pseudo item, 1 = `::before`, 2 = `::after`), word 69 the pseudo-content
/// placeholder marker (1 = placeholder BOX role 8), words 70..71 stay zero.
pub const ITEM_OFF_TEXTURE_REF_PRESENT: usize = 67;
pub const ITEM_OFF_PSEUDO: usize = 68;
pub const ITEM_OFF_PLACEHOLDER: usize = 69;
/// M268 S2c text metadata bitfield (f32-exact integer bitmask): bit 0
/// selected glyph, bit 1 ellipsis glyph (truncated run), bit 2 text-gradient
/// fill sampled glyph, bit 3 text-decoration item, bit 4 selection highlight
/// item, bits 5..7 decoration line code (1 underline, 2 overline, 3
/// line-through), bits 8..10 decoration style code (0 solid, 1 double, 2
/// dotted, 3 dashed, 4 wavy), bits 11..31 reserved zero. Word 71 stays
/// reserved zero.
pub const ITEM_OFF_TEXT_META: usize = 70;
pub const ITEM_OFF_TEXT_META2: usize = 71;

pub const ROLE_CODE_BACKGROUND: f64 = 1.0;
pub const ROLE_CODE_BORDER: f64 = 2.0;
pub const ROLE_CODE_GLYPH: f64 = 3.0;
pub const ROLE_CODE_GRADIENT: f64 = 4.0;
/// Box-shadow item role (JS `role: 'shadow'`).
pub const ROLE_CODE_SHADOW: f64 = 5.0;
/// Backdrop-blur composite item role (JS `role: 'backdrop-blur'`).
pub const ROLE_CODE_BACKDROP_BLUR: f64 = 6.0;
/// Element filter composite item role (JS `role: 'filter'`).
pub const ROLE_CODE_FILTER: f64 = 7.0;
/// Pseudo content placeholder BOX item role (JS `role: 'pseudo-content'`).
pub const ROLE_CODE_PSEUDO_CONTENT: f64 = 8.0;
/// Text decoration bar BOX item role (JS `role: 'text-decoration'`, M268).
pub const ROLE_CODE_TEXT_DECORATION: f64 = 9.0;
/// Selection highlight BOX item role (JS `role: 'selection'`, M268).
pub const ROLE_CODE_SELECTION: f64 = 10.0;
/// Group boundary open marker role (JS `role: 'group-open'`, M297 abi-v4):
/// kind `KIND_LAYER_QUAD` marker emitted before the element's own paint.
pub const ROLE_CODE_GROUP_OPEN: f64 = 11.0;
/// Group boundary close marker role (JS `role: 'group-close'`, M297 abi-v4).
pub const ROLE_CODE_GROUP_CLOSE: f64 = 12.0;

/// M297 S2e blend input row stride in u32 words: `[blendCode, isolationCode]`
/// per tree node row index (`air_render_set_blend`, feature `abi-v4`).
pub const BLEND_STRIDE_U32: usize = 2;
/// `mix-blend-mode` codes (JS `LINEAR_BLEND_ID_BY_MODE` order, `plus-lighter`
/// 16): 0 normal, 1 multiply, 2 screen, 3 overlay, 4 darken, 5 lighten,
/// 6 color-dodge, 7 color-burn, 8 hard-light, 9 soft-light, 10 difference,
/// 11 exclusion, 12 hue, 13 saturation, 14 color, 15 luminosity, 16
/// plus-lighter.
pub const BLEND_CODE_NORMAL: u32 = 0;
pub const BLEND_CODE_PLUS_LIGHTER: u32 = 16;
pub const BLEND_CODE_MAX: u32 = 16;
/// `isolation` codes: 0 auto, 1 isolate.
pub const ISOLATION_CODE_AUTO: u32 = 0;
pub const ISOLATION_CODE_ISOLATE: u32 = 1;

/// Group output table row stride in f32 words (48 B):
/// `[groupId, nodeId, openItemIndex, closeItemIndex, itemStart, itemEnd,
/// opacity, blendCode, isolationCode, isolated, pseudoCode, flags]`.
pub const GROUP_STRIDE_FLOATS: usize = 12;
pub const GROUP_OFF_GROUP_ID: usize = 0;
pub const GROUP_OFF_NODE_ID: usize = 1;
pub const GROUP_OFF_OPEN_ITEM_INDEX: usize = 2;
pub const GROUP_OFF_CLOSE_ITEM_INDEX: usize = 3;
pub const GROUP_OFF_ITEM_START: usize = 4;
pub const GROUP_OFF_ITEM_END: usize = 5;
pub const GROUP_OFF_OPACITY: usize = 6;
pub const GROUP_OFF_BLEND_CODE: usize = 7;
pub const GROUP_OFF_ISOLATION_CODE: usize = 8;
pub const GROUP_OFF_ISOLATED: usize = 9;
pub const GROUP_OFF_PSEUDO: usize = 10;
pub const GROUP_OFF_FLAGS: usize = 11;

/// Filter-state descriptor table row stride in f32 words (32 B):
/// `[itemIndex, stepCount, functionCount, blurPx, alpha, flags, 0, 0]`.
pub const FILTER_STATE_STRIDE_FLOATS: usize = 8;
pub const FILTER_STATE_OFF_ITEM_INDEX: usize = 0;
pub const FILTER_STATE_OFF_STEP_COUNT: usize = 1;
pub const FILTER_STATE_OFF_FUNCTION_COUNT: usize = 2;
pub const FILTER_STATE_OFF_BLUR_PX: usize = 3;
pub const FILTER_STATE_OFF_ALPHA: usize = 4;
pub const FILTER_STATE_OFF_FLAGS: usize = 5;
/// Filter-state flag bits (word 5, f32-exact integer bitmask):
/// bit 0 `supported` (unsupported list empty: no drop-shadow / url / chain>8),
/// bit 1 `truncated` (more than 8 matrix steps), bit 2 `hasColorOps`
/// (stepCount > 0), bit 3 `needsOffscreenPass` (blurPx > 0 or any blur /
/// drop-shadow function), bit 4 has a drop-shadow function, bit 5 has a url
/// function, bit 6 `hasStepsWork` (steps non-empty and not all exact
/// identity), bit 7 `hasAlphaWork` (alpha != 1), bit 8 `hasBlurWork`
/// (blurPx > 0).
pub const FILTER_STATE_FLAG_SUPPORTED: u32 = 1 << 0;
pub const FILTER_STATE_FLAG_TRUNCATED: u32 = 1 << 1;
pub const FILTER_STATE_FLAG_HAS_COLOR_OPS: u32 = 1 << 2;
pub const FILTER_STATE_FLAG_NEEDS_OFFSCREEN_PASS: u32 = 1 << 3;
pub const FILTER_STATE_FLAG_HAS_DROP_SHADOW: u32 = 1 << 4;
pub const FILTER_STATE_FLAG_HAS_URL: u32 = 1 << 5;
pub const FILTER_STATE_FLAG_HAS_STEPS_WORK: u32 = 1 << 6;
pub const FILTER_STATE_FLAG_HAS_ALPHA_WORK: u32 = 1 << 7;
pub const FILTER_STATE_FLAG_HAS_BLUR_WORK: u32 = 1 << 8;
pub const FILTER_STATE_FLAGS_KNOWN: u32 = 0x1FF;

/// Filter step table row stride in f32 words (16 B):
/// `[itemIndex, stepIndex, kind, value]` in chain order (max 8 steps).
pub const FILTER_STEP_STRIDE_FLOATS: usize = 4;
pub const FILTER_STEP_OFF_ITEM_INDEX: usize = 0;
pub const FILTER_STEP_OFF_STEP_INDEX: usize = 1;
pub const FILTER_STEP_OFF_KIND: usize = 2;
pub const FILTER_STEP_OFF_VALUE: usize = 3;

/// Filter function table row stride in f32 words (48 B):
/// `[itemIndex, functionIndex, kind, value, offsetX, offsetY, blur,
/// r, g, b, a, resourceId]` in chain order (all functions including blur /
/// opacity / url / drop-shadow).
pub const FILTER_FUNCTION_STRIDE_FLOATS: usize = 12;
pub const FILTER_FUNCTION_OFF_ITEM_INDEX: usize = 0;
pub const FILTER_FUNCTION_OFF_FUNCTION_INDEX: usize = 1;
pub const FILTER_FUNCTION_OFF_KIND: usize = 2;
pub const FILTER_FUNCTION_OFF_VALUE: usize = 3;
pub const FILTER_FUNCTION_OFF_OFFSET_X: usize = 4;
pub const FILTER_FUNCTION_OFF_OFFSET_Y: usize = 5;
pub const FILTER_FUNCTION_OFF_BLUR: usize = 6;
pub const FILTER_FUNCTION_OFF_COLOR: usize = 7;
pub const FILTER_FUNCTION_OFF_RESOURCE_ID: usize = 11;

/// Filter matrix table row stride in f32 words (80 B, feature `abi-v9`):
/// `[itemIndex, matrix 9 (row-major 3x3), offset 3, alpha, blurPx, flags,
/// reserved x4]`. One row per filter-state descriptor row (same order and
/// `itemIndex`). `matrix` / `offset` are the composed colour transform
/// (`composeFilterMatrices` over the resolved step list, f64 math rounded
/// once to f32); `alpha` / `blurPx` / `flags` mirror the filter-state row
/// (`FILTER_STATE_FLAG_*` bitfield); reserved words are 0.
pub const FILTER_MATRIX_STRIDE_FLOATS: usize = 20;
pub const FILTER_MATRIX_OFF_ITEM_INDEX: usize = 0;
pub const FILTER_MATRIX_OFF_MATRIX: usize = 1;
pub const FILTER_MATRIX_OFF_OFFSET: usize = 10;
pub const FILTER_MATRIX_OFF_ALPHA: usize = 13;
pub const FILTER_MATRIX_OFF_BLUR_PX: usize = 14;
pub const FILTER_MATRIX_OFF_FLAGS: usize = 15;
pub const FILTER_MATRIX_OFF_RESERVED: usize = 16;
pub const FILTER_MATRIX_RESERVED_FLOATS: usize = 4;

/// Per-step filter matrix table row stride in f32 words (64 B, feature
/// `abi-v11`): `[itemIndex, stepIndex, matrix 9 (row-major 3x3), offset 3,
/// reserved x2]`. One row per filter-step descriptor row (same order, same
/// `itemIndex` / `stepIndex`). `matrix` / `offset` are that single step's
/// colour transform (`filter_step_matrix`, the f64 `filterMatrixFor` math,
/// rounded once to f32); reserved words are 0.
pub const FILTER_STEP_MATRIX_STRIDE_FLOATS: usize = 16;
pub const FILTER_STEP_MATRIX_OFF_ITEM_INDEX: usize = 0;
pub const FILTER_STEP_MATRIX_OFF_STEP_INDEX: usize = 1;
pub const FILTER_STEP_MATRIX_OFF_MATRIX: usize = 2;
pub const FILTER_STEP_MATRIX_OFF_OFFSET: usize = 11;
pub const FILTER_STEP_MATRIX_OFF_RESERVED: usize = 14;
pub const FILTER_STEP_MATRIX_RESERVED_FLOATS: usize = 2;

/// M268 S2c item word 70 text metadata bitfield (see `ITEM_OFF_TEXT_META`).
pub const TEXT_META_SELECTED: u32 = 1 << 0;
pub const TEXT_META_ELLIPSIS: u32 = 1 << 1;
pub const TEXT_META_TEXT_GRADIENT: u32 = 1 << 2;
pub const TEXT_META_DECORATION: u32 = 1 << 3;
pub const TEXT_META_SELECTION: u32 = 1 << 4;
pub const TEXT_META_DECO_LINE_SHIFT: u32 = 5;
pub const TEXT_META_DECO_LINE_MASK: u32 = 0b111;
pub const TEXT_META_DECO_STYLE_SHIFT: u32 = 8;
pub const TEXT_META_DECO_STYLE_MASK: u32 = 0b111;
pub const TEXT_META_KNOWN: u32 = 0x7FF;

/// Text decoration line codes (item meta bits 5..7).
pub const DECO_LINE_UNDERLINE: u32 = 1;
pub const DECO_LINE_OVERLINE: u32 = 2;
pub const DECO_LINE_LINE_THROUGH: u32 = 3;
/// Text decoration style codes (item meta bits 8..10).
pub const DECO_STYLE_SOLID: u32 = 0;
pub const DECO_STYLE_DOUBLE: u32 = 1;
pub const DECO_STYLE_DOTTED: u32 = 2;
pub const DECO_STYLE_DASHED: u32 = 3;
pub const DECO_STYLE_WAVY: u32 = 4;

/// M268 S2c staged text metadata descriptor rows (appended to the styles
/// input table, stride 128 u32 words, never referenced by a node `style_row`).
/// Word 0 is `TEXT_META_MAGIC | kind`; descriptors are referenced by 1-based
/// style-row id from the text node / run metadata words documented in ABI.md.
pub const TEXT_META_MAGIC: u32 = 0x5343_0000;
pub const TEXT_META_KIND_DECORATION: u32 = 1;
pub const TEXT_META_KIND_SELECTION: u32 = 2;
pub const TEXT_META_KIND_ELLIPSIS: u32 = 3;
pub const TEXT_META_KIND_TEXT_GRADIENT: u32 = 4;
/// Node-level text paint descriptor (selection + text gradient refs), referenced
/// from a text node's  bits 8..31 (1-based style row id).
pub const TEXT_META_KIND_TEXT_PAINT: u32 = 5;
pub const TEXT_META_STRIDE_U32: usize = STYLE_STRIDE_U32;

/// Text gradient descriptor stop cap (14 header words + 5 words/stop).
pub const TEXT_GRADIENT_MAX_STOPS: usize = 22;
pub const TEXT_GRADIENT_STOP_WORDS: usize = 5;
pub const TEXT_GRADIENT_STOP_START: usize = 14;

/// Feature code 29 (M268): text gradient descriptor carries more stops than
/// the 128-word descriptor row can hold (`TEXT_GRADIENT_MAX_STOPS`).
pub const FEATURE_TEXT_GRADIENT_STOPS: u32 = 29;
/// Feature code 30 (M424 GEOM-2 G2-b): a node resolving a UST1
/// `backgroundLayers` row carries a non-px padding unit in StyleRecord v2
/// words 27..34 (`padding_non_px`); the px-only insets model cannot resolve
/// the content box / padding-box geometry.
pub const FEATURE_BG_GEOMETRY_PADDING_UNIT: u32 = 30;

pub const KIND_BOX: f64 = 1.0;
pub const KIND_LINEAR_GRAD: f64 = 2.0;
pub const KIND_RADIAL_GRAD: f64 = 3.0;
pub const KIND_GLYPH: f64 = 5.0;
/// `RENDER_KIND.BACKDROP_BLUR` from `src/air-contracts/instance-layout.mjs`.
pub const KIND_BACKDROP_BLUR: f64 = 8.0;
/// `RENDER_KIND.LAYER_QUAD` (element filter composite item).
pub const KIND_LAYER_QUAD: f64 = 9.0;

/// Text-shadow output table row stride: `[itemIndex, x, y, blur, r, g, b, a]`.
pub const TEXT_SHADOW_STRIDE_FLOATS: usize = 8;

/// `INSTANCE_FLAGS.GRADIENT_REPEAT` from `src/air-runtime/render-plan.mjs`.
pub const INSTANCE_FLAG_GRADIENT_REPEAT: u32 = 8;
/// `INSTANCE_FLAGS.OUTER_SHADOW` / `INSET_SHADOW` from
/// `src/air-runtime/render-plan.mjs`.
pub const INSTANCE_FLAG_OUTER_SHADOW: u32 = 1;
pub const INSTANCE_FLAG_INSET_SHADOW: u32 = 2;
/// `INSTANCE_FLAGS.GLYPH_STROKE` from `src/air-render/shaders.mjs`.
pub const INSTANCE_FLAG_GLYPH_STROKE: u32 = 64;
/// `INSTANCE_FLAGS.CLIP_PATH`.
pub const INSTANCE_FLAG_CLIP_PATH: u32 = 128;
/// `INSTANCE_FLAGS.GLYPH_GRADIENT_FILL`.
pub const INSTANCE_FLAG_GLYPH_GRADIENT_FILL: u32 = 256;

pub const DEFAULT_UV: [f64; 4] = [0.0, 0.0, 1.0, 1.0];
pub const NO_CLIP: [f64; 4] = [0.0, 0.0, -1.0, 0.0];
pub const TRANSPARENT: [f64; 4] = [0.0, 0.0, 0.0, 0.0];
/// `IDENTITY_MATRIX` from `src/air-runtime/render-plan.mjs` (2D affine, no
/// perspective column).
pub const IDENTITY_MATRIX: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

#[inline]
pub(crate) fn clamp01(v: f64) -> f64 {
    if v.is_nan() || v < 0.0 {
        0.0
    } else if v > 1.0 {
        1.0
    } else {
        v
    }
}

#[inline]
pub(crate) fn finite_or(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        fallback
    }
}

#[inline]
pub(crate) fn f32_bits_to_f64(word: u32) -> f64 {
    f32::from_bits(word) as f64
}

/// Convert to f32 output, canonicalizing -0 to +0 (matches Float32Array store
/// of JS `value || 0`).
#[inline]
pub(crate) fn out_f32(v: f64) -> f32 {
    let f = v as f32;
    if f == 0.0 {
        0.0
    } else {
        f
    }
}

/// `Number(v) || 0` then Float32Array store, as in `writeInstance`.
#[inline]
pub(crate) fn write_f32(v: f64) -> f32 {
    if v.is_nan() || v == 0.0 {
        0.0
    } else {
        v as f32
    }
}
