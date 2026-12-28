// M840: boxhead webgl2-3d stage drain diagnostics + full-viewport veil.
//
// Live-Chrome instrumentation (run1-run12, audit/out/m840-boxhead-stage-drain/)
// proved the M838 sub-hypotheses false as stated: presented ticks drain
// 3 callbacks each (frameQueue invoked grows, callbackErrors 0), the game
// pass issues 130 draws per drain onto the null (default) framebuffer
// (bindsFbo 0), and readback *inside* the drain already shows the dark
// backdrop gradient (centre [10,13,19] / top [18,24,36]) — the stage IS
// drawn into #air-canvas. The post-tick presented frame is the opaque
// clear colour [7,8,10] instead. The live plan leads with
// [body/background][body/background][gradient a=0][gradient a=0]
// [gradient a=0.85][gradient a=0.96][glyph]...: the M810 split prefix
// stops at the first non-root node (prefix 1), so the drain lands before
// the `#scr-title` veil gradients (a=0.85/0.96 full-viewport quads), which
// then paint over the stage. In the real page the veil is a DOM sibling
// above the prepended `<canvas id=stage>` but translucent by design, so
// the stage shows through it. Two fixes are pinned here:
//
// 1. Diagnostics honesty: diagnostics.frames aggregates per-tick drains
//    (drainedCallbacks / drainedFrames / emptyDrainFrames) so
//    sharedGlPresentedFrames can no longer mask empty game passes.
// 2. Veil extension: planPresentSplit extends the below-insert prefix
//    over consecutive translucent full-viewport paint layers
//    (fullViewportVeilCount), so the drain insert lands after the veil
//    and the stage composites under it exactly as in the browser. The
//    split point itself (prefix -> insert -> suffix) is unchanged; the
//    prefix simply grows to cover the veil. Opaque veils, non-fullscreen
//    items and glyphs stop the extension and stay above the game pass.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  fullViewportVeilCount,
  planPresentSplit,
  rootBackgroundPrefixCount,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
} from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };

function makePlan(doc, spec) {
  const rootIds = [...collectRootNodeIds(doc)];
  assert.equal(rootIds.length, 2, 'fixture doc exposes html + body roots');
  const items = spec.map((entry, i) => {
    const item = {
      nodeId: entry.root ? rootIds[entry.rootIndex ?? (i % rootIds.length)] : 900 + i,
      label: entry.label,
    };
    if (entry.role !== undefined) item.role = entry.role;
    if (entry.pseudo !== undefined) item.pseudo = entry.pseudo;
    if (entry.rect !== undefined) item.rect = entry.rect;
    if (entry.color !== undefined) item.color = entry.color;
    if (entry.opacity !== undefined) item.opacity = entry.opacity;
    return item;
  });
  const instances = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  // Mirror the real packed layout: aColor.w lives at offset 19. Entries may
  // carry an explicit instance alpha; otherwise it defaults to opaque.
  items.forEach((item, i) => {
    const entry = spec[i];
    let alpha = 1;
    if (typeof entry.instanceAlpha === 'number') alpha = entry.instanceAlpha;
    else if (typeof entry.opacity === 'number') alpha = entry.opacity * (Array.isArray(entry.color) ? entry.color[3] ?? 1 : 1);
    else if (Array.isArray(entry.color) && typeof entry.color[3] === 'number') alpha = entry.color[3];
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = alpha;
  });
  return {
    plan: { items, instances, count: items.length, itemCount: items.length },
    packed: { buffer: instances, instanceCount: items.length, strideFloats: INSTANCE_STRIDE_FLOATS },
  };
}

function glGameEvaluator(events, { reregister = true } = {}) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => {
        events.push(`game@${ts}`);
        if (reregister) win.requestAnimationFrame((ts2) => events.push(`game2@${ts2}`));
      });
    },
  });
}

function createPlanAssembly(events, planForFrame) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const renderer = {
      beginFrame() {
        events.push('beginFrame');
        return renderer;
      },
      drawPlan(plan) {
        events.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() {
        events.push('endFrame');
      },
      dispose() {},
    };
    const handle = {
      doc,
      renderer,
      record,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm840',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        record.renderFrameCalls.push(ts);
        events.push('renderFrame');
        renderer.beginFrame({ timestamp: ts });
        const plans = [].concat(planForFrame(doc, ts));
        for (const p of plans) {
          if (typeof renderer.drawPlan === 'function') {
            renderer.drawPlan(p.plan, p.packed, { timestamp: ts, viewport: { ...VIEWPORT } });
          }
        }
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() {
        return {};
      },
      diagnostics() {
        return {};
      },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function webglBoot({ events, planForFrame, evaluator } = {}) {
  const envBundle = createFakeEnv();
  const factory = createPlanAssembly(events, planForFrame);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: (evaluator || glGameEvaluator(events)).evaluate,
      deps: { createAssembly: factory },
    },
  });
  return { boot, envBundle, factory };
}

test('m840 veil extension: below-canvas layers sweep in, translucent veil stops the scan', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const rootIds = collectRootNodeIds(doc);
  const [htmlId, bodyId] = [...rootIds];
  const VP = [0, 0, 1000, 900];

  function planWith(spec) {
    const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
    spec.forEach((item, i) => {
      instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
    });
    const items = spec.map(({ _a, ...rest }) => rest);
    return { items, instances };
  }

  // The live boxhead shape (run12): [body bg a=1][opaque bg a=1][grad a=0]
  // [grad a=0][veil a=0.85][veil a=0.96][glyph]... Root prefix is 1 (only
  // the body nodeId leads); the opaque propagation + zero-alpha gradients
  // are below-canvas paints and sweep in; the translucent veil stops it.
  const live = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: [0.027, 0.031, 0.039, 1], _a: 1 },
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, color: [0.027, 0.031, 0.039, 1], _a: 1 },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'grad0', rect: VP, color: [1, 0, 0, 0], _a: 0 },
    { nodeId: 3080, kind: 3, role: 'gradient', label: 'grad1', rect: VP, color: [1, 0, 0, 0], _a: 0 },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil85', rect: VP, color: [0.027, 0.031, 0.039, 0.85], _a: 0.85 },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil96', rect: VP, color: [0.027, 0.031, 0.039, 0.96], _a: 0.96 },
    { nodeId: 3817, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
  assert.equal(rootBackgroundPrefixCount(live.items, rootIds), 1, 'legacy root prefix stops at the first non-root node');
  assert.equal(fullViewportVeilCount(live.items, rootIds, live.instances), 3, 'opaque propagation + two zero-alpha gradients sweep in; veil stops the scan');
  assert.deepEqual(planPresentSplit({ ...live, count: live.items.length, itemCount: live.items.length }, rootIds), { prefix: 4, total: 7 });

  // A translucent veil immediately after the root prefix sweeps nothing:
  // the drain lands before it and the veil blends over the stage.
  const immediateVeil = planWith([
    { nodeId: htmlId, kind: 1, role: 'background', label: 'html-bg', rect: VP, _a: 1 },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'veil', rect: VP, _a: 0.5 },
    { nodeId: 3817, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
  assert.equal(fullViewportVeilCount(immediateVeil.items, rootIds, immediateVeil.instances), 0, 'translucent veil is never swept below the insert');
  assert.deepEqual(planPresentSplit({ ...immediateVeil, count: 3, itemCount: 3 }, rootIds), { prefix: 1, total: 3 });

  // Non-fullscreen or glyph items stop the sweep even when opaque.
  const stopped = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, _a: 1 },
    { nodeId: 500, kind: 1, role: 'background', label: 'panel', rect: [10, 10, 200, 100], _a: 1 },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'grad0', rect: VP, _a: 0 },
  ]);
  assert.equal(fullViewportVeilCount(stopped.items, rootIds, stopped.instances), 0, 'partial-viewport panel stops the scan');

  // Role-less root items keep the legacy nodeId-only behaviour and never sweep.
  const legacy = planWith([
    { nodeId: htmlId, label: 'a' },
    { nodeId: bodyId, label: 'b' },
    { nodeId: 900, label: 'ui' },
  ]);
  assert.equal(rootBackgroundPrefixCount(legacy.items, rootIds), 2, 'role-less root items still count');
  assert.equal(fullViewportVeilCount(legacy.items, rootIds, legacy.instances), 0, 'no rect hints: nothing sweeps');
  assert.deepEqual(planPresentSplit({ ...legacy, count: 3, itemCount: 3 }, rootIds), { prefix: 2, total: 3 });

  // Root ::before still counts in the legacy prefix; ::after ends it.
  const pseudo = planWith([
    { nodeId: bodyId, role: 'background', pseudo: '::before', label: 'before' },
    { nodeId: bodyId, role: 'background', pseudo: '::after', label: 'after' },
    { nodeId: 900, label: 'ui' },
  ]);
  assert.equal(rootBackgroundPrefixCount(pseudo.items, rootIds), 1, '::before counts, ::after ends the prefix');
});

test('m840 split drain lands before the translucent veil (stage shows through it)', async () => {
  const events = [];
  const VP = [0, 0, 640, 360];
  const { boot, factory } = webglBoot({
    events,
    planForFrame(doc) {
      return makePlan(doc, [
        { label: 'root-bg', root: true, rootIndex: 1, role: 'background', rect: VP, color: [0.027, 0.031, 0.039, 1], instanceAlpha: 1 },
        { label: 'propagated', role: 'background', rect: VP, color: [0.027, 0.031, 0.039, 1], instanceAlpha: 1 },
        { label: 'grad0', role: 'gradient', rect: VP, color: [1, 0, 0, 0], instanceAlpha: 0 },
        { label: 'veil', role: 'gradient', rect: VP, color: [0.027, 0.031, 0.039, 0.9], instanceAlpha: 0.9 },
        { label: 'ui' },
      ]);
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2-3d');
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['renderFrame', 'beginFrame', 'draw:root-bg,propagated,grad0', 'game@16', 'draw:veil,ui', 'endFrame'],
      'below-canvas paints draw, game pass runs, then the translucent veil + UI composite over it',
    );
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.drainedCallbacks, 1);
    assert.equal(frames.drainedFrames, 1);
    assert.equal(frames.emptyDrainFrames, 0);
    assert.equal(frames.sharedGlFrames, 1, 'shared-GL accounting unchanged');
    assert.ok(factory.instances.length === 1);
  } finally {
    boot.dispose();
  }
});

test('m840 diagnostics honesty: presented ticks aggregate drains, empty drains are visible', async () => {
  const events = [];
  // Two callbacks queued at init, neither re-registers: tick 1 drains 2,
  // tick 2 drains 0 (empty) but still presents.
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__gl = win.document.getElementById('gl') ? win.document.getElementById('gl').getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => events.push(`a@${ts}`));
      win.requestAnimationFrame((ts) => events.push(`b@${ts}`));
    },
  });
  const { boot } = webglBoot({
    events,
    evaluator,
    planForFrame(doc) {
      return makePlan(doc, [
        { label: 'root-bg', root: true, rootIndex: 1, role: 'background' },
        { label: 'ui' },
      ]);
    },
  });
  try {
    await boot.init();
    events.length = 0;

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.drainedCallbacks, 2);
    let frames = boot.getDiagnostics().frames;
    assert.deepEqual(
      { drainedCallbacks: frames.drainedCallbacks, drainedFrames: frames.drainedFrames, emptyDrainFrames: frames.emptyDrainFrames, sharedGlFrames: frames.sharedGlFrames, sharedGlPresentedFrames: frames.sharedGlPresentedFrames },
      { drainedCallbacks: 2, drainedFrames: 1, emptyDrainFrames: 0, sharedGlFrames: 1, sharedGlPresentedFrames: 1 },
    );

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.drainedCallbacks, 0, 'nothing left queued');
    frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlPresentedFrames, 2, 'two ticks presented');
    assert.equal(frames.drainedFrames, 2, 'both presented ticks counted');
    assert.equal(frames.drainedCallbacks, 2, 'aggregate callbacks unchanged by the empty tick');
    assert.equal(frames.emptyDrainFrames, 1, 'the empty presented tick is visible, not masked');

    // frameQueue stats remain the per-queue truth alongside the aggregates.
    assert.equal(boot.frameQueue.getStats().invoked, 2);
    assert.equal(boot.frameQueue.getStats().pending, 0);
  } finally {
    boot.dispose();
  }
});

test('m840 diagnostics honesty: gated ticks never inflate drain aggregates', async () => {
  const events = [];
  const { boot } = webglBoot({
    events,
    planForFrame(doc) {
      return makePlan(doc, [
        { label: 'root-bg', root: true, rootIndex: 1, role: 'background' },
        { label: 'ui' },
      ]);
    },
  });
  try {
    await boot.init();
    events.length = 0;
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.drainedCallbacks, 1);
    let frames = boot.getDiagnostics().frames;
    assert.equal(frames.drainedFrames, 1);
    assert.equal(frames.drainedCallbacks, 1);

    // Force media-gated ticks by registering a pending image resource:
    // render until the gate holds (drainedCallbacks 0, pending true).
    const img = boot.doc.createElement('img');
    img.src = 'assets/m840-gated.png';
    boot.doc.body.appendChild(img);
    let gated = null;
    for (let ts = 32; ts <= 512 && !gated; ts += 16) {
      const r = boot.render(ts);
      if (r.pending === true) gated = r;
    }
    if (gated) {
      assert.equal(gated.rendered, false);
      assert.equal(gated.drainedCallbacks, 0);
      assert.ok(gated.pendingGameCallbacks >= 1, 'game callback held behind the gate');
      frames = boot.getDiagnostics().frames;
      assert.equal(frames.drainedFrames, 1, 'gated ticks do not count as drained frames');
      assert.equal(frames.drainedCallbacks, 1, 'gated ticks do not add callbacks');
      assert.equal(frames.emptyDrainFrames, 0, 'gated ticks are not empty drains');
      assert.ok(frames.mediaGatedFrames >= 1);
    }
  } finally {
    boot.dispose();
  }
});
