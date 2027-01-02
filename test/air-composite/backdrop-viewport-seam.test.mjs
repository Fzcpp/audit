import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  getSnapshotSourceMeta,
} from '../../src/air-composite/backdrop-blur-pass.mjs';

// M1499: backdrop pass viewport seam save-restore discipline.
//
// The default blur executor's padded-bucket path (1000x900 content captured
// into a 1024x928 pooled texture, padY = 28) temporarily switches GL state
// across a pass: the virtual-frame viewport height and the per-pass FBO
// viewports. Host-supplied callbacks that run mid-pass (fboPool.acquire /
// fboPool.release hooks, custom blur executors) and the final exit (normal or
// thrown) must never observe the temporary state:
//   - every host pool hook sees the exact entry viewport, scissor box +
//     SCISSOR_TEST and framebuffer bindings;
//   - after the callback returns, the pass re-applies its pass-intended
//     viewport so the next pass draw lands in the right target;
//   - final GL viewport / scissor / framebuffer bindings equal the exact entry
//     state on normal completion and on forced mid-pass GL errors;
//   - getParameter returning a shared mutable array reference cannot corrupt
//     saved restore values;
//   - 1000x900 content inside a 1024x928 bucket samples 1:1 contentRect/bucket
//     UVs (no vertical stretch) and the composite virtual frame height is
//     exactly texH (928), never entryHeight + padY (956).

const CONTENT_W = 1000;
const CONTENT_H = 900;
const TEX_W = 1024;
const TEX_H = 928;
const PAD_Y = TEX_H - CONTENT_H;
const CONTENT_VIEWPORT = Object.freeze({ width: CONTENT_W, height: CONTENT_H, dpr: 1 });
const SCISSOR_BOX = Object.freeze([4, 6, 800, 700]);

function sameVec(a, b) {
  return Boolean(a && b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function makeItem(overrides = {}) {
  return {
    kind: 8,
    role: 'backdrop-blur',
    nodeId: 21,
    bounds: [50, 20, 460, 112],
    rect: [50, 20, 460, 112],
    radius: [0, 0, 0, 0],
    blur: 4,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeEnv(entryViewport, { scissorBox = SCISSOR_BOX } = {}) {
  const env = createMockGL({ defaultViewportWidth: CONTENT_W, defaultViewportHeight: CONTENT_H });
  env.gl.viewport(entryViewport[0], entryViewport[1], entryViewport[2], entryViewport[3]);
  env.gl.enable(env.gl.SCISSOR_TEST);
  env.gl.scissor(scissorBox[0], scissorBox[1], scissorBox[2], scissorBox[3]);
  return env;
}

function installEventRecorder(env) {
  const events = [];
  const originalViewport = env.gl.viewport;
  env.gl.viewport = function recordedViewport(x, y, w, h) {
    events.push({ type: 'viewport', viewport: [x, y, w, h] });
    return originalViewport.call(this, x, y, w, h);
  };
  const originalDraw = env.gl.drawArrays;
  env.gl.drawArrays = function recordedDraw(mode, first, count) {
    events.push({
      type: 'draw',
      viewport: Array.from(env.gl.getParameter(env.gl.VIEWPORT)),
      framebuffer: env.state.framebuffers.draw,
    });
    return originalDraw.call(this, mode, first, count);
  };
  return {
    events,
    restore() {
      env.gl.viewport = originalViewport;
      env.gl.drawArrays = originalDraw;
    },
  };
}

function makeRecordingHostPool(env, realPool, events) {
  const observe = (op) => ({
    type: 'hook',
    op,
    viewport: Array.from(env.gl.getParameter(env.gl.VIEWPORT)),
    scissorBox: Array.from(env.gl.getParameter(env.gl.SCISSOR_BOX)),
    scissorTest: env.gl.isEnabled(env.gl.SCISSOR_TEST),
    drawFb: env.state.framebuffers.draw,
    readFb: env.state.framebuffers.read,
  });
  return {
    acquire(request) {
      events.push(observe('acquire'));
      try {
        return realPool.acquire(request);
      } finally {
        events.push({ type: 'hook-done', op: 'acquire' });
      }
    },
    release(handle) {
      events.push(observe('release'));
      try {
        return realPool.release(handle);
      } finally {
        events.push({ type: 'hook-done', op: 'release' });
      }
    },
  };
}

function assertEntryState(env, entryViewport, { scissorBox = SCISSOR_BOX, readFb = null } = {}) {
  assert.deepEqual(Array.from(env.gl.getParameter(env.gl.VIEWPORT)), entryViewport,
    'getParameter(VIEWPORT) equals the exact entry viewport');
  assert.deepEqual(Array.from(env.gl.getParameter(env.gl.SCISSOR_BOX)), scissorBox,
    'scissor box restored exactly');
  assert.equal(env.gl.isEnabled(env.gl.SCISSOR_TEST), true, 'SCISSOR_TEST restored');
  assert.equal(env.state.framebuffers.draw, null, 'DRAW_FRAMEBUFFER binding restored');
  assert.equal(env.state.framebuffers.read, readFb, 'READ_FRAMEBUFFER binding restored');
}

function assertHookSeesEntry(hook, entryViewport, { scissorBox = SCISSOR_BOX, readFb = null } = {}) {
  assert.deepEqual(hook.viewport, entryViewport,
    `${hook.op} hook sees the exact host entry viewport (no temporary pass viewport leak)`);
  assert.deepEqual(hook.scissorBox, scissorBox, `${hook.op} hook sees the entry scissor box`);
  assert.equal(hook.scissorTest, true, `${hook.op} hook sees the entry SCISSOR_TEST state`);
  assert.equal(hook.drawFb, null, `${hook.op} hook sees the entry DRAW_FRAMEBUFFER binding`);
  assert.equal(hook.readFb, readFb, `${hook.op} hook sees the entry READ_FRAMEBUFFER binding`);
}

// Walks the recorded event stream around every host hook that runs after a
// pass draw: the entry viewport is restored BEFORE the hook, the in-flight
// pass viewport is re-applied AFTER the hook returns, and the next draw runs
// in a pass-intended viewport (never the entry viewport unless it is the
// final composite frame).
function assertCallbackBoundaryOrdering(events, entryViewport) {
  let checkedBoundaries = 0;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event.type !== 'hook') continue;
    let prevDrawIdx = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (events[j].type === 'draw') {
        prevDrawIdx = j;
        break;
      }
    }
    let hookDoneIdx = -1;
    for (let j = i + 1; j < events.length; j += 1) {
      if (events[j].type === 'hook-done') {
        hookDoneIdx = j;
        break;
      }
    }
    assert.ok(hookDoneIdx !== -1, 'every host hook has a matching hook-done boundary');
    if (prevDrawIdx !== -1) {
      const prevDrawViewport = events[prevDrawIdx].viewport;
      if (!sameVec(prevDrawViewport, entryViewport)) {
        const between = events.slice(prevDrawIdx + 1, i).filter((e) => e.type === 'viewport');
        assert.ok(
          between.some((e) => sameVec(e.viewport, entryViewport)),
          'entry viewport restored before the host callback boundary',
        );
        let nextViewportIdx = -1;
        for (let j = hookDoneIdx + 1; j < events.length; j += 1) {
          if (events[j].type === 'viewport') {
            nextViewportIdx = j;
            break;
          }
        }
        if (nextViewportIdx === -1) {
          // Post-pass lease release: apply() already restored entry state and
          // no pass draws follow, so the last viewport call before the hook is entry.
          const priorViewports = events.slice(prevDrawIdx + 1, i).filter((e) => e.type === 'viewport');
          assert.ok(priorViewports.length > 0
            && sameVec(priorViewports[priorViewports.length - 1].viewport, entryViewport),
          'post-pass release hook runs after the entry viewport was restored');
        } else {
          assert.ok(sameVec(events[nextViewportIdx].viewport, prevDrawViewport),
            'pass viewport re-applied immediately after the host callback returns');
          checkedBoundaries += 1;
        }
      }
    }
    let nextDrawIdx = -1;
    for (let j = hookDoneIdx + 1; j < events.length; j += 1) {
      if (events[j].type === 'draw') {
        nextDrawIdx = j;
        break;
      }
    }
    if (nextDrawIdx !== -1) {
      assert.notDeepEqual(events[nextDrawIdx].viewport, entryViewport,
        'next pass draw after the callback uses the pass-intended viewport');
      assert.notEqual(events[nextDrawIdx].framebuffer, null,
        'next blur-chain draw after the callback targets its pooled FBO');
    }
  }
  return checkedBoundaries;
}

function expectedPlanDrawViewports(plan) {
  const viewports = plan.passes.map((p) => [0, 0, p.width, p.height]);
  return viewports;
}

test('M1499 backdrop viewport seam: host pool hooks see exact 1024x928 entry viewport and pass draws resume pass viewports after each callback', () => {
  const entryViewport = [0, 0, 1024, 928];
  const env = makeEnv(entryViewport);
  const recorder = installEventRecorder(env);
  const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  const hostPool = makeRecordingHostPool(env, realPool, recorder.events);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
  const item = makeItem({ blur: 4 });
  const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };

  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true, 'snapshot ok');
  assert.equal(snap.sourceWidth, TEX_W, 'pooled bucket width 1024');
  assert.equal(snap.sourceHeight, TEX_H, 'pooled bucket height 928');
  assert.deepEqual(snap.sourceBounds, [0, 0, CONTENT_W, CONTENT_H], 'unpadded content bounds 1000x900');
  assertEntryState(env, entryViewport);

  recorder.events.length = 0;
  const res = snap.present(ctx);
  recorder.restore();
  assert.equal(res.ok, true, 'padded backdrop present ok');
  assert.deepEqual(env.errors, [], 'zero GL errors');
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, 'snapshot meta released');
  assert.equal(realPool.getStats().inUse, 0, 'zero leaked pool FBOs');

  const hooks = recorder.events.filter((e) => e.type === 'hook');
  assert.ok(hooks.length >= 10, `host pool hooks fired mid-pass (acquires + releases), got ${hooks.length}`);
  assert.ok(hooks.some((h) => h.op === 'acquire') && hooks.some((h) => h.op === 'release'),
    'both acquire and release host hooks were exercised');
  for (const hook of hooks) assertHookSeesEntry(hook, entryViewport);

  // Every host hook saw the exact entry viewport, yet the pass itself drew in
  // temporary per-pass viewports (the seam is non-vacuous).
  const draws = recorder.events.filter((e) => e.type === 'draw');
  const plan = backdropFilterPassPlan({
    rect: [50, 20 + PAD_Y, 460, 112],
    radius: 0,
    blurPx: 4,
    viewportWidth: TEX_W,
    viewportHeight: TEX_H,
  });
  const expectedViewports = expectedPlanDrawViewports(plan);
  assert.equal(draws.length, expectedViewports.length + 1, 'blur chain draws + composite draw');
  for (let i = 0; i < expectedViewports.length; i += 1) {
    assert.deepEqual(draws[i].viewport, expectedViewports[i], `blur chain draw ${i} uses its pooled target viewport`);
    assert.notEqual(draws[i].framebuffer, null, `blur chain draw ${i} targets a pooled FBO`);
  }
  assert.deepEqual(draws[draws.length - 1].viewport, [0, 0, 1024, TEX_H],
    'composite-back draw uses the texH virtual-frame viewport (928, not 956)');
  assert.equal(draws[draws.length - 1].framebuffer, null, 'composite-back draw targets the default framebuffer');
  assert.ok(draws.slice(0, -1).some((d) => !sameVec(d.viewport, entryViewport)),
    'pass draws used temporary per-pass viewports different from entry');

  const checkedBoundaries = assertCallbackBoundaryOrdering(recorder.events, entryViewport);
  assert.ok(checkedBoundaries >= 4, `callback boundaries verified with viewport re-application, got ${checkedBoundaries}`);

  assertEntryState(env, entryViewport);
  assert.deepEqual(env.state.viewport, entryViewport, 'state viewport exact entry');
  const viewportEvents = recorder.events.filter((e) => e.type === 'viewport');
  assert.deepEqual(viewportEvents[viewportEvents.length - 1].viewport, entryViewport,
    'last gl.viewport call restores the exact entry viewport');
  pass.dispose();
});

test('M1499 backdrop viewport seam: content-sized entry viewport stays entry inside host hooks while composite-back draw uses the texH virtual frame', () => {
  const entryViewport = [13, 7, 1000, 900];
  const extendedViewport = [13, 7, 1000, TEX_H];
  const env = makeEnv(entryViewport);
  const recorder = installEventRecorder(env);
  const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  const hostPool = makeRecordingHostPool(env, realPool, recorder.events);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
  const item = makeItem({ blur: 4 });
  const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };

  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  recorder.events.length = 0;
  const res = snap.present(ctx);
  recorder.restore();
  assert.equal(res.ok, true, 'padded backdrop present ok');
  assert.deepEqual(env.errors, []);

  const hooks = recorder.events.filter((e) => e.type === 'hook');
  assert.ok(hooks.length >= 10, `host pool hooks fired mid-pass, got ${hooks.length}`);
  for (const hook of hooks) {
    assertHookSeesEntry(hook, entryViewport);
    assert.notDeepEqual(hook.viewport, extendedViewport,
      'the padY-extended virtual-frame viewport never leaks into a host callback');
  }

  const viewportEvents = recorder.events.filter((e) => e.type === 'viewport');
  assert.ok(viewportEvents.some((e) => sameVec(e.viewport, extendedViewport)),
    'the pass exercises the texH virtual-frame viewport for its own default-framebuffer composite');
  const draws = recorder.events.filter((e) => e.type === 'draw');
  assert.deepEqual(draws[draws.length - 1].viewport, extendedViewport,
    'composite-back draw runs in the texH virtual frame (13,7,1000,928)');
  assert.ok(draws.slice(0, -1).every((d) => d.framebuffer !== null),
    'all blur-chain draws target pooled FBOs');

  const checkedBoundaries = assertCallbackBoundaryOrdering(recorder.events, entryViewport);
  assert.ok(checkedBoundaries >= 4, `callback boundaries verified with viewport re-application, got ${checkedBoundaries}`);

  assertEntryState(env, entryViewport);
  assert.deepEqual(env.state.viewport, entryViewport, 'state viewport exact entry after padded pass');
  assert.deepEqual(viewportEvents[viewportEvents.length - 1].viewport, entryViewport,
    'last gl.viewport call restores the exact content-sized entry viewport');
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null);
  assert.equal(realPool.getStats().inUse, 0);
  pass.dispose();
});

test('M1499 backdrop viewport seam: final viewport, scissor box/SCISSOR_TEST and framebuffer bindings restored on normal completion and forced mid-pass GL error', () => {
  for (const entryViewport of [[0, 0, 1024, 928], [13, 7, 1000, 900]]) {
    const label = `entry ${entryViewport.join(',')}`;

    // (a) Normal completion
    {
      const env = makeEnv(entryViewport);
      const readFb = env.createFramebuffer();
      env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, readFb);
      const recorder = installEventRecorder(env);
      const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
      const hostPool = makeRecordingHostPool(env, realPool, recorder.events);
      const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
      const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
      const snap = pass.snapshot(ctx);
      assert.equal(snap.ok, true, `${label}: snapshot ok`);
      assertEntryState(env, entryViewport, { readFb });

      recorder.events.length = 0;
      const res = snap.present(ctx);
      recorder.restore();
      assert.equal(res.ok, true, `${label}: present ok`);
      assert.deepEqual(env.errors, [], `${label}: zero GL errors`);
      for (const hook of recorder.events.filter((e) => e.type === 'hook')) {
        assertHookSeesEntry(hook, entryViewport, { readFb });
      }
      assertEntryState(env, entryViewport, { readFb });
      assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, `${label}: snapshot meta released`);
      assert.equal(realPool.getStats().inUse, 0, `${label}: zero leaked pool FBOs`);
      pass.dispose();
    }

    // (b) Forced GL error mid-pass (drawArrays throws once, host catches)
    {
      const env = makeEnv(entryViewport);
      const readFb = env.createFramebuffer();
      env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, readFb);
      const recorder = installEventRecorder(env);
      const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
      const hostPool = makeRecordingHostPool(env, realPool, recorder.events);
      const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
      const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
      const snap = pass.snapshot(ctx);
      assert.equal(snap.ok, true, `${label}: snapshot ok`);

      let thrownOnce = false;
      const originalDraw = env.gl.drawArrays;
      env.gl.drawArrays = function throwingDraw(mode, first, count) {
        if (!thrownOnce) {
          thrownOnce = true;
          throw new Error('synthetic mid-pass drawArrays failure');
        }
        return originalDraw.call(this, mode, first, count);
      };
      recorder.events.length = 0;
      assert.throws(
        () => snap.present(ctx),
        (err) => err && err.name === 'BackdropBlurPassError'
          && /synthetic mid-pass drawArrays failure/.test(String(err.message)),
        `${label}: forced mid-pass GL error surfaces`,
      );
      env.gl.drawArrays = originalDraw;
      recorder.restore();
      assert.equal(thrownOnce, true, `${label}: the injected GL error was hit mid-pass`);
      // Even the host release hooks that run while the error unwinds see the exact entry state.
      const hooks = recorder.events.filter((e) => e.type === 'hook');
      assert.ok(hooks.length >= 1, `${label}: host pool hooks ran during unwind`);
      for (const hook of hooks) assertHookSeesEntry(hook, entryViewport, { readFb });
      assertEntryState(env, entryViewport, { readFb });
      assert.deepEqual(env.state.viewport, entryViewport, `${label}: final viewport exact after thrown mid-pass error`);
      assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null, `${label}: snapshot meta released on error`);
      assert.equal(realPool.getStats().inUse, 0, `${label}: pool lease released on error`);
      pass.dispose();
    }

    // (c) ADR-037 fail-closed: throwOnError:false still throws typed error and restores exact state
    {
      const env = makeEnv(entryViewport);
      const readFb = env.createFramebuffer();
      env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, readFb);
      const recorder = installEventRecorder(env);
      const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
      const hostPool = makeRecordingHostPool(env, realPool, recorder.events);
      const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
      const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
      const snap = pass.snapshot(ctx);
      assert.equal(snap.ok, true, `${label}: snapshot ok`);

      let thrownOnce = false;
      const originalDraw = env.gl.drawArrays;
      env.gl.drawArrays = function throwingDraw(mode, first, count) {
        if (!thrownOnce) {
          thrownOnce = true;
          throw new Error('synthetic mid-pass error-return failure');
        }
        return originalDraw.call(this, mode, first, count);
      };
      recorder.events.length = 0;
      assert.throws(
        () => snap.present(ctx, { throwOnError: false }),
        (err) => err
          && err.name === 'BackdropBlurPassError'
          && err.code === 'ERR_AIR_BACKDROP_BLUR_PASS_FAILED'
          && err.cause
          && /synthetic mid-pass error-return failure/.test(String(err.cause.message)),
        `${label}: throwOnError:false throws typed BackdropBlurPassError with cause`,
      );
      env.gl.drawArrays = originalDraw;
      recorder.restore();
      for (const hook of recorder.events.filter((e) => e.type === 'hook')) {
        assertHookSeesEntry(hook, entryViewport, { readFb });
      }
      assertEntryState(env, entryViewport, { readFb });
      assert.equal(realPool.getStats().inUse, 0, `${label}: pool lease released on thrown failure`);
      pass.dispose();
    }
  }
});

test('M1499 backdrop viewport seam: getParameter returning a shared mutable viewport/scissor array cannot corrupt saved restore values', () => {
  const entryScissorBox = [4, 6, 800, 700];

  const makeMutableArrayEnv = (entryViewport) => {
    const env = createMockGL({ defaultViewportWidth: CONTENT_W, defaultViewportHeight: CONTENT_H });
    const liveViewport = [entryViewport[0], entryViewport[1], entryViewport[2], entryViewport[3]];
    const liveScissor = [entryScissorBox[0], entryScissorBox[1], entryScissorBox[2], entryScissorBox[3]];
    const originalViewport = env.gl.viewport;
    const originalScissor = env.gl.scissor;
    const originalGetParameter = env.gl.getParameter;
    const viewportWrites = [];
    env.gl.viewport = function mutableViewport(x, y, w, h) {
      viewportWrites.push([x, y, w, h]);
      liveViewport[0] = x;
      liveViewport[1] = y;
      liveViewport[2] = w;
      liveViewport[3] = h;
      return originalViewport.call(this, x, y, w, h);
    };
    env.gl.scissor = function mutableScissor(x, y, w, h) {
      liveScissor[0] = x;
      liveScissor[1] = y;
      liveScissor[2] = w;
      liveScissor[3] = h;
      return originalScissor.call(this, x, y, w, h);
    };
    env.gl.getParameter = function sharedArrayGetParameter(pname) {
      if (pname === GL.VIEWPORT) return liveViewport;
      if (pname === GL.SCISSOR_BOX) return liveScissor;
      return originalGetParameter.call(this, pname);
    };
    env.gl.enable(env.gl.SCISSOR_TEST);
    env.gl.scissor(entryScissorBox[0], entryScissorBox[1], entryScissorBox[2], entryScissorBox[3]);
    return { env, liveViewport, liveScissor, viewportWrites };
  };

  for (const entryViewport of [[13, 7, 1000, 900], [0, 0, 1024, 928]]) {
    const label = `entry ${entryViewport.join(',')}`;
    const { env, liveViewport, liveScissor, viewportWrites } = makeMutableArrayEnv(entryViewport);
    const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: realPool });
    const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true, `${label}: snapshot ok`);
    assert.deepEqual(env.state.viewport, entryViewport, `${label}: snapshot leaves viewport untouched`);
    assert.deepEqual(liveViewport, entryViewport, `${label}: live getParameter array untouched after snapshot`);
    assert.deepEqual(liveScissor, entryScissorBox, `${label}: live scissor array untouched after snapshot`);

    const res = snap.present(ctx);
    assert.equal(res.ok, true, `${label}: present ok`);
    assert.deepEqual(env.errors, [], `${label}: zero GL errors`);
    if (entryViewport[3] !== TEX_H) {
      assert.ok(viewportWrites.some((v) => v[0] === entryViewport[0] && v[1] === entryViewport[1]
        && v[2] === entryViewport[2] && v[3] === TEX_H),
      `${label}: the temporary texH virtual-frame viewport write really happened`);
    }
    assert.deepEqual(env.state.viewport, entryViewport,
      `${label}: final state viewport uses copied saved values, never the mutated shared array`);
    assert.deepEqual(liveViewport, entryViewport,
      `${label}: final getParameter(VIEWPORT) live array holds the exact entry viewport`);
    assert.deepEqual(liveScissor, entryScissorBox,
      `${label}: final getParameter(SCISSOR_BOX) live array holds the exact entry scissor box`);
    assert.equal(realPool.getStats().inUse, 0, `${label}: zero leaked pool FBOs`);
    pass.dispose();
  }
});

function texelFromUv(uv, texW, texH) {
  return {
    left: uv[0] * texW,
    right: uv[2] * texW,
    topRow: (1 - uv[3]) * texH,
    bottomRow: (1 - uv[1]) * texH,
  };
}

test('M1499 backdrop viewport seam: 1000x900 content in a 1024x928 bucket keeps 1:1 contentRect/bucket UVs (no stretch)', () => {
  const entryViewport = [0, 0, 1024, 928];

  // blur(0): single composite draw carries the contentRect/bucket UV directly.
  {
    const env = makeEnv(entryViewport);
    const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: realPool });
    const item = makeItem({ blur: 0 });
    const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true);
    const drawsBefore = env.state.drawHistory.length;
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draws = env.state.drawHistory.slice(drawsBefore);
    assert.equal(draws.length, 1, 'blur(0) issues only the composite draw');
    const composite = draws[0];
    const plan = backdropFilterPassPlan({
      rect: [50, 20 + PAD_Y, 460, 112],
      radius: 0,
      blurPx: 0,
      viewportWidth: TEX_W,
      viewportHeight: TEX_H,
    });
    const [wx, wyPadded, ww, wh] = plan.windowRect;
    const unshiftedY = wyPadded - PAD_Y;
    const expectedContentUv = [
      wx / TEX_W,
      (CONTENT_H - (unshiftedY + wh)) / TEX_H,
      (wx + ww) / TEX_W,
      (CONTENT_H - unshiftedY) / TEX_H,
    ];
    approxArray(composite.uniforms.u_uvRect, plan.sourceUvRect, 1e-9, 'composite u_uvRect equals planner sourceUvRect');
    approxArray(composite.uniforms.u_uvRect, expectedContentUv, 1e-9,
      'composite u_uvRect maps contentRect/bucketWidth,contentRect/bucketHeight 1:1');
    const texel = texelFromUv(composite.uniforms.u_uvRect, TEX_W, TEX_H);
    approxEqual(texel.left, wx, 1e-9, 'UV left maps to CSS x in bucket texels');
    approxEqual(texel.right, wx + ww, 1e-9, 'UV right maps to CSS x + w in bucket texels');
    approxEqual(texel.topRow - PAD_Y, unshiftedY, 1e-9, 'UV top maps to CSS y (no 28px stretch/shift)');
    approxEqual(texel.bottomRow - PAD_Y, unshiftedY + wh, 1e-9, 'UV bottom maps to CSS y + h (no 28px stretch/shift)');
    assert.ok(Math.abs(composite.uniforms.u_uvRect[1] - (CONTENT_H - (unshiftedY + wh)) / CONTENT_H) > 1e-3,
      'UV does not divide by the unpadded content height (stretched mapping guard)');
    assert.deepEqual(composite.uniforms.u_window, [wx, wyPadded, ww, wh], 'composite u_window rides the padded virtual frame');
    assert.deepEqual(composite.uniforms.u_rect, [50, 20 + PAD_Y, 460, 112], 'composite u_rect rides the padded virtual frame');
    assert.deepEqual(composite.uniforms.u_quadRect, [0, 0, TEX_W, TEX_H],
      'composite quad frame height is texH (928), never 956');
    assert.deepEqual(composite.viewport, [0, 0, TEX_W, TEX_H],
      'composite viewport is the texH virtual frame');
    assert.equal(realPool.getStats().inUse, 0);
    pass.dispose();
  }

  // blur(4): first blur-chain pass samples the snapshot with the contentRect UV;
  // the composite still draws in the texH virtual frame.
  {
    const env = makeEnv(entryViewport);
    const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: realPool });
    const item = makeItem({ blur: 4 });
    const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item, itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true);
    const drawsBefore = env.state.drawHistory.length;
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    assert.deepEqual(env.errors, []);
    const draws = env.state.drawHistory.slice(drawsBefore);
    const plan = backdropFilterPassPlan({
      rect: [50, 20 + PAD_Y, 460, 112],
      radius: 0,
      blurPx: 4,
      viewportWidth: TEX_W,
      viewportHeight: TEX_H,
    });
    assert.equal(draws.length, plan.passes.length + 1, 'blur chain + composite draw');
    for (let i = 0; i < plan.passes.length; i += 1) {
      assert.deepEqual(draws[i].viewport, [0, 0, plan.passes[i].width, plan.passes[i].height],
        `blur pass ${i} draws in its pooled bucket viewport`);
    }
    const [wx, wyPadded, ww, wh] = plan.windowRect;
    const unshiftedY = wyPadded - PAD_Y;
    const expectedContentUv = [
      wx / TEX_W,
      (CONTENT_H - (unshiftedY + wh)) / TEX_H,
      (wx + ww) / TEX_W,
      (CONTENT_H - unshiftedY) / TEX_H,
    ];
    approxArray(draws[0].uniforms.u_uvRect, plan.sourceUvRect, 1e-9, 'first blur pass u_uvRect equals planner sourceUvRect');
    approxArray(draws[0].uniforms.u_uvRect, expectedContentUv, 1e-9,
      'first blur pass samples the padded snapshot with 1:1 contentRect/bucket UVs');
    const texel = texelFromUv(draws[0].uniforms.u_uvRect, TEX_W, TEX_H);
    approxEqual(texel.topRow - PAD_Y, unshiftedY, 1e-9, 'blur pass UV top maps to CSS y (no stretch)');
    approxEqual(texel.bottomRow - PAD_Y, unshiftedY + wh, 1e-9, 'blur pass UV bottom maps to CSS y + h (no stretch)');
    const composite = draws[draws.length - 1];
    assert.deepEqual(composite.uniforms.u_window, [wx, wyPadded, ww, wh], 'composite u_window in padded virtual frame');
    assert.deepEqual(composite.uniforms.u_rect, [50, 20 + PAD_Y, 460, 112], 'composite u_rect in padded virtual frame');
    assert.deepEqual(composite.uniforms.u_quadRect, [0, 0, TEX_W, TEX_H], 'composite u_quadRect height is texH');
    assert.deepEqual(composite.viewport, [0, 0, TEX_W, TEX_H], 'composite viewport height is texH');
    assert.equal(realPool.getStats().inUse, 0);
    pass.dispose();
  }
});

test('M1499 backdrop viewport seam: snapshot() host pool hooks see entry state on capture and on failed-capture catch-path release', () => {
  const entryViewport = [7, 11, 1024, 928];
  const scissorBox = [3, 5, 600, 500];

  // Normal snapshot capture: host acquire/release hooks observe entry state.
  {
    const env = makeEnv(entryViewport, { scissorBox });
    const events = [];
    const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const hostPool = makeRecordingHostPool(env, realPool, events);
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
    const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true);
    for (const hook of events.filter((e) => e.type === 'hook')) {
      assertHookSeesEntry(hook, entryViewport, { scissorBox });
    }
    assertEntryState(env, entryViewport, { scissorBox });
    events.length = 0;
    snap.release();
    for (const hook of events.filter((e) => e.type === 'hook')) {
      assertHookSeesEntry(hook, entryViewport, { scissorBox });
    }
    assertEntryState(env, entryViewport, { scissorBox });
    assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null);
    assert.equal(realPool.getStats().inUse, 0);
    pass.dispose();
  }

  // Failed capture (copy throws): the catch-path host pool.release runs with
  // the snapshot's entry GL state restored (no bound capture FBO / disabled
  // scissor / zeroed clear color visible inside the callback).
  {
    const env = makeEnv(entryViewport, { scissorBox });
    const events = [];
    const realPool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
    const hostPool = makeRecordingHostPool(env, realPool, events);
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: hostPool });
    const ctx = { viewport: CONTENT_VIEWPORT, backdropItems: [{ item: makeItem({ blur: 4 }), itemIndex: 0 }] };
    const originalCopy = env.gl.copyTexSubImage2D;
    env.gl.copyTexSubImage2D = function throwingCopy() {
      throw new Error('synthetic copyTexSubImage2D capture failure');
    };
    assert.throws(
      () => pass.snapshot(ctx),
      /synthetic copyTexSubImage2D capture failure/,
      'failed capture surfaces the GL failure',
    );
    env.gl.copyTexSubImage2D = originalCopy;
    const releaseHooks = events.filter((e) => e.type === 'hook' && e.op === 'release');
    assert.ok(releaseHooks.length >= 1, 'catch-path host pool.release hook ran');
    for (const hook of releaseHooks) assertHookSeesEntry(hook, entryViewport, { scissorBox });
    assertEntryState(env, entryViewport, { scissorBox });
    assert.equal(realPool.getStats().inUse, 0, 'failed capture releases the acquired snapshot handle');
    pass.dispose();
  }
});

test('M1499 backdrop viewport seam: custom blur executor sees entry state and host GL mutations are restored on return and throw', () => {
  const entryViewport = [0, 0, 1024, 928];
  const scissorBox = [9, 8, 700, 600];

  {
    const env = makeEnv(entryViewport, { scissorBox });
    const observations = [];
    const pass = createBackdropBlurPass({
      gl: env.gl,
      blur: () => {
        observations.push({
          viewport: Array.from(env.gl.getParameter(env.gl.VIEWPORT)),
          scissorBox: Array.from(env.gl.getParameter(env.gl.SCISSOR_BOX)),
          scissorTest: env.gl.isEnabled(env.gl.SCISSOR_TEST),
          drawFb: env.state.framebuffers.draw,
        });
        // Host callback re-enters GL mid-pass and leaves foreign state behind.
        env.gl.viewport(1, 2, 3, 4);
        env.gl.scissor(5, 6, 7, 8);
        env.gl.disable(env.gl.SCISSOR_TEST);
        env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, env.gl.createFramebuffer());
        return { passCount: 0, drawCalls: 0 };
      },
    });
    const res = pass.apply([makeItem({ blur: 4 })], { viewport: CONTENT_VIEWPORT });
    assert.equal(res.ok, true, 'custom executor apply ok');
    assert.equal(observations.length, 1);
    assert.deepEqual(observations[0].viewport, entryViewport, 'custom executor sees exact entry viewport');
    assert.deepEqual(observations[0].scissorBox, scissorBox, 'custom executor sees entry scissor box');
    assert.equal(observations[0].scissorTest, true, 'custom executor sees entry SCISSOR_TEST state');
    assert.equal(observations[0].drawFb, null, 'custom executor sees entry draw framebuffer');
    assertEntryState(env, entryViewport, { scissorBox });
    pass.dispose();
  }

  {
    const env = makeEnv(entryViewport, { scissorBox });
    const pass = createBackdropBlurPass({
      gl: env.gl,
      blur: () => {
        env.gl.viewport(0, 0, 12, 12);
        env.gl.scissor(1, 1, 2, 2);
        env.gl.disable(env.gl.SCISSOR_TEST);
        throw new Error('synthetic custom executor failure');
      },
    });
    assert.throws(
      () => pass.apply([makeItem({ blur: 4 })], { viewport: CONTENT_VIEWPORT }),
      /synthetic custom executor failure/,
    );
    assertEntryState(env, entryViewport, { scissorBox });
    pass.dispose();
  }
});
