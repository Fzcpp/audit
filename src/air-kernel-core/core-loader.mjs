/**
 * Standalone browser / WeChat mini-game safe loader for the unified
 * `audit_core.wasm` persistent core (`crates/audit-core/dist/audit_core.wasm`).
 *
 * Pure ESM leaf: no built-in module imports, no filesystem, no DOM access, no
 * dynamic code generation. Callers supply the wasm bytes, a
 * `WebAssembly.Module`, an injected `WebAssembly` namespace, an injected
 * `instantiate(input, imports)` function, or already-instantiated exports.
 *
 * Export contract validated fail-closed (ABI version 1):
 *   - `air_core_abi_version() === 1`;
 *   - `air_core_capabilities() -> u32` bitmask validated with the same rules
 *     as `capability-router.mjs`: bit 0 is reserved and must be 0, bits 1..6
 *     are known, unknown bits are rejected instead of masked off:
 *       bit 1 layout (`air_layout_*`), bit 2 style (`air_style_*`),
 *       bit 3 render (`air_render_*`), bit 4 font (`fs_*`),
 *       bit 5 shared memory, bit 6 zero-copy arena;
 *   - all 109 function exports across the four namespaces (34
 *     `air_layout_*`, 15 `air_style_*`, 43 `air_render_*`, 15 `fs_*`) plus
 *     `air_core_abi_version` / `air_core_capabilities`;
 *   - exactly one exported memory, named `memory`, exposing a `buffer` with a
 *     numeric `byteLength`; extra exports such as `__data_end` / `__heap_base`
 *     globals are permitted.
 *
 * `loadCoreWasm(options)` is synchronous: it compiles with
 * `new WebAssembly.Module(bytes)` and instantiates with
 * `new WebAssembly.Instance(module, imports)`. `loadCoreWasmAsync(options)`
 * awaits Promise bytes / async `loadBytes` and prefers
 * `WebAssembly.instantiate(...)` when available.
 *
 * Success shape: `{ exports, memory, capabilities }`. Every failure is a
 * typed `CoreLoaderError` carrying a stable `code` from `CORE_LOADER_ERROR`;
 * no error is collapsed into a silent default.
 */

export const CORE_WASM_RELATIVE_PATH = 'crates/audit-core/dist/audit_core.wasm';
export const CORE_ABI_VERSION = 1;
export const CORE_MEMORY_EXPORT = 'memory';

export const CORE_CORE_EXPORTS = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);

export const CORE_LAYOUT_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_apply_delta',
  'air_layout_clip_count',
  'air_layout_clip_ptr',
  'air_layout_input_capacity',
  'air_layout_input_ensure_capacity',
  'air_layout_input_ptr',
  'air_layout_lines_count',
  'air_layout_lines_ptr',
  'air_layout_lines_stride',
  'air_layout_output_count',
  'air_layout_output_ptr',
  'air_layout_output_stride',
  'air_layout_pseudo_count',
  'air_layout_pseudo_ptr',
  'air_layout_register_font_asset',
  'air_layout_relayout',
  'air_layout_relayout_viewport',
  'air_layout_session_free',
  'air_layout_session_new',
  'air_layout_set_clip_shapes',
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
  'air_layout_set_tree',
  'air_layout_set_tree_flat_styles',
  'air_layout_stage_text_run',
  'air_layout_sticky_count',
  'air_layout_sticky_ptr',
  'air_layout_touched_count',
  'air_layout_touched_ptr',
  'air_layout_touched_range_count',
  'air_layout_touched_range_stride',
  'air_layout_touched_ranges_ptr',
  'air_layout_touched_stride',
]);

export const CORE_STYLE_EXPORTS = Object.freeze([
  'air_style_abi_version',
  'air_style_errors_ptr',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_node_count',
  'air_style_recomputed_count',
  'air_style_register_rules',
  'air_style_resolve',
  'air_style_session_free',
  'air_style_session_new',
  'air_style_set_tree',
  'air_style_side_bytes_len',
  'air_style_side_bytes_ptr',
  'air_style_side_row_count',
  'air_style_styles_ptr',
]);

export const CORE_RENDER_EXPORTS = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_glyph_stride_u32',
  'air_render_grad_table_len',
  'air_render_grad_table_present',
  'air_render_grad_table_ptr',
  'air_render_grad_table_stop_count',
  'air_render_grad_table_used_texels',
  'air_render_grad_table_version',
  'air_render_grad_table_width',
  'air_render_gradient_stop_stride_u32',
  'air_render_gradient_stride_u32',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_gradients',
  'air_render_set_styles',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);

export const CORE_FONT_EXPORTS = Object.freeze([
  'fs_advance_of',
  'fs_ascender_px',
  'fs_check_shaping',
  'fs_descender_px',
  'fs_fill_advances',
  'fs_font_hash',
  'fs_glyph_bbox',
  'fs_input_capacity',
  'fs_input_ensure_capacity',
  'fs_input_ptr',
  'fs_kern_of',
  'fs_line_height_px',
  'fs_output_ptr',
  'fs_parse_face',
  'fs_units_per_em',
]);

export const CORE_NAMESPACE_EXPORTS = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS,
  style: CORE_STYLE_EXPORTS,
  render: CORE_RENDER_EXPORTS,
  font: CORE_FONT_EXPORTS,
});

/** All 109 required function exports (2 core + 34 layout + 15 style + 43 render + 15 font). */
export const CORE_FUNCTION_EXPORTS = Object.freeze([
  ...CORE_CORE_EXPORTS,
  ...CORE_LAYOUT_EXPORTS,
  ...CORE_STYLE_EXPORTS,
  ...CORE_RENDER_EXPORTS,
  ...CORE_FONT_EXPORTS,
]);

export const CORE_FUNCTION_EXPORT_COUNT = 109;

/** The 109 function exports plus the single required `memory` export. */
export const CORE_REQUIRED_EXPORTS = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  CORE_MEMORY_EXPORT,
]);

// ---------------------------------------------------------------------------
// Core ABI v2 export tables (M199 §7-§8, dual-artifact compatibility period
// C1). v1 defaults above stay unchanged during the compat period; callers
// opt into v2 with `options.abi = 2`. v2 is strictly additive over v1:
//   156 function exports = core 2 + layout 40 (+6) + style 15 + render 52
//   (+9: 7 Phase 4 + 2 M231 text-shadow) + font 15 + hit 11 + svg 9 +
//   anim 12; plus the single `memory` export = 157 required; memory /
//   __data_end / __heap_base = 159 total.
// ---------------------------------------------------------------------------
export const CORE_WASM_RELATIVE_PATH_V2 = 'crates/audit-core/dist-v2/audit_core.wasm';
export const CORE_ABI_VERSION_V2 = 2;

export const CORE_LAYOUT_EXPORTS_V2 = Object.freeze([
  ...CORE_LAYOUT_EXPORTS,
  'air_layout_glyphs_count',
  'air_layout_glyphs_ptr',
  'air_layout_glyphs_stride',
  'air_layout_set_text_options',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
].sort());

export const CORE_RENDER_EXPORTS_V2 = Object.freeze([
  ...CORE_RENDER_EXPORTS,
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_set_side_tables',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
].sort());

export const CORE_HIT_EXPORTS = Object.freeze([
  'air_hit_abi_version',
  'air_hit_hit_count',
  'air_hit_hits_ptr',
  'air_hit_input_ensure',
  'air_hit_last_status',
  'air_hit_path_count',
  'air_hit_path_ptr',
  'air_hit_session_free',
  'air_hit_session_new',
  'air_hit_set_scene',
  'air_hit_test',
]);

export const CORE_SVG_EXPORTS = Object.freeze([
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
]);

export const CORE_ANIM_EXPORTS = Object.freeze([
  'air_anim_abi_version',
  'air_anim_input_ensure',
  'air_anim_last_status',
  'air_anim_sample',
  'air_anim_session_free',
  'air_anim_session_new',
  'air_anim_set_keyframes',
  'air_anim_set_side_tables',
  'air_anim_side_tables_ptr',
  'air_anim_side_tables_word_count',
  'air_anim_styles_count',
  'air_anim_styles_ptr',
]);

export const CORE_NAMESPACE_EXPORTS_V2 = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS_V2,
  style: CORE_STYLE_EXPORTS,
  render: CORE_RENDER_EXPORTS_V2,
  font: CORE_FONT_EXPORTS,
  hit: CORE_HIT_EXPORTS,
  svg: CORE_SVG_EXPORTS,
  anim: CORE_ANIM_EXPORTS,
});

/** All 156 required v2 function exports. */
export const CORE_FUNCTION_EXPORTS_V2 = Object.freeze([
  ...CORE_CORE_EXPORTS,
  ...CORE_LAYOUT_EXPORTS_V2,
  ...CORE_STYLE_EXPORTS,
  ...CORE_RENDER_EXPORTS_V2,
  ...CORE_FONT_EXPORTS,
  ...CORE_HIT_EXPORTS,
  ...CORE_SVG_EXPORTS,
  ...CORE_ANIM_EXPORTS,
]);

export const CORE_FUNCTION_EXPORT_COUNT_V2 = 156;

/** The 156 v2 function exports plus the single required `memory` export (157). */
export const CORE_REQUIRED_EXPORTS_V2 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V2,
  CORE_MEMORY_EXPORT,
]);

/**
 * `air_core_capabilities()` bitmask layout, aligned with the capability
 * router contract (`CORE_CAP` in capability-router.mjs). Bit 0 is reserved
 * and must be 0 in every valid mask; bits outside `KNOWN_MASK` are rejected.
 */
export const CORE_CAPABILITY_BITS = Object.freeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
  KNOWN_MASK: (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6),
});

export const CORE_CAPABILITY_BITS_V2 = Object.freeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
  TEXT: 0x80,
  HIT_TEST: 0x100,
  SVG: 0x200,
  ANIM: 0x400,
  RENDER_EXT: 0x800,
  KNOWN_MASK: 0xffe,
});

export const CORE_NAMESPACE_CAPABILITY = Object.freeze({
  layout: CORE_CAPABILITY_BITS.LAYOUT,
  style: CORE_CAPABILITY_BITS.STYLE,
  render: CORE_CAPABILITY_BITS.RENDER,
  font: CORE_CAPABILITY_BITS.FONT,
});

export const CORE_NAMESPACE_CAPABILITY_V2 = Object.freeze({
  layout: CORE_CAPABILITY_BITS_V2.LAYOUT,
  style: CORE_CAPABILITY_BITS_V2.STYLE,
  render: CORE_CAPABILITY_BITS_V2.RENDER,
  font: CORE_CAPABILITY_BITS_V2.FONT,
  hit: CORE_CAPABILITY_BITS_V2.HIT_TEST,
  svg: CORE_CAPABILITY_BITS_V2.SVG,
  anim: CORE_CAPABILITY_BITS_V2.ANIM,
});

// ---------------------------------------------------------------------------
// Core ABI v3 export tables (M251, M289, M349). v3 is strictly additive over
// v2:
//   175 required function exports = core 2 + arena 7 (+7) + layout 44 (+4) +
//   style 20 (+5: 2 handoff + 3 content-info) + render 55 (+3) + font 15 +
//   hit 11 + svg 9 + anim 12; plus the single `memory` export = 176 required;
//   with the two linker globals (__data_end / __heap_base) = 178 exports.
//   M289 enabled the `audit-style-kernel/content-info` feature in v3, adding
//   the 3 content-info exports (`air_style_content_*`, SCT1 table accessors);
//   M349 promotes that trio from an optional all-or-nothing group to REQUIRED
//   v3 style-namespace exports: a v3 core missing any of them fails closed.
//   Capability mask 0x1ffe (bits 1..12): bit 12 ARENA_HANDOFF 0x1000 (a
//   feature bit; the arena namespace routes through it).
// ---------------------------------------------------------------------------
export const CORE_WASM_RELATIVE_PATH_V3 = 'crates/audit-core/dist-v3/audit_core.wasm';
export const CORE_ABI_VERSION_V3 = 3;

export const CORE_ARENA_EXPORTS = Object.freeze([
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_ptr',
  'air_arena_segment_validate',
  'air_arena_segment_release',
  'air_arena_segment_epoch',
]);

export const CORE_LAYOUT_EXPORTS_V3 = Object.freeze([
  ...CORE_LAYOUT_EXPORTS_V2,
  'air_layout_publish_segments',
  'air_layout_segment_id',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_tree_from_segments',
].sort());

// M289/M349: SCT1 content-info table accessor exports enabled with core
// `abi-v3` (`audit-style-kernel/content-info`). Required since M349: they are
// part of the v3 style namespace (20 exports = 17 abi-v3 + 3 content-info).
export const CORE_STYLE_CONTENT_INFO_EXPORTS = Object.freeze([
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
].sort());

export const CORE_STYLE_EXPORTS_V3 = Object.freeze([
  ...CORE_STYLE_EXPORTS,
  'air_style_publish_segments',
  'air_style_segment_id',
  ...CORE_STYLE_CONTENT_INFO_EXPORTS,
].sort());

export const CORE_RENDER_EXPORTS_V3 = Object.freeze([
  ...CORE_RENDER_EXPORTS_V2,
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
].sort());

export const CORE_NAMESPACE_EXPORTS_V3 = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS_V3,
  style: CORE_STYLE_EXPORTS_V3,
  render: CORE_RENDER_EXPORTS_V3,
  font: CORE_FONT_EXPORTS,
  hit: CORE_HIT_EXPORTS,
  svg: CORE_SVG_EXPORTS,
  anim: CORE_ANIM_EXPORTS,
  arena: CORE_ARENA_EXPORTS,
});

/** All 175 required v3 function exports. */
export const CORE_FUNCTION_EXPORTS_V3 = Object.freeze([
  ...CORE_CORE_EXPORTS,
  ...CORE_ARENA_EXPORTS,
  ...CORE_LAYOUT_EXPORTS_V3,
  ...CORE_STYLE_EXPORTS_V3,
  ...CORE_RENDER_EXPORTS_V3,
  ...CORE_FONT_EXPORTS,
  ...CORE_HIT_EXPORTS,
  ...CORE_SVG_EXPORTS,
  ...CORE_ANIM_EXPORTS,
]);

export const CORE_FUNCTION_EXPORT_COUNT_V3 = 175;

/** The 175 v3 function exports plus the single required `memory` export (176). */
export const CORE_REQUIRED_EXPORTS_V3 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V3,
  CORE_MEMORY_EXPORT,
]);

export const CORE_CAPABILITY_BITS_V3 = Object.freeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
  TEXT: 0x80,
  HIT_TEST: 0x100,
  SVG: 0x200,
  ANIM: 0x400,
  RENDER_EXT: 0x800,
  ARENA_HANDOFF: 0x1000,
  KNOWN_MASK: 0x1ffe,
});

export const CORE_NAMESPACE_CAPABILITY_V3 = Object.freeze({
  layout: CORE_CAPABILITY_BITS_V3.LAYOUT,
  style: CORE_CAPABILITY_BITS_V3.STYLE,
  render: CORE_CAPABILITY_BITS_V3.RENDER,
  font: CORE_CAPABILITY_BITS_V3.FONT,
  hit: CORE_CAPABILITY_BITS_V3.HIT_TEST,
  svg: CORE_CAPABILITY_BITS_V3.SVG,
  anim: CORE_CAPABILITY_BITS_V3.ANIM,
  arena: CORE_CAPABILITY_BITS_V3.ARENA_HANDOFF,
});

// ---------------------------------------------------------------------------
// Core ABI v4 export tables (M367, M375, M348 survey). ONE aggregated profile:
// v4 is strictly additive over v3 and folds in the render kernel's `abi-v4`
// (13 S2e filters/groups exports, M297) and `abi-v5` (5 S2d resources /
// image-item exports, M335) as one exact surface:
//   193 required function exports = core 2 + arena 7 + layout 44 + style 20
//   (content-info trio required) + render 73 (55 v3 + 18) + font 15 + hit 11
//   + svg 9 + anim 12; plus the single `memory` export = 194 required;
//   with the two linker globals (__data_end / __heap_base) = 196 exports.
//   Capability mask 0x7ffe (bits 1..14): bit 13 CAP_RENDER_FILTERS_GROUPS
//   0x2000, bit 14 CAP_RENDER_RESOURCES 0x4000 (feature bits, not namespace
//   bits). No optional group remains.
// ---------------------------------------------------------------------------
export const CORE_WASM_RELATIVE_PATH_V4 = 'crates/audit-core/dist-v4/audit_core.wasm';
export const CORE_ABI_VERSION_V4 = 4;

// 18 additive render exports over the 55-function v3 render namespace.
export const CORE_RENDER_ADDITIVE_EXPORTS_V4 = Object.freeze([
  // 13 S2e filters/groups exports (render abi-v4, M297).
  'air_render_filter_function_count',
  'air_render_filter_function_ptr',
  'air_render_filter_function_stride_floats',
  'air_render_filter_state_count',
  'air_render_filter_state_ptr',
  'air_render_filter_state_stride_floats',
  'air_render_filter_step_count',
  'air_render_filter_step_ptr',
  'air_render_filter_step_stride_floats',
  'air_render_group_count',
  'air_render_group_ptr',
  'air_render_group_stride_floats',
  'air_render_set_blend',
  // 5 S2d resources/image-item exports (render abi-v5, M335).
  'air_render_image_item_count',
  'air_render_image_item_ptr',
  'air_render_image_item_stride_floats',
  'air_render_resource_stride_u32',
  'air_render_set_resources',
]);

export const CORE_RENDER_EXPORTS_V4 = Object.freeze([
  ...CORE_RENDER_EXPORTS_V3,
  ...CORE_RENDER_ADDITIVE_EXPORTS_V4,
].sort());

export const CORE_NAMESPACE_EXPORTS_V4 = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS_V3,
  style: CORE_STYLE_EXPORTS_V3,
  render: CORE_RENDER_EXPORTS_V4,
  font: CORE_FONT_EXPORTS,
  hit: CORE_HIT_EXPORTS,
  svg: CORE_SVG_EXPORTS,
  anim: CORE_ANIM_EXPORTS,
  arena: CORE_ARENA_EXPORTS,
});

/** All 193 required v4 function exports. */
export const CORE_FUNCTION_EXPORTS_V4 = Object.freeze([
  ...CORE_CORE_EXPORTS,
  ...CORE_ARENA_EXPORTS,
  ...CORE_LAYOUT_EXPORTS_V3,
  ...CORE_STYLE_EXPORTS_V3,
  ...CORE_RENDER_EXPORTS_V4,
  ...CORE_FONT_EXPORTS,
  ...CORE_HIT_EXPORTS,
  ...CORE_SVG_EXPORTS,
  ...CORE_ANIM_EXPORTS,
]);

export const CORE_FUNCTION_EXPORT_COUNT_V4 = 193;

/** The 193 v4 function exports plus the single required `memory` export (194). */
export const CORE_REQUIRED_EXPORTS_V4 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V4,
  CORE_MEMORY_EXPORT,
]);

export const CORE_CAPABILITY_BITS_V4 = Object.freeze({
  ...CORE_CAPABILITY_BITS_V3,
  RENDER_FILTERS_GROUPS: 0x2000,
  RENDER_RESOURCES: 0x4000,
  KNOWN_MASK: 0x7ffe,
});

export const CORE_NAMESPACE_CAPABILITY_V4 = Object.freeze({
  layout: CORE_CAPABILITY_BITS_V4.LAYOUT,
  style: CORE_CAPABILITY_BITS_V4.STYLE,
  render: CORE_CAPABILITY_BITS_V4.RENDER,
  font: CORE_CAPABILITY_BITS_V4.FONT,
  hit: CORE_CAPABILITY_BITS_V4.HIT_TEST,
  svg: CORE_CAPABILITY_BITS_V4.SVG,
  anim: CORE_CAPABILITY_BITS_V4.ANIM,
  arena: CORE_CAPABILITY_BITS_V4.ARENA_HANDOFF,
});

// ---------------------------------------------------------------------------
// Core ABI v5 export tables (M396, M418, M439, M456). ONE aggregated profile:
// v5 is strictly additive over v4 and folds in every default-off kernel
// feature slice as one exact surface:
//   239 required function exports = core 2 + arena 7 + layout 53 (+5
//   text-layout-v1, +4 sticky-v1) + style 33 (+8 selector-parse, +5
//   selector-query) + render 88 (+15: 4 S2f abi-v6 + 3 S2i Stage B abi-v7 +
//   2 GEOM-1 abi-v8 + 3 COMP-1 filter-matrix abi-v9 + 3 GEOM-2 bg-geometry
//   abi-v10) + font 18 (+3 atlas-plan) + hit 11 + svg 15 (+6 svg-query) +
//   anim 12; plus the single `memory` export = 240 required; with the two
//   linker globals (__data_end / __heap_base) = 242 exports.
//   Capability mask 0x3fffffe (bits 1..25): bit 15 CAP_RENDER_S2F_CONTEXT
//   0x8000, bit 16 CAP_RENDER_S2I_INSTANCE_RANGE 0x10000, bit 17
//   CAP_RENDER_GEOM_CLIP 0x20000, bit 18 CAP_LAYOUT_TEXT 0x40000, bit 19
//   CAP_STYLE_SELECTOR_PARSE 0x80000, bit 20 CAP_SVG_QUERY 0x100000, bit 21
//   CAP_FONT_ATLAS_PLAN 0x200000, bit 22 CAP_RENDER_FILTER_MATRIX 0x400000,
//   bit 23 CAP_RENDER_BG_GEOMETRY 0x800000, bit 24 CAP_LAYOUT_STICKY_V1
//   0x1000000, bit 25 CAP_STYLE_SELECTOR_QUERY 0x2000000 (feature bits, not
//   namespace bits). No optional group remains.
// ---------------------------------------------------------------------------
export const CORE_WASM_RELATIVE_PATH_V5 = 'crates/audit-core/dist-v5/audit_core.wasm';
export const CORE_ABI_VERSION_V5 = 5;

// 5 additive layout text-layout-v1 exports (M389).
export const CORE_LAYOUT_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
]);

// 4 additive layout sticky-v1 exports (M423, folded into core abi-v5 by M456).
export const CORE_LAYOUT_STICKY_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_set_scroll',
]);

export const CORE_LAYOUT_EXPORTS_V5 = Object.freeze([
  ...CORE_LAYOUT_EXPORTS_V3,
  ...CORE_LAYOUT_ADDITIVE_EXPORTS_V5,
  ...CORE_LAYOUT_STICKY_ADDITIVE_EXPORTS_V5,
].sort());

// 8 additive style selector-parse exports (M392).
export const CORE_STYLE_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_style_selector_abi_version',
  'air_style_selector_error_code',
  'air_style_selector_error_message_len',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_position',
  'air_style_selector_parse',
  'air_style_selector_program_len',
  'air_style_selector_program_ptr',
]);

// 5 additive style selector-query exports (M432, folded into core abi-v5 by
// M456).
export const CORE_STYLE_SELECTOR_QUERY_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_style_selector_query',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
]);

export const CORE_STYLE_EXPORTS_V5 = Object.freeze([
  ...CORE_STYLE_EXPORTS_V3,
  ...CORE_STYLE_ADDITIVE_EXPORTS_V5,
  ...CORE_STYLE_SELECTOR_QUERY_ADDITIVE_EXPORTS_V5,
].sort());

// 15 additive render exports: 4 S2f abi-v6 (M378) + 3 S2i Stage B abi-v7
// (M381) + 2 GEOM-1 abi-v8 (M390) + 3 COMP-1 filter-matrix abi-v9 (M415) +
// 3 GEOM-2 bg-geometry abi-v10 (M424), aggregated into core abi-v5 by M439.
export const CORE_RENDER_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
  'air_render_bg_layer_info_count',
  'air_render_bg_layer_info_ptr',
  'air_render_bg_layer_info_stride_floats',
  'air_render_clip_refbox_stride_u32',
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
  'air_render_set_clip_refbox',
  'air_render_set_context',
]);

export const CORE_RENDER_EXPORTS_V5 = Object.freeze([
  ...CORE_RENDER_EXPORTS_V4,
  ...CORE_RENDER_ADDITIVE_EXPORTS_V5,
].sort());

// 6 additive SVG svg-query exports (M393).
export const CORE_SVG_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
]);

export const CORE_SVG_EXPORTS_V5 = Object.freeze([
  ...CORE_SVG_EXPORTS,
  ...CORE_SVG_ADDITIVE_EXPORTS_V5,
].sort());

// 3 additive font-shaper atlas-plan exports (M395).
export const CORE_FONT_ADDITIVE_EXPORTS_V5 = Object.freeze([
  'fs_atlas_plan',
  'fs_atlas_plan_output_len',
  'fs_atlas_plan_output_ptr',
]);

export const CORE_FONT_EXPORTS_V5 = Object.freeze([
  ...CORE_FONT_EXPORTS,
  ...CORE_FONT_ADDITIVE_EXPORTS_V5,
].sort());

export const CORE_NAMESPACE_EXPORTS_V5 = Object.freeze({
  layout: CORE_LAYOUT_EXPORTS_V5,
  style: CORE_STYLE_EXPORTS_V5,
  render: CORE_RENDER_EXPORTS_V5,
  font: CORE_FONT_EXPORTS_V5,
  hit: CORE_HIT_EXPORTS,
  svg: CORE_SVG_EXPORTS_V5,
  anim: CORE_ANIM_EXPORTS,
  arena: CORE_ARENA_EXPORTS,
});

/** All 239 required v5 function exports. */
export const CORE_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...CORE_CORE_EXPORTS,
  ...CORE_ARENA_EXPORTS,
  ...CORE_LAYOUT_EXPORTS_V5,
  ...CORE_STYLE_EXPORTS_V5,
  ...CORE_RENDER_EXPORTS_V5,
  ...CORE_FONT_EXPORTS_V5,
  ...CORE_HIT_EXPORTS,
  ...CORE_SVG_EXPORTS_V5,
  ...CORE_ANIM_EXPORTS,
]);

export const CORE_FUNCTION_EXPORT_COUNT_V5 = 239;

/** The 239 v5 function exports plus the single required `memory` export (240). */
export const CORE_REQUIRED_EXPORTS_V5 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V5,
  CORE_MEMORY_EXPORT,
]);

export const CORE_CAPABILITY_BITS_V5 = Object.freeze({
  ...CORE_CAPABILITY_BITS_V4,
  RENDER_S2F_CONTEXT: 0x8000,
  RENDER_S2I_INSTANCE_RANGE: 0x10000,
  RENDER_GEOM_CLIP: 0x20000,
  LAYOUT_TEXT: 0x40000,
  STYLE_SELECTOR_PARSE: 0x80000,
  SVG_QUERY: 0x100000,
  FONT_ATLAS_PLAN: 0x200000,
  RENDER_FILTER_MATRIX: 0x400000,
  RENDER_BG_GEOMETRY: 0x800000,
  LAYOUT_STICKY_V1: 0x1000000,
  STYLE_SELECTOR_QUERY: 0x2000000,
  KNOWN_MASK: 0x3fffffe,
});

export const CORE_NAMESPACE_CAPABILITY_V5 = Object.freeze({
  layout: CORE_CAPABILITY_BITS_V5.LAYOUT,
  style: CORE_CAPABILITY_BITS_V5.STYLE,
  render: CORE_CAPABILITY_BITS_V5.RENDER,
  font: CORE_CAPABILITY_BITS_V5.FONT,
  hit: CORE_CAPABILITY_BITS_V5.HIT_TEST,
  svg: CORE_CAPABILITY_BITS_V5.SVG,
  anim: CORE_CAPABILITY_BITS_V5.ANIM,
  arena: CORE_CAPABILITY_BITS_V5.ARENA_HANDOFF,
});

export const CORE_LOADER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'CORE_LOADER_INVALID_OPTIONS',
  INVALID_WASM_SOURCE: 'CORE_LOADER_INVALID_WASM_SOURCE',
  INVALID_BYTES: 'CORE_LOADER_INVALID_BYTES',
  WASM_UNAVAILABLE: 'CORE_LOADER_WASM_UNAVAILABLE',
  WASM_COMPILE_FAILED: 'CORE_LOADER_WASM_COMPILE_FAILED',
  WASM_INSTANTIATE_FAILED: 'CORE_LOADER_WASM_INSTANTIATE_FAILED',
  ASYNC_LOAD_REQUIRED: 'CORE_LOADER_ASYNC_LOAD_REQUIRED',
  INVALID_EXPORTS: 'CORE_LOADER_INVALID_EXPORTS',
  INVALID_MODULE: 'CORE_LOADER_INVALID_MODULE',
  MISSING_EXPORT: 'CORE_LOADER_MISSING_EXPORT',
  INVALID_EXPORT_TYPE: 'CORE_LOADER_INVALID_EXPORT_TYPE',
  MISSING_MEMORY: 'CORE_LOADER_MISSING_MEMORY',
  MULTIPLE_MEMORIES: 'CORE_LOADER_MULTIPLE_MEMORIES',
  INVALID_MEMORY: 'CORE_LOADER_INVALID_MEMORY',
  ABI_VERSION_MISMATCH: 'CORE_LOADER_ABI_VERSION_MISMATCH',
  INVALID_CAPABILITIES: 'CORE_LOADER_INVALID_CAPABILITIES',
  EXPORT_CALL_FAILED: 'CORE_LOADER_EXPORT_CALL_FAILED',
});

export const CORE_ABI_PROFILES = Object.freeze({
  1: Object.freeze({
    abi: 1,
    abiVersion: CORE_ABI_VERSION,
    functionExports: CORE_FUNCTION_EXPORTS,
    functionExportCount: CORE_FUNCTION_EXPORT_COUNT,
    requiredExports: CORE_REQUIRED_EXPORTS,
    optionalFunctionExports: Object.freeze([]),
    optionalFunctionExportCount: 0,
    functionExportsWithOptional: CORE_FUNCTION_EXPORTS,
    functionExportCountWithOptional: CORE_FUNCTION_EXPORT_COUNT,
    capabilityBits: CORE_CAPABILITY_BITS,
    namespaceExports: CORE_NAMESPACE_EXPORTS,
    wasmRelativePath: CORE_WASM_RELATIVE_PATH,
  }),
  2: Object.freeze({
    abi: 2,
    abiVersion: CORE_ABI_VERSION_V2,
    functionExports: CORE_FUNCTION_EXPORTS_V2,
    functionExportCount: CORE_FUNCTION_EXPORT_COUNT_V2,
    requiredExports: CORE_REQUIRED_EXPORTS_V2,
    optionalFunctionExports: Object.freeze([]),
    optionalFunctionExportCount: 0,
    functionExportsWithOptional: CORE_FUNCTION_EXPORTS_V2,
    functionExportCountWithOptional: CORE_FUNCTION_EXPORT_COUNT_V2,
    capabilityBits: CORE_CAPABILITY_BITS_V2,
    namespaceExports: CORE_NAMESPACE_EXPORTS_V2,
    wasmRelativePath: CORE_WASM_RELATIVE_PATH_V2,
  }),
  3: Object.freeze({
    abi: 3,
    abiVersion: CORE_ABI_VERSION_V3,
    functionExports: CORE_FUNCTION_EXPORTS_V3,
    functionExportCount: CORE_FUNCTION_EXPORT_COUNT_V3,
    requiredExports: CORE_REQUIRED_EXPORTS_V3,
    optionalFunctionExports: Object.freeze([]),
    optionalFunctionExportCount: 0,
    functionExportsWithOptional: CORE_FUNCTION_EXPORTS_V3,
    functionExportCountWithOptional: CORE_FUNCTION_EXPORT_COUNT_V3,
    capabilityBits: CORE_CAPABILITY_BITS_V3,
    namespaceExports: CORE_NAMESPACE_EXPORTS_V3,
    wasmRelativePath: CORE_WASM_RELATIVE_PATH_V3,
  }),
  4: Object.freeze({
    abi: 4,
    abiVersion: CORE_ABI_VERSION_V4,
    functionExports: CORE_FUNCTION_EXPORTS_V4,
    functionExportCount: CORE_FUNCTION_EXPORT_COUNT_V4,
    requiredExports: CORE_REQUIRED_EXPORTS_V4,
    optionalFunctionExports: Object.freeze([]),
    optionalFunctionExportCount: 0,
    functionExportsWithOptional: CORE_FUNCTION_EXPORTS_V4,
    functionExportCountWithOptional: CORE_FUNCTION_EXPORT_COUNT_V4,
    capabilityBits: CORE_CAPABILITY_BITS_V4,
    namespaceExports: CORE_NAMESPACE_EXPORTS_V4,
    wasmRelativePath: CORE_WASM_RELATIVE_PATH_V4,
  }),
  5: Object.freeze({
    abi: 5,
    abiVersion: CORE_ABI_VERSION_V5,
    functionExports: CORE_FUNCTION_EXPORTS_V5,
    functionExportCount: CORE_FUNCTION_EXPORT_COUNT_V5,
    requiredExports: CORE_REQUIRED_EXPORTS_V5,
    optionalFunctionExports: Object.freeze([]),
    optionalFunctionExportCount: 0,
    functionExportsWithOptional: CORE_FUNCTION_EXPORTS_V5,
    functionExportCountWithOptional: CORE_FUNCTION_EXPORT_COUNT_V5,
    capabilityBits: CORE_CAPABILITY_BITS_V5,
    namespaceExports: CORE_NAMESPACE_EXPORTS_V5,
    wasmRelativePath: CORE_WASM_RELATIVE_PATH_V5,
  }),
});

export function resolveCoreAbiProfile(abi) {
  const key = abi === undefined || abi === null ? 1 : abi;
  if (key !== 1 && key !== 2 && key !== 3 && key !== 4 && key !== 5) {
    fail(
      CORE_LOADER_ERROR.INVALID_OPTIONS,
      `core-loader: unsupported core ABI profile ${describeValue(abi)} (expected 1, 2, 3, 4 or 5)`,
    );
  }
  return CORE_ABI_PROFILES[key];
}

/**
 * Resolve `options.abi` to one or more candidate profiles. Accepts a single
 * ABI number (1..5, default 1) or a non-empty array of ABI numbers (for
 * example `[4, 5]`: accept an ABI v4 or v5 core, selecting the profile whose
 * `air_core_abi_version()` matches the loaded exports). Unknown entries fail
 * closed with `CORE_LOADER_INVALID_OPTIONS`.
 */
export function resolveCoreAbiProfiles(abi) {
  if (abi === undefined || abi === null) return Object.freeze([CORE_ABI_PROFILES[1]]);
  if (Array.isArray(abi)) {
    if (abi.length === 0) {
      fail(
        CORE_LOADER_ERROR.INVALID_OPTIONS,
        'core-loader: options.abi profile array must not be empty',
      );
    }
    const out = [];
    const seen = new Set();
    for (const item of abi) {
      if (item !== 1 && item !== 2 && item !== 3 && item !== 4 && item !== 5) {
        fail(
          CORE_LOADER_ERROR.INVALID_OPTIONS,
          `core-loader: unsupported core ABI profile ${describeValue(item)} in options.abi (expected 1, 2, 3, 4 or 5)`,
        );
      }
      if (!seen.has(item)) {
        seen.add(item);
        out.push(CORE_ABI_PROFILES[item]);
      }
    }
    return Object.freeze(out);
  }
  return Object.freeze([resolveCoreAbiProfile(abi)]);
}

function lowestAbiProfile(profiles) {
  let lowest = profiles[0];
  for (const profile of profiles) {
    if (profile.abiVersion < lowest.abiVersion) lowest = profile;
  }
  return lowest;
}

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'source',
  'missing',
  'invalid',
  'memories',
  'memoryExport',
  'abiVersion',
  'expected',
  'capabilities',
  'unknownBits',
  'reservedBit',
  'exportName',
  'expectedPath',
]);

export class CoreLoaderError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'CoreLoaderError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.details = Object.freeze(detailObject);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (detailObject[key] !== undefined) this[key] = detailObject[key];
    }
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

const OWN = Object.prototype.hasOwnProperty;
const WASM_HEADER_BYTES = 8;

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

function describeValue(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') return `number ${String(value)}`;
  if (typeof value === 'bigint') return `bigint ${String(value)}`;
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return `string(${JSON.stringify(value)})`;
  return typeof value;
}

function fail(code, message, details) {
  throw new CoreLoaderError(message, code, details);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isThenable(value) {
  return Boolean(
    value
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.then === 'function',
  );
}

function isByteSource(value) {
  return value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(value);
}

// ---------------------------------------------------------------------------
// Options / WebAssembly resolution
// ---------------------------------------------------------------------------

function assertOptions(options) {
  if (options === undefined) return {};
  if (!isPlainRecord(options)) {
    fail(CORE_LOADER_ERROR.INVALID_OPTIONS, `core-loader: options must be a plain object, got ${describeValue(options)}`);
  }
  if (options.imports !== undefined && options.imports !== null && !isPlainRecord(options.imports)) {
    fail(
      CORE_LOADER_ERROR.INVALID_OPTIONS,
      `core-loader: options.imports must be an object, got ${describeValue(options.imports)}`,
    );
  }
  if (options.instantiate !== undefined && options.instantiate !== null && typeof options.instantiate !== 'function') {
    fail(
      CORE_LOADER_ERROR.INVALID_OPTIONS,
      `core-loader: options.instantiate must be a function, got ${describeValue(options.instantiate)}`,
    );
  }
  if (options.abi !== undefined) {
    if (Array.isArray(options.abi)) {
      if (options.abi.length === 0) {
        fail(
          CORE_LOADER_ERROR.INVALID_OPTIONS,
          'core-loader: options.abi profile array must not be empty',
        );
      }
      for (const item of options.abi) {
        if (item !== 1 && item !== 2 && item !== 3 && item !== 4 && item !== 5) {
          fail(
            CORE_LOADER_ERROR.INVALID_OPTIONS,
            `core-loader: options.abi entries must be 1, 2, 3, 4 or 5, got ${describeValue(item)}`,
          );
        }
      }
    } else if (options.abi !== 1 && options.abi !== 2 && options.abi !== 3 && options.abi !== 4 && options.abi !== 5) {
      fail(
        CORE_LOADER_ERROR.INVALID_OPTIONS,
        `core-loader: options.abi must be 1, 2, 3, 4 or 5 (or an array of them), got ${describeValue(options.abi)}`,
      );
    }
  }
  return options;
}

function resolveWebAssembly(options) {
  for (const key of ['WebAssembly', 'webAssembly']) {
    if (OWN.call(options, key) && options[key] !== undefined) {
      const candidate = options[key];
      if (candidate === null) return null;
      if (!isObjectLike(candidate)) return null;
      return candidate;
    }
  }
  return typeof WebAssembly !== 'undefined' ? WebAssembly : null;
}

function wasmUnavailableError(detail) {
  return new CoreLoaderError(
    `core-loader: WebAssembly is not available${detail ? ` (${detail})` : ''}; inject options.WebAssembly, wasm exports, or an instantiate function`,
    CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
}

function asyncLoadRequired() {
  return new CoreLoaderError(
    'core-loader: wasm source/instantiate is asynchronous; use loadCoreWasmAsync(...) or pass resolved bytes/exports',
    CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
}

function missingSourceError() {
  return new CoreLoaderError(
    `core-loader: unified core wasm source is required (${CORE_WASM_RELATIVE_PATH}); pass wasmBytes/bytes/embeddedBytes, a wasmModule/module, exports/wasmExports, instance, loadBytes, or instantiate`,
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    { expectedPath: CORE_WASM_RELATIVE_PATH },
  );
}

function isWasmModuleLike(value, WA) {
  if (!value || typeof value !== 'object') return false;
  if (WA && typeof WA.Module === 'function') {
    try {
      if (value instanceof WA.Module) return true;
    } catch {
      // fall through to global/tag probes
    }
  }
  if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.Module === 'function') {
    try {
      if (value instanceof WebAssembly.Module) return true;
    } catch {
      // fall through to tag probe
    }
  }
  try {
    return Object.prototype.toString.call(value) === '[object WebAssembly.Module]';
  } catch {
    return false;
  }
}

function looksLikeCoreExports(value) {
  if (!isPlainRecord(value) || isByteSource(value)) return false;
  if (isWasmModuleLike(value, null)) return false;
  try {
    return 'air_core_abi_version' in value
      || 'air_core_capabilities' in value
      || 'memory' in value
      || 'air_layout_session_new' in value
      || 'air_style_session_new' in value
      || 'air_render_session_new' in value
      || 'air_hit_session_new' in value
      || 'air_svg_session_new' in value
      || 'air_anim_session_new' in value
      || 'air_arena_handoff_abi_version' in value
      || 'fs_parse_face' in value;
  } catch {
    return false;
  }
}

function extractInstanceExports(value) {
  if (!isPlainRecord(value)) return null;
  let candidate;
  try {
    candidate = value.exports;
  } catch {
    return null;
  }
  if (!isPlainRecord(candidate) || isByteSource(candidate)) return null;
  return candidate;
}

function extractExportsFromResult(value) {
  if (!isObjectLike(value)) return null;
  if (isPlainRecord(value)) {
    let instance;
    try {
      instance = value.instance;
    } catch {
      instance = undefined;
    }
    const fromWrappedInstance = extractInstanceExports(instance);
    if (fromWrappedInstance) return fromWrappedInstance;
    const fromInstance = extractInstanceExports(value);
    if (fromInstance) return fromInstance;
  }
  if (looksLikeCoreExports(value)) return value;
  return null;
}

// ---------------------------------------------------------------------------
// Byte normalization / wasm header guard
// ---------------------------------------------------------------------------

function normalizeWasmBytes(value, label = 'wasmBytes') {
  try {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
    if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
      return new Uint8Array(value.slice(0));
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
      `core-loader: ${label} could not be read as bytes: ${errorMessage(err)}`,
      { source: label, cause: err },
    );
  }
  if (Array.isArray(value)) {
    const out = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const byte = value[i];
      if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) {
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: ${label}[${i}] is not a byte (0..255), got ${describeValue(byte)}`,
          { source: label, index: i },
        );
      }
      out[i] = byte;
    }
    return out;
  }
  fail(
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    `core-loader: ${label} must be a Uint8Array, ArrayBuffer, ArrayBufferView, or byte array, got ${describeValue(value)}`,
    { source: label },
  );
  return new Uint8Array(0);
}

function assertWasmHeader(bytes, label = 'wasmBytes') {
  if (bytes.length === 0) {
    fail(CORE_LOADER_ERROR.INVALID_BYTES, `core-loader: ${label} is empty`, { source: label });
  }
  if (bytes.length < WASM_HEADER_BYTES) {
    fail(
      CORE_LOADER_ERROR.INVALID_BYTES,
      `core-loader: ${label} is truncated (${bytes.length} bytes, need at least ${WASM_HEADER_BYTES})`,
      { source: label },
    );
  }
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    fail(CORE_LOADER_ERROR.INVALID_BYTES, `core-loader: ${label} has an invalid wasm magic header`, { source: label });
  }
  if (bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00) {
    fail(
      CORE_LOADER_ERROR.INVALID_BYTES,
      `core-loader: ${label} uses unsupported wasm binary version ${bytes[4]}.${bytes[5]}.${bytes[6]}.${bytes[7]} (expected 1.0.0.0)`,
      { source: label },
    );
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Source resolution
// ---------------------------------------------------------------------------

const MODULE_SOURCE_KEYS = Object.freeze([
  'wasmModule',
  'module',
  'WebAssemblyModule',
  'webAssemblyModule',
]);

const BYTES_SOURCE_KEYS = Object.freeze([
  'wasmBytes',
  'bytes',
  'embeddedBytes',
]);

const LOADER_SOURCE_KEYS = Object.freeze([
  'loadBytes',
  'loadWasmBytes',
]);

function pickDirectExports(options) {
  for (const key of ['exports', 'wasmExports']) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    if (!isPlainRecord(value) || isByteSource(value)) {
      fail(
        CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
        `core-loader: options.${key} must be a wasm exports object, got ${describeValue(value)}`,
        { source: key },
      );
    }
    return value;
  }
  for (const key of ['instance', 'wasmInstance']) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    const exportsObj = extractInstanceExports(value);
    if (!exportsObj) {
      fail(
        CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
        `core-loader: options.${key} must be an instance-like object exposing an exports object, got ${describeValue(value)}`,
        { source: key },
      );
    }
    return exportsObj;
  }
  return null;
}

function resolveSourceSync(options) {
  for (const key of MODULE_SOURCE_KEYS) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    if (isThenable(value)) throw asyncLoadRequired();
    return { value, source: key, kindHint: 'module', loose: false };
  }
  for (const key of BYTES_SOURCE_KEYS) {
    const value = options[key];
    if (value === undefined || value === null) continue;
    if (isThenable(value)) throw asyncLoadRequired();
    return { value, source: key, kindHint: 'bytes', loose: false };
  }
  for (const key of LOADER_SOURCE_KEYS) {
    const loader = options[key];
    if (loader === undefined || loader === null) continue;
    if (typeof loader === 'function') {
      let loaded;
      try {
        loaded = loader();
      } catch (err) {
        if (err instanceof CoreLoaderError) throw err;
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: options.${key} failed: ${errorMessage(err)}`,
          { source: key, cause: err },
        );
      }
      if (isThenable(loaded)) throw asyncLoadRequired();
      if (loaded === undefined || loaded === null) {
        fail(CORE_LOADER_ERROR.INVALID_WASM_SOURCE, `core-loader: options.${key} returned no wasm source`, { source: key });
      }
      return { value: loaded, source: key, loose: true };
    }
    if (isThenable(loader)) throw asyncLoadRequired();
    return { value: loader, source: key, loose: true };
  }
  return null;
}

async function resolveSourceAsync(options) {
  for (const key of MODULE_SOURCE_KEYS) {
    let value = options[key];
    if (value === undefined || value === null) continue;
    if (isThenable(value)) {
      try {
        value = await value;
      } catch (err) {
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          { source: key, cause: err },
        );
      }
    }
    if (value === undefined || value === null) {
      fail(CORE_LOADER_ERROR.INVALID_WASM_SOURCE, `core-loader: options.${key} resolved to no wasm module`, { source: key });
    }
    return { value, source: key, kindHint: 'module', loose: false };
  }
  for (const key of BYTES_SOURCE_KEYS) {
    let value = options[key];
    if (value === undefined || value === null) continue;
    if (isThenable(value)) {
      try {
        value = await value;
      } catch (err) {
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          { source: key, cause: err },
        );
      }
    }
    if (value === undefined || value === null) {
      fail(CORE_LOADER_ERROR.INVALID_WASM_SOURCE, `core-loader: options.${key} resolved to no wasm bytes`, { source: key });
    }
    return { value, source: key, kindHint: 'bytes', loose: false };
  }
  for (const key of LOADER_SOURCE_KEYS) {
    let loader = options[key];
    if (loader === undefined || loader === null) continue;
    if (isThenable(loader)) {
      try {
        loader = await loader;
      } catch (err) {
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          { source: key, cause: err },
        );
      }
    }
    let loaded;
    if (typeof loader === 'function') {
      try {
        loaded = await loader();
      } catch (err) {
        if (err instanceof CoreLoaderError) throw err;
        fail(
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
          `core-loader: options.${key} failed: ${errorMessage(err)}`,
          { source: key, cause: err },
        );
      }
      if (loaded === undefined || loaded === null) {
        fail(CORE_LOADER_ERROR.INVALID_WASM_SOURCE, `core-loader: options.${key} returned no wasm source`, { source: key });
      }
      return { value: loaded, source: key, loose: true };
    }
    return { value: loader, source: key, loose: true };
  }
  return null;
}

function classifyExplicitSource(resolved, WA) {
  if (resolved.kindHint === 'module') {
    if (!isWasmModuleLike(resolved.value, WA)) {
      fail(
        CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
        `core-loader: options.${resolved.source} must be a WebAssembly.Module, got ${describeValue(resolved.value)}`,
        { source: resolved.source },
      );
    }
    return { kind: 'module', module: resolved.value };
  }
  const bytes = assertWasmHeader(normalizeWasmBytes(resolved.value, resolved.source), resolved.source);
  return { kind: 'bytes', bytes };
}

function classifyLooseSource(resolved, WA) {
  const value = resolved.value;
  if (isPlainRecord(value) && !isByteSource(value) && !Array.isArray(value)) {
    if (isWasmModuleLike(value, WA)) return { kind: 'module', module: value };
    const exportsObj = extractExportsFromResult(value);
    if (exportsObj) return { kind: 'exports', exports: exportsObj };
  }
  const bytes = assertWasmHeader(normalizeWasmBytes(value, resolved.source), resolved.source);
  return { kind: 'bytes', bytes };
}

// ---------------------------------------------------------------------------
// Module metadata validation (pre-instantiation)
// ---------------------------------------------------------------------------

function resolveModuleMetadataFn(module, WA) {
  if (WA && WA.Module && typeof WA.Module.exports === 'function') {
    return (target) => WA.Module.exports(target);
  }
  if (
    typeof WebAssembly !== 'undefined'
    && typeof WebAssembly.Module === 'function'
    && typeof WebAssembly.Module.exports === 'function'
    && module instanceof WebAssembly.Module
  ) {
    return (target) => WebAssembly.Module.exports(target);
  }
  return null;
}

function readModuleExportEntries(module, metadataFn) {
  let entries;
  try {
    entries = metadataFn(module);
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.INVALID_MODULE,
      `core-loader: WebAssembly.Module.exports failed: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  if (!Array.isArray(entries)) {
    fail(
      CORE_LOADER_ERROR.INVALID_MODULE,
      `core-loader: WebAssembly.Module.exports returned ${describeValue(entries)} instead of an export descriptor array`,
    );
  }
  return entries;
}

function validateModuleExportEntries(entries, profile = CORE_ABI_PROFILES[1]) {
  const kinds = new Map();
  const memories = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || typeof entry.kind !== 'string') {
      fail(
        CORE_LOADER_ERROR.INVALID_MODULE,
        `core-loader: malformed module export descriptor at index ${i}`,
        { index: i },
      );
    }
    kinds.set(entry.name, entry.kind);
    if (entry.kind === 'memory') memories.push(entry.name);
  }

  const missing = [];
  const invalid = [];
  for (const name of profile.functionExports) {
    if (!kinds.has(name)) {
      missing.push(name);
    } else if (kinds.get(name) !== 'function') {
      invalid.push({ name, reason: `expected export kind "function", got "${kinds.get(name)}"` });
    }
  }
  if (missing.length > 0) {
    fail(
      CORE_LOADER_ERROR.MISSING_EXPORT,
      `core-loader: unified core module is missing ${missing.length} required export(s): ${missing.join(', ')}`,
      { missing },
    );
  }
  if (invalid.length > 0) {
    fail(
      CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
      `core-loader: unified core module exports the wrong kind for ${invalid.length} export(s): ${invalid.map((item) => `${item.name} (${item.reason})`).join(', ')}`,
      { invalid },
    );
  }
  if (memories.length === 0) {
    fail(
      CORE_LOADER_ERROR.MISSING_MEMORY,
      'core-loader: unified core module does not export a memory',
    );
  }
  if (memories.length > 1) {
    fail(
      CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
      `core-loader: unified core module exports ${memories.length} memories (${memories.join(', ')}); exactly one shared memory is required`,
      { memories },
    );
  }
  if (memories[0] !== CORE_MEMORY_EXPORT) {
    fail(
      CORE_LOADER_ERROR.MISSING_MEMORY,
      `core-loader: unified core module exports its single memory as "${memories[0]}"; it must be named "${CORE_MEMORY_EXPORT}"`,
      { memoryExport: memories[0], expected: CORE_MEMORY_EXPORT },
    );
  }
}

function validateModuleMetadataInternal(module, WA, profile = CORE_ABI_PROFILES[1]) {
  const metadataFn = resolveModuleMetadataFn(module, WA);
  if (!metadataFn) return;
  validateModuleExportEntries(readModuleExportEntries(module, metadataFn), profile);
}

/**
 * Validate a `WebAssembly.Module` against the unified core export contract
 * (all function exports of the selected ABI profile + exactly one memory
 * named `memory`) before instantiation. Runtime values
 * (`air_core_abi_version` / `air_core_capabilities`) still require
 * instantiation and `validateCoreExports`.
 *
 * Options: `abi` selects the profile (1 default: 109 functions; 2: 156
 * functions; 3: 175 required functions incl. the content-info trio; 4: 193
 * required functions incl. the 18 additive render exports; 5: 239 required
 * functions incl. the 46 additive v5 slice exports; an array of ABI numbers
 * selects the lowest-abi candidate for this metadata pre-check and defers
 * exact profile selection to `validateCoreExports`).
 * Returns the validated module for chaining;
 * throws `CoreLoaderError` (`MISSING_EXPORT`, `INVALID_EXPORT_TYPE`,
 * `MISSING_MEMORY`, `MULTIPLE_MEMORIES`, `INVALID_MODULE`).
 */
export function validateCoreModule(module, options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  const profile = profiles.length === 1 ? profiles[0] : lowestAbiProfile(profiles);
  const WA = resolveWebAssembly(opts);
  if (!isWasmModuleLike(module, WA)) {
    fail(
      CORE_LOADER_ERROR.INVALID_MODULE,
      `core-loader: validateCoreModule requires a WebAssembly.Module, got ${describeValue(module)}`,
    );
  }
  const metadataFn = resolveModuleMetadataFn(module, WA);
  if (!metadataFn) {
    fail(
      CORE_LOADER_ERROR.INVALID_MODULE,
      'core-loader: WebAssembly.Module.exports metadata is unavailable; instantiate the module and call validateCoreExports instead',
    );
  }
  validateModuleExportEntries(readModuleExportEntries(module, metadataFn), profile);
  return module;
}

// ---------------------------------------------------------------------------
// Runtime export validation
// ---------------------------------------------------------------------------

function isMemoryLike(value) {
  if (!value || typeof value !== 'object') return false;
  let buffer;
  let grow;
  try {
    buffer = value.buffer;
    grow = value.grow;
  } catch {
    return false;
  }
  if (typeof grow === 'function' && buffer && typeof buffer === 'object' && typeof buffer.byteLength === 'number') {
    return true;
  }
  try {
    return Object.prototype.toString.call(value) === '[object WebAssembly.Memory]';
  } catch {
    return false;
  }
}

/**
 * Validate an `air_core_capabilities()` u32 bitmask. Mirrors the capability
 * router contract: must be a uint32 integer, bit 0 (reserved) must be 0 and
 * no bits outside the profile's known mask may be set. `options.abi`
 * selects the profile (1 default: 0x7e; 2: 0xffe; 3: 0x1ffe; 4: 0x7ffe;
 * 5: 0x3fffffe; an array accepts the mask when any candidate profile accepts
 * it). Returns the normalized unsigned mask.
 */
export function validateCoreCapabilities(value, options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  if (profiles.length === 1) return validateCoreCapabilitiesWithProfile(value, profiles[0]);
  let firstError = null;
  for (const profile of profiles) {
    try {
      return validateCoreCapabilitiesWithProfile(value, profile);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  throw firstError;
}

function validateCoreCapabilitiesWithProfile(value, profile) {
  const bits = profile.capabilityBits;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail(
      CORE_LOADER_ERROR.INVALID_CAPABILITIES,
      `core-loader: air_core_capabilities must be a uint32 integer bitmask, got ${describeValue(value)}`,
      { capabilities: value },
    );
  }
  const mask = value >>> 0;
  if ((mask & bits.RESERVED) !== 0) {
    fail(
      CORE_LOADER_ERROR.INVALID_CAPABILITIES,
      `core-loader: air_core_capabilities sets reserved bit 0 (mask ${mask}); reserved bit must be 0`,
      { capabilities: mask, reservedBit: true },
    );
  }
  const unknown = (mask & ~bits.KNOWN_MASK) >>> 0;
  if (unknown !== 0) {
    fail(
      CORE_LOADER_ERROR.INVALID_CAPABILITIES,
      `core-loader: air_core_capabilities carries unknown bits 0x${unknown.toString(16)} (mask ${mask}); refusing an unrecognised capability mask`,
      { capabilities: mask, unknownBits: unknown },
    );
  }
  return mask;
}

function callCoreExport(exportsObj, name) {
  let fn;
  try {
    fn = exportsObj[name];
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
      `core-loader: reading export ${name} threw: ${errorMessage(err)}`,
      { exportName: name, cause: err },
    );
  }
  if (typeof fn !== 'function') {
    fail(
      CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
      `core-loader: export ${name} is not callable`,
      { invalid: [{ name, reason: `expected function, got ${typeof fn}` }] },
    );
  }
  try {
    return fn.call(exportsObj);
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
      `core-loader: ${name}() threw: ${errorMessage(err)}`,
      { exportName: name, cause: err },
    );
  }
  return undefined;
}

/**
 * Validate an instantiated unified core exports object fail-closed: all
 * function exports of the selected ABI profile present and callable, exactly
 * one memory export named `memory` with a numeric-byteLength buffer,
 * `air_core_abi_version() === profile.abiVersion` and a valid
 * `air_core_capabilities()` bitmask under that profile's known mask.
 *
 * Options: `abi` selects the profile (1 default: 109 functions / abi 1 /
 * caps 0x7e; 2: 156 functions / abi 2 / caps 0xffe; 3: 175 required
 * functions incl. the content-info trio / abi 3 / caps 0x1ffe; 4: 193
 * required functions incl. the 18 additive render exports / abi 4 / caps
 * 0x7ffe; 5: 239 required functions incl. the 46 additive v5 slice exports /
 * abi 5 / caps 0x3fffffe). An array of ABI numbers (for example `[4, 5]`)
 * accepts a core matching any listed profile: the profile is selected from
 * the core's own `air_core_abi_version()` probe (fail-closed when it matches
 * none).
 *
 * Returns `{ exports, memory, capabilities }`; throws `CoreLoaderError`.
 */
export function validateCoreExports(exportsObj, options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  if (!isPlainRecord(exportsObj) || isByteSource(exportsObj) || isWasmModuleLike(exportsObj, null)) {
    fail(
      CORE_LOADER_ERROR.INVALID_EXPORTS,
      `core-loader: validateCoreExports requires a wasm exports object, got ${describeValue(exportsObj)}`,
    );
  }
  const profile = profiles.length === 1 ? profiles[0] : selectProfileForExports(exportsObj, profiles);
  return validateCoreExportsWithProfile(exportsObj, profile);
}

function selectProfileForExports(exportsObj, profiles) {
  let probed;
  try {
    const fn = exportsObj.air_core_abi_version;
    if (typeof fn === 'function') probed = fn.call(exportsObj);
  } catch {
    probed = undefined;
  }
  for (const profile of profiles) {
    if (profile.abiVersion === probed) return profile;
  }
  // Unknown/absent probe: validate against the first candidate so the
  // caller gets the precise missing-export or ABI-mismatch error.
  return profiles[0];
}

function validateCoreExportsWithProfile(exportsObj, profile) {
  const missing = [];
  const invalid = [];
  for (const name of profile.functionExports) {
    let present = false;
    let value;
    try {
      present = name in exportsObj;
      if (present) value = exportsObj[name];
    } catch (err) {
      invalid.push({ name, reason: `export read threw: ${errorMessage(err)}` });
      continue;
    }
    if (!present || value === undefined) {
      missing.push(name);
      continue;
    }
    if (typeof value !== 'function') {
      invalid.push({ name, reason: `expected function, got ${typeof value}` });
    }
  }
  if (missing.length > 0) {
    fail(
      CORE_LOADER_ERROR.MISSING_EXPORT,
      `core-loader: unified core exports are missing ${missing.length} required export(s): ${missing.join(', ')}`,
      { missing },
    );
  }
  if (invalid.length > 0) {
    fail(
      CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
      `core-loader: unified core exports have the wrong type for ${invalid.length} export(s): ${invalid.map((item) => `${item.name} (${item.reason})`).join(', ')}`,
      { invalid },
    );
  }
  let hasMemory = false;
  let memoryValue;
  try {
    hasMemory = CORE_MEMORY_EXPORT in exportsObj;
    if (hasMemory) memoryValue = exportsObj[CORE_MEMORY_EXPORT];
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.INVALID_MEMORY,
      `core-loader: reading the memory export threw: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  if (!hasMemory || memoryValue === undefined) {
    fail(
      CORE_LOADER_ERROR.MISSING_MEMORY,
      `core-loader: unified core exports are missing the required "${CORE_MEMORY_EXPORT}" memory export`,
    );
  }
  if (!isMemoryLike(memoryValue)) {
    fail(
      CORE_LOADER_ERROR.INVALID_MEMORY,
      `core-loader: export "${CORE_MEMORY_EXPORT}" is not a wasm memory (expected an object with a grow() method and a buffer with numeric byteLength)`,
    );
  }
  const extraMemories = [];
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (err) {
    fail(
      CORE_LOADER_ERROR.INVALID_EXPORTS,
      `core-loader: enumerating wasm exports threw: ${errorMessage(err)}`,
      { cause: err },
    );
  }
  for (const key of keys) {
    if (key === CORE_MEMORY_EXPORT) continue;
    let value;
    try {
      value = exportsObj[key];
    } catch {
      continue;
    }
    if (isMemoryLike(value)) extraMemories.push(key);
  }
  if (extraMemories.length > 0) {
    const memories = [CORE_MEMORY_EXPORT, ...extraMemories];
    fail(
      CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
      `core-loader: unified core exports ${memories.length} memories (${memories.join(', ')}); exactly one shared memory is required`,
      { memories },
    );
  }

  const rawAbiVersion = callCoreExport(exportsObj, 'air_core_abi_version');
  if (typeof rawAbiVersion !== 'number' || rawAbiVersion !== profile.abiVersion) {
    fail(
      CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
      `core-loader: unsupported unified core ABI version ${describeValue(rawAbiVersion)} (expected ${profile.abiVersion})`,
      { abiVersion: rawAbiVersion, expected: profile.abiVersion },
    );
  }

  const rawCapabilities = callCoreExport(exportsObj, 'air_core_capabilities');
  const capabilities = validateCoreCapabilities(rawCapabilities, { abi: profile.abi });

  return { exports: exportsObj, memory: memoryValue, capabilities };
}

// ---------------------------------------------------------------------------
// Instantiation helpers
// ---------------------------------------------------------------------------

function isCompileError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.name === 'CompileError') return true;
  try {
    return Object.prototype.toString.call(err) === '[object WebAssembly.CompileError]';
  } catch {
    return false;
  }
}

function wrapCompileFailure(err, prefix) {
  return new CoreLoaderError(
    `${prefix}: ${errorMessage(err)}`,
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
    { cause: err },
  );
}

function wrapInstantiateFailure(err, prefix) {
  if (isCompileError(err)) return wrapCompileFailure(err, prefix);
  return new CoreLoaderError(
    `${prefix}: ${errorMessage(err)}`,
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
    { cause: err },
  );
}

function instantiateModuleViaInstance(moduleObj, WA, imports, prefix) {
  if (typeof WA.Instance !== 'function') {
    throw new CoreLoaderError(
      `${prefix}: injected WebAssembly namespace does not provide an Instance constructor`,
      CORE_LOADER_ERROR.WASM_UNAVAILABLE,
    );
  }
  let instance;
  try {
    instance = new WA.Instance(moduleObj, imports);
  } catch (err) {
    throw wrapInstantiateFailure(err, prefix);
  }
  const exportsObj = extractExportsFromResult(instance);
  if (!exportsObj) {
    throw new CoreLoaderError(
      `${prefix}: WebAssembly.Instance did not expose an exports object`,
      CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
    );
  }
  return exportsObj;
}

function instantiateCoreSync(source, WA, opts, profile = CORE_ABI_PROFILES[1]) {
  const imports = opts.imports || {};
  if (source.kind === 'module') validateModuleMetadataInternal(source.module, WA, profile);

  if (typeof opts.instantiate === 'function') {
    const input = source.kind === 'module' ? source.module : source.bytes;
    let result;
    try {
      result = opts.instantiate(input, imports);
    } catch (err) {
      if (err instanceof CoreLoaderError) throw err;
      throw wrapInstantiateFailure(err, 'core-loader: injected instantiate failed');
    }
    if (isThenable(result)) throw asyncLoadRequired();
    const exportsObj = extractExportsFromResult(result);
    if (!exportsObj) {
      throw new CoreLoaderError(
        'core-loader: injected instantiate did not return wasm exports or an Instance',
        CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return exportsObj;
  }

  if (!WA) throw wasmUnavailableError('sync load requires WebAssembly.Module/Instance');

  let moduleObj;
  if (source.kind === 'module') {
    moduleObj = source.module;
  } else {
    if (typeof WA.Module !== 'function') {
      throw new CoreLoaderError(
        'core-loader: injected WebAssembly namespace does not provide a Module constructor',
        CORE_LOADER_ERROR.WASM_UNAVAILABLE,
      );
    }
    try {
      moduleObj = new WA.Module(source.bytes);
    } catch (err) {
      throw wrapCompileFailure(err, 'core-loader: failed to compile unified core wasm');
    }
    validateModuleMetadataInternal(moduleObj, WA, profile);
  }
  return instantiateModuleViaInstance(moduleObj, WA, imports, 'core-loader: failed to instantiate unified core wasm');
}

async function instantiateCoreAsync(source, WA, opts, profile = CORE_ABI_PROFILES[1]) {
  const imports = opts.imports || {};
  if (source.kind === 'module') validateModuleMetadataInternal(source.module, WA, profile);

  if (typeof opts.instantiate === 'function') {
    const input = source.kind === 'module' ? source.module : source.bytes;
    let result;
    try {
      result = await opts.instantiate(input, imports);
    } catch (err) {
      if (err instanceof CoreLoaderError) throw err;
      throw wrapInstantiateFailure(err, 'core-loader: injected async instantiate failed');
    }
    const exportsObj = extractExportsFromResult(result);
    if (!exportsObj) {
      throw new CoreLoaderError(
        'core-loader: injected instantiate did not return wasm exports or an Instance',
        CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return exportsObj;
  }

  if (!WA) throw wasmUnavailableError('async load requires WebAssembly.instantiate or injected instantiate');

  if (typeof WA.instantiate === 'function') {
    const input = source.kind === 'module' ? source.module : source.bytes;
    let result;
    try {
      result = await WA.instantiate(input, imports);
    } catch (err) {
      throw wrapInstantiateFailure(err, 'core-loader: failed to compile/instantiate unified core wasm');
    }
    const exportsObj = extractExportsFromResult(result);
    if (!exportsObj) {
      throw new CoreLoaderError(
        'core-loader: WebAssembly.instantiate did not return wasm exports or an Instance',
        CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
      );
    }
    return exportsObj;
  }

  return instantiateCoreSync(source, WA, { ...opts, instantiate: undefined }, profile);
}

// ---------------------------------------------------------------------------
// Public loaders
// ---------------------------------------------------------------------------

/**
 * Synchronously load and validate the unified core wasm.
 *
 * Options (first matching source wins):
 *   - `exports` / `wasmExports`: an already-instantiated exports object;
 *   - `instance` / `wasmInstance`: an instance-like object with `.exports`;
 *   - `wasmModule` / `module` / `WebAssemblyModule` / `webAssemblyModule`:
 *     a `WebAssembly.Module` (export contract checked before instantiation);
 *   - `wasmBytes` / `bytes` / `embeddedBytes`: wasm bytes
 *     (`Uint8Array`, `ArrayBuffer`, `ArrayBufferView`, byte array);
 *   - `loadBytes` / `loadWasmBytes`: bytes value, or a sync function
 *     returning bytes / a module / an instance / exports.
 *   - `WebAssembly` / `webAssembly`: injected WebAssembly namespace;
 *     `null` explicitly disables the global fallback.
 *   - `instantiate`: injected sync `(input, imports) => instance | exports |
 *     { instance }`; a Promise result throws `ASYNC_LOAD_REQUIRED`.
 *   - `imports`: wasm import object (default `{}`).
 *   - `abi`: core ABI profile: 1 (default: 109 functions / abi 1 / caps
 *     0x7e), 2 (156 functions / abi 2 / caps 0xffe), 3 (175 required
 *     functions / abi 3 / caps 0x1ffe), 4 (193 required functions / abi 4 /
 *     caps 0x7ffe) or 5 (239 required functions / abi 5 / caps 0x3fffffe), or
 *     a non-empty array of those numbers (for example `[4, 5]`): the
 *     metadata pre-check uses the lowest listed profile and the final
 *     validation selects the profile matching the core's
 *     `air_core_abi_version()` probe.
 *
 * Returns `{ exports, memory, capabilities }`; throws `CoreLoaderError`.
 */
export function loadCoreWasm(options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  const metadataProfile = profiles.length === 1 ? profiles[0] : lowestAbiProfile(profiles);
  const direct = pickDirectExports(opts);
  if (direct) return validateCoreExports(direct, opts);

  const resolved = resolveSourceSync(opts);
  if (!resolved) throw missingSourceError();
  const WA = resolveWebAssembly(opts);
  const source = resolved.loose ? classifyLooseSource(resolved, WA) : classifyExplicitSource(resolved, WA);
  if (source.kind === 'exports') return validateCoreExports(source.exports, opts);
  return validateCoreExports(instantiateCoreSync(source, WA, opts, metadataProfile), opts);
}

/**
 * Asynchronously load and validate the unified core wasm. Accepts the same
 * options as `loadCoreWasm`, plus Promise-valued sources / `loadBytes`
 * functions and `WebAssembly.instantiate`.
 */
export async function loadCoreWasmAsync(options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  const metadataProfile = profiles.length === 1 ? profiles[0] : lowestAbiProfile(profiles);
  const direct = pickDirectExports(opts);
  if (direct) return validateCoreExports(direct, opts);

  const resolved = await resolveSourceAsync(opts);
  if (!resolved) throw missingSourceError();
  const WA = resolveWebAssembly(opts);
  const source = resolved.loose ? classifyLooseSource(resolved, WA) : classifyExplicitSource(resolved, WA);
  if (source.kind === 'exports') return validateCoreExports(source.exports, opts);
  return validateCoreExports(await instantiateCoreAsync(source, WA, opts, metadataProfile), opts);
}
