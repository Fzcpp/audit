/**
 * M511 PARSE-1d value core adapter: fail-closed JS bridge over the M489
 * `values-parse` Rust kernel ABI (`air_style_value_*` exports linked into
 * the unified core `crates/audit-core/dist/audit_core.wasm`).
 *
 * The adapter consumes an injected `{ exports, memory }` binding (or a raw
 * wasm exports table carrying `memory`). The binding is validated once at
 * creation; every parse re-reads `memory.buffer` after any kernel call that
 * may grow linear memory and copies all records / text out into fresh plain
 * JS values. No live wasm view or string slice is ever returned.
 *
 * ABI surface (11 value functions + 2 input staging functions, ABI version 1):
 *
 *   air_style_input_ensure / air_style_input_ptr
 *   air_style_value_abi_version
 *   air_style_value_parse_length(ptr, len)
 *   air_style_value_parse_color(ptr, len, hasCurrent, r, g, b, a)
 *   air_style_value_parse_filter(ptr, len, curR, curG, curB, curA,
 *                                parentFontSize, rootFontSize, viewportW, viewportH)
 *   air_style_value_parse_transform(ptr, len, parentFontSize, rootFontSize,
 *                                   viewportW, viewportH)
 *   air_style_value_result_ptr / result_count / result_stride
 *   air_style_value_text_ptr / text_len
 *   air_style_value_error_code
 *
 * Record layouts (little-endian u32 words; f32 fields are f32 bit patterns):
 *   length    (stride 16, 1 record):  [unit, value, exprOff, exprLen]
 *   color     (stride 16, 1 record):  [r, g, b, a]
 *   filter    (stride 44, N records): [kind, value, offsetX, offsetY, blur,
 *                                      r, g, b, a, urlOff, urlLen]
 *   transform (stride 48, 1 record):  [m0..m5, pctW0, pctW1, pctH0, pctH1,
 *                                      hasPercent, reserved]
 *
 * Return shapes mirror the retired legacy JS value parser / resolver oracle
 * exactly (the adapter has no JS parser fallback; consumers get either the
 * decoded kernel value or a typed error):
 *
 *   parseLength(text, options?) ->
 *     `{ value, unit }` with unit `px | em | rem | ch | % | vw | vh | auto | none`,
 *     or `{ value: 0, unit: 'calc', expression }` for math functions.
 *     The oracle exposes no `unitName` / `px` / `pxTerm` fields on this record.
 *   parseColor(text, options?) -> `{ r, g, b, a }` normalized 0..1 floats.
 *     The oracle exposes `a` (no separate `alpha` alias).
 *   parseFilterList(text, options?) -> array of step objects (or `[]` for
 *     `none`): `{ type: 'blur'|'brightness'|..., value }`,
 *     `{ type: 'hue-rotate', value }`, `{ type: 'url', url }`,
 *     `{ type: 'drop-shadow', offsetX, offsetY, blur, color: { r, g, b, a } }`.
 *     The oracle returns the bare array (no `{ filters }` wrapper).
 *   parseTransform(text, options?) -> the `resolver.mjs` `parseTransform`
 *     shape: a plain 6-number matrix `[a, b, c, d, tx, ty]` with non-enumerable
 *     zero `pctW` / `pctH` vectors when no percentage translate is present, or
 *     `{ matrix, pctW, pctH }` when `hasPercent` is set.
 *
 * Because the kernel stores f32 records, decoded numbers are exact f32 values
 * of the Rust f64 computations (tests compare `Math.fround(oracle)` for exact
 * equality and within 1e-5 for colour/matrix fields); negative zero is
 * canonicalized to `+0` in the f32 records.
 *
 * Kernel status mapping (`air_style_value_parse_*` return value):
 *   0 ok; 1 empty input; 2 invalid CSS value; 3 invalid UTF-8 input;
 *   4 bounded limit / f32 overflow; 11 out-of-bounds span; 12 misaligned.
 * Statuses 1 and 2 return `null` by default (matching the oracle's
 * null-on-invalid convention); `{ strict: true }` turns them into typed
 * `STATUS_EMPTY` / `INVALID_VALUE` errors. Statuses 3, 4, 11, 12 and any
 * unexpected status always throw `ValueCoreAdapterError`. ABI, memory,
 * staging, structural and malformed-output failures throw
 * `ValueCoreAdapterError` as well — the adapter never silently falls back to
 * a JS parser.
 *
 * Options:
 *   - all parsers: `{ strict?: boolean }`
 *   - parseColor: `{ currentColor?: { r, g, b, a } | string | null }`
 *   - parseFilterList: `{ currentColor?: { r, g, b, a } | null,
 *                         lengthCtx?: { parentFontSize?, rootFontSize?,
 *                                       viewport?: { width, height } } }`
 *   - parseTransform: `{ parentFontSize?, rootFontSize?,
 *                        viewport?: { width, height } }`
 *   `currentColor` for parseFilterList matches the oracle's object-only
 *   contract; parseColor also accepts a CSS string (resolved through the
 *   kernel, no JS parser). Without a usable filter viewport (`width >= 0` and
 *   `height >= 0`) the kernel fails closed on viewport-dependent filter
 *   lengths, matching the oracle. Literal `vw` / `vh` filter lengths resolve
 *   against the `lengthCtx` viewport when a usable viewport is supplied and
 *   fail closed (null) without one; percent filter lengths are rejected like
 *   the oracle.
 *
 * Pure ESM + WebAssembly only: no host built-in module imports, no host page
 * globals, no dynamic code generation, LF endings.
 */

export const VALUE_CORE_ADAPTER_NAME = 'value-core-adapter';
export const VALUE_CORE_ADAPTER_ABI_VERSION = 1;

export const VALUE_CORE_ADAPTER_ERROR = Object.freeze({
  INVALID_OPTIONS: 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
  MISSING_EXPORTS: 'VALUE_CORE_ADAPTER_MISSING_EXPORTS',
  ABI_MISMATCH: 'VALUE_CORE_ADAPTER_ABI_MISMATCH',
  MEMORY_INVALID: 'VALUE_CORE_ADAPTER_MEMORY_INVALID',
  INPUT_INVALID: 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  STATUS_EMPTY: 'VALUE_CORE_ADAPTER_STATUS_EMPTY',
  INVALID_VALUE: 'VALUE_CORE_ADAPTER_INVALID_VALUE',
  LIMIT_EXCEEDED: 'VALUE_CORE_ADAPTER_LIMIT_EXCEEDED',
  BAD_UTF8: 'VALUE_CORE_ADAPTER_BAD_UTF8',
  OOB: 'VALUE_CORE_ADAPTER_OOB',
  MISALIGNED: 'VALUE_CORE_ADAPTER_MISALIGNED',
  KERNEL_FAILURE: 'VALUE_CORE_ADAPTER_KERNEL_FAILURE',
});

export const VALUE_CORE_KERNEL_STATUS = Object.freeze({
  OK: 0,
  EMPTY: 1,
  INVALID: 2,
  BAD_UTF8: 3,
  LIMIT: 4,
  OUT_OF_BOUNDS: 11,
  MISALIGNED: 12,
});

export const VALUE_CORE_FUNCTION_EXPORTS = Object.freeze([
  'air_style_value_abi_version',
  'air_style_value_parse_length',
  'air_style_value_parse_color',
  'air_style_value_parse_filter',
  'air_style_value_parse_transform',
  'air_style_value_result_ptr',
  'air_style_value_result_count',
  'air_style_value_result_stride',
  'air_style_value_text_ptr',
  'air_style_value_text_len',
  'air_style_value_error_code',
]);

export const VALUE_CORE_STAGING_EXPORTS = Object.freeze([
  'air_style_input_ensure',
  'air_style_input_ptr',
]);

export const VALUE_CORE_REQUIRED_EXPORTS = Object.freeze([
  ...VALUE_CORE_STAGING_EXPORTS,
  ...VALUE_CORE_FUNCTION_EXPORTS,
]);

export const VALUE_CORE_STRIDE = Object.freeze({
  length: 16,
  color: 16,
  filter: 44,
  transform: 48,
});

export const VALUE_CORE_NO_TEXT = 0xffffffff;
export const VALUE_CORE_MAX_FILTER_STEPS = 1024;

export const VALUE_CORE_LENGTH_UNIT = Object.freeze({
  PX: 0,
  EM: 1,
  REM: 2,
  CH: 3,
  PERCENT: 4,
  VW: 5,
  VH: 6,
  AUTO: 7,
  NONE: 8,
  CALC: 9,
});

export const VALUE_CORE_LENGTH_UNITS = Object.freeze([
  'px', 'em', 'rem', 'ch', '%', 'vw', 'vh', 'auto', 'none', 'calc',
]);

// M542 values-parse-ext record strides / codes (module-private; the named
// export surface stays unchanged).
const VALUE_CORE_EXT_STRIDE = Object.freeze({
  shadowList: 40,
  fontStyle: 16,
  gradient: 1184,
  position: 48,
  backgroundSize: 48,
  clipPath: 448,
  animation: 64,
  transition: 48,
  f64: 16,
  decomp: 24,
  bool: 16,
  str: 16,
  sample: 32,
  content: 32,
  tagged: 24,
  bgImage: 1200,
  gridTrack: 32,
  flexBasis: 16,
});
const VALUE_CORE_EXT_MAX_LAYERS = 256;
const VALUE_CORE_EXT_MAX_GRADIENT_STOPS = 32;
const VALUE_CORE_EXT_MAX_CLIP_POINTS = 4096;
const VALUE_CORE_EXT_GRADIENT_HEADER_WORDS = 8;
const VALUE_CORE_EXT_GRADIENT_STOP_WORDS = 9;
const VALUE_CORE_EXT_CLIP_HEADER_WORDS = 16;
const VALUE_CORE_EXT_CLIP_POINT_BASE = 112;
const VALUE_CORE_EXT_CLIP_VALUE_BASE = 64;
const VALUE_CORE_EXT_FONT_STYLE_KINDS = Object.freeze([null, 'normal', 'italic', 'oblique']);
const VALUE_CORE_EXT_GRADIENT_TYPES = Object.freeze([null, 'linear', 'radial', 'conic']);
const VALUE_CORE_EXT_CLIP_KEYWORDS = Object.freeze([
  null, 'left', 'right', 'top', 'bottom', 'center',
  'closest-side', 'farthest-side', 'closest-corner', 'farthest-corner',
]);
const VALUE_CORE_EXT_TIMING_KEYWORDS = Object.freeze([
  null, 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
]);
const VALUE_CORE_EXT_ANIMATION_DIRECTIONS = Object.freeze([
  'normal', 'reverse', 'alternate', 'alternate-reverse',
]);
const VALUE_CORE_EXT_ANIMATION_FILL_MODES = Object.freeze(['none', 'forwards', 'backwards', 'both']);
const VALUE_CORE_EXT_ANIMATION_PLAY_STATES = Object.freeze(['running', 'paused']);
const VALUE_CORE_EXT_CLIP_REFBOX_KEYWORDS = Object.freeze(['border-box', 'margin-box', 'view-box']);
const VALUE_CORE_EXT_CLIP_REFBOX_CODES = Object.freeze([
  null, 'border-box', 'padding-box', 'content-box', 'fill-box', 'stroke-box',
]);
// Radii accept the four side/corner keywords only (codes 6..9).
const VALUE_CORE_EXT_CLIP_RADIUS_KEYWORDS = Object.freeze([6, 7, 8, 9]);
// Circle/ellipse `at <position>` accepts the edge/center keywords (codes 1..5).
const VALUE_CORE_EXT_CLIP_POSITION_KEYWORDS = Object.freeze([1, 2, 3, 4, 5]);
// Viewport safe-area keys read by the retired legacy JS value parser's
// `resolveEnvLengthPxSafe` contract; the kernel LengthCtx carries zero insets,
// so non-zero values fail closed as INVALID_OPTIONS.
const VALUE_CORE_EXT_SAFE_AREA_KEYS = Object.freeze([
  'safeAreaInsetTop', 'safeAreaInsetRight', 'safeAreaInsetBottom', 'safeAreaInsetLeft',
  'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
]);
const VALUE_CORE_EXT_MEASURED_CH_NUMBER_KEYS = Object.freeze([
  'chAdvancePx', 'chPx', 'chBase', 'zeroAdvancePx', 'glyphAdvancePx', 'characterAdvancePx',
]);
const VALUE_CORE_EXT_MEASURED_CH_FN_KEYS = Object.freeze(['chAdvance', 'glyphAdvance', 'characterAdvance']);
// CSS Writing Modes 4 §3.2 logical shorthand axis mapping. The kernel expands
// the six logical shorthands in the default horizontal-tb/ltr context only, so
// the adapter remaps its physical longhands to the target writing mode.
const VALUE_CORE_LOGICAL_SHORTHANDS = Object.freeze({
  'margin-inline': { axis: 'inline', start: 'margin-left', end: 'margin-right', prefix: 'margin' },
  'margin-block': { axis: 'block', start: 'margin-top', end: 'margin-bottom', prefix: 'margin' },
  'padding-inline': { axis: 'inline', start: 'padding-left', end: 'padding-right', prefix: 'padding' },
  'padding-block': { axis: 'block', start: 'padding-top', end: 'padding-bottom', prefix: 'padding' },
  'inset-inline': { axis: 'inline', start: 'left', end: 'right', prefix: null },
  'inset-block': { axis: 'block', start: 'top', end: 'bottom', prefix: null },
});
const VALUE_CORE_WRITING_MODE_AXES = Object.freeze({
  'horizontal-tb': { inline: ['left', 'right'], block: ['top', 'bottom'] },
  'vertical-rl': { inline: ['top', 'bottom'], block: ['right', 'left'] },
  'vertical-lr': { inline: ['top', 'bottom'], block: ['left', 'right'] },
  'sideways-rl': { inline: ['top', 'bottom'], block: ['right', 'left'] },
  'sideways-lr': { inline: ['bottom', 'top'], block: ['left', 'right'] },
});

export const VALUE_CORE_FILTER_KIND = Object.freeze({
  BLUR: 1,
  BRIGHTNESS: 2,
  CONTRAST: 3,
  GRAYSCALE: 4,
  INVERT: 5,
  OPACITY: 6,
  SATURATE: 7,
  SEPIA: 8,
  HUE_ROTATE: 9,
  URL: 10,
  DROP_SHADOW: 11,
});

const FILTER_KIND_NAMES = Object.freeze([
  null,
  'blur',
  'brightness',
  'contrast',
  'grayscale',
  'invert',
  'opacity',
  'saturate',
  'sepia',
  'hue-rotate',
  'url',
  'drop-shadow',
]);

const FLATTENED_DETAIL_KEYS = Object.freeze([
  'operation',
  'exportName',
  'status',
  'kernelStatus',
  'expected',
  'actual',
  'missing',
  'ptr',
  'length',
  'memoryBytes',
  'unit',
  'kind',
  'index',
  'reason',
]);

export class ValueCoreAdapterError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'ValueCoreAdapterError';
    this.code = code;
    const detailObject = details && typeof details === 'object' ? { ...details } : {};
    this.status = detailObject.status === undefined
      ? (detailObject.kernelStatus === undefined ? null : detailObject.kernelStatus)
      : detailObject.status;
    this.details = Object.freeze(detailObject);
    for (const key of FLATTENED_DETAIL_KEYS) {
      if (detailObject[key] !== undefined) this[key] = detailObject[key];
    }
    if (detailObject.cause !== undefined) this.cause = detailObject.cause;
  }
}

function kernelStatusDescriptor(status) {
  switch (status) {
    case VALUE_CORE_KERNEL_STATUS.OK:
      return { status: 0, name: 'OK', errorCode: null };
    case VALUE_CORE_KERNEL_STATUS.EMPTY:
      return { status: 1, name: 'EMPTY', errorCode: VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY };
    case VALUE_CORE_KERNEL_STATUS.INVALID:
      return { status: 2, name: 'INVALID', errorCode: VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE };
    case VALUE_CORE_KERNEL_STATUS.BAD_UTF8:
      return { status: 3, name: 'BAD_UTF8', errorCode: VALUE_CORE_ADAPTER_ERROR.BAD_UTF8 };
    case VALUE_CORE_KERNEL_STATUS.LIMIT:
      return { status: 4, name: 'LIMIT', errorCode: VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED };
    case VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS:
      return { status: 11, name: 'OUT_OF_BOUNDS', errorCode: VALUE_CORE_ADAPTER_ERROR.OOB };
    case VALUE_CORE_KERNEL_STATUS.MISALIGNED:
      return { status: 12, name: 'MISALIGNED', errorCode: VALUE_CORE_ADAPTER_ERROR.MISALIGNED };
    default:
      return { status, name: 'UNKNOWN', errorCode: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE };
  }
}

/**
 * Typed description of a kernel status code from the values-parse ABI
 * (`0` OK, `1` empty, `2` invalid value, `3` bad UTF-8, `4` limit,
 * `11` out-of-bounds, `12` misaligned; anything else maps to
 * `KERNEL_FAILURE`).
 */
export function describeValueKernelStatus(status) {
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 0 || status > 0xffffffff) {
    return Object.freeze({
      status: null,
      name: 'UNKNOWN',
      errorCode: VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      ok: false,
    });
  }
  const descriptor = kernelStatusDescriptor(status);
  return Object.freeze({
    status: descriptor.status,
    name: descriptor.name,
    errorCode: descriptor.errorCode,
    ok: descriptor.status === 0,
  });
}

function errorText(error) {
  return error && error.message ? String(error.message) : String(error);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function isArrayBufferLike(buffer, requireNonEmpty = false) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    const length = buffer.byteLength;
    if (typeof length !== 'number' || !Number.isFinite(length)) return false;
    return requireNonEmpty ? length > 0 : length >= 0;
  } catch (_bufferError) {
    return false;
  }
}

function validateMemoryValue(value, source) {
  if (!isObjectLike(value)) {
    throw new ValueCoreAdapterError(
      `value core adapter: memory from ${source} must be a WebAssembly memory-like object`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if ((typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) || isArrayBufferLike(value)) {
    throw new ValueCoreAdapterError(
      `value core adapter: memory from ${source} must expose .buffer, not be a bare buffer or view`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const bufferRes = readProp(value, 'buffer');
  if (!bufferRes.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: memory.buffer getter from ${source} threw: ${errorText(bufferRes.error)}`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  if (!isArrayBufferLike(bufferRes.value, true)) {
    throw new ValueCoreAdapterError(
      `value core adapter: memory buffer from ${source} must be a non-empty ArrayBuffer`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  return value;
}

function currentMemoryBuffer(memory) {
  const bufferRes = readProp(memory, 'buffer');
  if (!bufferRes.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: memory.buffer getter threw: ${errorText(bufferRes.error)}`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'buffer-getter', cause: bufferRes.error },
    );
  }
  if (!isArrayBufferLike(bufferRes.value, true)) {
    throw new ValueCoreAdapterError(
      'value core adapter: memory buffer must be a non-empty ArrayBuffer',
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'invalid-buffer' },
    );
  }
  return bufferRes.value;
}

/** Pure-JS UTF-8 encoder (no host encoder dependency; unpaired surrogates map to U+FFFD). */
function encodeUtf8(text) {
  const length = text.length;
  let ascii = true;
  for (let i = 0; i < length; i += 1) {
    if (text.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) bytes[i] = text.charCodeAt(i);
    return bytes;
  }
  const out = new Uint8Array(length * 3);
  let pos = 0;
  for (let i = 0; i < length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      out[pos] = code;
      pos += 1;
    } else if (code < 0x800) {
      out[pos] = 0xc0 | (code >> 6);
      out[pos + 1] = 0x80 | (code & 0x3f);
      pos += 2;
    } else if (code < 0x10000) {
      out[pos] = 0xe0 | (code >> 12);
      out[pos + 1] = 0x80 | ((code >> 6) & 0x3f);
      out[pos + 2] = 0x80 | (code & 0x3f);
      pos += 3;
    } else {
      out[pos] = 0xf0 | (code >> 18);
      out[pos + 1] = 0x80 | ((code >> 12) & 0x3f);
      out[pos + 2] = 0x80 | ((code >> 6) & 0x3f);
      out[pos + 3] = 0x80 | (code & 0x3f);
      pos += 4;
    }
  }
  return pos === out.length ? out : out.slice(0, pos);
}

/** Pure-JS strict UTF-8 decoder over a copied byte array; invalid bytes fail closed. */
function decodeUtf8(bytes, operation) {
  let out = '';
  let i = 0;
  const n = bytes.length;
  const fail = (reason) => new ValueCoreAdapterError(
    `value core adapter: ${operation} text buffer contains invalid UTF-8 (${reason})`,
    VALUE_CORE_ADAPTER_ERROR.BAD_UTF8,
    { operation, reason },
  );
  while (i < n) {
    const b0 = bytes[i];
    i += 1;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      continue;
    }
    let cp;
    let need;
    let min;
    if ((b0 & 0xe0) === 0xc0) {
      cp = b0 & 0x1f;
      need = 1;
      min = 0x80;
    } else if ((b0 & 0xf0) === 0xe0) {
      cp = b0 & 0x0f;
      need = 2;
      min = 0x800;
    } else if ((b0 & 0xf8) === 0xf0) {
      cp = b0 & 0x07;
      need = 3;
      min = 0x10000;
    } else {
      throw fail('invalid lead byte');
    }
    if (i + need > n) throw fail('truncated sequence');
    for (let k = 0; k < need; k += 1) {
      const b = bytes[i];
      i += 1;
      if ((b & 0xc0) !== 0x80) throw fail('invalid continuation byte');
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw fail('invalid code point');
    }
    if (cp <= 0xffff) {
      out += String.fromCharCode(cp);
    } else {
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    }
  }
  return out;
}

function kernelStatusError(status, operation, extra = {}) {
  const code = status >>> 0;
  const descriptor = kernelStatusDescriptor(code);
  const errorCode = descriptor.errorCode || VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE;
  return new ValueCoreAdapterError(
    `value core adapter: ${operation} failed with kernel status ${code} (${descriptor.name})`,
    errorCode,
    { operation, status: code, kernelStatus: code, ...extra },
  );
}

function structuralError(operation, reason, details = {}) {
  return new ValueCoreAdapterError(
    `value core adapter: ${operation} produced malformed output (${reason})`,
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    { operation, reason, ...details },
  );
}

/** Mirror the retired legacy JS value parser `splitValueTokens` (whitespace split at top level). */
function splitTopLevelValueTokens(text) {
  if (typeof text !== 'string') return [];
  const tokens = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/** Mirror the retired legacy JS value parser `splitTopLevel(text, sep)` (single-char separator). */
function splitTopLevelValue(text, sep) {
  if (typeof text !== 'string') return [];
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const SHADOW_LENGTH_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:px|em|rem|ch|%|vw|vh)$/i;
const SHADOW_ZERO_TOKEN_RE = /^[+-]?(?:0+\.?0*|\.0+)$/;
const SHADOW_MATH_FN_RE = /^(?:calc|clamp|min|max)\(/i;

/**
 * True when a `box-shadow`/`text-shadow` token is a length the oracle would
 * have to resolve through `opts.lengthCtx` (any non-px length or math
 * function; unitless zero is px). Used to mirror the oracle's
 * `if (!opts.lengthCtx) return null` gate for non-px lengths.
 */
function shadowTokenNeedsLengthCtx(token) {
  const low = token.trim().toLowerCase();
  if (low === 'inset' || low === 'currentcolor') return false;
  if (SHADOW_MATH_FN_RE.test(low)) return true;
  if (SHADOW_ZERO_TOKEN_RE.test(low)) return false;
  return SHADOW_LENGTH_TOKEN_RE.test(low) && !low.endsWith('px');
}

/** True when any comma-separated shadow layer carries a non-px length. */
function shadowListNeedsLengthCtx(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return false;
  for (const part of splitTopLevelValue(trimmed, ',')) {
    for (const token of splitTopLevelValueTokens(part.trim())) {
      if (shadowTokenNeedsLengthCtx(token)) return true;
    }
  }
  return false;
}

const CLIP_GEOMETRY_BOX_KEYWORD_SET = Object.freeze([
  'border-box', 'padding-box', 'content-box', 'margin-box', 'fill-box', 'stroke-box', 'view-box',
]);

/**
 * Recover the exact `<geometry-box>` keyword from the clip-path input text
 * (prefix `padding-box inset(0)`, suffix `inset(0) padding-box`, or bare
 * `padding-box`), mirroring the kernel's `split_clip_geometry_box` token
 * rule. Needed because reference-box code `1` conflates border-box /
 * margin-box / view-box; the non-enumerable `refBox` oracle field must carry
 * the original keyword. Returns null when the text has no geometry-box.
 */
/** CSS `<geometry-box>` keyword -> kernel reference-box code (values.rs). */
const CLIP_GEOMETRY_BOX_KEYWORD_CODES = Object.freeze({
  'border-box': 1,
  'margin-box': 1,
  'view-box': 1,
  'padding-box': 2,
  'content-box': 3,
  'fill-box': 4,
  'stroke-box': 5,
});

function clipGeometryBoxKeywordFromText(text) {
  const tokens = splitTopLevelValueTokens(text.trim());
  const isKeyword = (tok) => CLIP_GEOMETRY_BOX_KEYWORD_SET.includes(tok.toLowerCase());
  if (tokens.length === 1) {
    return isKeyword(tokens[0]) ? tokens[0].toLowerCase() : null;
  }
  if (tokens.length === 2) {
    if (isKeyword(tokens[0])) return tokens[0].toLowerCase();
    if (isKeyword(tokens[1])) return tokens[1].toLowerCase();
  }
  return null;
}

// Optional 24-byte magic trailer appended after the staged UTF-8 text for the
// values ABI exports that accept context extras without changing their
// exported parameter lists: [safeTop, safeRight, safeBottom, safeLeft,
// chAdvancePx (NaN = absent)] as LE f32 + magic u32 "CXTL". Mirrors
// `split_value_input_tail` in crates/audit-style-kernel/src/abi.rs.
const VALUE_CORE_INPUT_TAIL_MAGIC = 0x4C545843;
const VALUE_CORE_INPUT_TAIL_BYTES = 24;

function encodeValueInputTail(safeArea, ch) {
  const safe = Array.isArray(safeArea) ? safeArea : [0, 0, 0, 0];
  const hasSafe = safe.some((v) => typeof v === 'number' && Number.isFinite(v) && v !== 0);
  const hasCh = typeof ch === 'number' && Number.isFinite(ch);
  if (!hasSafe && !hasCh) return null;
  const tail = new Uint8Array(VALUE_CORE_INPUT_TAIL_BYTES);
  const view = new DataView(tail.buffer);
  for (let i = 0; i < 4; i += 1) {
    const v = typeof safe[i] === 'number' && Number.isFinite(safe[i]) ? Math.fround(safe[i]) : 0;
    view.setFloat32(i * 4, Number.isFinite(v) ? v : 0, true);
  }
  view.setFloat32(16, hasCh ? Math.fround(ch) : NaN, true);
  view.setUint32(20, VALUE_CORE_INPUT_TAIL_MAGIC, true);
  return tail;
}

// Fixed 24-byte box-dimension trailer for `air_style_value_resolve_clip_path`:
// its frozen `width`/`height` f32 ABI parameters cannot carry f64 box extents,
// so [width f64 LE, height f64 LE, reserved u32, magic u32 "BXF2"] is appended
// after the CLIP blob. Mirrors `split_value_box_tail` in
// crates/audit-style-kernel/src/abi.rs.
const VALUE_CORE_BOX_TAIL_MAGIC = 0x32465842;
const VALUE_CORE_BOX_TAIL_BYTES = 24;

function encodeClipBoxTail(width, height) {
  const tail = new Uint8Array(VALUE_CORE_BOX_TAIL_BYTES);
  const view = new DataView(tail.buffer);
  view.setFloat64(0, width, true);
  view.setFloat64(8, height, true);
  view.setUint32(16, 0, true);
  view.setUint32(20, VALUE_CORE_BOX_TAIL_MAGIC, true);
  return tail;
}

function probeMeasuredCh(root, operation) {
  const seen = new Set();
  const readOrThrow = (target, key, label) => {
    const got = readProp(target, key);
    if (!got.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label}.${key} getter threw: ${errorText(got.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'measured-ch-unsupported', cause: got.error },
      );
    }
    return got.value;
  };
  let present = false;
  let found = null;
  const visit = (ctx, depth, label) => {
    if (ctx === null || typeof ctx !== 'object' || depth > 3 || seen.has(ctx)) return;
    seen.add(ctx);
    for (const key of VALUE_CORE_EXT_MEASURED_CH_NUMBER_KEYS) {
      const value = readOrThrow(ctx, key, label);
      if (value === undefined || value === null) continue;
      present = true;
      if (typeof value === 'number' && Number.isFinite(value) && value > 0
        && Number.isFinite(Math.fround(value)) && found === null) {
        found = value;
      }
    }
    for (const key of VALUE_CORE_EXT_MEASURED_CH_FN_KEYS) {
      const fn = readOrThrow(ctx, key, label);
      if (fn === undefined || fn === null) continue;
      present = true;
      if (typeof fn !== 'function') continue;
      let n;
      try {
        n = Reflect.apply(fn, ctx, []);
      } catch (callbackError) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} ${label}.${key} callback threw: ${errorText(callbackError)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'measured-ch-unsupported', cause: callbackError },
        );
      }
      if (typeof n === 'number' && Number.isFinite(n) && n > 0
        && Number.isFinite(Math.fround(n)) && found === null) {
        found = n;
      }
    }
    for (const key of ['font', 'metrics']) {
      const nested = readOrThrow(ctx, key, label);
      if (nested === undefined || nested === null) continue;
      present = true;
      if (typeof nested === 'object') visit(nested, depth + 1, `${label}.${key}`);
    }
  };
  visit(root, 0, 'options');
  return { present, value: found };
}

function normalizeOptions(options, operation) {
  if (options === undefined || options === null) return EMPTY_OPTIONS;
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} options must be an object when provided`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'options-type' },
    );
  }
  return options;
}

function readStrictOption(options, operation) {
  const res = readProp(options, 'strict');
  if (!res.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} options.strict getter threw: ${errorText(res.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'strict-getter', cause: res.error },
    );
  }
  if (res.value === undefined) return false;
  if (typeof res.value !== 'boolean') {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} options.strict must be a boolean`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'strict-type' },
    );
  }
  return res.value;
}

function readFiniteNumberOption(target, key, operation, label, fallback) {
  const res = readProp(target, key);
  if (!res.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} getter threw: ${errorText(res.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `${label}-${key}-getter`, cause: res.error },
    );
  }
  if (res.value === undefined || res.value === null) return fallback;
  if (typeof res.value !== 'number' || !Number.isFinite(res.value)) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} must be a finite number`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `${label}-${key}-type` },
    );
  }
  if (!Number.isFinite(Math.fround(res.value))) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} is not representable as a finite f32`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `${label}-${key}-f32` },
    );
  }
  return res.value;
}

function readViewportOption(target, operation, label, requireUsable) {
  const res = readProp(target, 'viewport');
  if (!res.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport getter threw: ${errorText(res.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-getter', cause: res.error },
    );
  }
  const raw = res.value;
  if (raw === undefined || raw === null) {
    return requireUsable ? { usable: false, width: NaN, height: NaN } : { usable: true, width: 0, height: 0 };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport must be an object with width/height`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-type' },
    );
  }
  const widthRes = readProp(raw, 'width');
  if (!widthRes.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport.width getter threw: ${errorText(widthRes.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-width-getter', cause: widthRes.error },
    );
  }
  const heightRes = readProp(raw, 'height');
  if (!heightRes.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport.height getter threw: ${errorText(heightRes.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-height-getter', cause: heightRes.error },
    );
  }
  const width = widthRes.value;
  const height = heightRes.value;
  if (width !== undefined && width !== null && (typeof width !== 'number' || !Number.isFinite(width))) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport.width must be a finite number`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-width-type' },
    );
  }
  if (height !== undefined && height !== null && (typeof height !== 'number' || !Number.isFinite(height))) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.viewport.height must be a finite number`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'viewport-height-type' },
    );
  }
  const w = typeof width === 'number' ? width : 0;
  const h = typeof height === 'number' ? height : 0;
  if (requireUsable) {
    if (w >= 0 && h >= 0) return { usable: true, width: w, height: h };
    return { usable: false, width: NaN, height: NaN };
  }
  return { usable: true, width: w, height: h };
}

function readColorChannel(target, key, operation, label, fallback) {
  const res = readProp(target, key);
  if (!res.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} getter threw: ${errorText(res.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `color-${key}-getter`, cause: res.error },
    );
  }
  if (res.value === undefined && fallback !== undefined) return fallback;
  if (typeof res.value !== 'number' || !Number.isFinite(res.value)) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} must be a finite number`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `color-${key}-type` },
    );
  }
  if (!Number.isFinite(Math.fround(res.value))) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label}.${key} is not representable as a finite f32`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: `color-${key}-f32` },
    );
  }
  return res.value;
}

function readColorObjectOption(raw, operation, label) {
  if (!isObjectLike(raw) || (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(raw))) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label} must be a color object { r, g, b, a }`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'color-type' },
    );
  }
  return {
    r: readColorChannel(raw, 'r', operation, label),
    g: readColorChannel(raw, 'g', operation, label),
    b: readColorChannel(raw, 'b', operation, label),
    a: readColorChannel(raw, 'a', operation, label, 1),
  };
}

const ADAPTER_INSTANCES = new WeakSet();

const NO_EXTRA_ARGS = Object.freeze([]);
const F64_SCRATCH = new DataView(new ArrayBuffer(8));
function readF64Bits(lo, hi) {
  F64_SCRATCH.setUint32(0, lo, true);
  F64_SCRATCH.setUint32(4, hi, true);
  return F64_SCRATCH.getFloat64(0, true);
}
const EMPTY_OPTIONS = Object.freeze({});
const SAFE_AREA_ENTRIES = Object.freeze([
  Object.freeze(['safeAreaInsetTop', 0]), Object.freeze(['safe-area-inset-top', 0]),
  Object.freeze(['safeAreaInsetRight', 1]), Object.freeze(['safe-area-inset-right', 1]),
  Object.freeze(['safeAreaInsetBottom', 2]), Object.freeze(['safe-area-inset-bottom', 2]),
  Object.freeze(['safeAreaInsetLeft', 3]), Object.freeze(['safe-area-inset-left', 3]),
]);
const SAFE_AREA_SIDES = Object.freeze([
  Object.freeze(['top', 0]), Object.freeze(['right', 1]),
  Object.freeze(['bottom', 2]), Object.freeze(['left', 3]),
]);
const SAFE_AREA_NESTED_KEYS = Object.freeze(['safeAreaInsets', 'safeArea']);
const ANIM_DIRECTION_CODES = Object.freeze({ normal: 1, reverse: 2, alternate: 3, 'alternate-reverse': 4 });
const ANIM_FILL_CODES = Object.freeze({ none: 1, forwards: 2, backwards: 3, both: 4 });
const CLIP_POSITION_KEYWORD_CODES = Object.freeze({
  left: 1, right: 2, top: 3, bottom: 4, center: 5,
  'closest-side': 6, 'farthest-side': 7, 'closest-corner': 8, 'farthest-corner': 9,
});
const SAMPLE_PHASES = Object.freeze([null, 'before', 'active', 'after']);
const CONTENT_KINDS = Object.freeze([null, 'string', 'none', 'normal', 'unsupported']);

function makeValueCoreAdapter(exportsObj, memory, fns) {
  const fnEnsure = fns.air_style_input_ensure;
  const fnInputPtr = fns.air_style_input_ptr;
  const fnErrorCode = fns.air_style_value_error_code;
  const fnResultCount = fns.air_style_value_result_count;
  const fnResultStride = fns.air_style_value_result_stride;
  const fnResultPtr = fns.air_style_value_result_ptr;
  const fnTextPtr = fns.air_style_value_text_ptr;
  const fnTextLen = fns.air_style_value_text_len;
  const fnParseLength = fns.air_style_value_parse_length;
  const fnParseColor = fns.air_style_value_parse_color;
  const fnParseFilter = fns.air_style_value_parse_filter;
  const fnParseTransform = fns.air_style_value_parse_transform;
  let cachedDvBuffer = null;
  let cachedDvPtr = -1;
  let cachedDvLength = -1;
  let cachedDv = null;

  function recordView(envelope, byteLength) {
    const buffer = envelope.buffer;
    const ptr = envelope.ptr;
    if (buffer !== cachedDvBuffer || ptr !== cachedDvPtr || byteLength !== cachedDvLength) {
      cachedDv = new DataView(buffer, ptr, byteLength);
      cachedDvBuffer = buffer;
      cachedDvPtr = ptr;
      cachedDvLength = byteLength;
    }
    return cachedDv;
  }

  function checkU32Result(raw, name, operation) {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw structuralError(operation, `${name} returned a non-integer value`, {
        exportName: name,
        actual: raw,
      });
    }
    return raw >>> 0;
  }

  function callBase0(fn, name, operation) {
    let raw;
    try {
      raw = fn.call(exportsObj);
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${name}() threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: name, cause: error },
      );
    }
    return checkU32Result(raw, name, operation);
  }

  function callBaseArgs(fn, name, operation, argCount, a1, b1, c1, d1, e1, f1, g1, h1, i1, j1) {
    let raw;
    try {
      switch (argCount) {
        case 1: raw = fn.call(exportsObj, a1); break;
        case 2: raw = fn.call(exportsObj, a1, b1); break;
        case 6: raw = fn.call(exportsObj, a1, b1, c1, d1, e1, f1); break;
        case 7: raw = fn.call(exportsObj, a1, b1, c1, d1, e1, f1, g1); break;
        case 10: raw = fn.call(exportsObj, a1, b1, c1, d1, e1, f1, g1, h1, i1, j1); break;
        default: raw = fn.call(exportsObj, a1); break;
      }
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${name}() threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: name, cause: error },
      );
    }
    return checkU32Result(raw, name, operation);
  }

  function callExtDirect(fn, name, a0, a1, extraArgs, operation) {
    let raw;
    try {
      switch (extraArgs.length) {
        case 0: raw = fn.call(exportsObj, a0, a1); break;
        case 1: raw = fn.call(exportsObj, a0, a1, extraArgs[0]); break;
        case 3: raw = fn.call(exportsObj, a0, a1, extraArgs[0], extraArgs[1], extraArgs[2]); break;
        case 4: raw = fn.call(exportsObj, a0, a1, extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3]); break;
        case 5: raw = fn.call(exportsObj, a0, a1, extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3], extraArgs[4]); break;
        case 6: raw = fn.call(exportsObj, a0, a1, extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3], extraArgs[4], extraArgs[5]); break;
        case 9: raw = fn.call(exportsObj, a0, a1,
          extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3], extraArgs[4],
          extraArgs[5], extraArgs[6], extraArgs[7], extraArgs[8]); break;
        case 10: raw = fn.call(exportsObj, a0, a1,
          extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3], extraArgs[4],
          extraArgs[5], extraArgs[6], extraArgs[7], extraArgs[8], extraArgs[9]); break;
        case 12: raw = fn.call(exportsObj, a0, a1,
          extraArgs[0], extraArgs[1], extraArgs[2], extraArgs[3], extraArgs[4], extraArgs[5],
          extraArgs[6], extraArgs[7], extraArgs[8], extraArgs[9], extraArgs[10], extraArgs[11]); break;
        default: raw = fn.apply(exportsObj, [a0, a1, ...extraArgs]); break;
      }
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${name}() threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: name, cause: error },
      );
    }
    return checkU32Result(raw, name, operation);
  }

  function bufferNow() {
    return currentMemoryBuffer(memory);
  }

  /**
   * Stage encoded UTF-8 bytes into the shared Style-slot input region.
   * Re-reads `memory.buffer` after `air_style_input_ensure` (memory.grow
   * detaches earlier views).
   */
  function stageInput(encoded, operation) {
    const length = encoded.length;
    if (length === 0) return { ptr: 0, len: 0 };
    const ptr = callBaseArgs(fnEnsure, 'air_style_input_ensure', operation, 1, length);
    if (ptr === 0) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} air_style_input_ensure(${length}) returned pointer 0 (staging failed closed)`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: 'air_style_input_ensure', ptr, length, reason: 'input-ensure-failed' },
      );
    }
    if (ptr % 4 !== 0) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} input staging pointer ${ptr} is not 4-byte aligned`,
        VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
        { operation, ptr, length },
      );
    }
    const inputPtr = callBase0(fnInputPtr, 'air_style_input_ptr', operation);
    if (inputPtr !== ptr) {
      throw structuralError(operation, 'air_style_input_ptr disagrees with air_style_input_ensure', {
        ptr,
        actual: inputPtr,
      });
    }
    const buffer = bufferNow();
    if (!Number.isSafeInteger(ptr + length) || ptr + length > buffer.byteLength) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} input scratch (ptr=${ptr}, len=${length}) exceeds wasm memory (${buffer.byteLength} bytes)`,
        VALUE_CORE_ADAPTER_ERROR.OOB,
        { operation, ptr, length, memoryBytes: buffer.byteLength },
      );
    }
    let view;
    try {
      view = new Uint8Array(buffer, ptr, length);
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} input scratch view could not be created: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.OOB,
        { operation, ptr, length, memoryBytes: buffer.byteLength, cause: error },
      );
    }
    view.set(encoded);
    return { ptr, len: length };
  }

  /** Cross-check the kernel error slot against the returned status. */
  function verifyErrorSlot(status, operation) {
    const errorCode = callBase0(fnErrorCode, 'air_style_value_error_code', operation);
    if (errorCode !== status) {
      throw structuralError(operation, 'air_style_value_error_code disagrees with the parse status', {
        status,
        actual: errorCode,
      });
    }
  }

  /**
   * Read the result envelope (record count / stride / pointer and the copied
   * auxiliary text bytes) from a fresh memory buffer. `countMode` is `'one'`
   * for single-record parsers or `'many'` for the filter chain.
   */
  function readEnvelope(expectedStride, countMode, operation) {
    const count = callBase0(fnResultCount, 'air_style_value_result_count', operation);
    const stride = callBase0(fnResultStride, 'air_style_value_result_stride', operation);
    const ptr = callBase0(fnResultPtr, 'air_style_value_result_ptr', operation);
    if (countMode === 'one' && count !== 1) {
      throw structuralError(operation, `expected exactly 1 record, kernel reported ${count}`, { actual: count });
    }
    if (countMode === 'many' && count > VALUE_CORE_MAX_FILTER_STEPS) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} kernel reported ${count} filter steps (limit ${VALUE_CORE_MAX_FILTER_STEPS})`,
        VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
        { operation, actual: count },
      );
    }
    if (stride !== expectedStride) {
      throw structuralError(operation, `unexpected record stride ${stride} (expected ${expectedStride})`, {
        expected: expectedStride,
        actual: stride,
      });
    }
    const buffer = bufferNow();
    const recordBytes = count * stride;
    if (count > 0) {
      if (ptr === 0) {
        throw structuralError(operation, 'result pointer is null with a non-empty record buffer', {
          ptr,
          length: recordBytes,
        });
      }
      if (ptr % 4 !== 0) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} result pointer ${ptr} is not 4-byte aligned`,
          VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
          { operation, ptr, length: recordBytes },
        );
      }
      if (!Number.isSafeInteger(ptr + recordBytes) || ptr + recordBytes > buffer.byteLength) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} record buffer (ptr=${ptr}, len=${recordBytes}) exceeds wasm memory (${buffer.byteLength} bytes)`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr, length: recordBytes, memoryBytes: buffer.byteLength },
        );
      }
    }
    const textPtr = callBase0(fnTextPtr, 'air_style_value_text_ptr', operation);
    const textLen = callBase0(fnTextLen, 'air_style_value_text_len', operation);
    let textBytes = null;
    if (textLen > 0) {
      if (textPtr === 0) {
        throw structuralError(operation, 'text pointer is null with non-empty auxiliary text', {
          ptr: textPtr,
          length: textLen,
        });
      }
      if (!Number.isSafeInteger(textPtr + textLen) || textPtr + textLen > buffer.byteLength) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} text buffer (ptr=${textPtr}, len=${textLen}) exceeds wasm memory (${buffer.byteLength} bytes)`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr: textPtr, length: textLen, memoryBytes: buffer.byteLength },
        );
      }
      try {
        textBytes = new Uint8Array(buffer, textPtr, textLen).slice();
      } catch (error) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} text buffer view could not be created: ${errorText(error)}`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr: textPtr, length: textLen, memoryBytes: buffer.byteLength, cause: error },
        );
      }
    }
    return { count, stride, ptr, buffer, textBytes, textLen };
  }

  function readTextSlice(envelope, offset, length, operation, label) {
    if (offset === VALUE_CORE_NO_TEXT || length === 0) {
      throw structuralError(operation, `${label} record is missing its text span`, { offset, length });
    }
    if (offset + length > envelope.textLen || envelope.textBytes === null) {
      throw structuralError(operation, `${label} text span (${offset}+${length}) exceeds the text buffer (${envelope.textLen})`, {
        offset,
        length,
      });
    }
    return decodeUtf8(envelope.textBytes.subarray(offset, offset + length), operation);
  }

  function decodeLength(operation) {
    const envelope = readEnvelope(VALUE_CORE_STRIDE.length, 'one', operation);
    const view = recordView(envelope, VALUE_CORE_STRIDE.length);
    const unitCode = view.getUint32(0, true);
    const value = view.getFloat32(4, true);
    const exprOff = view.getUint32(8, true);
    const exprLen = view.getUint32(12, true);
    const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
    if (unit === undefined) {
      throw structuralError(operation, `unknown length unit code ${unitCode}`, { unit: unitCode });
    }
    if (unit === 'calc') {
      if (exprOff === VALUE_CORE_NO_TEXT || exprLen === 0) {
        throw structuralError(operation, 'calc length record is missing its expression span', {
          offset: exprOff,
          length: exprLen,
        });
      }
      const expression = readTextSlice(envelope, exprOff, exprLen, operation, 'calc');
      return { value: 0, unit: 'calc', expression };
    }
    if (exprOff !== VALUE_CORE_NO_TEXT || exprLen !== 0) {
      throw structuralError(operation, 'non-calc length record carries expression text fields', {
        offset: exprOff,
        length: exprLen,
      });
    }
    if (!Number.isFinite(value)) {
      throw structuralError(operation, 'length record carries a non-finite value');
    }
    return { value, unit };
  }

  function decodeColor(operation) {
    const envelope = readEnvelope(VALUE_CORE_STRIDE.color, 'one', operation);
    const view = recordView(envelope, VALUE_CORE_STRIDE.color);
    const r = view.getFloat32(0, true);
    const g = view.getFloat32(4, true);
    const b = view.getFloat32(8, true);
    const a = view.getFloat32(12, true);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      throw structuralError(operation, 'color record carries a non-finite channel');
    }
    return { r, g, b, a };
  }

  function decodeFilterList(operation) {
    const envelope = readEnvelope(VALUE_CORE_STRIDE.filter, 'many', operation);
    if (envelope.count === 0) return [];
    const view = recordView(envelope, envelope.count * VALUE_CORE_STRIDE.filter);
    const steps = [];
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * VALUE_CORE_STRIDE.filter;
      const kind = view.getUint32(base, true);
      const value = view.getFloat32(base + 4, true);
      const offsetX = view.getFloat32(base + 8, true);
      const offsetY = view.getFloat32(base + 12, true);
      const blur = view.getFloat32(base + 16, true);
      const r = view.getFloat32(base + 20, true);
      const g = view.getFloat32(base + 24, true);
      const b = view.getFloat32(base + 28, true);
      const a = view.getFloat32(base + 32, true);
      const urlOff = view.getUint32(base + 36, true);
      const urlLen = view.getUint32(base + 40, true);
      const name = FILTER_KIND_NAMES[kind];
      if (name === undefined) {
        throw structuralError(operation, `unknown filter kind code ${kind}`, { index: i, kind });
      }
      if (name === 'url') {
        if (urlOff === VALUE_CORE_NO_TEXT || urlLen === 0) {
          throw structuralError(operation, 'url filter record is missing its url text span', {
            index: i,
            offset: urlOff,
            length: urlLen,
          });
        }
        const url = readTextSlice(envelope, urlOff, urlLen, operation, 'url');
        steps.push({ type: 'url', url });
        continue;
      }
      if (urlOff !== VALUE_CORE_NO_TEXT || urlLen !== 0) {
        throw structuralError(operation, 'non-url filter record carries url text fields', {
          index: i,
          kind,
          offset: urlOff,
          length: urlLen,
        });
      }
      if (name === 'drop-shadow') {
        if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY) || !Number.isFinite(blur)
          || !Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
          throw structuralError(operation, 'drop-shadow record carries a non-finite field', { index: i });
        }
        steps.push({
          type: 'drop-shadow',
          offsetX,
          offsetY,
          blur,
          color: { r, g, b, a },
        });
        continue;
      }
      if (!Number.isFinite(value)) {
        throw structuralError(operation, `filter record ${name} carries a non-finite value`, { index: i, kind });
      }
      steps.push({ type: name, value });
    }
    return steps;
  }

  function decodeTransform(operation) {
    const envelope = readEnvelope(VALUE_CORE_STRIDE.transform, 'one', operation);
    const view = recordView(envelope, VALUE_CORE_STRIDE.transform);
    const words = new Array(10);
    for (let i = 0; i < 10; i += 1) {
      const n = view.getFloat32(i * 4, true);
      if (!Number.isFinite(n)) {
        throw structuralError(operation, 'transform record carries a non-finite field', { index: i });
      }
      words[i] = n;
    }
    const hasPercent = view.getUint32(40, true);
    const reserved = view.getUint32(44, true);
    if (reserved !== 0) {
      throw structuralError(operation, 'transform record reserved word is non-zero', { actual: reserved });
    }
    if (hasPercent !== 0 && hasPercent !== 1) {
      throw structuralError(operation, 'transform hasPercent flag must be 0 or 1', { actual: hasPercent });
    }
    const matrix = words.slice(0, 6);
    const pctW = [words[6], words[7]];
    const pctH = [words[8], words[9]];
    if (hasPercent === 0) {
      if (pctW[0] !== 0 || pctW[1] !== 0 || pctH[0] !== 0 || pctH[1] !== 0) {
        throw structuralError(operation, 'transform hasPercent is clear but percent coefficients are non-zero');
      }
      Object.defineProperties(matrix, {
        pctW: { value: pctW, enumerable: false },
        pctH: { value: pctH, enumerable: false },
      });
      return matrix;
    }
    return { matrix, pctW, pctH };
  }

  function decodeEvaluateCalc(envelope, operation) {
    const rec = decodeF64Record(envelope, operation, 'evaluate_calc');
    if (rec.flags !== 0 && rec.flags !== 1) {
      throw structuralError(operation, 'evaluate_calc flags contain unknown bits', { flags: rec.flags });
    }
    return { value: rec.value, unit: rec.flags === 1 ? 'px' : 'number' };
  }

  function decodeF64Value(envelope, operation) {
    return decodeF64Record(envelope, operation, 'resolve_length').value;
  }

  function decodeEvaluateTimingValue(envelope, operation) {
    return decodeF64Record(envelope, operation, 'evaluate_timing_function').value;
  }

  function runLength(text, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const status = callBaseArgs(fnParseLength, 'air_style_value_parse_length', operation, 2, span.ptr, span.len);
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeLength(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runColor(text, current, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const hasCurrent = current ? 1 : 0;
    const r = current ? current.r : 0;
    const g = current ? current.g : 0;
    const b = current ? current.b : 0;
    const a = current ? current.a : 0;
    const status = callBaseArgs(fnParseColor, 'air_style_value_parse_color', operation, 7, span.ptr, span.len, hasCurrent, r, g, b, a);
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeColor(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runFilter(text, current, ctx, operation) {
    const encoded = encodeUtf8(text);
    const tail = encodeValueInputTail(ctx.safeArea, ctx.chAdvance);
    const span = stageInput(tail === null ? encoded : concatBytes([encoded, tail]), operation);
    const status = callBaseArgs(
      fnParseFilter, 'air_style_value_parse_filter', operation, 10,
      span.ptr, span.len, current.r, current.g, current.b, current.a,
      ctx.parentFontSize, ctx.rootFontSize, ctx.viewportWidth, ctx.viewportHeight,
    );
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeFilterList(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runTransform(text, ctx, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const status = callBaseArgs(
      fnParseTransform, 'air_style_value_parse_transform', operation, 6,
      span.ptr, span.len, ctx.parentFontSize, ctx.rootFontSize, ctx.viewportWidth, ctx.viewportHeight,
    );
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeTransform(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function assertText(text, operation) {
    if (typeof text !== 'string') {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} text must be a string (received ${typeof text})`,
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation, reason: 'text-type' },
      );
    }
  }

  function settleOutcome(outcome, strict, operation) {
    if (outcome.value === null && strict) {
      throw kernelStatusError(outcome.status, operation, { strict: true });
    }
    return outcome.value;
  }

  function parseLength(text, options) {
    const opts = normalizeOptions(options, 'parseLength');
    const strict = readStrictOption(opts, 'parseLength');
    assertText(text, 'parseLength');
    return settleOutcome(runLength(text, 'parseLength'), strict, 'parseLength');
  }

  function parseColor(text, options) {
    const opts = normalizeOptions(options, 'parseColor');
    const strict = readStrictOption(opts, 'parseColor');
    assertText(text, 'parseColor');
    const currentRes = readProp(opts, 'currentColor');
    if (!currentRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: parseColor options.currentColor getter threw: ${errorText(currentRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseColor', reason: 'currentColor-getter', cause: currentRes.error },
      );
    }
    let current = null;
    const rawCurrent = currentRes.value;
    if (rawCurrent !== undefined && rawCurrent !== null) {
      if (typeof rawCurrent === 'string') {
        // Resolve a CSS string current colour through the kernel (no JS parser).
        // An unparseable string stays absent, mirroring the oracle: it only
        // matters when the parsed text itself references currentcolor.
        const resolved = runColor(rawCurrent, null, 'parseColor.currentColor');
        if (resolved.status === 0) current = resolved.value;
      } else {
        current = readColorObjectOption(rawCurrent, 'parseColor', 'currentColor');
      }
    }
    const outcome = runColor(text, current, 'parseColor');
    return settleOutcome(outcome, strict, 'parseColor');
  }

  function readFilterCurrentColor(opts) {
    const currentRes = readProp(opts, 'currentColor');
    if (!currentRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: parseFilterList options.currentColor getter threw: ${errorText(currentRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseFilterList', reason: 'currentColor-getter', cause: currentRes.error },
      );
    }
    const raw = currentRes.value;
    if (raw === undefined || raw === null) return { r: 0, g: 0, b: 0, a: 1 };
    return readColorObjectOption(raw, 'parseFilterList', 'currentColor');
  }

  function readFilterLengthCtx(opts) {
    const res = readProp(opts, 'lengthCtx');
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: parseFilterList options.lengthCtx getter threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseFilterList', reason: 'lengthCtx-getter', cause: res.error },
      );
    }
    const raw = res.value;
    if (raw === undefined || raw === null) {
      return {
        parentFontSize: 16,
        rootFontSize: 16,
        viewportWidth: NaN,
        viewportHeight: NaN,
        safeArea: [0, 0, 0, 0],
        chAdvance: null,
      };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValueCoreAdapterError(
        'value core adapter: parseFilterList options.lengthCtx must be an object',
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseFilterList', reason: 'lengthCtx-type' },
      );
    }
    const parent = readFiniteNumberOption(raw, 'parentFontSize', 'parseFilterList', 'lengthCtx', 16);
    const root = readFiniteNumberOption(raw, 'rootFontSize', 'parseFilterList', 'lengthCtx', 16);
    const viewport = readViewportOption(raw, 'parseFilterList', 'lengthCtx', true);
    const safeArea = readSafeAreaFrom(raw, 'parseFilterList', 'lengthCtx');
    const chProbe = probeMeasuredCh(raw, 'parseFilterList');
    if (chProbe.present && chProbe.value === null) {
      throw new ValueCoreAdapterError(
        'value core adapter: parseFilterList options.lengthCtx carries an unusable measured-ch value',
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'parseFilterList', reason: 'measured-ch-unsupported' },
      );
    }
    return {
      parentFontSize: parent >= 0 ? parent : 16,
      rootFontSize: root >= 0 ? root : 16,
      viewportWidth: viewport.usable ? viewport.width : NaN,
      viewportHeight: viewport.usable ? viewport.height : NaN,
      safeArea,
      chAdvance: chProbe.value,
    };
  }

  function readSafeInset(safe, obj, key, index, operation, label, suffix) {
    const got = readProp(obj, key);
    if (!got.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label}${suffix}.${key} getter threw: ${errorText(got.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'safearea-getter', cause: got.error },
      );
    }
    if (got.value === undefined || got.value === null) return;
    if (typeof got.value !== 'number' || !Number.isFinite(got.value)
      || !Number.isFinite(Math.fround(got.value))) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label}${suffix}.${key} must be a finite number`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'safearea-type' },
      );
    }
    safe[index] = got.value;
  }

  function readSafeAreaFrom(target, operation, label) {
    const safe = [0, 0, 0, 0];
    for (let i = 0; i < SAFE_AREA_ENTRIES.length; i += 1) {
      const entry = SAFE_AREA_ENTRIES[i];
      readSafeInset(safe, target, entry[0], entry[1], operation, label, '');
    }
    const vpRaw = readProp(target, 'viewport');
    if (!vpRaw.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label}.viewport getter threw: ${errorText(vpRaw.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'safearea-getter', cause: vpRaw.error },
      );
    }
    if (vpRaw.value !== null && typeof vpRaw.value === 'object' && !Array.isArray(vpRaw.value)) {
      for (let i = 0; i < SAFE_AREA_ENTRIES.length; i += 1) {
        const entry = SAFE_AREA_ENTRIES[i];
        readSafeInset(safe, vpRaw.value, entry[0], entry[1], operation, label, '.viewport');
      }
      for (let n = 0; n < SAFE_AREA_NESTED_KEYS.length; n += 1) {
        const nested = SAFE_AREA_NESTED_KEYS[n];
        const got = readProp(vpRaw.value, nested);
        if (!got.ok) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} ${label}.viewport.${nested} getter threw: ${errorText(got.error)}`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'safearea-getter', cause: got.error },
          );
        }
        if (got.value === undefined || got.value === null) continue;
        if (typeof got.value !== 'object' || Array.isArray(got.value)) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} ${label}.viewport.${nested} must be an object`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'safearea-type' },
          );
        }
        const suffix = nested === 'safeAreaInsets'
          ? '.viewport.safeAreaInsets'
          : '.viewport.safeArea';
        for (let i = 0; i < SAFE_AREA_SIDES.length; i += 1) {
          const sideEntry = SAFE_AREA_SIDES[i];
          readSafeInset(safe, got.value, sideEntry[0], sideEntry[1], operation, label, suffix);
        }
        for (let i = 0; i < SAFE_AREA_ENTRIES.length; i += 1) {
          const entry = SAFE_AREA_ENTRIES[i];
          readSafeInset(safe, got.value, entry[0], entry[1], operation, label, suffix);
        }
      }
    }
    return safe;
  }

  function parseFilterList(text, options) {
    const opts = normalizeOptions(options, 'parseFilterList');
    const strict = readStrictOption(opts, 'parseFilterList');
    assertText(text, 'parseFilterList');
    const current = readFilterCurrentColor(opts);
    const ctx = readFilterLengthCtx(opts);
    return settleOutcome(runFilter(text, current, ctx, 'parseFilterList'), strict, 'parseFilterList');
  }

  function readTransformCtx(opts) {
    const parent = readFiniteNumberOption(opts, 'parentFontSize', 'parseTransform', 'options', 16);
    const root = readFiniteNumberOption(opts, 'rootFontSize', 'parseTransform', 'options', 16);
    const viewport = readViewportOption(opts, 'parseTransform', 'options', false);
    return {
      parentFontSize: parent >= 0 ? parent : 16,
      rootFontSize: root >= 0 ? root : 16,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    };
  }

  function parseTransform(text, options) {
    const opts = normalizeOptions(options, 'parseTransform');
    const strict = readStrictOption(opts, 'parseTransform');
    assertText(text, 'parseTransform');
    const ctx = readTransformCtx(opts);
    return settleOutcome(runTransform(text, ctx, 'parseTransform'), strict, 'parseTransform');
  }

  // ---- M542 values-parse-ext methods (exports feature-detected per call) ----

  /**
   * Resolve an optional values-parse-ext export on the bound exports table at
   * method-call time. Bindings built from the plain 11-export `values-parse`
   * profile still construct normally; calling an ext-backed method on such a
   * binding throws typed MISSING_EXPORTS (never a JS fallback).
   */
  function extFunction(name, operation) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: reading ext export ${name} threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        { operation, exportName: name, reason: 'export-getter', cause: res.error },
      );
    }
    if (typeof res.value !== 'function') {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} requires the values-parse-ext export ${name} which this binding does not provide`,
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        { operation, exportName: name, missing: Object.freeze([name]) },
      );
    }
    return res.value;
  }

  /**
   * Read the result envelope for the values-parse-ext record layouts (same
   * shared result/text buffers as the base methods; copies all bytes out of
   * wasm memory into fresh JS arrays before returning). `mode` is `'one'`
   * (exactly one record), `'at-least-one'` (1..maxCount records) or `'many'`
   * (0..maxCount records).
   */
  function readExtEnvelope(expectedStride, mode, maxCount, operation) {
    const count = callBase0(fnResultCount, 'air_style_value_result_count', operation);
    const stride = callBase0(fnResultStride, 'air_style_value_result_stride', operation);
    const ptr = callBase0(fnResultPtr, 'air_style_value_result_ptr', operation);
    if (mode === 'one' && count !== 1) {
      throw structuralError(operation, `expected exactly 1 record, kernel reported ${count}`, { actual: count });
    }
    if (mode === 'at-least-one' && (count < 1 || count > maxCount)) {
      throw structuralError(operation, `unexpected record count ${count} (expected 1..${maxCount})`, {
        actual: count,
        expected: maxCount,
      });
    }
    if (mode === 'many' && count > maxCount) {
      throw structuralError(operation, `kernel reported ${count} records (limit ${maxCount})`, {
        actual: count,
        expected: maxCount,
      });
    }
    if (expectedStride === null) {
      if (stride === 0 || stride % 4 !== 0) {
        throw structuralError(operation, `unexpected record stride ${stride} (expected a non-zero multiple of 4)`, {
          actual: stride,
        });
      }
    } else if (stride !== expectedStride) {
      throw structuralError(operation, `unexpected record stride ${stride} (expected ${expectedStride})`, {
        expected: expectedStride,
        actual: stride,
      });
    }
    const buffer = bufferNow();
    const recordBytes = count * stride;
    if (count === 0) {
      if (ptr !== 0) {
        throw structuralError(operation, 'result pointer is non-null with an empty record buffer', { ptr });
      }
    } else {
      if (ptr === 0) {
        throw structuralError(operation, 'result pointer is null with a non-empty record buffer', {
          ptr,
          length: recordBytes,
        });
      }
      if (ptr % 4 !== 0) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} result pointer ${ptr} is not 4-byte aligned`,
          VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
          { operation, ptr, length: recordBytes },
        );
      }
      if (!Number.isSafeInteger(ptr + recordBytes) || ptr + recordBytes > buffer.byteLength) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} record buffer (ptr=${ptr}, len=${recordBytes}) exceeds wasm memory (${buffer.byteLength} bytes)`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr, length: recordBytes, memoryBytes: buffer.byteLength },
        );
      }
    }
    const textPtr = callBase0(fnTextPtr, 'air_style_value_text_ptr', operation);
    const textLen = callBase0(fnTextLen, 'air_style_value_text_len', operation);
    let textBytes = null;
    if (textLen > 0) {
      if (textPtr === 0) {
        throw structuralError(operation, 'text pointer is null with non-empty auxiliary text', {
          ptr: textPtr,
          length: textLen,
        });
      }
      if (!Number.isSafeInteger(textPtr + textLen) || textPtr + textLen > buffer.byteLength) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} text buffer (ptr=${textPtr}, len=${textLen}) exceeds wasm memory (${buffer.byteLength} bytes)`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr: textPtr, length: textLen, memoryBytes: buffer.byteLength },
        );
      }
      try {
        textBytes = new Uint8Array(buffer, textPtr, textLen).slice();
      } catch (error) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} text buffer view could not be created: ${errorText(error)}`,
          VALUE_CORE_ADAPTER_ERROR.OOB,
          { operation, ptr: textPtr, length: textLen, memoryBytes: buffer.byteLength, cause: error },
        );
      }
    } else if (textPtr !== 0) {
      throw structuralError(operation, 'text pointer is non-null with an empty text buffer', { ptr: textPtr });
    }
    return { count, stride, ptr, buffer, textBytes, textLen };
  }

  /** Read an optional UTF-8 text span (`NO_TEXT` / 0 length -> null). */
  function readOptionalTextSlice(envelope, offset, length, operation, label) {
    if (offset === VALUE_CORE_NO_TEXT) {
      if (length !== 0) {
        throw structuralError(operation, `${label} text span is absent but carries a length`, { offset, length });
      }
      return null;
    }
    return readTextSlice(envelope, offset, length, operation, label);
  }

  /** Decode the full text buffer (must be non-empty for canonical strings). */
  function readWholeText(envelope, operation, label) {
    if (envelope.textBytes === null || envelope.textLen === 0) {
      throw structuralError(operation, `${label} record is missing its canonical text buffer`);
    }
    return decodeUtf8(envelope.textBytes, operation);
  }

  function readObjectColorOption(opts, key, operation) {
    const res = readProp(opts, key);
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.${key} getter threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: `${key}-getter`, cause: res.error },
      );
    }
    const raw = res.value;
    if (raw === undefined || raw === null) return null;
    return readColorObjectOption(raw, operation, key);
  }

  function readShadowLengthCtx(opts, operation) {
    const res = readProp(opts, 'lengthCtx');
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.lengthCtx getter threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'lengthCtx-getter', cause: res.error },
      );
    }
    const raw = res.value;
    // The oracle rejects every non-px shadow length when `opts.lengthCtx` is
    // absent; the adapter mirrors that with a kernel parseLength pre-scan (see
    // `shadowListRejectedWithoutLengthCtx`) instead of silently resolving with
    // defaults.
    if (raw === undefined || raw === null) {
      return {
        provided: false,
        parentFontSize: 16,
        rootFontSize: 16,
        viewportWidth: NaN,
        viewportHeight: NaN,
      };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.lengthCtx must be an object`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'lengthCtx-type' },
      );
    }
    const parent = readFiniteNumberOption(raw, 'parentFontSize', operation, 'lengthCtx', 16);
    const root = readFiniteNumberOption(raw, 'rootFontSize', operation, 'lengthCtx', 16);
    // The kernel shadow LengthCtx has no measured-ch advance and no percentBase
    // field (percent lengths resolve against viewport width, like the resolver
    // shadowCtx). Refuse those context extensions instead of silently ignoring
    // them (the oracle would resolve them differently).
    for (const key of VALUE_CORE_EXT_MEASURED_CH_NUMBER_KEYS) {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported', cause: got.error },
        );
      }
      if (got.value !== undefined && got.value !== null) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported' },
        );
      }
    }
    for (const key of VALUE_CORE_EXT_MEASURED_CH_FN_KEYS) {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported', cause: got.error },
        );
      }
      if (got.value !== undefined && got.value !== null) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported' },
        );
      }
    }
    for (const key of ['font', 'metrics']) {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported', cause: got.error },
        );
      }
      if (got.value !== undefined && got.value !== null) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported' },
        );
      }
    }
    const viewport = readShadowViewport(raw, operation);
    const percentRes = readProp(raw, 'percentBase');
    if (!percentRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.lengthCtx.percentBase getter threw: ${errorText(percentRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'lengthCtx-percentBase-getter', cause: percentRes.error },
      );
    }
    if (percentRes.value !== undefined && percentRes.value !== null) {
      if (typeof percentRes.value !== 'number' || !Number.isFinite(percentRes.value)
        || !Number.isFinite(Math.fround(percentRes.value))) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.percentBase must be a finite number`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-percentBase-type' },
        );
      }
      if (!(viewport.present && percentRes.value === viewport.width)) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.percentBase is not supported by the kernel length context (percent lengths resolve against viewport width)`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-percentBase-unsupported' },
        );
      }
    }
    return {
      provided: true,
      parentFontSize: parent >= 0 ? parent : 16,
      rootFontSize: root >= 0 ? root : 16,
      viewportWidth: viewport.present ? viewport.width : NaN,
      viewportHeight: viewport.present ? viewport.height : NaN,
    };
  }

  /**
   * Read `lengthCtx.viewport` for the shadow oracle contract. Unlike the base
   * filter/transform options, a negative dimension would resolve to a negative
   * percentage base in the oracle while the kernel clamps viewport width/height
   * to 0 — fail closed with INVALID_OPTIONS instead of diverging silently.
   */
  function readShadowViewport(lengthCtx, operation) {
    const res = readProp(lengthCtx, 'viewport');
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.lengthCtx.viewport getter threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'lengthCtx-viewport-getter', cause: res.error },
      );
    }
    const raw = res.value;
    if (raw === undefined || raw === null) return { present: false, width: NaN, height: NaN };
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.lengthCtx.viewport must be an object with width/height`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'lengthCtx-viewport-type' },
      );
    }
    const readDim = (key) => {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: `lengthCtx-viewport-${key}-getter`, cause: got.error },
        );
      }
      if (got.value === undefined || got.value === null) return 0;
      if (typeof got.value !== 'number' || !Number.isFinite(got.value) || got.value < 0) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} must be a finite non-negative number`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: `lengthCtx-viewport-${key}-type` },
        );
      }
      return got.value;
    };
    const width = readDim('width');
    const height = readDim('height');
    // The kernel LengthCtx carries zero safe-area insets; a viewport that
    // supplies non-zero safe-area fields would resolve env() differently.
    for (const key of VALUE_CORE_EXT_SAFE_AREA_KEYS) {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-viewport-safearea-getter', cause: got.error },
        );
      }
      const value = got.value;
      if (value === undefined || value === null) continue;
      const numeric = typeof value === 'number' ? value : NaN;
      if (!(numeric === 0)) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-viewport-safearea-unsupported' },
        );
      }
    }
    for (const key of ['safeAreaInsets', 'safeArea']) {
      const got = readProp(raw, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-viewport-safearea-getter', cause: got.error },
        );
      }
      const value = got.value;
      if (value === undefined || value === null) continue;
      if (typeof value !== 'object') {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.viewport.${key} must be an object`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-viewport-safearea-type' },
        );
      }
      for (const side of ['top', 'right', 'bottom', 'left']) {
        const sideGot = readProp(value, side);
        if (!sideGot.ok) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} options.lengthCtx.viewport.${key}.${side} getter threw: ${errorText(sideGot.error)}`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'lengthCtx-viewport-safearea-getter', cause: sideGot.error },
          );
        }
        if (sideGot.value === undefined || sideGot.value === null) continue;
        if (!(sideGot.value === 0)) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} options.lengthCtx.viewport.${key}.${side} is not supported by the kernel length context`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'lengthCtx-viewport-safearea-unsupported' },
          );
        }
      }
    }
    return { present: true, width, height };
  }

  function runExtParse(exportName, text, extraArgs, countMode, maxCount, expectedStride, decoder, operation) {
    extFunction(exportName, operation);
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const fn = extFunction(exportName, operation);
    const status = callExtDirect(fn, exportName, span.ptr, span.len, extraArgs, operation);
    verifyErrorSlot(status, operation);
    if (status === 0) {
      const envelope = readExtEnvelope(expectedStride, countMode, maxCount, operation);
      return { status, value: decoder(envelope, operation) };
    }
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  // -- shadow list --

  function decodeShadowList(envelope, operation) {
    if (envelope.count === 0) return [];
    const stride = VALUE_CORE_EXT_STRIDE.shadowList;
    const view = recordView(envelope, envelope.count * stride);
    const layers = new Array(envelope.count);
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * stride;
      const offsetX = view.getFloat32(base, true);
      const offsetY = view.getFloat32(base + 4, true);
      const blur = view.getFloat32(base + 8, true);
      const spread = view.getFloat32(base + 12, true);
      const r = view.getFloat32(base + 16, true);
      const g = view.getFloat32(base + 20, true);
      const b = view.getFloat32(base + 24, true);
      const a = view.getFloat32(base + 28, true);
      const flags = view.getUint32(base + 32, true);
      const reserved = view.getUint32(base + 36, true);
      if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY) || !Number.isFinite(blur)
        || !Number.isFinite(spread) || !Number.isFinite(r) || !Number.isFinite(g)
        || !Number.isFinite(b) || !Number.isFinite(a)) {
        throw structuralError(operation, 'shadow record carries a non-finite field', { index: i });
      }
      if ((flags & ~1) !== 0) {
        throw structuralError(operation, 'shadow record flags contain unknown bits', { index: i, flags });
      }
      if (reserved !== 0) {
        throw structuralError(operation, 'shadow record reserved word is non-zero', { index: i, actual: reserved });
      }
      layers[i] = {
        offsetX,
        offsetY,
        blur,
        spread,
        color: { r, g, b, a },
        inset: (flags & 1) === 1,
      };
    }
    return layers;
  }

  function runShadowList(text, current, ctx, operation) {
    const hasCurrent = current ? 1 : 0;
    const extra = [
      hasCurrent,
      current ? current.r : 0,
      current ? current.g : 0,
      current ? current.b : 0,
      current ? current.a : 0,
      ctx.parentFontSize,
      ctx.rootFontSize,
      ctx.viewportWidth,
      ctx.viewportHeight,
    ];
    return runExtParse(
      'air_style_value_parse_shadow_list',
      text,
      extra,
      'many',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.shadowList,
      decodeShadowList,
      operation,
    );
  }

  function parseShadowList(text, options) {
    const opts = normalizeOptions(options, 'parseShadowList');
    const strict = readStrictOption(opts, 'parseShadowList');
    assertText(text, 'parseShadowList');
    const current = readObjectColorOption(opts, 'currentColor', 'parseShadowList');
    const ctx = readShadowLengthCtx(opts, 'parseShadowList');
    extFunction('air_style_value_parse_shadow_list', 'parseShadowList');
    if (!ctx.provided && shadowListNeedsLengthCtx(text)) {
      // Oracle: `if (!opts.lengthCtx) return null` for any non-px shadow
      // length (em/rem/ch/%/vw/vh/calc). Fail closed with the same invalid
      // outcome instead of resolving through default kernel context.
      return settleOutcome({ status: 2, value: null }, strict, 'parseShadowList');
    }
    return settleOutcome(runShadowList(text, current, ctx, 'parseShadowList'), strict, 'parseShadowList');
  }

  // -- font style --

  function decodeFontStyle(envelope, operation) {
    const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.fontStyle);
    const kind = view.getUint32(0, true);
    const hasAngle = view.getUint32(4, true);
    const angle = view.getFloat32(8, true);
    const reserved = view.getUint32(12, true);
    const name = VALUE_CORE_EXT_FONT_STYLE_KINDS[kind];
    if (name === undefined || name === null) {
      throw structuralError(operation, `unknown font-style kind code ${kind}`, { kind });
    }
    if (hasAngle !== 0 && hasAngle !== 1) {
      throw structuralError(operation, 'font-style hasAngle flag must be 0 or 1', { actual: hasAngle });
    }
    if (reserved !== 0) {
      throw structuralError(operation, 'font-style reserved word is non-zero', { actual: reserved });
    }
    if (!Number.isFinite(angle)) {
      throw structuralError(operation, 'font-style angle is non-finite');
    }
    if (kind !== 3) {
      if (hasAngle !== 0) {
        throw structuralError(operation, 'font-style angle flag set on a non-oblique kind', { kind, hasAngle });
      }
      if (angle !== 0) {
        throw structuralError(operation, 'font-style angle present without the oblique angle flag', { actual: angle });
      }
    } else if (hasAngle === 0 && angle !== 0) {
      throw structuralError(operation, 'font-style oblique without angle flag carries an angle', { actual: angle });
    }
    return name;
  }

  function parseFontStyle(text, options) {
    const opts = normalizeOptions(options, 'parseFontStyle');
    const strict = readStrictOption(opts, 'parseFontStyle');
    assertText(text, 'parseFontStyle');
    const outcome = runExtParse(
      'air_style_value_parse_font_style',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.fontStyle,
      decodeFontStyle,
      'parseFontStyle',
    );
    return settleOutcome(outcome, strict, 'parseFontStyle');
  }

  // -- gradient --

  function decodeClipLengthTokenParts(value, unitCode, calcOff, calcLen, envelope, operation, label) {
    const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
    if (unit === undefined || unit === 'auto' || unit === 'none') {
      throw structuralError(operation, `length carries invalid unit code ${unitCode}`, { label, unit: unitCode });
    }
    if (unit === 'calc') {
      if (value !== 0) {
        throw structuralError(operation, 'calc length carries a non-zero value', { label });
      }
      const expression = readTextSlice(envelope, calcOff, calcLen, operation, label);
      return { type: 'length', value: 0, unit: 'calc', expression };
    }
    if (calcOff !== VALUE_CORE_NO_TEXT || calcLen !== 0) {
      throw structuralError(operation, 'non-calc length carries calc text fields', { label });
    }
    if (!Number.isFinite(value)) {
      throw structuralError(operation, 'length carries a non-finite value', { label });
    }
    return { type: 'length', value, unit };
  }

  function decodeGradientStopLength(envelope, view, base, operation, index) {
    const word = (i) => view.getUint32(i * 4, true);
    const value = view.getFloat32((base + 5) * 4, true);
    const unitCode = word(base + 6);
    const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
    if (unit === undefined || unit === 'auto' || unit === 'none') {
      throw structuralError(operation, `gradient stop length carries invalid unit code ${unitCode}`, {
        index,
        unit: unitCode,
      });
    }
    const calcOff = word(base + 7);
    const calcLen = word(base + 8);
    if (unit === 'calc') {
      if (value !== 0) {
        throw structuralError(operation, 'calc gradient stop length carries a non-zero value', { index });
      }
      const expression = readTextSlice(envelope, calcOff, calcLen, operation, 'gradient stop calc');
      return { value: 0, unit: 'calc', expression };
    }
    if (calcOff !== VALUE_CORE_NO_TEXT || calcLen !== 0) {
      throw structuralError(operation, 'non-calc gradient stop length carries calc text fields', { index });
    }
    if (!Number.isFinite(value)) {
      throw structuralError(operation, 'gradient stop length carries a non-finite value', { index });
    }
    return { value, unit };
  }

  function decodeGradient(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.gradient;
    const view = recordView(envelope, stride);
    const word = (i) => view.getUint32(i * 4, true);
    const kind = word(0);
    const type = VALUE_CORE_EXT_GRADIENT_TYPES[kind];
    if (type === undefined || type === null) {
      throw structuralError(operation, `unknown gradient kind code ${kind}`, { kind });
    }
    const repeatingFlag = word(1);
    if (repeatingFlag !== 0 && repeatingFlag !== 1) {
      throw structuralError(operation, 'gradient repeating flag must be 0 or 1', { actual: repeatingFlag });
    }
    const hasAngle = word(2);
    if (hasAngle !== 0 && hasAngle !== 1) {
      throw structuralError(operation, 'gradient hasAngle flag must be 0 or 1', { actual: hasAngle });
    }
    const angle = view.getFloat32(12, true);
    if (!Number.isFinite(angle)) {
      throw structuralError(operation, 'gradient angle is non-finite');
    }
    if (hasAngle === 0 && angle !== 0) {
      throw structuralError(operation, 'gradient carries an angle without the hasAngle flag', { actual: angle });
    }
    if (type === 'radial' && hasAngle !== 0) {
      throw structuralError(operation, 'radial gradient carries an angle', { hasAngle });
    }
    const descriptor = readOptionalTextSlice(envelope, word(4), word(5), operation, 'gradient descriptor');
    if (type === 'linear' && descriptor !== null) {
      throw structuralError(operation, 'linear gradient carries a descriptor text');
    }
    const stopCount = word(6);
    const reserved = word(7);
    if (reserved !== 0) {
      throw structuralError(operation, 'gradient header reserved word is non-zero', { actual: reserved });
    }
    if (stopCount < 2 || stopCount > VALUE_CORE_EXT_MAX_GRADIENT_STOPS) {
      throw structuralError(operation, `gradient stop count ${stopCount} is outside 2..${VALUE_CORE_EXT_MAX_GRADIENT_STOPS}`, {
        actual: stopCount,
      });
    }
    const stops = new Array(stopCount);
    for (let i = 0; i < stopCount; i += 1) {
      const base = VALUE_CORE_EXT_GRADIENT_HEADER_WORDS + i * VALUE_CORE_EXT_GRADIENT_STOP_WORDS;
      const r = view.getFloat32(base * 4, true);
      const g = view.getFloat32((base + 1) * 4, true);
      const b = view.getFloat32((base + 2) * 4, true);
      const a = view.getFloat32((base + 3) * 4, true);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
        throw structuralError(operation, 'gradient stop color carries a non-finite channel', { index: i });
      }
      const color = { r, g, b, a };
      const positionKind = word(base + 4);
      if (positionKind === 0) {
        if (word(base + 5) !== 0 || word(base + 6) !== 0
          || word(base + 7) !== VALUE_CORE_NO_TEXT || word(base + 8) !== 0) {
          throw structuralError(operation, 'gradient omitted-position stop carries position fields', { index: i });
        }
        stops[i] = { color, position: null };
      } else if (positionKind === 1) {
        const fraction = view.getFloat32((base + 5) * 4, true);
        if (!Number.isFinite(fraction)) {
          throw structuralError(operation, 'gradient stop fraction is non-finite', { index: i });
        }
        if (word(base + 6) !== 0 || word(base + 7) !== VALUE_CORE_NO_TEXT || word(base + 8) !== 0) {
          throw structuralError(operation, 'gradient fraction stop carries length fields', { index: i });
        }
        stops[i] = { color, position: fraction };
      } else if (positionKind === 2) {
        const length = decodeGradientStopLength(envelope, view, base, operation, i);
        stops[i] = { color, position: null, length };
      } else {
        throw structuralError(operation, `unknown gradient stop position kind ${positionKind}`, {
          index: i,
          kind: positionKind,
        });
      }
    }
    const angleValue = hasAngle === 1 ? angle : null;
    if (type === 'linear') {
      return repeatingFlag === 1
        ? { type, repeating: true, angle: angleValue, stops }
        : { type, angle: angleValue, stops };
    }
    if (type === 'conic') {
      return repeatingFlag === 1
        ? { type, repeating: true, angle: angleValue, descriptor, stops }
        : { type, angle: angleValue, descriptor, stops };
    }
    return repeatingFlag === 1
      ? { type, repeating: true, descriptor, stops }
      : { type, descriptor, stops };
  }

  function parseGradient(text, options) {
    const opts = normalizeOptions(options, 'parseGradient');
    const strict = readStrictOption(opts, 'parseGradient');
    assertText(text, 'parseGradient');
    const current = readObjectColorOption(opts, 'currentColor', 'parseGradient');
    const extra = [
      current ? 1 : 0,
      current ? current.r : 0,
      current ? current.g : 0,
      current ? current.b : 0,
      current ? current.a : 0,
    ];
    const outcome = runExtParse(
      'air_style_value_parse_gradient',
      text,
      extra,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.gradient,
      decodeGradient,
      'parseGradient',
    );
    return settleOutcome(outcome, strict, 'parseGradient');
  }

  // -- object-position / background-position --

  function decodePositionAxis(view, baseWord, envelope, operation, label) {
    const kind = view.getUint32(baseWord * 4, true);
    const keywordCode = view.getUint32((baseWord + 1) * 4, true);
    const value = view.getFloat32((baseWord + 2) * 4, true);
    const unitCode = view.getUint32((baseWord + 3) * 4, true);
    const textOff = view.getUint32((baseWord + 4) * 4, true);
    const textLen = view.getUint32((baseWord + 5) * 4, true);
    if (textOff === VALUE_CORE_NO_TEXT || textLen === 0) {
      throw structuralError(operation, `${label} axis is missing its text span`, { offset: textOff, length: textLen });
    }
    const text = readTextSlice(envelope, textOff, textLen, operation, label);
    if (kind === 1) {
      const keyword = VALUE_CORE_EXT_CLIP_KEYWORDS[keywordCode];
      if (keyword === undefined || keyword === null) {
        throw structuralError(operation, `${label} axis carries unknown keyword code ${keywordCode}`, {
          kind,
          keywordCode,
        });
      }
      if (value !== 0 || unitCode !== 0) {
        throw structuralError(operation, `${label} keyword axis carries length fields`, { kind, keywordCode });
      }
      if (text !== keyword) {
        throw structuralError(operation, `${label} keyword axis text disagrees with its keyword code`, {
          keywordCode,
          text,
        });
      }
      return { kind: 'keyword', keyword, text };
    }
    if (kind === 2 || kind === 3) {
      if (kind === 2 && keywordCode !== 0) {
        throw structuralError(operation, `${label} length axis carries a keyword code`, { keywordCode });
      }
      if (kind === 3) {
        const keyword = VALUE_CORE_EXT_CLIP_KEYWORDS[keywordCode];
        if (keyword === undefined || keyword === null) {
          throw structuralError(operation, `${label} axis carries unknown keyword code ${keywordCode}`, {
            kind,
            keywordCode,
          });
        }
      }
      const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
      if (unit === undefined || unit === 'auto' || unit === 'none') {
        throw structuralError(operation, `${label} axis carries invalid unit code ${unitCode}`, { unit: unitCode });
      }
      if (unit === 'calc') {
        if (value !== 0) {
          throw structuralError(operation, `${label} calc axis carries a non-zero value`);
        }
      } else if (!Number.isFinite(value)) {
        throw structuralError(operation, `${label} axis length is non-finite`);
      }
      return { kind: kind === 2 ? 'length' : 'keyword-length', keyword: keywordCode === 0 ? null : VALUE_CORE_EXT_CLIP_KEYWORDS[keywordCode], text };
    }
    throw structuralError(operation, `unknown ${label} axis kind code ${kind}`, { kind });
  }

  function decodeObjectPosition(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.position;
    const view = recordView(envelope, stride);
    const x = decodePositionAxis(view, 0, envelope, operation, 'object-position x');
    const y = decodePositionAxis(view, 6, envelope, operation, 'object-position y');
    const canonical = `${x.text} ${y.text}`;
    const full = readWholeText(envelope, operation, 'object-position');
    if (full !== canonical) {
      throw structuralError(operation, 'object-position canonical text disagrees with its axis spans', { full });
    }
    return canonical;
  }

  function decodeBackgroundPosition(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.position;
    const view = recordView(envelope, envelope.count * stride);
    const layers = new Array(envelope.count);
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * 12;
      const x = decodePositionAxis(view, base, envelope, operation, 'background-position x');
      const y = decodePositionAxis(view, base + 6, envelope, operation, 'background-position y');
      layers[i] = `${x.text} ${y.text}`;
    }
    const canonical = layers.join(', ');
    const full = readWholeText(envelope, operation, 'background-position');
    if (full !== canonical) {
      throw structuralError(operation, 'background-position canonical text disagrees with its layer spans', { full });
    }
    return canonical;
  }

  function parseObjectPosition(text, options) {
    const opts = normalizeOptions(options, 'parseObjectPosition');
    const strict = readStrictOption(opts, 'parseObjectPosition');
    assertText(text, 'parseObjectPosition');
    const outcome = runExtParse(
      'air_style_value_parse_object_position',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.position,
      decodeObjectPosition,
      'parseObjectPosition',
    );
    return settleOutcome(outcome, strict, 'parseObjectPosition');
  }

  function parseBackgroundPosition(text, options) {
    const opts = normalizeOptions(options, 'parseBackgroundPosition');
    const strict = readStrictOption(opts, 'parseBackgroundPosition');
    assertText(text, 'parseBackgroundPosition');
    const outcome = runExtParse(
      'air_style_value_parse_background_position',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.position,
      decodeBackgroundPosition,
      'parseBackgroundPosition',
    );
    return settleOutcome(outcome, strict, 'parseBackgroundPosition');
  }

  // -- background-size --

  function validateSizeAxis(kind, value, unitCode, operation, index, axis, allowNone) {
    if (kind === 0) {
      if (!allowNone) {
        throw structuralError(operation, `background-size ${axis} axis is none on an explicit layer`, { index });
      }
      if (value !== 0 || unitCode !== 0) {
        throw structuralError(operation, `background-size omitted ${axis} axis carries fields`, { index });
      }
      return;
    }
    if (kind === 1) {
      if (value !== 0 || unitCode !== VALUE_CORE_LENGTH_UNIT.AUTO) {
        throw structuralError(operation, `background-size auto ${axis} axis carries unexpected fields`, {
          index,
          unit: unitCode,
        });
      }
      return;
    }
    if (kind === 2) {
      const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
      if (unit === undefined || unit === 'auto' || unit === 'none') {
        throw structuralError(operation, `background-size ${axis} axis carries invalid unit code ${unitCode}`, {
          index,
          unit: unitCode,
        });
      }
      if (unit === 'calc') {
        if (value !== 0) {
          throw structuralError(operation, `background-size calc ${axis} axis carries a non-zero value`, { index });
        }
      } else if (!Number.isFinite(value)) {
        throw structuralError(operation, `background-size ${axis} axis length is non-finite`, { index });
      }
      return;
    }
    throw structuralError(operation, `background-size ${axis} axis carries unknown kind code ${kind}`, {
      index,
      kind,
    });
  }

  function decodeBackgroundSize(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.backgroundSize;
    const view = recordView(envelope, envelope.count * stride);
    const word = (i) => view.getUint32(i * 4, true);
    const layers = new Array(envelope.count);
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * 12;
      const layerKind = word(base);
      const widthKind = word(base + 1);
      const widthValue = view.getFloat32((base + 2) * 4, true);
      const widthUnit = word(base + 3);
      const heightKind = word(base + 4);
      const heightValue = view.getFloat32((base + 5) * 4, true);
      const heightUnit = word(base + 6);
      for (let r = 9; r < 12; r += 1) {
        if (word(base + r) !== 0) {
          throw structuralError(operation, 'background-size reserved word is non-zero', { index: i, word: r });
        }
      }
      const layerText = readTextSlice(envelope, word(base + 7), word(base + 8), operation, 'background-size layer');
      if (layerKind === 1 || layerKind === 2) {
        const expected = layerKind === 1 ? 'cover' : 'contain';
        if (layerText !== expected) {
          throw structuralError(operation, `background-size ${expected} layer carries unexpected text`, {
            index: i,
            text: layerText,
          });
        }
        if (widthKind !== 0 || widthValue !== 0 || widthUnit !== 0
          || heightKind !== 0 || heightValue !== 0 || heightUnit !== 0) {
          throw structuralError(operation, 'background-size keyword layer carries axis fields', { index: i });
        }
      } else if (layerKind === 3) {
        if (widthKind !== 1 && widthKind !== 2) {
          throw structuralError(operation, `background-size explicit layer carries width kind ${widthKind}`, { index: i });
        }
        validateSizeAxis(widthKind, widthValue, widthUnit, operation, i, 'width', false);
        validateSizeAxis(heightKind, heightValue, heightUnit, operation, i, 'height', true);
      } else {
        throw structuralError(operation, `unknown background-size layer kind ${layerKind}`, { index: i });
      }
      layers[i] = layerText;
    }
    const canonical = layers.join(', ');
    const full = readWholeText(envelope, operation, 'background-size');
    if (full !== canonical) {
      throw structuralError(operation, 'background-size canonical text disagrees with its layer spans', { full });
    }
    return canonical;
  }

  function parseBackgroundSize(text, options) {
    const opts = normalizeOptions(options, 'parseBackgroundSize');
    const strict = readStrictOption(opts, 'parseBackgroundSize');
    assertText(text, 'parseBackgroundSize');
    const outcome = runExtParse(
      'air_style_value_parse_background_size',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.backgroundSize,
      decodeBackgroundSize,
      'parseBackgroundSize',
    );
    return settleOutcome(outcome, strict, 'parseBackgroundSize');
  }

  // -- clip-path --

  function decodeClipLengthAt(view, wordOffset, envelope, operation, label) {
    const value = view.getFloat32(wordOffset * 4, true);
    const unitCode = view.getUint32((wordOffset + 1) * 4, true);
    const calcOff = view.getUint32((wordOffset + 2) * 4, true);
    const calcLen = view.getUint32((wordOffset + 3) * 4, true);
    return decodeClipLengthTokenParts(value, unitCode, calcOff, calcLen, envelope, operation, label);
  }

  function decodeClipValueAt(view, wordOffset, envelope, operation, label, allowedKeywordCodes) {
    const kind = view.getUint32(wordOffset * 4, true);
    const keywordCode = view.getUint32((wordOffset + 1) * 4, true);
    const value = view.getFloat32((wordOffset + 2) * 4, true);
    const unitCode = view.getUint32((wordOffset + 3) * 4, true);
    const calcOff = view.getUint32((wordOffset + 4) * 4, true);
    const calcLen = view.getUint32((wordOffset + 5) * 4, true);
    const reserved6 = view.getUint32((wordOffset + 6) * 4, true);
    const reserved7 = view.getUint32((wordOffset + 7) * 4, true);
    if (reserved6 !== 0 || reserved7 !== 0) {
      throw structuralError(operation, 'clip-path value reserved word is non-zero', { label });
    }
    if (kind === 1) {
      const keyword = allowedKeywordCodes.includes(keywordCode) ? VALUE_CORE_EXT_CLIP_KEYWORDS[keywordCode] : undefined;
      if (keyword === undefined || keyword === null) {
        throw structuralError(operation, `clip-path value carries disallowed keyword code ${keywordCode}`, {
          label,
          keywordCode,
        });
      }
      if (value !== 0 || unitCode !== 0 || calcOff !== VALUE_CORE_NO_TEXT || calcLen !== 0) {
        throw structuralError(operation, 'clip-path keyword value carries length fields', { label, keywordCode });
      }
      return { type: 'keyword', value: keyword };
    }
    if (kind === 2 || kind === 3) {
      if (kind === 2 && keywordCode !== 0) {
        throw structuralError(operation, 'clip-path length value carries a keyword code', { label, keywordCode });
      }
      if (kind === 3) {
        const keyword = allowedKeywordCodes.includes(keywordCode) ? VALUE_CORE_EXT_CLIP_KEYWORDS[keywordCode] : undefined;
        if (keyword === undefined || keyword === null) {
          throw structuralError(operation, `clip-path offset value carries disallowed keyword code ${keywordCode}`, {
            label,
            keywordCode,
          });
        }
        const offset = decodeClipLengthTokenParts(value, unitCode, calcOff, calcLen, envelope, operation, label);
        return { type: 'offset', keyword, offset };
      }
      return decodeClipLengthTokenParts(value, unitCode, calcOff, calcLen, envelope, operation, label);
    }
    throw structuralError(operation, `unknown clip-path value kind code ${kind}`, { label, kind });
  }

  function decodeClipPath(envelope, operation) {
    const stride = envelope.stride;
    const view = recordView(envelope, stride);
    const word = (i) => view.getUint32(i * 4, true);
    const shapeKind = word(0);
    const refBoxCode = word(1);
    const fillRuleCode = word(2);
    const pointCount = word(3);
    const hasRound = word(4);
    const hasRoundVertical = word(5);
    const expectedStride = shapeKind === 1
      ? (VALUE_CORE_EXT_CLIP_POINT_BASE + pointCount * 8) * 4
      : VALUE_CORE_EXT_STRIDE.clipPath;
    if (stride !== expectedStride) {
      throw structuralError(operation, `clip-path record stride ${stride} disagrees with the dynamic record length ${expectedStride}`, {
        actual: stride,
        expected: expectedStride,
      });
    }
    for (let i = 6; i < VALUE_CORE_EXT_CLIP_HEADER_WORDS; i += 1) {
      if (word(i) !== 0) {
        throw structuralError(operation, 'clip-path header reserved word is non-zero', { word: i });
      }
    }
    let refBox = null;
    if (refBoxCode !== 0) {
      refBox = VALUE_CORE_EXT_CLIP_REFBOX_CODES[refBoxCode];
      if (refBox === undefined || refBox === null) {
        throw structuralError(operation, `unknown clip-path reference-box code ${refBoxCode}`, { refBox: refBoxCode });
      }
    }
    let shape;
    if (shapeKind === 1) {
      if (fillRuleCode !== 0 && fillRuleCode !== 1) {
        throw structuralError(operation, 'clip-path polygon fill rule must be 0 or 1', { actual: fillRuleCode });
      }
      if (hasRound !== 0 || hasRoundVertical !== 0) {
        throw structuralError(operation, 'clip-path polygon carries inset round flags');
      }
      if (pointCount < 3 || pointCount > VALUE_CORE_EXT_MAX_CLIP_POINTS) {
        throw structuralError(operation, `clip-path polygon point count ${pointCount} is outside 3..${VALUE_CORE_EXT_MAX_CLIP_POINTS}`, {
          actual: pointCount,
        });
      }
      const points = new Array(pointCount);
      for (let i = 0; i < pointCount; i += 1) {
        const base = VALUE_CORE_EXT_CLIP_POINT_BASE + i * 8;
        const x = decodeClipLengthAt(view, base, envelope, operation, `polygon point ${i} x`);
        const y = decodeClipLengthAt(view, base + 4, envelope, operation, `polygon point ${i} y`);
        points[i] = { x, y };
      }
      shape = { type: 'polygon', fillRule: fillRuleCode === 1 ? 'evenodd' : 'nonzero', points };
    } else if (shapeKind === 2) {
      if (fillRuleCode !== 0 || pointCount !== 0) {
        throw structuralError(operation, 'clip-path inset carries polygon fields');
      }
      if (hasRound !== 0 && hasRound !== 1) {
        throw structuralError(operation, 'clip-path inset hasRound flag must be 0 or 1', { actual: hasRound });
      }
      if (hasRoundVertical !== 0 && hasRoundVertical !== 1) {
        throw structuralError(operation, 'clip-path inset hasRoundVertical flag must be 0 or 1', {
          actual: hasRoundVertical,
        });
      }
      if (hasRoundVertical === 1 && hasRound === 0) {
        throw structuralError(operation, 'clip-path inset carries a vertical round without a horizontal round');
      }
      const top = decodeClipLengthAt(view, 16, envelope, operation, 'inset top');
      const right = decodeClipLengthAt(view, 20, envelope, operation, 'inset right');
      const bottom = decodeClipLengthAt(view, 24, envelope, operation, 'inset bottom');
      const left = decodeClipLengthAt(view, 28, envelope, operation, 'inset left');
      let round = null;
      if (hasRound === 1) {
        const horizontal = [0, 1, 2, 3].map(
          (k) => decodeClipLengthAt(view, 32 + k * 4, envelope, operation, `inset round horizontal ${k}`),
        );
        const vertical = hasRoundVertical === 1
          ? [0, 1, 2, 3].map(
            (k) => decodeClipLengthAt(view, 48 + k * 4, envelope, operation, `inset round vertical ${k}`),
          )
          : null;
        round = { horizontal, vertical };
      }
      shape = { type: 'inset', top, right, bottom, left, round };
    } else if (shapeKind === 3 || shapeKind === 4) {
      if (fillRuleCode !== 0 || pointCount !== 0 || hasRound !== 0 || hasRoundVertical !== 0) {
        throw structuralError(operation, 'clip-path circle/ellipse carries polygon or inset fields');
      }
      const radiusKeywords = VALUE_CORE_EXT_CLIP_RADIUS_KEYWORDS;
      const positionKeywords = VALUE_CORE_EXT_CLIP_POSITION_KEYWORDS;
      if (shapeKind === 3) {
        const radius = decodeClipValueAt(view, 64, envelope, operation, 'circle radius', radiusKeywords);
        const positionX = decodeClipValueAt(view, 88, envelope, operation, 'circle position x', positionKeywords);
        const positionY = decodeClipValueAt(view, 96, envelope, operation, 'circle position y', positionKeywords);
        shape = { type: 'circle', radius, position: { x: positionX, y: positionY } };
      } else {
        const radiusX = decodeClipValueAt(view, 72, envelope, operation, 'ellipse radiusX', radiusKeywords);
        const radiusY = decodeClipValueAt(view, 80, envelope, operation, 'ellipse radiusY', radiusKeywords);
        const positionX = decodeClipValueAt(view, 88, envelope, operation, 'ellipse position x', positionKeywords);
        const positionY = decodeClipValueAt(view, 96, envelope, operation, 'ellipse position y', positionKeywords);
        shape = { type: 'ellipse', radiusX, radiusY, position: { x: positionX, y: positionY } };
      }
    } else {
      throw structuralError(operation, `unknown clip-path shape kind code ${shapeKind}`, { shapeKind });
    }
    if (refBox !== null) {
      Object.defineProperty(shape, 'refBox', {
        value: refBox,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
    return shape;
  }

  function parseClipPath(text, options) {
    const opts = normalizeOptions(options, 'parseClipPath');
    const strict = readStrictOption(opts, 'parseClipPath');
    assertText(text, 'parseClipPath');
    const outcome = runExtParse(
      'air_style_value_parse_clip_path',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      null,
      decodeClipPath,
      'parseClipPath',
    );
    if (outcome.value !== null) {
      const hint = clipGeometryBoxKeywordFromText(text);
      if (hint !== null) {
        const shape = outcome.value;
        const expectedCode = CLIP_GEOMETRY_BOX_KEYWORD_CODES[hint];
        const current = shape.refBox;
        if (current === undefined) {
          throw structuralError('parseClipPath', 'clip-path text carries a geometry-box keyword the kernel did not encode', {
            keyword: hint,
          });
        }
        if (current !== hint && CLIP_GEOMETRY_BOX_KEYWORD_CODES[current] !== expectedCode) {
          throw structuralError('parseClipPath', 'clip-path refBox disagrees with the input geometry-box keyword', {
            keyword: hint,
          });
        }
        Object.defineProperty(shape, 'refBox', {
          value: hint,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      } else if (outcome.value.refBox !== undefined) {
        throw structuralError('parseClipPath', 'kernel encoded a geometry-box keyword for plain clip-path text', {
          refBox: outcome.value.refBox,
        });
      }
    }
    return settleOutcome(outcome, strict, 'parseClipPath');
  }

  // -- animation / transition shorthands --

  function validateTimingKind(timing, code, operation, label) {
    if (!Number.isInteger(code) || code < 1 || code > 9) {
      throw structuralError(operation, `unknown timing kind code ${code}`, { label, kind: code });
    }
    const low = timing.trim().toLowerCase();
    const keywordByCode = [null, 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end'];
    if (code <= 7) {
      if (low !== keywordByCode[code]) {
        throw structuralError(operation, 'timing kind code disagrees with the timing-function text', {
          label,
          kind: code,
          timing,
        });
      }
      return;
    }
    if (code === 8) {
      if (!low.startsWith('cubic-bezier(')) {
        throw structuralError(operation, 'timing kind code disagrees with the timing-function text', {
          label,
          kind: code,
          timing,
        });
      }
      return;
    }
    if (!low.startsWith('steps(')) {
      throw structuralError(operation, 'timing kind code disagrees with the timing-function text', {
        label,
        kind: code,
        timing,
      });
    }
  }

  function decodeAnimationShorthand(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.animation;
    const view = recordView(envelope, envelope.count * stride);
    const word = (i) => view.getUint32(i * 4, true);
    const records = new Array(envelope.count);
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * 16;
      const nameOff = word(base);
      const nameLen = word(base + 1);
      let name = null;
      if (nameOff === VALUE_CORE_NO_TEXT) {
        if (nameLen !== 0) {
          throw structuralError(operation, 'animation record name span is absent but carries a length', {
            index: i,
            length: nameLen,
          });
        }
      } else {
        name = readTextSlice(envelope, nameOff, nameLen, operation, 'animation name');
      }
      const duration = view.getFloat32((base + 2) * 4, true);
      const delay = view.getFloat32((base + 3) * 4, true);
      if (!Number.isFinite(duration) || !Number.isFinite(delay)) {
        throw structuralError(operation, 'animation record carries a non-finite time', { index: i });
      }
      const timingFunction = readTextSlice(envelope, word(base + 4), word(base + 5), operation, 'animation timing function');
      const iterationKind = word(base + 6);
      let iterationCount;
      if (iterationKind === 0) {
        iterationCount = view.getFloat32((base + 7) * 4, true);
        if (!Number.isFinite(iterationCount) || !(iterationCount > 0)) {
          throw structuralError(operation, 'animation iteration count must be a finite positive number', {
            index: i,
            actual: iterationCount,
          });
        }
      } else if (iterationKind === 1) {
        if (word(base + 7) !== 0) {
          throw structuralError(operation, 'infinite animation iteration record carries a count', { index: i });
        }
        iterationCount = 'infinite';
      } else {
        throw structuralError(operation, `unknown animation iteration kind ${iterationKind}`, { index: i });
      }
      const direction = readTextSlice(envelope, word(base + 8), word(base + 9), operation, 'animation direction');
      const fillMode = readTextSlice(envelope, word(base + 10), word(base + 11), operation, 'animation fill mode');
      const playState = readTextSlice(envelope, word(base + 12), word(base + 13), operation, 'animation play state');
      if (!VALUE_CORE_EXT_ANIMATION_DIRECTIONS.includes(direction)) {
        throw structuralError(operation, `animation direction text is not a valid keyword`, { index: i, direction });
      }
      if (!VALUE_CORE_EXT_ANIMATION_FILL_MODES.includes(fillMode)) {
        throw structuralError(operation, `animation fill-mode text is not a valid keyword`, { index: i, fillMode });
      }
      if (!VALUE_CORE_EXT_ANIMATION_PLAY_STATES.includes(playState)) {
        throw structuralError(operation, `animation play-state text is not a valid keyword`, { index: i, playState });
      }
      const timingKind = word(base + 14);
      validateTimingKind(timingFunction, timingKind, operation, 'animation');
      if (word(base + 15) !== 0) {
        throw structuralError(operation, 'animation record reserved word is non-zero', { index: i });
      }
      records[i] = { name, duration, delay, timingFunction, iterationCount, direction, fillMode, playState };
    }
    return records.length === 1 ? records[0] : records;
  }

  function decodeTransitionShorthand(envelope, operation) {
    const stride = VALUE_CORE_EXT_STRIDE.transition;
    const view = recordView(envelope, envelope.count * stride);
    const word = (i) => view.getUint32(i * 4, true);
    const records = new Array(envelope.count);
    for (let i = 0; i < envelope.count; i += 1) {
      const base = i * 12;
      const property = readTextSlice(envelope, word(base), word(base + 1), operation, 'transition property');
      const duration = view.getFloat32((base + 2) * 4, true);
      const delay = view.getFloat32((base + 3) * 4, true);
      if (!Number.isFinite(duration) || !Number.isFinite(delay)) {
        throw structuralError(operation, 'transition record carries a non-finite time', { index: i });
      }
      const timingFunction = readTextSlice(envelope, word(base + 4), word(base + 5), operation, 'transition timing function');
      const timingKind = word(base + 6);
      validateTimingKind(timingFunction, timingKind, operation, 'transition');
      for (let r = 7; r < 12; r += 1) {
        if (word(base + r) !== 0) {
          throw structuralError(operation, 'transition record reserved word is non-zero', { index: i, word: r });
        }
      }
      records[i] = { property, duration, delay, timingFunction };
    }
    return records.length === 1 ? records[0] : records;
  }

  function parseAnimationShorthand(text, options) {
    const opts = normalizeOptions(options, 'parseAnimationShorthand');
    const strict = readStrictOption(opts, 'parseAnimationShorthand');
    assertText(text, 'parseAnimationShorthand');
    const outcome = runExtParse(
      'air_style_value_parse_animation_shorthand',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.animation,
      decodeAnimationShorthand,
      'parseAnimationShorthand',
    );
    return settleOutcome(outcome, strict, 'parseAnimationShorthand');
  }

  function parseTransitionShorthand(text, options) {
    const opts = normalizeOptions(options, 'parseTransitionShorthand');
    const strict = readStrictOption(opts, 'parseTransitionShorthand');
    assertText(text, 'parseTransitionShorthand');
    const outcome = runExtParse(
      'air_style_value_parse_transition_shorthand',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.transition,
      decodeTransitionShorthand,
      'parseTransitionShorthand',
    );
    return settleOutcome(outcome, strict, 'parseTransitionShorthand');
  }


  // ---- M142 VALABI value-kernel methods (24) ----

  function encodeU32Words(words) {
    const bytes = new Uint8Array(words.length * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
    return bytes;
  }

  function encodeF64Words(values) {
    const bytes = new Uint8Array(values.length * 8);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < values.length; i += 1) view.setFloat64(i * 8, values[i], true);
    return bytes;
  }

  function concatBytes(parts) {
    let total = 0;
    for (const part of parts) total += part.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  /** Read a `R16_F64` record: `[flags, reserved, value f64]`. */
  function decodeF64Record(envelope, operation, label) {
    const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.f64);
    const flags = view.getUint32(0, true);
    const reserved = view.getUint32(4, true);
    const value = view.getFloat64(8, true);
    if (reserved !== 0) {
      throw structuralError(operation, `${label} record reserved word is non-zero`, { actual: reserved });
    }
    if (!Number.isFinite(value)) {
      throw structuralError(operation, `${label} record carries a non-finite value`);
    }
    return { flags, value };
  }

  /** Run a blob-taking export: stage blob bytes, call, read envelope. */
  function runExtBlob(exportName, blobBytes, extraArgs, countMode, maxCount, expectedStride, decoder, operation) {
    extFunction(exportName, operation);
    const span = stageInput(blobBytes, operation);
    const fn = extFunction(exportName, operation);
    const status = callExtDirect(fn, exportName, span.ptr, span.len, extraArgs, operation);
    verifyErrorSlot(status, operation);
    if (status === 0) {
      const envelope = readExtEnvelope(expectedStride, countMode, maxCount, operation);
      return { status, value: decoder(envelope, operation) };
    }
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runExtText(exportName, text, extraArgs, countMode, maxCount, expectedStride, decoder, operation, tail = null) {
    extFunction(exportName, operation);
    const encoded = encodeUtf8(text);
    const span = stageInput(tail === null ? encoded : concatBytes([encoded, tail]), operation);
    const fn = extFunction(exportName, operation);
    const status = callExtDirect(fn, exportName, span.ptr, span.len, extraArgs, operation);
    verifyErrorSlot(status, operation);
    if (status === 0) {
      const envelope = readExtEnvelope(expectedStride, countMode, maxCount, operation);
      return { status, value: decoder(envelope, operation) };
    }
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function readExtCtxLength(opts, operation, requirePercentBase) {
    const parent = readFiniteNumberOption(opts, 'parentFontSize', operation, 'options', 16);
    const root = readFiniteNumberOption(opts, 'rootFontSize', operation, 'options', 16);
    // Absent or unusable viewports reach the kernel as NaN so its
    // usable-viewport gate fails env() closed to null, matching parseFilterList.
    const viewport = readViewportOption(opts, operation, 'options', true);
    let hasPercentBase = 0;
    let percentBase = 0;
    if (requirePercentBase) {
      const res = readProp(opts, 'percentBase');
      if (!res.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.percentBase getter threw: ${errorText(res.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'percentBase-getter', cause: res.error },
        );
      }
      if (res.value !== undefined && res.value !== null) {
        if (typeof res.value !== 'number' || !Number.isFinite(res.value)
          || !Number.isFinite(Math.fround(res.value))) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} options.percentBase must be a finite number`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'percentBase-type' },
          );
        }
        hasPercentBase = 1;
        percentBase = res.value;
      }
    }
    // env() safe-area insets: the kernel LengthCtx carries four f32 insets
    // [top, right, bottom, left]; read them from the viewport (both kebab and
    // camel spellings plus nested safeAreaInsets / safeArea objects).
    const safe = [0, 0, 0, 0];
    const safeIndex = {
      safeAreaInsetTop: 0, 'safe-area-inset-top': 0,
      safeAreaInsetRight: 1, 'safe-area-inset-right': 1,
      safeAreaInsetBottom: 2, 'safe-area-inset-bottom': 2,
      safeAreaInsetLeft: 3, 'safe-area-inset-left': 3,
    };
    const readSafeInset = (target, key, index, label) => {
      const got = readProp(target, key);
      if (!got.ok) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} ${label}.${key} getter threw: ${errorText(got.error)}`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'safearea-getter', cause: got.error },
        );
      }
      if (got.value === undefined || got.value === null) return;
      if (typeof got.value !== 'number' || !Number.isFinite(got.value)
        || !Number.isFinite(Math.fround(got.value))) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} ${label}.${key} must be a finite number`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'safearea-type' },
        );
      }
      safe[index] = got.value;
    };
    for (const [key, index] of Object.entries(safeIndex)) readSafeInset(opts, key, index, 'options');
    const vpRaw = readProp(opts, 'viewport');
    if (!vpRaw.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.viewport getter threw: ${errorText(vpRaw.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'safearea-getter', cause: vpRaw.error },
      );
    }
    if (vpRaw.value !== null && typeof vpRaw.value === 'object' && !Array.isArray(vpRaw.value)) {
      for (const [key, index] of Object.entries(safeIndex)) {
        readSafeInset(vpRaw.value, key, index, 'options.viewport');
      }
      for (const nested of ['safeAreaInsets', 'safeArea']) {
        const got = readProp(vpRaw.value, nested);
        if (!got.ok) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} options.viewport.${nested} getter threw: ${errorText(got.error)}`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'safearea-getter', cause: got.error },
          );
        }
        if (got.value === undefined || got.value === null) continue;
        if (typeof got.value !== 'object' || Array.isArray(got.value)) {
          throw new ValueCoreAdapterError(
            `value core adapter: ${operation} options.viewport.${nested} must be an object`,
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation, reason: 'safearea-type' },
          );
        }
        const sides = [['top', 0], ['right', 1], ['bottom', 2], ['left', 3]];
        for (const [side, index] of sides) readSafeInset(got.value, side, index, `options.viewport.${nested}`);
        for (const [key, index] of Object.entries(safeIndex)) {
          readSafeInset(got.value, key, index, `options.viewport.${nested}`);
        }
      }
    }
    const chProbe = probeMeasuredCh(opts, operation);
    if (chProbe.present && chProbe.value === null) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options carries an unusable measured-ch value`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'measured-ch-unsupported' },
      );
    }
    return {
      parentFontSize: parent >= 0 ? parent : 16,
      rootFontSize: root >= 0 ? root : 16,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      hasPercentBase,
      percentBase,
      safeArea: safe,
      chAdvance: chProbe.value,
    };
  }

  // 1. evaluateCalc(text, options?) -> { value, unit: 'px'|'number' } | null
  function evaluateCalc(text, options) {
    const opts = normalizeOptions(options, 'evaluateCalc');
    const strict = readStrictOption(opts, 'evaluateCalc');
    assertText(text, 'evaluateCalc');
    const ctx = readExtCtxLength(opts, 'evaluateCalc', true);
    const extra = [
      ctx.parentFontSize,
      ctx.rootFontSize,
      ctx.viewportWidth,
      ctx.viewportHeight,
      ctx.hasPercentBase,
      ctx.percentBase,
      ...ctx.safeArea,
    ];
    const outcome = runExtText(
      'air_style_value_evaluate_calc',
      text,
      extra,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.f64,
      decodeEvaluateCalc,
      'evaluateCalc',
      encodeValueInputTail(ctx.safeArea, ctx.chAdvance),
    );
    return settleOutcome(outcome, strict, 'evaluateCalc');
  }

  // 2. resolveLength(length, options?) -> number px | null
  function resolveLength(length, options) {
    const opts = normalizeOptions(options, 'resolveLength');
    const strict = readStrictOption(opts, 'resolveLength');
    if (typeof length !== 'object' || length === null || Array.isArray(length)) {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveLength length must be a { value, unit } object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'resolveLength', reason: 'length-type' },
      );
    }
    const unitRaw = readProp(length, 'unit');
    if (!unitRaw.ok || typeof unitRaw.value !== 'string') {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveLength length.unit must be a string',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'resolveLength', reason: 'length-unit-type' },
      );
    }
    const unitCode = VALUE_CORE_LENGTH_UNITS.indexOf(unitRaw.value.toLowerCase());
    if (unitCode < 0) {
      throw new ValueCoreAdapterError(
        `value core adapter: resolveLength length.unit '${unitRaw.value}' is not a known unit`,
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'resolveLength', reason: 'length-unit-unknown' },
      );
    }
    const valueRaw = readProp(length, 'value');
    if (!valueRaw.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: resolveLength length.value getter threw: ${errorText(valueRaw.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolveLength', reason: 'length-value-getter', cause: valueRaw.error },
      );
    }
    let value = 0;
    if (unitRaw.value.toLowerCase() === 'calc') {
      const expr = readProp(length, 'expression');
      if (!expr.ok || typeof expr.value !== 'string') {
        throw new ValueCoreAdapterError(
          'value core adapter: resolveLength calc length requires a string expression',
          VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
          { operation: 'resolveLength', reason: 'length-expression-type' },
        );
      }
      value = 0;
      assertText(expr.value, 'resolveLength');
      const ctx = readExtCtxLength(opts, 'resolveLength', true);
      const extra = [
        unitCode,
        value,
        ctx.parentFontSize,
        ctx.rootFontSize,
        ctx.viewportWidth,
        ctx.viewportHeight,
        ctx.hasPercentBase,
        ctx.percentBase,
        ...ctx.safeArea,
      ];
      const outcome = runExtText(
        'air_style_value_resolve_length',
        expr.value,
        extra,
        'one',
        1,
        VALUE_CORE_EXT_STRIDE.f64,
        decodeF64Value,
        'resolveLength',
        encodeValueInputTail(ctx.safeArea, ctx.chAdvance),
      );
      return settleOutcome(outcome, strict, 'resolveLength');
    }
    if (valueRaw.value !== undefined && valueRaw.value !== null) {
      if (typeof valueRaw.value !== 'number' || !Number.isFinite(valueRaw.value)) {
        throw new ValueCoreAdapterError(
          'value core adapter: resolveLength length.value must be a finite number',
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation: 'resolveLength', reason: 'length-value-type' },
        );
      }
      if (!Number.isFinite(Math.fround(valueRaw.value))) {
        throw new ValueCoreAdapterError(
          'value core adapter: resolveLength length.value is not representable as a finite f32',
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation: 'resolveLength', reason: 'length-value-f32' },
        );
      }
      value = valueRaw.value;
    }
    const ctx = readExtCtxLength(opts, 'resolveLength', true);
    const extra = [
      unitCode,
      value,
      ctx.parentFontSize,
      ctx.rootFontSize,
      ctx.viewportWidth,
      ctx.viewportHeight,
      ctx.hasPercentBase,
      ctx.percentBase,
      ...ctx.safeArea,
    ];
    const outcome = runExtText(
      'air_style_value_resolve_length',
      '',
      extra,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.f64,
      decodeF64Value,
      'resolveLength',
      encodeValueInputTail(ctx.safeArea, ctx.chAdvance),
    );
    return settleOutcome(outcome, strict, 'resolveLength');
  }

  // 3. resolveVars(text, vars, options?) -> string | null
  function resolveVars(text, vars, options) {
    const opts = normalizeOptions(options, 'resolveVars');
    const strict = readStrictOption(opts, 'resolveVars');
    assertText(text, 'resolveVars');
    if (typeof vars === 'function') {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveVars does not support callback lookups; pass a Map, plain object or [k, v] entries',
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolveVars', reason: 'vars-callback-unsupported' },
      );
    }
    const maxDepthRaw = readProp(opts, 'maxDepth');
    let maxDepth = 10;
    if (!maxDepthRaw.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: resolveVars options.maxDepth getter threw: ${errorText(maxDepthRaw.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolveVars', reason: 'maxDepth-getter', cause: maxDepthRaw.error },
      );
    }
    if (maxDepthRaw.value !== undefined && maxDepthRaw.value !== null) {
      if (typeof maxDepthRaw.value !== 'number' || !Number.isInteger(maxDepthRaw.value) || maxDepthRaw.value < 0) {
        throw new ValueCoreAdapterError(
          'value core adapter: resolveVars options.maxDepth must be a non-negative integer',
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation: 'resolveVars', reason: 'maxDepth-type' },
        );
      }
      maxDepth = maxDepthRaw.value;
    }
    const entries = [];
    if (vars instanceof Map) {
      for (const [k, v] of vars) entries.push([String(k), String(v)]);
    } else if (Array.isArray(vars)) {
      for (const entry of vars) {
        if (!Array.isArray(entry) || entry.length < 2) {
          throw new ValueCoreAdapterError(
            'value core adapter: resolveVars vars entry arrays must be [name, value] pairs',
            VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
            { operation: 'resolveVars', reason: 'vars-entry-type' },
          );
        }
        entries.push([String(entry[0]), String(entry[1])]);
      }
    } else if (vars !== null && typeof vars === 'object') {
      for (const key of Object.keys(vars)) entries.push([key, String(vars[key])]);
    } else {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveVars vars must be a Map, plain object or [k, v] entries',
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation: 'resolveVars', reason: 'vars-type' },
      );
    }
    const textBytes = encodeUtf8(text);
    const parts = [encodeU32Words([textBytes.length, entries.length]), textBytes];
    for (const [name, val] of entries) {
      const nb = encodeUtf8(name);
      const vb = encodeUtf8(val);
      parts.push(encodeU32Words([nb.length, vb.length]), nb, vb);
    }
    const blob = concatBytes(parts);
    const outcome = runExtBlob(
      'air_style_value_resolve_vars',
      blob,
      [maxDepth],
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        const off = view.getUint32(0, true);
        const len = view.getUint32(4, true);
        if (len === 0) {
          if (off !== 0) {
            throw structuralError(operation, 'resolve_vars empty result carries a non-zero offset', { offset: off });
          }
          return '';
        }
        return readTextSlice(envelope, off, len, operation, 'resolve_vars result');
      },
      'resolveVars',
    );
    return settleOutcome(outcome, strict, 'resolveVars');
  }

  // 4. expandShorthand(prop, value, options?) -> { [longhand]: value } | null
  function readWritingModeContext(opts, operation) {
    const wmRes = readProp(opts, 'writingMode');
    if (!wmRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.writingMode getter threw: ${errorText(wmRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'writingMode-getter', cause: wmRes.error },
      );
    }
    const dirRes = readProp(opts, 'direction');
    if (!dirRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} options.direction getter threw: ${errorText(dirRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { operation, reason: 'direction-getter', cause: dirRes.error },
      );
    }
    let writingMode = 'horizontal-tb';
    if (wmRes.value !== undefined && wmRes.value !== null) {
      if (typeof wmRes.value !== 'string') return null;
      writingMode = wmRes.value.trim().toLowerCase();
    }
    const axes = Object.prototype.hasOwnProperty.call(VALUE_CORE_WRITING_MODE_AXES, writingMode)
      ? VALUE_CORE_WRITING_MODE_AXES[writingMode]
      : null;
    if (!axes || !Array.isArray(axes.inline) || !Array.isArray(axes.block)) return null;
    let direction = 'ltr';
    if (dirRes.value !== undefined && dirRes.value !== null) {
      if (typeof dirRes.value !== 'string') return null;
      direction = dirRes.value.trim().toLowerCase();
    }
    if (direction !== 'ltr' && direction !== 'rtl') return null;
    return { axes, direction };
  }

  function remapLogicalShorthand(out, logical, context) {
    const pair = context.axes[logical.axis].slice();
    if (logical.axis === 'inline' && context.direction === 'rtl') pair.reverse();
    const prefix = logical.prefix === null ? '' : `${logical.prefix}-`;
    const result = {};
    result[`${prefix}${pair[0]}`] = out[logical.start];
    result[`${prefix}${pair[1]}`] = out[logical.end];
    return result;
  }

  function expandShorthand(prop, value, options) {
    const opts = normalizeOptions(options, 'expandShorthand');
    const strict = readStrictOption(opts, 'expandShorthand');
    assertText(prop, 'expandShorthand');
    assertText(value, 'expandShorthand');
    const logical = Object.prototype.hasOwnProperty.call(VALUE_CORE_LOGICAL_SHORTHANDS, prop)
      ? VALUE_CORE_LOGICAL_SHORTHANDS[prop]
      : null;
    let context = null;
    if (logical) {
      context = readWritingModeContext(opts, 'expandShorthand');
      if (context === null) {
        return settleOutcome(
          { status: VALUE_CORE_KERNEL_STATUS.INVALID, value: null },
          strict,
          'expandShorthand',
        );
      }
    }
    const pb = encodeUtf8(prop);
    const vb = encodeUtf8(value);
    const blob = concatBytes([encodeU32Words([pb.length, vb.length]), pb, vb]);
    const outcome = runExtBlob(
      'air_style_value_expand_shorthand',
      blob,
      NO_EXTRA_ARGS,
      'many',
      256,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        if (envelope.count === 0) {
          throw structuralError(operation, 'expand_shorthand returned zero records');
        }
        const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.str);
        const out = {};
        for (let i = 0; i < envelope.count; i += 1) {
          const base = i * 16;
          const key = readTextSlice(envelope, view.getUint32(base, true), view.getUint32(base + 4, true), operation, 'expand_shorthand key');
          const val = readTextSlice(envelope, view.getUint32(base + 8, true), view.getUint32(base + 12, true), operation, 'expand_shorthand value');
          out[key] = val;
        }
        return out;
      },
      'expandShorthand',
    );
    const expanded = settleOutcome(outcome, strict, 'expandShorthand');
    if (logical && expanded !== null) return remapLogicalShorthand(expanded, logical, context);
    return expanded;
  }

  // 5. decomposeAffinePercentCalc(text, options?) -> { pct, px } | null
  function decomposeAffinePercentCalc(text, options) {
    const opts = normalizeOptions(options, 'decomposeAffinePercentCalc');
    const strict = readStrictOption(opts, 'decomposeAffinePercentCalc');
    assertText(text, 'decomposeAffinePercentCalc');
    const parent = readFiniteNumberOption(opts, 'parentFontSize', 'decomposeAffinePercentCalc', 'options', 16);
    const root = readFiniteNumberOption(opts, 'rootFontSize', 'decomposeAffinePercentCalc', 'options', 16);
    const viewport = readViewportOption(opts, 'decomposeAffinePercentCalc', 'options', false);
    const extra = [
      parent >= 0 ? parent : 16,
      root >= 0 ? root : 16,
      viewport.width,
      viewport.height,
    ];
    const outcome = runExtText(
      'air_style_value_decompose_affine_percent_calc',
      text,
      extra,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.decomp,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.decomp);
        const flags = view.getUint32(0, true);
        const reserved = view.getUint32(4, true);
        const pct = view.getFloat64(8, true);
        const px = view.getFloat64(16, true);
        if (reserved !== 0) {
          throw structuralError(operation, 'decompose record reserved word is non-zero', { actual: reserved });
        }
        if (flags !== 1) {
          throw structuralError(operation, 'decompose record flags must be 1', { actual: flags });
        }
        if (!Number.isFinite(pct) || !Number.isFinite(px)) {
          throw structuralError(operation, 'decompose record carries a non-finite value');
        }
        return { pct, px };
      },
      'decomposeAffinePercentCalc',
    );
    return settleOutcome(outcome, strict, 'decomposeAffinePercentCalc');
  }

  // 6. parseBackgroundImageLayers(text, options?) -> array | null
  function parseBackgroundImageLayers(text, options) {
    const opts = normalizeOptions(options, 'parseBackgroundImageLayers');
    const strict = readStrictOption(opts, 'parseBackgroundImageLayers');
    assertText(text, 'parseBackgroundImageLayers');
    const current = readObjectColorOption(opts, 'currentColor', 'parseBackgroundImageLayers');
    const extra = [
      current ? 1 : 0,
      current ? current.r : 0,
      current ? current.g : 0,
      current ? current.b : 0,
      current ? current.a : 0,
    ];
    const outcome = runExtText(
      'air_style_value_parse_background_image_layers',
      text,
      extra,
      'many',
      256,
      VALUE_CORE_EXT_STRIDE.bgImage,
      (envelope, operation) => {
        if (envelope.count === 0) return [];
        const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.bgImage);
        const word = (i) => view.getUint32(i * 4, true);
        const layers = new Array(envelope.count);
        for (let i = 0; i < envelope.count; i += 1) {
          const base = i * 300;
          const kind = word(base);
          if (kind === 1) {
            const off = word(base + 1);
            const len = word(base + 2);
            if (off === VALUE_CORE_NO_TEXT || len === 0) {
              throw structuralError(operation, 'background-image url layer is missing its url span', { index: i });
            }
            const url = readTextSlice(envelope, off, len, operation, 'background-image url');
            layers[i] = { type: 'url', url };
            continue;
          }
          if (kind === 2) {
            const gradBase = base + 4;
            const gradWord = (k) => view.getUint32((gradBase + k) * 4, true);
            const gradView = new DataView(envelope.buffer, envelope.ptr + gradBase * 4, VALUE_CORE_EXT_STRIDE.gradient);
            const gkind = gradWord(0);
            const type = VALUE_CORE_EXT_GRADIENT_TYPES[gkind];
            if (type === undefined || type === null) {
              throw structuralError(operation, `unknown gradient kind code ${gkind}`, { index: i });
            }
            const repeating = gradWord(1) === 1;
            const hasAngle = gradWord(2) === 1;
            const angle = hasAngle ? gradView.getFloat32(12, true) : null;
            const descriptor = readOptionalTextSlice(envelope, gradWord(4), gradWord(5), operation, 'background-image gradient descriptor');
            const stopCount = gradWord(6);
            if (stopCount < 2 || stopCount > VALUE_CORE_EXT_MAX_GRADIENT_STOPS) {
              throw structuralError(operation, `gradient stop count ${stopCount} is outside 2..${VALUE_CORE_EXT_MAX_GRADIENT_STOPS}`, { index: i });
            }
            const stops = new Array(stopCount);
            for (let s = 0; s < stopCount; s += 1) {
              const sb = VALUE_CORE_EXT_GRADIENT_HEADER_WORDS + s * VALUE_CORE_EXT_GRADIENT_STOP_WORDS;
              const r = gradView.getFloat32(sb * 4, true);
              const g = gradView.getFloat32((sb + 1) * 4, true);
              const b = gradView.getFloat32((sb + 2) * 4, true);
              const a = gradView.getFloat32((sb + 3) * 4, true);
              const color = { r, g, b, a };
              const pk = gradWord(sb + 4);
              if (pk === 0) {
                stops[s] = { color, position: null };
              } else if (pk === 1) {
                stops[s] = { color, position: gradView.getFloat32((sb + 5) * 4, true) };
              } else if (pk === 2) {
                const length = decodeGradientStopLength(envelope, gradView, sb, operation, s);
                stops[s] = { color, position: null, length };
              } else {
                throw structuralError(operation, `unknown gradient stop position kind ${pk}`, { index: i, stop: s });
              }
            }
            const angleValue = hasAngle ? angle : null;
            let gradient;
            if (type === 'linear') {
              gradient = repeating
                ? { type, repeating: true, angle: angleValue, stops }
                : { type, angle: angleValue, stops };
            } else if (type === 'conic') {
              gradient = repeating
                ? { type, repeating: true, angle: angleValue, descriptor, stops }
                : { type, angle: angleValue, descriptor, stops };
            } else {
              gradient = repeating
                ? { type, repeating: true, descriptor, stops }
                : { type, descriptor, stops };
            }
            layers[i] = { type: 'gradient', gradient };
            continue;
          }
          throw structuralError(operation, `unknown background-image layer kind ${kind}`, { index: i });
        }
        return layers;
      },
      'parseBackgroundImageLayers',
    );
    return settleOutcome(outcome, strict, 'parseBackgroundImageLayers');
  }

  // 7. parseKeyframes(text, options?) -> array | null
  function parseKeyframes(text, options) {
    const opts = normalizeOptions(options, 'parseKeyframes');
    const strict = readStrictOption(opts, 'parseKeyframes');
    assertText(text, 'parseKeyframes');
    const outcome = runExtText(
      'air_style_value_parse_keyframes',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      4096,
      VALUE_CORE_EXT_STRIDE.tagged,
      (envelope, operation) => {
        const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.tagged);
        const word = (i) => view.getUint32(i * 4, true);
        const blocks = [];
        let currentBlock = null;
        let currentFrame = null;
        for (let i = 0; i < envelope.count; i += 1) {
          const base = i * 6;
          const tag = word(base);
          if (tag === 1) {
            const name = readTextSlice(envelope, word(base + 1), word(base + 2), operation, 'keyframes block name');
            currentBlock = { name, frames: [] };
            blocks.push(currentBlock);
            currentFrame = null;
          } else if (tag === 2) {
            if (currentBlock === null) {
              throw structuralError(operation, 'keyframes frame record precedes any block', { index: i });
            }
            const lo = word(base + 1);
            const hi = word(base + 2);
            const offset = readF64Bits(lo, hi);
            currentFrame = { offset, declarations: {} };
            currentBlock.frames.push(currentFrame);
          } else if (tag === 3) {
            if (currentFrame === null) {
              throw structuralError(operation, 'keyframes declaration record precedes any frame', { index: i });
            }
            const key = readTextSlice(envelope, word(base + 1), word(base + 2), operation, 'keyframes declaration key');
            const val = readTextSlice(envelope, word(base + 3), word(base + 4), operation, 'keyframes declaration value');
            currentFrame.declarations[key] = val;
          } else {
            throw structuralError(operation, `unknown keyframes record tag ${tag}`, { index: i });
          }
        }
        return blocks;
      },
      'parseKeyframes',
    );
    return settleOutcome(outcome, strict, 'parseKeyframes');
  }

  // 8. resolveClipPath(shape, box) -> resolved geometry | null
  function resolveClipPath(shape, box) {
    if (shape === null || typeof shape !== 'object') {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveClipPath shape must be a parsed clip-path object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'resolveClipPath', reason: 'shape-type' },
      );
    }
    if (box === null || typeof box !== 'object') {
      throw new ValueCoreAdapterError(
        'value core adapter: resolveClipPath box must be an object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'resolveClipPath', reason: 'box-type' },
      );
    }
    const widthRaw = readProp(box, 'width');
    const heightRaw = readProp(box, 'height');
    const width = typeof widthRaw.value === 'number' ? widthRaw.value : NaN;
    const height = typeof heightRaw.value === 'number' ? heightRaw.value : NaN;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    let viewportWidth = width;
    let viewportHeight = height;
    const vpRaw = readProp(box, 'viewport');
    if (vpRaw.ok && vpRaw.value !== null && typeof vpRaw.value === 'object') {
      const w = readProp(vpRaw.value, 'width');
      const h = readProp(vpRaw.value, 'height');
      if (typeof w.value === 'number' && Number.isFinite(w.value)) viewportWidth = w.value;
      if (typeof h.value === 'number' && Number.isFinite(h.value)) viewportHeight = h.value;
    }
    const pfsRaw = readProp(box, 'parentFontSize');
    const rfsRaw = readProp(box, 'rootFontSize');
    const parentFontSize = pfsRaw.value === undefined ? 16 : Number(pfsRaw.value);
    const rootFontSize = rfsRaw.value === undefined ? 16 : Number(rfsRaw.value);
    if (!Number.isFinite(parentFontSize) || !Number.isFinite(rootFontSize)) return null;
    const blob = encodeClipShapeRecord(shape, 'resolveClipPath');
    if (blob === null) return null;
    const extra = [width, height, viewportWidth, viewportHeight, parentFontSize, rootFontSize];
    const outcome = runExtBlob(
      'air_style_value_resolve_clip_path',
      concatBytes([blob, encodeClipBoxTail(width, height)]),
      extra,
      'at-least-one',
      VALUE_CORE_EXT_MAX_CLIP_POINTS + 1,
      VALUE_CORE_EXT_STRIDE.tagged,
      decodeResolvedClipPath,
      'resolveClipPath',
    );
    return outcome.value;
  }

  function encodeClipLengthRecord(len, operation, label) {
    if (!len || typeof len !== 'object') {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label} must be a length object`,
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation, reason: 'clip-length-type' },
      );
    }
    const unitName = len.unit;
    const unitCode = VALUE_CORE_LENGTH_UNITS.indexOf(typeof unitName === 'string' ? unitName.toLowerCase() : unitName);
    if (unitCode < 0) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label} carries unknown unit '${String(unitName)}'`,
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation, reason: 'clip-length-unit' },
      );
    }
    return { unitCode, value: typeof len.value === 'number' ? len.value : 0, expression: typeof len.expression === 'string' ? len.expression : '' };
  }

  function encodeClipValueRecord(value, operation, label) {
    if (!value || typeof value !== 'object') {
      throw new ValueCoreAdapterError(
        `value core adapter: ${operation} ${label} must be a clip value object`,
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation, reason: 'clip-value-type' },
      );
    }
    const kind = value.type;
    if (kind === 'keyword') {
      const code = CLIP_POSITION_KEYWORD_CODES[value.value];
      if (code === undefined) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} ${label} carries unknown keyword '${String(value.value)}'`,
          VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
          { operation, reason: 'clip-value-keyword' },
        );
      }
      return { kind: 1, keywordCode: code };
    }
    if (kind === 'length') {
      return { kind: 2, keywordCode: 0, len: encodeClipLengthRecord(value, operation, label) };
    }
    if (kind === 'offset') {
      const code = CLIP_POSITION_KEYWORD_CODES[value.keyword];
      if (code === undefined) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} ${label} carries unknown keyword '${String(value.keyword)}'`,
          VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
          { operation, reason: 'clip-value-keyword' },
        );
      }
      return { kind: 3, keywordCode: code, len: encodeClipLengthRecord(value.offset, operation, label) };
    }
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} ${label} carries unknown clip value type '${String(kind)}'`,
      VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
      { operation, reason: 'clip-value-kind' },
    );
  }

  /** Re-encode a parsed clip-path shape into the dynamic CLIP record. */
  function encodeClipShapeRecord(shape, operation) {
    let pointCount = 0;
    if (shape.type === 'polygon') {
      if (!Array.isArray(shape.points) || shape.points.length < 3
        || shape.points.length > VALUE_CORE_EXT_MAX_CLIP_POINTS) return null;
      pointCount = shape.points.length;
    }
    const words = new Uint32Array(VALUE_CORE_EXT_CLIP_POINT_BASE + pointCount * 8);
    const textParts = [];
    let textLen = 0;
    const pushText = (s) => {
      const bytes = encodeUtf8(s);
      const off = textLen;
      textParts.push(bytes);
      textLen += bytes.length;
      return { off, len: bytes.length };
    };
    let nonRepresentable = false;
    const setF32 = (wordIdx, value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        nonRepresentable = true;
        words[wordIdx] = 0;
        return;
      }
      const v = Math.fround(value);
      if (!Number.isFinite(v)) {
        nonRepresentable = true;
        words[wordIdx] = 0;
        return;
      }
      words[wordIdx] = new Uint32Array(new Float32Array([v]).buffer)[0];
    };
    const writeLen = (wordIdx, rec) => {
      setF32(wordIdx, rec.value);
      words[wordIdx + 1] = rec.unitCode;
      if (rec.unitCode === VALUE_CORE_LENGTH_UNIT.CALC) {
        const span = pushText(rec.expression);
        words[wordIdx + 2] = span.off;
        words[wordIdx + 3] = span.len;
      } else {
        words[wordIdx + 2] = VALUE_CORE_NO_TEXT;
        words[wordIdx + 3] = 0;
      }
    };
    const writeValue = (wordIdx, rec) => {
      words[wordIdx] = rec.kind;
      words[wordIdx + 1] = rec.keywordCode || 0;
      if (rec.len) {
        setF32(wordIdx + 2, rec.len.value);
        words[wordIdx + 3] = rec.len.unitCode;
        if (rec.len.unitCode === VALUE_CORE_LENGTH_UNIT.CALC) {
          const span = pushText(rec.len.expression);
          words[wordIdx + 4] = span.off;
          words[wordIdx + 5] = span.len;
        } else {
          words[wordIdx + 4] = VALUE_CORE_NO_TEXT;
          words[wordIdx + 5] = 0;
        }
      } else {
        setF32(wordIdx + 2, 0);
        words[wordIdx + 3] = 0;
        words[wordIdx + 4] = VALUE_CORE_NO_TEXT;
        words[wordIdx + 5] = 0;
      }
    };
    // Initialize all NO_TEXT calc offsets like the kernel encoder does.
    for (let k = 0; k < 12; k += 1) words[16 + k * 4 + 2] = VALUE_CORE_NO_TEXT;
    for (let s = 0; s < 6; s += 1) words[64 + s * 8 + 4] = VALUE_CORE_NO_TEXT;
    for (let p = 0; p < pointCount; p += 1) {
      words[112 + p * 8 + 2] = VALUE_CORE_NO_TEXT;
      words[112 + p * 8 + 6] = VALUE_CORE_NO_TEXT;
    }
    if (shape.type === 'polygon') {
      words[0] = 1;
      words[2] = shape.fillRule === 'evenodd' ? 1 : 0;
      words[3] = shape.points.length;
      for (let i = 0; i < shape.points.length; i += 1) {
        const base = 112 + i * 8;
        writeLen(base, encodeClipLengthRecord(shape.points[i].x, operation, `polygon point ${i} x`));
        writeLen(base + 4, encodeClipLengthRecord(shape.points[i].y, operation, `polygon point ${i} y`));
      }
    } else if (shape.type === 'inset') {
      words[0] = 2;
      writeLen(16, encodeClipLengthRecord(shape.top, operation, 'inset top'));
      writeLen(20, encodeClipLengthRecord(shape.right, operation, 'inset right'));
      writeLen(24, encodeClipLengthRecord(shape.bottom, operation, 'inset bottom'));
      writeLen(28, encodeClipLengthRecord(shape.left, operation, 'inset left'));
      if (shape.round !== null && shape.round !== undefined) {
        if (!Array.isArray(shape.round.horizontal) || shape.round.horizontal.length !== 4) return null;
        words[4] = 1;
        for (let i = 0; i < 4; i += 1) {
          writeLen(32 + i * 4, encodeClipLengthRecord(shape.round.horizontal[i], operation, `inset round horizontal ${i}`));
        }
        if (shape.round.vertical !== null && shape.round.vertical !== undefined) {
          if (!Array.isArray(shape.round.vertical) || shape.round.vertical.length !== 4) return null;
          words[5] = 1;
          for (let i = 0; i < 4; i += 1) {
            writeLen(48 + i * 4, encodeClipLengthRecord(shape.round.vertical[i], operation, `inset round vertical ${i}`));
          }
        }
      }
    } else if (shape.type === 'circle') {
      words[0] = 3;
      writeValue(64, encodeClipValueRecord(shape.radius, operation, 'circle radius'));
      writeValue(88, encodeClipValueRecord(shape.position.x, operation, 'circle position x'));
      writeValue(96, encodeClipValueRecord(shape.position.y, operation, 'circle position y'));
    } else if (shape.type === 'ellipse') {
      words[0] = 4;
      writeValue(72, encodeClipValueRecord(shape.radiusX, operation, 'ellipse radiusX'));
      writeValue(80, encodeClipValueRecord(shape.radiusY, operation, 'ellipse radiusY'));
      writeValue(88, encodeClipValueRecord(shape.position.x, operation, 'ellipse position x'));
      writeValue(96, encodeClipValueRecord(shape.position.y, operation, 'ellipse position y'));
    } else {
      return null;
    }
    if (nonRepresentable) return null;
    const header = new Uint8Array(words.buffer);
    return concatBytes([header, ...textParts]);
  }

  function decodeResolvedClipPath(envelope, operation) {
    const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.tagged);
    const word = (i) => view.getUint32(i * 4, true);
    const readF64At = (baseWord) => readF64Bits(word(baseWord), word(baseWord + 1));
    const header = word(0);
    if (header !== 1) {
      throw structuralError(operation, 'resolved clip-path stream must start with a header record', { actual: header });
    }
    const shapeKind = word(1);
    const itemCount = word(3);
    let cursor = 1;
    const nextScalar = () => {
      const base = cursor * 6;
      if (word(base) !== 2) throw structuralError(operation, 'resolved clip-path scalar record expected', { index: cursor });
      cursor += 1;
      return readF64At(base + 1);
    };
    if (shapeKind === 1) {
      const points = new Array(itemCount);
      for (let i = 0; i < itemCount; i += 1) {
        const base = cursor * 6;
        if (word(base) !== 3) throw structuralError(operation, 'resolved clip-path point record expected', { index: cursor });
        points[i] = { x: readF64At(base + 1), y: readF64At(base + 3) };
        cursor += 1;
      }
      return { type: 'polygon', fillRule: word(2) === 1 ? 'evenodd' : 'nonzero', points };
    }
    if (shapeKind === 2) {
      const top = nextScalar();
      const right = nextScalar();
      const bottom = nextScalar();
      const left = nextScalar();
      let round = null;
      if (itemCount === 12) {
        const horizontal = [nextScalar(), nextScalar(), nextScalar(), nextScalar()];
        const vertical = [nextScalar(), nextScalar(), nextScalar(), nextScalar()];
        round = { horizontal, vertical };
      }
      return { type: 'inset', top, right, bottom, left, round };
    }
    if (shapeKind === 3) {
      const radius = nextScalar();
      const centerX = nextScalar();
      const centerY = nextScalar();
      return { type: 'circle', radius, centerX, centerY };
    }
    if (shapeKind === 4) {
      const radiusX = nextScalar();
      const radiusY = nextScalar();
      const centerX = nextScalar();
      const centerY = nextScalar();
      return { type: 'ellipse', radiusX, radiusY, centerX, centerY };
    }
    throw structuralError(operation, `unknown resolved clip-path shape kind ${shapeKind}`, { shapeKind });
  }

  // 9. serializeAnimationShorthand(record) -> string | null
  function serializeAnimationShorthand(record) {
    const records = Array.isArray(record) ? record : [record];
    if (records.length === 0) return null;
    const textParts = [];
    let textLen = 0;
    const pushText = (s) => {
      const bytes = encodeUtf8(s);
      const off = textLen;
      textParts.push(bytes);
      textLen += bytes.length;
      return { off, len: bytes.length };
    };
    const recWords = new Uint32Array(records.length * 18);
    const recView = new DataView(recWords.buffer);
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (!rec || typeof rec !== 'object') return null;
      const base = i * 72;
      const name = rec.name === undefined ? null : rec.name;
      if (name !== null) {
        const span = pushText(String(name));
        recView.setUint32(base, span.off, true);
        recView.setUint32(base + 4, span.len, true);
      } else {
        recView.setUint32(base, VALUE_CORE_NO_TEXT, true);
        recView.setUint32(base + 4, 0, true);
      }
      const duration = rec.duration === undefined ? 0 : Number(rec.duration);
      const delay = rec.delay === undefined ? 0 : Number(rec.delay);
      recView.setFloat64(base + 8, duration, true);
      recView.setFloat64(base + 16, delay, true);
      const iterationCount = rec.iterationCount === undefined ? 1 : rec.iterationCount;
      if (iterationCount === 'infinite') {
        recView.setUint32(base + 24, 1, true);
        recView.setFloat64(base + 28, 0, true);
      } else {
        recView.setUint32(base + 24, 0, true);
        recView.setFloat64(base + 28, Number(iterationCount), true);
      }
      const timing = rec.timingFunction === undefined ? 'ease' : String(rec.timingFunction);
      const dir = rec.direction === undefined ? 'normal' : String(rec.direction).toLowerCase();
      const fill = rec.fillMode === undefined ? 'none' : String(rec.fillMode).toLowerCase();
      const play = rec.playState === undefined ? 'running' : String(rec.playState).toLowerCase();
      const ts = pushText(timing);
      recView.setUint32(base + 36, ts.off, true);
      recView.setUint32(base + 40, ts.len, true);
      const ds = pushText(dir);
      recView.setUint32(base + 44, ds.off, true);
      recView.setUint32(base + 48, ds.len, true);
      const fs = pushText(fill);
      recView.setUint32(base + 52, fs.off, true);
      recView.setUint32(base + 56, fs.len, true);
      const ps = pushText(play);
      recView.setUint32(base + 60, ps.off, true);
      recView.setUint32(base + 64, ps.len, true);
    }
    const header = encodeU32Words([records.length, textLen]);
    const blob = concatBytes([header, new Uint8Array(recWords.buffer), ...textParts]);
    const outcome = runExtBlob(
      'air_style_value_serialize_animation_shorthand',
      blob,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        return readTextSlice(envelope, view.getUint32(0, true), view.getUint32(4, true), operation, 'serialize_animation_shorthand result');
      },
      'serializeAnimationShorthand',
    );
    return outcome.value;
  }

  // 10. serializeTransitionShorthand(record) -> string | null
  function serializeTransitionShorthand(record) {
    const records = Array.isArray(record) ? record : [record];
    if (records.length === 0) return null;
    const textParts = [];
    let textLen = 0;
    const pushText = (s) => {
      const bytes = encodeUtf8(s);
      const off = textLen;
      textParts.push(bytes);
      textLen += bytes.length;
      return { off, len: bytes.length };
    };
    const recWords = new Uint32Array(records.length * 10);
    const recView = new DataView(recWords.buffer);
    for (let i = 0; i < records.length; i += 1) {
      const rec = records[i];
      if (!rec || typeof rec !== 'object') return null;
      const base = i * 40;
      const property = rec.property === undefined ? 'all' : String(rec.property);
      const ps = pushText(property);
      recView.setUint32(base, ps.off, true);
      recView.setUint32(base + 4, ps.len, true);
      const duration = rec.duration === undefined ? 0 : Number(rec.duration);
      const delay = rec.delay === undefined ? 0 : Number(rec.delay);
      recView.setFloat64(base + 8, duration, true);
      recView.setFloat64(base + 16, delay, true);
      const timing = rec.timingFunction === undefined ? 'ease' : String(rec.timingFunction);
      const ts = pushText(timing);
      recView.setUint32(base + 24, ts.off, true);
      recView.setUint32(base + 28, ts.len, true);
      recView.setUint32(base + 32, 0, true);
      recView.setUint32(base + 36, 0, true);
    }
    const header = encodeU32Words([records.length, textLen]);
    const blob = concatBytes([header, new Uint8Array(recWords.buffer), ...textParts]);
    const outcome = runExtBlob(
      'air_style_value_serialize_transition_shorthand',
      blob,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        return readTextSlice(envelope, view.getUint32(0, true), view.getUint32(4, true), operation, 'serialize_transition_shorthand result');
      },
      'serializeTransitionShorthand',
    );
    return outcome.value;
  }

  // 11. evaluateTimingFunction(spec, progress, options?) -> number | null
  function evaluateTimingFunction(spec, progress, options) {
    const opts = normalizeOptions(options, 'evaluateTimingFunction');
    const strict = readStrictOption(opts, 'evaluateTimingFunction');
    const specText = typeof spec === 'string' ? spec : '';
    if (typeof progress !== 'number' || !Number.isFinite(progress)) {
      return settleOutcome({ status: 2, value: null }, strict, 'evaluateTimingFunction');
    }
    const outcome = runExtText(
      'air_style_value_evaluate_timing_function',
      specText,
      [progress],
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.f64,
      decodeEvaluateTimingValue,
      'evaluateTimingFunction',
    );
    return settleOutcome(outcome, strict, 'evaluateTimingFunction');
  }

  // 12. sampleAnimationProgress(spec, elapsedMs) -> { phase, progress, iteration } | null
  function sampleAnimationProgress(spec, elapsedMs) {
    if (!spec || typeof spec !== 'object') {
      throw new ValueCoreAdapterError(
        'value core adapter: sampleAnimationProgress spec must be an animation record object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'sampleAnimationProgress', reason: 'spec-type' },
      );
    }
    if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs)) return null;
    const duration = spec.duration === undefined ? 0 : Number(spec.duration);
    const delay = spec.delay === undefined ? 0 : Number(spec.delay);
    const iterationCount = spec.iterationCount === undefined ? 1 : spec.iterationCount;
    const direction = spec.direction === undefined ? 'normal' : String(spec.direction).toLowerCase();
    const fillMode = spec.fillMode === undefined ? 'none' : String(spec.fillMode).toLowerCase();
    const dirCode = ANIM_DIRECTION_CODES[direction];
    const fillCode = ANIM_FILL_CODES[fillMode];
    if (dirCode === undefined || fillCode === undefined) return null;
    if (!Number.isFinite(duration) || duration < 0 || !Number.isFinite(delay)) return null;
    let iterationKind = 0;
    let iterationValue = 1;
    if (iterationCount === 'infinite') {
      iterationKind = 1;
      iterationValue = 0;
    } else {
      iterationValue = Number(iterationCount);
      if (!Number.isFinite(iterationValue) || !(iterationValue > 0)) return null;
    }
    const words = new Uint32Array(12);
    const view = new DataView(words.buffer);
    view.setUint32(0, VALUE_CORE_NO_TEXT, true);
    view.setUint32(4, 0, true);
    view.setFloat64(8, duration, true);
    view.setFloat64(16, delay, true);
    view.setUint32(24, iterationKind, true);
    view.setFloat64(28, iterationValue, true);
    view.setUint32(36, dirCode, true);
    view.setUint32(40, fillCode, true);
    view.setUint32(44, 0, true);
    const outcome = runExtBlob(
      'air_style_value_sample_animation_progress',
      new Uint8Array(words.buffer),
      [elapsedMs],
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.sample,
      (envelope, operation) => {
        const sv = recordView(envelope, VALUE_CORE_EXT_STRIDE.sample);
        const flags = sv.getUint32(0, true);
        const phaseCode = sv.getUint32(4, true);
        const progressValue = sv.getFloat64(12, true);
        const iteration = sv.getFloat64(20, true);
        if (flags !== 1) {
          throw structuralError(operation, 'sample record flags must be 1', { actual: flags });
        }
        const phase = SAMPLE_PHASES[phaseCode];
        if (!phase) {
          throw structuralError(operation, `unknown sample phase code ${phaseCode}`);
        }
        return { phase, progress: progressValue, iteration };
      },
      'sampleAnimationProgress',
    );
    return outcome.value;
  }

  // 13-15. keyword validators (R16_BOOL)
  function decodeBoolRecord(envelope, operation) {
    const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.bool);
    const valid = view.getUint32(0, true);
    if (valid !== 0 && valid !== 1) {
      throw structuralError(operation, 'bool record valid flag must be 0 or 1', { actual: valid });
    }
    return valid === 1;
  }

  function isValidMixBlendMode(text) {
    assertText(text, 'isValidMixBlendMode');
    const outcome = runExtText(
      'air_style_value_is_valid_mix_blend_mode',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.bool,
      decodeBoolRecord,
      'isValidMixBlendMode',
    );
    return outcome.value;
  }

  function isValidIsolation(text) {
    assertText(text, 'isValidIsolation');
    const outcome = runExtText(
      'air_style_value_is_valid_isolation',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.bool,
      decodeBoolRecord,
      'isValidIsolation',
    );
    return outcome.value;
  }

  function isValidTextDecoration(text) {
    assertText(text, 'isValidTextDecoration');
    const outcome = runExtText(
      'air_style_value_is_valid_text_decoration',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.bool,
      decodeBoolRecord,
      'isValidTextDecoration',
    );
    return outcome.value;
  }

  // 16. normalizeGridLine(text, options?) -> string | null
  function normalizeGridLine(text, options) {
    const opts = normalizeOptions(options, 'normalizeGridLine');
    const strict = readStrictOption(opts, 'normalizeGridLine');
    assertText(text, 'normalizeGridLine');
    const outcome = runExtText(
      'air_style_value_normalize_grid_line',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        return readTextSlice(envelope, view.getUint32(0, true), view.getUint32(4, true), operation, 'normalize_grid_line result');
      },
      'normalizeGridLine',
    );
    return settleOutcome(outcome, strict, 'normalizeGridLine');
  }

  // 17. parseAlignmentKeyword(prop, text, options?) -> string | null
  function parseAlignmentKeyword(prop, text, options) {
    const opts = normalizeOptions(options, 'parseAlignmentKeyword');
    const strict = readStrictOption(opts, 'parseAlignmentKeyword');
    assertText(prop, 'parseAlignmentKeyword');
    assertText(text, 'parseAlignmentKeyword');
    const pb = encodeUtf8(prop);
    const tb = encodeUtf8(text);
    const blob = concatBytes([encodeU32Words([pb.length, tb.length]), pb, tb]);
    const outcome = runExtBlob(
      'air_style_value_parse_alignment_keyword',
      blob,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        return readTextSlice(envelope, view.getUint32(0, true), view.getUint32(4, true), operation, 'parse_alignment_keyword result');
      },
      'parseAlignmentKeyword',
    );
    return settleOutcome(outcome, strict, 'parseAlignmentKeyword');
  }

  function encodeDeclsBlob(decls, operation) {
    const entries = [];
    for (const key of Object.keys(decls)) {
      const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      entries.push([normalized, String(decls[key])]);
    }
    const parts = [encodeU32Words([entries.length])];
    for (const [k, v] of entries) {
      const kb = encodeUtf8(k);
      const vb = encodeUtf8(v);
      parts.push(encodeU32Words([kb.length, vb.length]), kb, vb);
    }
    return concatBytes(parts);
  }

  // 18. parseAnimationLonghands(decls, options?) -> record | array | null
  function parseAnimationLonghands(decls, options) {
    const opts = normalizeOptions(options, 'parseAnimationLonghands');
    const strict = readStrictOption(opts, 'parseAnimationLonghands');
    if (!decls || typeof decls !== 'object' || Array.isArray(decls)) {
      throw new ValueCoreAdapterError(
        'value core adapter: parseAnimationLonghands decls must be a plain declaration object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'parseAnimationLonghands', reason: 'decls-type' },
      );
    }
    const blob = encodeDeclsBlob(decls, 'parseAnimationLonghands');
    const outcome = runExtBlob(
      'air_style_value_parse_animation_longhands',
      blob,
      NO_EXTRA_ARGS,
      'at-least-one',
      256,
      VALUE_CORE_EXT_STRIDE.animation,
      decodeAnimationShorthand,
      'parseAnimationLonghands',
    );
    return settleOutcome(outcome, strict, 'parseAnimationLonghands');
  }

  // 19. parseTransitionLonghands(decls, options?) -> record | array | null
  function parseTransitionLonghands(decls, options) {
    const opts = normalizeOptions(options, 'parseTransitionLonghands');
    const strict = readStrictOption(opts, 'parseTransitionLonghands');
    if (!decls || typeof decls !== 'object' || Array.isArray(decls)) {
      throw new ValueCoreAdapterError(
        'value core adapter: parseTransitionLonghands decls must be a plain declaration object',
        VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
        { operation: 'parseTransitionLonghands', reason: 'decls-type' },
      );
    }
    const blob = encodeDeclsBlob(decls, 'parseTransitionLonghands');
    const outcome = runExtBlob(
      'air_style_value_parse_transition_longhands',
      blob,
      NO_EXTRA_ARGS,
      'at-least-one',
      256,
      VALUE_CORE_EXT_STRIDE.transition,
      decodeTransitionShorthand,
      'parseTransitionLonghands',
    );
    return settleOutcome(outcome, strict, 'parseTransitionLonghands');
  }

  // 20. parseFlexBasis(text, options?) -> string | object | null
  function parseFlexBasis(text, options) {
    const opts = normalizeOptions(options, 'parseFlexBasis');
    const strict = readStrictOption(opts, 'parseFlexBasis');
    assertText(text, 'parseFlexBasis');
    const outcome = runExtText(
      'air_style_value_parse_flex_basis',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.flexBasis,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.flexBasis);
        const kind = view.getUint32(0, true);
        const unitCode = view.getUint32(4, true);
        const value = view.getFloat64(8, true);
        if (kind === 1) return 'auto';
        if (kind === 2) return 'content';
        if (kind === 3) {
          const unit = VALUE_CORE_LENGTH_UNITS[unitCode];
          if (unit === undefined || unit === 'auto' || unit === 'none' || unit === 'calc') {
            throw structuralError(operation, `flex-basis length carries invalid unit code ${unitCode}`);
          }
          if (!Number.isFinite(value)) throw structuralError(operation, 'flex-basis length is non-finite');
          return { unit, value };
        }
        if (kind === 4) {
          const off = view.getUint32(8, true);
          const len = view.getUint32(12, true);
          const expression = readTextSlice(envelope, off, len, operation, 'flex-basis calc expression');
          return { unit: 'calc', value: 0, expression };
        }
        throw structuralError(operation, `unknown flex-basis kind code ${kind}`);
      },
      'parseFlexBasis',
    );
    return settleOutcome(outcome, strict, 'parseFlexBasis');
  }

  // 21. parseFontVariantNumeric(text, options?) -> string[] | null
  function parseFontVariantNumeric(text, options) {
    const opts = normalizeOptions(options, 'parseFontVariantNumeric');
    const strict = readStrictOption(opts, 'parseFontVariantNumeric');
    assertText(text, 'parseFontVariantNumeric');
    const outcome = runExtText(
      'air_style_value_parse_font_variant_numeric',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      32,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.str);
        const tokens = new Array(envelope.count);
        for (let i = 0; i < envelope.count; i += 1) {
          const base = i * 16;
          tokens[i] = readTextSlice(envelope, view.getUint32(base, true), view.getUint32(base + 4, true), operation, 'font-variant-numeric token');
        }
        return tokens;
      },
      'parseFontVariantNumeric',
    );
    return settleOutcome(outcome, strict, 'parseFontVariantNumeric');
  }

  // 22. parseCssContent(text, options?) -> content info | null
  function parseCssContent(text, options) {
    const opts = normalizeOptions(options, 'parseCssContent');
    const strict = readStrictOption(opts, 'parseCssContent');
    assertText(text, 'parseCssContent');
    const outcome = runExtText(
      'air_style_value_parse_css_content',
      text,
      NO_EXTRA_ARGS,
      'at-least-one',
      256,
      VALUE_CORE_EXT_STRIDE.content,
      (envelope, operation) => {
        const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.content);
        const word = (i) => view.getUint32(i * 4, true);
        const kindCode = word(0);
        const kind = CONTENT_KINDS[kindCode];
        if (!kind) throw structuralError(operation, `unknown content kind code ${kindCode}`);
        const raw = readTextSlice(envelope, word(1), word(2), operation, 'content raw');
        const textOff = word(3);
        const textLen = word(4);
        const textValue = textOff === VALUE_CORE_NO_TEXT && textLen === 0
          ? ''
          : readTextSlice(envelope, textOff, textLen, operation, 'content text');
        const unsupCount = word(5);
        const unsupported = [];
        for (let i = 0; i < unsupCount; i += 1) {
          const base = (1 + i) * 8;
          unsupported.push(readTextSlice(envelope, word(base), word(base + 1), operation, 'content unsupported'));
        }
        return { kind, raw, text: textValue, unsupported };
      },
      'parseCssContent',
    );
    return settleOutcome(outcome, strict, 'parseCssContent');
  }

  // 23. parseGridAutoFlow(text, options?) -> string | null
  function parseGridAutoFlow(text, options) {
    const opts = normalizeOptions(options, 'parseGridAutoFlow');
    const strict = readStrictOption(opts, 'parseGridAutoFlow');
    assertText(text, 'parseGridAutoFlow');
    const outcome = runExtText(
      'air_style_value_parse_grid_auto_flow',
      text,
      NO_EXTRA_ARGS,
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.str,
      (envelope, operation) => {
        const view = recordView(envelope, VALUE_CORE_EXT_STRIDE.str);
        return readTextSlice(envelope, view.getUint32(0, true), view.getUint32(4, true), operation, 'parse_grid_auto_flow result');
      },
      'parseGridAutoFlow',
    );
    return settleOutcome(outcome, strict, 'parseGridAutoFlow');
  }

  // 24. parseGridTrackList(text, options?) -> track array | null
  function parseGridTrackList(text, options) {
    const opts = normalizeOptions(options, 'parseGridTrackList');
    const strict = readStrictOption(opts, 'parseGridTrackList');
    assertText(text, 'parseGridTrackList');
    const kindRaw = readProp(opts, 'kind');
    const kindAuto = kindRaw.ok && kindRaw.value === 'auto';
    const outcome = runExtText(
      'air_style_value_parse_grid_track_list',
      text,
      [kindAuto ? 1 : 0],
      'many',
      1024,
      VALUE_CORE_EXT_STRIDE.gridTrack,
      decodeGridTrackList,
      'parseGridTrackList',
    );
    return settleOutcome(outcome, strict, 'parseGridTrackList');
  }

  function decodeGridTrackList(envelope, operation) {
    const view = recordView(envelope, envelope.count * VALUE_CORE_EXT_STRIDE.gridTrack);
    const word = (i) => view.getUint32(i * 4, true);
    const f64At = (base) => readF64Bits(word(base), word(base + 1));
    const parseAt = (index) => {
      const base = index * 8;
      const kind = word(base);
      let track;
      let next = index + 1;
      if (kind === 1) track = { type: 'auto' };
      else if (kind === 2) track = { type: 'min-content' };
      else if (kind === 3) track = { type: 'max-content' };
      else if (kind === 4) {
        const unit = VALUE_CORE_LENGTH_UNITS[word(base + 1)];
        if (unit === 'calc') {
          const expression = readTextSlice(envelope, word(base + 4), word(base + 5), operation, 'grid track calc expression');
          track = { type: 'length', unit: 'calc', value: 0, expression };
        } else {
          track = { type: 'length', unit, value: f64At(base + 2) };
        }
      } else if (kind === 5) {
        track = { type: 'fr', value: f64At(base + 2) };
      } else if (kind === 6) {
        const a = parseAt(index + 1);
        const b = parseAt(a.next);
        track = { type: 'minmax', min: a.track, max: b.track };
        next = b.next;
      } else if (kind === 7) {
        const child = parseAt(index + 1);
        track = { type: 'fit-content', value: child.track };
        next = child.next;
      } else if (kind === 8) {
        const countKind = word(base + 1);
        let count;
        if (countKind === 0) count = f64At(base + 2);
        else if (countKind === 1) count = 'auto-fill';
        else count = 'auto-fit';
        const childCount = word(base + 6);
        const tracks = [];
        let cursor = index + 1;
        for (let i = 0; i < childCount; i += 1) {
          const child = parseAt(cursor);
          tracks.push(child.track);
          cursor = child.next;
        }
        track = { type: 'repeat', count, tracks };
        next = cursor;
      } else if (kind === 9) {
        const count = word(base + 6);
        const names = [];
        let cursor = index + 1;
        for (let i = 0; i < count; i += 1) {
          const nb = cursor * 8;
          names.push(readTextSlice(envelope, word(nb + 2), word(nb + 3), operation, 'grid line name'));
          cursor += 1;
        }
        track = { type: 'line-names', names };
        next = cursor;
      } else {
        throw structuralError(operation, `unknown grid track kind code ${kind}`, { index });
      }
      return { track, next };
    };
    const tracks = [];
    let cursor = 0;
    while (cursor < envelope.count) {
      const parsed = parseAt(cursor);
      tracks.push(parsed.track);
      cursor = parsed.next;
    }
    return tracks;
  }

  const adapter = {
    get name() { return VALUE_CORE_ADAPTER_NAME; },
    get abiVersion() { return VALUE_CORE_ADAPTER_ABI_VERSION; },
    get exports() { return exportsObj; },
    get memory() { return memory; },
    parseLength,
    parseColor,
    parseFilterList,
    parseTransform,
    parseShadowList,
    parseFontStyle,
    parseGradient,
    parseObjectPosition,
    parseBackgroundPosition,
    parseBackgroundSize,
    parseClipPath,
    parseAnimationShorthand,
    parseTransitionShorthand,
    evaluateCalc,
    resolveLength,
    resolveVars,
    expandShorthand,
    decomposeAffinePercentCalc,
    parseBackgroundImageLayers,
    parseKeyframes,
    resolveClipPath,
    serializeAnimationShorthand,
    serializeTransitionShorthand,
    evaluateTimingFunction,
    sampleAnimationProgress,
    isValidMixBlendMode,
    isValidIsolation,
    isValidTextDecoration,
    normalizeGridLine,
    parseAlignmentKeyword,
    parseAnimationLonghands,
    parseTransitionLonghands,
    parseFlexBasis,
    parseFontVariantNumeric,
    parseCssContent,
    parseGridAutoFlow,
    parseGridTrackList,
  };
  Object.freeze(adapter);
  ADAPTER_INSTANCES.add(adapter);
  return adapter;
}

/**
 * Validate an injected `{ exports, memory }` binding (or raw wasm exports
 * table carrying `memory`) and return a frozen value core adapter. Throws
 * typed `ValueCoreAdapterError` (`INVALID_OPTIONS`, `MEMORY_INVALID`,
 * `MISSING_EXPORTS`, `ABI_MISMATCH`) on any invalid, partial or mismatched
 * binding. No JS parser fallback exists.
 */
export function createValueCoreAdapter(binding) {
  if (isObjectLike(binding) && ADAPTER_INSTANCES.has(binding)) return binding;
  if (!isObjectLike(binding)) {
    throw new ValueCoreAdapterError(
      'value core adapter binding must be an object ({ exports, memory } or a wasm exports table)',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { reason: 'binding-type' },
    );
  }
  const nestedExports = readProp(binding, 'exports');
  if (!nestedExports.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: binding.exports getter threw: ${errorText(nestedExports.error)}`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { reason: 'exports-getter', cause: nestedExports.error },
    );
  }
  let exportsObj;
  let wrapperMemory;
  const isWrapper = nestedExports.value !== undefined;
  if (isWrapper) {
    if (!isObjectLike(nestedExports.value)) {
      throw new ValueCoreAdapterError(
        'value core adapter: binding.exports must be a wasm exports object',
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { reason: 'exports-type' },
      );
    }
    exportsObj = nestedExports.value;
    const memoryRes = readProp(binding, 'memory');
    if (!memoryRes.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: binding.memory getter threw: ${errorText(memoryRes.error)}`,
        VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
        { reason: 'memory-getter', cause: memoryRes.error },
      );
    }
    wrapperMemory = memoryRes.value;
  } else {
    exportsObj = binding;
  }
  const exportMemoryRes = readProp(exportsObj, 'memory');
  if (!exportMemoryRes.ok) {
    throw new ValueCoreAdapterError(
      `value core adapter: exports.memory getter threw: ${errorText(exportMemoryRes.error)}`,
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'exports-memory-getter', cause: exportMemoryRes.error },
    );
  }
  const exportMemory = exportMemoryRes.value;
  if (wrapperMemory !== undefined && wrapperMemory !== null
    && exportMemory !== undefined && exportMemory !== null
    && wrapperMemory !== exportMemory) {
    throw new ValueCoreAdapterError(
      'value core adapter: binding.memory and exports.memory disagree',
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'memory-mismatch' },
    );
  }
  const memory = wrapperMemory !== undefined && wrapperMemory !== null ? wrapperMemory : exportMemory;
  if (memory === undefined || memory === null) {
    throw new ValueCoreAdapterError(
      'value core adapter: a shared memory is required (binding.memory or exports.memory)',
      VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
      { reason: 'memory-missing' },
    );
  }
  validateMemoryValue(memory, isWrapper ? 'binding.memory' : 'exports.memory');

  const fns = {};
  const missing = [];
  for (const name of VALUE_CORE_REQUIRED_EXPORTS) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw new ValueCoreAdapterError(
        `value core adapter: reading exports.${name} threw: ${errorText(res.error)}`,
        VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
        { exportName: name, reason: 'export-getter', cause: res.error },
      );
    }
    if (typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw new ValueCoreAdapterError(
      `value core adapter: wasm is missing required value exports: ${missing.join(', ')}`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { missing: Object.freeze(missing.slice()), exportName: missing[0] },
    );
  }

  let abiVersion;
  try {
    abiVersion = fns.air_style_value_abi_version.call(exportsObj);
  } catch (error) {
    throw new ValueCoreAdapterError(
      `value core adapter: air_style_value_abi_version() threw: ${errorText(error)}`,
      VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
      { exportName: 'air_style_value_abi_version', cause: error },
    );
  }
  if (typeof abiVersion !== 'number' || !Number.isInteger(abiVersion)
    || abiVersion !== VALUE_CORE_ADAPTER_ABI_VERSION) {
    throw new ValueCoreAdapterError(
      `value core adapter: unsupported values parse ABI version ${String(abiVersion)} (expected ${VALUE_CORE_ADAPTER_ABI_VERSION})`,
      VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
      { expected: VALUE_CORE_ADAPTER_ABI_VERSION, actual: abiVersion },
    );
  }
  return makeValueCoreAdapter(exportsObj, memory, fns);
}

/** True when `value` is an adapter created by this module. */
export function isValueCoreAdapter(value) {
  return isObjectLike(value) && ADAPTER_INSTANCES.has(value);
}

// ---- module-level provider (cached adapter per binding object) ----

let moduleProvider = null;
const adapterCache = new WeakMap();

/**
 * Register the module-level value core provider: a `{ exports, memory }`
 * binding, a raw exports table, an adapter instance, a zero-arg function
 * returning one of those (or `null`), or `null` to clear. Adapters are cached
 * per binding object.
 */
export function setValueCoreAdapterProvider(provider) {
  if (provider === null || provider === undefined) {
    moduleProvider = null;
    return null;
  }
  if (typeof provider !== 'function' && !isObjectLike(provider)) {
    throw new ValueCoreAdapterError(
      'value core adapter provider must be a binding object, adapter instance, function or null',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { reason: 'provider-type' },
    );
  }
  moduleProvider = provider;
  return provider;
}

export function getValueCoreAdapterProvider() {
  return moduleProvider;
}

/**
 * Resolve the active value core adapter from the module-level provider.
 * Returns `null` when no provider is bound; throws a typed
 * `ValueCoreAdapterError` when the provider or binding is invalid (fail
 * closed — the adapter never falls back to the JS parsers). Adapters are
 * cached per binding object so repeated resolves return the same instance.
 */
export function resolveValueCoreAdapter() {
  const provider = moduleProvider;
  if (provider === null || provider === undefined) return null;
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      throw new ValueCoreAdapterError(
        `value core adapter provider threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { reason: 'provider-throw', cause: error },
      );
    }
    if (source === null || source === undefined) return null;
  }
  if (!isObjectLike(source)) {
    throw new ValueCoreAdapterError(
      'value core adapter provider returned an invalid binding',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { reason: 'provider-binding' },
    );
  }
  if (isValueCoreAdapter(source)) return source;
  const cached = adapterCache.get(source);
  if (cached !== undefined) {
    if (cached.error !== null) throw cached.error;
    return cached.adapter;
  }
  let adapter = null;
  let error = null;
  try {
    adapter = createValueCoreAdapter(source);
  } catch (caught) {
    error = caught instanceof ValueCoreAdapterError
      ? caught
      : new ValueCoreAdapterError(
        `value core adapter binding rejected: ${errorText(caught)}`,
        VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
        { reason: 'binding-rejected', cause: caught },
      );
  }
  adapterCache.set(source, { adapter, error });
  if (error !== null) throw error;
  return adapter;
}
