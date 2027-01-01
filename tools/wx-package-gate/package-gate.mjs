import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, brotliDecompressSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import { fileURLToPath } from 'node:url';

import { DEFAULT_MAX_ZIP_UNCOMPRESSED_READ_BYTES, ZipPackageError, normalizeZipEntryName, parseZipArchive, readZipEntryData } from './zip-reader.mjs';

const MiB = 1024 * 1024;

export const PACKAGE_GATE_SCHEMA_VERSION = 'wx-package-gate/1';

// 阈值依据（见 docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md 与 docs/DECISIONS.md ADR-029）：
// - 官方主包 ≤4MB 按 4 * 1024 * 1024 = 4,194,304 B (4 MiB) 判定；自检警戒线 3.8 MiB 仅提示余量、非 fail。
// - 官方主包+分包总和 ≤30MB 按 30 * 1024 * 1024 = 31,457,280 B (30 MiB) 判定。
// - 官方现行规则「单个普通分包不限制大小」：audit 自设的 3.85 MiB 舒适目标（PR #291）与
//   4 MiB 普通分包工程预算（PR #293 / ADR-029）均已按 Chief 决策移除；普通分包只受官方
//   30 MiB 总包上限约束，不再设单包上限。
// - 官方独立分包 (independent: true) ≤4 MiB = 4,194,304 B。
export const DEFAULT_LIMITS = Object.freeze({
  mainBytes: 4 * MiB,
  totalBytes: 30 * MiB,
  independentSubpackageBytes: 4 * MiB,
});

export const DEFAULT_WARNING_THRESHOLDS = Object.freeze({
  mainHeadroomWarningBytes: Math.floor(3.8 * MiB),
});

export const DEFAULT_TOP_FILES_LIMIT = 20;

// M1460/M1491/M223: the dedicated `audit-wasm` subpackage is the only wasm
// home on the wx path (the main package stays tiny: no multi-MB engine JS /
// wasm in main). The canonical paths stay byte-identical to the runtime
// constants (wx-entry WX_ENTRY_AUDIT_CORE_WASM_PATHS / engine-entry
// BOOT_PREWARM_WASM_PATHS). The gate never imports src/ (tools-only); tests
// pin both sides to these literals.
export const AUDIT_WASM_SUBPACKAGE_ROOT = 'audit-wasm';

// M186/M196/M223/M232/M256/M386/M485: canonical single unified persistent core package paths.
// wx-build stages/loads ONLY the ABI v5 core `audit-wasm/audit_core.wasm` + its
// brotli twin `audit-wasm/audit_core.wasm.br` (logical names `core` /
// `core-br`; mirrors wx-entry WX_ENTRY_AUDIT_CORE_WASM_PATHS / engine-entry
// BOOT_PREWARM_WASM_PATHS).
export const AUDIT_CORE_WASM_PACKAGE_PATHS = Object.freeze({
  core: 'audit-wasm/audit_core.wasm',
});
export const AUDIT_CORE_WASM_BR_PACKAGE_PATHS = Object.freeze({
  'core-br': 'audit-wasm/audit_core.wasm.br',
});

// M325 canonical wasm placement rule (final form, no per-legacy-name lists):
// the ONLY wasm artifacts allowed in a wx package are the canonical unified
// core paths audit-wasm/audit_core.wasm and audit-wasm/audit_core.wasm.br.
// Any other .wasm / .wasm.br path anywhere in the package fails closed
// (NON_CANONICAL_WASM_PRESENT) regardless of basename, mode or enablement.
export const CANONICAL_AUDIT_WASM_PACKAGE_PATHS = Object.freeze([
  AUDIT_CORE_WASM_PACKAGE_PATHS.core,
  AUDIT_CORE_WASM_BR_PACKAGE_PATHS['core-br'],
]);

export function isWasmArtifactPath(relPath) {
  const lower = toPosixPath(relPath).toLowerCase();
  return lower.endsWith('.wasm') || lower.endsWith('.wasm.br');
}

export function isCanonicalAuditWasmPackagePath(relPath) {
  const posix = toPosixPath(relPath).replace(/^\/+/, '');
  return CANONICAL_AUDIT_WASM_PACKAGE_PATHS.includes(posix);
}

export function isNonCanonicalWasmPath(relPath) {
  return isWasmArtifactPath(relPath) && !isCanonicalAuditWasmPackagePath(relPath);
}

// M325: the former audit-wasm placement mode (legacy-two-wasm/core) is gone;
// the canonical rule above is the only contract and reports this fixed marker.
export const AUDIT_WASM_PLACEMENT_MODE = 'core';

// M92/M196/M223/M232/M256/M289/M349/M367/M375/M386/M485/M518/M531/M545: pinned
// final-form export surface for the single unified core (ABI 5 only, dist:
// 322 required / 322 allowed — 319 namespace functions incl. the 128 additive v5
// slice exports + 2 core ABI exports + memory required; __data_end/__heap_base
// allowed but optional; the 3 style content-info exports air_style_content_count
// / _len / _ptr are required namespace exports; render namespace 101 = 55 v3 +
// 13 filters/groups + 5 resources/image-item + 28 v5 slice exports; layout
// namespace 54; style namespace 101 = 20 v4 + 13 selector + 11 values-parse + 9
// values-parse-ext + 11 inline-parse + 3 inline-parse-ext + 2 clip-geometry-box
// refbox map + 8 computed-extras SCX1/SCR1; M545:
// the clip-parse-box-probe test probe air_style_clip_parse_box_kind is NOT
// compiled into the core).
// M485 (S5-7b): ABI 5 is the only accepted final form; ABI 4 and
// ABI v3/v2/v1 cores fail closed on the air_core_abi_version() probe with
// AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH.
// Mirrors src/platform/wx/wx-wasm-loader.mjs
// (AUDIT_CORE_*_EXPORTS) but stays a
// self-contained literal: tools/ must not import src/ (the wx-build manifest
// and this gate share the package paths above by literal pinning, and tests
// pin the export lists to the loader profiles so drift fails loudly).
// Required exports must be present; the allowed surface is the full pinned
// list (no unexpected exports). Kinds: everything is a function except
// `memory` (memory) and the __data_end/__heap_base internal globals (global,
// allowed but not required).
const AUDIT_CORE_NAMESPACE_EXPORT_NAMES = Object.freeze([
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
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_epoch',
  'air_arena_segment_ptr',
  'air_arena_segment_release',
  'air_arena_segment_validate',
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
  'air_layout_set_pseudo_specs',
  'air_layout_set_side_tables',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_text_options',
  'air_layout_set_tree',
  'air_layout_set_tree_flat_styles',
  'air_layout_set_tree_from_segments',
  'air_layout_stage_text_run',
  'air_layout_sticky_count',
  'air_layout_sticky_ptr',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
  'air_layout_touched_count',
  'air_layout_touched_ptr',
  'air_layout_touched_range_count',
  'air_layout_touched_range_stride',
  'air_layout_touched_ranges_ptr',
  'air_layout_touched_stride',
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_build',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_filter_function_count',
  'air_render_filter_function_ptr',
  'air_render_filter_function_stride_floats',
  'air_render_filter_state_count',
  'air_render_filter_state_ptr',
  'air_render_filter_state_stride_floats',
  'air_render_filter_step_count',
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
  'air_render_group_count',
  'air_render_group_ptr',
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
  'air_style_abi_version',
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
  'air_style_errors_ptr',
  'air_style_input_ensure',
  'air_style_input_ptr',
  'air_style_node_count',
  'air_style_publish_segments',
  'air_style_recomputed_count',
  'air_style_register_rules',
  'air_style_resolve',
  'air_style_segment_id',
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
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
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

// M485: unified core ABI 5 contract pinned at gate level (mirrors wx-wasm-loader
// WX_WASM_CORE_ABI_VERSION / WX_WASM_CORE_CAPABILITY_MASK /
// WX_WASM_CORE_REQUIRED_CAPABILITY_MASK; self-contained literal). ABI 5 is
// strictly additive over v4: 319 namespace exports (the 191 v4 names + the 128
// additive v5 slice exports) + 2 core ABI + memory = 322 required / 322
// allowed; caps known/required 0x7ffffffe (every linked v5 bit). ABI 4
// and ABI v3/v2/v1 cores fail closed with
// AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH.
export const AUDIT_CORE_FINAL_FORM_ABI_VERSION = 5;
export const AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK = 0x7ffffffe;
export const AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES = 0x7ffffffe;

// M485: version-suffixed aliases for the same ABI 5 pins (kept so existing
// named imports keep resolving; no ABI 4 pin remains).
export const AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5 = AUDIT_CORE_FINAL_FORM_ABI_VERSION;
export const AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5 = AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK;
export const AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5 = AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES;

// M418/M442/M456/M518/M531/M545/M142: the 119 additive core ABI v5 slice exports
// (5 layout text-layout-v1 + 4 layout sticky-v1, 8 style selector-parse + 5
// style selector-query + 11 style values-parse + 9 style values-parse-ext +
// 11 style inline-parse + 3 style inline-parse-ext + 2 style clip-geometry-box
// refbox map, 28 render S2f/S2i/GEOM-1/COMP-1/GEOM-2/COMP-1a/COMP-1b/COMP-1d,
// 6 SVG svg-query, 3 font-shaper atlas-plan). M545: the clip-parse-box-probe
// test probe air_style_clip_parse_box_kind is not compiled into the core.
const AUDIT_CORE_V5_ADDITIVE_EXPORT_NAMES = Object.freeze([
  'air_layout_set_math_expressions',
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_set_scroll',
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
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
  'air_render_item_instance_range_count',
  'air_render_item_instance_range_ptr',
  'air_render_item_instance_range_stride_u32',
  'air_render_set_clip_refbox',
  'air_render_set_context',
  'air_style_clip_refbox_map_len',
  'air_style_clip_refbox_map_ptr',
  'air_style_custom_props_count',
  'air_style_custom_props_len',
  'air_style_custom_props_ptr',
  'air_style_custom_props_stride_u32',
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
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
  'fs_atlas_plan',
  'fs_atlas_plan_output_len',
  'fs_atlas_plan_output_ptr',
]);

// M485/M545/M142: the audit-core ABI 5 namespace surface = the 191 v4 base
// namespace names (AUDIT_CORE_NAMESPACE_EXPORT_NAMES) + the 128 additive v5
// slice exports = 319 names.
const AUDIT_CORE_V5_NAMESPACE_EXPORT_NAMES = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_EXPORT_NAMES,
  ...AUDIT_CORE_V5_ADDITIVE_EXPORT_NAMES,
]);

function pinnedExports(allNames, requiredNames, abiPin = null) {
  const required = new Set(requiredNames);
  return Object.freeze({
    requiredExports: Object.freeze(requiredNames.map((name) => Object.freeze({
      name,
      kind: name === 'memory' ? 'memory' : 'function',
    }))),
    allowedExports: Object.freeze([...allNames]),
    requiredNames: Object.freeze([...requiredNames]),
    allNames: Object.freeze([...allNames]),
    ...(abiPin || {}),
    _requiredSet: required,
  });
}

// M418/M442/M456/M485/M518/M531/M545: ABI 5 final-form profile — the only
// profile (319 namespace exports + 2 core ABI + memory = 322 required / 322
// allowed, 0 linker globals; caps known+required 0x7ffffffe).
const AUDIT_CORE_FINAL_FORM_CORE_V5 = pinnedExports(
  [...AUDIT_CORE_V5_NAMESPACE_EXPORT_NAMES, 'air_core_abi_version', 'air_core_capabilities', 'memory'],
  [...AUDIT_CORE_V5_NAMESPACE_EXPORT_NAMES, 'air_core_abi_version', 'air_core_capabilities', 'memory'],
  {
    abiVersion: AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5,
    capabilities: AUDIT_CORE_FINAL_FORM_CAPABILITY_MASK_V5,
    requiredCapabilitiesMask: AUDIT_CORE_FINAL_FORM_REQUIRED_CAPABILITIES_V5,
  },
);

// M485: probe-selected per-ABI final-form profile map now holds ABI 5 only;
// an ABI 4 / v3 / v2 / v1 core fails closed with
// AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH.
export const AUDIT_WASM_FINAL_FORM_CORE_PROFILES = Object.freeze({
  [AUDIT_CORE_FINAL_FORM_ABI_VERSION_V5]: AUDIT_CORE_FINAL_FORM_CORE_V5,
});

export const AUDIT_WASM_FINAL_FORM = Object.freeze({
  // ABI 5-only final-form pin: top-level fields are the ABI 5 pins and
  // `abiProfiles` carries the single ABI 5 profile selected by the
  // air_core_abi_version() probe inside validateWasmModuleFinalForm.
  core: Object.freeze({
    ...AUDIT_CORE_FINAL_FORM_CORE_V5,
    abiProfiles: AUDIT_WASM_FINAL_FORM_CORE_PROFILES,
  }),
});

// Resolve the final-form expectation for a logical wasm name. Callers may
// supply custom expectations via options.wasmFinalForm { core? } (or core-br),
// but fail-closed: a custom expectation may only ADD required exports or
// SHRINK the allowed surface relative to the pinned profile; it may never
// drop a pinned required export or widen the allowed set (that would be a
// threshold relaxation). Malformed overrides throw INVALID_ARGUMENTS
// rather than being silently ignored -- including a contradictory `kind`
// for an already-pinned required export (e.g. {name:'memory',
// kind:'function'}): silently keeping the pin would hide a caller bug, and
// silently accepting the override would downgrade the pinned kind.
// Contract note for build-wx auditWasmOverrides callers (M92-R2): those
// overrides substitute the wasm artifact *bytes* (they stage whatever host
// file is given, with matching bytes/sha256 accounting), but they are NOT
// a gate bypass. build-wx's own gate validates the staged artifacts with
// this exit-code profile over a readable dir, so a substituted artifact
// must itself be a genuine import-free module carrying the pinned export
// surface; tiny fake/stub wasm now fails the build gate closed
// (AUDIT_WASM_FINAL_FORM_*) instead of passing on the size floor alone.
// Use stageAuditWasm:false / runGate:false for probe-only builds that must
// ship placeholder wasm.
export function resolveWasmFinalFormExpectation(logicalName, overrides) {
  // M196/M223: `core-br` (the .wasm.br twin of the single unified core) shares
  // the pinned `core` module surface; standalone layout/font twins are retired.
  const profileName = logicalName === 'core-br' ? 'core' : logicalName;
  const pinned = AUDIT_WASM_FINAL_FORM[profileName];
  if (!pinned) {
    throw new PackageGateError(`unknown audit wasm logical name '${logicalName}' (core/core-br only)`, 'INVALID_ARGUMENTS');
  }
  if (overrides === undefined || overrides === null) return pinned;
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new PackageGateError('wasmFinalForm overrides must be an object { requiredExports?, allowedExports? }', 'INVALID_ARGUMENTS');
  }
  const normNames = (list, label) => {
    if (!Array.isArray(list)) throw new PackageGateError(`wasmFinalForm.${label} must be an array`, 'INVALID_ARGUMENTS');
    const out = [];
    for (const item of list) {
      const name = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.name : null);
      const kind = item && typeof item === 'object' ? (item.kind || null) : null;
      if (typeof name !== 'string' || name.length === 0) {
        throw new PackageGateError(`wasmFinalForm.${label} entries must be non-empty names or {name, kind}`, 'INVALID_ARGUMENTS');
      }
      out.push({ name, kind });
    }
    return out;
  };
  const applyOverrides = (base) => {
    let required = base.requiredExports.map((r) => ({ name: r.name, kind: r.kind }));
    let allowed = [...base.allowedExports];
    if (overrides.requiredExports !== undefined) {
      const extra = normNames(overrides.requiredExports, 'requiredExports');
      const byName = new Map(required.map((r) => [r.name, r]));
      for (const e of extra) {
        const existing = byName.get(e.name);
        if (existing) {
          // M92-R2: re-listing a pinned required export is fine when the
          // kind agrees (or is unspecified); a contradictory kind throws
          // instead of silently winning -- the override contract promises
          // malformed overrides are never silently ignored.
          if (e.kind !== null && e.kind !== existing.kind) {
            throw new PackageGateError(
              `wasmFinalForm.requiredExports re-lists pinned '${logicalName}' export '${e.name}' with kind '${e.kind}' but the pin requires kind '${existing.kind}' (contradictory override rejected; pins may only be tightened, never reshaped)`,
              'INVALID_ARGUMENTS',
            );
          }
          continue;
        }
        const added = { name: e.name, kind: e.kind || 'function' };
        required.push(added);
        byName.set(e.name, added);
      }
      // Fail-closed: pinned required exports can never be dropped by an
      // override (a missing pinned export in the override list is ignored,
      // i.e. the pin still applies); only additions widen the requirement.
    }
    if (overrides.allowedExports !== undefined) {
      const wanted = normNames(overrides.allowedExports, 'allowedExports').map((e) => e.name);
      const pinnedSet = new Set(base.allowedExports);
      for (const name of wanted) {
        if (!pinnedSet.has(name)) {
          throw new PackageGateError(
            `wasmFinalForm.allowedExports may only shrink the pinned '${logicalName}' surface; '${name}' is outside the pin (relaxation forbidden)`,
            'INVALID_ARGUMENTS',
          );
        }
      }
      // Intersection keeps every pinned-required name allowed even if the
      // caller shrank aggressively; required presence is enforced above.
      allowed = base.allowedExports.filter((n) => wanted.includes(n) || base._requiredSet.has(n));
    }
    return Object.freeze({
      requiredExports: Object.freeze(required.map((r) => Object.freeze(r))),
      allowedExports: Object.freeze(allowed),
      requiredNames: Object.freeze(required.map((r) => r.name)),
      allNames: base.allNames,
      ...(base.abiVersion !== undefined ? { abiVersion: base.abiVersion } : {}),
      ...(base.capabilities !== undefined ? { capabilities: base.capabilities } : {}),
      ...(base.requiredCapabilitiesMask !== undefined ? { requiredCapabilitiesMask: base.requiredCapabilitiesMask } : {}),
      _requiredSet: new Set(required.map((r) => r.name)),
    });
  };
  if (pinned.abiProfiles && typeof pinned.abiProfiles === 'object' && !Array.isArray(pinned.abiProfiles)) {
    // M485: tighten the ABI 5 profile with the same override (the probe inside
    // validateWasmModuleFinalForm selects the pinned ABI 5 entry).
    const abiProfiles = {};
    for (const abi of Object.keys(pinned.abiProfiles)) {
      abiProfiles[abi] = applyOverrides(pinned.abiProfiles[abi]);
    }
    const primary = abiProfiles[String(AUDIT_CORE_FINAL_FORM_ABI_VERSION)] || abiProfiles[Object.keys(abiProfiles)[0]];
    return Object.freeze({
      ...primary,
      abiProfiles: Object.freeze(abiProfiles),
    });
  }
  return applyOverrides(pinned);
}

function readWasmFileBytes(file) {
  if (!file || typeof file !== 'object') return null;
  const direct = toUint8Array(file.bytesContent !== undefined ? file.bytesContent : file.content);
  if (direct) return direct;
  if (typeof file.readBytes === 'function') {
    try {
      const got = toUint8Array(file.readBytes());
      if (got) return got;
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// M92 final-form checks. The final form of a wx package ships the single
// unified core as a plain .wasm and/or brotli-compressed .wasm.br twin
// artifact (WXWebAssembly accepts both; docs/07 section 4), and carries
// bundle-limits metadata declaring the platform byte limits it was built
// against. The gate previously only checked plain-.wasm placement by path +
// size: a zero-filled stub, a corrupt brotli stream, a wasm with the wrong
// export surface, or a metadata block claiming relaxed limits would all pass
// silently. The validators below close those holes. They only ever run when
// the audit placement check is already enabled (requireAuditWasm / flagged
// manifest entries, see shouldCheckAuditWasmPlacement), so packages without
// audit wasm keep the historical sizing-only verdict untouched, and no
// threshold is ever relaxed: declared limits may only tighten the defaults.
// ---------------------------------------------------------------------------

// Canonical .wasm.br companion of the unified core
// ('audit-wasm/audit_core.wasm.br', logical `core-br`) lives in
// AUDIT_CORE_WASM_BR_PACKAGE_PATHS above (M186/M196). Any other .wasm.br path
// fails closed under the M325 canonical wasm rule.

export function isWasmBrPackagePath(relPath) {
  return toPosixPath(relPath).toLowerCase().endsWith('.wasm.br');
}

// Brotli decompression budget for .wasm.br validation. The decompressed
// module must plausibly be a real audit wasm (the size floor applies to the
// decompressed bytes), and the budget stops a zip-bomb-style brotli stream
// from expanding without bound during a static gate run.
export const AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES = 16 * MiB;

const WASM_MAGIC = Object.freeze([0x00, 0x61, 0x73, 0x6d]); // "\0asm"

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

// Validate one wasm module's final form: magic header, compiles, zero
// imports, and the expected export surface (every required export present
// with the right kind; no unexpected exports). Pure and fail-closed: any
// malformed input yields { pass:false, code, message }, never a throw past
// the caller and never a guessed pass. `expected` is
// { requiredExports: [{name, kind}], allowedExports?: string[] } where kind
// is a WebAssembly.Module export kind ('function' | 'memory' | ...).
// Malformed expected entries (non-string/empty required names, non-array
// requiredExports/allowedExports) fail closed with
// AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION (M92-R2): silently skipping a
// malformed entry would collapse the requirement to "nothing required"
// and pass an arbitrary import-free module.
export function validateWasmModuleFinalForm(bytes, expected = {}) {
  const fail = (code, message, extra = {}) => ({ pass: false, code, message, ...extra });
  const buf = toUint8Array(bytes);
  if (!buf) return fail('AUDIT_WASM_FINAL_FORM_INVALID_BYTES', 'wasm bytes must be a Uint8Array / ArrayBuffer view');
  if (buf.length < 8) return fail('AUDIT_WASM_FINAL_FORM_TRUNCATED', `wasm module is ${buf.length} B; shorter than the 8 B magic+version header`);
  if (buf[0] !== WASM_MAGIC[0] || buf[1] !== WASM_MAGIC[1] || buf[2] !== WASM_MAGIC[2] || buf[3] !== WASM_MAGIC[3]) {
    return fail('AUDIT_WASM_FINAL_FORM_BAD_MAGIC', 'wasm module does not start with the \\0asm magic header');
  }
  let mod;
  try {
    mod = new WebAssembly.Module(buf);
  } catch (err) {
    return fail('AUDIT_WASM_FINAL_FORM_COMPILE_FAILED', `wasm module failed to compile: ${err && err.message ? err.message : String(err)}`);
  }
  let imports;
  let exportsList;
  try {
    imports = WebAssembly.Module.imports(mod);
    exportsList = WebAssembly.Module.exports(mod);
  } catch (err) {
    return fail('AUDIT_WASM_FINAL_FORM_INSPECT_FAILED', `wasm module introspection failed: ${err && err.message ? err.message : String(err)}`);
  }
  if (imports.length > 0) {
    return fail(
      'AUDIT_WASM_FINAL_FORM_HAS_IMPORTS',
      `audit wasm must be import-free (0 imports) but declares ${imports.length}: ${imports.slice(0, 5).map((i) => `${i.module}.${i.name}`).join(', ')}`,
      { importCount: imports.length },
    );
  }
  if (expected !== undefined && (expected === null || typeof expected !== 'object' || Array.isArray(expected))) {
    return fail('AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION', 'expected must be an object { requiredExports?, allowedExports? } when provided');
  }
  const rawExpectation = expected || {};
  // M485 ABI 5-only final form: when the expectation carries `abiProfiles`
  // (map of core ABI version -> pinned profile), the module is instantiated
  // once and its air_core_abi_version() probe selects the exact profile. The
  // map holds only ABI 5 (322 required / 322 allowed / caps known+required
  // 0x7ffffffe, dist); any other ABI version (v4/v3/v2/v1) fails closed.
  const abiProfiles = rawExpectation.abiProfiles !== undefined && rawExpectation.abiProfiles !== null
    ? rawExpectation.abiProfiles
    : null;
  if (abiProfiles !== null && (typeof abiProfiles !== 'object' || Array.isArray(abiProfiles))) {
    return fail('AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION', 'expected.abiProfiles must be an object mapping ABI version -> profile');
  }
  let expectation = rawExpectation;
  let preInstance = null;
  if (abiProfiles !== null) {
    let instance;
    try {
      instance = new WebAssembly.Instance(mod);
    } catch (err) {
      return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', `audit wasm ABI probe instantiation failed: ${err && err.message ? err.message : String(err)}`);
    }
    preInstance = instance;
    const ex = instance.exports;
    if (typeof ex.air_core_abi_version !== 'function') {
      // Not a unified core (e.g. a legacy standalone kernel module): fall
      // through to the primary (ABI 5) profile so the export-surface check
      // reports the missing core exports fail-closed.
      expectation = abiProfiles[String(AUDIT_CORE_FINAL_FORM_ABI_VERSION)] || abiProfiles[Object.keys(abiProfiles)[0]];
    } else {
      let probedAbi;
      try {
        probedAbi = ex.air_core_abi_version();
      } catch (err) {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', `air_core_abi_version() threw: ${err && err.message ? err.message : String(err)}`);
      }
      const selected = Object.prototype.hasOwnProperty.call(abiProfiles, String(probedAbi)) ? abiProfiles[probedAbi] : null;
      if (!selected || typeof selected !== 'object' || Array.isArray(selected)) {
        const expectedVersions = Object.keys(abiProfiles).join(' or ');
        return fail(
          'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH',
          `air_core_abi_version() returned ${String(probedAbi)} (expected ${expectedVersions}; ABI 5 unified core required)`,
          { abiVersion: probedAbi, expectedAbiVersion: Object.keys(abiProfiles).map(Number) },
        );
      }
      expectation = selected;
    }
  }
  if (expectation.requiredExports !== undefined && !Array.isArray(expectation.requiredExports)) {
    return fail('AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION', 'expected.requiredExports must be an array of {name, kind} entries');
  }
  if (expectation.allowedExports !== undefined && expectation.allowedExports !== null && !Array.isArray(expectation.allowedExports)) {
    return fail('AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION', 'expected.allowedExports must be an array of export names (or null/undefined for no surface cap)');
  }
  const required = Array.isArray(expectation.requiredExports) ? expectation.requiredExports : [];
  const allowed = Array.isArray(expectation.allowedExports) ? new Set(expectation.allowedExports) : null;
  const byName = new Map(exportsList.map((e) => [e.name, e.kind]));
  const missing = [];
  const wrongKind = [];
  for (const req of required) {
    const name = typeof req === 'string' ? req : req && req.name;
    const kind = typeof req === 'string' ? null : (req && req.kind) || null;
    if (typeof name !== 'string' || !name) {
      return fail(
        'AUDIT_WASM_FINAL_FORM_INVALID_EXPECTATION',
        `malformed required-export entry ${JSON.stringify(req) ?? String(req)}: every required export must name a non-empty string (refusing to skip it and collapse to "nothing required")`,
      );
    }
    if (!byName.has(name)) missing.push(name);
    else if (kind && byName.get(name) !== kind) wrongKind.push(`${name} (want ${kind}, got ${byName.get(name)})`);
  }
  if (missing.length > 0) {
    return fail('AUDIT_WASM_FINAL_FORM_MISSING_EXPORTS', `audit wasm is missing ${missing.length} required export(s): ${missing.join(', ')}`, { missingExports: missing });
  }
  if (wrongKind.length > 0) {
    return fail('AUDIT_WASM_FINAL_FORM_EXPORT_KIND_MISMATCH', `audit wasm export kind mismatch: ${wrongKind.join(', ')}`, { wrongKindExports: wrongKind });
  }
  if (allowed) {
    const unexpected = exportsList.map((e) => e.name).filter((n) => !allowed.has(n));
    if (unexpected.length > 0) {
      return fail('AUDIT_WASM_FINAL_FORM_UNEXPECTED_EXPORTS', `audit wasm declares ${unexpected.length} unexpected export(s) outside the pinned surface: ${unexpected.join(', ')}`, { unexpectedExports: unexpected });
    }
  }
  // M232: pinned ABI/capability probe for the unified core final form. When
  // the expectation pins the core ABI version and capability contract, the
  // module is instantiated (import-free was already enforced above) and the
  // probes must match exactly: wrong ABI version, unknown/reserved capability
  // bits or a missing required capability bit fail closed.
  if (expectation.abiVersion !== undefined || expectation.capabilities !== undefined || expectation.requiredCapabilitiesMask !== undefined) {
    let instance = preInstance;
    if (instance === null) {
      try {
        instance = new WebAssembly.Instance(mod);
      } catch (err) {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', `audit wasm ABI probe instantiation failed: ${err && err.message ? err.message : String(err)}`);
      }
    }
    const ex = instance.exports;
    if (expectation.abiVersion !== undefined) {
      if (typeof ex.air_core_abi_version !== 'function') {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', 'audit wasm ABI probe export air_core_abi_version is missing or not callable');
      }
      let abiVersion;
      try {
        abiVersion = ex.air_core_abi_version();
      } catch (err) {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', `air_core_abi_version() threw: ${err && err.message ? err.message : String(err)}`);
      }
      if (abiVersion !== expectation.abiVersion) {
        return fail(
          'AUDIT_WASM_FINAL_FORM_ABI_VERSION_MISMATCH',
          `air_core_abi_version() returned ${String(abiVersion)} (expected ${expectation.abiVersion}; ABI 5 unified core required)`,
          { abiVersion, expectedAbiVersion: expectation.abiVersion },
        );
      }
    }
    if (expectation.capabilities !== undefined || expectation.requiredCapabilitiesMask !== undefined) {
      if (typeof ex.air_core_capabilities !== 'function') {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', 'audit wasm ABI probe export air_core_capabilities is missing or not callable');
      }
      let rawCaps;
      try {
        rawCaps = ex.air_core_capabilities();
      } catch (err) {
        return fail('AUDIT_WASM_FINAL_FORM_ABI_PROBE_FAILED', `air_core_capabilities() threw: ${err && err.message ? err.message : String(err)}`);
      }
      if (typeof rawCaps !== 'number' || !Number.isInteger(rawCaps) || rawCaps < 0 || rawCaps > 0xffffffff) {
        return fail('AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID', `air_core_capabilities() returned an invalid mask ${String(rawCaps)}`);
      }
      const mask = rawCaps >>> 0;
      if ((mask & 1) !== 0) {
        return fail('AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID', `air_core_capabilities() sets reserved bit 0 (mask ${mask})`, { capabilities: mask });
      }
      const knownMask = expectation.capabilities !== undefined ? expectation.capabilities : 0xffffffff;
      if ((mask & ~knownMask) !== 0) {
        return fail('AUDIT_WASM_FINAL_FORM_CAPABILITY_INVALID', `air_core_capabilities() carries unknown bits (mask ${mask}; known mask 0x${knownMask.toString(16)})`, { capabilities: mask, knownMask });
      }
      const requiredMask = expectation.requiredCapabilitiesMask !== undefined ? expectation.requiredCapabilitiesMask : 0;
      if ((mask & requiredMask) !== requiredMask) {
        return fail(
          'AUDIT_WASM_FINAL_FORM_CAPABILITY_MISSING',
          `air_core_capabilities() mask ${mask} lacks required capability bits 0x${requiredMask.toString(16)}`,
          { capabilities: mask, requiredCapabilitiesMask: requiredMask },
        );
      }
    }
  }
  return {
    pass: true,
    code: null,
    message: null,
    exportCount: exportsList.length,
    exportNames: exportsList.map((e) => e.name),
    importCount: 0,
  };
}

// Validate one brotli-compressed .wasm.br artifact: the stream must
// decompress within budget, the decompressed bytes must clear the same
// size floor as plain .wasm, and the inner module must pass the final-form
// export check. Plain-.wasm bytes stored under a .br name (or vice versa)
// fail closed here.
export function validateWasmBrFinalForm(brBytes, expected = {}, options = {}) {
  const fail = (code, message, extra = {}) => ({ pass: false, code, message, ...extra });
  const buf = toUint8Array(brBytes);
  if (!buf) return fail('AUDIT_WASM_BR_INVALID_BYTES', 'wasm.br bytes must be a Uint8Array / ArrayBuffer view');
  if (buf.length === 0) return fail('AUDIT_WASM_BR_EMPTY', 'wasm.br artifact is empty (0 B)');
  const maxDecompressed = options.maxDecompressedBytes !== undefined
    ? options.maxDecompressedBytes
    : AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES;
  if (!Number.isSafeInteger(maxDecompressed) || maxDecompressed <= 0) {
    return fail('AUDIT_WASM_BR_INVALID_BUDGET', `maxDecompressedBytes must be a positive safe integer, got ${maxDecompressed}`);
  }
  let decompressed;
  try {
    decompressed = brotliDecompressSync(buf, { maxOutputLength: maxDecompressed + 1 });
  } catch (err) {
    return fail('AUDIT_WASM_BR_DECOMPRESS_FAILED', `wasm.br brotli decompression failed: ${err && err.message ? err.message : String(err)}`);
  }
  if (decompressed.length > maxDecompressed) {
    return fail('AUDIT_WASM_BR_TOO_LARGE', `wasm.br decompresses to ${decompressed.length} B, over the ${maxDecompressed} B validation budget`);
  }
  const minBytes = options.minDecompressedBytes !== undefined ? options.minDecompressedBytes : AUDIT_WASM_MIN_BYTES;
  if (!(decompressed.length > minBytes)) {
    return fail('AUDIT_WASM_BR_TOO_SMALL', `wasm.br decompresses to ${decompressed.length} B (must exceed ${minBytes} B; tiny stubs do not satisfy the final-form check)`, { decompressedBytes: decompressed.length });
  }
  const inner = validateWasmModuleFinalForm(decompressed, expected);
  if (!inner.pass) return { ...inner, decompressedBytes: decompressed.length };
  return { ...inner, decompressedBytes: decompressed.length };
}

// Bundle-limits metadata carried by final-form packages (game.json field
// `bundleLimits`): it declares the platform byte limits the package was
// built against. Fail-closed rules: the block, when present, must be a
// plain object with only known positive-integer fields, and every declared
// limit must be <= the gate defaults (tightening is fine, relaxing the
// official hard limits is forbidden). Absent metadata is valid:
// normalizeBundleLimitsMetadata returns {} and the gate falls back to the
// defaults, so historical packages keep their verdict.
export const BUNDLE_LIMITS_METADATA_FIELD = 'bundleLimits';
export const BUNDLE_LIMITS_METADATA_KEYS = Object.freeze(Object.keys(DEFAULT_LIMITS));

export function normalizeBundleLimitsMetadata(manifest) {
  if (manifest === null || manifest === undefined) return {};
  if (typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PackageGateError('bundleLimits 元数据宿主必须是 JSON 对象（game.json/app.json 根）', 'INVALID_BUNDLE_LIMITS_METADATA');
  }
  if (!Object.prototype.hasOwnProperty.call(manifest, BUNDLE_LIMITS_METADATA_FIELD)) return {};
  const raw = manifest[BUNDLE_LIMITS_METADATA_FIELD];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PackageGateError(
      `game.json.${BUNDLE_LIMITS_METADATA_FIELD} 必须是对象 { ${BUNDLE_LIMITS_METADATA_KEYS.join(', ')} }，收到 ${raw === null ? 'null' : typeof raw}`,
      'INVALID_BUNDLE_LIMITS_METADATA',
    );
  }
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!BUNDLE_LIMITS_METADATA_KEYS.includes(key)) {
      throw new PackageGateError(
        `game.json.${BUNDLE_LIMITS_METADATA_FIELD}.${key} 是未知限额键（仅允许 ${BUNDLE_LIMITS_METADATA_KEYS.join('/')}）`,
        'INVALID_BUNDLE_LIMITS_METADATA',
      );
    }
    const val = raw[key];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0) {
      throw new PackageGateError(
        `game.json.${BUNDLE_LIMITS_METADATA_FIELD}.${key} 必须是正安全整数（字节数），收到 ${val}`,
        'INVALID_BUNDLE_LIMITS_METADATA',
      );
    }
    if (val > DEFAULT_LIMITS[key]) {
      throw new PackageGateError(
        `game.json.${BUNDLE_LIMITS_METADATA_FIELD}.${key}=${val} 试图放宽平台硬限 ${DEFAULT_LIMITS[key]} B；bundleLimits 元数据只允许收紧、不允许放宽（docs/07 硬门 / ADR-029）`,
        'BUNDLE_LIMITS_METADATA_RELAXATION_FORBIDDEN',
      );
    }
    out[key] = val;
  }
  return out;
}

// FontAsset blobs ship in subpackages only (§3.4-3 / §3.3.3): .faf1 binaries
// plus *.fontasset files. Placement in the main package is a hard fail when
// the audit-wasm check is enabled.
export function isFontAssetPackagePath(relPath) {
  const base = toPosixPath(relPath).toLowerCase();
  return base.endsWith('.faf1') || base.endsWith('.fontasset');
}

// Phase F precompiled CSS rule tables (.apr1) ship inside game subpackages
// only (games/<id>/rules.apr1); placement in the main package is a hard fail
// when the audit placement check is enabled.
export function isPrecompiledRulesPackagePath(relPath) {
  const base = toPosixPath(relPath).toLowerCase();
  return base.endsWith('.apr1');
}

// M325 canonical rule: only the canonical core paths are allowed; every
// other wasm artifact (plain or brotli twin) is rejected by the placement
// rule regardless of basename. No per-legacy-name helper exists here.

// M1460/M196/M223: size floor for "real" audit wasm. Committed dist files are
// far above it (unified core ~1.5 MB); tiny stubs named like the real files
// must not satisfy the placement check. The threshold can be tightened via
// options.auditWasmMinBytes.core (still fail-closed: overrides may only raise
// the floor, never lower it). The core-br twin is validated against the
// `core` floor (applied to its decompressed bytes).
export const AUDIT_WASM_MIN_BYTES = 50000;

export function resolveAuditWasmMinBytes(overrides) {
  const resolved = {
    core: AUDIT_WASM_MIN_BYTES,
  };
  if (overrides === undefined || overrides === null) return resolved;
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new PackageGateError('auditWasmMinBytes 必须是 { core? } 对象', 'INVALID_AUDIT_WASM_MIN_BYTES');
  }
  for (const key of Object.keys(overrides)) {
    if (!Object.prototype.hasOwnProperty.call(resolved, key)) {
      throw new PackageGateError(`auditWasmMinBytes.${key} 是未知逻辑名（仅允许 core）`, 'INVALID_AUDIT_WASM_MIN_BYTES');
    }
    const val = overrides[key];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
      throw new PackageGateError(`auditWasmMinBytes.${key} 必须是非负安全整数，收到 ${val}`, 'INVALID_AUDIT_WASM_MIN_BYTES');
    }
    if (val < AUDIT_WASM_MIN_BYTES) {
      throw new PackageGateError(
        `auditWasmMinBytes.${key}=${val} 试图放宽 audit wasm 尺寸下限 ${AUDIT_WASM_MIN_BYTES} B；只允许收紧、不允许放宽（M1460 fail-closed）`,
        'AUDIT_WASM_MIN_BYTES_RELAXATION_FORBIDDEN',
      );
    }
    resolved[key] = val;
  }
  return resolved;
}

// M325 canonical rule: stray/misplaced wasm artifacts (including any
// audit-named .wasm.br outside the canonical twin paths) are collected by the
// generic non-canonical wasm scan below -- no audit-basename special case.

// Collect the audit wasm / FontAsset placement facts from an already
// attributed file list. Pure: takes {path, bytes, ownerType} rows.
export function collectAuditWasmPlacement(files, subpackages) {
  const list = Array.isArray(files) ? files : [];
  const subs = Array.isArray(subpackages) ? subpackages : [];
  const byPath = new Map();
  for (const f of list) {
    if (f && typeof f.path === 'string') byPath.set(toPosixPath(f.path), f);
  }
  const auditFiles = [];
  for (const [logicalName, packagePath] of Object.entries(AUDIT_CORE_WASM_PACKAGE_PATHS)) {
    const found = byPath.get(packagePath);
    if (found) {
      auditFiles.push({
        logicalName,
        packagePath,
        artifactKind: 'wasm',
        bytes: typeof found.bytes === 'number' ? found.bytes : 0,
        ownerType: found.ownerType || 'main',
        subpackageRoot: found.subpackageRoot ?? null,
      });
    }
  }
  // M92/M196: brotli final-form companion ('audit-wasm/audit_core.wasm.br')
  // collected the same way; placement/export validation happens in
  // evaluateWxPackageSizes when readable bytes are available.
  const wasmBrFiles = [];
  for (const [logicalName, packagePath] of Object.entries(AUDIT_CORE_WASM_BR_PACKAGE_PATHS)) {
    const found = byPath.get(packagePath);
    if (found) {
      wasmBrFiles.push({
        logicalName,
        packagePath,
        artifactKind: 'wasm.br',
        bytes: typeof found.bytes === 'number' ? found.bytes : 0,
        ownerType: found.ownerType || 'main',
        subpackageRoot: found.subpackageRoot ?? null,
      });
    }
  }
  // M325 canonical rule: every wasm artifact (.wasm / .wasm.br) outside the
  // canonical unified core paths is a hard fail, regardless of basename.
  const nonCanonicalWasmFiles = list
    .filter((f) => f && typeof f.path === 'string' && isNonCanonicalWasmPath(f.path))
    .map((f) => ({
      path: toPosixPath(f.path),
      bytes: typeof f.bytes === 'number' ? f.bytes : 0,
      ownerType: f.ownerType || 'main',
      subpackageRoot: f.subpackageRoot ?? null,
    }));
  const fontAssetFiles = list
    .filter((f) => f && typeof f.path === 'string' && isFontAssetPackagePath(f.path))
    .map((f) => ({
      path: toPosixPath(f.path),
      bytes: typeof f.bytes === 'number' ? f.bytes : 0,
      ownerType: f.ownerType || 'main',
      subpackageRoot: f.subpackageRoot ?? null,
    }));
  const fontAssetsInMain = fontAssetFiles.filter((f) => f.ownerType === 'main');
  const precompiledRulesFiles = list
    .filter((f) => f && typeof f.path === 'string' && isPrecompiledRulesPackagePath(f.path))
    .map((f) => ({
      path: toPosixPath(f.path),
      bytes: typeof f.bytes === 'number' ? f.bytes : 0,
      ownerType: f.ownerType || 'main',
      subpackageRoot: f.subpackageRoot ?? null,
    }));
  const precompiledRulesInMain = precompiledRulesFiles.filter((f) => f.ownerType === 'main');
  return {
    auditFiles,
    nonCanonicalWasmFiles,
    fontAssetFiles,
    fontAssetsInMain,
    precompiledRulesFiles,
    precompiledRulesInMain,
    wasmBrFiles,
    subpackageRoots: subs.map((s) => s.root),
  };
}

// Decide whether the strict audit placement check applies. Enabled when the
// caller forces it (requireAuditWasm) or when the manifest explicitly
// declares audit wasm (an entry flagged auditWasm/auditCore:true, or game.json
// wasmFiles entries), so legacy fixtures that merely carry probe wasm at
// canonical names keep today's verdict. Direct API callers that pass bare
// {packagePath, bytes} entries WITHOUT the audit flag keep the historical
// behavior too; the flag is what build-wx sets on its staged entries.
export function shouldCheckAuditWasmPlacement({ manifestEntries, requireAuditWasm } = {}) {
  if (requireAuditWasm === true) return true;
  const canonical = new Set([
    ...Object.values(AUDIT_CORE_WASM_PACKAGE_PATHS),
    ...Object.values(AUDIT_CORE_WASM_BR_PACKAGE_PATHS),
  ]);
  const entries = Array.isArray(manifestEntries) ? manifestEntries : [];
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const p = manifestEntryPackagePath(e);
    if (!p || !canonical.has(p)) continue;
    if (e.auditWasm === true || e.auditCore === true || e.fromGameJsonManifest === true) return true;
  }
  return false;
}

function manifestEntryPackagePath(entry) {
  const p = typeof entry.packagePath === 'string' ? entry.packagePath
    : typeof entry.path === 'string' ? entry.path
    : typeof entry.dest === 'string' ? entry.dest : null;
  return p ? toPosixPath(p).replace(/^\.\//, '') : null;
}

// M325: no mode switch exists any more. The canonical wasm rule is the only
// placement contract; callers passing the retired `auditWasmMode` option are
// rejected fail-closed in evaluateWxPackageSizes.

const FONT_EXTENSIONS = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2', '.eot']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico', '.avif', '.astc', '.pkm', '.ktx', '.ktx2']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.ogg', '.wav', '.m4a', '.aac', '.flac']);
const MODEL_EXTENSIONS = new Set(['.glb', '.gltf', '.fbx', '.obj']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov']);
const DATA_EXTENSIONS = new Set(['.json', '.txt', '.csv', '.xml']);

export class PackageGateError extends Error {
  constructor(message, code = 'INVALID_PACKAGE', details = {}) {
    super(message);
    this.name = 'PackageGateError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function toPosixPath(value) {
  return String(value).replace(/\\/g, '/');
}

export function classifyFileExtension(relPath) {
  const base = path.posix.basename(toPosixPath(relPath));
  const lower = base.toLowerCase();
  if (lower.endsWith('.wasm.br')) return '.wasm.br';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return '(no-ext)';
  return lower.slice(dot);
}

export function classifyFileKind(relPath) {
  const ext = classifyFileExtension(relPath);
  const lowerPath = toPosixPath(relPath).toLowerCase();
  // Source maps are debug artifacts, never executable JS: classify separately so
  // they never enter JS risk totals yet remain visible in byte accounting.
  if (lowerPath.endsWith('.js.map') || lowerPath.endsWith('.mjs.map') || lowerPath.endsWith('.cjs.map')
    || lowerPath.endsWith('.css.map') || lowerPath.endsWith('.wasm.map') || ext === '.map') {
    return 'source-map';
  }
  if (ext === '.air1' || ext === '.bin' || ext === '.fbm1') {
    return ext === '.air1' ? 'air1' : 'ir-binary';
  }
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.wasm' || ext === '.wasm.br') return 'wasm';
  if (FONT_EXTENSIONS.has(ext)) return 'font';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
  if (MODEL_EXTENSIONS.has(ext)) return 'model';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  if (DATA_EXTENSIONS.has(ext)) return 'data';
  if (ext === '.html' || ext === '.css') return 'web-markup';
  return 'other';
}

export function normalizeSubpackageRoot(rawRoot, label = 'subpackages[].root') {
  if (typeof rawRoot !== 'string') {
    throw new PackageGateError(`${label} 必须是字符串，收到 ${typeof rawRoot}`, 'INVALID_ROOT');
  }
  if (rawRoot.includes('\0')) {
    throw new PackageGateError(`${label} 含 NUL 字符`, 'INVALID_ROOT');
  }
  const slashed = toPosixPath(rawRoot).trim();
  if (!slashed) {
    throw new PackageGateError(`${label} 不能为空字符串（主包无 root，分包 root 必须为非空目录）`, 'INVALID_ROOT');
  }
  if (slashed.startsWith('/') || slashed.startsWith('//')) {
    throw new PackageGateError(`${label} 禁止绝对路径：${rawRoot}`, 'INVALID_ROOT');
  }
  if (/^[A-Za-z]:/.test(slashed)) {
    throw new PackageGateError(`${label} 禁止 Windows 盘符/绝对路径：${rawRoot}`, 'INVALID_ROOT');
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(slashed)) {
    throw new PackageGateError(`${label} 禁止 URI/协议 scheme 路径：${rawRoot}`, 'INVALID_ROOT');
  }

  const segments = slashed.split('/');
  const cleanSegments = [];
  for (const seg of segments) {
    if (seg === '') continue;
    if (seg === '.') {
      throw new PackageGateError(`${label} 禁止包含 '.' 当前目录段（分包 root 必须指向明确子目录）：${rawRoot}`, 'INVALID_ROOT');
    }
    if (seg === '..') {
      throw new PackageGateError(`${label} 禁止包含 '..' 路径穿越段：${rawRoot}`, 'INVALID_ROOT');
    }
    if (/[\x00-\x1f\x7f]/.test(seg) || /[<>:"|?*]/.test(seg)) {
      throw new PackageGateError(`${label} 目录名含非法字符：${rawRoot}`, 'INVALID_ROOT');
    }
    if (seg.endsWith(' ') || seg.endsWith('.')) {
      throw new PackageGateError(`${label} 非法目录段（中间段尾随空格或目录段尾随点导致路径歧义）：${rawRoot}`, 'INVALID_ROOT');
    }
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(seg)) {
      throw new PackageGateError(`${label} 目录段为 Windows 保留设备名：${rawRoot}`, 'INVALID_ROOT');
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    throw new PackageGateError(`${label} 规范化后为空（等价于整个包根目录），非法分包 root：${rawRoot}`, 'INVALID_ROOT');
  }
  return cleanSegments.join('/');
}

export function parseSubpackages(manifest, { sourceLabel = 'manifest' } = {}) {
  if (manifest === null || manifest === undefined) return [];
  if (typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PackageGateError(`${sourceLabel} 根节点必须是 JSON 对象`, 'INVALID_MANIFEST');
  }
  const hasLower = Object.prototype.hasOwnProperty.call(manifest, 'subpackages');
  const hasUpper = Object.prototype.hasOwnProperty.call(manifest, 'subPackages');
  if (hasLower && hasUpper) {
    throw new PackageGateError(`${sourceLabel} 同时声明了 subpackages 与 subPackages，配置歧义，拒绝猜测`, 'INVALID_MANIFEST');
  }
  if (!hasLower && !hasUpper) return [];

  const fieldName = hasLower ? 'subpackages' : 'subPackages';
  const rawList = manifest[fieldName];
  if (!Array.isArray(rawList)) {
    throw new PackageGateError(`${sourceLabel}.${fieldName} 必须是数组，收到 ${rawList === null ? 'null' : typeof rawList}`, 'INVALID_MANIFEST');
  }

  const entries = [];
  const roots = [];
  const names = new Set();
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    const itemLabel = `${sourceLabel}.${fieldName}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PackageGateError(`${itemLabel} 必须是对象 { root, name?, independent? }`, 'INVALID_MANIFEST');
    }
    const root = normalizeSubpackageRoot(item.root, `${itemLabel}.root`);
    if (item.independent !== undefined && typeof item.independent !== 'boolean') {
      throw new PackageGateError(`${itemLabel}.independent 必须是布尔值（true/false），收到 ${JSON.stringify(item.independent)}`, 'INVALID_MANIFEST');
    }
    if (item.name !== undefined && (typeof item.name !== 'string' || item.name.trim().length === 0)) {
      throw new PackageGateError(`${itemLabel}.name 必须是字符串且非空白`, 'INVALID_MANIFEST');
    }
    for (const prev of roots) {
      if (prev === root) {
        throw new PackageGateError(`分包 root 重复声明：${root}`, 'DUPLICATE_SUBPACKAGE_ROOT');
      }
      if (prev.startsWith(`${root}/`) || root.startsWith(`${prev}/`)) {
        throw new PackageGateError(`分包 root 目录前缀重叠包含（docs/07 §2.2 第 71 行判为配置非法）：'${prev}' 与 '${root}'`, 'OVERLAPPING_SUBPACKAGE_ROOT');
      }
    }
    const name = item.name !== undefined && item.name !== '' ? item.name : root;
    if (names.has(name)) {
      throw new PackageGateError(`${itemLabel}.name 与其他分包重名：${name}（wx.loadSubpackage / preloadRule 按 name 寻址，必须唯一）`, 'DUPLICATE_SUBPACKAGE_NAME');
    }
    roots.push(root);
    names.add(name);
    entries.push({
      index: i,
      root,
      rootPrefix: `${root}/`,
      name,
      independent: item.independent === true,
    });
  }
  return entries;
}

function parseJsonText(text, label) {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  try {
    const parsed = JSON.parse(normalized);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PackageGateError(`${label} 的 JSON 根节点必须是对象`, 'INVALID_MANIFEST');
    }
    return parsed;
  } catch (err) {
    if (err instanceof PackageGateError) throw err;
    throw new PackageGateError(`${label} JSON 解析失败：${err.message}`, 'INVALID_MANIFEST');
  }
}

export function loadPackageManifest(manifestPath) {
  if (typeof manifestPath !== 'string' || !manifestPath.trim()) {
    throw new PackageGateError('loadPackageManifest 需要非空文件路径字符串', 'INVALID_MANIFEST');
  }
  const absPath = path.resolve(manifestPath);
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch (err) {
    throw new PackageGateError(`无法读取 manifest 文件 ${absPath}：${err.message}`, 'MANIFEST_NOT_FOUND');
  }
  if (!stat.isFile()) {
    throw new PackageGateError(`manifest 路径不是普通文件：${absPath}`, 'INVALID_MANIFEST');
  }
  let text;
  try {
    text = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    throw new PackageGateError(`读取 manifest 失败 ${absPath}：${err.message}`, 'INVALID_MANIFEST');
  }
  const manifest = parseJsonText(text, absPath);
  const subpackages = parseSubpackages(manifest, { sourceLabel: path.basename(absPath) });
  return {
    path: absPath,
    manifest,
    subpackages,
    field: Object.prototype.hasOwnProperty.call(manifest, 'subpackages') ? 'subpackages'
      : (Object.prototype.hasOwnProperty.call(manifest, 'subPackages') ? 'subPackages' : null),
  };
}

export function matchSubpackageForFile(relPath, subpackages) {
  const normalizedFile = toPosixPath(relPath).replace(/^\/+/, '');
  let matched = null;
  for (const sub of subpackages) {
    if (normalizedFile.startsWith(sub.rootPrefix)) {
      if (matched) {
        throw new PackageGateError(`文件 ${relPath} 同时命中多个分包 root：'${matched.root}' 与 '${sub.root}'`, 'OVERLAPPING_SUBPACKAGE_ROOT');
      }
      matched = sub;
    }
  }
  return matched || null;
}

function assignFilesToPackages(files, subpackages) {
  const subBuckets = new Map(subpackages.map((sub) => [sub.root, { sub, files: [] }]));
  const mainFiles = [];
  let mainBytes = 0;
  let totalBytes = 0;

  for (const file of files) {
    const sub = matchSubpackageForFile(file.path, subpackages);
    file.ownerType = sub ? (sub.independent ? 'independent-subpackage' : 'subpackage') : 'main';
    file.subpackageRoot = sub ? sub.root : null;
    file.subpackageName = sub ? sub.name : null;
    file.kind = classifyFileKind(file.path);
    file.ext = classifyFileExtension(file.path);

    totalBytes += file.bytes;
    if (sub) {
      subBuckets.get(sub.root).files.push(file);
    } else {
      mainBytes += file.bytes;
      mainFiles.push(file);
    }
  }

  const byBytesDesc = (a, b) => (b.bytes - a.bytes) || (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0));
  const topN = (list, n = DEFAULT_TOP_FILES_LIMIT) => [...list].sort(byBytesDesc).slice(0, n).map(summarizeTopFile);

  const groupByExt = (targetFiles) => {
    const map = new Map();
    for (const f of targetFiles) {
      let entry = map.get(f.ext);
      if (!entry) {
        entry = { ext: f.ext, bytes: 0, fileCount: 0, kinds: {} };
        map.set(f.ext, entry);
      }
      entry.bytes += f.bytes;
      entry.fileCount += 1;
      entry.kinds[f.kind] = (entry.kinds[f.kind] || 0) + f.bytes;
    }
    return [...map.values()].sort((a, b) => (b.bytes - a.bytes) || (a.ext < b.ext ? -1 : 1));
  };

  const groupByKind = (targetFiles) => {
    const map = new Map();
    for (const f of targetFiles) {
      let entry = map.get(f.kind);
      if (!entry) {
        entry = { kind: f.kind, bytes: 0, fileCount: 0 };
        map.set(f.kind, entry);
      }
      entry.bytes += f.bytes;
      entry.fileCount += 1;
    }
    return [...map.values()].sort((a, b) => (b.bytes - a.bytes) || (a.kind < b.kind ? -1 : 1));
  };

  const summarizeBucket = (bucketFiles) => {
    let bytes = 0;
    for (const f of bucketFiles) bytes += f.bytes;
    return {
      bytes,
      fileCount: bucketFiles.length,
      byExtension: groupByExt(bucketFiles),
      byKind: groupByKind(bucketFiles),
      topFiles: topN(bucketFiles, DEFAULT_TOP_FILES_LIMIT),
    };
  };

  const subSummaries = subpackages.map((sub) => {
    const bucketFiles = subBuckets.get(sub.root).files;
    const bucket = summarizeBucket(bucketFiles);
    return {
      root: sub.root,
      name: sub.name,
      independent: sub.independent,
      bytes: bucket.bytes,
      fileCount: bucket.fileCount,
      byExtension: bucket.byExtension,
      byKind: bucket.byKind,
      topFiles: bucket.topFiles,
    };
  });

  const air1Files = files.filter((f) => f.kind === 'air1').map((f) => ({ path: f.path, bytes: f.bytes, ownerType: f.ownerType, subpackageRoot: f.subpackageRoot, subpackageName: f.subpackageName }));
  const jsFiles = files.filter((f) => f.kind === 'js').map((f) => ({ path: f.path, bytes: f.bytes, ownerType: f.ownerType, subpackageRoot: f.subpackageRoot, subpackageName: f.subpackageName }));

  return {
    main: summarizeBucket(mainFiles),
    subpackages: subSummaries,
    independentSubpackages: subSummaries.filter((s) => s.independent),
    normalSubpackages: subSummaries.filter((s) => !s.independent),
    mainBytes,
    mainFileCount: mainFiles.length,
    totalBytes,
    totalFileCount: files.length,
    allFilesSorted: [...files].sort(byBytesDesc),
    extensionSummary: groupByExt(files),
    kindSummary: groupByKind(files),
    air1Files,
    jsFiles,
    packageFiles: files,
    subpackageConfigs: subpackages.map((s) => ({ root: s.root, rootPrefix: s.rootPrefix, name: s.name, independent: s.independent })),
  };
}

function summarizeTopFile(f) {
  return {
    path: f.path,
    bytes: f.bytes,
    ext: f.ext || classifyFileExtension(f.path),
    kind: f.kind || classifyFileKind(f.path),
    ownerType: f.ownerType || 'main',
    subpackageRoot: f.subpackageRoot ?? null,
    subpackageName: f.subpackageName ?? null,
  };
}

function normalizeFilesInput(files) {
  if (!Array.isArray(files)) {
    throw new PackageGateError('inspectWxPackageFiles 需要 files 数组（元素为 { path, bytes }）', 'INVALID_FILES');
  }
  const seen = new Set();
  const out = [];
  for (const item of files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new PackageGateError('files 元素必须是 { path, bytes } 对象', 'INVALID_FILES');
    }
    let norm;
    try {
      norm = normalizeZipEntryName(item.path);
    } catch (err) {
      throw new PackageGateError(`文件路径非法：${err.message}`, 'INVALID_FILE_PATH');
    }
    if (norm.isDirectory || norm.path === null) {
      throw new PackageGateError(`文件清单中出现目录或空路径条目：${item.path}`, 'INVALID_FILES');
    }
    const bytes = item.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new PackageGateError(`文件 ${norm.path} 的 bytes 必须是非负安全整数，收到 ${bytes}`, 'INVALID_FILES');
    }
    if (seen.has(norm.path)) {
      throw new PackageGateError(`文件清单中存在重复路径：${norm.path}`, 'INVALID_FILES');
    }
    seen.add(norm.path);
    const entry = { path: norm.path, bytes };
    if (typeof item.readText === 'function') entry.readText = item.readText;
    if (typeof item.readBytes === 'function') entry.readBytes = item.readBytes;
    else if (item.bytesContent !== undefined) {
      // M92 final-form: literal file bytes supplied by direct list callers
      // (Uint8Array / ArrayBuffer / Buffer). Kept on the entry so the wasm
      // final-form checks can validate content, not just declared sizes.
      entry.bytesContent = item.bytesContent;
      entry.readBytes = () => entry.bytesContent;
    }
    out.push(entry);
  }
  out.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
  return out;
}

function collectWebArtifactObservations(files, inspectionManifest) {
  const observations = [];
  if (!inspectionManifest) {
    const hasWebEntrypoint = files.some((f) => /(?:^|\/)(?:game|index)\.html$/i.test(f.path));
    if (hasWebEntrypoint) {
      observations.push({
        code: 'WEB_ARTIFACT_NO_WX_MANIFEST',
        level: 'info',
        message: 'Directory contains a Web entrypoint (game.html/index.html) but no game.json/app.json manifest: every file is attributed to the main package by default. This is a Web site trial estimate, not a real WX packaging result; subpackage attribution requires a manifest declaring subpackages[].root.',
      });
    }
  }
  const sourceMaps = files.filter((f) => f.kind === 'source-map');
  if (sourceMaps.length > 0) {
    observations.push({
      code: 'SOURCE_MAPS_COUNTED_IN_PACKAGE_BYTES',
      level: 'warn',
      message: `Package contains ${sourceMaps.length} source map file(s) totalling ${sourceMaps.reduce((s, f) => s + f.bytes, 0)} B. They are counted in package bytes (conservative) but classified as 'source-map', excluded from JS risk totals; consider removing them from the upload artifact.`,
      fileCount: sourceMaps.length,
      bytes: sourceMaps.reduce((s, f) => s + f.bytes, 0),
    });
  }
  return observations;
}

function normalizeManifestInput(manifest) {
  if (manifest === undefined || manifest === null) {
    return { manifest: null, subpackages: [], manifestPath: null };
  }
  if (typeof manifest === 'string') {
    const loaded = loadPackageManifest(manifest);
    return { manifest: loaded.manifest, subpackages: loaded.subpackages, manifestPath: loaded.path };
  }
  if (typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new PackageGateError('manifest 参数必须是 JSON 对象或 game.json 文件路径', 'INVALID_MANIFEST');
  }
  const subpackages = parseSubpackages(manifest, { sourceLabel: 'manifest' });
  return { manifest, subpackages, manifestPath: null };
}

export function inspectWxPackageFiles(files, options = {}) {
  const normalizedFiles = normalizeFilesInput(files);
  const { manifest, subpackages, manifestPath } = normalizeManifestInput(options.manifest);
  const attribution = assignFilesToPackages(normalizedFiles, subpackages);
  const ignoredPaths = Array.isArray(options.ignoredPaths) ? [...options.ignoredPaths] : [];
  return {
    schemaVersion: PACKAGE_GATE_SCHEMA_VERSION,
    source: options.source || { type: 'files', path: null },
    manifestObject: manifest || null,
    manifest: manifest ? {
      path: manifestPath,
      subpackagesField: Object.prototype.hasOwnProperty.call(manifest, 'subpackages') ? 'subpackages'
        : (Object.prototype.hasOwnProperty.call(manifest, 'subPackages') ? 'subPackages' : null),
      subpackageCount: subpackages.length,
    } : null,
    // M117 real-artifact blind spots: Web artifacts carry no WX manifest and may
    // carry source maps. Surface both as observations; never silently attribute.
    webArtifactObservations: collectWebArtifactObservations(attribution.packageFiles, manifest),
    ignoredPaths,
    stats: attribution,
    symlinkEntries: Array.isArray(options.symlinkEntries) ? options.symlinkEntries : [],
  };
}

function walkDirectory(absDir, rootDir, outFiles, symlinkEntries) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err) {
    throw new PackageGateError(`读取目录失败 ${absDir}：${err.message}`, 'IO_ERROR');
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  for (const entry of entries) {
    const full = path.join(absDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new PackageGateError(
        `目录中包含符号链接/junction 条目（与 ZIP 拒绝符号链接口径一致，拒绝跟随或静默跳过）：${full}`,
        'UNSAFE_SYMLINK',
      );
    }
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue;
      walkDirectory(full, rootDir, outFiles, symlinkEntries);
      continue;
    }
    if (!entry.isFile()) {
      throw new PackageGateError(`目录中包含非常规文件（如 FIFO/设备文件），拒绝统计：${full}`, 'UNSUPPORTED_FILE_TYPE');
    }
    let stat;
    try {
      stat = fs.statSync(full);
    } catch (err) {
      throw new PackageGateError(`stat 文件失败 ${full}：${err.message}`, 'IO_ERROR');
    }
    const rel = toPosixPath(path.relative(rootDir, full));
    outFiles.push({ path: rel, bytes: stat.size });
  }
}

function detectManifestInDir(rootDir) {
  for (const candidate of ['game.json', 'app.json']) {
    const full = path.join(rootDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
  }
  return null;
}

export function inspectWxPackageDir(dirPath, options = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new PackageGateError('inspectWxPackageDir 需要非空目录路径', 'DIR_NOT_FOUND');
  }
  const rootDir = path.resolve(dirPath);
  let stat;
  try {
    stat = fs.statSync(rootDir);
  } catch (err) {
    throw new PackageGateError(`目录不存在或不可访问：${rootDir}（${err.message}）`, 'DIR_NOT_FOUND');
  }
  if (!stat.isDirectory()) {
    throw new PackageGateError(`--dir 路径不是目录：${rootDir}`, 'DIR_NOT_FOUND');
  }

  const files = [];
  const symlinkEntries = [];
  walkDirectory(rootDir, rootDir, files, symlinkEntries);
  attachTextReadersForDir(files, rootDir);

  let manifestPath = null;
  let manifestObject = null;
  if (options.manifest !== undefined && options.manifest !== null) {
    if (typeof options.manifest === 'string') {
      manifestPath = path.resolve(options.manifest);
    } else if (typeof options.manifest === 'object' && !Array.isArray(options.manifest)) {
      manifestObject = options.manifest;
    } else {
      throw new PackageGateError('--manifest 参数必须是文件路径字符串或 JSON 对象', 'INVALID_MANIFEST');
    }
  } else {
    manifestPath = detectManifestInDir(rootDir);
  }

  let inspection;
  if (manifestObject) {
    inspection = inspectWxPackageFiles(files, {
      ...options,
      manifest: manifestObject,
      source: { type: 'dir', path: rootDir },
      symlinkEntries,
    });
  } else if (manifestPath) {
    const loaded = loadPackageManifest(manifestPath);
    inspection = inspectWxPackageFiles(files, {
      ...options,
      manifest: loaded.manifest,
      source: { type: 'dir', path: rootDir },
      symlinkEntries,
    });
    inspection.manifest.path = loaded.path;
    inspection.manifest.field = loaded.field;
  } else {
    inspection = inspectWxPackageFiles(files, {
      ...options,
      manifest: null,
      source: { type: 'dir', path: rootDir },
      symlinkEntries,
    });
  }
  return inspection;
}

export function inspectWxPackageZip(zipPath, options = {}) {
  if (typeof zipPath !== 'string' || !zipPath.trim()) {
    throw new PackageGateError('inspectWxPackageZip 需要非空 zip 文件路径', 'INVALID_ZIP');
  }
  const maxUncompressedRead = options.maxUncompressedReadBytes !== undefined
    ? options.maxUncompressedReadBytes
    : DEFAULT_MAX_ZIP_UNCOMPRESSED_READ_BYTES;
  if (!Number.isSafeInteger(maxUncompressedRead) || maxUncompressedRead <= 0) {
    throw new PackageGateError('maxUncompressedReadBytes 必须是正安全整数', 'INVALID_ARGUMENTS');
  }
  const absZip = path.resolve(zipPath);
  let archive;
  try {
    archive = parseZipArchive(absZip);
  } catch (err) {
    if (err instanceof PackageGateError || err instanceof ZipPackageError) throw err;
    throw new PackageGateError(`读取 ZIP 失败：${err.message}`, err.code || 'INVALID_ZIP');
  }
  // 先根据中央目录声明的未压缩字节总和做预算拒绝（不分配对应内存）：
  // 声明总和 > maxUncompressedRead 时不进入解压循环，直接报结构/输入错误（exit 2），
  // 防止 600 MiB 级解压炸弹先被全部解压并 base64/gzip 吃满内存后才报 size FAIL。
  if (archive.uncompressedBytes > maxUncompressedRead) {
    throw new PackageGateError(
      `ZIP 声明解压总字节 ${archive.uncompressedBytes} B 超过静态门解压预算上限 ${maxUncompressedRead} B（ZIP_TOTAL_UNCOMPRESSED_LIMIT），拒绝解压防炸弹`,
      'ZIP_TOTAL_UNCOMPRESSED_LIMIT',
    );
  }

  const findInZip = (relName) => archive.files.find((f) => f.path === relName) || null;
  const findWrappedManifest = () => {
    const candidates = archive.files.filter((f) => {
      const depth = f.path.split('/').length;
      return depth === 2 && (f.path.endsWith('/game.json') || f.path.endsWith('/app.json'));
    });
    if (candidates.length === 0) return null;
    const prefixes = [...new Set(candidates.map((f) => f.path.split('/')[0]))];
    if (prefixes.length > 1) return null;
    const prefix = `${prefixes[0]}/`;
    if (archive.files.some((f) => !f.path.startsWith(prefix))) return null;
    return findInZip(`${prefixes[0]}/game.json`) || findInZip(`${prefixes[0]}/app.json`);
  };

  let manifestEntry = null;
  let manifestObject = null;
  let manifestLabel = null;
  let manifestSourcePath = null;
  let manifestPathFromOption = false;

  if (options.manifest !== undefined && options.manifest !== null) {
    const rawManifest = options.manifest;
    manifestPathFromOption = true;
    if (typeof rawManifest === 'string') {
      const normOpt = toPosixPath(rawManifest).replace(/^\.\//, '');
      manifestEntry = findInZip(normOpt);
      if (!manifestEntry) {
        const absCandidate = path.resolve(rawManifest);
        if (fs.existsSync(absCandidate)) {
          const loaded = loadPackageManifest(absCandidate);
          manifestObject = loaded.manifest;
          manifestSourcePath = loaded.path;
        } else {
          throw new PackageGateError(`找不到 --manifest 指定的配置文件（ZIP 内或磁盘均不存在）：${rawManifest}`, 'MANIFEST_NOT_FOUND');
        }
      } else {
        manifestLabel = `zip:${manifestEntry.path} (--manifest)`;
      }
    } else if (typeof rawManifest === 'object' && !Array.isArray(rawManifest)) {
      manifestObject = rawManifest;
    } else {
      throw new PackageGateError('--manifest 参数必须是文件路径字符串或 JSON 对象', 'INVALID_MANIFEST');
    }
  } else {
    manifestEntry = findInZip('game.json') || findInZip('app.json') || findWrappedManifest() || null;
    if (manifestEntry) {
      manifestLabel = `zip:${manifestEntry.path}${manifestEntry.path !== 'game.json' && manifestEntry.path !== 'app.json' ? ' (auto-detected wrapper root)' : ''}`;
    }
  }

  let wrapperPrefix = '';
  if (manifestEntry) {
    const slashIdx = manifestEntry.path.lastIndexOf('/');
    const baseName = slashIdx >= 0 ? manifestEntry.path.slice(slashIdx + 1) : manifestEntry.path;
    const isStandardManifestName = baseName === 'game.json' || baseName === 'app.json';
    if (!manifestPathFromOption || isStandardManifestName) {
      if (slashIdx > 0) wrapperPrefix = manifestEntry.path.slice(0, slashIdx + 1);
    }
  }

  const toPackageRelative = (fullPath) => (
    wrapperPrefix && fullPath.startsWith(wrapperPrefix) ? fullPath.slice(wrapperPrefix.length) : fullPath
  );
  let rawFiles = readZipFiles(archive);
  if (wrapperPrefix) {
    rawFiles = rawFiles.map((f) => ({ path: toPackageRelative(f.path), bytes: f.bytes }));
  }

  let manifest = manifestObject;
  if (!manifest && manifestEntry) {
    let bytes;
    try {
      bytes = readZipEntryData(archive, manifestEntry);
    } catch (err) {
      throw new PackageGateError(`解压 ZIP 内 manifest ${manifestEntry.path} 失败：${err.message}`, err.code || 'INVALID_ZIP');
    }
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new PackageGateError(`ZIP 内 ${manifestEntry.path} 不是合法 UTF-8 文本`, 'INVALID_MANIFEST');
    }
    manifest = parseJsonText(text, `zip:${manifestEntry.path}`);
  }

  const dataCache = new Map();
  const bytesCache = new Map();
  const readRawBytes = (relPath) => {
    if (!bytesCache.has(relPath)) {
      const entry = findInZip(wrapperPrefix ? `${wrapperPrefix}${relPath}` : relPath) || findInZip(relPath);
      if (!entry) throw new PackageGateError(`ZIP entry 消失：${relPath}`, 'INVALID_ZIP');
      bytesCache.set(relPath, readZipEntryData(archive, entry));
    }
    return bytesCache.get(relPath);
  };
  for (const f of rawFiles) {
    f.readText = () => readRawBytes(f.path).toString('utf8');
    f.readBytes = () => readRawBytes(f.path);
  }

  const inspection = inspectWxPackageFiles(rawFiles, {
    ...options,
    manifest,
    source: { type: 'zip', path: absZip },
    symlinkEntries: archive.symlinkEntries,
  });
  if (manifestLabel) inspection.manifest.path = manifestLabel;
  else if (manifestSourcePath) inspection.manifest.path = manifestSourcePath;
  inspection.zipMeta = { ...zipMetaSummary(archive), wrapperPrefix: wrapperPrefix || null };
  return inspection;
}

function readZipFiles(archive) {
  const files = [];
  for (const entry of archive.files) {
    let data;
    try {
      data = readZipEntryData(archive, entry);
    } catch (err) {
      if (err instanceof ZipPackageError) throw err;
      throw new PackageGateError(`读取 ZIP entry 失败：${err.message}`, err.code || 'INVALID_ZIP');
    }
    files.push({ path: entry.path, bytes: data.length });
  }
  return files;
}

function zipMetaSummary(archive) {
  return {
    archiveBytes: archive.archiveBytes,
    comment: archive.comment || '',
    entryCount: archive.entryCount,
    fileCount: archive.fileCount,
    compressedBytes: archive.compressedBytes,
    uncompressedBytes: archive.uncompressedBytes,
    zip64: archive.zip64,
    symlinkCount: archive.symlinkEntries.length,
  };
}

export function normalizeLimits(overrides) {
  const limits = { ...DEFAULT_LIMITS };
  if (overrides !== undefined && overrides !== null) {
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new PackageGateError('limits 覆盖参数必须是对象', 'INVALID_LIMITS');
    }
    for (const key of Object.keys(overrides)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_LIMITS, key)) {
        throw new PackageGateError(`limits.${key} 是未知阈值键（仅允许 ${Object.keys(DEFAULT_LIMITS).join('/')}）`, 'INVALID_LIMITS');
      }
      const val = overrides[key];
      if (val === undefined) continue;
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
        throw new PackageGateError(`limits.${key} 必须是非负安全整数，收到 ${val}`, 'INVALID_LIMITS');
      }
      if (val > DEFAULT_LIMITS[key]) {
        throw new PackageGateError(
          `limits.${key}=${val} 试图放宽包体硬门上界 ${DEFAULT_LIMITS[key]} B；包体阈值只允许收紧、不允许放宽（docs/07:48-51）`,
          'LIMITS_RELAXATION_FORBIDDEN',
        );
      }
      limits[key] = val;
    }
  }
  return limits;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'yield',
  'await', 'else', 'do', 'instanceof', 'new',
]);

function canStartRegexAfter(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'num' || prevToken.type === 'str') return false;
  if (prevToken.type === 'punct') {
    return prevToken.value !== ')' && prevToken.value !== ']' && prevToken.value !== '}' && prevToken.value !== '++' && prevToken.value !== '--';
  }
  return true;
}

function readQuotedString(source, start) {
  const quote = source[start];
  let i = start + 1;
  let value = '';
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      const next = source[i + 1];
      if (next === undefined) { i += 1; break; }
      if (next === 'n') value += '\n';
      else if (next === 'r') value += '\r';
      else if (next === 't') value += '\t';
      else if (next === 'b') value += '\b';
      else if (next === 'f') value += '\f';
      else if (next === 'v') value += '\v';
      else if (next === '\n') { /* 行续接不产生字符 */ }
      else value += next;
      i += 2;
      continue;
    }
    if (ch === quote) return { value, end: i + 1, closed: true };
    if (ch === '\n' || ch === '\r') return { value, end: i, closed: false };
    value += ch;
    i += 1;
  }
  return { value, end: i, closed: false };
}

function tokenizeJavaScript(source) {
  const text = String(source);
  const tokens = [];
  const n = text.length;
  let i = 0;

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1] || '';
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const r = readQuotedString(text, i);
      tokens.push({ type: 'str', value: r.value });
      i = r.end;
      continue;
    }
    if (ch === '`') {
      i += 1;
      let rawText = '';
      let hasInterp = false;
      const templateTokens = [];
      let closed = false;
      while (i < n) {
        const c = text[i];
        if (c === '\\') {
          rawText += text[i + 1] || '';
          i += 2;
          continue;
        }
        if (c === '`') { i += 1; closed = true; break; }
        if (c === '$' && text[i + 1] === '{') {
          hasInterp = true;
          if (rawText) { templateTokens.push({ type: 'punct', value: '`' }); rawText = ''; }
          let depth = 1;
          const exprStart = i + 2;
          let j = exprStart;
          while (j < n && depth > 0) {
            const cj = text[j];
            const cjNext = text[j + 1] || '';
            if (cj === '"' || cj === "'") { j = readQuotedString(text, j).end; continue; }
            if (cj === '`') {
              let k = j + 1;
              while (k < n) {
                if (text[k] === '\\') { k += 2; continue; }
                if (text[k] === '`') { k += 1; break; }
                if (text[k] === '$' && text[k + 1] === '{') {
                  let d2 = 1;
                  k += 2;
                  while (k < n && d2 > 0) {
                    if (text[k] === '{') d2 += 1;
                    else if (text[k] === '}') d2 -= 1;
                    k += 1;
                  }
                  continue;
                }
                k += 1;
              }
              j = k;
              continue;
            }
            if (cj === '/' && cjNext === '/') { while (j < n && text[j] !== '\n') j += 1; continue; }
            if (cj === '/' && cjNext === '*') {
              j += 2;
              while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j += 1;
              j = Math.min(n, j + 2);
              continue;
            }
            if (cj === '{') depth += 1;
            else if (cj === '}') depth -= 1;
            j += 1;
          }
          const innerEnd = depth === 0 ? j - 1 : j;
          templateTokens.push(...tokenizeJavaScript(text.slice(exprStart, innerEnd)));
          templateTokens.push({ type: 'punct', value: '`' });
          i = j;
          continue;
        }
        rawText += c;
        i += 1;
      }
      if (!hasInterp && closed) {
        tokens.push({ type: 'str', value: rawText });
      } else {
        tokens.push({ type: 'punct', value: '`' }, ...templateTokens, { type: 'punct', value: '`' });
      }
      continue;
    }
    if (ch === '/' && canStartRegexAfter(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inClass = false;
      let closedRegex = false;
      while (j < n) {
        const cj = text[j];
        if (cj === '\n' || cj === '\r') break;
        if (cj === '\\') { j += 2; continue; }
        if (cj === '[') inClass = true;
        else if (cj === ']') inClass = false;
        else if (cj === '/' && !inClass) { closedRegex = true; j += 1; break; }
        j += 1;
      }
      if (closedRegex) {
        while (j < n && /[A-Za-z]/.test(text[j])) j += 1;
        tokens.push({ type: 'punct', value: '/regex/' });
        i = j;
        continue;
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(text[j])) j += 1;
      tokens.push({ type: 'ident', value: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9A-Fa-fxXoObBn._]/.test(text[j])) j += 1;
      tokens.push({ type: 'num', value: text.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }
  return tokens;
}

function pushUnique(list, value) {
  if (typeof value === 'string' && value.length > 0 && !list.includes(value)) list.push(value);
}

export function extractStaticModuleSpecifiers(sourceText) {
  const tokens = tokenizeJavaScript(sourceText);
  const specifiers = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident') continue;
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?')) continue;

    if (t.value === 'require') {
      if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.type === 'str' && tokens[i + 3]?.value === ')') {
        pushUnique(specifiers, tokens[i + 2].value);
      }
      continue;
    }
    if (t.value === 'import') {
      if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.type === 'str') {
        pushUnique(specifiers, tokens[i + 2].value);
        continue;
      }
      if (tokens[i + 1]?.type === 'str') {
        pushUnique(specifiers, tokens[i + 1].value);
        continue;
      }
    }
    if (t.value === 'import' || t.value === 'export') {
      const limit = Math.min(tokens.length, i + 80);
      for (let j = i + 1; j < limit; j += 1) {
        const u = tokens[j];
        if (u.type === 'punct' && (u.value === ';' || u.value === '=' || u.value === '(' || u.value === ')')) break;
        if (u.type === 'str' || u.type === 'num') break;
        if (u.type === 'ident') {
          if (u.value === 'from' && tokens[j + 1]?.type === 'str') {
            pushUnique(specifiers, tokens[j + 1].value);
            break;
          }
          if (u.value === 'const' || u.value === 'let' || u.value === 'var' || u.value === 'function'
            || u.value === 'class' || u.value === 'async' || u.value === 'default') break;
        }
      }
    }
  }
  return specifiers;
}

function extractWxResourceSpecifiers(sourceText) {
  const tokens = tokenizeJavaScript(sourceText);
  const resources = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || (t.value !== 'createImage' && t.value !== 'loadFont')) continue;
    if (tokens[i + 1]?.value !== '(' || tokens[i + 2]?.type !== 'str') continue;
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.type === 'punct' && prev.value === '.') {
      const holder = i >= 2 ? tokens[i - 2] : null;
      if (!holder || holder.type !== 'ident' || holder.value !== 'wx') continue;
    }
    pushUnique(resources, tokens[i + 2].value);
  }
  return resources;
}

function resolveRelativeRef(fromRelFile, specifier) {
  const cleanSpec = specifier.split('?')[0].split('#')[0];
  const fromDir = path.posix.dirname(toPosixPath(fromRelFile));
  const joined = path.posix.normalize(path.posix.join(fromDir, toPosixPath(cleanSpec))).replace(/^\.\//, '');
  return joined.replace(/^\.\//, '');
}

function fileExistsInPackage(fileSet, relPath) {
  if (fileSet.has(relPath)) return relPath;
  for (const ext of ['.js', '.mjs', '.json']) {
    if (fileSet.has(`${relPath}${ext}`)) return `${relPath}${ext}`;
  }
  for (const ext of ['.js', '.mjs', '.json']) {
    if (fileSet.has(`${relPath}/index${ext}`)) return `${relPath}/index${ext}`;
  }
  return null;
}

export function evaluateIndependentReferences(packageFiles, subpackages, options = {}) {
  const independentSubs = (subpackages || []).filter((s) => s.independent);
  const maxBytesToScan = options.maxJsScanBytes || (4 * MiB);
  if (independentSubs.length === 0) {
    return { performed: true, checkedSubpackages: 0, checkedJsFiles: 0, skippedLargeJsFiles: 0, violations: [], note: '无 independent 分包' };
  }

  const readable = packageFiles.filter((f) => typeof f.readText === 'function');
  if (readable.length === 0) {
    return {
      performed: false,
      checkedSubpackages: 0,
      checkedJsFiles: 0,
      skippedLargeJsFiles: 0,
      violations: [],
      note: '调用方未提供文件文本读取器（纯文件清单输入），未执行独立分包外部引用静态扫描；目录/ZIP 模式默认开启',
    };
  }

  const allPaths = new Set(packageFiles.map((f) => f.path));
  const violations = [];
  let checkedJsFiles = 0;
  let skippedLargeJsFiles = 0;

  for (const sub of independentSubs) {
    const subJs = packageFiles.filter((f) => f.path.startsWith(sub.rootPrefix) && classifyFileKind(f.path) === 'js');
    for (const file of subJs) {
      if (typeof file.readText !== 'function') {
        violations.push({
          code: 'INDEPENDENT_SUBPACKAGE_JS_READ_FAILED',
          subpackageRoot: sub.root,
          file: file.path,
          specifier: null,
          resolvedTarget: null,
          targetOwner: null,
          message: `独立分包 '${sub.root}' 内 JS 文件 ${file.path} 未提供文本读取器，无法核验外部引用，拒绝盲放过`,
        });
        continue;
      }
      if (file.bytes > maxBytesToScan) {
        skippedLargeJsFiles += 1;
        violations.push({
          code: 'INDEPENDENT_SUBPACKAGE_JS_TOO_LARGE_TO_SCAN',
          subpackageRoot: sub.root,
          file: file.path,
          specifier: null,
          resolvedTarget: null,
          targetOwner: null,
          message: `独立分包 '${sub.root}' 内 JS 文件 ${file.path} (${file.bytes} B) 超过静态引用扫描上限 ${maxBytesToScan} B，拒绝盲放过（保守判 fail）`,
        });
        continue;
      }
      let text;
      try {
        text = file.readText();
      } catch (err) {
        violations.push({
          code: 'INDEPENDENT_SUBPACKAGE_JS_READ_FAILED',
          subpackageRoot: sub.root,
          file: file.path,
          specifier: null,
          resolvedTarget: null,
          targetOwner: null,
          message: `独立分包 '${sub.root}' 内 JS 文件 ${file.path} 读取失败：${err.message}`,
        });
        continue;
      }
      checkedJsFiles += 1;
      const specifiers = extractStaticModuleSpecifiers(text);
      const resourceSpecifiers = extractWxResourceSpecifiers(text);
      const seenSpecs = new Set();
      for (const spec of [...specifiers, ...resourceSpecifiers]) {
        if (seenSpecs.has(spec)) continue;
        seenSpecs.add(spec);
        if (/^(?:node:|wx:)/.test(spec)) continue;
        if (/^https?:\/\//.test(spec)) {
          violations.push({
            code: resourceSpecifiers.includes(spec) && !specifiers.includes(spec)
              ? 'INDEPENDENT_SUBPACKAGE_REMOTE_RESOURCE_REF'
              : 'INDEPENDENT_SUBPACKAGE_REMOTE_SCRIPT_REF',
            subpackageRoot: sub.root,
            file: file.path,
            specifier: spec,
            resolvedTarget: spec,
            targetOwner: 'remote',
            message: resourceSpecifiers.includes(spec) && !specifiers.includes(spec)
              ? `独立分包 '${sub.root}' 的 ${file.path} 引用远程资源 ${spec}（远程图片/字体须经合法域名下载到本地路径并 L3/L4 验证，不能视为包内自包含）`
              : `独立分包 '${sub.root}' 的 ${file.path} 引用了远程脚本 ${spec}（小游戏 JSVM 禁止远程代码执行）`,
          });
          continue;
        }
        if (spec.startsWith('/') || spec.startsWith('\\')) {
          violations.push({
            code: 'INDEPENDENT_SUBPACKAGE_ABSOLUTE_REF',
            subpackageRoot: sub.root,
            file: file.path,
            specifier: spec,
            resolvedTarget: spec,
            targetOwner: 'main',
            message: `独立分包 '${sub.root}' 的 ${file.path} 使用绝对代码包路径引用 '${spec}'（指向主包命名空间，违反独立分包自包含约束）`,
          });
          continue;
        }
        if (!spec.startsWith('.')) continue;
        const resolvedBase = resolveRelativeRef(file.path, spec);
        const resolved = fileExistsInPackage(allPaths, resolvedBase) || resolvedBase;
        if (!resolved.startsWith(sub.rootPrefix)) {
          const ownerFile = packageFiles.find((f) => f.path === resolved);
          const targetOwner = ownerFile ? ownerFile.ownerType : 'main';
          violations.push({
            code: 'INDEPENDENT_SUBPACKAGE_EXTERNAL_REF',
            subpackageRoot: sub.root,
            file: file.path,
            specifier: spec,
            resolvedTarget: resolved,
            targetOwner,
            message: `独立分包 '${sub.root}' (${sub.name}) 内的 ${file.path} 静态引用 '${spec}'（解析为 '${resolved}'，归属 ${ownerFile ? ownerFile.ownerType : '主包'}），违反 docs/07:27,51「独立分包不能依赖主包和其他分包中的 js 文件与资源文件」（若确需下载主包请用官方 wx.loadSubpackage({ name: '__GAME__' }) 流程并在真机验证）`,
          });
        }
      }
    }
  }

  return {
    performed: true,
    checkedSubpackages: independentSubs.length,
    checkedJsFiles,
    skippedLargeJsFiles,
    violations,
    note: '静态扫描 independent 分包内 JS 的 require/import 及 wx.createImage/wx.loadFont 相对路径引用是否越出本分包 root（docs/07:27,51）',
  };
}

function attachTextReadersForDir(files, rootDir) {
  for (const f of files) {
    const full = path.join(rootDir, f.path);
    f.readText = () => fs.readFileSync(full, 'utf8');
    f.readBytes = () => fs.readFileSync(full);
  }
}

// M117: gzip trial estimate (informational only — official WX limits judge
// uncompressed bytes; gzip is reported so reviewers can see compressed vs
// uncompressed divergence on real artifacts). Never used for pass/fail.
export function estimateGzipBytesForFiles(files, options = {}) {
  const level = options.level !== undefined ? options.level : 9;
  const maxInputBytes = options.maxTotalInputBytes !== undefined ? options.maxTotalInputBytes : DEFAULT_MAX_ZIP_UNCOMPRESSED_READ_BYTES;
  const byExtension = new Map();
  let total = 0;
  let estimated = 0;
  let declaredTotal = 0;
  for (const f of files) {
    declaredTotal += typeof f.bytes === 'number' ? f.bytes : 0;
    if (declaredTotal > maxInputBytes) {
      return {
        performed: false,
        estimatedFileCount: 0,
        method: `gzip level ${level}, per-file, mtime=0 (skipped: exceeds input budget)`,
        totalGzipBytes: null,
        byExtension: [],
        note: `Not performed: package uncompressed bytes (${declaredTotal} B) exceed gzip trial estimate input limit (${maxInputBytes} B). Official uncompressed size gates still apply.`,
      };
    }
  }
  for (const f of files) {
    let buf;
    if (typeof f.readBytes === 'function') buf = f.readBytes();
    else if (options.dirRoot) buf = fs.readFileSync(path.join(options.dirRoot, f.path));
    else if (typeof f.bytes === 'number' && f.bytes === 0) buf = Buffer.alloc(0);
    else continue;
    const gz = gzipSync(buf, { level, mtime: 0 }).length;
    total += gz;
    estimated += 1;
    const ext = f.ext || classifyFileExtension(f.path);
    const entry = byExtension.get(ext) || { ext, gzipBytes: 0, fileCount: 0 };
    entry.gzipBytes += gz;
    entry.fileCount += 1;
    byExtension.set(ext, entry);
  }
  const performed = estimated === files.length && files.length > 0;
  return {
    performed,
    estimatedFileCount: estimated,
    method: `gzip level ${level}, per-file, mtime=0 (deterministic trial estimate)`,
    totalGzipBytes: performed ? total : null,
    byExtension: performed ? [...byExtension.values()].sort((a, b) => (b.gzipBytes - a.gzipBytes) || (a.ext < b.ext ? -1 : 1)) : [],
    note: performed
      ? 'Informational only. Official WX package limits are judged on uncompressed byte sums; this estimate only exposes compressed-vs-uncompressed divergence.'
      : 'Not performed: caller supplied a pure {path,bytes} list without readable bytes (directory/ZIP modes perform the estimate).',
  };
}

export function evaluateWxPackageSizes(input, options = {}) {
  const inspection = input && input.stats && Array.isArray(input.stats.subpackages)
    ? input
    : (Array.isArray(input) ? inspectWxPackageFiles(input, options) : input);

  let stats;
  if (inspection && inspection.stats && Array.isArray(inspection.stats.subpackages)) {
    stats = inspection.stats;
  } else if (inspection && typeof inspection === 'object' && typeof inspection.mainBytes === 'number' && Array.isArray(inspection.subpackages)) {
    stats = inspection;
  } else {
    throw new PackageGateError('evaluateWxPackageSizes 需要 inspectWxPackage* 的返回结果（含 stats）', 'INVALID_INPUT');
  }

  // M92: bundle-limits metadata declared by the package itself (game.json
  // `bundleLimits`) may only tighten the platform defaults. Invalid or
  // relaxing metadata is a fail-closed structural error (PackageGateError),
  // never a silent fallback to the defaults.
  const rawManifestForLimits = inspection && inspection.manifestObject && typeof inspection.manifestObject === 'object'
    ? inspection.manifestObject
    : null;
  const bundleLimitsMetadata = normalizeBundleLimitsMetadata(rawManifestForLimits);
  // Effective limits are the per-key minimum of package-declared metadata
  // and caller overrides (both already validated tighten-only against the
  // defaults): neither source may loosen the other.
  const limitsFromMetadata = normalizeLimits(bundleLimitsMetadata);
  const limitsFromOptions = normalizeLimits(options.limits);
  const limits = Object.freeze(Object.fromEntries(
    Object.keys(DEFAULT_LIMITS).map((key) => [key, Math.min(limitsFromMetadata[key], limitsFromOptions[key])]),
  ));
  const warningThresholds = {
    ...DEFAULT_WARNING_THRESHOLDS,
    ...(options.warningThresholds || {}),
  };

  const failures = [];
  const warnings = [];

  const mainPass = stats.mainBytes <= limits.mainBytes;
  if (!mainPass) {
    failures.push({
      kind: 'main',
      code: 'MAIN_PACKAGE_OVER_LIMIT',
      root: null,
      name: 'main',
      message: `主包超出平台上限：实际 ${stats.mainBytes} B，上限 ${limits.mainBytes} B，超出 ${stats.mainBytes - limits.mainBytes} B`,
      bytes: stats.mainBytes,
      limitBytes: limits.mainBytes,
      overBy: stats.mainBytes - limits.mainBytes,
      severity: 'fail',
      ruleSource: 'official-platform-limit (docs/07:48, docs/06:349)',
    });
  } else if (stats.mainBytes > warningThresholds.mainHeadroomWarningBytes) {
    warnings.push({
      code: 'MAIN_PACKAGE_HEADROOM_WARNING',
      message: `主包 ${stats.mainBytes} B 已超过 audit 自检警戒线 ${warningThresholds.mainHeadroomWarningBytes} B (3.8 MiB)，距 4 MiB 平台硬限余量不足 5%（仅提示，不 fail）`,
      bytes: stats.mainBytes,
      warningThresholdBytes: warningThresholds.mainHeadroomWarningBytes,
      limitBytes: limits.mainBytes,
    });
  }

  const totalPass = stats.totalBytes <= limits.totalBytes;
  if (!totalPass) {
    failures.push({
      kind: 'total',
      code: 'TOTAL_PACKAGE_OVER_LIMIT',
      root: null,
      name: 'total',
      message: `主包+分包总大小超出平台上限：实际 ${stats.totalBytes} B，上限 ${limits.totalBytes} B，超出 ${stats.totalBytes - limits.totalBytes} B`,
      bytes: stats.totalBytes,
      limitBytes: limits.totalBytes,
      overBy: stats.totalBytes - limits.totalBytes,
      severity: 'fail',
      ruleSource: 'official-platform-limit (docs/07:49, docs/06:349)',
    });
  }

  const allSubResults = stats.subpackages.map((sub) => {
    // ADR-029: official WeChat rules impose no per-package cap on normal
    // subpackages (only the official 30 MiB total cap binds them). Keep the
    // official 4 MiB hard limit for independent subpackages only.
    const limit = sub.independent ? limits.independentSubpackageBytes : null;
    const pass = limit === null ? true : sub.bytes <= limit;
    const overBy = limit === null ? 0 : Math.max(0, sub.bytes - limit);
    const result = {
      root: sub.root,
      name: sub.name,
      independent: Boolean(sub.independent),
      bytes: sub.bytes,
      fileCount: sub.fileCount,
      limitBytes: limit,
      pass,
      overBy,
      ruleKind: sub.independent ? 'independent-subpackage-official-limit' : 'normal-subpackage-uncapped',
    };
    if (!pass) {
      failures.push({
        kind: 'independent-subpackage',
        code: 'INDEPENDENT_SUBPACKAGE_OVER_LIMIT',
        root: sub.root,
        name: sub.name,
        message: `独立分包 '${sub.name}' (${sub.root}) 超出 4 MiB 平台硬限：实际 ${sub.bytes} B，超出 ${overBy} B`,
        bytes: sub.bytes,
        limitBytes: limit,
        overBy,
        severity: 'fail',
        ruleSource: 'official-platform-limit (docs/07:51, ADR-029)',
      });
    }
    return result;
  });

  const declaredSubSummaries = inspection && inspection.stats && Array.isArray(inspection.stats.subpackages)
    ? inspection.stats.subpackages
    : stats.subpackages;
  for (const sub of declaredSubSummaries) {
    if (sub.fileCount === 0) {
      warnings.push({
        code: 'SUBPACKAGE_ROOT_NO_MATCHING_FILES',
        message: `分包 '${sub.name}' 声明的 root='${sub.root}' 在产物中未匹配到任何文件（0 B / 0 文件）——请核对 root 拼写、大小写或构建输出目录；其目录未匹配的文件会被计入主包`,
        root: sub.root,
        name: sub.name,
        limitBytes: sub.limitBytes,
      });
    }
  }

  const hasIndependentSubs = (stats.subpackages || []).some((s) => s.independent);
  const independentRefs = (Array.isArray(stats.packageFiles) && Array.isArray(stats.subpackageConfigs))
    ? evaluateIndependentReferences(stats.packageFiles, stats.subpackageConfigs)
    : { performed: false, checkedSubpackages: 0, checkedJsFiles: 0, skippedLargeJsFiles: 0, violations: [], note: '无文件清单，未扫描' };
  if (hasIndependentSubs && !independentRefs.performed) {
    failures.push({
      kind: 'independent-subpackage-reference',
      code: 'INDEPENDENT_SUBPACKAGE_SCAN_NOT_PERFORMED',
      root: null,
      name: 'independent-subpackages',
      message: '声明了独立分包（independent: true）但自包含引用扫描未能执行（缺少可读文件文本，如纯 {path,bytes} 清单输入）；独立分包不得依赖主包/其他分包的 JS 与资源（docs/07:27,51），拒绝盲判 PASS',
      severity: 'fail',
      ruleSource: 'official-independent-subpackage-self-containment (docs/07:27, docs/07:51)',
    });
  }
  for (const v of independentRefs.violations) {
    failures.push({
      kind: 'independent-subpackage-reference',
      code: v.code,
      root: v.subpackageRoot,
      name: v.subpackageRoot,
      message: v.message,
      file: v.file,
      specifier: v.specifier,
      resolvedTarget: v.resolvedTarget,
      severity: 'fail',
      ruleSource: 'official-independent-subpackage-self-containment (docs/07:27, docs/07:51)',
    });
  }

  // M1460: audit wasm placement + FontAsset placement checks. Fail-closed
  // when enabled (requireAuditWasm or package/manifest carries audit wasm);
  // packages without audit wasm keep the historical verdict untouched.
  const manifestWasmEntries = [];
  {
    const rawManifest = inspection && inspection.manifestObject && typeof inspection.manifestObject === 'object'
      ? inspection.manifestObject
      : null;
    const tagGameJson = (list) => list.map((e) => (e && typeof e === 'object' ? { ...e, fromGameJsonManifest: true } : e));
    if (rawManifest && Array.isArray(rawManifest.wasmFiles)) manifestWasmEntries.push(...tagGameJson(rawManifest.wasmFiles));
    if (rawManifest && Array.isArray(rawManifest.auditWasmFiles)) manifestWasmEntries.push(...tagGameJson(rawManifest.auditWasmFiles));
  }
  if (options && Array.isArray(options.wasmManifestEntries)) manifestWasmEntries.push(...options.wasmManifestEntries);
  if (options && Array.isArray(options.auditWasmManifest)) manifestWasmEntries.push(...options.auditWasmManifest);
  // Explicit API entries enable the check only when flagged auditWasm:true
  // (build-wx sets it on staged entries). Bare {packagePath, bytes} entries
  // passed by legacy callers keep sizing-only verdicts.
  const auditWasmEnabled = shouldCheckAuditWasmPlacement({
    manifestEntries: manifestWasmEntries,
    requireAuditWasm: options ? options.requireAuditWasm : undefined,
  });
  const auditWasmMinBytes = resolveAuditWasmMinBytes(options ? options.auditWasmMinBytes : undefined);
  // M325: the retired audit-wasm mode switch (legacy-two-wasm/core) is gone.
  // The canonical wasm rule is the only placement contract; passing the
  // option at all -- even with the former 'core' value -- fails closed so no
  // caller can believe a mode switch still selects placement behavior.
  if (options && options.auditWasmMode !== undefined && options.auditWasmMode !== null) {
    throw new PackageGateError(
      `auditWasmMode 选项已删除（M325 canonical wasm rule：只允许 ${CANONICAL_AUDIT_WASM_PACKAGE_PATHS.join(' / ')}，任何其他 wasm 拒绝），收到 ${JSON.stringify(options.auditWasmMode)}（拒绝忽略已删除的模式开关）`,
      'INVALID_ARGUMENTS',
    );
  }
  const auditWasmMode = AUDIT_WASM_PLACEMENT_MODE;
  const auditPlacement = collectAuditWasmPlacement(stats.packageFiles || [], stats.subpackageConfigs || []);
  const auditWasmChecks = [];
  // M325 canonical wasm rule: the ONLY wasm artifacts a wx package may carry
  // are the canonical unified core paths (audit-wasm/audit_core.wasm and
  // audit-wasm/audit_core.wasm.br). Every other .wasm / .wasm.br path fails
  // closed unconditionally (even when audit placement is not enabled), with
  // no per-legacy-name lists and no basename allowances.
  for (const wasm of auditPlacement.nonCanonicalWasmFiles || []) {
    const message = `wasm artifact '${wasm.path}' (${wasm.bytes} B, owner=${wasm.ownerType}) is not at a canonical audit core path ('${CANONICAL_AUDIT_WASM_PACKAGE_PATHS.join("' / '")}'); only the canonical unified core wasm paths are allowed in a wx package and any other wasm is rejected (M325)`;
    auditWasmChecks.push({
      logicalName: 'non-canonical-wasm',
      packagePath: wasm.path,
      present: true,
      bytes: wasm.bytes,
      expectedBytes: null,
      ownerType: wasm.ownerType,
      pass: false,
      code: 'NON_CANONICAL_WASM_PRESENT',
      message,
    });
    failures.push({
      kind: 'audit-wasm-placement',
      code: 'NON_CANONICAL_WASM_PRESENT',
      root: wasm.ownerType === 'main' ? null : (wasm.subpackageRoot ?? null),
      name: 'main',
      message,
      file: wasm.path,
      bytes: wasm.bytes,
      severity: 'fail',
      ruleSource: 'M325 canonical wasm placement rule (only audit-wasm/audit_core.wasm[.br] allowed; any other wasm rejected)',
    });
  }
  if (auditWasmEnabled) {
    const plainSlots = [
      { logicalName: 'core', packagePath: AUDIT_CORE_WASM_PACKAGE_PATHS.core },
    ];
    const brSlots = [
      { logicalName: 'core-br', packagePath: AUDIT_CORE_WASM_BR_PACKAGE_PATHS['core-br'], profileName: 'core', plainLogicalName: 'core' },
    ];
    const wasmFinalFormOverrides = options && options.wasmFinalForm && typeof options.wasmFinalForm === 'object'
      ? options.wasmFinalForm
      : null;
    const overrideFor = (logicalName, profileName) => {
      if (!wasmFinalFormOverrides) return undefined;
      if (Object.prototype.hasOwnProperty.call(wasmFinalFormOverrides, logicalName)) return wasmFinalFormOverrides[logicalName];
      if (profileName !== logicalName && Object.prototype.hasOwnProperty.call(wasmFinalFormOverrides, profileName)) {
        return wasmFinalFormOverrides[profileName];
      }
      return undefined;
    };
    const byLogical = new Map(auditPlacement.auditFiles.map((f) => [f.logicalName, f]));
    const expectedByManifest = new Map();
    for (const e of manifestWasmEntries) {
      if (!e || typeof e !== 'object') continue;
      const clean = manifestEntryPackagePath(e);
      if (!clean) continue;
      for (const slot of plainSlots) {
        if (slot.packagePath === clean) expectedByManifest.set(slot.logicalName, e);
      }
    }
    for (const slot of plainSlots) {
      const { logicalName, packagePath } = slot;
      const found = byLogical.get(logicalName) || null;
      const manifestEntry = expectedByManifest.get(logicalName) || null;
      const expectedBytes = manifestEntry && typeof manifestEntry.bytes === 'number' && Number.isSafeInteger(manifestEntry.bytes)
        ? manifestEntry.bytes
        : null;
      let pass = true;
      let code = null;
      let message = null;
      if (!found) {
        pass = false;
        code = 'AUDIT_WASM_MISSING';
        message = `audit wasm '${logicalName}' missing at canonical package path '${packagePath}' (M186/M223 single-core final form: the runtime loads only the unified core; see wx-entry WX_ENTRY_AUDIT_CORE_WASM_PATHS.core / engine-entry BOOT_PREWARM_WASM_PATHS.core)`;
      } else if (found.ownerType === 'main') {
        pass = false;
        code = 'AUDIT_WASM_WRONG_PACKAGE';
        message = `audit wasm '${logicalName}' must live in the '${AUDIT_WASM_SUBPACKAGE_ROOT}' subpackage at '${packagePath}', not in the main package (Phase E keeps the main package tiny)`;
      } else if (found.ownerType === 'subpackage' && found.subpackageRoot !== AUDIT_WASM_SUBPACKAGE_ROOT) {
        pass = false;
        code = 'AUDIT_WASM_WRONG_PACKAGE';
        message = `audit wasm '${logicalName}' at '${packagePath}' is attributed to subpackage '${found.subpackageRoot}' instead of '${AUDIT_WASM_SUBPACKAGE_ROOT}'`;
      } else if (!(found.bytes > auditWasmMinBytes[logicalName])) {
        pass = false;
        code = 'AUDIT_WASM_TOO_SMALL';
        message = `audit wasm '${logicalName}' at '${packagePath}' is only ${found.bytes} B (must exceed ${auditWasmMinBytes[logicalName]} B; tiny stubs do not satisfy placement)`;
      } else if (expectedBytes !== null && found.bytes !== expectedBytes) {
        pass = false;
        code = 'AUDIT_WASM_SIZE_MISMATCH';
        message = `audit wasm '${logicalName}' at '${packagePath}' is ${found.bytes} B but the manifest declares ${expectedBytes} B`;
      }
      // M92 final-form content validation: when readable bytes are
      // available (dir/ZIP inspections and list inputs carrying
      // bytesContent/readBytes), the artifact must be a real import-free
      // wasm with exactly the pinned export surface. Pure {path, bytes}
      // manifests without readers keep the historical sizing-only verdict
      // (finalForm.performed=false) instead of guessing.
      let finalForm = null;
      if (pass && found) {
        const expectation = resolveWasmFinalFormExpectation(
          logicalName,
          overrideFor(logicalName, logicalName),
        );
        const fileRow = (stats.packageFiles || []).find((f) => f.path === packagePath) || null;
        const rawBytes = readWasmFileBytes(fileRow);
        if (rawBytes !== null) {
          const verdict = validateWasmModuleFinalForm(rawBytes, expectation);
          finalForm = {
            performed: true,
            artifactKind: 'wasm',
            exportCount: verdict.exportCount ?? null,
            importCount: verdict.importCount ?? null,
            missingExports: verdict.missingExports || [],
            unexpectedExports: verdict.unexpectedExports || [],
            declaredBytes: found.bytes,
            readableBytes: rawBytes.length,
          };
          if (!verdict.pass) {
            pass = false;
            code = verdict.code;
            message = `audit wasm '${logicalName}' at '${packagePath}' failed final-form validation (M92): ${verdict.message}`;
          } else if (found.bytes !== rawBytes.length) {
            // M92-R2 integrity cross-check: placement/size accounting trusts
            // the declared `bytes` field; when readable content exists the
            // two must agree, otherwise a hand-built list input could
            // declare 60,000 B over a real ~790 KB module (or vice versa)
            // and pass the floor/manifest checks on the declared number
            // while different bytes ship. Dir/ZIP inspections derive both
            // from the same bytes, so this only bites hand-built lists.
            pass = false;
            code = 'AUDIT_WASM_DECLARED_SIZE_MISMATCH';
            message = `audit wasm '${logicalName}' at '${packagePath}' declares ${found.bytes} B but its readable content is ${rawBytes.length} B (M92-R2 declared-vs-readable cross-check; refusing to size-check one number while validating different bytes)`;
          }
        } else {
          finalForm = {
            performed: false,
            artifactKind: 'wasm',
            reason: 'no readable wasm bytes (pure {path, bytes} manifest); content final-form not verified, sizing-only verdict kept',
          };
        }
      }
      auditWasmChecks.push({
        logicalName,
        packagePath,
        present: Boolean(found),
        bytes: found ? found.bytes : 0,
        expectedBytes,
        ownerType: found ? found.ownerType : null,
        pass,
        code,
        message,
        finalForm,
      });
      if (!pass) {
        failures.push({
          kind: 'audit-wasm-placement',
          code,
          root: null,
          name: logicalName,
          message,
          file: packagePath,
          bytes: found ? found.bytes : 0,
          expectedBytes,
          severity: 'fail',
          ruleSource: 'M1460/M1491/M196 audit wasm subpackage placement (wx-entry WX_ENTRY_AUDIT_WASM_PATHS / WX_ENTRY_AUDIT_CORE_WASM_PATHS; docs/07 section 7.6)',
        });
      }
    }
    // M92/M196: .wasm.br final-form artifacts. A .br companion is valid only
    // as the brotli-compressed twin of the canonical wasm in the resolved
    // mode (core-br -> core profile): same subpackage placement,
    // brotli-decompressible within
    // budget, decompressed size above the same floor, and the inner module
    // must satisfy the pinned export surface. When the plain .wasm twin is
    // also present both must agree (the .br must decompress to the shipped
    // .wasm bytes); a .br without its plain twin is validated on its own.
    // Unreadable .br entries without readers fail closed as NOT_VERIFIED
    // instead of passing on declared size alone.
    const brByLogical = new Map((auditPlacement.wasmBrFiles || []).map((f) => [f.logicalName, f]));
    const plainBytesByLogical = new Map();
    for (const slot of plainSlots) {
      const fileRow = (stats.packageFiles || []).find((f) => f.path === slot.packagePath) || null;
      const raw = readWasmFileBytes(fileRow);
      if (raw !== null) plainBytesByLogical.set(slot.logicalName, raw);
    }
    for (const slot of brSlots) {
      const { logicalName, packagePath, profileName, plainLogicalName } = slot;
      const found = brByLogical.get(logicalName) || null;
      if (!found) continue;
      let pass = true;
      let code = null;
      let message = null;
      let finalForm = null;
      if (found.ownerType === 'main') {
        pass = false;
        code = 'AUDIT_WASM_BR_WRONG_PACKAGE';
        message = `audit wasm.br '${logicalName}' must live in the '${AUDIT_WASM_SUBPACKAGE_ROOT}' subpackage at '${packagePath}', not in the main package`;
      } else if (found.ownerType === 'subpackage' && found.subpackageRoot !== AUDIT_WASM_SUBPACKAGE_ROOT) {
        pass = false;
        code = 'AUDIT_WASM_BR_WRONG_PACKAGE';
        message = `audit wasm.br '${logicalName}' at '${packagePath}' is attributed to subpackage '${found.subpackageRoot}' instead of '${AUDIT_WASM_SUBPACKAGE_ROOT}'`;
      } else {
        const expectation = resolveWasmFinalFormExpectation(
          logicalName,
          overrideFor(logicalName, profileName),
        );
        const fileRow = (stats.packageFiles || []).find((f) => f.path === packagePath) || null;
        const rawBr = readWasmFileBytes(fileRow);
        if (rawBr === null) {
          pass = false;
          code = 'AUDIT_WASM_BR_NOT_VERIFIED';
          message = `audit wasm.br '${logicalName}' at '${packagePath}' has no readable bytes in this inspection (pure {path, bytes} manifest); brotli final-form cannot be verified -- refusing to pass on declared size alone (M92 fail-closed)`;
          finalForm = { performed: false, artifactKind: 'wasm.br', reason: 'no readable .wasm.br bytes' };
        } else if (found.bytes !== rawBr.length) {
          // M92-R2 declared-vs-readable cross-check (same integrity rule as
          // the plain twins): never size-account one number while
          // validating different bytes.
          pass = false;
          code = 'AUDIT_WASM_BR_DECLARED_SIZE_MISMATCH';
          message = `audit wasm.br '${logicalName}' at '${packagePath}' declares ${found.bytes} B but its readable content is ${rawBr.length} B (M92-R2 declared-vs-readable cross-check)`;
          finalForm = {
            performed: true,
            artifactKind: 'wasm.br',
            declaredBytes: found.bytes,
            readableBytes: rawBr.length,
          };
        } else {
          const verdict = validateWasmBrFinalForm(rawBr, expectation, {
            minDecompressedBytes: auditWasmMinBytes[profileName],
          });
          finalForm = {
            performed: true,
            artifactKind: 'wasm.br',
            decompressedBytes: verdict.decompressedBytes ?? null,
            exportCount: verdict.exportCount ?? null,
            importCount: verdict.importCount ?? null,
            missingExports: verdict.missingExports || [],
            unexpectedExports: verdict.unexpectedExports || [],
            declaredBytes: found.bytes,
            readableBytes: rawBr.length,
          };
          if (!verdict.pass) {
            pass = false;
            code = verdict.code;
            message = `audit wasm.br '${logicalName}' at '${packagePath}' failed final-form validation (M92): ${verdict.message}`;
          } else {
            const plain = plainBytesByLogical.get(plainLogicalName) || null;
            if (plain !== null) {
              let decompressedAgain = null;
              try {
                decompressedAgain = brotliDecompressSync(rawBr);
              } catch {
                decompressedAgain = null;
              }
              const same = decompressedAgain !== null
                && decompressedAgain.length === plain.length
                && decompressedAgain.every((b, i) => b === plain[i]);
              if (!same) {
                pass = false;
                code = 'AUDIT_WASM_BR_PLAIN_MISMATCH';
                const plainPath = AUDIT_CORE_WASM_PACKAGE_PATHS[plainLogicalName];
                message = `audit wasm.br '${logicalName}' at '${packagePath}' does not decompress to the shipped plain '${plainPath}' bytes (final-form twins must agree)`;
              }
            }
          }
        }
      }
      auditWasmChecks.push({
        logicalName,
        packagePath,
        present: true,
        bytes: found.bytes,
        expectedBytes: null,
        ownerType: found.ownerType,
        pass,
        code,
        message,
        finalForm,
      });
      if (!pass) {
        failures.push({
          kind: 'audit-wasm-placement',
          code,
          root: null,
          name: logicalName,
          message,
          file: packagePath,
          bytes: found.bytes,
          severity: 'fail',
          ruleSource: 'M92 audit wasm.br final-form (brotli twin of canonical audit wasm; docs/07 section 4)',
        });
      }
    }
    // M325: non-canonical wasm artifacts (including stray legacy .wasm.br
    // twins and standalone kernels) were already rejected unconditionally by
    // the canonical-rule loop above; canonical-path twin checks end here.
    for (const fa of auditPlacement.fontAssetsInMain) {
      const message = `FontAsset '${fa.path}' (${fa.bytes} B) is placed in the main package; FontAsset blobs (.faf1 / *.fontasset) must ship inside a subpackage only (docs 3.4-3, 3.3.3, 7.6)`;
      auditWasmChecks.push({
        logicalName: 'fontasset-in-main',
        packagePath: fa.path,
        present: true,
        bytes: fa.bytes,
        expectedBytes: null,
        ownerType: fa.ownerType,
        pass: false,
        code: 'FONTASSET_IN_MAIN_PACKAGE',
        message,
      });
      failures.push({
        kind: 'audit-wasm-placement',
        code: 'FONTASSET_IN_MAIN_PACKAGE',
        root: null,
        name: 'main',
        message,
        file: fa.path,
        bytes: fa.bytes,
        severity: 'fail',
        ruleSource: 'M1460 FontAsset subpackage-only placement (ARCHITECTURE-NO-COMPROMISE 3.4-3/3.3.3/7.6)',
      });
    }
    for (const pr of auditPlacement.precompiledRulesInMain) {
      const message = `precompiled rules '${pr.path}' (${pr.bytes} B) is placed in the main package; APR1 rule tables (.apr1) must ship inside a game subpackage only (games/<id>/rules.apr1, Phase F R-1/R-3)`;
      auditWasmChecks.push({
        logicalName: 'precompiled-rules-in-main',
        packagePath: pr.path,
        present: true,
        bytes: pr.bytes,
        expectedBytes: null,
        ownerType: pr.ownerType,
        pass: false,
        code: 'PRECOMPILED_RULES_IN_MAIN_PACKAGE',
        message,
      });
      failures.push({
        kind: 'audit-wasm-placement',
        code: 'PRECOMPILED_RULES_IN_MAIN_PACKAGE',
        root: null,
        name: 'main',
        message,
        file: pr.path,
        bytes: pr.bytes,
        severity: 'fail',
        ruleSource: 'Phase F precompiled APR1 rules subpackage-only placement (R-3)',
      });
    }
  }

  const symlinkEntries = Array.isArray(inspection.symlinkEntries) ? inspection.symlinkEntries : [];
  if (symlinkEntries.length > 0) {
    failures.push({
      kind: 'package-structure',
      code: 'PACKAGE_CONTAINS_SYMLINKS',
      root: null,
      name: 'package',
      message: `包内包含 ${symlinkEntries.length} 个符号链接条目（${symlinkEntries.slice(0, 5).join(', ')}），与 ZIP 口径一致拒绝符号链接`,
      severity: 'fail',
      ruleSource: 'wx-package-gate structure policy (align with zip-reader symlink rejection)',
    });
  }

  const subpackageResults = allSubResults.filter((s) => !s.independent);
  const independentResults = allSubResults.filter((s) => {
    if (!s.independent) return false;
    if (independentRefs.violations.some((v) => v.subpackageRoot === s.root)
      || (independentRefs.performed === false)) {
      s.pass = false;
    }
    return true;
  });

  const mainEntry = {
    root: null,
    name: 'main',
    independent: false,
    bytes: stats.mainBytes,
    fileCount: stats.mainFileCount,
    limitBytes: limits.mainBytes,
    pass: mainPass,
    overBy: Math.max(0, stats.mainBytes - limits.mainBytes),
  };
  const totalEntry = {
    root: null,
    name: 'total',
    independent: false,
    bytes: stats.totalBytes,
    fileCount: stats.totalFileCount,
    limitBytes: limits.totalBytes,
    pass: totalPass,
    overBy: Math.max(0, stats.totalBytes - limits.totalBytes),
  };

  const manifestInfo = inspection.manifest || null;
  const hasWebEntrypoint = Array.isArray(stats.packageFiles)
    && stats.packageFiles.some((f) => /(?:^|\/)(?:game|index)\.html$/i.test(f.path));
  const isWebSiteTrial = !manifestInfo && (hasWebEntrypoint || sourceTypeIsWebDir(inspection.source));
  const artifactKind = manifestInfo
    ? 'wx-manifest-attributed'
    : (isWebSiteTrial ? 'web-site-trial-estimate' : 'manifestless-directory-or-files');
  const evidenceLayer = isWebSiteTrial
    ? 'L1-static-web-site-trial'
    : 'L1-static-file-bytes-only';
  const attributionNote = isWebSiteTrial
    ? '被检查对象为无 game.json/app.json 的 Web site 产物，全部文件默认计入主包：PASS 仅为 Web site 静态字节试算（L1-static），不构成 L3 模拟器或 L4 真机分包门通过。'
    : (manifestInfo
      ? '按 game.json/app.json 声明的 subpackages root 做静态未压缩字节归属（L1-static）；未在微信开发者工具模拟器（L3）或真机（L4）验证分包加载。'
      : '无 manifest 的文件清单静态字节汇总（L1-static）；不构成 L3 模拟器或 L4 真机结论。');

  return {
    schemaVersion: PACKAGE_GATE_SCHEMA_VERSION,
    pass: failures.length === 0,
    exitCode: failures.length === 0 ? 0 : 1,
    source: inspection.source || null,
    artifactKind,
    evidenceLayer,
    realDeviceVerified: false,
    simulatorVerified: false,
    attributionNote,
    limits: { ...limits },
    warningThresholds: { ...warningThresholds },
    actual: {
      mainBytes: stats.mainBytes,
      totalBytes: stats.totalBytes,
      main: mainEntry,
      total: totalEntry,
      subpackages: subpackageResults,
      independentSubpackages: independentResults,
      allSubpackages: allSubResults,
      normalSubpackageOfficialCapBytes: null,
    },
    failures,
    warnings,
    // M1460/M196: audit wasm placement verdict (additive; absent packages keep
    // enabled=false / empty checks when no audit wasm is carried).
    auditWasmPlacement: {
      enabled: auditWasmEnabled,
      requireAuditWasm: Boolean(options && options.requireAuditWasm === true),
      mode: auditWasmMode,
      checks: auditWasmChecks,
      auditFiles: auditPlacement.auditFiles,
      nonCanonicalWasmFiles: auditPlacement.nonCanonicalWasmFiles || [],
      canonicalWasmPaths: [...CANONICAL_AUDIT_WASM_PACKAGE_PATHS],
      fontAssetFiles: auditPlacement.fontAssetFiles,
      fontAssetsInMain: auditPlacement.fontAssetsInMain,
      precompiledRulesFiles: auditPlacement.precompiledRulesFiles,
      precompiledRulesInMain: auditPlacement.precompiledRulesInMain,
      minBytes: AUDIT_WASM_MIN_BYTES,
      minBytesByLogical: { ...auditWasmMinBytes },
      coreCanonicalPaths: { ...AUDIT_CORE_WASM_PACKAGE_PATHS },
      // M92 final-form facts (wasm.br companions + bundle-limits metadata).
      coreBrPackagePaths: { ...AUDIT_CORE_WASM_BR_PACKAGE_PATHS },
      wasmBrFiles: auditPlacement.wasmBrFiles || [],
      wasmBrMaxDecompressedBytes: AUDIT_WASM_BR_MAX_DECOMPRESSED_BYTES,
      bundleLimitsMetadata: { ...bundleLimitsMetadata },
    },
    independentReferences: independentRefs,
    symlinkEntries,
    zipMeta: inspection.zipMeta || null,
    manifestInfo,
    breakdown: {
      fileCount: stats.totalFileCount,
      main: stats.main,
      subpackages: stats.subpackages.map((s) => ({
        root: s.root,
        name: s.name,
        independent: s.independent,
        bytes: s.bytes,
        fileCount: s.fileCount,
        byExtension: s.byExtension,
        byKind: s.byKind,
        topFiles: s.topFiles,
      })),
      extensionSummary: stats.extensionSummary,
      kindSummary: stats.kindSummary,
      topFiles: stats.allFilesSorted.slice(0, options.topFilesLimit || DEFAULT_TOP_FILES_LIMIT).map(summarizeTopFile),
      air1: {
        fileCount: stats.air1Files.length,
        totalBytes: stats.air1Files.reduce((sum, f) => sum + f.bytes, 0),
        inMainCount: stats.air1Files.filter((f) => f.ownerType === 'main').length,
        inMainBytes: stats.air1Files.filter((f) => f.ownerType === 'main').reduce((sum, f) => sum + f.bytes, 0),
        files: stats.air1Files,
      },
      js: {
        fileCount: stats.jsFiles.length,
        totalBytes: stats.jsFiles.reduce((sum, f) => sum + f.bytes, 0),
        inMainCount: stats.jsFiles.filter((f) => f.ownerType === 'main').length,
        inMainBytes: stats.jsFiles.filter((f) => f.ownerType === 'main').reduce((sum, f) => sum + f.bytes, 0),
        files: stats.jsFiles,
      },
      compatibilityPackageEstimate: {
        note: '基础库 <2.1.0 客户端下载整包兼容代码包，近似等于全部文件未压缩总和（docs/07:49）',
        estimatedBytes: stats.totalBytes,
      },
      // M117: gzip trial estimate + Web-artifact observations (informational,
      // never affect pass/fail; official limits judge uncompressed bytes).
      gzipEstimate: estimateGzipBytesForFiles(stats.packageFiles || []),
      sourceMaps: {
        fileCount: (stats.packageFiles || []).filter((f) => f.kind === 'source-map').length,
        totalBytes: (stats.packageFiles || []).filter((f) => f.kind === 'source-map').reduce((s, f) => s + f.bytes, 0),
        files: (stats.packageFiles || []).filter((f) => f.kind === 'source-map').map((f) => f.path),
      },
      webArtifactObservations: inspection.webArtifactObservations || [],
    },
  };
}

function sourceTypeIsWebDir(source) {
  return Boolean(source && source.type === 'dir');
}

export function runPackageGate({
  dir, zip, manifest, limits, topFilesLimit,
  requireAuditWasm, wasmManifestEntries, auditWasmManifest, auditWasmMinBytes,
  auditWasmManifestEntries, wasmFinalForm, auditWasmMode,
} = {}) {
  if (dir && zip) {
    throw new PackageGateError('--dir 与 --zip 互斥，请只指定一种输入来源', 'INVALID_ARGUMENTS');
  }
  if (!dir && !zip) {
    throw new PackageGateError('必须指定 --dir <目录> 或 --zip <zip路径>', 'INVALID_ARGUMENTS');
  }
  const normalizedLimits = normalizeLimits(limits);
  const inspection = dir
    ? inspectWxPackageDir(dir, { manifest })
    : inspectWxPackageZip(zip, { manifest });
  return evaluateWxPackageSizes(inspection, {
    limits: normalizedLimits,
    topFilesLimit,
    requireAuditWasm,
    wasmManifestEntries: wasmManifestEntries || auditWasmManifestEntries,
    auditWasmManifest: auditWasmManifest || auditWasmManifestEntries,
    auditWasmMinBytes,
    wasmFinalForm,
    auditWasmMode,
  });
}

function formatBytes(bytes) {
  const mib = (bytes / MiB).toFixed(3);
  return `${bytes} B (${mib} MiB)`;
}

export function formatPackageGateReport(result) {
  const lines = [];
  lines.push(`[wx-package-gate] schema=${result.schemaVersion} verdict=${result.pass ? 'PASS' : 'FAIL'} exitCode=${result.exitCode}`);
  if (result.source) {
    lines.push(`  source: ${result.source.type} ${result.source.path || ''}`.trimEnd());
  }
  if (result.evidenceLayer) {
    lines.push(`  evidence layer: ${result.evidenceLayer} (artifactKind=${result.artifactKind || 'unknown'}; realDeviceVerified=${result.realDeviceVerified === true}; simulatorVerified=${result.simulatorVerified === true})`);
    if (result.attributionNote) lines.push(`  attribution: ${result.attributionNote}`);
  }
  lines.push('  rules (docs/07:48-51; docs/DECISIONS.md ADR-029):');
  lines.push(`    main limit        : ${formatBytes(result.limits.mainBytes)} (official, 4 MiB)`);
  lines.push(`    total limit       : ${formatBytes(result.limits.totalBytes)} (official, 30 MiB)`);
  lines.push(`    indep sub limit   : ${formatBytes(result.limits.independentSubpackageBytes)} (official, 4 MiB)`);
  lines.push('    normal sub limit  : uncapped (official: no per-package limit; only total 30 MiB binds)');
  lines.push(`    main warn line    : ${formatBytes(result.warningThresholds.mainHeadroomWarningBytes)} (advisory only)`);
  lines.push('  packages:');
  const m = result.actual.main;
  lines.push(`    [${m.pass ? 'PASS' : 'FAIL'}] main                     ${formatBytes(m.bytes).padEnd(30)} files=${m.fileCount} overBy=${m.overBy}`);
  for (const s of result.actual.allSubpackages) {
    const label = s.independent ? 'independent-sub' : 'normal-sub     ';
    lines.push(`    [${s.pass ? 'PASS' : 'FAIL'}] ${label} ${s.root.padEnd(20)} ${formatBytes(s.bytes).padEnd(30)} files=${s.fileCount} limit=${s.limitBytes} overBy=${s.overBy}`);
  }
  const t = result.actual.total;
  lines.push(`    [${t.pass ? 'PASS' : 'FAIL'}] total (main+subs, est. <2.1.0 compat) ${formatBytes(t.bytes)} files=${t.fileCount} overBy=${t.overBy}`);

  if (result.independentReferences) {
    const ir = result.independentReferences;
    lines.push(`  independent self-containment scan: performed=${ir.performed} subs=${ir.checkedSubpackages} jsFiles=${ir.checkedJsFiles} violations=${ir.violations.length}`);
  }
  if (result.auditWasmPlacement) {
    const ap = result.auditWasmPlacement;
    lines.push(`  audit wasm placement: enabled=${ap.enabled} mode=${ap.mode} requireAuditWasm=${ap.requireAuditWasm === true} minBytes=${ap.minBytes}`);
    for (const c of ap.checks || []) {
      lines.push(`    [${c.pass ? 'PASS' : 'FAIL'}] ${c.logicalName} ${c.packagePath} bytes=${c.bytes}${c.expectedBytes !== null && c.expectedBytes !== undefined ? ` expected=${c.expectedBytes}` : ''}${c.code ? ` code=${c.code}` : ''}`);
    }
    if (ap.enabled) {
      lines.push(`    fontAssets: total=${(ap.fontAssetFiles || []).length} inMain=${(ap.fontAssetsInMain || []).length} nonCanonicalWasm=${(ap.nonCanonicalWasmFiles || []).length}`);
      lines.push(`    wasm.br finals: total=${(ap.wasmBrFiles || []).length} maxDecompressedBytes=${ap.wasmBrMaxDecompressedBytes}`);
      const metaKeys = Object.keys(ap.bundleLimitsMetadata || {});
      if (metaKeys.length > 0) {
        lines.push(`    bundleLimits metadata: ${metaKeys.map((k) => `${k}=${ap.bundleLimitsMetadata[k]}`).join(', ')} (tighten-only; declared limits already folded into limits above)`);
      }
    }
  }
  if (result.failures.length > 0) {
    lines.push('  FAILURES (hard fail, exit code 1):');
    for (const f of result.failures) {
      lines.push(`    - [${f.code}] ${f.message}`);
    }
  }
  if (result.warnings.length > 0) {
    lines.push('  WARNINGS (advisory):');
    for (const w of result.warnings) {
      lines.push(`    - [${w.code}] ${w.message}`);
    }
  }
  lines.push('  top largest files:');
  for (const f of result.breakdown.topFiles.slice(0, 20)) {
    const owner = f.ownerType === 'main' ? 'main' : `${f.ownerType}:${f.subpackageRoot}`;
    lines.push(`    ${String(f.bytes).padStart(10)} B  [${f.kind}] (${owner}) ${f.path}`);
  }
  const air1 = result.breakdown.air1;
  lines.push(`  IR .air1 binaries: count=${air1.fileCount}, bytes=${air1.totalBytes}, inMain=${air1.inMainCount} files / ${air1.inMainBytes} B`);
  if (air1.files.length > 0) {
    for (const f of air1.files.slice(0, 20)) {
      const owner = f.ownerType === 'main' ? 'main' : `${f.ownerType}:${f.subpackageRoot}`;
      lines.push(`    ${String(f.bytes).padStart(10)} B  (${owner}) ${f.path}`);
    }
  }
  lines.push(`  JS files: count=${result.breakdown.js.fileCount}, bytes=${result.breakdown.js.totalBytes}, inMain=${result.breakdown.js.inMainCount} files / ${result.breakdown.js.inMainBytes} B`);
  if (result.breakdown.sourceMaps) {
    lines.push(`  source maps: count=${result.breakdown.sourceMaps.fileCount}, bytes=${result.breakdown.sourceMaps.totalBytes} (counted in package bytes, excluded from JS totals)`);
  }
  if (result.breakdown.gzipEstimate) {
    const gz = result.breakdown.gzipEstimate;
    lines.push(gz.performed
      ? `  gzip trial estimate: ${gz.totalGzipBytes} B (informational only; official limits use uncompressed bytes)`
      : '  gzip trial estimate: not performed (no readable bytes; directory/ZIP modes perform it)');
  }
  for (const obs of (result.breakdown.webArtifactObservations || [])) {
    lines.push(`  [${obs.level}] ${obs.code}: ${obs.message}`);
  }
  lines.push('  note: sizes are uncompressed on-disk file byte sums (docs/07 §2.2). DevTools "预览时主包/分包上限调为 8M" does NOT raise official limits; keep it unchecked (docs/07:67).');
  return lines.join('\n');
}

export function resolveCliExitCode(result) {
  if (!result || result.pass === false || (typeof result.exitCode === 'number' && result.exitCode !== 0)) return 1;
  if (result.pass === true && result.exitCode === 0) return 0;
  return 2;
}

export { ZipPackageError };

export const WX_PACKAGE_GATE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
