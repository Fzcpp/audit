import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { FONT_CORE_GLYPH_BBOX_STATUS } from '../../src/air-font/font-core-adapter.mjs';
import { buildLineBreakProhibitIntervals } from '../../src/air-font/text-layout.mjs';
import { encodeFontAsset, decodeFontAsset, fnv1a32Bytes } from './font-asset-format.mjs';
import { readSfntXHeightUnits } from '../air-font-bake/subset.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WASM_PATH = path.resolve(
  MODULE_DIR, '..', '..', 'crates', 'audit-core', 'dist', 'audit_core.wasm',
);

const MAX_CODE_POINT = 0x10ffff;
const SURROGATE_START = 0xd800;
const SURROGATE_END = 0xdfff;

export const FAF1_BAKE_VERSION = 2;
export const FAF1_BAKE_METRIC_ALGO_VERSION = 1;

function pxToUnits(valuePx, unitsPerEm, fontSizePx, label) {
  const units = Math.fround((valuePx * unitsPerEm) / fontSizePx);
  if (!Number.isFinite(units)) {
    throw new RangeError(`bakeFontAsset: ${label} px value ${valuePx} does not fit f32 font units`);
  }
  return units === 0 ? 0 : units;
}

function explicitCoverageSource(coverageIntervals, probeCpsLen) {
  return coverageIntervals && coverageIntervals.length > 0 ? 1 : 0;
}

export const FAF1_KERN_SCOPES = Object.freeze(['ascii-only', 'ascii+common', 'top-n', 'all', 'none']);
export const DEFAULT_FAF1_KERN_SCOPE = 'ascii+common';
export const DEFAULT_FAF1_KERN_TOP_N = 512;
export const ASCII_PRINTABLE_START = 0x20;
export const ASCII_PRINTABLE_END = 0x7e;

function assertCodePoint(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CODE_POINT) {
    throw new RangeError(`${label} must be an integer code point in [0, 0x10FFFF], got ${value}`);
  }
  if (value >= SURROGATE_START && value <= SURROGATE_END) {
    throw new RangeError(`${label}: surrogate code point U+${value.toString(16).toUpperCase()} is not a valid character`);
  }
  return value;
}

function collectCodePoints(input, label = 'codePoints') {
  if (input == null) return [];
  const out = [];
  if (typeof input === 'string') {
    for (const ch of input) out.push(assertCodePoint(ch.codePointAt(0), label));
    return out;
  }
  if (ArrayBuffer.isView(input) && !(input instanceof DataView)) {
    for (let i = 0; i < input.length; i += 1) out.push(assertCodePoint(Number(input[i]), label));
    return out;
  }
  if (typeof input !== 'object' || typeof input[Symbol.iterator] !== 'function') {
    throw new TypeError(`${label} must be an array, typed array, string, or iterable of code points`);
  }
  for (const item of input) {
    if (typeof item === 'number') {
      out.push(assertCodePoint(item, label));
    } else if (typeof item === 'string') {
      const chars = Array.from(item);
      if (chars.length !== 1) throw new RangeError(`${label}: string item "${item}" must be a single character`);
      out.push(assertCodePoint(chars[0].codePointAt(0), label));
    } else if (item && typeof item === 'object') {
      const start = item.start !== undefined ? item.start : item.startCodePoint;
      const end = item.end !== undefined ? item.end : item.endCodePoint;
      if (start !== undefined && end !== undefined) {
        const s = assertCodePoint(Number(start), `${label} range start`);
        const e = assertCodePoint(Number(end), `${label} range end`);
        if (e < s) throw new RangeError(`${label}: range end ${e} < start ${s}`);
        if (s <= SURROGATE_END && e >= SURROGATE_START) {
          throw new RangeError(`${label}: range intersects surrogates U+D800..U+DFFF`);
        }
        for (let cp = s; cp <= e; cp += 1) out.push(cp);
      } else if (item.codePoint !== undefined) {
        out.push(assertCodePoint(Number(item.codePoint), label));
      } else {
        throw new TypeError(`${label}: unsupported code point item`);
      }
    } else {
      throw new TypeError(`${label}: unsupported code point item ${String(item)}`);
    }
  }
  return out;
}

const RANGE_TOKEN_RE = /^(?:0x[0-9a-f]+|u\+[0-9a-f]+|\d+)$/i;

function parseIntToken(raw) {
  const s = String(raw).trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s.slice(2), 16);
  if (/^u\+[0-9a-f]+$/i.test(s)) return parseInt(s.slice(2), 16);
  if (/^\d+$/.test(s)) return Number(s);
  return null;
}

/** Parse "0x20..0x7E,0x4E00..0x4EFF,U+4E2D,ABC" style specs into sorted unique code points. */
export function parseCodePointsSpec(spec) {
  if (spec == null) return [];
  if (typeof spec !== 'string') return collectCodePoints(spec, 'codePoints');
  const text = spec.trim();
  if (!text) return [];
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[\s,;]/.test(ch)) { i += 1; continue; }
    if (text.startsWith('..', i)) { tokens.push('..'); i += 2; continue; }
    if (ch === '.' || ch === '-' || ch === '~') {
      tokens.push(ch === '.' ? '.' : ch);
      i += 1;
      continue;
    }
    const rest = text.slice(i);
    const numM = rest.match(/^(?:0x[0-9a-f]+|u\+[0-9a-f]+|\d+)/i);
    if (numM) { tokens.push(numM[0]); i += numM[0].length; continue; }
    const cp = text.codePointAt(i);
    const chunk = cp > 0xffff ? text.slice(i, i + 2) : ch;
    tokens.push(chunk);
    i += chunk.length;
  }
  const out = [];
  const isOperator = (tok) => tok === '..' || tok === '-' || tok === '~';
  let pending = null;
  for (const tok of tokens) {
    if (tok === '.') throw new RangeError('codePoints spec: malformed token "." (did you mean ".." for a range?)');
    if (isOperator(tok)) {
      if (pending === null || pending.operator !== null) {
        throw new RangeError(`codepoints spec: dangling range operator "${tok}"`);
      }
      pending.operator = tok;
      continue;
    }
    if (!RANGE_TOKEN_RE.test(tok)) {
      if (pending !== null && pending.operator !== null) {
        throw new RangeError('codePoints spec: range is missing its end bound');
      }
      if (pending !== null) { out.push(pending.value); pending = null; }
      const cp = tok.codePointAt(0);
      assertCodePoint(cp, 'codePoints spec');
      out.push(cp);
      continue;
    }
    const value = parseIntToken(tok);
    assertCodePoint(value, 'codePoints spec');
    if (pending === null) {
      pending = { value, operator: null };
    } else if (pending.operator !== null) {
      const s = pending.value;
      const e = value;
      if (e < s) throw new RangeError(`codePoints spec: range end ${e} < start ${s}`);
      if (s <= SURROGATE_END && e >= SURROGATE_START) {
        throw new RangeError('codePoints spec: range intersects surrogates');
      }
      for (let cp = s; cp <= e; cp += 1) out.push(cp);
      pending = null;
    } else {
      out.push(pending.value);
      pending = { value, operator: null };
    }
  }
  if (pending !== null) {
    if (pending.operator !== null) throw new RangeError('codePoints spec: range is missing its end bound');
    out.push(pending.value);
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

function resolveSampleCodePoints(options) {
  const set = new Set();
  const addAll = (list) => { for (const cp of list) set.add(cp); };
  let hasExplicit = false;
  if (options.codePoints != null) {
    addAll(typeof options.codePoints === 'string'
      ? parseCodePointsSpec(options.codePoints)
      : collectCodePoints(options.codePoints, 'codePoints'));
    hasExplicit = true;
  }
  if (options.sampleRange != null) {
    addAll(collectCodePoints(options.sampleRange, 'sampleRange'));
    hasExplicit = true;
  }
  if (!hasExplicit) {
    for (let cp = ASCII_PRINTABLE_START; cp <= ASCII_PRINTABLE_END; cp += 1) set.add(cp);
    // Common CJK sample so CJK advances/coverage are exercised by default.
    for (let cp = 0x4e00; cp <= 0x4eff; cp += 1) set.add(cp);
    // Kana block (hiragana + katakana) for the kinsoku-focused ranges.
    for (let cp = 0x3040; cp <= 0x30ff; cp += 1) set.add(cp);
  }
  if (options.includeAscii === true) {
    for (let cp = ASCII_PRINTABLE_START; cp <= ASCII_PRINTABLE_END; cp += 1) set.add(cp);
  }
  const sorted = Array.from(set).sort((a, b) => a - b);
  if (sorted.length === 0) throw new RangeError('codePoints resolved to an empty set');
  return sorted;
}

export function selectKernPool(codePoints, kernScope = DEFAULT_FAF1_KERN_SCOPE, kernTopN = DEFAULT_FAF1_KERN_TOP_N) {
  if (!FAF1_KERN_SCOPES.includes(kernScope)) {
    throw new RangeError(`kernScope must be one of ${FAF1_KERN_SCOPES.join(' | ')}, got ${kernScope}`);
  }
  if (!Number.isInteger(kernTopN) || kernTopN < 0 || kernTopN > 0x100000) {
    throw new RangeError(`kernTopN must be a non-negative integer, got ${kernTopN}`);
  }
  if (kernScope === 'none') return [];
  if (kernScope === 'ascii-only') {
    return codePoints.filter((cp) => cp >= ASCII_PRINTABLE_START && cp <= ASCII_PRINTABLE_END);
  }
  if (kernScope === 'all') return codePoints.slice();
  // ascii+common / top-n: leading deterministic slice (code points are sorted).
  return codePoints.slice(0, kernTopN);
}

/**
 * Probe cmap coverage directly from the shaper's `fs_glyph_bbox` mapping
 * status (unified core ABI v5): status 0 (ok, outlined glyph) and 3 (no
 * outline) mean the code point is mapped by the face cmap; status 2 means no
 * glyph is mapped (unmapped / .notdef). Any other status fails closed. This is
 * an authoritative cmap signal and never infers coverage from advance widths,
 * so mapped glyphs that happen to share the .notdef advance stay covered.
 * Coverage is probed over the sampled code points here; pass
 * `options.probeCodePoints` to widen/narrow the probed set explicitly.
 * This is a build-time probe against the real shaper — never a guess.
 */
function probeCoverageVector(shaper, face, codePoints, fontSizePx) {
  const exportsObj = shaper ? shaper.exports : null;
  const glyphBBox = exportsObj ? exportsObj.fs_glyph_bbox : undefined;
  if (typeof glyphBBox !== 'function') {
    throw new RangeError('bakeFontAsset: font-shaper wasm does not export fs_glyph_bbox; cannot determine cmap coverage');
  }
  const covered = new Array(codePoints.length);
  for (let i = 0; i < codePoints.length; i += 1) {
    const cp = codePoints[i];
    const status = glyphBBox.call(exportsObj, cp >>> 0) | 0;
    if (status === FONT_CORE_GLYPH_BBOX_STATUS.OK || status === FONT_CORE_GLYPH_BBOX_STATUS.NO_OUTLINE) {
      covered[i] = true;
    } else if (status === FONT_CORE_GLYPH_BBOX_STATUS.NO_GLYPH) {
      covered[i] = false;
    } else {
      throw new RangeError(`bakeFontAsset: fs_glyph_bbox(U+${cp.toString(16).toUpperCase()}) returned unexpected status ${status}`);
    }
  }
  return covered;
}

function intervalsFromCovered(sortedCodePoints, covered) {
  const intervals = [];
  let i = 0;
  while (i < sortedCodePoints.length) {
    if (!covered[i]) { i += 1; continue; }
    let endIdx = i;
    while (endIdx + 1 < sortedCodePoints.length
      && covered[endIdx + 1]
      && sortedCodePoints[endIdx + 1] === sortedCodePoints[endIdx] + 1) {
      endIdx += 1;
    }
    intervals.push({ start: sortedCodePoints[i], end: sortedCodePoints[endIdx] });
    i = endIdx + 1;
  }
  return intervals;
}

function readFontBytes(options) {
  if (options.fontBytes !== undefined && options.fontBytes !== null) {
    const b = options.fontBytes;
    if (b instanceof Uint8Array) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    if (b instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && b instanceof SharedArrayBuffer)) {
      return new Uint8Array(b);
    }
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    throw new TypeError('fontBytes must be a Uint8Array or ArrayBuffer');
  }
  if (options.fontPath !== undefined && options.fontPath !== null) {
    return new Uint8Array(fs.readFileSync(path.resolve(String(options.fontPath))));
  }
  throw new TypeError('bakeFontAsset requires fontBytes or fontPath (this baker never bundles fonts)');
}

function readWasmBytes(options) {
  if (options.wasmBytes !== undefined && options.wasmBytes !== null) {
    const w = options.wasmBytes;
    if (w instanceof Uint8Array) return w;
    if (w instanceof ArrayBuffer) return new Uint8Array(w);
    if (ArrayBuffer.isView(w)) return new Uint8Array(w.buffer, w.byteOffset, w.byteLength);
    throw new TypeError('wasmBytes must be a Uint8Array or ArrayBuffer');
  }
  const wasmPath = options.wasmPath !== undefined ? path.resolve(String(options.wasmPath)) : DEFAULT_WASM_PATH;
  return new Uint8Array(fs.readFileSync(wasmPath));
}

/**
 * Bake a FontAsset (FAF1) from a real font through the canonical
 * `createFontShaper` wrapper. Returns `{ asset, bytes, meta }` where
 * `asset` is the normalized (pre-encode) asset object, `bytes` the encoded
 * FAF1 file, and `meta` a small provenance record.
 *
 * Options:
 *   fontBytes | fontPath   (required, exactly one source wins: fontBytes first)
 *   faceIndex     (default 0)
 *   fontSizePx    (default 16; metrics/advances are px at this size)
 *   wasmBytes | wasmPath   (default: crates/audit-core/dist/audit_core.wasm)
 *   codePoints | sampleRange  (explicit sample; default ASCII+CJK+kana sweep)
 *   includeAscii  (default false; union ASCII printable into the sample)
 *   probeCodePoints  (coverage probe set; default = the sample code points)
 *   kernScope     ascii-only | ascii+common | top-n | all | none (default ascii+common)
 *   kernTopN      (default 512; pool size cap for ascii+common/top-n)
 *   includeKerning (false forces kernScope none)
 *   xHeight       (explicit measured x-height px; when omitted the baker reads
 *                  OS/2 sxHeight (font units) directly from the font bytes and
 *                  bakes xHeightUnits/HAS_XHEIGHT; fonts without an OS/2 v2+
 *                  sxHeight keep the null sentinel + HAS_XHEIGHT clear)
 *   prohibitStartIntervals / prohibitEndIntervals (default: derived from
 *                  buildLineBreakProhibitIntervals() single source)
 *
 * `bakeFontAssetSync` is the synchronous implementation (the pinned shaper is
 * instantiated synchronously from wasmBytes); `bakeFontAsset` keeps the async
 * API and returns the same result.
 */
export function bakeFontAssetSync(options = {}) {
  if (options == null || typeof options !== 'object') {
    throw new TypeError('bakeFontAsset options must be an object');
  }
  const faceIndexRaw = options.faceIndex !== undefined ? Number(options.faceIndex) : 0;
  if (!Number.isInteger(faceIndexRaw) || faceIndexRaw < 0 || faceIndexRaw > 0xffffffff) {
    throw new RangeError(`faceIndex must be a u32 integer, got ${options.faceIndex}`);
  }
  const faceIndex = faceIndexRaw;
  const fontSizePx = options.fontSizePx !== undefined ? Number(options.fontSizePx) : 16;
  if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) {
    throw new RangeError(`fontSizePx must be a positive finite number, got ${options.fontSizePx}`);
  }
  const includeKerning = options.includeKerning !== undefined ? Boolean(options.includeKerning) : true;
  const kernScope = includeKerning
    ? (options.kernScope !== undefined ? options.kernScope : DEFAULT_FAF1_KERN_SCOPE)
    : 'none';
  const kernTopN = options.kernTopN !== undefined ? Number(options.kernTopN) : DEFAULT_FAF1_KERN_TOP_N;

  const fontBytes = readFontBytes(options);
  const wasmBytes = readWasmBytes(options);
  const codePoints = resolveSampleCodePoints(options);
  const kernPool = includeKerning ? selectKernPool(codePoints, kernScope, kernTopN) : [];

  const shaper = options.shaper !== undefined && options.shaper !== null
    ? options.shaper
    : createFontShaper({ wasmBytes });
  let face;
  try {
    face = shaper.openFace(fontBytes, { faceIndex, fontSizePx });
  } catch (err) {
    // Fail closed at build time: the pinned shaper cannot parse this font
    // (e.g. a .ttc collection without a supported face, or corrupt bytes).
    // Never fall back to guessed metrics or a 0.5em placeholder.
    const wrapped = new RangeError(`bakeFontAsset: font-shaper failed to open face ${faceIndex} (${err && err.message ? err.message : String(err)})`);
    wrapped.cause = err;
    throw wrapped;
  }
  if (!face || typeof face !== 'object') {
    throw new RangeError('bakeFontAsset: font-shaper openFace returned no face handle');
  }
  const metrics = shaper.getMetrics(face);
  const unitsPerEm = metrics.unitsPerEm >>> 0;
  if (!Number.isInteger(unitsPerEm) || unitsPerEm === 0) {
    throw new RangeError(`bakeFontAsset: shaper reported invalid unitsPerEm ${metrics.unitsPerEm}`);
  }
  const ascent = Math.abs(Number(metrics.ascent));
  const descent = Math.abs(Number(metrics.descent));
  const lineGap = Number(metrics.lineGap);
  if (!Number.isFinite(ascent) || !Number.isFinite(descent) || !Number.isFinite(lineGap)) {
    throw new RangeError('bakeFontAsset: shaper reported non-finite face metrics');
  }
  const fontHash = (metrics.fontHash !== undefined ? metrics.fontHash >>> 0 : fnv1a32Bytes(fontBytes));

  const advancesF32 = shaper.getAdvances(face, codePoints);
  if (advancesF32.length !== codePoints.length) {
    throw new RangeError(`getAdvances returned ${advancesF32.length} advances for ${codePoints.length} code points (refusing to zero-fill)`);
  }
  const advances = new Array(codePoints.length);
  for (let i = 0; i < codePoints.length; i += 1) {
    const a = Math.fround(Number(advancesF32[i]));
    if (!Number.isFinite(a) || a < 0) {
      throw new RangeError(`bakeFontAsset: non-finite/negative advance for U+${codePoints[i].toString(16)}: ${advancesF32[i]}`);
    }
    advances[i] = a === 0 ? 0 : a;
  }

  // cmap coverage intervals: probed (documented above), never fabricated.
  const probeCps = options.probeCodePoints !== undefined && options.probeCodePoints !== null
    ? collectCodePoints(options.probeCodePoints, 'probeCodePoints').slice().sort((a, b) => a - b)
    : codePoints;
  const uniqueProbes = Array.from(new Set(probeCps)).sort((a, b) => a - b);
  const coveredFlags = probeCoverageVector(shaper, face, uniqueProbes, fontSizePx);
  const coverageIntervals = options.coverageIntervals !== undefined && options.coverageIntervals !== null
    ? options.coverageIntervals
    : intervalsFromCovered(uniqueProbes, coveredFlags);

  // Kern pairs over the deterministic pool. Only non-zero pairs are stored;
  // the pool bounds the size budget (kernTopN) and is reported in meta.
  const kernPairs = [];
  let kernQueries = 0;
  if (includeKerning && kernPool.length > 0) {
    for (let i = 0; i < kernPool.length; i += 1) {
      for (let j = 0; j < kernPool.length; j += 1) {
        const left = kernPool[i];
        const right = kernPool[j];
        const kv = Number(shaper.getKern(face, left, right));
        kernQueries += 1;
        if (!Number.isFinite(kv)) {
          throw new RangeError(`bakeFontAsset: non-finite kern for (${left}, ${right}): ${kv}`);
        }
        if (kv !== 0) kernPairs.push([left, right, Math.fround(kv)]);
      }
    }
  }

  const derived = buildLineBreakProhibitIntervals();
  const prohibitStartIntervals = options.prohibitStartIntervals !== undefined && options.prohibitStartIntervals !== null
    ? options.prohibitStartIntervals
    : derived.start;
  const prohibitEndIntervals = options.prohibitEndIntervals !== undefined && options.prohibitEndIntervals !== null
    ? options.prohibitEndIntervals
    : derived.end;

  const explicitXHeight = options.xHeight !== undefined && options.xHeight !== null
    ? Number(options.xHeight)
    : null;
  if (explicitXHeight !== null && (!Number.isFinite(explicitXHeight) || explicitXHeight < 0)) {
    throw new RangeError(`bakeFontAsset: xHeight must be a non-negative finite number or null, got ${options.xHeight}`);
  }

  // FAF1 v2 stores font units + derived px. The shaper reports px directly.
  const ascenderUnits = metrics.ascenderUnits !== undefined && metrics.ascenderUnits !== null
    && Number.isFinite(Number(metrics.ascenderUnits))
    ? Math.abs(Math.fround(Number(metrics.ascenderUnits)))
    : pxToUnits(Math.fround(ascent), unitsPerEm, Math.fround(fontSizePx), 'ascent');
  const descenderUnitsRaw = metrics.descenderUnits !== undefined && metrics.descenderUnits !== null
    && Number.isFinite(Number(metrics.descenderUnits))
    ? Math.abs(Math.fround(Number(metrics.descenderUnits)))
    : pxToUnits(Math.fround(descent), unitsPerEm, Math.fround(fontSizePx), 'descent');
  const lineGapUnits = metrics.lineGapUnits !== undefined && metrics.lineGapUnits !== null
    && Number.isFinite(Number(metrics.lineGapUnits))
    ? Math.fround(Number(metrics.lineGapUnits))
    : pxToUnits(Math.fround(lineGap), unitsPerEm, Math.fround(fontSizePx), 'lineGap');
  const os2XHeightUnits = explicitXHeight !== null
    ? null
    : readSfntXHeightUnits(fontBytes, { faceIndex, unitsPerEm });
  const xHeightUnits = explicitXHeight !== null
    ? pxToUnits(Math.fround(explicitXHeight), unitsPerEm, Math.fround(fontSizePx), 'xHeight')
    : os2XHeightUnits;
  const xHeight = explicitXHeight !== null
    ? explicitXHeight
    : (os2XHeightUnits !== null
      ? Math.fround(Math.fround(os2XHeightUnits) * Math.fround(fontSizePx) / Math.fround(unitsPerEm))
      : null);
  const advancesUnits = advances.map((v, i) => pxToUnits(v, unitsPerEm, Math.fround(fontSizePx), `advance U+${codePoints[i].toString(16)}`));
  const kernPairsUnits = kernPairs.map(([l, r, v]) => [l, r, pxToUnits(v, unitsPerEm, Math.fround(fontSizePx), `kern (${l},${r})`)]);

  const hasExplicitCoverage = options.coverageIntervals !== undefined && options.coverageIntervals !== null;
  const coverageSource = explicitCoverageSource(coverageIntervals, uniqueProbes.length) === 0
    ? 0
    : (hasExplicitCoverage ? 2 : 1);

  const asset = {
    version: FAF1_BAKE_VERSION,
    unitsPerEm,
    fontSizePx: Math.fround(fontSizePx),
    ascenderUnits,
    descenderUnits: descenderUnitsRaw,
    lineGapUnits,
    xHeightUnits,
    metricAlgoVersion: FAF1_BAKE_METRIC_ALGO_VERSION,
    shapingFlags: 0,
    coverageSource,
    faceIndex,
    fontHash,
    codePoints: codePoints.slice(),
    advancesUnits,
    kernPairsUnits,
    ascent: Math.fround(ascent),
    descent: Math.fround(descent),
    lineGap: Math.fround(lineGap),
    xHeight,
    advances: advances.slice(),
    kernPairs: kernPairs.map((p) => p.slice()),
    coverageIntervals,
    prohibitStartIntervals,
    prohibitEndIntervals,
  };
  const bytes = encodeFontAsset(asset, { version: FAF1_BAKE_VERSION });
  const decoded = decodeFontAsset(bytes);
  const meta = {
    schema: 'audit.faf1-meta/v2',
    format: 'FAF1',
    version: FAF1_BAKE_VERSION,
    extension: '.faf1',
    faceIndex,
    fontSizePx: Math.fround(fontSizePx),
    unitsPerEm,
    fontHash,
    fontByteLength: fontBytes.byteLength,
    advanceCount: codePoints.length,
    codePointCount: codePoints.length,
    glyphCount: codePoints.length,
    hasXHeight: xHeightUnits !== null,
    includeKerning,
    kernScope: includeKerning ? kernScope : 'none',
    kernPoolSize: kernPool.length,
    kernQueries,
    kernPairCount: decoded.kernPairs.length,
    coverageIntervalCount: decoded.coverageIntervals.length,
    coverageProbedCount: uniqueProbes.length,
    prohibitStartIntervalCount: decoded.prohibitStartIntervals.length,
    prohibitEndIntervalCount: decoded.prohibitEndIntervals.length,
    byteLength: bytes.byteLength,
  };
  return { asset, bytes, meta };
}

export async function bakeFontAsset(options = {}) {
  return bakeFontAssetSync(options);
}

/**
 * Bake and write the `.faf1` file to an explicit output path. The path is
 * fully caller-controlled (never a reports/ default); parent directories are
 * created. Returns `{ asset, bytes, meta, outPath }`.
 */
export async function writeFontAsset(options = {}, outPath) {
  const target = outPath !== undefined && outPath !== null ? outPath : options.outPath;
  if (!target || typeof target !== 'string') {
    throw new TypeError('writeFontAsset requires an explicit outPath (or options.outPath); refusing to invent a default location');
  }
  const resolved = path.resolve(target);
  const { asset, bytes, meta } = await bakeFontAsset(options);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const stat = fs.existsSync(resolved) ? fs.lstatSync(resolved) : null;
  if (stat && stat.isSymbolicLink()) {
    throw new RangeError(`refusing to write through a symlink output file: ${resolved}`);
  }
  fs.writeFileSync(resolved, bytes);
  return { asset, bytes, meta, outPath: resolved };
}

export function parseBakeCliArgs(argv = process.argv.slice(2)) {
  const options = {};
  const takeValue = (i, flag) => {
    const arg = argv[i];
    const eq = arg.indexOf('=');
    if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
    return { value: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--font' || arg.startsWith('--font=')) {
      const { value, next } = takeValue(i, '--font');
      options.fontPath = path.resolve(value);
      i = next;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const { value, next } = takeValue(i, '--out');
      options.outPath = path.resolve(value);
      i = next;
    } else if (arg === '--wasm' || arg.startsWith('--wasm=')) {
      const { value, next } = takeValue(i, '--wasm');
      options.wasmPath = path.resolve(value);
      i = next;
    } else if (arg === '--face-index' || arg.startsWith('--face-index=')) {
      const { value, next } = takeValue(i, '--face-index');
      options.faceIndex = Number(value);
      i = next;
    } else if (arg === '--font-size' || arg.startsWith('--font-size=') || arg === '--font-size-px' || arg.startsWith('--font-size-px=')) {
      const { value, next } = takeValue(i, '--font-size');
      options.fontSizePx = Number(value);
      i = next;
    } else if (arg === '--codepoints' || arg.startsWith('--codepoints=')) {
      const { value, next } = takeValue(i, '--codepoints');
      options.codepointsSpec = value;
      i = next;
    } else if (arg === '--kern-scope' || arg.startsWith('--kern-scope=')) {
      const { value, next } = takeValue(i, '--kern-scope');
      options.kernScope = value;
      i = next;
    } else if (arg === '--kern-top-n' || arg.startsWith('--kern-top-n=')) {
      const { value, next } = takeValue(i, '--kern-top-n');
      options.kernTopN = Number(value);
      i = next;
    } else if (arg === '--no-kern') {
      options.includeKerning = false;
    } else if (arg === '--xheight' || arg.startsWith('--xheight=')) {
      const { value, next } = takeValue(i, '--xheight');
      options.xHeight = Number(value);
      i = next;
    } else {
      throw new Error(`unknown CLI argument: ${arg}`);
    }
  }
  return options;
}

export const FAF1_CLI_HELP = `Usage: node audit/tools/font-asset-bake/bake-font-asset.mjs --font <font.ttf|.otf> --out <path.faf1> [options]

Offline FontAsset (FAF1) baker: real face metrics, sparse codepoint advances
and kern pairs from the canonical createFontShaper wrapper (unified
crates/audit-core/dist/audit_core.wasm fs_* exports). Pure Node + WebAssembly
(never launches a browser). --out must be an explicit .faf1 file path (never a
reports/ default).

Options:
  --font <path>              Font file (.ttf/.otf; .ttc needs a supported faceIndex). Required.
  --out <path.faf1>          Output .faf1 file path. Required.
  --wasm <path>              Path to audit_core.wasm (default: crates/audit-core/dist/audit_core.wasm)
  --face-index <n>           Font face index (default 0)
  --font-size <px>           Font size in px (default 16)
  --codepoints <spec>        Code points / ranges, e.g. "0x20..0x7E,U+4E2D" (default: ASCII + CJK + kana sweep)
  --kern-scope <scope>       ascii-only | ascii+common | top-n | all | none (default: ascii+common)
  --kern-top-n <n>           Max leading sample code points in the kern pool (default: 512)
  --no-kern                  Disable kerning baking
  --xheight <px>             Explicit measured x-height px (overrides OS/2 sxHeight; default: OS/2 v2+ sxHeight font units, else null sentinel)
`;

export async function runBakeCli(argv = process.argv.slice(2)) {
  const cli = parseBakeCliArgs(argv);
  if (cli.help) return { help: true };
  if (!cli.fontPath) throw new Error('--font <path> is required (or pass --help)');
  if (!cli.outPath) throw new Error('--out <path.faf1> is required so generated files never land in unexpected repository directories');
  if (!fs.existsSync(cli.fontPath)) throw new Error(`--font file not found: ${cli.fontPath}`);
  const codePoints = cli.codepointsSpec !== undefined
    ? parseCodePointsSpec(cli.codepointsSpec)
    : undefined;
  const result = await writeFontAsset({
    fontPath: cli.fontPath,
    wasmPath: cli.wasmPath,
    faceIndex: cli.faceIndex !== undefined ? cli.faceIndex : 0,
    fontSizePx: cli.fontSizePx !== undefined ? cli.fontSizePx : 16,
    codePoints,
    kernScope: cli.kernScope !== undefined ? cli.kernScope : DEFAULT_FAF1_KERN_SCOPE,
    kernTopN: cli.kernTopN !== undefined ? cli.kernTopN : DEFAULT_FAF1_KERN_TOP_N,
    includeKerning: cli.includeKerning !== undefined ? cli.includeKerning : true,
    xHeight: cli.xHeight !== undefined ? cli.xHeight : null,
  }, cli.outPath);
  return { ...result, help: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runBakeCli(process.argv.slice(2)).then((res) => {
    if (res.help) {
      process.stdout.write(FAF1_CLI_HELP);
      return;
    }
    process.stdout.write(`${JSON.stringify({
      outPath: res.outPath,
      meta: res.meta,
    }, null, 2)}\n`);
  }).catch((err) => {
    process.stderr.write(`${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
