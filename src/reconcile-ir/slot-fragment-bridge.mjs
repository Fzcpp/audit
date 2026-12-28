// FragmentSlot / dynamic HTML fragment bridge over merged src/reconcile + src/runtime.
// Pure JS, browser-safe: no builtin imports, no host DOM globals, no code evaluation.

import {
  VOID_TAGS,
  decodeHtmlEntities,
  parseHtml,
  parseTemplate,
  sha256Hex,
  tokenizeHtml,
} from '../reconcile/skeleton.mjs';
import { planReconcile as defaultPlanReconcile } from '../reconcile/reconcile.mjs';
import { FALLBACK_REASON_CODES } from '../runtime/metrics.mjs';

const URL_ATTRS = new Set([
  'href', 'src', 'xlink:href', 'action', 'formaction', 'cite', 'background',
  'poster', 'data', 'longdesc', 'usemap', 'profile', 'manifest', 'icon', 'ping',
]);

const COMPLEX_UNREGISTERED_TAGS = new Set([
  'canvas', 'svg', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'iframe', 'object', 'embed', 'link', 'base', 'meta', 'foreignobject',
]);

const FRAG_EXPR = '__fragItems';

// Downstream skeleton parsing is recursive; fragments nested deeper than this are
// classified malformed (fallback-l3) instead of exhausting the call stack.
const MAX_FRAGMENT_DEPTH = 1000;

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function normalizeHtml(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\r\n?/g, '\n');
}

// Hostile-input coercion: strings pass through, null/undefined become '', and
// every other primitive is coerced with String(). Objects, symbols, bigints,
// functions and throwing getters never reach String() (which would invoke
// attacker-controlled toString/valueOf/Symbol.toPrimitive and can throw a
// foreign error out of the bridge). Such values degrade to '' so callers get
// the documented fallback classification instead of an uncaught throw.
function safeHtmlText(value) {
  if (value === undefined || value === null) return '';
  const t = typeof value;
  if (t === 'string') return value;
  if (t === 'number' || t === 'boolean') return String(value);
  return '';
}

// Read `obj[key]` once, treating a throwing getter / revoked proxy as
// "absent" (undefined). Keeps hostile accessors from crashing the bridge
// while preserving the normal fast path byte-for-byte.
function safeGet(obj, key) {
  if (obj === null || obj === undefined) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeHasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

// templateId / fragmentSlotName passthrough: keep null/undefined as null,
// keep genuine strings verbatim, and coerce other primitives with String().
// Objects/functions/symbols/bigints are not stringified (attacker toString
// must never run here) and degrade to null, which also keeps the result
// JSON-serializable and free of caller object aliasing.
function safeIdValue(value) {
  if (value === undefined || value === null) return null;
  const t = typeof value;
  if (t === 'string') return value;
  if (t === 'number' || t === 'boolean') return String(value);
  return null;
}

function enc(value) {
  const s = String(value == null ? '' : value);
  return `${s.length}:${s}|`;
}

function encList(list) {
  return `${list.length}[${list.map(enc).join('')}]`;
}

function hasSlotPart(parts) {
  if (!Array.isArray(parts)) return false;
  for (const part of parts) if (part && part.type === 'slot') return true;
  return false;
}

function firstSlotExpr(parts) {
  if (!Array.isArray(parts)) return null;
  for (const part of parts) if (part && part.type === 'slot') return part.expr;
  return null;
}

function classSetKey(value) {
  return String(value == null ? '' : value)
    .split(/[\t\n\f\r ]+/)
    .filter(Boolean)
    .sort(codeUnitCompare)
    .join(' ');
}

function stripJsWhitespaceAndControls(value) {
  return String(value).replace(/[\u0000-\u0020]+/g, '');
}

function safeStringify(value) {
  const t = typeof value;
  if (t === 'string') return value;
  if (t === 'number' || t === 'boolean') return String(value);
  return '';
}

// HTML5 named character references needed for URL/scheme safety plus common markup entities.
// [codePoints, allowLegacyNoSemicolonInAttr]
const HTML5_ENTITIES = new Map([
  ['amp', [0x26, true]], ['lt', [0x3c, true]], ['gt', [0x3e, true]],
  ['quot', [0x22, true]], ['nbsp', [0xa0, true]], ['not', [0xac, true]],
  ['copy', [0xa9, true]], ['reg', [0xae, true]], ['sect', [0xa7, true]],
  ['para', [0xb6, true]], ['middot', [0xb7, true]], ['deg', [0xb0, true]],
  ['plusmn', [0xb1, true]], ['sup2', [0xb2, true]], ['sup3', [0xb3, true]],
  ['sup1', [0xb9, true]], ['micro', [0xb5, true]], ['frac14', [0xbc, true]],
  ['frac12', [0xbd, true]], ['frac34', [0xbe, true]], ['times', [0xd7, true]],
  ['divide', [0xf7, true]], ['cent', [0xa2, true]], ['pound', [0xa3, true]],
  ['yen', [0xa5, true]], ['curren', [0xa4, true]], ['brvbar', [0xa6, true]],
  ['uml', [0xa8, true]], ['ordf', [0xaa, true]], ['laquo', [0xab, true]],
  ['shy', [0xad, true]], ['macr', [0xaf, true]], ['acute', [0xb4, true]],
  ['cedil', [0xb8, true]], ['ordm', [0xba, true]], ['raquo', [0xbb, true]],
  ['iquest', [0xbf, true]], ['Agrave', [0xc0, true]], ['Aacute', [0xc1, true]],
  ['Atilde', [0xc3, true]], ['Eacute', [0xc9, true]], ['agrave', [0xe0, true]],
  ['eacute', [0xe9, true]], ['ntilde', [0xf1, true]],
  ['apos', [0x27, false]], ['colon', [0x3a, true]], ['Tab', [0x09, true]],
  ['NewLine', [0x0a, true]], ['semi', [0x3b, false]], ['sol', [0x2f, false]],
  ['bsol', [0x5c, false]], ['excl', [0x21, false]], ['num', [0x23, false]],
  ['dollar', [0x24, false]], ['percnt', [0x25, false]], ['lpar', [0x28, false]],
  ['rpar', [0x29, false]], ['ast', [0x2a, false]], ['plus', [0x2b, false]],
  ['comma', [0x2c, false]], ['period', [0x2e, false]], ['equals', [0x3d, false]],
  ['quest', [0x3f, false]], ['commat', [0x40, false]], ['lsqb', [0x5b, false]],
  ['rsqb', [0x5d, false]], ['Hat', [0x5e, false]], ['lowbar', [0x5f, false]],
  ['grave', [0x60, false]], ['lcub', [0x7b, false]], ['verbar', [0x7c, false]],
  ['rcub', [0x7d, false]], ['lbrace', [0x7b, false]], ['rbrace', [0x7d, false]],
  ['lbrack', [0x5b, false]], ['rbrack', [0x5d, false]], ['larr', [0x2190, false]],
  ['uarr', [0x2191, false]], ['rarr', [0x2192, false]], ['darr', [0x2193, false]],
  ['hellip', [0x2026, false]], ['mdash', [0x2014, false]], ['ndash', [0x2013, false]],
  ['lsquo', [0x2018, false]], ['rsquo', [0x2019, false]], ['ldquo', [0x201c, false]],
  ['rdquo', [0x201d, false]], ['bull', [0x2022, false]], ['trade', [0x2122, false]],
  ['euro', [0x20ac, false]], ['ensp', [0x2002, false]], ['emsp', [0x2003, false]],
  ['thinsp', [0x2009, false]], ['zwj', [0x200d, false]], ['zwnj', [0x200c, false]],
  ['ZeroWidthSpace', [0x200b, false]], ['NegativeThinSpace', [0x200b, false]],
  ['NegativeMediumSpace', [0x200b, false]], ['NegativeThickSpace', [0x200b, false]],
  ['NegativeVeryThinSpace', [0x200b, false]], ['NonBreakingSpace', [0xa0, false]],
]);

const HTML5_LEGACY_NAMES_SORTED = Array.from(HTML5_ENTITIES.entries())
  .filter(([, v]) => v[1])
  .map(([k]) => k)
  .sort((a, b) => b.length - a.length);

const HTML5_ALL_NAMES_SORTED = Array.from(HTML5_ENTITIES.keys())
  .sort((a, b) => b.length - a.length);

function isAsciiAlnum(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function fromCodePoints(cps) {
  return String.fromCodePoint(...cps);
}

// Decode HTML5 numeric and named character references.
// aggressiveNoSemicolon=true also decodes semicolon-less named entities in attribute-like contexts
// (used as a second-pass conservative check for URL safety).
function decodeHtml5EntitiesHtml5Rules(input, options = {}) {
  const s = String(input == null ? '' : input);
  const inAttribute = options.inAttribute !== false;
  const aggressive = options.aggressive === true;
  let out = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '&') {
      out += s[i];
      i += 1;
      continue;
    }
    if (i + 1 >= s.length) {
      out += '&';
      i += 1;
      continue;
    }
    if (s[i + 1] === '#') {
      let j = i + 2;
      let base = 10;
      if (s[j] === 'x' || s[j] === 'X') {
        base = 16;
        j += 1;
      }
      const digitsStart = j;
      while (j < s.length) {
        const ch = s[j];
        const ok = base === 16 ? /[0-9a-fA-F]/.test(ch) : /[0-9]/.test(ch);
        if (!ok) break;
        j += 1;
      }
      if (j === digitsStart) {
        out += '&';
        i += 1;
        continue;
      }
      const rawCp = parseInt(s.slice(digitsStart, j), base);
      // HTML5 numeric character reference end state mappings (0 -> U+FFFD, surrogates, C1 control replacements).
      let cp = rawCp;
      if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
      const c1Map = {
        0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
        0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
        0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
        0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
        0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
        0x9e: 0x017e, 0x9f: 0x0178,
      };
      if (c1Map[cp] !== undefined) cp = c1Map[cp];
      out += fromCodePoints([cp]);
      if (s[j] === ';') j += 1;
      i = j;
      continue;
    }

    // Named reference: first try longest semicolon-terminated name, then legacy no-semicolon.
    let matched = false;
    const namesToTry = aggressive ? HTML5_ALL_NAMES_SORTED : HTML5_LEGACY_NAMES_SORTED;
    for (const name of namesToTry) {
      if (!s.startsWith(name, i + 1)) continue;
      const after = i + 1 + name.length;
      const hasSemi = s[after] === ';';
      const meta = HTML5_ENTITIES.get(name);
      const emit = fromCodePoints([meta[0]]);
      if (hasSemi) {
        out += emit;
        i = after + 1;
        matched = true;
        break;
      }
      if (!meta[1] && !aggressive) continue;
      const nextCh = s[after];
      if (aggressive) {
        out += emit;
        i = after;
        matched = true;
        break;
      }
      if (inAttribute && (nextCh === '=' || isAsciiAlnum(nextCh))) continue;
      if (!isAsciiAlnum(nextCh) && nextCh !== '=') {
        out += emit;
        i = after;
        matched = true;
        break;
      }
    }
    if (!matched) {
      out += '&';
      i += 1;
    }
  }
  return out;
}

function isDangerousCompactUrl(compact) {
  return compact.startsWith('javascript:')
    || compact.startsWith('vbscript:')
    || compact.startsWith('data:text/html');
}

function isUnsafeUrlValue(rawValue, attrName) {
  if (attrName === 'srcdoc') return true;
  const raw = rawValue == null ? '' : String(rawValue);
  const variants = [
    raw,
    decodeHtmlEntities(raw),
    decodeHtml5EntitiesHtml5Rules(raw, { inAttribute: true, aggressive: false }),
    decodeHtml5EntitiesHtml5Rules(raw, { inAttribute: true, aggressive: true }),
    decodeHtml5EntitiesHtml5Rules(decodeHtmlEntities(raw), { inAttribute: true, aggressive: true }),
  ];

  for (const variant of variants) {
    const compact = stripJsWhitespaceAndControls(variant).toLowerCase().replace(/['"]/g, '');
    if (URL_ATTRS.has(attrName)) {
      if (isDangerousCompactUrl(compact)) return true;
      if (attrName === 'ping') {
        // Space-separated URL list: check every candidate token after stripping control chars.
        const tokens = variant.toLowerCase().split(/[\s\u0000-\u0020]+/).filter(Boolean).map(stripJsWhitespaceAndControls);
        for (const token of tokens) if (isDangerousCompactUrl(token)) return true;
      }
    }
    if (attrName === 'style') {
      if (compact.includes('url(javascript:') || compact.includes('url(vbscript:')
        || compact.includes('javascript:') || compact.includes('vbscript:')) {
        return true;
      }
      if (isDangerousCompactUrl(compact)) return true;
    }
    if (attrName === 'srcset') {
      // srcset is a comma-separated candidate list; check both full compact string and comma-split URLs.
      if (compact.includes('javascript:') || compact.includes('vbscript:')) return true;
    }
  }

  if (attrName === 'srcset') {
    const variantsSafe = variants.every((v) => !/javascript|vbscript/i.test(stripJsWhitespaceAndControls(v)));
    if (!variantsSafe) return true;
  }
  return false;
}

const SMIL_VALUE_ATTRS = new Set(['values', 'to', 'from']);
const SMIL_ANIMATION_TAGS = new Set(['animate', 'set', 'animateTransform', 'animateMotion']);

function isScriptCapableSvgDataUrl(rawValue) {
  const raw = rawValue == null ? '' : String(rawValue);
  return /data\s*:\s*image\s*\/\s*svg\s*\+xml/i.test(decodeHtmlEntities(raw));
}

function inspectHtml(html) {
  const flags = { malformedInterpolation: false };
  const tokens = tokenizeHtml(html, { interpolate: false, flags });
  const openTokens = [];
  let hasScript = false;
  let eventAttr = null;
  let unsafeUrl = null;
  let malformed = false;
  let maxDepth = 0;
  // Depth tracking mirrors buildPlanTree in skeleton.mjs: void/self-closing
  // elements never enter the stack, implied end tags pop, and a close tag
  // truncates the stack at its matching open (no match = no-op). Counting
  // raw open/close tokens instead would inflate depth for flat void-element
  // siblings and let mismatched closes shrink the count.
  const openStack = [];
  const pCloserTags = new Set([
    'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir',
    'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'listing', 'main', 'menu', 'nav', 'ol',
    'p', 'plaintext', 'pre', 'search', 'section', 'summary', 'table', 'ul', 'xmp',
  ]);
  const buttonScopeBoundaryTags = new Set([
    'applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template', 'button',
  ]);
  const impliesCloseTag = (openTag, topTag) => {
    if (openTag === 'li') return topTag === 'li';
    if (pCloserTags.has(openTag)) return topTag === 'p';
    if (openTag === 'tr') return topTag === 'tr' || topTag === 'td' || topTag === 'th';
    if (openTag === 'td' || openTag === 'th') return topTag === 'td' || topTag === 'th';
    if (openTag === 'option') return topTag === 'option';
    return false;
  };
  const closeOpenTag = (tag) => {
    if (tag === 'p') {
      for (let s = openStack.length - 1; s >= 0; s -= 1) {
        if (openStack[s] === 'p') { openStack.length = s; break; }
        if (buttonScopeBoundaryTags.has(openStack[s])) break;
      }
      return;
    }
    for (let s = openStack.length - 1; s >= 0; s -= 1) {
      if (openStack[s] === tag) { openStack.length = s; break; }
    }
  };
  let smilValueUnsafe = false;
  let smilUnsafeAttr = null;

  for (let ti = 0; ti < tokens.length; ti += 1) {
    const tok = tokens[ti];
    if (tok.type === 'open') {
      if (!tok.selfClosing && !VOID_TAGS.has(tok.tag)) {
        while (openStack.length > 0 && impliesCloseTag(tok.tag, openStack[openStack.length - 1])) openStack.pop();
        openStack.push(tok.tag);
        if (openStack.length > maxDepth) maxDepth = openStack.length;
      }
      if (maxDepth > MAX_FRAGMENT_DEPTH) {
        malformed = true;
        flags.malformedInterpolationReason = 'deeply-nested';
        break;
      }
    } else if (tok.type === 'close') {
      closeOpenTag(tok.tag);
      continue;
    } else {
      continue;
    }
    openTokens.push(tok);
    if (!tok.closed) malformed = true;
    if (tok.tag === 'script') hasScript = true;
    const tokLower = String(tok.tag || '').toLowerCase();
    const isSmil = SMIL_ANIMATION_TAGS.has(tok.tag) || SMIL_ANIMATION_TAGS.has(tokLower);
    let smilTargetsUrl = false;
    if (isSmil) {
      const tgt = tok.attrs.find((a) => a.nameLower === 'attributename');
      if (tgt && /^(?:xlink:)?href$/i.test(stripJsWhitespaceAndControls(String(tgt.hasValue ? tgt.value : '')))) {
        smilTargetsUrl = true;
      }
    }
    for (const attr of tok.attrs) {
      const name = attr.nameLower;
      if (!eventAttr && name.length > 2 && name.startsWith('on')) eventAttr = name;
      if (!unsafeUrl && isUnsafeUrlValue(attr.value, name)) unsafeUrl = name;
      if (!unsafeUrl && tokLower === 'object' && name === 'data' && isScriptCapableSvgDataUrl(attr.value)) unsafeUrl = name;
      if (smilTargetsUrl && SMIL_VALUE_ATTRS.has(name)) {
        // SMIL `values` is a semicolon-separated list; every segment is a candidate URL.
        const parts = String(attr.hasValue ? attr.value : '').split(';');
        for (const part of parts) {
          if (isUnsafeUrlValue(part, 'href')) {
            smilValueUnsafe = true;
            if (smilUnsafeAttr === null) smilUnsafeAttr = name;
          }
        }
      }
    }
    if (smilValueUnsafe && unsafeUrl === null) unsafeUrl = smilUnsafeAttr;
  }
  if (maxDepth > MAX_FRAGMENT_DEPTH) malformed = true;

  const tree = malformed && maxDepth > MAX_FRAGMENT_DEPTH
    ? { type: 'root', id: 'root', tag: '#root', children: [], shapeKey: null, componentShapeKey: null, tagShapeKey: null }
    : parseHtml(html);
  return {
    html,
    tokens,
    openTokens,
    tree,
    flags,
    hasScript,
    eventAttr,
    unsafeUrl,
    malformed,
    maxDepth,
  };
}

function containsFragmentSlot(planNode) {
  // Iterative walk with a visited set: a cyclic or extremely deep plan tree
  // (caller-supplied "parsed template") must not overflow the call stack.
  // Anything beyond the fragment-depth envelope reads as "contains a
  // fragment slot" so the caller takes the safe fallback path.
  const seen = new Set();
  const stack = [planNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (node.type === 'fragment-slot') return true;
    let children;
    try {
      children = Array.isArray(node.children) ? node.children : [];
    } catch {
      return true;
    }
    for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
  }
  return false;
}

// Extract values for slot expressions in `parts` given the concrete rendered string.
function extractValuesFromParts(parts, concreteText) {
  const out = {};
  if (!Array.isArray(parts)) return out;
  const slots = parts.filter((p) => p && p.type === 'slot');
  if (slots.length === 0) return out;
  const s = String(concreteText == null ? '' : concreteText);
  let cursor = 0;
  let ok = true;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === 'static') {
      const value = String(part.value);
      if (value === '') continue;
      const idx = s.indexOf(value, cursor);
      if (idx === -1) {
        ok = false;
        break;
      }
      cursor = idx + value.length;
    } else if (part.type === 'slot') {
      let nextStatic = '';
      for (let j = i + 1; j < parts.length; j += 1) {
        if (parts[j] && parts[j].type === 'static' && parts[j].value !== '') {
          nextStatic = String(parts[j].value);
          break;
        }
      }
      let end = s.length;
      if (nextStatic !== '') {
        const idx = s.indexOf(nextStatic, cursor);
        if (idx !== -1) end = idx;
      }
      out[part.expr] = s.slice(cursor, end);
      cursor = end;
    }
  }

  if (!ok) {
    for (const slot of slots) out[slot.expr] = s;
  }
  return out;
}

function collectPlanNodeSlotValues(planNode, concreteNode, out, rawStyleOf) {
  if (!planNode || !concreteNode) return;
  if (planNode.type === 'text' && concreteNode.type === 'text') {
    Object.assign(out, extractValuesFromParts(planNode.parts, concreteNode.text));
    return;
  }
  if (planNode.type !== 'element' || concreteNode.type !== 'element') return;

  if (planNode.classParts && hasSlotPart(planNode.classParts)) {
    Object.assign(out, extractValuesFromParts(planNode.classParts, concreteNode.classes.join(' ')));
  }
  if (planNode.styleParts && hasSlotPart(planNode.styleParts)) {
    const styleText = rawStyleOf ? rawStyleOf(concreteNode) : '';
    Object.assign(out, extractValuesFromParts(planNode.styleParts, styleText));
  }
  for (const attr of planNode.attrs || []) {
    if (!attr || !hasSlotPart(attr.parts)) continue;
    const value = concreteNode.attrs && concreteNode.attrs[attr.name] !== undefined
      ? concreteNode.attrs[attr.name]
      : '';
    Object.assign(out, extractValuesFromParts(attr.parts, value));
  }

  const planKids = Array.isArray(planNode.children) ? planNode.children.filter((c) => c.type !== 'fragment-slot') : [];
  const concKids = Array.isArray(concreteNode.children) ? concreteNode.children : [];
  const count = Math.min(planKids.length, concKids.length);
  for (let i = 0; i < count; i += 1) {
    collectPlanNodeSlotValues(planKids[i], concKids[i], out, rawStyleOf);
  }
}

// Extract normalized skeleton + slot values from concrete HTML.
// options.template (optional): parsed template or template source used to separate static vs dynamic classes.
export function extractFragmentSkeleton(input, options = {}) {
  // Hostile input (throwing toString/valueOf, Symbol, BigInt, object) must
  // not crash extraction: only strings and number/boolean primitives are
  // stringified; everything else degrades to '' (empty-document skeleton).
  const html = normalizeHtml(safeHtmlText(input));
  const opts = options && typeof options === 'object' ? options : {};
  let inspected = null;
  const injected = safeGet(opts, '_inspected');
  if (injected && safeGet(injected, 'tree') && Array.isArray(safeGet(injected, 'tree') && safeGet(safeGet(injected, 'tree'), 'children')) && Array.isArray(safeGet(injected, 'tokens'))) {
    inspected = injected;
  } else {
    inspected = inspectHtml(html);
  }
  const root = inspected.tree;
  const tokens = inspected.tokens;

  let planRoot = null;
  const templateOpt = safeGet(opts, 'template');
  if (templateOpt) {
    try {
      const isParsed = safeGet(templateOpt, 'isParsedTemplate') === true;
      const isRoot = !isParsed && safeGet(templateOpt, 'type') === 'root' && Array.isArray(safeGet(templateOpt, 'children'));
      const tpl = isParsed
        ? templateOpt
        : (isRoot
          ? { root: templateOpt }
          : parseTemplate(templateOpt));
      const tplRoot = tpl ? safeGet(tpl, 'root') : null;
      if (tplRoot && !containsFragmentSlot(tplRoot)) planRoot = tplRoot;
    } catch {
      planRoot = null;
    }
  }

  const openQueue = tokens.filter((t) => t.type === 'open');
  let openCursor = 0;
  const slots = [];
  const tags = [];
  const elementNodes = [];
  const allNodes = [];

  const readOpenTokensForElement = (node) => {
    tags.push(node.tag);
    elementNodes.push(node);
    let openTok = openQueue[openCursor] && openQueue[openCursor].tag === node.tag
      ? openQueue[openCursor]
      : null;
    if (openTok) openCursor += 1;
    else {
      for (let k = openCursor; k < openQueue.length; k += 1) {
        if (openQueue[k].tag === node.tag) {
          openTok = openQueue[k];
          openCursor = k + 1;
          break;
        }
      }
    }

    const rawAttrMap = new Map();
    if (openTok) {
      for (const a of openTok.attrs) {
        if (!rawAttrMap.has(a.nameLower)) rawAttrMap.set(a.nameLower, a);
      }
    } else {
      for (const name of Object.keys(node.attrs || {})) {
        rawAttrMap.set(name, { nameLower: name, value: node.attrs[name], hasValue: true });
      }
      if (node.classes.length) rawAttrMap.set('class', { nameLower: 'class', value: node.classes.join(' '), hasValue: true });
      if (Object.keys(node.style || {}).length) rawAttrMap.set('style', { nameLower: 'style', value: '', hasValue: true });
    }
    return rawAttrMap;
  };

  const walkChildren = (concreteChildren, planChildren, parentTag, parentPath) => {
    const sigParts = [];
    let planIdx = 0;

    for (let i = 0; i < concreteChildren.length; i += 1) {
      const node = concreteChildren[i];
      if (!node) continue;
      const path = `${parentPath}/${node.type === 'element' ? node.tag : '#text'}[${i}]`;

      let planNode = null;
      if (planChildren) {
        while (planIdx < planChildren.length && planChildren[planIdx].type === 'fragment-slot') planIdx += 1;
        const candidate = planChildren[planIdx];
        if (candidate && candidate.type === node.type
          && (node.type !== 'element' || candidate.tag === node.tag)) {
          planNode = candidate;
          planIdx += 1;
        }
      }

      if (node.type === 'text') {
        const slotIndex = slots.length;
        const expr = planNode && hasSlotPart(planNode.parts) ? firstSlotExpr(planNode.parts) : null;
        const name = expr || `text:${slotIndex}`;
        const rawTag = parentTag === 'style' || parentTag === 'textarea' || parentTag === 'title' || parentTag === 'script'
          ? parentTag
          : null;
        slots.push({
          slotIndex,
          slotIndexOrName: slotIndex,
          name,
          slotName: name,
          expr,
          kind: 'text',
          attrName: null,
          value: node.text,
          nodeId: node.id,
          path,
          parentTag,
          rawTag,
        });
        sigParts.push('T()');
        continue;
      }

      if (node.type !== 'element') continue;

      const info = collectElementMeta(node, path, planNode);
      const childSigs = walkChildren(node.children || [], planNode ? planNode.children : null, node.tag, path);
      // Class values live in class slots; signature records tag + attribute keys + child topology.
      const sig = `E(${enc(node.tag)}${encList(info.attrNames)}${encList([])}${childSigs.join('')})`;
      sigParts.push(sig);
    }
    return sigParts;
  };

  const collectElementMeta = (node, path, planNode) => {
    const rawAttrMap = readOpenTokensForElement(node);
    const attrNames = Array.from(rawAttrMap.keys()).sort(codeUnitCompare);
    const styleAttr = rawAttrMap.get('style');

    for (const name of attrNames) {
      if (name === 'class' || name === 'style') continue;
      const slotIndex = slots.length;
      const planAttr = planNode && Array.isArray(planNode.attrs)
        ? planNode.attrs.find((a) => a.name === name)
        : null;
      const expr = planAttr ? firstSlotExpr(planAttr.parts) : null;
      const sname = expr || `attr:${name}:${slotIndex}`;
      slots.push({
        slotIndex,
        slotIndexOrName: slotIndex,
        name: sname,
        slotName: sname,
        expr,
        kind: 'attr',
        attrName: name,
        value: node.attrs[name] !== undefined ? node.attrs[name] : '',
        nodeId: node.id,
        path,
        parentTag: node.tag,
        rawTag: null,
      });
    }

    if (rawAttrMap.has('style')) {
      const slotIndex = slots.length;
      const expr = planNode ? firstSlotExpr(planNode.styleParts) : null;
      const sname = expr || `style:${slotIndex}`;
      slots.push({
        slotIndex,
        slotIndexOrName: slotIndex,
        name: sname,
        slotName: sname,
        expr,
        kind: 'style',
        attrName: 'style',
        value: styleAttr ? decodeHtmlEntities(styleAttr.hasValue ? styleAttr.value : '') : '',
        nodeId: node.id,
        path,
        parentTag: node.tag,
        rawTag: null,
      });
    }

    if (rawAttrMap.has('class') || (planNode && planNode.classParts)) {
      const slotIndex = slots.length;
      const expr = planNode ? firstSlotExpr(planNode.classParts) : null;
      const sname = expr || `class:${slotIndex}`;
      slots.push({
        slotIndex,
        slotIndexOrName: slotIndex,
        name: sname,
        slotName: sname,
        expr,
        kind: 'class',
        attrName: 'class',
        value: node.classes.join(' '),
        nodeId: node.id,
        path,
        parentTag: node.tag,
        rawTag: null,
      });
    }

    return { attrNames };
  };

  const rootSigs = walkChildren(root.children || [], planRoot ? planRoot.children : null, '#root', '');
  const signature = `R(${rootSigs.join('')})`;
  const skeletonKey = `sk_${sha256Hex(signature).slice(0, 32)}`;
  const slotValues = slots.map((s) => s.value);
  const slotMap = Object.create(null);
  for (const slot of slots) slotMap[slot.name] = slot.value;

  return {
    html,
    skeletonKey,
    signature,
    shapeKey: root.shapeKey,
    componentShapeKey: root.componentShapeKey,
    tagShapeKey: root.tagShapeKey,
    root,
    tree: root,
    tags,
    elementNodes,
    nodes: allNodes,
    slots,
    slotValues,
    slotMap,
    hasScript: inspected.hasScript,
    eventAttr: inspected.eventAttr,
    unsafeUrl: inspected.unsafeUrl,
    malformed: inspected.malformed,
  };
}

export const extractSkeleton = extractFragmentSkeleton;

export function skeletonKeyOf(input, options) {
  return extractFragmentSkeleton(input, options).skeletonKey;
}

// ---------------------------------------------------------------------------
// knownTemplates normalization

function looksLikeSingleTemplateObject(obj) {
  if (!obj || typeof obj !== 'object') return false;
  try {
    if (Array.isArray(obj)) return false;
  } catch {
    return false;
  }
  if (safeGet(obj, 'isParsedTemplate') === true) return true;
  const fields = [
    'html', 'template', 'source', 'skeletonKey', 'shapeKey', 'componentShapeKey',
    'tagShapeKey', 'itemTemplate', 'templateId', 'fragments',
  ];
  return fields.some((f) => safeHasOwn(obj, f));
}

function safeParseTemplate(source, fragments) {
  try {
    let input;
    if (source && typeof source === 'object' && typeof source !== 'string') {
      input = source;
    } else {
      input = fragments !== undefined && fragments !== null
        ? { html: source, fragments }
        : source;
    }
    return parseTemplate(input);
  } catch {
    return null;
  }
}

function itemRootOf(parsed) {
  if (!parsed || !parsed.root || !Array.isArray(parsed.root.children)) return null;
  const meaningful = parsed.root.children.filter((c) => {
    if (c.type !== 'text') return true;
    if (Array.isArray(c.parts)) {
      for (const p of c.parts) if (p.type === 'static' && String(p.value).trim() !== '') return true;
      for (const p of c.parts) if (p.type === 'slot') return true;
      return false;
    }
    return false;
  });
  if (meaningful.length !== 1 || meaningful[0].type !== 'element') return null;
  return meaningful[0];
}

function normalizeKnownTemplates(knownTemplates) {
  const rawEntries = [];
  if (!knownTemplates) return [];
  // Hostile containers (throwing ownKeys/get traps, revoked proxies, a Map
  // subclass whose entries() throws) degrade to "no known templates" rather
  // than crashing the classification; one bad entry never sinks the rest.
  try {
    if (Array.isArray(knownTemplates)) {
      for (let idx = 0; idx < knownTemplates.length; idx += 1) {
        let item;
        try {
          item = knownTemplates[idx];
        } catch {
          continue;
        }
        rawEntries.push({ key: null, value: item });
      }
    } else if (knownTemplates instanceof Map) {
      try {
        for (const [key, value] of knownTemplates.entries()) rawEntries.push({ key, value });
      } catch {
        return [];
      }
    } else if (isObject(knownTemplates)) {
      if (looksLikeSingleTemplateObject(knownTemplates)) {
        rawEntries.push({ key: null, value: knownTemplates });
      } else {
        let keys;
        try {
          keys = Object.keys(knownTemplates);
        } catch {
          return [];
        }
        for (const key of keys) {
          let value;
          try {
            value = knownTemplates[key];
          } catch {
            continue;
          }
          rawEntries.push({ key, value });
        }
      }
    } else {
      return [];
    }
  } catch {
    return [];
  }

  const out = [];
  for (const { key, value } of rawEntries) {
    if (value === null || value === undefined) continue;
    // A single hostile entry (throwing getter, hostile Map key) is skipped;
    // well-formed sibling entries still register.
    try {
      const entry = normalizeKnownTemplateEntry(key, value);
      if (entry) out.push(entry);
    } catch {
      continue;
    }
  }
  return out;
}

function normalizeKnownTemplateEntry(key, value) {
    const entry = {
      templateId: key != null ? safeIdValue(key) : null,
      skeletonKey: null,
      componentShapeKey: null,
      tagShapeKey: null,
      shapeKey: null,
      sourceHtml: null,
      parsed: null,
      fragments: undefined,
      key: undefined,
      keyField: undefined,
      keyByItem: null,
      itemTemplateRaw: null,
      slots: null,
      itemParsed: null,
      itemRoot: null,
      containerParsed: null,
    };

    if (typeof value === 'string') {
      entry.sourceHtml = normalizeHtml(value);
    } else if (isObject(value)) {
      // Every field read goes through safeGet exactly once: a throwing
      // getter degrades that one field to absent instead of crashing.
      const rawTemplateId = safeGet(value, 'templateId');
      if (rawTemplateId !== undefined && rawTemplateId !== null) entry.templateId = safeIdValue(rawTemplateId);
      const skeletonKey = safeGet(value, 'skeletonKey');
      if (typeof skeletonKey === 'string' && skeletonKey) entry.skeletonKey = skeletonKey;
      const componentShapeKey = safeGet(value, 'componentShapeKey');
      if (typeof componentShapeKey === 'string' && componentShapeKey) entry.componentShapeKey = componentShapeKey;
      const tagShapeKey = safeGet(value, 'tagShapeKey');
      if (typeof tagShapeKey === 'string' && tagShapeKey) entry.tagShapeKey = tagShapeKey;
      const shapeKey = safeGet(value, 'shapeKey');
      if (typeof shapeKey === 'string' && shapeKey) entry.shapeKey = shapeKey;
      const fragments = safeGet(value, 'fragments');
      if (fragments !== undefined) entry.fragments = fragments;
      const keyFieldValue = safeGet(value, 'key');
      if (keyFieldValue !== undefined) entry.key = keyFieldValue;
      const keyField = safeGet(value, 'keyField');
      if (keyField !== undefined) entry.keyField = keyField;
      const slots = safeGet(value, 'slots');
      try {
        if (Array.isArray(slots)) entry.slots = slots;
      } catch {
        entry.slots = null;
      }

      if (safeGet(value, 'isParsedTemplate') === true) {
        entry.parsed = value;
        const source = safeGet(value, 'source');
        entry.sourceHtml = typeof source === 'string' ? source : null;
      } else {
        const htmlField = safeGet(value, 'html');
        const templateField = htmlField !== undefined ? htmlField : safeGet(value, 'template');
        const sourceField = safeGet(value, 'source');
        const rawSource = htmlField !== undefined
          ? htmlField
          : (templateField !== undefined ? templateField : (typeof sourceField === 'string' ? sourceField : undefined));
        if (typeof rawSource === 'string') entry.sourceHtml = normalizeHtml(rawSource);
        const parsedField = safeGet(value, 'parsed');
        if (parsedField && safeGet(parsedField, 'isParsedTemplate') === true) entry.parsed = parsedField;
      }

      const itemTemplate = safeGet(value, 'itemTemplate');
      if (itemTemplate !== undefined && itemTemplate !== null) {
        entry.itemTemplateRaw = itemTemplate;
      }
    }

    if (!entry.parsed && entry.sourceHtml !== null) {
      entry.parsed = safeParseTemplate(entry.sourceHtml, entry.fragments);
    }

    if (entry.parsed) {
      entry.componentShapeKey = entry.componentShapeKey || safeGet(entry.parsed, 'componentShapeKey');
      entry.tagShapeKey = entry.tagShapeKey || safeGet(entry.parsed, 'tagShapeKey');
      entry.shapeKey = entry.shapeKey || safeGet(entry.parsed, 'shapeKey');
      let fragmentCount = 0;
      try {
        fragmentCount = Object.keys(safeGet(entry.parsed, 'fragments') || {}).length;
      } catch {
        fragmentCount = 0;
      }
      entry.containerParsed = fragmentCount > 0 ? entry.parsed : null;
    }

    // Item template candidates: explicit itemTemplate, or a single-root non-fragment template.
    let itemCandidateSource = null;
    if (entry.itemTemplateRaw !== null) {
      itemCandidateSource = entry.itemTemplateRaw;
      entry.keyByItem = entry.key !== undefined ? entry.key : (entry.keyField !== undefined ? entry.keyField : null);
    } else if (entry.parsed && !entry.containerParsed && entry.parsed.fastEligible) {
      const ir = itemRootOf(entry.parsed);
      if (ir && !containsFragmentSlot(ir)) {
        itemCandidateSource = entry.parsed;
        entry.keyByItem = entry.key !== undefined ? entry.key : (entry.keyField !== undefined ? entry.keyField : null);
      }
    }

    if (itemCandidateSource !== null) {
      const itemHtml = typeof itemCandidateSource === 'object' && itemCandidateSource !== null
        ? safeGet(itemCandidateSource, 'html')
        : undefined;
      const itemParsed = itemCandidateSource && safeGet(itemCandidateSource, 'isParsedTemplate') === true
        ? itemCandidateSource
        : (itemHtml
          ? safeParseTemplate(itemHtml)
          : safeParseTemplate(safeStringify(itemCandidateSource)));
      if (itemParsed && itemParsed.fastEligible) {
        const ir = itemRootOf(itemParsed);
        if (ir && !containsFragmentSlot(ir)) {
          entry.itemParsed = itemParsed;
          entry.itemRoot = ir;
        }
      }
    }

    return entry;
}

function templateMatchesSkeleton(info, entries) {
  if (!entries.length) return null;
  for (const entry of entries) {
    if (entry.skeletonKey
      && (entry.skeletonKey === info.skeletonKey
        || entry.skeletonKey === info.componentShapeKey
        || entry.skeletonKey === info.tagShapeKey)) {
      return entry;
    }
    if (entry.componentShapeKey && entry.componentShapeKey === info.componentShapeKey) return entry;
    if (entry.shapeKey && (entry.shapeKey === info.skeletonKey || entry.shapeKey === info.componentShapeKey)) return entry;
    if (entry.tagShapeKey && entry.tagShapeKey === info.tagShapeKey) return entry;

    if (entry.parsed && !entry.containerParsed && entry.parsed.fastEligible) {
      const tplSig = skeletonSignatureOfPlan(entry.parsed.root);
      if (tplSig && tplSig === info.signature) return entry;
    }
  }
  return null;
}

function findSkeletonTemplatePlan(info, entries) {
  for (const entry of entries) {
    const tpl = entry.parsed;
    if (!tpl || !tpl.root || containsFragmentSlot(tpl.root) || tpl.fastEligible !== true) continue;
    if (tpl.componentShapeKey === info.componentShapeKey || tpl.tagShapeKey === info.tagShapeKey) {
      // Verify static tag structure aligns before adopting static class info.
      const probe = buildConcreteProbeForTemplate(tpl);
      if (!probe) continue;
      const probeInfo = extractFragmentSkeleton(probe, { template: tpl });
      if (probeInfo.tagShapeKey === info.tagShapeKey && probeInfo.root.children.length === info.root.children.length) {
        return tpl;
      }
    }
  }
  return null;
}

function skeletonSignatureOfPlan(rootPlan) {
  if (!rootPlan) return null;
  let rootKids;
  try {
    rootKids = Array.isArray(rootPlan.children) ? rootPlan.children : null;
  } catch {
    return null;
  }
  if (!rootKids) return null;
  // Iterative post-order walk with cycle/depth guards: a cyclic or deeper-
  // than-cap plan tree yields null (no signature match), never a stack
  // overflow. Ancestor tracking (not a global seen set) keeps shared
  // sibling subtrees — normal for a DAG-shaped plan — working as before.
  const visitKids = (kids, depth, ancestors) => {
    if (depth > MAX_FRAGMENT_DEPTH) return null;
    let list;
    try {
      list = Array.isArray(kids) ? kids : [];
    } catch {
      return null;
    }
    const parts = [];
    for (const child of list) {
      if (!child || typeof child !== 'object') return null;
      if (ancestors.has(child)) return null;
      let type;
      try { type = child.type; } catch { return null; }
      if (type === 'fragment-slot') return null;
      if (type === 'text') {
        parts.push('T()');
      } else if (type === 'element') {
        ancestors.add(child);
        let names;
        let sub;
        try {
          names = (child.attrs || []).map((a) => a && a.name);
          if (child.classParts) names.push('class');
          if (child.styleParts) names.push('style');
          names.sort(codeUnitCompare);
          sub = visitKids(child.children, depth + 1, ancestors);
        } catch {
          ancestors.delete(child);
          return null;
        }
        ancestors.delete(child);
        if (!sub) return null;
        parts.push(`E(${enc(child.tag)}${encList(names)}${encList([])}${sub.join('')})`);
      }
    }
    return parts;
  };
  try {
    const parts = visitKids(rootKids, 0, new Set());
    return parts ? `R(${parts.join('')})` : null;
  } catch {
    return null;
  }
}

function placeholderTextForTag(tag) {
  void tag;
  return 'ph';
}

function buildConcreteProbeForTemplate(parsed) {
  if (!parsed || !parsed.root) return null;
  const escapeText = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escapeAttr = (s) => escapeText(s).replace(/"/g, '&quot;');
  const render = (node) => {
    if (!node) return '';
    if (node.type === 'text') {
      const parts = Array.isArray(node.parts) ? node.parts : [];
      let s = '';
      for (const p of parts) {
        if (p.type === 'static') s += escapeText(p.value);
        else s += placeholderTextForTag('');
      }
      return s || 'ph';
    }
    if (node.type === 'element') {
      let attrs = '';
      for (const a of node.attrs || []) {
        let v = '';
        for (const p of a.parts || []) v += p.type === 'static' ? p.value : 'ph';
        attrs += ` ${a.name}="${escapeAttr(v)}"`;
      }
      if (node.classParts) {
        const classes = (node.classParts || []).map((p) => (p.type === 'static' ? p.value : 'dyncls')).join('');
        attrs += ` class="${escapeAttr(classes)}"`;
      }
      if (node.styleParts) {
        let st = '';
        for (const p of node.styleParts) st += p.type === 'static' ? p.value : '0';
        attrs += ` style="${escapeAttr(st)}"`;
      }
      const kids = (node.children || []).filter((c) => c.type !== 'fragment-slot').map(render).join('');
      return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
    }
    return '';
  };
  return parsed.root.children.map(render).join('');
}

// ---------------------------------------------------------------------------
// Slot diff & keyed reconcile

function slotValuesEqual(a, b) {
  if (a.kind === 'class' && b.kind === 'class') {
    return classSetKey(a.value) === classSetKey(b.value);
  }
  return a.value === b.value;
}

function computeSlotUpdates(oldSlots, newSlots) {
  const updates = [];
  for (const slot of newSlots) {
    const oldSlot = oldSlots && oldSlots[slot.slotIndex] ? oldSlots[slot.slotIndex] : null;
    const oldValue = oldSlot ? oldSlot.value : undefined;
    if (oldSlot && slotValuesEqual(oldSlot, slot)) continue;
    const entry = {
      slotIndexOrName: slot.slotIndex,
      slotIndex: slot.slotIndex,
      name: slot.name,
      slotName: slot.name,
      kind: slot.kind,
      value: slot.value,
    };
    if (slot.attrName !== null) entry.attrName = slot.attrName;
    if (slot.expr !== null && slot.expr !== undefined) entry.expr = slot.expr;
    if (oldValue !== undefined) entry.oldValue = oldValue;
    updates.push(entry);
  }
  return updates;
}

function buildRawStyleLookup(inspected) {
  const tokens = inspected.tokens.filter((t) => t.type === 'open');
  const map = new WeakMap();
  let cursor = 0;
  const visit = (node) => {
    if (node.type !== 'element') return;
    let tok = null;
    for (let i = cursor; i < tokens.length; i += 1) {
      if (tokens[i].tag === node.tag) {
        tok = tokens[i];
        cursor = i + 1;
        break;
      }
    }
    if (tok) {
      const styleAttr = tok.attrs.find((a) => a.nameLower === 'style');
      if (styleAttr) map.set(node, decodeHtmlEntities(styleAttr.hasValue ? styleAttr.value : ''));
    }
    for (const child of node.children || []) visit(child);
  };
  for (const child of inspected.tree.children) visit(child);
  return (node) => map.get(node) || '';
}

function fallbackL3(templateId, fragmentSlotName, reason, extra = {}) {
  const reasonCode = extra.reasonCode !== undefined ? extra.reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT;
  const out = {
    action: 'fallback-l3',
    reason,
    reasonCode,
    tier: 3,
    templateId,
    fragmentSlotName,
    ...extra,
  };
  return out;
}

function partsRenderStatic(parts) {
  if (!Array.isArray(parts)) return null;
  let out = '';
  for (const p of parts) {
    if (p.type !== 'static') return null;
    out += String(p.value);
  }
  return out;
}

function matchesPartsPattern(parts, concreteStr) {
  if (!Array.isArray(parts)) return false;
  const s = String(concreteStr == null ? '' : concreteStr);
  let cursor = 0;
  let sawSlot = false;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === 'static') {
      const v = String(part.value);
      if (!v) continue;
      if (!sawSlot) {
        if (!s.startsWith(v, cursor)) return false;
        cursor += v.length;
      } else {
        const idx = s.indexOf(v, cursor);
        if (idx === -1) return false;
        cursor = idx + v.length;
      }
    } else if (part.type === 'slot') {
      sawSlot = true;
      // Peek next static delimiter to bound this slot segment.
      let nextStatic = '';
      for (let j = i + 1; j < parts.length; j += 1) {
        if (parts[j] && parts[j].type === 'static' && parts[j].value) {
          nextStatic = String(parts[j].value);
          break;
        }
      }
      if (nextStatic) {
        const idx = s.indexOf(nextStatic, cursor);
        if (idx === -1) return false;
        cursor = idx;
      }
    }
  }
  if (!sawSlot) return cursor === s.length;
  return true;
}

// Strict full skeleton + slot structure match between a template plan node and a concrete item node.
function tryItemMatch(concreteNode, itemEntry, rawStyleOf) {
  const planNode = itemEntry.itemPlanNode || itemEntry.itemRoot;
  if (!planNode || !concreteNode || planNode.type !== concreteNode.type) return false;

  if (planNode.type === 'text') {
    const staticText = partsRenderStatic(planNode.parts);
    if (staticText !== null) return concreteNode.text === staticText;
    return matchesPartsPattern(planNode.parts, concreteNode.text);
  }

  if (planNode.type !== 'element' || concreteNode.type !== 'element') return false;
  if (containsFragmentSlot(planNode)) return false;
  if (planNode.tag !== concreteNode.tag) return false;

  // class attribute: strict set equality for static class parts; pattern match when dynamic.
  const hasConcreteClass = concreteNode.classes && concreteNode.classes.length > 0;
  if (planNode.classParts) {
    const staticClassSet = classSetKey((planNode.staticClasses || []).join(' '));
    if (!hasSlotPart(planNode.classParts)) {
      const concClassSet = classSetKey(concreteNode.classes.join(' '));
      if (concClassSet !== staticClassSet) return false;
    } else {
      if (!matchesPartsPattern(planNode.classParts, concreteNode.classes.join(' '))) return false;
    }
  } else if (hasConcreteClass) {
    return false;
  }

  // Non-class/style attribute key sets must match exactly (prevents dropping extra attrs like href).
  const planAttrNames = (planNode.attrs || []).map((a) => a.name).sort(codeUnitCompare);
  const concAttrNames = Object.keys(concreteNode.attrs || {}).sort(codeUnitCompare);
  if (planAttrNames.length !== concAttrNames.length) return false;
  for (let i = 0; i < planAttrNames.length; i += 1) {
    if (planAttrNames[i] !== concAttrNames[i]) return false;
  }
  for (const attrPlan of planNode.attrs || []) {
    const concVal = concreteNode.attrs[attrPlan.name] !== undefined ? concreteNode.attrs[attrPlan.name] : '';
    if (!matchesPartsPattern(attrPlan.parts, concVal)) return false;
  }

  // Inline style presence / pattern consistency.
  const concStyleKeys = Object.keys(concreteNode.style || {});
  if (planNode.styleParts) {
    if (concStyleKeys.length === 0) return false;
    const rawStyle = rawStyleOf ? rawStyleOf(concreteNode) : '';
    if (rawStyle && !matchesPartsPattern(planNode.styleParts, rawStyle)) return false;
  } else if (concStyleKeys.length > 0) {
    return false;
  }

  const pKids = Array.isArray(planNode.children) ? planNode.children : [];
  const cKids = Array.isArray(concreteNode.children) ? concreteNode.children : [];
  if (pKids.length !== cKids.length) return false;
  for (let i = 0; i < pKids.length; i += 1) {
    if (!tryItemMatch(cKids[i], { itemPlanNode: pKids[i] }, rawStyleOf)) return false;
  }
  return true;
}

function findItemSpecForElements(elements, itemEntries, skeletonEntries, rawStyleOf) {
  if (elements.length === 0) return null;
  for (const entry of itemEntries) {
    if (elements.every((el) => tryItemMatch(el, { itemPlanNode: entry.itemRoot }, rawStyleOf))) {
      return { entry, itemParsed: entry.itemParsed, itemPlanNode: entry.itemRoot, key: entry.keyByItem };
    }
  }
  // Fallback only when knownTemplates carry pure skeleton keys (no source HTML templates at all)
  // AND every candidate entry has matching tag structure for each element individually; final plan
  // is still gated by deep terminal-tree equivalence before being returned.
  const hasAnyTemplateSource = itemEntries.length > 0;
  if (!hasAnyTemplateSource && skeletonEntries.length > 0) {
    const allKnown = elements.every((el) => {
      const sig = elementToSignatureOnly(el);
      return skeletonEntries.some((entry) => entry.tagShapeKey && entry.tagShapeKey === sig.tagShapeKey);
    });
    if (allKnown) {
      return synthesizeItemTemplateFromElement(elements[0]);
    }
  }
  return null;
}

function synthesizeItemTemplateFromElement(element) {
  const slotExprs = [];
  const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const render = (node) => {
    if (node.type === 'text') {
      const expr = `__s${slotExprs.length}`;
      slotExprs.push(expr);
      return `\${${expr}}`;
    }
    if (node.type !== 'element') return '';
    let attrs = '';
    if ((node.classes || []).length) attrs += ` class="${escAttr(node.classes.join(' '))}"`;
    for (const name of Object.keys(node.attrs || {})) {
      const val = String(node.attrs[name]);
      if (name === 'data-key' || name === 'id' || name === 'title') {
        const expr = `__s${slotExprs.length}`;
        slotExprs.push(expr);
        attrs += ` ${name}="\${${expr}}"`;
      } else {
        attrs += ` ${name}="${escAttr(val)}"`;
      }
    }
    const kids = (node.children || []).map(render).join('');
    return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
  };
  const html = render(element);
  const parsed = safeParseTemplate(html);
  if (!parsed || !parsed.fastEligible) return null;
  const ir = itemRootOf(parsed);
  if (!ir || containsFragmentSlot(ir)) return null;
  const keyExprName = slotExprs.find((e) => keyMatchesAttrExpr(ir, e));
  return {
    entry: { itemRoot: ir, itemParsed: parsed },
    itemParsed: parsed,
    key: keyExprName || null,
  };
}

function keyMatchesAttrExpr(ir, expr) {
  return (ir.attrs || []).some((a) => (a.name === 'data-key' || a.name === 'id') && firstSlotExpr(a.parts) === expr);
}

function elementToSignatureOnly(element) {
  const tagVisit = (node) => {
    if (node.type !== 'element') return '';
    const kids = (node.children || []).filter((c) => c.type === 'element');
    return `${node.tag}(${kids.map(tagVisit).join(',')})`;
  };
  return {
    tagShapeKey: `root(${tagVisit(element)})`,
  };
}

function extractItemData(itemEl, itemParsed, keySpec, rawStyleOf) {
  const data = {};
  const itemRoot = itemRootOf(itemParsed);
  if (itemRoot) collectPlanNodeSlotValues(itemRoot, itemEl, data, rawStyleOf);

  if (typeof keySpec === 'string' && keySpec && data[keySpec] === undefined) {
    const attrVal = itemEl.attrs['data-key'] !== undefined
      ? itemEl.attrs['data-key']
      : (itemEl.attrs.id !== undefined ? itemEl.attrs.id : undefined);
    if (attrVal !== undefined) data[keySpec] = attrVal;
  }
  if (data.id === undefined && itemEl.attrs['data-key'] !== undefined) data.id = itemEl.attrs['data-key'];
  if (data['data-key'] === undefined && itemEl.attrs['data-key'] !== undefined) data['data-key'] = itemEl.attrs['data-key'];
  return data;
}

function findFragmentRegionElements(concreteRoot, containerParsed) {
  // Locate the concrete element corresponding to the parent of the fragment slot.
  const fragSlotNodes = [];
  const findInPlan = (planNode) => {
    for (const child of planNode.children || []) {
      if (child.type === 'fragment-slot') fragSlotNodes.push({ parentPlan: planNode, slot: child });
      else findInPlan(child);
    }
  };
  findInPlan(containerParsed.root);
  if (fragSlotNodes.length !== 1) return null;
  const { parentPlan, slot } = fragSlotNodes[0];

  // Build ancestor chain from root down to parentPlan (excluding fragment-slot interior).
  const chain = [];
  const buildChain = (planNode) => {
    chain.push(planNode);
    if (planNode === parentPlan) return true;
    for (const child of planNode.children || []) {
      if (child.type === 'fragment-slot') continue;
      if (buildChain(child)) return true;
    }
    chain.pop();
    return false;
  };
  if (!buildChain(containerParsed.root)) return null;

  let concreteParent = concreteRoot;
  for (let depth = 1; depth < chain.length; depth += 1) {
    const targetPlan = chain[depth];
    const kids = concreteParent.children || [];
    let found = null;
    for (const kid of kids) {
      if (kid && kid.type === 'element' && kid.tag === targetPlan.tag
        && (targetPlan.staticClasses || []).every((cls) => kid.classes.includes(cls))) {
        found = kid;
        break;
      }
    }
    if (!found) return null;
    concreteParent = found;
  }

  // Fixed siblings in parent plan around the fragment slot serve as anchors.
  const pChildren = parentPlan.children || [];
  const fIndex = pChildren.indexOf(slot);
  const beforeFixed = pChildren.slice(0, fIndex).filter((c) => c.type === 'element');
  const afterFixed = pChildren.slice(fIndex + 1).filter((c) => c.type === 'element');
  const cChildren = concreteParent.children || [];
  let start = 0;
  let end = cChildren.length;
  if (beforeFixed.length) {
    const lastB = beforeFixed[beforeFixed.length - 1];
    for (let i = cChildren.length - 1; i >= 0; i -= 1) {
      if (cChildren[i].type === 'element' && cChildren[i].tag === lastB.tag) {
        start = i + 1;
        break;
      }
    }
  }
  if (afterFixed.length) {
    const firstA = afterFixed[0];
    for (let i = start; i < cChildren.length; i += 1) {
      if (cChildren[i].type === 'element' && cChildren[i].tag === firstA.tag) {
        end = i;
        break;
      }
    }
  }
  return cChildren.slice(start, end).filter((c) => c.type === 'element');
}

function toPlanChildren(els) {
  return (els || []).map((el) => el);
}

function isBlankTextNode(node) {
  return node && node.type === 'text' && node.text.trim() === '';
}

function keyValueMapEqual(a, b) {
  const ao = a || {};
  const bo = b || {};
  const ak = Object.keys(ao).sort(codeUnitCompare);
  const bk = Object.keys(bo).sort(codeUnitCompare);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    if (ak[i] !== bk[i]) return false;
    if (String(ao[ak[i]]) !== String(bo[bk[i]])) return false;
  }
  // Own-property check: '__proto__' inherited from Object.prototype must not
  // masquerade as a present attribute/style key on either side.
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(ao, k) || !Object.prototype.hasOwnProperty.call(bo, k)) return false;
  }
  return true;
}

function concreteTreesEquivalent(actualNode, expectedNode, options = {}) {
  if (!actualNode || !expectedNode || actualNode.type !== expectedNode.type) return false;
  const ignoreBlank = options.ignoreWhitespaceOnlyText === true;
  if (actualNode.type === 'text') return String(actualNode.text) === String(expectedNode.text);

  if (actualNode.tag !== expectedNode.tag) return false;
  if (classSetKey((actualNode.classes || []).join(' ')) !== classSetKey((expectedNode.classes || []).join(' '))) {
    return false;
  }
  if (!keyValueMapEqual(actualNode.attrs, expectedNode.attrs)) return false;
  if (!keyValueMapEqual(actualNode.style, expectedNode.style)) return false;

  let aKids = Array.isArray(actualNode.children) ? actualNode.children : [];
  let eKids = Array.isArray(expectedNode.children) ? expectedNode.children : [];
  if (ignoreBlank) {
    aKids = aKids.filter((n) => !isBlankTextNode(n));
    eKids = eKids.filter((n) => !isBlankTextNode(n));
  }
  if (aKids.length !== eKids.length) return false;
  for (let i = 0; i < aKids.length; i += 1) {
    if (!concreteTreesEquivalent(aKids[i], eKids[i], options)) return false;
  }
  return true;
}

function rootTreesEquivalent(actualRoot, expectedRoot, scopeRootPlan) {
  if (!actualRoot || !expectedRoot || actualRoot.type !== 'root' || expectedRoot.type !== 'root') return false;
  // Only compare the region governed by the fragment plan: if the fragment template wraps a single
  // outer container tag, locate that exact container in both roots (ignoring surrounding whitespace).
  const planKids = scopeRootPlan && Array.isArray(scopeRootPlan.children) ? scopeRootPlan.children : [];
  const nonFragPlanKids = planKids.filter((c) => c.type === 'element');
  if (nonFragPlanKids.length === 1 && planKids.every((c) => c.type === 'element')) {
    const outerTag = nonFragPlanKids[0].tag;
    const aOuter = (actualRoot.children || []).filter((n) => n.type === 'element' && n.tag === outerTag);
    const eOuter = (expectedRoot.children || []).filter((n) => n.type === 'element' && n.tag === outerTag);
    if (aOuter.length !== 1 || eOuter.length !== 1) return false;
    return concreteTreesEquivalent(aOuter[0], eOuter[0], { ignoreWhitespaceOnlyText: true });
  }
  return concreteTreesEquivalent(actualRoot, expectedRoot, { ignoreWhitespaceOnlyText: true });
}

function runKeyedPlan(planReconcileFn, oldTree, template, slotData, expectedRoot, scopeRootPlan) {
  let result;
  try {
    result = planReconcileFn(oldTree, template, slotData);
  } catch {
    return null;
  }
  if (!result || typeof result !== 'object') return null;
  if (result.fullReplace !== false || result.tree === null || result.tree === undefined) return null;
  if (!Array.isArray(result.ops) || result.ops.length === 0) return null;
  // Terminal equivalence gate: rendered reconcile tree MUST equal newHtml parsed tree.
  if (expectedRoot && !rootTreesEquivalent(result.tree, expectedRoot, scopeRootPlan || template.root)) {
    return null;
  }
  return result;
}

function tryKeyedReconcile(ctx) {
  const {
    templateId, fragmentSlotName, newHtml, oldHtml, newInfo, entries, planReconcileFn,
  } = ctx;
  const baseHtml = typeof oldHtml === 'string' ? oldHtml : undefined;

  const itemEntries = entries.filter((e) => e.itemParsed && e.itemRoot);
  const containerEntries = entries.filter((e) => e.containerParsed && e.containerParsed.fastEligible);

  const oldConcrete = oldHtml !== null && oldHtml !== undefined ? parseHtml(oldHtml) : null;
  const oldTopElements = oldConcrete
    ? oldConcrete.children.filter((c) => c.type === 'element')
    : [];
  const newTopElements = newInfo.root.children.filter((c) => c.type === 'element');
  const newInspected = inspectHtml(newHtml);
  const newRawStyleOf = buildRawStyleLookup(newInspected);


  // 1) Registered fragment/list container templates (with `fragments` specs).
  for (const entry of containerEntries) {
    const parsed = entry.containerParsed;
    const exprs = Object.keys(parsed.fragments || {});
    if (exprs.length !== 1) continue;
    const fragExpr = exprs[0];
    const spec = parsed.fragments[fragExpr];
    if (!spec || !spec.itemRoot || !spec.itemTemplate) continue;

    const newRegionEls = findFragmentRegionElements(newInfo.root, parsed);
    if (!newRegionEls) continue;
    const itemPlanShim = { itemPlanNode: spec.itemRoot };
    const allMatch = newRegionEls.every((el) => tryItemMatch(el, itemPlanShim, newRawStyleOf));
    if (!allMatch) continue;

    const itemsData = newRegionEls.map((el) => extractItemData(el, spec.itemTemplate, spec.key, newRawStyleOf));
    const slotData = {};
    for (const s of parsed.slots || []) {
      if (s.expr === fragExpr || slotData[s.expr] === undefined) {
        if (s.expr === fragExpr) slotData[s.expr] = itemsData;
      }
    }
    if (slotData[fragExpr] === undefined) slotData[fragExpr] = itemsData;

    const oldRoot = oldConcrete
      ? { type: 'root', id: 'root', tag: '#root', children: oldConcrete.children.slice() }
      : null;

    const planResult = runKeyedPlan(planReconcileFn, oldRoot, parsed, slotData, newInfo.root, parsed.root);
    if (planResult && planResult.fullReplace === false) {
      return makeKeyedResult(templateId, fragmentSlotName, newInfo, parsed, oldRoot, slotData, planResult, {
        matchedTemplateId: entry.templateId,
        fragmentExpr: fragExpr,
        itemCount: itemsData.length,
        oldItemCount: undefined,
        baseHtml,
      });
    }
  }

  // 2) Synthesize a single-fragment template from registered item templates.
  if (itemEntries.length > 0 || entries.length > 0) {
    // Case 2a: top-level items directly form the fragment list.
    const directSpec = findItemSpecForElements(newTopElements, itemEntries, entries, newRawStyleOf);
    if (directSpec && newTopElements.length > 0) {
      const result = attemptSynthFragmentPlan({
        planReconcileFn,
        templateId,
        fragmentSlotName,
        newInfo,
        directSpec,
        newItemsEls: newTopElements,
        oldItemsEls: oldTopElements,
        newRawStyleOf,
        baseHtml,
      });
      if (result) return result;
    }

    // Case 2b: single outer container wrapping items, e.g. <ul>...</ul> or <div class="list">...</div>.
    if (newTopElements.length === 1) {
      const wrapperEl = newTopElements[0];
      const newInnerEls = (wrapperEl.children || []).filter((c) => c.type === 'element');
      const innerSpec = findItemSpecForElements(newInnerEls, itemEntries, entries, newRawStyleOf);
      if (innerSpec && newInnerEls.length > 0) {
        const classesAttr = wrapperEl.classes.length ? ` class="${wrapperEl.classes.join(' ')}"` : '';
        // Preserve outer static attributes on the wrapper template so terminal tree matches newHtml.
        let wrapperAttrs = classesAttr;
        for (const k of Object.keys(wrapperEl.attrs || {})) {
          const v = String(wrapperEl.attrs[k]).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
          wrapperAttrs += ` ${k}="${v}"`;
        }
        const wrapperHtml = `<${wrapperEl.tag}${wrapperAttrs}>\${${FRAG_EXPR}}</${wrapperEl.tag}>`;
        const oldWrapperEl = oldTopElements.length === 1 && oldTopElements[0].tag === wrapperEl.tag ? oldTopElements[0] : null;
        const oldInnerEls = oldWrapperEl ? (oldWrapperEl.children || []).filter((c) => c.type === 'element') : [];
        const oldRoot = oldWrapperEl
          ? { type: 'root', id: 'root', tag: '#root', children: [oldWrapperEl] }
          : { type: 'root', id: 'root', tag: '#root', children: [] };

        const synthTpl = safeParseTemplate(wrapperHtml, {
          [FRAG_EXPR]: { itemTemplate: innerSpec.itemParsed, key: innerSpec.key },
        });
        if (synthTpl && synthTpl.fastEligible) {
          const itemsData = newInnerEls.map((el) => extractItemData(el, innerSpec.itemParsed, innerSpec.key, newRawStyleOf));
          const slotData = { [FRAG_EXPR]: itemsData };
          const planResult = runKeyedPlan(planReconcileFn, oldRoot, synthTpl, slotData, newInfo.root, synthTpl.root);
          if (planResult && planResult.fullReplace === false) {
            return makeKeyedResult(templateId, fragmentSlotName, newInfo, synthTpl, oldRoot, slotData, planResult, {
              fragmentExpr: FRAG_EXPR,
              itemCount: itemsData.length,
              baseHtml,
            });
          }
        }
      }
    }
  }

  return null;
}

function attemptSynthFragmentPlan(args) {
  const {
    planReconcileFn, templateId, fragmentSlotName, newInfo,
    directSpec, newItemsEls, oldItemsEls, newRawStyleOf, baseHtml,
  } = args;
  const html = `\${${FRAG_EXPR}}`;
  const synthTpl = safeParseTemplate(html, {
    [FRAG_EXPR]: { itemTemplate: directSpec.itemParsed, key: directSpec.key },
  });
  if (!synthTpl || !synthTpl.fastEligible) return null;
  const itemsData = newItemsEls.map((el) => extractItemData(el, directSpec.itemParsed, directSpec.key, newRawStyleOf));
  const slotData = { [FRAG_EXPR]: itemsData };
  const oldRoot = {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: toPlanChildren(oldItemsEls),
  };
  const planResult = runKeyedPlan(planReconcileFn, oldRoot, synthTpl, slotData, newInfo.root, synthTpl.root);
  if (!planResult || planResult.fullReplace !== false) return null;
  return makeKeyedResult(templateId, fragmentSlotName, newInfo, synthTpl, oldRoot, slotData, planResult, {
    fragmentExpr: FRAG_EXPR,
    itemCount: itemsData.length,
    baseHtml,
  });
}

function makeKeyedResult(templateId, fragmentSlotName, newInfo, template, oldTree, slotData, planResult, extra) {
  const baseHtml = typeof extra.baseHtml === 'string' ? extra.baseHtml : null;
  const childrenPlan = {
    template,
    templateKey: planResult.templateKey || template.templateKey || null,
    skeletonKey: newInfo.skeletonKey,
    fragmentSlotName,
    baseHtml,
    newHtml: newInfo.html,
    slotData,
    oldTree,
    tree: planResult.tree,
    ops: planResult.ops,
    plan: planResult,
    fullReplace: planResult.fullReplace,
    counters: planResult.counters,
    fragmentExpr: extra.fragmentExpr,
    itemCount: extra.itemCount,
    matchedTemplateId: extra.matchedTemplateId !== undefined ? extra.matchedTemplateId : null,
  };
  return {
    action: 'keyed-reconcile',
    templateId,
    fragmentSlotName,
    ...(baseHtml !== null ? { baseHtml } : {}),
    newHtml: newInfo.html,
    skeletonKey: newInfo.skeletonKey,
    componentShapeKey: newInfo.componentShapeKey,
    tagShapeKey: newInfo.tagShapeKey,
    requiresReconcile: true,
    childrenPlan,
    plan: planResult,
    ops: planResult.ops,
    tree: planResult.tree,
    counters: planResult.counters,
    fullReplace: planResult.fullReplace,
    slotData,
  };
}

// ---------------------------------------------------------------------------
// Public classifier & bridge factory

function resolvePlanReconcile(args, options) {
  // Throwing getters / revoked proxies on any of these slots mean "absent",
  // never a crash: fall through to the next candidate / the default planner.
  const candidates = [
    safeGet(args, 'planReconcile'),
    safeGet(args, 'reconcileFn'),
    safeGet(args, 'planner'),
    safeGet(safeGet(args, 'deps'), 'planReconcile'),
    safeGet(options, 'planReconcile'),
    safeGet(safeGet(options, 'deps'), 'planReconcile'),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'function') return candidate;
  }
  return defaultPlanReconcile;
}

export function classifyFragmentUpdate(args, options = {}) {
  if (!isObject(args)) {
    throw new TypeError('classifyFragmentUpdate: expected an options object');
  }
  // Snapshot every public field exactly once through safeGet: a throwing
  // getter, a revoked proxy, or a getter that mutates between reads must
  // never crash the bridge or make one call observe two different values.
  const templateId = safeIdValue(safeGet(args, 'templateId') ?? null);
  const fragmentSlotName = safeIdValue(safeGet(args, 'fragmentSlotName') ?? null);
  const knownTemplates = safeGet(args, 'knownTemplates') ?? null;
  const newHtml = normalizeHtml(safeHtmlText(safeGet(args, 'newHtml')));
  const rawOldHtml = safeGet(args, 'oldHtml');
  const hasOldHtml = typeof rawOldHtml === 'string' || typeof rawOldHtml === 'number' || typeof rawOldHtml === 'boolean';
  const oldHtml = hasOldHtml ? normalizeHtml(safeHtmlText(rawOldHtml)) : null;

  if (hasOldHtml && oldHtml === newHtml) {
    return {
      action: 'noop',
      reason: 'same-html',
      templateId,
      fragmentSlotName,
      requiresReconcile: false,
    };
  }

  const planReconcileFn = resolvePlanReconcile(args, options);
  const entries = normalizeKnownTemplates(knownTemplates);
  const rawInspected = inspectHtml(newHtml);

  // Security gate: never silently downgrade scripts, inline handlers or unsafe URLs to plain text.
  if (rawInspected.hasScript) {
    return fallbackL3(templateId, fragmentSlotName, 'script-tag', { reasonDetail: 'script-tag' });
  }
  if (rawInspected.eventAttr) {
    return fallbackL3(templateId, fragmentSlotName, `event-handler:${rawInspected.eventAttr}`, {
      reasonDetail: 'inline-event-handler',
    });
  }
  if (rawInspected.unsafeUrl) {
    return fallbackL3(templateId, fragmentSlotName, 'unsafe-url:javascript', {
      reasonDetail: 'unsafe-url',
      attrName: rawInspected.unsafeUrl,
    });
  }
  if (rawInspected.malformed && rawInspected.maxDepth > MAX_FRAGMENT_DEPTH) {
    return fallbackL3(templateId, fragmentSlotName, 'malformed-deeply-nested');
  }
  if (rawInspected.malformed) {
    return fallbackL3(templateId, fragmentSlotName, 'malformed-html');
  }

  let oldInspected = null;
  if (hasOldHtml) {
    oldInspected = inspectHtml(oldHtml);
    if (oldInspected.malformed && oldInspected.maxDepth > MAX_FRAGMENT_DEPTH) {
      return fallbackL3(templateId, fragmentSlotName, 'malformed-deeply-nested');
    }
  }
  let oldInfo = null;

  const templatePlan = findSkeletonTemplatePlan(
    extractFragmentSkeleton(newHtml, { _inspected: rawInspected }),
    entries,
  );
  const newInfo = extractFragmentSkeleton(newHtml, { _inspected: rawInspected, template: templatePlan || undefined });
  if (hasOldHtml) {
    oldInfo = extractFragmentSkeleton(oldHtml, { _inspected: oldInspected, template: templatePlan || undefined });
  }
  const matchedEntry = templateMatchesSkeleton(newInfo, entries);

  const sameSkeleton = Boolean(oldInfo && oldInfo.signature === newInfo.signature);
  if (sameSkeleton) {
    // CSS inside <style> cannot be patched as plain text without losing cascade semantics.
    const styleChanged = newInfo.slots.some((slot, idx) => {
      if (slot.rawTag !== 'style') return false;
      const prev = oldInfo.slots[idx];
      return !prev || prev.value !== slot.value;
    });
    if (styleChanged) {
      return fallbackL3(templateId, fragmentSlotName, 'style-content-changed', {
        skeletonKey: newInfo.skeletonKey,
        componentShapeKey: newInfo.componentShapeKey,
      });
    }

    const hasComplexUnregistered = newInfo.tags.some((t) => COMPLEX_UNREGISTERED_TAGS.has(t));
    if (hasComplexUnregistered && !matchedEntry) {
      return fallbackL3(templateId, fragmentSlotName, 'unregistered-complex-skeleton', {
        skeletonKey: newInfo.skeletonKey,
        componentShapeKey: newInfo.componentShapeKey,
        tagShapeKey: newInfo.tagShapeKey,
      });
    }

    const slotUpdates = computeSlotUpdates(oldInfo.slots, newInfo.slots);
    if (slotUpdates.length === 0 && oldHtml !== newHtml) {
      // Never report an empty slot patch for HTML that differs unless only comments/formatting differ;
      // verify by comparing materialized node payloads directly.
      if (!concreteTreesEquivalent(oldInfo.root, newInfo.root, { ignoreWhitespaceOnlyText: false })) {
        return fallbackL3(templateId, fragmentSlotName, 'untracked-structure-difference', {
          skeletonKey: newInfo.skeletonKey,
          baseHtml: oldHtml,
          newHtml,
        });
      }
    }
    const result = {
      action: 'patch-slots',
      templateId,
      fragmentSlotName,
      ...(hasOldHtml ? { baseHtml: oldHtml } : {}),
      newHtml,
      skeletonKey: matchedEntry && matchedEntry.skeletonKey ? matchedEntry.skeletonKey : newInfo.skeletonKey,
      slotUpdates,
      requiresReconcile: false,
      componentShapeKey: newInfo.componentShapeKey,
      tagShapeKey: newInfo.tagShapeKey,
      matchedKnownTemplate: Boolean(matchedEntry),
    };
    if (matchedEntry && matchedEntry.templateId) result.matchedTemplateId = matchedEntry.templateId;
    return result;
  }

  // Skeleton differs from oldHtml: keyed reconcile when registered child/fragment templates cover the fragment.
  let keyed = null;
  try {
    keyed = tryKeyedReconcile({
      templateId,
      fragmentSlotName,
      newHtml,
      oldHtml,
      newInfo,
      entries,
      planReconcileFn,
      reconcileOptions: safeGet(options, 'reconcileOptions'),
    });
  } catch {
    keyed = null;
  }
  if (keyed) return keyed;

  const hasComplex = newInfo.tags.some((t) => COMPLEX_UNREGISTERED_TAGS.has(t));
  return fallbackL3(templateId, fragmentSlotName, hasComplex ? 'unsupported-complex-skeleton' : 'unknown-skeleton', {
    skeletonKey: newInfo.skeletonKey,
    componentShapeKey: newInfo.componentShapeKey,
    tagShapeKey: newInfo.tagShapeKey,
  });
}

export function createSlotFragmentBridge(options = {}) {
  // A throwing options getter means "no injection", never a factory crash.
  const injected = safeGet(options, 'planReconcile');
  const boundPlanReconcile = typeof injected === 'function' ? injected : defaultPlanReconcile;
  return {
    classifyFragmentUpdate(input) {
      // Never spread caller input (ownKeys/get traps, revoked proxies,
      // throwing getters): snapshot the documented fields once, exactly
      // like classifyFragmentUpdate itself, and let the non-object-input
      // TypeError contract propagate unchanged for null/string input.
      if (!isObject(input)) {
        return classifyFragmentUpdate(input);
      }
      const snapshot = {
        templateId: safeGet(input, 'templateId'),
        fragmentSlotName: safeGet(input, 'fragmentSlotName'),
        knownTemplates: safeGet(input, 'knownTemplates'),
        newHtml: safeGet(input, 'newHtml'),
        oldHtml: safeGet(input, 'oldHtml'),
        reconcileFn: safeGet(input, 'reconcileFn'),
        planner: safeGet(input, 'planner'),
        deps: safeGet(input, 'deps'),
      };
      return classifyFragmentUpdate({ ...snapshot, planReconcile: boundPlanReconcile });
    },
    extractFragmentSkeleton,
    extractSkeleton,
    skeletonKeyOf,
  };
}

export const createFragmentBridge = createSlotFragmentBridge;

export default classifyFragmentUpdate;
