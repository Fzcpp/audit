// M437: wx 主包 launcher 引擎 boot 预热接线测试（纯 Node，不启动模拟器/浏览器）。
// 覆盖：engine-entry 导出 wx boot 入口（全局 WXWebAssembly 适配 + 复用 M430）；
// 带 --engine-bundle 的真实产物 launcher 在 loadSubpackage 前经 CommonJS require
// 调用 boot 预热（真 dist 双 wasm 经 vm 内 WXWebAssembly 实例化 + 零模板
// mountTree 预热 + dispose/disposeAll），输出 [audit-wx-engine] boot prewarm ok
// 结构化日志；预热失败 fail-closed（error 日志、不伪造 ok、不加载分包）；
// require 缺失时的 M425 vm 兼容退化与无 --engine-bundle 的旧行为保真。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { buildWxPackage, launcherGameJs } from '../../tools/wx-build/build-wx.mjs';
import {
  WX_ENGINE_ENTRY_SCHEMA_VERSION,
  bootWxAuditEngine,
  createWxAuditEngineBoot,
} from '../../tools/wx-build/engine-entry.mjs';
import * as engineEntryModule from '../../tools/wx-build/engine-entry.mjs';
import * as mountTimingModule from '../../src/platform/wx/wx-engine-mount-timing.mjs';
import {
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import { BOOT_PREWARM_TREE_KEY, BOOT_PREWARM_VIEWPORT } from '../../src/platform/wx/wx-engine-boot.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

const BOOT_OK_RE = new RegExp(
  '^\\[audit-wx-engine\\] boot prewarm ok bootPrewarmMs=\\d+(?:\\.\\d+)? wasmLayoutMs=\\d+(?:\\.\\d+)?'
  + ' wasmFontMs=\\d+(?:\\.\\d+)? kernelEmptyStepMs=\\d+(?:\\.\\d+)? moduleLoadMs=\\d+(?:\\.\\d+)?'
  + ' clock=(?:performance|date|injected)$',
);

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

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await tick(5);
  }
}

function makeFakeExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

function makeFakeSession() {
  const state = { mountCalls: [], disposeCalls: [], disposeAllCalls: 0, mounted: new Set(), freed: 0 };
  const session = {
    mountTree(treeKey, descriptor) {
      state.mountCalls.push({ treeKey, descriptor });
      state.mounted.add(treeKey);
      return { status: 0, boxCount: 0, needsFull: false };
    },
    sessionInfo(treeKey) {
      if (!state.mounted.has(treeKey)) return null;
      return { treeKey, live: true, nodeCount: 0, internedStyleCount: 1 };
    },
    dispose(treeKey) {
      state.disposeCalls.push(treeKey);
      if (!state.mounted.has(treeKey)) return false;
      state.mounted.delete(treeKey);
      state.freed += 1;
      return true;
    },
    disposeAll() {
      state.disposeAllCalls += 1;
    },
    get stats() {
      return { fullCount: state.mountCalls.length, deltaCount: 0, resyncCount: 0, sessionFreeCount: state.freed };
    },
  };
  return { session, state };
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

function createRealEngineHarness({ launcherSrc, bundleSrc, air1Bytes, layoutBytes, fontBytes, failLayout = false }) {
  const events = [];
  const instPaths = [];
  const loadSubpackageCalls = [];
  const files = new Map([['games/audit-smoke/package.bin', new Uint8Array(air1Bytes)]]);
  const sandbox = {
    console: {
      log: (...args) => events.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => events.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    __readWasm(p) {
      if (p === 'audit_layout_kernel.wasm') return layoutBytes;
      if (p === 'audit_font_shaper.wasm') return fontBytes;
      throw new Error(`unexpected wasm path ${p}`);
    },
    __onInstantiate(p) {
      instPaths.push(p);
      events.push({ level: 'event', text: `instantiate:${p}` });
    },
    wx: {
      loadSubpackage(opts) {
        loadSubpackageCalls.push(opts.name);
        events.push({ level: 'event', text: `loadSubpackage:${opts.name}` });
        if (opts && typeof opts.success === 'function') opts.success({});
      },
      getFileSystemManager() {
        return {
          readFileSync(p) {
            if (!files.has(p)) throw new Error(`no such file ${p}`);
            return files.get(p);
          },
        };
      },
      loadFont: () => null,
      createCanvas: () => ({ getContext: () => null }),
    },
  };
  let cachedEngine = null;
  sandbox.require = (id) => {
    events.push({ level: 'event', text: `require:${id}` });
    if (id !== './shared/audit-engine.js') throw new Error(`unexpected require ${id}`);
    if (!cachedEngine) {
      vm.runInContext(bundleSrc, sandbox, { filename: 'shared/audit-engine.js' });
      cachedEngine = sandbox.module.exports;
    }
    return cachedEngine;
  };
  vm.createContext(sandbox);
  const failLine = failLayout
    ? 'if (p === "audit_layout_kernel.wasm") { return Promise.reject(new Error("WXWebAssembly.instantiate: only support file type .wasm or .wasm.br")); }'
    : '';
  vm.runInContext(`
    globalThis.WXWebAssembly = {
      instantiate: function (p, imports) {
        __onInstantiate(p);
        ${failLine}
        return WebAssembly.instantiate(__readWasm(p), imports || {});
      }
    };
  `, sandbox);
  vm.runInContext(launcherSrc, sandbox, { filename: 'game.js' });
  return { events, instPaths, loadSubpackageCalls };
}

function enginePlan() {
  return {
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: [],
    fontPath: null,
    engineBundle: { dest: 'shared/audit-engine.js' },
  };
}

async function runLooseLauncher({ requireFn } = {}) {
  const src = launcherGameJs(enginePlan());
  const events = [];
  const sandbox = {
    console: {
      log: (...args) => events.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => events.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    wx: {
      loadSubpackage(opts) {
        events.push({ level: 'event', text: `loadSubpackage:${opts.name}` });
        if (opts && typeof opts.success === 'function') opts.success({});
      },
    },
  };
  if (requireFn) {
    sandbox.require = (id) => {
      events.push({ level: 'event', text: `require:${id}` });
      return requireFn(id);
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'game.js' });
  await tick();
  await tick();
  return events;
}

function textOf(events) {
  return events.map((e) => e.text).join('\n');
}

test('M437 engine-entry exports wx boot entry and adapts the WXWebAssembly global through M424/M430', async () => {
  assert.equal(WX_ENGINE_ENTRY_SCHEMA_VERSION, 'audit-wx-engine-entry/1');
  assert.equal(typeof bootWxAuditEngine, 'function');
  assert.equal(typeof createWxAuditEngineBoot, 'function');
  assert.equal(typeof createWxAuditEngineBoot({}).boot, 'function');
  assert.equal(typeof engineEntryModule.createWxAuditEngineBoot, 'function');
  // M444: engine-entry also re-exports the M431 mount timing API/constants for the
  // subpackage factory (full wiring assertions live in wx-engine-mount-timing-wiring.test.mjs).
  for (const name of ['withMountTiming', 'wrapMount', 'WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION', 'WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER', 'MOUNT_TIMING_LOG_PREFIX', 'WX_MOUNT_TIMING_ERROR_CODES', 'FRAME_MS_STATUS']) {
    assert.ok(Object.prototype.hasOwnProperty.call(engineEntryModule, name), `M444: engine-entry must re-export ${name}`);
    assert.equal(engineEntryModule[name], mountTimingModule[name], `M444: engine-entry ${name} must match M431`);
  }
  assert.throws(() => createWxAuditEngineBoot(null), TypeError);
  await assert.rejects(bootWxAuditEngine(null), TypeError);

  const calls = [];
  const fake = makeFakeSession();
  const layoutExports = makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const fontExports = makeFakeExports(AUDIT_FONT_SHAPER_EXPORTS);
  const fakeHost = {
    instantiate(p, imports) {
      calls.push([p, imports]);
      if (p === 'audit_layout_kernel.wasm') return Promise.resolve({ instance: { exports: layoutExports } });
      if (p === 'audit_font_shaper.wasm') return Promise.resolve({ instance: { exports: fontExports } });
      throw new Error(`unexpected wasm path ${p}`);
    },
  };
  let tickValue = 0;
  const clock = { now: () => { const v = tickValue; tickValue += 7; return v; }, source: 'injected' };
  const logs = [];
  const shaper = { marker: 'fake-shaper' };
  const prevWx = globalThis.WXWebAssembly;
  globalThis.WXWebAssembly = fakeHost;
  try {
    const result = await bootWxAuditEngine({
      clock,
      moduleLoadStartMs: 0,
      log: (line) => logs.push(line),
      createKernelSession: (layoutArgs, kernelOpts) => {
        assert.equal(layoutArgs, layoutExports);
        assert.deepEqual({ ...kernelOpts }, {});
        return fake.session;
      },
      loadFontShaper: (fontArgs) => {
        assert.equal(fontArgs, fontExports);
        return shaper;
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(calls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
    assert.equal(result.layout.hostKind, 'wxwebassembly');
    assert.equal(result.font.hostKind, 'wxwebassembly');
    assert.equal(result.prewarm.treeKey, BOOT_PREWARM_TREE_KEY);
    assert.deepEqual({ ...result.prewarm.viewport }, { ...BOOT_PREWARM_VIEWPORT });
    assert.equal(result.prewarm.status, 0);
    assert.equal(result.prewarm.boxCount, 0);
    assert.equal(result.prewarm.internedStyleCount, 1);
    assert.equal(result.prewarm.disposeResult, true);
    assert.equal(result.prewarm.fullCount, 1);
    assert.equal(result.prewarm.sessionFreeCount, 1);
    assert.equal(result.prewarm.templatesCompiled, 0);
    assert.deepEqual(fake.state.mountCalls.map((c) => c.treeKey), [BOOT_PREWARM_TREE_KEY]);
    assert.deepEqual({ ...fake.state.mountCalls[0].descriptor }, { viewport: { ...BOOT_PREWARM_VIEWPORT } });
    assert.deepEqual(fake.state.disposeCalls, [BOOT_PREWARM_TREE_KEY]);
    assert.equal(fake.state.disposeAllCalls, 1);
    assert.equal(result.boundary.templateDataTouched, false);
    assert.equal(result.boundary.countedInColdMountSyncMs, false);
    assert.equal(result.boundary.includedIn20msGate, false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0], result.logLine);
    assert.match(logs[0], BOOT_OK_RE);

    // 显式 options.host 优先于全局 WXWebAssembly（全局为坏宿主也不影响注入路径）。
    const injectedCalls = [];
    const injectedResult = await bootWxAuditEngine({
      host: { instantiate(p) { injectedCalls.push(p); return { instance: { exports: p.includes('layout') ? layoutExports : fontExports } }; } },
      clock: { now: (() => { let t = 0; return () => { const v = t; t += 3; return v; }; })(), source: 'injected' },
      moduleLoadStartMs: 0,
      log: () => undefined,
      createKernelSession: () => makeFakeSession().session,
      loadFontShaper: () => shaper,
    });
    assert.equal(injectedResult.ok, true);
    assert.deepEqual(injectedCalls, ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
    assert.equal(injectedResult.layout.hostKind, 'injected');
  } finally {
    if (prevWx === undefined) delete globalThis.WXWebAssembly;
    else globalThis.WXWebAssembly = prevWx;
  }
});

test('M437 real engine bundle launcher boots prewarm before loadSubpackage with committed wasm pair and logs structured ok', async () => {
  assert.ok(fs.existsSync(LAYOUT_WASM_PATH));
  assert.ok(fs.existsSync(FONT_WASM_PATH));
  await withTempDir('audit-wx-engine-launcher-', async (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/real',
      wasmSources: [LAYOUT_WASM_PATH, FONT_WASM_PATH],
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    assert.equal(built.buildInfo.engineBundle.entry, 'tools/wx-build/engine-entry.mjs');
    const modulePaths = built.buildInfo.engineBundle.modules.map((m) => m.path);
    for (const rel of ['tools/wx-build/engine-entry.mjs', 'src/platform/wx/wx-engine-boot.mjs', 'src/platform/wx/wx-wasm-loader.mjs', 'src/platform/wx/wx-engine-mount-timing.mjs']) {
      assert.ok(modulePaths.includes(rel), `default engine bundle must include ${rel}`);
    }

    const outDir = built.outDir;
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const bundleSrc = fs.readFileSync(path.join(outDir, 'shared', 'audit-engine.js'), 'utf8');
    assert.ok(launcherSrc.includes('require("./shared/audit-engine.js")'), 'launcher must require shared/audit-engine.js by literal path');
    assert.ok(launcherSrc.includes('var ENGINE_BUNDLE_PATH = "./shared/audit-engine.js";'));
    assert.ok(launcherSrc.includes('bootWxAuditEngine'));
    assert.ok(!launcherSrc.includes('App('));
    assert.ok(launcherSrc.includes('loadSubpackage'));
    parseScriptClean(launcherSrc, 'game.js');
    assert.ok(bundleSrc.includes('bootWxAuditEngine'), 'bundle must export the wx boot entry');

    const air1Bytes = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'package.bin'));
    const layoutBytes = fs.readFileSync(LAYOUT_WASM_PATH);
    const fontBytes = fs.readFileSync(FONT_WASM_PATH);
    const harness = createRealEngineHarness({ launcherSrc, bundleSrc, air1Bytes, layoutBytes, fontBytes });
    await waitFor(() => harness.events.some((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok')));
    await waitFor(() => harness.loadSubpackageCalls.length > 0);
    await waitFor(() => harness.events.some((e) => e.text.includes('probe wasm instantiate ok: audit_font_shaper.wasm')));

    const { events, instPaths, loadSubpackageCalls } = harness;
    const errors = events.filter((e) => e.level === 'error');
    assert.deepEqual(errors, [], `successful boot must not log errors: ${JSON.stringify(errors)}`);
    assert.deepEqual(loadSubpackageCalls, ['audit-smoke']);

    // 前两次 WXWebAssembly.instantiate 即 boot 的双 wasm 包路径顺序；之后才是探针。
    assert.deepEqual(instPaths.slice(0, 2), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
    const bootLogs = events.filter((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok'));
    assert.equal(bootLogs.length, 1, 'exactly one boot prewarm ok line expected');
    assert.equal(bootLogs[0].level, 'log');
    assert.match(bootLogs[0].text, BOOT_OK_RE);
    for (const field of ['bootPrewarmMs=', 'wasmLayoutMs=', 'wasmFontMs=', 'kernelEmptyStepMs=']) {
      assert.ok(bootLogs[0].text.includes(field), `boot log must carry ${field}`);
    }
    assert.ok(!textOf(events).includes('boot prewarm failed'), 'success must not emit a failed line');
    assert.ok(!textOf(events).includes('boot prewarm ok bootPrewarmMs=null'));

    const idx = (predicate) => events.findIndex(predicate);
    const iRequire = idx((e) => e.text === 'require:./shared/audit-engine.js');
    const iLayout = idx((e) => e.text === 'instantiate:audit_layout_kernel.wasm');
    const iFont = idx((e) => e.text === 'instantiate:audit_font_shaper.wasm');
    const iBootLog = idx((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok'));
    const iSubpackage = idx((e) => e.text === 'loadSubpackage:audit-smoke');
    const iSubpackageLoaded = idx((e) => e.text === '[audit-wx-build] subpackage loaded: audit-smoke');
    for (const [a, b, label] of [
      [iRequire, iLayout, 'require before layout instantiate'],
      [iLayout, iFont, 'layout instantiate before font instantiate'],
      [iFont, iBootLog, 'font instantiate before boot prewarm ok log (mount/dispose completed)'],
      [iBootLog, iSubpackage, 'boot prewarm ok before loadSubpackage'],
      [iSubpackage, iSubpackageLoaded, 'loadSubpackage before probe logs'],
    ]) {
      assert.ok(a >= 0 && b >= 0 && a < b, `order violation: ${label} (${a} vs ${b})`);
    }

    const joined = textOf(events);
    assert.ok(joined.includes('[audit-wx-build] air1 sections='));
    assert.ok(joined.includes('probe wasm instantiate ok: audit_layout_kernel.wasm'));
    assert.ok(joined.includes('probe wasm instantiate ok: audit_font_shaper.wasm'));
  });
});

test('M437 real engine bundle boot failure is fail-closed: error log, no forged ok, no subpackage load', async () => {
  await withTempDir('audit-wx-engine-launcher-fail-', async (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/fail',
      wasmSources: [LAYOUT_WASM_PATH, FONT_WASM_PATH],
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true);
    const launcherSrc = fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8');
    const bundleSrc = fs.readFileSync(path.join(built.outDir, 'shared', 'audit-engine.js'), 'utf8');
    const air1Bytes = fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'package.bin'));
    const harness = createRealEngineHarness({
      launcherSrc,
      bundleSrc,
      air1Bytes,
      layoutBytes: fs.readFileSync(LAYOUT_WASM_PATH),
      fontBytes: fs.readFileSync(FONT_WASM_PATH),
      failLayout: true,
    });
    await waitFor(() => harness.events.some((e) => e.level === 'error'));
    await tick(20);

    const { events, instPaths, loadSubpackageCalls } = harness;
    const joined = textOf(events);
    assert.deepEqual(loadSubpackageCalls, [], 'boot failure must not load subpackages');
    assert.ok(!joined.includes('loadSubpackage:'), 'no loadSubpackage call on boot failure');
    assert.ok(!joined.includes('boot prewarm ok'), 'failure must never forge an ok line');
    assert.ok(!joined.includes('[audit-wx-build] subpackage loaded'));
    assert.deepEqual(instPaths, ['audit_layout_kernel.wasm'], 'failure at layout stage must not instantiate font wasm');
    const errorLogs = events.filter((e) => e.level === 'error');
    assert.equal(errorLogs.length, 1, `expected one structured failure line, got ${JSON.stringify(errorLogs)}`);
    assert.match(
      errorLogs[0].text,
      /^\[audit-wx-engine\] boot prewarm failed stage=wasm-layout code=WX_ENGINE_BOOT_WASM_LAYOUT_FAILED bootPrewarmMs=null wasmLayoutMs=null wasmFontMs=null kernelEmptyStepMs=null moduleLoadMs=\d+(?:\.\d+)? clock=(?:performance|date|injected) message=/,
    );
  });
});

test('M437 launcher waits for boot before loadSubpackage and routes ok boot log lines to console.log', async () => {
  const src = launcherGameJs(enginePlan());
  const events = [];
  const requireCalls = [];
  let capturedOptions = null;
  let resolveBoot = null;
  const sandbox = {
    console: {
      log: (...args) => events.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => events.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    wx: {
      loadSubpackage(opts) {
        events.push({ level: 'event', text: `loadSubpackage:${opts.name}` });
        if (opts && typeof opts.success === 'function') opts.success({});
      },
    },
    require(id) {
      requireCalls.push(id);
      events.push({ level: 'event', text: `require:${id}` });
      return {
        bootWxAuditEngine(opts) {
          capturedOptions = opts;
          events.push({ level: 'event', text: 'boot-called' });
          return new Promise((resolve) => {
            resolveBoot = resolve;
            events.push({ level: 'event', text: 'boot-pending' });
          });
        },
      };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'game.js' });

  assert.deepEqual(requireCalls, ['./shared/audit-engine.js']);
  assert.ok(capturedOptions && typeof capturedOptions.log === 'function', 'launcher must pass a log callback to the boot entry');
  assert.equal(typeof capturedOptions.moduleLoadStartMs, 'number', 'launcher must pass moduleLoadStartMs captured before require');
  assert.ok(events.some((e) => e.text === 'boot-pending'));
  assert.ok(!events.some((e) => e.text.startsWith('loadSubpackage:')), 'loadSubpackage must not run while boot is pending');

  capturedOptions.log('[audit-wx-engine] boot prewarm ok bootPrewarmMs=4 wasmLayoutMs=2 wasmFontMs=1 kernelEmptyStepMs=1 moduleLoadMs=0 clock=injected');
  const okLog = events.find((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok'));
  assert.ok(okLog);
  assert.equal(okLog.level, 'log', 'ok lines must go to console.log');

  resolveBoot({ ok: true });
  await tick();
  await tick();
  const iBootLog = events.findIndex((e) => e.text.startsWith('[audit-wx-engine] boot prewarm ok'));
  const iSubpackage = events.findIndex((e) => e.text === 'loadSubpackage:audit-smoke');
  assert.ok(iBootLog >= 0 && iSubpackage > iBootLog, 'loadSubpackage must run only after boot resolves ok');
  assert.equal(events.filter((e) => e.text === 'loadSubpackage:audit-smoke').length, 1);
});

test('M437 launcher fail-closed matrix: require/export/sync-throw/reject/ok=false never load subpackages or forge ok', async () => {
  const cases = [
    {
      name: 'require throws',
      requireFn: () => { throw new Error('cannot find module ./shared/audit-engine.js'); },
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BUNDLE_LOAD_FAILED message=cannot find module/,
    },
    {
      name: 'invalid module exports',
      requireFn: () => null,
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BUNDLE_INVALID message=/,
    },
    {
      name: 'missing boot export',
      requireFn: () => ({ notBoot: true }),
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_EXPORT_MISSING message=/,
    },
    {
      name: 'sync throw',
      requireFn: () => ({
        bootWxAuditEngine() {
          const e = new Error('sync boom');
          e.code = 'WX_ENGINE_BOOT_SYNC_BOOM';
          throw e;
        },
      }),
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_SYNC_BOOM message=sync boom$/,
    },
    {
      name: 'rejected promise without logLine',
      requireFn: () => ({
        bootWxAuditEngine() {
          const e = new Error('async boom');
          e.code = 'WX_ENGINE_BOOT_ASYNC_BOOM';
          return Promise.reject(e);
        },
      }),
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_ASYNC_BOOM message=async boom$/,
    },
    {
      name: 'resolved ok=false',
      requireFn: () => ({ bootWxAuditEngine: () => Promise.resolve({ ok: false }) }),
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_INVALID_RESULT message=boot prewarm resolved without ok=true$/,
    },
    {
      name: 'resolved non-object',
      requireFn: () => ({ bootWxAuditEngine: () => Promise.resolve(undefined) }),
      expectLog: /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BOOT_INVALID_RESULT message=/,
    },
  ];
  for (const c of cases) {
    const events = await runLooseLauncher({ requireFn: c.requireFn });
    const joined = textOf(events);
    assert.ok(!joined.includes('loadSubpackage:'), `${c.name}: must not load subpackages (${joined})`);
    assert.ok(!joined.includes('boot prewarm ok'), `${c.name}: must not forge ok (${joined})`);
    const errorLogs = events.filter((e) => e.level === 'error');
    assert.equal(errorLogs.length, 1, `${c.name}: expected one error log, got ${JSON.stringify(errorLogs)}`);
    assert.match(errorLogs[0].text, c.expectLog, `${c.name}: unexpected error log`);
  }

  // 允许 bootAuditEngine 别名（非 wx 包装导出）与同步 ok 结果；成功后才加载分包。
  for (const [name, engine] of [
    ['bootAuditEngine alias', { bootAuditEngine: () => Promise.resolve({ ok: true }) }],
    ['sync ok result', { bootWxAuditEngine: () => ({ ok: true }) }],
  ]) {
    const events = await runLooseLauncher({ requireFn: () => engine });
    assert.ok(textOf(events).includes('loadSubpackage:audit-smoke'), `${name}: must load subpackage after ok`);
    assert.deepEqual(events.filter((e) => e.level === 'error'), [], `${name}: no error logs on success`);
  }
});

test('M437 launcher without CommonJS require degrades gracefully to legacy probe path (M425 vm sandbox compatibility)', async () => {
  // M425 既有 launcher vm 测试沙箱没有 require（仅 console/module/exports/wx）；
  // 该形态不是真实 wx 宿主，必须仍触发 loadSubpackage/探针（保持 M425 测试绿），
  // 同时只记 skipped、绝不输出 boot prewarm ok。
  const events = await runLooseLauncher();
  const joined = textOf(events);
  assert.ok(joined.includes('[audit-wx-engine] boot prewarm skipped: require unavailable in this host'));
  assert.ok(joined.includes('loadSubpackage:audit-smoke'));
  assert.ok(!joined.includes('boot prewarm ok'));
  assert.deepEqual(events.filter((e) => e.level === 'error'), []);
});
