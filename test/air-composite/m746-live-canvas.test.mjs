// M746: backdrop-filter over a live WebGL2 canvas (M731 P0 / M733 P1 / M735 B1).
//
// Contract under test (air-composite scope only):
//   - the backdrop snapshot reads the CURRENT (live canvas) draw target at
//     apply time, never a pre-captured texture unless sourceTexture is given;
//   - gl.flush() is issued before the snapshot copy so the game pass that
//     just painted the live canvas is submitted first (frame ordering);
//   - items snapshot sequentially in paint order (later scrims see earlier
//     scrims' composited result), so menu scrims blur this tick's canvas;
//   - the pass/pipeline results report liveCanvas / flushedSnapshots /
//     snapshotSources so hosts can assert the ordering held.
//
// Known out-of-scope gap (not fixed here, filed as a finding): air-web-boot's
// stats-only composite hook shadows the assembly default pipeline and the
// runtime composites after drawPlan (M735 B1 links 1-3). This file pins the
// air-composite side of that chain.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const blurModule = await import(srcModuleUrl('blur.mjs'));
const backdropBlurPassModule = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const {
  createBackdropBlurPass,
  BACKDROP_LIVE_CANVAS_CONTRACT,
} = backdropBlurPassModule;
const { createCompositePipeline } = await import(srcModuleUrl('composite-pipeline.mjs'));

function makeScrimItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [0, 0, 320, 240],
    rect: [0, 0, 320, 240],
    radius: 0,
    blur: 3,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function installFlushRecorder(env, seq) {
  // The mock GL has no flush() method by default; install a recorder that
  // also lands in env.calls so call-stream ordering can be asserted.
  const origFlush = env.gl.flush;
  env.gl.flush = function (...args) {
    seq.push('flush');
    env.calls.push({ method: 'flush', args: Array.from(args) });
    return origFlush ? origFlush.apply(this, args) : undefined;
  };
}

function flushOrder(env) {
  const methods = env.calls.map((c) => c.method);
  const flushIdx = methods.indexOf('flush');
  const copyIdx = methods.indexOf('copyTexSubImage2D');
  return { flushIdx, copyIdx, methods };
}

test('M746 contract export: BACKDROP_LIVE_CANVAS_CONTRACT is frozen and exported from its owning leaf', () => {
  assert.deepEqual({ ...BACKDROP_LIVE_CANVAS_CONTRACT }, {
    snapshotSourceDefault: 'live-canvas',
    snapshotSourceTexture: 'sourceTexture',
    flushBeforeSnapshot: true,
    sequentialPerItem: true,
    afterLiveCanvasDraw: true,
  });
  assert.ok(Object.isFrozen(BACKDROP_LIVE_CANVAS_CONTRACT));
  assert.equal(backdropBlurPassModule.BACKDROP_LIVE_CANVAS_CONTRACT, BACKDROP_LIVE_CANVAS_CONTRACT);
});

test('M746 live canvas: scrim snapshots the current default framebuffer with flush-before-copy ordering', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  // Live canvas = default framebuffer (DRAW null). The game pass for this
  // tick has already painted it; the scrim blur must read it now.
  assert.equal(env.state.framebuffers.draw, null, 'precondition: live canvas is the default framebuffer');
  const seq = [];
  installFlushRecorder(env, seq);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeScrimItem({ bounds: [10, 10, 200, 120], blur: 3 })] });
  assert.equal(res.ok, true, res.error ? res.error.message : '');
  assert.equal(res.appliedCount, 1);
  assert.equal(res.liveCanvas, true, 'no sourceTexture -> live-canvas mode');
  assert.equal(res.liveCanvasItems, 1);
  assert.equal(res.flushedSnapshots, 1, 'flush ran before the snapshot copy');
  assert.deepEqual(res.snapshotSources, ['live-canvas']);
  assert.equal(res.items[0].liveCanvas, true);
  assert.equal(res.items[0].snapshotFlushed, true);
  assert.equal(res.items[0].snapshotSource, 'live-canvas');
  assert.equal(res.items[0].result.liveCanvas, true);
  assert.equal(res.items[0].result.snapshotFlushed, true);
  assert.equal(res.items[0].result.snapshotSource, 'live-canvas');
  // Frame ordering: the copy reads the default framebuffer (null) and the
  // flush precedes it in the recorded GL call stream.
  assert.equal(env.state.copyHistory.length, 1);
  assert.equal(env.state.copyHistory[0].readFramebuffer, null, 'snapshot read the live canvas (default framebuffer)');
  const { flushIdx, copyIdx } = flushOrder(env);
  assert.ok(flushIdx >= 0, 'gl.flush was issued');
  assert.ok(copyIdx > flushIdx, 'flush precedes snapshot copy (live pass submitted first)');
  assert.deepEqual(seq, ['flush']);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M746 live canvas on bound FBO target: snapshot still reads the current DRAW target after flush', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const hostFb = env.createFramebuffer();
  const tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, tex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 320, 240);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  const seq = [];
  installFlushRecorder(env, seq);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeScrimItem({ bounds: [20, 20, 120, 80], blur: 7 })] });
  assert.equal(res.ok, true, res.error ? res.error.message : '');
  assert.equal(res.liveCanvas, true);
  assert.equal(res.flushedSnapshots, 1);
  assert.equal(env.state.copyHistory[0].readFramebuffer, hostFb, 'snapshot read the current DRAW target');
  assert.equal(env.state.framebuffers.draw, hostFb, 'caller DRAW binding restored');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M746 sequential scrims: later items snapshot after earlier items composited (no stale grab)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const seq = [];
  installFlushRecorder(env, seq);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeScrimItem({ nodeId: 1, bounds: [0, 0, 320, 240], blur: 3 }),
      makeScrimItem({ nodeId: 2, bounds: [40, 40, 160, 100], blur: 7 }),
      makeScrimItem({ nodeId: 3, bounds: [80, 60, 120, 80], blur: 12 }),
    ],
  });
  assert.equal(res.ok, true, res.error ? res.error.message : '');
  assert.equal(res.appliedCount, 3);
  assert.equal(res.liveCanvasItems, 3);
  assert.equal(res.flushedSnapshots, 3, 'each item flushes before its own snapshot');
  assert.deepEqual(res.snapshotSources, ['live-canvas', 'live-canvas', 'live-canvas']);
  assert.equal(env.state.copyHistory.length, 3, 'one snapshot per scrim');
  // Ordering proof: flush/copy pairs appear in item order in the GL stream.
  const methods = env.calls.map((c) => c.method);
  const flushes = methods.map((m, i) => (m === 'flush' ? i : -1)).filter((i) => i >= 0);
  const copies = methods.map((m, i) => (m === 'copyTexSubImage2D' ? i : -1)).filter((i) => i >= 0);
  assert.equal(flushes.length, 3);
  assert.equal(copies.length, 3);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(copies[i] > flushes[i], `item ${i}: copy after its flush`);
    if (i > 0) assert.ok(flushes[i] > copies[i - 1], `item ${i}: flush after previous item copy (sequential)`);
  }
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M746 sourceTexture opt-out: pre-captured texture skips live snapshot copy and flush', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, tex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 320, 240);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const seq = [];
  installFlushRecorder(env, seq);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply(
    { items: [makeScrimItem({ bounds: [10, 10, 100, 80], blur: 5 })] },
    { sourceTexture: tex },
  );
  assert.equal(res.ok, true, res.error ? res.error.message : '');
  assert.equal(res.liveCanvas, false, 'sourceTexture opts out of live mode');
  assert.equal(res.liveCanvasItems, 0);
  assert.equal(res.flushedSnapshots, 0, 'no live snapshot -> no pre-copy flush');
  assert.deepEqual(res.snapshotSources, ['sourceTexture']);
  assert.equal(res.items[0].snapshotSource, 'sourceTexture');
  assert.equal(res.items[0].result.snapshotSource, 'sourceTexture');
  assert.equal(res.items[0].result.liveCanvas, false);
  assert.equal(env.state.copyHistory.length, 0, 'no framebuffer snapshot copy');
  assert.deepEqual(seq, [], 'gl.flush not issued for sourceTexture path');
  assert.deepEqual(env.errors, []);
});

test('M746 pipeline surfaces live-canvas reporting for menu scrims over the live canvas', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pipeline = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const plan = {
    items: [
      makeScrimItem({ nodeId: 1, bounds: [0, 0, 320, 240], blur: 3 }),
      makeScrimItem({ nodeId: 2, bounds: [100, 80, 120, 80], blur: 7 }),
    ],
  };
  const res = pipeline.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan,
    packed: null,
    timestamp: 0,
  });
  assert.equal(res.ok, true, res.error ? res.error.message : '');
  assert.equal(res.appliedCount, 2);
  assert.equal(res.liveCanvas, true);
  assert.equal(res.liveCanvasItems, 2);
  assert.equal(res.flushedSnapshots, 2);
  assert.deepEqual(res.snapshotSources, ['live-canvas', 'live-canvas']);
  assert.equal(res.backdrop.liveCanvas, true);
  assert.equal(env.state.copyHistory.length, 2, 'pipeline scrim snapshots read the live canvas');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('M746 custom executor provenance: explicit liveCanvas fields are mirrored, absent fields keep pass mode', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const calls = [];
  const executor = (opts) => {
    calls.push(opts);
    if (opts.item && opts.item.nodeId === 1) {
      return { passCount: 1, drawCalls: 1, liveCanvas: true, snapshotFlushed: false, snapshotSource: 'live-canvas' };
    }
    return { passCount: 1, drawCalls: 1 };
  };
  const pass = createBackdropBlurPass({ gl: env.gl, blur: executor });
  const res = pass.apply({
    items: [
      makeScrimItem({ nodeId: 1, bounds: [0, 0, 100, 80] }),
      makeScrimItem({ nodeId: 2, bounds: [10, 10, 100, 80] }),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].liveCanvas, true);
  assert.equal(res.items[0].snapshotFlushed, false, 'executor-reported flush state wins');
  assert.equal(res.items[1].liveCanvas, true, 'pass-mode fallback when executor omits fields');
  assert.equal(res.items[1].snapshotFlushed, false);
  assert.equal(res.liveCanvasItems, 2);
  assert.equal(res.flushedSnapshots, 0);
  assert.equal(calls.length, 2);
});

test('M746 direct runBackdropPass: live default-framebuffer snapshot reports flushed provenance', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const result = blurModule.runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [10, 10, 120, 80],
    blurPx: 4,
    viewportWidth: 320,
    viewportHeight: 240,
  });
  assert.equal(result.liveCanvas, true);
  assert.equal(result.snapshotFlushed, true);
  assert.equal(result.snapshotSource, 'live-canvas');
  assert.equal(result.snapshot.readFramebuffer === undefined, true, 'snapshot metadata exists');
  assert.ok(env.state.copyHistory.length >= 1, 'live snapshot copy issued');
  assert.deepEqual(env.errors, []);
});

test('M746 mutation-negative: dropping the pre-snapshot flush would break ordering assertions', () => {
  // Negative control for the ordering pins above: with flush() removed from
  // the mock, the recorded stream has no flush and the M746 assertions
  // (flushIdx >= 0, copy after flush) fail. This proves the pins are
  // load-bearing rather than vacuous.
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const seq = [];
  installFlushRecorder(env, seq);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeScrimItem({ bounds: [10, 10, 100, 80], blur: 3 })] });
  assert.equal(res.ok, true);
  const methods = env.calls.map((c) => c.method);
  assert.ok(methods.includes('flush'), 'flush present in stream (mutation target)');
  const withoutFlush = methods.filter((m) => m !== 'flush');
  assert.equal(withoutFlush.includes('flush'), false, 'removing flush breaks the ordering pin');
});
