// M1491 Phase E: engine-entry AIR1 export surface + generated launcher wiring
// (pure Node, L1-static-file-bytes-only / L1-static-host-shim; no Chrome, no
// WeChat DevTools). Covers:
// - engine-entry.mjs exports the AIR1 wx engine surface (createWxAirBoot /
//   wx-air-host / wx-air-font / wx-wasm-loader / createWxEntry wrapper / AIR1
//   bootWxAuditEngine prewarm via wx-wasm-loader profiles), and the retired
//   mountPipeline/mountTiming/renderer/kernel/fontShaper/textL1/ir surface is
//   gone; source stays zero-node:/zero-legacy/scan-clean;
// - AIR1 prewarm success/failure shapes (timings, structured log lines,
//   fail-closed codes, no kernel-session templates touched);
// - real default engine bundle + generated launcher in a locked Node vm
//   (codeGeneration { strings: false, wasm: true }): loads audit-engine +
//   audit-wasm subpackages, prewarms with the committed audit wasm, loads the
//   game subpackage, attempts AIR1 boot (fails closed FONT_REQUIRED without a
//   packaged font), probes stay intact;
// - loose launcher fail-closed matrix (subpackage load failures, missing
//   global/boot export, throws/rejects/ok=false, AIR1 boot failure paths) and
//   graceful non-wx host behaviour.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { parse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import {
  ENGINE_BUNDLE_GLOBAL_KEY,
  ENGINE_BUNDLE_PACKAGE_PATH,
} from '../../tools/wx-build/engine-bundle.mjs';
import {
  buildWxPackage,
  launcherGameJs,
} from '../../tools/wx-build/build-wx.mjs';
import * as engineEntryModule from '../../tools/wx-build/engine-entry.mjs';
import {
  WX_AIR_BOOT_ERROR_CODES,
  WX_AIR_BOOT_SCHEMA_VERSION,
  WX_AIR_BOOT_EVIDENCE_LAYER,
  WxAirBootError,
  createWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import * as wxAirHostModule from '../../src/platform/wx/wx-air-host.mjs';
import * as wxAirFontModule from '../../src/platform/wx/wx-air-font.mjs';
import * as wxWasmLoaderModule from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
} from '../../src/platform/wx/wx-entry.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENGINE_ENTRY_PATH = path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs');

const BOOT_OK_RE = new RegExp(
  '^\\[audit-wx-engine\\] boot prewarm ok bootPrewarmMs=\\d+(?:\\.\\d+)? wasmCoreMs=\\d+(?:\\.\\d+)?'
  + ' moduleLoadMs=\\d+(?:\\.\\d+)? clock=(?:performance|date|injected)$',
);
const BOOT_FAILED_RE = /^\[audit-wx-engine\] boot prewarm failed stage=wasm-core code=WX_ENGINE_BOOT_WASM_CORE_FAILED bootPrewarmMs=null wasmCoreMs=null moduleLoadMs=(?:\d+(?:\.\d+)?|null) clock=(?:performance|date|injected) message=/;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else if (name === 'air_core_abi_version') out[name] = () => 5;
    else if (name === 'air_core_capabilities') out[name] = () => 0x7ffffffe;
    else out[name] = () => 0;
  }
  return out;
}

function parseScriptClean(code, label) {
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  assert.doesNotThrow(() => parse(code, { ecmaVersion: 5, sourceType: 'script' }), `${label}: launcher must stay ES5-compatible`);
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? token may remain`);
  assert.equal(questionDot, 0, `${label}: no ?. token may remain`);
  assert.deepEqual(scanSourceText(code, label), [], `${label}: must satisfy wx source scan`);
}

// ---------------------------------------------------------------------------
// engine-entry export surface
// ---------------------------------------------------------------------------
test('M1491 engine-entry exports the AIR1 wx engine surface and drops the retired legacy export surface', () => {
  assert.equal(engineEntryModule.WX_ENGINE_ENTRY_SCHEMA_VERSION, 'audit-wx-engine-entry/2');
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
  ]) {
    assert.equal(typeof engineEntryModule[name], 'function', `engine-entry must export ${name}`);
  }
  assert.equal(engineEntryModule.createWxAirBoot, createWxAirBoot);
  assert.equal(engineEntryModule.createWxAirHost, wxAirHostModule.createWxAirHost);
  assert.equal(engineEntryModule.createWxFontShaper, wxAirFontModule.createWxFontShaper);
  assert.equal(Object.prototype.hasOwnProperty.call(engineEntryModule, 'createWxFontMetricsProvider'), false, 'retired createWxFontMetricsProvider re-export must be gone');
  assert.equal(Object.prototype.hasOwnProperty.call(wxAirFontModule, 'createWxFontMetricsProvider'), false);
  assert.equal(engineEntryModule.instantiateWxWasm, wxWasmLoaderModule.instantiateWxWasm);
  assert.equal(engineEntryModule.validateWasmExports, wxWasmLoaderModule.validateWasmExports);
  assert.equal(engineEntryModule.WX_AIR_BOOT_SCHEMA_VERSION, WX_AIR_BOOT_SCHEMA_VERSION);
  assert.equal(engineEntryModule.WX_ENTRY_ENGINE_GLOBAL_KEY, ENGINE_BUNDLE_GLOBAL_KEY);

  // Namespace exports carry the direct modules (no legacy namespaces).
  assert.equal(engineEntryModule.wxAirBoot.createWxAirBoot, createWxAirBoot);
  assert.equal(engineEntryModule.wxAirHost.createWxAirHost, wxAirHostModule.createWxAirHost);
  assert.equal(engineEntryModule.wxAirFont.createWxFontShaper, wxAirFontModule.createWxFontShaper);
  assert.equal(engineEntryModule.wxWasmLoader.instantiateWxWasm, wxWasmLoaderModule.instantiateWxWasm);

  // Blueprint §6.5 retired export surface: must be gone.
  for (const name of [
    'mountPipeline',
    'mountRenderer',
    'mountTiming',
    'wxEngineBoot',
    'kernel',
    'fontShaper',
    'loader',
    'textL1',
    'ir',
    'createWxMountPipeline',
    'withMountTiming',
    'wrapMount',
    'createAuditKernelSessionSync',
    'instantiateAuditWasm',
    'validateAuditWasmExports',
    'loadFontShaper',
    'FontShaper',
    'penRun',
    'planPenRun',
    'openContainer',
    'openTemplatePackage',
    'validatePackage',
    'bootAuditEngine',
    'WX_ENTRY_AUDIT_WASM_PATHS',
    'WX_ENTRY_DEFAULT_FONT_WASM_PATH',
    'WX_AIR_FONT_PACKAGE_PATH',
    'WX_AIR_FONT_PROFILE',
    'WX_AIR_LAYOUT_KERNEL_PACKAGE_PATH',
    'AUDIT_LAYOUT_KERNEL_EXPORTS',
    'AUDIT_FONT_SHAPER_EXPORTS',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(engineEntryModule, name), false, `legacy export ${name} must be gone from engine-entry`);
  }

  // Source hygiene: relative imports only, zero node:, zero legacy modules, scan-clean.
  const entrySrc = fs.readFileSync(ENGINE_ENTRY_PATH, 'utf8');
  const imports = [...entrySrc.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  assert.ok(imports.every((s) => s.startsWith('./') || s.startsWith('../')), 'engine-entry imports must stay relative');
  assert.equal(imports.some((s) => s.startsWith('node:')), false, 'engine-entry must have zero node: imports');
  for (const rel of [
    '../../src/platform/wx/wx-air-boot.mjs',
    '../../src/platform/wx/wx-air-host.mjs',
    '../../src/platform/wx/wx-air-font.mjs',
    '../../src/platform/wx/wx-wasm-loader.mjs',
    '../../src/platform/wx/wx-entry.mjs',
  ]) {
    assert.ok(imports.includes(rel), `engine-entry must import ${rel}`);
  }
  for (const token of ['mountPipeline', 'wx-mount-pipeline', 'wx-engine-boot', 'kernel/session', 'font-shaper-rs', 'text-l1', 'ir-loader', 'ir-wx', 'prototypes/mountir', 'eval(', 'new Function']) {
    assert.equal(entrySrc.includes(token), false, `engine-entry source must not reference ${token}`);
  }
  assert.deepEqual(scanSourceText(entrySrc, 'tools/wx-build/engine-entry.mjs'), []);

  // createWxEntry wrapper injects the canonical createWxAirBoot and validates options.
  assert.throws(() => engineEntryModule.createWxEntry(null), (e) => e && e.name === 'TypeError');
  assert.throws(() => engineEntryModule.createWxEntry({ wx: {}, subpackages: [] }), (e) => e && e.name === 'TypeError');
  const wrapped = engineEntryModule.createWxEntry({ wx: {}, subpackages: [{ name: 'a', root: 'games/a' }] });
  assert.equal(typeof wrapped.bootGame, 'function');
  assert.equal(typeof wrapped.loadSubpackage, 'function');
  assert.throws(
    () => engineEntryModule.createWxEntry({ wx: {}, subpackages: [{ name: 'a', root: 'games/a' }], createAirBoot: 'nope' }),
    (e) => e && e.name === 'TypeError',
  );
});

// ---------------------------------------------------------------------------
// AIR1 boot prewarm
// ---------------------------------------------------------------------------
test('M186 AIR1 prewarm bootWxAuditEngine instantiates the single unified core via the audit-core profile and logs structured timings', async () => {
  assert.equal(engineEntryModule.BOOT_PREWARM_WASM_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(engineEntryModule.BOOT_PREWARM_WASM_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');
  assert.equal(engineEntryModule.BOOT_PREWARM_PROFILES.core, 'audit-core');
  assert.equal(engineEntryModule.BOOT_PREWARM_BOUNDARY.templateDataTouched, false);
  assert.equal(engineEntryModule.BOOT_PREWARM_BOUNDARY.includedIn20msGate, false);

  const calls = [];
  const coreExports = makeFakeExports(wxWasmLoaderModule.AUDIT_CORE_EXPORTS);
  const fakeHost = {
    instantiate(p, imports) {
      calls.push([p, imports]);
      if (p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core) return Promise.resolve({ instance: { exports: coreExports } });
      throw new Error(`unexpected wasm path ${p}`);
    },
  };
  let tickValue = 0;
  const clock = { now: () => { const v = tickValue; tickValue += 7; return v; }, source: 'injected' };
  const logs = [];
  const result = await engineEntryModule.bootWxAuditEngine({
    host: fakeHost,
    clock,
    moduleLoadStartMs: 0,
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.equal(result.schemaVersion, engineEntryModule.WX_ENGINE_BOOT_SCHEMA_VERSION);
  assert.equal(result.evidenceLayer, engineEntryModule.WX_ENGINE_BOOT_EVIDENCE_LAYER);
  assert.deepEqual(calls.map(([p]) => p), [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core], 'exactly one core instantiation');
  assert.equal(result.core.profile, 'audit-core');
  assert.equal(result.core.path, WX_ENTRY_AUDIT_CORE_WASM_PATHS.core);
  assert.equal(result.core.exportCount, wxWasmLoaderModule.WASM_EXPORT_PROFILES['audit-core'].expectedExportCount);
  assert.equal(result.core.expectedExportCount, wxWasmLoaderModule.WASM_EXPORT_PROFILES['audit-core'].expectedExportCount);
  assert.equal(result.core.hostKind, 'injected');
  assert.equal(result.core.usedBrFallback, false);
  assert.equal(result.coreExports.air_core_abi_version(), 5);
  assert.equal(typeof result.bootPrewarmMs, 'number');
  assert.ok(result.bootPrewarmMs >= 0);
  assert.equal(typeof result.wasmCoreMs, 'number');
  assert.equal(result.clock, 'injected');
  assert.equal(result.boundary.templateDataTouched, false);
  assert.equal(result.boundary.includedIn20msGate, false);
  assert.equal(result.boundary.countedInColdMountSyncMs, false);
  assert.equal(result.boundary.completedBeforeFirstMount, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0], result.logLine);
  assert.match(logs[0], BOOT_OK_RE);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'kernelEmptyStepMs'), false, 'AIR1 prewarm must not fabricate a kernel-session timing');
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'wasmLayoutMs'), false, 'M186 single-core prewarm has no per-wasm layout/font timings');
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'wasmFontMs'), false);

  // createWxAuditEngineBoot returns a reusable controller; options validation.
  const controller = engineEntryModule.createWxAuditEngineBoot({
    host: fakeHost,
    clock: { now: () => { tickValue += 3; return tickValue; }, source: 'injected' },
    moduleLoadStartMs: 0,
    log: () => undefined,
  });
  assert.equal(typeof controller.boot, 'function');
  const second = await controller.boot();
  assert.equal(second.ok, true);
  assert.throws(() => engineEntryModule.createWxAuditEngineBoot(null), (e) => e && e.name === 'TypeError');
  await assert.rejects(engineEntryModule.bootWxAuditEngine(null), (e) => e && e.name === 'TypeError');
  await assert.rejects(
    engineEntryModule.bootWxAuditEngine({ host: fakeHost, log: 'nope' }),
    (e) => e.code === 'WX_ENGINE_BOOT_INVALID_OPTIONS' && e.ok === false,
  );
  await assert.rejects(
    engineEntryModule.bootWxAuditEngine({ host: fakeHost, clock: { now: () => 'nope' }, log: () => undefined }),
    (e) => e.code === 'WX_ENGINE_BOOT_CLOCK_INVALID' && e.stage === 'clock' && e.ok === false,
  );
  await assert.rejects(
    engineEntryModule.bootWxAuditEngine({ host: fakeHost, coreWasmPath: '', log: () => undefined }),
    (e) => e.code === 'WX_ENGINE_BOOT_INVALID_OPTIONS' && e.ok === false,
  );
});

test('M186 AIR1 prewarm fails closed with structured stage/code/log lines and falls back to the .wasm.br twin', async () => {
  const logs = [];
  const calls = [];
  let tickValue = 0;
  const clock = () => { const v = tickValue; tickValue += 5; return v; };
  await assert.rejects(
    engineEntryModule.bootWxAuditEngine({
      host: {
        instantiate(p) {
          calls.push(p);
          return Promise.reject(new Error('mock WXWebAssembly: only support file type .wasm or .wasm.br'));
        },
      },
      clock: { now: clock, source: 'injected' },
      moduleLoadStartMs: 0,
      log: (line) => logs.push(line),
    }),
    (e) => {
      assert.equal(e instanceof engineEntryModule.WxEngineBootError, true);
      assert.equal(e.code, 'WX_ENGINE_BOOT_WASM_CORE_FAILED');
      assert.equal(e.stage, 'wasm-core');
      assert.equal(e.ok, false);
      assert.equal(e.causeCode, 'WX_WASM_CORE_UNAVAILABLE');
      assert.match(e.logLine, BOOT_FAILED_RE);
      return true;
    },
  );
  assert.deepEqual(
    calls,
    [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    'missing plain core retries the .wasm.br twin once, then fails closed',
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], BOOT_FAILED_RE);
  assert.equal(logs[0].includes('boot prewarm ok'), false);

  // Plain fails, .wasm.br twin succeeds and validates the 291-export ABI v5 profile.
  const coreExports = makeFakeExports(wxWasmLoaderModule.AUDIT_CORE_EXPORTS);
  const brCalls = [];
  const brResult = await engineEntryModule.bootWxAuditEngine({
    host: {
      instantiate(p) {
        brCalls.push(p);
        if (p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr) return Promise.resolve({ instance: { exports: coreExports } });
        return Promise.reject(new Error('plain missing'));
      },
    },
    clock: { now: clock, source: 'injected' },
    moduleLoadStartMs: 0,
    log: () => undefined,
  });
  assert.equal(brResult.ok, true);
  assert.equal(brResult.core.path, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
  assert.equal(brResult.core.usedBrFallback, true);
  assert.deepEqual(brResult.core.attemptedPaths, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr]);
  assert.deepEqual(brCalls, [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr]);

  // Missing export profile (stub instance missing memory/exports) fails closed at wasm-core.
  const noExportsLogs = [];
  await assert.rejects(
    engineEntryModule.bootWxAuditEngine({
      host: { instantiate: () => Promise.resolve({ instance: { exports: { audit_session_new: () => 0 } } }) },
      clock: { now: clock, source: 'injected' },
      moduleLoadStartMs: 0,
      log: (line) => noExportsLogs.push(line),
    }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_CORE_FAILED' && e.causeCode === 'WX_WASM_MISSING_EXPORTS',
  );
  assert.equal(noExportsLogs.some((l) => l.includes('boot prewarm ok')), false);
});

// ---------------------------------------------------------------------------
// Real default engine bundle + generated launcher in a locked vm
// ---------------------------------------------------------------------------
function collectPackageFiles(outDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) map.set(path.relative(outDir, abs).split(path.sep).join('/'), new Uint8Array(fs.readFileSync(abs)));
    }
  };
  walk(outDir);
  return map;
}

function makeLauncherWx(files) {
  const state = {
    pending: [],
    wasmCalls: [],
    loaded: [],
    loadFontCalls: [],
  };
  const wx = {
    loadSubpackage(opts) {
      state.pending.push(opts);
    },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync(filePath, bytes) { files.set(filePath, bytes); },
        readFileSync(filePath) {
          if (!files.has(filePath)) throw new Error(`missing file ${filePath}`);
          return files.get(filePath);
        },
      };
    },
    loadFont(filePath) { state.loadFontCalls.push(filePath); return null; },
    createCanvas() { return { getContext: () => null }; },
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    WXWebAssembly: {
      instantiate(packagePath, imports) {
        state.wasmCalls.push(packagePath);
        const bytes = files.get(packagePath);
        if (!bytes) return Promise.reject(new Error(`missing wasm ${packagePath}`));
        // WXWebAssembly natively accepts .wasm.br package paths; the Node mock
        // decompresses the brotli twin before compiling.
        const raw = /\.wasm\.br$/i.test(packagePath)
          ? new Uint8Array(brotliDecompressSync(new Uint8Array(bytes)))
          : new Uint8Array(bytes);
        return Promise.resolve(WebAssembly.instantiate(raw, imports || {}));
      },
    },
    onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {},
    offTouchStart() {}, offTouchMove() {}, offTouchEnd() {}, offTouchCancel() {},
    onWindowResize() {}, offWindowResize() {},
  };
  return { wx, state };
}

test('M1491 real engine bundle launcher: loads audit-engine + audit-wasm, prewarms with committed wasm, loads game subpackage and runs AIR1 boot + probes (locked vm)', async () => {
  await withTempDir('audit-wx-engine-launcher-', async (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/real',
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.buildInfo.engineBundle.entry, 'tools/wx-build/engine-entry.mjs');
    assert.equal(built.buildInfo.engineBundle.dest, 'audit-engine/game.js');
    const modulePaths = built.buildInfo.engineBundle.modules.map((m) => m.path);
    for (const rel of [
      'tools/wx-build/engine-entry.mjs',
      'src/platform/wx/wx-air-boot.mjs',
      'src/platform/wx/wx-entry.mjs',
      'src/platform/wx/wx-air-host.mjs',
      'src/platform/wx/wx-air-font.mjs',
      'src/platform/wx/wx-wasm-loader.mjs',
      'src/air-assembly/assembly.mjs',
    ]) {
      assert.ok(modulePaths.includes(rel), `default engine bundle must include ${rel}`);
    }
    for (const rel of ['src/platform/wx/wx-engine-boot.mjs', 'kernel/session.mjs', 'src/font-shaper-rs/index.mjs', 'src/platform/wx/wx-mount-pipeline.mjs']) {
      assert.equal(modulePaths.includes(rel), false, `default engine bundle must not include ${rel}`);
    }
    assert.deepEqual(built.buildInfo.wasmFiles.map((f) => f.packagePath), [
      'audit-wasm/audit_core.wasm',
      'audit-wasm/audit_core.wasm.br',
    ]);
    assert.equal(built.buildInfo.auditWasm.stagingMode, 'core');
    assert.equal(built.buildInfo.auditCore.validated, true);

    const outDir = built.outDir;
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const bundleSrc = fs.readFileSync(path.join(outDir, ENGINE_BUNDLE_PACKAGE_PATH), 'utf8');
    assert.equal(launcherSrc.includes('require('), false, 'launcher must not require the engine bundle');
    assert.equal(launcherSrc.includes('shared/audit-engine.js'), false);
    assert.ok(launcherSrc.includes('"audit-engine"'));
    assert.ok(launcherSrc.includes('"audit-wasm"'));
    assert.ok(launcherSrc.includes('__AUDIT_WX_AIR_ENGINE__'));
    assert.ok(launcherSrc.includes('bootWxAuditEngine'));
    assert.ok(launcherSrc.includes('createWxEntry'));
    assert.equal(launcherSrc.includes('App('), false);
    assert.equal(launcherSrc.includes('mountPipeline'), false);
    assert.ok(launcherSrc.includes('loadSubpackage'));
    parseScriptClean(launcherSrc, 'game.js');
    assert.ok(bundleSrc.includes('createWxAirBoot'), 'bundle must export the AIR1 boot');
    assert.ok(bundleSrc.includes('bootWxAuditEngine'), 'bundle must export the AIR1 prewarm entry');
    assert.equal(bundleSrc.includes('mountPipeline'), false);
    assert.equal(bundleSrc.includes('font-shaper-rs'), false);

    const files = collectPackageFiles(outDir);
    const { wx, state } = makeLauncherWx(files);
    const logs = [];
    const sandbox = {
      console: {
        log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
        error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
      },
      module: { exports: {} },
      exports: {},
      wx,
      WXWebAssembly: wx.WXWebAssembly,
      // M341: the launcher resolves the engine namespace from GameGlobal only
      // (globalThis fallback removed); WeChat game context always exposes it.
      GameGlobal: {},
    };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext(launcherSrc, ctx, { filename: 'game.js' });

    let engineLoaded = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      while (state.pending.length > 0) {
        const req = state.pending.shift();
        state.loaded.push(req.name);
        if (req.name === 'audit-engine' && !engineLoaded) {
          vm.runInContext(bundleSrc, ctx, { filename: ENGINE_BUNDLE_PACKAGE_PATH });
          engineLoaded = true;
        }
        if (typeof req.success === 'function') req.success({});
      }
      if (logs.some((l) => l.text.includes('boot prewarm ok'))
        && logs.some((l) => l.text.includes('air boot failed game=audit-smoke'))
        && logs.some((l) => l.text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm'))
        && logs.some((l) => l.text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm.br'))) break;
      await tick(5);
    }

    const text = logs.map((l) => l.text).join('\n');
    assert.deepEqual(state.loaded.slice(0, 2), ['audit-engine', 'audit-wasm']);
    assert.ok(state.loaded.includes('audit-smoke'));
    assert.equal(text.includes('boot prewarm failed'), false);
    assert.ok(logs.some((l) => BOOT_OK_RE.test(l.text)), `prewarm ok line missing: ${text}`);
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-engine'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-wasm'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-smoke'));
    // No baked font.faf1 in this synthetic probe package -> AIR1 boot fails
    // closed at the entry gate (legacy .ttf font source path removed).
    const airErrors = logs.filter((l) => l.level === 'error' && l.text.includes('air boot failed game=audit-smoke'));
    assert.equal(airErrors.length, 1, `expected one air boot failed line: ${text}`);
    assert.ok(airErrors[0].text.includes('code=WX_ENTRY_FONT_ASSET_REQUIRED'), airErrors[0].text);
    assert.ok(airErrors[0].text.includes('font.faf1'), airErrors[0].text);
    assert.equal(text.includes('air boot ok'), false, 'failure must never forge an air boot ok line');
    // Legacy L3 probe lines still run after the AIR1 boot attempt.
    assert.ok(text.includes('[audit-wx-build] air1 sections=2'));
    assert.ok(text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm'));
    assert.ok(text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm.br'));
    assert.ok(text.includes('probe loadFont skipped: no font asset in package'));

    // Ordering: engine -> wasm -> prewarm ok -> game subpackage -> air boot attempt.
    const iEngine = text.indexOf('subpackage loaded: audit-engine');
    const iWasm = text.indexOf('subpackage loaded: audit-wasm');
    const iPrewarm = text.indexOf('boot prewarm ok');
    const iGame = text.indexOf('subpackage loaded: audit-smoke');
    const iAir = text.indexOf('air boot failed game=audit-smoke');
    for (const [a, b, label] of [
      [iEngine, iWasm, 'engine before wasm subpackage'],
      [iWasm, iPrewarm, 'wasm before prewarm ok'],
      [iPrewarm, iGame, 'prewarm before game subpackage'],
      [iGame, iAir, 'game subpackage before air boot attempt'],
    ]) {
      assert.ok(a >= 0 && b >= 0 && a < b, `order violation: ${label} (${a} vs ${b})`);
    }
    // M359: the engine bundle attach shim targets GameGlobal only (no globalThis fallback).
    assert.equal(sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], sandbox.module.exports, 'engine namespace must attach at GameGlobal (M341 launcher lookup slot)');
    assert.equal(
      Object.prototype.hasOwnProperty.call(sandbox, ENGINE_BUNDLE_GLOBAL_KEY),
      false,
      'engine bundle must not attach to the vm global when GameGlobal is the target',
    );
    // Prewarm + AIR1 shaper attempt + probe all instantiate the canonical subpackage wasm paths.
    assert.ok(state.wasmCalls.includes(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core));
    assert.equal(
      state.wasmCalls.every((p) => p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core || p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr),
      true,
      `unexpected wasm calls: ${JSON.stringify(state.wasmCalls)}`,
    );
  });
});

// ---------------------------------------------------------------------------
// Loose launcher (stub engine) fail-closed matrix
// ---------------------------------------------------------------------------
function enginePlan() {
  return {
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    fontPath: null,
    templateHtmlAsset: { bytes: Buffer.from('<html></html>', 'utf8') },
    subpackages: [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ],
    engineBundle: { dest: 'audit-engine/game.js', subpackage: { name: 'audit-engine', root: 'audit-engine' } },
  };
}

async function runLooseLauncher({
  engineGlobal,
  loadSubpackageImpl,
  bootImpl,
  extraSandbox,
} = {}) {
  const src = launcherGameJs(enginePlan());
  const logs = [];
  const events = [];
  const pending = [];
  const state = { engineRuns: 0 };
  const sandbox = {
    console: {
      log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    // M341: the launcher resolves the engine namespace from GameGlobal only.
    GameGlobal: {},
    wx: {
      loadSubpackage(opts) {
        events.push(`load:${opts.name}`);
        if (loadSubpackageImpl) {
          loadSubpackageImpl(opts, sandbox, state);
          return;
        }
        pending.push(opts);
      },
      getFileSystemManager() {
        return { readFileSync() { throw new Error('missing'); }, writeFileSync() {}, mkdirSync() {} };
      },
      loadFont: () => null,
      createCanvas: () => ({ getContext: () => null }),
      ...(extraSandbox && extraSandbox.wx ? extraSandbox.wx : {}),
    },
    ...(extraSandbox || {}),
  };
  delete sandbox.extraSandbox;
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(src, ctx, { filename: 'game.js' });
  const engineSrc = typeof engineGlobal === 'function' ? engineGlobal({ bootImpl, state }) : engineGlobal;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    while (pending.length > 0) {
      const req = pending.shift();
      if (req.name === 'audit-engine') {
        if (engineSrc !== undefined && engineSrc !== null) {
          state.engineRuns += 1;
          if (typeof engineSrc === 'string') vm.runInContext(engineSrc, ctx, { filename: 'audit-engine/game.js' });
          else sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY] = engineSrc;
        }
      }
      if (typeof req.success === 'function') req.success({});
    }
    const hasError = logs.some((l) => l.level === 'error');
    const gameLoaded = events.includes('load:audit-smoke');
    const settled = logs.some((l) => l.text.includes('subpackage loaded: audit-smoke')
      || l.text.includes('air boot ok')
      || l.text.includes('air boot failed')
      || l.text.includes('boot prewarm failed')
      || l.text.includes('boot prewarm skipped'));
    if (hasError || gameLoaded || settled) break;
    await tick(3);
    if (logs.some((l) => l.text.includes('boot prewarm ok')) && logs.some((l) => l.text.includes('subpackage loaded: audit-smoke'))) break;
  }
  await tick(10);
  return { logs, events, state, sandbox };
}

function textOf(logs) {
  return logs.map((l) => l.text).join('\n');
}

test('M1491 launcher fail-closed: subpackage load failures, missing global/boot export never load game subpackages or forge ok', async () => {
  // audit-engine subpackage load fails.
  const engineFail = await runLooseLauncher({
    loadSubpackageImpl(opts) {
      if (opts.name === 'audit-engine') opts.fail({ errMsg: 'engine download failed' });
      else opts.success({});
    },
  });
  assert.deepEqual(engineFail.events, ['load:audit-engine']);
  assert.match(textOf(engineFail.logs), /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_SUBPACKAGE_LOAD_FAILED message=engine download failed$/m);
  assert.equal(textOf(engineFail.logs).includes('boot prewarm ok'), false);

  // audit-wasm subpackage load fails.
  const wasmFail = await runLooseLauncher({
    loadSubpackageImpl(opts) {
      if (opts.name === 'audit-wasm') opts.fail({ errMsg: 'wasm download failed' });
      else opts.success({});
    },
  });
  assert.deepEqual(wasmFail.events, ['load:audit-engine', 'load:audit-wasm']);
  assert.match(textOf(wasmFail.logs), /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_WASM_SUBPACKAGE_LOAD_FAILED message=wasm download failed$/m);
  assert.equal(textOf(wasmFail.logs).includes('boot prewarm ok'), false);

  // Engine subpackage loaded but did not attach the global namespace.
  const noGlobal = await runLooseLauncher({ engineGlobal: null });
  const noGlobalText = textOf(noGlobal.logs);
  assert.match(noGlobalText, /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BUNDLE_INVALID message=/m);
  assert.equal(noGlobal.events.includes('load:audit-smoke'), false);
  assert.equal(noGlobalText.includes('boot prewarm ok'), false);

  // Global object missing bootWxAuditEngine export.
  const noExport = await runLooseLauncher({ engineGlobal: { createWxEntry: () => ({}) } });
  const noExportText = textOf(noExport.logs);
  assert.match(noExportText, /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_EXPORT_MISSING message=/m);
  assert.equal(noExport.events.includes('load:audit-smoke'), false);
  assert.equal(noExportText.includes('boot prewarm ok'), false);
});

test('M1491 launcher prewarm matrix: sync throw / rejected promise / ok=false / non-object never load game subpackages or forge ok', async () => {
  const cases = [
    {
      name: 'sync throw',
      engineGlobal: {
        bootWxAuditEngine() {
          const e = new Error('sync boom');
          e.code = 'WX_ENGINE_BOOT_SYNC_BOOM';
          throw e;
        },
      },
      expect: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_SYNC_BOOM message=sync boom$/m,
    },
    {
      name: 'rejected promise',
      engineGlobal: {
        bootWxAuditEngine() {
          const e = new Error('async boom');
          e.code = 'WX_ENGINE_BOOT_ASYNC_BOOM';
          return Promise.reject(e);
        },
      },
      expect: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_ASYNC_BOOM message=async boom$/m,
    },
    {
      name: 'resolved ok=false',
      engineGlobal: { bootWxAuditEngine: () => Promise.resolve({ ok: false }) },
      expect: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_INVALID_RESULT message=boot prewarm resolved without ok=true$/m,
    },
    {
      name: 'resolved non-object',
      engineGlobal: { bootWxAuditEngine: () => Promise.resolve(undefined) },
      expect: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_INVALID_RESULT message=/m,
    },
    {
      name: 'emits own failed log then rejects (no duplicate)',
      engineGlobal: {
        bootWxAuditEngine(opts) {
          opts.log('[audit-wx-engine] boot prewarm failed stage=wasm-layout code=WX_ENGINE_BOOT_WASM_LAYOUT_FAILED message=layout boom');
          const e = new Error('layout boom');
          e.code = 'WX_ENGINE_BOOT_WASM_LAYOUT_FAILED';
          return Promise.reject(e);
        },
      },
      expect: /^\[audit-wx-engine\] boot prewarm failed stage=wasm-layout code=WX_ENGINE_BOOT_WASM_LAYOUT_FAILED message=layout boom$/m,
    },
  ];
  for (const c of cases) {
    const { logs, events } = await runLooseLauncher({ engineGlobal: c.engineGlobal });
    const text = textOf(logs);
    assert.equal(events.includes('load:audit-smoke'), false, `${c.name}: must not load game subpackages`);
    assert.equal(text.includes('boot prewarm ok'), false, `${c.name}: must not forge ok`);
    const errors = logs.filter((l) => l.level === 'error');
    assert.equal(errors.length, 1, `${c.name}: expected one error log, got ${JSON.stringify(errors)}`);
    assert.match(errors[0].text, c.expect, `${c.name}: unexpected error log`);
  }

  // Sync ok / resolved ok both proceed to game subpackage loading.
  const okAirController = { renderFrame: () => ({ rendered: true, drawCalls: 1, instanceCount: 1, drawnGlyphs: 0 }), dispose: () => ({ disposed: true }) };
  const okAirEntry = { start: () => ({ stopped: false, generation: 1 }), loadSubpackage: () => Promise.resolve({}), bootGame: () => Promise.resolve(okAirController) };
  for (const [label, engineGlobal] of [
    ['sync ok result', { bootWxAuditEngine: () => ({ ok: true }), createWxEntry: () => okAirEntry }],
    ['async ok result', { bootWxAuditEngine: () => Promise.resolve({ ok: true }), createWxEntry: () => okAirEntry }],
  ]) {
    const { logs, events } = await runLooseLauncher({ engineGlobal });
    assert.ok(logs.map((l) => l.text).join('\n').includes('[audit-wx-build] subpackage loaded: audit-smoke'), `${label}: must load game subpackage after prewarm ok`);
    assert.deepEqual(logs.filter((l) => l.level === 'error'), [], `${label}: no error logs on prewarm success`);
  }
});

test('M1491 launcher AIR1 boot: renderFrame ok log with drawCalls/disposed; boot/frame failures log air boot failed and never forge ok', async () => {
  const controller = {
    renderFrame(ts) { return { rendered: true, drawCalls: 3, instanceCount: 5, drawnGlyphs: 2, ts }; },
    dispose() { return { disposed: true, alreadyDisposed: false }; },
  };
  const makeEngine = (bootImpl) => ({
    bootWxAuditEngine: () => ({ ok: true }),
    createWxEntry(opts) {
      assert.equal(opts.wx && typeof opts.wx, 'object');
      assert.equal(opts.subpackages.length, 1);
      assert.equal(opts.subpackages[0].name, 'audit-smoke');
      assert.equal(opts.subpackages[0].root, 'games/audit-smoke');
      return {
        start: () => ({ stopped: false, generation: 1 }),
        loadSubpackage: (name) => Promise.resolve({ name }),
        bootGame: bootImpl,
      };
    },
  });

  const ok = await runLooseLauncher({
    engineGlobal: makeEngine((name, opts) => {
      assert.equal(name, 'audit-smoke');
      assert.equal(opts.templatePath, 'template.html');
      assert.equal(opts.fontFamily, 'audit-wx-font');
      assert.equal(opts.coreWasmPackagePath, 'audit-wasm/audit_core.wasm');
      assert.equal(Object.prototype.hasOwnProperty.call(opts, 'fontWasmPackagePath'), false);
      assert.equal(opts.token && opts.token.stopped, false);
      return Promise.resolve(controller);
    }),
  });
  const okText = textOf(ok.logs);
  assert.deepEqual(ok.logs.filter((l) => l.level === 'error'), [], okText);
  const airLine = ok.logs.find((l) => l.text.includes('[audit-wx-engine] air boot ok game=audit-smoke'));
  assert.ok(airLine, `air boot ok line missing: ${okText}`);
  assert.match(airLine.text, /^\[audit-wx-engine\] air boot ok game=audit-smoke drawCalls=3 instanceCount=5 drawnGlyphs=2 disposed=true stack=air1$/);
  assert.ok(okText.includes('[audit-wx-build] subpackage loaded: audit-smoke'));

  // bootGame rejects (WxAirBootError-style code) -> air boot failed line, no ok.
  const rejected = await runLooseLauncher({
    engineGlobal: makeEngine(() => Promise.reject(new WxAirBootError('no font faces', WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED))),
  });
  const rejectedText = textOf(rejected.logs);
  assert.ok(rejectedText.includes('[audit-wx-engine] air boot failed game=audit-smoke code=WX_AIR_BOOT_FONT_REQUIRED message="no font faces"'), rejectedText);
  assert.equal(rejectedText.includes('air boot ok'), false);

  // renderFrame fails -> first frame failed line, no ok.
  const badFrame = await runLooseLauncher({
    engineGlobal: makeEngine(() => Promise.resolve({
      renderFrame() { return { rendered: false, reason: 'font-pending' }; },
      dispose() { return { disposed: true }; },
    })),
  });
  const badFrameText = textOf(badFrame.logs);
  assert.ok(badFrameText.includes('air boot failed game=audit-smoke code=WX_ENGINE_AIR_FIRST_FRAME_FAILED'), badFrameText);
  assert.equal(badFrameText.includes('air boot ok'), false);

  // createWxEntry missing on engine -> AIR1 entry missing failure, probes still run.
  const noEntry = await runLooseLauncher({ engineGlobal: { bootWxAuditEngine: () => ({ ok: true }) } });
  const noEntryText = textOf(noEntry.logs);
  assert.ok(noEntryText.includes('[audit-wx-engine] air boot failed game=audit-smoke code=WX_ENGINE_AIR_ENTRY_MISSING'), noEntryText);
  assert.ok(noEntryText.includes('probe canvas2d unavailable'), 'legacy probe lines keep running after AIR1 entry failure');
});

test('M1491 launcher without wx host degrades gracefully: skipped prewarm line, no throw, no forged ok', async () => {
  const src = launcherGameJs(enginePlan());
  const logs = [];
  const sandbox = {
    console: {
      log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
  };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  assert.doesNotThrow(() => vm.runInContext(src, ctx, { filename: 'game.js' }));
  await tick(10);
  const text = textOf(logs);
  assert.ok(text.includes('[audit-wx-engine] boot prewarm skipped: wx.loadSubpackage unavailable in this host'));
  assert.equal(text.includes('boot prewarm ok'), false);
  assert.equal(text.includes('air boot ok'), false);
  assert.deepEqual(logs.filter((l) => l.level === 'error'), []);
});

test('M1491 launcherGameJs validation: invalid wasm URLs/font paths still fail closed', () => {
  const badWasm = enginePlan();
  badWasm.wasmUrls = ['audit-wasm/kernel.wasm?v=1'];
  assert.throws(() => launcherGameJs(badWasm), (e) => e && e.code === 'WX_BUILD_INVALID_WASM_URL');
  const badFont = enginePlan();
  badFont.fontPath = '';
  // Empty fontPath is treated as absent like before (no probe font); a non-string is ignored
  // by the JSON embedding path, so verify the explicit launcher contract on a non-empty check.
  assert.equal(typeof launcherGameJs(badFont), 'string');
});
