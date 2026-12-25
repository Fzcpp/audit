const MAX_SELECTOR_DEPTH = 32;

const COMBINATORS = new Set([' ', '>', '+', '~']);
const ATTRIBUTE_OPS = new Set(['=', '~=', '|=', '^=', '$=', '*=', '!=', '!~']);
const LEGACY_PSEUDO_ELEMENTS = new Set(['before', 'after', 'first-line', 'first-letter']);
const SUPPORTED_SELECTOR_LIST_PSEUDOS = new Set(['is', 'where', 'not']);
const SUPPORTED_NTH_PSEUDOS = new Set(['nth-child', 'nth-last-child']);

export class SelectorSyntaxError extends Error {
  constructor(message, offset = -1) {
    super(offset >= 0 ? `${message} (at offset ${offset})` : message);
    this.name = 'SelectorSyntaxError';
    this.syntax = true;
    this.unsupported = false;
    if (offset >= 0) this.offset = offset;
  }
}

export function categorizeUnsupportedFeature(feature) {
  if (!feature) return 'unsupported';
  const f = String(feature);
  if (f === 'has' || f === 'lang' || f === 'dir') return f;
  if (f.startsWith('pseudo-element') || f === 'functional-pseudo-element') return 'pseudo-element';
  if (f.startsWith('pseudo:')) return 'pseudo-class';
  if (f.startsWith('nth-') || f.startsWith('nth:')) return 'structural-pseudo';
  if (f.startsWith('namespace')) return 'namespace';
  if (f.includes('combinator')) return 'combinator';
  if (f === 'syntax') return 'syntax';
  if (f === 'pseudo-class' || f === 'of-type') return f;
  return f;
}

export class SelectorUnsupportedError extends Error {
  constructor(message, feature = null, category = null) {
    super(message);
    this.name = 'SelectorUnsupportedError';
    this.syntax = false;
    this.unsupported = true;
    if (feature !== null) this.feature = feature;
    this.category = category || categorizeUnsupportedFeature(feature);
  }
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r' || ch === '\f';
}

function isHexDigit(ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStartChar(ch) {
  if (!ch) return false;
  if (ch === '_' || ch === '\\') return true;
  if (ch >= 'a' && ch <= 'z') return true;
  if (ch >= 'A' && ch <= 'Z') return true;
  return ch.charCodeAt(0) >= 0x80;
}

function isIdentChar(ch) {
  return isIdentStartChar(ch) || isDigit(ch) || ch === '-';
}

function stripComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      out += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < text.length) {
        const c = text[i];
        out += c;
        i += 1;
        if (c === '\\' && i < text.length) {
          out += text[i];
          i += 1;
        } else if (c === quote) {
          break;
        } else if (c === '\n') {
          throw new SelectorSyntaxError('Unescaped newline inside string literal', i - 1);
        }
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) throw new SelectorSyntaxError('Unterminated CSS comment', i);
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function unescapeCss(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    if (i + 1 >= raw.length) {
      throw new SelectorSyntaxError('Dangling escape at end of identifier/value', i);
    }
    let j = i + 1;
    if (isHexDigit(raw[j])) {
      let hex = '';
      while (j < raw.length && hex.length < 6 && isHexDigit(raw[j])) {
        hex += raw[j];
        j += 1;
      }
      if (j < raw.length && isWhitespace(raw[j])) j += 1;
      const codePoint = parseInt(hex, 16);
      if (codePoint === 0 || codePoint > 0x10ffff) out += '\uFFFD';
      else out += String.fromCodePoint(codePoint);
      i = j;
    } else if (raw[j] === '\n' || raw[j] === '\r' || raw[j] === '\f') {
      i = j + 1;
    } else {
      out += raw[j];
      i = j + 1;
    }
  }
  return out;
}

function readString(text, start) {
  const quote = text[start];
  let raw = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) throw new SelectorSyntaxError('Dangling escape in string', i);
      if (text[i + 1] === '\n') {
        i += 2;
        continue;
      }
      raw += ch + text[i + 1];
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value: unescapeCss(raw), next: i + 1 };
    }
    if (ch === '\n') throw new SelectorSyntaxError('Newline inside string literal', i);
    raw += ch;
    i += 1;
  }
  throw new SelectorSyntaxError('Unterminated string literal', start);
}

function assertValidIdentStart(text, start) {
  if (text[start] === '\\') return;
  let p = start;
  if (text[p] === '-') {
    if (text[p + 1] === '-') return;
    p += 1;
    if (text[p] === '\\') return;
  }
  const ch = text[p];
  if (ch >= '0' && ch <= '9') {
    throw new SelectorSyntaxError('Identifier cannot start with a digit; escape it (e.g. \\3x)', start);
  }
  if (!ch || !(isIdentStartChar(ch) || ch === '-')) {
    throw new SelectorSyntaxError('Expected identifier', start);
  }
}

function readIdent(text, start) {
  assertValidIdentStart(text, start);
  let raw = '';
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) throw new SelectorSyntaxError('Dangling escape in identifier', i);
      raw += ch;
      i += 1;
      if (isHexDigit(text[i])) {
        let hexCount = 0;
        while (i < text.length && hexCount < 6 && isHexDigit(text[i])) {
          raw += text[i];
          i += 1;
          hexCount += 1;
        }
        if (i < text.length && isWhitespace(text[i])) {
          raw += text[i];
          i += 1;
        }
      } else {
        raw += text[i];
        i += 1;
      }
      continue;
    }
    if (!isIdentChar(ch)) break;
    raw += ch;
    i += 1;
  }
  if (!raw) throw new SelectorSyntaxError('Expected identifier', start);
  return { value: unescapeCss(raw), next: i };
}

function findMatchingParen(text, openIndex) {
  let depth = 1;
  let i = openIndex + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readString(text, i).next;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new SelectorSyntaxError('Unclosed parenthesis in pseudo selector', openIndex);
}

function findMatchingBracket(text, openIndex) {
  let i = openIndex + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readString(text, i).next;
      continue;
    }
    if (ch === ']') return i;
    if (ch === '[') throw new SelectorSyntaxError('Nested "[" inside attribute selector', i);
    i += 1;
  }
  throw new SelectorSyntaxError('Unclosed attribute selector "["', openIndex);
}

function parseAttribute(inner, offset) {
  const s = inner;
  let i = 0;
  while (i < s.length && isWhitespace(s[i])) i += 1;
  if (i >= s.length) throw new SelectorSyntaxError('Empty attribute selector', offset);

  let name;
  if (s[i] === '*') {
    throw new SelectorUnsupportedError('Namespace-qualified attribute selectors [*|...] are unsupported', 'namespace-attribute');
  }
  const id = readIdent(s, i);
  name = id.value.toLowerCase();
  i = id.next;
  if (s[i] === '|' && s[i + 1] !== '=') {
    throw new SelectorUnsupportedError('Namespace-qualified attribute selectors are unsupported', 'namespace-attribute');
  }

  while (i < s.length && isWhitespace(s[i])) i += 1;
  if (i >= s.length) {
    return { name, op: null, value: null };
  }

  let op = null;
  const two = s.slice(i, i + 2);
  if (ATTRIBUTE_OPS.has(two)) {
    op = two;
    i += 2;
  } else if (s[i] === '=') {
    op = '=';
    i += 1;
  } else {
    throw new SelectorSyntaxError(`Invalid attribute operator near '${s.slice(i, i + 4)}'`, offset + i);
  }

  while (i < s.length && isWhitespace(s[i])) i += 1;
  if (i >= s.length) throw new SelectorSyntaxError(`Missing value for attribute operator '${op}'`, offset + i);

  let value;
  if (s[i] === '"' || s[i] === "'") {
    const str = readString(s, i);
    value = str.value;
    i = str.next;
  } else {
    const start = i;
    while (i < s.length && !isWhitespace(s[i]) && s[i] !== ']' && s[i] !== '[') {
      if (s[i] === '\\' && i + 1 < s.length) i += 2;
      else i += 1;
    }
    if (i === start) throw new SelectorSyntaxError('Invalid attribute value', offset + start);
    value = unescapeCss(s.slice(start, i));
  }

  while (i < s.length && isWhitespace(s[i])) i += 1;
  let caseInsensitive = false;
  if (i < s.length) {
    const flag = s[i];
    if ((flag === 'i' || flag === 'I') && (i + 1 >= s.length || isWhitespace(s[i + 1]))) {
      caseInsensitive = true;
      i += 1;
    } else if ((flag === 's' || flag === 'S') && (i + 1 >= s.length || isWhitespace(s[i + 1]))) {
      i += 1;
    } else {
      throw new SelectorSyntaxError(`Unexpected token in attribute selector near '${s.slice(i)}'`, offset + i);
    }
    while (i < s.length && isWhitespace(s[i])) i += 1;
  }
  if (i !== s.length) throw new SelectorSyntaxError(`Unexpected trailing text in attribute selector '${s.slice(i)}'`, offset + i);

  const attr = { name, op, value };
  if (caseInsensitive) {
    Object.defineProperty(attr, 'caseInsensitive', { value: true, enumerable: false });
  }
  return attr;
}

export function parseAnPlusB(rawArg) {
  const text = String(rawArg == null ? '' : rawArg).replace(/\s+/g, '').toLowerCase();
  if (!text) throw new SelectorSyntaxError('Empty An+B argument in nth pseudo-class');
  if (/\bof\b/.test(String(rawArg).toLowerCase())) {
    throw new SelectorUnsupportedError(':nth-child/:nth-last-child "of <selector>" syntax is unsupported', 'structural-pseudo', 'structural-pseudo');
  }
  if (text === 'odd') return { a: 2, b: 1 };
  if (text === 'even') return { a: 2, b: 0 };
  const intMatch = /^([+-]?\d+)$/.exec(text);
  if (intMatch) return { a: 0, b: parseInt(intMatch[1], 10) };
  const anbMatch = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
  if (!anbMatch) throw new SelectorSyntaxError(`Invalid An+B expression '${rawArg}'`);
  const aRaw = anbMatch[1];
  const a = aRaw === '' || aRaw === '+' ? 1 : aRaw === '-' ? -1 : parseInt(aRaw, 10);
  const b = anbMatch[2] ? parseInt(anbMatch[2], 10) : 0;
  return { a, b };
}

function matchNthAnB(a, b, position) {
  if (!Number.isInteger(position) || position <= 0) return false;
  if (a === 0) return position === b;
  const delta = position - b;
  if (a > 0) return delta >= 0 && delta % a === 0;
  return delta <= 0 && delta % a === 0;
}

export { matchNthAnB };

function parsePseudo(text, colonIndex, depth) {
  let i = colonIndex;
  let colons = 1;
  i += 1;
  if (text[i] === ':') {
    colons = 2;
    i += 1;
  }
  if (!isIdentStartChar(text[i]) && !(text[i] === '-' && isIdentStartChar(text[i + 1]))) {
    throw new SelectorSyntaxError('Expected pseudo-class or pseudo-element name after ":"', colonIndex);
  }
  const id = readIdent(text, i);
  const name = id.value.toLowerCase();
  i = id.next;
  let arg = null;
  let argRawStart = -1;
  let argRawEnd = -1;
  if (text[i] === '(') {
    argRawStart = i + 1;
    const close = findMatchingParen(text, i);
    argRawEnd = close;
    arg = text.slice(argRawStart, argRawEnd).trim();
    i = close + 1;
  }

  if (colons === 2 || LEGACY_PSEUDO_ELEMENTS.has(name)) {
    if (arg !== null) {
      throw new SelectorUnsupportedError(`Functional pseudo-element '::${name}(...)' is unsupported`, 'functional-pseudo-element');
    }
    return { kind: 'pseudoElement', name, next: i };
  }

  if (arg !== null) {
    if (SUPPORTED_SELECTOR_LIST_PSEUDOS.has(name)) {
      if (!arg) throw new SelectorSyntaxError(`:${name}() requires a non-empty selector list`, colonIndex);
      if (depth + 1 > MAX_SELECTOR_DEPTH) {
        throw new SelectorUnsupportedError(`Selector nesting exceeds maximum depth ${MAX_SELECTOR_DEPTH}`, 'nesting-depth');
      }
      const subAst = parseSelectorInternal(arg, depth + 1);
      const pseudo = { name, arg };
      Object.defineProperty(pseudo, 'selectors', { value: subAst.selectors, enumerable: false });
      return { kind: 'pseudoClass', pseudo, next: i };
    }
    if (SUPPORTED_NTH_PSEUDOS.has(name)) {
      parseAnPlusB(arg);
      return { kind: 'pseudoClass', pseudo: { name, arg }, next: i };
    }
    const category = name === 'has' ? 'has'
      : (name.startsWith('nth-') ? 'structural-pseudo' : 'pseudo-class');
    throw new SelectorUnsupportedError(`Unsupported functional pseudo-class ':${name}(${arg})'`, name === 'has' ? 'has' : `pseudo:${name}`, category);
  }

  if (name === 'not' || name === 'is' || name === 'where' || name === 'nth-child' || name === 'nth-last-child') {
    throw new SelectorSyntaxError(`Pseudo-class ':${name}' requires parentheses`, colonIndex);
  }
  if (name === 'has') {
    throw new SelectorUnsupportedError("':has' without parentheses is invalid and unsupported", 'has');
  }

  return { kind: 'pseudoClass', pseudo: { name, arg: null }, next: i };
}

function skipWhitespace(text, i) {
  while (i < text.length && isWhitespace(text[i])) i += 1;
  return i;
}

function makeEmptyCompound() {
  return { tag: null, id: null, classes: [], attributes: [], pseudoClasses: [], pseudoElements: [] };
}

function isCompoundEmpty(c) {
  return c.tag === null
    && c.id === null
    && c.classes.length === 0
    && c.attributes.length === 0
    && c.pseudoClasses.length === 0
    && c.pseudoElements.length === 0;
}

function parseCompoundAt(text, start, depth) {
  const comp = makeEmptyCompound();
  let i = start;
  let sawAny = false;
  let sawPseudoElement = false;

  if (text[i] === '*') {
    comp.tag = '*';
    i += 1;
    sawAny = true;
    if (text[i] === '|') {
      throw new SelectorUnsupportedError('Namespace selectors (*|tag) are unsupported', 'namespace-tag');
    }
  } else if (isIdentStartChar(text[i]) || (text[i] === '-' && isIdentStartChar(text[i + 1]))) {
    const id = readIdent(text, i);
    comp.tag = id.value;
    i = id.next;
    sawAny = true;
    if (text[i] === '|' && text[i + 1] !== '=') {
      throw new SelectorUnsupportedError('Namespace selectors (ns|tag) are unsupported', 'namespace-tag');
    }
  }

  while (i < text.length) {
    const ch = text[i];
    if (ch === '.') {
      if (sawPseudoElement) throw new SelectorSyntaxError('Class selector cannot follow pseudo-element', i);
      const id = readIdent(text, i + 1);
      comp.classes.push(id.value);
      i = id.next;
      sawAny = true;
      continue;
    }
    if (ch === '#') {
      if (sawPseudoElement) throw new SelectorSyntaxError('ID selector cannot follow pseudo-element', i);
      const id = readIdent(text, i + 1);
      if (comp.id === null) comp.id = id.value;
      else comp.attributes.push({ name: 'id', op: '=', value: id.value });
      i = id.next;
      sawAny = true;
      continue;
    }
    if (ch === '[') {
      if (sawPseudoElement) throw new SelectorSyntaxError('Attribute selector cannot follow pseudo-element', i);
      const end = findMatchingBracket(text, i);
      comp.attributes.push(parseAttribute(text.slice(i + 1, end), i));
      i = end + 1;
      sawAny = true;
      continue;
    }
    if (ch === ':') {
      const p = parsePseudo(text, i, depth);
      if (p.kind === 'pseudoElement') {
        if (sawPseudoElement || comp.pseudoElements.length > 0) {
          throw new SelectorSyntaxError('Multiple pseudo-elements in one compound selector are unsupported syntax', i);
        }
        comp.pseudoElements.push(p.name);
        sawPseudoElement = true;
      } else {
        if (sawPseudoElement) {
          throw new SelectorUnsupportedError(
            `Pseudo-class ':${p.pseudo.name}' after pseudo-element '::${comp.pseudoElements[0]}' cannot be evaluated as a host condition (unsupported pseudo-element state semantics)`,
            'pseudo-element-pseudo-class',
          );
        }
        comp.pseudoClasses.push(p.pseudo);
      }
      i = p.next;
      sawAny = true;
      continue;
    }
    break;
  }

  if (!sawAny || isCompoundEmpty(comp)) {
    throw new SelectorSyntaxError('Expected compound selector', start);
  }
  return { compound: comp, next: i };
}

function parseComplexSelector(text, depth) {
  const chain = [];
  let i = 0;
  i = skipWhitespace(text, i);
  if (i >= text.length) throw new SelectorSyntaxError('Empty selector in selector list', 0);

  while (i < text.length) {
    if (text[i] === '>' || text[i] === '+' || text[i] === '~') {
      throw new SelectorSyntaxError(`Unexpected leading combinator '${text[i]}'`, i);
    }
    if (text[i] === '|' && text[i + 1] === '|') {
      throw new SelectorUnsupportedError('Column combinator "||" is unsupported', 'column-combinator');
    }

    const { compound, next } = parseCompoundAt(text, i, depth);
    chain.push(compound);
    i = next;

    const afterCompound = i;
    const wsEnd = skipWhitespace(text, i);
    i = wsEnd;
    if (i >= text.length) break;

    let combinator = null;
    const c = text[i];
    if (c === '>' || c === '+' || c === '~') {
      combinator = c;
      i += 1;
      i = skipWhitespace(text, i);
    } else if (c === '|' && text[i + 1] === '|') {
      throw new SelectorUnsupportedError('Column combinator "||" is unsupported', 'column-combinator');
    } else if (wsEnd > afterCompound) {
      combinator = ' ';
    } else {
      throw new SelectorSyntaxError(`Unexpected character '${c}' in selector`, i);
    }

    if (i >= text.length) {
      throw new SelectorSyntaxError(`Trailing combinator '${combinator}' with missing right-hand selector`, i - 1);
    }
    if (text[i] === '>' || text[i] === '+' || text[i] === '~') {
      throw new SelectorSyntaxError(`Adjacent combinators '${combinator}' and '${text[i]}'`, i);
    }
    chain.push(combinator);
  }

  for (let idx = 0; idx < chain.length - 2; idx += 2) {
    if (chain[idx].pseudoElements.length > 0) {
      throw new SelectorSyntaxError('Pseudo-element must appear on the rightmost (subject) compound selector', idx);
    }
  }

  return chain;
}

function splitTopLevelCommaList(text, depth) {
  const parts = [];
  let start = 0;
  let i = 0;
  let paren = 0;
  let bracket = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = readString(text, i).next;
      continue;
    }
    if (ch === '[') bracket += 1;
    else if (ch === ']') {
      bracket -= 1;
      if (bracket < 0) throw new SelectorSyntaxError('Unmatched "]" in selector list', i);
    } else if (bracket === 0 && ch === '(') paren += 1;
    else if (bracket === 0 && ch === ')') {
      paren -= 1;
      if (paren < 0) throw new SelectorSyntaxError('Unmatched ")" in selector list', i);
    } else if (ch === ',' && paren === 0 && bracket === 0) {
      parts.push({ text: text.slice(start, i), offset: start });
      start = i + 1;
    }
    i += 1;
  }
  if (paren !== 0) throw new SelectorSyntaxError('Unbalanced parentheses in selector list', text.length);
  if (bracket !== 0) throw new SelectorSyntaxError('Unbalanced brackets in selector list', text.length);
  parts.push({ text: text.slice(start), offset: start });
  for (const p of parts) {
    if (!p.text.trim()) {
      throw new SelectorSyntaxError('Empty selector branch in comma-separated selector list', p.offset);
    }
  }
  return parts;
}

function parseSelectorInternal(selectorText, depth) {
  const normalized = String(selectorText == null ? '' : selectorText).replace(/\r\n?/g, '\n');
  const clean = stripComments(normalized);
  const parts = splitTopLevelCommaList(clean, depth);
  const selectors = parts.map((p) => parseComplexSelector(p.text, depth));
  return { selectors };
}

export function parseSelector(selectorText, options = {}) {
  const depth = Number.isInteger(options && options.depth) ? options.depth : 0;
  if (depth > MAX_SELECTOR_DEPTH) {
    throw new SelectorUnsupportedError(`Selector nesting exceeds maximum depth ${MAX_SELECTOR_DEPTH}`, 'nesting-depth');
  }
  return parseSelectorInternal(selectorText, depth);
}

export { COMBINATORS };

export function splitSelectorListText(selectorText) {
  const clean = stripComments(String(selectorText == null ? '' : selectorText).replace(/\r\n?/g, '\n'));
  return splitTopLevelCommaList(clean, 0).map((part) => part.text.trim());
}
