// M1338: boxhead creates its WebGL2 renderer canvas detached
// (`new WebGLRenderer({ canvas: document.createElement('canvas') })`) and
// prepends it to the body afterwards. The detached getContext('webgl2')
// MUST stay isolated (M988/M1220 probe safety); once the element connects,
// the isolated context's host native canvas must still reach the screen.
//
// Before the fix: hasConnectedWebGL2Binding() promoted the isolated binding
// to webgl2-3d shared passthrough, where boot never calls upload/present
// (presentCalls=0, uploadCalls=0) and the game's isolated native canvas
// was never composited -> black stage behind the HUD.
//
// These tests drive the real createAirGameBoot pipeline with a host-canvas
// factory that mints isolated native canvases exactly like the browser host
// fallback, and assert observable upload/present calls (shared GL
// texSubImage2D from the isolated native canvas, layout-rect quad viewport,
// split draw order prefix bg -> presented texture -> HUD suffix) plus the
// probe-canvas safety invariants.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { collectRootNodeIds } from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';
import { createFakeHostCanvas } from '../air-canvas-host/helpers.mjs';

const VIEWPORT = { width: 1000, height: 900, dpr: 1 };
const LETTERBOX = { x: 0, y: 75, w: 1000, h: 750 };

function attachMockWebGL2(canvas) {
  let gl = null;
  const baseGetContext = canvas.getContext.bind(canvas);
  canvas.getContext = (kind, attrs) => {
    if (kind !== 'webgl2') return baseGetContext(kind, attrs);
    if (!gl) {
      gl = createMockGL2({});
      gl.canvas = canvas;
      gl._lost = false;
      gl.isContextLost = () => gl._lost;
      gl.getExtension = (name) => (name === 'WEBGL_lose_context'
        ? { loseContext() { gl._lost = true; }, restoreContext() { gl._lost = false; } }
        : null);
      gl.flush = () => {};
    }
    return gl;
  };
  return canvas;
}

// Host canvas factory mirroring the browser-host fallback path: the backend
// mints a detached native canvas for each virtual canvas backing; webgl2
// requests on it return a fresh mock context whose `.canvas` is that native
// canvas (never the shared screen GL).
function createIsolatedHostCanvasFactory() {
  return (w, h) => attachMockWebGL2(createFakeHostCanvas(w, h));
}

function boxheadHtml() {
  return '<html><head><style>html,body{margin:0;padding:0;width:100%;height:100%;background:#07080a;overflow:hidden}</style></head>'
    + '<body><div id="hud" style="position:fixed;top:20px;left:20px;width:200px;height:30px;background:#ff0000"></div>'
    + '<script>setup</script></body></html>';
}

// Real-assembly-shaped stub whose renderer emits the boxhead paint shape
// [html bg][body bg][HUD] so boot's present split draws root backgrounds
// first, presents the game texture at the split point, then draws HUD on top.
function createBoxSplitAssemblyFactory(events, layoutBoxes) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const root = doc.documentElement;
    const renderer = {
      beginFrame() {
        events.push('begin');
        return renderer;
      },
      drawPlan(plan) {
        const items = plan && Array.isArray(plan.items) ? plan.items : [];
        events.push(`draw:${items.map((it) => it.label || it.role || 'item').join(',')}`);
        return { drawCalls: 1, instanceCount: items.length };
      },
      endFrame() {
        events.push('end');
      },
      dispose() {},
    };
    const layoutEngine = {
      layoutTree() {
        const nodes = new Map();
        nodes.set(doc.documentElement, { x: 0, y: 0, w: VIEWPORT.width, h: VIEWPORT.height });
        nodes.set(doc.body, { x: 0, y: 0, w: VIEWPORT.width, h: VIEWPORT.height });
        for (const [id, box] of Object.entries(layoutBoxes)) {
          const el = doc.getElementById(id);
          if (el) nodes.set(el, box);
        }
        return { nodes, source: 'stub', stats: {} };
      },
    };
    const handle = {
      version: 'stub-assembly/1',
      doc,
      root,
      renderer,
      layoutEngine,
      renderFrame(ts) {
        layoutEngine.layoutTree(root, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.beginFrame({ timestamp: ts, viewport: { ...VIEWPORT } });
        const rootIds = [...collectRootNodeIds(doc)];
        const items = [
          { nodeId: rootIds[0], role: 'background', label: 'html-bg', rect: [0, 0, VIEWPORT.width, VIEWPORT.height], color: [7 / 255, 8 / 255, 10 / 255, 1] },
          { nodeId: rootIds[1], role: 'background', label: 'body-bg', rect: [0, 0, VIEWPORT.width, VIEWPORT.height], color: [7 / 255, 8 / 255, 10 / 255, 1] },
          { nodeId: 9001, role: 'glyph', label: 'hud', rect: [10, 20, 200, 30], color: [1, 1, 1, 1] },
        ];
        const buf = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
        for (let i = 0; i < items.length; i += 1) {
          buf[i * INSTANCE_STRIDE_FLOATS + 0] = items[i].rect[0];
          buf[i * INSTANCE_STRIDE_FLOATS + 1] = items[i].rect[1];
          buf[i * INSTANCE_STRIDE_FLOATS + 2] = items[i].rect[2];
          buf[i * INSTANCE_STRIDE_FLOATS + 3] = items[i].rect[3];
          buf[i * INSTANCE_STRIDE_FLOATS + 19] = 1;
        }
        const plan = { items, instances: buf, count: items.length, instanceCount: items.length, itemCount: items.length, meta: items };
        const packed = { buffer: buf, instanceCount: items.length, strideFloats: INSTANCE_STRIDE_FLOATS, meta: items };
        renderer.drawPlan(plan, packed, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: items.length, drawCalls: 1 };
      },
      getStats() { return { renders: 1, stub: true }; },
      diagnostics() { return { engine: 'stub' }; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function makeSharedGlEnv(dpr = VIEWPORT.dpr) {
  const envBundle = createFakeEnv({ width: VIEWPORT.width, height: VIEWPORT.height, dpr });
  const gl = envBundle.gl;
  gl.canvas = envBundle.screenCanvas;
  gl._lost = false;
  gl.isContextLost = () => gl._lost;
  gl.getExtension = (name) => (name === 'WEBGL_lose_context'
    ? { loseContext() { gl._lost = true; }, restoreContext() { gl._lost = false; } }
    : null);
  return envBundle;
}

function boxheadEvaluator({ events, withProbe = false }) {
  return createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      // Boxhead prelude: detached 2d texture canvases.
      for (let i = 0; i < 2; i += 1) {
        const tex = doc.createElement('canvas');
        tex.width = 128;
        tex.height = 128;
        tex.getContext('2d');
      }
      // Renderer canvas created DETACHED and given webgl2 if possible.
      const stage = doc.createElement('canvas');
      stage.id = 'stage';
      record.win.__connectedAtGetContext = stage.isConnected === true;
      const isoGl = stage.getContext('webgl2', { antialias: true, powerPreference: 'high-performance' });
      stage.width = 1000;
      stage.height = 750;
      doc.body.prepend(stage);
      record.win.__stage = stage;
      record.win.__isoGl = isoGl;
      record.win.__gameFrames = 0;
      let probeGl = null;
      if (withProbe) {
        // random-dice-shaped throwaway probe: detached forever, loseContext().
        const probe = doc.createElement('canvas');
        probe.width = 64;
        probe.height = 32;
        probeGl = probe.getContext('webgl2');
        probeGl.getExtension('WEBGL_lose_context').loseContext();
        record.win.__probe = probe;
        record.win.__probeGl = probeGl;
      }
      const loop = () => {
        record.win.__gameFrames += 1;
        events.push(`game:${record.win.__gameFrames}`);
        isoGl.viewport(0, 0, stage.width, stage.height);
        record.win.requestAnimationFrame(loop);
      };
      record.win.requestAnimationFrame(loop);
    },
  });
}

test('M1338: detached-at-getContext isolated WebGL2 canvas is uploaded/presented each frame after connect, below HUD suffix, at layout rect', async () => {
  const envBundle = makeSharedGlEnv();
  const sharedGl = envBundle.gl;
  const events = [];
  const origDrawArrays = sharedGl.drawArrays.bind(sharedGl);
  sharedGl.drawArrays = (...args) => {
    events.push('gl:drawArrays');
    return origDrawArrays(...args);
  };
  const evaluator = boxheadEvaluator({ events });
  const hostCanvasFactory = createIsolatedHostCanvasFactory();
  const assembly = createBoxSplitAssemblyFactory(events, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: boxheadHtml(),
      viewport: { ...VIEWPORT },
      evaluator: evaluator.evaluate,
      createHostCanvas: hostCanvasFactory,
      deps: { createAssembly: assembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.window.__connectedAtGetContext, false, 'precondition: getContext ran while the canvas was detached');
    assert.equal(boot.window.__isoGl === sharedGl, false, 'precondition: detached acquisition produced an isolated GL, never the shared GL');
    const stage = boot.window.__stage;
    const nativeStage = boot.canvasBackend.getHostCanvas(stage);
    assert.ok(nativeStage && nativeStage !== stage, 'isolated record exposes its detached host native canvas');
    assert.equal(nativeStage, boot.window.__isoGl.canvas, 'isolated gl.canvas is the host native canvas');
    assert.equal(nativeStage.width, 1000, 'virtual canvas width write resized the isolated native backing (no first-frame clear)');
    assert.equal(nativeStage.height, 750);
    const stats = boot.canvasBackend.getStats();
    assert.equal(stats.webgl2Passthroughs, 0, 'no shared passthrough binding was created');
    assert.equal(stats.webgl2IsolatedContexts, 1, 'stage got an isolated context');

    assert.equal(boot.mode, 'canvas2d', 'isolated binding uses the canvas presenter pipeline');
    assert.ok(boot.presenter, 'presenter created for the isolated WebGL2 canvas');
    const uploadsBefore = sharedGl.callsOf('texSubImage2D').length;
    assert.equal(uploadsBefore, 0, 'no texture uploaded before first frame');

    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(r1.mode, 'canvas2d');
    assert.equal(r1.uploaded, true, 'first frame uploaded the isolated canvas');
    const texUploads = sharedGl.callsOf('texSubImage2D');
    assert.ok(texUploads.length >= 1, 'shared GL received a texture upload');
    assert.ok(
      texUploads.some((args) => args[args.length - 1] === nativeStage),
      'texture upload source is the isolated record\'s native canvas',
    );
    // Presented as a textured quad at the canvas element's layout rect:
    // rect [0,75,1000,750] on a 900px surface -> GL viewport [0,75,1000,750].
    const viewportCalls = sharedGl.callsOf('viewport').map((args) => [...args]);
    assert.ok(
      viewportCalls.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 1000 && c[3] === 750),
      `presented quad landed at the layout letterbox rect (got ${JSON.stringify(viewportCalls)})`,
    );
    const prefixIdx = events.indexOf('draw:html-bg,body-bg');
    const drawIdx = events.indexOf('gl:drawArrays');
    const hudIdx = events.indexOf('draw:hud');
    const gameIdx = events.indexOf('game:1');
    assert.ok(gameIdx >= 0, 'game rAF ran');
    assert.ok(prefixIdx >= 0, 'root background prefix drew');
    assert.ok(drawIdx >= 0, 'presenter drew the uploaded texture quad');
    assert.ok(hudIdx >= 0, 'HUD suffix drew');
    assert.ok(gameIdx < drawIdx, 'game rendered before the presenter drew its isolated canvas');
    assert.ok(prefixIdx < drawIdx, 'opaque root background painted below the presented texture');
    assert.ok(drawIdx < hudIdx, 'AIR HUD suffix painted ON TOP of the presented 3D pixels');

    const diag1 = boot.getDiagnostics();
    assert.equal(diag1.mode, 'canvas2d');
    assert.equal(diag1.frames.uploadCalls, 1);
    assert.equal(diag1.frames.uploadedFrames, 1);
    assert.equal(diag1.frames.presentCalls, 1);
    assert.equal(diag1.frames.presentedFrames, 1);

    // Frame 2: the game drew into the isolated GL only (no 2d dirty ops) —
    // boot must still upload + present the new pixels, not keep frame 1's texture.
    events.length = 0;
    const uploadsFrame1 = sharedGl.callsOf('texSubImage2D').length;
    const r2 = boot.render(32);
    assert.equal(r2.rendered, true);
    assert.equal(r2.uploaded, true, 'second frame re-uploads the isolated canvas');
    assert.equal(boot.window.__gameFrames, 2);
    const texUploads2 = sharedGl.callsOf('texSubImage2D');
    assert.ok(
      texUploads2.length > uploadsFrame1 && texUploads2.some((args) => args[args.length - 1] === nativeStage),
      'second frame uploaded the isolated native canvas again',
    );
    const diag2 = boot.getDiagnostics();
    assert.equal(diag2.frames.uploadedFrames, 2);
    assert.equal(diag2.frames.presentedFrames, 2);
    assert.ok(events.indexOf('draw:hud') > events.indexOf('gl:drawArrays'), 'frame 2 HUD still above the presented texture');
  } finally {
    boot.dispose();
  }
});

test('M1338: isolated main canvas + never-connecting probe still presents main and probe loseContext never affects shared GL', async () => {
  const envBundle = makeSharedGlEnv();
  const sharedGl = envBundle.gl;
  const events = [];
  const evaluator = boxheadEvaluator({ events, withProbe: true });
  const hostCanvasFactory = createIsolatedHostCanvasFactory();
  const assembly = createBoxSplitAssemblyFactory(events, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: boxheadHtml(),
      viewport: { ...VIEWPORT },
      evaluator: evaluator.evaluate,
      createHostCanvas: hostCanvasFactory,
      deps: { createAssembly: assembly },
    },
  });
  try {
    await boot.init();
    const probeGl = boot.window.__probeGl;
    assert.ok(probeGl, 'probe received an isolated context');
    assert.notEqual(probeGl, sharedGl, 'probe never receives the shared GL');
    assert.equal(probeGl.isContextLost(), true, 'probe loseContext only kills the probe context');
    assert.equal(sharedGl.isContextLost(), false, 'shared screen GL survives probe loseContext');
    assert.equal(boot.canvasBackend.getStats().webgl2IsolatedContexts, 2, 'stage + probe both isolated');
    assert.equal(boot.canvasBackend.getStats().webgl2Passthroughs, 0);

    const r = boot.render(16);
    assert.equal(r.rendered, true);
    assert.equal(r.uploaded, true);
    const nativeStage = boot.canvasBackend.getHostCanvas(boot.window.__stage);
    const probeNative = boot.canvasBackend.getHostCanvas(boot.window.__probe);
    const texUploads = sharedGl.callsOf('texSubImage2D');
    assert.ok(texUploads.some((args) => args[args.length - 1] === nativeStage), 'main isolated canvas uploaded');
    assert.equal(
      texUploads.some((args) => args[args.length - 1] === probeNative),
      false,
      'never-connected probe canvas is never uploaded/presented',
    );
    assert.equal(sharedGl.isContextLost(), false, 'shared GL intact after rendering the main isolated canvas');
    assert.equal(boot.window.__isoGl.isContextLost(), false, 'main isolated GL intact');
    assert.equal(boot.window.__gameFrames, 1);
  } finally {
    boot.dispose();
  }
});

test('M1338: detached probe that NEVER connects stays isolated and presents nothing (no presenter/uploads)', async () => {
  const envBundle = makeSharedGlEnv();
  const sharedGl = envBundle.gl;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      const probe = doc.createElement('canvas');
      probe.width = 64;
      probe.height = 32;
      const probeGl = probe.getContext('webgl2');
      record.win.__probe = probe;
      record.win.__probeGl = probeGl;
      probeGl.getExtension('WEBGL_lose_context').loseContext();
    },
  });
  const hostCanvasFactory = createIsolatedHostCanvasFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div id="hud"></div><script>probe</script></body></html>',
      viewport: { ...VIEWPORT },
      evaluator: evaluator.evaluate,
      createHostCanvas: hostCanvasFactory,
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    const probeGl = boot.window.__probeGl;
    assert.ok(probeGl);
    assert.notEqual(probeGl, sharedGl, 'detached probe got isolated GL, not shared');
    assert.equal(probeGl.isContextLost(), true);
    assert.equal(sharedGl.isContextLost(), false, 'probe loseContext never kills the shared GL');
    assert.equal(boot.canvasBackend.getStats().webgl2IsolatedContexts, 1);
    assert.equal(boot.canvasBackend.getStats().webgl2Passthroughs, 0);
    assert.equal(boot.mode, 'dom-ui', 'probe-only page stays dom-ui / never promotes to webgl2-3d');
    assert.equal(boot.presenter, null, 'no presenter is created for a detached probe');

    const r = boot.render(16);
    assert.equal(r.rendered, true);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.uploadCalls, 0, 'never-connected probe triggers zero uploads');
    assert.equal(diag.frames.uploadedFrames, 0);
    assert.equal(diag.frames.presentCalls, 0, 'never-connected probe triggers zero presents');
    assert.equal(diag.frames.presentedFrames, 0);
    assert.equal(diag.frames.sharedGlFrames, 0);
    assert.equal(sharedGl.callsOf('texSubImage2D').length, 0, 'no texture upload from the probe native canvas');
    assert.equal(sharedGl.state.draws.length, 0, 'no quad draw for the probe');
    assert.equal(sharedGl.isContextLost(), false);
  } finally {
    boot.dispose();
  }
});

test('M1338 P2-1: at dpr=2 the isolated-canvas layout rect is DPR-scaled into the device-pixel surface', async () => {
  const envBundle = makeSharedGlEnv(2);
  const sharedGl = envBundle.gl;
  const events = [];
  const origDrawArrays = sharedGl.drawArrays.bind(sharedGl);
  sharedGl.drawArrays = (...args) => {
    events.push('gl:drawArrays');
    return origDrawArrays(...args);
  };
  const evaluator = boxheadEvaluator({ events });
  const hostCanvasFactory = createIsolatedHostCanvasFactory();
  const assembly = createBoxSplitAssemblyFactory(events, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: boxheadHtml(),
      viewport: { ...VIEWPORT, dpr: 2 },
      evaluator: evaluator.evaluate,
      createHostCanvas: hostCanvasFactory,
      deps: { createAssembly: assembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'canvas2d', 'isolated main canvas still uses the presenter pipeline at dpr=2');
    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(r1.uploaded, true, 'isolated canvas uploaded at dpr=2');
    const nativeStage = boot.canvasBackend.getHostCanvas(boot.window.__stage);
    const texUploads = sharedGl.callsOf('texSubImage2D');
    assert.ok(
      texUploads.some((args) => args[args.length - 1] === nativeStage),
      'texture upload source is the isolated native canvas at dpr=2',
    );
    // CSS letterbox rect [0,75,1000,750] on a 1000x900 CSS viewport at
    // dpr=2 must land at device px [0,150,2000,1500] on the 2000x1800
    // surface (GL y = surfaceHeight - (ry+rh)*dpr = 1800-1650 = 150).
    const viewportCalls = sharedGl.callsOf('viewport').map((args) => [...args]);
    assert.ok(
      viewportCalls.some((c) => c[0] === 0 && c[1] === 150 && c[2] === 2000 && c[3] === 1500),
      `presented quad is DPR-scaled to [0,150,2000,1500] (got ${JSON.stringify(viewportCalls)})`,
    );
    assert.equal(
      viewportCalls.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 1000 && c[3] === 750),
      false,
      'quad is not left at unscaled CSS px',
    );
    assert.ok(events.indexOf('gl:drawArrays') >= 0, 'presenter drew the quad at dpr=2');
  } finally {
    boot.dispose();
  }
});

test('M1338 P2-1: drawFn-forwarded drawBuiltIn inherits the DPR-scaled layout rect', async () => {
  const envBundle = makeSharedGlEnv(2);
  const sharedGl = envBundle.gl;
  const events = [];
  const origDrawArrays = sharedGl.drawArrays.bind(sharedGl);
  sharedGl.drawArrays = (...args) => {
    events.push('gl:drawArrays');
    return origDrawArrays(...args);
  };
  const evaluator = boxheadEvaluator({ events });
  const hostCanvasFactory = createIsolatedHostCanvasFactory();
  const assembly = createBoxSplitAssemblyFactory(events, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } });
  let drawBuiltInViewport = null;
  let drawBuiltInRect = null;
  const drawFn = (handle, info, opts) => opts.drawBuiltIn({});
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: boxheadHtml(),
      viewport: { ...VIEWPORT, dpr: 2 },
      evaluator: evaluator.evaluate,
      createHostCanvas: hostCanvasFactory,
      drawGameTexture: (handle, info, opts) => {
        drawBuiltInViewport = opts.viewport;
        drawBuiltInRect = opts.rect;
        return drawFn(handle, info, opts);
      },
      deps: { createAssembly: assembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'canvas2d');
    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(r1.uploaded, true, 'isolated canvas uploaded through the drawFn path');
    // boot must forward a dpr-carrying viewport (no width/height) plus
    // the CSS layout rect so the presenter's rect branch scales by dpr.
    assert.deepEqual(drawBuiltInRect, [0, 75, 1000, 750], 'drawFn received the CSS layout rect');
    assert.deepEqual(drawBuiltInViewport, { dpr: 2 }, 'drawFn received dpr so drawBuiltIn({}) scales the rect');
    const viewportCalls = sharedGl.callsOf('viewport').map((args) => [...args]);
    assert.ok(
      viewportCalls.some((c) => c[0] === 0 && c[1] === 150 && c[2] === 2000 && c[3] === 1500),
      `drawBuiltIn quad is DPR-scaled to [0,150,2000,1500] (got ${JSON.stringify(viewportCalls)})`,
    );
    assert.ok(events.indexOf('gl:drawArrays') >= 0, 'drawBuiltIn drew the quad');
  } finally {
    boot.dispose();
  }
});
