// Text measurement provider bridge for mountIR own-kernel mode (pure ESM, browser + Node).
// Wraps audit FontShaper (src/font-shaper-rs/index.mjs) into:
//   - per-character advance resolution + M26 measureSlotText L1 admission (no kernel / measureText calls)
//   - M71 / LK2 textBundle construction (text + advances + textMetrics + fontMetrics)
// Fonts and font-shaper wasm are always injected as bytes (ArrayBuffer / TypedArray), never read via node:fs here.

import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { measureSlotText } from '../../src/text-l1/pen-run.mjs';

export const DEFAULT_TEXT_PROVIDER_CONFIG = Object.freeze({
  fontKeyId: 1,
  faceIndex: 0,
  fontSizePx: 16,
  lineHeightPx: null,
  letterSpacing: 0,
  includeKerning: true,
  fallbackAdvanceEm: 0.5,
  fallbackLineHeightRatio: 1.2,
  metricsRev: 1,
});

function toUint8Array(value, label) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`${label}: expected Uint8Array, ArrayBuffer or ArrayBufferView`);
}

export function parsePx(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '' || s === 'auto' || s === 'normal') return fallback;
    if (s.endsWith('px')) {
      const n = Number.parseFloat(s.slice(0, -2));
      if (Number.isFinite(n)) return n;
    }
    const n = Number.parseFloat(s);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function resolveLineHeightPx(lineHeight, fontSizePx, fallbackLineHeightPx) {
  const fs = fontSizePx > 0 ? fontSizePx : 16;
  if (lineHeight === undefined || lineHeight === null || lineHeight === '' || lineHeight === 'normal') {
    return fallbackLineHeightPx !== undefined && Number.isFinite(fallbackLineHeightPx) && fallbackLineHeightPx > 0
      ? fallbackLineHeightPx
      : Math.round(fs * 1.2 * 100) / 100;
  }
  if (typeof lineHeight === 'number' && Number.isFinite(lineHeight)) {
    return lineHeight >= 4 ? lineHeight : fs * lineHeight;
  }
  const s = String(lineHeight).trim();
  if (s.endsWith('px')) return parsePx(s, fs * 1.2);
  const n = Number.parseFloat(s);
  if (!Number.isFinite(n)) return fs * 1.2;
  return n >= 4 ? n : fs * n;
}

/**
 * Create a pure-JS fixed advance table provider (no wasm needed).
 * Used for self-contained tests and synthetic fixed-pitch HUD scenarios.
 */
export function createSyntheticAdvanceTable(options = {}) {
  const fontSizePx = options.fontSizePx || 20;
  const digitAdvance = options.digitAdvance !== undefined ? options.digitAdvance : fontSizePx * 0.6;
  const colonAdvance = options.colonAdvance !== undefined ? options.colonAdvance : digitAdvance * 0.5;
  const defaultAdvance = options.defaultAdvance !== undefined ? options.defaultAdvance : digitAdvance;
  const spaceAdvance = options.spaceAdvance !== undefined ? options.spaceAdvance : digitAdvance * 0.6;
  const lineHeightPx = resolveLineHeightPx(options.lineHeight, fontSizePx, options.lineHeightPx || fontSizePx * 1.2);
  const fontMetrics = makeFontMetricsFromNumbers(lineHeightPx, fontSizePx, options);
  const table = new Map();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    const ch = String.fromCharCode(cp);
    let adv = defaultAdvance;
    if (ch >= '0' && ch <= '9') adv = digitAdvance;
    else if (ch === ':') adv = colonAdvance;
    else if (ch === ' ') adv = spaceAdvance;
    table.set(cp, adv);
  }
  if (options.table) {
    for (const [k, v] of options.table instanceof Map ? options.table.entries() : Object.entries(options.table)) {
      table.set(typeof k === 'number' ? k : k.codePointAt(0), Number(v));
    }
  }
  const tableOf = (fontSize) => {
    const ratio = fontSize / fontSizePx;
    const scaled = new Map();
    for (const [cp, adv] of table) scaled.set(cp, adv * ratio);
    return scaled;
  };

  const provider = {
    kind: 'synthetic-advance-table',
    source: options.source || 'synthetic-fixed-table',
    fontKeyId: options.fontKeyId || 1,
    baseFontSizePx: fontSizePx,
    metricsRev: options.metricsRev || 1,
    advanceFor(codePoint, fontSizePxOverride) {
      const cp = typeof codePoint === 'string' ? codePoint.codePointAt(0) : codePoint;
      const base = table.get(cp);
      const val = base !== undefined ? base : defaultAdvance;
      if (fontSizePxOverride && fontSizePxOverride !== fontSizePx) return (val / fontSizePx) * fontSizePxOverride;
      return val;
    },
    advance: undefined,
    fontMetricsFor(fontSizePxOverride) {
      if (!fontSizePxOverride || fontSizePxOverride === fontSizePx) return { ...fontMetrics };
      return scaleFontMetrics(fontMetrics, fontSizePxOverride / fontSizePx);
    },
    shapeText(text, shapeOpts = {}) {
      const str = text == null ? '' : String(text);
      const fs = parsePx(shapeOpts.fontSize, fontSizePx);
      const scale = fs / fontSizePx;
      const ls = parsePx(shapeOpts.letterSpacing, options.letterSpacing || 0);
      const t = tableOf(fs);
      const advances = [];
      for (const ch of str) {
        const cp = ch.codePointAt(0);
        const base = t.get(cp) !== undefined ? t.get(cp) : defaultAdvance * scale;
        advances.push(Math.fround(base + ls));
      }
      const lh = resolveLineHeightPx(shapeOpts.lineHeight, fs, fontMetrics.lineBoxHeight * scale);
      const fm = scaleFontMetrics(fontMetrics, scale);
      const tm = makeTextMetricsFromAdvances(advances, fm, lh, fs);
      return { text: str, advances, width: tm.width, fontMetrics: fm, textMetrics: tm, lineHeight: lh, fontSize: fs };
    },
    textBundle(text, shapeOpts = {}) {
      const shaped = this.shapeText(text, shapeOpts);
      return buildTextBundleFromShaped(shaped, shapeOpts.metricsRev !== undefined ? shapeOpts.metricsRev : provider.metricsRev);
    },
    measureForSlot(text, slotCtx = {}) {
      return measureTextSlotAdmission(text, {
        provider,
        fontSize: slotCtx.fontSize,
        lineHeight: slotCtx.lineHeight,
        letterSpacing: slotCtx.letterSpacing,
        fixedWidth: slotCtx.fixedWidth,
        intrinsicWidthIsolation: slotCtx.intrinsicWidthIsolation,
        whiteSpace: slotCtx.whiteSpace,
        textAlign: slotCtx.textAlign,
        metricsRev: slotCtx.metricsRev !== undefined ? slotCtx.metricsRev : provider.metricsRev,
      });
    },
  };
  return provider;
}

export function scaleFontMetrics(fm, scale) {
  const s = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.fround(v * scale) : v);
  return {
    ascent: s(fm.ascent),
    descent: s(fm.descent),
    strutAscent: s(fm.strutAscent !== undefined ? fm.strutAscent : fm.ascent),
    normalLineHeight: fm.normalLineHeight == null ? fm.normalLineHeight : s(fm.normalLineHeight),
    lineAscent: s(fm.lineAscent !== undefined ? fm.lineAscent : fm.ascent),
    lineBoxHeight: s(fm.lineBoxHeight),
    primaryNormalLineHeight: fm.primaryNormalLineHeight == null ? fm.primaryNormalLineHeight : s(fm.primaryNormalLineHeight),
    primaryLineAscent: s(fm.primaryLineAscent !== undefined ? fm.primaryLineAscent : fm.ascent),
  };
}

export function makeFontMetricsFromNumbers(lineHeightPx, fontSizePx, opts = {}) {
  const lh = lineHeightPx > 0 ? lineHeightPx : fontSizePx * 1.2;
  const ascent = opts.ascent !== undefined ? opts.ascent : lh * 0.8;
  const descent = opts.descent !== undefined ? opts.descent : Math.max(0, lh - ascent);
  return {
    ascent: Math.fround(ascent),
    descent: Math.fround(descent),
    strutAscent: Math.fround(ascent),
    normalLineHeight: Math.fround(lh),
    lineAscent: Math.fround(ascent),
    lineBoxHeight: Math.fround(lh),
    primaryNormalLineHeight: Math.fround(lh),
    primaryLineAscent: Math.fround(ascent),
  };
}

export function makeTextMetricsFromAdvances(advances, fm, lineHeightPx, fontSizePx, trimWidth) {
  let width = 0;
  for (let i = 0; i < advances.length; i += 1) width += advances[i];
  const w = Math.fround(width);
  const lh = lineHeightPx > 0 ? lineHeightPx : fm.lineBoxHeight;
  return {
    width: w,
    ascent: fm.ascent,
    descent: fm.descent,
    normalLineHeight: fm.normalLineHeight !== null && fm.normalLineHeight !== undefined ? fm.normalLineHeight : lh,
    xHeight: Math.fround(fontSizePx * 0.5),
    strutAscent: fm.strutAscent,
    lineAscent: fm.lineAscent,
    lineBoxHeight: Math.fround(lh),
    ...(trimWidth !== undefined ? { trimWidth: Math.fround(trimWidth) } : {}),
  };
}

export function buildTextBundleFromShaped(shaped, metricsRev = 1) {
  const fm = shaped.fontMetrics;
  const tm = shaped.textMetrics;
  const text = shaped.text;
  const width = tm.width;
  const inline = text.length > 0
    ? [{
        kind: 'text',
        width,
        ascent: tm.ascent,
        descent: tm.descent,
        normalLineHeight: tm.normalLineHeight,
        trimWidth: tm.trimWidth !== undefined ? tm.trimWidth : width,
        strutAscent: tm.strutAscent !== undefined ? tm.strutAscent : fm.strutAscent,
        text,
        textOffset: 0,
        advances: Array.from(shaped.advances, (v) => Math.fround(Number(v))),
        lineAscent: tm.lineAscent,
        lineBoxHeight: tm.lineBoxHeight,
        advanceOnly: false,
        naturalLineHeight: fm.normalLineHeight !== null && fm.normalLineHeight !== undefined ? fm.normalLineHeight : tm.lineBoxHeight,
      }]
    : null;
  return {
    text,
    inline,
    textMetrics: {
      width: tm.width,
      ascent: tm.ascent,
      descent: tm.descent,
      normalLineHeight: tm.normalLineHeight,
      xHeight: tm.xHeight,
      strutAscent: tm.strutAscent !== undefined ? tm.strutAscent : fm.strutAscent,
      lineAscent: tm.lineAscent,
      lineBoxHeight: tm.lineBoxHeight,
    },
    fontMetrics: { ...fm },
    metricsRev: metricsRev >>> 0,
  };
}

export function measureTextSlotAdmission(text, options = {}) {
  const provider = options.provider;
  const fontSize = options.fontSize;
  const fixedWidthNum = typeof options.fixedWidth === 'number' && Number.isFinite(options.fixedWidth)
    ? options.fixedWidth
    : (options.fixedWidth === true ? 0 : undefined);
  const whiteSpace = options.whiteSpace || 'nowrap';
  const ls = options.letterSpacing !== undefined && options.letterSpacing !== null ? Number(options.letterSpacing) : 0;
  const lineHeight = options.lineHeight !== undefined && options.lineHeight !== null
    ? options.lineHeight
    : (fontSize || 16) * 1.2;

  const advancesRef = {
    resolveBaseAdvance: (_fk, cp) => provider.advanceFor(cp, fontSize),
  };

  const penSlot = {
    fontKeyId: provider.fontKeyId || 1,
    advancesRef,
    advanceResolverArg: 'fontKeyId_cp',
    kerningResolver: options.includeKerning === false ? undefined : (left, right) => provider.kerningFor ? provider.kerningFor(left, right, fontSize) : 0,
    letterSpacing: ls,
    fixedWidth: options.fixedWidth === true || typeof fixedWidthNum === 'number' ? (typeof fixedWidthNum === 'number' ? fixedWidthNum : true) : undefined,
    availWidth: fixedWidthNum,
    intrinsicWidthIsolation: options.intrinsicWidthIsolation !== false,
    whiteSpace,
    textAlign: options.textAlign || 'left',
    lineHeight,
    ascent: provider.fontMetricsFor(fontSize || provider.baseFontSizePx).ascent,
    metricsRev: options.metricsRev !== undefined ? options.metricsRev : provider.metricsRev,
  };

  const penResult = measureSlotText(penSlot, text == null ? '' : String(text));
  const pen = penResult.pen;
  const shaped = provider.shapeText(text == null ? '' : String(text), { fontSize, lineHeight: options.lineHeight, letterSpacing: ls });
  const isolated = options.intrinsicWidthIsolation !== false;
  const tier = isolated && penResult.tier === 1 ? 1 : 2;
  const reason = !isolated ? 'intrinsic-width-not-isolated' : penResult.reason;

  return {
    tier,
    reason,
    accepted: tier === 1,
    isolated,
    width: tier === 1 ? Math.fround(pen.width) : Math.fround(shaped.width),
    naturalWidth: Math.fround(shaped.width),
    penWidth: pen.width,
    lineCount: penResult.lineCount,
    totalHeight: penResult.totalHeight,
    advances: shaped.advances,
    fontMetrics: shaped.fontMetrics,
    textMetrics: shaped.textMetrics,
    fixedWidth: fixedWidthNum,
  };
}

export function createFontShaperTextProvider(options = {}) {
  if (!options.fontBytes) throw new TypeError('createFontShaperTextProvider requires fontBytes (ArrayBuffer / Uint8Array)');
  if (!options.fontShaperWasmBytes) throw new TypeError('createFontShaperTextProvider requires fontShaperWasmBytes (ArrayBuffer / Uint8Array)');

  const fontSizePx = options.fontSizePx || DEFAULT_TEXT_PROVIDER_CONFIG.fontSizePx;
  const faceIndex = options.faceIndex || 0;
  const fallbackRatio = options.fallbackLineHeightRatio || DEFAULT_TEXT_PROVIDER_CONFIG.fallbackLineHeightRatio;

  async function build() {
    const shaper = await loadFontShaper(toUint8Array(options.fontShaperWasmBytes, 'fontShaperWasmBytes'));
    const meta = shaper.openFont(toUint8Array(options.fontBytes, 'fontBytes'), { faceIndex, fontSizePx });
    const naturalLh = options.lineHeightPx !== undefined && options.lineHeightPx !== null
      ? options.lineHeightPx
      : (meta.lineHeightPx > 0 ? meta.lineHeightPx : fontSizePx * fallbackRatio);
    const baseAscent = Math.abs(meta.ascenderPx) > 0 ? meta.ascenderPx : naturalLh * 0.8;
    const baseDescent = Math.abs(meta.descenderPx) > 0 ? Math.abs(meta.descenderPx) : Math.max(0, naturalLh - baseAscent);
    const baseFontMetrics = {
      ascent: Math.fround(baseAscent),
      descent: Math.fround(baseDescent),
      strutAscent: Math.fround(baseAscent),
      normalLineHeight: Math.fround(naturalLh),
      lineAscent: Math.fround(baseAscent),
      lineBoxHeight: Math.fround(naturalLh),
      primaryNormalLineHeight: Math.fround(naturalLh),
      primaryLineAscent: Math.fround(baseAscent),
    };
    const includeKerning = options.includeKerning !== false;
    const scaleCache = new Map();
    const shapeCache = new Map();

    const metricsAt = (fs) => {
      const key = Math.fround(fs);
      const hit = scaleCache.get(key);
      if (hit) return hit;
      let entry;
      if (Math.abs(key - fontSizePx) < 1e-6) {
        entry = { fontMetrics: { ...baseFontMetrics }, scale: 1 };
      } else {
        const scale = key / fontSizePx;
        const lh = naturalLh * scale;
        const asc = baseAscent * scale;
        entry = {
          scale,
          fontMetrics: {
            ascent: Math.fround(asc),
            descent: Math.fround(baseDescent * scale),
            strutAscent: Math.fround(asc),
            normalLineHeight: Math.fround(lh),
            lineAscent: Math.fround(asc),
            lineBoxHeight: Math.fround(lh),
            primaryNormalLineHeight: Math.fround(lh),
            primaryLineAscent: Math.fround(asc),
          },
        };
      }
      scaleCache.set(key, entry);
      return entry;
    };

    const provider = {
      kind: 'font-shaper-rs',
      source: options.source || 'FontShaper',
      shaper,
      meta,
      fontKeyId: options.fontKeyId || DEFAULT_TEXT_PROVIDER_CONFIG.fontKeyId,
      baseFontSizePx: fontSizePx,
      metricsRev: options.metricsRev || DEFAULT_TEXT_PROVIDER_CONFIG.metricsRev,
      advanceFor(codePoint, fontSizeOverride) {
        const cp = typeof codePoint === 'string' ? codePoint.codePointAt(0) : codePoint;
        if (cp === undefined || cp < 0) return 0;
        const base = shaper.getAdvance(cp);
        if (!fontSizeOverride || Math.abs(fontSizeOverride - fontSizePx) < 1e-6) return base;
        return (base * fontSizeOverride) / fontSizePx;
      },
      kerningFor(leftCp, rightCp, fontSizeOverride) {
        if (!includeKerning) return 0;
        const l = typeof leftCp === 'string' ? leftCp.codePointAt(0) : leftCp;
        const r = typeof rightCp === 'string' ? rightCp.codePointAt(0) : rightCp;
        const base = shaper.getKerning(l, r);
        if (!fontSizeOverride || Math.abs(fontSizeOverride - fontSizePx) < 1e-6) return base;
        return (base * fontSizeOverride) / fontSizePx;
      },
      fontMetricsFor(fontSizeOverride) {
        return metricsAt(fontSizeOverride || fontSizePx).fontMetrics;
      },
      shapeText(text, shapeOpts = {}) {
        const str = text == null ? '' : String(text);
        const fs = parsePx(shapeOpts.fontSize, fontSizePx);
        const ls = parsePx(shapeOpts.letterSpacing, options.letterSpacing || 0);
        const useKern = shapeOpts.includeKerning !== undefined ? shapeOpts.includeKerning : includeKerning;
        const cacheKey = `${fs}|${ls}|${useKern ? 1 : 0}|${str}`;
        if (shapeOpts.skipCache !== true && shapeCache.has(cacheKey)) return shapeCache.get(cacheKey);

        const { fontMetrics: fm, scale } = metricsAt(fs);
        const cps = [];
        for (const ch of str) cps.push(ch.codePointAt(0));
        let baseAdv;
        if (Math.abs(scale - 1) < 1e-6) {
          baseAdv = shaper.getAdvances(cps);
        } else {
          const baseArr = shaper.getAdvances(cps);
          baseAdv = new Float32Array(baseArr.length);
          for (let i = 0; i < baseArr.length; i += 1) baseAdv[i] = baseArr[i] * scale;
        }
        const advances = new Array(cps.length);
        for (let i = 0; i < cps.length; i += 1) {
          let step = baseAdv[i];
          if (useKern && i > 0) step += shaper.getKerning(cps[i - 1], cps[i]) * scale;
          advances[i] = Math.fround(step + ls);
        }
        const lh = shapeOpts.lineHeight !== undefined && shapeOpts.lineHeight !== null
          ? resolveLineHeightPx(shapeOpts.lineHeight, fs, fm.lineBoxHeight)
          : fm.lineBoxHeight;
        const effectiveFm = Math.abs(lh - fm.lineBoxHeight) > 1e-6
          ? {
              ...fm,
              normalLineHeight: Math.fround(lh),
              lineBoxHeight: Math.fround(lh),
              primaryNormalLineHeight: Math.fround(lh),
            }
          : fm;
        const tm = makeTextMetricsFromAdvances(advances, effectiveFm, lh, fs);
        const shaped = { text: str, advances, width: tm.width, fontMetrics: effectiveFm, textMetrics: tm, lineHeight: lh, fontSize: fs };
        if (shapeOpts.skipCache !== true) {
          if (shapeCache.size > 8192) shapeCache.clear();
          shapeCache.set(cacheKey, shaped);
        }
        return shaped;
      },
      textBundle(text, shapeOpts = {}) {
        const shaped = provider.shapeText(text, shapeOpts);
        return buildTextBundleFromShaped(shaped, shapeOpts.metricsRev !== undefined ? shapeOpts.metricsRev : provider.metricsRev);
      },
      measureForSlot(text, slotCtx = {}) {
        return measureTextSlotAdmission(text, {
          provider,
          fontSize: slotCtx.fontSize,
          lineHeight: slotCtx.lineHeight,
          letterSpacing: slotCtx.letterSpacing,
          fixedWidth: slotCtx.fixedWidth,
          intrinsicWidthIsolation: slotCtx.intrinsicWidthIsolation,
          whiteSpace: slotCtx.whiteSpace,
          textAlign: slotCtx.textAlign,
          includeKerning,
          metricsRev: slotCtx.metricsRev !== undefined ? slotCtx.metricsRev : provider.metricsRev,
        });
      },
    };
    return provider;
  }

  return build();
}

/**
 * Uniform factory:
 *   await createTextMeasurementProvider({ fontBytes, fontShaperWasmBytes, ... })
 *     -> FontShaper-backed provider
 *   createTextMeasurementProvider({ mode: 'synthetic', ... })
 *     -> synchronous synthetic fixed-advance-table provider (also awaitable)
 */
export function createTextMeasurementProvider(options = {}) {
  if (options && (options.mode === 'synthetic' || options.synthetic === true || (!options.fontBytes && !options.fontShaperWasmBytes))) {
    if (!options.fontBytes && !options.fontShaperWasmBytes && options.mode !== 'synthetic' && options.synthetic !== true) {
      if (options.allowSyntheticFallback === false) {
        throw new TypeError('createTextMeasurementProvider: fontBytes and fontShaperWasmBytes required unless mode:"synthetic" is set');
      }
      return createSyntheticAdvanceTable(options);
    }
    return createSyntheticAdvanceTable(options);
  }
  return createFontShaperTextProvider(options);
}
