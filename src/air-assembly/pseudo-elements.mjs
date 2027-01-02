/**
 * Pseudo-element bridge for the AIR1 runtime assembly (M573).
 *
 * Bridges the three pseudo-element capabilities merged in air-layout / air-style / air-runtime into
 * assembly helpers:
 *   - `isPseudoLayoutNode(node)`: identifies the synthetic `::before` / `::after` nodes air-layout
 *     creates (`{ nodeType: 1, pseudoOf: origin, pseudo: '::before' | '::after', ... }`) so the
 *     assembly's `getMarginAuto` hook can route pseudo nodes back to the origin element + pseudo
 *     pair (`styleResolver.getMarginAuto(origin, pseudo)` reads the cached pseudo side record).
 *   - `adaptPseudoContentForLayout(contentInfo)` / `adaptPseudoContentForPaint(contentInfo)`: adapt
 *     `StyleResolver#getPseudoContent(node, pseudo, options) -> { kind, raw, text, unsupported } | null`
 *     to the two consumers without decoding twice. Layout and paint both decode CSS string
 *     literals exactly once (hex escapes such as `\2713` / `\1F512`, the optional single-whitespace
 *     terminator after a hex escape, backslash-newline continuations and escaped quotes/backslashes
 *     are all resolved by the consumers' own CSS string decoders, so `raw` passes through verbatim):
 *       * `kind: 'string'` keeps the raw CSS literal (`raw`) so a literal `"none"` stays text and
 *         escapes stay single-decoded; fallback to `text` only when a custom resolver omits `raw`
 *         (layout re-quotes it so a literal `none` is never mistaken for the keyword). Function
 *         detection (`counter()` / `attr()` / `url()`) runs on the outside-quotes view of `raw`, so
 *         a quoted literal like `"counter(x)"` or `"encounter(x)"` stays literal text while a bare
 *         resolved `counter(...)` uses `text` and a bare unresolvable `attr(...)` / `url(...)`
 *         yields no text in both adapters.
 *       * `kind: 'none' | 'normal'` suppress the pseudo box in layout (`'none'`) and yield no paint
 *         text (`''`). A missing content declaration (`null`) behaves the same way for layout
 *         (CSS `content: normal` generates no box), while `content: ""` (`kind: 'string'` with an
 *         empty literal) keeps the empty pseudo box (`'""'`).
 *       * `kind: 'unsupported'` (`attr()` / `counter()` / `url()` ...) generates an empty-content
 *         box in layout (`''`) and no paint text (`''`), matching the resolver contract that
 *         `text` is empty and the runtime treats it as no text.
 *   - `createPseudoElementsFromLayout({ root, layoutPseudos, styleResolver, viewport })`: turns the
 *     `layoutTree(...).pseudos` map (`Map<originNode, Map<'::before'|'::after', LayoutBox>>`) into
 *     the descriptor batch consumed by `buildRenderPlan({ pseudoElements })` through air-runtime's
 *     `preparePseudoElements`:
 *       * only origins / pseudos whose box exists in `layoutPseudos` are considered, so paint boxes
 *         and layout boxes can never diverge (content none / display none / suppressed origins are
 *         absent from the layout map and produce no descriptor — the render plan falls back to the
 *         origin rect for every descriptor it receives, so emitting suppressed pseudos would paint
 *         wrongly sized boxes);
 *       * descriptor style/content come from `pseudoHooks` when supplied (the effective layout
 *         hooks — resolver-backed by default, explicit caller hooks when configured); otherwise
 *         from `styleResolver.resolvePseudo(origin, pseudo, { viewport })` / `getPseudoContent`;
 *         `layoutBox` is the layout box from the map. Any exception from resolver methods,
 *         hooks or style getters fails closed with a typed `StyleKernelResolverError`
 *         (`cause` preserved), never falling back to null/empty output. Hook precedence mirrors air-layout
 *         `readPseudoSpec`: a `getPseudoBox` result is authoritative only when it is a non-null
 *         object (non-object values fall back to `getPseudoStyle`), and absent/empty hook content
 *         defers to wrapper `content` / `text` fields instead of forcing `''`;
 *       * returns `null` when the map is missing/empty, the resolver lacks `resolvePseudo` or
 *         `getPseudoContent`, or no descriptor survives, so callers can leave runtime
 *         `deps.pseudoElements` unset and keep plans byte-identical.
 *     Box extras are not attached here: the runtime receives `pseudoBoxExtrasOf(node, pseudo)` as a
 *     live provider (resolver getBoxExtras, M240 derived from entry.computedBox), which
 *     `buildRenderPlan` consults once per normalized pseudo style.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals, no eval, LF endings.
 */

import { normalizePseudoElementName, preparePseudoElements } from '../air-runtime/render-plan-pseudo.mjs';
import { lookupPseudoBox } from '../air-layout/rust-layout.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../air-style/kernel-common.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';

export const PSEUDO_LAYOUT_ELEMENTS = Object.freeze(['::before', '::after']);

function pseudoBridgeError(message, cause) {
  if (cause instanceof StyleKernelResolverError) return cause;
  return new StyleKernelResolverError(message, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { cause });
}

// Module-level canonical lookup table plus a bounded memo for the pure string normalization.
// Layout and paint loops normalize the same pseudo names per node; the memo keeps repeats to a
// single Map hit while the first sighting still delegates to the air-runtime normalizer.
const PSEUDO_NAME_MEMO_MAX_ENTRIES = 64;
const PSEUDO_NAME_MEMO_MAX_LENGTH = 32;
const pseudoNameMemo = new Map(
  PSEUDO_LAYOUT_ELEMENTS.map((name) => [name, normalizePseudoElementName(name)]),
);

function normalizePseudoNameCached(value) {
  if (typeof value !== 'string') return normalizePseudoElementName(value);
  const memoized = pseudoNameMemo.get(value);
  if (memoized !== undefined) return memoized;
  const normalized = normalizePseudoElementName(value);
  if (value.length <= PSEUDO_NAME_MEMO_MAX_LENGTH && pseudoNameMemo.size < PSEUDO_NAME_MEMO_MAX_ENTRIES) {
    pseudoNameMemo.set(value, normalized);
  }
  return normalized;
}

/**
 * Normalize a pseudo-element selector to `'::before'` / `'::after'` (or null for other/malformed
 * names). Re-exports the air-runtime normalization so layout hooks and paint descriptors agree.
 *
 * @param {*} value
 * @returns {'::before'|'::after'|null}
 */
export function normalizePseudoName(value) {
  return normalizePseudoNameCached(value);
}

/**
 * True for synthetic pseudo-element nodes produced by air-layout's `createPseudoNode`:
 * `{ nodeType: 1, tag: '::before'|'::after', pseudoOf: origin, pseudo: '::before'|'::after' }`.
 * Unrelated objects carrying a `pseudo` string are ignored unless they also reference an origin
 * object through `pseudoOf`.
 *
 * @param {*} node
 * @returns {boolean}
 */
export function isPseudoLayoutNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (normalizePseudoNameCached(node.pseudo) === null) return false;
  const origin = node.pseudoOf;
  return origin !== undefined && origin !== null && typeof origin === 'object';
}

/**
 * Adapt resolver pseudo content info to the value air-layout's `getPseudoContent` callback consumes
 * (CSS content string / raw text; `'none'` suppresses the pseudo box).
 *
 * @param {*} contentInfo StyleResolver ContentInfo, string or null/undefined
 * @returns {string}
 */
// Returns `s` with string-literal spans blanked out, so function detection runs on the grammar
// outside quotes and never mistakes literal text such as `"counter(x)"` for a `counter()` call.
function pseudoContentOutsideQuotes(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < s.length && s[i] !== quote) {
        if (s[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const PSEUDO_RESOLVED_COUNTER = /\bcounters?\s*\(/i;
const PSEUDO_UNRESOLVED_FUNCTION = /\b(?:attr|url)\s*\(/i;
const PSEUDO_CONTENT_KEYWORDS = new Set(['none', 'normal']);

// Classify a raw `kind: 'string'` content value by CSS `content` grammar. A string component
// requires quotes; bare identifiers other than `none`/`normal` are invalid declarations (no
// generated content), and empty/whitespace raw falls back to the resolver's decoded `text`.
const PSEUDO_RAW_KIND_MEMO_MAX_ENTRIES = 64;
const PSEUDO_RAW_KIND_MEMO_MAX_LENGTH = 64;
const pseudoRawKindMemo = new Map();

function classifyPseudoContentRawUncached(trimmed) {
  if (trimmed === '') return 'empty';
  if (PSEUDO_CONTENT_KEYWORDS.has(trimmed.toLowerCase())) return 'keyword';
  const outside = pseudoContentOutsideQuotes(trimmed);
  if (PSEUDO_RESOLVED_COUNTER.test(outside)) return 'counter';
  if (PSEUDO_UNRESOLVED_FUNCTION.test(outside)) return 'unsupported';
  if (trimmed[0] === '"' || trimmed[0] === "'") return 'quoted';
  return 'invalid';
}

function classifyPseudoContentRaw(raw) {
  if (typeof raw !== 'string') return 'empty';
  const memoized = pseudoRawKindMemo.get(raw);
  if (memoized !== undefined) return memoized;
  const kind = classifyPseudoContentRawUncached(raw.trim());
  if (raw.length <= PSEUDO_RAW_KIND_MEMO_MAX_LENGTH && pseudoRawKindMemo.size < PSEUDO_RAW_KIND_MEMO_MAX_ENTRIES) {
    pseudoRawKindMemo.set(raw, kind);
  }
  return kind;
}

function quotePseudoContentText(text) {
  return `"${String(text || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\d ').replace(/\n/g, '\\a ')}"`;
}

export function adaptPseudoContentForLayout(contentInfo) {
  if (typeof contentInfo === 'string') return contentInfo;
  if (!contentInfo || typeof contentInfo !== 'object') return 'none';
  if (contentInfo.kind === 'string') {
    if (typeof contentInfo.raw === 'string') {
      const rawKind = classifyPseudoContentRaw(contentInfo.raw);
      if (rawKind === 'counter') return quotePseudoContentText(contentInfo.text);
      if (rawKind === 'unsupported') return '';
      if (rawKind === 'keyword' || rawKind === 'invalid') return 'none';
      if (rawKind === 'quoted') return contentInfo.raw;
    }
    if (typeof contentInfo.text === 'string' && contentInfo.text !== '') {
      // Custom resolver without `raw`: quote-escape the decoded text so layout does not mistake a
      // literal `none` for the skip keyword. Control characters survive as text (no raw decoder).
      return quotePseudoContentText(contentInfo.text);
    }
    return '';
  }
  if (contentInfo.kind === 'none' || contentInfo.kind === 'normal') return 'none';
  if (contentInfo.kind === 'unsupported') return '';
  if (typeof contentInfo.content === 'string') return contentInfo.content;
  if (typeof contentInfo.text === 'string') return contentInfo.text;
  return '';
}

/**
 * Adapt resolver pseudo content info to the descriptor `content` consumed by
 * `preparePseudoElements` / `buildRenderPlan` (the render plan performs the single CSS literal
 * decode; keywords and unsupported functions produce no text).
 *
 * @param {*} contentInfo StyleResolver ContentInfo, string or null/undefined
 * @returns {string}
 */
export function adaptPseudoContentForPaint(contentInfo) {
  if (typeof contentInfo === 'string') return contentInfo;
  if (!contentInfo || typeof contentInfo !== 'object') return '';
  if (contentInfo.kind === 'string') {
    if (typeof contentInfo.raw === 'string') {
      const rawKind = classifyPseudoContentRaw(contentInfo.raw);
      if (rawKind === 'counter') return typeof contentInfo.text === 'string' ? contentInfo.text : '';
      if (rawKind === 'unsupported' || rawKind === 'keyword' || rawKind === 'invalid') return '';
      if (rawKind === 'quoted') return contentInfo.raw;
    }
    return typeof contentInfo.text === 'string' ? contentInfo.text : '';
  }
  if (contentInfo.kind === 'none' || contentInfo.kind === 'normal' || contentInfo.kind === 'unsupported') return '';
  if (typeof contentInfo.content === 'string') return contentInfo.content;
  if (typeof contentInfo.text === 'string') return contentInfo.text;
  return '';
}

function preparedStyleFromHookValue(value) {
  if (!value || typeof value !== 'object') return null;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  if (value.f32 && value.u32 && typeof value.f32.length === 'number') return value;
  if (Object.prototype.hasOwnProperty.call(value, 'style') && value.style !== undefined) return value;
  for (const key of ['styleRecord', 'record']) {
    const inner = value[key];
    if (inner && typeof inner === 'object') return { ...value, style: inner };
  }
  return value;
}

function hookPseudoContentValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    if (typeof value.content === 'string') return value.content;
    if (typeof value.text === 'string') return value.text;
    return '';
  }
  return String(value);
}

function hasPseudoLayoutMap(layoutPseudos) {
  return Boolean(layoutPseudos)
    && typeof layoutPseudos.get === 'function'
    && typeof layoutPseudos.size === 'number'
    && layoutPseudos.size > 0;
}

const INHERITED_RAW_STYLE_PROPS = [
  ['font-family', 'fontFamily'],
  ['line-height', 'lineHeight'],
  ['letter-spacing', 'letterSpacing'],
  ['text-align', 'textAlign'],
  ['text-transform', 'textTransform'],
  ['white-space', 'whiteSpace'],
  ['word-break', 'wordBreak'],
  ['overflow-wrap', 'overflowWrap'],
  ['visibility', 'visibility'],
];

// M492 (S6-5d): any StyleRecord shape (legacy 80-word v1 record or 128-word
// v2 row). Only v2 rows are readable; a v1 record is detected solely so it is
// never spread as a plain style object and never slot-read.
function isAnyStyleRecordShape(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (value.f32 && value.u32 && typeof value.f32.length === 'number' && typeof value.u32.length === 'number') {
    return true;
  }
  return value.buffer instanceof ArrayBuffer && Boolean(value.f32 || value.u32);
}

// StyleRecord v2: 128-word rows. The kernel facade returns them from
// `resolvePseudo` / `resolveNode` / `getStyleRecordV2`; they are the only
// record shape read here (v1 slot reads were deleted in M492).
function isStyleRecordV2Shape(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Uint32Array) return value.length >= STYLE_RECORD_V2_STRIDE_WORDS;
  if (value.u32 && typeof value.u32.length === 'number') {
    return value.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS;
  }
  if (value instanceof ArrayBuffer) return value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4;
  if (ArrayBuffer.isView(value) && !(value instanceof Float32Array)) {
    return value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4;
  }
  return false;
}

function styleRecordV2WordsOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (value instanceof Uint32Array && value.length >= STYLE_RECORD_V2_STRIDE_WORDS) return value;
  if (value.u32 && typeof value.u32.length === 'number' && value.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS) {
    return value.u32;
  }
  if (value instanceof ArrayBuffer && value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
    return new Uint32Array(value, 0, STYLE_RECORD_V2_STRIDE_WORDS);
  }
  if (ArrayBuffer.isView(value) && !(value instanceof Float32Array)
    && value.byteLength >= STYLE_RECORD_V2_STRIDE_WORDS * 4) {
    return new Uint32Array(value.buffer, value.byteOffset, STYLE_RECORD_V2_STRIDE_WORDS);
  }
  return null;
}

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);
function readV2F32Word(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : NaN;
}

// Clone a v2 pseudo row with the CSS `display: inline` default (pseudo-elements
// are inline unless the author declares display). Never writes word 0 (schema
// rev): word 1 carries the layout display and rev1 word 120 the displayOverride
// (both must agree; rev0 rows stay rev0 and only rewrite word 1 when it is
// unset/block, keeping words 120..127 zero). Rev2/rev3 rows keep the rev1
// payload at words 120..125 and carry extras at 126/127, so they rewrite word
// 1 + word 120 exactly like rev1. Returns the input unchanged when the row
// already resolves to inline or carries a schema rev with no inline override.
function cloneStyleRecordV2WithInlineDisplay(value) {
  const words = styleRecordV2WordsOf(value);
  if (!words) return value;
  const rev = words[STYLE_V2_WORD.SCHEMA_REV] >>> 0;
  const inlineCode = STYLE_V2_REV1_DISPLAY_OVERRIDE.inline;
  const hasRev1Override = rev === STYLE_RECORD_V2_SCHEMA_REV_V1
    || rev === STYLE_RECORD_V2_SCHEMA_REV_V2
    || rev === STYLE_RECORD_V2_SCHEMA_REV_V3;
  if ((words[STYLE_V2_WORD.DISPLAY] >>> 0) === inlineCode
    && (!hasRev1Override || (words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0) === inlineCode)) {
    return value;
  }
  const copy = new Uint32Array(words.length);
  copy.set(words);
  copy[STYLE_V2_WORD.DISPLAY] = inlineCode;
  if (hasRev1Override) {
    copy[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = inlineCode;
  } else if (rev === 0) {
    // Rev0 rows require words 120..127 zero; only the layout display word
    // can carry the inline default (the rev1 override word is unavailable).
    if (copy[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] !== 0) return value;
  } else {
    return value;
  }
  return copy;
}

// True / false when the resolver can prove whether the winning pseudo declarations set `display`;
// null when the resolver shape is opaque (non-StyleResolver custom resolvers).
function pseudoDeclaredDisplay(resolver, node, name) {
  if (!resolver || typeof resolver !== 'object') return null;
  try {
    let entry = null;
    if (typeof resolver._lookupSideEntry === 'function') entry = resolver._lookupSideEntry(node, name);
    if (!entry && resolver._cache instanceof Map) {
      const cached = resolver._cache.get(node);
      if (cached && cached.pseudoElement === name) entry = cached;
    }
    if (entry && entry.effective && typeof entry.effective.has === 'function') {
      return entry.effective.has('display');
    }
  } catch (error) {
    throw pseudoBridgeError('pseudo declared-display lookup failed', error);
  }
  return null;
}

// M492 (S6-5d): the resolver's StyleRecord v2 row for a node (or its pseudo
// element). `getStyleRecordV2` is authoritative when present; the resolver
// cache entry's `styleRecordV2` is consulted only when `getStyleRecordV2`
// returns no v2 row, never after a throw. Returns null when the resolver
// exposes no v2 row (documented non-v1 default: no record reads).
function resolverStyleRecordV2(resolver, node, pseudoElement) {
  if (!resolver || typeof resolver !== 'object') return null;
  try {
    if (typeof resolver.getStyleRecordV2 === 'function') {
      const row = resolver.getStyleRecordV2(node, pseudoElement === undefined ? null : pseudoElement);
      if (isStyleRecordV2Shape(row)) return row;
    }
    let entry = null;
    if (typeof resolver._lookupSideEntry === 'function') {
      entry = resolver._lookupSideEntry(node, pseudoElement);
    }
    if (!entry && resolver._cache instanceof Map) {
      const cached = resolver._cache.get(node);
      if (cached && (pseudoElement === undefined || pseudoElement === null
        || cached.pseudoElement === pseudoElement)) {
        entry = cached;
      }
    }
    if (entry && isStyleRecordV2Shape(entry.styleRecordV2)) return entry.styleRecordV2;
  } catch (error) {
    throw pseudoBridgeError('pseudo StyleRecord v2 lookup failed', error);
  }
  return null;
}

// Kernel side tables carry interned font-family strings as a 0-based
// `fontFamilies` pool (id 1 -> pool[0]); the JS resolver keeps a live
// string->id interner instead. Read the origin row's textExtras
// `fontFamilyId` so plain pseudo styles inherit the kernel font family
// without the JS resolver's `entry.effective` side entry.
// Allocation-free interner scan: a module-level `Map.prototype.forEach` visitor avoids the
// iterator and per-entry `[value, id]` tuple arrays a `for...of` loop allocates on every call.
// The forward Map is mutated in place (kernel pool seeding appends entries), so the scan reads
// live contents with the original first-match rule: first non-empty string whose strict id
// matches the requested familyId.
let internerFamilyScanId = 0;
let internerFamilyScanResult;
function internerFamilyScanVisitor(id, value) {
  if (internerFamilyScanResult === undefined && id === internerFamilyScanId
    && typeof value === 'string' && value !== '') {
    internerFamilyScanResult = value;
  }
}

function internerFontFamilyById(families, familyId) {
  if (families.size === 0) return undefined;
  internerFamilyScanId = familyId;
  internerFamilyScanResult = undefined;
  families.forEach(internerFamilyScanVisitor);
  const result = internerFamilyScanResult;
  internerFamilyScanResult = undefined;
  return result;
}

function recordV2FontFamily(words, resolver) {
  if (!words || typeof resolver.getStyleRecordV2SideTables !== 'function') return undefined;
  const extrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  if (extrasId === 0) return undefined;
  let tables;
  try {
    tables = resolver.getStyleRecordV2SideTables();
  } catch (error) {
    throw pseudoBridgeError('getStyleRecordV2SideTables failed', error);
  }
  if (!tables || typeof tables !== 'object') return undefined;
  const extras = Array.isArray(tables.textExtras) ? tables.textExtras[extrasId - 1] : null;
  if (!extras || typeof extras !== 'object') return undefined;
  const familyId = extras.fontFamilyId;
  if (!Number.isInteger(familyId) || familyId <= 0) return undefined;
  const pool = tables.fontFamilies;
  if (Array.isArray(pool)) {
    const value = pool[familyId - 1];
    if (typeof value === 'string' && value !== '') return value;
  }
  let interner;
  try {
    interner = getStyleRecordV2Interner(tables);
  } catch (error) {
    throw pseudoBridgeError('StyleRecord v2 interner lookup failed', error);
  }
  const families = interner && interner.fontFamilies;
  if (families instanceof Map) {
    return internerFontFamilyById(families, familyId);
  }
  return undefined;
}

// M492 (S6-5d): read the inheritable color / font-size / font-weight from a
// StyleRecord v2 row (paint words 93..96, word 106, scalar slot 75/76). A
// legacy 80-word v1 record has no readable slots: the resolver's v2 row is
// used when one exists, else null (documented non-v1 default; the resolver
// entry fields below still supply inherited values).
function recordInheritedStyleFields(record, resolver, node) {
  if (!record || typeof record !== 'object') return null;
  const v2Record = isStyleRecordV2Shape(record)
    ? record
    : resolverStyleRecordV2(resolver, node);
  const words = v2Record ? styleRecordV2WordsOf(v2Record) : null;
  if (!words) return null;
  const fields = {};
  const r = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_R);
  const g = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_G);
  const b = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_B);
  const a = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_A);
  if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
    fields.color = [r, g, b, a];
  }
  if ((words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
    const fontSize = readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
    if (Number.isFinite(fontSize) && fontSize > 0) fields.fontSize = fontSize;
  }
  const fontWeight = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
  if (Number.isFinite(fontWeight) && fontWeight > 0) fields.fontWeight = fontWeight;
  const fontFamily = recordV2FontFamily(words, resolver);
  if (fontFamily !== undefined) fields.fontFamily = fontFamily;
  return fields;
}

// Build the inheritable plain-style fields of the originating element so pseudo styles returned as
// plain objects (custom hooks / custom resolvers) inherit color, typography and text properties
// instead of falling back to black 16px paint defaults.
function originInheritedStyle(resolver, node, options) {
  const base = {};
  if (!resolver || typeof resolver !== 'object' || !node || typeof node !== 'object') return base;
  let record = null;
  if (typeof resolver.resolveNode === 'function') {
    try {
      record = resolver.resolveNode(node, options);
    } catch (error) {
      throw pseudoBridgeError('origin resolveNode failed', error);
    }
  }
  let entry = null;
  try {
    if (typeof resolver._lookupSideEntry === 'function') entry = resolver._lookupSideEntry(node);
    if (!entry && resolver._cache instanceof Map) entry = resolver._cache.get(node) || null;
  } catch (error) {
    throw pseudoBridgeError('origin side entry lookup failed', error);
  }
  if (record && typeof record === 'object') {
    let fields;
    try {
      fields = recordInheritedStyleFields(record, resolver, node);
    } catch (error) {
      throw pseudoBridgeError('origin inherited style record read failed', error);
    }
    if (fields) {
      if (fields.color !== undefined) base.color = fields.color;
      if (fields.fontSize !== undefined) base.fontSize = fields.fontSize;
      if (fields.fontWeight !== undefined) base.fontWeight = fields.fontWeight;
      if (fields.fontFamily !== undefined) base.fontFamily = fields.fontFamily;
    }
  }
  if (entry && typeof entry === 'object') {
    if (entry.color && typeof entry.color === 'object') {
      base.color = [entry.color.r, entry.color.g, entry.color.b, entry.color.a];
    }
    if (typeof entry.fontSize === 'number') base.fontSize = entry.fontSize;
    if (typeof entry.fontWeight === 'number') base.fontWeight = entry.fontWeight;
    if (typeof entry.letterSpacing === 'number') base.letterSpacing = entry.letterSpacing;
    for (const [prop, field] of INHERITED_RAW_STYLE_PROPS) {
      let raw;
      if (entry.effective && typeof entry.effective.get === 'function' && entry.effective.has(prop)) {
        raw = entry.effective.get(prop);
      } else if (entry.inheritedEffective && typeof entry.inheritedEffective.get === 'function') {
        raw = entry.inheritedEffective.get(prop);
      }
      if (typeof raw === 'string') base[field] = raw;
    }
  }
  return base;
}

function inheritPlainPseudoStyle(style, resolver, node, options) {
  if (!style || typeof style !== 'object' || Array.isArray(style)) return style;
  const inherited = originInheritedStyle(resolver, node, options);
  const out = { ...style };
  for (const key of Object.keys(inherited)) {
    if (out[key] === undefined) out[key] = inherited[key];
  }
  const display = out.display;
  if (display === undefined || display === null || display === '') {
    out.display = 'inline';
  } else if (typeof display === 'string') {
    const lower = display.trim().toLowerCase();
    if (lower === 'initial' || lower === 'unset') out.display = 'inline';
  }
  return out;
}

// Pseudo-elements inherit from their originating element and default to `display: inline` (the CSS
// initial value) unless the author rule explicitly sets `display`. Resolver StyleRecords already
// carry inheritance; when the pseudo rule omits `display`, patch a private copy to INLINE so the
// shared cached origin/pseudo record is never mutated. Plain hook styles merge inherited fields and
// fill the inline default directly.
//
// M492 (S6-5d): only StyleRecord v2 rows are read. A legacy 80-word v1 record
// is resolved to the resolver's v2 row when one exists; when no v2 row is
// available the pseudo has no readable style and this returns null (documented
// non-v1 default: the descriptor is dropped, no v1 slot reads).
function normalizePseudoStyleValue(value, resolver, node, name, options) {
  if (!value || typeof value !== 'object') return value;
  if (isStyleRecordV2Shape(value)) {
    if (pseudoDeclaredDisplay(resolver, node, name) !== false) return value;
    return cloneStyleRecordV2WithInlineDisplay(value);
  }
  if (isAnyStyleRecordShape(value)) {
    const v2Row = resolverStyleRecordV2(resolver, node, name);
    if (!v2Row) return null;
    return normalizePseudoStyleValue(v2Row, resolver, node, name, options);
  }
  for (const key of ['style', 'styleRecord', 'record']) {
    let inner;
    try { inner = value[key]; } catch (error) {
      throw pseudoBridgeError('pseudo style field read failed', error);
    }
    if (!inner || typeof inner !== 'object') continue;
    let normalized;
    if (isStyleRecordV2Shape(inner)) {
      normalized = pseudoDeclaredDisplay(resolver, node, name) === false
        ? cloneStyleRecordV2WithInlineDisplay(inner)
        : inner;
    } else if (isAnyStyleRecordShape(inner)) {
      const v2Row = resolverStyleRecordV2(resolver, node, name);
      if (!v2Row) return null;
      normalized = pseudoDeclaredDisplay(resolver, node, name) === false
        ? cloneStyleRecordV2WithInlineDisplay(v2Row)
        : v2Row;
    } else {
      normalized = inheritPlainPseudoStyle(inner, resolver, node, options);
    }
    return { ...value, style: normalized };
  }
  return inheritPlainPseudoStyle(value, resolver, node, options);
}

// M347: carry the v2 row explicitly on the paint descriptor so
// `preparePseudoElements` copies `descriptor.styleRecordV2` and the render
// plan's `pseudoStyleFor` normalizes the exact row the resolver returned
// (instead of re-querying the provider for it).
function withPseudoV2Descriptor(value) {
  if (!value || typeof value !== 'object') return value;
  if (isStyleRecordV2Shape(value)) {
    const words = styleRecordV2WordsOf(value);
    if (words) return { style: value, styleRecordV2: words };
  }
  for (const key of ['style', 'styleRecord', 'record']) {
    let inner;
    try { inner = value[key]; } catch (error) {
      throw pseudoBridgeError('pseudo descriptor style field read failed', error);
    }
    if (!inner || typeof inner !== 'object') continue;
    if (isStyleRecordV2Shape(inner)) {
      const words = styleRecordV2WordsOf(inner);
      if (words) return { ...value, style: inner, styleRecordV2: words };
    }
  }
  return value;
}

/**
 * Build the pseudo-element descriptor batch for one layout pass.
 *
 * `pseudoHooks` (optional) are the resolved layout call-context hooks (`getPseudoStyle` /
 * `getPseudoBox` / `getPseudoContent`, already bound to the layout viewport). When supplied they are
 * authoritative, so explicit caller pseudo hooks win for paint exactly as they do for layout; when
 * absent the resolver accessors are used directly.
 *
 * @param {{ root: object, layoutPseudos: Map|object|null, styleResolver?: object, viewport?: object,
 *   pseudoHooks?: { getPseudoStyle?: Function, getPseudoBox?: Function, getPseudoContent?: Function } }} input
 * @returns {object[]|null} descriptors for `buildRenderPlan({ pseudoElements })`, or null when none
 */
export function createPseudoElementsFromLayout(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const root = opts.root;
  const layoutPseudos = opts.layoutPseudos;
  const resolver = opts.styleResolver;
  const pseudoHooks = opts.pseudoHooks && typeof opts.pseudoHooks === 'object' ? opts.pseudoHooks : null;
  if (!root || typeof root !== 'object') return null;
  if (!hasPseudoLayoutMap(layoutPseudos)) return null;
  const hookStyle = pseudoHooks
    ? (typeof pseudoHooks.getPseudoBox === 'function'
      ? pseudoHooks.getPseudoBox
      : (typeof pseudoHooks.getPseudoStyle === 'function' ? pseudoHooks.getPseudoStyle : null))
    : null;
  const hookContent = pseudoHooks && typeof pseudoHooks.getPseudoContent === 'function'
    ? pseudoHooks.getPseudoContent
    : null;
  if (pseudoHooks) {
    if (hookStyle === null) return null;
  } else if (
    !resolver
    || typeof resolver !== 'object'
    || typeof resolver.resolvePseudo !== 'function'
    || typeof resolver.getPseudoContent !== 'function'
  ) {
    return null;
  }
  const viewport = opts.viewport && typeof opts.viewport === 'object' ? opts.viewport : null;
  const options = viewport ? { viewport } : undefined;
  const contentOptions = viewport ? { viewport } : undefined;

  function resolveHookStyle(node, name) {
    let boxValue = null;
    let authoritative = false;
    if (typeof pseudoHooks.getPseudoBox === 'function') {
      try {
        boxValue = pseudoHooks.getPseudoBox(node, name);
      } catch (error) {
        throw pseudoBridgeError('getPseudoBox hook failed', error);
      }
      // Match air-layout readPseudoSpec: only a non-null, non-array object return is
      // authoritative; primitives (eg true) and arrays defer to getPseudoStyle on the
      // non-exceptional path (a throw from getPseudoBox fails closed above).
      if (boxValue !== null
        && boxValue !== undefined
        && typeof boxValue === 'object'
        && !Array.isArray(boxValue)) {
        authoritative = true;
      }
    }
    if (authoritative) return preparedStyleFromHookValue(boxValue);
    if (typeof pseudoHooks.getPseudoStyle === 'function') {
      let value = null;
      try {
        value = pseudoHooks.getPseudoStyle(node, name);
      } catch (error) {
        throw pseudoBridgeError('getPseudoStyle hook failed', error);
      }
      return preparedStyleFromHookValue(value);
    }
    return null;
  }

  function getPseudoStyle(node, pseudo) {
    if (!lookupPseudoBox(layoutPseudos, node, pseudo)) return null;
    const name = normalizePseudoNameCached(pseudo);
    if (name === null) return null;
    try {
      if (pseudoHooks) {
        return withPseudoV2Descriptor(
          normalizePseudoStyleValue(resolveHookStyle(node, name), resolver, node, name, options),
        );
      }
      const record = resolver.resolvePseudo(node, name, options);
      return record && typeof record === 'object'
        ? withPseudoV2Descriptor(normalizePseudoStyleValue(record, resolver, node, name, options))
        : null;
    } catch (error) {
      throw pseudoBridgeError('pseudo style resolution failed', error);
    }
  }

  function getPseudoContent(node, pseudo) {
    const name = normalizePseudoNameCached(pseudo);
    if (name === null) return '';
    if (pseudoHooks) {
      if (!hookContent) return undefined;
      try {
        const value = hookPseudoContentValue(hookContent(node, name));
        // Empty/absent hook content means "no opinion": return undefined so
        // preparePseudoElements defers to wrapper content/text fields (or ''), matching
        // air-layout's descriptor-content precedence in readPseudoSpec.
        return value === '' ? undefined : value;
      } catch (error) {
        throw pseudoBridgeError('getPseudoContent hook failed', error);
      }
    }
    try {
      const info = resolver.getPseudoContent(node, name, contentOptions);
      return adaptPseudoContentForPaint(info);
    } catch (error) {
      throw pseudoBridgeError('getPseudoContent failed', error);
    }
  }

  function layoutPseudoBox(node, pseudo) {
    return lookupPseudoBox(layoutPseudos, node, pseudo);
  }

  const descriptors = preparePseudoElements(root, {
    getPseudoStyle,
    getPseudoContent,
    layoutPseudoBox,
  });
  return Array.isArray(descriptors) && descriptors.length > 0 ? descriptors : null;
}
