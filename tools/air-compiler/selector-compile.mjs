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

const FUNCTIONAL_PSEUDO_CLASSES = new Set(['nth-child', 'nth-last-child', 'not']);

const ATTR_OPERATORS = ['~=', '|=', '^=', '$=', '*=', '='];

function isIdentStartChar(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  return ch === '-' || /[A-Za-z_\u00A0-\uFFFF]/.test(ch);
}

function isIdentChar(ch) {
  if (typeof ch !== 'string' || ch.length === 0) return false;
  return /[A-Za-z0-9_\-\u00A0-\uFFFF]/.test(ch);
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
    const start = this.pos;
    if (this.eof()) this.fail(`expected ${label}`);
    const first = this.peek();
    if (!isIdentStartChar(first)) this.fail(`expected ${label}`);
    if (first === '-') {
      const second = this.peek(1);
      if (second === undefined || !(isIdentStartChar(second) || second === '-')) {
        this.fail(`expected ${label}`);
      }
    }
    this.pos++;
    while (!this.eof() && isIdentChar(this.peek())) this.pos++;
    return this.text.slice(start, this.pos);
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

  parseCompoundSelector() {
    const parts = [];
    for (;;) {
      if (this.eof()) break;
      const ch = this.peek();
      if (isWhitespace(ch) || ch === ',' || ch === '>' || ch === '+' || ch === '~' || ch === ')') break;
      if (ch === '*') {
        if (parts.length > 0) this.fail('universal selector must be first in a compound selector');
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
      if (isIdentStartChar(ch)) {
        if (parts.length > 0) this.fail('type selector must be first in a compound selector');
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
    const name = this.readIdent('attribute name').toLowerCase();
    this.skipWs();
    if (this.eof()) this.fail('unterminated attribute selector', openAt);
    if (this.peek() === ']') {
      this.pos++;
      return { type: 'attr', name, op: null, value: null, insensitive: false };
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
          out += this.peek(1);
          this.pos += 2;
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
    return { type: 'attr', name, op, value, insensitive };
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
    if (name === 'nth-child' || name === 'nth-last-child') {
      const arg = parseAnPlusB(content, contentOffset, this.fullText);
      return { type: 'pseudo', name, arg };
    }
    if (this.insideNot) this.fail('nested :not() is not supported', colonAt);
    const selectors = parseNotArgument(content, contentOffset, this.fullText);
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

function parseNotArgument(content, baseOffset, fullText) {
  if (!content.trim()) throw new SelectorCompileError('empty :not() argument', baseOffset, fullText);
  const segments = splitTopLevelWithOffsets(content, ',');
  const selectors = [];
  for (const segment of segments) {
    const slice = content.slice(segment.start, segment.end);
    if (!slice.trim()) {
      throw new SelectorCompileError('empty selector inside :not()', baseOffset + segment.start, fullText);
    }
    const sub = new SelectorParser(slice, baseOffset + segment.start, fullText, { insideNot: true });
    sub.skipWs();
    const compound = sub.parseCompoundSelector();
    sub.skipWs();
    if (!sub.eof()) sub.fail('combinators are not allowed inside :not()');
    selectors.push(compound);
  }
  if (selectors.length === 0) throw new SelectorCompileError('empty :not() argument', baseOffset, fullText);
  return selectors;
}

/**
 * 解析选择器文本为规范 AST。
 * AST 形状：selectorList -> selectors: complexSelector[]；complexSelector -> compounds + combinators；
 * compoundSelector -> parts（type/universal/id/class/attr/pseudo）。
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

/** 计算 [a, b, c] 特异性；selectorList 取各分支最大值，:not() 取内部最大值。 */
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
      if (ast.name === 'not') {
        const inner = ast.arg && Array.isArray(ast.arg.selectors) ? ast.arg.selectors : [];
        let best = [0, 0, 0];
        for (const selector of inner) best = maxSpecificity(best, computeSpecificity(selector));
        return best;
      }
      return [0, 1, 0];
    }
    default:
      throw new SelectorCompileError(`unknown selector AST node type "${String(ast.type)}"`, 0, '');
  }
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
      return ast.name;
    case 'universal':
      return '*';
    case 'id':
      return `#${ast.name}`;
    case 'class':
      return `.${ast.name}`;
    case 'attr': {
      let text = `[${ast.name}`;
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
      if (ast.arg.type === 'simple-selector-list') {
        const selectors = Array.isArray(ast.arg.selectors) ? ast.arg.selectors : [];
        return `:${ast.name}(${selectors.map((selector) => serializeSelectorAst(selector)).join(', ')})`;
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

function parseMediaWidthValue(raw) {
  const value = raw.trim().toLowerCase();
  if (value === '0') return 0;
  const match = /^([+]?(?:\d+\.?\d*|\.\d+))px$/.exec(value);
  if (!match) return null;
  const px = Number(match[1]);
  return Number.isFinite(px) && px >= 0 ? px : null;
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
        unsupported.push(token);
        continue;
      }
      const feature = inner.slice(0, colon).trim().toLowerCase();
      const value = inner.slice(colon + 1).trim();
      if (feature === 'min-width' || feature === 'max-width') {
        const px = parseMediaWidthValue(value);
        if (px === null) {
          unsupported.push(token);
          continue;
        }
        if (feature === 'min-width') minWidth = minWidth === undefined ? px : Math.max(minWidth, px);
        else maxWidth = maxWidth === undefined ? px : Math.min(maxWidth, px);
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
  if (unsupported.length > 0) result.unsupported = unsupported;
  if (!sawConstraint && unsupported.length === 0) return null;
  return Object.keys(result).length === 0 ? null : result;
}

/**
 * 归一化媒体查询文本。
 * 返回 null（全匹配，含空/screen/all）或 { minWidth?, maxWidth?, unsupported? }；
 * 仅解析 px 的 min-width/max-width 与 screen/all，其余特性/媒体类型记入 unsupported。
 */
export function normalizeMediaQuery(mediaText) {
  if (mediaText === null || mediaText === undefined) return null;
  if (typeof mediaText !== 'string') return { unsupported: [String(mediaText)] };
  const collapsed = collapseWhitespace(mediaText).trim();
  if (!collapsed) return null;
  const branches = splitTopLevelWithOffsets(collapsed, ',')
    .map((segment) => collapsed.slice(segment.start, segment.end).trim())
    .filter((branch) => branch.length > 0);
  if (branches.length === 0) return null;
  const results = branches.map((branch) => normalizeSingleMediaQuery(branch));
  if (results.some((result) => result === null)) return null;
  const firstKey = JSON.stringify(results[0]);
  if (results.every((result) => JSON.stringify(result) === firstKey)) return results[0];
  return { unsupported: [collapsed] };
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
const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|em|rem|%|vw|vh)$/;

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

function parseColor(lowerValue) {
  if (lowerValue === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, lowerValue)) {
    return parseHexColor(NAMED_COLORS[lowerValue]);
  }
  if (lowerValue.startsWith('#')) return parseHexColor(lowerValue);
  const match = /^(rgba?)\(([^()]*)\)$/.exec(lowerValue);
  if (match) return parseRgbFunction(match[2]);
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
 *   - length：normalized = { value, unit }（unit 含 px/em/rem/%/vw/vh，auto/none 时 value=null）
 *   - unit：normalized = { value, unit: '' }（无单位数值，如 opacity/z-index/font-weight）
 *   - enum：normalized = 小写关键字串
 *   - string：normalized = 去引号后的字符串内容
 *   - shorthand：normalized = 折叠空白后的原值
 *   - other：不支持的写法，normalized = null（保留 raw）
 */
export function normalizeDeclaration(prop, rawValue) {
  const rawProp = String(prop == null ? '' : prop).trim();
  const isCustom = rawProp.startsWith('--');
  const normalizedProp = isCustom ? rawProp : rawProp.toLowerCase();
  const raw = String(rawValue == null ? '' : rawValue);
  let cleaned = collapseWhitespace(raw).trim();
  cleaned = cleaned.replace(/;+\s*$/, '').trim();
  cleaned = cleaned.replace(/\s*!important\s*$/i, '').trim();
  cleaned = collapseWhitespace(cleaned).trim();
  const unsupported = { prop: normalizedProp, raw, kind: 'other', normalized: null };
  if (!normalizedProp || !cleaned) return unsupported;
  if (isCustom) return { prop: normalizedProp, raw, kind: 'other', normalized: cleaned };
  const lower = cleaned.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(lower)) return unsupported;

  const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(cleaned);
  if (quoted) {
    const inner = cleaned.slice(1, -1).replace(/\\(.)/g, '$1');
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
