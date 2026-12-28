// Text run -> TexInstance (128B / 8 vec4 / 32 f32) packer.
// Coordinate convention (y-down CSS screen px, baseline origin):
//   - spec.x is the text box left edge in CSS px (y-down origin at viewport/box top-left).
//   - spec.y defaults to the FIRST LINE BASELINE in px (spec.yIsBaseline = true).
//     Pass yIsBaseline:false (plus optional spec.ascent) to give a top edge instead;
//     firstBaseline = y + (ascent || lineHeightPx * 0.8).
//   - Glyph instance top-left is (xBox + alignOffset + pen[i].x + glyph.bearingX,
//     baselineY(line) + glyph.bearingY) and T_RECT stores [x0, y0, x0+w, y0+h]
//     (02 §5.1 T_RECT frame(rect) = [x0,y0,x1,y1]); w/h come from UV record widthPx/heightPx
//     in logical display px (not supersampled footPx), scale = 1 (no 0.7-1.4 stretch, docs/04 §6.2.3).
//   - bearingX/bearingY are offsets from the glyph pen origin (baseline intersection) to the
//     cell's top-left corner in y-down px, so above-baseline ink uses negative bearingY.
//   - UV record uses normalized { u0, v0, spanU, spanV } (or u1/v1 endpoints, or u0,v0+widthPx
//     with texWidth/texHeight); T_UV_RECT = [u, v, spanU, spanV]; T_CLAMP uses baseline formula
//     cx0 = min(u0*tw+0.5, (u0+spanU)*tw-0.5) etc. (renderer.js:2884-2891).
//   - atlasPage is written to T_PARAM.texLayer (@+96, float[24]) and reflected in
//     batchKey.texBinding (packBatchKey) plus per-instance batchKeys/atlasPages arrays.
//   - letterSpacing rule (LETTER_SPACING_RULE = 'per-character-including-last'):
//     inherited verbatim from penRun (src/text-l1/pen-run.mjs:247-255,360-377): each codePoint's
//     step advance is advance + letterSpacingPx (including the last glyph on a line), and kern
//     (leftCp, rightCp) from glyphProvider.getKerning/kern/kerningTable is added to each glyph's
//     step to the next glyph (stepOrigins[i] = glyphAdv[i] + kern(i, i+1)). Set
//     advancesIncludeLetterSpacing:true when the advance table already contains letterSpacing.
// Pure JS ESM: no node:* imports, never calls canvas measureText or kernel_step.

import { penRun, codePointsOf } from '../text-l1/pen-run.mjs';
import { normalizeCodePoint } from '../text-l1/advance-cache.mjs';
import {
  TEX_STRIDE,
  T_STRIDE,
  TEX_FLOATS,
  T_OFFSETS,
  T_INDEX,
  TEX_MODE,
  quantizeSizeBucketPx,
  glyphAtlasBatchKey,
} from './glyph-atlas-index.mjs';

export {
  TEX_STRIDE,
  T_STRIDE,
  TEX_FLOATS,
  T_OFFSETS,
  T_INDEX,
  TEX_MODE,
};

export const FLOATS_PER_INSTANCE = TEX_FLOATS;
export const BYTES_PER_INSTANCE = TEX_STRIDE;

export const IDX_TINT_R = T_INDEX.R;
export const IDX_ALPHA = T_INDEX.A;
export const IDX_OPACITY = T_INDEX.OPACITY;
export const IDX_TEX_LAYER = T_INDEX.TEX_LAYER;

export const LETTER_SPACING_RULE = 'per-character-including-last';

const WIDTH_EPSILON = 1e-4;
const NEWLINE_CP = 0x0a;
const CR_CP = 0x0d;

const WHITE_RGBA = Object.freeze([1, 1, 1, 1]);
const defaultPoolWeakState = new WeakMap();
const defaultSharedScratch = { scratch: new Float32Array(8192), buffers: null };

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1;
  return n < 0 ? 0 : (n > 1 ? 1 : n);
}

function sanitizeByteOffset(value, align = 4) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const a = align && Number.isFinite(align) && align > 0 ? align : 4;
  return Math.floor(n / a) * a;
}

function sanitizePoolByteOffset(value) {
  return sanitizeByteOffset(value, 4);
}

function sanitizeVisibleByteOffset(value, bpe) {
  return sanitizeByteOffset(value, bpe || 2);
}

function sanitizeNonNegativeInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

const REPLACEMENT_CODE_POINT = 0xfffd;

function normalizeSurrogateCodePoint(cp) {
  return cp >= 0xd800 && cp <= 0xdfff ? REPLACEMENT_CODE_POINT : cp;
}

function sanitizeLoneSurrogates(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += text[i];
    }
  }
  return out;
}

function parseCssColorString(str, out, outOffset) {
  const s = str.trim().toLowerCase();
  if (s === 'white') { out[outOffset] = 1; out[outOffset + 1] = 1; out[outOffset + 2] = 1; out[outOffset + 3] = 1; return out; }
  if (s === 'black') { out[outOffset] = 0; out[outOffset + 1] = 0; out[outOffset + 2] = 0; out[outOffset + 3] = 1; return out; }
  if (s === 'transparent') { out[outOffset] = 0; out[outOffset + 1] = 0; out[outOffset + 2] = 0; out[outOffset + 3] = 0; return out; }
  if (s[0] === '#') {
    const hex = s.slice(1);
    if (/^[0-9a-f]+$/.test(hex) && (hex.length === 3 || hex.length === 4)) {
      out[outOffset] = parseInt(hex[0] + hex[0], 16) / 255;
      out[outOffset + 1] = parseInt(hex[1] + hex[1], 16) / 255;
      out[outOffset + 2] = parseInt(hex[2] + hex[2], 16) / 255;
      out[outOffset + 3] = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      return out;
    }
    if (/^[0-9a-f]+$/.test(hex) && (hex.length === 6 || hex.length === 8)) {
      out[outOffset] = parseInt(hex.slice(0, 2), 16) / 255;
      out[outOffset + 1] = parseInt(hex.slice(2, 4), 16) / 255;
      out[outOffset + 2] = parseInt(hex.slice(4, 6), 16) / 255;
      out[outOffset + 3] = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return out;
    }
  }
  if (s.startsWith('rgb(') || s.startsWith('rgba(')) {
    const inner = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')'));
    const parts = inner.split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const chan = (token) => token.endsWith('%') ? Number.parseFloat(token) / 100 : Number.parseFloat(token) / 255;
      out[outOffset] = clamp01(chan(parts[0]));
      out[outOffset + 1] = clamp01(chan(parts[1]));
      out[outOffset + 2] = clamp01(chan(parts[2]));
      const aToken = parts[3];
      out[outOffset + 3] = parts.length >= 4 ? (aToken.endsWith('%') ? clamp01(Number.parseFloat(aToken) / 100) : clamp01(Number.parseFloat(aToken))) : 1;
      return out;
    }
  }
  out[outOffset] = 1; out[outOffset + 1] = 1; out[outOffset + 2] = 1; out[outOffset + 3] = 1;
  return out;
}

export function writeColorRgba(color, out, outOffset = 0) {
  if (color == null) {
    out[outOffset] = 1; out[outOffset + 1] = 1; out[outOffset + 2] = 1; out[outOffset + 3] = 1;
    return out;
  }
  if (typeof color === 'string') {
    return parseCssColorString(color, out, outOffset);
  }
  if (typeof color === 'object') {
    let r;
    let g;
    let b;
    let a;
    if (typeof color.length === 'number') {
      r = color[0]; g = color[1]; b = color[2]; a = color.length > 3 ? color[3] : 1;
    } else {
      r = color.r; g = color.g; b = color.b; a = color.a !== undefined ? color.a : 1;
    }
    const finiteRgb = [r, g, b].map((v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    });
    const maxRgb = Math.max(...finiteRgb);
    const minRgb = Math.min(...finiteRgb);
    // Byte-range contract (pinned by M134-C4/C5/C6): integer typed views are
    // always byte range; any input whose RGB looks byte-range (max > 1.0001,
    // min >= 0, the legacy heuristic) scales all four channels by 1/255.
    // Otherwise channels are already 0..1 floats and only clamp.
    const isIntView = ArrayBuffer.isView(color)
      && !(color instanceof Float32Array)
      && !(color instanceof Float64Array)
      && !(typeof Float16Array !== 'undefined' && color instanceof Float16Array);
    const byteRange = isIntView || (maxRgb > 1.0001 && minRgb >= 0);
    const scale = byteRange ? 1 / 255 : 1;
    out[outOffset] = clamp01(finiteOr(Number(r) * scale, 1));
    out[outOffset + 1] = clamp01(finiteOr(Number(g) * scale, 1));
    out[outOffset + 2] = clamp01(finiteOr(Number(b) * scale, 1));
    out[outOffset + 3] = a !== undefined && Number.isFinite(Number(a)) ? clamp01(Number(a) * scale) : 1;
    return out;
  }
  out[outOffset] = 1; out[outOffset + 1] = 1; out[outOffset + 2] = 1; out[outOffset + 3] = 1;
  return out;
}

export function normalizeColorRgba(color) {
  const out = new Float32Array(4);
  writeColorRgba(color, out, 0);
  return out;
}

function readAdvanceFromRecord(rec) {
  if (!rec || typeof rec !== 'object') return undefined;
  const v = rec.advance !== undefined ? rec.advance : (rec.advancePx !== undefined ? rec.advancePx : undefined);
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function readFromKeyedSource(source, fontKeyId, codePoint) {
  if (source == null) return undefined;
  const cp = codePoint;
  if (ArrayBuffer.isView(source) || Array.isArray(source)) {
    const v = source[cp];
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  }
  if (source instanceof Map || (typeof source.get === 'function' && typeof source.has === 'function')) {
    const direct = source.get(cp);
    if (direct !== undefined) {
      if (typeof direct === 'number') return direct;
      const r = readAdvanceFromRecord(direct);
      if (r !== undefined) return r;
    }
    const ch = String.fromCodePoint(cp);
    if (source.has(ch)) {
      const v = source.get(ch);
      if (typeof v === 'number') return v;
    }
    if (source.has(fontKeyId)) {
      const inner = source.get(fontKeyId);
      if (inner && inner !== source && (typeof inner === 'object' || typeof inner === 'function')) {
        const nested = readFromKeyedSource(inner, fontKeyId, cp);
        if (nested !== undefined) return nested;
      }
    }
    const compound = source.get(`${String(fontKeyId)}:${cp}`);
    if (typeof compound === 'number') return compound;
    return undefined;
  }
  if (typeof source === 'object') {
    const tables = source.tables || source.byFont || source.advancesByFont;
    if (tables) {
      const sub = tables[fontKeyId] !== undefined ? tables[fontKeyId] : tables[String(fontKeyId)];
      const v = readFromKeyedSource(sub, fontKeyId, cp);
      if (v !== undefined) return v;
    }
    const nested = source[fontKeyId];
    if (nested && (typeof nested === 'object' || ArrayBuffer.isView(nested))) {
      const v = readFromKeyedSource(nested, fontKeyId, cp);
      if (v !== undefined) return v;
    }
    const direct = source[cp] !== undefined ? source[cp] : source[String.fromCodePoint(cp)];
    if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
    if (direct && typeof direct === 'object') return readAdvanceFromRecord(direct);
  }
  return undefined;
}

export function resolveSizeBucketPx(glyphProvider, fontSizePx, explicitSizeBucketPx, options = {}) {
  if (explicitSizeBucketPx !== undefined && explicitSizeBucketPx !== null) {
    return Number(explicitSizeBucketPx);
  }
  if (options.sizeBucketed === true && !(glyphProvider && typeof glyphProvider.sizeBucketOf === 'function')) {
    return quantizeSizeBucketPx(fontSizePx, options.sizeQuantumPx);
  }
  if (glyphProvider && typeof glyphProvider.sizeBucketOf === 'function') {
    const b = glyphProvider.sizeBucketOf(fontSizePx);
    if (b !== undefined && b !== null && Number.isFinite(Number(b))) return Number(b);
  }
  return 0;
}

export function lookupGlyphEntry(provider, fontKeyId, codePoint, sizeBucketPx = 0, allowFallbackBucket = true) {
  if (!provider) return null;
  const cp = normalizeCodePoint(codePoint);
  const cpArg = cp >= 0 ? normalizeSurrogateCodePoint(cp) : codePoint;

  const getters = ['getGlyph', 'getGlyphUv', 'glyphUv', 'getEntry', 'lookup', 'find', 'getGlyphInfo', 'glyph'];
  for (let i = 0; i < getters.length; i += 1) {
    const fn = provider[getters[i]];
    if (typeof fn !== 'function') continue;
    try {
      let v;
      if (fn.length <= 1) {
        v = fn.call(provider, cpArg);
      } else {
        v = fn.call(provider, fontKeyId, cpArg, sizeBucketPx);
        if (v == null && fn.length === 2) v = fn.call(provider, fontKeyId, cpArg);
      }
      if (v !== undefined && v !== null) return v;
    } catch {
      // try next getter
    }
  }

  if (provider instanceof Map || (typeof provider.get === 'function' && typeof provider.has === 'function' && typeof provider.sizeBucketOf !== 'function' && typeof provider.getAdvance !== 'function' && typeof provider.getCharAdvance !== 'function')) {
    try {
      const m = provider;
      if (m.has(cpArg)) return m.get(cpArg);
      const ch = String.fromCodePoint(cpArg);
      if (m.has(ch)) return m.get(ch);
      if (m.has(fontKeyId)) {
        const inner = m.get(fontKeyId);
        if (inner && typeof inner.get === 'function') {
          if (inner.has(cpArg)) return inner.get(cpArg);
          if (inner.has(ch)) return inner.get(ch);
        }
      }
    } catch {
      // ignore
    }
  }

  if (provider.glyphs != null) {
    const hit = readFromKeyedSource(provider.glyphs, fontKeyId, cpArg);
    if (hit !== undefined) return hit;
    if (provider.glyphs && typeof provider.glyphs.get === 'function') {
      const v = provider.glyphs.get(cpArg) || provider.glyphs.get(String.fromCodePoint(cpArg));
      if (v) return v;
    }
  }

  if (typeof provider === 'function' && !provider.getCharAdvance && !provider.resolveBaseAdvance) {
    try {
      const v = provider(fontKeyId, cpArg, sizeBucketPx);
      if (v && typeof v === 'object') return v;
    } catch {
      // ignore
    }
  }

  if (allowFallbackBucket && sizeBucketPx !== 0) {
    return lookupGlyphEntry(provider, fontKeyId, codePoint, 0, false);
  }
  return null;
}

export function resolveCharAdvance(provider, fontKeyId, codePoint, sizeBucketPx = 0) {
  if (!provider) return undefined;
  const rawCp = normalizeCodePoint(codePoint);
  if (rawCp < 0) return undefined;
  const cp = normalizeSurrogateCodePoint(rawCp);

  const methodNames = ['resolveBaseAdvance', 'getCharAdvance', 'getAdvance'];
  for (let i = 0; i < methodNames.length; i += 1) {
    const fn = provider[methodNames[i]];
    if (typeof fn !== 'function') continue;
    try {
      let v;
      if (fn.length <= 1) v = fn.call(provider, cp);
      else v = fn.call(provider, fontKeyId, cp);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const rec = readAdvanceFromRecord(v);
      if (rec !== undefined) return rec;
    } catch {
      // try next method
    }
  }

  if (typeof provider.advanceOf === 'function') {
    try {
      const v = fnCallAdvanceOf(provider, fontKeyId, cp);
      if (v !== undefined) return v;
    } catch {
      // ignore
    }
  }

  const tables = [provider.advanceTable, provider.advances, provider.advancesRef, provider.glyphAdvances, provider.baseAdvances];
  for (let i = 0; i < tables.length; i += 1) {
    const t = tables[i];
    if (!t) continue;
    if (typeof t === 'function') {
      try {
        const v = safeCallAdvanceFn(t, fontKeyId, cp);
        if (v !== undefined) return v;
      } catch {
        // continue
      }
    } else {
      const v = readFromKeyedSource(t, fontKeyId, cp);
      if (v !== undefined) return v;
    }
  }

  const glyph = lookupGlyphEntry(provider, fontKeyId, cp, sizeBucketPx, true);
  if (glyph) {
    const gAdv = readAdvanceFromRecord(glyph);
    if (gAdv !== undefined) return gAdv;
  }

  const direct = readFromKeyedSource(provider, fontKeyId, cp);
  if (direct !== undefined) return direct;

  if (typeof provider === 'function') {
    try {
      const v = provider(fontKeyId, cp);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const r = readAdvanceFromRecord(v);
      if (r !== undefined) return r;
    } catch {
      // ignore
    }
  }
  return undefined;
}

function fnCallAdvanceOf(provider, fontKeyId, cp) {
  try {
    const fn = provider.advanceOf;
    if (provider.hasKerning) {
      const base = fn.call(provider, fontKeyId, cp, -1);
      return typeof base === 'number' && Number.isFinite(base) ? base : undefined;
    }
    if (fn.length >= 3) {
      const v = fn.call(provider, fontKeyId, cp, -1);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    const v2 = fn.call(provider, cp);
    return typeof v2 === 'number' && Number.isFinite(v2) ? v2 : undefined;
  } catch {
    return undefined;
  }
}

function safeCallAdvanceFn(fn, fontKeyId, cp) {
  if (fn.advanceResolverArg === 'fontKeyId_cp' || fn.advanceResolverArg === 'fontKeyId_cp_prev') {
    const v = fn(fontKeyId, cp);
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  }
  if (fn.length >= 2 && fn.advanceResolverArg !== 'cp') {
    const v = fn(fontKeyId, cp);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  const v2 = fn(cp);
  if (typeof v2 === 'number' && Number.isFinite(v2)) return v2;
  if (fn.length >= 2) {
    const v3 = fn(fontKeyId, cp);
    if (typeof v3 === 'number' && Number.isFinite(v3)) return v3;
  }
  return undefined;
}

export function resolveKernDelta(provider, fontKeyId, leftCp, rightCp) {
  if (!provider) return 0;
  const rawLeft = normalizeCodePoint(leftCp);
  const rawRight = normalizeCodePoint(rightCp);
  if (rawLeft < 0 || rawRight < 0) return 0;
  const left = normalizeSurrogateCodePoint(rawLeft);
  const right = normalizeSurrogateCodePoint(rawRight);

  if (typeof provider.getKerning === 'function') {
    try {
      const fn = provider.getKerning;
      const v = fn.length <= 2 ? fn.call(provider, left, right) : fn.call(provider, fontKeyId, left, right);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // continue
    }
  }
  if (typeof provider.getKern === 'function') {
    try {
      const fn = provider.getKern;
      const v = fn.length <= 2 ? fn.call(provider, left, right) : fn.call(provider, fontKeyId, left, right);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // continue
    }
  }
  if (typeof provider.kern === 'function') {
    try {
      const fn = provider.kern;
      const v = fn.length >= 3 ? fn.call(provider, fontKeyId, left, right) : fn.call(provider, left, right);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // continue
    }
  }
  if (typeof provider.kerning === 'function') {
    try {
      const v = provider.kerning(left, right, fontKeyId);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // continue
    }
  }

  const table = provider.kerningTable || (typeof provider.kerning !== 'function' ? provider.kerning : null) || provider.kernTable;
  if (table) {
    if (table instanceof Map || (typeof table.get === 'function' && typeof table.has === 'function')) {
      const pairKey = left * 0x110000 + right;
      let v = table.get(pairKey);
      if (typeof v === 'number') return v;
      const byFont = table.get(fontKeyId);
      if (byFont && typeof byFont.get === 'function') {
        v = byFont.get(pairKey);
        if (typeof v === 'number') return v;
        const row = byFont.get(left);
        if (row && typeof row.get === 'function') {
          const vv = row.get(right);
          if (typeof vv === 'number') return vv;
        }
      }
      const row = table.get(left);
      if (row && typeof row.get === 'function') {
        const vv = row.get(right);
        if (typeof vv === 'number') return vv;
      }
    } else if (typeof table === 'object') {
      const pairKey = left * 0x110000 + right;
      const sub = table[fontKeyId];
      if (sub && typeof sub === 'object') {
        const vv = sub[pairKey] !== undefined ? sub[pairKey] : (sub[left] ? sub[left][right] : undefined);
        if (typeof vv === 'number') return vv;
      }
      const direct = table[pairKey] !== undefined ? table[pairKey] : (table[left] ? table[left][right] : undefined);
      if (typeof direct === 'number') return direct;
    }
  }
  return 0;
}

export function computeTexelClamp(u0, v0, spanU, spanV, texWidth, texHeight, out, outOffset) {
  const cx0 = u0 * texWidth;
  const cy0 = v0 * texHeight;
  const cx1 = (u0 + spanU) * texWidth;
  const cy1 = (v0 + spanV) * texHeight;
  out[outOffset] = Math.min(cx0 + 0.5, cx1 - 0.5);
  out[outOffset + 1] = Math.min(cy0 + 0.5, cy1 - 0.5);
  out[outOffset + 2] = Math.max(cx1 - 0.5, cx0 + 0.5);
  out[outOffset + 3] = Math.max(cy1 - 0.5, cy0 + 0.5);
}

export function writeTexInstanceUvAndClamp(targetF32, baseFloat, glyph, texWidthDefault = 1024, texHeightDefault = 1024) {
  const u0 = glyph.u0;
  const v0 = glyph.v0;
  const spanU = glyph.spanU;
  const spanV = glyph.spanV;
  targetF32[baseFloat + 4] = u0;
  targetF32[baseFloat + 5] = v0;
  targetF32[baseFloat + 6] = spanU;
  targetF32[baseFloat + 7] = spanV;
  if (glyph.cx0 !== undefined && glyph.cy0 !== undefined && glyph.cx1 !== undefined && glyph.cy1 !== undefined) {
    targetF32[baseFloat + 8] = glyph.cx0;
    targetF32[baseFloat + 9] = glyph.cy0;
    targetF32[baseFloat + 10] = glyph.cx1;
    targetF32[baseFloat + 11] = glyph.cy1;
  } else {
    computeTexelClamp(u0, v0, spanU, spanV, glyph.texWidth || texWidthDefault, glyph.texHeight || texHeightDefault, targetF32, baseFloat + 8);
  }
}

export function normalizeGlyphUvRecord(raw, defaults = {}) {
  if (raw == null) return null;
  if (typeof raw === 'number') {
    const adv = raw;
    const w = raw;
    const h = defaults.fontSizePx || raw;
    const tw = defaults.texWidth || 1024;
    const th = defaults.texHeight || 1024;
    return {
      u0: 0, v0: 0, spanU: w / tw, spanV: h / th,
      widthPx: w, heightPx: h, bearingX: 0, bearingY: 0, advance: adv,
      atlasPage: defaults.atlasPage || 0, texLayer: defaults.atlasPage || 0,
      texMode: defaults.texMode !== undefined ? defaults.texMode : TEX_MODE.WHITE_ALPHA_MASK,
      texSubFlags: defaults.texSubFlags || 0, texWidth: tw, texHeight: th,
    };
  }

  const entry = raw;
  const texWidth = finiteOr(Number(entry.texWidth !== undefined ? entry.texWidth : (entry.atlasWidth !== undefined ? entry.atlasWidth : defaults.texWidth)), 1024);
  const texHeight = finiteOr(Number(entry.texHeight !== undefined ? entry.texHeight : (entry.atlasHeight !== undefined ? entry.atlasHeight : defaults.texHeight)), 1024);
  const safeTexW = texWidth > 0 ? texWidth : 1024;
  const safeTexH = texHeight > 0 ? texHeight : 1024;

  let u0 = Number(entry.u0);
  let v0 = Number(entry.v0);
  let spanU = Number(entry.spanU);
  let spanV = Number(entry.spanV);

  const uv = entry.uv;
  if (uv && typeof uv === 'object') {
    if (!Number.isFinite(u0)) u0 = Number(uv.u0 !== undefined ? uv.u0 : uv[0]);
    if (!Number.isFinite(v0)) v0 = Number(uv.v0 !== undefined ? uv.v0 : uv[1]);
    if (!Number.isFinite(spanU)) {
      if (uv.spanU !== undefined) spanU = Number(uv.spanU);
      else if (Array.isArray(uv) || ArrayBuffer.isView(uv)) spanU = Number(uv[2]);
    }
    if (!Number.isFinite(spanV)) {
      if (uv.spanV !== undefined) spanV = Number(uv.spanV);
      else if (Array.isArray(uv) || ArrayBuffer.isView(uv)) spanV = Number(uv[3]);
    }
    if (!Number.isFinite(spanU) && uv.u1 !== undefined) spanU = Number(uv.u1) - u0;
    if (!Number.isFinite(spanV) && uv.v1 !== undefined) spanV = Number(uv.v1) - v0;
  }

  if (!Number.isFinite(u0)) u0 = 0;
  if (!Number.isFinite(v0)) v0 = 0;

  const advance = readAdvanceFromRecord(entry);
  let widthPx = Number(entry.widthPx !== undefined ? entry.widthPx : entry.w);
  let heightPx = Number(entry.heightPx !== undefined ? entry.heightPx : entry.h);

  if (!Number.isFinite(spanU)) {
    if (Number.isFinite(Number(entry.u1))) spanU = Number(entry.u1) - u0;
    else if (Number.isFinite(widthPx)) spanU = widthPx / safeTexW;
    else spanU = 0;
  }
  if (!Number.isFinite(spanV)) {
    if (Number.isFinite(Number(entry.v1))) spanV = Number(entry.v1) - v0;
    else if (Number.isFinite(heightPx)) spanV = heightPx / safeTexH;
    else spanV = 0;
  }

  if (!Number.isFinite(widthPx)) widthPx = spanU !== 0 ? spanU * safeTexW : (advance !== undefined ? advance : 0);
  if (!Number.isFinite(heightPx)) heightPx = spanV !== 0 ? spanV * safeTexH : (defaults.fontSizePx || 0);

  let bearingX = Number(entry.bearingX);
  if (!Number.isFinite(bearingX)) {
    if (entry.anchorX !== undefined) bearingX = -Number(entry.anchorX);
    else if (entry.bearingLeft !== undefined) bearingX = Number(entry.bearingLeft);
    else if (entry.padX !== undefined) bearingX = Number(entry.padX);
    else bearingX = 0;
  }
  let bearingY = Number(entry.bearingY);
  if (!Number.isFinite(bearingY)) {
    if (entry.anchorY !== undefined) bearingY = -Number(entry.anchorY);
    else if (entry.bearingTop !== undefined) bearingY = Number(entry.bearingTop);
    else if (entry.padY !== undefined) bearingY = -Number(entry.padY);
    else if (entry.ascent !== undefined) bearingY = -Number(entry.ascent);
    else bearingY = 0;
  }

  const rawPage = entry.atlasPage !== undefined ? entry.atlasPage
    : (entry.page !== undefined && Number.isInteger(entry.page) ? entry.page
      : (entry.texLayer !== undefined ? entry.texLayer : defaults.atlasPage));
  const atlasPage = Math.min(0xffff, Math.max(0, Math.trunc(finiteOr(Number(rawPage), 0))));

  const texMode = entry.texMode !== undefined ? Math.trunc(Number(entry.texMode)) : (defaults.texMode !== undefined ? defaults.texMode : TEX_MODE.WHITE_ALPHA_MASK);
  const texSubFlags = entry.texSubFlags !== undefined ? Math.trunc(Number(entry.texSubFlags)) : (defaults.texSubFlags || 0);

  return {
    u0, v0, spanU, spanV,
    u1: u0 + spanU,
    v1: v0 + spanV,
    widthPx, heightPx,
    bearingX, bearingY,
    advance: advance !== undefined ? advance : widthPx,
    atlasPage,
    texLayer: entry.texLayer !== undefined ? Math.min(0xffff, Math.max(0, Math.trunc(finiteOr(Number(entry.texLayer), atlasPage)))) : atlasPage,
    texWidth: safeTexW,
    texHeight: safeTexH,
    texMode,
    texSubFlags,
    filterParamRow: entry.filterParamRow !== undefined ? Number(entry.filterParamRow) : -1,
    auxU: finiteOr(Number(entry.auxU), 0),
    auxV: finiteOr(Number(entry.auxV), 0),
    auxUv0: finiteOr(Number(entry.auxUv0), 0),
    auxUv1: finiteOr(Number(entry.auxUv1), 0),
    auxUv2: finiteOr(Number(entry.auxUv2), 0),
    auxUv3: finiteOr(Number(entry.auxUv3), 0),
    cx0: Number.isFinite(Number(entry.cx0)) ? Number(entry.cx0) : undefined,
    cy0: Number.isFinite(Number(entry.cy0)) ? Number(entry.cy0) : undefined,
    cx1: Number.isFinite(Number(entry.cx1)) ? Number(entry.cx1) : undefined,
    cy1: Number.isFinite(Number(entry.cy1)) ? Number(entry.cy1) : undefined,
  };
}

function writeInstanceToScratch(scratch, baseFloat, glyph, lineOriginX, penX, baselineY, colorRgba, opacityInput, texModeDefault, texSubFlagsDefault, respectColoredTintRule, texWidthDefault, texHeightDefault) {
  const x0 = Math.fround(Math.fround(lineOriginX + penX) + glyph.bearingX);
  const y0 = Math.fround(baselineY + glyph.bearingY);
  scratch[baseFloat] = x0;
  scratch[baseFloat + 1] = y0;
  scratch[baseFloat + 2] = Math.fround(x0 + glyph.widthPx);
  scratch[baseFloat + 3] = Math.fround(y0 + glyph.heightPx);

  writeTexInstanceUvAndClamp(scratch, baseFloat, glyph, texWidthDefault, texHeightDefault);

  if (respectColoredTintRule && glyph.texMode === TEX_MODE.COLORED_GLYPH_CELL) {
    scratch[baseFloat + 12] = 1;
    scratch[baseFloat + 13] = 1;
    scratch[baseFloat + 14] = 1;
    scratch[baseFloat + 15] = colorRgba[3];
  } else {
    scratch[baseFloat + 12] = colorRgba[0];
    scratch[baseFloat + 13] = colorRgba[1];
    scratch[baseFloat + 14] = colorRgba[2];
    scratch[baseFloat + 15] = colorRgba[3];
  }

  scratch[baseFloat + 16] = 1;
  scratch[baseFloat + 17] = 0;
  scratch[baseFloat + 18] = 0;
  scratch[baseFloat + 19] = 1;

  const texMode = glyph.texMode !== undefined ? glyph.texMode : texModeDefault;
  const texSubFlags = glyph.texSubFlags !== undefined ? glyph.texSubFlags : texSubFlagsDefault;
  scratch[baseFloat + 20] = 0;
  scratch[baseFloat + 21] = 0;
  scratch[baseFloat + 22] = opacityInput;
  scratch[baseFloat + 23] = texMode + texSubFlags * 256;

  scratch[baseFloat + 24] = glyph.texLayer !== undefined ? glyph.texLayer : glyph.atlasPage;
  scratch[baseFloat + 25] = glyph.filterParamRow !== undefined ? glyph.filterParamRow : -1;
  scratch[baseFloat + 26] = glyph.auxU || 0;
  scratch[baseFloat + 27] = glyph.auxV || 0;
  scratch[baseFloat + 28] = glyph.auxUv0 || 0;
  scratch[baseFloat + 29] = glyph.auxUv1 || 0;
  scratch[baseFloat + 30] = glyph.auxUv2 || 0;
  scratch[baseFloat + 31] = glyph.auxUv3 || 0;
}

function splitExplicitLines(text) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === NEWLINE_CP) {
      const lineEnd = i > start && text.charCodeAt(i - 1) === CR_CP ? i - 1 : i;
      lines.push(text.slice(start, lineEnd));
      start = i + 1;
    } else if (c === CR_CP) {
      lines.push(text.slice(start, i));
      start = i + 1;
      if (start < text.length && text.charCodeAt(start) === NEWLINE_CP) {
        i = start;
        start += 1;
      }
    }
  }
  lines.push(text.slice(start));
  return lines;
}

function countNonNewlineCodePoints(text) {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === NEWLINE_CP || c === CR_CP) continue;
    n += 1;
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
  }
  return n;
}

function createPenOut(capacity) {
  return {
    codePoints: new Uint32Array(capacity),
    x: new Float32Array(capacity),
    widths: new Float32Array(capacity),
  };
}

function ensurePenOut(cap) {
  if (!defaultSharedScratch.buffers || defaultSharedScratch.buffers.codePoints.length < cap) {
    defaultSharedScratch.buffers = createPenOut(Math.max(cap, defaultSharedScratch.buffers ? defaultSharedScratch.buffers.codePoints.length * 2 : 64, 64));
  }
  return defaultSharedScratch.buffers;
}

function ensureScratch(state, floats) {
  if (!state.scratch || state.scratch.length < floats) {
    let next = state.scratch ? state.scratch.length : 8192;
    while (next < floats) next *= 2;
    state.scratch = new Float32Array(next);
  }
  return state.scratch;
}

function ensureTargetPool(state, floats) {
  if (!state.defaultTarget || state.defaultTarget.length < floats) {
    let next = state.defaultTarget ? state.defaultTarget.length : 8192;
    while (next < floats) next *= 2;
    state.defaultTarget = new Float32Array(next);
  }
  return state.defaultTarget;
}

function getTargetState(targetF32) {
  let st = defaultPoolWeakState.get(targetF32);
  if (!st) {
    st = new Map();
    defaultPoolWeakState.set(targetF32, st);
  }
  return st;
}

// Resolves where slot instances live inside a visible flag typed array (Uint16Array by default).
// Two separate index spaces are kept distinct:
//   - Pool instance index: instance k occupies 128 f32-pool bytes at [k*128, (k+1)*128) and one visible slot
//     of `bpe` bytes (Uint16Array -> 2B). A slot starting at slotByteOffsetInPool has poolInstanceBase = byteBase / 128
//     (e.g. 512 / 128 = 4 -> pool instances 4, 5, 6, 7).
//   - Index inside the supplied `visible` typed array: for a full-pool visible view its element 0 is pool instance 0,
//     so pool instance (4 + i) is written at `visible[4 + i]`. If `visible` is a sub-view starting at pool instance
//     `visibleBaseInstance` (explicit `visibleStartInstanceIndex`, or `visiblePoolByteOffset / bpe` where
//     visiblePoolByteOffset is in visible-buffer bytes, default 0), then `visIndex = poolInstanceIndex - visibleBaseInstance`.
//   - Dirty bytes for visible are reported both relative to the visible view (`visibleDirtyRanges`: [viewByte, viewByte+bpe))
//     and in pool visible-buffer coordinates (`visiblePoolDirtyRanges`), mirroring applySlotOps SET_VISIBLE pushDirty
//     (slots.mjs:211 pushes `visibleBasePoolOffset + byteOffset`, length `bpe`).
export function resolveVisibleTarget(visibleInput, options, byteBase, writtenCount, prevCountInTarget) {
  if (!visibleInput || typeof visibleInput.length !== 'number') return null;
  const bpe = visibleInput.BYTES_PER_ELEMENT || 2;
  const targetObj = options.target || null;
  const visiblePoolByteOffset = sanitizeVisibleByteOffset(options.visiblePoolByteOffset !== undefined
    ? options.visiblePoolByteOffset
    : (targetObj && targetObj.visiblePoolByteOffset !== undefined ? targetObj.visiblePoolByteOffset : undefined), bpe) ?? 0;
  const visibleBaseInstance = options.visibleStartInstanceIndex !== undefined
    ? sanitizeNonNegativeInt(options.visibleStartInstanceIndex)
    : Math.round(visiblePoolByteOffset / bpe);
  const viewByteBase = sanitizeVisibleByteOffset(options.visibleViewByteBase !== undefined
    ? options.visibleViewByteBase
    : (targetObj && targetObj.visibleViewByteBase !== undefined ? targetObj.visibleViewByteBase : undefined), bpe) ?? 0;

  const poolInstanceBase = sanitizeNonNegativeInt(Math.floor(Number(byteBase) / TEX_STRIDE));
  const firstVisIndex = poolInstanceBase - visibleBaseInstance;

  return {
    array: visibleInput,
    bpe,
    firstVisIndex,
    poolInstanceBase,
    visibleBaseInstance,
    visiblePoolByteOffset,
    viewByteBase,
    maxIndex: visibleInput.length,
    writtenCount,
    prevCountInTarget,
  };
}

export function clearTargetState(targetF32, startInstanceIndex) {
  const st = defaultPoolWeakState.get(targetF32);
  if (st) st.delete(sanitizeNonNegativeInt(startInstanceIndex));
}

function normalizeAlign(value) {
  const a = String(value == null ? 'left' : value).toLowerCase();
  if (a === 'center' || a === 'right') return a;
  return 'left';
}

function resolveAlignOffset(align, alignWidthPx, lineWidth) {
  if (align === 'center') {
    if (Number.isFinite(alignWidthPx)) return Math.fround((alignWidthPx - lineWidth) * 0.5);
    return Math.fround(-lineWidth * 0.5);
  }
  if (align === 'right') {
    if (Number.isFinite(alignWidthPx)) return Math.fround(alignWidthPx - lineWidth);
    return Math.fround(-lineWidth);
  }
  return 0;
}

function createAdvanceResolverForPen(provider, sizeBucketPx) {
  const resolver = (fontKeyId, cp) => resolveCharAdvance(provider, fontKeyId, cp, sizeBucketPx);
  resolver.advanceResolverArg = 'fontKeyId_cp';
  return resolver;
}

function mergeByteIntervals(intervals) {
  if (intervals.length === 0) return intervals;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i += 1) {
    const cur = intervals[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1]) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

export function packTextRun(spec = {}, glyphProvider, options = {}) {
  if (spec == null || typeof spec !== 'object') spec = {};
  if (options == null || typeof options !== 'object') options = {};

  const text = sanitizeLoneSurrogates(spec.text == null ? '' : String(spec.text)).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const fontKeyId = spec.fontKeyId !== undefined
    ? spec.fontKeyId
    : (options.fontKeyId !== undefined
      ? options.fontKeyId
      : (glyphProvider && glyphProvider.defaultFontKeyId !== undefined
        ? glyphProvider.defaultFontKeyId
        : (glyphProvider && glyphProvider.fontKeyId !== undefined ? glyphProvider.fontKeyId : 0)));
  const fontSizePx = finiteOr(Number(spec.fontSizePx !== undefined ? spec.fontSizePx : options.fontSizePx), 16);
  const lineHeightPx = finiteOr(Number(spec.lineHeightPx !== undefined ? spec.lineHeightPx : (spec.lineHeight !== undefined ? spec.lineHeight : options.lineHeightPx)), Math.fround(fontSizePx * 1.2));
  const letterSpacingPx = finiteOr(Number(spec.letterSpacingPx !== undefined ? spec.letterSpacingPx : (spec.letterSpacing !== undefined ? spec.letterSpacing : options.letterSpacingPx)), 0);
  const letterSpacingIncluded = options.advancesIncludeLetterSpacing === true || spec.advancesIncludeLetterSpacing === true || Boolean(glyphProvider && glyphProvider.advancesIncludeLetterSpacing === true);
  const align = normalizeAlign(spec.align !== undefined ? spec.align : (spec.textAlign !== undefined ? spec.textAlign : options.align));
  const xBox = finiteOr(Number(spec.x !== undefined ? spec.x : options.x), 0);
  const yInput = finiteOr(Number(spec.y !== undefined ? spec.y : options.y), 0);

  const maxWidthRaw = spec.maxWidthPx !== undefined ? spec.maxWidthPx : options.maxWidthPx;
  const maxWidthPx = maxWidthRaw !== undefined && maxWidthRaw !== null && Number.isFinite(Number(maxWidthRaw)) ? Number(maxWidthRaw) : undefined;
  const alignWidthPx = options.alignWidthPx !== undefined && Number.isFinite(Number(options.alignWidthPx))
    ? Number(options.alignWidthPx)
    : maxWidthPx;

  const sizeBucketExplicit = spec.sizeBucketPx !== undefined
    ? spec.sizeBucketPx
    : (options.sizeBucketPx !== undefined ? options.sizeBucketPx : (glyphProvider && glyphProvider.fixedSizeBucketPx !== undefined && options.useProviderFixedBucket === true ? glyphProvider.fixedSizeBucketPx : undefined));
  const sizeBucketPx = resolveSizeBucketPx(glyphProvider, fontSizePx, sizeBucketExplicit, options);

  const yIsBaseline = spec.yIsBaseline !== undefined ? Boolean(spec.yIsBaseline) : (options.yIsBaseline !== undefined ? Boolean(options.yIsBaseline) : true);
  const ascentDefault = Number(spec.ascent !== undefined ? spec.ascent : (options.ascent !== undefined ? options.ascent : (glyphProvider && glyphProvider.ascent !== undefined ? glyphProvider.ascent : NaN)));
  const firstBaselineInput = spec.baselineY !== undefined ? spec.baselineY : options.baselineY;
  let firstBaseline;
  if (firstBaselineInput !== undefined && Number.isFinite(Number(firstBaselineInput))) {
    firstBaseline = Number(firstBaselineInput);
  } else if (yIsBaseline) {
    firstBaseline = yInput;
  } else {
    firstBaseline = Math.fround(yInput + (Number.isFinite(ascentDefault) ? ascentDefault : lineHeightPx * 0.8));
  }

  const lines = splitExplicitLines(text);
  const lineCount = lines.length;
  const totalCodePoints = countNonNewlineCodePoints(text);

  const maxGlyphsRaw = options.maxGlyphs !== undefined ? options.maxGlyphs : spec.maxGlyphs;
  const maxGlyphs = maxGlyphsRaw !== undefined && Number.isFinite(Number(maxGlyphsRaw)) ? Math.max(0, Math.floor(Number(maxGlyphsRaw))) : Infinity;

  const explicitLocalByte = sanitizePoolByteOffset(options.localByteOffset !== undefined ? options.localByteOffset : spec.localByteOffset);
  const startInstanceIndex = explicitLocalByte !== undefined
    ? 0
    : sanitizeNonNegativeInt(options.startInstanceIndex !== undefined ? options.startInstanceIndex : spec.startInstanceIndex);
  const viewPoolByteOffset = sanitizePoolByteOffset(options.target && (options.target.f32 || options.target.buffer) && options.target.poolByteOffset !== undefined
    ? options.target.poolByteOffset
    : undefined) ?? sanitizePoolByteOffset(options.viewPoolByteOffset) ?? 0;

  const targetObj = options.target
    ? (options.target.f32 || (options.target instanceof ArrayBuffer ? new Float32Array(options.target) : null))
    : (options.pool ? (options.pool.f32 || (options.pool instanceof ArrayBuffer ? new Float32Array(options.pool) : null)) : null);
  let targetF32 = options.targetF32 || spec.targetF32 || targetObj || null;
  if (targetF32 instanceof ArrayBuffer) targetF32 = new Float32Array(targetF32);

  const maxInstancesOption = options.maxInstances !== undefined && Number.isFinite(Number(options.maxInstances))
    ? Math.max(0, Math.floor(Number(options.maxInstances)))
    : Infinity;

  if (!targetF32) {
    const desiredCap = Math.min(totalCodePoints || DEFAULT_MIN_POOL_INSTANCES, Number.isFinite(maxGlyphs) ? maxGlyphs : Math.max(DEFAULT_MIN_POOL_INSTANCES, totalCodePoints));
    targetF32 = ensureTargetPool(defaultSharedScratch, (startInstanceIndex + Math.max(1, desiredCap)) * TEX_FLOATS);
  }

  const startFloat = explicitLocalByte !== undefined ? Math.floor(explicitLocalByte / 4) : startInstanceIndex * TEX_FLOATS;
  const effectiveStartInstanceIndex = startFloat / TEX_FLOATS;
  const capacityByView = Math.max(0, Math.floor((targetF32.length - startFloat) / TEX_FLOATS));
  const capacity = Math.max(0, Math.min(capacityByView, maxGlyphs, maxInstancesOption));

  const byteBase = sanitizePoolByteOffset(options.byteOffset)
    ?? sanitizePoolByteOffset(options.slotByteOffsetInPool)
    ?? sanitizePoolByteOffset(spec.slotByteOffsetInPool)
    ?? (explicitLocalByte !== undefined
      ? viewPoolByteOffset + explicitLocalByte
      : ((sanitizePoolByteOffset(options.poolByteOffset) ?? viewPoolByteOffset) + startFloat * 4));

  const stateKey = startFloat;
  const stateForTarget = getTargetState(targetF32);
  const prevCountBeforePack = stateForTarget.get(stateKey) || 0;
  const neededFlagCap = Math.max(capacity, totalCodePoints, prevCountBeforePack, 64);
  if (!stateForTarget.flags || stateForTarget.flags.length < neededFlagCap) {
    stateForTarget.flags = new Uint8Array(Math.max(neededFlagCap * 2, 256));
  }
  const flags = stateForTarget.flags;

  let prevCountInTarget = options.prevInstanceCount !== undefined && options.prevInstanceCount !== null
    ? sanitizeNonNegativeInt(options.prevInstanceCount)
    : prevCountBeforePack;

  const clearTailEnabled = options.clearTail !== false;
  const scratch = ensureScratch(defaultSharedScratch, Math.max(capacity, totalCodePoints, 1) * TEX_FLOATS);

  const colorRgba = new Float32Array(4);
  writeColorRgba(spec.color !== undefined ? spec.color : (options.color !== undefined ? options.color : WHITE_RGBA), colorRgba, 0);
  const opacityInput = clamp01(finiteOr(Number(options.opacity !== undefined ? options.opacity : spec.opacity), 1));
  const respectColoredTintRule = options.enforceColoredTintRule === true;
  const texModeDefault = options.texMode !== undefined ? Number(options.texMode) : TEX_MODE.WHITE_ALPHA_MASK;
  const texSubFlagsDefault = options.texSubFlags !== undefined ? Number(options.texSubFlags) : 0;
  const texWidthDefault = finiteOr(Number(options.texWidth !== undefined ? options.texWidth : options.atlasWidth), 1024);
  const texHeightDefault = finiteOr(Number(options.texHeight !== undefined ? options.texHeight : options.atlasHeight), 1024);
  const defaultAtlasPage = finiteOr(Number(spec.atlasPage !== undefined ? spec.atlasPage : options.atlasPage), 0);

  const advancesRef = createAdvanceResolverForPen(glyphProvider, sizeBucketPx);
  const kernResolver = (leftCp, rightCp) => resolveKernDelta(glyphProvider, fontKeyId, leftCp, rightCp);

  const lineWidthsOut = new Float32Array(lineCount);
  const lineBaselinesOut = new Float32Array(lineCount);
  let combinedPen = null;

  let cursorInstance = 0;
  let overflow = false;
  let missingAdvance = false;
  let missingGlyph = false;
  let reason = null;

  for (let li = 0; li < lineCount; li += 1) {
    const lineText = lines[li];
    const cps = codePointsOf(lineText);
    const lineCpCount = cps.length;
    const baselineY = Math.fround(firstBaseline + Math.fround(li * lineHeightPx));
    lineBaselinesOut[li] = baselineY;

    if (lineCpCount === 0) {
      lineWidthsOut[li] = 0;
      continue;
    }

    const penOut = ensurePenOut(lineCpCount);
    const pen = penRun({
      text: lineText,
      fontKeyId,
      advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: kernResolver,
      letterSpacing: letterSpacingIncluded ? 0 : letterSpacingPx,
      lineHeight: lineHeightPx,
      baselineY,
      x: 0,
      textAlign: 'left',
      whiteSpace: 'nowrap',
      fixedWidth: true,
      intrinsicWidthIsolation: true,
      out: penOut,
    });

    const lineWidth = lineCpCount === 0 ? 0 : Math.fround(pen.firstLineWidth);
    lineWidthsOut[li] = lineWidth;
    if (pen.reason === 'advance-missing' || pen.fastPath === false) {
      missingAdvance = true;
      if (!reason) reason = 'advance-missing';
    }

    const alignOffset = align === 'left' ? 0 : resolveAlignOffset(align, alignWidthPx, lineWidth);
    const lineOriginX = Math.fround(xBox + alignOffset);

    if (maxWidthPx !== undefined && lineWidth > Math.fround(maxWidthPx) + WIDTH_EPSILON) {
      overflow = true;
      if (!reason) reason = 'max-width-exceeded';
    }
    if (options.maxLines !== undefined && lineCount > Number(options.maxLines)) {
      overflow = true;
      if (!reason) reason = 'line-count-exceeded';
    }

    for (let i = 0; i < lineCpCount; i += 1) {
      const cp = cps[i];
      if (cp === NEWLINE_CP || cp === CR_CP) continue;

      if (cursorInstance >= capacity) {
        overflow = true;
        if (!reason) reason = 'instance-capacity-exceeded';
        cursorInstance += 1;
        continue;
      }

      if (!combinedPen) combinedPen = { codePoints: [], x: [], widths: [], baselines: [] };
      combinedPen.codePoints.push(cp);
      combinedPen.x.push(Math.fround(lineOriginX + pen.x[i]));
      combinedPen.widths.push(pen.widths[i]);
      combinedPen.baselines.push(baselineY);

      const baseFloat = cursorInstance * TEX_FLOATS;
      const rawEntry = lookupGlyphEntry(glyphProvider, fontKeyId, cp, sizeBucketPx, true);
      const glyph = normalizeGlyphUvRecord(rawEntry, {
        fontSizePx,
        atlasPage: defaultAtlasPage,
        texMode: texModeDefault,
        texSubFlags: texSubFlagsDefault,
        texWidth: texWidthDefault,
        texHeight: texHeightDefault,
      });

      if (glyph) {
        writeInstanceToScratch(
          scratch, baseFloat, glyph, lineOriginX, pen.x[i], baselineY,
          colorRgba, opacityInput, texModeDefault, texSubFlagsDefault,
          respectColoredTintRule, texWidthDefault, texHeightDefault,
        );
      } else {
        missingGlyph = true;
        overflow = true;
        if (!reason) reason = 'glyph-uv-missing';
        scratch.fill(0, baseFloat, baseFloat + TEX_FLOATS);
        scratch[baseFloat + 16] = 1;
        scratch[baseFloat + 19] = 1;
        scratch[baseFloat + 23] = texModeDefault + texSubFlagsDefault * 256;
        scratch[baseFloat + 24] = defaultAtlasPage;
        scratch[baseFloat + 25] = -1;
      }
      cursorInstance += 1;
    }
  }

  const writtenCount = Math.min(cursorInstance, capacity);
  if (cursorInstance > capacity && !reason) reason = 'instance-capacity-exceeded';

  const dirtyIntervals = [];
  let anyActiveDirty = false;

  for (let i = 0; i < writtenCount; i += 1) {
    const sBase = i * TEX_FLOATS;
    const tBase = startFloat + sBase;
    let diff = false;
    for (let k = 0; k < TEX_FLOATS; k += 1) {
      if (scratch[sBase + k] !== targetF32[tBase + k]) { diff = true; break; }
    }
    if (diff) {
      for (let k = 0; k < TEX_FLOATS; k += 1) targetF32[tBase + k] = scratch[sBase + k];
      flags[i] = 1;
      dirtyIntervals.push([byteBase + i * TEX_STRIDE, byteBase + (i + 1) * TEX_STRIDE]);
      anyActiveDirty = true;
    } else {
      flags[i] = 0;
    }
  }

  const visibleInput = options.visibleU16 || options.visible
    || (options.target && (options.target.visibleU16 || options.target.visible || (options.target.views && options.target.views.u16)))
    || null;
  const visibleU16 = visibleInput;
  const visTarget = resolveVisibleTarget(visibleInput, options, byteBase, writtenCount, prevCountInTarget);
  const visibleDirtyIntervals = [];
  const visiblePoolDirtyIntervals = [];
  const recordVisibleDirty = (visIdx) => {
    const viewByteStart = visTarget.viewByteBase + visIdx * visTarget.bpe;
    visibleDirtyIntervals.push([viewByteStart, viewByteStart + visTarget.bpe]);
    visiblePoolDirtyIntervals.push([visTarget.visiblePoolByteOffset + visIdx * visTarget.bpe, visTarget.visiblePoolByteOffset + (visIdx + 1) * visTarget.bpe]);
  };
  const writeVisibleAt = (visIdx, value) => {
    if (!visTarget || visIdx < 0 || visIdx >= visTarget.maxIndex) return;
    const prev = visTarget.array[visIdx];
    visTarget.array[visIdx] = value;
    if (prev !== value) recordVisibleDirty(visIdx);
  };

  let hiddenTailCount = 0;
  if (clearTailEnabled && prevCountInTarget > writtenCount) {
    const limit = Math.min(prevCountInTarget, capacityByView);
    for (let i = writtenCount; i < limit; i += 1) {
      const tBase = startFloat + i * TEX_FLOATS;
      const tailVisIdx = visTarget ? visTarget.firstVisIndex + i : -1;
      const hadNonZero = targetF32[tBase + IDX_ALPHA] !== 0 || targetF32[tBase + IDX_OPACITY] !== 0 || (visTarget && tailVisIdx >= 0 && tailVisIdx < visTarget.maxIndex && visTarget.array[tailVisIdx] !== 0);
      targetF32[tBase + IDX_ALPHA] = 0;
      targetF32[tBase + IDX_OPACITY] = 0;
      if (visTarget) writeVisibleAt(tailVisIdx, 0);
      if (hadNonZero || !stateForTarget.has('tailCleared')) {
        dirtyIntervals.push([byteBase + i * TEX_STRIDE, byteBase + (i + 1) * TEX_STRIDE]);
      }
      hiddenTailCount += 1;
    }
  }

  for (let i = writtenCount; i < cursorInstance; i += 1) {
    if (options.strictCapacity) {
      throw new RangeError(`packTextRun: glyph ${i} exceeds capacity ${capacity}`);
    }
  }

  if (visTarget) {
    for (let i = 0; i < writtenCount; i += 1) writeVisibleAt(visTarget.firstVisIndex + i, 1);
  }

  stateForTarget.set(stateKey, writtenCount);
  const packSeq = (stateForTarget.packSeq || 0) + 1;
  stateForTarget.packSeq = packSeq;

  const mergedDirty = mergeByteIntervals(dirtyIntervals);
  const targetRanges = options.out && Array.isArray(options.out.dirtyRanges) ? options.out.dirtyRanges : [];
  targetRanges.length = 0;
  for (let i = 0; i < mergedDirty.length; i += 1) {
    targetRanges.push(mergedDirty[i]);
  }
  const mergedVisibleDirty = mergeByteIntervals(visibleDirtyIntervals);
  const mergedVisiblePoolDirty = mergeByteIntervals(visiblePoolDirtyIntervals);
  const visibleDirtyTuples = mergedVisibleDirty.map(([s, e]) => [s, e]);
  const visibleDirtyObjects = mergedVisibleDirty.map(([start, end]) => ({ start, end }));
  const allDirtyIntervals = mergeByteIntervals([
    ...targetRanges.map(([s, e]) => [s, e]),
    ...mergedVisiblePoolDirty.map(([s, e]) => [s, e]),
  ]);

  const atlasPages = stateForTarget.atlasPages && stateForTarget.atlasPages.length >= writtenCount
    ? stateForTarget.atlasPages
    : (stateForTarget.atlasPages = new Uint32Array(Math.max(writtenCount, 256)));
  const codePoints = stateForTarget.codePoints && stateForTarget.codePoints.length >= writtenCount
    ? stateForTarget.codePoints
    : (stateForTarget.codePoints = new Uint32Array(Math.max(writtenCount, 256)));
  const batchKeyWords = stateForTarget.batchKeyWords && stateForTarget.batchKeyWords.length >= writtenCount * 3
    ? stateForTarget.batchKeyWords
    : (stateForTarget.batchKeyWords = new Uint32Array(Math.max(writtenCount * 3, 768)));

  const batchKeyOptions = options.batchKeyOptions || {};
  const batchKeyCache = new Map();
  const batchKeyObjects = ensureBatchKeyArray(stateForTarget, writtenCount);

  let writeIdx = 0;
  for (let li = 0; li < lineCount && writeIdx < writtenCount; li += 1) {
    const lineText = lines[li];
    for (let i = 0; i < lineText.length && writeIdx < writtenCount; ) {
      const cp = lineText.codePointAt(i);
      i += cp > 0xffff ? 2 : 1;
      if (cp === NEWLINE_CP || cp === CR_CP) continue;
      const instIdx = writeIdx++;
      const atlasPage = Math.max(0, Math.round(finiteOr(targetF32[startFloat + instIdx * TEX_FLOATS + IDX_TEX_LAYER], defaultAtlasPage)));
      atlasPages[instIdx] = atlasPage;
      codePoints[instIdx] = cp;
      let keyObj = batchKeyCache.get(atlasPage);
      if (!keyObj) {
        keyObj = glyphAtlasBatchKey(atlasPage, batchKeyOptions);
        batchKeyCache.set(atlasPage, keyObj);
      }
      batchKeyWords[instIdx * 3] = keyObj.word0;
      batchKeyWords[instIdx * 3 + 1] = keyObj.word1;
      batchKeyWords[instIdx * 3 + 2] = keyObj.word2;
      batchKeyObjects[instIdx].word0 = keyObj.word0;
      batchKeyObjects[instIdx].word1 = keyObj.word1;
      batchKeyObjects[instIdx].word2 = keyObj.word2;
    }
  }
  batchKeyObjects.length = writtenCount;

  const view = targetF32.subarray(startFloat, startFloat + writtenCount * TEX_FLOATS);
  const needsLayout = overflow || missingAdvance || missingGlyph;
  if (!reason) reason = needsLayout ? (missingGlyph ? 'glyph-uv-missing' : 'overflow') : 'ok';

  let maxLineWidth = 0;
  for (let li = 0; li < lineCount; li += 1) if (lineWidthsOut[li] > maxLineWidth) maxLineWidth = lineWidthsOut[li];

  const outTarget = options.out && typeof options.out === 'object' && !ArrayBuffer.isView(options.out) ? options.out : {};
  const penOutView = combinedPen
    ? {
      codePoints: Uint32Array.from(combinedPen.codePoints),
      x: Float32Array.from(combinedPen.x),
      widths: Float32Array.from(combinedPen.widths),
      baselines: Float32Array.from(combinedPen.baselines),
      count: combinedPen.codePoints.length,
      baseline: Math.fround(firstBaseline),
    }
    : null;
  const result = Object.assign(outTarget, {
    f32: targetF32,
    targetF32,
    poolF32: targetF32,
    view,
    instances: view,
    data: view,
    targetView: view,
    startInstanceIndex: effectiveStartInstanceIndex,
    startFloatIndex: startFloat,
    poolByteOffset: byteBase,
    byteOffset: byteBase,
    byteBase,
    count: writtenCount,
    glyphCount: writtenCount,
    instanceCount: writtenCount,
    overflowGlyphCount: Math.max(0, totalCodePoints - writtenCount),
    hiddenTailCount,
    prevInstanceCount: prevCountInTarget,
    lineCount,
    lineWidths: lineWidthsOut,
    pen: penOutView,
    firstLineWidth: lineCount > 0 ? lineWidthsOut[0] : 0,
    maxLineWidth: Math.fround(maxLineWidth),
    naturalWidth: Math.fround(maxLineWidth),
    width: lineCount === 1 ? lineWidthsOut[0] : Math.fround(maxLineWidth),
    lineHeight: Math.fround(lineHeightPx),
    lineHeightPx: Math.fround(lineHeightPx),
    totalHeight: Math.fround(lineCount * lineHeightPx),
    baseline: Math.fround(firstBaseline),
    baselineY: Math.fround(firstBaseline),
    lineBaselines: lineBaselinesOut,
    align,
    letterSpacingPx: Math.fround(letterSpacingPx),
    letterSpacingRule: LETTER_SPACING_RULE,
    fontKeyId,
    fontSizePx,
    sizeBucketPx,
    text,
    color: colorRgba.slice(),
    overflow,
    missingAdvance,
    missingGlyph,
    needsLayout,
    tier: needsLayout ? 2 : 1,
    reason,
    measureTextCalls: 0,
    kernelSteps: 0,
    atlasPagesView: atlasPages.slice(0, writtenCount),
    codePointsView: codePoints.slice(0, writtenCount),
    batchKeyWordsView: batchKeyWords.slice(0, writtenCount * 3),
    batchKeys: batchKeyObjects.slice(),
    dirtyRanges: targetRanges,
    dirtyByteRanges: targetRanges,
    visibleDirtyRanges: visibleDirtyTuples,
    visibleDirtyByteRanges: visibleDirtyObjects,
    visiblePoolDirtyRanges: mergedVisiblePoolDirty,
    visibleViewByteBase: visTarget ? visTarget.viewByteBase : 0,
    visiblePoolByteOffset: visTarget ? visTarget.visiblePoolByteOffset : 0,
    allDirtyByteRanges: allDirtyIntervals,
    visibleU16,
    valuesSnapshot: view.slice(),
    _dirtyFlags: flags.slice(0, writtenCount),
    _prevCountBefore: prevCountInTarget,
    _changedActiveCount: countFlags(flags, writtenCount),
    _hasTailClear: hiddenTailCount > 0,
    _packSeq: packSeq,
  });
  return result;
}

const DEFAULT_MIN_POOL_INSTANCES = 256;

function countFlags(flags, count) {
  let n = 0;
  for (let i = 0; i < count; i += 1) if (flags[i]) n += 1;
  return n;
}

function ensureBatchKeyArray(out, count) {
  if (!out._batchKeyPool || out._batchKeyPool.length < count) {
    const size = Math.max(count, 256);
    const arr = out._batchKeyPool || [];
    for (let i = arr.length; i < size; i += 1) arr.push({ word0: 0, word1: 0, word2: 0 });
    out._batchKeyPool = arr;
  }
  out._batchKeyPool.length = count;
  return out._batchKeyPool;
}

function normalizePrevCountArg(prevCount) {
  if (prevCount == null) return 0;
  if (typeof prevCount === 'number') return Number.isFinite(prevCount) ? Math.max(0, Math.trunc(prevCount)) : 0;
  if (typeof prevCount === 'object') {
    const v = prevCount.count !== undefined ? prevCount.count : (prevCount.glyphCount !== undefined ? prevCount.glyphCount : prevCount.instanceCount);
    if (v !== undefined) return Math.max(0, Math.trunc(Number(v) || 0));
  }
  return 0;
}

export function diffGlyphInstances(prevCountOrRun, nextRun, options = {}) {
  options = options || {};
  let prevCount;
  let prevRun = null;
  let next = nextRun;

  if (prevCountOrRun && typeof prevCountOrRun === 'object' && nextRun === undefined) {
    if (prevCountOrRun.nextRun || prevCountOrRun.next) {
      const spec = prevCountOrRun;
      next = spec.nextRun || spec.next;
      prevRun = spec.prevRun || spec.prev || null;
      prevCount = spec.prevCount !== undefined ? normalizePrevCountArg(spec.prevCount) : normalizePrevCountArg(prevRun);
    } else {
      prevCount = 0;
      next = prevCountOrRun;
    }
  } else {
    prevCount = normalizePrevCountArg(prevCountOrRun);
    if (prevCountOrRun && typeof prevCountOrRun === 'object') prevRun = prevCountOrRun;
  }

  if (!next || typeof next !== 'object') throw new TypeError('diffGlyphInstances: nextRun is required');

  const nextCount = next.count !== undefined ? next.count : (next.glyphCount !== undefined ? next.glyphCount : Math.floor((next.view ? next.view.length : next.f32 ? next.f32.length : 0) / TEX_FLOATS));
  const nextF32 = next.view || next.f32 || next.targetF32 || next.instances;
  const startFloatInNext = next.view ? 0 : (next.startFloatIndex !== undefined ? next.startFloatIndex : (next.startInstanceIndex || 0) * TEX_FLOATS);
  const startInstanceIndex = options.startInstanceIndex !== undefined ? options.startInstanceIndex : (next.startInstanceIndex || 0);

  let byteBase;
  if (options.byteOffset !== undefined) byteBase = Number(options.byteOffset);
  else if (next.poolByteOffset !== undefined) byteBase = Number(next.poolByteOffset);
  else if (options.slotByteOffsetInPool !== undefined) byteBase = Number(options.slotByteOffsetInPool);
  else byteBase = startInstanceIndex * TEX_STRIDE;

  const samePoolLiveView = Boolean(prevRun && prevRun.f32 && next.f32 && prevRun.f32 === next.f32 && prevRun.startFloatIndex === next.startFloatIndex);
  const prevSnapshot = prevRun
    ? (prevRun.valuesSnapshot || (prevRun._snapshot && prevRun._snapshot.length ? prevRun._snapshot : null))
    : null;
  const nextSnapshot = next.valuesSnapshot || next.view || next.f32;

  const isAdjacentWrite = prevRun && next._packSeq !== undefined && prevRun._packSeq !== undefined
    && next._packSeq === prevRun._packSeq + 1
    && prevRun.poolByteOffset === next.poolByteOffset
    && prevRun.startInstanceIndex === next.startInstanceIndex;

  const canUseFlags = Boolean(next._dirtyFlags) && (
    (prevCount === next._prevCountBefore && prevRun === null)
    || (isAdjacentWrite && prevCount === next.prevInstanceCount)
  );
  const prevFloatSource = prevSnapshot || (prevRun ? (prevRun.view || prevRun.f32 || prevRun.targetF32) : null);
  const prevStartFloat = prevSnapshot ? 0 : (prevRun ? (prevRun.view ? 0 : (prevRun.startFloatIndex || 0)) : 0);
  const compareNextSource = nextSnapshot;
  const compareNextBase = next.valuesSnapshot ? 0 : startFloatInNext;

  const ranges = [];
  let openStart = -1;
  let changedActiveCount = 0;

  for (let i = 0; i < nextCount; i += 1) {
    let isChanged = true;
    if (canUseFlags) {
      isChanged = next._dirtyFlags[i] === 1;
    } else if (prevFloatSource && compareNextSource && !(samePoolLiveView && prevFloatSource === compareNextSource)) {
      const aBase = prevStartFloat + i * TEX_FLOATS;
      const bBase = compareNextBase + i * TEX_FLOATS;
      isChanged = false;
      const aMax = prevFloatSource.length - aBase;
      const bMax = compareNextSource.length - bBase;
      if (aMax < TEX_FLOATS || bMax < TEX_FLOATS) {
        isChanged = true;
      } else {
        for (let k = 0; k < TEX_FLOATS; k += 1) {
          if (prevFloatSource[aBase + k] !== compareNextSource[bBase + k]) { isChanged = true; break; }
        }
      }
    } else if (next.dirtyRanges && next.dirtyRanges.length > 0) {
      const instByteStart = byteBase + i * TEX_STRIDE;
      const instByteEnd = instByteStart + TEX_STRIDE;
      isChanged = next.dirtyRanges.some((r) => {
        const rs = Array.isArray(r) ? r[0] : r.start;
        const re = Array.isArray(r) ? r[1] : r.end;
        return rs < instByteEnd && re > instByteStart;
      });
    } else {
      isChanged = true;
    }


    if (isChanged) {
      changedActiveCount += 1;
      if (openStart === -1) openStart = i;
    } else if (openStart !== -1) {
      ranges.push([openStart, i]);
      openStart = -1;
    }
  }
  if (openStart !== -1) ranges.push([openStart, nextCount]);

  const hideTail = nextCount < prevCount;
  const tailCount = hideTail ? prevCount - nextCount : 0;
  const tailToHide = hideTail ? [[nextCount, prevCount]] : [];

  const byteRanges = [];
  const byteRangeTuples = [];
  for (const [s, e] of ranges) {
    const b0 = byteBase + s * TEX_STRIDE;
    const b1 = byteBase + e * TEX_STRIDE;
    byteRanges.push({ start: b0, end: b1 });
    byteRangeTuples.push([b0, b1]);
  }

  const tailByteRanges = hideTail
    ? [{ start: byteBase + nextCount * TEX_STRIDE, end: byteBase + prevCount * TEX_STRIDE }]
    : [];
  const tailAlphaByteRanges = [];
  for (let i = nextCount; i < prevCount; i += 1) {
    const base = byteBase + i * TEX_STRIDE;
    tailAlphaByteRanges.push({ start: base + IDX_ALPHA * 4, end: base + IDX_ALPHA * 4 + 4 });
    tailAlphaByteRanges.push({ start: base + IDX_OPACITY * 4, end: base + IDX_OPACITY * 4 + 4 });
  }

  let mergedAll = [];
  if (canUseFlags && options.usePackedDirtyRanges !== false && next.dirtyRanges && prevCount === next.prevInstanceCount) {
    for (const r of next.dirtyRanges) mergedAll.push([Array.isArray(r) ? r[0] : r.start, Array.isArray(r) ? r[1] : r.end]);
    mergedAll = mergeByteIntervals(mergedAll);
  } else {
    for (const r of ranges) mergedAll.push([byteBase + r[0] * TEX_STRIDE, byteBase + r[1] * TEX_STRIDE]);
    if (hideTail) mergedAll.push([byteBase + nextCount * TEX_STRIDE, byteBase + prevCount * TEX_STRIDE]);
    mergedAll = mergeByteIntervals(mergedAll);
  }

  const mergedObjectRanges = mergedAll.map(([start, end]) => ({ start, end }));
  const glyphStart = ranges.length > 0 ? ranges[0][0] : nextCount;
  const glyphEnd = ranges.length > 0 ? ranges[ranges.length - 1][1] : nextCount;
  let dirtyBytes = 0;
  for (const iv of mergedAll) dirtyBytes += iv[1] - iv[0];

  const changed = changedActiveCount > 0 || hideTail || mergedAll.length > 0;

  return {
    changed,
    prevCount,
    nextCount,
    count: changedActiveCount,
    sameTopology: prevCount === nextCount,
    topologyChanged: prevCount !== nextCount,
    ranges,
    instanceRanges: ranges,
    glyphRanges: ranges,
    glyphStart,
    glyphEnd,
    start: glyphStart,
    end: glyphEnd,
    glyphCount: Math.max(0, glyphEnd - glyphStart),
    byteRanges: mergedObjectRanges.length > 0 ? mergedObjectRanges : byteRanges,
    instanceByteRanges: byteRanges,
    byteRangeTuples: byteRangeTuples,
    byteOffset: mergedAll.length > 0 ? mergedAll[0][0] : byteBase,
    byteLength: dirtyBytes,
    startByte: mergedAll.length > 0 ? mergedAll[0][0] : byteBase,
    endByte: mergedAll.length > 0 ? mergedAll[mergedAll.length - 1][1] : byteBase,
    dirtyByteRanges: mergedAll,
    mergedByteRanges: mergedAll,
    hideTail,
    needsTailClear: hideTail,
    tailStart: nextCount,
    tailEnd: hideTail ? prevCount : nextCount,
    tailCount,
    tailToHide,
    hideRanges: tailToHide,
    visibleZeroRanges: tailToHide,
    tailByteRanges,
    tailAlphaByteRanges,
  };
}

export function clearTailGlyphInstances(targetF32, firstTailIndex, prevCount, options = {}) {
  if (!targetF32 || typeof targetF32.length !== 'number') return 0;
  const startInstanceIndex = sanitizeNonNegativeInt(options.startInstanceIndex);
  const firstTail = sanitizeNonNegativeInt(firstTailIndex);
  const prev = sanitizeNonNegativeInt(prevCount);
  const baseInstance = startInstanceIndex + firstTail;
  const count = Math.max(0, prev - firstTail);
  if (count === 0) return 0;
  const startFloat = baseInstance * TEX_FLOATS;
  if (!Number.isFinite(startFloat) || startFloat < 0) return 0;
  if (startFloat + count * TEX_FLOATS > targetF32.length) return 0;
  const localByteOffset = sanitizePoolByteOffset(options.localByteOffset);
  if (localByteOffset !== undefined) {
    const localFloat = localByteOffset / 4;
    if (startInstanceIndex === 0 && localFloat + count * TEX_FLOATS > targetF32.length) return 0;
  }
  for (let i = 0; i < count; i += 1) {
    const b = startFloat + i * TEX_FLOATS;
    targetF32[b + IDX_ALPHA] = 0;
    targetF32[b + IDX_OPACITY] = 0;
  }
  const vis = options.visibleU16 || options.visible;
  const bpe = vis && typeof vis.BYTES_PER_ELEMENT === 'number' ? vis.BYTES_PER_ELEMENT : 2;
  const sanitizedVisiblePoolByteOffset = sanitizeVisibleByteOffset(options.visiblePoolByteOffset, bpe);
  const visibleBaseInstance = options.visibleStartInstanceIndex !== undefined
    ? sanitizeNonNegativeInt(options.visibleStartInstanceIndex)
    : (sanitizedVisiblePoolByteOffset !== undefined
      ? Math.round(sanitizedVisiblePoolByteOffset / bpe)
      : 0);
  if (vis && typeof vis.length === 'number') {
    for (let i = 0; i < count; i += 1) {
      const visIdx = baseInstance - visibleBaseInstance + i;
      if (visIdx >= 0 && visIdx < vis.length) vis[visIdx] = 0;
    }
  }
  return count;
}

export function buildTextBatchRuns(packedRun) {
  const count = packedRun.count || packedRun.instanceCount || 0;
  const words = packedRun.batchKeyWordsView || packedRun.batchKeyWords;
  const runs = [];
  if (!words || count === 0) return runs;
  let runStart = 0;
  for (let i = 1; i <= count; i += 1) {
    const boundary = i === count
      || words[i * 3] !== words[runStart * 3]
      || words[i * 3 + 1] !== words[runStart * 3 + 1]
      || words[i * 3 + 2] !== words[runStart * 3 + 2];
    if (boundary) {
      runs.push({
        start: runStart,
        end: i,
        count: i - runStart,
        texBinding: words[runStart * 3 + 2] & 0xffff,
        atlasPage: words[runStart * 3 + 2] & 0xffff,
        word0: words[runStart * 3],
        word1: words[runStart * 3 + 1],
        word2: words[runStart * 3 + 2],
        batchKey: { word0: words[runStart * 3], word1: words[runStart * 3 + 1], word2: words[runStart * 3 + 2] },
      });
      runStart = i;
    }
  }
  return runs;
}

export default packTextRun;
