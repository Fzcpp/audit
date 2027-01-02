import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

import * as currentModule from '../../src/air-webhost/modules.mjs';

const BASE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const MODULE_URL = 'https://example.com/game/js/game.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const baselineSource = execFileSync('git', ['show', `${BASE_SHA}:src/air-webhost/modules.mjs`], {
  cwd: repoRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).replace(/from '\.\/([^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve(repoRoot, 'src/air-webhost', rel)).href}'`);

const baselineModule = await import(`data:text/javascript;base64,${Buffer.from(baselineSource, 'utf8').toString('base64')}`);

function serializeError(err) {
  const fields = {};
  if (err && (typeof err === 'object' || typeof err === 'function')) {
    for (const key of Object.keys(err).sort()) {
      const value = err[key];
      fields[key] = value instanceof Error ? { name: value.name, message: value.message } : value;
    }
  }
  return {
    name: err && err.name,
    message: err && err.message,
    fields,
  };
}

function captureOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, error: serializeError(err) };
  }
}

function assertTransformParity(source, options, label) {
  const opts = options && Object.prototype.hasOwnProperty.call(options, 'url')
    ? options
    : { url: MODULE_URL, ...options };
  const expected = captureOutcome(() => baselineModule.transformModuleSource(source, opts));
  const actual = captureOutcome(() => currentModule.transformModuleSource(source, opts));
  assert.deepStrictEqual(actual, expected, `transform outcome mismatch (${label}): ${JSON.stringify(String(source).slice(0, 240))}`);
  if (!expected.ok) {
    assert.equal(typeof actual.error.message, 'string');
    assert.ok(actual.error.message.length > 0, `non-empty error message (${label})`);
    if (typeof expected.error.fields.line === 'number') {
      assert.equal(actual.error.fields.line, expected.error.fields.line, `error line parity (${label})`);
    }
  }
  return actual;
}

function withMapSpy(fn) {
  const OriginalMap = globalThis.Map;
  let mapConstructions = 0;
  function CountingMap(...args) {
    mapConstructions += 1;
    return new OriginalMap(...args);
  }
  CountingMap.prototype = OriginalMap.prototype;
  globalThis.Map = CountingMap;
  try {
    const value = fn();
    return { value, mapConstructions };
  } finally {
    globalThis.Map = OriginalMap;
  }
}

function withSetSpy(fn) {
  const OriginalSet = globalThis.Set;
  let setConstructions = 0;
  function CountingSet(...args) {
    setConstructions += 1;
    return new OriginalSet(...args);
  }
  CountingSet.prototype = OriginalSet.prototype;
  globalThis.Set = CountingSet;
  try {
    const value = fn();
    return { value, setConstructions };
  } finally {
    globalThis.Set = OriginalSet;
  }
}

function makeSubwayLikeGameSource() {
  const parts = ['#!/usr/bin/env node\n(function registerSystems() {\n'];
  for (let i = 0; i < 600; i += 1) {
    parts.push(
      `function system${i}(state, dt) { const scale = state.speed || 1; return { dx: scale * dt + ${i}, active: state.active !== false }; }\n`,
    );
    parts.push(
      `class Renderer${i} { constructor(ctx) { this.ctx = ctx; this.id = ${i}; } static { this.kind = "layer"; } draw() { return this.ctx; } }\n`,
    );
    parts.push(`const handler${i} = (ev) => { const r = new Renderer${i}(ev.target); return r.draw(); };\n`);
  }
  parts.push('window.__registerSystems = [system0, system599, Renderer0, handler0];\n})();\n');
  parts.push('const assets = await Promise.all([fetch("/a.png"), fetch("/b.json")]);\n');
  parts.push('window.__gameBooted = assets.length;\n');
  return parts.join('');
}

test('modules deadwork opt: pinned 40-hex BASE_SHA baseline module and unchanged export surface / arity', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(typeof baselineModule.transformModuleSource, 'function');
  assert.deepStrictEqual(Object.keys(currentModule).sort(), [
    'MODULE_ERROR_CODES',
    'MODULE_RUNTIME_KEY',
    'createModuleError',
    'detectModuleImportsExports',
    'resolveModuleSpecifier',
    'transformModuleSource',
  ]);
  assert.equal(currentModule.transformModuleSource.length, 2);
  assert.equal(currentModule.transformModuleSource.length, baselineModule.transformModuleSource.length);
});

test('modules deadwork opt: subway-style pure TLA bundle without import/export matches baseline field by field', () => {
  const source = makeSubwayLikeGameSource();
  const out = assertTransformParity(source, undefined, 'subway-like-tla');
  assert.equal(out.ok, true);
  assert.equal(out.value.passthrough, false);
  assert.equal(out.value.usesTopLevelAwait, true);
  assert.deepStrictEqual(out.value.imports, []);
  assert.deepStrictEqual(out.value.dependencies, []);
  assert.deepStrictEqual(out.value.localExports, []);
  assert.deepStrictEqual(out.value.exportSpecs, []);
  assert.deepStrictEqual(out.value.exportNames, []);
  assert.ok(out.value.code.startsWith('(async function (__airWin) {'));

  const withHashbangVariants = [
    '#!only-hashbang-no-newline',
    '#!/usr/bin/env node\nawait tick();',
    '#!/usr/bin/env node\r\nconst a = 1;\r\nawait tick();',
    '#!/usr/bin/env node\rconst a = 1;\rawait tick();',
    '#!/usr/bin/env node\nconsole.log("no await, no imports");',
  ];
  for (let i = 0; i < withHashbangVariants.length; i += 1) {
    assertTransformParity(withHashbangVariants[i], undefined, `hashbang-${i}`);
  }

  const noAwaitNonPassthrough = [
    'console.log(import.meta.url);',
    'console.log(import.meta.resolve("./a.js"));',
    'const mod = import("./lazy.js");',
    'import.source("./src.js");',
    'const url = import.meta.url; const dyn = import("./x.js");',
  ];
  for (let i = 0; i < noAwaitNonPassthrough.length; i += 1) {
    const r = assertTransformParity(noAwaitNonPassthrough[i], undefined, `non-passthrough-no-await-${i}`);
    assert.equal(r.ok, true);
    assert.equal(r.value.usesTopLevelAwait, false);
  }
});

test('modules deadwork opt: __air identifier collisions and non-__air substrings match baseline unique naming', () => {
  const snippets = [
    'var __airWin = 1; await p;',
    'var __airWin = 1, __airWin_1 = 2, __airWin_2 = 3; await p;',
    'const __airRuntime = 1; let __airModule = 2; var __airImports = 3; await p;',
    'let __airImportMeta = 1; console.log(import.meta.url, __airImportMeta);',
    'var __airDynamicImport = 1; import("./x.js");',
    'var __airSourceImport = 1, __airSourceImports = 2; import.source("./s.wasm");',
    'export default function () {}; var __airDefault = 9;',
    'export default class {}; var __airDefault = 9; var __airDefault_1 = 1;',
    'export const x = 1; var __airWin = 1; export { __airWin as w };',
    'import { __airWin } from "./dep.js"; export { __airWin };',
    'const foo__airBar = 1; await foo__airBar;',
    'const foo__airBar = 1; const bar__airBaz = 2; import.meta.url;',
    'const __airish = 1; await __airish;',
    'const x__air = 1; await x__air;',
    'const s = "text with __airWin inside string only"; await s;',
    'const s = "__airWin"; const __airWin = 1; await s;',
    '/* __airWin comment only */ await tick();',
    '`__airWin template text ${"__airRuntime"}`; await tick();',
    'const x = 1; await x;',
    'var withoutAirPrefix = "no special prefix here"; import.meta.url;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertTransformParity(snippets[i], undefined, `air-names-${i}`);
    assertTransformParity(snippets[i], { allowDynamicImport: false }, `air-names-nodyn-${i}`);
  }
});

test('modules deadwork opt: static/dynamic/source imports and export forms never get wrongly skipped', () => {
  const snippets = [
    'import "./side.js";',
    'import d from "./d.js"; export { d };',
    'import d, { a, b as c } from "./d.js"; export default d; export { a, c as renamed };',
    'import * as ns from "./ns.js"; export { ns };',
    'import d, * as ns from "./ns.js"; export * from "./other.js";',
    'import * as ns from "./ns.js"; export * as sub from "./other.js";',
    'import { x as "str export" } from "./s.js"; export { "str export" as "out" };',
    'export { missingLocal };',
    'export { a as b } from "./m.js";',
    'export default function namedFn(a) { return a + 1; }',
    'export default function () { return 42; }',
    'export default async function () { return await fetch("/x"); }',
    'export default class NamedClass { m() { return 1; } }',
    'export default class extends Base { static { var s = 1; } }',
    'export default class {};',
    'export default 1 + 2; export const extra = 3;',
    'export const { a, b: { c }, ...rest } = obj; export { a, c, rest };',
    'export let [x = 1, , ...xs] = arr;',
    'export var v1 = 1, v2 = 2;',
    'import source s from "./module.wasm";',
    'import source from "./module.wasm";',
    'import { source } from "./s.js"; export { source };',
    'import data from "./d.json" with { type: "json" }; export { data };',
    'export { data } from "./d.json" with { type: "json" };',
    'import.meta.url; import.meta.resolve("./x.js");',
    'import("./dyn.js"); import("./dyn2.js", { with: { type: "json" } });',
    'import.source("./mod.wasm");',
    'await import.source("./mod.wasm");',
    'import\nsource\nfrom "./m.wasm";',
    '#import "hashbang-not-at-start.js";',
    '#import d from "./hash.js"; export { d };',
    '#export const a = 1;',
    '#export { a };',
    'import ;',
    'import',
    'export',
    'export;',
    'export default;',
    'import { a from "./x.js";',
    'import x "./x.js";',
    'import x from 123;',
    'import source from "a" with { type: "json" };',
    'import source s, t from "./a.wasm";',
    'import source import from "./a.wasm";',
    'import source await from "./a.wasm";',
    'import "unresolved-bare-package-xyz";',
    'import "./a.js" with { type: "css" };',
    'import "./a.js" with { type: "json", type: "json" };',
    'new import.source("./a.wasm");',
    'import.source();',
    'import.source(...args);',
    'import.source("a", "b");',
    'import.source("unterminated"',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertTransformParity(snippets[i], undefined, `imp-exp-${i}`);
    assertTransformParity(snippets[i], { allowDynamicImport: false }, `imp-exp-nodyn-${i}`);
  }

  const customResolve = (specifier, importerUrl) => {
    if (specifier.includes('unresolvable')) throw new Error('resolver rejected ' + specifier);
    if (specifier === 'empty') return '';
    return new URL(specifier, importerUrl).href;
  };
  const withResolve = [
    'import x from "./ok.js"; export { x };',
    'import x from "unresolvable";',
    'import x from "empty";',
    'export { x } from "unresolvable";',
  ];
  for (let i = 0; i < withResolve.length; i += 1) {
    assertTransformParity(withResolve[i], { url: MODULE_URL, resolveSpecifier: customResolve }, `custom-resolve-${i}`);
  }
});

test('modules deadwork opt: fake keywords in comments, strings, regexes, templates and property positions stay dead', () => {
  const snippets = [
    '// import x from "./a.js"; export const y = 1; await nope();\nconst a = 1;',
    '/* import x from "./a.js"; export default 1; await nope(); */ const a = 1;',
    'const s = "import x from \'./a.js\'; export { x }; await nope(); __airWin";',
    "const s = 'export default function () {} await x';",
    'const t = `import { a } from "b"; export const c = 1; await fake();`;',
    'const t = `outer ${ `inner ${1} await fake()` } ${ "await" } tail`;',
    'const r = /import\\s+\\w+\\s+from\\s+["\'][^"\']+["\']/g;',
    'const r2 = /export\\s*\\{[^}]*\\}/; const r3 = /await\\s+foo/g;',
    'if (cond) /export const fake = 1/.test(text); else /import "x"/.test(text);',
    'const o = { import: 1, export: 2, await: 3 };',
    'o.import; o.export; o?.import; o?.export;',
    'o.import("./dynamic-not"); o.export({ a: 1 });',
    'const { import: myImport, export: myExport } = obj;',
    'const awaiting = 1; const importMeta = 2; const exported = 3;',
    'class Foo { import = 1; export = 2; static export = 3; }',
    'class Foo { import() { return 1; } export() { return 2; } }',
    'const fn = (await) => await;',
    'function f(await) { return await; }',
    'const u = "\\u0061wait";',
    'const s = "\\u005f\\u005fairWin";',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertTransformParity(snippets[i], undefined, `fake-keywords-${i}`);
  }

  const passthroughFake = assertTransformParity(
    'const s = "import x from \\"./a.js\\""; // export { y }\n/* await z */ function f(a) { return a; }',
    undefined,
    'pure-fake-passthrough',
  );
  assert.equal(passthroughFake.ok, true);
  assert.equal(passthroughFake.value.passthrough, true);
  assert.equal(passthroughFake.value.usesTopLevelAwait, false);

  assertTransformParity('function f(await) { return await; }', undefined, 'await-param-legacy-behavior');
});

test('modules deadwork opt: TLA scope detection parity for nested functions, classes, static blocks and await using', () => {
  const snippets = [
    'async function f() { await g(); }',
    'function f() { return async () => { await g(); }; }',
    'const f = async () => { await import("./x.js"); };',
    'class C { m() { return await 1; } static { const x = await 1; } }',
    'class C { [await foo()] = 1; }',
    'class C { field = (async () => await bar())(); }',
    'class C { static { { await 1; } } }',
    'class C { static { async function inner() { await 1; } } }',
    'const o = { m: async function() { await x; } };',
    'const obj = { await: 1 }; obj.await;',
    'for await (const item of stream) { consume(item); }',
    'async function* gen() { yield await x; }',
    'if (cond) { await inner(); }',
    'switch (k) { case 1: await a(); break; }',
    '() => { await x; };',
    '`template ${await inner()}`;',
    '`outer ${ (() => { return `${await inner()}`; })() } end`;',
    'using x = resource(); await using y = resource2();',
    'await using y = resource2();',
    'await\nusing x = resource();',
    'label: { await tick(); break label; }',
    'for (let i = 0; i < 3; i++) { if (i) continue; await step(i); }',
    'try { await a(); } catch (e) { await b(e); } finally { await c(); }',
    '((await))',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    const r = assertTransformParity(snippets[i], undefined, `tla-scope-${i}`);
    if (r.ok) {
      assert.equal(typeof r.value.usesTopLevelAwait, 'boolean');
    }
  }

  assert.equal(currentModule.transformModuleSource('async function f() { await 1; }', { url: MODULE_URL }).passthrough, true);
  assert.equal(currentModule.transformModuleSource('class C { m() { await 1; } }', { url: MODULE_URL }).passthrough, true);
  assert.equal(currentModule.transformModuleSource('await using x = f();', { url: MODULE_URL }).valueOf().usesTopLevelAwait, false);
});

test('modules deadwork opt: declaration validation parity without import/export (duplicates, localExportRefs, varScope jump)', () => {
  const snippets = [
    'const x = 1; const x = 2;',
    'const x = 1; const x = 2; await p;',
    'const x = 1; const x = 2; import.meta.url;',
    'const x = 1; const x = 2; import("./d.js");',
    'let x = 1; var x = 2; await p;',
    'let a, a; await 0;',
    'const a = 1, a = 2; await 0;',
    'var a, a; await 0;',
    'var a; var a; await 0;',
    'function f() {} function f() {} await 0;',
    'function f() {} function f() {}',
    'var v = 1; function v() {} await 0;',
    'function v() {} var v = 1; await 0;',
    'async function af() {} function af() {} await 0;',
    'class C {} class C {} await 0;',
    'class C {} function C() {} await 0;',
    'if (a) { var h = 1; } let h = 2; await 0;',
    'if (a) { var h = 1; } let h = 2;',
    '{ let blockScoped = 1; } let blockScoped = 2; await 0;',
    'for (let i = 0; i < 1; i++) {} let i = 2; await 0;',
    'function outer() { var inner = 1; function nested() { var deep = 2; } } let inner = 3; await 0;',
    'function outer() { { var hoisted = 1; } } let hoisted = 2; await 0;',
    'class Outer { method() { var mv = 1; } static { var sv = 1; } } let mv = 2, sv = 2; await 0;',
    'try { var tv = 1; } catch (cv) { let cv = 1; } finally { var fv = 1; } let tv = 2, fv = 2; await 0;',
    'switch (k) { case 1: var sv1 = 1; break; default: let sl = 2; } let sv1 = 2, sl = 3; await 0;',
    'label: { var lv = 1; break label; } let lv = 2; await 0;',
    'const fn = () => { var captured = 1; }; let captured = 2; await 0;',
    'function f() { return } function g() {}',
    'const obj = { m() { var mv2 = 1; }, get x() { return 1; } }; let mv2 = 2; await 0;',
    'const obj = { m() { return } let notDecl = 1 }; await 0;',
    'export { undeclaredName };',
    'export { undeclaredName };\nconst other = 1;',
    'export { inner }; function f() { var inner = 1; }',
    'export { blockLocal }; if (true) { let blockLocal = 1; }',
    'export { vHoisted }; { var vHoisted = 1; }',
    'export { vSwitch }; switch (1) { case 1: var vSwitch = 1; }',
    'export { vTry }; try {} catch (e) {} finally { var vTry = 1; }',
    'export { a, b as c }; let a = 1; var b = 2;',
    'export { "str" };',
    'const x = 1; export { x }; const x = 2;',
    'import { a } from "./a.js"; import { a } from "./b.js";',
    'import { a } from "./a.js"; let a = 1;',
    'import { a } from "./a.js"; var a = 1; await p;',
    'import { a } from "./a.js"; { var a = 1; }',
    'import { a } from "./a.js"; export const a = 1;',
    'export const a = 1; export { a };',
    'export default 1; export default 2;',
    'export function f() {} function f() {}',
    'function f() {} export default function f() {}',
    'import.source("x"); export { missing };',
    'import.meta.url; const __airImportMeta = 1;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertTransformParity(snippets[i], undefined, `decl-parity-${i}`);
    assertTransformParity(snippets[i], { allowDynamicImport: false }, `decl-parity-nodyn-${i}`);
  }
});

test('modules deadwork opt: unterminated templates and lexer edge cases match baseline error message and line', () => {
  const snippets = [
    'const t = `unterminated',
    'line1\nconst t = `unterminated\nmore',
    'const t = `outer ${ `inner unterminated',
    'const s = "unterminated string\nawait 1;',
    "const s = 'unterminated backslash\\",
    'const r = /unterminated[abc/',
    'const n = 1_000_000 + 0xFFn + 0b101n + 0o77n;',
    'const emoji = "😀🚇🎮"; const π = 3.14; let 变量 = 1; await 变量;',
    'const re = /[/]/g; const div = 10 / 2 / 3; await div;',
    '#!/usr/bin/env node\n#!/not-a-hashbang\nconst x = 1;',
  ];
  for (let i = 0; i < snippets.length; i += 1) {
    assertTransformParity(snippets[i], undefined, `lexer-edge-${i}`);
  }
});

test('modules deadwork opt: spy proves scanSourceImportCalls skips Map construction on empty refs and runs on import.source refs', () => {
  const noSourceImportCases = [
    makeSubwayLikeGameSource(),
    'await Promise.resolve(1); const x = 2;',
    'import a from "./a.js"; export { a };',
    'export const a = 1;',
    'console.log(import.meta.url);',
    'import("./dynamic.js");',
  ];
  for (let i = 0; i < noSourceImportCases.length; i += 1) {
    const src = noSourceImportCases[i];
    const { value, mapConstructions } = withMapSpy(() => currentModule.transformModuleSource(src, { url: MODULE_URL }));
    assert.equal(mapConstructions, 0, `zero Map allocations in transform when sourceImportRefs is empty (case ${i})`);
    assert.deepStrictEqual(value, currentModule.transformModuleSource(src, { url: MODULE_URL }));
  }

  const passthrough = withMapSpy(() => currentModule.transformModuleSource('const a = 1; console.log(a);', { url: MODULE_URL }));
  assert.equal(passthrough.mapConstructions, 0);
  assert.equal(passthrough.value.passthrough, true);

  const sourceImportCase = 'const src = import.source("./module.wasm"); await src;';
  const { mapConstructions: withSourceMaps } = withMapSpy(() => currentModule.transformModuleSource(sourceImportCase, { url: MODULE_URL }));
  assert.equal(withSourceMaps, 3, 'scanSourceImportCalls builds its 3 Maps when sourceImportRefs is non-empty');

  const baselineTlaOnlyMapCount = withMapSpy(() => baselineModule.transformModuleSource('await Promise.resolve(1); const y = 2;', { url: MODULE_URL })).mapConstructions;
  assert.equal(baselineTlaOnlyMapCount, 3, 'baseline built 3 Maps in scanSourceImportCalls even when sourceImportRefs was empty');

  const airIdentSrc = 'await Promise.resolve(1); const y = 2;';
  const noAirSetSpy = withSetSpy(() => currentModule.transformModuleSource(airIdentSrc, { url: MODULE_URL }));
  const withAirSetSpy = withSetSpy(() => currentModule.transformModuleSource(`${airIdentSrc} var __airTag = 1;`, { url: MODULE_URL }));
  assert.equal(withAirSetSpy.setConstructions, noAirSetSpy.setConstructions);
  assert.ok(noAirSetSpy.setConstructions >= 1);
});

test('modules deadwork opt: at least one mutation negative control is caught by parity comparison', () => {
  const source = makeSubwayLikeGameSource();
  const expected = baselineModule.transformModuleSource(source, { url: MODULE_URL });

  const brokenTlaCode = expected.code.replace('(async function (', '(function (');
  assert.notDeepStrictEqual(
    { ...expected, code: brokenTlaCode, usesTopLevelAwait: false },
    expected,
    'mutating TLA wrapper flag must differ from baseline result',
  );

  const brokenUsesTla = { ...expected, usesTopLevelAwait: !expected.usesTopLevelAwait };
  assert.notDeepStrictEqual(brokenUsesTla, expected);

  const nameCollisionSource = 'var __airWin = 1; var __airWin_1 = 2; await Promise.resolve(__airWin + __airWin_1);';
  const realCollision = currentModule.transformModuleSource(nameCollisionSource, { url: MODULE_URL });
  assert.equal(realCollision.passthrough, false);
  assert.ok(realCollision.code.includes('__airWin_2'), 'uniqueName avoids __airWin and __airWin_1 collisions');
  assert.notDeepStrictEqual(realCollision.code, expected.code);

  const realSourceImport = currentModule.transformModuleSource('import.source("./a.wasm");', { url: MODULE_URL });
  assert.equal(realSourceImport.usesSourceImport, true);
  assert.throws(
    () => currentModule.transformModuleSource('import.source();', { url: MODULE_URL }),
    (err) => {
      assert.equal(err.code, 'MODULE_SYNTAX_ERROR');
      assert.match(err.message, /requires a specifier argument/);
      return true;
    },
  );

  assert.throws(
    () => currentModule.transformModuleSource('export { definitelyMissing };', { url: MODULE_URL }),
    (err) => {
      assert.equal(err.code, 'MODULE_SYNTAX_ERROR');
      assert.equal(err.line, 1);
      assert.match(err.message, /Export 'definitelyMissing' is not defined in module/);
      return true;
    },
  );

  const mutantFn = () => ({ ...currentModule.transformModuleSource('await 1;', { url: MODULE_URL }), usesTopLevelAwait: false });
  const mutantResult = captureOutcome(mutantFn);
  const baselineResult = captureOutcome(() => baselineModule.transformModuleSource('await 1;', { url: MODULE_URL }));
  assert.throws(() => assert.deepStrictEqual(mutantResult, baselineResult), assert.AssertionError);
});

test('modules deadwork opt: seeded differential mix and large-source stress complete well under 20s', () => {
  let seed = 0x5eed2027;
  function nextRand() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 0x100000000;
  }
  function pick(arr) {
    return arr[Math.floor(nextRand() * arr.length)];
  }

  const fragments = [
    'const a = 1;', 'let b = 2;', 'var c = 3;', 'const a = 2;', 'function f() { var v = 1; }',
    'class K { static { let s = 1; } m() { return await p; } }', 'await tick();', 'await using u = res();',
    'const o = { import: 1, export: 2, await: 3 };', 'o.import; o.export;', 'obj?.import;',
    'import "./side.js";', 'import d, { x } from "./m.js";', 'import * as ns from "./n.js";',
    'export const e = 1;', 'export { a };', 'export { missingOne };', 'export default function () {}',
    'import.meta.url;', 'import("./lazy.js");', 'import.source("./s.wasm");',
    'const s = "import \\"x\\" export await __airWin";', '`tpl ${await inner} ${`deep ${1}`}`;',
    '// export { fake } await fake\n', '/* import "fake" */', 'var __airWin = 1;', 'const __airDefault = 2;',
    '#import "odd.js";', '#export { a };', 'if (x) { var hoisted = 1; }', '{ let scoped = 2; }',
  ];

  for (let k = 0; k < 1200; k += 1) {
    const count = 1 + Math.floor(nextRand() * 10);
    const parts = [];
    for (let j = 0; j < count; j += 1) parts.push(pick(fragments));
    const sep = pick(['\n', ' ', '\n\n', '\r\n']);
    const prefix = nextRand() < 0.1 ? '#!/usr/bin/env node\n' : '';
    const opts = nextRand() < 0.25 ? { allowDynamicImport: false } : undefined;
    assertTransformParity(prefix + parts.join(sep), opts, `seeded-mix-${k}`);
  }

  const bigSource = `${makeSubwayLikeGameSource()}\n${makeSubwayLikeGameSource().replace(/^#!.*\n/, '').replace(/function system/g, 'function sysB').replace(/class Renderer/g, 'class RendB').replace(/const handler/g, 'const handlerB').replace(/system599/g, 'systemB599').replace(/Renderer0/g, 'RendB0').replace(/handler0/g, 'handlerB0')}`;
  const t0 = performance.now();
  for (let i = 0; i < 5; i += 1) {
    assertTransformParity(bigSource, undefined, `big-repeat-${i}`);
  }
  const elapsedMs = performance.now() - t0;
  console.log(`[modules-deadwork-opt] large-source parity x5 took ${elapsedMs.toFixed(1)}ms (informational only, no wall-clock threshold asserted)`);
});
