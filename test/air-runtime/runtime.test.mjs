import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  AUDIT_ENGINE_TAG,
  validateDiagnosticsSnapshot,
  DIRTY,
  writeInstance,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  createStyleRecord,
  readStyleF32,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  BORDER_STYLE,
  VISIBILITY,
} from '../../src/air-contracts/index.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { INSTANCE_FLAGS } from '../../src/air-runtime/render-plan.mjs';
import * as airRuntime from '../../src/air-runtime/index.mjs';

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
  }
}

function makeDeps(overrides = {}) {
  const textNode = { nodeType: 3, nodeId: 20, textContent: 'Score 10' };
  const childNode = { nodeId: 11, tagName: 'DIV', childNodes: [textNode] };
  const imgNode = { nodeId: 12, tagName: 'IMG', attributes: new Map([['src', 'logo.png']]), childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [childNode, imgNode] };
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.2, 1], radius: 4 }],
    [childNode, { bgColor: [0.8, 0.2, 0.2, 1], borderWidth: 1, borderColor: [1, 1, 1, 1], color: [1, 1, 1, 1], overflowX: 'hidden' }],
    [imgNode, {}],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [childNode, { x: 10, y: 10, width: 80, height: 24 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
    [imgNode, { x: 10, y: 50, width: 32, height: 32 }],
  ]);
  const log = { resolveTree: 0, resolveDirty: [], layoutTree: 0, textLayout: 0, drawPlan: 0, beginFrame: 0, endFrame: 0, upload: 0, composite: 0, published: [] };
  const emptyStats = { instanceCount: 0, drawCalls: 0, textureUploads: 0 };

  const styleResolver = {
    styleOf: (node) => styles.get(node) || null,
    resolveTree(node, ctx) {
      log.resolveTree += 1;
      log.lastResolveTreeCtx = ctx;
      return true;
    },
    resolveDirty(nodes, ctx) {
      log.resolveDirty.push(Array.isArray(nodes) ? nodes.slice() : nodes);
      log.lastResolveDirtyCtx = ctx;
      return true;
    },
  };

  const layoutEngine = {
    layoutTree(node, ctx) {
      log.layoutTree += 1;
      log.lastLayoutCtx = ctx;
      return { layoutOf: (n) => boxes.get(n) || null };
    },
  };

  const fontEngine = {
    layoutTree(node, ctx) {
      log.textLayout += 1;
      log.lastTextLayoutCtx = ctx;
    },
    layoutText(node) {
      if (node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [12, 14, 60, 16],
          glyphs: [
            { rect: [12, 14, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 },
            { rect: [20, 14, 8, 16], uvs: [0.1, 0, 0.2, 1], textureRef: 1 },
          ],
        }],
      };
    },
  };

  const renderer = {
    beginFrame(info) {
      log.beginFrame += 1;
      log.lastBeginFrame = info;
    },
    drawPlan(plan, packed) {
      log.drawPlan += 1;
      log.lastDrawPlan = { plan, packed };
      return { drawCalls: 3, textureUploads: 1, drawMs: 0.5, nonBlankAlphaRatio: 0.25 };
    },
    endFrame(info) {
      log.endFrame += 1;
      log.lastEndFrame = info;
    },
  };

  const textureManager = {
    sync(plan, ctx) {
      log.upload += 1;
      log.lastUploadCtx = ctx;
      return { textureUploads: 2, uploadMs: 0.25 };
    },
  };

  const composite = {
    composite(ctx) {
      log.composite += 1;
      log.lastCompositeCtx = ctx;
    },
  };

  const resourceMap = { 'logo.png': { page: 3, uv: [0, 0, 1, 1] } };

  let clock = 1000;
  const advance = (ms) => { clock += ms; };
  const now = () => {
    clock += 1.5;
    return clock;
  };

  const deps = {
    root,
    textNode,
    childNode,
    imgNode,
    styles,
    boxes,
    log,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    textureManager,
    composite,
    resourceMap,
    now,
    advance,
    publishDiagnostics: (snap) => {
      log.published.push(snap);
    },
    viewport: { width: 320, height: 240, dpr: 2 },
    ...overrides,
  };
  return deps;
}

function makeFakeHost() {
  const requested = [];
  const cancelled = [];
  let next = 1;
  return {
    requested,
    cancelled,
    requestFrame(cb) {
      const handle = next++;
      requested.push({ handle, cb });
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
    },
    flush(timestamp) {
      const entry = requested.shift();
      if (!entry) throw new Error('no pending frame');
      entry.cb(timestamp);
      return entry.handle;
    },
  };
}

function createHarness(overrides = {}) {
  const deps = makeDeps(overrides);
  const host = makeFakeHost();
  const dirtyListeners = [];
  const documentShim = overrides.documentShim !== undefined ? overrides.documentShim : {
    onDirtyBatch(cb) {
      dirtyListeners.push(cb);
      return () => {
        const idx = dirtyListeners.indexOf(cb);
        if (idx >= 0) dirtyListeners.splice(idx, 1);
      };
    },
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    ...deps,
    requestFrame: overrides.manual ? undefined : (overrides.requestFrame || ((cb) => host.requestFrame(cb))),
    cancelFrame: overrides.manual ? undefined : (overrides.cancelFrame || ((handle) => host.cancelFrame(handle))),
    ...(overrides.runtimeDeps || {}),
  });
  return { deps, host, runtime, dirtyListeners, documentShim };
}

test('runtime end-to-end: mount -> dirty flush -> renderFrame -> diagnostics snapshot validates ok:true', () => {
  const h = createHarness();
  const initResult = h.runtime.init({ root: h.deps.root, document: h.documentShim });
  assert.equal(initResult.mounted, true);
  assert.equal(h.dirtyListeners.length, 1, 'runtime subscribes to dirty batches via the host doc shim');
  assert.equal(h.host.requested.length, 1, 'mount schedules exactly one frame');
  assert.equal(h.deps.log.resolveTree, 0, 'style resolution happens inside the frame');

  h.host.flush(16.7);

  assert.equal(h.deps.log.resolveTree, 1);
  assert.equal(h.deps.log.layoutTree, 1);
  assert.equal(h.deps.log.textLayout, 1);
  assert.equal(h.deps.log.upload, 1);
  assert.equal(h.deps.log.beginFrame, 1);
  assert.equal(h.deps.log.drawPlan, 1);
  assert.equal(h.deps.log.endFrame, 1);
  assert.equal(h.deps.log.composite, 1);

  const plan = h.deps.log.lastDrawPlan.plan;
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.BOX), true);
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.GLYPH), true);
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.TEXTURE_QUAD), true);
  const packed = h.deps.log.lastDrawPlan.packed;
  assert.equal(packed.instanceCount, plan.items.length);
  assert.equal(packed.buffer.length, plan.items.length * INSTANCE_STRIDE_FLOATS);
  assert.equal(h.deps.log.published.length, 1);

  const snap = h.deps.log.published[0];
  const check = validateDiagnosticsSnapshot(snap);
  assert.deepEqual(check, { ok: true, errors: [] });
  assert.equal(snap.engine, AUDIT_ENGINE_TAG);
  assert.equal(snap.ready, true);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1);
  assert.equal(snap.error, null);
  assert.equal(snap.errorCount, 0);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 0.25);
  assert.equal(snap.drawnBoxes, plan.boxes.length);
  assert.equal(snap.drawnTextRuns, 1);
  assert.equal(snap.drawnGlyphs, 2);
  assert.equal(snap.drawCalls, 3);
  assert.equal(snap.lastFrame.instanceCount, plan.items.length);
  assert.equal(snap.lastFrame.drawCalls, 3);
  assert.equal(snap.lastFrame.textureUploads, 2);
  assert.equal(snap.lastFrame.uploadMs, 0.25);
  assert.equal(snap.lastFrame.drawMs, 0.5);
  for (const key of ['frameMs', 'layoutMs', 'buildMs']) {
    assert.equal(typeof snap.lastFrame[key], 'number', `lastFrame.${key} must be measured`);
    assert.ok(snap.lastFrame[key] >= 0);
  }
  assert.equal(typeof snap.timing.mountMs, 'number');
  assert.equal(typeof snap.timing.firstFrameMs, 'number');
  assert.equal(snap.timing.bootPrewarmMs, null);

  const kinds = snap.renderedRuns.map((r) => r.kind);
  assert.ok(kinds.includes('box'));
  assert.ok(kinds.includes('text'));
  assert.ok(kinds.includes('image'));
  for (const run of snap.renderedRuns) {
    assert.equal('occluded' in run, false);
    assert.ok(Number.isInteger(run.instanceIndex) && run.instanceIndex >= 0);
    const textRun = snap.renderedRuns.find((r) => r.kind === 'text');
    assert.equal(textRun.text, 'Score 10');
    assert.equal(textRun.instanceIndex, plan.textRuns[0].instanceIndex);
  }
  assert.equal(h.runtime.getDiagnostics().frameCount, 1);
  assert.equal(h.runtime.getStats().renderedFrames, 1);
  assert.equal(h.runtime.getStats().scheduler.framesExecuted, 1);
});

test('runtime dirty coalescing: multiple handleDirty calls before a tick issue one requestFrame and one incremental resolve', () => {
  const h = createHarness();
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(10);
  assert.equal(h.deps.log.published.length, 1);

  const before = h.host.requested.length;
  h.dirtyListeners[0]([{ node: h.deps.childNode, mask: DIRTY.STYLE }, { node: h.deps.textNode, mask: DIRTY.TEXT }]);
  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.CLASS }]);
  h.runtime.handleDirty({ node: h.deps.imgNode, mask: DIRTY.ATTR });
  assert.equal(h.host.requested.length, before + 1, 'coalesced into one scheduled frame');
  assert.equal(h.deps.log.resolveDirty.length, 0, 'style resolve is deferred to frame execution');

  h.host.flush(20);
  assert.equal(h.deps.log.published.length, 2);
  assert.equal(h.deps.log.resolveTree, 1, 'resolveTree only runs on the mount frame');
  assert.equal(h.deps.log.resolveDirty.length, 1);
  const dirtyEntries = h.deps.log.resolveDirty[0];
  assert.deepEqual(
    dirtyEntries.map((entry) => (entry && entry.node ? entry.node.nodeId : entry.nodeId)).slice().sort((a, b) => a - b),
    [11, 12, 20],
  );
  const maskByNode = new Map(dirtyEntries.map((entry) => [entry && entry.node ? entry.node : entry, entry && entry.mask]));
  assert.equal(maskByNode.get(h.deps.childNode), DIRTY.STYLE | DIRTY.CLASS, 'masks are OR-merged per node');
  assert.equal(maskByNode.get(h.deps.textNode), DIRTY.TEXT);
  assert.equal(maskByNode.get(h.deps.imgNode), DIRTY.ATTR);
  assert.equal(h.deps.log.layoutTree, 2);
  const snap = h.deps.log.published[1];
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 2);
  assert.equal(h.runtime.getStats().dirtyBatches, 3);
  assert.equal(h.runtime.getStats().dirtyEvents, 4);
  assert.equal(h.runtime.getStats().scheduler.scheduled, 2);
  assert.equal(h.runtime.getStats().scheduler.coalesced, 2);

  const reqAfter = h.host.requested.length;
  const idle = h.runtime.renderFrame(30);
  assert.equal(idle.rendered, false);
  assert.equal(idle.reason, 'clean');
  assert.equal(h.host.requested.length, reqAfter, 'clean frame schedules nothing');
  assert.equal(h.deps.log.published.length, 2, 'clean frame does not publish');
});

test('runtime reports explicit null timing fields when no now() is injected and measures when bootPrewarmMs is given', () => {
  const h = createHarness({ now: undefined, bootPrewarmMs: 42 });
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  const result = h.runtime.renderFrame(5);
  assert.equal(result.rendered, true);
  const snap = h.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true, JSON.stringify(validateDiagnosticsSnapshot(snap).errors));
  assert.equal(snap.lastFrame.frameMs, null);
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(snap.lastFrame.buildMs, null);
  assert.equal(snap.lastFrame.uploadMs, 0.25, 'uploadMs still comes from textureManager stats');
  assert.equal(snap.lastFrame.drawMs, 0.5, 'drawMs still comes from renderer stats');
  assert.equal(snap.timing.bootPrewarmMs, 42);
  assert.equal(snap.timing.mountMs, null);
  assert.equal(snap.timing.firstFrameMs, null);
  assert.equal(snap.lastFrame.instanceCount > 0, true);

  const clean = createHarness();
  clean.runtime.init({ root: clean.deps.root, document: clean.documentShim });
  clean.host.flush(1);
  const timed = clean.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(timed).ok, true);
  assert.equal(typeof timed.timing.mountMs, 'number');
  assert.equal(typeof timed.timing.firstFrameMs, 'number');
  assert.ok(timed.lastFrame.frameMs >= 0);
  assert.ok(timed.lastFrame.layoutMs >= 0);
  assert.ok(timed.lastFrame.buildMs >= 0);
});

test('runtime fail-closed: a throwing dependency records diagnostics.error and keeps the previous frame intact', () => {
  const h = createHarness();
  let explode = false;
  const originalLayout = h.deps.layoutEngine.layoutTree;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    if (explode) throw new Error('layout engine crashed');
    return originalLayout(node, ctx);
  };
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  const goodSnap = h.runtime.getDiagnostics();
  const goodPacked = h.deps.log.lastDrawPlan.packed;
  assert.equal(goodSnap.frameCount, 1);

  explode = true;
  h.runtime.handleDirty([{ node: h.deps.root, mask: DIRTY.STYLE }]);
  h.host.flush(2);
  const failedSnap = h.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(failedSnap).ok, true, 'error snapshot still validates');
  assert.equal(failedSnap.error, 'layout engine crashed');
  assert.equal(failedSnap.errorCount, 1);
  assert.equal(failedSnap.errorPhase, 'layout');
  assert.equal(failedSnap.frameCount, 1, 'aborted frame is not counted');
  assert.deepEqual(failedSnap.lastFrame, goodSnap.lastFrame, 'previous lastFrame is preserved');
  assert.equal(failedSnap.ready, true);
  assert.equal(h.deps.log.lastDrawPlan.packed, goodPacked, 'previous packed plan stays in place');
  let stats = h.runtime.getStats();
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderedFrames, 1);
  assert.equal(stats.lastError, 'layout engine crashed');
  assert.equal(stats.dirtyNodes > 0, true, 'dirty state is preserved for retry');

  explode = false;
  const retry = h.runtime.renderFrame(3);
  assert.equal(retry.rendered, true);
  const recoveredSnap = h.runtime.getDiagnostics();
  assert.equal(recoveredSnap.frameCount, 2);
  assert.equal(recoveredSnap.errorCount, 1, 'error history remains visible until cleared');
  assert.equal(h.runtime.getStats().renderedFrames, 2);
  assert.equal(h.runtime.clearError(), true);
  assert.equal(h.runtime.getDiagnostics().error, null);
  stats = h.runtime.getStats();
  assert.equal(stats.lastError, null);
});

test('runtime fail-closed: renderer draw errors and publish errors do not escape renderFrame', () => {
  const h = createHarness();
  let drawBoom = false;
  const originalDraw = h.deps.renderer.drawPlan;
  h.deps.renderer.drawPlan = (plan, packed, ctx) => {
    if (drawBoom) throw new Error('gl context lost');
    return originalDraw(plan, packed, ctx);
  };
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  drawBoom = true;
  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
  const res = h.runtime.renderFrame(2);
  assert.equal(res.rendered, false);
  assert.equal(res.phase, 'draw');
  assert.equal(res.error, 'gl context lost');
  assert.equal(h.runtime.getDiagnostics().frameCount, 1);
  assert.equal(h.runtime.getStats().failedFrames, 1);

  drawBoom = false;
  const throwingHarness = createHarness({ publishDiagnostics: () => { throw new Error('publisher down'); } });
  throwingHarness.runtime.init({ root: throwingHarness.deps.root, document: throwingHarness.documentShim });
  assert.doesNotThrow(() => throwingHarness.host.flush(1));
  const snap = throwingHarness.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.ready, true);
});

test('runtime schedules only when dirty, supports direct manual frames, and stop() unsubscribes and cancels', () => {
  const h = createHarness({ manual: true });
  assert.equal(h.host.requested.length, 0);
  const notMounted = h.runtime.renderFrame(1);
  assert.equal(notMounted.rendered, false);
  assert.equal(notMounted.reason, 'not-mounted');

  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  assert.equal(h.host.requested.length, 0, 'manual mode does not call requestFrame');
  const first = h.runtime.renderFrame(1);
  assert.equal(first.rendered, true);
  const second = h.runtime.renderFrame(2);
  assert.equal(second.rendered, false);
  assert.equal(second.reason, 'clean');

  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
  const third = h.runtime.renderFrame(3);
  assert.equal(third.rendered, true);
  assert.equal(h.runtime.getStats().frameCount, 2);
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);

  assert.throws(() => h.runtime.init({ root: h.deps.root }), /already initialized/);
  assert.throws(() => h.runtime.init({}), TypeError);

  const scheduled = createHarness();
  scheduled.runtime.init({ root: scheduled.deps.root, document: scheduled.documentShim });
  const handle = scheduled.host.requested[0].handle;
  scheduled.runtime.handleDirty([{ node: scheduled.deps.root, mask: DIRTY.STYLE }]);
  assert.equal(scheduled.host.requested.length, 1, 'dirty coalesced behind mount request');
  scheduled.runtime.stop();
  assert.deepEqual(scheduled.host.cancelled, [handle]);
  assert.equal(scheduled.dirtyListeners.length, 0, 'dirty subscription is released on stop');
  assert.equal(scheduled.runtime.getStats().scheduler.scheduled, 1);
});

test('runtime supports injected measureText/textLayout fallback, platform hooks, and direct layoutEngine.layoutOf', () => {
  const h = createHarness({ fontEngine: undefined, textLayout: undefined });
  const calls = [];
  const platform = {
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    now: () => 50,
  };
  h.deps.platform = platform;
  h.deps.layoutEngine.layoutOf = (node) => h.deps.boxes.get(node) || null;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    calls.push(['layout', ctx.viewport.width, ctx.viewport.height]);
    return null;
  };
  h.deps.measureText = (text, style) => {
    calls.push(['measure', text, style.fontSize]);
    return { width: text.length * 8, height: 16 };
  };
  h.deps.textLayout = (root, ctx) => {
    calls.push(['textLayout', ctx.viewport.width, typeof ctx.layoutOf]);
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    ...h.deps,
    requestFrame: (cb) => h.host.requestFrame(cb),
    cancelFrame: (handle) => h.host.cancelFrame(handle),
  });
  runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  assert.equal(calls[0][0], 'layout');
  assert.equal(calls[0][1], 400);
  assert.equal(calls[0][2], 300);
  assert.equal(calls[1][0], 'textLayout');
  assert.ok(calls.some((c) => c[0] === 'measure' && c[1] === 'Score 10'));
  const snap = runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.drawnTextRuns, 0, 'measure-only fallback emits no glyph instances, so no visible text run is counted');
  assert.equal(snap.drawnGlyphs, 0, 'measure-only fallback emits no glyph items');
  assert.equal(typeof snap.timing.mountMs, 'number');
});

test('runtime handleDirty tolerates malformed batches, node records, and root fallback', () => {
  const h = createHarness();
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  const r1 = h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.CLASS }]);
  assert.deepEqual(r1, { accepted: 1, dirtyNodes: 1 });
  h.host.flush(2);
  assert.equal(h.deps.log.resolveDirty[0][0].mask, DIRTY.CLASS);
  assert.equal(h.deps.log.resolveDirty[0][0].node, h.deps.childNode);
  const r2 = h.runtime.handleDirty([h.deps.imgNode]);
  assert.deepEqual(r2, { accepted: 1, dirtyNodes: 1 });
  h.host.flush(3);
  assert.equal(h.deps.log.resolveDirty[1].length, 1);
  assert.equal(h.deps.log.resolveDirty[1][0], h.deps.imgNode, 'bare VNode dirty entries stay bare for resolveDirty');
  const r3 = h.runtime.handleDirty([{ mask: DIRTY.STYLE }]);
  assert.deepEqual(r3, { accepted: 1, dirtyNodes: 1 });
  const r4 = h.runtime.handleDirty([]);
  assert.equal(r4.accepted, 0);
  h.host.flush(4);
  assert.equal(h.runtime.getDiagnostics().frameCount, 4);
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);
});

// Shapes mirror M513 air-style (StyleResolver returning { styles: Map, sideTables }) and M515 air-layout
// (layoutTree reading getStyleRecord / measureTextRun and returning { nodes: Map, source, stats }).
function createSiblingShapedHarness() {
  const log = { calls: [], resolveTree: 0, resolveDirty: [], resolveNode: 0, resolveNodeNodes: [], measureText: [] };
  const textNode = { nodeType: 3, nodeId: 30, textContent: 'Hello' };
  const hiddenText = { nodeType: 3, nodeId: 31, textContent: 'secret' };
  const hiddenBox = { nodeType: 1, nodeId: 3, tagName: 'DIV', childNodes: [hiddenText] };
  const card = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [card, hiddenBox] };
  textNode.parentNode = card;
  card.parentNode = root;
  hiddenText.parentNode = hiddenBox;
  hiddenBox.parentNode = root;

  const rootRec = createStyleRecord();
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_R, 0.1);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_G, 0.1);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_B, 0.2);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleU32(rootRec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(rootRec, STYLE_U32.BT, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_A, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_R, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_G, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_B, 1);
  writeStyleU32(rootRec, STYLE_U32.GRAD_REF, 0);

  const cardRec = createStyleRecord();
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_R, 0.8);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_G, 0.2);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_B, 0.2);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleU32(cardRec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(cardRec, STYLE_U32.BT, 2);
  writeStyleF32(cardRec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_G, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_B, 1);
  writeStyleU32(cardRec, STYLE_U32.AUX_SHADOW_REF, 0);

  const hiddenRec = createStyleRecord();
  writeStyleU32(hiddenRec, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);

  const tables = {
    shadows: [{
      boxShadow: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false }],
      textShadow: [],
    }],
    transforms: [],
    gradients: [{
      type: 'linear',
      angle: 90,
      stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: null }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: null }],
    }],
    images: [],
    fontFamilies: [],
  };
  const styles = new Map([[root, rootRec], [card, cardRec], [hiddenBox, hiddenRec]]);
  const sideTablesView = () => ({
    shadows: tables.shadows,
    transforms: tables.transforms,
    gradients: tables.gradients,
    images: tables.images,
    fontFamilies: tables.fontFamilies,
  });

  const initialBoxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 150 }],
    [card, { x: 10, y: 10, w: 120, h: 40 }],
    [textNode, { x: 14, y: 16, w: 100, h: 16 }],
    [hiddenBox, { x: 10, y: 60, w: 80, h: 20 }],
    [hiddenText, { x: 12, y: 62, w: 60, h: 16 }],
  ]);

  const styleResolver = {
    resolveTree(rootNode, opts) {
      log.resolveTree += 1;
      log.lastResolveTree = { rootNode, opts };
      return { styles, sideTables: sideTablesView(), recomputedCount: 3, cacheHitCount: 0, recomputedNodes: [root, card, hiddenBox] };
    },
    resolveDirty(dirty, opts) {
      log.resolveDirty.push(dirty);
      log.lastResolveDirtyOpts = opts;
      return { styles, sideTables: sideTablesView(), recomputedCount: 1, cacheHitCount: 0, recomputedNodes: [] };
    },
    resolveNode(node, opts) {
      log.resolveNode += 1;
      log.resolveNodeNodes.push(node);
      log.lastResolveNodeOpts = opts;
      return styles.get(node) || null;
    },
  };

  const layoutEngine = {
    layoutTree(rootNode, opts) {
      log.calls.push({ rootNode, opts });
      if (typeof opts.getStyleRecord !== 'function') throw new TypeError('air-layout requires opts.getStyleRecord');
      if (typeof opts.measureTextRun !== 'function') throw new TypeError('air-layout requires opts.measureTextRun');
      if (!opts.getStyleRecord(rootNode)) throw new Error('air-layout: root style record missing');
      const nodes = new Map();
      for (const [node, box] of initialBoxes) {
        nodes.set(node, { ...box, contentX: box.x, contentY: box.y, contentW: box.w, contentH: box.h, lines: [], clipRect: null });
      }
      const textNodes = [textNode, hiddenText];
      for (const tn of textNodes) {
        const record = opts.getStyleRecord(tn);
        const measured = opts.measureTextRun({ text: tn.textContent, style: { fontSize: 16, lineHeight: 19.2 }, record });
        if (!measured || typeof measured.width !== 'number' || typeof measured.height !== 'number') {
          throw new Error('measureTextRun must return { width, height }');
        }
        nodes.get(tn).w = measured.width;
      }
      return { nodes, source: 'js', stats: { nodeCount: nodes.size, measuredTextNodes: textNodes.length, layoutPasses: 1 } };
    },
  };

  const glyphRuns = (node, ctx) => {
    if (node.nodeType !== 3) return null;
    const rect = ctx.rect || { x: 0, y: 0, w: 0, h: 0 };
    const glyphs = [];
    const step = rect.w / Math.max(1, node.textContent.length);
    for (let i = 0; i < node.textContent.length; i++) {
      glyphs.push({ rect: [rect.x + i * step, rect.y, step, rect.h], uvs: [0, 0, 1, 1], textureRef: 2 });
    }
    return { runs: [{ text: node.textContent, rect: [rect.x, rect.y, rect.w, rect.h], glyphs }] };
  };

  return { log, root, card, textNode, hiddenBox, hiddenText, rootRec, cardRec, hiddenRec, styles, tables, sideTablesView, styleResolver, layoutEngine, glyphRuns };
}

test('runtime integrates with M513-shaped style resolver ({styles, sideTables}) and M515-shaped layout ({nodes})', () => {
  const s = createSiblingShapedHarness();
  const frames = [];
  const published = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: s.styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: {
      measureText: (text, style) => {
        s.log.measureText.push({ text, fontSize: style && style.fontSize });
        return { width: text.length * 10, height: 16 };
      },
    },
    textRunsProvider: s.glyphRuns,
    renderer: {
      drawPlan(plan, packed) {
        frames.push({ plan, packed });
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 150, dpr: 1 },
    publishDiagnostics: (snap) => published.push(snap),
  });
  const init = runtime.init({ root: s.root });
  assert.equal(init.mounted, true);
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'frame failed');
  assert.ok(first.instanceCount > 0, `expected non-zero instanceCount, got ${first.instanceCount}`);
  assert.ok(first.drawnBoxes >= 2, `expected root border box + card box, got ${first.drawnBoxes}`);
  assert.ok(first.drawnTextRuns >= 1, 'visible text run must be drawn');
  assert.ok(first.drawnGlyphs > 0, 'visible glyph instances must be drawn');

  const plan = frames[0].plan;
  const shadowItems = plan.items.filter((i) => i.role === 'shadow');
  assert.equal(shadowItems.length, 1, 'boxShadow group yields one shadow item');
  assert.deepEqual(shadowItems[0].rect, [10, 10, 120, 40], 'shadow uses the unexpanded element rect');
  assert.ok((shadowItems[0].flags & INSTANCE_FLAGS.OUTER_SHADOW) !== 0, 'shadow item sets the OUTER_SHADOW flag');
  assert.deepEqual(shadowItems[0].extra, [4, 0, 2, 3], 'shadow aExtra = [blur, spread, offsetX, offsetY]');
  assert.deepEqual(shadowItems[0].shadow, { x: 2, y: 3, blur: 4, spread: 0, color: [0, 0, 0, 0.5] });
  const gradItems = plan.items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(gradItems.length, 1);
  assert.equal(gradItems[0].auxHandle, 0);
  assert.deepEqual(gradItems[0].gradient.stops.map((st) => st.offset), [0, 1], 'null gradient stop positions distribute to [0, 1]');
  const glyphItems = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphItems.length, 'Hello'.length, 'only visible text emits glyph instances');
  assert.equal(glyphItems.every((i) => i.nodeId === 30), true);
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, 'Hello');
  assert.equal(plan.items.some((i) => i.nodeId === 3 || i.nodeId === 31), false, 'visibility:hidden subtree emits nothing');

  const layoutCall = s.log.calls[0].opts;
  assert.equal(layoutCall.getStyleRecord(s.root), s.styles.get(s.root));
  assert.equal(layoutCall.getStyleRecord(s.card), s.styles.get(s.card));
  assert.equal(layoutCall.styleOf(s.card), s.styles.get(s.card));
  assert.equal(layoutCall.getStyleRecord(s.textNode), s.cardRec, 'text nodes resolve the inherited parent style record');
  assert.equal(layoutCall.measureTextRun({ text: 'Hi', style: { fontSize: 16 }, record: null }).width, 20);
  assert.ok(s.log.measureText.some((c) => c.text === 'Hello' && c.fontSize === 16));
  assert.equal(s.log.resolveTree, 1);
  assert.ok(s.log.resolveNode > 0, 'text nodes go through resolveNode (absent from the element styles map)');
  assert.equal(s.log.resolveNodeNodes.every((n) => n.nodeType === 3), true, 'element lookups come from the styles map without resolveNode');
  assert.equal(validateDiagnosticsSnapshot(published[0]).ok, true);

  s.tables.gradients.push({
    type: 'linear',
    angle: 45,
    stops: [{ color: { r: 0, g: 1, b: 0, a: 1 }, position: null }, { color: { r: 0, g: 0, b: 0, a: 1 }, position: null }],
  });
  writeStyleU32(s.cardRec, STYLE_U32.GRAD_REF, 1);
  runtime.handleDirty([{ node: s.card, mask: DIRTY.STYLE }]);
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'dirty frame failed');
  assert.equal(s.log.resolveTree, 1, 'dirty frame uses incremental resolveDirty');
  assert.equal(s.log.resolveDirty.length, 1);
  assert.equal(s.log.resolveDirty[0].length, 1);
  assert.equal(s.log.resolveDirty[0][0].node, s.card);
  assert.equal(s.log.resolveDirty[0][0].mask, DIRTY.STYLE, 'dirty mask is preserved for resolveDirty');
  assert.equal(s.log.calls[1].opts.dirtyNodes.length, 1);
  assert.equal(s.log.calls[1].opts.dirtyNodes[0], s.card, 'layout receives bare dirty nodes');
  const secondGrad = frames[1].plan.items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(secondGrad.length, 2, 'newly interned gradient handle appears on the dirty frame');
  assert.equal(secondGrad[1].auxHandle, 1);
  assert.equal(secondGrad[1].gradient.angle, 45);
  assert.deepEqual(secondGrad[1].gradient.stops.map((st) => st.offset), [0, 1]);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime accepts a resolveNode-only style resolver as the per-node lookup', () => {
  const s = createSiblingShapedHarness();
  const calls = [];
  const frames = [];
  const styleResolver = {
    resolveNode(node, opts) {
      calls.push({ node, opts });
      if (node.nodeType === 3) return s.styles.get(node.parentNode) || null;
      return s.styles.get(node) || null;
    },
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: { measureText: (text) => ({ width: text.length * 10, height: 16 }) },
    textRunsProvider: s.glyphRuns,
    renderer: {
      drawPlan(plan, packed) {
        frames.push({ plan, packed });
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 150, dpr: 1 },
  });
  runtime.init({ root: s.root });
  const res = runtime.renderFrame(8);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.ok(res.instanceCount > 0, `expected non-zero instanceCount, got ${res.instanceCount}`);
  assert.ok(res.drawnBoxes >= 2);
  assert.ok(res.drawnTextRuns >= 1);
  assert.ok(res.drawnGlyphs > 0);
  assert.ok(calls.length > 0, 'resolveNode is used for per-node style lookup');
  assert.equal(calls[0].opts.viewport.width, 200, 'resolveNode receives frame viewport options');
  assert.equal(calls.some((c) => c.node.nodeType === 3), true, 'text nodes resolve through resolveNode (M513 returns the inherited record)');
  assert.equal(s.log.calls[0].opts.getStyleRecord(s.textNode), s.cardRec, 'layout sees the inherited parent style record for text');
  assert.equal(frames[0].plan.items.some((i) => i.nodeId === 3 || i.nodeId === 31), false);
  assert.equal(frames[0].plan.textRuns.length, 1);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime validates required dependencies and index re-exports the full module surface', () => {
  assert.throws(() => createAirRuntime(null), TypeError);
  assert.throws(() => createAirRuntime({}), TypeError);
  assert.throws(() => createAirRuntime({ styleResolver: {}, layoutEngine: { layoutTree: () => null } }), TypeError);
  assert.throws(() => createAirRuntime({ styleResolver: { styleOf: () => null } }), TypeError);
  for (const name of [
    'createAirRuntime', 'createDiagnosticsCollector', 'createFrameScheduler',
    'buildRenderPlan', 'packRenderPlan', 'renderPlanItemToInstanceFields',
    'normalizeStyle', 'normalizeRect', 'normalizeColor4', 'normalizeViewport',
    'sanitizeRenderedRuns',
  ]) {
    assert.equal(typeof airRuntime[name], 'function', `index must export ${name}`);
  }
  const offsets = INSTANCE_ATTRIBS.map((a) => a.offsetFloats);
  assert.equal(offsets.length, INSTANCE_ATTRIBS.length);
  const buf = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeInstance(buf, 0, { aPosSize: [1, 2, 3, 4] });
  assert.deepEqual(Array.from(buf.slice(0, 4)), [1, 2, 3, 4]);
});

// Mirrors the WebGL2 renderer `drawPlan(plan = {})` input contract: reads `instances`, `count`/`instanceCount`,
// `textures` (falling back to `texturePages`/`textureBindings`) and `gradTable` from the FIRST argument and
// early-returns a zero-instance frame when no count/instances are present.
function createRealShapedRenderer() {
  const calls = {
    beginFrame: 0,
    endFrame: 0,
    drawArraysInstanced: [],
    uploads: [],
    instances: [],
    textureResolutions: [],
    gradientBatches: [],
  };
  const inputs = [];
  let lastFrame = { instanceCount: 0, drawCalls: 0, textureUploads: 0, drawMs: 0 };

  function lookupTexture(table, page) {
    if (table == null) return undefined;
    if (typeof table === 'function') return table(page);
    if (table instanceof Map) return table.get(page);
    if (Array.isArray(table) || ArrayBuffer.isView(table)) {
      return Number.isInteger(page) && page >= 0 ? table[page] : undefined;
    }
    return table[page];
  }

  return {
    calls,
    inputs,
    get lastFrame() {
      return lastFrame;
    },
    beginFrame(info) {
      calls.beginFrame += 1;
      calls.lastBeginFrame = info;
    },
    endFrame() {
      calls.endFrame += 1;
    },
    drawPlan(input) {
      inputs.push(input);
      const p = input || {};
      const instances = p.instances;
      let count = p.count !== undefined ? p.count : p.instanceCount;
      if (count === undefined) {
        count = instances && typeof instances.length === 'number'
          ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
          : 0;
      }
      if (!Number.isInteger(count) || count < 0) {
        throw new RangeError(`drawPlan: invalid instance count ${String(count)}`);
      }
      if (count > 0 && (!instances || typeof instances.length !== 'number')) {
        throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
      }
      if (count > 0 && instances.length < count * INSTANCE_STRIDE_FLOATS) {
        throw new RangeError('drawPlan: instances buffer shorter than count * 40');
      }
      if (count === 0) {
        lastFrame = { instanceCount: 0, drawCalls: 0, textureUploads: 0, drawMs: 0 };
        return lastFrame;
      }
      calls.uploads.push(instances);
      const textureTable = p.textures !== undefined
        ? p.textures
        : (p.texturePages !== undefined ? p.texturePages : p.textureBindings);
      const batches = [];
      let open = null;
      const decoded = [];
      for (let i = 0; i < count; i++) {
        const base = i * INSTANCE_STRIDE_FLOATS;
        const entry = {
          index: i,
          posSize: Array.from(instances.slice(base, base + 4)),
          color: Array.from(instances.slice(base + 16, base + 20)),
          params: Array.from(instances.slice(base + 20, base + 24)),
          extra: Array.from(instances.slice(base + 24, base + 28)),
          clip: Array.from(instances.slice(base + 32, base + 36)),
          uv: Array.from(instances.slice(base + 36, base + 40)),
        };
        const kind = Math.round(entry.params[0]);
        const page = entry.params[1];
        const texture = lookupTexture(textureTable, page);
        entry.texture = texture;
        decoded.push(entry);
        calls.textureResolutions.push({ index: i, page, texture });
        const key = `${kind}|${page}|${texture}|${entry.clip.join(',')}`;
        if (open && open.key === key) {
          open.count += 1;
          open.instanceCount = open.count;
        } else {
          open = { key, kind, page, texture, count: 1, instanceCount: 1, firstInstance: i };
          batches.push(open);
        }
      }
      for (const batch of batches) {
        if (batch.kind === RENDER_KIND.LINEAR_GRAD || batch.kind === RENDER_KIND.RADIAL_GRAD) {
          const table = p.gradTable;
          const ok = Boolean(table && table.data instanceof Float32Array && table.width * table.height * 4 <= table.data.length && table.stopCount > 0);
          calls.gradientBatches.push({ kind: batch.kind, hasGradTable: ok, stopCount: table ? table.stopCount : 0 });
          if (!ok) batch.gradientMissing = true;
        }
        calls.drawArraysInstanced.push({ mode: 4, first: 0, count: 4, instanceCount: batch.count });
      }
      calls.instances.push(decoded);
      lastFrame = { instanceCount: count, drawCalls: batches.length, textureUploads: 0, drawMs: 0 };
      return lastFrame;
    },
  };
}

test('runtime bridges drawPlan to the WebGL2 renderer contract (instances, count, textures) and rejects empty draws', () => {
  const renderer = createRealShapedRenderer();
  const deps = makeDeps();
  const bindings = { 1: 'glyph-atlas', 3: 'logo-tex' };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    ...deps,
    renderer,
    textureBindings: bindings,
    requestFrame: undefined,
    cancelFrame: undefined,
  });
  runtime.init({ root: deps.root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'frame failed');

  const drawInput = renderer.inputs[0];
  const itemCount = drawInput.items.length;
  assert.ok(itemCount > 0);
  assert.ok(drawInput.instances instanceof Float32Array, 'first drawPlan argument carries the packed instance buffer');
  assert.equal(drawInput.count, itemCount);
  assert.equal(drawInput.instanceCount, itemCount);
  assert.equal(drawInput.instances.length, itemCount * INSTANCE_STRIDE_FLOATS);
  assert.equal(drawInput.packed.buffer, drawInput.instances);
  assert.equal(Array.isArray(drawInput.items), true, 'logical plan fields remain on the draw input');
  assert.deepEqual(drawInput.textures, bindings, 'texture page bindings are passed as the draw textures table');
  assert.equal(Array.isArray(drawInput.textures), false, 'textures must not fall back to the texturePages index array');
  assert.equal(drawInput.gradTable, null, 'non-gradient frames omit gradTable so renderers bind their default 1-stop texture');
  assert.equal(drawInput.packed.gradTable, null);
  assert.equal(drawInput.gradTable, drawInput.packed.gradTable);

  assert.equal(renderer.calls.beginFrame, 1);
  assert.equal(renderer.calls.endFrame, 1);
  assert.equal(renderer.calls.uploads.length, 1);
  assert.equal(renderer.calls.uploads[0], drawInput.instances);
  const drawnTotal = renderer.calls.drawArraysInstanced.reduce((sum, call) => sum + call.instanceCount, 0);
  assert.equal(drawnTotal, itemCount, 'a real-shaped drawPlan(input) consumer draws every packed instance');
  assert.ok(renderer.calls.drawArraysInstanced.length >= 1);
  assert.equal(res.instanceCount, itemCount);
  assert.equal(res.drawCalls, renderer.calls.drawArraysInstanced.length);
  assert.equal(renderer.calls.instances[0].length, itemCount);
  const glyphTextures = renderer.calls.textureResolutions.filter((t) => t.page === 1);
  assert.ok(glyphTextures.length > 0);
  assert.equal(glyphTextures.every((t) => t.texture === 'glyph-atlas'), true, 'glyph page resolves through the binding table');
  const imageTextures = renderer.calls.textureResolutions.filter((t) => t.page === 3);
  assert.ok(imageTextures.length > 0);
  assert.equal(imageTextures.every((t) => t.texture === 'logo-tex'), true, 'image page resolves through the binding table');
  const snap = runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.ready, true);
  assert.equal(snap.lastFrame.instanceCount, itemCount);
  assert.equal(snap.lastFrame.drawCalls, res.drawCalls);

  // The previous logical-plan-first argument shape draws 0 instances in the same consumer.
  const legacyRenderer = createRealShapedRenderer();
  const legacyFrame = legacyRenderer.drawPlan({
    items: drawInput.items,
    boxes: drawInput.boxes,
    textRuns: drawInput.textRuns,
    texturePages: drawInput.texturePages,
  }, drawInput.packed, {});
  assert.equal(legacyFrame.instanceCount, 0);
  assert.equal(legacyFrame.drawCalls, 0);
  assert.equal(legacyRenderer.calls.drawArraysInstanced.length, 0);

  // A renderer reporting an empty draw for packed instances must fail the frame instead of reporting ready.
  const emptyRenderer = { drawPlan() { return { instanceCount: 0, drawCalls: 0, textureUploads: 0 }; } };
  const emptyDeps = makeDeps();
  const emptyRuntime = createAirRuntime({ renderPlanMode: 'js', ...emptyDeps, renderer: emptyRenderer, requestFrame: undefined, cancelFrame: undefined });
  emptyRuntime.init({ root: emptyDeps.root });
  const emptyRes = emptyRuntime.renderFrame(1);
  assert.equal(emptyRes.rendered, false);
  assert.equal(emptyRes.phase, 'draw');
  assert.match(emptyRes.error, /drew 0 instances/);
  const emptySnap = emptyRuntime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(emptySnap).ok, true);
  assert.equal(emptySnap.ready, false, 'an empty draw cannot report ready');
  assert.equal(emptySnap.frameCount, 0);
  assert.equal(emptySnap.errorPhase, 'draw');

  const zeroDrawRenderer = { drawPlan() { return { drawCalls: 0 }; } };
  const zeroDeps = makeDeps();
  const zeroRuntime = createAirRuntime({ renderPlanMode: 'js', ...zeroDeps, renderer: zeroDrawRenderer, requestFrame: undefined, cancelFrame: undefined });
  zeroRuntime.init({ root: zeroDeps.root });
  const zeroRes = zeroRuntime.renderFrame(1);
  assert.equal(zeroRes.rendered, false);
  assert.equal(zeroRes.phase, 'draw');
  assert.equal(zeroRuntime.getDiagnostics().ready, false);
});

test('runtime draw contract carries M516 shadow/gradient slots and a built gradTable end-to-end', () => {
  const s = createSiblingShapedHarness();
  const renderer = createRealShapedRenderer();
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: s.styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: { measureText: (text) => ({ width: text.length * 10, height: 16 }) },
    textRunsProvider: s.glyphRuns,
    renderer,
    viewport: { width: 200, height: 150, dpr: 1 },
  });
  runtime.init({ root: s.root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'frame failed');

  const input1 = renderer.inputs[0];
  assert.equal(input1.gradTable.stopCount, 2);
  assert.deepEqual(
    Array.from(input1.gradTable.data.slice(0, 16)),
    [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0],
    'gradTable stores each stop as [r,g,b,a] then [pos,0,0,0]',
  );
  const decoded1 = renderer.calls.instances[0];
  const shadow = decoded1.find((d) => d.params[0] === RENDER_KIND.BOX && (d.params[3] & INSTANCE_FLAGS.OUTER_SHADOW) !== 0);
  assert.ok(shadow, 'shadow instance carries the OUTER_SHADOW flag in aParams[3]');
  assert.deepEqual(shadow.posSize, [10, 10, 120, 40], 'shadow uses the unexpanded card rect');
  assert.deepEqual(shadow.extra, [4, 0, 2, 3], 'shadow aExtra = [blur, spread, offsetX, offsetY]');
  assert.deepEqual(shadow.color, [0, 0, 0, 0.5]);
  const linear = decoded1.find((d) => d.params[0] === RENDER_KIND.LINEAR_GRAD);
  assert.ok(linear, 'linear gradient instance is packed');
  assert.deepEqual(linear.extra, [90, 0, 2, 0], 'linear aExtra = [angleDeg, stopBase, stopCount, borderWidth]');
  assert.deepEqual(linear.uv, [0, 0, 1, 1]);
  assert.equal(renderer.calls.gradientBatches.length, 1);
  assert.equal(renderer.calls.gradientBatches[0].hasGradTable, true);
  assert.equal(renderer.calls.gradientBatches[0].stopCount, 2);

  s.tables.gradients.push({
    type: 'radial',
    descriptor: 'circle at center',
    stops: [
      { color: { r: 0, g: 1, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  });
  writeStyleU32(s.cardRec, STYLE_U32.GRAD_REF, 1);
  runtime.handleDirty([{ node: s.card, mask: DIRTY.STYLE }]);
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'dirty frame failed');

  const input2 = renderer.inputs[1];
  assert.equal(input2.gradTable.stopCount, 4, 'root linear stops then card radial stops occupy the rebuilt table');
  assert.deepEqual(
    Array.from(input2.gradTable.data.slice(0, 32)),
    [
      1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0,
      0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0,
    ],
    'dirty frame rebuilds gradTable from the newly interned radial gradient stops',
  );
  const decoded2 = renderer.calls.instances[1];
  const radial = decoded2.find((d) => d.params[0] === RENDER_KIND.RADIAL_GRAD);
  assert.ok(radial, 'radial gradient instance is packed on the dirty frame');
  const expectedRadius = Math.hypot(60, 20);
  closeArray(radial.extra, [expectedRadius, expectedRadius, 0, 0], 1e-3);
  assert.deepEqual(radial.uv, [2, 2, 0, 0], 'radial aUVRect = [stopBase, stopCount, 0, 0]');
  assert.equal(renderer.calls.gradientBatches.every((b) => b.hasGradTable), true);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

function createTextInheritanceHarness() {
  const textNode = { nodeType: 3, nodeId: 31, textContent: 'Hello world', parentNode: null };
  const card = { nodeType: 1, nodeId: 2, tagName: 'SPAN', childNodes: [textNode], parentNode: null };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [card], parentNode: null };
  textNode.parentNode = card;
  card.parentNode = root;

  const rootRec = createStyleRecord();
  const cardRec = createStyleRecord();
  writeStyleF32(cardRec, STYLE_U32.FONT_SIZE, 30);
  writeStyleF32(cardRec, STYLE_U32.LINE_HEIGHT, 36);
  writeStyleF32(cardRec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_G, 0);
  writeStyleF32(cardRec, STYLE_U32.COLOR_B, 0);
  writeStyleF32(cardRec, STYLE_U32.COLOR_A, 1);
  writeStyleF32(cardRec, STYLE_U32.OPACITY, 0.5);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_B, 1);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_A, 1);
  const styles = new Map([[root, rootRec], [card, cardRec]]);
  const sideTables = { shadows: [], transforms: [], gradients: [], images: [], fontFamilies: [] };

  const log = { resolveNodeCalls: [], measureCalls: [], layoutInputs: [], providerCtxs: [], measured: null };
  const styleResolver = {
    resolveTree() {
      return { styles, sideTables };
    },
    resolveDirty() {
      return { styles, sideTables };
    },
    resolveNode(node, opts) {
      log.resolveNodeCalls.push({ node, opts });
      // Mirrors M513: elements resolve themselves; text nodes return the nearest ancestor element's
      // computed StyleRecord — the same object stored in the styles map.
      if (node.nodeType === 3) {
        let parent = node.parentNode;
        while (parent) {
          if (parent.nodeType !== 3) return styles.get(parent) || null;
          parent = parent.parentNode;
        }
        return null;
      }
      return styles.get(node) || null;
    },
  };

  const layoutEngine = {
    layoutTree(rootNode, opts) {
      log.layoutInputs.push(opts);
      if (typeof opts.getStyleRecord !== 'function') throw new TypeError('air-layout requires opts.getStyleRecord');
      if (typeof opts.measureTextRun !== 'function') throw new TypeError('air-layout requires opts.measureTextRun');
      const nodes = new Map();
      nodes.set(rootNode, { x: 0, y: 0, w: 200, h: 100 });
      nodes.set(card, { x: 10, y: 10, w: 180, h: 60 });
      const record = opts.getStyleRecord(textNode);
      const fontSize = record ? readStyleF32(record, STYLE_U32.FONT_SIZE) : 16;
      const lineHeight = record ? readStyleF32(record, STYLE_U32.LINE_HEIGHT) : fontSize * 1.2;
      const measured = opts.measureTextRun({ text: textNode.textContent, style: { fontSize, lineHeight }, record });
      const textBox = { x: 14, y: 16, w: measured.width, h: measured.height };
      nodes.set(textNode, textBox);
      log.measured = { record, fontSize, lineHeight, measured, textBox };
      return { nodes };
    },
  };

  const fontEngine = {
    measureText(text, style) {
      log.measureCalls.push({ text, fontSize: style && style.fontSize });
      const fontSize = style && Number.isFinite(style.fontSize) ? style.fontSize : 16;
      return { width: text.length * fontSize * 0.5, height: fontSize * 1.2 };
    },
  };

  const textRunsProvider = (node, ctx) => {
    if (node !== textNode) return null;
    log.providerCtxs.push({ style: ctx.style, rect: ctx.rect });
    const rect = ctx.rect;
    const step = rect.w / node.textContent.length;
    const glyphs = [];
    for (let i = 0; i < node.textContent.length; i++) {
      glyphs.push({ rect: [rect.x + i * step, rect.y, step, rect.h], uvs: [0, 0, 1 / 11, 1], textureRef: 4 });
    }
    return { runs: [{ text: node.textContent, rect: [rect.x, rect.y, rect.w, rect.h], glyphs }] };
  };

  return { root, card, textNode, rootRec, cardRec, styles, styleResolver, layoutEngine, fontEngine, textRunsProvider, log };
}

test('runtime resolves inherited text style under resolveNode-only resolution: layout and glyph metrics agree', () => {
  const h = createTextInheritanceHarness();
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: h.styleResolver,
    layoutEngine: h.layoutEngine,
    fontEngine: h.fontEngine,
    textRunsProvider: h.textRunsProvider,
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 100, dpr: 1 },
  });
  runtime.init({ root: h.root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'frame failed');

  const layoutOpts = h.log.layoutInputs[0];
  assert.equal(layoutOpts.getStyleRecord(h.textNode), h.cardRec, 'M515 getStyleRecord(textNode) returns the parent computed StyleRecord');
  assert.equal(h.log.measured.fontSize, 30);
  assert.equal(h.log.measured.lineHeight, 36);
  assert.equal(h.log.measured.measured.width, 165, '11 chars * 30px * 0.5');
  assert.equal(h.log.measured.measured.height, 36);
  assert.ok(h.log.measureCalls.some((c) => c.text === 'Hello world' && c.fontSize === 30), 'measureText receives the 30px inherited font size');
  assert.equal(h.log.resolveNodeCalls.some((c) => c.node === h.textNode), true, 'text node style resolves through resolveNode');
  assert.equal(
    h.log.resolveNodeCalls.every((c) => c.opts && c.opts.viewport && c.opts.viewport.width === 200),
    true,
    'resolveNode receives the frame viewport options',
  );

  const plan = frames[0];
  const glyphs = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 11);
  assert.equal(plan.textRuns.length, 1);
  assert.deepEqual(plan.textRuns[0].rect, [14, 16, 165, 36], 'text run rect matches the M515 text box measured at 30px');
  assert.deepEqual(glyphs[0].rect, [14, 16, 15, 36], 'glyph quads follow the 30px layout box');
  assert.equal(glyphs.every((g) => g.fontSize === 30), true, 'glyph items carry the resolved 30px fontSize metadata');
  assert.equal(h.log.providerCtxs[0].style.fontSize, 30, 'text provider receives the inherited 30px style');
  assert.equal(h.log.providerCtxs[0].rect.w, 165, 'text provider receives the layout text box');
  // Parent opacity 0.5 is applied once by the element walk, not again through the inherited record.
  closeArray(glyphs[0].color, [1, 0, 0, 0.5], 1e-6);
  const cardBox = plan.items.find((i) => i.kind === RENDER_KIND.BOX && i.nodeId === 2);
  assert.ok(cardBox);
  closeArray(cardBox.color, [0, 0, 1, 0.5], 1e-6);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime handleDirty: bare-VNode full invalidation absorbs partial masks in both orders and across failure retry', () => {
  const h = createHarness({ manual: true });
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  assert.equal(h.runtime.renderFrame(1).rendered, true);

  h.runtime.handleDirty([h.deps.childNode]);
  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
  assert.equal(h.runtime.renderFrame(2).rendered, true);
  assert.equal(h.deps.log.resolveDirty.length, 1);
  assert.equal(h.deps.log.resolveDirty[0][0], h.deps.childNode, 'bare then masked keeps the bare VNode (full invalidation)');

  h.runtime.handleDirty([{ node: h.deps.imgNode, mask: DIRTY.STYLE }]);
  h.runtime.handleDirty([h.deps.imgNode]);
  assert.equal(h.runtime.renderFrame(3).rendered, true);
  assert.equal(h.deps.log.resolveDirty[1][0], h.deps.imgNode, 'masked then bare keeps the bare VNode (full invalidation)');

  h.runtime.handleDirty([{ node: h.deps.textNode }]);
  h.runtime.handleDirty([{ node: h.deps.textNode, mask: DIRTY.TEXT }]);
  assert.equal(h.runtime.renderFrame(4).rendered, true);
  assert.equal(h.deps.log.resolveDirty[2][0], h.deps.textNode, 'an unmasked record is full invalidation and stays bare');

  let explode = false;
  const originalLayout = h.deps.layoutEngine.layoutTree;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    if (explode) throw new Error('layout boom');
    return originalLayout(node, ctx);
  };
  explode = true;
  h.runtime.handleDirty([h.deps.root]);
  h.runtime.handleDirty([{ node: h.deps.root, mask: DIRTY.STYLE }]);
  const failed = h.runtime.renderFrame(5);
  assert.equal(failed.rendered, false);
  assert.equal(failed.phase, 'layout');
  explode = false;
  const retried = h.runtime.renderFrame(6);
  assert.equal(retried.rendered, true, retried.error || 'retry failed');
  assert.equal(h.deps.log.resolveDirty.length, 5, 'the failed frame resolved dirty state before layout threw, then the retry resolved again');
  assert.equal(h.deps.log.resolveDirty[3][0], h.deps.root, 'failed frame passes the bare VNode to resolveDirty');
  assert.equal(h.deps.log.resolveDirty[4][0], h.deps.root, 'failure restore keeps full invalidation');
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);

  // A masked dirty arriving while the frame fails must not narrow the previously queued bare VNode.
  let firstAttempt = true;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    if (firstAttempt) {
      firstAttempt = false;
      h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
      throw new Error('layout boom mid-frame');
    }
    return originalLayout(node, ctx);
  };
  h.runtime.handleDirty([h.deps.childNode]);
  const midFail = h.runtime.renderFrame(7);
  assert.equal(midFail.rendered, false);
  assert.equal(midFail.phase, 'layout');
  assert.equal(h.deps.log.resolveDirty[5][0], h.deps.childNode, 'pre-layout resolve sees the bare VNode');
  const midRetry = h.runtime.renderFrame(8);
  assert.equal(midRetry.rendered, true, midRetry.error || 'mid-frame retry failed');
  assert.equal(h.deps.log.resolveDirty.length, 7);
  assert.equal(h.deps.log.resolveDirty[6][0], h.deps.childNode, 'mid-frame masked dirty cannot narrow the bare VNode');
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);
});

function runtimeGlyphSlot(buf, index, name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  const base = index * INSTANCE_STRIDE_FLOATS + attrib.offsetFloats;
  return Array.from(buf.slice(base, base + 4));
}

test('runtime bridges M514 layoutText(options) + emitGlyphQuads quads with atlas UVs, pages and glyph tint', () => {
  const textNode = { nodeType: 3, nodeId: 41, textContent: 'ABC' };
  const card = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [card] };
  textNode.parentNode = card;
  card.parentNode = root;
  const rootRec = createStyleRecord();
  const cardRec = createStyleRecord();
  writeStyleF32(cardRec, STYLE_U32.FONT_SIZE, 30);
  writeStyleF32(cardRec, STYLE_U32.LINE_HEIGHT, 36);
  writeStyleF32(cardRec, STYLE_U32.COLOR_R, 0.25);
  writeStyleF32(cardRec, STYLE_U32.COLOR_G, 0.5);
  writeStyleF32(cardRec, STYLE_U32.COLOR_B, 0.75);
  writeStyleF32(cardRec, STYLE_U32.COLOR_A, 1);
  const styles = new Map([[root, rootRec], [card, cardRec]]);
  const sideTables = { gradients: [], shadows: [], transforms: [], images: [] };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 100 }],
    [card, { x: 10, y: 10, w: 180, h: 60 }],
    [textNode, { x: 14, y: 16, w: 120, h: 36 }],
  ]);
  const layoutCalls = [];
  const layoutEngine = {
    layoutTree() {
      return { nodes: boxes };
    },
  };
  const fontEngine = {
    layoutText(options) {
      layoutCalls.push(options);
      if (!options || typeof options !== 'object' || Array.isArray(options) || !options.font || typeof options.metricsProvider !== 'object') {
        throw new TypeError('layoutText requires options { text, font, metricsProvider }');
      }
      const advance = options.font.sizePx * 0.5;
      const lineHeight = options.lineHeightPx;
      const glyphs = [...options.text].map((ch, i) => ({
        codePoint: ch.codePointAt(0), char: ch, advancePx: advance, x: i * advance, lineIndex: 0,
      }));
      const width = glyphs.length * advance;
      return {
        text: options.text,
        visualText: options.text,
        lines: [{ text: options.text, width, height: lineHeight, baselineY: lineHeight - 6, x: 0, y: 0, lineIndex: 0, glyphs }],
        rect: { width, height: lineHeight },
        width,
        height: lineHeight,
        glyphCount: glyphs.length,
      };
    },
    emitGlyphQuads({ lines, originX, originY, color }) {
      const quads = [];
      let i = 0;
      for (const line of lines) {
        for (const glyph of line.glyphs) {
          const quad = {
            x: originX + glyph.x,
            y: originY + line.baselineY - 12,
            w: 12,
            h: 14,
            u0: 0.01 * (i + 1),
            v0: 0.02,
            u1: 0.01 * (i + 1) + 0.05,
            v1: 0.22,
            color: color.slice(),
            clipRect: null,
          };
          Object.defineProperty(quad, 'pageIndex', { value: 1 + (i % 2), enumerable: false, writable: true, configurable: true });
          quads.push(quad);
          i += 1;
        }
      }
      return quads;
    },
    atlas: { getGlyph: () => null },
  };
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      resolveTree: () => ({ styles, sideTables }),
      resolveNode: (node) => (node.nodeType === 3 ? styles.get(node.parentNode) || null : styles.get(node) || null),
    },
    layoutEngine,
    fontEngine,
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 100, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.equal(layoutCalls.length, 1);
  const opts = layoutCalls[0];
  assert.equal(opts.text, 'ABC');
  assert.equal(opts.font.sizePx, 30);
  assert.equal(opts.font.family, 'font');
  assert.equal(opts.font.weight, 400);
  assert.equal(opts.lineHeightPx, 36);
  assert.equal(opts.letterSpacing, 0);
  assert.equal(opts.whiteSpace, 'normal');
  assert.equal(opts.textAlign, 'left');
  assert.equal(opts.textTransform, 'none');
  assert.equal(opts.maxWidth, 180, 'maxWidth comes from the containing card content width (180), not the text node box');
  assert.equal(opts.width, 180);
  assert.equal(typeof opts.metricsProvider.getAdvance, 'function');
  assert.equal(typeof opts.metricsProvider.getMetrics, 'function');
  assert.equal(opts.metricsProvider.getAdvance(opts.font, 65), 15, 'fallback metrics provider uses fontSize * 0.5 without measureText');
  const metrics = opts.metricsProvider.getMetrics(opts.font);
  assert.equal(metrics.ascent + metrics.descent, 36);

  const drawInput = frames[0];
  assert.equal(drawInput.items.filter((i) => i.kind === RENDER_KIND.BOX).length, 0);
  const glyphItems = drawInput.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphItems.length, 3);
  assert.deepEqual(glyphItems.map((i) => i.texOrAtlasPage), [1, 2, 1], 'non-enumerable pageIndex survives to texOrAtlasPage');
  const expectedUvs = [
    [0.01, 0.02, 0.06, 0.22],
    [0.02, 0.02, 0.07, 0.22],
    [0.03, 0.02, 0.08, 0.22],
  ];
  glyphItems.forEach((item, i) => closeArray(item.glyphUvs, expectedUvs[i], 1e-9));
  assert.equal(glyphItems.some((i) => i.glyphUvs.join(',') === '0,0,1,1'), false, 'glyph atlas UVs are never the full-page default');
  assert.deepEqual(glyphItems.map((i) => i.rect), [[14, 34, 12, 14], [29, 34, 12, 14], [44, 34, 12, 14]]);
  glyphItems.forEach((item) => closeArray(item.color, [0.25, 0.5, 0.75, 1], 1e-6));
  assert.deepEqual(drawInput.textRuns[0].rect, [14, 16, 120, 36]);
  assert.equal(drawInput.textRuns[0].text, 'ABC');

  closeArray(runtimeGlyphSlot(drawInput.instances, 0, 'aUVRect'), expectedUvs[0], 1e-6);
  assert.deepEqual(runtimeGlyphSlot(drawInput.instances, 0, 'aParams'), [RENDER_KIND.GLYPH, 1, -1, 0]);
  closeArray(runtimeGlyphSlot(drawInput.instances, 1, 'aUVRect'), expectedUvs[1], 1e-6);
  assert.deepEqual(runtimeGlyphSlot(drawInput.instances, 1, 'aParams'), [RENDER_KIND.GLYPH, 2, -1, 0]);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime options-only M514 layoutText lines fail closed without atlas UVs and legacy fontEngine.layoutText(node, ctx) still works', () => {
  const makeScene = () => {
    const textNode = { nodeType: 3, nodeId: 51, textContent: 'AB' };
    const card = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
    const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [card] };
    textNode.parentNode = card;
    card.parentNode = root;
    const rootRec = createStyleRecord();
    const cardRec = createStyleRecord();
    writeStyleF32(cardRec, STYLE_U32.FONT_SIZE, 20);
    writeStyleF32(cardRec, STYLE_U32.LINE_HEIGHT, 24);
    writeStyleF32(cardRec, STYLE_U32.COLOR_R, 1);
    writeStyleF32(cardRec, STYLE_U32.COLOR_G, 1);
    writeStyleF32(cardRec, STYLE_U32.COLOR_B, 1);
    writeStyleF32(cardRec, STYLE_U32.COLOR_A, 1);
    const styles = new Map([[root, rootRec], [card, cardRec]]);
    const sideTables = { gradients: [], shadows: [], transforms: [], images: [] };
    const boxes = new Map([
      [root, { x: 0, y: 0, w: 100, h: 60 }],
      [card, { x: 0, y: 0, w: 100, h: 60 }],
      [textNode, { x: 5, y: 6, w: 60, h: 24 }],
    ]);
    return { root, textNode, styles, sideTables, boxes };
  };
  const runRuntime = (fontEngine) => {
    const scene = makeScene();
    const frames = [];
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: {
        resolveTree: () => ({ styles: scene.styles, sideTables: scene.sideTables }),
        resolveNode: (node) => (node.nodeType === 3 ? scene.styles.get(node.parentNode) || null : scene.styles.get(node) || null),
      },
      layoutEngine: { layoutTree: () => ({ nodes: scene.boxes }) },
      fontEngine,
      renderer: {
        drawPlan(input) {
          frames.push(input);
          return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
        },
      },
      viewport: { width: 100, height: 60, dpr: 1 },
    });
    runtime.init({ root: scene.root });
    const res = runtime.renderFrame(8);
    return { res, frames, runtime };
  };

  const optionsCalls = [];
  const optionsOnly = runRuntime({
    layoutText(options) {
      optionsCalls.push(options);
      if (!options || typeof options !== 'object' || Array.isArray(options) || !options.font) {
        throw new TypeError('options-only layoutText requires options');
      }
      return {
        text: options.text,
        visualText: options.text,
        lines: [{
          text: options.text,
          width: 20,
          height: options.lineHeightPx,
          baselineY: 18,
          x: 0,
          y: 0,
          lineIndex: 0,
          glyphs: [
            { codePoint: 65, char: 'A', advancePx: 10, x: 0, lineIndex: 0 },
            { codePoint: 66, char: 'B', advancePx: 10, x: 10, lineIndex: 0 },
          ],
        }],
        rect: { width: 20, height: options.lineHeightPx },
        width: 20,
        height: options.lineHeightPx,
        glyphCount: 2,
      };
    },
  });
  assert.equal(optionsOnly.res.rendered, false, 'bare { lines } without atlas UVs/page must not report a blank ready frame');
  assert.equal(optionsOnly.res.phase, 'build');
  assert.equal(optionsOnly.res.code, 'AIR_RUNTIME_GLYPHS_UNAVAILABLE');
  assert.match(optionsOnly.res.error, /AIR_RUNTIME_GLYPHS_UNAVAILABLE/);
  assert.equal(optionsOnly.runtime.getDiagnostics().ready, false);
  assert.equal(optionsOnly.frames.length, 0, 'no unpaintable default-UV glyph instances are emitted');
  assert.equal(optionsCalls.length, 1);
  assert.equal(optionsCalls[0].text, 'AB');
  assert.equal(optionsCalls[0].font.sizePx, 20);
  assert.equal(optionsCalls[0].lineHeightPx, 24);
  assert.equal(optionsCalls[0].maxWidth, 100, 'maxWidth comes from the containing card content width');
  assert.equal(optionsCalls[0].width, 100);

  const legacyCalls = [];
  const legacy = runRuntime({
    layoutText(node, ctx) {
      legacyCalls.push({ node, ctx });
      if (!node || node.nodeType !== 3) throw new TypeError('legacy layoutText expects a text node');
      return {
        runs: [{
          text: node.textContent,
          rect: [5, 6, 30, 24],
          glyphs: [{ rect: [5, 6, 10, 24], uvs: [0, 0, 0.5, 1], textureRef: 4 }],
        }],
      };
    },
  });
  assert.equal(legacy.res.rendered, true, legacy.res.error || 'legacy frame failed');
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].node.nodeType, 3);
  assert.equal(legacyCalls[0].ctx.rect.w, 60);
  const legacyGlyphs = legacy.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(legacyGlyphs.length, 1);
  assert.deepEqual(legacyGlyphs[0].glyphUvs, [0, 0, 0.5, 1]);
  assert.equal(legacyGlyphs[0].texOrAtlasPage, 4);
});

test('runtime reuses gradTable storage across frames, scales stop alpha by opacity and omits it without gradients', () => {
  const s = createSiblingShapedHarness();
  const inputs = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: s.styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: { measureText: (text) => ({ width: text.length * 10, height: 16 }) },
    textRunsProvider: s.glyphRuns,
    renderer: {
      drawPlan(input) {
        inputs.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 150, dpr: 1 },
  });
  runtime.init({ root: s.root });

  const f1 = runtime.renderFrame(16);
  assert.equal(f1.rendered, true, f1.error || 'frame 1 failed');
  const table1 = inputs[0].gradTable;
  assert.ok(table1, 'gradient frame carries gradTable');
  assert.equal(table1.stopCount, 2);
  const data1 = table1.data;
  const version1 = table1.version;
  assert.deepEqual(Array.from(data1.slice(0, 16)), [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);

  writeStyleF32(s.rootRec, STYLE_U32.OPACITY, 0.5);
  runtime.handleDirty([{ node: s.root, mask: DIRTY.STYLE }]);
  const f2 = runtime.renderFrame(32);
  assert.equal(f2.rendered, true, f2.error || 'frame 2 failed');
  const table2 = inputs[1].gradTable;
  assert.equal(table2, table1, 'reusable gradTable descriptor object is stable across frames');
  assert.equal(table2.data, data1, 'backing Float32Array is reused across frames');
  assert.ok(table2.version > version1, 'opacity change alters stop alpha and increments version');
  assert.deepEqual(Array.from(table2.data.slice(0, 16)), [1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 1, 0.5, 1, 0, 0, 0], 'gradTable stops carry opacity-scaled alpha');
  const grad2 = inputs[1].items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(grad2.length, 1);
  closeArray(grad2[0].color, [1, 0, 0, 0.5], 1e-6, 'gradient item first color alpha matches the scaled stops');
  const version2 = table2.version;

  runtime.handleDirty([{ node: s.card, mask: DIRTY.STYLE }]);
  const f3 = runtime.renderFrame(48);
  assert.equal(f3.rendered, true, f3.error || 'frame 3 failed');
  assert.equal(inputs[2].gradTable, table1);
  assert.equal(inputs[2].gradTable.data, data1);
  assert.equal(inputs[2].gradTable.version, version2, 'identical stops on a dirty frame keep version stable');
  assert.deepEqual(Array.from(inputs[2].gradTable.data.slice(0, 16)), [1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 1, 0.5, 1, 0, 0, 0]);

  writeStyleU32(s.rootRec, STYLE_U32.GRAD_REF, 1);
  runtime.handleDirty([{ node: s.root, mask: DIRTY.STYLE }]);
  const f4 = runtime.renderFrame(64);
  assert.equal(f4.rendered, true, f4.error || 'frame 4 failed');
  assert.equal(inputs[3].gradTable, null, 'non-gradient frame reports null gradTable instead of allocating a table');
  assert.equal(inputs[3].packed.gradTable, null);

  writeStyleF32(s.rootRec, STYLE_U32.OPACITY, 1);
  s.tables.gradients.push({
    type: 'linear',
    angle: 45,
    stops: [
      { color: { r: 0, g: 1, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  });
  writeStyleU32(s.rootRec, STYLE_U32.GRAD_REF, 1);
  runtime.handleDirty([{ node: s.root, mask: DIRTY.STYLE }]);
  const f5 = runtime.renderFrame(80);
  assert.equal(f5.rendered, true, f5.error || 'frame 5 failed');
  const table5 = inputs[4].gradTable;
  assert.ok(table5);
  assert.equal(table5, table1, 'descriptor identity survives non-gradient frames and stop changes');
  assert.equal(table5.data, data1, 'same backing array when capacity is sufficient');
  assert.ok(table5.version > version2, 'changed stops increment version');
  assert.deepEqual(Array.from(table5.data.slice(0, 16)), [0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});


function createMc514LikeAtlas(initial = {}) {
  const glyphs = new Map();
  const lookups = [];
  function lookupCodePoint(key) {
    if (typeof key === 'number') return Number.isInteger(key) && key >= 0 && key <= 0x10ffff ? key : null;
    if (typeof key === 'string' && key.length > 0) {
      const cps = Array.from(key);
      if (cps.length === 1) return cps[0].codePointAt(0);
    }
    return null;
  }
  function normalizeFont(font) {
    const f = font && typeof font === 'object' ? font : {};
    const rawFamily = f.family !== undefined && f.family !== null && f.family !== '' ? f.family
      : (f.fontFamily !== undefined && f.fontFamily !== null && f.fontFamily !== '' ? f.fontFamily : 'font');
    const weightNum = Number(f.weight);
    const weight = Number.isFinite(weightNum) && weightNum > 0 ? weightNum : 400;
    const faceStyle = typeof f.style === 'string' && f.style.length > 0 ? f.style : 'normal';
    const sizeNum = f.sizePx !== undefined ? Number(f.sizePx) : (f.fontSizePx !== undefined ? Number(f.fontSizePx) : 16);
    const sizePx = Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : 16;
    return { family: String(rawFamily), weight, style: faceStyle, sizePx };
  }
  function canonicalKey(font, cp) {
    if (font && font.keyPrefix !== undefined) return `${font.keyPrefix}|${cp}`;
    if (font && font.cacheKey !== undefined) return `${font.cacheKey}|${cp}`;
    const spec = normalizeFont(font);
    return `${spec.family}|${spec.weight}|${spec.style}|${spec.sizePx}|${cp}`;
  }
  for (const [key, value] of Object.entries(initial)) {
    const suffix = /\|(\d+)$/.exec(key) || /:(\d+)$/.exec(key);
    const cp = value.codePoint !== undefined ? value.codePoint : (suffix ? Number(suffix[1]) : undefined);
    glyphs.set(key, {
      key,
      pageIndex: 0,
      x: 0, y: 0,
      width: 10, height: 16,
      u0: 0, v0: 0, u1: 0.1, v1: 0.1,
      penOffsetX: 0, baselineY: 14, advancePx: 10,
      codePoint: cp,
      char: cp !== undefined ? String.fromCodePoint(cp) : undefined,
      ...value,
    });
  }
  const atlas = {
    lookups,
    glyphs,
    getGlyph(key) {
      lookups.push(key);
      if (key === undefined || key === null) return null;
      let rec = glyphs.get(key);
      if (!rec) {
        const cp = lookupCodePoint(key);
        if (cp !== null) {
          for (const candidate of glyphs.values()) {
            if (candidate.codePoint === cp) { rec = candidate; break; }
          }
        }
      }
      if (!rec) return null;
      return {
        key: rec.key,
        pageIndex: rec.pageIndex,
        x: rec.x, y: rec.y, width: rec.width, height: rec.height,
        u0: rec.u0, v0: rec.v0, u1: rec.u1, v1: rec.v1,
        penOffsetX: rec.penOffsetX, baselineY: rec.baselineY,
        codePoint: rec.codePoint, char: rec.char, advancePx: rec.advancePx,
      };
    },
    addGlyphFromPlatform(rasterizer, codePoint, font, extra = {}) {
      const cp = typeof codePoint === 'string' ? codePoint.codePointAt(0) : codePoint;
      const provisionalKey = extra.key !== undefined ? extra.key : canonicalKey(font, cp);
      const existing = atlas.getGlyph(provisionalKey);
      if (existing) return existing;
      const raster = rasterizer(cp, font);
      if (!raster) return null;
      const key = typeof raster.key === 'string' ? raster.key : provisionalKey;
      const rec = {
        key,
        pageIndex: 0,
        x: 0, y: 0,
        width: raster.width !== undefined ? raster.width : 10,
        height: raster.height !== undefined ? raster.height : 16,
        u0: 0.25, v0: 0.25, u1: 0.35, v1: 0.45,
        penOffsetX: -(raster.bearingX !== undefined ? raster.bearingX : 0),
        baselineY: raster.baselineY !== undefined ? raster.baselineY : 14,
        advancePx: raster.advancePx !== undefined ? raster.advancePx : null,
        codePoint: cp,
        char: String.fromCodePoint(cp),
      };
      glyphs.set(key, rec);
      return rec;
    },
  };
  return atlas;
}

function createMc514LikeLayoutText(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || !options.font || !options.metricsProvider) {
    throw new TypeError('M514 layoutText requires options { text, font, metricsProvider }');
  }
  const metrics = options.metricsProvider;
  const font = options.font;
  metrics.getMetrics(font);
  const lineHeightPx = options.lineHeightPx !== undefined && Number.isFinite(options.lineHeightPx) && options.lineHeightPx > 0
    ? options.lineHeightPx
    : font.sizePx * 1.2;
  const advanceFor = (cp) => {
    const raw = metrics.getAdvance.length >= 2 ? metrics.getAdvance(font, cp) : metrics.getAdvance(cp);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : font.sizePx * 0.5;
  };
  const text = String(options.text === undefined || options.text === null ? '' : options.text);
  const normalized = text.replace(/\s+/g, ' ').trim();
  const maxWidth = options.maxWidth !== undefined && Number.isFinite(options.maxWidth) ? options.maxWidth : Infinity;
  const words = normalized.length === 0 ? [''] : normalized.split(' ');
  const widthOf = (s) => {
    let w = 0;
    for (const ch of s) w += advanceFor(ch.codePointAt(0));
    return w;
  };
  const linesText = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && widthOf(candidate) > maxWidth + 1e-6) {
      linesText.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  linesText.push(current);
  const contentWidth = Math.max(0, ...linesText.map(widthOf));
  const alignWidth = options.width !== undefined && Number.isFinite(options.width)
    ? options.width
    : (maxWidth !== Infinity ? maxWidth : contentWidth);
  const lines = linesText.map((lineText, lineIndex) => {
    const width = widthOf(lineText);
    let xOffset = 0;
    if (options.textAlign === 'right' || options.textAlign === 'end') xOffset = alignWidth - width;
    else if (options.textAlign === 'center') xOffset = (alignWidth - width) / 2;
    let pen = xOffset;
    const glyphs = [];
    for (const ch of lineText) {
      const cp = ch.codePointAt(0);
      const advancePx = advanceFor(cp);
      glyphs.push({ codePoint: cp, char: ch, advancePx, x: pen, lineIndex });
      pen += advancePx;
    }
    return {
      text: lineText,
      width,
      height: lineHeightPx,
      baselineY: lineIndex * lineHeightPx + lineHeightPx - 4,
      x: xOffset,
      y: lineIndex * lineHeightPx,
      lineIndex,
      glyphs,
    };
  });
  return {
    text,
    visualText: text,
    lines,
    rect: { width: Math.max(contentWidth, alignWidth), height: lines.length * lineHeightPx },
    width: Math.max(contentWidth, alignWidth),
    height: lines.length * lineHeightPx,
    glyphCount: lines.reduce((n, l) => n + l.glyphs.length, 0),
  };
}

function createMc514LikeFontEngine({ atlas = null } = {}) {
  const log = { layoutCalls: [], emitCalls: [] };
  const fontEngine = {
    layoutText(options) {
      log.layoutCalls.push(options);
      return createMc514LikeLayoutText(options);
    },
    emitGlyphQuads(call) {
      log.emitCalls.push(call);
      const { lines = [], atlas: callAtlas, originX = 0, originY = 0, color = [1, 1, 1, 1], font, keyResolver, skipMissing = true } = call || {};
      const quads = [];
      if (!callAtlas || typeof callAtlas.getGlyph !== 'function') return quads;
      for (const line of lines) {
        if (!line || !Array.isArray(line.glyphs)) continue;
        for (const glyph of line.glyphs) {
          const cp = glyph.codePoint;
          let info = null;
          let resolvedKey;
          if (glyph.key !== undefined && glyph.key !== null) {
            resolvedKey = glyph.key;
            info = callAtlas.getGlyph(resolvedKey);
          } else if (typeof keyResolver === 'function') {
            resolvedKey = keyResolver(glyph, line, font);
            info = resolvedKey !== undefined && resolvedKey !== null ? callAtlas.getGlyph(resolvedKey) : null;
          }
          if (!info) {
            if (skipMissing) continue;
            quads.push({
              x: 0, y: 0, w: 0, h: 0, u0: 0, v0: 0, u1: 0, v1: 0,
              color: Array.isArray(color) ? color.slice() : color,
              clipRect: null, pageIndex: -1, key: resolvedKey !== undefined ? resolvedKey : cp, codePoint: cp, missing: true,
            });
            continue;
          }
          const quad = {
            x: originX + (glyph.x !== undefined ? glyph.x : 0) + info.penOffsetX,
            y: originY + (line.baselineY || 0) - (info.baselineY || 0),
            w: info.width,
            h: info.height,
            u0: info.u0,
            v0: info.v0,
            u1: info.u1,
            v1: info.v1,
            color: Array.isArray(color) ? color.slice() : color,
            clipRect: null,
          };
          Object.defineProperty(quad, 'pageIndex', { value: info.pageIndex, enumerable: false, writable: true, configurable: true });
          quads.push(quad);
        }
      }
      return quads;
    },
  };
  if (atlas) fontEngine.atlas = atlas;
  return { fontEngine, log };
}

test('runtime resolves M513 StyleRecord font-family via sideTables.fontFamilies for layoutText and metricsProvider', () => {
  const textNode = { nodeType: 3, nodeId: 71, textContent: 'Hello Arial' };
  const label = { nodeType: 1, nodeId: 70, tagName: 'DIV', className: 'label', childNodes: [textNode] };
  const root = { nodeType: 1, nodeId: 69, tagName: 'DIV', childNodes: [label] };
  textNode.parentNode = label;
  label.parentNode = root;
  const rootRec = createStyleRecord();
  const labelRec = createStyleRecord();
  writeStyleF32(labelRec, STYLE_U32.FONT_SIZE, 20);
  writeStyleF32(labelRec, STYLE_U32.LINE_HEIGHT, 24);
  writeStyleF32(labelRec, STYLE_U32.FONT_WEIGHT, 400);
  writeStyleF32(labelRec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(labelRec, STYLE_U32.COLOR_G, 1);
  writeStyleF32(labelRec, STYLE_U32.COLOR_B, 1);
  writeStyleF32(labelRec, STYLE_U32.COLOR_A, 1);
  writeStyleU32(labelRec, STYLE_U32.FONT_FAMILY_STR_ID, 0);
  const styles = new Map([[root, rootRec], [label, labelRec]]);
  const sideTables = { fontFamilies: ['"Arial", sans-serif'], gradients: [], shadows: [], transforms: [], images: [] };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 400, h: 100, contentX: 0, contentY: 0, contentW: 400, contentH: 100 }],
    [label, { x: 0, y: 0, w: 300, h: 40, contentX: 0, contentY: 0, contentW: 300, contentH: 40 }],
    [textNode, { x: 0, y: 0, w: 160, h: 24, contentX: 0, contentY: 0, contentW: 160, contentH: 24 }],
  ]);
  const metricsCalls = [];
  const faceNotFound = (family) => {
    const err = new Error(`no face registered for family "${String(family)}"; call openFace(fontBytes, { family }) first`);
    err.code = 'FACE_NOT_FOUND';
    return err;
  };
  const FULL_FAMILY = 'Arial, sans-serif';
  const strictMetrics = {
    getAdvance(face, cp) {
      const family = face && (face.family !== undefined ? face.family : face.fontFamily);
      metricsCalls.push({ kind: 'advance', family, sizePx: face && face.sizePx, cp });
      if (family !== FULL_FAMILY) throw faceNotFound(family);
      return (face && Number(face.sizePx) > 0 ? Number(face.sizePx) : 20) * 0.5;
    },
    getMetrics(face) {
      const family = face && (face.family !== undefined ? face.family : face.fontFamily);
      metricsCalls.push({ kind: 'metrics', family, sizePx: face && face.sizePx });
      if (family !== FULL_FAMILY) throw faceNotFound(family);
      return { ascentPx: 16, descentPx: 4, lineHeightPx: 24 };
    },
  };
  const unique = [...new Set([...'Hello Arial'].map((ch) => ch.codePointAt(0)))];
  const atlasGlyphs = {};
  unique.forEach((cp, i) => {
    atlasGlyphs[`${FULL_FAMILY}|400|normal|20|${cp}`] = {
      u0: 0.01 * (i + 1), v0: 0.02, u1: 0.01 * (i + 1) + 0.008, v1: 0.05,
      width: 10, height: 16, penOffsetX: 0, baselineY: 14, pageIndex: 0,
    };
  });
  const atlas = createMc514LikeAtlas(atlasGlyphs);
  const engine = createMc514LikeFontEngine({ atlas });
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      resolveTree: () => ({ styles, sideTables }),
      resolveNode: (node) => (node.nodeType === 3 ? styles.get(node.parentNode) || null : styles.get(node) || null),
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    metricsProvider: strictMetrics,
    fontEngine: engine.fontEngine,
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 1 };
      },
    },
    viewport: { width: 400, height: 100, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.equal(engine.log.layoutCalls.length, 1);
  const opts = engine.log.layoutCalls[0];
  assert.equal(opts.font.family, FULL_FAMILY, 'font-family handle resolves through sideTables.fontFamilies and preserves the complete CSS list');
  assert.deepEqual(opts.font.familyList, ['Arial', 'sans-serif'], 'layout descriptor also carries the parsed family names');
  assert.equal(opts.font.sizePx, 20);
  assert.equal(opts.font.weight, 400);
  assert.equal(opts.metricsProvider, strictMetrics);
  assert.ok(metricsCalls.length > 0);
  assert.equal(metricsCalls.every((c) => c.family === FULL_FAMILY), true, 'metricsProvider receives the complete resolved family list, never "font"');
  const glyphs = frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 11);
  assert.equal(glyphs.every((g) => g.texOrAtlasPage === 0), true);
  assert.equal(glyphs.some((g) => g.glyphUvs.join(',') === '0,0,1,1'), false);
  assert.equal(runtime.getDiagnostics().ready, true);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime rejects cross-font/cross-size glyph substitution under M514 strict font-key lookup', () => {
  const makeScene = (style, atlasGlyphs) => {
    const textNode = { nodeType: 3, nodeId: 81, textContent: 'A' };
    const card = { nodeType: 1, nodeId: 80, tagName: 'DIV', childNodes: [textNode] };
    const root = { nodeType: 1, nodeId: 79, tagName: 'DIV', childNodes: [card] };
    textNode.parentNode = card;
    card.parentNode = root;
    const boxes = new Map([
      [root, { x: 0, y: 0, w: 200, h: 80, contentX: 0, contentY: 0, contentW: 200, contentH: 80 }],
      [card, { x: 0, y: 0, w: 200, h: 80, contentX: 0, contentY: 0, contentW: 200, contentH: 80 }],
      [textNode, { x: 0, y: 0, w: 20, h: 24, contentX: 0, contentY: 0, contentW: 20, contentH: 24 }],
    ]);
    const styles = new Map([[root, {}], [card, style]]);
    const atlas = createMc514LikeAtlas(atlasGlyphs);
    const engine = createMc514LikeFontEngine({ atlas });
    const frames = [];
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: {
        resolveTree: () => ({ styles, sideTables: {} }),
        resolveNode: (node) => (node.nodeType === 3 ? styles.get(node.parentNode) || null : styles.get(node) || null),
      },
      layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
      fontEngine: engine.fontEngine,
      renderer: {
        drawPlan(input) {
          frames.push(input);
          return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
        },
      },
      viewport: { width: 200, height: 80, dpr: 1 },
    });
    runtime.init({ root });
    return { runtime, engine, atlas, frames };
  };

  const wantedStyle = { color: [1, 1, 1, 1], fontFamily: 'WantedFont', fontSize: 20, fontWeight: 700, lineHeight: 24 };
  const otherGlyph = { u0: 0.015625, v0: 0, u1: 0.03125, v1: 0.05, width: 8, height: 12, codePoint: 65, char: 'A' };
  // Atlas holds ONLY a different font/size glyph for codePoint 65 ('A'); the old bare-char fallback substituted it.
  const decoy = makeScene(wantedStyle, { 'OtherFont|400|normal|16|65': otherGlyph });
  const failed = decoy.runtime.renderFrame(1);
  assert.equal(failed.rendered, false, 'missing wanted font/size glyph must fail closed');
  assert.equal(failed.phase, 'build');
  assert.equal(failed.code, 'AIR_RUNTIME_GLYPHS_UNAVAILABLE');
  assert.match(failed.error, /AIR_RUNTIME_GLYPHS_UNAVAILABLE/);
  assert.equal(decoy.runtime.getDiagnostics().ready, false);
  assert.equal(decoy.runtime.getDiagnostics().drawnGlyphs, 0);
  assert.equal(decoy.frames.length, 0, 'no GLYPH instance samples the OtherFont 16px regular glyph');
  const lookups = decoy.atlas.lookups;
  assert.ok(lookups.length > 0);
  assert.equal(lookups.some((key) => key === 'A' || key === 65 || key === 'cp:65'), false, 'strict lookup never falls back to bare char/codePoint keys');
  assert.equal(lookups.some((key) => typeof key === 'string' && key.startsWith('WantedFont|700|normal|20|')), true);

  // Positive control: the exact WantedFont|700|normal|20|65 glyph renders with its atlas UVs and page.
  const wanted = makeScene(wantedStyle, {
    'OtherFont|400|normal|16|65': otherGlyph,
    'WantedFont|700|normal|20|65': { u0: 0.4, v0: 0.2, u1: 0.45, v1: 0.35, width: 12, height: 18, codePoint: 65, char: 'A', pageIndex: 2 },
  });
  const ok = wanted.runtime.renderFrame(1);
  assert.equal(ok.rendered, true, ok.error || 'wanted glyph frame failed');
  const wantedGlyphs = wanted.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(wantedGlyphs.length, 1);
  assert.deepEqual(wantedGlyphs[0].glyphUvs, [0.4, 0.2, 0.45, 0.35]);
  assert.equal(wantedGlyphs[0].texOrAtlasPage, 2);
});

test('runtime fails closed when emitGlyphQuads lacks an atlas and rasters missing glyphs via platform.rasterizeGlyph', () => {
  const makeScene = (text, { atlas = null, platform = null } = {}) => {
    const textNode = { nodeType: 3, nodeId: 91, textContent: text };
    const card = { nodeType: 1, nodeId: 90, tagName: 'DIV', childNodes: [textNode] };
    const root = { nodeType: 1, nodeId: 89, tagName: 'DIV', childNodes: [card] };
    textNode.parentNode = card;
    card.parentNode = root;
    const boxes = new Map([
      [root, { x: 0, y: 0, w: 300, h: 80, contentX: 0, contentY: 0, contentW: 300, contentH: 80 }],
      [card, { x: 0, y: 0, w: 300, h: 80, contentX: 0, contentY: 0, contentW: 300, contentH: 80 }],
      [textNode, { x: 4, y: 6, w: 120, h: 20, contentX: 4, contentY: 6, contentW: 120, contentH: 20 }],
    ]);
    const styles = new Map([
      [root, {}],
      [card, { color: [1, 1, 1, 1], fontSize: 16, lineHeight: 20 }],
    ]);
    const engine = createMc514LikeFontEngine({ atlas });
    const frames = [];
    const deps = {
      renderPlanMode: 'js',
      styleResolver: {
        resolveTree: () => ({ styles, sideTables: {} }),
        resolveNode: (node) => (node.nodeType === 3 ? styles.get(node.parentNode) || null : styles.get(node) || null),
      },
      layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
      fontEngine: engine.fontEngine,
      renderer: {
        drawPlan(input) {
          frames.push(input);
          return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
        },
      },
      viewport: { width: 300, height: 80, dpr: 1 },
    };
    if (platform) deps.platform = platform;
    const runtime = createAirRuntime(deps);
    runtime.init({ root });
    return { runtime, engine, frames };
  };

  // emitGlyphQuads present but no atlas: must not call emit with a null atlas nor report a blank ready:true frame.
  const noAtlas = makeScene('HELLO', { atlas: null });
  const failed = noAtlas.runtime.renderFrame(1);
  assert.equal(failed.rendered, false);
  assert.equal(failed.phase, 'build');
  assert.equal(failed.code, 'AIR_RUNTIME_GLYPHS_UNAVAILABLE');
  assert.equal(noAtlas.runtime.getDiagnostics().ready, false);
  assert.equal(noAtlas.engine.log.emitCalls.length, 0, 'emitGlyphQuads is not called without a usable atlas');
  assert.equal(noAtlas.frames.length, 0);

  // Empty atlas + platform.rasterizeGlyph: glyphs populate through atlas.addGlyphFromPlatform then emit.
  const atlas = createMc514LikeAtlas({});
  const rasterizeCalls = [];
  const platform = {
    rasterizeGlyph(codePoint, font) {
      rasterizeCalls.push({ codePoint, family: font && font.family, sizePx: font && font.sizePx, weight: font && font.weight, style: font && font.style });
      return { width: 9, height: 14, bearingX: 1, baselineY: 12, advancePx: 10 };
    },
  };
  const raster = makeScene('HELLO', { atlas, platform });
  const rendered = raster.runtime.renderFrame(1);
  assert.equal(rendered.rendered, true, rendered.error || 'rasterized frame failed');
  assert.deepEqual(rasterizeCalls.map((c) => c.codePoint), [72, 69, 76, 79], 'unique non-whitespace code points rasterize once each');
  assert.equal(rasterizeCalls.every((c) => c.family === 'font' && c.sizePx === 16 && c.weight === 400 && c.style === 'normal'), true);
  const glyphItems = raster.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphItems.length, 5);
  assert.equal(glyphItems.every((g) => g.texOrAtlasPage === 0), true);
  assert.equal(glyphItems.every((g) => g.glyphUvs.join(',') !== '0,0,1,1'), true);
  assert.equal(raster.runtime.getDiagnostics().ready, true);
  assert.equal(validateDiagnosticsSnapshot(raster.runtime.getDiagnostics()).ok, true);

  // Whitespace-only text stays legitimately blank: no rasterization, no glyphs, ready:true.
  const blankAtlas = createMc514LikeAtlas({});
  const blankPlatform = { rasterizeGlyph() { throw new Error('should not rasterize whitespace'); } };
  const blank = makeScene('   ', { atlas: blankAtlas, platform: blankPlatform });
  const blankRes = blank.runtime.renderFrame(1);
  assert.equal(blankRes.rendered, true, blankRes.error || 'whitespace frame failed');
  assert.equal(blank.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH).length, 0);
  assert.equal(blank.runtime.getDiagnostics().ready, true);
});

test('runtime takes layoutText maxWidth/width from the containing block content box and wraps/right-aligns inside it', () => {
  const makeScene = ({ containerBox, containStyle, textBox }) => {
    const textNode = { nodeType: 3, nodeId: 101, textContent: 'aaaa bbbb cccc' };
    const container = { nodeType: 1, nodeId: 100, tagName: 'DIV', childNodes: [textNode] };
    const root = { nodeType: 1, nodeId: 99, tagName: 'DIV', childNodes: [container] };
    textNode.parentNode = container;
    container.parentNode = root;
    const boxes = new Map([
      [root, { x: 0, y: 0, w: 400, h: 300, contentX: 0, contentY: 0, contentW: 400, contentH: 300 }],
      [container, containerBox],
      [textNode, textBox],
    ]);
    const styles = new Map([[root, {}], [container, containStyle]]);
    const unique = [...new Set([...'aaaa bbbb cccc'].map((ch) => ch.codePointAt(0)))];
    const atlasGlyphs = {};
    unique.forEach((cp, i) => {
      atlasGlyphs[`Arial|400|normal|20|${cp}`] = {
        u0: 0.02 * (i + 1), v0: 0.1, u1: 0.02 * (i + 1) + 0.01, v1: 0.2,
        width: 15, height: 24, penOffsetX: 0, baselineY: 18,
      };
    });
    const atlas = createMc514LikeAtlas(atlasGlyphs);
    const engine = createMc514LikeFontEngine({ atlas });
    const frames = [];
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: {
        resolveTree: () => ({ styles, sideTables: { fontFamilies: ['Arial'] } }),
        resolveNode: (node) => (node.nodeType === 3 ? styles.get(node.parentNode) || null : styles.get(node) || null),
      },
      layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
      fontEngine: engine.fontEngine,
      measureText: (text) => ({ width: text.length * 15, height: 24 }),
      renderer: {
        drawPlan(input) {
          frames.push(input);
          return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
        },
      },
      viewport: { width: 400, height: 300, dpr: 1 },
    });
    runtime.init({ root });
    return { runtime, engine, frames };
  };

  const plainStyle = { color: [1, 1, 1, 1], fontFamily: 'Arial', fontSize: 20, lineHeight: 24, textAlign: 'right' };
  const textBoxDefault = { x: 0, y: 0, w: 210, h: 72, contentX: 0, contentY: 0, contentW: 210, contentH: 72 };
  const scene = makeScene({
    containerBox: { x: 0, y: 0, w: 120, h: 200, contentX: 0, contentY: 0, contentW: 120, contentH: 200 },
    containStyle: plainStyle,
    textBox: textBoxDefault,
  });
  const res = scene.runtime.renderFrame(1);
  assert.equal(res.rendered, true, res.error || 'wrapped frame failed');
  const opts = scene.engine.log.layoutCalls[0];
  assert.equal(opts.textAlign, 'right');
  assert.equal(opts.maxWidth, 120, 'maxWidth is the container content width 120, not the text node max-content box 210');
  assert.equal(opts.width, 120, 'alignment box is the container content width');
  const glyphs = scene.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 12, '3 wrapped words of 4 letters each');
  assert.equal(glyphs.every((g) => g.rect[0] >= 60 - 1e-6 && g.rect[0] + g.rect[2] <= 120 + 1e-6), true, 'right-aligned lines sit within [60,120] of the 120px container');
  assert.equal(new Set(glyphs.map((g) => Math.round(g.rect[1]))).size, 3, 'text wraps into 3 lines inside the 120px container');

  // Container without contentW: subtract parent padding + border from its border box via styleOf(parent) StyleRecord.
  const paddedRec = createStyleRecord();
  writeStyleF32(paddedRec, STYLE_U32.PL, 8);
  writeStyleF32(paddedRec, STYLE_U32.PR, 8);
  writeStyleF32(paddedRec, STYLE_U32.BL, 2);
  writeStyleF32(paddedRec, STYLE_U32.BR, 2);
  writeStyleF32(paddedRec, STYLE_U32.FONT_SIZE, 20);
  writeStyleF32(paddedRec, STYLE_U32.LINE_HEIGHT, 24);
  writeStyleF32(paddedRec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(paddedRec, STYLE_U32.COLOR_G, 1);
  writeStyleF32(paddedRec, STYLE_U32.COLOR_B, 1);
  writeStyleF32(paddedRec, STYLE_U32.COLOR_A, 1);
  writeStyleU32(paddedRec, STYLE_U32.FONT_FAMILY_STR_ID, 0);
  writeStyleU32(paddedRec, STYLE_U32.TEXT_ALIGN, 2);
  const padded = makeScene({
    containerBox: { x: 0, y: 0, w: 140, h: 200 },
    containStyle: paddedRec,
    textBox: textBoxDefault,
  });
  const paddedRes = padded.runtime.renderFrame(1);
  assert.equal(paddedRes.rendered, true, paddedRes.error || 'padded frame failed');
  assert.equal(padded.engine.log.layoutCalls[0].maxWidth, 120, '140 border-box minus 16 padding minus 4 border = 120 content');
  assert.equal(padded.engine.log.layoutCalls[0].width, 120);
  const paddedGlyphs = padded.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(paddedGlyphs.every((g) => g.rect[0] >= 60 - 1e-6 && g.rect[0] + g.rect[2] <= 120 + 1e-6), true);

  // No containing-block box: fall back to the text node's own layout box width (single-line legacy behavior).
  const noContainer = makeScene({
    containerBox: null,
    containStyle: plainStyle,
    textBox: { x: 0, y: 0, w: 210, h: 24, contentX: 0, contentY: 0, contentW: 210, contentH: 24 },
  });
  const fallbackRes = noContainer.runtime.renderFrame(1);
  assert.equal(fallbackRes.rendered, true, fallbackRes.error || 'no-container fallback frame failed');
  assert.equal(noContainer.engine.log.layoutCalls[0].maxWidth, 210);
  assert.equal(noContainer.engine.log.layoutCalls[0].width, 210);
  const fallbackGlyphs = noContainer.frames[0].items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(new Set(fallbackGlyphs.map((g) => Math.round(g.rect[1]))).size, 1, '14 chars at 15px fit the 210px node box on one line');
});

test('runtime keeps gradTable version and GPU upload count stable across identical dirty frames with alpha 0.8', () => {
  const root = { nodeId: 201, tagName: 'DIV', childNodes: [] };
  const styles = new Map([[root, { opacity: 1, gradRef: 0 }]]);
  const sideTables = {
    gradients: [{
      type: 'linear',
      angle: 90,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 0.8 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 0.8 }, position: 1 },
      ],
    }],
    shadows: [], transforms: [], images: [], fontFamilies: [],
  };
  const boxes = new Map([[root, { x: 0, y: 0, w: 120, h: 60 }]]);
  const frames = [];
  let gradUploads = 0;
  let lastVersion = null;
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      resolveTree: () => ({ styles, sideTables }),
      resolveNode: (node) => styles.get(node) || null,
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        if (input.gradTable && input.gradTable.version !== lastVersion) {
          lastVersion = input.gradTable.version;
          gradUploads += 1;
        }
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 120, height: 60, dpr: 1 },
  });
  runtime.init({ root });
  for (let i = 0; i < 10; i++) {
    if (i > 0) runtime.handleDirty([{ node: root, mask: DIRTY.STYLE }]);
    const res = runtime.renderFrame(16 * (i + 1));
    assert.equal(res.rendered, true, res.error || `frame ${i + 1} failed`);
  }
  const table = frames[0].gradTable;
  assert.ok(table);
  assert.equal(table.version, 1, 'non-binary stop alpha 0.8 keeps gradTable version constant across 10 identical frames');
  assert.equal(table.data[3], Math.fround(0.8));
  assert.equal(frames.every((f) => f.gradTable === table), true, 'descriptor identity stays stable');
  assert.equal(frames.every((f) => f.gradTable.data === table.data), true, 'backing Float32Array stays stable');
  assert.equal(gradUploads, 1, 'grad table uploads once instead of once per identical frame');

  styles.set(root, { opacity: 0.5, gradRef: 0 });
  runtime.handleDirty([{ node: root, mask: DIRTY.STYLE }]);
  const changed = runtime.renderFrame(500);
  assert.equal(changed.rendered, true, changed.error || 'changed frame failed');
  assert.equal(table.version, 2, 'opacity change bumps version once');
  assert.equal(table.data[3], Math.fround(0.4));
  assert.equal(gradUploads, 2);
});
