// 与 typora 锁定基线 layout-kernel/src/layout/compiled_style.rs 的
// CompiledStyle::font_signature_key() 同语义：规范 JSON L2FS1 元组 + FNV-1a32。
// 纯 JS，零 Node 内置依赖；供 typed StyleRecord 的 font_metrics_id 强校验使用。

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);

const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong',
]);

const CSS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

const NUMERIC_ALIASES = {
  tnum: 'tabular-nums',
  lnum: 'lining-nums',
  onum: 'oldstyle-nums',
  pnum: 'proportional-nums',
  zero: 'slashed-zero',
  ordn: 'ordinal',
  frac: 'diagonal-fractions',
  afrc: 'stacked-fractions',
};

const NUMERIC_KNOWN = new Set([
  'ordinal', 'slashed-zero', 'lining-nums', 'oldstyle-nums', 'proportional-nums',
  'tabular-nums', 'diagonal-fractions', 'stacked-fractions', 'small-caps',
]);

const STRETCH_KEYWORDS = {
  'ultra-condensed': 50,
  'extra-condensed': 62.5,
  condensed: 75,
  'semi-condensed': 87.5,
  normal: 100,
  'semi-expanded': 112.5,
  expanded: 125,
  'extra-expanded': 150,
  'ultra-expanded': 200,
};

// Same 19 keys, same order, as frame.mjs FONT_SIGNATURE_STYLE_KEYS. computeFontMetricsKey()
// only projects own enumerable string values of these keys (filterFontSignatureInputs semantics).
const FONT_SIGNATURE_KEYS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontStretch',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'fontVariantNumeric',
  'fontFeatureSettings',
  'fontKerning',
  'direction',
  'writingMode',
  'textOrientation',
  'unicodeBidi',
  'lang',
  'opticalSizing',
  'variationSettings',
  'synthesis',
];
const FONT_SIGNATURE_KEY_INDEX = new Map(FONT_SIGNATURE_KEYS.map((key, index) => [key, index]));
const FONT_SIGNATURE_SLOT_COUNT = FONT_SIGNATURE_KEYS.length;

// Equivalent to Object.keys(style) + filterFontSignatureInputs() for the font-signature keys:
// reads every own enumerable key exactly once in Object.keys order (and string values a second
// time for the assignment, like filterFontSignatureInputs' typeof/assign pair), keeping string
// values by fixed slot. Returns null when no font-signature key carries a string value.
function readFontSignatureStrings(style) {
  if (style === null || typeof style !== 'object') return null;
  let out = null;
  let mask = 0;
  const keys = Object.keys(style);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (typeof style[key] === 'string') {
      const value = style[key];
      // Mirrors filterFontSignatureInputs: keep only when the assignment read is
      // still a string (a string -> number/undefined getter flip hashes as absent).
      if (typeof value !== 'string') continue;
      const index = FONT_SIGNATURE_KEY_INDEX.get(key);
      if (index !== undefined) {
        if (out === null) out = new Array(FONT_SIGNATURE_SLOT_COUNT);
        out[index] = value;
        mask |= 1 << index;
      }
    }
  }
  if (out !== null) out.presentMask = mask;
  return out;
}

function normalizeWhitespace(value) {
  const source = value == null ? '' : String(value);
  const len = source.length;
  if (len === 0) return '';
  // Fast path: ASCII printable with at most single interior spaces and no edge whitespace.
  // normalizeWhitespace(s) === s for this shape, so skip the replace()/trim() regexes.
  let prevSpace = false;
  let simple = true;
  for (let i = 0; i < len; i += 1) {
    const code = source.charCodeAt(i);
    if (code === 0x20) {
      if (i === 0 || i === len - 1 || prevSpace) {
        simple = false;
        break;
      }
      prevSpace = true;
    } else if (code > 0x20 && code < 0x7f) {
      prevSpace = false;
    } else {
      simple = false;
      break;
    }
  }
  if (simple) return source;
  return source.replace(/\s+/g, ' ').trim();
}

function isCssNumber(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  const len = s.length;
  if (len === 0) return false;
  let i = 0;
  let code = s.charCodeAt(i);
  if (code === 0x2b || code === 0x2d) {
    i += 1;
    if (i >= len) return false;
  }
  let intDigits = 0;
  while (i < len) {
    code = s.charCodeAt(i);
    if (code < 0x30 || code > 0x39) break;
    i += 1;
    intDigits += 1;
  }
  if (i < len && s.charCodeAt(i) === 0x2e) {
    i += 1;
    let fracDigits = 0;
    while (i < len) {
      code = s.charCodeAt(i);
      if (code < 0x30 || code > 0x39) break;
      i += 1;
      fracDigits += 1;
    }
    if (intDigits === 0 && fracDigits === 0) return false;
  } else if (intDigits === 0) {
    return false;
  }
  if (i < len) {
    code = s.charCodeAt(i);
    if (code === 0x65 || code === 0x45) {
      i += 1;
      if (i < len) {
        code = s.charCodeAt(i);
        if (code === 0x2b || code === 0x2d) i += 1;
      }
      let expDigits = 0;
      while (i < len) {
        code = s.charCodeAt(i);
        if (code < 0x30 || code > 0x39) break;
        i += 1;
        expDigits += 1;
      }
      if (expDigits === 0) return false;
    }
  }
  return i === len;
}

function f32BitsOf(value) {
  F32[0] = Number(value);
  const bits = U32[0] >>> 0;
  return bits === 0x80000000 ? 0 : bits;
}

function canonicalPx(value) {
  if (value == null) return { resolved: false, bits: null, raw: '' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { resolved: false, bits: null, raw: String(value) };
    return { resolved: true, bits: f32BitsOf(Math.fround(value)), raw: '' };
  }
  const raw = normalizeWhitespace(value);
  if (!raw) return { resolved: false, bits: null, raw: '' };
  const lower = raw.toLowerCase();
  let numberPart = null;
  if (lower.endsWith('px')) {
    const prefix = raw.slice(0, -2).trim();
    if (isCssNumber(prefix)) numberPart = prefix;
  } else if (isCssNumber(raw)) {
    numberPart = raw;
  }
  if (numberPart != null) {
    const number = Number(numberPart);
    if (Number.isFinite(number)) return { resolved: true, bits: f32BitsOf(Math.fround(number)), raw: '' };
  }
  return { resolved: false, bits: null, raw };
}

function splitFamilyTokens(source) {
  const parts = [];
  let buffer = '';
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        buffer += source[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buffer += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      parts.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  parts.push(buffer);
  return parts;
}

// String() coercion that never throws: Symbol and BigInt coerce normally, while
// objects whose Symbol.toPrimitive/toString throws (and null-prototype objects,
// which have no toString at all) fall back to '' — i.e. the default sans-serif
// family — instead of propagating an arbitrary conversion error.
function safeStringValue(value) {
  if (value == null) return '';
  try {
    return String(value);
  } catch {
    return '';
  }
}

export function normalizeFamilyList(value) {
  const source = safeStringValue(value);
  if (source.length > 0) {
    // Fast path: single unquoted family token that is already whitespace-normalized.
    // Quotes, escapes and commas need splitFamilyTokens(); tabs/newlines/multi-spaces/edge
    // whitespace/non-ASCII need normalizeWhitespace()'s regex path.
    let prevSpace = false;
    let simple = true;
    for (let i = 0; i < source.length; i += 1) {
      const code = source.charCodeAt(i);
      if (code === 0x20) {
        if (i === 0 || prevSpace) {
          simple = false;
          break;
        }
        prevSpace = true;
      } else if (code > 0x20 && code < 0x7f && code !== 0x22 && code !== 0x27 && code !== 0x5c && code !== 0x2c) {
        prevSpace = false;
      } else {
        simple = false;
        break;
      }
    }
    if (simple && !prevSpace && !source.endsWith(' ')) {
      const lower = source.toLowerCase();
      return [GENERIC_FAMILIES.has(lower) ? lower : source];
    }
  }
  const tokens = [];
  for (const part of splitFamilyTokens(source)) {
    const token = normalizeWhitespace(part);
    if (!token) continue;
    const lower = token.toLowerCase();
    tokens.push(GENERIC_FAMILIES.has(lower) ? lower : token);
  }
  if (!tokens.length) tokens.push('sans-serif');
  return tokens;
}

function normalizeWeight(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, value: 400, raw: '' };
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      return { resolved: true, value: Math.min(1000, Math.max(1, Math.round(value))), raw: '' };
    }
    return { resolved: false, value: null, raw: String(value) };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { resolved: true, value: 400, raw: '' };
  if (lower === 'bold') return { resolved: true, value: 700, raw: '' };
  if (isCssNumber(raw)) {
    const number = Number(raw);
    if (Number.isFinite(number)) {
      return { resolved: true, value: Math.min(1000, Math.max(1, Math.round(number))), raw: '' };
    }
  }
  return { resolved: false, value: null, raw };
}

function parseAngleBits(text) {
  const raw = normalizeWhitespace(text);
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)$/i.exec(raw);
  if (!match) return null;
  let number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  const unit = match[2].toLowerCase();
  if (unit === 'grad') number *= 0.9;
  else if (unit === 'rad') number = (number * 180) / Math.PI;
  else if (unit === 'turn') number *= 360;
  return f32BitsOf(Math.fround(number));
}

function normalizeFontStyle(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { kind: 'normal', resolved: true, angleBits: null, raw: '' };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { kind: 'normal', resolved: true, angleBits: null, raw: '' };
  if (lower === 'italic') return { kind: 'italic', resolved: true, angleBits: null, raw: '' };
  if (lower === 'oblique') return { kind: 'oblique', resolved: true, angleBits: null, raw: '' };
  if (lower.startsWith('oblique')) {
    const rest = raw.slice(7).trim();
    if (rest) {
      const angleBits = parseAngleBits(rest);
      if (angleBits !== null) return { kind: 'oblique', resolved: true, angleBits, raw: '' };
    }
  }
  return { kind: 'raw', resolved: false, angleBits: null, raw };
}

function normalizeStretch(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, bits: f32BitsOf(100), raw: '' };
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return { resolved: true, bits: f32BitsOf(Math.fround(value)), raw: '' };
    return { resolved: false, bits: null, raw: String(value) };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(STRETCH_KEYWORDS, lower)) {
    return { resolved: true, bits: f32BitsOf(Math.fround(STRETCH_KEYWORDS[lower])), raw: '' };
  }
  if (lower.endsWith('%')) {
    const prefix = raw.slice(0, -1).trim();
    if (isCssNumber(prefix)) {
      const number = Number(prefix);
      if (Number.isFinite(number)) return { resolved: true, bits: f32BitsOf(Math.fround(number)), raw: '' };
    }
  }
  return { resolved: false, bits: null, raw };
}

function normalizeSpacing(value) {
  if (value == null) return { resolved: true, bits: 0, raw: '' };
  if (typeof value === 'string' && value.trim().toLowerCase() === 'normal') {
    return { resolved: true, bits: 0, raw: '' };
  }
  if (typeof value === 'string' && !value.trim()) return { resolved: true, bits: 0, raw: '' };
  const px = canonicalPx(value);
  if (px.resolved) return { resolved: true, bits: px.bits, raw: '' };
  return { resolved: false, bits: null, raw: px.raw };
}

function normalizeTextTransform(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, value: 'none', raw: '' };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'none' || lower === 'uppercase' || lower === 'lowercase' || lower === 'capitalize') {
    return { resolved: true, value: lower, raw: '' };
  }
  return { resolved: false, value: lower, raw };
}

function normalizeVariantNumeric(value) {
  if (value == null) return { tokens: [], unresolved: false };
  const raw = normalizeWhitespace(value);
  if (!raw) return { tokens: [], unresolved: false };
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { tokens: [], unresolved: false };
  const tokens = [];
  let unresolved = false;
  for (const token of lower.split(/\s+/)) {
    if (!token) continue;
    if (token === 'normal') { unresolved = true; continue; }
    const mapped = Object.prototype.hasOwnProperty.call(NUMERIC_ALIASES, token) ? NUMERIC_ALIASES[token] : token;
    if (!NUMERIC_KNOWN.has(mapped)) unresolved = true;
    tokens.push(mapped);
  }
  const sorted = Array.from(new Set(tokens)).sort();
  return { tokens: sorted, unresolved };
}

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;

// 对齐 Rust fs_normalize_feature_value：仅接受落在 i64 范围内的十进制整数，
// 以 BigInt 精确规约（不能像 font-signature.js 的 JS oracle 那样用 parseInt 舍入超过 2^53 的值）。
function normalizeFeatureEntryValue(value) {
  const lower = String(value == null ? '' : value).trim().toLowerCase();
  if (!lower) return '1';
  if (lower === 'on' || lower === '1') return '1';
  if (lower === 'off' || lower === '0') return '0';
  if (!/^[+-]?\d+$/.test(lower)) return null;
  let parsed;
  try {
    parsed = BigInt(lower);
  } catch {
    return null;
  }
  if (parsed < I64_MIN || parsed > I64_MAX) return null;
  return parsed.toString();
}

function parseFeatureSettings(value) {
  if (value == null) return { entries: [], unresolved: false, raw: '' };
  const raw = normalizeWhitespace(value);
  if (!raw) return { entries: [], unresolved: false, raw: '' };
  if (raw.toLowerCase() === 'normal') return { entries: [], unresolved: false, raw: '' };
  const map = new Map();
  let unresolved = false;
  for (const part of raw.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    let tag = '';
    let rest = '';
    const first = piece[0];
    if (first === '"' || first === "'") {
      const close = piece.indexOf(first, 1);
      if (close < 0) { unresolved = true; break; }
      tag = piece.slice(1, close);
      rest = piece.slice(close + 1).trim();
    } else {
      const match = /^(\S+)(?:\s+(.*))?$/.exec(piece);
      if (!match) { unresolved = true; break; }
      tag = match[1];
      rest = (match[2] || '').trim();
    }
    if (!tag || /\s/.test(tag) || /["']/.test(tag)) { unresolved = true; break; }
    const normalizedValue = rest ? normalizeFeatureEntryValue(rest) : '1';
    if (normalizedValue == null) { unresolved = true; break; }
    map.set(tag, normalizedValue);
  }
  if (unresolved) return { entries: [], unresolved: true, raw };
  const entries = Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { entries, unresolved: false, raw: '' };
}

function normalizeKerning(value) {
  const raw = value == null ? '' : normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'auto') return { resolved: true, value: 'auto', raw: '' };
  if (lower === 'normal' || lower === 'none') return { resolved: true, value: lower, raw: '' };
  return { resolved: false, value: raw, raw };
}

function normalizeDirection(value) {
  const raw = value == null ? '' : normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'ltr') return { resolved: true, value: 'ltr', raw: '' };
  if (lower === 'rtl') return { resolved: true, value: 'rtl', raw: '' };
  return { resolved: false, value: raw, raw };
}

function normalizeOptionalFields(sig) {
  const extra = [];
  const optional = [];
  const writingModeRaw = sig[12];
  const writingMode = writingModeRaw == null ? '' : normalizeWhitespace(writingModeRaw).toLowerCase();
  if (writingMode && writingMode !== 'horizontal-tb') extra.push('writingMode=' + writingMode);
  const textOrientationRaw = sig[13];
  const textOrientation = textOrientationRaw == null ? '' : normalizeWhitespace(textOrientationRaw).toLowerCase();
  if (textOrientation && textOrientation !== 'mixed') extra.push('textOrientation=' + textOrientation);
  const unicodeBidiRaw = sig[14];
  const unicodeBidi = unicodeBidiRaw == null ? '' : normalizeWhitespace(unicodeBidiRaw).toLowerCase();
  if (unicodeBidi && unicodeBidi !== 'normal') extra.push('unicodeBidi=' + unicodeBidi);
  extra.sort();

  const langRaw = sig[15];
  if (langRaw != null && normalizeWhitespace(langRaw)) {
    optional.push('lang=' + normalizeWhitespace(langRaw).toLowerCase());
  }
  const opticalSizingRaw = sig[16];
  if (opticalSizingRaw != null && normalizeWhitespace(opticalSizingRaw)) {
    const value = normalizeWhitespace(opticalSizingRaw).toLowerCase();
    if (value !== 'auto') optional.push('opticalSizing=' + value);
  }
  const variationSettingsRaw = sig[17];
  if (variationSettingsRaw != null && normalizeWhitespace(variationSettingsRaw)) {
    optional.push('variationSettings=' + normalizeWhitespace(variationSettingsRaw).toLowerCase());
  }
  const synthesisRaw = sig[18];
  if (synthesisRaw != null && normalizeWhitespace(synthesisRaw)) {
    const value = normalizeWhitespace(synthesisRaw).toLowerCase();
    if (value !== 'weight style') optional.push('synthesis=' + value);
  }
  optional.sort();
  return { extra, optional };
}

function jsonQuoteAscii(value) {
  const text = String(value == null ? '' : value);
  const len = text.length;
  // Fast path: printable ASCII without quote/backslash needs no per-char escaping.
  let simple = true;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f || code === 0x22 || code === 0x5c) {
      simple = false;
      break;
    }
  }
  if (simple) return '"' + text + '"';
  let out = '"';
  for (let i = 0; i < len; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += '\\u' + code.toString(16).padStart(4, '0');
        out += '\\u' + next.toString(16).padStart(4, '0');
        i += 1;
        continue;
      }
      code = 0xfffd;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code < 0x20 || code >= 0x7f) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += text[i];
  }
  return out + '"';
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) {
    const len = value.length;
    let out = '[';
    for (let i = 0; i < len; i += 1) {
      if (i > 0) out += ',';
      // Match map()+join(): holes render as empty tokens, explicit undefined as "".
      if (i in value) out += canonicalJsonValue(value[i]);
    }
    return out + ']';
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  return jsonQuoteAscii(value);
}

function asciiBytes(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

// Contract: `bytes` is a byte sequence (Uint8Array / plain array of byte numbers).
// - null/undefined and zero-length inputs keep the pinned 0 result (frame.test).
// - `length` is read exactly once and coerced the way ToLength would (truncate
//   toward zero, clamp to [0, 2^53-1]); non-numeric lengths (string, BigInt,
//   object) hash as empty instead of being reparsed on every iteration or
//   looping forever on Infinity.
// - each element is truncated to a byte via `& 0xff` number coercion, except
//   BigInt elements, which throw a TypeError naming the offending index rather
//   than surfacing the raw `hash ^= bigint` mixing error.
export function fnv1a32Bytes(bytes) {
  if (bytes == null) return 0;
  const rawLength = bytes.length;
  if (typeof rawLength !== 'number' || !(rawLength > 0) || !Number.isFinite(rawLength)) return 0;
  const length = Math.min(9007199254740991, Math.floor(rawLength));
  let hash = 0x811c9dc5;
  for (let index = 0; index < length; index += 1) {
    const byte = bytes[index];
    if (typeof byte === 'bigint') {
      throw new TypeError(`fnv1a32Bytes: byte at index ${index} must be a number, got BigInt`);
    }
    hash ^= Number(byte) & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Same bytes as asciiBytes(text) + fnv1a32Bytes(...) without allocating the byte array.
function fnv1a32AsciiString(text) {
  const len = text.length;
  if (len === 0) return 0;
  let hash = 0x811c9dc5;
  let index = 0;
  const end4 = len - 3;
  for (; index < end4; index += 4) {
    hash = Math.imul(hash ^ (text.charCodeAt(index) & 0x7f), 0x01000193);
    hash = Math.imul(hash ^ (text.charCodeAt(index + 1) & 0x7f), 0x01000193);
    hash = Math.imul(hash ^ (text.charCodeAt(index + 2) & 0x7f), 0x01000193);
    hash = Math.imul(hash ^ (text.charCodeAt(index + 3) & 0x7f), 0x01000193);
  }
  for (; index < len; index += 1) {
    hash = Math.imul(hash ^ (text.charCodeAt(index) & 0x7f), 0x01000193);
  }
  return hash >>> 0;
}

// typed StyleRecord 的 Rust CompiledStyle 只在字段是可 trim 的非空字符串 Span（wire tag=1）时
// 把值暴露给 FontSignature（field_span_from_value / raw_text_in 对 Num/Bool/Null 返回空串）。
// 因此这里必须像 wasm-kernel.js 的 styleFontMetricsIdOf/computeStyleFontMetricsId 一样先过滤
// 非字符串值；JS font-signature.js oracle 直接读原始值，测试对比时需先做同样的字符串投影。
export function filterFontSignatureInputs(style = {}) {
  const source = style && typeof style === 'object' ? style : {};
  // '__proto__' as an own enumerable string key is routed through defineProperty so it
  // lands as data instead of invoking the Object.prototype __proto__ setter; the result
  // keeps a plain Object.prototype so deepStrictEqual against literals still holds.
  const filtered = {};
  for (const key of Object.keys(source)) {
    // Keep the documented two-read accessor semantics (typeof probe, then assignment
    // read), but only keep the entry when the second read is still a string: a getter
    // that flips string -> number must not leak a non-string into the projection,
    // and a getter that flips number -> string stays dropped after its single probe.
    if (typeof source[key] === 'string') {
      const value = source[key];
      if (typeof value === 'string') {
        if (key === '__proto__') {
          Object.defineProperty(filtered, key, { value, enumerable: true, configurable: true, writable: true });
        } else {
          filtered[key] = value;
        }
      }
    }
  }
  return filtered;
}

export function computeFontMetricsKey(style = {}) {
  const sig = readFontSignatureStrings(style);
  // Fast path 0: no font-signature string fields -> the canonical default key.
  if (sig === null) return DEFAULT_FONT_METRICS_KEY;
  // Fast path 1: only fontSize is present (the common cold-mount HUD/text style signature).
  if (sig.presentMask === 2) {
    const onlySize = canonicalPx(sig[1]);
    if (onlySize.resolved) {
      return FONT_SIZE_KEY_PREFIX + onlySize.bits + FONT_SIZE_KEY_SUFFIX;
    }
    if (!onlySize.raw) {
      return FONT_SIZE_KEY_PREFIX + DEFAULT_FONT_SIZE_BITS + FONT_SIZE_KEY_SUFFIX;
    }
  }
  const family = normalizeFamilyList(sig[0]);

  const sizeField = canonicalPx(sig[1]);
  const sizeResolved = sizeField.resolved
    ? sizeField
    : (sizeField.raw ? sizeField : { resolved: true, bits: f32BitsOf(Math.fround(16)), raw: '' });
  const weightField = normalizeWeight(sig[2]);
  const styleField = normalizeFontStyle(sig[3]);
  const stretchField = normalizeStretch(sig[4]);
  const letterSpacingField = normalizeSpacing(sig[5]);
  const wordSpacingField = normalizeSpacing(sig[6]);
  const textTransformField = normalizeTextTransform(sig[7]);
  const numericField = normalizeVariantNumeric(sig[8]);
  const featureField = parseFeatureSettings(sig[9]);
  const kerningField = normalizeKerning(sig[10]);
  const directionField = normalizeDirection(sig[11]);
  const optionalFields = normalizeOptionalFields(sig);

  let styleRep;
  if (!styleField.resolved) styleRep = ['raw', styleField.raw];
  else if (styleField.kind === 'normal') styleRep = ['n'];
  else if (styleField.kind === 'italic') styleRep = ['i'];
  else if (styleField.angleBits != null) styleRep = ['o', styleField.angleBits];
  else styleRep = ['o'];

  const sizeRep = sizeResolved.resolved ? ['px', sizeResolved.bits] : ['raw', sizeResolved.raw];
  const weightRep = weightField.resolved ? ['w', weightField.value] : ['raw', weightField.raw];
  const stretchRep = stretchField.resolved ? ['pct', stretchField.bits] : ['raw', stretchField.raw];
  const letterSpacingRep = letterSpacingField.resolved ? ['px', letterSpacingField.bits] : ['raw', letterSpacingField.raw];
  const wordSpacingRep = wordSpacingField.resolved ? ['px', wordSpacingField.bits] : ['raw', wordSpacingField.raw];
  const textTransformRep = textTransformField.resolved ? textTransformField.value : ['raw', textTransformField.raw];
  const variantRep = numericField.tokens;
  const featureRep = featureField.unresolved
    ? ['raw', featureField.raw]
    : ['entries', ...featureField.entries.map(([tag, value]) => tag + ' ' + value)];
  const kerningRep = kerningField.resolved ? kerningField.value : ['raw', kerningField.raw];
  const directionRep = directionField.resolved ? directionField.value : ['raw', directionField.raw];

  const keyTuple = [
    'L2FS1',
    family,
    sizeRep,
    weightRep,
    styleRep,
    stretchRep,
    letterSpacingRep,
    wordSpacingRep,
    textTransformRep,
    variantRep,
    featureRep,
    kerningRep,
    directionRep,
    optionalFields.extra,
    optionalFields.optional,
  ];
  return canonicalJsonValue(keyTuple);
}

// Constant pieces of computeFontMetricsKey()'s canonical JSON for the default signature
// and the fontSize-only signature (verified against the canonical builder in tests).
const DEFAULT_FONT_SIZE_BITS = 1098907648; // f32 bits of 16px
const DEFAULT_FONT_METRICS_KEY = '["L2FS1",["sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]';
const FONT_SIZE_KEY_PREFIX = '["L2FS1",["sans-serif"],["px",';
const FONT_SIZE_KEY_SUFFIX = '],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]';
const DEFAULT_FONT_METRICS_ID = fnv1a32AsciiString(DEFAULT_FONT_METRICS_KEY);

export function computeFontMetricsId(style = {}) {
  const key = computeFontMetricsKey(style);
  if (key === DEFAULT_FONT_METRICS_KEY) return DEFAULT_FONT_METRICS_ID;
  return fnv1a32AsciiString(key);
}

export const computeStyleFontMetricsId = computeFontMetricsId;

// Collision-safe interning for canonical font-signature keys.
//
// computeFontMetricsId() is a 32-bit FNV-1a hash: two different canonical keys
// can hash-collide onto the same numeric id, so the hash alone must never be
// used as a map key for distinct font descriptors. The interner below keeps
// the hash only as a bucket selector and resolves entries by full-string key
// equality (Map semantics), assigning a fresh sequential numeric id per
// distinct key. lookupKey(id) therefore always returns the exact canonical
// key that was interned under that id, even when hashes collide. Intern ids
// live in their own namespace (sequential, starting at 1) and are independent
// of the wire-stable FNV ids returned by computeFontMetricsId().
export function createFontMetricsInterner(options = {}) {
  const hashOption = options != null && typeof options === 'object' ? options.hash : undefined;
  const hashOf = typeof hashOption === 'function'
    ? (key) => Number(hashOption(key)) >>> 0
    : (key) => fnv1a32AsciiString(key);
  const buckets = new Map();
  const keysById = [];
  function internKey(keyInput) {
    const key = safeStringValue(keyInput);
    const hash = hashOf(key);
    let bucket = buckets.get(hash);
    if (bucket === undefined) {
      bucket = new Map();
      buckets.set(hash, bucket);
    }
    const existing = bucket.get(key);
    if (existing !== undefined) return existing;
    const id = keysById.length + 1;
    bucket.set(key, id);
    keysById.push(key);
    return id;
  }
  function internStyle(style) {
    return internKey(computeFontMetricsKey(style));
  }
  function lookupKey(id) {
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > keysById.length) return undefined;
    return keysById[id - 1];
  }
  function hasKey(keyInput) {
    const key = safeStringValue(keyInput);
    const bucket = buckets.get(hashOf(key));
    return bucket !== undefined && bucket.has(key);
  }
  return {
    internKey,
    internStyle,
    lookupKey,
    hasKey,
    get size() { return keysById.length; },
  };
}

export const defaultFontMetricsInterner = createFontMetricsInterner();

export function internFontMetricsKey(key) {
  return defaultFontMetricsInterner.internKey(key);
}

export function internFontMetricsStyle(style) {
  return defaultFontMetricsInterner.internStyle(style);
}

// Exact canonical key interned under `id` in the default interner, or
// undefined for any id that was never issued (0, negative, fractional,
// non-numeric, or beyond the issued range).
export function lookupFontMetricsKey(id) {
  return defaultFontMetricsInterner.lookupKey(id);
}
