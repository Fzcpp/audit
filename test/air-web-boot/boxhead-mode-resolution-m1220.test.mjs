import test from 'node:test';
import assert from 'node:assert/strict';


import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';
import {
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from '../air-canvas-host/helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

// M1220: boxhead (real-Chrome M1214) ends at mode="canvas2d" +
// sharedGlFrames=0 with a black 3D stage, while metro-dash / random-dice /
// clash-royale resolve "webgl2-3d" in the same runner. Boxhead creates its
// renderer canvas in JS (verified in games/boxhead/site/demo/game-demo.js):
//   renderer = new WebGLRenderer({ canvas: document.createElement("canvas"), ... })
//   renderer.domElement.id = "stage"; document.body.prepend(renderer.domElement)
// and it also vends many detached 2d texture canvases (canvasTexture(),
// blood textures) BEFORE any mode resolution, so contextsCreated > 0 /
// 2d records exist even though the game is WebGL2-primary. Clash shares the
// "canvas2d + black 3D" symptom (M1219); random-dice additionally runs a
// detached probeSoftwareRenderer() canvas whose loseContext() must never
// kill the screen context (M988).
//
// Three defects pinned here (each RED on unmodified code):
//  A. A connected main game canvas that requests webgl2 FIRST (no prior 2d
//     context on that element) must bind the SHARED passthrough context
//     (webgl2Passthroughs > 0), even when detached 2d texture canvases were
//     created earlier. Previously hasLiveWebGL2Binding()/first-binding
//     fallback could misroute it isolated when earlier records existed in
//     odd states, and detectCanvasMode only trusted webgl2Passthroughs.
//  B. Transient first-attempt WebGL2 acquisition failure must NOT poison
//     the page forever: canvas-backend rec.webgl2Attempted latch and
//     boot getSharedGL sharedGlState.error latch both made one transient
//     throw/null permanent (Three's default-attr retry then also failed).
//  C. Boot auto mode must surface a live isolated WebGL2 binding on the
//     connected main canvas as webgl2-3d presentation (sharedGlFrames
//     advance) instead of staying canvas2d forever, while a pure 2d game
//     stays canvas2d with sharedGlFrames === 0.

function makeGl(canvas, label) {
  const gl = createMockGL2({});
  gl.canvas = canvas || null;
  gl.label = label;
  gl._lost = false;
  gl.isContextLost = () => gl._lost;
  gl.getExtension = (name) => (name === 'WEBGL_lose_context'
    ? { loseContext() { gl._lost = true; }, restoreContext() { gl._lost = false; } }
    : null);
  return gl;
}

function connected(el) {
  Object.defineProperty(el, 'isConnected', { value: true, configurable: true });
  return el;
}

function detached(el) {
  Object.defineProperty(el, 'isConnected', { value: false, configurable: true });
  return el;
}

// ---------------------------------------------------------------- defect A
test('M1220 A: connected main canvas binds shared GL after detached 2d texture canvases (designated screen canvas present)', () => {
  const screenCanvas = { tagName: 'CANVAS', width: 1000, height: 750 };
  const sharedGl = makeGl(screenCanvas, 'shared');
  let sharedCalls = 0;
  const backend = createCanvasBackend({
    // The runner's browser host designates its native #air-canvas as the
    // screen canvas; the virtual game canvas must still bind the shared
    // GL when it is the connected main canvas (designation exists to keep
    // DETACHED probes off the screen GL, not to isolate the main stage).
    screenCanvas,
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => { sharedCalls += 1; return sharedGl; },
    getIsolatedWebGL2: (element) => makeGl(element, `iso:${element.id || 'anon'}`),
  });

  // Boxhead shape: detached 2d texture canvases are created first
  // (canvasTexture() at module scope of the demo bundle).
  for (let i = 0; i < 3; i += 1) {
    const tex = detached(createVirtualCanvasElement({ width: 128, height: 128 }));
    const ctx = backend.getContext(tex, '2d');
    assert.ok(ctx, `texture canvas ${i} got a 2d context`);
  }

  // Then the renderer canvas: created detached, id assigned, prepended to
  // body (connected at getContext time), sized 1000x750 letterbox.
  const stage = connected(createVirtualCanvasElement({ id: 'stage', width: 1000, height: 750 }));
  const gl = backend.getContext(stage, 'webgl2', { antialias: true, powerPreference: 'high-performance' });
  assert.equal(gl, sharedGl, 'main connected WebGL canvas must bind the SHARED context');
  assert.equal(sharedCalls, 1);
  const stats = backend.getStats();
  assert.equal(stats.webgl2Passthroughs, 1, 'passthrough counter engages webgl2-3d detection');
  assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated-context counter removed');
  // Type exclusivity: the stage can no longer take a 2d context.
  assert.equal(backend.getContext(stage, '2d'), null);
});

test('M1220 A2: detached probe canvas binds the same shared GL; the isolated provider is never called', () => {
  const screenCanvas = { tagName: 'CANVAS', width: 800, height: 600 };
  const sharedGl = makeGl(screenCanvas, 'shared');
  const isolated = [];
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => sharedGl,
    getIsolatedWebGL2: (element) => {
      const gl = makeGl(element, `iso:${element.id || 'probe'}`);
      isolated.push(gl);
      return gl;
    },
  });
  const stage = connected(createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 }));
  assert.equal(backend.getContext(stage, 'webgl2'), sharedGl);

  // Unified routing: a detached probe canvas binds the single shared context;
  // the retired isolated provider is never consulted.
  const probe = detached(createVirtualCanvasElement({ width: 300, height: 150 }));
  const probeGl = backend.getContext(probe, 'webgl2');
  assert.ok(probeGl);
  assert.equal(probeGl, sharedGl, 'detached probe receives the single shared GL');
  assert.equal(isolated.length, 0, 'isolated provider never called');

  const stats = backend.getStats();
  assert.equal(stats.webgl2Passthroughs, 2);
  assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated-context counter removed');
});

// ---------------------------------------------------------------- defect B
test('M1220 B1: canvas-backend retries a transient null WebGL2 acquisition', () => {
  const screenCanvas = { tagName: 'CANVAS', width: 800, height: 600 };
  const sharedGl = makeGl(screenCanvas, 'shared');
  let calls = 0;
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => { calls += 1; return calls === 1 ? null : sharedGl; },
  });
  const stage = connected(createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 }));
  assert.equal(backend.getContext(stage, 'webgl2'), null, 'first (transient) attempt returns null');
  assert.equal(backend.getContext(stage, 'webgl2'), sharedGl, 'retry must re-acquire, not replay the cached null');
  assert.equal(calls, 2, 'getter consulted again on retry');
  assert.equal(backend.getContext(stage, 'webgl2'), sharedGl, 'successful binding is cached');
  assert.equal(calls, 2, 'no further getter calls once bound');
  assert.equal(backend.getStats().webgl2Passthroughs, 1);
});

test('M1220 B2: canvas-backend retries after the WebGL2 getter throws once', () => {
  const screenCanvas = { tagName: 'CANVAS', width: 800, height: 600 };
  const sharedGl = makeGl(screenCanvas, 'shared');
  let calls = 0;
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => {
      calls += 1;
      if (calls === 1) throw new Error('transient context failure');
      return sharedGl;
    },
  });
  const stage = connected(createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 }));
  assert.throws(
    () => backend.getContext(stage, 'webgl2'),
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.WEBGL2_UNAVAILABLE
      && err.kind === 'webgl2'
      && err.cause instanceof Error
      && err.cause.message === 'transient context failure',
  );
  assert.equal(calls, 1);
  assert.equal(backend.getContext(stage, 'webgl2'), sharedGl, 'post-throw retry recovers');
  assert.equal(calls, 2);
});

test('M1220 B3: boot getSharedGL recovers after a transient host failure', async () => {
  const envBundle = createFakeEnv();
  const gl = envBundle.gl;
  gl.canvas = envBundle.screenCanvas;
  let hostCalls = 0;
  const fake = createFakeHost({ gl });
  const throwingHost = {
    ...fake.host,
    getWebGL2Context() {
      hostCalls += 1;
      if (hostCalls === 1) throw new Error('transient host GL failure');
      return gl;
    },
  };
  const html = '<html><body><p>hi</p><script>setup</script></body></html>';
  const evaluator = createRecordingEvaluator({ run() {} });
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: throwingHost,
    baseUrl: undefined,
    options: {
      html,
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    assert.throws(() => boot.getSharedWebGLContext(), /transient host GL failure/);
    const gl2 = boot.getSharedWebGLContext();
    assert.equal(gl2, gl, 'second getSharedWebGLContext call retries and succeeds');
    assert.equal(hostCalls, 2, 'host getter consulted again after the transient failure');
    assert.equal(boot.getSharedWebGLContext(), gl, 'success is cached thereafter');
    assert.equal(hostCalls, 2);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------- defect C
test('M1220 C: boot auto mode flips to webgl2-3d when the connected main canvas holds a live WebGL2 binding', async () => {
  const envBundle = createFakeEnv();
  const gl = envBundle.gl;
  gl.canvas = envBundle.screenCanvas;
  const html = '<html><body><div id="menu"></div><script>setup</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      // Boxhead texture prelude: detached 2d canvases first.
      for (let i = 0; i < 2; i += 1) {
        const tex = doc.createElement('canvas');
        tex.width = 128;
        tex.height = 128;
        tex.getContext('2d');
      }
      // Renderer canvas created in JS and prepended to body => connected.
      const stage = doc.createElement('canvas');
      stage.id = 'stage';
      stage.width = 1000;
      stage.height = 750;
      doc.body.prepend(stage);
      const rendererGl = stage.getContext('webgl2', { antialias: true });
      record.win.__stageGl = rendererGl;
      record.win.__stage = stage;
      record.win.__loop = () => {
        record.win.requestAnimationFrame(record.win.__loop);
      };
      record.win.requestAnimationFrame(record.win.__loop);
    },
  });
  // Force the designated-screen-canvas runner shape so the game canvas is
  // vended an ISOLATED context (the only WebGL2 binding in the page):
  // boot must still detect webgl2-3d from that live binding on the
  // connected main canvas and present shared-GL frames, instead of
  // resolving canvas2d and leaving the 3D stage black (M1214).
  const designatedScreen = { tagName: 'CANVAS', width: 1000, height: 900 };
  const presenterStub = createStubPresenterFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: createStubAssemblyFactory({}),
        createPresenter: presenterStub,
        createCanvasBackend: (opts) => createCanvasBackend({
          ...opts,
          screenCanvas: designatedScreen,
          getIsolatedWebGL2: (element) => {
            const iso = createMockGL2({});
            iso.canvas = element;
            iso._lost = false;
            iso.isContextLost = () => iso._lost;
            iso.getExtension = () => null;
            iso.flush = () => {};
            return iso;
          },
        }),
      },
    },
  });
  try {
    await boot.init();
    // At init the page has no <canvas> in the static HTML and no script
    // canvas yet at detection time if scripts ran lazily; after the first
    // frame drains the game callback the stage exists and is connected.
    boot.render(16);
    assert.equal(boot.mode, 'webgl2', 'connected main canvas with a live WebGL2 binding resolves webgl2-3d');
    assert.equal(presenterStub.instances.length, 0, 'no canvas2d presenter is built for a WebGL2 game');
    const frames = boot.getDiagnostics().frames;
    assert.ok(frames.sharedGlFrames >= 1, `sharedGlFrames advances (${frames.sharedGlFrames})`);
    assert.equal(frames.uploadedFrames, 0);
    const stats = boot.canvasBackend.getStats();
    assert.ok(stats.webgl2Passthroughs >= 1, 'the shared WebGL2 context was vended to the game canvas');
    assert.equal('webgl2IsolatedContexts' in stats, false, 'isolated-context counter removed');
  } finally {
    boot.dispose();
  }
});

test('M1220 C-control: pure canvas2d game presents through the unified pipeline with sharedGlFrames counted', async () => {
  const envBundle = createFakeEnv();
  const html = '<html><body><canvas id="stage" width="640" height="360"></canvas><script>setup2d</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('stage');
      record.win.__ctx = canvas.getContext('2d');
      record.win.__glRejected = canvas.getContext('webgl2');
      record.win.__loop = () => {
        record.win.__ctx.fillRect(0, 0, 10, 10);
        record.win.requestAnimationFrame(record.win.__loop);
      };
      record.win.requestAnimationFrame(record.win.__loop);
    },
  });
  const presenterStub = createStubPresenterFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory({}), createPresenter: presenterStub },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2', 'fruit-ninja shape stays canvas2d');
    assert.equal(boot.window.__glRejected, null, 'a 2d-bound canvas rejects webgl2 (no forced 3D)');
    boot.render(16);
    boot.render(32);
    assert.equal(boot.mode, 'webgl2');
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 2, 'every rendered unified frame lands on the shared WebGL2 context');
    assert.ok(presenterStub.instances.length >= 1, 'canvas2d presenter engaged');
    const stats = boot.canvasBackend.getStats();
    assert.equal(stats.webgl2Passthroughs, 0);
  } finally {
    boot.dispose();
  }
});

test('M1220 C2: isolated binding on a DETACHED canvas alone does not flip a canvas2d page to webgl2-3d', async () => {
  const envBundle = createFakeEnv();
  const html = '<html><body><canvas id="stage" width="640" height="360"></canvas><script>setup</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      record.win.__ctx = doc.getElementById('stage').getContext('2d');
      // Detached probe only — must not promote the page to webgl2-3d.
      const probe = doc.createElement('canvas');
      probe.width = 64;
      probe.height = 64;
      record.win.__probeGl = probe.getContext('webgl2');
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory({}), createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    assert.ok(boot.window.__probeGl, 'detached probe still receives its isolated context');
    assert.equal(boot.mode, 'webgl2', 'probe-only WebGL2 must not flip a 2d game to webgl2-3d');
    assert.equal(boot.getDiagnostics().frames.sharedGlFrames, 0);
  } finally {
    boot.dispose();
  }
});
