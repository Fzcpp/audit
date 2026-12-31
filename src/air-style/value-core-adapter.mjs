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

  const adapter = {
    get name() { return VALUE_CORE_ADAPTER_NAME; },
    get abiVersion() { return VALUE_CORE_ADAPTER_ABI_VERSION; },
    get exports() { return exportsObj; },
    get memory() { return memory; },
    parseLength,
    parseColor,
    parseFilterList,
    parseTransform,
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
