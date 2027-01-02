// M1032: composite-pipeline pass ordering, GL-state restore, and pool-lease
// lifecycle under the mock GL.
//
// The mock GL already treats sampling a texture attached to the bound draw
// framebuffer as a feedback-loop error (helpers.checkDrawValidity), so a
// `drawHistory`+`errors` audit proves source !== destination for every draw.
// The restore()/throw tests pin the pipeline's own exception safety: the
// entry GL state (draw/read FBO, viewport, scissor, blend, program, texture
// unit 0 binding) must be restored in `finally` even when a layer or the
// blur executor throws mid-pass, and the snapshot lease must come back to
// the pool exactly once (balanced acquire/release across repeated cycles).
// The double-present test pins the M1032 guard: a segment that already
// presented must not re-present from a released (recyclable) texture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const { createCompositePipeline, COMPOSITE_PIPELINE_ERROR_CODES } = await import(
  srcModuleUrl('composite-pipeline.mjs'),
);

const VP = { width: 320, height: 240, dpr: 1 };

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeCtx(plan, extra = {}) {
  return { viewport: VP, plan, packed: { floatCount: 0 }, timestamp: 0, ...extra };
}

function makeBlurSpy(seen) {
  return (opts) => {
    if (seen) seen.push({ blurPx: opts.blurPx, region: opts.region.slice() });
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region: opts.region.slice() };
  };
}

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

// Wrap a real stateful pool so acquires/releases are counted without changing
// its semantics (double release, foreign handle, and disposal still throw).
function countedPool(env) {
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  let acquires = 0;
  let releases = 0;
  return {
    pool,
    counts: () => ({ acquires, releases }),
    acquire(opts) { acquires += 1; return pool.acquire(opts); },
    release(handle) { releases += 1; return pool.release(handle); },
    getStats: () => pool.getStats(),
  };
}

function assertNoFeedbackLoops(env, label) {
  assert.deepEqual(env.errors, [], `${label}: zero GL errors (feedback loop would record one)`);
  assert.ok(env.state.drawHistory.length > 0, `${label}: draws were recorded`);
  for (const draw of env.state.drawHistory) {
    if (!draw.framebuffer) continue;
    const attached = new Set(draw.framebuffer.attachments.values());
    for (const tex of Object.values(draw.textures)) {
      assert.ok(!tex || !attached.has(tex), `${label}: sampler must not be the draw target`);
    }
  }
}

test('m1032 pass ordering: every draw samples a texture that is not the draw-FBO attachment', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const pipe = createCompositePipeline({ gl: env.gl }); // real blur chain
  const plan = {
    items: [
      makeItem({ nodeId: 1, bounds: [10, 20, 100, 80], rect: [10, 20, 100, 80], blur: 6 }),
      makeItem({ nodeId: 2, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40], blur: 3 }),
    ],
  };
  const res = pipe.composite(makeCtx(plan));
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assertNoFeedbackLoops(env, 'composite ordering');
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb, 'entry draw FBO restored');
  pipe.dispose();
});

test('m1032 snapshot ordering: snapshot + present never feeds back and returns the lease', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const counted = countedPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: counted, viewport: VP });
  const ctx = makeCtx({ items: [makeItem()] });
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true);
  assert.ok(counted.counts().acquires >= 1, 'snapshot acquired a pooled FBO');
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  snap.release(); // idempotent no-op after a successful present
  snap.release();
  assertNoFeedbackLoops(env, 'snapshot ordering');
  assert.equal(counted.pool.getStats().inUse, 0, 'snapshot lease returned after present');
  assert.equal(counted.counts().acquires, counted.counts().releases, 'balanced acquire/release');
  pipe.dispose();
});

test('m1032 throw mid-layer: entry GL state is restored and the pipeline stays reusable', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  const hostTex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, hostTex);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 320, 240);
  env.gl.scissor(13, 14, 210, 120);
  env.gl.enable(env.gl.SCISSOR_TEST);
  env.gl.enable(env.gl.BLEND);
  env.gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);

  let shouldThrow = true;
  const pipe = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [{
      name: 'mutator',
      run() {
        env.gl.viewport(0, 0, 7, 7);
        env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
        env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, null);
        env.gl.scissor(1, 1, 9, 9);
        env.gl.disable(env.gl.SCISSOR_TEST);
        env.gl.disable(env.gl.BLEND);
        env.gl.bindTexture(env.gl.TEXTURE_2D, null);
        if (shouldThrow) throw new Error('mid-pass boom');
      },
    }],
  });

  assert.throws(
    () => pipe.composite(makeCtx({ items: [makeItem()] })),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED,
  );
  // Full entry state — not just the viewport — is back in place after the throw.
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb);
  assert.deepEqual(Array.from(env.gl.getParameter(GL.VIEWPORT)), [0, 0, 320, 240]);
  assert.deepEqual(Array.from(env.gl.getParameter(GL.SCISSOR_BOX)), [13, 14, 210, 120]);
  assert.equal(env.gl.isEnabled(GL.SCISSOR_TEST), true);
  assert.equal(env.gl.isEnabled(GL.BLEND), true);
  assert.equal(env.gl.getParameter(GL.TEXTURE_BINDING_2D), hostTex);
  assert.equal(env.gl.getParameter(GL.BLEND_SRC_RGB), GL.SRC_ALPHA);
  assert.equal(env.gl.getParameter(GL.BLEND_DST_RGB), GL.ONE_MINUS_SRC_ALPHA);

  // No stuck frame/depth flag: the next (non-throwing) frame runs cleanly.
  shouldThrow = false;
  const ok = pipe.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(ok.ok, true);
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb);
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});

test('m1032 throw inside the blur executor: state restored, no lease leak, next frame reusable', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const counted = countedPool(env);
  let failBlur = true;
  const blur = (opts) => {
    if (failBlur) {
      env.gl.viewport(0, 0, 3, 3);
      env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
      throw new Error('blur exploded mid-pass');
    }
    return { passCount: 1, drawCalls: 1, blurPx: opts.blurPx, region: opts.region.slice() };
  };
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: counted, blur });

  assert.throws(
    () => pipe.composite(makeCtx({ items: [makeItem()] })),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED,
  );
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb, 'draw FBO restored after blur throw');
  assert.deepEqual(Array.from(env.gl.getParameter(GL.VIEWPORT)), [0, 0, 320, 240]);
  assert.equal(counted.pool.getStats().inUse, 0, 'pass leases released on throw');

  failBlur = false;
  const ok = pipe.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(ok.ok, true);
  assert.equal(counted.pool.getStats().inUse, 0);
  pipe.dispose();
});

test('m1032 repeated begin/end cycles keep acquire/release balanced and state intact', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const counted = countedPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: counted, viewport: VP });
  const ctx = makeCtx({ items: [makeItem()] });

  for (let cycle = 0; cycle < 3; cycle += 1) {
    assert.equal(pipe.composite(ctx).ok, true, `composite cycle ${cycle}`);
    assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb);
    const snap = pipe.snapshot(ctx);
    assert.ok(snap && snap.ok === true, `snapshot cycle ${cycle}`);
    assert.equal(snap.present(ctx).ok, true, `present cycle ${cycle}`);
    snap.release();
    assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb);
  }
  const { acquires, releases } = counted.counts();
  assert.ok(acquires > 0 && acquires === releases, `balanced acquire/release (${acquires}/${releases})`);
  assert.equal(counted.pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});

test('m1032 double present fails closed without re-sampling the released snapshot texture', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const counted = countedPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: counted, viewport: VP });
  const ctx = makeCtx({ items: [makeItem()] });

  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true);
  assert.equal(snap.present(ctx).ok, true);
  const drawsAfterFirstPresent = env.state.drawHistory.length;

  assert.throws(
    () => snap.present(ctx),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.FAILED,
  );
  assert.throws(
    () => snap.present(ctx, { throwOnError: false }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.FAILED && /already presented/.test(err.message),
  );

  assert.equal(
    env.state.drawHistory.length,
    drawsAfterFirstPresent,
    'a rejected re-present must not issue any draw from the recycled texture',
  );
  snap.release();
  snap.release();
  assert.equal(counted.pool.getStats().inUse, 0);
  assert.equal(counted.counts().acquires, counted.counts().releases, 'lease released exactly once');
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), host.fb);
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});

test('m1032 aborting a segment via release() keeps later snapshots usable', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const host = makeTarget(env, 320, 240);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  const counted = countedPool(env);
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: counted, viewport: VP });
  const ctx = makeCtx({ items: [makeItem()] });

  const aborted = pipe.snapshot(ctx);
  assert.ok(aborted && aborted.ok === true);
  aborted.release();
  aborted.release();
  assert.equal(counted.pool.getStats().inUse, 0, 'released without present');

  const next = pipe.snapshot(ctx);
  assert.ok(next && next.ok === true, 'pipeline reusable after an aborted segment');
  assert.equal(next.present(ctx).ok, true);
  next.release();
  assert.equal(counted.counts().acquires, counted.counts().releases);
  assert.deepEqual(env.errors, []);
  pipe.dispose();
});
