/**
 * Standalone browser / WeChat mini-game safe loader for the unified
 * `audit_core.wasm` persistent core (ABI 5:
 * `crates/audit-core/dist/audit_core.wasm`).
 *
 * Pure ESM leaf: no built-in module imports, no filesystem, no DOM access, no
 * dynamic code generation. Callers supply the wasm bytes, a
 * `WebAssembly.Module`, an injected `WebAssembly` namespace, an injected
 * `instantiate(input, imports)` function, or already-instantiated exports.
 *
 * Core ABI 5 is the only accepted profile (M483 S5-7a): the ABI 1-4 profiles
 * are retired and any legacy `options.abi` value (1..4) fails closed with a
 * typed `CORE_LOADER_INVALID_OPTIONS` error.
 *
 * Export contract validated fail-closed (ABI 5):
 *   - `air_core_abi_version() === 5`;
 *   - `air_core_capabilities() -> u32` bitmask validated with the same rules
 *     as `capability-router.mjs`: bit 0 is reserved and must be 0, bits 1..30
 *     are known (0x7ffffffe), unknown bits are rejected instead of masked off;
 *   - all 324 required function exports (core 2 + arena 7 + layout 54 +
 *     style 104 + render 101 + font 18 + hit 11 + svg 15 + anim 12) plus the
 *     single `memory` export;
 *   - exactly one exported memory, named `memory`, exposing a `buffer` with a
 *     numeric `byteLength`; no other non-function exports are permitted (the
 *     linker globals `__data_end` / `__heap_base` are stripped at build time).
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
/** The only unified core ABI version this loader accepts (ABI 5). */
export const CORE_ABI_VERSION = 5;
export const CORE_MEMORY_EXPORT = 'memory';

export const CORE_CORE_EXPORTS = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);

// ---------------------------------------------------------------------------
// Core ABI v5 export surface (M396, M418, M439, M456; the only profile this
// loader accepts since M483 S5-7a). The ABI 1-4 profiles and their retired
// historical multi-dist artifact layouts are gone: `crates/audit-core/dist` is
// the single authoritative artifact directory, and every export table below is
// the exact committed dist surface.
//
//   324 required function exports = core 2 + arena 7 + layout 54 (44 v3 +
//   5 text-layout-v1 + 4 sticky-v1 + 1 math-expr-v1) + style 104 (20 v4 + 8 selector-parse +
//   5 selector-query + 11 values-parse + 9 values-parse-ext + 11 inline-parse
//   + 3 inline-parse-ext + 2 clip-geometry-box refbox map; the test probe
//   air_style_clip_parse_box_kind is behind clip-parse-box-probe and is NOT
//   compiled into the core, plus the 8 M591 computed-extras SCX1/SCR1 exports)
//   + render 101 (73 v4
//   + 4 S2f abi-v6 + 3 S2i Stage B abi-v7 + 2 GEOM-1 abi-v8 + 3 COMP-1
//   filter-matrix abi-v9 + 3 GEOM-2 bg-geometry abi-v10 + 3 COMP-1a
//   filter-step-matrix abi-v11 + 3 COMP-1b bg-conic abi-v12 + 7 COMP-1d
//   group-bounds abi-v13) + font 18 (15 + 3 atlas-plan) + hit 11 + svg 15
//   (9 + 6 svg-query) + anim 12; plus the single `memory` export = 325
//   exports (the __data_end / __heap_base linker globals are stripped at
//   build time).
//   Capability mask 0x7ffffffe (bits 1..30). No optional group remains.
// ---------------------------------------------------------------------------

export const CORE_ARENA_EXPORTS = Object.freeze([
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_ptr',
  'air_arena_segment_validate',
  'air_arena_segment_release',
  'air_arena_segment_epoch',
]);

export const CORE_LAYOUT_EXPORTS_V5 = Object.freeze([
  'air_layout_abi_version',
  'air_layout_apply_delta',
  'air_layout_clip_count',
  'air_layout_clip_ptr',
  'air_layout_glyphs_count',
  'air_layout_glyphs_ptr',
  'air_layout_glyphs_stride',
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
  'air_layout_publish_segments',
  'air_layout_register_font_asset',
  'air_layout_relayout',
  'air_layout_relayout_viewport',
  'air_layout_segment_id',
  'air_layout_session_free',
  'air_layout_session_new',
  'air_layout_set_clip_shapes',
  'air_layout_set_math_expressions',
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_text_options',
  'air_layout_set_tree',
  'air_layout_set_tree_flat_styles',
  'air_layout_set_tree_from_segments',
  'air_layout_stage_text_run',
  'air_layout_sticky_count',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_ptr',
  'air_layout_sticky_set_scroll',
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
  'air_layout_touched_count',
  'air_layout_touched_ptr',
  'air_layout_touched_range_count',
  'air_layout_touched_range_stride',
  'air_layout_touched_ranges_ptr',
  'air_layout_touched_stride',
]);

export const CORE_STYLE_EXPORTS_V5 = Object.freeze([
  'air_style_abi_version',
  'air_style_clip_refbox_map_len',
  'air_style_clip_refbox_map_ptr',
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
  'air_style_custom_props_count',
  'air_style_custom_props_len',
  'air_style_custom_props_ptr',
  'air_style_custom_props_stride_u32',
  'air_style_errors_ptr',
  'air_style_extras_count',
  'air_style_extras_len',
  'air_style_extras_ptr',
  'air_style_extras_stride_u32',
  'air_style_inline_abi_version',
  'air_style_inline_entry_count',
  'air_style_inline_entry_ptr',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_error_code',
  'air_style_inline_is_dynamic',
  'air_style_inline_parse_css_text',
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_len',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_set_property',
  'air_style_inline_text_pool_len',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_validate_longhand',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_node_count',
  'air_style_publish_segments',
  'air_style_recomputed_count',
  'air_style_register_rules',
  'air_style_resolve',
  'air_style_segment_id',
  'air_style_selector_abi_version',
  'air_style_selector_error_code',
  'air_style_selector_error_message_len',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_position',
  'air_style_selector_parse',
  'air_style_selector_program_len',
  'air_style_selector_program_ptr',
  'air_style_selector_query',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
  'air_style_session_free',
  'air_style_session_new',
  'air_style_set_tree',
  'air_style_side_bytes_len',
  'air_style_side_bytes_ptr',
  'air_style_side_row_count',
  'air_style_styles_ptr',
  'air_style_svg_paint_abi_version',
  'air_style_svg_paint_len',
  'air_style_svg_paint_ptr',
  'air_style_value_abi_version',
  'air_style_value_decompose_affine_percent_calc',
  'air_style_value_error_code',
  'air_style_value_evaluate_calc',
  'air_style_value_evaluate_timing_function',
  'air_style_value_expand_shorthand',
  'air_style_value_is_valid_isolation',
  'air_style_value_is_valid_mix_blend_mode',
  'air_style_value_is_valid_text_decoration',
  'air_style_value_normalize_grid_line',
  'air_style_value_parse_alignment_keyword',
  'air_style_value_parse_animation_longhands',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_background_image_layers',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_color',
  'air_style_value_parse_css_content',
  'air_style_value_parse_filter',
  'air_style_value_parse_flex_basis',
  'air_style_value_parse_font_style',
  'air_style_value_parse_font_variant_numeric',
  'air_style_value_parse_gradient',
  'air_style_value_parse_grid_auto_flow',
  'air_style_value_parse_grid_track_list',
  'air_style_value_parse_keyframes',
  'air_style_value_parse_length',
  'air_style_value_parse_object_position',
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_transform',
  'air_style_value_parse_transition_longhands',
  'air_style_value_parse_transition_shorthand',
  'air_style_value_resolve_clip_path',
  'air_style_value_resolve_length',
  'air_style_value_resolve_vars',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_sample_animation_progress',
  'air_style_value_serialize_animation_shorthand',
  'air_style_value_serialize_transition_shorthand',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
]);

export const CORE_RENDER_EXPORTS_V5 = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_bg_layer_info_count',
  'air_render_bg_layer_info_ptr',
  'air_render_bg_layer_info_stride_floats',
  'air_render_build',
  'air_render_clip_refbox_stride_u32',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_filter_function_count',
  'air_render_filter_function_ptr',
  'air_render_filter_function_stride_floats',
  'air_render_filter_matrix_count',
  'air_render_filter_matrix_ptr',
  'air_render_filter_matrix_stride_floats',
  'air_render_filter_state_count',
  'air_render_filter_state_ptr',
  'air_render_filter_state_stride_floats',
  'air_render_filter_step_count',
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
  'air_render_filter_step_ptr',
  'air_render_filter_step_stride_floats',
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
  'air_render_group_blur_outset',
  'air_render_group_bounds_abi_version',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_max_dimension',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_count',
  'air_render_group_ptr',
  'air_render_group_shadow_outset',
  'air_render_group_stride_floats',
  'air_render_image_item_count',
  'air_render_image_item_ptr',
  'air_render_image_item_stride_floats',
  'air_render_input_capacity_u32',
  'air_render_input_ensure_capacity',
  'air_render_instance_count',
  'air_render_instance_stride_floats',
  'air_render_instances_ptr',
  'air_render_item_count',
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
  'air_render_item_matrices_ptr',
  'air_render_item_matrix_stride_floats',
  'air_render_item_stride_floats',
  'air_render_items_ptr',
  'air_render_last_status',
  'air_render_node_stride_u32',
  'air_render_plan_version',
  'air_render_protocol_error_len',
  'air_render_protocol_error_ptr',
  'air_render_resource_stride_u32',
  'air_render_run_stride_u32',
  'air_render_session_free',
  'air_render_session_new',
  'air_render_set_blend',
  'air_render_set_clip_refbox',
  'air_render_set_context',
  'air_render_set_gradients',
  'air_render_set_resources',
  'air_render_set_side_tables',
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles',
  'air_render_set_styles_from_segment',
  'air_render_set_text',
  'air_render_set_transforms',
  'air_render_set_tree',
  'air_render_set_tree_from_segments',
  'air_render_set_viewport',
  'air_render_style_stride_u32',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
  'air_render_transform_stride_u32',
  'air_render_unsupported_feature',
  'air_render_unsupported_node',
]);

export const CORE_FONT_EXPORTS_V5 = Object.freeze([
  'fs_advance_of',
  'fs_ascender_px',
  'fs_atlas_plan',
  'fs_atlas_plan_output_len',
  'fs_atlas_plan_output_ptr',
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

export const CORE_SVG_EXPORTS_V5 = Object.freeze([
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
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

/** Style content-info trio (SCT1 table accessors), part of the ABI 5 style namespace. */
export const CORE_STYLE_CONTENT_INFO_EXPORTS = Object.freeze([
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
]);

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

/** All 324 required ABI 5 function exports. */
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

export const CORE_FUNCTION_EXPORT_COUNT_V5 = 324;

/** The 324 ABI 5 function exports plus the single required `memory` export (325). */
export const CORE_REQUIRED_EXPORTS_V5 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V5,
  CORE_MEMORY_EXPORT,
]);

/**
 * `air_core_capabilities()` bitmask layout for core ABI 5 (bits 1..30 =
 * 0x7ffffffe), aligned with the capability router contract (`CORE_CAP_V5` in
 * capability-router.mjs). Bit 0 is reserved and must be 0 in every valid
 * mask; bits outside `KNOWN_MASK` are rejected. Bits 15..30 are feature
 * bits, not namespace bits.
 */
export const CORE_CAPABILITY_BITS_V5 = Object.freeze({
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
  RENDER_FILTERS_GROUPS: 0x2000,
  RENDER_RESOURCES: 0x4000,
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
  RENDER_FILTER_STEP_MATRIX: 0x4000000,
  RENDER_BG_CONIC: 0x8000000,
  RENDER_GROUP_BOUNDS: 0x10000000,
  STYLE_VALUES_PARSE: 0x20000000,
  STYLE_INLINE_PARSE: 0x40000000,
  KNOWN_MASK: 0x7ffffffe,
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

/** ABI 5 wasm artifact path (the only committed unified core artifact). */
export const CORE_WASM_RELATIVE_PATH_V5 = CORE_WASM_RELATIVE_PATH;
export const CORE_ABI_VERSION_V5 = CORE_ABI_VERSION;

// ---------------------------------------------------------------------------
// Default (unversioned) export names: the ABI 5 profile is the default and
// only profile, so every unversioned name resolves to the ABI 5 surface.
// ---------------------------------------------------------------------------
export const CORE_LAYOUT_EXPORTS = CORE_LAYOUT_EXPORTS_V5;
export const CORE_STYLE_EXPORTS = CORE_STYLE_EXPORTS_V5;
export const CORE_RENDER_EXPORTS = CORE_RENDER_EXPORTS_V5;
export const CORE_FONT_EXPORTS = CORE_FONT_EXPORTS_V5;
export const CORE_SVG_EXPORTS = CORE_SVG_EXPORTS_V5;
export const CORE_NAMESPACE_EXPORTS = CORE_NAMESPACE_EXPORTS_V5;
export const CORE_FUNCTION_EXPORTS = CORE_FUNCTION_EXPORTS_V5;
export const CORE_FUNCTION_EXPORT_COUNT = CORE_FUNCTION_EXPORT_COUNT_V5;
export const CORE_REQUIRED_EXPORTS = CORE_REQUIRED_EXPORTS_V5;
export const CORE_CAPABILITY_BITS = CORE_CAPABILITY_BITS_V5;
export const CORE_NAMESPACE_CAPABILITY = CORE_NAMESPACE_CAPABILITY_V5;

export const CORE_ABI_PROFILES = Object.freeze({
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
  const key = abi === undefined || abi === null ? CORE_ABI_VERSION_V5 : abi;
  if (key !== CORE_ABI_VERSION_V5) {
    fail(
      CORE_LOADER_ERROR.INVALID_OPTIONS,
      `core-loader: unsupported core ABI profile ${describeValue(abi)} (expected 5; core ABI 1-4 profiles are retired)`,
    );
  }
  return CORE_ABI_PROFILES[5];
}

/**
 * Resolve `options.abi` to the single ABI 5 candidate profile. Accepts
 * `undefined`/`null` (default), `5`, or a non-empty array whose entries are
 * all `5` (callers such as the web boot pass a candidate list). Any other
 * value — including the retired ABI 1-4 numbers — fails closed with
 * `CORE_LOADER_INVALID_OPTIONS`.
 */
export function resolveCoreAbiProfiles(abi) {
  if (abi === undefined || abi === null) return Object.freeze([CORE_ABI_PROFILES[5]]);
  if (Array.isArray(abi)) {
    if (abi.length === 0) {
      fail(
        CORE_LOADER_ERROR.INVALID_OPTIONS,
        'core-loader: options.abi profile array must not be empty',
      );
    }
    for (const item of abi) {
      if (item !== CORE_ABI_VERSION_V5) {
        fail(
          CORE_LOADER_ERROR.INVALID_OPTIONS,
          `core-loader: unsupported core ABI profile ${describeValue(item)} in options.abi (expected 5; core ABI 1-4 profiles are retired)`,
        );
      }
    }
    return Object.freeze([CORE_ABI_PROFILES[5]]);
  }
  return Object.freeze([resolveCoreAbiProfile(abi)]);
}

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
        if (item !== CORE_ABI_VERSION_V5) {
          fail(
            CORE_LOADER_ERROR.INVALID_OPTIONS,
            `core-loader: options.abi entries must be 5 (core ABI 1-4 profiles are retired), got ${describeValue(item)}`,
          );
        }
      }
    } else if (options.abi !== CORE_ABI_VERSION_V5) {
      fail(
        CORE_LOADER_ERROR.INVALID_OPTIONS,
        `core-loader: options.abi must be 5 (or an array of 5; core ABI 1-4 profiles are retired), got ${describeValue(options.abi)}`,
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
  if (WA && typeof WA.Module === 'function' && value instanceof WA.Module) return true;
  if (typeof WebAssembly !== 'undefined' && typeof WebAssembly.Module === 'function' && value instanceof WebAssembly.Module) {
    return true;
  }
  return Object.prototype.toString.call(value) === '[object WebAssembly.Module]';
}

function looksLikeCoreExports(value) {
  if (!isPlainRecord(value) || isByteSource(value)) return false;
  if (isWasmModuleLike(value, null)) return false;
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
}

function extractInstanceExports(value) {
  if (!isPlainRecord(value)) return null;
  const candidate = value.exports;
  if (!isPlainRecord(candidate) || isByteSource(candidate)) return null;
  return candidate;
}

function extractExportsFromResult(value) {
  if (!isObjectLike(value)) return null;
  if (isPlainRecord(value)) {
    const instance = value.instance;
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
    throw new CoreLoaderError(
      `core-loader: ${label} could not be read as bytes: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
        throw new CoreLoaderError(
          `core-loader: options.${key} failed: ${errorMessage(err)}`,
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
        throw new CoreLoaderError(
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
        throw new CoreLoaderError(
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
        throw new CoreLoaderError(
          `core-loader: options.${key} promise rejected: ${errorMessage(err)}`,
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
        throw new CoreLoaderError(
          `core-loader: options.${key} failed: ${errorMessage(err)}`,
          CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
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
    throw new CoreLoaderError(
      `core-loader: WebAssembly.Module.exports failed: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.INVALID_MODULE,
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

function validateModuleExportEntries(entries, profile = CORE_ABI_PROFILES[5]) {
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

function validateModuleMetadataInternal(module, WA, profile = CORE_ABI_PROFILES[5]) {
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
 * Options: `abi` must be absent or `5` (the only core ABI profile since M483
 * S5-7a; any retired ABI 1-4 value fails closed with
 * `CORE_LOADER_INVALID_OPTIONS`).
 * Returns the validated module for chaining;
 * throws `CoreLoaderError` (`MISSING_EXPORT`, `INVALID_EXPORT_TYPE`,
 * `MISSING_MEMORY`, `MULTIPLE_MEMORIES`, `INVALID_MODULE`).
 */
export function validateCoreModule(module, options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  const profile = profiles[0];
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
  const buffer = value.buffer;
  const grow = value.grow;
  if (typeof grow === 'function' && buffer && typeof buffer === 'object' && typeof buffer.byteLength === 'number') {
    return true;
  }
  return Object.prototype.toString.call(value) === '[object WebAssembly.Memory]';
}

/**
 * Validate an `air_core_capabilities()` u32 bitmask. Mirrors the capability
 * router contract: must be a uint32 integer, bit 0 (reserved) must be 0 and
 * no bits outside the ABI 5 known mask (0x7ffffffe) may be set. `options.abi`
 * must be absent or `5` (retired ABI 1-4 values fail closed). Returns the
 * normalized unsigned mask.
 */
export function validateCoreCapabilities(value, options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  return validateCoreCapabilitiesWithProfile(value, profiles[0]);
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
    throw new CoreLoaderError(
      `core-loader: reading export ${name} threw: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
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
    throw new CoreLoaderError(
      `core-loader: ${name}() threw: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
      { exportName: name, cause: err },
    );
  }
}

/**
 * Validate an instantiated unified core exports object fail-closed: all 324
 * ABI 5 function exports present and callable, exactly one memory export
 * named `memory` with a numeric-byteLength buffer,
 * `air_core_abi_version() === 5` and a valid `air_core_capabilities()`
 * bitmask under the ABI 5 known mask (0x7ffffffe).
 *
 * Options: `abi` must be absent or `5` (an array of `5` is accepted for
 * callers passing a candidate list; retired ABI 1-4 values fail closed with
 * `CORE_LOADER_INVALID_OPTIONS`).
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
  return validateCoreExportsWithProfile(exportsObj, profiles[0]);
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
      throw new CoreLoaderError(
        `core-loader: reading export ${name} threw: ${errorMessage(err)}`,
        CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
        { exportName: name, cause: err },
      );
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
    throw new CoreLoaderError(
      `core-loader: reading the memory export threw: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.INVALID_MEMORY,
      { cause: err },
    );
  }
  if (!hasMemory || memoryValue === undefined) {
    fail(
      CORE_LOADER_ERROR.MISSING_MEMORY,
      `core-loader: unified core exports are missing the required "${CORE_MEMORY_EXPORT}" memory export`,
    );
  }
  try {
    if (!isMemoryLike(memoryValue)) {
      fail(
        CORE_LOADER_ERROR.INVALID_MEMORY,
        `core-loader: export "${CORE_MEMORY_EXPORT}" is not a wasm memory (expected an object with a grow() method and a buffer with numeric byteLength)`,
      );
    }
  } catch (err) {
    if (err instanceof CoreLoaderError) throw err;
    throw new CoreLoaderError(
      `core-loader: reading memory.buffer threw: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.INVALID_MEMORY,
      { cause: err },
    );
  }
  const extraMemories = [];
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (err) {
    throw new CoreLoaderError(
      `core-loader: enumerating wasm exports threw: ${errorMessage(err)}`,
      CORE_LOADER_ERROR.INVALID_EXPORTS,
      { cause: err },
    );
  }
  for (const key of keys) {
    if (key === CORE_MEMORY_EXPORT) continue;
    let value;
    try {
      value = exportsObj[key];
    } catch (err) {
      throw new CoreLoaderError(
        `core-loader: reading export ${key} threw: ${errorMessage(err)}`,
        CORE_LOADER_ERROR.INVALID_EXPORTS,
        { exportName: key, cause: err },
      );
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
  return Object.prototype.toString.call(err) === '[object WebAssembly.CompileError]';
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

function instantiateCoreSync(source, WA, opts, profile = CORE_ABI_PROFILES[5]) {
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

async function instantiateCoreAsync(source, WA, opts, profile = CORE_ABI_PROFILES[5]) {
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
 *   - `abi`: core ABI profile; must be absent or `5` (the only profile since
 *     M483 S5-7a: 324 required functions / abi 5 / caps 0x7ffffffe). An array
 *     of `5` is accepted for callers passing a candidate list. Retired ABI
 *     1-4 values fail closed with `CORE_LOADER_INVALID_OPTIONS`.
 *
 * Returns `{ exports, memory, capabilities }`; throws `CoreLoaderError`.
 */
export function loadCoreWasm(options = {}) {
  const opts = assertOptions(options);
  const profiles = resolveCoreAbiProfiles(opts.abi);
  const metadataProfile = profiles[0];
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
  const metadataProfile = profiles[0];
  const direct = pickDirectExports(opts);
  if (direct) return validateCoreExports(direct, opts);

  const resolved = await resolveSourceAsync(opts);
  if (!resolved) throw missingSourceError();
  const WA = resolveWebAssembly(opts);
  const source = resolved.loose ? classifyLooseSource(resolved, WA) : classifyExplicitSource(resolved, WA);
  if (source.kind === 'exports') return validateCoreExports(source.exports, opts);
  return validateCoreExports(await instantiateCoreAsync(source, WA, opts, metadataProfile), opts);
}
