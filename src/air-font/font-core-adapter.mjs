/**
 * Canonical pure JS adapter for the unified persistent core font-shaper
 * namespace (`fs_*`, 15 exports). All fs_* binding validation, input staging,
 * output reading and typed native-result checks live in this module; the
 * sibling adapter (`font-shaper.mjs`) and the unified font engine delegate
 * their validation/staging to the shared internals exported at the bottom of
 * this file so there is a single implementation of those rules.
 *
 * A host injects the unified core exports table and shared linear memory (or a
 * `{ exports, memory }` wrapper, a wasm Instance, or a raw exports table); this
 * module validates the injected binding fail-closed and exposes typed calls for
 * the font-shaper namespace:
 *
 *   - input staging: inputPtr / inputCapacity / ensureInputCapacity / stageInput /
 *     stageCodePoints -> fs_input_ptr / fs_input_capacity /
 *     fs_input_ensure_capacity; the slot is backed by the shared `audit-arena`
 *     Font slot (64-byte aligned high-water capacity `>=` requested bytes,
 *     64 MiB fail-closed cap, fail-closed null pointer on over-cap requests)
 *   - face loading: parseFace -> fs_parse_face
 *   - face metrics: unitsPerEm / fontHash / ascenderPx / descenderPx /
 *     lineHeightPx -> fs_units_per_em / fs_font_hash / fs_ascender_px /
 *     fs_descender_px / fs_line_height_px
 *   - queries: advanceOf / kernOf / glyphBBox / checkShaping / fillAdvances /
 *     outputPtr -> fs_advance_of / fs_kern_of / fs_glyph_bbox /
 *     fs_check_shaping / fs_fill_advances / fs_output_ptr
 *   - optional atlas-plan planner (feature-detected; only the default-off
 *     `atlas-plan` Cargo feature profile build carries the three additive
 *     `fs_atlas_plan` / `fs_atlas_plan_output_ptr` / `fs_atlas_plan_output_len`
 *     exports, see `crates/audit-font-shaper/ATLAS_PLAN_ABI.md`):
 *     hasAtlasPlan / atlasPlanMissing / planAtlas (alias plan_atlas) ->
 *     fs_atlas_plan; the unified core dist links the `atlas-plan` feature, but
 *     a core without it fails closed with ATLAS_PLAN_UNAVAILABLE and callers
 *     keep the JS path
 *
 * The mission-listed ABI names are also exposed as snake_case aliases
 * (`input_ensure_capacity`, `input_ptr`, `input_capacity`, `parse_face`,
 * `advance_of`, `kern_of`, `glyph_bbox`, `check_shaping`, `fill_advances`,
 * `plan_atlas`).
 *
 * Fail-closed validation:
 *   - all 15 `fs_*` functions must be present and callable, and one memory-like
 *     object (a non-empty ArrayBuffer-backed memory; exports.memory, a wrapper
 *     memory, or a memory option) must resolve without conflict;
 *   - injected unified-core surfaces (`air_core_abi_version` /
 *     `air_core_capabilities`, any `air_core_*` or foreign namespace key, or a
 *     wrapper-declared capability mask) must report the unified core ABI
 *     version 5 (older ABI cores fail closed as `CORE_ABI_VERSION_MISMATCH`),
 *     a valid ABI 5 capability mask (reserved bit 0 clear, no bits outside the
 *     dist known mask 0x7ffffffe) carrying the font namespace bit (0x10),
 *     and wrapper masks must agree with export masks;
 *   - every export call is wrapped: traps become EXPORT_CALL_FAILED, malformed
 *     result types/ranges become INVALID_RESULT, and native failure statuses map
 *     to typed errors (`PARSE_FAILED`, `GLYPH_BBOX_FAILED`,
 *     `FILL_ADVANCES_FAILED`, `CHECK_SHAPING_FAILED`) with nativeCode details;
 *   - pointers are re-read from the live memory buffer after every call that may
 *     grow memory (never cached across calls), ranges are bounds- and
 *     alignment-checked, null input pointers are rejected fail-closed before any
 *     write, and zero-count reads never dereference a pointer.
 *
 * The shared input slot reports high-water capacity: `fs_input_capacity()` is
 * the 64-byte-aligned `audit-arena` Font slot capacity, which is `>=` the last
 * requested length and does not shrink on smaller requests. Staging succeeds
 * only when capacity covers the request; an over-cap request fails closed. The
 * font namespace has one process-global engine slot; calling parseFace
 * replaces the active face, and fillAdvances / checkShaping overwrite the shared
 * input staging bytes (stage font bytes again before the next parseFace). Pure
 * JS + WebAssembly only: no Node built-ins, no host globals, no dynamic code
 * generation, LF endings.
 */

export const FONT_CORE_NAMESPACE = 'font';
// S5-7b (M484): the font adapter binds unified core ABI v5 only (dist).
export const FONT_CORE_ABI_VERSION = 5;
export const FONT_CORE_ABI_VERSION_V5 = 5;
export const FONT_CORE_SUPPORTED_ABI_VERSIONS = Object.freeze([5]);

export const FONT_CORE_CAPABILITY = Object.freeze({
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
  RENDER_FILTER_MATRIX: 0x400000,
  RENDER_BG_GEOMETRY: 0x800000,
});

// S5-7b (M484): ABI 5 known capability mask (bits 1..30 = 0x7ffffffe), the
// exact mask reported by the committed dist core. The v3/v4 constants are
// kept as exported historical values only; validation always uses the ABI 5
// mask.
export const FONT_CORE_KNOWN_CAPABILITIES = 0x7ffffffe;
export const FONT_CORE_KNOWN_CAPABILITIES_V5 = 0x7ffffffe;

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

// M404 RES-1: optional `atlas-plan` surface of the font-shaper namespace
// (default-off Cargo feature of crates/audit-font-shaper; only a profile build
// with `atlas-plan` carries these three additive exports — the unified core
// `crates/audit-core/dist/audit_core.wasm` links it, while an injected core
// without the feature lacks them). They are feature-detected and never part of
// the required export list.
export const FONT_CORE_ATLAS_PLAN_FUNCTIONS = Object.freeze([
  'fs_atlas_plan',
  'fs_atlas_plan_output_ptr',
  'fs_atlas_plan_output_len',
]);

export const FONT_CORE_ATLAS_PLAN_ABI = Object.freeze({
  FEATURE: 'atlas-plan',
  HEADER_WORDS: 3,
  GLYPH_WORDS: 4,
  PAGE_WORDS: 3,
  REQUEST_WORDS_PER_GLYPH: 2,
  REQUEST_BYTES_PER_GLYPH: 8,
  MAX_GLYPHS: 1 << 18,
  MAX_DIM: 0x7fffffff,
});

export const FONT_CORE_ATLAS_PLAN_STATUS = Object.freeze({
  PLACED: 0,
  GLYPH_TOO_LARGE: 1,
  MAX_PAGES: 2,
});

export const FONT_CORE_ATLAS_PLAN_STATUS_NAMES = Object.freeze({
  0: 'placed',
  1: 'glyph-too-large',
  2: 'max-pages',
});

export const FONT_CORE_ATLAS_PLAN_RETURN = Object.freeze({
  OK: 0,
  INVALID_PARAMS: -1,
  TOO_MANY_GLYPHS: -2,
  INPUT_UNAVAILABLE: -3,
  ALLOCATION: -4,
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
  ATLAS_PLAN_UNAVAILABLE: 'ATLAS_PLAN_UNAVAILABLE',
  ATLAS_PLAN_TOO_MANY_GLYPHS: 'ATLAS_PLAN_TOO_MANY_GLYPHS',
  ATLAS_PLAN_INPUT_STAGE_FAILED: 'ATLAS_PLAN_INPUT_STAGE_FAILED',
  ATLAS_PLAN_FAILED: 'ATLAS_PLAN_FAILED',
  ATLAS_PLAN_INVALID_RESULT: 'ATLAS_PLAN_INVALID_RESULT',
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

const MAX_U32 = 0xffffffff;
const MAX_CODE_POINT = 0x10ffff;
const MAX_STAGE_CODE_POINTS = Math.floor(MAX_U32 / 4);

const CORE_CODE_MAP = Object.freeze({
  INVALID_OPTIONS: FONT_CORE_ERROR.INVALID_OPTIONS,
  INVALID_SOURCE: FONT_CORE_ERROR.INVALID_SOURCE,
  INJECTION_CONFLICT: FONT_CORE_ERROR.INJECTION_CONFLICT,
  INVALID_EXPORTS: FONT_CORE_ERROR.INVALID_EXPORTS,
  MISSING_EXPORTS: FONT_CORE_ERROR.MISSING_EXPORTS,
  CORE_PROBES_MISSING: FONT_CORE_ERROR.CORE_PROBES_MISSING,
  CORE_PROBE_FAILED: FONT_CORE_ERROR.CORE_PROBE_FAILED,
  CORE_ABI_VERSION_MISMATCH: FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
  CAPABILITIES_INVALID: FONT_CORE_ERROR.CAPABILITIES_INVALID,
  CAPABILITY_MISSING: FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED,
  MEMORY_INVALID: FONT_CORE_ERROR.MEMORY_INVALID,
  MEMORY_MISMATCH: FONT_CORE_ERROR.MEMORY_MISMATCH,
  MEMORY_OUT_OF_BOUNDS: FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS,
  MEMORY_ALIGNMENT: FONT_CORE_ERROR.MEMORY_ALIGNMENT,
  DISPOSED: FONT_CORE_ERROR.DISPOSED,
  INVALID_INPUT_LENGTH: FONT_CORE_ERROR.INVALID_INPUT_LENGTH,
  INPUT_CAPACITY: FONT_CORE_ERROR.INPUT_CAPACITY_SHORT,
  INVALID_FACE_INDEX: FONT_CORE_ERROR.INVALID_FACE_INDEX,
  INVALID_FONT_SIZE: FONT_CORE_ERROR.INVALID_FONT_SIZE,
  INVALID_CODE_POINT: FONT_CORE_ERROR.INVALID_CODE_POINT,
  INVALID_ARGUMENT: FONT_CORE_ERROR.INVALID_ARGUMENT,
  INVALID_RESULT: FONT_CORE_ERROR.INVALID_RESULT,
  INVALID_NATIVE_RETURN: FONT_CORE_ERROR.INVALID_RESULT,
  EXPORT_CALL_FAILED: FONT_CORE_ERROR.EXPORT_CALL_FAILED,
  NATIVE_CALL_FAILED: FONT_CORE_ERROR.EXPORT_CALL_FAILED,
  INVALID_FONT_BYTES: FONT_CORE_ERROR.INVALID_ARGUMENT,
  INVALID_OUTPUT: FONT_CORE_ERROR.INVALID_ARGUMENT,
  PARSE_FAILED: FONT_CORE_ERROR.PARSE_FAILED,
  GLYPH_BBOX_FAILED: FONT_CORE_ERROR.GLYPH_BBOX_FAILED,
  CHECK_SHAPING_FAILED: FONT_CORE_ERROR.CHECK_SHAPING_FAILED,
  FILL_ADVANCES_FAILED: FONT_CORE_ERROR.FILL_ADVANCES_FAILED,
  ATLAS_PLAN_UNAVAILABLE: FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE,
  ATLAS_PLAN_TOO_MANY_GLYPHS: FONT_CORE_ERROR.ATLAS_PLAN_TOO_MANY_GLYPHS,
  ATLAS_PLAN_INPUT_STAGE_FAILED: FONT_CORE_ERROR.ATLAS_PLAN_INPUT_STAGE_FAILED,
  ATLAS_PLAN_FAILED: FONT_CORE_ERROR.ATLAS_PLAN_FAILED,
  ATLAS_PLAN_INVALID_RESULT: FONT_CORE_ERROR.ATLAS_PLAN_INVALID_RESULT,
});

function coreFail(key, text, details) {
  throw adapterError(`font-core-adapter: ${text}`, CORE_CODE_MAP[key], details);
}

// ---------------------------------------------------------------------------
// Shared primitives (also exposed to sibling adapters through internals)
// ---------------------------------------------------------------------------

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

function hasOwnEntry(entries, key) {
  return Object.prototype.hasOwnProperty.call(entries, key);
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

function isArrayBufferLike(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    const length = buffer.byteLength;
    return typeof length === 'number' && Number.isFinite(length) && length >= 0;
  } catch (_error) {
    return false;
  }
}

function isNonEmptyArrayBufferLike(buffer) {
  return isArrayBufferLike(buffer) && buffer.byteLength > 0;
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function normalizeCodePointValue(value) {
  if (typeof value === 'string' && value.length > 0) {
    const points = Array.from(value);
    if (points.length !== 1) return -1;
    const cp = points[0].codePointAt(0);
    return cp !== undefined && cp <= MAX_CODE_POINT ? cp : -1;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value;
  }
  return -1;
}

function normalizeCodePointStrict(value, label = 'codePoint', fail = coreFail) {
  if (typeof value === 'string') {
    const len = value.length;
    let code = len === 1 ? value.charCodeAt(0) : -1;
    if (len === 2) {
      const hi = value.charCodeAt(0);
      const lo = value.charCodeAt(1);
      if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) code = ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
    }
    if (code === -1) {
      // Slow path: lone surrogates, multi-code-point or empty strings keep the
      // original Array.from semantics and typed failure codes.
      let chars;
      try {
        chars = Array.from(value);
      } catch (error) {
        fail('INVALID_CODE_POINT', `${label} string could not be read: ${errorText(error)}`, { label, cause: error });
      }
      if (chars.length !== 1) {
        fail('INVALID_CODE_POINT', `${label} string must contain exactly one code point, got ${describeValue(value)}`, { label, reason: 'string-not-single-code-point' });
      }
      const cp = chars[0].codePointAt(0);
      if (cp === undefined || cp > MAX_CODE_POINT) {
        fail('INVALID_CODE_POINT', `${label} string does not encode a valid code point`, { label, reason: 'string-code-point-invalid' });
      }
      return cp;
    }
    return code;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value >>> 0;
  }
  fail('INVALID_CODE_POINT', `invalid ${label} ${describeValue(value)}`, {
    label,
    value: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
  });
  return 0;
}

function collectCodePoints(input, label, fail = coreFail) {
  if (typeof input === 'string') {
    const len = input.length;
    const cps = new Array(len);
    let count = 0;
    for (let i = 0; i < len; i += 1) {
      const code = input.charCodeAt(i);
      let cp = code;
      if (code >= 0xd800 && code <= 0xdbff) {
        const lo = i + 1 < len ? input.charCodeAt(i + 1) : -1;
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = ((code - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
          i += 1;
        }
      }
      cps[count] = cp;
      count += 1;
      if (count > MAX_STAGE_CODE_POINTS) {
        cps.length = count;
        fail('INVALID_INPUT_LENGTH', `${label} exceeds the uint32 staged byte limit`, { label, max: MAX_STAGE_CODE_POINTS });
      }
    }
    cps.length = count;
    return cps;
  }
  if (input === null || input === undefined) {
    fail('INVALID_CODE_POINT', `${label} must be a string or iterable of code points`, { label, reason: 'not-iterable' });
  }
  let iteratorFn;
  try {
    iteratorFn = input[Symbol.iterator];
  } catch (error) {
    fail('INVALID_CODE_POINT', `reading ${label}[Symbol.iterator] threw: ${errorText(error)}`, { label, cause: error });
  }
  if (typeof iteratorFn !== 'function') {
    fail('INVALID_CODE_POINT', `${label} must be a string or iterable of code points`, { label, reason: 'not-iterable' });
  }
  const cps = [];
  let index = 0;
  try {
    for (const item of input) {
      const cp = normalizeCodePointStrict(item, `${label}[${index}]`, fail);
      cps.push(cp);
      index += 1;
      if (cps.length > MAX_STAGE_CODE_POINTS) {
        fail('INVALID_INPUT_LENGTH', `${label} exceeds the uint32 staged byte limit`, { label, max: MAX_STAGE_CODE_POINTS });
      }
    }
  } catch (error) {
    if (error && typeof error === 'object' && error.name === 'FontCoreAdapterError') throw error;
    fail('INVALID_CODE_POINT', `iterating ${label} failed: ${errorText(error)}`, { label, cause: error });
  }
  return cps;
}

function toByteView(value, label, fail = coreFail) {
  try {
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    const tag = Object.prototype.toString.call(value);
    if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]') {
      return new Uint8Array(value);
    }
  } catch (error) {
    fail('INVALID_ARGUMENT', `${label} could not be read: ${errorText(error)}`, { argument: label, cause: error });
  }
  fail('INVALID_ARGUMENT', `${label} must be a Uint8Array, ArrayBuffer, SharedArrayBuffer, or ArrayBuffer view`, { argument: label, type: typeof value });
  return null;
}

function toByteViewSnapshot(value, label, fail) {
  const isBytes = isByteSource(value);
  if (!isBytes) {
    fail('INVALID_FONT_BYTES', `${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`, { label, type: typeof value });
  }
  try {
    let view;
    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)) {
      view = new Uint8Array(value);
    } else {
      view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  } catch (error) {
    fail('INVALID_FONT_BYTES', `${label} could not be copied (detached or unreadable buffer): ${errorText(error)}`, { label, reason: 'unreadable-buffer', cause: error });
    return null;
  }
}

function readEnumerableKeys(exportsObj, fail, text) {
  try {
    return Object.keys(exportsObj);
  } catch (error) {
    fail('INVALID_EXPORTS', `${text}: ${errorText(error)}`, { cause: error });
    return null;
  }
}

function parseStatusReason(code) {
  switch (code) {
    case 1: return 'unknown-magic';
    case 2: return 'face-index-out-of-bounds';
    case 3: return 'malformed-font';
    case 4: return 'no-head-table';
    case 5: return 'no-hhea-table';
    case 6: return 'no-maxp-table';
    case 7: return 'invalid-font-size';
    case 8: return 'zero-units-per-em';
    case 9: return 'unsupported-cmap-format';
    default: return 'unknown';
  }
}

function glyphBBoxReason(code) {
  switch (code) {
    case 1: return 'no-face';
    case 2: return 'no-glyph';
    case 3: return 'no-outline';
    default: return 'unknown';
  }
}

function shapingReasonForCode(code) {
  if (code === FONT_CORE_SHAPING.OK) return 'ok';
  if (code === FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE) return 'unsupported-ligature';
  if (code === FONT_CORE_SHAPING.UNSUPPORTED_CONTEXTUAL) return 'unsupported-contextual';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Shared binding validation rules (core adapter + authority + shaper surfaces)
// ---------------------------------------------------------------------------

function readOptionValues(options, keys, fail) {
  const entries = {};
  for (const key of keys) {
    const res = readProp(options, key);
    if (!res.ok) {
      fail('INVALID_OPTIONS', `options.${key} getter threw: ${errorText(res.error)}`, { key, cause: res.error });
    }
    if (present(res.value)) entries[key] = res.value;
  }
  return entries;
}

function validateMemoryShape(memory, source, fail) {
  if (!isObjectLike(memory)) {
    fail('MEMORY_INVALID', `memory from ${source} must be a WebAssembly memory-like object`, { source, reason: 'not-object' });
  }
  if (ArrayBuffer.isView(memory) || isArrayBufferLike(memory)) {
    fail('MEMORY_INVALID', `memory from ${source} must expose .buffer, not be a bare buffer or view`, { source, reason: 'not-memory' });
  }
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    fail('MEMORY_INVALID', `memory.buffer getter from ${source} threw: ${errorText(res.error)}`, { source, reason: 'buffer-getter', cause: res.error });
  }
  if (!isNonEmptyArrayBufferLike(res.value)) {
    fail('MEMORY_INVALID', `memory.buffer from ${source} must be a non-empty ArrayBuffer or SharedArrayBuffer`, { source, reason: 'invalid-buffer' });
  }
  return memory;
}

function validateCapabilityMask(raw, source, fail) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_U32) {
    fail('CAPABILITIES_INVALID', `${source} provided an invalid capability mask (${describeValue(raw)})`, {
      source,
      reason: 'not-u32',
      capabilities: typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined,
    });
  }
  const mask = raw >>> 0;
  if ((mask & FONT_CORE_CAPABILITY.RESERVED) !== 0) {
    fail('CAPABILITIES_INVALID', `${source} set reserved capability bit 0 (mask ${mask})`, {
      source,
      reason: 'reserved-bit',
      mask,
      capabilities: mask,
    });
  }
  const unknownBits = (mask & ~FONT_CORE_KNOWN_CAPABILITIES_V5) >>> 0;
  if (unknownBits !== 0) {
    fail('CAPABILITIES_INVALID', `${source} set unknown capability bits (mask ${mask}, unknown ${unknownBits})`, {
      source,
      reason: 'unknown-bits',
      mask,
      capabilities: mask,
      unknownBits,
    });
  }
  if ((mask & FONT_CORE_CAPABILITY.FONT) === 0) {
    fail('CAPABILITY_MISSING', `${source} does not advertise the font namespace capability (mask ${mask}, need bit ${FONT_CORE_CAPABILITY.FONT})`, {
      source,
      mask,
      capabilities: mask,
      requiredBit: FONT_CORE_CAPABILITY.FONT,
      namespace: FONT_CORE_NAMESPACE,
    });
  }
  return mask;
}

function extractCapabilityMaskValue(value, source, fail) {
  if (typeof value === 'number') return value;
  if (isObjectLike(value)) {
    const res = readProp(value, 'mask');
    if (!res.ok) {
      fail('CAPABILITIES_INVALID', `${source}.mask getter threw: ${errorText(res.error)}`, {
        source,
        reason: 'mask-getter',
        cause: res.error,
      });
    }
    if (typeof res.value === 'number') return res.value;
  }
  return value;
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

function validateWrapperCapabilityMasks(entries, exportMask, fail) {
  let wrapperMask = null;
  let wrapperSource = null;
  for (const entry of entries) {
    const raw = extractCapabilityMaskValue(entry.value, entry.source, fail);
    const mask = validateCapabilityMask(raw, entry.source, fail);
    if (wrapperMask === null) {
      wrapperMask = mask;
      wrapperSource = entry.source;
    } else if (wrapperMask !== mask) {
      fail('CAPABILITIES_INVALID', `injected capability masks disagree (${wrapperSource} mask ${wrapperMask} vs ${entry.source} mask ${mask})`, {
        source: entry.source,
        reason: 'disagree',
        expected: wrapperMask,
        actual: mask,
        sources: [wrapperSource, entry.source],
      });
    }
  }
  if (exportMask !== null && wrapperMask !== null && exportMask !== wrapperMask) {
    fail('CAPABILITIES_INVALID', `injected capability mask ${wrapperMask} from ${wrapperSource} disagrees with air_core_capabilities() mask ${exportMask}`, {
      source: wrapperSource,
      reason: 'mismatch',
      expected: exportMask,
      actual: wrapperMask,
    });
  }
  return wrapperMask;
}

function readCoreProbeFunctions(exportsObj, source, fail) {
  const abiRes = readProp(exportsObj, 'air_core_abi_version');
  if (!abiRes.ok) {
    fail('INVALID_EXPORTS', `exports.air_core_abi_version getter threw: ${errorText(abiRes.error)}`, {
      exportName: 'air_core_abi_version',
      source,
      cause: abiRes.error,
    });
  }
  const capsRes = readProp(exportsObj, 'air_core_capabilities');
  if (!capsRes.ok) {
    fail('INVALID_EXPORTS', `exports.air_core_capabilities getter threw: ${errorText(capsRes.error)}`, {
      exportName: 'air_core_capabilities',
      source,
      cause: capsRes.error,
    });
  }
  return { abi: abiRes.value, caps: capsRes.value };
}

function callCoreProbe(probeFn, exportName, exportsObj, fail, source) {
  try {
    return probeFn.call(exportsObj);
  } catch (error) {
    fail('CORE_PROBE_FAILED', `air_core_${exportName === 'air_core_abi_version' ? 'abi_version' : 'capabilities'}() threw: ${errorText(error)}`, {
      probe: exportName,
      source,
      cause: error,
    });
    return undefined;
  }
}

function validateCoreAbiVersion(coreAbi, source, fail) {
  if (typeof coreAbi !== 'number' || !Number.isInteger(coreAbi)
    || FONT_CORE_SUPPORTED_ABI_VERSIONS.indexOf(coreAbi) === -1) {
    fail('CORE_ABI_VERSION_MISMATCH', `core ABI version ${typeof coreAbi === 'number' ? String(coreAbi) : describeValue(coreAbi)} is unsupported (expected ${FONT_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`, {
      expected: FONT_CORE_ABI_VERSION,
      supported: FONT_CORE_SUPPORTED_ABI_VERSIONS,
      actual: typeof coreAbi === 'number' ? coreAbi : describeValue(coreAbi),
      abiVersion: coreAbi,
      source,
    });
  }
}

function readRequiredFunctionMap(exportsObj, source, requiredFunctions, fail, profile) {
  if (profile === 'authority' && !isObjectLike(exportsObj)) {
    fail('INVALID_EXPORTS', 'exports must be a wasm exports object', { type: typeof exportsObj });
  }
  const fns = {};
  const missing = [];
  for (const name of requiredFunctions) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      fail('INVALID_EXPORTS', `exports.${name} getter threw: ${errorText(res.error)}`, {
        exportName: name,
        source,
        cause: res.error,
      });
    }
    if (typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    const text = profile === 'authority'
      ? `font-shaper wasm is missing required fs_* exports: ${missing.join(', ')}`
      : `wasm module is missing required font-shaper exports: ${missing.join(', ')}`;
    fail('MISSING_EXPORTS', text, { missing, source });
  }
  return fns;
}

function validateExportsPresenceLenient(exportsObj, requiredFunctions) {
  const requiredExports = ['memory', ...requiredFunctions];
  if (!exportsObj || (typeof exportsObj !== 'object' && typeof exportsObj !== 'function')) {
    return { ok: false, missing: [...requiredExports] };
  }
  const missing = [];
  if (!exportsObj.memory || !exportsObj.memory.buffer) missing.push('memory');
  for (const name of requiredFunctions) {
    if (typeof exportsObj[name] !== 'function') missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

// ---------------------------------------------------------------------------
// Core adapter profile: option tables, binding validation, adapter surface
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

function looksLikeRawFontExports(value, mode, fail) {
  if (!isObjectLike(value) || Array.isArray(value) || isByteSource(value)) return false;
  const keys = readEnumerableKeys(value, fail, 'exports keys could not be read');
  if (mode.requireNoExportsKey && keys.includes('exports')) return false;
  return keys.some((key) => key.startsWith('fs_')
    || (mode.includeForeignPrefixes && FOREIGN_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix))));
}

function exportsHaveCorePrefixes(exportsObj, fail) {
  const keys = readEnumerableKeys(exportsObj, fail, 'exports keys could not be read');
  return keys.some((key) => FOREIGN_NAMESPACE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function readWrapperMemoryStrict(value, key, fail) {
  const res = readProp(value, 'memory');
  if (!res.ok) {
    fail('MEMORY_INVALID', `${key}.memory getter threw: ${errorText(res.error)}`, { source: `${key}.memory`, cause: res.error });
  }
  return res.value;
}

function readWrapperMemoryAuthority(value, key, fail) {
  const res = readProp(value, 'memory');
  if (!res.ok) {
    fail('MEMORY_INVALID', `${key}.memory getter threw: ${errorText(res.error)}`, { reason: 'wrapper-memory-getter', source: key, cause: res.error });
  }
  return present(res.value) ? res.value : undefined;
}

function readWrapperCapabilitiesStrict(value, key, fail) {
  const capsRes = readProp(value, 'capabilities');
  if (!capsRes.ok) {
    fail('CAPABILITIES_INVALID', `${key}.capabilities getter threw: ${errorText(capsRes.error)}`, { source: `${key}.capabilities`, cause: capsRes.error });
  }
  if (present(capsRes.value)) return [{ source: `${key}.capabilities`, value: capsRes.value }];
  const altRes = readProp(value, 'airCoreCapabilities');
  if (!altRes.ok) {
    fail('CAPABILITIES_INVALID', `${key}.airCoreCapabilities getter threw: ${errorText(altRes.error)}`, { source: `${key}.airCoreCapabilities`, cause: altRes.error });
  }
  if (present(altRes.value)) return [{ source: `${key}.capabilities`, value: altRes.value }];
  return [];
}

function readWrapperCapabilitiesAuthority(value, key, fail) {
  const out = [];
  for (const field of ['capabilities', 'airCoreCapabilities']) {
    const res = readProp(value, field);
    if (!res.ok) {
      fail('CAPABILITIES_INVALID', `${key}.${field} getter threw: ${errorText(res.error)}`, { source: `${key}.${field}`, cause: res.error });
    }
    if (present(res.value)) out.push({ source: `${key}.${field}`, value: res.value });
  }
  return out;
}

function extractBindingCandidate(entry, mode, fail) {
  const { key, value } = entry;
  if (!isObjectLike(value)) {
    if (mode.strict) {
      fail('INVALID_EXPORTS', `${key} is not an exports table, wasm instance, or { exports, memory } binding`, { source: key, type: typeof value });
    } else {
      fail('INVALID_EXPORTS', `${key} must be a wasm exports table, Instance, or { exports, memory } binding`, { source: key, type: typeof value });
    }
  }
  const exportsRes = readProp(value, 'exports');
  if (!exportsRes.ok) {
    fail('INVALID_EXPORTS', `${key}.exports getter threw: ${errorText(exportsRes.error)}`, { source: key, cause: exportsRes.error });
  }
  if (mode.strict) {
    if (present(exportsRes.value)) {
      if (!isObjectLike(exportsRes.value)) {
        fail('INVALID_EXPORTS', `${key}.exports is not an exports object`, { source: key, reason: 'exports-not-object' });
      }
      return {
        key,
        exports: exportsRes.value,
        wrapper: true,
        wrapperMemory: readWrapperMemoryStrict(value, key, fail),
        wrapperCapabilities: readWrapperCapabilitiesStrict(value, key, fail),
      };
    }
    const instanceRes = readProp(value, 'instance');
    if (!instanceRes.ok) {
      fail('INVALID_EXPORTS', `${key}.instance getter threw: ${errorText(instanceRes.error)}`, { source: key, cause: instanceRes.error });
    }
    if (present(instanceRes.value)) {
      if (!isObjectLike(instanceRes.value)) {
        fail('INVALID_EXPORTS', `${key}.instance is not a wasm instance-like object`, { source: key, reason: 'instance-not-object' });
      }
      const nestedRes = readProp(instanceRes.value, 'exports');
      if (!nestedRes.ok) {
        fail('INVALID_EXPORTS', `${key}.instance.exports getter threw: ${errorText(nestedRes.error)}`, { source: key, cause: nestedRes.error });
      }
      if (present(nestedRes.value)) {
        if (!isObjectLike(nestedRes.value)) {
          fail('INVALID_EXPORTS', `${key}.instance.exports is not an exports object`, { source: key, reason: 'instance-exports-not-object' });
        }
        return {
          key,
          exports: nestedRes.value,
          wrapper: true,
          wrapperMemory: readWrapperMemoryStrict(value, key, fail),
          wrapperCapabilities: readWrapperCapabilitiesStrict(value, key, fail),
        };
      }
    }
    return {
      key,
      exports: value,
      wrapper: false,
      wrapperMemory: undefined,
      wrapperCapabilities: [],
    };
  }
  if (isObjectLike(exportsRes.value)) {
    return {
      key,
      exports: exportsRes.value,
      wrapper: true,
      wrapperMemory: readWrapperMemoryAuthority(value, key, fail),
      wrapperCapabilities: readWrapperCapabilitiesAuthority(value, key, fail),
    };
  }
  const instanceRes = readProp(value, 'instance');
  if (!instanceRes.ok) {
    fail('INVALID_EXPORTS', `${key}.instance getter threw: ${errorText(instanceRes.error)}`, { source: key, cause: instanceRes.error });
  }
  if (isObjectLike(instanceRes.value)) {
    const nestedRes = readProp(instanceRes.value, 'exports');
    if (!nestedRes.ok) {
      fail('INVALID_EXPORTS', `${key}.instance.exports getter threw: ${errorText(nestedRes.error)}`, { source: key, cause: nestedRes.error });
    }
    if (isObjectLike(nestedRes.value)) {
      return {
        key,
        exports: nestedRes.value,
        wrapper: true,
        wrapperMemory: readWrapperMemoryAuthority(value, key, fail),
        wrapperCapabilities: readWrapperCapabilitiesAuthority(value, key, fail),
      };
    }
  }
  return {
    key,
    exports: value,
    wrapper: false,
    wrapperMemory: undefined,
    wrapperCapabilities: [],
  };
}

function resolveMemoryCandidates(memoryEntries, fail, profile) {
  let memory = null;
  let memorySource = null;
  const seen = new Set();
  for (const entry of memoryEntries) {
    const value = entry.value;
    if (isObjectLike(value)) {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    validateMemoryShape(value, entry.source, fail);
    if (memory === null) {
      memory = value;
      memorySource = entry.source;
    } else if (value !== memory) {
      const text = profile === 'authority'
        ? `rejected conflicting shared memories (${memorySource} vs ${entry.source})`
        : `conflicting shared memories injected (${memorySource} vs ${entry.source})`;
      fail('MEMORY_MISMATCH', text, {
        sources: [memorySource, entry.source],
        reason: 'conflicting-memory',
      });
    }
  }
  if (memory === null) {
    const text = profile === 'authority'
      ? 'requires a shared memory (exports.memory or injected memory)'
      : 'a shared memory is required (exports.memory, wrapper.memory, or a memory option)';
    fail('MEMORY_INVALID', text, { reason: 'missing' });
  }
  return memory;
}

function coreOptionsIsContainer(value) {
  return !isObjectLike(value) || Array.isArray(value) || ArrayBuffer.isView(value) || isArrayBufferLike(value);
}

function resolveCoreBinding(options, required) {
  if (!present(options)) {
    if (!required) return null;
    coreFail('INVALID_SOURCE', 'an injected exports/memory source is required');
  }
  if (coreOptionsIsContainer(options)) {
    coreFail('INVALID_OPTIONS', `options must be an object, got ${describeValue(options)}`, { type: typeof options });
  }
  const entries = readOptionValues(options, ALL_OPTION_KEYS, coreFail);
  const sourceEntries = [];
  for (const key of SOURCE_INJECTION_KEYS) {
    if (hasOwnEntry(entries, key)) sourceEntries.push({ key, value: entries[key] });
  }
  const memoryEntries = [];
  for (const key of MEMORY_INJECTION_KEYS) {
    if (hasOwnEntry(entries, key)) memoryEntries.push({ source: `options.${key}`, value: entries[key] });
  }
  if (sourceEntries.length === 0) {
    if (looksLikeRawFontExports(options, { requireNoExportsKey: false, includeForeignPrefixes: true }, coreFail)) {
      sourceEntries.push({ key: 'exports', value: options });
    } else if (memoryEntries.length > 0) {
      for (const entry of memoryEntries) validateMemoryShape(entry.value, entry.source, coreFail);
      coreFail('MISSING_EXPORTS', 'shared memory was injected without font-shaper exports', {
        missing: FONT_CORE_REQUIRED_FUNCTIONS.slice(),
        reason: 'memory-without-exports',
      });
    } else {
      if (!required) return null;
      coreFail('INVALID_SOURCE', 'no injected font-shaper exports were supplied');
    }
  }
  const candidates = sourceEntries.map((entry) => extractBindingCandidate(entry, { strict: true }, coreFail));
  const primary = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].exports !== primary.exports) {
      coreFail('INJECTION_CONFLICT', 'options provide conflicting wasm injection bindings', {
        conflict: sourceEntries.map((entry) => entry.key),
      });
    }
  }
  const source = primary.key;
  const exportsObj = primary.exports;
  const fns = readRequiredFunctionMap(exportsObj, source, FONT_CORE_REQUIRED_FUNCTIONS, coreFail, 'core');
  // M404 RES-1: optional `atlas-plan` surface (default-off Cargo feature). All
  // three additive exports must be callable; a core without the feature leaves
  // them absent, so feature detection keeps the adapter on its JS fallback path
  // and never requires them.
  const atlasPlanFns = {};
  const atlasPlanMissing = [];
  for (const name of FONT_CORE_ATLAS_PLAN_FUNCTIONS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') {
      atlasPlanMissing.push(name);
      continue;
    }
    atlasPlanFns[name] = res.value;
  }
  const atlasPlanAvailable = atlasPlanMissing.length === 0;

  const exportsMemoryRes = readProp(exportsObj, 'memory');
  if (!exportsMemoryRes.ok) {
    coreFail('MEMORY_INVALID', `exports.memory getter threw: ${errorText(exportsMemoryRes.error)}`, {
      source: 'exports.memory',
      reason: 'buffer-getter',
      cause: exportsMemoryRes.error,
    });
  }
  if (present(exportsMemoryRes.value)) {
    memoryEntries.unshift({ source: 'exports.memory', value: exportsMemoryRes.value });
  }
  for (const candidate of candidates) {
    if (present(candidate.wrapperMemory)) {
      memoryEntries.push({ source: `${candidate.key}.memory`, value: candidate.wrapperMemory });
    }
  }
  const memory = resolveMemoryCandidates(memoryEntries, coreFail, 'core');

  const probes = readCoreProbeFunctions(exportsObj, source, coreFail);
  const corePresent = present(probes.abi) || present(probes.caps) || exportsHaveCorePrefixes(exportsObj, coreFail);
  let coreAbiVersion = null;
  let exportMask = null;
  if (corePresent) {
    const missing = [];
    if (typeof probes.abi !== 'function') missing.push('air_core_abi_version');
    if (typeof probes.caps !== 'function') missing.push('air_core_capabilities');
    if (missing.length > 0) {
      coreFail('CORE_PROBES_MISSING', `unified core surface is missing callable exports: ${missing.join(', ')}`, { missing, source });
    }
    coreAbiVersion = callCoreProbe(probes.abi, 'air_core_abi_version', exportsObj, coreFail, source);
    validateCoreAbiVersion(coreAbiVersion, source, coreFail);
    const rawMask = callCoreProbe(probes.caps, 'air_core_capabilities', exportsObj, coreFail, source);
    exportMask = validateCapabilityMask(rawMask, 'air_core_capabilities', coreFail);
  }

  const capabilityEntries = [];
  for (const candidate of candidates) {
    for (const entry of candidate.wrapperCapabilities) {
      flattenCapabilityValues(entry.value, entry.source, capabilityEntries);
    }
  }
  for (const key of CAPABILITIES_INJECTION_KEYS) {
    if (hasOwnEntry(entries, key)) {
      flattenCapabilityValues(entries[key], `options.${key}`, capabilityEntries);
    }
  }
  const wrapperMask = validateWrapperCapabilityMasks(capabilityEntries, exportMask, coreFail);
  const capabilities = exportMask !== null ? exportMask : wrapperMask;
  return {
    fns,
    exportsObj,
    memory,
    mode: capabilities !== null ? 'unified-core' : 'standalone',
    coreAbiVersion,
    capabilities,
    atlasPlanAvailable,
    atlasPlanFns,
    atlasPlanMissing,
  };
}

// ---------------------------------------------------------------------------
// Shared memory and output helpers
// ---------------------------------------------------------------------------

function readCoreMemoryBuffer(memory) {
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    coreFail('MEMORY_INVALID', `memory.buffer getter threw: ${errorText(res.error)}`, { reason: 'buffer-getter', cause: res.error });
  }
  if (!isNonEmptyArrayBufferLike(res.value)) {
    coreFail('MEMORY_INVALID', 'memory.buffer is not a non-empty ArrayBuffer or SharedArrayBuffer', { reason: 'invalid-buffer' });
  }
  return res.value;
}

function readAuthorityMemoryBuffer(memory, fail) {
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    fail('MEMORY_INVALID', `memory.buffer getter threw: ${errorText(res.error)}`, { reason: 'buffer-getter', cause: res.error });
  }
  if (!isNonEmptyArrayBufferLike(res.value)) {
    fail('MEMORY_INVALID', 'memory.buffer is not a non-empty ArrayBuffer', { reason: 'invalid-buffer' });
  }
  return res.value;
}

function assertCoreMemoryRange(memory, pointer, byteLength, target, alignment = 1) {
  if (byteLength === 0) return null;
  const buffer = readCoreMemoryBuffer(memory);
  if (pointer === 0) {
    coreFail('MEMORY_OUT_OF_BOUNDS', `${target} pointer is null for ${byteLength} bytes`, {
      target, pointer, byteLength, reason: 'null-pointer',
    });
  }
  if (alignment > 1 && pointer % alignment !== 0) {
    coreFail('MEMORY_ALIGNMENT', `${target} pointer ${pointer} is not ${alignment}-byte aligned`, {
      target, pointer, alignment,
    });
  }
  const end = pointer + byteLength;
  if (!Number.isSafeInteger(end) || end > buffer.byteLength) {
    coreFail('MEMORY_OUT_OF_BOUNDS', `${target} range [${pointer}, ${end}) exceeds memory size ${buffer.byteLength}`, {
      target, pointer, byteLength, end, memoryByteLength: buffer.byteLength,
    });
  }
  return buffer;
}

function readFiniteFloatsView(buffer, pointer, count, onNonFinite) {
  if (count === 0) return new Float32Array(0);
  const values = new Float32Array(count);
  if ((pointer & 3) === 0) {
    const f32 = new Float32Array(buffer, pointer, count);
    for (let i = 0; i < count; i += 1) {
      const value = f32[i];
      if (!Number.isFinite(value)) onNonFinite(value, i);
      values[i] = value;
    }
    return values;
  }
  const dv = new DataView(buffer, pointer, count * 4);
  for (let i = 0; i < count; i += 1) {
    const value = dv.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) onNonFinite(value, i);
    values[i] = value;
  }
  return values;
}

// ---------------------------------------------------------------------------
// Shared input staging (one implementation for every access profile)
// ---------------------------------------------------------------------------

// Stage `byteLength` input bytes in the font namespace's shared input slot and
// copy the payload into linear memory. The slot is backed by the shared
// `audit-arena` Font slot (64-byte aligned, 64 MiB fail-closed total cap):
// `fs_input_capacity` reports the high-water slot capacity (`>=` requested
// bytes; it does not shrink on smaller requests) and
// `fs_input_ensure_capacity` returns the 64-byte-aligned slot base pointer, or
// 0 fail-closed when the request exceeds the 64 MiB arena cap or allocation
// fails. Every profile verifies the reported capacity covers the request and
// rejects a null/out-of-range pointer before writing; the memory buffer is
// re-read after staging because growth or arena relocation detaches earlier
// views.
function failShaperStage(onStageError, message, details) {
  if (typeof onStageError === 'function') onStageError(message, details);
  throw new RangeError(message);
}

function stageInputPayload(mode, call, memory, fail, onStageError, byteLength, count, bytes, codePoints) {
  if (mode === 'shaper') {
    const ensurePtr = call('fs_input_ensure_capacity', byteLength >>> 0) >>> 0;
    const ptr = call('fs_input_ptr') >>> 0;
    const capacity = call('fs_input_capacity') >>> 0;
    if (capacity < byteLength) {
      failShaperStage(onStageError, `wasm input buffer capacity ${capacity} < ${byteLength}`, {
        reason: 'capacity-short', capacity, requested: byteLength, ptr, ensurePtr,
      });
    }
    if (ptr !== ensurePtr) {
      failShaperStage(onStageError, `fs_input_ensure_capacity returned pointer ${ensurePtr} but fs_input_ptr() reports ${ptr}`, {
        reason: 'pointer-mismatch', ensurePtr, inputPtr: ptr, requested: byteLength,
      });
    }
    if (byteLength > 0) {
      if (ptr === 0) {
        failShaperStage(onStageError, `fs_input_ensure_capacity(${byteLength}) returned a null pointer (staging failed closed: over the 64 MiB arena cap or allocation failure)`, {
          reason: 'null-pointer', ensurePtr, ptr, requested: byteLength,
        });
      }
      const buffer = memory.buffer;
      if (!Number.isSafeInteger(ptr + byteLength) || ptr + byteLength > buffer.byteLength) {
        failShaperStage(onStageError, `wasm input range [${ptr}, ${ptr + byteLength}) exceeds memory byteLength ${buffer.byteLength}`, {
          reason: 'out-of-range', pointer: ptr, length: byteLength, memoryBytes: buffer.byteLength,
        });
      }
      writeStagedPayload(buffer, ptr, byteLength, bytes, codePoints);
    }
    return { ptr, capacity };
  }
  if (mode === 'core') {
    const ptr = toU32Result(call('fs_input_ensure_capacity', byteLength), 'fs_input_ensure_capacity');
    const capacity = toU32Result(call('fs_input_capacity'), 'fs_input_capacity');
    if (capacity < byteLength) {
      fail('INPUT_CAPACITY', `fs_input_ensure_capacity(${byteLength}) left input capacity at ${capacity}`, {
        requested: byteLength, capacity, pointer: ptr,
      });
    }
    if (byteLength > 0) {
      // High-water capacity covers the request; reject a null pointer
      // (MEMORY_OUT_OF_BOUNDS null-pointer) and any range past the live buffer
      // before writing.
      const buffer = assertCoreMemoryRange(memory, ptr, byteLength, 'input', 1);
      writeStagedPayload(buffer, ptr, byteLength, bytes, codePoints);
    }
    return { ptr, capacity };
  }
  // authority profile
  const ensurePtr = authorityU32(call('fs_input_ensure_capacity', byteLength), 'fs_input_ensure_capacity', fail);
  const capacity = authorityU32(call('fs_input_capacity'), 'fs_input_capacity', fail);
  if (capacity < byteLength) {
    const details = { requested: byteLength, capacity };
    if (count !== undefined) details.count = count;
    fail('INPUT_CAPACITY', `input capacity ${capacity} < requested ${byteLength} bytes after fs_input_ensure_capacity`, details);
  }
  if (byteLength > 0 && ensurePtr === 0) {
    const details = {
      exportName: 'fs_input_ensure_capacity',
      ensurePtr,
      inputPtr: 0,
      length: byteLength,
      reason: 'null-pointer',
    };
    if (count !== undefined) details.count = count;
    fail('INPUT_OUT_OF_RANGE', `fs_input_ensure_capacity(${byteLength}) returned a null pointer for non-empty input (staging failed closed: over the 64 MiB arena cap or allocation failure)`, details);
  }
  const ptr = authorityU32(call('fs_input_ptr'), 'fs_input_ptr', fail);
  if (ptr !== ensurePtr) {
    fail('INVALID_NATIVE_RETURN', `fs_input_ensure_capacity returned pointer 0x${ensurePtr.toString(16)} but fs_input_ptr() reports 0x${ptr.toString(16)}`, {
      exportName: 'fs_input_ensure_capacity', ensurePtr, inputPtr: ptr, reason: 'pointer-mismatch',
    });
  }
  const buffer = readAuthorityMemoryBuffer(memory, fail);
  if (ptr > buffer.byteLength || byteLength > buffer.byteLength - ptr) {
    fail('INPUT_OUT_OF_RANGE', `input range [${ptr}, ${ptr + byteLength}) exceeds memory byteLength ${buffer.byteLength}`, {
      pointer: ptr, length: byteLength, memoryBytes: buffer.byteLength,
    });
  }
  writeStagedPayload(buffer, ptr, byteLength, bytes, codePoints);
  return { ptr, capacity };
}

function writeStagedPayload(buffer, pointer, byteLength, bytes, codePoints) {
  if (present(bytes)) {
    new Uint8Array(buffer, pointer, byteLength).set(bytes);
    return;
  }
  if (present(codePoints)) {
    const dv = new DataView(buffer, pointer, byteLength);
    for (let i = 0; i < codePoints.length; i += 1) dv.setUint32(i * 4, codePoints[i] >>> 0, true);
  }
}

// ---------------------------------------------------------------------------
// Core result validation
// ---------------------------------------------------------------------------

function toU32Result(value, exportName) {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < -0x80000000 || value > MAX_U32) {
    coreFail('INVALID_RESULT', `${exportName}() returned a non-u32 result (${describeValue(value)})`, {
      exportName,
      result: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
    });
  }
  return value >>> 0;
}

function toI32Result(value, exportName) {
  if (typeof value !== 'number' || !Number.isInteger(value)
    || value < -0x80000000 || value > MAX_U32) {
    coreFail('INVALID_RESULT', `${exportName}() returned a non-i32 result (${describeValue(value)})`, {
      exportName,
      result: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
    });
  }
  return value | 0;
}

function toFiniteNumber(value, exportName) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    coreFail('INVALID_RESULT', `${exportName}() returned a non-finite number (${describeValue(value)})`, { exportName });
  }
  return value;
}

function normalizeInputByteLength(value, label = 'byteLength') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    coreFail('INVALID_INPUT_LENGTH', `${label} must be a uint32 integer, got ${describeValue(value)}`, {
      label,
      value: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
    });
  }
  return value;
}

function normalizeFaceIndex(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_U32) {
    coreFail('INVALID_FACE_INDEX', `faceIndex must be a uint32 integer, got ${describeValue(value)}`, {
      faceIndex: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
    });
  }
  return value >>> 0;
}

function normalizeFontSize(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    coreFail('INVALID_FONT_SIZE', `fontSizePx must be a positive finite number, got ${describeValue(value)}`, {
      fontSizePx: typeof value === 'number' && Number.isFinite(value) ? value : undefined,
    });
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded) || rounded <= 0) {
    coreFail('INVALID_FONT_SIZE', `fontSizePx ${value} is not representable as a positive f32`, { fontSizePx: value });
  }
  return rounded;
}

// ---------------------------------------------------------------------------
// Authority helper delegation (used by createAuthorityFsAccess)
// ---------------------------------------------------------------------------

function authorityU32(value, exportName, fail, { signed = false } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -0x80000000 || value > MAX_U32) {
    fail('INVALID_NATIVE_RETURN', `export ${exportName} returned a non-integer value: ${String(value)}`, {
      exportName, actual: value, reason: 'not-integer',
    });
  }
  if (!signed && value < 0) {
    fail('INVALID_NATIVE_RETURN', `export ${exportName} returned a negative value: ${String(value)}`, {
      exportName, actual: value, reason: 'negative',
    });
  }
  return value >>> 0;
}

function authorityI32(value, exportName, fail) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
    fail('INVALID_NATIVE_RETURN', `export ${exportName} returned a non-integer value: ${String(value)}`, {
      exportName, actual: value, reason: 'not-integer',
    });
  }
  return value;
}

function authorityF32(value, exportName, fail) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail('INVALID_NATIVE_RETURN', `export ${exportName} returned a non-finite number: ${String(value)}`, {
      exportName, actual: value, reason: 'not-finite',
    });
  }
  return value;
}

// ---------------------------------------------------------------------------
// Adapter construction
// ---------------------------------------------------------------------------

const ADAPTER_INSTANCES = new WeakSet();

export function isFontCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

function buildCoreAdapter(bound) {
  const {
    fns,
    exportsObj,
    memory,
    mode,
    coreAbiVersion,
    capabilities,
    atlasPlanAvailable,
    atlasPlanFns,
    atlasPlanMissing,
  } = bound;
  let atlasPlanScratch = new Uint32Array(0);
  const state = { disposed: false };
  const frozenAtlasPlanMissing = Object.freeze(atlasPlanMissing.slice());

  function assertAlive() {
    if (state.disposed) {
      coreFail('DISPOSED', 'adapter has been disposed');
    }
  }

  function invoke(name, arg0, arg1) {
    const fn = fns[name];
    try {
      if (arguments.length <= 1) return fn.call(exportsObj);
      if (arguments.length === 2) return fn.call(exportsObj, arg0);
      if (arguments.length === 3) return fn.call(exportsObj, arg0, arg1);
      return fn.apply(exportsObj, Array.prototype.slice.call(arguments, 1));
    } catch (error) {
      coreFail('EXPORT_CALL_FAILED', `${name}() threw: ${errorText(error)}`, { exportName: name, cause: error });
      return undefined;
    }
  }

  function ensureInputCapacityInternal(byteLength) {
    return stageInputPayload('core', invoke, memory, coreFail, undefined, byteLength, undefined, null, null);
  }

  function stageCodePointArray(cps) {
    const count = cps.length;
    const byteLength = count * 4;
    const { ptr } = ensureInputCapacityInternal(byteLength);
    if (byteLength > 0) {
      const buffer = assertCoreMemoryRange(memory, ptr, byteLength, 'input', 1);
      const dv = new DataView(buffer, ptr, byteLength);
      for (let i = 0; i < count; i += 1) dv.setUint32(i * 4, cps[i] >>> 0, true);
    }
    return { ptr, count, byteLength };
  }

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
    const { ptr } = stageInputPayload('core', invoke, memory, coreFail, undefined, byteLength, undefined, view, null);
    return { ptr, byteLength };
  }

  function stageCodePoints(codePoints) {
    assertAlive();
    const cps = collectCodePoints(codePoints, 'codePoints');
    return stageCodePointArray(cps);
  }

  function parseFace(faceIndex, fontSizePx) {
    assertAlive();
    const index = normalizeFaceIndex(faceIndex);
    const size = normalizeFontSize(fontSizePx);
    const status = toI32Result(invoke('fs_parse_face', index, size), 'fs_parse_face');
    if (status !== FONT_CORE_PARSE_STATUS.OK) {
      const reason = parseStatusReason(status);
      coreFail('PARSE_FAILED', `fs_parse_face(${index}, ${size}) failed with status ${status} (${reason})`, {
        nativeCode: status,
        parseErrorCode: status,
        parseError: reason,
        faceIndex: index,
        fontSizePx: size,
      });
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

  function advanceOf(codePoint) {
    assertAlive();
    const cp = normalizeCodePointStrict(codePoint, 'codePoint');
    return toFiniteNumber(invoke('fs_advance_of', cp), 'fs_advance_of');
  }

  function kernOf(leftCodePoint, rightCodePoint) {
    assertAlive();
    const left = normalizeCodePointStrict(leftCodePoint, 'leftCodePoint');
    const right = normalizeCodePointStrict(rightCodePoint, 'rightCodePoint');
    return toFiniteNumber(invoke('fs_kern_of', left, right), 'fs_kern_of');
  }

  function outputPtr() {
    assertAlive();
    return toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
  }

  function readOutputFloatsFrom(pointer, count, exportName) {
    if (count === 0) return new Float32Array(0);
    const buffer = assertCoreMemoryRange(memory, pointer, count * 4, 'output', 4);
    return readFiniteFloatsView(buffer, pointer, count, (value, index) => {
      coreFail('INVALID_RESULT', `${exportName} output[${index}] is not finite`, { exportName, index });
    });
  }

  function readOutputFloatsInto(target, pointer, count, exportName) {
    const buffer = assertCoreMemoryRange(memory, pointer, count * 4, 'output', 4);
    const f32 = new Float32Array(buffer, pointer, count);
    for (let i = 0; i < count; i += 1) {
      if (!Number.isFinite(f32[i])) {
        coreFail('INVALID_RESULT', `${exportName} output[${i}] is not finite`, { exportName, index: i });
      }
    }
    for (let i = 0; i < count; i += 1) target[i] = f32[i];
    return target;
  }

  function glyphBBox(codePoint) {
    assertAlive();
    const cp = normalizeCodePointStrict(codePoint, 'codePoint');
    const status = toI32Result(invoke('fs_glyph_bbox', cp), 'fs_glyph_bbox');
    if (status !== FONT_CORE_GLYPH_BBOX_STATUS.OK) {
      const reason = glyphBBoxReason(status);
      coreFail('GLYPH_BBOX_FAILED', `fs_glyph_bbox(${cp}) failed with status ${status} (${reason})`, {
        nativeCode: status,
        bboxCode: status,
        bboxReason: reason,
        codePoint: cp,
      });
    }
    const outPtr = toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
    const buffer = assertCoreMemoryRange(memory, outPtr, 16, 'output', 4);
    const f32 = new Float32Array(buffer, outPtr, 4);
    for (let i = 0; i < 4; i += 1) {
      if (!Number.isFinite(f32[i])) {
        coreFail('INVALID_RESULT', `fs_glyph_bbox output[${i}] is not finite`, { exportName: 'fs_glyph_bbox', index: i });
      }
    }
    return { xMin: f32[0], yMin: f32[1], xMax: f32[2], yMax: f32[3] };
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
    coreFail('CHECK_SHAPING_FAILED', `fs_check_shaping(${count}) returned unexpected status ${code}`, {
      nativeCode: code, count,
    });
    return null;
  }

  function fillAdvances(codePoints, maybeOut) {
    assertAlive();
    const cps = collectCodePoints(codePoints, 'codePoints');
    const count = cps.length;
    let out = null;
    if (maybeOut !== undefined && maybeOut !== null) {
      if (!(maybeOut instanceof Float32Array)) {
        coreFail('INVALID_ARGUMENT', 'fillAdvances out must be a Float32Array', { argument: 'out', type: typeof maybeOut });
      }
      if (maybeOut.length < count) {
        coreFail('INVALID_ARGUMENT', `fillAdvances out length ${maybeOut.length} < ${count}`, {
          argument: 'out', expected: count, actual: maybeOut.length,
        });
      }
      out = maybeOut;
    }
    if (count > 0) stageCodePointArray(cps);
    const written = toU32Result(invoke('fs_fill_advances', count >>> 0), 'fs_fill_advances');
    if (written !== count) {
      coreFail('FILL_ADVANCES_FAILED', `fs_fill_advances(${count}) wrote ${written} advances (expected ${count})`, {
        expected: count, written, nativeCode: written, count,
      });
    }
    if (count === 0) {
      return out || new Float32Array(0);
    }
    const outPtr = toU32Result(invoke('fs_output_ptr'), 'fs_output_ptr');
    if (out) return readOutputFloatsInto(out, outPtr, count, 'fs_fill_advances');
    return readOutputFloatsFrom(outPtr, count, 'fs_fill_advances');
  }

  function hasCapability(bit) {
    if (capabilities === null || capabilities === undefined) return false;
    if (typeof bit !== 'number' || !Number.isInteger(bit) || bit <= 0 || bit > MAX_U32) return false;
    const masked = bit >>> 0;
    return (((capabilities >>> 0) & masked) >>> 0) === masked;
  }

  // M404 RES-1: optional `atlas-plan` planner (fresh-atlas shelf packing for
  // `overflowPolicy: 'fail'`, no preset pages). Feature-detected at binding
  // time: when the injected exports carry the three additive `fs_atlas_*`
  // functions the planner stages `glyphCount` LE u32 `[width, height]` pairs in
  // the shared Font slot, calls `fs_atlas_plan`, and decodes the output word
  // layout (header, glyph records, page shelf records). When the surface is
  // absent the adapter keeps its JS fallback path and `planAtlas` fails closed
  // with `ATLAS_PLAN_UNAVAILABLE`.
  function invokeOptional(name, fn, a0, a1, a2, a3, a4, a5) {
    try {
      const argc = arguments.length - 2;
      if (argc <= 0) return fn.call(exportsObj);
      if (argc === 6) return fn.call(exportsObj, a0, a1, a2, a3, a4, a5);
      return fn.apply(exportsObj, Array.prototype.slice.call(arguments, 2));
    } catch (error) {
      coreFail('EXPORT_CALL_FAILED', `${name}() threw: ${errorText(error)}`, { exportName: name, cause: error });
      return undefined;
    }
  }

  function normalizeAtlasPlanInteger(value, label, min, max) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      coreFail('INVALID_ARGUMENT', `atlas plan ${label} must be an integer in ${min}..${max}, got ${describeValue(value)}`, { label });
    }
    return value;
  }

  function readAtlasPlanOption(request, key, fallback, min, max) {
    const res = readProp(request, key);
    if (!res.ok) {
      coreFail('INVALID_ARGUMENT', `atlas plan ${key} getter threw: ${errorText(res.error)}`, { label: key, cause: res.error });
    }
    if (res.value === undefined) return fallback;
    return normalizeAtlasPlanInteger(res.value, key, min, max);
  }

  function planAtlas(request) {
    assertAlive();
    if (!atlasPlanAvailable) {
      coreFail('ATLAS_PLAN_UNAVAILABLE', `injected font-shaper exports lack the atlas-plan surface (${atlasPlanMissing.join(', ')}); build crates/audit-font-shaper with --features atlas-plan`, {
        missing: frozenAtlasPlanMissing,
        required: FONT_CORE_ATLAS_PLAN_FUNCTIONS,
      });
    }
    if (!isObjectLike(request) || Array.isArray(request) || ArrayBuffer.isView(request)) {
      coreFail('INVALID_ARGUMENT', `atlas plan request must be an object, got ${describeValue(request)}`, { argument: 'request' });
    }
    const pageWidth = readAtlasPlanOption(request, 'pageWidth', undefined, 1, FONT_CORE_ATLAS_PLAN_ABI.MAX_DIM);
    const pageHeight = readAtlasPlanOption(request, 'pageHeight', undefined, 1, FONT_CORE_ATLAS_PLAN_ABI.MAX_DIM);
    if (pageWidth === undefined || pageHeight === undefined) {
      coreFail('INVALID_ARGUMENT', 'atlas plan request requires pageWidth and pageHeight', { argument: 'pageWidth' });
    }
    const padding = readAtlasPlanOption(request, 'padding', 0, 0, FONT_CORE_ATLAS_PLAN_ABI.MAX_DIM);
    const gap = readAtlasPlanOption(request, 'gap', padding, 0, FONT_CORE_ATLAS_PLAN_ABI.MAX_DIM);
    const maxPages = readAtlasPlanOption(request, 'maxPages', 1, 1, MAX_U32);
    const glyphsRes = readProp(request, 'glyphs');
    if (!glyphsRes.ok || !Array.isArray(glyphsRes.value)) {
      coreFail('INVALID_ARGUMENT', 'atlas plan request requires a glyphs array', { argument: 'glyphs' });
    }
    const glyphsRaw = glyphsRes.value;
    const count = glyphsRaw.length;
    if (!Number.isInteger(count) || count < 0) {
      coreFail('INVALID_ARGUMENT', 'atlas plan glyphs length must be a non-negative integer', { argument: 'glyphs' });
    }
    if (count > FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS) {
      coreFail('ATLAS_PLAN_TOO_MANY_GLYPHS', `atlas plan glyph count ${count} exceeds cap ${FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS}`, {
        count,
        max: FONT_CORE_ATLAS_PLAN_ABI.MAX_GLYPHS,
      });
    }
    if (atlasPlanScratch.length < count * 2) atlasPlanScratch = new Uint32Array(count * 2);
    const scratch = atlasPlanScratch;
    for (let i = 0; i < count; i += 1) {
      const glyph = glyphsRaw[i];
      let width;
      let height;
      if (Array.isArray(glyph)) {
        try {
          width = glyph[0];
          height = glyph[1];
        } catch (_error) {
          coreFail('INVALID_ARGUMENT', `atlas plan glyphs[${i}] must be readable`, { index: i });
        }
      } else if (isObjectLike(glyph)) {
        try {
          width = glyph.width;
          height = glyph.height;
        } catch (_error) {
          coreFail('INVALID_ARGUMENT', `atlas plan glyphs[${i}] width/height must be readable`, { index: i });
        }
      } else {
        coreFail('INVALID_ARGUMENT', `atlas plan glyphs[${i}] must be { width, height } or [width, height]`, { index: i });
      }
      scratch[i * 2] = normalizeAtlasPlanInteger(width, `glyphs[${i}].width`, 0, MAX_U32) >>> 0;
      scratch[i * 2 + 1] = normalizeAtlasPlanInteger(height, `glyphs[${i}].height`, 0, MAX_U32) >>> 0;
    }

    if (count > 0) {
      const byteLength = count * FONT_CORE_ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH;
      const { ptr } = ensureInputCapacityInternal(byteLength);
      const buffer = assertCoreMemoryRange(memory, ptr, byteLength, 'atlas-plan input', 4);
      const dv = new DataView(buffer, ptr, byteLength);
      for (let i = 0; i < count; i += 1) {
        dv.setUint32(i * 8, scratch[i * 2], true);
        dv.setUint32(i * 8 + 4, scratch[i * 2 + 1], true);
      }
    }

    const rawStatus = invokeOptional('fs_atlas_plan', atlasPlanFns.fs_atlas_plan, pageWidth, pageHeight, padding, gap, maxPages, count);
    const status = toI32Result(rawStatus, 'fs_atlas_plan');
    if (status !== FONT_CORE_ATLAS_PLAN_RETURN.OK) {
      if (status === FONT_CORE_ATLAS_PLAN_RETURN.INVALID_PARAMS) {
        coreFail('INVALID_ARGUMENT', `fs_atlas_plan rejected the planning parameters (native ${status})`, {
          nativeCode: status, pageWidth, pageHeight, padding, gap, maxPages,
        });
      }
      if (status === FONT_CORE_ATLAS_PLAN_RETURN.TOO_MANY_GLYPHS) {
        coreFail('ATLAS_PLAN_TOO_MANY_GLYPHS', `fs_atlas_plan rejected the glyph count ${count} (native ${status})`, { nativeCode: status, count });
      }
      if (status === FONT_CORE_ATLAS_PLAN_RETURN.INPUT_UNAVAILABLE) {
        coreFail('ATLAS_PLAN_INPUT_STAGE_FAILED', `fs_atlas_plan could not read the staged request (native ${status})`, {
          nativeCode: status, byteLength: count * FONT_CORE_ATLAS_PLAN_ABI.REQUEST_BYTES_PER_GLYPH,
        });
      }
      coreFail('ATLAS_PLAN_FAILED', `fs_atlas_plan failed closed with status ${status}`, { nativeCode: status });
    }

    const outputLen = toU32Result(invokeOptional('fs_atlas_plan_output_len', atlasPlanFns.fs_atlas_plan_output_len), 'fs_atlas_plan_output_len');
    if (outputLen < FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS) {
      coreFail('ATLAS_PLAN_INVALID_RESULT', `fs_atlas_plan output has ${outputLen} words (expected at least ${FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS})`, { outputLen });
    }
    const outputPtr = toU32Result(invokeOptional('fs_atlas_plan_output_ptr', atlasPlanFns.fs_atlas_plan_output_ptr), 'fs_atlas_plan_output_ptr');
    const outBuffer = assertCoreMemoryRange(memory, outputPtr, outputLen * 4, 'atlas-plan output', 4);
    const words = new Uint32Array(outBuffer, outputPtr, outputLen);
    const pageCount = words[0];
    const placedCount = words[1];
    const failedCount = words[2];
    if (placedCount + failedCount !== count) {
      coreFail('ATLAS_PLAN_INVALID_RESULT', `fs_atlas_plan header counts ${placedCount}+${failedCount} do not match glyph count ${count}`, { placedCount, failedCount, count });
    }
    const expectedWords = FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS
      + count * FONT_CORE_ATLAS_PLAN_ABI.GLYPH_WORDS
      + pageCount * FONT_CORE_ATLAS_PLAN_ABI.PAGE_WORDS;
    if (outputLen !== expectedWords) {
      coreFail('ATLAS_PLAN_INVALID_RESULT', `fs_atlas_plan output has ${outputLen} words (expected ${expectedWords})`, { outputLen, expectedWords, pageCount, count });
    }
    const glyphs = new Array(count);
    let offset = FONT_CORE_ATLAS_PLAN_ABI.HEADER_WORDS;
    for (let i = 0; i < count; i += 1) {
      const statusWord = words[offset + 3];
      const statusName = FONT_CORE_ATLAS_PLAN_STATUS_NAMES[statusWord];
      if (statusName === undefined) {
        coreFail('ATLAS_PLAN_INVALID_RESULT', `fs_atlas_plan glyph ${i} has unknown status ${statusWord}`, { index: i, status: statusWord });
      }
      glyphs[i] = {
        pageIndex: words[offset],
        x: words[offset + 1],
        y: words[offset + 2],
        status: statusWord,
        statusName,
        placed: statusWord === FONT_CORE_ATLAS_PLAN_STATUS.PLACED,
      };
      offset += FONT_CORE_ATLAS_PLAN_ABI.GLYPH_WORDS;
    }
    const pages = new Array(pageCount);
    for (let i = 0; i < pageCount; i += 1) {
      pages[i] = {
        cursorX: words[offset],
        cursorY: words[offset + 1],
        shelfHeight: words[offset + 2],
      };
      offset += FONT_CORE_ATLAS_PLAN_ABI.PAGE_WORDS;
    }
    return { ok: true, pageCount, placedCount, failedCount, glyphs, pages };
  }

  function describe() {
    const info = {
      mode,
      namespace: FONT_CORE_NAMESPACE,
      coreAbiVersion,
      capabilities,
      disposed: state.disposed,
    };
    // Non-enumerable so the pinned 5-key describe() shape stays intact for
    // exact-shape consumers while callers can still probe the optional
    // atlas-plan surface.
    Object.defineProperty(info, 'atlasPlanAvailable', { value: atlasPlanAvailable, enumerable: false });
    return Object.freeze(info);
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
    get hasAtlasPlan() { return atlasPlanAvailable; },
    get atlasPlanMissing() { return frozenAtlasPlanMissing; },
    planAtlas,
    plan_atlas: planAtlas,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

function createOrResolveAdapter(options, required) {
  if (isFontCoreAdapter(options)) {
    if (options.disposed) {
      coreFail('DISPOSED', 'adapter has been disposed');
    }
    return options;
  }
  const bound = resolveCoreBinding(options, required);
  if (bound === null) return null;
  return buildCoreAdapter(bound);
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

// ---------------------------------------------------------------------------
// Authority profile binding helpers (shared with the unified font engine)
// ---------------------------------------------------------------------------

const AUTHORITY_STANDALONE_KEYS = Object.freeze([
  'wasmBytes',
  'wasmModule',
  'embeddedBytes',
  'loadBytes',
  'loadWasmBytes',
  'instantiate',
]);
const AUTHORITY_EXPORTS_KEYS = Object.freeze([
  'fontExports',
  'wasmExports',
  'fontWasmExports',
  'exports',
  'coreExports',
]);
const AUTHORITY_MEMORY_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'fontMemory',
  'coreMemory',
]);
const AUTHORITY_OPTION_KEYS = Object.freeze([
  ...CORE_INJECTION_KEYS,
  ...AUTHORITY_EXPORTS_KEYS,
  ...INSTANCE_INJECTION_KEYS,
  ...AUTHORITY_MEMORY_KEYS,
  ...CAPABILITIES_INJECTION_KEYS,
  ...AUTHORITY_STANDALONE_KEYS,
]);

function classifyAuthorityBindingOptions(options, fail) {
  if (!isObjectLike(options)) {
    fail('INVALID_OPTIONS', `options must be an object (received ${typeof options})`, { type: typeof options });
  }
  if (looksLikeRawFontExports(options, { requireNoExportsKey: true, includeForeignPrefixes: false }, fail)) {
    const binding = {
      key: 'exports',
      exportsObj: options,
      wrapper: false,
      wrapperMemory: undefined,
      wrapperCapabilities: [],
      explicitCore: false,
    };
    return { kind: 'binding', bindings: [binding], memoryOptions: [], capabilityOptions: [] };
  }
  const entries = readOptionValues(options, AUTHORITY_OPTION_KEYS, fail);
  const standaloneKeys = AUTHORITY_STANDALONE_KEYS.filter((key) => hasOwnEntry(entries, key));
  if (standaloneKeys.length > 0) {
    fail('INVALID_SOURCE', `requires injected fs_* exports + shared memory; standalone wasm source options are not supported (${standaloneKeys.join(', ')})`, {
      keys: standaloneKeys,
      reason: 'standalone-wasm-unsupported',
    });
  }
  const coreKeys = CORE_INJECTION_KEYS.filter((key) => hasOwnEntry(entries, key));
  const exportsKeys = AUTHORITY_EXPORTS_KEYS.filter((key) => hasOwnEntry(entries, key));
  const instanceKeys = INSTANCE_INJECTION_KEYS.filter((key) => hasOwnEntry(entries, key));
  const sourceKeys = [...coreKeys, ...exportsKeys, ...instanceKeys];
  const memoryOptions = AUTHORITY_MEMORY_KEYS
    .filter((key) => hasOwnEntry(entries, key))
    .map((key) => ({ source: `options.${key}`, value: entries[key] }));
  const capabilityOptions = CAPABILITIES_INJECTION_KEYS
    .filter((key) => hasOwnEntry(entries, key))
    .map((key) => ({ source: `options.${key}`, value: entries[key] }));
  if (sourceKeys.length === 0) {
    if (memoryOptions.length > 0 || capabilityOptions.length > 0) {
      fail('INVALID_SOURCE', 'injection provided memory/capabilities without font exports', { reason: 'memory-without-exports' });
    }
    return { kind: 'none' };
  }
  const explicitCore = coreKeys.length > 0;
  const bindings = sourceKeys.map((key) => {
    const extracted = extractBindingCandidate({ key, value: entries[key] }, { strict: false }, fail);
    return {
      key,
      exportsObj: extracted.exports,
      wrapper: extracted.wrapper,
      wrapperMemory: extracted.wrapperMemory,
      wrapperCapabilities: extracted.wrapperCapabilities,
      explicitCore,
    };
  });
  for (let i = 1; i < bindings.length; i += 1) {
    if (bindings[i].exportsObj !== bindings[0].exportsObj) {
      fail('INJECTION_CONFLICT', `options provide conflicting exports bindings (${bindings.map((b) => b.key).join(', ')})`, {
        conflict: bindings.map((b) => b.key).slice(),
      });
    }
  }
  return { kind: 'binding', bindings, memoryOptions, capabilityOptions };
}

function withResolvedMemory(exportsObj, memory, fail) {
  if (!memory) return exportsObj;
  const existing = readProp(exportsObj, 'memory');
  if (existing.ok && existing.value === memory) return exportsObj;
  const bound = {};
  const keys = readEnumerableKeys(exportsObj, fail, 'exports keys could not be read');
  for (const key of keys) {
    const res = readProp(exportsObj, key);
    if (!res.ok) {
      fail('INVALID_EXPORTS', `exports.${key} getter threw while binding memory: ${errorText(res.error)}`, {
        exportName: key, cause: res.error,
      });
    }
    bound[key] = res.value;
  }
  bound.memory = memory;
  return bound;
}

function validateAuthorityCoreSurface(exportsObj, explicitCore, wrapperList, fail) {
  const probes = readCoreProbeFunctions(exportsObj, undefined, fail);
  const probePresent = probes.abi !== undefined || probes.caps !== undefined;
  const unifiedCore = explicitCore || probePresent || wrapperList.length > 0 || exportsHaveCorePrefixes(exportsObj, fail);
  if (!unifiedCore) {
    return { unifiedCore: false, coreAbiVersion: null, capabilities: null };
  }
  const missingProbes = [];
  if (typeof probes.abi !== 'function') missingProbes.push('air_core_abi_version');
  if (typeof probes.caps !== 'function') missingProbes.push('air_core_capabilities');
  if (missingProbes.length > 0) {
    fail('CORE_PROBES_MISSING', `unified-core exports are missing ${missingProbes.join(', ')}`, {
      missing: missingProbes,
      explicitCore: Boolean(explicitCore),
    });
  }
  const coreAbi = callCoreProbe(probes.abi, 'air_core_abi_version', exportsObj, fail, undefined);
  validateCoreAbiVersion(coreAbi, undefined, fail);
  const rawMask = callCoreProbe(probes.caps, 'air_core_capabilities', exportsObj, fail, undefined);
  const exportMask = validateCapabilityMask(rawMask, 'air_core_capabilities', fail);
  const wrapperMask = validateWrapperCapabilityMasks(wrapperList, exportMask, fail);
  void wrapperMask;
  return { unifiedCore: true, coreAbiVersion: coreAbi, capabilities: exportMask };
}

function buildAuthorityBindingSpec(classified, fail, requiredFunctions) {
  if (!classified || classified.kind !== 'binding') {
    fail('INVALID_SOURCE', 'source is required (injected fs_* exports + shared memory)');
  }
  const bindings = classified.bindings;
  const primaryExports = bindings[0].exportsObj;
  const fns = readRequiredFunctionMap(primaryExports, undefined, requiredFunctions, fail, 'authority');
  const memoryCandidates = [];
  for (const binding of bindings) {
    const memorySource = binding.wrapper ? `${binding.key}.exports.memory` : `${binding.key}.memory`;
    const memRes = readProp(binding.exportsObj, 'memory');
    if (!memRes.ok) {
      fail('MEMORY_INVALID', `exports.memory getter threw: ${errorText(memRes.error)}`, {
        source: memorySource,
        reason: 'exports-memory-getter',
        cause: memRes.error,
      });
    }
    if (present(memRes.value)) memoryCandidates.push({ source: memorySource, value: memRes.value });
    if (binding.wrapperMemory !== undefined) {
      memoryCandidates.push({ source: `${binding.key}.memory`, value: binding.wrapperMemory });
    }
  }
  for (const entry of classified.memoryOptions) memoryCandidates.push(entry);
  const memory = resolveMemoryCandidates(memoryCandidates, fail, 'authority');
  const wrapperCapabilities = [];
  for (const binding of bindings) {
    for (const cap of binding.wrapperCapabilities) wrapperCapabilities.push(cap);
  }
  for (const cap of classified.capabilityOptions) wrapperCapabilities.push(cap);
  const core = validateAuthorityCoreSurface(primaryExports, bindings[0].explicitCore, wrapperCapabilities, fail);
  const boundExports = withResolvedMemory(primaryExports, memory, fail);
  return {
    fns,
    exportsObj: boundExports,
    memory,
    mode: core.unifiedCore ? 'unified-core' : 'standalone',
    coreAbiVersion: core.coreAbiVersion,
    capabilities: core.capabilities,
  };
}

// ---------------------------------------------------------------------------
// Authority fs_* access (shared with the unified font engine)
// ---------------------------------------------------------------------------

function createAuthorityFsAccess({ fns, exportsObj, memory, fail }) {
  function call(exportName, a0, a1, a2, a3) {
    const fn = fns[exportName];
    try {
      switch (arguments.length) {
        case 1: return fn.call(exportsObj);
        case 2: return fn.call(exportsObj, a0);
        case 3: return fn.call(exportsObj, a0, a1);
        case 4: return fn.call(exportsObj, a0, a1, a2);
        case 5: return fn.call(exportsObj, a0, a1, a2, a3);
        default: return fn.apply(exportsObj, Array.prototype.slice.call(arguments, 1));
      }
    } catch (error) {
      fail('NATIVE_CALL_FAILED', `export ${exportName} threw: ${errorText(error)}`, { exportName, cause: error });
      return undefined;
    }
  }

  function u32Result(value, exportName, options = {}) {
    return authorityU32(value, exportName, fail, options);
  }

  function i32Result(value, exportName) {
    return authorityI32(value, exportName, fail);
  }

  function f32Result(value, exportName) {
    return authorityF32(value, exportName, fail);
  }

  function readMemoryBuffer() {
    return readAuthorityMemoryBuffer(memory, fail);
  }

  function stageBytes(bytes) {
    const n = bytes.byteLength;
    if (!Number.isInteger(n) || n <= 0 || n > MAX_U32) {
      fail('INVALID_FONT_BYTES', `fontBytes length ${String(n)} is invalid`, { length: n });
    }
    stageInputPayload('authority', call, memory, fail, undefined, n, undefined, bytes, null);
  }

  function stageCodePoints(cps) {
    const count = cps.length;
    if (count === 0) return;
    const byteLength = count * 4;
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > MAX_U32) {
      fail('INVALID_CODE_POINT', `code point staging length ${String(byteLength)} is invalid`, { count, byteLength });
    }
    stageInputPayload('authority', call, memory, fail, undefined, byteLength, count, null, cps);
  }

  function readOutputFloats(count, exportName) {
    if (count === 0) return new Float32Array(0);
    const ptr = authorityU32(call('fs_output_ptr'), 'fs_output_ptr', fail);
    const buffer = readAuthorityMemoryBuffer(memory, fail);
    const byteLength = count * 4;
    if (ptr > buffer.byteLength || byteLength > buffer.byteLength - ptr) {
      fail('OUTPUT_OUT_OF_RANGE', `output range [${ptr}, ${ptr + byteLength}) exceeds memory byteLength ${buffer.byteLength}`, {
        pointer: ptr,
        length: byteLength,
        memoryBytes: buffer.byteLength,
        exportName,
      });
    }
    return readFiniteFloatsView(buffer, ptr, count, (value, index) => {
      fail('INVALID_NATIVE_RETURN', `${exportName} produced non-finite output at index ${index}: ${String(value)}`, {
        exportName, index, actual: value, reason: 'non-finite-output',
      });
    });
  }

  return { call, u32Result, i32Result, f32Result, readMemoryBuffer, stageBytes, stageCodePoints, readOutputFloats };
}

// ---------------------------------------------------------------------------
// Shaper fs_* access (delegated from font-shaper.mjs)
// ---------------------------------------------------------------------------

function createShaperFsAccess(exportsObj, memory, onStageError) {
  const resolveExports = typeof exportsObj === 'function' ? exportsObj : () => exportsObj;
  function call(name, a0, a1, a2, a3) {
    const ex = resolveExports();
    const fn = ex[name];
    switch (arguments.length) {
      case 1: return fn.call(ex);
      case 2: return fn.call(ex, a0);
      case 3: return fn.call(ex, a0, a1);
      case 4: return fn.call(ex, a0, a1, a2);
      case 5: return fn.call(ex, a0, a1, a2, a3);
      default: return fn.apply(ex, Array.prototype.slice.call(arguments, 1));
    }
  }
  function stageInputBytes(bytes) {
    const byteLength = bytes.byteLength;
    return stageInputPayload('shaper', call, memory, undefined, onStageError, byteLength, undefined, bytes, null);
  }

  function stageInputCodePoints(cps) {
    const byteLength = cps.length * 4;
    if (byteLength === 0) return;
    stageInputPayload('shaper', call, memory, undefined, onStageError, byteLength, undefined, null, cps);
  }

  return { stageInputBytes, stageInputCodePoints };
}

function readRawFloat32(memory, pointer, count) {
  return new Float32Array(memory.buffer, pointer, count);
}

/**
 * Internal shared fs_* kernel used by the sibling adapter
 * (`font-shaper.mjs`) and the unified font engine. Not part of the air-font
 * public index surface: only the canonical adapter exports below are re-exported.
 */
export const FONT_ADAPTER_INTERNALS = Object.freeze({
  REQUIRED_FUNCTIONS: FONT_CORE_REQUIRED_FUNCTIONS,
  REQUIRED_EXPORTS: FONT_CORE_REQUIRED_EXPORTS,
  ATLAS_PLAN_FUNCTIONS: FONT_CORE_ATLAS_PLAN_FUNCTIONS,
  ATLAS_PLAN_ABI: FONT_CORE_ATLAS_PLAN_ABI,
  validateExportsPresenceLenient,
  createShaperFsAccess,
  createAuthorityFsAccess,
  classifyAuthorityBindingOptions,
  buildAuthorityBindingSpec,
  normalizeCodePointValue,
  normalizeCodePointStrict,
  collectCodePoints,
  toByteViewSnapshot,
  parseStatusReason,
  glyphBBoxReason,
  shapingReasonForCode,
  readRawFloat32,
  readProp,
  isObjectLike,
  present,
  isArrayBufferLike,
  isByteSource,
  errorText,
  describeValue,
});

export default createFontCoreAdapter;
