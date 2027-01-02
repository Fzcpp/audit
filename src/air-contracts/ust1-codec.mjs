/**
 * UST1 unified side-table binary codec (M112 design, Stage 0) and
 * ASV2 <-> UST1 translator. JS mirror of crates/audit-ust1.
 *
 * Pure browser/WeChat leaf: zero host imports, zero DOM dependency, zero
 * host encoding globals (UTF-8 encode/decode is implemented in pure JS).
 *
 * Binary layout (all words little-endian u32, 4-byte aligned):
 *   Header (16 words):
 *     [0] magic 0x31545355 ("UST1" LE bytes)     [1] version = 1
 *     [2] schemaRev = 1                          [3] styleSchemaRev = 1
 *     [4] flags bit0 canonicalSortedRows, bit1 hasStringPool
 *     [5] totalWords                             [6] styleCount (caller metadata)
 *     [7] tableCount = 12                        [8] stringCount
 *     [9] stringPoolOffsetWords                  [10] stringPoolWordCount
 *     [11] tableDirOffsetWords = 16              [12] tableDirWordCount = 72
 *     [13] reserved0 = 0                         [14] checksum32
 *     [15] reserved1 = 0
 *   Table directory (12 entries x 6 words at word 16, kind order 0..11):
 *     [kind, tableVersion=1, fieldMaskLo, fieldMaskHi, rowCount, rowsOffsetWords]
 *   Table rows start at word 88, contiguous in kind order; the optional
 *   string pool follows the last table's rows:
 *     (stringCount + 1) u32 byte offsets relative to the byte area start,
 *     then packed UTF-8 bytes zero-padded to a u32 boundary.
 *   checksum32 = FNV-1a-32 over the whole stream with header word 14
 *   (bytes 56..60) treated as zero.
 *
 * Rows follow the ASV2 canonical field order. UST1 extensions:
 *   - gridTracks tableVersion 1 fieldMask bits (known 0x1f, base canonical
 *     0x07, payload-derived bits 3/4):
 *     bit0 autoFlow u32 (bit0 row, bit1 column, bit2 dense; known 0x7)
 *     bit1 columnStart, columnEnd, rowStart, rowEnd (GridLine =
 *          [kind u32, value u32, name StringId]; kinds 0 auto, 1 integer,
 *          2 span, 3 named, 4 span named)
 *     bit2 flags u32 (bit0 explicit; known 0x1)
 *     bit3 autoColumns track list (count + TrackNode*) — payload-derived:
 *          set in the table mask iff at least one row has a non-empty list;
 *          absent/empty means the CSS initial `auto` track.
 *     bit4 autoRows track list (same rules as bit3).
 *   - textExtras tableVersion 1 fieldMask bit0 (canonical base 0x01):
 *     fontChainId u32 appended after flexBasisPxTerm; bit1 (payload-derived,
 *     set iff at least one row carries non-zero borderColors): 16 f32 words
 *     top/right/bottom/left RGBA appended after the bit0 words.
 *   The encoder writes the canonical base masks (0x07 / 0x01 / 0) plus
 *   gridTracks bits 3/4 derived from the table payload, so gridTracks
 *   tables without auto-track payload keep mask 0x07. Non-canonical decoders
 *   accept any subset of the known bits 0..2 (absent extension fields default
 *   to zero); bits 3/4 must always match the decoded payload. Canonical
 *   decoders require base bits 0..2 on gridTracks, exact 0x01 on textExtras,
 *   plus strictly ascending, deduplicated strings/rows.
 *
 * StringId fields (0 = none, otherwise 1..stringCount): images.resourceId,
 * filters/backdropFilters steps[].resourceId, animations entries[].keyframesRef
 * and propertyId, textExtras.fontFamilyId, gridTracks trackNode.nameIds[]
 * (tracks/columnTracks/rowTracks/autoColumns/autoRows), gridTracks extension
 * GridLine.name.
 * TableRef fields (0 = none, otherwise 1..target rowCount):
 * backgroundLayers layers[].gradientRef (gradients), layers[].imageRef (images),
 * filters/backdropFilters steps[].shadowRef (shadows).
 */

import {
  SIDE_TABLE_INDEX,
  SIDE_TABLE_KIND,
  SIDE_TABLES_V2_MAX_CHILDREN,
  SIDE_TABLES_V2_MAX_ROWS_PER_TABLE,
  SIDE_TABLES_V2_MAX_TRACK_DEPTH,
  cloneSideRow,
  createSideTables,
} from './style-side-tables-core.mjs';
import {
  collectSideTablesErrors,
} from './style-side-tables-validate.mjs';
import {
  decodeSideTablesV2,
  encodeSideTablesV2,
} from './style-side-tables-codec.mjs';

// ---------------------------------------------------------------------------
// Constants (pinned against crates/audit-ust1/src/constants.rs)
// ---------------------------------------------------------------------------

export const UST1_MAGIC_WORD = 0x31545355;
export const UST1_MAGIC_BYTES = Object.freeze([0x55, 0x53, 0x54, 0x31]);
export const UST1_VERSION = 1;
export const UST1_SCHEMA_REV = 1;
export const UST1_STYLE_SCHEMA_REV = 1;

export const UST1_TABLE_COUNT = 12;
export const UST1_HEADER_WORDS = 16;
export const UST1_TABLE_DIR_OFFSET_WORDS = 16;
export const UST1_TABLE_DIR_ENTRY_WORDS = 6;
export const UST1_TABLE_DIR_WORDS = 72;
export const UST1_ROWS_BASE_OFFSET_WORDS = 88;
export const UST1_TABLE_VERSION = 1;
export const UST1_MAX_ROWS_PER_TABLE = SIDE_TABLES_V2_MAX_ROWS_PER_TABLE;
export const UST1_MAX_CHILDREN = SIDE_TABLES_V2_MAX_CHILDREN;
export const UST1_MAX_TRACK_DEPTH = SIDE_TABLES_V2_MAX_TRACK_DEPTH;
export const UST1_MAX_WORDS = 16 * 1024 * 1024;

export const UST1_TABLE_KIND = SIDE_TABLE_KIND;

export const UST1_FLAG_CANONICAL_SORTED_ROWS = 1 << 0;
export const UST1_FLAG_HAS_STRING_POOL = 1 << 1;
export const UST1_KNOWN_FLAGS = UST1_FLAG_CANONICAL_SORTED_ROWS | UST1_FLAG_HAS_STRING_POOL;

export const UST1_GRID_EXT_AUTO_FLOW = 1 << 0;
export const UST1_GRID_EXT_PLACEMENT = 1 << 1;
export const UST1_GRID_EXT_FLAGS = 1 << 2;
export const UST1_GRID_EXT_AUTO_COLUMNS = 1 << 3;
export const UST1_GRID_EXT_AUTO_ROWS = 1 << 4;
export const UST1_GRID_KNOWN_FIELD_MASK = UST1_GRID_EXT_AUTO_FLOW
  | UST1_GRID_EXT_PLACEMENT
  | UST1_GRID_EXT_FLAGS
  | UST1_GRID_EXT_AUTO_COLUMNS
  | UST1_GRID_EXT_AUTO_ROWS;
/** Base canonical mask (0x07) always written for gridTracks tables. */
export const UST1_GRID_CANONICAL_BASE_FIELD_MASK = UST1_GRID_EXT_AUTO_FLOW
  | UST1_GRID_EXT_PLACEMENT
  | UST1_GRID_EXT_FLAGS;
/** Canonical base mask; the effective mask adds bits 3/4 from the payload. */
export const UST1_GRID_CANONICAL_FIELD_MASK = UST1_GRID_CANONICAL_BASE_FIELD_MASK;
/** Payload-derived gridTracks mask bits (bit3 autoColumns, bit4 autoRows). */
export const UST1_GRID_PAYLOAD_FIELD_MASK = UST1_GRID_EXT_AUTO_COLUMNS | UST1_GRID_EXT_AUTO_ROWS;

export const UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID = 1 << 0;
export const UST1_TEXT_EXTRAS_EXT_BORDER_COLORS = 1 << 1;
export const UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK = UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID
  | UST1_TEXT_EXTRAS_EXT_BORDER_COLORS;
export const UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK = UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID;
export const UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK = UST1_TEXT_EXTRAS_EXT_BORDER_COLORS;

export const UST1_GRID_AUTO_FLOW_ROW = 1 << 0;
export const UST1_GRID_AUTO_FLOW_COLUMN = 1 << 1;
export const UST1_GRID_AUTO_FLOW_DENSE = 1 << 2;
export const UST1_GRID_AUTO_FLOW_KNOWN = UST1_GRID_AUTO_FLOW_ROW
  | UST1_GRID_AUTO_FLOW_COLUMN
  | UST1_GRID_AUTO_FLOW_DENSE;

export const UST1_GRID_FLAG_EXPLICIT = 1 << 0;
export const UST1_GRID_FLAGS_KNOWN = UST1_GRID_FLAG_EXPLICIT;

export const UST1_GRID_LINE_AUTO = 0;
export const UST1_GRID_LINE_INTEGER = 1;
export const UST1_GRID_LINE_SPAN = 2;
export const UST1_GRID_LINE_NAMED = 3;
export const UST1_GRID_LINE_SPAN_NAMED = 4;

export const UST1_FNV1A32_OFFSET_BASIS = 0x811c9dc5;
export const UST1_FNV1A32_PRIME = 0x01000193;

const GRID_EXT_AUTO_FLOW_BIT = UST1_GRID_EXT_AUTO_FLOW;
const GRID_EXT_PLACEMENT_BIT = UST1_GRID_EXT_PLACEMENT;
const GRID_EXT_FLAGS_BIT = UST1_GRID_EXT_FLAGS;
const GRID_EXT_AUTO_COLUMNS_BIT = UST1_GRID_EXT_AUTO_COLUMNS;
const GRID_EXT_AUTO_ROWS_BIT = UST1_GRID_EXT_AUTO_ROWS;
const TEXT_EXTRAS_FONT_CHAIN_BIT = UST1_TEXT_EXTRAS_EXT_FONT_CHAIN_ID;
const TEXT_EXTRAS_BORDER_COLORS_BIT = UST1_TEXT_EXTRAS_EXT_BORDER_COLORS;

const KIND_GRID_TRACKS = SIDE_TABLE_INDEX.gridTracks;
const KIND_TEXT_EXTRAS = SIDE_TABLE_INDEX.textExtras;
const KIND_GRADIENTS = SIDE_TABLE_INDEX.gradients;
const KIND_SHADOWS = SIDE_TABLE_INDEX.shadows;
const KIND_IMAGES = SIDE_TABLE_INDEX.images;

const U32_MAX = 0xffffffff;
const OWN = Object.prototype.hasOwnProperty;
const OPTIONAL_ZERO = Object.freeze({ optional: true, fallback: 0 });

function knownFieldMask(kind) {
  if (kind === KIND_GRID_TRACKS) return UST1_GRID_KNOWN_FIELD_MASK;
  if (kind === KIND_TEXT_EXTRAS) return UST1_TEXT_EXTRAS_KNOWN_FIELD_MASK;
  return 0;
}

function canonicalFieldMask(kind) {
  if (kind === KIND_GRID_TRACKS) return UST1_GRID_CANONICAL_FIELD_MASK;
  if (kind === KIND_TEXT_EXTRAS) return UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK;
  return 0;
}

/**
 * Canonical field mask for a gridTracks table: base canonical mask 0x07
 * (autoFlow bit0, placement lines bit1, flags bit2) plus bit3 autoColumns /
 * bit4 autoRows when at least one row carries a non-empty list. Works on
 * normalized rows (`autoColumns`/`autoRows` arrays); rows without auto-track
 * payload keep the base mask 0x07.
 *
 * @param {object[]} rows gridTracks rows (normalized or public shape)
 * @returns {number}
 */
export function ust1GridTracksFieldMask(rows) {
  let mask = UST1_GRID_CANONICAL_BASE_FIELD_MASK;
  if (!Array.isArray(rows)) return mask;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    if (Array.isArray(row.autoColumns) && row.autoColumns.length !== 0) {
      mask |= UST1_GRID_EXT_AUTO_COLUMNS;
    }
    if (Array.isArray(row.autoRows) && row.autoRows.length !== 0) {
      mask |= UST1_GRID_EXT_AUTO_ROWS;
    }
  }
  return mask;
}

export function ust1TextExtrasFieldMask(rows) {
  let mask = UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK;
  if (!Array.isArray(rows)) return mask;
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    if (borderColorsNonZero(row.borderColors)) {
      mask |= UST1_TEXT_EXTRAS_EXT_BORDER_COLORS;
    }
  }
  return mask;
}

function minRowWords(kind, fieldMaskLo) {
  switch (kind) {
    case 0: return 25;
    case 1: return 4;
    case 2: return 22;
    case 3: return 46;
    case 4:
    case 5: return 1;
    case 6: return 1;
    case 7: {
      let n = 4;
      if (fieldMaskLo & GRID_EXT_AUTO_FLOW_BIT) n += 1;
      if (fieldMaskLo & GRID_EXT_PLACEMENT_BIT) n += 12;
      if (fieldMaskLo & GRID_EXT_FLAGS_BIT) n += 1;
      if (fieldMaskLo & GRID_EXT_AUTO_COLUMNS_BIT) n += 1;
      if (fieldMaskLo & GRID_EXT_AUTO_ROWS_BIT) n += 1;
      return n;
    }
    case 8: return 1;
    case 9: return 20
      + ((fieldMaskLo & TEXT_EXTRAS_FONT_CHAIN_BIT) ? 1 : 0)
      + ((fieldMaskLo & TEXT_EXTRAS_BORDER_COLORS_BIT) ? 16 : 0);
    case 10: return 11;
    case 11: return 14;
    default: throw new RangeError(`unknown side table kind index ${kind}`);
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function describeValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'undefined' || type === 'boolean' || type === 'number' || type === 'bigint') return String(value);
  if (type === 'string') {
    const clipped = value.length > 48 ? `${value.slice(0, 48)}...` : value;
    return JSON.stringify(clipped);
  }
  if (type === 'symbol') return 'symbol';
  if (type === 'function') return 'function';
  if (Array.isArray(value)) return 'array';
  return 'object';
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOptionalValue(obj, key, label) {
  let present;
  try {
    present = OWN.call(obj, key);
  } catch {
    throw new TypeError(`${label} could not be inspected`);
  }
  if (!present) return undefined;
  try {
    return obj[key];
  } catch {
    throw new TypeError(`${label}.${key} could not be read`);
  }
}

function readRequiredProp(obj, key, label) {
  const value = readOptionalValue(obj, key, label);
  if (value === undefined) {
    throw new TypeError(`${label}.${key} is required`);
  }
  return value;
}

function checkAllowedKeys(obj, allowed, label) {
  let keys;
  try {
    keys = Object.keys(obj);
  } catch {
    throw new TypeError(`${label} keys could not be read`);
  }
  for (const key of keys) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} has unknown field ${describeValue(key)}`);
    }
  }
}

function normalizeU32Value(value, label) {
  if (typeof value !== 'number') throw new TypeError(`${label} must be a u32 integer, got ${describeValue(value)}`);
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new RangeError(`${label} must be a u32 integer, got ${describeValue(value)}`);
  }
  return value >>> 0;
}

function normalizeF32Value(value, label) {
  if (typeof value !== 'number') throw new TypeError(`${label} must be a finite number, got ${describeValue(value)}`);
  if (!Number.isFinite(value)) throw new RangeError(`${label} must be a finite number, got ${describeValue(value)}`);
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) throw new RangeError(`${label} value ${value} overflows f32`);
  return rounded === 0 ? 0 : rounded;
}

// ---------------------------------------------------------------------------
// Pure-JS UTF-8 codec (strict, rejects lone surrogates and malformed UTF-8)
// ---------------------------------------------------------------------------

function isValidUtf8Text(text) {
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= text.length) return false;
      const lo = text.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) return false;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function utf8ByteLength(text, label) {
  if (typeof text !== 'string') throw new TypeError(`${label} must be a string, got ${describeValue(text)}`);
  let length = 0;
  const textLen = text.length;
  for (let i = 0; i < textLen; i += 1) {
    const cp = text.charCodeAt(i);
    if (cp < 0x80) {
      length += 1;
    } else if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 >= text.length) throw new RangeError(`${label} contains a lone high surrogate`);
      const lo = text.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) throw new RangeError(`${label} contains a lone high surrogate`);
      i += 1;
      length += 4;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw new RangeError(`${label} contains a lone low surrogate`);
    } else if (cp < 0x800) {
      length += 2;
    } else {
      length += 3;
    }
  }
  return length;
}

function utf8WriteBytes(text, out, offset) {
  let pos = offset;
  const textLen = text.length;
  for (let i = 0; i < textLen; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp < 0x80) {
      out[pos] = cp;
      pos += 1;
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const lo = text.charCodeAt(i + 1);
      cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
      i += 1;
    }
    if (cp < 0x800) {
      out[pos] = 0xc0 | (cp >> 6);
      out[pos + 1] = 0x80 | (cp & 0x3f);
      pos += 2;
    } else if (cp < 0x10000) {
      out[pos] = 0xe0 | (cp >> 12);
      out[pos + 1] = 0x80 | ((cp >> 6) & 0x3f);
      out[pos + 2] = 0x80 | (cp & 0x3f);
      pos += 3;
    } else {
      out[pos] = 0xf0 | (cp >> 18);
      out[pos + 1] = 0x80 | ((cp >> 12) & 0x3f);
      out[pos + 2] = 0x80 | ((cp >> 6) & 0x3f);
      out[pos + 3] = 0x80 | (cp & 0x3f);
      pos += 4;
    }
  }
  return pos;
}

function utf8EncodeText(text, label) {
  const out = new Uint8Array(utf8ByteLength(text, label));
  utf8WriteBytes(text, out, 0);
  return out;
}

const asciiCodes = new Array(4096);
let utf8DecodeUnits = new Uint16Array(16384);

function asciiBytesToString(bytes, start, end) {
  let out = '';
  let i = start;
  for (; i + 15 < end; i += 16) {
    out += String.fromCharCode(
      bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3],
      bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7],
      bytes[i + 8], bytes[i + 9], bytes[i + 10], bytes[i + 11],
      bytes[i + 12], bytes[i + 13], bytes[i + 14], bytes[i + 15],
    );
  }
  for (; i < end; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function utf8UnitsToString(units, count) {
  if (count <= 4096) return String.fromCharCode.apply(null, units.subarray(0, count));
  let out = '';
  for (let k = 0; k < count; k += 4096) {
    const chunkEnd = k + 4096 < count ? k + 4096 : count;
    out += String.fromCharCode.apply(null, units.subarray(k, chunkEnd));
  }
  return out;
}

function utf8DecodeSlice(bytes, start, end, index) {
  let i = start;
  while (i < end && bytes[i] < 0x80) i += 1;
  if (i === end) return asciiBytesToString(bytes, start, end);
  const byteLen = end - start;
  let units;
  if (byteLen <= 1048576) {
    if (utf8DecodeUnits.length < byteLen) {
      utf8DecodeUnits = new Uint16Array(Math.max(byteLen, utf8DecodeUnits.length * 2));
    }
    units = utf8DecodeUnits;
  } else {
    units = new Uint16Array(byteLen);
  }
  let n = 0;
  for (let k = start; k < i; k += 1) units[n++] = bytes[k];
  while (i < end) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      units[n++] = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= end) throw new RangeError(`string ${index} is not valid UTF-8`);
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) throw new RangeError(`string ${index} is not valid UTF-8`);
      units[n++] = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= end) throw new RangeError(`string ${index} is not valid UTF-8`);
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new RangeError(`string ${index} is not valid UTF-8`);
      if (b0 === 0xe0 && b1 < 0xa0) throw new RangeError(`string ${index} is not valid UTF-8`);
      if (b0 === 0xed && b1 >= 0xa0) throw new RangeError(`string ${index} is not valid UTF-8`);
      units[n++] = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= end) throw new RangeError(`string ${index} is not valid UTF-8`);
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError(`string ${index} is not valid UTF-8`);
      }
      if (b0 === 0xf0 && b1 < 0x90) throw new RangeError(`string ${index} is not valid UTF-8`);
      if (b0 === 0xf4 && b1 > 0x8f) throw new RangeError(`string ${index} is not valid UTF-8`);
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) throw new RangeError(`string ${index} is not valid UTF-8`);
      const v = cp - 0x10000;
      units[n++] = 0xd800 + (v >> 10);
      units[n++] = 0xdc00 + (v & 0x3ff);
      i += 4;
    } else {
      throw new RangeError(`string ${index} is not valid UTF-8`);
    }
  }
  return utf8UnitsToString(units, n);
}

function compareByteRanges(a, aStart, aEnd, b, bStart, bEnd) {
  const aLen = aEnd - aStart;
  const bLen = bEnd - bStart;
  const common = Math.min(aLen, bLen);
  for (let i = 0; i < common; i += 1) {
    const x = a[aStart + i];
    const y = b[bStart + i];
    if (x !== y) return x < y ? -1 : 1;
  }
  if (aLen === bLen) return 0;
  return aLen < bLen ? -1 : 1;
}

function compareByteArrays(a, b) {
  return compareByteRanges(a, 0, a.length, b, 0, b.length);
}

function compareWordRanges(a, aStart, aEnd, b, bStart, bEnd) {
  const aLen = aEnd - aStart;
  const bLen = bEnd - bStart;
  const common = aLen < bLen ? aLen : bLen;
  for (let i = 0; i < common; i += 1) {
    const x = a[aStart + i] >>> 0;
    const y = b[bStart + i] >>> 0;
    if (x !== y) {
      const x0 = x & 0xff;
      const y0 = y & 0xff;
      if (x0 !== y0) return x0 < y0 ? -1 : 1;
      const x1 = (x >>> 8) & 0xff;
      const y1 = (y >>> 8) & 0xff;
      if (x1 !== y1) return x1 < y1 ? -1 : 1;
      const x2 = (x >>> 16) & 0xff;
      const y2 = (y >>> 16) & 0xff;
      if (x2 !== y2) return x2 < y2 ? -1 : 1;
      return (x >>> 24) < (y >>> 24) ? -1 : 1;
    }
  }
  return aLen === bLen ? 0 : (aLen < bLen ? -1 : 1);
}

function compareRowWords(a, b) {
  return compareWordRanges(a, 0, a.length, b, 0, b.length);
}

function wordRangesEqual(a, aStart, aEnd, b, bStart, bEnd) {
  const len = aEnd - aStart;
  if (len !== bEnd - bStart) return false;
  let i = aStart;
  let j = bStart;
  const bulkEnd = aEnd - 3;
  for (; i < bulkEnd; i += 4, j += 4) {
    if (a[i] !== b[j] || a[i + 1] !== b[j + 1] || a[i + 2] !== b[j + 2] || a[i + 3] !== b[j + 3]) return false;
  }
  for (; i < aEnd; i += 1, j += 1) {
    if (a[i] !== b[j]) return false;
  }
  return true;
}

function hashWordRange(words, start, end) {
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  const prime = UST1_FNV1A32_PRIME;
  const bulkEnd = end - 3;
  let i = start;
  for (; i < bulkEnd; i += 4) {
    hash = Math.imul(hash ^ words[i], prime);
    hash = Math.imul(hash ^ words[i + 1], prime);
    hash = Math.imul(hash ^ words[i + 2], prime);
    hash = Math.imul(hash ^ words[i + 3], prime);
  }
  for (; i < end; i += 1) hash = Math.imul(hash ^ words[i], prime);
  return hash >>> 0;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function f32Bits(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number`);
  }
  const normalized = value === 0 ? 0 : value;
  f32Scratch[0] = normalized;
  const bits = u32Scratch[0] >>> 0;
  if (!Number.isFinite(f32Scratch[0])) throw new RangeError(`${label} overflows f32`);
  return bits;
}

function bitsToF32(bits, label) {
  u32Scratch[0] = bits >>> 0;
  const value = f32Scratch[0];
  if (!Number.isFinite(value)) throw new RangeError(`non-finite f32 payload at ${label}`);
  return value === 0 ? 0 : value;
}

function computeUst1Checksum(bytes) {
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  const length = bytes.length;
  const prime = UST1_FNV1A32_PRIME;
  const headerEnd = length < 56 ? length : 56;
  let i = 0;
  for (; i < headerEnd; i += 1) hash = Math.imul(hash ^ bytes[i], prime);
  if (length > 56) {
    const zeroEnd = length < 60 ? length : 60;
    for (; i < zeroEnd; i += 1) hash = Math.imul(hash, prime);
    const bulkEnd = length - 7;
    for (; i < bulkEnd; i += 8) {
      hash = Math.imul(hash ^ bytes[i], prime);
      hash = Math.imul(hash ^ bytes[i + 1], prime);
      hash = Math.imul(hash ^ bytes[i + 2], prime);
      hash = Math.imul(hash ^ bytes[i + 3], prime);
      hash = Math.imul(hash ^ bytes[i + 4], prime);
      hash = Math.imul(hash ^ bytes[i + 5], prime);
      hash = Math.imul(hash ^ bytes[i + 6], prime);
      hash = Math.imul(hash ^ bytes[i + 7], prime);
    }
    for (; i < length; i += 1) hash = Math.imul(hash ^ bytes[i], prime);
  }
  return hash >>> 0;
}

function wordsToBytes(words) {
  const length = words.length;
  const out = new Uint8Array(length * 4);
  if (HOST_LITTLE_ENDIAN) {
    const view = new Uint32Array(out.buffer);
    for (let i = 0; i < length; i += 1) view[i] = words[i] >>> 0;
  } else {
    const view = new DataView(out.buffer);
    for (let i = 0; i < length; i += 1) {
      view.setUint32(i * 4, words[i] >>> 0, true);
    }
  }
  return out;
}

function toByteView(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('expected a Uint8Array or ArrayBuffer');
}

// ---------------------------------------------------------------------------
// Row normalization: JS side-table rows -> canonical internal UST1 row model
// ---------------------------------------------------------------------------

const LENGTH_KEYS = new Set(['unit', 'value', 'pxTerm']);
const AXIS_KEYS = new Set(['kind', 'keyword', 'unit', 'value', 'pxTerm']);
const GRID_LINE_KEYS = new Set(['kind', 'value', 'name']);
const TRACK_KEYS = new Set([
  'kind', 'unit', 'value', 'pxTerm', 'countKind', 'count',
  'min', 'max', 'fitValue', 'tracks', 'nameIds',
]);
const XY_KEYS = new Set(['x', 'y']);
const STOP_KEYS = new Set(['offset', 'color']);
const SHADOW_LAYER_KEYS = new Set(['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset']);
const FILTER_STEP_KEYS = new Set(['kind', 'value', 'resourceId', 'shadowRef', 'offsetX', 'offsetY', 'blur', 'color']);
const BACKGROUND_LAYER_KEYS = new Set([
  'kind', 'color', 'gradientRef', 'imageRef', 'sizeKind', 'sizeX', 'sizeY',
  'positionX', 'positionY', 'repeatX', 'repeatY', 'clip', 'origin', 'attachment',
]);
const ANIMATION_ENTRY_KEYS = new Set([
  'entryKind', 'keyframesRef', 'propertyId', 'duration', 'delay',
  'easingKind', 'easingKeyword', 'bezierX1', 'bezierY1', 'bezierX2', 'bezierY2',
  'stepsCount', 'stepsPosition', 'iterationKind', 'iterationCount',
  'direction', 'fillMode', 'playState', 'easingStops',
]);
const TABLE_KEYS = new Set(SIDE_TABLE_KIND);
const ROW_KEYS_BY_KIND = Object.freeze({
  gradients: new Set(['kind', 'angle', 'center', 'end', 'shape', 'sizeKind', 'sizeX', 'sizeY', 'stops']),
  shadows: new Set(['target', 'boxLayers', 'textLayers', 'layers']),
  transforms: new Set(['matrix', 'originX', 'originY', 'originZ', 'translatePercentX', 'translatePercentY', 'translatePercentCrossX', 'translatePercentCrossY', 'perspective']),
  clipShapes: new Set(['kind', 'fillRule', 'points', 'insetTop', 'insetRight', 'insetBottom', 'insetLeft', 'roundHorizontal', 'roundVertical', 'radius', 'radiusX', 'radiusY', 'positionX', 'positionY', 'refBoxX', 'refBoxY', 'refBoxW', 'refBoxH']),
  filters: new Set(['steps']),
  backdropFilters: new Set(['steps']),
  backgroundLayers: new Set(['layers']),
  gridTracks: new Set([
    'axis', 'tracks', 'columnTracks', 'rowTracks',
    'autoFlow', 'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
    'flags', 'autoColumns', 'autoRows',
  ]),
  animations: new Set(['entries']),
  textExtras: new Set([
    'hasTextStroke', 'textStrokeWidth', 'textStrokeColor', 'hasTextFillColor', 'textFillColor',
    'fontVariantNumericMask', 'fontFamilyId', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap',
    'flexBasisKind', 'flexBasisValue', 'flexBasisPxTerm', 'fontChainId', 'borderColors',
  ]),
  tableStyles: new Set(['tableLayout', 'borderCollapse', 'borderSpacingX', 'borderSpacingY', 'borderSpacingCount', 'captionSide', 'emptyCells']),
  images: new Set(['resourceId', 'intrinsicWidth', 'intrinsicHeight', 'objectFit', 'objectPositionX', 'objectPositionY']),
});

function requirePlainRecord(value, label) {
  if (!isPlainRecord(value)) {
    throw new TypeError(`${label} must be a plain object, got ${describeValue(value)}`);
  }
  return value;
}

function readU32Field(obj, key, label, options) {
  const value = readOptionalValue(obj, key, label);
  if (value === undefined) {
    if (options !== undefined && options.optional) return options.fallback;
    throw new TypeError(`${label}.${key} is required`);
  }
  if (typeof value !== 'number') {
    throw new TypeError(`${label}.${key} must be a u32 integer, got ${describeValue(value)}`);
  }
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new RangeError(`${label}.${key} must be a u32 integer, got ${describeValue(value)}`);
  }
  return value >>> 0;
}

function readF32Field(obj, key, label, options) {
  const value = readOptionalValue(obj, key, label);
  if (value === undefined) {
    if (options !== undefined && options.optional) return options.fallback;
    throw new TypeError(`${label}.${key} is required`);
  }
  if (typeof value !== 'number') {
    throw new TypeError(`${label}.${key} must be a finite number, got ${describeValue(value)}`);
  }
  if (!Number.isFinite(value)) {
    throw new RangeError(`${label}.${key} must be a finite number, got ${describeValue(value)}`);
  }
  const rounded = Math.fround(value);
  if (!Number.isFinite(rounded)) {
    throw new RangeError(`${label}.${key} value ${value} overflows f32`);
  }
  return rounded === 0 ? 0 : rounded;
}

function readBoolField(obj, key, label) {
  const value = readOptionalValue(obj, key, label);
  if (value === undefined) throw new TypeError(`${label}.${key} is required`);
  if (typeof value !== 'boolean') {
    throw new TypeError(`${label}.${key} must be a boolean, got ${describeValue(value)}`);
  }
  return value;
}

function readArrayField(obj, key, label, options) {
  const value = readOptionalValue(obj, key, label);
  if (value === undefined) {
    if (options !== undefined && options.optional) return [];
    throw new TypeError(`${label}.${key} is required`);
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${label}.${key} must be an array, got ${describeValue(value)}`);
  }
  return value;
}

function normalizeLength(value, label) {
  requirePlainRecord(value, label);
  checkAllowedKeys(value, LENGTH_KEYS, label);
  return {
    unit: readU32Field(value, 'unit', label),
    value: readF32Field(value, 'value', label),
    pxTerm: readF32Field(value, 'pxTerm', label, OPTIONAL_ZERO),
  };
}

function normalizeAxis(value, label) {
  requirePlainRecord(value, label);
  checkAllowedKeys(value, AXIS_KEYS, label);
  return {
    kind: readU32Field(value, 'kind', label),
    keyword: readU32Field(value, 'keyword', label),
    unit: readU32Field(value, 'unit', label),
    value: readF32Field(value, 'value', label),
    pxTerm: readF32Field(value, 'pxTerm', label, OPTIONAL_ZERO),
  };
}

function normalizeColor(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an [r, g, b, a] color array, got ${describeValue(value)}`);
  }
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError(`${label} length could not be read`);
  }
  if (length !== 4) throw new TypeError(`${label} must have exactly 4 color channels`);
  const out = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    const channel = value[i];
    if (typeof channel !== 'number') {
      throw new TypeError(`${label}[${i}] must be a finite number, got ${describeValue(channel)}`);
    }
    if (!Number.isFinite(channel)) {
      throw new RangeError(`${label}[${i}] must be a finite number, got ${describeValue(channel)}`);
    }
    const rounded = Math.fround(channel);
    if (!Number.isFinite(rounded)) {
      throw new RangeError(`${label}[${i}] value ${channel} overflows f32`);
    }
    out[i] = rounded === 0 ? 0 : rounded;
  }
  return out;
}

function borderColorsNonZero(colors) {
  if (!Array.isArray(colors) || colors.length < 4) return false;
  for (let side = 0; side < 4; side += 1) {
    const c = colors[side];
    if (!Array.isArray(c)) continue;
    for (let k = 0; k < 4; k += 1) {
      if (c[k] !== 0) return true;
    }
  }
  return false;
}

function normalizeBorderColors(value, label) {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new TypeError(`${label} must be an array of 4 [r, g, b, a] color arrays`);
  }
  const out = new Array(4);
  for (let side = 0; side < 4; side += 1) {
    out[side] = normalizeColor(value[side], `${label}[${side}]`);
  }
  return out;
}

function normalizeU32Array(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of u32 values, got ${describeValue(value)}`);
  }
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError(`${label} length could not be read`);
  }
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const item = value[i];
    if (typeof item !== 'number') {
      throw new TypeError(`${label}[${i}] must be a u32 integer, got ${describeValue(item)}`);
    }
    if (!Number.isInteger(item) || item < 0 || item > U32_MAX) {
      throw new RangeError(`${label}[${i}] must be a u32 integer, got ${describeValue(item)}`);
    }
    out[i] = item >>> 0;
  }
  return out;
}

function normalizeF32Array(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of finite numbers, got ${describeValue(value)}`);
  }
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError(`${label} length could not be read`);
  }
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const item = value[i];
    if (typeof item !== 'number') {
      throw new TypeError(`${label}[${i}] must be a finite number, got ${describeValue(item)}`);
    }
    if (!Number.isFinite(item)) {
      throw new RangeError(`${label}[${i}] must be a finite number, got ${describeValue(item)}`);
    }
    const rounded = Math.fround(item);
    if (!Number.isFinite(rounded)) {
      throw new RangeError(`${label}[${i}] value ${item} overflows f32`);
    }
    out[i] = rounded === 0 ? 0 : rounded;
  }
  return out;
}

function normalizeGridLine(value, label) {
  if (value === undefined || value === null) return { kind: 0, value: 0, name: 0 };
  requirePlainRecord(value, label);
  checkAllowedKeys(value, GRID_LINE_KEYS, label);
  return {
    kind: readU32Field(value, 'kind', label, OPTIONAL_ZERO),
    value: readU32Field(value, 'value', label, OPTIONAL_ZERO),
    name: readU32Field(value, 'name', label, OPTIONAL_ZERO),
  };
}

function normalizeTrackNode(value, label, depth) {
  if (depth > 32) throw new RangeError(`${label} exceeds maximum track nesting depth`);
  requirePlainRecord(value, label);
  checkAllowedKeys(value, TRACK_KEYS, label);
  const minRaw = readOptionalValue(value, 'min', label);
  const maxRaw = readOptionalValue(value, 'max', label);
  const fitRaw = readOptionalValue(value, 'fitValue', label);
  const tracksRaw = readArrayField(value, 'tracks', label);
  const tracks = new Array(tracksRaw.length);
  for (let i = 0; i < tracksRaw.length; i += 1) {
    tracks[i] = normalizeTrackNode(tracksRaw[i], `${label}.tracks[${i}]`, depth + 1);
  }
  const nameIdsRaw = readArrayField(value, 'nameIds', label);
  return {
    kind: readU32Field(value, 'kind', label),
    unit: readU32Field(value, 'unit', label),
    value: readF32Field(value, 'value', label),
    pxTerm: readF32Field(value, 'pxTerm', label, OPTIONAL_ZERO),
    countKind: readU32Field(value, 'countKind', label),
    count: readU32Field(value, 'count', label),
    min: minRaw === undefined || minRaw === null ? null : normalizeTrackNode(minRaw, `${label}.min`, depth + 1),
    max: maxRaw === undefined || maxRaw === null ? null : normalizeTrackNode(maxRaw, `${label}.max`, depth + 1),
    fitValue: fitRaw === undefined || fitRaw === null ? null : normalizeTrackNode(fitRaw, `${label}.fitValue`, depth + 1),
    tracks,
    nameIds: normalizeU32Array(nameIdsRaw, `${label}.nameIds`),
  };
}

function normalizeTrackList(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of track nodes, got ${describeValue(value)}`);
  }
  const out = new Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    out[i] = normalizeTrackNode(value[i], `${label}[${i}]`, 1);
  }
  return out;
}

function normalizeRow(kind, row, label) {
  requirePlainRecord(row, label);
  checkAllowedKeys(row, ROW_KEYS_BY_KIND[kind], label);
  switch (kind) {
    case 'gradients': {
      const centerRaw = readRequiredProp(row, 'center', label);
      requirePlainRecord(centerRaw, `${label}.center`);
      checkAllowedKeys(centerRaw, XY_KEYS, `${label}.center`);
      const endRaw = readRequiredProp(row, 'end', label);
      requirePlainRecord(endRaw, `${label}.end`);
      checkAllowedKeys(endRaw, XY_KEYS, `${label}.end`);
      const stopsRaw = readArrayField(row, 'stops', label);
      const stops = new Array(stopsRaw.length);
      for (let i = 0; i < stopsRaw.length; i += 1) {
        const stopLabel = `${label}.stops[${i}]`;
        const stop = requirePlainRecord(stopsRaw[i], stopLabel);
        checkAllowedKeys(stop, STOP_KEYS, stopLabel);
        stops[i] = {
          offset: normalizeLength(readRequiredProp(stop, 'offset', stopLabel), `${stopLabel}.offset`),
          color: normalizeColor(readRequiredProp(stop, 'color', stopLabel), `${stopLabel}.color`),
        };
      }
      return {
        kind: readU32Field(row, 'kind', label),
        angle: normalizeLength(readRequiredProp(row, 'angle', label), `${label}.angle`),
        center: {
          x: normalizeLength(readRequiredProp(centerRaw, 'x', `${label}.center`), `${label}.center.x`),
          y: normalizeLength(readRequiredProp(centerRaw, 'y', `${label}.center`), `${label}.center.y`),
        },
        end: {
          x: normalizeLength(readRequiredProp(endRaw, 'x', `${label}.end`), `${label}.end.x`),
          y: normalizeLength(readRequiredProp(endRaw, 'y', `${label}.end`), `${label}.end.y`),
        },
        shape: readU32Field(row, 'shape', label),
        sizeKind: readU32Field(row, 'sizeKind', label),
        sizeX: normalizeLength(readRequiredProp(row, 'sizeX', label), `${label}.sizeX`),
        sizeY: normalizeLength(readRequiredProp(row, 'sizeY', label), `${label}.sizeY`),
        stops,
      };
    }
    case 'shadows': {
      const layersRaw = readArrayField(row, 'layers', label);
      const layers = new Array(layersRaw.length);
      for (let i = 0; i < layersRaw.length; i += 1) {
        const layerLabel = `${label}.layers[${i}]`;
        const layer = requirePlainRecord(layersRaw[i], layerLabel);
        checkAllowedKeys(layer, SHADOW_LAYER_KEYS, layerLabel);
        layers[i] = {
          offsetX: readF32Field(layer, 'offsetX', layerLabel),
          offsetY: readF32Field(layer, 'offsetY', layerLabel),
          blur: readF32Field(layer, 'blur', layerLabel),
          spread: readF32Field(layer, 'spread', layerLabel),
          color: normalizeColor(readRequiredProp(layer, 'color', layerLabel), `${layerLabel}.color`),
          inset: readBoolField(layer, 'inset', layerLabel),
        };
      }
      return {
        target: readU32Field(row, 'target', label),
        boxLayers: readU32Field(row, 'boxLayers', label, OPTIONAL_ZERO),
        textLayers: readU32Field(row, 'textLayers', label, OPTIONAL_ZERO),
        layers,
      };
    }
    case 'transforms': {
      const matrixRaw = readArrayField(row, 'matrix', label);
      if (matrixRaw.length !== 6) throw new RangeError(`${label}.matrix must have 6 finite numbers`);
      const matrix = normalizeF32Array(matrixRaw, `${label}.matrix`);
      return {
        matrix,
        originX: normalizeLength(readRequiredProp(row, 'originX', label), `${label}.originX`),
        originY: normalizeLength(readRequiredProp(row, 'originY', label), `${label}.originY`),
        originZ: normalizeLength(readRequiredProp(row, 'originZ', label), `${label}.originZ`),
        translatePercentX: readF32Field(row, 'translatePercentX', label),
        translatePercentY: readF32Field(row, 'translatePercentY', label),
        translatePercentCrossX: readF32Field(row, 'translatePercentCrossX', label, OPTIONAL_ZERO),
        translatePercentCrossY: readF32Field(row, 'translatePercentCrossY', label, OPTIONAL_ZERO),
        perspective: normalizeLength(readRequiredProp(row, 'perspective', label), `${label}.perspective`),
      };
    }
    case 'clipShapes': {
      const pointsRaw = readArrayField(row, 'points', label);
      const points = new Array(pointsRaw.length);
      for (let i = 0; i < pointsRaw.length; i += 1) {
        const pointLabel = `${label}.points[${i}]`;
        const point = requirePlainRecord(pointsRaw[i], pointLabel);
        checkAllowedKeys(point, XY_KEYS, pointLabel);
        points[i] = {
          x: normalizeLength(readRequiredProp(point, 'x', pointLabel), `${pointLabel}.x`),
          y: normalizeLength(readRequiredProp(point, 'y', pointLabel), `${pointLabel}.y`),
        };
      }
      const readLengthList = (field) => {
        const raw = readArrayField(row, field, label);
        const out = new Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) {
          out[i] = normalizeLength(raw[i], `${label}.${field}[${i}]`);
        }
        return out;
      };
      return {
        kind: readU32Field(row, 'kind', label),
        fillRule: readU32Field(row, 'fillRule', label),
        points,
        insetTop: normalizeLength(readRequiredProp(row, 'insetTop', label), `${label}.insetTop`),
        insetRight: normalizeLength(readRequiredProp(row, 'insetRight', label), `${label}.insetRight`),
        insetBottom: normalizeLength(readRequiredProp(row, 'insetBottom', label), `${label}.insetBottom`),
        insetLeft: normalizeLength(readRequiredProp(row, 'insetLeft', label), `${label}.insetLeft`),
        roundHorizontal: readLengthList('roundHorizontal'),
        roundVertical: readLengthList('roundVertical'),
        radius: normalizeAxis(readRequiredProp(row, 'radius', label), `${label}.radius`),
        radiusX: normalizeAxis(readRequiredProp(row, 'radiusX', label), `${label}.radiusX`),
        radiusY: normalizeAxis(readRequiredProp(row, 'radiusY', label), `${label}.radiusY`),
        positionX: normalizeAxis(readRequiredProp(row, 'positionX', label), `${label}.positionX`),
        positionY: normalizeAxis(readRequiredProp(row, 'positionY', label), `${label}.positionY`),
        refBoxX: readF32Field(row, 'refBoxX', label),
        refBoxY: readF32Field(row, 'refBoxY', label),
        refBoxW: readF32Field(row, 'refBoxW', label),
        refBoxH: readF32Field(row, 'refBoxH', label),
      };
    }
    case 'filters':
    case 'backdropFilters': {
      const stepsRaw = readArrayField(row, 'steps', label);
      const steps = new Array(stepsRaw.length);
      for (let i = 0; i < stepsRaw.length; i += 1) {
        const stepLabel = `${label}.steps[${i}]`;
        const step = requirePlainRecord(stepsRaw[i], stepLabel);
        checkAllowedKeys(step, FILTER_STEP_KEYS, stepLabel);
        steps[i] = {
          kind: readU32Field(step, 'kind', stepLabel),
          value: readF32Field(step, 'value', stepLabel),
          resourceId: readU32Field(step, 'resourceId', stepLabel),
          shadowRef: readU32Field(step, 'shadowRef', stepLabel),
          offsetX: readF32Field(step, 'offsetX', stepLabel),
          offsetY: readF32Field(step, 'offsetY', stepLabel),
          blur: readF32Field(step, 'blur', stepLabel),
          color: normalizeColor(readRequiredProp(step, 'color', stepLabel), `${stepLabel}.color`),
        };
      }
      return { steps };
    }
    case 'backgroundLayers': {
      const layersRaw = readArrayField(row, 'layers', label);
      const layers = new Array(layersRaw.length);
      for (let i = 0; i < layersRaw.length; i += 1) {
        const layerLabel = `${label}.layers[${i}]`;
        const layer = requirePlainRecord(layersRaw[i], layerLabel);
        checkAllowedKeys(layer, BACKGROUND_LAYER_KEYS, layerLabel);
        layers[i] = {
          kind: readU32Field(layer, 'kind', layerLabel),
          color: normalizeColor(readRequiredProp(layer, 'color', layerLabel), `${layerLabel}.color`),
          gradientRef: readU32Field(layer, 'gradientRef', layerLabel),
          imageRef: readU32Field(layer, 'imageRef', layerLabel),
          sizeKind: readU32Field(layer, 'sizeKind', layerLabel),
          sizeX: normalizeLength(readRequiredProp(layer, 'sizeX', layerLabel), `${layerLabel}.sizeX`),
          sizeY: normalizeLength(readRequiredProp(layer, 'sizeY', layerLabel), `${layerLabel}.sizeY`),
          positionX: normalizeAxis(readRequiredProp(layer, 'positionX', layerLabel), `${layerLabel}.positionX`),
          positionY: normalizeAxis(readRequiredProp(layer, 'positionY', layerLabel), `${layerLabel}.positionY`),
          repeatX: readU32Field(layer, 'repeatX', layerLabel),
          repeatY: readU32Field(layer, 'repeatY', layerLabel),
          clip: readU32Field(layer, 'clip', layerLabel),
          origin: readU32Field(layer, 'origin', layerLabel),
          attachment: readU32Field(layer, 'attachment', layerLabel),
        };
      }
      return { layers };
    }
    case 'gridTracks': {
      const tracks = normalizeTrackList(readRequiredProp(row, 'tracks', label), `${label}.tracks`);
      const columnTracksRaw = readOptionalValue(row, 'columnTracks', label);
      const rowTracksRaw = readOptionalValue(row, 'rowTracks', label);
      const columnTracks = columnTracksRaw !== undefined
        ? normalizeTrackList(columnTracksRaw, `${label}.columnTracks`)
        : [];
      const rowTracks = rowTracksRaw !== undefined
        ? normalizeTrackList(rowTracksRaw, `${label}.rowTracks`)
        : [];
      const autoFlowRaw = readOptionalValue(row, 'autoFlow', label);
      const columnStartRaw = readOptionalValue(row, 'columnStart', label);
      const columnEndRaw = readOptionalValue(row, 'columnEnd', label);
      const rowStartRaw = readOptionalValue(row, 'rowStart', label);
      const rowEndRaw = readOptionalValue(row, 'rowEnd', label);
      const flagsRaw = readOptionalValue(row, 'flags', label);
      const autoColumnsRaw = readOptionalValue(row, 'autoColumns', label);
      const autoRowsRaw = readOptionalValue(row, 'autoRows', label);
      const autoFlow = autoFlowRaw !== undefined
        ? normalizeU32Value(autoFlowRaw, `${label}.autoFlow`)
        : 0;
      const columnStart = normalizeGridLine(columnStartRaw, `${label}.columnStart`);
      const columnEnd = normalizeGridLine(columnEndRaw, `${label}.columnEnd`);
      const rowStart = normalizeGridLine(rowStartRaw, `${label}.rowStart`);
      const rowEnd = normalizeGridLine(rowEndRaw, `${label}.rowEnd`);
      const autoColumns = autoColumnsRaw !== undefined
        ? normalizeTrackList(autoColumnsRaw, `${label}.autoColumns`)
        : [];
      const autoRows = autoRowsRaw !== undefined
        ? normalizeTrackList(autoRowsRaw, `${label}.autoRows`)
        : [];
      let flags;
      if (flagsRaw !== undefined) {
        flags = normalizeU32Value(flagsRaw, `${label}.flags`);
      } else {
        const lineSet = (line) => line.kind !== 0 || line.value !== 0 || line.name !== 0;
        const payload = autoFlow !== 0
          || lineSet(columnStart) || lineSet(columnEnd) || lineSet(rowStart) || lineSet(rowEnd)
          || autoColumns.length !== 0 || autoRows.length !== 0;
        const anyExtPresent = autoFlowRaw !== undefined || columnStartRaw !== undefined || columnEndRaw !== undefined
          || rowStartRaw !== undefined || rowEndRaw !== undefined
          || autoColumnsRaw !== undefined || autoRowsRaw !== undefined;
        const explicit = payload || anyExtPresent;
        flags = explicit ? UST1_GRID_FLAG_EXPLICIT : 0;
      }
      return {
        axis: readU32Field(row, 'axis', label),
        tracks,
        columnTracks,
        rowTracks,
        autoFlow,
        columnStart,
        columnEnd,
        rowStart,
        rowEnd,
        flags,
        autoColumns,
        autoRows,
      };
    }
    case 'animations': {
      const entriesRaw = readArrayField(row, 'entries', label);
      const entries = new Array(entriesRaw.length);
      for (let i = 0; i < entriesRaw.length; i += 1) {
        const entryLabel = `${label}.entries[${i}]`;
        const entry = requirePlainRecord(entriesRaw[i], entryLabel);
        checkAllowedKeys(entry, ANIMATION_ENTRY_KEYS, entryLabel);
        entries[i] = {
          entryKind: readU32Field(entry, 'entryKind', entryLabel),
          keyframesRef: readU32Field(entry, 'keyframesRef', entryLabel),
          propertyId: readU32Field(entry, 'propertyId', entryLabel),
          duration: readF32Field(entry, 'duration', entryLabel),
          delay: readF32Field(entry, 'delay', entryLabel),
          easingKind: readU32Field(entry, 'easingKind', entryLabel),
          easingKeyword: readU32Field(entry, 'easingKeyword', entryLabel),
          bezierX1: readF32Field(entry, 'bezierX1', entryLabel),
          bezierY1: readF32Field(entry, 'bezierY1', entryLabel),
          bezierX2: readF32Field(entry, 'bezierX2', entryLabel),
          bezierY2: readF32Field(entry, 'bezierY2', entryLabel),
          stepsCount: readU32Field(entry, 'stepsCount', entryLabel),
          stepsPosition: readU32Field(entry, 'stepsPosition', entryLabel),
          iterationKind: readU32Field(entry, 'iterationKind', entryLabel),
          iterationCount: readF32Field(entry, 'iterationCount', entryLabel),
          direction: readU32Field(entry, 'direction', entryLabel),
          fillMode: readU32Field(entry, 'fillMode', entryLabel),
          playState: readU32Field(entry, 'playState', entryLabel),
          easingStops: normalizeF32Array(readArrayField(entry, 'easingStops', entryLabel), `${entryLabel}.easingStops`),
        };
      }
      return { entries };
    }
    case 'textExtras': {
      const out = {
        hasTextStroke: readBoolField(row, 'hasTextStroke', label),
        textStrokeWidth: readF32Field(row, 'textStrokeWidth', label),
        textStrokeColor: normalizeColor(readRequiredProp(row, 'textStrokeColor', label), `${label}.textStrokeColor`),
        hasTextFillColor: readBoolField(row, 'hasTextFillColor', label),
        textFillColor: normalizeColor(readRequiredProp(row, 'textFillColor', label), `${label}.textFillColor`),
        fontVariantNumericMask: readU32Field(row, 'fontVariantNumericMask', label),
        fontFamilyId: readU32Field(row, 'fontFamilyId', label),
        fontStyle: readU32Field(row, 'fontStyle', label),
        whiteSpace: readU32Field(row, 'whiteSpace', label),
        wordBreak: readU32Field(row, 'wordBreak', label),
        overflowWrap: readU32Field(row, 'overflowWrap', label),
        flexBasisKind: readU32Field(row, 'flexBasisKind', label, OPTIONAL_ZERO),
        flexBasisValue: readF32Field(row, 'flexBasisValue', label, OPTIONAL_ZERO),
        flexBasisPxTerm: readF32Field(row, 'flexBasisPxTerm', label, OPTIONAL_ZERO),
        fontChainId: readU32Field(row, 'fontChainId', label, OPTIONAL_ZERO),
      };
      const borderRaw = readOptionalValue(row, 'borderColors', label);
      if (borderRaw !== undefined) {
        out.borderColors = normalizeBorderColors(borderRaw, `${label}.borderColors`);
      }
      return out;
    }
    case 'tableStyles': {
      return {
        tableLayout: readU32Field(row, 'tableLayout', label),
        borderCollapse: readU32Field(row, 'borderCollapse', label),
        borderSpacingX: normalizeLength(readRequiredProp(row, 'borderSpacingX', label), `${label}.borderSpacingX`),
        borderSpacingY: normalizeLength(readRequiredProp(row, 'borderSpacingY', label), `${label}.borderSpacingY`),
        borderSpacingCount: readU32Field(row, 'borderSpacingCount', label),
        captionSide: readU32Field(row, 'captionSide', label),
        emptyCells: readU32Field(row, 'emptyCells', label),
      };
    }
    case 'images': {
      return {
        resourceId: readU32Field(row, 'resourceId', label),
        intrinsicWidth: readF32Field(row, 'intrinsicWidth', label),
        intrinsicHeight: readF32Field(row, 'intrinsicHeight', label),
        objectFit: readU32Field(row, 'objectFit', label),
        objectPositionX: normalizeAxis(readRequiredProp(row, 'objectPositionX', label), `${label}.objectPositionX`),
        objectPositionY: normalizeAxis(readRequiredProp(row, 'objectPositionY', label), `${label}.objectPositionY`),
      };
    }
    default:
      throw new TypeError(`unknown side table kind ${describeValue(kind)}`);
  }
}

function normalizeTables(tables) {
  if (!isPlainRecord(tables)) {
    throw new TypeError(`tables must be a plain side-tables container object, got ${describeValue(tables)}`);
  }
  checkAllowedKeys(tables, TABLE_KEYS, 'tables');
  const out = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const rawValue = readOptionalValue(tables, kind, 'tables');
    if (rawValue === undefined) {
      throw new TypeError(`tables.${kind} is required`);
    }
    if (!Array.isArray(rawValue)) {
      throw new TypeError(`tables.${kind} must be an array of rows, got ${describeValue(rawValue)}`);
    }
    const rowsRaw = rawValue;
    let length;
    try {
      length = rowsRaw.length;
    } catch {
      throw new TypeError(`tables.${kind} length could not be read`);
    }
    if (length > UST1_MAX_ROWS_PER_TABLE) {
      throw new RangeError(`tables.${kind} has ${length} rows, exceeding the supported limit ${UST1_MAX_ROWS_PER_TABLE}`);
    }
    const rows = new Array(length);
    for (let i = 0; i < length; i += 1) {
      rows[i] = normalizeRow(kind, rowsRaw[i], `${kind}[${i}]`);
    }
    out[kind] = rows;
  }
  return out;
}

function normalizeStrings(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(`strings must be an array of strings, got ${describeValue(value)}`);
  }
  let length;
  try {
    length = value.length;
  } catch {
    throw new TypeError('strings length could not be read');
  }
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) {
    const s = value[i];
    if (typeof s !== 'string') {
      throw new TypeError(`strings[${i}] must be a string, got ${describeValue(s)}`);
    }
    if (!isValidUtf8Text(s)) {
      throw new RangeError(`strings[${i}] contains a lone UTF-16 surrogate and cannot be encoded as UTF-8`);
    }
    out[i] = s;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Strict UST1 row validation (mirrors crates/audit-ust1/src/validate.rs)
// ---------------------------------------------------------------------------

const isGradientKind = (v) => v >= 1 && v <= 6;
const isGradientShape = (v) => v <= 2;
const isGradientSize = (v) => v <= 5;
const isShadowTarget = (v) => v >= 1 && v <= 3;
const isClipKind = (v) => v >= 1 && v <= 6;
const isFillRule = (v) => v <= 2;
const isClipRadiusKeyword = (v) => v <= 4;
const isPositionKeyword = (v) => v <= 5;
const isFilterKind = (v) => v >= 1 && v <= 11;
const isBgLayerKind = (v) => v >= 1 && v <= 4;
const isBgSizeKind = (v) => v <= 4;
const isBgRepeat = (v) => v <= 4;
const isBgClip = (v) => v <= 4;
const isBgOrigin = (v) => v <= 3;
const isBgAttachment = (v) => v <= 3;
const isGridAxis = (v) => v >= 1 && v <= 3;
const isGridTrackKind = (v) => v >= 1 && v <= 9;
const isGridRepeatKind = (v) => v <= 3;
const isAnimationEntryKind = (v) => v >= 1 && v <= 2;
const isEasingKind = (v) => v <= 4;
const isEasingKeyword = (v) => v <= 7;
const isStepsPosition = (v) => v <= 6;
const isIterationKind = (v) => v <= 2;
const isAnimationDirection = (v) => v <= 4;
const isFillMode = (v) => v <= 4;
const isPlayState = (v) => v <= 2;
const isFontStyle = (v) => v <= 3;
const isWhiteSpace = (v) => v <= 6;
const isWordBreak = (v) => v <= 4;
const isOverflowWrap = (v) => v <= 3;
const isFlexBasisKind = (v) => v <= 3;
const isTableLayout = (v) => v <= 2;
const isBorderCollapse = (v) => v <= 2;
const isCaptionSide = (v) => v <= 4;
const isEmptyCells = (v) => v <= 2;
const isObjectFit = (v) => v <= 5;
const isGridLineKind = (v) => v <= 4;

const FONT_VARIANT_NUMERIC_KNOWN = 0x1ff;
const FONT_VARIANT_NORMAL = 1 << 0;
const FONT_VARIANT_LINING = 1 << 1;
const FONT_VARIANT_OLDSTYLE = 1 << 2;
const FONT_VARIANT_PROPORTIONAL = 1 << 3;
const FONT_VARIANT_TABULAR = 1 << 4;
const FONT_VARIANT_DIAGONAL_FRACTIONS = 1 << 5;
const FONT_VARIANT_STACKED_FRACTIONS = 1 << 6;

function checkFinite(value, context) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`non-finite f32 at ${context}`);
  }
}

function checkEnumValue(value, predicate, context) {
  if (!predicate(value)) {
    throw new RangeError(`invalid enum code ${value} at ${context}`);
  }
}

function checkInvalidValue(value, context) {
  throw new RangeError(`invalid value ${value} at ${context}`);
}

function checkLength(len, angle, context) {
  const maxUnit = angle ? 4 : 9;
  if (len.unit > maxUnit) throw new RangeError(`invalid enum code ${len.unit} at ${context}`);
  checkFinite(len.value, context);
  checkFinite(len.pxTerm, context);
  if (len.unit === 0 && len.value !== 0) checkInvalidValue(len.value, context);
  if (angle) {
    if (len.pxTerm !== 0) checkInvalidValue(len.pxTerm, context);
  } else if (len.unit !== 8 && len.pxTerm !== 0) {
    checkInvalidValue(len.pxTerm, context);
  }
}

function checkColor(color, context) {
  for (let i = 0; i < 4; i += 1) {
    const channel = color[i];
    checkFinite(channel, context);
    if (!(channel >= 0 && channel <= 1)) checkInvalidValue(channel, context);
  }
}

function checkAxis(axis, keywordMax, nonNegative, context) {
  if (axis.kind > 3) checkInvalidValue(axis.kind, context);
  if (axis.keyword > keywordMax) throw new RangeError(`invalid enum code ${axis.keyword} at ${context}`);
  if (axis.unit > 9) throw new RangeError(`invalid enum code ${axis.unit} at ${context}`);
  checkFinite(axis.value, context);
  checkFinite(axis.pxTerm, context);
  if (axis.unit !== 8 && axis.pxTerm !== 0) checkInvalidValue(axis.pxTerm, context);
  switch (axis.kind) {
    case 0:
      if (axis.keyword !== 0 || axis.unit !== 0 || axis.value !== 0 || axis.pxTerm !== 0) {
        checkInvalidValue(0, context);
      }
      break;
    case 1:
      if (axis.keyword === 0 || axis.unit !== 0 || axis.value !== 0 || axis.pxTerm !== 0) {
        checkInvalidValue(1, context);
      }
      break;
    case 2:
      if (axis.keyword !== 0 || axis.unit === 0) checkInvalidValue(2, context);
      break;
    case 3:
      if (axis.keyword === 0 || axis.unit === 0) checkInvalidValue(3, context);
      break;
    default:
      break;
  }
  if (nonNegative && axis.kind !== 1 && axis.unit !== 8 && axis.value < 0) {
    checkInvalidValue(axis.value, context);
  }
}

function checkRadius(radius, keywordMax, context) {
  // ASV2 radius kind codes differ from axisPosition: 0 unset, 1 length, 2 keyword.
  if (radius.kind > 2) checkInvalidValue(radius.kind, context);
  if (radius.keyword > keywordMax) throw new RangeError(`invalid enum code ${radius.keyword} at ${context}`);
  if (radius.unit > 9) throw new RangeError(`invalid enum code ${radius.unit} at ${context}`);
  checkFinite(radius.value, context);
  checkFinite(radius.pxTerm, context);
  if (radius.unit !== 8 && radius.pxTerm !== 0) checkInvalidValue(radius.pxTerm, context);
  if (radius.kind === 0) {
    if (radius.keyword !== 0 || radius.unit !== 0 || radius.value !== 0 || radius.pxTerm !== 0) {
      checkInvalidValue(0, context);
    }
  } else if (radius.kind === 1) {
    if (radius.keyword !== 0 || radius.unit === 0) checkInvalidValue(1, context);
    if (radius.unit !== 8 && radius.value < 0) checkInvalidValue(radius.value, context);
  } else if (radius.keyword === 0 || radius.unit !== 0 || radius.value !== 0) {
    checkInvalidValue(2, context);
  }
}

function checkStringRef(value, ctx, context) {
  if (value > ctx.strings) {
    throw new RangeError(`reference ${value} out of range (limit ${ctx.strings}) at ${context}`);
  }
}

function checkRequiredStringRef(value, ctx, context) {
  if (value === 0 || value > ctx.strings) {
    throw new RangeError(`reference ${value} out of range (limit ${ctx.strings}) at ${context}`);
  }
}

function checkTableRef(value, targetKindIndex, ctx, context) {
  const limit = ctx.counts[targetKindIndex];
  if (value > limit) {
    throw new RangeError(`reference ${value} out of range (limit ${limit}) at ${context}`);
  }
}

function checkCount(length, min, max, context) {
  if (length > max) throw new RangeError(`value ${length} exceeds limit ${max} at ${context}`);
  if (length < min) checkInvalidValue(length, context);
}

function checkBoolValue(value, context) {
  if (typeof value !== 'boolean') throw new RangeError(`invalid bool word at ${context}`);
}

function validateGradientsRow(row) {
  checkEnumValue(row.kind, isGradientKind, 'gradients.kind');
  checkLength(row.angle, true, 'gradients.angle');
  checkLength(row.center.x, false, 'gradients.centerX');
  checkLength(row.center.y, false, 'gradients.centerY');
  checkLength(row.end.x, false, 'gradients.endX');
  checkLength(row.end.y, false, 'gradients.endY');
  checkEnumValue(row.shape, isGradientShape, 'gradients.shape');
  checkEnumValue(row.sizeKind, isGradientSize, 'gradients.sizeKind');
  checkLength(row.sizeX, false, 'gradients.sizeX');
  checkLength(row.sizeY, false, 'gradients.sizeY');
  checkCount(row.stops.length, 1, UST1_MAX_CHILDREN, 'gradients.stops');
  for (const stop of row.stops) {
    checkLength(stop.offset, false, 'gradients.stop.offset');
    checkColor(stop.color, 'gradients.stop.color');
  }
}

function validateShadowsRow(row) {
  checkEnumValue(row.target, isShadowTarget, 'shadows.target');
  checkCount(row.layers.length, 1, UST1_MAX_CHILDREN, 'shadows.layers');
  for (const layer of row.layers) {
    checkFinite(layer.offsetX, 'shadows.offsetX');
    checkFinite(layer.offsetY, 'shadows.offsetY');
    checkFinite(layer.blur, 'shadows.blur');
    if (layer.blur < 0) checkInvalidValue(layer.blur, 'shadows.blur');
    checkFinite(layer.spread, 'shadows.spread');
    checkColor(layer.color, 'shadows.color');
    checkBoolValue(layer.inset, 'shadows.inset');
  }
  if (row.target === 3) {
    if (row.boxLayers < 1 || row.textLayers < 1) {
      checkInvalidValue(row.boxLayers, 'shadows.boxLayers/textLayers');
    }
    if (row.boxLayers + row.textLayers !== row.layers.length) {
      checkInvalidValue(row.boxLayers, 'shadows.boxLayers+textLayers');
    }
  } else if (row.boxLayers !== 0 || row.textLayers !== 0) {
    checkInvalidValue(row.boxLayers, 'shadows.boxLayers/textLayers');
  }
}

function validateTransformsRow(row) {
  for (const value of row.matrix) checkFinite(value, 'transforms.matrix');
  checkLength(row.originX, false, 'transforms.originX');
  checkLength(row.originY, false, 'transforms.originY');
  checkLength(row.originZ, false, 'transforms.originZ');
  checkFinite(row.translatePercentX, 'transforms.translatePercentX');
  checkFinite(row.translatePercentY, 'transforms.translatePercentY');
  checkFinite(row.translatePercentCrossX, 'transforms.translatePercentCrossX');
  checkFinite(row.translatePercentCrossY, 'transforms.translatePercentCrossY');
  checkLength(row.perspective, false, 'transforms.perspective');
}

function validateClipShapesRow(row) {
  checkEnumValue(row.kind, isClipKind, 'clipShapes.kind');
  checkEnumValue(row.fillRule, isFillRule, 'clipShapes.fillRule');
  checkCount(row.points.length, 0, UST1_MAX_CHILDREN, 'clipShapes.points');
  if (row.kind === 1) {
    if (row.points.length < 3) checkInvalidValue(row.points.length, 'clipShapes.points');
  } else if (row.points.length !== 0) {
    checkInvalidValue(row.points.length, 'clipShapes.points');
  }
  for (const point of row.points) {
    checkLength(point.x, false, 'clipShapes.point.x');
    checkLength(point.y, false, 'clipShapes.point.y');
  }
  checkLength(row.insetTop, false, 'clipShapes.insetTop');
  checkLength(row.insetRight, false, 'clipShapes.insetRight');
  checkLength(row.insetBottom, false, 'clipShapes.insetBottom');
  checkLength(row.insetLeft, false, 'clipShapes.insetLeft');
  for (const [name, list] of [['clipShapes.roundHorizontal', row.roundHorizontal], ['clipShapes.roundVertical', row.roundVertical]]) {
    if (list.length !== 0 && list.length !== 4) checkInvalidValue(list.length, name);
    for (const len of list) {
      checkLength(len, false, name);
      if (len.unit !== 8 && len.value < 0) checkInvalidValue(len.value, name);
    }
  }
  checkRadius(row.radius, 4, 'clipShapes.radius');
  checkRadius(row.radiusX, 4, 'clipShapes.radiusX');
  checkRadius(row.radiusY, 4, 'clipShapes.radiusY');
  checkAxis(row.positionX, 5, false, 'clipShapes.positionX');
  checkAxis(row.positionY, 5, false, 'clipShapes.positionY');
  checkFinite(row.refBoxX, 'clipShapes.refBoxX');
  checkFinite(row.refBoxY, 'clipShapes.refBoxY');
  checkFinite(row.refBoxW, 'clipShapes.refBoxW');
  checkFinite(row.refBoxH, 'clipShapes.refBoxH');
  if (!(row.refBoxW > 0) || !(row.refBoxH > 0)) checkInvalidValue(row.refBoxW, 'clipShapes.refBox');
}

function validateFiltersRow(row, ctx) {
  checkCount(row.steps.length, 1, UST1_MAX_CHILDREN, 'filters.steps');
  for (const step of row.steps) {
    checkEnumValue(step.kind, isFilterKind, 'filters.kind');
    checkFinite(step.value, 'filters.value');
    checkFinite(step.offsetX, 'filters.offsetX');
    checkFinite(step.offsetY, 'filters.offsetY');
    checkFinite(step.blur, 'filters.blur');
    checkColor(step.color, 'filters.color');
    checkTableRef(step.shadowRef, KIND_SHADOWS, ctx, 'filters.shadowRef');
    if (step.kind === 10) {
      checkRequiredStringRef(step.resourceId, ctx, 'filters.resourceId');
      if (step.shadowRef !== 0) checkInvalidValue(step.shadowRef, 'filters.shadowRef');
    } else if (step.kind === 11) {
      if (step.resourceId !== 0) checkInvalidValue(step.resourceId, 'filters.resourceId');
      if (step.blur < 0) checkInvalidValue(step.blur, 'filters.blur');
    } else {
      if (step.resourceId !== 0) checkInvalidValue(step.resourceId, 'filters.resourceId');
      if (step.shadowRef !== 0) checkInvalidValue(step.shadowRef, 'filters.shadowRef');
      if (step.kind === 1 && step.value < 0) checkInvalidValue(step.value, 'filters.value');
      if (step.kind !== 9 && step.value < 0) checkInvalidValue(step.value, 'filters.value');
      if ([4, 5, 6, 8].includes(step.kind) && step.value > 1) checkInvalidValue(step.value, 'filters.value');
    }
  }
}

function validateBackgroundLayersRow(row, ctx) {
  checkCount(row.layers.length, 1, UST1_MAX_CHILDREN, 'backgroundLayers.layers');
  for (const layer of row.layers) {
    checkEnumValue(layer.kind, isBgLayerKind, 'backgroundLayers.kind');
    checkColor(layer.color, 'backgroundLayers.color');
    checkTableRef(layer.gradientRef, KIND_GRADIENTS, ctx, 'backgroundLayers.gradientRef');
    checkTableRef(layer.imageRef, KIND_IMAGES, ctx, 'backgroundLayers.imageRef');
    if (layer.kind === 2) {
      if (layer.gradientRef === 0 || layer.imageRef !== 0) checkInvalidValue(layer.gradientRef, 'backgroundLayers.gradientRef');
    } else if (layer.kind === 3) {
      if (layer.imageRef === 0 || layer.gradientRef !== 0) checkInvalidValue(layer.imageRef, 'backgroundLayers.imageRef');
    } else if (layer.gradientRef !== 0 || layer.imageRef !== 0) {
      checkInvalidValue(layer.gradientRef, 'backgroundLayers.refs');
    }
    checkEnumValue(layer.sizeKind, isBgSizeKind, 'backgroundLayers.sizeKind');
    checkLength(layer.sizeX, false, 'backgroundLayers.sizeX');
    checkLength(layer.sizeY, false, 'backgroundLayers.sizeY');
    if (layer.sizeKind === 2 || layer.sizeKind === 3) {
      if (layer.sizeX.unit !== 0 || layer.sizeX.value !== 0
        || layer.sizeY.unit !== 0 || layer.sizeY.value !== 0) {
        checkInvalidValue(layer.sizeKind, 'backgroundLayers.size');
      }
    }
    checkAxis(layer.positionX, 5, false, 'backgroundLayers.positionX');
    checkAxis(layer.positionY, 5, false, 'backgroundLayers.positionY');
    checkEnumValue(layer.repeatX, isBgRepeat, 'backgroundLayers.repeatX');
    checkEnumValue(layer.repeatY, isBgRepeat, 'backgroundLayers.repeatY');
    checkEnumValue(layer.clip, isBgClip, 'backgroundLayers.clip');
    checkEnumValue(layer.origin, isBgOrigin, 'backgroundLayers.origin');
    checkEnumValue(layer.attachment, isBgAttachment, 'backgroundLayers.attachment');
  }
}

function validateGridLine(line, ctx, context) {
  checkEnumValue(line.kind, isGridLineKind, context);
  switch (line.kind) {
    case UST1_GRID_LINE_AUTO:
      if (line.value !== 0 || line.name !== 0) checkInvalidValue(line.value, context);
      break;
    case UST1_GRID_LINE_INTEGER:
      if (line.name !== 0) checkInvalidValue(line.name, context);
      break;
    case UST1_GRID_LINE_SPAN:
      if (line.name !== 0 || (line.value | 0) < 1) checkInvalidValue(line.value, context);
      break;
    case UST1_GRID_LINE_NAMED:
      checkRequiredStringRef(line.name, ctx, context);
      break;
    case UST1_GRID_LINE_SPAN_NAMED:
      checkRequiredStringRef(line.name, ctx, context);
      if ((line.value | 0) < 1) checkInvalidValue(line.value, context);
      break;
    default:
      break;
  }
}

function validateTrackNode(node, ctx, depth, context) {
  if (depth > UST1_MAX_TRACK_DEPTH) {
    throw new RangeError(`value ${depth} exceeds limit ${UST1_MAX_TRACK_DEPTH} at ${context}`);
  }
  checkEnumValue(node.kind, isGridTrackKind, context);
  checkEnumValue(node.countKind, isGridRepeatKind, context);
  if (node.unit > 9) throw new RangeError(`invalid enum code ${node.unit} at ${context}`);
  checkFinite(node.value, context);
  checkFinite(node.pxTerm, context);
  if (node.unit !== 8 && node.pxTerm !== 0) checkInvalidValue(node.pxTerm, context);
  const kind = node.kind;
  if (kind === 2) {
    if (node.unit === 0) checkInvalidValue(node.unit, context);
    if (node.unit !== 8 && node.value < 0) checkInvalidValue(node.value, context);
  } else if (kind === 3) {
    if (node.unit !== 0 || node.value < 0) checkInvalidValue(node.unit, context);
  } else if (kind === 8) {
    if (node.unit !== 0 || node.value !== 0) checkInvalidValue(node.unit, context);
    if (node.countKind === 1) {
      if (node.count < 1) checkInvalidValue(node.count, context);
    } else if (node.countKind === 2 || node.countKind === 3) {
      if (node.count !== 0) checkInvalidValue(node.count, context);
    } else {
      checkInvalidValue(node.countKind, context);
    }
  } else if (node.unit !== 0 || node.value !== 0) {
    checkInvalidValue(node.unit, context);
  }
  if (kind !== 8 && (node.countKind !== 0 || node.count !== 0)) {
    checkInvalidValue(node.count, context);
  }
  const isMinmax = kind === 6;
  const isFit = kind === 7;
  if ((node.fitValue !== null) !== isFit) checkInvalidValue(node.fitValue === null ? 0 : 1, context);
  if ((node.min !== null) !== isMinmax || (node.max !== null) !== isMinmax) {
    checkInvalidValue(0, context);
  }
  if (node.fitValue !== null) {
    validateTrackNode(node.fitValue, ctx, depth + 1, context);
    if (node.fitValue.kind !== 2) checkInvalidValue(node.fitValue.kind, context);
  }
  if (node.min !== null) {
    validateTrackNode(node.min, ctx, depth + 1, context);
    if (node.min.kind === 3 || [6, 7, 8, 9].includes(node.min.kind)) {
      checkInvalidValue(node.min.kind, context);
    }
  }
  if (node.max !== null) {
    validateTrackNode(node.max, ctx, depth + 1, context);
    if ([6, 7, 8, 9].includes(node.max.kind)) checkInvalidValue(node.max.kind, context);
  }
  if (kind === 8) {
    checkCount(node.tracks.length, 1, UST1_MAX_CHILDREN, context);
  } else if (node.tracks.length !== 0) {
    checkInvalidValue(node.tracks.length, context);
  }
  for (const child of node.tracks) validateTrackNode(child, ctx, depth + 1, context);
  if (kind === 9) {
    checkCount(node.nameIds.length, 1, UST1_MAX_CHILDREN, context);
  } else if (node.nameIds.length !== 0) {
    checkInvalidValue(node.nameIds.length, context);
  }
  for (const id of node.nameIds) checkRequiredStringRef(id, ctx, context);
}

function validateTrackList(tracks, ctx, context) {
  checkCount(tracks.length, 1, UST1_MAX_CHILDREN, context);
  for (const node of tracks) validateTrackNode(node, ctx, 1, context);
}

function validateGridTracksRow(row, ctx) {
  checkEnumValue(row.axis, isGridAxis, 'gridTracks.axis');
  if (row.axis === 3) {
    validateTrackList(row.columnTracks, ctx, 'gridTracks.columnTracks');
    validateTrackList(row.rowTracks, ctx, 'gridTracks.rowTracks');
    if (row.tracks.length !== row.columnTracks.length) {
      checkInvalidValue(row.tracks.length, 'gridTracks.tracks');
    }
    for (const node of row.tracks) validateTrackNode(node, ctx, 1, 'gridTracks.tracks');
  } else {
    validateTrackList(row.tracks, ctx, 'gridTracks.tracks');
    if (row.columnTracks.length !== 0 || row.rowTracks.length !== 0) {
      checkInvalidValue(row.columnTracks.length, 'gridTracks.columnTracks');
    }
  }
  if ((row.autoFlow & ~UST1_GRID_AUTO_FLOW_KNOWN) !== 0) {
    throw new RangeError(`invalid enum code ${row.autoFlow} at gridTracks.autoFlow`);
  }
  if ((row.autoFlow & UST1_GRID_AUTO_FLOW_ROW) !== 0 && (row.autoFlow & UST1_GRID_AUTO_FLOW_COLUMN) !== 0) {
    checkInvalidValue(row.autoFlow, 'gridTracks.autoFlow');
  }
  validateGridLine(row.columnStart, ctx, 'gridTracks.columnStart');
  validateGridLine(row.columnEnd, ctx, 'gridTracks.columnEnd');
  validateGridLine(row.rowStart, ctx, 'gridTracks.rowStart');
  validateGridLine(row.rowEnd, ctx, 'gridTracks.rowEnd');
  if (row.autoColumns.length !== 0) validateTrackList(row.autoColumns, ctx, 'gridTracks.autoColumns');
  if (row.autoRows.length !== 0) validateTrackList(row.autoRows, ctx, 'gridTracks.autoRows');
  if ((row.flags & ~UST1_GRID_FLAGS_KNOWN) !== 0) {
    throw new RangeError(`invalid enum code ${row.flags} at gridTracks.flags`);
  }
  const explicit = (row.flags & UST1_GRID_FLAG_EXPLICIT) !== 0;
  const lineSet = (line) => line.kind !== 0 || line.value !== 0 || line.name !== 0;
  const hasExtensionPayload = row.autoFlow !== 0
    || lineSet(row.columnStart)
    || lineSet(row.columnEnd)
    || lineSet(row.rowStart)
    || lineSet(row.rowEnd)
    || row.autoColumns.length !== 0
    || row.autoRows.length !== 0;
  if (hasExtensionPayload && !explicit) checkInvalidValue(row.flags, 'gridTracks.flags');
}

function validateAnimationsRow(row, ctx) {
  checkCount(row.entries.length, 1, UST1_MAX_CHILDREN, 'animations.entries');
  for (const entry of row.entries) {
    checkEnumValue(entry.entryKind, isAnimationEntryKind, 'animations.entryKind');
    checkStringRef(entry.keyframesRef, ctx, 'animations.keyframesRef');
    checkStringRef(entry.propertyId, ctx, 'animations.propertyId');
    checkFinite(entry.duration, 'animations.duration');
    if (entry.duration < 0) checkInvalidValue(entry.duration, 'animations.duration');
    checkFinite(entry.delay, 'animations.delay');
    checkEnumValue(entry.easingKind, isEasingKind, 'animations.easingKind');
    checkEnumValue(entry.easingKeyword, isEasingKeyword, 'animations.easingKeyword');
    checkFinite(entry.bezierX1, 'animations.bezierX1');
    checkFinite(entry.bezierY1, 'animations.bezierY1');
    checkFinite(entry.bezierX2, 'animations.bezierX2');
    checkFinite(entry.bezierY2, 'animations.bezierY2');
    checkEnumValue(entry.stepsPosition, isStepsPosition, 'animations.stepsPosition');
    checkEnumValue(entry.iterationKind, isIterationKind, 'animations.iterationKind');
    checkFinite(entry.iterationCount, 'animations.iterationCount');
    checkEnumValue(entry.direction, isAnimationDirection, 'animations.direction');
    checkEnumValue(entry.fillMode, isFillMode, 'animations.fillMode');
    checkEnumValue(entry.playState, isPlayState, 'animations.playState');
    checkCount(entry.easingStops.length, 0, UST1_MAX_CHILDREN, 'animations.easingStops');

    if (entry.entryKind === 1) {
      if (entry.propertyId !== 0) checkInvalidValue(entry.propertyId, 'animations.propertyId');
    } else if (entry.entryKind === 2) {
      if (entry.propertyId === 0) {
        throw new RangeError(`reference 0 out of range (limit ${ctx.strings}) at animations.propertyId`);
      }
      if (entry.keyframesRef !== 0) checkInvalidValue(entry.keyframesRef, 'animations.keyframesRef');
      if (entry.iterationKind !== 0 || entry.iterationCount !== 0) {
        checkInvalidValue(entry.iterationKind, 'animations.iteration');
      }
    }

    if (entry.easingKind === 1) {
      if (entry.easingKeyword === 0) {
        throw new RangeError('invalid enum code 0 at animations.easingKeyword');
      }
    } else if (entry.easingKind === 2) {
      if (entry.easingKeyword !== 0
        || !(entry.bezierX1 >= 0 && entry.bezierX1 <= 1)
        || !(entry.bezierX2 >= 0 && entry.bezierX2 <= 1)) {
        checkInvalidValue(entry.bezierX1, 'animations.bezier');
      }
    } else if (entry.easingKind === 3) {
      if (entry.easingKeyword !== 0
        || entry.stepsCount < 1
        || (entry.stepsPosition === 3 && entry.stepsCount < 2)) {
        checkInvalidValue(entry.stepsCount, 'animations.stepsCount');
      }
    } else if (entry.easingKind === 4) {
      if (entry.easingKeyword !== 0) checkInvalidValue(entry.easingKeyword, 'animations.easingKeyword');
    } else if (entry.easingKeyword !== 0 || entry.stepsCount !== 0 || entry.stepsPosition !== 0) {
      checkInvalidValue(entry.easingKind, 'animations.easing');
    }
    if (entry.easingKind !== 2
      && (entry.bezierX1 !== 0 || entry.bezierY1 !== 0 || entry.bezierX2 !== 0 || entry.bezierY2 !== 0)) {
      checkInvalidValue(entry.bezierX1, 'animations.bezier');
    }
    if (entry.easingKind !== 3 && (entry.stepsCount !== 0 || entry.stepsPosition !== 0)) {
      checkInvalidValue(entry.stepsCount, 'animations.steps');
    }
    if (entry.iterationKind === 1) {
      if (!(entry.iterationCount > 0)) checkInvalidValue(entry.iterationCount, 'animations.iterationCount');
    } else if (entry.iterationCount !== 0) {
      checkInvalidValue(entry.iterationCount, 'animations.iterationCount');
    }
    if (entry.easingKind === 4) {
      if (entry.easingStops.length < 4 || entry.easingStops.length % 2 !== 0) {
        checkInvalidValue(entry.easingStops.length, 'animations.easingStops');
      }
    } else if (entry.easingStops.length !== 0) {
      checkInvalidValue(entry.easingStops.length, 'animations.easingStops');
    }
    let previousOffset = null;
    for (let i = 0; i < entry.easingStops.length; i += 1) {
      const value = entry.easingStops[i];
      checkFinite(value, 'animations.easingStops');
      if (i % 2 === 0) {
        if (!(value >= 0 && value <= 1)) checkInvalidValue(value, 'animations.easingStops');
        if (previousOffset !== null && value < previousOffset) checkInvalidValue(value, 'animations.easingStops');
        previousOffset = value;
      }
    }
  }
}

function validateTextExtrasRow(row, ctx) {
  checkFinite(row.textStrokeWidth, 'textExtras.textStrokeWidth');
  if (row.textStrokeWidth < 0) checkInvalidValue(row.textStrokeWidth, 'textExtras.textStrokeWidth');
  checkColor(row.textStrokeColor, 'textExtras.textStrokeColor');
  checkColor(row.textFillColor, 'textExtras.textFillColor');
  if (row.borderColors !== undefined) {
    if (!Array.isArray(row.borderColors) || row.borderColors.length !== 4) {
      throw new RangeError('textExtras.borderColors must carry 4 side colors');
    }
    for (let side = 0; side < 4; side += 1) checkColor(row.borderColors[side], 'textExtras.borderColors');
  }
  const mask = row.fontVariantNumericMask;
  if ((mask & ~FONT_VARIANT_NUMERIC_KNOWN) !== 0) {
    throw new RangeError(`invalid enum code ${mask} at textExtras.fontVariantNumericMask`);
  }
  if ((mask & FONT_VARIANT_NORMAL) !== 0 && mask !== FONT_VARIANT_NORMAL) {
    checkInvalidValue(mask, 'textExtras.fontVariantNumericMask');
  }
  if ((mask & FONT_VARIANT_LINING) !== 0 && (mask & FONT_VARIANT_OLDSTYLE) !== 0) {
    checkInvalidValue(mask, 'textExtras.fontVariantNumericMask');
  }
  if ((mask & FONT_VARIANT_PROPORTIONAL) !== 0 && (mask & FONT_VARIANT_TABULAR) !== 0) {
    checkInvalidValue(mask, 'textExtras.fontVariantNumericMask');
  }
  if ((mask & FONT_VARIANT_DIAGONAL_FRACTIONS) !== 0 && (mask & FONT_VARIANT_STACKED_FRACTIONS) !== 0) {
    checkInvalidValue(mask, 'textExtras.fontVariantNumericMask');
  }
  checkStringRef(row.fontFamilyId, ctx, 'textExtras.fontFamilyId');
  checkEnumValue(row.fontStyle, isFontStyle, 'textExtras.fontStyle');
  checkEnumValue(row.whiteSpace, isWhiteSpace, 'textExtras.whiteSpace');
  checkEnumValue(row.wordBreak, isWordBreak, 'textExtras.wordBreak');
  checkEnumValue(row.overflowWrap, isOverflowWrap, 'textExtras.overflowWrap');
  checkEnumValue(row.flexBasisKind, isFlexBasisKind, 'textExtras.flexBasisKind');
  checkFinite(row.flexBasisValue, 'textExtras.flexBasisValue');
  checkFinite(row.flexBasisPxTerm, 'textExtras.flexBasisPxTerm');
  if (row.flexBasisKind !== 0 && row.flexBasisKind !== 3 && row.flexBasisPxTerm !== 0) {
    checkInvalidValue(row.flexBasisPxTerm, 'textExtras.flexBasisPxTerm');
  }
}

function validateTableStylesRow(row) {
  checkEnumValue(row.tableLayout, isTableLayout, 'tableStyles.tableLayout');
  checkEnumValue(row.borderCollapse, isBorderCollapse, 'tableStyles.borderCollapse');
  checkLength(row.borderSpacingX, false, 'tableStyles.borderSpacingX');
  checkLength(row.borderSpacingY, false, 'tableStyles.borderSpacingY');
  if (row.borderSpacingCount > 2) checkInvalidValue(row.borderSpacingCount, 'tableStyles.borderSpacingCount');
  checkEnumValue(row.captionSide, isCaptionSide, 'tableStyles.captionSide');
  checkEnumValue(row.emptyCells, isEmptyCells, 'tableStyles.emptyCells');
  for (const spacing of [row.borderSpacingX, row.borderSpacingY]) {
    if (spacing.unit === 2 || spacing.unit === 8) {
      throw new RangeError(`invalid enum code ${spacing.unit} at tableStyles.borderSpacing`);
    }
  }
  if (row.borderSpacingCount === 0) {
    for (const spacing of [row.borderSpacingX, row.borderSpacingY]) {
      if (spacing.unit !== 0 || spacing.value !== 0) checkInvalidValue(spacing.unit, 'tableStyles.borderSpacing');
    }
  } else {
    for (const spacing of [row.borderSpacingX, row.borderSpacingY]) {
      if (spacing.value < 0) checkInvalidValue(spacing.value, 'tableStyles.borderSpacing');
    }
    if (row.borderSpacingCount === 1 && (row.borderSpacingY.unit !== 0 || row.borderSpacingY.value !== 0)) {
      checkInvalidValue(row.borderSpacingY.unit, 'tableStyles.borderSpacingY');
    }
  }
}

function validateImagesRow(row, ctx) {
  checkStringRef(row.resourceId, ctx, 'images.resourceId');
  checkFinite(row.intrinsicWidth, 'images.intrinsicWidth');
  checkFinite(row.intrinsicHeight, 'images.intrinsicHeight');
  if (row.intrinsicWidth < 0 || row.intrinsicHeight < 0) {
    checkInvalidValue(row.intrinsicWidth, 'images.intrinsic');
  }
  checkEnumValue(row.objectFit, isObjectFit, 'images.objectFit');
  checkAxis(row.objectPositionX, 5, false, 'images.objectPositionX');
  checkAxis(row.objectPositionY, 5, false, 'images.objectPositionY');
}

const ROW_VALIDATORS = Object.freeze({
  gradients: validateGradientsRow,
  shadows: validateShadowsRow,
  transforms: validateTransformsRow,
  clipShapes: validateClipShapesRow,
  filters: (row, ctx) => validateFiltersRow(row, ctx),
  backdropFilters: (row, ctx) => validateFiltersRow(row, ctx),
  backgroundLayers: (row, ctx) => validateBackgroundLayersRow(row, ctx),
  gridTracks: (row, ctx) => validateGridTracksRow(row, ctx),
  animations: (row, ctx) => validateAnimationsRow(row, ctx),
  textExtras: (row, ctx) => validateTextExtrasRow(row, ctx),
  tableStyles: validateTableStylesRow,
  images: (row, ctx) => validateImagesRow(row, ctx),
});

function validateRow(kind, row, ctx) {
  ROW_VALIDATORS[kind](row, ctx);
}

// ---------------------------------------------------------------------------
// Row word encoding (canonical field order, mask-aware)
// ---------------------------------------------------------------------------

function pushSinkWord(out, word) {
  const len = out.len;
  let words = out.words;
  if (len === words.length) {
    words = new Uint32Array(len * 2);
    words.set(out.words);
    out.words = words;
  }
  words[len] = word >>> 0;
  out.len = len + 1;
}

function pushF32Word(out, value, context) {
  pushSinkWord(out, f32Bits(value, context));
}

function pushLengthWords(out, len, context) {
  pushSinkWord(out, len.unit);
  pushSinkWord(out, f32Bits(len.value, context));
  pushSinkWord(out, f32Bits(len.pxTerm, context));
}

function pushColorWords(out, color, context) {
  pushF32Word(out, color[0], context);
  pushF32Word(out, color[1], context);
  pushF32Word(out, color[2], context);
  pushF32Word(out, color[3], context);
}

function pushAxisWords(out, axis, context) {
  pushSinkWord(out, axis.kind);
  pushSinkWord(out, axis.keyword);
  pushSinkWord(out, axis.unit);
  pushSinkWord(out, f32Bits(axis.value, context));
  pushSinkWord(out, f32Bits(axis.pxTerm, context));
}

function pushLineWords(out, line) {
  pushSinkWord(out, line.kind);
  pushSinkWord(out, line.value);
  pushSinkWord(out, line.name);
}

function pushTrackWords(out, node, depth, context) {
  if (depth > UST1_MAX_TRACK_DEPTH) {
    throw new RangeError(`value ${depth} exceeds limit ${UST1_MAX_TRACK_DEPTH} at ${context}`);
  }
  pushSinkWord(out, node.kind);
  pushSinkWord(out, node.unit);
  pushF32Word(out, node.value, context);
  pushF32Word(out, node.pxTerm, context);
  pushSinkWord(out, node.countKind);
  pushSinkWord(out, node.count);
  const min = node.min;
  if (min === null) pushSinkWord(out, 0);
  else {
    pushSinkWord(out, 1);
    pushTrackWords(out, min, depth + 1, context);
  }
  const max = node.max;
  if (max === null) pushSinkWord(out, 0);
  else {
    pushSinkWord(out, 1);
    pushTrackWords(out, max, depth + 1, context);
  }
  const fitValue = node.fitValue;
  if (fitValue === null) pushSinkWord(out, 0);
  else {
    pushSinkWord(out, 1);
    pushTrackWords(out, fitValue, depth + 1, context);
  }
  pushSinkWord(out, node.tracks.length);
  const children = node.tracks;
  for (let i = 0; i < children.length; i += 1) pushTrackWords(out, children[i], depth + 1, context);
  const nameIds = node.nameIds;
  pushSinkWord(out, nameIds.length);
  for (let i = 0; i < nameIds.length; i += 1) pushSinkWord(out, nameIds[i]);
}

function pushTrackListWords(out, tracks, context) {
  pushSinkWord(out, tracks.length);
  for (let i = 0; i < tracks.length; i += 1) pushTrackWords(out, tracks[i], 1, context);
}

function createRowSink() {
  return {
    words: new Uint32Array(256),
    len: 0,
    push(word) {
      pushSinkWord(this, word);
    },
  };
}

function encodeRowWordsInto(out, kind, row, fieldMaskLo) {
  switch (kind) {
    case 'gradients': {
      pushSinkWord(out, row.kind >>> 0);
      pushLengthWords(out, row.angle, 'gradients.angle');
      pushLengthWords(out, row.center.x, 'gradients.centerX');
      pushLengthWords(out, row.center.y, 'gradients.centerY');
      pushLengthWords(out, row.end.x, 'gradients.endX');
      pushLengthWords(out, row.end.y, 'gradients.endY');
      pushSinkWord(out, row.shape >>> 0);
      pushSinkWord(out, row.sizeKind >>> 0);
      pushLengthWords(out, row.sizeX, 'gradients.sizeX');
      pushLengthWords(out, row.sizeY, 'gradients.sizeY');
      pushSinkWord(out, row.stops.length >>> 0);
      for (const stop of row.stops) {
        pushLengthWords(out, stop.offset, 'gradients.stop.offset');
        pushColorWords(out, stop.color, 'gradients.stop.color');
      }
      break;
    }
    case 'shadows': {
      pushSinkWord(out, row.target >>> 0);
      pushSinkWord(out, row.boxLayers >>> 0);
      pushSinkWord(out, row.textLayers >>> 0);
      pushSinkWord(out, row.layers.length >>> 0);
      for (const layer of row.layers) {
        pushF32Word(out, layer.offsetX, 'shadows.offsetX');
        pushF32Word(out, layer.offsetY, 'shadows.offsetY');
        pushF32Word(out, layer.blur, 'shadows.blur');
        pushF32Word(out, layer.spread, 'shadows.spread');
        pushColorWords(out, layer.color, 'shadows.color');
        pushSinkWord(out, layer.inset ? 1 : 0);
      }
      break;
    }
    case 'transforms': {
      for (const value of row.matrix) pushF32Word(out, value, 'transforms.matrix');
      pushLengthWords(out, row.originX, 'transforms.originX');
      pushLengthWords(out, row.originY, 'transforms.originY');
      pushLengthWords(out, row.originZ, 'transforms.originZ');
      pushF32Word(out, row.translatePercentX, 'transforms.translatePercentX');
      pushF32Word(out, row.translatePercentY, 'transforms.translatePercentY');
      pushF32Word(out, row.translatePercentCrossX, 'transforms.translatePercentCrossX');
      pushF32Word(out, row.translatePercentCrossY, 'transforms.translatePercentCrossY');
      pushLengthWords(out, row.perspective, 'transforms.perspective');
      break;
    }
    case 'clipShapes': {
      pushSinkWord(out, row.kind >>> 0);
      pushSinkWord(out, row.fillRule >>> 0);
      pushSinkWord(out, row.points.length >>> 0);
      for (const point of row.points) {
        pushLengthWords(out, point.x, 'clipShapes.point.x');
        pushLengthWords(out, point.y, 'clipShapes.point.y');
      }
      pushLengthWords(out, row.insetTop, 'clipShapes.insetTop');
      pushLengthWords(out, row.insetRight, 'clipShapes.insetRight');
      pushLengthWords(out, row.insetBottom, 'clipShapes.insetBottom');
      pushLengthWords(out, row.insetLeft, 'clipShapes.insetLeft');
      pushSinkWord(out, row.roundHorizontal.length >>> 0);
      for (const len of row.roundHorizontal) pushLengthWords(out, len, 'clipShapes.roundHorizontal');
      pushSinkWord(out, row.roundVertical.length >>> 0);
      for (const len of row.roundVertical) pushLengthWords(out, len, 'clipShapes.roundVertical');
      pushAxisWords(out, row.radius, 'clipShapes.radius');
      pushAxisWords(out, row.radiusX, 'clipShapes.radiusX');
      pushAxisWords(out, row.radiusY, 'clipShapes.radiusY');
      pushAxisWords(out, row.positionX, 'clipShapes.positionX');
      pushAxisWords(out, row.positionY, 'clipShapes.positionY');
      pushF32Word(out, row.refBoxX, 'clipShapes.refBoxX');
      pushF32Word(out, row.refBoxY, 'clipShapes.refBoxY');
      pushF32Word(out, row.refBoxW, 'clipShapes.refBoxW');
      pushF32Word(out, row.refBoxH, 'clipShapes.refBoxH');
      break;
    }
    case 'filters':
    case 'backdropFilters': {
      pushSinkWord(out, row.steps.length >>> 0);
      for (const step of row.steps) {
        pushSinkWord(out, step.kind >>> 0);
        pushF32Word(out, step.value, 'filters.value');
        pushSinkWord(out, step.resourceId >>> 0);
        pushSinkWord(out, step.shadowRef >>> 0);
        pushF32Word(out, step.offsetX, 'filters.offsetX');
        pushF32Word(out, step.offsetY, 'filters.offsetY');
        pushF32Word(out, step.blur, 'filters.blur');
        pushColorWords(out, step.color, 'filters.color');
      }
      break;
    }
    case 'backgroundLayers': {
      pushSinkWord(out, row.layers.length >>> 0);
      for (const layer of row.layers) {
        pushSinkWord(out, layer.kind >>> 0);
        pushColorWords(out, layer.color, 'backgroundLayers.color');
        pushSinkWord(out, layer.gradientRef >>> 0);
        pushSinkWord(out, layer.imageRef >>> 0);
        pushSinkWord(out, layer.sizeKind >>> 0);
        pushLengthWords(out, layer.sizeX, 'backgroundLayers.sizeX');
        pushLengthWords(out, layer.sizeY, 'backgroundLayers.sizeY');
        pushAxisWords(out, layer.positionX, 'backgroundLayers.positionX');
        pushAxisWords(out, layer.positionY, 'backgroundLayers.positionY');
        pushSinkWord(out, layer.repeatX >>> 0);
        pushSinkWord(out, layer.repeatY >>> 0);
        pushSinkWord(out, layer.clip >>> 0);
        pushSinkWord(out, layer.origin >>> 0);
        pushSinkWord(out, layer.attachment >>> 0);
      }
      break;
    }
    case 'gridTracks': {
      pushSinkWord(out, row.axis >>> 0);
      pushTrackListWords(out, row.tracks, 'gridTracks.tracks');
      pushTrackListWords(out, row.columnTracks, 'gridTracks.columnTracks');
      pushTrackListWords(out, row.rowTracks, 'gridTracks.rowTracks');
      if (fieldMaskLo & UST1_GRID_EXT_AUTO_FLOW) pushSinkWord(out, row.autoFlow >>> 0);
      if (fieldMaskLo & UST1_GRID_EXT_PLACEMENT) {
        pushLineWords(out, row.columnStart);
        pushLineWords(out, row.columnEnd);
        pushLineWords(out, row.rowStart);
        pushLineWords(out, row.rowEnd);
      }
      if (fieldMaskLo & UST1_GRID_EXT_FLAGS) pushSinkWord(out, row.flags >>> 0);
      if (fieldMaskLo & UST1_GRID_EXT_AUTO_COLUMNS) pushTrackListWords(out, row.autoColumns, 'gridTracks.autoColumns');
      if (fieldMaskLo & UST1_GRID_EXT_AUTO_ROWS) pushTrackListWords(out, row.autoRows, 'gridTracks.autoRows');
      break;
    }
    case 'animations': {
      pushSinkWord(out, row.entries.length >>> 0);
      for (const entry of row.entries) {
        pushSinkWord(out, entry.entryKind >>> 0);
        pushSinkWord(out, entry.keyframesRef >>> 0);
        pushSinkWord(out, entry.propertyId >>> 0);
        pushF32Word(out, entry.duration, 'animations.duration');
        pushF32Word(out, entry.delay, 'animations.delay');
        pushSinkWord(out, entry.easingKind >>> 0);
        pushSinkWord(out, entry.easingKeyword >>> 0);
        pushF32Word(out, entry.bezierX1, 'animations.bezierX1');
        pushF32Word(out, entry.bezierY1, 'animations.bezierY1');
        pushF32Word(out, entry.bezierX2, 'animations.bezierX2');
        pushF32Word(out, entry.bezierY2, 'animations.bezierY2');
        pushSinkWord(out, entry.stepsCount >>> 0);
        pushSinkWord(out, entry.stepsPosition >>> 0);
        pushSinkWord(out, entry.iterationKind >>> 0);
        pushF32Word(out, entry.iterationCount, 'animations.iterationCount');
        pushSinkWord(out, entry.direction >>> 0);
        pushSinkWord(out, entry.fillMode >>> 0);
        pushSinkWord(out, entry.playState >>> 0);
        pushSinkWord(out, entry.easingStops.length >>> 0);
        for (const stop of entry.easingStops) pushF32Word(out, stop, 'animations.easingStops');
      }
      break;
    }
    case 'textExtras': {
      pushSinkWord(out, row.hasTextStroke ? 1 : 0);
      pushF32Word(out, row.textStrokeWidth, 'textExtras.textStrokeWidth');
      pushColorWords(out, row.textStrokeColor, 'textExtras.textStrokeColor');
      pushSinkWord(out, row.hasTextFillColor ? 1 : 0);
      pushColorWords(out, row.textFillColor, 'textExtras.textFillColor');
      pushSinkWord(out, row.fontVariantNumericMask >>> 0);
      pushSinkWord(out, row.fontFamilyId >>> 0);
      pushSinkWord(out, row.fontStyle >>> 0);
      pushSinkWord(out, row.whiteSpace >>> 0);
      pushSinkWord(out, row.wordBreak >>> 0);
      pushSinkWord(out, row.overflowWrap >>> 0);
      pushSinkWord(out, row.flexBasisKind >>> 0);
      pushF32Word(out, row.flexBasisValue, 'textExtras.flexBasisValue');
      pushF32Word(out, row.flexBasisPxTerm, 'textExtras.flexBasisPxTerm');
      if (fieldMaskLo & TEXT_EXTRAS_FONT_CHAIN_BIT) pushSinkWord(out, row.fontChainId >>> 0);
      if (fieldMaskLo & TEXT_EXTRAS_BORDER_COLORS_BIT) {
        const sides = Array.isArray(row.borderColors) ? row.borderColors : null;
        for (let side = 0; side < 4; side += 1) {
          pushColorWords(out, sides !== null && sides[side] !== undefined ? sides[side] : [0, 0, 0, 0], 'textExtras.borderColors');
        }
      }
      break;
    }
    case 'tableStyles': {
      pushSinkWord(out, row.tableLayout >>> 0);
      pushSinkWord(out, row.borderCollapse >>> 0);
      pushLengthWords(out, row.borderSpacingX, 'tableStyles.borderSpacingX');
      pushLengthWords(out, row.borderSpacingY, 'tableStyles.borderSpacingY');
      pushSinkWord(out, row.borderSpacingCount >>> 0);
      pushSinkWord(out, row.captionSide >>> 0);
      pushSinkWord(out, row.emptyCells >>> 0);
      break;
    }
    case 'images': {
      pushSinkWord(out, row.resourceId >>> 0);
      pushF32Word(out, row.intrinsicWidth, 'images.intrinsicWidth');
      pushF32Word(out, row.intrinsicHeight, 'images.intrinsicHeight');
      pushSinkWord(out, row.objectFit >>> 0);
      pushAxisWords(out, row.objectPositionX, 'images.objectPositionX');
      pushAxisWords(out, row.objectPositionY, 'images.objectPositionY');
      break;
    }
    default:
      throw new TypeError(`unknown side table kind ${describeValue(kind)}`);
  }
}

// ---------------------------------------------------------------------------
// Row word decoding (strict, bounds-checked, canonical-aware)
// ---------------------------------------------------------------------------

class Ust1WordReader {
  constructor(words, start, end, canonical) {
    this.words = words;
    this.cursor = start;
    this.end = end;
    this.canonical = canonical;
  }

  remaining() {
    return this.end - this.cursor;
  }

  u32(context) {
    const cursor = this.cursor;
    if (cursor >= this.end) {
      throw new RangeError(`truncated UST1 stream at ${context}`);
    }
    this.cursor = cursor + 1;
    return this.words[cursor] >>> 0;
  }

  f32(context) {
    const bits = this.u32(context);
    u32Scratch[0] = bits;
    const value = f32Scratch[0];
    if (!Number.isFinite(value)) {
      throw new RangeError(`non-finite f32 at ${context}`);
    }
    if (this.canonical && bits === 0x80000000) {
      throw new RangeError(`negative zero f32 in canonical stream at ${context}`);
    }
    return value === 0 ? 0 : value;
  }

  bool(context) {
    const word = this.u32(context);
    if (word === 0) return false;
    if (word === 1) return true;
    throw new RangeError(`invalid bool word ${word} at ${context}`);
  }

  count(max, context) {
    const value = this.u32(context);
    if (value > max) {
      throw new RangeError(`value ${value} exceeds limit ${max} at ${context}`);
    }
    if (value > this.end - this.cursor) {
      throw new RangeError(`truncated UST1 stream at ${context}`);
    }
    return value;
  }

  length(context) {
    const unit = this.u32(context);
    const value = this.f32(context);
    const pxTerm = this.f32(context);
    return { unit, value, pxTerm };
  }

  color(context) {
    return [this.f32(context), this.f32(context), this.f32(context), this.f32(context)];
  }

  axis(context) {
    const kind = this.u32(context);
    const keyword = this.u32(context);
    const unit = this.u32(context);
    const value = this.f32(context);
    const pxTerm = this.f32(context);
    return { kind, keyword, unit, value, pxTerm };
  }

  line(context) {
    const kind = this.u32(context);
    const value = this.u32(context);
    const name = this.u32(context);
    return { kind, value, name };
  }

  optionalTrack(depth, context) {
    const word = this.u32(context);
    if (word === 0) return null;
    if (word === 1) return this.track(depth, context);
    throw new RangeError(`invalid bool word ${word} at ${context}`);
  }

  track(depth, context) {
    if (depth > UST1_MAX_TRACK_DEPTH) {
      throw new RangeError(`value ${depth} exceeds limit ${UST1_MAX_TRACK_DEPTH} at ${context}`);
    }
    const kind = this.u32(context);
    const unit = this.u32(context);
    const value = this.f32(context);
    const pxTerm = this.f32(context);
    const countKind = this.u32(context);
    const count = this.u32(context);
    const min = this.optionalTrack(depth + 1, context);
    const max = this.optionalTrack(depth + 1, context);
    const fitValue = this.optionalTrack(depth + 1, context);
    const trackCount = this.count(UST1_MAX_CHILDREN, context);
    const tracks = new Array(trackCount);
    for (let i = 0; i < trackCount; i += 1) tracks[i] = this.track(depth + 1, context);
    const nameCount = this.count(UST1_MAX_CHILDREN, context);
    const nameIds = new Array(nameCount);
    for (let i = 0; i < nameCount; i += 1) nameIds[i] = this.u32(context);
    return { kind, unit, value, pxTerm, countKind, count, min, max, fitValue, tracks, nameIds };
  }

  trackList(context) {
    const count = this.count(UST1_MAX_CHILDREN, context);
    const tracks = new Array(count);
    for (let i = 0; i < count; i += 1) tracks[i] = this.track(1, context);
    return tracks;
  }
}

function makeWordReader(words, start, end, canonical) {
  return new Ust1WordReader(words, start, end, canonical);
}

function decodeGradientsRow(r) {
  const kind = r.u32('gradients.kind');
  const angle = r.length('gradients.angle');
  const centerX = r.length('gradients.centerX');
  const centerY = r.length('gradients.centerY');
  const endX = r.length('gradients.endX');
  const endY = r.length('gradients.endY');
  const shape = r.u32('gradients.shape');
  const sizeKind = r.u32('gradients.sizeKind');
  const sizeX = r.length('gradients.sizeX');
  const sizeY = r.length('gradients.sizeY');
  const stopCount = r.count(UST1_MAX_CHILDREN, 'gradients.stops');
  const stops = new Array(stopCount);
  for (let i = 0; i < stopCount; i += 1) {
    stops[i] = {
      offset: r.length('gradients.stop.offset'),
      color: r.color('gradients.stop.color'),
    };
  }
  return {
    kind,
    angle,
    center: { x: centerX, y: centerY },
    end: { x: endX, y: endY },
    shape,
    sizeKind,
    sizeX,
    sizeY,
    stops,
  };
}

function decodeShadowsRow(r) {
  const target = r.u32('shadows.target');
  const boxLayers = r.u32('shadows.boxLayers');
  const textLayers = r.u32('shadows.textLayers');
  const layerCount = r.count(UST1_MAX_CHILDREN, 'shadows.layers');
  const layers = new Array(layerCount);
  for (let i = 0; i < layerCount; i += 1) {
    layers[i] = {
      offsetX: r.f32('shadows.offsetX'),
      offsetY: r.f32('shadows.offsetY'),
      blur: r.f32('shadows.blur'),
      spread: r.f32('shadows.spread'),
      color: r.color('shadows.color'),
      inset: r.bool('shadows.inset'),
    };
  }
  return { target, boxLayers, textLayers, layers };
}

function decodeTransformsRow(r) {
  const matrix = new Array(6);
  for (let i = 0; i < 6; i += 1) matrix[i] = r.f32('transforms.matrix');
  const originX = r.length('transforms.originX');
  const originY = r.length('transforms.originY');
  const originZ = r.length('transforms.originZ');
  const translatePercentX = r.f32('transforms.translatePercentX');
  const translatePercentY = r.f32('transforms.translatePercentY');
  const translatePercentCrossX = r.f32('transforms.translatePercentCrossX');
  const translatePercentCrossY = r.f32('transforms.translatePercentCrossY');
  const perspective = r.length('transforms.perspective');
  return {
    matrix,
    originX,
    originY,
    originZ,
    translatePercentX,
    translatePercentY,
    translatePercentCrossX,
    translatePercentCrossY,
    perspective,
  };
}

function decodeClipShapesRow(r) {
  const kind = r.u32('clipShapes.kind');
  const fillRule = r.u32('clipShapes.fillRule');
  const pointCount = r.count(UST1_MAX_CHILDREN, 'clipShapes.points');
  const points = new Array(pointCount);
  for (let i = 0; i < pointCount; i += 1) {
    points[i] = {
      x: r.length('clipShapes.point.x'),
      y: r.length('clipShapes.point.y'),
    };
  }
  const insetTop = r.length('clipShapes.insetTop');
  const insetRight = r.length('clipShapes.insetRight');
  const insetBottom = r.length('clipShapes.insetBottom');
  const insetLeft = r.length('clipShapes.insetLeft');
  const roundHCount = r.count(4, 'clipShapes.roundHorizontal');
  const roundHorizontal = new Array(roundHCount);
  for (let i = 0; i < roundHCount; i += 1) roundHorizontal[i] = r.length('clipShapes.roundHorizontal');
  const roundVCount = r.count(4, 'clipShapes.roundVertical');
  const roundVertical = new Array(roundVCount);
  for (let i = 0; i < roundVCount; i += 1) roundVertical[i] = r.length('clipShapes.roundVertical');
  const radius = r.axis('clipShapes.radius');
  const radiusX = r.axis('clipShapes.radiusX');
  const radiusY = r.axis('clipShapes.radiusY');
  const positionX = r.axis('clipShapes.positionX');
  const positionY = r.axis('clipShapes.positionY');
  const refBoxX = r.f32('clipShapes.refBoxX');
  const refBoxY = r.f32('clipShapes.refBoxY');
  const refBoxW = r.f32('clipShapes.refBoxW');
  const refBoxH = r.f32('clipShapes.refBoxH');
  return {
    kind,
    fillRule,
    points,
    insetTop,
    insetRight,
    insetBottom,
    insetLeft,
    roundHorizontal,
    roundVertical,
    radius,
    radiusX,
    radiusY,
    positionX,
    positionY,
    refBoxX,
    refBoxY,
    refBoxW,
    refBoxH,
  };
}

function decodeFilterRow(r) {
  const stepCount = r.count(UST1_MAX_CHILDREN, 'filters.steps');
  const steps = new Array(stepCount);
  for (let i = 0; i < stepCount; i += 1) {
    steps[i] = {
      kind: r.u32('filters.kind'),
      value: r.f32('filters.value'),
      resourceId: r.u32('filters.resourceId'),
      shadowRef: r.u32('filters.shadowRef'),
      offsetX: r.f32('filters.offsetX'),
      offsetY: r.f32('filters.offsetY'),
      blur: r.f32('filters.blur'),
      color: r.color('filters.color'),
    };
  }
  return { steps };
}

function decodeBackgroundLayersRow(r) {
  const layerCount = r.count(UST1_MAX_CHILDREN, 'backgroundLayers.layers');
  const layers = new Array(layerCount);
  for (let i = 0; i < layerCount; i += 1) {
    layers[i] = {
      kind: r.u32('backgroundLayers.kind'),
      color: r.color('backgroundLayers.color'),
      gradientRef: r.u32('backgroundLayers.gradientRef'),
      imageRef: r.u32('backgroundLayers.imageRef'),
      sizeKind: r.u32('backgroundLayers.sizeKind'),
      sizeX: r.length('backgroundLayers.sizeX'),
      sizeY: r.length('backgroundLayers.sizeY'),
      positionX: r.axis('backgroundLayers.positionX'),
      positionY: r.axis('backgroundLayers.positionY'),
      repeatX: r.u32('backgroundLayers.repeatX'),
      repeatY: r.u32('backgroundLayers.repeatY'),
      clip: r.u32('backgroundLayers.clip'),
      origin: r.u32('backgroundLayers.origin'),
      attachment: r.u32('backgroundLayers.attachment'),
    };
  }
  return { layers };
}

function decodeGridTracksRow(r, fieldMaskLo) {
  const axis = r.u32('gridTracks.axis');
  const tracks = r.trackList('gridTracks.tracks');
  const columnTracks = r.trackList('gridTracks.columnTracks');
  const rowTracks = r.trackList('gridTracks.rowTracks');
  const row = {
    axis,
    tracks,
    columnTracks,
    rowTracks,
    autoFlow: 0,
    columnStart: { kind: 0, value: 0, name: 0 },
    columnEnd: { kind: 0, value: 0, name: 0 },
    rowStart: { kind: 0, value: 0, name: 0 },
    rowEnd: { kind: 0, value: 0, name: 0 },
    flags: 0,
    autoColumns: [],
    autoRows: [],
  };
  if (fieldMaskLo & UST1_GRID_EXT_AUTO_FLOW) row.autoFlow = r.u32('gridTracks.autoFlow');
  if (fieldMaskLo & UST1_GRID_EXT_PLACEMENT) {
    row.columnStart = r.line('gridTracks.columnStart');
    row.columnEnd = r.line('gridTracks.columnEnd');
    row.rowStart = r.line('gridTracks.rowStart');
    row.rowEnd = r.line('gridTracks.rowEnd');
  }
  if (fieldMaskLo & UST1_GRID_EXT_FLAGS) row.flags = r.u32('gridTracks.flags');
  if (fieldMaskLo & UST1_GRID_EXT_AUTO_COLUMNS) row.autoColumns = r.trackList('gridTracks.autoColumns');
  if (fieldMaskLo & UST1_GRID_EXT_AUTO_ROWS) row.autoRows = r.trackList('gridTracks.autoRows');
  return row;
}

function decodeAnimationsRow(r) {
  const entryCount = r.count(UST1_MAX_CHILDREN, 'animations.entries');
  const entries = new Array(entryCount);
  for (let i = 0; i < entryCount; i += 1) {
    const entryKind = r.u32('animations.entryKind');
    const keyframesRef = r.u32('animations.keyframesRef');
    const propertyId = r.u32('animations.propertyId');
    const duration = r.f32('animations.duration');
    const delay = r.f32('animations.delay');
    const easingKind = r.u32('animations.easingKind');
    const easingKeyword = r.u32('animations.easingKeyword');
    const bezierX1 = r.f32('animations.bezierX1');
    const bezierY1 = r.f32('animations.bezierY1');
    const bezierX2 = r.f32('animations.bezierX2');
    const bezierY2 = r.f32('animations.bezierY2');
    const stepsCount = r.u32('animations.stepsCount');
    const stepsPosition = r.u32('animations.stepsPosition');
    const iterationKind = r.u32('animations.iterationKind');
    const iterationCount = r.f32('animations.iterationCount');
    const direction = r.u32('animations.direction');
    const fillMode = r.u32('animations.fillMode');
    const playState = r.u32('animations.playState');
    const stopCount = r.count(UST1_MAX_CHILDREN, 'animations.easingStops');
    const easingStops = new Array(stopCount);
    for (let k = 0; k < stopCount; k += 1) easingStops[k] = r.f32('animations.easingStops');
    entries[i] = {
      entryKind,
      keyframesRef,
      propertyId,
      duration,
      delay,
      easingKind,
      easingKeyword,
      bezierX1,
      bezierY1,
      bezierX2,
      bezierY2,
      stepsCount,
      stepsPosition,
      iterationKind,
      iterationCount,
      direction,
      fillMode,
      playState,
      easingStops,
    };
  }
  return { entries };
}

function decodeTextExtrasRow(r, fieldMaskLo) {
  const hasTextStroke = r.bool('textExtras.hasTextStroke');
  const textStrokeWidth = r.f32('textExtras.textStrokeWidth');
  const textStrokeColor = r.color('textExtras.textStrokeColor');
  const hasTextFillColor = r.bool('textExtras.hasTextFillColor');
  const textFillColor = r.color('textExtras.textFillColor');
  const fontVariantNumericMask = r.u32('textExtras.fontVariantNumericMask');
  const fontFamilyId = r.u32('textExtras.fontFamilyId');
  const fontStyle = r.u32('textExtras.fontStyle');
  const whiteSpace = r.u32('textExtras.whiteSpace');
  const wordBreak = r.u32('textExtras.wordBreak');
  const overflowWrap = r.u32('textExtras.overflowWrap');
  const flexBasisKind = r.u32('textExtras.flexBasisKind');
  const flexBasisValue = r.f32('textExtras.flexBasisValue');
  const flexBasisPxTerm = r.f32('textExtras.flexBasisPxTerm');
  const fontChainId = (fieldMaskLo & TEXT_EXTRAS_FONT_CHAIN_BIT)
    ? r.u32('textExtras.fontChainId')
    : 0;
  let borderColors = null;
  if (fieldMaskLo & TEXT_EXTRAS_BORDER_COLORS_BIT) {
    borderColors = new Array(4);
    for (let side = 0; side < 4; side += 1) borderColors[side] = r.color('textExtras.borderColors');
  }
  return {
    hasTextStroke,
    textStrokeWidth,
    textStrokeColor,
    hasTextFillColor,
    textFillColor,
    fontVariantNumericMask,
    fontFamilyId,
    fontStyle,
    whiteSpace,
    wordBreak,
    overflowWrap,
    flexBasisKind,
    flexBasisValue,
    flexBasisPxTerm,
    fontChainId,
    ...(borderColors !== null ? { borderColors } : {}),
  };
}

function decodeTableStylesRow(r) {
  return {
    tableLayout: r.u32('tableStyles.tableLayout'),
    borderCollapse: r.u32('tableStyles.borderCollapse'),
    borderSpacingX: r.length('tableStyles.borderSpacingX'),
    borderSpacingY: r.length('tableStyles.borderSpacingY'),
    borderSpacingCount: r.u32('tableStyles.borderSpacingCount'),
    captionSide: r.u32('tableStyles.captionSide'),
    emptyCells: r.u32('tableStyles.emptyCells'),
  };
}

function decodeImagesRow(r) {
  return {
    resourceId: r.u32('images.resourceId'),
    intrinsicWidth: r.f32('images.intrinsicWidth'),
    intrinsicHeight: r.f32('images.intrinsicHeight'),
    objectFit: r.u32('images.objectFit'),
    objectPositionX: r.axis('images.objectPositionX'),
    objectPositionY: r.axis('images.objectPositionY'),
  };
}

function decodeRowWords(kind, r, fieldMaskLo) {
  switch (kind) {
    case 'gradients': return decodeGradientsRow(r);
    case 'shadows': return decodeShadowsRow(r);
    case 'transforms': return decodeTransformsRow(r);
    case 'clipShapes': return decodeClipShapesRow(r);
    case 'filters':
    case 'backdropFilters': return decodeFilterRow(r);
    case 'backgroundLayers': return decodeBackgroundLayersRow(r);
    case 'gridTracks': return decodeGridTracksRow(r, fieldMaskLo);
    case 'animations': return decodeAnimationsRow(r);
    case 'textExtras': return decodeTextExtrasRow(r, fieldMaskLo);
    case 'tableStyles': return decodeTableStylesRow(r);
    case 'images': return decodeImagesRow(r);
    default: throw new TypeError(`unknown side table kind ${describeValue(kind)}`);
  }
}

// ---------------------------------------------------------------------------
// Document validation and canonicalization
// ---------------------------------------------------------------------------

function tableCounts(tables) {
  const counts = new Array(UST1_TABLE_COUNT);
  for (let i = 0; i < UST1_TABLE_COUNT; i += 1) {
    counts[i] = tables[SIDE_TABLE_KIND[i]].length;
  }
  return counts;
}

function validateTablesRows(tables, strings, rejectDuplicates) {
  const counts = tableCounts(tables);
  for (let i = 0; i < UST1_TABLE_COUNT; i += 1) {
    if (counts[i] > UST1_MAX_ROWS_PER_TABLE) {
      throw new RangeError(`table ${SIDE_TABLE_KIND[i]} row count ${counts[i]} exceeds limit ${UST1_MAX_ROWS_PER_TABLE}`);
    }
  }
  const ctx = { strings: strings.length, counts };
  const curSink = rejectDuplicates ? createRowSink() : null;
  const probeSink = rejectDuplicates ? createRowSink() : null;
  for (let kindIndex = 0; kindIndex < UST1_TABLE_COUNT; kindIndex += 1) {
    const kind = SIDE_TABLE_KIND[kindIndex];
    const rows = tables[kind];
    const seen = rejectDuplicates ? new Map() : null;
    const mask = kindIndex === KIND_GRID_TRACKS
      ? ust1GridTracksFieldMask(rows)
      : (kindIndex === KIND_TEXT_EXTRAS ? ust1TextExtrasFieldMask(rows) : canonicalFieldMask(kindIndex));
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      validateRow(kind, row, ctx);
      if (rejectDuplicates) {
        curSink.len = 0;
        encodeRowWordsInto(curSink, kind, row, mask);
        const len = curSink.len;
        const hash = hashWordRange(curSink.words, 0, len);
        const bucket = seen.get(hash);
        if (bucket === undefined) {
          seen.set(hash, i);
        } else if (typeof bucket === 'number') {
          probeSink.len = 0;
          encodeRowWordsInto(probeSink, kind, rows[bucket], mask);
          if (wordRangesEqual(probeSink.words, 0, probeSink.len, curSink.words, 0, len)) {
            throw new RangeError(`table ${kind} row ${i} duplicates an earlier row`);
          }
          seen.set(hash, [bucket, i]);
        } else {
          for (let k = 0; k < bucket.length; k += 1) {
            probeSink.len = 0;
            encodeRowWordsInto(probeSink, kind, rows[bucket[k]], mask);
            if (wordRangesEqual(probeSink.words, 0, probeSink.len, curSink.words, 0, len)) {
              throw new RangeError(`table ${kind} row ${i} duplicates an earlier row`);
            }
          }
          bucket.push(i);
        }
      }
    }
  }
}

function validateDocument(doc, rejectDuplicates) {
  if (rejectDuplicates) {
    const seen = new Set();
    for (let i = 0; i < doc.strings.length; i += 1) {
      if (seen.has(doc.strings[i])) {
        throw new RangeError(`string ${i} is a duplicate`);
      }
      seen.add(doc.strings[i]);
    }
  }
  validateTablesRows(doc.tables, doc.strings, rejectDuplicates);
}

function mapStringId(value, map) {
  if (value === 0) return 0;
  const mapped = map[value - 1];
  if (mapped === undefined) {
    throw new RangeError(`reference ${value} out of range (limit ${map.length}) at stringId`);
  }
  return mapped;
}

function mapRowRef(value, map) {
  if (value === 0) return 0;
  const mapped = map[value - 1];
  if (mapped === undefined) {
    throw new RangeError(`reference ${value} out of range (limit ${map.length}) at rowRef`);
  }
  return mapped;
}

function remapTrackStrings(node, map) {
  for (let i = 0; i < node.nameIds.length; i += 1) {
    node.nameIds[i] = mapStringId(node.nameIds[i], map);
  }
  if (node.min !== null) remapTrackStrings(node.min, map);
  if (node.max !== null) remapTrackStrings(node.max, map);
  if (node.fitValue !== null) remapTrackStrings(node.fitValue, map);
  for (const child of node.tracks) remapTrackStrings(child, map);
}

function remapStringRefs(tables, map) {
  for (const tableKind of ['filters', 'backdropFilters']) {
    for (const row of tables[tableKind]) {
      for (const step of row.steps) step.resourceId = mapStringId(step.resourceId, map);
    }
  }
  for (const row of tables.gridTracks) {
    row.columnStart.name = mapStringId(row.columnStart.name, map);
    row.columnEnd.name = mapStringId(row.columnEnd.name, map);
    row.rowStart.name = mapStringId(row.rowStart.name, map);
    row.rowEnd.name = mapStringId(row.rowEnd.name, map);
    for (const node of row.tracks) remapTrackStrings(node, map);
    for (const node of row.columnTracks) remapTrackStrings(node, map);
    for (const node of row.rowTracks) remapTrackStrings(node, map);
    for (const node of row.autoColumns) remapTrackStrings(node, map);
    for (const node of row.autoRows) remapTrackStrings(node, map);
  }
  for (const row of tables.animations) {
    for (const entry of row.entries) {
      entry.keyframesRef = mapStringId(entry.keyframesRef, map);
      entry.propertyId = mapStringId(entry.propertyId, map);
    }
  }
  for (const row of tables.textExtras) {
    row.fontFamilyId = mapStringId(row.fontFamilyId, map);
  }
  for (const row of tables.images) {
    row.resourceId = mapStringId(row.resourceId, map);
  }
}

function remapFilterRefs(filters, shadowMap) {
  for (const row of filters) {
    for (const step of row.steps) {
      step.shadowRef = mapRowRef(step.shadowRef, shadowMap);
    }
  }
}

function remapBackgroundRefs(rows, gradientMap, imageMap) {
  for (const row of rows) {
    for (const layer of row.layers) {
      layer.gradientRef = mapRowRef(layer.gradientRef, gradientMap);
      layer.imageRef = mapRowRef(layer.imageRef, imageMap);
    }
  }
}

function canonicalizeRows(kind, rows) {
  const kindIndex = SIDE_TABLE_INDEX[kind];
  const mask = kind === 'gridTracks'
    ? ust1GridTracksFieldMask(rows)
    : (kindIndex === KIND_TEXT_EXTRAS ? ust1TextExtrasFieldMask(rows) : canonicalFieldMask(kindIndex));
  const items = new Array(rows.length);
  const sink = createRowSink();
  for (let i = 0; i < rows.length; i += 1) {
    sink.len = 0;
    encodeRowWordsInto(sink, kind, rows[i], mask);
    items[i] = { words: sink.words.slice(0, sink.len), row: rows[i], index: i };
  }
  items.sort((a, b) => {
    const cmp = compareRowWords(a.words, b.words);
    if (cmp !== 0) return cmp;
    return a.index - b.index;
  });
  const out = [];
  const map = new Array(rows.length).fill(0);
  let previous = null;
  for (const item of items) {
    if (previous !== null && compareRowWords(previous, item.words) === 0) {
      map[item.index] = out.length;
      continue;
    }
    out.push(item.row);
    map[item.index] = out.length;
    previous = item.words;
  }
  return { rows: out, map };
}

function canonicalizeDocument(doc) {
  const inputStrings = doc.strings;
  const uniqueByString = new Map();
  for (let i = 0; i < inputStrings.length; i += 1) {
    const s = inputStrings[i];
    let bmpOnly = true;
    for (let k = 0; k < s.length; k += 1) {
      if (s.charCodeAt(k) >= 0xd800) {
        bmpOnly = false;
        break;
      }
    }
    if (!uniqueByString.has(s)) {
      uniqueByString.set(s, { s, bmpOnly, bytes: null });
    }
  }
  const canonicalPairs = Array.from(uniqueByString.values());
  canonicalPairs.sort((a, b) => {
    if (a.bmpOnly && b.bmpOnly) return a.s < b.s ? -1 : (a.s > b.s ? 1 : 0);
    if (a.bytes === null) a.bytes = utf8EncodeText(a.s, 'string');
    if (b.bytes === null) b.bytes = utf8EncodeText(b.s, 'string');
    return compareByteArrays(a.bytes, b.bytes);
  });
  const newIdByString = new Map();
  for (let i = 0; i < canonicalPairs.length; i += 1) {
    newIdByString.set(canonicalPairs[i].s, i + 1);
  }
  const stringMap = new Array(inputStrings.length);
  for (let i = 0; i < inputStrings.length; i += 1) {
    stringMap[i] = newIdByString.get(inputStrings[i]);
  }
  remapStringRefs(doc.tables, stringMap);

  const tables = doc.tables;
  let result = canonicalizeRows('shadows', tables.shadows);
  tables.shadows = result.rows;
  const shadowMap = result.map;
  remapFilterRefs(tables.filters, shadowMap);
  remapFilterRefs(tables.backdropFilters, shadowMap);

  result = canonicalizeRows('gradients', tables.gradients);
  tables.gradients = result.rows;
  const gradientMap = result.map;

  result = canonicalizeRows('images', tables.images);
  tables.images = result.rows;
  const imageMap = result.map;
  remapBackgroundRefs(tables.backgroundLayers, gradientMap, imageMap);

  result = canonicalizeRows('filters', tables.filters);
  tables.filters = result.rows;
  result = canonicalizeRows('backdropFilters', tables.backdropFilters);
  tables.backdropFilters = result.rows;
  result = canonicalizeRows('backgroundLayers', tables.backgroundLayers);
  tables.backgroundLayers = result.rows;
  result = canonicalizeRows('transforms', tables.transforms);
  tables.transforms = result.rows;
  result = canonicalizeRows('clipShapes', tables.clipShapes);
  tables.clipShapes = result.rows;
  result = canonicalizeRows('gridTracks', tables.gridTracks);
  tables.gridTracks = result.rows;
  result = canonicalizeRows('animations', tables.animations);
  tables.animations = result.rows;
  result = canonicalizeRows('textExtras', tables.textExtras);
  tables.textExtras = result.rows;
  result = canonicalizeRows('tableStyles', tables.tableStyles);
  tables.tableStyles = result.rows;

  return {
    tables,
    strings: canonicalPairs.map((pair) => pair.s),
    styleCount: doc.styleCount,
  };
}

// ---------------------------------------------------------------------------
// Stream build
// ---------------------------------------------------------------------------

function buildPoolWords(strings) {
  const stringCount = strings.length;
  const offsets = new Uint32Array(stringCount + 1);
  let byteLength = 0;
  for (let i = 0; i < stringCount; i += 1) {
    byteLength += utf8ByteLength(strings[i], `strings[${i}]`);
    offsets[i + 1] = byteLength;
  }
  const rem = byteLength % 4;
  const paddedLength = rem === 0 ? byteLength : byteLength + (4 - rem);
  const bytes = new Uint8Array(paddedLength);
  for (let i = 0; i < stringCount; i += 1) {
    utf8WriteBytes(strings[i], bytes, offsets[i]);
  }
  const byteWords = paddedLength / 4;
  const words = new Uint32Array(stringCount + 1 + byteWords);
  words.set(offsets, 0);
  if (HOST_LITTLE_ENDIAN) {
    words.set(new Uint32Array(bytes.buffer, bytes.byteOffset, byteWords), stringCount + 1);
  } else {
    for (let w = 0; w < byteWords; w += 1) {
      const i = w * 4;
      words[stringCount + 1 + w] = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
    }
  }
  return words;
}

function buildUst1Stream(doc, canonical) {
  const tableEntries = new Array(UST1_TABLE_COUNT);
  const rowSink = createRowSink();
  let cursor = UST1_ROWS_BASE_OFFSET_WORDS;
  for (let index = 0; index < UST1_TABLE_COUNT; index += 1) {
    const kind = SIDE_TABLE_KIND[index];
    const mask = index === KIND_GRID_TRACKS
      ? ust1GridTracksFieldMask(doc.tables.gridTracks)
      : (index === KIND_TEXT_EXTRAS ? ust1TextExtrasFieldMask(doc.tables.textExtras) : canonicalFieldMask(index));
    const rows = doc.tables[kind];
    if (rows.length > UST1_MAX_ROWS_PER_TABLE) {
      throw new RangeError(`table ${index} row count ${rows.length} exceeds limit ${UST1_MAX_ROWS_PER_TABLE}`);
    }
    const start = rowSink.len;
    for (let i = 0; i < rows.length; i += 1) {
      encodeRowWordsInto(rowSink, kind, rows[i], mask);
    }
    const wordsLen = rowSink.len - start;
    if (cursor + wordsLen > UST1_MAX_WORDS) {
      throw new RangeError(`word count ${cursor + wordsLen} exceeds maximum ${UST1_MAX_WORDS}`);
    }
    tableEntries[index] = {
      kind: index,
      tableVersion: UST1_TABLE_VERSION,
      fieldMaskLo: mask,
      fieldMaskHi: 0,
      rowCount: rows.length,
      rowsOffsetWords: cursor,
    };
    cursor += wordsLen;
  }
  let poolOffset = 0;
  let poolWords = null;
  let poolWordCount = 0;
  if (doc.strings.length > 0) {
    poolOffset = cursor;
    poolWords = buildPoolWords(doc.strings);
    poolWordCount = poolWords.length;
    cursor += poolWordCount;
  }
  const totalWords = cursor;
  if (totalWords > UST1_MAX_WORDS) {
    throw new RangeError(`word count ${totalWords} exceeds maximum ${UST1_MAX_WORDS}`);
  }
  const stringCount = doc.strings.length;
  if (stringCount > U32_MAX) throw new RangeError('stringCount exceeds u32');
  const flags = (canonical ? UST1_FLAG_CANONICAL_SORTED_ROWS : 0)
    | (stringCount > 0 ? UST1_FLAG_HAS_STRING_POOL : 0);
  const words = new Uint32Array(totalWords);
  words[0] = UST1_MAGIC_WORD;
  words[1] = UST1_VERSION;
  words[2] = UST1_SCHEMA_REV;
  words[3] = UST1_STYLE_SCHEMA_REV;
  words[4] = flags >>> 0;
  words[5] = totalWords >>> 0;
  words[6] = doc.styleCount >>> 0;
  words[7] = UST1_TABLE_COUNT;
  words[8] = stringCount >>> 0;
  words[9] = poolOffset >>> 0;
  words[10] = poolWordCount >>> 0;
  words[11] = UST1_TABLE_DIR_OFFSET_WORDS;
  words[12] = UST1_TABLE_DIR_WORDS;
  words[13] = 0;
  words[14] = 0;
  words[15] = 0;
  let pos = UST1_HEADER_WORDS;
  for (let i = 0; i < UST1_TABLE_COUNT; i += 1) {
    const entry = tableEntries[i];
    words[pos] = entry.kind >>> 0;
    words[pos + 1] = entry.tableVersion >>> 0;
    words[pos + 2] = entry.fieldMaskLo >>> 0;
    words[pos + 3] = entry.fieldMaskHi >>> 0;
    words[pos + 4] = entry.rowCount >>> 0;
    words[pos + 5] = entry.rowsOffsetWords >>> 0;
    pos += UST1_TABLE_DIR_ENTRY_WORDS;
  }
  words.set(rowSink.words.subarray(0, rowSink.len), pos);
  pos += rowSink.len;
  if (poolWords !== null) words.set(poolWords, pos);
  if (HOST_LITTLE_ENDIAN) {
    const bytes = new Uint8Array(words.buffer);
    const checksum = computeUst1Checksum(bytes);
    words[14] = checksum >>> 0;
    return bytes;
  }
  const bytes = wordsToBytes(words);
  const checksum = computeUst1Checksum(bytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(14 * 4, checksum, true);
  return bytes;
}

// ---------------------------------------------------------------------------
// Stream decode
// ---------------------------------------------------------------------------

function hex32(value) {
  return `0x${(value >>> 0).toString(16).padStart(8, '0')}`;
}

function decodePool(words, poolStart, poolWordCount, stringCount, canonical) {
  const offsetWords = stringCount + 1;
  if (offsetWords > poolWordCount) {
    throw new RangeError(`stringCount ${stringCount} does not fit pool words ${poolWordCount}`);
  }
  if ((words[poolStart] >>> 0) !== 0) {
    throw new RangeError('string offset entry 0 is not monotonic');
  }
  const byteLen = (poolWordCount - offsetWords) * 4;
  let prev = 0;
  for (let i = 1; i < offsetWords; i += 1) {
    const cur = words[poolStart + i] >>> 0;
    if (cur < prev) throw new RangeError(`string offset entry ${i} is not monotonic`);
    if (cur > byteLen) throw new RangeError(`string offset entry ${i} is out of bounds`);
    prev = cur;
  }
  const dataLen = words[poolStart + stringCount] >>> 0;
  if (dataLen > byteLen) throw new RangeError(`string offset entry ${stringCount} is out of bounds`);
  const padding = byteLen - dataLen;
  if (padding > 3) {
    throw new RangeError(`value ${padding} exceeds limit 3 at stringPool.padding`);
  }
  let data;
  if (HOST_LITTLE_ENDIAN) {
    data = new Uint8Array(words.buffer, words.byteOffset + (poolStart + offsetWords) * 4, byteLen);
  } else {
    data = new Uint8Array(byteLen);
    const dataView = new DataView(data.buffer);
    for (let w = 0; w < poolWordCount - offsetWords; w += 1) {
      dataView.setUint32(w * 4, words[poolStart + offsetWords + w] >>> 0, true);
    }
  }
  for (let i = dataLen; i < byteLen; i += 1) {
    if (data[i] !== 0) throw new RangeError('string pool padding is non-zero');
  }
  const strings = new Array(stringCount);
  const seen = new Set();
  let prevStart = 0;
  let prevEnd = 0;
  for (let i = 0; i < stringCount; i += 1) {
    const start = words[poolStart + i] >>> 0;
    const end = words[poolStart + i + 1] >>> 0;
    const text = utf8DecodeSlice(data, start, end, i);
    if (seen.has(text)) throw new RangeError(`string ${i} is a duplicate`);
    seen.add(text);
    if (canonical && i > 0 && compareByteRanges(data, prevStart, prevEnd, data, start, end) >= 0) {
      throw new RangeError(`string ${i} is not in canonical ascending order`);
    }
    prevStart = start;
    prevEnd = end;
    strings[i] = text;
  }
  return strings;
}

// ---------------------------------------------------------------------------
// Decode memo (content-verified, bounded LRU)
// ---------------------------------------------------------------------------
// Repeated decodes of the same UST1 stream (e.g. a clash side-table block
// re-decoded every frame) dominate CPU. Cache a frozen decoded template keyed
// by byteLength plus a fast FNV-1a hash over content words (independent of
// byteOffset); on every hit byteLength and the source bytes are re-verified
// byte-by-byte against the cached copy, so offset changes or in-place buffer
// mutation can never serve a stale value. Every caller of decodeUst1 receives
// a fresh deep copy so mutations never leak into the cache;
// decodeUst1FrozenShared returns the shared frozen value.

const UST1_DECODE_MEMO_CAPACITY = 256;
const UST1_DECODE_MEMO_MAX_BYTES = 16 * 1024 * 1024;
const UST1_DECODE_MEMO = new Map();
let ust1DecodeMemoEntryCount = 0;
let ust1DecodeMemoTotalBytes = 0;
let ust1DecodeMemoTick = 0;

function hashUst1BytesForMemo(bytes) {
  let hash = UST1_FNV1A32_OFFSET_BASIS;
  const length = bytes.length;
  const prime = UST1_FNV1A32_PRIME;
  const wholeEnd = length - (length & 3);
  let i = 0;
  if (HOST_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
    const wordCount = length >>> 2;
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
    const bulkEnd = wordCount - 7;
    let w = 0;
    for (; w < bulkEnd; w += 8) {
      hash = Math.imul(hash ^ words[w], prime);
      hash = Math.imul(hash ^ words[w + 1], prime);
      hash = Math.imul(hash ^ words[w + 2], prime);
      hash = Math.imul(hash ^ words[w + 3], prime);
      hash = Math.imul(hash ^ words[w + 4], prime);
      hash = Math.imul(hash ^ words[w + 5], prime);
      hash = Math.imul(hash ^ words[w + 6], prime);
      hash = Math.imul(hash ^ words[w + 7], prime);
    }
    hash >>>= 0;
    for (; w < wordCount; w += 1) hash = Math.imul(hash ^ words[w], prime) >>> 0;
    i = wholeEnd;
  } else {
    const view = new DataView(bytes.buffer, bytes.byteOffset, length);
    const bulkEnd = wholeEnd - 28;
    for (; i < bulkEnd; i += 32) {
      hash = Math.imul(hash ^ view.getUint32(i, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 4, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 8, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 12, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 16, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 20, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 24, true), prime);
      hash = Math.imul(hash ^ view.getUint32(i + 28, true), prime);
    }
    hash >>>= 0;
    for (; i < wholeEnd; i += 4) {
      hash = Math.imul(hash ^ view.getUint32(i, true), prime) >>> 0;
    }
  }
  if (i < length) {
    let word = bytes[i];
    if (i + 1 < length) word |= bytes[i + 1] << 8;
    if (i + 2 < length) word |= bytes[i + 2] << 16;
    hash = Math.imul(hash ^ (word >>> 0), prime) >>> 0;
  }
  return hash >>> 0;
}

function cloneUst1Value(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const length = value.length;
    const out = new Array(length);
    for (let i = 0; i < length; i += 1) {
      const item = value[i];
      out[i] = item !== null && typeof item === "object" ? cloneUst1Value(item) : item;
    }
    return out;
  }
  const out = {};
  for (const key in value) {
    if (!OWN.call(value, key)) continue;
    const item = value[key];
    out[key] = item !== null && typeof item === "object" ? cloneUst1Value(item) : item;
  }
  return out;
}

const DEEP_FREEZE_UST1_DONE = new WeakSet();

// Nodes are added to DEEP_FREEZE_UST1_DONE only after the entire reachable
// graph has been frozen, so a cycle or mid-walk throw can never mark a
// partially frozen subtree as proven.
function deepFreezeUst1(value) {
  if (value === null || typeof value !== 'object') return value;
  if (DEEP_FREEZE_UST1_DONE.has(value)) return value;
  const seen = new Set();
  const pending = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (seen.has(node)) continue;
    if (DEEP_FREEZE_UST1_DONE.has(node)) continue;
    seen.add(node);
    if (!Object.isFrozen(node)) Object.freeze(node);
    if (Array.isArray(node)) {
      const length = node.length;
      for (let i = 0; i < length; i += 1) {
        const item = node[i];
        if (item !== null && typeof item === 'object') pending.push(item);
      }
    } else {
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const item = node[keys[i]];
        if (item !== null && typeof item === 'object') pending.push(item);
      }
    }
  }
  for (const node of seen) DEEP_FREEZE_UST1_DONE.add(node);
  return value;
}

function ust1BytesEqual(a, b) {
  const length = a.length;
  if (length !== b.length) return false;
  if (a === b) return true;
  let i = 0;
  if ((a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0) {
    const wordCount = length >>> 2;
    const wordsA = new Uint32Array(a.buffer, a.byteOffset, wordCount);
    const wordsB = new Uint32Array(b.buffer, b.byteOffset, wordCount);
    const bulkEnd = wordCount - 7;
    let w = 0;
    for (; w < bulkEnd; w += 8) {
      if (
        wordsA[w] !== wordsB[w]
        || wordsA[w + 1] !== wordsB[w + 1]
        || wordsA[w + 2] !== wordsB[w + 2]
        || wordsA[w + 3] !== wordsB[w + 3]
        || wordsA[w + 4] !== wordsB[w + 4]
        || wordsA[w + 5] !== wordsB[w + 5]
        || wordsA[w + 6] !== wordsB[w + 6]
        || wordsA[w + 7] !== wordsB[w + 7]
      ) {
        return false;
      }
    }
    for (; w < wordCount; w += 1) {
      if (wordsA[w] !== wordsB[w]) return false;
    }
    i = wordCount << 2;
  } else {
    const viewA = new DataView(a.buffer, a.byteOffset, length);
    const viewB = new DataView(b.buffer, b.byteOffset, length);
    const wholeEnd = length - (length & 3);
    const bulkEnd = wholeEnd - 28;
    for (; i < bulkEnd; i += 32) {
      if (
        viewA.getUint32(i, true) !== viewB.getUint32(i, true)
        || viewA.getUint32(i + 4, true) !== viewB.getUint32(i + 4, true)
        || viewA.getUint32(i + 8, true) !== viewB.getUint32(i + 8, true)
        || viewA.getUint32(i + 12, true) !== viewB.getUint32(i + 12, true)
        || viewA.getUint32(i + 16, true) !== viewB.getUint32(i + 16, true)
        || viewA.getUint32(i + 20, true) !== viewB.getUint32(i + 20, true)
        || viewA.getUint32(i + 24, true) !== viewB.getUint32(i + 24, true)
        || viewA.getUint32(i + 28, true) !== viewB.getUint32(i + 28, true)
      ) {
        return false;
      }
    }
    for (; i < wholeEnd; i += 4) {
      if (viewA.getUint32(i, true) !== viewB.getUint32(i, true)) return false;
    }
  }
  for (; i < length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function ust1MemoMapKey(hash, byteLength) {
  return (hash ^ Math.imul(byteLength >>> 0, 0x9e3779b1)) >>> 0;
}

function decodeUst1BytesCachedShared(bytes) {
  const byteLength = bytes.byteLength;
  if (byteLength > UST1_DECODE_MEMO_MAX_BYTES) {
    const value = decodeUst1Bytes(bytes);
    deepFreezeUst1(value);
    return value;
  }
  const hash = hashUst1BytesForMemo(bytes);
  const memoKey = ust1MemoMapKey(hash, byteLength);
  const bucket = UST1_DECODE_MEMO.get(memoKey);
  let entry;
  if (bucket !== undefined) {
    for (let i = 0; i < bucket.length; i += 1) {
      const candidate = bucket[i];
      if (candidate.hash === hash && candidate.byteLength === byteLength && ust1BytesEqual(candidate.bytes, bytes)) {
        entry = candidate;
        break;
      }
    }
  }
  if (entry !== undefined) {
    entry.lastUsed = ++ust1DecodeMemoTick;
    return entry.value;
  }
  const value = decodeUst1Bytes(bytes);
  deepFreezeUst1(value);
  const storedBytes = bytes.slice();
  const newEntry = { hash, byteLength, bytes: storedBytes, value, lastUsed: 0 };
  const now = ++ust1DecodeMemoTick;
  newEntry.lastUsed = now;
  if (bucket !== undefined) {
    bucket.push(newEntry);
  } else {
    UST1_DECODE_MEMO.set(memoKey, [newEntry]);
  }
  ust1DecodeMemoEntryCount += 1;
  ust1DecodeMemoTotalBytes += storedBytes.byteLength;
  while (ust1DecodeMemoEntryCount > UST1_DECODE_MEMO_CAPACITY || ust1DecodeMemoTotalBytes > UST1_DECODE_MEMO_MAX_BYTES) {
    let oldestBucketKey;
    let oldestEntryIndex = -1;
    let oldestTick = Infinity;
    for (const [key, list] of UST1_DECODE_MEMO) {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].lastUsed < oldestTick) {
          oldestTick = list[i].lastUsed;
          oldestBucketKey = key;
          oldestEntryIndex = i;
        }
      }
    }
    if (oldestBucketKey === undefined) break;
    const oldestList = UST1_DECODE_MEMO.get(oldestBucketKey);
    const removed = oldestList[oldestEntryIndex];
    const removedBytes = removed.bytes ? removed.bytes.byteLength : 0;
    oldestList.splice(oldestEntryIndex, 1);
    if (oldestList.length === 0) UST1_DECODE_MEMO.delete(oldestBucketKey);
    ust1DecodeMemoEntryCount -= 1;
    ust1DecodeMemoTotalBytes -= removedBytes;
  }
  return value;
}

function decodeUst1BytesCached(bytes) {
  return cloneUst1Value(decodeUst1BytesCachedShared(bytes));
}

function decodeUst1Bytes(bytes) {
  if (bytes.length === 0) throw new RangeError('empty UST1 stream');
  if (bytes.length % 4 !== 0) {
    throw new RangeError(`UST1 byte length ${bytes.length} is not a multiple of 4`);
  }
  const wordLen = bytes.length / 4;
  if (wordLen < UST1_HEADER_WORDS) throw new RangeError('truncated UST1 header');
  if (wordLen > UST1_MAX_WORDS) {
    throw new RangeError(`UST1 word count ${wordLen} exceeds maximum ${UST1_MAX_WORDS}`);
  }
  let words;
  if (HOST_LITTLE_ENDIAN && bytes.byteOffset % 4 === 0) {
    words = new Uint32Array(bytes.buffer, bytes.byteOffset, wordLen);
  } else {
    words = new Uint32Array(wordLen);
    const dataView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < wordLen; i += 1) words[i] = dataView.getUint32(i * 4, true) >>> 0;
  }

  const magic = words[0];
  if (magic !== UST1_MAGIC_WORD) throw new RangeError(`bad UST1 magic ${hex32(magic)}`);
  const version = words[1];
  if (version !== UST1_VERSION) throw new RangeError(`unsupported UST1 version ${version}`);
  const schemaRev = words[2];
  if (schemaRev !== UST1_SCHEMA_REV) throw new RangeError(`unsupported UST1 schemaRev ${schemaRev}`);
  const styleSchemaRev = words[3];
  if (styleSchemaRev !== UST1_STYLE_SCHEMA_REV) {
    throw new RangeError(`unsupported UST1 styleSchemaRev ${styleSchemaRev}`);
  }
  const flags = words[4];
  if ((flags & ~UST1_KNOWN_FLAGS) !== 0) throw new RangeError(`unknown UST1 flags ${hex32(flags)}`);
  if (words[13] !== 0) throw new RangeError('reserved header word 13 is non-zero');
  if (words[15] !== 0) throw new RangeError('reserved header word 15 is non-zero');
  const totalWords = words[5];
  if (totalWords > UST1_MAX_WORDS) {
    throw new RangeError(`UST1 word count ${totalWords} exceeds maximum ${UST1_MAX_WORDS}`);
  }
  if (totalWords !== wordLen) {
    throw new RangeError(`header totalWords ${totalWords} does not match actual ${wordLen}`);
  }
  const declaredChecksum = words[14];
  const computedChecksum = computeUst1Checksum(bytes);
  if (declaredChecksum !== computedChecksum) {
    throw new RangeError(`checksum mismatch: declared ${hex32(declaredChecksum)}, computed ${hex32(computedChecksum)}`);
  }
  const styleCount = words[6];
  const tableCount = words[7];
  if (tableCount !== UST1_TABLE_COUNT) throw new RangeError(`unsupported tableCount ${tableCount} (expected 12)`);
  const stringCount = words[8];
  const poolOffset = words[9];
  const poolWordCount = words[10];
  const tableDirOffset = words[11];
  if (tableDirOffset !== UST1_TABLE_DIR_OFFSET_WORDS) {
    throw new RangeError(`unsupported tableDirOffsetWords ${tableDirOffset} (expected 16)`);
  }
  const tableDirWords = words[12];
  if (tableDirWords !== UST1_TABLE_DIR_WORDS) {
    throw new RangeError(`unsupported tableDirWordCount ${tableDirWords} (expected 72)`);
  }
  const canonical = (flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0;
  const hasPool = (flags & UST1_FLAG_HAS_STRING_POOL) !== 0;
  if (hasPool) {
    if (stringCount === 0 || poolWordCount === 0 || poolOffset === 0) {
      throw new RangeError('string pool flag/fields are inconsistent');
    }
  } else if (stringCount !== 0 || poolWordCount !== 0 || poolOffset !== 0) {
    throw new RangeError('string pool flag/fields are inconsistent');
  }

  if (wordLen < UST1_ROWS_BASE_OFFSET_WORDS) {
    throw new RangeError('truncated UST1 table directory');
  }
  const directory = new Array(UST1_TABLE_COUNT);
  for (let index = 0; index < UST1_TABLE_COUNT; index += 1) {
    const base = UST1_HEADER_WORDS + index * UST1_TABLE_DIR_ENTRY_WORDS;
    const kind = words[base];
    if (kind !== index) {
      throw new RangeError(`table directory entry ${index} has unexpected kind ${kind}`);
    }
    const tableVersion = words[base + 1];
    if (tableVersion !== UST1_TABLE_VERSION) {
      throw new RangeError(`table ${kind} has unsupported version ${tableVersion}`);
    }
    const fieldMaskLo = words[base + 2];
    const fieldMaskHi = words[base + 3];
    if (fieldMaskHi !== 0 || (fieldMaskLo & ~knownFieldMask(kind)) !== 0) {
      throw new RangeError(`table ${kind} field mask 0x${hex32(fieldMaskHi).slice(2)}${hex32(fieldMaskLo).slice(2)} has unknown bits`);
    }
    const canonicalMaskOk = kind === KIND_GRID_TRACKS
      ? (fieldMaskLo & UST1_GRID_CANONICAL_BASE_FIELD_MASK) === UST1_GRID_CANONICAL_BASE_FIELD_MASK
      : (kind === KIND_TEXT_EXTRAS
        ? (fieldMaskLo & UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK) === UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK
        : fieldMaskLo === canonicalFieldMask(kind));
    if (canonical && (!canonicalMaskOk || fieldMaskHi !== 0)) {
      throw new RangeError(`table ${kind} field mask 0x${hex32(fieldMaskHi).slice(2)}${hex32(fieldMaskLo).slice(2)} is not canonical`);
    }
    const rowCount = words[base + 4];
    if (rowCount > UST1_MAX_ROWS_PER_TABLE) {
      throw new RangeError(`table ${kind} row count ${rowCount} exceeds limit ${UST1_MAX_ROWS_PER_TABLE}`);
    }
    const rowsOffsetWords = words[base + 5];
    directory[index] = { kind, tableVersion, fieldMaskLo, fieldMaskHi, rowCount, rowsOffsetWords };
  }

  const reader = makeWordReader(words, UST1_ROWS_BASE_OFFSET_WORDS, wordLen, canonical);
  const tables = createSideTables();
  for (const entry of directory) {
    const expectedOffset = reader.cursor;
    if (entry.rowsOffsetWords !== expectedOffset) {
      throw new RangeError(`table ${entry.kind} rowsOffsetWords ${entry.rowsOffsetWords} != expected ${expectedOffset}`);
    }
    const minWords = minRowWords(entry.kind, entry.fieldMaskLo);
    if (entry.rowCount > Math.floor(reader.remaining() / minWords)) {
      throw new RangeError(`table ${entry.kind} row count ${entry.rowCount} cannot fit remaining words`);
    }
    const kind = SIDE_TABLE_KIND[entry.kind];
    const rows = new Array(entry.rowCount);
    for (let i = 0; i < entry.rowCount; i += 1) {
      rows[i] = decodeRowWords(kind, reader, entry.fieldMaskLo);
    }
    if (entry.kind === KIND_GRID_TRACKS) {
      const derived = ust1GridTracksFieldMask(rows) & UST1_GRID_PAYLOAD_FIELD_MASK;
      if ((entry.fieldMaskLo & UST1_GRID_PAYLOAD_FIELD_MASK) !== derived) {
        throw new RangeError(`table ${entry.kind} field mask 0x${hex32(entry.fieldMaskHi).slice(2)}${hex32(entry.fieldMaskLo).slice(2)} is not canonical`);
      }
    }
    if (entry.kind === KIND_TEXT_EXTRAS) {
      const derived = ust1TextExtrasFieldMask(rows) & UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK;
      if ((entry.fieldMaskLo & UST1_TEXT_EXTRAS_PAYLOAD_FIELD_MASK) !== derived) {
        throw new RangeError(`table ${entry.kind} field mask 0x${hex32(entry.fieldMaskHi).slice(2)}${hex32(entry.fieldMaskLo).slice(2)} is not canonical`);
      }
    }
    tables[kind] = rows;
  }

  let strings;
  if (hasPool) {
    const expectedOffset = reader.cursor;
    if (poolOffset !== expectedOffset) {
      throw new RangeError(`string pool offset ${poolOffset} != expected ${expectedOffset}`);
    }
    const available = wordLen - reader.cursor;
    if (poolWordCount > available) {
      throw new RangeError(`string pool size ${poolWordCount} exceeds available ${available}`);
    }
    if (poolWordCount < available) {
      throw new RangeError(`${available - poolWordCount} trailing word(s) after the last section`);
    }
    strings = decodePool(words, reader.cursor, poolWordCount, stringCount, canonical);
  } else {
    if (reader.cursor !== wordLen) {
      throw new RangeError(`${wordLen - reader.cursor} trailing word(s) after the last section`);
    }
    strings = [];
  }

  validateTablesRows(tables, strings, false);

  const curSink = createRowSink();
  const prevSink = createRowSink();
  const probeSink = createRowSink();
  let activeSink = curSink;
  let previousSink = null;
  for (const entry of directory) {
    const kind = SIDE_TABLE_KIND[entry.kind];
    const rows = tables[kind];
    if (rows.length === 0) continue;
    const seen = new Map();
    previousSink = null;
    activeSink = curSink;
    for (let i = 0; i < rows.length; i += 1) {
      activeSink.len = 0;
      encodeRowWordsInto(activeSink, kind, rows[i], entry.fieldMaskLo);
      const len = activeSink.len;
      const hash = hashWordRange(activeSink.words, 0, len);
      const bucket = seen.get(hash);
      if (bucket === undefined) {
        seen.set(hash, i);
      } else if (typeof bucket === 'number') {
        probeSink.len = 0;
        encodeRowWordsInto(probeSink, kind, rows[bucket], entry.fieldMaskLo);
        if (wordRangesEqual(probeSink.words, 0, probeSink.len, activeSink.words, 0, len)) {
          throw new RangeError(`table ${entry.kind} row ${i} duplicates an earlier row`);
        }
        seen.set(hash, [bucket, i]);
      } else {
        for (let k = 0; k < bucket.length; k += 1) {
          probeSink.len = 0;
          encodeRowWordsInto(probeSink, kind, rows[bucket[k]], entry.fieldMaskLo);
          if (wordRangesEqual(probeSink.words, 0, probeSink.len, activeSink.words, 0, len)) {
            throw new RangeError(`table ${entry.kind} row ${i} duplicates an earlier row`);
          }
        }
        bucket.push(i);
      }
      if (canonical) {
        if (previousSink !== null && compareWordRanges(previousSink.words, 0, previousSink.len, activeSink.words, 0, len) >= 0) {
          throw new RangeError(`table ${entry.kind} row ${i} is not in canonical ascending order`);
        }
        previousSink = activeSink;
        activeSink = activeSink === curSink ? prevSink : curSink;
      }
    }
  }

  return {
    header: {
      magic,
      version,
      schemaRev,
      styleSchemaRev,
      flags,
      totalWords,
      styleCount,
      tableCount,
      stringCount,
      stringPoolOffsetWords: poolOffset,
      stringPoolWordCount: poolWordCount,
      tableDirOffsetWords: tableDirOffset,
      tableDirWordCount: tableDirWords,
      reserved0: 0,
      checksum32: declaredChecksum,
      reserved1: 0,
    },
    directory,
    tables: publicTablesFromNormalized(tables),
    strings,
    styleCount,
  };
}

// ---------------------------------------------------------------------------
// Normalized rows -> public JS row shapes (ASV2-decode compatible)
// ---------------------------------------------------------------------------

function publicLength(len) {
  const out = { value: len.value, unit: len.unit };
  if (len.pxTerm !== 0 || len.unit === 8) out.pxTerm = len.pxTerm;
  return out;
}

function publicLengths(list) {
  const out = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) out[i] = publicLength(list[i]);
  return out;
}

function publicTracks(list) {
  const out = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) out[i] = publicTrack(list[i]);
  return out;
}

function publicAxis(axis) {
  const out = { kind: axis.kind, keyword: axis.keyword, unit: axis.unit, value: axis.value };
  if (axis.pxTerm !== 0 || axis.unit === 8) out.pxTerm = axis.pxTerm;
  return out;
}

function publicGridLine(line) {
  return { kind: line.kind, value: line.value, name: line.name };
}

function publicTrack(node) {
  const out = {
    kind: node.kind,
    unit: node.unit,
    value: node.value,
    countKind: node.countKind,
    count: node.count,
    min: node.min === null ? null : publicTrack(node.min),
    max: node.max === null ? null : publicTrack(node.max),
    fitValue: node.fitValue === null ? null : publicTrack(node.fitValue),
    tracks: null,
    nameIds: node.nameIds,
  };
  const srcTracks = node.tracks;
  const tracks = new Array(srcTracks.length);
  for (let i = 0; i < srcTracks.length; i += 1) tracks[i] = publicTrack(srcTracks[i]);
  out.tracks = tracks;
  if (node.pxTerm !== 0 || node.unit === 8) out.pxTerm = node.pxTerm;
  return out;
}

function toPublicRow(kind, row) {
  switch (kind) {
    case 'gradients': {
      const srcStops = row.stops;
      const stops = new Array(srcStops.length);
      for (let i = 0; i < srcStops.length; i += 1) {
        const stop = srcStops[i];
        stops[i] = { offset: publicLength(stop.offset), color: stop.color };
      }
      return {
        kind: row.kind,
        angle: publicLength(row.angle),
        center: { x: publicLength(row.center.x), y: publicLength(row.center.y) },
        end: { x: publicLength(row.end.x), y: publicLength(row.end.y) },
        shape: row.shape,
        sizeKind: row.sizeKind,
        sizeX: publicLength(row.sizeX),
        sizeY: publicLength(row.sizeY),
        stops,
      };
    }
    case 'shadows': {
      const srcLayers = row.layers;
      const layers = new Array(srcLayers.length);
      for (let i = 0; i < srcLayers.length; i += 1) {
        const layer = srcLayers[i];
        layers[i] = {
          offsetX: layer.offsetX,
          offsetY: layer.offsetY,
          blur: layer.blur,
          spread: layer.spread,
          color: layer.color,
          inset: layer.inset,
        };
      }
      if (row.boxLayers === 0 && row.textLayers === 0) return { target: row.target, layers };
      return { target: row.target, boxLayers: row.boxLayers, textLayers: row.textLayers, layers };
    }
    case 'transforms': {
      const out = {
        matrix: row.matrix,
        originX: publicLength(row.originX),
        originY: publicLength(row.originY),
        originZ: publicLength(row.originZ),
        translatePercentX: row.translatePercentX,
        translatePercentY: row.translatePercentY,
        perspective: publicLength(row.perspective),
      };
      if (row.translatePercentCrossX !== 0 || row.translatePercentCrossY !== 0) {
        out.translatePercentCrossX = row.translatePercentCrossX;
        out.translatePercentCrossY = row.translatePercentCrossY;
      }
      return out;
    }
    case 'clipShapes': {
      const srcPoints = row.points;
      const points = new Array(srcPoints.length);
      for (let i = 0; i < srcPoints.length; i += 1) {
        const point = srcPoints[i];
        points[i] = { x: publicLength(point.x), y: publicLength(point.y) };
      }
      return {
        kind: row.kind,
        fillRule: row.fillRule,
        points,
        insetTop: publicLength(row.insetTop),
        insetRight: publicLength(row.insetRight),
        insetBottom: publicLength(row.insetBottom),
        insetLeft: publicLength(row.insetLeft),
        roundHorizontal: publicLengths(row.roundHorizontal),
        roundVertical: publicLengths(row.roundVertical),
        radius: publicAxis(row.radius),
        radiusX: publicAxis(row.radiusX),
        radiusY: publicAxis(row.radiusY),
        positionX: publicAxis(row.positionX),
        positionY: publicAxis(row.positionY),
        refBoxX: row.refBoxX,
        refBoxY: row.refBoxY,
        refBoxW: row.refBoxW,
        refBoxH: row.refBoxH,
      };
    }
    case 'filters':
    case 'backdropFilters': {
      const srcSteps = row.steps;
      const steps = new Array(srcSteps.length);
      for (let i = 0; i < srcSteps.length; i += 1) {
        const step = srcSteps[i];
        steps[i] = {
          kind: step.kind,
          value: step.value,
          resourceId: step.resourceId,
          shadowRef: step.shadowRef,
          offsetX: step.offsetX,
          offsetY: step.offsetY,
          blur: step.blur,
          color: step.color,
        };
      }
      return { steps };
    }
    case 'backgroundLayers': {
      const srcLayers = row.layers;
      const layers = new Array(srcLayers.length);
      for (let i = 0; i < srcLayers.length; i += 1) {
        const layer = srcLayers[i];
        layers[i] = {
          kind: layer.kind,
          color: layer.color,
          gradientRef: layer.gradientRef,
          imageRef: layer.imageRef,
          sizeKind: layer.sizeKind,
          sizeX: publicLength(layer.sizeX),
          sizeY: publicLength(layer.sizeY),
          positionX: publicAxis(layer.positionX),
          positionY: publicAxis(layer.positionY),
          repeatX: layer.repeatX,
          repeatY: layer.repeatY,
          clip: layer.clip,
          origin: layer.origin,
          attachment: layer.attachment,
        };
      }
      return { layers };
    }
    case 'gridTracks': {
      const out = (row.columnTracks.length === 0 && row.rowTracks.length === 0)
        ? { axis: row.axis, tracks: publicTracks(row.tracks) }
        : {
          axis: row.axis,
          tracks: publicTracks(row.tracks),
          columnTracks: publicTracks(row.columnTracks),
          rowTracks: publicTracks(row.rowTracks),
        };
      const columnStart = row.columnStart;
      const columnEnd = row.columnEnd;
      const rowStart = row.rowStart;
      const rowEnd = row.rowEnd;
      const hasExt = row.autoFlow !== 0
        || columnStart.kind !== 0 || columnStart.value !== 0 || columnStart.name !== 0
        || columnEnd.kind !== 0 || columnEnd.value !== 0 || columnEnd.name !== 0
        || rowStart.kind !== 0 || rowStart.value !== 0 || rowStart.name !== 0
        || rowEnd.kind !== 0 || rowEnd.value !== 0 || rowEnd.name !== 0
        || row.flags !== 0
        || row.autoColumns.length !== 0 || row.autoRows.length !== 0;
      if (hasExt) {
        out.autoFlow = row.autoFlow;
        out.columnStart = publicGridLine(columnStart);
        out.columnEnd = publicGridLine(columnEnd);
        out.rowStart = publicGridLine(rowStart);
        out.rowEnd = publicGridLine(rowEnd);
        out.flags = row.flags;
        out.autoColumns = publicTracks(row.autoColumns);
        out.autoRows = publicTracks(row.autoRows);
      }
      return out;
    }
    case 'animations': {
      const srcEntries = row.entries;
      const entries = new Array(srcEntries.length);
      for (let i = 0; i < srcEntries.length; i += 1) {
        const entry = srcEntries[i];
        entries[i] = {
          entryKind: entry.entryKind,
          keyframesRef: entry.keyframesRef,
          propertyId: entry.propertyId,
          duration: entry.duration,
          delay: entry.delay,
          easingKind: entry.easingKind,
          easingKeyword: entry.easingKeyword,
          bezierX1: entry.bezierX1,
          bezierY1: entry.bezierY1,
          bezierX2: entry.bezierX2,
          bezierY2: entry.bezierY2,
          stepsCount: entry.stepsCount,
          stepsPosition: entry.stepsPosition,
          iterationKind: entry.iterationKind,
          iterationCount: entry.iterationCount,
          direction: entry.direction,
          fillMode: entry.fillMode,
          playState: entry.playState,
          easingStops: entry.easingStops,
        };
      }
      return { entries };
    }
    case 'textExtras': {
      const out = {
        hasTextStroke: row.hasTextStroke,
        textStrokeWidth: row.textStrokeWidth,
        textStrokeColor: row.textStrokeColor,
        hasTextFillColor: row.hasTextFillColor,
        textFillColor: row.textFillColor,
        fontVariantNumericMask: row.fontVariantNumericMask,
        fontFamilyId: row.fontFamilyId,
        fontStyle: row.fontStyle,
        whiteSpace: row.whiteSpace,
        wordBreak: row.wordBreak,
        overflowWrap: row.overflowWrap,
      };
      if (row.flexBasisKind !== 0 || row.flexBasisValue !== 0 || row.flexBasisPxTerm !== 0) {
        out.flexBasisKind = row.flexBasisKind;
        out.flexBasisValue = row.flexBasisValue;
        out.flexBasisPxTerm = row.flexBasisPxTerm;
      }
      if (row.fontChainId !== 0) out.fontChainId = row.fontChainId;
      if (borderColorsNonZero(row.borderColors)) out.borderColors = row.borderColors;
      return out;
    }
    case 'tableStyles':
      return {
        tableLayout: row.tableLayout,
        borderCollapse: row.borderCollapse,
        borderSpacingX: publicLength(row.borderSpacingX),
        borderSpacingY: publicLength(row.borderSpacingY),
        borderSpacingCount: row.borderSpacingCount,
        captionSide: row.captionSide,
        emptyCells: row.emptyCells,
      };
    case 'images':
      return {
        resourceId: row.resourceId,
        intrinsicWidth: row.intrinsicWidth,
        intrinsicHeight: row.intrinsicHeight,
        objectFit: row.objectFit,
        objectPositionX: publicAxis(row.objectPositionX),
        objectPositionY: publicAxis(row.objectPositionY),
      };
    default:
      throw new TypeError(`unknown side table kind ${describeValue(kind)}`);
  }
}

function publicTablesFromNormalized(tables) {
  const out = createSideTables();
  for (let kindIndex = 0; kindIndex < UST1_TABLE_COUNT; kindIndex += 1) {
    const kind = SIDE_TABLE_KIND[kindIndex];
    const rows = tables[kind];
    const publicRows = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      publicRows[i] = toPublicRow(kind, rows[i]);
    }
    out[kind] = publicRows;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public codec API
// ---------------------------------------------------------------------------

function prefixError(prefix, err) {
  if (err instanceof TypeError || err instanceof RangeError) {
    if (typeof err.message === 'string' && err.message.startsWith(`${prefix}:`)) return err;
    const Ctor = err instanceof TypeError ? TypeError : RangeError;
    return new Ctor(`${prefix}: ${err.message}`);
  }
  return err;
}

function encodeUst1Internal(input, options) {
  if (options !== undefined && !isPlainRecord(options)) {
    throw new TypeError('options must be a plain object');
  }
  const opts = options || {};
  if (opts.canonical !== undefined && typeof opts.canonical !== 'boolean') {
    throw new TypeError('options.canonical must be a boolean');
  }
  const canonical = opts.canonical === true;
  if (!isPlainRecord(input)) {
    throw new TypeError(`input must be a plain object, got ${describeValue(input)}`);
  }
  let tablesRaw;
  let stringsRaw;
  let styleCountRaw;
  let hasTablesKey = false;
  try {
    hasTablesKey = OWN.call(input, 'tables');
  } catch {
    throw new TypeError('input could not be inspected');
  }
  if (hasTablesKey) {
    tablesRaw = input.tables;
    stringsRaw = opts.strings !== undefined
      ? opts.strings
      : (OWN.call(input, 'strings') ? input.strings : undefined);
    styleCountRaw = opts.styleCount !== undefined
      ? opts.styleCount
      : (OWN.call(input, 'styleCount') ? input.styleCount : 0);
  } else {
    tablesRaw = input;
    stringsRaw = opts.strings;
    styleCountRaw = opts.styleCount !== undefined ? opts.styleCount : 0;
  }
  const styleCount = styleCountRaw === undefined ? 0 : normalizeU32Value(styleCountRaw, 'styleCount');
  const tables = normalizeTables(tablesRaw);
  const strings = normalizeStrings(stringsRaw);
  if (canonical) {
    const doc = { tables, strings, styleCount };
    validateDocument(doc, false);
    const canon = canonicalizeDocument(doc);
    validateDocument(canon, true);
    return buildUst1Stream(canon, true);
  }
  const doc = { tables, strings, styleCount };
  validateDocument(doc, true);
  return buildUst1Stream(doc, false);
}

/**
 * Encode a UST1 stream. `input` is either a side-tables container (12 kinds)
 * with string pool ids via `options.strings`, or a doc object
 * `{ tables, strings, styleCount }` (a decoded UST1 object is accepted).
 * String pool arrays are 0-based (`StringId = index + 1`).
 *
 * @param {object} input
 * @param {{ strings?: string[], styleCount?: number, canonical?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function encodeUst1(input, options) {
  try {
    return encodeUst1Internal(input, options);
  } catch (err) {
    throw prefixError('encodeUst1', err);
  }
}

/**
 * Strictly decode and validate a UST1 stream.
 *
 * Pass `{ uncached: true }` to decode directly without deep-freezing, reading or
 * writing the shared frozen decode memo. Default calls are unchanged.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{uncached?: boolean}} [options]
 * @returns {{header: object, directory: object[], tables: object, strings: string[], styleCount: number}}
 */
export function decodeUst1(input, options = undefined) {
  try {
    if (input === undefined || input === null) {
      throw new TypeError('expected a Uint8Array or ArrayBuffer');
    }
    const bytes = toByteView(input);
    if (options !== undefined) {
      if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('decodeUst1 options must be an object');
      }
      const u = options.uncached;
      if (u !== undefined && typeof u !== 'boolean') {
        throw new TypeError('decodeUst1 options.uncached must be a boolean');
      }
      if (u === true) {
        return decodeUst1Bytes(bytes);
      }
    }
    return decodeUst1BytesCached(bytes);
  } catch (err) {
    throw prefixError('decodeUst1', err);
  }
}

/**
 * Decode a UST1 stream and return the shared deeply-frozen memo value without
 * cloning. Repeated calls for identical content return the same reference;
 * callers must treat the result and all nested objects/arrays as immutable.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{header: object, directory: object[], tables: object, strings: string[], styleCount: number}}
 */
export function decodeUst1FrozenShared(input) {
  try {
    if (input === undefined || input === null) {
      throw new TypeError('expected a Uint8Array or ArrayBuffer');
    }
    const bytes = toByteView(input);
    return decodeUst1BytesCachedShared(bytes);
  } catch (err) {
    throw prefixError('decodeUst1FrozenShared', err);
  }
}

/**
 * Decode with clear semantics: a zero-length stream maps to null (clear),
 * while any non-empty malformed stream throws.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {object|null}
 */
export function decodeUst1Clearable(input) {
  try {
    if (input === undefined || input === null) {
      throw new TypeError('expected a Uint8Array or ArrayBuffer');
    }
    const bytes = toByteView(input);
    if (bytes.length === 0) return null;
    return decodeUst1BytesCached(bytes);
  } catch (err) {
    throw prefixError('decodeUst1Clearable', err);
  }
}

/**
 * Non-throwing validation report: decodes strictly and reports the first
 * error string when invalid.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @returns {{valid: boolean, errors: string[], header?: object, directory?: object[], decoded?: object}}}
 */
export function validateUst1(input) {
  try {
    const decoded = decodeUst1(input);
    return {
      valid: true,
      errors: [],
      header: decoded.header,
      directory: decoded.directory,
      decoded,
    };
  } catch (err) {
    return {
      valid: false,
      errors: [err instanceof Error ? err.message : String(err)],
      header: null,
      directory: null,
      decoded: null,
    };
  }
}

/**
 * Resolve a StringId against a decoded UST1 payload or a raw strings array.
 * 0 maps to null; out-of-range ids throw.
 *
 * @param {object|string[]} source decoded UST1 object or strings array
 * @param {number} stringId
 * @returns {string|null}
 */
export function getUst1String(source, stringId) {
  let strings = null;
  if (Array.isArray(source)) strings = source;
  else if (isPlainRecord(source) && Array.isArray(source.strings)) strings = source.strings;
  if (strings === null) {
    throw new TypeError('getUst1String: expected a strings array or decoded UST1 object');
  }
  if (typeof stringId !== 'number' || !Number.isInteger(stringId) || stringId < 0 || stringId > U32_MAX) {
    throw new RangeError('getUst1String: stringId must be a u32');
  }
  if (stringId === 0) return null;
  if (stringId > strings.length) {
    throw new RangeError(`getUst1String: stringId ${stringId} out of range (limit ${strings.length})`);
  }
  return strings[stringId - 1];
}

// ---------------------------------------------------------------------------
// ASV2 <-> UST1 translator
// ---------------------------------------------------------------------------

const STRING_POOL_CATEGORIES = Object.freeze([
  'resources',
  'fontFamilies',
  'keyframes',
  'properties',
  'gridLineNames',
]);

function insertPoolEntry(entry, id, text, label) {
  if (entry.byId.has(id)) {
    if (entry.byId.get(id) !== text) throw new RangeError(`${label} defines id ${id} twice`);
    return;
  }
  entry.byId.set(id, text);
  if (entry.byString.has(text)) {
    const existing = entry.byString.get(text);
    if (existing !== id) entry.ambiguous.add(text);
  } else {
    entry.byString.set(text, id);
  }
}

function normalizeStringPool(pool, category) {
  if (pool === undefined || pool === null) return null;
  const label = `stringPools.${category}`;
  const entry = { byId: new Map(), byString: new Map(), ambiguous: new Set() };
  if (Array.isArray(pool)) {
    for (let id = 1; id < pool.length; id += 1) {
      const value = pool[id];
      if (value === undefined) continue;
      if (typeof value !== 'string') {
        throw new TypeError(`${label}[${id}] must be a string, got ${describeValue(value)}`);
      }
      insertPoolEntry(entry, id, value, label);
    }
    return entry;
  }
  if (pool instanceof Map) {
    for (const [id, value] of pool) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > U32_MAX) {
        throw new RangeError(`${label} map key ${describeValue(id)} must be a 1-based u32 id`);
      }
      if (typeof value !== 'string') {
        throw new TypeError(`${label}[${id}] must be a string, got ${describeValue(value)}`);
      }
      insertPoolEntry(entry, id, value, label);
    }
    return entry;
  }
  if (isPlainRecord(pool)) {
    for (const key of Object.keys(pool)) {
      if (!/^[1-9][0-9]*$/.test(key)) {
        throw new RangeError(`${label} object key ${JSON.stringify(key)} must be a 1-based u32 id`);
      }
      const id = Number(key);
      if (id > U32_MAX) throw new RangeError(`${label} object key ${key} exceeds u32`);
      const value = pool[key];
      if (typeof value !== 'string') {
        throw new TypeError(`${label}[${key}] must be a string, got ${describeValue(value)}`);
      }
      insertPoolEntry(entry, id, value, label);
    }
    return entry;
  }
  throw new TypeError(`${label} must be an array, Map, or plain object`);
}

function buildStringPoolAccessor(pools) {
  const accessor = {};
  if (pools === undefined || pools === null) {
    for (const category of STRING_POOL_CATEGORIES) accessor[category] = null;
    return accessor;
  }
  if (!isPlainRecord(pools)) {
    throw new TypeError('options.stringPools must be a plain object');
  }
  for (const key of Object.keys(pools)) {
    if (!STRING_POOL_CATEGORIES.includes(key)) {
      throw new TypeError(`unknown stringPools category ${describeValue(key)}`);
    }
  }
  for (const category of STRING_POOL_CATEGORIES) {
    accessor[category] = normalizeStringPool(pools[category], category);
  }
  return accessor;
}

function forwardResolveString(accessor, category, id, label) {
  if (id === 0) return null;
  const pool = accessor[category];
  if (pool === null) {
    throw new RangeError(`${label}: stringPools.${category} is required for id ${id}`);
  }
  const text = pool.byId.get(id);
  if (text === undefined) {
    throw new RangeError(`${label}: stringPools.${category}[${id}] is not defined`);
  }
  return text;
}

function reverseLookupStringId(accessor, strings, category, stringId, label) {
  if (stringId === 0) return 0;
  if (stringId > strings.length) {
    throw new RangeError(`${label}: StringId ${stringId} exceeds stringCount ${strings.length}`);
  }
  const text = strings[stringId - 1];
  const pool = accessor[category];
  if (pool === null) {
    throw new RangeError(`${label}: stringPools.${category} is required for string ${JSON.stringify(text)}`);
  }
  if (pool.ambiguous.has(text)) {
    throw new RangeError(`${label}: stringPools.${category} maps ${JSON.stringify(text)} to multiple ids`);
  }
  const id = pool.byString.get(text);
  if (id === undefined) {
    throw new RangeError(`${label}: stringPools.${category} has no id for string ${JSON.stringify(text)}`);
  }
  return id;
}

function mapTrackNameIdsForward(node, intern) {
  for (let i = 0; i < node.nameIds.length; i += 1) {
    node.nameIds[i] = intern('gridLineNames', node.nameIds[i]);
  }
  if (node.min !== null && node.min !== undefined) mapTrackNameIdsForward(node.min, intern);
  if (node.max !== null && node.max !== undefined) mapTrackNameIdsForward(node.max, intern);
  if (node.fitValue !== null && node.fitValue !== undefined) mapTrackNameIdsForward(node.fitValue, intern);
  if (Array.isArray(node.tracks)) {
    for (const child of node.tracks) mapTrackNameIdsForward(child, intern);
  }
}

function mapTrackNameIdsReverse(node, lookup) {
  for (let i = 0; i < node.nameIds.length; i += 1) {
    node.nameIds[i] = lookup('gridLineNames', node.nameIds[i]);
  }
  if (node.min !== null && node.min !== undefined) mapTrackNameIdsReverse(node.min, lookup);
  if (node.max !== null && node.max !== undefined) mapTrackNameIdsReverse(node.max, lookup);
  if (node.fitValue !== null && node.fitValue !== undefined) mapTrackNameIdsReverse(node.fitValue, lookup);
  if (Array.isArray(node.tracks)) {
    for (const child of node.tracks) mapTrackNameIdsReverse(child, lookup);
  }
}

function asv2ToUst1Internal(input, options) {
  if (options !== undefined && !isPlainRecord(options)) {
    throw new TypeError('options must be a plain object');
  }
  const opts = options || {};
  let tables;
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    tables = decodeSideTablesV2(toByteView(input));
  } else if (isPlainRecord(input)) {
    const errors = collectSideTablesErrors(input);
    if (errors.length > 0) throw new RangeError(`invalid ASV2 tables: ${errors[0]}`);
    tables = input;
  } else {
    throw new TypeError('input must be ASV2 bytes (Uint8Array/ArrayBuffer) or a side-tables container');
  }
  const accessor = buildStringPoolAccessor(opts.stringPools);
  const poolStrings = [];
  const stringToId = new Map();
  const intern = (category, id) => {
    if (id === 0) return 0;
    const text = forwardResolveString(accessor, category, id, 'asv2ToUst1');
    const existing = stringToId.get(text);
    if (existing !== undefined) return existing;
    poolStrings.push(text);
    const newId = poolStrings.length;
    stringToId.set(text, newId);
    return newId;
  };
  const outTables = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const rows = tables[kind];
    const outRows = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const row = cloneSideRow(rows[i]);
      switch (kind) {
        case 'images':
          row.resourceId = intern('resources', row.resourceId);
          break;
        case 'filters':
        case 'backdropFilters':
          for (const step of row.steps) step.resourceId = intern('resources', step.resourceId);
          break;
        case 'textExtras':
          row.fontFamilyId = intern('fontFamilies', row.fontFamilyId);
          break;
        case 'animations':
          for (const entry of row.entries) {
            entry.keyframesRef = intern('keyframes', entry.keyframesRef);
            entry.propertyId = intern('properties', entry.propertyId);
          }
          break;
        case 'gridTracks': {
          for (const node of row.tracks) mapTrackNameIdsForward(node, intern);
          if (Array.isArray(row.columnTracks)) {
            for (const node of row.columnTracks) mapTrackNameIdsForward(node, intern);
          }
          if (Array.isArray(row.rowTracks)) {
            for (const node of row.rowTracks) mapTrackNameIdsForward(node, intern);
          }
          if (Array.isArray(row.autoColumns)) {
            for (const node of row.autoColumns) mapTrackNameIdsForward(node, intern);
          }
          if (Array.isArray(row.autoRows)) {
            for (const node of row.autoRows) mapTrackNameIdsForward(node, intern);
          }
          for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
            const line = row[lineKey];
            if (isPlainRecord(line) && typeof line.name === 'number') {
              line.name = intern('gridLineNames', line.name);
            }
          }
          break;
        }
        default:
          break;
      }
      outRows[i] = row;
    }
    outTables[kind] = outRows;
  }
  const styleCount = opts.styleCount === undefined ? 0 : opts.styleCount;
  return encodeUst1Internal(
    { tables: outTables, strings: poolStrings, styleCount },
    { canonical: opts.canonical === true },
  );
}

/**
 * Translate ASV2 side-table bytes or a side-tables container to UST1 bytes.
 * ASV2 numeric string ids are resolved through `options.stringPools`
 * (`resources`, `fontFamilies`, `keyframes`, `properties`, `gridLineNames`;
 * 1-based arrays / Maps / plain objects) into the self-contained UST1 pool.
 *
 * @param {Uint8Array|ArrayBuffer|object} input
 * @param {{ stringPools?: object, canonical?: boolean, styleCount?: number }} [options]
 * @returns {Uint8Array}
 */
export function asv2ToUst1(input, options) {
  try {
    return asv2ToUst1Internal(input, options);
  } catch (err) {
    throw prefixError('asv2ToUst1', err);
  }
}

function ust1ToAsv2Internal(input, options) {
  if (options !== undefined && !isPlainRecord(options)) {
    throw new TypeError('options must be a plain object');
  }
  const opts = options || {};
  let decoded;
  if (input instanceof Uint8Array || input instanceof ArrayBuffer) {
    decoded = decodeUst1BytesCached(toByteView(input));
  } else if (isPlainRecord(input) && isPlainRecord(input.tables) && Array.isArray(input.strings)) {
    for (const kind of SIDE_TABLE_KIND) {
      if (!Array.isArray(input.tables[kind])) {
        throw new TypeError(`decoded UST1 input is missing tables.${kind}`);
      }
    }
    decoded = input;
  } else {
    throw new TypeError('input must be UST1 bytes (Uint8Array/ArrayBuffer) or a decoded UST1 object');
  }
  const accessor = buildStringPoolAccessor(opts.stringPools);
  const strings = decoded.strings;
  const lookup = (category, stringId) => reverseLookupStringId(accessor, strings, category, stringId, 'ust1ToAsv2');
  const outTables = createSideTables();
  for (const kind of SIDE_TABLE_KIND) {
    const rows = decoded.tables[kind];
    const outRows = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const src = rows[i];
      if (kind === 'textExtras' && OWN.call(src, 'fontChainId')) {
        throw new RangeError(`textExtras row ${i} carries UST1 fontChainId not representable in ASV2`);
      }
      if (kind === 'textExtras' && borderColorsNonZero(src.borderColors)) {
        throw new RangeError(`textExtras row ${i} carries UST1 borderColors not representable in ASV2`);
      }
      const row = cloneSideRow(src);
      switch (kind) {
        case 'images':
          row.resourceId = lookup('resources', row.resourceId);
          break;
        case 'filters':
        case 'backdropFilters':
          for (const step of row.steps) step.resourceId = lookup('resources', step.resourceId);
          break;
        case 'textExtras':
          row.fontFamilyId = lookup('fontFamilies', row.fontFamilyId);
          break;
        case 'animations':
          for (const entry of row.entries) {
            entry.keyframesRef = lookup('keyframes', entry.keyframesRef);
            entry.propertyId = lookup('properties', entry.propertyId);
          }
          break;
        case 'gridTracks': {
          for (const node of row.tracks) mapTrackNameIdsReverse(node, lookup);
          if (Array.isArray(row.columnTracks)) {
            for (const node of row.columnTracks) mapTrackNameIdsReverse(node, lookup);
          }
          if (Array.isArray(row.rowTracks)) {
            for (const node of row.rowTracks) mapTrackNameIdsReverse(node, lookup);
          }
          if (Array.isArray(row.autoColumns)) {
            for (const node of row.autoColumns) mapTrackNameIdsReverse(node, lookup);
          }
          if (Array.isArray(row.autoRows)) {
            for (const node of row.autoRows) mapTrackNameIdsReverse(node, lookup);
          }
          for (const lineKey of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
            const line = row[lineKey];
            if (isPlainRecord(line) && typeof line.name === 'number') {
              line.name = lookup('gridLineNames', line.name);
            }
          }
          break;
        }
        default:
          break;
      }
      outRows[i] = row;
    }
    outTables[kind] = outRows;
  }
  return encodeSideTablesV2(outTables, { canonical: opts.canonical === true });
}

/**
 * Translate UST1 bytes (or a decoded UST1 object) back to ASV2 bytes.
 * Every referenced UST1 string must resolve through `options.stringPools`
 * to its ASV2 numeric id. The gridTracks extension (autoFlow, placement
 * lines, flags, autoColumns/autoRows) is representable in ASV2 and
 * round-trips; UST1-only textExtras.fontChainId is rejected fail-closed.
 *
 * @param {Uint8Array|ArrayBuffer|object} input
 * @param {{ stringPools?: object, canonical?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function ust1ToAsv2(input, options) {
  try {
    return ust1ToAsv2Internal(input, options);
  } catch (err) {
    throw prefixError('ust1ToAsv2', err);
  }
}
