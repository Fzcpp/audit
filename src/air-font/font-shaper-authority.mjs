/**
 * Font metrics authority adapter for the unified persistent core (ADR-030).
 *
 * Routes every font-metrics query of the font namespace (`fs_*`, 15 exports,
 * `crates/audit-core/ABI.md` §7) through caller-injected wasm exports plus a
 * single shared linear memory. The host instantiates the unified core (or the
 * standalone `audit_font_shaper.wasm`) and injects its exports/memory; this
 * module never instantiates wasm, never touches the filesystem and has no
 * imports (browser / WeChat mini-game / Node safe, LF endings).
 *
 * Injected binding shapes (aliases inside or across groups may be combined
 * only when they normalize to the same exports object and shared memory;
 * differing exports fail with `INJECTION_CONFLICT`, differing memories with
 * `MEMORY_MISMATCH`):
 *   - raw exports table (contains `fs_*` functions + `memory`),
 *   - exports aliases: `fontExports`, `wasmExports`, `fontWasmExports`,
 *     `exports`, `coreExports` (raw exports table, wasm Instance, or a
 *     `{ exports, memory, capabilities }` wrapper),
 *   - instance aliases: `fontInstance`, `wasmInstance`, `fontWasmInstance`,
 *     `instance`,
 *   - core aliases: `fontCore`, `core`, `unifiedCore` (explicit unified-core
 *     binding; `air_core_*` probes required),
 *   - memory aliases: `memory`, `sharedMemory`, `wasmMemory`, `fontMemory`,
 *     `coreMemory` (may bind memory when the exports table itself carries
 *     none; the bound copy never mutates the caller's exports object).
 *
 * Fail-closed validation (`FontShaperAuthorityError` with `code` + details):
 *   - all 15 `fs_*` exports present and callable (`MISSING_EXPORTS`),
 *   - `memory` is a WebAssembly-memory-like object exposing a non-empty
 *     `ArrayBuffer`; distinct memory objects across exports/wrapper/options
 *     are rejected (`MEMORY_INVALID` / `MEMORY_MISMATCH`),
 *   - unified-core surfaces (explicit core binding, `air_core_abi_version` /
 *     `air_core_capabilities` probes, wrapper capabilities, or other core
 *     namespace prefixes `air_layout_` / `air_style_` / `air_render_` /
 *     `air_core_`) must expose both core probes, `air_core_abi_version()` === 1
 *     and a valid `air_core_capabilities()` mask: bit 0 reserved clear, no
 *     bits outside `AIR_CORE_KNOWN_CAPABILITIES`, FONT bit (0x10) set. Standalone
 *     font-shaper exports (only `fs_*` + `memory` + linker symbols) need no
 *     core probes and report `mode: 'standalone'`,
 *   - every input staging call (`fs_input_ensure_capacity(n)`) is verified
 *     against `fs_input_capacity() >= n`, `fs_input_ptr()` === the returned
 *     pointer, and `pointer + n <= memory.buffer.byteLength` using a fresh
 *     view created from the latest `memory.buffer` after the call (memory may
 *     grow during `ensure_capacity`; no typed-array view is cached across
 *     calls),
 *   - output reads (`fs_output_ptr()`) are bounds-checked against the latest
 *     memory buffer and validated finite; non-integer/non-number native
 *     returns and unexpected glyph status codes fail closed,
 *   - queries require a successfully parsed face (`NO_FACE`); a failed
 *     `parseFace` clears the face state,
 *   - the font namespace is one process-global engine with no session handle:
 *     `fs_parse_face` replaces the active face and size for every wrapper
 *     sharing the injected memory. Authorities on one memory are coordinated
 *     through a module-level ledger keyed by that memory: each `parseFace`
 *     advances the engine epoch, and another authority's later parse
 *     invalidates prior owners, whose next query fails closed with
 *     `ENGINE_STATE_CONFLICT` (local face invalidated; re-run `parseFace` to
 *     take ownership) instead of mixing one authority's `fontSizePx` with
 *     another face's native px metrics. Every query also probes the native
 *     engine fingerprint (`fs_font_hash()`, `fs_units_per_em()`,
 *     `fs_ascender_px()`, `fs_descender_px()`, `fs_line_height_px()`) against
 *     the parsed snapshot, so a raw `fs_parse_face` caller or legacy
 *     `AirFontShaper` replacing the shared face/size is detected and fails
 *     closed the same way. One injected engine has one active authority owner
 *     at a time; re-parse after any handoff,
 *   - caller font bytes are copied before any native call, so a source view
 *     aliasing the injected memory buffer cannot detach during
 *     `fs_input_ensure_capacity` growth; detached/unreadable byte sources fail
 *     with `INVALID_FONT_BYTES`. `getAdvances` rejects an output `Float32Array`
 *     backed by the injected memory buffer (`INVALID_OUTPUT`,
 *     `reason: 'memory-aliased-output'`) and wraps write failures as typed
 *     `INVALID_OUTPUT` errors.
 *
 * Query surface (ABI -> authority): `fs_parse_face` -> `parseFace`,
 * `fs_units_per_em` -> `unitsPerEm`, `fs_ascender_px` -> `ascenderPx` /
 * `ascender`, `fs_descender_px` -> `descenderPx` / `descender` (positive
 * magnitudes like AirFontShaper.getMetrics; raw signed value via
 * `descenderPxSigned`), `fs_line_height_px` -> `lineHeightPx` / `lineHeight`,
 * `fs_font_hash` -> `fontHash`, `fs_advance_of` -> `getAdvance` / `advanceOf`
 * / `advance`, `fs_kern_of` -> `getKern` / `kernOf` / `kern`,
 * `fs_glyph_bbox` -> `glyphBBox`, `fs_fill_advances` -> `getAdvances` /
 * `fillAdvances`, `fs_check_shaping` -> `checkShaping`. `getMetrics()`
 * returns the full metrics record; `toFontAssetMetrics()` /
 * `toLegacyFontAssetMetrics()` map it to the legacy FAF1 FontAsset metrics
 * semantics consumed by `src/air-font/font-asset.mjs` and
 * `src/air-assembly/font-engine.mjs`:
 *   - `ascent = |fs_ascender_px()|`, `descent = |fs_descender_px()|`,
 *     `lineGap = fs_line_height_px() - (ascent + descent)` (may be negative),
 *     metrics/advances/kerns are px at the parsed `fontSizePx` (FAF1's
 *     `advanceMode = 1` sparse codepoint convention),
 *   - `xHeight` is always `null` with `hasXHeight: false` because the font
 *     namespace has no xHeight export (FAF1 HAS_XHEIGHT clear sentinel; a
 *     missing xHeight is never confused with a measured 0),
 *   - `fontHash` is the unsigned 32-bit FNV-1a hash (`fs_font_hash() >>> 0`,
 *     wasm i32 return normalized), `faceIndex` is the parsed face index,
 *   - `ascenderUnits` / `descenderUnits` / `lineGapUnits` use the same
 *     `Math.round(px * unitsPerEm / fontSizePx)` convention as
 *     `AirFontShaper.getMetrics()` (descenderUnits negative).
 *   - FAF1 linear size scaling (`sizePx / asset.fontSizePx`) stays with the
 *     caller; re-run `parseFace(bytes, { fontSizePx })` for a new size.
 */

const MAX_CODE_POINT = 0x10ffff;
const MAX_U32 = 0xffffffff;
const SPEC_TOKEN = Symbol('fontShaperAuthoritySpec');

export const AIR_CORE_ABI_VERSION = 1;
export const AIR_CORE_CAPABILITY = Object.freeze({
  RESERVED: 1,
  LAYOUT: 2,
  STYLE: 4,
  RENDER: 8,
  FONT: 16,
  SHARED_MEMORY: 32,
  ZERO_COPY_ARENA: 64,
});
export const AIR_CORE_KNOWN_CAPABILITIES = 0b1111110;

export const FONT_AUTHORITY_ABI_VERSION = 1;
export const FONT_AUTHORITY_METRIC_ALGO_VERSION = 1;
export const FONT_AUTHORITY_NAMESPACE = 'font';

export const FONT_AUTHORITY_REQUIRED_FUNCTIONS = Object.freeze([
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

export const FONT_AUTHORITY_REQUIRED_EXPORTS = Object.freeze([
  'memory',
  ...FONT_AUTHORITY_REQUIRED_FUNCTIONS,
]);

export const FONT_AUTHORITY_SHAPING_OK = 0;
export const FONT_AUTHORITY_SHAPING_UNSUPPORTED_LIGATURE = 41;
export const FONT_AUTHORITY_SHAPING_UNSUPPORTED_CONTEXTUAL = 42;

export const FONT_AUTHORITY_GLYPH_BBOX_STATUS = Object.freeze({
  OK: 0,
  NO_FACE: 1,
  NO_GLYPH: 2,
  NO_OUTLINE: 3,
});

export const FONT_AUTHORITY_PARSE_CODES = Object.freeze({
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

export const FONT_AUTHORITY_ERROR = Object.freeze({
  INVALID_OPTIONS: 'INVALID_OPTIONS',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_EXPORTS: 'INVALID_EXPORTS',
  MISSING_EXPORTS: 'MISSING_EXPORTS',
  MEMORY_INVALID: 'MEMORY_INVALID',
  MEMORY_MISMATCH: 'MEMORY_MISMATCH',
  INJECTION_CONFLICT: 'INJECTION_CONFLICT',
  CORE_PROBES_MISSING: 'CORE_PROBES_MISSING',
  CORE_PROBE_FAILED: 'CORE_PROBE_FAILED',
  CORE_ABI_VERSION_MISMATCH: 'CORE_ABI_VERSION_MISMATCH',
  CAPABILITIES_INVALID: 'CAPABILITIES_INVALID',
  CAPABILITY_MISSING: 'CAPABILITY_MISSING',
  INVALID_FONT_BYTES: 'INVALID_FONT_BYTES',
  INVALID_FACE_INDEX: 'INVALID_FACE_INDEX',
  INVALID_FONT_SIZE: 'INVALID_FONT_SIZE',
  FACE_PARSE_FAILED: 'FACE_PARSE_FAILED',
  NO_FACE: 'NO_FACE',
  ENGINE_STATE_CONFLICT: 'ENGINE_STATE_CONFLICT',
  INVALID_CODE_POINT: 'INVALID_CODE_POINT',
  INPUT_CAPACITY: 'INPUT_CAPACITY',
  INPUT_OUT_OF_RANGE: 'INPUT_OUT_OF_RANGE',
  OUTPUT_OUT_OF_RANGE: 'OUTPUT_OUT_OF_RANGE',
  INVALID_NATIVE_RETURN: 'INVALID_NATIVE_RETURN',
  NATIVE_CALL_FAILED: 'NATIVE_CALL_FAILED',
  FILL_ADVANCES_FAILED: 'FILL_ADVANCES_FAILED',
  INVALID_OUTPUT: 'INVALID_OUTPUT',
  SIZE_MISMATCH: 'SIZE_MISMATCH',
  DISPOSED: 'DISPOSED',
});

const PARSE_ERROR_REASONS = Object.freeze({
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

const GLYPH_BBOX_REASONS = Object.freeze({
  0: 'ok',
  1: 'no-face',
  2: 'no-glyph',
  3: 'no-outline',
});

export const FONT_ASSET_METRICS_MAPPING = Object.freeze({
  unitsPerEm: 'fs_units_per_em()',
  ascent: 'abs(fs_ascender_px())',
  descent: 'abs(fs_descender_px())',
  lineGap: 'fs_line_height_px() - (ascent + descent)',
  fontSizePx: 'parseFace fontSizePx (FAF1 metrics/advances/kerns px base)',
  faceIndex: 'parseFace faceIndex',
  fontHash: 'fs_font_hash() >>> 0 (FAF1 FNV-1a32)',
  xHeight: 'null (no fs_* xHeight export; FAF1 HAS_XHEIGHT clear sentinel)',
  advanceMode: '1 (FAF1 sparse codepoint advance table at fontSizePx)',
  advances: 'fs_advance_of / fs_fill_advances (px at fontSizePx)',
  kernPairs: 'fs_kern_of (px delta at fontSizePx)',
  descenderUnits: 'Math.round(-descent * unitsPerEm / fontSizePx)',
});

export class FontShaperAuthorityError extends Error {
  constructor(message, code, details = undefined) {
    super(message);
    this.name = 'FontShaperAuthorityError';
    this.code = code;
    this.errorCode = code;
    if (details && typeof details === 'object') {
      for (const key of Object.keys(details)) {
        if (key !== 'name' && key !== 'message' && details[key] !== undefined) this[key] = details[key];
      }
      this.details = Object.freeze({ ...details });
    }
  }
}

function authorityError(message, code, details) {
  return new FontShaperAuthorityError(message, code, details);
}

function errorText(error) {
  try {
    return error && error.message ? error.message : String(error);
  } catch (_error) {
    return 'unprintable error';
  }
}

function isObjectLike(value) {
  return Boolean(value) && (typeof value === 'object' || typeof value === 'function');
}

function readProp(target, key) {
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, error };
  }
}

function present(value) {
  return value !== undefined && value !== null;
}

function isArrayBufferLike(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const tag = Object.prototype.toString.call(buffer);
    if (tag !== '[object ArrayBuffer]' && tag !== '[object SharedArrayBuffer]') return false;
    return typeof buffer.byteLength === 'number' && Number.isFinite(buffer.byteLength) && buffer.byteLength >= 0;
  } catch (_bufferError) {
    return false;
  }
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

// ---------------------------------------------------------------------------
// Option / binding classification
// ---------------------------------------------------------------------------

const FONT_CORE_KEYS = Object.freeze(['fontCore', 'core', 'unifiedCore']);
const FONT_EXPORTS_KEYS = Object.freeze([
  'fontExports',
  'wasmExports',
  'fontWasmExports',
  'exports',
  'coreExports',
]);
const FONT_INSTANCE_KEYS = Object.freeze([
  'fontInstance',
  'wasmInstance',
  'fontWasmInstance',
  'instance',
]);
const FONT_MEMORY_KEYS = Object.freeze([
  'memory',
  'sharedMemory',
  'wasmMemory',
  'fontMemory',
  'coreMemory',
]);
const FONT_CAPABILITY_KEYS = Object.freeze(['capabilities', 'airCoreCapabilities']);
const FONT_STANDALONE_KEYS = Object.freeze([
  'wasmBytes',
  'wasmModule',
  'embeddedBytes',
  'loadBytes',
  'loadWasmBytes',
  'instantiate',
]);
const FONT_OPTION_KEYS = Object.freeze([
  ...FONT_CORE_KEYS,
  ...FONT_EXPORTS_KEYS,
  ...FONT_INSTANCE_KEYS,
  ...FONT_MEMORY_KEYS,
  ...FONT_CAPABILITY_KEYS,
  ...FONT_STANDALONE_KEYS,
]);
const OTHER_CORE_PREFIXES = Object.freeze(['air_layout_', 'air_style_', 'air_render_', 'air_core_']);

function readOptionEntries(options) {
  const entries = {};
  for (const key of FONT_OPTION_KEYS) {
    const result = readProp(options, key);
    if (!result.ok) {
      throw authorityError(
        `font-shaper authority options.${key} getter threw: ${errorText(result.error)}`,
        FONT_AUTHORITY_ERROR.INVALID_OPTIONS,
        { key, cause: result.error },
      );
    }
    if (present(result.value)) entries[key] = result.value;
  }
  return entries;
}

function presentKeys(entries, keys) {
  return keys.filter((key) => Object.prototype.hasOwnProperty.call(entries, key));
}

function collectMemoryOptions(entries) {
  const found = presentKeys(entries, FONT_MEMORY_KEYS);
  const list = [];
  for (const key of found) list.push({ source: `options.${key}`, value: entries[key] });
  return list;
}

function looksLikeRawFontExports(value) {
  if (!isObjectLike(value) || Array.isArray(value) || isByteSource(value)) return false;
  let keys;
  try {
    keys = Object.keys(value);
  } catch (error) {
    throw authorityError(
      `font-shaper authority export keys could not be read: ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  if (keys.includes('exports')) return false;
  return keys.some((key) => key.startsWith('fs_'));
}

function readWrapperMemory(value, key) {
  const memRes = readProp(value, 'memory');
  if (!memRes.ok) {
    throw authorityError(
      `font-shaper authority ${key}.memory getter threw: ${errorText(memRes.error)}`,
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { reason: 'wrapper-memory-getter', source: key, cause: memRes.error },
    );
  }
  return present(memRes.value) ? memRes.value : undefined;
}

function readWrapperCapabilities(value, key) {
  const caps = [];
  for (const field of FONT_CAPABILITY_KEYS) {
    const res = readProp(value, field);
    if (!res.ok) {
      throw authorityError(
        `font-shaper authority ${key}.${field} getter threw: ${errorText(res.error)}`,
        FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
        { source: `${key}.${field}`, cause: res.error },
      );
    }
    if (present(res.value)) caps.push({ source: `${key}.${field}`, value: res.value });
  }
  return caps;
}

function extractBinding(value, key, explicitCore) {
  if (!isObjectLike(value)) {
    throw authorityError(
      `font-shaper authority ${key} must be a wasm exports table, Instance, or { exports, memory } binding`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { source: key, type: typeof value },
    );
  }
  const exportsRes = readProp(value, 'exports');
  if (!exportsRes.ok) {
    throw authorityError(
      `font-shaper authority ${key}.exports getter threw: ${errorText(exportsRes.error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { source: key, cause: exportsRes.error },
    );
  }
  if (isObjectLike(exportsRes.value)) {
    return {
      exportsObj: exportsRes.value,
      wrapperMemory: readWrapperMemory(value, key),
      wrapperCapabilities: readWrapperCapabilities(value, key),
      explicitCore,
      source: key,
    };
  }
  const instanceRes = readProp(value, 'instance');
  if (!instanceRes.ok) {
    throw authorityError(
      `font-shaper authority ${key}.instance getter threw: ${errorText(instanceRes.error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { source: key, cause: instanceRes.error },
    );
  }
  if (isObjectLike(instanceRes.value)) {
    const nestedExports = readProp(instanceRes.value, 'exports');
    if (!nestedExports.ok) {
      throw authorityError(
        `font-shaper authority ${key}.instance.exports getter threw: ${errorText(nestedExports.error)}`,
        FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
        { source: key, cause: nestedExports.error },
      );
    }
    if (isObjectLike(nestedExports.value)) {
      return {
        exportsObj: nestedExports.value,
        wrapperMemory: readWrapperMemory(value, key),
        wrapperCapabilities: readWrapperCapabilities(value, key),
        explicitCore,
        source: key,
        wrapper: true,
      };
    }
  }
  return {
    exportsObj: value,
    wrapperMemory: undefined,
    wrapperCapabilities: [],
    explicitCore,
    source: key,
    wrapper: false,
  };
}

function classifyAuthorityOptions(options) {
  if (!isObjectLike(options)) {
    throw authorityError(
      `font-shaper authority options must be an object (received ${typeof options})`,
      FONT_AUTHORITY_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  if (looksLikeRawFontExports(options)) {
    return { kind: 'binding', bindings: [{
      exportsObj: options,
      wrapperMemory: undefined,
      wrapperCapabilities: [],
      explicitCore: false,
      source: 'exports',
    }], memoryOptions: [], capabilityOptions: [] };
  }
  const entries = readOptionEntries(options);
  const standaloneKeys = presentKeys(entries, FONT_STANDALONE_KEYS);
  if (standaloneKeys.length > 0) {
    throw authorityError(
      `font-shaper authority requires injected fs_* exports + shared memory; standalone wasm source options are not supported (${standaloneKeys.join(', ')})`,
      FONT_AUTHORITY_ERROR.INVALID_SOURCE,
      { keys: standaloneKeys, reason: 'standalone-wasm-unsupported' },
    );
  }
  const coreKeys = presentKeys(entries, FONT_CORE_KEYS);
  const exportsKeys = presentKeys(entries, FONT_EXPORTS_KEYS);
  const instanceKeys = presentKeys(entries, FONT_INSTANCE_KEYS);
  const sourceKeys = [...coreKeys, ...exportsKeys, ...instanceKeys];
  const memoryOptions = collectMemoryOptions(entries);
  const capabilityOptions = [];
  for (const key of presentKeys(entries, FONT_CAPABILITY_KEYS)) {
    capabilityOptions.push({ source: `options.${key}`, value: entries[key] });
  }
  if (sourceKeys.length === 0) {
    if (memoryOptions.length > 0 || capabilityOptions.length > 0) {
      throw authorityError(
        'font-shaper authority injection provided memory/capabilities without font exports',
        FONT_AUTHORITY_ERROR.INVALID_SOURCE,
        { reason: 'memory-without-exports' },
      );
    }
    return { kind: 'none' };
  }
  // Aliases that normalize to the same exports table and shared memory are one
  // binding (hosts such as wx-air-boot forward both an Instance and its
  // `.exports`); differing exports objects fail closed.
  const explicitCore = coreKeys.length > 0;
  const bindings = [];
  for (const key of sourceKeys) {
    bindings.push(extractBinding(entries[key], key, explicitCore));
  }
  for (let i = 1; i < bindings.length; i += 1) {
    if (bindings[i].exportsObj !== bindings[0].exportsObj) {
      throw authorityError(
        `font-shaper authority options provide conflicting exports bindings (${bindings.map((b) => b.source).join(', ')})`,
        FONT_AUTHORITY_ERROR.INJECTION_CONFLICT,
        { conflict: bindings.map((b) => b.source).slice() },
      );
    }
  }
  return {
    kind: 'binding',
    bindings,
    memoryOptions,
    capabilityOptions,
  };
}

function validateMemoryValue(memory, source) {
  if (!isObjectLike(memory)) {
    throw authorityError(
      `font-shaper authority memory from ${source} must be a WebAssembly memory-like object`,
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { source, reason: 'not-object' },
    );
  }
  if (ArrayBuffer.isView(memory) || isArrayBufferLike(memory)) {
    throw authorityError(
      `font-shaper authority memory from ${source} must be a memory object exposing .buffer, not a bare buffer/view`,
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { source, reason: 'not-memory' },
    );
  }
  const res = readProp(memory, 'buffer');
  if (!res.ok) {
    throw authorityError(
      `font-shaper authority memory.buffer getter from ${source} threw: ${errorText(res.error)}`,
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { source, reason: 'buffer-getter', cause: res.error },
    );
  }
  if (!isArrayBufferLike(res.value) || res.value.byteLength <= 0) {
    throw authorityError(
      `font-shaper authority memory.buffer from ${source} must be a non-empty ArrayBuffer`,
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { source, reason: 'invalid-buffer' },
    );
  }
  return memory;
}

function validateCapabilityMaskValue(raw, source) {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_U32) {
    throw authorityError(
      `font-shaper authority ${source} returned an invalid air_core capability mask: ${String(raw)}`,
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      { source, reason: 'not-u32', actual: raw },
    );
  }
  const mask = raw >>> 0;
  if ((mask & AIR_CORE_CAPABILITY.RESERVED) !== 0) {
    throw authorityError(
      `font-shaper authority ${source} sets reserved air_core capability bit 0 (mask ${mask})`,
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      { source, mask, reason: 'reserved-bit-set' },
    );
  }
  const unknownBits = ((mask & ~AIR_CORE_KNOWN_CAPABILITIES) >>> 0);
  if (unknownBits !== 0) {
    throw authorityError(
      `font-shaper authority ${source} carries unknown air_core capability bits ${unknownBits} (mask ${mask})`,
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      { source, mask, reason: 'unknown-bits', unknownBits },
    );
  }
  return mask;
}

function requireFontCapability(mask, source) {
  if ((mask & AIR_CORE_CAPABILITY.FONT) === 0) {
    throw authorityError(
      `font-shaper authority ${source} does not advertise the font namespace capability (mask ${mask}, need bit ${AIR_CORE_CAPABILITY.FONT})`,
      FONT_AUTHORITY_ERROR.CAPABILITY_MISSING,
      {
        source,
        mask,
        namespace: FONT_AUTHORITY_NAMESPACE,
        requiredBit: AIR_CORE_CAPABILITY.FONT,
      },
    );
  }
}

function extractCapabilityMask(raw, source) {
  if (typeof raw === 'number') return raw;
  if (isObjectLike(raw)) {
    const maskRes = readProp(raw, 'mask');
    if (!maskRes.ok) {
      throw authorityError(
        `font-shaper authority ${source}.mask getter threw: ${errorText(maskRes.error)}`,
        FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
        { source, cause: maskRes.error },
      );
    }
    if (typeof maskRes.value === 'number') return maskRes.value;
  }
  return raw;
}

function readExportFunctions(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    throw authorityError(
      'font-shaper authority exports must be a wasm exports object',
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { type: typeof exportsObj },
    );
  }
  const fns = {};
  const missing = [];
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) {
    const res = readProp(exportsObj, name);
    if (!res.ok) {
      throw authorityError(
        `font-shaper authority exports.${name} getter threw: ${errorText(res.error)}`,
        FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
        { exportName: name, cause: res.error },
      );
    }
    if (typeof res.value !== 'function') missing.push(name);
    else fns[name] = res.value;
  }
  if (missing.length > 0) {
    throw authorityError(
      `font-shaper wasm is missing required fs_* exports: ${missing.join(', ')}`,
      FONT_AUTHORITY_ERROR.MISSING_EXPORTS,
      { missing },
    );
  }
  return fns;
}

function exportsHaveCoreNamespaces(exportsObj) {
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw authorityError(
      `font-shaper authority export keys could not be read: ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  return keys.some((key) => OTHER_CORE_PREFIXES.some((prefix) => key.startsWith(prefix)));
}

function validateUnifiedCoreSurface(exportsObj, explicitCore, wrapperCapabilities) {
  const abiRes = readProp(exportsObj, 'air_core_abi_version');
  if (!abiRes.ok) {
    throw authorityError(
      `font-shaper authority exports.air_core_abi_version getter threw: ${errorText(abiRes.error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_abi_version', cause: abiRes.error },
    );
  }
  const capsRes = readProp(exportsObj, 'air_core_capabilities');
  if (!capsRes.ok) {
    throw authorityError(
      `font-shaper authority exports.air_core_capabilities getter threw: ${errorText(capsRes.error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { exportName: 'air_core_capabilities', cause: capsRes.error },
    );
  }
  const abiFn = abiRes.value;
  const capsFn = capsRes.value;
  const probePresent = abiFn !== undefined || capsFn !== undefined;
  const wrapperList = Array.isArray(wrapperCapabilities) ? wrapperCapabilities : [];
  const unifiedCore = explicitCore || probePresent || wrapperList.length > 0 || exportsHaveCoreNamespaces(exportsObj);
  if (!unifiedCore) {
    return { unifiedCore: false, coreAbiVersion: null, capabilities: null };
  }
  const missingProbes = [];
  if (typeof abiFn !== 'function') missingProbes.push('air_core_abi_version');
  if (typeof capsFn !== 'function') missingProbes.push('air_core_capabilities');
  if (missingProbes.length > 0) {
    throw authorityError(
      `font-shaper unified-core exports are missing ${missingProbes.join(', ')}`,
      FONT_AUTHORITY_ERROR.CORE_PROBES_MISSING,
      { missing: missingProbes, explicitCore: Boolean(explicitCore) },
    );
  }
  let coreAbi;
  try {
    coreAbi = abiFn.call(exportsObj);
  } catch (error) {
    throw authorityError(
      `font-shaper authority air_core_abi_version() threw: ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_abi_version', cause: error },
    );
  }
  if (typeof coreAbi !== 'number' || !Number.isInteger(coreAbi) || coreAbi !== AIR_CORE_ABI_VERSION) {
    throw authorityError(
      `font-shaper authority core ABI version ${String(coreAbi)} is unsupported (expected ${AIR_CORE_ABI_VERSION})`,
      FONT_AUTHORITY_ERROR.CORE_ABI_VERSION_MISMATCH,
      { abiVersion: coreAbi, expected: AIR_CORE_ABI_VERSION },
    );
  }
  let rawMask;
  try {
    rawMask = capsFn.call(exportsObj);
  } catch (error) {
    throw authorityError(
      `font-shaper authority air_core_capabilities() threw: ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.CORE_PROBE_FAILED,
      { probe: 'air_core_capabilities', cause: error },
    );
  }
  const exportMask = validateCapabilityMaskValue(rawMask, 'air_core_capabilities');
  requireFontCapability(exportMask, 'air_core_capabilities');
  let wrapperMask = null;
  let wrapperSource = null;
  for (const entry of wrapperList) {
    const raw = extractCapabilityMask(entry.value, entry.source);
    const mask = validateCapabilityMaskValue(raw, entry.source);
    requireFontCapability(mask, entry.source);
    if (wrapperMask === null) {
      wrapperMask = mask;
      wrapperSource = entry.source;
    } else if (wrapperMask !== mask) {
      throw authorityError(
        `font-shaper authority injected capability masks disagree (${wrapperSource} mask ${wrapperMask} vs ${entry.source} mask ${mask})`,
        FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
        { expected: wrapperMask, actual: mask, sources: [wrapperSource, entry.source] },
      );
    }
  }
  if (wrapperMask !== null && wrapperMask !== exportMask) {
    throw authorityError(
      `font-shaper authority injected capability mask ${wrapperMask} from ${wrapperSource} disagrees with air_core_capabilities() mask ${exportMask}`,
      FONT_AUTHORITY_ERROR.CAPABILITIES_INVALID,
      { expected: exportMask, actual: wrapperMask, source: wrapperSource },
    );
  }
  return { unifiedCore: true, coreAbiVersion: coreAbi, capabilities: exportMask };
}

function withResolvedMemory(exportsObj, memory) {
  if (!memory) return exportsObj;
  const existing = readProp(exportsObj, 'memory');
  if (existing.ok && existing.value === memory) return exportsObj;
  const bound = {};
  let keys;
  try {
    keys = Object.keys(exportsObj);
  } catch (error) {
    throw authorityError(
      `font-shaper authority exports keys could not be read: ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
      { cause: error },
    );
  }
  for (const key of keys) {
    const res = readProp(exportsObj, key);
    if (!res.ok) {
      throw authorityError(
        `font-shaper authority exports.${key} getter threw while binding memory: ${errorText(res.error)}`,
        FONT_AUTHORITY_ERROR.INVALID_EXPORTS,
        { exportName: key, cause: res.error },
      );
    }
    bound[key] = res.value;
  }
  bound.memory = memory;
  return bound;
}

function buildAuthoritySpec(classified) {
  if (!classified || classified.kind !== 'binding') {
    throw authorityError(
      'font-shaper authority source is required (injected fs_* exports + shared memory)',
      FONT_AUTHORITY_ERROR.INVALID_SOURCE,
    );
  }
  const bindings = classified.bindings;
  const primaryExports = bindings[0].exportsObj;
  const fns = readExportFunctions(primaryExports);
  const memoryCandidates = [];
  for (const binding of bindings) {
    const memorySource = binding.wrapper ? `${binding.source}.exports.memory` : `${binding.source}.memory`;
    const memRes = readProp(binding.exportsObj, 'memory');
    if (!memRes.ok) {
      throw authorityError(
        `font-shaper authority exports.memory getter threw: ${errorText(memRes.error)}`,
        FONT_AUTHORITY_ERROR.MEMORY_INVALID,
        { source: memorySource, reason: 'exports-memory-getter', cause: memRes.error },
      );
    }
    if (present(memRes.value)) {
      memoryCandidates.push({ source: memorySource, value: memRes.value });
    }
    if (binding.wrapperMemory !== undefined) {
      memoryCandidates.push({ source: `${binding.source}.memory`, value: binding.wrapperMemory });
    }
  }
  for (const entry of classified.memoryOptions) memoryCandidates.push(entry);
  const seenMemory = new Set();
  const validatedMemories = [];
  for (const candidate of memoryCandidates) {
    if (isObjectLike(candidate.value) && seenMemory.has(candidate.value)) continue;
    if (isObjectLike(candidate.value)) seenMemory.add(candidate.value);
    validateMemoryValue(candidate.value, candidate.source);
    if (validatedMemories.length === 0) {
      validatedMemories.push(candidate);
    } else if (validatedMemories[0].value !== candidate.value) {
      throw authorityError(
        `font-shaper authority rejected conflicting shared memories (${validatedMemories[0].source} vs ${candidate.source})`,
        FONT_AUTHORITY_ERROR.MEMORY_MISMATCH,
        { sources: [validatedMemories[0].source, candidate.source], reason: 'conflicting-memory' },
      );
    }
  }
  if (validatedMemories.length === 0) {
    throw authorityError(
      'font-shaper authority requires a shared memory (exports.memory or injected memory)',
      FONT_AUTHORITY_ERROR.MEMORY_INVALID,
      { reason: 'missing' },
    );
  }
  const memory = validatedMemories[0].value;
  const wrapperCapabilities = [];
  for (const binding of bindings) {
    for (const cap of binding.wrapperCapabilities) wrapperCapabilities.push(cap);
  }
  for (const cap of classified.capabilityOptions) wrapperCapabilities.push(cap);
  const core = validateUnifiedCoreSurface(primaryExports, bindings[0].explicitCore, wrapperCapabilities);
  const boundExports = withResolvedMemory(primaryExports, memory);
  return {
    [SPEC_TOKEN]: true,
    fns,
    exportsObj: boundExports,
    memory,
    mode: core.unifiedCore ? 'unified-core' : 'standalone',
    coreAbiVersion: core.coreAbiVersion,
    capabilities: core.capabilities,
  };
}

// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

function normalizeCodePoint(value) {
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

function requireCodePoint(value, label) {
  const cp = normalizeCodePoint(value);
  if (cp < 0) {
    throw authorityError(
      `font-shaper authority invalid codePoint for ${label}: ${String(value)}`,
      FONT_AUTHORITY_ERROR.INVALID_CODE_POINT,
      { label, value },
    );
  }
  return cp;
}

function collectCodePoints(input, label) {
  const cps = [];
  if (typeof input === 'string') {
    for (const ch of input) cps.push(ch.codePointAt(0));
    return cps;
  }
  if (input !== null && input !== undefined && typeof input[Symbol.iterator] === 'function') {
    for (const item of input) cps.push(requireCodePoint(item, label));
    return cps;
  }
  throw authorityError(
    `font-shaper authority ${label} requires an iterable or string of code points`,
    FONT_AUTHORITY_ERROR.INVALID_CODE_POINT,
    { label },
  );
}

function toByteView(value, label) {
  const isBytes = value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
  if (!isBytes) {
    throw authorityError(
      `font-shaper authority ${label} must be a Uint8Array, ArrayBuffer, or ArrayBufferView`,
      FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES,
      { label, type: typeof value },
    );
  }
  // Snapshot before any native call: the source may alias the injected shared
  // memory buffer, which fs_input_ensure_capacity may grow (detaching views).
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
    throw authorityError(
      `font-shaper authority ${label} could not be copied (detached or unreadable buffer): ${errorText(error)}`,
      FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES,
      { label, reason: 'unreadable-buffer', cause: error },
    );
  }
}

function shapingReasonForCode(code) {
  if (code === FONT_AUTHORITY_SHAPING_OK) return 'ok';
  if (code === FONT_AUTHORITY_SHAPING_UNSUPPORTED_LIGATURE) return 'unsupported-ligature';
  if (code === FONT_AUTHORITY_SHAPING_UNSUPPORTED_CONTEXTUAL) return 'unsupported-contextual';
  return 'unknown';
}

function parseReasonForCode(code) {
  return PARSE_ERROR_REASONS[code] || 'unknown';
}

const AUTHORITIES = new WeakSet();

// The font namespace has no session handle: fs_parse_face replaces the single
// process-global engine state for every wrapper around one memory. Coordinate
// authority instances through a ledger keyed by the injected memory so another
// authority's parse invalidates prior owners instead of silently mixing one
// authority's fontSizePx with another face's native px metrics.
const ENGINE_LEDGERS = new WeakMap();

function engineLedgerFor(memory) {
  let ledger = ENGINE_LEDGERS.get(memory);
  if (!ledger) {
    ledger = {
      epoch: 0,
      owner: null,
      faceReady: false,
      faceIndex: null,
      fontSizePx: null,
      fontHash: null,
    };
    ENGINE_LEDGERS.set(memory, ledger);
  }
  return ledger;
}

function nativeMetricsMatch(expected, actual) {
  return expected.fontHash === actual.fontHash
    && expected.unitsPerEm === actual.unitsPerEm
    && expected.ascenderRaw === actual.ascenderRaw
    && expected.descenderRaw === actual.descenderRaw
    && expected.lineHeightPx === actual.lineHeightPx;
}

export class FontShaperAuthority {
  constructor(optionsOrSpec) {
    let spec;
    if (optionsOrSpec && typeof optionsOrSpec === 'object' && optionsOrSpec[SPEC_TOKEN] === true) {
      spec = optionsOrSpec;
    } else {
      spec = buildAuthoritySpec(classifyAuthorityOptions(optionsOrSpec));
    }
    this._fns = spec.fns;
    this._exports = spec.exportsObj;
    this._memory = spec.memory;
    this._ledger = engineLedgerFor(spec.memory);
    this._mode = spec.mode;
    this._coreAbiVersion = spec.coreAbiVersion;
    this._capabilities = spec.capabilities;
    this._hasFace = false;
    this._faceIndex = null;
    this._fontSizePx = null;
    this._engineEpoch = null;
    this._nativeSnapshot = null;
    this._disposed = false;
    AUTHORITIES.add(this);
  }

  get exports() { return this._exports; }

  get memory() { return this._memory; }

  get mode() { return this._mode; }

  get coreAbiVersion() { return this._coreAbiVersion; }

  get capabilities() { return this._capabilities; }

  get disposed() { return this._disposed; }

  get hasFace() { return this._hasFace; }

  get faceIndex() { return this._faceIndex; }

  get fontSizePx() { return this._fontSizePx; }

  _assertAlive() {
    if (this._disposed) {
      throw authorityError('font-shaper authority has been disposed', FONT_AUTHORITY_ERROR.DISPOSED);
    }
  }

  _assertFace(operation) {
    this._assertAlive();
    if (!this._hasFace) {
      throw authorityError(
        `font-shaper authority has no parsed face; call parseFace(fontBytes, options) before ${operation}`,
        FONT_AUTHORITY_ERROR.NO_FACE,
        { operation },
      );
    }
    const ledger = this._ledger;
    if (ledger.owner !== this || ledger.epoch !== this._engineEpoch || ledger.faceReady !== true) {
      const ownFaceIndex = this._faceIndex;
      const ownFontSizePx = this._fontSizePx;
      const expectedEpoch = this._engineEpoch;
      const actualEpoch = ledger.epoch;
      const ownerChanged = ledger.owner !== this;
      this._invalidateFace();
      throw authorityError(
        `font-shaper authority shared font engine state was replaced before ${operation}; call parseFace(fontBytes, options) to take ownership again`,
        FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT,
        {
          operation,
          reason: ownerChanged ? 'shared-engine-owner-changed' : 'shared-engine-claim-lost',
          expectedEpoch,
          actualEpoch,
          faceIndex: ownFaceIndex,
          fontSizePx: ownFontSizePx,
        },
      );
    }
    let actual;
    try {
      actual = this._readNativeMetrics(false);
    } catch (error) {
      this._invalidateFace();
      throw error;
    }
    const snapshot = this._nativeSnapshot;
    if (!snapshot || !nativeMetricsMatch(snapshot, actual)) {
      const ownFaceIndex = this._faceIndex;
      const ownFontSizePx = this._fontSizePx;
      this._invalidateFace();
      throw authorityError(
        `font-shaper authority native font engine state no longer matches the parsed face before ${operation}; call parseFace(fontBytes, options) again`,
        FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT,
        {
          operation,
          reason: 'native-state-changed',
          faceIndex: ownFaceIndex,
          fontSizePx: ownFontSizePx,
          expected: snapshot ? { ...snapshot } : null,
          actual: { ...actual },
        },
      );
    }
    return actual;
  }

  _clearFace() {
    this._hasFace = false;
    this._faceIndex = null;
    this._fontSizePx = null;
    this._engineEpoch = null;
    this._nativeSnapshot = null;
  }

  _claimEngine(faceIndex, fontSizePx) {
    const ledger = this._ledger;
    ledger.epoch += 1;
    ledger.owner = this;
    ledger.faceReady = false;
    ledger.faceIndex = faceIndex;
    ledger.fontSizePx = fontSizePx;
    ledger.fontHash = null;
    this._engineEpoch = ledger.epoch;
    return ledger;
  }

  _releaseEngineClaim() {
    const ledger = this._ledger;
    if (!ledger) return;
    if (ledger.owner === this && ledger.epoch === this._engineEpoch) {
      ledger.epoch += 1;
      ledger.owner = null;
      ledger.faceReady = false;
      ledger.faceIndex = null;
      ledger.fontSizePx = null;
      ledger.fontHash = null;
    }
  }

  _invalidateFace() {
    this._releaseEngineClaim();
    this._clearFace();
  }

  _call(exportName, ...args) {
    const fn = this._fns[exportName];
    try {
      return fn.call(this._exports, ...args);
    } catch (error) {
      throw authorityError(
        `font-shaper authority export ${exportName} threw: ${errorText(error)}`,
        FONT_AUTHORITY_ERROR.NATIVE_CALL_FAILED,
        { exportName, cause: error },
      );
    }
  }

  _u32Result(value, exportName, { signed = false } = {}) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < -0x80000000 || value > MAX_U32) {
      throw authorityError(
        `font-shaper authority export ${exportName} returned a non-integer value: ${String(value)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName, actual: value, reason: 'not-integer' },
      );
    }
    if (!signed && value < 0) {
      throw authorityError(
        `font-shaper authority export ${exportName} returned a negative value: ${String(value)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName, actual: value, reason: 'negative' },
      );
    }
    return value >>> 0;
  }

  _i32Result(value, exportName) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
      throw authorityError(
        `font-shaper authority export ${exportName} returned a non-integer value: ${String(value)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName, actual: value, reason: 'not-integer' },
      );
    }
    return value;
  }

  _f32Result(value, exportName) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw authorityError(
        `font-shaper authority export ${exportName} returned a non-finite number: ${String(value)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName, actual: value, reason: 'not-finite' },
      );
    }
    return value;
  }

  _readNativeMetrics(requireFace = true) {
    const unitsPerEm = this._u32Result(this._call('fs_units_per_em'), 'fs_units_per_em');
    if (requireFace && unitsPerEm === 0) {
      throw authorityError(
        'font-shaper authority fs_units_per_em() returned 0 for a parsed face',
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName: 'fs_units_per_em', actual: 0, reason: 'zero-units-per-em' },
      );
    }
    const fontHash = this._u32Result(this._call('fs_font_hash'), 'fs_font_hash', { signed: true });
    const ascenderRaw = this._f32Result(this._call('fs_ascender_px'), 'fs_ascender_px');
    const descenderRaw = this._f32Result(this._call('fs_descender_px'), 'fs_descender_px');
    const lineHeightPx = this._f32Result(this._call('fs_line_height_px'), 'fs_line_height_px');
    return { unitsPerEm, fontHash, ascenderRaw, descenderRaw, lineHeightPx };
  }

  _readMemoryBuffer() {
    const res = readProp(this._memory, 'buffer');
    if (!res.ok) {
      throw authorityError(
        `font-shaper authority memory.buffer getter threw: ${errorText(res.error)}`,
        FONT_AUTHORITY_ERROR.MEMORY_INVALID,
        { reason: 'buffer-getter', cause: res.error },
      );
    }
    if (!isArrayBufferLike(res.value) || res.value.byteLength <= 0) {
      throw authorityError(
        'font-shaper authority memory.buffer is not a non-empty ArrayBuffer',
        FONT_AUTHORITY_ERROR.MEMORY_INVALID,
        { reason: 'invalid-buffer' },
      );
    }
    return res.value;
  }

  _stageBytes(bytes) {
    const n = bytes.byteLength;
    if (!Number.isInteger(n) || n <= 0 || n > MAX_U32) {
      throw authorityError(
        `font-shaper authority fontBytes length ${String(n)} is invalid`,
        FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES,
        { length: n },
      );
    }
    const ensurePtr = this._u32Result(this._call('fs_input_ensure_capacity', n), 'fs_input_ensure_capacity');
    const capacity = this._u32Result(this._call('fs_input_capacity'), 'fs_input_capacity');
    if (capacity < n) {
      throw authorityError(
        `font-shaper authority input capacity ${capacity} < requested ${n} bytes after fs_input_ensure_capacity`,
        FONT_AUTHORITY_ERROR.INPUT_CAPACITY,
        { requested: n, capacity, exportName: 'fs_input_capacity' },
      );
    }
    const ptr = this._u32Result(this._call('fs_input_ptr'), 'fs_input_ptr');
    if (ptr !== ensurePtr) {
      throw authorityError(
        `font-shaper authority fs_input_ensure_capacity returned pointer 0x${ensurePtr.toString(16)} but fs_input_ptr() reports 0x${ptr.toString(16)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName: 'fs_input_ensure_capacity', ensurePtr, inputPtr: ptr, reason: 'pointer-mismatch' },
      );
    }
    const buffer = this._readMemoryBuffer();
    if (ptr > buffer.byteLength || n > buffer.byteLength - ptr) {
      throw authorityError(
        `font-shaper authority input range [${ptr}, ${ptr + n}) exceeds memory byteLength ${buffer.byteLength}`,
        FONT_AUTHORITY_ERROR.INPUT_OUT_OF_RANGE,
        { pointer: ptr, length: n, memoryBytes: buffer.byteLength },
      );
    }
    new Uint8Array(buffer, ptr, n).set(bytes);
  }

  _stageCodePoints(cps) {
    const count = cps.length;
    if (count === 0) return;
    const byteLength = count * 4;
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > MAX_U32) {
      throw authorityError(
        `font-shaper authority code point staging length ${String(byteLength)} is invalid`,
        FONT_AUTHORITY_ERROR.INVALID_CODE_POINT,
        { count, byteLength },
      );
    }
    const ensurePtr = this._u32Result(this._call('fs_input_ensure_capacity', byteLength), 'fs_input_ensure_capacity');
    const capacity = this._u32Result(this._call('fs_input_capacity'), 'fs_input_capacity');
    if (capacity < byteLength) {
      throw authorityError(
        `font-shaper authority input capacity ${capacity} < requested ${byteLength} bytes for ${count} code points`,
        FONT_AUTHORITY_ERROR.INPUT_CAPACITY,
        { requested: byteLength, capacity, count },
      );
    }
    const ptr = this._u32Result(this._call('fs_input_ptr'), 'fs_input_ptr');
    if (ptr !== ensurePtr) {
      throw authorityError(
        `font-shaper authority fs_input_ensure_capacity returned pointer 0x${ensurePtr.toString(16)} but fs_input_ptr() reports 0x${ptr.toString(16)}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName: 'fs_input_ensure_capacity', ensurePtr, inputPtr: ptr, reason: 'pointer-mismatch' },
      );
    }
    const buffer = this._readMemoryBuffer();
    if (ptr > buffer.byteLength || byteLength > buffer.byteLength - ptr) {
      throw authorityError(
        `font-shaper authority code point range [${ptr}, ${ptr + byteLength}) exceeds memory byteLength ${buffer.byteLength}`,
        FONT_AUTHORITY_ERROR.INPUT_OUT_OF_RANGE,
        { pointer: ptr, length: byteLength, memoryBytes: buffer.byteLength },
      );
    }
    const dv = new DataView(buffer, ptr, byteLength);
    for (let i = 0; i < count; i += 1) dv.setUint32(i * 4, cps[i], true);
  }

  _readOutputFloats(count, exportName) {
    if (count === 0) return new Float32Array(0);
    const ptr = this._u32Result(this._call('fs_output_ptr'), 'fs_output_ptr');
    const buffer = this._readMemoryBuffer();
    const byteLength = count * 4;
    if (ptr > buffer.byteLength || byteLength > buffer.byteLength - ptr) {
      throw authorityError(
        `font-shaper authority output range [${ptr}, ${ptr + byteLength}) exceeds memory byteLength ${buffer.byteLength}`,
        FONT_AUTHORITY_ERROR.OUTPUT_OUT_OF_RANGE,
        { pointer: ptr, length: byteLength, memoryBytes: buffer.byteLength, exportName },
      );
    }
    const dv = new DataView(buffer, ptr, byteLength);
    const values = new Float32Array(count);
    for (let i = 0; i < count; i += 1) {
      const value = dv.getFloat32(i * 4, true);
      if (!Number.isFinite(value)) {
        throw authorityError(
          `font-shaper authority ${exportName} produced non-finite output at index ${i}: ${String(value)}`,
          FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
          { exportName, index: i, actual: value, reason: 'non-finite-output' },
        );
      }
      values[i] = value;
    }
    return values;
  }

  parseFace(fontBytesOrSpec, optionsOrSize = {}) {
    this._assertAlive();
    let bytesInput = fontBytesOrSpec;
    let optsInput = optionsOrSize;
    if (isObjectLike(fontBytesOrSpec) && !isByteSource(fontBytesOrSpec)) {
      const spec = fontBytesOrSpec;
      const bytesRes = readProp(spec, 'bytes');
      const fontBytesRes = readProp(spec, 'fontBytes');
      const dataRes = readProp(spec, 'data');
      for (const [label, res] of [['bytes', bytesRes], ['fontBytes', fontBytesRes], ['data', dataRes]]) {
        if (!res.ok) {
          throw authorityError(
            `font-shaper authority parseFace options.${label} getter threw: ${errorText(res.error)}`,
            FONT_AUTHORITY_ERROR.INVALID_OPTIONS,
            { key: label, cause: res.error },
          );
        }
      }
      bytesInput = bytesRes.value !== undefined
        ? bytesRes.value
        : (fontBytesRes.value !== undefined ? fontBytesRes.value : dataRes.value);
      optsInput = spec;
    }
    if (!isByteSource(bytesInput)) {
      throw authorityError(
        'font-shaper authority parseFace requires font bytes (Uint8Array, ArrayBuffer, or ArrayBufferView)',
        FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES,
        { type: typeof bytesInput },
      );
    }
    const bytes = toByteView(bytesInput, 'fontBytes');
    if (bytes.byteLength === 0) {
      throw authorityError(
        'font-shaper authority parseFace fontBytes must not be empty',
        FONT_AUTHORITY_ERROR.INVALID_FONT_BYTES,
        { length: 0 },
      );
    }
    let opts;
    if (typeof optsInput === 'number') opts = { fontSizePx: optsInput };
    else if (isObjectLike(optsInput)) opts = optsInput;
    else opts = {};
    const faceIndexRes = readProp(opts, 'faceIndex');
    const sizeRes = readProp(opts, 'fontSizePx');
    const altSizeRes = readProp(opts, 'sizePx');
    if (!faceIndexRes.ok || !sizeRes.ok || !altSizeRes.ok) {
      const bad = !faceIndexRes.ok ? ['faceIndex', faceIndexRes.error] : (!sizeRes.ok ? ['fontSizePx', sizeRes.error] : ['sizePx', altSizeRes.error]);
      throw authorityError(
        `font-shaper authority parseFace options.${bad[0]} getter threw: ${errorText(bad[1])}`,
        FONT_AUTHORITY_ERROR.INVALID_OPTIONS,
        { key: bad[0], cause: bad[1] },
      );
    }
    const faceIndex = faceIndexRes.value !== undefined ? Number(faceIndexRes.value) : 0;
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > MAX_U32) {
      throw authorityError(
        `font-shaper authority faceIndex must be a uint32 integer, got ${String(faceIndexRes.value)}`,
        FONT_AUTHORITY_ERROR.INVALID_FACE_INDEX,
        { faceIndex: faceIndexRes.value },
      );
    }
    const rawSize = sizeRes.value !== undefined ? sizeRes.value : (altSizeRes.value !== undefined ? altSizeRes.value : 16);
    const fontSizePx = Number(rawSize);
    if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) {
      throw authorityError(
        `font-shaper authority fontSizePx must be a positive finite number, got ${String(rawSize)}`,
        FONT_AUTHORITY_ERROR.INVALID_FONT_SIZE,
        { fontSizePx: rawSize },
      );
    }
    this._clearFace();
    const ledger = this._claimEngine(faceIndex >>> 0, fontSizePx);
    try {
      this._stageBytes(bytes);
      const rc = this._i32Result(this._call('fs_parse_face', faceIndex >>> 0, fontSizePx), 'fs_parse_face');
      if (rc !== 0) {
        throw authorityError(
          `font-shaper authority fs_parse_face failed with native error code ${rc} (${parseReasonForCode(rc)})`,
          FONT_AUTHORITY_ERROR.FACE_PARSE_FAILED,
          {
            nativeCode: rc,
            parseErrorCode: rc,
            reason: parseReasonForCode(rc),
            faceIndex: faceIndex >>> 0,
            fontSizePx,
          },
        );
      }
      const native = this._readNativeMetrics();
      this._nativeSnapshot = Object.freeze({ ...native });
      this._hasFace = true;
      this._faceIndex = faceIndex >>> 0;
      this._fontSizePx = fontSizePx;
      ledger.faceReady = true;
      ledger.faceIndex = faceIndex >>> 0;
      ledger.fontSizePx = fontSizePx;
      ledger.fontHash = native.fontHash;
      return this._metricsFromNative(native);
    } catch (error) {
      this._invalidateFace();
      throw error;
    }
  }

  unitsPerEm() {
    return this._assertFace('unitsPerEm').unitsPerEm;
  }

  fontHash() {
    return this._assertFace('fontHash').fontHash;
  }

  ascenderPx() {
    return Math.abs(this._assertFace('ascenderPx').ascenderRaw);
  }

  descenderPx() {
    return Math.abs(this._assertFace('descenderPx').descenderRaw);
  }

  descenderPxSigned() {
    return this._assertFace('descenderPxSigned').descenderRaw;
  }

  lineHeightPx() {
    return this._assertFace('lineHeightPx').lineHeightPx;
  }

  ascender() {
    return this.ascenderPx();
  }

  descender() {
    return this.descenderPx();
  }

  lineHeight() {
    return this.lineHeightPx();
  }

  getAdvance(codePoint) {
    this._assertFace('getAdvance');
    const cp = requireCodePoint(codePoint, 'getAdvance');
    return this._f32Result(this._call('fs_advance_of', cp >>> 0), 'fs_advance_of');
  }

  advanceOf(codePoint) {
    return this.getAdvance(codePoint);
  }

  advance(codePoint) {
    return this.getAdvance(codePoint);
  }

  getKern(leftCodePoint, rightCodePoint) {
    this._assertFace('getKern');
    const left = requireCodePoint(leftCodePoint, 'getKern left');
    const right = requireCodePoint(rightCodePoint, 'getKern right');
    return this._f32Result(this._call('fs_kern_of', left >>> 0, right >>> 0), 'fs_kern_of');
  }

  kernOf(leftCodePoint, rightCodePoint) {
    return this.getKern(leftCodePoint, rightCodePoint);
  }

  kern(leftCodePoint, rightCodePoint) {
    return this.getKern(leftCodePoint, rightCodePoint);
  }

  getAdvances(codePoints, maybeOut) {
    this._assertFace('getAdvances');
    if (maybeOut !== undefined && !(maybeOut instanceof Float32Array)) {
      throw authorityError(
        'font-shaper authority getAdvances output must be a Float32Array when provided',
        FONT_AUTHORITY_ERROR.INVALID_OUTPUT,
        { type: typeof maybeOut },
      );
    }
    const cps = collectCodePoints(codePoints, 'getAdvances');
    const count = cps.length;
    if (maybeOut instanceof Float32Array && maybeOut.length < count) {
      throw authorityError(
        `font-shaper authority getAdvances output length ${maybeOut.length} < ${count}`,
        FONT_AUTHORITY_ERROR.INVALID_OUTPUT,
        { expected: count, actual: maybeOut.length },
      );
    }
    if (maybeOut instanceof Float32Array) {
      const memoryBuffer = this._readMemoryBuffer();
      if (maybeOut.buffer === memoryBuffer) {
        throw authorityError(
          'font-shaper authority getAdvances output buffer must not alias the injected shared memory buffer; copy advances after the call instead',
          FONT_AUTHORITY_ERROR.INVALID_OUTPUT,
          { reason: 'memory-aliased-output', byteOffset: maybeOut.byteOffset, length: maybeOut.length },
        );
      }
    }
    if (count > 0) this._stageCodePoints(cps);
    const written = this._u32Result(this._call('fs_fill_advances', count >>> 0), 'fs_fill_advances');
    if (written !== count) {
      throw authorityError(
        `font-shaper authority fs_fill_advances wrote ${written} of ${count} advances`,
        FONT_AUTHORITY_ERROR.FILL_ADVANCES_FAILED,
        { expected: count, written, exportName: 'fs_fill_advances' },
      );
    }
    const values = this._readOutputFloats(count, 'fs_fill_advances');
    if (maybeOut instanceof Float32Array) {
      if (count > 0) {
        try {
          maybeOut.set(values, 0);
        } catch (error) {
          throw authorityError(
            `font-shaper authority getAdvances could not write into the supplied output buffer: ${errorText(error)}`,
            FONT_AUTHORITY_ERROR.INVALID_OUTPUT,
            { reason: 'output-write-failed', expected: count, cause: error },
          );
        }
      }
      return maybeOut;
    }
    return values;
  }

  fillAdvances(codePoints, maybeOut) {
    return this.getAdvances(codePoints, maybeOut);
  }

  glyphBBox(codePoint) {
    this._assertFace('glyphBBox');
    const cp = requireCodePoint(codePoint, 'glyphBBox');
    const status = this._i32Result(this._call('fs_glyph_bbox', cp >>> 0), 'fs_glyph_bbox');
    if (status !== FONT_AUTHORITY_GLYPH_BBOX_STATUS.OK) {
      if (status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_FACE) this._invalidateFace();
      if (status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_FACE
        || status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_GLYPH
        || status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_OUTLINE) {
        return {
          ok: false,
          code: status,
          status,
          reason: GLYPH_BBOX_REASONS[status],
          codePoint: cp,
          bbox: null,
          values: null,
        };
      }
      throw authorityError(
        `font-shaper authority fs_glyph_bbox() returned unexpected status ${status}`,
        FONT_AUTHORITY_ERROR.INVALID_NATIVE_RETURN,
        { exportName: 'fs_glyph_bbox', actual: status, reason: 'unexpected-status' },
      );
    }
    const values = this._readOutputFloats(4, 'fs_glyph_bbox');
    const [xMin, yMin, xMax, yMax] = values;
    return {
      ok: true,
      code: 0,
      status: 0,
      reason: 'ok',
      codePoint: cp,
      bbox: {
        xMin,
        yMin,
        xMax,
        yMax,
        width: xMax - xMin,
        height: yMax - yMin,
      },
      values,
    };
  }

  checkShaping(codePoints) {
    this._assertFace('checkShaping');
    const cps = collectCodePoints(codePoints, 'checkShaping');
    if (cps.length > 0) this._stageCodePoints(cps);
    const code = this._i32Result(this._call('fs_check_shaping', cps.length >>> 0), 'fs_check_shaping');
    return {
      code,
      ok: code === FONT_AUTHORITY_SHAPING_OK,
      reason: shapingReasonForCode(code),
      codePointCount: cps.length,
    };
  }

  getMetrics() {
    const native = this._assertFace('getMetrics');
    return this._metricsFromNative(native);
  }

  _metricsFromNative(native) {
    const {
      unitsPerEm,
      fontHash,
      ascenderRaw,
      descenderRaw: descenderSigned,
      lineHeightPx: lineHeightPxValue,
    } = native;
    const ascent = Math.abs(ascenderRaw);
    const descent = Math.abs(descenderSigned);
    const lineGap = lineHeightPxValue - (ascent + descent);
    const fontSizePx = this._fontSizePx;
    const scale = fontSizePx > 0 && unitsPerEm > 0 ? unitsPerEm / fontSizePx : 0;
    const ascenderUnits = scale ? Math.round(ascent * scale) : 0;
    const descenderUnits = scale ? Math.round(-descent * scale) : 0;
    const lineGapUnits = scale ? Math.round(lineGap * scale) : 0;
    return {
      unitsPerEm,
      fontHash,
      faceIndex: this._faceIndex,
      fontSizePx,
      sizePx: fontSizePx,
      ascent,
      descent,
      lineGap,
      ascentPx: ascent,
      descentPx: descent,
      lineGapPx: lineGap,
      ascenderPx: ascent,
      descenderPx: descent,
      descenderPxSigned: descenderSigned,
      lineHeightPx: lineHeightPxValue,
      lineHeight: lineHeightPxValue,
      ascenderUnits,
      descenderUnits,
      lineGapUnits,
      xHeight: null,
      hasXHeight: false,
      metricAlgoVersion: FONT_AUTHORITY_METRIC_ALGO_VERSION,
      source: 'font-shaper-authority',
    };
  }

  toFontAssetMetrics() {
    const native = this._assertFace('toFontAssetMetrics');
    const m = this._metricsFromNative(native);
    return {
      // FAF1 FontAsset header semantics (src/air-font/font-asset.mjs)
      unitsPerEm: m.unitsPerEm,
      fontSizePx: m.fontSizePx,
      ascent: m.ascent,
      descent: m.descent,
      lineGap: m.lineGap,
      xHeight: m.xHeight,
      hasXHeight: m.hasXHeight,
      faceIndex: m.faceIndex,
      fontHash: m.fontHash,
      advanceMode: 1,
      // FontAsset provider aliases (src/air-assembly/font-engine.mjs)
      sizePx: m.sizePx,
      ascentPx: m.ascentPx,
      descentPx: m.descentPx,
      lineGapPx: m.lineGapPx,
      ascenderPx: m.ascenderPx,
      descenderPx: m.descenderPx,
      descenderPxSigned: m.descenderPxSigned,
      lineHeightPx: m.lineHeightPx,
      lineHeight: m.lineHeight,
      ascenderUnits: m.ascenderUnits,
      descenderUnits: m.descenderUnits,
      lineGapUnits: m.lineGapUnits,
      metricAlgoVersion: m.metricAlgoVersion,
      source: m.source,
    };
  }

  toLegacyFontAssetMetrics() {
    return this.toFontAssetMetrics();
  }

  toMetricsProvider() {
    this._assertAlive();
    const authority = this;
    const requestedSizeOf = (face) => {
      if (!isObjectLike(face) || isByteSource(face)) return null;
      const sizeRes = readProp(face, 'sizePx');
      const fontSizeRes = readProp(face, 'fontSizePx');
      const fontSizeAltRes = readProp(face, 'fontSize');
      const raw = sizeRes.ok && sizeRes.value !== undefined
        ? sizeRes.value
        : (fontSizeRes.ok && fontSizeRes.value !== undefined
          ? fontSizeRes.value
          : (fontSizeAltRes.ok ? fontSizeAltRes.value : undefined));
      if (raw === undefined || raw === null) return null;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const assertRequestedSize = (face) => {
      if (!authority._hasFace) return;
      const requested = requestedSizeOf(face);
      if (requested !== null && Math.abs(requested - authority._fontSizePx) > 1e-9) {
        throw authorityError(
          `font-shaper authority is parsed at ${authority._fontSizePx}px but the provider was asked for ${requested}px; call parseFace with the requested fontSizePx`,
          FONT_AUTHORITY_ERROR.SIZE_MISMATCH,
          { parsedSizePx: authority._fontSizePx, requestedSizePx: requested },
        );
      }
    };
    return {
      hasKerning: true,
      getAdvance(faceOrCodePoint, maybeCodePoint) {
        if (arguments.length >= 2) {
          assertRequestedSize(faceOrCodePoint);
          return authority.getAdvance(maybeCodePoint);
        }
        return authority.getAdvance(faceOrCodePoint);
      },
      getKern(faceOrLeft, aOrRight, maybeRight) {
        if (arguments.length >= 3) {
          assertRequestedSize(faceOrLeft);
          return authority.getKern(aOrRight, maybeRight);
        }
        return authority.getKern(faceOrLeft, aOrRight);
      },
      getMetrics(face) {
        assertRequestedSize(face);
        return authority.getMetrics();
      },
    };
  }

  getCapabilities() {
    return Object.freeze({
      namespace: FONT_AUTHORITY_NAMESPACE,
      injected: true,
      mode: this._mode,
      unifiedCore: this._mode === 'unified-core',
      abiVersion: FONT_AUTHORITY_ABI_VERSION,
      metricAlgoVersion: FONT_AUTHORITY_METRIC_ALGO_VERSION,
      coreAbiVersion: this._coreAbiVersion,
      capabilities: this._capabilities,
      requiredExports: FONT_AUTHORITY_REQUIRED_EXPORTS,
      hasFace: this._hasFace,
      faceIndex: this._hasFace ? this._faceIndex : null,
      fontSizePx: this._hasFace ? this._fontSizePx : null,
      disposed: this._disposed,
    });
  }

  describe() {
    return this.getCapabilities();
  }

  dispose() {
    if (this._disposed) return false;
    this._disposed = true;
    this._invalidateFace();
    return true;
  }
}

export function isFontShaperAuthority(value) {
  return isObjectLike(value) && AUTHORITIES.has(value);
}

export function createFontShaperAuthority(options) {
  if (isFontShaperAuthority(options)) {
    if (options.disposed) {
      throw authorityError('font-shaper authority has been disposed', FONT_AUTHORITY_ERROR.DISPOSED);
    }
    return options;
  }
  if (options === undefined || options === null) {
    throw authorityError(
      'font-shaper authority source is required (injected fs_* exports + shared memory)',
      FONT_AUTHORITY_ERROR.INVALID_SOURCE,
    );
  }
  const classified = classifyAuthorityOptions(options);
  if (classified.kind === 'none') {
    throw authorityError(
      'font-shaper authority source is required (injected fs_* exports + shared memory)',
      FONT_AUTHORITY_ERROR.INVALID_SOURCE,
    );
  }
  return new FontShaperAuthority(buildAuthoritySpec(classified));
}

export function resolveFontShaperAuthority(options) {
  if (options === undefined || options === null) return null;
  if (isFontShaperAuthority(options)) {
    if (options.disposed) {
      throw authorityError('font-shaper authority has been disposed', FONT_AUTHORITY_ERROR.DISPOSED);
    }
    return options;
  }
  if (!isObjectLike(options)) {
    throw authorityError(
      `font-shaper authority options must be an object (received ${typeof options})`,
      FONT_AUTHORITY_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  const classified = classifyAuthorityOptions(options);
  if (classified.kind === 'none') return null;
  return new FontShaperAuthority(buildAuthoritySpec(classified));
}

export function validateFontShaperAuthorityExports(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    return { ok: false, missing: FONT_AUTHORITY_REQUIRED_EXPORTS.slice() };
  }
  const missing = [];
  const memRes = readProp(exportsObj, 'memory');
  let memoryOk = false;
  if (memRes.ok && isObjectLike(memRes.value) && !ArrayBuffer.isView(memRes.value) && !isArrayBufferLike(memRes.value)) {
    const bufferRes = readProp(memRes.value, 'buffer');
    memoryOk = bufferRes.ok && isArrayBufferLike(bufferRes.value) && bufferRes.value.byteLength > 0;
  }
  if (!memoryOk) missing.push('memory');
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) {
    const res = readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

export default createFontShaperAuthority;
