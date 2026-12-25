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

function normalizeWhitespace(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function isCssNumber(text) {
  return typeof text === 'string' && CSS_NUMBER_RE.test(text.trim());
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

export function normalizeFamilyList(value) {
  const source = value == null ? '' : String(value);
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

function normalizeOptionalFields(source) {
  const extra = [];
  const optional = [];
  const writingMode = source.writingMode == null ? '' : normalizeWhitespace(source.writingMode).toLowerCase();
  if (writingMode && writingMode !== 'horizontal-tb') extra.push('writingMode=' + writingMode);
  const textOrientation = source.textOrientation == null ? '' : normalizeWhitespace(source.textOrientation).toLowerCase();
  if (textOrientation && textOrientation !== 'mixed') extra.push('textOrientation=' + textOrientation);
  const unicodeBidi = source.unicodeBidi == null ? '' : normalizeWhitespace(source.unicodeBidi).toLowerCase();
  if (unicodeBidi && unicodeBidi !== 'normal') extra.push('unicodeBidi=' + unicodeBidi);
  extra.sort();

  if (source.lang != null && normalizeWhitespace(source.lang)) {
    optional.push('lang=' + normalizeWhitespace(source.lang).toLowerCase());
  }
  if (source.opticalSizing != null && normalizeWhitespace(source.opticalSizing)) {
    const value = normalizeWhitespace(source.opticalSizing).toLowerCase();
    if (value !== 'auto') optional.push('opticalSizing=' + value);
  }
  if (source.variationSettings != null && normalizeWhitespace(source.variationSettings)) {
    optional.push('variationSettings=' + normalizeWhitespace(source.variationSettings).toLowerCase());
  }
  if (source.synthesis != null && normalizeWhitespace(source.synthesis)) {
    const value = normalizeWhitespace(source.synthesis).toLowerCase();
    if (value !== 'weight style') optional.push('synthesis=' + value);
  }
  optional.sort();
  return { extra, optional };
}

function jsonQuoteAscii(value) {
  const text = String(value == null ? '' : value);
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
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
  if (Array.isArray(value)) return '[' + value.map(canonicalJsonValue).join(',') + ']';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  return jsonQuoteAscii(value);
}

function asciiBytes(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

export function fnv1a32Bytes(bytes) {
  if (!bytes || bytes.length === 0) return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= bytes[index] & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// typed StyleRecord 的 Rust CompiledStyle 只在字段是可 trim 的非空字符串 Span（wire tag=1）时
// 把值暴露给 FontSignature（field_span_from_value / raw_text_in 对 Num/Bool/Null 返回空串）。
// 因此这里必须像 wasm-kernel.js 的 styleFontMetricsIdOf/computeStyleFontMetricsId 一样先过滤
// 非字符串值；JS font-signature.js oracle 直接读原始值，测试对比时需先做同样的字符串投影。
export function filterFontSignatureInputs(style = {}) {
  const source = style && typeof style === 'object' ? style : {};
  const filtered = {};
  for (const key of Object.keys(source)) {
    if (typeof source[key] === 'string') filtered[key] = source[key];
  }
  return filtered;
}

export function computeFontMetricsKey(style = {}) {
  const source = filterFontSignatureInputs(style);
  const family = normalizeFamilyList(source.fontFamily);

  const sizeField = canonicalPx(source.fontSize);
  const sizeResolved = sizeField.resolved
    ? sizeField
    : (sizeField.raw ? sizeField : { resolved: true, bits: f32BitsOf(Math.fround(16)), raw: '' });
  const weightField = normalizeWeight(source.fontWeight);
  const styleField = normalizeFontStyle(source.fontStyle);
  const stretchField = normalizeStretch(source.fontStretch);
  const letterSpacingField = normalizeSpacing(source.letterSpacing);
  const wordSpacingField = normalizeSpacing(source.wordSpacing);
  const textTransformField = normalizeTextTransform(source.textTransform);
  const numericField = normalizeVariantNumeric(source.fontVariantNumeric);
  const featureField = parseFeatureSettings(source.fontFeatureSettings);
  const kerningField = normalizeKerning(source.fontKerning);
  const directionField = normalizeDirection(source.direction);
  const optionalFields = normalizeOptionalFields(source);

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

export function computeFontMetricsId(style = {}) {
  const key = computeFontMetricsKey(style);
  return fnv1a32Bytes(asciiBytes(key));
}

export const computeStyleFontMetricsId = computeFontMetricsId;
