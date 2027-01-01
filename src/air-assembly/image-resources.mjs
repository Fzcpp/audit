/**
 * Image resource integration for the AIR1 runtime assembly.
 *
 * `options.images` descriptors are decoded through `platform.decodeImage` (or an injected
 * `options.decodeImage` / descriptor `decodeImage` hook; `options.env.decodeImage` is the fallback
 * decoder when the platform decoder is unavailable, rejects, or returns an invalid decoded image —
 * explicit descriptor / `options.decodeImage` overrides are not masked by that fallback),
 * uploaded as RGBA8 textures through the assembly texture pipeline (`createImageTexture`), and
 * registered in a merged resource map that air-runtime's render plan uses for `<img src>` and
 * side-table image lookups.
 *
 * Descriptor shapes accepted by `options.images`:
 *   - array of entries; an entry may be a URL string, binary bytes considered encoded image data,
 *     or an object descriptor:
 *       { src, bytes? | image?+width?+height?, aliases?: string[],
 *         filter?: 'linear'|'nearest', wrap?: 'clamp'|'repeat', decodeImage?: function }
 *   - Map / plain object: keys are `src` values, values are descriptor objects, strings (the string
 *     value is the decode source input — URL / resolved against `options.baseUrl` — while the key
 *     stays the published `src` and an alias when different) or binary encoded bytes (the key
 *     supplies `src` when the value has none).
 *   - a single URL string is treated as a one-entry list.
 * Pre-decoded descriptors (`image` + explicit positive width/height) skip decoding and go straight
 * to texture creation. Relative string sources (`src` or keyed string values without a scheme) are
 * resolved against an absolute `options.baseUrl` before being handed to the decoder (sources are
 * otherwise passed trimmed); the declared `src` and alias keys stay verbatim for render-plan
 * lookups.
 *
 * CSS-valued sources: a `url(...)` wrapper around the URL is unpacked (quoted contents keep
 * spaces and parentheses intact, CSS escapes decode, and unquoted contents keep balanced
 * parentheses such as `icon(1).png` and `data:` payloads), while pure gradient functions
 * (`linear-gradient(...)`, `radial-gradient(...)`, `conic-gradient(...)` and their
 * `repeating-` / vendor forms), `none`, and empty/malformed `url()` are not fetchable image
 * resources: `normalizeImageDescriptors` drops them instead of handing them to the decoder, so
 * they create no texture or resource entry (a mixed layer list still yields its `url()` layers).
 * Shorthand/mixed layer text (`url(a.png) no-repeat`, `linear-gradient(...), url(b.png)`)
 * is not a bare `url()` token (`extractCssUrlTarget` stays bare-token strict), but its first
 * well-formed `url()` target is fetchable (`firstCssUrlTargetOf` /
 * `fetchableImageSourceOf` / resolution), so the layer is extracted instead of dropped
 * whole. A keyed string value that is unusable (gradient/`none`/empty `url()`) falls back
 * to a usable key at decode time — the key decodes and publishes; it is never silently
 * skipped. Duplicate resolved URLs share the first decoded texture handle/entry only when
 * the decode contract also matches (same decode hook identity — distinct per-descriptor
 * `decodeImage` hooks are separate caller contracts — and same width/height hints, which
 * feed decoder-dimension fallbacks); every `src`/alias key of a later duplicate still
 * publishes to that shared entry. `load()` entries/`getStats().loaded` count every
 * descriptor including duplicates, while `getEntries()`/`getStats().pages` list only the
 * unique pages actually uploaded.
 *
 * Page id space: decoded image textures are bound under reserved page ids
 * `IMAGE_PAGE_BASE + index` (65536+), clear of the glyph atlas page ids allocated by air-font
 * (0..). Render-plan items carry this id as `textureRef` / `texOrAtlasPage`, and the assembly
 * texture pipeline resolves it to the texture-manager handle.
 *
 * Resource map merge: user-supplied `options.resourceMap` entries always win; decoded image
 * entries are added only for `src` keys (and aliases) the user map does not already resolve.
 * Plain object maps keep their prototype/own keys; Map maps are copied into a new Map.
 *
 * Failure semantics: decoding/upload errors resolve the load result as `{ ok: false, error }`;
 * the assembly keeps frames fail-closed (IMAGE_DECODE_FAILED) instead of drawing with missing
 * image textures. Pending loads hold scheduled frames (images-pending).
 *
 * Intrinsic dimension exposure (layout `aspect-ratio: auto` and render-plan `object-fit` read
 * `naturalWidth`/`naturalHeight`, and `{ width, height }` for `getIntrinsicSize` hooks):
 *   - Element-like handles (`createImageElementLike` / `loader.createImageElement`) expose
 *     integer `naturalWidth`/`naturalHeight`: both `0` before `src`, while pending, on empty
 *     reset and after a failed/broken load; both positive integers once loaded. Decoded
 *     dimensions must be positive on both axes after integer truncation (otherwise the load
 *     fails as broken with `0`/`0`, never partial `0xH` or NaN/negative values). `width`/`height`
 *     on these handles are authored attribute mirrors, not intrinsic dimensions.
 *   - Batch resource entries (`loader.resourceMap[src]`, aliases, `loader.getEntries()`) are
 *     published only after decode AND texture upload succeed, carrying positive integer
 *     `width`/`height` and `naturalWidth`/`naturalHeight`. Before decode completes or after a
 *     decode/upload failure the descriptor's keys are absent from `loader.resourceMap` (unless
 *     supplied by the caller's `resourceMap`, which always wins) — documented absent, never
 *     NaN/negative, and never a placeholder entry that would shadow node `naturalWidth` readback.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import { parseUrl, resolveUrl } from '../air-webhost/url.mjs';
import { splitValueTokens } from '../air-style/value-tokenize.mjs';
import {
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../air-style/value-core-adapter.mjs';

/** Reserved page-id base for decoded image textures (glyph atlas pages start at 0). */
export const IMAGE_PAGE_BASE = 0x10000;

// M88: the <position> edge keywords probed on every object-position token
// (per image, per axis). Module scope instead of a fresh array literal +
// linear `.includes()` scan per call; contents identical, read-only.
const POSITION_KEYWORDS = new Set(['left', 'right', 'top', 'bottom', 'center', 'start', 'end']);

const GRADIENT_FUNCTION_RE = /^(?:-webkit-|-moz-|-o-)?(?:repeating-)?(?:linear-gradient|radial-gradient|conic-gradient)\s*\(/i;

/**
 * True when a trimmed CSS image value names no fetchable raster resource: a
 * gradient function (`linear-gradient(...)`, `radial-gradient(...)`,
 * `conic-gradient(...)`, their `repeating-` forms, and vendor-prefixed
 * spellings) or the `none` keyword. Such values paint procedurally (or not
 * at all) and must never be handed to an image decoder as URLs — doing so
 * resolves them as relative paths against the base and leaves the real
 * background layer black/missing.
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isNonFetchableImageValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'none') return true;
  if (!GRADIENT_FUNCTION_RE.test(trimmed)) return false;
  // Mixed layer text (`linear-gradient(...), url(b.png)`) starts with a
  // gradient but is not a *pure* gradient value: its `url()` layer remains
  // fetchable (see `firstCssUrlTargetOf`). A pure gradient has balanced
  // parentheses closing at end-of-string; anything after the closing paren
  // (a comma layer separator, shorthand keywords, ...) means mixed text.
  // Scan from the opening `(` (the regex guarantees one exists); depth then
  // starts at 1 and the matching close is the first index returning to 0.
  const open = trimmed.indexOf('(');
  if (open === -1) return true;
  let depth = 1;
  let inString = null;
  for (let i = open + 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") inString = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      // Pure gradient (nothing after the matching close) is non-fetchable;
      // trailing layer text means mixed/shorthand content, not pure.
      if (depth === 0) return trimmed.slice(i + 1).trim() === '';
    }
  }
  return true;
}

function consumeCssEscapeAt(text, i) {
  // CSS escape at text[i] === '\\': hex escapes (1-6 digits plus one optional
  // whitespace terminator) decode to that code point; any other escaped char
  // stands for itself. Returns { text, width } or null when '\\' is last.
  if (i + 1 >= text.length) return null;
  const next = text[i + 1];
  if (/[0-9A-Fa-f]/.test(next)) {
    let j = i + 1;
    let hex = '';
    while (j < text.length && hex.length < 6 && /[0-9A-Fa-f]/.test(text[j])) {
      hex += text[j];
      j += 1;
    }
    if (j < text.length && /[ \t\n\r\f]/.test(text[j])) j += 1;
    const code = parseInt(hex, 16);
    const replacement = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
    return { text: replacement ? '\ufffd' : String.fromCodePoint(code), width: j - i };
  }
  if (next === '\n' || next === '\r' || next === '\f') {
    return { text: '', width: next === '\r' && text[i + 2] === '\n' ? 3 : 2 };
  }
  return { text: next, width: 2 };
}

/**
 * Unpack a bare CSS `url(...)` token into its target string, or null when
 * `value` is not a bare `url()` token. Quoted contents keep their text
 * verbatim (spaces, parentheses and commas inside the quotes are data, not
 * delimiters; CSS escapes decode). Unquoted contents keep balanced
 * parentheses (`icon(1).png`, `data:image/svg+xml,...(x)...`) and CSS
 * escapes, stopping at the `)` that closes the function. Trailing garbage
 * after the closing paren (or a missing closing paren/quote) yields null.
 *
 * @param {*} value
 * @returns {string|null}
 */
export function extractCssUrlTarget(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length < 5 || text.slice(0, 4).toLowerCase() !== 'url(') return null;
  let i = 4;
  while (i < text.length && /[ \t\n\r\f]/.test(text[i])) i += 1;
  let href = '';
  if (text[i] === '"' || text[i] === "'") {
    const quote = text[i];
    i += 1;
    let closed = false;
    while (i < text.length) {
      const ch = text[i];
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      if (ch === '\\') {
        const escape = consumeCssEscapeAt(text, i);
        if (escape === null) return null;
        href += escape.text;
        i += escape.width;
        continue;
      }
      href += ch;
      i += 1;
    }
    if (!closed) return null;
  } else {
    let depth = 0;
    let closed = false;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '(') {
        depth += 1;
        href += ch;
        i += 1;
        continue;
      }
      if (ch === ')') {
        if (depth === 0) {
          closed = true;
          break;
        }
        depth -= 1;
        href += ch;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        const escape = consumeCssEscapeAt(text, i);
        if (escape === null) return null;
        href += escape.text;
        i += escape.width;
        continue;
      }
      href += ch;
      i += 1;
    }
    if (!closed) return null;
    href = href.trim();
  }
  while (i < text.length && /[ \t\n\r\f]/.test(text[i])) i += 1;
  if (text[i] === ')') i += 1;
  else if (href === '' && text.slice(i).trim() === '') return '';
  else return null;
  if (text.slice(i).trim() !== '') return null;
  return href;
}

/**
 * The target of the first well-formed `url(...)` token in mixed CSS layer
 * text (`url(a.png) no-repeat`, `linear-gradient(...), url(b.png) center`),
 * or null when no non-empty well-formed token exists. `extractCssUrlTarget`
 * stays bare-token strict; this scanner reuses it on the smallest prefix
 * ending at each `)`, so quoted, balanced-parenthesis and escaped contents
 * (`icon(1).png`, `data:` payloads) are tried intact and never truncated at
 * an inner `)`. A `url(` immediately preceded by an identifier character
 * (e.g. `myurl(`) is not a token. Plain bare paths/`data:` URLs are not
 * scanned here — callers route those through the trimmed source directly.
 * An empty token (`url()`) does not stop the search by itself: a later
 * well-formed `url(...)` in the same text still counts.
 *
 * @param {*} value
 * @returns {string|null}
 */
export function firstCssUrlTargetOf(value) {
  if (typeof value !== 'string') return null;
  const tokenRe = /url\(/gi;
  let match = tokenRe.exec(value);
  while (match !== null) {
    const idx = match.index;
    const before = idx > 0 ? value[idx - 1] : '';
    if (!/[A-Za-z0-9_-]/.test(before)) {
      for (let end = value.indexOf(')', idx + 4); end !== -1; end = value.indexOf(')', end + 1)) {
        // Skip candidates whose prefix would swallow a nested `url(` token
        // beginning inside this one (e.g. `url(url(b.png))`); the inner
        // token is tried on its own iteration instead.
        const inner = value.indexOf('url(', idx + 4);
        if (inner !== -1 && inner < end) break;
        const target = extractCssUrlTarget(value.slice(idx, end + 1));
        if (target !== null && target.trim() !== '') return target;
        // Empty well-formed target: this token is closed, stop extending —
        // outer loop continues with the next token.
        if (target !== null) break;
      }
    }
    match = tokenRe.exec(value);
  }
  return null;
}

/**
 * True when a trimmed string source carries no fetchable image: empty text,
 * a gradient/`none` value, or an empty/malformed `url()` wrapper (including
 * a whitespace-only quoted target). Data URLs and ordinary relative/absolute
 * paths are fetchable.
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isEmptyImageSource(value) {
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  if (isNonFetchableImageValue(trimmed)) return true;
  // Mixed text containing any `url(` is fetchable only through a
  // well-formed token; otherwise it is a malformed wrapper (dropped).
  // This also covers multi-layer gradient-only text (`linear-gradient(...),
  // radial-gradient(...)`), which `isNonFetchableImageValue` deliberately
  // classifies as mixed (trailing layers) — with no `url(` present such
  // text is still gradient-only and empty here.
  if (/url\(/i.test(trimmed)) {
    const target = extractCssUrlTarget(trimmed);
    if (target !== null && target.trim() !== '') return false;
    if (target !== null) {
      // Bare empty `url()` / `url("   ")`: still check for a later token in
      // the same text (`url(), url(b.png)` shorthand) before calling empty.
      return firstCssUrlTargetOf(trimmed) === null;
    }
    return firstCssUrlTargetOf(trimmed) === null;
  }
  if (/gradient\s*\(/i.test(trimmed)) return true;
  return false;
}

/**
 * The fetchable URL carried by a string source: unpacks a bare `url(...)`
 * wrapper (quotes stripped, escapes decoded, balanced parentheses kept) and
 * otherwise returns the trimmed source. Mixed/shorthand layer text
 * (`url(a.png) no-repeat`, `linear-gradient(...), url(b.png)`) yields its
 * first well-formed `url()` target. Gradient/`none`/empty values (and bare
 * `url()` wrappers with no fetchable target) have no fetchable URL and
 * yield null here; a malformed bare `url(...)` wrapper with no well-formed
 * token inside yields the trimmed text itself so callers can surface it for
 * diagnostics.
 *
 * @param {*} value
 * @returns {string|null}
 */
export function fetchableImageSourceOf(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || isNonFetchableImageValue(trimmed)) return null;
  if (/^url\(/i.test(trimmed)) {
    const target = extractCssUrlTarget(trimmed);
    if (target !== null) return target.trim() === '' ? null : target;
    return firstCssUrlTargetOf(trimmed) ?? trimmed;
  }
  if (/url\(/i.test(trimmed)) {
    const target = firstCssUrlTargetOf(trimmed);
    if (target !== null) return target;
    return null;
  }
  return trimmed;
}

/**
 * Resolve a string image source against `baseUrl`. Absolute URLs (any scheme, including
 * `data:`) are returned trimmed as-is; relative sources resolve only when `baseUrl` is an
 * absolute URL, otherwise the trimmed source is used verbatim. A bare `url(...)` wrapper is
 * unpacked first, so quoted targets with spaces/parentheses and `data:` payloads containing
 * parentheses resolve intact instead of being truncated at the first inner `)`. Pure
 * gradient/`none`/empty values have no fetchable URL and pass through trimmed (callers that
 * build decode work must filter them via `isEmptyImageSource` first). Non-strings pass through.
 *
 * @param {*} src
 * @param {string|null|undefined} baseUrl
 * @returns {*}
 */
export function resolveImageSource(src, baseUrl) {
  if (typeof src !== 'string') return src;
  const trimmed = src.trim();
  if (trimmed === '') return src;
  const target = fetchableImageSourceOf(trimmed);
  if (target === null) return trimmed;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return target;
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (base === '' || parseUrl(base) === null) return target;
  try {
    const resolved = resolveUrl(target, base);
    return resolved === null || resolved === undefined ? target : resolved;
  } catch (_resolveError) {
    return target;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// --- M912: pure image presentation helpers consumed by assembly / render-plan ---
// Never-throws: every read below is safeGet-guarded and every number is funnelled
// through finite checks, so hostile inputs (throwing getters, NaN, Infinity,
// negative box sizes, missing natural dims) degrade to the documented fallbacks
// (centered offsets, clipped-to-empty rects, 300x150 SVG default) instead of NaN
// leaking into plan rects.

function safeGetValue(obj, key) {
  try {
    return obj && (typeof obj === 'object' || typeof obj === 'function') ? obj[key] : undefined;
  } catch (_safelyIgnored) {
    return undefined;
  }
}

function finiteNumberOf(value) {
  // M62: numeric fast path (see clip-path.mjs) — identical coercion for
  // every non-number input, identity shortcut for numbers.
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function positiveFiniteValueOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Normalize an `object-fit` keyword. Unknown / non-string input degrades to
 * `'fill'` (the CSS initial value) when `fallback` is `'fill'`, otherwise null.
 */
export function normalizeObjectFitKeyword(value, fallback = 'fill') {
  if (typeof value !== 'string') return fallback;
  const key = value.trim().toLowerCase().replace(/_/g, '-');
  if (key === 'fill' || key === 'contain' || key === 'cover' || key === 'none' || key === 'scale-down' || key === 'scaledown') {
    return key === 'scaledown' ? 'scale-down' : key;
  }
  return fallback;
}

/**
 * Normalize an `image-rendering` keyword and derive its sampling hint for
 * texture upload / plan payloads: `pixelated` and `crisp-edges` map to
 * nearest-neighbour (`'nearest'`); `auto` / `smooth` and anything unknown map
 * to `'linear'` (the assembly texture default).
 */
const IMAGE_RENDERING_MEMO_LIMIT = 32;
const imageRenderingMemo = new Map();
let imageRenderingAuto = null;

export function normalizeImageRendering(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const keyword = raw === 'pixelated' || raw === 'crisp-edges' || raw === 'crisp_edges' || raw === 'smooth' || raw === 'auto'
    ? raw.replace(/_/g, '-')
    : 'auto';
  if (keyword === 'auto') {
    if (imageRenderingAuto === null) {
      imageRenderingAuto = Object.freeze({ keyword: 'auto', sampling: 'linear', filter: 'linear' });
    }
    return imageRenderingAuto;
  }
  const cached = imageRenderingMemo.get(keyword);
  if (cached !== undefined) return cached;
  const nearest = keyword === 'pixelated' || keyword === 'crisp-edges';
  const rendering = Object.freeze({
    keyword,
    sampling: nearest ? 'nearest' : 'linear',
    filter: nearest ? 'nearest' : 'linear',
  });
  if (imageRenderingMemo.size >= IMAGE_RENDERING_MEMO_LIMIT) imageRenderingMemo.clear();
  imageRenderingMemo.set(keyword, rendering);
  return rendering;
}

// --- M1500 / M565: object-position grammar via the value core kernel only ---
// Position and length parsing route exclusively through the value core adapter
// (`adapter.parseBackgroundPosition` + `adapter.parseLength`); resolved values
// use `adapter.resolveLength` for arithmetic only. There is no JS parser
// fallback: when no adapter is bound (`adapter === null`), every helper throws
// a typed `ValueCoreAdapterError` (`MISSING_EXPORTS`) so callers fail closed
// instead of silently running JS parsers. This module keeps just a tiny
// adapter from the canonical text back into the local `{ percent, px }` spec
// shape `specToOffset` consumes. Percentages resolve against
// `(content - concrete)` so 50% centers, exactly like the canonical
// background-position formula — the adapter therefore resolves every length
// against the per-axis free space. Invalid CSS (adapter returns null) degrades
// to null specs and the caller falls back to centered (the CSS initial 50% 50%);
// hostile non-parser inputs also keep finite fallbacks, while unbound-adapter
// and `ValueCoreAdapterError` kernel faults always propagate to the caller.

function rethrowValueCoreAdapterError(error) {
  if (error instanceof ValueCoreAdapterError) throw error;
}

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS parser fallback)`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation, reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter;
}

function parseBackgroundPositionViaValueCore(text) {
  return requireValueCoreAdapter('parseBackgroundPosition').parseBackgroundPosition(text);
}

function parseLengthViaValueCore(text) {
  const parsed = requireValueCoreAdapter('parseLength').parseLength(text);
  if (parsed === null || parsed === undefined) return null;
  const out = { value: parsed.value, unit: parsed.unit };
  if (parsed.expression !== undefined) out.expression = parsed.expression;
  return out;
}

function resolveLengthViaValueCore(length, percentBase) {
  // The kernel length context carries an f32 percent base; a non-representable
  // free space cannot be resolved (the caller degrades to its centered
  // fallback). Only calc expressions consume the percent base at all.
  if (length.unit === 'calc'
    && (!Number.isFinite(percentBase) || !Number.isFinite(Math.fround(percentBase)))) {
    return null;
  }
  return requireValueCoreAdapter('resolveLength').resolveLength(length, {
    percentBase: length.unit === 'calc' ? percentBase : 0,
    viewport: { width: 0, height: 0 },
  });
}

function canonicalLengthToSpec(len, freeSpace, percentBase) {
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === '%') {
    return { percent: len.value / 100 };
  }
  const resolved = resolveLengthViaValueCore(len, percentBase);
  return resolved === null || !Number.isFinite(resolved) ? null : { px: resolved };
}

function keywordPercentForAxis(keyword, axis) {
  const t = String(keyword).trim().toLowerCase();
  if (t === 'center') return 0.5;
  if (axis === 'x') {
    if (t === 'left' || t === 'start') return 0;
    if (t === 'right' || t === 'end') return 1;
    return null;
  }
  if (t === 'top' || t === 'start') return 0;
  if (t === 'bottom' || t === 'end') return 1;
  return null;
}

function axisSpecFromCanonicalToken(token, axis, freeSpace) {
  const text = String(token).trim();
  const lower = text.toLowerCase();
  if (POSITION_KEYWORDS.has(lower)) {
    const pct = keywordPercentForAxis(lower, axis);
    return pct === null ? null : { percent: pct };
  }
  const len = parseLengthViaValueCore(text);
  return len ? canonicalLengthToSpec(len, freeSpace, freeSpace) : null;
}

function edgeOffsetSpec(keyword, axis, offsetLen, freeSpace) {
  const basePct = keywordPercentForAxis(keyword, axis);
  if (basePct === null) return null;
  const offset = canonicalLengthToSpec(offsetLen, freeSpace, freeSpace);
  if (!offset) return null;
  const fromEnd = basePct === 1;
  if (offset.percent !== undefined) return { percent: fromEnd ? 1 - offset.percent : offset.percent };
  return fromEnd ? { percent: 1, px: -offset.px } : { px: offset.px };
}

function specsFromCanonicalText(canonical, contentW, contentH, concreteW, concreteH) {
  if (typeof canonical !== 'string' || !canonical.trim()) return null;
  // Canonical text is a single layer here (`specsFromCanonicalString`
  // rejects multi-layer comma lists before delegating), but math functions
  // legitimately carry top-level commas inside parentheses — only a comma
  // between tokens marks a second layer.
  // M88: one tokenization serves both the multi-layer comma probe and the
  // axis-token walk below (previously the same canonical text was
  // trimmed + tokenized twice per call).
  const tokens = splitValueTokens(canonical.trim());
  if (tokens.some((token) => token.endsWith(','))) return null;
  if (tokens.length === 2) {
    const xSpec = axisSpecFromCanonicalToken(tokens[0], 'x', contentW - concreteW);
    const ySpec = axisSpecFromCanonicalToken(tokens[1], 'y', contentH - concreteH);
    return xSpec && ySpec ? { xSpec, ySpec } : null;
  }
  if (tokens.length !== 3 && tokens.length !== 4) return null;
  let xSpec = null;
  let ySpec = null;
  let i = 0;
  while (i < tokens.length) {
    const keyword = tokens[i].trim().toLowerCase();
    if (keyword === 'center') return null;
    const isX = keyword === 'left' || keyword === 'right';
    const isY = keyword === 'top' || keyword === 'bottom';
    if (!isX && !isY) return null;
    const axis = isX ? 'x' : 'y';
    const freeSpace = axis === 'x' ? contentW - concreteW : contentH - concreteH;
    let spec = axisSpecFromCanonicalToken(keyword, axis, freeSpace);
    let consumed = 1;
    if (spec && i + 1 < tokens.length) {
      const offsetLen = parseLengthViaValueCore(tokens[i + 1]);
      if (offsetLen && offsetLen.unit !== 'auto' && offsetLen.unit !== 'none') {
        spec = edgeOffsetSpec(keyword, axis, offsetLen, freeSpace);
        consumed = 2;
      }
    }
    if (!spec) return null;
    if (axis === 'x') {
      if (xSpec) return null;
      xSpec = spec;
    } else {
      if (ySpec) return null;
      ySpec = spec;
    }
    i += consumed;
  }
  return xSpec && ySpec ? { xSpec, ySpec } : null;
}

function specsFromCanonicalString(text, contentW, contentH, concreteW, concreteH) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const canonical = parseBackgroundPositionViaValueCore(trimmed);
  return canonical === null ? null : specsFromCanonicalText(canonical, contentW, contentH, concreteW, concreteH);
}

function specsFromTokenList(tokens, contentW, contentH, concreteW, concreteH) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  return specsFromCanonicalString(tokens.join(' '), contentW, contentH, concreteW, concreteH);
}

function specForSingleComponent(raw, axis, freeSpace) {
  if (raw === undefined || raw === null) return null;
  let text;
  try {
    text = String(raw).trim();
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return 'invalid';
  }
  if (text === '') return null;
  const lower = text.replace(/\s+/g, ' ').toLowerCase();
  if (POSITION_KEYWORDS.has(lower)) {
    const pct = keywordPercentForAxis(lower, axis);
    return pct === null ? 'invalid' : { percent: pct };
  }
  const parts = splitValueTokens(text);
  if (parts.length !== 1) {
    const edge = parts[0] ? parts[0].trim().toLowerCase() : '';
    const basePct = keywordPercentForAxis(edge, axis);
    if (parts.length === 2 && basePct !== null) {
      const offsetLen = parseLengthViaValueCore(parts[1]);
      if (!offsetLen || offsetLen.unit === 'auto' || offsetLen.unit === 'none') return 'invalid';
      const spec = edgeOffsetSpec(edge, axis, offsetLen, freeSpace);
      return spec || 'invalid';
    }
    return 'invalid';
  }
  const len = parseLengthViaValueCore(parts[0]);
  if (!len || len.unit === 'auto' || len.unit === 'none') return 'invalid';
  return canonicalLengthToSpec(len, freeSpace, freeSpace) || 'invalid';
}

function specToOffset(spec, freeSpace) {
  const percent = spec && spec.percent !== undefined && spec.percent !== null ? Number(spec.percent) : 0;
  const px = spec && spec.px !== undefined && spec.px !== null ? Number(spec.px) : 0;
  const pct = Number.isFinite(percent) ? percent : 0;
  const len = Number.isFinite(px) ? px : 0;
  const free = Number.isFinite(freeSpace) ? freeSpace : 0;
  const result = pct * free + len;
  return Number.isFinite(result) ? result : 0;
}

function offsetsFromSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH) {
  const freeX = contentW - concreteW;
  const freeY = contentH - concreteH;
  return {
    x: xSpec ? specToOffset(xSpec, freeX) : freeX / 2,
    y: ySpec ? specToOffset(ySpec, freeY) : freeY / 2,
  };
}

/**
 * Resolve `object-position` to `{ x, y }` offsets (relative to the content-box
 * origin) for a concrete object size inside a content box. Accepts the
 * 1/2/4-value string grammar (`left`, `top`, `40% 20%`, `10px 20px`,
 * `right 10px bottom 5%`), a token array, or `{ x, y }` / `[x, y]` specs.
 * Percentages resolve against `(content - concrete)` so 50% centers; any
 * invalid token or shape falls back to centered (the CSS initial 50% 50%).
 * Hostile content/concrete sizes degrade to 0 offsets — never NaN.
 * Parsing runs through the bound value core adapter only: an unbound adapter
 * or typed `ValueCoreAdapterError` kernel faults propagate instead of falling
 * back to centered.
 */
// Bounded memo for the string branch of object-position resolution: per-frame
// object-fit layout re-resolves the same object-position text against the same
// content/concrete sizes, and the value-core kernel parse is the expensive
// part. Entries are guarded by the bound value core adapter identity (a
// rebinding never serves stale results) and every hit returns a fresh offsets
// object so callers cannot mutate cached state.
const OBJECT_POSITION_MEMO_LIMIT = 256;
const objectPositionMemo = new Map();
const valueCoreAdapterIds = new WeakMap();
let nextValueCoreAdapterId = 1;

function valueCoreAdapterIdentity(adapter) {
  if (adapter === null || adapter === undefined) return 0;
  const kind = typeof adapter;
  if (kind !== 'object' && kind !== 'function') return 0;
  let id = valueCoreAdapterIds.get(adapter);
  if (id === undefined) {
    id = nextValueCoreAdapterId;
    nextValueCoreAdapterId += 1;
    valueCoreAdapterIds.set(adapter, id);
  }
  return id;
}

function computeObjectPositionOffsets(position, contentW, contentH, concreteW, concreteH) {
  const fallback = { x: (contentW - concreteW) / 2, y: (contentH - concreteH) / 2 };
  const centered = { offsets: fallback, resolved: false };
  try {
    if (position === undefined || position === null) return centered;
    if (Array.isArray(position) || ArrayBuffer.isView(position)) {
      const tokens = [];
      for (let i = 0; i < position.length; i += 1) {
        let entry;
        try { entry = position[i]; } catch (error) { rethrowValueCoreAdapterError(error); entry = undefined; }
        tokens.push(entry === undefined || entry === null ? '' : String(entry));
      }
      const specs = specsFromTokenList(tokens.filter((token) => token.trim() !== ''), contentW, contentH, concreteW, concreteH);
      return specs
        ? { offsets: offsetsFromSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH), resolved: true }
        : centered;
    }
    if (typeof position === 'object') {
      const xRaw = safeGetValue(position, 'x') !== undefined ? safeGetValue(position, 'x') : safeGetValue(position, '0');
      const yRaw = safeGetValue(position, 'y') !== undefined ? safeGetValue(position, 'y') : safeGetValue(position, '1');
      const xSpec = specForSingleComponent(xRaw, 'x', contentW - concreteW);
      const ySpec = specForSingleComponent(yRaw, 'y', contentH - concreteH);
      if (xSpec === 'invalid' || ySpec === 'invalid') return centered;
      return { offsets: offsetsFromSpecs(xSpec, ySpec, contentW, contentH, concreteW, concreteH), resolved: true };
    }
    if (typeof position !== 'string') return centered;
    const specs = specsFromCanonicalString(position, contentW, contentH, concreteW, concreteH);
    return specs
      ? { offsets: offsetsFromSpecs(specs.xSpec, specs.ySpec, contentW, contentH, concreteW, concreteH), resolved: true }
      : centered;
  } catch (error) {
    rethrowValueCoreAdapterError(error);
    return centered;
  }
}

export function resolveObjectPositionOffsets(position, contentWidth, contentHeight, concreteWidth, concreteHeight) {
  const contentW = finiteNumberOf(contentWidth) || 0;
  const contentH = finiteNumberOf(contentHeight) || 0;
  const concreteW = finiteNumberOf(concreteWidth) || 0;
  const concreteH = finiteNumberOf(concreteHeight) || 0;
  if (typeof position === 'string') {
    const adapterId = valueCoreAdapterIdentity(resolveValueCoreAdapter());
    if (adapterId !== 0) {
      const memoKey = `${adapterId}\u0000${contentW}\u0000${contentH}\u0000${concreteW}\u0000${concreteH}\u0000${position}`;
      const cached = objectPositionMemo.get(memoKey);
      if (cached !== undefined) return { x: cached.x, y: cached.y };
      const computed = computeObjectPositionOffsets(position, contentW, contentH, concreteW, concreteH);
      if (computed.resolved && Number.isFinite(computed.offsets.x) && Number.isFinite(computed.offsets.y)) {
        if (objectPositionMemo.size >= OBJECT_POSITION_MEMO_LIMIT) {
          objectPositionMemo.delete(objectPositionMemo.keys().next().value);
        }
        objectPositionMemo.set(memoKey, { x: computed.offsets.x, y: computed.offsets.y });
      }
      return computed.offsets;
    }
  }
  return computeObjectPositionOffsets(position, contentW, contentH, concreteW, concreteH).offsets;
}

function normalizeContentRectOf(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const x = finiteNumberOf(safeGetValue(rect, 'x'));
  const y = finiteNumberOf(safeGetValue(rect, 'y'));
  const wRaw = safeGetValue(rect, 'w') !== undefined ? safeGetValue(rect, 'w') : safeGetValue(rect, 'width');
  const hRaw = safeGetValue(rect, 'h') !== undefined ? safeGetValue(rect, 'h') : safeGetValue(rect, 'height');
  const w = finiteNumberOf(wRaw);
  const h = finiteNumberOf(hRaw);
  if (x === null || y === null || w === null || h === null) return null;
  return { x, y, w: Math.max(0, w), h: Math.max(0, h) };
}

function normalizeNaturalSizeOf(natural) {
  if (!natural || typeof natural !== 'object') return null;
  const wRaw = safeGetValue(natural, 'width') !== undefined && safeGetValue(natural, 'width') !== null
    ? safeGetValue(natural, 'width')
    : safeGetValue(natural, 'naturalWidth');
  const hRaw = safeGetValue(natural, 'height') !== undefined && safeGetValue(natural, 'height') !== null
    ? safeGetValue(natural, 'height')
    : safeGetValue(natural, 'naturalHeight');
  const width = positiveFiniteValueOf(wRaw);
  const height = positiveFiniteValueOf(hRaw);
  if (width === null || height === null) return null;
  return { width, height };
}

/**
 * Intersect two `{ x, y, w, h }` rects. Returns a zero-size rect anchored at
 * the clamped corner when disjoint or hostile — never NaN.
 */
export function intersectImageRects(a, b) {
  const ra = normalizeContentRectOf(a);
  const rb = normalizeContentRectOf(b);
  if (!ra || !rb) return { x: 0, y: 0, w: 0, h: 0 };
  const x = Math.max(ra.x, rb.x);
  const y = Math.max(ra.y, rb.y);
  const right = Math.min(ra.x + ra.w, rb.x + rb.w);
  const bottom = Math.min(ra.y + ra.h, rb.y + rb.h);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    w: Number.isFinite(right - x) ? Math.max(0, right - x) : 0,
    h: Number.isFinite(bottom - y) ? Math.max(0, bottom - y) : 0,
  };
}

function clamp01Unit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * Pure concrete-object geometry for `object-fit` (fill/contain/cover/none/
 * scale-down) inside a replaced content box. Returns the concrete rect
 * (unclipped, may overflow the content box), the visible rect clipped to the
 * content box, the clip rect (content box unless a padding-box / explicit
 * clip rect is supplied), UV fractions of the visible portion, and crop
 * amounts per edge. Broken/zero natural sizes and hostile box sizes degrade
 * to a finite zero-size fallback at the content origin — no NaN, no throw.
 * `options.clipRect` wins over the content-box clip; `options.paddingBox`
 * and `options.borderRadius` are echoed as hook data for plan clipping
 * (callers may intersect the returned clip with the parent clip themselves).
 */
export function resolveObjectFitConcrete(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const fitRaw = safeGetValue(source, 'fit');
  const fit = normalizeObjectFitKeyword(fitRaw !== undefined ? fitRaw : safeGetValue(source, 'objectFit'), 'fill');
  const content = normalizeContentRectOf(safeGetValue(source, 'contentRect'));
  const natural = normalizeNaturalSizeOf(safeGetValue(source, 'natural'));
  const rendering = normalizeImageRendering(
    safeGetValue(source, 'imageRendering') !== undefined ? safeGetValue(source, 'imageRendering') : safeGetValue(source, 'image-rendering'),
  );
  const samplingHint = safeGetValue(source, 'sampling') !== undefined
    ? String(safeGetValue(source, 'sampling')).trim().toLowerCase()
    : rendering.sampling;
  const clipSource = safeGetValue(source, 'clipRect') !== undefined
    ? safeGetValue(source, 'clipRect')
    : safeGetValue(source, 'paddingBox');
  const clip = normalizeContentRectOf(clipSource) || content || { x: 0, y: 0, w: 0, h: 0 };
  const borderRadius = safeGetValue(source, 'borderRadius');
  const paddingBox = normalizeContentRectOf(safeGetValue(source, 'paddingBox'));
  if (!content || !natural || !(content.w > 0) || !(content.h > 0)) {
    const broken = content ? { x: content.x, y: content.y, w: 0, h: 0 } : { x: 0, y: 0, w: 0, h: 0 };
    return {
      fit,
      broken: true,
      concreteRect: { ...broken },
      rect: { ...broken },
      visibleRect: { ...broken },
      clipRect: content ? { ...content } : { ...broken },
      contentRect: content,
      naturalSize: natural,
      uvFractions: [0, 0, 1, 1],
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
      imageRendering: rendering.keyword,
      sampling: samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : 'linear',
      filter: samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : 'linear',
      paddingBox,
      borderRadius: borderRadius !== undefined ? borderRadius : null,
    };
  }
  let concreteW;
  let concreteH;
  if (fit === 'fill') {
    concreteW = content.w;
    concreteH = content.h;
  } else if (fit === 'none') {
    concreteW = natural.width;
    concreteH = natural.height;
  } else if (fit === 'contain') {
    const scale = Math.min(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else if (fit === 'scale-down') {
    const scale = Math.min(1, Math.min(content.w / natural.width, content.h / natural.height));
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  } else {
    const scale = Math.max(content.w / natural.width, content.h / natural.height);
    concreteW = natural.width * scale;
    concreteH = natural.height * scale;
  }
  if (!Number.isFinite(concreteW) || concreteW < 0) concreteW = 0;
  if (!Number.isFinite(concreteH) || concreteH < 0) concreteH = 0;
  const positionRaw = safeGetValue(source, 'position') !== undefined
    ? safeGetValue(source, 'position')
    : safeGetValue(source, 'objectPosition');
  const offsets = resolveObjectPositionOffsets(positionRaw, content.w, content.h, concreteW, concreteH);
  const x = content.x + (Number.isFinite(offsets.x) ? offsets.x : 0);
  const y = content.y + (Number.isFinite(offsets.y) ? offsets.y : 0);
  const concreteRect = { x, y, w: concreteW, h: concreteH };
  const visibleRect = intersectImageRects(concreteRect, clip);
  const cropLeft = Math.max(0, clip.x - x);
  const cropTop = Math.max(0, clip.y - y);
  const cropRight = Math.max(0, x + concreteW - (clip.x + clip.w));
  const cropBottom = Math.max(0, y + concreteH - (clip.y + clip.h));
  const fracX0 = concreteW > 0 ? clamp01Unit(cropLeft / concreteW) : 0;
  const fracY0 = concreteH > 0 ? clamp01Unit(cropTop / concreteH) : 0;
  const fracX1 = concreteW > 0 ? clamp01Unit((cropLeft + visibleRect.w) / concreteW) : 1;
  const fracY1 = concreteH > 0 ? clamp01Unit((cropTop + visibleRect.h) / concreteH) : 1;
  const resolvedFilter = samplingHint === 'nearest' || samplingHint === 'linear' ? samplingHint : rendering.filter;
  return {
    fit,
    broken: false,
    concreteRect,
    rect: visibleRect,
    visibleRect,
    clipRect: { ...clip },
    contentRect: { ...content },
    naturalSize: { width: natural.width, height: natural.height },
    uvFractions: [fracX0, fracY0, fracX1, fracY1],
    crop: { left: cropLeft, top: cropTop, right: cropRight, bottom: cropBottom },
    imageRendering: rendering.keyword,
    sampling: resolvedFilter,
    filter: resolvedFilter,
    paddingBox,
    borderRadius: borderRadius !== undefined ? borderRadius : null,
  };
}

/**
 * Derive an SVG intrinsic size from authored width/height attributes and/or
 * a viewBox. Both-axes authored lengths win; a single authored axis rescales
 * through the viewBox ratio; viewBox alone supplies its own dimensions.
 * When nothing is determinable the CSS default replaced size for SVG is
 * 300x150 (SVG2 / CSS Sizing: width 100%=300 behaviour for auto) — returned
 * with `source: 'default'` so callers can distinguish it from authored size.
 * Never throws; hostile attribute strings (%, NaN, Infinity, negatives) are
 * treated as missing.
 */
export function resolveSvgIntrinsicSize(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const parseLength = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return positiveFiniteValueOf(value);
    if (typeof value !== 'string') return null;
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/.exec(value.trim());
    if (!match) return null;
    const unit = match[2].toLowerCase();
    if (unit === '%' || unit === 'em' || unit === 'rem' || unit === 'vw' || unit === 'vh' || unit === 'auto') return null;
    return positiveFiniteValueOf(Number(match[1]));
  };
  const attrW = parseLength(safeGetValue(source, 'width'));
  const attrH = parseLength(safeGetValue(source, 'height'));
  let viewBox = null;
  const vbRaw = safeGetValue(source, 'viewBox');
  if (typeof vbRaw === 'string') {
    const parts = vbRaw.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
      viewBox = { width: parts[2], height: parts[3] };
    }
  } else if (vbRaw && typeof vbRaw === 'object') {
    const vbW = positiveFiniteValueOf(safeGetValue(vbRaw, 'width'));
    const vbH = positiveFiniteValueOf(safeGetValue(vbRaw, 'height'));
    if (vbW !== null && vbH !== null) viewBox = { width: vbW, height: vbH };
  }
  if (attrW !== null && attrH !== null) {
    return Object.freeze({ width: attrW, height: attrH, source: 'attributes' });
  }
  if (viewBox) {
    if (attrW !== null) return Object.freeze({ width: attrW, height: (attrW * viewBox.height) / viewBox.width, source: 'viewBox-ratio' });
    if (attrH !== null) return Object.freeze({ width: (attrH * viewBox.width) / viewBox.height, height: attrH, source: 'viewBox-ratio' });
    return Object.freeze({ width: viewBox.width, height: viewBox.height, source: 'viewBox' });
  }
  if (attrW !== null || attrH !== null) {
    const fallbackW = attrW !== null ? attrW : 300;
    const fallbackH = attrH !== null ? attrH : 150;
    return Object.freeze({ width: fallbackW, height: fallbackH, source: 'partial-default' });
  }
  return Object.freeze({ width: 300, height: 150, source: 'default' });
}

function binaryBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function invalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `createAir1RuntimeAssembly: ${message}`, details);
}

function normalizeFilter(value, label) {
  if (value === undefined || value === null) return 'linear';
  const text = String(value).trim().toLowerCase();
  if (text === 'linear' || text === 'nearest') return text;
  throw invalid(`${label}.filter must be 'linear' or 'nearest', got ${JSON.stringify(value)}`);
}

// M912: `imageRendering` descriptor field ('pixelated'/'crisp-edges' ->
// nearest-neighbour sampling hint). Invalid values throw like `filter`.
function normalizeImageRenderingField(value, label) {
  if (value === undefined || value === null) return 'auto';
  const text = String(value).trim().toLowerCase().replace(/_/g, '-');
  if (text === 'auto' || text === 'smooth' || text === 'pixelated' || text === 'crisp-edges') return text;
  throw invalid(`${label}.imageRendering must be 'auto', 'smooth', 'pixelated' or 'crisp-edges', got ${JSON.stringify(value)}`);
}

function normalizeWrap(value, label) {
  if (value === undefined || value === null) return 'clamp';
  const text = String(value).trim().toLowerCase();
  if (text === 'clamp' || text === 'repeat') return text;
  throw invalid(`${label}.wrap must be 'clamp' or 'repeat', got ${JSON.stringify(value)}`);
}

function normalizePositiveSize(value, label) {
  if (value === undefined || value === null) return null;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw invalid(`${label} must be a positive integer, got ${String(value)}`);
  }
  return numeric;
}

function normalizeImageEntry(raw, index, keySrc = null) {
  const label = keySrc !== null ? `options.images[${JSON.stringify(keySrc)}]` : `options.images[${index}]`;
  if (typeof raw === 'string') {
    // A bare string entry is a CSS image value first: gradient/`none`/`url()`
    // wrappers, empty text and malformed values are filtered by the caller
    // (`skippableImageString`); what remains is a plain source URL.
    const src = raw.trim();
    const published = keySrc !== null ? keySrc : src;
    return Object.freeze({
      index,
      src: published,
      sourceInput: src,
      bytes: null,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze(keySrc !== null && src !== keySrc ? [src] : []),
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    });
  }
  const rawBytesDirect = binaryBytes(raw);
  if (rawBytesDirect) {
    if (keySrc === null) {
      throw invalid(`${label} is binary image data without a src; use { src, bytes } or a Map/object keyed by src`);
    }
    if (rawBytesDirect.byteLength === 0) throw invalid(`${label} image bytes must not be empty`);
    return Object.freeze({
      index,
      src: keySrc,
      sourceInput: null,
      bytes: rawBytesDirect,
      image: null,
      width: null,
      height: null,
      aliases: Object.freeze([]),
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    });
  }
  if (!isPlainObject(raw)) {
    throw invalid(`${label} must be a URL string, image bytes or a descriptor object`);
  }
  const rawSrc = raw.src !== undefined ? raw.src : (raw.url !== undefined ? raw.url : (raw.href !== undefined ? raw.href : keySrc));
  if (typeof rawSrc !== 'string' || rawSrc.trim() === '') {
    throw invalid(`${label}.src must be a non-empty string`);
  }
  // Published keys stay verbatim, but a `url(...)` wrapper around the target
  // is unpacked so the render-plan lookup key is the URL itself. The kept
  // wrapper stays reachable as an alias.
  const unpackedSrc = extractCssUrlTarget(rawSrc.trim());
  const src = unpackedSrc !== null && unpackedSrc.trim() !== '' ? unpackedSrc : rawSrc;
  const aliases = [];
  if (src !== rawSrc) aliases.push(rawSrc);
  if (Array.isArray(raw.aliases)) {
    for (let i = 0; i < raw.aliases.length; i += 1) {
      const alias = raw.aliases[i];
      if (typeof alias !== 'string' || alias.trim() === '') {
        throw invalid(`${label}.aliases[${i}] must be a non-empty string`);
      }
      if (alias !== src && !aliases.includes(alias)) aliases.push(alias);
    }
  }
  if (keySrc !== null && keySrc !== src && !aliases.includes(keySrc)) aliases.push(keySrc);
  const rawBytes = raw.bytes !== undefined ? raw.bytes : (raw.sourceBytes !== undefined ? raw.sourceBytes : null);
  const bytes = rawBytes !== null && rawBytes !== undefined ? binaryBytes(rawBytes) : null;
  if (rawBytes !== null && rawBytes !== undefined && !bytes) {
    throw invalid(`${label}.bytes must be binary encoded image data (Uint8Array, ArrayBuffer or view)`);
  }
  if (bytes && bytes.byteLength === 0) throw invalid(`${label}.bytes must not be empty`);
  const predecoded = raw.image !== undefined && raw.image !== null;
  const width = normalizePositiveSize(raw.width, `${label}.width`);
  const height = normalizePositiveSize(raw.height, `${label}.height`);
  if (predecoded && (width === null || height === null)) {
    throw invalid(`${label} with a pre-decoded image requires positive integer width and height`);
  }
  if (raw.decodeImage !== undefined && raw.decodeImage !== null && typeof raw.decodeImage !== 'function') {
    throw invalid(`${label}.decodeImage must be a function`);
  }
  const imageRendering = normalizeImageRenderingField(raw.imageRendering, label);
  return Object.freeze({
    index,
    src,
    sourceInput: null,
    bytes: predecoded ? null : bytes,
    image: predecoded ? raw.image : null,
    width,
    height,
    aliases: Object.freeze(aliases),
    filter: normalizeFilter(raw.filter, label),
    wrap: normalizeWrap(raw.wrap, label),
    imageRendering,
    sampling: imageRendering === 'pixelated' || imageRendering === 'crisp-edges' ? 'nearest' : 'linear',
    decodeImage: typeof raw.decodeImage === 'function' ? raw.decodeImage : null,
  });
}

// A string entry (or a string Map/object value) that names no fetchable
// resource is dropped instead of rejected: collected CSS values routinely
// include gradient layers and `none`, and those must never reach the decoder
// (a gradient resolved as a relative path leaves the real layer black).
// Malformed `url()` wrappers (unterminated quote/paren, trailing garbage)
// are dropped the same way — there is no URL to fetch. Object descriptors
// stay strict (empty src still throws INVALID_OPTIONS) because a caller
// handing in a descriptor object meant it to be loaded. A keyed entry whose
// string value is unusable falls back to the key when the key itself is a
// usable source; the key always stays the published `src`.
function skippableImageString(raw, keySrc) {
  if (typeof raw !== 'string') return false;
  if (isEmptyImageSource(raw)) {
    return keySrc === null || isEmptyImageSource(keySrc);
  }
  return false;
}

function normalizeImageEntryList(raw, index, keySrc) {
  if (typeof raw === 'string' && skippableImageString(raw, keySrc)) return null;
  return normalizeImageEntry(raw, index, keySrc);
}

/**
 * Normalize `options.images` into a frozen descriptor list. Throws AirAssemblyError(INVALID_OPTIONS)
 * on malformed input; returns [] when no images are configured. String entries carrying no
 * fetchable resource — gradient functions, `none`, empty text and empty/malformed `url()`
 * (in arrays, as a single string, or as keyed string values whose key is equally unusable) —
 * are dropped silently so they create no decode work, texture or resource entry; fetchable
 * siblings in the same list are kept. Descriptor objects stay strict.
 *
 * @param {*} images
 * @returns {Array<object>}
 */
export function normalizeImageDescriptors(images) {
  if (images === undefined || images === null) return [];
  const out = [];
  let nextIndex = 0;
  const pushEntry = (entry) => {
    if (entry === null) return;
    out.push(entry.index === nextIndex ? entry : Object.freeze({ ...entry, index: nextIndex }));
    nextIndex += 1;
  };
  if (typeof images === 'string') {
    pushEntry(normalizeImageEntryList(images, 0, null));
    return out;
  }
  if (Array.isArray(images)) {
    for (let i = 0; i < images.length; i += 1) pushEntry(normalizeImageEntryList(images[i], i, null));
    return out;
  }
  if (images instanceof Map) {
    let i = 0;
    for (const [key, value] of images) {
      if (typeof key !== 'string' || key.trim() === '') {
        throw invalid(`options.images Map key at position ${i} must be a non-empty src string`);
      }
      pushEntry(normalizeImageEntryList(value, i, key));
      i += 1;
    }
    return out;
  }
  if (isPlainObject(images)) {
    const keys = Object.keys(images);
    for (let i = 0; i < keys.length; i += 1) pushEntry(normalizeImageEntryList(images[keys[i]], i, keys[i]));
    return out;
  }
  throw invalid('options.images must be an array, Map, plain object or URL string of image descriptors');
}

// --- M984: image-element lifecycle (decode() promise + async load events) ---
// Ownership map (checked M984): the real `<img>` element surface in virtual
// documents lives in `air-vnode/nodes.mjs` (`installImageSurface` /
// `requestImageLoad`, driven by `document._imageLoader`); this module owns the
// assembly-side decode pipeline (`createImageResourceLoader`) and, with M984,
// a standalone element-like object (`createImageElementLike`) for hosts that
// load images outside a virtual document (game loaders awaiting `img.decode()`
// or attaching `onload`/`onerror`). The element-like never fires load/error
// synchronously from the `src` setter, `decode()` always returns a Promise
// that settles asynchronously, stale loads are generation-guarded, and every
// public entry is never-throws on hostile input (throwing getters, Proxies,
// Symbols, NaN dimensions degrade to an async `EncodingError` settle).

/**
 * DOMException-like decode failure (`name === 'EncodingError'`, the failure
 * browsers reject `HTMLImageElement.decode()` with). Carries the assembly
 * `IMAGE_DECODE_FAILED` code and preserves the underlying cause.
 */
export function createImageEncodingError(message, cause) {
  let err;
  try {
    err = new Error(typeof message === 'string' && message !== '' ? message : 'image decode failed');
  } catch (_ctorError) {
    err = new Error('image decode failed');
  }
  try { err.name = 'EncodingError'; } catch (_nameError) { /* keep the default name */ }
  try { err.code = AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED; } catch (_codeError) { /* advisory only */ }
  if (cause !== undefined) {
    try { err.cause = cause; } catch (_causeError) { /* advisory only */ }
  }
  return err;
}

function toEncodingError(err, fallbackMessage) {
  try {
    if (err && typeof err === 'object' && err.name === 'EncodingError') return err;
  } catch (_readError) { /* fall through to wrapping */ }
  let message = fallbackMessage;
  try {
    const text = errorMessage(err);
    if (typeof text === 'string' && text !== '') message = text;
  } catch (_messageError) { /* keep the fallback message */ }
  return createImageEncodingError(message, err);
}

function readOptionValue(obj, key) {
  try {
    return obj && (typeof obj === 'object' || typeof obj === 'function') ? obj[key] : undefined;
  } catch (_readError) {
    return undefined;
  }
}

/** Accept a loader function or `{ load }` / `{ decodeImage }` / `{ loadImage }` shapes. */
function resolveElementLoader(candidate) {
  if (typeof candidate === 'function') return candidate;
  if (!candidate || (typeof candidate !== 'object' && typeof candidate !== 'function')) return null;
  try {
    if (typeof candidate.load === 'function') return (src, el) => candidate.load(src, el);
  } catch (_loadReadError) { /* try the next shape */ }
  try {
    if (typeof candidate.loadImage === 'function') return (src, el) => candidate.loadImage(src, el);
  } catch (_loadImageReadError) { /* try the next shape */ }
  try {
    if (typeof candidate.decodeImage === 'function') return (src, el) => candidate.decodeImage(src, el);
  } catch (_decodeReadError) { /* no usable loader */ }
  return null;
}

function elementLoaderFromOptions(options) {
  if (!options || (typeof options !== 'object' && typeof options !== 'function')) return null;
  return resolveElementLoader(readOptionValue(options, 'loadImage'))
    || resolveElementLoader(readOptionValue(options, 'decodeImage'))
    || resolveElementLoader(readOptionValue(options, 'loader'));
}

function elementDimensionOf(value) {
  try {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
  } catch (_numberError) {
    return null;
  }
}

/**
 * Create a standalone image-element-like object with spec-shaped lifecycle
 * semantics, backed by an injected loader (fakeable in pure Node tests — no
 * network): `options.loadImage` / `options.decodeImage` / `options.loader`
 * (function `(src, el) => decoded | Promise<decoded>`, or `{ load }` /
 * `{ decodeImage }` objects). `decoded` is `{ image?, width, height }`
 * (`naturalWidth`/`naturalHeight` also accepted; a bare `{ width, height }` object
 * is itself the image handle when `image`/`source` is omitted). Both axes must
 * be positive after integer truncation. An optional string
 * `options.src` starts loading immediately (still asynchronously).
 *
 * Surface: `src` (get/set), `currentSrc`, `complete`, `naturalWidth`,
 * `naturalHeight`, `decodedImage`, `onload`/`onerror`,
 * `addEventListener`/`removeEventListener` for `load`/`error`, `decode()`,
 * writable `width`/`height` attribute mirrors (unused by loading).
 *
 * Semantics:
 * - The `src` setter NEVER fires `load`/`error` synchronously (not even for
 *   a synchronous loader or a same-tick resolution): completion is deferred
 *   through microtasks, so `img.src = u; img.onload = fn;` always catches it.
 * - `decode()` ALWAYS returns a Promise and never throws synchronously: it
 *   resolves `undefined` after a microtask when loaded, rejects with an
 *   `EncodingError` when broken/empty/superseded. A pending `decode()` tracks
 *   the in-flight load; reassigning `src` rejects superseded waiters.
 * - Exactly one of `load`/`error` fires per load generation; late completions
 *   from a superseded `src` are ignored (generation token).
 * - `complete` is false only while pending (true when loaded, broken-settled
 *   or empty); `naturalWidth`/`naturalHeight` are >0 only when loaded with
 *   known dimensions, 0 while pending or broken. Re-setting the same `src`
 *   while loaded/pending is a no-op; after a failure it retries. Setting an
 *   empty `src` resets to the empty state without firing events.
 */
export function createImageElementLike(options) {
  const loader = elementLoaderFromOptions(options);
  let currentSrc = '';
  let status = 'empty'; // 'empty' | 'pending' | 'loaded' | 'broken'
  let naturalW = 0;
  let naturalH = 0;
  let generation = 0;
  let decodedImage = null;
  let loadError = null;
  let pending = null; // { promise, resolve, reject, settled }
  const listeners = { load: [], error: [] };

  function newPending() {
    let resolveFn = null;
    let rejectFn = null;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // A failed load nobody awaited through decode() must not surface as an
    // unhandled rejection; callers awaiting this promise still see the
    // rejection (the catch below only marks this branch handled).
    try { promise.catch(() => {}); } catch (_catchError) { /* advisory */ }
    return { promise, resolve: resolveFn, reject: rejectFn, settled: false };
  }

  function settlePendingReject(err) {
    if (pending && !pending.settled) {
      pending.settled = true;
      try { pending.reject(err); } catch (_rejectError) { /* advisory */ }
    }
  }

  function fire(kind, error) {
    const event = { type: kind, target: element };
    if (kind === 'error') {
      try { event.error = error; } catch (_eventError) { /* advisory */ }
    }
    let fns = [];
    try { fns = listeners[kind].slice(); } catch (_listenersError) { fns = []; }
    for (const fn of fns) {
      try { fn.call(element, event); } catch (_listenerError) { /* consumer errors are isolated */ }
    }
    let handler;
    try {
      handler = kind === 'load' ? element.onload : element.onerror;
    } catch (_handlerReadError) {
      handler = undefined;
    }
    if (typeof handler === 'function') {
      try { handler.call(element, event); } catch (_handlerError) { /* consumer errors are isolated */ }
    }
  }

  function finishError(gen, pend, err) {
    try {
      if (gen !== generation) return;
      const enc = toEncodingError(err, `image load failed: ${currentSrc}`);
      status = 'broken';
      naturalW = 0;
      naturalH = 0;
      decodedImage = null;
      loadError = enc;
      const toSettle = pend && !pend.settled ? pend : null;
      if (toSettle) toSettle.settled = true;
      // Defense-in-depth (M1050): settle this generation's decode() waiter
      // BEFORE dispatching, so a handler that reassigns `src` (list
      // recycling) can never retroactively reject this load's settled
      // outcome as superseded. The invariant already held on the base code
      // via startLoad's `status === 'pending'` guard (status is set to
      // 'broken' above before dispatch), so the reorder is behavioral
      // defense-in-depth rather than a fix for an observable rejection.
      if (toSettle) {
        try { toSettle.reject(enc); } catch (_rejectError) { /* advisory */ }
      }
      fire('error', enc);
    } catch (_ignored) {
      // Never-throws discipline: load settlement must not leak into callers.
    }
  }

  function finishLoad(gen, pend, rawDecoded) {
    try {
      if (gen !== generation) return;
      if (!rawDecoded || typeof rawDecoded !== 'object') {
        finishError(gen, pend, createImageEncodingError(`image decode returned no decoded image for ${currentSrc}`));
        return;
      }
      const widthRaw = safeGetValue(rawDecoded, 'width') !== undefined && safeGetValue(rawDecoded, 'width') !== null
        ? safeGetValue(rawDecoded, 'width')
        : safeGetValue(rawDecoded, 'naturalWidth');
      const heightRaw = safeGetValue(rawDecoded, 'height') !== undefined && safeGetValue(rawDecoded, 'height') !== null
        ? safeGetValue(rawDecoded, 'height')
        : safeGetValue(rawDecoded, 'naturalHeight');
      const width = elementDimensionOf(widthRaw);
      const height = elementDimensionOf(heightRaw);
      if (width === null || height === null || width <= 0 || height <= 0) {
        finishError(gen, pend, createImageEncodingError(
          `image decode returned invalid dimensions for ${currentSrc}`,
        ));
        return;
      }
      let image = safeGetValue(rawDecoded, 'image');
      if (image === undefined || image === null) image = safeGetValue(rawDecoded, 'source');
      if (image === undefined || image === null) image = rawDecoded;
      status = 'loaded';
      naturalW = width;
      naturalH = height;
      loadError = null;
      decodedImage = { image, width, height, naturalWidth: width, naturalHeight: height, src: currentSrc };
      const toSettle = pend && !pend.settled ? pend : null;
      if (toSettle) toSettle.settled = true;
      // Defense-in-depth (see finishError): settle before dispatch so a
      // load handler swapping `src` can never retroactively reject this
      // successful load's decode() waiter (already guaranteed on base by
      // the status==='pending' supersede guard; kept as belt-and-braces).
      if (toSettle) {
        try { toSettle.resolve(undefined); } catch (_resolveError) { /* advisory */ }
      }
      fire('load');
    } catch (err) {
      try { finishError(gen, pend, err); } catch (_ignored) { /* never-throws */ }
    }
  }

  function startLoad(srcValue, previousSrc) {
    if (status === 'pending') {
      settlePendingReject(createImageEncodingError(`image load superseded: ${previousSrc}`));
    }
    generation += 1;
    const gen = generation;
    status = 'pending';
    naturalW = 0;
    naturalH = 0;
    decodedImage = null;
    loadError = null;
    const pend = newPending();
    pending = pend;
    const runLoader = () => {
      if (gen !== generation) return;
      // A standalone element-like never hands CSS layer values (gradients,
      // `none`, empty `url()`) to a permissive injected loader either: such
      // a src settles broken, exactly like the assembly loader's elements.
      // Mixed/shorthand text still load via their first `url()` target —
      // `isEmptyImageSource` accounts for it — and bare paths pass through.
      if (isEmptyImageSource(srcValue)) {
        finishError(gen, pend, createImageEncodingError(`image decode failed: no fetchable image source for ${srcValue}`));
        return;
      }
      if (!loader) {
        finishError(gen, pend, createImageEncodingError(`no image decoder available for ${srcValue}`));
        return;
      }
      let result;
      try {
        result = loader(srcValue, element);
      } catch (err) {
        finishError(gen, pend, err);
        return;
      }
      let wrapped;
      try {
        wrapped = Promise.resolve(result);
      } catch (err) {
        finishError(gen, pend, err);
        return;
      }
      wrapped.then(
        (decoded) => { if (gen === generation) finishLoad(gen, pend, decoded); },
        (err) => { if (gen === generation) finishError(gen, pend, err); },
      );
    };
    // Microtask deferral: neither the setter nor a synchronous loader may
    // fire load/error inside the `src = ...` assignment itself, so a handler
    // attached on the next line always catches the completion.
    Promise.resolve().then(() => {
      try {
        runLoader();
      } catch (err) {
        if (gen === generation) finishError(gen, pend, err);
      }
    });
  }

  function setSrcValue(value) {
    let next = '';
    try {
      next = value === null || value === undefined ? '' : String(value);
    } catch (_stringError) {
      next = '';
    }
    if (next === currentSrc && (status === 'loaded' || status === 'pending')) return;
    const previousSrc = currentSrc;
    currentSrc = next;
    if (next === '') {
      if (status === 'pending') {
        settlePendingReject(createImageEncodingError(`image load superseded: ${previousSrc}`));
      }
      generation += 1;
      status = 'empty';
      naturalW = 0;
      naturalH = 0;
      decodedImage = null;
      loadError = null;
      pending = null;
      return;
    }
    startLoad(next, previousSrc);
  }

  function decode() {
    try {
      if (status === 'loaded') {
        return Promise.resolve().then(() => undefined);
      }
      if (status === 'empty') {
        return Promise.resolve().then(() => {
          throw createImageEncodingError('image decode failed: no src');
        });
      }
      if (status === 'broken') {
        const enc = loadError || createImageEncodingError(`image decode failed: ${currentSrc}`);
        return Promise.resolve().then(() => { throw enc; });
      }
      if (pending && !pending.settled) return pending.promise;
      return Promise.resolve().then(() => {
        throw createImageEncodingError('image decode failed: load not settled');
      });
    } catch (err) {
      const enc = toEncodingError(err, 'image decode failed');
      return Promise.resolve().then(() => { throw enc; });
    }
  }

  function addElementListener(kind, fn) {
    try {
      const key = typeof kind === 'string' ? kind : String(kind);
      if (key !== 'load' && key !== 'error') return;
      if (typeof fn !== 'function') return;
      if (!listeners[key].includes(fn)) listeners[key].push(fn);
    } catch (_listenerError) { /* never-throws */ }
  }

  function removeElementListener(kind, fn) {
    try {
      const key = typeof kind === 'string' ? kind : String(kind);
      if (key !== 'load' && key !== 'error') return;
      const index = listeners[key].indexOf(fn);
      if (index >= 0) listeners[key].splice(index, 1);
    } catch (_listenerError) { /* never-throws */ }
  }

  const element = {
    onload: null,
    onerror: null,
    width: 0,
    height: 0,
    addEventListener(kind, fn) { addElementListener(kind, fn); },
    removeEventListener(kind, fn) { removeElementListener(kind, fn); },
    decode() { return decode(); },
  };
  Object.defineProperties(element, {
    src: {
      configurable: true,
      enumerable: false,
      get() { return currentSrc; },
      set(v) { setSrcValue(v); },
    },
    currentSrc: {
      configurable: true,
      enumerable: false,
      get() { return currentSrc; },
    },
    complete: {
      configurable: true,
      enumerable: false,
      get() { return status !== 'pending'; },
    },
    naturalWidth: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? naturalW : 0; },
      set(v) {
        const dim = elementDimensionOf(v);
        if (dim !== null) naturalW = dim;
      },
    },
    naturalHeight: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? naturalH : 0; },
      set(v) {
        const dim = elementDimensionOf(v);
        if (dim !== null) naturalH = dim;
      },
    },
    decodedImage: {
      configurable: true,
      enumerable: false,
      get() { return status === 'loaded' ? decodedImage : null; },
    },
  });

  const initialSrc = readOptionValue(options, 'src');
  if (initialSrc !== undefined && initialSrc !== null) setSrcValue(initialSrc);
  return element;
}

function createMergedContainer(userResourceMap) {
  if (userResourceMap instanceof Map) {
    return { container: new Map(userResourceMap), isMap: true };
  }
  if (Array.isArray(userResourceMap) || ArrayBuffer.isView(userResourceMap)) {
    const container = {};
    for (let i = 0; i < userResourceMap.length; i += 1) container[String(i)] = userResourceMap[i];
    return { container, isMap: false };
  }
  if (userResourceMap && typeof userResourceMap === 'object') {
    const proto = Object.getPrototypeOf(userResourceMap);
    const container = Object.create(proto && (proto === Object.prototype || typeof proto === 'object') ? proto : Object.prototype);
    Object.assign(container, userResourceMap);
    return { container, isMap: false };
  }
  return { container: {}, isMap: false };
}

function containerHasKey(container, isMap, key) {
  if (isMap) return container.has(key);
  if (Object.prototype.hasOwnProperty.call(container, key)) return true;
  const bySrc = container.bySrc;
  if (bySrc && typeof bySrc === 'object' && Object.prototype.hasOwnProperty.call(bySrc, key)) return true;
  return false;
}

/**
 * Create the image resource loader for the assembly.
 *
 * @param {object} options
 * @param {object} options.platform effective AirHostPlatform
 * @param {object} options.texturePipeline assembly texture pipeline adapter
 * @param {Array<object>} options.descriptors normalized descriptors (from normalizeImageDescriptors)
 * @param {*} [options.resourceMap] user resourceMap to merge with
 * @param {function} [options.decodeImage] assembly-level decode override (input, descriptor?) => Promise<{image,width,height}>
 * @param {string} [options.baseUrl] base URL for resolving relative string image sources
 * @param {object} [options.env] injected host env; `env.decodeImage(input)` is the fallback decoder
 * @param {function} [options.envDecodeImage] direct fallback decoder alias for `env.decodeImage`
 * @returns {object} loader facade
 */
export function createImageResourceLoader(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const descriptors = Array.isArray(opts.descriptors) ? opts.descriptors : [];
  const platform = opts.platform || null;
  const texturePipeline = opts.texturePipeline || null;
  const decodeOverride = typeof opts.decodeImage === 'function' ? opts.decodeImage : null;
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim() !== '' ? opts.baseUrl.trim() : null;
  const envOption = opts.env && typeof opts.env === 'object' ? opts.env : null;
  const envDecode = envOption && typeof envOption.decodeImage === 'function'
    ? (input) => envOption.decodeImage(input)
    : (typeof opts.envDecodeImage === 'function' ? (input) => opts.envDecodeImage(input) : null);

  const elementLoader = (src, el) => decodeDescriptorForElement(src, el);

  // An explicit per-element loader in any supported shape (`loadImage`,
  // `decodeImage` or `loader`, function or {load}/{decodeImage} object)
  // wins over the assembly decoder; otherwise elements route through it.
  const createElement = (imageOptions) => {
    let base = {};
    try {
      base = imageOptions && typeof imageOptions === 'object' ? { ...imageOptions } : {};
    } catch (_spreadError) {
      base = {};
    }
    const explicitLoader = elementLoaderFromOptions(imageOptions);
    return createImageElementLike({
      ...base,
      loadImage: explicitLoader || elementLoader,
    });
  };

  if (descriptors.length === 0) {
    return {
      active: false,
      count: 0,
      resourceMap: opts.resourceMap,
      descriptors: Object.freeze([]),
      load: () => Promise.resolve({ ok: true, entries: [] }),
      getEntries: () => [],
      getStats: () => ({ requested: 0, loaded: 0, pages: [] }),
      createImageElement: createElement,
      dispose: () => ({ disposed: true, alreadyDisposed: false }),
    };
  }

  const merged = createMergedContainer(opts.resourceMap);
  // M821: mark the live merged container so the assembly svg loader can
  // reuse it by identity (its descriptor entries publish asynchronously).
  try {
    Object.defineProperty(merged.container, '__airAssemblyImageMap', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch (_markError) {
    // A frozen container simply keeps the pre-M821 copy behaviour.
  }
  let disposed = false;
  let loadStarted = false;
  let loadedCount = 0;
  const entries = [];

  function publishResourceEntry(descriptor, entry) {
    const keys = [descriptor.src, ...descriptor.aliases];
    for (const key of keys) {
      if (containerHasKey(merged.container, merged.isMap, key)) continue;
      if (merged.isMap) merged.container.set(key, entry);
      else merged.container[key] = entry;
    }
  }

  function primaryDecoderFor(descriptor) {
    if (descriptor.decodeImage) {
      return { decode: (input) => descriptor.decodeImage(input, descriptor), source: 'descriptor' };
    }
    if (decodeOverride) {
      return { decode: (input) => decodeOverride(input, descriptor), source: 'options' };
    }
    if (platform && typeof platform.decodeImage === 'function') {
      return { decode: (input) => platform.decodeImage(input), source: 'platform' };
    }
    return null;
  }

  function decodeInputOf(descriptor) {
    if (descriptor.bytes !== null) return descriptor.bytes;
    if (typeof descriptor.sourceInput === 'string' && descriptor.sourceInput.trim() !== '') {
      const resolved = resolveImageSource(descriptor.sourceInput, baseUrl);
      if (!isEmptyImageSource(resolved)) return resolved;
      // Keyed fallback: normalize keeps a usable key as `src` when the string
      // value is unusable (gradient/`none`/empty `url()`), with the stored
      // value retained as an alias. Such a descriptor must still decode its
      // key — never be silently skipped by `descriptorHasFetchableSource`.
      if (typeof descriptor.src === 'string' && !isEmptyImageSource(descriptor.src)) {
        return resolveImageSource(descriptor.src, baseUrl);
      }
      return resolved;
    }
    return resolveImageSource(descriptor.src, baseUrl);
  }

  // A pre-decoded descriptor (`image` + size) never reaches the decoder, so
  // its declared src may legitimately be any lookup key. String-sourced
  // descriptors handed straight to `createImageResourceLoader` (bypassing
  // `normalizeImageDescriptors`) carry the same CSS-value filter: an empty,
  // gradient or `none` decode input has nothing to fetch.
  function descriptorHasFetchableSource(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') return false;
    if (descriptor.image !== null && descriptor.image !== undefined) return true;
    if (descriptor.bytes !== null && descriptor.bytes !== undefined) return true;
    if (typeof descriptor.sourceInput === 'string' && descriptor.sourceInput.trim() !== '') {
      if (!isEmptyImageSource(descriptor.sourceInput)) return true;
      // Keyed fallback (see decodeInputOf): an unusable string value over a
      // usable key decodes the key instead of vanishing silently.
      return typeof descriptor.src === 'string' && !isEmptyImageSource(descriptor.src);
    }
    return typeof descriptor.src === 'string' && !isEmptyImageSource(descriptor.src);
  }

  // Dedup key for sharing one decoded texture across descriptors: the decode
  // input (bytes by identity, pre-decoded image by identity, otherwise the
  // resolved URL string) plus the decode contract (hook identity) and the
  // texture parameters that change sampling / dimension fallbacks. A
  // distinct per-descriptor `decodeImage` hook — or one descriptor carrying
  // the hook where another relies on platform decoding — is an explicit
  // caller contract and never shares; differing width/height hints (used
  // when a decoder returns no dimensions) likewise load separately. Only
  // the outcome (one texture, one entry object) is shared.
  function dedupKeyOf(descriptor) {
    const parts = [];
    const keyParts = {};
    if (descriptor.bytes !== null && descriptor.bytes !== undefined) {
      parts.push('bytes');
      keyParts.bytes = descriptor.bytes;
    } else if (descriptor.image !== null && descriptor.image !== undefined) {
      parts.push('image');
      keyParts.image = descriptor.image;
    } else {
      parts.push('url', String(decodeInputOf(descriptor)));
    }
    const hook = descriptor.decodeImage || decodeOverride || null;
    parts.push(
      hook ? 'hook' : 'platform-decode',
      descriptor.imageRendering || 'auto',
      descriptor.filter || 'linear',
      descriptor.sampling || descriptor.filter || 'linear',
      descriptor.wrap || 'clamp',
      descriptor.width ?? null,
      descriptor.height ?? null,
    );
    if (hook) keyParts.hook = hook;
    return { key: parts.join('\u0000'), ...keyParts };
  }

  function sameDedupKey(a, b) {
    if (a.key !== b.key) return false;
    if ((a.bytes !== undefined || b.bytes !== undefined) && a.bytes !== b.bytes) return false;
    if ((a.image !== undefined || b.image !== undefined) && a.image !== b.image) return false;
    if ((a.hook !== undefined || b.hook !== undefined) && a.hook !== b.hook) return false;
    return true;
  }

  function normalizeDecoded(decoded, descriptor) {
    if (!decoded || typeof decoded !== 'object') {
      throw new Error('decodeImage returned no decoded image object');
    }
    const explicitImage = decoded.image !== undefined && decoded.image !== null
      ? decoded.image
      : (decoded.source !== undefined && decoded.source !== null ? decoded.source : null);
    const hasRawData = decoded.data !== undefined && decoded.data !== null;
    const data = hasRawData ? binaryBytes(decoded.data) : null;
    const image = explicitImage !== null ? explicitImage : (hasRawData ? null : decoded);
    const widthRaw = decoded.width !== undefined && decoded.width !== null
      ? decoded.width
      : (decoded.naturalWidth !== undefined && decoded.naturalWidth !== null ? decoded.naturalWidth : descriptor.width);
    const heightRaw = decoded.height !== undefined && decoded.height !== null
      ? decoded.height
      : (decoded.naturalHeight !== undefined && decoded.naturalHeight !== null ? decoded.naturalHeight : descriptor.height);
    const width = Math.trunc(Number(widthRaw));
    const height = Math.trunc(Number(heightRaw));
    if (!image && !data) throw new Error('decoded image has neither image handle nor pixel data');
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
      throw new Error(`decoded image has invalid dimensions ${String(widthRaw)}x${String(heightRaw)}`);
    }
    return { image, data, width, height };
  }

  async function decodeDescriptorForElement(src, el) {
    let srcText = '';
    try { srcText = src === null || src === undefined ? '' : String(src); } catch (_srcError) { srcText = ''; }
    if (isEmptyImageSource(srcText)) {
      throw createImageEncodingError(`image decode failed: no fetchable image source for ${srcText}`);
    }
    const pseudo = {
      src: srcText,
      sourceInput: srcText,
      bytes: null,
      image: null,
      width: null,
      height: null,
      aliases: [],
      filter: 'linear',
      wrap: 'clamp',
      imageRendering: 'auto',
      sampling: 'linear',
      decodeImage: null,
    };
    void el;
    const decoded = await decodeDescriptor(pseudo);
    return { image: decoded.image, width: decoded.width, height: decoded.height, src: srcText };
  }

  async function decodeDescriptor(descriptor) {
    if (descriptor.image !== null) {
      return { image: descriptor.image, data: null, width: descriptor.width, height: descriptor.height };
    }
    const primary = primaryDecoderFor(descriptor);
    const envFallbackAllowed = !primary || primary.source === 'platform';
    const fallback = envDecode && envFallbackAllowed ? envDecode : null;
    if (!primary && !fallback) throw new Error('platform.decodeImage is not available');
    const input = decodeInputOf(descriptor);
    let decoded = null;
    let primaryError = null;
    if (primary) {
      try {
        decoded = normalizeDecoded(await primary.decode(input), descriptor);
      } catch (err) {
        primaryError = err;
      }
    }
    if (decoded === null && fallback) {
      try {
        decoded = normalizeDecoded(await fallback(input), descriptor);
      } catch (fallbackError) {
        if (primaryError) {
          const combined = new Error(`${errorMessage(primaryError)}; env.decodeImage fallback failed: ${errorMessage(fallbackError)}`);
          combined.cause = fallbackError;
          throw combined;
        }
        throw fallbackError;
      }
    }
    if (decoded === null) throw primaryError || new Error('platform.decodeImage is not available');
    return decoded;
  }

  async function run() {
    if (loadStarted) return { ok: false, message: 'image resource load already started' };
    loadStarted = true;
    const created = [];
    const byDedupKey = [];
    let nextPage = 0;
    for (let i = 0; i < descriptors.length; i += 1) {
      if (disposed) return { ok: false, disposed: true, entries: created };
      const descriptor = descriptors[i];
      if (!descriptorHasFetchableSource(descriptor)) continue;
      const dedupKey = dedupKeyOf(descriptor);
      const shared = byDedupKey.find((candidate) => sameDedupKey(candidate.keyParts, dedupKey));
      if (shared) {
        publishResourceEntry(descriptor, shared.entry);
        created.push({ src: descriptor.src, page: shared.entry.page, width: shared.entry.width, height: shared.entry.height });
        loadedCount = created.length;
        continue;
      }
      const page = IMAGE_PAGE_BASE + nextPage;
      nextPage += 1;
      let decoded;
      try {
        decoded = await decodeDescriptor(descriptor);
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) decode failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      try {
        if (!texturePipeline || typeof texturePipeline.createImageTexture !== 'function') {
          throw new Error('texture pipeline cannot create image textures');
        }
        texturePipeline.createImageTexture({
          page,
          width: decoded.width,
          height: decoded.height,
          src: descriptor.src,
          ...(decoded.image !== null ? { source: decoded.image } : {}),
          ...(decoded.image === null && decoded.data !== null ? { data: decoded.data } : {}),
          filter: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : descriptor.filter,
          imageRendering: descriptor.imageRendering || 'auto',
          sampling: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : (descriptor.sampling || descriptor.filter || 'linear'),
          wrap: descriptor.wrap,
        });
      } catch (err) {
        return {
          ok: false,
          failedSrc: descriptor.src,
          entries: created,
          message: `image descriptor #${i} (${descriptor.src}) texture upload failed: ${errorMessage(err)}`,
          cause: err,
        };
      }
      if (disposed) return { ok: false, disposed: true, entries: created };
      const entry = Object.freeze({
        resourceId: descriptor.src,
        textureRef: page,
        page,
        src: descriptor.src,
        uvRect: null,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.width,
        naturalHeight: decoded.height,
        imageRendering: descriptor.imageRendering || 'auto',
        sampling: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : (descriptor.sampling || descriptor.filter || 'linear'),
        filter: descriptor.imageRendering === 'pixelated' || descriptor.imageRendering === 'crisp-edges' ? 'nearest' : descriptor.filter,
      });
      publishResourceEntry(descriptor, entry);
      byDedupKey.push({ keyParts: dedupKey, entry });
      entries.push({
        src: descriptor.src,
        page,
        width: decoded.width,
        height: decoded.height,
        naturalWidth: decoded.width,
        naturalHeight: decoded.height,
      });
      created.push({ src: descriptor.src, page, width: decoded.width, height: decoded.height });
      loadedCount = created.length;
    }
    return { ok: true, entries: created };
  }

  return {
    active: true,
    count: descriptors.length,
    resourceMap: merged.container,
    descriptors: Object.freeze(descriptors.slice()),
    load: () => run(),
    /**
     * Create an element-like image (`src`/`complete`/`naturalWidth`/`onload`/
     * `onerror`/`decode()` per `createImageElementLike`) backed by this
     * loader's decoder chain (descriptor hooks do not apply; the descriptor
     * pipeline above remains the batch path). An explicit per-element
     * `loadImage`/`decodeImage`/`loader` in `imageOptions` wins over the
     * assembly decoder. The `src` setter never fires synchronously.
     */
    createImageElement: createElement,
    getEntries: () => entries.map((entry) => ({ ...entry })),
    getStats: () => ({
      requested: descriptors.length,
      loaded: loadedCount,
      pages: entries.map((entry) => entry.page),
    }),
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      return { disposed: true, alreadyDisposed: false };
    },
  };
}

export default createImageResourceLoader;
