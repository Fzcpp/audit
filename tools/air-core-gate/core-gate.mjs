// Unified-core wasm export gate (pure Node, no third-party deps):
// validates a wasm binary claimed to be THE unified core artifact:
//
//   1. header magic `\0asm` + version 1
//   2. zero imports (any kind, incl. imported memories/functions/globals/tables)
//   3. exactly one memory in total (imported + defined), memory32, not shared
//   4. expected export set: the selected core ABI profile's pinned names in
//      EXPECTED_EXPORTS (v1: 112 entries / abi 1 / caps 0x7e),
//      EXPECTED_EXPORTS_V2 (v2: 159 entries / abi 2 / caps 0xffe),
//      EXPECTED_EXPORTS_V3 (v3: 175 base entries / abi 3 / caps 0x1ffe),
//      EXPECTED_EXPORTS_V4 (v4: 196 entries = 193 functions + 3 linker / abi 4
//      / caps 0x7ffe; exact single surface, no optional group) or
//      EXPECTED_EXPORTS_V5 (v5: 242 entries = 239 functions + 3 linker / abi 5
//      / caps 0x3fffffe; exact single surface, no optional group),
//      compared by name AND kind; missing / extra / kind-mismatch /
//      duplicates all fail. M289: under v3 the 3 content-info exports
//      (`V3_OPTIONAL_EXPORT_GROUP`: air_style_content_count / _len / _ptr)
//      form an optional additive group — either all 3 are present (178
//      exports expected) or none are (175 base exports expected); a partial
//      trio fails closed (`exports-optional-partial`). The presence is
//      reported separately as `exports.optionalCount` /
//      `exports.optionalGroupPresent`
//   5. static structure -- a bounded subset of loader validation, see Scope
//      below: canonical section order (custom sections anywhere; datacount
//      in its spec slot between element and code); every export index
//      inside its index space (imported + defined counts per kind; on a
//      clean parse an absent defining section means defined = 0); every
//      function/import type index inside the type space; function-section
//      count equal to code-section count (an absent section counts as 0);
//      start-section function index inside the function index space; and
//      global declarations / init expressions: a declared `(ref [null] ht)`
//      heap index must fall inside the type space, global.get / ref.func /
//      ref.null operands must fall inside their spaces (global.get must
//      name an already-declared immutable global), and the produced value
//      type must agree with the declared global type for the const forms
//      the walker accepts (numeric consts, global.get, ref.null with an
//      abstract or indexed heap type, ref.func, extended-const i32/i64
//      add/sub/mul, v128.const)
//   6. optional brotli twin (.wasm.br): existence (mode-dependent), brotli
//      round-trip byte identity (length + sha256) and size summary
//   7. optional ABI probe: instantiate with no imports and call
//      air_core_abi_version() / air_core_capabilities()
//
// Scope and limitations (fail-closed; deep validation stays with the
// platform loader): `pass === true` is a verdict on the checks above plus
// the byte-level parse, NOT a general instantiation-safety verdict. The
// following loader checks are deliberately not re-implemented here and are
// left to WebAssembly.Module / `--probe-abi`:
//   L1 function body bytecode: the code section is skipped by body size
//      (only the body count and bounds are checked), so invalid or
//      ill-typed bodies pass the static gate;
//   L2 type-section entry contents: only the entry count is read, so
//      indexed reference types in const expressions are assumed to be
//      function types and the start target's `() -> ()` signature is not
//      verified;
//   L3 element, data and datacount sections are not walked (their contents
//      and any indices they carry are not validated);
//   L4 global-init forms outside the list in item 5 fail closed at parse
//      time as unsupported-global-init rather than desyncing past `end`.
// `--probe-abi` instantiates the module in Node and therefore surfaces any
// loader rejection for the checked entry points.
//
// The wasm structure is read with a small hand-rolled section parser
// (LEB128, section bounds, singleton-section uniqueness, section order,
// export/index spaces, const-expression operand/type ranges) instead of
// relying on WebAssembly.Module alone, so truncated/corrupt binaries produce
// coded, deterministic failures and import/memory counts include imported
// entries that Module.exports/imports summaries would not fully describe.
// The test suite cross-checks the parser against WebAssembly.Module on
// every committed dist wasm.
//
// Fail-closed contract: any check that cannot be positively verified
// (parse error, missing data, decompress error, probe error) is a failure.
// `pass` is the AND of all checks; nothing is ever synthesised as 0/ok.
//
// Determinism: the report contains no timestamps and no absolute paths
// (callers pass short labels); arrays are sorted or in fixed order, so the
// same input bytes + options always yield byte-identical JSON.
//
// Evidence level: L1-static-bytes. The optional probe instantiates the
// module in Node, which proves the two air_core_* entry points are callable
// there; it does not prove browser/wx loading behaviour.

import crypto from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';

export const GATE_SCHEMA = 'air-core-gate-report/1';
export const EVIDENCE_LEVEL = 'L1-static-bytes';

export const EXIT_PASS = 0;
export const EXIT_GATE_FAIL = 1;
export const EXIT_STRUCTURAL_ERROR = 2;

export const WASM_MAGIC = Object.freeze([0x00, 0x61, 0x73, 0x6d]); // "\0asm"
export const WASM_VERSION = 1;

const SECTION_NAMES = new Map([
  [0, 'custom'], [1, 'type'], [2, 'import'], [3, 'function'], [4, 'table'],
  [5, 'memory'], [6, 'global'], [7, 'export'], [8, 'start'], [9, 'element'],
  [10, 'code'], [11, 'data'], [12, 'datacount'],
]);

const EXPORT_KIND_NAMES = ['function', 'table', 'memory', 'global'];
const EXPORT_KIND_CODES = new Map(EXPORT_KIND_NAMES.map((k, i) => [k, i]));
const EXPORT_KIND_SET = new Set(EXPORT_KIND_NAMES);

// Namespace grouping used in the report. `fs_` is the font-shaper namespace
// as shipped today; an M94 unified-core rename (e.g. air_font_*) must update
// EXPECTED_EXPORTS below (or pass --expect-file) rather than silently pass.
function namespaceOf(name) {
  if (name === 'memory' || name === '__data_end' || name === '__heap_base') return 'host';
  if (name.startsWith('air_core_')) return 'core';
  if (name.startsWith('air_arena_')) return 'arena';
  if (name.startsWith('air_layout_')) return 'layout';
  if (name.startsWith('air_style_')) return 'style';
  if (name.startsWith('air_render_')) return 'render';
  if (name.startsWith('fs_')) return 'font';
  if (name.startsWith('air_hit_')) return 'hit';
  if (name.startsWith('air_svg_')) return 'svg';
  if (name.startsWith('air_anim_')) return 'anim';
  return 'other';
}

function fnEntries(names) {
  return names.map((name) => ({ name, kind: 'function' }));
}

// The pinned unified-core export surface (112 entries). Composition:
//   core   2  air_core_abi_version, air_core_capabilities (new, M94)
//   layout 34 air_layout_*  (crates/audit-layout-kernel/dist, current)
//   style  15 air_style_*   (crates/audit-style-kernel/dist, current)
//   render 43 air_render_*  (crates/audit-render-plan-kernel/dist, current, incl. air_render_item_matrix_stride_floats)
//   font   15 fs_*          (crates/audit-font-shaper/dist, current)
//   host   3  memory, __data_end, __heap_base
// The test suite anchors this list to the four committed dist wasm export
// tables (union + the two air_core_* functions) so any drift turns red.
export const EXPECTED_EXPORTS = Object.freeze([
  ...fnEntries([
    'air_core_abi_version',
    'air_core_capabilities',
  ]),
  ...fnEntries([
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
    'air_layout_stage_text_run',
    'air_layout_sticky_count',
    'air_layout_sticky_ptr',
    'air_layout_touched_count',
    'air_layout_touched_ptr',
    'air_layout_touched_range_count',
    'air_layout_touched_range_stride',
    'air_layout_touched_ranges_ptr',
    'air_layout_touched_stride',
    'air_layout_set_tree_flat_styles',
  ]),
  ...fnEntries([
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
  ]),
  ...fnEntries([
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
  ]),
  ...fnEntries([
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
  ]),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT = EXPECTED_EXPORTS.length; // 112

// ---------------------------------------------------------------------------
// Core ABI v2 profile (M199 §7-§8, dual-artifact compatibility window C1).
// Additive over v1: every v1 export stays verbatim and 47 new function
// exports are added (layout +6, render +9 = 7 Phase 4 + 2 M231 text-shadow
// output exports, hit 11, svg 9, anim 12) -> 156 functions + memory /
// __data_end / __heap_base = 159 exports.
// Capability mask 0xffe (bits 1..11): bit7 CAP_TEXT 0x80,
// bit8 CAP_HIT_TEST 0x100, bit9 CAP_SVG 0x200, bit10 CAP_ANIM 0x400,
// bit11 CAP_RENDER_EXT 0x800 (9 additive render-plan exports).
// ---------------------------------------------------------------------------
export const CAP_TEXT = 0x80;
export const CAP_HIT_TEST = 0x100;
export const CAP_SVG = 0x200;
export const CAP_ANIM = 0x400;
export const CAP_RENDER_EXT = 0x800;
export const KNOWN_CAPABILITIES_V2 = 0xffe;

const V2_ADDED_FUNCTION_EXPORTS = Object.freeze([
  'air_layout_glyphs_count',
  'air_layout_glyphs_ptr',
  'air_layout_glyphs_stride',
  'air_layout_set_text_options',
  'air_layout_text_out_len',
  'air_layout_text_out_ptr',
  'air_render_clip_table_height',
  'air_render_clip_table_len',
  'air_render_clip_table_ptr',
  'air_render_clip_table_width',
  'air_render_draw_item_count',
  'air_render_draw_items_ptr',
  'air_render_set_side_tables',
  'air_render_text_shadow_count',
  'air_render_text_shadow_ptr',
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
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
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

export const EXPECTED_EXPORTS_V2 = Object.freeze([
  ...EXPECTED_EXPORTS.filter((entry) => entry.kind === 'function').map((entry) => ({
    name: entry.name,
    kind: 'function',
  })),
  ...fnEntries(V2_ADDED_FUNCTION_EXPORTS),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT_V2 = EXPECTED_EXPORTS_V2.length; // 159

// ---------------------------------------------------------------------------
// Core ABI v3 profile (M251). Additive over v2: every v2 export stays
// verbatim and 16 handoff exports are added (7 `air_arena_*` registry
// exports, 4 layout, 2 style, 3 render-plan) -> 172 functions + memory /
// __data_end / __heap_base = 175 exports. Capability mask 0x1ffe (bits
// 1..12): bit 12 CAP_ARENA_HANDOFF 0x1000. CAP_ARENA_HANDOFF is a feature
// bit, not a namespace bit (NAMESPACE_CAPABILITIES stays 0x71e).
// ---------------------------------------------------------------------------
export const CAP_ARENA_HANDOFF = 0x1000;
export const KNOWN_CAPABILITIES_V3 = 0x1ffe;

const V3_ADDED_FUNCTION_EXPORTS = Object.freeze([
  'air_arena_handoff_abi_version',
  'air_arena_segment_count',
  'air_arena_segment_desc',
  'air_arena_segment_ptr',
  'air_arena_segment_validate',
  'air_arena_segment_release',
  'air_arena_segment_epoch',
  'air_layout_publish_segments',
  'air_layout_segment_id',
  'air_layout_set_side_tables_ust1_from_segment',
  'air_layout_set_tree_from_segments',
  'air_style_publish_segments',
  'air_style_segment_id',
  'air_render_set_side_tables_from_segment',
  'air_render_set_styles_from_segment',
  'air_render_set_tree_from_segments',
]);

export const EXPECTED_EXPORTS_V3 = Object.freeze([
  ...EXPECTED_EXPORTS_V2.filter((entry) => entry.kind === 'function').map((entry) => ({
    name: entry.name,
    kind: 'function',
  })),
  ...fnEntries(V3_ADDED_FUNCTION_EXPORTS),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT_V3 = EXPECTED_EXPORTS_V3.length; // 175

// M289: the 3 style content-info exports (`audit-style-kernel/content-info`,
// SCT1 table accessors) are enabled in the core `abi-v3` profile. They form a
// tolerated optional additive group in this strict gate: a v3 artifact may
// export either the base 172 functions / 175 exports or the full trio
// (175 functions / 178 exports). A partial trio (1 or 2 of 3) fails closed.
const V3_OPTIONAL_EXPORT_NAMES = Object.freeze([
  'air_style_content_count',
  'air_style_content_len',
  'air_style_content_ptr',
]);

export const V3_OPTIONAL_EXPORT_GROUP = Object.freeze(
  fnEntries(V3_OPTIONAL_EXPORT_NAMES).map((e) => Object.freeze({
    name: e.name,
    kind: e.kind,
    namespace: namespaceOf(e.name),
  })),
);

export const V3_OPTIONAL_EXPORT_GROUP_NAMES = Object.freeze(
  V3_OPTIONAL_EXPORT_GROUP.map((e) => e.name),
);

export const EXPECTED_EXPORTS_V3_WITH_OPTIONAL = Object.freeze([
  ...EXPECTED_EXPORTS_V3.filter((entry) => entry.kind === 'function').map((entry) => ({
    name: entry.name,
    kind: 'function',
  })),
  ...V3_OPTIONAL_EXPORT_GROUP.map((entry) => ({ name: entry.name, kind: entry.kind })),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL = EXPECTED_EXPORTS_V3_WITH_OPTIONAL.length; // 178

// ---------------------------------------------------------------------------
// Core ABI v4 profile (M367, M348 survey). One aggregated profile enabling
// the render kernel's `abi-v4` (13 S2e filters/groups exports, M297) and
// `abi-v5` (5 S2d resources/image-item exports, M335) on top of v3. Exact
// single surface (no optional group; the 3 style content-info exports are
// REQUIRED): 193 functions = core 2 + arena 7 + layout 44 + style 20 +
// render 73 + font 15 + hit 11 + svg 9 + anim 12; + memory / __data_end /
// __heap_base = 196 exports. Capability mask 0x7ffe (bits 1..14): bit 13
// CAP_RENDER_FILTERS_GROUPS 0x2000, bit 14 CAP_RENDER_RESOURCES 0x4000. Both
// are feature bits, not namespace bits (NAMESPACE_CAPABILITIES stays 0x71e).
// ---------------------------------------------------------------------------
export const CAP_RENDER_FILTERS_GROUPS = 0x2000;
export const CAP_RENDER_RESOURCES = 0x4000;
export const KNOWN_CAPABILITIES_V4 = 0x7ffe;

const V4_ADDED_FUNCTION_EXPORTS = Object.freeze([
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

export const EXPECTED_EXPORTS_V4 = Object.freeze([
  ...EXPECTED_EXPORTS_V3.filter((entry) => entry.kind === 'function').map((entry) => ({
    name: entry.name,
    kind: 'function',
  })),
  ...V3_OPTIONAL_EXPORT_GROUP.map((entry) => ({ name: entry.name, kind: entry.kind })),
  ...fnEntries(V4_ADDED_FUNCTION_EXPORTS),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT_V4 = EXPECTED_EXPORTS_V4.length; // 196

// ---------------------------------------------------------------------------
// Core ABI v5 profile (M396; M439 aggregates render abi-v10; M456 adds layout
// sticky-v1 and style selector-query). One aggregated profile enabling every
// default-off kernel feature slice on top of v4:
//   render 88 = 73 v4 + 4 S2f render abi-v6 + 3 S2i Stage B render abi-v7 +
//     2 GEOM-1 clip render abi-v8 + 3 COMP-1 filter-matrix render abi-v9 +
//     3 GEOM-2 bg-geometry render abi-v10;
//   layout 53 = 44 v3 + 5 text-layout-v1 (air_layout_text_*) + 4 sticky-v1
//     (air_layout_sticky_*);
//   style 33 = 20 v4 + 8 selector-parse (air_style_selector_*) + 5
//     selector-query (air_style_selector_query_*);
//   svg 15 = 9 + 6 svg-query (air_svg_query_*);
//   font 18 = 15 + 3 atlas-plan (fs_atlas_plan*).
// Exact single surface (no optional group): 239 functions = core 2 + arena 7
// + layout 53 + style 33 + render 88 + font 18 + hit 11 + svg 15 + anim 12;
// + memory / __data_end / __heap_base = 242 exports. Capability mask
// 0x3fffffe (bits 1..25): bit 15 CAP_RENDER_S2F_CONTEXT 0x8000, bit 16
// CAP_RENDER_S2I_INSTANCE_RANGE 0x10000, bit 17 CAP_RENDER_GEOM_CLIP 0x20000,
// bit 18 CAP_LAYOUT_TEXT 0x40000, bit 19 CAP_STYLE_SELECTOR_PARSE 0x80000,
// bit 20 CAP_SVG_QUERY 0x100000, bit 21 CAP_FONT_ATLAS_PLAN 0x200000, bit 22
// CAP_RENDER_FILTER_MATRIX 0x400000, bit 23 CAP_RENDER_BG_GEOMETRY 0x800000,
// bit 24 CAP_LAYOUT_STICKY_V1 0x1000000, bit 25 CAP_STYLE_SELECTOR_QUERY
// 0x2000000.
// All eleven bits are feature bits, not namespace bits
// (NAMESPACE_CAPABILITIES stays 0x71e).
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
export const KNOWN_CAPABILITIES_V5 = 0x3fffffe;

const V5_ADDED_FUNCTION_EXPORTS = Object.freeze([
  // 5 layout text-layout-v1 exports (M389).
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
  // 4 layout sticky-v1 exports (M423).
  'air_layout_sticky_disp_count',
  'air_layout_sticky_disp_ptr',
  'air_layout_sticky_disp_stride_u32',
  'air_layout_sticky_set_scroll',
  // 8 style selector-parse exports (M392).
  'air_style_selector_abi_version',
  'air_style_selector_error_code',
  'air_style_selector_error_message_len',
  'air_style_selector_error_message_ptr',
  'air_style_selector_error_position',
  'air_style_selector_parse',
  'air_style_selector_program_len',
  'air_style_selector_program_ptr',
  // 5 style selector-query exports (M432).
  'air_style_selector_query',
  'air_style_selector_query_abi_version',
  'air_style_selector_query_program_ensure',
  'air_style_selector_query_result_count',
  'air_style_selector_query_result_ptr',
  // 15 render exports: 4 S2f abi-v6 + 3 S2i Stage B abi-v7 + 2 GEOM-1 clip
  // abi-v8 + 3 COMP-1 filter-matrix abi-v9 + 3 GEOM-2 bg-geometry abi-v10.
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
  // 6 SVG svg-query exports (M393).
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
  // 3 font-shaper atlas-plan exports (M395).
  'fs_atlas_plan',
  'fs_atlas_plan_output_len',
  'fs_atlas_plan_output_ptr',
]);

export const EXPECTED_EXPORTS_V5 = Object.freeze([
  ...EXPECTED_EXPORTS_V4.filter((entry) => entry.kind === 'function').map((entry) => ({
    name: entry.name,
    kind: 'function',
  })),
  ...fnEntries(V5_ADDED_FUNCTION_EXPORTS),
  Object.freeze({ name: 'memory', kind: 'memory' }),
  Object.freeze({ name: '__data_end', kind: 'global' }),
  Object.freeze({ name: '__heap_base', kind: 'global' }),
].map((e) => Object.freeze({ name: e.name, kind: e.kind, namespace: namespaceOf(e.name) })));

export const EXPECTED_EXPORT_COUNT_V5 = EXPECTED_EXPORTS_V5.length; // 242

export const ABI_PROFILES = Object.freeze({
  1: Object.freeze({
    abi: 1,
    abiVersion: 1,
    capabilities: 0x7e,
    knownCapabilities: 0x7e,
    exports: EXPECTED_EXPORTS,
    exportCount: EXPECTED_EXPORT_COUNT,
    functionCount: EXPECTED_EXPORTS.filter((entry) => entry.kind === 'function').length,
    optionalExports: Object.freeze([]),
    optionalExportCount: 0,
    exportsWithOptional: EXPECTED_EXPORTS,
    exportCountWithOptional: EXPECTED_EXPORT_COUNT,
    functionCountWithOptional: EXPECTED_EXPORTS.filter((entry) => entry.kind === 'function').length,
  }),
  2: Object.freeze({
    abi: 2,
    abiVersion: 2,
    capabilities: KNOWN_CAPABILITIES_V2,
    knownCapabilities: KNOWN_CAPABILITIES_V2,
    exports: EXPECTED_EXPORTS_V2,
    exportCount: EXPECTED_EXPORT_COUNT_V2,
    functionCount: EXPECTED_EXPORTS_V2.filter((entry) => entry.kind === 'function').length,
    optionalExports: Object.freeze([]),
    optionalExportCount: 0,
    exportsWithOptional: EXPECTED_EXPORTS_V2,
    exportCountWithOptional: EXPECTED_EXPORT_COUNT_V2,
    functionCountWithOptional: EXPECTED_EXPORTS_V2.filter((entry) => entry.kind === 'function').length,
  }),
  3: Object.freeze({
    abi: 3,
    abiVersion: 3,
    capabilities: KNOWN_CAPABILITIES_V3,
    knownCapabilities: KNOWN_CAPABILITIES_V3,
    exports: EXPECTED_EXPORTS_V3,
    exportCount: EXPECTED_EXPORT_COUNT_V3,
    functionCount: EXPECTED_EXPORTS_V3.filter((entry) => entry.kind === 'function').length,
    optionalExports: V3_OPTIONAL_EXPORT_GROUP,
    optionalExportCount: V3_OPTIONAL_EXPORT_GROUP.length,
    exportsWithOptional: EXPECTED_EXPORTS_V3_WITH_OPTIONAL,
    exportCountWithOptional: EXPECTED_EXPORT_COUNT_V3_WITH_OPTIONAL,
    functionCountWithOptional: EXPECTED_EXPORTS_V3_WITH_OPTIONAL
      .filter((entry) => entry.kind === 'function').length,
  }),
  4: Object.freeze({
    abi: 4,
    abiVersion: 4,
    capabilities: KNOWN_CAPABILITIES_V4,
    knownCapabilities: KNOWN_CAPABILITIES_V4,
    exports: EXPECTED_EXPORTS_V4,
    exportCount: EXPECTED_EXPORT_COUNT_V4,
    functionCount: EXPECTED_EXPORTS_V4.filter((entry) => entry.kind === 'function').length,
    optionalExports: Object.freeze([]),
    optionalExportCount: 0,
    exportsWithOptional: EXPECTED_EXPORTS_V4,
    exportCountWithOptional: EXPECTED_EXPORT_COUNT_V4,
    functionCountWithOptional: EXPECTED_EXPORTS_V4
      .filter((entry) => entry.kind === 'function').length,
  }),
  5: Object.freeze({
    abi: 5,
    abiVersion: 5,
    capabilities: KNOWN_CAPABILITIES_V5,
    knownCapabilities: KNOWN_CAPABILITIES_V5,
    exports: EXPECTED_EXPORTS_V5,
    exportCount: EXPECTED_EXPORT_COUNT_V5,
    functionCount: EXPECTED_EXPORTS_V5.filter((entry) => entry.kind === 'function').length,
    optionalExports: Object.freeze([]),
    optionalExportCount: 0,
    exportsWithOptional: EXPECTED_EXPORTS_V5,
    exportCountWithOptional: EXPECTED_EXPORT_COUNT_V5,
    functionCountWithOptional: EXPECTED_EXPORTS_V5
      .filter((entry) => entry.kind === 'function').length,
  }),
});

export function resolveAbiProfile(abi) {
  const key = abi === undefined || abi === null ? 1 : abi;
  if (key !== 1 && key !== 2 && key !== 3 && key !== 4 && key !== 5) {
    throw new TypeError(`abi 必须是 1、2、3、4 或 5，收到：${String(abi)}`);
  }
  return ABI_PROFILES[key];
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function summarizeBytes(originalBytes, compressedBytes) {
  if (!Number.isInteger(originalBytes) || originalBytes < 0) throw new RangeError('originalBytes 必须是非负整数');
  if (!Number.isInteger(compressedBytes) || compressedBytes < 0) throw new RangeError('compressedBytes 必须是非负整数');
  const savedBytes = originalBytes - compressedBytes;
  const ratio = originalBytes === 0 ? 0 : compressedBytes / originalBytes;
  return {
    originalBytes,
    compressedBytes,
    savedBytes,
    ratio: Math.round(ratio * 10000) / 10000,
    savedPercent: Math.round((1 - ratio) * 10000) / 100,
  };
}

// ---------------------------------------------------------------------------
// Expected-list handling (--expect-file and the built-in pin share this shape)
// ---------------------------------------------------------------------------

// Normalise a user/built-in expected list into frozen {name, kind|null,
// namespace} entries. Bare "name" entries leave kind=null (name-only match);
// "name:kind" pins the kind. Throws TypeError/Error on any malformed input
// (empty list, duplicates by name, unknown kind, non-string entries).
export function normalizeExpectedList(list, label = 'expected') {
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError(`${label} 必须是非空数组`);
  }
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    let name;
    let kind = null;
    if (typeof raw === 'string') {
      const colon = raw.lastIndexOf(':');
      // Only treat ":kind" as a suffix when it is a known kind word; export
      // names never contain ':' in practice, and treating any colon-tail as
      // a kind would misparse names like "a:b" — those fail closed below.
      if (colon > 0 && EXPORT_KIND_SET.has(raw.slice(colon + 1))) {
        name = raw.slice(0, colon);
        kind = raw.slice(colon + 1);
      } else if (colon >= 0) {
        throw new Error(`${label} 条目含未识别的 kind 后缀（仅支持 ${EXPORT_KIND_NAMES.join('|')}）：${raw}`);
      } else {
        name = raw;
      }
    } else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      name = raw.name;
      kind = raw.kind ?? null;
      if (kind !== null && !EXPORT_KIND_SET.has(kind)) {
        throw new Error(`${label} 条目 kind 必须是 ${EXPORT_KIND_NAMES.join('|')}：${JSON.stringify(raw)}`);
      }
    } else {
      throw new TypeError(`${label} 条目必须是字符串或 {name, kind} 对象：${String(raw)}`);
    }
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError(`${label} 条目 name 必须是非空字符串：${JSON.stringify(raw)}`);
    }
    if (seen.has(name)) throw new Error(`${label} 条目重复（按 name）：${name}`);
    seen.add(name);
    out.push(Object.freeze({ name, kind, namespace: namespaceOf(name) }));
  }
  return Object.freeze(out);
}

// Parse an --expect-file document: either a bare JSON array of entries, or
// { "exports": [...] }. Extra top-level fields are ignored so future schema
// revisions stay forward-compatible; the exports list itself is strict.
export function parseExpectFileDocument(doc, label = 'expect-file') {
  if (Array.isArray(doc)) return normalizeExpectedList(doc, label);
  if (doc !== null && typeof doc === 'object' && Array.isArray(doc.exports)) {
    return normalizeExpectedList(doc.exports, label);
  }
  throw new TypeError(`${label} 必须是条目数组或含 exports 数组的对象`);
}

// ---------------------------------------------------------------------------
// Hand-rolled wasm binary parser
// ---------------------------------------------------------------------------

class ParseFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function asBytes(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError('bytes 必须是 Buffer/Uint8Array');
}

class Reader {
  constructor(buf, start, end) {
    this.buf = buf;
    this.pos = start;
    this.end = end;
  }

  remaining() { return this.end - this.pos; }

  byte(what) {
    if (this.pos >= this.end) throw new ParseFailure('truncated', `unexpected end of wasm while reading ${what}`);
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }

  // Unsigned LEB128, wasm u32 semantics: at most 5 bytes, value fits u32.
  // Non-minimal encodings (leading zero groups) are accepted, matching the
  // in-place patch encodings this project already produces.
  uleb(what) {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 5; i += 1) {
      const b = this.byte(what);
      if (i === 4 && (b & 0xf0) !== 0) {
        throw new ParseFailure('leb-overflow', `${what}: LEB128 编码溢出 u32（第 5 字节高位非零）`);
      }
      value += (b & 0x7f) * (2 ** shift);
      if ((b & 0x80) === 0) return value;
      shift += 7;
    }
    throw new ParseFailure('leb-overflow', `${what}: LEB128 编码超过 5 字节`);
  }

  name(what) {
    const len = this.uleb(`${what} name length`);
    if (len > this.remaining()) {
      throw new ParseFailure('truncated', `${what}: 名称长度 ${len} 超出剩余 ${this.remaining()} 字节`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(slice);
    } catch {
      throw new ParseFailure('invalid-utf8', `${what}: 名称不是合法 UTF-8`);
    }
  }

  limits(what) {
    const flags = this.byte(`${what} limits flags`);
    const hasMax = (flags & 0x01) !== 0;
    const shared = (flags & 0x02) !== 0;
    const memory64 = (flags & 0x04) !== 0;
    if ((flags & 0xf8) !== 0) {
      throw new ParseFailure('invalid-limits', `${what}: limits flags 含保留位（flags=${flags}）`);
    }
    const min = this.uleb(`${what} limits min`);
    const max = hasMax ? this.uleb(`${what} limits max`) : null;
    return { flags, min, max, shared, memory64 };
  }

  done(what) {
    if (this.pos !== this.end) {
      throw new ParseFailure('section-trailing-bytes', `${what}: 节内剩余 ${this.remaining()} 字节未消费`);
    }
  }

  skipBytes(n, what) {
    if (n > this.remaining()) {
      throw new ParseFailure('truncated', `${what}: 需要 ${n} 字节，剩余仅 ${this.remaining()}`);
    }
    this.pos += n;
  }

  // Walk one signed LEB128 operand (<= 10 bytes) without decoding its
  // value; used for i32/i64.const immediates whose value the gate does
  // not need.
  slebToEnd(what) {
    for (let i = 0; i < 10; i += 1) {
      const b = this.byte(what);
      if ((b & 0x80) === 0) return;
    }
    throw new ParseFailure('leb-overflow', `${what}: signed LEB128 超过 10 字节`);
  }

  // Decode one s33 heap-type operand (ref.null and `(ref [null] ht)`):
  // an s33 fits in at most 5 bytes; negative values encode abstract heap
  // types (HEAP_NAME_BY_CODE), non-negative values are type indexes.
  // |value| <= 2^32, so the returned JS number is exact.
  heapTypeValue(what) {
    let value = 0n;
    let shift = 0n;
    for (let i = 0; i < 5; i += 1) {
      const b = this.byte(what);
      value |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if ((b & 0x80) === 0) {
        if (i === 4) {
          // 5th byte carries 4 value bits + the sign bit in bit 4; bits
          // 5-6 must be sign copies (masked nibble 0x00 or 0x70).
          const top = b & 0x70;
          if (top !== 0x00 && top !== 0x70) {
            throw new ParseFailure('leb-overflow', `${what}: s33 编码第 5 字节溢出`);
          }
        }
        if ((b & 0x40) !== 0) value -= 1n << shift;
        return Number(value);
      }
    }
    throw new ParseFailure('leb-overflow', `${what}: s33 编码超过 5 字节`);
  }
}

function parseImportSection(r, out) {
  const count = r.uleb('import count');
  for (let i = 0; i < count; i += 1) {
    const moduleName = r.name(`import[${i}] module`);
    const name = r.name(`import[${i}] name`);
    const kindCode = r.byte(`import[${i}] kind`);
    const kind = EXPORT_KIND_NAMES[kindCode];
    if (kind === undefined) {
      throw new ParseFailure('invalid-import-kind', `import[${i}] ${moduleName}.${name}: 未知 kind code ${kindCode}`);
    }
    const entry = { module: moduleName, name, kind };
    if (kind === 'function') {
      entry.typeIndex = r.uleb(`import[${i}] type index`);
    } else if (kind === 'table') {
      entry.elementType = r.byte(`import[${i}] element type`);
      entry.limits = r.limits(`import[${i}] ${moduleName}.${name}`);
    } else if (kind === 'memory') {
      entry.limits = r.limits(`import[${i}] ${moduleName}.${name}`);
      out.memories.push({ imported: true, module: moduleName, name, ...entry.limits });
    } else if (kind === 'global') {
      const globalType = readValType(r, `import[${i}] ${moduleName}.${name}`);
      const mutableByte = r.byte(`import[${i}] global mutability`);
      if (mutableByte !== 0x00 && mutableByte !== 0x01) {
        throw new ParseFailure('invalid-global-mutability', `import[${i}] ${moduleName}.${name}: mutability 字节必须是 0x00/0x01，收到 0x${mutableByte.toString(16)}`);
      }
      entry.globalType = globalType;
      entry.mutable = mutableByte === 0x01;
      // Record the imported global in index-space order so defined-global
      // inits can range-check and type-check global.get on it. A declared
      // `(ref [null] ht)` heap index outside the type space is recorded
      // for the structure check (the type section precedes imports in
      // canonical order; on a failed parse validation is skipped anyway).
      const globalIndex = out.globalTypes.length;
      if (globalType.kind === 'ref' && typeof globalType.heap === 'number') {
        const typeSpaceSize = out.typeCount ?? 0;
        if (globalType.heap >= typeSpaceSize) {
          out.globalTypeErrors.push({ global: globalIndex, heapIndex: globalType.heap, spaceSize: typeSpaceSize });
        }
      }
      out.globalTypes.push({ type: globalType, mutable: entry.mutable, imported: true });
    }
    out.imports.push(entry);
  }
  r.done('import section');
}

function parseMemorySection(r, out) {
  const count = r.uleb('memory count');
  for (let i = 0; i < count; i += 1) {
    out.memories.push({ imported: false, ...r.limits(`memory[${i}]`) });
  }
  r.done('memory section');
  out.counts.defined.memory = count;
}

// Count-only parses of the sections that define the remaining index
// spaces (function/table). Function BODIES are not walked: the function
// section contributes its count and type indexes, and the code section
// (parseCodeSection) checks the body count and bounds by size (limitation
// L1 in the file header). Type indexes are recorded so they can be
// range-checked against the type-section count, and the combined
// function-space type list (imported first) feeds the global-init
// ref.func check.
function parseFunctionSection(r, out) {
  const count = r.uleb('function count');
  const typeIndexes = [];
  for (let i = 0; i < count; i += 1) {
    typeIndexes.push(r.uleb(`function[${i}] type index`));
  }
  r.done('function section');
  out.counts.defined.function = count;
  out.functionTypeIndexes = typeIndexes;
  out.functionTypes = [
    ...out.imports.filter((imp) => imp.kind === 'function').map((imp) => imp.typeIndex),
    ...typeIndexes,
  ];
}

function parseTableSection(r, out) {
  const count = r.uleb('table count');
  for (let i = 0; i < count; i += 1) {
    const elemByte = r.byte(`table[${i}] element type`);
    if (elemByte !== 0x70 && elemByte !== 0x6f) {
      throw new ParseFailure('invalid-table-elemtype', `table[${i}]: 未知元素类型字节 0x${elemByte.toString(16)}`);
    }
    r.limits(`table[${i}]`);
  }
  r.done('table section');
  out.counts.defined.table = count;
}

// --- global / const-expression value typing (M111-r3) ---------------------
//
// Value-type model used by the global section and its init-expression
// walker. Deliberately small: it covers exactly the const forms the walker
// accepts and nothing else.
//   {kind:'num', name:'i32'|'i64'|'f32'|'f64'|'v128'}
//   {kind:'ref', nullable, heap}  heap = abstract heap name | type index >= 0
// Produced ref.null types are always nullable; ref.func produces
// (ref <funcTypeIndex>) (non-nullable). Indexed heap types are assumed to
// be function types because the type section entries are not walked
// (limitation L2 in the file header).
//
// Checks performed while walking the global section (surfaced as coded
// structure failures on a clean parse):
//   * declared `(ref [null] ht)` heap index must be < type-space size;
//   * global.get must name an already-declared global (imported or an
//     earlier defined global) that is immutable;
//   * ref.func index must be inside the function index space; ref.null
//     with a non-negative heap type must name an in-range type index and
//     ref.null with a negative heap type must be a known abstract heap
//     type;
//   * the produced value type must be assignable to the declared global
//     type for every const form the walker accepts.
// All tables below are pinned against WebAssembly.Module (Node v24) in
// test/air-core-gate/core-gate-r3.test.mjs.

const NUMERIC_VALUE_TYPE_NAMES = new Map([
  [0x7f, 'i32'], [0x7e, 'i64'], [0x7d, 'f32'], [0x7c, 'f64'], [0x7b, 'v128'],
]);

// Negative s33 heap-type encodings -> abstract heap type names.
const HEAP_NAME_BY_CODE = new Map([
  [-23, 'exn'], [-22, 'array'], [-21, 'struct'], [-20, 'i31'],
  [-19, 'eq'], [-18, 'any'], [-17, 'extern'], [-16, 'func'],
  [-15, 'none'], [-14, 'noextern'], [-13, 'nofunc'], [-12, 'noexn'],
]);

// Single-byte valtypes that abbreviate the nullable reference type
// `(ref null ht)`.
const REF_VALUE_TYPE_ABBREV = new Map([
  [0x69, { heap: 'exn', nullable: true }],
  [0x6a, { heap: 'array', nullable: true }],
  [0x6b, { heap: 'struct', nullable: true }],
  [0x6c, { heap: 'i31', nullable: true }],
  [0x6d, { heap: 'eq', nullable: true }],
  [0x6e, { heap: 'any', nullable: true }],
  [0x6f, { heap: 'extern', nullable: true }],
  [0x70, { heap: 'func', nullable: true }],
  [0x71, { heap: 'none', nullable: true }],
  [0x72, { heap: 'noextern', nullable: true }],
  [0x73, { heap: 'nofunc', nullable: true }],
  [0x74, { heap: 'noexn', nullable: true }],
]);

// Abstract heap-subtyping relation: produced heap name -> declared heap
// names it is a subtype of. `none/noextern/nofunc/noexn` are the bottom
// types of the internal/extern/func/exn hierarchies; `array/struct/i31`
// sit under `eq` under `any`. The families are mutually disjoint.
const HEAP_SUPERTYPES = {
  exn: ['exn'],
  array: ['array', 'eq', 'any'],
  struct: ['struct', 'eq', 'any'],
  i31: ['i31', 'eq', 'any'],
  eq: ['eq', 'any'],
  any: ['any'],
  extern: ['extern'],
  func: ['func'],
  none: ['none', 'i31', 'struct', 'array', 'eq', 'any'],
  noextern: ['noextern', 'extern'],
  nofunc: ['nofunc', 'func'],
  noexn: ['noexn', 'exn'],
};

function heapSubtypeOf(producedHeap, declaredHeap) {
  if (typeof producedHeap === 'number') {
    // Concrete heap type: assumed function type (L2).
    if (declaredHeap === 'func') return true;
    return typeof declaredHeap === 'number' && declaredHeap === producedHeap;
  }
  if (typeof declaredHeap === 'number') return false;
  const supers = HEAP_SUPERTYPES[producedHeap];
  return supers !== undefined && supers.includes(declaredHeap);
}

function valueTypeAssignable(declared, produced) {
  if (declared === null || declared === undefined) return false;
  if (produced === null || produced === undefined) return false;
  if (declared.kind === 'num') {
    return produced.kind === 'num' && produced.name === declared.name;
  }
  if (produced.kind !== 'ref') return false;
  if (produced.nullable && !declared.nullable) return false;
  return heapSubtypeOf(produced.heap, declared.heap);
}

function valueTypeDisplay(t) {
  if (t === null || t === undefined) return 'invalid';
  if (t.kind === 'num') return t.name;
  if (t.kind === 'ref') {
    const heap = typeof t.heap === 'number' ? `type[${t.heap}]` : t.heap;
    return t.nullable ? `(ref null ${heap})` : `(ref ${heap})`;
  }
  return 'unknown';
}

// Read one valtype from the stream. Unknown bytes and unknown negative
// heap-type codes fail closed as a parse error (invalid-global-type); a
// non-negative heap index is returned as-is and range-checked by the
// caller against the type-space size.
function readValType(r, what) {
  const byte = r.byte(`${what} valtype`);
  const num = NUMERIC_VALUE_TYPE_NAMES.get(byte);
  if (num !== undefined) return { kind: 'num', name: num };
  const abbrev = REF_VALUE_TYPE_ABBREV.get(byte);
  if (abbrev !== undefined) return { kind: 'ref', nullable: abbrev.nullable, heap: abbrev.heap };
  if (byte === 0x63 || byte === 0x64) {
    const heapValue = r.heapTypeValue(`${what} heap type`);
    if (heapValue < 0) {
      const heapName = HEAP_NAME_BY_CODE.get(heapValue);
      if (heapName === undefined) {
        throw new ParseFailure('invalid-global-type', `${what}: 未知 abstract heap type ${heapValue}`);
      }
      return { kind: 'ref', nullable: byte === 0x63, heap: heapName };
    }
    return { kind: 'ref', nullable: byte === 0x63, heap: heapValue };
  }
  throw new ParseFailure('invalid-global-type', `${what}: 未知 valtype 字节 0x${byte.toString(16)}`);
}

function currentFunctionTypes(out) {
  if (out.functionTypes !== null) return out.functionTypes;
  return out.imports.filter((imp) => imp.kind === 'function').map((imp) => imp.typeIndex);
}

function parseGlobalSection(r, out) {
  const count = r.uleb('global count');
  for (let i = 0; i < count; i += 1) {
    const declared = readValType(r, `global[${i}]`);
    // Declared `(ref [null] ht)` heap index must be inside the type space
    // (absent type section on a clean parse means 0 types).
    if (declared.kind === 'ref' && typeof declared.heap === 'number') {
      const typeSpaceSize = out.typeCount ?? 0;
      if (declared.heap >= typeSpaceSize) {
        out.globalTypeErrors.push({ global: i, heapIndex: declared.heap, spaceSize: typeSpaceSize });
      }
    }
    const mutability = r.byte(`global[${i}] mutability`);
    if (mutability !== 0x00 && mutability !== 0x01) {
      throw new ParseFailure('invalid-global-mutability', `global[${i}]: mutability 字节必须是 0x00/0x01，收到 0x${mutability.toString(16)}`);
    }
    // Type stack of the init expression (the platform requires exactly one
    // result value). Extended-const add/sub/mul pop two operands and push
    // one, so a real bounded stack tracks underflow and mixed operands.
    const stack = [];
    // init expression: constant instructions terminated by `end` (0x0b).
    // Covers the single-value const forms (*.const, global.get, ref.null,
    // ref.func), the extended-const integer arithmetic the platform accepts
    // in constant expressions (i32/i64 add/sub/mul only -- f32/f64
    // arithmetic and all other operators are rejected by the platform in
    // const context, verified against WebAssembly.Module), and v128.const
    // (0xfd-prefixed: u32 lane-subopcode 12 + 16 payload bytes). Any other
    // opcode fails closed as unsupported-global-init rather than risking a
    // long-skip desync past `end` (limitation L4).
    let terminated = false;
    while (r.remaining() > 0) {
      const op = r.byte(`global[${i}] init opcode`);
      if (op === 0x0b) { terminated = true; break; }
      if (op === 0x41) { r.slebToEnd(`global[${i}] i32.const operand`); stack.push({ kind: 'num', name: 'i32' }); }
      else if (op === 0x42) { r.slebToEnd(`global[${i}] i64.const operand`); stack.push({ kind: 'num', name: 'i64' }); }
      else if (op === 0x43) { r.skipBytes(4, `global[${i}] f32.const operand`); stack.push({ kind: 'num', name: 'f32' }); }
      else if (op === 0x44) { r.skipBytes(8, `global[${i}] f64.const operand`); stack.push({ kind: 'num', name: 'f64' }); }
      else if (op === 0x23) {
        const gi = r.uleb(`global[${i}] global.get index`);
        // Only globals declared before this one (imports first) are in
        // scope; out.globalTypes holds imports + earlier defined globals.
        const spaceSize = out.globalTypes.length;
        if (!(gi >= 0 && gi < spaceSize)) {
          out.globalInitOperandErrors.push({ global: i, op: 'global.get', index: gi, spaceSize });
          stack.push(null);
        } else {
          const target = out.globalTypes[gi];
          if (target.mutable) {
            out.globalInitOperandErrors.push({ global: i, op: 'global.get-mutable', index: gi, spaceSize });
          }
          stack.push(target.type);
        }
      } else if (op === 0xd0) {
        const heapValue = r.heapTypeValue(`global[${i}] ref.null heap type`);
        if (heapValue >= 0) {
          const typeSpaceSize = out.typeCount ?? 0;
          if (heapValue >= typeSpaceSize) {
            out.globalInitOperandErrors.push({ global: i, op: 'ref.null', index: heapValue, spaceSize: typeSpaceSize });
          }
          stack.push({ kind: 'ref', nullable: true, heap: heapValue });
        } else {
          const heapName = HEAP_NAME_BY_CODE.get(heapValue);
          if (heapName === undefined) {
            out.globalInitOperandErrors.push({ global: i, op: 'ref.null', index: heapValue, spaceSize: 0 });
            stack.push(null);
          } else {
            stack.push({ kind: 'ref', nullable: true, heap: heapName });
          }
        }
      } else if (op === 0xd2) {
        const fi = r.uleb(`global[${i}] ref.func index`);
        const funcTypes = currentFunctionTypes(out);
        if (!(fi >= 0 && fi < funcTypes.length)) {
          out.globalInitOperandErrors.push({ global: i, op: 'ref.func', index: fi, spaceSize: funcTypes.length });
          stack.push(null);
        } else {
          stack.push({ kind: 'ref', nullable: false, heap: funcTypes[fi] });
        }
      } else if (op === 0x6a || op === 0x6b || op === 0x6c || op === 0x7c || op === 0x7d || op === 0x7e) {
        // extended-const: i32.add/sub/mul (0x6a/6b/6c), i64.add/sub/mul
        // (0x7c/7d/7e). Both operands must be the operator's numeric type;
        // the result is that type. Underflow or an operand mix records a
        // mismatch immediately (the platform rejects those inits).
        const want = op <= 0x6c ? 'i32' : 'i64';
        const b = stack.pop();
        const a = stack.pop();
        const okOperand = (t) => t !== null && t !== undefined && t.kind === 'num' && t.name === want;
        if (!okOperand(a) || !okOperand(b)) {
          out.globalInitTypeMismatches.push({
            global: i,
            declared: valueTypeDisplay(declared),
            produced: `${valueTypeDisplay(a)},${valueTypeDisplay(b)}`,
          });
        }
        stack.push({ kind: 'num', name: want });
      } else if (op === 0xfd) {
        const lane = r.uleb(`global[${i}] v128.const lane subopcode`);
        if (lane !== 12) {
          throw new ParseFailure('unsupported-global-init', `global[${i}]: init 表达式含未支持的 0xfd 子操作码 ${lane}（仅 v128.const=12 合法于常量表达式）`);
        }
        r.skipBytes(16, `global[${i}] v128.const payload`);
        stack.push({ kind: 'num', name: 'v128' });
      } else {
        throw new ParseFailure('unsupported-global-init', `global[${i}]: init 表达式含未支持的操作码 0x${op.toString(16)}`);
      }
    }
    if (!terminated) {
      throw new ParseFailure('truncated', `global[${i}]: init 表达式提前结束，未见 end`);
    }
    // Declared-vs-produced agreement (a wrong result count is a mismatch
    // too). A null produced value means an operand error was already
    // recorded above, so it is not double-reported.
    if (stack.length !== 1) {
      out.globalInitTypeMismatches.push({
        global: i,
        declared: valueTypeDisplay(declared),
        produced: stack.length === 0 ? 'empty' : stack.map((t) => valueTypeDisplay(t)).join(','),
      });
    } else if (stack[0] !== null && !valueTypeAssignable(declared, stack[0])) {
      out.globalInitTypeMismatches.push({
        global: i,
        declared: valueTypeDisplay(declared),
        produced: valueTypeDisplay(stack[0]),
      });
    }
    out.globalTypes.push({ type: declared, mutable: mutability === 0x01, imported: false });
  }
  r.done('global section');
  out.counts.defined.global = count;
}

// Code section: body count and bounds only. Body bytecode is skipped by
// its declared size (limitation L1), so a size-0 body or a body running
// past the section fails closed here.
function parseCodeSection(r, out) {
  const count = r.uleb('code count');
  for (let i = 0; i < count; i += 1) {
    const size = r.uleb(`code[${i}] body size`);
    if (size === 0) {
      throw new ParseFailure('invalid-code-body', `code[${i}]: 函数体长度不得为 0`);
    }
    r.skipBytes(size, `code[${i}] body`);
  }
  r.done('code section');
  out.codeCount = count;
}

// Start section: the function index is range-checked against the function
// index space on a clean parse; the target's `() -> ()` signature is not
// walked (limitation L2).
function parseStartSection(r, out) {
  out.startFunctionIndex = r.uleb('start function index');
  r.done('start section');
}

function parseExportSection(r, out) {
  const count = r.uleb('export count');
  for (let i = 0; i < count; i += 1) {
    const name = r.name(`export[${i}]`);
    const kindCode = r.byte(`export[${i}] ${name} kind`);
    const kind = EXPORT_KIND_NAMES[kindCode];
    if (kind === undefined) {
      throw new ParseFailure('invalid-export-kind', `export[${i}] ${name}: 未知 kind code ${kindCode}`);
    }
    const index = r.uleb(`export[${i}] ${name} index`);
    out.exports.push({ name, kind, index });
  }
  r.done('export section');
}

// Parse a wasm binary. Never throws on malformed binary content (only on a
// non-bytes argument): problems are reported in `errors` as {code, message}
// and whichever fields were decoded before the failure are retained.
export function parseWasm(bytesInput) {
  const buf = asBytes(bytesInput);
  const out = {
    header: { magicOk: false, version: null, versionOk: false },
    sections: [],
    imports: [],
    memories: [],
    exports: [],
    errors: [],
    // Index-space totals actually measured by the parser:
    //   defined counts come from the count vectors of sections
    //   3/4/5/6; null while a section never parsed. On a CLEAN parse an
    //   absent section provably means defined = 0, so validation treats
    //   null as 0 in that case (P1-A); on a failed parsevalidation is
    //   skipped because counts are unknown (the `parse` check fails
    //   closed meanwhile).
    //   imported counts come from the fully decoded import entries.
    counts: {
      imported: { function: 0, table: 0, memory: 0, global: 0 },
      defined: { function: null, table: null, memory: null, global: null },
    },
    // Defined-function type indexes (section 3 entries, in order) and the
    // type-section count, for the type-index range check. Both stay null
    // until their section has been read; an absent type section on a clean
    // parse means typeCount = 0.
    functionTypeIndexes: null,
    typeCount: null,
    // Combined function-space type indexes (imported first, then defined);
    // null until a function section parses, in which case
    // currentFunctionTypes derives the imported-only list.
    functionTypes: null,
    // Code-section body count and start-section function index (null while
    // their sections never parsed; on a clean parse an absent section
    // means count 0 / no start).
    codeCount: null,
    startFunctionIndex: null,
    // Globals declared so far in index-space order (imports first, then
    // earlier defined globals): {type, mutable, imported}. Imported globals
    // are appended by parseImportSection, defined ones by
    // parseGlobalSection after their init validates.
    globalTypes: [],
    // Structure validation results (recorded during/after a clean parse;
    // empty on well-formed modules).
    codeCountErrors: [],
    startIndexErrors: [],
    globalTypeErrors: [],
    globalInitOperandErrors: [],
    globalInitTypeMismatches: [],
    // Import entries whose type index falls outside the type space
    // ({module, name, typeIndex, spaceSize}); only computed on clean parse.
    importTypeIndexErrors: [],
    // Canonical section-order violations (empty on well-formed input).
    sectionOrderErrors: [],
    // Export entries whose index falls outside its index space
    // ({name, kind, index, spaceSize}); only computed on a clean parse,
    // where an absent defining section counts as defined = 0.
    // Defined functions whose type index falls outside the type space
    // ({index, name, typeIndex, spaceSize, kind:'function'}); only
    // computed on a clean parse.
    exportIndexErrors: [],
  };
  const fail = (code, message) => { out.errors.push({ code, message }); };

  if (buf.length < 8) {
    fail('truncated-header', `wasm 头不足 8 字节（实际 ${buf.length}）`);
    return out;
  }
  out.header.magicOk = WASM_MAGIC.every((b, i) => buf[i] === b);
  if (!out.header.magicOk) fail('bad-magic', '缺少 \\0asm magic');
  out.header.version = buf.readUInt32LE(4);
  out.header.versionOk = out.header.version === WASM_VERSION;
  if (!out.header.versionOk) {
    fail('bad-version', `wasm version 必须是 ${WASM_VERSION}，收到 ${out.header.version}`);
  }
  if (!out.header.magicOk || !out.header.versionOk) return out;

  const seenSingleton = new Set();
  // Canonical rank: datacount (12) sits between element (9) and code (10)
  // in the spec grammar, so raw-id monotonicity would false-positive on
  // legal 9,12,10,11 modules. Custom sections (0) may appear anywhere.
  const SECTION_RANK = new Map([
    [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6],
    [7, 7], [8, 8], [9, 9], [12, 10], [10, 11], [11, 12],
  ]);
  let lastRank = 0;
  let lastSectionLabel = 'header';
  const sectionOrder = (id) => {
    if (id === 0) return;
    const rank = SECTION_RANK.get(id);
    if (rank <= lastRank) {
      out.sectionOrderErrors.push({
        code: 'section-order',
        message: `section ${id} (${SECTION_NAMES.get(id)}) 出现在 ${lastSectionLabel} 之后，违反规范节序（非 custom 节必须按 type/import/function/table/memory/global/export/start/element/datacount/code/data 顺序）`,
      });
      return;
    }
    lastRank = rank;
    lastSectionLabel = `section ${id} (${SECTION_NAMES.get(id)})`;
  };
  let pos = 8;
  try {
    while (pos < buf.length) {
      const r = new Reader(buf, pos, buf.length);
      const id = r.uleb('section id');
      const size = r.uleb(`section ${id} size`);
      if (!SECTION_NAMES.has(id)) {
        throw new ParseFailure('unknown-section', `未知 section id ${id}`);
      }
      if (size > r.remaining()) {
        throw new ParseFailure(
          'truncated-section',
          `section ${id} (${SECTION_NAMES.get(id)}) 声明 ${size} 字节，剩余仅 ${r.remaining()} 字节`,
        );
      }
      const sectionEnd = r.pos + size;
      out.sections.push({ id, name: SECTION_NAMES.get(id), size });
      sectionOrder(id);
      if (id !== 0) {
        if (seenSingleton.has(id)) {
          throw new ParseFailure('duplicate-section', `section ${id} (${SECTION_NAMES.get(id)}) 重复出现`);
        }
        seenSingleton.add(id);
      }
      const sr = new Reader(buf, r.pos, sectionEnd);
      if (id === 1) {
        // Count-only type-section read: only the entry count matters for
        // the function/import type-index and declared-ref-heap-index range
        // checks, so the functypes themselves are not walked (limitation
        // L2 in the file header). The section is not required to be
        // consumed here; `done` is deliberately not enforced.
        out.typeCount = sr.uleb('type count');
      }
      else if (id === 2) parseImportSection(sr, out);
      else if (id === 3) parseFunctionSection(sr, out);
      else if (id === 4) parseTableSection(sr, out);
      else if (id === 5) parseMemorySection(sr, out);
      else if (id === 6) parseGlobalSection(sr, out);
      else if (id === 7) parseExportSection(sr, out);
      else if (id === 8) parseStartSection(sr, out);
      else if (id === 10) parseCodeSection(sr, out);
      pos = sectionEnd;
    }
  } catch (err) {
    if (err instanceof ParseFailure) fail(err.code, err.message);
    else throw err;
  }

  // Imported index-space sizes: only the fully decoded import entries
  // count, so a truncated import section can never shrink the space and
  // fabricate a spurious out-of-range (the `parse` check fails meanwhile).
  for (const imp of out.imports) out.counts.imported[imp.kind] += 1;

  // Export-index validation: a structural rejection the platform loader
  // also makes (scope of static checks vs. loader checks is listed in the
  // file header). Only computed on a CLEAN parse: then an
  // absent defining section provably means defined = 0, so validation
  // runs against imported + 0 for that kind instead of being skipped
  // (P1-A: a 112-export module with no function/global section at all is
  // rejected by every engine and must fail closed here). On a failed
  // parse the counts are unknown, so validation is skipped and the
  // `parse` check already fails closed meanwhile. Note datacount (12) is
  // legal both before element (9) and after code (10), and its position
  // relative to those does not affect any index space -- section-order
  // is intentionally not a hard parse error, it is a gate failure.
  if (out.errors.length === 0) {
    const spaces = {
      function: out.counts.imported.function + (out.counts.defined.function ?? 0),
      table: out.counts.imported.table + (out.counts.defined.table ?? 0),
      memory: out.counts.imported.memory + (out.counts.defined.memory ?? 0),
      global: out.counts.imported.global + (out.counts.defined.global ?? 0),
    };
    for (const e of out.exports) {
      const spaceSize = spaces[e.kind];
      if (!(e.index >= 0 && e.index < spaceSize)) {
        out.exportIndexErrors.push({ name: e.name, kind: e.kind, index: e.index, spaceSize });
      }
    }
    // Function type-index validation: every defined (and imported)
    // function's type index must fall inside the type space. An absent
    // type section on a clean parse means typeCount = 0. Defined
    // violations are appended to exportIndexErrors ({name: null,
    // kind:'function', index: defined position, typeIndex, spaceSize})
    // so the existing `export-index-out-of-range` failure/summary covers
    // them deterministically; imported violations go to
    // importTypeIndexErrors (the module already fails the zero-import
    // check, this pins the divergence from the platform in both
    // directions).
    const typeSpaceSize = out.typeCount ?? 0;
    if (out.functionTypeIndexes !== null) {
      for (let i = 0; i < out.functionTypeIndexes.length; i += 1) {
        const typeIndex = out.functionTypeIndexes[i];
        if (!(typeIndex >= 0 && typeIndex < typeSpaceSize)) {
          out.exportIndexErrors.push({
            name: null, kind: 'function', index: i, typeIndex, spaceSize: typeSpaceSize,
          });
        }
      }
    }
    for (const imp of out.imports) {
      if (imp.kind !== 'function') continue;
      if (!(imp.typeIndex >= 0 && imp.typeIndex < typeSpaceSize)) {
        out.importTypeIndexErrors.push({
          module: imp.module, name: imp.name, typeIndex: imp.typeIndex, spaceSize: typeSpaceSize,
        });
      }
    }
    // Function-section count must equal code-section count (an absent
    // section counts as 0): the loader rejects any mismatch even though
    // body bytecode itself is not walked (L1).
    const functionCount = out.counts.defined.function ?? 0;
    const codeCount = out.codeCount ?? 0;
    if (functionCount !== codeCount) {
      out.codeCountErrors.push({ functionCount, codeCount });
    }
    // Start-section function index must fall inside the function index
    // space (imported + defined).
    if (out.startFunctionIndex !== null &&
        !(out.startFunctionIndex >= 0 && out.startFunctionIndex < spaces.function)) {
      out.startIndexErrors.push({ index: out.startFunctionIndex, spaceSize: spaces.function });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Brotil twin evaluation (bytes-level; caller supplies the twin bytes)
// ---------------------------------------------------------------------------

function evaluateBrTwin({ mode, label, twinBytes, originalBytes }) {
  const base = {
    mode,
    label: label ?? null,
    status: 'disabled',
    bytes: null,
    sha256: null,
    originalBytes: null,
    compressedBytes: null,
    savedBytes: null,
    ratio: null,
    savedPercent: null,
    roundTripOk: false,
    decompressedBytes: null,
  };
  if (mode === 'off') return { twin: base, ok: true, failures: [] };
  if (twinBytes === undefined || twinBytes === null) {
    if (mode === 'required') {
      return {
        twin: { ...base, status: 'missing-required' },
        ok: false,
        failures: [{ code: 'br-twin-missing', message: '要求的 .wasm.br twin 不存在' }],
      };
    }
    return { twin: { ...base, status: 'absent' }, ok: true, failures: [] };
  }
  const twin = asBytes(twinBytes);
  const summary = summarizeBytes(originalBytes.length, twin.length);
  let decompressed;
  try {
    decompressed = brotliDecompressSync(twin);
  } catch (err) {
    return {
      twin: { ...base, status: 'decompress-failed', bytes: twin.length, sha256: sha256Hex(twin), ...summary },
      ok: false,
      failures: [{ code: 'br-decompress-failed', message: `brotli 解压 twin 失败：${err.message}` }],
    };
  }
  const roundTripOk =
    decompressed.length === originalBytes.length && sha256Hex(decompressed) === sha256Hex(originalBytes);
  return {
    twin: {
      ...base,
      status: roundTripOk ? 'ok' : 'mismatch',
      bytes: twin.length,
      sha256: sha256Hex(twin),
      ...summary,
      roundTripOk,
      decompressedBytes: decompressed.length,
    },
    ok: roundTripOk,
    failures: roundTripOk ? [] : [{
      code: 'br-roundtrip-mismatch',
      message: `twin 解压结果与原始 wasm 不一致（解压 ${decompressed.length}B / 原始 ${originalBytes.length}B）`,
    }],
  };
}

// ---------------------------------------------------------------------------
// Gate evaluation
// ---------------------------------------------------------------------------

function compareExports(actual, expected) {
  const actualByName = new Map();
  const duplicates = [];
  for (const e of actual) {
    if (actualByName.has(e.name)) duplicates.push(e.name);
    else actualByName.set(e.name, e);
  }
  const expectedByName = new Map(expected.map((e) => [e.name, e]));
  const missing = [];
  const kindMismatches = [];
  for (const exp of expected) {
    const act = actualByName.get(exp.name);
    if (!act) { missing.push(exp.name); continue; }
    if (exp.kind !== null && act.kind !== exp.kind) {
      kindMismatches.push({ name: exp.name, expected: exp.kind, actual: act.kind });
    }
  }
  const extra = [...actualByName.keys()].filter((n) => !expectedByName.has(n)).sort();
  missing.sort();
  duplicates.sort();
  kindMismatches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const namespaces = {};
  for (const exp of expected) {
    const ns = namespaces[exp.namespace] ??= { expected: 0, present: 0 };
    ns.expected += 1;
    if (actualByName.has(exp.name)) ns.present += 1;
  }
  const sortedNamespaces = {};
  for (const key of Object.keys(namespaces).sort()) sortedNamespaces[key] = namespaces[key];

  return {
    expectedCount: expected.length,
    actualCount: actual.length,
    uniqueActualCount: actualByName.size,
    missing,
    extra,
    kindMismatches,
    duplicates,
    namespaces: sortedNamespaces,
  };
}

async function runAbiProbe(bytes, parsedExports, profile) {
  const probe = { status: 'skipped', abiVersion: null, capabilities: null, error: null };
  const byName = new Map(parsedExports.map((e) => [e.name, e]));
  for (const requiredName of ['air_core_abi_version', 'air_core_capabilities']) {
    const entry = byName.get(requiredName);
    if (!entry || entry.kind !== 'function') {
      probe.status = 'missing-export';
      probe.error = `${requiredName} 未作为 function 导出，探针无法执行`;
      return probe;
    }
  }
  try {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const abiVersion = instance.exports.air_core_abi_version();
    const capabilities = instance.exports.air_core_capabilities();
    if (!Number.isSafeInteger(abiVersion) || abiVersion < 0 ||
        !Number.isSafeInteger(capabilities) || capabilities < 0) {
      probe.status = 'invalid-return';
      probe.error = `air_core_* 返回值必须是 非负安全整数，收到 abiVersion=${String(abiVersion)} capabilities=${String(capabilities)}`;
      return probe;
    }
    probe.abiVersion = abiVersion;
    probe.capabilities = capabilities;
    if (abiVersion !== profile.abiVersion) {
      probe.status = 'abi-mismatch';
      probe.error = `air_core_abi_version()=${abiVersion}，期望 ABI v${profile.abi} 的 ${profile.abiVersion}`;
      return probe;
    }
    if (capabilities !== profile.capabilities) {
      probe.status = 'abi-mismatch';
      probe.error = `air_core_capabilities()=${capabilities} (0x${capabilities.toString(16)})，期望 ABI v${profile.abi} 的 ${profile.capabilities} (0x${profile.capabilities.toString(16)})`;
      return probe;
    }
    if ((capabilities & 0x01) !== 0 || (capabilities & ~profile.knownCapabilities) !== 0) {
      probe.status = 'abi-mismatch';
      probe.error = `air_core_capabilities()=${capabilities} 超出 ABI v${profile.abi} 已知掩码 0x${profile.knownCapabilities.toString(16)} 或设置了保留位 0`;
      return probe;
    }
    probe.status = 'ok';
    return probe;
  } catch (err) {
    probe.status = 'instantiate-failed';
    probe.error = err.message;
    return probe;
  }
}

// Evaluate the full gate. Options:
//   abi        core ABI profile: 1 (default, 112 exports / abi 1 / caps 0x7e),
//              2 (159 exports / abi 2 / caps 0xffe), 3 (base 175 exports /
//              172 functions, optional content-info group +3 -> 178 exports
//              allowed, abi 3 / caps 0x1ffe) or 4 (196 exports = 193
//              functions + 3 linker, exact single surface, abi 4 / caps
//              0x7ffe); selects the default expected export table and the ABI
//              probe expectations
//   expected   normalized expected list (default: profile's pinned table)
//   inputLabel short label stored in the report (default 'input.wasm')
//   brMode     'auto' | 'required' | 'off' (default 'auto')
//   brBytes    twin bytes, or undefined when the twin is absent
//   brLabel    short label for the twin (default derived from inputLabel)
//   probeAbi   when true, instantiate and call air_core_* (default false)
// Never throws on malformed wasm/twin bytes; throws TypeError only on
// API misuse (bad option types, un-normalised expected entries).
export async function evaluateCoreGate(bytesInput, options = {}) {
  const bytes = asBytes(bytesInput);
  const profile = resolveAbiProfile(options.abi);
  // Accept either raw entries (strings / {name, kind?} objects) or an
  // already-normalised list; always re-normalise so API misuse (duplicates,
  // bad kinds, non-object entries) fails loudly instead of passing vacuously.
  const hasCustomExpected = options.expected !== undefined && options.expected !== null;
  const rawExpected = hasCustomExpected ? options.expected : profile.exports;
  if (!Array.isArray(rawExpected)) {
    throw new TypeError('evaluateCoreGate expected 必须是数组（字符串或 {name, kind} 条目）');
  }
  const expected = normalizeExpectedList(
    rawExpected.map((e) => {
      if (typeof e === 'string') return e;
      if (e !== null && typeof e === 'object' && !Array.isArray(e)) {
        return e.kind ? { name: e.name, kind: e.kind } : { name: e.name };
      }
      return e; // let normalizeExpectedList produce the precise error
    }),
    'evaluateCoreGate expected',
  );
  const brMode = options.brMode ?? 'auto';
  if (!['auto', 'required', 'off'].includes(brMode)) {
    throw new TypeError(`brMode 必须是 auto|required|off，收到：${String(brMode)}`);
  }
  const inputLabel = options.inputLabel ?? 'input.wasm';
  const brLabel = options.brLabel ?? `${inputLabel}.br`;

  const parsed = parseWasm(bytes);
  const failures = [];
  const checks = [];
  const addCheck = (name, ok, detail) => {
    checks.push({ name, ok: ok === true, detail });
    return ok === true;
  };

  // 1. header
  const headerOk = parsed.header.magicOk && parsed.header.versionOk;
  addCheck('header', headerOk,
    headerOk ? `magic \\0asm + version ${parsed.header.version}`
      : `magicOk=${parsed.header.magicOk} version=${parsed.header.version}`);
  for (const e of parsed.errors) {
    if (e.code === 'bad-magic' || e.code === 'bad-version' || e.code === 'truncated-header') {
      failures.push({ code: e.code, message: e.message });
    }
  }

  // 1b. structural parse integrity (truncated/corrupt sections etc.)
  const parseErrors = parsed.errors.filter((e) => !['bad-magic', 'bad-version', 'truncated-header'].includes(e.code));
  addCheck('parse', parsed.errors.length === 0,
    parsed.errors.length === 0
      ? `${parsed.sections.length} sections`
      : `${parsed.errors.length} parse error(s): ${parsed.errors.map((e) => e.code).join(',')}`);
  for (const e of parseErrors) failures.push({ code: `parse:${e.code}`, message: e.message });

  // 2. zero imports
  const importsOk = parsed.imports.length === 0;
  addCheck('imports', importsOk,
    importsOk ? '0 imports'
      : `${parsed.imports.length} import(s): ${parsed.imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(',')}`);
  if (!importsOk) {
    failures.push({ code: 'imports-present', message: `期望 0 imports，实际 ${parsed.imports.length}` });
  }

  // 3. single memory (imported + defined), memory32, not shared
  const exportedMemories = parsed.exports.filter((e) => e.kind === 'memory').length;
  const memoryBadFlags = parsed.memories.filter((m) => m.memory64 || m.shared);
  const memoryCountOk = parsed.memories.length === 1;
  // Fail closed when parsing failed before the memory section was read:
  // an unknown memory count must not pass as "exactly one".
  const memoryOk = memoryCountOk && memoryBadFlags.length === 0 && parseErrors.length === 0;
  addCheck('memory', memoryOk,
    `memories=${parsed.memories.length} exportedMemories=${exportedMemories}` +
    (memoryBadFlags.length > 0 ? ` unsupportedFlags=${memoryBadFlags.map((m) => `${m.memory64 ? 'memory64' : ''}${m.shared ? 'shared' : ''}`).join(',')}` : ''));
  if (parsed.memories.length !== 1) {
    failures.push({ code: 'memory-count', message: `期望恰好 1 个 memory（导入+定义合计），实际 ${parsed.memories.length}` });
  }
  if (memoryBadFlags.length > 0) {
    failures.push({ code: 'memory-flags', message: '统一核心 memory 必须是 memory32 且非 shared' });
  }

  // 4. expected export set (v3 optional content-info group all-or-nothing)
  const optionalGroup = hasCustomExpected ? Object.freeze([]) : (profile.optionalExports ?? Object.freeze([]));
  const parsedByName = new Map(parsed.exports.map((entry) => [entry.name, entry]));
  const optionalPresentNames = optionalGroup
    .filter((entry) => parsedByName.has(entry.name))
    .map((entry) => entry.name);
  const optionalMissingNames = optionalGroup
    .filter((entry) => !parsedByName.has(entry.name))
    .map((entry) => entry.name);
  const optionalGroupPresent = optionalGroup.length > 0 && optionalMissingNames.length === 0;
  const optionalGroupPartial = optionalPresentNames.length > 0 && optionalMissingNames.length > 0;
  const effectiveExpected = optionalPresentNames.length > 0
    ? normalizeExpectedList([...expected, ...optionalGroup], 'evaluateCoreGate expected+optional')
    : expected;
  const exportCompare = compareExports(parsed.exports, effectiveExpected);
  const exportsOk =
    !optionalGroupPartial &&
    exportCompare.missing.length === 0 &&
    exportCompare.extra.length === 0 &&
    exportCompare.kindMismatches.length === 0 &&
    exportCompare.duplicates.length === 0 &&
    parseErrors.length === 0;
  addCheck('exports', exportsOk,
    `expected=${exportCompare.expectedCount} actual=${exportCompare.actualCount} ` +
    `missing=${exportCompare.missing.length} extra=${exportCompare.extra.length} ` +
    `kindMismatch=${exportCompare.kindMismatches.length} duplicates=${exportCompare.duplicates.length} ` +
    `optional=${optionalPresentNames.length}/${optionalGroup.length}`);
  if (optionalGroupPartial) {
    failures.push({
      code: 'exports-optional-partial',
      message: `可选导出组必须全有或全无（${optionalPresentNames.length}/${optionalGroup.length}）：present=[${optionalPresentNames.join(',')}] missing=[${optionalMissingNames.join(',')}]`,
    });
  }
  if (exportCompare.missing.length > 0) {
    failures.push({ code: 'exports-missing', message: `缺失 ${exportCompare.missing.length} 个导出：${exportCompare.missing.join(',')}` });
  }
  if (exportCompare.extra.length > 0) {
    failures.push({ code: 'exports-extra', message: `多余 ${exportCompare.extra.length} 个导出：${exportCompare.extra.join(',')}` });
  }
  if (exportCompare.kindMismatches.length > 0) {
    failures.push({
      code: 'exports-kind-mismatch',
      message: exportCompare.kindMismatches.map((m) => `${m.name} expected=${m.expected} actual=${m.actual}`).join('; '),
    });
  }
  if (exportCompare.duplicates.length > 0) {
    failures.push({ code: 'exports-duplicate', message: `重复导出：${exportCompare.duplicates.join(',')}` });
  }

  // 4b. static structure: section order, export/type/start/function-code
  // counts, and const-expression operand/type checks. Binaries the
  // platform loader rejects on these structural grounds must not pass the
  // default static gate even when the name+kind set matches; deeper loader
  // checks (limitations L1-L4 in the file header) stay with
  // WebAssembly.Module and --probe-abi.
  const structureOk =
    parsed.sectionOrderErrors.length === 0 &&
    parsed.exportIndexErrors.length === 0 &&
    parsed.codeCountErrors.length === 0 &&
    parsed.startIndexErrors.length === 0 &&
    parsed.globalTypeErrors.length === 0 &&
    parsed.globalInitOperandErrors.length === 0 &&
    parsed.globalInitTypeMismatches.length === 0;
  addCheck('structure', structureOk,
    `sectionOrderErrors=${parsed.sectionOrderErrors.length} exportIndexErrors=${parsed.exportIndexErrors.length} ` +
    `codeCountErrors=${parsed.codeCountErrors.length} startIndexErrors=${parsed.startIndexErrors.length} ` +
    `globalTypeErrors=${parsed.globalTypeErrors.length} globalInitOperandErrors=${parsed.globalInitOperandErrors.length} ` +
    `globalInitTypeMismatches=${parsed.globalInitTypeMismatches.length}`);
  for (const e of parsed.sectionOrderErrors) {
    failures.push({ code: 'section-order', message: e.message });
  }
  if (parsed.exportIndexErrors.length > 0) {
    failures.push({
      code: 'export-index-out-of-range',
      message: parsed.exportIndexErrors
        .map((e) => (e.name === null
          ? `function[${e.index}] typeIndex=${e.typeIndex} space=${e.spaceSize}`
          : `${e.name}:${e.kind} index=${e.index} space=${e.spaceSize}`))
        .join('; '),
    });
  }
  if (parsed.codeCountErrors.length > 0) {
    failures.push({
      code: 'function-code-count-mismatch',
      message: parsed.codeCountErrors
        .map((e) => `function=${e.functionCount} code=${e.codeCount}`)
        .join('; '),
    });
  }
  if (parsed.startIndexErrors.length > 0) {
    failures.push({
      code: 'start-index-out-of-range',
      message: parsed.startIndexErrors
        .map((e) => `start=${e.index} space=${e.spaceSize}`)
        .join('; '),
    });
  }
  if (parsed.globalTypeErrors.length > 0) {
    failures.push({
      code: 'global-type-index-out-of-range',
      message: parsed.globalTypeErrors
        .map((e) => `global[${e.global}] heapIndex=${e.heapIndex} space=${e.spaceSize}`)
        .join('; '),
    });
  }
  if (parsed.globalInitOperandErrors.length > 0) {
    failures.push({
      code: 'global-init-operand-out-of-range',
      message: parsed.globalInitOperandErrors
        .map((e) => `global[${e.global}].${e.op} index=${e.index} space=${e.spaceSize}`)
        .join('; '),
    });
  }
  if (parsed.globalInitTypeMismatches.length > 0) {
    failures.push({
      code: 'global-init-type-mismatch',
      message: parsed.globalInitTypeMismatches
        .map((e) => `global[${e.global}] declared=${e.declared} produced=${e.produced}`)
        .join('; '),
    });
  }

  // 5. brotli twin
  const { twin, ok: twinOk, failures: twinFailures } = evaluateBrTwin({
    mode: brMode,
    label: brMode === 'off' ? null : brLabel,
    twinBytes: options.brBytes,
    originalBytes: bytes,
  });
  addCheck('brTwin', twinOk, `mode=${twin.mode} status=${twin.status} bytes=${twin.bytes ?? 'n/a'}`);
  failures.push(...twinFailures);

  // 6. optional ABI probe
  let abiProbe = null;
  if (options.probeAbi === true) {
    abiProbe = await runAbiProbe(bytes, parsed.exports, profile);
    const probeOk = abiProbe.status === 'ok';
    addCheck('abiProbe', probeOk, `status=${abiProbe.status}${abiProbe.error ? `: ${abiProbe.error}` : ''}`);
    if (!probeOk) failures.push({ code: `abi-probe:${abiProbe.status}`, message: abiProbe.error ?? 'ABI 探针失败' });
  }

  const pass = checks.every((c) => c.ok);
  return {
    schema: GATE_SCHEMA,
    evidenceLevel: EVIDENCE_LEVEL,
    abiProfile: {
      abi: profile.abi,
      abiVersion: profile.abiVersion,
      capabilities: profile.capabilities,
    },
    pass,
    input: {
      label: inputLabel,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
    },
    header: {
      magicOk: parsed.header.magicOk,
      version: parsed.header.version,
      versionOk: parsed.header.versionOk,
    },
    imports: {
      count: parsed.imports.length,
      entries: parsed.imports.map((i) => ({ module: i.module, name: i.name, kind: i.kind })),
    },
    memory: {
      count: parsed.memories.length,
      exportedCount: exportedMemories,
      entries: parsed.memories.map((m) => ({
        imported: m.imported === true,
        ...(m.imported ? { module: m.module, name: m.name } : {}),
        minPages: m.min,
        maxPages: m.max,
        shared: m.shared === true,
        memory64: m.memory64 === true,
      })),
    },
    exports: {
      ...exportCompare,
      optionalGroup: {
        names: optionalGroup.map((entry) => entry.name),
        present: optionalGroupPresent,
        partial: optionalGroupPartial,
        presentCount: optionalPresentNames.length,
        expectedCount: optionalGroup.length,
        presentNames: optionalPresentNames,
        missingNames: optionalMissingNames,
      },
      optionalCount: optionalPresentNames.length,
      optionalGroupPresent,
    },
    structure: {
      sectionOrderErrors: parsed.sectionOrderErrors.map((e) => ({ code: e.code, message: e.message })),
      exportIndexErrors: parsed.exportIndexErrors.map((e) => (e.name === null
        ? {
          name: null, kind: e.kind, index: e.index, typeIndex: e.typeIndex, spaceSize: e.spaceSize,
        }
        : {
          name: e.name, kind: e.kind, index: e.index, spaceSize: e.spaceSize,
        })),
      importTypeIndexErrors: parsed.importTypeIndexErrors.map((e) => ({
        module: e.module, name: e.name, typeIndex: e.typeIndex, spaceSize: e.spaceSize,
      })),
      codeCountErrors: parsed.codeCountErrors.map((e) => ({
        functionCount: e.functionCount, codeCount: e.codeCount,
      })),
      startIndexErrors: parsed.startIndexErrors.map((e) => ({
        index: e.index, spaceSize: e.spaceSize,
      })),
      globalTypeErrors: parsed.globalTypeErrors.map((e) => ({
        global: e.global, heapIndex: e.heapIndex, spaceSize: e.spaceSize,
      })),
      globalInitOperandErrors: parsed.globalInitOperandErrors.map((e) => ({
        global: e.global, op: e.op, index: e.index, spaceSize: e.spaceSize,
      })),
      globalInitTypeMismatches: parsed.globalInitTypeMismatches.map((e) => ({
        global: e.global, declared: e.declared, produced: e.produced,
      })),
    },
    brTwin: twin,
    abiProbe,
    checks,
    failures,
  };
}

export function formatReport(report) {
  const lines = [
    `[air-core-gate] schema=${report.schema} evidence=${report.evidenceLevel} pass=${report.pass}`,
    `[air-core-gate] abiProfile abi=${report.abiProfile.abi} abiVersion=${report.abiProfile.abiVersion} capabilities=${report.abiProfile.capabilities}`,
    `[air-core-gate] input=${report.input.label} bytes=${report.input.bytes} sha256=${report.input.sha256}`,
    `[air-core-gate] header magicOk=${report.header.magicOk} version=${report.header.version}`,
    `[air-core-gate] imports=${report.imports.count} memories=${report.memory.count}`,
    `[air-core-gate] exports expected=${report.exports.expectedCount} actual=${report.exports.actualCount} missing=${report.exports.missing.length} extra=${report.exports.extra.length} kindMismatch=${report.exports.kindMismatches.length} duplicates=${report.exports.duplicates.length} optional=${report.exports.optionalCount}/${report.exports.optionalGroup.expectedCount} optionalPresent=${report.exports.optionalGroupPresent}`,
  ];
  for (const ns of Object.keys(report.exports.namespaces)) {
    const v = report.exports.namespaces[ns];
    lines.push(`[air-core-gate] namespace ${ns}: present=${v.present}/${v.expected}`);
  }
  const t = report.brTwin;
  lines.push(
    `[air-core-gate] brTwin mode=${t.mode} status=${t.status} compressedBytes=${t.compressedBytes ?? 'n/a'}B ratio=${t.ratio ?? 'n/a'}`,
  );
  if (report.abiProbe) {
    lines.push(`[air-core-gate] abiProbe status=${report.abiProbe.status} abiVersion=${report.abiProbe.abiVersion ?? 'n/a'} capabilities=${report.abiProbe.capabilities ?? 'n/a'}`);
  }
  for (const f of report.failures) {
    lines.push(`[air-core-gate] FAIL ${f.code}: ${f.message}`);
  }
  return lines.join('\n');
}

export { namespaceOf };
