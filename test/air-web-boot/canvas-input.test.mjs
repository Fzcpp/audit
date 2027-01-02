import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory as createBaseStubAssemblyFactory,
  createStubPresenterFactory,
  readCoreWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const BASE = 'https://games.test/app/index.html';

// Single-tree stub: the assembly owns the live document the boot created
// (`assemblyOptions.doc`), and layout nodes are keyed by that document's nodes.
function createStubAssemblyFactory(options = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const liveDoc = assemblyOptions && assemblyOptions.doc ? assemblyOptions.doc : null;
    const customBuilder = options && typeof options.buildLayoutNodes === 'function' ? options.buildLayoutNodes : null;
    const patched = {
      ...(options || {}),
      buildLayoutNodes(assemblyDoc, root, ctx) {
        const doc = liveDoc || assemblyDoc;
        if (customBuilder) return customBuilder(doc, root, ctx);
        const nodes = new Map();
        if (doc && doc.body) {
          nodes.set(doc.documentElement, { x: 0, y: 0, w: 800, h: 600 });
          nodes.set(doc.body, { x: 0, y: 0, w: 800, h: 600 });
        }
        return nodes;
      },
    };
    const base = createBaseStubAssemblyFactory(patched);
    const handle = await base(assemblyOptions);
    if (liveDoc) {
      handle.doc = liveDoc;
      handle.root = liveDoc.documentElement;
    }
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function buildBoot(options = {}) {
  const envBundle = options.envBundle || createFakeEnv();
  const env = envBundle.env;
  const stubAssembly = options.stubAssembly || createStubAssemblyFactory(options.assemblyOptions || {});
  const presenterStub = options.presenterStub || null;
  const deps = { createAssembly: stubAssembly, ...(options.deps || {}) };
  if (presenterStub) deps.createPresenter = presenterStub;
  const boot = createAirGameBoot({
    env,
    host: options.host,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    fetchText: options.fetchText,
    fetchBytes: options.fetchBytes,
    viewport: options.viewport,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator,
      getLayoutOf: options.getLayoutOf,
      // M233/M256: custom-assembly boots skip the implicit core; inject the ABI v3
      // core explicitly so input-bridge hit testing runs in-core (CAP_HIT_TEST).
      coreWasm: options.coreWasm === undefined ? readCoreWasm() : options.coreWasm,
      deps,
    },
  });
  return { boot, envBundle, stubAssembly, presenterStub };
}

test('game canvas getContext("2d") is served by the attached air-canvas-host backend', async () => {
  const html = '<html><body><canvas id="game" width="320" height="180"></canvas><script>setup2d</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('game');
      const ctx = canvas.getContext('2d');
      record.win.__ctx = ctx;
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(4, 5, 16, 16);
    },
  });
  const presenterStub = createStubPresenterFactory();
  const { boot, envBundle } = buildBoot({ html, baseUrl: undefined, evaluator: evaluator.evaluate, presenterStub });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    const canvas = boot.doc.getElementById('game');
    const ctx = boot.window.__ctx;
    assert.ok(ctx, 'game script received a 2d context');
    assert.equal(ctx.__isAirCanvasContextWrapper, true, 'context is the backend dirty-tracking wrapper');
    assert.deepEqual(ctx.ops.map((op) => op.op), ['fillRect']);
    assert.equal(boot.doc._canvasBackend, boot.canvasBackend);
    const stats = boot.canvasBackend.getStats();
    assert.equal(stats.contextsCreated, 1);
    assert.equal(stats.getContextCalls, 1);
    assert.equal(boot.canvasBackend.getDirtyVersion(canvas) >= 1, true);
    const hostCanvas = boot.canvasBackend.getHostCanvas(canvas);
    assert.equal(hostCanvas.width, 320);
    assert.equal(hostCanvas.height, 180);
    assert.equal(envBundle.hostCanvases.includes(hostCanvas), true, 'host canvas came from env.createCanvas');
    assert.equal(canvas.toDataURL('image/png').startsWith('data:image/png;base64,'), true);
    assert.equal(boot.presenter, presenterStub.instances[0]);
    assert.equal(presenterStub.instances[0].record.options.gl, boot.gl);
    assert.equal(presenterStub.instances[0].record.options.backend, boot.canvasBackend);
    assert.equal(boot.gl, envBundle.gl, 'shared context comes from the browser host screen canvas');
  } finally {
    boot.dispose();
  }
});

test('canvas width/height resizing syncs host backing size and marks the canvas dirty', async () => {
  const html = '<html><body><canvas id="game" width="100" height="50"></canvas><script>setup2d</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('game');
      record.win.__ctx = canvas.getContext('2d');
      record.win.__ctx.fillRect(0, 0, 1, 1);
    },
  });
  const presenterStub = createStubPresenterFactory();
  const { boot } = buildBoot({ html, baseUrl: undefined, evaluator: evaluator.evaluate, presenterStub });
  try {
    await boot.init();
    const canvas = boot.doc.getElementById('game');
    const hostCanvas = boot.canvasBackend.getHostCanvas(canvas);
    assert.equal(hostCanvas.width, 100);
    assert.equal(hostCanvas.height, 50);
    const before = boot.canvasBackend.getDirtyVersion(canvas);
    canvas.width = 200;
    canvas.height = 80;
    assert.equal(boot.canvasBackend.syncElement(canvas), true);
    assert.equal(hostCanvas.width, 200);
    assert.equal(hostCanvas.height, 80);
    assert.ok(boot.canvasBackend.getDirtyVersion(canvas) > before, 'size change bumps the dirty version');
    const res = boot.presenter.upload(canvas, { backend: boot.canvasBackend });
    assert.equal(res.uploaded, true);
    assert.equal(res.width, 200);
    assert.equal(res.height, 80);
  } finally {
    boot.dispose();
  }
});

test('webgl2 canvas requests pass through to the shared host context and auto-detect webgl2-3d', async () => {
  const html = '<html><body><canvas id="gl" width="300" height="150"></canvas><script>setupgl</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('gl');
      const first = canvas.getContext('webgl2', { alpha: false });
      const second = canvas.getContext('webgl2');
      const ctx2d = canvas.getContext('2d');
      record.win.__gl = first;
      record.win.__glSame = first === second;
      record.win.__ctx2d = ctx2d;
    },
  });
  const presenterStub = createStubPresenterFactory();
  const { boot, envBundle } = buildBoot({ html, baseUrl: undefined, evaluator: evaluator.evaluate, presenterStub });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    assert.equal(boot.window.__gl, envBundle.gl, 'game canvas received the shared host WebGL2 context');
    assert.equal(boot.window.__glSame, true);
    assert.equal(boot.window.__ctx2d, null, 'a webgl2-bound canvas rejects a 2d context');
    assert.equal(boot.getSharedWebGLContext(), envBundle.gl);
    assert.equal(boot.gl, envBundle.gl);
    assert.equal(boot.presenter, null, 'no canvas2d presenter is created for webgl2-3d');
    assert.equal(presenterStub.instances.length, 0);
    const stats = boot.canvasBackend.getStats();
    assert.equal(stats.webgl2Passthroughs, 1);
    assert.equal(stats.webgl2Requests, 2);
    assert.equal(boot.noClearMode, true);
    assert.equal(boot.getDiagnostics().noClearMode, true);
    assert.equal(boot.getDiagnostics().mode, 'webgl2');
  } finally {
    boot.dispose();
  }
});

test('explicit mode overrides auto detection; invalid mode and canvas backend failures fail closed', async () => {
  const html = '<html><body><canvas id="c"></canvas><script>ctx2d</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__ctx = record.win.document.getElementById('c').getContext('2d');
    },
  });
  const presenterStub = createStubPresenterFactory();
  const { boot } = buildBoot({ html, baseUrl: undefined, evaluator: evaluator.evaluate, presenterStub, mode: 'webgl2' });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    // Unified path: a 2d-context canvas element is the Game2DTextureNode source; its texture
    // presenter is created regardless of the ignored legacy mode option.
    assert.equal(boot.presenter, presenterStub.instances[0]);
    assert.equal(presenterStub.instances.length, 1);
    assert.equal(boot.window.__ctx.__isAirCanvasContextWrapper, true);
  } finally {
    boot.dispose();
  }

  // Phase D: the three-mode machine is deleted; legacy mode options are ignored on the single
  // shared-WebGL2 path (no MODE_INVALID rejection).
  const legacyMode = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: { mode: 'bogus' },
  });
  assert.equal(legacyMode.mode, 'webgl2');
  legacyMode.dispose();

  const broken = buildBoot({
    html: '<html><body></body></html>',
    baseUrl: undefined,
    deps: { createCanvasBackend: () => { throw new Error('backend ctor boom'); } },
  }).boot;
  await assert.rejects(broken.init(), (err) => {
    assert.equal(err.code, CODES.CANVAS_BACKEND_FAILED);
    assert.match(err.message, /backend ctor boom/);
    return true;
  });
  broken.dispose();
});

test('layout feedback captures AIR1 layout boxes and syncs clientWidth/clientHeight and client rects', async () => {
  const html = '<html><body><div id="panel" style="width:120px;height:48px"></div></body></html>';
  const stubAssembly = createStubAssemblyFactory({
    buildLayoutNodes(assemblyDoc) {
      const nodes = new Map();
      const panel = assemblyDoc.getElementById('panel');
      nodes.set(assemblyDoc.documentElement, { x: 0, y: 0, w: 640, h: 480 });
      nodes.set(assemblyDoc.body, { x: 0, y: 0, w: 640, h: 480 });
      nodes.set(panel, { x: 20, y: 30, w: 120, h: 48 });
      return nodes;
    },
  });
  const { boot } = buildBoot({ html, baseUrl: undefined, stubAssembly });
  try {
    await boot.init();
    const panel = boot.doc.getElementById('panel');
    assert.equal(boot.doc._layoutProvider, boot.layout.provider);
    assert.equal(boot.doc.body.clientWidth, 0, 'no viewport root fallback before the first layout capture');
    assert.equal(boot.doc.body.clientHeight, 0);
    assert.equal(panel.clientWidth, 0, 'no box exists before the assembly lays out');
    assert.equal(boot.layout.getRect(panel), null);

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(boot.doc.body.clientWidth, 640, 'body box comes from captured AIR1 layout after render');
    assert.equal(boot.doc.body.clientHeight, 480);
    assert.equal(panel.clientWidth, 120);
    assert.equal(panel.clientHeight, 48);
    assert.deepEqual(panel.getBoundingClientRect(), {
      x: 20, y: 30, width: 120, height: 48, left: 20, top: 30, right: 140, bottom: 78,
    });
    assert.deepEqual(boot.layout.getRect(panel), {
      x: 20, y: 30, width: 120, height: 48, left: 20, top: 30, right: 140, bottom: 78, clipRect: null,
    });
    const stats = boot.layout.getStats();
    assert.equal(stats.captures, 1);
    assert.equal(stats.hits >= 1, true);
    assert.equal(stubAssembly.instances[0].record.layoutTreeCalls, 1);
  } finally {
    boot.dispose();
    assert.equal(boot.doc._layoutProvider, null, 'dispose restores the document layout provider');
    assert.equal(boot.layout.getStats().attached, false);
  }
});

test('missing runtime layout boxes return null geometry and never invoke getLayoutOf/root fallback (ADR-037)', async () => {
  const html = '<html><body><div id="ghost"></div><div id="sized"></div></body></html>';
  const stubAssembly = createStubAssemblyFactory({ skipLayout: true });
  let getLayoutOfCalls = 0;
  const { boot } = buildBoot({
    html,
    baseUrl: undefined,
    stubAssembly,
    getLayoutOf(node) {
      getLayoutOfCalls += 1;
      if (node && node.getAttribute && node.getAttribute('id') === 'sized') {
        return { x: 5, y: 6, width: 40, height: 20 };
      }
      return null;
    },
  });
  try {
    await boot.init();
    const sized = boot.doc.getElementById('sized');
    assert.equal(boot.layout.getRect(sized), null);
    assert.equal(sized.clientWidth, 0);
    assert.equal(sized.clientHeight, 0);
    assert.equal(sized.getBoundingClientRect().left, 0);
    assert.equal(boot.doc.getElementById('ghost').clientWidth, 0);
    assert.equal(boot.doc.documentElement.clientWidth, 0);
    const stats = boot.layout.getStats();
    assert.equal(stats.fallbackHits, 0);
    assert.equal(stats.rootFallback, 0);
    assert.equal(stats.captures, 0);
    assert.ok(stats.misses >= 1);
    assert.equal(getLayoutOfCalls, 0, 'getLayoutOf fallback is never invoked');
  } finally {
    boot.dispose();
  }
});

test('input bridge connects to platform.onInput and forwards pointer, compat mouse and synthesized click to game listeners', async () => {
  const html = '<html><body><button id="btn">go</button><script>bind</script></body></html>';
  const seen = [];
  const rootSeen = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const btn = record.win.document.getElementById('btn');
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'wheel']) {
        btn.addEventListener(type, (event) => {
          seen.push({ type, targetId: event.target && event.target.getAttribute ? event.target.getAttribute('id') : null, currentIsBtn: event.currentTarget === btn });
        });
      }
      record.win.document.documentElement.addEventListener('pointerdown', (event) => {
        rootSeen.push({ type: event.type, targetIsRoot: event.target === record.win.document.documentElement });
      });
    },
  });
  const stubAssembly = createStubAssemblyFactory({
    buildLayoutNodes(assemblyDoc) {
      const nodes = new Map();
      nodes.set(assemblyDoc.documentElement, { x: 0, y: 0, w: 640, h: 480 });
      nodes.set(assemblyDoc.body, { x: 0, y: 0, w: 640, h: 480 });
      nodes.set(assemblyDoc.getElementById('btn'), { x: 10, y: 20, w: 100, h: 40 });
      return nodes;
    },
  });
  const envBundle = createFakeEnv();
  const { boot } = buildBoot({ envBundle, html, baseUrl: undefined, evaluator: evaluator.evaluate, stubAssembly });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.inputBridge.getState().connected, true);
    assert.equal(envBundle.screenCanvas.__listeners.get('pointerdown').length, 1, 'BrowserHost.onInput attached canvas listeners');
    assert.equal(envBundle.windowListeners.get('keydown').length, 1, 'BrowserHost.onInput attached window key listeners');
    boot.render(16);

    envBundle.screenCanvas.dispatch('pointerdown', { clientX: 25, clientY: 30, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 11 });
    assert.deepEqual(seen.map((s) => s.type), ['pointerdown', 'mousedown']);
    assert.ok(seen.every((s) => s.targetId === 'btn' && s.currentIsBtn));
    envBundle.screenCanvas.dispatch('pointerup', { clientX: 27, clientY: 32, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 21 });
    assert.deepEqual(seen.map((s) => s.type), ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
    assert.ok(seen.every((s) => s.targetId === 'btn'));
    let state = boot.inputBridge.getState();
    assert.equal(state.hovered, boot.doc.getElementById('btn'));
    assert.equal(state.stats.clicks, 1);
    assert.equal(state.stats.compatMouse >= 2, true);
    assert.equal(state.lastClick.target, boot.doc.getElementById('btn'));

    envBundle.screenCanvas.dispatch('wheel', { clientX: 30, clientY: 35, deltaX: 0, deltaY: -120, deltaMode: 0, timeStamp: 31 });
    assert.equal(seen[seen.length - 1].type, 'wheel');

    envBundle.screenCanvas.dispatch('pointerdown', { clientX: 800, clientY: 600, button: 0, buttons: 1, pointerId: 2, pointerType: 'mouse', timeStamp: 41 });
    envBundle.screenCanvas.dispatch('pointerup', { clientX: 800, clientY: 600, button: 0, buttons: 0, pointerId: 2, pointerType: 'mouse', timeStamp: 51 });
    assert.equal(seen.filter((s) => s.type === 'click').length, 1, 'click outside the button is not delivered to the button');
    state = boot.inputBridge.getState();
    assert.equal(state.lastHit, null, 'miss leaves no hit record');
    assert.deepEqual(rootSeen, [
      { type: 'pointerdown', targetIsRoot: false },
      { type: 'pointerdown', targetIsRoot: true },
    ], 'button hit bubbles through root, then the miss targets the root fallback');
    assert.equal(boot.getDiagnostics().input.stats.received, 5);
    assert.equal(boot.getDiagnostics().input.stats.handled, 5);
  } finally {
    boot.dispose();
    assert.equal(boot.inputBridge.getState().disposed, true);
    assert.equal(envBundle.screenCanvas.__listeners.get('pointerdown')?.length || 0, 0, 'dispose removes canvas input listeners');
    assert.equal(envBundle.windowListeners.get('keydown')?.length || 0, 0, 'dispose removes window key listeners');
  }
});

test('host keyboard events reach virtual window listeners and connectInput:false leaves the bridge disconnected', async () => {
  const html = '<html><body><script>bindKeys</script></body></html>';
  const keys = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('keydown', (event) => keys.push(event.key));
    },
  });
  const envBundle = createFakeEnv();
  const { boot } = buildBoot({ envBundle, html, baseUrl: undefined, evaluator: evaluator.evaluate });
  try {
    await boot.init();
    const winKeyListeners = envBundle.windowListeners.get('keydown');
    assert.equal(winKeyListeners.length, 1);
    winKeyListeners[0]({ type: 'keydown', key: 'ArrowLeft', code: 'ArrowLeft', timeStamp: 77 });
    assert.deepEqual(keys, ['ArrowLeft']);
  } finally {
    boot.dispose();
  }

  const disconnected = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: '<html><body><p>x</p></body></html>' }).fetchText,
    options: {
      connectInput: false,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await disconnected.init();
    assert.equal(disconnected.inputBridge.getState().connected, false);
    assert.equal(disconnected.inputBridge.connect(), true);
    assert.equal(disconnected.inputBridge.getState().connected, true);
  } finally {
    disconnected.dispose();
  }
});

test('injected host platform is validated and wired for input and frames', async () => {
  assert.throws(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      host: { getViewport: () => ({ width: 10, height: 10, dpr: 1 }) },
      baseUrl: BASE,
    }),
    (err) => {
      assert.equal(err.code, CODES.HOST_INVALID);
      assert.ok(err.details.missing.includes('getScreenCanvas'));
      assert.ok(err.details.missing.includes('onInput'));
      return true;
    },
  );

  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  const html = '<html><body><button id="b">b</button><script>bind</script></body></html>';
  const hits = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.document.getElementById('b').addEventListener('click', () => hits.push('click'));
    },
  });
  const stubAssembly = createStubAssemblyFactory({
    buildLayoutNodes(assemblyDoc) {
      return new Map([[assemblyDoc.getElementById('b'), { x: 0, y: 0, w: 80, h: 30 }]]);
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: BASE,
    fetchText: createFetchTable({ [BASE]: html }).fetchText,
    viewport: { width: 500, height: 400, dpr: 2 },
    options: { evaluator: evaluator.evaluate, coreWasm: readCoreWasm(), deps: { createAssembly: stubAssembly } },
  });
  try {
    await boot.init();
    assert.equal(boot.platform, hostBundle.host);
    assert.equal(boot.ownsHost, false);
    assert.deepEqual(boot.viewport, { width: 500, height: 400, dpr: 2 });
    assert.equal(boot.window.innerWidth, 500);
    assert.equal(boot.window.innerHeight, 400);
    assert.equal(boot.window.devicePixelRatio, 2);
    boot.render(5);
    assert.equal(hostBundle.state.inputSubscribers.length, 1);
    assert.equal(hostBundle.emitInput({ type: 'pointerdown', x: 10, y: 10, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', timeStamp: 1 }), 1);
    assert.equal(hostBundle.emitInput({ type: 'pointerup', x: 10, y: 10, button: 0, buttons: 0, pointerId: 1, pointerType: 'mouse', timeStamp: 2 }), 1);
    assert.deepEqual(hits, ['click']);
    assert.equal(boot.getDiagnostics().input.stats.clicks, 1);
  } finally {
    boot.dispose();
    assert.equal(hostBundle.state.disposed, false, 'injected hosts are not disposed by boot');
    assert.equal(hostBundle.state.inputSubscribers.length, 0, 'bridge unsubscribe removes the input subscriber');
  }
});
