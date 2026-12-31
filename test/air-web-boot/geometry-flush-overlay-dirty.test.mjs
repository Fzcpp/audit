// M1414: per-tick overlay dirty gating, live-document sync dedupe and bounded
// synchronous geometry flush on dirty getBoundingClientRect reads.
//
// Pure Node only (no Chrome / browser): drives the real air-web-boot with the
// real AIR1 runtime assembly and a mock WebGL2 context, plus layout.mjs unit
// rigs for the invalidateBoxes generation stamp.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readCoreWasm,
  readFontShaperWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM = readCoreWasm();

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(CORE_WASM),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

function bakedRulesFor(html) {
  const texts = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(html)) !== null) texts.push(match[1]);
  return bakeCssTextsToPrecompiledTable(texts);
}

function kernelBootOptions(html, extra = {}) {
  const baked = bakedRulesFor(html);
  return {
    precompiledRules: baked.bytes,
    keyframes: baked.keyframes,
    coreWasm: CORE_WASM,
    ...extra,
  };
}

function createWebglBoot(html, evaluatorRun) {
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('gl');
      record.win.__gameGl = canvas.getContext('webgl2');
      if (typeof evaluatorRun === 'function') evaluatorRun(record);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: kernelBootOptions(html, { html, evaluator: evaluator.evaluate }),
  });
  return { boot, gl, envBundle };
}

function createDomBoot(html, evaluatorRun) {
  const evaluator = createRecordingEvaluator({
    run(record) {
      if (typeof evaluatorRun === 'function') evaluatorRun(record);
    },
  });
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: kernelBootOptions(html, { html, evaluator: evaluator.evaluate }),
  });
  return { boot, envBundle };
}

function spyRuntimeOverlay(boot) {
  const runtime = boot.runtimeHandle.runtime;
  const originalMark = runtime.markRenderOnlyDirty;
  const markReasons = [];
  runtime.markRenderOnlyDirty = (reason) => {
    markReasons.push(reason);
    return originalMark.call(runtime, reason);
  };
  const originalRenderFrame = boot.runtimeHandle.renderFrame;
  let assemblyRenderCalls = 0;
  boot.runtimeHandle.renderFrame = function renderFrameSpy(ts) {
    assemblyRenderCalls += 1;
    return originalRenderFrame.call(this, ts);
  };
  return { runtime, markReasons, assemblyRenderCalls: () => assemblyRenderCalls };
}

function spyHandleRenderFrame(boot) {
  const handle = boot.runtimeHandle;
  const originalRenderFrame = handle.renderFrame;
  const state = { calls: 0, depth: 0, maxDepth: 0 };
  handle.renderFrame = function renderFrameSpy(ts) {
    state.calls += 1;
    state.depth += 1;
    if (state.depth > state.maxDepth) state.maxDepth = state.depth;
    try {
      return originalRenderFrame.call(this, ts);
    } finally {
      state.depth -= 1;
    }
  };
  return state;
}

function textsOfPlan(boot) {
  const plan = boot.lastComposite && boot.lastComposite.plan;
  assert.ok(plan && Array.isArray(plan.textRuns), 'expected last composite plan with textRuns');
  return plan.textRuns.map((run) => run.text);
}

// ---------------------------------------------------------------------------
// Fix 1: dirty-gated overlay dirtying in webgl2-3d
// ---------------------------------------------------------------------------

test('M1414 idle webgl2-3d ticks keep overlay dirty marks, planBuilds and layout flat while assembly.renderFrame still runs', async () => {
  const html = [
    '<html><body><canvas id="gl" width="320" height="180"></canvas>',
    '<div id="hud" style="width:60px;height:20px;background:#00ff00">HUD</div><script>start</script></body></html>',
  ].join('');
  const { boot, gl } = createWebglBoot(html);
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const spy = spyRuntimeOverlay(boot);
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.assembly.renderOnly, false, 'first frame is a normal mount/layout frame');
    assert.deepEqual(spy.markReasons, ['scene-pass-overlay']);
    const drawsAfterFirst = gl.state.draws.length;
    const IDLE_TICKS = 6;
    for (let i = 0; i < IDLE_TICKS; i += 1) {
      const idle = boot.render(32 + i * 16);
      assert.equal(idle.rendered, false);
      assert.equal(idle.assembly.reason, 'clean');
      assert.equal(idle.mode, 'webgl2');
      const stats = spy.runtime.getStats();
      assert.equal(spy.markReasons.length, 1, 'idle tick does not call markRenderOnlyDirty');
      assert.equal(stats.renderOnlyRequests, 1, 'render-only requests stay at the first-frame value');
      assert.equal(stats.planBuilds, 1, 'planBuilds stays flat across idle ticks');
      assert.equal(stats.layoutCount, 1, 'layout stays flat across idle ticks');
      assert.equal(gl.state.draws.length, drawsAfterFirst, 'idle tick does not draw');
    }
    assert.equal(spy.assemblyRenderCalls(), 1 + IDLE_TICKS, 'assembly.renderFrame still runs once per idle tick');
  } finally {
    boot.dispose();
  }
});

test('M1414 queued game rAF redraw ticks mark the overlay dirty and present the 3D overlay each tick', async () => {
  const html = [
    '<html><body><canvas id="gl" width="320" height="180"></canvas>',
    '<div id="hud" style="width:60px;height:20px;background:#00ff00">HUD</div><script>start</script></body></html>',
  ].join('');
  const { boot, gl } = createWebglBoot(html);
  try {
    await boot.init();
    const spy = spyRuntimeOverlay(boot);
    boot.render(16);
    const resolver = boot.runtimeHandle.styleResolver;
    resolver.resetStats();
    const loopTimestamps = [];
    let keepLoop = true;
    const loop = (ts) => {
      loopTimestamps.push(ts);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (keepLoop) boot.window.requestAnimationFrame(loop);
    };
    boot.window.requestAnimationFrame(loop);
    for (let i = 0; i < 3; i += 1) {
      const drawsBefore = gl.state.draws.length;
      const res = boot.render(32 + i * 16);
      assert.equal(res.rendered, true, 'queued game redraw tick presents');
      assert.equal(res.assembly.renderOnly, true, 'render-only frame presents the overlay over the 3D pass');
      assert.equal(res.assembly.layoutMs, null, 'render-only frame does not re-layout');
      assert.ok(gl.state.draws.length > drawsBefore, 'overlay drawPlan/present ran after the game pass');
      assert.equal(spy.markReasons.length, 2 + i, 'queued game redraw marks the overlay once per tick');
      const stats = spy.runtime.getStats();
      assert.equal(stats.layoutCount, 1, 'layout stays flat on pure WebGL redraw ticks');
      assert.equal(resolver.stats.recomputedCount, 0, 'style resolution stays flat on pure WebGL redraw ticks');
      assert.equal(stats.dirtyEvents, 0, 'no full-dirty records are forwarded on pure redraw ticks');
    }
    assert.deepEqual(loopTimestamps, [32, 48, 64]);
    keepLoop = false;
    const lastLoop = boot.render(80);
    assert.equal(lastLoop.rendered, true, 'last queued game callback tick still presents');
    assert.equal(spy.markReasons.length, 5);
    const idle = boot.render(96);
    assert.equal(idle.rendered, false);
    assert.equal(idle.assembly.reason, 'clean');
    assert.equal(spy.markReasons.length, 5, 'idle tick after the queued loop stopped does not mark');
  } finally {
    boot.dispose();
  }
});

test('M1414 a DOM class/text mutation between ticks triggers dirty once on the next tick and re-renders new text', async () => {
  const html = [
    '<html><head><style>.hot{background:#ff0000}</style></head><body>',
    '<canvas id="gl" width="320" height="180"></canvas>',
    '<div id="hud" style="width:60px;height:20px;background:#00ff00">START</div><script>start</script></body></html>',
  ].join('');
  const { boot } = createWebglBoot(html);
  try {
    await boot.init();
    const spy = spyRuntimeOverlay(boot);
    boot.render(16);
    assert.deepEqual(textsOfPlan(boot), ['START']);
    const idle = boot.render(32);
    assert.equal(idle.rendered, false);
    assert.equal(spy.markReasons.length, 1);

    const hud = boot.doc.getElementById('hud');
    hud.textContent = '2:59';
    hud.className = 'hot';
    const mutated = boot.render(48);
    assert.equal(mutated.rendered, true);
    assert.equal(mutated.assembly.renderOnly, false, 'dirty DOM forces a full style/layout frame');
    assert.equal(spy.markReasons.length, 2, 'dirty tick marks the overlay exactly once');
    const stats = spy.runtime.getStats();
    assert.equal(stats.layoutCount, 2, 'layout re-ran for the mutation');
    assert.equal(stats.dirtyEvents > 0, true, 'flushed DOM dirty records reached the runtime');
    assert.deepEqual(textsOfPlan(boot), ['2:59'], 'the new text is re-rendered into the plan');

    const idleAfter = boot.render(64);
    assert.equal(idleAfter.rendered, false);
    assert.equal(idleAfter.assembly.reason, 'clean');
    assert.equal(spy.markReasons.length, 2, 'following idle tick stays clean without an extra mark');
    assert.equal(spy.runtime.getStats().layoutCount, 2);
  } finally {
    boot.dispose();
  }
});

test('M1414 active CSS animation ticks still present updated frames without a boot overlay dirty mark', async () => {
  const html = [
    '<html><head><style>',
    '@keyframes pulse{from{opacity:0.2}to{opacity:1}}',
    '#anim{width:50px;height:20px;background:#ff0000;animation:pulse 1s linear infinite}',
    '</style></head><body>',
    '<canvas id="gl" width="320" height="180"></canvas><div id="anim">x</div><script>start</script></body></html>',
  ].join('');
  const { boot, gl } = createWebglBoot(html);
  try {
    await boot.init();
    const spy = spyRuntimeOverlay(boot);
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(spy.markReasons.length, 1, 'first frame marks the overlay once');
    for (let i = 1; i <= 3; i += 1) {
      const drawsBefore = gl.state.draws.length;
      const res = boot.render(16 + i * 16);
      assert.equal(res.rendered, true, 'active animation tick still presents a frame');
      assert.equal(res.assembly.renderOnly, true, 'runtime advances animations through its own render-only gate');
      assert.equal(spy.markReasons.length, 1, 'boot adds no overlay mark for animation-only ticks');
      assert.ok(gl.state.draws.length > drawsBefore, 'animation tick redraws the overlay');
      const stats = spy.runtime.getStats();
      assert.equal(stats.renderOnlyFrames, i);
      assert.equal(stats.layoutCount, 1, 'animation sampling does not re-run layout');
    }
  } finally {
    boot.dispose();
  }
});

test('M1414 active CSS transition ticks still present updated frames without a boot overlay dirty mark', async () => {
  const html = [
    '<html><head><style>',
    '#t{width:40px;height:20px;background:#ff0000;opacity:1;transition:opacity 1s linear}',
    '</style></head><body>',
    '<canvas id="gl" width="320" height="180"></canvas><div id="t">x</div><script>start</script></body></html>',
  ].join('');
  const { boot, gl } = createWebglBoot(html);
  try {
    await boot.init();
    const spy = spyRuntimeOverlay(boot);
    boot.render(16);
    assert.equal(spy.markReasons.length, 1);
    const t = boot.doc.getElementById('t');
    t.style.opacity = '0.2';
    const changed = boot.render(32);
    assert.equal(changed.rendered, true);
    assert.equal(spy.markReasons.length, 2, 'the style change tick marks the overlay once');
    const layoutAfterChange = spy.runtime.getStats().layoutCount;
    for (let i = 1; i <= 3; i += 1) {
      const drawsBefore = gl.state.draws.length;
      const res = boot.render(32 + i * 16);
      assert.equal(res.rendered, true, 'active transition tick still presents a frame');
      assert.equal(res.assembly.renderOnly, true, 'runtime advances transitions through its own render-only gate');
      assert.equal(spy.markReasons.length, 2, 'boot adds no overlay mark for transition-only ticks');
      assert.ok(gl.state.draws.length > drawsBefore, 'transition tick redraws the overlay');
      assert.equal(spy.runtime.getStats().renderOnlyFrames, i);
      assert.equal(spy.runtime.getStats().layoutCount, layoutAfterChange, 'transition sampling does not re-run layout');
    }
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Fix 2: dedupe syncLiveDocument per tick
// ---------------------------------------------------------------------------

test('M1414 idle render ticks flush the single document once per tick (duplicate per-tick sync removed)', async () => {
  const html = '<html><body><div id="msg" style="width:80px;height:20px">idle</div><script>setup</script></body></html>';
  const { boot } = createDomBoot(html);
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.documentSync, null, 'no document mirror exists on the single tree');
    let flushCalls = 0;
    const originalFlush = boot.doc.flushDirtyBatch;
    boot.doc.flushDirtyBatch = (...args) => {
      flushCalls += 1;
      return originalFlush.apply(boot.doc, args);
    };
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(flushCalls, 1, 'first tick flushes the live document once');
    const idle = boot.render(32);
    assert.equal(idle.rendered, false);
    assert.equal(idle.assembly.reason, 'clean');
    assert.equal(flushCalls, 2, 'idle tick flushes exactly once (was twice)');
    const idleTwo = boot.render(48);
    assert.equal(idleTwo.rendered, false);
    assert.equal(flushCalls, 3, 'second idle tick also flushes exactly once');
  } finally {
    boot.dispose();
  }
});

test('M1414 game rAF DOM mutations sync after the drain and reach the runtime through the single doc dirty channel before the same-tick frame', async () => {
  const html = '<html><body><div id="msg" style="width:80px;height:20px">before</div><script>setup</script></body></html>';
  const { boot } = createDomBoot(html, (record) => {
    const win = record.win;
    win.requestAnimationFrame(() => {
      win.document.getElementById('msg').textContent = 'AFTER-RAF';
    });
  });
  try {
    await boot.init();
    let flushCalls = 0;
    const originalFlush = boot.doc.flushDirtyBatch;
    boot.doc.flushDirtyBatch = (...args) => {
      flushCalls += 1;
      return originalFlush.apply(boot.doc, args);
    };
    const events = [];
    const runtime = boot.runtimeHandle.runtime;
    const originalHandleDirty = runtime.handleDirty;
    runtime.handleDirty = (records) => {
      events.push(`dirty:${records.length}`);
      return originalHandleDirty(records);
    };
    const originalRenderFrame = boot.runtimeHandle.renderFrame;
    boot.runtimeHandle.renderFrame = function renderFrameSpy(ts) {
      events.push('renderFrame');
      return originalRenderFrame.call(this, ts);
    };

    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true);
    assert.equal(rendered.drainedCallbacks, 1, 'queued game rAF callback ran in the drain');
    assert.equal(flushCalls, 2, 'pre-drain flush plus post-drain flush after the mutation');
    assert.equal(boot.doc.hasPendingDirty(), false, 'mutated DOM records were flushed');
    assert.deepEqual(textsOfPlan(boot), ['AFTER-RAF'], 'mutation flushed before the same-tick frame plan');
    const dirtyEvents = events.filter((entry) => entry.startsWith('dirty:'));
    assert.deepEqual(dirtyEvents, ['dirty:1'], 'the mutated node reached runtime.handleDirty exactly once (single channel)');
    const dirtyIndex = events.findIndex((entry) => entry.startsWith('dirty:'));
    const renderIndex = events.indexOf('renderFrame');
    assert.ok(dirtyIndex >= 0, 'flushed records were delivered via doc.onDirtyBatch → runtime.handleDirty');
    assert.ok(renderIndex > dirtyIndex, 'dirty records reached the runtime before the assembly frame ran');

    const flushesBeforeIdle = flushCalls;
    const idle = boot.render(32);
    assert.equal(idle.rendered, false);
    assert.equal(idle.assembly.reason, 'clean');
    assert.equal(flushCalls, flushesBeforeIdle + 1, 'following idle tick flushes exactly once');
  } finally {
    boot.dispose();
  }
});

test('M1414 webgl2-3d game rAF mutations inside the split drain flush on the next tick without losing records', async () => {
  const html = [
    '<html><body><canvas id="gl" width="320" height="180"></canvas>',
    '<div id="hud" style="width:60px;height:20px;background:#00ff00">OLD</div><script>start</script></body></html>',
  ].join('');
  let mutateOnce = true;
  const { boot } = createWebglBoot(html, (record) => {
    const win = record.win;
    win.requestAnimationFrame(() => {
      if (!mutateOnce) return;
      mutateOnce = false;
      win.document.getElementById('hud').textContent = 'NEW';
    });
  });
  try {
    await boot.init();
    const spy = spyRuntimeOverlay(boot);
    let flushCalls = 0;
    const originalFlush = boot.doc.flushDirtyBatch;
    boot.doc.flushDirtyBatch = (...args) => {
      flushCalls += 1;
      return originalFlush.apply(boot.doc, args);
    };
    boot.render(16);
    assert.equal(boot.doc.hasPendingDirty(), true, 'in-frame drain mutation stays pending after the tick');
    const flushesBefore = flushCalls;
    const marksBefore = spy.markReasons.length;
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.assembly.renderOnly, false, 'flushed DOM dirty records force a full layout frame');
    assert.equal(flushCalls, flushesBefore + 1, 'next tick flushes the pending mutation in its single pre-frame sync');
    assert.equal(spy.markReasons.length, marksBefore + 1, 'dirty tick marks the overlay once');
    assert.equal(boot.doc.hasPendingDirty(), false);
    assert.deepEqual(textsOfPlan(boot), ['NEW'], 'no dirty records were lost across the frame boundary');
    assert.equal(spy.runtime.getStats().layoutCount, 2);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Fix 3: bounded synchronous geometry flush on dirty rect reads
// ---------------------------------------------------------------------------

test('M1414 dirty getBoundingClientRect flushes style+layout synchronously and coalesces a read batch into one pass', async () => {
  const html = [
    '<html><head><style>',
    '#screen-deck[hidden]{display:none}',
    '#start-battle{display:block;width:300px;height:54px;background:#0000ff}',
    '</style></head><body>',
    '<div id="screen-deck" hidden><div id="start-battle">START</div></div>',
    '</body></html>',
  ].join('');
  const { boot } = createDomBoot(html);
  try {
    await boot.init();
    boot.render(16);
    const deck = boot.doc.getElementById('screen-deck');
    const btn = boot.doc.getElementById('start-battle');
    assert.deepEqual(btn.getBoundingClientRect().width, 0, 'hidden deck child has no laid-out box before show');

    const handleSpy = spyHandleRenderFrame(boot);
    deck.hidden = false;
    assert.equal(boot.doc.hasPendingDirty(), true, 'unhiding the deck leaves live dirty records pending');
    const rect = btn.getBoundingClientRect();
    assert.ok(rect.width > 0 && rect.height > 0, `first dirty read returns a laid-out rect immediately, got ${rect.width}x${rect.height}`);
    assert.equal(rect.width, 300);
    assert.equal(rect.height, 54);
    assert.equal(handleSpy.calls, 1, 'exactly one synchronous layout/render pass flushed the dirty read');
    assert.equal(boot.doc.hasPendingDirty(), false, 'the flush synced the live dirty records');
    assert.equal(boot.layout.getStats().geometryFlushes, 1);

    // A new mutation after the flush starts a new dirty generation even with no clean
    // read in between: the next read flushes again and sees the updated box.
    btn.style.width = '220px';
    const mutatedRect = btn.getBoundingClientRect();
    assert.equal(mutatedRect.width, 220);
    assert.equal(handleSpy.calls, 2, 'new mutation after a flush triggers one more flush pass');
    assert.equal(boot.layout.getStats().geometryFlushes, 2);

    for (let i = 0; i < 10; i += 1) btn.getBoundingClientRect();
    assert.equal(boot.layout.getStats().geometryFlushCalls, 2, '10 subsequent reads in the same batch trigger no extra flush');
    assert.equal(handleSpy.calls, 2, 'no extra flush pass was rendered');

    const late = boot.doc.createElement('div');
    late.id = 'late-node';
    late.style.cssText = 'width:40px;height:20px;background:#00ff00';
    deck.appendChild(late);
    const lateRect = late.getBoundingClientRect();
    assert.ok(lateRect.width > 0 && lateRect.height > 0, `fresh node in shown container lays out on first read, got ${lateRect.width}x${lateRect.height}`);
    assert.equal(lateRect.width, 40);
    assert.equal(lateRect.height, 20);
    assert.equal(handleSpy.calls, 3, 'the newly appended node flushed once');

    boot.layout.invalidateBoxes();
    const afterInvalidate = btn.getBoundingClientRect();
    assert.equal(afterInvalidate.width, 220, 'post-invalidateBoxes read returns a fresh box');
    assert.equal(handleSpy.calls, 4, 'invalidateBoxes triggers one bounded flush on the next read');
  } finally {
    boot.dispose();
  }
});

test('M1414 getBoundingClientRect inside an active render pass does not recurse into a nested frame', async () => {
  const html = '<html><body><div id="btn" style="width:100px;height:40px;background:#0000ff"></div><script>setup</script></body></html>';
  const readsInside = [];
  const { boot } = createDomBoot(html, (record) => {
    const win = record.win;
    win.requestAnimationFrame(() => {
      const btn = win.document.getElementById('btn');
      btn.style.width = '150px';
      const rect = btn.getBoundingClientRect();
      readsInside.push({ width: rect.width, height: rect.height });
    });
  });
  try {
    await boot.init();
    const handleSpy = spyHandleRenderFrame(boot);
    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true);
    assert.equal(rendered.drainedCallbacks, 1);
    assert.equal(readsInside.length, 1, 'the rAF callback read gBCR once');
    assert.equal(handleSpy.calls, 1, 'no nested handle.renderFrame was triggered from inside the render pass');
    assert.equal(handleSpy.maxDepth, 1, 'renderFrame reentrancy depth stayed at 1');
    const stats = boot.layout.getStats();
    assert.equal(stats.geometryFlushes, 0, 'the reentrant flush was refused, not performed');
    assert.ok(stats.geometryFlushRejected >= 1, 'the refused flush was recorded');
    assert.equal(stats.geometryFlushCalls, 1, 'one flush was attempted inside the active frame');
    // The post-drain sync + frame already flushed the mutation: fresh box, no extra flush.
    const btn = boot.doc.getElementById('btn');
    assert.equal(btn.clientWidth, 150);
    const after = btn.getBoundingClientRect();
    assert.equal(after.width, 150);
    assert.equal(boot.layout.getStats().geometryFlushCalls, 1, 'no extra flush needed after the frame completed');
  } finally {
    boot.dispose();
  }
});

test('M1414 reentrant getRect inside flushGeometry does not recurse', () => {
  const live = buildDocumentFromHtml('<html><body><div id="box"></div></body></html>');
  live.flushDirtyBatch({ notify: false });
  const liveBox = live.getElementById('box');
  let flushCalls = 0;
  let nestedResult = null;
  let feedback = null;
  feedback = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    flushGeometry: () => {
      flushCalls += 1;
      nestedResult = feedback.getRect(liveBox);
      feedback.captureLayoutResult({ nodes: new Map([[liveBox, { x: 4, y: 5, w: 30, h: 20 }]]) }, { width: 400, height: 300 });
      return true;
    },
  });
  feedback.attach();
  feedback.attachAssembly({ doc: live, layoutEngine: { layoutTree() { return { nodes: new Map() }; } } });
  const rect = feedback.getRect(liveBox);
  assert.equal(flushCalls, 1, 'reentrant read inside flushGeometry did not invoke the callback again');
  assert.equal(nestedResult, null, 'reentrant read returned the current (empty) map without recursing');
  assert.ok(rect);
  assert.equal(rect.width, 30);
  assert.equal(rect.height, 20);
  feedback.detach();
});

test('M1414 missing-box flush runs once for connected rendered nodes and skips display:none/detached nodes', () => {
  const live = buildDocumentFromHtml('<html><body><div id="shown"></div><div id="hidden-inline" style="display:none"></div><div id="hidden-attr" hidden></div></body></html>');
  live.flushDirtyBatch({ notify: false });
  const liveShown = live.getElementById('shown');
  const liveHiddenInline = live.getElementById('hidden-inline');
  const liveHiddenAttr = live.getElementById('hidden-attr');
  let flushCalls = 0;
  let feedback = null;
  feedback = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    flushGeometry: () => {
      flushCalls += 1;
      feedback.captureLayoutResult({ nodes: new Map([[liveShown, { x: 1, y: 2, w: 5, h: 6 }]]) }, { width: 400, height: 300 });
      return true;
    },
  });
  feedback.attach();
  feedback.attachAssembly({ doc: live, layoutEngine: { layoutTree() { return { nodes: new Map() }; } } });

  assert.equal(feedback.getRect(liveHiddenInline), null);
  assert.equal(feedback.getRect(liveHiddenAttr), null);
  const detached = live.createElement('div');
  assert.equal(feedback.getRect(detached), null);
  assert.equal(flushCalls, 0, 'display:none and detached nodes skip the missing-box flush');

  const rect = feedback.getRect(liveShown);
  assert.equal(flushCalls, 1, 'connected rendered node without a box flushed once');
  assert.ok(rect);
  assert.equal(rect.width, 5);
  assert.equal(rect.height, 6);
  for (let i = 0; i < 10; i += 1) assert.equal(feedback.getRect(liveShown).width, 5);
  assert.equal(flushCalls, 1, 'repeated reads in the same dirty generation are coalesced');
  feedback.detach();
});

test('M1414 invalidateBoxes generation stamp refuses pre-invalidate runtime boxes and serves fresh flushes or captures', () => {
  const live = buildDocumentFromHtml('<html><body><div id="b"></div></body></html>');
  live.flushDirtyBatch({ notify: false });
  const liveB = live.getElementById('b');
  let runtimeBox = { x: 1, y: 1, w: 10, h: 10 };
  let engineBoxMap = new Map([[liveB, { x: 1, y: 1, w: 10, h: 10 }]]);
  const engine = { layoutTree() { return { nodes: engineBoxMap }; } };
  let flushCalls = 0;
  const feedback = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    flushGeometry: () => {
      flushCalls += 1;
      runtimeBox = { x: 20, y: 21, w: 30, h: 31 };
      return true;
    },
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: live,
    layoutEngine: engine,
    runtime: { getLayoutBox: (node) => (node === liveB ? runtimeBox : null) },
  });
  engine.layoutTree();
  const before = feedback.getRect(liveB);
  assert.deepEqual([before.x, before.y, before.width, before.height], [1, 1, 10, 10], 'runtime box served before invalidation');

  feedback.invalidateBoxes();
  const after = feedback.getRect(liveB);
  assert.equal(flushCalls, 1, 'post-invalidate read triggers flushGeometry once');
  assert.deepEqual([after.x, after.y, after.width, after.height], [20, 21, 30, 31], 'fresh flushed box returned instead of the pre-invalidate runtime box');
  for (let i = 0; i < 10; i += 1) assert.equal(feedback.getRect(liveB).width, 30);
  assert.equal(flushCalls, 1, 'repeat reads in the same invalidated generation are coalesced');
  feedback.detach();

  // Without flushGeometry, a fresh non-runtime capture is served instead of the stale runtime box.
  runtimeBox = { x: 1, y: 1, w: 10, h: 10 };
  engineBoxMap = new Map([[liveB, { x: 1, y: 1, w: 10, h: 10 }]]);
  const captureOnly = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
  });
  captureOnly.attach();
  captureOnly.attachAssembly({
    doc: live,
    layoutEngine: engine,
    runtime: { getLayoutBox: (node) => (node === liveB ? runtimeBox : null) },
  });
  engine.layoutTree();
  assert.equal(captureOnly.getRect(liveB).width, 10);
  captureOnly.invalidateBoxes();
  engineBoxMap = new Map([[liveB, { x: 5, y: 6, w: 44, h: 12 }]]);
  engine.layoutTree({}, { viewport: { width: 400, height: 300 } });
  const fresh = captureOnly.getRect(liveB);
  assert.equal(fresh.width, 44, 'fresh capture served instead of the pre-invalidate runtime box');
  assert.equal(fresh.x, 5);
  captureOnly.detach();

  // A runtime layout pass (styleOf + dirtyNodes context) clears the stale stamp for runtime queries.
  runtimeBox = { x: 7, y: 8, w: 55, h: 16 };
  engineBoxMap = new Map([[liveB, { x: 7, y: 8, w: 55, h: 16 }]]);
  const runtimePassFb = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
  });
  runtimePassFb.attach();
  runtimePassFb.attachAssembly({
    doc: live,
    layoutEngine: engine,
    runtime: { getLayoutBox: (node) => (node === liveB ? runtimeBox : null) },
  });
  engine.layoutTree();
  runtimePassFb.invalidateBoxes();
  runtimeBox = { x: 9, y: 10, w: 66, h: 17 };
  engine.layoutTree(live.documentElement, { viewport: { width: 400, height: 300 }, styleOf: () => null, dirtyNodes: [] });
  const afterRuntimePass = runtimePassFb.getRect(liveB);
  assert.equal(afterRuntimePass.width, 66, 'runtime pass capture clears the stale stamp');
  assert.ok(runtimePassFb.getStats().runtimeHits >= 1);
  runtimePassFb.detach();
});
