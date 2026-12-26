import { createAdvanceCache, STABLE_GENERATION_SNAPSHOT } from '../text-l1/advance-cache.mjs';

const REQUIRED_EXPORTS = [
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
];

export const SHAPING_OK = 0;
export const SHAPING_UNSUPPORTED_LIGATURE = 41;
export const SHAPING_UNSUPPORTED_CONTEXTUAL = 42;

export function shapingReasonForCode(code) {
  if (code === SHAPING_UNSUPPORTED_LIGATURE) return 'unsupported-ligature';
  if (code === SHAPING_UNSUPPORTED_CONTEXTUAL) return 'unsupported-contextual';
  return 'ok';
}

export function isUnsupportedShapingCode(code) {
  return code === SHAPING_UNSUPPORTED_LIGATURE || code === SHAPING_UNSUPPORTED_CONTEXTUAL;
}

// Status codes returned by the Rust `fs_glyph_bbox` export (M525). Scoped to that
// export and independent of the fs_parse_face error codes.
export const GLYPH_BBOX_OK = 0;
export const GLYPH_BBOX_NO_FACE = 1;
export const GLYPH_BBOX_NO_GLYPH = 2;
export const GLYPH_BBOX_NO_OUTLINE = 3;

export function glyphBBoxReasonForCode(code) {
  if (code === GLYPH_BBOX_NO_FACE) return 'no-face';
  if (code === GLYPH_BBOX_NO_GLYPH) return 'no-glyph';
  if (code === GLYPH_BBOX_NO_OUTLINE) return 'no-outline';
  if (code === GLYPH_BBOX_OK) return 'ok';
  return 'unknown';
}

const MAX_U32 = 0xffffffff;
const MAX_CODE_POINT = 0x10ffff;

function resolveExports(wasmSource) {
  if (wasmSource && typeof wasmSource === 'object') {
    if (wasmSource.exports && typeof wasmSource.exports === 'object') {
      return wasmSource.exports;
    }
    if (typeof wasmSource.fs_parse_face === 'function') {
      return wasmSource;
    }
  }
  return null;
}

function toUint8Array(viewOrBuffer, byteOffset, byteLength) {
  if (viewOrBuffer instanceof Uint8Array) {
    return new Uint8Array(viewOrBuffer);
  }
  if (viewOrBuffer instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && viewOrBuffer instanceof SharedArrayBuffer)) {
    return new Uint8Array(viewOrBuffer.slice(0));
  }
  if (ArrayBuffer.isView(viewOrBuffer)) {
    return new Uint8Array(viewOrBuffer.buffer.slice(viewOrBuffer.byteOffset, viewOrBuffer.byteOffset + viewOrBuffer.byteLength));
  }
  throw new TypeError('fontBytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function normalizeCodePoint(value) {
  if (typeof value === 'string' && value.length > 0) {
    const cp = value.codePointAt(0);
    return cp !== undefined && cp <= MAX_CODE_POINT ? cp : -1;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_CODE_POINT) {
    return value;
  }
  return -1;
}

export class FontShaperError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'FontShaperError';
    this.code = code;
    this.errorCode = code;
  }
}

export class UnsupportedShapingError extends FontShaperError {
  constructor(message, code) {
    super(message, code);
    this.name = 'UnsupportedShapingError';
    this.shapingCode = code;
    this.reason = shapingReasonForCode(code);
  }
}

export class GlyphBBoxError extends FontShaperError {
  constructor(message, status) {
    super(message, status);
    this.name = 'GlyphBBoxError';
    this.statusCode = status;
    this.reason = glyphBBoxReasonForCode(status);
  }
}

export class FontShaper {
  constructor(exports) {
    if (!exports || typeof exports !== 'object') {
      throw new TypeError('FontShaper requires wasm exports');
    }
    for (const name of REQUIRED_EXPORTS) {
      if (typeof exports[name] !== 'function') {
        throw new TypeError(`FontShaper missing required export ${name}`);
      }
    }
    if (!exports.memory || typeof exports.memory.buffer === 'undefined') {
      throw new TypeError('FontShaper missing wasm memory export');
    }
    this.exports = exports;
    this.memory = exports.memory;
    this.face = null;
    this.lastErrorCode = 0;
    this.fontBytesLength = 0;
    this._hasGsubTable = false;
    this._seqWindow = [];
    this._seqBurstDone = false;
    this._seqCache = new Map();
    this._inputDataPtr = 0;
    this._inputDataLen = 0;
  }

  _ensureInputCapacity(bytes) {
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > 0x3fffffff) {
      throw new RangeError(`input byte length out of range: ${bytes}`);
    }
    this.exports.fs_input_ensure_capacity(bytes);
    const ptr = this.exports.fs_input_ptr() >>> 0;
    const capacity = this.exports.fs_input_capacity() >>> 0;
    if (capacity < bytes) {
      throw new FontShaperError(`wasm input buffer capacity ${capacity} < ${bytes}`, -20);
    }
    this._inputDataPtr = ptr;
    this._inputDataLen = bytes;
    return ptr;
  }

  _writeInputBytes(bytes) {
    const ptr = this._ensureInputCapacity(bytes.byteLength);
    if (bytes.byteLength > 0) {
      new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes);
    }
  }

  openFont(fontBytes, { faceIndex = 0, fontSizePx = 16 } = {}) {
    const bytes = toUint8Array(fontBytes);
    const face = Number(faceIndex);
    const size = Number(fontSizePx);
    if (!Number.isInteger(face) || face < 0 || face > MAX_U32) {
      throw new RangeError(`faceIndex must be an integer in [0, 2^32-1], got ${faceIndex}`);
    }
    if (!Number.isFinite(size) || size < 0) {
      throw new RangeError(`fontSizePx must be a non-negative finite number, got ${fontSizePx}`);
    }

    this._writeInputBytes(bytes);
    const rc = this.exports.fs_parse_face(face >>> 0, size);
    this.lastErrorCode = rc;
    if (rc !== 0) {
      this.face = null;
      throw new FontShaperError(`fs_parse_face failed with error code ${rc}`, rc);
    }

    const unitsPerEm = this.exports.fs_units_per_em() >>> 0;
    const fontHash = this.exports.fs_font_hash() >>> 0;
    const ascenderPx = this.exports.fs_ascender_px();
    const descenderPx = this.exports.fs_descender_px();
    const lineHeightPx = this.exports.fs_line_height_px();

    this.fontBytesLength = bytes.byteLength;
    // GSUB presence gates fail-closed only for runs that overflow the probe
    // window or arrive without prev context; GSUB-less fonts keep metering
    // long runs honestly at the plain advance+kern rate.
    this._hasGsubTable = false;
    this._seqWindow = [];
    this._seqBurstDone = false;
    try {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const magic = bytes.byteLength >= 4 ? view.getUint32(0, false) : 0;
      let sfntOffset = 0;
      let faceOk = true;
      if (magic === 0x74746366) {
        const offsetPos = 12 + face * 4;
        if (offsetPos + 4 <= bytes.byteLength) {
          sfntOffset = view.getUint32(offsetPos, false);
        } else {
          faceOk = false;
        }
      } else if (face !== 0) {
        faceOk = false;
      }
      if (faceOk && sfntOffset >= 0 && sfntOffset + 6 <= bytes.byteLength) {
        const numTables = view.getUint16(sfntOffset + 4, false);
        for (let idx = 0; idx < numTables; idx += 1) {
          const rec = sfntOffset + 12 + idx * 16;
          if (rec + 4 > bytes.byteLength) break;
          if (view.getUint32(rec, false) === 0x47535542) { this._hasGsubTable = true; break; }
        }
      }
    } catch {
      this._hasGsubTable = false;
    }
    this.face = {
      unitsPerEm,
      fontHash,
      ascenderPx,
      descenderPx,
      lineHeightPx,
      fontSizePx: size,
      faceIndex: face,
    };
    return {
      unitsPerEm,
      fontHash,
      ascenderPx,
      descenderPx,
      lineHeightPx,
      fontSizePx: size,
    };
  }

  tryOpenFont(fontBytes, options = {}) {
    try {
      const info = this.openFont(fontBytes, options);
      return { ok: true, ...info };
    } catch (err) {
      const code = err instanceof FontShaperError ? err.code : -2;
      return { ok: false, errorCode: code, code, message: err && err.message ? err.message : String(err) };
    }
  }

  _requireFace() {
    if (!this.face) {
      throw new FontShaperError('openFont must succeed before querying metrics', -1);
    }
  }

  get hasKerning() {
    return this.face !== null;
  }

  getAdvance(codePoint) {
    this._requireFace();
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) {
      throw new RangeError(`invalid codePoint ${codePoint}`);
    }
    return this.exports.fs_advance_of(cp >>> 0);
  }

  getAdvances(codePointsIterable, outFloat32Array) {
    this._requireFace();
    if (codePointsIterable == null || typeof codePointsIterable[Symbol.iterator] !== 'function') {
      throw new TypeError('getAdvances requires an iterable of code points');
    }
    if (outFloat32Array !== undefined && !(outFloat32Array instanceof Float32Array)) {
      throw new TypeError('getAdvances out must be a Float32Array');
    }

    let count = 0;
    const cps = [];
    for (const item of codePointsIterable) {
      const cp = normalizeCodePoint(item);
      if (cp < 0) throw new RangeError(`invalid codePoint ${item}`);
      cps.push(cp);
      count += 1;
    }

    const byteCount = count * 4;
    const ptr = this._ensureInputCapacity(byteCount);
    if (byteCount > 0) {
      const view = new DataView(this.memory.buffer, ptr, byteCount);
      for (let i = 0; i < count; i += 1) {
        view.setUint32(i * 4, cps[i], true);
      }
    }
    const written = this.exports.fs_fill_advances(count >>> 0) >>> 0;
    const outPtr = this.exports.fs_output_ptr() >>> 0;
    const result = outFloat32Array !== undefined ? outFloat32Array : new Float32Array(written);
    if (result.length < written) {
      throw new RangeError(`outFloat32Array length ${result.length} < written advances ${written}`);
    }
    if (written > 0) {
      result.set(new Float32Array(this.memory.buffer, outPtr, written), 0);
    }
    return result;
  }

  getKerning(leftOrFontKey, rightOrLeftCp, maybeRightCp) {
    this._requireFace();
    const leftCp = maybeRightCp !== undefined ? rightOrLeftCp : leftOrFontKey;
    const rightCp = maybeRightCp !== undefined ? maybeRightCp : rightOrLeftCp;
    const l = normalizeCodePoint(leftCp);
    const r = normalizeCodePoint(rightCp);
    if (l < 0 || r < 0) {
      throw new RangeError(`invalid kerning code points: ${leftCp}, ${rightCp}`);
    }
    return this.exports.fs_kern_of(l >>> 0, r >>> 0);
  }

  // True when the loaded wasm exposes `fs_glyph_bbox` (M525). Older wasm builds
  // without the export keep working: glyphBoundingBox() returns null instead of
  // throwing so callers can fall back to their previous measurement path.
  get supportsGlyphBoundingBox() {
    return typeof this.exports.fs_glyph_bbox === 'function';
  }

  // Glyph ink bounding box in font units (y positive up) for a code point:
  // `{ xMin, yMin, xMax, yMax }`. Reads the transient 4 x f32 wasm output buffer
  // immediately after fs_glyph_bbox; status codes are scoped to that export:
  // 0 ok, 1 no face parsed, 2 no glyph mapped for the code point, 3 mapped glyph
  // has no outline. Non-zero statuses throw GlyphBBoxError with code/errorCode/
  // statusCode set to the status and reason 'no-face' | 'no-glyph' | 'no-outline'.
  // Returns null when the wasm lacks fs_glyph_bbox (legacy export set).
  glyphBoundingBox(codePoint) {
    this._requireFace();
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) {
      throw new RangeError(`invalid codePoint ${codePoint}`);
    }
    const fn = this.exports.fs_glyph_bbox;
    if (typeof fn !== 'function') return null;
    const status = fn.call(this.exports, cp >>> 0) | 0;
    if (status !== GLYPH_BBOX_OK) {
      const hex = cp.toString(16).toUpperCase().padStart(4, '0');
      throw new GlyphBBoxError(
        `fs_glyph_bbox failed with status ${status} (${glyphBBoxReasonForCode(status)}) for U+${hex}`,
        status,
      );
    }
    const outPtr = this.exports.fs_output_ptr() >>> 0;
    const view = new Float32Array(this.memory.buffer, outPtr, 4);
    return {
      xMin: view[0],
      yMin: view[1],
      xMax: view[2],
      yMax: view[3],
    };
  }

  getGlyphBBox(codePoint) {
    return this.glyphBoundingBox(codePoint);
  }

  glyphBBox(codePoint) {
    return this.glyphBoundingBox(codePoint);
  }

  checkShaping(codePointsIterable) {
    this._requireFace();
    if (codePointsIterable == null || typeof codePointsIterable[Symbol.iterator] !== 'function') {
      throw new TypeError('checkShaping requires an iterable of code points');
    }
    const cps = [];
    for (const item of codePointsIterable) {
      const cp = normalizeCodePoint(item);
      if (cp < 0) throw new RangeError(`invalid codePoint ${item}`);
      cps.push(cp);
    }
    const fn = this.exports.fs_check_shaping;
    if (typeof fn !== 'function') return { code: 0, ok: true, reason: 'ok' };
    const byteCount = cps.length * 4;
    const ptr = this._ensureInputCapacity(byteCount);
    if (byteCount > 0) {
      const view = new DataView(this.memory.buffer, ptr, byteCount);
      for (let i = 0; i < cps.length; i += 1) {
        view.setUint32(i * 4, cps[i], true);
      }
    }
    const code = fn.call(this.exports, cps.length >>> 0);
    return { code, ok: code === 0, reason: shapingReasonForCode(code) };
  }

  resolveBaseAdvance(_fontKeyId, codePoint) {
    return this.getAdvance(codePoint);
  }

  getCharAdvance(_fontKeyId, codePoint) {
    return this.getAdvance(codePoint);
  }

  buildAdvanceTable(codePoints) {
    this._requireFace();
    const table = new Map();
    if (codePoints == null) return table;
    const cps = [];
    for (const item of codePoints) {
      const cp = normalizeCodePoint(item);
      if (cp < 0) throw new RangeError(`invalid codePoint ${item}`);
      cps.push(cp);
    }
    if (cps.length === 0) return table;
    const advances = this.getAdvances(cps);
    for (let i = 0; i < cps.length; i += 1) {
      table.set(cps[i], advances[i]);
    }
    return table;
  }

  _seqIsUnsupported(cps) {
    const key = cps.join(',');
    let hit = this._seqCache.get(key);
    if (hit === undefined) {
      const res = this.checkShaping(cps);
      hit = !res.ok && isUnsupportedShapingCode(res.code);
      if (this._seqCache.size < 8192) this._seqCache.set(key, hit);
    }
    return hit;
  }

  // Wrap an AdvanceCache with the run-level suffix probe (same guard as
  // createAdvanceCache). The cache asks for plain per-cp base advances and
  // deduplicates repeats, so a >=3-component GSUB rule never reaches any
  // resolver probe once values are cached. The wrapper consults the run
  // history before trusting a cached base: a suffix-completing rule on a
  // GSUB font refuses, and longer-than-window bursts refuse outright.
  // Kern calls end a burst (penRun kerns only after its base burst), so
  // consecutive runs never pair across boundaries. Used by
  // createAdvanceCache and exposed for callers that build their own cache
  // from toAdvanceResolver(): wrapAdvanceCache(cache).
  wrapAdvanceCache(cache) {
    if (!cache || typeof cache !== 'object') return cache;
    if (cache._shapedGuardWrapped === true) return cache;
    if (typeof cache.resolveBaseAdvance !== 'function' || !this._hasGsubTable) return cache;
    // The wrapper owns run history, so the cache must be fed plain
    // per-cp base advances; a poison-aware resolver would reject
    // proven-clean suffix steps (second no-prev step) that the
    // wrapper has already cleared.
    if (typeof cache._advanceResolver === 'function') {
      cache._advanceResolver = (cp) => this.getAdvance(normalizeCodePoint(cp));
      cache._advanceResolverArg = 'cp';
    }
    const state = {
      seqWindow: [],
      burstDone: false,
    };
    const probeStep = (cpCode) => {
      if (state.burstDone) {
        state.seqWindow = [];
        state.burstDone = false;
      }
      const prevWin = state.seqWindow;
      if (prevWin.length >= 8) {
        state.seqWindow = [];
        return false;
      }
      if (this._seqSuffixIsUnsupported(prevWin, cpCode)) {
        state.seqWindow = prevWin.concat(cpCode).slice(-8);
        return false;
      }
      state.seqWindow = prevWin.concat(cpCode).slice(-8);
      return true;
    };
    const rawResolve = cache.resolveBaseAdvance.bind(cache);
    const rawGetKerning = typeof cache.getKerning === 'function' ? cache.getKerning.bind(cache) : null;
    cache.resolveBaseAdvance = (fontKeyId, codePoint) => {
      const cpCode = normalizeCodePoint(codePoint);
      if (cpCode >= 0 && !probeStep(cpCode)) return undefined;
      return rawResolve(fontKeyId, codePoint);
    };
    cache.getCharAdvance = cache.resolveBaseAdvance;
    if (typeof cache.fillAdvances === 'function') {
      const rawFill = cache.fillAdvances.bind(cache);
      cache.fillAdvances = (fontKeyId, text, out, fillOptions) => {
        const value = text == null ? '' : String(text);
        const cps = [];
        for (let i = 0; i < value.length;) {
          const cp = value.codePointAt(i);
          cps.push(cp);
          i += cp > 0xffff ? 2 : 1;
        }
        if (cps.length === 0) return rawFill(fontKeyId, text, out, fillOptions);
        const rawMode = Boolean(fillOptions && fillOptions.rawAdvances);
        if (!rawMode) {
          const window = state.seqWindow.slice();
          for (let idx = 0; idx < cps.length; idx += 1) {
            const cpCode = cps[idx];
            if (window.length >= 8 || this._seqSuffixIsUnsupported(window, cpCode)) return -1;
            window.push(cpCode);
            if (window.length > 8) window.shift();
          }
          const snapshot = state.seqWindow.slice();
          const result = rawFill(fontKeyId, text, out, fillOptions);
          state.seqWindow = snapshot.concat(cps).slice(-8);
          return result;
        }
        return rawFill(fontKeyId, text, out, fillOptions);
      };
    }
    if (typeof cache.advanceOf === 'function') {
      const rawAdvanceOf = cache.advanceOf.bind(cache);
      cache.advanceOf = (fontKeyId, codePoint, prevCodePoint) => {
        const hasPrev = prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint !== -1;
        if (!hasPrev) {
          const cpCode = normalizeCodePoint(codePoint);
          if (cpCode >= 0 && !probeStep(cpCode)) return undefined;
          return rawResolve(fontKeyId, codePoint);
        }
        const cp = normalizeCodePoint(codePoint);
        const prev = normalizeCodePoint(prevCodePoint);
        if (cp >= 0 && prev >= 0) {
          const win = state.seqWindow;
          const continuous = win.length > 0 && win[win.length - 1] === prev;
          const baseWin = continuous ? win : [prev];
          if (baseWin.length >= 8) {
            state.seqWindow = [];
            state.burstDone = false;
            return undefined;
          }
          if (this._seqSuffixIsUnsupported(baseWin, cp)) {
            state.seqWindow = baseWin.concat(cp).slice(-8);
            return undefined;
          }
          // A pair step seeds the window with its evidenced prefix
          // ([prev, cp]): a following prev-qualified step then probes
          // the full triple. A following no-prev step starts from the
          // seed, but the kern lookup below seals the burst, so the
          // next base burst starts fresh — no phantom triple.
          const stepped = baseWin.concat(cp).slice(-8);
          state.seqWindow = stepped;
          const base = rawResolve(fontKeyId, codePoint);
          if (base === undefined) return undefined;
          // The kern lookup is a burst boundary for plain calls, but
          // inside a prev-qualified chain it must not erase this step's
          // history; restore the window after the lookup.
          const value = rawGetKerning && cache.hasKerning
            ? base + rawGetKerning(fontKeyId, prev, cp)
            : base;
          state.seqWindow = stepped;
          state.burstDone = false;
          return value;
        }
        return rawAdvanceOf(fontKeyId, codePoint, prevCodePoint);
      };
    }
    const resetWindow = () => {
      state.seqWindow = [];
      state.burstDone = false;
    };
    const sealWindow = () => { state.burstDone = true; };
    if (typeof cache.getKerning === 'function') {
      const rawKerning = cache.getKerning.bind(cache);
      cache.getKerning = (...args) => {
        sealWindow();
        return rawKerning(...args);
      };
    }
    if (typeof cache.advance === 'function') {
      const rawAdvance = cache.advance.bind(cache);
      cache.advance = (...args) => {
        sealWindow();
        return rawAdvance(...args);
      };
    }
    if (typeof cache.kern === 'function') {
      const rawKern = cache.kern.bind(cache);
      cache.kern = (...args) => {
        sealWindow();
        return rawKern(...args);
      };
    }
    if (cache.kerningResolver) {
      const rawKernResolver = cache.kerningResolver;
      cache.kerningResolver = (...args) => {
        sealWindow();
        return rawKernResolver(...args);
      };
    }
    if (typeof cache.clear === 'function') {
      const rawClear = cache.clear.bind(cache);
      cache.clear = () => {
        resetWindow();
        return rawClear();
      };
    }
    if (typeof cache.bindGeneration === 'function') {
      const rawBind = cache.bindGeneration.bind(cache);
      cache.bindGeneration = (source) => {
        resetWindow();
        return rawBind(source);
      };
    }
    Object.defineProperty(cache, '_shapedGuardWrapped', {
      value: true,
      enumerable: false,
      configurable: true,
    });
    Object.defineProperty(cache, '_shapedGuardState', {
      value: state,
      enumerable: false,
      configurable: true,
    });
    return cache;
  }

  // Record one cp in the sliding window without probing (AdvanceCache
  // fed through createAdvanceCache only ever asks for base advances by cp,
  // and deduplicates repeats before the resolver sees them). Pair probes
  // plus this history are what let a <=2-component rule refuse at the
  // repeated cp; >=3-component rules on such a cache stay invisible and
  // are refused by its resolveBaseAdvance wrapper instead (see below).
  _noteSeqCp(cp) {
    if (this._seqBurstDone) {
      this._seqWindow = [];
      this._seqBurstDone = false;
    }
    this._seqWindow.push(cp);
    if (this._seqWindow.length > 8) this._seqWindow.shift();
  }

  // Sliding-window suffix probe shared by toAdvanceResolver's advanceResolver
  // and advanceOf. A prev-only pair probe cannot see >=3-component GSUB
  // ligatures (e.g. f+f+i with no pair rules): Rust checkShaping([f,f,i])
  // rejects while both pairs pass. Each call probes every suffix ending at
  // the current cp, poisoned only when the rule COMPLETES at cp (full
  // suffix unsupported while suffix-minus-cp is supported).
  _seqSuffixIsUnsupported(prevWin, cp) {
    for (let start = prevWin.length - 1; start >= 0; start -= 1) {
      const seq = prevWin.slice(start).concat(cp);
      if (!this._seqIsUnsupported(seq)) continue;
      if (seq.length <= 2) return true;
      if (!this._seqIsUnsupported(seq.slice(0, -1))) return true;
    }
    return false;
  }

  // A stateless single-step call (no prev) cannot prove that a >=3-component
  // rule does not complete at the current cp from earlier cps the caller
  // never supplied. On fonts carrying a GSUB table such calls fail closed
  // (undefined) instead of returning a plain advance that would silently
  // resurrect a refused ligature as ordinary dual-glyph widths; GSUB-less
  // fonts short-circuit in Rust and keep metering long runs honestly.
  _advanceStep(cp, prev, boundGeneration = false) {
    const base = this.getAdvance(cp);
    const hasPrev = prev !== undefined && prev !== null && prev !== -1;
    if (!hasPrev) {
      // No-prev step (AdvanceCache always asks with prev=-1): record cp
      // in the window and probe every suffix ending at cp.
      // - Bound generation (an AdvanceCache bound to the bundled
      //   read-counting source drops its stores every lookup, so every
      //   cp reaches this resolver): continuity is proven, the step
      //   meters plainly unless a rule completes at cp.
      // - Unbound: cps the caller ate between calls (cache hits serve
      //   repeats without ever calling this resolver) can neither be
      //   seen nor disproven — 'ffi' and 'fi' produce identical resolver
      //   call sequences — so every step after the first fails closed
      //   on GSUB fonts instead of resurrecting a refused ligature as
      //   ordinary widths. penRun lands at tier 2 (advance-missing).
      // GSUB-less fonts short-circuit in Rust: plain advance is honest.
      if (this._hasGsubTable && !boundGeneration) {
        // Unbound step: earlier cps are unprovable (cache hits never
        // reach this resolver, and even a sealed previous burst cannot
        // prove this step sits at run position 0), so fail closed and
        // leave no window residue — a noted tail joined by cache hits
        // in a later run would meter a refused triple as plain widths.
        // Metering on GSUB fonts requires the bound/wrapped paths.
        this._seqWindow = [];
        this._seqBurstDone = false;
        return undefined;
      }
      if (this._hasGsubTable && this._seqWindow.length >= 8) {
        this._seqWindow = [];
        this._seqBurstDone = false;
        return undefined;
      }
      const poisoned = this._seqSuffixIsUnsupported(this._seqWindow, cp);
      this._noteSeqCp(cp);
      if (poisoned) {
        this._seqWindow = [];
        this._seqBurstDone = false;
        return undefined;
      }
      return base;
    }
    const prevCp = normalizeCodePoint(prev);
    if (prevCp < 0) {
      this._seqWindow = [cp];
      return base;
    }
    const continuous = this._seqWindow.length > 0 && this._seqWindow[this._seqWindow.length - 1] === prevCp;
    const baseWin = continuous ? this._seqWindow : [prevCp];
    if (baseWin.length >= 8 && this._hasGsubTable) {
      this._seqWindow = [];
      this._seqBurstDone = false;
      return undefined;
    }
    const poisoned = this._seqSuffixIsUnsupported(baseWin, cp);
    this._seqWindow = baseWin.concat(cp);
    if (this._seqWindow.length > 8) this._seqWindow.shift();
    this._seqBurstDone = false;
    if (poisoned) return undefined;
    return base + this.getKerning(prevCp, cp);
  }

  toAdvanceResolver(options = {}) {
    this._requireFace();
    const mode = options.mode ?? (options.includeKerning === false ? 'base' : 'cp_prev');
    // On GSUB fonts the resolver alone cannot see cps an external
    // AdvanceCache serves from hits (a repeated 'f' never reaches it),
    // so the resolver's no-prev steps fail closed once a burst is under
    // way (see _advanceStep) and the bundled generation source below
    // forces a bound cache to re-resolve instead of hitting. GSUB-less
    // fonts keep plain cache behaviour.
    let epochCounter = 1;
    let generationReads = 0;
    let lastResolverReads = 0;
    const generationSource = options.generation !== undefined
      ? (() => {
          const userGen = options.generation;
          const wrapper = {
            // Wrap a caller-supplied source so bound sequential steps
            // stay detectable (see consumeBoundRead) while the caller's
            // own epoch/revision bumps still take effect.
            get epoch() {
              generationReads += 1;
              return userGen.epoch;
            },
            get metricsRev() { return userGen.metricsRev; },
            get revision() { return userGen.revision; },
            get fontProfileHash() { return userGen.fontProfileHash; },
          };
          // Forward a wrapped source's stable snapshot so a read-counting
          // source keeps its logical generation after wrapping (M225).
          try {
            const provider = userGen != null ? userGen[STABLE_GENERATION_SNAPSHOT] : undefined;
            if (typeof provider === 'function') {
              Object.defineProperty(wrapper, STABLE_GENERATION_SNAPSHOT, {
                value: () => provider.call(userGen),
                enumerable: false,
                configurable: true,
              });
            }
          } catch {
            // hostile accessor: fall back to the live epoch comparison
          }
          return wrapper;
        })()
      : (() => {
          const stableSnapshot = Object.freeze({ epoch: 'read-counting', metricsRev: 0 });
          return {
            // Read-counting epoch: AdvanceCache._syncGeneration reads
            // `epoch` exactly once per lookup, so a bound cache sees a
            // fresh epoch on every lookup, drops its stores, and
            // re-resolves every cp through this resolver — the noted
            // window then accumulates the true run sequence and
            // suffix-completing rules refuse at any call order.
            get epoch() {
              generationReads += 1;
              return ++epochCounter;
            },
            metricsRev: 0,
            revision: 1,
            fontProfileHash: null,
            // The read count busts cache stores; it is not a logical
            // generation change. Publish a stable snapshot so penRun's
            // before/after generation comparison is not fooled by two
            // consecutive counter reads (M225).
            [STABLE_GENERATION_SNAPSHOT]: () => stableSnapshot,
          };
        })();
    // A no-prev step is proven-continuous only when a generation-bound
    // cache synced (read the epoch) since the previous resolver step:
    // the cache syncs on every lookup, then misses and calls us, so a
    // read-counter advance between steps proves every intervening cp
    // reached this resolver. Direct calls never sync, so they stay
    // fail-closed after the first step on GSUB fonts.
    const consumeBoundRead = () => {
      const bound = generationReads > lastResolverReads;
      lastResolverReads = generationReads;
      return bound;
    };
    const noteGenerationStep = (value) => value;
    const advanceResolver = (arg1, arg2, arg3) => {
      if (mode === 'fontKeyId_cp' || mode === 'fontKeyId_cp_prev') {
        const cp = normalizeCodePoint(arg2);
        if (cp < 0) return undefined;
        if (mode === 'fontKeyId_cp_prev') {
          if (arg3 === undefined || arg3 === null || arg3 === -1) return noteGenerationStep(this._advanceStep(cp, undefined, consumeBoundRead()));
          return noteGenerationStep(this._advanceStep(cp, arg3));
        }
        return noteGenerationStep(this._advanceStep(cp, undefined, consumeBoundRead()));
      }
      if (mode === 'ch' || mode === 'ch_prev') {
        const cp = normalizeCodePoint(arg1);
        if (cp < 0) return undefined;
        if (mode === 'ch_prev' && arg2) return noteGenerationStep(this._advanceStep(cp, arg2));
        return noteGenerationStep(this._advanceStep(cp, undefined, consumeBoundRead()));
      }
      const cp = normalizeCodePoint(arg1);
      if (cp < 0) return undefined;
      const prev = mode === 'cp_prev' ? arg2 : undefined;
      if (prev === undefined || prev === null || prev === -1) return noteGenerationStep(this._advanceStep(cp, undefined, consumeBoundRead()));
      return noteGenerationStep(this._advanceStep(cp, prev));
    };
    const kerningResolver = (...args) => {
      // Seed the window with the evidenced pair (left, right): a cache
      // advanceOf(cp, prev) resolves cp through the no-prev steps
      // above, then kerns (prev, cp) here — without this seed a
      // pair-start chain (prev,cp) -> (next,prev) never assembles the
      // evidenced triple. The seed replaces any prior window with the
      // evidenced pair and seals the burst, so next no-prev step
      // starts fresh — residue adds only conservative evidence.
      const kernLeft = normalizeCodePoint(args.length >= 3 ? args[1] : args[0]);
      const kernRight = normalizeCodePoint(args.length >= 3 ? args[2] : args[1]);
      if (kernLeft < 0 || kernRight < 0) {
        this._seqBurstDone = true;
      } else {
        this._seqWindow = [kernLeft, kernRight];
        this._seqBurstDone = true;
      }
      return this.getKerning(args[args.length >= 3 ? 1 : 0], args[args.length >= 3 ? 2 : 1]);
    };
    return {
      advanceResolver,
      advanceResolverArg: mode,
      advanceProvider: advanceResolver,
      kerningResolver,
      kerning: kerningResolver,
      getAdvance: (cp) => this.getAdvance(cp),
      getKerning: (left, right) => this.getKerning(left, right),
      getKerningForFont: (_fontKeyId, left, right) => this.getKerning(left, right),
      hasKerning: true,
      advanceOf: (fontKeyId, cp, prevCp) => {
        const hasPrev = prevCp !== undefined && prevCp !== null && prevCp !== -1;
        return hasPrev
          ? this._advanceStep(normalizeCodePoint(cp), prevCp)
          : this._advanceStep(normalizeCodePoint(cp), undefined, consumeBoundRead());
      },
      // Wrap a caller-built AdvanceCache fed by this resolver with the
      // run-level suffix guard, so >=3-component GSUB rules refuse even
      // when per-cp values are already cached.
      wrapAdvanceCache: (cache) => this.wrapAdvanceCache(cache),
      // AdvanceCache reads a bound generation source on every lookup and
      // drops its stores when the epoch changes. On GSUB fonts the
      // resolver alone cannot see cps the cache serves from hits (a
      // repeated 'f' never reaches it), so every resolver call advances
      // the bundled source's epoch after noting its cp: the cache drops
      // its stores on the next lookup, each burst re-resolves every cp
      // through this resolver, the noted window accumulates the true
      // run sequence, and suffix-completing rules refuse at any call
      // order. GSUB-less fonts keep a constant source and normal cache
      // hits. Callers may override via options.generation (e.g. a
      // FontGenerationController) and bump epoch/revision to drop stale
      // entries in O(1) instead (font-generation.mjs).
      generation: generationSource,
      fontKeyId: options.fontKeyId,
    };
  }

  createAdvanceCache(options = {}) {
    const bridge = this.toAdvanceResolver(options);
    const wantsKern = options.mode !== undefined
      ? (options.includeKerning === false ? false : options.mode !== 'base' && options.mode !== 'fontKeyId_cp' && options.mode !== 'cp' && options.mode !== 'ch')
      : bridge.advanceResolverArg !== 'base' && bridge.advanceResolverArg !== 'fontKeyId_cp' && bridge.advanceResolverArg !== 'cp' && bridge.advanceResolverArg !== 'ch';
    // The cache below is fed plain base advances (arg 'cp'/'fontKeyId_cp'
    // shapes); kerned steps come from advanceOf -> _lookupKern. Feeding the
    // prev-qualified resolver instead would double-note the window and
    // fail-close every GSUB fill.
    // Feed the cache plain per-cp base advances; the wrapper below owns
    // the run-history probe. A prev-qualified resolver here would fail
    // closed on every GSUB fill (AdvanceCache always passes prev=-1).
    const innerResolver = typeof options.advanceResolver === 'function'
      ? options.advanceResolver
      : (cp) => this.getAdvance(normalizeCodePoint(cp));
    const innerArg = typeof options.advanceResolver === 'function'
      ? (options.advanceResolverArg ?? bridge.advanceResolverArg)
      : 'cp';
    // AdvanceCache.resolveBaseAdvance asks for base advances by cp and
    // deduplicates repeats, so a >=3-component ligature never reaches the
    // resolver's pair probe. Wrap its resolveBaseAdvance to consult the
    // full run history before trusting the cached base: a
    // suffix-completing rule on a GSUB font refuses, and longer-than-
    // window bursts never trust the cache either.
    const cache = createAdvanceCache({
      ...options,
      advanceResolver: innerResolver,
      advanceResolverArg: innerArg,
      kerningResolver: options.kerningResolver ?? bridge.kerningResolver,
    });
    cache._advanceResolver = innerResolver;
    cache._advanceResolverArg = innerArg;
    // Run-level burst guard (see wrapAdvanceCache): AdvanceCache calls
    // the resolver with prev=-1 and deduplicates repeats, so the
    // resolver's own window never sees the cp sequence; the wrapper
    // probes the suffix ending at each cp before trusting a cached
    // base, poisons suffix-completing rules, and fails closed past the
    // window. Kern calls (penRun's kern phase) clear the history.
    this.wrapAdvanceCache(cache);
    return cache;
  }

  createRuntimeAdvanceProvider() {
    this._requireFace();
    return (text, _context) => {
      const bundle = this.buildTextBundleAdvances(text == null ? '' : String(text));
      let width = 0;
      for (let i = 0; i < bundle.advances.length; i += 1) width += bundle.advances[i];
      return { width, advances: bundle.advances };
    };
  }

  toPenRunSpec(text, extra = {}) {
    this._requireFace();
    let advancesRef = this;
    const value = text == null ? '' : String(text);
    if (extra.strict !== false) {
      const cps = [];
      for (const ch of value) cps.push(ch.codePointAt(0));
      if (cps.length >= 2) {
        const shaping = this.checkShaping(cps);
        if (!shaping.ok) {
          // Object.create keeps the FontShaper prototype chain: spread copies
          // only own fields and silently drops resolveBaseAdvance/
          // getCharAdvance, which would un-poison the spec for penRun.
          advancesRef = Object.create(this, {
            resolveBaseAdvance: { value: () => undefined, enumerable: true },
            getCharAdvance: { value: () => undefined, enumerable: true },
            checkShaping: { value: () => shaping, enumerable: true },
          });
        }
      }
    }
    return {
      ...extra,
      text: value,
      advancesRef,
      fontKeyId: extra.fontKeyId !== undefined ? extra.fontKeyId : 0,
    };
  }

  toTextBundle(text) {
    return this.buildTextBundleAdvances(text);
  }

  buildTextBundleAdvances(text, options = {}) {
    this._requireFace();
    const value = text == null ? '' : String(text);
    const includeKerning = options.includeKerning !== false;
    const cps = [];
    for (const ch of value) cps.push(ch.codePointAt(0));
    if (options.strict !== false && cps.length >= 2) {
      const shaping = this.checkShaping(cps);
      if (!shaping.ok) {
        throw new UnsupportedShapingError(
          `unsupported shaping (${shaping.reason}) for text: GSUB ligature/contextual substitution is not metered by plain advances`,
          shaping.code,
        );
      }
    }
    const baseAdvances = this.getAdvances(cps);
    const advances = new Array(cps.length);
    for (let i = 0; i < cps.length; i += 1) {
      let step = baseAdvances[i];
      if (includeKerning && i > 0) {
        step += this.getKerning(cps[i - 1], cps[i]);
      }
      advances[i] = step;
    }
    return { text: value, advances };
  }
}

// Build a fresh AdvanceCache fed by `resolver` and wrapped with the
// shaper's run-level suffix guard. The order-independent entry for
// callers that construct their own caches: the guard probes every cp of
// every run even when the cache later serves cached per-cp bases, so a
// >=3-component GSUB ligature refuses at any call order. The returned
// cache also carries a mutable `generation` source (from
// `options.generation` or the resolver's) that can be bound and bumped
// to drop stale entries in O(1).
export function createShapedAdvanceCache(shaper, options = {}) {
  const resolver = options.advanceResolver !== undefined || options.advanceResolverArg !== undefined
    ? options
    : shaper.toAdvanceResolver(options);
  // The run guard alone is order-independent (it probes every cp even
  // on cache hits), so no generation source is forced here; an explicit
  // options.generation is still honoured when the caller supplies one.
  const generation = options.generation;
  const cache = createAdvanceCache({
    ...options,
    advanceResolver: resolver.advanceResolver,
    advanceResolverArg: resolver.advanceResolverArg ?? resolver.mode ?? 'cp_prev',
    kerningResolver: resolver.kerningResolver,
    ...(generation !== undefined ? { generation } : {}),
  });
  shaper.wrapAdvanceCache(cache);
  return cache;
}

export async function loadFontShaper(wasmSource) {
  const existing = resolveExports(wasmSource);
  if (existing) {
    return new FontShaper(existing);
  }
  if (wasmSource instanceof Uint8Array || wasmSource instanceof ArrayBuffer || ArrayBuffer.isView(wasmSource) || wasmSource instanceof WebAssembly.Module) {
    const result = await WebAssembly.instantiate(wasmSource, {});
    return new FontShaper(result.instance ? result.instance.exports : result.exports);
  }
  if (wasmSource && typeof wasmSource.then === 'function') {
    return loadFontShaper(await wasmSource);
  }
  throw new TypeError('loadFontShaper expects a Uint8Array, ArrayBuffer, WebAssembly.Module, WebAssembly.Instance, or exports object');
}

export default loadFontShaper;
