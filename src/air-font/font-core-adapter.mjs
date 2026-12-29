/**
 * Pure JS adapter for the unified persistent core font-shaper namespace (`fs_*`, 15 exports).
 *
 * A host injects the unified core exports table and shared linear memory (or a
 * `{ exports, memory }` wrapper, a wasm Instance, or a raw exports table); this
 * module validates the injected binding fail-closed and exposes typed calls for
 * the font-shaper namespace:
 *
 *   - input staging: inputPtr / inputCapacity / ensureInputCapacity / stageInput /
 *     stageCodePoints -> fs_input_ptr / fs_input_capacity /
 *     fs_input_ensure_capacity
 *   - face loading: parseFace -> fs_parse_face
 *   - face metrics: unitsPerEm / fontHash / ascenderPx / descenderPx /
 *     lineHeightPx -> fs_units_per_em / fs_font_hash / fs_ascender_px /
 *     fs_descender_px / fs_line_height_px
 *   - queries: advanceOf / kernOf / glyphBBox / checkShaping / fillAdvances /
 *     outputPtr -> fs_advance_of / fs_kern_of / fs_glyph_bbox /
 *     fs_check_shaping / fs_fill_advances / fs_output_ptr
 *
 * The mission-listed ABI names are also exposed as snake_case aliases
 * (`input_ensure_capacity`, `input_ptr`, `input_capacity`, `parse_face`,
 * `advance_of`, `kern_of`, `glyph_bbox`, `check_shaping`, `fill_advances`).
 *
 * Fail-closed validation:
 *   - all 15 `fs_*` functions must be present and callable, and one memory-like
 *     object (a non-empty ArrayBuffer-backed memory; exports.memory, a wrapper
 *     memory, or a memory option) must resolve without conflict;
 *   - injected unified-core surfaces (`air_core_abi_version` /
 *     `air_core_capabilities`, any `air_core_*` or foreign namespace key, or a
 *     wrapper-declared capability mask) must report core ABI version 1, a valid
 *     capability mask (reserved bit 0 clear, no bits outside 0x7e) carrying the
 *     font namespace bit (0x10), and wrapper masks must agree with export masks;
 *   - every export call is wrapped: traps become EXPORT_CALL_FAILED, malformed
 *     result types/ranges become INVALID_RESULT, and native failure statuses map
 *     to typed errors (`PARSE_FAILED`, `GLYPH_BBOX_FAILED`,
 *     `FILL_ADVANCES_FAILED`, `CHECK_SHAPING_FAILED`) with nativeCode details;
 *   - pointers are re-read from the live memory buffer after every call that may
 *     grow memory (never cached across calls), ranges are bounds- and
 *     alignment-checked, and zero-count reads never dereference a pointer.
 *
 * The adapter is stateless: it does not cache parsed faces or advance values and
 * does not alter `font-shaper.mjs`. The font namespace has one process-global
 * engine slot; calling parseFace replaces the active face, and fillAdvances /
 * checkShaping overwrite the shared input staging bytes (stage font bytes again
 * before the next parseFace). Pure JS + WebAssembly only: no Node built-ins, no
 * host globals, no dynamic code generation, LF endings.
 */

export const FONT_CORE_NAMESPACE = 'font';
export const FONT_CORE_ABI_VERSION = 1;

export const FONT_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1 << 0,
  LAYOUT: 1 << 1,
  STYLE: 1 << 2,
  RENDER: 1 << 3,
  FONT: 1 << 4,
  SHARED_MEMORY: 1 << 5,
  ZERO_COPY_ARENA: 1 << 6,
});

export const FONT_CORE_KNOWN_CAPABILITIES = 0x7e;

export const FONT_CORE_REQUIRED_FUNCTIONS = Object.freeze([
  'fs_input_ptr',
  'fs_input_capacity',
  'fs_input_ensure_capacity',
  'fs_parse_face',
  'fs_units_per_em',
  'fs_font_hash',
  'fs_ascender_px',
  'fs_descender_px',
  'fs_line_height_px',
  'fs_advance_of',
  'fs_kern_of',
  'fs_glyph_bbox',
  'fs_output_ptr',
  'fs_fill_advances',
  'fs_check_shaping',
]);

export const FONT_CORE_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...FONT_CORE_REQUIRED_FUNCTIONS,
]);

export const FONT_CORE_PARSE_STATUS = Object.freeze({
  OK: 0,
  UNKNOWN_MAGIC: 1,
  FACE_INDEX_OUT_OF_BOUNDS: 2,
  MALFORMED_FONT: 3,
  NO_HEAD_TABLE: 4,
  NO_HHEA_TABLE: 5,
  NO_MAXP_TABLE: 6,
  INVALID_FONT_SIZE: 7,
  ZERO_UNITS_PER_EM: 8,
  UNSUPPORTED_CMAP_FORMAT: 9,
});

export const FONT_CORE_GLYPH_BBOX_STATUS = Object.freeze({
  OK: 0,
  NO_FACE: 1,
  NO_GLYPH: 2,
  NO_OUTLINE: 3,
});

export const FONT_CORE_SHAPING = Object.freeze({
  OK: 0,
  UNSUPPORTED_LIGATURE: 41,
  UNSUPPORTED_CONTEXTUAL: 42,
});

export const FONT_CORE_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INJECTION_CONFLICT: 'INJECTION_CONFLICT',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  MISSING_EXPORTS: 'MISSING_EXPORTS',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_UNSUPPORTED: 'CAPABILITY_UNSUPPORTED',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  MEMORY_OUT_OF_BOUNDS: 'MEMORY_OUT_OF_BOUNDS',
  MEMORY_ALIGNMENT: 'MEMORY_ALIGNMENT',
  DISPOSED: 'DISPOSED',
  INVALID_INPUT_LENGTH: 'INVALID_INPUT_LENGTH',
  INPUT_CAPACITY_SHORT: 'INPUT_CAPACITY_SHORT',
  INVALID_FACE_INDEX: 'INVALID_FACE_INDEX',
  INVALID_FONT_SIZE: 'INVALID_FONT_SIZE',
  INVALID_CODE_POINT: 'INVALID_CODE_POINT',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  INVALID_RESULT: 'INVALID_RESULT',
  EXPORT_CALL_FAILED: 'EXPORT_CALL_FAILED',
  PARSE_FAILED: 'PARSE_FAILED',
  GLYPH_BBOX_FAILED: 'GLYPH_BBOX_FAILED',
  CHECK_SHAPING_FAILED: 'CHECK_SHAPING_FAILED',
  FILL_ADVANCES_FAILED: 'FILL_ADVANCES_FAILED',
});

const RESERVED_ERROR_KEYS = new Set([
  'name',
  'message',
  'code',
  'errorCode',
  'details',
  'stack',
]);

export class FontCoreAdapterError extends Error {
  constructor(message, code = FONT_CORE_ERROR.INVALID_OPTIONS, details = undefined) {
    super(message);
    this.name = 'FontCoreAdapterError';
    this.code = code;
    this.errorCode = code;
    const info = details && typeof details === 'object' ? details : {};
    this.details = Object.freeze({ ...info });
    for (const key of Object.keys(info)) {
      if (RESERVED_ERROR_KEYS.has(key)) continue;
      if (info[key] !== undefined) this[key] = info[key];
    }
  }
}

function adapterError(message, code, details = undefined) {
  return new FontCoreAdapterError(message, code, details);
}

function errorText(error) {
  try {
    if (error && error.message !== undefined) return String(error.message);
    return String(error);
  } catch (_error) {
    return '[unprintable error]';
  }
}

function describeValue(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint'
      || value === null || value === undefined || typeof value === 'symbol') {
      return String(value);
    }
    return Object.prototype.toString.call(value);
  } catch (_error) {
    return '[unprintable]';
  }
}

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function present(value) {
  return value !== undefined && value !== null;
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function hasEntry(entries, key) {
  return Object.prototype.hasOwnProperty.call(entries, key);
}

const MAX_U32 = 0xffffffff;
const MAX_CODE_POINT = 0x10ffff;
const MAX_STAGE_CODE_POINTS = Math.floor(MAX_U32 / 4);

// ---------------------------------------------------------------------------
// Memory and pointer helpers (always re-read memory.buffer after wasm calls)
// ---------------------------------------------------------------------------

function isArrayBufferLike(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    const length = buffer.byteLength;
    return typeof length === 'number' && Number.isFinite(length) && length > 0;
  } catch (_error) {
    return false;
  }
}

function validateMemoryLike(memory, source) {
  if (!isObjectLike(memory)) {
    throw adapterError(
      `font-core-adapter: memory from ${source} must be a WebAssembly memory-like object`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if (ArrayBuffer.isView(memory) || isArrayBufferLike(memory)) {
    throw adapterError(
      `font-core-adapter: memory from ${source} must expose .buffer, not be a bare buffer or view`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    throw adapterError(
      `font-core-adapter: memory.buffer getter from ${source} threw: ${errorText(res.error)}`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: res.error },
    );
  }
  if (!isArrayBufferLike(res.value)) {
    throw adapterError(
      `font-core-adapter: memory.buffer from ${source} must be a non-empty ArrayBuffer or SharedArrayBuffer`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  return memory;
}

function readMemoryBuffer(memory) {
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    throw adapterError(
      `font-core-adapter: memory.buffer getter threw: ${errorText(res.error)}`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { reason: 'buffer-getter', cause: res.error },
    );
  }
  if (!isArrayBufferLike(res.value)) {
    throw adapterError(
      'font-core-adapter: memory.buffer is not a non-empty ArrayBuffer or SharedArrayBuffer',
      FONT_CORE_ERROR.MEMORY_INVALID,
      { reason: 'invalid-buffer' },
    );
  }
  return res.value;
}

function assertMemoryRange(memory, pointer, byteLength, target, alignment = 1) {
  if (byteLength === 0) return null;
  const buffer = readMemoryBuffer(memory);
  if (pointer === 0) {
    throw adapterError(
      `font-core-adapter: ${target} pointer is null for ${byteLength} bytes`,
      FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS,
      { target, pointer, byteLength, reason: 'null-pointer' },
    );
  }
  if (alignment > 1 && pointer % alignment !== 0) {
    throw adapterError(
      `font-core-adapter: ${target} pointer ${pointer} is not ${alignment}-byte aligned`,
      FONT_CORE_ERROR.MEMORY_ALIGNMENT,
      { target, pointer, alignment },
    );
  }
  const end = pointer + byteLength;
  if (!Number.isSafeInteger(end) || end > buffer.byteLength) {
    throw adapterError(
      `font-core-adapter: ${target} range [${pointer}, ${end}) exceeds memory size ${buffer.byteLength}`,
      FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS,
      { target, pointer, byteLength, end, memoryByteLength: buffer.byteLength },
    );
  }
  return buffer;
}

function readOutputFloats(memory, pointer, count, exportName) {
  if (count === 0) return new Float32Array(0);
  const byteLength = count * 4;
  const buffer = assertMemoryRange(memory, pointer, byteLength, 'output', 4);
  const dv = new DataView(buffer, pointer, byteLength);
  const values = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    const value = dv.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) {
      throw adapterError(
        `font-core-adapter: ${exportName} output[${i}] is not finite`,
        FONT_CORE_ERROR.INVALID_RESULT,
        { exportName, index: i },
      );
    }
    values[i] = value;
  }
  return values;
}

// ---------------------------------------------------------------------------
// Value normalization and result checks
// ---------------------------------------------------------------------------

function toU32Result(value, exportName) {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < -0x80000000 || value > MAX_U32) {
    throw adapterError(
      `font-core-adapter: ${exportName}() returned a non-u32 result (${describeValue(value)})`,
      FONT_CORE_ERROR.INVALID_RESULT,
      { exportName, result: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
    );
  }
  return value >>> 0;
}

function toI32Result(value, exportName) {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < -0x80000000 || value > MAX_U32) {
    throw adapterError(
      `font-core-adapter: ${exportName}() returned a non-i32 result (${describeValue(value)})`,
      FONT_CORE_ERROR.INVALID_RESULT,
      { exportName, result: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
    );
  }
  return value | 0;
}

function toFiniteNumber(value, exportName) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw adapterError(
      `font-core-adapter: ${exportName}() returned a non-finite number (${describeValue(value)})`,
      FONT_CORE_ERROR.INVALID_RESULT,
      { exportName },
    );
  }
  return value;
}

function normalizeInputByteLength(value, label = 'byteLength') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw adapterError(
      `font-core-adapter: ${label} must be a uint32 integer, got ${describeValue(value)}`,
      FONT_CORE_ERROR.INVALID_INPUT_LENGTH,
      { label, value: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
    );
  }
  return value;
}

function normalizeFaceIndex(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw adapterError(
      `font-core-adapter: faceIndex must be a uint32 integer, got ${describeValue(value)}`,
      FONT_CORE_ERROR.INVALID_FACE_INDEX,
      { faceIndex: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
    );
  }
  return value >>> 0;
}

function normalizeFontSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw adapterError(
      `font-core-adapter: fontSizePx must be a positive finite number, got ${describeValue(value)}`,
      FONT_CORE_ERROR.INVALID_FONT_SIZE,
      { fontSizePx: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
    );
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded) || rounded <= 0) {
    throw adapterError(
      `font-core-adapter: fontSizePx ${value} is not representable as a positive f32`,
      FONT_CORE_ERROR.INVALID_FONT_SIZE,
      { fontSizePx: value },
    );
  }
  return rounded;
}

function normalizeCodePoint(value, label = 'codePoint') {
  if (typeof value === 'string') {
    let chars;
    try {
      chars = Array.from(value);
    } catch (error) {
      throw adapterError(
        `font-core-adapter: ${label} string could not be read: ${errorText(error)}`,
        FONT_CORE_ERROR.INVALID_CODE_POINT,
        { label, cause: error },
      );
    }
    if (chars.length !== 1) {
      throw adapterError(
        `font-core-adapter: ${label} string must contain exactly one code point, got ${describeValue(value)}`,
        FONT_CORE_ERROR.INVALID_CODE_POINT,
        { label, reason: 'string-not-single-code-point' },
      );
    }
    const cp = chars[0].codePointAt(0);
    if (cp === undefined || cp > MAX_CODE_POINT) {
      throw adapterError(
        `font-core-adapter: ${label} string does not encode a valid code point`,
        FONT_CORE_ERROR.INVALID_CODE_POINT,
        { label, reason: 'string-code-point-invalid' },
      );
    }
    return cp;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value >>> 0;
  }
  throw adapterError(
    `font-core-adapter: invalid ${label} ${describeValue(value)}`,
    FONT_CORE_ERROR.INVALID_CODE_POINT,
    { label, value: typeof value === 'number' && Number.isFinite(value) ? value : undefined },
  );
}

function collectCodePoints(input, label) {
  if (typeof input === 'string') {
    const cps = [];
    for (const ch of input) {
      const cp = ch.codePointAt(0);
      if (cp === undefined || cp > MAX_CODE_POINT) {
        throw adapterError(
          `font-core-adapter: ${label} contains an invalid code point`,
          FONT_CORE_ERROR.INVALID_CODE_POINT,
          { label, index: cps.length },
        );
      }
      cps.push(cp);
      if (cps.length > MAX_STAGE_CODE_POINTS) {
        throw adapterError(
          `font-core-adapter: ${label} exceeds the uint32 staged byte limit`,
          FONT_CORE_ERROR.INVALID_INPUT_LENGTH,
          { label, max: MAX_STAGE_CODE_POINTS },
        );
      }
    }
    return cps;
  }
  if (input === null || input === undefined) {
    throw adapterError(
      `font-core-adapter: ${label} must be a string or iterable of code points`,
      FONT_CORE_ERROR.INVALID_CODE_POINT,
      { label, reason: 'not-iterable' },
    );
  }
  let iteratorFn;
  try {
    iteratorFn = input[Symbol.iterator];
  } catch (error) {
    throw adapterError(
      `font-core-adapter: reading ${label}[Symbol.iterator] threw: ${errorText(error)}`,
      FONT_CORE_ERROR.INVALID_CODE_POINT,
      { label, cause: error },
    );
  }
  if (typeof iteratorFn !== 'function') {
    throw adapterError(
      `font-core-adapter: ${label} must be a string or iterable of code points`,
      FONT_CORE_ERROR.INVALID_CODE_POINT,
      { label, reason: 'not-iterable' },
    );
  }
  const cps = [];
  let index = 0;
  try {
    for (const item of input) {
      const cp = normalizeCodePoint(item, `${label}[${index}]`);
      cps.push(cp);
      index += 1;
      if (cps.length > MAX_STAGE_CODE_POINTS) {
        throw adapterError(
          `font-core-adapter: ${label} exceeds the uint32 staged byte limit`,
          FONT_CORE_ERROR.INVALID_INPUT_LENGTH,
          { label, max: MAX_STAGE_CODE_POINTS },
        );
      }
    }
  } catch (error) {
    if (error instanceof FontCoreAdapterError) throw error;
    throw adapterError(
      `font-core-adapter: iterating ${label} failed: ${errorText(error)}`,
      FONT_CORE_ERROR.INVALID_CODE_POINT,
      { label, cause: error },
    );
  }
  return cps;
}

function toByteView(value, label = 'bytes') {
  try {
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    const tag = Object.prototype.toString.call(value);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
      return new Uint8Array(value);
    }
  } catch (error) {
    throw adapterError(
      `font-core-adapter: ${label} could not be read: ${errorText(error)}`,
      FONT_CORE_ERROR.INVALID_ARGUMENT,
      { argument: label, cause: error },
    );
  }
  throw adapterError(
    `font-core-adapter: ${label} must be a Uint8Array, ArrayBuffer, SharedArrayBuffer, or ArrayBuffer view`,
    FONT_CORE_ERROR.INVALID_ARGUMENT,
    { argument: label, type: typeof value },
  );
}

const PARSE_STATUS_REASONS = Object.freeze({
  1: 'unknown-magic',
  2: 'face-index-out-of-bounds',
  3: 'malformed-font',
  4: 'no-head-table',
  5: 'no-hhea-table',
  6: 'no-maxp-table',
  7: 'invalid-font-size',
  8: 'zero-units-per-em',
  9: 'unsupported-cmap-format',
});

function parseStatusReason(code) {
  return PARSE_STATUS_REASONS[code] || 'unknown';
}

const BBOX_STATUS_REASONS = Object.freeze({
  1: 'no-face',
  2: 'no-glyph',
  3: 'no-outline',
});

function bboxStatusReason(code) {
  return BBOX_STATUS_REASONS[code] || 'unknown';
}

// ---------------------------------------------------------------------------
// Injection option parsing and binding validation
// ---------------------------------------------------------------------------

const CORE_INJECTION_KEYS = Object.freeze(['fontCore', 'core', 'unifiedCore']);
const EXPORTS_INJECTION_KEYS = Object.freeze([
  'fontExports',
  'fsExports',
  'wasmExports',
  'fontWasmExports',
  'exports',
  'coreExports',
]);
const INSTANCE_INJECTION_KEYS = Object.freeze([
  'fontInstance',
  'wasmInstance',
  'fontWasmInstance',
  'instance',
]);
const MEMORY_INJECTION_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'coreMemory',
  'fontMemory',
]);
const CAPABILITIES_INJECTION_KEYS = Object.freeze(['capabilities', 'airCoreCapabilities']);
const SOURCE_INJECTION_KEYS = Object.freeze([
  ...CORE_INJECTION_KEYS,
  ...EXPORTS_INJECTION_KEYS,
  ...INSTANCE_INJECTION_KEYS,
]);
const ALL_OPTION_KEYS = Object.freeze([
  ...SOURCE_INJECTION_KEYS,
  ...MEMORY_INJECTION_KEYS,
  ...CAPABILITIES_INJECTION_KEYS,
]);

const FOREIGN_NAMESPACE_PREFIXES = Object.freeze([
  'air_core_',
  'air_layout_',
  'air_style_',
  'air_render_',
]);

function readOptionEntries(options) {
  const entries = {};
  for (const key of ALL_OPTION_KEYS) {
    const res = readProp(options, key);
    if (!res.ok) {
      throw adapterError(
        `font-core-adapter: options.${key} getter threw: ${errorText(res.error)}`,
        FONT_CORE_ERROR.INVALID_OPTIONS,
        { key, cause: res.error },
      );
    }
    if (present(res.value)) entries[key] = res.value;
  }
  return entries;
}

function looksLikeRawFontExports(value) {
  if (!isObjectLike(value) || Array.isArray(value)) return false;
  let keys;
  try {
    keys = Object.keys(value);
  } catch (error) {
    throw adapterError(
      `font-core-adapter: exports keys could not be read: ${errorText(error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => key.startsWith('fs_')
    || FOREIGN_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function readWrapperField(value, field, key, errorCode) {
  const res = readProp(value, field);
  if (!res.ok) {
    throw adapterError(
      `font-core-adapter: ${key}.${field} getter threw: ${errorText(res.error)}`,
      errorCode,
      { source: `${key}.${field}`, cause: res.error },
    );
  }
  return res.value;
}

function readWrapperCapabilities(value, key) {
  const capsRes = readProp(value, 'capabilities');
  if (!capsRes.ok) {
    throw adapterError(
      `font-core-adapter: ${key}.capabilities getter threw: ${errorText(capsRes.error)}`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { source: `${key}.capabilities`, cause: capsRes.error },
    );
  }
  if (present(capsRes.value)) return capsRes.value;
  const altRes = readProp(value, 'airCoreCapabilities');
  if (!altRes.ok) {
    throw adapterError(
      `font-core-adapter: ${key}.airCoreCapabilities getter threw: ${errorText(altRes.error)}`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { source: `${key}.airCoreCapabilities`, cause: altRes.error },
    );
  }
  return altRes.value;
}

function extractCandidate(entry) {
  const { key, value } = entry;
  if (!isObjectLike(value)) {
    throw adapterError(
      `font-core-adapter: ${key} is not an exports table, wasm instance, or { exports, memory } binding`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { source: key, type: typeof value },
    );
  }
  const exportsRes = readProp(value, 'exports');
  if (!exportsRes.ok) {
    throw adapterError(
      `font-core-adapter: ${key}.exports getter threw: ${errorText(exportsRes.error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { source: key, cause: exportsRes.error },
    );
  }
  if (present(exportsRes.value)) {
    if (!isObjectLike(exportsRes.value)) {
      throw adapterError(
        `font-core-adapter: ${key}.exports is not an exports object`,
        FONT_CORE_ERROR.INVALID_EXPORTS,
        { source: key, reason: 'exports-not-object' },
      );
    }
    return {
      key,
      exports: exportsRes.value,
      wrapper: true,
      wrapperMemory: readWrapperField(value, 'memory', key, FONT_CORE_ERROR.MEMORY_INVALID),
      wrapperCapabilities: readWrapperCapabilities(value, key),
    };
  }
  const instanceRes = readProp(value, 'instance');
  if (!instanceRes.ok) {
    throw adapterError(
      `font-core-adapter: ${key}.instance getter threw: ${errorText(instanceRes.error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { source: key, cause: instanceRes.error },
    );
  }
  if (present(instanceRes.value)) {
    if (!isObjectLike(instanceRes.value)) {
      throw adapterError(
        `font-core-adapter: ${key}.instance is not a wasm instance-like object`,
        FONT_CORE_ERROR.INVALID_EXPORTS,
        { source: key, reason: 'instance-not-object' },
      );
    }
    const nestedRes = readProp(instanceRes.value, 'exports');
    if (!nestedRes.ok) {
      throw adapterError(
        `font-core-adapter: ${key}.instance.exports getter threw: ${errorText(nestedRes.error)}`,
        FONT_CORE_ERROR.INVALID_EXPORTS,
        { source: key, cause: nestedRes.error },
      );
    }
    if (present(nestedRes.value)) {
      if (!isObjectLike(nestedRes.value)) {
        throw adapterError(
          `font-core-adapter: ${key}.instance.exports is not an exports object`,
          FONT_CORE_ERROR.INVALID_EXPORTS,
          { source: key, reason: 'instance-exports-not-object' },
        );
      }
      return {
        key,
        exports: nestedRes.value,
        wrapper: true,
        wrapperMemory: readWrapperField(value, 'memory', key, FONT_CORE_ERROR.MEMORY_INVALID),
        wrapperCapabilities: readWrapperCapabilities(value, key),
      };
    }
  }
  return {
    key,
    exports: value,
    wrapper: false,
    wrapperMemory: undefined,
    wrapperCapabilities: undefined,
  };
}

function readRequiredFunctions(exportsObj, source) {
  const fns = {};
  const missing = [];
  for (const name of FONT_CORE_REQUIRED_FUNCTIONS) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw adapterError(
        `font-core-adapter: exports.${name} getter threw: ${errorText(res.error)}`,
        FONT_CORE_ERROR.INVALID_EXPORTS,
        { exportName: name, source, cause: res.error },
      );
    }
    if (typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw adapterError(
      `font-core-adapter: wasm module is missing required font-shaper exports: ${missing.join(', ')}`,
      FONT_CORE_ERROR.MISSING_EXPORTS,
      { missing, source },
    );
  }
  return fns;
}

function readCoreProbes(exportsObj, source) {
  const abiRes = readProp(exportsObj, 'air_core_abi_version');
  if (!abiRes.ok) {
    throw adapterError(
      `font-core-adapter: exports.air_core_abi_version getter threw: ${errorText(abiRes.error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_abi_version', source, cause: abiRes.error },
    );
  }
  const capsRes = readProp(exportsObj, 'air_core_capabilities');
  if (!capsRes.ok) {
    throw adapterError(
      `font-core-adapter: exports.air_core_capabilities getter threw: ${errorText(capsRes.error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_capabilities', source, cause: capsRes.error },
    );
  }
  return { abi: abiRes.value, caps: capsRes.value };
}

function coreSurfacePresent(exportsObj, probes, source) {
  if (present(probes.abi) || present(probes.caps)) return true;
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw adapterError(
      `font-core-adapter: exports keys could not be read: ${errorText(error)}`,
      FONT_CORE_ERROR.INVALID_EXPORTS,
      { source, cause: error },
    );
  }
  return keys.some((key) => FOREIGN_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function validateCapabilityMask(raw, source) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_U32) {
    throw adapterError(
      `font-core-adapter: ${source} provided an invalid capability mask (${describeValue(raw)})`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'not-u32', capabilities: typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined },
    );
  }
  const mask = raw >>> 0;
  if ((mask & FONT_CORE_CAPABILITY.RESERVED) !== 0) {
    throw adapterError(
      `font-core-adapter: ${source} set reserved capability bit 0 (mask ${mask})`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'reserved-bit', mask, capabilities: mask },
    );
  }
  const unknownBits = (mask & ~FONT_CORE_KNOWN_CAPABILITIES) >>> 0;
  if (unknownBits !== 0) {
    throw adapterError(
      `font-core-adapter: ${source} set unknown capability bits (mask ${mask}, unknown ${unknownBits})`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'unknown-bits', mask, capabilities: mask, unknownBits },
    );
  }
  if ((mask & FONT_CORE_CAPABILITY.FONT) === 0) {
    throw adapterError(
      `font-core-adapter: ${source} does not advertise the font namespace capability (mask ${mask}, need bit ${FONT_CORE_CAPABILITY.FONT})`,
      FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED,
      { source, mask, capabilities: mask, requiredBit: FONT_CORE_CAPABILITY.FONT },
    );
  }
  return mask;
}

function validateUnifiedCoreSurface(exportsObj, source, probes) {
  if (!coreSurfacePresent(exportsObj, probes, source)) {
    return { coreAbiVersion: null, exportMask: null };
  }
  const missing = [];
  if (typeof probes.abi !== 'function') missing.push('air_core_abi_version');
  if (typeof probes.caps !== 'function') missing.push('air_core_capabilities');
  if (missing.length > 0) {
    throw adapterError(
      `font-core-adapter: unified core surface is missing callable exports: ${missing.join(', ')}`,
      FONT_CORE_ERROR.CORE_PROBES_MISSING,
      { missing, source },
    );
  }
  let coreAbi;
  try {
    coreAbi = probes.abi.call(exportsObj);
  } catch (error) {
    throw adapterError(
      `font-core-adapter: air_core_abi_version() threw: ${errorText(error)}`,
      FONT_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', source, cause: error },
    );
  }
  if (typeof coreAbi !== 'number' || !Number.isInteger(coreAbi) || coreAbi !== FONT_CORE_ABI_VERSION) {
    throw adapterError(
      `font-core-adapter: unsupported unified core ABI version ${describeValue(coreAbi)} (expected ${FONT_CORE_ABI_VERSION})`,
      FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
      { expected: FONT_CORE_ABI_VERSION, actual: typeof coreAbi === 'number' ? coreAbi : describeValue(coreAbi), source },
    );
  }
  let rawMask;
  try {
    rawMask = probes.caps.call(exportsObj);
  } catch (error) {
    throw adapterError(
      `font-core-adapter: air_core_capabilities() threw: ${errorText(error)}`,
      FONT_CORE_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', source, cause: error },
    );
  }
  const exportMask = validateCapabilityMask(rawMask, 'air_core_capabilities');
  return { coreAbiVersion: coreAbi, exportMask };
}

function flattenCapabilityValues(value, source, out) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      flattenCapabilityValues(value[i], `${source}[${i}]`, out);
    }
    return;
  }
  out.push({ value, source });
}

function readWrapperCapabilityMask(value, source) {
  if (typeof value === 'number') return value;
  if (isObjectLike(value)) {
    const res = readProp(value, 'mask');
    if (!res.ok) {
      throw adapterError(
        `font-core-adapter: ${source}.mask getter threw: ${errorText(res.error)}`,
        FONT_CORE_ERROR.CAPABILITIES_INVALID,
        { source, reason: 'mask-getter', cause: res.error },
      );
    }
    if (typeof res.value === 'number') return res.value;
  }
  return value;
}

function validateWrapperCapabilities(entries, exportMask) {
  let wrapperMask = null;
  for (const entry of entries) {
    const raw = readWrapperCapabilityMask(entry.value, entry.source);
    const mask = validateCapabilityMask(raw, entry.source);
    if (wrapperMask === null) {
      wrapperMask = mask;
    } else if (wrapperMask !== mask) {
      throw adapterError(
        `font-core-adapter: injected capabilities masks disagree (${wrapperMask} vs ${mask})`,
        FONT_CORE_ERROR.CAPABILITIES_INVALID,
        { source: entry.source, reason: 'disagree', expected: wrapperMask, actual: mask },
      );
    }
  }
  if (exportMask !== null && wrapperMask !== null && exportMask !== wrapperMask) {
    throw adapterError(
      `font-core-adapter: injected capabilities mask ${wrapperMask} disagrees with air_core_capabilities() mask ${exportMask}`,
      FONT_CORE_ERROR.CAPABILITIES_INVALID,
      { reason: 'mismatch', expected: exportMask, actual: wrapperMask },
    );
  }
  return wrapperMask;
}

function resolveMemoryCandidates(memoryEntries) {
  let memory = null;
  let memorySource = null;
  const seen = new Set();
  for (const entry of memoryEntries) {
    const value = entry.value;
    if (isObjectLike(value)) {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    validateMemoryLike(value, entry.source);
    if (memory === null) {
      memory = value;
      memorySource = entry.source;
    } else if (value !== memory) {
      throw adapterError(
        `font-core-adapter: conflicting shared memories injected (${memorySource} vs ${entry.source})`,
        FONT_CORE_ERROR.MEMORY_MISMATCH,
        { sources: [memorySource, entry.source] },
      );
    }
  }
  if (memory === null) {
    throw adapterError(
      'font-core-adapter: a shared memory is required (exports.memory, wrapper.memory, or a memory option)',
      FONT_CORE_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  return memory;
}

// ---------------------------------------------------------------------------
// Adapter construction
// ---------------------------------------------------------------------------

const ADAPTER_INSTANCES = new WeakSet();

export function isFontCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

function createOrResolveAdapter(options, required) {
  if (isFontCoreAdapter(options)) {
    if (options.disposed) {
      throw adapterError('font-core-adapter: adapter has been disposed', FONT_CORE_ERROR.DISPOSED);
    }
    return options;
  }
  if (!present(options)) {
    if (!required) return null;
    throw adapterError(
      'font-core-adapter: an injected exports/memory source is required',
      FONT_CORE_ERROR.INVALID_SOURCE,
    );
  }
  if (!isObjectLike(options) || Array.isArray(options) || ArrayBuffer.isView(options) || isArrayBufferLike(options)) {
    throw adapterError(
      `font-core-adapter: options must be an object, got ${describeValue(options)}`,
      FONT_CORE_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const entries = readOptionEntries(options);
  const sourceEntries = [];
  for (const key of SOURCE_INJECTION_KEYS) {
    if (hasEntry(entries, key)) sourceEntries.push({ key, value: entries[key] });
  }
  const memoryEntries = [];
  for (const key of MEMORY_INJECTION_KEYS) {
    if (hasEntry(entries, key)) memoryEntries.push({ source: `options.${key}`, value: entries[key] });
  }
  if (sourceEntries.length === 0) {
    if (looksLikeRawFontExports(options)) {
      sourceEntries.push({ key: 'exports', value: options });
    } else if (memoryEntries.length > 0) {
      for (const entry of memoryEntries) validateMemoryLike(entry.value, entry.source);
      throw adapterError(
        'font-core-adapter: shared memory was injected without font-shaper exports',
        FONT_CORE_ERROR.MISSING_EXPORTS,
        { missing: FONT_CORE_REQUIRED_FUNCTIONS.slice(), reason: 'memory-without-exports' },
      );
    } else {
      if (!required) return null;
      throw adapterError(
        'font-core-adapter: no injected font-shaper exports were supplied',
        FONT_CORE_ERROR.INVALID_SOURCE,
      );
    }
  }

  const candidates = sourceEntries.map(extractCandidate);
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].exports !== primary.exports) {
      throw adapterError(
        'font-core-adapter: options provide conflicting wasm injection bindings',
        FONT_CORE_ERROR.INJECTION_CONFLICT,
        { conflict: sourceEntries.map((entry) => entry.key) },
      );
    }
  }
  const source = primary.key;
  const exportsObj = primary.exports;
  const fns = readRequiredFunctions(exportsObj, source);

  const exportsMemoryRes = readProp(exportsObj, 'memory');
  if (!exportsMemoryRes.ok) {
    throw adapterError(
      `font-core-adapter: exports.memory getter threw: ${errorText(exportsMemoryRes.error)}`,
      FONT_CORE_ERROR.MEMORY_INVALID,
      { source: 'exports.memory', reason: 'buffer-getter', cause: exportsMemoryRes.error },
    );
  }
  if (present(exportsMemoryRes.value)) {
    memoryEntries.unshift({ source: 'exports.memory', value: exportsMemoryRes.value });
  }
  for (const candidate of candidates) {
    if (present(candidate.wrapperMemory)) {
      memoryEntries.push({ source: `${candidate.key}.memory`, value: candidate.wrapperMemory });
    }
  }
  const memory = resolveMemoryCandidates(memoryEntries);

  const probes = readCoreProbes(exportsObj, source);
  const core = validateUnifiedCoreSurface(exportsObj, source, probes);

  const capabilityEntries = [];
  for (const candidate of candidates) {
    if (present(candidate.wrapperCapabilities)) {
      flattenCapabilityValues(candidate.wrapperCapabilities, `${candidate.key}.capabilities`, capabilityEntries);
    }
  }
  for (const key of CAPABILITIES_INJECTION_KEYS) {
    if (hasEntry(entries, key)) {
      flattenCapabilityValues(entries[key], `options.${key}`, capabilityEntries);
    }
  }
  const wrapperMask = validateWrapperCapabilities(capabilityEntries, core.exportMask);
  const capabilities = core.exportMask !== null ? core.exportMask : wrapperMask;
  const coreAbiVersion = core.coreAbiVersion;
  const mode = capabilities !== null ? 'unified-core' : 'standalone';

  // ----- adapter state and helpers ---------------------------------------

  const state = { disposed: false };

  function assertAlive() {
    if (state.disposed) {
      throw adapterError('font-core-adapter: adapter has been disposed', FONT_CORE_ERROR.DISPOSED);
    }
  }

  function invoke(name, ...args) {
    const fn = fns[name];
    try {
      return fn.apply(exportsObj, args);
    } catch (error) {
      throw adapterError(
        `font-core-adapter: ${name}() threw: ${errorText(error)}`,
        FONT_CORE_ERROR.EXPORT_CALL_FAILED,
        { exportName: name, cause: error },
      );
    }
  }

  function ensureInputCapacityInternal(byteLength) {
    const rawPtr = invoke('fs_input_ensure_capacity', byteLength);
    const ptr = toU32Result(rawPtr, 'fs_input_ensure_capacity');
    const capacity = toU32Result(invoke('fs_input_capacity'), 'fs_input_capacity');
    if (capacity < byteLength) {
      throw adapterError(
        `font-core-adapter: fs_input_ensure_capacity(${byteLength}) left input capacity at ${capacity}`,
        FONT_CORE_ERROR.INPUT_CAPACITY_SHORT,
        { requested: byteLength, capacity, pointer: ptr },
      );
    }
    if (byteLength > 0) assertMemoryRange(memory, ptr, byteLength, 'input');
    return { ptr, capacity };
  }

  function stageCodePointArray(cps) {
    const count = cps.length;
    const byteLength = count * 4;
    const { ptr } = ensureInputCapacityInternal(byteLength);
    if (byteLength > 0) {
      const buffer = assertMemoryRange(memory, ptr, byteLength, 'input');
      const dv = new DataView(buffer, ptr, byteLength);
      for (let i = 0; i < count; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
    }
    return { ptr, count, byteLength };
  }

  // ----- input staging -----------------------------------------------------

  function inputPtr() {
    assertAlive();
    return toU32Result(invoke('fs_input_ptr'), 'fs_input_ptr');
  }

  function inputCapacity() {
    assertAlive();
    return toU32Result(invoke('fs_input_capacity'), 'fs_input_capacity');
  }

  function ensureInputCapacity(byteLength) {
    assertAlive();
    const requested = normalizeInputByteLength(byteLength, 'byteLength');
    return ensureInputCapacityInternal(requested);
  }

  function stageInput(bytes) {
    assertAlive();
    const view = toByteView(bytes, 'bytes');
    const byteLength = view.byteLength;
    const { ptr } = ensureInputCapacityInternal(byteLength);
    if (byteLength > 0) {
      const buffer = assertMemoryRange(memory, ptr, byteLength, 'input');
      new Uint8Array(buffer, ptr, byteLength).set(view);
    }
    return { ptr, byteLength };
  }

  function stageCodePoints(codePoints) {
    assertAlive();
    const cps = collectCodePoints(codePoints, 'codePoints');
    return stageCodePointArray(cps);
  }

  // ----- face loading and metrics ------------------------------------------

  function parseFace(faceIndex, fontSizePx) {
    assertAlive();
    const index = normalizeFaceIndex(faceIndex);
    const size = normalizeFontSize(fontSizePx);
    const status = toI32Result(invoke('fs_parse_face', index, size), 'fs_parse_face');
    if (status !== FONT_CORE_PARSE_STATUS.OK) {
      const reason = parseStatusReason(status);
      throw adapterError(
        `font-core-adapter: fs_parse_face(${index}, ${size}) failed with status ${status} (${reason})`,
        FONT_CORE_ERROR.PARSE_FAILED,
        {
          nativeCode: status,
          parseErrorCode: status,
          parseError: reason,
          faceIndex: index,
          fontSizePx: size,
        },
      );
    }
    return { ok: true, status: 0, faceIndex: index, fontSizePx: size };
  }

  function unitsPerEm() {
    assertAlive();
    return toU32Result(invoke('fs_units_per_em'), 'fs_units_per_em');
  }

  function fontHash() {
    assertAlive();
    return toU32Result(invoke('fs_font_hash'), 'fs_font_hash');
  }

  function ascenderPx() {
    assertAlive();
    return toFiniteNumber(invoke('fs_ascender_px'), 'fs_ascender_px');
  }

  function descenderPx() {
    assertAlive();
    return toFiniteNumber(invoke('fs_descender_px'), 'fs_descender_px');
  }

  function lineHeightPx() {
    assertAlive();
    return toFiniteNumber(invoke('fs_line_height_px'), 'fs_line_height_px');
  }

  // ----- queries -----------------------------------------------------------

  function advanceOf(codePoint) {
    assertAlive();
    const cp = normalizeCodePoint(codePoint);
    return toFiniteNumber(invoke('fs_advance_of', cp), 'fs_advance_of');
  }

  function kernOf(leftCodePoint, rightCodePoint) {
    assertAlive();
    const left = normalizeCodePoint(leftCodePoint, 'leftCodePoint');
    const right = normalizeCodePoint(rightCodePoint, 'rightCodePoint');
    return toFiniteNumber(invoke('fs_kern_of', left, right), 'fs_kern_of');
  }

  function outputPtr() {
    assertAlive();
    return toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
  }

  function glyphBBox(codePoint) {
    assertAlive();
    const cp = normalizeCodePoint(codePoint);
    const status = toI32Result(invoke('fs_glyph_bbox', cp), 'fs_glyph_bbox');
    if (status !== FONT_CORE_GLYPH_BBOX_STATUS.OK) {
      const reason = bboxStatusReason(status);
      throw adapterError(
        `font-core-adapter: fs_glyph_bbox(${cp}) failed with status ${status} (${reason})`,
        FONT_CORE_ERROR.GLYPH_BBOX_FAILED,
        { nativeCode: status, bboxCode: status, bboxReason: reason, codePoint: cp },
      );
    }
    const outPtr = toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
    const values = readOutputFloats(memory, outPtr, 4, 'fs_glyph_bbox');
    return { xMin: values[0], yMin: values[1], xMax: values[2], yMax: values[3] };
  }

  function checkShaping(codePoints) {
    assertAlive();
    const cps = collectCodePoints(codePoints, 'codePoints');
    const count = cps.length;
    if (count > 0) stageCodePointArray(cps);
    const code = toI32Result(invoke('fs_check_shaping', count >>> 0), 'fs_check_shaping');
    if (code === FONT_CORE_SHAPING.OK) return { ok: true, code: 0, reason: 'ok' };
    if (code === FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE) {
      return { ok: false, code: 41, reason: 'unsupported-ligature' };
    }
    if (code === FONT_CORE_SHAPING.UNSUPPORTED_CONTEXTUAL) {
      return { ok: false, code: 42, reason: 'unsupported-contextual' };
    }
    throw adapterError(
      `font-core-adapter: fs_check_shaping(${count}) returned unexpected status ${code}`,
      FONT_CORE_ERROR.CHECK_SHAPING_FAILED,
      { nativeCode: code, count },
    );
  }

  function fillAdvances(codePoints, maybeOut) {
    assertAlive();
    const cps = collectCodePoints(codePoints, 'codePoints');
    const count = cps.length;
    let out = null;
    if (maybeOut !== undefined && maybeOut !== null) {
      if (!(maybeOut instanceof Float32Array)) {
        throw adapterError(
          'font-core-adapter: fillAdvances out must be a Float32Array',
          FONT_CORE_ERROR.INVALID_ARGUMENT,
          { argument: 'out', type: typeof maybeOut },
        );
      }
      if (maybeOut.length < count) {
        throw adapterError(
          `font-core-adapter: fillAdvances out length ${maybeOut.length} < ${count}`,
          FONT_CORE_ERROR.INVALID_ARGUMENT,
          { argument: 'out', expected: count, actual: maybeOut.length },
        );
      }
      out = maybeOut;
    }
    if (count > 0) stageCodePointArray(cps);
    const written = toU32Result(invoke('fs_fill_advances', count >>> 0), 'fs_fill_advances');
    if (written !== count) {
      throw adapterError(
        `font-core-adapter: fs_fill_advances(${count}) wrote ${written} advances (expected ${count})`,
        FONT_CORE_ERROR.FILL_ADVANCES_FAILED,
        { expected: count, written, nativeCode: written, count },
      );
    }
    if (count === 0) {
      return out || new Float32Array(0);
    }
    const outPtr = toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
    const values = readOutputFloats(memory, outPtr, count, 'fs_fill_advances');
    if (out) {
      out.set(values, 0);
      return out;
    }
    return values;
  }

  // ----- metadata / lifecycle ---------------------------------------------

  function hasCapability(bit) {
    if (capabilities === null || capabilities === undefined) return false;
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > MAX_U32) return false;
    const masked = bit >>> 0;
    return (((capabilities >>> 0) & masked) >>> 0) === masked;
  }

  function describe() {
    return Object.freeze({
      mode,
      namespace: FONT_CORE_NAMESPACE,
      coreAbiVersion,
      capabilities,
      disposed: state.disposed,
    });
  }

  function dispose() {
    if (state.disposed) return false;
    state.disposed = true;
    return true;
  }

  const adapter = {
    get mode() { return mode; },
    get namespace() { return FONT_CORE_NAMESPACE; },
    get coreAbiVersion() { return coreAbiVersion; },
    get capabilities() { return capabilities; },
    get exports() { return exportsObj; },
    get memory() { return memory; },
    get disposed() { return state.disposed; },
    hasCapability,
    describe,
    dispose,
    inputPtr,
    inputCapacity,
    ensureInputCapacity,
    inputEnsureCapacity: ensureInputCapacity,
    input_ptr: inputPtr,
    input_capacity: inputCapacity,
    input_ensure_capacity: ensureInputCapacity,
    stageInput,
    stageCodePoints,
    parseFace,
    parse_face: parseFace,
    unitsPerEm,
    fontHash,
    ascenderPx,
    descenderPx,
    lineHeightPx,
    advanceOf,
    advance_of: advanceOf,
    kernOf,
    kern_of: kernOf,
    glyphBBox,
    glyph_bbox: glyphBBox,
    checkShaping,
    check_shaping: checkShaping,
    fillAdvances,
    fill_advances: fillAdvances,
    outputPtr,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

/**
 * Create a validated font-shaper namespace adapter from an injected unified-core
 * exports/memory binding. Throws `FontCoreAdapterError` (`INVALID_SOURCE`) when
 * no source is supplied and validates every other failure fail-closed.
 */
export function createFontCoreAdapter(options) {
  return createOrResolveAdapter(options, true);
}

/**
 * Resolve an optional injected font-shaper namespace adapter. Returns `null`
 * when no injection source is supplied; malformed or conflicting injections
 * still throw fail-closed.
 */
export function resolveFontCoreAdapter(options) {
  return createOrResolveAdapter(options, false);
}

export default createFontCoreAdapter;
