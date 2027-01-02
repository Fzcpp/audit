// Phase D: air-composite error factories and hostile-GL fail-closed paths
// surface RenderContractError instances (with the structured pass error
// surface preserved: name/code/details/cause).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCompositePipeline,
  createCompositePipelineError,
} from '../../src/air-composite/composite-pipeline.mjs';
import { createBackdropBlurPass, createBackdropBlurPassError } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createElementFilterPassError } from '../../src/air-composite/filter-exec.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

test('Phase D composite error factories construct RenderContractError instances with preserved fields', () => {
  const cause = new Error('root cause');
  const factories = [
    ['CompositePipelineError', createCompositePipelineError],
    ['BackdropBlurPassError', createBackdropBlurPassError],
    ['ElementFilterPassError', createElementFilterPassError],
  ];
  for (const [expectedName, factory] of factories) {
    const err = factory('ERR_PHASE_D_TEST', 'phase d failure', {
      stage: 'backdrop-blur',
      phase: 'pre-draw',
      failedItemIndex: 2,
      nodeId: 42,
      customField: 'kept',
    }, cause);
    assert.ok(err instanceof RenderContractError, `${expectedName} must be a RenderContractError`);
    assert.equal(err.name, expectedName);
    assert.equal(err.code, 'ERR_PHASE_D_TEST');
    assert.equal(err.message, 'phase d failure');
    assert.equal(err.details.stage, 'backdrop-blur');
    assert.equal(err.stage, 'backdrop-blur', 'details fields copied onto the error surface');
    assert.equal(err.customField, 'kept');
    assert.equal(err.failedItemIndex, 2);
    assert.equal(err.nodeId, 42);
    assert.equal(err.cause, cause);
    assert.ok(Array.isArray(err.errors) && err.errors.length === 1);
    assert.equal(err.errors[0].index, 2);
    assert.equal(err.errors[0].nodeId, 42);
    assert.equal(err.errors[0].valueSummary, 'ERR_PHASE_D_TEST');
  }
});

test('Phase D backdrop pass hostile GL.getParameter fails closed with a RenderContractError', () => {
  const hostileGl = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'canvas' || prop === 'drawingBufferWidth' || prop === 'drawingBufferHeight') return 0;
      if (prop === 'getParameter') return () => { throw new Error('hostile GL'); };
      return () => { throw new Error('hostile GL'); };
    },
  });
  const pass = createBackdropBlurPass({ gl: hostileGl });
  assert.throws(
    () => pass.apply(
      [{ kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 40, 40], radius: 2, blur: 4 }],
      { viewport: [0, 0, 100, 100] },
    ),
    (err) => {
      assert.ok(err instanceof RenderContractError, 'thrown pass error is a RenderContractError');
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(err.code, 'ERR_AIR_BACKDROP_BLUR_PASS_FAILED');
      assert.ok(err.cause instanceof RenderContractError, 'cause is the gl-state-tracker RenderContractError');
      assert.equal(err.cause.code, 'GLTRACKER_GET_PARAMETER_FAILED');
      assert.match(String(err.cause.message), /hostile GL|getParameter/);
      assert.equal(err.cause.cause && err.cause.cause.message, 'hostile GL', 'root hostile GL error preserved in cause chain');
      return true;
    },
  );
});

test('Phase D composite pipeline snapshot hostile GL throws a RenderContractError', () => {
  const hostileGl = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'canvas' || prop === 'drawingBufferWidth' || prop === 'drawingBufferHeight') return 0;
      if (prop === 'getParameter') return () => { throw new Error('hostile GL'); };
      return () => { throw new Error('hostile GL'); };
    },
  });
  assert.throws(
    () => createCompositePipeline({ gl: hostileGl, viewport: { width: 640, height: 480, dpr: 1 } }),
    (err) => {
      assert.ok(err instanceof RenderContractError, 'constructor fails closed as RenderContractError on prewarm getExtension throw');
      assert.equal(err.name, 'CompositePipelineError');
      assert.equal(err.code, 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS');
      assert.ok(err.cause, 'cause chain preserved');
      assert.equal(err.cause.cause && err.cause.cause.message, 'hostile GL', 'root hostile GL error preserved in cause chain');
      return true;
    },
  );

  const gl = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'canvas' || prop === 'drawingBufferWidth' || prop === 'drawingBufferHeight') return 0;
      if (prop === 'getExtension') return () => null;
      if (prop === 'getParameter') return () => { throw new Error('hostile GL'); };
      return () => { throw new Error('hostile GL'); };
    },
  });
  const pipeline = createCompositePipeline({ gl, viewport: { width: 640, height: 480, dpr: 1 } });
  try {
    const backdropItem = { kind: RENDER_KIND.BACKDROP_BLUR, nodeId: 1, blur: 3 };
    assert.throws(
      () => pipeline.snapshot({
        phase: 'pre-draw-snapshot',
        backdropItems: [{ itemIndex: 0, item: backdropItem }],
        backdropBlurs: [backdropItem],
        plan: { items: [backdropItem] },
        viewport: { width: 640, height: 480, dpr: 1 },
      }),
      (err) => {
        assert.ok(err instanceof RenderContractError, 'pipeline snapshot fails closed as RenderContractError');
        assert.equal(err.name, 'CompositePipelineError');
        assert.ok(err.code === 'ERR_AIR_COMPOSITE_PIPELINE_FAILED'
          || err.code === 'ERR_AIR_COMPOSITE_PIPELINE_BACKDROP_BLUR_FAILED'
          || err.code === 'ERR_AIR_COMPOSITE_PIPELINE_FBO_POOL_REQUIRED');
        return true;
      },
    );
  } finally {
    pipeline.dispose();
  }
});
