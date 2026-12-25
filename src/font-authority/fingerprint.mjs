import { readSfntFaceInfo, resolveSfntOffset } from '../font-shaper-rs/sfnt-info.mjs';

export const FNV1A32_OFFSET_BASIS = 0x811c9dc5;
export const FNV1A32_PRIME = 0x01000193;

export function toByteView(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('expected Uint8Array, ArrayBuffer, or ArrayBufferView');
}

export function fnv1a32(input, start = 0, end = undefined) {
  const bytes = toByteView(input);
  const clampIndex = (value, fallback) => {
    const n = value === undefined ? fallback : Number(value);
    if (Number.isNaN(n)) return fallback === bytes.byteLength ? bytes.byteLength : 0;
    return Math.min(bytes.byteLength, Math.max(0, Math.trunc(n)));
  };
  const from = clampIndex(start, 0);
  const to = clampIndex(end, bytes.byteLength);
  let hash = FNV1A32_OFFSET_BASIS;
  for (let i = from; i < to; i += 1) {
    hash ^= bytes[i] & 0xff;
    hash = Math.imul(hash, FNV1A32_PRIME) >>> 0;
  }
  return hash >>> 0;
}

export function fnv1a32Hex(input) {
  return toHex32(fnv1a32(input));
}

export function toHex32(value) {
  return (Number(value) >>> 0).toString(16).padStart(8, '0');
}

function tagText(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
}

export function listSfntTables(fontBytes, faceIndex = 0) {
  const bytes = toByteView(fontBytes);
  let sfntOffset;
  try {
    sfntOffset = resolveSfntOffset(bytes, faceIndex);
  } catch {
    return [];
  }
  if (sfntOffset < 0 || sfntOffset + 12 > bytes.byteLength) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(sfntOffset + 4, false);
  if (sfntOffset + 12 + numTables * 16 > bytes.byteLength) return [];
  const tables = [];
  for (let i = 0; i < numTables; i += 1) {
    const rec = sfntOffset + 12 + i * 16;
    const tag = tagText(bytes, rec);
    const checkSum = view.getUint32(rec + 4, false);
    const offset = view.getUint32(rec + 8, false);
    const length = view.getUint32(rec + 12, false);
    if (offset > bytes.byteLength || length > bytes.byteLength - offset) continue;
    tables.push({ tag, checkSum, offset, length });
  }
  tables.sort((a, b) => (a.tag < b.tag ? -1 : (a.tag > b.tag ? 1 : 0)));
  return tables;
}

export function computeTableFingerprint(tables, bytes) {
  let hash = FNV1A32_OFFSET_BASIS;
  const feedByte = (b) => {
    hash ^= b & 0xff;
    hash = Math.imul(hash, FNV1A32_PRIME) >>> 0;
  };
  const feedU32Be = (v) => {
    const n = Number(v) >>> 0;
    feedByte((n >>> 24) & 0xff);
    feedByte((n >>> 16) & 0xff);
    feedByte((n >>> 8) & 0xff);
    feedByte(n & 0xff);
  };
  for (const t of tables) {
    for (let i = 0; i < 4; i += 1) feedByte(t.tag.charCodeAt(i));
    feedU32Be(t.length);
    feedU32Be(t.checkSum);
    for (let p = t.offset; p < t.offset + t.length; p += 1) feedByte(bytes[p]);
  }
  return hash >>> 0;
}

export function computeFontFingerprint(fontBytes, faceIndex = 0) {
  const bytes = toByteView(fontBytes);
  const face = Number(faceIndex);
  if (!Number.isInteger(face) || face < 0 || face > 0xffffffff) {
    throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${faceIndex}`);
  }
  const fontHash = fnv1a32(bytes);
  const tables = listSfntTables(bytes, face);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let headCheckSumAdjustment = 0;
  for (const t of tables) {
    if (t.tag === 'head' && t.length >= 12 && t.offset + 12 <= bytes.byteLength) {
      headCheckSumAdjustment = view.getUint32(t.offset + 8, false) >>> 0;
      break;
    }
  }
  const tablesHash = tables.length > 0 ? computeTableFingerprint(tables, bytes) : fontHash;
  let sfntInfo = null;
  try {
    sfntInfo = readSfntFaceInfo(bytes, face);
  } catch {
    sfntInfo = null;
  }
  const digest = `fnv:${toHex32(fontHash)}:tbl:${toHex32(tablesHash)}:hca:${toHex32(headCheckSumAdjustment)}`;
  return {
    fontHash,
    fontHashHex: toHex32(fontHash),
    tablesHash,
    tablesHashHex: toHex32(tablesHash),
    headCheckSumAdjustment,
    digest,
    byteLength: bytes.byteLength,
    faceIndex: face,
    unitsPerEm: sfntInfo ? sfntInfo.unitsPerEm : 0,
    familyName: sfntInfo && sfntInfo.familyName ? sfntInfo.familyName : null,
    glyphCount: sfntInfo ? sfntInfo.glyphCount : 0,
    hasGsub: tables.some((t) => t.tag === 'GSUB'),
    hasLiga: hasLigaFeature(bytes, face),
  };
}

export function hasLigaFeature(fontBytes, faceIndex = 0) {
  try {
    const bytes = toByteView(fontBytes);
    const tables = listSfntTables(bytes, faceIndex);
    const gsub = tables.find((t) => t.tag === 'GSUB');
    if (!gsub || gsub.length < 10) return false;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const featureListOffset = view.getUint16(gsub.offset + 6, false);
    const base = gsub.offset + featureListOffset;
    if (base < gsub.offset || base + 2 > gsub.offset + gsub.length || base + 2 > bytes.byteLength) return false;
    const featureCount = view.getUint16(base, false);
    if (base + 2 + featureCount * 6 > gsub.offset + gsub.length || base + 2 + featureCount * 6 > bytes.byteLength) return false;
    for (let i = 0; i < featureCount; i += 1) {
      if (tagText(bytes, base + 2 + i * 6) === 'liga') return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeHashValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff) {
    return { kind: 'u32', value: value >>> 0, hex: toHex32(value) };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return { kind: 'empty', value: trimmed, hex: null };
    const s = trimmed.toLowerCase();
    if (s.startsWith('0x') && /^[0-9a-f]{1,8}$/.test(s.slice(2))) {
      const n = parseInt(s.slice(2), 16) >>> 0;
      return { kind: 'u32', value: n, hex: toHex32(n) };
    }
    if (/^[0-9a-f]{8}$/.test(s)) {
      return { kind: 'u32', value: parseInt(s, 16) >>> 0, hex: toHex32(parseInt(s, 16)) };
    }
    return { kind: 'string', value: trimmed, hex: null };
  }
  return { kind: 'raw', value };
}

export function hashValuesEqual(a, b) {
  const na = normalizeHashValue(a);
  const nb = normalizeHashValue(b);
  if (!na || !nb) return false;
  if (na.kind === 'u32' && nb.kind === 'u32') return na.value === nb.value;
  if (na.kind === 'u32' && nb.kind === 'string') {
    const other = normalizeHashValue(nb.value.trim());
    return other !== null && other.kind === 'u32' && other.value === na.value;
  }
  if (na.kind === 'string' && nb.kind === 'u32') return hashValuesEqual(b, a);
  if (na.kind === 'string' && nb.kind === 'string') return na.value === nb.value;
  return false;
}
