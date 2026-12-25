export const RFA1_MAGIC = 'RFA1';
export const RFA1_VERSION = 1;
export const RFA1_HEADER_BYTES = 96;
export const RFA1_FLAG_KERN = 1 << 0;

const RFA1_KNOWN_FLAGS = RFA1_FLAG_KERN;
const MAX_CODE_POINT = 0x10ffff;
const MAGIC_BYTES = [0x52, 0x46, 0x41, 0x31];

export function fnv1a32Bytes(bytes, start = 0, end = bytes.length) {
  let hash = 0x811c9dc5;
  for (let i = start; i < end; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function align4(n) {
  return (n + 3) & ~3;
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
  if (value >= 0xd800 && value <= 0xdfff) {
    throw new RangeError(`${label}: surrogate code point U+${value.toString(16).toUpperCase()} (0x${value.toString(16)}) is not a valid character`);
  }
  return value;
}

function finiteF32(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number, got ${typeof value} ${String(value)}`);
  }
  const f = Math.fround(value);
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

function sha256PrefixLo(fontSha256) {
  if (fontSha256 === undefined || fontSha256 === null || fontSha256 === '') return 0;
  const hex = String(fontSha256).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new RangeError(`fontSha256 must be a 64-char hex string, got ${fontSha256}`);
  }
  return parseInt(hex.slice(0, 8), 16) >>> 0;
}

function normalizeAdvancesInput(data) {
  const cpsSource = data.codePoints ?? data.codePointU32 ?? data.advancesCodePoints;
  const advSource = data.advances ?? data.advanceF32 ?? data.advanceData;
  if (cpsSource == null || advSource == null || typeof cpsSource.length !== 'number' || typeof advSource.length !== 'number') {
    throw new TypeError('encodeRfa1 requires parallel codePoints and advances array-likes');
  }
  if (cpsSource.length !== advSource.length) {
    throw new RangeError(`codePoints length ${cpsSource.length} != advances length ${advSource.length}`);
  }
  const explicitMapped = data.mappedFlags != null;
  if (explicitMapped && (typeof data.mappedFlags.length !== 'number' || data.mappedFlags.length !== cpsSource.length)) {
    throw new RangeError(`mappedFlags length must equal codePoint count ${cpsSource.length}, got ${data.mappedFlags.length}`);
  }
  const triples = [];
  for (let i = 0; i < cpsSource.length; i += 1) {
    const cp = assertCodePoint(cpsSource[i], `codePoints[${i}]`);
    const adv = finiteF32(advSource[i], `advances[${i}]`);
    const flag = explicitMapped ? (data.mappedFlags[i] ? 1 : 0) : -1;
    triples.push([cp, adv, flag]);
  }
  triples.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < triples.length; i += 1) {
    if (triples[i][0] === triples[i - 1][0]) {
      throw new RangeError(`duplicate codePoint ${triples[i][0]} in advances input`);
    }
  }
  return triples;
}

function normalizeKernInput(data, defaultIncludeKerning) {
  const source = data.kernPairs ?? data.kern ?? null;
  const includeKerning = data.includeKerning !== undefined ? Boolean(data.includeKerning) : defaultIncludeKerning;
  const byKey = new Map();
  if (source != null) {
    const insert = (lRaw, rRaw, vRaw) => {
      const l = assertCodePoint(Number(lRaw), 'kern leftCp');
      const r = assertCodePoint(Number(rRaw), 'kern rightCp');
      const v = finiteF32(vRaw, `kern(${l},${r})`);
      if (v === 0) return;
      const key = l * 0x110000 + r;
      if (byKey.has(key)) throw new RangeError(`duplicate kern pair (${l}, ${r})`);
      byKey.set(key, [l, r, v]);
    };
    if (Array.isArray(source) || ArrayBuffer.isView(source) || (source && typeof source !== 'string' && typeof source[Symbol.iterator] === 'function')) {
      for (const item of source) {
        if (Array.isArray(item) || ArrayBuffer.isView(item)) {
          if (item.length < 3) throw new RangeError('kernPairs tuples must be [leftCp, rightCp, value]');
          insert(item[0], item[1], item[2]);
        } else if (item && typeof item === 'object') {
          insert(item.leftCp ?? item.left, item.rightCp ?? item.right, item.value ?? item.kern ?? item.adjust);
        } else {
          throw new TypeError('unsupported kernPairs item');
        }
      }
    } else {
      throw new TypeError('kernPairs must be an iterable of [leftCp, rightCp, value]');
    }
  }
  const sorted = Array.from(byKey.values()).sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  if (!includeKerning || sorted.length === 0) return [];
  return sorted;
}

export function encodeRfa1(input = {}) {
  if (input == null || typeof input !== 'object') throw new TypeError('encodeRfa1 input must be an object');
  const advPairs = normalizeAdvancesInput(input);
  const includeKerningDefault = input.includeKerning !== undefined ? Boolean(input.includeKerning) : true;
  const kernTriples = normalizeKernInput(input, includeKerningDefault);
  const n = advPairs.length;
  const k = kernTriples.length;

  const faceIndex = assertU32(input.faceIndex !== undefined ? input.faceIndex : 0, 'faceIndex');
  const fontSizePx = finiteF32(input.fontSizePx !== undefined ? input.fontSizePx : 16, 'fontSizePx');
  if (fontSizePx < 0) throw new RangeError(`fontSizePx must be >= 0, got ${fontSizePx}`);
  const unitsPerEmRaw = input.unitsPerEm !== undefined ? input.unitsPerEm : 0;
  const unitsPerEm = finiteF32(unitsPerEmRaw, 'unitsPerEm');
  if (unitsPerEm < 0) throw new RangeError(`unitsPerEm must be >= 0, got ${unitsPerEm}`);

  const ascentPx = finiteF32(input.ascentPx !== undefined ? input.ascentPx : (input.metrics && input.metrics.ascentPx) || 0, 'ascentPx');
  const descentPx = finiteF32(input.descentPx !== undefined ? input.descentPx : (input.metrics && input.metrics.descentPx) || 0, 'descentPx');
  const lineGapPx = finiteF32(input.lineGapPx !== undefined ? input.lineGapPx : (input.metrics && input.metrics.lineGapPx) || 0, 'lineGapPx');
  const normalLineHeightPx = finiteF32(
    input.normalLineHeightPx !== undefined ? input.normalLineHeightPx : (input.metrics && input.metrics.normalLineHeightPx !== undefined ? input.metrics.normalLineHeightPx : (input.metrics && input.metrics.lineHeightPx) || 0),
    'normalLineHeightPx',
  );
  const letterSpacingPx = finiteF32(input.letterSpacingPx !== undefined ? input.letterSpacingPx : (input.letterSpacing !== undefined ? input.letterSpacing : 0), 'letterSpacingPx');
  const glyph0AdvancePx = finiteF32(input.glyph0AdvancePx !== undefined ? input.glyph0AdvancePx : 0, 'glyph0AdvancePx');
  const fontHash = assertU32(input.fontHash !== undefined ? input.fontHash : 0, 'fontHash');
  let fontSha256Lo;
  if (input.fontSha256 !== undefined && input.fontSha256 !== null && input.fontSha256 !== '') {
    fontSha256Lo = sha256PrefixLo(input.fontSha256);
    if (input.fontSha256Lo !== undefined && assertU32(input.fontSha256Lo, 'fontSha256Lo') !== fontSha256Lo) {
      throw new RangeError('fontSha256Lo conflicts with the fontSha256 prefix (the header value must match the full digest)');
    }
  } else {
    fontSha256Lo = input.fontSha256Lo !== undefined ? assertU32(input.fontSha256Lo, 'fontSha256Lo') : 0;
  }

  let mappedFlags = null;
  if (input.mappedFlags != null) {
    mappedFlags = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) mappedFlags[i] = advPairs[i][2] > 0 ? 1 : 0;
  } else if (input.fontBytes !== undefined && input.fontBytes !== null) {
    const fontBytes = toByteView(input.fontBytes, 'fontBytes');
    const cmapChecker = createCmapGlyphMapper(fontBytes, faceIndex);
    mappedFlags = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) mappedFlags[i] = cmapChecker(advPairs[i][0]) ? 1 : 0;
  }

  const codePointByteOffset = RFA1_HEADER_BYTES;
  const advanceByteOffset = codePointByteOffset + 4 * n;
  const mappedByteOffset = advanceByteOffset + 4 * n;
  const kernByteOffset = align4(mappedByteOffset + n);
  const totalByteLength = align4(kernByteOffset + 12 * k);

  const out = new Uint8Array(totalByteLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(MAGIC_BYTES, 0);
  dv.setUint32(4, RFA1_VERSION, true);
  dv.setUint32(8, faceIndex, true);
  const flags = (k > 0 ? RFA1_FLAG_KERN : 0) & RFA1_KNOWN_FLAGS;
  dv.setUint32(12, flags, true);
  dv.setUint32(16, RFA1_HEADER_BYTES, true);
  dv.setUint32(20, totalByteLength, true);
  dv.setFloat32(24, unitsPerEm, true);
  dv.setFloat32(28, fontSizePx, true);
  dv.setFloat32(32, ascentPx, true);
  dv.setFloat32(36, descentPx, true);
  dv.setFloat32(40, lineGapPx, true);
  dv.setFloat32(44, normalLineHeightPx, true);
  dv.setUint32(48, n, true);
  dv.setUint32(52, k, true);
  dv.setFloat32(56, letterSpacingPx, true);
  dv.setFloat32(60, glyph0AdvancePx, true);
  dv.setUint32(64, fontHash, true);
  dv.setUint32(68, fontSha256Lo, true);
  dv.setUint32(72, 0, true);
  dv.setUint32(76, codePointByteOffset, true);
  dv.setUint32(80, codePointByteOffset, true);
  dv.setUint32(84, advanceByteOffset, true);
  dv.setUint32(88, kernByteOffset, true);
  dv.setUint32(92, 0, true);

  for (let i = 0; i < n; i += 1) {
    dv.setUint32(codePointByteOffset + i * 4, advPairs[i][0], true);
    dv.setFloat32(advanceByteOffset + i * 4, advPairs[i][1], true);
    if (mappedFlags != null) {
      const flagByte = mappedFlags[i] ? 1 : 0;
      out[mappedByteOffset + i] = flagByte;
    }
  }
  for (let i = 0; i < k; i += 1) {
    dv.setUint32(kernByteOffset + i * 4, kernTriples[i][0], true);
    dv.setUint32(kernByteOffset + 4 * k + i * 4, kernTriples[i][1], true);
    dv.setFloat32(kernByteOffset + 8 * k + i * 4, kernTriples[i][2], true);
  }

  const checksum = fnv1a32Bytes(out, RFA1_HEADER_BYTES, totalByteLength);
  dv.setUint32(72, checksum, true);
  return out;
}

export const encodeRfa1Binary = encodeRfa1;

export function createCmapGlyphMapper(fontBytes, faceIndex = 0) {
  const b = toByteView(fontBytes, 'fontBytes');
  if (b.byteLength < 12) return () => false;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let base = 0;
  const tag0 = dv.getUint32(0, false);
  if (tag0 === 0x74746366) {
    if (!Number.isInteger(faceIndex) || faceIndex < 0) return () => false;
    const numFonts = dv.getUint32(8, false);
    if (faceIndex >= numFonts || 12 + faceIndex * 4 + 4 > b.byteLength) return () => false;
    base = dv.getUint32(12 + faceIndex * 4, false);
  } else if (faceIndex !== 0) {
    return () => false;
  }
  if (base + 12 > b.byteLength) return () => false;
  const numTables = dv.getUint16(base + 4, false);
  let cmapOff = -1;
  for (let i = 0; i < numTables; i += 1) {
    const rec = base + 12 + i * 16;
    if (rec + 16 > b.byteLength) return () => false;
    if (b[rec] === 0x63 && b[rec + 1] === 0x6d && b[rec + 2] === 0x61 && b[rec + 3] === 0x70) {
      cmapOff = dv.getUint32(rec + 8, false);
      break;
    }
  }
  if (cmapOff < 0 || cmapOff + 4 > b.byteLength) return () => false;

  const numSub = dv.getUint16(cmapOff + 2, false);
  const subtables = [];
  for (let s = 0; s < numSub; s += 1) {
    const er = cmapOff + 4 + s * 8;
    if (er + 8 > b.byteLength) continue;
    const plat = dv.getUint16(er, false);
    const enc = dv.getUint16(er + 2, false);
    const so = cmapOff + dv.getUint32(er + 4, false);
    if (so + 4 > b.byteLength) continue;
    const fmt = dv.getUint16(so, false);
    let isUnicode = false;
    if (plat === 0) isUnicode = true;
    else if (plat === 3) {
      if (enc === 1) isUnicode = true;
      else if (enc === 10 && (fmt === 12 || fmt === 13)) isUnicode = true;
    }
    if (isUnicode) subtables.push({ so, fmt });
  }

  const subtableGlyphId = (st, cp) => {
    const so = st.so;
    const fmt = st.fmt;
    if (fmt === 0) {
      if (cp > 0xff || so + 6 + cp >= b.byteLength) return 0;
      return b[so + 6 + cp];
    }
    if (fmt === 4) {
      if (cp > 0xffff || so + 14 > b.byteLength) return 0;
      const segCount = dv.getUint16(so + 6, false) >>> 1;
      if (segCount === 0) return 0;
      const endOff = so + 14;
      const roOff = endOff + segCount * 6 + 2;
      if (segCount >= 0x8000 || roOff + segCount * 2 > b.byteLength) return 0;
      const startOff = endOff + segCount * 2 + 2;
      const deltaOff = startOff + segCount * 2;
      let lo = 0;
      let hi = segCount - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const endCp = dv.getUint16(endOff + mid * 2, false);
        if (endCp < cp) lo = mid + 1;
        else {
          found = mid;
          hi = mid - 1;
        }
      }
      if (found < 0) return 0;
      const startCp = dv.getUint16(startOff + found * 2, false);
      if (startCp > cp) return 0;
      const delta = dv.getInt16(deltaOff + found * 2, false);
      const ro = dv.getUint16(roOff + found * 2, false);
      if (ro === 0) return (cp + delta) & 0xffff;
      if (ro === 0xffff) return 0;
      const pos = roOff + found * 2 + ro + (cp - startCp) * 2;
      if (pos + 2 > b.byteLength) return 0;
      const gv = dv.getUint16(pos, false);
      return gv === 0 ? 0 : ((gv + delta) & 0xffff);
    }
    if (fmt === 6) {
      if (so + 10 > b.byteLength) return 0;
      const first = dv.getUint16(so + 6, false);
      const count = dv.getUint16(so + 8, false);
      if (cp < first || cp >= first + count) return 0;
      const pos = so + 10 + (cp - first) * 2;
      if (pos + 2 > b.byteLength) return 0;
      return dv.getUint16(pos, false);
    }
    if (fmt === 10) {
      if (so + 20 > b.byteLength) return 0;
      const first = dv.getUint32(so + 12, false);
      const count = dv.getUint32(so + 16, false);
      const idx = cp - first;
      if (idx < 0 || idx >= count) return 0;
      const pos = so + 20 + idx * 2;
      if (pos + 2 > b.byteLength) return 0;
      return dv.getUint16(pos, false);
    }
    if (fmt === 12 || fmt === 13) {
      if (so + 16 > b.byteLength) return 0;
      const nGroups = dv.getUint32(so + 12, false);
      let lo = 0;
      let hi = nGroups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const go = so + 16 + mid * 12;
        if (go + 12 > b.byteLength) return 0;
        const sc = dv.getUint32(go, false);
        const ec = dv.getUint32(go + 4, false);
        if (cp < sc) hi = mid - 1;
        else if (cp > ec) lo = mid + 1;
        else {
          const sg = dv.getUint32(go + 8, false);
          const id = fmt === 12 ? sg + (cp - sc) : sg;
          return id <= 0xffff ? id : 0;
        }
      }
      return 0;
    }
    return 0;
  };

  return (codePoint) => {
    const cp = Number(codePoint);
    if (!Number.isInteger(cp) || cp < 0 || cp > MAX_CODE_POINT || (cp >= 0xd800 && cp <= 0xdfff)) return false;
    for (let i = 0; i < subtables.length; i += 1) {
      if (subtableGlyphId(subtables[i], cp) !== 0) return true;
    }
    return false;
  };
}

export function readHheaVerticalUnits(fontBytes, faceIndex = 0) {
  const b = toByteView(fontBytes, 'fontBytes');
  if (b.byteLength < 12) throw new RangeError('fontBytes too short for sfnt header');
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let base = 0;
  if (dv.getUint32(0, false) === 0x74746366) {
    const numFonts = dv.getUint32(8, false);
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= numFonts) {
      throw new RangeError(`faceIndex ${faceIndex} out of range for TTC with ${numFonts} faces`);
    }
    base = dv.getUint32(12 + faceIndex * 4, false);
  } else if (faceIndex !== 0) {
    throw new RangeError(`faceIndex ${faceIndex} requested on non-TTC font`);
  }
  if (base + 12 > b.byteLength) throw new RangeError('fontBytes truncated sfnt offset table');
  const numTables = dv.getUint16(base + 4, false);
  for (let i = 0; i < numTables; i += 1) {
    const rec = base + 12 + i * 16;
    if (rec + 16 > b.byteLength) throw new RangeError('fontBytes truncated table directory');
    if (b[rec] === 0x68 && b[rec + 1] === 0x68 && b[rec + 2] === 0x65 && b[rec + 3] === 0x61) {
      const tOff = dv.getUint32(rec + 8, false);
      if (tOff + 36 > b.byteLength) throw new RangeError('fontBytes truncated hhea table');
      return {
        ascenderUnits: dv.getInt16(tOff + 4, false),
        descenderUnits: dv.getInt16(tOff + 6, false),
        lineGapUnits: dv.getInt16(tOff + 8, false),
      };
    }
  }
  throw new RangeError('fontBytes missing hhea table');
}
