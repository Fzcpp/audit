import test from 'node:test';
import assert from 'node:assert/strict';

import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createFakeHostCanvasFactory, createVirtualCanvasElement } from './helpers.mjs';

// Unified WebGL2 routing (Phase D hard cut): every getContext('webgl2') —
// connected or detached — binds the single shared main context. Detached
// probe canvases no longer mint an isolated second context, and the backend
// never consults a getIsolatedWebGL2 provider. The fakes model native GL so
// context loss stays observable.

function makeFakeGl(canvas, label) {
  const gl = {
    label,
    canvas,
    _lost: false,
    getExtension(name) {
      if (name !== 'WEBGL_lose_context') return null;
      return {
        loseContext() { gl._lost = true; },
        restoreContext() { gl._lost = false; },
      };
    },
    isContextLost() { return gl._lost; },
  };
  return gl;
}

function makeNativeCanvas(label) {
  const canvas = {
    label,
    width: 300,
    height: 150,
    _gl: null,
    getContext(kind) {
      if (kind !== 'webgl2') return null;
      if (!this._gl) this._gl = makeFakeGl(this, label);
      return this._gl;
    },
  };
  return canvas;
}

function probeLoseContext(gl) {
  gl.getExtension('WEBGL_lose_context')?.loseContext();
}

test('M988 detached probe binds the single shared context and the isolated provider is never consulted', () => {
  const screenCanvas = makeNativeCanvas('screen-native');
  const screenGl = screenCanvas.getContext('webgl2');
  let sharedCalls = 0;
  let isolatedCalls = 0;
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => { sharedCalls += 1; return screenGl; },
    getIsolatedWebGL2: () => {
      isolatedCalls += 1;
      return makeNativeCanvas('iso').getContext('webgl2');
    },
  });

  const stage = createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'probe', width: 300, height: 150 });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  const stageGl = backend.getContext(stage, 'webgl2');
  assert.equal(stageGl, screenGl, 'connected stage canvas binds the shared screen GL');
  const probeGl = backend.getContext(probe, 'webgl2');
  assert.equal(probeGl, screenGl, 'detached probe binds the same shared GL');
  assert.equal(isolatedCalls, 0, 'isolated provider never called');
  assert.equal(sharedCalls, 2, 'shared getter consulted once per element acquisition');

  const stats = backend.getStats();
  assert.equal(stats.webgl2Passthroughs, 2);
  assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated-context counter removed');
  assert.equal(backend.getContext(probe, 'webgl2'), screenGl, 'same-element lookup stays cached');
  assert.equal(backend.getContext(stage, 'webgl2'), screenGl);
  assert.equal(backend.getContext(probe, '2d'), null, 'webgl2-bound probe rejects 2d');
});

test('M988 attached and detached canvases share the same cached context', () => {
  const screenCanvas = makeNativeCanvas('screen-native-2');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
  });
  const stage = createVirtualCanvasElement({ id: 'stage2' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'probe2' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  assert.equal(backend.getContext(stage, 'webgl2'), screenGl);
  assert.equal(backend.getContext(stage, 'webgl2'), screenGl, 'primary stays stable');
  const p1 = backend.getContext(probe, 'webgl2');
  const p2 = backend.getContext(probe, 'webgl2');
  assert.equal(p1, screenGl);
  assert.equal(p2, screenGl, 'same element returns the cached shared context');
  assert.equal(backend.getContext(probe, '2d'), null, 'webgl2-bound probe rejects 2d');
});

test('M988 screenCanvas designation does not divert detached probes to a second context', () => {
  const screenCanvas = makeNativeCanvas('designated-screen');
  const screenGl = screenCanvas.getContext('webgl2');
  let isolatedCalls = 0;
  const backend = createCanvasBackend({
    screenCanvas,
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: () => {
      isolatedCalls += 1;
      return makeNativeCanvas('iso-designated').getContext('webgl2');
    },
  });
  const stage = createVirtualCanvasElement({ id: 'dstage' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'dprobe' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  const probeGl = backend.getContext(probe, 'webgl2');
  assert.equal(probeGl, screenGl, 'detached probe binds the shared GL even with a designated screenCanvas');
  assert.equal(backend.getContext(screenCanvas, 'webgl2'), screenGl, 'designated element binds shared GL');
  assert.equal(isolatedCalls, 0, 'isolated provider never called');
  assert.equal(stage.isConnected, true);
});

test('M988 a lost cached context is dropped and re-acquired from the shared getter', () => {
  const screenCanvas = makeNativeCanvas('screen-native-3');
  const firstGl = screenCanvas.getContext('webgl2');
  const freshCanvas = makeNativeCanvas('screen-native-3-fresh');
  const freshGl = freshCanvas.getContext('webgl2');
  let current = firstGl;
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => current,
  });
  const probe = createVirtualCanvasElement({ id: 'lostprobe' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  const first = backend.getContext(probe, 'webgl2');
  assert.equal(first, firstGl);
  probeLoseContext(first);
  assert.equal(first.isContextLost(), true);

  current = freshGl;
  const second = backend.getContext(probe, 'webgl2');
  assert.equal(second, freshGl, 'recovery returns the freshly vended live context');
  assert.notEqual(second, first, 'lost cached context is replaced, not reused');
  assert.equal(second.isContextLost(), false);
  assert.equal(backend.getStats().webgl2Recoveries >= 1, true, 'recovery is observable in stats');
  // Stable again after recovery.
  assert.equal(backend.getContext(probe, 'webgl2'), second);
});

test('M988 a shared getter handing back a lost context is never bound as primary', () => {
  const deadCanvas = makeNativeCanvas('dead-screen');
  const deadGl = deadCanvas.getContext('webgl2');
  probeLoseContext(deadGl);
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => deadGl,
  });
  const stage = createVirtualCanvasElement({ id: 'deadstage' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const gl = backend.getContext(stage, 'webgl2');
  assert.equal(gl, null, 'lost shared context must not be handed to the game');
  assert.equal(backend.getStats().webgl2Passthroughs, 0);
});

test('M988 detached probe does not mint a host-backing context (no provider fallback)', () => {
  const screenCanvas = makeNativeCanvas('screen-native-4');
  const screenGl = screenCanvas.getContext('webgl2');
  const factory = createFakeHostCanvasFactory({
    canvasOptions: {
      webgl2Context: null,
    },
  });
  const backend = createCanvasBackend({
    createHostCanvas: (w, h, el) => {
      const canvas = factory(w, h, el);
      const label = `backing:${el && el.id}`;
      canvas.getContext = (kind) => {
        if (kind !== 'webgl2') return null;
        if (!canvas._gl) canvas._gl = makeFakeGl(canvas, label);
        return canvas._gl;
      };
      return canvas;
    },
    getWebGL2: () => screenGl,
  });
  const stage = createVirtualCanvasElement({ id: 'fstage' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'fprobe' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  assert.equal(backend.getContext(stage, 'webgl2'), screenGl);
  const probeGl = backend.getContext(probe, 'webgl2');
  assert.equal(probeGl, screenGl, 'probe binds the shared context; no host-backing context is minted');
  assert.equal(factory.created.filter((c) => c && c._gl).length, 0, 'no host backing canvas created for GL');
  const stats = backend.getStats();
  assert.equal(stats.webgl2Passthroughs, 2);
  assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated-context counter removed');
});
