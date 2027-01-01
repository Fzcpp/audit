/**
 * Production SVG1 snapshot packer (host side of the unified core `air_svg_*`
 * namespace).
 *
 * JS only packs inputs: it walks an `<svg>` vnode tree, copies authored
 * attributes / already-resolved presentation style values / custom-property
 * scope into the SVG1 word stream (`SVG1` header + node/attr/style/custom
 * rows + deduplicated UTF-8 string pool), and lets the Rust kernel decide
 * canonical casing, sanitization, currentColor baking, paint splitting,
 * `<style>` rewriting and viewport transform baking. No serialization,
 * sanitization or CSS parsing happens here.
 *
 * Option validation mirrors `serializeSvgNode`'s pre-flight errors exactly
 * (same TypeError/RangeError messages for root, options, width/height,
 * resolveStyle, customProps and the structural color checks); option value
 * domain checks (unsafe/var colors) are left to the kernel and mapped by the
 * adapter. `resolveStyle` sources are packed as resolved values:
 *   - function(node) / Map-or-{get}(node) values (plain object or Map);
 *   - a resolver object with `resolveNode(node)` (e.g. the boot resolver
 *     bridge): the returned StyleRecord contributes color, opacity, display,
 *     visibility, pointer-events, font-size, letter-spacing, font-weight,
 *     text-decoration and mix-blend-mode (plus the textExtras side-record
 *     font-family / font-style / font-variant-numeric fields when the
 *     resolver exposes kernel side tables), and a plain object/Map
 *     contributes its presentation props; the host resolver cache entry's
 *     `effective` presentation map + `rawCustom` are copied as resolved
 *     style/custom rows. Cascade resets / direct-cascade provenance flags are
 *     not representable in SVG1 (see the kernel README); the host's
 *     already-resolved values are used verbatim.
 *
 * Pure JS, browser/wx safe: zero node: builtins, zero host globals, no
 * dynamic code, LF endings. UTF-8 encode/decode is implemented locally (no
 * TextEncoder/TextDecoder dependency).
 */

import {
  CUSTOM_PROP_NAME_RE,
  MAX_DEPTH,
  PRESENTATION_CAMEL_NAMES,
  PRESENTATION_PLUS_EXTRA_PROPS,
  DROP_TAGS,
  attrEntries,
  childrenOf,
  clamp01,
  fmtDim,
  fmtNum,
  isCurrentColorValue,
  isStyleRecord,
  parseOpacityValue,
  resolveElementTag,
  customScopeFor,
  safeGet,
  tagLowerOf,
  textDataOf,
} from './svg-query.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_ENUM, STYLE_V2_KIND, STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG, STYLE_V2_REV2_WORD, STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { VISIBILITY, POINTER_EVENTS } from '../air-contracts/style-contract.mjs';
import { STYLE_V2_PAINT_WORD } from '../air-contracts/style-side-tables-core.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
} from '../air-contracts/style-side-tables-core.mjs';

export const SVG1_MAGIC = 0x31475653; // "SVG1" little-endian
export const SVG1_VERSION = 1;
export const SVG1_HEADER_WORDS = 20;
export const SVG1_NODE_STRIDE = 16;
export const SVG1_ATTR_STRIDE = 3;
export const SVG1_STYLE_STRIDE = 3;
export const SVG1_CUSTOM_STRIDE = 2;
export const SVG1_MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const SVG1_MAX_DEPTH = MAX_DEPTH;

export const SVG1_DIM_RE = /^(\d+\.?\d*|\.\d+)(px|%)?$/;

const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_FRAGMENT = 11;
const NODE_TYPE_DOCUMENT = 9;
const FLAG_WIDTH_OVERRIDE = 1 << 0;
const FLAG_HEIGHT_OVERRIDE = 1 << 1;
const FLAG_COLOR = 1 << 2;
const FLAG_OVERRIDE_COLOR = 1 << 3;

const SURROGATE_ERROR = 'serializeSvgNode: text or attribute contains an unpaired UTF-16 surrogate';

/**
 * Normalize a `width`/`height` option exactly like the JS oracle pre-flight:
 * numbers become `fmtDim` strings, strings must be valid lengths, anything
 * else throws TypeError. Returns null for null/undefined.
 */
export function normalizeDimOption(value, name) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`serializeSvgNode: ${name} must be a positive number, got ${String(value)}`);
    }
    return fmtDim(value);
  }
  if (typeof value === 'string') {
    const t = value.trim();
    if (!SVG1_DIM_RE.test(t)) {
      throw new TypeError(`serializeSvgNode: invalid ${name} value ${JSON.stringify(value)}`);
    }
    return t;
  }
  throw new TypeError(`serializeSvgNode: ${name} must be a number or string`);
}

/**
 * Encode a JS string as UTF-8 (strict: unpaired UTF-16 surrogates throw the
 * same TypeError the oracle raises for text/attribute values).
 */
export function encodeUtf8(str) {
  const s = String(str);
  const out = [];
  for (let i = 0; i < s.length; i += 1) {
    let code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError(SURROGATE_ERROR);
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new TypeError(SURROGATE_ERROR);
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/**
 * Strictly decode UTF-8 bytes into a JS string. Rejects overlong encodings,
 * surrogate code points, out-of-range code points, truncated sequences and
 * stray continuation bytes (the adapter turns a throw into a typed
 * malformed-output error). Pure JS: no TextDecoder dependency.
 */
export function decodeUtf8Strict(bytes) {
  const units = [];
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const b0 = bytes[i];
    let cp;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) throw new RangeError('invalid UTF-8 continuation');
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 === 0xe0) {
      if (i + 2 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if (b1 < 0xa0 || b1 > 0xbf || (b2 & 0xc0) !== 0x80) throw new RangeError('invalid UTF-8 sequence');
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if ((b0 >= 0xe1 && b0 <= 0xec) || b0 === 0xee || b0 === 0xef) {
      if (i + 2 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new RangeError('invalid UTF-8 sequence');
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 === 0xed) {
      if (i + 2 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if (b1 < 0x80 || b1 > 0x9f || (b2 & 0xc0) !== 0x80) throw new RangeError('invalid UTF-8 sequence');
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 === 0xf0) {
      if (i + 3 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (b1 < 0x90 || b1 > 0xbf || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError('invalid UTF-8 sequence');
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else if (b0 >= 0xf1 && b0 <= 0xf3) {
      if (i + 3 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError('invalid UTF-8 sequence');
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else if (b0 === 0xf4) {
      if (i + 3 >= len) throw new RangeError('truncated UTF-8 sequence');
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (b1 < 0x80 || b1 > 0x8f || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new RangeError('invalid UTF-8 sequence');
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else {
      throw new RangeError('invalid UTF-8 lead byte');
    }
    if (cp >= 0x10000) {
      const v = cp - 0x10000;
      units.push(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    } else {
      units.push(cp);
    }
  }
  let out = '';
  const CHUNK = 4096;
  for (let start = 0; start < units.length; start += CHUNK) {
    out += String.fromCharCode.apply(null, units.slice(start, start + CHUNK));
  }
  return out;
}

// StyleRecord v2 (128-word) paint words (STYLE_V2_PAINT_WORD in
// style-side-tables-core.mjs; emitted by the Rust style kernel): color RGBA
// payload at words 93..96. Opacity is the layout scalar slot (words 83 kind /
// 84 f32 bits, STYLE_V2_WORD in style-record-v2.mjs).
const V2_PAINT_COLOR_R = 93;
const V2_PAINT_COLOR_G = 94;
const V2_PAINT_COLOR_B = 95;
const V2_PAINT_COLOR_A = 96;

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

function readV2F32(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  return V2_F32_SCRATCH[0];
}

function styleWordLengthOf(raw) {
  try {
    if (raw instanceof ArrayBuffer) return Math.floor(raw.byteLength / 4);
    if (ArrayBuffer.isView(raw)) {
      return typeof raw.length === 'number' ? raw.length : Math.floor(raw.byteLength / 4);
    }
    if (raw && typeof raw === 'object' && raw.u32 && typeof raw.u32.length === 'number') {
      return raw.u32.length;
    }
  } catch { return 0; }
  return 0;
}

function isV2StyleRecord(raw) {
  return !!raw && typeof raw === 'object'
    && styleWordLengthOf(raw) >= STYLE_RECORD_V2_STRIDE_WORDS;
}

// M492 (S6-5d): true only for a StyleRecord value — a 128-word v2 row or a
// legacy 80-word v1 record (wrapper `{buffer,f32,u32}`, ArrayBuffer or typed
// array). Plain objects, Maps and arrays are resolved-style values and pass
// straight to normalizeResolvedPlain.
function isStyleRecordValue(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (raw instanceof Map || Array.isArray(raw)) return false;
  if (isV2StyleRecord(raw)) return true;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return true;
  return raw.buffer instanceof ArrayBuffer && Boolean(raw.f32) && Boolean(raw.u32);
}

function v2WordsOf(raw) {
  try {
    if (raw instanceof ArrayBuffer) {
      if (raw.byteLength < STYLE_RECORD_V2_STRIDE_WORDS * 4) return null;
      return new Uint32Array(raw, 0, STYLE_RECORD_V2_STRIDE_WORDS);
    }
    if (ArrayBuffer.isView(raw)) {
      if (raw instanceof Uint32Array) {
        return raw.length >= STYLE_RECORD_V2_STRIDE_WORDS
          ? raw.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS) : null;
      }
      if (raw.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
        return new Uint32Array(raw.buffer, raw.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
      }
      return null;
    }
    if (raw && typeof raw === 'object' && raw.u32 && typeof raw.u32.length === 'number'
      && raw.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
      return raw.u32;
    }
  } catch { return null; }
  return null;
}

// Mirrors svg-query formatRecordColor for the v2 paint color words.
function formatV2RecordColor(words) {
  const chan = (word) => {
    const v = readV2F32(words, word);
    return Number.isFinite(v) ? Math.round(clamp01(v) * 255) : 0;
  };
  const r = chan(V2_PAINT_COLOR_R);
  const g = chan(V2_PAINT_COLOR_G);
  const b = chan(V2_PAINT_COLOR_B);
  let a = readV2F32(words, V2_PAINT_COLOR_A);
  a = Number.isFinite(a) ? clamp01(a) : 1;
  if (a >= 0.9995) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
}

// ES2018-safe Map -> plain object copy (the ES2019 fromEntries builtin is
// forbidden in runtime sources).
function mapToPlainObject(map) {
  const out = {};
  for (const entry of map) {
    out[entry[0]] = entry[1];
  }
  return out;
}

// M241: same v2 word lift as svg-query normalizeResolved — display word 1,
// visibility paint word 87, pointer-events word 88, font-size words 75/76,
// letter-spacing word 105, font-weight word 106 and the rev2 word-126 flags
// (mix-blend-mode bits 0..4, text-decoration bits 7..8). Defaults emit
// nothing (the standalone viewer's initial value already matches the
// kernel's computed value). Keyword tables derive from the style-contract
// and style-record-v2 enums so the decoder cannot drift from the kernel's
// wire codes.
function maxEnumCode(table) {
  let max = 0;
  for (const key of Object.keys(table)) {
    const value = table[key];
    if (Number.isInteger(value) && value > max) max = value;
  }
  return max;
}
function keywordByCodeTable(table, max) {
  const out = new Array(max + 1).fill('');
  for (const key of Object.keys(table)) {
    const code = table[key];
    if (Number.isInteger(code) && code >= 0 && code <= max) out[code] = key.toLowerCase();
  }
  return Object.freeze(out);
}
const V2_DISPLAY_KEYWORD_BY_CODE = keywordByCodeTable(
  STYLE_V2_ENUM.display, maxEnumCode(STYLE_V2_ENUM.display),
);
const V2_VISIBILITY_KEYWORD_BY_CODE = keywordByCodeTable(
  VISIBILITY, maxEnumCode(VISIBILITY),
);
const V2_POINTER_EVENTS_KEYWORD_BY_CODE = keywordByCodeTable(
  POINTER_EVENTS, maxEnumCode(POINTER_EVENTS),
);
const V2_BLEND_KEYWORD_BY_CODE = keywordByCodeTable(
  STYLE_V2_REV2_BLEND, maxEnumCode(STYLE_V2_REV2_BLEND),
);
const V2_FONT_STYLE_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_FONT_STYLE.normal]: 'normal',
  [SIDE_V2_FONT_STYLE.italic]: 'italic',
  [SIDE_V2_FONT_STYLE.oblique]: 'oblique',
});
const V2_FONT_VARIANT_NUMERIC_BITS = Object.freeze([
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums, 'lining-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums, 'oldstyle-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums, 'proportional-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions, 'diagonal-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions, 'stacked-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal, 'ordinal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero, 'slashed-zero'],
]);
const V2_LIFTED_INHERITED_PROPS = Object.freeze([
  'visibility', 'pointer-events', 'font-size', 'letter-spacing', 'font-weight',
  'font-family', 'font-style', 'font-variant-numeric',
]);
const V2_FONT_SIZE_DEFAULT_PX = 16;
const V2_FONT_WEIGHT_DEFAULT = 400;

// M241: same textExtras side-record lift as svg-query normalizeResolved.
// Reads only kernel-emitted fields: the interned font-family string pool
// entry, the font-style enum code and the font-variant-numeric bit mask.
function v2SideRecordFieldsOf(words, tables) {
  if (!words || !tables || typeof tables !== 'object') return null;
  const extrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  if (extrasId === 0) return null;
  const extrasRows = tables.textExtras;
  if (!Array.isArray(extrasRows)) return null;
  const extras = extrasRows[extrasId - 1];
  if (!extras || typeof extras !== 'object') return null;
  const out = {};
  const familyId = extras.fontFamilyId;
  if (Number.isInteger(familyId) && familyId > 0) {
    const pool = tables.fontFamilies;
    if (Array.isArray(pool)) {
      const family = pool[familyId - 1];
      if (typeof family === 'string' && family !== '') out['font-family'] = family;
    }
  }
  const fontStyle = V2_FONT_STYLE_KEYWORD_BY_CODE[extras.fontStyle >>> 0];
  if (fontStyle === 'italic' || fontStyle === 'oblique') out['font-style'] = fontStyle;
  const numericMask = extras.fontVariantNumericMask >>> 0;
  if ((numericMask & ~SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal) !== 0) {
    const keywords = [];
    for (const [bit, keyword] of V2_FONT_VARIANT_NUMERIC_BITS) {
      if ((numericMask & bit) !== 0) keywords.push(keyword);
    }
    if (keywords.length > 0) out['font-variant-numeric'] = keywords.join(' ');
  }
  return Object.keys(out).length > 0 ? out : null;
}

function liftV2RecordProps(words, props) {
  const displayCode = words[STYLE_V2_WORD.DISPLAY] >>> 0;
  const display = displayCode < V2_DISPLAY_KEYWORD_BY_CODE.length
    ? V2_DISPLAY_KEYWORD_BY_CODE[displayCode] : '';
  if (display === 'none') props.push(['display', 'none']);
  const visibilityCode = words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
  const visibility = visibilityCode < V2_VISIBILITY_KEYWORD_BY_CODE.length
    ? V2_VISIBILITY_KEYWORD_BY_CODE[visibilityCode] : '';
  if (visibility === 'hidden' || visibility === 'collapse') props.push(['visibility', visibility]);
  const pointerEventsCode = words[STYLE_V2_PAINT_WORD.POINTER_EVENTS] >>> 0;
  const pointerEvents = pointerEventsCode < V2_POINTER_EVENTS_KEYWORD_BY_CODE.length
    ? V2_POINTER_EVENTS_KEYWORD_BY_CODE[pointerEventsCode] : '';
  if (pointerEvents === 'none') props.push(['pointer-events', 'none']);
  if ((words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
    const fontSize = readV2F32(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
    if (Number.isFinite(fontSize) && fontSize > 0 && Math.abs(fontSize - V2_FONT_SIZE_DEFAULT_PX) > 1e-6) {
      props.push(['font-size', `${fmtNum(fontSize)}px`]);
    }
  }
  const letterSpacing = readV2F32(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
  if (Number.isFinite(letterSpacing) && letterSpacing !== 0) {
    props.push(['letter-spacing', `${fmtNum(letterSpacing)}px`]);
  }
  const fontWeight = readV2F32(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
  if (Number.isFinite(fontWeight) && fontWeight !== V2_FONT_WEIGHT_DEFAULT) {
    props.push(['font-weight', fmtNum(fontWeight)]);
  }
  const flags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  const decorationBits = (flags >>> STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT)
    & STYLE_V2_REV2_FLAG.TEXT_DECORATION_MASK;
  if (decorationBits !== 0) {
    const decoration = [];
    if ((decorationBits & 1) !== 0) decoration.push('underline');
    if ((decorationBits & 2) !== 0) decoration.push('line-through');
    props.push(['text-decoration', decoration.join(' ')]);
  }
  const blendCode = (flags >>> STYLE_V2_REV2_FLAG.MIX_BLEND_SHIFT)
    & STYLE_V2_REV2_FLAG.MIX_BLEND_MASK;
  if (blendCode > 0 && blendCode < V2_BLEND_KEYWORD_BY_CODE.length) {
    props.push(['mix-blend-mode', V2_BLEND_KEYWORD_BY_CODE[blendCode]]);
  }
}

function v2LiftedFieldsOf(row, sideTables) {
  const words = v2WordsOf(row);
  if (words === null) return null;
  const props = [];
  liftV2RecordProps(words, props);
  if (sideTables !== null && sideTables !== undefined) {
    const side = v2SideRecordFieldsOf(words, sideTables);
    if (side !== null) {
      for (const [prop, value] of Object.entries(side)) props.push([prop, value]);
    }
  }
  const fields = {};
  for (const [prop, value] of props) fields[prop] = value;
  fields.visibility = v2WordsVisibilityOf(words);
  return fields;
}

function v2WordsVisibilityOf(words) {
  const code = words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
  return code < V2_VISIBILITY_KEYWORD_BY_CODE.length ? V2_VISIBILITY_KEYWORD_BY_CODE[code] : '';
}

// M241: which lifted inheritable props equal the parent's computed value
// (inherited-only, so an authored presentation attribute outranks them).
function v2InheritedOnlyProps(node, resolveStyle, recordInput, sideTables) {
  if (typeof resolveStyle.getStyleRecordV2 !== 'function') return null;
  const ownFields = v2LiftedFieldsOf(recordInput, sideTables);
  if (ownFields === null) return null;
  let parent = null;
  try {
    parent = safeGet(node, 'parentNode');
  } catch {
    parent = null;
  }
  if (!parent || typeof parent !== 'object') return null;
  let parentFields = null;
  try {
    parentFields = v2LiftedFieldsOf(resolveStyle.getStyleRecordV2(parent), sideTables);
  } catch {
    parentFields = null;
  }
  if (parentFields === null) return null;
  const inheritedOnly = [];
  for (const prop of V2_LIFTED_INHERITED_PROPS) {
    if (ownFields[prop] === undefined) continue;
    if (parentFields[prop] === ownFields[prop]) inheritedOnly.push(prop);
  }
  return inheritedOnly;
}

function normalizeResolvedPlain(raw) {
  if (raw === null || raw === undefined) return null;
  // M492 (S6-5d): v2 rows are the sole record source. A legacy 80-word v1
  // record (or any other record-shaped buffer/view) has no v2 row and is
  // never slot-read; it yields the documented non-v1 default (no props).
  if (isV2StyleRecord(raw)) {
    const words = v2WordsOf(raw);
    if (words) {
      const color = formatV2RecordColor(words);
      let op = 1;
      if ((words[STYLE_V2_WORD.OPACITY_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
        const v = readV2F32(words, STYLE_V2_WORD.OPACITY_VALUE);
        if (typeof v === 'number' && Number.isFinite(v)) op = clamp01(v);
      }
      const props = [['color', color], ['opacity', fmtNum(op)]];
      liftV2RecordProps(words, props);
      return { record: true, recordOpacityCascade: false, direct: null, props, custom: [], inheritedOnly: null };
    }
  }
  if (isStyleRecord(raw) || raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return null;
  const source = raw instanceof Map ? mapToPlainObject(raw) : raw;
  if (!source || typeof source !== 'object') return null;
  const props = [];
  for (let pi = 0; pi < PRESENTATION_PLUS_EXTRA_PROPS.length; pi += 1) {
    const prop = PRESENTATION_PLUS_EXTRA_PROPS[pi];
    let v = source[prop];
    if (v === null || v === undefined) v = source[PRESENTATION_CAMEL_NAMES[pi]];
    if (v === null || v === undefined) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) props.push([prop, String(v)]);
    } else if (typeof v === 'string') {
      const t = v.trim();
      if (t) props.push([prop, t]);
    }
  }
  const custom = [];
  for (const key of Object.keys(source)) {
    if (key.startsWith('--') && CUSTOM_PROP_NAME_RE.test(key) && typeof source[key] === 'string') {
      custom.push([key, source[key]]);
    }
  }
  // Mirrors normalizeResolved: a custom-only plain value resolves to null
  // (the custom bag lives on a symbol key, so Object.keys(out) is empty).
  if (props.length === 0) return null;
  return { record: false, recordOpacityCascade: false, direct: null, props, custom, inheritedOnly: null };
}

const RESET_INHERIT_INITIAL = Object.freeze({
  fill: '#000000', stroke: 'none', opacity: '1', 'fill-opacity': '1', 'stroke-opacity': '1', 'stroke-width': '1px',
  'stop-opacity': '1', 'flood-opacity': '1', 'font-size': 'medium', 'font-family': 'serif', 'font-weight': '400',
  'font-style': 'normal', 'letter-spacing': 'normal', 'word-spacing': 'normal', 'text-anchor': 'start',
  'stroke-dasharray': 'none', 'stroke-dashoffset': '0', 'stroke-linecap': 'butt', 'stroke-linejoin': 'miter',
  'stroke-miterlimit': '4', 'fill-rule': 'nonzero', 'clip-rule': 'nonzero', visibility: 'visible',
  'text-decoration': 'none', 'paint-order': 'normal', 'vector-effect': 'none', 'shape-rendering': 'auto',
  'text-rendering': 'auto', 'image-rendering': 'auto', 'color-interpolation': 'sRGB', 'color-rendering': 'auto',
  'pointer-events': 'visiblePainted', 'dominant-baseline': 'auto', 'alignment-baseline': 'baseline',
  'baseline-shift': 'baseline', 'mix-blend-mode': 'normal', display: 'inline', overflow: 'visible',
  'clip-path': 'none', mask: 'none', filter: 'none', 'marker-start': 'none', 'marker-mid': 'none',
  'marker-end': 'none', cursor: 'auto', 'font-variant-numeric': 'normal', 'stop-color': '#000000',
  'flood-color': '#000000', 'lighting-color': '#ffffff',
});
const RESET_NON_INHERITED = new Set([
  'opacity', 'overflow', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end',
  'mix-blend-mode', 'display',
]);
function authoredAttrOf(node, prop) {
  try {
    for (const [rawName, rawValue] of attrEntries(node)) {
      if (String(rawName).toLowerCase() === prop) {
        const t = String(rawValue ?? '').trim();
        if (t) return t;
      }
    }
  } catch {
    // hostile node getters degrade to no authored value
  }
  return null;
}
function resolveInheritedResetValue(node, resolveStyle, prop) {
  const initial = RESET_INHERIT_INITIAL[prop] ?? null;
  const nonInherited = RESET_NON_INHERITED.has(prop);
  const seen = new Set();
  let cur = safeGet(node, 'parentNode');
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    if (safeGet(cur, 'nodeType') === 1) {
      if (resolveStyle && typeof resolveStyle.getSvgPaintEntry === 'function') {
        try {
          const ae = resolveStyle.getSvgPaintEntry(cur);
          if (ae && ae.effective instanceof Map && ae.effective.has(prop)) {
            const v = ae.effective.get(prop);
            if (typeof v === 'string' && v.trim()) return v.trim();
          }
        } catch {
          // ancestor SGP1 read failures fall through to authored attrs
        }
      }
      const attr = authoredAttrOf(cur, prop);
      if (attr !== null) return attr;
    }
    if (nonInherited) break;
    cur = safeGet(cur, 'parentNode');
  }
  return initial;
}
function mergeResolverProps(base, entry, node, resolveStyle) {
  const props = [];
  const byProp = new Map();
  const push = (prop, value) => {
    if (byProp.has(prop)) {
      props[byProp.get(prop)] = [prop, value];
    } else {
      byProp.set(prop, props.length);
      props.push([prop, value]);
    }
  };
  const cascaded = entry && entry.effective instanceof Map ? entry.effective : null;
  const entryResets = entry && entry.resets && typeof entry.resets === 'object' ? entry.resets : null;
  const inheritResets = entry && Array.isArray(entry.inheritResets) ? entry.inheritResets : [];
  const cascadeOpacity = Boolean(cascaded && cascaded.has('opacity'))
    || Boolean(entryResets && Object.prototype.hasOwnProperty.call(entryResets, 'opacity'))
    || inheritResets.includes('opacity');
  if (base) {
    for (const [prop, value] of base.props) {
      if (prop === 'opacity' && base.record) {
        const parsed = parseOpacityValue(value);
        if (parsed !== null && parsed >= 0.9995 && !cascadeOpacity) continue;
      }
      push(prop, value);
    }
  }
  if (cascaded) {
    for (const prop of PRESENTATION_PLUS_EXTRA_PROPS) {
      if (prop === 'color') continue;
      if (!cascaded.has(prop)) continue;
      const v = cascaded.get(prop);
      if (typeof v === 'number') {
        if (Number.isFinite(v)) push(prop, String(v));
      } else if (typeof v === 'string') {
        const t = v.trim();
        if (t) push(prop, t);
      }
    }
  }
  for (const prop of inheritResets) {
    const value = resolveInheritedResetValue(node, resolveStyle, prop);
    if (typeof value === 'string' && value) push(prop, value);
  }
  const custom = [];
  if (entry && entry.rawCustom instanceof Map) {
    for (const [k, v] of entry.rawCustom) {
      const name = String(k);
      if (name.startsWith('--') && CUSTOM_PROP_NAME_RE.test(name) && typeof v === 'string') {
        custom.push([name, v]);
      }
    }
  }
  if (base && base.custom && base.custom.length > 0) custom.push(...base.custom);
  let inheritedOnly = base && base.inheritedOnly ? base.inheritedOnly.slice() : [];
  if (entry && Array.isArray(entry.inheritedOnly)) {
    for (const p of entry.inheritedOnly) if (!inheritedOnly.includes(p)) inheritedOnly.push(p);
  }
  inheritedOnly = inheritedOnly.filter((p) => !byProp.has(p));
  return {
    props,
    custom,
    recordOpacityCascade: cascadeOpacity,
    direct: null,
    inheritedOnly: inheritedOnly.length > 0 ? inheritedOnly : null,
  };
}

function resolveForNode(node, resolveStyle) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  try {
    if (typeof resolveStyle === 'function') {
      return normalizeResolvedPlain(resolveStyle(node));
    }
    if (typeof resolveStyle.resolveNode === 'function') {
      let raw = null;
      try {
        raw = resolveStyle.resolveNode(node);
      } catch {
        raw = null;
      }
      let entry = null;
      try {
        const cache = resolveStyle._cache;
        if (cache && typeof cache.get === 'function') entry = cache.get(node);
      } catch {
        entry = null;
      }
      // M492 (S6-5d): the resolver's StyleRecord v2 row is the sole record
      // source. A v1 80-word record returned by resolveNode has no v2 row and
      // is never slot-read: fall back to getStyleRecordV2 / the cache entry's
      // styleRecordV2, else the documented non-v1 default (entry props only).
      // Plain-object and Map returns are resolved-style values and go straight
      // to normalizeResolvedPlain like before.
      let recordInput = raw;
      if (isStyleRecordValue(raw)) {
        let v2Row = isV2StyleRecord(raw) ? raw : null;
        if (v2Row === null && typeof resolveStyle.getStyleRecordV2 === 'function') {
          try {
            const fetched = resolveStyle.getStyleRecordV2(node);
            if (isV2StyleRecord(fetched)) v2Row = fetched;
          } catch {
            v2Row = null;
          }
        }
        if (v2Row === null && entry && isV2StyleRecord(entry.styleRecordV2)) {
          v2Row = entry.styleRecordV2;
        }
        recordInput = v2Row;
      }
      const base = normalizeResolvedPlain(recordInput);
      // M241: lift the v2 row's textExtras side record (font-family string
      // pool entry, font-style code, font-variant-numeric bit mask) when the
      // resolver exposes the kernel side tables. Nothing is fabricated for
      // resolvers without them (plain Map/function sources).
      if (base && base.record) {
        let sideTables = null;
        if (typeof resolveStyle.getStyleRecordV2SideTables === 'function') {
          try {
            sideTables = resolveStyle.getStyleRecordV2SideTables();
          } catch {
            sideTables = null;
          }
        }
        if (sideTables !== null) {
          const sideFields = v2SideRecordFieldsOf(v2WordsOf(recordInput), sideTables);
          if (sideFields !== null) {
            for (const [prop, value] of Object.entries(sideFields)) {
              base.props.push([prop, value]);
            }
          }
        }
        // M241: the kernel row is the element's computed style (inherited
        // values included) and the kernel never reads SVG presentation
        // attributes. A lifted inheritable value equal to the parent's row
        // came from inheritance, so it must not outrank an authored
        // presentation attribute (CSS: attribute beats inheritance).
        const inheritedOnly = v2InheritedOnlyProps(node, resolveStyle, recordInput, sideTables);
        if (inheritedOnly !== null && inheritedOnly.length > 0) base.inheritedOnly = inheritedOnly;
      }
      let sgp1Entry = null;
      try { if (typeof resolveStyle.getSvgPaintEntry === 'function') sgp1Entry = resolveStyle.getSvgPaintEntry(node); } catch { sgp1Entry = null; }
      if (sgp1Entry && sgp1Entry.effective instanceof Map) {
        const sgp1Merged = mergeResolverProps(base, sgp1Entry, node, resolveStyle);
        if (sgp1Entry.inheritedOnly && sgp1Entry.inheritedOnly.length > 0) {
          const inh = Array.isArray(sgp1Merged.inheritedOnly) ? sgp1Merged.inheritedOnly.slice() : [];
          for (const p of sgp1Entry.inheritedOnly) if (!inh.includes(p)) inh.push(p);
          sgp1Merged.inheritedOnly = inh;
        }
        return sgp1Merged;
      }
      if (entry && typeof entry === 'object') {
        const merged = mergeResolverProps(base, entry, node, resolveStyle);
        if (merged.props.length === 0 && merged.custom.length === 0) return null;
        return merged;
      }
      return base;
    }
    if (typeof resolveStyle.get === 'function') {
      let v;
      try {
        v = resolveStyle.get(node);
      } catch {
        return null;
      }
      return normalizeResolvedPlain(v ?? null);
    }
  } catch {
    return null;
  }
  return null;
}

function isDroppedOrUnknownElement(node) {
  const lower = tagLowerOf(node);
  if (DROP_TAGS.has(lower)) return true;
  return resolveElementTag(node) === null;
}

function validateComponent(node, depth, ancestors) {
  if (!node || typeof node !== 'object') return;
  let nodeType;
  try {
    nodeType = node.nodeType;
  } catch {
    nodeType = undefined;
  }
  if (nodeType === NODE_TYPE_TEXT || nodeType === 8) return;
  if (nodeType === NODE_TYPE_FRAGMENT || nodeType === NODE_TYPE_DOCUMENT) {
    if (depth > SVG1_MAX_DEPTH) {
      throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${SVG1_MAX_DEPTH}`);
    }
    if (ancestors.has(node)) throw new TypeError('serializeSvgNode: cyclic subtree detected');
    ancestors.add(node);
    try {
      for (const child of childrenOf(node)) validateComponent(child, depth + 1, ancestors);
    } finally {
      ancestors.delete(node);
    }
    return;
  }
  if (nodeType !== NODE_TYPE_ELEMENT) return;
  if (DROP_TAGS.has(tagLowerOf(node))) return;
  if (depth > SVG1_MAX_DEPTH) {
    throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${SVG1_MAX_DEPTH}`);
  }
  if (ancestors.has(node)) throw new TypeError('serializeSvgNode: cyclic subtree detected');
  if (resolveElementTag(node) === null) return;
  ancestors.add(node);
  try {
    for (const child of childrenOf(node)) validateComponent(child, depth + 1, ancestors);
  } finally {
    ancestors.delete(node);
  }
}

function flattenChildren(node, out) {
  for (const child of childrenOf(node)) {
    if (!child || typeof child !== 'object') continue;
    let nodeType;
    try {
      nodeType = child.nodeType;
    } catch {
      nodeType = undefined;
    }
    if (nodeType === NODE_TYPE_TEXT) {
      out.push(child);
    } else if (nodeType === NODE_TYPE_FRAGMENT || nodeType === NODE_TYPE_DOCUMENT) {
      flattenChildren(child, out);
    } else if (nodeType === NODE_TYPE_ELEMENT) {
      if (!isDroppedOrUnknownElement(child)) out.push(child);
    }
  }
}

function normalizePackOptions(root, options) {
  const opts = options ?? {};
  if (typeof opts !== 'object') {
    throw new TypeError('serializeSvgNode: options must be an object');
  }
  const width = normalizeDimOption(opts.width, 'width');
  const height = normalizeDimOption(opts.height, 'height');
  const resolveStyle = opts.resolveStyle ?? null;
  if (resolveStyle !== null
    && typeof resolveStyle !== 'function'
    && typeof resolveStyle !== 'object') {
    throw new TypeError(
      'serializeSvgNode: resolveStyle must be a function, a Map/WeakMap, or a resolver object with resolveNode()',
    );
  }
  const ancestorCustoms = [];
  try {
    const parent = root && typeof root === 'object' ? safeGet(root, 'parentNode') : null;
    if (parent && typeof parent === 'object') {
      const scope = customScopeFor(parent, null);
      if (scope && typeof scope === 'object') {
        for (const [k, v] of scope) {
          if (typeof k === 'string' && CUSTOM_PROP_NAME_RE.test(k) && typeof v === 'string') {
            ancestorCustoms.push([k, v]);
          }
        }
      }
    }
  } catch {
    ancestorCustoms.length = 0;
  }
  const customPropsRows = [];
  if (opts.customProps !== null && opts.customProps !== undefined) {
    const cp = opts.customProps;
    if (cp instanceof Map) {
      for (const [k, v] of cp) {
        if (typeof k === 'string' && CUSTOM_PROP_NAME_RE.test(k) && typeof v === 'string') {
          customPropsRows.push([k, v]);
        }
      }
    } else if (typeof cp === 'object') {
      for (const k of Object.keys(cp)) {
        if (CUSTOM_PROP_NAME_RE.test(k) && typeof cp[k] === 'string') {
          customPropsRows.push([k, cp[k]]);
        }
      }
    } else {
      throw new TypeError('serializeSvgNode: customProps must be an object or a Map');
    }
  }
  let color = null;
  if (opts.color !== null && opts.color !== undefined) {
    if (typeof opts.color !== 'string') {
      throw new TypeError('serializeSvgNode: color must be a string');
    }
    const t = opts.color.trim();
    if (!isCurrentColorValue(t)) {
      if (!t) throw new TypeError('serializeSvgNode: color must be a non-empty string');
      color = opts.color;
    }
  }
  let overrideColor = null;
  if (opts.overrideColor !== null && opts.overrideColor !== undefined) {
    if (typeof opts.overrideColor !== 'string') {
      throw new TypeError('serializeSvgNode: overrideColor must be a string');
    }
    const t = opts.overrideColor.trim();
    if (isCurrentColorValue(t)) {
      throw new TypeError('serializeSvgNode: overrideColor must be a concrete CSS color value');
    }
    if (!t) throw new TypeError('serializeSvgNode: overrideColor must be a non-empty string');
    overrideColor = opts.overrideColor;
  }
  return {
    width,
    height,
    resolveStyle,
    ancestorCustoms,
    customPropsRows,
    color,
    overrideColor,
  };
}

function hasAuthoredAttr(node, lowerName) {
  try {
    for (const [rawName] of attrEntries(node)) {
      if (String(rawName).toLowerCase() === lowerName) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function packResolvedStyle(node, resolveStyle, styleRows, customRows, sid) {
  const resolved = resolveForNode(node, resolveStyle);
  if (!resolved) return;
  for (const [prop, rawValue] of resolved.props) {
    const value = typeof rawValue === 'string' ? rawValue : String(rawValue);
    if (value === '') continue;
    if (prop === 'opacity' && resolved.record) {
      const parsed = parseOpacityValue(value);
      if (parsed !== null && parsed >= 0.9995 && !resolved.recordOpacityCascade) continue;
    }
    if (resolved.direct && !resolved.direct.has(prop)) {
      if (prop === 'color' && hasAuthoredAttr(node, 'color')) continue;
      if (prop !== 'color' && hasAuthoredAttr(node, prop)) continue;
    }
    if (resolved.inheritedOnly && resolved.inheritedOnly.includes(prop)
      && hasAuthoredAttr(node, prop)) continue;
    styleRows.push([sid(prop), sid(value), 0]);
  }
  for (const [name, value] of resolved.custom) {
    if (!CUSTOM_PROP_NAME_RE.test(name) || typeof value !== 'string') continue;
    customRows.push([sid(name), sid(value)]);
  }
}

/**
 * Pack an `<svg>` vnode tree + options into an SVG1 `Uint32Array` word stream.
 * Returns the exact little-endian u32 words accepted by `air_svg_set_input`.
 */
export function packSvg1(root, options = {}) {
  if (!root || typeof root !== 'object'
    || safeGet(root, 'nodeType') !== NODE_TYPE_ELEMENT
    || tagLowerOf(root) !== 'svg') {
    throw new TypeError('serializeSvgNode: expected an <svg> element node');
  }
  const cfg = normalizePackOptions(root, options);

  validateComponent(root, 0, new Set());

  const strings = [];
  const stringIds = new Map();
  const sid = (str) => {
    const s = String(str);
    let id = stringIds.get(s);
    if (id === undefined) {
      id = strings.length + 1;
      stringIds.set(s, id);
      strings.push(s);
    }
    return id;
  };

  const rows = [];
  const queue = [];
  rows.push({ node: root, parent: -1, children: [] });
  queue.push(0);
  for (let qi = 0; qi < queue.length; qi += 1) {
    const rowIdx = queue[qi];
    const row = rows[rowIdx];
    // The root is always an <svg> element; text rows are leaves.
    if (safeGet(row.node, 'nodeType') !== NODE_TYPE_ELEMENT) continue;
    if (rowIdx !== 0 && isDroppedOrUnknownElement(row.node)) continue;
    const kids = [];
    flattenChildren(row.node, kids);
    for (const kid of kids) {
      const idx = rows.length;
      rows.push({ node: kid, parent: rowIdx, children: [] });
      row.children.push(idx);
      queue.push(idx);
    }
  }

  const attrRows = [];
  const styleRows = [];
  const customRows = [];
  const nodeRows = [];

  for (let i = 0; i < rows.length; i += 1) {
    const { node, parent, children } = rows[i];
    const nodeType = safeGet(node, 'nodeType');
    const childStart = children.length > 0 ? children[0] : rows.length;
    const childCount = children.length;
    let rowType = 0;
    let tagId = 0;
    let textId = 0;
    let attrStart = 0;
    let attrCount = 0;
    let styleStart = 0;
    let styleCount = 0;
    let customStart = 0;
    let customCount = 0;
    if (nodeType === NODE_TYPE_ELEMENT) {
      rowType = NODE_TYPE_ELEMENT;
      tagId = sid(tagLowerOf(node));
      const entries = attrEntries(node);
      attrStart = attrRows.length;
      for (const [rawName, rawValue] of entries) {
        const name = String(rawName);
        const value = String(rawValue ?? '');
        attrRows.push([sid(name), sid(value), name.includes(':') ? 1 : 0]);
      }
      attrCount = attrRows.length - attrStart;
      styleStart = styleRows.length;
      customStart = customRows.length;
      if (i === 0) {
        for (const [k, v] of cfg.ancestorCustoms) customRows.push([sid(k), sid(v)]);
        for (const [k, v] of cfg.customPropsRows) customRows.push([sid(k), sid(v)]);
      }
      packResolvedStyle(node, cfg.resolveStyle, styleRows, customRows, sid);
      styleCount = styleRows.length - styleStart;
      customCount = customRows.length - customStart;
    } else if (nodeType === NODE_TYPE_TEXT) {
      rowType = NODE_TYPE_TEXT;
      textId = sid(textDataOf(node));
    } else {
      continue;
    }
    nodeRows.push([
      parent === -1 ? 0xffffffff : parent >>> 0,
      childStart >>> 0,
      childCount >>> 0,
      i >>> 0,
      rowType,
      tagId,
      attrStart >>> 0,
      attrCount >>> 0,
      textId,
      styleStart >>> 0,
      styleCount >>> 0,
      customStart >>> 0,
      customCount >>> 0,
      0,
      0,
      0,
    ]);
  }

  if (nodeRows.length === 0 || nodeRows[0][4] !== NODE_TYPE_ELEMENT) {
    throw new TypeError('serializeSvgNode: expected an <svg> element node');
  }

  const widthId = cfg.width === null ? 0 : sid(cfg.width);
  const heightId = cfg.height === null ? 0 : sid(cfg.height);
  const colorId = cfg.color === null ? 0 : sid(cfg.color);
  const overrideId = cfg.overrideColor === null ? 0 : sid(cfg.overrideColor);
  let flags = 0;
  if (widthId !== 0) flags |= FLAG_WIDTH_OVERRIDE;
  if (heightId !== 0) flags |= FLAG_HEIGHT_OVERRIDE;
  if (colorId !== 0) flags |= FLAG_COLOR;
  if (overrideId !== 0) flags |= FLAG_OVERRIDE_COLOR;

  // Build the string pool first so section offsets can be laid out.
  const pool = [];
  for (const s of strings) {
    const bytes = encodeUtf8(s);
    pool.push(bytes.length >>> 0);
    let offset = 0;
    while (offset < bytes.length) {
      const b0 = bytes[offset] || 0;
      const b1 = bytes[offset + 1] || 0;
      const b2 = bytes[offset + 2] || 0;
      const b3 = bytes[offset + 3] || 0;
      pool.push(((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0));
      offset += 4;
    }
  }

  const nodeOff = SVG1_HEADER_WORDS;
  const attrOff = nodeOff + nodeRows.length * SVG1_NODE_STRIDE;
  const styleOff = attrOff + attrRows.length * SVG1_ATTR_STRIDE;
  const customOff = styleOff + styleRows.length * SVG1_STYLE_STRIDE;
  const poolOff = customOff + customRows.length * SVG1_CUSTOM_STRIDE;
  const totalWords = poolOff + pool.length;
  if (totalWords * 4 > SVG1_MAX_INPUT_BYTES) {
    throw new RangeError('packSvg1: SVG1 snapshot exceeds the 64 MiB input cap');
  }
  const words = new Uint32Array(totalWords);
  words[0] = SVG1_MAGIC;
  words[1] = SVG1_VERSION;
  words[2] = flags >>> 0;
  words[3] = totalWords >>> 0;
  words[4] = nodeRows.length >>> 0;
  words[5] = nodeOff >>> 0;
  words[6] = attrRows.length >>> 0;
  words[7] = attrOff >>> 0;
  words[8] = styleRows.length >>> 0;
  words[9] = styleOff >>> 0;
  words[10] = customRows.length >>> 0;
  words[11] = customOff >>> 0;
  words[12] = strings.length >>> 0;
  words[13] = poolOff >>> 0;
  words[14] = pool.length >>> 0;
  words[15] = 0;
  words[16] = widthId >>> 0;
  words[17] = heightId >>> 0;
  words[18] = colorId >>> 0;
  words[19] = overrideId >>> 0;

  let at = nodeOff;
  for (const row of nodeRows) {
    for (let i = 0; i < SVG1_NODE_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += SVG1_NODE_STRIDE;
  }
  at = attrOff;
  for (const row of attrRows) {
    for (let i = 0; i < SVG1_ATTR_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += SVG1_ATTR_STRIDE;
  }
  at = styleOff;
  for (const row of styleRows) {
    for (let i = 0; i < SVG1_STYLE_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += SVG1_STYLE_STRIDE;
  }
  at = customOff;
  for (const row of customRows) {
    for (let i = 0; i < SVG1_CUSTOM_STRIDE; i += 1) words[at + i] = (row[i] ?? 0) >>> 0;
    at += SVG1_CUSTOM_STRIDE;
  }
  for (let i = 0; i < pool.length; i += 1) words[poolOff + i] = pool[i] >>> 0;
  return words;
}
