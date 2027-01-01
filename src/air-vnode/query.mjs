/**
 * 选择器查询引擎：tag、#id、.class、[attr 及 = / ~= / |= / ^= / $= / *= 运算]、
 * `*` 与后代/`>`/`+`/`~` 组合、逗号列表、`:not(<列表>)`、`:first-child`、`:last-child`、
 * `:only-child`、`:nth-child(an+b|odd|even)`、`:nth-last-child(...)`、
 * `:first-of-type`/`:last-of-type`/`:only-of-type`、`:nth-of-type(...)`/`:nth-last-of-type(...)`、
 * `:empty`（无子元素与非空白文本）、`:root`（文档根元素）、`:scope`（作用域元素本身）、
 * `:hover`/`:active`/`:focus`/`:focus-visible`/`:focus-within`/`:visited`/`:target`、
 * `:checked`/`:disabled`/`:enabled`/`:required`/`:optional`/`:invalid`/`:valid`/
 * `:in-range`/`:out-of-range`/`:indeterminate`/`:default`/`:placeholder-shown` 等状态伪类。
 * 关系伪类（M798）：`:is(...)`/`:where(...)`/`:matches(...)` 选择器列表、
 * `:has(<rel>)` 相对选择器（前导 `>`/`+`/`~` 或后代）、`:not(<列表>)` 与
 * `:nth-*(An+B of <selector>)` 子句均展开匹配；`:has` 的兄弟/子代锚定按相对
 * 选择器规范以自身为锚点求值。
 *
 * M827 补齐：`:lang(...)`/`:dir(...)`/`:link`/`:any-link`/`:local-link`
 *（:lang 按最近 lang 祖先前缀匹配、:dir 按 dir 链、链接族按 href 在场；
 * :visited 仅 _pseudo 强制）。其余合法未实现的伪类不抛错，按「不匹配」处理
 *（querySelector 返回 null，querySelectorAll 返回空列表）。
 *
 * 语法错误抛 SelectorSyntaxError（TypeError 子类，带 code='ERR_SELECTOR_SYNTAX'）。
 * 编译结果按选择器字符串缓存；未绑定查询内核时仅文档级单 `#id` querySelector 走
 * id 索引快路径（getElementById 结果复核 id 属性；querySelectorAll 与元素作用域
 * 查询恒走树遍历，重复 id 与克隆模板场景与 DOM 树扫描语义一致）。
 * `<template>` 内容惰性（M614）：文档/祖先作用域查询跳过 template 子树，
 * 仅 template 自身作用域与其 content 视图可查到内容元素。
 *
 * M451/M533（kernel-first）：查询入口在注入 Rust selector-query 内核适配器（document 的
 * setQueryCoreProvider 或模块级 setQueryKernelProvider）时，所有公开选择器入口
 * （querySelector/querySelectorAll/matches/closest 及 getElementsBy* 的 collect 走查）
 * 一律走 air_style_selector_query（ALL/FIRST/MATCHES/CLOSEST）；#id / 裸标签 / idList
 * JS 快路径不再参与。绑定内核时快照编码失败（外部假节点/Vq1EncodeError）或 program
 * 不可用一律抛类型化错误（QueryCoreAdapterError / Vq1EncodeError），不回退 JS 匹配器；
 * 仅当 resolveQueryCoreAdapter(root) 返回 null（未绑定/核心无 selector-query 导出面）
 * 时才走下方 JS 匹配器 oracle。
 *
 * M497：绑定内核且核心带 selector-parse 导出面时，绑定路径的选择器解析与
 * 编译（parseSelectorGroup / parseComplexSelector / compileSelector 及
 * queryOne/queryAll/matchesElement/closestMatch 的预校验）全部改走 Rust
 * 选择器解析器（dialect 1），不再先跑 JS 解析体；内核语法错误映射为
 * SelectorSyntaxError（code ERR_SELECTOR_SYNTAX、.selector、可选 position），
 * 不回退 JS 解析。未绑定（无 provider）时保留下方 JS 解析 oracle。
 */
import { parseClassList, tagUpperMatches } from './helpers.mjs';
import {
  readAttr,
  hasAttr,
  hasPseudo,
  isDisabled,
  isChecked,
  isDisableable,
  READ_WRITE_EXCLUDED_INPUT_TYPES,
  inputTypeOf,
  isContentEditableTrue,
  isDefaultElement,
} from './query-state.mjs';
import {
  QUERY_CORE_ADAPTER_ERROR,
  QUERY_KERNEL_MODE,
  QueryCoreAdapterError,
  resolveQueryCoreAdapter,
  resolveQuerySelectorParser,
} from './query-core-adapter.mjs';
import { encodeVq1Snapshot, Vq1EncodeError, VQ1_NO_INDEX } from './vq1-encode.mjs';
export { hasAttrFastOk } from './query-state.mjs';

export class SelectorSyntaxError extends TypeError {
  constructor(message, selector) {
    super(message);
    this.name = 'SelectorSyntaxError';
    this.code = 'ERR_SELECTOR_SYNTAX';
    if (selector !== undefined) this.selector = selector;
  }
}

function isElement(n) { return !!(n && n.nodeType === 1); }
function isHexDigit(ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
}
/**
 * 跳过一个 CSS 转义（供扫描器使用，不解码）：后跟 1–6 位十六进制时连带跳过
 * 一个终止空白（CSS Syntax L3），否则跳过 `\` 与下一个字符（或串尾单个 `\`）。
 * 与 readCssEscape 的消费语义保持一致，避免切分边界误判组合符。
 */
function skipEscapeEnd(s, i) {
  if (i + 1 >= s.length) return i + 1;
  if (!isHexDigit(s[i + 1])) return i + 2;
  let j = i + 1;
  let count = 0;
  while (j < s.length && count < 6 && isHexDigit(s[j])) { j++; count++; }
  if (j < s.length && /\s/.test(s[j])) j++;
  return j;
}
/** CSS 反斜杠转义：支持 `\:` 这类单字符转义与 1–6 位十六进制转义（可带一个尾随空白）。 */
function readCssEscape(s, i) {
  if (i + 1 >= s.length) return { ch: '', next: i + 1 };
  const next = s[i + 1];
  if (/[0-9a-fA-F]/.test(next)) {
    let j = i + 1;
    let hex = '';
    while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) { hex += s[j]; j++; }
    if (j < s.length && /\s/.test(s[j])) j++;
    const cp = parseInt(hex, 16);
    const ch = cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\uFFFD';
    return { ch, next: j };
  }
  return { ch: next, next: i + 2 };
}
function isIdentChar(ch) {
  if (!ch) return false;
  if (ch.charCodeAt(0) >= 0x80) return true;
  return /[A-Za-z0-9_-]/.test(ch);
}
/** 读取 CSS 标识符（支持非 ASCII 字符与反斜杠转义），返回解码后的值。 */
function readIdent(s, start) {
  let i = start;
  let out = '';
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const esc = readCssEscape(s, i);
      out += esc.ch;
      i = esc.next;
      continue;
    }
    if (!isIdentChar(c)) break;
    out += c;
    i++;
  }
  return { value: out, end: i };
}

export function parseAttrSelector(inner, selector) {
  const s = String(inner).trim();
  const n = s.length;
  let i = 0;
  let name = '';
  while (i < n) {
    const c = s[i];
    if (c === '\\') {
      const esc = readCssEscape(s, i);
      name += esc.ch;
      i = esc.next;
      continue;
    }
    if (/\s/.test(c) || c === '=' || c === '~' || c === '^' || c === '$' || c === '*' || c === '|' || c === ']') break;
    name += c;
    i++;
  }
  if (!name) throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
  while (i < n && /\s/.test(s[i])) i++;
  if (i >= n) return { name, op: null, value: null, caseInsensitive: false };
  let op;
  const two = s.slice(i, i + 2);
  if (two === '~=' || two === '|=' || two === '^=' || two === '$=' || two === '*=') { op = two; i += 2; }
  else if (s[i] === '=') { op = '='; i += 1; }
  else throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
  while (i < n && /\s/.test(s[i])) i++;
  if (i >= n) throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
  let value = '';
  const q = s[i];
  if (q === '"' || q === "'") {
    i++;
    let closed = false;
    while (i < n) {
      const c = s[i];
      if (c === '\\') {
        const esc = readCssEscape(s, i);
        value += esc.ch;
        i = esc.next;
        continue;
      }
      if (c === q) { closed = true; i++; break; }
      value += c;
      i++;
    }
    if (!closed) throw new SelectorSyntaxError(`unterminated string in attribute selector [${inner}]`, selector);
  } else {
    while (i < n) {
      const c = s[i];
      if (c === '\\') {
        const esc = readCssEscape(s, i);
        value += esc.ch;
        i = esc.next;
        continue;
      }
      if (/\s/.test(c)) break;
      value += c;
      i++;
    }
    if (value === '') throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
  }
  while (i < n && /\s/.test(s[i])) i++;
  let caseInsensitive = false;
  if (i < n) {
    const flag = s.slice(i).toLowerCase();
    if (flag !== 'i' && flag !== 's') {
      throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
    }
    caseInsensitive = flag === 'i';
  }
  return { name, op, value, caseInsensitive };
}

export function parseNth(arg, selector) {
  const s = String(arg == null ? '' : arg).trim().toLowerCase().replace(/\s+/g, '');
  if (s === '') throw new SelectorSyntaxError('empty :nth-child() argument', selector);
  if (s === 'odd') return { a: 2, b: 1 };
  if (s === 'even') return { a: 2, b: 0 };
  if (/^[+-]?\d+$/.test(s)) return { a: 0, b: Number(s) };
  const m = /^([+-]?\d*)n(?:([+-]\d+))?$/.exec(s);
  if (!m) throw new SelectorSyntaxError(`invalid :nth-child() argument "${arg}"`, selector);
  let a;
  if (m[1] === '' || m[1] === '+') a = 1;
  else if (m[1] === '-') a = -1;
  else a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : 0;
  return { a, b };
}
/** 拆分 :nth-child() 的 `An+B of <selector>` 子句（M798）：返回
 *  { nthText, ofText } 或 null（无顶层 `of` 词元时）。多个顶层 `of` 视为
 *  语法错误（由调用方 parseNth 兜底抛错时先在此拦截）。 */
function splitNthOfClause(text) {
  const s = String(text == null ? '' : text);
  let depth = 0;
  let quote = null;
  let token = '';
  let tokenStart = 0;
  const hits = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      const end = skipEscapeEnd(s, i);
      if (token === '') tokenStart = i;
      token += s.slice(i, end);
      i = end - 1;
      continue;
    }
    if (quote) { token += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { if (token === '') tokenStart = i; quote = c; token += c; continue; }
    if (c === '(' || c === '[') { if (token === '') tokenStart = i; depth++; token += c; continue; }
    if (c === ')' || c === ']') { depth--; token += c; continue; }
    if (depth === 0 && /\s/.test(c)) {
      if (token.toLowerCase() === 'of') hits.push({ start: tokenStart, end: i });
      token = '';
      continue;
    }
    if (token === '') tokenStart = i;
    token += c;
  }
  if (token.toLowerCase() === 'of') hits.push({ start: tokenStart, end: s.length });
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new SelectorSyntaxError(`invalid :nth-child() argument "${text}"`, text);
  const [hit] = hits;
  return { nthText: s.slice(0, hit.start).trim(), ofText: s.slice(hit.end).trim() };
}
function matchNth(index1Based, a, b) {
  if (a === 0) return index1Based === b;
  const diff = index1Based - b;
  if (diff % a !== 0) return false;
  return diff / a >= 0;
}

const STATE_PSEUDOS = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within', 'visited', 'target',
  'checked', 'disabled', 'enabled', 'required', 'optional', 'indeterminate',
  'default', 'read-only', 'read-write', 'placeholder-shown', 'autofill',
  'user-invalid', 'user-valid', 'valid', 'invalid', 'in-range', 'out-of-range',
  'link', 'any-link', 'local-link',
]);
const STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child', 'nth-child', 'nth-last-child',
  'first-of-type', 'last-of-type', 'only-of-type', 'nth-of-type', 'nth-last-of-type',
  'empty', 'root', 'scope',
]);

function findClosingBracket(s, start, selector) {
  let quote = null;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i = skipEscapeEnd(s, i) - 1; continue; }
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ']') return i;
  }
  throw new SelectorSyntaxError('unterminated "[" in selector', selector);
}
function findClosingParen(s, openIdx, selector) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { i = skipEscapeEnd(s, i) - 1; continue; }
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  throw new SelectorSyntaxError('unterminated "(" in selector', selector);
}

export function parseCompound(text, selector) {
  const compound = { tag: null, id: null, classes: [], attrs: [], pseudos: [], unsupported: false };
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '*') { compound.tag = '*'; i++; continue; }
    if (ch === '#') {
      const r = readIdent(s, i + 1);
      if (!r.value) throw new SelectorSyntaxError(`invalid id selector in "${text}"`, selector);
      compound.id = r.value; i = r.end; continue;
    }
    if (ch === '.') {
      const r = readIdent(s, i + 1);
      if (!r.value) throw new SelectorSyntaxError(`invalid class selector in "${text}"`, selector);
      compound.classes.push(r.value); i = r.end; continue;
    }
    if (ch === '[') {
      const end = findClosingBracket(s, i, selector);
      compound.attrs.push(parseAttrSelector(s.slice(i + 1, end), selector));
      i = end + 1; continue;
    }
    if (ch === ':') {
      const rest = s.slice(i);
      if (rest[1] === ':') {
        // 伪元素：合法选择器语法，但元素匹配恒不成立（不抛错）。
        const m = /^::([\w-]+)/.exec(rest);
        if (!m) throw new SelectorSyntaxError(`invalid pseudo-element in "${text}"`, selector);
        let consumed = m[0].length;
        if (rest[consumed] === '(') consumed = findClosingParen(rest, consumed, selector) + 1;
        compound.unsupported = true;
        i += consumed; continue;
      }
      const m = /^:([\w-]+)/.exec(rest);
      if (!m) throw new SelectorSyntaxError(`invalid pseudo-class in "${text}"`, selector);
      const name = m[1].toLowerCase();
      let consumed = m[0].length;
      let arg = null;
      if (rest[consumed] === '(') {
        const close = findClosingParen(rest, consumed, selector);
        arg = rest.slice(consumed + 1, close).trim();
        consumed = close + 1;
      }
      if (name === 'not' || name === 'is' || name === 'where' || name === 'matches') {
        // M798：:not/:is/:where 接受选择器列表（含复杂选择器），逐成员解析为
        // complex groups 供匹配期求值；空参数/空成员为语法错误。
        if (arg == null || arg === '') throw new SelectorSyntaxError(`:${name}() requires a selector argument`, selector);
        const memberTexts = splitTopLevel(arg, ',').map((t) => t.trim());
        if (memberTexts.some((t) => t === '')) throw new SelectorSyntaxError(`:${name}() has an empty selector in its list`, selector);
        const groups = memberTexts.map((t) => parseComplexSelector(t, selector));
        compound.pseudos.push({ name, groups });
      } else if (name === 'has') {
        // M798：:has(<relative-selector-list>)。每成员以前导组合符锚定（缺省后代）。
        if (arg == null || arg === '') throw new SelectorSyntaxError(':has() requires a selector argument', selector);
        const memberTexts = splitTopLevel(arg, ',').map((t) => t.trim());
        if (memberTexts.some((t) => t === '')) throw new SelectorSyntaxError(':has() has an empty selector in its list', selector);
        const rels = memberTexts.map((t) => {
          let comb = ' ';
          let body = t;
          const lead = /^([>+~])\s*/.exec(body);
          if (lead) { comb = lead[1]; body = body.slice(lead[0].length); if (!body) throw new SelectorSyntaxError(':has() relative selector must not end with a combinator', selector); }
          return { combinator: comb, parts: parseComplexSelector(body, selector) };
        });
        compound.pseudos.push({ name, rels });
      } else if (name === 'lang' || name === 'dir') {
        // M827：:lang(<ident|string>) / :dir(ltr|rtl)；空参或 :dir 非法关键字为语法错误。
        if (arg == null || arg === '') throw new SelectorSyntaxError(`:${name}() requires an argument`, selector);
        let langArg = arg;
        if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
          langArg = arg.slice(1, -1);
        }
        if (name === 'dir' && !/^(ltr|rtl)$/i.test(langArg.trim())) {
          throw new SelectorSyntaxError(`:dir() argument must be ltr or rtl in "${text}"`, selector);
        }
        compound.pseudos.push({ name, arg: langArg });
      } else if (name === 'first-child' || name === 'last-child' || name === 'only-child'
        || name === 'first-of-type' || name === 'last-of-type' || name === 'only-of-type'
        || name === 'empty' || name === 'root' || name === 'scope') {
        if (arg !== null) throw new SelectorSyntaxError(`:${name} takes no argument`, selector);
        compound.pseudos.push({ name });
      } else if (name === 'nth-child' || name === 'nth-last-child' || name === 'nth-of-type' || name === 'nth-last-of-type') {
        if (arg == null || arg === '') throw new SelectorSyntaxError(`:${name}() requires an argument`, selector);
        // M798：`An+B of <selector>` 子句——拆出 An+B 与 of 后选择器列表，
        // 匹配期在兄弟序列中先按 of 选择器过滤再按 An+B 计位。
        const ofGroup = splitNthOfClause(arg);
        if (ofGroup) {
          const nth = parseNth(ofGroup.nthText, selector);
          const ofTexts = splitTopLevel(ofGroup.ofText, ',').map((t) => t.trim());
          if (ofTexts.some((t) => t === '')) throw new SelectorSyntaxError(`:${name}() of clause has an empty selector`, selector);
          const ofGroups = ofTexts.map((t) => parseComplexSelector(t, selector));
          compound.pseudos.push({ name, a: nth.a, b: nth.b, ofGroups });
        } else {
          const nth = parseNth(arg, selector);
          compound.pseudos.push({ name, a: nth.a, b: nth.b });
        }
      } else if (STATE_PSEUDOS.has(name)) {
        if (arg !== null) throw new SelectorSyntaxError(`:${name} takes no argument`, selector);
        compound.pseudos.push({ name });
      } else {
        // 合法但未实现的伪类（如 :dir(...)、未知伪类）：不抛错，按不匹配处理。
        compound.unsupported = true;
      }
      i += consumed; continue;
    }
    const m = /^[a-zA-Z][\w-]*/.exec(s.slice(i));
    if (m) { compound.tag = m[0].toUpperCase(); i += m[0].length; continue; }
    throw new SelectorSyntaxError(`unsupported selector syntax at "${s.slice(i)}" in "${text}"`, selector);
  }
  return compound;
}
function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      const end = skipEscapeEnd(text, i);
      cur += text.slice(i, end);
      i = end - 1;
      continue;
    }
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
/** DOMString 转换（WebIDL）：null→"null"、undefined→"undefined"，不匹配而非空选择器抛错。 */
function toSelectorString(selector) {
  if (typeof selector === 'symbol') throw new SelectorSyntaxError('selector must not be a Symbol', selector);
  return String(selector);
}

// ---- M497 kernel-backed selector parse routing ----
// When a query core adapter with the selector-parse surface is bound (document
// `setQueryCoreProvider` for root-scoped queries, or module
// `setQueryKernelProvider` for the standalone parse/compile exports), selector
// AST production runs through the Rust selector parser (dialect 1) instead of
// the JS oracle body below. Kernel syntax errors map to SelectorSyntaxError;
// other kernel/ABI errors propagate fail-closed (QueryCoreAdapterError). The
// JS oracle bodies stay as the unbound path.
let JS_SELECTOR_PARSE_COUNT = 0;

/** Diagnostic counter: number of times the JS selector parser oracle body ran. */
export function selectorJsParseCount() { return JS_SELECTOR_PARSE_COUNT; }
export function resetSelectorJsParseCount() { JS_SELECTOR_PARSE_COUNT = 0; }

function toSelectorSyntaxErrorFromKernel(err, selectorArg) {
  if (!(err instanceof QueryCoreAdapterError)) return null;
  if (err.code !== QUERY_CORE_ADAPTER_ERROR.SELECTOR_SYNTAX) return null;
  const mapped = new SelectorSyntaxError(err.message, selectorArg);
  if (typeof err.position === 'number') mapped.position = err.position;
  if (err.kernelStatus !== undefined) mapped.kernelStatus = err.kernelStatus;
  if (err.kernelPosition !== undefined) mapped.kernelPosition = err.kernelPosition;
  return mapped;
}

function hasUnpairedSurrogateText(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

/**
 * Parse `selector` with the bound kernel selector parser (query dialect).
 * Returns the query.mjs-shaped group array, `null` when no kernel parser is
 * bound (caller runs the JS oracle), and throws SelectorSyntaxError on kernel
 * syntax errors (never falls back to the JS parser).
 */
function kernelParseSelectorGroup(selector, selectorArg) {
  const parser = resolveQuerySelectorParser(null);
  if (!parser) return null;
  const key = toSelectorString(selector);
  if (hasUnpairedSurrogateText(key)) return null;
  try {
    return parser.parseSelectorGroup(key);
  } catch (err) {
    if (err && err.name === 'SelectorSyntaxError' && err.code === 'ERR_SELECTOR_SYNTAX') {
      const mapped = new SelectorSyntaxError(err.message, selectorArg === undefined ? selector : selectorArg);
      if (typeof err.position === 'number') mapped.position = err.position;
      if (err.kernelStatus !== undefined) mapped.kernelStatus = err.kernelStatus;
      if (err.kernelPosition !== undefined) mapped.kernelPosition = err.kernelPosition;
      throw mapped;
    }
    throw err;
  }
}

// 纯选择器字符串解析 memo（M636 HOT04）：只缓存与 DOM 无关的解析产物，
// 上限 512；缓存 AST 深冻结，调用方篡改抛 TypeError 而非污染缓存。
const MAX_SELECTOR_PARSE_MEMO = 512;
const SELECTOR_GROUP_PARSE_MEMO = new Map();
const SELECTOR_COMPLEX_PARSE_MEMO = new Map();
function deepFreezeSelectorAst(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreezeSelectorAst(value[i]);
  } else {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) deepFreezeSelectorAst(value[keys[i]]);
  }
  return Object.freeze(value);
}
function memoPutSelectorAst(memo, key, value) {
  if (memo.size >= MAX_SELECTOR_PARSE_MEMO) memo.clear();
  memo.set(key, value);
  return value;
}
function jsParseSelectorGroup(selector) {
  JS_SELECTOR_PARSE_COUNT++;
  const s = toSelectorString(selector).trim();
  if (!s) throw new SelectorSyntaxError('selector must not be empty', selector);
  const hit = SELECTOR_GROUP_PARSE_MEMO.get(s);
  if (hit !== undefined) return hit;
  const groups = splitTopLevel(s, ',').map((part) => {
    const t = part.trim();
    if (!t) throw new SelectorSyntaxError('empty selector in list', selector);
    return jsParseComplexSelector(t, selector);
  });
  return memoPutSelectorAst(SELECTOR_GROUP_PARSE_MEMO, s, deepFreezeSelectorAst(groups));
}
export function parseSelectorGroup(selector) {
  const kernelGroups = kernelParseSelectorGroup(selector);
  if (kernelGroups !== null) return kernelGroups;
  return jsParseSelectorGroup(selector);
}
/** 解析一个复杂选择器为 [{combinator, compound}]，首项 combinator 为 null。 */
// HOTB11: selector-token micro-helper scans char codes so the tokenizer does
// not allocate a one-char string per character. ASCII whitespace matches the
// JS \s set directly; non-ASCII falls back to the regex to keep \s parity.
function isSelectorWsCode(c) {
  return c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(String.fromCharCode(c)));
}
function jsParseComplexSelector(text, selector) {
  JS_SELECTOR_PARSE_COUNT++;
  const s = String(text);
  const hit = SELECTOR_COMPLEX_PARSE_MEMO.get(s);
  if (hit !== undefined) return hit;
  const parts = [];
  let i = 0;
  let combinator = null;
  while (i < s.length) {
    const cc = s.charCodeAt(i);
    if (isSelectorWsCode(cc)) { i++; continue; }
    if (cc === 62 || cc === 43 || cc === 126) {
      const ch = s[i];
      if (parts.length === 0) throw new SelectorSyntaxError(`selector must not start with combinator "${ch}"`, selector);
      if (combinator !== null) throw new SelectorSyntaxError(`duplicate combinator in "${text}"`, selector);
      combinator = ch; i++; continue;
    }
    // 读取一个 compound（直到空白或组合符，括号/引号/转义内除外）
    const start = i;
    let depth = 0; let quote = 0;
    while (i < s.length) {
      const cc = s.charCodeAt(i);
      if (cc === 92) { i = skipEscapeEnd(s, i); continue; }
      if (quote !== 0) { if (cc === quote) quote = 0; i++; continue; }
      if (cc === 34 || cc === 39) { quote = cc; i++; continue; }
      if (cc === 40 || cc === 91) { depth++; i++; continue; }
      if (cc === 41 || cc === 93) { depth--; i++; continue; }
      if (depth === 0 && (cc === 62 || cc === 43 || cc === 126 || isSelectorWsCode(cc))) break;
      i++;
    }
    const compoundText = s.slice(start, i);
    if (!compoundText) throw new SelectorSyntaxError(`invalid selector "${text}"`, selector);
    const comb = parts.length === 0 ? null : (combinator || ' ');
    parts.push({ combinator: comb, compound: parseCompound(compoundText, selector) });
    combinator = null;
  }
  if (combinator !== null) throw new SelectorSyntaxError(`selector "${text}" ends with a combinator`, selector);
  if (parts.length === 0) throw new SelectorSyntaxError('empty selector', selector);
  return memoPutSelectorAst(SELECTOR_COMPLEX_PARSE_MEMO, s, deepFreezeSelectorAst(parts));
}
export function parseComplexSelector(text, selector) {
  const kernelGroups = kernelParseSelectorGroup(text, selector);
  if (kernelGroups !== null) {
    if (kernelGroups.length === 1) return kernelGroups[0];
    if (kernelGroups.length > 1) throw new SelectorSyntaxError(`unsupported selector syntax at "," in "${text}"`, selector);
    throw new SelectorSyntaxError('empty selector', selector);
  }
  return jsParseComplexSelector(text, selector);
}

// ---- 编译缓存 ----
const MAX_SELECTOR_CACHE = 2048;
const COMPILED_SELECTOR_CACHE = new Map();
export function clearSelectorCache() { COMPILED_SELECTOR_CACHE.clear(); }
export function selectorCacheSize() { return COMPILED_SELECTOR_CACHE.size; }
function compileIdList(groups) {
  const ids = [];
  for (const parts of groups) {
    if (parts.length !== 1) return null;
    const c = parts[0].compound;
    if (c.unsupported || c.tag !== null || c.classes.length || c.attrs.length || c.pseudos.length || c.id === null) return null;
    ids.push(c.id);
  }
  return ids.length ? ids : null;
}
export function compileSelector(selector) {
  const key = toSelectorString(selector);
  const cached = COMPILED_SELECTOR_CACHE.get(key);
  if (cached) return cached;
  let groups;
  try {
    groups = parseSelectorGroup(key);
  } catch (err) {
    if (err instanceof SelectorSyntaxError && err.selector === undefined) err.selector = key;
    throw err;
  }
  const idList = compileIdList(groups);
  if (idList) Object.freeze(idList);
  const compiled = Object.freeze({ groups, idList, source: key });
  if (COMPILED_SELECTOR_CACHE.size >= MAX_SELECTOR_CACHE) COMPILED_SELECTOR_CACHE.clear();
  COMPILED_SELECTOR_CACHE.set(key, compiled);
  return compiled;
}

let activeSiblingCache = null;

function withQuerySiblingCache(fn) {
  const prev = activeSiblingCache;
  const cache = prev || new Map();
  activeSiblingCache = cache;
  try {
    return fn(cache);
  } finally {
    activeSiblingCache = prev;
    if (prev === null) cache.clear();
  }
}

function parentSiblingInfo(parent, cache) {
  let info = cache.get(parent);
  if (info !== undefined) return info;
  const kids = parent.childNodes || [];
  const els = [];
  const positions = new Map();
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.nodeType === 1) {
      if (!positions.has(c)) positions.set(c, els.length);
      els.push(c);
    }
  }
  info = { els, positions, domPos: null, types: new Map(), ofCache: new Map() };
  cache.set(parent, info);
  return info;
}

function parentDomPosition(info, parent, el) {
  let domPos = info.domPos;
  if (domPos === null) {
    domPos = new Map();
    const kids = parent.childNodes || [];
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (domPos.get(c) === undefined) domPos.set(c, i);
    }
    info.domPos = domPos;
  }
  const d = domPos.get(el);
  return d === undefined ? -1 : d;
}

function parentTypeInfo(info, tag) {
  let t = info.types.get(tag);
  if (t !== undefined) return t;
  const els = [];
  const positions = new Map();
  const sibs = info.els;
  for (let i = 0; i < sibs.length; i++) {
    const s = sibs[i];
    if (tagUpperMatches(s, tag)) {
      if (!positions.has(s)) positions.set(s, els.length);
      els.push(s);
    }
  }
  t = { els, positions, ofCache: new Map() };
  info.types.set(tag, t);
  return t;
}

function elementSiblings(el, cache = new Map()) {
  if (!el.parentNode) return [el];
  return parentSiblingInfo(el.parentNode, cache).els;
}
function sameTypeSiblings(el, cache = new Map()) {
  if (!el.parentNode) return [el];
  const tag = String(el.tagName || '').toUpperCase();
  return parentTypeInfo(parentSiblingInfo(el.parentNode, cache), tag).els;
}
function elementIndexOf(el, cache = new Map()) {
  if (!el.parentNode) return 0;
  const info = parentSiblingInfo(el.parentNode, cache);
  const idx = info.positions.get(el);
  return idx === undefined ? -1 : idx;
}
function elementCountOf(el, cache = new Map()) {
  if (!el.parentNode) return 1;
  return parentSiblingInfo(el.parentNode, cache).els.length;
}
function typeIndexOf(el, cache = new Map()) {
  if (!el.parentNode) return 0;
  const tag = String(el.tagName || '').toUpperCase();
  const t = parentTypeInfo(parentSiblingInfo(el.parentNode, cache), tag);
  const idx = t.positions.get(el);
  return idx === undefined ? -1 : idx;
}
function typeCountOf(el, cache = new Map()) {
  if (!el.parentNode) return 1;
  const tag = String(el.tagName || '').toUpperCase();
  return parentTypeInfo(parentSiblingInfo(el.parentNode, cache), tag).els.length;
}
function prevElementSibling(el, cache = new Map()) {
  const parent = el.parentNode;
  if (!parent) return null;
  const kids = parent.childNodes;
  if (!kids) return null;
  if (Array.isArray(kids)) {
    const info = parentSiblingInfo(parent, cache);
    const pos = info.positions.get(el);
    return pos !== undefined && pos - 1 >= 0 ? info.els[pos - 1] : null;
  }
  for (let i = parentDomPosition(parentSiblingInfo(parent, cache), parent, el) - 1; i >= 0; i--) {
    if (isElement(kids[i])) return kids[i];
  }
  return null;
}
function nthOfMatches(el, sibs, p, scopeRoot, fromEnd, ownerInfo, cache) {
  let byScope = ownerInfo.ofCache.get(p.ofGroups);
  if (byScope === undefined) {
    byScope = new Map();
    ownerInfo.ofCache.set(p.ofGroups, byScope);
  }
  let entry = byScope.get(scopeRoot);
  if (entry === undefined) {
    const firstIndex = new Map();
    let count = 0;
    for (let i = 0; i < sibs.length; i++) {
      const s = sibs[i];
      if (matchesAnyGroup(s, p.ofGroups, scopeRoot, cache)) {
        if (!firstIndex.has(s)) firstIndex.set(s, count + 1);
        count++;
      }
    }
    entry = { firstIndex, count };
    byScope.set(scopeRoot, entry);
  }
  const pos1 = entry.firstIndex.get(el);
  if (pos1 === undefined) return false;
  return matchNth(fromEnd ? entry.count - pos1 + 1 : pos1, p.a, p.b);
}
function matchesPseudo(el, p, scopeRoot, cache = new Map()) {
  if (p.name === 'not') {
    if (p.groups) return !matchesAnyGroup(el, p.groups, scopeRoot, cache);
    return !matchesCompound(el, p.arg, scopeRoot, cache);
  }
  if (p.name === 'is' || p.name === 'where' || p.name === 'matches') {
    return matchesAnyGroup(el, p.groups, scopeRoot, cache);
  }
  if (p.name === 'has') {
    return p.rels.some((rel) => matchesHasRelative(el, rel, scopeRoot, cache));
  }
  // 结构伪类（M32）：单次查询内 per-parent 兄弟索引缓存；ofGroups 分支缓存过滤序。
  if (p.name === 'first-child') return elementIndexOf(el, cache) === 0;
  if (p.name === 'last-child') { const i = elementIndexOf(el, cache); return i >= 0 && i === elementCountOf(el, cache) - 1; }
  if (p.name === 'only-child') return elementIndexOf(el, cache) === 0 && elementCountOf(el, cache) === 1;
  if (p.name === 'nth-child' || p.name === 'nth-last-child') {
    if (!p.ofGroups) {
      const i = elementIndexOf(el, cache);
      return matchNth(p.name === 'nth-child' ? i + 1 : elementCountOf(el, cache) - i, p.a, p.b);
    }
    const sibs = elementSiblings(el, cache);
    const owner = el.parentNode ? parentSiblingInfo(el.parentNode, cache) : { ofCache: new Map() };
    return nthOfMatches(el, sibs, p, scopeRoot, p.name === 'nth-last-child', owner, cache);
  }
  if (p.name === 'first-of-type') return typeIndexOf(el, cache) === 0;
  if (p.name === 'last-of-type') { const i = typeIndexOf(el, cache); return i >= 0 && i === typeCountOf(el, cache) - 1; }
  if (p.name === 'only-of-type') return typeIndexOf(el, cache) === 0 && typeCountOf(el, cache) === 1;
  if (p.name === 'nth-of-type' || p.name === 'nth-last-of-type') {
    if (!p.ofGroups) {
      const i = typeIndexOf(el, cache);
      return matchNth(p.name === 'nth-of-type' ? i + 1 : typeCountOf(el, cache) - i, p.a, p.b);
    }
    const tag = String(el.tagName || '').toUpperCase();
    const sibs = el.parentNode ? parentTypeInfo(parentSiblingInfo(el.parentNode, cache), tag).els : [el];
    const owner = el.parentNode ? parentTypeInfo(parentSiblingInfo(el.parentNode, cache), tag) : { ofCache: new Map() };
    return nthOfMatches(el, sibs, p, scopeRoot, p.name === 'nth-last-of-type', owner, cache);
  }
  if (p.name === 'empty') {
    for (const c of el.childNodes || []) {
      if (c.nodeType === 1) return false;
      if (c.nodeType === 3 && String(c.data ?? '').length > 0) return false;
    }
    return true;
  }
  if (p.name === 'root') {
    const doc = el.ownerDocument;
    return !!(doc && doc.documentElement === el);
  }
  if (p.name === 'scope') {
    if (scopeRoot) return el === scopeRoot;
    const doc = el.ownerDocument;
    return !!(doc && doc.documentElement === el);
  }
  if (p.name === 'checked') return isChecked(el);
  if (p.name === 'disabled') return isDisableable(el) && isDisabled(el);
  if (p.name === 'enabled') return isDisableable(el) && !isDisabled(el);
  // M751: :required/:optional 只命中可校验候选族（input 非 hidden/submit/reset/
  // button/image、textarea、select；button 不在内），:read-only/:read-write
  // 按 Selectors L4 §12.1.2 可编辑性分（见下方分支）。伪态注入（_pseudo）仍可
  // 强制命中，与 :checked/:disabled 同口径；disabled 本身不改变 :required 归属。
  if (p.name === 'required') {
    if (hasPseudo(el, 'required')) return true;
    if (!hasAttr(el, 'required')) return false;
    const t = el._tagLower;
    if (t === 'textarea' || t === 'select') return true;
    if (t !== 'input') return false;
    const it = String((el._attrs && el._attrs.get('type')) || 'text').toLowerCase();
    return it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image';
  }
  if (p.name === 'optional') {
    if (hasPseudo(el, 'optional')) return true;
    const t = el._tagLower;
    let candidate = t === 'textarea' || t === 'select';
    if (t === 'input') {
      const it = String((el._attrs && el._attrs.get('type')) || 'text').toLowerCase();
      candidate = it !== 'hidden' && it !== 'submit' && it !== 'reset' && it !== 'button' && it !== 'image';
    }
    if (!candidate) return false;
    return !(hasPseudo(el, 'required') || hasAttr(el, 'required'));
  }
  if (p.name === 'read-only' || p.name === 'read-write') {
    // M751 r2：先判可编辑性（:read-write 候选），:read-only 为其补集
    // （disabled/readonly 候选、checkbox/submit 等不可编辑类型、普通元素）。
    // 显式 _pseudo 注入仍强制命中对应一侧，且两侧互斥。
    if (hasPseudo(el, 'read-write')) return p.name === 'read-write';
    if (hasPseudo(el, 'read-only')) return p.name === 'read-only';
    let writable = false;
    const t = el._tagLower;
    if (t === 'textarea') {
      writable = !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (t === 'input') {
      const it = inputTypeOf(el);
      writable = !READ_WRITE_EXCLUDED_INPUT_TYPES.has(it) && !hasAttr(el, 'readonly') && !isDisabled(el);
    } else if (isContentEditableTrue(el)) {
      // contenteditable 元素在 disabled fieldset 内仍可编辑（无 disabled 语义），
      // 故此处不查 isDisabled；仅祖先 false 态关闭可编辑（inherit 链已在 helper 内解析）。
      writable = true;
    }
    return p.name === 'read-write' ? writable : !writable;
  }
  if (p.name === 'focus' || p.name === 'focus-visible') {
    if (hasPseudo(el, p.name)) return true;
    const doc = el.ownerDocument;
    return !!(doc && doc.activeElement === el);
  }
  if (p.name === 'focus-within') {
    if (hasPseudo(el, p.name)) return true;
    const doc = el.ownerDocument;
    const active = doc ? doc.activeElement : null;
    if (!active) return false;
    if (active === el) return true;
    return typeof el.contains === 'function' && el.contains(active);
  }
  // :valid/:invalid（M798）：与 nodes.mjs willValidate 同候选族（input/textarea/
  // select/button 且非 barred）；validity.valid 派生。非候选恒双不命中。
  // :in-range/:out-of-range：仅 number/range 且有 min/max/step 数值约束时，
  // 数值落入 [min,max]（含端点、step 不计）为 in-range；无可比约束双不命中。
  // :indeterminate/:default/:placeholder-shown 同口径派生；_pseudo 注入优先强制。
  if (p.name === 'valid' || p.name === 'invalid') {
    if (hasPseudo(el, p.name)) return true;
    if (!el || typeof el.willValidate !== 'boolean' || !el.validity) return false;
    if (!el.willValidate) return false;
    return p.name === 'valid' ? el.validity.valid === true : el.validity.valid !== true;
  }
  if (p.name === 'in-range' || p.name === 'out-of-range') {
    if (hasPseudo(el, p.name)) return true;
    if (!el || el._tagLower !== 'input') return false;
    const it = inputTypeOf(el);
    if (it !== 'number' && it !== 'range') return false;
    if (el.value === '' || el.value === undefined || el.value === null) return false;
    const num = Number(el.value);
    if (!Number.isFinite(num)) return false;
    const minRaw = readAttr(el, 'min');
    const maxRaw = readAttr(el, 'max');
    const minN = minRaw != null && String(minRaw).trim() !== '' ? Number(minRaw) : NaN;
    const maxN = maxRaw != null && String(maxRaw).trim() !== '' ? Number(maxRaw) : NaN;
    const hasMin = Number.isFinite(minN);
    const hasMax = Number.isFinite(maxN);
    if (!hasMin && !hasMax) return false;
    const under = hasMin && num < minN;
    const over = hasMax && num > maxN;
    return p.name === 'in-range' ? !(under || over) : (under || over);
  }
  if (p.name === 'indeterminate') {
    if (hasPseudo(el, 'indeterminate')) return true;
    if (!el || el._tagLower !== 'input') return false;
    const it = inputTypeOf(el);
    if (it !== 'checkbox' && it !== 'radio') return false;
    return el.indeterminate === true;
  }
  if (p.name === 'default') {
    if (hasPseudo(el, 'default')) return true;
    return isDefaultElement(el);
  }
  if (p.name === 'placeholder-shown') {
    if (hasPseudo(el, 'placeholder-shown')) return true;
    if (!el || (el._tagLower !== 'input' && el._tagLower !== 'textarea')) return false;
    if (!hasAttr(el, 'placeholder')) return false;
    const v = el.value;
    return v === '' || v === undefined || v === null;
  }
  // M827：:lang()/:dir()/:link/:any-link/:local-link。:link/:any-link 未访问口径
  // （含 href 的 a/area/link）；:visited 仍仅 _pseudo 强制（浏览史不建模）。
  // :lang 按最近 lang 祖先（含自身 xml:lang 优先于 lang）大小写不敏感前缀匹配；
  // :dir 按 dir 祖先链（auto 首字符强方向简化略）。_pseudo 注入仍优先强制。
  if (p.name === 'link' || p.name === 'any-link' || p.name === 'local-link') {
    if (hasPseudo(el, p.name)) return true;
    if (!el || el.nodeType !== 1 || !hasAttr(el, 'href')) return false;
    const ht = el._tagLower;
    if (ht !== 'a' && ht !== 'area' && ht !== 'link') return false;
    if (p.name === 'local-link') {
      const href = String(readAttr(el, 'href') ?? '').trim();
      // 同文档引用近似：空串 / 纯片段 / 相对路径（无 scheme、无 //）。
      if (href.startsWith('#')) return true;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return false;
      return true;
    }
    return true;
  }
  if (p.name === 'lang') {
    if (hasPseudo(el, 'lang')) return true;
    const want = String(p.arg ?? '').trim().toLowerCase();
    if (!want) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const own = cur._attrs && (cur._attrs.get('xml:lang') ?? cur._attrs.get('lang'));
      if (own !== undefined && own !== null && String(own).trim() !== '') {
        const have = String(own).trim().toLowerCase();
        return have === want || have.startsWith(`${want}-`);
      }
      cur = cur.parentNode;
    }
    return false;
  }
  if (p.name === 'dir') {
    if (hasPseudo(el, 'dir')) return true;
    const want = String(p.arg ?? '').trim().toLowerCase();
    if (want !== 'ltr' && want !== 'rtl') return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const own = cur._attrs && cur._attrs.get('dir');
      if (own !== undefined && own !== null) {
        const v = String(own).trim().toLowerCase();
        if (v === 'ltr' || v === 'rtl') return v === want;
        if (v === 'auto') {
          // auto：取自身文本首个强方向字符（简化：textContent 首个字母的脚本范围近似）。
          const txt = String(el.textContent ?? '');
          for (const ch of txt) {
            const cp = ch.codePointAt(0);
            if (cp >= 0x0590 && cp <= 0x08ff) return want === 'rtl';
            if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return want === 'ltr';
          }
          return false;
        }
      }
      cur = cur.parentNode;
    }
    return false;
  }
  return hasPseudo(el, p.name);
}
/** :has 相对选择器求值（M798）：锚点 el 的后代/子代/后续兄弟中存在命中
 *  parts 末端 compound 且整链可回溯到锚点的元素。parts 为 parseComplexSelector
 *  结果（首项 combinator 恒 null）；rel.combinator 为前导组合符。 */
function matchesHasRelative(anchor, rel, scopeRoot, cache = new Map()) {
  const parts = rel.parts;
  let candidates;
  if (rel.combinator === '>') {
    // 全部后代为候选（末端元素可深于一层）；首段经 idx===0 的父锚定校验保证
    // 首段确为 anchor 的直接子元素（M798 r1 修正：仅直子候选会漏掉
    // `:has(> p > span)` 这类多级链）。
    candidates = collectDescendants(anchor);
  } else if (rel.combinator === '+' || rel.combinator === '~') {
    candidates = [];
    let sib = nextElementSiblingOf(anchor, cache);
    if (rel.combinator === '+') {
      if (sib) candidates.push(sib);
    } else {
      while (sib) { candidates.push(sib); sib = nextElementSiblingOf(sib, cache); }
    }
    // 兄弟候选的后代亦须纳入（相对链可向后代深入）。
    const expanded = [];
    for (const c of candidates) { expanded.push(c); expanded.push(...collectDescendants(c)); }
    candidates = expanded;
  } else {
    candidates = collectDescendants(anchor);
  }
  return candidates.some((cand) => matchesHasChainFromAnchor(cand, parts, parts.length - 1, anchor, rel.combinator, scopeRoot, cache));
}
function collectDescendants(root) {
  const out = [];
  const walk = (node) => {
    for (const c of node.childNodes || []) {
      if (c.nodeType === 1) out.push(c);
      if (c.nodeType === 1 || c.nodeType === 11) walk(c);
    }
  };
  walk(root);
  return out;
}
function nextElementSiblingOf(el, cache = new Map()) {
  const parent = el.parentNode;
  if (!parent) return null;
  const sibs = parent.childNodes;
  if (!sibs) return null;
  const info = parentSiblingInfo(parent, cache);
  const pos = info.positions.get(el);
  if (pos !== undefined) return pos + 1 < info.els.length ? info.els[pos + 1] : null;
  const start = Array.isArray(sibs) ? sibs.indexOf(el) : parentDomPosition(info, parent, el);
  for (let i = start + 1; i < sibs.length; i++) if (sibs[i].nodeType === 1) return sibs[i];
  return null;
}
function matchesHasChainFromAnchor(el, parts, idx, anchor, leadCombinator, scopeRoot, cache = new Map()) {
  if (!matchesCompound(el, parts[idx].compound, anchor, cache)) return false;
  if (idx === 0) {
    // 首段须经前导组合符直接锚定到 anchor。
    if (leadCombinator === '>') return el.parentNode === anchor;
    if (leadCombinator === '+') return prevElementSiblingOfHas(el, cache) === anchor;
    if (leadCombinator === '~') {
      let sib = prevElementSiblingOfHas(el, cache);
      while (sib) { if (sib === anchor) return true; sib = prevElementSiblingOfHas(sib, cache); }
      return false;
    }
    // 后代：el 须为 anchor 后代（候选已限定在子树内，含直接子）。
    // 例外（M1301）：候选为 anchor 自身且该段 compound 经 :scope 引用锚点
    // （如 `:has(:scope span)` 中的 :scope 段）时锚定成立。注意此例外只在
    // 递归走到 idx===0 的 :scope 段时触发——`:has(:scope > span)` 的末端
    // span 是真后代、首段 :scope 经 `>` 步递归到 anchor 后以此命中；
    // 裸 `div`/`*` 命中 anchor 自身不算后代锚定（如 `:has(div > span)`
    // 中 div 段要求 anchor 的真子 div、span 为其子）。
    if (el === anchor && compoundRefersToScope(parts[idx].compound)) return true;
    let cur = el.parentNode;
    while (cur) { if (cur === anchor) return true; cur = cur.parentNode; }
    return false;
  }
  // M1301: 相对链不得越过 anchor 本身向上延伸——`>`/` ` 步走到 anchor 时，
  // 再上行的一段只能由 anchor 自身满足（其父方向已由首段锚定校验兜底）；
  // anchor 之上的元素绝不参与 :has 链求值（否则 `:has(#w span)` 会借
  // anchor 上方的 #w 命中，与浏览器 :has 相对作用域语义不符）。
  // 兄弟步（`+`/`~`）不越 anchor：候选限定在 anchor 子树/后续兄弟内，前驱
  // 兄弟链在本子树内收敛，同样在 anchor 处截断（要求前驱为 anchor 或其
  // 子树内元素，兄弟链走到 anchor 即止）。
  const comb = parts[idx].combinator;
  if (comb === '>') {
    const par = el.parentNode;
    return isElement(par) && matchesHasChainFromAnchor(par, parts, idx - 1, anchor, leadCombinator, scopeRoot, cache);
  }
  if (comb === ' ') {
    let par = el.parentNode;
    while (par) {
      if (matchesHasChainFromAnchor(par, parts, idx - 1, anchor, leadCombinator, scopeRoot, cache)) return true;
      if (par === anchor) break;
      par = par.parentNode;
    }
    return false;
  }
  if (comb === '+') {
    const sib = prevElementSiblingOfHas(el, cache);
    return sib ? matchesHasChainFromAnchor(sib, parts, idx - 1, anchor, leadCombinator, scopeRoot, cache) : false;
  }
  if (comb === '~') {
    let sib = prevElementSiblingOfHas(el, cache);
    while (sib) {
      if (matchesHasChainFromAnchor(sib, parts, idx - 1, anchor, leadCombinator, scopeRoot, cache)) return true;
      sib = prevElementSiblingOfHas(sib, cache);
    }
    return false;
  }
  return false;
}
/** compound 是否经 :scope 明确引用作用域根（含 :is/:where 内嵌 :scope）：
 *  :has 首段以此锚定到 anchor 自身时成立；裸 tag/`*`/类名命中 anchor 不算。 */
function compoundRefersToScope(compound) {
  if (!compound || compound.unsupported) return false;
  for (const p of compound.pseudos || []) {
    if (p.name === 'scope') return true;
    if ((p.name === 'is' || p.name === 'where' || p.name === 'matches') && p.groups) {
      if (p.groups.some((g) => g.length === 1 && compoundRefersToScope(g[0].compound))) return true;
    }
  }
  return false;
}
function prevElementSiblingOfHas(el, cache = new Map()) {
  const parent = el.parentNode;
  if (!parent) return null;
  const kids = parent.childNodes;
  if (!kids) return null;
  if (Array.isArray(kids)) {
    const info = parentSiblingInfo(parent, cache);
    const pos = info.positions.get(el);
    return pos !== undefined && pos - 1 >= 0 ? info.els[pos - 1] : null;
  }
  for (let i = parentDomPosition(parentSiblingInfo(parent, cache), parent, el) - 1; i >= 0; i--) if (kids[i].nodeType === 1) return kids[i];
  return null;
}
function matchesAttr(el, a) {
  const v = readAttr(el, a.name);
  if (v === null || v === undefined) return false;
  if (a.op === null) return true;
  let val = typeof v === 'string' ? v : String(v);
  let expected = a.value == null ? '' : String(a.value);
  if (a.caseInsensitive) { val = val.toLowerCase(); expected = expected.toLowerCase(); }
  switch (a.op) {
    case '=': return val === expected;
    case '~=': {
      if (expected === '') return false;
      // M63: manual token scan (no split array); ASCII-whitespace check inline.
      for (let ei = 0; ei < expected.length; ei++) {
        const ec = expected[ei];
        if (ec === ' ' || ec === '\t' || ec === '\n' || ec === '\f' || ec === '\r') return false;
      }
      const n = val.length; let vi = 0;
      while (vi < n) {
        while (vi < n && (val[vi] === ' ' || val[vi] === '\t' || val[vi] === '\n' || val[vi] === '\f' || val[vi] === '\r')) vi++;
        if (vi >= n) break;
        let vj = vi + 1;
        while (vj < n && val[vj] !== ' ' && val[vj] !== '\t' && val[vj] !== '\n' && val[vj] !== '\f' && val[vj] !== '\r') vj++;
        if (vj - vi === expected.length && val.slice(vi, vj) === expected) return true;
        vi = vj;
      }
      return false;
    }
    case '|=': return val === expected || val.startsWith(`${expected}-`);
    case '^=': return expected !== '' && val.startsWith(expected);
    case '$=': return expected !== '' && val.endsWith(expected);
    case '*=': return expected !== '' && val.includes(expected);
    default: return false;
  }
}
export function matchesCompound(el, compound, scopeRoot, cache = new Map()) {
  if (!isElement(el)) return false;
  if (compound.unsupported) return false;
  if (compound.tag && compound.tag !== '*' && String(el.tagName || '').toUpperCase() !== compound.tag) return false;
  if (compound.id !== null && readAttr(el, 'id') !== compound.id) return false;
  if (compound.classes.length) {
    // 免 parseClassList+Set 分配：直接对元素 _cls 命中（VElement 路径），
    // 非 VElement 形状回退旧 Set 路径（保持外部假节点语义）。
    const clsArr = el._cls;
    if (Array.isArray(clsArr)) {
      for (const c of compound.classes) if (clsArr.indexOf(c) < 0) return false;
    } else {
      const have = new Set(parseClassList(readAttr(el, 'class') ?? ''));
      for (const c of compound.classes) if (!have.has(c)) return false;
    }
  }
  for (const a of compound.attrs) {
    if (!matchesAttr(el, a)) return false;
  }
  for (const p of compound.pseudos) {
    if (!matchesPseudo(el, p, scopeRoot, cache)) return false;
  }
  return true;
}
function matchesComplexAt(el, parts, idx, scopeRoot, cache) {
  if (!matchesCompound(el, parts[idx].compound, scopeRoot, cache)) return false;
  if (idx === 0) return true;
  const comb = parts[idx].combinator;
  if (comb === '>') {
    const p = el.parentNode;
    return isElement(p) && matchesComplexAt(p, parts, idx - 1, scopeRoot, cache);
  }
  if (comb === ' ') {
    let p = el.parentNode;
    while (p) {
      if (isElement(p) && matchesComplexAt(p, parts, idx - 1, scopeRoot, cache)) return true;
      p = p.parentNode;
    }
    return false;
  }
  if (comb === '+') {
    const sib = prevElementSibling(el, cache);
    return sib ? matchesComplexAt(sib, parts, idx - 1, scopeRoot, cache) : false;
  }
  if (comb === '~') {
    let sib = prevElementSibling(el, cache);
    while (sib) {
      if (matchesComplexAt(sib, parts, idx - 1, scopeRoot, cache)) return true;
      sib = prevElementSibling(sib, cache);
    }
    return false;
  }
  return false;
}
export function matchesAnyGroup(el, groups, scopeRoot, cache = null) {
  const local = cache || new Map();
  let found = false;
  try {
    for (let i = 0; i < groups.length; i++) {
      const parts = groups[i];
      if (parts === undefined) continue;
      if (matchesComplexAt(el, parts, parts.length - 1, scopeRoot, local)) { found = true; break; }
    }
  } finally {
    if (cache === null) local.clear();
  }
  return found;
}
/**
 * 收集作用域内的元素（文档序）。`<template>` 内容是惰性的：其子节点位于
 * template.content 视图下，浏览器中文档/祖先作用域的查询与 getElementsBy*
 * 均不可见；仅当查询根本身就是 template（或其 content 视图）时才走入其子树。
 * 实现上：根即 template 时正常遍历；遍历途中遇到的嵌套 template 只登记
 * template 元素自身、不进入其子节点（其内容须经 template.content 查询）。
 */
export function collectElements(root, includeRoot) {
  // M451/M533: when the query kernel adapter is available the template-inert
  // pre-order walk is evaluated by the Rust `*` ALL query over a VQ1 snapshot
  // and any snapshot/program failure fails closed (typed error) — the JS walk
  // below only runs when no adapter is bound (unbound document/core).
  const kernelWalk = runKernelWalk(root, includeRoot);
  if (kernelWalk !== null) return kernelWalk;
  const out = [];
  const walk = (node, includeSelf) => {
    if (includeSelf && isElement(node)) out.push(node);
    // content 视图（nodeType 11）的 childNodes 即 template.childNodes，照常遍历。
    const skipChildren = node && node.nodeType === 1 && node._tagLower === 'template' && node !== root;
    if (!skipChildren && node && node.childNodes) {
      for (const c of node.childNodes) {
        if (isElement(c)) out.push(c);
        walk(c, false);
      }
    }
  };
  walk(root, includeRoot);
  return out;
}
/**
 * M63: streaming collect with predicate (same document order + template inertness as collectElements,
 * but no full intermediate array). Used by getElementsByTagName/ClassName/Name/NS.
 * M451/M533: with the query kernel adapter bound the candidate walk is the
 * kernel `*` ALL walk (same order/inertness, fail-closed on snapshot/program
 * failure) and the caller-supplied predicate filters those kernel results in
 * JS; without an adapter the streaming JS walk below runs unchanged.
 */
export function collectMatchingElements(root, includeRoot, pred) {
  const kernelWalk = runKernelWalk(root, includeRoot);
  if (kernelWalk !== null) {
    const out = [];
    for (let i = 0; i < kernelWalk.length; i++) {
      const el = kernelWalk[i];
      if (pred(el)) out.push(el);
    }
    return out;
  }
  const out = [];
  const walk = (node, includeSelf) => {
    if (includeSelf && isElement(node) && pred(node)) out.push(node);
    const skipChildren = node && node.nodeType === 1 && node._tagLower === 'template' && node !== root;
    if (!skipChildren && node && node.childNodes) {
      for (const c of node.childNodes) {
        if (isElement(c) && pred(c)) out.push(c);
        walk(c, false);
      }
    }
  };
  walk(root, includeRoot);
  return out;
}
/** 给结果数组挂上非枚举的 item(index) 方法与 namedItem(name)（HTMLCollection 兼容）。 */
export function makeNodeList(items) {
  const list = Array.isArray(items) ? items.slice() : Array.from(items);
  Object.defineProperty(list, 'item', {
    value: function item(index) {
      const i = Math.trunc(Number(index));
      if (!Number.isFinite(i) || i < 0 || i >= this.length) return null;
      return this[i];
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(list, 'namedItem', {
    value: function namedItem(name) {
      const n = String(name);
      for (const el of this) {
        if (el && el.nodeType === 1
          && (readAttr(el, 'id') === n || (readAttr(el, 'name') ?? null) === n)) return el;
      }
      return null;
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return list;
}

// ---- #id 快路径（仅文档级单 #id querySelector，且结果复核 id 属性）----
function isWithinRoot(root, el, includeRoot) {
  if (el === root) return !!includeRoot;
  return typeof root.contains === 'function' ? root.contains(el) : false;
}
function isDocumentScope(root, includeRoot) {
  if (!root) return false;
  if (root.nodeType === 9) return true;
  if (!includeRoot) return false;
  const doc = root.ownerDocument;
  return !!(doc && doc.documentElement === root);
}
function queryDocumentById(root, id) {
  const doc = root.nodeType === 9 ? root : root.ownerDocument;
  if (!doc || typeof doc.getElementById !== 'function') return null;
  const el = doc.getElementById(id);
  if (!el || !isElement(el)) return null;
  if (readAttr(el, 'id') !== id) return null;
  if (root.nodeType === 9) return el;
  return isWithinRoot(root, el, true) ? el : null;
}

// ---- M451 Rust selector query kernel routing (M533 kernel-first) ----
// When a query kernel adapter is available (document provider or module
// provider, see query-core-adapter.mjs) EVERY public selector entry point
// (queryAll/queryOne/matchesElement/closestMatch and the collect walks behind
// getElementsBy*) routes through `air_style_selector_query` over a VQ1
// snapshot: the JS #id / bare-tag / idList fast paths and the JS matcher are
// never consulted. Any kernel-path failure while an adapter is bound
// (unsupported snapshot shape / Vq1EncodeError / unavailable program /
// target not in snapshot) throws a typed error (QueryCoreAdapterError or
// Vq1EncodeError) — never a silent fallback to the JS oracle. Only when
// resolveQueryCoreAdapter(root) returns null (truly unbound document/core
// without the selector-query surface) do the JS oracle paths below run.
function encodeQuerySnapshot(root, includeRoot) {
  let enc;
  try {
    // JS matcher treats includeRoot by truthiness (`if (includeSelf && ...)`);
    // encodeVq1Snapshot's own option defaults undefined to true, so coerce.
    enc = encodeVq1Snapshot(root, { includeRoot: !!includeRoot });
  } catch (err) {
    if (err instanceof Vq1EncodeError || err instanceof QueryCoreAdapterError) throw err;
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
      `query snapshot encoding failed: ${err && err.message ? err.message : String(err)}`,
      { operation: 'encode_snapshot', cause: err },
    );
  }
  if (!enc || !enc.supported) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
      'query snapshot encoding is unsupported for the query root (foreign element shape)',
      { operation: 'encode_snapshot', reason: 'unsupported-root' },
    );
  }
  return enc;
}
function snapshotScopeIndex(enc, scopeRoot) {
  if (scopeRoot) {
    // JS matchesPseudo(:scope): `if (scopeRoot) return el === scopeRoot` —
    // truthy non-objects can never equal an element, so never match.
    if (typeof scopeRoot !== 'object') return VQ1_NO_INDEX;
    const idx = enc.indexByNode.get(scopeRoot);
    return idx === undefined ? VQ1_NO_INDEX : idx;
  }
  // JS matchesPseudo(:scope) falls back to documentElement for a falsy scopeRoot.
  return enc.documentElementIndex !== undefined ? enc.documentElementIndex : VQ1_NO_INDEX;
}
function runKernelQueryFor(root, includeRoot, compiled, mode, targetNode, scopeRoot) {
  const adapter = compiled.adapter || resolveQueryCoreAdapter(root);
  if (!adapter) return null;
  const enc = encodeQuerySnapshot(root, includeRoot);
  let targetIndex = 0;
  if (mode === QUERY_KERNEL_MODE.MATCHES || mode === QUERY_KERNEL_MODE.CLOSEST) {
    const idx = targetNode ? enc.indexByNode.get(targetNode) : undefined;
    if (idx === undefined) {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.INVALID_ARGUMENT,
        'query target node is not part of the encoded VQ1 snapshot',
        { operation: 'resolve_target', mode },
      );
    }
    targetIndex = idx;
  }
  const program = compiled.program || adapter.programFor(compiled.source);
  if (!program) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
      `kernel selector program is unavailable for ${JSON.stringify(String(compiled.source))}`,
      { operation: 'program_for', selector: String(compiled.source) },
    );
  }
  const results = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode,
    targetIndex,
    scopeIndex: snapshotScopeIndex(enc, scopeRoot),
    nodeCount: enc.nodes.length,
  });
  return { enc, results };
}

/**
 * M497/M533: compile `selector` for a query root. When a query core adapter is
 * bound to the root (document `setQueryCoreProvider` / module
 * `setQueryKernelProvider`), AST + CSP1 program come from the kernel parser
 * (dialect 1) and the JS parser body never runs; a selector the kernel cannot
 * represent fails closed with QueryCoreAdapterError. Kernel syntax errors map
 * to SelectorSyntaxError; other kernel/ABI errors propagate fail-closed. Only
 * when no adapter is bound does the JS oracle `compileSelector` run.
 */
function compileSelectorForRoot(root, selector) {
  const adapter = resolveQueryCoreAdapter(root);
  if (adapter) {
    const key = toSelectorString(selector);
    let parsed;
    try {
      parsed = adapter.compileSelector(key);
    } catch (err) {
      const mapped = toSelectorSyntaxErrorFromKernel(err, selector);
      if (mapped) throw mapped;
      throw err;
    }
    if (!parsed) {
      throw new QueryCoreAdapterError(
        QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
        `kernel selector parser cannot represent selector ${JSON.stringify(key)}`,
        { operation: 'compile_selector', selector: key, reason: 'unrepresentable' },
      );
    }
    const groups = parsed.groups;
    return {
      groups,
      idList: compileIdList(groups),
      source: key,
      program: parsed.program,
      adapter,
    };
  }
  return compileSelector(selector);
}
function runKernelWalk(root, includeRoot) {
  const adapter = resolveQueryCoreAdapter(root);
  if (!adapter) return null;
  const enc = encodeQuerySnapshot(root, includeRoot);
  const program = adapter.programFor('*');
  if (!program) {
    throw new QueryCoreAdapterError(
      QUERY_CORE_ADAPTER_ERROR.SELECTOR_PARSE_FAILED,
      'kernel selector program is unavailable for "*"',
      { operation: 'program_for', selector: '*' },
    );
  }
  const results = adapter.runQuery({
    snapshotBytes: enc.bytes,
    programBytes: program,
    mode: QUERY_KERNEL_MODE.ALL,
    targetIndex: 0,
    scopeIndex: snapshotScopeIndex(enc, root),
    nodeCount: enc.nodes.length,
  });
  return results.map((i) => enc.nodes[i]);
}
export function queryAll(root, selector, includeRoot) {
  const compiled = compileSelectorForRoot(root, selector);
  if (compiled.adapter) {
    const kernel = runKernelQueryFor(root, includeRoot, compiled, QUERY_KERNEL_MODE.ALL, null, root);
    return makeNodeList(kernel.results.map((i) => kernel.enc.nodes[i]));
  }
  const groups = compiled.groups;
  // 流式收集：免 collectElements 全量数组 + filter 中间数组双分配（M32）。
  const out = [];
  const walk = (node, includeSelf, cache) => {
    if (includeSelf && isElement(node) && matchesAnyGroup(node, groups, root, cache)) out.push(node);
    const skipChildren = node && node.nodeType === 1 && node._tagLower === 'template' && node !== root;
    if (!skipChildren && node && node.childNodes) {
      for (const c of node.childNodes) {
        if (isElement(c) && matchesAnyGroup(c, groups, root, cache)) out.push(c);
        walk(c, false, cache);
      }
    }
  };
  withQuerySiblingCache((cache) => {
    walk(root, includeRoot, cache);
    return true;
  });
  return makeNodeList(out);
}
export function queryOne(root, selector, includeRoot) {
  const compiled = compileSelectorForRoot(root, selector);
  if (compiled.adapter) {
    // M533 kernel-first: no #id / bare-tag JS shortcut when a kernel is bound.
    const kernel = runKernelQueryFor(root, includeRoot, compiled, QUERY_KERNEL_MODE.FIRST, null, root);
    return kernel.results.length ? kernel.enc.nodes[kernel.results[0]] : null;
  }
  if (compiled.idList && compiled.idList.length === 1 && isDocumentScope(root, includeRoot)) {
    return queryDocumentById(root, compiled.idList[0]);
  }
  // M63 fast path: bare tag selector on a VElement tree: stream and match
  // the upper tag in one pass (no collectElements array, no per-node
  // matchesAnyGroup). Falls through for any other compound shape.
  // M63 r2 (review P1-2): comparison is tagUpperMatches — the same live
  // tagName.toUpperCase() semantics as base matchesCompound (length-
  // changing case expansions, tagName rewrites), with the stored upper
  // as the single-compare fast path. matchesCompound stays the oracle.
  if (!compiled.idList && compiled.groups.length === 1 && compiled.groups[0].length === 1) {
    const _c0 = compiled.groups[0][0].compound;
    if (_c0 && !_c0.unsupported && _c0.id === null && _c0.classes.length === 0 && _c0.attrs.length === 0 && _c0.pseudos.length === 0 && _c0.tag) {
      const _wantAll = _c0.tag === '*';
      const _wantUpper = _c0.tag;
      let _found = null;
      const _walk = (node, includeSelf) => {
        if (_found) return;
        if (includeSelf && isElement(node) && (_wantAll || String(node.tagName || '').toUpperCase() !== _wantUpper ? _wantAll : tagUpperMatches(node, _wantUpper))) { _found = node; return; }
        const skipChildren = node && node.nodeType === 1 && node._tagLower === 'template' && node !== root;
        if (_found || skipChildren || !node || !node.childNodes) return;
        for (const c of node.childNodes) {
          if (isElement(c) && (_wantAll || String(c.tagName || '').toUpperCase() !== _wantUpper ? _wantAll : tagUpperMatches(c, _wantUpper))) { _found = c; return; }
          _walk(c, false);
          if (_found) return;
        }
      };
      _walk(root, includeRoot);
      return _found;
    }
  }
  // Multi-#id lists (e.g. "#note, #a") have no single-id fast path and fall
  // through to the tree-order scan below: matchesAnyGroup checks each element
  // in depth-first pre-order, so the result is the tree-order first match —
  // never list-order or reverse order (M1023 review P2-2: no dedicated branch).
  const groups = compiled.groups;
  const found = withQuerySiblingCache((cache) => {
    const els = collectElements(root, includeRoot);
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (matchesAnyGroup(el, groups, root, cache)) return el;
    }
    return null;
  });
  return found;
}
export function matchesElement(el, selector, scopeRoot = el) {
  if (!isElement(el)) {
    // 非元素恒不匹配；选择器仍须求值以便无效语法抛错（与 DOM 一致）。
    compileSelectorForRoot(el, selector);
    return false;
  }
  const compiled = compileSelectorForRoot(el, selector);
  if (compiled.adapter) {
    // M533 kernel-first: no idList JS shortcut when a kernel is bound.
    const kernel = runKernelQueryFor(el, true, compiled, QUERY_KERNEL_MODE.MATCHES, el, scopeRoot);
    return kernel.results.length === 1 && kernel.results[0] === kernel.enc.indexByNode.get(el);
  }
  if (compiled.idList) {
    const id = readAttr(el, 'id');
    return compiled.idList.includes(id);
  }
  return withQuerySiblingCache((cache) => matchesAnyGroup(el, compiled.groups, scopeRoot, cache));
}
/** closest 助手（nodes.mjs 调用）：自 el 起沿祖先链逐个求值。WHATWG DOM
 *  Element.closest 步骤以「scoping root this」对每个候选求值——:scope 在整条
 *  祖先链上恒绑定调用起点 el（el.closest(':scope') 命中起点自身；祖先候选
 *  永不等于 :scope，除非候选即 el 本身）。选择器预编译一次，无效语法在遍历前
 *  抛错，与 Element.matches 对同一选择器的抛错口径一致。逐候选以候选自身为
 *  :scope 的求值是 Element.matches 的语义（候选即 this 时两者一致）。
 *  M533：绑定查询内核时整个祖先链求值由内核 CLOSEST 模式一次完成（无 JS
 *  idList/祖先循环捷径）。 */
export function closestMatch(el, selector) {
  const compiled = compileSelectorForRoot(el, selector);
  if (!isElement(el)) return null;
  if (compiled.adapter) {
    const kernel = runKernelQueryFor(el, true, compiled, QUERY_KERNEL_MODE.CLOSEST, el, el);
    return kernel.results.length ? kernel.enc.nodes[kernel.results[0]] : null;
  }
  const found = withQuerySiblingCache((cache) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (compiled.idList) {
        if (compiled.idList.includes(readAttr(cur, 'id'))) return cur;
      } else if (matchesAnyGroup(cur, compiled.groups, el, cache)) {
        return cur;
      }
      cur = cur.parentNode;
    }
    return null;
  });
  return found;
}
export { STRUCTURAL_PSEUDOS, STATE_PSEUDOS };
