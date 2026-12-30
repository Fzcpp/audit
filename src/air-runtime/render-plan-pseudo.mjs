/**
 * AIR runtime RenderPlan pseudo-element helpers: ::before/::after descriptor normalization and
 * preparation. Pure functions; no host globals.
 */

import { isStyleRecordV2Words } from './style-record-v2-normalize.mjs';

import {
  childrenOf,
  cloneExtraValue,
  isStyleRecord,
  normalizeRect,
} from './render-plan-base.mjs';


export const PSEUDO_BEFORE = '::before';

const PSEUDO_AFTER = '::after';

const PSEUDO_PAINT_ORDER = Object.freeze([PSEUDO_BEFORE, PSEUDO_AFTER]);

const PSEUDO_NAME_BY_KEY = Object.freeze({ before: PSEUDO_BEFORE, after: PSEUDO_AFTER });

export const PSEUDO_DESCRIPTOR_KEYS = new Set([
  'originNode', 'origin', 'pseudo', 'pseudoElement', 'style', 'rawStyle', 'layoutBox', 'box', 'rect',
  'content', 'text', 'order', 'runs', 'textRuns', 'contentRuns', 'glyphs', 'boxExtras', 'clipRect',
  'backgroundLayers', 'styleRecordV2',
]);

const PSEUDO_CONTENT_KEYWORDS = new Set([
  'none', 'normal', 'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
]);

const PSEUDO_UNRESOLVABLE_FUNCTION = /\b(?:attr|counters?|url)\s*\(/i;


// Returns `s` with string-literal spans blanked out, so unresolvable CSS content functions are
// detected outside quotes without mistaking literal text such as `"counter(x)"` for a function.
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


/**
 * Pure: normalize a pseudo-element selector name to the supported paintable set (`'::before'` / `'::after'`).
 * Accepts `'::before'`, `':before'`, `'before'`, `'::AFTER'` (trimmed, case-insensitive); returns null for
 * any other pseudo-element name or malformed input.
 */
export function normalizePseudoElementName(value) {
  if (value === PSEUDO_BEFORE || value === PSEUDO_AFTER) return value;
  if (typeof value !== 'string') return null;
  let s = value.trim().toLowerCase();
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  return Object.prototype.hasOwnProperty.call(PSEUDO_NAME_BY_KEY, s) ? PSEUDO_NAME_BY_KEY[s] : null;
}


// Decodes a CSS content value made of one or more adjacent string literals (`"a" "b"` -> 'ab'), handling
// simple and hex escapes; returns null when the text is not a well-formed literal sequence.
function decodeCssContentStrings(text) {
  const s = text.trim();
  if (!s) return null;
  let i = 0;
  let out = '';
  let sawString = false;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) break;
    const quote = s[i];
    if (quote !== '"' && quote !== "'") return null;
    sawString = true;
    i += 1;
    let closed = false;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[i + 1];
        if (/[0-9a-fA-F]/.test(next)) {
          let j = i + 1;
          let hex = '';
          while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) {
            hex += s[j];
            j += 1;
          }
          if (j < s.length && /\s/.test(s[j])) j += 1;
          const codePoint = parseInt(hex, 16);
          out += codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
          i = j;
          continue;
        }
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next !== '\n') out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i += 1;
        break;
      }
      out += ch;
      i += 1;
    }
    if (!closed) return null;
  }
  return sawString ? out : null;
}


// Resolves descriptor content/text into the text painted for a pseudo-element. Non-empty `text` wins.
// A CSS string literal sequence is decoded once; keywords and content carrying an unresolvable
// attr()/counter()/url() function outside quotes yield ''. Already-resolved plain text is preserved
// as given (meaningful leading/trailing spaces), so only its emptiness test uses a trimmed copy.
function normalizePseudoContent(content, text) {
  if (typeof text === 'string' && text.length > 0) return text;
  if (typeof content !== 'string') return '';
  const trimmed = content.trim();
  if (!trimmed) return '';
  if (PSEUDO_CONTENT_KEYWORDS.has(trimmed.toLowerCase())) return '';
  if (PSEUDO_UNRESOLVABLE_FUNCTION.test(pseudoContentOutsideQuotes(trimmed))) return '';
  const decoded = decodeCssContentStrings(content);
  return decoded !== null ? decoded : content;
}


function isElementLikeNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}


export function isPseudoOriginKey(value) {
  if (value && typeof value === 'object') return true;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}


export function normalizePseudoDescriptor(raw, fallbackOrigin, forcedPseudo, sequence) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const originCandidate = raw.originNode !== undefined
    ? raw.originNode
    : (raw.origin !== undefined ? raw.origin : fallbackOrigin);
  if (!isPseudoOriginKey(originCandidate)) return null;
  const pseudoRaw = raw.pseudo !== undefined ? raw.pseudo : (raw.pseudoElement !== undefined ? raw.pseudoElement : forcedPseudo);
  const pseudo = normalizePseudoElementName(pseudoRaw);
  if (pseudo === null) return null;
  const rawStyle = raw.style !== undefined ? raw.style : (raw.rawStyle !== undefined ? raw.rawStyle : null);
  const boxRaw = raw.layoutBox !== undefined ? raw.layoutBox : (raw.box !== undefined ? raw.box : raw.rect);
  const layoutBox = boxRaw === undefined || boxRaw === null ? null : normalizeRect(boxRaw);
  const clipRaw = raw.clipRect;
  const clipRect = clipRaw === undefined || clipRaw === null ? null : normalizeRect(clipRaw);
  let runsRaw = null;
  for (const key of ['runs', 'textRuns', 'contentRuns', 'glyphs']) {
    if (raw[key] !== undefined && raw[key] !== null) {
      runsRaw = raw[key];
      break;
    }
  }
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : sequence;
  return {
    originNode: originCandidate,
    pseudo,
    rawStyle: rawStyle && typeof rawStyle === 'object' ? rawStyle : null,
    layoutBox,
    clipRect,
    content: normalizePseudoContent(raw.content, raw.text),
    runsRaw,
    order,
    sequence,
    boxExtras: raw.boxExtras !== undefined ? raw.boxExtras : null,
    backgroundLayers: Array.isArray(raw.backgroundLayers) ? cloneExtraValue(raw.backgroundLayers) : null,
    descriptor: raw,
    styleReady: false,
    normalizedStyle: null,
  };
}


/**
 * Pure: enumerate elements of `root` that resolve a non-null `::before` / `::after` style and synthesize
 * descriptor records for `buildRenderPlan({ pseudoElements })`. See the module header for the callback
 * contract (`getPseudoStyle`, `layoutPseudoBox`, `contentOf`/`getPseudoContent`, `boxExtrasOf`/
 * `getPseudoBoxExtras`), defaults (layoutBox null, content '', sequential order) and engine wiring notes.
 */
export function preparePseudoElements(root, options = {}) {
  if (!root || typeof root !== 'object') throw new TypeError('preparePseudoElements: root is required');
  const opts = options && typeof options === 'object' ? options : {};
  const getPseudoStyle = opts.getPseudoStyle;
  if (typeof getPseudoStyle !== 'function') {
    throw new TypeError('preparePseudoElements: options.getPseudoStyle(node, pseudo) is required');
  }
  const layoutPseudoBox = typeof opts.layoutPseudoBox === 'function' ? opts.layoutPseudoBox : null;
  const contentOf = typeof opts.contentOf === 'function'
    ? opts.contentOf
    : (typeof opts.getPseudoContent === 'function' ? opts.getPseudoContent : null);
  const boxExtrasOf = typeof opts.boxExtrasOf === 'function'
    ? opts.boxExtrasOf
    : (typeof opts.getPseudoBoxExtras === 'function' ? opts.getPseudoBoxExtras : null);
  const descriptors = [];
  let order = 0;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const kids = childrenOf(node);
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    if (!isElementLikeNode(node)) continue;
    for (const pseudo of PSEUDO_PAINT_ORDER) {
      const raw = getPseudoStyle(node, pseudo);
      if (!raw || typeof raw !== 'object') continue;
      let wrapper = null;
      let style = raw;
      if (!isStyleRecord(raw) && Object.prototype.hasOwnProperty.call(raw, 'style')) {
        wrapper = raw;
        style = raw.style;
      }
      if (!style || typeof style !== 'object') continue;
      const holder = wrapper || raw;
      const hasOwn = (key) => Object.prototype.hasOwnProperty.call(holder, key);
      let content;
      if (hasOwn('text') && typeof holder.text === 'string') content = holder.text;
      else if (hasOwn('content') && typeof holder.content === 'string') content = holder.content;
      if (content === undefined && contentOf) {
        const provided = contentOf(node, pseudo, style);
        if (typeof provided === 'string') content = provided;
        else if (provided && typeof provided === 'object') {
          if (typeof provided.text === 'string') content = provided.text;
          else if (typeof provided.content === 'string') content = provided.content;
        }
      }
      if (content === undefined) content = '';
      let layoutBox = null;
      if (hasOwn('layoutBox')) {
        layoutBox = holder.layoutBox === null || holder.layoutBox === undefined ? null : normalizeRect(holder.layoutBox);
      } else if (layoutPseudoBox) {
        layoutBox = normalizeRect(layoutPseudoBox(node, pseudo, style));
      }
      let boxExtras = null;
      if (hasOwn('boxExtras')) boxExtras = holder.boxExtras;
      else if (boxExtrasOf) boxExtras = boxExtrasOf(node, pseudo, style);
      let runs;
      for (const key of ['runs', 'textRuns', 'contentRuns', 'glyphs']) {
        if (hasOwn(key) && holder[key] !== undefined && holder[key] !== null) {
          runs = holder[key];
          break;
        }
      }
      const clipRect = hasOwn('clipRect') && holder.clipRect !== null && holder.clipRect !== undefined
        ? normalizeRect(holder.clipRect)
        : null;
      const descriptor = {
        originNode: node,
        pseudo,
        style,
        layoutBox,
        content,
        order: order++,
      };
      if (boxExtras !== null && boxExtras !== undefined) descriptor.boxExtras = boxExtras;
      if (isStyleRecordV2Words(holder.styleRecordV2)) descriptor.styleRecordV2 = holder.styleRecordV2;
      if (runs !== undefined) descriptor.runs = runs;
      if (clipRect !== null) descriptor.clipRect = clipRect;
      descriptors.push(descriptor);
    }
  }
  return descriptors;
}
