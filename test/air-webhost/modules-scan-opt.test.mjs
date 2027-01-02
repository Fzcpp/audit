import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentModule from '../../src/air-webhost/modules.mjs';

const BASELINE_COMMIT = '4bd0e7f40708015c28b4ececda3327cb22528e7e';
const MODULE_URL = 'https://example.com/app/modules/main.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const outDir = resolve(repoRoot, 'out');
mkdirSync(outDir, { recursive: true });
const mirrorDir = mkdtempSync(resolve(outDir, 'm1054-scan-opt-'));

let baselineModule;
let currentTokensFn;
let baselineTokensFn;
try {
  const baselineSource = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-webhost/modules.mjs`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const currentSource = readFileSync(resolve(repoRoot, 'src/air-webhost/modules.mjs'), 'utf8');
  const urlSource = readFileSync(resolve(repoRoot, 'src/air-webhost/url.mjs'), 'utf8');
  writeFileSync(resolve(mirrorDir, 'url.mjs'), urlSource, 'utf8');
  writeFileSync(
    resolve(mirrorDir, 'baseline-modules.mjs'),
    `${baselineSource}\nexport { tokenizeModuleSource as __tokenizeForTest };\n`,
    'utf8',
  );
  writeFileSync(
    resolve(mirrorDir, 'current-modules.mjs'),
    `${currentSource}\nexport { tokenizeModuleSource as __tokenizeForTest };\n`,
    'utf8',
  );
  baselineModule = await import(pathToFileURL(resolve(mirrorDir, 'baseline-modules.mjs')).href);
  const currentMirror = await import(pathToFileURL(resolve(mirrorDir, 'current-modules.mjs')).href);
  currentTokensFn = currentMirror.__tokenizeForTest;
  baselineTokensFn = baselineModule.__tokenizeForTest;
  assert.equal(typeof currentTokensFn, 'function');
  assert.equal(typeof baselineTokensFn, 'function');
} finally {
  rmSync(mirrorDir, { recursive: true, force: true });
}

process.on('exit', () => {
  try { rmSync(mirrorDir, { recursive: true, force: true }); } catch {}
});

function captureOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return {
      ok: false,
      name: err && err.name,
      message: err && err.message,
      code: err && err.code,
      line: err && err.line,
      moduleUrl: err && err.moduleUrl,
      specifier: err && err.specifier,
      importerUrl: err && err.importerUrl,
    };
  }
}

function assertCaseParity(source, options, label) {
  const opts = { url: MODULE_URL, ...options };

  const expectedTokenized = baselineTokensFn(source);
  const actualTokenized = currentTokensFn(source);
  assert.deepStrictEqual(actualTokenized, expectedTokenized, `tokenize mismatch (${label}): ${JSON.stringify(source)}`);
  assert.equal(
    JSON.stringify(actualTokenized),
    JSON.stringify(expectedTokenized),
    `token key order / JSON mismatch (${label}): ${JSON.stringify(source)}`,
  );
  for (const tok of actualTokenized.tokens) {
    assert.equal(Object.prototype.hasOwnProperty.call(tok, 'start'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(tok, 'end'), true);
    assert.ok(tok.end >= tok.start, `token range ordered (${label})`);
  }

  const expectedTransform = captureOutcome(() => baselineModule.transformModuleSource(source, opts));
  const actualTransform = captureOutcome(() => currentModule.transformModuleSource(source, opts));
  assert.deepStrictEqual(
    actualTransform,
    expectedTransform,
    `transform mismatch (${label}): ${JSON.stringify(source)}\nexpected=${JSON.stringify(expectedTransform).slice(0, 600)}\nactual=${JSON.stringify(actualTransform).slice(0, 600)}`,
  );
  if (!expectedTransform.ok) {
    assert.equal(typeof actualTransform.message, 'string');
    assert.ok(actualTransform.message.length > 0, `error message non-empty (${label})`);
  }

  const expectedDetect = captureOutcome(() => baselineModule.detectModuleImportsExports(source));
  const actualDetect = captureOutcome(() => currentModule.detectModuleImportsExports(source));
  assert.deepStrictEqual(actualDetect, expectedDetect, `detect mismatch (${label}): ${JSON.stringify(source)}`);
}

function createRng(initialSeed) {
  let seed = initialSeed >>> 0;
  return {
    next() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    },
    int(maxExclusive) {
      return Math.floor(this.next() * maxExclusive);
    },
    pick(arr) {
      return arr[this.int(arr.length)];
    },
  };
}

test('modules scan opt: baseline module pinned by 40-hex sha and exports surface unchanged', () => {
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(Object.keys(currentModule).sort(), [
    'MODULE_ERROR_CODES',
    'MODULE_RUNTIME_KEY',
    'createModuleError',
    'detectModuleImportsExports',
    'resolveModuleSpecifier',
    'transformModuleSource',
  ]);
});

test('modules scan opt: string literals, escapes, line continuations and unterminated boundaries match baseline', () => {
  const snippets = [
    '',
    ' ',
    '\n',
    '\r',
    '\r\n',
    'const a = ""; const b = \'\';',
    'const a = "plain ascii text 123 ~!@#$%^&*()_+-=[]{};:,.<>/?";',
    "const a = 'single \\' quote \\\\ backslash \\n \\r \\t \\b \\f \\v \\0';",
    'const a = "double \\" quote \\\\ backslash \\n \\r \\t \\b \\f \\v \\0";',
    'const a = "\\x41\\x7f\\xff\\x4g\\xZZ\\x\\u0041\\uabcd\\uABCD\\u12g4\\u{}\\u{41}\\u{1F600}\\u{10FFFF}\\u{110000}\\u{zz}";',
    'const a = "\\u{D800}\\u{0}\\u{10ffff}\\u{FFFFFF}\\u0000\\00\\08\\09\\8\\9";',
    'const a = "line1\\\nline2\\\r\nline3\\\rline4";',
    'const a = "before\\\r\nafter"',
    'const a = "before\\\nafter"',
    'const a = "before\\\rafter"',
    'const a = "unterminated by LF\nconst after = 1;',
    'const a = "unterminated by CR\rconst after = 1;',
    'const a = "unterminated by CRLF\r\nconst after = 1;',
    'const a = "trailing backslash at eof\\',
    'const a = "backslash cr at eof\\',
    'const a = "\\\r',
    'const a = "\\\r\n',
    'const a = "\\\n',
    'const a = "abc\\u{1F600}',
    'const a = "abc\\u{',
    'const a = "abc\\x',
    'const a = "abc\\',
    'import x from "./a\\x2eb\\u{2e}js"; export { x as "str\\nname" };',
    'import "./a\\\r\nb.js";',
    'export default "😀𝄞\\u{1F680}\\\\\\"\\n";',
    '#!/usr/bin/env node\nexport const a = "ok";',
    '#!/usr/bin/env node\r\nexport const a = "ok";',
    '#!only-hashbang-no-newline',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `string-${i}`);
    assertCaseParity(snippets[i], { allowDynamicImport: false }, `string-no-dyn-${i}`);
  }

  const rng = createRng(0x5eed1234);
  const pieces = [
    'a', 'B', '7', ' ', '\t', '\\n', '\\r', '\\t', '\\b', '\\f', '\\v', '\\0',
    '\\x41', '\\x4', '\\xGG', '\\u0041', '\\u{1F600}', '\\u{110000}', '\\u{}', '\\u12',
    '\\\\', '\\\'', '\\"', '\\/\n', '\\\n', '\\\r\n', '\\\r', '\\', '"', "'",
    '\n', '\r', '\r\n', '😀', '𝄞', 'é', '中', '${', '}', '`', '/', '//', '/*', '*/',
  ];
  for (let k = 0; k < 1200; k += 1) {
    const quote = rng.next() < 0.5 ? "'" : '"';
    const count = rng.int(20);
    let body = '';
    for (let j = 0; j < count; j += 1) body += rng.pick(pieces);
    const ending = rng.pick([quote, quote, quote, '', '\n', '\r', '\r\n', '\\', '"', "'"]);
    const prefix = rng.pick([
      'const s = ',
      'export const s = ',
      'import d from ',
      'export { x } from ',
      '',
      'const arr = [',
      '`head ${',
    ]);
    const suffix = prefix === '`head ${'
      ? rng.pick(['}tail`', '}', ''])
      : rng.pick([';', '', '\nexport const next = 1;', ', "next"]']);
    assertCaseParity(`${prefix}${quote}${body}${ending}${suffix}`, undefined, `string-fuzz-${k}`);
  }
});

test('modules scan opt: regex literals with classes/flags and division contexts match baseline', () => {
  const snippets = [
    'const r = /[\\\\/]/gi; const ok = r.test("\\\\");',
    'const r = /[/]/g; const r2 = /[a-z\\]\\/]/gimsuy;',
    'const r = /\\//g; const r2 = /\\\\/g; const r3 = /"/g;',
    'const r = /["\']/g; const s = "not a string";',
    'const r = /a{1,3}[\\/]b\\u0041/dgv; export default r;',
    'const r = /unterminated character class [abc/',
    'const r = /unterminated\\',
    'const r = /abc\\\nnext/',
    'const r = /abc\r\nnext/',
    'let a = 10 / 2 / 3; let b = a / 4;',
    'if (x) /export/.test("x"); while (y) /import\\("x"\\)/.test(s);',
    'if (a) {} /export/.test("export");',
    'function f() {} /import/.test("import");',
    'const v = class {} / 2 / 3;',
    'const o = { a: 1 } / 2;',
    'switch (k) { case 1: /a/.test("a"); break; default: /b/.test("b"); }',
    'try { f(); } catch (e) { /catch/.test(e.message); } finally { /fin/.test("fin"); }',
    'import x from "./x"\n/export/.test("x")',
    'export { a } from "./x"\n/import/.test("x")',
    'label: break label\n/debugger/.test("debugger")',
    'debugger\n/export/.test("x")',
    'for (let i = 0; i < 10; i++) { const re = /\\//g; }',
    'const ratio = (a + b) / (c - d) * e / f;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `regex-${i}`);
  }
});

test('modules scan opt: nested template literals, escapes and unterminated templates match baseline', () => {
  const snippets = [
    'const t = ``;',
    'const t = `hello world`;',
    'export default `hello ${name}`;',
    'const t = `a${ `inner ${x}` }b`;',
    'const t = `outer ${ `mid ${ `deep ${1 + 2}` } end` } tail`;',
    'const t = `\\`escaped backtick\\` \\${notExpr} \\n \\r \\t \\x41 \\u0041 \\\\`;',
    'const t = `line1\r\nline2\nline3\rline4${\n  `inner\r\n${x}\ny`\r\n}tail`;',
    'const t = `a${ { key: `v${ { deep: `z${1}` } }`, fn() { return /`/.test("`"); } } }b`;',
    'const t = `a${ "brace } in string and ${ fake" }b`;',
    'const t = `a${ /* } */ 1 }b`;',
    'const t = `a${ // }\n 2 }b`;',
    'const t = `line continuation\\\ninside template`;',
    'const t = `line continuation\\\r\ninside template`;',
    'const t = `unterminated',
    'const t = `unterminated\nsecond line',
    'const t = `unterminated\\',
    'const t = `a${ 1 + `b${2',
    'const t = `a${ `b${1}`',
    'const t = `a${ 1 + "str',
    'const t = `a${ 1 + `ok` + ',
    'export default `first\nunterminated',
    'const t = `😀𝄞 ${"🚀"} tail`;\nexport const after = 1;',
    'export const v = `hello`\nexport const after = 1;',
    'export default `a` + `b`;',
    'tag`hello ${name}`;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `template-${i}`);
    const out = captureOutcome(() => currentModule.transformModuleSource(snippets[i], { url: MODULE_URL }));
    if (!out.ok) {
      assert.equal(out.name, 'Error');
      assert.equal(typeof out.message, 'string');
      assert.equal(out.message, captureOutcome(() => baselineModule.transformModuleSource(snippets[i], { url: MODULE_URL })).message);
    }
  }

  const rng = createRng(0x77aa5511);
  const pieces = [
    'x', ' ', '`', '\\`', '\\', '$', '${', '}', '\\$', '\\n', '\\r\n', '\n', '\r', '\r\n',
    '${1}', '${ `in ${2}` }', '${ { a: [1, { b: 2 }] } }', '${ "}" }', '${ /* } */ 3 }',
    '"q"', "'s'", '/re/', '// c\n', '/* c */', '😀',
  ];
  for (let k = 0; k < 700; k += 1) {
    const len = rng.int(14);
    let body = '';
    for (let j = 0; j < len; j += 1) body += rng.pick(pieces);
    const close = rng.next() < 0.75 ? '`' : '';
    const prefix = rng.pick(['const t = `', 'export default `', 'const t = `p${ 1 + `', 'const t = `${ ']);
    const suffix = rng.pick([';', '\nexport const z = 1;', '', '}end`']);
    assertCaseParity(`${prefix}${body}${close}${suffix}`, undefined, `template-fuzz-${k}`);
  }
});

test('modules scan opt: comments, unicode identifiers, emoji strings and numbers match baseline', () => {
  const snippets = [
    '// line comment with "single" `tick` import export /re/\nexport const x = 1;',
    '// line comment ending CR\rexport const x = 1;',
    '// line comment ending CRLF\r\nexport const x = 1;',
    '// comment at eof without newline',
    '/* block comment\n * with "quotes" and `tick` and ${expr}\r\n */ export const x = 1;',
    '/* unterminated block comment\n * line 2 \r\n line 3',
    '/* / ** *** / */ const ok = 1;',
    '/**//**/const ok = 2;',
    'const π = 3.14; const 变量 = "中文 😀"; export { π, 变量 };',
    'const café = "café\\u00e9"; const 𝔘 = 1; export { café, 𝔘 };',
    'const 😀 = "😀";',
    'const s = "😀𝄞🚀"; const idx = s.length; export { idx };',
    'const é = 1; export { é };',
    '\u00a0\u2028const a = 1;\ufeff\u2029export const b = a;',
    'const a = 0; const b = .5; const c = 5.; const d = 1e10; const e = 1E-10; const f = 1e+10;',
    'const g = 1e; const h = 1e+; const i = 1e-; const j = 1e+-2; const k = 1e-e2;',
    'const h1 = 0x1F; const b1 = 0b101; const o1 = 0o17; const sep = 1_000_000;',
    'const x = 0xFFn; const y = 10n ** 2n;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `misc-${i}`);
  }

  const rng = createRng(0xabcdef01);
  const tokens = [
    'if', 'else', 'for', 'while', 'switch', 'case', 'default', 'break', 'continue',
    'debugger', 'return', 'throw', 'try', 'catch', 'finally', 'function', 'async', 'await',
    'yield', 'class', 'extends', 'static', 'get', 'set', 'new', 'delete', 'typeof', 'void',
    'in', 'of', 'instanceof', 'import', 'export', 'from', 'as', 'let', 'const', 'var',
    '(', ')', '[', ']', '{', '}', ';', ':', ',', '?', '?.', '.', '...', '=>',
    '+', '-', '*', '/', '%', '**', '&&', '||', '??', '&', '|', '^', '~', '!',
    '=', '+=', '-=', '*=', '/=', '===', '!==', '==', '!=', '<', '>', '<=', '>=',
    '<<', '>>', '>>>', '>>>=', '<<=', '>>=', '&&=', '||=', '??=', '**=',
    '1', '1.5', '1e+2', '1e', '.5', '0x1f', '"str"', "'s2'", '`t${1}`', '/re/g',
    'π', '变量', '😀', '#x', '\n', '\r\n', ' ', '//c\n', '/*c*/',
  ];
  for (let k = 0; k < 600; k += 1) {
    const len = 5 + rng.int(50);
    const parts = [];
    for (let j = 0; j < len; j += 1) parts.push(rng.pick(tokens));
    assertCaseParity(parts.join(rng.pick([' ', '', '  ', '\n'])), undefined, `token-soup-${k}`);
  }
});

test('modules scan opt: class private fields, static blocks and member syntax match baseline', () => {
  const snippets = [
    'class C { #x = 1; static #y = 2; #m() { return this.#x; } get x() { return this.#m(); } set x(v) { this.#x = v; } static { let local = 1; var hoisted = 2; } }',
    'class C { #import = 1; #export = 2; m(o) { return #x in o && this.#import; } import() { return 1; } static import() {} }',
    'class C extends Base { constructor() { super(); this.#x = 1; } ["computed"] = 1; [Symbol.iterator]() {} static ["s"] = 2; }',
    'const C = class Named { #field = `val ${1}`; async method() { await this.#field; } *gen() { yield 1; } };',
    'class C { field = () => { var inner = 1; }; arrow = (a = { b: 2 }) => a?.b ?? 0; }',
    'class C { static { if (x) { var deep = 1; } } static async m() { await 1; } }',
    'const o = { get import() { return 1; }, set export(v) {}, async *import() {}, static: 1, #bad: 1 };',
    'class C { import = 1\nexport = 2\n/static/.test("s") }',
    'const x = obj?.import?.(1) ?? obj.import(2);',
    'class C { [await foo] = 1; }',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `class-${i}`);
  }
});

test('modules scan opt: import/export, source imports, import.meta and dynamic import match baseline', () => {
  const snippets = [
    'import "./side.js";',
    'import def from "./mod.js";',
    'import { a, b as c } from "./mod.js"; export { a, c as d };',
    'import * as ns from "./mod.js"; export * from "./mod2.js"; export * as ns2 from "./mod3.js";',
    'import def, { a } from "./mod.js"; import def2, * as ns from "./mod2.js";',
    'export const a = 1, b = 2; export let c; export var d;',
    'export function f() {} export async function af() {} export function* gf() {} export default function () {}',
    'export default async function () {} export default function named() {} export default class {} export default class C {}',
    'export default 1 + 2;\n(function(){})();',
    'export default function () {}\n[1, 2].forEach(() => {});',
    'export default class extends Base {}\n`tmpl`;',
    'export { a as default, b as "str\\nname" } from "./mod.js";',
    'import d from "./data.json" with { type: "json" };',
    'import d from "./data" assert { type: "json" };',
    'import d from "./data.json" with {};',
    'import d from "./data.json" with { type: "json", type: "json" };',
    'import d from "./data.json" with { type: "css" };',
    'import d from "./a.json" with { type: "json" }; import d2 from "./a.json";',
    'import source wasmMod from "./lib.wasm"; export { wasmMod };',
    'import source from "./lib.wasm";',
    'import source as from "./lib.wasm";',
    'import source from from "./lib.wasm";',
    'import source a, { b } from "./lib.wasm";',
    'import source s from "./lib.wasm" with { type: "json" };',
    'const m = import.source("./lib.wasm");',
    'const m = import.source("./lib.wasm", {});',
    'const m = import.source();',
    'const m = import.source(...args);',
    'const m = new import.source("./lib.wasm");',
    'const m = import?.source("./lib.wasm");',
    'const m = import.source("./lib.wasm",);',
    'const m = import.source(`./${name}.wasm`);',
    'const p = import("./lazy.js"); const q = import(`./pages/${page}.js`);',
    'const u = import.meta.url; const r = import.meta.resolve("./x.js");',
    'const u = import?.meta;',
    'const o = { import: 1, export: 2 }; o.import; o.export;',
    'const #import = 1;',
    'import x from "bare-pkg";',
    'import x from "";',
    'import x from "#frag";',
    'import { a, } from "./m.js";',
    'import { a b } from "./m.js";',
    'import { a as } from "./m.js";',
    'import * from "./m.js";',
    'import { from "./m.js";',
    'export { a };',
    'export { missing } from "./m.js";',
    'export { a } from "./m.js"; import { a } from "./m.js";',
    'const x = 1; export { x }; const x = 2;',
    'var x; var x; export { x };',
    'function f() {} function f() {}',
    'function f() {} var f;',
    'let x; var x;',
    'import { a } from "./a.js"; import { a } from "./b.js";',
    'import { a as b } from "./a.js"; export { b as a }; export { b as a };',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `module-${i}`);
    assertCaseParity(snippets[i], { allowDynamicImport: false }, `module-no-dyn-${i}`);
  }
});

test('modules scan opt: top-level await detection parity across scopes match baseline', () => {
  const snippets = [
    'await Promise.resolve(1);',
    'export const v = await Promise.resolve(3);',
    'for await (const item of stream) { consume(item); }',
    'async function f() { await g(); }',
    'function f() { return async () => { await g(); }; }',
    'const f = async () => { await import("./x.js"); };',
    'class C { m() { return 1; } static { const x = 1; } }',
    'class C { [await foo()] = 1; }',
    'class C { field = (async () => await bar())(); }',
    'const o = { m: async function() { await x; } };',
    'const obj = { await: 1 }; obj.await;',
    'const awaitValue = 1;',
    'function f(await) { return await; }',
    'using x = resource(); await using y = resource2();',
    'if (cond) { await inner(); }',
    'switch (k) { case 1: await a(); break; }',
    '() => { await x; };',
    'async function* gen() { yield await x; }',
    '`template ${await inner()}`;',
    'awaiting identifier; await /* comment */ value;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertCaseParity(snippets[i], undefined, `await-${i}`);
  }
});

test('modules scan opt: 650 generated multi-statement modules and large bundle-like source match baseline', () => {
  const rng = createRng(0x31415926);
  const statements = [
    'import a, { b as c } from "./dep.js";',
    'import * as ns from "./ns.js";',
    'import "./side.js";',
    'export const v1 = "s\\n\\x41\\u0041\\\\\\\'";',
    'export let v2 = `tpl ${ `inner ${1}` } end`;',
    'export function f(a, b = /[\\/]/g) { return `${a}${b}`; }',
    'export async function af() { await Promise.resolve(1); return "ok"; }',
    'export default class Foo extends Bar { #p = 1; static { let s = 2; } m() { return this.#p; } }',
    'const s1 = \'it\\\'s \\\\ ok\';',
    'const s2 = "a\\\r\nb\\\nc\\\rd";',
    'if (x) /export\\//g.test("export/"); else /a[b/]c/.test("a");',
    'const obj = { get x() { return 1; }, async m() {}, [Symbol.iterator]: null };',
    '/* multi\nline\r\ncomment with " and \' and ` */',
    '// single line comment with \\ and ` and ${\r\n',
    'label: { break label; }\n/re/.test("re");',
    'switch (k) { case "a": { const q = `c${k}`; break; } default: k /= 2; }',
    'const u = "😀é中"; const π = u.length;',
    'const n = 1.5e-3 + 0b101 + 0o77 + 1_234;',
    'const dyn = import("./lazy.js");',
    'const metaUrl = import.meta.url;',
    'const tl = await fetch("/data.json");',
    'class Priv { #secret = "🔒"; has(o) { return #secret in o; } }',
    'const hashbangLike = "#!not-at-start";',
    'const badStr = "abc\\',
    'const badTpl = `abc${1 + `def',
    'const badRe = /abc\\',
  ];
  for (let k = 0; k < 650; k += 1) {
    const count = 3 + rng.int(12);
    const parts = [];
    for (let j = 0; j < count; j += 1) parts.push(rng.pick(statements));
    const sep = rng.pick(['\n', '\r\n', ' ', '\n\n']);
    const prefix = rng.next() < 0.12 ? '#!/usr/bin/env node\r\n' : '';
    const opts = rng.next() < 0.25 ? { allowDynamicImport: false } : undefined;
    assertCaseParity(prefix + parts.join(sep), opts, `generated-module-${k}`);
  }

  const bigChunks = [];
  for (let k = 0; k < 2500; k += 1) {
    bigChunks.push(
      `// module chunk ${k}\nexport function fn${k}(a) { const s = "text\\n\\x41\\u0041\\\\${k}"; const t = \`v\${a}:\${ \`in \${s}\` }\`; const r = /[\\\\/]/g; return t.length + r.source.length; }\n`,
    );
  }
  const largeSource = bigChunks.join('');
  assert.ok(largeSource.length > 300000);
  assertCaseParity(largeSource, undefined, 'large-bundle-like');

  const first = currentModule.transformModuleSource(largeSource, { url: MODULE_URL });
  const second = currentModule.transformModuleSource(largeSource, { url: MODULE_URL });
  assert.deepStrictEqual(first, second);
});
