/**
 * Font metrics authority adapter for the unified persistent core (ADR-030).
 *
 * Stateful single-face authority over the font namespace (`fs_*`, 15 exports,
 * `crates/audit-core/ABI.md` §7). Binding classification/validation, input
 * staging, output reads and typed native-result checks are delegated to the
 * canonical `font-core-adapter.mjs` shared kernel (FONT_ADAPTER_INTERNALS);
 * This module keeps only the authority state machine (shared-engine ledger,
 * native metrics fingerprint, parse/query methods and FontAsset mapping).
 * M180: input staging is backed by the shared `audit-arena` Font slot (64-byte
 * aligned high-water capacity `>=` requested bytes, 64 MiB fail-closed cap);
 * capacity/null-pointer/pointer-equality checks live in the canonical adapter
 * staging kernel shared by every access profile.
 *
 * Routes every font-metrics query of the font namespace through
 * caller-injected wasm exports plus a single shared linear memory. The host
 * instantiates the unified core (or the standalone `audit_font_shaper.wasm`)
 * and injects its exports/memory; this module never instantiates wasm, never
 * touches the filesystem (browser / WeChat mini-game / Node safe, LF endings).
 *
 * Injected binding shapes, fail-closed validation, the memory-aliasing output
 * guard, the shared-engine ledger (`ENGINE_STATE_CONFLICT`) and the query
 * surface are documented in `font-core-adapter.mjs` and exercised by
 * `test/air-font/font-shaper-authority.test.mjs`.
 */

import {
  FONT_ADAPTER_INTERNALS as adapterCore,
  FONT_CORE_ABI_VERSION,
  FONT_CORE_ABI_VERSION_V4,
  FONT_CORE_CAPABILITY,
  FONT_CORE_SUPPORTED_ABI_VERSIONS,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_KNOWN_CAPABILITIES_V4,
  FONT_CORE_GLYPH_BBOX_STATUS,
  FONT_CORE_PARSE_STATUS,
  FONT_CORE_SHAPING,
} from './font-core-adapter.mjs';

const MAX_U32 = 0xffffffff;
const SPEC_TOKEN = Symbol('fontShaperAuthoritySpec');

// M273: re-export the canonical core adapter constants (core ABI v3 / caps 0x1ffe)
// instead of the stale v1 profile duplicated here before font-core-adapter accepted
// ABI 1|2|3 (M233 finding #3). M376: the adapter also accepts core ABI v4
// (caps 0x7ffe), re-exported here as AIR_CORE_ABI_VERSION_V4 /
// AIR_CORE_KNOWN_CAPABILITIES_V4.
export const AIR_CORE_ABI_VERSION = FONT_CORE_ABI_VERSION;
export const AIR_CORE_ABI_VERSION_V4 = FONT_CORE_ABI_VERSION_V4;
export const AIR_CORE_SUPPORTED_ABI_VERSIONS = FONT_CORE_SUPPORTED_ABI_VERSIONS;
export const AIR_CORE_CAPABILITY = FONT_CORE_CAPABILITY;
export const AIR_CORE_KNOWN_CAPABILITIES = FONT_CORE_KNOWN_CAPABILITIES;
export const AIR_CORE_KNOWN_CAPABILITIES_V4 = FONT_CORE_KNOWN_CAPABILITIES_V4;

export const FONT_AUTHORITY_ABI_VERSION = 1;
export const FONT_AUTHORITY_METRIC_ALGO_VERSION = 1;
export const FONT_AUTHORITY_NAMESPACE = 'font';

export const FONT_AUTHORITY_REQUIRED_FUNCTIONS = adapterCore.REQUIRED_FUNCTIONS;

export const FONT_AUTHORITY_REQUIRED_EXPORTS = adapterCore.REQUIRED_EXPORTS;

export const FONT_AUTHORITY_SHAPING_OK = FONT_CORE_SHAPING.OK;
export const FONT_AUTHORITY_SHAPING_UNSUPPORTED_LIGATURE = FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE;
export const FONT_AUTHORITY_SHAPING_UNSUPPORTED_CONTEXTUAL = FONT_CORE_SHAPING.UNSUPPORTED_CONTEXTUAL;

export const FONT_AUTHORITY_GLYPH_BBOX_STATUS = FONT_CORE_GLYPH_BBOX_STATUS;

export const FONT_AUTHORITY_PARSE_CODES = FONT_CORE_PARSE_STATUS;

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

const { errorText, isObjectLike, readProp, isByteSource } = adapterCore;

// ---------------------------------------------------------------------------
// Shared kernel delegation (canonical fs_* validation/staging lives in
// font-core-adapter.mjs; only the authority error dialect is local)
// ---------------------------------------------------------------------------

const AUTHORITY_FAIL_CODES = Object.freeze({
  ...FONT_AUTHORITY_ERROR,
  INVALID_INPUT_LENGTH: FONT_AUTHORITY_ERROR.INVALID_CODE_POINT,
});

function authorityFail(key, text, details) {
  const code = AUTHORITY_FAIL_CODES[key];
  throw new FontShaperAuthorityError(
    `font-shaper authority ${text}`,
    code === undefined ? key : code,
    details,
  );
}

function normalizeCodePoint(value) {
  return adapterCore.normalizeCodePointValue(value);
}

function requireCodePoint(value, label) {
  return adapterCore.normalizeCodePointStrict(value, label, authorityFail);
}

function collectCodePoints(input, label) {
  return adapterCore.collectCodePoints(input, label, authorityFail);
}

function toByteView(value, label) {
  return adapterCore.toByteViewSnapshot(value, label, authorityFail);
}

function shapingReasonForCode(code) {
  return adapterCore.shapingReasonForCode(code);
}

function parseReasonForCode(code) {
  return adapterCore.parseStatusReason(code);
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
      spec = { [SPEC_TOKEN]: true, ...adapterCore.buildAuthorityBindingSpec(adapterCore.classifyAuthorityBindingOptions(optionsOrSpec, authorityFail), authorityFail, FONT_AUTHORITY_REQUIRED_FUNCTIONS) };
    }
    this._fns = spec.fns;
    this._exports = spec.exportsObj;
    this._memory = spec.memory;
    this._fs = adapterCore.createAuthorityFsAccess({ fns: spec.fns, exportsObj: spec.exportsObj, memory: spec.memory, fail: authorityFail });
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
    return this._fs.call(exportName, ...args);
  }

  _u32Result(value, exportName, options) {
    return this._fs.u32Result(value, exportName, options);
  }

  _i32Result(value, exportName) {
    return this._fs.i32Result(value, exportName);
  }

  _f32Result(value, exportName) {
    return this._fs.f32Result(value, exportName);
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
    return this._fs.readMemoryBuffer();
  }

  _stageBytes(bytes) {
    this._fs.stageBytes(bytes);
  }

  _stageCodePoints(cps) {
    this._fs.stageCodePoints(cps);
  }

  _readOutputFloats(count, exportName) {
    return this._fs.readOutputFloats(count, exportName);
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
    if (status !== 0) {
      if (status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_FACE) this._invalidateFace();
      if (status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_FACE
        || status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_GLYPH
        || status === FONT_AUTHORITY_GLYPH_BBOX_STATUS.NO_OUTLINE) {
        return {
          ok: false,
          code: status,
          status,
          reason: adapterCore.glyphBBoxReason(status),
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
  const classified = adapterCore.classifyAuthorityBindingOptions(options, authorityFail);
  if (classified.kind === 'none') {
    throw authorityError(
      'font-shaper authority source is required (injected fs_* exports + shared memory)',
      FONT_AUTHORITY_ERROR.INVALID_SOURCE,
    );
  }
  return new FontShaperAuthority({
    [SPEC_TOKEN]: true,
    ...adapterCore.buildAuthorityBindingSpec(classified, authorityFail, FONT_AUTHORITY_REQUIRED_FUNCTIONS),
  });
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
  const classified = adapterCore.classifyAuthorityBindingOptions(options, authorityFail);
  if (classified.kind === 'none') return null;
  return new FontShaperAuthority({
    [SPEC_TOKEN]: true,
    ...adapterCore.buildAuthorityBindingSpec(classified, authorityFail, FONT_AUTHORITY_REQUIRED_FUNCTIONS),
  });
}

export function validateFontShaperAuthorityExports(exportsObj) {
  if (!isObjectLike(exportsObj)) {
    return { ok: false, missing: FONT_AUTHORITY_REQUIRED_EXPORTS.slice() };
  }
  const missing = [];
  const memRes = adapterCore.readProp(exportsObj, 'memory');
  let memoryOk = false;
  if (memRes.ok && isObjectLike(memRes.value) && !ArrayBuffer.isView(memRes.value) && !adapterCore.isArrayBufferLike(memRes.value)) {
    const bufferRes = adapterCore.readProp(memRes.value, 'buffer');
    memoryOk = bufferRes.ok && adapterCore.isArrayBufferLike(bufferRes.value) && bufferRes.value.byteLength > 0;
  }
  if (!memoryOk) missing.push('memory');
  for (const name of FONT_AUTHORITY_REQUIRED_FUNCTIONS) {
    const res = adapterCore.readProp(exportsObj, name);
    if (!res.ok || typeof res.value !== 'function') missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

export default createFontShaperAuthority;
