// M966 boot/frame phase timing: lastFrame.layoutMs non-null + bootTotalMs/layoutFirstMs (pure Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createFetchTable,
  createStubAssemblyFactory,
  createStubPresenterFactory,
  readCoreWasm,
  readFontShaperWasm,
  buildTestTtf,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const BASE = 'https://games.test/perf-timing/index.html';
const DOM_HTML = '<html><body><div id="box" style="width:120px;height:40px">hi</div></body></html>';
const EMPTY_PREBAKE = (() => {
  const baked = bakeCssTextsToPrecompiledTable([]);
  return { rules: baked.bytes, keyframes: baked.keyframes };
})();
const CORE_WASM = readCoreWasm();
const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

function makeFakeClockBoot(options = {}) {
  let sourceNow = options.startTime === undefined ? 1000 : options.startTime;
  const clockState = { get now() { return sourceNow; }, set now(v) { sourceNow = v; }, advance(d) { sourceNow += d; } };
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost();
  const layoutDurations = options.layoutDurations || [7];
  let layoutCallIndex = 0;
  const stubAssembly = options.stubAssembly || createStubAssemblyFactory({
    skipLayout: options.skipLayout === true,
    onLayout: options.onLayout || ((nodes, record, root) => {
      if (options.noAdvanceOnLayout) return;
      const delta = layoutDurations[Math.min(layoutCallIndex, layoutDurations.length - 1)];
      layoutCallIndex += 1;
      sourceNow += delta;
    }),
    onRenderFrame: options.onRenderFrame,
  });
  const bootOptions = {
    html: options.html || DOM_HTML,
    mode: options.mode || 'webgl2',
    deps: { createAssembly: stubAssembly },
  };
  if (options.mode === 'webgl2' && options.usePresenter !== false) {
    bootOptions.deps.createPresenter = createStubPresenterFactory();
  }
  if (options.virtualTime !== undefined) bootOptions.virtualTime = options.virtualTime;
  if (options.clock !== undefined) bootOptions.clock = options.clock;
  if (!options.useDepsNow) bootOptions.now = () => sourceNow;
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: DOM_HTML }).fetchText,
    deps: options.useDepsNow ? { now: () => sourceNow } : undefined,
    options: bootOptions,
  });
  return { boot, clockState, stubAssembly, envBundle, hostBundle };
}

function assertFiniteNonNeg(value, label) {
  assert.equal(typeof value, 'number', `${label} must be a number`);
  assert.ok(Number.isFinite(value) && value >= 0, `${label} must be finite >= 0, got ${String(value)}`);
}

function assertTimingSummaryShape(timing, label) {
  assert.ok(timing && typeof timing === 'object', `${label} timing object present`);
  for (const key of ['bootTotalMs', 'bootMs']) {
    assertFiniteNonNeg(timing[key], `${label}.timing.${key}`);
  }
  for (const key of ['bootPrewarmMs', 'mountMs', 'firstFrameMs', 'layoutFirstMs']) {
    assert.ok(Object.prototype.hasOwnProperty.call(timing, key), `${label}.timing has ${key}`);
  }
}

test('m966 lastFrame.layoutMs equals fake clock delta inside layout hook and updates per frame', async () => {
  const { boot } = makeFakeClockBoot({ layoutDurations: [7, 13, 4] });
  try {
    await boot.init();
    const f1 = boot.render(1000);
    assert.equal(f1.rendered, true);
    assert.equal(f1.layoutMs, 7);
    assert.equal(f1.layoutRan, true);
    assert.equal(boot.lastFrame.layoutMs, 7);

    const diag1 = boot.getDiagnostics();
    assert.equal(diag1.lastFrame.layoutMs, 7);
    assert.equal(diag1.lastFrame.layoutRan, true);
    assertTimingSummaryShape(diag1.timing, 'diag1');
    assertTimingSummaryShape(diag1.lastFrame.timing, 'diag1.lastFrame');
    assert.equal(diag1.timing.layoutFirstMs, 7);
    assert.equal(diag1.timing.layoutLastMs, 7);
    assert.equal(diag1.timing.layoutMs, 7);
    assertTimingSummaryShape(diag1.assembly.stats.timing, 'diag1.assembly.stats');
    assertTimingSummaryShape(diag1.assembly.diagnostics.timing, 'diag1.assembly.diagnostics');
    assert.equal(diag1.assembly.stats.timing.layoutFirstMs, 7);
    assert.equal(diag1.assembly.stats.timing.layoutMs, 7);
    assertFiniteNonNeg(diag1.assembly.stats.lastFrame.layoutMs, 'assembly.stats.lastFrame.layoutMs');
    assertFiniteNonNeg(diag1.assembly.diagnostics.lastFrame.layoutMs, 'assembly.diagnostics.lastFrame.layoutMs');

    // Second frame lays out again with a different duration (13ms).
    const f2 = boot.render(1013);
    assert.equal(f2.layoutMs, 13);
    assert.equal(f2.layoutRan, true);
    assert.equal(boot.lastFrame.layoutMs, 13);
    assert.equal(boot.getDiagnostics().lastFrame.layoutMs, 13);
    assert.equal(boot.getDiagnostics().timing.layoutFirstMs, 7, 'layoutFirstMs stays pinned to the first layout');
    assert.equal(boot.getDiagnostics().timing.layoutLastMs, 13);
  } finally {
    boot.dispose();
  }
});

test('m966 frames that skip layout report layoutMs 0 with layoutRan false and keep finite numbers', async () => {
  const { boot } = makeFakeClockBoot({ skipLayout: true });
  try {
    await boot.init();
    const f1 = boot.render(1000);
    assert.equal(f1.layoutMs, 0);
    assert.equal(f1.layoutRan, false);
    assert.equal(boot.getDiagnostics().lastFrame.layoutMs, 0);
    assert.equal(boot.getDiagnostics().lastFrame.layoutRan, false);
    assertTimingSummaryShape(boot.getDiagnostics().timing, 'skipLayout');
    assertFiniteNonNeg(boot.getDiagnostics().lastFrame.frameMs, 'lastFrame.frameMs');
  } finally {
    boot.dispose();
  }
});

test('m966 bootTotalMs uses raw monotonic wall clock (latched on first presented frame) even in virtualTime mode', async () => {
  let sourceNow = 5000;
  const html = '<html><body><p>virtual</p></body></html>';
  const envBundle = createFakeEnv();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: html }).fetchText,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 5000,
      now: () => sourceNow,
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    // Simulate 120ms of pre-init + 45ms of in-init raw wall work before first frame.
    sourceNow += 120;
    await boot.init();
    sourceNow += 45;
    const f1 = boot.render(); // no explicit ts -> virtual clock stays pinned at 5000
    assert.equal(f1.rendered, true);
    assert.equal(boot.getVirtualTime(), 5000, 'virtual clock remains pinned');
    const t1 = boot.getDiagnostics().timing;
    assertFiniteNonNeg(t1.bootTotalMs, 'timing.bootTotalMs');
    assert.equal(t1.bootTotalMs, t1.bootMs);
    assert.equal(t1.bootTotalMs, 165, 'bootTotalMs measures exact raw wall span (120+45ms) even in virtualTime mode');

    // Later huge raw source jump must not change the latched first-frame bootTotalMs.
    sourceNow += 100000;
    boot.render();
    const t2 = boot.getDiagnostics().timing;
    assert.equal(t2.bootTotalMs, t1.bootTotalMs, 'bootTotalMs latched at first presented frame');
  } finally {
    boot.dispose();
  }
});

test('m966 assembly mount/firstFrame timings and build/upload/draw passthrough are preserved', async () => {
  let sourceNow = 2000;
  const html = '<html><body><div>mount</div></body></html>';
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: html }).fetchText,
    shaperWasmBytes: readFontShaperWasm(),
    fontBytes: buildTestTtf(),
    options: { html, mode: 'webgl2', bootPrewarmMs: 12.5, now: () => sourceNow, prebake: EMPTY_PREBAKE, coreWasm: CORE_WASM },
  });
  try {
    await boot.init();
    // Advance raw source by 40ms before first frame.
    sourceNow += 40;
    const first = boot.render(sourceNow);
    assert.equal(first.rendered, true);
    assertFiniteNonNeg(first.layoutMs, 'first.layoutMs');
    assertFiniteNonNeg(first.frameMs, 'first.frameMs');
    if (first.assembly.buildMs !== null && first.assembly.buildMs !== undefined) {
      assert.equal(first.buildMs, first.assembly.buildMs, 'buildMs passthrough');
    }
    if (first.assembly.drawMs !== null && first.assembly.drawMs !== undefined) {
      assert.equal(first.drawMs, first.assembly.drawMs, 'drawMs passthrough');
    }
    if (first.assembly.uploadMs !== null && first.assembly.uploadMs !== undefined) {
      assert.equal(first.uploadMs, first.assembly.uploadMs, 'uploadMs passthrough');
    }

    const diag = boot.getDiagnostics();
    const timing = diag.assembly.stats.timing;
    assertTimingSummaryShape(timing, 'real-assembly.stats');
    assert.ok(typeof timing.mountMs === 'number' || timing.mountMs === null);
    assert.ok(timing.bootPrewarmMs === null || timing.bootPrewarmMs === 12.5, `bootPrewarmMs preserved (got ${timing.bootPrewarmMs})`);
    assert.ok(timing.firstFrameMs === null || typeof timing.firstFrameMs === 'number');
    assertFiniteNonNeg(timing.layoutFirstMs, 'timing.layoutFirstMs');
    assertFiniteNonNeg(diag.assembly.stats.lastFrame.layoutMs, 'real assembly.stats.lastFrame.layoutMs');
    assertFiniteNonNeg(diag.assembly.diagnostics.lastFrame.layoutMs, 'real assembly.diagnostics.lastFrame.layoutMs');
    assert.deepEqual(validateDiagnosticsSnapshot(boot.runtimeHandle.diagnostics()), { ok: true, errors: [] });

    // Clean second frame: runtime's lastFrame stays valid, boot lastFrame.layoutMs stays a finite number.
    const second = boot.render(sourceNow + 16);
    assert.equal(second.rendered, false);
    assert.equal(second.assembly.reason, 'clean');
    assertFiniteNonNeg(second.layoutMs, 'clean frame layoutMs');
    assert.equal(second.layoutRan, false);
    const diag2 = boot.getDiagnostics();
    assertFiniteNonNeg(diag2.lastFrame.layoutMs, 'clean diag.lastFrame.layoutMs');
    assertFiniteNonNeg(diag2.assembly.stats.lastFrame.layoutMs, 'clean assembly.stats.lastFrame.layoutMs');
    assert.deepEqual(validateDiagnosticsSnapshot(diag2.assembly.diagnostics), { ok: true, errors: [] });
  } finally {
    boot.dispose();
  }
});

test('m966 published __audit diagnostics snapshot carries non-null layoutMs and bootTotalMs/layoutFirstMs', async () => {
  const html = '<html><body><div class="a">live audit</div></body></html>';
  const envBundle = createFakeEnv();
  envBundle.env.globalThis = {};
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: html }).fetchText,
    shaperWasmBytes: readFontShaperWasm(),
    fontBytes: buildTestTtf(),
    options: { html, mode: 'webgl2', prebake: EMPTY_PREBAKE, coreWasm: CORE_WASM },
  });
  try {
    await boot.init();
    boot.render();
    const published = envBundle.env.globalThis.__audit;
    assert.ok(published && typeof published === 'object', 'publishDiagnostics reached env.globalThis.__audit');
    assert.deepEqual(validateDiagnosticsSnapshot(published), { ok: true, errors: [] });
    assertFiniteNonNeg(published.lastFrame.layoutMs, '__audit.lastFrame.layoutMs');
    assertTimingSummaryShape(published.timing, '__audit');
    assertFiniteNonNeg(published.timing.layoutFirstMs, '__audit.timing.layoutFirstMs');
  } finally {
    boot.dispose();
  }
});

test('m966 hostile clock functions and throwing/Symbol/NaN result getters never throw and fall back to finite numbers', async () => {
  // 1. Clock throws NaN / throws Error on every call.
  let calls = 0;
  const throwingClock = () => {
    calls += 1;
    if (calls % 3 === 0) return Number.NaN;
    if (calls % 3 === 1) throw new Error('clock boom');
    return Infinity;
  };
  const boot1 = makeFakeClockBoot({ clock: throwingClock, startTime: 0 });
  try {
    await boot1.boot.init();
    const f1 = boot1.boot.render(16);
    assertFiniteNonNeg(f1.layoutMs, 'hostile clock layoutMs');
    assertFiniteNonNeg(boot1.boot.getDiagnostics().lastFrame.layoutMs, 'hostile clock diag.lastFrame.layoutMs');
    assertFiniteNonNeg(boot1.boot.getDiagnostics().timing.bootTotalMs, 'hostile clock bootTotalMs');
    assertFiniteNonNeg(boot1.boot.getDiagnostics().timing.layoutFirstMs, 'hostile clock layoutFirstMs');
  } finally {
    boot1.boot.dispose();
  }

  // 2. Hostile handle returning Symbols / NaN / throwing getters on timing fields.
  const hostileHandle = {
    version: 'hostile/1',
    renderFrame() {
      return {
        rendered: true,
        get layoutMs() { return Symbol('layout'); },
        get frameMs() { throw new Error('hostile frameMs getter'); },
        buildMs: Number.NaN,
        uploadMs: -5,
        drawMs: Infinity,
      };
    },
    getStats() {
      return {
        renders: 1,
        timing: { bootPrewarmMs: 'bad', mountMs: Number.NaN, firstFrameMs: Symbol('ff') },
        lastFrame: { layoutMs: null },
      };
    },
    diagnostics() {
      return { lastFrame: { layoutMs: Number.NaN }, timing: null };
    },
    ready: Promise.resolve({ ok: true }),
    dispose() {},
  };
  const envBundle = createFakeEnv();
  const boot2 = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: DOM_HTML }).fetchText,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      deps: { createAssembly: async () => hostileHandle },
    },
  });
  try {
    await boot2.init();
    assert.doesNotThrow(() => boot2.render(10));
    const diag = boot2.getDiagnostics();
    assertFiniteNonNeg(diag.lastFrame.layoutMs, 'hostile result lastFrame.layoutMs');
    assert.equal(diag.lastFrame.buildMs, null);
    assert.equal(diag.lastFrame.uploadMs, null);
    assert.equal(diag.lastFrame.drawMs, null);
    assertFiniteNonNeg(diag.timing.bootTotalMs, 'hostile result timing.bootTotalMs');
    assert.equal(diag.assembly.stats.timing.bootPrewarmMs, null);
    assert.equal(diag.assembly.stats.timing.mountMs, null);
    assert.equal(diag.assembly.stats.timing.firstFrameMs, null);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag.timing)));
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag.assembly.stats.timing)));
    assert.doesNotThrow(() => JSON.parse(JSON.stringify({ ...boot2.lastFrame, assembly: null })));
  } finally {
    boot2.dispose();
  }
});

test('m966 normal frame loop with default real clock works without throwing and emits finite layoutMs', async () => {
  const envBundle = createFakeEnv();
  const html = '<html><body><div>real clock</div></body></html>';
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: html }).fetchText,
    shaperWasmBytes: readFontShaperWasm(),
    options: { html, mode: 'webgl2', prebake: EMPTY_PREBAKE, coreWasm: CORE_WASM },
  });
  try {
    await boot.start();
    assert.equal(boot.started, true);
    const manual = boot.render();
    assert.equal(typeof manual.layoutMs, 'number');
    assertFiniteNonNeg(manual.layoutMs, 'default real clock manual frame layoutMs');
    for (let i = 0; i < 3; i += 1) {
      const drained = envBundle.drainRaf();
      assert.ok(drained.ran >= 1, 'frame loop ticked');
    }
    assert.doesNotThrow(() => boot.getDiagnostics());
    const diag = boot.getDiagnostics();
    assertFiniteNonNeg(diag.lastFrame.layoutMs, 'default real clock loop lastFrame.layoutMs');
    assertTimingSummaryShape(diag.timing, 'default real clock');
    assertFiniteNonNeg(diag.timing.layoutFirstMs, 'default real clock layoutFirstMs');
    assert.equal(boot.stop(), true);
  } finally {
    boot.dispose();
  }
});

test('m966 canvas2d initial layout populates layoutFirstMs and dispose restores layoutTree identity', async () => {
  const engineOriginalCheck = createStubAssemblyFactory({ layoutDurationsUnused: 1 });
  const { boot, stubAssembly } = makeFakeClockBoot({
    mode: 'webgl2',
    html: '<html><body><canvas id="game" width="64" height="32"></canvas><div>clock</div></body></html>',
    layoutDurations: [5, 9],
  });
  assert.ok(engineOriginalCheck);
  try {
    await boot.init();
    const handle = stubAssembly.instances[0];
    const wrappedByBoot = handle.layoutEngine.layoutTree;
    assert.ok(handle.record.layoutTreeCalls >= 1, 'initial layout ran during init');
    const diagInit = boot.getDiagnostics();
    assertFiniteNonNeg(diagInit.timing.layoutFirstMs, 'canvas2d init layoutFirstMs');
    assert.equal(diagInit.timing.layoutFirstMs, 5, 'layoutFirstMs measured the init layout pass (5ms)');

    const f1 = boot.render(1000);
    assert.equal(f1.layoutMs, 9, 'frame 1 layoutMs excludes the init layout and measures this tick (9ms)');
    assert.equal(f1.layoutRan, true);

    boot.dispose();
    assert.notEqual(handle.layoutEngine.layoutTree, wrappedByBoot, 'layoutTree wrapper removed on dispose');
    assert.equal(typeof handle.layoutEngine.layoutTree, 'function');
    assert.equal(boot.getDiagnostics().state, 'disposed');
  } finally {
    if (!boot.disposed) boot.dispose();
  }
});
