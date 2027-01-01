// M425/M475/M1491: wx shared engine static bundle (Phase E AIR1 cutover).
// Pure Node (L1-static-file-bytes-only): covers the ES2018/CJS downgrade
// semantics, the Phase E engine bundle contract (AIR1 export surface, zero
// legacy mountir chain, pure-barrel re-export pruning, cyclic late bindings,
// module.exports + documented global slot attach), the canonical subpackage
// layout built by build-wx (tiny main launcher, audit-engine/game.js bundle,
// audit-wasm/ wasm subpackage), CLI/parse/usage, plan-time fail-closed guards
// and fail-level package gate. No WeChat simulator / device claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import {
  ENGINE_BUNDLE_GLOBAL_KEY,
  ENGINE_BUNDLE_PACKAGE_PATH,
  ENGINE_BUNDLE_SCHEMA_VERSION,
  ENGINE_BUNDLE_SUBPACKAGE_ROOT,
  EngineBundleError,
  bundleEngine,
} from '../../tools/wx-build/engine-bundle.mjs';
import {
  WX_BUILD_AIR_FONT_FAMILY,
  WX_BUILD_AIR_TEMPLATE_PATH,
  WX_BUILD_ENGINE_BUNDLE_PATH,
  WX_BUILD_ENGINE_GLOBAL_KEY,
  WX_BUILD_ENGINE_SUBPACKAGE,
  WX_BUILD_KNOWN_GENERATED,
  WX_BUILD_MARKER_FILE,
  WX_BUILD_WASM_SUBPACKAGE,
  WxBuildError,
  buildMinimalAir1,
  buildWxPackage,
  parseBuildWxArgs,
  planWxBuild,
  runCli,
  usageText,
  validateFontPath,
  validateWasmUrl,
} from '../../tools/wx-build/build-wx.mjs';
import {
  inspectWxPackageDir,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';
import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
} from '../../src/platform/wx/wx-entry.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';
const MiB = 1024 * 1024;
const MAIN_PACKAGE_HARD_LIMIT_BYTES = 4 * MiB;
const MAIN_PACKAGE_WARNING_BYTES = Math.floor(3.8 * MiB);

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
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
    `${label}: must parse as ES2018 (leftover ??/?./class fields/etc. are fail-level)`,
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

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function loadBundleInVm(code) {
  const sandbox = { module: { exports: {} }, exports: {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'audit-engine/game.js' });
  return sandbox.module.exports;
}

// WeChat JSVM bans eval / new Function: vm codeGeneration strings:false makes
// any string code-generation attempt throw EvalError and fail the test.
function loadBundleInLockedVm(code, extraSandbox = {}) {
  const sandbox = { module: { exports: {} }, exports: {}, ...extraSandbox };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(code, ctx, { filename: 'audit-engine/game.js' });
  return { sandbox, ctx, exports: sandbox.module.exports };
}

function writeSimpleEngine(root) {
  writeFiles(root, {
    'engine/main.mjs': [
      "import { value } from './dep.mjs';",
      "export const label = (value ?? 'fallback') + (value?.tag ?? '');",
      "export function read(obj) { return obj?.nested ?? 'none'; }",
      '',
    ].join('\n'),
    'engine/dep.mjs': [
      'export const value = null;',
      '',
    ].join('\n'),
  });
}

function makeWasmPair(tmp) {
  const dir = path.join(tmp, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const layout = path.join(dir, 'probe_layout.wasm');
  const font = path.join(dir, 'probe_font_shaper.wasm');
  // M92 final-form contract: builds that run the package gate now validate the
  // staged audit wasm as a genuine module (compiles, 0 imports, pinned export
  // surface), so header-only fakes fail with AUDIT_WASM_FINAL_FORM_COMPILE_FAILED.
  // Stage the real committed unified core bytes under the canonical basenames so
  // build-wx maps them to the audit-wasm twin paths and the gate passes on a
  // genuine module (the standalone per-kernel dists are retired).
  const layoutBytes = fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  const fontBytes = layoutBytes;
  fs.writeFileSync(layout, layoutBytes);
  fs.writeFileSync(font, fontBytes);
  return { layout, font, layoutBytes: layoutBytes.length, fontBytes: fontBytes.length };
}

// M186: engine-bundle packages stage ONLY the unified audit_core.wasm pair;
// explicit --wasm sources for an engine-bundle build must be the core twin.
function makeCorePair(tmp) {
  const dir = path.join(tmp, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const core = path.join(dir, 'audit_core.wasm');
  const coreBr = path.join(dir, 'audit_core.wasm.br');
  const coreBytes = fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  const coreBrBytes = fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm.br'));
  fs.writeFileSync(core, coreBytes);
  fs.writeFileSync(coreBr, coreBrBytes);
  return { core, coreBr, coreBytes: coreBytes.length, coreBrBytes: coreBrBytes.length };
}

function writeSemanticFixture(root) {
  writeFiles(root, {
    'engine/token-fixture.mjs': [
      'let count = 0;',
      'export const value = null;',
      "export function bump() { count += 1; return count; }",
      'export function callCount() { return count; }',
      "export function method(arg) { this.__called = arg || 'none'; return this === undefined ? 'bad-this' : 'good-this'; }",
      "export function add(a, b) { return a + b; }",
      "export default 'default-value';",
      '',
    ].join('\n'),
    'engine/star-source.mjs': [
      'export const starA = 1;',
      'export const starB = 2;',
      "export default 'star-default';",
      '',
    ].join('\n'),
    'engine/reexport.mjs': [
      "export * from './star-source.mjs';",
      "export * as starNs from './star-source.mjs';",
      "export { starA as starAlias } from './star-source.mjs';",
      "export { default as starDefault } from './star-source.mjs';",
      '',
    ].join('\n'),
    'engine/cycle-a.mjs': [
      "import { b } from './cycle-b.mjs';",
      "export function a() { return 'a:' + b(); }",
      'export function callB() { return b(); }',
      '',
    ].join('\n'),
    'engine/cycle-b.mjs': [
      "import { a } from './cycle-a.mjs';",
      "export function b() { return 'b:' + (typeof a); }",
      '',
    ].join('\n'),
    'engine/main.mjs': [
      "import def, { value as renamed, callCount, bump, method, add } from './token-fixture.mjs';",
      "import * as ns from './token-fixture.mjs';",
      "import { a, callB } from './cycle-a.mjs';",
      "export * from './reexport.mjs';",
      "export * as rns from './reexport.mjs';",
      "export { starAlias } from './reexport.mjs';",
      'export { def, renamed, callCount, bump, method, add, a, callB, ns };',
      "export const nullishFallback = (null ?? undefined ?? 'fallback');",
      'export const keepZero = (0 ?? 42);',
      "export const keepEmpty = ('' ?? 'x');",
      'export const keepFalse = (false ?? true);',
      'export const keepNaN = (Number.NaN ?? 5);',
      'export function nullishEvaluationOrder() {',
      '  const calls = [];',
      '  const pick = (name, value) => { calls.push(name); return value; };',
      '  const a1 = pick("a", null) ?? pick("b", undefined) ?? pick("c", 0);',
      '  const a2 = pick("d", 0) ?? pick("e", 1);',
      '  const a3 = pick("f", false) ?? true;',
      '  const a4 = pick("g", "") ?? "fallback";',
      '  const a5 = pick("h", Number.NaN) ?? 5;',
      '  return { values: [a1, a2, a3, a4, Number.isNaN(a5) ? "NaN" : a5], calls };',
      '}',
      'export function chainCases(obj) {',
      '  const out = [];',
      '  out.push(obj?.missing);',
      '  out.push(obj?.missing?.deep);',
      '  out.push(obj?.nested?.deep);',
      "  out.push(obj?.['computed']);",
      '  out.push(obj?.method?.("tag"));',
      "  out.push(obj?.method ? obj.method('plain') : 'absent');",
      '  out.push(obj?.add?.(2, 3));',
      '  out.push(obj?.missing?.());',
      '  out.push(delete obj?.gone);',
      '  return out;',
      '}',
      'export function optionalCallPlain(fn) { return fn?.(4, 5); }',
      "export function arrowDirect(x) { return x?.y ?? 'arrow-fallback'; }",
      'export const arrowExpr = (x) => x?.v ?? 9;',
      "export function scopeTempParam(x = (null ?? 'param-default')) { return x; }",
      'export function optionalCatch() { let hit = false; try { throw new Error("boom"); } catch { hit = true; } return hit; }',
      "export default { name: 'default-main' };",
      '',
    ].join('\n'),
  });
}

test('M425 bundle: synthetic module graph downgrades ??/?./catch, is deterministic, ES2018-clean and semantically equivalent in a vm sandbox', () => {
  withTempDir('audit-wx-engine-bundle-', (tmp) => {
    writeSemanticFixture(tmp);
    const first = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    const second = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });

    assert.equal(first.schemaVersion, ENGINE_BUNDLE_SCHEMA_VERSION);
    assert.equal(first.evidenceLayer, 'L1-static-file-bytes-only');
    assert.equal(first.targetEcmaVersion, 2018);
    assert.equal(first.entryRel, 'engine/main.mjs');
    assert.equal(first.code, second.code, 'bundle output must be deterministic');
    assert.equal(first.sha256, second.sha256);
    assert.equal(first.sha256, sha256(first.code));
    assert.equal(first.bytes, Buffer.byteLength(first.code, 'utf8'));
    assert.equal(first.bytes, first.code.length);
    // M475：默认开启空白/注释压缩（opt-out 时为 legacy 未压缩输出）。
    assert.equal(first.minified, true, 'bundleEngine must minify whitespace by default (M475)');
    assert.equal(first.minify.profile, 'whitespace');
    assert.equal(first.minify.bytesBefore, first.unminifiedBytes);
    assert.equal(first.minify.bytesAfter, first.bytes);
    assert.ok(first.bytes < first.unminifiedBytes, 'default bundle must be smaller than its unminified form');
    assert.ok(first.moduleCount >= 6, `expected module graph incl. cycles/re-exports, got ${first.moduleCount}`);
    assert.equal(new Set(first.modules.map((m) => m.id)).size, first.moduleCount);
    assert.ok(first.modules.some((m) => m.path === 'engine/cycle-a.mjs'));
    assert.ok(first.modules.some((m) => m.path === 'engine/cycle-b.mjs'));
    assert.ok(first.modules.some((m) => m.path === 'engine/reexport.mjs'));
    assert.ok(first.downgrades.nullishCoalescing > 0);
    assert.ok(first.downgrades.optionalChaining > 0);
    assert.ok(first.downgrades.optionalCatchBinding > 0);
    // M359: BigInt literals are rejected fail-closed (no BigInt(...) lowering is
    // ever emitted); a BigInt-free fixture must report zero bigint downgrades.
    assert.equal(first.downgrades.bigintLiteral, 0);
    assert.ok(first.modules.some((m) => m.downgrades.nullishCoalescing > 0));
    assert.ok(first.modules.some((m) => m.downgrades.optionalChaining > 0));

    // 降级后无 ??/?. 残留语法（acorn ecmaVersion 2018 复解析 + token 双检查）。
    assertEs2018Clean(first.code, 'fixture bundle');
    assert.deepEqual(scanSourceText(first.code, 'shared/audit-engine.js'), [], 'bundle must satisfy wx-ir-audit source rules');

    const ex = loadBundleInVm(first.code);
    // ?? 保留 0/''/false/NaN，只在 null/undefined 回退，且左值只求值一次。
    assert.equal(ex.nullishFallback, 'fallback');
    assert.equal(ex.keepZero, 0);
    assert.equal(ex.keepEmpty, '');
    assert.equal(ex.keepFalse, false);
    assert.ok(Number.isNaN(ex.keepNaN));
    assert.deepEqual(JSON.parse(JSON.stringify(ex.nullishEvaluationOrder())), {
      values: [0, 0, false, '', 'NaN'],
      calls: ['a', 'b', 'c', 'd', 'f', 'g', 'h'],
    });
    assert.equal(ex.scopeTempParam(), 'param-default');
    assert.equal(ex.scopeTempParam('given'), 'given');

    // ?. 链短路/计算属性/可选调用 this 绑定/delete。
    const methodCalls = [];
    const target = {
      computed: 5,
      nested: { deep: 'D' },
      add: ex.add,
      method(arg) {
        methodCalls.push(`${arg}:${this === target ? 'recv' : 'lost'}`);
        return 'ok';
      },
    };
    assert.deepEqual(JSON.parse(JSON.stringify(ex.chainCases(null))), [null, null, null, null, null, 'absent', null, null, true]);
    assert.deepEqual(JSON.parse(JSON.stringify(ex.chainCases({}))), [null, null, null, null, null, 'absent', null, null, true]);
    const full = ex.chainCases(target);
    assert.equal(full[0], undefined);
    assert.equal(full[1], undefined);
    assert.equal(full[2], 'D');
    assert.equal(full[3], 5);
    assert.equal(full[4], 'ok');
    assert.equal(full[5], 'ok');
    assert.equal(full[6], 5);
    assert.equal(full[7], undefined);
    assert.equal(full[8], true);
    assert.deepEqual(JSON.parse(JSON.stringify(methodCalls)), ['tag:recv', 'plain:recv'], 'optional method call must preserve receiver as this');

    assert.equal(ex.optionalCallPlain(null), undefined);
    assert.equal(ex.optionalCallPlain((x, y) => x + y), 9);
    assert.equal(ex.arrowDirect(null), 'arrow-fallback');
    assert.equal(ex.arrowDirect({ y: null }), 'arrow-fallback');
    assert.equal(ex.arrowDirect({ y: 'Y' }), 'Y');
    assert.equal(ex.arrowExpr(null), 9);
    assert.equal(ex.arrowExpr({ v: 3 }), 3);

    // ES2019 optional catch binding 语法降级（语义保留）；BigInt 字面量按 M359 fail-closed 拒绝。
    assert.equal(ex.optionalCatch(), true);

    // ESM 语义：默认/命名/命名空间导入、export * / export * as / re-export、循环依赖、重复依赖共享单实例。
    assert.equal(ex.def, 'default-value');
    assert.equal(ex.renamed, null);
    assert.equal(ex.ns.value, null);
    assert.equal(ex.starA, 1);
    assert.equal(ex.starAlias, 1);
    assert.equal(ex.starDefault, 'star-default');
    assert.equal(ex.rns.starNs.starB, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(ex.default)), { name: 'default-main' });
    assert.equal(ex.a(), 'a:b:function');
    assert.equal(ex.callB(), 'b:function');
    assert.equal(ex.callCount(), 0);
    assert.equal(ex.bump(), 1);
    assert.equal(ex.callCount(), 1, 'repeated imports must share one module instance');
    assert.equal(ex.method(), 'good-this');
  });
});

test('M359 bundle: BigInt literals fail closed with WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX (no BigInt(...) lowering is emitted)', () => {
  withTempDir('audit-wx-engine-bigint-', (tmp) => {
    writeFiles(tmp, {
      'engine/main.mjs': 'export const bigNeg = -9223372036854775808n;\nexport const bigPos = 9223372036854775807n;\n',
    });
    assert.throws(
      () => bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' }),
      (e) => e instanceof EngineBundleError
        && e.code === 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'
        && e.file === 'engine/main.mjs'
        && /BigInt literal is not supported/.test(e.message),
      'BigInt literal must fail closed with WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX on engine/main.mjs',
    );
  });
});


let realBundleCache = null;
function getRealEngineBundle() {
  if (!realBundleCache) {
    realBundleCache = bundleEngine({
      cwd: AUDIT_ROOT,
      entry: ENGINE_ENTRY_REL,
      rootDir: AUDIT_ROOT,
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
    });
  }
  return realBundleCache;
}

test('M1491 bundle: pure barrel re-export pruning drops unused pure modules, keeps used names and non-barrel side effects', () => {
  withTempDir('audit-wx-engine-prune-', (tmp) => {
    writeFiles(tmp, {
      'engine/used.mjs': 'export const usedValue = 41;\nexport function bump(x) { return x + 1; }\n',
      'engine/unused.mjs': 'export const unusedValue = 99;\nexport const unusedExtra = 1;\n',
      'engine/barrel.mjs': "export * from './used.mjs';\nexport * from './unused.mjs';\n",
      'engine/named-barrel.mjs': "export { usedValue } from './used.mjs';\nexport { unusedValue as alias } from './unused.mjs';\n",
      'engine/main.mjs': [
        "import { usedValue, bump } from './barrel.mjs';",
        "import { usedValue as namedValue } from './named-barrel.mjs';",
        "export const total = bump(usedValue);",
        'export const named = namedValue;',
        '',
      ].join('\n'),
    });
    const pruned = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    const paths = pruned.modules.map((m) => m.path);
    assert.equal(paths.includes('engine/used.mjs'), true);
    assert.equal(paths.includes('engine/unused.mjs'), false, 'pure module reachable only through unused barrel re-exports must be pruned');
    assert.equal(paths.includes('engine/barrel.mjs'), true);
    assert.equal(paths.includes('engine/named-barrel.mjs'), true);
    assert.equal(pruned.loadedModuleCount, 5);
    assert.equal(pruned.prunedModuleCount, 1);
    assert.equal(pruned.moduleCount, 4);
    const ex = loadBundleInVm(pruned.code);
    assert.equal(ex.total, 42);
    assert.equal(ex.named, 41);
    assert.equal(Object.prototype.hasOwnProperty.call(ex, 'alias'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(ex, 'unusedValue'), false);

    // Opt-out restores the full graph and deterministic output.
    const full = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', pruneBarrelExports: false });
    assert.equal(full.modules.some((m) => m.path === 'engine/unused.mjs'), true);
    assert.equal(full.prunedModuleCount, 0);
    assert.equal(full.moduleCount, 5);
    assert.equal(loadBundleInVm(full.code).total, 42);

    // A namespace import from a barrel needs every export -> nothing pruned.
    writeFiles(tmp, {
      'engine/ns-main.mjs': "import * as ns from './barrel.mjs';\nexport const seen = [ns.usedValue, ns.unusedValue];\n",
    });
    const ns = bundleEngine({ cwd: tmp, entry: 'engine/ns-main.mjs' });
    assert.equal(ns.modules.some((m) => m.path === 'engine/unused.mjs'), true);
    assert.deepEqual(Array.from(loadBundleInVm(ns.code).seen), [41, 99]);
  });
});

test('M1491 bundle: cyclic ESM imports use late bindings (no TDZ snapshot at factory init)', () => {
  withTempDir('audit-wx-engine-cycle-', (tmp) => {
    writeFiles(tmp, {
      'engine/a.mjs': [
        "import { bValue, makeB } from './b.mjs';",
        "export class A { static tag() { return 'A'; } }",
        'export function fromA() { return bValue + ":" + makeB(); }',
        '',
      ].join('\n'),
      'engine/b.mjs': [
        "import { A } from './a.mjs';",
        "export const bValue = 'B';",
        "export function makeB() { return A.tag() + 'B'; }",
        '',
      ].join('\n'),
      'engine/main.mjs': [
        "import { fromA, A } from './a.mjs';",
        'export const result = fromA();',
        "export const tag = A.tag();",
        '',
      ].join('\n'),
    });
    const bundle = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    assertEs2018Clean(bundle.code, 'cyclic fixture bundle');
    const ex = loadBundleInVm(bundle.code);
    assert.equal(ex.result, 'B:AB');
    assert.equal(ex.tag, 'A');
  });
});

test('M1491/M359 bundle: attachGlobalKey exposes the export namespace on GameGlobal (no globalThis fallback); default output stays byte-identical', () => {
  withTempDir('audit-wx-engine-global-', (tmp) => {
    writeSimpleEngine(tmp);
    const plain = bundleEngine({ cwd: tmp, entry: 'engine/main.mjs' });
    const attached = bundleEngine({
      cwd: tmp,
      entry: 'engine/main.mjs',
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
    });
    assert.equal(plain.attachGlobalKey, null);
    assert.equal(attached.attachGlobalKey, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.equal(plain.code.includes(ENGINE_BUNDLE_GLOBAL_KEY), false);
    assert.equal(attached.code.includes(ENGINE_BUNDLE_GLOBAL_KEY), true);
    // M359: the attach shim targets GameGlobal only; it must not reference globalThis.
    assert.equal(attached.code.includes('globalThis'), false, 'attach shim must not reference globalThis');
    assert.notEqual(attached.sha256, plain.sha256);
    assert.throws(() => bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', attachGlobalKey: 'bad key' }), TypeError);
    assert.throws(() => bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', attachGlobalKey: 42 }), TypeError);
    assert.throws(() => bundleEngine({ cwd: tmp, entry: 'engine/main.mjs', pruneBarrelExports: 'yes' }), TypeError);

    // M359: the attach shim writes only GameGlobal (no globalThis fallback).
    const gameGlobal = {};
    const { sandbox, exports: ex } = loadBundleInLockedVm(attached.code, { GameGlobal: gameGlobal });
    assert.equal(ex.label, 'fallback');
    assert.equal(gameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], ex, 'GameGlobal slot must reference the module export namespace');
    assert.equal(
      Object.prototype.hasOwnProperty.call(sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
      false,
      'bundle must not attach to the vm global when GameGlobal is the target',
    );

    // Without GameGlobal (non-wx host) the bundle still executes and only exposes module.exports.
    const noGameGlobal = loadBundleInLockedVm(attached.code);
    assert.equal(noGameGlobal.exports.label, 'fallback');
    assert.equal(
      Object.prototype.hasOwnProperty.call(noGameGlobal.sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
      false,
      'no globalThis fallback attach may exist',
    );
  });
});

test('M1491/M232/M256/M355/M409 real engine bundle: AIR1 export surface, 123-module pruned closure (124 loaded), size bounds, ES2018 + scan clean, locked-vm load', () => {
  const bundle = getRealEngineBundle();
  assert.equal(bundle.schemaVersion, ENGINE_BUNDLE_SCHEMA_VERSION);
  assert.equal(bundle.targetEcmaVersion, 2018);
  assert.equal(bundle.entryRel, ENGINE_ENTRY_REL);
  assert.equal(bundle.minified, true, 'bundleEngine must minify whitespace by default (M475)');
  assert.equal(bundle.minify.profile, 'whitespace');
  assert.equal(bundle.minify.bytesAfter, bundle.bytes);
  assert.equal(bundle.message, undefined);
  assert.equal(bundle.sha256, sha256(bundle.code));
  assert.equal(bundle.bytes, Buffer.byteLength(bundle.code, 'utf8'));
  assert.ok(bundle.bytes < bundle.unminifiedBytes);
  // Phase E closure with Phase B runtime v2 emission (the kernel resolver
  // reaches style-record-v2 + style-side-tables-core; rust-layout reaches
  // ust1-codec, which in turn pulls the side-table validate + codec modules
  // into the graph; the retired JS resolver.mjs and the air-style index
  // facade stay out of the graph):
  // M560 re-pin against the current base build output: 124 loaded modules /
  // 1 pure-barrel-only pruned / 123 bundled. src/air-svg/sgp1-reader.mjs
  // joined the closure when M522 wired the SGP1 paint stream into
  // kernel-resolver + svg1-packer (a legitimate new decoder module, not a
  // retired legacy one). Prior M448 pin was 123 loaded / 1 pruned / 122
  // bundled after M426 deleted the air-contracts/index.mjs barrel and its
  // pruned-only validate.mjs leaf (M409 was 117/3/114; SRLAST was 125/2/123;
  // the retired JS resolver.mjs left with SR2).
  assert.equal(bundle.loadedModuleCount, 124);
  assert.equal(bundle.prunedModuleCount, 1);
  assert.equal(bundle.moduleCount, 123, `real engine closure must be 123 modules, got ${bundle.moduleCount}`);
  assert.equal(bundle.attachGlobalKey, ENGINE_BUNDLE_GLOBAL_KEY);

  // Budget: engine bundle is the audit-engine normal subpackage root game.js.
  // Normal subpackages have no official per-package cap (ADR-029); only the
  // official 30 MiB total cap binds. Keep the non-empty real AIR1 graph sanity.
  assert.ok(bundle.bytes > 2_000_000, 'engine bundle must carry the real AIR1 stack');

  // Down-level counts stay in the expected range.
  assert.ok(bundle.downgrades.nullishCoalescing >= 300, `?? downgraded = ${bundle.downgrades.nullishCoalescing}`);
  assert.ok(bundle.downgrades.optionalChaining >= 15, `?. downgraded = ${bundle.downgrades.optionalChaining}`);
  assert.ok(bundle.downgrades.optionalCatchBinding > 0);
  assert.ok(bundle.downgrades.modulesWithNullishCoalescing >= 30);
  assert.ok(bundle.downgrades.modulesWithOptionalChaining >= 4);

  const byPath = new Map(bundle.modules.map((m) => [m.path, m]));
  for (const rel of [
    'tools/wx-build/engine-entry.mjs',
    'src/platform/wx/wx-air-boot.mjs',
    'src/platform/wx/wx-entry.mjs',
    'src/platform/wx/wx-air-host.mjs',
    'src/platform/wx/wx-air-font.mjs',
    'src/platform/wx/wx-wasm-loader.mjs',
    'src/air-assembly/assembly.mjs',
    'src/air-layout/rust-layout.mjs',
    'src/air-render/renderer.mjs',
    'src/air-runtime/runtime.mjs',
    'src/air-vnode/html-builder.mjs',
    'src/air-input/bridge.mjs',
    'src/air-input/hit1-pack.mjs',
    'src/air-input/hit-core-adapter.mjs',
    'src/air-kernel-core/core-loader.mjs',
    'src/air-kernel-core/capability-router.mjs',
    'src/air-font/font-shaper.mjs',
    'src/air-font/font-core-adapter.mjs',
    'src/air-style/kernel-resolver.mjs',
    // Phase B runtime emission: kernel resolver -> style-record-v2 core; rust-layout ->
    // ust1-codec -> side-table validate + codec (all reachable from the AIR1
    // runtime graph). The retired JS resolver, the air-style index facade and
    // the style-side-tables facade + schema stay out (below).
    'src/air-contracts/style-record-v2.mjs',
    'src/air-contracts/style-side-tables-core.mjs',
    'src/air-contracts/ust1-codec.mjs',
    'src/air-contracts/style-side-tables-validate.mjs',
    'src/air-contracts/style-side-tables-codec.mjs',
    'src/air-contracts/side-records.mjs',
  ]) {
    assert.ok(byPath.has(rel), `real engine closure must include ${rel}`);
  }
  for (const rel of [
    'kernel/session.mjs',
    'src/air-layout/js-layout.mjs',
    'src/font-shaper-rs/index.mjs',
    'src/font-shaper-rs/l1-bridge.mjs',
    'src/font-shaper-rs/sfnt-info.mjs',
    'src/platform/wx/wx-mount-pipeline.mjs',
    'src/platform/wx/wx-mount-renderer.mjs',
    'src/platform/wx/wx-engine-boot.mjs',
    'src/platform/wx/wx-engine-mount-timing.mjs',
    'src/ir-loader/format.mjs',
    'src/ir-loader/load-template.mjs',
    'src/ir/container.mjs',
    'prototypes/mountir/mountir.mjs',
    'src/text-l1/pen-run.mjs',
    'src/runtime/air1-runtime-bridge.mjs',
    'src/package-validator/validate-bundle.mjs',
    // M1491 pure-barrel pruning: gpu-uploader/renderer-stats.mjs is only reachable
    // via an unused gpu-uploader barrel name; air-contracts/validate.mjs has been
    // unreachable since M426 deleted the air-contracts barrel.
    'src/air-contracts/validate.mjs',
    'src/gpu-uploader/renderer-stats.mjs',
    // SRLAST: the retired JS resolver engine and the air-style index facade
    // have zero live importers, so neither enters the bundle graph (the pin
    // holds before and after those two files are deleted from disk).
    'src/air-style/resolver.mjs',
    'src/air-style/index.mjs',
    'src/air-style/style-record-v2-emit.mjs',
    // Phase B split: the declarative schema stays out of the runtime graph
    // (schema is tools/tests only; the runtime reaches style-side-tables-core,
    // plus validate + codec via ust1-codec).
    'src/air-contracts/style-side-tables-schema.mjs',
  ]) {
    assert.equal(byPath.has(rel), false, `M1491 engine closure must not include ${rel}`);
  }

  assertEs2018Clean(bundle.code, 'real engine bundle');
  assert.deepEqual(scanSourceText(bundle.code, 'audit-engine/game.js'), [], 'real engine bundle must satisfy wx-ir-audit source rules');
  for (const token of ['mountPipeline', 'wx-mount-pipeline', 'prototypes/mountir', 'OwnRustKernelMountController', 'font-shaper-rs', 'text-l1', 'kernel/session', 'ir-wx', 'ir-loader']) {
    assert.equal(bundle.code.includes(token), false, `bundle must not contain legacy token ${token}`);
  }
  assert.equal(/\beval\s*\(/.test(bundle.code), false);
  assert.equal(/new\s+Function\s*\(/.test(bundle.code), false);
  assert.equal(bundle.code.includes('require("node:'), false);

  // M359: the attach shim targets GameGlobal only (no globalThis fallback).
  const gameGlobal = {};
  const { sandbox, exports: ex } = loadBundleInLockedVm(bundle.code, { GameGlobal: gameGlobal });
  assert.equal(gameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], ex, 'GameGlobal slot must reference the module export namespace');
  assert.equal(
    Object.prototype.hasOwnProperty.call(sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
    false,
    'real engine bundle must not attach to the vm global when GameGlobal is the target',
  );
  for (const name of [
    'createWxEntry',
    'createWxAirBoot',
    'createWxAirHost',
    'createWxFontShaper',
    'bootWxAuditEngine',
    'createWxAuditEngineBoot',
    'instantiateWxWasm',
    'validateWasmExports',
    'cleanPackageWasmPath',
    'WASM_EXPORT_PROFILES',
    'WX_AIR_BOOT_SCHEMA_VERSION',
    'PROBE_LOG_PREFIX',
    'WASM_URL_RE',
    'wxAirBoot',
    'wxAirHost',
    'wxAirFont',
    'wxWasmLoader',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(ex, name), `bundle export missing: ${name}`);
  }
  for (const name of [
    'createWxAirBoot',
    'createWxAirHost',
    'createWxFontShaper',
    'bootWxAuditEngine',
    'createWxAuditEngineBoot',
    'createWxEntry',
    'instantiateWxWasm',
    'validateWasmExports',
  ]) {
    assert.equal(typeof ex[name], 'function', `bundle export ${name} must be callable`);
  }
  assert.equal(typeof ex.wxAirHost.createWxAirHost, 'function');
  assert.equal(typeof ex.wxAirFont.createWxFontShaper, 'function');
  assert.equal(typeof ex.wxWasmLoader.instantiateWxWasm, 'function');
  assert.equal(ex.WX_AIR_BOOT_SCHEMA_VERSION, 'audit-wx-air-boot/1');
  assert.equal(ex.PROBE_LOG_PREFIX, '[audit-wx-build]');
  // Legacy export surface must be gone (blueprint 6.5 retired names).
  for (const name of [
    'mountPipeline',
    'mountRenderer',
    'mountTiming',
    'kernel',
    'fontShaper',
    'loader',
    'createWxFontMetricsProvider',
    'textL1',
    'ir',
    'createWxMountPipeline',
    'withMountTiming',
    'wrapMount',
    'createAuditKernelSessionSync',
    'loadFontShaper',
    'penRun',
    'openContainer',
    'validatePackage',
    'WX_ENTRY_AUDIT_WASM_PATHS',
    'WX_ENTRY_DEFAULT_FONT_WASM_PATH',
    'WX_AIR_FONT_PACKAGE_PATH',
    'WX_AIR_FONT_PROFILE',
    'WX_AIR_LAYOUT_KERNEL_PACKAGE_PATH',
    'AUDIT_LAYOUT_KERNEL_EXPORTS',
    'AUDIT_FONT_SHAPER_EXPORTS',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(ex, name), false, `legacy export must be gone: ${name}`);
  }
  // createWxEntry wrapper injects the canonical createWxAirBoot (AIR1 single track).
  assert.throws(() => ex.createWxEntry(null), (e) => e && e.name === 'TypeError');
  const entry = ex.createWxEntry({ wx: {}, subpackages: [{ name: 'x', root: 'games/x' }] });
  assert.equal(typeof entry.bootGame, 'function');
  assert.equal(typeof entry.loadSubpackage, 'function');
  assert.throws(() => ex.createWxEntry({ wx: {}, subpackages: [{ name: 'x', root: 'games/x' }], createAirBoot: 'nope' }), (e) => e && e.name === 'TypeError');
});

test('M1491/M186 build: engine bundle lands at audit-engine/game.js, unified core at audit-wasm/*, template.html baked, gate PASS; main stays launcher-only', async () => {
  await withTempDirAsync('audit-wx-build-engine-', async (tmp) => {
    writeSimpleEngine(tmp);
    const { core, coreBr, coreBytes, coreBrBytes } = makeCorePair(tmp);
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/dual',
      wasmSources: [core, coreBr],
      engineEntry: path.join(tmp, 'engine', 'main.mjs'),
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.gate.exitCode, 0);
    const outDir = built.outDir;

    assert.deepEqual(built.buildInfo.subpackages, [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ]);
    assert.equal(WX_BUILD_ENGINE_BUNDLE_PATH, 'audit-engine/game.js');
    assert.equal(ENGINE_BUNDLE_PACKAGE_PATH, 'audit-engine/game.js');
    assert.equal(WX_BUILD_ENGINE_SUBPACKAGE.name, 'audit-engine');
    assert.equal(WX_BUILD_WASM_SUBPACKAGE.name, 'audit-wasm');
    assert.equal(ENGINE_BUNDLE_SUBPACKAGE_ROOT, 'audit-engine');
    assert.equal(WX_BUILD_ENGINE_GLOBAL_KEY, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.equal(WX_ENTRY_ENGINE_GLOBAL_KEY, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.ok(WX_BUILD_KNOWN_GENERATED.includes('audit-engine'));
    assert.ok(WX_BUILD_KNOWN_GENERATED.includes('audit-wasm'));
    assert.ok(WX_BUILD_KNOWN_GENERATED.includes('shared'));

    // Files land at canonical paths; nothing multi-MB / wasm lands in main.
    const engineAbs = path.join(outDir, 'audit-engine', 'game.js');
    assert.ok(fs.existsSync(engineAbs));
    for (const rel of ['shared/audit-engine.js', 'audit_layout_kernel.wasm', 'audit_font_shaper.wasm', 'audit_core.wasm']) {
      assert.equal(fs.existsSync(path.join(outDir, rel)), false, `main package must not contain ${rel}`);
    }
    assert.equal(built.buildInfo.engineBundle.dest, 'audit-engine/game.js');
    assert.deepEqual(built.buildInfo.engineBundle.subpackage, { name: 'audit-engine', root: 'audit-engine' });
    assert.equal(built.buildInfo.engineBundle.globalKey, ENGINE_BUNDLE_GLOBAL_KEY);
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'game.js')), true);
    assert.deepEqual(
      built.buildInfo.wasmFiles.map((f) => f.packagePath),
      [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    );
    assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, 'audit-wasm/audit_core.wasm');
    assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');
    assert.equal(built.buildInfo.auditWasm.stagingMode, 'core');
    assert.equal(built.buildInfo.auditCore.validated, true);
    assert.equal(built.buildInfo.auditCore.exports, WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm')))).length);
    assert.equal(built.buildInfo.auditCore.imports, 0);
    assert.equal(built.buildInfo.auditCore.br.matchesPlain, true);
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_layout_kernel.wasm')), false, 'retired layout kernel must not be staged');
    assert.equal(fs.existsSync(path.join(outDir, 'audit-wasm', 'audit_font_shaper.wasm')), false, 'retired font shaper must not be staged');
    for (const entry of built.buildInfo.wasmFiles) {
      assert.equal(entry.auditWasm, true);
      assert.equal(entry.packagePath.startsWith('audit-wasm/'), true);
      assert.ok(fs.existsSync(path.join(outDir, entry.packagePath)));
      assert.equal(fs.statSync(path.join(outDir, entry.packagePath)).size, entry.bytes);
    }

    const engineCode = fs.readFileSync(engineAbs, 'utf8');
    const recomputed = bundleEngine({
      cwd: tmp,
      entry: path.join(tmp, 'engine', 'main.mjs'),
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
    });
    assert.equal(recomputed.minified, true);
    assert.equal(engineCode, recomputed.code);
    assert.equal(built.buildInfo.engineBundle.sha256, recomputed.sha256);
    assert.equal(built.buildInfo.engineBundle.bytes, Buffer.byteLength(engineCode, 'utf8'));
    assert.equal(built.buildInfo.engineBundle.sha256, sha256(engineCode));
    assert.ok(built.buildInfo.files.includes('audit-engine/game.js'));
    assert.ok(engineCode.includes(ENGINE_BUNDLE_GLOBAL_KEY), 'bundle must attach the documented global slot');
    assertEs2018Clean(engineCode, 'built audit-engine/game.js');

    // Baked synthetic template.html shipped next to package.bin.
    const templateAbs = path.join(outDir, 'games', 'audit-smoke', WX_BUILD_AIR_TEMPLATE_PATH);
    assert.ok(fs.existsSync(templateAbs));
    const templateText = fs.readFileSync(templateAbs, 'utf8');
    assert.ok(templateText.includes(WX_BUILD_AIR_FONT_FAMILY));
    assert.equal(built.buildInfo.air1[0].templateHtml.relPath, 'games/audit-smoke/template.html');
    assert.equal(built.buildInfo.templateHtml.source, '(generated:synthetic)');

    // Subpackage factory: lazy global-slot lookup, no cross-subpackage require.
    const subSrc = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    assert.equal(subSrc.includes('require('), false, 'subpackage factory must not require across subpackages');
    assert.ok(subSrc.includes(ENGINE_BUNDLE_GLOBAL_KEY));
    const subSandbox = { module: { exports: {} }, exports: {}, globalThis: null };
    const subCtx = vm.createContext(subSandbox, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext(subSrc, subCtx);
    const factory = subSandbox.module.exports;
    assert.equal(typeof factory, 'function');
    const fakeEngine = { marker: 'shared-engine', createWxEntry: (opts) => ({ opts }) };
    const started = factory({ engine: fakeEngine });
    assert.equal(started.gameId, 'audit-smoke');
    assert.equal(started.root, 'games/audit-smoke');
    assert.equal(started.engine, fakeEngine);
    // No wx host -> boot fails closed with a structured code (no throw at factory time).
    let bootError = null;
    try {
      await started.boot({ fontPath: 'fonts/ui.ttf' });
    } catch (e) {
      bootError = e;
    }
    assert.ok(bootError && bootError.code === 'WX_WX_SUBPACKAGE_WX_UNAVAILABLE', 'expected WX_WX_SUBPACKAGE_WX_UNAVAILABLE, got ' + (bootError && bootError.code));

    // Launcher: subpackage load flow (no shared require) + ES5 + scan clean.
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.equal(launcherSrc.includes('require('), false, 'launcher must not require anything (engine via subpackage global slot)');
    assert.equal(launcherSrc.includes('shared/audit-engine.js'), false);
    assert.ok(launcherSrc.includes('audit-engine'));
    assert.ok(launcherSrc.includes('audit-wasm'));
    assert.ok(launcherSrc.includes(ENGINE_BUNDLE_GLOBAL_KEY));
    assert.ok(launcherSrc.includes('bootWxAuditEngine'));
    assert.ok(launcherSrc.includes('createWxEntry'));
    assert.ok(!launcherSrc.includes('mountPipeline'));
    assert.doesNotThrow(() => acornParse(launcherSrc, { ecmaVersion: 5, sourceType: 'script' }));
    assert.deepEqual(scanSourceText(launcherSrc, 'game.js'), []);
    const budgets = built.buildInfo.packageBudgets;
    assert.ok(budgets.mainBytes < 200_000, `main ${budgets.mainBytes} B must stay tiny`);
    const engineSub = budgets.subpackages.find((s) => s.root === 'audit-engine');
    const wasmSub = budgets.subpackages.find((s) => s.root === 'audit-wasm');
    assert.equal(engineSub.pass, true);
    assert.equal(engineSub.bytes, Buffer.byteLength(engineCode, 'utf8'));
    assert.equal(wasmSub.pass, true);
    assert.equal(wasmSub.bytes, coreBytes + coreBrBytes + fs.statSync(path.join(outDir, 'audit-wasm', 'game.js')).size);
    assert.equal(budgets.mainLimitBytes, MAIN_PACKAGE_HARD_LIMIT_BYTES);
    assert.equal(budgets.mainWarningBytes, MAIN_PACKAGE_WARNING_BYTES);
  });
});

test('M1491 CLI/parse: --engine-entry/--engine-bundle aliases, --template-html, usage documents subpackage layout', () => {
  withTempDir('audit-wx-build-cli-engine-', (tmp) => {
    writeSimpleEngine(tmp);
    const { layout, font } = makeWasmPair(tmp);
    const templateHost = path.join(tmp, 'game.html');
    fs.writeFileSync(templateHost, '<html><body><div id="x">CLI</div></body></html>');
    const single = parseBuildWxArgs(['--synthetic', '--wasm', 'h.wasm', '--wasm-out', 'k.wasm.br']);
    // M341: the M288 single-value wasmSource/wasmUrl compat aliases are retired;
    // parseBuildWxArgs exposes only the repeatable array fields.
    assert.deepEqual(single.wasmSources, ['h.wasm']);
    assert.deepEqual(single.wasmUrls, ['k.wasm.br']);
    assert.equal(Object.prototype.hasOwnProperty.call(single, 'wasmSource'), false, 'retired single wasmSource alias must not be exposed');
    assert.equal(Object.prototype.hasOwnProperty.call(single, 'wasmUrl'), false, 'retired single wasmUrl alias must not be exposed');
    const dual = parseBuildWxArgs([
      '--synthetic',
      '--wasm', layout,
      '--wasm', font,
      '--wasm-out', 'native/layout.wasm',
      '--wasm-out', 'native/font.wasm',
      '--engine-entry', 'engine/main.mjs',
      '--template-html', 'game.html',
    ]);
    assert.deepEqual(dual.wasmSources, [layout, font]);
    assert.deepEqual(dual.wasmUrls, ['native/layout.wasm', 'native/font.wasm']);
    assert.equal(dual.engineEntry, 'engine/main.mjs');
    assert.equal(dual.engineBundle, false);
    assert.equal(dual.templateHtmlSource, 'game.html');
    assert.equal(parseBuildWxArgs(['--engine-bundle']).engineBundle, true);
    assert.equal(parseBuildWxArgs(['--engine-bundle=engine/main.mjs']).engineBundle, 'engine/main.mjs');
    assert.throws(() => parseBuildWxArgs(['--wasm', 'a.wasm', '--wasm', 'b.wasm', '--wasm-out', 'only.wasm']), /once per --wasm/);
    assert.throws(() => parseBuildWxArgs(['--engine-entry', 'a.mjs', '--engine-bundle']), /only one of --engine-entry and --engine-bundle/);
    assert.throws(() => parseBuildWxArgs(['--engine-entry', 'a.mjs', '--engine-entry', 'b.mjs']), /only once/);
    assert.throws(() => parseBuildWxArgs(['--template-html', 'a.html', '--template-html', 'b.html']), /only once/);

    const usage = usageText();
    assert.equal(usage.includes('shared/audit-engine.js'), false, 'usage must not document the retired shared/audit-engine.js path');
    assert.ok(usage.includes('--wasm may be REPEATED'), 'usage must document repeatable --wasm');
    // M341 retired the M288 single-value wasmSource/wasmUrl aliases and made the
    // engine-bundle + canonical core build the default; --probe-only is explicit.
    assert.ok(usage.includes('the single-value wasmSource/wasmUrl M288 compat'), 'usage must document the retired single-value wasm aliases');
    assert.ok(usage.includes('--probe-only'), 'usage must document the explicit probe-only build flag');
    assert.ok(usage.includes('audit-engine/game.js'));
    assert.equal(usage.includes('audit-wasm/audit_layout_kernel.wasm'), false, 'usage must not document the retired legacy pair');
    assert.ok(usage.includes('audit-wasm/audit_core.wasm'));
    assert.ok(usage.includes('__AUDIT_WX_AIR_ENGINE__'));
    assert.ok(usage.includes('--engine-entry'));
    assert.ok(usage.includes('--template-html'));
    assert.ok(usage.includes('shared/**'));

    const chunks = [];
    const streams = {
      stdout: { write: (s) => chunks.push(String(s)) },
      stderr: { write: (s) => chunks.push(String(s)) },
    };
    // M186: explicit --wasm sources for an engine-bundle build must be the
    // unified core pair (legacy layout/font basenames are rejected fail-closed).
    const { core, coreBr } = makeCorePair(tmp);
    const code = runCli([
      '--synthetic', '--game', 'audit-smoke', '--out', 'out/cli-dual',
      '--wasm', core, '--wasm', coreBr,
      '--engine-entry', 'engine/main.mjs',
      '--template-html', 'game.html',
    ], { ...streams, cwd: tmp });
    assert.equal(code, 0, chunks.join(''));
    const joined = chunks.join('');
    assert.match(joined, /engine bundle: audit-engine\/game\.js \d+ B sha256=[0-9a-f]{64} modules=\d+/);
    assert.match(joined, /PASS/);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit-engine', 'game.js')));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit-wasm', 'audit_core.wasm')));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit-wasm', 'audit_core.wasm.br')));
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit-wasm', 'audit_layout_kernel.wasm')), false, 'legacy layout kernel must not be staged');
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit-wasm', 'audit_font_shaper.wasm')), false, 'legacy font shaper must not be staged');
    assert.equal(fs.readFileSync(path.join(tmp, 'out', 'cli-dual', 'games', 'audit-smoke', 'template.html'), 'utf8'), '<html><body><div id="x">CLI</div></body></html>');

    // CLI usage errors exit 2; missing engine entry fail-closed exit 1 with no output dir.
    assert.equal(runCli(['--synthetic', '--engine-entry', 'a.mjs', '--engine-bundle'], { ...streams, cwd: tmp }), 2);
    assert.equal(runCli(['--synthetic', '--wasm', layout, '--wasm', font, '--wasm-out', 'one.wasm'], { ...streams, cwd: tmp }), 2);
    // Retired standalone layout/font shaper sources are rejected fail-closed (exit 2),
    // with or without an engine bundle, and create no output.
    const legacyDir = path.join(tmp, 'legacy-assets');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyLayout = path.join(legacyDir, 'audit_layout_kernel.wasm');
    const legacyFont = path.join(legacyDir, 'audit_font_shaper.wasm');
    fs.copyFileSync(layout, legacyLayout);
    fs.copyFileSync(font, legacyFont);
    assert.equal(runCli(['--synthetic', '--wasm', legacyLayout, '--wasm', legacyFont, '--engine-entry', 'engine/main.mjs', '--out', 'out/cli-legacy-engine'], { ...streams, cwd: tmp }), 2);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-legacy-engine')), false, 'rejected legacy CLI run must not create output');
    assert.equal(runCli(['--synthetic', '--wasm', legacyLayout, '--out', 'out/cli-legacy-probe'], { ...streams, cwd: tmp }), 2);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-legacy-probe')), false, 'rejected legacy probe run must not create output');
    assert.equal(runCli(['--synthetic', '--out', 'out/cli-legacy-flag', '--legacy-two-wasm'], { ...streams, cwd: tmp }), 2);
    const missingOut = path.join(tmp, 'out', 'missing-engine');
    const missingCode = runCli(['--synthetic', '--game', 'audit-smoke', '--out', 'out/missing-engine', '--engine-entry', 'engine/nope.mjs'], { ...streams, cwd: tmp });
    assert.equal(missingCode, 1);
    assert.equal(fs.existsSync(missingOut), false, 'missing engine entry must not create partial output');
    assert.ok(chunks.join('').includes('WX_BUILD_ENGINE_ENTRY_NOT_FOUND'));
  });
});

test('M1491 guards/fail-closed: reserved subpackage paths, wasm/font collisions, invalid engine/template sources rejected in plan before cleaning old artifacts', () => {
  withTempDir('audit-wx-build-engine-guard-', (tmp) => {
    writeSimpleEngine(tmp);
    const { layout, font } = makeWasmPair(tmp);
    const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

    assert.throws(() => validateWasmUrl('shared/audit-engine.js'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('audit-engine/game.js'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('shared/kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('SHARED/kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('shared/../kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('audit-wasm/other.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('audit-wasm/audit_layout_kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('audit-wasm/audit_font_shaper.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateFontPath('shared/audit-engine.js'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('shared/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('shared'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('SHARED/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('audit-engine/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('audit-wasm/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-engine' }),
      isCode('WX_BUILD_INVALID_GAME_ID'),
    );
    assert.throws(
      () => planWxBuild({ cwd: tmp, synthetic: true, gameId: 'audit-wasm' }),
      isCode('WX_BUILD_INVALID_GAME_ID'),
    );

    const outRel = 'out/keep';
    const outAbs = path.join(tmp, outRel);
    const baseline = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: outRel,
      engineEntry: 'engine/main.mjs',
    });
    assert.equal(baseline.gate.pass, true);
    const snapshot = new Map();
    for (const rel of [
      'game.js', 'game.json', 'project.config.json', WX_BUILD_MARKER_FILE,
      'games/audit-smoke/package.bin', 'games/audit-smoke/game.js', 'games/audit-smoke/template.html',
      'audit-engine/game.js', 'audit-wasm/game.js', 'audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br',
    ]) {
      snapshot.set(rel, fs.readFileSync(path.join(outAbs, rel)));
    }
    const assertUnchanged = (label) => {
      for (const [rel, bytes] of snapshot.entries()) {
        assert.deepEqual(fs.readFileSync(path.join(outAbs, rel)), bytes, `${rel} changed after rejected ${label}`);
      }
    };

    writeFiles(tmp, {
      'bad/missing-import.mjs': "import { x } from './nope.mjs';\nexport const y = x;\n",
      'bad/bare-import.mjs': "import fs from 'node:fs';\nexport default fs;\n",
      'bad/dynamic-import.mjs': "export function load() { return import('./x.mjs'); }\n",
      'bad/class-field.mjs': 'export class Box { field = 1; }\n',
      'bad/syntax-error.mjs': 'export const = ;\n',
      'templates/good.html': '<html><body><p>ok</p></body></html>',
    });

    const coreDist = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

    const cases = [
      [{ wasmSources: [layout], wasmUrls: ['shared/kernel.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmSources: [layout], wasmUrls: ['audit-engine/game.js'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ fontSource: font, fontPath: 'shared/audit-engine.js' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: 'shared/ui.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ wasmSources: [layout, font], wasmUrls: ['only-one.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      // M326 canonical allowlist: only the canonical core pair may be staged, so
      // destination collisions are exercised through the canonical core + fontAssets.
      [{ wasmSources: [coreDist, coreDist] }, 'WX_BUILD_INVALID_ASSET_DEST'],
      [{ fontAssets: [{ bytes: Uint8Array.from([1, 2]), fileName: 'dup.faf1' }, { bytes: Uint8Array.from([3, 4]), fileName: 'dup.faf1' }] }, 'WX_BUILD_INVALID_ASSET_DEST'],
      [{ wasmSources: [path.join(tmp, 'assets', 'audit_core.wasm')] }, 'WX_BUILD_ASSET_NOT_FOUND'],
      [{ engineEntry: 'engine/nope.mjs' }, 'WX_BUILD_ENGINE_ENTRY_NOT_FOUND'],
      [{ engineEntry: 'bad/missing-import.mjs' }, 'WX_BUILD_ENGINE_MODULE_NOT_FOUND'],
      [{ engineEntry: 'bad/bare-import.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT'],
      [{ engineEntry: 'bad/dynamic-import.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'],
      [{ engineEntry: 'bad/class-field.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'],
      [{ engineEntry: 'bad/syntax-error.mjs' }, 'WX_BUILD_ENGINE_PARSE_ERROR'],
      [{ engineEntry: '' }, 'WX_BUILD_INVALID_ENGINE_ENTRY'],
      [{ engineEntry: 'engine/main.mjs', engineBundle: true }, 'WX_BUILD_INVALID_ENGINE_ENTRY'],
      [{ templateHtml: '<html></html>', templateHtmlSource: 'templates/good.html' }, 'WX_BUILD_INVALID_TEMPLATE_HTML'],
      [{ templateHtml: '   ' }, 'WX_BUILD_INVALID_TEMPLATE_HTML'],
      [{ templateHtmlSource: '' }, 'WX_BUILD_INVALID_TEMPLATE_HTML'],
      [{ templateHtmlSource: 'templates/missing.html' }, 'WX_BUILD_ASSET_NOT_FOUND'],
    ];
    for (const [extra, code] of cases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `expected ${code} for ${JSON.stringify(extra)}`,
      );
      assertUnchanged(code);
    }

    // M341: retired single-value M288 wasm options fail closed as unknown wasm options.
    for (const legacyOpts of [
      { wasmUrl: 'shared/kernel.wasm' },
      { wasmSource: layout },
    ]) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...legacyOpts }),
        isCode('WX_BUILD_INVALID_AUDIT_WASM'),
        `expected WX_BUILD_INVALID_AUDIT_WASM for ${JSON.stringify(legacyOpts)}`,
      );
      assertUnchanged('legacy-wasm-option');
    }

    // Fresh directory failures leave no partial output.
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/fresh-bad', engineEntry: 'engine/nope.mjs' }),
      isCode('WX_BUILD_ENGINE_ENTRY_NOT_FOUND'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fresh-bad')), false);
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/fresh-tpl', templateHtmlSource: 'templates/missing.html' }),
      isCode('WX_BUILD_ASSET_NOT_FOUND'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fresh-tpl')), false);
  });
});

test('M1491 --force/marker: engine subpackages respect unmarked-dir guard, preserve unknown files, and marked rebuild removes stale audit-engine/audit-wasm', () => {
  withTempDir('audit-wx-build-engine-force-', (tmp) => {
    writeSimpleEngine(tmp);
    const outRel = 'out/reused';
    const outAbs = path.join(tmp, outRel);
    fs.mkdirSync(outAbs, { recursive: true });
    fs.writeFileSync(path.join(outAbs, 'user-data.txt'), 'do-not-delete');

    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, engineEntry: 'engine/main.mjs' }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_OUT_DIR',
    );
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-engine', 'game.js')), false, 'refused non-empty dir must not receive engine bundle');
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');

    const forced = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, engineEntry: 'engine/main.mjs', force: true });
    assert.equal(forced.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, WX_BUILD_MARKER_FILE)));
    assert.ok(fs.existsSync(path.join(outAbs, 'audit-engine', 'game.js')));
    // Engine bundle intent auto-stages the unified audit core (+ .wasm.br twin) into audit-wasm (M186 policy).
    const coreDist = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
    const coreBrDist = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm.br');
    assert.deepEqual(fs.readFileSync(path.join(outAbs, 'audit-wasm', 'audit_core.wasm')), fs.readFileSync(coreDist));
    assert.deepEqual(fs.readFileSync(path.join(outAbs, 'audit-wasm', 'audit_core.wasm.br')), fs.readFileSync(coreBrDist));
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-wasm', 'audit_layout_kernel.wasm')), false, 'legacy layout kernel must not be staged by default');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-wasm', 'audit_font_shaper.wasm')), false, 'legacy font shaper must not be staged by default');
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
    const firstEngine = fs.readFileSync(path.join(outAbs, 'audit-engine', 'game.js'), 'utf8');
    const marker = fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8');

    // M341: a rebuild without an engine bundle is the explicit probe-only build
    // (options.probeOnly / --probe-only); stale audit-engine + audit-wasm dirs
    // are cleared, unknown files kept.
    const noEngine = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'second-game', outDir: outRel, probeOnly: true });
    assert.equal(noEngine.gate.pass, true);
    assert.equal(noEngine.buildInfo.buildMode, 'probe-only');
    assert.equal(noEngine.buildInfo.probeOnly, true);
    assert.equal(noEngine.buildInfo.auditWasm.stagingMode, 'none');
    assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke')), false);
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-engine')), false, 'stale audit-engine subpackage must be cleared on rebuild');
    assert.equal(fs.existsSync(path.join(outAbs, 'audit-wasm')), false, 'stale audit-wasm subpackage must be cleared on probe-only rebuild');
    assert.equal(noEngine.buildInfo.engineBundle, undefined);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
    assert.equal(fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8'), marker);
    const subSrc = fs.readFileSync(path.join(outAbs, 'games', 'second-game', 'game.js'), 'utf8');
    assert.ok(!subSrc.includes('audit-engine'), 'subpackage factory without engine must stay probe-only');

    // Rebuild with bundle into the marked dir writes the same deterministic bundle.
    const again = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, engineEntry: 'engine/main.mjs' });
    assert.equal(again.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, 'audit-engine', 'game.js')));
    assert.equal(fs.readFileSync(path.join(outAbs, 'audit-engine', 'game.js'), 'utf8'), firstEngine);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
  });
});

test('ADR-029: a >4 MiB engine bundle passes (normal subpackage uncapped); official total remains the cap', () => {
  withTempDir('audit-wx-build-engine-big-', (tmp) => {
    const huge = `export const pad = "${'a'.repeat(4 * 1024 * 1024 + 8192)}";\n`;
    writeFiles(tmp, { 'engine/huge.mjs': huge });
    const chunks = [];
    const code = runCli(
      ['--synthetic', '--game', 'audit-smoke', '--out', 'out/big-engine', '--engine-entry', 'engine/huge.mjs'],
      {
        cwd: tmp,
        stdout: { write: (s) => chunks.push(String(s)) },
        stderr: { write: (s) => chunks.push(String(s)) },
      },
    );
    const output = chunks.join('');
    assert.equal(code, 0, output);
    assert.match(output, /package gate: PASS/);
    assert.equal(output.includes('SUBPACKAGE_BUDGET_OVER_LIMIT'), false);
    const bigEngineSize = fs.statSync(path.join(tmp, 'out', 'big-engine', 'audit-engine', 'game.js')).size;
    assert.ok(bigEngineSize > 4 * 1024 * 1024, `engine bundle ${bigEngineSize} B must exceed the retired 4 MiB budget`);
  });
});

test('budget scope after ADR-029: real probe package keeps main tiny, audit-engine normal subpackage uncapped, official limits unchanged', () => {
  withTempDir('audit-wx-budget-probe-', (tmp) => {
    const coreWasm = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');
    const coreBrWasm = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm.br');
    const probeFont = path.join(tmp, 'arial.ttf');
    fs.writeFileSync(probeFont, Buffer.alloc(1045956));
    const outDir = path.join(tmp, 'out', 'budget-probe');
    const built = buildWxPackage({
      cwd: AUDIT_ROOT,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir,
      wasmSources: [coreWasm, coreBrWasm],
      fontSource: probeFont,
      engineEntry: ENGINE_ENTRY_REL,
    });
    assert.equal(built.gate.pass, true, `probe package gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.gate.exitCode, 0);
    assert.equal(built.gate.limits.mainBytes, MAIN_PACKAGE_HARD_LIMIT_BYTES, 'package-gate 4 MiB hard limit must stay unchanged');
    assert.equal(Object.hasOwn(built.gate.limits, 'subpackageBytes'), false, 'normal-subpackage audit budget key must be removed (ADR-029)');
    assert.equal(built.gate.warningThresholds.mainHeadroomWarningBytes, MAIN_PACKAGE_WARNING_BYTES, 'package-gate 3.8 MiB warning line must stay unchanged');
    assert.deepEqual(built.gate.warnings, [], 'probe main package must not trip the 3.8 MiB headroom warning');
    const mainBytes = built.gate.actual.mainBytes;
    assert.equal(built.buildInfo.gateActual.mainBytes, mainBytes);
    assert.ok(mainBytes < MAIN_PACKAGE_WARNING_BYTES);
    assert.ok(mainBytes < MAIN_PACKAGE_HARD_LIMIT_BYTES);
    // Main = tiny launcher + config/marker + 1,045,956 B probe font (~1.06 MB):
    // the multi-MB engine bundle must NOT be counted in main anymore.
    assert.ok(mainBytes < 1_300_000, `probe main ${mainBytes} B must stay around the 1 MB host font, not carry engine JS`);
    assert.equal(fs.existsSync(path.join(outDir, 'shared', 'audit-engine.js')), false);

    const engineFileBytes = fs.statSync(path.join(outDir, 'audit-engine', 'game.js')).size;
    const realBundle = getRealEngineBundle();
    assert.equal(engineFileBytes, built.buildInfo.engineBundle.bytes);
    assert.equal(engineFileBytes, realBundle.bytes, 'probe engine bundle must equal the directly bundled engine');
    assert.equal(built.buildInfo.engineBundle.sha256, realBundle.sha256);
    const engineSub = built.gate.actual.allSubpackages.find((s) => s.root === 'audit-engine');
    const wasmSub = built.gate.actual.allSubpackages.find((s) => s.root === 'audit-wasm');
    assert.equal(engineSub.limitBytes, null, 'normal subpackage has no per-package cap (ADR-029)');
    assert.equal(engineSub.pass, true);
    assert.equal(engineSub.bytes, engineFileBytes);
    assert.equal(wasmSub.pass, true);
    assert.equal(
      wasmSub.bytes,
      fs.statSync(coreWasm).size + fs.statSync(coreBrWasm).size + fs.statSync(path.join(outDir, 'audit-wasm', 'game.js')).size,
    );
    assert.ok(built.gate.actual.totalBytes < 30 * MiB);
    // Independent re-inspection agrees with the manifest-full gate result.
    const again = runPackageGate({ dir: outDir, wasmManifestEntries: built.buildInfo.wasmFiles });
    assert.equal(again.pass, true, JSON.stringify(again.failures));
    assert.equal(again.actual.mainBytes, mainBytes);
    const inspected = inspectWxPackageDir(outDir);
    assert.equal(inspected.manifest.subpackageCount, 3);
  });
});
