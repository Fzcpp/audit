import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEBGL2_CONTEXT_ATTRIBUTES,
  createBrowserHost,
} from '../../src/air-platform/browser-host.mjs';
import { createFakeEnv, createMockGl } from './helpers.mjs';

test('createBrowserHost without options keeps the exact default attributes', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  assert.equal(typeof host.getContextAttributes, 'function');
  assert.deepEqual(host.getContextAttributes(), {
    alpha: true,
    premultipliedAlpha: true,
    antialias: false,
    depth: false,
    stencil: true,
    desynchronized: false,
    powerPreference: 'high-performance',
  });
  assert.deepEqual(host.getContextAttributes(), WEBGL2_CONTEXT_ATTRIBUTES);
  host.getWebGL2Context();
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.deepEqual(env.__record.getContextCalls[0].attrs, WEBGL2_CONTEXT_ATTRIBUTES);
});

test('contextAttributes merge overrides boxhead shared attributes over defaults', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, {
    contextAttributes: { antialias: true, depth: true, stencil: true, alpha: true, premultipliedAlpha: true },
  });
  assert.deepEqual(host.getContextAttributes(), {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    depth: true,
    stencil: true,
    desynchronized: false,
    powerPreference: 'high-performance',
  });
  host.getWebGL2Context();
  assert.deepEqual(env.__record.getContextCalls[0].attrs, host.getContextAttributes());
});

test('contextAttributes merge accepts the remaining known boolean and enum keys', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, {
    contextAttributes: {
      preserveDrawingBuffer: true,
      failIfMajorPerformanceCaveat: true,
      desynchronized: true,
      powerPreference: 'low-power',
    },
  });
  const attrs = host.getContextAttributes();
  assert.equal(attrs.preserveDrawingBuffer, true);
  assert.equal(attrs.failIfMajorPerformanceCaveat, true);
  assert.equal(attrs.desynchronized, true);
  assert.equal(attrs.powerPreference, 'low-power');
  assert.equal(attrs.antialias, false);
  assert.equal(attrs.depth, false);
});

test('contextAttributes merge does not mutate the frozen defaults or the caller object', () => {
  const overrides = { depth: true };
  const host = createBrowserHost(createFakeEnv(), { contextAttributes: overrides });
  assert.deepEqual(overrides, { depth: true });
  assert.equal(WEBGL2_CONTEXT_ATTRIBUTES.depth, false);
  const first = host.getContextAttributes();
  const second = host.getContextAttributes();
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
});

test('getContextAttributes returns a frozen defensive copy on every call', () => {
  const host = createBrowserHost(createFakeEnv(), { contextAttributes: { depth: true } });
  const attrs = host.getContextAttributes();
  assert.equal(Object.isFrozen(attrs), true);
  assert.throws(() => {
    attrs.depth = false;
  }, TypeError);
  assert.equal(host.getContextAttributes().depth, true);
});

test('contextAttributes rejects unknown keys with a fail-closed TypeError', () => {
  const env = createFakeEnv();
  assert.throws(
    () => createBrowserHost(env, { contextAttributes: { antialias: true, bogus: true } }),
    (err) => err instanceof TypeError && /unknown key "bogus"/.test(err.message),
  );
});

test('contextAttributes rejects non-boolean values for boolean keys', () => {
  const env = createFakeEnv();
  assert.throws(
    () => createBrowserHost(env, { contextAttributes: { depth: 'yes' } }),
    (err) => err instanceof TypeError && /contextAttributes\.depth must be a boolean/.test(err.message),
  );
  assert.throws(
    () => createBrowserHost(env, { contextAttributes: { antialias: 1 } }),
    TypeError,
  );
});

test('contextAttributes rejects an invalid powerPreference enum value', () => {
  const env = createFakeEnv();
  assert.throws(
    () => createBrowserHost(env, { contextAttributes: { powerPreference: 'ultra' } }),
    (err) => err instanceof TypeError && /powerPreference/.test(err.message),
  );
});

test('contextAttributes rejects non-plain-object overrides', () => {
  const env = createFakeEnv();
  assert.throws(() => createBrowserHost(env, { contextAttributes: null }), TypeError);
  assert.throws(() => createBrowserHost(env, { contextAttributes: [] }), TypeError);
  assert.throws(() => createBrowserHost(env, { contextAttributes: 'depth' }), TypeError);
  class Attrs {}
  assert.throws(() => createBrowserHost(env, { contextAttributes: new Attrs() }), TypeError);
});

test('unknown top-level options are rejected with a fail-closed TypeError', () => {
  const env = createFakeEnv();
  assert.throws(
    () => createBrowserHost(env, { attrs: { depth: true } }),
    (err) => err instanceof TypeError && /unknown option "attrs"/.test(err.message),
  );
  assert.throws(() => createBrowserHost(env, null), TypeError);
  assert.throws(() => createBrowserHost(env, []), TypeError);
});

test('injected canvas is returned as-is without createElement or appendChild', () => {
  const env = createFakeEnv();
  let appended = 0;
  const injectedGl = createMockGl();
  const canvas = {
    id: 'shared-canvas',
    width: 640,
    height: 360,
    getContext(type, attrs) {
      env.__record.getContextCalls.push({ type, attrs, canvas: this });
      return injectedGl;
    },
  };
  const originalAppend = env.document.body.appendChild.bind(env.document.body);
  env.document.body.appendChild = (node) => {
    appended += 1;
    return originalAppend(node);
  };
  const host = createBrowserHost(env, { canvas });
  assert.equal(host.getScreenCanvas(), canvas);
  assert.equal(host.getScreenCanvas(), canvas);
  assert.deepEqual(env.__record.createdTags, []);
  assert.equal(appended, 0);
  assert.equal(host.getWebGL2Context(), injectedGl);
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.equal(env.__record.getContextCalls[0].type, 'webgl2');
  assert.equal(canvas.id, 'shared-canvas');
});

test('injected gl is returned without any getContext call and supplies the screen canvas', () => {
  const env = createFakeEnv();
  const sharedCanvas = {
    id: 'gl-canvas',
    width: 800,
    height: 600,
    getContext() {
      throw new Error('must not be called');
    },
  };
  const gl = createMockGl({ canvasWidth: 800, canvasHeight: 600 });
  gl.canvas = sharedCanvas;
  const host = createBrowserHost(env, { gl });
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(env.__record.getContextCalls.length, 0);
  assert.equal(host.getScreenCanvas(), sharedCanvas);
  assert.deepEqual(env.__record.createdTags, []);
});

test('injected gl plus injected canvas with matching gl.canvas stays single-instance', () => {
  const env = createFakeEnv();
  const canvas = {
    id: 'pair-canvas',
    getContext() {
      throw new Error('must not be called');
    },
  };
  const gl = createMockGl();
  gl.canvas = canvas;
  const host = createBrowserHost(env, { canvas, gl });
  assert.equal(host.getScreenCanvas(), canvas);
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(env.__record.getContextCalls.length, 0);
  assert.deepEqual(env.__record.createdTags, []);
});

test('injected gl canvas mismatch fails closed with a TypeError', () => {
  const env = createFakeEnv();
  const canvas = { id: 'a' };
  const gl = createMockGl();
  gl.canvas = { id: 'b' };
  assert.throws(
    () => createBrowserHost(env, { canvas, gl }),
    (err) => err instanceof TypeError && /does not match/.test(err.message),
  );
});

test('non-object canvas and gl injections fail closed with a TypeError', () => {
  const env = createFakeEnv();
  assert.throws(() => createBrowserHost(env, { canvas: null }), TypeError);
  assert.throws(() => createBrowserHost(env, { canvas: 'canvas' }), TypeError);
  assert.throws(() => createBrowserHost(env, { gl: null }), TypeError);
  assert.throws(() => createBrowserHost(env, { gl: 42 }), TypeError);
});

test('injected canvas without getContext fails closed as WebGL2 required', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, { canvas: { id: 'no-ctx' } });
  assert.throws(() => host.getWebGL2Context(), /WebGL2 required: no fallback/);
});

test('single-instance: repeated getScreenCanvas and getWebGL2Context reuse both handles', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env, { contextAttributes: { depth: true } });
  const canvas = host.getScreenCanvas();
  const gl = host.getWebGL2Context();
  assert.equal(host.getScreenCanvas(), canvas);
  assert.equal(host.getWebGL2Context(), gl);
  assert.equal(env.__record.getContextCalls.length, 1);
  assert.deepEqual(env.__record.createdTags, ['canvas']);
  assert.equal(env.__record.getContextCalls[0].attrs.depth, true);
});

test('injected canvas keeps input and resize subscriptions on the injected canvas', () => {
  const env = createFakeEnv();
  const gl = createMockGl();
  const canvas = env.document.createElement('canvas');
  canvas.id = 'input-canvas';
  Object.assign(canvas, {
    getContext(type, attrs) {
      env.__record.getContextCalls.push({ type, attrs, canvas: this });
      return gl;
    },
  });
  const host = createBrowserHost(env, { canvas });
  const events = [];
  const offInput = host.onInput((ev) => events.push(ev));
  const offResize = host.onResize(() => {});
  assert.equal(env.__record.observers[0].observed[0], canvas);
  canvas.dispatch('pointerdown', {
    type: 'pointerdown',
    clientX: 10,
    clientY: 20,
    button: 0,
    buttons: 1,
    pointerId: 1,
    pointerType: 'mouse',
    timeStamp: 5,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'pointerdown');
  offInput();
  offResize();
  assert.equal(canvas.listenerCount(), 0);
});
