import { createAdvanceCache } from '../text-l1/advance-cache.mjs';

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
];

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

  toAdvanceResolver(options = {}) {
    this._requireFace();
    const mode = options.mode ?? (options.includeKerning === false ? 'base' : 'cp_prev');
    const advanceResolver = (arg1, arg2, arg3) => {
      if (mode === 'fontKeyId_cp' || mode === 'fontKeyId_cp_prev') {
        const cp = normalizeCodePoint(arg2);
        if (cp < 0) return undefined;
        const base = this.getAdvance(cp);
        if (mode === 'fontKeyId_cp_prev') {
          const prev = normalizeCodePoint(arg3);
          if (prev >= 0) return base + this.getKerning(prev, cp);
        }
        return base;
      }
      if (mode === 'ch' || mode === 'ch_prev') {
        const cp = normalizeCodePoint(arg1);
        if (cp < 0) return undefined;
        const base = this.getAdvance(cp);
        if (mode === 'ch_prev' && arg2) {
          const prevCp = normalizeCodePoint(arg2);
          if (prevCp >= 0) return base + this.getKerning(prevCp, cp);
        }
        return base;
      }
      const cp = normalizeCodePoint(arg1);
      if (cp < 0) return undefined;
      const base = this.getAdvance(cp);
      if (mode === 'cp_prev' && arg2 !== undefined && arg2 !== null && arg2 !== -1) {
        const prev = normalizeCodePoint(arg2);
        if (prev >= 0) return base + this.getKerning(prev, cp);
      }
      return base;
    };
    const kerningResolver = (left, right) => this.getKerning(left, right);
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
        const base = this.getAdvance(cp);
        if (prevCp !== undefined && prevCp !== null && prevCp !== -1) {
          return base + this.getKerning(prevCp, cp);
        }
        return base;
      },
      fontKeyId: options.fontKeyId,
    };
  }

  createAdvanceCache(options = {}) {
    const bridge = this.toAdvanceResolver(options);
    return createAdvanceCache({
      ...options,
      advanceResolver: options.advanceResolver ?? bridge.advanceResolver,
      advanceResolverArg: options.advanceResolverArg ?? bridge.advanceResolverArg,
      kerningResolver: options.kerningResolver ?? bridge.kerningResolver,
    });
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
    return {
      ...extra,
      text,
      advancesRef: this,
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
