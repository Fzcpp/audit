/**
 * Multi-face font setup for the AIR1 runtime assembly.
 *
 * Normalizes `options.fontFaces` / `options.fontFamilies` descriptors into an ordered face table
 * and binds it to the air-font-stack matcher (`matchFontFace` / `createFontStack().resolveChain`)
 * so the assembly font engine can resolve per-family + weight/style face metrics and per-code-
 * point fallback (for example Latin primary face + CJK fallback face).
 *
 * Descriptor shapes:
 *   - `options.fontFaces`: array of face descriptors
 *       { family, bytes (aliases: fontBytes, data), weight?: number|'normal'|'bold' (1..1000)
 *         | '100 900' | [min, max] (alias weightRange/fontWeightRange),
 *         style?: 'normal'|'italic'|'oblique'|'oblique <angle>' (aliases fontStyle),
 *         unicodeRange?: CSS unicode-range descriptor string/list (aliases
 *           'unicode-range', unicodeRanges), stretch?: string|number (stored, not matched),
 *         faceIndex?: non-negative integer }
 *     Normalized faces keep the legacy single `weight` field (the range minimum, or the single
 *     weight) plus `weightMin`/`weightMax`, `styleAngle`, a parsed frozen `unicodeRange`
 *     (`[[lo, hi], ...]`, default `[[0, 0x10FFFF]]` when absent) and `stretch` passthrough.
 *     `matchBestFontFace` / `filterFacesForCodePoint` below implement CSS Fonts matching over
 *     these descriptors directly (weight ranges, L4 weight fallback order, style fallback
 *     order, unicode-range filtering) and never throw on malformed/hostile descriptors.
 *   - `options.fontFamilies`: array of fallback-chain descriptors, flattened in declaration order
 *       - CSS family-list string: '"TestSans", "CjkSans", sans-serif'
 *       - array of family names: ['TestSans', 'CjkSans']
 *       - object: { family | name: string | string[], fallback?: string | string[], ... }
 *         When the object also carries binary `bytes` (aliases `fontBytes`, `data`) it doubles as a
 *         face descriptor (family = first name in its list).
 *     The flattened family names form the configured fallback chain appended after any requested
 *     CSS family list. The first name is also the default family when `options.fontFamily` is
 *     absent. When `options.fontFamilies` is absent and `options.fontFaces` supplies several
 *     distinct family names, those face families are appended to the default chain after the
 *     default family (in face declaration order) so per-code-point coverage fallback visits every
 *     configured face without requiring a duplicated `fontFamilies` list.
 *
 *   - CSS `@font-face` shaped descriptors are also accepted: `parseFontFaceCss(cssText, bytesByUrl?)` /
 *     `fontFaceDescriptorFromCssRule(rule, bytesByUrl?)` convert raw CSS text / declaration objects
 *     (`font-family`, `src`, `font-weight`, `font-style`, `unicode-range`) into the descriptor shape
 *     above, selecting one clean `url` via `pickFontFaceSource` (`FONT_SRC_FORMAT_PRIORITY`:
 *     woff2 > woff > truetype > opentype > embedded-opentype > svg, then unformatted, then unknown
 *     formats; `local()` entries never yield a URL). Malformed rules (missing family/src) are skipped
 *     without throwing. Normalized faces carry the selected `url`/`format`, the raw `src` string and
 *     the ordered candidate `urls`; `options.bytesByUrl` (Map or plain object) supplies inline bytes
 *     for URL descriptors when `bytes` is absent.
 *
 * Full CSS family lists: air-runtime now preserves complete CSS family lists natively (`fontFamilyList` /
 * `fontFamilyCss` + `parseFontFamilyList`), so no side-table re-encoding is needed. `encodeFontFamilySideTableValue`
 * is retained as a pure helper for callers that still keep parity with legacy double-parse behavior; single
 * family names are returned unchanged and the resolver's own side table is never mutated.
 *
 * Limits (honest):
 *   - Faces are passed to the shaper synchronously (bytes must already be in memory); lazy network
 *     loading via `loadFontBytes` is not wired here.
 *   - `platform.loadFont(family, bytes)` receives the family name only (AirHostPlatform contract
 *     has no weight/style parameters), so multiple faces of the same family share that family
 *     name at the host rasterizer; weight/style selection is authoritative in the shaper metrics
 *     and in the raster descriptor routed by `resolveRasterFont(font, codePoint)`.
 *   - Per-code-point fallback uses the air-font-stack built-in cmap reader (formats 0/4/6/12/13).
 *     When bytes cannot be probed (unsupported cmap or malformed bytes) coverage is treated as
 *     unknown and the primary chain face is used.
 *   - Complex shaping (GSUB ligatures / contextual forms) is not performed; coverage fallback
 *     only selects a whole face per code point.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  createFontStack,
  matchFontFace,
  parseFontFamilyList,
  FONT_STACK_ERROR,
} from '../air-font-stack/index.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function binaryBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function quoteCssText(text) {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function quoteFamilyToken(name) {
  if (name.includes(',') || name.includes('"') || name.includes('\\')) return quoteCssText(name);
  return name;
}

/**
 * Re-encode a `StyleResolver` font-family intern table value for air-runtime's family parser:
 * multi-family CSS declarations become a double-quoted wrapper that survives the runtime's two
 * parse passes as the full comma-separated family list; single-family values (and non-strings)
 * are returned unchanged.
 *
 * @param {*} rawCss
 * @returns {*}
 */
export function encodeFontFamilySideTableValue(rawCss) {
  if (typeof rawCss !== 'string') return rawCss;
  const trimmed = rawCss.trim();
  if (trimmed === '') return rawCss;
  let names;
  try {
    names = parseFontFamilyList(trimmed);
  } catch (_parseError) {
    return rawCss;
  }
  if (!Array.isArray(names) || names.length <= 1) return rawCss;
  const inner = names.map((name) => quoteFamilyToken(String(name).trim())).filter(Boolean).join(', ');
  if (!inner) return rawCss;
  return quoteCssText(quoteCssText(inner));
}

function invalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAssemblyFontEngine: ${message}`, details);
}

function normalizeFaceFamily(value, label) {
  if (typeof value !== 'string') {
    throw invalid(`${label}.family must be a non-empty string`);
  }
  let names;
  try {
    names = parseFontFamilyList(value);
  } catch (err) {
    throw invalid(`${label}.family is not a valid CSS family name: ${errorMessage(err)}`, { cause: err });
  }
  if (!names || names.length === 0) {
    throw invalid(`${label}.family must be a non-empty string`);
  }
  return names[0];
}

export function normalizeFaceWeight(value, label, fallback = 400) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 1000) return value;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal') return 400;
    if (text === 'bold') return 700;
    const numeric = Number(text);
    if (text !== '' && Number.isFinite(numeric) && numeric >= 1 && numeric <= 1000) return numeric;
  }
  throw invalid(`${label}.weight must be a number in 1..1000 or 'normal'/'bold', got ${describeBadValue(value)}`);
}

export function normalizeFaceStyle(value, label, fallback = 'normal') {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal' || text === 'italic' || text === 'oblique') return text;
  }
  throw invalid(`${label}.style must be 'normal', 'italic' or 'oblique', got ${describeBadValue(value)}`);
}

export const FONT_SRC_FORMAT_PRIORITY = Object.freeze([
  'woff2', 'woff', 'truetype', 'opentype', 'embedded-opentype', 'svg',
]);

const SRC_ITEM_RE = /^\s*(local|url|format|tech)\s*\(/i;

function readCssFunctionArgument(text, start) {
  let depth = 1;
  let quote = null;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i += 1; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return { raw: text.slice(start, i), next: i + 1 };
    }
    i += 1;
  }
  return null;
}

function unquoteCssToken(raw) {
  const text = String(raw).trim();
  if (text === '') return '';
  const quote = text[0];
  if ((quote === '"' || quote === "'") && text.length >= 2 && text[text.length - 1] === quote) {
    return text.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return text.replace(/\\(.)/g, '$1');
}

export function parseFontFaceSrc(srcValue) {
  const out = [];
  if (typeof srcValue !== 'string' || srcValue.trim() === '') return out;
  let rest = srcValue;
  while (rest.length > 0) {
    const match = SRC_ITEM_RE.exec(rest);
    if (!match) {
      const comma = rest.indexOf(',');
      if (comma < 0) break;
      rest = rest.slice(comma + 1);
      continue;
    }
    const kind = match[1].toLowerCase();
    const argStart = match[0].length;
    const parsed = readCssFunctionArgument(rest, argStart);
    if (parsed === null) break;
    let format = null;
    let tech = null;
    let end = parsed.next;
    let tail = rest.slice(end);
    for (;;) {
      const tailMatch = SRC_ITEM_RE.exec(tail);
      if (!tailMatch) break;
      const tailParsed = readCssFunctionArgument(tail, tailMatch[0].length);
      if (tailParsed === null) break;
      const tailKind = tailMatch[1].toLowerCase();
      if (tailKind === 'format') format = unquoteCssToken(tailParsed.raw).trim().toLowerCase();
      else if (tailKind === 'tech') tech = unquoteCssToken(tailParsed.raw).trim().toLowerCase();
      else break;
      end += tailParsed.next;
      tail = rest.slice(end);
    }
    const value = unquoteCssToken(parsed.raw).trim();
    if (kind === 'url' && value !== '') out.push({ kind, url: value, format, tech });
    else if (kind === 'local' && value !== '') out.push({ kind, local: value, format, tech });
    const comma = rest.indexOf(',', end);
    if (comma < 0) break;
    rest = rest.slice(comma + 1);
  }
  return out;
}

export function pickFontFaceSource(srcValue) {
  const items = parseFontFaceSrc(srcValue);
  const urls = items.filter((item) => item.kind === 'url');
  if (urls.length === 0) return null;
  for (let rank = 0; rank < FONT_SRC_FORMAT_PRIORITY.length; rank += 1) {
    const wanted = FONT_SRC_FORMAT_PRIORITY[rank];
    const hit = urls.find((item) => item.format === wanted);
    if (hit) return { url: hit.url, format: hit.format, tech: hit.tech ?? null, rank };
  }
  const bare = urls.find((item) => item.format === null);
  if (bare) return { url: bare.url, format: null, tech: bare.tech ?? null, rank: FONT_SRC_FORMAT_PRIORITY.length };
  const first = urls[0];
  return { url: first.url, format: first.format, tech: first.tech ?? null, rank: FONT_SRC_FORMAT_PRIORITY.length + 1 };
}

function firstStringValue(obj, keys) {
  for (const key of keys) {
    const value = tryGet(obj, key);
    if (value === HOSTILE_GET) return HOSTILE_GET;
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function bytesForUrl(bytesByUrl, url) {
  if (!bytesByUrl || typeof url !== 'string' || url === '') return null;
  try {
    if (bytesByUrl instanceof Map) return bytesByUrl.get(url) ?? null;
    if (isPlainObject(bytesByUrl)) return bytesByUrl[url] ?? null;
  } catch (_err) {
    return null;
  }
  return null;
}

export function fontFaceDescriptorFromCssRule(rule, bytesByUrl) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
  const familyValue = firstStringValue(rule, ['font-family', 'fontFamily', 'family', 'name']);
  if (familyValue === HOSTILE_GET || familyValue === undefined) return null;
  let familyNames;
  try {
    familyNames = parseFontFamilyList(familyValue);
  } catch (_err) {
    return null;
  }
  const family = familyNames && familyNames.length > 0 ? String(familyNames[0]).trim() : '';
  if (family === '') return null;
  const srcValue = firstStringValue(rule, ['src', 'source']);
  const pick = typeof srcValue === 'string' ? pickFontFaceSource(srcValue) : null;
  const urls = typeof srcValue === 'string'
    ? parseFontFaceSrc(srcValue).filter((item) => item.kind === 'url').map((item) => item.url)
    : [];
  let inlineBytes = null;
  for (const key of ['bytes', 'fontBytes', 'data']) {
    const value = tryGet(rule, key);
    if (value === HOSTILE_GET) return null;
    if (value !== undefined && value !== null) { inlineBytes = binaryBytes(value); break; }
  }
  if (!inlineBytes && pick) inlineBytes = binaryBytes(bytesForUrl(bytesByUrl, pick.url));
  const weightRaw = tryGet(rule, 'font-weight');
  const styleRaw = tryGet(rule, 'font-style');
  const unicodeRaw = tryGet(rule, 'unicode-range');
  const stretchRaw = tryGet(rule, 'font-stretch');
  const faceIndexRaw = tryGet(rule, 'faceIndex');
  if (weightRaw === HOSTILE_GET || styleRaw === HOSTILE_GET || unicodeRaw === HOSTILE_GET
    || stretchRaw === HOSTILE_GET || faceIndexRaw === HOSTILE_GET) return null;
  const descriptor = {
    family,
    weight: weightRaw !== undefined && weightRaw !== null ? weightRaw : rule.weight,
    style: styleRaw !== undefined && styleRaw !== null ? styleRaw : rule.style,
    faceIndex: faceIndexRaw,
  };
  if (inlineBytes) descriptor.bytes = inlineBytes;
  if (unicodeRaw !== undefined && unicodeRaw !== null) descriptor.unicodeRange = unicodeRaw;
  else if (rule.unicodeRange !== undefined) descriptor.unicodeRange = rule.unicodeRange;
  if (stretchRaw !== undefined && stretchRaw !== null) descriptor.stretch = stretchRaw;
  else if (rule.stretch !== undefined) descriptor.stretch = rule.stretch;
  if (pick) {
    descriptor.url = pick.url;
    descriptor.format = pick.format;
    descriptor.src = srcValue;
    descriptor.urls = urls;
  }
  return descriptor;
}

function skipCssComment(text, start) {
  const end = text.indexOf('*/', start + 2);
  return end < 0 ? text.length : end + 2;
}

function findFontFaceAtRule(text, from) {
  let idx = from;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === '/' && text[idx + 1] === '*') { idx = skipCssComment(text, idx); continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      idx += 1;
      while (idx < text.length) {
        if (text[idx] === '\\') { idx += 2; continue; }
        if (text[idx] === quote) { idx += 1; break; }
        idx += 1;
      }
      continue;
    }
    if (ch === '@' && idx + 10 <= text.length
      && text.slice(idx, idx + 10).toLowerCase() === '@font-face') return idx;
    idx += 1;
  }
  return -1;
}

function splitCssDeclarations(body) {
  const chunks = [];
  let current = '';
  let quote = null;
  let depth = 0;
  for (let idx = 0; idx < body.length; idx += 1) {
    const ch = body[idx];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && idx + 1 < body.length) { current += body[idx + 1]; idx += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '\\' && idx + 1 < body.length) { current += ch + body[idx + 1]; idx += 1; continue; }
    if (ch === '/' && body[idx + 1] === '*') {
      current += ' ';
      idx = skipCssComment(body, idx) - 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (ch === ';' && depth === 0) { chunks.push(current); current = ''; continue; }
    current += ch;
  }
  chunks.push(current);
  return chunks;
}

export function parseFontFaceCss(cssText, bytesByUrl, opts) {
  const out = [];
  if (typeof cssText !== 'string' || cssText.length === 0) return out;
  const requireUsableSource = !opts || opts.requireUsableSource !== false;
  let i = 0;
  const len = cssText.length;
  while (i < len) {
    const at = findFontFaceAtRule(cssText, i);
    if (at < 0) break;
    let j = at + '@font-face'.length;
    while (j < len) {
      if (/\s/.test(cssText[j])) { j += 1; continue; }
      if (cssText[j] === '/' && cssText[j + 1] === '*') { j = skipCssComment(cssText, j); continue; }
      break;
    }
    if (cssText[j] !== '{') { i = at + 1; continue; }
    let depth = 1;
    let k = j + 1;
    let quote = null;
    while (k < len && depth > 0) {
      const ch = cssText[k];
      if (quote !== null) {
        if (ch === '\\') { k += 2; continue; }
        if (ch === quote) quote = null;
        k += 1;
        continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; k += 1; continue; }
      if (ch === '/' && cssText[k + 1] === '*') {
        k = skipCssComment(cssText, k);
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      k += 1;
    }
    if (depth !== 0) break;
    const body = cssText.slice(j + 1, k - 1);
    const rule = {};
    for (const chunk of splitCssDeclarations(body)) {
      const colon = chunk.indexOf(':');
      if (colon < 0) continue;
      const prop = chunk.slice(0, colon).trim().toLowerCase();
      const val = chunk.slice(colon + 1).trim().replace(/\s*!important\s*$/i, '');
      if (prop !== '' && val !== '') rule[prop] = val;
    }
    const descriptor = fontFaceDescriptorFromCssRule(rule, bytesByUrl);
    i = k;
    if (descriptor === null) continue;
    const hasUsableSource = descriptor.bytes !== undefined
      || (typeof descriptor.url === 'string' && descriptor.url !== '');
    if (requireUsableSource && !hasUsableSource) continue;
    out.push(descriptor);
  }
  return out;
}

function normalizeFaceIndex(value, label) {
  if (value === undefined || value === null) return 0;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0) {
    throw invalid(`${label}.faceIndex must be a non-negative integer, got ${String(value)}`);
  }
  return numeric;
}

function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch (_err) {
    return undefined;
  }
}

const HOSTILE_GET = Symbol('hostileGet');

function tryGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch (_err) {
    return HOSTILE_GET;
  }
}

function describeBadValue(value) {
  try {
    return JSON.stringify(value);
  } catch (_err) {
    return String(typeof value);
  }
}

/**
 * Clamp a requested weight to the valid CSS range [1, 1000].
 * Accepts numbers, numeric strings and 'normal'/'bold'; anything unusable maps to 400.
 *
 * @param {*} value
 * @returns {number}
 */
export function clampFontWeight(value) {
  let numeric;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal') return 400;
    if (text === 'bold') return 700;
    numeric = Number(text);
  } else if (typeof value === 'number') {
    numeric = value;
  } else {
    return 400;
  }
  if (!Number.isFinite(numeric)) return 400;
  if (numeric < 1) return 1;
  if (numeric > 1000) return 1000;
  return numeric;
}

function weightTextOrNull(text, label) {
  if (text === 'normal') return 400;
  if (text === 'bold') return 700;
  const numeric = Number(text);
  if (text !== '' && Number.isFinite(numeric) && numeric >= 1 && numeric <= 1000) return numeric;
  throw invalid(`${label}.weight must be a number in 1..1000 or 'normal'/'bold', got ${describeBadValue(text)}`);
}

export function normalizeFaceWeightRange(value, label, fallback = 400) {
  if (value === undefined || value === null) {
    if (fallback && typeof fallback === 'object'
      && Number.isFinite(fallback.min) && Number.isFinite(fallback.max)) {
      return Object.freeze({ min: fallback.min, max: fallback.max });
    }
    const single = normalizeFaceWeight(undefined, label, fallback);
    return Object.freeze({ min: single, max: single });
  }
  if (Array.isArray(value)) {
    if (value.length !== 2) {
      throw invalid(`${label}.weight range must have exactly two bounds, got ${describeBadValue(value)}`);
    }
    const min = normalizeFaceWeight(value[0], label, fallback);
    const max = normalizeFaceWeight(value[1], label, fallback);
    if (min > max) {
      throw invalid(`${label}.weight range minimum ${min} exceeds maximum ${max}`);
    }
    return Object.freeze({ min, max });
  }
  if (typeof value === 'number') {
    const single = normalizeFaceWeight(value, label, fallback);
    return Object.freeze({ min: single, max: single });
  }
  if (typeof value === 'string') {
    const parts = value.trim().split(/\s+/).filter((part) => part !== '');
    if (parts.length === 1) {
      const single = normalizeFaceWeight(parts[0], label, fallback);
      return Object.freeze({ min: single, max: single });
    }
    if (parts.length === 2) {
      const min = weightTextOrNull(parts[0].toLowerCase(), label);
      const max = weightTextOrNull(parts[1].toLowerCase(), label);
      if (min > max) {
        throw invalid(`${label}.weight range minimum ${min} exceeds maximum ${max}`);
      }
      return Object.freeze({ min, max });
    }
    throw invalid(`${label}.weight must be a single weight or two space-separated bounds in 1..1000, got ${describeBadValue(value)}`);
  }
  const single = normalizeFaceWeight(value, label, fallback);
  return Object.freeze({ min: single, max: single });
}

export function normalizeFaceStyleAngle(value, label, fallback = 'normal') {
  if (value === undefined || value === null) {
    const base = normalizeFaceStyle(undefined, label, fallback);
    return Object.freeze({ style: base, angle: 0 });
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'normal' || text === 'italic') return Object.freeze({ style: text, angle: 0 });
    if (text === 'oblique') return Object.freeze({ style: 'oblique', angle: 14 });
    const match = /^oblique\s+([+-]?\d+(?:\.\d+)?)\s*deg$/.exec(text);
    if (match) return Object.freeze({ style: 'oblique', angle: Number(match[1]) });
    const bare = /^([+-]?\d+(?:\.\d+)?)\s*deg$/.exec(text);
    if (bare) return Object.freeze({ style: 'oblique', angle: Number(bare[1]) });
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Object.freeze({ style: 'oblique', angle: value });
  }
  throw invalid(`${label}.style must be 'normal', 'italic', 'oblique' or 'oblique <angle>deg', got ${describeBadValue(value)}`);
}

export const FONT_STYLE_FALLBACK_ORDER = Object.freeze({
  normal: Object.freeze(['normal', 'oblique', 'italic']),
  italic: Object.freeze(['italic', 'oblique', 'normal']),
  oblique: Object.freeze(['oblique', 'italic', 'normal']),
});

export function normalizeStyleForMatch(value) {
  try {
    return normalizeFaceStyleAngle(value, 'font style', 'normal').style;
  } catch (_err) {
    return 'normal';
  }
}

export function fontStyleFallbackOrder(style) {
  const order = FONT_STYLE_FALLBACK_ORDER[normalizeStyleForMatch(style)];
  return order ? order.slice() : ['normal', 'oblique', 'italic'];
}

const DEFAULT_UNICODE_RANGE = Object.freeze([Object.freeze([0, 0x10ffff])]);
const UNICODE_ITEM_RE = /^u\+([0-9a-f?]{1,6})(?:-([0-9a-f]{1,6}))?$/i;

function parseUnicodeRangeItem(rawItem) {
  const text = String(rawItem).trim().toLowerCase();
  const match = UNICODE_ITEM_RE.exec(text);
  if (!match) return null;
  const first = match[1];
  const second = match[2];
  if (second !== undefined) {
    if (first.includes('?')) return null;
    const lo = parseInt(first, 16);
    const hi = parseInt(second, 16);
    if (lo > 0x10ffff || hi > 0x10ffff || hi < lo) return null;
    return Object.freeze([lo, hi]);
  }
  if (first.includes('?')) {
    if (!/^[0-9a-f]*\?+$/.test(first)) return null;
    const wildcards = first.length - first.replace(/\?/g, '').length;
    const prefix = first.slice(0, first.length - wildcards);
    const base = prefix === '' ? 0 : parseInt(prefix, 16);
    const lo = base * 16 ** wildcards;
    const hi = lo + 16 ** wildcards - 1;
    if (lo > 0x10ffff || hi > 0x10ffff) return null;
    return Object.freeze([lo, hi]);
  }
  const cp = parseInt(first, 16);
  if (cp > 0x10ffff) return null;
  return Object.freeze([cp, cp]);
}

export function parseUnicodeRangeDescriptor(value) {
  if (value === undefined || value === null) {
    return { ranges: DEFAULT_UNICODE_RANGE, invalid: false };
  }
  let items;
  if (typeof value === 'string') {
    items = value.split(',');
  } else if (Array.isArray(value)) {
    items = value;
  } else {
    return { ranges: null, invalid: true };
  }
  const ranges = [];
  let invalid = false;
  for (const item of items) {
    if (Array.isArray(item) && item.length === 2
      && typeof item[0] === 'number' && typeof item[1] === 'number'
      && Number.isInteger(item[0]) && Number.isInteger(item[1])
      && item[0] >= 0 && item[1] <= 0x10ffff && item[0] <= item[1]) {
      ranges.push(Object.freeze([item[0], item[1]]));
      continue;
    }
    if (typeof item !== 'string') {
      invalid = true;
      continue;
    }
    if (item.trim() === '') continue;
    const parsed = parseUnicodeRangeItem(item);
    if (parsed === null) invalid = true;
    else ranges.push(parsed);
  }
  if (ranges.length === 0) return { ranges: null, invalid: true };
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { ranges: Object.freeze(ranges), invalid };
}

export function normalizeUnicodeRange(value, label = 'unicode-range') {
  const parsed = parseUnicodeRangeDescriptor(value);
  if (parsed.invalid || parsed.ranges === null) {
    throw invalid(`${label} must be a CSS unicode-range descriptor (e.g. U+4E00-9FFF, U+4??), got ${describeBadValue(value)}`);
  }
  return parsed.ranges;
}

export function unicodeRangeIncludes(ranges, codePoint) {
  const cp = normalizeCodePoint(codePoint);
  if (cp === null) return false;
  try {
    const list = ranges === undefined || ranges === null ? DEFAULT_UNICODE_RANGE : ranges;
    if (!Array.isArray(list)) return true;
    for (const range of list) {
      if (!Array.isArray(range) || range.length !== 2) continue;
      const lo = range[0];
      const hi = range[1];
      if (typeof lo !== 'number' || typeof hi !== 'number' || !Number.isFinite(lo) || !Number.isFinite(hi)) continue;
      if (cp >= lo && cp <= hi) return true;
    }
    return false;
  } catch (_err) {
    return false;
  }
}

export function faceUnicodeRangeRanges(face) {
  try {
    for (const key of ['unicodeRange', 'unicode-range', 'unicodeRanges']) {
      const value = tryGet(face, key);
      if (value === HOSTILE_GET) return null;
      if (value !== undefined && value !== null) {
        const parsed = parseUnicodeRangeDescriptor(value);
        return parsed.ranges === null ? null : parsed.ranges;
      }
    }
    return DEFAULT_UNICODE_RANGE;
  } catch (_err) {
    return null;
  }
}

function normalizeStretchValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

export function normalizeFaceFamilyKey(value) {
  if (typeof value !== 'string') return '';
  let text = value.trim();
  if (text === '') return '';
  try {
    const names = parseFontFamilyList(text);
    text = names && names.length > 0 ? String(names[0]) : text;
  } catch (_err) {
    text = text.replace(/^['"]|['"]$/g, '');
  }
  return text.trim().toLowerCase();
}

function safeFaceFamilyKey(face) {
  const family = tryGet(face, 'family');
  if (family === HOSTILE_GET) return '';
  try {
    return normalizeFaceFamilyKey(family);
  } catch (_err) {
    return '';
  }
}

function faceWeightBoundsForMatch(face) {
  try {
    const minRaw = tryGet(face, 'weightMin');
    const maxRaw = tryGet(face, 'weightMax');
    if (minRaw === HOSTILE_GET || maxRaw === HOSTILE_GET) return null;
    if (typeof minRaw === 'number' && typeof maxRaw === 'number'
      && Number.isFinite(minRaw) && Number.isFinite(maxRaw)
      && minRaw >= 1 && maxRaw <= 1000 && minRaw <= maxRaw) {
      return { min: minRaw, max: maxRaw };
    }
    const weightRangeRaw = tryGet(face, 'weightRange');
    const fontWeightRangeRaw = tryGet(face, 'fontWeightRange');
    if (weightRangeRaw === HOSTILE_GET || fontWeightRangeRaw === HOSTILE_GET) return null;
    const rangeRaw = weightRangeRaw !== undefined ? weightRangeRaw : fontWeightRangeRaw;
    if (rangeRaw !== undefined && rangeRaw !== null) {
      try {
        const range = normalizeFaceWeightRange(rangeRaw, 'face.weightRange', 400);
        return { min: range.min, max: range.max };
      } catch (_err) {
        // fall through to the single weight
      }
    }
    const weightRaw = tryGet(face, 'weight');
    const fontWeightRaw = tryGet(face, 'fontWeight');
    if (weightRaw === HOSTILE_GET || fontWeightRaw === HOSTILE_GET) return null;
    const singleRaw = weightRaw !== undefined ? weightRaw : fontWeightRaw;
    if (singleRaw !== undefined && singleRaw !== null) {
      try {
        const range = normalizeFaceWeightRange(singleRaw, 'face.weight', 400);
        return { min: range.min, max: range.max };
      } catch (_err) {
        return null;
      }
    }
    return { min: 400, max: 400 };
  } catch (_err) {
    return null;
  }
}

function faceStyleForMatch(face) {
  try {
    const styleRaw = tryGet(face, 'style');
    const fontStyleRaw = tryGet(face, 'fontStyle');
    if (styleRaw === HOSTILE_GET || fontStyleRaw === HOSTILE_GET) return null;
    const raw = styleRaw !== undefined ? styleRaw : fontStyleRaw;
    if (raw === undefined || raw === null) return 'normal';
    return normalizeStyleForMatch(raw);
  } catch (_err) {
    return null;
  }
}

function faceCoversCodePoint(face, codePoint) {
  const ranges = faceUnicodeRangeRanges(face);
  if (ranges === null) return false;
  return unicodeRangeIncludes(ranges, codePoint);
}

function compareWeightRank(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function weightRankFor(faceBounds, requested) {
  const { min, max } = faceBounds;
  if (requested >= min && requested <= max) return [0, 0];
  if (requested >= 400 && requested <= 500) {
    if (min >= requested && min <= 500) return [1, min];
    if (max < requested) return [2, -max];
    return [3, min];
  }
  if (requested < 400) {
    if (max <= requested) return [1, -max];
    return [2, min];
  }
  if (min >= requested) return [1, min];
  return [2, -max];
}

const FACE_MATCH_MEMO_LIMIT = 128;
const FACE_STYLE_SLOTS = Object.freeze({ normal: 0, italic: 1, oblique: 2 });
const FACE_MEMO_FIELDS = Object.freeze([
  'family', 'weightMin', 'weightMax', 'weightRange', 'fontWeightRange',
  'weight', 'fontWeight', 'style', 'fontStyle', 'unicodeRange',
]);
const faceMatchMemo = new Map();
const faceMatchArrayIds = new WeakMap();
let faceMatchArraySeq = 0;

function faceMatchArrayId(faces) {
  let id = faceMatchArrayIds.get(faces);
  if (id === undefined) {
    faceMatchArraySeq += 1;
    id = faceMatchArraySeq;
    faceMatchArrayIds.set(faces, id);
  }
  return id;
}

function snapshotFaceFields(faces) {
  const out = new Array(faces.length);
  for (let index = 0; index < faces.length; index += 1) {
    const face = faces[index];
    if (!face || typeof face !== 'object') {
      out[index] = null;
      continue;
    }
    const snap = new Array(FACE_MEMO_FIELDS.length);
    for (let field = 0; field < FACE_MEMO_FIELDS.length; field += 1) {
      snap[field] = tryGet(face, FACE_MEMO_FIELDS[field]);
    }
    out[index] = snap;
  }
  return out;
}

function memoEntryMatches(entry, faces) {
  const refs = entry.faces;
  if (refs.length !== faces.length) return false;
  const fields = entry.fields;
  for (let index = 0; index < refs.length; index += 1) {
    const face = faces[index];
    if (refs[index] !== face) return false;
    const snap = fields[index];
    if (snap === null) continue;
    for (let field = 0; field < FACE_MEMO_FIELDS.length; field += 1) {
      if (!Object.is(tryGet(face, FACE_MEMO_FIELDS[field]), snap[field])) return false;
    }
  }
  return true;
}

function storeFaceMatchMemo(faces, key, result) {
  if (faceMatchMemo.has(key)) {
    faceMatchMemo.delete(key);
  } else if (faceMatchMemo.size >= FACE_MATCH_MEMO_LIMIT) {
    const oldest = faceMatchMemo.keys().next().value;
    if (oldest !== undefined) faceMatchMemo.delete(oldest);
  }
  faceMatchMemo.set(key, { faces: faces.slice(), fields: snapshotFaceFields(faces), result });
}

export function matchBestFontFace(faces, options = {}) {
  try {
    if (!Array.isArray(faces) || faces.length === 0) return null;
    const opts = isPlainObject(options) ? options : {};
    const weightRaw = tryGet(opts, 'weight');
    const styleRaw = tryGet(opts, 'style');
    const familyRaw = tryGet(opts, 'family');
    const codePointRaw = tryGet(opts, 'codePoint');
    const stretchRaw = tryGet(opts, 'stretch');
    const requestedWeight = clampFontWeight(weightRaw === HOSTILE_GET ? undefined : weightRaw);
    const requestedStyle = normalizeStyleForMatch(styleRaw === HOSTILE_GET ? undefined : styleRaw);
    const requestedFamily = familyRaw === HOSTILE_GET ? undefined : familyRaw;
    const familyKey = typeof requestedFamily === 'string' && requestedFamily.trim() !== ''
      ? normalizeFaceFamilyKey(requestedFamily)
      : null;
    const codePoint = codePointRaw === HOSTILE_GET ? null : normalizeCodePoint(codePointRaw);
    const stretchKey = stretchRaw === HOSTILE_GET ? null : normalizeStretchValue(stretchRaw);
    const memoKey = JSON.stringify([
      faceMatchArrayId(faces), familyKey, requestedWeight, requestedStyle, stretchKey, codePoint,
    ]);
    const memoEntry = faceMatchMemo.get(memoKey);
    if (memoEntry !== undefined && memoEntryMatches(memoEntry, faces)) return memoEntry.result;
    const styleOrder = FONT_STYLE_FALLBACK_ORDER[requestedStyle] || ['normal', 'oblique', 'italic'];
    const bestCoveredFace = [null, null, null];
    const bestCoveredRank = [null, null, null];
    const bestAllFace = [null, null, null];
    const bestAllRank = [null, null, null];
    let hasCovered = false;
    for (let index = 0; index < faces.length; index += 1) {
      const face = faces[index];
      if (!face || typeof face !== 'object') continue;
      let bounds;
      let style;
      try {
        const faceFamily = tryGet(face, 'family');
        if (faceFamily === HOSTILE_GET) continue;
        if (familyKey !== null && normalizeFaceFamilyKey(faceFamily) !== familyKey) continue;
        bounds = faceWeightBoundsForMatch(face);
        if (bounds === null) continue;
        style = faceStyleForMatch(face);
        if (style === null) continue;
      } catch (_err) {
        continue;
      }
      let covered = false;
      if (codePoint !== null) {
        try {
          covered = faceCoversCodePoint(face, codePoint);
        } catch (_err) {
          covered = false;
        }
      }
      const slot = FACE_STYLE_SLOTS[style];
      if (slot === undefined) {
        if (covered) hasCovered = true;
        continue;
      }
      const rank = weightRankFor(bounds, requestedWeight);
      const allRank = bestAllRank[slot];
      if (allRank === null || compareWeightRank(rank, allRank) < 0) {
        bestAllRank[slot] = rank;
        bestAllFace[slot] = face;
      }
      if (covered) {
        hasCovered = true;
        const coveredRank = bestCoveredRank[slot];
        if (coveredRank === null || compareWeightRank(rank, coveredRank) < 0) {
          bestCoveredRank[slot] = rank;
          bestCoveredFace[slot] = face;
        }
      }
    }
    let result = null;
    const poolFaces = hasCovered ? bestCoveredFace : bestAllFace;
    for (let orderIndex = 0; orderIndex < styleOrder.length; orderIndex += 1) {
      const slot = FACE_STYLE_SLOTS[styleOrder[orderIndex]];
      if (slot === undefined) continue;
      const picked = poolFaces[slot];
      if (picked !== null) {
        result = picked;
        break;
      }
    }
    storeFaceMatchMemo(faces, memoKey, result);
    return result;
  } catch (_err) {
    return null;
  }
}

export function filterFacesForCodePoint(faces, codePoint) {
  try {
    if (!Array.isArray(faces)) return [];
    const cp = normalizeCodePoint(codePoint);
    if (cp === null) return faces.slice();
    const out = [];
    for (const face of faces) {
      try {
        if (face && typeof face === 'object' && faceCoversCodePoint(face, cp)) out.push(face);
      } catch (_err) {
        // hostile face object: skip
      }
    }
    return out;
  } catch (_err) {
    return [];
  }
}

function resolveDescriptorBytes(raw, bytesByUrl) {
  const rawBytes = raw.bytes !== undefined
    ? raw.bytes
    : (raw.fontBytes !== undefined ? raw.fontBytes : raw.data);
  const direct = binaryBytes(rawBytes);
  if (direct && direct.byteLength > 0) return direct;
  const pick = pickFontFaceSource(raw.src !== undefined ? raw.src : raw.source);
  if (pick) {
    const fromMap = binaryBytes(bytesForUrl(bytesByUrl, pick.url));
    if (fromMap && fromMap.byteLength > 0) return fromMap;
  }
  return direct;
}

function normalizeFaceDescriptor(raw, index, defaults, labelPrefix = 'options.fontFaces', bytesByUrl) {
  const label = `${labelPrefix}[${index}]`;
  if (!isPlainObject(raw)) {
    throw invalid(`${label} must be an object face descriptor { family, bytes, weight?, style?, faceIndex? }`);
  }
  const familySource = raw.family !== undefined ? raw.family
    : (raw.fontFamily !== undefined ? raw.fontFamily
      : (raw['font-family'] !== undefined ? raw['font-family'] : raw.name));
  const family = normalizeFaceFamily(familySource, label);
  const bytes = resolveDescriptorBytes(raw, bytesByUrl);
  if (!bytes || bytes.byteLength === 0) {
    throw invalid(`${label}.bytes must be non-empty binary data (Uint8Array, ArrayBuffer or view)`);
  }
  const weightRaw = raw.weight !== undefined ? raw.weight
    : (raw.fontWeight !== undefined ? raw.fontWeight : raw['font-weight']);
  const weightRangeRaw = raw.weightRange !== undefined
    ? raw.weightRange
    : (raw.fontWeightRange !== undefined ? raw.fontWeightRange : weightRaw);
  const weightRange = normalizeFaceWeightRange(weightRangeRaw, label, defaults.weightRange ?? defaults.weight);
  const styleParsed = normalizeFaceStyleAngle(
    raw.style !== undefined ? raw.style
      : (raw.fontStyle !== undefined ? raw.fontStyle : raw['font-style']),
    label,
    defaults.style,
  );
  const unicodeRaw = raw.unicodeRange !== undefined
    ? raw.unicodeRange
    : (raw['unicode-range'] !== undefined ? raw['unicode-range'] : raw.unicodeRanges);
  const unicodeRange = unicodeRaw === undefined || unicodeRaw === null
    ? DEFAULT_UNICODE_RANGE
    : normalizeUnicodeRange(unicodeRaw, `${label}.unicodeRange`);
  const faceIndex = normalizeFaceIndex(raw.faceIndex !== undefined ? raw.faceIndex : raw.index, label);
  const stretchRaw = raw.stretch !== undefined ? raw.stretch : raw['font-stretch'];
  const srcValue = raw.src !== undefined ? raw.src : raw.source;
  const srcItems = typeof srcValue === 'string' ? parseFontFaceSrc(srcValue) : [];
  const srcPick = typeof srcValue === 'string' ? pickFontFaceSource(srcValue) : null;
  return Object.freeze({
    family,
    familyKey: family.toLowerCase(),
    weight: weightRange.min,
    weightMin: weightRange.min,
    weightMax: weightRange.max,
    weightRange: `${weightRange.min} ${weightRange.max}`,
    style: styleParsed.style,
    styleAngle: styleParsed.angle,
    unicodeRange,
    stretch: normalizeStretchValue(stretchRaw),
    faceIndex,
    bytes,
    url: srcPick ? srcPick.url : (typeof raw.url === 'string' && raw.url.trim() !== '' ? raw.url.trim() : null),
    format: srcPick ? srcPick.format : (typeof raw.format === 'string' && raw.format.trim() !== '' ? raw.format.trim().toLowerCase() : null),
    src: typeof srcValue === 'string' ? srcValue : null,
    urls: srcItems.filter((item) => item.kind === 'url').map((item) => item.url),
    sizePx: defaults.sizePx,
    sourceIndex: index,
  });
}

function namesFromFamilySpec(spec, label) {
  if (typeof spec === 'string') {
    let names;
    try {
      names = parseFontFamilyList(spec);
    } catch (err) {
      throw invalid(`${label} is not a valid CSS font-family value: ${errorMessage(err)}`, { cause: err });
    }
    if (!names || names.length === 0) throw invalid(`${label} must name at least one family`);
    return names;
  }
  if (Array.isArray(spec)) {
    const out = [];
    for (let i = 0; i < spec.length; i += 1) {
      const item = spec[i];
      if (typeof item !== 'string' || item.trim() === '') {
        throw invalid(`${label}[${i}] must be a non-empty family name string`);
      }
      out.push(item.trim().replace(/^['"]|['"]$/g, ''));
    }
    if (out.length === 0) throw invalid(`${label} must name at least one family`);
    return out;
  }
  throw invalid(`${label} must be a CSS font-family string or an array of family names`);
}

function normalizeFamilyDescriptor(entry, index, defaults) {
  const label = `options.fontFamilies[${index}]`;
  let names;
  let embeddedFace = null;
  if (typeof entry === 'string' || Array.isArray(entry)) {
    names = namesFromFamilySpec(entry, label);
  } else if (isPlainObject(entry)) {
    const familySpec = entry.family !== undefined
      ? entry.family
      : (entry.name !== undefined ? entry.name : (entry.families !== undefined ? entry.families : entry.chain));
    if (familySpec === undefined) {
      throw invalid(`${label} must define family/name/families/chain`);
    }
    names = namesFromFamilySpec(familySpec, `${label}.family`);
    const fallbackRaw = entry.fallback !== undefined ? entry.fallback : entry.fallbacks;
    if (fallbackRaw !== undefined && fallbackRaw !== null) {
      const fallbackNames = namesFromFamilySpec(fallbackRaw, `${label}.fallback`);
      names = names.concat(fallbackNames);
    }
    const rawBytes = entry.bytes !== undefined
      ? entry.bytes
      : (entry.fontBytes !== undefined ? entry.fontBytes : entry.data);
    if (rawBytes !== undefined && rawBytes !== null) {
      if (names.length === 0) throw invalid(`${label} carrying bytes must define a family`);
      embeddedFace = normalizeFaceDescriptor(
        {
          family: names[0],
          bytes: rawBytes,
          weight: entry.weight !== undefined ? entry.weight
            : (entry.fontWeight !== undefined ? entry.fontWeight : entry['font-weight']),
          weightRange: entry.weightRange !== undefined ? entry.weightRange : entry.fontWeightRange,
          style: entry.style !== undefined ? entry.style
            : (entry.fontStyle !== undefined ? entry.fontStyle : entry['font-style']),
          src: entry.src !== undefined ? entry.src : entry.source,
          url: entry.url,
          format: entry.format,
          unicodeRange: entry.unicodeRange !== undefined
            ? entry.unicodeRange
            : (entry['unicode-range'] !== undefined ? entry['unicode-range'] : entry.unicodeRanges),
          stretch: entry.stretch !== undefined ? entry.stretch : entry['font-stretch'],
          faceIndex: entry.faceIndex !== undefined ? entry.faceIndex : entry.index,
        },
        0,
        defaults,
        `${label}.face`,
      );
    }
  } else {
    throw invalid(`${label} must be a string, array of names or descriptor object`);
  }
  return { names, embeddedFace };
}

/**
 * Normalize `options.fontFaces` / `options.fontFamilies` (+ optional `options.fontBytes`).
 * Returns null when neither new option is present, signalling the legacy single-face path.
 *
 * @param {object} options
 * @returns {null | {
 *   faces: Array<object>,
 *   matchBestFace: function,
 *   filterFacesForCodePoint: function,
 *   fallbackFamilies: string[],
 *   defaultChain: string[],
 *   defaultFamily: string,
 *   defaultWeight: number,
 *   defaultStyle: string,
 *   stack: object,
 *   allFaces: Array<object>
 * }}
 */
export function normalizeFontFaceOptions(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const hasFontFaces = opts.fontFaces !== undefined && opts.fontFaces !== null;
  const hasFontFamilies = opts.fontFamilies !== undefined && opts.fontFamilies !== null;
  const hasFontFaceCss = typeof opts.fontFaceCss === 'string' && opts.fontFaceCss.trim() !== '';
  if (!hasFontFaces && !hasFontFamilies && !hasFontFaceCss) return null;

  const defaultWeightRange = normalizeFaceWeightRange(opts.defaultFontWeight, 'options.defaultFontWeight', 400);
  const defaults = {
    sizePx: Number.isFinite(Number(opts.defaultFontSizePx)) && Number(opts.defaultFontSizePx) > 0
      ? Number(opts.defaultFontSizePx)
      : 16,
    weight: defaultWeightRange.min,
    weightRange: defaultWeightRange,
    style: normalizeFaceStyleAngle(opts.defaultFontStyle, 'options.defaultFontStyle', 'normal').style,
  };

  const bytesByUrl = opts.bytesByUrl !== undefined ? opts.bytesByUrl : null;
  const faces = [];
  if (typeof opts.fontFaceCss === 'string' && opts.fontFaceCss.trim() !== '') {
    const cssFaces = parseFontFaceCss(opts.fontFaceCss, bytesByUrl);
    for (let i = 0; i < cssFaces.length; i += 1) {
      const descriptor = cssFaces[i];
      if (!descriptor.bytes) continue;
      faces.push(normalizeFaceDescriptor(descriptor, i, defaults, 'options.fontFaceCss', bytesByUrl));
    }
  }
  if (hasFontFaces) {
    if (!Array.isArray(opts.fontFaces)) {
      throw invalid('options.fontFaces must be an array of face descriptors');
    }
    for (let i = 0; i < opts.fontFaces.length; i += 1) {
      faces.push(normalizeFaceDescriptor(opts.fontFaces[i], i, defaults, 'options.fontFaces', bytesByUrl));
    }
  }

  const fallbackFamilies = [];
  const seenFallback = new Set();
  const pushFallback = (name) => {
    const key = name.trim().toLowerCase();
    if (!key || seenFallback.has(key)) return;
    seenFallback.add(key);
    fallbackFamilies.push(name.trim());
  };
  if (hasFontFamilies) {
    const list = Array.isArray(opts.fontFamilies) ? opts.fontFamilies : [opts.fontFamilies];
    for (let i = 0; i < list.length; i += 1) {
      const normalized = normalizeFamilyDescriptor(list[i], i, defaults);
      for (const name of normalized.names) pushFallback(name);
      if (normalized.embeddedFace) {
        const embedded = normalized.embeddedFace;
        const duplicate = faces.some((face) => face.familyKey === embedded.familyKey
          && face.weight === embedded.weight
          && face.weightMin === embedded.weightMin
          && face.weightMax === embedded.weightMax
          && face.style === embedded.style
          && face.faceIndex === embedded.faceIndex
          && face.bytes === embedded.bytes);
        if (!duplicate) faces.push(embedded);
      }
    }
  }

  const explicitFamily = typeof opts.fontFamily === 'string' && opts.fontFamily.trim() !== ''
    ? normalizeFaceFamily(opts.fontFamily, 'options.fontFamily')
    : null;

  // Legacy `fontBytes` participates as an additional face when multi-face options are active.
  if (opts.fontBytes !== undefined && opts.fontBytes !== null) {
    const bytes = binaryBytes(opts.fontBytes);
    if (!bytes || bytes.byteLength === 0) {
      throw invalid('options.fontBytes must be non-empty binary data');
    }
    const family = explicitFamily || (fallbackFamilies.length > 0 ? fallbackFamilies[0] : (faces[0] ? faces[0].family : 'font'));
    const duplicate = faces.some((face) => face.familyKey === family.toLowerCase()
      && face.weight === defaults.weight
      && face.style === defaults.style
      && face.faceIndex === normalizeFaceIndex(opts.faceIndex, 'options.faceIndex')
      && face.bytes === bytes);
    if (!duplicate) {
      faces.push(Object.freeze({
        family,
        familyKey: family.toLowerCase(),
        weight: defaults.weight,
        weightMin: defaults.weightRange.min,
        weightMax: defaults.weightRange.max,
        weightRange: `${defaults.weightRange.min} ${defaults.weightRange.max}`,
        style: defaults.style,
        styleAngle: 0,
        unicodeRange: DEFAULT_UNICODE_RANGE,
        stretch: null,
        faceIndex: normalizeFaceIndex(opts.faceIndex, 'options.faceIndex'),
        bytes,
        sizePx: defaults.sizePx,
        sourceIndex: faces.length,
      }));
    }
  }

  if (faces.length === 0) {
    throw invalid('options.fontFaces/options.fontFamilies require at least one face descriptor with binary bytes');
  }

  const defaultFamily = explicitFamily || (fallbackFamilies.length > 0 ? fallbackFamilies[0] : faces[0].family);
  const defaultChain = [];
  const seenChain = new Set();
  const chainFamilies = hasFontFamilies ? fallbackFamilies : faces.map((face) => face.family);
  for (const name of [defaultFamily, ...chainFamilies]) {
    const key = name.toLowerCase();
    if (seenChain.has(key)) continue;
    seenChain.add(key);
    defaultChain.push(name);
  }

  let stack;
  try {
    stack = createFontStack({ faces: faces.slice() });
  } catch (err) {
    throw invalid(`options.fontFaces/options.fontFamilies were rejected by the font stack matcher: ${errorMessage(err)}`, { cause: err });
  }

  return {
    faces: faces.slice(),
    matchBestFace: (matchOptions) => matchBestFontFace(faces, matchOptions),
    filterFacesForCodePoint: (codePoint) => filterFacesForCodePoint(faces, codePoint),
    fallbackFamilies: fallbackFamilies.slice(),
    defaultChain,
    defaultFamily,
    defaultWeight: defaults.weight,
    defaultStyle: defaults.style,
    stack,
    allFaces: faces.slice(),
  };
}

function normalizeCodePoint(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0x10ffff) return value;
  if (typeof value === 'string' && value.length > 0) {
    const cp = value.codePointAt(0);
    if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff) return cp;
  }
  return null;
}

function familyNamesOf(familyList, fallbackNames) {
  if (familyList === undefined || familyList === null || familyList === '') return fallbackNames.slice();
  if (Array.isArray(familyList)) {
    const names = familyList
      .filter((name) => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim().replace(/^['"]|['"]$/g, ''));
    return names.length > 0 ? names : fallbackNames.slice();
  }
  if (typeof familyList === 'string') {
    try {
      const names = parseFontFamilyList(familyList);
      if (names && names.length > 0) return names;
    } catch (_parseError) {
      // Fall through to raw trim / default chain.
    }
    const trimmed = familyList.trim().replace(/^['"]|['"]$/g, '');
    return trimmed ? [trimmed] : fallbackNames.slice();
  }
  return fallbackNames.slice();
}

/**
 * Create the chain/coverage resolver over a normalized multi-face configuration.
 *
 * @param {ReturnType<typeof normalizeFontFaceOptions>} config
 * @returns {{
 *   faces: Array<object>,
 *   fallbackNames: string[],
 *   defaultChainNames: string[],
 *   defaultFamily: string,
 *   chainFor: function,
 *   coverageOf: function,
 *   pickCovering: function,
 *   faceForCodePoint: function,
 *   pickBestFace: function,
 *   filterForCodePoint: function,
 *   descriptorOf: function,
 *   size: number
 * }}
 */
export function createMultiFaceResolver(config) {
  if (!isPlainObject(config) || !config.stack) {
    throw invalid('createMultiFaceResolver: normalized font face configuration is required');
  }
  const { stack, faces, fallbackFamilies, defaultChain, defaultFamily } = config;
  const effectiveFallback = defaultChain && defaultChain.length > 0 ? defaultChain.slice() : [defaultFamily];
  const chainCache = new Map();
  const coverageCache = new WeakMap();
  const CHAIN_CACHE_LIMIT = 512;

  function resolveList(names, weight, style) {
    const out = [];
    if (!Array.isArray(names) || names.length === 0) return out;
    try {
      const resolved = stack.resolveChain(names, { weight, style });
      if (Array.isArray(resolved)) {
        for (const face of resolved) {
          if (face && typeof face === 'object') out.push(face);
        }
      }
    } catch (_resolveError) {
      // Invalid chain input: treated as no match.
    }
    for (const name of names) {
      const key = normalizeFaceFamilyKey(name);
      if (!key) continue;
      for (const face of faces) {
        if (face && typeof face === 'object'
          && safeFaceFamilyKey(face) === key
          && !out.includes(face)) {
          out.push(face);
        }
      }
    }
    return out;
  }

  function chainFor(familyList, weight = 400, style = 'normal') {
    const names = familyNamesOf(familyList, effectiveFallback);
    const cacheKey = `${names.join('\u0001').toLowerCase()}|${weight}|${style}`;
    const cached = chainCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const chain = [];
    const seen = new Set();
    const push = (face) => {
      if (!face || seen.has(face)) return;
      seen.add(face);
      chain.push(face);
    };
    for (const face of resolveList(names, weight, style)) push(face);
    for (const face of resolveList(effectiveFallback, weight, style)) push(face);
    if (chain.length === 0 && faces.length > 0) {
      try {
        const best = matchFontFace(faces, { weight, style });
        if (best) push(best);
      } catch (_matchError) {
        // No faces matchable for this weight/style via direct match.
      }
    }
    if (chainCache.size >= CHAIN_CACHE_LIMIT) chainCache.clear();
    chainCache.set(cacheKey, chain);
    return chain;
  }

  function coverageOf(face, codePoint) {
    const cp = normalizeCodePoint(codePoint);
    if (cp === null || !face || typeof face !== 'object') return null;
    let byCp = coverageCache.get(face);
    if (!byCp) {
      byCp = new Map();
      coverageCache.set(face, byCp);
    }
    if (byCp.has(cp)) return byCp.get(cp);
    let covered;
    try {
      const result = stack.hasCodePoint(face, cp);
      if (result && typeof result.then === 'function') covered = null;
      else covered = result === true ? true : (result === false ? false : null);
    } catch (_coverageError) {
      const code = _coverageError && _coverageError.code;
      if (code === FONT_STACK_ERROR.UNSUPPORTED_CMAP || code === FONT_STACK_ERROR.INVALID_FONT_BYTES
        || code === FONT_STACK_ERROR.CMAP_UNAVAILABLE || code === FONT_STACK_ERROR.INVALID_FACE) {
        covered = null;
      } else {
        covered = null;
      }
    }
    byCp.set(cp, covered);
    return covered;
  }

  function pickCovering(chain, codePoint) {
    if (!Array.isArray(chain) || chain.length === 0) return null;
    const cp = normalizeCodePoint(codePoint);
    if (cp === null) return chain[0];
    const eligible = filterFacesForCodePoint(chain, cp);
    if (eligible.length === 0) return null;
    let firstUnknown = null;
    for (const face of eligible) {
      const covered = coverageOf(face, cp);
      if (covered === true) return face;
      if (covered === null && firstUnknown === null) firstUnknown = face;
    }
    return firstUnknown;
  }

  function orderedFacesForCodePoint(familyList, codePoint) {
    const names = familyNamesOf(familyList, effectiveFallback);
    const rankByKey = new Map();
    const noteRank = (name, rank) => {
      const key = normalizeFaceFamilyKey(name);
      if (key && !rankByKey.has(key)) rankByKey.set(key, rank);
    };
    names.forEach((name, index) => noteRank(name, index));
    effectiveFallback.forEach((name, index) => noteRank(name, 1000 + index));
    const listed = faces.filter((face) => {
      if (!face || typeof face !== 'object') return false;
      return rankByKey.has(safeFaceFamilyKey(face));
    });
    const filtered = filterFacesForCodePoint(listed, codePoint);
    return filtered
      .slice()
      .sort((a, b) => {
        const rankA = rankByKey.get(safeFaceFamilyKey(a));
        const rankB = rankByKey.get(safeFaceFamilyKey(b));
        if (rankA !== rankB) return rankA - rankB;
        return faces.indexOf(a) - faces.indexOf(b);
      });
  }

  function faceForCodePoint(familyList, matchOptions = {}, codePoint) {
    const opts = isPlainObject(matchOptions) ? matchOptions : {};
    const weight = opts.weight === undefined ? 400 : clampFontWeight(opts.weight);
    const style = opts.style === undefined ? 'normal' : normalizeStyleForMatch(opts.style);
    const chain = chainFor(familyList, weight, style);
    const cp = normalizeCodePoint(codePoint);
    if (cp !== null) {
      const ordered = orderedFacesForCodePoint(familyList, cp);
      if (ordered.length > 0) {
        const picked = pickCovering(ordered, cp);
        if (picked) return picked;
        const best = matchBestFontFace(ordered, { weight, style });
        if (best) return best;
        return ordered[0];
      }
      const filtered = filterFacesForCodePoint(chain, cp);
      if (filtered.length > 0) {
        const picked = pickCovering(filtered, cp);
        if (picked) return picked;
        const best = matchBestFontFace(filtered, { weight, style });
        if (best) return best;
        return filtered[0];
      }
    }
    return pickCovering(chain, codePoint) || chain[0] || null;
  }

  function descriptorOf(face, sizePx) {
    const resolvedSize = Number.isFinite(Number(sizePx)) && Number(sizePx) > 0 ? Number(sizePx) : 16;
    if (!face || typeof face !== 'object') {
      return { family: defaultFamily, weight: 400, style: 'normal', sizePx: resolvedSize };
    }
    return {
      family: face.family,
      weight: face.weight,
      style: face.style,
      sizePx: resolvedSize,
    };
  }

  function pickBestFace(familyList, matchOptions = {}) {
    const opts = isPlainObject(matchOptions) ? matchOptions : {};
    const weight = opts.weight === undefined ? 400 : clampFontWeight(opts.weight);
    const style = opts.style === undefined ? 'normal' : normalizeStyleForMatch(opts.style);
    const cp = normalizeCodePoint(opts.codePoint);
    const chain = chainFor(familyList, weight, style);
    if (cp !== null) {
      const ordered = orderedFacesForCodePoint(familyList, cp);
      if (ordered.length > 0) {
        const best = matchBestFontFace(ordered, { weight, style });
        if (best) return best;
        return ordered[0];
      }
      const filtered = filterFacesForCodePoint(chain, cp);
      if (filtered.length > 0) {
        const best = matchBestFontFace(filtered, { weight, style });
        if (best) return best;
      }
      return null;
    }
    const best = matchBestFontFace(chain, { weight, style });
    if (best) return best;
    return chain[0] || null;
  }

  function filterForCodePoint(chain, codePoint) {
    return filterFacesForCodePoint(chain, codePoint);
  }

  return {
    faces: faces.slice(),
    fallbackNames: fallbackFamilies.slice(),
    defaultChainNames: effectiveFallback.slice(),
    defaultFamily,
    chainFor,
    coverageOf,
    pickCovering,
    faceForCodePoint,
    pickBestFace,
    filterForCodePoint,
    descriptorOf,
    size: faces.length,
  };
}

export default normalizeFontFaceOptions;
