#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CORE_FUNCTION_EXPORTS = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);
export const LAYOUT_FUNCTION_EXPORTS = Object.freeze([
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
export const STYLE_FUNCTION_EXPORTS = Object.freeze([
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
export const RENDER_FUNCTION_EXPORTS = Object.freeze([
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
export const FONT_FUNCTION_EXPORTS = Object.freeze([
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
export const EXPECTED_FUNCTION_EXPORTS = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS,
  ...STYLE_FUNCTION_EXPORTS,
  ...RENDER_FUNCTION_EXPORTS,
  ...FONT_FUNCTION_EXPORTS,
]);
export const REQUIRED_LINKER_EXPORTS = Object.freeze(['memory', '__data_end', '__heap_base']);
export const EXPECTED_ABI_VERSION = 1;
// Canonical capability mapping (M102/M110/M113/M114/M99 majority):
// bit0 RESERVED (must be 0), bit1 LAYOUT=0x02, bit2 STYLE=0x04,
// bit3 RENDER_PLAN=0x08, bit4 FONT=0x10, bit5 SHARED_MEMORY=0x20,
// bit6 ZERO_COPY_ARENA=0x40; KNOWN_MASK = 0x7e (bits 1..6).
export const CAP_RESERVED_BIT0 = 0x01;
export const CAP_LAYOUT = 0x02;
export const CAP_STYLE = 0x04;
export const CAP_RENDER_PLAN = 0x08;
export const CAP_FONT = 0x10;
export const CAP_SHARED_MEMORY = 0x20;
export const CAP_ZERO_COPY_ARENA = 0x40;
export const KNOWN_CAPABILITIES = 0x7e;
export const EXPECTED_CAPABILITIES = KNOWN_CAPABILITIES;

// ---------------------------------------------------------------------------
// Core ABI v2 expected surface (M199 §7-§8, dual-artifact compatibility
// window C1, M231 additive render text-shadow exports). v2 keeps every v1
// export verbatim and is strictly additive:
//   156 function exports = core 2 + layout 40 (+6) + style 15 + render 52
//   (+9: 7 Phase 4 side-table/clip/draw-map + 2 M231 text-shadow output) +
//   font 15 + hit 11 + svg 9 + anim 12; plus memory / __data_end /
//   __heap_base = 159 exports. Capability mask 0xffe (bits 1..11):
//   bit7 CAP_TEXT 0x80, bit8 CAP_HIT_TEST 0x100, bit9 CAP_SVG 0x200,
//   bit10 CAP_ANIM 0x400, bit11 CAP_RENDER_EXT 0x800.
// ---------------------------------------------------------------------------
export const CAP_TEXT = 0x80;
export const CAP_HIT_TEST = 0x100;
export const CAP_SVG = 0x200;
export const CAP_ANIM = 0x400;
export const CAP_RENDER_EXT = 0x800;
export const KNOWN_CAPABILITIES_V2 = 0xffe;
export const EXPECTED_CAPABILITIES_V2 = KNOWN_CAPABILITIES_V2;
export const EXPECTED_ABI_VERSION_V2 = 2;

export const LAYOUT_FUNCTION_EXPORTS_V2 = Object.freeze([
  ...LAYOUT_FUNCTION_EXPORTS,
  'air_layout_glyphs_count',
  'air_layout_glyphs_ptr',
  'air_layout_glyphs_stride',
  'air_layout_set_text_options',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
].sort());

export const RENDER_FUNCTION_EXPORTS_V2 = Object.freeze([
  ...RENDER_FUNCTION_EXPORTS,
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_set_side_tables',
  // M231 (Phase 4b next families) text-shadow output table exports.
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
].sort());

export const HIT_FUNCTION_EXPORTS = Object.freeze([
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

export const SVG_FUNCTION_EXPORTS = Object.freeze([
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

export const ANIM_FUNCTION_EXPORTS = Object.freeze([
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

export const EXPECTED_FUNCTION_EXPORTS_V2 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS_V2,
  ...STYLE_FUNCTION_EXPORTS,
  ...RENDER_FUNCTION_EXPORTS_V2,
  ...FONT_FUNCTION_EXPORTS,
  ...HIT_FUNCTION_EXPORTS,
  ...SVG_FUNCTION_EXPORTS,
  ...ANIM_FUNCTION_EXPORTS,
]);

// ---------------------------------------------------------------------------
// Core ABI v3 expected surface (M251, M289). v3 keeps every v2 export
// verbatim and is strictly additive: 16 handoff exports (7 `air_arena_*`
// registry exports in the core, 4 layout consumers/producers, 2 style
// producers, 3 render-plan consumers) -> 172 base function exports = core 2 +
// arena 7 + layout 44 + style 17 + render 55 + font 15 + hit 11 + svg 9 +
// anim 12; plus memory / __data_end / __heap_base = 175 base exports.
// M289: the `audit-style-kernel/content-info` feature is enabled in `abi-v3`,
// adding the 3 `air_style_content_*` exports (`SCT1` table accessors) as an
// OPTIONAL additive group: either none (base 175-export surface) or all
// three (175 functions / 178 exports). A partial trio fails closed. The
// base tables above stay the required surface; Capability mask 0x1ffe (bits
// 1..12): bit 12 CAP_ARENA_HANDOFF 0x1000. NAMESPACE_CAPABILITIES stays
// 0x71e (CAP_ARENA_HANDOFF is a feature bit, not a namespace bit).
// ---------------------------------------------------------------------------
export const CAP_ARENA_HANDOFF = 0x1000;
export const KNOWN_CAPABILITIES_V3 = 0x1ffe;
export const EXPECTED_CAPABILITIES_V3 = KNOWN_CAPABILITIES_V3;
export const EXPECTED_ABI_VERSION_V3 = 3;

export const ARENA_FUNCTION_EXPORTS = Object.freeze([
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_ptr',
  'air_arena_segment_validate',
  'air_arena_segment_release',
  'air_arena_segment_epoch',
]);

export const LAYOUT_FUNCTION_EXPORTS_V3 = Object.freeze([
  ...LAYOUT_FUNCTION_EXPORTS_V2,
  'air_layout_publish_segments',
  'air_layout_segment_id',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_tree_from_segments',
].sort());

export const STYLE_FUNCTION_EXPORTS_V3 = Object.freeze([
  ...STYLE_FUNCTION_EXPORTS,
  'air_style_publish_segments',
  'air_style_segment_id',
].sort());

// M289: optional additive content-info group enabled with core `abi-v3`
// (`audit-style-kernel/content-info`): 3 SCT1 table accessor exports, all
// present or all absent.
export const STYLE_CONTENT_INFO_FUNCTION_EXPORTS = Object.freeze([
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
].sort());

export const RENDER_FUNCTION_EXPORTS_V3 = Object.freeze([
  ...RENDER_FUNCTION_EXPORTS_V2,
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
].sort());

export const EXPECTED_FUNCTION_EXPORTS_V3 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...ARENA_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS_V3,
  ...STYLE_FUNCTION_EXPORTS_V3,
  ...RENDER_FUNCTION_EXPORTS_V3,
  ...FONT_FUNCTION_EXPORTS,
  ...HIT_FUNCTION_EXPORTS,
  ...SVG_FUNCTION_EXPORTS,
  ...ANIM_FUNCTION_EXPORTS,
]);

// Full v3 function surface when the optional content-info group is present
// (175 functions / 178 exports = 3 linker exports included).
export const EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT = Object.freeze([
  ...EXPECTED_FUNCTION_EXPORTS_V3,
  ...STYLE_CONTENT_INFO_FUNCTION_EXPORTS,
].sort());

// ---------------------------------------------------------------------------
// Core ABI v4 expected surface (M367, M348 survey). One aggregated profile
// enabling the render kernel's `abi-v4` (13 S2e filters/groups exports, M297)
// and `abi-v5` (5 S2d resources/image-item exports, M335) on top of v3:
//   render 73 = 55 v3 + 18 (13 + 5); style 20 (content-info REQUIRED in the
//   exact v4 surface, no optional group); 193 function exports = core 2 +
//   arena 7 + layout 44 + style 20 + render 73 + font 15 + hit 11 + svg 9 +
//   anim 12; plus memory / __data_end / __heap_base = 196 exports.
// Capability mask 0x7ffe (bits 1..14): bit 13 CAP_RENDER_FILTERS_GROUPS
// 0x2000, bit 14 CAP_RENDER_RESOURCES 0x4000. NAMESPACE_CAPABILITIES stays
// 0x71e (both are feature bits, not namespace bits). air_render_abi_version
// stays 3.
// ---------------------------------------------------------------------------
export const CAP_RENDER_FILTERS_GROUPS = 0x2000;
export const CAP_RENDER_RESOURCES = 0x4000;
export const KNOWN_CAPABILITIES_V4 = 0x7ffe;
export const EXPECTED_CAPABILITIES_V4 = KNOWN_CAPABILITIES_V4;
export const EXPECTED_ABI_VERSION_V4 = 4;

// 18 additive render-plan exports: 13 S2e (render abi-v4) + 5 S2d (render
// abi-v5).
export const RENDER_FUNCTION_EXPORTS_V4 = Object.freeze([
  ...RENDER_FUNCTION_EXPORTS_V3,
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
  'air_render_image_item_count',
  'air_render_image_item_ptr',
  'air_render_image_item_stride_floats',
  'air_render_resource_stride_u32',
  'air_render_set_blend',
  'air_render_set_resources',
].sort());

// Style surface under v4: the 17 v3 handoff exports plus the 3 content-info
// exports (required, not optional, in the exact v4 surface).
export const STYLE_FUNCTION_EXPORTS_V4 = Object.freeze([
  ...STYLE_FUNCTION_EXPORTS_V3,
  ...STYLE_CONTENT_INFO_FUNCTION_EXPORTS,
].sort());

export const EXPECTED_FUNCTION_EXPORTS_V4 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...ARENA_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS_V3,
  ...STYLE_FUNCTION_EXPORTS_V4,
  ...RENDER_FUNCTION_EXPORTS_V4,
  ...FONT_FUNCTION_EXPORTS,
  ...HIT_FUNCTION_EXPORTS,
  ...SVG_FUNCTION_EXPORTS,
  ...ANIM_FUNCTION_EXPORTS,
]);

// ---------------------------------------------------------------------------
// Core ABI v5 expected surface (M396; M439 aggregates render abi-v10; M456
// adds layout sticky-v1 and style selector-query; M518 aggregates render
// abi-v13 and style values-parse + inline-parse). One aggregated profile
// enabling every default-off kernel feature slice on top of v4:
//   render 101 = 73 v4 + 4 S2f abi-v6 (air_render_set_context +
//     air_render_bg_layer_info_count/_ptr/_stride_floats) + 3 S2i Stage B
//     abi-v7 (air_render_item_instance_range_count/_ptr/_stride_u32) + 2
//     GEOM-1 clip abi-v8 (air_render_clip_refbox_stride_u32,
//     air_render_set_clip_refbox) + 3 COMP-1 filter-matrix abi-v9
//     (air_render_filter_matrix_count/_ptr/_stride_floats) + 3 GEOM-2
//     bg-geometry abi-v10 (air_render_bg_geometry_count/_ptr/_stride_floats)
//     + 3 COMP-1a filter-step-matrix abi-v11
//     (air_render_filter_step_matrix_count/_ptr/_stride_floats) + 3 COMP-1b
//     bg-conic abi-v12 (air_render_bg_conic_count/_ptr/_stride_floats) + 7
//     COMP-1d group-bounds abi-v13 (air_render_group_bounds_abi_version,
//     air_render_group_shadow_outset, air_render_group_blur_outset,
//     air_render_group_bounds_in_stride_floats,
//     air_render_group_bounds_out_stride_floats,
//     air_render_group_bounds_compute, air_render_group_bounds_max_dimension);
//   layout 53 = 44 v3 + 5 text-layout-v1 (air_layout_text_*) + 4 sticky-v1
//     (air_layout_sticky_set_scroll / _disp_count / _disp_ptr /
//     _disp_stride_u32);
//   style 69 = 20 v4 + 8 selector-parse (air_style_selector_*) + 5
//     selector-query (air_style_selector_query_*) + 11 values-parse
//     (air_style_value_*) + 9 values-parse-ext (air_style_value_parse_*)
//     + 11 inline-parse (air_style_inline_*) + 3 inline-parse-ext
//     (air_style_inline_serialize_*) + 2 clip-geometry-box map exports
//     (air_style_clip_refbox_map_*); M545: the test probe
//     air_style_clip_parse_box_kind is behind clip-parse-box-probe and is NOT
//     compiled into the core;
//   svg 15 = 9 + 6 svg-query (air_svg_query_*);
//   font 18 = 15 + 3 atlas-plan (fs_atlas_plan*).
// Exact single surface (no optional group): 288 function exports = core 2 +
// arena 7 + layout 53 + style 69 + render 101 + font 18 + hit 11 + svg 15 +
// anim 12; plus memory / __data_end / __heap_base = 291 exports.
// Capability mask 0x7ffffffe (bits 1..30): bit 15 CAP_RENDER_S2F_CONTEXT
// 0x8000, bit 16 CAP_RENDER_S2I_INSTANCE_RANGE 0x10000, bit 17
// CAP_RENDER_GEOM_CLIP 0x20000, bit 18 CAP_LAYOUT_TEXT 0x40000, bit 19
// CAP_STYLE_SELECTOR_PARSE 0x80000, bit 20 CAP_SVG_QUERY 0x100000, bit 21
// CAP_FONT_ATLAS_PLAN 0x200000, bit 22 CAP_RENDER_FILTER_MATRIX 0x400000,
// bit 23 CAP_RENDER_BG_GEOMETRY 0x800000, bit 24 CAP_LAYOUT_STICKY_V1
// 0x1000000, bit 25 CAP_STYLE_SELECTOR_QUERY 0x2000000, bit 26
// CAP_RENDER_FILTER_STEP_MATRIX 0x4000000, bit 27 CAP_RENDER_BG_CONIC
// 0x8000000, bit 28 CAP_RENDER_GROUP_BOUNDS 0x10000000, bit 29
// CAP_STYLE_VALUES_PARSE 0x20000000, bit 30 CAP_STYLE_INLINE_PARSE
// 0x40000000.
// NAMESPACE_CAPABILITIES stays 0x71e (all sixteen v5 bits are feature bits,
// not namespace bits). Namespace ABI versions stay layout 2, style 1, render
// 3, hit/svg/anim 1, arena handoff 1; the additive v5 slices carry their own
// slice version exports (air_layout_text_abi_version /
// air_style_selector_abi_version / air_style_selector_query_abi_version /
// air_style_value_abi_version / air_style_inline_abi_version /
// air_svg_query_abi_version = 1; sticky-v1 has no version export).
// ---------------------------------------------------------------------------
export const CAP_RENDER_S2F_CONTEXT = 0x8000;
export const CAP_RENDER_S2I_INSTANCE_RANGE = 0x10000;
export const CAP_RENDER_GEOM_CLIP = 0x20000;
export const CAP_LAYOUT_TEXT = 0x40000;
export const CAP_STYLE_SELECTOR_PARSE = 0x80000;
export const CAP_SVG_QUERY = 0x100000;
export const CAP_FONT_ATLAS_PLAN = 0x200000;
export const CAP_RENDER_FILTER_MATRIX = 0x400000;
export const CAP_RENDER_BG_GEOMETRY = 0x800000;
export const CAP_LAYOUT_STICKY_V1 = 0x1000000;
export const CAP_STYLE_SELECTOR_QUERY = 0x2000000;
export const CAP_RENDER_FILTER_STEP_MATRIX = 0x4000000;
export const CAP_RENDER_BG_CONIC = 0x8000000;
export const CAP_RENDER_GROUP_BOUNDS = 0x10000000;
export const CAP_STYLE_VALUES_PARSE = 0x20000000;
export const CAP_STYLE_INLINE_PARSE = 0x40000000;
export const KNOWN_CAPABILITIES_V5 = 0x7ffffffe;
export const EXPECTED_CAPABILITIES_V5 = KNOWN_CAPABILITIES_V5;
export const EXPECTED_ABI_VERSION_V5 = 5;

// 9 additive layout v5 exports: 5 text-layout-v1 (M389) + 4 sticky-v1 (M423).
export const LAYOUT_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...LAYOUT_FUNCTION_EXPORTS_V3,
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_set_scroll',
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
].sort());

// 49 additive style v5 exports: 8 selector-parse (M392) + 5 selector-query
// (M432) + 11 values-parse (M489) + 9 values-parse-ext (M537) + 11
// inline-parse (M501) + 3 inline-parse-ext (M537) + 2 clip-geometry-box
// refbox map exports (M514/M519). M545: the clip-parse-box-probe test probe
// air_style_clip_parse_box_kind is NOT compiled into the core artifact.
export const STYLE_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...STYLE_FUNCTION_EXPORTS_V4,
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
  'air_style_value_abi_version',
  'air_style_value_error_code',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_length',
  'air_style_value_parse_transform',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
  'air_style_value_parse_shadow_list',
  'air_style_value_parse_font_style',
  'air_style_value_parse_gradient',
  'air_style_value_parse_object_position',
  'air_style_value_parse_background_position',
  'air_style_value_parse_background_size',
  'air_style_value_parse_clip_path',
  'air_style_value_parse_animation_shorthand',
  'air_style_value_parse_transition_shorthand',
  'air_style_inline_abi_version',
  'air_style_inline_entry_count',
  'air_style_inline_entry_ptr',
  'air_style_inline_entry_stride_u32',
  'air_style_inline_error_code',
  'air_style_inline_is_dynamic',
  'air_style_inline_parse_css_text',
  'air_style_inline_set_property',
  'air_style_inline_text_pool_len',
  'air_style_inline_text_pool_ptr',
  'air_style_inline_validate_longhand',
  'air_style_inline_serialize_entries',
  'air_style_inline_serialize_result_ptr',
  'air_style_inline_serialize_result_len',
  'air_style_clip_refbox_map_len',
  'air_style_clip_refbox_map_ptr',
].sort());

// 28 additive render exports: 4 S2f abi-v6 + 3 S2i Stage B abi-v7 + 2 GEOM-1
// clip abi-v8 + 3 COMP-1 filter-matrix abi-v9 + 3 GEOM-2 bg-geometry abi-v10
// + 3 COMP-1a filter-step-matrix abi-v11 + 3 COMP-1b bg-conic abi-v12 + 7
// COMP-1d group-bounds abi-v13.
export const RENDER_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...RENDER_FUNCTION_EXPORTS_V4,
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
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_filter_step_matrix_count',
  'air_render_filter_step_matrix_ptr',
  'air_render_filter_step_matrix_stride_floats',
  'air_render_group_blur_outset',
  'air_render_group_bounds_abi_version',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_max_dimension',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_shadow_outset',
].sort());

// 6 additive SVG query exports (svg `svg-query`, M393).
export const SVG_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...SVG_FUNCTION_EXPORTS,
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
].sort());

// 3 additive font-shaper atlas-plan exports (font `atlas-plan`, M395).
export const FONT_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...FONT_FUNCTION_EXPORTS,
  'fs_atlas_plan',
  'fs_atlas_plan_output_len',
  'fs_atlas_plan_output_ptr',
].sort());

export const EXPECTED_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS,
  ...ARENA_FUNCTION_EXPORTS,
  ...LAYOUT_FUNCTION_EXPORTS_V5,
  ...STYLE_FUNCTION_EXPORTS_V5,
  ...RENDER_FUNCTION_EXPORTS_V5,
  ...FONT_FUNCTION_EXPORTS_V5,
  ...HIT_FUNCTION_EXPORTS,
  ...SVG_FUNCTION_EXPORTS_V5,
  ...ANIM_FUNCTION_EXPORTS,
]);

export const ABI_PROFILES = Object.freeze({
  1: Object.freeze({
    abi: 1,
    abiVersion: EXPECTED_ABI_VERSION,
    capabilities: EXPECTED_CAPABILITIES,
    knownCapabilities: KNOWN_CAPABILITIES,
    functionExports: EXPECTED_FUNCTION_EXPORTS,
    functionCount: EXPECTED_FUNCTION_EXPORTS.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS.length + REQUIRED_LINKER_EXPORTS.length,
    optionalFunctionExports: Object.freeze([]),
    functionCountWithOptional: EXPECTED_FUNCTION_EXPORTS.length,
    exportCountWithOptional: EXPECTED_FUNCTION_EXPORTS.length + REQUIRED_LINKER_EXPORTS.length,
  }),
  2: Object.freeze({
    abi: 2,
    abiVersion: EXPECTED_ABI_VERSION_V2,
    capabilities: EXPECTED_CAPABILITIES_V2,
    knownCapabilities: KNOWN_CAPABILITIES_V2,
    functionExports: EXPECTED_FUNCTION_EXPORTS_V2,
    functionCount: EXPECTED_FUNCTION_EXPORTS_V2.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS_V2.length + REQUIRED_LINKER_EXPORTS.length,
    optionalFunctionExports: Object.freeze([]),
    functionCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V2.length,
    exportCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V2.length + REQUIRED_LINKER_EXPORTS.length,
  }),
  3: Object.freeze({
    abi: 3,
    abiVersion: EXPECTED_ABI_VERSION_V3,
    capabilities: EXPECTED_CAPABILITIES_V3,
    knownCapabilities: KNOWN_CAPABILITIES_V3,
    functionExports: EXPECTED_FUNCTION_EXPORTS_V3,
    functionCount: EXPECTED_FUNCTION_EXPORTS_V3.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS_V3.length + REQUIRED_LINKER_EXPORTS.length,
    optionalFunctionExports: STYLE_CONTENT_INFO_FUNCTION_EXPORTS,
    functionCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length,
    exportCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V3_WITH_CONTENT.length + REQUIRED_LINKER_EXPORTS.length,
  }),
  4: Object.freeze({
    abi: 4,
    abiVersion: EXPECTED_ABI_VERSION_V4,
    capabilities: EXPECTED_CAPABILITIES_V4,
    knownCapabilities: KNOWN_CAPABILITIES_V4,
    functionExports: EXPECTED_FUNCTION_EXPORTS_V4,
    functionCount: EXPECTED_FUNCTION_EXPORTS_V4.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS_V4.length + REQUIRED_LINKER_EXPORTS.length,
    optionalFunctionExports: Object.freeze([]),
    functionCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V4.length,
    exportCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V4.length + REQUIRED_LINKER_EXPORTS.length,
  }),
  5: Object.freeze({
    abi: 5,
    abiVersion: EXPECTED_ABI_VERSION_V5,
    capabilities: EXPECTED_CAPABILITIES_V5,
    knownCapabilities: KNOWN_CAPABILITIES_V5,
    functionExports: EXPECTED_FUNCTION_EXPORTS_V5,
    functionCount: EXPECTED_FUNCTION_EXPORTS_V5.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS_V5.length + REQUIRED_LINKER_EXPORTS.length,
    optionalFunctionExports: Object.freeze([]),
    functionCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V5.length,
    exportCountWithOptional: EXPECTED_FUNCTION_EXPORTS_V5.length + REQUIRED_LINKER_EXPORTS.length,
  }),
});

export function resolveAbiProfile(abi) {
  const key = abi === undefined || abi === null ? 1 : abi;
  if (key !== 1 && key !== 2 && key !== 3 && key !== 4 && key !== 5) {
    throw new Error(`unsupported core ABI profile ${String(abi)} (expected 1, 2, 3, 4 or 5)`);
  }
  return ABI_PROFILES[key];
}

const EXPORT_KINDS = ['function', 'table', 'memory', 'global', 'tag'];

function fail(message) {
  throw new Error(message);
}

function readU32Leb(bytes, cursor) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (cursor.offset >= bytes.length) fail('truncated u32 leb128');
    const byte = bytes[cursor.offset++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  fail('u32 leb128 exceeds 5 bytes');
}

function readName(bytes, cursor) {
  const length = readU32Leb(bytes, cursor);
  if (cursor.offset + length > bytes.length) fail('truncated name');
  const value = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + cursor.offset,
    length,
  ).toString('utf8');
  cursor.offset += length;
  return value;
}

function skipLimits(bytes, cursor) {
  const flags = readU32Leb(bytes, cursor);
  if (flags > 7) fail(`unsupported limits flags ${flags}`);
  if ((flags & 4) !== 0) {
    readU32Leb(bytes, cursor);
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) {
      readU32Leb(bytes, cursor);
      readU32Leb(bytes, cursor);
    }
  } else {
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) readU32Leb(bytes, cursor);
  }
}

export function parseWasmModule(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8) fail('truncated wasm header');
  for (const [index, expected] of [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].entries()) {
    if (bytes[index] !== expected) fail(`bad wasm header byte at ${index}`);
  }
  const cursor = { offset: 8 };
  const imports = [];
  const exports = [];
  const sections = [];
  while (cursor.offset < bytes.length) {
    const id = bytes[cursor.offset++];
    const size = readU32Leb(bytes, cursor);
    const end = cursor.offset + size;
    if (end > bytes.length) fail(`section ${id} overruns module`);
    sections.push(id);
    if (id === 2) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const module = readName(bytes, cursor);
        const field = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated import kind');
        const kind = bytes[cursor.offset++];
        if (kind === 0) {
          readU32Leb(bytes, cursor);
        } else if (kind === 1) {
          cursor.offset += 1;
          skipLimits(bytes, cursor);
        } else if (kind === 2) {
          skipLimits(bytes, cursor);
        } else if (kind === 3) {
          cursor.offset += 2;
        } else if (kind === 4) {
          cursor.offset += 1;
          readU32Leb(bytes, cursor);
        } else {
          fail(`unknown import kind ${kind}`);
        }
        imports.push({ module, field, kind });
      }
    } else if (id === 7) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const name = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated export kind');
        const kind = bytes[cursor.offset++];
        const index = readU32Leb(bytes, cursor);
        exports.push({
          name,
          kind,
          kindName: EXPORT_KINDS[kind] ?? `unknown(${kind})`,
          index,
        });
      }
    }
    cursor.offset = end;
  }
  return { bytes, imports, exports, sections };
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyCoreWasm(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const profile = resolveAbiProfile(options.abi);
  const parsed = parseWasmModule(bytes);
  if (parsed.imports.length !== 0) {
    fail(`expected 0 imports, got ${parsed.imports.length}`);
  }
  const exportNames = parsed.exports.map((entry) => entry.name);
  if (new Set(exportNames).size !== exportNames.length) fail('duplicate export names');
  const memories = parsed.exports.filter((entry) => entry.kind === 2);
  if (memories.length !== 1 || memories[0].name !== 'memory') {
    fail(
      `expected exactly one memory export named "memory", got ${memories.map((m) => m.name).join(', ') || 'none'}`,
    );
  }
  const globals = parsed.exports.filter((entry) => entry.kind === 3).map((entry) => entry.name);
  for (const required of ['__data_end', '__heap_base']) {
    if (!globals.includes(required)) fail(`missing linker global export ${required}`);
  }
  const expectedFunctions = [...(options.expectedFunctions ?? profile.functionExports)].sort();
  const optionalFunctions = [...(
    options.optionalFunctionExports
      ?? (options.expectedFunctions === undefined ? (profile.optionalFunctionExports ?? []) : [])
  )].sort();
  const actualFunctions = parsed.exports
    .filter((entry) => entry.kind === 0)
    .map((entry) => entry.name)
    .sort();
  const actualFunctionSet = new Set(actualFunctions);
  const optionalPresent = optionalFunctions.filter((name) => actualFunctionSet.has(name));
  const optionalMissing = optionalFunctions.filter((name) => !actualFunctionSet.has(name));
  const optionalPartial = optionalPresent.length > 0 && optionalMissing.length > 0;
  if (optionalPartial) {
    fail(
      'optional function export group must be all-or-nothing: ' +
        `present [${optionalPresent.join(', ')}], missing [${optionalMissing.join(', ')}]`,
    );
  }
  const acceptedFunctions = optionalPresent.length > 0
    ? [...expectedFunctions, ...optionalFunctions].sort()
    : [...expectedFunctions].sort();
  if (JSON.stringify(actualFunctions) !== JSON.stringify(acceptedFunctions)) {
    const expectedSet = new Set(acceptedFunctions);
    const actualSet = new Set(actualFunctions);
    const missing = acceptedFunctions.filter((name) => !actualSet.has(name));
    const extra = actualFunctions.filter((name) => !expectedSet.has(name));
    fail(
      `function export mismatch: expected ${acceptedFunctions.length}, got ${actualFunctions.length}` +
        (missing.length ? `; missing [${missing.join(', ')}]` : '') +
        (extra.length ? `; extra [${extra.join(', ')}]` : ''),
    );
  }
  const expectedKinds = new Map();
  for (const name of acceptedFunctions) expectedKinds.set(name, 'function');
  expectedKinds.set('memory', 'memory');
  expectedKinds.set('__data_end', 'global');
  expectedKinds.set('__heap_base', 'global');
  const actualKinds = new Map(parsed.exports.map((entry) => [entry.name, entry.kindName]));
  const extraExports = [...actualKinds.keys()].filter((name) => !expectedKinds.has(name)).sort();
  if (extraExports.length > 0) {
    fail(`unexpected extra exports: [${extraExports.join(', ')}]`);
  }
  const kindMismatches = [];
  for (const [name, kindName] of expectedKinds) {
    const actualKind = actualKinds.get(name);
    if (actualKind !== kindName) kindMismatches.push(`${name} expected ${kindName}, got ${actualKind ?? 'missing'}`);
  }
  if (kindMismatches.length > 0) {
    fail(`export kind mismatch: ${kindMismatches.join('; ')}`);
  }
  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch (error) {
    fail(`instantiation failed: ${error.message}`);
  }
  const exports = instance.exports;
  const expectedAbiVersion = options.expectedAbiVersion ?? profile.abiVersion;
  const abiVersion = exports.air_core_abi_version();
  if (abiVersion !== expectedAbiVersion) {
    fail(`air_core_abi_version()=${abiVersion}, expected ${expectedAbiVersion}`);
  }
  const capabilities = exports.air_core_capabilities();
  const expectedCapabilities = options.expectedCapabilities ?? profile.capabilities;
  if (capabilities !== expectedCapabilities) {
    fail(
      `air_core_capabilities()=${capabilities}, expected ${expectedCapabilities}`,
    );
  }
  const knownCapabilities = options.knownCapabilities ?? profile.knownCapabilities;
  if ((capabilities & CAP_RESERVED_BIT0) !== 0) {
    fail(`air_core_capabilities()=${capabilities} sets reserved bit 0`);
  }
  if ((capabilities & ~knownCapabilities) !== 0) {
    fail(
      `air_core_capabilities()=${capabilities} sets bits outside KNOWN_CAPABILITIES (0x${knownCapabilities.toString(16)})`,
    );
  }
  return {
    abi: profile.abi,
    size: bytes.length,
    sha256: sha256Hex(bytes),
    imports: parsed.imports.length,
    memories: memories.length,
    globals,
    functions: actualFunctions,
    functionCount: actualFunctions.length,
    exportCount: parsed.exports.length,
    optionalFunctionExports: {
      names: optionalFunctions,
      present: optionalPresent,
      missing: optionalMissing,
      presentCount: optionalPresent.length,
      allPresent: optionalFunctions.length > 0 && optionalMissing.length === 0,
    },
    exports: parsed.exports.map((entry) => `${entry.name}:${entry.kindName}`),
    abiVersion,
    capabilities,
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_V1 = path.resolve(HERE, '..', 'dist', 'audit_core.wasm');
const DEFAULT_DIST_V2 = path.resolve(HERE, '..', 'dist-v2', 'audit_core.wasm');
const DEFAULT_DIST_V3 = path.resolve(HERE, '..', 'dist-v3', 'audit_core.wasm');
const DEFAULT_DIST_V4 = path.resolve(HERE, '..', 'dist-v4', 'audit_core.wasm');
const DEFAULT_DIST_V5 = path.resolve(HERE, '..', 'dist-v5', 'audit_core.wasm');
export const DEFAULT_DIST = DEFAULT_DIST_V1;

export function parseVerifyArgs(argv) {
  const args = { abi: 1, input: null, help: false };
  let abiExplicit = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args.help = true; continue; }
    if (arg === '--abi' || arg.startsWith('--abi=')) {
      if (abiExplicit) throw new Error('--abi 重复指定');
      abiExplicit = true;
      const value = arg === '--abi' ? argv[++i] : arg.slice('--abi='.length);
      if (value !== '1' && value !== '2' && value !== '3' && value !== '4' && value !== '5') {
        throw new Error(`--abi 必须是 1、2、3、4 或 5，收到：${String(value)}`);
      }
      args.abi = Number(value);
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知或不支持的参数：${arg}`);
    if (args.input !== null) throw new Error(`位置参数只能指定一个 wasm 输入：${arg}`);
    args.input = arg;
  }
  if (args.input === null) {
    args.input = args.abi === 5
      ? DEFAULT_DIST_V5
      : args.abi === 4
        ? DEFAULT_DIST_V4
        : args.abi === 3
          ? DEFAULT_DIST_V3
          : args.abi === 2
            ? DEFAULT_DIST_V2
            : DEFAULT_DIST_V1;
  }
  return args;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseVerifyArgs(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node crates/audit-core/scripts/verify-wasm.mjs [--abi 1|2|3|4|5] [<core.wasm>]');
    } else {
      const target = path.resolve(args.input);
      const summary = verifyCoreWasm(readFileSync(target), { abi: args.abi });
      console.log(JSON.stringify({ path: target, ...summary }, null, 2));
    }
  } catch (error) {
    console.error(`[audit-core verify] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
