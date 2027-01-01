// M475：wx 共享引擎 bundle 确定性空白/注释压缩器（engine-bundle.mjs 内嵌，默认开启）。
// 纯 Node（L1 静态字节/语法 + vm 导出对拍）：token 流逐项相同、位置无关 AST 指纹
// 相同、ES2018 复解析与 wx 源码扫描 0 违规、48 个词法/ASI/模板/正则对抗用例、
// review 回归（闭合反引号后换行与末尾带点数字字面量分隔符，双 profile + 真实
// bundle 牙）、固定样本确定性 sha（含跨进程）、vm 顶层导出/descriptor/值等价、fail-closed
// （hashbang/坏输入/不可解析/保留注释守卫/bundleEngine 与 buildWxPackage 集成）
// 以及 minifyWhitespace:false 时输出与 M464 前逐字节一致（pin 旧 sha/字节）。
// 不证明微信模拟器（L3）或真机（L4）结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import {
  EngineBundleError,
  WHITESPACE_MINIFY_SCHEMA_VERSION,
  WhitespaceMinifyError,
  bundleEngine,
  minifyWhitespace,
} from '../../tools/wx-build/engine-bundle.mjs';
import { WxBuildError, buildWxPackage } from '../../tools/wx-build/build-wx.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
}

function assertEs2018Clean(code, label) {
  assert.doesNotThrow(
    () => acornParse(code, { ecmaVersion: 2018, sourceType: 'script' }),
    `${label}: must parse as ES2018 script`,
  );
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? token may remain`);
  assert.equal(questionDot, 0, `${label}: no ?. token may remain`);
}

function tokenSnapshot(code) {
  const tokens = [];
  const tok = tokenizer(code, { ecmaVersion: 2018, sourceType: 'script' });
  for (;;) {
    const token = tok.getToken();
    if (!token || token.type === tokTypes.eof) break;
    tokens.push({
      type: token.type,
      label: token.type.label || token.type.keyword || '',
      text: code.slice(token.start, token.end),
    });
  }
  return tokens;
}

function tokenGaps(code) {
  const tokens = [];
  const tok = tokenizer(code, { ecmaVersion: 2018, sourceType: 'script' });
  for (;;) {
    const token = tok.getToken();
    if (!token || token.type === tokTypes.eof) break;
    tokens.push({ type: token.type, start: token.start, end: token.end });
  }
  return tokens.map((token, i) => ({
    type: token.type,
    gapAfter: code.slice(token.end, i + 1 < tokens.length ? tokens[i + 1].start : code.length),
  }));
}

function assertSameTokenStream(codeA, codeB, label) {
  const a = tokenSnapshot(codeA);
  const b = tokenSnapshot(codeB);
  assert.equal(b.length, a.length, `${label}: token count changed ${a.length} -> ${b.length}`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].type !== b[i].type || a[i].text !== b[i].text) {
      assert.fail(
        `${label}: token #${i} mismatch: expected ${a[i].label} ${JSON.stringify(a[i].text)} got ${b[i].label} ${JSON.stringify(b[i].text)}`,
      );
    }
  }
  return a.length;
}

// 位置无关 AST 结构指纹（跳过 start/end/loc/range，流式 sha256）。
function astFingerprint(code) {
  const ast = acornParse(code, { ecmaVersion: 2018, sourceType: 'script' });
  const hash = createHash('sha256');
  const SKIP = new Set(['start', 'end', 'loc', 'range']);
  const marker = (text) => ({ __m475Marker: text });
  const stack = [ast];
  while (stack.length > 0) {
    const v = stack.pop();
    if (v && typeof v === 'object' && typeof v.__m475Marker === 'string') {
      hash.update(v.__m475Marker);
      continue;
    }
    if (v === null) { hash.update('null;'); continue; }
    const t = typeof v;
    if (t === 'string') { hash.update(`s:${JSON.stringify(v)};`); continue; }
    if (t === 'number') { hash.update(`n:${Object.is(v, -0) ? '-0' : String(v)};`); continue; }
    if (t === 'boolean') { hash.update(`b:${v};`); continue; }
    if (t === 'undefined') { hash.update('u;'); continue; }
    if (t === 'bigint') { hash.update(`bi:${String(v)};`); continue; }
    if (v instanceof RegExp) { hash.update(`re:${v.source}/${v.flags};`); continue; }
    if (Array.isArray(v)) {
      hash.update(`A${v.length}[`);
      stack.push(marker(']'));
      for (let i = v.length - 1; i >= 0; i -= 1) stack.push(v[i]);
      continue;
    }
    const keys = Object.keys(v).filter((k) => !SKIP.has(k));
    hash.update(`O${keys.length}{`);
    stack.push(marker('}'));
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      stack.push(v[keys[i]]);
      stack.push(marker(`k:${keys[i]};`));
    }
  }
  return hash.digest('hex');
}

function loadBundleInVm(code) {
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'shared/audit-engine.js' });
  return sandbox.module.exports;
}

// 逐导出对拍：导出名、descriptor 形状、原始值、嵌套命名空间、函数 name/length。
function compareExports(base, mini) {
  const mismatches = [];
  let comparedNodes = 0;
  let comparedFunctions = 0;
  const seen = new Map();
  const describe = (v) => {
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'function') return `function ${v.name}/${v.length}`;
    if (t === 'object') return Object.prototype.toString.call(v);
    return t;
  };
  const walk = (a, b, p, depth) => {
    comparedNodes += 1;
    if (Object.is(a, b)) return;
    const ta = typeof a;
    const tb = typeof b;
    if (ta !== tb) { mismatches.push({ path: p, kind: 'typeof', a: describe(a), b: describe(b) }); return; }
    if (ta === 'function') {
      comparedFunctions += 1;
      if (a.name !== b.name || a.length !== b.length) {
        mismatches.push({ path: p, kind: 'function-metadata', a: describe(a), b: describe(b) });
      }
      return;
    }
    if (ta !== 'object' || a === null || b === null) {
      mismatches.push({ path: p, kind: 'primitive', a: describe(a), b: describe(b) });
      return;
    }
    const tagA = Object.prototype.toString.call(a);
    const tagB = Object.prototype.toString.call(b);
    if (tagA !== tagB) { mismatches.push({ path: p, kind: 'object-tag', a: tagA, b: tagB }); return; }
    if (tagA === '[object RegExp]') {
      if (a.source !== b.source || a.flags !== b.flags) mismatches.push({ path: p, kind: 'regexp' });
      return;
    }
    if (depth <= 0) return;
    if (seen.has(a)) {
      if (!seen.get(a).has(b)) mismatches.push({ path: p, kind: 'cycle-shape' });
      return;
    }
    seen.set(a, new Set([b]));
    const keysA = Object.getOwnPropertyNames(a).sort();
    const keysB = Object.getOwnPropertyNames(b).sort();
    if (keysA.length !== keysB.length || keysA.some((k, i) => k !== keysB[i])) {
      mismatches.push({ path: p, kind: 'own-keys', a: keysA.slice(0, 12), b: keysB.slice(0, 12) });
      return;
    }
    for (const k of keysA) {
      const da = Object.getOwnPropertyDescriptor(a, k);
      const db = Object.getOwnPropertyDescriptor(b, k);
      if (Boolean(da.get) !== Boolean(db.get) || da.enumerable !== db.enumerable || da.configurable !== db.configurable) {
        mismatches.push({ path: `${p}.${k}`, kind: 'descriptor-flags' });
        continue;
      }
      let va;
      let vb;
      try { va = da.get ? da.get.call(a) : da.value; } catch (e) { va = `throw:${e && e.name}`; }
      try { vb = db.get ? db.get.call(b) : db.value; } catch (e) { vb = `throw:${e && e.name}`; }
      walk(va, vb, `${p}.${k}`, depth - 1);
    }
  };
  const namesA = Object.getOwnPropertyNames(base).sort();
  const namesB = Object.getOwnPropertyNames(mini).sort();
  if (namesA.length !== namesB.length || namesA.some((n, i) => n !== namesB[i])) {
    mismatches.push({
      path: '<root>',
      kind: 'export-names',
      onlyA: namesA.filter((n) => !namesB.includes(n)),
      onlyB: namesB.filter((n) => !namesA.includes(n)),
    });
  } else {
    for (const name of namesA) {
      const da = Object.getOwnPropertyDescriptor(base, name);
      const db = Object.getOwnPropertyDescriptor(mini, name);
      if (Boolean(da.get) !== Boolean(db.get) || da.enumerable !== db.enumerable || da.configurable !== db.configurable) {
        mismatches.push({ path: name, kind: 'root-descriptor' });
        continue;
      }
      let va;
      let vb;
      try { va = da.get ? da.get.call(base) : da.value; } catch (e) { va = `throw:${e && e.name}`; }
      try { vb = db.get ? db.get.call(mini) : db.value; } catch (e) { vb = `throw:${e && e.name}`; }
      walk(va, vb, name, 5);
    }
  }
  return { mismatches, comparedNodes, comparedFunctions, names: namesA };
}

let realBundlesCache = null;
function getRealBundles() {
  if (!realBundlesCache) {
    const mini = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
    const raw = bundleEngine({
      cwd: AUDIT_ROOT,
      entry: ENGINE_ENTRY_REL,
      rootDir: AUDIT_ROOT,
      minifyWhitespace: false,
    });
    realBundlesCache = { mini, raw };
  }
  return realBundlesCache;
}

test('M475 default minify: real engine bundle is minified deterministically with identical tokens/AST/downgrades, ES2018-clean and scan-clean', () => {
  const { mini, raw } = getRealBundles();

  assert.equal(mini.minified, true, 'bundleEngine must minify whitespace by default (M475)');
  assert.equal(mini.minify.profile, 'whitespace');
  assert.equal(mini.minify.lineBreakProfile, 'conservative');
  assert.equal(mini.minify.bytesBefore, raw.bytes);
  assert.equal(mini.minify.bytesAfter, mini.bytes);
  assert.equal(mini.sha256, sha256(mini.code));
  assert.equal(mini.bytes, Buffer.byteLength(mini.code, 'utf8'));
  assert.equal(mini.unminifiedBytes, raw.bytes);
  assert.equal(mini.unminifiedSha256, raw.sha256);
  assert.ok(
    mini.bytes < raw.bytes,
    `minified bundle ${mini.bytes} B must be smaller than the unminified bundle ${raw.bytes} B`,
  );
  // 防回归牙：M475 实测约 −34%，M79（语句块闭合 `}` 后换行折叠）实测约 −46.6%，
  // 要求至少 −30%（若压缩器退化为 no-op 直接转红）。M79 归属见
  // wx-m79-bundle-minify-hotpath-opt.test.mjs 的 45% 精确牙。
  assert.ok(
    mini.bytes <= Math.floor(raw.bytes * 0.7),
    `expected >=30% byte reduction, got ${raw.bytes} -> ${mini.bytes}`,
  );
  assert.ok(mini.minify.lineBreaksDropped > 0, 'conservative profile must drop ASI-safe line breaks');
  assert.ok(mini.minify.lineBreaksKept > 0, 'ASI-sensitive line breaks must be kept');
  // M79: statement-block closing braces no longer keep their breaks; the kept
  // count must stay far below the M475 ~21k (measured ~5.7k on this tree).
  assert.ok(mini.minify.lineBreaksKept < 10000, `M79 kept breaks ${mini.minify.lineBreaksKept} must stay < 10000`);
  assert.ok(mini.minify.tokenCount > 100000, `unexpectedly low token count ${mini.minify.tokenCount}`);
  assert.ok(mini.code.split('\n').length < raw.code.split('\n').length);

  // 显式关闭时的增量字段：不压缩、不改变旧字段语义。
  assert.equal(raw.minified, false);
  assert.equal(raw.minify, null);
  assert.equal(raw.unminifiedBytes, raw.bytes);
  assert.equal(raw.unminifiedSha256, raw.sha256);
  assert.equal(raw.sha256, sha256(raw.code));
  assert.equal(raw.bytes, Buffer.byteLength(raw.code, 'utf8'));
  assert.ok(raw.code.startsWith('// audit wx shared engine bundle (generated by tools/wx-build/engine-bundle.mjs)\n'));
  assert.ok(raw.code.includes('// module 0: tools/wx-build/engine-entry.mjs'));

  // 模块图/降级/模块元数据不因压缩改变。
  assert.equal(mini.schemaVersion, raw.schemaVersion);
  assert.equal(mini.targetEcmaVersion, 2018);
  assert.equal(mini.moduleCount, raw.moduleCount);
  // Phase E closure with Phase B runtime v2 emission (emitter + record-v2 +
  // side-tables-core in graph; rust-layout reaches ust1-codec, which pulls the
  // side-table validate + codec modules into the graph; the facade + schema
  // stay out):
  // M560 re-pin against the current base build output: 124 loaded modules /
  // 1 pure-barrel-only pruned / 123 bundled. src/air-svg/sgp1-reader.mjs
  // joined the closure when M522 wired the SGP1 paint stream into
  // kernel-resolver + svg1-packer (a legitimate new decoder module, not a
  // retired legacy one). Prior M448 pin was 123 loaded / 1 pruned / 122
  // bundled after M426 deleted the air-contracts/index.mjs barrel and its
  // pruned-only validate.mjs leaf (M409 was 117/3/114; SRLAST was 125/2/123).
  assert.equal(mini.loadedModuleCount, 124);
  assert.equal(mini.prunedModuleCount, 1);
  assert.equal(mini.moduleCount, 123);
  assert.deepEqual(mini.downgrades, raw.downgrades);
  assert.deepEqual(mini.modules, raw.modules);

  // token 流逐项相同（type 对象身份 + 原文），token 计数与统计一致。
  const tokenCount = assertSameTokenStream(raw.code, mini.code, 'real engine bundle');
  assert.equal(tokenCount, mini.minify.tokenCount);

  // 位置无关 AST 指纹相同；ES2018 复解析无 ??/?. 残留；源码扫描 0 违规。
  assert.equal(astFingerprint(mini.code), astFingerprint(raw.code), 'position-free AST fingerprint must match');
  assertEs2018Clean(mini.code, 'minified real engine bundle');
  assert.deepEqual(scanSourceText(mini.code, 'shared/audit-engine.js'), [], 'minified bundle must satisfy wx-ir-audit source rules');

  // 同进程重复生成确定性；直接调用压缩器与 bundleEngine 输出逐字节一致。
  const again = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  assert.equal(again.code, mini.code, 'default minified bundle must be deterministic');
  assert.equal(again.sha256, mini.sha256);
  assert.equal(again.bytes, mini.bytes);
  const direct = minifyWhitespace(raw.code, { keepLineBreaks: 'conservative' });
  assert.equal(direct.code, mini.code, 'bundleEngine default output must equal minifyWhitespace(raw bundle)');
  assert.equal(direct.stats.schemaVersion, WHITESPACE_MINIFY_SCHEMA_VERSION);
  assert.equal(direct.stats.tokenCount, tokenCount);
});

// 48 个对抗用例（移植自 M467 out/m467/04-edge-cases.mjs；throw-newline 为语法错误，
// 不作为可压缩输入）：ASI/受限产生式、模板 raw 空白、正则/除法歧义、指令序言、
// 数字点号、++/-- 拼接、HTML 注释形、Unicode 转义、块注释换行等。
const ADVERSARIAL_CASES = [
  ['asi-return-newline', 'function f(g) {\n  return\n  g;\n}\n'],
  ['asi-return-same-line', 'function f(g) { return /* c */ g; }\n'],
  ['restricted-block-comment-newline', 'function f() {\n  return /*\n  */ 1;\n}\n'],
  ['asi-postfix-increment', 'let a = 1, b = 2;\na\n++\nb;\n'],
  ['asi-break-label', 'outer: while (true) {\n  break\n  outer;\n}\n'],
  ['asi-continue', 'while (true) {\n  continue\n}\n'],
  ['asi-call-paren-continuation', 'const a = f\n(g);\n'],
  ['asi-array-continuation', 'const a = f\n[0];\n'],
  ['asi-regex-vs-division', 'const a = 10, b = 2, g = 5;\nconst x = a / b / g;\nconst r = /a\\/b/gi;\nconst y = a / /ab/.exec("ab").length;\n'],
  ['asi-regex-after-return', 'function f() { return /x+/.test("x"); }\n'],
  ['let-newline-bracket', 'let\n[a] = [1];\n'],
  ['async-newline-function', 'async\nfunction f() { return 1; }\n'],
  ['async-arrow', 'const f = async (x) =>\n  x + 1;\n'],
  ['arrow-newline-after-operator', 'const f = (x) =>\n  x * 2;\n'],
  ['yield-restricted', 'function* g() {\n  yield\n  1;\n  yield 2;\n}\n'],
  ['template-multiline', 'const a = 1;\nconst t = `line1\n  ${a + 1}\n${`nested ${a}`}\nend`;\n'],
  ['template-tagged', 'function tag(s, ...v) { return s.join("|") + v.join(","); }\nconst out = tag\n`a${1}b`;\n'],
  ['template-whitespace-sensitive', 'const t = `  ${"x"}  `;\nconst t2 = `${""}`;\nconst t3 = ``;\n'],
  ['directive-prologue', '"use strict";\nfunction f() {\n  "use strict";\n  return 1;\n}\n'],
  ['strings-with-comment-tokens', 'const a = "http://example.com/*not-comment*/";\nconst b = \'// also not a comment\';\n'],
  ['numeric-dot-access', 'const x = 1 .toString();\nconst y = 1.5;\nconst z = .5 + 1.;\n'],
  ['ternary-dot-number', 'const a = 1;\nconst v = a ? .5 : 1;\n'],
  ['plus-plus-spacing', 'let a = 1, b = 2;\nconst c = a + +b;\nconst d = a - -b;\nconst e = a++ + ++b;\n'],
  ['division-regex-spacing', 'const a = 4, b = 2;\nconst c = a / b;\nconst d = /x/;\nconst e = a / /x/.source.length;\n'],
  ['html-comment-like-sequence', 'const a = 1;\nconst b = a < !--a;\n'],
  ['unicode-identifiers', 'const 变量 = 1;\nconst \\u0061b = 2;\nconst s = "中文/*x*/";\n'],
  ['regex-flags-merge', 'const r = /ab/g;\nconst s = typeof r;\nconst t = r instanceof RegExp;\n'],
  ['object-array-literals', 'const o = {\n  a: 1,\n  b: [1, 2, 3],\n  "c": (x) => ({ x }),\n};\n'],
  ['switch-case', 'function f(x) {\n  switch (x) {\n    case\n    1:\n      return "a";\n    default:\n      return "b";\n  }\n}\n'],
  ['do-while', 'let i = 0;\ndo\n  i += 1;\nwhile (i < 3);\n'],
  ['try-catch-finally', 'function f() {\n  try\n  {\n    return 1;\n  }\n  catch\n  (e)\n  {\n    return e;\n  }\n  finally\n  {\n    void 0;\n  }\n}\n'],
  ['class-declaration', 'class\nA\n{\n  m()\n  {\n    return 1;\n  }\n}\nnew A();\n'],
  ['newline-before-operator-continuation', 'const a = 1\n  + 2\n  * 3;\n'],
  ['newline-after-comma-in-expr', 'const a = [\n  1,\n  2,\n].map(\n  (x) =>\n    x + 1,\n);\n'],
  ['block-comment-between-tokens', 'const a = 1/*x*/+/*y*/2;\nconst b = a/*z*/.toString();\n'],
  ['block-comment-identifier-gap', 'const a = 1;\nconst b = a/*x*/in/*y*/{a:1};\n'],
  ['newline-in-block-comment-between-expressions', 'let a = 1;\nconst b = a /*\n*/ + 2;\n'],
  ['keyword-minus-minus', 'function f(a) {\n  return a\n    - -1;\n}\n'],
  ['empty-statement-semicolon', ';;;\nfor (;;) {\n  break;\n}\n'],
  ['getter-setter', 'const o = {\n  get x() { return 1; },\n  set x(v) { this._x = v; },\n};\n'],
  ['spread-rest', 'const f = (...xs) => [0, ...xs];\nconst { a, ...rest } = { a: 1, b: 2 };\n'],
  ['logical-ops-parens', 'const a = (1 && 2) || 3;\nconst b = (0 || "a") && "b";\n'],
  ['nullish-optional-downgraded-shape', 'const a = { b: { c: 1 } };\nconst x = a && a.b ? a.b.c : void 0;\n'],
  ['regex-division-ambient', 'let a = 2, b = 3, g = 4;\nconst x = a / b / g;\nconst re = /[/]/;\nconst y = a\n/ b;\n'],
  ['label-continue-newline', 'a: for (let i = 0; i < 1; i += 1) {\n  continue\n  a;\n}\n'],
  ['return-object-newline', 'function f() {\n  return\n  { a: 1 };\n}\n'],
  ['throw-same-line', 'function f() { throw new Error("x"); }\n'],
  ['switch-default-newline', 'function f(x) { switch (x) { default:\n return 1; } }\n'],
];

test('M475 adversarial: 48 ASI/template/regex/lexical cases keep identical tokens and position-free AST in both profiles', () => {
  assert.equal(ADVERSARIAL_CASES.length, 48, 'adversarial corpus size must stay 48');
  for (const [name, source] of ADVERSARIAL_CASES) {
    for (const profile of ['conservative', 'all']) {
      const out = minifyWhitespace(source, { keepLineBreaks: profile });
      const again = minifyWhitespace(source, { keepLineBreaks: profile });
      assert.equal(out.code, again.code, `${name}/${profile}: deterministic output`);
      assert.equal(out.stats.profile, profile);
      assert.equal(out.stats.schemaVersion, WHITESPACE_MINIFY_SCHEMA_VERSION);
      assert.equal(out.stats.originalChars, source.length);
      assert.equal(out.stats.minifiedChars, out.code.length);
      assert.ok(out.code.length <= source.length, `${name}/${profile}: minified output must not grow`);
      assertSameTokenStream(source, out.code, `${name}/${profile}`);
      assert.equal(astFingerprint(out.code), astFingerprint(source), `${name}/${profile}: AST fingerprint must match`);
      assertEs2018Clean(out.code, `${name}/${profile}`);
    }
  }

  // 关键 ASI 牙：受限产生式/块注释换行/后缀 ++ 的换行必须保留，不能被压成单行。
  const returnNewline = minifyWhitespace('function f(g) {\n  return\n  g;\n}\n').code;
  assert.ok(returnNewline.includes('return\ng'), `return newline must be kept, got ${JSON.stringify(returnNewline)}`);
  const commentNewline = minifyWhitespace('function f() {\n  return /*\n  */ 1;\n}\n').code;
  assert.ok(commentNewline.includes('return\n1'), `block-comment newline must keep ASI boundary, got ${JSON.stringify(commentNewline)}`);
  const postfix = minifyWhitespace('let a = 1, b = 2;\na\n++\nb;\n').code;
  assert.ok(postfix.includes('a\n++'), `postfix ++ newline must be kept, got ${JSON.stringify(postfix)}`);
  const template = minifyWhitespace('const t = `  ${"x"}  `;\n').code;
  assert.ok(template.includes('`  ${"x"}  `'), `template raw whitespace must stay verbatim, got ${JSON.stringify(template)}`);
});

test('M475 review regressions: closing template backquote gaps and trailing-dot numeric literals keep line breaks/separators in both profiles', () => {
  // P2-1：闭合反引号是 backQuote token，其后换行必须落入常规换行/分隔符分支。
  const templateSource = 'const a = `x`\nconst b = 1;\nconst c = 2;\n';
  const templateConservative = minifyWhitespace(templateSource);
  assert.equal(templateConservative.code, 'const a=`x`\nconst b=1;const c=2;');
  assert.equal(templateConservative.stats.lineBreaksKept, 1);
  assert.equal(templateConservative.stats.lineBreaksDropped, 1);
  const templateAll = minifyWhitespace(templateSource, { keepLineBreaks: 'all' });
  assert.equal(
    templateAll.code,
    'const a=`x`\nconst b=1;\nconst c=2;',
    'all must keep every original inter-token line break, including after a closing backquote',
  );
  assert.equal(templateAll.stats.lineBreaksKept, 2);
  assert.equal(templateAll.stats.lineBreaksDropped, 0);

  const taggedSource = 'let y=2; const t = tag`x`\n++y;';
  for (const profile of ['conservative', 'all']) {
    const out = minifyWhitespace(taggedSource, { keepLineBreaks: profile });
    assert.equal(
      out.code,
      'let y=2;const t=tag`x`\n++y;',
      `${profile}: newline between tagged template closing backquote and ++ must be kept`,
    );
    assert.equal(out.stats.lineBreaksKept, 1);
  }

  // P2-2：末尾带点的数字字面量后接标识符起始 token 必须补分隔符。
  const numericCases = [
    ['numeric-trailing-dot-in', 'const x = 1. in {};', 'const x=1. in{};', '1. in'],
    ['numeric-trailing-dot-comment-in', 'const x = 1. /*c*/ in {};', 'const x=1. in{};', '1. in'],
    ['numeric-trailing-dot-instanceof', 'const x = 1. instanceof Object;', 'const x=1. instanceof Object;', '1. instanceof'],
  ];
  for (const [name, source, expected, needle] of numericCases) {
    for (const profile of ['conservative', 'all']) {
      const out = minifyWhitespace(source, { keepLineBreaks: profile });
      assert.equal(out.code, expected, `${name}/${profile}: expected separator after trailing-dot numeric literal`);
      assert.ok(out.code.includes(needle), `${name}/${profile}: missing ${JSON.stringify(needle)} in ${JSON.stringify(out.code)}`);
      assertSameTokenStream(source, out.code, `${name}/${profile}`);
      assert.equal(astFingerprint(out.code), astFingerprint(source), `${name}/${profile}: AST fingerprint must match`);
      assertEs2018Clean(out.code, `${name}/${profile}`);
    }
  }

  const regressionCases = [
    ['template-close-newline', templateSource],
    ['template-close-newline-tagged-postfix', taggedSource],
    ...numericCases.map(([name, source]) => [name, source]),
  ];
  for (const [name, source] of regressionCases) {
    for (const profile of ['conservative', 'all']) {
      const first = minifyWhitespace(source, { keepLineBreaks: profile });
      const second = minifyWhitespace(source, { keepLineBreaks: profile });
      assert.equal(first.code, second.code, `${name}/${profile}: deterministic output`);
      assert.ok(first.code.length <= source.length, `${name}/${profile}: minified output must not grow`);
      assertSameTokenStream(source, first.code, `${name}/${profile}`);
      assert.equal(astFingerprint(first.code), astFingerprint(source), `${name}/${profile}: AST fingerprint must match`);
      assertEs2018Clean(first.code, `${name}/${profile}`);
    }
  }

  // 真实 bundle 牙：raw bundle 中闭合反引号后带换行的 gap，压缩后必须保留换行边界
  // （修复前这 16 处被无条件丢弃）。
  const { raw, mini } = getRealBundles();
  const rawGaps = tokenGaps(raw.code);
  const miniGaps = tokenGaps(mini.code);
  assert.equal(miniGaps.length, rawGaps.length, 'real bundle token counts must match');
  let closingBackquoteNewlines = 0;
  for (let i = 0; i < rawGaps.length; i += 1) {
    if (rawGaps[i].type === tokTypes.backQuote && /[\n\r\u2028\u2029]/.test(rawGaps[i].gapAfter)) {
      closingBackquoteNewlines += 1;
      assert.match(
        miniGaps[i].gapAfter,
        /[\n\r\u2028\u2029]/,
        `real bundle token #${i}: newline after closing backquote must be preserved`,
      );
    }
  }
  assert.ok(
    closingBackquoteNewlines >= 8,
    `expected >=8 closing-backquote line-break gaps in raw bundle, got ${closingBackquoteNewlines}`,
  );
});

test('M475 profiles/determinism: pinned sample sha, conservative vs all line-break policy, empty input and cross-process sha', () => {
  const sample = 'function add(a, b) {\n  // comment\n  return a + b;\n}\n';
  const expected = 'function add(a,b){return a+b;}';
  const expectedSha = 'd19217278bf7b90e8bd2320dcbecd28222b07c5ea4be0961afb1f923fd5df0f7';
  const first = minifyWhitespace(sample);
  assert.equal(first.code, expected);
  assert.equal(sha256(first.code), expectedSha);
  assert.equal(first.stats.profile, 'conservative');
  assert.equal(first.stats.tokenCount, 14);
  assert.equal(first.stats.lineBreaksDropped, 2);
  assert.equal(first.stats.lineBreaksKept, 0);
  assert.equal(first.stats.spacesInserted, 2);
  assert.equal(minifyWhitespace(sample).code, expected, 'repeated runs must be byte-identical');

  const all = minifyWhitespace(sample, { keepLineBreaks: 'all' });
  assert.equal(all.code, 'function add(a,b){\nreturn a+b;\n}');
  assert.equal(all.stats.profile, 'all');
  assert.equal(all.stats.lineBreaksDropped, 0);
  assert.equal(all.stats.lineBreaksKept, 2);
  assert.equal(sha256(all.code), sha256(minifyWhitespace(sample, { keepLineBreaks: 'all' }).code));

  const twoLines = 'const a = 1;\nconst b = 2;\n';
  assert.equal(minifyWhitespace(twoLines).code, 'const a=1;const b=2;', 'conservative drops ASI-safe newlines after ;');
  assert.equal(minifyWhitespace(twoLines, { keepLineBreaks: 'all' }).code, 'const a=1;\nconst b=2;', 'all keeps every original line break');

  const empty = minifyWhitespace('');
  assert.equal(empty.code, '');
  assert.equal(empty.stats.tokenCount, 0);
  assert.equal(minifyWhitespace('// only a comment\n').code, '');

  // 跨进程确定性：全新 Node 进程对同一样本得到同一 pinned sha。
  const script = [
    "import { minifyWhitespace } from './tools/wx-build/engine-bundle.mjs';",
    "import { createHash } from 'node:crypto';",
    `const result = minifyWhitespace(${JSON.stringify(sample)});`,
    "console.log(createHash('sha256').update(result.code, 'utf8').digest('hex'));",
  ].join('\n');
  const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: AUDIT_ROOT,
    encoding: 'utf8',
  });
  assert.equal(childOut.trim(), expectedSha, 'cross-process minify output sha must match the pinned sha');
});

test('M475 vm parity: minified real bundle exports match unminified bundle and run core API calls', () => {
  const { mini, raw } = getRealBundles();
  const baseExports = loadBundleInVm(raw.code);
  const miniExports = loadBundleInVm(mini.code);
  const result = compareExports(baseExports, miniExports);
  assert.deepEqual(
    result.mismatches,
    [],
    `minified bundle export mismatch: ${JSON.stringify(result.mismatches.slice(0, 10))}`,
  );
  assert.ok(result.names.length >= 50, `expected >=50 top-level exports, got ${result.names.length}`);
  assert.ok(result.comparedNodes >= 150, `expected >=150 compared nodes, got ${result.comparedNodes}`);
  assert.ok(result.comparedFunctions >= 20, `expected >=20 compared functions, got ${result.comparedFunctions}`);
  for (const name of [
    'createWxEntry',
    'createWxAirBoot',
    'createWxAirHost',
    'createWxFontShaper',
    'bootWxAuditEngine',
    'createWxAuditEngineBoot',
    'instantiateWxWasm',
    'validateWasmExports',
    'WASM_EXPORT_PROFILES',
    'WX_AIR_BOOT_SCHEMA_VERSION',
    'PROBE_LOG_PREFIX',
    'WASM_URL_RE',
    'wxAirBoot',
    'wxAirHost',
    'wxAirFont',
    'wxWasmLoader',
  ]) {
    assert.ok(result.names.includes(name), 'minified bundle missing export: ' + name);
  }
  for (const name of [
    'withMountTiming',
    'createWxMountPipeline',
    'mountPipeline',
    'mountRenderer',
    'mountTiming',
    'kernel',
    'fontShaper',
    'loader',
    'textL1',
    'penRun',
    'openContainer',
    'loadFontShaper',
    'createAuditKernelSessionSync',
    'WX_ENTRY_AUDIT_WASM_PATHS',
    'WX_ENTRY_DEFAULT_FONT_WASM_PATH',
    'WX_AIR_FONT_PACKAGE_PATH',
    'WX_AIR_FONT_PROFILE',
    'AUDIT_LAYOUT_KERNEL_EXPORTS',
    'AUDIT_FONT_SHAPER_EXPORTS',
  ]) {
    assert.equal(result.names.includes(name), false, 'legacy export must be gone: ' + name);
  }
  assert.equal(miniExports.WX_AIR_BOOT_SCHEMA_VERSION, baseExports.WX_AIR_BOOT_SCHEMA_VERSION);
  assert.equal(miniExports.WX_AIR_BOOT_SCHEMA_VERSION, 'audit-wx-air-boot/1');
  assert.equal(miniExports.PROBE_LOG_PREFIX, '[audit-wx-build]');
  assert.equal(miniExports.wxAirBoot.createWxAirBoot, miniExports.createWxAirBoot);
  assert.equal(miniExports.wxWasmLoader.instantiateWxWasm, miniExports.instantiateWxWasm);
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-core'].expectedExportCount, miniExports.AUDIT_CORE_EXPORTS.length);
  // M214: ABI v5 audit-core profile is 322 required / 322 allowed (321
  // functions + memory, 0 linker globals); M386/M409 pinned the ABI v4 194.
  assert.equal(miniExports.AUDIT_CORE_REQUIRED_EXPORTS.length, 325);
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-layout-kernel'], undefined);
  assert.equal(miniExports.WASM_EXPORT_PROFILES['audit-font-shaper'], undefined);
  // Real calls on the minified bundle (not read-only imports): path guard + profile table work.
  assert.equal(miniExports.cleanPackageWasmPath('audit-wasm/audit_font_shaper.wasm'), 'audit-wasm/audit_font_shaper.wasm');
  assert.equal(miniExports.cleanPackageWasmPath('./audit-wasm/audit_font_shaper.wasm'), 'audit-wasm/audit_font_shaper.wasm');
  assert.throws(() => miniExports.cleanPackageWasmPath('../escape.wasm'), (e) => e && e.code === 'WX_WASM_INVALID_PATH');
});

test('M475 fail-closed: guards reject hashbang/bad input/retention comments; bundleEngine and buildWxPackage fail with WX_BUILD_ENGINE_MINIFY_FAILED and leave no output', () => {
  // 输入/选项校验。
  assert.throws(() => minifyWhitespace(123), TypeError);
  assert.throws(() => minifyWhitespace('var a;', null), TypeError);
  assert.throws(
    () => minifyWhitespace('var a;', { keepLineBreaks: 'nope' }),
    (e) => e instanceof WhitespaceMinifyError && e.code === 'WHITESPACE_MINIFY_INVALID_PROFILE',
  );

  const expectMinifyCode = (source, code) => {
    assert.throws(
      () => minifyWhitespace(source),
      (e) => e instanceof WhitespaceMinifyError && e.code === code,
      `expected ${code} for ${JSON.stringify(source)}`,
    );
  };
  expectMinifyCode('#!/usr/bin/env node\nvar a = 1;\n', 'WHITESPACE_MINIFY_UNSUPPORTED_HASHBANG');
  expectMinifyCode('const a = `unterminated;\n', 'WHITESPACE_MINIFY_TOKENIZE_FAILED');
  expectMinifyCode('export const a = 1;\n', 'WHITESPACE_MINIFY_PARSE_FAILED');
  expectMinifyCode('const a = 1;\n//# sourceURL=debug.js\n', 'WHITESPACE_MINIFY_SOURCE_URL_COMMENT');
  expectMinifyCode('const a = 1;\n//# sourceMappingURL=debug.js.map\n', 'WHITESPACE_MINIFY_SOURCE_URL_COMMENT');
  expectMinifyCode('/*# sourceMappingURL=debug.js.map */\nconst a = 1;\n', 'WHITESPACE_MINIFY_SOURCE_URL_COMMENT');
  expectMinifyCode('/*! keep license */\nconst a = 1;\n', 'WHITESPACE_MINIFY_LICENSE_COMMENT');
  expectMinifyCode('const a = 1;\n// @license MIT\n', 'WHITESPACE_MINIFY_LICENSE_COMMENT');
  expectMinifyCode('const a = 1;\n// @preserve\n', 'WHITESPACE_MINIFY_LICENSE_COMMENT');

  // 守卫只扫 token 间隙（注释），同形文本出现在字符串/模板/正则 token 内不得误杀。
  const safeSource = 'const s = "//# sourceURL=x";\nconst t = `/*! not a comment */`;\nconst r = /@license/;\n';
  const safe = minifyWhitespace(safeSource);
  assert.equal(
    safe.code,
    'const s="//# sourceURL=x";const t=`/*! not a comment */`;const r=/@license/;',
  );

  withTempDir('audit-m475-failclosed-', (tmp) => {
    writeFiles(tmp, {
      'engine/source-url.mjs': '//# sourceURL=debug-hook.js\nexport const answer = 42;\n',
      'engine/license.mjs': '/*! keep me */\nexport const answer = 42;\n',
    });
    const isMinifyFailure = (causeCode) => (e) => e instanceof EngineBundleError
      && e.code === 'WX_BUILD_ENGINE_MINIFY_FAILED'
      && e.causeCode === causeCode;
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/source-url.mjs' }),
      isMinifyFailure('WHITESPACE_MINIFY_SOURCE_URL_COMMENT'),
    );
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/license.mjs' }),
      isMinifyFailure('WHITESPACE_MINIFY_LICENSE_COMMENT'),
    );
    // 非法选项类型/取值在打包开始前拒绝。
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/source-url.mjs', minifyWhitespace: 'yes' }),
      TypeError,
    );
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/source-url.mjs', minifyWhitespace: false, minifyProfile: 'nope' }),
      TypeError,
    );
    // 显式 opt-out 保留守卫输入（注释原样留存、不压缩），证明拒绝来自压缩环节而非入口。
    const optedOut = bundleEngine({ cwd: tmp, entry: 'engine/source-url.mjs', minifyWhitespace: false });
    assert.equal(optedOut.minified, false);
    assert.ok(optedOut.code.includes('//# sourceURL=debug-hook.js'));
    assert.equal(loadBundleInVm(optedOut.code).answer, 42);

    // 构建链路 fail-closed：plan 阶段抛 WxBuildError 同码错误，不创建输出目录。
    const outDir = path.join(tmp, 'out', 'should-not-exist');
    assert.throws(
      () => buildWxPackage({
        cwd: tmp,
        synthetic: true,
        gameId: 'audit-smoke',
        outDir: 'out/should-not-exist',
        engineEntry: 'engine/source-url.mjs',
      }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_ENGINE_MINIFY_FAILED',
    );
    assert.equal(fs.existsSync(outDir), false, 'failed minify must not create a partial output directory');
  });
});

test('M475 opt-out: minifyWhitespace:false reproduces the legacy unminified bundle byte-for-byte; default equals minifyWhitespace(legacy)', () => {
  withTempDir('audit-m475-optout-', (tmp) => {
    writeFiles(tmp, {
      'engine/main.mjs': "import { value } from './dep.mjs';\nexport const label = (value ?? 'fallback') + (value?.tag ?? '');\nexport function read(obj) { return obj?.nested ?? 'none'; }\n",
      'engine/dep.mjs': 'export const value = null;\n',
    });
    const legacy = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', minifyWhitespace: false });
    // 未压缩格式逐字节 pin（sha/字节写死：minify 关闭时输出必须与当前
    // engine-bundle 工厂格式完全一致；M214 随短工厂/导出 helper 更新重钉）。
    assert.equal(legacy.bytes, 1901);
    assert.equal(legacy.sha256, '79e470da60c603ebe3eb39c60ffb21a207549d2e00cc7cbd8533d0395d6e464e');
    assert.equal(legacy.sha256, sha256(legacy.code));
    assert.equal(legacy.bytes, Buffer.byteLength(legacy.code, 'utf8'));
    assert.ok(legacy.code.startsWith('// audit wx shared engine bundle (generated by tools/wx-build/engine-bundle.mjs)\n'));
    assert.ok(legacy.code.includes('// module 0: engine/main.mjs'));
    assert.ok(legacy.code.includes('// module 1: engine/dep.mjs'));
    assert.equal(legacy.minified, false);
    assert.equal(legacy.minify, null);
    assert.equal(legacy.unminifiedBytes, legacy.bytes);
    assert.equal(legacy.unminifiedSha256, legacy.sha256);

    assertEs2018Clean(legacy.code, 'legacy unminified fixture bundle');
    assert.deepEqual(scanSourceText(legacy.code, 'shared/audit-engine.js'), []);
    const legacyExports = loadBundleInVm(legacy.code);
    assert.equal(legacyExports.label, 'fallback');
    assert.equal(legacyExports.read(null), 'none');
    assert.equal(legacyExports.read({ nested: 'N' }), 'N');

    const minified = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    assert.equal(minified.minified, true);
    const direct = minifyWhitespace(legacy.code);
    assert.equal(minified.code, direct.code, 'default bundle must equal minifyWhitespace(legacy unminified bundle)');
    assert.equal(minified.bytes, Buffer.byteLength(direct.code, 'utf8'));
    assert.equal(minified.sha256, sha256(direct.code));
    assert.equal(minified.unminifiedBytes, legacy.bytes);
    assert.equal(minified.unminifiedSha256, legacy.sha256);
    assert.ok(minified.bytes < legacy.bytes);
    assert.ok(!minified.code.includes('// audit wx shared engine bundle'), 'header comments must be stripped');
    assert.ok(!minified.code.includes('// module 0:'), 'module factory comments must be stripped');
    assert.equal(minified.moduleCount, legacy.moduleCount);
    assert.deepEqual(minified.downgrades, legacy.downgrades);
    assert.deepEqual(minified.modules, legacy.modules);
    assertEs2018Clean(minified.code, 'minified fixture bundle');
    assert.deepEqual(scanSourceText(minified.code, 'shared/audit-engine.js'), []);

    // minifyProfile 透传：'all' 保留原换行；与直接调用压缩器一致。
    const keepAll = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', minifyProfile: 'all' });
    assert.equal(keepAll.minified, true);
    assert.equal(keepAll.minify.lineBreakProfile, 'all');
    assert.equal(keepAll.code, minifyWhitespace(legacy.code, { keepLineBreaks: 'all' }).code);
    assert.ok(keepAll.bytes <= legacy.bytes);
    assert.equal(keepAll.minify.bytesAfter, keepAll.bytes);

    const minifiedExports = loadBundleInVm(minified.code);
    assert.equal(minifiedExports.label, 'fallback');
    assert.equal(minifiedExports.read(null), 'none');
    assert.equal(minifiedExports.read({ nested: 'N' }), 'N');
    assert.deepEqual(
      Object.getOwnPropertyNames(minifiedExports).sort(),
      Object.getOwnPropertyNames(legacyExports).sort(),
    );
  });
});
