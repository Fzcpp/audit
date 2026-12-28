import { packBatchKey, PROGRAM_KIND, SAMPLER_MODE } from '../render-plan/batch-key.mjs';
import { normalizeCodePoint } from '../text-l1/advance-cache.mjs';

export const TEX_STRIDE = 128;
export const T_STRIDE = 128;
export const TEX_FLOATS = 32;
export const TEX_VEC4_COUNT = 8;

export const T_OFFSETS = Object.freeze({
  RECT: 0,
  UV_RECT: 16,
  CLAMP: 32,
  TINT: 48,
  MAT_LINEAR: 64,
  MAT_T_OP: 80,
  PARAM: 96,
  AUX_UV: 112,
});

export const T_INDEX = Object.freeze({
  X0: 0, Y0: 1, X1: 2, Y1: 3,
  U: 4, V: 5, SPAN_U: 6, SPAN_V: 7,
  CX0: 8, CY0: 9, CX1: 10, CY1: 11,
  R: 12, G: 13, B: 14, A: 15,
  M0: 16, M1: 17, M2: 18, M3: 19,
  CX: 20, CY: 21, OPACITY: 22, TEX_MODE_PARAM: 23,
  TEX_LAYER: 24, FILTER_PARAM_ROW: 25, AUX_U: 26, AUX_V: 27,
  AUX_UV0: 28, AUX_UV1: 29, AUX_UV2: 30, AUX_UV3: 31,
});

export const TEX_MODE = Object.freeze({
  RGBA_TEXTURE: 0,
  WHITE_ALPHA_MASK: 1,
  COLORED_GLYPH_CELL: 2,
  TEXTURE_2D_ARRAY: 3,
  CLIP_TEXT_BACKGROUND: 4,
  SHADOW_CACHE: 5,
});

export const ATLAS_OVERFLOW = Object.freeze({
  OK: 'ok',
  PAGE_FULL: 'page-full',
  CAPACITY_EXCEEDED: 'capacity-exceeded',
  MAX_PAGES: 'max-pages-exceeded',
  MISSING_SOURCE: 'missing-source',
  INVALID_ENTRY: 'invalid-entry',
  NOT_FOUND: 'not-found',
});

export const ATLAS_RESULT_CODE = Object.freeze({
  OK: 0,
  PAGE_FULL: 1,
  CAPACITY_EXCEEDED: 1,
  MAX_PAGES_EXCEEDED: 2,
  MISSING_SOURCE: 3,
  INVALID_ENTRY: 4,
  NOT_FOUND: 5,
});

export const DEFAULT_ATLAS_CAPACITY = 4096;
export const DEFAULT_ATLAS_PAGE_SIZE = 1024;

const MAX_SIZE_BUCKET = 0x3fffffff;

export function quantizeSizeBucketPx(sizePx, quantum = 0.5) {
  const value = safeNumber(sizePx);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const q = safeNumber(quantum);
  const step = Number.isFinite(q) && q > 0 ? q : 0.5;
  return Math.max(1, Math.min(MAX_SIZE_BUCKET, Math.round(value / step)));
}

export function makeGlyphAtlasKey(fontKeyId, codePoint, sizeBucketPx = 0, subkey = '') {
  const cpValue = safeNumber(codePoint);
  const cpSegment = typeof codePoint === 'string'
    ? `s:${escapeKeySegment(codePoint)}`
    : (Number.isFinite(cpValue) ? String(cpValue === 0 ? 0 : cpValue) : escapeKeySegment(safeString(codePoint)));
  const bucketValue = safeNumber(sizeBucketPx);
  const bucketSegment = Number.isFinite(bucketValue) ? String(bucketValue === 0 ? 0 : bucketValue) : '0';
  return `${escapeKeySegment(safeString(fontKeyId))}|${cpSegment}|${bucketSegment}|${escapeKeySegment(normalizeSubkey(subkey))}`;
}

export function glyphAtlasBatchKey(atlasPage, options = {}) {
  const page = requireNonNegativeInt(atlasPage, 'atlasPage');
  if (page > 0xffff) throw new RangeError(`atlasPage must fit texBinding[0..15] (0..65535), got ${page}`);
  let resolved;
  try {
    resolved = {
      programKind: options.programKind !== undefined ? options.programKind : PROGRAM_KIND.TEX_B,
      samplerMode: options.samplerMode !== undefined ? options.samplerMode : SAMPLER_MODE.TEXTURE_2D,
      targetId: options.targetId !== undefined ? options.targetId : 0,
      blendState: options.blendState !== undefined ? options.blendState : 0,
      scissorId: options.scissorId !== undefined ? options.scissorId : 0,
      fragVariant: options.fragVariant !== undefined ? options.fragVariant : 0,
      clipSetId: options.clipSetId !== undefined ? options.clipSetId : 0,
      texBinding: page,
      auxTexId: options.auxTexId !== undefined ? options.auxTexId : 0,
    };
  } catch (err) {
    let detail;
    try { detail = err && err.message ? err.message : String(err); } catch { detail = 'unreadable input'; }
    throw new TypeError(`glyphAtlasBatchKey: unreadable input (${detail})`);
  }
  // Object/function option values are a type error at this boundary (INV-6);
  // primitive values keep packBatchKey's RangeError range reporting (e.g. 1n).
  for (const [label, value] of Object.entries(resolved)) {
    if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
      throw new TypeError(`glyphAtlasBatchKey: ${label} expected a primitive option value, got ${typeof value}`);
    }
  }
  return packBatchKey(resolved);
}

function requireNonNegativeInt(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${formatForError(value)}`);
  }
  return value;
}

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function safeString(value, fallback = '') {
  try { return String(value); } catch { return fallback; }
}

function safeNumber(value) {
  try { return Number(value); } catch { return NaN; }
}

function formatForError(value) {
  try { return String(value); } catch { return typeof value; }
}

function normalizeBucket(value) {
  const n = safeNumber(value);
  return Number.isFinite(n) ? (n === 0 ? 0 : n) : 0;
}

function normalizeSubkey(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

function normalizeFontKeyId(value) {
  if (value == null) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '' && String(Number(trimmed)) === trimmed) return Number(trimmed);
    return value;
  }
  if (typeof value === 'number') return value === 0 ? 0 : value;
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') {
    const text = String(value);
    return String(Number(text)) === text ? Number(text) : text;
  }
  return String(value);
}

function escapeKeySegment(text) {
  return text.replace(/%/g, '%25').replace(/\|/g, '%7C');
}

function unescapeKeySegment(segment) {
  return segment.replace(/%7C/g, '|').replace(/%25/g, '%');
}

function guardedInputError(err, label) {
  if (err instanceof RangeError || err instanceof TypeError) return err;
  let detail;
  try { detail = err && err.message ? err.message : String(err); } catch { detail = 'unreadable input'; }
  return new TypeError(`${label}: unreadable input (${detail})`);
}

const REPLACEMENT_CODE_POINT = 0xfffd;

function normalizeSurrogate(key) {
  return typeof key === 'number' && key >= 0xd800 && key <= 0xdfff ? REPLACEMENT_CODE_POINT : key;
}

function normalizeCp(value) {
  const n = normalizeCodePoint(value);
  return n >= 0 ? normalizeSurrogate(n) : -1;
}

function normalizeCodePointOrKey(cp) {
  if (typeof cp === 'string') {
    if (cp.length === 0) return -1;
    const first = cp.codePointAt(0);
    const units = first > 0xffff ? 2 : 1;
    if (cp.length !== units) return cp;
    return normalizeSurrogate(first);
  }
  const n = normalizeCodePoint(cp);
  if (n >= 0) return normalizeSurrogate(n);
  if (typeof cp === 'number' && Number.isFinite(cp)) return normalizeSurrogate(Math.trunc(cp));
  return -1;
}

function extractUvParts(input) {
  const out = {};
  const uv = input.uv;
  if (uv && typeof uv === 'object') {
    out.u0 = uv.u0 !== undefined ? uv.u0 : uv[0];
    out.v0 = uv.v0 !== undefined ? uv.v0 : uv[1];
    if (uv.spanU !== undefined || uv[2] !== undefined) {
      out.spanU = uv.spanU !== undefined ? uv.spanU : uv[2];
      out.spanV = uv.spanV !== undefined ? uv.spanV : uv[3];
    } else {
      if (uv.u1 !== undefined) out.u1 = uv.u1;
      if (uv.v1 !== undefined) out.v1 = uv.v1;
    }
  }
  for (const k of [
    'u0', 'v0', 'u1', 'v1', 'spanU', 'spanV', 'widthPx', 'heightPx', 'w', 'h',
    'bearingX', 'bearingY', 'advance', 'advancePx', 'kern', 'kerning', 'scale',
    'texWidth', 'texHeight', 'atlasWidth', 'atlasHeight', 'texMode', 'texSubFlags',
    'cx0', 'cy0', 'cx1', 'cy1', 'tintable', 'clamp',
    'atlasPage', 'sizeBucketPx', 'sizeBucket', 'subkey', 'fontKeyId',
    'allowPageSwitch', 'fixedAtlasPage', 'placementOnly', 'texBinding', 'externalFixedUv',
  ]) {
    if (input[k] !== undefined) out[k] = input[k];
  }
  if (out.widthPx === undefined && out.w !== undefined) out.widthPx = out.w;
  if (out.heightPx === undefined && out.h !== undefined) out.heightPx = out.h;
  return out;
}

function applyUvPartsToRecord(record, parts, defaultTexWidth, defaultTexHeight) {
  const texW = finiteOr(Number(parts.texWidth !== undefined ? parts.texWidth : parts.atlasWidth), record.texWidth || defaultTexWidth);
  const texH = finiteOr(Number(parts.texHeight !== undefined ? parts.texHeight : parts.atlasHeight), record.texHeight || defaultTexHeight);
  if (Number.isFinite(texW) && texW > 0) record.texWidth = texW;
  if (Number.isFinite(texH) && texH > 0) record.texHeight = texH;

  let u0 = parts.u0 !== undefined ? Number(parts.u0) : record.u0;
  let v0 = parts.v0 !== undefined ? Number(parts.v0) : record.v0;
  if (!Number.isFinite(u0)) u0 = 0;
  if (!Number.isFinite(v0)) v0 = 0;
  let spanU = record.spanU;
  let spanV = record.spanV;
  if (parts.spanU !== undefined && Number.isFinite(Number(parts.spanU))) {
    spanU = Number(parts.spanU);
  } else if (parts.u1 !== undefined && Number.isFinite(Number(parts.u1))) {
    spanU = Number(parts.u1) - u0;
  } else if (parts.widthPx !== undefined && record.texWidth > 0) {
    spanU = Number(parts.widthPx) / record.texWidth;
  }
  if (parts.spanV !== undefined && Number.isFinite(Number(parts.spanV))) {
    spanV = Number(parts.spanV);
  } else if (parts.v1 !== undefined && Number.isFinite(Number(parts.v1))) {
    spanV = Number(parts.v1) - v0;
  } else if (parts.heightPx !== undefined && record.texHeight > 0) {
    spanV = Number(parts.heightPx) / record.texHeight;
  }

  record.u0 = u0;
  record.v0 = v0;
  record.spanU = spanU;
  record.spanV = spanV;
  record.u1 = u0 + spanU;
  record.v1 = v0 + spanV;

  if (parts.widthPx !== undefined && Number.isFinite(Number(parts.widthPx))) {
    record.widthPx = Number(parts.widthPx);
    record.w = record.widthPx;
  } else if (parts.spanU !== undefined && record.texWidth > 0) {
    record.widthPx = spanU * record.texWidth;
    record.w = record.widthPx;
  }
  if (parts.heightPx !== undefined && Number.isFinite(Number(parts.heightPx))) {
    record.heightPx = Number(parts.heightPx);
    record.h = record.heightPx;
  } else if (parts.spanV !== undefined && record.texHeight > 0) {
    record.heightPx = spanV * record.texHeight;
    record.h = record.heightPx;
  }

  if (parts.bearingX !== undefined && Number.isFinite(Number(parts.bearingX))) record.bearingX = Number(parts.bearingX);
  if (parts.bearingY !== undefined && Number.isFinite(Number(parts.bearingY))) record.bearingY = Number(parts.bearingY);
  if (parts.advance !== undefined && Number.isFinite(Number(parts.advance))) {
    record.advance = Number(parts.advance);
    record.advancePx = record.advance;
  } else if (parts.advancePx !== undefined && Number.isFinite(Number(parts.advancePx))) {
    record.advance = Number(parts.advancePx);
    record.advancePx = record.advance;
  }
  if (parts.kern !== undefined && Number.isFinite(Number(parts.kern))) {
    record.kern = Number(parts.kern);
    record.kerning = record.kern;
  } else if (parts.kerning !== undefined && Number.isFinite(Number(parts.kerning))) {
    record.kern = Number(parts.kerning);
    record.kerning = record.kern;
  }
  if (parts.scale !== undefined && Number.isFinite(Number(parts.scale))) {
    record.scale = Number(parts.scale);
    record.scaleX = record.scale;
    record.scaleY = record.scale;
  }
  if (parts.texMode !== undefined && Number.isFinite(Number(parts.texMode))) record.texMode = Number(parts.texMode);
  if (parts.texSubFlags !== undefined && Number.isFinite(Number(parts.texSubFlags))) record.texSubFlags = Number(parts.texSubFlags);
  if (parts.tintable !== undefined) record.tintable = Boolean(parts.tintable);
  const cxKeys = ['cx0', 'cy0', 'cx1', 'cy1'];
  const cxRaw = [parts.cx0, parts.cy0, parts.cx1, parts.cy1];
  for (let i = 0; i < 4; i += 1) {
    if (cxRaw[i] !== undefined && Number.isFinite(safeNumber(cxRaw[i]))) record[cxKeys[i]] = safeNumber(cxRaw[i]);
  }
  if (parts.clamp && typeof parts.clamp.length === 'number' && parts.clamp.length >= 4) {
    for (let i = 0; i < 4; i += 1) {
      const n = safeNumber(parts.clamp[i]);
      if (Number.isFinite(n)) record[cxKeys[i]] = n;
    }
  }
}

export class GlyphAtlasTable {
  constructor(options = {}) {
    if (typeof options === 'number') options = { capacity: options };
    if (options == null || typeof options !== 'object') options = {};
    this.capacity = requireNonNegativeInt(options.capacity !== undefined ? options.capacity : DEFAULT_ATLAS_CAPACITY, 'capacity');
    this.pageCapacity = options.pageCapacity !== undefined
      ? requireNonNegativeInt(options.pageCapacity, 'pageCapacity')
      : (options.perPageCapacity !== undefined ? requireNonNegativeInt(options.perPageCapacity, 'perPageCapacity') : this.capacity);
    this.maxPages = options.maxPages !== undefined
      ? requireNonNegativeInt(options.maxPages, 'maxPages')
      : (options.maxAtlasPages !== undefined ? requireNonNegativeInt(options.maxAtlasPages, 'maxAtlasPages') : 0x10000);
    this.maxPages = Math.min(this.maxPages, 0x10000);
    this.atlasPageSize = finiteOr(Number(options.atlasPageSize !== undefined ? options.atlasPageSize : options.pageSize), DEFAULT_ATLAS_PAGE_SIZE);
    this.atlasWidth = finiteOr(Number(options.atlasWidth !== undefined ? options.atlasWidth : options.texWidth), this.atlasPageSize);
    this.atlasHeight = finiteOr(Number(options.atlasHeight !== undefined ? options.atlasHeight : options.texHeight), this.atlasPageSize);
    this.sizeQuantumPx = finiteOr(Number(options.sizeQuantumPx), 0.5);
    this.defaultFontKeyId = normalizeFontKeyId(options.fontKeyId !== undefined ? options.fontKeyId : 0);
    this.overflowMode = options.overflowMode || (options.autoPageSwitch === false ? 'overflow' : 'switch-page');
    this.glyphSource = options.glyphSource || null;

    this._records = [];
    this._index = new Map();
    this._subkeyIndex = new Map();
    this._glyphKeyIndex = new Map();
    this._pageCounts = new Map();
    this._pageLimits = new Map();
    this._activePage = 0;
    this._fixedIds = new Map();
    this._nextFixedId = 1;
    this._advanceMap = new Map();
    this._advanceSource = null;
    this._kernExplicit = new Map();
    this._metricsRev = options.metricsRev !== undefined ? options.metricsRev : undefined;
    this._epoch = options.epoch !== undefined ? options.epoch : (options.fontGeneration !== undefined ? options.fontGeneration : undefined);

    if (options.entries) this.registerBatch(options.entries);
    if (options.advances) this.registerAdvances(options.advances, options.fontKeyId);
    if (options.kerning || options.kerningTable) this.registerKerning(options.kerning || options.kerningTable, options.fontKeyId);
  }

  get size() {
    return this._records.length;
  }

  get count() {
    return this._records.length;
  }

  get records() {
    return this._records.slice();
  }

  get epoch() {
    return this._epoch;
  }

  get fontGeneration() {
    return this._epoch;
  }

  get metricsRev() {
    return this._metricsRev;
  }

  get activeAtlasPage() {
    return this._activePage;
  }

  bindGeneration(epochOrSource, metricsRev) {
    if (epochOrSource && typeof epochOrSource === 'object') {
      this._epoch = epochOrSource.epoch !== undefined ? epochOrSource.epoch : epochOrSource.fontGeneration;
      if (epochOrSource.metricsRev !== undefined) this._metricsRev = epochOrSource.metricsRev;
    } else {
      this._epoch = epochOrSource;
      if (metricsRev !== undefined) this._metricsRev = metricsRev;
    }
    return this;
  }

  sizeBucketOf(sizePx) {
    return quantizeSizeBucketPx(sizePx, this.sizeQuantumPx);
  }

  resolveSizeBucketPx(fontSizePx) {
    return this.sizeBucketOf(fontSizePx);
  }

  _bucketOfValue(v) {
    return normalizeBucket(v);
  }

  _parseLookupArgs(a, b, c, d) {
    if (a != null && typeof a === 'object') {
      const fk = normalizeFontKeyId(a.fontKeyId !== undefined ? a.fontKeyId : this.defaultFontKeyId);
      let cp = a.codePoint !== undefined ? a.codePoint : (a.cp !== undefined ? a.cp : (a.ch !== undefined ? a.ch : a.glyphId));
      const hasGlyphKeyOnly = a.glyphKey !== undefined && a.codePoint === undefined && a.cp === undefined && a.ch === undefined && a.glyphId === undefined;
      let keyCp = hasGlyphKeyOnly ? a.glyphKey : normalizeCodePointOrKey(cp);
      const bucket = a.sizeBucketPx !== undefined ? normalizeBucket(a.sizeBucketPx) : (a.sizeBucket !== undefined ? normalizeBucket(a.sizeBucket) : (a.fontSizePx !== undefined ? this.sizeBucketOf(a.fontSizePx) : this._bucketOfValue(b)));
      const subkey = a.subkey !== undefined ? normalizeSubkey(a.subkey) : normalizeSubkey(a.variantKey || '');
      const rawStringCp = hasGlyphKeyOnly
        ? (typeof a.glyphKey === 'string' ? a.glyphKey : null)
        : (typeof cp === 'string' ? cp : null);
      if (!hasGlyphKeyOnly && typeof keyCp === 'number' && rawStringCp !== null && rawStringCp.length > 0 && !(rawStringCp.codePointAt(0) > 0xffff && rawStringCp.length === 2)) {
        keyCp = rawStringCp;
      }
      return [fk, keyCp, bucket, subkey, a.atlasPage, rawStringCp];
    }
    if (b === undefined && (typeof a === 'number' || typeof a === 'string')) {
      let cp = normalizeCodePointOrKey(a);
      const raw = typeof a === 'string' ? a : null;
      if (typeof cp === 'number' && raw !== null && raw.length > 0 && !(raw.codePointAt(0) > 0xffff && raw.length === 2)) cp = raw;
      return [this.defaultFontKeyId, cp, this._bucketOfValue(c), normalizeSubkey(d), undefined, raw];
    }
    const fk = normalizeFontKeyId(a !== undefined ? a : this.defaultFontKeyId);
    let keyCp = normalizeCodePointOrKey(b);
    const bucket = this._bucketOfValue(c);
    const subkey = normalizeSubkey(d);
    const rawStringCp = typeof b === 'string' ? b : null;
    if (typeof keyCp === 'number' && rawStringCp !== null && rawStringCp.length > 0 && !(rawStringCp.codePointAt(0) > 0xffff && rawStringCp.length === 2)) {
      keyCp = rawStringCp;
    }
    return [fk, keyCp, bucket, subkey, undefined, rawStringCp];
  }

  _bucketMapFor(fontKeyId, keyCp, create) {
    fontKeyId = normalizeFontKeyId(fontKeyId);
    let byCp = this._index.get(fontKeyId);
    if (!byCp) {
      if (!create) return null;
      byCp = new Map();
      this._index.set(fontKeyId, byCp);
    }
    let byBucket = byCp.get(keyCp);
    if (!byBucket && create) {
      byBucket = new Map();
      byCp.set(keyCp, byBucket);
    }
    return byBucket || null;
  }

  _findRecord(fontKeyId, keyCp, bucket, subkey) {
    fontKeyId = normalizeFontKeyId(fontKeyId);
    keyCp = typeof keyCp === 'number' ? normalizeCodePointOrKey(keyCp) : keyCp;
    if (subkey) {
      let byFont = this._subkeyIndex.get(subkey);
      if (!byFont) return null;
      let byCp = byFont.get(fontKeyId);
      if (!byCp) return null;
      let byBucket = byCp.get(keyCp);
      if (!byBucket) return null;
      return byBucket.get(bucket) || null;
    }
    const byBucket = this._bucketMapFor(fontKeyId, keyCp, false);
    return byBucket ? (byBucket.get(bucket) || null) : null;
  }

  _insertRecord(keyCp, bucket, subkey, record) {
    keyCp = typeof keyCp === 'number' ? normalizeCodePointOrKey(keyCp) : keyCp;
    if (subkey) {
      let byFont = this._subkeyIndex.get(subkey);
      if (!byFont) { byFont = new Map(); this._subkeyIndex.set(subkey, byFont); }
      let byCp = byFont.get(record.fontKeyId);
      if (!byCp) { byCp = new Map(); byFont.set(record.fontKeyId, byCp); }
      let byBucket = byCp.get(keyCp);
      if (!byBucket) { byBucket = new Map(); byCp.set(keyCp, byBucket); }
      byBucket.set(bucket, record);
    } else {
      const byBucket = this._bucketMapFor(record.fontKeyId, keyCp, true);
      byBucket.set(bucket, record);
    }
    if (record.glyphKey !== undefined && record.glyphKey !== null) {
      const glyphKey = String(record.glyphKey);
      let byFont = this._glyphKeyIndex.get(glyphKey);
      if (!byFont || typeof byFont.get !== 'function' || typeof byFont.set !== 'function') {
        byFont = new Map();
        this._glyphKeyIndex.set(glyphKey, byFont);
      }
      const fontId = normalizeFontKeyId(record.fontKeyId);
      let byBucket = byFont.get(fontId);
      if (!byBucket || typeof byBucket.get !== 'function') { byBucket = new Map(); byFont.set(fontId, byBucket); }
      let bySubkey = byBucket.get(record.sizeBucketPx);
      if (!bySubkey || typeof bySubkey.get !== 'function') { bySubkey = new Map(); byBucket.set(record.sizeBucketPx, bySubkey); }
      bySubkey.set(record.subkey || '', record);
    }
  }

  _glyphKeyLookup(glyphKey, fontKeyId, bucket, subkey) {
    const byFont = this._glyphKeyIndex.get(glyphKey);
    if (!byFont || typeof byFont.get !== 'function') return null;
    const byBucket = byFont.get(normalizeFontKeyId(fontKeyId));
    if (!byBucket || typeof byBucket.get !== 'function') return null;
    const bySubkey = byBucket.get(bucket);
    if (!bySubkey || typeof bySubkey.get !== 'function') return null;
    return bySubkey.get(subkey || '') || null;
  }

  _fillResult(ok, status, code, record, requestedPage, actualPage, overflow, pageSwitched, fromPage) {
    const resolvedPage = record ? record.atlasPage : actualPage;
    const resolvedIndex = record ? record.index : -1;
    return {
      ok,
      status,
      reason: status,
      code,
      overflow: Boolean(overflow),
      pageSwitched: Boolean(pageSwitched),
      fromPage: fromPage !== undefined ? fromPage : actualPage,
      requestedPage: requestedPage !== undefined ? requestedPage : resolvedPage,
      atlasPage: resolvedPage,
      page: resolvedPage,
      index: resolvedIndex,
      slotIndex: resolvedIndex,
      record: record || null,
      entry: record || null,
    };
  }

  lookup(a, b, c, d) {
    const [fk, keyCp, bucket, subkey, pageFilter, rawStringCp] = this._parseLookupArgs(a, b, c, d);
    const rec = this._findRecord(fk, keyCp, bucket, subkey);
    if (rec) {
      if (pageFilter !== undefined && rec.atlasPage !== pageFilter) return null;
      if (typeof keyCp === 'string' && rec.glyphId !== keyCp && rec.glyphId !== rawStringCp) return null;
      return rec;
    }
    if (subkey === '' && typeof keyCp === 'string') {
      const byGlyph = this._glyphKeyLookup(keyCp, fk, bucket, '');
      if (byGlyph && (pageFilter === undefined || byGlyph.atlasPage === pageFilter)) return byGlyph;
    }
    if (typeof rawStringCp === 'string' && rawStringCp.length > 0) {
      const byGlyph = this._glyphKeyLookup(rawStringCp, fk, bucket, subkey);
      if (byGlyph && (pageFilter === undefined || byGlyph.atlasPage === pageFilter)) return byGlyph;
      const numCp = normalizeCodePointOrKey(rawStringCp);
      if (typeof numCp === 'number' && numCp !== keyCp && Array.from(rawStringCp).length === 1) {
        const numRec = this._findRecord(fk, numCp, bucket, subkey);
        if (numRec && (pageFilter === undefined || numRec.atlasPage === pageFilter)) return numRec;
      }
    }
    return null;
  }

  get(a, b, c, d) {
    return this.lookup(a, b, c, d);
  }

  find(a, b, c) {
    return this.lookup(a, b, c);
  }

  lookupRecord(a, b, c) {
    return this.lookup(a, b, c);
  }

  has(a, b, c) {
    return this.lookup(a, b, c) !== null;
  }

  getByIndex(index) {
    if (!Number.isInteger(index) || index < 0) return null;
    return this._records[index] || null;
  }

  getEntry(a, b, c) {
    if (typeof a === 'number' && Number.isInteger(a) && b === undefined) return this.getByIndex(a);
    return this.lookup(a, b, c);
  }

  indexOf(a, b, c) {
    const rec = this.lookup(a, b, c);
    return rec ? rec.index : -1;
  }

  fixedIdOf(a, b, c) {
    const rec = this.lookup(a, b, c);
    if (!rec) return -1;
    let id = this._fixedIds.get(rec);
    if (id === undefined) {
      id = this._nextFixedId;
      this._nextFixedId += 1;
      this._fixedIds.set(rec, id);
    }
    return id;
  }

  getFixedIndex(a, b, c) {
    return this.fixedIdOf(a, b, c);
  }

  _limitOnPage(page, explicitLimit) {
    if (explicitLimit !== undefined && explicitLimit !== null) {
      const n = requireNonNegativeInt(explicitLimit, 'pageLimit');
      this._pageLimits.set(page, n);
      return n;
    }
    if (this._pageLimits.has(page)) return this._pageLimits.get(page);
    return Math.min(this.capacity, this.pageCapacity);
  }

  pageCount(atlasPage) {
    if (atlasPage === undefined || atlasPage === null) {
      throw new RangeError('atlasPage: expected non-negative integer, got undefined');
    }
    requireNonNegativeInt(atlasPage, 'atlasPage');
    return this._pageCounts.get(atlasPage) || 0;
  }

  setPageLimit(atlasPage, limit) {
    this._limitOnPage(requireNonNegativeInt(atlasPage, 'atlasPage'), limit);
    return this;
  }

  register(a, b, c, d, e) {
    let fk;
    let rawCp;
    let bucket = 0;
    let subkey = '';
    let glyphKey;
    let explicitPage;
    let pageLimit;
    let parts;

    if (a != null && typeof a === 'object') {
      const input = a;
      fk = input.fontKeyId !== undefined ? input.fontKeyId : this.defaultFontKeyId;
      glyphKey = input.glyphKey;
      if (input.key !== undefined && typeof input.key === 'string') {
        const parsed = this._parseKeyString(input.key);
        rawCp = input.codePoint !== undefined ? input.codePoint : parsed.cp;
        if (input.codePoint === undefined && parsed.isAliasCp && glyphKey === undefined) glyphKey = parsed.cp;
        if (input.fontKeyId === undefined) fk = parsed.fk;
        if (input.sizeBucketPx === undefined) bucket = parsed.bucket;
        if (input.subkey === undefined && parsed.subkey !== '') subkey = parsed.subkey;
      }
      if (rawCp === undefined) rawCp = input.codePoint !== undefined ? input.codePoint : (input.cp !== undefined ? input.cp : (input.ch !== undefined ? input.ch : (input.glyphId !== undefined && input.glyphKey === undefined ? input.glyphId : undefined)));
      if (input.sizeBucketPx !== undefined) bucket = input.sizeBucketPx;
      else if (input.sizeBucket !== undefined) bucket = input.sizeBucket;
      else if (bucket === 0 && input.fontSizePx !== undefined) bucket = this.sizeBucketOf(input.fontSizePx);
      subkey = input.subkey !== undefined ? normalizeSubkey(input.subkey) : (input.variantKey !== undefined ? normalizeSubkey(input.variantKey || '') : subkey);
      explicitPage = input.atlasPage !== undefined ? input.atlasPage : (input.page !== undefined && Number.isInteger(input.page) ? input.page : undefined);
      pageLimit = input.pageLimit !== undefined ? input.pageLimit : input.maxOnPage;
      parts = extractUvParts(input);
    } else if (b != null && typeof b === 'object') {
      rawCp = a;
      fk = this.defaultFontKeyId;
      const input = b;
      if (input.fontKeyId !== undefined) fk = input.fontKeyId;
      if (input.codePoint !== undefined || input.cp !== undefined || input.ch !== undefined) {
        rawCp = input.codePoint !== undefined ? input.codePoint : (input.cp !== undefined ? input.cp : input.ch);
      }
      bucket = input.sizeBucketPx !== undefined ? input.sizeBucketPx : (c != null ? normalizeBucket(c) : (input.fontSizePx !== undefined ? this.sizeBucketOf(input.fontSizePx) : 0));
      subkey = input.subkey !== undefined ? normalizeSubkey(input.subkey) : normalizeSubkey(c);
      glyphKey = input.glyphKey;
      explicitPage = input.atlasPage !== undefined ? input.atlasPage : (input.page !== undefined && Number.isInteger(input.page) ? input.page : undefined);
      pageLimit = input.pageLimit !== undefined ? input.pageLimit : input.maxOnPage;
      parts = extractUvParts(input);
    } else {
      const singleCodePoint = b === undefined && (typeof a === 'number' || typeof a === 'string');
      fk = singleCodePoint || a === undefined ? this.defaultFontKeyId : a;
      rawCp = singleCodePoint ? a : b;
      if (c != null && typeof c === 'object') {
        parts = extractUvParts(c);
        if (d != null && typeof d === 'object') parts = Object.assign(parts, extractUvParts(d));
        bucket = parts.sizeBucketPx !== undefined ? parts.sizeBucketPx : (parts.sizeBucket !== undefined ? parts.sizeBucket : 0);
        if (d !== undefined && (d == null || typeof d !== 'object')) subkey = normalizeSubkey(d);
      } else {
        bucket = c != null ? normalizeBucket(c) : 0;
        parts = d != null && typeof d === 'object' ? extractUvParts(d) : {};
        if (e != null && typeof e === 'object') parts = Object.assign(parts, extractUvParts(e));
        if (d !== undefined && (d == null || typeof d !== 'object')) subkey = normalizeSubkey(d);
      }
      if (parts.subkey !== undefined) subkey = normalizeSubkey(parts.subkey);
      if (parts.fontKeyId !== undefined) fk = parts.fontKeyId;
      glyphKey = d && typeof d === 'object' ? d.glyphKey : (e && typeof e === 'object' ? e.glyphKey : undefined);
      explicitPage = d && typeof d === 'object' && d.atlasPage !== undefined ? d.atlasPage : (e && typeof e === 'object' ? e.atlasPage : undefined);
      pageLimit = d && typeof d === 'object' ? d.pageLimit : (e && typeof e === 'object' ? e.pageLimit : undefined);
    }

    bucket = normalizeBucket(bucket);
    subkey = normalizeSubkey(subkey);
    fk = normalizeFontKeyId(fk);
    let keyCp = glyphKey !== undefined && glyphKey !== null && (rawCp === undefined || typeof normalizeCodePointOrKey(rawCp) === 'string')
      ? glyphKey
      : normalizeCodePointOrKey(rawCp);
    if (glyphKey !== undefined && glyphKey !== null && typeof keyCp === 'number' && typeof rawCp === 'string' && rawCp.length > 0 && !(rawCp.codePointAt(0) > 0xffff && rawCp.length === 2)) {
      keyCp = rawCp;
    }
    const cpForLookup = keyCp;

    const existing = subkey === '' ? this._findRecord(fk, cpForLookup, bucket, '') : this._findRecord(fk, cpForLookup, bucket, subkey);
    if (existing) {
      if (explicitPage !== undefined && explicitPage !== existing.atlasPage) {
        return this._fillResult(false, ATLAS_OVERFLOW.INVALID_ENTRY, ATLAS_RESULT_CODE.INVALID_ENTRY, existing, existing.atlasPage, existing.atlasPage, false, false, existing.atlasPage);
      }
      if (parts) {
        applyUvPartsToRecord(existing, parts, this.atlasWidth, this.atlasHeight);
        existing.page = existing.atlasPage;
        existing.texLayer = existing.atlasPage;
      }
      const adv = this._lookupAdvanceOnly(fk, keyCp);
      if (existing.advance === 0 && adv !== undefined) {
        existing.advance = adv;
        existing.advancePx = adv;
      }
      return this._fillResult(true, ATLAS_OVERFLOW.OK, ATLAS_RESULT_CODE.OK, existing, existing.atlasPage, existing.atlasPage, false, false, existing.atlasPage);
    }

    let page = explicitPage !== undefined ? explicitPage : this._activePage;
    requireNonNegativeInt(page, 'atlasPage');
    const fromPage = page;
    let pageSwitched = false;

    const fixedExternalPage = explicitPage !== undefined && !(parts && parts.placementOnly === true);
    const switchAllowedExplicitly = Boolean(parts && parts.allowPageSwitch === true && !fixedExternalPage);
    const explicitNoSwitch = Boolean(parts && parts.allowPageSwitch === false) || (fixedExternalPage && !switchAllowedExplicitly);
    const pageSwitchAllowed = this.overflowMode !== 'overflow'
      && !explicitNoSwitch;

    while (this.pageCount(page) >= this._limitOnPage(page, pageLimit)) {
      if (!pageSwitchAllowed || (fixedExternalPage && parts && parts.externalFixedUv === true)) {
        if (fixedExternalPage && parts && parts.externalFixedUv === true && (!parts || parts.allowPageSwitch !== false) && this.size + 1 <= this.capacity) {
          break;
        }
        return this._fillResult(false, ATLAS_OVERFLOW.PAGE_FULL, ATLAS_RESULT_CODE.PAGE_FULL, null, page, page, true, false, fromPage);
      }
      const nextPage = page + 1;
      if (nextPage >= this.maxPages) {
        return this._fillResult(false, ATLAS_OVERFLOW.MAX_PAGES, ATLAS_RESULT_CODE.MAX_PAGES_EXCEEDED, null, page, page, true, false, fromPage);
      }
      if (this.size + 1 > this.capacity) {
        return this._fillResult(false, ATLAS_OVERFLOW.CAPACITY_EXCEEDED, ATLAS_RESULT_CODE.CAPACITY_EXCEEDED, null, page, page, true, false, fromPage);
      }
      if (this.pageCount(nextPage) >= this._limitOnPage(nextPage, pageLimit)) {
        page = nextPage;
        continue;
      }
      page = nextPage;
      pageSwitched = true;
    }

    if (this.size >= this.capacity) {
      return this._fillResult(false, ATLAS_OVERFLOW.CAPACITY_EXCEEDED, ATLAS_RESULT_CODE.CAPACITY_EXCEEDED, null, page, page, true, pageSwitched, fromPage);
    }

    const cpNorm = normalizeCp(rawCp);
    const canonicalCpForKey = typeof keyCp === 'number' ? normalizeCodePointOrKey(keyCp) : keyCp;
    const codePointValue = cpNorm >= 0 ? cpNorm : (typeof canonicalCpForKey === 'number' ? normalizeSurrogate(canonicalCpForKey) : 0);
    const advanceFromTable = this._lookupAdvanceOnly(fk, codePointValue);
    const record = {
      key: makeGlyphAtlasKey(fk, canonicalCpForKey, bucket, subkey),
      index: this._records.length,
      slotIndex: 0,
      glyphIndex: 0,
      fixedId: this._nextFixedId++,
      fontKeyId: fk,
      codePoint: codePointValue,
      cp: codePointValue,
      sizeBucketPx: bucket,
      subkey,
      glyphKey: glyphKey !== undefined ? glyphKey : codePointValue,
      glyphId: canonicalCpForKey,
      atlasPage: page,
      page,
      texLayer: page,
      texBinding: page,
      u0: 0, v0: 0, u1: 0, v1: 0, spanU: 0, spanV: 0,
      widthPx: 0, heightPx: 0, w: 0, h: 0,
      bearingX: 0, bearingY: 0,
      advance: advanceFromTable !== undefined ? advanceFromTable : 0,
      advancePx: advanceFromTable !== undefined ? advanceFromTable : 0,
      kern: 0, kerning: 0,
      scale: 1, scaleX: 1, scaleY: 1,
      texWidth: this.atlasWidth, texHeight: this.atlasHeight,
      texMode: TEX_MODE.WHITE_ALPHA_MASK, texSubFlags: 0, tintable: true,
      cx0: undefined, cy0: undefined, cx1: undefined, cy1: undefined,
    };
    record.slotIndex = record.index;
    record.glyphIndex = record.index;
    this._fixedIds.set(record, record.fixedId);

    if (parts) applyUvPartsToRecord(record, parts, this.atlasWidth, this.atlasHeight);
    record.atlasPage = page;
    record.page = page;
    record.texLayer = page;
    record.texBinding = parts && parts.texBinding !== undefined ? parts.texBinding : page;
    if (record.spanU === 0 && record.widthPx > 0 && record.texWidth > 0) {
      record.spanU = record.widthPx / record.texWidth;
      record.u1 = record.u0 + record.spanU;
    }
    if (record.spanV === 0 && record.heightPx > 0 && record.texHeight > 0) {
      record.spanV = record.heightPx / record.texHeight;
      record.v1 = record.v0 + record.spanV;
    }

    this._records.push(record);
    this._incrementPage(page);
    if (explicitPage === undefined) this._activePage = page;
    this._insertRecord(keyCp, bucket, subkey, record);
    return this._fillResult(true, ATLAS_OVERFLOW.OK, ATLAS_RESULT_CODE.OK, record, fromPage, page, false, pageSwitched, fromPage);
  }

  _incrementPage(page) {
    this._pageCounts.set(page, (this._pageCounts.get(page) || 0) + 1);
  }

  registerOrLookup(a, b, c, d) {
    return this.register(a, b, c, d);
  }

  lookupOrRegister(query, codePoint, sizeBucketPx, factoryOrMeta) {
    let existing;
    if (query != null && typeof query === 'object') {
      existing = this.lookup(query);
      if (existing) return this._fillResult(true, ATLAS_OVERFLOW.OK, ATLAS_RESULT_CODE.OK, existing, existing.atlasPage, existing.atlasPage, false, false, existing.atlasPage);
    } else {
      existing = this.lookup(query, codePoint, sizeBucketPx);
      if (existing) return this._fillResult(true, ATLAS_OVERFLOW.OK, ATLAS_RESULT_CODE.OK, existing, existing.atlasPage, existing.atlasPage, false, false, existing.atlasPage);
    }

    let meta = typeof factoryOrMeta === 'function'
      ? factoryOrMeta(query, codePoint, sizeBucketPx)
      : factoryOrMeta;
    if (!meta && this.glyphSource) {
      meta = this._queryGlyphSource(query, codePoint, sizeBucketPx);
    }
    if (!meta) {
      return this._fillResult(false, ATLAS_OVERFLOW.MISSING_SOURCE, ATLAS_RESULT_CODE.MISSING_SOURCE, null, 0, 0, false, false, 0);
    }
    const input = Object.assign({}, meta);
    if (input.atlasPage !== undefined && input.externalFixedUv === undefined && input.allowPageSwitch === undefined) {
      input.externalFixedUv = true;
    }
    if (query != null && typeof query === 'object') {
      if (input.fontKeyId === undefined) input.fontKeyId = query.fontKeyId !== undefined ? query.fontKeyId : this.defaultFontKeyId;
      if (input.codePoint === undefined && input.cp === undefined && input.ch === undefined && input.glyphKey === undefined) {
        input.codePoint = query.codePoint !== undefined ? query.codePoint : query.cp;
      }
      if (input.sizeBucketPx === undefined) {
        input.sizeBucketPx = query.sizeBucketPx !== undefined ? query.sizeBucketPx : (sizeBucketPx !== undefined ? sizeBucketPx : 0);
      }
    } else {
      if (input.fontKeyId === undefined) input.fontKeyId = query !== undefined ? query : this.defaultFontKeyId;
      if (input.codePoint === undefined) input.codePoint = codePoint;
      if (input.sizeBucketPx === undefined) input.sizeBucketPx = sizeBucketPx !== undefined ? sizeBucketPx : 0;
    }
    return this.register(input);
  }

  _queryGlyphSource(fontKeyId, codePoint, sizeBucketPx, extra) {
    const src = this.glyphSource;
    if (!src) return null;
    let rec = null;
    if (typeof src === 'function') {
      rec = src(fontKeyId, codePoint, sizeBucketPx, extra);
    } else if (typeof src.getGlyph === 'function') {
      rec = src.getGlyph(fontKeyId, codePoint, sizeBucketPx, extra);
    } else if (typeof src.get === 'function') {
      rec = src.get(fontKeyId, codePoint, sizeBucketPx, extra);
    }
    return rec || null;
  }

  resolveFromGlyphSource(fontKeyIdOrQuery, codePoint, sizeBucketPx) {
    const found = this.lookup(fontKeyIdOrQuery, codePoint, sizeBucketPx);
    if (found) return found;
    if (!this.glyphSource) return null;
    let fk = fontKeyIdOrQuery;
    let cp = codePoint;
    let bucket = sizeBucketPx;
    if (fontKeyIdOrQuery != null && typeof fontKeyIdOrQuery === 'object') {
      const q = fontKeyIdOrQuery;
      fk = q.fontKeyId !== undefined ? q.fontKeyId : this.defaultFontKeyId;
      cp = q.codePoint !== undefined ? q.codePoint : (q.cp !== undefined ? q.cp : q.ch);
      bucket = q.sizeBucketPx !== undefined ? q.sizeBucketPx : this.sizeBucketOf(q.fontSizePx || 0);
    }
    const cpNorm = normalizeCp(cp);
    const normCp = cpNorm >= 0 ? cpNorm : cp;
    const normBucket = bucket !== undefined ? bucket : 0;
    const meta = this._queryGlyphSource(fk, normCp, normBucket, fontKeyIdOrQuery);
    if (!meta) return null;
    const input = Object.assign({}, meta);
    if (input.fontKeyId === undefined) input.fontKeyId = fk;
    if (input.codePoint === undefined && input.glyphKey === undefined) input.codePoint = normCp;
    if (input.sizeBucketPx === undefined) input.sizeBucketPx = normBucket;
    if (input.atlasPage !== undefined && input.externalFixedUv === undefined && input.allowPageSwitch === undefined) {
      input.externalFixedUv = true;
    }
    const res = this.register(input);
    return res.ok ? res.record : null;
  }

  registerFromGlyphSource(fontKeyIdOrQuery, codePoint, sizeBucketPx) {
    return this.resolveFromGlyphSource(fontKeyIdOrQuery, codePoint, sizeBucketPx);
  }

  getOrCreate(fontKeyIdOrQuery, codePoint, sizeBucketPx) {
    return this.resolveFromGlyphSource(fontKeyIdOrQuery, codePoint, sizeBucketPx);
  }

  // Explicit-sizeBucketPx calls are exact-bucket only (miss -> null) so a
  // wrong-size glyph is never substituted; omit the bucket for any-bucket.
  getGlyph(fontKeyId, codePoint, sizeBucketPx) {
    if (sizeBucketPx !== undefined) {
      return this.lookup(fontKeyId, codePoint, sizeBucketPx);
    }
    const byBucket = this._bucketMapFor(fontKeyId, normalizeCodePointOrKey(codePoint), false);
    if (byBucket && byBucket.size > 0) {
      return byBucket.values().next().value || null;
    }
    return null;
  }

  registerBatch(entries) {
    const out = [];
    if (!entries) return out;
    if (typeof entries === 'string' || typeof entries === 'number' || typeof entries === 'boolean' || typeof entries === 'bigint' || typeof entries === 'symbol') return out;
    let list;
    try {
      list = typeof entries[Symbol.iterator] === 'function' ? entries : Object.values(entries);
    } catch (err) {
      throw guardedInputError(err, 'registerBatch');
    }
    for (const item of list) {
      if (item == null) continue;
      let r;
      if (Array.isArray(item)) {
        r = this.register(item[0], item[1], item[2], item[3]);
      } else if (typeof item === 'object' || typeof item === 'number' || typeof item === 'string') {
        r = this.register(item);
      } else {
        continue;
      }
      out.push(r.record);
    }
    return out;
  }

  _parseKeyString(key) {
    const parts = safeString(key).split('|');
    const fkPart = parts.length >= 1 ? unescapeKeySegment(parts[0]) : '';
    const cpPart = parts.length >= 2 ? unescapeKeySegment(parts[1]) : '';
    const cpNumber = safeNumber(cpPart);
    const isAliasCp = cpPart.startsWith('s:');
    return {
      fk: parts.length >= 3 && /^-?\d+(\.\d+)?$/.test(fkPart) ? Number(fkPart) : fkPart,
      cp: isAliasCp ? cpPart.slice(2) : (Number.isFinite(cpNumber) && String(cpNumber) === cpPart ? cpNumber : (parts.length >= 2 ? cpPart : 0)),
      isAliasCp,
      bucket: parts.length >= 3 ? normalizeBucket(unescapeKeySegment(parts[2])) : 0,
      subkey: parts.length >= 4 ? normalizeSubkey(unescapeKeySegment(parts.slice(3).join('|'))) : '',
    };
  }

  _lookupAdvanceOnly(fontKeyId, cp) {
    if (typeof cp !== 'number') return undefined;
    fontKeyId = normalizeFontKeyId(fontKeyId);
    const byFont = this._advanceMap.get(fontKeyId);
    if (byFont && byFont.has(cp)) return byFont.get(cp);
    if (byFont && fontKeyId !== this.defaultFontKeyId && this._advanceMap.get(this.defaultFontKeyId)?.has(cp)) {
      return undefined;
    }
    return undefined;
  }

  registerAdvance(fontKeyId, codePoint, advance) {
    let fk = fontKeyId;
    let cp = codePoint;
    let value = advance;
    if (advance === undefined && codePoint !== undefined) {
      cp = fontKeyId;
      value = codePoint;
      fk = this.defaultFontKeyId;
    }
    fk = normalizeFontKeyId(fk);
    const normCp = normalizeCp(cp);
    const num = Number(value);
    if (normCp < 0 || !Number.isFinite(num)) return false;
    let inner = this._advanceMap.get(fk);
    if (!inner) {
      inner = new Map();
      this._advanceMap.set(fk, inner);
    }
    inner.set(normCp, Math.fround(num));
    const byBucket = this._bucketMapFor(fk, normCp, false);
    if (byBucket) {
      for (const rec of byBucket.values()) {
        rec.advance = Math.fround(num);
        rec.advancePx = rec.advance;
      }
    }
    return true;
  }

  registerAdvances(a, b) {
    let fk = this.defaultFontKeyId;
    let source = a;
    if (b !== undefined) {
      fk = a !== undefined ? a : this.defaultFontKeyId;
      source = b;
    }
    if (source == null) return 0;
    if (typeof source.getCharAdvance === 'function' || typeof source.resolveBaseAdvance === 'function') {
      this._advanceSource = source;
      return 0;
    }
    let count = 0;
    if (source instanceof Map || (typeof source.get === 'function' && typeof source.forEach === 'function')) {
      for (const [k, v] of source) {
        if (v instanceof Map || (v != null && typeof v === 'object' && typeof v.get === 'function')) {
          for (const [cpRaw, advRaw] of v) {
            const adv = advRaw && typeof advRaw === 'object' ? (advRaw.advance !== undefined ? advRaw.advance : advRaw.width) : advRaw;
            if (this.registerAdvance(k, cpRaw, Number(adv))) count += 1;
          }
        } else if (typeof v === 'number') {
          const cpNorm = normalizeCp(k);
          if (cpNorm >= 0) {
            if (this.registerAdvance(fk, cpNorm, v)) count += 1;
          } else if (typeof k === 'string' && k.includes('\0')) {
            const parts = k.split('\0');
            if (this.registerAdvance(parts[0], Number(parts[1]), v)) count += 1;
          }
        }
      }
      return count;
    }
    if (Array.isArray(source) || ArrayBuffer.isView(source)) {
      for (let i = 0; i < source.length; i += 1) {
        if (typeof source[i] === 'number' && Number.isFinite(source[i])) {
          if (this.registerAdvance(fk, i, source[i])) count += 1;
        }
      }
      return count;
    }
    if (typeof source === 'object') {
      if (source.tables || source.byFont || source.advancesByFont) {
        const tables = source.tables || source.byFont || source.advancesByFont;
        for (const key of Object.keys(tables)) count += this.registerAdvances(key, tables[key]);
        return count;
      }
      for (const key of Object.keys(source)) {
        const v = source[key];
        if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) {
          for (const sub of Object.keys(v)) {
            const cp = normalizeCp(/^\d+$/.test(sub) ? Number(sub) : sub);
            if (cp >= 0 && this.registerAdvance(key, cp, Number(v[sub]))) count += 1;
          }
        } else {
          const cp = normalizeCp(/^\d+$/.test(key) ? Number(key) : key);
          if (cp >= 0 && this.registerAdvance(fk, cp, Number(v))) count += 1;
        }
      }
    }
    return count;
  }

  getAdvance(fontKeyId, codePoint) {
    let fk = fontKeyId;
    let cp = codePoint;
    if (codePoint === undefined) {
      cp = fontKeyId;
      fk = this.defaultFontKeyId;
    }
    const normCp = normalizeCp(cp);
    if (normCp < 0) return undefined;
    const direct = this._lookupAdvanceOnly(fk, normCp);
    if (direct !== undefined) return direct;
    if (this._advanceSource) {
      const src = this._advanceSource;
      if (typeof src.getCharAdvance === 'function') return src.getCharAdvance(fk, normCp);
      if (typeof src.resolveBaseAdvance === 'function') return src.resolveBaseAdvance(fk, normCp);
    }
    const byBucket = this._bucketMapFor(fk, normCp, false);
    if (byBucket && byBucket.size > 0) {
      for (const rec of byBucket.values()) {
        if (typeof rec.advance === 'number' && Number.isFinite(rec.advance) && rec.advance !== 0) return rec.advance;
      }
      const first = byBucket.values().next().value;
      if (first && Number.isFinite(first.advance)) return first.advance;
    }
    return undefined;
  }

  getCharAdvance(fontKeyId, codePoint) {
    return this.getAdvance(fontKeyId, codePoint);
  }

  resolveBaseAdvance(fontKeyId, codePoint) {
    return this.getAdvance(fontKeyId, codePoint);
  }

  registerKerning(a, b, c, d) {
    if (c !== undefined && typeof c === 'number' && (typeof a === 'number' || typeof a === 'string')) {
      const fk = a !== undefined ? a : this.defaultFontKeyId;
      this._setKernPair(fk, b, c, Number(d));
      return 1;
    }
    if (b !== undefined && typeof b !== 'object' && c !== undefined) {
      this._setKernPair(this.defaultFontKeyId, a, b, Number(c));
      return 1;
    }
    let fk = this.defaultFontKeyId;
    let table = a;
    if (b !== undefined && b !== null && typeof b === 'object') {
      fk = a !== undefined ? a : this.defaultFontKeyId;
      table = b;
    }
    if (!table) return 0;
    let count = 0;
    const addPair = (fontId, lRaw, rRaw, val) => {
      const raw = val && typeof val === 'object' ? (val.delta !== undefined ? val.delta : (val.kern !== undefined ? val.kern : val.advance)) : val;
      if (this._setKernPair(fontId, lRaw, rRaw, Number(raw))) count += 1;
    };
    if (table instanceof Map || (typeof table.get === 'function' && typeof table.forEach === 'function')) {
      for (const [k, v] of table) {
        if (v instanceof Map) {
          if (typeof k === 'string' || (typeof k === 'number' && k < 0x110000 && this._looksLikeCpMap(v))) {
            for (const [rk, rv] of v) addPair(fk, k, rk, rv);
          } else if (typeof k === 'number') {
            for (const [rk, rv] of v) {
              if (rv instanceof Map) {
                for (const [rrk, rrv] of rv) addPair(k, rk, rrk, rrv);
              } else {
                addPair(k, rk, undefined, rv);
              }
            }
          }
        } else if (typeof k === 'number' && k >= 0x110000) {
          const l = Math.floor(k / 0x110000);
          const r = k - l * 0x110000;
          addPair(fk, l, r, v);
        } else if (typeof k === 'string') {
          const parts = k.split(/[:,|/\0]/);
          if (parts.length === 2) addPair(fk, parts[0], parts[1], v);
          else if (Array.from(k).length === 2) {
            const arr = Array.from(k);
            addPair(fk, arr[0], arr[1], v);
          }
        }
      }
      return count;
    }
    if (typeof table === 'object') {
      for (const lk of Object.keys(table)) {
        const sub = table[lk];
        if (sub && typeof sub === 'object' && !ArrayBuffer.isView(sub)) {
          for (const rk of Object.keys(sub)) addPair(fk, lk, rk, sub[rk]);
        } else {
          const pairKey = Number(lk);
          if (Number.isSafeInteger(pairKey) && pairKey >= 0x110000) {
            addPair(fk, Math.floor(pairKey / 0x110000), pairKey % 0x110000, sub);
          }
        }
      }
    }
    return count;
  }

  _looksLikeCpMap(map) {
    for (const k of map.keys()) {
      return normalizeCodePoint(k) >= 0 || typeof k === 'string';
    }
    return false;
  }

  _setKernPair(fk, left, right, value) {
    fk = normalizeFontKeyId(fk);
    const l = normalizeCp(left);
    const r = normalizeCp(right);
    if (l < 0 || r < 0 || !Number.isFinite(value)) return false;
    let inner = this._kernExplicit.get(fk);
    if (!inner) { inner = new Map(); this._kernExplicit.set(fk, inner); }
    inner.set(l * 0x110000 + r, Math.fround(value));
    return true;
  }

  getKerning(a, b, c) {
    let fk = this.defaultFontKeyId;
    let l = a;
    let r = b;
    if (c !== undefined) {
      fk = a !== undefined ? a : this.defaultFontKeyId;
      l = b;
      r = c;
    }
    fk = normalizeFontKeyId(fk);
    const ln = normalizeCp(l);
    const rn = normalizeCp(r);
    if (ln < 0 || rn < 0) return 0;
    const pairKey = ln * 0x110000 + rn;
    const inner = this._kernExplicit.get(fk);
    if (inner && inner.has(pairKey)) return inner.get(pairKey);
    const fallback = this._kernExplicit.get(this.defaultFontKeyId);
    if (fk !== this.defaultFontKeyId && fallback && fallback.has(pairKey)) return fallback.get(pairKey);
    return 0;
  }

  kern(leftCp, rightCp, fontKeyId) {
    return this.getKerning(fontKeyId !== undefined ? fontKeyId : this.defaultFontKeyId, leftCp, rightCp);
  }

  setKerning(fontKeyId, leftCp, rightCp, value) {
    if (value !== undefined) return this._setKernPair(fontKeyId, leftCp, rightCp, Number(value));
    return this._setKernPair(this.defaultFontKeyId, fontKeyId, leftCp, Number(rightCp));
  }

  hasKerning() {
    return this._kernExplicit.size > 0;
  }

  batchKeyFor(atlasPageOrRecord, options) {
    const page = atlasPageOrRecord && typeof atlasPageOrRecord === 'object' ? atlasPageOrRecord.atlasPage : atlasPageOrRecord;
    return glyphAtlasBatchKey(page, options);
  }

  // Data-only reset: records, indexes, page counts, fixed ids, explicit
  // advance/kerning tables. Generation binding (_epoch/_metricsRev),
  // per-page limits (_pageLimits) and the registered advance source are
  // configuration and survive clear() (legacy behavior; pinned by M134-D1/D2/D3).
  clear() {
    this._records.length = 0;
    this._index.clear();
    this._subkeyIndex.clear();
    this._glyphKeyIndex.clear();
    this._pageCounts.clear();
    this._activePage = 0;
    this._fixedIds.clear();
    this._nextFixedId = 1;
    this._advanceMap.clear();
    this._kernExplicit.clear();
  }
}

export function createGlyphAtlasTable(options) {
  return new GlyphAtlasTable(options);
}

export default GlyphAtlasTable;
