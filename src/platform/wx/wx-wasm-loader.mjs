// audit 自有微信小游戏 wasm 加载模块（纯 JS，零 node: 导入，browser-safe/Node 双运行）。
//
// 证据层级声明：L1-static-host-shim——本模块只封装 wasm 宿主适配、包路径守卫与
// 导出 ABI 校验；在 Node 单测（L1-mock）下的通过不等于微信开发者工具模拟器（L3）
// 或真机 JSVM（L4）结论。约束依据 docs/07-WEIXIN-PLATFORM-CONSTRAINTS.md §4
// （WXWebAssembly 硬约束）与 M423 integration-plan T1/G4。
//
// 设计红线：
// - WXWebAssembly.instantiate 只接受代码包内相对路径字符串（.wasm / .wasm.br）；
//   路径守卫 fail-closed：拒绝 ..、前导 /、盘符/scheme、?/# 查询串与片段、
//   反斜杠、字节源对象等；绝不静默吞掉查询串（docs/07 §4.3 的 ?v= 踩坑）。
// - 兼容宿主返回 { instance, module } 或直接 instance 两种形状（同步或 Promise）。
// - 宿主可注入（options.host，测试用模拟 WXWebAssembly）；默认仅按宿主全局
//   WXWebAssembly 适配（微信小游戏最终宿主）。不保留环境性
//   宿主字节兜底：WXWebAssembly.instantiate 只接受代码包内相对路径
//   字符串，字节实例化只存在于测试侧注入宿主 helper（test/platform-wx/**）。
// - 导出名列表校验（统一 audit-core ABI 5 唯一表面，M375/M386/M418/M442/M456/M485）：
//   audit-core family profile 只保留 ABI 5 一个 profile——322 必需导出 = 319 命名空间
//   （ABI v4 面 191 + 104 个 v5 增量导出：5 layout text-layout-v1 + 4 layout
//   sticky-v1 / 8 style selector-parse + 5 style selector-query + 11 style
//   values-parse + 9 style values-parse-ext + 11 style inline-parse + 3 style
//   inline-parse-ext + 2 style clip-geometry-box + 8 style computed-extras
//   SCX1/SCR1 + 1 layout math-expr-v1 / 28 render
//   S2f+S2i+GEOM-1+COMP-1+GEOM-2+COMP-1a+COMP-1b+COMP-1d / 6 SVG svg-query /
//   3 font atlas-plan）+ 2 core ABI + memory，允许面 300 含 __data_end/__heap_base，
//   caps 已知/必需 0x7ffffffe。
//   仅接受 ABI 5 统一核心：导出面或 ABI 探针不符一律 fail-closed 拒绝。
//   缺导出、类型不符、结果形状畸形或 profile 出现额外未声明导出一律抛
//   WxWasmLoaderError，绝不伪造成功。
// - M186/M223/M232/M256/M375/M386/M418/M485 单核加载面：loadWxCoreWasm 以
//   audit-core family profile 优先加载统一核心 audit_core.wasm（plain），宿主无法
//   实例化时回退 .wasm.br 孪生一次；导出/ABI（air_core_abi_version 为 5、
//   air_core_capabilities 携带已知掩码与必需 CAP 位 0x7ffffffe）校验失败绝不重试
//   掩盖，双缺失抛 WX_WASM_CORE_UNAVAILABLE。默认核心产物为 ABI 5 dist
//   （M446 翻转：tools/wx-build/build-wx.mjs stage dist；web boot 默认
//   src/air-web-boot/resources.mjs CORE_WASM_REL 同源）。M329 规范
//   包路径规则：只有规范统一核心 audit-wasm/audit_core.wasm[.br] 可加载，显式
//   packagePath/brPackagePath 亦须归一化落在这两个规范路径内，其余任意 wasm
//   路径在触碰宿主前 fail-closed 拒绝（不再维护按旧独立布局/字体 shaper 文件名
//   枚举的拒绝清单）。旧独立布局/字体 shaper profile 已随 M223 删除（唯一核心
//   只有 audit-core；非 ABI 5 核心在导出面与 ABI 探针两处 fail-closed 拒绝）。

import { WASM_URL_RE, WX_ENTRY_AUDIT_CORE_WASM_PATHS } from './wx-entry.mjs';

export const WX_WASM_LOADER_SCHEMA_VERSION = 'audit-wx-wasm-loader/1';
export const WX_WASM_LOADER_EVIDENCE_LAYER = 'L1-static-host-shim';

export const WX_WASM_ERROR_CODES = Object.freeze({
  INVALID_PATH: 'WX_WASM_INVALID_PATH',
  INVALID_OPTIONS: 'WX_WASM_INVALID_OPTIONS',
  HOST_UNAVAILABLE: 'WX_WASM_HOST_UNAVAILABLE',
  INSTANTIATE_FAILED: 'WX_WASM_INSTANTIATE_FAILED',
  INVALID_RESULT: 'WX_WASM_INVALID_RESULT',
  EXPORTS_INVALID: 'WX_WASM_EXPORTS_INVALID',
  MISSING_EXPORTS: 'WX_WASM_MISSING_EXPORTS',
  UNEXPECTED_EXPORTS: 'WX_WASM_UNEXPECTED_EXPORTS',
  CORE_UNAVAILABLE: 'WX_WASM_CORE_UNAVAILABLE',
  CORE_ABI_INVALID: 'WX_WASM_CORE_ABI_INVALID',
  NON_CANONICAL_CORE_PATH: 'WX_WASM_NON_CANONICAL_CORE_PATH',
});

export const WX_WASM_CORE_PROFILE = 'audit-core';
// M485 (S5-7b): wx core ABI 5-only. The unified core loader accepts exactly
// ABI 5 — the committed dist pair (crates/audit-core/dist/audit_core.wasm,
// the M446 default staged artifact; the web boot default
// src/air-web-boot/resources.mjs CORE_WASM_REL points at dist too).
// v5 (M396/M442/M456/M518/M531/M545/M591/M142): 322 required exports (319 namespace
// functions incl. the 128 additive v5 slice exports + 2 core ABI + memory), 322 allowed
// names (incl. __data_end/__heap_base), caps known/required 0x7ffffffe.
// Only ABI 5 is accepted: any core whose strict export surface or
// air_core_abi_version() probe differs fails closed; no other profile, pin
// or alias exists.
export const WX_WASM_CORE_ABI_VERSION = 5;
export const WX_WASM_CORE_CAPABILITY_MASK = 0x7ffffffe;
export const WX_WASM_CORE_CAPABILITY_BITS = Object.freeze({
  LAYOUT: 0x2,
  STYLE: 0x4,
  RENDER_PLAN: 0x8,
  FONT: 0x10,
  SHARED_MEMORY: 0x20,
  ZERO_COPY_ARENA: 0x40,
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
});
// Under core ABI v5 LINKED_CAPABILITIES == KNOWN_CAPABILITIES == 0x7ffffffe
// (crates/audit-core/src/lib.rs): every linked bit is also required, so a
// genuine v5 core advertises the exact mask 0x7ffffffe. Missing any bit fails
// closed (see verifyCoreWasmAbi); bit 0 is reserved and bit 31 is unknown.
export const WX_WASM_CORE_REQUIRED_CAPABILITY_MASK = WX_WASM_CORE_CAPABILITY_MASK;
// ABI 5 version-suffixed aliases: same values / same object identities as the
// unsuffixed ABI 5 pins above. No ABI 4 alias exists after M485.
export const WX_WASM_CORE_ABI_VERSION_V5 = WX_WASM_CORE_ABI_VERSION;
export const WX_WASM_CORE_CAPABILITY_MASK_V5 = WX_WASM_CORE_CAPABILITY_MASK;
export const WX_WASM_CORE_CAPABILITY_BITS_V5 = WX_WASM_CORE_CAPABILITY_BITS;
export const WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5 = WX_WASM_CORE_REQUIRED_CAPABILITY_MASK;
// Core ABI versions the wx core loader accepts: ABI 5 only (M485).
export const WX_WASM_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([
  WX_WASM_CORE_ABI_VERSION,
]);
export const WX_WASM_CORE_PACKAGE_PATHS = WX_ENTRY_AUDIT_CORE_WASM_PATHS;

// M329 canonical core package-path rule (final form, no per-legacy-name list):
// the single unified core at WX_WASM_CORE_PACKAGE_PATHS.core /
// .coreBr (audit-wasm/audit_core.wasm[.br]) is the ONLY wasm the wx runtime
// loads. Every other package path fails closed in loadWxCoreWasm; an explicit
// packagePath/brPackagePath is accepted only when it normalizes to one of
// the canonical core paths inside the audit-wasm/ subpackage.
export const CANONICAL_CORE_WASM_PACKAGE_PATHS = Object.freeze([
  WX_WASM_CORE_PACKAGE_PATHS.core,
  WX_WASM_CORE_PACKAGE_PATHS.coreBr,
]);

export function isCanonicalCoreWasmPackagePath(cleanPath) {
  return typeof cleanPath === 'string' && CANONICAL_CORE_WASM_PACKAGE_PATHS.includes(cleanPath);
}

export class WxWasmLoaderError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WxWasmLoaderError';
    this.code = code || 'WX_WASM_ERROR';
    this.errCode = this.code;
    if (details && typeof details === 'object') {
      for (const key of ['phase', 'path', 'brPath', 'attempts', 'missing', 'invalid', 'unexpected', 'hostKind', 'cause', 'primaryError']) {
        if (details[key] !== undefined) this[key] = details[key];
      }
    }
  }
}

// 统一 audit-core 命名空间基面（P6 persistent core，ABI 5 dist 的 191 个
// v4 基面导出 + 128 个 v5 切片导出 = 319 个命名空间函数；M485 起 ABI 5 唯一）：
// 44 air_layout_*（v4 基面）+ 20 air_style_* + 73 air_render_*（55 v3 + 13 S2e
// filters/groups + 5 S2d resources/image-item）+ 15 fs_* + 11 air_hit_* +
// 9 air_svg_* + 12 air_anim_* + 7 air_arena_*，加 air_core_abi_version /
// air_core_capabilities / memory / __data_end / __heap_base 共 300 个导出名；
// 必需列表 322 项（319 命名空间函数 + 2 core ABI + memory）不强制
// __data_end/__heap_base。3 个 style content-info 导出（air_style_content_count
// / _len / _ptr，SCT1 表访问器）自 M349 起为必需命名空间导出。仅接受 ABI 5：
// 导出面或 ABI 探针不符的核心一律 fail-closed 拒绝。
const AUDIT_CORE_NAMESPACE_BASE_EXPORTS = Object.freeze([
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
// M367/M375: the 18 additive render exports folded into the unified core
// render namespace (13 S2e filters/groups + 5 S2d resources/image-item).
const AUDIT_CORE_RENDER_ADDITIVE_EXPORTS = Object.freeze([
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
]);

// M396/M418/M442/M456/M518/M531/M545/M142: the 119 additive core ABI v5 slice exports
// (5 layout text-layout-v1 + 4 layout sticky-v1, 8 style selector-parse + 5
// style selector-query + 11 style values-parse + 9 style values-parse-ext +
// 24 M142 VALABI style value-kernel exports +
// 11 style inline-parse + 3 style inline-parse-ext + 2 style clip-geometry-box
// refbox map, 28 render S2f/S2i/GEOM-1/COMP-1/GEOM-2/COMP-1a/COMP-1b/COMP-1d,
// 6 SVG svg-query, 3 font-shaper atlas-plan) over the ABI v4 base surface.
// M545: the clip-parse-box-probe test probe air_style_clip_parse_box_kind is
// not compiled into the core. M591's 9 carrier exports (8 computed-extras +
// 1 math-expr-v1) fold directly into AUDIT_CORE_NAMESPACE_EXPORTS below.
export const AUDIT_CORE_V5_ADDITIVE_EXPORTS = Object.freeze([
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

// M485/M591/M142: the audit-core namespace surface is the ABI 5 list — 319 sorted names
// (191 base namespace exports + 119 additive v5 slice exports over v4 + 9 M591
// carrier exports: 8 computed-extras + 1 math-expr-v1).
export const AUDIT_CORE_NAMESPACE_EXPORTS = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_BASE_EXPORTS,
  ...AUDIT_CORE_RENDER_ADDITIVE_EXPORTS,
  ...AUDIT_CORE_V5_ADDITIVE_EXPORTS,
  'air_layout_set_math_expressions',
  'air_style_extras_count',
  'air_style_extras_ptr',
  'air_style_extras_len',
  'air_style_extras_stride_u32',
  'air_style_custom_props_count',
  'air_style_custom_props_ptr',
  'air_style_custom_props_len',
  'air_style_custom_props_stride_u32',
].sort());

export const AUDIT_CORE_LAYOUT_EXPORTS = Object.freeze(AUDIT_CORE_NAMESPACE_EXPORTS.filter((name) => name.startsWith('air_layout_')));
export const AUDIT_CORE_FONT_EXPORTS = Object.freeze(AUDIT_CORE_NAMESPACE_EXPORTS.filter((name) => name.startsWith('fs_')));
export const AUDIT_CORE_HIT_EXPORTS = Object.freeze(AUDIT_CORE_NAMESPACE_EXPORTS.filter((name) => name.startsWith('air_hit_')));
// M256/M349/M485/M545/M142: there are no optional or linker-global exports in the audit-core profile —
// 319 namespace exports + 2 core ABI + memory = 322 required and allowed (0 globals).
export const AUDIT_CORE_EXPORTS = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_EXPORTS,
  'air_core_abi_version',
  'air_core_capabilities',
  'memory',
]);

export const AUDIT_CORE_REQUIRED_EXPORTS = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_EXPORTS,
  'air_core_abi_version',
  'air_core_capabilities',
  'memory',
]);

// M485: ABI 5 version-suffixed aliases (same arrays / same identities as the
// canonical ABI 5 lists above).
export const AUDIT_CORE_V5_NAMESPACE_EXPORTS = AUDIT_CORE_NAMESPACE_EXPORTS;
export const AUDIT_CORE_V5_EXPORTS = AUDIT_CORE_EXPORTS;
export const AUDIT_CORE_V5_REQUIRED_EXPORTS = AUDIT_CORE_REQUIRED_EXPORTS;

export const WASM_EXPORT_PROFILES = Object.freeze({
  'audit-core': Object.freeze({
    profile: 'audit-core',
    abiVersion: WX_WASM_CORE_ABI_VERSION,
    exportNames: AUDIT_CORE_EXPORTS,
    requiredExports: AUDIT_CORE_REQUIRED_EXPORTS,
    expectedExportCount: AUDIT_CORE_EXPORTS.length,
    requiredExportCount: AUDIT_CORE_REQUIRED_EXPORTS.length,
    rejectUnexpectedExports: true,
  }),
});

// M485: ABI 5 is the only supported core ABI; the single profile map entry
// makes ABI 4 (and v3/v2/v1) probes fail closed in verifyCoreWasmAbi.
export const WASM_CORE_ABI_PROFILES = Object.freeze({
  [WX_WASM_CORE_ABI_VERSION]: WASM_EXPORT_PROFILES['audit-core'],
});

// ES2018-safe Object.fromEntries equivalent: plain data properties on a
// normal object (same own-property shape as Object.fromEntries), built by a
// manual loop because the wx ES2018 JSVM lacks ES2019+ builtins.
function buildProfileSets(profiles, selectValue) {
  const sets = {};
  for (const name of Object.keys(profiles)) {
    const value = selectValue(profiles[name]);
    if (value === null) continue;
    Object.defineProperty(sets, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return sets;
}

// M58: prebuilt required-export lookup sets, keyed by profile name.
// The profile objects themselves are frozen (not extensible), so the sets
// live in this private map and are never exposed. The sets are shared
// read-only across calls: resolveExpectedExports copies-on-write (a fresh
// Set) before merging caller-supplied extra exports, so a profile-only
// call never allocates and one caller's extras can never widen the
// process-wide required set for later callers.
const WASM_PROFILE_REQUIRED_SETS = Object.freeze(buildProfileSets(
  WASM_EXPORT_PROFILES,
  (profile) => new Set(profile.requiredExports),
));
// M106: strict profiles (audit-core) reject any export outside the full
// declared export set. The shared Set is read-only; caller-supplied extra
// expectedExports clone it before adding (copy-on-write), same contract as
// WASM_PROFILE_REQUIRED_SETS.
const WASM_PROFILE_ALLOWED_SETS = Object.freeze(buildProfileSets(
  WASM_EXPORT_PROFILES,
  (profile) => (profile.rejectUnexpectedExports === true ? new Set(profile.exportNames) : null),
));

const HOST_KINDS = Object.freeze(['wxwebassembly', 'webassembly', 'injected']);
const HOST_KIND_SET = new Set(HOST_KINDS);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function describeValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return `string(${JSON.stringify(v)})`;
  if (typeof v !== 'object') return `${typeof v}(${String(v)})`;
  return Object.prototype.toString.call(v);
}

function errorMessage(e) {
  return e && e.message ? e.message : String(e);
}

function invalidPath(rawPath, why) {
  return new WxWasmLoaderError(
    `cleanPackageWasmPath: invalid wasm package path ${describeValue(rawPath)}: ${why}`,
    WX_WASM_ERROR_CODES.INVALID_PATH,
    { phase: 'path-guard', path: typeof rawPath === 'string' ? rawPath : undefined },
  );
}

// 包内 wasm 路径守卫（fail-closed）。返回规范化后的包根相对 POSIX 路径：
// 仅允许剥离单个前导 "./"（与 build-wx / docs/07 §4.3 归一化口径一致），
// 前导 "/" 直接拒绝，不静默裁剪；"?"、"#" 直接拒绝，不静默剥离查询串。
// M58 hot-path micro-opts in cleanPackageWasmPath (behavior-preserving):
// * whole-path control check is a single-pass char-code scan;
// * per-segment checks are char-code loops (no per-segment regex / split('.')[0]);
// * only the scheme-prefix test keeps its anchored regex.
// Reject reasons and order are unchanged (see wx-m58-hotpath.test.mjs).
function allAsciiPrintable(p) {
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}
function hasIllegalSegmentChar(seg) {
  for (let i = 0; i < seg.length; i++) {
    const c = seg.charCodeAt(i);
    if (c === 0x3c || c === 0x3e || c === 0x3a || c === 0x22 || c === 0x7c || c === 0x3f || c === 0x2a) return true;
  }
  return false;
}
function isReservedDeviceName(seg) {
  const dot = seg.indexOf('.');
  const head = dot === -1 ? seg.toLowerCase() : seg.slice(0, dot).toLowerCase();
  if (head === 'con' || head === 'prn' || head === 'aux' || head === 'nul') return true;
  if (head.length !== 4) return false;
  const a = head.charCodeAt(0);
  const b = head.charCodeAt(1);
  const c = head.charCodeAt(2);
  const d = head.charCodeAt(3);
  if (a === 0x63 ? b !== 0x6f : b !== 0x70) return false;
  if (a === 0x63) {
    if (c !== 0x6d) return false;
  } else if (a === 0x6c) {
    if (c !== 0x74) return false;
  } else {
    return false;
  }
  return d >= 0x31 && d <= 0x39;
}
export function cleanPackageWasmPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw invalidPath(rawPath, 'path must be a non-empty string (byte sources are not accepted by WXWebAssembly.instantiate)');
  }
  if (rawPath.length === 0) throw invalidPath(rawPath, 'path must be non-empty');
  if (rawPath.includes('\0')) throw invalidPath(rawPath, 'path contains NUL');
  if (!allAsciiPrintable(rawPath)) throw invalidPath(rawPath, 'path contains control characters');
  if (rawPath.includes('\\')) throw invalidPath(rawPath, 'backslash is rejected; wx package paths must use "/" separators');
  if (rawPath.includes('?')) throw invalidPath(rawPath, 'query string ("?") is rejected (no ?v= cache-busting on WXWebAssembly paths)');
  if (rawPath.includes('#')) throw invalidPath(rawPath, 'fragment ("#") is rejected');
  if (rawPath.startsWith('/')) throw invalidPath(rawPath, 'leading "/" is rejected; path must be package-relative');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawPath)) throw invalidPath(rawPath, 'drive-letter or URI-scheme prefix is rejected');

  const posix = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath;
  if (posix.length === 0) throw invalidPath(rawPath, 'path must be non-empty after "./" normalization');

  for (const seg of posix.split('/')) {
    if (seg === '') throw invalidPath(rawPath, 'empty path segment (leading, double, or trailing "/")');
    if (seg === '.' || seg === '..') throw invalidPath(rawPath, '"." and ".." segments are rejected');
    if (hasIllegalSegmentChar(seg)) throw invalidPath(rawPath, 'segment contains illegal characters');
    const first = seg.charCodeAt(0);
    const last = seg.charCodeAt(seg.length - 1);
    if (first === 0x20 || last === 0x20 || last === 0x2e || seg !== seg.trim()) {
      throw invalidPath(rawPath, 'segment has leading/trailing whitespace or a trailing dot');
    }
    if (isReservedDeviceName(seg)) {
      throw invalidPath(rawPath, 'segment is a Windows reserved device name');
    }
  }
  if (!WASM_URL_RE.test(posix)) throw invalidPath(rawPath, 'path must end with .wasm or .wasm.br');
  return posix;
}
function optionError(message) {
  return new WxWasmLoaderError(message, WX_WASM_ERROR_CODES.INVALID_OPTIONS, { phase: 'options' });
}

const WASM_PROFILE_NAMES = Object.freeze(Object.keys(WASM_EXPORT_PROFILES));

function normalizeExpectedExportsList(list, label) {
  if (!Array.isArray(list) || list.length === 0) {
    throw optionError(`${label} must be a non-empty array of export names`);
  }
  const out = [];
  const seen = new Set();
  for (const name of list) {
    if (typeof name !== 'string' || name.length === 0 || name.trim() !== name) {
      throw optionError(`${label} must contain non-empty export names without surrounding whitespace, got ${describeValue(name)}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  if (out.length === 0) throw optionError(`${label} must be a non-empty array of export names`);
  return { names: out, seen };
}

function resolveExpectedExports(options) {
  let expectedNames = null;
  let expectedSet = null;
  let allowedSet = null;
  let profileName = null;
  if (options.profile !== undefined) {
    if (typeof options.profile !== 'string' || !Object.prototype.hasOwnProperty.call(WASM_EXPORT_PROFILES, options.profile)) {
      throw optionError(`options.profile must be one of ${WASM_PROFILE_NAMES.join(', ')}, got ${describeValue(options.profile)}`);
    }
    profileName = options.profile;
    // Copy-on-write: the frozen profile list and the shared prebuilt set
    // are only read (never copied) when no extra exports are merged
    // (the common boot/prewarm hot path).
    const profile = WASM_EXPORT_PROFILES[profileName];
    expectedNames = WASM_EXPORT_PROFILES[profileName].requiredExports;
    expectedSet = WASM_PROFILE_REQUIRED_SETS[profileName];
    if (profile.rejectUnexpectedExports === true) {
      allowedSet = WASM_PROFILE_ALLOWED_SETS[profileName];
    }
  }
  if (options.expectedExports !== undefined) {
    const extra = normalizeExpectedExportsList(options.expectedExports, 'options.expectedExports');
    if (expectedNames) {
      // Copy-on-write: the shared prebuilt set must never be mutated by
      // merging caller extras, otherwise one caller's required names
      // permanently widen the profile set for every later call in this
      // process and the missing-export check fails open (M58 review P1).
      const mergedSet = new Set(expectedSet);
      const merged = [...expectedNames];
      const mergedAllowedSet = allowedSet ? new Set(allowedSet) : null;
      for (const name of extra.names) {
        if (!mergedSet.has(name)) {
          mergedSet.add(name);
          merged.push(name);
        }
        if (mergedAllowedSet && !mergedAllowedSet.has(name)) mergedAllowedSet.add(name);
      }
      expectedNames = merged;
      expectedSet = mergedSet;
      if (mergedAllowedSet) allowedSet = mergedAllowedSet;
    } else {
      expectedNames = extra.names;
      expectedSet = extra.seen;
    }
  }
  return { expectedNames, profileName, allowedSet };
}

function extractExportsObject(candidate) {
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) return null;
  if (Array.isArray(candidate)) return null;
  if (candidate.instance && typeof candidate.instance === 'object' && !Array.isArray(candidate.instance)
    && candidate.instance.exports && typeof candidate.instance.exports === 'object' && !Array.isArray(candidate.instance.exports)) {
    return candidate.instance.exports;
  }
  if (candidate.exports && typeof candidate.exports === 'object' && !Array.isArray(candidate.exports)) return candidate.exports;
  return candidate;
}

// 校验 wasm 导出对象满足期望导出名列表。expectedExports 非空断言（空数组拒绝）；
// memory 要求暴露带数字 byteLength 的 buffer；__ 前缀内部 global 只查存在性；
// 其余期望导出必须是函数。失败时抛 WX_WASM_MISSING_EXPORTS（缺失）或
// WX_WASM_EXPORTS_INVALID（类型不符 / 非对象）。
export function validateWasmExports(candidate, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('validateWasmExports: options must be a plain object');
  const exportsObj = extractExportsObject(candidate);
  if (!exportsObj) {
    throw new WxWasmLoaderError(
      'validateWasmExports: wasm exports object is required',
      WX_WASM_ERROR_CODES.EXPORTS_INVALID,
      { phase: 'exports' },
    );
  }
  // M485: `audit-core` is the single ABI 5 profile — no probe-driven profile
  // switch remains; ABI 4 and older cores fail the export surface and the
  // air_core_abi_version() probe closed.
  const effectiveOptions = options;
  const { expectedNames, profileName, allowedSet } = resolveExpectedExports(effectiveOptions);
  if (!expectedNames) return exportsObj;

  const missing = [];
  const invalid = [];
  for (const name of expectedNames) {
    let present = false;
    let value;
    try {
      present = name in exportsObj;
      if (present) value = exportsObj[name];
    } catch {
      present = false;
    }
    if (!present || value === undefined) {
      missing.push(name);
      continue;
    }
    if (name === 'memory') {
      if (!(value && typeof value === 'object' && value.buffer && typeof value.buffer.byteLength === 'number')) {
        invalid.push({ name, reason: 'memory export must expose a buffer with numeric byteLength' });
      }
    } else if (name.startsWith('__')) {
      // wasm 内部 global 导出（如 __data_end / __heap_base）：仅要求存在，不要求函数。
    } else if (typeof value !== 'function') {
      invalid.push({ name, reason: `export must be a function, got ${typeof value}` });
    }
  }

  const label = profileName ? `profile "${profileName}"` : 'expected export list';
  if (missing.length > 0) {
    throw new WxWasmLoaderError(
      `validateWasmExports: missing ${missing.length} expected export(s) for ${label}: ${missing.join(', ')}`,
      WX_WASM_ERROR_CODES.MISSING_EXPORTS,
      { phase: 'exports', missing },
    );
  }
  if (invalid.length > 0) {
    throw new WxWasmLoaderError(
      `validateWasmExports: invalid export(s) for ${label}: ${invalid.map((e) => `${e.name} (${e.reason})`).join(', ')}`,
      WX_WASM_ERROR_CODES.EXPORTS_INVALID,
      { phase: 'exports', invalid },
    );
  }
  if (allowedSet) {
    let ownNames;
    try {
      ownNames = Object.getOwnPropertyNames(exportsObj);
    } catch (e) {
      throw new WxWasmLoaderError(
        `validateWasmExports: unable to enumerate wasm exports for ${label}: ${errorMessage(e)}`,
        WX_WASM_ERROR_CODES.EXPORTS_INVALID,
        { phase: 'exports' },
      );
    }
    const unexpected = [];
    for (const name of ownNames) {
      if (!allowedSet.has(name)) unexpected.push(name);
    }
    if (unexpected.length > 0) {
      throw new WxWasmLoaderError(
        `validateWasmExports: unexpected ${unexpected.length} export(s) for ${label}: ${unexpected.join(', ')}`,
        WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS,
        { phase: 'exports', unexpected },
      );
    }
  }
  return exportsObj;
}

function hasInstantiate(host) {
  return Boolean(host && (typeof host === 'object' || typeof host === 'function') && typeof host.instantiate === 'function');
}

function inferHostKind(host) {
  if (typeof WXWebAssembly !== 'undefined' && WXWebAssembly && host === WXWebAssembly) return 'wxwebassembly';
  if (typeof host.Module === 'function' && typeof host.Instance === 'function' && typeof host.Memory === 'function') {
    return 'webassembly';
  }
  return 'injected';
}

function resolveHost(options) {
  const explicit = Object.prototype.hasOwnProperty.call(options, 'host') && options.host !== undefined;
  if (options.hostKind !== undefined) {
    if (typeof options.hostKind !== 'string' || !HOST_KIND_SET.has(options.hostKind)) {
      throw optionError(`options.hostKind must be one of ${HOST_KINDS.join(', ')}, got ${describeValue(options.hostKind)}`);
    }
    if (!explicit) throw optionError('options.hostKind requires an explicit options.host');
  }
  if (explicit) {
    const host = options.host;
    if (!hasInstantiate(host)) {
      throw new WxWasmLoaderError(
        'instantiateWxWasm: injected host must be an object exposing instantiate()',
        WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
        { phase: 'host' },
      );
    }
    const hostKind = options.hostKind !== undefined ? options.hostKind : inferHostKind(host);
    return { host, hostKind, hostSource: 'options.host' };
  }
  if (typeof WXWebAssembly !== 'undefined' && hasInstantiate(WXWebAssembly)) {
    return { host: WXWebAssembly, hostKind: 'wxwebassembly', hostSource: 'WXWebAssembly' };
  }
  throw new WxWasmLoaderError(
    'instantiateWxWasm: no wasm host available (WXWebAssembly is undefined and options.host was not provided)',
    WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
    { phase: 'host' },
  );
}

function normalizeInstantiateResult(raw, cleanPath, phase) {
  const bad = (why) => new WxWasmLoaderError(
    `instantiateWxWasm(${cleanPath}): invalid wasm instantiate result (${why})`,
    WX_WASM_ERROR_CODES.INVALID_RESULT,
    { phase, path: cleanPath },
  );
  if (!raw || (typeof raw !== 'object' && typeof raw !== 'function')) {
    throw bad(`expected { instance } or an instance object, got ${describeValue(raw)}`);
  }
  let candidate = raw;
  let moduleObj = null;
  if (raw.module !== undefined) moduleObj = raw.module;
  if (raw.instance !== undefined && raw.instance !== null) candidate = raw.instance;
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
    throw bad('instance is not an object');
  }
  let exportsObj;
  try {
    exportsObj = candidate.exports;
  } catch (e) {
    throw bad(`reading instance.exports threw: ${errorMessage(e)}`);
  }
  if (!exportsObj || typeof exportsObj !== 'object' || Array.isArray(exportsObj)) {
    throw bad('instance.exports is missing or not an object');
  }
  return { instance: candidate, exports: exportsObj, module: moduleObj };
}

function validateLoadedExports(norm, options, cleanPath) {
  try {
    norm.exports = validateWasmExports(norm.exports, options);
  } catch (e) {
    if (e instanceof WxWasmLoaderError && e.path === undefined) e.path = cleanPath;
    throw e;
  }
  return norm;
}

function buildResult(entry) {
  const { cleanPath, hostInfo, norm, expected } = entry;
  const exportNames = Object.keys(norm.exports);
  return {
    path: cleanPath,
    hostSource: hostInfo.hostSource,
    hostKind: hostInfo.hostKind,
    validatedExports: expected.expectedNames !== null,
    profile: expected.profileName,
    // Fresh copy: callers may mutate the result without touching the frozen
    // profile list (copy-on-write in resolveExpectedExports shares it).
    expectedExports: expected.expectedNames ? [...expected.expectedNames] : null,
    exportCount: exportNames.length,
    exportNames,
    instance: norm.instance,
    module: norm.module,
    exports: norm.exports,
  };
}

// 加载并实例化包内 wasm（path-only：WXWebAssembly.instantiate 只接受包内路径字符串）。
// 签名：instantiateWxWasm(packagePath, options = {}) → Promise<结果对象>
// 结果对象字段：path、hostSource、hostKind、validatedExports、profile、
// expectedExports、exportCount、exportNames、instance、module、exports。
// options：host/hostKind/imports/profile/expectedExports。失败抛 WxWasmLoaderError
// （code/errCode 见 WX_WASM_ERROR_CODES），绝不把失败伪装为成功。
export async function instantiateWxWasm(packagePath, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('instantiateWxWasm: options must be a plain object');
  const cleanPath = cleanPackageWasmPath(packagePath);

  if (options.imports !== undefined && !isPlainObject(options.imports)) {
    throw optionError('options.imports must be a plain object');
  }
  // Early option validation (invalid profile / expectedExports shape fails
  // before touching the host). The effective expectation is resolved again
  // from the validated exports for the result metadata.
  resolveExpectedExports(options);
  const imports = options.imports === undefined ? {} : options.imports;
  const hostInfo = resolveHost(options);

  let raw;
  try {
    raw = await hostInfo.host.instantiate(cleanPath, imports);
  } catch (e) {
    if (e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INSTANTIATE_FAILED) throw e;
    throw new WxWasmLoaderError(
      `instantiateWxWasm(${cleanPath}): WXWebAssembly.instantiate(path) failed: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
      { phase: 'wx-path', path: cleanPath, cause: e, hostKind: hostInfo.hostKind },
    );
  }
  const norm = validateLoadedExports(normalizeInstantiateResult(raw, cleanPath, 'wx-path'), options, cleanPath);
  const expected = resolveExpectedExports(options);
  return buildResult({ cleanPath, hostInfo, norm, expected });
}

// M186/M223/M232/M256/M386/M418/M442/M456/M485: single unified-core load path
// (audit_core.wasm / audit_core.wasm.br, audit-core ABI 5-only profile:
// 322 required / 322 allowed, caps known/required 0x7ffffffe). Plain
// `.wasm` is attempted first; when the
// host cannot instantiate it (missing file / compile failure in path mode) the
// brotli twin `.wasm.br` is attempted once. Export/ABI validation failures are
// never masked by the `.br` retry, and when both candidates fail the loader
// throws a typed WX_WASM_CORE_UNAVAILABLE error listing every attempt.
const CORE_RETRYABLE_ERROR_CODES = new Set([
  WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
]);

export function coreWasmBrPath(cleanPath) {
  if (typeof cleanPath !== 'string' || cleanPath.length === 0) {
    throw new WxWasmLoaderError(
      `coreWasmBrPath: path must be a non-empty string, got ${describeValue(cleanPath)}`,
      WX_WASM_ERROR_CODES.INVALID_PATH,
      { phase: 'path-guard' },
    );
  }
  if (/\.wasm\.br$/i.test(cleanPath)) return cleanPath;
  return `${cleanPath}.br`;
}

// Validate the unified core ABI probes fail-closed (M485 ABI 5-only):
// `air_core_abi_version()` must return 5 and `air_core_capabilities()` a
// known bitmask for ABI 5: reserved bit 0 clear, no bits outside the known
// mask 0x7ffffffe, every required bit (0x7ffffffe = all 30 linked v5 bits: the
// v4 bits plus the 16 slice feature bits 0x8000..0x40000000) present.
// Callers that need an extra namespace bit such as SVG/ANIM still gate on the
// returned mask. Any core whose ABI version/capabilities probe differs from
// the ABI 5 contract above fails closed with CORE_ABI_INVALID.
const WX_WASM_CORE_ABI_CAPABILITY_CONTRACTS = Object.freeze({
  [WX_WASM_CORE_ABI_VERSION]: Object.freeze({
    knownMask: WX_WASM_CORE_CAPABILITY_MASK,
    requiredMask: WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
    label: 'all 30 linked ABI v5 capability bits 0x7ffffffe (layout/style/render-plan/font/hit-test/arena-handoff/render-filters-groups/render-resources + the 16 v5 slice feature bits)',
  }),
});

export function verifyCoreWasmAbi(exportsObj, label = 'audit-core') {
  const fail = (why, details = {}) => new WxWasmLoaderError(
    `verifyCoreWasmAbi(${label}): ${why}`,
    WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
    { phase: 'core-abi', path: typeof label === 'string' ? label : undefined, ...details },
  );
  if (!exportsObj || typeof exportsObj !== 'object') {
    throw fail(`exports object is required, got ${describeValue(exportsObj)}`);
  }
  if (typeof exportsObj.air_core_abi_version !== 'function' || typeof exportsObj.air_core_capabilities !== 'function') {
    throw fail('air_core_abi_version / air_core_capabilities exports are missing');
  }
  let version;
  try {
    version = exportsObj.air_core_abi_version();
  } catch (e) {
    throw fail(`air_core_abi_version() threw: ${errorMessage(e)}`, { cause: e });
  }
  const contract = Object.prototype.hasOwnProperty.call(WX_WASM_CORE_ABI_CAPABILITY_CONTRACTS, version)
    ? WX_WASM_CORE_ABI_CAPABILITY_CONTRACTS[version]
    : null;
  if (!contract) {
    throw fail(`air_core_abi_version() returned ${describeValue(version)} (expected ${WX_WASM_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`);
  }
  const knownCapabilityMask = contract.knownMask;
  const requiredCapabilityMask = contract.requiredMask;
  let capabilities;
  try {
    capabilities = exportsObj.air_core_capabilities();
  } catch (e) {
    throw fail(`air_core_capabilities() threw: ${errorMessage(e)}`, { cause: e });
  }
  if (typeof capabilities !== 'number' || !Number.isInteger(capabilities) || capabilities < 0 || capabilities > 0xffffffff) {
    throw fail(`air_core_capabilities() returned an invalid mask ${describeValue(capabilities)}`);
  }
  const mask = capabilities >>> 0;
  if ((mask & 1) !== 0) {
    throw fail(`air_core_capabilities() sets reserved bit 0 (mask ${mask})`);
  }
  if ((mask & ~knownCapabilityMask) !== 0) {
    throw fail(`air_core_capabilities() carries unknown bits (mask ${mask}; known mask 0x${knownCapabilityMask.toString(16)})`);
  }
  if ((mask & requiredCapabilityMask) !== requiredCapabilityMask) {
    throw fail(`air_core_capabilities() mask ${mask} lacks required capability bits (need 0x${requiredCapabilityMask.toString(16)}: ${contract.label})`);
  }
  return { abiVersion: version, capabilities: mask };
}

// M274: compile the unified core wasm bytes ONCE into a WebAssembly.Module so
// the engine prewarm can share one compiled module across game boots. Each
// game boot still instantiates its own WebAssembly.Instance (fresh linear
// memory); only compilation is shared. Accepts raw wasm bytes only.
export async function compileWxCoreWasmModule(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('compileWxCoreWasmModule: options must be a plain object');
  const bytes = options.bytes;
  const isBufferSource = bytes instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && bytes instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(bytes);
  if (!isBufferSource) {
    throw optionError(`compileWxCoreWasmModule: options.bytes must be an ArrayBuffer or ArrayBufferView, got ${describeValue(bytes)}`);
  }
  const source = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  if (source.byteLength === 0) throw optionError('compileWxCoreWasmModule: options.bytes must be non-empty');
  if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Module !== 'function' || typeof WebAssembly.compile !== 'function') {
    throw new WxWasmLoaderError(
      'compileWxCoreWasmModule: WebAssembly.compile is unavailable in this host',
      WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
      { phase: 'compile' },
    );
  }
  const compileFn = options.compile !== undefined ? options.compile : null;
  if (compileFn !== null && typeof compileFn !== 'function') {
    throw optionError('compileWxCoreWasmModule: options.compile must be a function');
  }
  try {
    return compileFn !== null ? await compileFn(source) : await WebAssembly.compile(source);
  } catch (e) {
    throw new WxWasmLoaderError(
      `compileWxCoreWasmModule: WebAssembly.compile failed: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
      { phase: 'compile', cause: e },
    );
  }
}

// M274: verify a compiled core WebAssembly.Module statically carries the exact
// audit-core ABI 5 export surface (322 required / 322 allowed) before the
// engine prewarm publishes it for reuse across game boots. Checks
// WebAssembly.Module.exports descriptors, so a mismatched module can never be
// paired with a separately validated exports object.
export function validateWxCoreWasmModule(module, label = 'audit-core') {
  if (typeof WebAssembly === 'undefined' || typeof WebAssembly.Module !== 'function') {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): WebAssembly.Module is unavailable in this host`,
      WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
      { phase: 'module-validate' },
    );
  }
  if (!(module instanceof WebAssembly.Module)) {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): expected a compiled WebAssembly.Module, got ${describeValue(module)}`,
      WX_WASM_ERROR_CODES.INVALID_OPTIONS,
      { phase: 'module-validate' },
    );
  }
  if (typeof WebAssembly.Module.exports !== 'function') {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): WebAssembly.Module.exports is unavailable in this host`,
      WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
      { phase: 'module-validate' },
    );
  }
  let entries;
  try {
    entries = WebAssembly.Module.exports(module);
  } catch (e) {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): unable to enumerate module exports: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.EXPORTS_INVALID,
      { phase: 'module-validate', cause: e },
    );
  }
  const profile = WASM_EXPORT_PROFILES[WX_WASM_CORE_PROFILE];
  const requiredSet = WASM_PROFILE_REQUIRED_SETS[WX_WASM_CORE_PROFILE];
  const allowedSet = WASM_PROFILE_ALLOWED_SETS[WX_WASM_CORE_PROFILE];
  const names = [];
  for (const entry of entries || []) {
    if (entry && typeof entry.name === 'string') names.push(entry.name);
  }
  const nameSet = new Set(names);
  const missing = [];
  for (const name of requiredSet) {
    if (!nameSet.has(name)) missing.push(name);
  }
  if (missing.length > 0) {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): compiled module is missing ${missing.length} expected export(s) for ${profile.profile}: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', ...' : ''}`,
      WX_WASM_ERROR_CODES.MISSING_EXPORTS,
      { phase: 'module-validate', missing: missing.length },
    );
  }
  const unexpected = [];
  if (allowedSet) {
    for (const name of names) {
      if (!allowedSet.has(name)) unexpected.push(name);
    }
  }
  if (unexpected.length > 0) {
    throw new WxWasmLoaderError(
      `validateWxCoreWasmModule(${label}): compiled module has ${unexpected.length} unexpected export(s) for ${profile.profile}: ${unexpected.slice(0, 8).join(', ')}${unexpected.length > 8 ? ', ...' : ''}`,
      WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS,
      { phase: 'module-validate', unexpected: unexpected.length },
    );
  }
  return module;
}

// Load the unified persistent core through the wx wasm loader's `audit-core`
// profile: ABI 5 only (322 required / 322 allowed, caps known/required
// 0x7ffffffe); strict unexpected-export rejection and ABI probe. Only ABI 5
// is accepted; any other core fails closed (export surface and ABI probe).
// Options:
//   - options.packagePath (default WX_ENTRY_AUDIT_CORE_WASM_PATHS.core; only
//     canonical audit-wasm/audit_core.wasm[.br] paths are accepted)
//   - options.brPackagePath (explicit .wasm.br twin; default `${path}.br`;
//     only canonical audit-wasm/audit_core.wasm[.br] paths are accepted)
//   - options.brFallback (default true; skipped for explicit `.wasm.br` input;
//     an injected instantiateWxWasmFn receives both candidate paths)
//   - options.host / options.hostKind / options.imports (path instantiate host
//     injection for tests; default host is WXWebAssembly)
//   - options.instantiateWxWasmFn (test/integration injection)
// Every non-canonical package path fails closed with
// WX_WASM_NON_CANONICAL_CORE_PATH before any instantiate attempt.
// `options.expectedExports` is rejected: the unified core is pinned to the
// strict audit-core ABI 5 profile (no widening).
// Success result: instantiateWxWasm result plus `corePath`, `coreBrFallback`,
// `attemptedPaths`, `coreAbiVersion`, `capabilities`.
export async function loadWxCoreWasm(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('loadWxCoreWasm: options must be a plain object');
  if (options.expectedExports !== undefined) {
    throw optionError('options.expectedExports is not supported by loadWxCoreWasm: the unified core is pinned to the strict audit-core ABI 5 profile');
  }
  const nonCanonicalPathError = (badPath) => new WxWasmLoaderError(
    `loadWxCoreWasm(${badPath}): only the canonical unified core package paths ${CANONICAL_CORE_WASM_PACKAGE_PATHS.join(' / ')} are loadable (single unified core inside the audit-wasm/ subpackage); explicit packagePath must normalize to one of them`,
    WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH,
    { phase: 'core-load', path: badPath },
  );
  const rawPath = options.packagePath !== undefined ? options.packagePath : WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;
  const cleanPath = cleanPackageWasmPath(rawPath);
  if (!isCanonicalCoreWasmPackagePath(cleanPath)) throw nonCanonicalPathError(cleanPath);
  let explicitBrCandidate = null;
  if (options.brPackagePath !== undefined && options.brPackagePath !== null) {
    if (typeof options.brPackagePath !== 'string' || options.brPackagePath.length === 0) {
      throw optionError(`options.brPackagePath must be a non-empty string, got ${describeValue(options.brPackagePath)}`);
    }
    explicitBrCandidate = cleanPackageWasmPath(options.brPackagePath);
    if (!isCanonicalCoreWasmPackagePath(explicitBrCandidate)) throw nonCanonicalPathError(explicitBrCandidate);
  }
  if (options.brFallback !== undefined && typeof options.brFallback !== 'boolean') {
    throw optionError('options.brFallback must be a boolean');
  }
  const isBrInput = /\.wasm\.br$/i.test(cleanPath);
  const brCandidate = isBrInput
    ? null
    : (explicitBrCandidate !== null ? explicitBrCandidate : coreWasmBrPath(cleanPath));
  const instantiateFn = options.instantiateWxWasmFn !== undefined ? options.instantiateWxWasmFn : instantiateWxWasm;
  if (typeof instantiateFn !== 'function') {
    throw optionError(`options.instantiateWxWasmFn must be a function, got ${describeValue(options.instantiateWxWasmFn)}`);
  }
  const loaderOptions = { profile: WX_WASM_CORE_PROFILE };
  for (const key of ['host', 'hostKind', 'imports']) {
    if (options[key] !== undefined) loaderOptions[key] = options[key];
  }
  const brFallbackEnabled = options.brFallback !== false
    && brCandidate !== null
    && brCandidate !== cleanPath;

  const attempt = async (candidatePath) => {
    const raw = await instantiateFn(candidatePath, { ...loaderOptions });
    if (!raw || (typeof raw !== 'object' && typeof raw !== 'function') || Array.isArray(raw)) {
      throw new WxWasmLoaderError(
        `loadWxCoreWasm(${candidatePath}): instantiate returned ${describeValue(raw)}`,
        WX_WASM_ERROR_CODES.INVALID_RESULT,
        { phase: 'core-load', path: candidatePath },
      );
    }
    const exportsObj = raw.exports
      || (raw.instance && typeof raw.instance === 'object' && raw.instance.exports)
      || null;
    if (!exportsObj || typeof exportsObj !== 'object' || Array.isArray(exportsObj)) {
      throw new WxWasmLoaderError(
        `loadWxCoreWasm(${candidatePath}): instantiate result exposes no exports object`,
        WX_WASM_ERROR_CODES.INVALID_RESULT,
        { phase: 'core-load', path: candidatePath },
      );
    }
    // Idempotent re-validation: injected loaders get the same strict ABI 5
    // check as instantiateWxWasm(path, { profile: 'audit-core' }).
    const validated = validateWasmExports(exportsObj, { profile: WX_WASM_CORE_PROFILE });
    const abi = verifyCoreWasmAbi(validated, candidatePath);
    return {
      result: raw,
      exportsObj: validated,
      abi,
    };
  };

  const attempts = [];
  let primaryError;
  try {
    const first = await attempt(cleanPath);
    attempts.push({ path: cleanPath, ok: true });
    const result = {
      ...first.result,
      exports: first.exportsObj,
      corePath: cleanPath,
      coreBrFallback: false,
      attemptedPaths: attempts.map((a) => a.path),
      coreAbiVersion: first.abi.abiVersion,
      capabilities: first.abi.capabilities,
    };
    if (result.exportNames === undefined && result.exports) result.exportNames = Object.keys(result.exports);
    if (result.exportCount === undefined && result.exports) result.exportCount = result.exportNames.length;
    return result;
  } catch (e) {
    primaryError = e;
    const code = e && typeof e === 'object' ? (e.code || e.errCode || null) : null;
    attempts.push({ path: cleanPath, ok: false, code, message: errorMessage(e) });
    const retryable = e instanceof WxWasmLoaderError
      ? CORE_RETRYABLE_ERROR_CODES.has(e.code)
      : true;
    if (!retryable || !brFallbackEnabled) {
      if (e && typeof e === 'object' && e.attempts === undefined) e.attempts = attempts;
      throw e;
    }
  }

  try {
    const second = await attempt(brCandidate);
    attempts.push({ path: brCandidate, ok: true });
    const result = {
      ...second.result,
      exports: second.exportsObj,
      corePath: brCandidate,
      coreBrFallback: true,
      attemptedPaths: attempts.map((a) => a.path),
      coreAbiVersion: second.abi.abiVersion,
      capabilities: second.abi.capabilities,
    };
    if (result.exportNames === undefined && result.exports) result.exportNames = Object.keys(result.exports);
    if (result.exportCount === undefined && result.exports) result.exportCount = result.exportNames.length;
    return result;
  } catch (brError) {
    const code = brError && typeof brError === 'object' ? (brError.code || brError.errCode || null) : null;
    attempts.push({ path: brCandidate, ok: false, code, message: errorMessage(brError) });
    if (brError instanceof WxWasmLoaderError && !CORE_RETRYABLE_ERROR_CODES.has(brError.code)) {
      // ABI/export/result validation failure on the .br twin: surface it
      // fail-closed with the plain attempt kept as primaryError context.
      if (brError.primaryError === undefined) brError.primaryError = primaryError;
      if (brError.brPath === undefined) brError.brPath = brCandidate;
      if (brError.attempts === undefined) brError.attempts = attempts;
      throw brError;
    }
    throw new WxWasmLoaderError(
      `loadWxCoreWasm: neither "${cleanPath}" nor "${brCandidate}" could be instantiated (${errorMessage(primaryError)}; ${errorMessage(brError)})`,
      WX_WASM_ERROR_CODES.CORE_UNAVAILABLE,
      {
        phase: 'core-load',
        path: cleanPath,
        brPath: brCandidate,
        attempts,
        cause: brError,
        primaryError,
      },
    );
  }
}
