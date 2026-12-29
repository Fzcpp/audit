/**
 * 离线选择器编译与声明值归一化前端（AIR1 STYLE_RULES 段的数据来源）。
 *
 * 纯 JS 模块：零 node: 导入、零外部依赖、零 DOM 全局引用，浏览器与 Node 均可直接导入。
 * 导出：
 *   - SelectorCompileError：带 position 的选择器解析错误
 *   - parseSelectorText / computeSpecificity / serializeSelectorAst / compileSelector
 *   - normalizeMediaQuery / normalizeDeclaration
 */

export class SelectorCompileError extends Error {
  constructor(message, position = 0, selectorText = '') {
    super(`${message} at position ${position}`);
    this.name = 'SelectorCompileError';
    this.reason = message;
    this.position = position;
    this.selectorText = selectorText;
  }
}

const SIMPLE_PSEUDO_CLASSES = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'disabled', 'enabled', 'checked', 'indeterminate',
  'first-child', 'last-child', 'only-child', 'first-of-type', 'last-of-type', 'only-of-type',
  'empty', 'root', 'link', 'visited', 'target', 'required', 'optional',
  'read-only', 'read-write', 'valid', 'invalid', 'in-range', 'out-of-range',
  'placeholder-shown', 'default',
]);

const FUNCTIONAL_PSEUDO_CLASSES = new Set([
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type', 'not', 'is', 'where', 'has', 'lang', 'dir',
]);

const ATTR_OPERATORS = ['~=', '|=', '^=', '$=', '*=', '='];

function isIdentStartChar(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  const cp = ch.codePointAt(0);
  return cp === 0x2d || cp === 0x5f || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp >= 0xa0;
}

function isIdentChar(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  const cp = ch.codePointAt(0);
  return cp === 0x2d || cp === 0x5f || (cp >= 0x30 && cp <= 0x39)
    || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp >= 0xa0;
}

function isHexDigit(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  const cp = ch.charCodeAt(0);
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66);
}

function isIdentStartCodePoint(cp) {
  return cp >= 0x80 || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || cp === 0x5f;
}

function isIdentCodePoint(cp) {
  return isIdentStartCodePoint(cp) || (cp >= 0x30 && cp <= 0x39) || cp === 0x2d;
}

// Decode one CSS escape at index (text[index] === '\\') per CSS Syntax:
// hex escape (1-6 hex digits + optional single whitespace terminator, CRLF
// counts as one) or single-character escape. Returns { value, next } where
// value is the decoded string (U+FFFD for EOF/NUL/surrogate/out-of-range).
function decodeEscapeAt(text, index) {
  let i = index + 1;
  if (i >= text.length) return { value: '\uFFFD', next: i };
  const ch = text[i];
  if (isHexDigit(ch)) {
    let hex = '';
    while (i < text.length && hex.length < 6 && isHexDigit(text[i])) {
      hex += text[i];
      i++;
    }
    if (i < text.length && isWhitespace(text[i])) {
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else i += 1;
    }
    let cp = parseInt(hex, 16);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
    return { value: String.fromCodePoint(cp), next: i };
  }
  if (ch === '\n' || ch === '\r' || ch === '\f') {
    return { value: '\uFFFD', next: i };
  }
  const cp = text.codePointAt(i);
  return { value: String.fromCodePoint(cp), next: i + (cp > 0xffff ? 2 : 1) };
}

// Decode the raw inner text of a quoted CSS string (attribute values,
// :lang()/:dir() strings, declaration string values) per CSS Syntax:
// hex escapes become their code point, other escapes yield the escaped
// character itself, and a backslash-newline is a line continuation that
// disappears entirely.
function decodeCssStringContent(rawInner) {
  const text = String(rawInner == null ? '' : rawInner);
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '\\') {
      out += text[i];
      i++;
      continue;
    }
    const next = text[i + 1];
    if (next === '\n' || next === '\f') {
      i += 2;
      continue;
    }
    if (next === '\r') {
      i += text[i + 2] === '\n' ? 3 : 2;
      continue;
    }
    if (next === undefined) {
      out += '\uFFFD';
      i++;
      continue;
    }
    const decoded = decodeEscapeAt(text, i);
    out += decoded.value;
    i = decoded.next;
  }
  return out;
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function collapseWhitespace(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ');
}

function splitTopLevelWithOffsets(text, delimiter) {
  const segments = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(' || ch === '[') {
      depth++;
    } else if (ch === ')' || ch === ']') {
      if (depth > 0) depth--;
    } else if (ch === delimiter && depth === 0) {
      segments.push({ start, end: i });
      start = i + 1;
    }
  }
  segments.push({ start, end: text.length });
  return segments;
}

class SelectorParser {
  constructor(text, baseOffset = 0, fullText = text, options = {}) {
    this.text = text;
    this.pos = 0;
    this.baseOffset = baseOffset;
    this.fullText = fullText;
    this.insideNot = Boolean(options.insideNot);
    this.relationalHas = Boolean(options.relationalHas);
    this.depth = typeof options.depth === 'number' ? options.depth : 0;
  }

  fail(message, at = this.pos) {
    throw new SelectorCompileError(message, this.baseOffset + at, this.fullText);
  }

  eof() {
    return this.pos >= this.text.length;
  }

  peek(offset = 0) {
    return this.text[this.pos + offset];
  }

  skipWs() {
    let consumed = false;
    while (!this.eof() && isWhitespace(this.peek())) {
      this.pos++;
      consumed = true;
    }
    return consumed;
  }

  readIdent(label) {
    if (this.eof()) this.fail(`expected ${label}`);
    return this.readIdentDecoded(label);
  }

  // Read a CSS identifier, decoding backslash escapes into the resulting
  // name (matching browser attribute/class semantics). Grammar (CSS Syntax
  // ident-start / ident): an identifier may start with '-', '--', a name
  // start code point, a non-ASCII code point, or an escape; subsequent
  // code points additionally allow digits. An escape may not decode to a
  // newline (that is not a valid identifier escape).
  readIdentDecoded(label) {
    let name = '';
    let count = 0;
    for (;;) {
      if (this.eof()) break;
      const ch = this.peek();
      if (ch === '\\') {
        const at = this.pos;
        const decoded = decodeEscapeAt(this.text, this.pos);
        if (decoded.value === '\uFFFD' && (this.text[this.pos + 1] === '\n'
          || this.text[this.pos + 1] === '\r' || this.text[this.pos + 1] === '\f')) {
          this.fail(`expected ${label}`, at);
        }
        const cp = decoded.value.codePointAt(0);
        // Per CSS Syntax "would start an identifier", an escape always
        // begins a valid identifier regardless of the decoded code point
        // (.\: , .\&a, .-\31 a, .\31 23 are all valid); the escape can
        // also follow a leading '-' even when it decodes to a digit.
        // Only an escape decoding to the terminating newline is invalid
        // (rejected above), and the lone '-' name is rejected below.
        if (count === 1 && name === '-' && decoded.value === '\uFFFD') {
          this.fail(`expected ${label}`);
        }
        name += decoded.value;
        this.pos = decoded.next;
        count++;
        continue;
      }
      if (count > 0 && isIdentChar(ch)) {
        name += ch;
        this.pos++;
        count++;
        continue;
      }
      if (count === 0 && isIdentStartChar(ch)) {
        name += ch;
        this.pos++;
        count++;
        continue;
      }
      break;
    }
    if (count === 0) this.fail(`expected ${label}`);
    if (name === '-') this.fail(`expected ${label}`);
    return name;
  }

  // Optional leading anchor for :has() arguments: a relative selector may
  // start with an explicit combinator ('>', '+', '~') or carry an implicit
  // descendant anchor. Returns the anchor combinator value or null.
  parseHasAnchor() {
    const ch = this.peek();
    if (ch === '>' || ch === '+' || ch === '~') {
      this.pos++;
      this.skipWs();
      if (this.eof() || this.peek() === ',' || this.peek() === ')'
        || this.peek() === '>' || this.peek() === '+' || this.peek() === '~') {
        this.fail(`expected selector after combinator "${ch}"`, this.pos - 1);
      }
      return ch;
    }
    return null;
  }

  parseComplexSelector(allowCombinators) {
    const compounds = [this.parseCompoundSelector()];
    const combinators = [];
    for (;;) {
      const hadWs = this.skipWs();
      if (this.eof()) break;
      const ch = this.peek();
      if (ch === ',') break;
      if (ch === '>' || ch === '+' || ch === '~') {
        if (!allowCombinators) this.fail(`combinator "${ch}" is not allowed here`);
        const at = this.pos;
        this.pos++;
        this.skipWs();
        if (this.eof() || this.peek() === ',' || this.peek() === '>' || this.peek() === '+' || this.peek() === '~' || this.peek() === ')') {
          this.fail(`expected selector after combinator "${ch}"`, at);
        }
        combinators.push({ type: 'combinator', value: ch });
        compounds.push(this.parseCompoundSelector());
        continue;
      }
      if (hadWs) {
        if (!allowCombinators) this.fail('descendant combinator is not allowed here');
        combinators.push({ type: 'combinator', value: ' ' });
        compounds.push(this.parseCompoundSelector());
        continue;
      }
      this.fail(`unexpected character "${ch}"`);
    }
    return { type: 'complexSelector', compounds, combinators };
  }

  // Optional namespace prefix at compound start: '*|', 'ns|', or '|'
  // (empty prefix = no namespace). Returns '' (no namespace), '*', or a
  // decoded prefix name; null when no namespace prefix is present.
  tryParseNamespacePrefix() {
    const ch = this.peek();
    if (ch === '*') {
      if (this.peek(1) === '|') {
        this.pos += 2;
        return '*';
      }
      return null;
    }
    if (ch === '|') {
      // A lone '|' opener must be followed by a type/universal selector;
      // '[lang|="en"]' style namespace lookahead is handled by the caller
      // only when a type/attribute name actually follows the bar.
      this.pos++;
      return '';
    }
    if (ch === '\\' || isIdentStartChar(ch)) {
      const saved = this.pos;
      let name;
      try {
        name = this.readIdentDecoded('namespace prefix');
      } catch (err) {
        this.pos = saved;
        return null;
      }
      if (this.peek() === '|') {
        this.pos++;
        return name;
      }
      this.pos = saved;
      return null;
    }
    return null;
  }

  parseCompoundSelector() {
    const parts = [];
    for (;;) {
      if (this.eof()) break;
      const ch = this.peek();
      if (isWhitespace(ch) || ch === ',' || ch === '>' || ch === '+' || ch === '~' || ch === ')') break;
      if (ch === '*') {
        if (parts.length > 0) this.fail('universal selector must be first in a compound selector');
        const ns = this.tryParseNamespacePrefix();
        if (ns !== null) {
          if (this.peek() === '*') {
            this.pos++;
            parts.push({ type: 'universal', namespace: ns });
          } else if (!this.eof() && (this.peek() === '\\' || isIdentStartChar(this.peek()))) {
            const name = this.readIdent('type selector');
            parts.push({ type: 'type', name: name.toLowerCase(), namespace: ns });
          } else {
            this.fail('expected type or universal selector after namespace prefix');
          }
          continue;
        }
        this.pos++;
        parts.push({ type: 'universal' });
        continue;
      }
      if (ch === '.') {
        this.pos++;
        parts.push({ type: 'class', name: this.readIdent('class name') });
        continue;
      }
      if (ch === '#') {
        this.pos++;
        parts.push({ type: 'id', name: this.readIdent('id name') });
        continue;
      }
      if (ch === '[') {
        parts.push(this.parseAttributeSelector());
        continue;
      }
      if (ch === ':') {
        parts.push(this.parsePseudoSelector());
        continue;
      }
      if (ch === '|' || ch === '\\' || isIdentStartChar(ch)) {
        if (parts.length > 0) this.fail('type selector must be first in a compound selector');
        const ns = this.tryParseNamespacePrefix();
        if (ns !== null) {
          if (this.peek() === '*') {
            this.pos++;
            parts.push({ type: 'universal', namespace: ns });
          } else if (!this.eof() && (this.peek() === '\\' || isIdentStartChar(this.peek()))) {
            const name = this.readIdent('type selector');
            parts.push({ type: 'type', name: name.toLowerCase(), namespace: ns });
          } else {
            this.fail('expected type or universal selector after namespace prefix');
          }
          continue;
        }
        const name = this.readIdent('type selector');
        parts.push({ type: 'type', name: name.toLowerCase() });
        continue;
      }
      this.fail(`unexpected character "${ch}" in selector`);
    }
    if (parts.length === 0) this.fail('expected selector');
    return { type: 'compoundSelector', parts };
  }

  parseAttributeSelector() {
    const openAt = this.pos;
    this.pos++;
    this.skipWs();
    if (this.eof()) this.fail('unterminated attribute selector', openAt);
    let namespace = null;
    {
      const saved = this.pos;
      const ns = this.tryParseNamespacePrefix();
      if (ns !== null && this.peek() === '=') {
        // `name|=` is the attribute operator, not a namespace prefix
        // (e.g. [lang|="en"]); rewind and let the operator parse below win.
        this.pos = saved;
      } else if (ns !== null) {
        namespace = ns;
      } else {
        this.pos = saved;
      }
    }
    const name = this.readIdent('attribute name').toLowerCase();
    this.skipWs();
    if (this.eof()) this.fail('unterminated attribute selector', openAt);
    if (this.peek() === ']') {
      this.pos++;
      const plain = { type: 'attr', name, op: null, value: null, insensitive: false };
      if (namespace !== null) plain.namespace = namespace;
      return plain;
    }
    let op = null;
    for (const candidate of ATTR_OPERATORS) {
      if (this.text.startsWith(candidate, this.pos)) {
        op = candidate;
        break;
      }
    }
    if (!op) this.fail(`unsupported attribute operator near "${this.peek()}"`);
    this.pos += op.length;
    this.skipWs();
    if (this.eof()) this.fail('unterminated attribute selector', openAt);
    let value;
    const quote = this.peek();
    if (quote === '"' || quote === "'") {
      this.pos++;
      let out = '';
      let closed = false;
      while (!this.eof()) {
        const c = this.peek();
        if (c === '\\') {
          if (this.pos + 1 >= this.text.length) this.fail('unterminated escape in attribute value', openAt);
          const decoded = decodeEscapeAt(this.text, this.pos);
          out += decoded.value;
          this.pos = decoded.next;
          continue;
        }
        if (c === quote) {
          this.pos++;
          closed = true;
          break;
        }
        out += c;
        this.pos++;
      }
      if (!closed) this.fail('unterminated attribute value', openAt);
      value = out;
    } else {
      value = this.readIdent('attribute value');
    }
    this.skipWs();
    let insensitive = false;
    if (!this.eof() && this.peek() !== ']') {
      const flag = this.readIdent('attribute selector flag').toLowerCase();
      if (flag === 'i') insensitive = true;
      else if (flag === 's') insensitive = false;
      else this.fail(`unsupported attribute selector flag "${flag}"`);
      this.skipWs();
    }
    if (this.eof() || this.peek() !== ']') this.fail('unterminated attribute selector (missing "]")', openAt);
    this.pos++;
    const node = { type: 'attr', name, op, value, insensitive };
    if (namespace !== null) node.namespace = namespace;
    return node;
  }

  parsePseudoSelector() {
    const colonAt = this.pos;
    this.pos++;
    if (!this.eof() && this.peek() === ':') this.fail('pseudo-elements are not supported', colonAt);
    if (this.eof()) this.fail('expected pseudo-class name', colonAt);
    const name = this.readIdent('pseudo-class name').toLowerCase();
    if (this.eof() || this.peek() !== '(') {
      if (FUNCTIONAL_PSEUDO_CLASSES.has(name)) this.fail(`pseudo-class :${name} requires an argument`, colonAt);
      if (!SIMPLE_PSEUDO_CLASSES.has(name)) this.fail(`unsupported pseudo-class :${name}`, colonAt);
      return { type: 'pseudo', name, arg: null };
    }
    if (!FUNCTIONAL_PSEUDO_CLASSES.has(name)) this.fail(`unsupported functional pseudo-class :${name}()`, colonAt);
    const openAt = this.pos;
    this.pos++;
    const contentStart = this.pos;
    let depth = 1;
    let quote = null;
    while (!this.eof()) {
      const c = this.peek();
      if (quote) {
        if (c === '\\') {
          this.pos += 2;
          continue;
        }
        if (c === quote) quote = null;
        this.pos++;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        this.pos++;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        depth--;
        if (depth === 0) break;
      }
      this.pos++;
    }
    if (this.eof()) this.fail(`unterminated ":${name}("`, openAt);
    const content = this.text.slice(contentStart, this.pos);
    const contentOffset = this.baseOffset + contentStart;
    this.pos++;
    if (name === 'nth-child' || name === 'nth-last-child' || name === 'nth-of-type' || name === 'nth-last-of-type') {
      const arg = parseNthArgument(content, contentOffset, this.fullText, this.depth);
      return { type: 'pseudo', name, arg };
    }
    if (name === 'lang' || name === 'dir') {
      if (!content.trim()) this.fail(`empty :${name}() argument`, contentStart);
      const arg = parseLangDirArgument(content, contentOffset, this.fullText, name);
      return { type: 'pseudo', name, arg };
    }
    if (this.insideNot) this.fail('nested :not() is not supported', colonAt);
    if (name === 'has') {
      if (this.relationalHas) this.fail('nested :has() inside a :has() argument is not supported', colonAt);
      const selectors = parseHasArgument(content, contentOffset, this.fullText, this.depth);
      return { type: 'pseudo', name: 'has', arg: { type: 'relative-selector-list', selectors } };
    }
    if (name === 'is' || name === 'where') {
      const selectors = parseSelectorListArgument(content, contentOffset, this.fullText, `:${name}()`, this.depth);
      return { type: 'pseudo', name, arg: { type: 'complex-selector-list', selectors } };
    }
    const selectors = parseNotArgument(content, contentOffset, this.fullText, this.depth);
    return { type: 'pseudo', name: 'not', arg: { type: 'simple-selector-list', selectors } };
  }
}

function formatAnPlusB(a, b) {
  if (a === 0) return String(b);
  if (a === 2 && b === 1) return 'odd';
  if (a === 2 && b === 0) return 'even';
  const coefficient = a === 1 ? '' : a === -1 ? '-' : String(a);
  const offset = b === 0 ? '' : b > 0 ? `+${b}` : String(b);
  return `${coefficient}n${offset}`;
}

function parseAnPlusB(content, baseOffset, fullText) {
  const trimmed = content.trim().toLowerCase();
  if (!trimmed) throw new SelectorCompileError('empty :nth-child() argument', baseOffset, fullText);
  let a;
  let b;
  if (trimmed === 'odd') {
    a = 2;
    b = 1;
  } else if (trimmed === 'even') {
    a = 2;
    b = 0;
  } else if (/^[+-]?\d+$/.test(trimmed)) {
    a = 0;
    b = parseInt(trimmed, 10);
  } else {
    const match = /^([+-]?\d*)n(?:\s*([+-])\s*(\d+))?$/.exec(trimmed);
    if (!match) throw new SelectorCompileError(`invalid An+B expression "${content.trim()}"`, baseOffset, fullText);
    const coefficient = match[1];
    a = coefficient === '' || coefficient === '+' ? 1 : coefficient === '-' ? -1 : parseInt(coefficient, 10);
    if (match[2]) {
      b = parseInt(match[3], 10);
      if (match[2] === '-') b = -b;
    } else {
      b = 0;
    }
  }
  return { type: 'an-plus-b', a, b, raw: formatAnPlusB(a, b) };
}

const MAX_SELECTOR_NESTING = 32;

function assertNestingDepth(depth, baseOffset, fullText) {
  if (depth > MAX_SELECTOR_NESTING) {
    throw new SelectorCompileError('selector nesting is too deep', baseOffset, fullText);
  }
}

function parseNotArgument(content, baseOffset, fullText, depth = 0) {
  if (!content.trim()) throw new SelectorCompileError('empty :not() argument', baseOffset, fullText);
  const segments = splitTopLevelWithOffsets(content, ',');
  const selectors = [];
  for (const segment of segments) {
    const slice = content.slice(segment.start, segment.end);
    if (!slice.trim()) {
      throw new SelectorCompileError('empty selector inside :not()', baseOffset + segment.start, fullText);
    }
    const sub = new SelectorParser(slice, baseOffset + segment.start, fullText, { insideNot: true, depth: depth + 1 });
    sub.skipWs();
    const compound = sub.parseCompoundSelector();
    sub.skipWs();
    if (!sub.eof()) sub.fail('combinators are not allowed inside :not()');
    selectors.push(compound);
  }
  if (selectors.length === 0) throw new SelectorCompileError('empty :not() argument', baseOffset, fullText);
  return selectors;
}

// Parse a comma-separated complex selector list (the :is()/:where() argument
// grammar, and the `of S` tail of :nth-*()).
function parseSelectorListArgument(content, baseOffset, fullText, label, depth = 0) {
  assertNestingDepth(depth, baseOffset, fullText);
  if (!content.trim()) throw new SelectorCompileError(`empty ${label} argument`, baseOffset, fullText);
  const segments = splitTopLevelWithOffsets(content, ',');
  const selectors = [];
  for (const segment of segments) {
    const slice = content.slice(segment.start, segment.end);
    if (!slice.trim()) {
      throw new SelectorCompileError(`empty selector inside ${label}`, baseOffset + segment.start, fullText);
    }
    const sub = new SelectorParser(slice, baseOffset + segment.start, fullText, { depth: depth + 1 });
    sub.skipWs();
    const complex = sub.parseComplexSelector(true);
    sub.skipWs();
    if (!sub.eof()) sub.fail(`unexpected character inside ${label}`);
    selectors.push(complex);
  }
  return selectors;
}

// Parse the :has() argument: a relative selector list where each entry may
// carry a leading combinator anchor ('>', '+', '~'); a missing anchor means
// an implicit descendant relationship to the :has() subject.
function parseHasArgument(content, baseOffset, fullText, depth = 0) {
  assertNestingDepth(depth, baseOffset, fullText);
  if (!content.trim()) throw new SelectorCompileError('empty :has() argument', baseOffset, fullText);
  const segments = splitTopLevelWithOffsets(content, ',');
  const selectors = [];
  for (const segment of segments) {
    const slice = content.slice(segment.start, segment.end);
    if (!slice.trim()) {
      throw new SelectorCompileError('empty selector inside :has()', baseOffset + segment.start, fullText);
    }
    const sub = new SelectorParser(slice, baseOffset + segment.start, fullText, { depth: depth + 1 });
    sub.relationalHas = true;
    sub.skipWs();
    const anchor = sub.parseHasAnchor();
    const complex = sub.parseComplexSelector(true);
    sub.skipWs();
    if (!sub.eof()) sub.fail('unexpected character inside :has()');
    selectors.push({ anchor: anchor === null ? ' ' : anchor, selector: complex });
  }
  return selectors;
}

// Find the top-level `of` keyword separating An+B from the `of S` selector
// list in :nth-child()/:nth-of-type() arguments. Returns the index of the
// whitespace-delimited keyword, or -1 when absent.
function findNthOfKeyword(content) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') { depth++; continue; }
    if (ch === ')' || ch === ']') { if (depth > 0) depth--; continue; }
    if (depth === 0 && (ch === 'o' || ch === 'O') && content.slice(i, i + 2).toLowerCase() === 'of') {
      const prev = i > 0 ? content[i - 1] : ' ';
      const next = i + 2 < content.length ? content[i + 2] : ' ';
      if (isWhitespace(prev) && isWhitespace(next)) return i;
    }
  }
  return -1;
}

function parseNthArgument(content, baseOffset, fullText, depth = 0) {
  const ofAt = findNthOfKeyword(content);
  if (ofAt === -1) return parseAnPlusB(content, baseOffset, fullText);
  const anPlusB = parseAnPlusB(content.slice(0, ofAt), baseOffset, fullText);
  const listText = content.slice(ofAt + 2);
  const listOffset = baseOffset + ofAt + 2;
  if (!listText.trim()) {
    throw new SelectorCompileError('empty selector list after "of" in :nth-*()', listOffset, fullText);
  }
  const of = parseSelectorListArgument(listText, listOffset, fullText, ':nth-*() of', depth + 1);
  const raw = `${formatAnPlusB(anPlusB.a, anPlusB.b)} of ${serializeSelectorAst({ type: 'selectorList', selectors: of })}`;
  return { type: 'an-plus-b', a: anPlusB.a, b: anPlusB.b, raw, of };
}

function decodeCssIdentifierText(text, baseOffset, fullText, label) {
  const parser = new SelectorParser(text, baseOffset, fullText, {});
  const value = parser.readIdentDecoded(label);
  parser.skipWs();
  if (!parser.eof()) parser.fail(`unexpected trailing characters in ${label}`);
  return value;
}

function parseLangDirArgument(content, baseOffset, fullText, name) {
  const trimmed = content.trim();
  // Leading offset of the first token, for positioned errors.
  const lead = content.length - content.trimStart().length;
  const tokenOffset = baseOffset + lead;
  if (name === 'dir') {
    let value;
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
      const quote = trimmed[0];
      if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) {
        throw new SelectorCompileError('unterminated string in :dir()', tokenOffset, fullText);
      }
      value = decodeCssStringContent(trimmed.slice(1, -1)).toLowerCase();
    } else {
      value = decodeCssIdentifierText(trimmed, tokenOffset, fullText, ':dir() argument').toLowerCase();
    }
    if (value !== 'ltr' && value !== 'rtl') {
      throw new SelectorCompileError(`invalid :dir() argument "${value}" (expected "ltr" or "rtl")`, tokenOffset, fullText);
    }
    return { type: 'dir', value };
  }
  const segments = splitTopLevelWithOffsets(content, ',');
  const languages = [];
  for (const segment of segments) {
    const rawSlice = content.slice(segment.start, segment.end);
    const slice = rawSlice.trim();
    const sliceOffset = baseOffset + segment.start + (rawSlice.length - rawSlice.trimStart().length);
    if (!slice) throw new SelectorCompileError('empty language range inside :lang()', sliceOffset, fullText);
    let value;
    if (slice.startsWith('"') || slice.startsWith("'")) {
      const quote = slice[0];
      if (slice.length < 2 || slice[slice.length - 1] !== quote) {
        throw new SelectorCompileError('unterminated string in :lang()', sliceOffset, fullText);
      }
      value = decodeCssStringContent(slice.slice(1, -1));
    } else {
      value = decodeCssIdentifierText(slice, sliceOffset, fullText, ':lang() argument');
    }
    if (!value) throw new SelectorCompileError('empty language range inside :lang()', sliceOffset, fullText);
    languages.push(value);
  }
  return { type: 'lang-list', languages };
}

/**
 * 解析选择器文本为规范 AST。
 * AST 形状：selectorList -> selectors: complexSelector[]；complexSelector -> compounds + combinators；
 * compoundSelector -> parts（type/universal/id/class/attr/pseudo）。支持:
 *  - 标识符转义解码（十六进制/单字符；class/id/类型/属性名存解码后名）；
 *  - 命名空间前缀（'' 空前缀、'*'、或前缀名，存于 type/universal/attr 的 namespace);
 *  - :is()/:where() 复杂选择器列表、:has() 相对选择器列表（anchor 为首列组合符，
 *    缺省为后代 ' '）、:nth-of-type/:nth-last-of-type 与各 :nth-* 的 `of S` 尾部
 *    (an-plus-b.of)、:lang() 语言范围列表、:dir(ltr/rtl)。
 * 不支持（抛 SelectorCompileError）: 伪元素、:not() 内嵌套与组合符、:has() 内再嵌 :has()。
 * 特异性: :where() 恒零, :is()/:not()/:has() 取参数最大值, :nth-*() 的 `of S` 在伪类自身基础上加上 S 的最大值, :lang()/:dir() 计一伪类。
 */
export function parseSelectorText(selectorText) {
  if (typeof selectorText !== 'string') {
    throw new SelectorCompileError('selector text must be a string', 0, '');
  }
  const parser = new SelectorParser(selectorText, 0, selectorText);
  parser.skipWs();
  if (parser.eof()) throw new SelectorCompileError('empty selector', parser.pos, selectorText);
  const selectors = [];
  for (;;) {
    selectors.push(parser.parseComplexSelector(true));
    parser.skipWs();
    if (parser.eof()) break;
    if (parser.peek() === ',') {
      const commaAt = parser.pos;
      parser.pos++;
      parser.skipWs();
      if (parser.eof()) parser.fail('trailing comma in selector list', commaAt);
      continue;
    }
    parser.fail(`unexpected character "${parser.peek()}"`);
  }
  return { type: 'selectorList', selectors };
}

function addSpecificity(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function compareSpecificity(a, b) {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function maxSpecificity(a, b) {
  return compareSpecificity(a, b) >= 0 ? a : b;
}

function pseudoArgMaxSpecificity(arg) {
  const selectors = arg && Array.isArray(arg.selectors) ? arg.selectors : [];
  let best = [0, 0, 0];
  for (const selector of selectors) {
    const target = selector && selector.selector ? selector.selector : selector;
    best = maxSpecificity(best, computeSpecificity(target));
  }
  return best;
}

/** 计算 [a, b, c] 特异性；selectorList 取各分支最大值，:not()/:is()/:has() 取内部最大值，:where() 恒零，:nth-*() 的 `of S` 额外加上 S 的最大值（Selectors 4）。 */
export function computeSpecificity(ast) {
  if (!ast || typeof ast !== 'object') {
    throw new SelectorCompileError('invalid selector AST', 0, '');
  }
  switch (ast.type) {
    case 'selectorList': {
      const selectors = Array.isArray(ast.selectors) ? ast.selectors : [];
      let best = [0, 0, 0];
      for (const selector of selectors) best = maxSpecificity(best, computeSpecificity(selector));
      return best;
    }
    case 'complexSelector': {
      const compounds = Array.isArray(ast.compounds) ? ast.compounds : [];
      let total = [0, 0, 0];
      for (const compound of compounds) total = addSpecificity(total, computeSpecificity(compound));
      return total;
    }
    case 'compoundSelector': {
      const parts = Array.isArray(ast.parts) ? ast.parts : [];
      let total = [0, 0, 0];
      for (const part of parts) total = addSpecificity(total, computeSpecificity(part));
      return total;
    }
    case 'universal':
      return [0, 0, 0];
    case 'type':
      return [0, 0, 1];
    case 'id':
      return [1, 0, 0];
    case 'class':
    case 'attr':
      return [0, 1, 0];
    case 'pseudo': {
      if (ast.name === 'where') return [0, 0, 0];
      if (ast.name === 'not' || ast.name === 'is' || ast.name === 'has') {
        return pseudoArgMaxSpecificity(ast.arg);
      }
      if (ast.arg && ast.arg.type === 'an-plus-b' && Array.isArray(ast.arg.of)) {
        let best = [0, 0, 0];
        for (const selector of ast.arg.of) best = maxSpecificity(best, computeSpecificity(selector));
        return addSpecificity([0, 1, 0], best);
      }
      return [0, 1, 0];
    }
    default:
      throw new SelectorCompileError(`unknown selector AST node type "${String(ast.type)}"`, 0, '');
  }
}

// Minimal CSS identifier serialization: escape a code point only when it
// would otherwise change tokenization (leading digit, lone '-', or a
// character outside the identifier set). Hex escapes carry a trailing
// space terminator when the next character could extend the escape.
function escapeIdentifier(name) {
  const text = String(name == null ? '' : name);
  let out = '';
  const points = Array.from(text);
  for (let i = 0; i < points.length; i++) {
    const ch = points[i];
    const cp = ch.codePointAt(0);
    const isDigit = cp >= 0x30 && cp <= 0x39;
    const needsHex = (i === 0 && isDigit)
      || (i === 0 && cp === 0x2d && points.length === 1)
      || (i === 1 && cp >= 0x30 && cp <= 0x39 && points[0] === '-')
      || cp < 0x20 || cp === 0x7f;
    if (needsHex) {
      const hex = cp.toString(16);
      const next = points[i + 1];
      const nextExtends = next !== undefined && /[0-9A-Fa-f]/.test(next);
      out += `\\${hex}${nextExtends || isWhitespace(next || ' ') ? ' ' : ''}`;
      continue;
    }
    if (isIdentChar(ch) && !(i === 0 && isDigit)) {
      out += ch;
      continue;
    }
    if (i === 0 && ch === '-' && points.length > 1) {
      out += ch;
      continue;
    }
    out += `\\${ch}`;
  }
  return out;
}

function quoteAttributeValue(value) {
  const text = String(value == null ? '' : value);
  const escaped = text.replace(/\\/g, '\\\\');
  if (!escaped.includes('"')) return `"${escaped}"`;
  if (!escaped.includes("'")) return `'${escaped}'`;
  return `"${escaped.replace(/"/g, '\\"')}"`;
}

/** 将 AST 规范序列化；parseSelectorText(serializeSelectorAst(ast)) 应与原 AST 深度相等。 */
export function serializeSelectorAst(ast) {
  if (!ast || typeof ast !== 'object') {
    throw new SelectorCompileError('invalid selector AST', 0, '');
  }
  switch (ast.type) {
    case 'selectorList': {
      const selectors = Array.isArray(ast.selectors) ? ast.selectors : [];
      return selectors.map((selector) => serializeSelectorAst(selector)).join(', ');
    }
    case 'complexSelector': {
      const compounds = Array.isArray(ast.compounds) ? ast.compounds : [];
      const combinators = Array.isArray(ast.combinators) ? ast.combinators : [];
      let out = serializeSelectorAst(compounds[0]);
      for (let i = 0; i < combinators.length; i++) {
        const combinator = combinators[i];
        const value = typeof combinator === 'string' ? combinator : combinator && combinator.value;
        out += value === ' ' ? ' ' : ` ${value} `;
        out += serializeSelectorAst(compounds[i + 1]);
      }
      return out;
    }
    case 'compoundSelector': {
      const parts = Array.isArray(ast.parts) ? ast.parts : [];
      return parts.map((part) => serializeSelectorAst(part)).join('');
    }
    case 'type':
      return ast.namespace !== undefined && ast.namespace !== null
        ? `${ast.namespace === '*' ? '*' : escapeIdentifier(ast.namespace)}|${escapeIdentifier(ast.name)}`
        : escapeIdentifier(ast.name);
    case 'universal':
      return ast.namespace !== undefined && ast.namespace !== null
        ? `${ast.namespace === '*' ? '*' : escapeIdentifier(ast.namespace)}|*`
        : '*';
    case 'id':
      return `#${escapeIdentifier(ast.name)}`;
    case 'class':
      return `.${escapeIdentifier(ast.name)}`;
    case 'attr': {
      const prefix = ast.namespace !== undefined && ast.namespace !== null
        ? `${ast.namespace === '*' ? '*' : escapeIdentifier(ast.namespace)}|`
        : '';
      let text = `[${prefix}${escapeIdentifier(ast.name)}`;
      if (ast.op) {
        text += `${ast.op}${quoteAttributeValue(ast.value)}`;
        if (ast.insensitive) text += ' i';
      }
      return `${text}]`;
    }
    case 'pseudo': {
      if (!ast.arg) return `:${ast.name}`;
      if (ast.arg.type === 'an-plus-b') {
        return `:${ast.name}(${ast.arg.raw || formatAnPlusB(ast.arg.a, ast.arg.b)})`;
      }
      if (ast.arg.type === 'simple-selector-list' || ast.arg.type === 'complex-selector-list') {
        const selectors = Array.isArray(ast.arg.selectors) ? ast.arg.selectors : [];
        return `:${ast.name}(${selectors.map((selector) => serializeSelectorAst(selector)).join(', ')})`;
      }
      if (ast.arg.type === 'relative-selector-list') {
        const selectors = Array.isArray(ast.arg.selectors) ? ast.arg.selectors : [];
        const parts = selectors.map((entry) => {
          const anchor = entry && entry.anchor ? entry.anchor : ' ';
          const inner = serializeSelectorAst(entry && entry.selector ? entry.selector : entry);
          return anchor === ' ' ? inner : `${anchor} ${inner}`;
        });
        return `:${ast.name}(${parts.join(', ')})`;
      }
      if (ast.arg.type === 'lang-list') {
        const languages = Array.isArray(ast.arg.languages) ? ast.arg.languages : [];
        return `:${ast.name}(${languages.join(', ')})`;
      }
      if (ast.arg.type === 'dir') {
        return `:${ast.name}(${ast.arg.value})`;
      }
      throw new SelectorCompileError(`unknown pseudo argument type "${String(ast.arg.type)}"`, 0, '');
    }
    case 'combinator':
      return ast.value === ' ' ? ' ' : ` ${ast.value} `;
    default:
      throw new SelectorCompileError(`unknown selector AST node type "${String(ast.type)}"`, 0, '');
  }
}

/** 编译单个选择器（可含逗号列表）为可 JSON 序列化的 { ast, specificity, key }。 */
export function compileSelector(selectorText) {
  const ast = parseSelectorText(selectorText);
  const specificity = computeSpecificity(ast);
  const key = serializeSelectorAst(ast);
  return { ast, specificity, key };
}

// Bounded memo (M44 cold-start, M78 recency eviction): bake/extract compile
// the same selector branch repeatedly (repeated classes, generated rules),
// and the parse + specificity + serialize triple costs ~all of
// compileSelector. Results are deep-frozen shared views: every hit returns
// the identical frozen object, so a caller mutation attempt can never poison
// later lookups (M78 closes the legacy shared-mutable-view hazard while
// preserving identity semantics: `compileSelectorCached(x) ===
// compileSelectorCached(x)` for the same x while cached). Errors are never
// cached. Non-string input keeps the legacy `parseSelectorText` TypeError
// path via compileSelector below.
//
// Eviction is recency-based (Map insertion order): a hit re-inserts its
// entry at the tail, and overflow deletes from the head (least recently
// used). The previous clear-on-full policy discarded the whole memo on the
// 4097th distinct selector, so a >4096-selector sheet re-parsed almost every
// branch on every subsequent bake; recency eviction keeps the hot working
// set and still bounds memory at COMPILE_SELECTOR_CACHE_MAX entries.
const COMPILE_SELECTOR_CACHE_MAX = 4096;
const compileSelectorCache = new Map();
export function compileSelectorCacheSize() { return compileSelectorCache.size; }
export function clearCompileSelectorCache() { compileSelectorCache.clear(); }

function deepFreezeSelectorResult(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreezeSelectorResult(value[key], seen);
  return Object.freeze(value);
}

/** Cached `compileSelector` (M44/M78): same result shape, shared deep-frozen views. */
export function compileSelectorCached(selectorText) {
  if (typeof selectorText !== 'string') return compileSelector(selectorText);
  const cached = compileSelectorCache.get(selectorText);
  if (cached !== undefined) {
    // Recency refresh: move the entry to the tail so overflow eviction
    // drops cold branches instead of the hot set.
    compileSelectorCache.delete(selectorText);
    compileSelectorCache.set(selectorText, cached);
    return cached;
  }
  const compiled = deepFreezeSelectorResult(compileSelector(selectorText), new Set());
  compileSelectorCache.set(selectorText, compiled);
  while (compileSelectorCache.size > COMPILE_SELECTOR_CACHE_MAX) {
    // Map iteration starts at the least recently used entry.
    compileSelectorCache.delete(compileSelectorCache.keys().next().value);
  }
  return compiled;
}

function parseMediaWidthValue(raw) {
  const value = raw.trim().toLowerCase();
  if (value === '0') return 0;
  const match = /^([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)px$/.exec(value);
  if (!match) return null;
  const px = Number(match[1]);
  return Number.isFinite(px) && px >= 0 ? px : null;
}

// Parse a Media Queries Level 4 range feature such as
// (width >= 600px), (600px <= width <= 900px) or (900px >= height).
// Strict operators (<, >) are folded to their inclusive neighbour: the
// bounds model has no strictness flag, and at integer-centipixel precision
// the difference is below rendering noise. Returns a list of
// { axis: 'width'|'height', kind: 'min'|'max'|'exact', px } or null.
function parseMediaRangeFeature(inner) {
  const text = inner.trim();
  const axisOf = (feature) => (feature === 'height' ? 'height' : 'width');
  // (width >= N) means width is at least N: a lower bound ("min").
  const lowerBoundKind = (op) => (op === '>=' || op === '>' ? 'min' : op === '=' ? 'exact' : null);
  const upperBoundKind = (op) => (op === '<=' || op === '<' ? 'max' : op === '=' ? 'exact' : null);
  const flipped = (op) => (op === '<=' ? '>=' : op === '>=' ? '<=' : op === '<' ? '>' : op === '>' ? '<' : op);
  let match = /^(width|height)\s*(<=|>=|<|>|=)\s*(.+)$/i.exec(text);
  if (match) {
    const kind = match[2] === '=' ? 'exact' : (match[2] === '>=' || match[2] === '>' ? 'min' : 'max');
    const px = parseMediaWidthValue(match[3]);
    if (px === null) return null;
    return [{ axis: axisOf(match[1].toLowerCase()), kind, px }];
  }
  // Chained form: lo (op1) feature (op2) hi. The left operand comparison is
  // flipped so both sides read as feature-vs-value bounds.
  match = /^(.+?)\s*(<=|>=|<|>|=)\s*(width|height)\s*(<=|>=|<|>|=)\s*(.+)$/i.exec(text);
  if (match) {
    const leftPx = parseMediaWidthValue(match[1]);
    const rightPx = parseMediaWidthValue(match[5]);
    if (leftPx === null || rightPx === null) return null;
    const axis = axisOf(match[3].toLowerCase());
    // `lo <= width` flips to `width >= lo` (a min bound); `width <= hi`
    // is itself an upper bound (max). Descending chains such as
    // `900px >= width >= 600px` read identically after the flip: the left
    // operand yields a max bound and the right a min bound.
    // key below is left-bound kind after flipping the left comparison, or
    // 'max' when the flipped op is an upper-bound operator (descending first leg).
    const flippedLeft = flipped(match[2]);
    const leftKind = flippedLeft === '=' ? 'exact'
      : (flippedLeft === '>=' || flippedLeft === '>') ? 'min' : 'max';
    const rightKind = match[4] === '=' ? 'exact' : (match[4] === '<=' || match[4] === '<' ? 'max' : 'min');
    if (leftKind === null) return null;
    if (leftKind === 'exact' || rightKind === 'exact') {
      if (leftKind !== 'exact' || rightKind !== 'exact' || leftPx !== rightPx) return null;
      return [{ axis, kind: 'exact', px: leftPx }];
    }
    if (leftKind === rightKind) return null;
    return [
      { axis, kind: leftKind, px: leftPx },
      { axis, kind: rightKind, px: rightPx },
    ];
  }
  match = /^(.+?)\s*(<=|>=|<|>|=)\s*(width|height)$/i.exec(text);
  if (match) {
    if (match[2] === '=') {
      const eqPx = parseMediaWidthValue(match[1]);
      if (eqPx === null) return null;
      return [{ axis: axisOf(match[3].toLowerCase()), kind: 'exact', px: eqPx }];
    }
    // N (op) feature reads as feature (flipped op) N: 600px <= width is
    // width >= 600px (min), 900px >= width is width <= 900px (max).
    const readOp = flipped(match[2]);
    const kind = readOp === '>=' || readOp === '>' ? 'min'
      : readOp === '<=' || readOp === '<' ? 'max' : null;
    if (kind === null) return null;
    const px = parseMediaWidthValue(match[1]);
    if (px === null) return null;
    return [{ axis: axisOf(match[3].toLowerCase()), kind, px }];
  }
  return null;
}

function splitMediaAndTokens(text) {
  const tokens = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth > 0) depth--;
    } else if (depth === 0 && (ch === 'a' || ch === 'A')) {
      const word = text.slice(i, i + 3).toLowerCase();
      if (word === 'and') {
        const prev = i > 0 ? text[i - 1] : ' ';
        const next = i + 3 < text.length ? text[i + 3] : ' ';
        if (isWhitespace(prev) && isWhitespace(next)) {
          tokens.push(text.slice(start, i).trim());
          start = i + 3;
          i += 3;
          continue;
        }
      }
    }
    i++;
  }
  tokens.push(text.slice(start).trim());
  return tokens.filter((token) => token.length > 0);
}

function normalizeSingleMediaQuery(trimmed) {
  const lower = trimmed.toLowerCase();
  if (lower === 'all' || lower === 'screen' || lower === 'only all' || lower === 'only screen') return null;
  const tokens = splitMediaAndTokens(trimmed);
  const unsupported = [];
  let minWidth;
  let maxWidth;
  let minHeight;
  let maxHeight;
  let exactWidthMin;
  let exactWidthMax;
  let exactHeightMin;
  let exactHeightMax;
  let sawConstraint = false;
  if (tokens.length === 0) return { unsupported: [trimmed] };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lowerToken = token.toLowerCase();
    if (!token.startsWith('(')) {
      if (lowerToken === 'screen' || lowerToken === 'all' || lowerToken === 'only screen' || lowerToken === 'only all') {
        continue;
      }
      unsupported.push(token);
      continue;
    }
    if (token.startsWith('(') && token.endsWith(')')) {
      const inner = token.slice(1, -1).trim();
      const colon = inner.indexOf(':');
      if (colon === -1) {
        const range = parseMediaRangeFeature(inner);
        if (range) {
          for (const bound of range) {
            sawConstraint = true;
            if (bound.axis === 'width') {
              if (bound.kind === 'min') minWidth = minWidth === undefined ? bound.px : Math.max(minWidth, bound.px);
              else if (bound.kind === 'max') maxWidth = maxWidth === undefined ? bound.px : Math.min(maxWidth, bound.px);
              else {
                exactWidthMin = exactWidthMin === undefined ? bound.px : Math.max(exactWidthMin, bound.px);
                exactWidthMax = exactWidthMax === undefined ? bound.px : Math.min(exactWidthMax, bound.px);
              }
            } else if (bound.kind === 'min') {
              minHeight = minHeight === undefined ? bound.px : Math.max(minHeight, bound.px);
            } else if (bound.kind === 'max') {
              maxHeight = maxHeight === undefined ? bound.px : Math.min(maxHeight, bound.px);
            } else {
              exactHeightMin = exactHeightMin === undefined ? bound.px : Math.max(exactHeightMin, bound.px);
              exactHeightMax = exactHeightMax === undefined ? bound.px : Math.min(exactHeightMax, bound.px);
            }
          }
          continue;
        }
        unsupported.push(token);
        continue;
      }
      const feature = inner.slice(0, colon).trim().toLowerCase();
      const value = inner.slice(colon + 1).trim();
      if (
        feature === 'min-width' || feature === 'max-width' || feature === 'min-height' ||
        feature === 'max-height' || feature === 'width' || feature === 'height'
      ) {
        const px = parseMediaWidthValue(value);
        if (px === null) {
          unsupported.push(token);
          continue;
        }
        if (feature === 'min-width') minWidth = minWidth === undefined ? px : Math.max(minWidth, px);
        else if (feature === 'max-width') maxWidth = maxWidth === undefined ? px : Math.min(maxWidth, px);
        else if (feature === 'min-height') minHeight = minHeight === undefined ? px : Math.max(minHeight, px);
        else if (feature === 'max-height') maxHeight = maxHeight === undefined ? px : Math.min(maxHeight, px);
        else if (feature === 'width') {
          exactWidthMin = exactWidthMin === undefined ? px : Math.max(exactWidthMin, px);
          exactWidthMax = exactWidthMax === undefined ? px : Math.min(exactWidthMax, px);
        } else {
          exactHeightMin = exactHeightMin === undefined ? px : Math.max(exactHeightMin, px);
          exactHeightMax = exactHeightMax === undefined ? px : Math.min(exactHeightMax, px);
        }
        sawConstraint = true;
      } else {
        unsupported.push(token);
      }
      continue;
    }
    unsupported.push(token);
  }
  const result = {};
  if (minWidth !== undefined) result.minWidth = minWidth;
  if (maxWidth !== undefined) result.maxWidth = maxWidth;
  if (minHeight !== undefined) result.minHeight = minHeight;
  if (maxHeight !== undefined) result.maxHeight = maxHeight;
  // Exact width/height are folded into the min/max bounds of the same axis
  // (tightest wins), so consumers that only read min*/max* see the constraint.
  // Conflicting exact values (min > max) make the query unsatisfiable; that
  // fact cannot be expressed in the bounds model, so the whole query is
  // reported unsupported (fail-closed) instead of widening to a range.
  if (exactWidthMin !== undefined) {
    if (exactWidthMin > exactWidthMax) {
      unsupported.push(trimmed);
      delete result.minWidth;
      delete result.maxWidth;
    } else {
      result.minWidth = Math.max(minWidth === undefined ? -Infinity : minWidth, exactWidthMin);
      result.maxWidth = Math.min(maxWidth === undefined ? Infinity : maxWidth, exactWidthMax);
    }
  }
  if (exactHeightMin !== undefined) {
    if (exactHeightMin > exactHeightMax) {
      unsupported.push(trimmed);
      delete result.minHeight;
      delete result.maxHeight;
    } else {
      result.minHeight = Math.max(minHeight === undefined ? -Infinity : minHeight, exactHeightMin);
      result.maxHeight = Math.min(maxHeight === undefined ? Infinity : maxHeight, exactHeightMax);
    }
  }
  if (unsupported.length > 0) result.unsupported = unsupported;
  if (!sawConstraint && unsupported.length === 0) return null;
  return Object.keys(result).length === 0 ? null : result;
}

/**
 * 归一化媒体查询文本。
 * 返回 null（全匹配，含空/screen/all）或 { minWidth?, maxWidth?, minHeight?, maxHeight?, unsupported? }；
 * 解析 px 的 min/max-width、min/max-height 与 exact width/height（折入同轴 min/max 界），
 * 含 MQ4 范围语法 (width >= Npx) / (Npx <= width <= Mpx)（严格不等号折入为包含界）；
 * 其余特性/媒体类型记入 unsupported。运行时 air-style resolver 已消费 minHeight/maxHeight。
 */
// Bounded memo for normalizeMediaQuery (M57, M78 hardening): the same media
// text recurs across extracted/baked rules (a handful of breakpoints repeated
// hundreds of times), and the split + per-branch parse is pure. String inputs
// are cached by exact text; results are shared frozen views (including the
// `unsupported` array), so a caller mutation attempt can never poison later
// lookups. Non-string inputs keep the legacy `{ unsupported: [String(x)] }`
// path and are never cached. Failures cannot occur (the function never
// throws for string input), so there is no error-caching concern. Eviction
// is recency-based like the selector memo (M78): a hit moves its entry to
// the tail, overflow deletes from the head.
const NORMALIZE_MEDIA_CACHE_MAX = 1024;
const normalizeMediaCache = new Map();
export function normalizeMediaCacheSize() { return normalizeMediaCache.size; }
export function clearNormalizeMediaCache() { normalizeMediaCache.clear(); }

function freezeMediaResult(result) {
  if (result === null || typeof result !== 'object') return result;
  if (Array.isArray(result.unsupported)) Object.freeze(result.unsupported);
  return Object.freeze(result);
}

function sameMediaResult(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const aUnsupported = a.unsupported;
  const bUnsupported = b.unsupported;
  if ((aUnsupported === undefined) !== (bUnsupported === undefined)) return false;
  if (aUnsupported !== undefined) {
    if (!Array.isArray(aUnsupported) || !Array.isArray(bUnsupported)
      || aUnsupported.length !== bUnsupported.length) return false;
    for (let i = 0; i < aUnsupported.length; i += 1) {
      if (aUnsupported[i] !== bUnsupported[i]) return false;
    }
  }
  return a.minWidth === b.minWidth && a.maxWidth === b.maxWidth
    && a.minHeight === b.minHeight && a.maxHeight === b.maxHeight;
}

function cacheMediaResult(mediaText, result) {
  normalizeMediaCache.set(mediaText, result);
  while (normalizeMediaCache.size > NORMALIZE_MEDIA_CACHE_MAX) {
    normalizeMediaCache.delete(normalizeMediaCache.keys().next().value);
  }
  return result;
}

export function normalizeMediaQuery(mediaText) {
  if (mediaText === null || mediaText === undefined) return null;
  if (typeof mediaText !== 'string') return { unsupported: [String(mediaText)] };
  const cached = normalizeMediaCache.get(mediaText);
  if (cached !== undefined) {
    normalizeMediaCache.delete(mediaText);
    normalizeMediaCache.set(mediaText, cached);
    return cached;
  }
  const collapsed = collapseWhitespace(mediaText).trim();
  if (!collapsed) return cacheMediaResult(mediaText, null);
  const branches = splitTopLevelWithOffsets(collapsed, ',')
    .map((segment) => collapsed.slice(segment.start, segment.end).trim())
    .filter((branch) => branch.length > 0);
  if (branches.length === 0) return cacheMediaResult(mediaText, null);
  const results = branches.map((branch) => normalizeSingleMediaQuery(branch));
  let result;
  if (results.some((entry) => entry === null)) {
    result = null;
  } else if (results.every((entry) => sameMediaResult(entry, results[0]))) {
    result = results[0];
  } else {
    result = { unsupported: [collapsed] };
  }
  return cacheMediaResult(mediaText, freezeMediaResult(result));
}

const NAMED_COLORS = Object.freeze({
  aliceblue: '#f0f8ff', antiquewhite: '#faebd7', aqua: '#00ffff', aquamarine: '#7fffd4',
  azure: '#f0ffff', beige: '#f5f5dc', bisque: '#ffe4c4', black: '#000000',
  blanchedalmond: '#ffebcd', blue: '#0000ff', blueviolet: '#8a2be2', brown: '#a52a2a',
  burlywood: '#deb887', cadetblue: '#5f9ea0', chartreuse: '#7fff00', chocolate: '#d2691e',
  coral: '#ff7f50', cornflowerblue: '#6495ed', cornsilk: '#fff8dc', crimson: '#dc143c',
  cyan: '#00ffff', darkblue: '#00008b', darkcyan: '#008b8b', darkgoldenrod: '#b8860b',
  darkgray: '#a9a9a9', darkgreen: '#006400', darkgrey: '#a9a9a9', darkkhaki: '#bdb76b',
  darkmagenta: '#8b008b', darkolivegreen: '#556b2f', darkorange: '#ff8c00', darkorchid: '#9932cc',
  darkred: '#8b0000', darksalmon: '#e9967a', darkseagreen: '#8fbc8f', darkslateblue: '#483d8b',
  darkslategray: '#2f4f4f', darkslategrey: '#2f4f4f', darkturquoise: '#00ced1', darkviolet: '#9400d3',
  deeppink: '#ff1493', deepskyblue: '#00bfff', dimgray: '#696969', dimgrey: '#696969',
  dodgerblue: '#1e90ff', firebrick: '#b22222', floralwhite: '#fffaf0', forestgreen: '#228b22',
  fuchsia: '#ff00ff', gainsboro: '#dcdcdc', ghostwhite: '#f8f8ff', gold: '#ffd700',
  goldenrod: '#daa520', gray: '#808080', green: '#008000', greenyellow: '#adff2f',
  grey: '#808080', honeydew: '#f0fff0', hotpink: '#ff69b4', indianred: '#cd5c5c',
  indigo: '#4b0082', ivory: '#fffff0', khaki: '#f0e68c', lavender: '#e6e6fa',
  lavenderblush: '#fff0f5', lawngreen: '#7cfc00', lemonchiffon: '#fffacd', lightblue: '#add8e6',
  lightcoral: '#f08080', lightcyan: '#e0ffff', lightgoldenrodyellow: '#fafad2', lightgray: '#d3d3d3',
  lightgreen: '#90ee90', lightgrey: '#d3d3d3', lightpink: '#ffb6c1', lightsalmon: '#ffa07a',
  lightseagreen: '#20b2aa', lightskyblue: '#87cefa', lightslategray: '#778899', lightslategrey: '#778899',
  lightsteelblue: '#b0c4de', lightyellow: '#ffffe0', lime: '#00ff00', limegreen: '#32cd32',
  linen: '#faf0e6', magenta: '#ff00ff', maroon: '#800000', mediumaquamarine: '#66cdaa',
  mediumblue: '#0000cd', mediumorchid: '#ba55d3', mediumpurple: '#9370db', mediumseagreen: '#3cb371',
  mediumslateblue: '#7b68ee', mediumspringgreen: '#00fa9a', mediumturquoise: '#48d1cc', mediumvioletred: '#c71585',
  midnightblue: '#191970', mintcream: '#f5fffa', mistyrose: '#ffe4e1', moccasin: '#ffe4b5',
  navajowhite: '#ffdead', navy: '#000080', oldlace: '#fdf5e6', olive: '#808000',
  olivedrab: '#6b8e23', orange: '#ffa500', orangered: '#ff4500', orchid: '#da70d6',
  palegoldenrod: '#eee8aa', palegreen: '#98fb98', paleturquoise: '#afeeee', palevioletred: '#db7093',
  papayawhip: '#ffefd5', peachpuff: '#ffdab9', peru: '#cd853f', pink: '#ffc0cb',
  plum: '#dda0dd', powderblue: '#b0e0e6', purple: '#800080', rebeccapurple: '#663399',
  red: '#ff0000', rosybrown: '#bc8f8f', royalblue: '#4169e1', saddlebrown: '#8b4513',
  salmon: '#fa8072', sandybrown: '#f4a460', seagreen: '#2e8b57', seashell: '#fff5ee',
  sienna: '#a0522d', silver: '#c0c0c0', skyblue: '#87ceeb', slateblue: '#6a5acd',
  slategray: '#708090', slategrey: '#708090', snow: '#fffafa', springgreen: '#00ff7f',
  steelblue: '#4682b4', tan: '#d2b48c', teal: '#008080', thistle: '#d8bfd8',
  tomato: '#ff6347', turquoise: '#40e0d0', violet: '#ee82ee', wheat: '#f5deb3',
  white: '#ffffff', whitesmoke: '#f5f5f5', yellow: '#ffff00', yellowgreen: '#9acd32',
});

const COLOR_PROPS = new Set([
  'color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color',
  'border-left-color', 'border-block-start-color', 'border-block-end-color',
  'border-inline-start-color', 'border-inline-end-color', 'outline-color',
  'text-decoration-color', 'text-emphasis-color', 'column-rule-color', 'caret-color',
  'fill', 'stroke', 'accent-color', 'stop-color', 'flood-color', 'lighting-color',
]);

const ENUM_PROPS = new Set([
  'display', 'position', 'overflow', 'overflow-x', 'overflow-y', 'flex-direction', 'flex-wrap',
  'align-items', 'align-self', 'align-content', 'justify-content', 'justify-items', 'justify-self',
  'text-align', 'text-align-last', 'white-space', 'text-transform', 'visibility', 'pointer-events',
  'box-sizing', 'font-style', 'text-overflow', 'cursor', 'user-select', 'object-fit',
  'background-repeat', 'background-attachment', 'background-clip', 'background-origin',
  'direction', 'word-break', 'overflow-wrap', 'word-wrap', 'table-layout', 'list-style-position',
  'list-style-type', 'text-decoration-line', 'text-decoration-style', 'mix-blend-mode', 'isolation',
  'resize', 'appearance', 'fill-rule', 'stroke-linecap', 'stroke-linejoin', 'outline-style',
  'border-collapse', 'empty-cells', 'caption-side', 'writing-mode', 'unicode-bidi', 'float', 'clear',
  'grid-auto-flow', 'scroll-behavior', 'touch-action', 'will-change', 'mask-type', 'content-visibility',
]);

const SHORTHAND_PROPS = new Set([
  'margin', 'padding', 'border', 'border-width', 'border-color', 'border-style',
  'border-top', 'border-right', 'border-bottom', 'border-left', 'border-radius', 'border-image',
  'background', 'background-position', 'background-size', 'background-image',
  'font', 'font-family', 'font-feature-settings', 'font-variation-settings', 'font-stretch',
  'flex', 'flex-flow', 'gap', 'grid', 'grid-area', 'grid-auto-columns', 'grid-auto-rows',
  'grid-column', 'grid-column-start', 'grid-column-end', 'grid-row', 'grid-row-start', 'grid-row-end',
  'grid-template', 'grid-template-areas', 'grid-template-columns', 'grid-template-rows',
  'transition', 'transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay',
  'animation', 'animation-name', 'animation-duration', 'animation-timing-function', 'animation-delay',
  'animation-iteration-count', 'animation-direction', 'animation-fill-mode', 'animation-play-state',
  'transform', 'transform-origin', 'outline', 'box-shadow', 'text-shadow', 'text-decoration',
  'inset', 'place-items', 'place-content', 'place-self', 'list-style', 'columns', 'column-rule',
  'scroll-margin', 'scroll-padding', 'mask', 'mask-image', 'clip-path', 'filter', 'backdrop-filter',
]);

const UNIT_PROPS = new Set([
  'opacity', 'z-index', 'flex-grow', 'flex-shrink', 'order', 'line-height', 'font-weight',
  'orphans', 'widows', 'column-count', 'tab-size', 'fill-opacity', 'stroke-opacity', 'stroke-miterlimit',
]);

const LENGTH_PROP_EXACT = new Set([
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height', 'block-size', 'inline-size',
  'min-block-size', 'min-inline-size', 'max-block-size', 'max-inline-size', 'top', 'right', 'bottom',
  'left', 'flex-basis', 'font-size', 'letter-spacing', 'word-spacing', 'text-indent', 'outline-offset',
  'column-gap', 'row-gap', 'gap', 'border-radius', 'background-position', 'background-size',
  'perspective', 'stroke-width', 'stroke-dashoffset', 'stroke-dasharray', 'offset-distance',
  'inset', 'margin', 'padding', 'scroll-margin', 'scroll-padding', 'transform-origin', 'object-position',
]);

const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const KEYWORD_LIST_RE = /^[a-z][a-z0-9-]*(?: [a-z0-9-]+)*$/;
const UNSUPPORTED_FUNCTION_RE = /[a-z-]+\(/i;
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/;
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|%|vw|vh|svw|svh|lvw|lvh|dvw|dvh|vmin|vmax|vi|vb|ch|ex|cap|ic|lh|rlh|cqw|cqh|cqi|cqb|cqmin|cqmax|in|cm|mm|q|pt|pc)$/;

function roundAlpha(value) {
  return Math.round(value * 10000) / 10000;
}

function parseHexColor(hex) {
  const body = hex.slice(1);
  if (/^[0-9a-f]{3}$/.test(body)) {
    return {
      r: parseInt(body[0] + body[0], 16),
      g: parseInt(body[1] + body[1], 16),
      b: parseInt(body[2] + body[2], 16),
      a: 1,
    };
  }
  if (/^[0-9a-f]{4}$/.test(body)) {
    return {
      r: parseInt(body[0] + body[0], 16),
      g: parseInt(body[1] + body[1], 16),
      b: parseInt(body[2] + body[2], 16),
      a: roundAlpha(parseInt(body[3] + body[3], 16) / 255),
    };
  }
  if (/^[0-9a-f]{6}$/.test(body)) {
    return {
      r: parseInt(body.slice(0, 2), 16),
      g: parseInt(body.slice(2, 4), 16),
      b: parseInt(body.slice(4, 6), 16),
      a: 1,
    };
  }
  if (/^[0-9a-f]{8}$/.test(body)) {
    return {
      r: parseInt(body.slice(0, 2), 16),
      g: parseInt(body.slice(2, 4), 16),
      b: parseInt(body.slice(4, 6), 16),
      a: roundAlpha(parseInt(body.slice(6, 8), 16) / 255),
    };
  }
  return null;
}

function parseChannel(token) {
  const text = token.trim();
  if (!text) return null;
  if (text.toLowerCase() === 'none') return 0;
  if (text.endsWith('%')) {
    const pct = Number(text.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    const clamped = Math.min(100, Math.max(0, pct));
    return Math.round((clamped / 100) * 255);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return Math.round(Math.min(255, Math.max(0, value)));
}

function parseAlpha(token) {
  const text = token.trim();
  if (!text) return null;
  // `none` alpha stays unsupported (fail-closed to `other`): the missing-
  // component rules for alpha differ from the other channels, and this
  // module does not guess between the candidates. Channels/hue/lightness
  // `none` are unambiguous (treated as 0) and handled at their sites.
  if (text.endsWith('%')) {
    const pct = Number(text.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return roundAlpha(Math.min(1, Math.max(0, pct / 100)));
  }
  const value = Number(text);
  if (!Number.isFinite(value)) return null;
  return roundAlpha(Math.min(1, Math.max(0, value)));
}

function parseRgbFunction(inner) {
  const text = inner.trim();
  if (!text) return null;
  if (text.includes(',')) {
    const parts = text.split(',').map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    const r = parseChannel(parts[0]);
    const g = parseChannel(parts[1]);
    const b = parseChannel(parts[2]);
    if (r === null || g === null || b === null) return null;
    let a = 1;
    if (parts.length === 4) {
      a = parseAlpha(parts[3]);
      if (a === null) return null;
    }
    return { r, g, b, a };
  }
  const slashParts = text.split('/');
  if (slashParts.length > 2) return null;
  const channelTokens = slashParts[0].trim().split(/\s+/).filter(Boolean);
  if (channelTokens.length !== 3) return null;
  const r = parseChannel(channelTokens[0]);
  const g = parseChannel(channelTokens[1]);
  const b = parseChannel(channelTokens[2]);
  if (r === null || g === null || b === null) return null;
  let a = 1;
  if (slashParts.length === 2) {
    const alphaTokens = slashParts[1].trim().split(/\s+/).filter(Boolean);
    if (alphaTokens.length !== 1) return null;
    a = parseAlpha(alphaTokens[0]);
    if (a === null) return null;
  }
  return { r, g, b, a };
}

function parseHue(token) {
  const text = token.trim();
  if (!text) return null;
  if (text.toLowerCase() === 'none') return 0;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)?$/.exec(text);
  if (!match) return null;
  let degrees = Number(match[1]);
  if (!Number.isFinite(degrees)) return null;
  if (match[2] === 'grad') degrees *= 0.9;
  else if (match[2] === 'rad') degrees *= 180 / Math.PI;
  else if (match[2] === 'turn') degrees *= 360;
  return ((degrees % 360) + 360) % 360;
}

function parsePercentFraction(token) {
  const text = token.trim();
  if (text.toLowerCase() === 'none') return 0;
  if (!text.endsWith('%')) return null;
  const pct = Number(text.slice(0, -1));
  if (!Number.isFinite(pct)) return null;
  return Math.min(100, Math.max(0, pct)) / 100;
}

function parseHslFunction(inner) {
  const text = inner.trim();
  if (!text) return null;
  let hueToken;
  let satToken;
  let lightToken;
  let alphaToken = null;
  if (text.includes(',')) {
    const parts = text.split(',').map((part) => part.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    hueToken = parts[0];
    satToken = parts[1];
    lightToken = parts[2];
    if (parts.length === 4) alphaToken = parts[3];
  } else {
    const slashParts = text.split('/');
    if (slashParts.length > 2) return null;
    const channelTokens = slashParts[0].trim().split(/\s+/).filter(Boolean);
    if (channelTokens.length !== 3) return null;
    hueToken = channelTokens[0];
    satToken = channelTokens[1];
    lightToken = channelTokens[2];
    if (slashParts.length === 2) {
      const alphaTokens = slashParts[1].trim().split(/\s+/).filter(Boolean);
      if (alphaTokens.length !== 1) return null;
      alphaToken = alphaTokens[0];
    }
  }
  const hue = parseHue(hueToken);
  const sat = parsePercentFraction(satToken);
  const light = parsePercentFraction(lightToken);
  if (hue === null || sat === null || light === null) return null;
  let a = 1;
  if (alphaToken !== null) {
    a = parseAlpha(alphaToken);
    if (a === null) return null;
  }
  const chroma = (1 - Math.abs(2 * light - 1)) * sat;
  const segment = hue / 60;
  const x = chroma * (1 - Math.abs((segment % 2) - 1));
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (segment < 1) { r1 = chroma; g1 = x; }
  else if (segment < 2) { r1 = x; g1 = chroma; }
  else if (segment < 3) { g1 = chroma; b1 = x; }
  else if (segment < 4) { g1 = x; b1 = chroma; }
  else if (segment < 5) { r1 = x; b1 = chroma; }
  else { r1 = chroma; b1 = x; }
  const m = light - chroma / 2;
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
    a,
  };
}

// Perceptual color spaces (CSS Color 4): OKLab/OKLCH and Lab/LCH convert
// to sRGB through a linear-light intermediate, then clamp to gamut. The
// Oklab inverse matrix uses the fixed sRGB conversion coefficients.
function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function linearToSrgbByte(linear) {
  const encoded = linear <= 0.0031308 ? 12.92 * linear : 1.055 * Math.pow(Math.max(0, linear), 1 / 2.4) - 0.055;
  return Math.round(clamp01(encoded) * 255);
}

function parseOkLabChannel(token, percentScale) {
  const text = token.trim();
  if (!text) return null;
  if (text.toLowerCase() === 'none') return 0;
  if (text.endsWith('%')) {
    const pct = Number(text.slice(0, -1));
    if (!Number.isFinite(pct)) return null;
    return (pct / 100) * percentScale;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function parseSpaceSeparatedColor(inner) {
  const text = inner.trim();
  if (!text || text.includes(',')) return null;
  const slashParts = text.split('/');
  if (slashParts.length > 2) return null;
  const channelTokens = slashParts[0].trim().split(/\s+/).filter(Boolean);
  let alphaToken = null;
  if (slashParts.length === 2) {
    const alphaTokens = slashParts[1].trim().split(/\s+/).filter(Boolean);
    if (alphaTokens.length !== 1) return null;
    alphaToken = alphaTokens[0];
  }
  return { channelTokens, alphaToken };
}

function parseOklabFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed || parsed.channelTokens.length !== 3) return null;
  const lightness = parseOkLabChannel(parsed.channelTokens[0], 1);
  // CSS Color 4 percentage mapping for oklab a/b: 100% = 0.4, hence the
  // scale is 0.4 (pct/100 * 0.4), matching the existing chroma sites.
  const a = parseOkLabChannel(parsed.channelTokens[1], 0.4);
  const b = parseOkLabChannel(parsed.channelTokens[2], 0.4);
  if (lightness === null || a === null || b === null) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  const l_ = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = lightness - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: linearToSrgbByte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: alpha,
  };
}

function parseOklchFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed || parsed.channelTokens.length !== 3) return null;
  const lightness = parseOkLabChannel(parsed.channelTokens[0], 1);
  // 100% chroma = 0.4 in oklch (same mapping as oklab a/b percentages).
  const chroma = parseOkLabChannel(parsed.channelTokens[1], 0.4);
  const hue = parseHue(parsed.channelTokens[2]);
  if (lightness === null || chroma === null || hue === null) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  const radians = (hue * Math.PI) / 180;
  return parseOklabValues(lightness, chroma * Math.cos(radians), chroma * Math.sin(radians), alpha);
}

function parseOklabValues(lightness, a, b, alpha) {
  const l_ = lightness + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = lightness - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = lightness - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: linearToSrgbByte(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
    a: alpha,
  };
}

// sRGB (linear) -> XYZ D50 and back, for CIE Lab/LCH. The forward matrix is
// the CSS Color 4 Bradford-adapted sRGB->XYZ D50 matrix (7-digit rounding
// is ample at 8-bit output precision); XYZ->Lab uses D50/2deg white.
const SRGB_LINEAR_TO_XYZ_D50 = [
  [0.4360657, 0.3851472, 0.1430664],
  [0.2224886, 0.7168738, 0.0606079],
  [0.0139160, 0.0970764, 0.7141855],
];
const XYZ_D50_TO_SRGB_LINEAR = [
  [3.1341154, -1.6174016, -0.4905718],
  [-0.9787875, 1.9162787, 0.0334507],
  [0.0719740, -0.2289569, 1.4052085],
];
const D50_WHITE = [0.96422, 1, 0.82521];

function labLToRgbBytes(lightness, a, b, alpha) {
  const d = 6 / 29;
  const fy = (lightness + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t) => (t > d ? t * t * t : 3 * d * d * (t - 4 / 29));
  const xyz = [finv(fx) * D50_WHITE[0], finv(fy) * D50_WHITE[1], finv(fz) * D50_WHITE[2]];
  const linear = XYZ_D50_TO_SRGB_LINEAR.map(
    (row) => row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2],
  );
  return {
    r: linearToSrgbByte(linear[0]),
    g: linearToSrgbByte(linear[1]),
    b: linearToSrgbByte(linear[2]),
    a: alpha,
  };
}

function parseLabFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed || parsed.channelTokens.length !== 3) return null;
  const lightnessRaw = parsed.channelTokens[0].trim();
  let lightness;
  if (lightnessRaw.toLowerCase() === 'none') lightness = 0;
  else {
    if (!lightnessRaw.endsWith('%')) return null;
    lightness = Number(lightnessRaw.slice(0, -1));
    if (!Number.isFinite(lightness)) return null;
  }
  // 100% a/b = +/-125 in CIE Lab, so 1% maps to 1.25 (pct * 1.25).
  const a = parseOkLabChannel(parsed.channelTokens[1], 125);
  const b = parseOkLabChannel(parsed.channelTokens[2], 125);
  if (a === null || b === null) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  return labLToRgbBytes(Math.min(100, Math.max(0, lightness)), a, b, alpha);
}

function parseLchFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed || parsed.channelTokens.length !== 3) return null;
  const lightnessRaw = parsed.channelTokens[0].trim();
  let lightness;
  if (lightnessRaw.toLowerCase() === 'none') lightness = 0;
  else {
    if (!lightnessRaw.endsWith('%')) return null;
    lightness = Number(lightnessRaw.slice(0, -1));
    if (!Number.isFinite(lightness)) return null;
  }
  // 100% chroma = 150 in CIE LCH, so 1% maps to 1.5 (pct * 1.5).
  const chroma = parseOkLabChannel(parsed.channelTokens[1], 150);
  const hue = parseHue(parsed.channelTokens[2]);
  if (chroma === null || hue === null) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  const radians = (hue * Math.PI) / 180;
  const clampedChroma = Math.max(0, chroma);
  return labLToRgbBytes(
    Math.min(100, Math.max(0, lightness)),
    clampedChroma * Math.cos(radians),
    clampedChroma * Math.sin(radians),
    alpha,
  );
}

function parseSrgbColorFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed) return null;
  const tokens = parsed.channelTokens;
  // color(srgb r g b / a) and color(srgb-linear r g b / a)
  const space = tokens[0];
  if (space !== 'srgb' && space !== 'srgb-linear') return null;
  const channels = tokens.slice(1);
  if (channels.length !== 3) return null;
  const nums = channels.map((token) => {
    const t = token.trim();
    if (t.toLowerCase() === 'none') return 0;
    if (t.endsWith('%')) {
      const pct = Number(t.slice(0, -1));
      return Number.isFinite(pct) ? pct / 100 : null;
    }
    const value = Number(t);
    return Number.isFinite(value) ? value : null;
  });
  if (nums.some((value) => value === null)) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  if (space === 'srgb-linear') {
    return {
      r: linearToSrgbByte(nums[0]),
      g: linearToSrgbByte(nums[1]),
      b: linearToSrgbByte(nums[2]),
      a: alpha,
    };
  }
  return {
    r: Math.round(clamp01(nums[0]) * 255),
    g: Math.round(clamp01(nums[1]) * 255),
    b: Math.round(clamp01(nums[2]) * 255),
    a: alpha,
  };
}

// hwb(): pure-hue RGB scaled by (100% - w% - b%); when w% + b% >= 100% the
// result is the gray w/(w+b) (CSS Color 4). Space syntax only; comma form is
// invalid CSS and stays unsupported. `none` channels read as 0, like the
// other color functions here.
function parseHwbFunction(inner) {
  const parsed = parseSpaceSeparatedColor(inner);
  if (!parsed || parsed.channelTokens.length !== 3) return null;
  const hue = parseHue(parsed.channelTokens[0]);
  const white = parsePercentFraction(parsed.channelTokens[1]);
  const black = parsePercentFraction(parsed.channelTokens[2]);
  if (hue === null || white === null || black === null) return null;
  let alpha = 1;
  if (parsed.alphaToken !== null) {
    alpha = parseAlpha(parsed.alphaToken);
    if (alpha === null) return null;
  }
  const segment = hue / 60;
  const x = 1 - Math.abs((segment % 2) - 1);
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (segment < 1) { r1 = 1; g1 = x; }
  else if (segment < 2) { r1 = x; g1 = 1; }
  else if (segment < 3) { g1 = 1; b1 = x; }
  else if (segment < 4) { g1 = x; b1 = 1; }
  else if (segment < 5) { r1 = x; b1 = 1; }
  else { r1 = 1; b1 = x; }
  const sum = white + black;
  let r;
  let g;
  let b;
  if (sum >= 1) {
    const gray = Math.round((white / sum) * 255);
    r = gray;
    g = gray;
    b = gray;
  } else {
    const factor = 1 - sum;
    r = Math.round((r1 * factor + white) * 255);
    g = Math.round((g1 * factor + white) * 255);
    b = Math.round((b1 * factor + white) * 255);
  }
  return { r, g, b, a: alpha };
}

function parseColor(lowerValue) {
  if (lowerValue === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, lowerValue)) {
    return parseHexColor(NAMED_COLORS[lowerValue]);
  }
  if (lowerValue.startsWith('#')) return parseHexColor(lowerValue);
  const match = /^(rgba?)\(([^()]*)\)$/.exec(lowerValue);
  if (match) return parseRgbFunction(match[2]);
  const hslMatch = /^(hsla?)\(([^()]*)\)$/.exec(lowerValue);
  if (hslMatch) {
    const parsed = parseHslFunction(hslMatch[2]);
    if (parsed) return parsed;
  }
  const oklabMatch = /^oklab\(([^()]*)\)$/.exec(lowerValue);
  if (oklabMatch) return parseOklabFunction(oklabMatch[1]);
  const oklchMatch = /^oklch\(([^()]*)\)$/.exec(lowerValue);
  if (oklchMatch) return parseOklchFunction(oklchMatch[1]);
  const labMatch = /^lab\(([^()]*)\)$/.exec(lowerValue);
  if (labMatch) return parseLabFunction(labMatch[1]);
  const lchMatch = /^lch\(([^()]*)\)$/.exec(lowerValue);
  if (lchMatch) return parseLchFunction(lchMatch[1]);
  const colorMatch = /^color\(([^()]*)\)$/.exec(lowerValue);
  if (colorMatch) return parseSrgbColorFunction(colorMatch[1]);
  const hwbMatch = /^hwb\(([^()]*)\)$/.exec(lowerValue);
  if (hwbMatch) return parseHwbFunction(hwbMatch[1]);
  return null;
}

function isLengthLikeProp(prop) {
  if (LENGTH_PROP_EXACT.has(prop)) return true;
  return /(?:^|-)(?:width|height|top|right|bottom|left|gap|size|radius|spacing|indent|offset|basis|margin|padding|inset)$/.test(prop);
}

/**
 * 归一化声明值与属性。
 * 返回 { prop, raw, kind, normalized }：
 *   - color：normalized = { r, g, b, a }
 *   - length：normalized = { value, unit }（unit 含 px/em/rem/%/vw/vh/svw/svh/lvw/lvh/dvw/dvh/vmin/vmax/vi/vb/ch/ex/cap/ic/lh/rlh/cqw/cqh/cqi/cqb/cqmin/cqmax/in/cm/mm/q/pt/pc，auto/none 时 value=null。带这些单位的值在编译期保留原单位并由运行时消费侧解释（容器单位 cqw 等同理保真保留）。CSS Color 4 的 oklab()/oklch()/lab()/lch()/color(srgb|srgb-linear)/hwb() 颜色归一化为 sRGB 字节（色域外钳制，alpha 四舍五入至万分位；百分比按规范参照缩放：oklab a/b 与 oklch chroma 100%=0.4、lab a/b 100%=125、lch chroma 100%=150；通道的 none 按 0 处理，alpha 的 none 仍回退 other）。calc()/var()/min()/max()/clamp() 等函数值不在此归一化，仍回退 other（运行时 air-style evaluator 已支持 calc/var，故保留 raw 供其继承）。
 *   - unit：normalized = { value, unit: '' }（无单位数值，如 opacity/z-index/font-weight）
 *   - enum：normalized = 小写关键字串
 *   - string：normalized = 去引号后的字符串内容
 *   - shorthand：normalized = 折叠空白后的原值
 *   - other：不支持的写法，normalized = null（保留 raw）
 */
// Fast path for the overwhelmingly common clean input (M57): already-trimmed
// prop, a raw value with no whitespace run / trailing `;` / `!important`, and
// no uppercase needs. When it hits, `cleaned === raw` and `lower` is skipped
// unless the value is already lowercase. Any other shape falls through to the
// legacy cleaning below, so semantics are unchanged for dirty inputs.
function hasAsciiUpper(text) {
  return /[A-Z]/.test(text);
}

function declarationFastPath(prop, rawValue) {
  if (typeof prop !== 'string' || typeof rawValue !== 'string') return null;
  if (prop !== prop.trim() || !prop) return null;
  if (rawValue !== rawValue.trim()) return null;
  if (/\s{2,}|\t|\n|\r|\f/.test(rawValue)) return null;
  if (/[;!]/.test(rawValue)) return null;
  const isCustom = prop.startsWith('--');
  const normalizedProp = isCustom ? prop : prop.toLowerCase();
  return { rawProp: prop, isCustom, normalizedProp, raw: rawValue, cleaned: rawValue };
}

export function normalizeDeclaration(prop, rawValue) {
  const fast = declarationFastPath(prop, rawValue);
  const rawProp = fast ? fast.rawProp : String(prop == null ? '' : prop).trim();
  const isCustom = fast ? fast.isCustom : rawProp.startsWith('--');
  const normalizedProp = fast ? fast.normalizedProp : (isCustom ? rawProp : rawProp.toLowerCase());
  const raw = fast ? fast.raw : String(rawValue == null ? '' : rawValue);
  let cleaned;
  if (fast) {
    cleaned = fast.cleaned;
  } else {
    cleaned = collapseWhitespace(raw).trim();
    cleaned = cleaned.replace(/;+\s*$/, '').trim();
    cleaned = cleaned.replace(/\s*!important\s*$/i, '').trim();
    cleaned = collapseWhitespace(cleaned).trim();
  }
  const unsupported = { prop: normalizedProp, raw, kind: 'other', normalized: null };
  if (!normalizedProp || !cleaned) return unsupported;
  if (isCustom) return { prop: normalizedProp, raw, kind: 'other', normalized: cleaned };
  const lower = fast && !hasAsciiUpper(cleaned) ? cleaned : cleaned.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(lower)) return unsupported;

  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(cleaned);
  if (quoted) {
    const inner = decodeCssStringContent(cleaned.slice(1, -1));
    return { prop: normalizedProp, raw, kind: 'string', normalized: inner };
  }

  if (COLOR_PROPS.has(normalizedProp) || normalizedProp.endsWith('-color')) {
    const color = parseColor(lower);
    if (color) return { prop: normalizedProp, raw, kind: 'color', normalized: color };
    if (!SHORTHAND_PROPS.has(normalizedProp)) return unsupported;
  }

  if (UNSUPPORTED_FUNCTION_RE.test(cleaned)) return unsupported;

  if (isLengthLikeProp(normalizedProp) && (lower === 'auto' || lower === 'none')) {
    return { prop: normalizedProp, raw, kind: 'length', normalized: { value: null, unit: lower } };
  }

  if (normalizedProp === 'font-weight') {
    if (lower === 'normal') return { prop: normalizedProp, raw, kind: 'unit', normalized: { value: 400, unit: '' } };
    if (lower === 'bold') return { prop: normalizedProp, raw, kind: 'unit', normalized: { value: 700, unit: '' } };
  }

  if (SHORTHAND_PROPS.has(normalizedProp)) {
    return { prop: normalizedProp, raw, kind: 'shorthand', normalized: cleaned };
  }

  if (ENUM_PROPS.has(normalizedProp)) {
    if (KEYWORD_LIST_RE.test(lower)) {
      return { prop: normalizedProp, raw, kind: 'enum', normalized: lower };
    }
    return unsupported;
  }

  const lengthMatch = LENGTH_RE.exec(lower);
  if (lengthMatch) {
    return {
      prop: normalizedProp,
      raw,
      kind: 'length',
      normalized: { value: Number(lengthMatch[1]), unit: lengthMatch[2] },
    };
  }

  if (NUMBER_RE.test(lower)) {
    const value = Number(lower);
    if (UNIT_PROPS.has(normalizedProp)) {
      return { prop: normalizedProp, raw, kind: 'unit', normalized: { value, unit: '' } };
    }
    if (value === 0) {
      return { prop: normalizedProp, raw, kind: 'length', normalized: { value: 0, unit: '' } };
    }
    if (isLengthLikeProp(normalizedProp)) return unsupported;
    return { prop: normalizedProp, raw, kind: 'unit', normalized: { value, unit: '' } };
  }

  return unsupported;
}
