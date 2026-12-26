// M425：wx 共享引擎静态 bundle + 双 wasm / shared 资产接入 + 路径守卫 + fail-closed。
// 纯 Node（L1-static-file-bytes-only）：覆盖模块图、ES2018 降级语义与残留语法、
// 双 wasm 落位、shared/ 保留目标、plan 阶段 fail-closed、--force/marker 行为与
// 既有 fail 级 package gate；不证明微信模拟器（L3）或真机（L4）结论。
// M464：默认入口按 M460 场景 A 移除 3 组仅因 re-export 被拉入的模块
// （font-shaper-rs/l1-bridge + sfnt-info、package-validator/validate-bundle、
// runtime/air1-runtime-bridge），真实闭包 49→45 模块；闭包/降级/导出断言同步为
// 裁剪后实测值，并锁定这些 export-only 模块与符号不得回流默认引擎 bundle。
// M472：M460 §5 指出旧断言把 engine bundle 体积直接对 4/3.8 MiB 主包预算
// 断言、口径错位。本文件只断言 engine bundle 自身的顾问阈值（<1.7 MiB，源
// M460 §5.2），主包总字节预算（3.8 MiB 警戒/4 MiB 硬限，package-gate.mjs:20-29）
// 改以真实 build-wx 探针包的 gateActual.mainBytes 校验，两口径分开；不改
// package-gate 阈值、不放宽任何硬门。
// M475：engine-bundle.mjs 集成确定性空白/注释压缩并默认开启（opt-out：
// minifyWhitespace: false，关闭时输出与 M464 前逐字节一致）。本文件依赖字节/
// 行数/降级计数的断言已逐项复核：45 模块、降级下限、1.7 MiB 顾问线、主包
// 3.8 MiB/4 MiB 探针门与 vm 导出断言均未放宽（压缩后实测更小）；补充默认
// 开启与增量字段断言；压缩器自身 token/AST/48 用例/vm 导出对拍与 fail-closed
// 见 wx-engine-minify.test.mjs。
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
  ENGINE_BUNDLE_PACKAGE_PATH,
  ENGINE_BUNDLE_SCHEMA_VERSION,
  bundleEngine,
} from '../../tools/wx-build/engine-bundle.mjs';
import {
  WX_BUILD_ENGINE_BUNDLE_PATH,
  WX_BUILD_KNOWN_GENERATED,
  WX_BUILD_MARKER_FILE,
  WxBuildError,
  buildWxPackage,
  parseBuildWxArgs,
  runCli,
  usageText,
  validateFontPath,
  validateWasmUrl,
} from '../../tools/wx-build/build-wx.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WASM_MAGIC = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';
// M472 预算口径（源 M460 §5；阈值真值见 tools/wx-package-gate/package-gate.mjs:9,20-29）：
// - engine bundle 顾问线 1.7 MiB：M460 §5.2 建议（1.5 MiB 提示/1.7 MiB 警告），
//   仅在本测试作 fail-closed 断言，不写入 package-gate（其阈值/D DEFAULT_* 未动）。
// - 主包预算 3.8 MiB 警戒 / 4 MiB 硬限：package-gate 的 mainHeadroomWarningBytes
//   与 limits.mainBytes；下文以真实 build-wx 探针包 gateActual.mainBytes 校验。
// - 3.5 MiB 主包早告警线（M460 §5.2）：探针 main 约 3.38 MB < 3,670,016 B，
//   已过 3.5 MiB 不应误报；当前仅作注释顾问线（非断言），package-gate 未新增该线。
const MiB = 1024 * 1024;
const ENGINE_BUNDLE_ADVISORY_BYTES = Math.floor(1.7 * MiB); // 1,782,579 B
const MAIN_PACKAGE_WARNING_BYTES = Math.floor(3.8 * MiB); // 3,984,588 B，与 package-gate 一致
const MAIN_PACKAGE_HARD_LIMIT_BYTES = 4 * MiB; // 4,194,304 B，与 package-gate 一致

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
  vm.runInContext(code, sandbox, { filename: 'shared/audit-engine.js' });
  return sandbox.module.exports;
}

function writeSemanticFixture(root) {
  writeFiles(root, {
    'engine/values.mjs': [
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
      "import def, { value as renamed, callCount, bump, method, add } from './values.mjs';",
      "import * as ns from './values.mjs';",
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
      'export const bigNeg = -9223372036854775808n;',
      'export const bigPos = 9223372036854775807n;',
      "export default { name: 'default-main' };",
      '',
    ].join('\n'),
  });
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
      "export const value = null;",
      '',
    ].join('\n'),
  });
}

function makeWasmPair(tmp) {
  const dir = path.join(tmp, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const layout = path.join(dir, 'audit_layout_kernel.wasm');
  const font = path.join(dir, 'audit_font_shaper.wasm');
  fs.writeFileSync(layout, WASM_MAGIC);
  fs.writeFileSync(font, Uint8Array.from([...WASM_MAGIC, 0x01]));
  return { layout, font };
}

let realBundleCache = null;
function getRealEngineBundle() {
  if (!realBundleCache) {
    realBundleCache = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  }
  return realBundleCache;
}

test('M425 bundle: synthetic module graph downgrades ??/?./catch/bigint, is deterministic, ES2018-clean and semantically equivalent in a vm sandbox', () => {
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
    assert.equal(first.downgrades.bigintLiteral, 2);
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

    // ES2019 optional catch binding / ES2020 BigInt literal 语法降级（语义保留）。
    assert.equal(ex.optionalCatch(), true);
    assert.equal(typeof ex.bigNeg, 'bigint');
    assert.equal(String(ex.bigNeg), '-9223372036854775808');
    assert.equal(String(ex.bigPos), '9223372036854775807');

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

test('M425 real engine bundle covers G3 down-level modules, parses as ES2018, passes wx source scan and loads with core exports in vm', () => {
  const bundle = getRealEngineBundle();
  assert.equal(bundle.schemaVersion, ENGINE_BUNDLE_SCHEMA_VERSION);
  assert.equal(bundle.targetEcmaVersion, 2018);
  assert.equal(bundle.entryRel, ENGINE_ENTRY_REL);
  // M464：M460 场景 A 移除 3 组 export-only 模块后默认闭包 49→45，精确锁定防回流。
  assert.equal(bundle.moduleCount, 45, `real engine closure must be 45 modules after M464 trim, got ${bundle.moduleCount}`);
  assert.equal(bundle.sha256, sha256(bundle.code));
  assert.equal(bundle.bytes, Buffer.byteLength(bundle.code, 'utf8'));
  // M475：默认输出已压缩空白/注释（minifyWhitespace: false 为未压缩 legacy 输出）；
  // 原有模块数/降级下限/1.7 MiB 顾问线/vm 导出断言均按压缩后输出复核，未放宽。
  assert.equal(bundle.minified, true, 'bundleEngine must minify whitespace by default (M475)');
  assert.equal(bundle.minify.profile, 'whitespace');
  assert.equal(bundle.minify.bytesBefore, bundle.unminifiedBytes);
  assert.equal(bundle.minify.bytesAfter, bundle.bytes);
  assert.match(bundle.unminifiedSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(bundle.unminifiedSha256, bundle.sha256, 'minified sha must differ from the unminified sha');
  assert.ok(
    bundle.bytes < bundle.unminifiedBytes,
    `minified bundle ${bundle.bytes} B must stay below its unminified ${bundle.unminifiedBytes} B form`,
  );
  assert.ok(bundle.minify.lineBreaksDropped > 0);
  // M472：engine bundle 自身口径——只对 M460 §5.2 的 1.7 MiB 顾问线断言（fail-closed，
  // 不放宽）；主包总字节预算在下方真实 build-wx 探针包上以 gateActual.mainBytes 校验，
  // 不再把 bundle 体积直接对 4/3.8 MiB 主包限断言（旧口径见 M460 §5.3）。
  assert.ok(
    bundle.bytes < ENGINE_BUNDLE_ADVISORY_BYTES,
    `real engine bundle ${bundle.bytes} B must stay under the M460 1.7 MiB (${ENGINE_BUNDLE_ADVISORY_BYTES} B) engine advisory line`,
  );

  // M423 G3：必须覆盖至少 8 个含 ?? 模块与 1 个含 ?. 模块。
  // M464：裁剪掉 l1-bridge、validate-bundle、air1-runtime-bridge 后，降级计数从
  // ??107/?.6/catch85（含 ?? 模块 11、含 ?. 模块 3）变为 ??97/?.4/catch67
  // （含 ?? 模块 8、含 ?. 模块 1）；下限同步为裁剪后实测值，ES2018 复解析与
  // 残留 token 零容忍门保持不变。
  assert.ok(bundle.downgrades.modulesWithNullishCoalescing >= 8, `modules with ?? = ${bundle.downgrades.modulesWithNullishCoalescing}`);
  assert.ok(bundle.downgrades.modulesWithOptionalChaining >= 1, `modules with ?. = ${bundle.downgrades.modulesWithOptionalChaining}`);
  assert.ok(bundle.downgrades.nullishCoalescing >= 97, `?? downgraded = ${bundle.downgrades.nullishCoalescing}`);
  assert.ok(bundle.downgrades.optionalChaining >= 4, `?. downgraded = ${bundle.downgrades.optionalChaining}`);
  assert.ok(bundle.downgrades.optionalCatchBinding > 0);
  assert.ok(bundle.downgrades.bigintLiteral >= 2);

  const byPath = new Map(bundle.modules.map((m) => [m.path, m]));
  for (const rel of [
    'src/ir-loader/build-sections.mjs',
    'src/ir/container.mjs',
    'src/ir-loader/format.mjs',
    'src/ir-loader/patch-codec.mjs',
    'src/ir-loader/load-template.mjs',
    'src/font-shaper-rs/index.mjs',
    'src/text-l1/advance-cache.mjs',
    'src/text-l1/pen-run.mjs',
  ]) {
    assert.ok(byPath.has(rel), `real engine closure must include ${rel}`);
  }
  // M464：仅因入口 re-export 被拉入的模块不得回到默认 bundle（测试仍可直接从 src/ 导入）。
  for (const rel of [
    'src/font-shaper-rs/l1-bridge.mjs',
    'src/font-shaper-rs/sfnt-info.mjs',
    'src/package-validator/validate-bundle.mjs',
    'src/runtime/air1-runtime-bridge.mjs',
  ]) {
    assert.ok(!byPath.has(rel), `M464: export-only module must stay out of the default engine closure: ${rel}`);
  }
  assert.ok(
    byPath.get('src/ir-loader/build-sections.mjs').downgrades.optionalChaining > 0,
    'src/ir-loader/build-sections.mjs must exercise ?. downgrade',
  );
  assert.ok(byPath.get('src/text-l1/pen-run.mjs').downgrades.nullishCoalescing > 0);
  assert.ok(byPath.get('src/font-shaper-rs/index.mjs').downgrades.nullishCoalescing > 0);

  assertEs2018Clean(bundle.code, 'real engine bundle');
  assert.deepEqual(scanSourceText(bundle.code, 'shared/audit-engine.js'), [], 'real engine bundle must satisfy wx-ir-audit source rules');

  const exportsObj = loadBundleInVm(bundle.code);
  for (const name of [
    'createAuditKernelSessionSync',
    'validateAuditWasmExports',
    'loadFontShaper',
    'openContainer',
    'penRun',
    'kernel',
    'fontShaper',
    'bootWxAuditEngine',
    'bootAuditEngine',
    'createWxAuditEngineBoot',
    'withMountTiming',
    'wrapMount',
    'createWxMountPipeline',
    'mountPipeline',
    'mountRenderer',
    'mountTiming',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(exportsObj, name), `bundle export missing: ${name}`);
  }
  assert.equal(typeof exportsObj.createAuditKernelSessionSync, 'function');
  assert.equal(typeof exportsObj.loadFontShaper, 'function');
  assert.equal(typeof exportsObj.openContainer, 'function');
  assert.equal(typeof exportsObj.bootWxAuditEngine, 'function');
  assert.equal(typeof exportsObj.bootAuditEngine, 'function');
  assert.equal(typeof exportsObj.createWxAuditEngineBoot, 'function');
  assert.equal(typeof exportsObj.withMountTiming, 'function');
  assert.equal(typeof exportsObj.wrapMount, 'function');
  assert.equal(typeof exportsObj.createWxMountPipeline, 'function');
  assert.equal(
    exportsObj.mountPipeline.createWxMountPipeline,
    exportsObj.createWxMountPipeline,
    'mountPipeline namespace must expose the runtime pipeline factory',
  );
  // M464：3 组 export-only 模块的命名空间与具名导出不得回流默认引擎 bundle。
  for (const name of [
    'fontShaperBridge',
    'FontShaperBridgeError',
    'buildTextBundleFromShaper',
    'createFontMetricsResolver',
    'createFontShaperAdvanceProvider',
    'createFontShaperGlyphProvider',
    'measureRun',
    'validator',
    'PackageValidationError',
    'sha256Hex',
    'validateAir1Bytes',
    'validatePackageBundle',
    'runtimeBridge',
    'AIR1_BRIDGE_VERSION',
    'adaptAir1TemplateForRuntime',
    'buildRuntimeTemplatesFromAir1',
    'materializeRuntimeStateOps',
  ]) {
    assert.ok(
      !Object.prototype.hasOwnProperty.call(exportsObj, name),
      `M464: export-only symbol must not be in the default bundle: ${name}`,
    );
  }
  assert.equal(exportsObj.fontShaper.default, exportsObj.loadFontShaper, 'inner default exports must survive ESM->CJS rewrite');
  const container = exportsObj.openContainer(buildMinimalAir1BytesForTest());
  assert.equal(container.magic, 'AIR1');
});

test('M425 build: dual wasm + engine bundle land in the main package, pass the fail-level gate, and subpackage/launcher wire them', () => {
  withTempDir('audit-wx-build-engine-', (tmp) => {
    writeSimpleEngine(tmp);
    const { layout, font } = makeWasmPair(tmp);
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/dual',
      wasmSources: [layout, font],
      engineEntry: path.join(tmp, 'engine', 'main.mjs'),
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.gate.exitCode, 0);
    const outDir = built.outDir;

    assert.deepEqual(built.buildInfo.assets.map((a) => a.kind), ['wasm', 'wasm']);
    assert.deepEqual(built.buildInfo.assets.map((a) => a.dest), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
    assert.ok(fs.existsSync(path.join(outDir, 'audit_layout_kernel.wasm')));
    assert.ok(fs.existsSync(path.join(outDir, 'audit_font_shaper.wasm')));
    const engineAbs = path.join(outDir, 'shared', 'audit-engine.js');
    assert.ok(fs.existsSync(engineAbs), 'shared/audit-engine.js must be written in the main package');
    assert.equal(WX_BUILD_ENGINE_BUNDLE_PATH, 'shared/audit-engine.js');
    assert.equal(ENGINE_BUNDLE_PACKAGE_PATH, 'shared/audit-engine.js');
    assert.ok(WX_BUILD_KNOWN_GENERATED.includes('shared/audit-engine.js'));
    assert.equal(built.buildInfo.engineBundle.dest, 'shared/audit-engine.js');
    const engineCode = fs.readFileSync(engineAbs, 'utf8');
    const recomputed = bundleEngine({ cwd: tmp, entry: path.join(tmp, 'engine', 'main.mjs') });
    assert.equal(recomputed.minified, true, 'M475: build-wx engine bundle path uses the default-on minifier');
    assert.equal(engineCode, recomputed.code, 'written bundle must equal the deterministic bundler output');
    assert.equal(built.buildInfo.engineBundle.sha256, recomputed.sha256);
    assert.equal(built.buildInfo.engineBundle.bytes, Buffer.byteLength(engineCode, 'utf8'));
    assert.equal(built.buildInfo.engineBundle.sha256, sha256(engineCode));
    assert.ok(built.buildInfo.files.includes('shared/audit-engine.js'));
    assert.ok(built.buildInfo.files.includes('audit_layout_kernel.wasm'));
    assert.ok(built.buildInfo.files.includes('audit_font_shaper.wasm'));
    assert.ok(
      built.gate.actual.mainBytes >= engineCode.length + WASM_MAGIC.byteLength + WASM_MAGIC.byteLength + 1,
      'gate mainBytes must account for shared bundle + both root wasm files',
    );
    assertEs2018Clean(engineCode, 'built shared/audit-engine.js');

    // 分包薄工厂：bundle 存在时在工厂内惰性 require 主包共享引擎并返回。
    const subSrc = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    assert.ok(subSrc.includes("require('../../shared/audit-engine.js')"));
    const requested = [];
    const fakeEngine = { marker: 'shared-engine' };
    const subSandbox = {
      module: { exports: {} },
      exports: {},
      require(id) { requested.push(id); return fakeEngine; },
    };
    vm.createContext(subSandbox);
    vm.runInContext(subSrc, subSandbox);
    assert.deepEqual(requested, [], 'engine require must stay lazy inside the factory');
    const started = subSandbox.module.exports();
    assert.deepEqual(requested, ['../../shared/audit-engine.js']);
    assert.equal(started.gameId, 'audit-smoke');
    assert.equal(started.engine, fakeEngine);

    // 启动器：两份 wasm 都按主包根路径逐份 instantiate 并打印探针行。
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const air1 = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const logs = [];
    const instCalls = [];
    const launcherSandbox = {
      console: { log: (m) => logs.push(String(m)), error: (m) => logs.push(`ERR ${String(m)}`) },
      module: { exports: {} },
      exports: {},
      wx: {
        loadSubpackage(opts) { if (opts && typeof opts.success === 'function') opts.success({}); },
        getFileSystemManager() {
          return {
            readFileSync(p) {
              if (p === 'games/audit-smoke/package.bin') return new Uint8Array(air1);
              throw new Error(`no such file ${p}`);
            },
          };
        },
        loadFont: () => null,
        createCanvas: () => ({ getContext: () => null }),
      },
      WXWebAssembly: {
        instantiate(p, imports) {
          instCalls.push([p, imports]);
          return { instance: { exports: { id: p } } };
        },
      },
    };
    vm.createContext(launcherSandbox);
    assert.doesNotThrow(() => vm.runInContext(launcherSrc, launcherSandbox));
    assert.deepEqual(instCalls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
    assert.ok(logs.some((l) => l.includes('probe wasm instantiate ok: audit_layout_kernel.wasm exports=id')));
    assert.ok(logs.some((l) => l.includes('probe wasm instantiate ok: audit_font_shaper.wasm exports=id')));
  });
});

test('M425 CLI/parse: repeatable --wasm + --wasm-out pairing and --engine-entry/--engine-bundle aliases; usage documents M288 compatibility', () => {
  withTempDir('audit-wx-build-cli-engine-', (tmp) => {
    writeSimpleEngine(tmp);
    const { layout, font } = makeWasmPair(tmp);
    const single = parseBuildWxArgs(['--synthetic', '--wasm', 'h.wasm', '--wasm-out', 'k.wasm.br']);
    assert.equal(single.wasmSource, 'h.wasm', 'M288 single --wasm fields stay strings');
    assert.equal(single.wasmUrl, 'k.wasm.br');
    const dual = parseBuildWxArgs([
      '--synthetic',
      '--wasm', layout,
      '--wasm', font,
      '--wasm-out', 'native/layout.wasm',
      '--wasm-out', 'native/font.wasm',
      '--engine-entry', 'engine/main.mjs',
    ]);
    assert.deepEqual(dual.wasmSources, [layout, font]);
    assert.deepEqual(dual.wasmUrls, ['native/layout.wasm', 'native/font.wasm']);
    assert.equal(dual.engineEntry, 'engine/main.mjs');
    assert.equal(dual.engineBundle, false);
    assert.equal(parseBuildWxArgs(['--engine-bundle']).engineBundle, true);
    assert.equal(parseBuildWxArgs(['--engine-bundle=engine/main.mjs']).engineBundle, 'engine/main.mjs');
    assert.throws(() => parseBuildWxArgs(['--wasm', 'a.wasm', '--wasm', 'b.wasm', '--wasm-out', 'only.wasm']), /once per --wasm/);
    assert.throws(() => parseBuildWxArgs(['--engine-entry', 'a.mjs', '--engine-bundle']), /only one of --engine-entry and --engine-bundle/);
    assert.throws(() => parseBuildWxArgs(['--engine-entry', 'a.mjs', '--engine-entry', 'b.mjs']), /only once/);

    const usage = usageText();
    assert.ok(usage.includes('--wasm may be REPEATED'), 'usage must document repeatable --wasm');
    assert.ok(usage.includes('single --wasm keeps the M288 semantics'));
    assert.ok(usage.includes('shared/audit-engine.js'));
    assert.ok(usage.includes('--engine-entry'));
    assert.ok(usage.includes('shared/**'));

    const chunks = [];
    const streams = {
      stdout: { write: (s) => chunks.push(String(s)) },
      stderr: { write: (s) => chunks.push(String(s)) },
    };
    const code = runCli([
      '--synthetic', '--game', 'audit-smoke', '--out', 'out/cli-dual',
      '--wasm', layout, '--wasm', font,
      '--engine-entry', 'engine/main.mjs',
    ], { ...streams, cwd: tmp });
    assert.equal(code, 0, chunks.join(''));
    const joined = chunks.join('');
    assert.match(joined, /engine bundle: shared\/audit-engine\.js \d+ B sha256=[0-9a-f]{64} modules=\d+/);
    assert.match(joined, /PASS/);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'shared', 'audit-engine.js')));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit_layout_kernel.wasm')));
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'cli-dual', 'audit_font_shaper.wasm')));

    // CLI 用法错误 exit 2；缺失引擎入口 fail-closed exit 1 且不创建输出目录。
    assert.equal(runCli(['--synthetic', '--engine-entry', 'a.mjs', '--engine-bundle'], { ...streams, cwd: tmp }), 2);
    assert.equal(runCli(['--synthetic', '--wasm', layout, '--wasm', font, '--wasm-out', 'one.wasm'], { ...streams, cwd: tmp }), 2);
    const missingOut = path.join(tmp, 'out', 'missing-engine');
    const missingCode = runCli(['--synthetic', '--game', 'audit-smoke', '--out', 'out/missing-engine', '--engine-entry', 'engine/nope.mjs'], { ...streams, cwd: tmp });
    assert.equal(missingCode, 1);
    assert.equal(fs.existsSync(missingOut), false, 'missing engine entry must not create partial output');
    assert.ok(chunks.join('').includes('WX_BUILD_ENGINE_ENTRY_NOT_FOUND'));
  });
});

test('M425 guards/fail-closed: shared/** reserved, wasm pairing/dupes rejected, missing/bad engine sources rejected in plan before cleaning old artifacts', () => {
  withTempDir('audit-wx-build-engine-guard-', (tmp) => {
    writeSimpleEngine(tmp);
    const { layout, font } = makeWasmPair(tmp);
    const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

    assert.throws(() => validateWasmUrl('shared/audit-engine.js'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('shared/kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('SHARED/kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateWasmUrl('shared/../kernel.wasm'), isCode('WX_BUILD_INVALID_WASM_URL'));
    assert.throws(() => validateFontPath('shared/audit-engine.js'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('shared/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('shared'), isCode('WX_BUILD_INVALID_FONT_PATH'));
    assert.throws(() => validateFontPath('SHARED/ui.ttf'), isCode('WX_BUILD_INVALID_FONT_PATH'));

    const outRel = 'out/keep';
    const outAbs = path.join(tmp, outRel);
    const baseline = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: outRel,
      wasmSources: [layout, font],
      engineEntry: 'engine/main.mjs',
    });
    assert.equal(baseline.gate.pass, true);
    const snapshot = new Map();
    for (const rel of ['game.js', 'game.json', 'project.config.json', WX_BUILD_MARKER_FILE, 'games/audit-smoke/package.bin', 'shared/audit-engine.js', 'audit_layout_kernel.wasm', 'audit_font_shaper.wasm']) {
      snapshot.set(rel, fs.readFileSync(path.join(outAbs, rel)));
    }
    const assertUnchanged = (label) => {
      for (const [rel, bytes] of snapshot.entries()) {
        assert.deepEqual(fs.readFileSync(path.join(outAbs, rel)), bytes, `${rel} changed after rejected ${label}`);
      }
    };

    // 负例夹具：缺失相对导入 / 非相对导入（node:）/ 动态 import / class field / 语法错误。
    writeFiles(tmp, {
      'bad/missing-import.mjs': "import { x } from './nope.mjs';\nexport const y = x;\n",
      'bad/bare-import.mjs': "import fs from 'node:fs';\nexport default fs;\n",
      'bad/dynamic-import.mjs': "export function load() { return import('./x.mjs'); }\n",
      'bad/class-field.mjs': 'export class Box { field = 1; }\n',
      'bad/syntax-error.mjs': 'export const = ;\n',
    });

    const dupDir = path.join(tmp, 'assets2');
    fs.mkdirSync(dupDir, { recursive: true });
    const dupLayout = path.join(dupDir, 'audit_layout_kernel.wasm');
    fs.writeFileSync(dupLayout, Uint8Array.from([...WASM_MAGIC, 0x02]));

    const cases = [
      [{ wasmSources: [layout], wasmUrls: ['shared/kernel.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmSources: [layout], wasmUrls: ['shared/audit-engine.js'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmUrl: 'shared/kernel.wasm' }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ fontSource: font, fontPath: 'shared/audit-engine.js' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: 'shared/ui.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ wasmSources: [layout, font], wasmUrls: ['only-one.wasm'] }, 'WX_BUILD_INVALID_WASM_URL'],
      [{ wasmSources: [layout, dupLayout] }, 'WX_BUILD_INVALID_ASSET_DEST'],
      [{ wasmSources: [layout], wasmUrls: ['asset.wasm'], fontSource: font, fontPath: 'asset.wasm' }, 'WX_BUILD_INVALID_ASSET_DEST'],
      [{ wasmSources: [path.join(tmp, 'assets', 'missing.wasm')] }, 'WX_BUILD_ASSET_NOT_FOUND'],
      [{ engineEntry: 'engine/nope.mjs' }, 'WX_BUILD_ENGINE_ENTRY_NOT_FOUND'],
      [{ engineEntry: 'bad/missing-import.mjs' }, 'WX_BUILD_ENGINE_MODULE_NOT_FOUND'],
      [{ engineEntry: 'bad/bare-import.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT'],
      [{ engineEntry: 'bad/dynamic-import.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'],
      [{ engineEntry: 'bad/class-field.mjs' }, 'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX'],
      [{ engineEntry: 'bad/syntax-error.mjs' }, 'WX_BUILD_ENGINE_PARSE_ERROR'],
      [{ engineEntry: '' }, 'WX_BUILD_INVALID_ENGINE_ENTRY'],
      [{ engineEntry: 'engine/main.mjs', engineBundle: true }, 'WX_BUILD_INVALID_ENGINE_ENTRY'],
    ];
    for (const [extra, code] of cases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `expected ${code} for ${JSON.stringify(extra)}`,
      );
      assertUnchanged(code);
    }

    // 全新目录的缺失引擎入口同样不留下任何半成品。
    assert.throws(
      () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/fresh-bad', engineEntry: 'engine/nope.mjs' }),
      isCode('WX_BUILD_ENGINE_ENTRY_NOT_FOUND'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'fresh-bad')), false);
  });
});

test('M425 --force/marker: engine bundle respects unmarked-dir guard, preserves unknown files, and marked rebuild removes stale shared bundle', () => {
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
    assert.equal(fs.existsSync(path.join(outAbs, 'shared', 'audit-engine.js')), false, 'refused non-empty dir must not receive engine bundle');
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');

    const forced = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, engineEntry: 'engine/main.mjs', force: true });
    assert.equal(forced.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, WX_BUILD_MARKER_FILE)));
    assert.ok(fs.existsSync(path.join(outAbs, 'shared', 'audit-engine.js')));
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
    const firstEngine = fs.readFileSync(path.join(outAbs, 'shared', 'audit-engine.js'), 'utf8');
    const marker = fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8');

    // 已标记目录重建且不再带引擎 bundle：旧 shared/audit-engine.js 作为已知生成项清除，
    // 未知文件保留，分包 game.js 回到无 require 的 M288 形态。
    const noEngine = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'second-game', outDir: outRel });
    assert.equal(noEngine.gate.pass, true);
    assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke')), false);
    assert.equal(fs.existsSync(path.join(outAbs, 'shared', 'audit-engine.js')), false, 'stale engine bundle must be cleared on rebuild');
    assert.equal(noEngine.buildInfo.engineBundle, undefined);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
    assert.equal(fs.readFileSync(path.join(outAbs, WX_BUILD_MARKER_FILE), 'utf8'), marker);
    const subSrc = fs.readFileSync(path.join(outAbs, 'games', 'second-game', 'game.js'), 'utf8');
    assert.ok(!subSrc.includes('shared/audit-engine.js'), 'subpackage must not require engine bundle when none was built');

    // 再次带 bundle 重建（标记目录直接放行，不要求 --force），新 bundle 重新写入。
    const again = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, engineEntry: 'engine/main.mjs' });
    assert.equal(again.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, 'shared', 'audit-engine.js')));
    assert.equal(fs.readFileSync(path.join(outAbs, 'shared', 'audit-engine.js'), 'utf8'), firstEngine);
    assert.equal(fs.readFileSync(path.join(outAbs, 'user-data.txt'), 'utf8'), 'do-not-delete');
  });
});

test('M425 package gate: an engine bundle pushing the main package over 4 MiB fails the existing gate with a non-zero exit code', () => {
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
    assert.equal(code, 1, output);
    assert.match(output, /package gate: FAIL/);
    assert.match(output, /FAIL \[MAIN_PACKAGE_OVER_LIMIT\]/);
    assert.ok(fs.existsSync(path.join(tmp, 'out', 'big-engine', 'shared', 'audit-engine.js')), 'gate runs after writing the bundle');
  });
});

test('M472 budget scope: real build-wx probe package mainBytes stays under 3.8 MiB warning / 4 MiB hard limit while engine bundle carries its own 1.7 MiB advisory', () => {
  // M460 §5.3：预算对象是主包总字节（engine + 双 wasm + 字体 + launcher），
  // 不是 engine bundle 单文件。这里在临时目录以与 M460 CLI 探针同口径
  // （--synthetic + 双 wasm 正式产物 + 1,045,956 B arial.ttf 探针字体 +
  // --engine-bundle 默认入口）真实构建探针包，只读不写 out/、不依赖模拟器。
  withTempDir('audit-wx-budget-probe-', (tmp) => {
    const layoutWasm = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
    const fontWasm = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
    const probeFont = path.join(tmp, 'arial.ttf');
    // 探针字体只决定合成主包的固定余量口径（与 M460 一致）；字节内容无关，只占尺寸。
    fs.writeFileSync(probeFont, Buffer.alloc(1045956));
    const outDir = path.join(tmp, 'out', 'budget-probe');
    const built = buildWxPackage({
      cwd: AUDIT_ROOT,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir,
      wasmSources: [layoutWasm, fontWasm],
      fontSource: probeFont,
      engineEntry: ENGINE_ENTRY_REL,
    });
    assert.equal(built.gate.pass, true, `probe package gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.gate.exitCode, 0);

    // 主包总字节口径：3.8 MiB 警戒（package-gate warningThresholds）与 4 MiB 硬限
    // （limits.mainBytes）分开断言；同时与 gate 报告的阈值真值交叉核对相等。
    assert.equal(built.gate.limits.mainBytes, MAIN_PACKAGE_HARD_LIMIT_BYTES, 'package-gate 4 MiB hard limit must stay unchanged');
    assert.equal(built.gate.warningThresholds.mainHeadroomWarningBytes, MAIN_PACKAGE_WARNING_BYTES, 'package-gate 3.8 MiB warning line must stay unchanged');
    const mainBytes = built.gate.actual.mainBytes;
    assert.equal(built.buildInfo.gateActual.mainBytes, mainBytes, 'buildInfo.gateActual must carry the same mainBytes as the gate result');
    assert.ok(
      mainBytes < MAIN_PACKAGE_WARNING_BYTES,
      `probe main package ${mainBytes} B must stay under the 3.8 MiB (${MAIN_PACKAGE_WARNING_BYTES} B) warning line`,
    );
    assert.ok(
      mainBytes < MAIN_PACKAGE_HARD_LIMIT_BYTES,
      `probe main package ${mainBytes} B must stay under the 4 MiB (${MAIN_PACKAGE_HARD_LIMIT_BYTES} B) hard limit`,
    );
    assert.deepEqual(built.gate.warnings, [], 'probe main package must not trip the 3.8 MiB headroom warning');

    // engine bundle 文件口径：与直算 bundleEngine 逐字节一致，且只对 1.7 MiB 顾问线断言。
    const engineFileBytes = fs.statSync(path.join(outDir, 'shared', 'audit-engine.js')).size;
    assert.equal(getRealEngineBundle().minified, true, 'M475: default engine bundle used by build-wx is whitespace-minified');
    assert.equal(engineFileBytes, built.buildInfo.engineBundle.bytes, 'written engine bundle must match buildInfo.engineBundle.bytes');
    assert.equal(engineFileBytes, getRealEngineBundle().bytes, 'probe engine bundle must equal the directly bundled engine');
    assert.ok(
      engineFileBytes < ENGINE_BUNDLE_ADVISORY_BYTES,
      `engine bundle ${engineFileBytes} B must stay under the M460 1.7 MiB (${ENGINE_BUNDLE_ADVISORY_BYTES} B) advisory line`,
    );
    // 3.5 MiB 早告警顾问线（M460 §5.2，3,670,016 B）：当前 probe main 约 3.38 MB，
    // 低于该线，故仅作注释顾问线、不设为断言（package-gate 未新增该线，本任务不改其代码）。
  });
});
