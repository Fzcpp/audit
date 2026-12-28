import {
  FontShaper,
  FontShaperError,
  isUnsupportedShapingCode,
  loadFontShaper,
  SHAPING_OK,
  SHAPING_UNSUPPORTED_CONTEXTUAL,
  SHAPING_UNSUPPORTED_LIGATURE,
  shapingReasonForCode,
  UnsupportedShapingError,
} from './index.mjs';
import { createSfntGlyphLookup, readSfntFaceInfo, resolveSfntOffset } from './sfnt-info.mjs';
import { createAdvanceCache, normalizeCodePoint } from '../text-l1/advance-cache.mjs';
import { encodeTextBundle, normalizeTextBundle } from '../lk2/frame.mjs';

const DEFAULT_FONT_SIZE_PX = 16;
const MAX_KERN_CACHE_PER_FACE = 65536;
const MAX_UNIT_CACHE_ENTRIES = 32768;
const MAX_PX_CACHE_SIZES_PER_ENTRY = 512;
const MAX_FACE_META_ENTRIES_PER_ENTRY = 64;

function bufferIsDetached(buffer) {
  if (!buffer || typeof buffer !== 'object') return false;
  try {
    const target = ArrayBuffer.isView(buffer) ? buffer.buffer : buffer;
    const detached = target.detached;
    if (typeof detached === 'boolean') return detached;
    // ArrayBuffer.prototype.detached is absent on Node 20: fall back to the
    // spec probe — DataView throws only for detached ArrayBuffers.
    if (target instanceof ArrayBuffer) {
      try {
        new DataView(target);
        return false;
      } catch {
        return true;
      }
    }
    return false;
  } catch { return false; }
}

function parseFaceIndexValue(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean' || Array.isArray(value)) return NaN;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : NaN;
}

function isCombiningMarkOrVariationSelector(cp) {
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x0483 && cp <= 0x0489)
    || (cp >= 0x0591 && cp <= 0x05bd)
    || (cp >= 0x0610 && cp <= 0x061a)
    || (cp >= 0x064b && cp <= 0x065f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0x3099 && cp <= 0x309a)
    || (cp >= 0xfe00 && cp <= 0xfe0f)
    || (cp >= 0xe0100 && cp <= 0xe01ef);
}

export class FontShaperBridgeError extends Error {
  constructor(message, code = 'FONT_SHAPER_BRIDGE_ERROR', details = undefined) {
    super(message);
    this.name = 'FontShaperBridgeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function isShaperLike(value) {
  return Boolean(value && typeof value === 'object' && typeof value.openFont === 'function' && typeof value.getAdvance === 'function');
}

function isBridgeProvider(value) {
  return Boolean(value
    && (typeof value === 'function' || typeof value === 'object')
    && typeof value.measureRun === 'function'
    && typeof value.buildTextBundle === 'function');
}

function toFiniteNonNegative(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.endsWith('px')) {
      const px = Number.parseFloat(trimmed.slice(0, -2));
      if (Number.isFinite(px) && px >= 0) return px;
    } else if (trimmed !== '') {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return fallback;
}

function parseLetterSpacing(value, fontSizePx) {
  if (value === undefined || value === null || value === '' || value === 'normal') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === '' || s === 'normal') return 0;
    if (s.endsWith('em')) {
      const em = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(em) ? em * fontSizePx : NaN;
    }
    if (s.endsWith('px')) {
      const px = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(px) ? px : NaN;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function parseLineHeightPx(value, fontSizePx, naturalLineHeightPx) {
  if (value === undefined || value === null || value === '' || value === 'normal') {
    return { lineBoxHeight: naturalLineHeightPx, isExplicit: false };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return { lineBoxHeight: naturalLineHeightPx, isExplicit: false };
    // CSS / audit kernel line_height_kind rule: unitless numbers in (0, 4) are multipliers of fontSizePx,
    // values >= 4 (and explicit 0) are absolute px.
    if (value > 0 && value < 4) return { lineBoxHeight: value * fontSizePx, isExplicit: true };
    return { lineBoxHeight: value, isExplicit: true };
  }
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === '' || s === 'normal') return { lineBoxHeight: naturalLineHeightPx, isExplicit: false };
    let px = NaN;
    if (s.endsWith('px')) {
      px = Number(s.slice(0, -2));
    } else if (s.endsWith('%')) {
      const pct = Number(s.slice(0, -1));
      if (Number.isFinite(pct) && pct >= 0) px = (pct / 100) * fontSizePx;
    } else if (s.endsWith('em')) {
      const em = Number(s.slice(0, -2));
      if (Number.isFinite(em) && em >= 0) px = em * fontSizePx;
    } else if (/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(s)) {
      const mult = Number(s);
      if (Number.isFinite(mult) && mult >= 0) px = mult * fontSizePx;
    }
    if (Number.isFinite(px) && px >= 0) return { lineBoxHeight: px, isExplicit: true };
    return { lineBoxHeight: naturalLineHeightPx, isExplicit: false };
  }
  return { lineBoxHeight: naturalLineHeightPx, isExplicit: false };
}

function parseCssFontShorthand(fontStr) {
  if (typeof fontStr !== 'string' || fontStr.trim() === '') return {};
  const m = /(\d+(?:\.\d+)?)(px|pt)\b/.exec(fontStr);
  if (!m) return {};
  const sizePx = m[2] === 'pt' ? (Number(m[1]) * 4) / 3 : Number(m[1]);
  const after = fontStr.slice(m.index + m[0].length).replace(/^\s*\/\s*\S+\s*/, '').replace(/^\s+/, '');
  return { fontSizePx: sizePx, fontFamily: after || undefined };
}

function splitFontFamilyList(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      for (const part of splitFontFamilyList(item)) out.push(part);
    }
    return out;
  }
  const s = String(raw).trim();
  if (!s) return [];
  const parts = [];
  let current = '';
  let quote = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = 0;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts.map((p) => p.toLowerCase()).filter(Boolean);
}

function pickFirstDefined(...values) {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

function isKerningDisabled(source) {
  if (!source) return false;
  return source.includeKerning === false || source.kerning === false || source.fontKerning === 'none';
}

function normalizeFontSpec(input, defaults = {}) {
  const raw = input && typeof input === 'object' ? { ...input } : (input != null ? { fontFamily: input } : {});
  const fromShorthand = raw.font !== undefined ? parseCssFontShorthand(raw.font) : {};
  const rawFontSize = pickFirstDefined(raw.fontSizePx, raw.fontSize, fromShorthand.fontSizePx);
  const rawFamily = pickFirstDefined(raw.fontFamily, fromShorthand.fontFamily);
  const rawLetterSpacing = pickFirstDefined(raw.letterSpacing, raw.letterSpacingPx);

  const baseFontSizePx = toFiniteNonNegative(
    defaults.fontSizePx !== undefined ? defaults.fontSizePx : defaults.fontSize,
    DEFAULT_FONT_SIZE_PX,
  );
  const fontSizeExplicit = rawFontSize !== undefined || defaults.forceFontSize === true;
  const fontSizePx = rawFontSize !== undefined ? toFiniteNonNegative(rawFontSize, NaN) : baseFontSizePx;
  const familyList = splitFontFamilyList(rawFamily !== undefined ? rawFamily : defaults.fontFamily);
  const letterSpacingRaw = rawLetterSpacing !== undefined ? rawLetterSpacing : defaults.letterSpacing;
  const letterSpacing = parseLetterSpacing(letterSpacingRaw, fontSizePx);

  const faceIndexRaw = pickFirstDefined(raw.faceIndex, defaults.faceIndex);
  const faceIndex = parseFaceIndexValue(faceIndexRaw);

  const rawHasExplicitSelector = raw.fontKey !== undefined || raw.fontFamilyKey !== undefined
    || raw.fontKeyId !== undefined || rawFamily !== undefined;

  const includeKerningExplicit = raw.includeKerning !== undefined || raw.kerning !== undefined || raw.fontKerning !== undefined;
  let includeKerning;
  if (raw.includeKerning !== undefined) includeKerning = Boolean(raw.includeKerning);
  else if (raw.kerning === false || raw.fontKerning === 'none') includeKerning = false;
  else if (isKerningDisabled(defaults)) includeKerning = false;
  else if (defaults.includeKerning !== undefined) includeKerning = Boolean(defaults.includeKerning);
  else includeKerning = true;

  return {
    fontKey: pickFirstDefined(raw.fontKey, raw.fontFamilyKey, rawHasExplicitSelector ? undefined : defaults.fontKey),
    fontKeyId: pickFirstDefined(raw.fontKeyId, rawHasExplicitSelector ? undefined : defaults.fontKeyId),
    fontFamily: rawFamily !== undefined ? rawFamily : defaults.fontFamily,
    familyList,
    fontSizePx,
    fontSizeExplicit,
    faceIndex,
    letterSpacing,
    letterSpacingExplicit: letterSpacingRaw !== undefined,
    includeKerning,
    includeKerningExplicit,
    lineHeight: pickFirstDefined(raw.lineHeight, defaults.lineHeight),
    metricsRev: pickFirstDefined(raw.metricsRev, defaults.metricsRev),
    missingGlyphPolicy: raw.missingGlyphPolicy || defaults.missingGlyphPolicy || 'glyph0',
  };
}

function makeFontMetricsBundleParts(fontLineHeightRaw, ascenderRaw, descenderRaw, lineHeightOption, fontSizePx) {
  const ascUnrounded = Number(ascenderRaw);
  const descRaw = Number(descenderRaw);
  const descMagUnrounded = descRaw < 0 ? -descRaw : descRaw;
  const lhUnrounded = Number(fontLineHeightRaw);
  const ascent = Math.fround(ascUnrounded);
  const descentMagnitude = Math.fround(descMagUnrounded);
  const fontLineHeight = Math.fround(lhUnrounded);
  const lineGap = Math.fround(lhUnrounded - (ascUnrounded + descMagUnrounded));

  const parsed = parseLineHeightPx(lineHeightOption, fontSizePx, fontLineHeight);
  const lineBoxHeight = parsed.lineBoxHeight;
  const lineBox = Math.fround(lineBoxHeight);
  const halfLeading = (lineBoxHeight - fontLineHeight) / 2;
  const lineAscent = Math.fround(halfLeading + ascUnrounded);

  const kernelFontMetrics = {
    ascent,
    descent: descentMagnitude,
    strutAscent: ascent,
    normalLineHeight: fontLineHeight,
    lineAscent,
    lineBoxHeight: lineBox,
    primaryNormalLineHeight: parsed.isExplicit ? lineBox : fontLineHeight,
    primaryLineAscent: parsed.isExplicit ? lineAscent : ascent,
  };
  const summary = {
    ascent,
    descent: descentMagnitude,
    ascenderPx: ascent,
    descenderPx: Math.fround(descRaw),
    lineGap,
    lineHeight: lineBox,
    baseline: lineAscent,
  };
  return { kernelFontMetrics, summary, xHeight: Math.fround(ascent * 0.5) };
}

function toUint8Copy(bytes) {
  if (bufferIsDetached(bytes)) {
    throw new FontShaperBridgeError('fontBytes buffer is detached', 'INVALID_FONT_SOURCE');
  }
  if (bytes instanceof Uint8Array) return new Uint8Array(bytes);
  if (bytes instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && bytes instanceof SharedArrayBuffer)) return new Uint8Array(bytes.slice(0));
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  throw new TypeError('fontBytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function sumStepsF32(values) {
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total = Math.fround(total + values[i]);
  return total;
}

function scaleUnitsToPx(units, fontSizePx, unitsPerEm) {
  return Math.fround(Math.fround(fontSizePx * units) / unitsPerEm);
}

function createBridgeCore(initialArg, maybeOptions) {
  let options = {};
  let primaryShaper = null;
  if (isShaperLike(initialArg)) {
    primaryShaper = initialArg;
    options = maybeOptions && typeof maybeOptions === 'object' ? { ...maybeOptions } : {};
  } else if (isBridgeProvider(initialArg) && initialArg._bridgeCore) {
    const baseCore = initialArg._bridgeCore;
    options = { ...(initialArg._coreOptions || {}), ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}) };
    const overrides = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    const baseSizePx = overrides.fontSizePx !== undefined ? overrides.fontSizePx : overrides.fontSize;
    const withOverrides = (fs) => {
      const spec = fs && typeof fs === 'object' ? { ...fs } : (fs != null ? { fontFamily: fs } : {});
      for (const k of ['lineHeight', 'fontFamily', 'fontKey', 'letterSpacing', 'includeKerning', 'fontKerning', 'missingGlyphPolicy', 'faceIndex']) {
        if (spec[k] === undefined && overrides[k] !== undefined) spec[k] = overrides[k];
      }
      if (baseSizePx !== undefined && spec.fontSizePx === undefined && spec.fontSize === undefined) spec.fontSizePx = baseSizePx;
      return spec;
    };
    return {
      get options() { return options; },
      get defaultFontKeyId() { return baseCore.defaultFontKeyId; },
      get defaultFontKey() { return baseCore.defaultFontKey; },
      get defaultFontSizePx() { return baseSizePx !== undefined ? baseSizePx : baseCore.defaultFontSizePx; },
      get entries() { return baseCore.entries; },
      get createdInstanceCount() { return baseCore.createdInstanceCount; },
      registerFont: (...args) => baseCore.registerFont(...args),
      registerFontForSize: (...args) => baseCore.registerFontForSize(...args),
      unregisterFont: (...args) => baseCore.unregisterFont(...args),
      measureRun: (text, fontSpec, extra) => baseCore.measureRun(text, { ...withOverrides(fontSpec), ...(extra || {}) }),
      measureRunWithEntry: (text, spec, entry) => baseCore.measureRunWithEntry(text, spec, entry),
      getKernelFontMetrics: (fontSpec) => baseCore.getKernelFontMetrics(withOverrides(fontSpec)),
      buildTextBundle: (text, fontSpec, bundleOptions) => baseCore.buildTextBundle(text, withOverrides(fontSpec), { ...bundleOptions, ...pickNonUndefinedLineHeight(bundleOptions, overrides) }),
      candidateEntriesForFontSpec: (fs, ctx) => baseCore.candidateEntriesForFontSpec(withOverrides(fs), ctx),
      findEntriesForSpec: (s) => baseCore.findEntriesForSpec(s),
      lookupByFontKeyId: (fk) => baseCore.lookupByFontKeyId(fk),
      resolveBaseAdvanceFor: (fk, cp, boundSize, policy) => baseCore.resolveBaseAdvanceFor(fk, cp, boundSize, policy),
      checkShapingForFontKeyId: (fk, cps, boundSize) => baseCore.checkShapingForFontKeyId(fk, cps, boundSize),
      kernPxForFontKeyId: (fk, left, right, boundSize, respect) => baseCore.kernPxForFontKeyId(fk, left, right, boundSize, respect),
      getFaceMeta: (entry, fi) => baseCore.getFaceMeta(entry, fi),
      hasGlyphInEntry: (entry, cp, fi) => baseCore.hasGlyphInEntry(entry, cp, fi),
      dispose: () => {},
    };
  } else if (isBridgeProvider(initialArg)) {
    options = { ...(initialArg._coreOptions || {}), ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}) };
  } else if (initialArg && typeof initialArg === 'object') {
    options = { ...initialArg, ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}) };
    if (isShaperLike(options.shaper)) primaryShaper = options.shaper;
  } else {
    options = maybeOptions && typeof maybeOptions === 'object' ? { ...maybeOptions } : {};
    if (isShaperLike(options.shaper)) primaryShaper = options.shaper;
  }

  return createStandaloneCore(options, primaryShaper);
}

function pickNonUndefinedLineHeight(bundleOptions, overrides) {
  if (bundleOptions && bundleOptions.lineHeight !== undefined) return {};
  return overrides.lineHeight !== undefined ? { lineHeight: overrides.lineHeight } : {};
}

function createStandaloneCore(options, primaryShaper) {
  const defaultFontSizePx = toFiniteNonNegative(
    options.fontSizePx !== undefined ? options.fontSizePx : (options.fontSize !== undefined ? options.fontSize : (primaryShaper && primaryShaper.face ? primaryShaper.face.fontSizePx : undefined)),
    DEFAULT_FONT_SIZE_PX,
  );
  const defaultIncludeKerning = !isKerningDisabled(options);
  const defaultMissingGlyphPolicy = options.missingGlyphPolicy || 'glyph0';
  const defaultMetricsRev = Number.isInteger(options.metricsRev) && options.metricsRev >= 0 ? options.metricsRev : 0;

  let wasmModule = options.wasmModule instanceof WebAssembly.Module ? options.wasmModule : null;
  if (!wasmModule && options.wasmBytes != null && isByteSource(options.wasmBytes)) {
    if (bufferIsDetached(options.wasmBytes)) {
      throw new FontShaperBridgeError('wasmBytes buffer is detached', 'INVALID_FONT_SOURCE');
    }
    wasmModule = new WebAssembly.Module(options.wasmBytes);
  }
  const shaperFactory = typeof options.shaperFactory === 'function' ? options.shaperFactory : null;
  let createdInstances = 0;

  function instantiateFreshShaper() {
    if (shaperFactory) {
      const s = shaperFactory();
      if (!isShaperLike(s)) throw new FontShaperBridgeError('shaperFactory must synchronously return a FontShaper-like instance', 'INVALID_SHAPER_FACTORY');
      return s;
    }
    if (wasmModule) {
      createdInstances += 1;
      return new FontShaper(new WebAssembly.Instance(wasmModule, {}).exports);
    }
    return null;
  }

  const entries = [];
  const byKey = new Map();
  const byFontKeyId = new Map();
  const byFamily = new Map();
  let nextAutoFontKeyId = 1;
  let defaultEntry = null;
  let disposed = false;
  let entrySeq = 0;

  function assertAlive() {
    if (disposed) throw new FontShaperBridgeError('font shaper bridge has been disposed', 'BRIDGE_DISPOSED');
  }

  function registerInLookupMaps(entry) {
    for (const k of entry.keys) {
      byKey.set(k, entry);
      byKey.set(String(k), entry);
    }
    for (const fk of entry.fontKeyIds) {
      byFontKeyId.set(fk, entry);
      byFontKeyId.set(String(fk), entry);
    }
    for (const fam of entry.familyAliases) {
      if (!byFamily.has(fam)) byFamily.set(fam, []);
      const list = byFamily.get(fam);
      if (!list.includes(entry)) list.push(entry);
    }
  }

  function unregisterFromLookupMaps(entry) {
    for (const k of entry.keys) {
      if (byKey.get(k) === entry) byKey.delete(k);
      if (byKey.get(String(k)) === entry) byKey.delete(String(k));
    }
    for (const fk of entry.fontKeyIds) {
      if (byFontKeyId.get(fk) === entry) byFontKeyId.delete(fk);
      if (byFontKeyId.get(String(fk)) === entry) byFontKeyId.delete(String(fk));
    }
    for (const fam of entry.familyAliases) {
      const list = byFamily.get(fam);
      if (!list) continue;
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) byFamily.delete(fam);
    }
  }

  function releaseEntryResources(entry) {
    entry.unitAdvCache.clear();
    entry.unitKernCache.clear();
    entry.pxAdvCache.clear();
    entry.pxKernCache.clear();
    entry._faceMetaMap.clear();
    entry._sharedShaper = null;
    entry.dedicatedShaper = null;
  }

  function registerFont(specOrKey, sourceOrOptions, extraOptions = {}) {
    assertAlive();
    let spec = {};
    if (typeof specOrKey === 'string' || typeof specOrKey === 'number') {
      spec = { fontKey: specOrKey };
    } else if (specOrKey && typeof specOrKey === 'object' && !isByteSource(specOrKey) && !isShaperLike(specOrKey)) {
      spec = { ...specOrKey };
    }
    let source = sourceOrOptions;
    if (source === undefined || (source !== null && typeof source === 'object' && !isByteSource(source) && !isShaperLike(source))) {
      if (source && typeof source === 'object') spec = { ...spec, ...source };
      source = pickFirstDefined(spec.fontBytes, spec.bytes, spec.shaper, spec.fontBytesArray);
    }
    spec = { ...spec, ...extraOptions };

    let fontBytes = null;
    let dedicatedShaper = isShaperLike(source) ? source : null;
    if (dedicatedShaper) {
      if (isByteSource(spec.fontBytes)) fontBytes = toUint8Copy(spec.fontBytes);
    } else if (isByteSource(source)) {
      fontBytes = toUint8Copy(source);
    } else {
      throw new FontShaperBridgeError('registerFont requires fontBytes (Uint8Array/ArrayBuffer) or a FontShaper instance', 'INVALID_FONT_SOURCE');
    }

    const faceIndex = spec.faceIndex !== undefined ? parseFaceIndexValue(spec.faceIndex) : (dedicatedShaper && dedicatedShaper.face ? dedicatedShaper.face.faceIndex : 0);
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > 0xffffffff) {
      throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${spec.faceIndex}`);
    }
    const refSize = toFiniteNonNegative(
      pickFirstDefined(spec.fontSizePx, spec.fontSize, dedicatedShaper && dedicatedShaper.face && fontBytes === null ? dedicatedShaper.face.fontSizePx : undefined),
      defaultFontSizePx,
    );

    let sfntInfo = null;
    let glyphLookup = null;
    if (fontBytes) {
      try { sfntInfo = readSfntFaceInfo(fontBytes, faceIndex); } catch { sfntInfo = null; }
      try { glyphLookup = createSfntGlyphLookup(fontBytes, faceIndex); } catch { glyphLookup = null; }
    }

    let fontKey = spec.fontKey;
    if (fontKey === undefined) {
      if (typeof spec.fontFamily === 'string' && splitFontFamilyList(spec.fontFamily).length === 1) {
        fontKey = splitFontFamilyList(spec.fontFamily)[0];
      } else if (sfntInfo && sfntInfo.familyName) {
        fontKey = sfntInfo.familyName.toLowerCase();
      } else {
        fontKey = `font-${entrySeq + 1}`;
      }
    }
    fontKey = String(fontKey);

    const keys = [fontKey];
    const fontKeyIds = [];
    if (spec.fontKeyId !== undefined && spec.fontKeyId !== null) {
      fontKeyIds.push(spec.fontKeyId);
    } else {
      while (byFontKeyId.has(nextAutoFontKeyId) || byFontKeyId.has(String(nextAutoFontKeyId))) nextAutoFontKeyId += 1;
      fontKeyIds.push(nextAutoFontKeyId);
      nextAutoFontKeyId += 1;
    }

    const aliases = new Set();
    for (const f of splitFontFamilyList(spec.fontFamily)) aliases.add(f);
    for (const f of splitFontFamilyList(spec.fontFamilyAliases)) aliases.add(f);
    for (const f of splitFontFamilyList(spec.fallbackFamilyAliases)) aliases.add(f);
    if (sfntInfo && sfntInfo.familyName) {
      for (const f of splitFontFamilyList(sfntInfo.familyName)) aliases.add(f);
    }

    entrySeq += 1;
    const entry = {
      id: entrySeq,
      fontKey,
      keys,
      fontKeyIds,
      fontFamily: spec.fontFamily !== undefined ? spec.fontFamily : (sfntInfo && sfntInfo.familyName ? sfntInfo.familyName : fontKey),
      familyAliases: Array.from(aliases),
      fontBytes,
      dedicatedShaper,
      faceIndex,
      registeredFontSizePx: refSize,
      fontHash: 0,
      unitsPerEm: sfntInfo && sfntInfo.unitsPerEm ? sfntInfo.unitsPerEm : 1000,
      ascenderPx: 0,
      descenderPx: 0,
      lineHeightPx: 0,
      sfntInfo,
      glyphLookup,
      defaultIncludeKerning: spec.includeKerning !== undefined ? Boolean(spec.includeKerning) : (spec.kerning === false || spec.fontKerning === 'none' ? false : undefined),
      defaultMissingGlyphPolicy: spec.missingGlyphPolicy || null,
      defaultLetterSpacing: spec.letterSpacing !== undefined ? parseLetterSpacing(spec.letterSpacing, refSize) : undefined,
      fallbackFontKeys: Array.isArray(spec.fallbackFonts) ? spec.fallbackFonts : (spec.fallbackFontKeys || null),
      unitAdvCache: new Map(),
      unitKernCache: new Map(),
      pxAdvCache: new Map(),
      pxKernCache: new Map(),
      _faceMetaMap: new Map(),
      _sharedShaper: dedicatedShaper || null,
      wasmInstanceCount: 0,
    };

    const existing = byKey.get(fontKey) || (spec.fontKeyId !== undefined && spec.fontKeyId !== null ? byFontKeyId.get(spec.fontKeyId) || byFontKeyId.get(String(spec.fontKeyId)) : undefined);
    if (existing) {
      unregisterFromLookupMaps(existing);
      const idx = entries.indexOf(existing);
      if (idx >= 0) entries.splice(idx, 1);
      releaseEntryResources(existing);
    }

    let probeMeta;
    try {
      const probeShaper = dedicatedShaper || ensureSharedShaper(entry);
      if (!probeShaper) {
        throw new FontShaperBridgeError('registerFont requires options.shaper, options.wasmBytes, options.wasmModule, options.shaperFactory, or a pre-opened FontShaper', 'SHAPER_REQUIRED');
      }
      if (fontBytes) {
        probeMeta = probeShaper.openFont(fontBytes, { faceIndex, fontSizePx: refSize });
      } else if (probeShaper.face && probeShaper.face.faceIndex === faceIndex && probeShaper.face.fontSizePx === refSize) {
        probeMeta = probeShaper.face;
      } else {
        throw new FontShaperBridgeError('shaper passed to registerFont has a different open face/fontSizePx and fontBytes were not supplied to reopen it', 'FONT_NOT_OPEN');
      }
    } catch (err) {
      releaseEntryResources(entry);
      if (existing && !entries.includes(existing)) {
        registerInLookupMaps(existing);
        entries.push(existing);
        if (!defaultEntry) defaultEntry = existing;
      }
      throw err;
    }

    entry.fontHash = probeMeta.fontHash;
    entry.unitsPerEm = probeMeta.unitsPerEm;
    entry.ascenderPx = probeMeta.ascenderPx;
    entry.descenderPx = probeMeta.descenderPx;
    entry.lineHeightPx = probeMeta.lineHeightPx;
    entry._faceMetaMap.set(faceIndex, {
      faceIndex,
      unitsPerEm: entry.unitsPerEm,
      sfntInfo: entry.sfntInfo,
      glyphLookup: entry.glyphLookup,
      ascenderUnits: entry.sfntInfo ? entry.sfntInfo.ascenderUnits : null,
      descenderUnits: entry.sfntInfo ? entry.sfntInfo.descenderUnits : null,
      lineGapUnits: entry.sfntInfo ? entry.sfntInfo.lineGapUnits : null,
      probeAscenderPx: probeMeta.ascenderPx,
      probeDescenderPx: probeMeta.descenderPx,
      probeLineHeightPx: probeMeta.lineHeightPx,
      probeFontSizePx: refSize,
    });

    registerInLookupMaps(entry);
    entries.push(entry);
    if (!defaultEntry || spec.makeDefault === true || spec.default === true) defaultEntry = entry;

    return {
      fontKey: entry.fontKey,
      fontKeyId: entry.fontKeyIds[0],
      fontFamily: entry.fontFamily,
      faceIndex: entry.faceIndex,
      unitsPerEm: entry.unitsPerEm,
      fontHash: entry.fontHash,
      fontSizePx: entry.registeredFontSizePx,
    };
  }

  function registerFontForSize(key, fontBytes, fontSizePx, opts = {}) {
    const px = toFiniteNonNegative(fontSizePx, NaN);
    if (!Number.isFinite(px)) {
      throw new RangeError(`registerFontForSize: fontSizePx must be a non-negative finite number, got ${fontSizePx}`);
    }
    return registerFont(key, fontBytes, { ...opts, fontSizePx: px });
  }

  function unregisterFont(keyOrSpec) {
    assertAlive();
    let entry = null;
    if (typeof keyOrSpec === 'string' || typeof keyOrSpec === 'number') {
      entry = byKey.get(keyOrSpec) || byKey.get(String(keyOrSpec)) || byFontKeyId.get(keyOrSpec) || byFontKeyId.get(String(keyOrSpec)) || null;
    } else if (keyOrSpec && typeof keyOrSpec === 'object') {
      if (keyOrSpec.fontKey !== undefined) entry = byKey.get(keyOrSpec.fontKey) || byKey.get(String(keyOrSpec.fontKey)) || null;
      else if (keyOrSpec.fontKeyId !== undefined) entry = byFontKeyId.get(keyOrSpec.fontKeyId) || byFontKeyId.get(String(keyOrSpec.fontKeyId)) || null;
    }
    if (!entry) return false;
    unregisterFromLookupMaps(entry);
    const idx = entries.indexOf(entry);
    if (idx >= 0) entries.splice(idx, 1);
    releaseEntryResources(entry);
    if (defaultEntry === entry) defaultEntry = entries[0] || null;
    return true;
  }

  function lookupByFontKeyId(fontKeyId) {
    if (fontKeyId === undefined || fontKeyId === null) return defaultEntry || null;
    const direct = byFontKeyId.get(fontKeyId) || byFontKeyId.get(String(fontKeyId)) || null;
    if (direct) return direct;
    if ((fontKeyId === 0 || fontKeyId === '0') && defaultEntry && !byFontKeyId.has(0) && !byFontKeyId.has('0')) {
      return defaultEntry;
    }
    return null;
  }

  function findEntriesForSpec(specInput) {
    const spec = specInput && typeof specInput === 'object' ? specInput : {};
    if (spec.fontKey !== undefined && spec.fontKey !== null) {
      const byK = byKey.get(spec.fontKey) || byKey.get(String(spec.fontKey)) || null;
      if (byK) return [byK];
      if (spec.fontKey === 0 || spec.fontKey === '0') return defaultEntry ? [defaultEntry] : [];
      return [];
    }
    if (spec.fontKeyId !== undefined && spec.fontKeyId !== null) {
      const byFk = lookupByFontKeyId(spec.fontKeyId);
      return byFk ? [byFk] : [];
    }
    const familyList = Array.isArray(spec.familyList) ? spec.familyList : splitFontFamilyList(spec.fontFamily);
    if (familyList.length > 0) {
      const seen = new Set();
      const out = [];
      for (const fam of familyList) {
        const list = byFamily.get(fam);
        if (list) {
          for (const e of list) {
            if (!seen.has(e)) { seen.add(e); out.push(e); }
          }
        }
      }
      return out;
    }
    return defaultEntry ? [defaultEntry] : (entries.length ? [entries[0]] : []);
  }

  function candidateEntriesForFontSpec(fontSpecInput, context = {}) {
    const defaults = {
      fontSizePx: defaultFontSizePx,
      includeKerning: defaultIncludeKerning,
      fontKerning: defaultIncludeKerning ? options.fontKerning : 'none',
      letterSpacing: options.letterSpacing !== undefined ? options.letterSpacing : 0,
      metricsRev: defaultMetricsRev,
      missingGlyphPolicy: defaultMissingGlyphPolicy,
      ...(context || {}),
    };
    const raw = { ...(context || {}), ...(fontSpecInput && typeof fontSpecInput === 'object' ? fontSpecInput : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {})) };
    const spec = normalizeFontSpec(raw, defaults);
    return { spec, candidates: findEntriesForSpec(spec) };
  }

  function ensureSharedShaper(entry) {
    if (!entry._sharedShaper) {
      entry._sharedShaper = instantiateFreshShaper();
      if (entry._sharedShaper) entry.wasmInstanceCount += 1;
    }
    return entry._sharedShaper;
  }

  function openShaperAt(entry, faceIndex, fontSizePx) {
    const faceMeta = getFaceMeta(entry, faceIndex);
    if (!faceMeta) {
      throw new FontShaperBridgeError(`faceIndex ${faceIndex} is not available for ${entry.fontKey}`, 'FACE_OUT_OF_BOUNDS');
    }

    const dedicated = entry.dedicatedShaper;
    if (dedicated && dedicated.face
      && dedicated.face.faceIndex === faceIndex
      && (dedicated.face.fontSizePx === fontSizePx || !entry.fontBytes)
      && (entry.fontBytes === null || dedicated.face.fontHash === entry.fontHash)) {
      return dedicated;
    }

    if (entry.fontBytes) {
      const s = ensureSharedShaper(entry);
      if (!s) throw new FontShaperBridgeError('no FontShaper available for registered font', 'SHAPER_REQUIRED');
      ensureOpenOn(s, entry, faceIndex, fontSizePx);
      return s;
    }

    const fallbackS = entry.dedicatedShaper || entry._sharedShaper || primaryShaper;
    if (!fallbackS || !fallbackS.face) throw new FontShaperBridgeError(`shaper for ${entry.fontKey} has no open face`, 'FONT_NOT_OPEN');
    if (fallbackS.face.faceIndex !== faceIndex) {
      throw new FontShaperBridgeError(`shaper open face changed for ${entry.fontKey} and fontBytes were not supplied`, 'FACE_CHANGED');
    }
    return fallbackS;
  }

  function ensureOpenOn(shaper, entry, faceIndex, fontSizePx) {
    const f = shaper.face;
    if (f && f.fontHash === entry.fontHash && f.faceIndex === faceIndex && f.fontSizePx === fontSizePx) return;
    shaper.openFont(entry.fontBytes, { faceIndex, fontSizePx });
  }

  function faceMetaHasRoom(entry) {
    return entry._faceMetaMap.size < MAX_FACE_META_ENTRIES_PER_ENTRY;
  }

  function getFaceMeta(entry, faceIndexInput) {
    const faceIndex = faceIndexInput !== undefined && faceIndexInput !== null ? parseFaceIndexValue(faceIndexInput) : entry.faceIndex;
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > 0xffffffff) return null;
    if (entry._faceMetaMap.has(faceIndex)) return entry._faceMetaMap.get(faceIndex);

    let meta = null;
    if (entry.fontBytes) {
      let sfntInfo = null;
      let glyphLookup = null;
      try {
        const sfntOffset = resolveSfntOffset(entry.fontBytes, faceIndex);
        if (sfntOffset >= 0) {
          sfntInfo = readSfntFaceInfo(entry.fontBytes, faceIndex);
          glyphLookup = createSfntGlyphLookup(entry.fontBytes, faceIndex);
        }
      } catch {
        sfntInfo = null;
        glyphLookup = null;
      }
      if (!sfntInfo) {
        if (entry._faceMetaMap.size < 64) entry._faceMetaMap.set(faceIndex, null);
        return null;
      }
      meta = {
        faceIndex,
        unitsPerEm: sfntInfo.unitsPerEm || entry.unitsPerEm,
        sfntInfo,
        glyphLookup,
        ascenderUnits: sfntInfo.ascenderUnits,
        descenderUnits: sfntInfo.descenderUnits,
        lineGapUnits: sfntInfo.lineGapUnits,
      };
    } else {
      if (faceIndex !== entry.faceIndex) {
        if (faceMetaHasRoom(entry)) entry._faceMetaMap.set(faceIndex, null);
        return null;
      }
      meta = {
        faceIndex,
        unitsPerEm: entry.unitsPerEm,
        sfntInfo: entry.sfntInfo,
        glyphLookup: entry.glyphLookup,
        ascenderUnits: entry.sfntInfo ? entry.sfntInfo.ascenderUnits : null,
        descenderUnits: entry.sfntInfo ? entry.sfntInfo.descenderUnits : null,
        lineGapUnits: entry.sfntInfo ? entry.sfntInfo.lineGapUnits : null,
      };
    }
    if (faceMetaHasRoom(entry)) entry._faceMetaMap.set(faceIndex, meta);
    return meta;
  }

  function verticalMetricsPx(entry, faceMeta, fontSizePx) {
    if (faceMeta && faceMeta.ascenderUnits !== null && faceMeta.ascenderUnits !== undefined) {
      const upem = faceMeta.unitsPerEm || entry.unitsPerEm || 1;
      const asc = (faceMeta.ascenderUnits * fontSizePx) / upem;
      const desc = (faceMeta.descenderUnits * fontSizePx) / upem;
      const lh = ((faceMeta.ascenderUnits - faceMeta.descenderUnits + faceMeta.lineGapUnits) * fontSizePx) / upem;
      return { ascPx: asc, descPx: desc, lhPx: lh };
    }
    const baseSize = (faceMeta && faceMeta.probeFontSizePx) || entry.registeredFontSizePx || 1;
    const scale = fontSizePx / baseSize;
    return {
      ascPx: (faceMeta && faceMeta.probeAscenderPx !== undefined ? faceMeta.probeAscenderPx : entry.ascenderPx) * scale,
      descPx: (faceMeta && faceMeta.probeDescenderPx !== undefined ? faceMeta.probeDescenderPx : entry.descenderPx) * scale,
      lhPx: (faceMeta && faceMeta.probeLineHeightPx !== undefined ? faceMeta.probeLineHeightPx : entry.lineHeightPx) * scale,
    };
  }

  function advancePxForCp(entry, faceIndex, fontSizePx, cp) {
    const faceMeta = getFaceMeta(entry, faceIndex);
    if (!faceMeta) return NaN;
    const upem = faceMeta.unitsPerEm || entry.unitsPerEm;

    const sizeKey = `${faceIndex}|${fontSizePx}`;
    let bySize = entry.pxAdvCache.get(sizeKey);
    const trackPx = Boolean(bySize) || entry.pxAdvCache.size < MAX_PX_CACHE_SIZES_PER_ENTRY;
    if (!bySize && trackPx) {
      bySize = new Map();
      entry.pxAdvCache.set(sizeKey, bySize);
    }
    if (bySize && bySize.has(cp)) return bySize.get(cp);

    const unitCacheKey = `${faceIndex}|${cp}`;
    if (entry.unitAdvCache.has(unitCacheKey)) {
      const units = entry.unitAdvCache.get(unitCacheKey);
      const scaled = scaleUnitsToPx(units, fontSizePx, upem);
      if (bySize) bySize.set(cp, scaled);
      return scaled;
    }
    if (entry.unitAdvCache.has(`${unitCacheKey}|linear`)) {
      const perPx = entry.unitAdvCache.get(`${unitCacheKey}|linear`);
      const scaled = Math.fround(perPx * fontSizePx);
      if (bySize) bySize.set(cp, scaled);
      return scaled;
    }

    const shaper = openShaperAt(entry, faceIndex, fontSizePx);
    const nativeSize = shaper.face.fontSizePx;
    const nativeUpem = shaper.face.unitsPerEm || upem;
    const nativeAdv = shaper.getAdvance(cp);
    if (!Number.isFinite(nativeAdv)) {
      if (bySize) bySize.set(cp, NaN);
      return NaN;
    }
    const units = nativeSize > 0 ? Math.round((nativeAdv * nativeUpem) / nativeSize) : 0;
    const isExactUnit = nativeSize > 0 && Math.abs(scaleUnitsToPx(units, nativeSize, nativeUpem) - nativeAdv) < 1e-4;
    if (isExactUnit && entry.unitAdvCache.size < MAX_UNIT_CACHE_ENTRIES) {
      entry.unitAdvCache.set(unitCacheKey, units);
    } else if (entry.unitAdvCache.size < MAX_UNIT_CACHE_ENTRIES) {
      entry.unitAdvCache.set(`${unitCacheKey}|linear`, nativeAdv / (nativeSize || 1));
    }

    let value;
    if (nativeSize === fontSizePx) value = Math.fround(nativeAdv);
    else if (isExactUnit) value = scaleUnitsToPx(units, fontSizePx, upem);
    else value = Math.fround(nativeAdv * (fontSizePx / (nativeSize || 1)));
    if (bySize) bySize.set(cp, value);
    return value;
  }

  function kernPxForPair(entry, faceIndex, fontSizePx, left, right) {
    if (isCombiningMarkOrVariationSelector(left) || isCombiningMarkOrVariationSelector(right)) return 0;
    const faceMeta = getFaceMeta(entry, faceIndex);
    if (!faceMeta) return 0;
    const upem = faceMeta.unitsPerEm || entry.unitsPerEm;

    const sizeKey = `${faceIndex}|${fontSizePx}`;
    let bySize = entry.pxKernCache.get(sizeKey);
    const trackPx = Boolean(bySize) || entry.pxKernCache.size < MAX_PX_CACHE_SIZES_PER_ENTRY;
    if (!bySize && trackPx) {
      bySize = new Map();
      entry.pxKernCache.set(sizeKey, bySize);
    }
    const key = left * 0x110000 + right;
    if (bySize && bySize.has(key)) return bySize.get(key);

    const unitKey = `${faceIndex}|${key}`;
    let units;
    if (entry.unitKernCache.has(unitKey)) {
      units = entry.unitKernCache.get(unitKey);
    } else {
      let shaper;
      try {
        shaper = openShaperAt(entry, faceIndex, fontSizePx);
      } catch {
        if (bySize) bySize.set(key, 0);
        return 0;
      }
      const nativeSize = shaper.face.fontSizePx;
      const nativeUpem = shaper.face.unitsPerEm || upem;
      const nativeKern = shaper.getKerning(left, right);
      if (!Number.isFinite(nativeKern)) {
        if (bySize) bySize.set(key, 0);
        return 0;
      }
      units = nativeSize > 0 ? Math.round((nativeKern * nativeUpem) / nativeSize) : 0;
      const isExactUnit = nativeSize > 0 && Math.abs(scaleUnitsToPx(units, nativeSize, nativeUpem) - nativeKern) < 1e-4;
      if (entry.unitKernCache.size < MAX_KERN_CACHE_PER_FACE) {
        entry.unitKernCache.set(unitKey, isExactUnit ? units : { linearPx: nativeKern, nativeSize });
      }
      if (nativeSize === fontSizePx) {
        const exactValue = Math.fround(nativeKern);
        if (bySize) bySize.set(key, exactValue);
        return exactValue;
      }
    }
    let value;
    if (typeof units === 'object' && units !== null) {
      value = Math.fround(units.linearPx * (fontSizePx / (units.nativeSize || 1)));
    } else {
      value = scaleUnitsToPx(units, fontSizePx, upem);
    }
    if (bySize) bySize.set(key, value);
    return value;
  }

  // Per-char kerning (kerningResolver/getKerning/kernPxForFontKeyId) is keyed by fontKeyId and always uses the
  // kern table of entry's registered faceIndex. For TTC cross-face faceIndex overrides, use whole-text
  // measureRun/buildTextBundle with fontSpec.faceIndex, which computes kern from the target face.
  function kernPxForFontKeyId(fontKeyId, left, right, boundSizePx, respectKerningSwitch = true) {
    const l = normalizeCodePoint(left);
    const r = normalizeCodePoint(right);
    if (l < 0 || r < 0) return 0;
    if (respectKerningSwitch && !defaultIncludeKerning) return 0;
    const entry = lookupByFontKeyId(fontKeyId);
    if (!entry) return 0;
    if (entry.defaultIncludeKerning === false && respectKerningSwitch) return 0;
    const faceIndex = entry.faceIndex;
    const sizePx = Number.isFinite(boundSizePx) && boundSizePx >= 0 ? boundSizePx : entry.registeredFontSizePx;
    try {
      const k = kernPxForPair(entry, faceIndex, sizePx, l, r);
      return Number.isFinite(k) ? k : 0;
    } catch {
      return 0;
    }
  }

  function hasGlyphInEntry(entry, cp, faceIndexInput) {
    const fm = getFaceMeta(entry, faceIndexInput !== undefined ? faceIndexInput : entry.faceIndex);
    if (!fm || !fm.glyphLookup || typeof fm.glyphLookup.hasGlyph !== 'function') return true;
    return fm.glyphLookup.hasGlyph(cp);
  }

  function resolveFallbackEntry(entry, spec, cp) {
    const keys = entry.fallbackFontKeys || options.fallbackFontKeys || null;
    if (Array.isArray(keys)) {
      for (const fk of keys) {
        const list = findEntriesForSpec(normalizeFontSpec(typeof fk === 'object' && fk !== null ? fk : { fontKey: fk }, { fontSizePx: spec.fontSizePx }));
        for (const cand of list) {
          if (cand === entry) continue;
          if (hasGlyphInEntry(cand, cp, cand.faceIndex)) return { entry: cand, faceIndex: cand.faceIndex };
        }
      }
    }
    if (spec.missingGlyphPolicy === 'fallback') {
      for (const cand of entries) {
        if (cand === entry) continue;
        if (hasGlyphInEntry(cand, cp, cand.faceIndex)) return { entry: cand, faceIndex: cand.faceIndex };
      }
    }
    return null;
  }

  function checkShapingForEntry(entry, faceIndex, fontSizePx, cps) {
    try {
      const shaper = openShaperAt(entry, faceIndex, fontSizePx);
      if (typeof shaper.checkShaping !== 'function') return { code: 0, ok: true, reason: 'ok' };
      const result = shaper.checkShaping(cps);
      if (typeof result === 'number') {
        return { code: result, ok: result === 0, reason: shapingReasonForCode(result) };
      }
      if (result && typeof result === 'object') {
        const code = result.code !== undefined ? result.code : (result.ok ? 0 : 41);
        return { code, ok: code === 0, reason: result.reason || shapingReasonForCode(code) };
      }
      return { code: 0, ok: true, reason: 'ok' };
    } catch (err) {
      // Fail closed: a font that cannot be checked must never be treated as
      // shapeable. report the exception in the result instead of silently
      // returning ok; callers that probe sequence support (penRun gating)
      // must refuse unsupported sequences rather than meter them as plain
      // dual-glyph advances.
      return { code: 41, ok: false, reason: 'unsupported-ligature', error: err && err.message ? err.message : String(err) };
    }
  }

  function missingRunResult(text, reason, spec, entry, cause) {
    return {
      ok: false,
      reason,
      error: cause ? (cause.message || String(cause)) : undefined,
      text,
      advances: [],
      advancesF32: new Float32Array(0),
      baseAdvances: [],
      codePoints: new Uint32Array(0),
      codeUnitOffsets: new Uint32Array([0]),
      codePointCount: 0,
      count: 0,
      width: NaN,
      naturalWidth: NaN,
      fontMetrics: null,
      fontKey: entry ? entry.fontKey : (spec ? spec.fontKey : undefined),
      faceIndex: spec ? spec.faceIndex : undefined,
      fontSizePx: spec ? spec.fontSizePx : undefined,
      metricsRev: spec && spec.metricsRev !== undefined ? spec.metricsRev : defaultMetricsRev,
    };
  }

  function measureRunWithEntry(text, spec, entry) {
    const value = text == null ? '' : String(text);
    const fontSizePx = spec.fontSizeExplicit ? spec.fontSizePx : entry.registeredFontSizePx;
    const faceIndex = spec.faceIndex !== undefined ? spec.faceIndex : entry.faceIndex;
    const letterSpacing = spec.letterSpacingExplicit
      ? spec.letterSpacing
      : (entry.defaultLetterSpacing !== undefined ? entry.defaultLetterSpacing : spec.letterSpacing);

    if (!Number.isFinite(fontSizePx) || fontSizePx < 0 || !Number.isFinite(letterSpacing)) {
      return missingRunResult(value, 'invalid-font-size-or-letter-spacing', { ...spec, fontSizePx }, entry);
    }
    if (!getFaceMeta(entry, faceIndex)) {
      return missingRunResult(value, 'font-not-open', { ...spec, fontSizePx }, entry);
    }

    let probeShaper;
    try {
      probeShaper = openShaperAt(entry, faceIndex, fontSizePx);
    } catch (err) {
      return missingRunResult(value, 'font-not-open', { ...spec, fontSizePx }, entry, err);
    }
    if (!probeShaper.face || probeShaper.face.faceIndex !== faceIndex) {
      return missingRunResult(value, 'font-not-open', { ...spec, fontSizePx }, entry);
    }

    const cps = [];
    const codeUnitOffsets = [0];
    for (let i = 0; i < value.length; ) {
      const cp = value.codePointAt(i);
      cps.push(cp);
      i += cp > 0xffff ? 2 : 1;
      codeUnitOffsets.push(i);
    }

    if (cps.length >= 2) {
      const shaping = checkShapingForEntry(entry, faceIndex, fontSizePx, cps);
      if (!shaping.ok && isUnsupportedShapingCode(shaping.code)) {
        const rejected = missingRunResult(value, 'unsupported-shaping', { ...spec, fontSizePx }, entry);
        rejected.shapingCode = shaping.code;
        rejected.shapingReason = shaping.reason;
        return rejected;
      }
    }

    const includeKerning = spec.includeKerningExplicit
      ? spec.includeKerning
      : (entry.defaultIncludeKerning !== undefined ? entry.defaultIncludeKerning : defaultIncludeKerning);
    const policy = spec.missingGlyphPolicy || entry.defaultMissingGlyphPolicy || defaultMissingGlyphPolicy;
    const n = cps.length;
    const advances = new Array(n);
    const baseAdvances = new Array(n);
    const codePoints = new Uint32Array(n);
    const glyphSources = new Array(n);
    let anyMissing = false;

    for (let i = 0; i < n; i += 1) {
      const cp = cps[i];
      codePoints[i] = cp;
      if (cp === 0x0a || cp === 0x0d) {
        baseAdvances[i] = 0;
        advances[i] = 0;
        glyphSources[i] = { entry, faceIndex };
        continue;
      }
      let srcEntry = entry;
      let srcFace = faceIndex;
      if (isCombiningMarkOrVariationSelector(cp)) {
        baseAdvances[i] = 0;
        advances[i] = 0;
        glyphSources[i] = { entry, faceIndex };
        continue;
      }
      if (!hasGlyphInEntry(entry, cp, faceIndex)) {
        if (policy === 'missing' || policy === 'fail' || policy === 'nan') {
          anyMissing = true;
        } else if (policy === 'fallback') {
          const fb = resolveFallbackEntry(entry, { ...spec, missingGlyphPolicy: policy, fontSizePx }, cp);
          if (fb) {
            srcEntry = fb.entry;
            srcFace = fb.faceIndex;
          }
        }
      }
      glyphSources[i] = { entry: srcEntry, faceIndex: srcFace };
      let adv;
      try {
        adv = advancePxForCp(srcEntry, srcFace, fontSizePx, cp);
      } catch {
        adv = NaN;
      }
      if (!Number.isFinite(adv)) anyMissing = true;
      const base = Number.isFinite(adv) ? adv : 0;
      baseAdvances[i] = base;
      advances[i] = base;
    }

    if (includeKerning) {
      for (let i = 0; i + 1 < n; i += 1) {
        if (cps[i] === 0x0a || cps[i] === 0x0d || cps[i + 1] === 0x0a || cps[i + 1] === 0x0d) continue;
        if (isCombiningMarkOrVariationSelector(cps[i]) || isCombiningMarkOrVariationSelector(cps[i + 1])) continue;
        const a = glyphSources[i];
        const b = glyphSources[i + 1];
        if (a.entry !== b.entry || a.faceIndex !== b.faceIndex) continue;
        const k = kernPxForPair(a.entry, a.faceIndex, fontSizePx, cps[i], cps[i + 1]);
        advances[i] = Math.fround(advances[i] + k);
      }
    }

    for (let i = 0; i < n; i += 1) {
      if (cps[i] === 0x0a || cps[i] === 0x0d) continue;
      advances[i] = Math.fround(advances[i] + letterSpacing);
    }

    const faceMeta = getFaceMeta(entry, faceIndex);
    const upem = faceMeta ? faceMeta.unitsPerEm : entry.unitsPerEm;
    const { ascPx, descPx, lhPx } = verticalMetricsPx(entry, faceMeta, fontSizePx);
    const metricsParts = makeFontMetricsBundleParts(lhPx, ascPx, descPx, spec.lineHeight, fontSizePx);
    const width = sumStepsF32(advances);
    const metricsRev = spec.metricsRev !== undefined ? spec.metricsRev : defaultMetricsRev;
    const fmSummary = {
      ...metricsParts.kernelFontMetrics,
      ...metricsParts.summary,
    };

    return {
      ok: !anyMissing,
      reason: anyMissing ? 'advance-missing' : 'ok',
      text: value,
      advances,
      advancesF32: Float32Array.from(advances),
      baseAdvances,
      codePoints,
      codeUnitOffsets: Uint32Array.from(codeUnitOffsets),
      codePointCount: n,
      count: n,
      width: anyMissing ? NaN : width,
      naturalWidth: width,
      fontMetrics: fmSummary,
      kernelFontMetrics: metricsParts.kernelFontMetrics,
      xHeight: metricsParts.xHeight,
      lineGap: fmSummary.lineGap,
      baseline: fmSummary.baseline,
      ascent: fmSummary.ascent,
      descent: fmSummary.descent,
      lineHeight: fmSummary.lineHeight,
      fontKey: entry.fontKey,
      fontKeyId: entry.fontKeyIds[0],
      faceIndex,
      fontSizePx,
      letterSpacing: Math.fround(letterSpacing),
      includeKerning: Boolean(includeKerning),
      fontHash: entry.fontHash,
      unitsPerEm: upem,
      metricsRev,
    };
  }

  function measureRun(text, fontSpecInput, extra = {}) {
    assertAlive();
    const inputObj = {
      ...(fontSpecInput && typeof fontSpecInput === 'object' ? fontSpecInput : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {})),
      ...(extra || {}),
    };
    const { spec, candidates } = candidateEntriesForFontSpec(inputObj);
    if (candidates.length === 0) {
      return missingRunResult(text == null ? '' : String(text), 'font-not-found', spec, null);
    }
    return measureRunWithEntry(text, spec, candidates[0]);
  }

  function getKernelFontMetrics(fontSpecInput) {
    assertAlive();
    const { spec, candidates } = candidateEntriesForFontSpec(fontSpecInput);
    if (!candidates.length) return null;
    const entry = candidates[0];
    const targetSize = spec.fontSizeExplicit ? spec.fontSizePx : entry.registeredFontSizePx;
    if (!Number.isFinite(targetSize) || targetSize < 0) return null;
    const faceIndex = spec.faceIndex !== undefined ? spec.faceIndex : entry.faceIndex;
    const faceMeta = getFaceMeta(entry, faceIndex);
    if (!faceMeta) return null;
    const { ascPx, descPx, lhPx } = verticalMetricsPx(entry, faceMeta, targetSize);
    const parts = makeFontMetricsBundleParts(lhPx, ascPx, descPx, spec.lineHeight, targetSize);
    return parts.kernelFontMetrics;
  }

  function buildTextBundle(text, fontSpecInput, bundleOptions = {}) {
    assertAlive();
    const value = text == null ? '' : String(text);
    const specInput = fontSpecInput && typeof fontSpecInput === 'object' ? { ...fontSpecInput } : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {});
    for (const k of ['letterSpacing', 'includeKerning', 'fontKerning', 'lineHeight', 'fontSizePx', 'fontSize', 'faceIndex', 'metricsRev', 'missingGlyphPolicy']) {
      if (bundleOptions[k] !== undefined && specInput[k] === undefined) specInput[k] = bundleOptions[k];
    }

    const run = measureRun(value, specInput);
    if (!run.ok || !run.fontMetrics) {
      if (bundleOptions.strict === false) return null;
      throw new FontShaperBridgeError(`cannot build TextBundle for ${String(run.fontKey ?? '')}: ${run.reason}`, 'TEXT_BUNDLE_FAILED', { reason: run.reason });
    }

    const fm = run.kernelFontMetrics;
    const width = run.width;
    const advancesArray = Array.from(run.advances);
    const metricsRev = bundleOptions.metricsRev !== undefined
      ? bundleOptions.metricsRev
      : (run.metricsRev !== undefined ? run.metricsRev : defaultMetricsRev);
    const xHeight = bundleOptions.xHeight !== undefined ? bundleOptions.xHeight : run.xHeight;

    const textMetrics = {
      width,
      ascent: fm.ascent,
      descent: fm.descent,
      normalLineHeight: fm.normalLineHeight,
      xHeight,
      strutAscent: fm.strutAscent,
      lineAscent: fm.lineAscent,
      lineBoxHeight: fm.lineBoxHeight,
    };

    const inlineEntry = {
      kind: 'text',
      width,
      ascent: fm.ascent,
      descent: fm.descent,
      normalLineHeight: fm.normalLineHeight,
      trimWidth: width,
      strutAscent: fm.strutAscent,
      text: value,
      textOffset: 0,
      advances: advancesArray.slice(),
      lineAscent: fm.lineAscent,
      lineBoxHeight: fm.lineBoxHeight,
      advanceOnly: false,
      naturalLineHeight: fm.normalLineHeight,
      firstLine: null,
    };

    const bundle = {
      text: value,
      inline: bundleOptions.includeInline === false ? null : [inlineEntry],
      textMetrics,
      fontMetrics: fm,
      advances: advancesArray,
      width,
      metricsRev,
      fontKey: run.fontKey,
      fontSizePx: run.fontSizePx,
      unitsPerEm: run.unitsPerEm,
    };

    if (bundleOptions.validate !== false) {
      normalizeTextBundle(bundle);
      encodeTextBundle(bundle);
    }
    return bundle;
  }

  function resolveBaseAdvanceFor(fontKeyId, codePoint, boundSizePx, policyOverride) {
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) return undefined;
    const entry = lookupByFontKeyId(fontKeyId);
    if (!entry) return undefined;
    const sizePx = Number.isFinite(boundSizePx) && boundSizePx >= 0 ? boundSizePx : entry.registeredFontSizePx;
    const faceIndex = entry.faceIndex;
    const policy = policyOverride || entry.defaultMissingGlyphPolicy || defaultMissingGlyphPolicy;

    try {
      if (isCombiningMarkOrVariationSelector(cp)) return 0;
      if (!hasGlyphInEntry(entry, cp, faceIndex)) {
        if (policy === 'missing' || policy === 'fail' || policy === 'nan') {
          return undefined;
        }
        if (policy === 'fallback') {
          const fb = resolveFallbackEntry(entry, { fontSizePx: sizePx, missingGlyphPolicy: policy }, cp);
          if (fb) {
            const fbAdv = advancePxForCp(fb.entry, fb.faceIndex, sizePx, cp);
            return Number.isFinite(fbAdv) ? fbAdv : undefined;
          }
        }
      }
      const adv = advancePxForCp(entry, faceIndex, sizePx, cp);
      return Number.isFinite(adv) ? adv : undefined;
    } catch {
      return undefined;
    }
  }

  function checkShapingForFontKeyId(fontKeyId, codePoints, boundSizePx) {
    const entry = lookupByFontKeyId(fontKeyId);
    if (!entry) return { code: 41, ok: false, reason: 'unsupported-ligature' };
    let cps = null;
    try {
      cps = Array.isArray(codePoints) ? codePoints : (codePoints == null ? [] : null);
    } catch {
      cps = null;
    }
    if (cps === null) return { code: 41, ok: false, reason: 'unsupported-ligature' };
    const sizePx = Number.isFinite(boundSizePx) && boundSizePx >= 0 ? boundSizePx : entry.registeredFontSizePx;
    return checkShapingForEntry(entry, entry.faceIndex, sizePx, cps);
  }

  function registerInitialFonts() {
    if (options.fonts && typeof options.fonts === 'object' && !Array.isArray(options.fonts)) {
      for (const [key, val] of Object.entries(options.fonts)) {
        if (isByteSource(val) || isShaperLike(val)) {
          registerFont({ fontKey: key, ...(key === 'default' ? { makeDefault: true } : {}) }, val);
        } else if (val && typeof val === 'object') {
          registerFont({ fontKey: key, ...val }, pickFirstDefined(val.fontBytes, val.shaper));
        }
      }
    } else if (Array.isArray(options.fonts)) {
      for (const item of options.fonts) registerFont(item);
    }
    if (isByteSource(options.fontBytes)) {
      registerFont({
        fontKey: options.fontKey !== undefined ? options.fontKey : 'default',
        fontFamily: options.fontFamily,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        faceIndex: options.faceIndex,
        fontSizePx: options.fontSizePx,
        makeDefault: true,
      }, options.fontBytes);
    } else if (entries.length === 0 && primaryShaper && primaryShaper.face) {
      const f = primaryShaper.face;
      registerFont({
        fontKey: options.fontKey !== undefined ? options.fontKey : (primaryShaperKeyFromFamily(options.fontFamily) || 'default'),
        fontFamily: options.fontFamily,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        faceIndex: options.faceIndex !== undefined ? options.faceIndex : f.faceIndex,
        fontSizePx: options.fontSizePx !== undefined ? options.fontSizePx : f.fontSizePx,
        makeDefault: true,
      }, primaryShaper);
    }
  }

  function primaryShaperKeyFromFamily(family) {
    const list = splitFontFamilyList(family);
    return list.length === 1 ? list[0] : null;
  }

  function dispose() {
    if (disposed) return;
    for (const entry of entries) releaseEntryResources(entry);
    byKey.clear();
    byFontKeyId.clear();
    byFamily.clear();
    entries.length = 0;
    defaultEntry = null;
    disposed = true;
  }

  registerInitialFonts();

  return {
    get options() { return options; },
    get defaultFontKeyId() {
      if (defaultEntry && defaultEntry.fontKeyIds.length) return defaultEntry.fontKeyIds[0];
      return options.fontKeyId !== undefined ? options.fontKeyId : 0;
    },
    get defaultFontKey() {
      return defaultEntry ? defaultEntry.fontKey : undefined;
    },
    get defaultFontSizePx() {
      return defaultEntry ? defaultEntry.registeredFontSizePx : defaultFontSizePx;
    },
    get entries() { return entries.slice(); },
    get createdInstanceCount() { return createdInstances; },
    registerFont,
    registerFontForSize,
    unregisterFont,
    measureRun,
    measureRunWithEntry,
    getKernelFontMetrics,
    buildTextBundle,
    candidateEntriesForFontSpec,
    findEntriesForSpec,
    lookupByFontKeyId,
    resolveBaseAdvanceFor,
    checkShapingForFontKeyId,
    kernPxForFontKeyId,
    getFaceMeta,
    hasGlyphInEntry,
    dispose,
  };
}

function attachCommonMethods(target, core, boundOpts = {}) {
  const hasBoundSize = Number.isFinite(boundOpts.fontSizePx) && boundOpts.fontSizePx >= 0 && boundOpts._isForFontSizeView === true;
  const boundSizePx = hasBoundSize ? boundOpts.fontSizePx : undefined;

  const defaultFontKeyIdRef = () => {
    if (boundOpts.fontKeyId !== undefined) return boundOpts.fontKeyId;
    return core.defaultFontKeyId;
  };
  const defaultIncludeKerning = !isKerningDisabled(boundOpts) && !isKerningDisabled(core.options);

  Object.defineProperty(target, '_bridgeCore', { value: core, enumerable: false, configurable: true });
  target._coreOptions = { ...core.options, ...boundOpts };

  target.measureRun = (text, fontSpec, extra) => {
    const fs = {
      ...(hasBoundSize ? { fontSizePx: boundSizePx } : {}),
      ...(fontSpec && typeof fontSpec === 'object' ? fontSpec : (fontSpec != null ? { fontFamily: fontSpec } : {})),
      ...(extra || {}),
    };
    if (boundOpts.missingGlyphPolicy && (!fontSpec || fontSpec.missingGlyphPolicy === undefined) && (!extra || extra.missingGlyphPolicy === undefined)) {
      fs.missingGlyphPolicy = boundOpts.missingGlyphPolicy;
    }
    return core.measureRun(text, fs);
  };
  target.measureAdvances = target.measureRun;
  target.buildTextBundle = (text, fontSpec, bundleOptions) => {
    const fs = {
      ...(hasBoundSize ? { fontSizePx: boundSizePx } : {}),
      ...(fontSpec && typeof fontSpec === 'object' ? fontSpec : (fontSpec != null ? { fontFamily: fontSpec } : {})),
    };
    return core.buildTextBundle(text, fs, bundleOptions || {});
  };
  target.getFontMetrics = (fontSpec) => core.getKernelFontMetrics({
    ...(hasBoundSize ? { fontSizePx: boundSizePx } : {}),
    ...(fontSpec && typeof fontSpec === 'object' ? fontSpec : (fontSpec != null ? { fontFamily: fontSpec } : {})),
  });
  target.registerFont = (a, b, c) => core.registerFont(a, b, c);
  target.registerFontForSize = (key, fontBytes, fontSizePx, opts) => core.registerFontForSize(key, fontBytes, fontSizePx, opts);
  target.unregisterFont = (k) => core.unregisterFont(k);
  target.hasFont = (fontSpec) => core.candidateEntriesForFontSpec(fontSpec).candidates.length > 0;
  target.listFonts = () => core.entries.map((e) => ({
    fontKey: e.fontKey,
    fontKeyId: e.fontKeyIds[0],
    fontFamily: e.fontFamily,
    faceIndex: e.faceIndex,
    fontSizePx: e.registeredFontSizePx,
    unitsPerEm: e.unitsPerEm,
    fontHash: e.fontHash,
  }));
  const isDerivedView = boundOpts._isDerivedView === true || boundOpts._isForFontSizeView === true;
  // Only the root provider owns and disposes the shared core; derived views (forFontSize) never tear it down.
  target.dispose = () => { if (!isDerivedView) core.dispose(); };

  Object.defineProperty(target, 'defaultFontKeyId', { get: () => core.defaultFontKeyId, enumerable: true });
  Object.defineProperty(target, 'fontSizePx', { get: () => (hasBoundSize ? boundSizePx : core.defaultFontSizePx), enumerable: true });
  Object.defineProperty(target, 'wasmInstanceCount', { get: () => core.createdInstanceCount, enumerable: true });
  Object.defineProperty(target, 'createdInstanceCount', { get: () => core.createdInstanceCount, enumerable: true });
  Object.defineProperty(target, 'hasKerning', { get: () => defaultIncludeKerning, enumerable: true });

  target.resolveBaseAdvance = function resolveBaseAdvance(fontKeyId, codePoint) {
    if (codePoint === undefined) {
      if (fontKeyId === undefined) return undefined;
      return core.resolveBaseAdvanceFor(defaultFontKeyIdRef(), fontKeyId, boundSizePx, boundOpts.missingGlyphPolicy);
    }
    return core.resolveBaseAdvanceFor(fontKeyId, codePoint, boundSizePx, boundOpts.missingGlyphPolicy);
  };
  target.getCharAdvance = target.resolveBaseAdvance;
  target.getAdvance = (cp) => target.resolveBaseAdvance(defaultFontKeyIdRef(), cp);

  target.getKernForFont = function getKernForFont(fontKeyId, left, right) {
    return core.kernPxForFontKeyId(fontKeyId, left, right, boundSizePx, true);
  };

  // Burst-reset hooks shared with the per-char resolver below (defined
  // before the window machinery): kerning calls end a burst, exactly as
  // kerningResolverPoisoned does for the object advancesRef.
  const burstResetHooks = [];

  target.kerningResolver = function kerningResolver(fontKeyId, left, right) {
    for (const reset of burstResetHooks) reset();
    if (!defaultIncludeKerning) return 0;
    return core.kernPxForFontKeyId(fontKeyId, left, right, boundSizePx, true);
  };

  target.getKerning = function getKerning(a, b, c) {
    for (const reset of burstResetHooks) reset();
    if (!defaultIncludeKerning) return 0;
    if (c === undefined) {
      return core.kernPxForFontKeyId(defaultFontKeyIdRef(), a, b, boundSizePx, true);
    }
    return core.kernPxForFontKeyId(a, b, c, boundSizePx, true);
  };

  // kern follows the length-2 (left, right) convention of M72 FontShaper and M53 resolveKernDelta.
  // Use getKernForFont(fontKeyId, left, right) or kerningResolver(fontKeyId, left, right) for explicit fontKeyId.
  target.kern = function kern(left, right) {
    if (!defaultIncludeKerning) return 0;
    return core.kernPxForFontKeyId(defaultFontKeyIdRef(), left, right, boundSizePx, true);
  };

  // Per-char advance provider for penRun advancesRef (bare callable path):
  // penRun calls it with prev=-1 for every cp, so the bare callable must
  // carry the same sliding-window burst poisoning as the object
  // advancesRef. When kerning is enabled and penRun calls (fk, cp, -1)
  // without a kernLookup, returning undefined for non-first cps still
  // forces advance-missing -> tier 2 (L2) instead of silently emitting an
  // un-kerned L1 width. A prev-only pair probe cannot see >=3-component
  // GSUB ligatures (e.g. f+f+i with no pair rules), so each call probes
  // every suffix ending at cp within a per-fk window; the window resets
  // on kern calls (target.kerningResolver/getKerning above), which
  // penRun only issues after its base-advance burst. Calls arriving with
  // a real prev: prev is the caller's stated prefix; when the window is
  // continuous with prev it is probed the same way, otherwise on GSUB
  // fonts continuity is unproven and the step fails closed (undefined).
  // Use provider.advancesRef, ...provider.toAdvanceResolver(),
  // provider.toPenRunSpec() or provider.penRunSpec for kern-aware L1.
  const PER_CHAR_WINDOW = 8;
  const perCharByFk = new Map();
  const perCharSeqCache = new Map();
  const MAX_PER_CHAR_SEQ_CACHE = 8192;
  function perCharSeqIsUnsupported(fk, cps) {
    const key = `${fk}|${cps.join(',')}`;
    let hit = perCharSeqCache.get(key);
    if (hit === undefined) {
      const res = core.checkShapingForFontKeyId(fk, cps, boundSizePx);
      hit = !res.ok && isUnsupportedShapingCode(res.code);
      if (perCharSeqCache.size < MAX_PER_CHAR_SEQ_CACHE) perCharSeqCache.set(key, hit);
    }
    return hit;
  }
  function perCharSuffixIsUnsupported(fk, prevWin, cp) {
    for (let k = prevWin.length - 1; k >= 0; k -= 1) {
      const seq = prevWin.slice(k).concat(cp);
      if (!perCharSeqIsUnsupported(fk, seq)) continue;
      if (seq.length <= 2) return true;
      if (!perCharSeqIsUnsupported(fk, seq.slice(0, -1))) return true;
    }
    return false;
  }
  const perCharGsubCache = new Map();
  function perCharFontHasGsub(fk) {
    let hit = perCharGsubCache.get(fk);
    if (hit !== undefined) return hit;
    hit = false;
    try {
      const entry = core.lookupByFontKeyId(fk);
      const bytes = entry && entry.fontBytes;
      if (bytes && bytes.length >= 12) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sfntOffset = resolveSfntOffset(bytes, entry.faceIndex || 0);
        if (sfntOffset >= 0 && sfntOffset + 6 <= bytes.byteLength) {
          const numTables = view.getUint16(sfntOffset + 4, false);
          for (let i = 0; i < numTables; i += 1) {
            const rec = sfntOffset + 12 + i * 16;
            if (rec + 4 > bytes.byteLength) break;
            // 'GSUB' = 0x47535542
            if (view.getUint32(rec, false) === 0x47535542) { hit = true; break; }
          }
        }
      }
    } catch {
      hit = false;
    }
    if (perCharGsubCache.size < 1024) perCharGsubCache.set(fk, hit);
    return hit;
  }
  burstResetHooks.push(() => { perCharByFk.clear(); });
  function perCharNote(fk, cp) {
    let win = perCharByFk.get(fk);
    if (!win) {
      win = [];
      perCharByFk.set(fk, win);
    }
    win.push(cp);
    if (win.length > PER_CHAR_WINDOW) win.shift();
    return win;
  }
  const perCharAdvanceResolver = function resolvePerCharAdvance(fontKeyId, codePoint, prevCodePoint) {
    const prev = normalizeCodePoint(prevCodePoint);
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) return undefined;
    const win = perCharByFk.get(fontKeyId) || [];
    const continuous = prev >= 0 && win.length > 0 && win[win.length - 1] === prev;
    if (prev >= 0) {
      if (!continuous && perCharFontHasGsub(fontKeyId)) {
        perCharByFk.set(fontKeyId, [prev, cp]);
        return undefined;
      }
      const baseWin = continuous ? win : [prev];
      if (baseWin.length >= PER_CHAR_WINDOW && perCharFontHasGsub(fontKeyId)) {
        perCharByFk.set(fontKeyId, baseWin.concat(cp).slice(-PER_CHAR_WINDOW));
        return undefined;
      }
      const poisoned = perCharSuffixIsUnsupported(fontKeyId, baseWin, cp);
      perCharByFk.set(fontKeyId, baseWin.concat(cp).length > PER_CHAR_WINDOW
        ? baseWin.concat(cp).slice(-PER_CHAR_WINDOW)
        : baseWin.concat(cp));
      if (poisoned) return undefined;
      const base = core.resolveBaseAdvanceFor(fontKeyId, codePoint, boundSizePx, boundOpts.missingGlyphPolicy);
      if (!Number.isFinite(base)) return undefined;
      return base + core.kernPxForFontKeyId(fontKeyId, prev, cp, boundSizePx, true);
    }
    // No prev (bare callable burst): one cp's answer cannot prove a
    // >=3-component rule does not complete at cp from earlier cps on
    // GSUB fonts, so the window probe is the only evidence; when
    // kerning is enabled the historical kern-loss refusal still applies
    // to every non-first cp (undefined -> tier 2 via advance-missing).
    const poisoned = win.length > 0
      && (perCharSuffixIsUnsupported(fontKeyId, win, cp)
        || (win.length >= PER_CHAR_WINDOW && perCharFontHasGsub(fontKeyId)));
    perCharNote(fontKeyId, cp);
    if (poisoned) return undefined;
    if (!defaultIncludeKerning) {
      return core.resolveBaseAdvanceFor(fontKeyId, codePoint, boundSizePx, boundOpts.missingGlyphPolicy);
    }
    if (win.length === 0 && boundOpts.allowBaseOnlyPerChar === true) {
      return core.resolveBaseAdvanceFor(fontKeyId, codePoint, boundSizePx, boundOpts.missingGlyphPolicy);
    }
    return undefined;
  };

  target.advanceOf = function advanceOf(fontKeyId, codePoint, prevCodePoint) {
    const cp = normalizeCodePoint(codePoint);
    const prev = normalizeCodePoint(prevCodePoint);
    if (cp < 0) return undefined;
    const hasPrev = prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint !== -1 && prev >= 0;
    const win = perCharByFk.get(fontKeyId) || [];
    const continuous = hasPrev && win.length > 0 && win[win.length - 1] === prev;
    if (hasPrev) {
      if (!continuous && perCharFontHasGsub(fontKeyId)) {
        perCharByFk.set(fontKeyId, [prev, cp]);
        return undefined;
      }
      const baseWin = continuous ? win : [prev];
      if (baseWin.length >= PER_CHAR_WINDOW && perCharFontHasGsub(fontKeyId)) {
        perCharByFk.set(fontKeyId, baseWin.concat(cp).slice(-PER_CHAR_WINDOW));
        return undefined;
      }
      const poisoned = perCharSuffixIsUnsupported(fontKeyId, baseWin, cp);
      perCharByFk.set(fontKeyId, baseWin.concat(cp).length > PER_CHAR_WINDOW
        ? baseWin.concat(cp).slice(-PER_CHAR_WINDOW)
        : baseWin.concat(cp));
      if (poisoned) return undefined;
      const base = target.resolveBaseAdvance(fontKeyId, codePoint);
      if (!Number.isFinite(base)) return undefined;
      return base + core.kernPxForFontKeyId(fontKeyId, prev, cp, boundSizePx, true);
    }
    const poisoned = win.length > 0
      && (perCharSuffixIsUnsupported(fontKeyId, win, cp)
        || (win.length >= PER_CHAR_WINDOW && perCharFontHasGsub(fontKeyId)));
    perCharNote(fontKeyId, cp);
    if (poisoned) return undefined;
    return target.resolveBaseAdvance(fontKeyId, codePoint);
  };

  target.toAdvanceResolver = (resolverOptions = {}) => ({
    advancesRef: advancesObject,
    advanceResolver: (fontKeyId, cp) => target.resolveBaseAdvance(fontKeyId, cp),
    advanceResolverArg: 'fontKeyId_cp',
    advanceProvider: advancesObject,
    kerningResolver: function kerningResolver(fontKeyId, left, right) {
      return target.kerningResolver(fontKeyId, left, right);
    },
    getAdvance: (cp) => target.resolveBaseAdvance(defaultFontKeyIdRef(), cp),
    getKerning: target.getKerning,
    hasKerning: defaultIncludeKerning,
    fontKeyId: resolverOptions.fontKeyId !== undefined ? resolverOptions.fontKeyId : defaultFontKeyIdRef(),
  });

  // Same run-level burst guard as FontShaper.createAdvanceCache: the
  // cache asks for plain per-cp base advances and deduplicates repeats, so
  // a >=3-component GSUB rule never reaches any resolver probe on a fresh
  // cache. Wrap resolveBaseAdvance/fillAdvances/advanceOf with the shared
  // suffix probe (poisonCache/burstSuffixIsUnsupported): a suffix-
  // completing rule refuses the whole run, and any burst past the window
  // on a GSUB font fails closed instead of silently metering plain widths.
  // Fonts without a GSUB table keep the plain cache behaviour (long runs
  // stay honest). Kern calls end a burst, exactly as kerningResolverPoisoned.
  target.createAdvanceCache = (cacheOptions = {}) => {
    const cache = createAdvanceCache({
      ...cacheOptions,
      advanceTable: null,
      advanceResolver: (fk, cp) => target.resolveBaseAdvance(fk, cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: target.kerningResolver,
    });
    const guardedFks = new Map(); // fk -> true if any registered entry behind fk has a GSUB table
    const cacheFontHasGsub = (fk) => {
      let hit = guardedFks.get(fk);
      if (hit !== undefined) return hit;
      let answer = false;
      try {
        const entry = core.lookupByFontKeyId(fk);
        if (entry && fontHasGsubTable(entry.fontKeyIds[0])) {
          answer = true;
        } else {
          for (const e of core.entries) {
            if (fontHasGsubTable(e.fontKeyIds[0])) { answer = true; break; }
          }
        }
      } catch {
        answer = false;
      }
      if (guardedFks.size < 1024) guardedFks.set(fk, answer);
      return answer;
    };
    const runGuardByFk = new Map();
    const clearRunGuard = () => { runGuardByFk.clear(); };
    burstResetHooks.push(clearRunGuard);
    const probeStep = (fk, cpRaw) => {
      const cp = normalizeCodePoint(cpRaw);
      if (cp < 0 || isCombiningMarkOrVariationSelector(cp)) return true;
      if (!cacheFontHasGsub(fk)) return true;
      const prevWin = runGuardByFk.get(fk) || [];
      if (prevWin.length >= BURST_WINDOW_SIZE) return false;
      const poisoned = prevWin.length > 0 && burstSuffixIsUnsupported(fk, prevWin, cp);
      const candidate = prevWin.concat(cp);
      runGuardByFk.set(fk, candidate.length > BURST_WINDOW_SIZE
        ? candidate.slice(candidate.length - BURST_WINDOW_SIZE)
        : candidate);
      return !poisoned;
    };
    const rawResolve = cache.resolveBaseAdvance.bind(cache);
    cache.resolveBaseAdvance = (fontKeyId, codePoint) => {
      if (!probeStep(fontKeyId, codePoint)) return undefined;
      return rawResolve(fontKeyId, codePoint);
    };
    cache.getCharAdvance = cache.resolveBaseAdvance;
    const rawAdvanceOf = cache.advanceOf.bind(cache);
    cache.advanceOf = (fontKeyId, codePoint, prevCodePoint) => {
      const hasPrev = prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint !== -1;
      if (hasPrev) {
        const cp = normalizeCodePoint(codePoint);
        const prev = normalizeCodePoint(prevCodePoint);
        if (cp >= 0 && prev >= 0 && cacheFontHasGsub(fontKeyId)) {
          if (isCombiningMarkOrVariationSelector(cp) || isCombiningMarkOrVariationSelector(prev)) return rawResolve(fontKeyId, codePoint);
          const win = runGuardByFk.get(fontKeyId) || [];
          const continuous = win.length > 0 && win[win.length - 1] === prev;
          const baseWin = continuous ? win : [prev];
          if (baseWin.length >= BURST_WINDOW_SIZE) return undefined;
          if (burstSuffixIsUnsupported(fontKeyId, baseWin, cp)) {
            const candidate = baseWin.concat(cp);
            runGuardByFk.set(fontKeyId, candidate.length > BURST_WINDOW_SIZE
              ? candidate.slice(candidate.length - BURST_WINDOW_SIZE)
              : candidate);
            return undefined;
          }
          const candidate = baseWin.concat(cp);
          runGuardByFk.set(fontKeyId, candidate.length > BURST_WINDOW_SIZE
            ? candidate.slice(candidate.length - BURST_WINDOW_SIZE)
            : candidate);
          // The raw cache advanceOf would re-enter the wrapped
          // resolveBaseAdvance and double-note this cp; compose the
          // kerned step from the raw resolve + cache kerning instead.
          // The kern lookup fires target.kerningResolver, which clears
          // the run guard (burst boundary); restore this step's window
          // afterwards so a prev-qualified chain keeps its history.
          // A pair step seeds the window with its evidenced prefix
          // ([prev, cp]): a following prev-qualified step then probes
          // the full triple. The kern lookup below seals the burst,
          // so a following no-prev step starts fresh instead of
          // chaining the seed into a phantom triple.
          const base = rawResolve(fontKeyId, codePoint);
          if (base === undefined) return undefined;
          const stepped = baseWin.concat(cp);
          const value = typeof cache.getKerning === 'function' && cache.hasKerning
            ? base + cache.getKerning(fontKeyId, prev, cp)
            : base;
          runGuardByFk.set(fontKeyId, stepped.length > BURST_WINDOW_SIZE
            ? stepped.slice(stepped.length - BURST_WINDOW_SIZE)
            : stepped);
          return value;
        }
        return rawAdvanceOf(fontKeyId, codePoint, prevCodePoint);
      }
      if (!probeStep(fontKeyId, codePoint)) return undefined;
      return rawResolve(fontKeyId, codePoint);
    };
    const rawFill = cache.fillAdvances.bind(cache);
    cache.fillAdvances = (fontKeyId, text, out, fillOptions) => {
      const value = text == null ? '' : String(text);
      const cps = [];
      for (let i = 0; i < value.length;) {
        const cp = value.codePointAt(i);
        cps.push(cp);
        i += cp > 0xffff ? 2 : 1;
      }
      if (cps.length > 0 && cacheFontHasGsub(fontKeyId)) {
        const rawMode = Boolean(fillOptions && fillOptions.rawAdvances);
        if (!rawMode || defaultIncludeKerning) {
          const window = (runGuardByFk.get(fontKeyId) || []).slice();
          for (let idx = 0; idx < cps.length; idx += 1) {
            const cp = cps[idx];
            if (isCombiningMarkOrVariationSelector(cp)) continue;
            if (window.length >= BURST_WINDOW_SIZE || burstSuffixIsUnsupported(fontKeyId, window, cp)) return -1;
            window.push(cp);
            if (window.length > BURST_WINDOW_SIZE) window.shift();
          }
          const snapshot = (runGuardByFk.get(fontKeyId) || []).slice();
          const result = rawFill(fontKeyId, text, out, fillOptions);
          runGuardByFk.set(fontKeyId, snapshot.concat(cps.filter((c) => !isCombiningMarkOrVariationSelector(c))).slice(-BURST_WINDOW_SIZE));
          return result;
        }
      }
      return rawFill(fontKeyId, text, out, fillOptions);
    };
    const rawClear = typeof cache.clear === 'function' ? cache.clear.bind(cache) : null;
    if (rawClear) {
      cache.clear = () => { clearRunGuard(); return rawClear(); };
    }
    return cache;
  };

  // Object view for penRun advancesRef auto-discovery: pen-run.mjs checks `typeof ref === 'object'`
  // before reading `ref.getKerning`, so expose a non-function advancesRef alongside the callable provider.
  //
  // P1 (M124 R1+R2) sequence poisoning: penRun resolves advances strictly per
  // code point via resolveBaseAdvance(fk, cp) — it never calls checkShaping. A
  // bare advancesRef therefore metered GSUB ligature sequences (e.g. 'AV') as
  // plain dual-glyph widths at tier 1. penRun calls resolveBaseAdvance once
  // per code point in run order, then calls the kerning resolver for every
  // adjacent pair. The ref exploits that order: it remembers the recent cps
  // of the current burst and poisons (returns undefined) the current cp when
  // any suffix ending at the current cp is an unsupported GSUB substitution.
  //
  // R2: an adjacent-pair probe alone cannot see ligatures/contextual rules
  // whose input length is >= 3 (e.g. 'ffi' -> one glyph with no ff/fi pair
  // rules): checkShaping([f,f,i]) is 41 while both pairs are ok. The probe
  // therefore keeps a sliding window of the last BURST_WINDOW_SIZE cps and,
  // for each new cp, checks every suffix of that window (smallest first, so
  // the >=2 pair case is the first probe and longer hits follow). Rust
  // check_supported_shaping scans every start position, so suffix probes
  // cover backtrack/lookahead context inside the window as well. Ligature
  // component counts have no spec cap, so a burst longer than the window
  // cannot be cleared by suffix probes alone: it fails closed (poison)
  // when the font actually carries a GSUB table — probed once per fontKeyId
  // via the entry's sfntInfo/glyphLookup presence. Fonts without GSUB (the
  // common case) short-circuit in Rust and keep metering long runs at tier 1.
  // Any kern call ends the burst (penRun always kerns after its base-advance
  // burst), so the tracker resets between runs. Probes are cached per
  // (fk, suffix sequence); fonts without GSUB lookups short-circuit in Rust.
  const BURST_WINDOW_SIZE = 8;
  const poisonCache = new Map();
  const MAX_POISON_CACHE_ENTRIES = 8192;
  function seqIsUnsupported(fk, cps) {
    const key = `${fk}|${cps.join(',')}`;
    let hit = poisonCache.get(key);
    if (hit === undefined) {
      const res = core.checkShapingForFontKeyId(fk, cps, boundSizePx);
      hit = !res.ok && isUnsupportedShapingCode(res.code);
      if (poisonCache.size < MAX_POISON_CACHE_ENTRIES) poisonCache.set(key, hit);
    }
    return hit;
  }
  function pairIsUnsupported(fk, a, b) {
    return seqIsUnsupported(fk, [a, b]);
  }
  // Past the window, a rule longer than the window could complete with its
  // head clipped off. Suffix probes already catch every rule fully inside
  // the window; the residual risk is a rule longer than the window itself.
  // For GSUB fonts the burst therefore also probes the whole retained
  // window as one sequence (Rust scans every start inside it): a hit there
  // means a rule reaching into the window exists even though no suffix
  // ending at the current cp matched yet, so the run is already dishonest
  // and must refuse now. A clean full-window probe does not prove safety
  // against a >window rule, so overflowed GSUB bursts keep failing closed
  // at the overflow point (tier 2, never a wrong width); the window probe
  // is defense in depth for rules that end before the current cp. Fonts
  // without a GSUB table (sfnt directory check, cached per fontKeyId)
  // short-circuit: no rule can fire, long runs meter honestly at tier 1.
  const gsubPresenceCache = new Map();
  function fontHasGsubTable(fk) {
    let hit = gsubPresenceCache.get(fk);
    if (hit !== undefined) return hit;
    hit = false;
    try {
      const entry = core.lookupByFontKeyId(fk);
      const bytes = entry && entry.fontBytes;
      if (bytes && bytes.length >= 12) {
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sfntOffset = resolveSfntOffset(bytes, entry.faceIndex || 0);
        if (sfntOffset >= 0 && sfntOffset + 6 <= bytes.byteLength) {
          const numTables = view.getUint16(sfntOffset + 4, false);
          for (let i = 0; i < numTables; i += 1) {
            const rec = sfntOffset + 12 + i * 16;
            if (rec + 4 > bytes.byteLength) break;
            // 'GSUB' = 0x47535542
            if (view.getUint32(rec, false) === 0x47535542) { hit = true; break; }
          }
        }
      }
    } catch {
      hit = false;
    }
    if (gsubPresenceCache.size < 1024) gsubPresenceCache.set(fk, hit);
    return hit;
  }
  // Two phases share the sequence probes but must never pair across phase
  // boundaries: the pen phase (resolveBaseAdvance burst, cleared by kern
  // calls) and the glyph phase (packTextRun replays each run's cps through
  // getGlyph after penRun). Each phase keeps its own per-fk window; a kern
  // call clears the pen window, and the glyph window is cleared whenever a
  // pen burst starts (mode switch), so consecutive packTextRun calls and
  // consecutive penRuns never see each other's tail cps.
  const burstByFk = new Map();
  const glyphBurstByFk = new Map();
  let burstPhase = 'pen';
  function noteBurstCp(fk, cp) {
    let win = burstByFk.get(fk);
    if (!win) {
      win = [];
      burstByFk.set(fk, win);
    }
    win.push(cp);
    if (win.length > BURST_WINDOW_SIZE) win.shift();
    return win;
  }
  function noteGlyphBurstCp(fk, cp) {
    let win = glyphBurstByFk.get(fk);
    if (!win) {
      win = [];
      glyphBurstByFk.set(fk, win);
    }
    win.push(cp);
    if (win.length > BURST_WINDOW_SIZE) win.shift();
    return win;
  }
  function burstSuffixIsUnsupported(fk, prevWin, cp) {
    // prevWin holds the previous cps of this burst (current cp not yet
    // pushed). Probe every suffix ending at cp, smallest (pair) first so
    // the common AV case hits on the first probe. A suffix only poisons
    // when its rule COMPLETES at cp: the full suffix is unsupported while
    // the same suffix without cp is supported. Without the delta, a rule
    // that completed earlier in the window (already poisoned in this burst,
    // or stale tail cps from a previous run whose kern path did not clear
    // the tracker) would keep poisoning every later cp.
    for (let k = prevWin.length - 1; k >= 0; k -= 1) {
      const seq = prevWin.slice(k).concat(cp);
      if (!seqIsUnsupported(fk, seq)) continue;
      if (seq.length <= 2) return true;
      if (!seqIsUnsupported(fk, seq.slice(0, -1))) return true;
    }
    return false;
  }
  function resolveBaseAdvancePoisoned(fk, cpRaw) {
    const cp = normalizeCodePoint(cpRaw);
    if (cp >= 0 && !isCombiningMarkOrVariationSelector(cp)) {
      // Poison only fires for adjacent cps inside one penRun burst: the
      // tracker holds at most the recent window, kern calls clear it, so a
      // lone per-cp lookup (or a fresh burst) can never pair across runs.
      if (burstPhase !== 'pen') {
        burstPhase = 'pen';
        glyphBurstByFk.clear();
      }
      const prevWin = burstByFk.get(fk) || [];
      const overflowing = prevWin.length >= BURST_WINDOW_SIZE;
      const poisoned = prevWin.length > 0
        && (burstSuffixIsUnsupported(fk, prevWin, cp)
          || (overflowing && fontHasGsubTable(fk)));
      const candidate = prevWin.concat(cp);
      burstByFk.set(fk, candidate.length > BURST_WINDOW_SIZE
        ? candidate.slice(candidate.length - BURST_WINDOW_SIZE)
        : candidate);
      if (poisoned) return undefined;
    }
    return target.resolveBaseAdvance(fk, cpRaw);
  }
  // NOTE: target.resolveBaseAdvance stays the plain per-cp lookup — direct
  // callers querying a single code point must still get its advance (existing
  // tests pin provider.resolveBaseAdvance(fk, cp) for every cp). Only the
  // advancesRef handed to penRun carries burst poisoning, because penRun's
  // per-run call order (base burst, then kern calls) is what makes the burst
  // boundary observable. Kern calls also end a burst: they only happen after
  // a run's base-advance burst has finished.
  // Shared with createFontShaperGlyphProvider (packTextRun path): resolveChar-
  // Advance falls back to getGlyph synthesis when resolveBaseAdvance returns
  // undefined, so glyph synthesis must consult the same burst tracker rather
  // than the plain lookup, or the pack path resurrects the refused ligature.
  const burstPoison = {
    resolveBaseAdvance: resolveBaseAdvancePoisoned,
    resetBurst: () => { burstByFk.clear(); glyphBurstByFk.clear(); burstPhase = 'pen'; },
    isPoisoned: (fk, cpRaw) => {
      const cp = normalizeCodePoint(cpRaw);
      if (cp < 0 || isCombiningMarkOrVariationSelector(cp)) return false;
      if (burstPhase !== 'glyph') {
        burstPhase = 'glyph';
        burstByFk.clear();
      }
      const prevWin = glyphBurstByFk.get(fk) || [];
      if (prevWin.length === 0) return false;
      if (burstSuffixIsUnsupported(fk, prevWin, cp)) return true;
      return prevWin.length >= BURST_WINDOW_SIZE && fontHasGsubTable(fk);
    },
    noteCp: (fk, cpRaw) => {
      const cp = normalizeCodePoint(cpRaw);
      if (cp >= 0 && !isCombiningMarkOrVariationSelector(cp)) noteGlyphBurstCp(fk, cp);
    },
  };
  function kerningResolverPoisoned(fontKeyId, left, right) {
    burstByFk.clear();
    glyphBurstByFk.clear();
    burstPhase = 'pen';
    return kernPxForPairPub(fontKeyId, left, right);
  }
  function kernPxForPairPub(fontKeyId, left, right) {
    if (!defaultIncludeKerning) return 0;
    return core.kernPxForFontKeyId(fontKeyId, left, right, boundSizePx, true);
  }
  const advancesObject = {
    advanceResolverArg: 'fontKeyId_cp',
    hasKerning: defaultIncludeKerning,
    usesStaticPrebaked: false,
    isRuntimeCharCache: true,
    resolveBaseAdvance: resolveBaseAdvancePoisoned,
    getCharAdvance: resolveBaseAdvancePoisoned,
    getAdvance: (cp) => target.getAdvance(cp),
    checkShaping: (fk, codePoints) => core.checkShapingForFontKeyId(fk, codePoints, boundSizePx),
    getKerning: function getKerning(fontKeyId, left, right) {
      // Auto-discovery kern path used by penRun when no explicit kerningResolver
      // is supplied: it also only runs after the base-advance burst, so it
      // clears the burst tracker exactly like kerningResolverPoisoned.
      burstByFk.clear();
      glyphBurstByFk.clear();
      burstPhase = 'pen';
      return kernPxForPairPub(fontKeyId, left, right);
    },
    kerningResolver: kerningResolverPoisoned,
  };
  target.advancesRef = advancesObject;
  target.penRef = advancesObject;
  target.perCharAdvanceResolver = perCharAdvanceResolver;
  Object.defineProperty(target, '_burstPoison', { value: burstPoison, enumerable: false, configurable: true });

  Object.defineProperty(target, 'penRunSpec', {
    get: () => ({
      advancesRef: advancesObject,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: kerningResolverPoisoned,
    }),
    enumerable: true,
  });

  target.toPenRunSpec = (text, extra = {}) => {
    const value = text == null ? '' : String(text);
    const fontKeyId = extra.fontKeyId !== undefined ? extra.fontKeyId : defaultFontKeyIdRef();
    let advancesRef = advancesObject;
    if (extra.strict !== false && value.length > 0) {
      const cps = [];
      for (let i = 0; i < value.length;) {
        const cp = value.codePointAt(i);
        cps.push(cp);
        i += cp > 0xffff ? 2 : 1;
      }
      if (cps.length >= 2) {
        const shaping = core.checkShapingForFontKeyId(fontKeyId, cps, boundSizePx);
        if (!shaping.ok && isUnsupportedShapingCode(shaping.code)) {
          advancesRef = { ...advancesObject, resolveBaseAdvance: () => undefined, getCharAdvance: () => undefined };
        }
      }
    }
    return {
      ...extra,
      text: value,
      fontKeyId,
      advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: kerningResolverPoisoned,
    };
  };

  target.forFontSize = (sizePx, viewOptions = {}) => {
    const px = toFiniteNonNegative(sizePx, NaN);
    if (!Number.isFinite(px)) throw new RangeError(`forFontSize: fontSizePx must be a non-negative finite number, got ${sizePx}`);
    const viewOpts = { ...boundOpts, ...viewOptions, fontSizePx: px, _isForFontSizeView: true };
    const view = function boundFontSizeProvider(arg1, arg2, arg3) {
      if (typeof arg1 === 'number' && typeof arg2 === 'number' && Number.isInteger(arg2) && arg2 >= 0 && arg2 <= 0x10ffff) {
        return view.perCharAdvanceResolver(arg1, arg2, arg3);
      }
      const text = arg1 == null ? '' : String(arg1);
      const context = arg2 && typeof arg2 === 'object' ? arg2 : {};
      return viewWholeText(context, text);
    };
    const viewWholeText = (context, text) => {
      const slot = context.slot && typeof context.slot === 'object' ? context.slot : {};
      const fontSpec = buildContextFontSpec(context, slot, viewOpts, px);
      const run = core.measureRun(text, fontSpec);
      if (!run.ok || !Number.isFinite(run.width) || run.width < 0) return NaN;
      if (context.intrinsicWidthIsolation === false || slot.intrinsicWidthIsolation === false) return NaN;
      return run.width;
    };
    view.advanceResolverArg = 'fontKeyId_cp';
    view.advanceResolver = (fk, cp) => view.resolveBaseAdvance(fk, cp);
    view.advanceProvider = view.advanceResolver;
    view.providerKind = 'advance-provider';
    view.usesStaticPrebaked = false;
    view.isRuntimeCharCache = true;
    view.advancesIncludeLetterSpacing = false;
    attachCommonMethods(view, core, viewOpts);
    view.getGlyph = target.getGlyph || undefined;
    return view;
  };

  return target;
}

function buildContextFontSpec(context, slot, opts, defaultSizePx) {
  return {
    fontSizePx: pickFirstDefined(context.fontSizePx, context.fontSize, slot.fontSizePx, slot.fontSize, defaultSizePx),
    fontFamily: pickFirstDefined(context.fontFamily, slot.fontFamily, opts.fontFamily),
    fontKey: pickFirstDefined(context.fontKey, slot.fontKey),
    fontKeyId: pickFirstDefined(context.fontKeyId, slot.fontKeyId),
    faceIndex: pickFirstDefined(context.faceIndex, slot.faceIndex),
    font: pickFirstDefined(context.font, slot.font),
    letterSpacing: pickFirstDefined(context.letterSpacing, slot.letterSpacing, opts.letterSpacing, 0),
    includeKerning: pickFirstDefined(context.includeKerning, slot.includeKerning),
    fontKerning: pickFirstDefined(context.fontKerning, slot.fontKerning, opts.fontKerning),
    kerning: pickFirstDefined(context.kerning, slot.kerning),
    missingGlyphPolicy: context.missingGlyphPolicy || slot.missingGlyphPolicy || opts.missingGlyphPolicy,
    lineHeight: pickFirstDefined(context.lineHeight, slot.lineHeight, opts.lineHeight),
    metricsRev: pickFirstDefined(context.metricsRev, slot.metricsRev),
  };
}

export function createFontShaperAdvanceProvider(shaperOrOptions, maybeOptions) {
  const core = createBridgeCore(shaperOrOptions, maybeOptions);
  const opts = core.options;
  const defaultLetterSpacing = opts.letterSpacing !== undefined ? opts.letterSpacing : 0;

  const provider = function fontShaperAdvanceProvider(arg1, arg2, arg3) {
    if (typeof arg1 === 'number' && typeof arg2 === 'number' && Number.isInteger(arg2) && arg2 >= 0 && arg2 <= 0x10ffff) {
      return provider.perCharAdvanceResolver(arg1, arg2, arg3);
    }
    const text = arg1 == null ? '' : String(arg1);
    const context = arg2 && typeof arg2 === 'object' ? arg2 : {};
    const slot = context.slot && typeof context.slot === 'object' ? context.slot : {};
    const fontSpec = buildContextFontSpec(context, slot, { ...opts, letterSpacing: defaultLetterSpacing }, undefined);
    const run = core.measureRun(text, fontSpec);
    if (!run.ok || !Number.isFinite(run.width) || run.width < 0) return NaN;
    if (context.intrinsicWidthIsolation === false || slot.intrinsicWidthIsolation === false || opts.intrinsicWidthIsolation === false) {
      return NaN;
    }
    return run.width;
  };

  provider.advanceResolverArg = 'fontKeyId_cp';
  provider.advanceResolver = (fontKeyId, cp) => provider.resolveBaseAdvance(fontKeyId, cp);
  provider.providerKind = 'advance-provider';
  provider.usesStaticPrebaked = false;
  provider.isRuntimeCharCache = true;
  provider.advancesIncludeLetterSpacing = false;

  attachCommonMethods(provider, core, opts);

  provider.getGlyph = (fontKeyId, codePoint, sizeBucketPx) => {
    const glyphSource = opts.glyphProvider || opts.glyphTable || opts.atlas || opts.atlasTable || null;
    if (!glyphSource) return undefined;
    if (typeof glyphSource.getGlyph === 'function') return glyphSource.getGlyph(fontKeyId, codePoint, sizeBucketPx);
    if (typeof glyphSource.lookup === 'function') return glyphSource.lookup(fontKeyId, codePoint, sizeBucketPx);
    return undefined;
  };

  return provider;
}

function isEphemeralProviderCandidate(value) {
  return isBridgeProvider(value);
}

function hasCoreSourceFields(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Boolean(
    isBridgeProvider(obj.provider)
    || obj.shaper
    || obj.fontBytes
    || obj.wasmBytes
    || obj.wasmModule
    || obj.shaperFactory
    || obj.fonts,
  );
}

function buildEphemeralCoreAndSpec(fontSpecInput, optionsOrShaper, thirdOptions, mergeIntoFontSpec) {
  const fontSpec = fontSpecInput && typeof fontSpecInput === 'object'
    ? { ...fontSpecInput }
    : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {});

  if (isEphemeralProviderCandidate(optionsOrShaper) || isEphemeralProviderCandidate(fontSpec.provider)) {
    const plainOpts = optionsOrShaper && typeof optionsOrShaper === 'object' && !isEphemeralProviderCandidate(optionsOrShaper) && !hasCoreSourceFields(optionsOrShaper)
      ? optionsOrShaper
      : {};
    const mergedBundleOpts = { ...plainOpts, ...(thirdOptions && typeof thirdOptions === 'object' ? thirdOptions : {}) };
    if (mergeIntoFontSpec) {
      for (const k of ['lineHeight', 'letterSpacing', 'includeKerning', 'fontKerning', 'metricsRev', 'missingGlyphPolicy']) {
        if (mergedBundleOpts[k] !== undefined && fontSpec[k] === undefined) fontSpec[k] = mergedBundleOpts[k];
      }
    }
    return {
      provider: isEphemeralProviderCandidate(optionsOrShaper) ? optionsOrShaper : fontSpec.provider,
      core: null,
      fontSpec,
      bundleOptions: mergedBundleOpts,
    };
  }

  let bundleOpts = thirdOptions && typeof thirdOptions === 'object' ? { ...thirdOptions } : {};
  let sourceOpts = {};

  if (optionsOrShaper && typeof optionsOrShaper === 'object') {
    if (isShaperLike(optionsOrShaper)) {
      sourceOpts.shaper = optionsOrShaper;
      bundleOpts = { ...(extraAsBundleOptions(optionsOrShaper)), ...bundleOpts };
    } else if (hasCoreSourceFields(optionsOrShaper)) {
      sourceOpts = { ...optionsOrShaper };
      bundleOpts = { ...optionsOrShaper, ...bundleOpts };
    } else {
      // Plain bundle options like { lineHeight: 30 }: treat as measurement/bundle defaults, never as core source.
      bundleOpts = { ...optionsOrShaper, ...bundleOpts };
    }
  }

  if (mergeIntoFontSpec) {
    for (const k of ['lineHeight', 'letterSpacing', 'includeKerning', 'fontKerning', 'metricsRev', 'missingGlyphPolicy', 'includeInline']) {
      if (bundleOpts[k] !== undefined && fontSpec[k] === undefined) fontSpec[k] = bundleOpts[k];
    }
  }

  if (sourceOpts.provider && isBridgeProvider(sourceOpts.provider)) {
    return { provider: sourceOpts.provider, core: null, fontSpec, bundleOptions: bundleOpts };
  }

  const shaper = sourceOpts.shaper || fontSpec.shaper || null;
  const fontBytes = pickFirstDefined(sourceOpts.fontBytes, fontSpec.fontBytes);
  const coreOptions = { ...sourceOpts };
  if (shaper) coreOptions.shaper = shaper;
  if (coreOptions.wasmBytes === undefined && fontSpec.wasmBytes !== undefined) coreOptions.wasmBytes = fontSpec.wasmBytes;
  if (coreOptions.wasmModule === undefined && fontSpec.wasmModule !== undefined) coreOptions.wasmModule = fontSpec.wasmModule;
  if (coreOptions.shaperFactory === undefined && fontSpec.shaperFactory !== undefined) coreOptions.shaperFactory = fontSpec.shaperFactory;
  if (fontBytes) {
    coreOptions.fontBytes = fontBytes;
    if (fontSpec.fontKey !== undefined && coreOptions.fontKey === undefined) coreOptions.fontKey = fontSpec.fontKey;
    if (fontSpec.fontFamily !== undefined && coreOptions.fontFamily === undefined) coreOptions.fontFamily = fontSpec.fontFamily;
    if (fontSpec.fontKeyId !== undefined && coreOptions.fontKeyId === undefined) coreOptions.fontKeyId = fontSpec.fontKeyId;
    if (fontSpec.faceIndex !== undefined && coreOptions.faceIndex === undefined) coreOptions.faceIndex = fontSpec.faceIndex;
  } else if (shaper && shaper.face && coreOptions.fontKey === undefined && fontSpec.fontKey !== undefined) {
    coreOptions.fontKey = fontSpec.fontKey;
  }
  const core = createBridgeCore(coreOptions);
  return { provider: null, core, fontSpec, bundleOptions: bundleOpts };
}

function extraAsBundleOptions(obj) {
  return obj || {};
}

export function measureRun(text, fontSpec, optionsOrShaper, extraOptions) {
  const { provider, core, fontSpec: fs } = buildEphemeralCoreAndSpec(fontSpec, optionsOrShaper, extraOptions, true);
  if (provider) return provider.measureRun(text, fs);
  try {
    return core.measureRun(text, fs);
  } finally {
    core.dispose();
  }
}

export function buildTextBundleFromShaper(text, fontSpec, optionsOrShaper, extraOptions) {
  const { provider, core, fontSpec: fs, bundleOptions } = buildEphemeralCoreAndSpec(fontSpec, optionsOrShaper, extraOptions, true);
  if (provider) return provider.buildTextBundle(text, fs, bundleOptions);
  try {
    return core.buildTextBundle(text, fs, bundleOptions);
  } finally {
    core.dispose();
  }
}

export function createFontMetricsResolver(shaperOrOptions, maybeOptions) {
  const sharesProviderCore = Boolean(shaperOrOptions && isBridgeProvider(shaperOrOptions) && shaperOrOptions._bridgeCore);
  const core = createBridgeCore(shaperOrOptions, maybeOptions);
  const extraOpts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
  const mergeSpec = (fontSpec) => {
    const fs = fontSpec && typeof fontSpec === 'object' ? { ...fontSpec } : (fontSpec != null ? { fontFamily: fontSpec } : {});
    for (const k of ['lineHeight', 'fontSizePx', 'fontSize', 'faceIndex', 'letterSpacing']) {
      if (fs[k] === undefined && extraOpts[k] !== undefined) fs[k] = extraOpts[k];
    }
    return fs;
  };
  const resolver = (fontSpec) => core.getKernelFontMetrics(mergeSpec(fontSpec));
  resolver.resolve = resolver;
  resolver.toKernelFontMetrics = resolver;
  resolver.registerFont = (a, b, c) => core.registerFont(a, b, c);
  resolver.unregisterFont = (k) => core.unregisterFont(k);
  resolver.summary = (fontSpec) => {
    const run = core.measureRun('', mergeSpec(fontSpec));
    return run.ok ? run.fontMetrics : null;
  };
  resolver.dispose = () => { if (!sharesProviderCore) core.dispose(); };
  return resolver;
}

export function createFontShaperGlyphProvider(shaperOrProvider, options = {}) {
  const provider = isBridgeProvider(shaperOrProvider) || (shaperOrProvider && typeof shaperOrProvider.measureRun === 'function')
    ? shaperOrProvider
    : createFontShaperAdvanceProvider(shaperOrProvider, options);
  const opts = { fontSizePx: provider.fontSizePx || 16, ...options };
  const glyphTable = opts.glyphTable || opts.atlas || opts.atlasTable || opts.glyphProvider || null;
  const syntheticGlyphUv = opts.syntheticGlyphUv !== false;
  const fkDefault = opts.fontKeyId !== undefined ? opts.fontKeyId : provider.defaultFontKeyId;
  const kernResolver = typeof provider.kerningResolver === 'function'
    ? provider.kerningResolver
    : (fk, l, r) => provider.getKerning(l, r);

  // P1 (M124 R1) production pack path: packTextRun resolves advances through
  // this glyph provider per code point (pack-text-slots
  // createAdvanceResolverForPen -> resolveCharAdvance -> resolveBaseAdvance)
  // and only checks pen.reason afterwards, so a bare penRunSpec fix alone
  // leaves packTextRun metering ligatures at tier 1. Reuse the bridge's own
  // poisoned advancesRef when the provider carries one (createFontShaper-
  // AdvanceProvider): its resolveBaseAdvance is burst-poisoned by penRun's
  // call order, and this provider's getCharAdvance now delegates to it.
  // resolveCharAdvance also falls back to getGlyph synthesis when the advance
  // lookup refuses, so getGlyph consults the same burst tracker (isPoisoned)
  // and records the cp (noteCp); kern calls reset the burst via the shared
  // kerningResolver. Providers without an advancesRef keep plain resolution.
  const burst = provider._burstPoison || null;
  const refBase = provider.advancesRef && typeof provider.advancesRef.resolveBaseAdvance === 'function'
    ? (fk, cp) => provider.advancesRef.resolveBaseAdvance(fk, cp)
    : (fk, cp) => provider.resolveBaseAdvance(fk, cp);

  return {
    fontKeyId: fkDefault,
    defaultFontKeyId: fkDefault,
    fontSizePx: opts.fontSizePx,
    advancesIncludeLetterSpacing: false,
    usesStaticPrebaked: false,
    isRuntimeCharCache: true,
    hasKerning: provider.hasKerning !== undefined ? Boolean(provider.hasKerning) : true,
    getCharAdvance: (fk, cp) => refBase(fk, cp),
    resolveBaseAdvance: (fk, cp) => refBase(fk, cp),
    getAdvance: (fkOrCp, maybeCp) => (maybeCp !== undefined ? refBase(fkOrCp, maybeCp) : provider.getAdvance(fkOrCp)),
    // Length-2 (left, right) closures bound to opts.fontKeyId (or provider default): M53 resolveKernDelta
    // calls fn(left, right) when fn.length <= 2, and length >= 3 as fn(fontKeyId, left, right).
    // Kern calls end a poison burst: packTextRun's glyph pass starts from the
    // first glyph of the next run, so without this reset the previous run's
    // last cp would falsely pair with the next run's first cp.
    getKerning: function getKerning(left, right) {
      if (burst) burst.resetBurst();
      return kernResolver(fkDefault, left, right);
    },
    kern: function kern(left, right) {
      if (burst) burst.resetBurst();
      return kernResolver(fkDefault, left, right);
    },
    measureRun: (text, fontSpec) => provider.measureRun(text, fontSpec),
    buildTextBundle: (text, fontSpec) => provider.buildTextBundle(text, fontSpec),
    sizeBucketOf: (fontSizePx) => (glyphTable && typeof glyphTable.sizeBucketOf === 'function' ? glyphTable.sizeBucketOf(fontSizePx) : 0),
    getGlyph: (fk, cp, sizeBucketPx) => {
      // packTextRun replays each run's cps through getGlyph after penRun.
      // isPoisoned/noteCp use the glyph-phase window (separate from the pen
      // burst window, cleared on phase switch and on kern calls), so a run's
      // tail cps never pair with the next run's head cps.
      if (burst && burst.isPoisoned(fk, cp)) {
        burst.noteCp(fk, cp);
        return null;
      }
      if (glyphTable && typeof glyphTable.getGlyph === 'function') {
        const hit = glyphTable.getGlyph(fk, cp, sizeBucketPx);
        if (hit) {
          if (burst) burst.noteCp(fk, cp);
          return hit;
        }
      }
      if (!syntheticGlyphUv) return null;
      if (burst) burst.noteCp(fk, cp);
      const baseAdv = provider.resolveBaseAdvance(fk, cp);
      if (!Number.isFinite(baseAdv)) return null;
      const bucket = sizeBucketPx && sizeBucketPx > 0 ? sizeBucketPx : opts.fontSizePx;
      return {
        u0: 0,
        v0: 0,
        spanU: 0,
        spanV: 0,
        widthPx: baseAdv,
        heightPx: bucket,
        bearingX: 0,
        bearingY: Math.fround(-bucket * 0.8),
        advance: baseAdv,
        texMode: 0,
        texSubFlags: 0,
      };
    },
  };
}

export {
  FontShaper,
  FontShaperError,
  isUnsupportedShapingCode,
  loadFontShaper,
  SHAPING_OK,
  SHAPING_UNSUPPORTED_CONTEXTUAL,
  SHAPING_UNSUPPORTED_LIGATURE,
  shapingReasonForCode,
  UnsupportedShapingError,
};
export default createFontShaperAdvanceProvider;
