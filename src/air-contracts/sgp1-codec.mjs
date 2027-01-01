/**
 * SGP1 (SVG paint extras) binary word-stream decoder and reader helpers.
 * Pure ESM, browser/WeChat safe, zero node: imports, no TextDecoder dependency.
 * Format mirrors crates/audit-style-kernel/src/svg_paint.rs (version 1, schemaRev 1).
 */

export const SGP1_MAGIC = 0x31504753;
export const SGP1_VERSION = 1;
export const SGP1_SCHEMA_REV = 1;
export const SGP1_HEADER_WORDS = 12;

export const SGP1_VK = Object.freeze({
  NONE: 0,
  COLOR: 1,
  PAINT: 2,
  OPACITY: 3,
  NUMBER: 4,
  LENGTH: 5,
  KEYWORD: 6,
  IDENT: 7,
  DASH_LIST: 8,
  URL_REF: 9,
});

export const SGP1_PAINT_KIND = Object.freeze({
  NONE: 0,
  COLOR: 1,
  URL: 2,
  CURRENT_COLOR: 3,
  CONTEXT_STROKE: 4,
});

export const SGP1_ORIGIN = Object.freeze({
  NONE: 0,
  INHERITED_ONLY: 1,
  DIRECT: 2,
  RESET_INITIAL: 3,
  RESET_INHERIT: 4,
  RESET_INHERIT_NO_ANCESTOR: 5,
  UNRESOLVED_VAR: 6,
  UNSET_INHERITED: 7,
  UNSET_NON_INHERITED: 8,
});

export const SVG_PAINT_PROP_NAMES = Object.freeze([
  'fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin',
  'stroke-miterlimit', 'fill-rule', 'clip-rule', 'stop-color', 'stop-opacity',
  'flood-color', 'flood-opacity', 'lighting-color', 'vector-effect', 'paint-order',
  'opacity', 'color', 'visibility', 'clip-path', 'mask', 'filter', 'marker-start',
  'marker-mid', 'marker-end', 'cursor', 'display', 'overflow', 'pointer-events',
  'mix-blend-mode', 'text-decoration', 'font-variant-numeric', 'shape-rendering',
  'text-rendering', 'image-rendering', 'color-interpolation', 'color-rendering',
  'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'font-size',
  'font-family', 'font-weight', 'font-style', 'letter-spacing', 'word-spacing',
  'text-anchor',
]);

export const SVG_PAINT_PROP_IDS = Object.freeze(
  SVG_PAINT_PROP_NAMES.reduce((acc, name, i) => { acc[name] = i + 1; return acc; }, Object.create(null)),
);

export class Sgp1DecodeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'Sgp1DecodeError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new Sgp1DecodeError(code, message);
}

function asciiBytesToString(bytes, start, end) {
  const len = end - start;
  if (len <= 0) return '';
  if (len <= 4096) return String.fromCharCode.apply(null, bytes.subarray(start, end));
  let out = '';
  for (let k = 0; k < len; k += 4096) {
    out += String.fromCharCode.apply(null, bytes.subarray(start + k, k + 4096 < len ? start + k + 4096 : end));
  }
  return out;
}

function charCodesToString(codes) {
  const len = codes.length;
  if (len <= 0) return '';
  if (len <= 4096) return String.fromCharCode.apply(null, codes);
  let out = '';
  for (let k = 0; k < len; k += 4096) out += String.fromCharCode.apply(null, codes.slice(k, k + 4096));
  return out;
}

function decodeUtf8Strict(bytes, start, end) {
  let i = start;
  while (i < end && bytes[i] < 0x80) i += 1;
  if (i === end) return asciiBytesToString(bytes, start, end);
  const codes = [];
  for (let k = start; k < i; k += 1) codes.push(bytes[k]);
  while (i < end) {
    const b0 = bytes[i++];
    if (b0 < 0x80) { codes.push(b0); continue; }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= end) fail('INVALID_UTF8', 'truncated 2-byte utf8');
      const b1 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80) fail('INVALID_UTF8', 'bad utf8 continuation');
      codes.push(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= end) fail('INVALID_UTF8', 'truncated 3-byte utf8');
      const b1 = bytes[i++]; const b2 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) fail('INVALID_UTF8', 'bad utf8 continuation');
      if (b0 === 0xe0 && b1 < 0xa0) fail('INVALID_UTF8', 'overlong utf8');
      if (b0 === 0xed && b1 >= 0xa0) fail('INVALID_UTF8', 'surrogate in utf8');
      codes.push(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= end) fail('INVALID_UTF8', 'truncated 4-byte utf8');
      const b1 = bytes[i++]; const b2 = bytes[i++]; const b3 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) fail('INVALID_UTF8', 'bad utf8 continuation');
      if (b0 === 0xf0 && b1 < 0x90) fail('INVALID_UTF8', 'overlong utf8');
      if (b0 === 0xf4 && b1 >= 0x90) fail('INVALID_UTF8', 'codepoint > U+10FFFF');
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const u = cp - 0x10000;
      codes.push(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
      continue;
    }
    fail('INVALID_UTF8', 'invalid utf8 leading byte');
  }
  return charCodesToString(codes);
}

export function sgp1Checksum(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const len = bytes.length;
  let hash = 0x811c9dc5;
  const headEnd = len < 40 ? len : 40;
  for (let i = 0; i < headEnd; i += 1) {
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  }
  const zeroEnd = len < 44 ? len : 44;
  for (let i = headEnd; i < zeroEnd; i += 1) {
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  for (let i = zeroEnd; i < len; i += 1) {
    hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function decodeSgp1(input) {
  const bytes = input instanceof Uint8Array
    ? input
    : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
  if (!bytes) fail('INVALID_INPUT', 'decodeSgp1 expects Uint8Array or ArrayBuffer');
  if (bytes.byteLength < SGP1_HEADER_WORDS * 4) fail('TRUNCATED_HEADER', 'SGP1 stream shorter than 48-byte header');
  if (bytes.byteLength % 4 !== 0) fail('UNALIGNED_LENGTH', 'SGP1 byte length is not a multiple of 4');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalWords = bytes.byteLength / 4;
  const u32 = (w) => {
    if (w < 0 || w >= totalWords) fail('WORD_OUT_OF_BOUNDS', 'u32 word index ' + w + ' outside stream');
    return dv.getUint32(w * 4, true);
  };
  const f32 = (w) => {
    if (w < 0 || w >= totalWords) fail('WORD_OUT_OF_BOUNDS', 'f32 word index ' + w + ' outside stream');
    return dv.getFloat32(w * 4, true);
  };

  if (u32(0) !== SGP1_MAGIC) fail('BAD_MAGIC', 'bad SGP1 magic');
  if (u32(1) !== SGP1_VERSION) fail('BAD_VERSION', 'unsupported SGP1 version ' + u32(1));
  if (u32(2) !== SGP1_SCHEMA_REV) fail('BAD_SCHEMA_REV', 'unsupported SGP1 schemaRev ' + u32(2));
  const nodeCount = u32(3);
  const flags = u32(4);
  const declaredTotalWords = u32(5);
  const rowDirOffsetWords = u32(6);
  const poolOffsetWords = u32(7);
  const stringCount = u32(8);
  const poolWordCount = u32(9);
  const expectedChecksum = u32(10);
  if (u32(11) !== 0) fail('HEADER_RESERVED', 'header word 11 reserved must be zero');
  if (declaredTotalWords !== totalWords) fail('TOTAL_WORDS_MISMATCH', 'header totalWords ' + declaredTotalWords + ' != actual ' + totalWords);
  if (rowDirOffsetWords !== SGP1_HEADER_WORDS) fail('BAD_ROW_DIR_OFFSET', 'rowDirOffsetWords must be 12');
  const rowDirEndWords = SGP1_HEADER_WORDS + nodeCount * 2;
  if (!Number.isSafeInteger(rowDirEndWords) || rowDirEndWords > poolOffsetWords) fail('ROW_DIR_EXTENT', 'row dir exceeds string pool offset');
  if (poolOffsetWords + poolWordCount !== totalWords) fail('POOL_EXTENT', 'string pool extent mismatch');

  const actualChecksum = sgp1Checksum(bytes);
  if (actualChecksum !== expectedChecksum) fail('CHECKSUM_MISMATCH', 'SGP1 checksum mismatch');

  const byteAreaWordStart = poolOffsetWords + stringCount + 1;
  const byteAreaStart = byteAreaWordStart * 4;
  const poolEndByte = (poolOffsetWords + poolWordCount) * 4;
  const byteAreaLen = poolEndByte - byteAreaStart;
  if (byteAreaStart > poolEndByte) fail('POOL_OFFSETS_EXTENT', 'string pool offset table exceeds pool size');

  const offsets = new Uint32Array(stringCount + 1);
  for (let i = 0; i <= stringCount; i += 1) offsets[i] = u32(poolOffsetWords + i);
  if (offsets[0] !== 0) fail('STRING_POOL_BASE', 'string pool offsets[0] must be 0');
  for (let i = 0; i < stringCount; i += 1) {
    if (offsets[i] > offsets[i + 1]) fail('STRING_POOL_ORDER', 'string pool offsets not monotonic');
  }
  if (offsets[stringCount] > byteAreaLen) fail('STRING_POOL_EXTENT', 'last string offset beyond byte area');

  const strings = new Array(stringCount);
  for (let i = 0; i < stringCount; i += 1) {
    strings[i] = decodeUtf8Strict(bytes, byteAreaStart + offsets[i], byteAreaStart + offsets[i + 1]);
  }

  const rows = new Array(nodeCount);
  for (let n = 0; n < nodeCount; n += 1) {
    const dirWord = SGP1_HEADER_WORDS + n * 2;
    const rowOffset = u32(dirWord);
    const rowLen = u32(dirWord + 1);
    if (rowLen === 0) {
      if (rowOffset !== 0) fail('EMPTY_ROW_OFFSET', 'empty row must have zero rowOffset');
      rows[n] = [];
      continue;
    }
    if (rowOffset < rowDirEndWords || rowOffset + rowLen > poolOffsetWords || rowLen < 3) {
      fail('ROW_BOUNDS', 'row ' + n + ' outside row area');
    }
    const rowEnd = rowOffset + rowLen;
    const entryCount = u32(rowOffset);
    if (u32(rowOffset + 1) !== 0) fail('ROW_FLAGS', 'row flags must be 0');
    if (u32(rowOffset + 2) !== 0) fail('ROW_RESERVED', 'row reserved must be 0');
    let cursor = rowOffset + 3;
    const entries = [];
    for (let e = 0; e < entryCount; e += 1) {
      if (cursor + 2 > rowEnd) fail('ENTRY_HEADER_BOUNDS', 'entry header past row end');
      const word0 = u32(cursor);
      const word1 = u32(cursor + 1);
      cursor += 2;
      const propId = word0 & 0xffff;
      const origin = (word0 >>> 16) & 0xff;
      const valueKind = (word0 >>> 24) & 0xff;
      if (propId < 1 || propId > SVG_PAINT_PROP_NAMES.length) fail('BAD_PROP_ID', 'propId ' + propId + ' out of range 1..50');
      if (origin < 1 || origin > 8) fail('BAD_ORIGIN', 'origin ' + origin + ' out of range 1..8');
      if (valueKind > 9) fail('BAD_VALUE_KIND', 'valueKind ' + valueKind + ' unknown');
      const important = (word1 & 1) !== 0;
      const aux = (word1 >>> 8) & 0xff;
      let value = null;
      let valueId;
      switch (valueKind) {
        case SGP1_VK.NONE:
          value = null;
          break;
        case SGP1_VK.COLOR:
          if (cursor + 4 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          value = [f32(cursor), f32(cursor + 1), f32(cursor + 2), f32(cursor + 3)];
          cursor += 4;
          break;
        case SGP1_VK.PAINT: {
          if (cursor + 5 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          const color = [f32(cursor), f32(cursor + 1), f32(cursor + 2), f32(cursor + 3)];
          const urlId = u32(cursor + 4);
          cursor += 5;
          if (urlId > stringCount) fail('BAD_STRING_ID', 'PAINT url StringId ' + urlId + ' exceeds stringCount');
          value = { color, urlId, url: urlId > 0 ? strings[urlId - 1] : null };
          break;
        }
        case SGP1_VK.OPACITY:
        case SGP1_VK.NUMBER:
          if (cursor + 1 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          value = f32(cursor);
          cursor += 1;
          break;
        case SGP1_VK.LENGTH:
          if (cursor + 3 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          value = { unit: u32(cursor), value: f32(cursor + 1), pxTerm: f32(cursor + 2) };
          cursor += 3;
          break;
        case SGP1_VK.KEYWORD:
          if (cursor + 1 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          value = u32(cursor);
          cursor += 1;
          break;
        case SGP1_VK.IDENT: {
          if (cursor + 1 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          const id = u32(cursor);
          cursor += 1;
          if (id > stringCount) fail('BAD_STRING_ID', 'IDENT StringId ' + id + ' exceeds stringCount');
          value = id > 0 ? strings[id - 1] : null;
          valueId = id;
          break;
        }
        case SGP1_VK.DASH_LIST: {
          if (cursor + 1 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          const count = u32(cursor);
          cursor += 1;
          if (cursor + count * 2 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          const list = new Array(count);
          for (let d = 0; d < count; d += 1) {
            list[d] = [f32(cursor), u32(cursor + 1)];
            cursor += 2;
          }
          value = list;
          break;
        }
        case SGP1_VK.URL_REF: {
          if (cursor + 1 > rowEnd) fail('VALUE_BOUNDS', 'entry value words past row end');
          const id = u32(cursor);
          cursor += 1;
          if (id > stringCount) fail('BAD_STRING_ID', 'URL_REF StringId ' + id + ' exceeds stringCount');
          value = id > 0 ? strings[id - 1] : null;
          valueId = id;
          break;
        }
        default:
          fail('BAD_VALUE_KIND', 'unhandled valueKind ' + valueKind);
      }
      const entry = {
        propId,
        propName: SVG_PAINT_PROP_NAMES[propId - 1],
        origin,
        valueKind,
        important,
        paintKind: valueKind === SGP1_VK.PAINT ? aux : 0,
        value,
      };
      if (valueId !== undefined) entry.valueId = valueId;
      entries.push(entry);
    }
    if (cursor !== rowEnd) fail('ROW_TRAILING_WORDS', 'row ' + n + ' has trailing words');
    rows[n] = entries;
  }

  return {
    version: SGP1_VERSION,
    schemaRev: SGP1_SCHEMA_REV,
    flags,
    canonical: (flags & 1) !== 0,
    nodeCount,
    strings,
    rows,
  };
}

export function resolveSgp1PropId(prop) {
  if (typeof prop === 'number' && Number.isInteger(prop)) {
    return prop >= 1 && prop <= SVG_PAINT_PROP_NAMES.length ? prop : null;
  }
  if (typeof prop === 'string') {
    const id = SVG_PAINT_PROP_IDS[prop];
    return id === undefined ? null : id;
  }
  return null;
}

export function getSgp1Entries(decoded, nodeIndex, prop) {
  if (!decoded || !Array.isArray(decoded.rows)) return [];
  if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= decoded.rows.length) return [];
  const row = decoded.rows[nodeIndex];
  if (!Array.isArray(row) || row.length === 0) return [];
  const pid = resolveSgp1PropId(prop);
  if (pid === null) return [];
  const out = [];
  for (let i = 0; i < row.length; i += 1) if (row[i].propId === pid) out.push(row[i]);
  return out;
}

export function readSessionSgp1Bytes(exportsObj, memory, sessionHandle) {
  if (!exportsObj || typeof exportsObj.air_style_svg_paint_abi_version !== 'function'
    || typeof exportsObj.air_style_svg_paint_ptr !== 'function'
    || typeof exportsObj.air_style_svg_paint_len !== 'function') {
    fail('MISSING_EXPORTS', 'core exports missing air_style_svg_paint_* functions');
  }
  if ((exportsObj.air_style_svg_paint_abi_version() >>> 0) !== 1) fail('ABI_MISMATCH', 'unsupported SGP1 ABI version');
  const len = exportsObj.air_style_svg_paint_len(sessionHandle) >>> 0;
  if (len === 0) return null;
  const ptr = exportsObj.air_style_svg_paint_ptr(sessionHandle) >>> 0;
  if (ptr === 0) fail('NULL_POINTER', 'air_style_svg_paint_ptr returned 0 with non-zero len ' + len);
  const buffer = memory && memory.buffer;
  if (!buffer || ptr + len > buffer.byteLength) fail('MEMORY_RANGE', 'SGP1 pointer range outside wasm linear memory');
  return new Uint8Array(buffer, ptr, len).slice();
}

export function readSessionSgp1(exportsObj, memory, sessionHandle) {
  const bytes = readSessionSgp1Bytes(exportsObj, memory, sessionHandle);
  return bytes === null ? null : decodeSgp1(bytes);
}

const SGP1_UNIT_SUFFIX = Object.freeze({ 2: '%', 3: 'em', 4: 'rem', 5: 'vw', 6: 'vh', 9: 'ch' });
function sgp1FmtNum(v) { if (typeof v !== 'number' || !Number.isFinite(v)) return '0'; return String(Math.round(v * 1e6) / 1e6); }
export function sgp1ColorToCss(color) {
  if (!Array.isArray(color) || color.length < 4) return '#000000';
  const cl = (x) => Math.max(0, Math.min(255, Math.round(x)));
  const r = cl(color[0] * 255), g = cl(color[1] * 255), b = cl(color[2] * 255);
  const a = Math.max(0, Math.min(1, Number(color[3])));
  if (a >= 0.999) return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + sgp1FmtNum(a) + ')';
}
const SGP1_BASIC_NAMED = Object.freeze({
  '#008000': 'green', '#ff0000': 'red', '#0000ff': 'blue', '#000000': 'black',
  '#ffffff': 'white', '#ffff00': 'yellow', '#00ffff': 'aqua', '#ff00ff': 'fuchsia',
  '#808080': 'gray', '#c0c0c0': 'silver', '#800000': 'maroon', '#808000': 'olive',
  '#800080': 'purple', '#008080': 'teal', '#000080': 'navy',
});
function sgp1PaintColorCss(color) {
  return sgp1ColorToCss(color);
}
function sgp1UnitNumCss(unit, v) { if (unit === 1 || unit === 0 || unit === undefined) return sgp1FmtNum(v); const suf = SGP1_UNIT_SUFFIX[unit]; return suf ? sgp1FmtNum(v) + suf : (unit === 7 ? 'auto' : sgp1FmtNum(v)); }
const SGP1_KW = {
  8: ["butt", "round", "square"],
  9: ["miter", "miter-clip", "round", "bevel", "arcs"],
  11: ["nonzero", "evenodd"], 12: ["nonzero", "evenodd"],
  18: ["none", "non-scaling-stroke", "non-scaling-size", "non-rotation", "fixed-position"],
  19: ["normal"],
  22: ["visible", "hidden", "collapse"],
  30: ["none", "inline", "block", "inline-block", "flex", "inline-flex", "grid", "inline-grid", "contents", "table", "list-item"],
  31: ["visible", "hidden", "scroll", "auto", "clip"],
  32: ["auto", "none", "visiblepainted", "visiblefill", "visiblestroke", "visible", "painted", "fill", "stroke", "all"],
  33: ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"],
  34: ["none"],
  35: ["normal", "ordinal", "slashed-zero", "lining-nums", "oldstyle-nums", "proportional-nums", "tabular-nums", "diagonal-fractions", "stacked-fractions"],
  36: ["auto", "optimizespeed", "crispedges", "geometricprecision"],
  37: ["auto", "optimizespeed", "optimizelegibility", "geometricprecision"],
  38: ["auto", "optimizespeed", "optimizequality", "smooth", "high-quality", "pixelated", "crisp-edges"],
  39: ["auto", "srgb", "linearrgb"],
  40: ["auto", "optimizespeed", "optimizequality"],
  41: ["auto", "text-bottom", "alphabetic", "ideographic", "middle", "central", "mathematical", "text-top", "hanging"],
  42: ["auto", "baseline", "before-edge", "text-before-edge", "middle", "central", "after-edge", "text-after-edge", "ideographic", "alphabetic", "mathematical", "hanging"],
  43: ["baseline"],
  46: ["normal", "bold", "bolder", "lighter"],
  47: ["normal", "italic", "oblique"],
  50: ["start", "middle", "end"],
};
export const SGP1_KEYWORD_LISTS = SGP1_KW;
export function sgp1EntryToCss(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const k = entry.valueKind;
  const v = entry.value;
  switch (k) {
    case SGP1_VK.COLOR: return sgp1ColorToCss(v);
    case SGP1_VK.PAINT: {
      const pk = entry.paintKind;
      if (pk === SGP1_PAINT_KIND.NONE) return 'none';
      if (pk === SGP1_PAINT_KIND.URL) return v && typeof v.url === 'string' && v.url.startsWith('#') ? 'url(' + v.url + ')' : sgp1PaintColorCss(v && v.color);
      if (pk === SGP1_PAINT_KIND.CURRENT_COLOR) return 'currentColor';
      if (pk === SGP1_PAINT_KIND.CONTEXT_STROKE) return 'context-stroke';
      return sgp1PaintColorCss(v && v.color);
    }
    case SGP1_VK.OPACITY:
    case SGP1_VK.NUMBER: return sgp1FmtNum(v);
    case SGP1_VK.LENGTH: return v && typeof v === 'object' ? sgp1UnitNumCss(v.unit, v.value) : null;
    case SGP1_VK.KEYWORD: {
      const list = SGP1_KW[entry.propId];
      return list && Number.isInteger(v) && v >= 1 && v <= list.length ? list[v - 1] : null;
    }
    case SGP1_VK.IDENT: return typeof v === 'string' ? v : null;
    case SGP1_VK.DASH_LIST: return Array.isArray(v) ? v.map((p) => Array.isArray(p) ? sgp1UnitNumCss(p[1], p[0]) : '0').join(' ') : null;
    case SGP1_VK.URL_REF: {
      if (typeof v !== 'string' || v.length === 0) return null;
      if (v === 'none' || v.startsWith('url(')) return v;
      return v.startsWith('#') ? 'url(' + v + ')' : v;
    }
    default: return null;
  }
}
