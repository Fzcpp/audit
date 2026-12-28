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
 *         `layoutBox` is the layout box from the map. Hook precedence mirrors air-layout
 *         `readPseudoSpec`: a `getPseudoBox` result is authoritative only when it is a non-null
 *         object (non-object values fall back to `getPseudoStyle`), and absent/empty hook content
 *         defers to wrapper `content` / `text` fields instead of forcing `''`;
 *       * returns `null` when the map is missing/empty, the resolver lacks `resolvePseudo` or
 *         `getPseudoContent`, or no descriptor survives, so callers can leave runtime
 *         `deps.pseudoElements` unset and keep plans byte-identical.
 *     Box extras are not attached here: the runtime receives `pseudoBoxExtrasOf(node, pseudo)` as a
 *     live provider (`getBoxExtras`), which `buildRenderPlan` consults once per normalized pseudo
 *     style.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals, no eval, LF endings.
 */

import { normalizePseudoElementName, preparePseudoElements } from '../air-runtime/render-plan.mjs';
import { lookupPseudoBox } from '../air-layout/js-layout.mjs';

export const PSEUDO_LAYOUT_ELEMENTS = Object.freeze(['::before', '::after']);

/**
 * Normalize a pseudo-element selector to `'::before'` / `'::after'` (or null for other/malformed
 * names). Re-exports the air-runtime normalization so layout hooks and paint descriptors agree.
 *
 * @param {*} value
 * @returns {'::before'|'::after'|null}
 */
export function normalizePseudoName(value) {
  return normalizePseudoElementName(value);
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
  if (normalizePseudoElementName(node.pseudo) === null) return false;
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

export function adaptPseudoContentForLayout(contentInfo) {
  if (typeof contentInfo === 'string') return contentInfo;
  if (!contentInfo || typeof contentInfo !== 'object') return 'none';
  if (contentInfo.kind === 'string') {
    if (typeof contentInfo.raw === 'string' && contentInfo.raw !== '') {
      const outside = pseudoContentOutsideQuotes(contentInfo.raw);
      if (PSEUDO_RESOLVED_COUNTER.test(outside)) {
        return `"${String(contentInfo.text || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\d ').replace(/\n/g, '\\a ')}"`;
      }
      if (PSEUDO_UNRESOLVED_FUNCTION.test(outside)) return '';
      return contentInfo.raw;
    }
    if (typeof contentInfo.text === 'string' && contentInfo.text !== '') {
      // Custom resolver without `raw`: quote-escape the decoded text so layout does not mistake a
      // literal `none` for the skip keyword. Control characters survive as text (no raw decoder).
      return `"${contentInfo.text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\d ').replace(/\n/g, '\\a ')}"`;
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
    if (typeof contentInfo.raw === 'string' && contentInfo.raw.trim() !== '') {
      const outside = pseudoContentOutsideQuotes(contentInfo.raw);
      if (PSEUDO_RESOLVED_COUNTER.test(outside)) {
        return typeof contentInfo.text === 'string' ? contentInfo.text : '';
      }
      if (PSEUDO_UNRESOLVED_FUNCTION.test(outside)) return '';
      return contentInfo.raw;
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
      } catch (_pseudoBoxError) {
        boxValue = null;
      }
      // Match air-layout readPseudoSpec: only a non-null, non-array object return is
      // authoritative; primitives (eg true) and arrays fall back to getPseudoStyle.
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
      } catch (_pseudoStyleHookError) {
        value = null;
      }
      return preparedStyleFromHookValue(value);
    }
    return null;
  }

  function getPseudoStyle(node, pseudo) {
    if (!lookupPseudoBox(layoutPseudos, node, pseudo)) return null;
    const name = normalizePseudoElementName(pseudo);
    if (name === null) return null;
    if (pseudoHooks) return resolveHookStyle(node, name);
    try {
      const record = resolver.resolvePseudo(node, name, options);
      return record && typeof record === 'object' ? record : null;
    } catch (_pseudoResolveError) {
      return null;
    }
  }

  function getPseudoContent(node, pseudo) {
    const name = normalizePseudoElementName(pseudo);
    if (name === null) return '';
    if (pseudoHooks) {
      if (!hookContent) return undefined;
      try {
        const value = hookPseudoContentValue(hookContent(node, name));
        // Empty/absent hook content means "no opinion": return undefined so
        // preparePseudoElements falls back to wrapper content/text fields (or ''), matching
        // air-layout's descriptor-content precedence in readPseudoSpec.
        return value === '' ? undefined : value;
      } catch (_pseudoContentHookError) {
        return undefined;
      }
    }
    let info;
    try {
      info = resolver.getPseudoContent(node, name, contentOptions);
    } catch (_pseudoContentError) {
      info = null;
    }
    return adaptPseudoContentForPaint(info);
  }

  function layoutPseudoBox(node, pseudo) {
    return lookupPseudoBox(layoutPseudos, node, pseudo);
  }

  let descriptors;
  try {
    descriptors = preparePseudoElements(root, {
      getPseudoStyle,
      getPseudoContent,
      layoutPseudoBox,
    });
  } catch (_prepareError) {
    return null;
  }
  return Array.isArray(descriptors) && descriptors.length > 0 ? descriptors : null;
}
