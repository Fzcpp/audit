#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Core ABI 5 is the only unified-core profile. The retired ABI 1-4 profile
// tables and capability masks are physically deleted: every table below is
// the exact single ABI 5 surface (324 functions + `memory` = 325 exports,
// capabilities 0x7ffffffe bits 1..30) and resolveAbiProfile rejects every
// other ABI number fail-closed.

export const CORE_FUNCTION_EXPORTS_V5 = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);
export const ARENA_FUNCTION_EXPORTS_V5 = Object.freeze([
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_ptr',
  'air_arena_segment_validate',
  'air_arena_segment_release',
  'air_arena_segment_epoch',
]);
export const LAYOUT_FUNCTION_EXPORTS_V5 = Object.freeze([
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
export const STYLE_FUNCTION_EXPORTS_V5 = Object.freeze([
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
export const RENDER_FUNCTION_EXPORTS_V5 = Object.freeze([
  'air_render_abi_version',
  'air_render_batch_count',
  'air_render_batch_stride_u32',
  'air_render_batches_ptr',
  'air_render_bg_conic_count',
  'air_render_bg_conic_ptr',
  'air_render_bg_conic_stride_floats',
  'air_render_bg_geometry_count',
  'air_render_bg_geometry_ptr',
  'air_render_bg_geometry_stride_floats',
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
export const FONT_FUNCTION_EXPORTS_V5 = Object.freeze([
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
export const HIT_FUNCTION_EXPORTS_V5 = Object.freeze([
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
export const SVG_FUNCTION_EXPORTS_V5 = Object.freeze([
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
export const ANIM_FUNCTION_EXPORTS_V5 = Object.freeze([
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

// Exact single ABI 5 function surface: 324 functions = core 2 + arena 7 +
// layout 54 + style 104 + render 101 + font 18 + hit 11 + svg 15 + anim 12;
// plus the `memory` linker export = 325 exports.
export const EXPECTED_FUNCTION_EXPORTS_V5 = Object.freeze([
  ...CORE_FUNCTION_EXPORTS_V5,
  ...ARENA_FUNCTION_EXPORTS_V5,
  ...LAYOUT_FUNCTION_EXPORTS_V5,
  ...STYLE_FUNCTION_EXPORTS_V5,
  ...RENDER_FUNCTION_EXPORTS_V5,
  ...FONT_FUNCTION_EXPORTS_V5,
  ...HIT_FUNCTION_EXPORTS_V5,
  ...SVG_FUNCTION_EXPORTS_V5,
  ...ANIM_FUNCTION_EXPORTS_V5,
]);
export const REQUIRED_LINKER_EXPORTS = Object.freeze(['memory']);

// Core ABI 5 capability bits (bits 1..30 = 0x7ffffffe; bit 0 reserved).
export const CAP_TEXT = 0x80;
export const CAP_HIT_TEST = 0x100;
export const CAP_SVG = 0x200;
export const CAP_ANIM = 0x400;
export const CAP_RENDER_EXT = 0x800;
export const CAP_ARENA_HANDOFF = 0x1000;
export const CAP_RENDER_FILTERS_GROUPS = 0x2000;
export const CAP_RENDER_RESOURCES = 0x4000;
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

const RESERVED_CAPABILITY_BIT0 = 0x01;

export const ABI_PROFILES = Object.freeze({
  5: Object.freeze({
    abi: 5,
    abiVersion: EXPECTED_ABI_VERSION_V5,
    capabilities: EXPECTED_CAPABILITIES_V5,
    knownCapabilities: KNOWN_CAPABILITIES_V5,
    functionExports: EXPECTED_FUNCTION_EXPORTS_V5,
    functionCount: EXPECTED_FUNCTION_EXPORTS_V5.length,
    exportCount: EXPECTED_FUNCTION_EXPORTS_V5.length + REQUIRED_LINKER_EXPORTS.length,
  }),
});

export const RETIRED_ABI_MESSAGE = 'ABI v1..v4 unified core artifacts are retired; build/verify ABI 5 dist only';

export function resolveAbiProfile(abi) {
  const key = abi === undefined || abi === null ? 5 : abi;
  if (key !== 5) {
    throw new Error(`unsupported core ABI profile ${String(abi)} (expected 5): ${RETIRED_ABI_MESSAGE}`);
  }
  return ABI_PROFILES[5];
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
  if (globals.length !== 0) {
    fail(`expected 0 global exports, got [${globals.join(', ')}]`);
  }
  const expectedFunctions = [...profile.functionExports].sort();
  const actualFunctions = parsed.exports
    .filter((entry) => entry.kind === 0)
    .map((entry) => entry.name)
    .sort();
  if (JSON.stringify(actualFunctions) !== JSON.stringify(expectedFunctions)) {
    const expectedSet = new Set(expectedFunctions);
    const actualSet = new Set(actualFunctions);
    const missing = expectedFunctions.filter((name) => !actualSet.has(name));
    const extra = actualFunctions.filter((name) => !expectedSet.has(name));
    fail(
      `function export mismatch: expected ${expectedFunctions.length}, got ${actualFunctions.length}` +
        (missing.length ? `; missing [${missing.join(', ')}]` : '') +
        (extra.length ? `; extra [${extra.join(', ')}]` : ''),
    );
  }
  const expectedKinds = new Map();
  for (const name of expectedFunctions) expectedKinds.set(name, 'function');
  expectedKinds.set('memory', 'memory');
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
  const abiVersion = exports.air_core_abi_version();
  if (abiVersion !== profile.abiVersion) {
    fail(`air_core_abi_version()=${abiVersion}, expected ${profile.abiVersion}`);
  }
  const capabilities = exports.air_core_capabilities();
  if (capabilities !== profile.capabilities) {
    fail(
      `air_core_capabilities()=${capabilities}, expected ${profile.capabilities}`,
    );
  }
  if ((capabilities & RESERVED_CAPABILITY_BIT0) !== 0) {
    fail(`air_core_capabilities()=${capabilities} sets reserved bit 0`);
  }
  if ((capabilities & ~profile.knownCapabilities) !== 0) {
    fail(
      `air_core_capabilities()=${capabilities} sets bits outside KNOWN_CAPABILITIES_V5 (0x${profile.knownCapabilities.toString(16)})`,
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
    exports: parsed.exports.map((entry) => `${entry.name}:${entry.kindName}`),
    abiVersion,
    capabilities,
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DIST = path.resolve(HERE, '..', 'dist', 'audit_core.wasm');

export function parseVerifyArgs(argv) {
  const args = { abi: 5, input: null, help: false };
  let abiExplicit = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args.help = true; continue; }
    if (arg === '--abi' || arg.startsWith('--abi=')) {
      if (abiExplicit) throw new Error('--abi 重复指定');
      abiExplicit = true;
      const value = arg === '--abi' ? argv[++i] : arg.slice('--abi='.length);
      if (value !== '5') {
        if (value === '1' || value === '2' || value === '3' || value === '4') {
          throw new Error(`${RETIRED_ABI_MESSAGE} (received --abi ${value})`);
        }
        throw new Error(`--abi 必须是 5（${RETIRED_ABI_MESSAGE}），收到：${String(value)}`);
      }
      args.abi = 5;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知或不支持的参数：${arg}`);
    if (args.input !== null) throw new Error(`位置参数只能指定一个 wasm 输入：${arg}`);
    args.input = arg;
  }
  if (args.input === null) {
    args.input = DEFAULT_DIST;
  }
  return args;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = parseVerifyArgs(process.argv.slice(2));
    if (args.help) {
      console.log('Usage: node crates/audit-core/scripts/verify-wasm.mjs [--abi 5] [<core.wasm>]');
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
