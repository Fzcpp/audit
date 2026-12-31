/**
 * M511 PARSE-1d value core adapter: fail-closed JS bridge over the M489
 * `values-parse` Rust kernel ABI (`air_style_value_*` exports in
 * `crates/audit-style-kernel/dist-values-parse/audit_style_kernel.wasm`).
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
 * Return shapes mirror the JS oracle `src/air-style/values.mjs` /
 * `src/air-style/resolver.mjs` exactly (the adapter has no JS parser fallback;
 * consumers get either the decoded kernel value or a typed error):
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
  clipPath: 2496,
  animation: 64,
  transition: 48,
});
const VALUE_CORE_EXT_MAX_LAYERS = 256;
const VALUE_CORE_EXT_MAX_GRADIENT_STOPS = 32;
const VALUE_CORE_EXT_MAX_CLIP_POINTS = 64;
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
// Viewport safe-area keys read by the values.mjs `resolveEnvLengthPxSafe`
// contract; the kernel LengthCtx carries zero insets, so non-zero values fail
// closed as INVALID_OPTIONS.
const VALUE_CORE_EXT_SAFE_AREA_KEYS = Object.freeze([
  'safeAreaInsetTop', 'safeAreaInsetRight', 'safeAreaInsetBottom', 'safeAreaInsetLeft',
  'safe-area-inset-top', 'safe-area-inset-right', 'safe-area-inset-bottom', 'safe-area-inset-left',
]);
const VALUE_CORE_EXT_MEASURED_CH_NUMBER_KEYS = Object.freeze([
  'chAdvancePx', 'chPx', 'chBase', 'zeroAdvancePx', 'glyphAdvancePx', 'characterAdvancePx',
]);
const VALUE_CORE_EXT_MEASURED_CH_FN_KEYS = Object.freeze(['chAdvance', 'glyphAdvance', 'characterAdvance']);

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
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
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
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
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

/** Mirror values.mjs `splitValueTokens` (whitespace split at top level). */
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

/** Mirror values.mjs `splitTopLevel(text, sep)` (single-char separator). */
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

function normalizeOptions(options, operation) {
  if (options === undefined || options === null) return {};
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

function makeValueCoreAdapter(exportsObj, memory, fns) {
  function callU32(name, args, operation) {
    let raw;
    try {
      raw = fns[name].apply(exportsObj, args);
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${name}() threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: name, cause: error },
      );
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw structuralError(operation, `${name} returned a non-integer value`, {
        exportName: name,
        actual: raw,
      });
    }
    return raw >>> 0;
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
    const ptr = callU32('air_style_input_ensure', [length], operation);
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
    const inputPtr = callU32('air_style_input_ptr', [], operation);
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
    const errorCode = callU32('air_style_value_error_code', [], operation);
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
    const count = callU32('air_style_value_result_count', [], operation);
    const stride = callU32('air_style_value_result_stride', [], operation);
    const ptr = callU32('air_style_value_result_ptr', [], operation);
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
    const textPtr = callU32('air_style_value_text_ptr', [], operation);
    const textLen = callU32('air_style_value_text_len', [], operation);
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
    const view = new DataView(envelope.buffer, envelope.ptr, VALUE_CORE_STRIDE.length);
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
    const view = new DataView(envelope.buffer, envelope.ptr, VALUE_CORE_STRIDE.color);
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * VALUE_CORE_STRIDE.filter);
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
    const view = new DataView(envelope.buffer, envelope.ptr, VALUE_CORE_STRIDE.transform);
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

  function runLength(text, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const status = callU32('air_style_value_parse_length', [span.ptr, span.len], operation);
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
    const status = callU32(
      'air_style_value_parse_color',
      [span.ptr, span.len, hasCurrent, r, g, b, a],
      operation,
    );
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeColor(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runFilter(text, current, ctx, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const status = callU32(
      'air_style_value_parse_filter',
      [
        span.ptr,
        span.len,
        current.r,
        current.g,
        current.b,
        current.a,
        ctx.parentFontSize,
        ctx.rootFontSize,
        ctx.viewportWidth,
        ctx.viewportHeight,
      ],
      operation,
    );
    verifyErrorSlot(status, operation);
    if (status === 0) return { status, value: decodeFilterList(operation) };
    if (status === 1 || status === 2) return { status, value: null };
    throw kernelStatusError(status, operation);
  }

  function runTransform(text, ctx, operation) {
    const encoded = encodeUtf8(text);
    const span = stageInput(encoded, operation);
    const status = callU32(
      'air_style_value_parse_transform',
      [
        span.ptr,
        span.len,
        ctx.parentFontSize,
        ctx.rootFontSize,
        ctx.viewportWidth,
        ctx.viewportHeight,
      ],
      operation,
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
      return { parentFontSize: 16, rootFontSize: 16, viewportWidth: NaN, viewportHeight: NaN };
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
    return {
      parentFontSize: parent >= 0 ? parent : 16,
      rootFontSize: root >= 0 ? root : 16,
      viewportWidth: viewport.usable ? viewport.width : NaN,
      viewportHeight: viewport.usable ? viewport.height : NaN,
    };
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

  function callExtU32(name, args, operation) {
    const fn = extFunction(name, operation);
    let raw;
    try {
      raw = fn.apply(exportsObj, args);
    } catch (error) {
      throw new ValueCoreAdapterError(
        `value core adapter: ${name}() threw: ${errorText(error)}`,
        VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
        { operation, exportName: name, cause: error },
      );
    }
    if (typeof raw !== 'number' || !Number.isInteger(raw)) {
      throw structuralError(operation, `${name} returned a non-integer value`, {
        exportName: name,
        actual: raw,
      });
    }
    return raw >>> 0;
  }

  /**
   * Read the result envelope for the values-parse-ext record layouts (same
   * shared result/text buffers as the base methods; copies all bytes out of
   * wasm memory into fresh JS arrays before returning). `mode` is `'one'`
   * (exactly one record), `'at-least-one'` (1..maxCount records) or `'many'`
   * (0..maxCount records).
   */
  function readExtEnvelope(expectedStride, mode, maxCount, operation) {
    const count = callU32('air_style_value_result_count', [], operation);
    const stride = callU32('air_style_value_result_stride', [], operation);
    const ptr = callU32('air_style_value_result_ptr', [], operation);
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
    if (stride !== expectedStride) {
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
    const textPtr = callU32('air_style_value_text_ptr', [], operation);
    const textLen = callU32('air_style_value_text_len', [], operation);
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
      if (got.ok && got.value !== undefined && got.value !== null) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported' },
        );
      }
    }
    for (const key of VALUE_CORE_EXT_MEASURED_CH_FN_KEYS) {
      const got = readProp(raw, key);
      if (got.ok && got.value !== undefined && got.value !== null) {
        throw new ValueCoreAdapterError(
          `value core adapter: ${operation} options.lengthCtx.${key} is not supported by the kernel length context`,
          VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
          { operation, reason: 'lengthCtx-measured-ch-unsupported' },
        );
      }
    }
    for (const key of ['font', 'metrics']) {
      const got = readProp(raw, key);
      if (got.ok && got.value !== undefined && got.value !== null) {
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
    const status = callExtU32(exportName, [span.ptr, span.len, ...extraArgs], operation);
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * stride);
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
    const view = new DataView(envelope.buffer, envelope.ptr, VALUE_CORE_EXT_STRIDE.fontStyle);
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
      [],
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
    const view = new DataView(envelope.buffer, envelope.ptr, stride);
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
    const view = new DataView(envelope.buffer, envelope.ptr, stride);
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * stride);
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
      [],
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
      [],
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * stride);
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
      [],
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
    const stride = VALUE_CORE_EXT_STRIDE.clipPath;
    const view = new DataView(envelope.buffer, envelope.ptr, stride);
    const word = (i) => view.getUint32(i * 4, true);
    const shapeKind = word(0);
    const refBoxCode = word(1);
    const fillRuleCode = word(2);
    const pointCount = word(3);
    const hasRound = word(4);
    const hasRoundVertical = word(5);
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
      [],
      'one',
      1,
      VALUE_CORE_EXT_STRIDE.clipPath,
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * stride);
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
    const view = new DataView(envelope.buffer, envelope.ptr, envelope.count * stride);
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
      [],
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
      [],
      'at-least-one',
      VALUE_CORE_EXT_MAX_LAYERS,
      VALUE_CORE_EXT_STRIDE.transition,
      decodeTransitionShorthand,
      'parseTransitionShorthand',
    );
    return settleOutcome(outcome, strict, 'parseTransitionShorthand');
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
