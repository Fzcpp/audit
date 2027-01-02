import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WEBGL2_REQUIRED_MESSAGE,
  createBrowserHost,
} from '../../src/air-platform/browser-host.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

function createMinimalCanvas(overrides = {}) {
  const listeners = new Map();
  return {
    id: 'test-canvas',
    width: 300,
    height: 150,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 300, height: 150 };
    },
    getContext(type) {
      if (type === 'webgl2') return { canvas: this, isContextLost: () => false };
      return null;
    },
    ...overrides,
  };
}

function createMinimalDocument(canvas) {
  return {
    body: { appendChild: (node) => node },
    createElement: (tag) => {
      if (tag !== 'canvas') throw new Error(`unexpected tag ${tag}`);
      return canvas;
    },
  };
}

test('ADR-037 ResizeObserver failure throws typed error with cause and never falls back to window or wx resize', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const cause = new Error('ResizeObserver.observe rejected');
  let windowResizeAdds = 0;
  let wxResizeCalls = 0;
  let disconnects = 0;
  class ThrowingResizeObserver {
    observe() {
      throw cause;
    }
    disconnect() {
      disconnects += 1;
    }
  }
  const canvas = createMinimalCanvas();
  const env = {
    document: createMinimalDocument(canvas),
    ResizeObserver: ThrowingResizeObserver,
    window: {
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 1,
      addEventListener(type) {
        if (type === 'resize') windowResizeAdds += 1;
      },
      removeEventListener() {},
    },
    wx: {
      onWindowResize() {
        wxResizeCalls += 1;
      },
    },
  };
  const host = createBrowserHost(env);
  assert.throws(
    () => host.onResize(() => {}),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_RESIZE_OBSERVER_FAILED'
      && err.cause === cause,
  );
  assert.equal(windowResizeAdds, 0, 'window resize fallback must never be invoked');
  assert.equal(wxResizeCalls, 0, 'wx resize fallback must never be invoked');
  assert.equal(disconnects, 1, 'partially constructed observer is deterministically disconnected');
});

test('ADR-037 wx viewport info throwing propagates typed error with cause and skips getSystemInfoSync fallback', () => {
  const cause = new Error('wx.getWindowInfo boom');
  let legacyInfoCalls = 0;
  const env = {
    window: { innerWidth: 0, innerHeight: 0 },
    wx: {
      getWindowInfo() {
        throw cause;
      },
      getSystemInfoSync() {
        legacyInfoCalls += 1;
        return { windowWidth: 640, windowHeight: 480, pixelRatio: 2 };
      },
    },
  };
  const host = createBrowserHost(env);
  assert.throws(
    () => host.getViewport(),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_VIEWPORT_INFO_FAILED'
      && err.cause === cause,
  );
  assert.equal(legacyInfoCalls, 0, 'getSystemInfoSync fallback must never run on exception');
});

test('ADR-037 GL isContextLost throwing propagates typed error with cause and never re-acquires via getContext', () => {
  const cause = new Error('GL context lost query exploded');
  let getContextCalls = 0;
  const gl = {
    canvas: { id: 'gl-canvas' },
    isContextLost() {
      throw cause;
    },
  };
  const env = {
    document: createMinimalDocument(createMinimalCanvas({
      getContext() {
        getContextCalls += 1;
        return {};
      },
    })),
  };
  const host = createBrowserHost(env, { gl });
  assert.throws(
    () => host.getWebGL2Context(),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_GL_CONTEXT_LOST_CHECK_FAILED'
      && err.cause === cause,
  );
  assert.equal(getContextCalls, 0, 're-acquisition must not run when isContextLost throws');
});

test('ADR-037 getContext throwing propagates original error and never substitutes 2d or mock context; null fails closed', () => {
  const cause = new Error('webgl2 context creation failed');
  const requestedTypes = [];
  const throwingCanvas = createMinimalCanvas({
    getContext(type) {
      requestedTypes.push(type);
      if (type === 'webgl2') throw cause;
      return { fake: type };
    },
  });
  const host = createBrowserHost({ document: createMinimalDocument(throwingCanvas) });
  assert.throws(() => host.getWebGL2Context(), (err) => err === cause);
  assert.throws(() => host.getWebGL2Context(), (err) => err === cause);
  assert.deepEqual(requestedTypes, ['webgl2'], 'only one webgl2 attempt, no webgl/2d fallback');

  const nullTypes = [];
  const nullCanvas = createMinimalCanvas({
    getContext(type) {
      nullTypes.push(type);
      return null;
    },
  });
  const nullHost = createBrowserHost({ document: createMinimalDocument(nullCanvas) });
  assert.throws(() => nullHost.getWebGL2Context(), /WebGL2 required: no fallback/);
  assert.deepEqual(nullTypes, ['webgl2']);
  assert.equal(WEBGL2_REQUIRED_MESSAGE, 'WebGL2 required: no fallback');
});

test('ADR-037 matchMedia and resize-follow host failures fail closed with typed cause instead of silent no-op subscription', () => {
  const matchMediaCause = new Error('matchMedia native failure');
  const mmHost = createBrowserHost({
    window: {
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 1,
      matchMedia() {
        throw matchMediaCause;
      },
    },
  });
  assert.throws(
    () => mmHost.getMediaState(),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_MATCH_MEDIA_FAILED'
      && err.cause === matchMediaCause,
  );

  const resizeCause = new Error('window.addEventListener resize rejected');
  const followHost = createBrowserHost({
    window: {
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 1,
      addEventListener() {
        throw resizeCause;
      },
    },
  });
  assert.throws(
    () => followHost.matchMedia('(min-width: 100px)'),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_MEDIA_RESIZE_SUBSCRIBE_FAILED'
      && err.cause === resizeCause,
  );
});

test('ADR-037 onInput mid-registration addEventListener failure rolls back listeners and throws typed cause', () => {
  const cause = new Error('canvas pointermove listener rejected');
  let added = 0;
  let windowAdds = 0;
  const canvas = createMinimalCanvas();
  const baseAdd = canvas.addEventListener.bind(canvas);
  canvas.addEventListener = (type, fn) => {
    added += 1;
    if (added === 2) throw cause;
    baseAdd(type, fn);
  };
  const host = createBrowserHost({
    document: createMinimalDocument(canvas),
    window: {
      addEventListener() {
        windowAdds += 1;
      },
      removeEventListener() {},
    },
  });
  assert.throws(
    () => host.onInput(() => {}),
    (err) => err instanceof Error
      && err.code === 'BROWSER_HOST_INPUT_SUBSCRIBE_FAILED'
      && err.cause === cause,
  );
  assert.equal(canvas.listenerCount(), 0, 'already-attached canvas listeners are removed on failure');
  assert.equal(windowAdds, 0, 'window listeners are not attached after canvas failure');
});
