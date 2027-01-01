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

const PSEUDO_NAME_BY_KEY = Object.freeze(Object.assign(Object.create(null), {
  before: PSEUDO_BEFORE,
  after: PSEUDO_AFTER,
}));

const PSEUDO_RUN_KEYS = Object.freeze(['runs', 'textRuns', 'contentRuns', 'glyphs']);

const PSEUDO_EMPTY_OPTIONS = Object.freeze({});

export const PSEUDO_DESCRIPTOR_KEYS = new Set([
  'originNode', 'origin', 'pseudo', 'pseudoElement', 'style', 'rawStyle', 'layoutBox', 'box', 'rect',
  'content', 'text', 'order', 'runs', 'textRuns', 'contentRuns', 'glyphs', 'boxExtras', 'clipRect',
  'backgroundLayers', 'styleRecordV2',
]);

const PSEUDO_CONTENT_KEYWORDS = new Set([
  'none', 'normal', 'open-quote', 'close-quote', 'no-open-quote', 'no-close-quote',
]);

const PSEUDO_CONTENT_KEYWORD_MAX_LENGTH = 14;

const PSEUDO_UNRESOLVABLE_FUNCTION = /\b(?:attr|counters?|url)\s*\(/i;


function hasOwnProp(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}


function isCssWhitespaceCode(code) {
  return code === 32
    || (code >= 9 && code <= 13)
    || code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff;
}


function isHexDigitCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}


// Returns `s` with string-literal spans blanked out, so unresolvable CSS content functions are
// detected outside quotes without mistaking literal text such as `"counter(x)"` for a function.
function pseudoContentOutsideQuotes(s) {
  const len = s.length;
  let out = '';
  let i = 0;
  let segStart = 0;
  while (i < len) {
    const code = s.charCodeAt(i);
    if (code === 34 || code === 39) {
      if (i > segStart) out += s.slice(segStart, i);
      i += 1;
      while (i < len) {
        const inner = s.charCodeAt(i);
        if (inner === 92) {
          i += 2;
          continue;
        }
        i += 1;
        if (inner === code) break;
      }
      out += ' ';
      segStart = i;
      continue;
    }
    i += 1;
  }
  if (segStart < len) out += s.slice(segStart);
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
  const hit = PSEUDO_NAME_BY_KEY[s];
  return hit === undefined ? null : hit;
}


// Decodes a CSS content value made of one or more adjacent string literals (`"a" "b"` -> 'ab'), handling
// simple and hex escapes; returns null when the text is not a well-formed literal sequence.
function decodeCssContentStrings(text) {
  const s = text.trim();
  if (!s) return null;
  const len = s.length;
  let i = 0;
  let out = '';
  let sawString = false;
  while (i < len) {
    while (i < len && isCssWhitespaceCode(s.charCodeAt(i))) i += 1;
    if (i >= len) break;
    const quoteCode = s.charCodeAt(i);
    if (quoteCode !== 34 && quoteCode !== 39) return null;
    sawString = true;
    i += 1;
    let closed = false;
    while (i < len) {
      const code = s.charCodeAt(i);
      if (code === 92 && i + 1 < len) {
        const nextCode = s.charCodeAt(i + 1);
        if (isHexDigitCode(nextCode)) {
          let j = i + 1;
          let hexCount = 0;
          let codePoint = 0;
          while (j < len && hexCount < 6 && isHexDigitCode(s.charCodeAt(j))) {
            const c = s.charCodeAt(j);
            const digit = c <= 57 ? c - 48 : (c <= 70 ? c - 55 : c - 87);
            codePoint = codePoint * 16 + digit;
            j += 1;
            hexCount += 1;
          }
          if (j < len && isCssWhitespaceCode(s.charCodeAt(j))) j += 1;
          out += codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\ufffd';
          i = j;
          continue;
        }
        if (nextCode === 110) out += '\n';
        else if (nextCode === 116) out += '\t';
        else if (nextCode !== 10) out += s[i + 1];
        i += 2;
        continue;
      }
      if (code === quoteCode) {
        closed = true;
        i += 1;
        break;
      }
      out += s[i];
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
  if (trimmed.length <= PSEUDO_CONTENT_KEYWORD_MAX_LENGTH
    && PSEUDO_CONTENT_KEYWORDS.has(trimmed.toLowerCase())) return '';
  if (PSEUDO_UNRESOLVABLE_FUNCTION.test(trimmed)
    && PSEUDO_UNRESOLVABLE_FUNCTION.test(pseudoContentOutsideQuotes(trimmed))) return '';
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
  for (let i = 0; i < PSEUDO_RUN_KEYS.length; i += 1) {
    const key = PSEUDO_RUN_KEYS[i];
    const value = raw[key];
    if (value !== undefined && value !== null) {
      runsRaw = value;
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
export function preparePseudoElements(root, options = PSEUDO_EMPTY_OPTIONS) {
  if (!root || typeof root !== 'object') throw new TypeError('preparePseudoElements: root is required');
  const opts = options && typeof options === 'object' ? options : PSEUDO_EMPTY_OPTIONS;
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
    if (Array.isArray(node.childNodes) || Array.isArray(node.children)) {
      const kids = childrenOf(node);
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
    if (!isElementLikeNode(node)) continue;
    for (let p = 0; p < PSEUDO_PAINT_ORDER.length; p += 1) {
      const pseudo = PSEUDO_PAINT_ORDER[p];
      const raw = getPseudoStyle(node, pseudo);
      if (!raw || typeof raw !== 'object') continue;
      let wrapper = null;
      let style = raw;
      if (!isStyleRecord(raw) && hasOwnProp(raw, 'style')) {
        wrapper = raw;
        style = raw.style;
      }
      if (!style || typeof style !== 'object') continue;
      const holder = wrapper || raw;
      let content;
      if (hasOwnProp(holder, 'text') && typeof holder.text === 'string') content = holder.text;
      else if (hasOwnProp(holder, 'content') && typeof holder.content === 'string') content = holder.content;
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
      if (hasOwnProp(holder, 'layoutBox')) {
        layoutBox = holder.layoutBox === null || holder.layoutBox === undefined ? null : normalizeRect(holder.layoutBox);
      } else if (layoutPseudoBox) {
        layoutBox = normalizeRect(layoutPseudoBox(node, pseudo, style));
      }
      let boxExtras = null;
      if (hasOwnProp(holder, 'boxExtras')) boxExtras = holder.boxExtras;
      else if (boxExtrasOf) boxExtras = boxExtrasOf(node, pseudo, style);
      let runs;
      for (let r = 0; r < PSEUDO_RUN_KEYS.length; r += 1) {
        const key = PSEUDO_RUN_KEYS[r];
        if (hasOwnProp(holder, key)) {
          const value = holder[key];
          if (value !== undefined && value !== null) {
            runs = value;
            break;
          }
        }
      }
      const clipRect = hasOwnProp(holder, 'clipRect') && holder.clipRect !== null && holder.clipRect !== undefined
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
