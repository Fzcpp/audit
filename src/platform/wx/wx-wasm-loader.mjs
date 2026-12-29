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
// - 宿主可注入（options.host / byteHost / readBytes / fetch / bytes），默认按
//   globalThis.WXWebAssembly → WebAssembly 适配；标准 WebAssembly 或不支持路径
//   字符串（或路径 instantiate 失败）时走 arrayBuffer + instantiate 兜底
//   （不使用流式编译，也不隐式发起远程下载）。
// - 导出名列表校验（37 exports 布局内核 v2-only / 18 exports 字体整形 / 112 exports
//   统一 audit-core profile，或调用方显式 expectedExports 非空列表）；缺导出、
//   类型不符、结果形状畸形或 audit-core profile 出现额外未声明导出一律抛
//   WxWasmLoaderError，绝不伪造成功。既有 layout/font profile 的校验语义保持不变。
// - M186 单核加载面：loadWxCoreWasm 以 audit-core profile 优先加载
//   audit_core.wasm（plain），宿主无法实例化时回退 .wasm.br 孪生一次；导出/ABI
//   （air_core_abi_version===1、air_core_capabilities 已知掩码）校验失败绝不重试
//   掩盖，双缺失抛 WX_WASM_CORE_UNAVAILABLE。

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
  FALLBACK_UNAVAILABLE: 'WX_WASM_FALLBACK_UNAVAILABLE',
  FALLBACK_FAILED: 'WX_WASM_FALLBACK_FAILED',
  CORE_UNAVAILABLE: 'WX_WASM_CORE_UNAVAILABLE',
  CORE_ABI_INVALID: 'WX_WASM_CORE_ABI_INVALID',
});

export const WX_WASM_CORE_PROFILE = 'audit-core';
export const WX_WASM_CORE_ABI_VERSION = 1;
export const WX_WASM_CORE_CAPABILITY_MASK = 0x7e;
export const WX_WASM_CORE_PACKAGE_PATHS = WX_ENTRY_AUDIT_CORE_WASM_PATHS;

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

// 布局内核（crates/audit-layout-kernel/dist/audit_layout_kernel.wasm）当前 dist 的
// 完整导出名（37 项：34 个 ABI v2 air_layout_* 导出 + memory + 2 个内部 global；
// Phase E 起只保留 v2 导出命名空间，旧 23 个 audit_* v1 导出已删除）。完整列表
// 用于观测与对拍；加载器默认要求 REQUIRED_EXPORTS（34 个 air_layout_* + memory），
// 不强制 __data_end/__heap_base（docs/07 §4.4 要求 ABI 不导出 Global，iOS 重建去掉后
// 不应阻断加载）。
export const AUDIT_LAYOUT_KERNEL_EXPORTS = Object.freeze([
  'memory',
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
  '__data_end',
  '__heap_base',
]);

export const AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS = Object.freeze([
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
  'memory',
]);


// 字体整形（crates/audit-font-shaper/dist/audit_font_shaper.wasm）当前 dist 的
// 完整导出名（18 项：15 个函数 + memory + 2 个内部 global；M525 增加
// fs_glyph_bbox 字形墨迹包围盒导出）；必需列表不含 __data_end/__heap_base，
// 原因同布局内核。
export const AUDIT_FONT_SHAPER_EXPORTS = Object.freeze([
  'memory',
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
  '__data_end',
  '__heap_base',
]);

export const AUDIT_FONT_SHAPER_REQUIRED_EXPORTS = Object.freeze([
  'fs_input_capacity',
  'fs_input_ensure_capacity',
  'fs_input_ptr',
  'fs_parse_face',
  'fs_units_per_em',
  'fs_font_hash',
  'fs_ascender_px',
  'fs_descender_px',
  'fs_line_height_px',
  'fs_advance_of',
  'fs_kern_of',
  'fs_output_ptr',
  'fs_fill_advances',
  'fs_check_shaping',
  'memory',
]);

// 统一 audit-core（P6 persistent core，audit_core.wasm）导出契约：四个命名空间
// 共 107 个导出（34 air_layout_* + 15 air_style_* + 43 air_render_* + 15 fs_*），
// 加 air_core_abi_version / air_core_capabilities / memory / __data_end / __heap_base
// 共 112 个完整导出名；必需列表 110 项不强制 __data_end/__heap_base（与既有
// layout/font profile 的 ABI 不导出 Global 策略一致）。audit-core profile 额外
// fail-closed 拒绝任何未声明的额外导出。
export const AUDIT_CORE_NAMESPACE_EXPORTS = Object.freeze([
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

export const AUDIT_CORE_EXPORTS = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_EXPORTS,
  'air_core_abi_version',
  'air_core_capabilities',
  'memory',
  '__data_end',
  '__heap_base',
]);

export const AUDIT_CORE_REQUIRED_EXPORTS = Object.freeze([
  ...AUDIT_CORE_NAMESPACE_EXPORTS,
  'air_core_abi_version',
  'air_core_capabilities',
  'memory',
]);

export const WASM_EXPORT_PROFILES = Object.freeze({
  'audit-layout-kernel': Object.freeze({
    profile: 'audit-layout-kernel',
    exportNames: AUDIT_LAYOUT_KERNEL_EXPORTS,
    requiredExports: AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
    expectedExportCount: AUDIT_LAYOUT_KERNEL_EXPORTS.length,
  }),
  'audit-font-shaper': Object.freeze({
    profile: 'audit-font-shaper',
    exportNames: AUDIT_FONT_SHAPER_EXPORTS,
    requiredExports: AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
    expectedExportCount: AUDIT_FONT_SHAPER_EXPORTS.length,
  }),
  'audit-core': Object.freeze({
    profile: 'audit-core',
    exportNames: AUDIT_CORE_EXPORTS,
    requiredExports: AUDIT_CORE_REQUIRED_EXPORTS,
    expectedExportCount: AUDIT_CORE_EXPORTS.length,
    rejectUnexpectedExports: true,
  }),
});

// M58: prebuilt required-export lookup sets, keyed by profile name.
// The profile objects themselves are frozen (not extensible), so the sets
// live in this private map and are never exposed. The sets are shared
// read-only across calls: resolveExpectedExports copies-on-write (a fresh
// Set) before merging caller-supplied extra exports, so a profile-only
// call never allocates and one caller's extras can never widen the
// process-wide required set for later callers.
const WASM_PROFILE_REQUIRED_SETS = Object.freeze(
  Object.fromEntries(
    Object.entries(WASM_EXPORT_PROFILES).map(([name, profile]) => [name, new Set(profile.requiredExports)]),
  ),
);
// M106: strict profiles (audit-core) reject any export outside the full
// declared export set. The shared Set is read-only; caller-supplied extra
// expectedExports clone it before adding (copy-on-write), same contract as
// WASM_PROFILE_REQUIRED_SETS.
const WASM_PROFILE_ALLOWED_SETS = Object.freeze(
  Object.fromEntries(
    Object.entries(WASM_EXPORT_PROFILES)
      .filter(([, profile]) => profile.rejectUnexpectedExports === true)
      .map(([name, profile]) => [name, new Set(profile.exportNames)]),
  ),
);

const HOST_KINDS = Object.freeze(['wxwebassembly', 'webassembly', 'injected']);
const HOST_KIND_SET = new Set(HOST_KINDS);
const LOADER_MODES = Object.freeze(['auto', 'wx-path', 'bytes']);
const LOADER_MODE_SET = new Set(LOADER_MODES);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isByteSource(v) {
  return v instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)
    || ArrayBuffer.isView(v);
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
  const { expectedNames, profileName, allowedSet } = resolveExpectedExports(options);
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
  if (typeof WebAssembly !== 'undefined' && WebAssembly && host === WebAssembly) return 'webassembly';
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
  if (typeof WebAssembly !== 'undefined' && hasInstantiate(WebAssembly)) {
    return { host: WebAssembly, hostKind: 'webassembly', hostSource: 'WebAssembly' };
  }
  throw new WxWasmLoaderError(
    'instantiateWxWasm: no wasm host available (WXWebAssembly/WebAssembly are undefined and options.host was not provided)',
    WX_WASM_ERROR_CODES.HOST_UNAVAILABLE,
    { phase: 'host' },
  );
}

function resolveByteHost(options, hostInfo, purpose) {
  if (Object.prototype.hasOwnProperty.call(options, 'byteHost') && options.byteHost !== undefined) {
    if (!hasInstantiate(options.byteHost)) {
      throw new WxWasmLoaderError(
        'options.byteHost must expose instantiate(ArrayBuffer|ArrayBufferView, imports)',
        WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE,
        { phase: 'bytes-host' },
      );
    }
    return { host: options.byteHost, hostKind: inferHostKind(options.byteHost), hostSource: 'options.byteHost' };
  }
  if (hostInfo.hostKind === 'webassembly') return hostInfo;
  if (purpose === 'primary' && hostInfo.hostKind === 'injected') return hostInfo;
  if (typeof WebAssembly !== 'undefined' && hasInstantiate(WebAssembly) && WebAssembly !== hostInfo.host) {
    return { host: WebAssembly, hostKind: 'webassembly', hostSource: 'WebAssembly' };
  }
  return null;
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

async function fetchWasmBytes(fetchFn, cleanPath) {
  const res = await fetchFn(cleanPath);
  if (!res) throw new Error(`fetch(${cleanPath}) returned ${describeValue(res)}`);
  let buf;
  if (typeof res.arrayBuffer === 'function') {
    // 小游戏 fetch 不是标准 Response：不读 ok/status，也不走流式编译，只认 arrayBuffer()。
    buf = await res.arrayBuffer();
  } else if (isByteSource(res)) {
    buf = res;
  } else {
    throw new Error(`fetch(${cleanPath}) response must expose arrayBuffer() (non-standard wx fetch still provides arrayBuffer; streaming compile is not used)`);
  }
  if (!isByteSource(buf)) {
    throw new Error(`fetch(${cleanPath}).arrayBuffer() must resolve to an ArrayBuffer or ArrayBufferView, got ${describeValue(buf)}`);
  }
  return buf;
}

async function readWasmBytes(options, cleanPath) {
  if (options.bytes !== undefined) return options.bytes;
  let source = null;
  try {
    if (typeof options.readBytes === 'function') {
      source = 'options.readBytes';
      const out = await options.readBytes(cleanPath);
      if (!isByteSource(out)) {
        throw new Error(`readBytes(${cleanPath}) must return an ArrayBuffer or ArrayBufferView, got ${describeValue(out)}`);
      }
      return out;
    }
    if (typeof options.fetch === 'function') {
      source = 'options.fetch';
      return await fetchWasmBytes(options.fetch, cleanPath);
    }
  } catch (e) {
    throw new WxWasmLoaderError(
      `instantiateWxWasm(${cleanPath}): failed to load wasm bytes via ${source}: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.FALLBACK_FAILED,
      { phase: 'bytes-source', path: cleanPath, cause: e },
    );
  }
  throw new WxWasmLoaderError(
    `instantiateWxWasm(${cleanPath}): no wasm bytes source configured (provide options.bytes, options.readBytes(path), or options.fetch(path))`,
    WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE,
    { phase: 'bytes-source', path: cleanPath },
  );
}

async function loadViaBytes(byteHostInfo, options, cleanPath, imports, phase) {
  const bytes = await readWasmBytes(options, cleanPath);
  let raw;
  try {
    raw = await byteHostInfo.host.instantiate(bytes, imports);
  } catch (e) {
    throw new WxWasmLoaderError(
      `instantiateWxWasm(${cleanPath}): byte instantiate failed: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.FALLBACK_FAILED,
      { phase: `${phase}-instantiate`, path: cleanPath, cause: e, hostKind: byteHostInfo.hostKind },
    );
  }
  return normalizeInstantiateResult(raw, cleanPath, `${phase}-instantiate`);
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
  const { cleanPath, hostInfo, mode, usedByteFallback, norm, expected, fallbackReason } = entry;
  const exportNames = Object.keys(norm.exports);
  return {
    path: cleanPath,
    hostSource: hostInfo.hostSource,
    hostKind: hostInfo.hostKind,
    mode,
    usedByteFallback,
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
    fallbackReason: fallbackReason === undefined ? null : fallbackReason,
  };
}

function hasFallbackBytesSource(options) {
  return options.bytes !== undefined || typeof options.readBytes === 'function' || typeof options.fetch === 'function';
}

// 加载并实例化包内 wasm。
// 签名：instantiateWxWasm(packagePath, options = {}) → Promise<结果对象>
// 结果对象字段：path、hostSource、hostKind、mode（'wx-path'|'bytes'|'bytes-fallback'）、
// usedByteFallback、validatedExports、profile、expectedExports、exportCount、
// exportNames、instance、module、exports、fallbackReason。
// options：host/hostKind/mode/imports/profile/expectedExports/bytes/readBytes/fetch/
// byteHost/allowByteFallback。失败抛 WxWasmLoaderError（code/errCode 见
// WX_WASM_ERROR_CODES），绝不把失败伪装为成功。
export async function instantiateWxWasm(packagePath, options = {}) {
  if (!isPlainObject(options)) throw new TypeError('instantiateWxWasm: options must be a plain object');
  const cleanPath = cleanPackageWasmPath(packagePath);

  const mode = options.mode === undefined ? 'auto' : options.mode;
  if (typeof mode !== 'string' || !LOADER_MODE_SET.has(mode)) {
    throw optionError(`options.mode must be one of ${LOADER_MODES.join(', ')}, got ${describeValue(options.mode)}`);
  }
  if (options.imports !== undefined && !isPlainObject(options.imports)) {
    throw optionError('options.imports must be a plain object');
  }
  if (options.readBytes !== undefined && typeof options.readBytes !== 'function') {
    throw optionError('options.readBytes must be a function');
  }
  if (options.fetch !== undefined && typeof options.fetch !== 'function') {
    throw optionError('options.fetch must be a function');
  }
  if (options.bytes !== undefined && !isByteSource(options.bytes)) {
    throw optionError(`options.bytes must be an ArrayBuffer or ArrayBufferView, got ${describeValue(options.bytes)}`);
  }
  if (options.allowByteFallback !== undefined && typeof options.allowByteFallback !== 'boolean') {
    throw optionError('options.allowByteFallback must be a boolean');
  }
  const expected = resolveExpectedExports(options);
  const imports = options.imports === undefined ? {} : options.imports;
  const hostInfo = resolveHost(options);
  const effectiveMode = mode === 'auto'
    ? (hostInfo.hostKind === 'webassembly' ? 'bytes' : 'wx-path')
    : mode;

  if (effectiveMode === 'bytes') {
    const byteHostInfo = resolveByteHost(options, hostInfo, 'primary');
    if (!byteHostInfo) {
      throw new WxWasmLoaderError(
        `instantiateWxWasm(${cleanPath}): byte instantiate requested but no byte-capable WebAssembly host is available`,
        WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE,
        { phase: 'bytes-host', path: cleanPath },
      );
    }
    const norm = validateLoadedExports(await loadViaBytes(byteHostInfo, options, cleanPath, imports, 'bytes'), options, cleanPath);
    return buildResult({ cleanPath, hostInfo: byteHostInfo, mode: 'bytes', usedByteFallback: false, norm, expected });
  }

  let pathError = null;
  try {
    const raw = await hostInfo.host.instantiate(cleanPath, imports);
    const norm = validateLoadedExports(normalizeInstantiateResult(raw, cleanPath, 'wx-path'), options, cleanPath);
    return buildResult({ cleanPath, hostInfo, mode: 'wx-path', usedByteFallback: false, norm, expected });
  } catch (e) {
    if (e instanceof WxWasmLoaderError
      && (e.code === WX_WASM_ERROR_CODES.INVALID_RESULT
        || e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS
        || e.code === WX_WASM_ERROR_CODES.EXPORTS_INVALID
        || e.code === WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS)) {
      // 结果形状/导出 ABI 失败不得用字节兜底掩盖（fail-closed）。
      throw e;
    }
    if (e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INSTANTIATE_FAILED) {
      pathError = e;
    } else {
      pathError = new WxWasmLoaderError(
        `instantiateWxWasm(${cleanPath}): WXWebAssembly.instantiate(path) failed: ${errorMessage(e)}`,
        WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
        { phase: 'wx-path', path: cleanPath, cause: e, hostKind: hostInfo.hostKind },
      );
    }
  }

  if (!hasFallbackBytesSource(options) || options.allowByteFallback === false) throw pathError;

  let byteHostInfo = null;
  try {
    byteHostInfo = resolveByteHost(options, hostInfo, 'fallback');
  } catch (e) {
    if (e instanceof WxWasmLoaderError) {
      if (e.path === undefined) e.path = cleanPath;
      if (e.primaryError === undefined) e.primaryError = pathError;
    }
    throw e;
  }
  if (!byteHostInfo) {
    throw new WxWasmLoaderError(
      `instantiateWxWasm(${cleanPath}): path instantiate failed (${errorMessage(pathError)}) and no byte-capable WebAssembly host is available for fallback`,
      WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE,
      { phase: 'bytes-host', path: cleanPath, cause: pathError, primaryError: pathError },
    );
  }

  let norm;
  try {
    norm = await loadViaBytes(byteHostInfo, options, cleanPath, imports, 'bytes-fallback');
  } catch (e) {
    if (e instanceof WxWasmLoaderError) {
      if (e.path === undefined) e.path = cleanPath;
      if (e.primaryError === undefined) e.primaryError = pathError;
      throw e;
    }
    throw new WxWasmLoaderError(
      `instantiateWxWasm(${cleanPath}): byte fallback failed: ${errorMessage(e)}`,
      WX_WASM_ERROR_CODES.FALLBACK_FAILED,
      { phase: 'bytes-fallback', path: cleanPath, cause: e, primaryError: pathError },
    );
  }
  validateLoadedExports(norm, options, cleanPath);
  return buildResult({
    cleanPath,
    hostInfo: byteHostInfo,
    mode: 'bytes-fallback',
    usedByteFallback: true,
    norm,
    expected,
    fallbackReason: errorMessage(pathError),
  });
}

// M186: single unified-core load path (audit_core.wasm / audit_core.wasm.br,
// 112-export `audit-core` profile). Plain `.wasm` is attempted first; when the
// host cannot instantiate it (missing file / compile failure in path mode) the
// brotli twin `.wasm.br` is attempted once. Export/ABI validation failures are
// never masked by the `.br` retry, and when both candidates fail the loader
// throws a typed WX_WASM_CORE_UNAVAILABLE error listing every attempt.
const CORE_RETRYABLE_ERROR_CODES = new Set([
  WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
  WX_WASM_ERROR_CODES.FALLBACK_FAILED,
  WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE,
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

// Validate the unified core ABI probes fail-closed: `air_core_abi_version()`
// must return 1 and `air_core_capabilities()` a known bitmask (reserved bit 0
// clear, no bits outside 0x7e) carrying both the layout (0x2) and font (0x10)
// capability bits the wx boot path relies on (mirrors build-wx
// validateAuditCoreArtifact, font-core-adapter and layout-options requirements;
// callers that need an extra namespace bit still gate on the returned mask).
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
  if (version !== WX_WASM_CORE_ABI_VERSION) {
    throw fail(`air_core_abi_version() returned ${describeValue(version)} (expected ${WX_WASM_CORE_ABI_VERSION})`);
  }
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
  if ((mask & ~WX_WASM_CORE_CAPABILITY_MASK) !== 0) {
    throw fail(`air_core_capabilities() carries unknown bits (mask ${mask}; known mask 0x7e)`);
  }
  if ((mask & 0x12) !== 0x12) {
    throw fail(`air_core_capabilities() mask ${mask} lacks the required layout(0x2)/font(0x10) capability bits`);
  }
  return { abiVersion: version, capabilities: mask };
}

// Load the unified persistent core through the wx wasm loader's `audit-core`
// profile (112 exports, strict unexpected-export rejection, ABI probe).
// Signature mirrors instantiateWxWasm's options object plus:
//   - options.packagePath (default WX_ENTRY_AUDIT_CORE_WASM_PATHS.core)
//   - options.brPackagePath (explicit .wasm.br twin; default `${path}.br`)
//   - options.brFallback (default true; skipped for explicit `.wasm.br` input,
//     `bytes` input or `mode: 'bytes'`; an injected instantiateWxWasmFn
//     receives both candidate paths)
//   - options.instantiateWxWasmFn (test/integration injection)
// `options.expectedExports` is rejected: the unified core is pinned to the
// strict 112-export audit-core profile (no widening).
// Success result: instantiateWxWasm result plus `corePath`, `coreBrFallback`,
// `attemptedPaths`, `coreAbiVersion`, `capabilities`.
export async function loadWxCoreWasm(options = {}) {
  if (!isPlainObject(options)) throw new TypeError('loadWxCoreWasm: options must be a plain object');
  if (options.expectedExports !== undefined) {
    throw optionError('options.expectedExports is not supported by loadWxCoreWasm: the unified core is pinned to the strict 112-export audit-core profile');
  }
  const rawPath = options.packagePath !== undefined ? options.packagePath : WX_ENTRY_AUDIT_CORE_WASM_PATHS.core;
  const cleanPath = cleanPackageWasmPath(rawPath);
  if (options.brPackagePath !== undefined && options.brPackagePath !== null) {
    if (typeof options.brPackagePath !== 'string' || options.brPackagePath.length === 0) {
      throw optionError(`options.brPackagePath must be a non-empty string, got ${describeValue(options.brPackagePath)}`);
    }
  }
  if (options.brFallback !== undefined && typeof options.brFallback !== 'boolean') {
    throw optionError('options.brFallback must be a boolean');
  }
  const isBrInput = /\.wasm\.br$/i.test(cleanPath);
  const brCandidate = isBrInput
    ? null
    : (options.brPackagePath !== undefined && options.brPackagePath !== null
      ? cleanPackageWasmPath(options.brPackagePath)
      : coreWasmBrPath(cleanPath));
  const instantiateFn = options.instantiateWxWasmFn !== undefined ? options.instantiateWxWasmFn : instantiateWxWasm;
  if (typeof instantiateFn !== 'function') {
    throw optionError(`options.instantiateWxWasmFn must be a function, got ${describeValue(options.instantiateWxWasmFn)}`);
  }
  const loaderOptions = { profile: WX_WASM_CORE_PROFILE };
  for (const key of ['host', 'hostKind', 'byteHost', 'mode', 'imports', 'readBytes', 'fetch', 'bytes', 'allowByteFallback']) {
    if (options[key] !== undefined) loaderOptions[key] = options[key];
  }
  const brFallbackEnabled = options.brFallback !== false
    && brCandidate !== null
    && brCandidate !== cleanPath
    && options.bytes === undefined
    && options.mode !== 'bytes';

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
    // Idempotent re-validation: injected loaders get the same strict 112-export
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
