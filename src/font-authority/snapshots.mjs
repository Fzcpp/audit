import { asUint8Array, ByteReader, decodeUtf8, encodeUtf8 } from '../ir/bytes.mjs';
import { computeReferenceProbesHash } from '../text-l1/font-generation.mjs';
import { fnv1a32 } from './fingerprint.mjs';

export const RFA1_MAGIC = 'RFA1';
export const RFA1_VERSION = 1;
export const RFA1_HEADER_BYTES = 96;
export const RFA1_FLAG_KERN = 1 << 0;

export const FBM_MAGIC = 'FBM1';
export const FBM_VERSION = 1;
export const FBM_HEADER_BYTES = 72;
export const FBM_FLAG_KERN_Q16 = 1 << 0;
export const FBM_FLAG_UNITS_PER_EM_KNOWN = 1 << 1;
export const FBM_KERN_QUANT_SCALE = 256;
export const FBM_MEASURE_RULE_GLYPH0_PLUS_KERN = 'glyph0+kern-v1';
export const FBM_ADVANCES_LETTER_SPACING_BASIS_PX = 0;

export const FBM_SECTION = Object.freeze({
  META: 1,
  PROBES: 2,
  ADV_RUNS: 3,
  KERN_PAIRS: 4,
});

const MAX_CODE_POINT = 0x10ffff;
const MAX_METADATA_JSON_BYTES = 4 * 1024 * 1024;
const CODE_POINT_RADIX = 0x110000;

export class SnapshotDecodeError extends Error {
  constructor(format, message) {
    super(`${format} decode error: ${message}`);
    this.name = 'SnapshotDecodeError';
    this.code = `${format.toUpperCase()}_DECODE_ERROR`;
    this.format = format;
  }
}

function decodeFail(format, message) {
  throw new SnapshotDecodeError(format, message);
}

function isByteLike(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function toAlignedBytes(input, format) {
  try {
    return new Uint8Array(asUint8Array(input));
  } catch {
    decodeFail(format, 'expected Uint8Array or ArrayBuffer');
  }
  return null;
}

function readFiniteF32(reader, label, format) {
  const v = reader.f32();
  if (!Number.isFinite(v)) decodeFail(format, `${label} is not finite (${v})`);
  return v === 0 ? 0 : v;
}

function readCanonicalUtf8(reader, label, format) {
  const len = reader.varint();
  const raw = reader.raw(len);
  const text = decodeUtf8(raw);
  const roundtripped = encodeUtf8(text);
  if (roundtripped.byteLength !== raw.byteLength) decodeFail(format, `${label} is not canonical UTF-8`);
  for (let i = 0; i < raw.byteLength; i += 1) {
    if (raw[i] !== roundtripped[i]) decodeFail(format, `${label} is not canonical UTF-8`);
  }
  return text;
}

function isScalarCodePoint(cp) {
  return cp >= 0 && cp <= MAX_CODE_POINT && !(cp >= 0xd800 && cp <= 0xdfff);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalKerningModeToken(value) {
  if (typeof value !== 'string') return value;
  return value.trim().toLowerCase();
}

export function decodeRfa1Snapshot(input) {
  if (!isByteLike(input)) decodeFail('RFA1', 'expected Uint8Array or ArrayBuffer');
  const bytes = toAlignedBytes(input, 'RFA1');
  const format = 'RFA1';
  if (bytes.byteLength < RFA1_HEADER_BYTES) decodeFail(format, `truncated buffer (${bytes.byteLength} < ${RFA1_HEADER_BYTES} bytes)`);
  if (bytes[0] !== 0x52 || bytes[1] !== 0x46 || bytes[2] !== 0x41 || bytes[3] !== 0x31) decodeFail(format, 'bad magic (expected "RFA1")');

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== RFA1_VERSION) decodeFail(format, `unsupported version ${version}`);
  const faceIndex = dv.getUint32(8, true);
  const flags = dv.getUint32(12, true);
  if ((flags & ~RFA1_FLAG_KERN) !== 0) decodeFail(format, `unknown flags bits set: 0x${flags.toString(16)}`);
  if (dv.getUint32(16, true) !== RFA1_HEADER_BYTES) decodeFail(format, 'headerByteLength must be 96');
  const totalByteLength = dv.getUint32(20, true);
  if (totalByteLength !== bytes.byteLength || totalByteLength % 4 !== 0) decodeFail(format, `totalByteLength ${totalByteLength} mismatch input ${bytes.byteLength}`);

  const unitsPerEm = dv.getFloat32(24, true);
  const fontSizePx = dv.getFloat32(28, true);
  const ascentPx = dv.getFloat32(32, true);
  const descentPx = dv.getFloat32(36, true);
  const lineGapPx = dv.getFloat32(40, true);
  const normalLineHeightPx = dv.getFloat32(44, true);
  const codePointCount = dv.getUint32(48, true);
  const kernCount = dv.getUint32(52, true);
  const letterSpacingPx = dv.getFloat32(56, true);
  const glyph0AdvancePx = dv.getFloat32(60, true);
  const fontHash = dv.getUint32(64, true);
  const fontSha256Lo = dv.getUint32(68, true);
  const payloadChecksum = dv.getUint32(72, true);
  const payloadByteOffset = dv.getUint32(76, true);
  const codePointByteOffset = dv.getUint32(80, true);
  const advanceByteOffset = dv.getUint32(84, true);
  const kernByteOffset = dv.getUint32(88, true);
  if (dv.getUint32(92, true) !== 0) decodeFail(format, 'non-zero reserved field');

  for (const [name, v] of [
    ['unitsPerEm', unitsPerEm], ['fontSizePx', fontSizePx], ['ascentPx', ascentPx],
    ['descentPx', descentPx], ['lineGapPx', lineGapPx], ['normalLineHeightPx', normalLineHeightPx],
    ['letterSpacingPx', letterSpacingPx], ['glyph0AdvancePx', glyph0AdvancePx],
  ]) {
    if (!Number.isFinite(v)) decodeFail(format, `${name} is not finite`);
  }
  if (unitsPerEm < 0 || fontSizePx < 0) decodeFail(format, 'unitsPerEm and fontSizePx must be >= 0');

  const hasKern = (flags & RFA1_FLAG_KERN) !== 0;
  if (hasKern !== (kernCount > 0)) decodeFail(format, 'HAS_KERN flag disagrees with kernCount');

  const expectedAdvanceOffset = RFA1_HEADER_BYTES + 4 * codePointCount;
  const mappedByteOffset = expectedAdvanceOffset + 4 * codePointCount;
  const expectedKernOffset = (mappedByteOffset + codePointCount + 3) & ~3;
  const expectedTotalLength = (expectedKernOffset + 12 * kernCount + 3) & ~3;
  if (payloadByteOffset !== RFA1_HEADER_BYTES
    || codePointByteOffset !== RFA1_HEADER_BYTES
    || advanceByteOffset !== expectedAdvanceOffset
    || kernByteOffset !== expectedKernOffset
    || expectedTotalLength !== totalByteLength) {
    decodeFail(format, 'section offsets/layout size mismatch');
  }
  for (let p = mappedByteOffset + codePointCount; p < kernByteOffset; p += 1) {
    if (bytes[p] !== 0) decodeFail(format, 'non-zero alignment padding');
  }
  if (fnv1a32(bytes, RFA1_HEADER_BYTES, totalByteLength) !== payloadChecksum) decodeFail(format, 'payload checksum mismatch');

  const buf = bytes.buffer;
  const base = bytes.byteOffset;
  const codePointU32 = new Uint32Array(buf, base + codePointByteOffset, codePointCount);
  const advanceF32 = new Float32Array(buf, base + advanceByteOffset, codePointCount);
  const mappedFlags = new Uint8Array(buf, base + mappedByteOffset, codePointCount);
  const kernLeftU32 = new Uint32Array(buf, base + kernByteOffset, kernCount);
  const kernRightU32 = new Uint32Array(buf, base + kernByteOffset + 4 * kernCount, kernCount);
  const kernF32 = new Float32Array(buf, base + kernByteOffset + 8 * kernCount, kernCount);

  for (let i = 0; i < codePointCount; i += 1) {
    if (!isScalarCodePoint(codePointU32[i]) || (i > 0 && codePointU32[i] <= codePointU32[i - 1])) decodeFail(format, `codePointU32 unsorted/out of range at ${i}`);
    if (!Number.isFinite(advanceF32[i]) || mappedFlags[i] > 1) decodeFail(format, `advance/mapped flag invalid at ${i}`);
  }
  let prevL = -1;
  let prevR = -1;
  for (let i = 0; i < kernCount; i += 1) {
    const l = kernLeftU32[i];
    const r = kernRightU32[i];
    const v = kernF32[i];
    if (!isScalarCodePoint(l) || !isScalarCodePoint(r) || !Number.isFinite(v) || v === 0) decodeFail(format, `invalid kern entry at ${i}`);
    if (i > 0 && (l < prevL || (l === prevL && r <= prevR))) decodeFail(format, `kern pairs unsorted at ${i}`);
    prevL = l;
    prevR = r;
  }

  const metrics = {
    unitsPerEm,
    fontSizePx,
    ascentPx,
    descentPx,
    lineGapPx,
    normalLineHeightPx,
    lineHeightPx: normalLineHeightPx,
  };
  return {
    magic: RFA1_MAGIC,
    version,
    faceIndex,
    flags,
    fontSizePx,
    unitsPerEm,
    ascentPx,
    descentPx,
    lineGapPx,
    normalLineHeightPx,
    lineHeightPx: normalLineHeightPx,
    letterSpacingPx,
    glyph0AdvancePx,
    fontHash,
    fontSha256Lo,
    hasKerning: hasKern,
    codePointCount,
    kernCount,
    codePointU32,
    codePoints: codePointU32,
    advanceF32,
    advances: advanceF32,
    mappedFlags,
    kernLeftU32,
    kernRightU32,
    kernF32,
    metrics,
    fontMetrics: metrics,
  };
}

const FONT_METRIC_KEYS = [
  'ascent', 'descent', 'strutAscent', 'normalLineHeight', 'lineAscent', 'lineBoxHeight', 'xHeight', 'chWidth', 'spaceWidth',
];

export function decodeFbm1Snapshot(input) {
  if (!isByteLike(input)) decodeFail('FBM1', 'expected Uint8Array or ArrayBuffer');
  const bytes = toAlignedBytes(input, 'FBM1');
  const format = 'FBM1';
  if (bytes.byteLength < FBM_HEADER_BYTES) decodeFail(format, 'truncated header');
  if (bytes[0] !== 0x46 || bytes[1] !== 0x42 || bytes[2] !== 0x4d || bytes[3] !== 0x31) decodeFail(format, 'bad magic (expected "FBM1")');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== FBM_VERSION) decodeFail(format, `unsupported version ${version}`);
  const flags = dv.getUint16(6, true);
  const knownFlags = FBM_FLAG_KERN_Q16 | FBM_FLAG_UNITS_PER_EM_KNOWN;
  if ((flags & ~knownFlags) !== 0) decodeFail(format, `unknown flags 0x${flags.toString(16)}`);
  if (dv.getUint32(8, true) !== FBM_HEADER_BYTES) decodeFail(format, 'headerByteLength must be 72');
  const totalByteLength = dv.getUint32(12, true);
  if (totalByteLength !== bytes.byteLength || totalByteLength % 4 !== 0) decodeFail(format, 'totalByteLength mismatch');
  if (dv.getUint32(16, true) !== 4) decodeFail(format, 'sectionCount must be 4');

  const fontKeyId = dv.getUint32(20, true);
  const hashH1 = dv.getUint32(24, true);
  const hashH2 = dv.getUint32(28, true);
  const metricsRev = dv.getUint32(32, true);
  const fontSizePx = dv.getFloat32(36, true);
  const unitsPerEm = dv.getUint32(40, true);
  const advanceCount = dv.getUint32(44, true);
  const advanceRunCount = dv.getUint32(48, true);
  const kernCount = dv.getUint32(52, true);
  const referenceProbeCount = dv.getUint32(56, true);
  const payloadChecksum = dv.getUint32(60, true);
  const directoryByteOffset = dv.getUint32(64, true);
  if (!Number.isFinite(fontSizePx) || fontSizePx <= 0) decodeFail(format, `invalid fontSizePx ${fontSizePx}`);
  if ((unitsPerEm > 0) !== Boolean(flags & FBM_FLAG_UNITS_PER_EM_KNOWN)) decodeFail(format, 'unitsPerEm flag mismatch');
  if (directoryByteOffset !== FBM_HEADER_BYTES || dv.getUint32(68, true) !== 0) decodeFail(format, 'invalid directory offset or reserved field');

  const dirEnd = directoryByteOffset + 4 * 12;
  if (dirEnd > totalByteLength || fnv1a32(bytes, FBM_HEADER_BYTES, totalByteLength) !== payloadChecksum) decodeFail(format, 'checksum or directory out of bounds');

  const byKind = new Map();
  const sectionRanges = [];
  for (let i = 0; i < 4; i += 1) {
    const pos = directoryByteOffset + i * 12;
    const kind = dv.getUint32(pos, true);
    const byteOffset = dv.getUint32(pos + 4, true);
    const byteLength = dv.getUint32(pos + 8, true);
    if (kind < 1 || kind > 4 || byKind.has(kind)) decodeFail(format, 'invalid or duplicate section kind');
    if (byteOffset % 4 !== 0 || byteOffset < dirEnd || byteOffset + byteLength > totalByteLength) decodeFail(format, 'section range invalid');
    byKind.set(kind, { byteOffset, byteLength });
    sectionRanges.push({ kind, byteOffset, byteLength });
  }
  sectionRanges.sort((a, b) => a.byteOffset - b.byteOffset);
  let coveredEnd = dirEnd;
  for (const range of sectionRanges) {
    if (range.byteOffset < coveredEnd) decodeFail(format, `overlapping section ranges at kind ${range.kind}`);
    for (let p = coveredEnd; p < range.byteOffset; p += 1) {
      if (bytes[p] !== 0) decodeFail(format, 'non-zero alignment padding');
    }
    coveredEnd = range.byteOffset + range.byteLength;
  }
  for (let p = coveredEnd; p < totalByteLength; p += 1) {
    if (bytes[p] !== 0) decodeFail(format, 'non-zero alignment padding');
  }

  const metaRange = byKind.get(FBM_SECTION.META);
  const mr = new ByteReader(bytes, metaRange.byteOffset, metaRange.byteLength);
  const fontFamily = readCanonicalUtf8(mr, 'META fontFamily', format);
  const fontString = readCanonicalUtf8(mr, 'META fontString', format);
  const fontKey = readCanonicalUtf8(mr, 'META fontKey', format);
  const letterSpacingCss = readCanonicalUtf8(mr, 'META letterSpacingCss', format);
  const fontKerning = readCanonicalUtf8(mr, 'META fontKerning', format);
  const fontVariantNumeric = readCanonicalUtf8(mr, 'META fontVariantNumeric', format);
  const fontFeatureSettings = readCanonicalUtf8(mr, 'META fontFeatureSettings', format);
  const fontWeight = readCanonicalUtf8(mr, 'META fontWeight', format);
  const fontStyle = readCanonicalUtf8(mr, 'META fontStyle', format);
  const environmentTag = readCanonicalUtf8(mr, 'META environmentTag', format);
  const measureRule = readCanonicalUtf8(mr, 'META measureRule', format);
  const epoch = mr.u32();
  const revision = mr.u32();
  const metadataByteLength = mr.u32();
  if (metadataByteLength > MAX_METADATA_JSON_BYTES) decodeFail(format, 'metadata too large');
  const metadataSlice = mr.raw(metadataByteLength);
  const metadataText = decodeUtf8(metadataSlice);
  const metadataRoundtripped = encodeUtf8(metadataText);
  if (metadataRoundtripped.byteLength !== metadataSlice.byteLength) decodeFail(format, 'META metadata is not canonical UTF-8');
  for (let i = 0; i < metadataSlice.byteLength; i += 1) {
    if (metadataSlice[i] !== metadataRoundtripped[i]) decodeFail(format, 'META metadata is not canonical UTF-8');
  }
  let metadata = {};
  try {
    metadata = JSON.parse(metadataText);
  } catch (err) {
    decodeFail(format, `metadata JSON invalid: ${err && err.message ? err.message : String(err)}`);
  }
  const fontMetrics = {};
  for (const key of FONT_METRIC_KEYS) fontMetrics[key] = readFiniteF32(mr, `fontMetrics.${key}`, format);
  if (mr.remaining() !== 0) decodeFail(format, 'META trailing bytes');

  const probesRange = byKind.get(FBM_SECTION.PROBES);
  const pr = new ByteReader(bytes, probesRange.byteOffset, probesRange.byteLength);
  if (referenceProbeCount > pr.remaining()) decodeFail(format, 'referenceProbeCount too large');
  const referenceProbes = [];
  for (let i = 0; i < referenceProbeCount; i += 1) {
    const probeString = readCanonicalUtf8(pr, `PROBES[${i}].probeString`, format);
    if (probeString === '') decodeFail(format, `PROBES[${i}].probeString must be non-empty`);
    referenceProbes.push({ probeString, advance: readFiniteF32(pr, 'probe advance', format) });
  }
  if (pr.remaining() !== 0) decodeFail(format, 'PROBES trailing bytes');
  const computedHash = computeReferenceProbesHash(referenceProbes);
  if (computedHash.h1 !== hashH1 || computedHash.h2 !== hashH2) decodeFail(format, 'fontProfileHash mismatch with referenceProbes');

  const runsRange = byKind.get(FBM_SECTION.ADV_RUNS);
  if (runsRange.byteLength !== advanceRunCount * 12) decodeFail(format, 'ADV_RUNS length mismatch');
  const rr = new ByteReader(bytes, runsRange.byteOffset, runsRange.byteLength);
  const advanceRuns = [];
  let sumAdv = 0;
  let prevEnd = -1;
  for (let i = 0; i < advanceRunCount; i += 1) {
    const startCp = rr.u32();
    const endCp = rr.u32();
    const advance = readFiniteF32(rr, 'advance', format);
    // FBM1 bound check parity with tools/font-baker/format-fbm.mjs: only
    // >MAX_CODE_POINT is rejected; surrogate-valued bounds are legal there.
    if (endCp > MAX_CODE_POINT || startCp > endCp || startCp <= prevEnd) decodeFail(format, `invalid advance run at ${i}`);
    advanceRuns.push({ startCp, endCp, advance });
    sumAdv += endCp - startCp + 1;
    prevEnd = endCp;
  }
  for (let i = 1; i < advanceRuns.length; i += 1) {
    const prev = advanceRuns[i - 1];
    const cur = advanceRuns[i];
    if (cur.startCp === prev.endCp + 1 && Object.is(cur.advance, prev.advance)) decodeFail(format, `non-canonical adjacent equal-advance runs at index ${i - 1}`);
  }
  if (sumAdv !== advanceCount) decodeFail(format, 'advanceCount sum mismatch');

  const quant = Boolean(flags & FBM_FLAG_KERN_Q16);
  const stride = quant ? 8 : 12;
  const kernRange = byKind.get(FBM_SECTION.KERN_PAIRS);
  if (kernRange.byteLength !== kernCount * stride) decodeFail(format, 'KERN_PAIRS length mismatch');
  const kr = new ByteReader(bytes, kernRange.byteOffset, kernRange.byteLength);
  const kernPairs = [];
  let prevKey = -1;
  for (let i = 0; i < kernCount; i += 1) {
    let l;
    let r;
    let value;
    if (quant) {
      l = kr.u16();
      r = kr.u16();
      value = kr.view.getInt16(kr.offset, true) / FBM_KERN_QUANT_SCALE;
      kr.offset += 2;
      if (kr.u16() !== 0) decodeFail(format, 'quantized kern reserved non-zero');
    } else {
      l = kr.u32();
      r = kr.u32();
      value = readFiniteF32(kr, 'kern value', format);
    }
    // FBM1 kern parity with tools/font-baker/format-fbm.mjs: surrogate-valued
    // code points are accepted by both its encoder and reference decoder.
    if (l > MAX_CODE_POINT || r > MAX_CODE_POINT || !Number.isFinite(value) || value === 0) decodeFail(format, `invalid kern pair at index ${i}`);
    const key = l * CODE_POINT_RADIX + r;
    if (key <= prevKey) decodeFail(format, 'kern pairs unsorted');
    prevKey = key;
    kernPairs.push([l, r, value === 0 ? 0 : value]);
  }

  return {
    magic: FBM_MAGIC,
    version,
    fontKeyId,
    fontKey,
    fontFamily,
    fontString,
    fontSizePx,
    unitsPerEm,
    metricsRev,
    epoch,
    revision,
    fontProfileHashH1: hashH1,
    fontProfileHashH2: hashH2,
    fontProfileHash: `${hashH1.toString(16).padStart(8, '0')}${hashH2.toString(16).padStart(8, '0')}`,
    referenceProbes,
    letterSpacingCss,
    letterSpacingPx: parseLetterSpacingPx(letterSpacingCss),
    fontKerning,
    fontVariantNumeric,
    fontFeatureSettings,
    fontWeight,
    fontStyle,
    environmentTag,
    measureRule,
    fontMetrics,
    advanceRuns,
    kernEncoding: quant ? 'i16-q8' : 'f32',
    kernPairs,
    metadata: metadata && typeof metadata === 'object' ? metadata : {},
  };
}

export function parseLetterSpacingPx(value, fallback = 0) {
  if (value === undefined || value === null || value === '' || value === 'normal') return fallback;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return NaN;
    const f = Math.fround(value);
    return f === 0 ? 0 : f;
  }
  let s;
  try {
    s = String(value).trim().toLowerCase();
  } catch {
    return NaN;
  }
  if (!s || s === 'normal') return fallback;
  if (s.endsWith('px')) {
    const n = Number(s.slice(0, -2));
    if (!Number.isFinite(n)) return NaN;
    const f = Math.fround(n);
    return f === 0 ? 0 : f;
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  const f = Math.fround(n);
  return f === 0 ? 0 : f;
}

export function normalizeFontKerningMode(value, includeKerning) {
  const token = canonicalKerningModeToken(value);
  if (includeKerning === false) return 'none';
  if (includeKerning === true) {
    if (token === 'none' || token === 'off') return 'normal';
    return token === undefined || token === null || token === 'auto' ? 'normal' : (typeof token === 'string' ? token : String(token));
  }
  if (token === undefined || token === null || token === '') return 'auto';
  if (token === false || token === 'off' || token === 'none') return 'none';
  return typeof token === 'string' ? token : String(token);
}

export function kerningEnabledFromMode(mode) {
  const token = canonicalKerningModeToken(mode);
  return token !== 'none' && token !== 'off' && token !== false;
}

function pickFirstDefined(...values) {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

function lookupBsearchU32(keys, values, cp) {
  let lo = 0;
  let hi = keys.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const k = keys[mid];
    if (k === cp) return values[mid];
    if (k < cp) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

function lookupRunAdvance(runs, cp) {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const run = runs[mid];
    if (cp < run.startCp) hi = mid - 1;
    else if (cp > run.endCp) lo = mid + 1;
    else return run.advance;
  }
  return undefined;
}

function buildKernMap(pairs) {
  const map = new Map();
  for (const [l, r, v] of pairs) {
    if (v !== 0) map.set(l * CODE_POINT_RADIX + r, v);
  }
  return map;
}

function extractAdvanceCacheMetadata(cache) {
  const authorityMeta = cache && (cache.authorityId || cache.fontAuthorityId || cache.authorityMeta);
  const meta = authorityMeta && typeof authorityMeta === 'object' ? { ...authorityMeta } : {};
  if (cache) {
    if (meta.fontHash === undefined) meta.fontHash = pickFirstDefined(cache.boundFontHash, cache.fontHash);
    if (meta.fontProfileHash === undefined) meta.fontProfileHash = pickFirstDefined(cache.boundProfileHash, cache.fontProfileHash);
    if (meta.faceIndex === undefined) meta.faceIndex = cache.faceIndex;
    if (meta.fontSizePx === undefined) meta.fontSizePx = cache.fontSizePx;
    if (meta.letterSpacingPx === undefined) meta.letterSpacingPx = cache.letterSpacingPx;
    if (meta.metricAlgoVersion === undefined) meta.metricAlgoVersion = cache.metricAlgoVersion;
    if (meta.fontKerning === undefined) meta.fontKerning = cache.fontKerning;
    if (meta.prebakedVerified === undefined && cache.prebakedVerified !== undefined) meta.prebakedVerified = cache.prebakedVerified;
    if (meta.contextStable === undefined && cache.contextStable !== undefined) meta.contextStable = cache.contextStable;
    if (meta.metrics === undefined && cache.metrics !== undefined) meta.metrics = cache.metrics;
    if (meta.generationSource === undefined) meta.generationSource = cache._generationSource;
  }
  return meta;
}

export function normalizeSnapshot(input, kindHint = undefined) {
  if (input == null) {
    return { ok: false, reasonCode: 'SNAPSHOT_INVALID', message: 'snapshot is null or undefined' };
  }

  try {
    let kind = kindHint
      || (typeof input.advanceTable === 'function' || input.kind === 'advance-table' ? 'advance-table' : undefined)
      || input.kind || input.sourceKind || input.format || input.magic;
    if (kind === 'RFA1' || kind === 'rfa1') kind = 'rfa1';
    else if (kind === 'FBM1' || kind === 'fbm1') kind = 'fbm1';

    if (!kind) {
      if (isByteLike(input)) {
        const bytes = toByteViewSafe(input);
        if (bytes && bytes.length >= 4) {
          const tag = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
          if (tag === 'RFA1') kind = 'rfa1';
          else if (tag === 'FBM1') kind = 'fbm1';
        }
      } else if (typeof input.getCharAdvance === 'function' || typeof input.resolveBaseAdvance === 'function') {
        kind = 'advance-cache';
      } else if (input.codePointU32 || input.advanceF32) {
        kind = 'rfa1';
      } else if (input.advanceRuns) {
        kind = 'fbm1';
      }
    }

    if (kind === 'rfa1' || kind === 'rfa1-snapshot') {
      const table = isByteLike(input)
        ? decodeRfa1Snapshot(input)
        : (input.table && (isByteLike(input.table) || input.table.codePointU32) ? normalizeSnapshot(input.table, 'rfa1').table : input);
      if (!table || !table.codePointU32) return { ok: false, reasonCode: 'SNAPSHOT_INVALID', message: 'RFA1 table missing codePointU32' };
      const keys = table.codePointU32;
      const advs = table.advanceF32 || table.advances;
      const kernL = table.kernLeftU32 || new Uint32Array(0);
      const kernR = table.kernRightU32 || new Uint32Array(0);
      const kernV = table.kernF32 || new Float32Array(0);
      const kernPairCount = Math.min(kernL.length, kernR.length, kernV.length);
      const kernPairs = [];
      for (let i = 0; i < kernPairCount; i += 1) {
        kernPairs.push([kernL[i], kernR[i], kernV[i]]);
      }
      const kernMap = buildKernMap(kernPairs);
      const meta = input.meta && typeof input.meta === 'object' ? input.meta : {};
      const metaOuter = isByteLike(input) ? {} : (input.metadata && typeof input.metadata === 'object' ? input.metadata : {});
      const letterSpacingPx = parseLetterSpacingPx(pickFirstDefined(
        meta.letterSpacingPx,
        input.letterSpacingPx,
        table.letterSpacingPx,
        metaOuter.letterSpacingPx,
      ), 0);
      const fontSizePx = Number(pickFirstDefined(meta.fontSizePx, input.fontSizePx, table.fontSizePx, 16));
      const faceIndexRaw = pickFirstDefined(meta.faceIndex, input.faceIndex, table.faceIndex);
      const faceIndex = faceIndexRaw === undefined || faceIndexRaw === null ? undefined : Number(faceIndexRaw);
      const fontHash = pickFirstDefined(meta.fontHash, input.fontHash, table.fontHash, table.fontHashHex);
      const tableHasKernData = Boolean(table.hasKerning !== false && (table.kernCount === undefined || table.kernCount > 0));
      const fontKerning = tableHasKernData
        ? normalizeFontKerningMode(
          pickFirstDefined(meta.fontKerning, input.fontKerning, table.fontKerning),
          pickFirstDefined(meta.includeKerning, input.includeKerning),
        )
        : 'none';
      const metricAlgoVersion = pickFirstDefined(meta.metricAlgoVersion, input.metricAlgoVersion, table.metricAlgoVersion);
      return {
        ok: true,
        kind: 'rfa1-snapshot',
        table,
        letterSpacingBasisPx: pickFirstDefined(meta.letterSpacingBasisPx, input.letterSpacingBasisPx),
        bakedLetterSpacingPx: letterSpacingPx,
        advanceResolver: (fontKeyId, cp, prevCp) => {
          if (fontKeyId !== undefined && fontKeyId !== null && input.fontKeyId !== undefined && fontKeyId !== input.fontKeyId) return undefined;
          const n = lookupBsearchU32(keys, advs, cp);
          if (n === undefined) return undefined;
          if (prevCp === undefined || prevCp === null || prevCp < 0 || !kerningEnabledFromMode(fontKerning)) return n;
          return n + (kernMap.get(prevCp * CODE_POINT_RADIX + cp) || 0);
        },
        baseAdvanceOf: (cp) => lookupBsearchU32(keys, advs, cp),
        rawBaseAdvanceOf: (cp) => lookupBsearchU32(keys, advs, cp),
        hasKernPairs: kernPairCount > 0,
        rawKernOf: (l, r) => {
          if (kernPairCount === 0) return 0;
          const n = kernPairCount;
          let lo = 0;
          let hi = n - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (kernL[mid] < l) lo = mid + 1;
            else if (kernL[mid] > l) hi = mid - 1;
            else if (kernR[mid] < r) lo = mid + 1;
            else if (kernR[mid] > r) hi = mid - 1;
            else return kernV[mid];
          }
          return 0;
        },
        kernOf: (l, r) => {
          if (!kerningEnabledFromMode(fontKerning)) return 0;
          if (kernPairCount === 0) return 0;
          const n = kernPairCount;
          let lo = 0;
          let hi = n - 1;
          while (lo <= hi) {
            const mid = (lo + hi) >>> 1;
            if (kernL[mid] < l) lo = mid + 1;
            else if (kernL[mid] > l) hi = mid - 1;
            else if (kernR[mid] < r) lo = mid + 1;
            else if (kernR[mid] > r) hi = mid - 1;
            else return kernV[mid];
          }
          return 0;
        },
        descriptorFacts: {
          fontHash,
          fontSha256Lo: pickFirstDefined(table.fontSha256Lo, input.fontSha256Lo),
          faceIndex,
          fontSizePx,
          letterSpacingPx,
          fontKerning,
          metricAlgoVersion,
          fontProfileHash: pickFirstDefined(meta.fontProfileHash, input.fontProfileHash, table.fontProfileHash),
          environmentTag: pickFirstDefined(meta.environmentTag, input.environmentTag, table.environmentTag, metaOuter.environmentTag),
          metadata: { ...metaOuter, ...(meta.metadata || {}), ...meta },
          advancesIncludeLetterSpacing: Boolean(input.advancesIncludeLetterSpacing || table.advancesIncludeLetterSpacing),
          hasKerning: table.hasKerning !== false && kernPairCount > 0,
          unitsPerEm: Number(table.unitsPerEm || 0),
          metrics: table.metrics ? { ...table.metrics } : {
            ascent: table.ascentPx || 0,
            descent: Math.abs(table.descentPx || 0),
            normalLineHeight: table.normalLineHeightPx || 0,
            lineHeightPx: table.lineHeightPx || table.normalLineHeightPx || 0,
            lineGap: table.lineGapPx || 0,
          },
          contextStable: true,
          contextStabilitySource: 'rust-font-shaper-per-codepoint',
          prebakedVerified: pickFirstDefined(meta.prebakedVerified, input.prebakedVerified, true),
        },
      };
    }

    if (kind === 'fbm1' || kind === 'fbm1-snapshot') {
      let pkg;
      if (isByteLike(input)) pkg = decodeFbm1Snapshot(input);
      else if (input.table && isByteLike(input.table)) pkg = decodeFbm1Snapshot(input.table);
      else if (Array.isArray(input.advanceRuns) && Array.isArray(input.kernPairs)) pkg = input;
      else if (Array.isArray(input.codePoints) && input.advances && typeof input.advances !== 'function') {
        const runs = input.codePoints.map((cp, i) => ({ startCp: Number(cp), endCp: Number(cp), advance: Math.fround(Number(input.advances[i])) }));
        runs.sort((a, b) => a.startCp - b.startCp);
        const merged = [];
        for (const r of runs) {
          const last = merged[merged.length - 1];
          if (last && last.endCp === r.startCp - 1 && last.advance === r.advance) last.endCp = r.endCp;
          else merged.push({ ...r });
        }
        pkg = { ...input, advanceRuns: merged };
      } else {
        return { ok: false, reasonCode: 'SNAPSHOT_INVALID', message: 'FBM1 snapshot must be .fbm1 bytes or decoded advanceRuns package' };
      }

      const kernPairs = Array.isArray(pkg.kernPairs) ? pkg.kernPairs : [];
      const kernMap = buildKernMap(kernPairs);
      const runs = Array.isArray(pkg.advanceRuns) ? pkg.advanceRuns : [];
      const letterSpacingBasisPx = FBM_ADVANCES_LETTER_SPACING_BASIS_PX;
      const fontSizePx = Number(pkg.fontSizePx);
      const metadata = isPlainObject(pkg.metadata) ? { ...pkg.metadata } : {};
      const faceIndexRaw = pickFirstDefined(pkg.faceIndex, metadata.faceIndex);
      const fontHashRaw = pickFirstDefined(pkg.fontHash, metadata.fontHash);
      const fontKerning = normalizeFontKerningMode(pkg.fontKerning, undefined);
      const measureRule = pkg.measureRule || FBM_MEASURE_RULE_GLYPH0_PLUS_KERN;
      const excludedCodePoints = Array.isArray(metadata.excludedCodePoints) ? metadata.excludedCodePoints.slice() : [];
      const screeningRule = metadata.screeningRule || '';
      const hasScreeningEvidence = Boolean(
        (Array.isArray(metadata.screeningOptions) ? true : false)
        || screeningRule.startsWith('context-additivity-screen')
        || metadata.screeningRounds !== undefined
        || pkg.contextStable === true
        || metadata.contextStable === true
        || metadata.contextStability === 'verified'
        || metadata.contextStability === 'context-additivity-screen-v1',
      );
      const contextStable = metadata.contextStable !== false && pkg.contextStable !== false && hasScreeningEvidence;

      return {
        ok: true,
        kind: 'fbm1-snapshot',
        table: pkg,
        letterSpacingBasisPx,
        bakedLetterSpacingPx: letterSpacingBasisPx,
        baseAdvanceOf: (cp) => lookupRunAdvance(runs, cp),
        rawBaseAdvanceOf: (cp) => lookupRunAdvance(runs, cp),
        hasKernPairs: kernPairs.length > 0,
        rawKernOf: (l, r) => kernMap.get(l * CODE_POINT_RADIX + r) || 0,
        kernOf: (l, r) => {
          if (!kerningEnabledFromMode(fontKerning)) return 0;
          return kernMap.get(l * CODE_POINT_RADIX + r) || 0;
        },
        descriptorFacts: {
          fontHash: fontHashRaw,
          fontProfileHash: pkg.fontProfileHash,
          fontProfileHashH1: pkg.fontProfileHashH1,
          fontProfileHashH2: pkg.fontProfileHashH2,
          faceIndex: faceIndexRaw === undefined || faceIndexRaw === null ? undefined : Number(faceIndexRaw),
          fontSizePx,
          letterSpacingPx: letterSpacingBasisPx,
          declaredLetterSpacingPx: parseLetterSpacingPx(pkg.letterSpacingCss, 0),
          letterSpacingCss: pkg.letterSpacingCss,
          fontKerning,
          metricAlgoVersion: pickFirstDefined(pkg.metricAlgoVersion, metadata.metricAlgoVersion),
          environmentTag: pkg.environmentTag || metadata.environmentTag || '',
          fontFamily: pkg.fontFamily,
          fontKeyId: pkg.fontKeyId,
          measureRule,
          metadata,
          referenceProbes: Array.isArray(pkg.referenceProbes) ? pkg.referenceProbes.map((p) => (p && typeof p === 'object' ? { ...p } : p)) : pkg.referenceProbes,
          metricsRev: pkg.metricsRev,
          advancesIncludeLetterSpacing: false,
          hasKerning: kernPairs.length > 0 && kerningEnabledFromMode(fontKerning),
          unitsPerEm: Number(pkg.unitsPerEm || 0),
          metrics: isPlainObject(pkg.fontMetrics) ? { ...pkg.fontMetrics } : (pkg.fontMetrics || {}),
          contextStable,
          contextStabilitySource: contextStable ? 'm56-context-additivity-screen' : 'unscreened-or-missing-evidence',
          excludedCodePoints,
          screeningRule,
          prebakedVerified: pickFirstDefined(pkg.prebakedVerified, metadata.prebakedVerified, false),
        },
      };
    }

    if (kind === 'advance-cache' || kind === 'advance-table') {
      const isStaticTable = kind === 'advance-table' || typeof input.advanceTable === 'function' || input.isStaticAdvanceTable === true;
      const meta = extractAdvanceCacheMetadata(input);
      const defaultFontKeyId = input.defaultFontKeyId !== undefined ? input.defaultFontKeyId : input.fontKeyId;
      const baseAdvanceOf = isStaticTable && typeof input.advanceTable === 'function'
        ? (cp) => input.advanceTable(cp)
        : (cp) => {
          if (typeof input.resolveBaseAdvance === 'function') return input.resolveBaseAdvance(defaultFontKeyId, cp);
          if (typeof input.getCharAdvance === 'function') return input.getCharAdvance(defaultFontKeyId, cp);
          return undefined;
        };
      const fontKerning = normalizeFontKerningMode(meta.fontKerning, meta.includeKerning);
      return {
        ok: true,
        kind: isStaticTable ? 'advance-table' : 'advance-cache',
        table: input,
        letterSpacingBasisPx: 0,
        bakedLetterSpacingPx: Number(meta.letterSpacingPx || 0),
        baseAdvanceOf,
        rawBaseAdvanceOf: baseAdvanceOf,
        hasKernPairs: Boolean(input.hasKerning),
        rawKernOf: (l, r) => {
          if (typeof input.kernOf === 'function') return input.kernOf(l, r) || 0;
          if (typeof input.getKerning === 'function') return input.getKerning(defaultFontKeyId, l, r) || 0;
          return 0;
        },
        kernOf: (l, r) => {
          if (!kerningEnabledFromMode(fontKerning)) return 0;
          if (typeof input.kernOf === 'function') return input.kernOf(l, r) || 0;
          if (typeof input.getKerning === 'function') return input.getKerning(defaultFontKeyId, l, r) || 0;
          return 0;
        },
        descriptorFacts: {
          fontHash: meta.fontHash,
          fontProfileHash: meta.fontProfileHash,
          faceIndex: meta.faceIndex !== undefined ? Number(meta.faceIndex) : undefined,
          fontSizePx: meta.fontSizePx !== undefined ? Number(meta.fontSizePx) : undefined,
          letterSpacingPx: meta.letterSpacingPx !== undefined ? Number(meta.letterSpacingPx) : undefined,
          fontKerning,
          metricAlgoVersion: meta.metricAlgoVersion,
          environmentTag: meta.environmentTag || '',
          metadata: meta.metadata || meta,
          advancesIncludeLetterSpacing: Boolean(meta.advancesIncludeLetterSpacing),
          hasKerning: Boolean(input.hasKerning),
          unitsPerEm: Number(meta.unitsPerEm || 0),
          metrics: meta.metrics || {},
          contextStable: meta.contextStable !== undefined ? Boolean(meta.contextStable) : (isStaticTable ? true : undefined),
          contextStabilitySource: meta.contextStable ? 'bound-authority' : (isStaticTable ? 'static-advance-table' : 'unverified-advance-cache'),
          prebakedVerified: Boolean(meta.prebakedVerified),
          generationSource: meta.generationSource,
          defaultFontKeyId,
        },
      };
    }

    return { ok: false, reasonCode: 'SNAPSHOT_KIND_UNSUPPORTED', message: `unsupported snapshot kind ${String(kind)}` };
  } catch (err) {
    return {
      ok: false,
      reasonCode: err instanceof SnapshotDecodeError ? 'SNAPSHOT_DECODE_FAILED' : 'SNAPSHOT_INVALID',
      message: err && err.message ? err.message : String(err),
    };
  }
}

function toByteViewSafe(input) {
  try {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } catch {
    return null;
  }
  return null;
}
