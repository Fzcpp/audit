/**
 * CSS selector parser, specificity calculation and matcher for air-style.
 *
 * Pure JS (browser / Node compatible): no host builtin module imports, no host global
 * access. Supported grammar:
 *   selector-list := complex (',' complex)*
 *   complex       := compound (combinator compound)*   combinator: ' ' '>' '+' '~'
 *   compound      := (type | '*' | '#'id | '.'class | '['attr']' | ':pseudo' | '::pseudo-element')+
 *   attr          := name [ (= | ~= | ^= | $= | *=) value ] [i|s]
 *   pseudo        := :hover :active :focus :focus-visible :disabled :checked
 *                    :first-child :last-child :root :nth-child(An+B) :not(selector-list)
 *   pseudo-element := ::before ::after ::placeholder ::part(name) ...
 *                     legacy :before :after :first-line :first-letter :selection
 *                     :placeholder :marker :backdrop :cue :file-selector-button
 * Pseudo-elements are accepted as the final simple selector of a complex selector
 * and are recorded on `complex.pseudoElement` (normalized lower-case, `::name`).
 * Element matching (`matchSelector` / `matches`) ignores pseudo-element selectors;
 * `matchPseudoElementSelector` matches the originating element for one pseudo-element.
 * Invalid syntax throws SelectorError.
 */

export class SelectorError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'SelectorError';
    if (info.selector !== undefined) this.selector = info.selector;
    if (info.position !== undefined) this.position = info.position;
  }
}

const SIMPLE_PSEUDOS = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'disabled',
  'checked',
  'first-child',
  'last-child',
  'root',
]);

const LEGACY_PSEUDO_ELEMENTS = new Set([
  'before',
  'after',
  'first-line',
  'first-letter',
  'selection',
  'placeholder',
  'marker',
  'backdrop',
  'cue',
  'file-selector-button',
]);

/**
 * Normalize a pseudo-element name or selector suffix to `::name` (lower-case
 * name, optional parenthesized argument kept trimmed). Accepts `before`,
 * `:before`, `::before`, `::BEFORE`, `::part(foo)`. Returns null for malformed
 * input.
 * @param {string} value
 * @returns {string|null}
 */
export function normalizePseudoElement(value) {
  if (typeof value !== 'string') return null;
  let s = value.trim();
  if (!s) return null;
  if (s.startsWith('::')) s = s.slice(2);
  else if (s.startsWith(':')) s = s.slice(1);
  const m = /^([A-Za-z_-][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/.exec(s);
  if (!m) return null;
  const args = m[2] !== undefined ? `(${m[2].trim()})` : '';
  return `::${m[1].toLowerCase()}${args}`;
}

const STATE_PSEUDOS = new Set(['hover', 'active', 'focus', 'focus-visible']);
const EMPTY_STATES = Object.freeze([]);
const EMPTY_PARTS = Object.freeze([]);

function isWs(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function skipWs(text, pos) {
  let i = pos;
  while (i < text.length && isWs(text[i])) i += 1;
  return i;
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  if (!ch) return false;
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) return true;
  return ch === '_' || ch === '-' || ch === '\\' || ch.charCodeAt(0) >= 0x80;
}

function isIdentChar(ch) {
  if (!ch) return false;
  return isIdentStart(ch) || isDigit(ch);
}

function addSpecificity(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

/**
 * Compare two specificity triples `[id, classAttrPseudo, type]`.
 * Returns -1 when a < b, 0 when equal, 1 when a > b.
 * @param {number[]|{id:number,classAttrPseudo:number,type:number}} a
 * @param {number[]} b
 * @returns {number}
 */
export function compareSpecificity(a, b) {
  const av = Array.isArray(a) ? a : [a.id, a.classAttrPseudo, a.type];
  const bv = Array.isArray(b) ? b : [b.id, b.classAttrPseudo, b.type];
  for (let i = 0; i < 3; i++) {
    const x = av[i] || 0;
    const y = bv[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * @param {number[]} spec
 * @returns {string} e.g. "0,1,2"
 */
export function specificityToString(spec) {
  const s = Array.isArray(spec) ? spec : [spec.id, spec.classAttrPseudo, spec.type];
  return `${s[0] || 0},${s[1] || 0},${s[2] || 0}`;
}

function maxSpecificity(a, b) {
  return compareSpecificity(a, b) >= 0 ? a : b;
}

function readIdent(text, pos) {
  if (pos >= text.length) {
    throw new SelectorError('Expected identifier', { selector: text, position: pos });
  }
  let out = '';
  let i = pos;
  const ch = text[i];
  if (ch === '\\') {
    if (i + 1 >= text.length) throw new SelectorError('Dangling escape', { selector: text, position: i });
    out += text[i + 1];
    i += 2;
  } else if (!isIdentStart(ch)) {
    throw new SelectorError(`Expected identifier at position ${i}`, { selector: text, position: i });
  } else {
    out += ch;
    i += 1;
  }
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      if (i + 1 >= text.length) throw new SelectorError('Dangling escape', { selector: text, position: i });
      out += text[i + 1];
      i += 2;
      continue;
    }
    if (!isIdentChar(c)) break;
    out += c;
    i += 1;
  }
  return { name: out, pos: i };
}

function readParenContent(text, pos) {
  let i = pos;
  let depth = 1;
  let out = '';
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const quote = c;
      out += c;
      i += 1;
      while (i < text.length) {
        const d = text[i];
        out += d;
        i += 1;
        if (d === '\\' && i < text.length) {
          out += text[i];
          i += 1;
          continue;
        }
        if (d === quote) break;
      }
      continue;
    }
    if (c === '(') {
      depth += 1;
      out += c;
      i += 1;
      continue;
    }
    if (c === ')') {
      depth -= 1;
      if (depth === 0) return { content: out, pos: i + 1 };
      out += c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  throw new SelectorError('Unterminated pseudo-class parentheses', { selector: text, position: pos });
}

function parseNth(raw, source, position) {
  const compact = String(raw).replace(/\s+/g, '').toLowerCase();
  if (!compact) throw new SelectorError('Empty :nth-child() argument', { selector: source, position });
  if (compact === 'odd') return { a: 2, b: 1 };
  if (compact === 'even') return { a: 2, b: 0 };
  let m = /^([+-]?\d+)$/.exec(compact);
  if (m) return { a: 0, b: parseInt(m[1], 10) };
  m = /^([+-]?\d*)n([+-]\d+)?$/.exec(compact);
  if (m) {
    const aStr = m[1];
    let a;
    if (aStr === '' || aStr === '+') a = 1;
    else if (aStr === '-') a = -1;
    else a = parseInt(aStr, 10);
    const b = m[2] ? parseInt(m[2], 10) : 0;
    return { a, b };
  }
  throw new SelectorError(`Invalid :nth-child() argument '${String(raw).trim()}'`, { selector: source, position });
}

function parseAttribute(text, pos) {
  let i = skipWs(text, pos);
  const nameRes = readIdent(text, i);
  const name = nameRes.name.toLowerCase();
  i = skipWs(text, nameRes.pos);
  if (text[i] === ']') {
    return {
      simple: { kind: 'attr', name, op: null, value: null, caseInsensitive: false, specificity: [0, 1, 0] },
      pos: i + 1,
    };
  }
  const ch = text[i];
  let op;
  if (ch === '=') {
    op = '=';
    i += 1;
  } else if ((ch === '~' || ch === '^' || ch === '$' || ch === '*') && text[i + 1] === '=') {
    op = `${ch}=`;
    i += 2;
  } else {
    throw new SelectorError(`Invalid attribute operator at position ${i}`, { selector: text, position: i });
  }
  i = skipWs(text, i);
  let value = '';
  if (text[i] === '"' || text[i] === "'") {
    const quote = text[i];
    i += 1;
    let closed = false;
    while (i < text.length) {
      const c = text[i];
      if (c === '\\' && i + 1 < text.length) {
        value += text[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) {
        closed = true;
        i += 1;
        break;
      }
      value += c;
      i += 1;
    }
    if (!closed) throw new SelectorError('Unterminated attribute string', { selector: text, position: i });
  } else {
    const valStart = i;
    while (i < text.length && !isWs(text[i]) && text[i] !== ']') {
      if (text[i] === '\\' && i + 1 < text.length) {
        value += text[i + 1];
        i += 2;
        continue;
      }
      if (text[i] === '=' || text[i] === '"' || text[i] === "'" || text[i] === '[') {
        throw new SelectorError(`Invalid attribute value character '${text[i]}'`, { selector: text, position: i });
      }
      value += text[i];
      i += 1;
    }
    if (i === valStart) throw new SelectorError('Expected attribute value', { selector: text, position: i });
  }
  i = skipWs(text, i);
  let caseInsensitive = false;
  if (i < text.length && (text[i] === 'i' || text[i] === 'I' || text[i] === 's' || text[i] === 'S')) {
    const next = text[i + 1];
    if (next === undefined || next === ']' || isWs(next)) {
      caseInsensitive = text[i] === 'i' || text[i] === 'I';
      i += 1;
    }
  }
  i = skipWs(text, i);
  if (text[i] !== ']') throw new SelectorError("Expected ']'", { selector: text, position: i });
  return {
    simple: { kind: 'attr', name, op, value, caseInsensitive, specificity: [0, 1, 0] },
    pos: i + 1,
  };
}

function parseCompound(text, startPos) {
  let pos = startPos;
  const simples = [];
  let pseudoElement = null;
  while (pos < text.length) {
    const ch = text[pos];
    if (isWs(ch) || ch === ',' || ch === '>' || ch === '+' || ch === '~') break;
    if (pseudoElement !== null) {
      throw new SelectorError(`Unexpected content after pseudo-element '${pseudoElement}'`, { selector: text, position: pos });
    }
    if (ch === '*') {
      if (simples.length !== 0) throw new SelectorError('Universal selector must come first', { selector: text, position: pos });
      simples.push({ kind: 'universal', specificity: [0, 0, 0] });
      pos += 1;
      continue;
    }
    if (ch === '#') {
      const r = readIdent(text, pos + 1);
      simples.push({ kind: 'id', name: r.name, specificity: [1, 0, 0] });
      pos = r.pos;
      continue;
    }
    if (ch === '.') {
      const r = readIdent(text, pos + 1);
      simples.push({ kind: 'class', name: r.name, specificity: [0, 1, 0] });
      pos = r.pos;
      continue;
    }
    if (ch === '[') {
      const r = parseAttribute(text, pos + 1);
      simples.push(r.simple);
      pos = r.pos;
      continue;
    }
    if (ch === ':') {
      if (text[pos + 1] === ':') {
        const nameRes = readIdent(text, pos + 2);
        const name = nameRes.name.toLowerCase();
        pos = nameRes.pos;
        let suffix = '';
        if (text[pos] === '(') {
          const paren = readParenContent(text, pos + 1);
          pos = paren.pos;
          suffix = `(${paren.content.trim()})`;
        }
        pseudoElement = normalizePseudoElement(`::${name}${suffix}`);
        if (pseudoElement === null) {
          throw new SelectorError('Invalid pseudo-element name', { selector: text, position: pos });
        }
        continue;
      }
      const nameRes = readIdent(text, pos + 1);
      const name = nameRes.name.toLowerCase();
      pos = nameRes.pos;
      if (LEGACY_PSEUDO_ELEMENTS.has(name)) {
        if (text[pos] === '(') {
          throw new SelectorError(`Legacy pseudo-element ':${name}' does not take arguments`, { selector: text, position: pos });
        }
        pseudoElement = `::${name}`;
        continue;
      }
      if (text[pos] === '(') {
        const paren = readParenContent(text, pos + 1);
        pos = paren.pos;
        if (name === 'not') {
          const inner = paren.content.trim();
          if (!inner) throw new SelectorError(':not() requires a selector', { selector: text, position: pos });
          const innerAst = parseSelectorList(inner);
          simples.push({
            kind: 'pseudo',
            name: 'not',
            selectors: innerAst.selectors,
            specificity: innerAst.specificity.slice(),
          });
          continue;
        }
        if (name === 'nth-child') {
          const nth = parseNth(paren.content, text, pos);
          simples.push({
            kind: 'pseudo',
            name: 'nth-child',
            a: nth.a,
            b: nth.b,
            arg: paren.content.trim(),
            specificity: [0, 1, 0],
          });
          continue;
        }
        throw new SelectorError(`Unsupported functional pseudo-class ':${name}()'`, { selector: text, position: pos });
      }
      if (!SIMPLE_PSEUDOS.has(name)) {
        throw new SelectorError(`Unsupported pseudo-class ':${name}'`, { selector: text, position: pos });
      }
      simples.push({ kind: 'pseudo', name, specificity: [0, 1, 0] });
      continue;
    }
    if (isIdentStart(ch)) {
      if (simples.length !== 0) {
        throw new SelectorError(`Unexpected type selector at position ${pos}`, { selector: text, position: pos });
      }
      const r = readIdent(text, pos);
      simples.push({ kind: 'type', name: r.name.toUpperCase(), specificity: [0, 0, 1] });
      pos = r.pos;
      continue;
    }
    throw new SelectorError(`Unexpected character '${ch}'`, { selector: text, position: pos });
  }
  if (simples.length === 0 && pseudoElement === null) {
    throw new SelectorError('Expected a simple selector', { selector: text, position: startPos });
  }
  let spec = [0, 0, 0];
  for (const simple of simples) spec = addSpecificity(spec, simple.specificity);
  if (pseudoElement !== null) spec = addSpecificity(spec, [0, 0, 1]);
  return {
    compound: { kind: 'compound', simples, pseudoElement, specificity: spec },
    pseudoElement,
    pos,
  };
}

function parseComplex(text, startPos) {
  const first = parseCompound(text, startPos);
  const parts = [first.compound];
  const combinators = [];
  let pos = first.pos;
  let pseudoElement = first.pseudoElement;
  while (true) {
    const wsStart = pos;
    pos = skipWs(text, pos);
    const hadWs = pos > wsStart;
    if (pos >= text.length) break;
    const ch = text[pos];
    if (ch === ',') break;
    if (pseudoElement !== null) {
      throw new SelectorError(`Pseudo-element '${pseudoElement}' must be last in selector`, { selector: text, position: pos });
    }
    if (ch === '>' || ch === '+' || ch === '~') {
      pos = skipWs(text, pos + 1);
      if (pos >= text.length || text[pos] === ',' || text[pos] === '>' || text[pos] === '+' || text[pos] === '~') {
        throw new SelectorError(`Dangling combinator '${ch}'`, { selector: text, position: pos });
      }
      const next = parseCompound(text, pos);
      combinators.push(ch);
      parts.push(next.compound);
      if (next.pseudoElement !== null) pseudoElement = next.pseudoElement;
      pos = next.pos;
      continue;
    }
    if (hadWs) {
      const next = parseCompound(text, pos);
      combinators.push(' ');
      parts.push(next.compound);
      if (next.pseudoElement !== null) pseudoElement = next.pseudoElement;
      pos = next.pos;
      continue;
    }
    throw new SelectorError(`Unexpected character '${ch}'`, { selector: text, position: pos });
  }
  let spec = [0, 0, 0];
  for (const part of parts) spec = addSpecificity(spec, part.specificity);
  return {
    complex: { kind: 'complex', parts, combinators, specificity: spec, pseudoElement },
    pos,
  };
}

/**
 * Parse a comma-separated selector list into an AST.
 *
 * @typedef {Object} SelectorAst
 * @property {'list'} kind
 * @property {Array<object>} selectors
 * @property {number[]} specificity max specificity across the list
 * @property {string} text
 *
 * @param {string} text
 * @returns {SelectorAst}
 */
export function parseSelectorList(text) {
  if (typeof text !== 'string') throw new SelectorError('Selector text must be a string');
  const source = text;
  let pos = skipWs(source, 0);
  if (pos >= source.length) throw new SelectorError('Empty selector list', { selector: source, position: 0 });
  const selectors = [];
  while (true) {
    pos = skipWs(source, pos);
    if (pos >= source.length) {
      throw new SelectorError('Expected a selector after comma', { selector: source, position: pos });
    }
    const r = parseComplex(source, pos);
    selectors.push(r.complex);
    pos = skipWs(source, r.pos);
    if (pos >= source.length) break;
    if (source[pos] === ',') {
      pos += 1;
      continue;
    }
    throw new SelectorError(`Unexpected character '${source[pos]}'`, { selector: source, position: pos });
  }
  let spec = [0, 0, 0];
  for (const complex of selectors) spec = maxSpecificity(spec, complex.specificity);
  return { kind: 'list', selectors, specificity: spec, text: source.trim() };
}

/**
 * Compute the max specificity of a selector string or AST.
 * @param {string|object} selectorOrAst
 * @returns {number[]}
 */
export function specificityOf(selectorOrAst) {
  if (typeof selectorOrAst === 'string') return parseSelectorList(selectorOrAst).specificity.slice();
  if (selectorOrAst && Array.isArray(selectorOrAst.specificity)) return selectorOrAst.specificity.slice();
  throw new TypeError('Expected a selector string or parsed AST');
}

/**
 * Element test shared with resolver: virtual nodes whose tagName starts with
 * '#' ('#DOCUMENT' / '#FRAGMENT' / '#TEXT') are treated as non-elements.
 * @param {object} node
 * @returns {boolean}
 */
export function isElementNode(node) {
  return !!node && typeof node === 'object' && typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function childElements(parent) {
  const list = parent && Array.isArray(parent.childNodes) ? parent.childNodes : EMPTY_PARTS;
  const out = [];
  for (const c of list) if (isElementNode(c)) out.push(c);
  return out;
}

export function parentElement(node) {
  const p = node ? node.parentNode : null;
  return isElementNode(p) ? p : null;
}

function normalizeAttrValue(v) {
  if (v === undefined || v === null || v === false) return null;
  if (v === true) return '';
  return String(v);
}

function lookupAttributeRaw(node, lowerName) {
  const attrs = node.attributes;
  if (!attrs) return null;
  if (typeof attrs.get === 'function' && typeof attrs.has === 'function') {
    if (attrs.has(lowerName)) return normalizeAttrValue(attrs.get(lowerName));
    for (const [k, v] of attrs) {
      if (typeof k === 'string' && k.toLowerCase() === lowerName) return normalizeAttrValue(v);
    }
    return null;
  }
  if (typeof attrs === 'object') {
    for (const k of Object.keys(attrs)) {
      if (k.toLowerCase() === lowerName) return normalizeAttrValue(attrs[k]);
    }
  }
  return null;
}

/**
 * Read an attribute value (lower-case name, Map or plain object attributes).
 * `class` falls back to `node.className`, `id` falls back to `node.id`.
 * @param {object} node
 * @param {string} name
 * @returns {string|null}
 */
export function getAttribute(node, name) {
  if (!node) return null;
  const lower = String(name).toLowerCase();
  const raw = lookupAttributeRaw(node, lower);
  if (raw !== null) return raw;
  if (lower === 'class') {
    if (typeof node.className === 'string' && node.className) return node.className;
    if (node.classList && typeof node.classList.forEach === 'function') {
      const names = [];
      node.classList.forEach((c) => names.push(String(c)));
      if (names.length > 0) return names.join(' ');
    }
    return null;
  }
  if (lower === 'id') {
    if (node.id !== undefined && node.id !== null && node.id !== '') return String(node.id);
    return null;
  }
  return null;
}

export function getClassName(node) {
  if (!node) return '';
  if (typeof node.className === 'string' && node.className) return node.className;
  const raw = lookupAttributeRaw(node, 'class');
  return raw === null ? '' : raw;
}

function classSet(node) {
  const raw = getClassName(node);
  const set = new Set();
  if (!raw) return set;
  for (const part of raw.split(/\s+/)) if (part) set.add(part);
  return set;
}

function getId(node) {
  if (!node) return '';
  if (typeof node.id === 'string' && node.id) return node.id;
  const raw = lookupAttributeRaw(node, 'id');
  return raw === null ? '' : raw;
}

function normalizeStateList(v) {
  if (v === undefined || v === null || v === false) return EMPTY_STATES;
  if (typeof v === 'string') return Object.freeze([v.toLowerCase()]);
  const out = [];
  if (v instanceof Set || Array.isArray(v)) {
    for (const s of v) out.push(String(s).toLowerCase());
  } else if (typeof v === 'object') {
    for (const k of Object.keys(v)) if (v[k]) out.push(k.toLowerCase());
  } else {
    return EMPTY_STATES;
  }
  out.sort();
  return Object.freeze(out);
}

/**
 * Resolve the active pseudo-state names for a node from the `pseudoStates`
 * argument accepted by matcher/resolver APIs:
 *   - Set / Array / string / boolean-key object: global states for every node
 *   - Map / WeakMap keyed by node (or nodeId, or plain object keyed by nodeId)
 *   - function(node) => states
 * @param {*} pseudoStates
 * @param {object} node
 * @returns {readonly string[]} sorted lower-case state names
 */
export function resolvePseudoStates(pseudoStates, node) {
  if (pseudoStates === undefined || pseudoStates === null) return EMPTY_STATES;
  if (typeof pseudoStates === 'function') return normalizeStateList(pseudoStates(node));
  if (pseudoStates instanceof Set || Array.isArray(pseudoStates) || typeof pseudoStates === 'string') {
    return normalizeStateList(pseudoStates);
  }
  if (pseudoStates instanceof Map || (typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap)) {
    let v = pseudoStates.get(node);
    if (v === undefined && node && node.nodeId !== undefined) v = pseudoStates.get(node.nodeId);
    return normalizeStateList(v);
  }
  if (typeof pseudoStates === 'object') {
    const keys = Object.keys(pseudoStates);
    let booleanOnly = true;
    for (const k of keys) {
      if (typeof pseudoStates[k] !== 'boolean') {
        booleanOnly = false;
        break;
      }
    }
    if (booleanOnly) {
      const active = [];
      for (const k of keys) if (pseudoStates[k]) active.push(k.toLowerCase());
      active.sort();
      return Object.freeze(active);
    }
    if (node && node.nodeId !== undefined) return normalizeStateList(pseudoStates[node.nodeId]);
    return EMPTY_STATES;
  }
  return EMPTY_STATES;
}

function elementSiblings(node) {
  const p = node ? node.parentNode : null;
  if (!p) return [node];
  return childElements(p);
}

function elementIndex(node) {
  const siblings = elementSiblings(node);
  const idx = siblings.indexOf(node);
  return idx < 0 ? 1 : idx + 1;
}

function isRootElement(node) {
  if (!isElementNode(node)) return false;
  const parent = node.parentNode;
  if (!parent) return true;
  if (isElementNode(parent)) return false;
  const kids = Array.isArray(parent.childNodes) ? parent.childNodes : null;
  if (!kids) return true;
  for (const k of kids) {
    if (isElementNode(k)) return k === node;
  }
  return false;
}

function prevElementSibling(node) {
  const p = node ? node.parentNode : null;
  if (!p || !Array.isArray(p.childNodes)) return null;
  let found = false;
  for (let i = p.childNodes.length - 1; i >= 0; i--) {
    const c = p.childNodes[i];
    if (c === node) {
      found = true;
      continue;
    }
    if (found && isElementNode(c)) return c;
  }
  return null;
}

function matchesNth(index, a, b) {
  if (a === 0) return index === b;
  const diff = index - b;
  if (diff % a !== 0) return false;
  return diff / a >= 0;
}

function matchAttribute(simple, node) {
  const val = getAttribute(node, simple.name);
  if (val === null) return false;
  if (!simple.op) return true;
  let a = val;
  let b = simple.value;
  if (simple.caseInsensitive) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  switch (simple.op) {
    case '=': return a === b;
    case '~=': return b !== '' && !/\s/.test(b) && a.split(/\s+/).includes(b);
    case '^=': return b !== '' && a.startsWith(b);
    case '$=': return b !== '' && a.endsWith(b);
    case '*=': return b !== '' && a.includes(b);
    default: return false;
  }
}

function matchSimple(simple, node, pseudoStates) {
  switch (simple.kind) {
    case 'universal':
      return true;
    case 'type':
      return String(node.tagName).toUpperCase() === simple.name;
    case 'id':
      return getId(node) === simple.name;
    case 'class':
      return classSet(node).has(simple.name);
    case 'attr':
      return matchAttribute(simple, node);
    case 'pseudo': {
      const name = simple.name;
      if (STATE_PSEUDOS.has(name)) return resolvePseudoStates(pseudoStates, node).includes(name);
      if (name === 'disabled') return getAttribute(node, 'disabled') !== null || node.disabled === true;
      if (name === 'checked') return getAttribute(node, 'checked') !== null || node.checked === true;
      if (name === 'first-child') return elementIndex(node) === 1;
      if (name === 'last-child') {
        const sibs = elementSiblings(node);
        return sibs.length > 0 && sibs[sibs.length - 1] === node;
      }
      if (name === 'root') return isRootElement(node);
      if (name === 'nth-child') return matchesNth(elementIndex(node), simple.a, simple.b);
      if (name === 'not') {
        for (const complex of simple.selectors) {
          if (matchComplex(complex, node, pseudoStates)) return false;
        }
        return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function matchCompound(compound, node, pseudoStates) {
  if (!isElementNode(node)) return false;
  for (const simple of compound.simples) {
    if (!matchSimple(simple, node, pseudoStates)) return false;
  }
  return true;
}

function matchComplexFrom(complex, index, node, pseudoStates) {
  if (!matchCompound(complex.parts[index], node, pseudoStates)) return false;
  if (index === 0) return true;
  const comb = complex.combinators[index - 1];
  if (comb === '>') {
    const p = parentElement(node);
    return p ? matchComplexFrom(complex, index - 1, p, pseudoStates) : false;
  }
  if (comb === ' ') {
    let p = parentElement(node);
    while (p) {
      if (matchComplexFrom(complex, index - 1, p, pseudoStates)) return true;
      p = parentElement(p);
    }
    return false;
  }
  if (comb === '+') {
    const prev = prevElementSibling(node);
    return prev ? matchComplexFrom(complex, index - 1, prev, pseudoStates) : false;
  }
  if (comb === '~') {
    let prev = prevElementSibling(node);
    while (prev) {
      if (matchComplexFrom(complex, index - 1, prev, pseudoStates)) return true;
      prev = prevElementSibling(prev);
    }
    return false;
  }
  return false;
}

function matchComplex(complex, node, pseudoStates) {
  if (complex.kind === 'compound') return matchCompound(complex, node, pseudoStates);
  return matchComplexFrom(complex, complex.parts.length - 1, node, pseudoStates);
}

function toComplexList(ast) {
  if (!ast || typeof ast !== 'object') throw new TypeError('Expected a parsed selector AST');
  if (ast.kind === 'list') return ast.selectors;
  if (ast.kind === 'complex') return [ast];
  if (ast.kind === 'compound') return [{ kind: 'complex', parts: [ast], combinators: [], specificity: ast.specificity }];
  throw new TypeError('Unsupported selector AST kind');
}

/**
 * Match against an AST and report the highest specificity among the complex
 * selectors that matched. Used by the resolver for cascade specificity.
 * Complex selectors carrying a pseudo-element are skipped: they target the
 * pseudo-element, not the element itself.
 *
 * @param {object} ast
 * @param {object} vnode
 * @param {*} [pseudoStates]
 * @returns {{matched: boolean, specificity: number[]}}
 */
export function matchSelector(ast, vnode, pseudoStates = null) {
  const complexes = toComplexList(ast);
  let matched = false;
  let best = [0, 0, 0];
  for (const complex of complexes) {
    if (complex.pseudoElement) continue;
    if (!matchComplex(complex, vnode, pseudoStates)) continue;
    const spec = Array.isArray(complex.specificity) ? complex.specificity : [0, 0, 0];
    if (!matched || compareSpecificity(spec, best) > 0) {
      matched = true;
      best = spec.slice();
    }
  }
  return { matched, specificity: best };
}

/**
 * Match pseudo-element selectors against their originating element. Complex
 * selectors whose pseudo-element equals the normalized `pseudoElement` are
 * tested; the pseudo-element marker itself matches the origin element.
 *
 * @param {object} ast
 * @param {object} vnode originating element
 * @param {string} pseudoElement e.g. '::before', ':after', 'before', '::placeholder'
 * @param {*} [pseudoStates]
 * @returns {{matched: boolean, specificity: number[]}}
 */
export function matchPseudoElementSelector(ast, vnode, pseudoElement, pseudoStates = null) {
  const wanted = normalizePseudoElement(pseudoElement);
  if (wanted === null) return { matched: false, specificity: [0, 0, 0] };
  const complexes = toComplexList(ast);
  let matched = false;
  let best = [0, 0, 0];
  for (const complex of complexes) {
    if (complex.pseudoElement !== wanted) continue;
    if (!matchComplex(complex, vnode, pseudoStates)) continue;
    const spec = Array.isArray(complex.specificity) ? complex.specificity : [0, 0, 0];
    if (!matched || compareSpecificity(spec, best) > 0) {
      matched = true;
      best = spec.slice();
    }
  }
  return { matched, specificity: best };
}

/**
 * Boolean matcher for a parsed AST.
 * @param {object} ast
 * @param {object} vnode
 * @param {*} [pseudoStates]
 * @returns {boolean}
 */
export function matchSelectorAst(ast, vnode, pseudoStates = null) {
  return matchSelector(ast, vnode, pseudoStates).matched;
}

const parseCache = new Map();
const PARSE_CACHE_LIMIT = 500;

function parseCached(text) {
  if (parseCache.has(text)) return parseCache.get(text);
  const ast = parseSelectorList(text);
  if (parseCache.size >= PARSE_CACHE_LIMIT) parseCache.clear();
  parseCache.set(text, ast);
  return ast;
}

/**
 * Convenience matcher accepting a selector string or parsed AST.
 * @param {object} vnode
 * @param {string|object} astOrText
 * @param {*} [pseudoStates]
 * @returns {boolean}
 */
export function matches(vnode, astOrText, pseudoStates = null) {
  const ast = typeof astOrText === 'string' ? parseCached(astOrText) : astOrText;
  return matchSelectorAst(ast, vnode, pseudoStates);
}
