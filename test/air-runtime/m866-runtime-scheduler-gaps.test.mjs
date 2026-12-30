// M866 — air-runtime runtime/scheduler follow-ups (M765/M747 lineage).
//
// G1 (M765): the non-segmented path calls `compositePresentFn(ctx)` without
//   checking an `{ ok: false, error }` result, so a composite-pipeline style
//   failure result silently renders as success. The segmented path already
//   fails the frame on `ok === false`; the legacy path must do the same.
// G2 (scheduler): `requestFrame` returning a falsy-but-valid host handle
//   (`0`) was treated as cancelled-by-stop and dropped, so such hosts could
//   never cancel a pending frame. A returned value must be kept verbatim.
// G3 (scheduler): a throwing `cancelFrame` wedged `stop()`/`takePending()`:
//   pending was cleared but the error escaped, so the caller never learned
//   the stop completed and runtime teardown threw. Cancellation failures
//   must not escape after pending is cleared.
// G4 (M765): in the segmented present branch, `present()` must run before
//   the trailing subtree segment draws. It did run first — but an
//   `{ ok: false }` present result was only thrown *after* the segment draw
//   had already executed (in the same iteration the error is rethrown to
//   the frame guard, so the subtree draw never happens — only the segment
//   draw preceding it is affected). This test pins the full ordering:
//   segment draw -> snapshot -> present, and on present failure the frame
//   fails and the subtree segment never draws.
// G5 (runtime): `stop()` left `mounted` true, so a second `init()` threw
//   "already initialized". `stop()` must fully unmount (clear mounted/root)
//   so the runtime can be re-mounted cleanly.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createFrameScheduler } from '../../src/air-runtime/scheduler.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { RENDER_KIND } from '../../src/air-contracts/index.mjs';

// ---- G1: legacy (non-segmented) composite failure result fails the frame --

function makePlainRuntime({ composite }) {
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [] };
  const styles = new Map([[root, { bgColor: [0.1, 0.1, 0.1, 1] }]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 80 }]]);
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    composite,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  return runtime;
}

test('M866 G1: legacy composite returning { ok:false, error } fails the frame (fail-closed)', () => {
  const runtime = makePlainRuntime({
    composite: {
      composite() { return { ok: false, code: 'BACKDROP_FAILED', error: new Error('pipeline stage failed') }; },
    },
  });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
  assert.equal(res.error, 'pipeline stage failed');
  assert.equal(runtime.getStats().failedFrames, 1);
});

test('M866 G1: legacy composite returning { ok:false } without error field still fails the frame', () => {
  const runtime = makePlainRuntime({
    composite: {
      composite() { return { ok: false, code: 'NO_BACKDROP' }; },
    },
  });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
});

test('M866 G1: legacy composite returning a success result keeps the frame successful', () => {
  const runtime = makePlainRuntime({
    composite: {
      composite() { return { ok: true, appliedCount: 1 }; },
    },
  });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
});

test('M866 G1: legacy composite returning undefined (classic hook) keeps the frame successful', () => {
  const runtime = makePlainRuntime({
    composite: { composite() { /* classic void hook */ } },
  });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
});

// ---- G2: scheduler keeps a falsy host handle (0) for cancellation ---------

test('M866 G2: scheduler cancels a frame whose host handle is 0', () => {
  const cancelled = [];
  const callbacks = [];
  const scheduler = createFrameScheduler({
    requestFrame(cb) { callbacks.push(cb); return 0; },
    cancelFrame(h) { cancelled.push(h); },
    onFrame() {},
  });
  assert.equal(scheduler.markDirty('dirty'), true);
  assert.equal(scheduler.stop(), true);
  assert.deepEqual(cancelled, [0], 'handle 0 must reach cancelFrame');
  assert.equal(scheduler.isPending(), false);
});

// ---- G3: throwing cancelFrame does not wedge stop()/takePending() -----------

test('M866 G3: stop() completes even when cancelFrame throws', () => {
  const scheduler = createFrameScheduler({
    requestFrame: () => 42,
    cancelFrame() { throw new Error('host cancel failed'); },
    onFrame() {},
  });
  scheduler.markDirty('dirty');
  let result;
  assert.doesNotThrow(() => { result = scheduler.stop(); });
  assert.equal(result, true, 'stop reports the pending frame it cleared');
  assert.equal(scheduler.isPending(), false);
});

test('M866 G3: takePending() completes even when cancelFrame throws', () => {
  const scheduler = createFrameScheduler({
    requestFrame: () => 42,
    cancelFrame() { throw new Error('host cancel failed'); },
    onFrame() {},
  });
  scheduler.markDirty('dirty');
  let result;
  assert.doesNotThrow(() => { result = scheduler.takePending(); });
  assert.equal(result, true);
  assert.equal(scheduler.isPending(), false);
});

// ---- G4: segmented present runs before the subtree draw; failure fails frame

function makeBackdropRuntime(events, presentImpl) {
  const bgChild = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const overlayText = { nodeId: 5, nodeType: 3, textContent: 'OVERLAY', childNodes: [] };
  const overlay = { nodeId: 3, tagName: 'DIV', childNodes: [overlayText] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [bgChild, overlay] };
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.1, 1] }],
    [bgChild, { bgColor: [0.2, 0.2, 0.8, 1] }],
    [textNodeOf(overlayText), { color: [1, 1, 1, 1] }],
    [overlay, { bgColor: [0, 0, 0, 0.4], backdropBlur: 8 }],
    [overlayText, { color: [1, 1, 1, 1] }],
  ]);
  function textNodeOf(n) { return n; }
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [bgChild, { x: 10, y: 10, width: 80, height: 24 }],
    [overlay, { x: 0, y: 0, width: 200, height: 120 }],
    [overlayText, { x: 20, y: 20, width: 60, height: 16 }],
  ]);
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return { runs: [{ text: node.textContent, rect: [20, 20, 60, 16], glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
      },
    },
    renderer: {
      beginFrame() { events.push('begin'); },
      drawPlan(input) { events.push(`draw:${(input.items || []).map((i) => i.kind).join(',')}`); return { drawCalls: 1, instanceCount: input.count, drawMs: 0.1 }; },
      endFrame() { events.push('end'); },
    },
    composite: {
      snapshot() { events.push('snapshot'); return { present() { events.push('present'); return presentImpl(); } }; },
      composite(ctx) { events.push(`composite:${ctx.phase}`); },
    },
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  return runtime;
}

test('M866 G4: segmented present runs before the subtree (trailing) segment draws', () => {
  const events = [];
  const runtime = makeBackdropRuntime(events, () => ({ ok: true }));
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const snapAt = events.indexOf('snapshot');
  const presentAt = events.indexOf('present');
  assert.ok(snapAt >= 0 && presentAt > snapAt, `snapshot then present, got ${JSON.stringify(events)}`);
  // A draw must follow the present (the overlay subtree segment).
  assert.ok(events.findIndex((e, i) => e.startsWith('draw:') && i > presentAt) >= 0, `subtree draw after present, got ${JSON.stringify(events)}`);
  // The backdrop blur kind is never handed to the renderer.
  assert.ok(!events.some((e) => e.includes(String(RENDER_KIND.BACKDROP_BLUR))), `renderer never draws backdrop kind, got ${JSON.stringify(events)}`);
});

test('M866 G4: segmented present failure ({ok:false}) fails the frame and skips the subtree draw', () => {
  const events = [];
  const runtime = makeBackdropRuntime(events, () => ({ ok: false, error: new Error('blur stage failed') }));
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, false, JSON.stringify(res));
  assert.equal(res.phase, 'composite');
  const presentAt = events.indexOf('present');
  assert.ok(presentAt >= 0, `present was attempted, got ${JSON.stringify(events)}`);
  assert.equal(events.findIndex((e, i) => e.startsWith('draw:') && i > presentAt), -1, `no draw after failed present, got ${JSON.stringify(events)}`);
});

// ---- G5: stop() fully unmounts so the runtime can be re-initialised --------

test('M866 G5: stop() unmounts; a second init() mounts again', () => {
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [] };
  const runtime = makePlainRuntime({ composite: undefined });
  const first = runtime.renderFrame(0);
  assert.equal(first.rendered, true, JSON.stringify(first));
  runtime.stop();
  const statsAfterStop = runtime.getStats();
  assert.equal(statsAfterStop.mounted, false, 'mounted flag cleared by stop()');
  const remounted = runtime.init({ root });
  assert.equal(remounted.mounted, true);
  const second = runtime.renderFrame(1);
  assert.equal(second.rendered, true, JSON.stringify(second));
});
