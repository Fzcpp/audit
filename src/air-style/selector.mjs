/**
 * CSS selector parser, specificity calculation and matcher for air-style.
 *
 * Pure JS (browser / Node compatible): no host builtin module imports, no host global
 * access. Supported grammar:
 *   selector-list := complex (',' complex)*
 *   complex       := compound (combinator compound)*   combinator: ' ' '>' '+' '~'
 *   compound      := (type | '*' | '#'id | '.'class | '['attr']' | ':pseudo' | '::pseudo-element')+
 *   attr          := name [ (= | ~= | |= | ^= | $= | *=) value ] [i|s]
 *   Type/universal may carry a namespace prefix: `ns|E`, `*|E`, `|E`, `ns|*`,
 *   `*|*`, `|*` (Selectors 4 §6.1.1); the prefix is dropped for matching
 *   (this engine's nodes carry a plain tagName, no namespaceURI) and the
 *   remainder parses as the usual type/universal/compound parts.
 *   pseudo        := :hover :active :focus :focus-visible :focus-within
 *                    :disabled :checked :enabled :first-child :last-child
 *                    :only-child :first-of-type :last-of-type :only-of-type
 *                    :nth-child(An+B [of S]) :nth-last-child(An+B [of S])
 *                    :nth-of-type(An+B [of S]) :nth-last-of-type(An+B [of S])
 *                    :empty :root :not/:is/:where(selector-list) :has(relative-list)
 *   pseudo-element := ::before ::after ::placeholder ::part(name) ...
 *                     legacy :before :after :first-line :first-letter :selection
 *                     :placeholder :marker :backdrop :cue :file-selector-button
 * Pseudo-elements are recorded on `complex.pseudoElement` (normalized lower-case,
 * `::name`). Only user-action pseudo-classes (`:hover`, `:active`, `:focus`,
 * `:focus-visible`, `:focus-within`) may follow a pseudo-element (CSS Selectors 4
 * §3.2, e.g. `::-webkit-scrollbar-thumb:hover`), counted once as `(0,0,1)` plus
 * `(0,1,0)` for the pseudo-class; they must still end the complex selector.
 * Element matching (`matchSelector` / `matches`) ignores pseudo-element selectors;
 * `matchPseudoElementSelector` matches the originating element for one pseudo-element.
 * Specificity rules: `*` is `[0,0,0]`; `:not()`/`:is()` add the max specificity of
 * their selector list without counting `:not`/`:is` itself (CSS Selectors 4 §9;
 * `:not(a, .b)` has specificity `(0,1,0)` and negates matching ANY list member);
 * `:where()` is `[0,0,0]`; `:nth-child()` is `(0,1,0)` (plus max of `of S` if given),
 * never its An+B argument; pseudo-elements count `(0,0,1)` each.
 * `parseSelectorList` throws SelectorError on invalid syntax; `specificityOf`,
 * `matches`, `matchSelector`, `matchSelectorAst` and `matchPseudoElementSelector`
 * never throw on malformed/hostile input and fail closed (`false` / `[0,0,0]`).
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
  'focus-within',
  'disabled',
  'checked',
  'enabled',
  'first-child',
  'last-child',
  'only-child',
  'first-of-type',
  'last-of-type',
  'only-of-type',
  'empty',
  'root',
]);

const NTH_PSEUDOS = new Set([
  'nth-child',
  'nth-last-child',
  'nth-of-type',
  'nth-last-of-type',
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
  if (m[2] !== undefined && m[2].trim() === '') return null;
  const args = m[2] !== undefined ? `(${m[2].trim()})` : '';
  return `::${m[1].toLowerCase()}${args}`;
}

const STATE_PSEUDOS = new Set(['hover', 'active', 'focus', 'focus-visible', 'focus-within']);
const EMPTY_STATES = Object.freeze([]);
const EMPTY_PARTS = Object.freeze([]);
const MAX_SELECTOR_DEPTH = 64;
const MAX_COMPLEX_PARTS = 256;
const MAX_MATCH_DEPTH = 512;
const ENUM_PROTO_CLEAN = Object.keys(Object.prototype).length === 0;
const hasOwnPropFn = Object.prototype.hasOwnProperty;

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

function readEscape(text, pos) {
  // text[pos] === '\\'. Hex escapes (1-6 hex digits + optional single
  // whitespace) decode to a code point; other escapes take the next char
  // literally. Returns { char, pos } positioned after the escape.
  if (pos + 1 >= text.length) throw new SelectorError('Dangling escape', { selector: text, position: pos });
  const next = text[pos + 1];
  if (/[0-9a-fA-F]/.test(next)) {
    let hex = '';
    let i = pos + 1;
    while (i < text.length && hex.length < 6 && /[0-9a-fA-F]/.test(text[i])) {
      hex += text[i];
      i += 1;
    }
    if (i < text.length && isWs(text[i])) i += 1;
    let cp = parseInt(hex, 16);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
    return { char: String.fromCodePoint(cp), pos: i };
  }
  return { char: next, pos: pos + 2 };
}

function readIdent(text, pos) {
  if (pos >= text.length) {
    throw new SelectorError('Expected identifier', { selector: text, position: pos });
  }
  let out = '';
  let i = pos;
  const ch = text[i];
  if (ch === '\\') {
    const esc = readEscape(text, i);
    out += esc.char;
    i = esc.pos;
  } else if (!isIdentStart(ch)) {
    throw new SelectorError(`Expected identifier at position ${i}`, { selector: text, position: i });
  } else {
    out += ch;
    i += 1;
  }
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      const esc = readEscape(text, i);
      out += esc.char;
      i = esc.pos;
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

function findTopLevelOfKeyword(content) {
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  for (let i = 0; i < content.length; i += 1) {
    const c = content[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depthParen += 1;
    else if (c === ')') depthParen -= 1;
    else if (c === '[') depthBracket += 1;
    else if (c === ']') depthBracket -= 1;
    else if (depthParen === 0 && depthBracket === 0) {
      const rest = content.slice(i);
      if (/^of(?![A-Za-z0-9_-])/i.test(rest)) {
        const before = i === 0 ? '' : content[i - 1];
        if (i === 0 || isWs(before)) return i;
      }
    }
  }
  return -1;
}

function parseNth(raw, source, position, depth = 0) {
  const text = String(raw).trim();
  if (!text) throw new SelectorError('Empty :nth-child() argument', { selector: source, position });
  const ofAt = findTopLevelOfKeyword(text);
  let anPlusB = text;
  let ofSelectors = null;
  if (ofAt >= 0) {
    anPlusB = text.slice(0, ofAt).trim();
    const ofText = text.slice(ofAt + 2).trim();
    if (!anPlusB) throw new SelectorError(`Invalid :nth-child() argument '${text}'`, { selector: source, position });
    if (!ofText) throw new SelectorError("':nth-child() 'of' requires a selector", { selector: source, position });
    const secondOf = findTopLevelOfKeyword(ofText);
    if (secondOf >= 0 && isWs(ofText[secondOf - 1] || '')) {
      throw new SelectorError(`Invalid :nth-child() argument '${text}'`, { selector: source, position });
    }
    ofSelectors = parseSelectorList(ofText, depth + 1).selectors;
  }
  const compact = anPlusB.replace(/\s+/g, '').toLowerCase();
  if (!compact) throw new SelectorError('Empty :nth-child() argument', { selector: source, position });
  const safeInt = (s) => {
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new SelectorError(`Invalid :nth-child() argument '${text}'`, { selector: source, position });
    return n;
  };
  let result = null;
  if (compact === 'odd') result = { a: 2, b: 1 };
  else if (compact === 'even') result = { a: 2, b: 0 };
  else {
    let m = /^([+-]?\d+)$/.exec(compact);
    if (m) result = { a: 0, b: safeInt(m[1]) };
    else {
      m = /^([+-]?\d*)n([+-]\d+)?$/.exec(compact);
      if (m) {
        const aStr = m[1];
        let a;
        if (aStr === '' || aStr === '+') a = 1;
        else if (aStr === '-') a = -1;
        else a = safeInt(aStr);
        const b = m[2] ? safeInt(m[2]) : 0;
        result = { a, b };
      }
    }
  }
  if (!result) throw new SelectorError(`Invalid :nth-child() argument '${text}'`, { selector: source, position });
  if (ofSelectors) result.of = ofSelectors;
  return result;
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
  } else if ((ch === '~' || ch === '^' || ch === '$' || ch === '*' || ch === '|') && text[i + 1] === '=') {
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
        if (text[i + 1] !== '\n' && text[i + 1] !== '\r') {
          const esc = readEscape(text, i);
          value += esc.char;
          i = esc.pos;
          continue;
        }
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
        if (text[i + 1] === '\n' || text[i + 1] === '\r') {
          throw new SelectorError('Invalid attribute value escape', { selector: text, position: i });
        }
        const esc = readEscape(text, i);
        value += esc.char;
        i = esc.pos;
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

function parseRelativeSelectorList(content, depth = 0) {
  if (depth > MAX_SELECTOR_DEPTH) throw new SelectorError('Selector nesting too deep', { selector: content });
  const segments = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < content.length; i += 1) {
    const c = content[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depthParen += 1;
    else if (c === ')') depthParen -= 1;
    else if (c === '[') depthBracket += 1;
    else if (c === ']') depthBracket -= 1;
    else if (c === ',' && depthParen === 0 && depthBracket === 0) {
      segments.push(content.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(content.slice(start));
  const relatives = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) throw new SelectorError('Empty selector inside :has()', { selector: content });
    let anchor = ' ';
    let body = trimmed;
    if (body[0] === '>' || body[0] === '+' || body[0] === '~') {
      anchor = body[0];
      body = body.slice(1).trim();
      if (!body) throw new SelectorError(':has() requires a selector after combinator', { selector: content });
    }
    const ast = parseSelectorList(body, depth + 1);
    if (ast.selectors.length !== 1) throw new SelectorError('Invalid :has() argument', { selector: content });
    relatives.push({ anchor, selector: ast.selectors[0] });
  }
  return relatives;
}

function readNamespaceElement(text, pos, simples) {
  // After `|` (Selectors 4 §6.1.1): `*`, an element type, or nothing (the
  // compound continues with `.class`/`#id`/`[...]`/`:pseudo`). Returns the
  // position after the element part. `|` alone (no following type/universal,
  // e.g. a combinator) is a syntax error at the compound level.
  if (pos >= text.length || isWs(text[pos]) || text[pos] === ',' || text[pos] === '>' || text[pos] === '+' || text[pos] === '~') {
    throw new SelectorError('Namespace separator "|" must be followed by a type or universal selector', { selector: text, position: pos });
  }
  if (text[pos] === '*') {
    simples.push({ kind: 'universal', specificity: [0, 0, 0] });
    return pos + 1;
  }
  if (isIdentStart(text[pos])) {
    const r = readIdent(text, pos);
    simples.push({ kind: 'type', name: r.name.toUpperCase(), specificity: [0, 0, 1] });
    return r.pos;
  }
  if (text[pos] === '.' || text[pos] === '#' || text[pos] === '[' || text[pos] === ':') {
    return pos;
  }
  throw new SelectorError(`Unexpected character '${text[pos]}' after namespace separator`, { selector: text, position: pos });
}

function parseCompound(text, startPos, depth = 0) {
  if (depth > MAX_SELECTOR_DEPTH) {
    throw new SelectorError('Selector nesting too deep', { selector: text, position: startPos });
  }
  let pos = startPos;
  const simples = [];
  let pseudoElement = null;
  while (pos < text.length) {
    const ch = text[pos];
    if (isWs(ch) || ch === ',' || ch === '>' || ch === '+' || ch === '~') break;
    if (pseudoElement !== null) {
      if (ch !== ':' || text[pos + 1] === ':') {
        throw new SelectorError(`Unexpected content after pseudo-element '${pseudoElement}'`, { selector: text, position: pos });
      }
      const afterRes = readIdent(text, pos + 1);
      const afterName = afterRes.name.toLowerCase();
      if (text[afterRes.pos] === '(' || !STATE_PSEUDOS.has(afterName)) {
        throw new SelectorError(`Only user-action pseudo-classes may follow pseudo-element '${pseudoElement}'`, { selector: text, position: pos });
      }
      simples.push({ kind: 'pseudo', name: afterName, specificity: [0, 1, 0] });
      pos = afterRes.pos;
      continue;
    }
    if (ch === '|') {
      // No-namespace type/universal: `|E` / `|*`. Prefix namespace kept only
      // for AST consumers; element matching is namespace-agnostic (elements
      // in this engine carry a plain tagName, no namespaceURI).
      if (simples.length !== 0) throw new SelectorError('Namespace selector must come first', { selector: text, position: pos });
      pos = readNamespaceElement(text, pos + 1, simples);
      continue;
    }
    if (ch === '*') {
      if (simples.length !== 0) throw new SelectorError('Universal selector must come first', { selector: text, position: pos });
      if (text[pos + 1] === '|') {
        // `*|E` / `*|*` / `*|.class` (any-namespace / bare compound).
        pos = readNamespaceElement(text, pos + 2, simples);
        continue;
      }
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
        if (name === 'not' || name === 'is' || name === 'where') {
          const inner = paren.content.trim();
          if (!inner) throw new SelectorError(`:${name}() requires a selector`, { selector: text, position: pos });
          const innerAst = parseSelectorList(inner, depth + 1);
          simples.push({
            kind: 'pseudo',
            name,
            selectors: innerAst.selectors,
            specificity: name === 'where' ? [0, 0, 0] : innerAst.specificity.slice(),
          });
          continue;
        }
        if (name === 'has') {
          const relatives = !paren.content.trim()
            ? null
            : parseRelativeSelectorList(paren.content, depth);
          if (!relatives || relatives.length === 0) {
            throw new SelectorError(':has() requires a selector', { selector: text, position: pos });
          }
          simples.push({
            kind: 'pseudo',
            name: 'has',
            relatives,
            selectors: relatives.map((r) => r.selector),
            specificity: relatives.map((r) => r.selector.specificity).reduce(maxSpecificity, [0, 0, 0]).slice(),
          });
          continue;
        }
        if (NTH_PSEUDOS.has(name)) {
          const nth = parseNth(paren.content, text, pos, depth);
          const simple = {
            kind: 'pseudo',
            name,
            a: nth.a,
            b: nth.b,
            arg: paren.content.trim(),
            specificity: [0, 1, 0],
          };
          if (nth.of) {
            simple.of = nth.of;
            simple.specificity = addSpecificity([0, 1, 0], nth.of.reduce((best, c) => maxSpecificity(best, c.specificity), [0, 0, 0]));
          }
          simples.push(simple);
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
      if (text[r.pos] === '|') {
        // `ns|E` / `ns|*`: `|` directly after the prefix is the namespace
        // separator, not part of the type name.
        pos = readNamespaceElement(text, r.pos + 1, simples);
        continue;
      }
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

function parseComplex(text, startPos, depth = 0) {
  const first = parseCompound(text, startPos, depth);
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
      if (parts.length >= MAX_COMPLEX_PARTS) {
        throw new SelectorError('Too many compound selectors in chain', { selector: text, position: pos });
      }
      const next = parseCompound(text, pos, depth);
      combinators.push(ch);
      parts.push(next.compound);
      if (next.pseudoElement !== null) pseudoElement = next.pseudoElement;
      pos = next.pos;
      continue;
    }
    if (hadWs) {
      if (parts.length >= MAX_COMPLEX_PARTS) {
        throw new SelectorError('Too many compound selectors in chain', { selector: text, position: pos });
      }
      const next = parseCompound(text, pos, depth);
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
export function parseSelectorList(text, depth = 0) {
  if (typeof text !== 'string') throw new SelectorError('Selector text must be a string');
  const source = text;
  if (depth > MAX_SELECTOR_DEPTH) throw new SelectorError('Selector nesting too deep', { selector: source, position: 0 });
  let pos = skipWs(source, 0);
  if (pos >= source.length) throw new SelectorError('Empty selector list', { selector: source, position: 0 });
  const selectors = [];
  while (true) {
    pos = skipWs(source, pos);
    if (pos >= source.length) {
      throw new SelectorError('Expected a selector after comma', { selector: source, position: pos });
    }
    const r = parseComplex(source, pos, depth);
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

function specComponent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/**
 * Compute the max specificity of a selector string or AST. Never throws:
 * malformed selector strings or invalid AST values yield `[0, 0, 0]`.
 * @param {string|object} selectorOrAst
 * @returns {number[]}
 */
export function specificityOf(selectorOrAst) {
  try {
    if (typeof selectorOrAst === 'string') return parseSelectorList(selectorOrAst).specificity.slice();
    if (selectorOrAst && typeof selectorOrAst === 'object' && Array.isArray(selectorOrAst.specificity)) {
      const s = selectorOrAst.specificity;
      return [specComponent(s[0]), specComponent(s[1]), specComponent(s[2])];
    }
  } catch {
    return [0, 0, 0];
  }
  return [0, 0, 0];
}

/**
 * Element test shared with resolver: virtual nodes whose tagName starts with
 * '#' ('#DOCUMENT' / '#FRAGMENT' / '#TEXT') or whose numeric `nodeType` is not
 * 1 are treated as non-elements.
 * @param {object} node
 * @returns {boolean}
 */
export function isElementNode(node) {
  try {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number' && node.nodeType !== 1) return false;
    const tag = node.tagName;
    return typeof tag === 'string' && tag.length > 0 && tag[0] !== '#';
  } catch {
    return false;
  }
}

function isArrayLike(v) {
  return !!v && (typeof v === 'object' || typeof v === 'function')
    && typeof v.length === 'number' && Number.isFinite(v.length) && v.length >= 0;
}

function childNodeList(parent) {
  if (!parent || typeof parent !== 'object') return null;
  try {
    if (isArrayLike(parent.childNodes)) return parent.childNodes;
    if (isArrayLike(parent.children)) return parent.children;
  } catch {
    return null;
  }
  return null;
}

function childElements(parent) {
  const list = childNodeList(parent) || EMPTY_PARTS;
  const len = Math.min(list.length, 1000000);
  const out = [];
  for (let i = 0; i < len; i++) {
    const c = list[i];
    if (isElementNode(c)) out.push(c);
  }
  return out;
}

function parentNodeOf(node) {
  // Virtual trees come in two shapes: DOM-style `parentNode` and
  // `parentElement`-only links (no parentNode field). Prefer parentNode;
  // fall back to parentElement so combinators and positional pseudos do
  // not silently miss on the second shape.
  try {
    if (!node || (typeof node !== 'object' && typeof node !== 'function')) return null;
    const p = node.parentNode;
    if (p !== undefined && p !== null) return p;
    const pe = node.parentElement;
    return pe === undefined ? null : pe;
  } catch {
    return null;
  }
}

export function parentElement(node) {
  try {
    const p = parentNodeOf(node);
    return isElementNode(p) ? p : null;
  } catch {
    return null;
  }
}

function normalizeAttrValue(v) {
  if (v === undefined || v === null || v === false) return null;
  if (v === true) return '';
  if (Array.isArray(v)) return v.map((t) => String(t)).join(' ');
  return String(v);
}

function attrItemValue(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.value !== undefined) return item.value;
  if (item.nodeValue !== undefined) return item.nodeValue;
  if (item.textContent !== undefined) return item.textContent;
  return null;
}

function asciiFoldEquals(name, lowerName) {
  const n = name.length;
  if (n !== lowerName.length) return false;
  for (let i = 0; i < n; i++) {
    let c = name.charCodeAt(i);
    if (c >= 65 && c <= 90) c += 32;
    else if (c >= 128) return name.toLowerCase() === lowerName;
    if (c !== lowerName.charCodeAt(i)) return false;
  }
  return true;
}

function attrItemNameMatches(name, lowerName) {
  return name === lowerName || asciiFoldEquals(name, lowerName);
}

function lookupAttrItems(attrs, lowerName) {
  // Shared scan for array / NamedNodeMap-like attribute containers:
  // numeric indices, `item(i)`, or plain {name, value} entries.
  if (!attrs || typeof attrs !== 'object') return undefined;
  try {
    if (typeof attrs.item === 'function' && isArrayLike(attrs)) {
      const len = Math.min(attrs.length, 100000);
      for (let i = 0; i < len; i++) {
        const item = attrs.item(i);
        if (item && typeof item.name === 'string' && attrItemNameMatches(item.name, lowerName)) {
          return normalizeAttrValue(attrItemValue(item));
        }
      }
      return null;
    }
    if (Array.isArray(attrs)) {
      for (let i = 0; i < Math.min(attrs.length, 100000); i++) {
        const item = attrs[i];
        if (item && typeof item.name === 'string' && attrItemNameMatches(item.name, lowerName)) {
          return normalizeAttrValue(attrItemValue(item));
        }
      }
      return null;
    }
    if (isArrayLike(attrs)) {
      const len = Math.min(attrs.length, 100000);
      for (let i = 0; i < len; i++) {
        const item = attrs[i];
        if (item && typeof item.name === 'string' && attrItemNameMatches(item.name, lowerName)) {
          return normalizeAttrValue(attrItemValue(item));
        }
      }
      return null;
    }
  } catch {
    return null;
  }
  return undefined;
}

function lookupAttributeRaw(node, lowerName) {
  if (!node || typeof node !== 'object') return null;
  try {
    const attrs = node.attributes;
    if (attrs) {
      const attrsType = typeof attrs;
      if (attrsType === 'object' && typeof attrs.get !== 'function' && typeof attrs.has !== 'function'
        && typeof attrs.getNamedItem !== 'function' && typeof attrs.item !== 'function' && !Array.isArray(attrs)) {
        let arrayLike = false;
        try {
          arrayLike = isArrayLike(attrs);
        } catch {
          return null;
        }
        if (!arrayLike) {
          for (const k in attrs) {
            if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
            if (attrItemNameMatches(k, lowerName)) return normalizeAttrValue(attrs[k]);
          }
          if (typeof node.getAttribute === 'function') {
            const v = node.getAttribute(lowerName);
            return normalizeAttrValue(v);
          }
          return null;
        }
      }
      if (typeof attrs.get === 'function' && typeof attrs.has === 'function') {
        if (attrs.has(lowerName)) return normalizeAttrValue(attrs.get(lowerName));
        for (const [k, v] of attrs) {
          if (typeof k === 'string' && attrItemNameMatches(k, lowerName)) return normalizeAttrValue(v);
        }
        return null;
      }
      if (typeof attrs.getNamedItem === 'function') {
        const direct = attrs.getNamedItem(lowerName);
        if (direct) return normalizeAttrValue(attrItemValue(direct));
        if (isArrayLike(attrs)) {
          for (let i = 0; i < Math.min(attrs.length, 100000); i++) {
            const item = attrs[i];
            if (item && typeof item.name === 'string' && attrItemNameMatches(item.name, lowerName)) {
              return normalizeAttrValue(attrItemValue(item));
            }
          }
        }
        return null;
      }
      if (typeof attrs === 'object' && (Array.isArray(attrs) || typeof attrs.item === 'function' || isArrayLike(attrs))) {
        const scanned = lookupAttrItems(attrs, lowerName);
        if (scanned !== undefined) return scanned;
      }
      if (typeof attrs === 'object' && !Array.isArray(attrs)) {
        for (const k in attrs) {
          if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
          if (attrItemNameMatches(k, lowerName)) return normalizeAttrValue(attrs[k]);
        }
      }
    }
    if (typeof node.getAttribute === 'function') {
      const v = node.getAttribute(lowerName);
      return normalizeAttrValue(v);
    }
  } catch {
    return null;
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
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return null;
  try {
    const lower = String(name).toLowerCase();
    const raw = lookupAttributeRaw(node, lower);
    if (raw !== null) return raw;
    if (lower === 'class') {
      const fromClassName = classNameString(node);
      if (fromClassName) return fromClassName;
      const fromList = enumerableClassListString(node);
      if (fromList) return fromList;
      return null;
    }
    if (lower === 'id') {
      if (node.id !== undefined && node.id !== null && node.id !== '') return String(node.id);
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function classNameString(node) {
  // A non-empty string className is authoritative. SVG-style nodes expose
  // an object whose `baseVal` string carries the classes; a throwing or
  // non-string className simply yields no string (never propagates).
  try {
    const cn = node ? node.className : undefined;
    if (typeof cn === 'string') return cn;
    if (cn && typeof cn === 'object' && typeof cn.baseVal === 'string' && cn.baseVal) {
      return cn.baseVal;
    }
  } catch {
    return '';
  }
  return '';
}

function enumerableClassListString(node) {
  // Enumerate classList tokens from any iterable / array-like /
  // forEach / values() / item(i) shape. `contains`-only lists cannot be
  // enumerated; classSet() falls back to `contains` per-token there.
  try {
    const list = node ? node.classList : undefined;
    if (!list || (typeof list !== 'object' && typeof list !== 'function')) return '';
    const names = [];
    if (typeof list.forEach === 'function') {
      list.forEach((c) => names.push(String(c)));
    } else if (typeof list.values === 'function') {
      const it = list.values();
      if (it && typeof it.next === 'function') {
        let step = it.next();
        let guard = 0;
        while (!step.done && guard < 100000) {
          names.push(String(step.value));
          guard += 1;
          step = it.next();
        }
      }
    } else if (typeof list[Symbol.iterator] === 'function') {
      for (const c of list) names.push(String(c));
    } else if (isArrayLike(list)) {
      const len = Math.min(list.length, 100000);
      for (let i = 0; i < len; i++) {
        const v = typeof list.item === 'function' ? list.item(i) : list[i];
        if (v === null || v === undefined) continue;
        names.push(String(v));
      }
    }
    return names.length > 0 ? names.join(' ') : '';
  } catch {
    return '';
  }
}

function classListContains(node, token) {
  try {
    const list = node ? node.classList : undefined;
    if (!list || (typeof list !== 'object' && typeof list !== 'function')) return false;
    if (typeof list.contains === 'function') return Boolean(list.contains(token));
    if (Array.isArray(list)) return list.includes(token);
    if (list instanceof Set) return list.has(token);
    return false;
  } catch {
    return false;
  }
}

export function getClassName(node) {
  if (!node || typeof node !== 'object') return '';
  const raw = lookupAttributeRaw(node, 'class');
  if (raw !== null) return raw;
  const fromClassName = classNameString(node);
  if (fromClassName) return fromClassName;
  return enumerableClassListString(node);
}

function isCssWhitespaceCode(c) {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}

function classStringHasToken(raw, token) {
  const tlen = token.length;
  if (tlen === 0) return false;
  for (let i = 0; i < tlen; i++) {
    const c = token.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 12 || c === 13) return false;
  }
  const len = raw.length;
  if (tlen > len) return false;
  let from = 0;
  const limit = len - tlen;
  while (from <= limit) {
    const idx = raw.indexOf(token, from);
    if (idx < 0) return false;
    const before = idx === 0 ? 32 : raw.charCodeAt(idx - 1);
    const end = idx + tlen;
    const after = end === len ? 32 : raw.charCodeAt(end);
    if ((before === 32 || before === 9 || before === 10 || before === 12 || before === 13)
      && (after === 32 || after === 9 || after === 10 || after === 12 || after === 13)) return true;
    from = idx + 1;
  }
  return false;
}

function hasClassToken(node, token) {
  // A non-empty className string is authoritative; only fall back to the
  // classList when no string source exists (mirrors getClassName order,
  // which already consulted the `class` attribute first).
  if (typeof token !== 'string') return false;
  const fromClassName = classNameString(node);
  if (fromClassName) {
    const fromAttr = lookupAttributeRaw(node, 'class');
    const raw = fromAttr !== null ? fromAttr : fromClassName;
    return raw ? classStringHasToken(raw, token) : false;
  }
  const raw = getClassName(node);
  if (raw) return classStringHasToken(raw, token);
  return classListContains(node, token);
}

export function getId(node) {
  if (!node || typeof node !== 'object') return '';
  try {
    const id = node.id;
    if (typeof id === 'string' && id) return id;
  } catch {
    return '';
  }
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
    if (v === undefined && node && node.nodeId !== undefined) {
      v = pseudoStates.get(node.nodeId);
      if (v === undefined) v = pseudoStates.get(String(node.nodeId));
    }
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

// Allocation-free membership test equivalent to
// `resolvePseudoStates(pseudoStates, node).includes(name)`. Every shape
// resolvePseudoStates accepts is answered without building/sorting the
// normalized state array; `name` must already be lower-case.
function stateValueIncludes(v, name) {
  if (v === undefined || v === null || v === false) return false;
  if (typeof v === 'string') return v.toLowerCase() === name;
  if (v instanceof Set) {
    if (v.has(name)) return true;
    for (const s of v) if ((typeof s === 'string' ? s : String(s)).toLowerCase() === name) return true;
    return false;
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const s = v[i];
      if ((typeof s === 'string' ? s : String(s)).toLowerCase() === name) return true;
    }
    return false;
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      if (v[keys[i]] && keys[i].toLowerCase() === name) return true;
    }
    return false;
  }
  return false;
}

function resolvePseudoStatesIncludes(pseudoStates, node, name) {
  if (pseudoStates === undefined || pseudoStates === null) return false;
  if (typeof pseudoStates === 'function') return stateValueIncludes(pseudoStates(node), name);
  if (pseudoStates instanceof Set || Array.isArray(pseudoStates) || typeof pseudoStates === 'string') {
    return stateValueIncludes(pseudoStates, name);
  }
  if (pseudoStates instanceof Map || (typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap)) {
    let v = pseudoStates.get(node);
    if (v === undefined && node && node.nodeId !== undefined) {
      v = pseudoStates.get(node.nodeId);
      if (v === undefined) v = pseudoStates.get(String(node.nodeId));
    }
    return stateValueIncludes(v, name);
  }
  if (typeof pseudoStates === 'object') {
    const keys = Object.keys(pseudoStates);
    let booleanOnly = true;
    for (let i = 0; i < keys.length; i++) {
      if (typeof pseudoStates[keys[i]] !== 'boolean') {
        booleanOnly = false;
        break;
      }
    }
    if (booleanOnly) {
      for (let i = 0; i < keys.length; i++) {
        if (pseudoStates[keys[i]] && keys[i].toLowerCase() === name) return true;
      }
      return false;
    }
    if (node && node.nodeId !== undefined) return stateValueIncludes(pseudoStates[node.nodeId], name);
    return false;
  }
  return false;
}

function elementSiblings(node) {
  const p = parentNodeOf(node);
  if (!p) return [node];
  const list = childElements(p);
  return list.includes(node) ? list : [node];
}

function elementIndex(node) {
  const p = parentNodeOf(node);
  if (!p) return 1;
  const siblings = childElements(p);
  const idx = siblings.indexOf(node);
  return idx < 0 ? 0 : idx + 1;
}

function isRootElement(node) {
  if (!isElementNode(node)) return false;
  const parent = parentNodeOf(node);
  if (!parent) return true;
  if (isElementNode(parent)) return false;
  const kids = childNodeList(parent);
  if (!kids) return true;
  for (let i = 0; i < Math.min(kids.length, 1000000); i++) {
    if (isElementNode(kids[i])) return kids[i] === node;
  }
  return false;
}

function prevElementSibling(node) {
  const p = parentNodeOf(node);
  const kids = childNodeList(p);
  if (!kids) return null;
  let found = false;
  for (let i = Math.min(kids.length, 1000000) - 1; i >= 0; i--) {
    const c = kids[i];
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

function nextElementSibling(node) {
  const p = parentNodeOf(node);
  const kids = childNodeList(p);
  if (!kids) return null;
  let found = false;
  for (let i = 0; i < Math.min(kids.length, 1000000); i++) {
    const c = kids[i];
    if (c === node) {
      found = true;
      continue;
    }
    if (found && isElementNode(c)) return c;
  }
  return null;
}

function descendantsOf(node) {
  const out = [];
  const stack = [];
  const seen = new Set([node]);
  const kids = childNodeList(node) || EMPTY_PARTS;
  for (let i = Math.min(kids.length, 1000000) - 1; i >= 0; i--) stack.push(kids[i]);
  while (stack.length > 0 && out.length < 100000) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (!isElementNode(cur)) {
      const nk = childNodeList(cur) || EMPTY_PARTS;
      for (let i = Math.min(nk.length, 100000) - 1; i >= 0; i--) stack.push(nk[i]);
      continue;
    }
    out.push(cur);
    const ck = childNodeList(cur) || EMPTY_PARTS;
    for (let i = Math.min(ck.length, 100000) - 1; i >= 0; i--) stack.push(ck[i]);
  }
  return out;
}

function filteredSiblings(simple, node, pseudoStates, depth = 0) {
  const sibs = elementSiblings(node);
  let list = sibs;
  const ofType = simple.name === 'nth-of-type' || simple.name === 'nth-last-of-type'
    || simple.name === 'first-of-type' || simple.name === 'last-of-type'
    || simple.name === 'only-of-type';
  if (Array.isArray(simple.of)) {
    // Selectors 4 §9.2.1/§9.3: with `of S` the child index counts only
    // siblings matching S (the element type restriction of :nth-*-of-type
    // does not apply on top of S - `:nth-of-type(1 of .item)` matches an
    // <li class=item> that is the 1st .item sibling even when <li>s without
    // .item precede it in the same-type run; likewise `:nth-child(1 of .item)`
    // matches a non-first-child <span class=item>).
    list = list.filter((s) => simple.of.some((c) => matchComplex(c, s, pseudoStates, depth + 1)));
  } else if (ofType) {
    const tag = String(node.tagName).toUpperCase();
    list = sibs.filter((s) => String(s.tagName).toUpperCase() === tag);
  }
  return list;
}

function matchNthPseudo(simple, node, pseudoStates, depth = 0) {
  const list = filteredSiblings(simple, node, pseudoStates, depth + 1);
  const idx = list.indexOf(node);
  if (idx < 0) return false;
  let index;
  if (simple.name === 'nth-last-child' || simple.name === 'nth-last-of-type') {
    index = list.length - idx;
  } else {
    index = idx + 1;
  }
  return matchesNth(index, simple.a, simple.b);
}

function isEmptyElement(node) {
  const kids = childNodeList(node);
  if (kids) {
    for (let i = 0; i < Math.min(kids.length, 1000000); i++) {
      const c = kids[i];
      if (!c || typeof c !== 'object') continue;
      if (isElementNode(c)) return false;
      const tag = typeof c.tagName === 'string' ? c.tagName.toUpperCase() : '';
      const isText = tag === '#TEXT' || tag === '#CDATA_SECTION_NODE'
        || c.nodeType === 3 || c.nodeType === 4;
      if (isText) {
        const txt = typeof c.textContent === 'string' ? c.textContent : (typeof c.data === 'string' ? c.data : '');
        if (txt.length > 0) return false;
      }
    }
    return true;
  }
  const txt = typeof node.textContent === 'string' ? node.textContent : '';
  return txt.length === 0;
}

function matchHasRelative(relative, scope, pseudoStates, depth = 0) {
  if (!relative || typeof relative !== 'object' || !relative.selector || typeof relative.selector !== 'object') return false;
  const { anchor, selector } = relative;
  const parts = selector.kind === 'compound' ? [selector] : selector.parts;
  const combinators = selector.kind === 'compound' ? [] : selector.combinators;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_COMPLEX_PARTS || !Array.isArray(combinators)) return false;
  let candidates;
  if (anchor === '+' || anchor === '~') {
    candidates = [];
    let sib = nextElementSibling(scope);
    const seen = new Set([scope]);
    while (sib && !seen.has(sib) && candidates.length < 100000) {
      seen.add(sib);
      if (anchor === '+') candidates.push(sib, ...descendantsOf(sib));
      else candidates.push(sib, ...descendantsOf(sib));
      if (anchor === '+') break;
      sib = nextElementSibling(sib);
    }
  } else {
    candidates = descendantsOf(scope);
  }
  for (const cand of candidates) {
    if (matchHasChainFrom(parts, combinators, parts.length - 1, cand, scope, anchor, pseudoStates, depth + 1)) return true;
  }
  return false;
}

function matchHasChainFrom(parts, combinators, index, node, scope, anchor, pseudoStates, depth = 0) {
  if (depth > MAX_MATCH_DEPTH || index < 0 || index >= parts.length || !Array.isArray(combinators)) return false;
  if (!matchCompound(parts[index], node, pseudoStates, depth + 1)) return false;
  if (index === 0) {
    if (anchor === '>') return parentElement(node) === scope;
    if (anchor === '+') return prevElementSibling(node) === scope;
    if (anchor === '~') {
      const seen = new Set([node]);
      let prev = prevElementSibling(node);
      while (prev && !seen.has(prev)) {
        if (prev === scope) return true;
        seen.add(prev);
        prev = prevElementSibling(prev);
      }
      return false;
    }
    const seen = new Set([node]);
    let p = parentElement(node);
    while (p && !seen.has(p)) {
      if (p === scope) return true;
      seen.add(p);
      p = parentElement(p);
    }
    return false;
  }
  const comb = combinators[index - 1];
  if (comb === '>') {
    const p = parentElement(node);
    return p ? matchHasChainFrom(parts, combinators, index - 1, p, scope, anchor, pseudoStates, depth + 1) : false;
  }
  if (comb === ' ') {
    const seen = new Set([node]);
    let p = parentElement(node);
    while (p && !seen.has(p)) {
      if (matchHasChainFrom(parts, combinators, index - 1, p, scope, anchor, pseudoStates, depth + 1)) return true;
      seen.add(p);
      p = parentElement(p);
    }
    return false;
  }
  if (comb === '+') {
    const prev = prevElementSibling(node);
    return prev ? matchHasChainFrom(parts, combinators, index - 1, prev, scope, anchor, pseudoStates, depth + 1) : false;
  }
  if (comb === '~') {
    const seen = new Set([node]);
    let prev = prevElementSibling(node);
    while (prev && !seen.has(prev)) {
      if (matchHasChainFrom(parts, combinators, index - 1, prev, scope, anchor, pseudoStates, depth + 1)) return true;
      seen.add(prev);
      prev = prevElementSibling(prev);
    }
    return false;
  }
  return false;
}

function asciiLowerCase(s) {
  // Selectors 4 §6.3.1: the `i` flag folds ASCII case only (A-Z -> a-z);
  // non-ASCII letters (e.g. U+212A KELVIN SIGN, U+017F) stay distinct, unlike
  // Unicode `toLowerCase`.
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

function matchAttribute(simple, node) {
  const val = getAttribute(node, simple.name);
  if (val === null) return false;
  if (!simple.op) return true;
  let a = val;
  let b = simple.value;
  if (simple.caseInsensitive) {
    a = asciiLowerCase(a);
    b = asciiLowerCase(b);
  }
  switch (simple.op) {
    case '=': return a === b;
    case '~=': return b !== '' && !/[\t\n\f\r ]/.test(b) && a.split(/[\t\n\f\r ]+/).includes(b);
    case '|=': return a === b || (b !== '' && a.startsWith(`${b}-`));
    case '^=': return b !== '' && a.startsWith(b);
    case '$=': return b !== '' && a.endsWith(b);
    case '*=': return b !== '' && a.includes(b);
    default: return false;
  }
}

const DISABLEABLE_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTGROUP', 'OPTION', 'FIELDSET', 'OBJECT']);

function tagUpper(node) {
  try {
    return String((node && node.tagName) || '').toUpperCase();
  } catch {
    return '';
  }
}

function isInFirstLegendOf(node, fieldset) {
  let par = parentNodeOf(node);
  const seen = new Set([node]);
  while (par && par !== fieldset && !seen.has(par)) {
    seen.add(par);
    if (isElementNode(par) && tagUpper(par) === 'LEGEND' && parentNodeOf(par) === fieldset) {
      for (const c of childElements(fieldset)) {
        if (tagUpper(c) === 'LEGEND') return c === par;
      }
      return false;
    }
    par = parentNodeOf(par);
  }
  return false;
}

function isEffectivelyDisabled(node, pseudoStates) {
  if (resolvePseudoStatesIncludes(pseudoStates, node, 'disabled')) return true;
  if (getAttribute(node, 'disabled') !== null || node.disabled === true) return true;
  const tag = tagUpper(node);
  let inOptgroupScope = tag === 'OPTION';
  let cur = parentNodeOf(node);
  const seen = new Set([node]);
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const curTag = tagUpper(cur);
    if (curTag === 'SELECT') inOptgroupScope = false;
    if (isElementNode(cur) && curTag === 'FIELDSET'
      && (getAttribute(cur, 'disabled') !== null || cur.disabled === true)) {
      if (!isInFirstLegendOf(node, cur)) return true;
    }
    if (inOptgroupScope && isElementNode(cur) && curTag === 'OPTGROUP'
      && (getAttribute(cur, 'disabled') !== null || cur.disabled === true)) {
      return true;
    }
    cur = parentNodeOf(cur);
  }
  return false;
}

function matchSimple(simple, node, pseudoStates, depth = 0) {
  if (depth > MAX_MATCH_DEPTH) return false;
  switch (simple.kind) {
    case 'universal':
      return true;
    case 'type':
      return matchTypeSimple(simple, node);
    case 'id':
      return getId(node) === simple.name;
    case 'class':
      return hasClassToken(node, simple.name);
    case 'attr':
      return matchAttribute(simple, node);
    case 'pseudo': {
      const name = simple.name;
      if (STATE_PSEUDOS.has(name)) return resolvePseudoStatesIncludes(pseudoStates, node, name);
      if (name === 'disabled') {
        if (!DISABLEABLE_TAGS.has(tagUpper(node))) return false;
        return isEffectivelyDisabled(node, pseudoStates);
      }
      if (name === 'enabled') {
        if (!DISABLEABLE_TAGS.has(tagUpper(node))) return false;
        return !isEffectivelyDisabled(node, pseudoStates);
      }
      if (name === 'checked') {
        return getAttribute(node, 'checked') !== null || node.checked === true
          || resolvePseudoStatesIncludes(pseudoStates, node, 'checked');
      }
      if (name === 'first-child') return elementIndex(node) === 1;
      if (name === 'last-child') {
        const p = parentNodeOf(node);
        if (!p) return true;
        const sibs = childElements(p);
        return sibs.length > 0 && sibs[sibs.length - 1] === node;
      }
      if (name === 'only-child') {
        const p = parentNodeOf(node);
        if (!p) return true;
        const sibs = childElements(p);
        return sibs.length === 1 && sibs[0] === node;
      }
      if (name === 'first-of-type') {
        const list = filteredSiblings(simple, node, pseudoStates, depth);
        return list.length > 0 && list[0] === node;
      }
      if (name === 'last-of-type') {
        const list = filteredSiblings(simple, node, pseudoStates, depth);
        return list.length > 0 && list[list.length - 1] === node;
      }
      if (name === 'only-of-type') return filteredSiblings(simple, node, pseudoStates, depth).length === 1;
      if (name === 'empty') return isEmptyElement(node);
      if (name === 'root') return isRootElement(node);
      if (NTH_PSEUDOS.has(name)) return matchNthPseudo(simple, node, pseudoStates, depth + 1);
      if (name === 'not') {
        if (!Array.isArray(simple.selectors)) return false;
        for (const complex of simple.selectors) {
          if (matchComplex(complex, node, pseudoStates, depth + 1)) return false;
        }
        return true;
      }
      if (name === 'is' || name === 'where') {
        if (!Array.isArray(simple.selectors)) return false;
        for (const complex of simple.selectors) {
          if (matchComplex(complex, node, pseudoStates, depth + 1)) return true;
        }
        return false;
      }
      if (name === 'has') {
        if (!Array.isArray(simple.relatives)) return false;
        for (const relative of simple.relatives) {
          if (matchHasRelative(relative, node, pseudoStates, depth + 1)) return true;
        }
        return false;
      }
      return false;
    }
    default:
      return false;
  }
}

function matchTypeSimple(simple, node) {
  const tn = node.tagName;
  const want = simple.name;
  if (typeof tn === 'string') {
    if (tn === want) return true;
    if (typeof want === 'string' && tn.length === want.length) {
      let i = 0;
      for (; i < tn.length; i++) {
        let c = tn.charCodeAt(i);
        if (c > 127) break;
        if (c >= 97 && c <= 122) c -= 32;
        if (c !== want.charCodeAt(i)) return false;
      }
      if (i === tn.length) return true;
    }
    return tn.toUpperCase() === simple.name;
  }
  return String(tn).toUpperCase() === simple.name;
}

function matchCompound(compound, node, pseudoStates, depth = 0) {
  if (!compound || typeof compound !== 'object' || !Array.isArray(compound.simples)) return false;
  if (depth > MAX_MATCH_DEPTH) return false;
  if (!isElementNode(node)) return false;
  const simples = compound.simples;
  for (let i = 0; i < simples.length; i++) {
    const simple = simples[i];
    if (!simple || typeof simple !== 'object') return false;
    if (depth >= MAX_MATCH_DEPTH) return false;
    const kind = simple.kind;
    if (kind === 'class') {
      if (!hasClassToken(node, simple.name)) return false;
    } else if (kind === 'type') {
      if (!matchTypeSimple(simple, node)) return false;
    } else if (kind === 'id') {
      if (getId(node) !== simple.name) return false;
    } else if (kind === 'universal') {
      continue;
    } else if (kind === 'attr') {
      if (!matchAttribute(simple, node)) return false;
    } else if (kind === 'pseudo') {
      if (!matchSimple(simple, node, pseudoStates, depth + 1)) return false;
    } else if (!matchSimple(simple, node, pseudoStates, depth + 1)) {
      return false;
    }
  }
  return true;
}

function matchComplexFrom(complex, index, node, pseudoStates, depth = 0) {
  if (depth > MAX_MATCH_DEPTH || !Array.isArray(complex.parts) || index < 0 || index >= complex.parts.length) return false;
  if (!matchCompound(complex.parts[index], node, pseudoStates, depth + 1)) return false;
  if (index === 0) return true;
  if (!Array.isArray(complex.combinators)) return false;
  const comb = complex.combinators[index - 1];
  if (comb === '>') {
    const p = parentElement(node);
    return p ? matchComplexFrom(complex, index - 1, p, pseudoStates, depth + 1) : false;
  }
  if (comb === ' ') {
    const seen = ancestorSeenSet(depth);
    seen.add(node);
    let p = parentElement(node);
    while (p && !seen.has(p)) {
      if (matchComplexFrom(complex, index - 1, p, pseudoStates, depth + 1)) return true;
      seen.add(p);
      p = parentElement(p);
    }
    return false;
  }
  if (comb === '+') {
    const prev = prevElementSibling(node);
    return prev ? matchComplexFrom(complex, index - 1, prev, pseudoStates, depth + 1) : false;
  }
  if (comb === '~') {
    const seen = ancestorSeenSet(depth);
    seen.add(node);
    let prev = prevElementSibling(node);
    while (prev && !seen.has(prev)) {
      if (matchComplexFrom(complex, index - 1, prev, pseudoStates, depth + 1)) return true;
      seen.add(prev);
      prev = prevElementSibling(prev);
    }
    return false;
  }
  return false;
}

// Reusable cycle-guard sets indexed by recursion depth. matchComplexFrom
// only recurses at depth+1, so a depth slot is never live twice at once and
// clearing on entry keeps the semantics of the previous per-call `Set`.
const ancestorSeenPool = [];

function ancestorSeenSet(depth) {
  let seen = ancestorSeenPool[depth];
  if (seen === undefined) {
    seen = new Set();
    ancestorSeenPool[depth] = seen;
  } else {
    seen.clear();
  }
  return seen;
}

function matchComplex(complex, node, pseudoStates, depth = 0) {
  if (!complex || typeof complex !== 'object' || depth > MAX_MATCH_DEPTH) return false;
  if (complex.kind === 'compound') return matchCompound(complex, node, pseudoStates, depth + 1);
  const parts = complex.parts;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_COMPLEX_PARTS) return false;
  if (!Array.isArray(complex.combinators) || complex.combinators.length !== parts.length - 1) return false;
  if (parts.length === 1) return matchCompound(parts[0], node, pseudoStates, depth + 2);
  return matchComplexFrom(complex, parts.length - 1, node, pseudoStates, depth + 1);
}

function toComplexList(ast) {
  if (!ast || typeof ast !== 'object') return null;
  if (ast.kind === 'list') return Array.isArray(ast.selectors) ? ast.selectors : null;
  if (ast.kind === 'complex') return [ast];
  if (ast.kind === 'compound' && Array.isArray(ast.simples)) {
    return [{ kind: 'complex', parts: [ast], combinators: [], specificity: ast.specificity }];
  }
  return null;
}

function resolveAstForMatch(astOrText) {
  if (typeof astOrText === 'string') return parseCached(astOrText);
  return astOrText;
}

function complexMatchSpec(complex) {
  const s = complex && Array.isArray(complex.specificity) ? complex.specificity : null;
  if (!s) return [0, 0, 0];
  return [specComponent(s[0]), specComponent(s[1]), specComponent(s[2])];
}

// Shared zero specificity for non-matching results (callers never mutate it;
// matched results still receive a fresh triple).
const EMPTY_SPEC = Object.freeze([0, 0, 0]);

function compareSpecValues(a, b) {
  for (let i = 0; i < 3; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Match against an AST (or selector string) and report the highest specificity
 * among the complex selectors that matched. Used by the resolver for cascade
 * specificity. Complex selectors carrying a pseudo-element are skipped: they
 * target the pseudo-element, not the element itself. Never throws: malformed
 * selectors or ASTs fail closed to `{ matched: false, specificity: [0,0,0] }`.
 *
 * @param {object|string} ast
 * @param {object} vnode
 * @param {*} [pseudoStates]
 * @returns {{matched: boolean, specificity: number[]}}
 */
export function matchSelector(ast, vnode, pseudoStates = null) {
  try {
    const complexes = toComplexList(resolveAstForMatch(ast));
    if (!complexes) return { matched: false, specificity: EMPTY_SPEC };
    let best = null;
    for (let i = 0; i < complexes.length; i++) {
      const complex = complexes[i];
      if (!complex || typeof complex !== 'object' || complex.pseudoElement) continue;
      if (!matchComplex(complex, vnode, pseudoStates)) continue;
      if (best === null) {
        best = complexMatchSpec(complex);
      } else {
        const spec = complexMatchSpec(complex);
        if (compareSpecValues(spec, best) > 0) best = spec;
      }
    }
    return best === null ? { matched: false, specificity: EMPTY_SPEC } : { matched: true, specificity: best };
  } catch {
    return { matched: false, specificity: EMPTY_SPEC };
  }
}

/**
 * Match pseudo-element selectors against their originating element. Complex
 * selectors whose pseudo-element equals the normalized `pseudoElement` are
 * tested; the pseudo-element marker itself matches the origin element.
 * Never throws on malformed selectors or arguments.
 *
 * @param {object|string} ast
 * @param {object} vnode originating element
 * @param {string} pseudoElement e.g. '::before', ':after', 'before', '::placeholder'
 * @param {*} [pseudoStates]
 * @returns {{matched: boolean, specificity: number[]}}
 */
export function matchPseudoElementSelector(ast, vnode, pseudoElement, pseudoStates = null) {
  try {
    const wanted = normalizePseudoElement(pseudoElement);
    if (wanted === null) return { matched: false, specificity: EMPTY_SPEC };
    const complexes = toComplexList(resolveAstForMatch(ast));
    if (!complexes) return { matched: false, specificity: EMPTY_SPEC };
    let best = null;
    for (let i = 0; i < complexes.length; i++) {
      const complex = complexes[i];
      if (!complex || typeof complex !== 'object' || complex.pseudoElement !== wanted) continue;
      if (!matchComplex(complex, vnode, pseudoStates, 0)) continue;
      if (best === null) {
        best = complexMatchSpec(complex);
      } else {
        const spec = complexMatchSpec(complex);
        if (compareSpecValues(spec, best) > 0) best = spec;
      }
    }
    return best === null ? { matched: false, specificity: EMPTY_SPEC } : { matched: true, specificity: best };
  } catch {
    return { matched: false, specificity: EMPTY_SPEC };
  }
}

/**
 * Boolean matcher for a parsed AST or selector string. Never throws.
 * @param {object|string} ast
 * @param {object} vnode
 * @param {*} [pseudoStates]
 * @returns {boolean}
 */
export function matchSelectorAst(ast, vnode, pseudoStates = null) {
  return matchSelector(ast, vnode, pseudoStates).matched;
}

/**
 * Allocation-free boolean counterpart of `matchSelector` for cascade callers
 * that already know the rule specificity: matches any pseudo-element-free
 * complex selector in the list without materializing specificity arrays.
 * Never throws; malformed selectors/ASTs fail closed to false.
 * @param {object|string} ast
 * @param {object} vnode
 * @param {*} [pseudoStates]
 * @returns {boolean}
 */
export function matchSelectorBoolean(ast, vnode, pseudoStates = null) {
  try {
    const complexes = toComplexList(resolveAstForMatch(ast));
    if (!complexes) return false;
    for (let i = 0; i < complexes.length; i++) {
      const complex = complexes[i];
      if (!complex || typeof complex !== 'object' || complex.pseudoElement) continue;
      if (matchComplex(complex, vnode, pseudoStates)) return true;
    }
    return false;
  } catch {
    return false;
  }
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
 * Convenience matcher accepting a selector string or parsed AST. Never throws
 * on malformed selector strings or hostile input: returns `false`.
 * @param {object} vnode
 * @param {string|object} astOrText
 * @param {*} [pseudoStates]
 * @returns {boolean}
 */
export function matches(vnode, astOrText, pseudoStates = null) {
  try {
    const ast = typeof astOrText === 'string' ? parseCached(astOrText) : astOrText;
    return matchSelectorAst(ast, vnode, pseudoStates);
  } catch {
    return false;
  }
}
