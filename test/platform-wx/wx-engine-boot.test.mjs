// M430: wx 引擎级 boot 预热模块单测（L1-static-host-shim 口径）。
// 覆盖：假宿主成功路径（双 wasm 顺序 instantiate + 导出校验 + 空 descriptor 零模板
// 内核预热 + dispose）、分项耗时与结构化日志格式（假时钟确定性）、字节/readBytes/
// 自定义 instantiate 注入、缺失/错型导出 fail-closed、预热失败与清理、时钟异常、
// 选项矩阵；并用 committed dist 两 wasm 经 bytes fallback 做真实 Node 预热
// （不启动模拟器/浏览器，不占锁，不证明 L3/L4 结论）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOOT_PREWARM_ABI_VERSION,
  BOOT_PREWARM_BOUNDARY,
  BOOT_PREWARM_EXPECTED_EXPORTS,
  BOOT_PREWARM_PROBE_BOX_COUNT,
  BOOT_PREWARM_PROBE_NODE_COUNT,
  BOOT_PREWARM_LOG_PREFIX,
  BOOT_PREWARM_STAGES,
  BOOT_PREWARM_TREE_KEY,
  BOOT_PREWARM_VIEWPORT,
  BOOT_PREWARM_WASM_PATHS,
  WX_ENGINE_BOOT_ERROR_CODES,
  WX_ENGINE_BOOT_EVIDENCE_LAYER,
  WX_ENGINE_BOOT_SCHEMA_VERSION,
  WxEngineBootError,
  bootAuditEngine,
  createWxEngineBoot,
} from '../../src/platform/wx/wx-engine-boot.mjs';
import {
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WX_WASM_ERROR_CODES,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

const NUM = '(?:\\d+(?:\\.\\d+)?)';
const SUCCESS_LOG_RE = new RegExp(
  `^\\[audit-wx-engine\\] boot prewarm ok bootPrewarmMs=${NUM} wasmLayoutMs=${NUM} wasmFontMs=${NUM}`
  + ` kernelEmptyStepMs=${NUM} moduleLoadMs=${NUM} clock=(?:performance|date|injected)$`,
);
const FAILURE_LOG_RE = new RegExp(
  `^\\[audit-wx-engine\\] boot prewarm failed stage=[a-z-]+ code=WX_ENGINE_BOOT_[A-Z_]+ bootPrewarmMs=null`
  + ` wasmLayoutMs=(?:${NUM}|null) wasmFontMs=(?:${NUM}|null) kernelEmptyStepMs=(?:${NUM}|null)`
  + ` moduleLoadMs=(?:${NUM}|null) clock=(?:performance|date|injected) message=.+$`,
);

function makeFakeExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

function makeDualHost(overrides = {}) {
  const layoutExports = overrides.layoutExports || makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const fontExports = overrides.fontExports || makeFakeExports(AUDIT_FONT_SHAPER_EXPORTS);
  const calls = [];
  const host = {
    instantiate(input, imports) {
      calls.push([input, imports]);
      if (typeof overrides.impl === 'function') return overrides.impl(input, imports, { layoutExports, fontExports });
      if (input.endsWith('audit_layout_kernel.wasm') || input.includes('layout')) return { instance: { exports: layoutExports } };
      if (input.endsWith('audit_font_shaper.wasm') || input.includes('font')) return { instance: { exports: fontExports } };
      throw new Error(`unexpected wasm path ${input}`);
    },
  };
  return { host, calls, layoutExports, fontExports };
}

function makeFakeSession(overrides = {}) {
  const state = { mounted: new Set(), mountCalls: [], disposeCalls: [], disposeAllCalls: 0, disposedAll: false, freed: 0 };
  const defaultMount = (treeKey, descriptor) => {
    state.mountCalls.push({ treeKey, descriptor });
    state.mounted.add(treeKey);
    return { status: 0, boxCount: 1, needsFull: false, kind: 'full', boxesSoA: { boxCount: 1 } };
  };
  const defaultInfo = (treeKey) => {
    if (!state.mounted.has(treeKey)) return null;
    return { treeKey, live: true, nodeCount: 0, internedStyleCount: 1 };
  };
  const defaultDispose = (treeKey) => {
    state.disposeCalls.push(treeKey);
    if (!state.mounted.has(treeKey)) return false;
    state.mounted.delete(treeKey);
    state.freed += 1;
    return true;
  };
  const defaultDisposeAll = () => {
    state.disposeAllCalls += 1;
    state.disposedAll = true;
  };
  const session = {
    mountTree: overrides.mountTree ? (k, d) => overrides.mountTree(k, d, state, defaultMount) : defaultMount,
    sessionInfo: overrides.sessionInfo ? (k) => overrides.sessionInfo(k, state, defaultInfo) : defaultInfo,
    dispose: overrides.dispose ? (k) => overrides.dispose(k, state, defaultDispose) : defaultDispose,
    disposeAll: overrides.disposeAll ? () => overrides.disposeAll(state, defaultDisposeAll) : defaultDisposeAll,
    get stats() {
      if (typeof overrides.stats === 'function') return overrides.stats(state);
      if (overrides.stats !== undefined) return overrides.stats;
      return { fullCount: state.mountCalls.length, deltaCount: 0, resyncCount: 0, sessionFreeCount: state.freed };
    },
  };
  return { session, state };
}

function makeSuccessOptions(overrides = {}) {
  const dual = makeDualHost(overrides.hostOverrides || {});
  const fake = makeFakeSession(overrides.sessionOverrides || {});
  const shaper = overrides.shaper || { marker: 'fake-shaper', exports: dual.fontExports };
  const logs = [];
  const kernelCalls = [];
  const shaperCalls = [];
  const clockCalls = [];
  const ticks = overrides.ticks || [10, 25, 45, 80];
  let tickIndex = 0;
  const clock = {
    now() {
      clockCalls.push(tickIndex);
      const value = tickIndex < ticks.length ? ticks[tickIndex] : ticks[ticks.length - 1] + (tickIndex - ticks.length + 1) * 5;
      tickIndex += 1;
      return value;
    },
    source: 'injected',
  };
  const options = {
    host: dual.host,
    clock,
    moduleLoadStartMs: 0,
    log: (line) => logs.push(line),
    createKernelSession: (layoutExportsArg, kernelOpts) => {
      kernelCalls.push([layoutExportsArg, kernelOpts]);
      return fake.session;
    },
    loadFontShaper: (fontExportsArg) => {
      shaperCalls.push(fontExportsArg);
      return shaper;
    },
    ...(overrides.options || {}),
  };
  return {
    options,
    host: dual.host,
    hostCalls: dual.calls,
    layoutExports: dual.layoutExports,
    fontExports: dual.fontExports,
    session: fake.session,
    state: fake.state,
    logs,
    shaper,
    kernelCalls,
    shaperCalls,
    clockCalls,
    clock,
  };
}

function isBootError(code, stage) {
  return (e) => e instanceof WxEngineBootError
    && e.code === code
    && e.errCode === code
    && e.stage === stage
    && e.ok === false;
}

test('M430 constants: export profiles 37/18, boundary flags, error codes and zero-template defaults', () => {
  assert.equal(WX_ENGINE_BOOT_SCHEMA_VERSION, 'audit-wx-engine-boot/1');
  assert.equal(WX_ENGINE_BOOT_EVIDENCE_LAYER, 'L1-static-host-shim');
  assert.equal(BOOT_PREWARM_LOG_PREFIX, '[audit-wx-engine]');
  assert.equal(BOOT_PREWARM_TREE_KEY, '__boot_prewarm__');
  assert.deepEqual({ ...BOOT_PREWARM_VIEWPORT }, { width: 390, height: 844, dpr: 2 });
  assert.ok(Object.isFrozen(BOOT_PREWARM_VIEWPORT));
  assert.deepEqual({ ...BOOT_PREWARM_WASM_PATHS }, {
    layout: 'audit_layout_kernel.wasm',
    font: 'audit_font_shaper.wasm',
  });
  assert.ok(Object.isFrozen(BOOT_PREWARM_WASM_PATHS));

  assert.equal(BOOT_PREWARM_ABI_VERSION, 2);
  assert.equal(BOOT_PREWARM_PROBE_NODE_COUNT, 1);
  assert.equal(BOOT_PREWARM_PROBE_BOX_COUNT, 1);
  assert.equal(BOOT_PREWARM_EXPECTED_EXPORTS.layout, 37);
  assert.equal(BOOT_PREWARM_EXPECTED_EXPORTS.font, 18);
  assert.equal(BOOT_PREWARM_EXPECTED_EXPORTS.layout, WASM_EXPORT_PROFILES['audit-layout-kernel'].expectedExportCount);
  assert.equal(BOOT_PREWARM_EXPECTED_EXPORTS.font, WASM_EXPORT_PROFILES['audit-font-shaper'].expectedExportCount);
  assert.equal(AUDIT_LAYOUT_KERNEL_EXPORTS.length, 37);
  assert.equal(AUDIT_FONT_SHAPER_EXPORTS.length, 18);
  assert.equal(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.length, 35);
  assert.equal(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS.length, 15);

  assert.ok(Object.isFrozen(BOOT_PREWARM_BOUNDARY));
  assert.equal(BOOT_PREWARM_BOUNDARY.scope, 'engine-level-zero-template-prewarm');
  assert.equal(BOOT_PREWARM_BOUNDARY.templateDataTouched, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.templatesCompiled, 0);
  assert.equal(BOOT_PREWARM_BOUNDARY.templateLayoutPerformed, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.templateDrawPerformed, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.glyphAtlasBuilt, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.includedIn20msGate, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.countedInColdMountSyncMs, false);
  assert.equal(BOOT_PREWARM_BOUNDARY.completedBeforeFirstMount, true);

  assert.deepEqual(BOOT_PREWARM_STAGES, {
    OPTIONS: 'options',
    CLOCK: 'clock',
    WASM_LAYOUT: 'wasm-layout',
    WASM_FONT: 'wasm-font',
    KERNEL_PREWARM: 'kernel-prewarm',
    BOOT: 'boot',
  });
  const codes = Object.values(WX_ENGINE_BOOT_ERROR_CODES);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) assert.match(code, /^WX_ENGINE_BOOT_[A-Z_]+$/);
  assert.ok(Object.isFrozen(WX_ENGINE_BOOT_ERROR_CODES));
});

test('M430 success path: dual wasm in order, export profiles, empty-descriptor prewarm, breakdown timings and structured log', async () => {
  const ctx = makeSuccessOptions();
  const result = await bootAuditEngine(ctx.options);

  assert.equal(result.ok, true);
  assert.equal(result.schemaVersion, WX_ENGINE_BOOT_SCHEMA_VERSION);
  assert.equal(result.evidenceLayer, WX_ENGINE_BOOT_EVIDENCE_LAYER);
  assert.equal(result.clock, 'injected');

  // 确定性假时钟：moduleLoadStartMs=0，bootStart=10，afterLayout=25，afterFont=45，afterKernel=80。
  assert.equal(result.moduleLoadMs, 10);
  assert.equal(result.wasmLayoutMs, 15);
  assert.equal(result.wasmFontMs, 20);
  assert.equal(result.kernelEmptyStepMs, 35);
  assert.equal(result.bootPrewarmMs, 70);
  assert.deepEqual({ ...result.timingsMs }, {
    moduleLoadMs: 10,
    wasmLayoutMs: 15,
    wasmFontMs: 20,
    kernelEmptyStepMs: 35,
  });
  assert.ok(Object.isFrozen(result.timingsMs));
  for (const value of [result.moduleLoadMs, result.wasmLayoutMs, result.wasmFontMs, result.kernelEmptyStepMs, result.bootPrewarmMs]) {
    assert.ok(typeof value === 'number' && Number.isFinite(value) && value >= 0);
  }

  // 日志：一行结构化 ok 行，与 result.logLine 一致。
  assert.equal(ctx.logs.length, 1);
  assert.equal(ctx.logs[0], result.logLine);
  assert.match(result.logLine, SUCCESS_LOG_RE);
  assert.ok(result.logLine.startsWith('[audit-wx-engine] boot prewarm ok bootPrewarmMs=70'));
  assert.ok(result.logLine.includes('wasmLayoutMs=15'));
  assert.ok(result.logLine.includes('wasmFontMs=20'));
  assert.ok(result.logLine.includes('kernelEmptyStepMs=35'));
  assert.ok(result.logLine.includes('moduleLoadMs=10'));
  assert.ok(result.logLine.endsWith('clock=injected'));

  // 双 wasm 顺序与导出 profile 校验（37/18）。
  assert.deepEqual(ctx.hostCalls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.deepEqual(ctx.hostCalls.map(([, imp]) => imp), [{}, {}]);
  assert.equal(result.layout.path, 'audit_layout_kernel.wasm');
  assert.equal(result.layout.profile, 'audit-layout-kernel');
  assert.equal(result.layout.expectedExportCount, 37);
  assert.equal(result.layout.requiredExportCount, 35);
  assert.equal(result.layout.exportCount, 37);
  assert.deepEqual([...result.layout.exportNames].sort(), [...AUDIT_LAYOUT_KERNEL_EXPORTS].sort());
  assert.equal(result.layout.mode, 'wx-path');
  assert.equal(result.layout.usedByteFallback, false);
  assert.equal(result.layout.hostKind, 'injected');
  assert.equal(result.layout.hostSource, 'options.host');
  assert.equal(result.layout.fallbackReason, null);
  assert.ok(Object.isFrozen(result.layout));

  assert.equal(result.font.path, 'audit_font_shaper.wasm');
  assert.equal(result.font.profile, 'audit-font-shaper');
  assert.equal(result.font.expectedExportCount, 18);
  assert.equal(result.font.requiredExportCount, 15);
  assert.equal(result.font.exportCount, 18);
  assert.deepEqual([...result.font.exportNames].sort(), [...AUDIT_FONT_SHAPER_EXPORTS].sort());
  assert.equal(result.font.mode, 'wx-path');
  assert.equal(result.font.usedByteFallback, false);
  assert.ok(Object.isFrozen(result.font));

  // 引擎对象可复用性：导出对象与 FontShaper 由调用方持有，不重新实例化 wasm。
  assert.equal(result.layoutExports, ctx.layoutExports);
  assert.equal(result.fontExports, ctx.fontExports);
  assert.equal(result.fontShaper, ctx.shaper);
  assert.ok(result.layoutInstance && result.layoutInstance.exports === ctx.layoutExports);
  assert.ok(result.fontInstance && result.fontInstance.exports === ctx.fontExports);
  assert.equal(ctx.shaperCalls.length, 1);
  assert.equal(ctx.shaperCalls[0], ctx.fontExports);
  assert.equal(ctx.kernelCalls.length, 1);
  assert.equal(ctx.kernelCalls[0][0], ctx.layoutExports);
  assert.deepEqual(ctx.kernelCalls[0][1], {});

  // 空 descriptor 零模板预热：mountTree('__boot_prewarm__', { viewport }) → dispose → disposeAll。
  assert.equal(ctx.state.mountCalls.length, 1);
  assert.equal(ctx.state.mountCalls[0].treeKey, '__boot_prewarm__');
  assert.deepEqual(ctx.state.mountCalls[0].descriptor, { viewport: { width: 390, height: 844, dpr: 2 } });
  assert.deepEqual(Object.keys(ctx.state.mountCalls[0].descriptor), ['viewport'], 'descriptor must be empty except viewport (zero template data)');
  assert.deepEqual(ctx.state.disposeCalls, ['__boot_prewarm__']);
  assert.equal(ctx.state.disposeAllCalls, 1);
  assert.equal(ctx.state.disposedAll, true);
  assert.equal(ctx.state.mounted.size, 0);
  assert.equal(ctx.state.freed, 1);

  assert.deepEqual({ ...result.prewarm }, {
    treeKey: '__boot_prewarm__',
    viewport: { width: 390, height: 844, dpr: 2 },
    abiVersion: 2,
    descriptorNodeCount: 0,
    probeNodeCount: 1,
    status: 0,
    boxCount: 1,
    needsFull: false,
    internedStyleCount: 1,
    disposeResult: true,
    fullCount: 1,
    sessionFreeCount: 1,
    templatesCompiled: 0,
  });
  assert.ok(Object.isFrozen(result.prewarm));
  assert.ok(Object.isFrozen(result.prewarm.viewport));

  assert.equal(result.boundary, BOOT_PREWARM_BOUNDARY);
  assert.equal(result.metrics.bootPrewarmMs, 70);
  assert.equal(result.metrics.wasmLayoutMs, 15);
  assert.equal(result.metrics.wasmFontMs, 20);
  assert.equal(result.metrics.kernelEmptyStepMs, 35);
  assert.equal(result.metrics.moduleLoadMs, 10);
  assert.equal(result.metrics.clock, 'injected');
  assert.equal(result.metrics.layoutExportCount, 37);
  assert.equal(result.metrics.fontExportCount, 18);
  assert.equal(result.metrics.kernelFullSteps, 1);
  assert.equal(result.metrics.kernelBoxCount, 1);
  assert.equal(result.metrics.kernelSessionFreed, true);
  assert.equal(result.metrics.templateDataTouched, false);
  assert.equal(result.metrics.includedIn20msGate, false);
  assert.equal(result.metrics.countedInColdMountSyncMs, false);
  assert.equal(ctx.clockCalls.length, 4);
});

test('M430 factory/moduleLoadMs: createWxEngineBoot captures moduleLoadStartMs, forwards custom viewport/paths/kernel options, log sink throw is swallowed', async () => {
  const clockCalls = [];
  const ticks = [100, 105, 120, 130, 170];
  const clock = {
    now() {
      const value = ticks[clockCalls.length];
      clockCalls.push(value);
      return value;
    },
    source: 'injected',
  };
  const dual = makeDualHost();
  const fake = makeFakeSession();
  const kernelCalls = [];
  const options = {
    host: dual.host,
    clock,
    layoutWasmPath: './wasm/layout_custom.wasm',
    fontWasmPath: 'wasm/font_custom.wasm',
    viewport: { width: 320, height: 568, dpr: 1 },
    kernelSessionOptions: { capacity: 16 },
    log: () => { throw new Error('log sink broke'); },
    createKernelSession: (exportsArg, kernelOpts) => {
      kernelCalls.push([exportsArg, kernelOpts]);
      return fake.session;
    },
    loadFontShaper: (exportsArg) => ({ marker: 'shaper', exports: exportsArg }),
  };
  const controller = createWxEngineBoot(options);
  assert.equal(controller.schemaVersion, WX_ENGINE_BOOT_SCHEMA_VERSION);
  assert.equal(controller.clockSource, 'injected');
  assert.equal(controller.moduleLoadStartMs, 100, 'factory captures moduleLoadStartMs from the clock');
  assert.equal(clockCalls.length, 1);
  const result = await controller.boot();
  assert.equal(result.ok, true);
  assert.equal(result.logLine.startsWith('[audit-wx-engine] boot prewarm ok '), true);
  assert.match(result.logLine, SUCCESS_LOG_RE);
  assert.equal(result.moduleLoadMs, 5);
  assert.equal(result.wasmLayoutMs, 15);
  assert.equal(result.wasmFontMs, 10);
  assert.equal(result.kernelEmptyStepMs, 40);
  assert.equal(result.bootPrewarmMs, 65);
  assert.deepEqual(clockCalls, [100, 105, 120, 130, 170]);

  assert.deepEqual(dual.calls.map(([p]) => p), ['wasm/layout_custom.wasm', 'wasm/font_custom.wasm']);
  assert.equal(result.layout.path, 'wasm/layout_custom.wasm');
  assert.equal(result.font.path, 'wasm/font_custom.wasm');
  assert.deepEqual(fake.state.mountCalls[0].descriptor, { viewport: { width: 320, height: 568, dpr: 1 } });
  assert.deepEqual(kernelCalls[0][1], { capacity: 16 });
});

test('M430 clock formatting: fractional timings round to 3 decimals and the ok log line carries moduleLoadMs/clock', async () => {
  const ctx = makeSuccessOptions({ ticks: [1.23456, 2.5, 4.0004, 10.9999] });
  const result = await bootAuditEngine(ctx.options);
  assert.equal(result.moduleLoadMs, 1.235);
  assert.equal(result.wasmLayoutMs, 1.265);
  assert.equal(result.wasmFontMs, 1.5);
  assert.equal(result.kernelEmptyStepMs, 7);
  assert.equal(result.bootPrewarmMs, 9.765);
  assert.equal(
    result.logLine,
    '[audit-wx-engine] boot prewarm ok bootPrewarmMs=9.765 wasmLayoutMs=1.265 wasmFontMs=1.5 kernelEmptyStepMs=7 moduleLoadMs=1.235 clock=injected',
  );
  assert.equal(ctx.logs.length, 1);
  assert.equal(ctx.logs[0], result.logLine);
});

test('M430 byte injection: layoutBytes/fontBytes feed loader byte fallback with imports forwarded; host path still attempted first', async () => {
  const dual = makeDualHost();
  const layoutBytes = Uint8Array.from([1, 2, 3, 4]);
  const fontBytes = Uint8Array.from([5, 6, 7, 8, 9]);
  const imports = { env: { log: () => 0 } };
  const pathCalls = [];
  const byteCalls = [];
  const pathHost = {
    instantiate(p, imp) {
      pathCalls.push([p, imp]);
      throw new Error('only support file type .wasm or .wasm.br');
    },
  };
  const byteHost = {
    instantiate(buf, imp) {
      byteCalls.push([buf, imp]);
      if (buf === layoutBytes) return { instance: { exports: dual.layoutExports } };
      if (buf === fontBytes) return { instance: { exports: dual.fontExports } };
      throw new Error('unexpected byte buffer');
    },
  };
  const ctx = makeSuccessOptions({
    options: {
      host: pathHost,
      byteHost,
      layoutBytes,
      fontBytes,
      imports,
      allowByteFallback: true,
    },
  });
  const result = await bootAuditEngine(ctx.options);

  assert.equal(result.ok, true);
  assert.deepEqual(pathCalls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.deepEqual(pathCalls.map(([, imp]) => imp), [imports, imports]);
  assert.equal(byteCalls.length, 2);
  assert.equal(byteCalls[0][0], layoutBytes);
  assert.equal(byteCalls[1][0], fontBytes);
  assert.equal(byteCalls[0][1], imports);
  assert.equal(byteCalls[1][1], imports);
  assert.equal(result.layout.mode, 'bytes-fallback');
  assert.equal(result.layout.usedByteFallback, true);
  assert.equal(result.layout.hostKind, 'injected');
  assert.equal(result.layout.hostSource, 'options.byteHost');
  assert.match(result.layout.fallbackReason, /only support file type/);
  assert.equal(result.font.mode, 'bytes-fallback');
  assert.equal(result.font.usedByteFallback, true);
  assert.equal(result.layoutExports, dual.layoutExports);
  assert.equal(result.fontExports, dual.fontExports);
});

test('M430 readBytes injection: per-path bytes source is forwarded to loader fallback; allowByteFallback=false blocks it', async () => {
  const dual = makeDualHost();
  const layoutBytes = Uint8Array.from([10, 11]);
  const fontBytes = Uint8Array.from([12, 13]);
  const readPaths = [];
  const byteCalls = [];
  const context = makeSuccessOptions({
    options: {
      host: { instantiate: () => { throw new Error('path unsupported'); } },
      readBytes(p) {
        readPaths.push(p);
        if (p === 'audit_layout_kernel.wasm') return layoutBytes;
        if (p === 'audit_font_shaper.wasm') return fontBytes;
        throw new Error(`readBytes unexpected path ${p}`);
      },
      byteHost: {
        instantiate(buf, imp) {
          byteCalls.push([buf, imp]);
          if (buf === layoutBytes) return { exports: dual.layoutExports };
          if (buf === fontBytes) return { exports: dual.fontExports };
          throw new Error('unexpected bytes');
        },
      },
    },
  });
  const result = await bootAuditEngine(context.options);
  assert.equal(result.ok, true);
  assert.deepEqual(readPaths, ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.equal(byteCalls.length, 2);
  assert.equal(byteCalls[0][0], layoutBytes);
  assert.equal(byteCalls[1][0], fontBytes);
  assert.equal(result.layout.mode, 'bytes-fallback');
  assert.equal(result.font.mode, 'bytes-fallback');

  // allowByteFallback=false：路径失败即 fail-closed，不读取字节。
  const strictHostCalls = [];
  const strictContext = makeSuccessOptions({
    options: {
      host: {
        instantiate(p, imp) {
          strictHostCalls.push([p, imp]);
          throw new Error('path unsupported');
        },
      },
      readBytes: () => { throw new Error('readBytes must not be called'); },
      allowByteFallback: false,
    },
  });
  await assert.rejects(
    bootAuditEngine(strictContext.options),
    (e) => {
      assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
      assert.equal(e.causeCode, WX_WASM_ERROR_CODES.INSTANTIATE_FAILED);
      assert.ok(e.cause && e.cause.code === WX_WASM_ERROR_CODES.INSTANTIATE_FAILED);
      assert.match(e.message, /path unsupported/);
      assert.equal(e.timingsMs.moduleLoadMs, 10);
      assert.equal(e.timingsMs.wasmLayoutMs, null);
      assert.equal(e.timingsMs.wasmFontMs, null);
      assert.equal(e.timingsMs.kernelEmptyStepMs, null);
      assert.equal(strictContext.logs.length, 1);
      assert.equal(strictContext.logs[0], e.logLine);
      assert.match(e.logLine, FAILURE_LOG_RE);
      assert.ok(!e.logLine.includes('boot prewarm ok'));
      assert.equal(strictHostCalls.length, 1);
      return true;
    },
  );
});

test('M430 custom instantiate injection: validates exports and result shapes fail-closed, enforces package path guard', async () => {
  // 成功：layout 返回 { exports }，font 返回 { instance: { exports } }，均经 validateWasmExports 复核。
  const layoutExports = makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const fontExports = makeFakeExports(AUDIT_FONT_SHAPER_EXPORTS);
  const instantiateCalls = [];
  const fake = makeFakeSession();
  const custom = async (wasmPath, loaderOpts) => {
    instantiateCalls.push([wasmPath, loaderOpts]);
    if (loaderOpts.profile === 'audit-layout-kernel') return { exports: layoutExports };
    if (loaderOpts.profile === 'audit-font-shaper') return { instance: { exports: fontExports } };
    throw new Error(`unexpected profile ${loaderOpts.profile}`);
  };
  const ctx = makeSuccessOptions({
    options: {
      host: undefined,
      instantiate: custom,
      createKernelSession: () => fake.session,
      loadFontShaper: (exportsArg) => ({ exports: exportsArg }),
    },
  });
  const result = await bootAuditEngine(ctx.options);
  assert.equal(result.ok, true);
  assert.deepEqual(instantiateCalls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.equal(instantiateCalls[0][1].profile, 'audit-layout-kernel');
  assert.equal(instantiateCalls[1][1].profile, 'audit-font-shaper');
  assert.equal(result.layout.mode, 'injected');
  assert.equal(result.layout.path, 'audit_layout_kernel.wasm');
  assert.equal(result.layout.exportCount, 37);
  assert.equal(result.font.mode, 'injected');
  assert.equal(result.font.exportCount, 18);
  assert.equal(result.layoutExports, layoutExports);
  assert.equal(result.fontExports, fontExports);

  // 自定义 instantiate 抛错 → 阶段失败且无 ok 行。
  const boomCtx = makeSuccessOptions({ options: { host: undefined, instantiate: async () => { throw new Error('custom boom'); } } });
  await assert.rejects(bootAuditEngine(boomCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.match(e.message, /custom boom/);
    assert.ok(e.cause instanceof Error);
    assert.equal(e.causeCode, undefined);
    assert.equal(boomCtx.logs.length, 1);
    assert.equal(boomCtx.logs[0], e.logLine);
    assert.ok(!e.logLine.includes('boot prewarm ok'));
    return true;
  });

  // 自定义 instantiate 返回缺导出 / 错型导出 → 仍被 validateWasmExports 拦下。
  const missing = makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  delete missing.air_layout_relayout;
  const missingCtx = makeSuccessOptions({ options: { host: undefined, instantiate: async () => ({ exports: missing }) } });
  await assert.rejects(bootAuditEngine(missingCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.MISSING_EXPORTS);
    assert.ok(e.cause.missing.includes('air_layout_relayout'));
    return true;
  });
  const wrongType = { ...makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS), air_layout_relayout: 123 };
  const wrongCtx = makeSuccessOptions({ options: { host: undefined, instantiate: async () => ({ exports: wrongType }) } });
  await assert.rejects(bootAuditEngine(wrongCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.EXPORTS_INVALID);
    return true;
  });

  // 包路径守卫先于任何宿主/自定义 instantiate 调用。
  let guardCalls = 0;
  const guardCtx = makeSuccessOptions({
    options: {
      host: undefined,
      layoutWasmPath: '../evil.wasm',
      instantiate: async () => { guardCalls += 1; return { exports: layoutExports }; },
    },
  });
  await assert.rejects(bootAuditEngine(guardCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.INVALID_PATH);
    assert.equal(guardCalls, 0);
    assert.equal(guardCtx.logs.length, 1);
    assert.ok(!guardCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });
  const queryCtx = makeSuccessOptions({
    options: {
      host: undefined,
      fontWasmPath: 'audit_font_shaper.wasm?v=1',
      instantiate: custom,
    },
  });
  await assert.rejects(bootAuditEngine(queryCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, BOOT_PREWARM_STAGES.WASM_FONT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.INVALID_PATH);
    assert.equal(e.timingsMs.wasmLayoutMs, 15);
    assert.equal(e.timingsMs.wasmFontMs, null);
    return true;
  });
});

test('M430 missing/wrong-type exports fail-closed per stage with failure log and no ok', async () => {
  // layout 缺 air_layout_relayout：宿主只被调用 1 次，font/kernel 阶段不触达。
  const badLayout = makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  delete badLayout.air_layout_relayout;
  const ctx1 = makeSuccessOptions({ hostOverrides: { layoutExports: badLayout } });
  await assert.rejects(bootAuditEngine(ctx1.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.equal(e.name, 'WxEngineBootError');
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.MISSING_EXPORTS);
    assert.ok(e.cause instanceof Error && e.cause.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS);
    assert.ok(Array.isArray(e.cause.missing) && e.cause.missing.includes('air_layout_relayout'));
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: null, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(ctx1.logs.length, 1);
    assert.equal(ctx1.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.startsWith('[audit-wx-engine] boot prewarm failed stage=wasm-layout code=WX_ENGINE_BOOT_WASM_LAYOUT_FAILED'));
    assert.ok(e.logLine.includes('wasmLayoutMs=null wasmFontMs=null kernelEmptyStepMs=null'));
    assert.ok(!e.logLine.includes('boot prewarm ok'));
    assert.equal(ctx1.hostCalls.length, 1);
    assert.equal(ctx1.shaperCalls.length, 0);
    assert.equal(ctx1.kernelCalls.length, 0);
    return true;
  });

  // font 缺 fs_parse_face：layout 阶段已完成并计入 wasmLayoutMs，font 阶段失败。
  const badFont = makeFakeExports(AUDIT_FONT_SHAPER_EXPORTS);
  delete badFont.fs_parse_face;
  const ctx2 = makeSuccessOptions({ hostOverrides: { fontExports: badFont } });
  await assert.rejects(bootAuditEngine(ctx2.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, BOOT_PREWARM_STAGES.WASM_FONT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.MISSING_EXPORTS);
    assert.ok(e.cause.missing.includes('fs_parse_face'));
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: 15, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(ctx2.logs.length, 1);
    assert.equal(ctx2.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.startsWith('[audit-wx-engine] boot prewarm failed stage=wasm-font code=WX_ENGINE_BOOT_WASM_FONT_FAILED'));
    assert.ok(e.logLine.includes('wasmLayoutMs=15 wasmFontMs=null kernelEmptyStepMs=null'));
    assert.ok(!e.logLine.includes('boot prewarm ok'));
    assert.equal(ctx2.hostCalls.length, 2);
    assert.equal(ctx2.shaperCalls.length, 0);
    assert.equal(ctx2.kernelCalls.length, 0);
    return true;
  });

  // 错型导出（air_layout_relayout 非函数）走 WX_WASM_EXPORTS_INVALID。
  const wrongLayout = { ...makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS), air_layout_relayout: 123 };
  const ctx3 = makeSuccessOptions({ hostOverrides: { layoutExports: wrongLayout } });
  await assert.rejects(bootAuditEngine(ctx3.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_LAYOUT_FAILED, BOOT_PREWARM_STAGES.WASM_LAYOUT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.EXPORTS_INVALID);
    assert.equal(ctx3.logs.length, 1);
    assert.ok(!ctx3.logs[0].includes('boot prewarm ok'));
    return true;
  });

  // 错误字体 memory 导出。
  const badMemory = { ...makeFakeExports(AUDIT_FONT_SHAPER_EXPORTS), memory: {} };
  const ctx4 = makeSuccessOptions({ hostOverrides: { fontExports: badMemory } });
  await assert.rejects(bootAuditEngine(ctx4.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, BOOT_PREWARM_STAGES.WASM_FONT)(e));
    assert.equal(e.causeCode, WX_WASM_ERROR_CODES.EXPORTS_INVALID);
    assert.equal(ctx4.kernelCalls.length, 0);
    return true;
  });
});

test('M430 font shaper binding failure fails the wasm-font stage without touching kernel prewarm', async () => {
  const throwCtx = makeSuccessOptions({
    options: {
      loadFontShaper: () => { throw new Error('shaper boom'); },
    },
  });
  await assert.rejects(bootAuditEngine(throwCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, BOOT_PREWARM_STAGES.WASM_FONT)(e));
    assert.match(e.message, /loadFontShaper failed: shaper boom/);
    assert.ok(e.cause instanceof Error && e.cause.message === 'shaper boom');
    assert.equal(e.causeCode, undefined);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: 15, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(throwCtx.logs.length, 1);
    assert.equal(throwCtx.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.includes('wasmLayoutMs=15 wasmFontMs=null'));
    assert.ok(!e.logLine.includes('boot prewarm ok'));
    assert.equal(throwCtx.kernelCalls.length, 0);
    assert.equal(throwCtx.hostCalls.length, 2);
    return true;
  });

  const nullCtx = makeSuccessOptions({
    options: {
      loadFontShaper: () => null,
    },
  });
  await assert.rejects(bootAuditEngine(nullCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.WASM_FONT_FAILED, BOOT_PREWARM_STAGES.WASM_FONT)(e));
    assert.match(e.message, /loadFontShaper must resolve to a shaper object/);
    assert.equal(e.causeCode, undefined);
    assert.equal(nullCtx.kernelCalls.length, 0);
    assert.equal(nullCtx.logs.length, 1);
    assert.ok(!nullCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });
});

test('M430 kernel empty prewarm failure modes fail-closed, clean up the session and never fake ok', async () => {
  const prewarmLogCheck = (ctx, e, expectMessage) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED, BOOT_PREWARM_STAGES.KERNEL_PREWARM)(e));
    assert.match(e.message, expectMessage);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: 15, wasmFontMs: 20, kernelEmptyStepMs: null });
    assert.equal(ctx.logs.length, 1);
    assert.equal(ctx.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.startsWith('[audit-wx-engine] boot prewarm failed stage=kernel-prewarm code=WX_ENGINE_BOOT_KERNEL_PREWARM_FAILED'));
    assert.ok(e.logLine.includes('wasmLayoutMs=15 wasmFontMs=20 kernelEmptyStepMs=null'));
    assert.ok(!e.logLine.includes('boot prewarm ok'));
  };

  const cases = [
    {
      name: 'mountTree throws',
      sessionOverrides: {
        mountTree: (k, d, state) => {
          state.mountCalls.push({ treeKey: k, descriptor: d });
          throw new Error('mount boom');
        },
      },
      expectMessage: /mount boom/,
      cleanup: (ctx) => {
        assert.equal(ctx.state.disposeCalls.length, 1);
        assert.equal(ctx.state.disposeAllCalls, 1);
      },
    },
    {
      name: 'status resync (1)',
      sessionOverrides: {
        mountTree: (k, d, state) => {
          state.mountCalls.push({ treeKey: k, descriptor: d });
          return { status: 1, boxCount: 0, needsFull: true };
        },
      },
      expectMessage: /status=1 \(expected 0\)/,
      cleanup: (ctx) => {
        assert.equal(ctx.state.disposeCalls.length, 1);
        assert.equal(ctx.state.disposeAllCalls, 1);
        assert.equal(ctx.state.mounted.size, 0);
      },
    },
    {
      name: 'boxCount not probe count',
      sessionOverrides: {
        mountTree: (k, d, state) => {
          state.mountCalls.push({ treeKey: k, descriptor: d });
          state.mounted.add(k);
          return { status: 0, boxCount: 2, needsFull: false };
        },
      },
      expectMessage: /boxCount=2 \(expected 1\)/,
      cleanup: (ctx) => assert.equal(ctx.state.disposeAllCalls, 1),
    },
    {
      name: 'needsFull true',
      sessionOverrides: {
        mountTree: (k, d, state) => {
          state.mountCalls.push({ treeKey: k, descriptor: d });
          state.mounted.add(k);
          return { status: 0, boxCount: 1, needsFull: true };
        },
      },
      expectMessage: /needsFull=true \(expected false\)/,
      cleanup: (ctx) => assert.equal(ctx.state.disposeAllCalls, 1),
    },
    {
      name: 'mount result null',
      sessionOverrides: {
        mountTree: (k, d, state) => {
          state.mountCalls.push({ treeKey: k, descriptor: d });
          return null;
        },
      },
      expectMessage: /mountTree result must be an object/,
      cleanup: (ctx) => assert.equal(ctx.state.disposeAllCalls, 1),
    },
    {
      name: 'internedStyleCount not 1',
      sessionOverrides: {
        sessionInfo: () => ({ treeKey: '__boot_prewarm__', live: true, nodeCount: 0, internedStyleCount: 2 }),
      },
      expectMessage: /internedStyleCount=2 \(expected 1 empty style\)/,
      cleanup: (ctx) => assert.equal(ctx.state.disposeAllCalls, 1),
    },
    {
      name: 'dispose returns false',
      sessionOverrides: {
        dispose: (k, state) => {
          state.disposeCalls.push(k);
          return false;
        },
      },
      expectMessage: /dispose\('__boot_prewarm__'\) returned false \(expected true\)/,
      cleanup: (ctx) => assert.ok(ctx.state.disposeAllCalls >= 1),
    },
    {
      name: 'sessionInfo non-null after dispose',
      sessionOverrides: {
        sessionInfo: (k, state, def) => (state.disposeCalls.length > 0 ? { treeKey: k, internedStyleCount: 1 } : def(k)),
      },
      expectMessage: /sessionInfo after dispose must be null/,
      cleanup: (ctx) => assert.ok(ctx.state.disposeAllCalls >= 1),
    },
    {
      name: 'stats.fullCount not 1',
      sessionOverrides: { stats: () => ({ fullCount: 0, sessionFreeCount: 1 }) },
      expectMessage: /stats\.fullCount=0 \(expected 1 empty FULL step\)/,
      cleanup: (ctx) => assert.ok(ctx.state.disposeAllCalls >= 1),
    },
    {
      name: 'stats.sessionFreeCount not 1',
      sessionOverrides: { stats: () => ({ fullCount: 1, sessionFreeCount: 0 }) },
      expectMessage: /stats\.sessionFreeCount=0 \(expected 1 freed session\)/,
      cleanup: (ctx) => assert.ok(ctx.state.disposeAllCalls >= 1),
    },
    {
      name: 'stats missing',
      sessionOverrides: { stats: () => null },
      expectMessage: /kernel session stats missing/,
      cleanup: (ctx) => assert.ok(ctx.state.disposeAllCalls >= 1),
    },
  ];

  for (const c of cases) {
    const ctx = makeSuccessOptions({ sessionOverrides: c.sessionOverrides });
    await assert.rejects(bootAuditEngine(ctx.options), (e) => {
      prewarmLogCheck(ctx, e, c.expectMessage);
      c.cleanup(ctx);
      return true;
    }, c.name);
  }

  // createKernelSession 抛错：无 session 可清理，仍输出 failed 行。
  const createCtx = makeSuccessOptions({
    options: {
      createKernelSession: () => { throw new Error('session boom'); },
    },
  });
  await assert.rejects(bootAuditEngine(createCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED, BOOT_PREWARM_STAGES.KERNEL_PREWARM)(e));
    assert.match(e.message, /createKernelSession failed: session boom/);
    assert.ok(e.cause instanceof Error);
    assert.equal(e.causeCode, undefined);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: 15, wasmFontMs: 20, kernelEmptyStepMs: null });
    assert.equal(createCtx.logs.length, 1);
    assert.equal(createCtx.logs[0], e.logLine);
    assert.ok(!createCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });

  // session 缺 disposeAll() 方法：fail-closed。
  const incompleteCtx = makeSuccessOptions({
    options: {
      createKernelSession: () => ({
        mountTree: () => ({ status: 0, boxCount: 1, needsFull: false }),
        sessionInfo: () => null,
        dispose: () => true,
      }),
    },
  });
  await assert.rejects(bootAuditEngine(incompleteCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED, BOOT_PREWARM_STAGES.KERNEL_PREWARM)(e));
    assert.match(e.message, /kernel session is missing disposeAll\(\)/);
    assert.equal(incompleteCtx.logs.length, 1);
    assert.ok(!incompleteCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });

  const nonObjectCtx = makeSuccessOptions({ options: { createKernelSession: () => null } });
  await assert.rejects(bootAuditEngine(nonObjectCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.KERNEL_PREWARM_FAILED, BOOT_PREWARM_STAGES.KERNEL_PREWARM)(e));
    assert.match(e.message, /createKernelSession must return a session object/);
    return true;
  });
});

test('M430 clock failures fail-closed at stage=clock with truthful partial timings and no fabricated zeros', async () => {
  // 非有限读数（bootStart）。
  const nanCtx = makeSuccessOptions({ options: { clock: { now: () => Number.NaN, source: 'injected' } } });
  await assert.rejects(bootAuditEngine(nanCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, BOOT_PREWARM_STAGES.CLOCK)(e));
    assert.match(e.message, /finite number/);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: null, wasmLayoutMs: null, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(nanCtx.logs.length, 1);
    assert.equal(nanCtx.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.startsWith('[audit-wx-engine] boot prewarm failed stage=clock code=WX_ENGINE_BOOT_CLOCK_INVALID'));
    assert.ok(e.logLine.includes('wasmLayoutMs=null wasmFontMs=null kernelEmptyStepMs=null'));
    assert.ok(!e.logLine.includes('boot prewarm ok'));
    assert.equal(nanCtx.hostCalls.length, 0);
    return true;
  });

  // 时钟回退：layout 完成后 elapsed 为负 → stage=clock，已测分项保留、未测为 null。
  const backwardCtx = makeSuccessOptions({ ticks: [10, 5] });
  await assert.rejects(bootAuditEngine(backwardCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, BOOT_PREWARM_STAGES.CLOCK)(e));
    assert.match(e.message, /wasmLayoutMs must be finite and >= 0/);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: 10, wasmLayoutMs: null, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(backwardCtx.hostCalls.length, 1);
    assert.equal(backwardCtx.kernelCalls.length, 0);
    assert.equal(backwardCtx.logs.length, 1);
    assert.equal(backwardCtx.logs[0], e.logLine);
    assert.match(e.logLine, FAILURE_LOG_RE);
    assert.ok(e.logLine.includes('moduleLoadMs=10'));
    assert.ok(e.logLine.includes('wasmLayoutMs=null'));
    assert.ok(!backwardCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });

  // moduleLoadStartMs 晚于 bootStart。
  const futureStartCtx = makeSuccessOptions({ options: { moduleLoadStartMs: 100 } });
  await assert.rejects(bootAuditEngine(futureStartCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, BOOT_PREWARM_STAGES.CLOCK)(e));
    assert.match(e.message, /moduleLoadMs must be finite and >= 0/);
    assert.deepEqual({ ...e.timingsMs }, { moduleLoadMs: null, wasmLayoutMs: null, wasmFontMs: null, kernelEmptyStepMs: null });
    assert.equal(futureStartCtx.hostCalls.length, 0);
    assert.equal(futureStartCtx.logs.length, 1);
    assert.ok(!futureStartCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });

  // clock.now() 抛错。
  const throwClockCtx = makeSuccessOptions({
    options: {
      clock: {
        now() { throw new Error('clock boom'); },
        source: 'injected',
      },
    },
  });
  await assert.rejects(bootAuditEngine(throwClockCtx.options), (e) => {
    assert.ok(isBootError(WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID, BOOT_PREWARM_STAGES.CLOCK)(e));
    assert.match(e.message, /clock\.now\(\) threw: clock boom/);
    assert.ok(e.cause instanceof Error && e.cause.message === 'clock boom');
    assert.equal(throwClockCtx.logs.length, 1);
    assert.ok(!throwClockCtx.logs[0].includes('boot prewarm ok'));
    return true;
  });

  // 工厂创建时若需从时钟取 moduleLoadStartMs 且读数非法 → 同步抛 CLOCK_INVALID。
  assert.throws(
    () => createWxEngineBoot({ clock: { now: () => Number.NaN, source: 'injected' }, log: () => {} }),
    (e) => e instanceof WxEngineBootError
      && e.code === WX_ENGINE_BOOT_ERROR_CODES.CLOCK_INVALID
      && e.stage === BOOT_PREWARM_STAGES.CLOCK
      && e.ok === false
      && e.errCode === e.code,
  );

  // 函数形式时钟 + 显式 moduleLoadStartMs 可用，source 记为 injected。
  let functionClockTick = 0;
  const fnTicks = [10, 20, 30, 50];
  const fnCtx = makeSuccessOptions({
    options: {
      clock: () => fnTicks[functionClockTick++],
    },
  });
  const fnResult = await bootAuditEngine(fnCtx.options);
  assert.equal(fnResult.clock, 'injected');
  assert.equal(fnResult.bootPrewarmMs, 40);
  assert.equal(functionClockTick, 4);
});

test('M430 options validation matrix fails closed with INVALID_OPTIONS before touching host or clock', async () => {
  const base = Object.freeze({ clock: Object.freeze({ now: () => 0, source: 'injected' }), moduleLoadStartMs: 0 });
  const cases = [
    ['null options', null],
    ['array options', []],
    ['string options', 'nope'],
    ['number options', 42],
    ['date options', new Date()],
    ['empty layoutWasmPath', { ...base, layoutWasmPath: '' }],
    ['non-string layoutWasmPath', { ...base, layoutWasmPath: 5 }],
    ['empty fontWasmPath', { ...base, fontWasmPath: '' }],
    ['non-string fontWasmPath', { ...base, fontWasmPath: {} }],
    ['non-object viewport', { ...base, viewport: 'x' }],
    ['viewport width 0', { ...base, viewport: { width: 0 } }],
    ['viewport width negative', { ...base, viewport: { width: -1 } }],
    ['viewport height NaN', { ...base, viewport: { height: Number.NaN } }],
    ['viewport dpr 0', { ...base, viewport: { dpr: 0 } }],
    ['host without instantiate', { ...base, host: {} }],
    ['host instantiate non-function', { ...base, host: { instantiate: 1 } }],
    ['byteHost without instantiate', { ...base, byteHost: {} }],
    ['bogus hostKind', { ...base, hostKind: 'bogus' }],
    ['hostKind without host', { ...base, hostKind: 'injected' }],
    ['bogus mode', { ...base, mode: 'bogus' }],
    ['imports array', { ...base, imports: [] }],
    ['imports null', { ...base, imports: null }],
    ['readBytes non-function', { ...base, readBytes: 'x' }],
    ['fetch non-function', { ...base, fetch: 1 }],
    ['allowByteFallback non-boolean', { ...base, allowByteFallback: 'yes' }],
    ['layoutBytes invalid', { ...base, layoutBytes: 'not-bytes' }],
    ['fontBytes invalid', { ...base, fontBytes: {} }],
    ['instantiate non-function', { ...base, instantiate: 1 }],
    ['createKernelSession non-function', { ...base, createKernelSession: 1 }],
    ['loadFontShaper non-function', { ...base, loadFontShaper: 1 }],
    ['log non-function', { ...base, log: 1 }],
    ['kernelSessionOptions array', { ...base, kernelSessionOptions: [] }],
    ['kernelSessionOptions string', { ...base, kernelSessionOptions: 'x' }],
    ['moduleLoadStartMs NaN', { ...base, moduleLoadStartMs: Number.NaN }],
    ['moduleLoadStartMs string', { ...base, moduleLoadStartMs: '0' }],
    ['clock string', { ...base, clock: 'bad' }],
    ['clock object without now', { ...base, clock: { now: 1 } }],
    ['clock source empty', { ...base, clock: { now: () => 0, source: '' } }],
  ];
  for (const [name, options] of cases) {
    assert.throws(
      () => createWxEngineBoot(options),
      (e) => e instanceof WxEngineBootError
        && e.code === WX_ENGINE_BOOT_ERROR_CODES.INVALID_OPTIONS
        && e.errCode === e.code
        && e.stage === BOOT_PREWARM_STAGES.OPTIONS
        && e.ok === false,
      `createWxEngineBoot must reject ${name}`,
    );
    await assert.rejects(
      bootAuditEngine(options),
      (e) => e instanceof WxEngineBootError
        && e.code === WX_ENGINE_BOOT_ERROR_CODES.INVALID_OPTIONS
        && e.stage === BOOT_PREWARM_STAGES.OPTIONS,
      `bootAuditEngine must reject ${name}`,
    );
  }

  // 无效选项不得触发时钟或宿主（先校验选项，后读取 moduleLoadStartMs）。
  let clockCalls = 0;
  let hostCalls = 0;
  assert.throws(
    () => createWxEngineBoot({
      clock: { now: () => { clockCalls += 1; return 0; }, source: 'injected' },
      host: { instantiate: () => { hostCalls += 1; return {}; } },
      layoutWasmPath: '',
    }),
    isBootError(WX_ENGINE_BOOT_ERROR_CODES.INVALID_OPTIONS, BOOT_PREWARM_STAGES.OPTIONS),
  );
  assert.equal(clockCalls, 0);
  assert.equal(hostCalls, 0);
});

test('M430 real Node prewarm: committed dist wasm pair via loader bytes fallback and primary bytes mode (no simulator/browser)', async () => {
  assert.ok(fs.existsSync(LAYOUT_WASM_PATH), 'committed layout kernel dist wasm must exist');
  assert.ok(fs.existsSync(FONT_WASM_PATH), 'committed font shaper dist wasm must exist');

  // (a) bytes fallback：注入只拒路径的假 WXWebAssembly 宿主 + 真实 dist 字节 + 真实 WebAssembly。
  const readPaths = [];
  const pathHostCalls = [];
  const logs = [];
  const readBytes = (p) => {
    readPaths.push(p);
    if (p === 'audit_layout_kernel.wasm') return fs.readFileSync(LAYOUT_WASM_PATH);
    if (p === 'audit_font_shaper.wasm') return fs.readFileSync(FONT_WASM_PATH);
    throw new Error(`unexpected wasm path ${p}`);
  };
  const fallbackResult = await bootAuditEngine({
    host: {
      instantiate(p, imports) {
        pathHostCalls.push([p, imports]);
        throw new Error('only support file type .wasm or .wasm.br');
      },
    },
    readBytes,
    log: (line) => logs.push(line),
  });

  assert.equal(fallbackResult.ok, true);
  assert.deepEqual(readPaths, ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.deepEqual(pathHostCalls.map(([p]) => p), ['audit_layout_kernel.wasm', 'audit_font_shaper.wasm']);
  assert.equal(fallbackResult.layout.mode, 'bytes-fallback');
  assert.equal(fallbackResult.layout.usedByteFallback, true);
  assert.equal(fallbackResult.layout.hostKind, 'webassembly');
  assert.equal(fallbackResult.layout.hostSource, 'WebAssembly');
  assert.match(fallbackResult.layout.fallbackReason, /only support file type/);
  assert.equal(fallbackResult.layout.exportCount, 37);
  assert.equal(fallbackResult.layout.expectedExportCount, 37);
  assert.equal(fallbackResult.layout.requiredExportCount, 35);
  assert.deepEqual([...fallbackResult.layout.exportNames].sort(), [...AUDIT_LAYOUT_KERNEL_EXPORTS].sort());
  assert.equal(fallbackResult.font.mode, 'bytes-fallback');
  assert.equal(fallbackResult.font.usedByteFallback, true);
  assert.equal(fallbackResult.font.hostKind, 'webassembly');
  assert.equal(fallbackResult.font.exportCount, 18);
  assert.equal(fallbackResult.font.expectedExportCount, 18);
  assert.equal(fallbackResult.font.requiredExportCount, 15);
  assert.deepEqual([...fallbackResult.font.exportNames].sort(), [...AUDIT_FONT_SHAPER_EXPORTS].sort());

  // 真实导出对象与 FontShaper 绑定可用（引擎级复用，不二次实例化）。
  assert.equal(typeof fallbackResult.layoutExports.air_layout_abi_version, 'function');
  assert.equal(typeof fallbackResult.layoutExports.air_layout_session_new, 'function');
  assert.equal(typeof fallbackResult.layoutExports.air_layout_session_free, 'function');
  assert.equal(typeof fallbackResult.layoutExports.air_layout_set_tree, 'function');
  assert.equal(typeof fallbackResult.layoutExports.air_layout_relayout, 'function');
  for (const legacy of ['audit_session_new', 'audit_session_free', 'audit_step', 'audit_output_ptr']) {
    assert.equal(Object.prototype.hasOwnProperty.call(fallbackResult.layoutExports, legacy), false, `legacy v1 export ${legacy} must be absent`);
  }
  assert.ok(fallbackResult.layoutExports.memory.buffer.byteLength > 0);
  assert.ok(fallbackResult.fontShaper instanceof AirFontShaper);
  assert.equal(typeof fallbackResult.fontShaper.toMetricsProvider, 'function');
  assert.equal(fallbackResult.fontShaper.exports, fallbackResult.fontExports);
  assert.equal(typeof fallbackResult.fontExports.fs_parse_face, 'function');

  // 真实内核 v2 零模板探针预热：1 节点合成探针 / status 0 / boxCount 1 / internedStyleCount 1 / free 释放。
  assert.equal(fallbackResult.prewarm.treeKey, '__boot_prewarm__');
  assert.deepEqual({ ...fallbackResult.prewarm.viewport }, { width: 390, height: 844, dpr: 2 });
  assert.equal(fallbackResult.prewarm.abiVersion, 2);
  assert.equal(fallbackResult.prewarm.descriptorNodeCount, 0);
  assert.equal(fallbackResult.prewarm.probeNodeCount, 1);
  assert.equal(fallbackResult.prewarm.status, 0);
  assert.equal(fallbackResult.prewarm.boxCount, 1);
  assert.equal(fallbackResult.prewarm.needsFull, false);
  assert.equal(fallbackResult.prewarm.internedStyleCount, 1);
  assert.equal(fallbackResult.prewarm.disposeResult, true);
  assert.equal(fallbackResult.prewarm.fullCount, 1);
  assert.equal(fallbackResult.prewarm.sessionFreeCount, 1);
  assert.equal(fallbackResult.prewarm.templatesCompiled, 0);
  assert.equal(fallbackResult.boundary.templateDataTouched, false);
  assert.equal(fallbackResult.boundary.glyphAtlasBuilt, false);
  assert.equal(fallbackResult.boundary.includedIn20msGate, false);
  assert.equal(fallbackResult.boundary.countedInColdMountSyncMs, false);
  assert.equal(fallbackResult.boundary.completedBeforeFirstMount, true);

  for (const value of [fallbackResult.moduleLoadMs, fallbackResult.wasmLayoutMs, fallbackResult.wasmFontMs, fallbackResult.kernelEmptyStepMs, fallbackResult.bootPrewarmMs]) {
    assert.ok(typeof value === 'number' && Number.isFinite(value) && value >= 0, `timing must be finite non-negative, got ${value}`);
  }
  const stageSum = fallbackResult.wasmLayoutMs + fallbackResult.wasmFontMs + fallbackResult.kernelEmptyStepMs;
  assert.ok(Math.abs(fallbackResult.bootPrewarmMs - stageSum) <= 0.01, `bootPrewarmMs ${fallbackResult.bootPrewarmMs} must equal sum of stage timings ${stageSum} (rounding tolerance)`);
  assert.ok(['performance', 'date'].includes(fallbackResult.clock));
  assert.equal(logs.length, 1);
  assert.equal(logs[0], fallbackResult.logLine);
  assert.match(fallbackResult.logLine, SUCCESS_LOG_RE);
  assert.ok(logs[0].startsWith(`[audit-wx-engine] boot prewarm ok bootPrewarmMs=${fallbackResult.bootPrewarmMs} `));
  assert.ok(logs[0].includes(`wasmLayoutMs=${fallbackResult.wasmLayoutMs}`));
  assert.ok(logs[0].includes(`wasmFontMs=${fallbackResult.wasmFontMs}`));
  assert.ok(logs[0].includes(`kernelEmptyStepMs=${fallbackResult.kernelEmptyStepMs}`));
  assert.ok(logs[0].includes(`moduleLoadMs=${fallbackResult.moduleLoadMs}`));
  assert.ok(logs[0].endsWith(`clock=${fallbackResult.clock}`));

  // (b) 主字节模式：Node 无 WXWebAssembly 时 loader 自动走标准 WebAssembly 字节主模式。
  const primaryLogs = [];
  const primaryResult = await bootAuditEngine({
    readBytes,
    log: (line) => primaryLogs.push(line),
  });
  assert.equal(primaryResult.ok, true);
  assert.equal(primaryResult.layout.mode, 'bytes');
  assert.equal(primaryResult.layout.usedByteFallback, false);
  assert.equal(primaryResult.layout.hostKind, 'webassembly');
  assert.equal(primaryResult.layout.hostSource, 'WebAssembly');
  assert.equal(primaryResult.layout.fallbackReason, null);
  assert.equal(primaryResult.font.mode, 'bytes');
  assert.equal(primaryResult.font.usedByteFallback, false);
  assert.equal(primaryResult.prewarm.status, 0);
  assert.equal(primaryResult.prewarm.boxCount, 1);
  assert.equal(primaryResult.prewarm.abiVersion, 2);
  assert.equal(primaryResult.prewarm.probeNodeCount, 1);
  assert.equal(primaryResult.prewarm.internedStyleCount, 1);
  assert.equal(primaryResult.prewarm.disposeResult, true);
  assert.equal(primaryResult.prewarm.fullCount, 1);
  assert.equal(primaryResult.prewarm.sessionFreeCount, 1);
  assert.equal(primaryLogs.length, 1);
  assert.equal(primaryLogs[0], primaryResult.logLine);
  assert.match(primaryResult.logLine, SUCCESS_LOG_RE);
});

test('M430 source hygiene and platform boundaries: pure LF, zero node: imports, no eval/Function/TextEncoder/browser globals', () => {
  const srcPath = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-engine-boot.mjs');
  const raw = fs.readFileSync(srcPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'must be pure LF');
  assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, 'no node: imports');
  assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, 'no eval(');
  assert.equal(/\bnew\s+Function\b/.test(raw), false, 'no new Function');
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, 'no TextEncoder/TextDecoder');
  assert.equal(/\binstantiateStreaming\b/.test(raw), false, 'no streaming instantiate');
  assert.equal(/\b(?:window|document)\b/.test(raw), false, 'no browser globals');
  assert.ok(raw.includes("from './wx-wasm-loader.mjs'"), 'must reuse M424 wx-wasm-loader');
  assert.equal(raw.includes("from '../../../kernel/session.mjs'"), false, 'must not import legacy v1 kernel/session.mjs');
  assert.ok(raw.includes("from '../../air-font/font-shaper.mjs'"), 'must reuse canonical air-font shaper loader');
  for (const v2Name of ['air_layout_abi_version', 'air_layout_session_new', 'air_layout_set_tree', 'air_layout_relayout', 'air_layout_session_free']) {
    assert.ok(raw.includes(v2Name), `must use v2 ABI call ${v2Name}`);
  }
  for (const legacyName of ['audit_session_new', 'audit_session_free', 'audit_step', 'audit_output_stride', 'audit_line_output_ptr']) {
    assert.equal(raw.includes(legacyName), false, `must not reference removed v1 export ${legacyName}`);
  }
  assert.ok(raw.includes('cleanPackageWasmPath'), 'package path guard must be applied');
  assert.ok(raw.includes('instantiateWxWasm'), 'default wasm instantiate must be M424 loader');
  assert.ok(raw.includes('createV2KernelPrewarmSession'), 'default kernel session builder must use v2 prewarm session');
  assert.ok(raw.includes('loadFontShaper'), 'default font shaper binding must be loadFontShaper');
  assert.ok(raw.includes('export async function bootAuditEngine'));
  assert.ok(raw.includes('export function createWxEngineBoot'));
  assert.ok(raw.includes('WX_ENGINE_BOOT_EVIDENCE_LAYER'), 'evidence layer must be declared');
  // 证据层级诚实声明：不把 Node/L1 单测写成 L3/L4 结论。
  assert.ok(raw.includes('L1-static-host-shim'));
  assert.ok(/L3/.test(raw) && /L4/.test(raw), 'must document L3/L4 evidence boundary');
});
