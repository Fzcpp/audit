/**
 * FAF1 FontAsset runtime binary codec (M1451 format, relocated to runtime
 * src in M1481) — pure JS, browser/wx-safe read-only runtime format.
 *
 * Canonical implementation lives here under src/ so runtime code can import
 * it without pulling a tools/ path into runtime bundles (INV-18: tools/ is
 * Node/offline only and must never enter a runtime package). The build-time
 * baker shares this exact codec via the thin re-export wrapper at
 * tools/font-asset-bake/font-asset-format.mjs, so build-time encoding and
 * runtime decoding stay byte-for-byte identical by construction.
 *
 * Zero node: imports, no TextEncoder/TextDecoder/Buffer: all I/O is
 * Uint8Array + DataView little-endian so the same codec runs in Node,
 * browsers and wx. Deterministic: encoding the same (normalized) asset
 * always yields the same bytes; decoding validates strictly and never
 * allocates from untrusted counts beyond the remaining byte length.
 *
 * Advance index semantics (honest constraint of the pinned shaper):
 * crates/audit-font-shaper exposes 14 fs_* exports keyed by code point
 * (fs_advance_of, fs_fill_advances, fs_kern_of) — there is NO glyph-id
 * or cmap lookup export. Advances are therefore stored as a sparse
 * codepoint table: codePoints[] (u32, strictly ascending) with parallel
 * advances[] (f32 px at fontSizePx). glyphCount is the count of baked
 * codepoint advance entries (== advanceCount), NOT the fonts numGlyphs.
 *
 * xHeight sentinel: the shaper has no xHeight export, so a baked asset
 * stores xHeight = 0 with the HAS_XHEIGHT flag clear. Decoding reports
 * xHeight: null in that case, so a missing xHeight is never confused
 * with a real measured 0 (flag set + value 0).
 *
 * Layout (all little-endian, sections in canonical order, no gaps):
 *   Header (128B):
 *     0  magic FAF1 (4B ASCII)
 *     4  version u32 (= 1)
 *     8  flags u32 (bit0 HAS_XHEIGHT, bit1 HAS_KERN, bit2 HAS_COVERAGE)
 *     12 headerBytes u32 (= 128)
 *     16 totalBytes u32 (== buffer byteLength)
 *     20 faceIndex u32
 *     24 unitsPerEm u32 (> 0)
 *     28 fontSizePx f32 (> 0; metrics/advances are px at this size)
 *     32 ascent f32 (>= 0, px magnitude)
 *     36 descent f32 (>= 0, px magnitude)
 *     40 lineGap f32 (px, may be any finite value)
 *     44 xHeight f32 (0 when HAS_XHEIGHT is clear)
 *     48 fontHash u32 (shaper FNV-1a32 of the font bytes)
 *     52 glyphCount u32 (== advanceCount; see semantics above)
 *     56 advanceMode u32 (= 1: sparse codepoint + parallel f32)
 *     60 advanceCount u32
 *     64 kernCount u32
 *     68 coverageIntervalCount u32
 *     72 prohibitStartIntervalCount u32
 *     76 prohibitEndIntervalCount u32
 *     80 codepointsOffset u32
 *     84 advancesOffset u32
 *     88 kernOffset u32
 *     92 coverageOffset u32
 *     96 prohibitStartOffset u32
 *     100 prohibitEndOffset u32
 *     104 checksum u32 (FNV-1a32 over payload bytes [128, totalBytes))
 *     108 reserved u32[5] (= 0)
 *   Sections (each 4-byte aligned; all strides are multiples of 4):
 *     codePoints: advanceCount * u32, strictly ascending
 *     advances:   advanceCount * f32, parallel to codePoints, finite >= 0
 *     kern:       kernCount * 16B records { left u32, right u32,
 *                   value f32 (px delta, != 0), reserved u32 (= 0) },
 *                   sorted strictly by (left, right)
 *     coverage / prohibitStart / prohibitEnd:
 *                   count * 8B { start u32, end u32 } inclusive ranges,
 *                   sorted, non-overlapping (start > previous end),
 *                   no range intersecting surrogates U+D800..U+DFFF
 *
 * Asset object shape (encode input / decode output):
 *   {
 *     unitsPerEm, fontSizePx, ascent, descent, lineGap,
 *     xHeight,            // number, or null/undefined when not measured
 *     faceIndex?,         // default 0
 *     fontHash?,          // default 0
 *     codePoints,         // array-like of code points
 *     advances,           // parallel array-like of px advances
 *     kernPairs?,         // [left, right, value] tuples or {left,right,value}
 *     coverageIntervals?, // {start,end} or [start,end]
 *     prohibitStartIntervals?, prohibitEndIntervals?,
 *   }
 * The encoder normalizes (sorts code points with their advances, sorts
 * kern pairs, merges overlapping/adjacent intervals); the decoder requires
 * the canonical normalized form and throws RangeError/TypeError on any
 * corruption (bad magic/version, truncated or over-long buffers, broken
 * checksum, unsorted/overlapping tables, non-finite metrics).
 *
 * FAF1 v2 (M140 codec; default since M159): same magic, 128B header size and
 * section order, but metrics and tables are stored in font units with an
 * explicit bake size and provenance metadata. Encoding routes by version:
 *   encodeFontAsset(asset)                  -> v2 (default; units-based input,
 *                                             see encodeFontAssetV2 requirements)
 *   encodeFontAsset(asset, { version: 1 })  -> v1 (legacy px layout, explicit)
 *   encodeFontAsset(asset, { version: 2 })  -> v2
 *   decodeFontAsset(bytes)                  -> accepts both v1 and v2 (D-3:
 *                                             v1 decode kept read-only compat
 *                                             for the migration window)
 * v2 header word map (little-endian; offsets 0..104 mirror v1):
 *   0 magic "FAF1"; 4 version u32 (=2); 8 flags u32 (same HAS_XHEIGHT/KERN/
 *     COVERAGE bits 1/2/4); 12 headerBytes u32 (=128); 16 totalBytes u32;
 *   20 faceIndex u32; 24 unitsPerEm u32 (>0); 28 fontSizePx f32 (>0);
 *   32 ascenderUnits f32 (>=0); 36 descenderUnits f32 (>=0 magnitude);
 *   40 lineGapUnits f32 (signed);
 *   44 xHeightUnits raw u32 bits: 0xFFFFFFFF explicit missing sentinel with
 *      HAS_XHEIGHT clear, else canonical finite f32 >= 0 with HAS_XHEIGHT set;
 *   48 fontHash u32; 52 glyphCount u32; 56 advanceMode u32 (=1);
 *   60 advanceCount u32; 64 kernCount u32; 68 coverageIntervalCount u32;
 *   72 prohibitStartIntervalCount u32; 76 prohibitEndIntervalCount u32;
 *   80 codePointsOffset; 84 advancesOffset; 88 kernOffset; 92 coverageOffset;
 *   96 prohibitStartOffset; 100 prohibitEndOffset (all u32);
 *   104 checksum u32: FNV-1a32 over the WHOLE buffer [0,totalBytes) with the
 *      four checksum bytes 104..107 fed as zero (covers header + payload);
 *   108 metricAlgoVersion u32 (>=1); 112 shapingFlags u32 (known mask 0xF:
 *      bit0 GPOS kern, bit1 legacy kern table, bit2 GSUB liga, bit3 GSUB
 *      contextual); 116 coverageSource u32 enum (0 none, 1 cmap-probe,
 *      2 explicit, 3 advance-table; 0 iff coverageCount == 0);
 *   120 reserved u32[2] (=0).
 * v2 sections store advancesUnits and kern valueUnits as f32 font units;
 * every f32 field must be canonical finite (negative zero rejected on decode).
 * Derived px use the fixed f32 op order
 *   mul = f32(f32(units) * f32(fontSizePx)); px = f32(mul / f32(unitsPerEm))
 * for ascender/descender/lineGap/xHeight/advances/kern values, and decoded v2
 * objects carry both units fields (ascenderUnits, descenderUnits, lineGapUnits,
 * xHeightUnits, advancesUnits, kernPairsUnits) and derived px compatibility
 * fields (ascent, descent, lineGap, xHeight, advances, kernPairs) for callers.
 */

export const FONT_ASSET_MAGIC = 'FAF1';
// Default encode version. Flipped from 1 to 2 in M159 (M149 N2/D): v2 is the
// default encode output; v1 remains reachable by explicit version: 1 (or
// asset.version === 1) and decodeFontAsset still accepts both v1 and v2.
export const FONT_ASSET_VERSION = 2;
export const FONT_ASSET_HEADER_BYTES = 128;
export const FONT_ASSET_FLAG_HAS_XHEIGHT = 1 << 0;
export const FONT_ASSET_FLAG_HAS_KERN = 1 << 1;
export const FONT_ASSET_FLAG_HAS_COVERAGE = 1 << 2;
export const FONT_ASSET_ADVANCE_MODE_CODEPOINT = 1;
export const FONT_ASSET_KERN_RECORD_BYTES = 16;
export const FONT_ASSET_INTERVAL_BYTES = 8;

const MAGIC_BYTES = [0x46, 0x41, 0x46, 0x31]; // "FAF1"
const KNOWN_FLAGS = FONT_ASSET_FLAG_HAS_XHEIGHT | FONT_ASSET_FLAG_HAS_KERN | FONT_ASSET_FLAG_HAS_COVERAGE;
const MAX_CODE_POINT = 0x10ffff;
const SURROGATE_START = 0xd800;
const SURROGATE_END = 0xdfff;

const FONT_ASSET_V1_VERSION = 1;
const FONT_ASSET_V2_VERSION = 2;
const FONT_ASSET_V2_XHEIGHT_SENTINEL = 0xffffffff;
const FONT_ASSET_V2_METRIC_ALGO_VERSION = 1;
const FONT_ASSET_V2_SHAPING_FLAG_GPOS_KERN = 1 << 0;
const FONT_ASSET_V2_SHAPING_FLAG_KERN_TABLE = 1 << 1;
const FONT_ASSET_V2_SHAPING_FLAG_GSUB_LIGA = 1 << 2;
const FONT_ASSET_V2_SHAPING_FLAG_GSUB_CONTEXTUAL = 1 << 3;
const FONT_ASSET_V2_KNOWN_SHAPING_FLAGS = 0xf;
const FONT_ASSET_V2_COVERAGE_SOURCE_NONE = 0;
const FONT_ASSET_V2_COVERAGE_SOURCE_CMAP_PROBE = 1;
const FONT_ASSET_V2_COVERAGE_SOURCE_EXPLICIT = 2;
const FONT_ASSET_V2_COVERAGE_SOURCE_ADVANCE_TABLE = 3;
const FONT_ASSET_V2_MAX_COVERAGE_SOURCE = FONT_ASSET_V2_COVERAGE_SOURCE_ADVANCE_TABLE;
const FONT_ASSET_V2_CHECKSUM_OFFSET = 104;
const FONT_ASSET_V2_METRIC_ALGO_VERSION_OFFSET = 108;
const FONT_ASSET_V2_SHAPING_FLAGS_OFFSET = 112;
const FONT_ASSET_V2_COVERAGE_SOURCE_OFFSET = 116;
const FONT_ASSET_V2_RESERVED_OFFSET = 120;

export function fnv1a32Bytes(bytes, start = 0, end = bytes.length) {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function assertU32(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} must be a u32 integer, got ${value}`);
  }
  return value >>> 0;
}

function assertCodePoint(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CODE_POINT) {
    throw new RangeError(`${label} must be an integer code point in [0, 0x10FFFF], got ${value}`);
  }
  if (value >= SURROGATE_START && value <= SURROGATE_END) {
    throw new RangeError(`${label}: surrogate code point U+${value.toString(16).toUpperCase()} is not a valid character`);
  }
  return value;
}

function finiteF32(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number, got ${typeof value} ${String(value)}`);
  }
  const f = Math.fround(value);
  if (!Number.isFinite(f)) {
    throw new RangeError(`${label} overflows f32: ${value}`);
  }
  return f === 0 ? 0 : f;
}

function toByteView(input, label) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`${label} must be a Uint8Array or ArrayBuffer`);
}

function normalizeArcPairs(cpsSource, advSource, advLabel, missingMessage, mismatchMessage) {
  if (cpsSource == null || advSource == null
    || typeof cpsSource.length !== 'number' || typeof advSource.length !== 'number') {
    throw new TypeError(missingMessage);
  }
  if (cpsSource.length !== advSource.length) {
    throw new RangeError(mismatchMessage(cpsSource.length, advSource.length));
  }
  const pairs = [];
  for (let i = 0; i < cpsSource.length; i += 1) {
    const cp = assertCodePoint(Number(cpsSource[i]), `codePoints[${i}]`);
    const adv = finiteF32(Number(advSource[i]), `${advLabel}[${i}]`);
    if (adv < 0) throw new RangeError(`${advLabel}[${i}] must be >= 0, got ${adv}`);
    pairs.push([cp, adv]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < pairs.length; i += 1) {
    if (pairs[i][0] === pairs[i - 1][0]) {
      throw new RangeError(`duplicate codePoint ${pairs[i][0]} in advances input`);
    }
  }
  return pairs;
}

function normalizeArcInput(data) {
  return normalizeArcPairs(
    data.codePoints,
    data.advances,
    'advances',
    'encodeFontAsset requires parallel codePoints and advances array-likes',
    (cpsLen, advLen) => `codePoints length ${cpsLen} != advances length ${advLen}`,
  );
}

function normalizeArcUnitsInput(data) {
  return normalizeArcPairs(
    data.codePoints,
    data.advancesUnits,
    'advancesUnits',
    'FAF1 v2 encode requires parallel codePoints and advancesUnits array-likes',
    (cpsLen, advLen) => `codePoints length ${cpsLen} != advancesUnits length ${advLen}`,
  );
}

function normalizeKernInput(source, sourceLabel = 'kernPairs') {
  if (source == null) return [];
  if (typeof source === 'string' || typeof source[Symbol.iterator] !== 'function') {
    throw new TypeError(`${sourceLabel} must be an iterable of [leftCp, rightCp, value] tuples or {left,right,value} objects`);
  }
  const byKey = new Map();
  for (const item of source) {
    let lRaw; let rRaw; let vRaw;
    if (Array.isArray(item) || ArrayBuffer.isView(item)) {
      if (item.length < 3) throw new RangeError(`${sourceLabel} tuples must be [leftCp, rightCp, value]`);
      [lRaw, rRaw, vRaw] = item;
    } else if (item && typeof item === 'object') {
      lRaw = item.leftCp !== undefined ? item.leftCp : item.left;
      rRaw = item.rightCp !== undefined ? item.rightCp : item.right;
      vRaw = item.value !== undefined ? item.value : (item.kern !== undefined ? item.kern : item.adjust);
    } else {
      throw new TypeError(`unsupported ${sourceLabel} item`);
    }
    const l = assertCodePoint(Number(lRaw), `${sourceLabel} leftCp`);
    const r = assertCodePoint(Number(rRaw), `${sourceLabel} rightCp`);
    const v = finiteF32(Number(vRaw), `${sourceLabel}(${l},${r})`);
    if (v === 0) continue; // zero kern is the implicit default; never stored
    const key = l * 0x110000 + r;
    if (byKey.has(key)) throw new RangeError(`duplicate ${sourceLabel} pair (${l}, ${r})`);
    byKey.set(key, [l, r, v]);
  }
  return Array.from(byKey.values()).sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
}

function normalizeIntervals(source, label) {
  if (source == null) return [];
  if (typeof source[Symbol.iterator] !== 'function') {
    throw new TypeError(`${label} must be an iterable of {start,end} or [start,end]`);
  }
  const raw = [];
  let idx = 0;
  for (const item of source) {
    let sRaw; let eRaw;
    if (Array.isArray(item) || ArrayBuffer.isView(item)) {
      if (item.length < 2) throw new RangeError(`${label}[${idx}] tuple must be [start, end]`);
      [sRaw, eRaw] = item;
    } else if (item && typeof item === 'object') {
      sRaw = item.start;
      eRaw = item.end;
    } else {
      throw new TypeError(`unsupported ${label} item at ${idx}`);
    }
    const start = assertCodePoint(Number(sRaw), `${label}[${idx}].start`);
    const end = assertCodePoint(Number(eRaw), `${label}[${idx}].end`);
    if (end < start) throw new RangeError(`${label}[${idx}]: end ${end} < start ${start}`);
    if (start <= SURROGATE_END && end >= SURROGATE_START) {
      throw new RangeError(`${label}[${idx}]: range U+${start.toString(16)}..U+${end.toString(16)} intersects surrogates`);
    }
    raw.push({ start, end });
    idx += 1;
  }
  raw.sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const merged = [];
  for (const iv of raw) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end + 1) {
      if (iv.end > last.end) last.end = iv.end;
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  return merged;
}

function resolveEncodeVersion(asset, options) {
  if (options !== undefined && options !== null) {
    if (typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('encodeFontAsset options must be a plain object when provided');
    }
    for (const key of Object.keys(options)) {
      if (key !== 'version') throw new TypeError(`encodeFontAsset: unsupported option "${key}"`);
    }
  }
  const optionVersion = options && options.version !== undefined ? options.version : undefined;
  if (optionVersion !== undefined && optionVersion !== FONT_ASSET_V1_VERSION && optionVersion !== FONT_ASSET_V2_VERSION) {
    throw new RangeError(`unsupported FAF1 encode version ${String(optionVersion)} (expected 1 or 2)`);
  }
  const assetIsObject = asset !== null && typeof asset === 'object';
  const assetVersion = assetIsObject && asset.version !== undefined ? asset.version : undefined;
  if (assetVersion !== undefined && assetVersion !== FONT_ASSET_V1_VERSION && assetVersion !== FONT_ASSET_V2_VERSION) {
    throw new RangeError(`unsupported FAF1 asset.version ${String(assetVersion)} (expected 1 or 2)`);
  }
  if (optionVersion !== undefined && assetVersion !== undefined && optionVersion !== assetVersion) {
    throw new RangeError(`encodeFontAsset version conflict: options.version ${optionVersion} != asset.version ${assetVersion}`);
  }
  if (optionVersion !== undefined) return optionVersion;
  return assetVersion !== undefined ? assetVersion : FONT_ASSET_VERSION;
}

export function encodeFontAsset(asset, options) {
  const version = resolveEncodeVersion(asset, options);
  if (version === FONT_ASSET_V2_VERSION) return encodeFontAssetV2(asset);
  return encodeFontAssetV1(asset);
}

function encodeFontAssetV1(asset) {
  if (asset == null || typeof asset !== 'object') {
    throw new TypeError('encodeFontAsset input must be an object');
  }
  const pairs = normalizeArcInput(asset);
  const kern = normalizeKernInput(asset.kernPairs);
  const coverage = normalizeIntervals(asset.coverageIntervals, 'coverageIntervals');
  const prohibitStart = normalizeIntervals(asset.prohibitStartIntervals, 'prohibitStartIntervals');
  const prohibitEnd = normalizeIntervals(asset.prohibitEndIntervals, 'prohibitEndIntervals');

  const unitsPerEm = assertU32(asset.unitsPerEm, 'unitsPerEm');
  if (unitsPerEm === 0) throw new RangeError('unitsPerEm must be > 0');
  const fontSizePx = finiteF32(Number(asset.fontSizePx !== undefined ? asset.fontSizePx : 16), 'fontSizePx');
  if (fontSizePx <= 0) throw new RangeError(`fontSizePx must be > 0, got ${fontSizePx}`);
  const ascent = finiteF32(Number(asset.ascent !== undefined ? asset.ascent : 0), 'ascent');
  if (ascent < 0) throw new RangeError(`ascent must be >= 0, got ${ascent}`);
  const descent = finiteF32(Number(asset.descent !== undefined ? asset.descent : 0), 'descent');
  if (descent < 0) throw new RangeError(`descent must be >= 0, got ${descent}`);
  const lineGap = finiteF32(Number(asset.lineGap !== undefined ? asset.lineGap : 0), 'lineGap');
  const hasXHeight = asset.xHeight !== undefined && asset.xHeight !== null;
  const xHeight = hasXHeight ? finiteF32(Number(asset.xHeight), 'xHeight') : 0;
  if (hasXHeight && xHeight < 0) throw new RangeError(`xHeight must be >= 0, got ${xHeight}`);
  const faceIndex = assertU32(asset.faceIndex !== undefined ? asset.faceIndex : 0, 'faceIndex');
  const fontHash = assertU32(asset.fontHash !== undefined ? asset.fontHash : 0, 'fontHash');

  const n = pairs.length;
  const k = kern.length;
  const flags = (hasXHeight ? FONT_ASSET_FLAG_HAS_XHEIGHT : 0)
    | (k > 0 ? FONT_ASSET_FLAG_HAS_KERN : 0)
    | (coverage.length > 0 ? FONT_ASSET_FLAG_HAS_COVERAGE : 0);

  const codepointsOffset = FONT_ASSET_HEADER_BYTES;
  const advancesOffset = codepointsOffset + 4 * n;
  const kernOffset = advancesOffset + 4 * n;
  const coverageOffset = kernOffset + FONT_ASSET_KERN_RECORD_BYTES * k;
  const prohibitStartOffset = coverageOffset + FONT_ASSET_INTERVAL_BYTES * coverage.length;
  const prohibitEndOffset = prohibitStartOffset + FONT_ASSET_INTERVAL_BYTES * prohibitStart.length;
  const totalBytes = prohibitEndOffset + FONT_ASSET_INTERVAL_BYTES * prohibitEnd.length;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(MAGIC_BYTES, 0);
  dv.setUint32(4, FONT_ASSET_V1_VERSION, true);
  dv.setUint32(8, flags, true);
  dv.setUint32(12, FONT_ASSET_HEADER_BYTES, true);
  dv.setUint32(16, totalBytes, true);
  dv.setUint32(20, faceIndex, true);
  dv.setUint32(24, unitsPerEm, true);
  dv.setFloat32(28, fontSizePx, true);
  dv.setFloat32(32, ascent, true);
  dv.setFloat32(36, descent, true);
  dv.setFloat32(40, lineGap, true);
  dv.setFloat32(44, xHeight, true);
  dv.setUint32(48, fontHash, true);
  dv.setUint32(52, n, true);
  dv.setUint32(56, FONT_ASSET_ADVANCE_MODE_CODEPOINT, true);
  dv.setUint32(60, n, true);
  dv.setUint32(64, k, true);
  dv.setUint32(68, coverage.length, true);
  dv.setUint32(72, prohibitStart.length, true);
  dv.setUint32(76, prohibitEnd.length, true);
  dv.setUint32(80, codepointsOffset, true);
  dv.setUint32(84, advancesOffset, true);
  dv.setUint32(88, kernOffset, true);
  dv.setUint32(92, coverageOffset, true);
  dv.setUint32(96, prohibitStartOffset, true);
  dv.setUint32(100, prohibitEndOffset, true);
  dv.setUint32(104, 0, true);
  for (let i = 108; i < FONT_ASSET_HEADER_BYTES; i += 4) dv.setUint32(i, 0, true);

  for (let i = 0; i < n; i += 1) {
    dv.setUint32(codepointsOffset + i * 4, pairs[i][0], true);
    dv.setFloat32(advancesOffset + i * 4, pairs[i][1], true);
  }
  for (let i = 0; i < k; i += 1) {
    const off = kernOffset + i * FONT_ASSET_KERN_RECORD_BYTES;
    dv.setUint32(off, kern[i][0], true);
    dv.setUint32(off + 4, kern[i][1], true);
    dv.setFloat32(off + 8, kern[i][2], true);
    dv.setUint32(off + 12, 0, true);
  }
  const writeIntervals = (intervals, offset) => {
    for (let i = 0; i < intervals.length; i += 1) {
      dv.setUint32(offset + i * 8, intervals[i].start, true);
      dv.setUint32(offset + i * 8 + 4, intervals[i].end, true);
    }
  };
  writeIntervals(coverage, coverageOffset);
  writeIntervals(prohibitStart, prohibitStartOffset);
  writeIntervals(prohibitEnd, prohibitEndOffset);

  const checksum = fnv1a32Bytes(out, FONT_ASSET_HEADER_BYTES, totalBytes);
  dv.setUint32(104, checksum, true);
  return out;
}

function f32UnitsToPx(units, fontSizePx, unitsPerEm, label) {
  const scaled = Math.fround(Math.fround(units) * Math.fround(fontSizePx));
  const px = Math.fround(scaled / Math.fround(unitsPerEm));
  if (!Number.isFinite(px)) {
    throw new RangeError(
      `${label} overflows f32 when scaled to px (units ${units}, fontSizePx ${fontSizePx}, unitsPerEm ${unitsPerEm})`,
    );
  }
  return px === 0 ? 0 : px;
}

function fnv1a32V2Checksum(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const byte = i >= FONT_ASSET_V2_CHECKSUM_OFFSET && i < FONT_ASSET_V2_CHECKSUM_OFFSET + 4 ? 0 : bytes[i];
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function readCanonicalF32(dv, offset, label) {
  const bits = dv.getUint32(offset, true);
  if (bits === 0x80000000) {
    throw new RangeError(`${label} uses non-canonical negative zero`);
  }
  const value = dv.getFloat32(offset, true);
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label} must be finite, got ${value}`);
  }
  return value === 0 ? 0 : value;
}

function encodeFontAssetV2(asset) {
  if (asset == null || typeof asset !== 'object') {
    throw new TypeError('encodeFontAsset input must be an object');
  }
  const pairs = normalizeArcUnitsInput(asset);
  const kern = normalizeKernInput(asset.kernPairsUnits, 'kernPairsUnits');
  const coverage = normalizeIntervals(asset.coverageIntervals, 'coverageIntervals');
  const prohibitStart = normalizeIntervals(asset.prohibitStartIntervals, 'prohibitStartIntervals');
  const prohibitEnd = normalizeIntervals(asset.prohibitEndIntervals, 'prohibitEndIntervals');

  const unitsPerEm = assertU32(asset.unitsPerEm, 'unitsPerEm');
  if (unitsPerEm === 0) throw new RangeError('FAF1 v2 unitsPerEm must be > 0');
  if (asset.fontSizePx === undefined) {
    throw new TypeError('FAF1 v2 encode requires an explicit fontSizePx bake size');
  }
  const fontSizePx = finiteF32(Number(asset.fontSizePx), 'fontSizePx');
  if (fontSizePx <= 0) throw new RangeError(`FAF1 v2 fontSizePx must be > 0, got ${fontSizePx}`);
  if (asset.ascenderUnits === undefined) {
    throw new TypeError('FAF1 v2 encode requires ascenderUnits (font units)');
  }
  const ascenderUnits = finiteF32(Number(asset.ascenderUnits), 'ascenderUnits');
  if (ascenderUnits < 0) throw new RangeError(`FAF1 v2 ascenderUnits must be >= 0, got ${ascenderUnits}`);
  if (asset.descenderUnits === undefined) {
    throw new TypeError('FAF1 v2 encode requires descenderUnits (font units magnitude)');
  }
  const descenderUnits = finiteF32(Number(asset.descenderUnits), 'descenderUnits');
  if (descenderUnits < 0) throw new RangeError(`FAF1 v2 descenderUnits must be >= 0, got ${descenderUnits}`);
  if (asset.lineGapUnits === undefined) {
    throw new TypeError('FAF1 v2 encode requires lineGapUnits (font units)');
  }
  const lineGapUnits = finiteF32(Number(asset.lineGapUnits), 'lineGapUnits');
  const hasXHeight = asset.xHeightUnits !== undefined && asset.xHeightUnits !== null;
  let xHeightUnits = 0;
  if (hasXHeight) {
    xHeightUnits = finiteF32(Number(asset.xHeightUnits), 'xHeightUnits');
    if (xHeightUnits < 0) throw new RangeError(`FAF1 v2 xHeightUnits must be >= 0, got ${xHeightUnits}`);
  }
  const faceIndex = assertU32(asset.faceIndex !== undefined ? asset.faceIndex : 0, 'faceIndex');
  const fontHash = assertU32(asset.fontHash !== undefined ? asset.fontHash : 0, 'fontHash');
  const metricAlgoVersion = assertU32(
    asset.metricAlgoVersion !== undefined ? asset.metricAlgoVersion : FONT_ASSET_V2_METRIC_ALGO_VERSION,
    'metricAlgoVersion',
  );
  if (metricAlgoVersion === 0) throw new RangeError('FAF1 v2 metricAlgoVersion must be >= 1');
  const shapingFlags = assertU32(asset.shapingFlags !== undefined ? asset.shapingFlags : 0, 'shapingFlags');
  if (((shapingFlags & ~FONT_ASSET_V2_KNOWN_SHAPING_FLAGS) >>> 0) !== 0) {
    throw new RangeError(`FAF1 v2 unknown shapingFlags bits set: 0x${shapingFlags.toString(16)}`);
  }
  const hasCoverage = coverage.length > 0;
  let coverageSource = hasCoverage
    ? FONT_ASSET_V2_COVERAGE_SOURCE_EXPLICIT
    : FONT_ASSET_V2_COVERAGE_SOURCE_NONE;
  if (asset.coverageSource !== undefined) {
    coverageSource = assertU32(asset.coverageSource, 'coverageSource');
    if (coverageSource > FONT_ASSET_V2_MAX_COVERAGE_SOURCE) {
      throw new RangeError(`unsupported FAF1 v2 coverageSource ${coverageSource}`);
    }
    if (hasCoverage !== (coverageSource !== FONT_ASSET_V2_COVERAGE_SOURCE_NONE)) {
      throw new RangeError('FAF1 v2 coverageSource inconsistent with coverageIntervals presence');
    }
  }

  // Reject any unit value whose deterministic f32 px derivation would overflow,
  // matching the decoder so every encoded asset decodes cleanly.
  f32UnitsToPx(ascenderUnits, fontSizePx, unitsPerEm, 'ascenderUnits');
  f32UnitsToPx(descenderUnits, fontSizePx, unitsPerEm, 'descenderUnits');
  f32UnitsToPx(lineGapUnits, fontSizePx, unitsPerEm, 'lineGapUnits');
  if (hasXHeight) f32UnitsToPx(xHeightUnits, fontSizePx, unitsPerEm, 'xHeightUnits');
  for (let i = 0; i < pairs.length; i += 1) {
    f32UnitsToPx(pairs[i][1], fontSizePx, unitsPerEm, `advancesUnits[${i}]`);
  }
  for (let i = 0; i < kern.length; i += 1) {
    f32UnitsToPx(kern[i][2], fontSizePx, unitsPerEm, `kernPairsUnits[${i}]`);
  }

  const n = pairs.length;
  const k = kern.length;
  const flags = (hasXHeight ? FONT_ASSET_FLAG_HAS_XHEIGHT : 0)
    | (k > 0 ? FONT_ASSET_FLAG_HAS_KERN : 0)
    | (hasCoverage ? FONT_ASSET_FLAG_HAS_COVERAGE : 0);

  const codepointsOffset = FONT_ASSET_HEADER_BYTES;
  const advancesOffset = codepointsOffset + 4 * n;
  const kernOffset = advancesOffset + 4 * n;
  const coverageOffset = kernOffset + FONT_ASSET_KERN_RECORD_BYTES * k;
  const prohibitStartOffset = coverageOffset + FONT_ASSET_INTERVAL_BYTES * coverage.length;
  const prohibitEndOffset = prohibitStartOffset + FONT_ASSET_INTERVAL_BYTES * prohibitStart.length;
  const totalBytes = prohibitEndOffset + FONT_ASSET_INTERVAL_BYTES * prohibitEnd.length;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(MAGIC_BYTES, 0);
  dv.setUint32(4, FONT_ASSET_V2_VERSION, true);
  dv.setUint32(8, flags, true);
  dv.setUint32(12, FONT_ASSET_HEADER_BYTES, true);
  dv.setUint32(16, totalBytes, true);
  dv.setUint32(20, faceIndex, true);
  dv.setUint32(24, unitsPerEm, true);
  dv.setFloat32(28, fontSizePx, true);
  dv.setFloat32(32, ascenderUnits, true);
  dv.setFloat32(36, descenderUnits, true);
  dv.setFloat32(40, lineGapUnits, true);
  if (hasXHeight) dv.setFloat32(44, xHeightUnits, true);
  else dv.setUint32(44, FONT_ASSET_V2_XHEIGHT_SENTINEL, true);
  dv.setUint32(48, fontHash, true);
  dv.setUint32(52, n, true);
  dv.setUint32(56, FONT_ASSET_ADVANCE_MODE_CODEPOINT, true);
  dv.setUint32(60, n, true);
  dv.setUint32(64, k, true);
  dv.setUint32(68, coverage.length, true);
  dv.setUint32(72, prohibitStart.length, true);
  dv.setUint32(76, prohibitEnd.length, true);
  dv.setUint32(80, codepointsOffset, true);
  dv.setUint32(84, advancesOffset, true);
  dv.setUint32(88, kernOffset, true);
  dv.setUint32(92, coverageOffset, true);
  dv.setUint32(96, prohibitStartOffset, true);
  dv.setUint32(100, prohibitEndOffset, true);
  dv.setUint32(FONT_ASSET_V2_CHECKSUM_OFFSET, 0, true);
  dv.setUint32(FONT_ASSET_V2_METRIC_ALGO_VERSION_OFFSET, metricAlgoVersion, true);
  dv.setUint32(FONT_ASSET_V2_SHAPING_FLAGS_OFFSET, shapingFlags, true);
  dv.setUint32(FONT_ASSET_V2_COVERAGE_SOURCE_OFFSET, coverageSource, true);
  dv.setUint32(FONT_ASSET_V2_RESERVED_OFFSET, 0, true);
  dv.setUint32(FONT_ASSET_V2_RESERVED_OFFSET + 4, 0, true);

  for (let i = 0; i < n; i += 1) {
    dv.setUint32(codepointsOffset + i * 4, pairs[i][0], true);
    dv.setFloat32(advancesOffset + i * 4, pairs[i][1], true);
  }
  for (let i = 0; i < k; i += 1) {
    const off = kernOffset + i * FONT_ASSET_KERN_RECORD_BYTES;
    dv.setUint32(off, kern[i][0], true);
    dv.setUint32(off + 4, kern[i][1], true);
    dv.setFloat32(off + 8, kern[i][2], true);
    dv.setUint32(off + 12, 0, true);
  }
  const writeIntervals = (intervals, offset) => {
    for (let i = 0; i < intervals.length; i += 1) {
      dv.setUint32(offset + i * 8, intervals[i].start, true);
      dv.setUint32(offset + i * 8 + 4, intervals[i].end, true);
    }
  };
  writeIntervals(coverage, coverageOffset);
  writeIntervals(prohibitStart, prohibitStartOffset);
  writeIntervals(prohibitEnd, prohibitEndOffset);

  const checksum = fnv1a32V2Checksum(out);
  dv.setUint32(FONT_ASSET_V2_CHECKSUM_OFFSET, checksum, true);
  return out;
}

function readF32Finite(dv, offset, label) {
  const v = dv.getFloat32(offset, true);
  if (!Number.isFinite(v)) throw new RangeError(`${label} must be finite, got ${v}`);
  return v === 0 ? 0 : v;
}

function assertSection(offset, need, limit, label) {
  if (!Number.isSafeInteger(need) || offset < FONT_ASSET_HEADER_BYTES || offset + need > limit || offset + need < offset) {
    throw new RangeError(`${label} section [${offset}, ${offset + need}) exceeds buffer length ${limit}`);
  }
}

function readIntervals(dv, offset, count, label, rejectAdjacent = false) {
  const intervals = new Array(count);
  let prevEnd = -1;
  let o = offset;
  for (let i = 0; i < count; i += 1) {
    const start = dv.getUint32(o, true);
    const end = dv.getUint32(o + 4, true);
    if (start > MAX_CODE_POINT || end > MAX_CODE_POINT) {
      throw new RangeError(`${label}[${i}]: code point out of range (${start}..${end})`);
    }
    if (end < start) throw new RangeError(`${label}[${i}]: end ${end} < start ${start}`);
    if (start <= prevEnd) {
      throw new RangeError(`${label}[${i}]: intervals must be sorted and non-overlapping (start ${start} <= previous end ${prevEnd})`);
    }
    if (rejectAdjacent && start === prevEnd + 1) {
      throw new RangeError(`${label}[${i}]: adjacent intervals must be merged into canonical form (start ${start} == previous end ${prevEnd} + 1)`);
    }
    if (start <= SURROGATE_END && end >= SURROGATE_START) {
      throw new RangeError(`${label}[${i}]: range intersects surrogates U+D800..U+DFFF`);
    }
    intervals[i] = { start, end };
    prevEnd = end;
    o += FONT_ASSET_INTERVAL_BYTES;
  }
  return intervals;
}

export function decodeFontAsset(input) {
  const bytes = toByteView(input, 'bytes');
  if (bytes.byteLength < FONT_ASSET_HEADER_BYTES) {
    throw new RangeError(`FAF1 buffer too short: ${bytes.byteLength} bytes < ${FONT_ASSET_HEADER_BYTES} byte header`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== MAGIC_BYTES[0] || bytes[1] !== MAGIC_BYTES[1] || bytes[2] !== MAGIC_BYTES[2] || bytes[3] !== MAGIC_BYTES[3]) {
    throw new TypeError('invalid FAF1 magic (expected "FAF1")');
  }
  const version = dv.getUint32(4, true);
  if (version === FONT_ASSET_V1_VERSION) return decodeFontAssetV1(bytes, dv);
  if (version === FONT_ASSET_V2_VERSION) return decodeFontAssetV2(bytes, dv);
  throw new RangeError(`unsupported FAF1 version ${version} (expected 1 or 2)`);
}

function decodeFontAssetV1(bytes, dv) {
  const headerBytes = dv.getUint32(12, true);
  if (headerBytes !== FONT_ASSET_HEADER_BYTES) {
    throw new RangeError(`unsupported FAF1 header size ${headerBytes} (expected ${FONT_ASSET_HEADER_BYTES})`);
  }
  const totalBytes = dv.getUint32(16, true);
  if (totalBytes !== bytes.byteLength) {
    throw new RangeError(`FAF1 totalBytes ${totalBytes} != buffer byteLength ${bytes.byteLength} (truncated or over-long buffer)`);
  }
  const storedChecksum = dv.getUint32(104, true);
  const computedChecksum = fnv1a32Bytes(bytes, FONT_ASSET_HEADER_BYTES, totalBytes);
  if (storedChecksum !== computedChecksum) {
    throw new RangeError(`FAF1 checksum mismatch (stored 0x${storedChecksum.toString(16)}, computed 0x${computedChecksum.toString(16)})`);
  }

  const flags = dv.getUint32(8, true);
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new RangeError(`FAF1 unknown flag bits set: 0x${flags.toString(16)}`);
  }
  const faceIndex = dv.getUint32(20, true);
  const unitsPerEm = dv.getUint32(24, true);
  if (unitsPerEm === 0) throw new RangeError('FAF1 unitsPerEm must be > 0');
  const fontSizePx = readF32Finite(dv, 28, 'fontSizePx');
  if (fontSizePx <= 0) throw new RangeError(`FAF1 fontSizePx must be > 0, got ${fontSizePx}`);
  const ascent = readF32Finite(dv, 32, 'ascent');
  if (ascent < 0) throw new RangeError(`FAF1 ascent must be >= 0, got ${ascent}`);
  const descent = readF32Finite(dv, 36, 'descent');
  if (descent < 0) throw new RangeError(`FAF1 descent must be >= 0, got ${descent}`);
  const lineGap = readF32Finite(dv, 40, 'lineGap');
  const hasXHeight = (flags & FONT_ASSET_FLAG_HAS_XHEIGHT) !== 0;
  const xHeightStored = readF32Finite(dv, 44, 'xHeight');
  if (!hasXHeight && xHeightStored !== 0) {
    throw new RangeError('FAF1 xHeight must be 0 when HAS_XHEIGHT is clear (missing xHeight sentinel)');
  }
  if (hasXHeight && xHeightStored < 0) {
    throw new RangeError(`FAF1 xHeight must be >= 0, got ${xHeightStored}`);
  }
  const fontHash = dv.getUint32(48, true);
  const glyphCount = dv.getUint32(52, true);
  const advanceMode = dv.getUint32(56, true);
  if (advanceMode !== FONT_ASSET_ADVANCE_MODE_CODEPOINT) {
    throw new RangeError(`unsupported FAF1 advance mode ${advanceMode}`);
  }
  const advanceCount = dv.getUint32(60, true);
  if (glyphCount !== advanceCount) {
    throw new RangeError(`FAF1 glyphCount ${glyphCount} != advanceCount ${advanceCount}`);
  }
  const kernCount = dv.getUint32(64, true);
  const coverageCount = dv.getUint32(68, true);
  const prohibitStartCount = dv.getUint32(72, true);
  const prohibitEndCount = dv.getUint32(76, true);
  if (((flags & FONT_ASSET_FLAG_HAS_KERN) !== 0) !== (kernCount > 0)) {
    throw new RangeError('FAF1 HAS_KERN flag inconsistent with kernCount');
  }
  if (((flags & FONT_ASSET_FLAG_HAS_COVERAGE) !== 0) !== (coverageCount > 0)) {
    throw new RangeError('FAF1 HAS_COVERAGE flag inconsistent with coverageIntervalCount');
  }

  // Canonical section layout, validated against the actual buffer length
  // BEFORE any count-sized allocation happens.
  const codepointsOffset = dv.getUint32(80, true);
  const advancesOffset = dv.getUint32(84, true);
  const kernOffset = dv.getUint32(88, true);
  const coverageOffset = dv.getUint32(92, true);
  const prohibitStartOffset = dv.getUint32(96, true);
  const prohibitEndOffset = dv.getUint32(100, true);

  const expectedCodepoints = FONT_ASSET_HEADER_BYTES;
  const expectedAdvances = expectedCodepoints + 4 * advanceCount;
  const expectedKern = expectedAdvances + 4 * advanceCount;
  const expectedCoverage = expectedKern + FONT_ASSET_KERN_RECORD_BYTES * kernCount;
  const expectedProhibitStart = expectedCoverage + FONT_ASSET_INTERVAL_BYTES * coverageCount;
  const expectedProhibitEnd = expectedProhibitStart + FONT_ASSET_INTERVAL_BYTES * prohibitStartCount;
  const expectedTotal = expectedProhibitEnd + FONT_ASSET_INTERVAL_BYTES * prohibitEndCount;
  if (codepointsOffset !== expectedCodepoints || advancesOffset !== expectedAdvances
    || kernOffset !== expectedKern || coverageOffset !== expectedCoverage
    || prohibitStartOffset !== expectedProhibitStart || prohibitEndOffset !== expectedProhibitEnd
    || totalBytes !== expectedTotal) {
    throw new RangeError('FAF1 section offsets/counts do not match the canonical layout for this buffer length');
  }
  assertSection(codepointsOffset, 4 * advanceCount, totalBytes, 'codePoints');
  assertSection(advancesOffset, 4 * advanceCount, totalBytes, 'advances');
  assertSection(kernOffset, FONT_ASSET_KERN_RECORD_BYTES * kernCount, totalBytes, 'kern');
  assertSection(coverageOffset, FONT_ASSET_INTERVAL_BYTES * coverageCount, totalBytes, 'coverage');
  assertSection(prohibitStartOffset, FONT_ASSET_INTERVAL_BYTES * prohibitStartCount, totalBytes, 'prohibitStart');
  assertSection(prohibitEndOffset, FONT_ASSET_INTERVAL_BYTES * prohibitEndCount, totalBytes, 'prohibitEnd');

  const codePoints = new Array(advanceCount);
  let prevCp = -1;
  let cpOffset = codepointsOffset;
  for (let i = 0; i < advanceCount; i += 1) {
    const cp = dv.getUint32(cpOffset, true);
    if (cp > MAX_CODE_POINT) throw new RangeError(`codePoints[${i}] out of range: ${cp}`);
    if (cp >= SURROGATE_START && cp <= SURROGATE_END) {
      throw new RangeError(`codePoints[${i}]: surrogate U+${cp.toString(16).toUpperCase()}`);
    }
    if (cp <= prevCp) throw new RangeError(`codePoints[${i}] must be strictly ascending (${cp} <= ${prevCp})`);
    codePoints[i] = cp;
    prevCp = cp;
    cpOffset += 4;
  }
  const advances = new Array(advanceCount);
  let advOffset = advancesOffset;
  for (let i = 0; i < advanceCount; i += 1) {
    const advRaw = dv.getFloat32(advOffset, true);
    if (!Number.isFinite(advRaw)) throw new RangeError(`advances[${i}] must be finite, got ${advRaw}`);
    const adv = advRaw === 0 ? 0 : advRaw;
    if (adv < 0) throw new RangeError(`advances[${i}] must be >= 0, got ${adv}`);
    advances[i] = adv;
    advOffset += 4;
  }

  const kernPairs = new Array(kernCount);
  let prevLeft = -1;
  let prevRight = -1;
  let kernPos = kernOffset;
  for (let i = 0; i < kernCount; i += 1) {
    const left = dv.getUint32(kernPos, true);
    const right = dv.getUint32(kernPos + 4, true);
    const valueRaw = dv.getFloat32(kernPos + 8, true);
    if (!Number.isFinite(valueRaw)) throw new RangeError(`kern[${i}].value must be finite, got ${valueRaw}`);
    const value = valueRaw === 0 ? 0 : valueRaw;
    const reserved = dv.getUint32(kernPos + 12, true);
    if (reserved !== 0) throw new RangeError(`kern[${i}].reserved must be 0, got ${reserved}`);
    if (left > MAX_CODE_POINT || right > MAX_CODE_POINT) {
      throw new RangeError(`kern[${i}] code point out of range (${left}, ${right})`);
    }
    if (value === 0) throw new RangeError(`kern[${i}] value must be != 0 (zero kern is implicit)`);
    if (left < prevLeft || (left === prevLeft && right <= prevRight)) {
      throw new RangeError(`kern[${i}] pairs must be sorted strictly by (left, right)`);
    }
    kernPairs[i] = { left, right, value };
    prevLeft = left;
    prevRight = right;
    kernPos += FONT_ASSET_KERN_RECORD_BYTES;
  }

  const coverageIntervals = readIntervals(dv, coverageOffset, coverageCount, 'coverageIntervals');
  const prohibitStartIntervals = readIntervals(dv, prohibitStartOffset, prohibitStartCount, 'prohibitStartIntervals');
  const prohibitEndIntervals = readIntervals(dv, prohibitEndOffset, prohibitEndCount, 'prohibitEndIntervals');

  for (let i = 108; i < FONT_ASSET_HEADER_BYTES; i += 4) {
    if (dv.getUint32(i, true) !== 0) throw new RangeError(`FAF1 reserved header word at ${i} must be 0`);
  }

  return {
    version: FONT_ASSET_V1_VERSION,
    flags,
    faceIndex,
    unitsPerEm,
    fontSizePx,
    ascent,
    descent,
    lineGap,
    xHeight: hasXHeight ? xHeightStored : null,
    hasXHeight,
    fontHash,
    glyphCount,
    advanceMode,
    codePoints,
    advances,
    kernPairs,
    coverageIntervals,
    prohibitStartIntervals,
    prohibitEndIntervals,
  };
}

function decodeFontAssetV2(bytes, dv) {
  const headerBytes = dv.getUint32(12, true);
  if (headerBytes !== FONT_ASSET_HEADER_BYTES) {
    throw new RangeError(`unsupported FAF1 v2 header size ${headerBytes} (expected ${FONT_ASSET_HEADER_BYTES})`);
  }
  const totalBytes = dv.getUint32(16, true);
  if (totalBytes !== bytes.byteLength) {
    throw new RangeError(`FAF1 v2 totalBytes ${totalBytes} != buffer byteLength ${bytes.byteLength} (truncated or over-long buffer)`);
  }
  const storedChecksum = dv.getUint32(FONT_ASSET_V2_CHECKSUM_OFFSET, true);
  const computedChecksum = fnv1a32V2Checksum(bytes);
  if (storedChecksum !== computedChecksum) {
    throw new RangeError(
      `FAF1 v2 checksum mismatch (stored 0x${storedChecksum.toString(16)}, computed 0x${computedChecksum.toString(16)})`,
    );
  }

  const flags = dv.getUint32(8, true);
  if ((flags & ~KNOWN_FLAGS) !== 0) {
    throw new RangeError(`FAF1 v2 unknown flag bits set: 0x${flags.toString(16)}`);
  }
  const faceIndex = dv.getUint32(20, true);
  const unitsPerEm = dv.getUint32(24, true);
  if (unitsPerEm === 0) throw new RangeError('FAF1 v2 unitsPerEm must be > 0');
  const fontSizePx = readCanonicalF32(dv, 28, 'FAF1 v2 fontSizePx');
  if (fontSizePx <= 0) throw new RangeError(`FAF1 v2 fontSizePx must be > 0, got ${fontSizePx}`);
  const ascenderUnits = readCanonicalF32(dv, 32, 'FAF1 v2 ascenderUnits');
  if (ascenderUnits < 0) throw new RangeError(`FAF1 v2 ascenderUnits must be >= 0, got ${ascenderUnits}`);
  const descenderUnits = readCanonicalF32(dv, 36, 'FAF1 v2 descenderUnits');
  if (descenderUnits < 0) throw new RangeError(`FAF1 v2 descenderUnits must be >= 0, got ${descenderUnits}`);
  const lineGapUnits = readCanonicalF32(dv, 40, 'FAF1 v2 lineGapUnits');
  const hasXHeight = (flags & FONT_ASSET_FLAG_HAS_XHEIGHT) !== 0;
  const xHeightRaw = dv.getUint32(44, true);
  let xHeightUnits = null;
  if (hasXHeight) {
    if (xHeightRaw === FONT_ASSET_V2_XHEIGHT_SENTINEL) {
      throw new RangeError('FAF1 v2 xHeightUnits sentinel 0xFFFFFFFF requires HAS_XHEIGHT to be clear');
    }
    xHeightUnits = readCanonicalF32(dv, 44, 'FAF1 v2 xHeightUnits');
    if (xHeightUnits < 0) throw new RangeError(`FAF1 v2 xHeightUnits must be >= 0, got ${xHeightUnits}`);
  } else if (xHeightRaw !== FONT_ASSET_V2_XHEIGHT_SENTINEL) {
    throw new RangeError('FAF1 v2 xHeightUnits must be the explicit 0xFFFFFFFF sentinel when HAS_XHEIGHT is clear');
  }
  const fontHash = dv.getUint32(48, true);
  const glyphCount = dv.getUint32(52, true);
  const advanceMode = dv.getUint32(56, true);
  if (advanceMode !== FONT_ASSET_ADVANCE_MODE_CODEPOINT) {
    throw new RangeError(`unsupported FAF1 v2 advance mode ${advanceMode}`);
  }
  const advanceCount = dv.getUint32(60, true);
  if (glyphCount !== advanceCount) {
    throw new RangeError(`FAF1 v2 glyphCount ${glyphCount} != advanceCount ${advanceCount}`);
  }
  const kernCount = dv.getUint32(64, true);
  const coverageCount = dv.getUint32(68, true);
  const prohibitStartCount = dv.getUint32(72, true);
  const prohibitEndCount = dv.getUint32(76, true);
  if (((flags & FONT_ASSET_FLAG_HAS_KERN) !== 0) !== (kernCount > 0)) {
    throw new RangeError('FAF1 v2 HAS_KERN flag inconsistent with kernCount');
  }
  if (((flags & FONT_ASSET_FLAG_HAS_COVERAGE) !== 0) !== (coverageCount > 0)) {
    throw new RangeError('FAF1 v2 HAS_COVERAGE flag inconsistent with coverageIntervalCount');
  }

  const metricAlgoVersion = dv.getUint32(FONT_ASSET_V2_METRIC_ALGO_VERSION_OFFSET, true);
  if (metricAlgoVersion === 0) {
    throw new RangeError('FAF1 v2 metricAlgoVersion must be >= 1');
  }
  const shapingFlags = dv.getUint32(FONT_ASSET_V2_SHAPING_FLAGS_OFFSET, true);
  if (((shapingFlags & ~FONT_ASSET_V2_KNOWN_SHAPING_FLAGS) >>> 0) !== 0) {
    throw new RangeError(`FAF1 v2 unknown shapingFlags bits set: 0x${shapingFlags.toString(16)}`);
  }
  const coverageSource = dv.getUint32(FONT_ASSET_V2_COVERAGE_SOURCE_OFFSET, true);
  if (coverageSource > FONT_ASSET_V2_MAX_COVERAGE_SOURCE) {
    throw new RangeError(`unsupported FAF1 v2 coverageSource ${coverageSource}`);
  }
  if ((coverageCount > 0) !== (coverageSource !== FONT_ASSET_V2_COVERAGE_SOURCE_NONE)) {
    throw new RangeError('FAF1 v2 coverageSource inconsistent with coverageIntervalCount');
  }
  for (let i = FONT_ASSET_V2_RESERVED_OFFSET; i < FONT_ASSET_HEADER_BYTES; i += 4) {
    if (dv.getUint32(i, true) !== 0) throw new RangeError(`FAF1 v2 reserved header word at ${i} must be 0`);
  }

  // Canonical section layout, validated against the actual buffer length
  // BEFORE any count-sized allocation happens.
  const codepointsOffset = dv.getUint32(80, true);
  const advancesOffset = dv.getUint32(84, true);
  const kernOffset = dv.getUint32(88, true);
  const coverageOffset = dv.getUint32(92, true);
  const prohibitStartOffset = dv.getUint32(96, true);
  const prohibitEndOffset = dv.getUint32(100, true);

  const expectedCodepoints = FONT_ASSET_HEADER_BYTES;
  const expectedAdvances = expectedCodepoints + 4 * advanceCount;
  const expectedKern = expectedAdvances + 4 * advanceCount;
  const expectedCoverage = expectedKern + FONT_ASSET_KERN_RECORD_BYTES * kernCount;
  const expectedProhibitStart = expectedCoverage + FONT_ASSET_INTERVAL_BYTES * coverageCount;
  const expectedProhibitEnd = expectedProhibitStart + FONT_ASSET_INTERVAL_BYTES * prohibitStartCount;
  const expectedTotal = expectedProhibitEnd + FONT_ASSET_INTERVAL_BYTES * prohibitEndCount;
  if (codepointsOffset !== expectedCodepoints || advancesOffset !== expectedAdvances
    || kernOffset !== expectedKern || coverageOffset !== expectedCoverage
    || prohibitStartOffset !== expectedProhibitStart || prohibitEndOffset !== expectedProhibitEnd
    || totalBytes !== expectedTotal) {
    throw new RangeError('FAF1 v2 section offsets/counts do not match the canonical layout for this buffer length');
  }
  assertSection(codepointsOffset, 4 * advanceCount, totalBytes, 'codePoints');
  assertSection(advancesOffset, 4 * advanceCount, totalBytes, 'advancesUnits');
  assertSection(kernOffset, FONT_ASSET_KERN_RECORD_BYTES * kernCount, totalBytes, 'kern');
  assertSection(coverageOffset, FONT_ASSET_INTERVAL_BYTES * coverageCount, totalBytes, 'coverage');
  assertSection(prohibitStartOffset, FONT_ASSET_INTERVAL_BYTES * prohibitStartCount, totalBytes, 'prohibitStart');
  assertSection(prohibitEndOffset, FONT_ASSET_INTERVAL_BYTES * prohibitEndCount, totalBytes, 'prohibitEnd');

  const codePoints = new Array(advanceCount);
  let prevCp = -1;
  let cpOffset = codepointsOffset;
  for (let i = 0; i < advanceCount; i += 1) {
    const cp = dv.getUint32(cpOffset, true);
    if (cp > MAX_CODE_POINT) throw new RangeError(`FAF1 v2 codePoints[${i}] out of range: ${cp}`);
    if (cp >= SURROGATE_START && cp <= SURROGATE_END) {
      throw new RangeError(`FAF1 v2 codePoints[${i}]: surrogate U+${cp.toString(16).toUpperCase()}`);
    }
    if (cp <= prevCp) {
      throw new RangeError(`FAF1 v2 codePoints[${i}] must be strictly ascending (${cp} <= ${prevCp})`);
    }
    codePoints[i] = cp;
    prevCp = cp;
    cpOffset += 4;
  }
  const advancesUnits = new Array(advanceCount);
  const advances = new Array(advanceCount);
  const f32FontSizePx = Math.fround(fontSizePx);
  const f32UnitsPerEm = Math.fround(unitsPerEm);
  let advOffset = advancesOffset;
  for (let i = 0; i < advanceCount; i += 1) {
    if (dv.getUint32(advOffset, true) === 0x80000000) {
      throw new RangeError(`FAF1 v2 advancesUnits[${i}] uses non-canonical negative zero`);
    }
    const units = dv.getFloat32(advOffset, true);
    if (!Number.isFinite(units)) {
      throw new RangeError(`FAF1 v2 advancesUnits[${i}] must be finite, got ${units}`);
    }
    if (units < 0) throw new RangeError(`FAF1 v2 advancesUnits[${i}] must be >= 0, got ${units}`);
    advancesUnits[i] = units;
    const scaled = Math.fround(units * f32FontSizePx);
    const px = Math.fround(scaled / f32UnitsPerEm);
    if (!Number.isFinite(px)) {
      throw new RangeError(
        `FAF1 v2 advances[${i}] overflows f32 when scaled to px (units ${units}, fontSizePx ${fontSizePx}, unitsPerEm ${unitsPerEm})`,
      );
    }
    advances[i] = px === 0 ? 0 : px;
    advOffset += 4;
  }

  const kernPairsUnits = new Array(kernCount);
  const kernPairs = new Array(kernCount);
  let prevLeft = -1;
  let prevRight = -1;
  let kernPos = kernOffset;
  for (let i = 0; i < kernCount; i += 1) {
    const left = dv.getUint32(kernPos, true);
    const right = dv.getUint32(kernPos + 4, true);
    if (dv.getUint32(kernPos + 8, true) === 0x80000000) {
      throw new RangeError(`FAF1 v2 kernPairsUnits[${i}].value uses non-canonical negative zero`);
    }
    const valueUnitsRaw = dv.getFloat32(kernPos + 8, true);
    if (!Number.isFinite(valueUnitsRaw)) {
      throw new RangeError(`FAF1 v2 kernPairsUnits[${i}].value must be finite, got ${valueUnitsRaw}`);
    }
    const valueUnits = valueUnitsRaw === 0 ? 0 : valueUnitsRaw;
    const reserved = dv.getUint32(kernPos + 12, true);
    if (reserved !== 0) throw new RangeError(`FAF1 v2 kern[${i}].reserved must be 0, got ${reserved}`);
    if (left > MAX_CODE_POINT || right > MAX_CODE_POINT) {
      throw new RangeError(`FAF1 v2 kern[${i}] code point out of range (${left}, ${right})`);
    }
    if ((left >= SURROGATE_START && left <= SURROGATE_END) || (right >= SURROGATE_START && right <= SURROGATE_END)) {
      throw new RangeError(`FAF1 v2 kern[${i}] surrogate code point (${left}, ${right})`);
    }
    if (valueUnits === 0) {
      throw new RangeError(`FAF1 v2 kern[${i}] valueUnits must be != 0 (zero kern is implicit)`);
    }
    if (left < prevLeft || (left === prevLeft && right <= prevRight)) {
      throw new RangeError(`FAF1 v2 kern[${i}] pairs must be sorted strictly by (left, right)`);
    }
    const scaled = Math.fround(valueUnits * f32FontSizePx);
    const px = Math.fround(scaled / f32UnitsPerEm);
    if (!Number.isFinite(px)) {
      throw new RangeError(
        `FAF1 v2 kern[${i}].value overflows f32 when scaled to px (units ${valueUnits}, fontSizePx ${fontSizePx}, unitsPerEm ${unitsPerEm})`,
      );
    }
    const value = px === 0 ? 0 : px;
    kernPairsUnits[i] = { left, right, value: valueUnits };
    kernPairs[i] = { left, right, value };
    prevLeft = left;
    prevRight = right;
    kernPos += FONT_ASSET_KERN_RECORD_BYTES;
  }

  const coverageIntervals = readIntervals(dv, coverageOffset, coverageCount, 'coverageIntervals', true);
  const prohibitStartIntervals = readIntervals(dv, prohibitStartOffset, prohibitStartCount, 'prohibitStartIntervals', true);
  const prohibitEndIntervals = readIntervals(dv, prohibitEndOffset, prohibitEndCount, 'prohibitEndIntervals', true);

  const ascenderPx = f32UnitsToPx(ascenderUnits, fontSizePx, unitsPerEm, 'FAF1 v2 ascender');
  const descenderPx = f32UnitsToPx(descenderUnits, fontSizePx, unitsPerEm, 'FAF1 v2 descender');
  const lineGapPx = f32UnitsToPx(lineGapUnits, fontSizePx, unitsPerEm, 'FAF1 v2 lineGap');
  const xHeightPx = hasXHeight ? f32UnitsToPx(xHeightUnits, fontSizePx, unitsPerEm, 'FAF1 v2 xHeight') : null;

  return {
    version: FONT_ASSET_V2_VERSION,
    flags,
    faceIndex,
    unitsPerEm,
    fontSizePx,
    ascenderUnits,
    descenderUnits,
    lineGapUnits,
    xHeightUnits: hasXHeight ? xHeightUnits : null,
    ascenderPx,
    descenderPx,
    lineGapPx,
    xHeightPx,
    ascent: ascenderPx,
    descent: descenderPx,
    lineGap: lineGapPx,
    xHeight: xHeightPx,
    hasXHeight,
    fontHash,
    glyphCount,
    advanceMode,
    metricAlgoVersion,
    shapingFlags,
    coverageSource,
    advancesUnits,
    advances,
    kernPairsUnits,
    kernPairs,
    codePoints,
    coverageIntervals,
    prohibitStartIntervals,
    prohibitEndIntervals,
  };
}

// Bounded persistent lookup memos keyed by the decoded asset / table object.
// advanceForCodePoint / kernForPair / codePointInIntervals are pure functions
// of the immutable decoded tables, so per-frame text layout re-measuring the
// same asset reuses them instead of re-running the binary searches. Entries
// revalidate the table identity and length and reset when either changes.
const LOOKUP_CACHE_LIMIT = 4096;
const advanceLookupCaches = new WeakMap();
const kernLookupCaches = new WeakMap();
const intervalLookupCaches = new WeakMap();

/** Binary-search the sparse codepoint table. Returns undefined when absent. */
export function advanceForCodePoint(asset, codePoint) {
  const cps = asset && asset.codePoints;
  if (!cps || !Number.isInteger(codePoint)) return undefined;
  const advances = asset.advances;
  const len = cps.length;
  let map = null;
  if (typeof asset === 'object' || typeof asset === 'function') {
    let entry = advanceLookupCaches.get(asset);
    if (!entry || entry.cps !== cps || entry.advances !== advances || entry.len !== len) {
      entry = { cps, advances, len, map: new Map() };
      advanceLookupCaches.set(asset, entry);
    }
    map = entry.map;
    const cached = map.get(codePoint);
    if (cached !== undefined) return cached === null ? undefined : cached;
  }
  let result;
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cp = cps[mid];
    if (cp === codePoint) { result = advances[mid]; break; }
    if (cp < codePoint) lo = mid + 1;
    else hi = mid - 1;
  }
  if (map !== null) {
    if (map.size >= LOOKUP_CACHE_LIMIT) map.clear();
    map.set(codePoint, result === undefined ? null : result);
  }
  return result;
}

/** Binary-search the sorted kern table. Absent pairs kern by 0. */
export function kernForPair(asset, left, right) {
  const pairs = asset && asset.kernPairs;
  if (!pairs || pairs.length === 0) return 0;
  const len = pairs.length;
  let map = null;
  if (typeof pairs === 'object' && pairs !== null) {
    let entry = kernLookupCaches.get(pairs);
    if (!entry || entry.len !== len) {
      entry = { len, map: new Map() };
      kernLookupCaches.set(pairs, entry);
    }
    map = entry.map;
  }
  const cacheable = map !== null && Number.isInteger(left) && Number.isInteger(right)
    && left >= 0 && left <= 0x10ffff && right >= 0 && right <= 0x10ffff;
  const cacheKey = cacheable ? left * 0x110000 + right : 0;
  if (cacheable) {
    const cached = map.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  let result = 0;
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = pairs[mid];
    if (Array.isArray(item)) {
      const pLeft = item[0];
      const pRight = item[1];
      if (pLeft === left && pRight === right) { result = item[2]; break; }
      if (pLeft < left || (pLeft === left && pRight < right)) lo = mid + 1;
      else hi = mid - 1;
    } else {
      const pLeft = item.left;
      const pRight = item.right;
      if (pLeft === left && pRight === right) { result = item.value; break; }
      if (pLeft < left || (pLeft === left && pRight < right)) lo = mid + 1;
      else hi = mid - 1;
    }
  }
  if (cacheable) {
    if (map.size >= LOOKUP_CACHE_LIMIT) map.clear();
    map.set(cacheKey, result);
  }
  return result;
}

/** Inclusive interval membership (intervals must be sorted/non-overlapping). */
export function codePointInIntervals(intervals, codePoint) {
  if (!intervals || !Number.isInteger(codePoint)) return false;
  const len = intervals.length;
  let map = null;
  if (typeof intervals === 'object' && intervals !== null) {
    let entry = intervalLookupCaches.get(intervals);
    if (!entry || entry.len !== len) {
      entry = { len, map: new Map() };
      intervalLookupCaches.set(intervals, entry);
    }
    map = entry.map;
    const cached = map.get(codePoint);
    if (cached !== undefined) return cached;
  }
  let result = false;
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const iv = intervals[mid];
    if (Array.isArray(iv)) {
      if (codePoint < iv[0]) { hi = mid - 1; continue; }
      if (codePoint > iv[1]) { lo = mid + 1; continue; }
    } else {
      if (codePoint < iv.start) { hi = mid - 1; continue; }
      if (codePoint > iv.end) { lo = mid + 1; continue; }
    }
    result = true;
    break;
  }
  if (map !== null) {
    if (map.size >= LOOKUP_CACHE_LIMIT) map.clear();
    map.set(codePoint, result);
  }
  return result;
}
