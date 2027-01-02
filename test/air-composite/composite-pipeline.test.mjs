import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const {
  createCompositePipeline,
  createCompositePipelineError,
  COMPOSITE_PIPELINE_ERROR_CODES,
  COMPOSITE_PIPELINE_PHASES,
} = await import(srcModuleUrl('composite-pipeline.mjs'));
const { BACKDROP_BLUR_ERROR_CODES } = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const { createBackdropBlurPass } = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const { runBackdropPass } = await import(srcModuleUrl('blur.mjs'));
const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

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

function makeBoxItem(overrides = {}) {
  return { kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10], ...overrides };
}

function makeBlurSpy(seq) {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    if (seq) seq.push(`blur:${opts.item && opts.item.nodeId}`);
    return { passCount: 2, drawCalls: 2, blurPx: opts.blurPx, region: opts.region.slice() };
  };
  fn.calls = calls;
  return fn;
}

function makeFakePool() {
  let nextId = 1;
  const inUse = new Set();
  return {
    inUse,
    acquire(opts) {
      const h = { id: nextId++, width: Math.ceil(opts.width), height: Math.ceil(opts.height), framebuffer: { id: nextId }, texture: { id: nextId } };
      inUse.add(h);
      return h;
    },
    release(h) {
      if (!inUse.has(h)) throw new Error('double release or foreign handle');
      inUse.delete(h);
    },
  };
}

function makeCtx(plan, extra = {}) {
  return {
    viewport: { width: 320, height: 240, dpr: 1 },
    plan,
    packed: { floatCount: 0 },
    timestamp: 0,
    ...extra,
  };
}

test('exports: createCompositePipeline is exported from its owning leaf module without breaking existing exports', () => {
  assert.equal(typeof createCompositePipeline, 'function');
  assert.equal(typeof createCompositePipelineError, 'function');
  assert.equal(typeof createBackdropBlurPass, 'function');
  assert.equal(typeof createFboPool, 'function');
  assert.equal(typeof runBackdropPass, 'function');
  assert.equal(typeof createLayerCompositor, 'function');
  assert.ok(Object.isFrozen(COMPOSITE_PIPELINE_ERROR_CODES));
  assert.ok(Object.isFrozen(COMPOSITE_PIPELINE_PHASES));
  // M872: 'element-filter' internal phase sits between backdrop blur and
  // after-blur layers (element filter items execute there).
  assert.deepEqual([...COMPOSITE_PIPELINE_PHASES], ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
});

test('error factory: createCompositePipelineError carries name, code, details and cause', () => {
  const cause = new Error('root cause');
  const err = createCompositePipelineError('ERR_EXAMPLE', 'example failure', { stage: 'layer' }, cause);
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'CompositePipelineError');
  assert.equal(err.code, 'ERR_EXAMPLE');
  assert.equal(err.message, 'example failure');
  assert.deepEqual(err.details, { stage: 'layer' });
  assert.equal(err.cause, cause);
});

test('factory validation: missing or non-object gl fails closed with GL_REQUIRED', () => {
  for (const opts of [undefined, {}, { gl: null }, { gl: 42 }, { gl: 'gl' }]) {
    assert.throws(
      () => createCompositePipeline(opts),
      (err) => {
        assert.equal(err.name, 'CompositePipelineError');
        assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.GL_REQUIRED);
        assert.ok(err.details && typeof err.details === 'object');
        return true;
      },
    );
  }
  assert.throws(
    () => createCompositePipeline(42),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
  );
});

test('factory validation: invalid explicit fboPool shape fails closed with FBO_POOL_REQUIRED', () => {
  const { gl } = createMockGL();
  for (const bad of [{}, { acquire() {} }, { release() {} }, 'pool', 123]) {
    assert.throws(
      () => createCompositePipeline({ gl, fboPool: bad }),
      (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.FBO_POOL_REQUIRED,
    );
  }
});

test('factory validation: malformed layers fail closed with INVALID_LAYER', () => {
  const { gl } = createMockGL();
  const badLayers = [
    [42],
    ['layer'],
    [{}],
    [{ name: 'no-callback' }],
    [{ name: 'bad-phase', phase: 'sideways', run() {} }],
    [{ name: 'internal-phase', phase: 'backdrop-blur', run() {} }],
    [{ name: 7, run() {} }],
    [{ name: 'bad-order', order: 'abc', run() {} }],
  ];
  for (const layers of badLayers) {
    assert.throws(
      () => createCompositePipeline({ gl, layers }),
      (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_LAYER,
      `layers=${JSON.stringify(layers)}`,
    );
  }
  assert.throws(
    () => createCompositePipeline({ gl, layers: 'nope' }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_LAYER,
  );
});

test('handle shape: composite/present/run aliases, phases and backdropPass exposure', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy });
  assert.equal(handle.composite, handle.present);
  assert.equal(handle.run, handle.composite);
  assert.equal(handle.gl, env.gl);
  assert.deepEqual(handle.phases, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.deepEqual(handle.passOrder, handle.phases);
  assert.equal(typeof handle.backdropPass.composite, 'function');
  assert.equal(handle.disposed, false);
  assert.equal(handle.getStats().disposed, false);
});

test('empty plan no-op: no backdrop items and no layers returns immediately without touching GL', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const blurSpy = makeBlurSpy();
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy });
  const callsBefore = env.calls.length;
  const inputs = [
    makeCtx({ items: [] }),
    makeCtx({ items: [makeBoxItem(), makeBoxItem({ nodeId: 2 })] }),
    { items: [] },
    [],
    makeCtx(null),
  ];
  for (const input of inputs) {
    const res = handle.composite(input);
    assert.equal(res.ok, true);
    assert.equal(res.noop, true);
    assert.equal(res.appliedCount, 0);
    assert.equal(res.backdrop, null);
    assert.deepEqual(res.layers, []);
  }
  assert.equal(env.calls.length, callsBefore, 'no-op path issued zero GL calls');
  assert.equal(blurSpy.calls.length, 0);
  assert.equal(handle.getStats().noopRuns, inputs.length);
  assert.equal(handle.getStats().backdropRuns, 0);
});

test('empty plan with custom layers: layers run in phase order and backdrop step is skipped', () => {
  const env = createMockGL();
  const seq = [];
  const blurSpy = makeBlurSpy(seq);
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: blurSpy,
    layers: [
      { name: 'presenter', phase: 'present', run: () => { seq.push('presenter'); } },
      () => { seq.push('after-default'); },
      { name: 'pre', phase: 'before-blur', run: () => { seq.push('pre'); } },
    ],
  });
  const res = handle.composite(makeCtx({ items: [makeBoxItem()] }));
  assert.equal(res.ok, true);
  assert.equal(res.noop, false);
  assert.equal(res.backdrop, null);
  assert.deepEqual(seq, ['pre', 'after-default', 'presenter']);
  assert.equal(blurSpy.calls.length, 0);
  assert.deepEqual(res.layers.map((l) => l.name), ['pre', 'layer1', 'presenter']);
});

test('hook invocation: layer ctx carries the runtime composite ctx fields by reference', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  let seen = null;
  function myLayer(layerCtx) {
    seen = layerCtx;
    return 'layer-return';
  }
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy, layers: [myLayer] });
  const plan = { items: [makeItem({ nodeId: 9 })] };
  const packed = { floatCount: 3 };
  const viewport = { width: 320, height: 240, dpr: 1 };
  const ctx = { viewport, plan, packed, timestamp: 1234 };
  const res = handle.composite(ctx);
  assert.equal(res.ok, true);
  assert.ok(seen);
  assert.equal(seen.gl, env.gl);
  assert.equal(seen.viewport, viewport);
  assert.equal(seen.plan, plan);
  assert.equal(seen.packed, packed);
  assert.equal(seen.timestamp, 1234);
  assert.equal(seen.ctx, ctx);
  assert.equal(seen.pipeline, handle);
  assert.equal(seen.backdropPass, handle.backdropPass);
  assert.equal(seen.phase, 'after-blur');
  assert.equal(seen.name, 'myLayer');
  assert.equal(seen.backdropResult.ok, true);
  assert.equal(seen.backdropResult.appliedCount, 1);
  assert.equal(res.layers[0].result, 'layer-return');
});

test('ordering: before-blur (by order) -> backdrop items in paint order -> after-blur -> present', () => {
  const env = createMockGL();
  const seq = [];
  const rec = (name) => () => { seq.push(name); };
  const blurSpy = makeBlurSpy(seq);
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: blurSpy,
    layers: [
      { name: 'before-late', phase: 'before-blur', order: 2, run: rec('before-late') },
      { name: 'before-early', phase: 'before-blur', order: 1, run: rec('before-early') },
      { name: 'after-1', run: rec('after-1') },
      { name: 'present-b', phase: 'present', order: 10, run: rec('present-b') },
      { name: 'present-a', phase: 'present', order: -1, run: rec('present-a') },
    ],
  });
  const plan = {
    items: [
      makeBoxItem(),
      makeItem({ nodeId: 2 }),
      makeBoxItem({ nodeId: 3 }),
      makeItem({ nodeId: 5, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40] }),
    ],
  };
  const res = handle.composite(makeCtx(plan, { timestamp: 7 }));
  assert.equal(res.ok, true);
  assert.deepEqual(seq, ['before-early', 'before-late', 'blur:2', 'blur:5', 'after-1', 'present-a', 'present-b']);
  assert.equal(res.appliedCount, 2);
  assert.equal(blurSpy.calls.length, 2);
  assert.deepEqual(res.phaseOrder, ['before-blur', 'backdrop-blur', 'element-filter', 'after-blur', 'present']);
  assert.deepEqual(
    res.layers.map((l) => l.name),
    ['before-early', 'before-late', 'after-1', 'present-a', 'present-b'],
  );
});

test('ordering: equal-order layers keep registration order (stable)', () => {
  const env = createMockGL();
  const seq = [];
  const rec = (name) => () => { seq.push(name); };
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [
      { name: 'first', order: 5, run: rec('first') },
      { name: 'second', order: 5, run: rec('second') },
      { name: 'third', order: 5, run: rec('third') },
    ],
  });
  const res = handle.composite(makeCtx({ items: [] }));
  assert.equal(res.ok, true);
  assert.deepEqual(seq, ['first', 'second', 'third']);
});

test('layer ctx: backdropResult is null before the blur step and populated after it', () => {
  const env = createMockGL();
  const seen = {};
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [
      { name: 'pre', phase: 'before-blur', run: (ctx) => { seen.before = ctx.backdropResult; } },
      { name: 'post', phase: 'after-blur', run: (ctx) => { seen.after = ctx.backdropResult; } },
    ],
  });
  const res = handle.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(res.ok, true);
  assert.equal(seen.before, null);
  assert.ok(seen.after && seen.after.ok === true && seen.after.appliedCount === 1);
});

test('present alias executes the full pipeline exactly like composite', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy });
  const res = handle.present(makeCtx({ items: [makeItem()] }));
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(blurSpy.calls.length, 1);
});

test('backdrop integration: default executor runs the real blur chain against mock GL', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool });
  const plan = {
    items: [
      makeItem({ nodeId: 1, bounds: [40, 50, 80, 60], rect: [40, 50, 80, 60], blur: 4 }),
      makeItem({ nodeId: 2, bounds: [150, 30, 60, 40], rect: [150, 30, 60, 40], blur: 3 }),
    ],
  };
  const res = handle.composite(makeCtx(plan));
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.backdrop.appliedCount, 2);
  assert.equal(env.state.copyHistory.length, 2, 'each item snapshot-copied from the current target');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0, 'all pooled FBOs released');
});

test('GL state isolation: layer mutations are restored after a successful composite', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const hostFb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  env.gl.enable(GL.BLEND);
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [
      {
        name: 'mutator',
        run: () => {
          env.gl.viewport(0, 0, 7, 7);
          env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
          env.gl.disable(GL.BLEND);
        },
      },
    ],
  });
  const res = handle.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(res.ok, true);
  assert.deepEqual(Array.from(env.gl.getParameter(GL.VIEWPORT)), [0, 0, 320, 240]);
  assert.equal(env.gl.getParameter(GL.DRAW_FRAMEBUFFER_BINDING), hostFb);
  assert.equal(env.gl.isEnabled(GL.BLEND), true);
  assert.equal(env.errors.length, 0);
});

test('layer failure is fail-closed: wraps LAYER_FAILED, aborts later phases, restores GL state', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const seq = [];
  const blurSpy = makeBlurSpy(seq);
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: blurSpy,
    layers: [
      {
        name: 'breaker',
        phase: 'before-blur',
        run: () => {
          env.gl.viewport(0, 0, 1, 1);
          throw new Error('boom');
        },
      },
      { name: 'never', phase: 'after-blur', run: () => { seq.push('never'); } },
    ],
  });
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => {
      assert.equal(err.name, 'CompositePipelineError');
      assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED);
      assert.equal(err.details.layerName, 'breaker');
      assert.equal(err.details.phase, 'before-blur');
      assert.equal(err.cause && err.cause.message, 'boom');
      return true;
    },
  );
  assert.equal(blurSpy.calls.length, 0, 'backdrop step never ran');
  assert.deepEqual(seq, [], 'later layers never ran');
  assert.deepEqual(Array.from(env.gl.getParameter(GL.VIEWPORT)), [0, 0, 320, 240], 'GL state restored on failure');
  assert.equal(handle.getStats().failures, 1);
});

test('ADR-037: factory throwOnError:false / errorMode return are rejected fail-closed and layer failures always throw', () => {
  for (const badOpts of [{ throwOnError: false }, { errorMode: 'return' }]) {
    let layerCalls = 0;
    assert.throws(
      () => createCompositePipeline({
        gl: createMockGL().gl,
        blur: makeBlurSpy(),
        ...badOpts,
        layers: [{ name: 'never', run: () => { layerCalls += 1; } }],
      }),
      (err) => err instanceof TypeError
        && err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS
        && err.name === 'CompositePipelineError',
    );
    assert.equal(layerCalls, 0, 'rejected factory config never runs layers');
  }

  const handle = createCompositePipeline({
    gl: createMockGL().gl,
    blur: makeBlurSpy(),
    layers: [
      { name: 'ok-first', phase: 'before-blur', run: () => 'fine' },
      { name: 'thrower', run: () => { throw new Error('bad layer'); } },
    ],
  });
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => err.name === 'CompositePipelineError'
      && err.code === COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED
      && err.details.layerName === 'thrower'
      && err.cause && err.cause.message === 'bad layer',
  );
});

test('async layer callbacks are rejected with LAYER_ASYNC_UNSUPPORTED', () => {
  const env = createMockGL();
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [{ name: 'async-layer', run: () => Promise.resolve(1) }],
  });
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => {
      assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.LAYER_ASYNC_UNSUPPORTED);
      assert.equal(err.details.layerName, 'async-layer');
      return true;
    },
  );
});

test('rejecting async layer fails closed as LAYER_ASYNC_UNSUPPORTED with no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const env = createMockGL();
    const handle = createCompositePipeline({
      gl: env.gl,
      blur: makeBlurSpy(),
      layers: [{ name: 'async-reject', run: async () => { throw new Error('async boom'); } }],
    });
    assert.throws(
      () => handle.composite(makeCtx({ items: [] })),
      (err) => {
        assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.LAYER_ASYNC_UNSUPPORTED);
        assert.equal(err.details.layerName, 'async-reject');
        assert.equal(err.details.stage, 'layer');
        return true;
      },
    );
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    assert.deepEqual(unhandled, [], 'the rejected layer promise must be observed, never an unhandled rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('ADR-037: rejecting thenables throw LAYER_ASYNC_UNSUPPORTED synchronously and record async cause on stats (no swallow, no unhandled rejection)', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const cases = [
      {
        name: 'async-return',
        run: async () => { throw new Error('async return boom'); },
        expectedMessage: 'async return boom',
      },
      {
        name: 'obj-thenable',
        run: () => ({
          then(_onFulfilled, onRejected) {
            onRejected(new Error('obj thenable boom'));
          },
        }),
        expectedMessage: 'obj thenable boom',
      },
      {
        name: 'fn-thenable',
        run: () => {
          const fnThenable = function fnThenable() {};
          fnThenable.then = (_onFulfilled, onRejected) => {
            onRejected(new Error('fn thenable boom'));
          };
          return fnThenable;
        },
        expectedMessage: 'fn thenable boom',
      },
    ];

    for (const entry of cases) {
      const pipe = createCompositePipeline({
        gl: createMockGL().gl,
        blur: makeBlurSpy(),
        layers: [{ name: entry.name, run: entry.run }],
      });
      assert.throws(
        () => pipe.composite(makeCtx({ items: [] })),
        (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.LAYER_ASYNC_UNSUPPORTED
          && err.details.layerName === entry.name,
      );
      await new Promise((resolve) => { setTimeout(resolve, 10); });
      const stats = pipe.getStats();
      assert.ok(stats.lastError, `${entry.name}: async rejection recorded on stats.lastError`);
      assert.equal(stats.lastError.code, COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED);
      assert.equal(stats.lastError.cause && stats.lastError.cause.message, entry.expectedMessage);
    }

    assert.deepEqual(unhandled, [], 'rejections are explicitly observed on the stats error channel');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('backdrop failure: blur executor throw wraps as BACKDROP_BLUR_FAILED with the backdrop code preserved', () => {
  const env = createMockGL();
  const seq = [];
  const throwingBlur = () => { throw new Error('synthetic blur failure'); };
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: throwingBlur,
    layers: [
      { name: 'pre', phase: 'before-blur', run: () => { seq.push('pre'); } },
      { name: 'post', phase: 'after-blur', run: () => { seq.push('post'); } },
    ],
  });
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => {
      assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED);
      assert.equal(err.details.backdropCode, BACKDROP_BLUR_ERROR_CODES.PASS_FAILED);
      assert.equal(err.details.stage, 'backdrop-blur');
      assert.ok(err.cause);
      return true;
    },
  );
  assert.deepEqual(seq, ['pre'], 'before-blur ran, after-blur did not');
});

test('ADR-037: per-call throwOnError:false / errorMode return fail closed with INVALID_OPTIONS and backdrop failures throw', () => {
  const env = createMockGL();
  let blurCalls = 0;
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: () => { blurCalls += 1; throw new Error('synthetic blur failure'); },
  });
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] }), { throwOnError: false }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS && err instanceof TypeError,
  );
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] }), { errorMode: 'return' }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS && err instanceof TypeError,
  );
  assert.equal(blurCalls, 0, 'rejected error-return options never invoke the blur pass');

  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED
      && err.details.backdropCode === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED
      && Boolean(err.cause),
  );
  assert.equal(blurCalls, 1);
});

test('invalid backdrop item fails before any blur GL work (fail-closed pre-validation)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const blurSpy = makeBlurSpy();
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy });
  const badItem = { kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', nodeId: 3, blur: 5 };
  assert.throws(
    () => handle.composite(makeCtx({ items: [badItem] })),
    (err) => {
      assert.equal(err.code, COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED);
      assert.equal(err.details.backdropCode, BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS);
      return true;
    },
  );
  assert.equal(blurSpy.calls.length, 0);
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(env.errors.length, 0);
});

test('invalid plan and invalid ctx fail closed with structured codes', () => {
  const env = createMockGL();
  const handle = createCompositePipeline({ gl: env.gl, blur: makeBlurSpy() });
  assert.throws(
    () => handle.composite({ viewport: { width: 10, height: 10 }, plan: { items: 'nope' }, packed: null, timestamp: 0 }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_PLAN,
  );
  assert.throws(
    () => handle.composite(42),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
  );
  assert.throws(
    () => handle.composite(42, { throwOnError: false }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
  );
});

test('dispose: idempotent, blocks further composites, never disposes a caller-owned pool', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool, blur: makeBlurSpy() });
  const ok = handle.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(ok.ok, true);
  handle.dispose();
  handle.dispose();
  assert.equal(handle.disposed, true);
  assert.equal(handle.getStats().disposed, true);
  assert.equal(pool.disposed, false, 'caller-owned pool survives pipeline dispose');
  const acquired = pool.acquire({ width: 8, height: 8 });
  pool.release(acquired);
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] })),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.DISPOSED,
  );
  assert.throws(
    () => handle.composite(makeCtx({ items: [makeItem()] }), { errorMode: 'return' }),
    (err) => err.code === COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
  );
});

test('dispose: a pipeline-owned FBO pool is torn down with the pipeline', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  env.gl.viewport(0, 0, 320, 240);
  const handle = createCompositePipeline({ gl: env.gl, blur: makeBlurSpy() });
  const res = handle.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(res.ok, true);
  assert.ok(handle.fboPool && typeof handle.fboPool.acquire === 'function', 'owned pool created lazily');
  handle.dispose();
  assert.equal(handle.fboPool, null);
  assert.equal(handle.disposed, true);
});

test('fake pool passthrough: explicit pool receives backdrop acquisitions and ends idle', () => {
  const env = createMockGL();
  const pool = makeFakePool();
  const handle = createCompositePipeline({ gl: env.gl, fboPool: pool, blur: makeBlurSpy() });
  const res = handle.composite(makeCtx({ items: [makeItem()] }));
  assert.equal(res.ok, true);
  assert.equal(handle.fboPool, pool);
  assert.equal(pool.inUse.size, 0);
});

test('skipped backdrop items (empty bounds) report skippedCount without invoking the blur executor', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  const seq = [];
  const handle = createCompositePipeline({
    gl: env.gl,
    blur: blurSpy,
    layers: [{ name: 'post', run: () => { seq.push('post'); } }],
  });
  const res = handle.composite(makeCtx({ items: [makeItem({ bounds: [10, 10, 0, 50], rect: [10, 10, 0, 50] })] }));
  assert.equal(res.ok, true);
  assert.equal(res.noop, false, 'a matched (skipped) item is not a no-op');
  assert.equal(res.appliedCount, 0);
  assert.equal(res.backdrop.skippedCount, 1);
  assert.equal(res.applied, false);
  assert.equal(blurSpy.calls.length, 0);
  assert.deepEqual(seq, ['post']);
});

test('viewport forwarding: ctx viewport wins, degenerate zero viewport falls back to the factory viewport', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  const ctxPipe = createCompositePipeline({ gl: env.gl, blur: blurSpy });
  const resA = ctxPipe.composite({
    viewport: { width: 200, height: 150, dpr: 1 },
    plan: { items: [makeItem({ bounds: [10, 10, 50, 50], rect: [10, 10, 50, 50] })] },
    packed: null,
    timestamp: 0,
  });
  assert.equal(resA.ok, true);
  assert.equal(blurSpy.calls[0].viewportWidth, 200);
  assert.deepEqual(blurSpy.calls[0].region, [10, 10, 50, 50]);

  const factoryPipe = createCompositePipeline({
    gl: env.gl,
    blur: blurSpy,
    viewport: [0, 0, 400, 300],
  });
  const resB = factoryPipe.composite({
    viewport: { width: 0, height: 0 },
    plan: { items: [makeItem({ bounds: [10, 10, 50, 50], rect: [10, 10, 50, 50] })] },
    packed: null,
    timestamp: 0,
  });
  assert.equal(resB.ok, true);
  assert.equal(blurSpy.calls[1].viewportWidth, 400);
});

test('direct plan and items-array contexts are accepted without the runtime ctx wrapper', () => {
  const env = createMockGL();
  const blurSpy = makeBlurSpy();
  const handle = createCompositePipeline({ gl: env.gl, blur: blurSpy, viewport: [0, 0, 320, 240] });
  const byPlan = handle.composite({ items: [makeItem({ nodeId: 11 })] });
  assert.equal(byPlan.ok, true);
  assert.equal(byPlan.appliedCount, 1);
  const byItems = handle.composite([makeItem({ nodeId: 12 })]);
  assert.equal(byItems.ok, true);
  assert.equal(byItems.appliedCount, 1);
  assert.equal(blurSpy.calls.length, 2);
});

test('layer callback keys: run/composite/present resolve in order and `this` is the layer object', () => {
  const env = createMockGL();
  const seq = [];
  let seenThis = null;
  const objLayer = {
    name: 'obj-layer',
    run() {
      seenThis = this;
      seq.push('obj-layer');
      return 5;
    },
  };
  const presenter = {
    name: 'presenter',
    phase: 'present',
    present() {
      seq.push('presenter');
    },
  };
  const handle = createCompositePipeline({ gl: env.gl, blur: makeBlurSpy(), layers: [objLayer, presenter] });
  const res = handle.composite(makeCtx({ items: [] }));
  assert.equal(res.ok, true);
  assert.equal(seenThis, objLayer);
  assert.deepEqual(seq, ['obj-layer', 'presenter']);
  assert.deepEqual(res.layers.map((l) => l.result), [5, null]);
  assert.deepEqual(handle.layers.map((l) => l.name), ['obj-layer', 'presenter']);
});

test('stats accounting: runs, noop runs, backdrop runs, layer runs and failures', () => {
  const env = createMockGL();
  const pipeline = createCompositePipeline({
    gl: env.gl,
    blur: makeBlurSpy(),
    layers: [{ name: 'only', run: () => 1 }],
  });
  assert.equal(pipeline.composite(makeCtx({ items: [makeItem()] })).ok, true);
  const stats = pipeline.getStats();
  assert.equal(stats.runs, 1);
  assert.equal(stats.noopRuns, 0);
  assert.equal(stats.backdropRuns, 1);
  assert.equal(stats.backdropApplied, 1);
  assert.equal(stats.layersRun, 1);
  assert.equal(stats.failures, 0);
  assert.equal(stats.layerCount, 1);
  assert.equal(pipeline.stats.runs, 1);
});
