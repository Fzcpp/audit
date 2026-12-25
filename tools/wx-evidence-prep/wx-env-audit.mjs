// WX（微信小游戏）运行环境证据准备：API 面枚举 + 桩完整性审计。
//
// 依据 docs/07 §8.2 四层证据铁律：本工具只做 L1（浏览器 mock）层的离线静态
// 准备——枚举 audit 代码实际用到的 wx API 面、审计 audit 自有 wx global shim
// 的完整性。真机（L4）与开发者工具模拟器（L3）未验项一律标 pending，
// 绝不冒称通过。本工具不启动微信开发者工具、不开真机、不改游戏源码。
//
// 分类口径（与 mission M128 任务 3 对齐）：
// - stubbed        ：audit 自有代码里存在可执行的 wx global 定义（真 stub），
//                    或 harness 域探针里带 typeof 守卫的可选引用（guarded-ref）。
// - unstubbed      ：audit 代码调用了 wx.<api>，但 audit 内无 stub 也无守卫引用。
// - mock-only      ：仅 typora wx-smoke 的浏览器 mock（typora 仓 tools/wx-smoke.mjs
//                    的 window.wx 字面量）里有定义；mock 的 canvas/Image/FS 行为与
//                    真机 JSVM 有本质差异（docs/07 §8.2 L1 行），不能据此宣称可用。
//
// 枚举范围：audit/src 与 audit/crates 下全部 .mjs/.js/.rs 文件，
// grep `wx.` 与 `WXWebAssembly` 全部调用点/引用点，并区分守卫引用与裸调用。
// 除点调用外，静态括号访问 `wx['name']`、模板插值内调用、`const w = globalThis.wx`
// 别名调用一并精确枚举；拼接/变量括号访问与 `globalThis['wx']` 持有者括号形态
// 记为动态访问点（kind=wx-dynamic），静态不可精确枚举的部分显式留痕（api='(dynamic)'），
// 避免未来新增动态调用静默消失（M128 R1 P2-1）。

import fs from 'node:fs';
import path from 'node:path';

/** typora wx-smoke mock 的 window.wx 字面量中定义的 API（只读抄录自
 *  typora-wt-audit/tools/wx-smoke.mjs:58-98，基线 c8b2f04）。未在 mock 中
 *  定义的官方 API（如 wx.loadFont、wx.getTextLineHeight、wx.loadSubpackage、
 *  wx.downloadFile、wx.getMenuButtonBoundingClientRect、wx.onWindowResize 等）
 *  在 mock 下为 undefined，归类时标 missingFromMock。 */
export const WX_SMOKE_MOCK_APIS = Object.freeze([
  'canvasToTempFilePath',
  'createCanvas',
  'createImage',
  'createInnerAudioContext',
  'getFileSystemManager',
  'getLaunchOptionsSync',
  'getStorageSync',
  'getSystemInfoSync',
  'onHide',
  'onShow',
  'onTouchCancel',
  'onTouchEnd',
  'onTouchMove',
  'onTouchStart',
  'removeStorageSync',
  'request',
  'setStorageSync',
  'wx',
]);

/** mock 里存在但行为与真机有本质差异、不可据此宣称真机可用的 API（docs/07 §8.2 L1）。 */
export const MOCK_DIVERGENT_APIS = Object.freeze({
  createCanvas: 'mock 返回真实浏览器 canvas 并 append 到 DOM，恒支持 WebGL2；真机首调才上屏、此后均为离屏（docs/07:34）',
  createImage: 'mock 返回浏览器 new Image()，支持任意相对路径/SVG/WebP；真机分包相对路径报 RET_NOT_EXISTS、URL 编码 SVG 被当文件路径、WebP 不认（docs/07:255-264）',
  getFileSystemManager: 'mock 用同步 XHR 读 HTTP 服务，能读 .js 且无 permission denied；真机包内 .js FS 读取被拒绝（docs/07:92）',
  getSystemInfoSync: 'mock 写死 pixelRatio:1, platform:\'devtools\', benchmarkLevel:30，无 safeArea/statusBarHeight/screen 系列字段（docs/07:449）',
  request: 'mock 走浏览器 fetch，无真实网络、无 downloadFile 合法域名校验（docs/07:36）',
});

/** WXWebAssembly 全局引用的证据层级：mock 无此全局（走字节 fallback 分支），
 *  模拟器探针 realm 与游戏 realm 不一致，只有真机游戏 realm 能验（docs/07:452）。 */
export const WXWEBASSEMBLY_EVIDENCE = Object.freeze({
  api: 'WXWebAssembly.instantiate',
  mockAvailable: false,
  note: 'typora wx-smoke mock 未定义 WXWebAssembly（docs/07:449）；真机要求路径字符串为 .wasm/.wasm.br、基础库 ≥2.13（.br ≥2.14），传字节/带 ?v= 查询串抛 only support file type（docs/07:138-145）',
  evidenceLayer: 'L3-simulator-pending+L4-real-device-pending',
});

const WX_CALL_RE = /\bwx(?:\?\.|\.)([A-Za-z_$][A-Za-z0-9_$]*)/g;
/** 静态可枚举的括号访问形态：`wx['name']` / `wx["name"]` / `wx?.['name']`。 */
const WX_BRACKET_RE = /\bwx(?:\?\.)?\s*\[\s*(['"])([A-Za-z_$][A-Za-z0-9_$]*)\1\s*\]/g;
/** 含非字面量表达式（拼接/变量）的括号访问，或对字面量 wx 持有者的括号成员访问：
 *  `wx['get'+'Sync']`、`wx[apiName]`、`globalThis['wx'].createCanvas()`、`globalThis['wx']`。
 *  这类动态形态在静态扫描下不可精确枚举，只能记为「动态访问点」显式留痕，
 *  避免新调用静默消失（M128 R1 P2-1）。注：本正则仅作形态文献，扫描实现用
 *  wx[...] 掩码定位 + globalThis['wx'] 原始定位两步（见 scanWxApiUsages）。 */
/** `const w = globalThis.wx`（或 window.wx/self.wx/global.wx）本地别名引入。 */
const WX_ALIAS_DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:globalThis|window|self|global)\.wx\b/g;
const WX_GLOBAL_RE = /\bWXWebAssembly\b/g;
const GUARD_PATTERNS = [
  /typeof\s+wx\s*!==\s*['"]undefined['"]/,
  /typeof\s+WXWebAssembly\s*!==\s*['"]undefined['"]/,
  /typeof\s+wx\.[A-Za-z_$][A-Za-z0-9_$]*\s*[!=]==?\s*['"]function['"]/,
  /typeof\s+WXWebAssembly\s*[!=]==?\s*['"]function['"]/,
  /\bwx\s*\?\./,
  /\bwx\s*\?\.?/,
  /\bWXWebAssembly\s*\?\./,
  /\bWXWebAssembly\s*\?\.?/,
  /globalThis\.wx\b.*\|\|/,
  /g\.wx\b.*\|\|/,
  /g\.WXWebAssembly\b.*\|\|/,
];

const DEFAULT_SCAN_EXTENSIONS = ['.js', '.mjs', '.cjs', '.rs'];
const DEFAULT_SKIP_DIRS = new Set(['node_modules', '.git', 'target', 'dist', 'out', 'verify-output']);

/** 把源码中的字符串字面量与注释掩码为空格（保留换行/列位），避免把文案里的
 *  `wx.xxx`（如错误信息字符串、注释提及）计作调用点。纯静态正则，不执行目标代码。
 *  模板字面量取例外：`` `...${expr}...` `` 插值表达式是真实可执行代码，同样枚举 wx
 *  调用（如 `` `${wx.loadFont('a')}` ``）；模板文本部分仍掩码，插值内嵌套模板/
 *  字符串/注释递归掩码（M128 R1 P2-1）。 */
export function maskStringsAndComments(source) {
  const chars = String(source).split('');
  const n = chars.length;
  const blank = (from, to) => {
    for (let i = from; i < to && i < n; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };
  // 掩码一段普通字符串（' / " / ` 非插值段），返回结束下标（越过闭合引号）；
  // 模板字面量在遇到 ${ 时停在 $ 处交由外层递归处理插值表达式。
  function scanQuoted(start, quote) {
    let j = start + 1;
    while (j < n) {
      if (chars[j] === '\\') { j += 2; continue; }
      if (quote === '`' && chars[j] === '$' && chars[j + 1] === '{') return j;
      if (chars[j] === quote) { j += 1; break; }
      if (quote !== '`' && chars[j] === '\n') break;
      j += 1;
    }
    return j;
  }
  // 扫描 ${ ... } 插值内代码（花括号深度匹配，字符串/注释/嵌套模板照常掩码），
  // 返回 ${ 的匹配 } 之后下标；插值外壳 ${ 与 } 本身掩码，内部代码保留。
  function scanInterpolation(start) {
    let depth = 1;
    let j = start + 2;
    while (j < n && depth > 0) {
      const ch = chars[j];
      const next = chars[j + 1] || '';
      if (ch === '/' && next === '/') {
        let k = j + 2;
        while (k < n && chars[k] !== '\n') k += 1;
        blank(j, k);
        j = k;
      } else if (ch === '/' && next === '*') {
        let k = j + 2;
        while (k < n && !(chars[k] === '*' && chars[k + 1] === '/')) k += 1;
        k = Math.min(n, k + 2);
        blank(j, k);
        j = k;
      } else if (ch === "'" || ch === '"' || ch === '`') {
        const segEnd = scanQuoted(j, ch);
        blank(j, segEnd);
        j = segEnd;
        if (segEnd < n && chars[j] === '$' && chars[j + 1] === '{') j = scanInterpolation(j);
      } else if (ch === '{') {
        depth += 1;
        j += 1;
      } else if (ch === '}') {
        depth -= 1;
        j += 1;
      } else {
        j += 1;
      }
    }
    blank(start, start + 2);
    if (j > start && chars[j - 1] === '}') blank(j - 1, j);
    return j;
  }
  let i = 0;
  while (i < n) {
    const ch = chars[i];
    const next = chars[i + 1] || '';
    if (ch === '/' && next === '/') {
      let j = i + 2;
      while (j < n && chars[j] !== '\n') j += 1;
      blank(i, j);
      i = j;
    } else if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < n && !(chars[j] === '*' && chars[j + 1] === '/')) j += 1;
      j = Math.min(n, j + 2);
      blank(i, j);
      i = j;
    } else if (ch === "'" || ch === '"') {
      const segEnd = scanQuoted(i, ch);
      blank(i, segEnd);
      i = segEnd;
    } else if (ch === '`') {
      // 模板字面量：文本段掩码，${} 插值内部代码保留（真实可执行代码）。
      let j = i;
      while (j < n) {
        const segEnd = scanQuoted(j, '`');
        blank(j, segEnd);
        j = segEnd;
        if (j < n && chars[j] === '$' && chars[j + 1] === '{') {
          j = scanInterpolation(j);
        } else {
          break;
        }
      }
      i = j;
    } else {
      i += 1;
    }
  }
  return chars.join('');
}

function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\r') {
      if (source[i + 1] === '\n') i += 1;
      starts.push(i + 1);
    } else if (ch === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function locateOffset(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - lineStarts[lo] + 1 };
}

function lineSnippet(source, lineStarts, line) {
  const start = lineStarts[line - 1] !== undefined ? lineStarts[line - 1] : source.length;
  let end = start;
  while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end += 1;
  const text = source.slice(start, end).trimEnd();
  return text.length > 240 ? `${text.slice(0, 240)}...` : text;
}

/** 判断某个 wx.<api> 匹配附近是否存在守卫（typeof / ?. / || 回退）。
 *  判定窗口：调用点前 3 行行首 → 调用后 80 字符（不越本行尾），窗口内守卫
 *  命中必须同时满足：
 *  - 守卫在调用点之前（``if (typeof wx...) wx.loadFont()`` 形态；守卫在调用
 *    之后不产生运行时保护，本函数不认）。例外：内嵌守卫形态（`wx?.api()` /
 *    `typeof wx.api === 'function'` / `globalThis.wx || ...`）的命中跨越或
 *    紧贴调用点本身，不要求严格在前，仍算守卫；
 *  - 守卫命中与调用点之间无语句终止符 `;`（同行与跨行统一：前序语句的守卫
 *    不泄漏到后序裸调用，如 `if (typeof wx !== 'undefined') {} ; wx.createCanvas();`
 *    同行两语句中裸调用不再误标 guarded，M128 R1 P2-2）。
 *  守卫模式含字符串字面量（'undefined'/'function'），掩码文本里已被空格化，
 *  故同时在掩码窗口与原始窗口匹配（原始窗口仅用于守卫判定，调用点本身
 *  只在掩码文本上枚举，不会引入字符串误报）。 */
function findGuardContext(maskedSource, rawSource, lineStarts, matchIndex, matchLength) {
  const { line } = locateOffset(lineStarts, matchIndex);
  let lineEnd = matchIndex;
  while (lineEnd < rawSource.length && rawSource[lineEnd] !== '\n' && rawSource[lineEnd] !== '\r') lineEnd += 1;
  const windowTo = Math.min(lineEnd, matchIndex + matchLength + 80);
  const fromLine = Math.max(1, line - 3);
  const from = lineStarts[fromLine - 1] || 0;
  const matchInWindow = matchIndex - from;
  const matchSpan = Math.max(1, matchLength);
  const windows = [
    maskedSource.slice(from, windowTo),
    rawSource.slice(from, windowTo),
  ];
  for (const pattern of GUARD_PATTERNS) {
    const globalRe = new RegExp(pattern.source, 'g');
    for (const text of windows) {
      globalRe.lastIndex = 0;
      let gm;
      while ((gm = globalRe.exec(text)) !== null) {
        const hitStart = gm.index;
        const hitEnd = gm.index + gm[0].length;
        if (hitStart >= matchInWindow + matchSpan) {
          // 守卫命中完全在调用点之后：不认（调用先执行，守卫不产生保护）。
          continue;
        }
        const betweenStart = Math.min(hitEnd, matchInWindow);
        const between = text.slice(betweenStart, matchInWindow);
        if (!between.includes(';')) return pattern.source;
        if (gm[0].length === 0) break;
      }
    }
  }
  return null;
}

const WX_GLOBAL_HOLDERS = new Set(['globalThis', 'window', 'self', 'global']);

/** 判断掩码文本里 offset 处的 `wx` 是否为裸全局（或 globalThis.wx 形态）。
 *  `obj.wx.foo` 这类普通对象成员访问返回 false（不计作 wx 调用点）。 */
function isBareWxGlobal(masked, offset) {
  let j = offset - 1;
  if (j < 0 || masked[j] !== '.') return true;
  j -= 1;
  let ident = '';
  while (j >= 0 && /[A-Za-z0-9_$]/.test(masked[j])) {
    ident = masked[j] + ident;
    j -= 1;
  }
  return WX_GLOBAL_HOLDERS.has(ident);
}

/** 扫描单段源码，枚举全部 wx API 调用点与 WXWebAssembly 全局引用点。
 *  枚举形态（按 kind 区分）：
 *  - `wx-call`：点访问 `wx.<api>` / `wx?.<api>`（裸全局或 globalThis.wx 经持有者）、
 *    静态括号访问 `wx['<api>']`（原始字符串从未掩码源码提取，因掩码会涂白字面量）、
 *    模板插值内点调用（掩码保留插值代码）；
 *  - `wx-alias-call`：`const w = globalThis.wx` 别名声明后的 `w.<api>` 点调用
 *    （裸标识符直接命中，排除 `obj.w.` 成员形态）；
 *  - `wx-dynamic`：静态不可精确枚举的动态访问点（api='(dynamic)'），含拼接/变量
 *    括号 `wx[expr]`、`globalThis['wx']` 持有者括号、别名括号 `w['name']`/`w[expr]`
 *    ——命中后恒记一条 wx-dynamic 留痕，guarded=false，绝不冒称已审计全貌；
 *  - `wxwebassembly-global`：`WXWebAssembly` 全局引用（`g.WXWebAssembly` 别名成员亦计）。
 *  返回按 (line, column) 稳定排序的命中列表；同一 (api, line, column) 去重。 */
export function scanWxApiUsages(sourceText, fileLabel = '<input>', options = {}) {
  const source = String(sourceText);
  const masked = maskStringsAndComments(source);
  const lineStarts = computeLineStarts(source);
  const hits = [];
  const seen = new Set();

  const pushHit = (kind, api, index, matchLength) => {
    const { line, column } = locateOffset(lineStarts, index);
    const key = `${kind}:${api}:${line}:${column}`;
    if (seen.has(key)) return;
    seen.add(key);
    const span = kind === 'wx-dynamic' ? 1 : (matchLength || (api.length + 3));
    const guard = (options.ignoreGuards || kind === 'wx-dynamic')
      ? null
      : findGuardContext(masked, source, lineStarts, index, span);
    hits.push({
      kind,
      api,
      file: fileLabel,
      line,
      column,
      snippet: lineSnippet(source, lineStarts, line),
      guarded: guard !== null,
      guardPattern: guard,
    });
  };

  let m;
  const aliasNames = new Set();
  WX_ALIAS_DECL_RE.lastIndex = 0;
  while ((m = WX_ALIAS_DECL_RE.exec(masked)) !== null) {
    if (m[1] !== 'wx') aliasNames.add(m[1]);
  }
  const escapeAlias = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const aliasCallRes = [...aliasNames].map((name) => new RegExp(`\\b${escapeAlias(name)}(?:\\?\\.|\\.)([A-Za-z_$][A-Za-z0-9_$]*)`, 'g'));
  const aliasBracketRes = [...aliasNames].map((name) => new RegExp(`\\b${escapeAlias(name)}(?:\\?\\.)?\\s*\\[\\s*(['"])([A-Za-z_$][A-Za-z0-9_$]*)\\1\\s*\\]`, 'g'));
  const aliasDynamicRes = [...aliasNames].map((name) => new RegExp(`\\b${escapeAlias(name)}\\s*(?:\\?\\.)?\\s*\\[[^\\]]*\\]`, 'g'));

  WX_CALL_RE.lastIndex = 0;
  while ((m = WX_CALL_RE.exec(masked)) !== null) {
    // 排除 `obj.wx.foo` 误报：wx 前紧跟 `.` 且再前面不是 globalThis/window/self/global 时不计。
    if (!isBareWxGlobal(masked, m.index)) continue;
    pushHit('wx-call', m[1], m.index, m[0].length);
  }
  for (const re of aliasCallRes) {
    re.lastIndex = 0;
    while ((m = re.exec(masked)) !== null) {
      // 别名调用只认裸标识符形态：`obj.w.foo` 不计（w 前不应紧跟 `.`）；声明点本身
      // （`const w = globalThis.wx`）的右值 wx 由点调用枚举处理。
      if (m.index > 0 && masked[m.index - 1] === '.') continue;
      pushHit('wx-alias-call', m[1], m.index, m[0].length);
    }
  }
  // 静态括号访问：在原始源码上定位 `wx[...]`（掩码会涂白括号内字符串字面量，
  // 无法在掩码文本上提取 API 名），命中起点再回掩码文本校验是否为掩码代码
  // （字符串/注释里的括访问被涂白而不在掩码文本原样保留，按掩码位置排除）。
  // 拼接/变量形态（括号内非纯静态字面量）不精确枚举，由 wx-dynamic 统一留痕。
  WX_BRACKET_RE.lastIndex = 0;
  while ((m = WX_BRACKET_RE.exec(source)) !== null) {
    if (!isBareWxGlobal(source, m.index)) continue;
    if (!masked.startsWith('wx', m.index)) continue;
    pushHit('wx-call', m[2], m.index, m[0].length);
  }
  for (const re of aliasBracketRes) {
    re.lastIndex = 0;
    while ((m = re.exec(source)) !== null) {
      if (m.index > 0 && source[m.index - 1] === '.') continue;
      if (masked.slice(m.index, m.index + 1) !== source.slice(m.index, m.index + 1)) continue;
      pushHit('wx-alias-call', m[2], m.index, m[0].length);
    }
  }
  // 动态访问形态留痕：拼接/变量括号与字面量 wx 持有者括号。静态括号形态已
  // 精确枚举（其掩码命中会与 wx-dynamic 重叠），故仅当原始括号内不是纯静态
  // 字面量、或形态为 globalThis['wx'] 持有者时才记留痕——但为保证「动态形态
  // 不可枚举」显式可见，静态括号的精确命中另记一条 wx-dynamic 记录
  // （api='(dynamic)'），审计面不得把它读成已精确枚举的 API。
  const dynamicKeys = new Set();
  const recordDynamic = (index, text) => {
    const { line, column } = locateOffset(lineStarts, index);
    const key = `${line}:${column}`;
    if (dynamicKeys.has(key)) return;
    dynamicKeys.add(key);
    pushHit('wx-dynamic', '(dynamic)', index, text.length);
  };
  // wx[...] 动态形态：在掩码文本上找 `wx[`（拼接表达式的引号已被掩码），
  // 并在原始源码同位置确认括号形态存在。
  const maskedWxBracketRe = /\bwx(?:\?\.)?\s*\[/g;
  maskedWxBracketRe.lastIndex = 0;
  while ((m = maskedWxBracketRe.exec(masked)) !== null) {
    if (!isBareWxGlobal(masked, m.index)) continue;
    recordDynamic(m.index, m[0]);
  }
  // globalThis['wx'] 持有者括号形态：字符串字面量在掩码文本中被涂白，只能在
  // 原始源码上定位、并以掩码位置校验代码性（字符串/注释内的同形文本已掩码排除）。
  const holderBracketRe = /\b(?:globalThis|window|self|global)\s*\[\s*(['"])wx\1\s*\]/g;
  holderBracketRe.lastIndex = 0;
  while ((m = holderBracketRe.exec(source)) !== null) {
    if (!masked.startsWith(m[0][0], m.index)) continue;
    recordDynamic(m.index, m[0]);
  }
  for (const re of aliasDynamicRes) {
    re.lastIndex = 0;
    while ((m = re.exec(masked)) !== null) {
      if (m.index > 0 && masked[m.index - 1] === '.') continue;
      recordDynamic(m.index, m[0]);
    }
  }
  WX_GLOBAL_RE.lastIndex = 0;
  while ((m = WX_GLOBAL_RE.exec(masked)) !== null) {
    // `g.WXWebAssembly`（模块局部别名）是守卫引用形态，保留计入但同样受守卫分类；
    // `obj.WXWebAssembly` 普通成员访问不计。此处仅排除普通对象成员形态。
    if (m.index > 0 && masked[m.index - 1] === '.') {
      let j = m.index - 2;
      let ident = '';
      while (j >= 0 && /[A-Za-z0-9_$]/.test(masked[j])) { ident = masked[j] + ident; j -= 1; }
      if (!WX_GLOBAL_HOLDERS.has(ident) && ident !== 'g') continue;
    }
    pushHit('wxwebassembly-global', 'WXWebAssembly', m.index, 15);
  }

  hits.sort((a, b) => a.line - b.line || a.column - b.column || (a.api < b.api ? -1 : a.api > b.api ? 1 : 0));
  return hits;
}

/** audit 自有代码里 wx global 的 stub 定义点枚举：在掩码源码里找
 *  `globalThis.wx =` / `window.wx =` / `self.wx =` / `global.wx =` 赋值，
 *  以及对象字面量里的 `name(...)` / `name:` 方法定义（粗粒度静态判据，
 *  结果标 stubKind=assignment|object-literal，供完整性审计复核）。 */
export function scanWxStubDefinitions(sourceText, fileLabel = '<input>') {
  const source = String(sourceText);
  const masked = maskStringsAndComments(source);
  const lineStarts = computeLineStarts(source);
  const defs = [];
  const seen = new Set();

  const assignmentRe = /\b(?:globalThis|window|self|global)\.wx\s*=(?!=)/g;
  let m;
  while ((m = assignmentRe.exec(masked)) !== null) {
    const { line, column } = locateOffset(lineStarts, m.index);
    const key = `assignment:${line}:${column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    defs.push({
      kind: 'assignment',
      file: fileLabel,
      line,
      column,
      snippet: lineSnippet(source, lineStarts, line),
    });
  }

  // 对象字面量方法定义：`name(` 或 `name:` 且 name 是已知 wx API 名。
  // 仅在文件含 assignment 或 `wx =` 字面量时才把方法名计作 stub 方法，
  // 避免把普通对象方法误判为 wx stub。
  const looksLikeWxObject = /(?:globalThis|window|self|global)\.wx\s*=/.test(masked) || /\bwx\s*=\s*\{/.test(masked) || /\bconst\s+wx\s*=\s*\{/.test(masked);
  if (looksLikeWxObject) {
    const apiSet = new Set(WX_SMOKE_MOCK_APIS);
    const methodRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\(|:)/g;
    while ((m = methodRe.exec(masked)) !== null) {
      const name = m[1];
      if (!apiSet.has(name)) continue;
      const { line, column } = locateOffset(lineStarts, m.index);
      const key = `method:${name}:${line}:${column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      defs.push({
        kind: 'object-method',
        api: name,
        file: fileLabel,
        line,
        column,
        snippet: lineSnippet(source, lineStarts, line),
      });
    }
  }

  defs.sort((a, b) => a.line - b.line || a.column - b.column || ((a.api || '') < (b.api || '') ? -1 : 1));
  return defs;
}

function isFileIncluded(filePath, extensions) {
  const ext = path.extname(filePath).toLowerCase();
  return extensions.has(ext);
}

function walkScanFiles(rootDir, extensions, skipDirs) {
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        stack.push(full);
      } else if (entry.isFile() && isFileIncluded(full, extensions)) {
        out.push(full);
      }
    }
  }
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** 对一组根目录（audit/src、audit/crates 等）做 wx API 面枚举 + stub 扫描。
 *  roots: [{ label, dir }]，label 为报告里用的相对前缀（如 'audit/src'）。
 *  返回确定性排序结果：apis 按名称字典序，callSites 按 (api, file, line, column)。 */
export function enumerateWxApiSurface(roots, options = {}) {
  const extensions = new Set((options.extensions || DEFAULT_SCAN_EXTENSIONS).map((e) => e.toLowerCase()));
  const skipDirs = options.skipDirs ? new Set(options.skipDirs) : DEFAULT_SKIP_DIRS;

  const allCallSites = [];
  const allStubDefs = [];
  const scannedFiles = [];
  const missingRoots = [];

  for (const root of roots) {
    const files = walkScanFiles(root.dir, extensions, skipDirs);
    if (files.length === 0) {
      missingRoots.push(root.label);
      continue;
    }
    for (const absFile of files) {
      const rel = `${root.label}/${path.relative(root.dir, absFile).replace(/\\/g, '/')}`;
      scannedFiles.push(rel);
      let text;
      try {
        text = fs.readFileSync(absFile, 'utf8');
      } catch {
        continue;
      }
      for (const hit of scanWxApiUsages(text, rel)) allCallSites.push(hit);
      for (const def of scanWxStubDefinitions(text, rel)) allStubDefs.push(def);
    }
  }

  scannedFiles.sort();
  allCallSites.sort((a, b) =>
    (a.api < b.api ? -1 : a.api > b.api ? 1 : 0) ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
    a.line - b.line || a.column - b.column);
  allStubDefs.sort((a, b) =>
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
    a.line - b.line || a.column - b.column);

  const dynamicAccessSites = allCallSites.filter((s) => s.kind === 'wx-dynamic');
  const stubbedApis = new Set();
  const assignmentDefs = [];
  for (const def of allStubDefs) {
    if (def.kind === 'assignment') assignmentDefs.push(def);
    if (def.kind === 'object-method' && def.api) stubbedApis.add(def.api);
  }

  const mockSet = new Set(WX_SMOKE_MOCK_APIS);
  const byApi = new Map();
  for (const site of allCallSites) {
    let entry = byApi.get(site.api);
    if (!entry) {
      entry = { api: site.api, callSites: [], guardedCallSites: 0, unguardedCallSites: 0 };
      byApi.set(site.api, entry);
    }
    entry.callSites.push({ file: site.file, line: site.line, column: site.column, kind: site.kind, guarded: site.guarded, snippet: site.snippet });
    if (site.guarded) entry.guardedCallSites += 1;
    else entry.unguardedCallSites += 1;
  }

  const apis = [...byApi.values()]
    .sort((a, b) => (a.api < b.api ? -1 : a.api > b.api ? 1 : 0))
    .map((entry) => {
      const isWxWebAssembly = entry.api === 'WXWebAssembly';
      const inMock = mockSet.has(entry.api);
      const hasStub = stubbedApis.has(entry.api);
      const allGuarded = entry.callSites.length > 0 && entry.callSites.every((s) => s.guarded);
      let classification;
      if (isWxWebAssembly) {
        classification = 'mock-only';
      } else if (entry.api === '(dynamic)') {
        // 动态访问留痕：静态不可精确枚举，单独成类、完整性审计记缺口，绝不静默消失。
        classification = 'dynamic';
      } else if (hasStub) {
        classification = 'stubbed';
      } else if (allGuarded) {
        // 全部调用点都有 typeof/?. 守卫：环境探测桩的「守卫引用」形态。
        // audit 内确无真 stub 定义时，守卫只能保证 mock 下不抛错，
        // 真机形态仍待验；在完整性审计中单独成类 'guarded-ref'。
        classification = 'guarded-ref';
      } else if (inMock) {
        classification = 'mock-only';
      } else {
        classification = 'unstubbed';
      }
      return {
        api: entry.api,
        classification,
        inWxSmokeMock: inMock,
        mockDivergent: Boolean(MOCK_DIVERGENT_APIS[entry.api]),
        mockDivergenceNote: MOCK_DIVERGENT_APIS[entry.api] || null,
        stubbedInAudit: hasStub,
        missingFromMock: !inMock,
        evidenceLayer: isWxWebAssembly ? WXWEBASSEMBLY_EVIDENCE.evidenceLayer : (classification === 'unstubbed' ? 'L3-simulator-pending+L4-real-device-pending' : 'L1-mock-covers-call-shape-only'),
        callSiteCount: entry.callSites.length,
        guardedCallSites: entry.guardedCallSites,
        unguardedCallSites: entry.unguardedCallSites,
        callSites: entry.callSites,
      };
    });

  return {
    scannedFiles,
    scannedFileCount: scannedFiles.length,
    missingRoots,
    apis,
    apiCount: apis.length,
    callSiteCount: allCallSites.length,
    dynamicAccessSites: dynamicAccessSites.map((s) => ({ file: s.file, line: s.line, column: s.column, kind: s.kind, api: s.api, snippet: s.snippet })),
    dynamicAccessSiteCount: dynamicAccessSites.length,
    stubDefinitions: allStubDefs,
    stubAssignmentCount: assignmentDefs.length,
    stubbedApiNames: [...stubbedApis].sort(),
  };
}

/** 桩完整性审计：汇总未 stub 的 API 名单（完整性缺口），供报告与测试非空断言。
 *  返回：unstubbedApis（完全无 stub 无守卫的）、guardedRefApis（仅守卫引用）、
 *  mockOnlyApis（仅 wx-smoke mock 有）、stubbedApis（真 stub 已定义）、
 *  dynamicAccessApis（动态访问留痕，恒含 '(dynamic)' 且恒记一条缺口——
 *  动态形态静态不可精确枚举，完整性不得宣称齐全）。 */
export function auditWxStubCompleteness(enumeration) {
  const byClassification = { stubbed: [], 'guarded-ref': [], 'mock-only': [], unstubbed: [], dynamic: [] };
  for (const entry of enumeration.apis) {
    if (byClassification[entry.classification]) byClassification[entry.classification].push(entry.api);
  }
  for (const key of Object.keys(byClassification)) byClassification[key].sort();

  // 动态访问留痕恒以分类存在（即使无命中也显式给出空名单）——调用方不得把
  // 「无动态访问点」读成「动态形态已审计齐全」，恒记动态缺口一条。
  const dynamicSites = (enumeration.dynamicAccessSites || []).map((s) => ({ file: s.file, line: s.line, column: s.column, snippet: s.snippet }));
  const missing = [];
  for (const api of byClassification.unstubbed) {
    missing.push({ api, reason: 'audit 代码调用 wx.' + api + '，但 audit 内无 stub 定义、无守卫引用、typora wx-smoke mock 亦无此 API', evidenceLayer: 'L3-simulator-pending+L4-real-device-pending' });
  }
  for (const api of byClassification['mock-only']) {
    missing.push({ api, reason: 'wx.' + api + ' 仅在 typora wx-smoke 浏览器 mock 中有定义，audit 内无真 stub；mock 行为与真机 JSVM 不一致（docs/07 §8.2 L1），不可据此宣称真机可用', evidenceLayer: 'L1-mock-covers-call-shape-only' });
  }
  for (const api of byClassification['guarded-ref']) {
    missing.push({ api, reason: 'wx.' + api + ' 在 audit 内仅以 typeof/?. 守卫可选引用形态出现（环境探测桩），无真实 stub 实现；真机返回形态待验', evidenceLayer: 'L3-simulator-pending+L4-real-device-pending' });
  }
  const dynamicApiSeen = byClassification.dynamic.includes('(dynamic)');
  if (dynamicApiSeen) {
    missing.push({ api: '(dynamic)', reason: `动态访问形态（${dynamicSites.length} 处留痕：wx['拼接/变量']、globalThis['wx']、别名括号等）静态不可精确枚举实际 API 名；本工具只显式留痕不冒称已审计全貌，L3/L4 须补人工枚举（M128 R1 P2-1）`, evidenceLayer: 'L3-simulator-pending+L4-real-device-pending' });
  }

  return {
    byClassification,
    stubbedApis: byClassification.stubbed,
    guardedRefApis: byClassification['guarded-ref'],
    mockOnlyApis: byClassification['mock-only'],
    unstubbedApis: byClassification.unstubbed,
    dynamicAccessApis: byClassification.dynamic,
    dynamicAccessSites: dynamicSites,
    dynamicAccessSiteCount: dynamicSites.length,
    missing,
    missingCount: missing.length,
    complete: byClassification.unstubbed.length === 0 && !dynamicApiSeen,
    hasAnyStubAssignment: enumeration.stubAssignmentCount > 0,
    note: enumeration.stubAssignmentCount === 0
      ? 'audit 内未发现 globalThis.wx/window.wx 赋值式 stub 定义（桩完整性缺口本身记入报告）；harness 域探针的 WXWebAssembly 守卫引用 ≠ 可运行 stub'
      : 'audit 内存在 wx global 赋值式 stub 定义，见 stubDefinitions 明细',
  };
}
