import test from 'node:test';
import assert from 'node:assert/strict';

import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createFakeHostCanvasFactory, createVirtualCanvasElement } from './helpers.mjs';

// M988: a throwaway probe canvas (random-dice probeSoftwareRenderer) calls
// WEBGL_lose_context.loseContext() on its own context. That must never lose
// the shared AIR screen context. These fakes model the native semantics:
// every native canvas owns exactly one context object whose lost flag is
// flipped only by that context's own loseContext().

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

test('M988 detached probe loseContext leaves the connected screen context intact', () => {
  const screenCanvas = makeNativeCanvas('screen-native');
  const screenGl = screenCanvas.getContext('webgl2');
  let sharedCalls = 0;
  const isolatedCalls = [];
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => { sharedCalls += 1; return screenGl; },
    getIsolatedWebGL2: (element) => {
      const native = makeNativeCanvas(`probe:${element.id || 'anon'}`);
      isolatedCalls.push(native);
      return native.getContext('webgl2');
    },
  });

  const stage = createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'probe', width: 300, height: 150 });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  const stageGl = backend.getContext(stage, 'webgl2');
  assert.equal(stageGl, screenGl, 'connected stage canvas binds the shared screen GL');

  const probeGl = backend.getContext(probe, 'webgl2');
  assert.ok(probeGl, 'probe receives a context');
  assert.notEqual(probeGl, screenGl, 'detached probe must not receive the shared screen GL');
  assert.equal(sharedCalls, 1, 'shared getter consulted only for the primary canvas');
  assert.equal(isolatedCalls.length, 1, 'probe context came from the isolated provider');

  probeLoseContext(probeGl);
  assert.equal(probeGl.isContextLost(), true, 'probe context is the lost one');
  assert.equal(screenGl.isContextLost(), false, 'screen context survives probe loseContext');
  assert.equal(stageGl.isContextLost(), false);

  const stats = backend.getStats();
  assert.equal(stats.webgl2Passthroughs, 1);
  assert.equal(stats.webgl2IsolatedContexts, 1);
  assert.equal(isolatedCalls.length, 1, 'same-element getContext stays cached while healthy');

  // Same probe element after loss: the cached lost context is dropped and
  // a fresh isolated context minted (recovery); the screen stays intact.
  const recovered = backend.getContext(probe, 'webgl2');
  assert.notEqual(recovered, probeGl, 'lost cached context is replaced, not reused');
  assert.equal(recovered.isContextLost(), false);
  assert.equal(screenGl.isContextLost(), false, 'screen survives probe recovery');
  assert.equal(backend.getContext(probe, 'webgl2'), recovered, 'recovered context is cached');
});

test('M988 same canvas getContext returns the same gl for primary and isolated canvases', () => {
  const screenCanvas = makeNativeCanvas('screen-native-2');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'),
  });
  const stage = createVirtualCanvasElement({ id: 'stage2' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'probe2' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  assert.equal(backend.getContext(stage, 'webgl2'), screenGl);
  assert.equal(backend.getContext(stage, 'webgl2'), screenGl, 'primary stays stable');
  const p1 = backend.getContext(probe, 'webgl2');
  const p2 = backend.getContext(probe, 'webgl2');
  assert.ok(p1);
  assert.equal(p1, p2, 'isolated context is cached per element');
  assert.notEqual(p1, screenGl);
  // Type exclusivity still respected in both modes.
  assert.equal(backend.getContext(probe, '2d'), null, 'webgl2-bound probe rejects 2d');
});

test('M988 designated screenCanvas maps only that element to the shared GL', () => {
  const screenCanvas = makeNativeCanvas('designated-screen');
  const screenGl = screenCanvas.getContext('webgl2');
  const backend = createCanvasBackend({
    screenCanvas,
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: (element) => makeNativeCanvas(`iso:${element.id}`).getContext('webgl2'),
  });
  const stage = createVirtualCanvasElement({ id: 'dstage' });
  Object.defineProperty(stage, 'isConnected', { value: true, configurable: true });
  const probe = createVirtualCanvasElement({ id: 'dprobe' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  // The virtual stage element is not the designated native screen canvas:
  // only the designated element itself may take the shared GL, so both
  // virtual elements route isolated here. The designated element maps.
  const probeGl = backend.getContext(probe, 'webgl2');
  assert.notEqual(probeGl, screenGl);
  assert.equal(backend.getContext(screenCanvas, 'webgl2'), screenGl, 'designated element binds shared GL');
  probeLoseContext(probeGl);
  assert.equal(screenGl.isContextLost(), false, 'screen survives designated-mode probe loss');
  assert.equal(stage.isConnected, true);
});

test('M988 lost cached isolated context recovers cleanly on next getContext', () => {
  const screenCanvas = makeNativeCanvas('screen-native-3');
  const screenGl = screenCanvas.getContext('webgl2');
  let mint = 0;
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => screenGl,
    getIsolatedWebGL2: () => {
      mint += 1;
      return makeNativeCanvas(`probe-${mint}`).getContext('webgl2');
    },
  });
  const probe = createVirtualCanvasElement({ id: 'lostprobe' });
  Object.defineProperty(probe, 'isConnected', { value: false, configurable: true });

  const first = backend.getContext(probe, 'webgl2');
  assert.ok(first);
  probeLoseContext(first);
  assert.equal(first.isContextLost(), true);

  const second = backend.getContext(probe, 'webgl2');
  assert.ok(second, 'recovery returns a live context');
  assert.notEqual(second, first, 'lost cached context is replaced, not reused');
  assert.equal(second.isContextLost(), false);
  assert.equal(screenGl.isContextLost(), false, 'screen untouched by probe recovery');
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

test('M988 isolated fallback mints on the element host backing when no provider is injected', () => {
  const screenCanvas = makeNativeCanvas('screen-native-4');
  const screenGl = screenCanvas.getContext('webgl2');
  const factory = createFakeHostCanvasFactory({
    canvasOptions: {
      webgl2Context: null,
    },
  });
  // The shared fake factory mint backs each element with a fresh canvas;
  // patch its created canvases to vend webgl2 so the fallback path is real.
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
  assert.ok(probeGl, 'fallback isolated context minted on host backing');
  assert.notEqual(probeGl, screenGl);
  probeLoseContext(probeGl);
  assert.equal(screenGl.isContextLost(), false, 'screen survives fallback-isolated probe loss');
  const recovered = backend.getContext(probe, 'webgl2');
  assert.notEqual(recovered, probeGl, 'lost fallback context is replaced on next getContext');
  assert.equal(recovered.isContextLost(), false);
  assert.equal(screenGl.isContextLost(), false, 'screen survives fallback recovery');
});
