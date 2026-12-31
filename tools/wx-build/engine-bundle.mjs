// audit wx 共享引擎静态 bundler（纯 Node，零第三方依赖）：
// - 输入：一个 ESM 入口文件（host 路径）；沿相对 import/re-export 构建模块图
//   （DFS 源序去重，支持循环依赖与重复依赖；每个模块只实例化一次）。
// - 输出：单个 CommonJS 兼容 IIFE bundle（module.exports = 入口命名空间），
//   模块工厂注册表 + 缓存 __require；供主包 shared/audit-engine.js 使用，
//   各分包 game.js 通过 require("../../shared/audit-engine.js") 共享同一模块缓存。
// - ES2018 降级：使用仓库 vendored acorn（tools/wx-ir-audit/vendor/acorn/acorn.mjs）
//   解析 AST，按节点源范围对 `??`（空值合并）、`?.`（可选链，含调用 this 绑定与
//   整链短路）与可选 catch 绑定（ES2019）做等价降级；临时变量按最近
//   function/module 作用域声明（作用域感知），不生成 eval/new Function。
// - M359 BigInt 策略（fail-closed 禁止，不降级）：BigInt 字面量（ES2020 语法）与
//   BigInt/BigInt64Array 运行时全局同属 no-es2019-builtins 禁止面；ES2018 JSVM 没有
//   BigInt 内建，降级为 BigInt("...") 调用既违反静态扫描也必在目标运行时
//   ReferenceError，静默改写为 Number/String 又会篡改语义。因此遇到 BigInt 字面量
//   一律抛 WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX，bundle 不发射任何 BigInt 引用；
//   downgrades.bigintLiteral 恒为 0（字段保留供 build-wx 日志形状）。
// - M359 attach shim：只写 WeChat 的 GameGlobal（不再回退/双写 globalThis），非 wx
//   宿主只走 module.exports；bundle 自身不发射任何 globalThis/BigInt 引用。
// - 输出前对每个模块体与最终 bundle 用 acorn ecmaVersion 2018 复解析；任何残留
//   ES2018 不兼容语法（动态 import、import.meta、class fields、逻辑赋值等）或
//   非相对导入/缺失模块都 fail-closed 抛错，绝不静默产出不可编译包。
// - 输出确定性：无时间戳/绝对路径；模块顺序按源序 DFS，sha256 写入元数据。
// - M475：确定性纯 JS 空白/注释压缩（vendored acorn tokenizer 逐 token 原文切片，
//   只删 token 间空白与注释，不改写任何标识符/字面量/正则/模板原文；失败闭合
//   token 重放 + ES2018 复解析）。bundleEngine 默认开启，minifyWhitespace: false
//   可显式关闭（关闭时 code/bytes/sha256 与 M464 前逐字节一致）；返回增量字段
//   minified / minify / unminifiedBytes / unminifiedSha256。sourceURL/
//   sourceMappingURL 指令与 license/@preserve/`/*!` 注释 fail-closed 拒绝。
// 证据层级：L1-static-file-bytes-only（构建期静态字节/语法门，不证明 L3/L4）。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  isIdentifierChar,
  parse,
  tokenizer,
  tokTypes,
} from '../wx-ir-audit/vendor/acorn/acorn.mjs';

export const ENGINE_BUNDLE_SCHEMA_VERSION = 'audit-wx-engine-bundle/1';
// Phase E canonical layout (M1491): the bundle is the `audit-engine` subpackage
// root `game.js` — WeChat auto-executes subpackage root JS on loadSubpackage and
// the bundle attaches its export namespace onto the documented global slot below
// so the tiny main launcher can reach createWxEntry / createWxAirBoot without any
// multi-MB engine JS in the main package.
export const ENGINE_BUNDLE_PACKAGE_PATH = 'audit-engine/game.js';
export const ENGINE_BUNDLE_SUBPACKAGE_NAME = 'audit-engine';
export const ENGINE_BUNDLE_SUBPACKAGE_ROOT = 'audit-engine';
export const ENGINE_BUNDLE_GLOBAL_KEY = '__AUDIT_WX_AIR_ENGINE__';
export const ENGINE_BUNDLE_TARGET_ECMA_VERSION = 2018;
export const ENGINE_BUNDLE_EVIDENCE_LAYER = 'L1-static-file-bytes-only';

export class EngineBundleError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'EngineBundleError';
    this.code = code || 'WX_BUILD_ENGINE_BUNDLE_FAILED';
    Object.assign(this, details);
  }
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---- M475：确定性纯 JS 空白/注释压缩器（零第三方依赖，纯构建期，不进运行包）----
// 逐 token 原文切片复制，只改写 token 间空白/注释；保守 profile 仅在前一 token
// 不可能触发 ASI/受限产生式时折叠换行（M79 起含语句块闭合 `}` 后、下一 token
// 为语句起始/`}` 时的折叠，表达式值闭合的 `}` 经 AST 标记保留），其余保留一个
// LF；'all' 保留所有 token 间原换行（首尾 gap 与注释按设计丢弃）。
export const WHITESPACE_MINIFY_SCHEMA_VERSION = 'audit-wx-engine-whitespace-minify/1';

export class WhitespaceMinifyError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'WhitespaceMinifyError';
    this.code = code || 'WHITESPACE_MINIFY_FAILED';
    Object.assign(this, details);
  }
}

const LINE_BREAK_RE = /[\n\r\u2028\u2029]/;

// 两个字符直接拼接会合并成新 token 的组合（保守列全）。
const MERGED2 = new Set([
  '++', '--', '+=', '-=', '*=', '/=', '%=', '**', '&&', '||', '==', '!=', '<=', '>=', '<<', '>>', '=>',
  '?.', '??', '/*', '//', '*/', '..', '&=', '|=', '^=', '!-',
]);

// M79: closing-brace statement boundary. A line break after a BlockStatement-
// closing `}` (function/class/if/for/while/try/catch bodies, bare blocks) is
// never an ASI boundary when the next token cannot continue the finished
// statement as an expression: statement-starting keywords, the else/catch/
// finally/while continuations of the just-closed construct, and another `}`.
// The remaining `}` cases are expression values (object literals, function /
// class / arrow expressions, destructuring patterns) — removing the break
// there would glue `const f = function () {} function g () {}` into a syntax
// error (probed: 'Unexpected token function'), so those positions are kept
// and are identified via the token-stack pass below. `else`/`catch`/`finally`/`while`
// need no break after `}` (`}else{`, `}while (x);` lex and parse identically).
const STATEMENT_START_KEYWORDS = new Set([
  'function', 'if', 'const', 'var', 'let', 'for', 'while', 'do', 'try',
  'throw', 'return', 'class', 'switch', 'else', 'catch', 'finally',
  'break', 'continue', 'debugger',
]);

// 这些标点 token 之后的换行不可能是 ASI 边界，可安全折叠。
const SAFE_BREAK_AFTER_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '.', '...', '=>',
  '+', '-', '*', '/', '%', '**',
  '==', '!=', '===', '!==', '<', '>', '<=', '>=', '<<', '>>', '>>>',
  '&', '|', '^', '&&', '||',
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=', '&=', '|=', '^=',
  '!', '~',
]);

// 这些关键字之后的换行不可能是 ASI 边界；显式排除 return/throw/break/continue/
// yield/let/await/debugger 以及所有值关键字（this/true/false/null/super）。
const SAFE_BREAK_AFTER_KEYWORD = new Set([
  'typeof', 'void', 'delete', 'new', 'in', 'instanceof',
  'else', 'do', 'try', 'catch', 'finally', 'if', 'while', 'for', 'switch', 'case', 'default',
  'function', 'class', 'var', 'const', 'with',
]);

// 语义保留注释守卫：这类注释被删除会改变调试映射或版权归属，fail-closed 拒绝。
// 注释只会出现在 token 间隙（acorn tokenizer 不产出注释 token），按 gap 扫描不会
// 误伤字符串/模板/正则里的同形文本。
const SOURCE_URL_COMMENT_RE = /(?:\/\/|\/\*)\s*[#@]\s*source(?:Mapping)?URL\b/;
const LICENSE_COMMENT_RE = /(?:\/\*!|@license\b|@preserve\b)/;

function assertRetainableGap(gap, index) {
  if (SOURCE_URL_COMMENT_RE.test(gap)) {
    throw new WhitespaceMinifyError(
      `comment before token #${index} carries a sourceURL/sourceMappingURL directive; refusing to strip it`,
      'WHITESPACE_MINIFY_SOURCE_URL_COMMENT',
      { tokenIndex: index },
    );
  }
  if (LICENSE_COMMENT_RE.test(gap)) {
    throw new WhitespaceMinifyError(
      `comment before token #${index} carries a license/@preserve marker; refusing to strip it`,
      'WHITESPACE_MINIFY_LICENSE_COMMENT',
      { tokenIndex: index },
    );
  }
}

function tokenizeEs2018Script(source) {
  const tokens = [];
  try {
    const tok = tokenizer(source, { ecmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION, sourceType: 'script' });
    for (;;) {
      const token = tok.getToken();
      if (!token || token.type === tokTypes.eof) break;
      tokens.push({
        type: token.type,
        keyword: typeof token.type.keyword === 'string' ? token.type.keyword : null,
        start: token.start,
        end: token.end,
        text: source.slice(token.start, token.end),
      });
    }
  } catch (e) {
    throw new WhitespaceMinifyError(
      `tokenize failed: ${e && e.message ? e.message : String(e)}`,
      'WHITESPACE_MINIFY_TOKENIZE_FAILED',
    );
  }
  return tokens;
}

function isTemplateQuasiToken(token) {
  return token.type === tokTypes.template;
}

function needsSeparator(prev, next) {
  const prevText = prev.text;
  const nextText = next.text;
  if (!prevText || !nextText) return false;
  const lastCode = prevText.charCodeAt(prevText.length - 1);
  const firstCode = nextText.charCodeAt(0);
  const lastId = isIdentifierChar(lastCode) || lastCode === 92; // backslash (unicode escape tail)
  const firstId = isIdentifierChar(firstCode) || firstCode === 92;
  if (lastId && firstId) return true;
  // `1 .toString()` / `1 .5`: a digit followed by `.` must keep a separator.
  if (lastCode >= 48 && lastCode <= 57 && firstCode === 46) return true;
  if (lastCode === 46 && firstCode >= 48 && firstCode <= 57) return true;
  // `1. in {}`: a numeric literal ending in `.` followed directly by an identifier
  // start would lex as `1.in` ("Identifier directly after number").
  if (prev.type === tokTypes.num && lastCode === 46 && firstId) return true;
  const pair = prevText[prevText.length - 1] + nextText[0];
  if (MERGED2.has(pair)) return true;
  if (prevText.endsWith('<') && nextText.startsWith('!--')) return true;
  if (prevText.endsWith('--') && nextText.startsWith('>')) return true;
  return false;
}

function canDropLineBreakAfter(prev) {
  if (prev.keyword !== null) {
    if (prev.keyword === 'let') return false;
    return SAFE_BREAK_AFTER_KEYWORD.has(prev.keyword);
  }
  return SAFE_BREAK_AFTER_PUNCT.has(prev.text);
}

// M79: token-end positions of `}` tokens that close an expression value
// (object literals, function/class/arrow expressions, destructuring
// patterns). A `}` at one of these positions must keep its line break (see
// STATEMENT_START_KEYWORDS note); every other `}` closes a statement block,
// after which a break before the next token is droppable whenever the next
// token starts a new statement or closes an outer block.
//
// Classification is a single token-stack pass over the already-tokenized
// stream (no extra parse — the minifier's own token-stream + ES2018
// re-parse verification below stays fail-closed: a misclassified dangerous
// drop would make the output unparseable and throw instead of emitting it).
// Ambiguity always resolves to "expression" (keep the break), which can
// only cost bytes, never correctness.
const EXPRESSION_BRACE_PREV_PUNCT = new Set([
  '(', '[', ',', ':', '?', '!', '~', '+', '-', '*', '/', '%', '**',
  '&&', '||', '&', '|', '^', '<', '>', '<=', '>=', '==', '!=', '===', '!==',
  '<<', '>>', '>>>', '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=',
  '>>>=', '&=', '|=', '^=', '...',
]);
const EXPRESSION_BRACE_PREV_KEYWORD = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'new', 'in',
  'instanceof', 'yield', 'await', 'default',
]);

function isStatementStartPrev(tok) {
  return !tok
    || tok.text === ';' || tok.text === '{' || tok.text === '}'
    || tok.text === 'export' || tok.text === 'default';
}

function collectExpressionBraceEnds(tokens) {
  const ends = new Set();
  // Matching '(' for every ')' token index (for function-body detection).
  const parenMatch = new Map();
  {
    const st = [];
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].text === '(' && tokens[i].type === tokTypes.parenL) st.push(i);
      else if (tokens[i].text === ')' && tokens[i].type === tokTypes.parenR) {
        const open = st.pop();
        if (open !== undefined) parenMatch.set(i, open);
      }
    }
  }
  // Class-body braces (including `extends` heritage): the first '{' at
  // paren/bracket depth zero after each `class` keyword. Expression iff the
  // token before `class` is not statement-start position.
  const classBodyExpr = new Map();
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].keyword !== 'class') continue;
    let pd = 0;
    let bd = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const x = tokens[j].text;
      if (x === '(' && tokens[j].type === tokTypes.parenL) pd += 1;
      else if (x === ')' && tokens[j].type === tokTypes.parenR) pd -= 1;
      else if (x === '[') bd += 1;
      else if (x === ']') bd -= 1;
      else if (x === '{' && tokens[j].type === tokTypes.braceL && pd === 0 && bd === 0) {
        classBodyExpr.set(j, !isStatementStartPrev(tokens[i - 1] || null));
        break;
      } else if (x === ';' && pd === 0 && bd === 0) break;
    }
  }
  // Effective token before a `function` keyword, skipping an `async` prefix.
  const beforeFunction = (fnIndex) => {
    const before = tokens[fnIndex - 1] || null;
    if (before && before.text === 'async' && before.keyword === null) {
      return tokens[fnIndex - 2] || null;
    }
    return before;
  };
  const braceStack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === tokTypes.braceL) {
      const prev = tokens[i - 1] || null;
      let expr;
      if (classBodyExpr.has(i)) {
        expr = classBodyExpr.get(i);
      } else if (prev && prev.text === '=>') {
        expr = true; // arrow block body: arrows are always expressions
      } else if (prev && prev.text === ')' && prev.type === tokTypes.parenR) {
        const openIdx = parenMatch.get(i - 1);
        const q = openIdx !== undefined && openIdx > 0 ? tokens[openIdx - 1] : null;
        const qq = openIdx !== undefined && openIdx > 1 ? tokens[openIdx - 2] : null;
        if (q && q.keyword === 'function') {
          expr = !isStatementStartPrev(beforeFunction(openIdx - 1));
        } else if (q && qq && qq.keyword === 'function' && (q.text === '*' || q.type === tokTypes.name)) {
          // `function name() {}` / `function* () {}`: `function` is at openIdx-2.
          expr = !isStatementStartPrev(beforeFunction(openIdx - 2));
        } else if (q && q.type === tokTypes.name) {
          // `function* name() {}` (incl. `async function* name() {}`): the
          // token before `(` is the name, before that `*`, before that the
          // `function` keyword — so neither `q` nor `qq` is `function`
          // (M79-P2-1). Search back for the keyword instead of fixed offsets:
          // fixed openIdx arithmetic here misclassified named generator
          // expressions as statement blocks, dropped their required break,
          // and minify then failed closed on the glued output.
          const qqq = openIdx !== undefined && openIdx > 2 ? tokens[openIdx - 3] : null;
          expr = qqq && qqq.keyword === 'function'
            ? !isStatementStartPrev(beforeFunction(openIdx - 3))
            : true;
        } else {
          // if/for/while/switch/with/catch heads and method bodies: the
          // closing brace is followed by ',', '}', a member name or a
          // statement boundary the break-drop rule already covers safely.
          expr = false;
        }
      } else if (prev && prev.type === tokTypes.template && prev.text.endsWith('${')) {
        expr = true; // object literal opening a template substitution
      } else if (prev && (EXPRESSION_BRACE_PREV_PUNCT.has(prev.text)
        || (prev.keyword !== null && EXPRESSION_BRACE_PREV_KEYWORD.has(prev.keyword)))) {
        expr = true;
      } else {
        expr = false;
      }
      braceStack.push(expr);
    } else if (token.type === tokTypes.braceR) {
      const expr = braceStack.pop();
      if (expr === true) ends.add(token.end);
    }
  }
  return ends;
}

function canDropLineBreakBefore(prev, next, expressionBraceEnds) {
  if (canDropLineBreakAfter(prev)) return true;
  if (prev.text !== '}') return false;
  if (expressionBraceEnds !== null && expressionBraceEnds.has(prev.end)) return false;
  if (next.text === '}') return true;
  return next.keyword !== null && STATEMENT_START_KEYWORDS.has(next.keyword);
}

export function minifyWhitespace(source, options = {}) {
  if (typeof source !== 'string') {
    throw new TypeError('minifyWhitespace: source must be a string');
  }
  if (!options || typeof options !== 'object') {
    throw new TypeError('minifyWhitespace: options must be an object');
  }
  let profile = 'conservative';
  if (options.keepLineBreaks !== undefined) {
    if (options.keepLineBreaks !== 'conservative' && options.keepLineBreaks !== 'all') {
      throw new WhitespaceMinifyError(
        `unknown keepLineBreaks profile ${JSON.stringify(options.keepLineBreaks)} (expected "conservative" or "all")`,
        'WHITESPACE_MINIFY_INVALID_PROFILE',
      );
    }
    profile = options.keepLineBreaks;
  }
  if (source.startsWith('#!')) {
    throw new WhitespaceMinifyError(
      'hashbang is not supported by the whitespace minifier',
      'WHITESPACE_MINIFY_UNSUPPORTED_HASHBANG',
    );
  }
  const originalTokens = tokenizeEs2018Script(source);
  // M79: token-stack pass (conservative profile only) marking
  // expression-closing braces over the tokens already in hand — no extra
  // source parse; 'all' keeps every break regardless, so it is skipped there.
  const expressionBraceEnds = profile === 'all' ? null : collectExpressionBraceEnds(originalTokens);
  const parts = [];
  let prev = null;
  let lineBreaksKept = 0;
  let lineBreaksDropped = 0;
  let spacesInserted = 0;

  for (let i = 0; i < originalTokens.length; i += 1) {
    const token = originalTokens[i];
    const gap = source.slice(prev ? prev.end : 0, token.start);
    assertRetainableGap(gap, i);
    let sep = '';
    if (token.text.length > 0) {
      if (prev === null) {
        sep = '';
      } else if (isTemplateQuasiToken(prev)) {
        // Template quasi raw text is copied verbatim; the gap to the following `${`
        // or closing backtick is syntactic and always empty. Closing backticks are
        // ordinary backQuote tokens and must follow the normal gap rules below.
        sep = '';
      } else if (LINE_BREAK_RE.test(gap)) {
        if (profile !== 'all' && canDropLineBreakBefore(prev, token, expressionBraceEnds)) {
          lineBreaksDropped += 1;
          if (needsSeparator(prev, token)) {
            sep = ' ';
            spacesInserted += 1;
          }
        } else {
          lineBreaksKept += 1;
          sep = '\n';
        }
      } else if (needsSeparator(prev, token)) {
        sep = ' ';
        spacesInserted += 1;
      }
    }
    if (sep) parts.push(sep);
    if (token.text.length > 0) parts.push(token.text);
    prev = token;
  }
  // Trailing gap (whitespace/comments after the last token) is dropped intentionally,
  // but the retention guards still apply to it.
  assertRetainableGap(source.slice(prev ? prev.end : 0), originalTokens.length);
  const code = parts.join('');

  // Fail-closed verification 1: identical token stream (type identity + verbatim text).
  const outputTokens = tokenizeEs2018Script(code);
  if (outputTokens.length !== originalTokens.length) {
    throw new WhitespaceMinifyError(
      `token count changed: ${originalTokens.length} -> ${outputTokens.length}`,
      'WHITESPACE_MINIFY_TOKEN_MISMATCH',
    );
  }
  for (let i = 0; i < originalTokens.length; i += 1) {
    const a = originalTokens[i];
    const b = outputTokens[i];
    if (a.type !== b.type || a.text !== b.text) {
      throw new WhitespaceMinifyError(
        `token #${i} mismatch: expected ${a.type.label} ${JSON.stringify(a.text)} got ${b.type.label} ${JSON.stringify(b.text)}`,
        'WHITESPACE_MINIFY_TOKEN_MISMATCH',
        { tokenIndex: i },
      );
    }
  }
  // Fail-closed verification 2: ES2018 script parse.
  try {
    parse(code, { ecmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION, sourceType: 'script' });
  } catch (e) {
    throw new WhitespaceMinifyError(
      `minified output is not ES2018-compatible: ${e && e.message ? e.message : String(e)}`,
      'WHITESPACE_MINIFY_PARSE_FAILED',
    );
  }

  return {
    code,
    stats: {
      schemaVersion: WHITESPACE_MINIFY_SCHEMA_VERSION,
      profile,
      originalChars: source.length,
      minifiedChars: code.length,
      tokenCount: originalTokens.length,
      lineBreaksKept,
      lineBreaksDropped,
      spacesInserted,
    },
  };
}

// 小型源码编辑集：支持零宽插入与区间替换；replaceAbsorbing 会吸收区间内的
// 子编辑（先把子树编辑渲染成文本再加入外层替换），从而允许自底向上改写嵌套
// 表达式（`a ?? b ?? c`、链内嵌套 `?.`/`??`）。
class SourceEdits {
  constructor(source) {
    this.source = source;
    this.edits = [];
    this.seq = 0;
  }

  _assertRange(start, end) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > this.source.length) {
      throw new Error(`internal: invalid edit range ${start}..${end}`);
    }
  }

  _assertNoOverlap(start, end) {
    for (const edit of this.edits) {
      if (start === end) {
        if (edit.start === edit.end) continue;
        if (start > edit.start && start < edit.end) {
          throw new Error(`internal: insertion at ${start} falls inside edit ${edit.start}..${edit.end}`);
        }
      } else if (edit.start === edit.end) {
        if (edit.start > start && edit.start < end) {
          throw new Error(`internal: insertion at ${edit.start} falls inside edit ${start}..${end}`);
        }
      } else if (start < edit.end && edit.start < end) {
        throw new Error(`internal: overlapping edits ${start}..${end} and ${edit.start}..${edit.end}`);
      }
    }
  }

  addInsert(pos, text) {
    this._assertRange(pos, pos);
    this._assertNoOverlap(pos, pos);
    this.edits.push({ start: pos, end: pos, text, seq: this.seq++ });
  }

  addReplace(start, end, text) {
    this._assertRange(start, end);
    this._assertNoOverlap(start, end);
    this.edits.push({ start, end, text, seq: this.seq++ });
  }

  renderRange(start, end) {
    this._assertRange(start, end);
    const inside = [];
    for (const edit of this.edits) {
      const contained = edit.start >= start && edit.end <= end;
      if (contained) inside.push(edit);
      else if (edit.start < end && edit.end > start) {
        throw new Error(`internal: edit ${edit.start}..${edit.end} crosses render range ${start}..${end}`);
      }
    }
    inside.sort((a, b) => (a.start - b.start) || (a.end - b.end) || (a.seq - b.seq));
    let out = '';
    let pos = start;
    for (const edit of inside) {
      if (edit.start < pos) throw new Error(`internal: overlapping edits inside ${start}..${end}`);
      out += this.source.slice(pos, edit.start) + edit.text;
      pos = edit.end;
    }
    out += this.source.slice(pos, end);
    return out;
  }

  replaceAbsorbing(start, end, buildText) {
    this._assertRange(start, end);
    this.renderRange(start, end);
    this.edits = this.edits.filter((edit) => !(edit.start >= start && edit.end <= end));
    const text = typeof buildText === 'function' ? buildText() : buildText;
    this.addReplace(start, end, text);
  }

  renderFinal() {
    return this.renderRange(0, this.source.length);
  }
}

function collectIdentifierNames(ast) {
  const names = new Set();
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (node.type === 'Identifier' && typeof node.name === 'string') names.add(node.name);
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return names;
}

function unwrapExportName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
}

const IDENTIFIER_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyAccess(objectCode, imported) {
  if (typeof imported === 'string' && IDENTIFIER_NAME_RE.test(imported)) {
    return `${objectCode}.${imported}`;
  }
  return `${objectCode}[${JSON.stringify(imported)}]`;
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) collectPatternNames(el, out);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      return;
    default:
      return;
  }
}

function flattenChain(expression) {
  const ops = [];
  let cur = expression;
  while (cur && (cur.type === 'MemberExpression' || cur.type === 'CallExpression')) {
    if (cur.type === 'MemberExpression') {
      ops.unshift({ kind: 'member', node: cur, optional: cur.optional === true, computed: cur.computed === true });
      cur = cur.object;
    } else {
      ops.unshift({ kind: 'call', node: cur, optional: cur.optional === true });
      cur = cur.callee;
    }
  }
  return { baseNode: cur, ops };
}

function validateEs2018Script(code, label, codeKind) {
  try {
    parse(code, { ecmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION, sourceType: 'script' });
  } catch (e) {
    throw new EngineBundleError(
      `${label} is not ES2018-compatible after downgrade${codeKind ? ` (${codeKind})` : ''}: ${e && e.message ? e.message : String(e)}`,
      'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
      { file: label },
    );
  }
}

// 单模块转换：输入 record { source, ast, relPath, depMap }；返回模块体、工厂代码与降级统计。
function transformModule(record, cyclicDepIds, helpers) {
  const { source, ast, relPath, depMap } = record;
  const cyclicDeps = cyclicDepIds || null;
  const editor = new SourceEdits(source);
  const counts = {
    nullishCoalescing: 0,
    optionalChaining: 0,
    optionalCatchBinding: 0,
    bigintLiteral: 0,
  };
  const usedNames = collectIdentifierNames(ast);
  let tempCounter = 0;
  const newTemp = () => {
    let name;
    do {
      name = `$t${tempCounter}`;
      tempCounter += 1;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const newCatchName = () => {
    let name = '$c';
    let n = 0;
    while (usedNames.has(name)) {
      n += 1;
      name = `$c${n}`;
    }
    usedNames.add(name);
    return name;
  };

  const moduleScope = { temps: [] };
  const allocateTemp = (scope) => {
    const temp = newTemp();
    scope.temps.push(temp);
    return temp;
  };

  const insertFunctionTemps = (scope, bodyNode) => {
    if (!scope.temps.length) return;
    let pos = bodyNode.start + 1;
    for (const stmt of bodyNode.body || []) {
      const isDirective = stmt.type === 'ExpressionStatement'
        && stmt.expression
        && stmt.expression.type === 'Literal'
        && typeof stmt.expression.value === 'string'
        && typeof stmt.directive === 'string';
      if (!isDirective) break;
      pos = stmt.end;
    }
    editor.addInsert(pos, ` var ${scope.temps.join(', ')};`);
  };

  const transformNullish = (node, scope) => {
    const temp = allocateTemp(scope);
    const left = editor.renderRange(node.left.start, node.left.end);
    const right = editor.renderRange(node.right.start, node.right.end);
    editor.replaceAbsorbing(
      node.start,
      node.end,
      `((${temp} = (${left})) !== null && ${temp} !== void 0 ? ${temp} : (${right}))`,
    );
    counts.nullishCoalescing += 1;
  };

  const transformOptionalCatch = (node) => {
    const name = newCatchName();
    if (!source.startsWith('catch', node.start)) {
      throw new EngineBundleError(
        `internal: catch clause not found at ${relPath}:${node.start}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    editor.addInsert(node.start + 'catch'.length, ` (${name})`);
    counts.optionalCatchBinding += 1;
  };

  const rejectBigIntLiteral = (node) => {
    throw new EngineBundleError(
      `BigInt literal is not supported in the wx engine bundle (${relPath}): ES2018 JSVM has no BigInt builtin and no BigInt(...) lowering is emitted`,
      'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
      { file: relPath, bigint: node.bigint },
    );
  };

  const transformChain = (chainNode, scope) => {
    const { baseNode, ops } = flattenChain(chainNode.expression);
    if (!baseNode) {
      throw new EngineBundleError(
        `internal: empty optional chain in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    const baseCode = editor.renderRange(baseNode.start, baseNode.end);

    const emitOps = (index, current) => {
      if (index >= ops.length) return current.code;
      const op = ops[index];
      if (op.kind === 'member') {
        const suffix = op.computed
          ? `[${editor.renderRange(op.node.property.start, op.node.property.end)}]`
          : `.${op.node.property.name}`;
        if (!op.optional) {
          const code = `(${current.code})${suffix}`;
          const member = { receiverCode: current.code, receiverIsTemp: current.isTemp, suffix };
          return emitOps(index + 1, { code, isTemp: false, member });
        }
        let temp;
        let assignTest;
        if (current.isTemp) {
          temp = current.code;
          assignTest = `${temp} != null`;
        } else {
          temp = allocateTemp(scope);
          assignTest = `(${temp} = (${current.code})) != null`;
        }
        const next = {
          code: `${temp}${suffix}`,
          isTemp: false,
          member: { receiverCode: temp, receiverIsTemp: true, suffix },
        };
        const rest = emitOps(index + 1, next);
        return `(${assignTest} ? ${rest} : void 0)`;
      }
      const argsText = op.node.arguments
        .map((arg) => (arg.type === 'SpreadElement'
          ? `...${editor.renderRange(arg.argument.start, arg.argument.end)}`
          : editor.renderRange(arg.start, arg.end)))
        .join(', ');
      if (!op.optional) {
        const code = `(${current.code})(${argsText})`;
        return emitOps(index + 1, { code, isTemp: false, member: null });
      }
      if (current.member) {
        const { receiverCode, receiverIsTemp, suffix } = current.member;
        let receiverTemp;
        let assignPart = '';
        if (receiverIsTemp) {
          receiverTemp = receiverCode;
        } else {
          receiverTemp = allocateTemp(scope);
          assignPart = `${receiverTemp} = (${receiverCode})`;
        }
        const fnTemp = allocateTemp(scope);
        const fnAssign = `${fnTemp} = ${receiverTemp}${suffix}`;
        const testPart = assignPart ? `(${assignPart}, ${fnAssign}) != null` : `(${fnAssign}) != null`;
        const callCode = `${fnTemp}.call(${receiverTemp}${argsText ? `, ${argsText}` : ''})`;
        const rest = emitOps(index + 1, { code: callCode, isTemp: false, member: null });
        return `(${testPart} ? ${rest} : void 0)`;
      }
      let temp;
      let assignTest;
      if (current.isTemp) {
        temp = current.code;
        assignTest = `${temp} != null`;
      } else {
        temp = allocateTemp(scope);
        assignTest = `(${temp} = (${current.code})) != null`;
      }
      const callCode = `${temp}(${argsText})`;
      const rest = emitOps(index + 1, { code: callCode, isTemp: false, member: null });
      return `(${assignTest} ? ${rest} : void 0)`;
    };

    const text = emitOps(0, { code: `(${baseCode})`, isTemp: false, member: null });
    editor.replaceAbsorbing(chainNode.start, chainNode.end, text);
    counts.optionalChaining += 1;
  };

  const walk = (node, scope) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'ImportExpression':
        throw new EngineBundleError(
          `dynamic import() is not supported in the wx engine bundle (${relPath})`,
          'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
          { file: relPath },
        );
      case 'MetaProperty':
        if (node.meta && node.meta.name === 'import') {
          throw new EngineBundleError(
            `import.meta is not supported in the wx engine bundle (${relPath})`,
            'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
            { file: relPath },
          );
        }
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression': {
        for (const param of node.params) walk(param, scope);
        if (node.body) {
          const fnScope = { temps: [] };
          walk(node.body, fnScope);
          insertFunctionTemps(fnScope, node.body);
        }
        return;
      }
      case 'ArrowFunctionExpression': {
        for (const param of node.params) walk(param, scope);
        if (node.body && node.body.type === 'BlockStatement') {
          const arrowScope = { temps: [] };
          walk(node.body, arrowScope);
          insertFunctionTemps(arrowScope, node.body);
        } else {
          walk(node.body, scope);
        }
        return;
      }
      case 'ChainExpression':
        walk(node.expression, scope);
        transformChain(node, scope);
        return;
      case 'LogicalExpression':
        walk(node.left, scope);
        walk(node.right, scope);
        if (node.operator === '??') transformNullish(node, scope);
        return;
      case 'CatchClause':
        if (node.param) walk(node.param, scope);
        walk(node.body, scope);
        if (!node.param) transformOptionalCatch(node);
        return;
      case 'Literal':
        if (typeof node.bigint === 'string') rejectBigIntLiteral(node);
        return;
      default:
        for (const key of Object.keys(node)) {
          if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') continue;
          const value = node[key];
          if (Array.isArray(value)) {
            for (const item of value) {
              if (item && typeof item === 'object' && typeof item.type === 'string') walk(item, scope);
            }
          } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walk(value, scope);
          }
        }
    }
  };

  for (const stmt of ast.body) {
    if (record.skipStarts && record.skipStarts.has(stmt.start)) continue;
    walk(stmt, moduleScope);
  }

  // ---- ESM -> CommonJS 模块工厂改写（顶层语句）----
  const depsUsed = [];
  const depVarByDepId = new Map();
  let depVarCounter = 0;
  const newDepVar = () => {
    let name;
    do {
      name = `$m${depVarCounter}`;
      depVarCounter += 1;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const ensureDep = (depId) => {
    if (!depVarByDepId.has(depId)) {
      depVarByDepId.set(depId, newDepVar());
      depsUsed.push(depId);
    }
    return depVarByDepId.get(depId);
  };
  const depVar = (depId) => {
    if (!depVarByDepId.has(depId)) {
      throw new EngineBundleError(
        `internal: dependency ${depId} was not registered in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    return depVarByDepId.get(depId);
  };
  const depIdOf = (node) => {
    const spec = node && node.source && node.source.value;
    if (typeof spec !== 'string' || !depMap.has(spec)) {
      throw new EngineBundleError(
        `internal: unresolved module specifier ${JSON.stringify(spec)} in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    return depMap.get(spec);
  };

  const importBindings = []; // { local, depId, imported } imported:'*' for namespace
  const localExports = []; // { exported, local }
  const reExports = []; // { depId, imported, exported }
  const namespaceExports = []; // { depId, exported }
  const starExports = []; // depId
  const exportedNames = [];

  for (const stmt of ast.body) {
    if (record.skipStarts && record.skipStarts.has(stmt.start)) {
      editor.addReplace(stmt.start, stmt.end, '');
      continue;
    }
    switch (stmt.type) {
      case 'ImportDeclaration': {
        const depId = depIdOf(stmt);
        ensureDep(depId);
        for (const spec of stmt.specifiers || []) {
          if (spec.type === 'ImportDefaultSpecifier') {
            importBindings.push({ local: spec.local.name, depId, imported: 'default' });
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            importBindings.push({ local: spec.local.name, depId, imported: '*' });
          } else if (spec.type === 'ImportSpecifier') {
            const imported = unwrapExportName(spec.imported);
            if (imported === null) {
              throw new EngineBundleError(
                `unsupported import specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            importBindings.push({ local: spec.local.name, depId, imported });
          }
        }
        editor.addReplace(stmt.start, stmt.end, '');
        break;
      }
      case 'ExportNamedDeclaration': {
        if (stmt.declaration) {
          const decl = stmt.declaration;
          editor.addReplace(stmt.start, decl.start, '');
          const names = [];
          if (decl.type === 'VariableDeclaration') {
            for (const declarator of decl.declarations) collectPatternNames(declarator.id, names);
          } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
            names.push(decl.id.name);
          }
          for (const name of names) {
            localExports.push({ exported: name, local: name });
            exportedNames.push(name);
          }
        } else if (stmt.source) {
          const depId = depIdOf(stmt);
          ensureDep(depId);
          for (const spec of stmt.specifiers || []) {
            const imported = unwrapExportName(spec.local);
            const exported = unwrapExportName(spec.exported);
            if (imported === null || exported === null) {
              throw new EngineBundleError(
                `unsupported re-export specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            reExports.push({ depId, imported, exported });
            exportedNames.push(exported);
          }
          editor.addReplace(stmt.start, stmt.end, '');
        } else {
          for (const spec of stmt.specifiers || []) {
            const local = unwrapExportName(spec.local);
            const exported = unwrapExportName(spec.exported);
            if (local === null || exported === null) {
              throw new EngineBundleError(
                `unsupported export specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            localExports.push({ exported, local });
            exportedNames.push(exported);
          }
          editor.addReplace(stmt.start, stmt.end, '');
        }
        break;
      }
      case 'ExportDefaultDeclaration': {
        const decl = stmt.declaration;
        const isNamedDecl = (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id;
        if (isNamedDecl) {
          editor.addReplace(stmt.start, decl.start, '');
          localExports.push({ exported: 'default', local: decl.id.name });
        } else {
          const declText = editor.renderRange(decl.start, decl.end);
          editor.replaceAbsorbing(stmt.start, stmt.end, `exports.default = (${declText});`);
        }
        exportedNames.push('default');
        break;
      }
      case 'ExportAllDeclaration': {
        const depId = depIdOf(stmt);
        ensureDep(depId);
        const exported = unwrapExportName(stmt.exported);
        if (exported !== null) {
          namespaceExports.push({ depId, exported });
          exportedNames.push(exported);
        } else if (stmt.exported) {
          throw new EngineBundleError(
            `unsupported export * specifier in ${relPath}`,
            'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
            { file: relPath },
          );
        } else {
          starExports.push(depId);
        }
        editor.addReplace(stmt.start, stmt.end, '');
        break;
      }
      default:
        break;
    }
  }

  let body = editor.renderFinal();
  validateEs2018Script(body, relPath, 'module body');

  // ---- 组装模块工厂（CommonJS）----
  const h = helpers || { r: '$r', b: '$b', a: '$a', l: '$l' };
  const factoryLines = [];
  factoryLines.push(`// module ${record.id}: ${relPath}`);
  factoryLines.push(`function (exports, ${h.r}) {`);
  const depVars = depsUsed.map((depId) => depVar(depId));
  if (depVars.length > 0) factoryLines.push(`  var ${depVars.join(', ')};`);
  if (moduleScope.temps.length > 0) factoryLines.push(`  var ${moduleScope.temps.join(', ')};`);
  // 本地导出 getter 先于依赖 require 定义，循环依赖中已提升的函数声明可被对端读取；
  // const/let 在 TDZ 内被访问会与原生 ESM 一样抛错，不静默返回 undefined。
  for (const item of localExports) {
    factoryLines.push(`  ${h.b}(exports, ${JSON.stringify(item.exported)}, ()=>${item.local});`);
  }
  for (let i = 0; i < depsUsed.length; i += 1) {
    factoryLines.push(`  ${depVars[i]} = ${h.r}(${depsUsed[i]});`);
  }
  for (const item of reExports) {
    factoryLines.push(
      `  ${h.b}(exports, ${JSON.stringify(item.exported)}, ()=>${propertyAccess(depVar(item.depId), item.imported)});`,
    );
  }
  for (const item of namespaceExports) {
    factoryLines.push(
      `  ${h.b}(exports, ${JSON.stringify(item.exported)}, ()=>${depVar(item.depId)});`,
    );
  }
  for (const depId of starExports) {
    factoryLines.push(`  ${h.a}(exports, ${depVar(depId)});`);
  }
  if (importBindings.length > 0) {
    const eagerDecls = [];
    const lateBindings = [];
    for (const item of importBindings) {
      if (item.imported !== '*' && cyclicDeps && cyclicDeps.has(item.depId)) {
        lateBindings.push(item);
        eagerDecls.push(item.local);
      } else if (item.imported === '*') {
        eagerDecls.push(`${item.local} = ${depVar(item.depId)}`);
      } else {
        eagerDecls.push(`${item.local} = ${propertyAccess(depVar(item.depId), item.imported)}`);
      }
    }
    factoryLines.push(`  var ${eagerDecls.join(', ')};`);
    for (const item of lateBindings) {
      factoryLines.push(
        `  ${h.l}(${item.depId}, ()=>{ ${item.local} = ${propertyAccess(depVar(item.depId), item.imported)}; });`,
      );
    }
  }
  for (const line of body.split('\n')) {
    factoryLines.push(line.length > 0 ? `  ${line}` : '');
  }
  factoryLines.push('}');

  const factoryCode = factoryLines.join('\n');
  return {
    body,
    code: factoryCode,
    counts,
    depsUsed: depsUsed.slice(),
    exportedNames: exportedNames.slice(),
    imports: importBindings.length,
    exportCount: exportedNames.length,
  };
}

function resolveImportPath(fromRecord, specifier) {
  if (typeof specifier !== 'string' || !specifier) {
    throw new EngineBundleError(
      `invalid import specifier in ${fromRecord.relPath}`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath },
    );
  }
  if (specifier.startsWith('node:') || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
    throw new EngineBundleError(
      `unsupported import "${specifier}" in ${fromRecord.relPath}: the wx engine bundle only accepts relative module imports (no bare/node:/absolute specifiers)`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath, specifier },
    );
  }
  if (specifier.includes('?') || specifier.includes('#')) {
    throw new EngineBundleError(
      `unsupported import "${specifier}" in ${fromRecord.relPath}: query/hash suffixes are rejected`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath, specifier },
    );
  }
  const base = path.resolve(path.dirname(fromRecord.absPath), specifier);
  const candidates = [base, `${base}.mjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.js')];
  for (const candidate of candidates) {
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (e) {
      continue;
    }
    if (stat.isFile()) return candidate;
  }
  throw new EngineBundleError(
    `module not found: "${specifier}" imported from ${fromRecord.relPath}`,
    'WX_BUILD_ENGINE_MODULE_NOT_FOUND',
    { file: fromRecord.relPath, specifier },
  );
}

function collectModuleSpecifiers(ast) {
  const specs = [];
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source && typeof node.source.value === 'string') specs.push(node.source.value);
    } else if (node.type === 'ExportNamedDeclaration' && node.source && typeof node.source.value === 'string') {
      specs.push(node.source.value);
    }
  }
  return specs;
}

// ---- Phase E 安全桶模块裁剪（仅纯 re-export barrel 的未用导出边）----
// 纯 barrel（模块体全部是 `export ... from` 且无本地声明/副作用）在被消费时，
// 只保留提供「被导入名字」的 re-export 语句；因此只经由未用桶导出可达的纯声明
// 模块（如 air-contracts 的 validate/side-records、gpu-uploader 的 renderer-stats）
// 会从 bundle 图里整体裁掉。非 barrel 模块的 import / re-export 边从不裁剪，
// 语义与副作用保持逐字一致。
function buildExportInfo(record) {
  const own = new Map();
  const reexports = [];
  const stars = [];
  const namespaces = [];
  for (const stmt of record.ast.body) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        const decl = stmt.declaration;
        const names = [];
        if (decl.type === 'VariableDeclaration') {
          for (const declarator of decl.declarations) collectPatternNames(declarator.id, names);
        } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
          names.push(decl.id.name);
        }
        for (const name of names) own.set(name, true);
      } else if (stmt.source) {
        const depId = record.depMap.get(stmt.source.value);
        for (const spec of stmt.specifiers || []) {
          const imported = unwrapExportName(spec.local);
          const exported = unwrapExportName(spec.exported);
          if (imported !== null && exported !== null && depId !== undefined) {
            reexports.push({ exported, imported, depId });
          }
        }
      } else {
        for (const spec of stmt.specifiers || []) {
          const exported = unwrapExportName(spec.exported);
          if (exported !== null) own.set(exported, true);
        }
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      own.set('default', true);
    } else if (stmt.type === 'ExportAllDeclaration') {
      const depId = record.depMap.get(stmt.source.value);
      if (depId === undefined) continue;
      const exported = unwrapExportName(stmt.exported);
      if (exported !== null) namespaces.push({ exported, depId });
      else stars.push(depId);
    }
  }
  return { own, reexports, stars, namespaces };
}

function isPureBarrelRecord(record) {
  const body = record.ast.body;
  if (!body || body.length === 0) return false;
  let sawExportFrom = false;
  for (const stmt of body) {
    if (stmt.type === 'ExportAllDeclaration') { sawExportFrom = true; continue; }
    if (stmt.type === 'ExportNamedDeclaration' && stmt.source) { sawExportFrom = true; continue; }
    return false;
  }
  return sawExportFrom;
}

function pruneUnusedBarrelReExports(loadedModules, entryId) {
  const exportInfo = new Map();
  const pureBarrel = new Set();
  for (const rec of loadedModules) {
    exportInfo.set(rec.id, buildExportInfo(rec));
    if (isPureBarrelRecord(rec)) pureBarrel.add(rec.id);
  }
  const allNamesCache = new Map();
  const allExportNames = (id, visiting) => {
    if (allNamesCache.has(id)) return allNamesCache.get(id);
    const seen = visiting || new Set();
    if (seen.has(id)) return new Set();
    seen.add(id);
    const info = exportInfo.get(id);
    const names = new Set();
    for (const name of info.own.keys()) names.add(name);
    for (const r of info.reexports) names.add(r.exported);
    for (const ns of info.namespaces) names.add(ns.exported);
    for (const depId of info.stars) {
      for (const name of allExportNames(depId, seen)) names.add(name);
    }
    seen.delete(id);
    allNamesCache.set(id, names);
    return names;
  };

  const reachable = new Set([entryId]);
  const requiredAll = new Set([entryId]);
  const requiredNames = new Map();
  const addReq = (id, name) => {
    if (requiredAll.has(id)) return false;
    let set = requiredNames.get(id);
    if (!set) { set = new Set(); requiredNames.set(id, set); }
    if (set.has(name)) return false;
    set.add(name);
    return true;
  };
  const addAll = (id) => {
    if (requiredAll.has(id)) return false;
    requiredAll.add(id);
    requiredNames.delete(id);
    return true;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const rec of loadedModules) {
      if (!reachable.has(rec.id)) continue;
      const isAll = requiredAll.has(rec.id);
      const needed = requiredNames.get(rec.id) || null;
      const barrel = pureBarrel.has(rec.id);
      for (const stmt of rec.ast.body) {
        if (stmt.type === 'ImportDeclaration') {
          const depId = rec.depMap.get(stmt.source.value);
          if (depId === undefined) continue;
          if (!reachable.has(depId)) { reachable.add(depId); changed = true; }
          const specs = stmt.specifiers || [];
          if (specs.length === 0) {
            if (addAll(depId)) changed = true;
            continue;
          }
          for (const spec of specs) {
            if (spec.type === 'ImportDefaultSpecifier') {
              if (addReq(depId, 'default')) changed = true;
            } else if (spec.type === 'ImportNamespaceSpecifier') {
              if (addAll(depId)) changed = true;
            } else {
              const imported = unwrapExportName(spec.imported);
              if (imported !== null && addReq(depId, imported)) changed = true;
            }
          }
        } else if (stmt.type === 'ExportNamedDeclaration' && stmt.source) {
          const depId = rec.depMap.get(stmt.source.value);
          if (depId === undefined) continue;
          let keep = isAll || !barrel;
          for (const spec of stmt.specifiers || []) {
            const imported = unwrapExportName(spec.local);
            const exported = unwrapExportName(spec.exported);
            if (imported === null || exported === null) {
              if (barrel) keep = true;
              continue;
            }
            if (isAll || (needed && needed.has(exported))) {
              keep = true;
              if (addReq(depId, imported)) changed = true;
            }
          }
          if (keep && !reachable.has(depId)) { reachable.add(depId); changed = true; }
        } else if (stmt.type === 'ExportAllDeclaration') {
          const depId = rec.depMap.get(stmt.source.value);
          if (depId === undefined) continue;
          const exportedNs = unwrapExportName(stmt.exported);
          if (exportedNs !== null) {
            if (isAll || !barrel || (needed && needed.has(exportedNs))) {
              if (!reachable.has(depId)) { reachable.add(depId); changed = true; }
              if (addAll(depId)) changed = true;
            }
          } else if (isAll) {
            if (!reachable.has(depId)) { reachable.add(depId); changed = true; }
            if (addAll(depId)) changed = true;
          } else if (!barrel) {
            if (!reachable.has(depId)) { reachable.add(depId); changed = true; }
            if (needed && needed.size > 0) {
              const depNames = allExportNames(depId);
              for (const name of needed) {
                if (depNames.has(name) && addReq(depId, name)) changed = true;
              }
            }
          } else if (needed && needed.size > 0) {
            const depNames = allExportNames(depId);
            let any = false;
            for (const name of needed) {
              if (depNames.has(name)) {
                any = true;
                if (addReq(depId, name)) changed = true;
              }
            }
            if (any && !reachable.has(depId)) { reachable.add(depId); changed = true; }
          }
        }
      }
    }
  }

  const skipByRecord = new Map();
  for (const id of pureBarrel) {
    if (!reachable.has(id)) continue;
    const rec = loadedModules[id];
    const isAll = requiredAll.has(id);
    const needed = requiredNames.get(id) || new Set();
    const skip = new Set();
    for (const stmt of rec.ast.body) {
      if (stmt.type === 'ExportNamedDeclaration' && stmt.source) {
        let keep = isAll;
        if (!keep) {
          for (const spec of stmt.specifiers || []) {
            const exported = unwrapExportName(spec.exported);
            if (exported === null || needed.has(exported)) { keep = true; break; }
          }
        }
        if (!keep) skip.add(stmt.start);
      } else if (stmt.type === 'ExportAllDeclaration') {
        const depId = rec.depMap.get(stmt.source.value);
        const exportedNs = unwrapExportName(stmt.exported);
        let keep = isAll;
        if (!keep && exportedNs !== null) keep = needed.has(exportedNs);
        if (!keep && exportedNs === null && depId !== undefined) {
          const depNames = allExportNames(depId);
          for (const name of needed) {
            if (depNames.has(name)) { keep = true; break; }
          }
        }
        if (!keep) skip.add(stmt.start);
      }
    }
    skipByRecord.set(id, skip);
  }

  const finalReachable = new Set();
  const stack = [entryId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (finalReachable.has(id)) continue;
    finalReachable.add(id);
    const rec = loadedModules[id];
    const skip = skipByRecord.get(id);
    for (const stmt of rec.ast.body) {
      if (skip && skip.has(stmt.start)) continue;
      if (stmt.source && (stmt.type === 'ImportDeclaration' || stmt.type === 'ExportAllDeclaration' || stmt.type === 'ExportNamedDeclaration')) {
        const depId = rec.depMap.get(stmt.source.value);
        if (depId !== undefined && !finalReachable.has(depId)) stack.push(depId);
      }
    }
  }

  const keptIds = [];
  for (const rec of loadedModules) {
    if (finalReachable.has(rec.id)) keptIds.push(rec.id);
  }
  const idMap = new Map();
  keptIds.forEach((oldId, index) => idMap.set(oldId, index));
  return keptIds.map((oldId) => {
    const rec = loadedModules[oldId];
    const newDepMap = new Map();
    for (const [spec, oldDepId] of rec.depMap) {
      const mapped = idMap.get(oldDepId);
      if (mapped !== undefined) newDepMap.set(spec, mapped);
    }
    return {
      id: idMap.get(oldId),
      absPath: rec.absPath,
      relPath: rec.relPath,
      source: rec.source,
      ast: rec.ast,
      depMap: newDepMap,
      skipStarts: skipByRecord.get(oldId) || null,
    };
  });
}

// Tarjan SCC over the pruned module graph: map module id -> Set of direct
// dependency ids that are in the same SCC (i.e. cyclic import edges).
function computeSameComponentDeps(modules) {
  const byId = new Map(modules.map((m) => [m.id, m]));
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const componentOf = new Map();
  let counter = 0;
  let componentCounter = 0;
  const strong = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    const deps = [];
    for (const depId of byId.get(v).depMap.values()) {
      if (byId.has(depId)) deps.push(depId);
    }
    for (const w of deps) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const cid = componentCounter;
      componentCounter += 1;
      for (;;) {
        const w = stack.pop();
        onStack.delete(w);
        componentOf.set(w, cid);
        if (w === v) break;
      }
    }
  };
  for (const m of modules) {
    if (!index.has(m.id)) strong(m.id);
  }
  const sizes = new Map();
  for (const cid of componentOf.values()) sizes.set(cid, (sizes.get(cid) || 0) + 1);
  const out = new Map();
  for (const m of modules) {
    const cid = componentOf.get(m.id);
    if (sizes.get(cid) <= 1) continue;
    const cyclic = new Set();
    for (const depId of m.depMap.values()) {
      if (byId.has(depId) && componentOf.get(depId) === cid) cyclic.add(depId);
    }
    if (cyclic.size > 0) out.set(m.id, cyclic);
  }
  return out;
}

// 主入口：bundleEngine({ cwd, entry, rootDir, minifyWhitespace?, minifyProfile? })
// -> 确定性的 ES2018/CommonJS bundle 元数据与源码。M475 起默认对生成源码做
// 空白/注释压缩（minifyWhitespace: false 显式关闭；minifyProfile 默认
// 'conservative'，可选 'all'）。M79：压缩前的 bundle 已由 transformModule 逐模块
// ES2018 复解析、组装后整包亦复解析（见下方 validateEs2018Script(code, ...)
// 'bundle'），minifyWhitespace 内部再做 token 流等值 + ES2018 复解析双校验，
// 因此这里的第二次整包解析（minified）是冗余的（约 8 MB 全包重复解析）；
// 保留的失败闭合由 minifyWhitespace 自身保证，删去重复解析不改变任何
// accept/reject 结果（minified 输出的可解析性已在压缩器内证明）。
export function bundleEngine(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('bundleEngine: options must be an object');
  }
  if (options.minifyWhitespace !== undefined && typeof options.minifyWhitespace !== 'boolean') {
    throw new TypeError('bundleEngine: minifyWhitespace must be a boolean');
  }
  const minifyEnabled = options.minifyWhitespace !== false;
  const minifyProfile = options.minifyProfile === undefined ? 'conservative' : options.minifyProfile;
  if (minifyProfile !== 'conservative' && minifyProfile !== 'all') {
    throw new TypeError('bundleEngine: minifyProfile must be "conservative" or "all"');
  }
  if (options.pruneBarrelExports !== undefined && typeof options.pruneBarrelExports !== 'boolean') {
    throw new TypeError('bundleEngine: pruneBarrelExports must be a boolean');
  }
  const pruneBarrels = options.pruneBarrelExports !== false;
  const attachGlobalKey = options.attachGlobalKey === undefined || options.attachGlobalKey === null
    ? null
    : options.attachGlobalKey;
  if (attachGlobalKey !== null && (typeof attachGlobalKey !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(attachGlobalKey))) {
    throw new TypeError('bundleEngine: attachGlobalKey must be a valid global property name');
  }
  const cwdAbs = path.resolve(options.cwd || process.cwd());
  const rootAbs = path.resolve(options.rootDir || cwdAbs);
  if (typeof options.entry !== 'string' || !options.entry.trim()) {
    throw new EngineBundleError('bundleEngine: entry must be a non-empty host path', 'WX_BUILD_ENGINE_ENTRY_NOT_FOUND');
  }
  const entryAbs = path.resolve(cwdAbs, options.entry);
  let entryStat;
  try {
    entryStat = fs.statSync(entryAbs);
  } catch (e) {
    throw new EngineBundleError(
      `engine entry not found: ${entryAbs} (${e && e.message ? e.message : String(e)})`,
      'WX_BUILD_ENGINE_ENTRY_NOT_FOUND',
      { entry: entryAbs },
    );
  }
  if (!entryStat.isFile()) {
    throw new EngineBundleError(
      `engine entry is not a file: ${entryAbs}`,
      'WX_BUILD_ENGINE_ENTRY_NOT_FOUND',
      { entry: entryAbs },
    );
  }

  const relOf = (absPath) => {
    const rel = toPosix(path.relative(rootAbs, absPath));
    return rel || path.basename(absPath);
  };

  const moduleByKey = new Map();
  const loadedModules = [];

  const normalizeKey = (absPath) => {
    const resolved = path.resolve(absPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const loadModule = (absPath) => {
    const key = normalizeKey(absPath);
    const existing = moduleByKey.get(key);
    if (existing) return existing.id;
    const record = {
      id: loadedModules.length,
      absPath,
      relPath: relOf(absPath),
      source: null,
      ast: null,
      depMap: new Map(),
    };
    moduleByKey.set(key, record);
    loadedModules.push(record);
    let source;
    try {
      source = fs.readFileSync(absPath, 'utf8');
    } catch (e) {
      throw new EngineBundleError(
        `cannot read engine module ${record.relPath}: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_ENGINE_MODULE_NOT_FOUND',
        { file: record.relPath },
      );
    }
    let ast;
    try {
      ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    } catch (e) {
      throw new EngineBundleError(
        `engine module parse error in ${record.relPath}: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_ENGINE_PARSE_ERROR',
        { file: record.relPath },
      );
    }
    record.source = source;
    record.ast = ast;
    for (const spec of collectModuleSpecifiers(ast)) {
      if (record.depMap.has(spec)) continue;
      const depAbs = resolveImportPath(record, spec);
      const depId = loadModule(depAbs);
      record.depMap.set(spec, depId);
    }
    return record.id;
  };

  const entryId = loadModule(entryAbs);
  if (entryId !== 0) {
    throw new EngineBundleError('internal: entry module must be module 0', 'WX_BUILD_ENGINE_BUNDLE_FAILED');
  }

  const modules = pruneBarrels
    ? pruneUnusedBarrelReExports(loadedModules, entryId)
    : loadedModules;

  // Cyclic ESM dependency handling: for an import binding whose target module
  // sits in the same strongly-connected component, native ESM uses live
  // bindings (importers only read them after the target body ran). The
  // CommonJS-style eager snapshot would hit the target's TDZ export getter
  // while the target is still evaluating, so those bindings are applied by a
  // late-binding callback once the target module factory completes.
  const sameComponentDeps = computeSameComponentDeps(modules);

  // Helper identifiers live in the outer bundle scope; pick names that no
  // bundled module mentions so a module-local binding can never shadow them.
  const helperUsedNames = new Set();
  for (const record of modules) {
    for (const name of collectIdentifierNames(record.ast)) helperUsedNames.add(name);
  }
  const pickHelperName = (base) => {
    let name = base;
    let n = 0;
    while (helperUsedNames.has(name)) {
      n += 1;
      name = `${base}${n}`;
    }
    helperUsedNames.add(name);
    return name;
  };
  const helpers = {
    r: pickHelperName('$r'),
    b: pickHelperName('$b'),
    a: pickHelperName('$a'),
    l: pickHelperName('$l'),
    M: pickHelperName('$M'),
    C: pickHelperName('$C'),
    D: pickHelperName('$D'),
    W: pickHelperName('$W'),
    e: pickHelperName('$e'),
  };

  const transformedModules = modules.map((record) => {
    const transformed = transformModule(record, sameComponentDeps.get(record.id), helpers);
    return { record, ...transformed };
  });

  const downgrades = {
    nullishCoalescing: 0,
    optionalChaining: 0,
    optionalCatchBinding: 0,
    bigintLiteral: 0,
    modulesWithNullishCoalescing: 0,
    modulesWithOptionalChaining: 0,
  };
  for (const item of transformedModules) {
    downgrades.nullishCoalescing += item.counts.nullishCoalescing;
    downgrades.optionalChaining += item.counts.optionalChaining;
    downgrades.optionalCatchBinding += item.counts.optionalCatchBinding;
    downgrades.bigintLiteral += item.counts.bigintLiteral;
    if (item.counts.nullishCoalescing > 0) downgrades.modulesWithNullishCoalescing += 1;
    if (item.counts.optionalChaining > 0) downgrades.modulesWithOptionalChaining += 1;
  }

  const normalizeCommentPath = (p) => String(p).replace(/[\r\n]+/g, ' ');
  const moduleBlocks = transformedModules.map((item, i) => {
    const code = item.code.split('\n').map((line) => `    ${line}`).join('\n');
    return `${code}${i === transformedModules.length - 1 ? '' : ','}`;
  });

  const header = [
    '// audit wx shared engine bundle (generated by tools/wx-build/engine-bundle.mjs)',
    `// schema: ${ENGINE_BUNDLE_SCHEMA_VERSION}`,
    `// entry: ${normalizeCommentPath(transformedModules[0].record.relPath)}`,
    `// target: es2018 + commonjs (module.exports); evidence: ${ENGINE_BUNDLE_EVIDENCE_LAYER}`,
    `// modules: ${transformedModules.length}`,
  ].join('\n');

  const hasLateBindings = sameComponentDeps.size > 0;
  const runtimePreludeLines = hasLateBindings ? [
    `  var ${helpers.D} = [];`,
    `  var ${helpers.W} = [];`,
    `  function ${helpers.l}(targetId, apply) {`,
    `    if (${helpers.D}[targetId]) { apply(); return; }`,
    `    if (!${helpers.W}[targetId]) ${helpers.W}[targetId] = [];`,
    `    ${helpers.W}[targetId].push(apply);`,
    '  }',
    `  function ${helpers.r}(id) {`,
    `    if (${helpers.C}[id]) return ${helpers.C}[id].exports;`,
    `    var factory = ${helpers.M}[id];`,
    "    if (typeof factory !== 'function') throw new Error('audit-engine bundle: unknown module id ' + id);",
    '    var m = { exports: {} };',
    `    ${helpers.C}[id] = m;`,
    `    factory(m.exports, ${helpers.r});`,
    `    ${helpers.D}[id] = true;`,
    `    var waiters = ${helpers.W}[id];`,
    '    if (waiters) {',
    `      ${helpers.W}[id] = null;`,
    '      for (var w = 0; w < waiters.length; w += 1) waiters[w]();',
    '    }',
    '    return m.exports;',
    '  }',
  ] : [
    `  function ${helpers.r}(id) {`,
    `    if (${helpers.C}[id]) return ${helpers.C}[id].exports;`,
    `    var factory = ${helpers.M}[id];`,
    "    if (typeof factory !== 'function') throw new Error('audit-engine bundle: unknown module id ' + id);",
    '    var m = { exports: {} };',
    `    ${helpers.C}[id] = m;`,
    `    factory(m.exports, ${helpers.r});`,
    '    return m.exports;',
    '  }',
  ];

  const code = [
    header,
    '(function () {',
    "  'use strict';",
    `  var ${helpers.M} = [`,
    moduleBlocks.join('\n'),
    '  ];',
    `  var ${helpers.C} = [];`,
    ...runtimePreludeLines,
    `  function ${helpers.b}(target, name, getter) {`,
    '    Object.defineProperty(target, name, { enumerable: true, configurable: true, get: getter });',
    '  }',
    `  function ${helpers.a}(target, source) {`,
    '    var keys = Object.keys(source);',
    '    for (var i = 0; i < keys.length; i += 1) {',
    '      var key = keys[i];',
    "      if (key === 'default') continue;",
    '      if (Object.prototype.hasOwnProperty.call(target, key)) continue;',
    `      ${helpers.b}(target, key, (k => () => source[k])(key));`,
    '    }',
    '  }',
    `  var ${helpers.e} = ${helpers.r}(0);`,
    "  if (typeof module !== 'undefined' && module && typeof module === 'object') {",
    `    module.exports = ${helpers.e};`,
    '  }',
    ...(attachGlobalKey === null ? [] : [
      `  if (typeof GameGlobal !== 'undefined' && GameGlobal) { GameGlobal[${JSON.stringify(attachGlobalKey)}] = ${helpers.e}; }`,
    ]),
    '})();',
    '',
  ].join('\n');

  validateEs2018Script(code, `${relOf(entryAbs)} bundle`, 'bundle');

  // M475：默认压缩空白/注释；失败闭合（任何 tokenizer/守卫/复解析失败都抛
  // EngineBundleError，绝不回落写出未经验证的输出）。
  const unminifiedBytes = Buffer.byteLength(code, 'utf8');
  const unminifiedSha256 = sha256Hex(code);
  let finalCode = code;
  let finalBytes = unminifiedBytes;
  let minifyMeta = null;
  if (minifyEnabled) {
    let minifyResult;
    try {
      minifyResult = minifyWhitespace(code, { keepLineBreaks: minifyProfile });
    } catch (e) {
      throw new EngineBundleError(
        `engine bundle whitespace minify failed (${e && e.code ? e.code : 'WHITESPACE_MINIFY_FAILED'}): ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_ENGINE_MINIFY_FAILED',
        { file: `${relOf(entryAbs)} bundle`, causeCode: e && e.code ? e.code : null },
      );
    }
    finalCode = minifyResult.code;
    // M79: no second whole-bundle ES2018 parse here — minifyWhitespace already
    // proved token-stream identity and ES2018 parseability of exactly this
    // output (and the assembled `code` was validated just above). A failure
    // inside the minifier still surfaces as WX_BUILD_ENGINE_MINIFY_FAILED.
    const bytesAfter = Buffer.byteLength(finalCode, 'utf8');
    finalBytes = bytesAfter;
    minifyMeta = {
      profile: 'whitespace',
      lineBreakProfile: minifyResult.stats.profile,
      bytesBefore: unminifiedBytes,
      bytesAfter,
      charsBefore: minifyResult.stats.originalChars,
      charsAfter: minifyResult.stats.minifiedChars,
      tokenCount: minifyResult.stats.tokenCount,
      lineBreaksKept: minifyResult.stats.lineBreaksKept,
      lineBreaksDropped: minifyResult.stats.lineBreaksDropped,
      spacesInserted: minifyResult.stats.spacesInserted,
    };
  }

  const moduleMeta = transformedModules.map((item) => ({
    id: item.record.id,
    path: item.record.relPath,
    bytes: Buffer.byteLength(item.record.source, 'utf8'),
    transformedBytes: Buffer.byteLength(item.body, 'utf8'),
    imports: item.imports,
    exportCount: item.exportCount,
    dependencies: item.depsUsed.slice(),
    downgrades: { ...item.counts },
  }));

  return {
    schemaVersion: ENGINE_BUNDLE_SCHEMA_VERSION,
    evidenceLayer: ENGINE_BUNDLE_EVIDENCE_LAYER,
    targetEcmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION,
    entryPath: entryAbs,
    entryRel: relOf(entryAbs),
    code: finalCode,
    bytes: finalBytes,
    sha256: sha256Hex(finalCode),
    moduleCount: transformedModules.length,
    loadedModuleCount: loadedModules.length,
    prunedModuleCount: loadedModules.length - transformedModules.length,
    attachGlobalKey: attachGlobalKey || null,
    modules: moduleMeta,
    downgrades,
    minified: minifyEnabled,
    minify: minifyMeta,
    unminifiedBytes,
    unminifiedSha256,
  };
}
