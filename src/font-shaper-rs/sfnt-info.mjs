const TAG_TTC = 0x74746366;
const TAG_OTTO = 0x4f54544f;
const TAG_TRUE = 0x74727565;

const TYPE_ERROR_MESSAGE = 'fontBytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView';

function isArrayBufferLike(value) {
  try {
    new DataView(value);
    return true;
  } catch {
    return false;
  }
}

function asBytes(input) {
  if (input instanceof Uint8Array) {
    // A view over a detached buffer reports byteLength 0 without throwing,
    // so probe the buffer itself; construction on a detached buffer throws
    // on every Node version without relying on `.detached` existing.
    try {
      const probe = new DataView(input.buffer);
      void probe;
    } catch {
      throw new TypeError(TYPE_ERROR_MESSAGE);
    }
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    try {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } catch {
      throw new TypeError(TYPE_ERROR_MESSAGE);
    }
  }
  if (isArrayBufferLike(input)) {
    try {
      return new Uint8Array(input);
    } catch {
      throw new TypeError(TYPE_ERROR_MESSAGE);
    }
  }
  throw new TypeError(TYPE_ERROR_MESSAGE);
}

function normalizeFaceIndex(value) {
  let face;
  if (typeof value === 'number') {
    face = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    face = trimmed === '' ? NaN : Number(trimmed);
  } else {
    face = NaN;
  }
  if (!Number.isInteger(face) || face < 0 || face > 0xffffffff) {
    let got;
    try {
      got = String(value);
    } catch {
      got = '(unprintable)';
    }
    throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${got}`);
  }
  return face === 0 ? 0 : face;
}

function tagAt(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function asciiTag(tagNumber) {
  return String.fromCharCode(
    (tagNumber >>> 24) & 0xff,
    (tagNumber >>> 16) & 0xff,
    (tagNumber >>> 8) & 0xff,
    tagNumber & 0xff,
  );
}

function findTableLenient(bytes, sfntOffset, tagText) {
  // Optional tables (cmap/name/hmtx): an out-of-bounds directory record is
  // "absent", never a reason to discard the whole face.
  try {
    return findTable(bytes, sfntOffset, tagText);
  } catch {
    return null;
  }
}

function findTable(bytes, sfntOffset, tagText) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const claimed = view.getUint16(sfntOffset + 4, false);
  const wanted = asciiTagFromText(tagText);
  // Search only records that fit inside the buffer, never the header's
  // claimed count: an overclaimed numTables must not push the walk into a
  // RangeError once every real record has been scanned (and garbage bytes
  // past the directory must never be mistaken for records). Overflow-safe:
  // JS doubles keep these magnitudes exact, but use subtraction form so the
  // comparisons stay correct for any claimed/length combination.
  const available = Math.max(0, Math.floor((bytes.byteLength - (sfntOffset + 12)) / 16));
  const numTables = Math.min(claimed, available);
  for (let i = 0; i < numTables; i += 1) {
    const rec = sfntOffset + 12 + i * 16;
    if (tagAt(bytes, rec) === wanted) {
      const offset = view.getUint32(rec + 8, false);
      const length = view.getUint32(rec + 12, false);
      if (length > bytes.byteLength - offset) throw new RangeError(`sfnt table ${tagText} out of bounds`);
      return { offset, length };
    }
  }
  return null;
}

function readHmtxAdvances(bytes, view, hmtxTable, numberOfHMetrics, glyphCount) {
  // Per the sfnt spec every metric field is big-endian. The hmtx table holds
  // `numberOfHMetrics` (advanceWidth u16, lsb i16) pairs followed by left
  // side bearings for the remaining glyphs; the LAST advance pair repeats
  // for glyphs at/after numberOfHMetrics. Only advances inside both the
  // declared hmtx length and the physical buffer are exposed — a truncated
  // hmtx yields a shorter advance list (never garbage from neighbouring
  // tables), and glyphs past the returned list have no honest advance.
  if (!hmtxTable) return [];
  const { offset, length } = hmtxTable;
  const wanted = glyphCount;
  const advances = [];
  if (wanted <= 0) return advances;
  // Whole pairs that fit the declared length, within the buffer.
  const fitPairs = Math.min(
    Math.floor(length / 4),
    Math.floor(Math.max(0, bytes.byteLength - offset) / 4),
    numberOfHMetrics,
  );
  for (let gid = 0; gid < Math.min(wanted, fitPairs); gid += 1) {
    advances.push(view.getUint16(offset + gid * 4, false));
  }
  // Glyphs beyond the long-metric array share the last advance a valid
  // pair can carry, but only when that pair lies inside the table.
  if (advances.length > 0 && advances.length < wanted) {
    const last = advances[advances.length - 1];
    while (advances.length < wanted) advances.push(last);
  }
  return advances;
}

function asciiTagFromText(text) {
  return (
    (text.charCodeAt(0) << 24)
    | (text.charCodeAt(1) << 16)
    | (text.charCodeAt(2) << 8)
    | text.charCodeAt(3)
  ) >>> 0;
}

function pickCmapSubtable(cmapOffset, cmapLength, view, bytes) {
  if (cmapLength < 4) return null;
  const cmapEnd = Math.min(cmapOffset + cmapLength, bytes.byteLength);
  const numTables = view.getUint16(cmapOffset + 2, false);
  let bestOffset = -1;
  let bestScore = -1;
  let bestFormat = 0;
  for (let i = 0; i < numTables; i += 1) {
    const rec = cmapOffset + 4 + i * 8;
    if (rec + 8 > cmapEnd) continue;
    const platformId = view.getUint16(rec, false);
    const encodingId = view.getUint16(rec + 2, false);
    const subOffset = view.getUint32(rec + 4, false);
    const absolute = cmapOffset + subOffset;
    if (absolute + 2 > cmapEnd || absolute < cmapOffset || absolute >= cmapEnd) continue;
    const format = view.getUint16(absolute, false);
    let score = -1;
    if (format === 12 && ((platformId === 3 && encodingId === 10) || platformId === 0)) score = 100;
    else if (format === 4 && ((platformId === 3 && encodingId === 1) || platformId === 0)) score = 50;
    else if (format === 12) score = 40;
    else if (format === 4) score = 20;
    if (score > bestScore) {
      bestScore = score;
      bestOffset = absolute;
      bestFormat = format;
    }
  }
  if (bestOffset < 0) return null;
  return { offset: bestOffset, format: bestFormat };
}

function readFamilyFromName(bytes, nameTable) {
  if (!nameTable) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { offset, length } = nameTable;
  if (length < 6 || offset + length > bytes.byteLength) return null;
  const count = view.getUint16(offset + 2, false);
  const stringOffset = view.getUint16(offset + 4, false);
  let best = null;
  let bestScore = -1;
  for (let i = 0; i < count; i += 1) {
    const rec = offset + 6 + i * 12;
    if (rec + 12 > offset + length) break;
    const platformId = view.getUint16(rec, false);
    const languageId = view.getUint16(rec + 4, false);
    const nameId = view.getUint16(rec + 6, false);
    const strLen = view.getUint16(rec + 8, false);
    const strOff = view.getUint16(rec + 10, false);
    if (nameId !== 1 && nameId !== 16) continue;
    const start = offset + stringOffset + strOff;
    if (strOff < 0 || start < offset || start + strLen > offset + length) continue;
    let value = '';
    if (platformId === 3 || platformId === 0) {
      if (strLen % 2 !== 0) continue;
      for (let p = 0; p < strLen; p += 2) {
        value += String.fromCharCode(view.getUint16(start + p, false));
      }
    } else {
      for (let p = 0; p < strLen; p += 1) value += String.fromCharCode(bytes[start + p]);
      value = value.replace(/[^\x20-\x7e]/g, '');
    }
    value = value.trim();
    if (!value) continue;
    let score = nameId === 16 ? 40 : 20;
    if (platformId === 3) score += 10;
    if (platformId === 3 && languageId === 0x0409) score += 5;
    if (score > bestScore) {
      bestScore = score;
      best = value;
    }
  }
  return best;
}

export function resolveSfntOffset(fontBytes, faceIndex = 0) {
  const bytes = asBytes(fontBytes);
  const face = normalizeFaceIndex(faceIndex);
  if (bytes.byteLength < 12) throw new RangeError('font bytes shorter than sfnt header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, false);
  if (magic === TAG_TTC) {
    const numFonts = view.getUint32(8, false);
    if (face >= numFonts) return -1;
    const offsetPos = 12 + face * 4;
    if (offsetPos + 4 > bytes.byteLength) return -1;
    const sfntOffset = view.getUint32(offsetPos, false);
    if (sfntOffset + 12 > bytes.byteLength) return -1;
    return sfntOffset;
  }
  if (face !== 0) return -1;
  if (magic !== 0x00010000 && magic !== TAG_OTTO && magic !== TAG_TRUE) return -1;
  return 0;
}

export function readSfntFaceInfo(fontBytes, faceIndex = 0) {
  const bytes = asBytes(fontBytes);
  const sfntOffset = resolveSfntOffset(bytes, faceIndex);
  if (sfntOffset < 0) return null;
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // The claimed directory must fit the buffer before ANY record is
    // trusted: an overclaimed numTables is a corrupt header, not a search
    // limit. (findTable still clamps its walk defensively.)
    const claimedTables = view.getUint16(sfntOffset + 4, false);
    if (claimedTables * 16 > bytes.byteLength - (sfntOffset + 12)) return null;
    const head = findTable(bytes, sfntOffset, 'head');
    const hhea = findTable(bytes, sfntOffset, 'hhea');
    const maxp = findTable(bytes, sfntOffset, 'maxp');
    if (!head || !hhea || !maxp) return null;
    if (head.length < 20 || hhea.length < 36 || maxp.length < 6) return null;
    const unitsPerEm = view.getUint16(head.offset + 18, false);
    const ascenderUnits = view.getInt16(hhea.offset + 4, false);
    const descenderUnits = view.getInt16(hhea.offset + 6, false);
    const lineGapUnits = view.getInt16(hhea.offset + 8, false);
    const numberOfHMetrics = view.getUint16(hhea.offset + 34, false);
    const glyphCount = view.getUint16(maxp.offset + 4, false);
    // cmap/name are optional: a directory record pointing out of bounds is
    // treated as absent (format 0 / no family) instead of discarding face
    // metrics that are themselves fully in bounds. The required trio above
    // still fails the face (via findTable's RangeError -> null, or the
    // length guards below).
    const cmap = findTableLenient(bytes, sfntOffset, 'cmap');
    const sub = cmap ? pickCmapSubtable(cmap.offset, cmap.length, view, bytes) : null;
    const nameTable = findTableLenient(bytes, sfntOffset, 'name');
    const familyName = readFamilyFromName(bytes, nameTable);
    const hmtx = findTableLenient(bytes, sfntOffset, 'hmtx');
    const advances = readHmtxAdvances(bytes, view, hmtx, numberOfHMetrics, glyphCount);
    return {
      faceIndex: normalizeFaceIndex(faceIndex),
      unitsPerEm,
      ascenderUnits,
      descenderUnits,
      lineGapUnits,
      numberOfHMetrics,
      glyphCount,
      advances,
      familyName,
      cmapFormat: sub ? sub.format : 0,
      _cmapOffset: sub ? sub.offset : -1,
    };
  } catch {
    return null;
  }
}

export function createSfntGlyphLookup(fontBytes, faceIndex = 0) {
  const bytes = asBytes(fontBytes);
  const info = readSfntFaceInfo(bytes, faceIndex);
  if (!info || info._cmapOffset < 0) {
    return { info, hasGlyph: () => false, glyphIndexOf: () => 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const base = info._cmapOffset;
  const format = info.cmapFormat;
  let subLength = bytes.byteLength - base;
  try {
    subLength = format === 12 ? view.getUint32(base + 4, false) : view.getUint16(base + 2, false);
  } catch {
    subLength = 0;
  }
  const end = base + subLength;
  let cmapEnd = bytes.byteLength;
  try {
    const sfntOffset = resolveSfntOffset(bytes, faceIndex);
    const cmapTable = sfntOffset >= 0 ? findTable(bytes, sfntOffset, 'cmap') : null;
    if (cmapTable) cmapEnd = Math.min(bytes.byteLength, cmapTable.offset + cmapTable.length);
  } catch {
    cmapEnd = base;
  }
  const safeEnd = Math.min(end, bytes.byteLength, cmapEnd);
  const glyphCount = info.glyphCount;

  let format4 = null;
  if (format === 4 && base + 16 <= safeEnd) {
    const segCountX2 = view.getUint16(base + 6, false);
    const segCount = segCountX2 >>> 1;
    const endCodeOff = base + 14;
    const startCodeOff = endCodeOff + segCountX2 + 2;
    const idDeltaOff = startCodeOff + segCountX2;
    const idRangeOffsetOff = idDeltaOff + segCountX2;
    if (idRangeOffsetOff + segCountX2 <= safeEnd) {
      format4 = { segCount, endCodeOff, startCodeOff, idDeltaOff, idRangeOffsetOff };
    }
  }

  let format12 = null;
  if (format === 12 && base + 16 <= safeEnd) {
    const numGroups = view.getUint32(base + 12, false);
    if (base + 16 + numGroups * 12 <= safeEnd) format12 = { numGroups };
  }

  function glyphIndexOf(codePoint) {
    let cp;
    if (typeof codePoint === 'string') cp = codePoint.length > 0 ? codePoint.codePointAt(0) : NaN;
    else if (typeof codePoint === 'number') cp = codePoint;
    else return 0;
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return 0;
    try {
      const inRange = (gid) => (gid > 0 && gid < glyphCount ? gid : 0);
      if (format4 && cp <= 0xffff) {
        const { segCount, endCodeOff, startCodeOff, idDeltaOff, idRangeOffsetOff } = format4;
        let lo = 0;
        let hi = segCount - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const endCode = view.getUint16(endCodeOff + mid * 2, false);
          if (cp > endCode) lo = mid + 1;
          else hi = mid - 1;
        }
        if (lo >= segCount) return 0;
        const startCode = view.getUint16(startCodeOff + lo * 2, false);
        if (cp < startCode) return 0;
        const idDelta = view.getInt16(idDeltaOff + lo * 2, false);
        const rangeOffset = view.getUint16(idRangeOffsetOff + lo * 2, false);
        if (rangeOffset === 0) return inRange((cp + idDelta) & 0xffff);
        const glyphAddr = idRangeOffsetOff + lo * 2 + rangeOffset + (cp - startCode) * 2;
        if (glyphAddr + 2 > safeEnd) return 0;
        const glyphId = view.getUint16(glyphAddr, false);
        return glyphId === 0 ? 0 : inRange((glyphId + idDelta) & 0xffff);
      }
      if (format12) {
        let lo = 0;
        let hi = format12.numGroups - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const rec = base + 16 + mid * 12;
          const startChar = view.getUint32(rec, false);
          const endChar = view.getUint32(rec + 4, false);
          if (cp < startChar) hi = mid - 1;
          else if (cp > endChar) lo = mid + 1;
          else return inRange(view.getUint32(rec + 8, false) + (cp - startChar));
        }
        return 0;
      }
    } catch {
      return 0;
    }
    return 0;
  }

  return {
    info,
    glyphIndexOf,
    hasGlyph: (codePoint) => glyphIndexOf(codePoint) !== 0,
  };
}
