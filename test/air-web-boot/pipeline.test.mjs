import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

const BASE = 'https://games.test/game/index.html';

function makeGameBoot(options = {}) {
  const envBundle = options.envBundle || createFakeEnv();
  const stubAssembly = options.stubAssembly || createStubAssemblyFactory(options.assemblyOptions || {});
  const presenterStub = options.usePresenter ? (options.presenterStub || createStubPresenterFactory(options.presenterOptions || {})) : null;
  const deps = {
    createAssembly: stubAssembly,
    ...(options.deps || {}),
  };
  if (presenterStub) deps.createPresenter = presenterStub;
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: options.host,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    fetchText: options.fetchText,
    fetchBytes: options.fetchBytes,
    viewport: options.viewport,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator,
      allowScriptErrors: options.allowScriptErrors,
      present: options.present,
      drawGameTexture: options.drawGameTexture,
      throwOnFrameError: options.throwOnFrameError,
      clearOnWebGL2: options.clearOnWebGL2,
      deps,
    },
  });
  return { boot, envBundle, stubAssembly, presenterStub };
}

test('canvas2d render drains game rAF first, uploads the canvas, presents under the UI, then renders the assembly', async () => {
  const events = [];
  const presentCtxs = [];
  const html = '<html><body><canvas id="game" width="320" height="180"></canvas><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__frames = [];
      win.__ctx = win.document.getElementById('game').getContext('2d');
      win.__loop = (ts) => {
        win.__frames.push(ts);
        events.push(`game-raf:${ts}`);
        win.requestAnimationFrame(win.__loop);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const { boot, presenterStub, stubAssembly } = makeGameBoot({
    html,
    baseUrl: undefined,
    evaluator: evaluator.evaluate,
    usePresenter: true,
    assemblyOptions: { events },
    presenterOptions: { events },
    present(ctx) {
      events.push('present');
      presentCtxs.push(ctx);
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const result = boot.render(100);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(result.frameIndex, 1);
    assert.equal(result.timestamp, 100);
    assert.equal(result.mode, 'webgl2');
    assert.deepEqual(events, [
      'game-raf:100',
      'presenter:upload',
      'assembly:renderFrame',
      'assembly:beginFrame',
      'present',
      'assembly:drawPlan',
      'assembly:endFrame',
    ]);
    assert.deepEqual(boot.window.__frames, [100], 're-registered rAF waits for the next tick');
    assert.equal(presentCtxs.length, 1);
    assert.equal(presentCtxs[0].presenter, boot.presenter);
    assert.equal(presentCtxs[0].handle, boot.runtimeHandle);
    assert.equal(presentCtxs[0].renderer, stubAssembly.instances[0].renderer);
    assert.equal(presentCtxs[0].timestamp, 100);
    assert.equal(presentCtxs[0].mode, 'webgl2');
    assert.equal(presentCtxs[0].doc, boot.doc);

    events.length = 0;
    const second = boot.render(116);
    assert.equal(second.rendered, true);
    assert.deepEqual(boot.window.__frames, [100, 116]);
    assert.deepEqual(events, [
      'game-raf:116',
      'presenter:upload',
      'assembly:renderFrame',
      'assembly:beginFrame',
      'present',
      'assembly:drawPlan',
      'assembly:endFrame',
    ]);
    assert.deepEqual(stubAssembly.instances[0].record.renderFrameCalls, [100, 116]);
    assert.equal(presenterStub.instances[0].record.uploadCalls.length, 2);
    assert.equal(presenterStub.instances[0].record.uploadCalls[0].options.backend, boot.canvasBackend);
    const diag = boot.getDiagnostics();
    assert.deepEqual(diag.frames, {
      renderCalls: 2,
      renderedFrames: 2,
      uploadCalls: 2,
      uploadedFrames: 2,
      presentCalls: 2,
      presentedFrames: 2,
      sharedGlFrames: 2,
      sharedGlPresentedFrames: 2,
      // M840: each presented tick drained exactly one game rAF callback.
      drainedCallbacks: 2,
      drainedFrames: 2,
      emptyDrainFrames: 0,
      presentSkipped: 0,
      presentErrors: 0,
      compositeCalls: 2,
      // M810: no pre-draw snapshot was requested on this path (stub assembly
      // never segments), so the snapshot counter stays at zero.
      compositeSnapshotCalls: 0,
      // M737: stub plan carries no BACKDROP_BLUR items, so the hook does not
      // forward (pipeline still lazily built on first GL peek).
      compositeBackdropRuns: 0,
      mediaGatedFrames: 0,
      loopTicks: 0,
    });
    assert.equal(diag.frameQueue.pending, 1, 'game loop keeps one rAF queued for the next tick');
    assert.equal(diag.lastFrame.frameIndex, 2);
  } finally {
    boot.dispose();
  }
});

test('drawGameTexture hook draws the uploaded texture inside beginFrame, and missing hooks skip presentation', async () => {
  const events = [];
  const draws = [];
  const html = '<html><body><canvas id="game" width="64" height="32"></canvas><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.document.getElementById('game').getContext('2d');
    },
  });
  const { boot } = makeGameBoot({
    html,
    baseUrl: undefined,
    evaluator: evaluator.evaluate,
    usePresenter: true,
    assemblyOptions: { events },
    presenterOptions: { events },
    drawGameTexture(handle, info, opts) {
      events.push('drawGameTexture');
      draws.push({ handle, info, opts });
      return { drew: true };
    },
  });
  try {
    await boot.init();
    const result = boot.render(40);
    assert.equal(result.rendered, true);
    assert.deepEqual(events, [
      'presenter:upload',
      'assembly:renderFrame',
      'assembly:beginFrame',
      'presenter:draw',
      'drawGameTexture',
      'assembly:drawPlan',
      'assembly:endFrame',
    ]);
    assert.equal(draws.length, 1);
    assert.deepEqual(draws[0].handle, { mockTexture: true });
    assert.equal(draws[0].info.ready, true);
    assert.equal(draws[0].opts.timestamp, 40);
    assert.equal(boot.getDiagnostics().frames.presentCalls, 1);
  } finally {
    boot.dispose();
  }

  const noHookEvents = [];
  const plain = makeGameBoot({
    html,
    baseUrl: undefined,
    evaluator: evaluator.evaluate,
    usePresenter: true,
    assemblyOptions: { events: noHookEvents },
    presenterOptions: { events: noHookEvents },
  });
  try {
    await plain.boot.init();
    const result = plain.boot.render(41);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.ok(!noHookEvents.includes('presenter:draw'));
    const diag = plain.boot.getDiagnostics();
    assert.equal(diag.frames.presentSkipped, 1);
    assert.equal(diag.frames.presentCalls, 0);
    assert.equal(diag.presenter.uploadCalls, 1);
  } finally {
    plain.boot.dispose();
  }
});

test('unified path renders a DOM page with an unused canvas through the shared WebGL2 pipeline', async () => {
  const events = [];
  const html = '<html><body><div id="menu">menu</div><canvas id="c"></canvas></body></html>';
  const { boot, stubAssembly } = makeGameBoot({
    html,
    baseUrl: undefined,
    assemblyOptions: { events },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.detectedMode, 'webgl2');
    // A page canvas that never bound a 2d context (and has no presenter intent) stays an
    // unused canvas: no 2D presenter or Game2DTextureNode upload is created for it.
    assert.equal(boot.presenter, null, 'no 2D presenter for an unbound canvas');
    assert.deepEqual(boot.uploadMainCanvas(), { uploaded: false, reason: 'no-2d-context' });
    const result = boot.render(12);
    assert.equal(result.rendered, true);
    assert.equal(result.mode, 'webgl2');
    assert.deepEqual(stubAssembly.instances[0].record.renderFrameCalls, [12]);
    assert.deepEqual(events, [
      'assembly:renderFrame',
      'assembly:beginFrame',
      'assembly:drawPlan',
      'assembly:endFrame',
    ]);
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d mode injects clear:false into renderer.beginFrame unless clearOnWebGL2 is set', async () => {
  const events = [];
  const html = '<html><body><div id="hud">hud</div><script>setupgl</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gl = record.win.document.getElementById('hud') ? null : null;
      const canvas = record.win.document.createElement('canvas');
      record.win.document.body.appendChild(canvas);
      record.win.__gl = canvas.getContext('webgl2');
    },
  });
  const first = makeGameBoot({
    html,
    baseUrl: undefined,
    mode: 'webgl2',
    evaluator: evaluator.evaluate,
    assemblyOptions: { events },
  });
  try {
    await first.boot.init();
    assert.equal(first.boot.mode, 'webgl2');
    assert.equal(first.boot.detectedMode, 'webgl2');
    assert.equal(first.boot.presenter, null);
    assert.equal(first.boot.noClearMode, true);
    first.boot.render(9);
    assert.equal(first.stubAssembly.instances[0].record.beginFrameOptions[0].clear, false);
  } finally {
    first.boot.dispose();
  }

  const secondEvents = [];
  const envBundle = createFakeEnv();
  const secondStub = createStubAssemblyFactory({ events: secondEvents });
  const second = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      mode: 'webgl2',
      clearOnWebGL2: true,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: secondStub },
    },
  });
  try {
    await second.init();
    assert.equal(second.noClearMode, false);
    second.render(11);
    const opts = secondStub.instances[0].record.beginFrameOptions[0];
    assert.equal('clear' in opts, false, 'clearOnWebGL2 leaves the renderer default clear intact');
  } finally {
    second.dispose();
  }
});

test('start() drives the pipeline from the host rAF loop and stop() halts scheduling', async () => {
  const events = [];
  const html = '<html><body><canvas id="game" width="80" height="40"></canvas><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.__frames = [];
      win.__ctx = win.document.getElementById('game').getContext('2d');
      win.__loop = (ts) => {
        win.__frames.push(ts);
        events.push(`game-raf:${ts}`);
        win.requestAnimationFrame(win.__loop);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const { boot, envBundle, presenterStub, stubAssembly } = makeGameBoot({
    html,
    baseUrl: undefined,
    evaluator: evaluator.evaluate,
    usePresenter: true,
    assemblyOptions: { events },
    presenterOptions: { events },
  });
  try {
    await boot.init();
    const started = await boot.start();
    assert.equal(started, boot);
    assert.equal(boot.started, true);
    assert.equal(envBundle.raf.size, 1, 'boot requested exactly one host frame');
    const ticks1 = envBundle.drainRaf(50);
    assert.equal(ticks1.ran, 1);
    assert.equal(envBundle.raf.size, 1, 'loop keeps requesting host frames');
    assert.deepEqual(boot.window.__frames, [50]);
    assert.deepEqual(events, [
      'game-raf:50',
      'presenter:upload',
      'assembly:renderFrame',
      'assembly:beginFrame',
      'assembly:drawPlan',
      'assembly:endFrame',
    ], 'first host tick drains the game rAF before upload and render');
    events.length = 0;
    envBundle.drainRaf(66);
    assert.deepEqual(boot.window.__frames, [50, 66]);
    assert.equal(stubAssembly.instances[0].record.renderFrameCalls.length, 2);
    assert.equal(presenterStub.instances[0].record.uploadCalls.length, 2);
    assert.equal(boot.getDiagnostics().frames.loopTicks, 2);
    assert.equal(boot.getDiagnostics().frames.renderCalls, 2);
    assert.equal(boot.getDiagnostics().frames.renderedFrames, 2);

    assert.equal(boot.stop(), true);
    assert.equal(boot.stop(), false);
    assert.equal(boot.started, false);
    assert.equal(envBundle.raf.size, 0, 'stop cancels the pending host frame');
    const afterStop = envBundle.drainRaf(82);
    assert.equal(afterStop.ran, 0);
    assert.equal(boot.getDiagnostics().frames.renderCalls, 2);

    await boot.start();
    assert.equal(boot.started, true);
    assert.equal(envBundle.raf.size, 1);
    await boot.start();
    assert.equal(envBundle.raf.size, 1, 'repeated start does not stack loop callbacks');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.started, false);
});

test('start() supports injected deps.requestFrame/cancelFrame drivers', async () => {
  const calls = [];
  let nextId = 1;
  const pending = new Map();
  const html = '<html><body><div>x</div></body></html>';
  const envBundle = createFakeEnv();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      deps: {
        createAssembly: stubAssembly,
        requestFrame(cb) {
          const id = nextId;
          nextId += 1;
          pending.set(id, cb);
          calls.push(['request', id]);
          return id;
        },
        cancelFrame(id) {
          calls.push(['cancel', id]);
          pending.delete(id);
        },
      },
    },
  });
  try {
    await boot.start();
    assert.equal(pending.size, 1);
    const [id, cb] = pending.entries().next().value;
    pending.delete(id);
    cb(99);
    assert.equal(stubAssembly.instances[0].record.renderFrameCalls[0], 99);
    assert.equal(pending.size, 1, 'loop schedules the next frame through the injected driver');
    const nextPending = pending.entries().next().value;
    assert.equal(boot.stop(), true);
    assert.deepEqual(calls[calls.length - 1], ['cancel', nextPending[0]]);
  } finally {
    boot.dispose();
  }
});

test('dispose tears down webhost timers, listeners, presenter, assembly, canvas backend, layout and owned host', async () => {
  const events = [];
  const html = '<html><body><canvas id="game" width="50" height="25"></canvas><script>start</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      win.document.getElementById('game').getContext('2d');
      win.setTimeout(() => events.push('timeout'), 1000);
      win.requestAnimationFrame(() => events.push('raf'));
      win.addEventListener('resize', () => events.push('resize'));
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  let hostDisposeCalls = 0;
  hostBundle.host.dispose = () => {
    hostDisposeCalls += 1;
    hostBundle.state.disposed = true;
  };
  const presenterStub = createStubPresenterFactory({ events });
  const stubAssembly = createStubAssemblyFactory({ events });
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    options: {
      html,
      presenterClamp: undefined,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly, createPresenter: presenterStub },
    },
  });
  await boot.init();
  boot.render(10);
  assert.equal(hostBundle.state.inputSubscribers.length, 1);
  assert.equal(hostBundle.state.resizeSubscribers.length, 1);
  assert.equal(boot.webhost.pendingTimers() >= 1, true);
  assert.equal(boot.inputBridge.getState().connected, true);
  assert.ok(events.includes('presenter:upload'));

  const disposeResult = boot.dispose();
  assert.equal(disposeResult.disposed, true);
  assert.equal(disposeResult.alreadyDisposed, false);
  assert.equal(boot.disposed, true);
  assert.equal(boot.getDiagnostics().state, 'disposed');
  assert.equal(boot.webhost.disposed, true);
  assert.equal(boot.webhost.pendingTimers(), 0, 'webhost timers are cancelled');
  assert.equal(boot.inputBridge.getState().disposed, true);
  assert.equal(hostBundle.state.inputSubscribers.length, 0, 'input subscription removed');
  assert.equal(hostBundle.state.resizeSubscribers.length, 0, 'resize subscription removed');
  assert.equal(presenterStub.instances[0].record.disposeCalls, 1);
  assert.equal(stubAssembly.instances[0].record.disposeCalls, 1);
  assert.equal(stubAssembly.instances[0].record.rendererDisposed, 1);
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.doc._layoutProvider, null);
  assert.notEqual(boot.doc.defaultView, boot.window, 'virtual window is unhooked from the document');
  assert.equal(boot.frameQueue.size(), 0);
  assert.equal(hostDisposeCalls, 0, 'injected hosts are not disposed by boot');

  const second = boot.dispose();
  assert.equal(second.alreadyDisposed, true);
  assert.equal(presenterStub.instances[0].record.disposeCalls, 1, 'teardown is idempotent');
  assert.equal(stubAssembly.instances[0].record.disposeCalls, 1);
  assert.throws(() => boot.render(20), (err) => err.code === CODES.DISPOSED);
});

test('owned hosts created by boot are disposed and post-dispose lifecycle calls fail closed', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  let hostDisposeCalls = 0;
  hostBundle.host.dispose = () => { hostDisposeCalls += 1; };
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>static</p></body></html>',
      deps: {
        createBrowserHost: () => hostBundle.host,
        createAssembly: createStubAssemblyFactory(),
      },
    },
  });
  assert.throws(() => boot.render(1), (err) => err.code === CODES.NOT_INITIALIZED);
  await boot.init();
  assert.equal(boot.ownsHost, true);
  boot.dispose();
  assert.equal(hostDisposeCalls, 1, 'owned host disposed');
  assert.throws(() => boot.render(2), (err) => err.code === CODES.DISPOSED);
  await assert.rejects(boot.init(), (err) => err.code === CODES.DISPOSED);
  await assert.rejects(boot.start(), (err) => err.code === CODES.DISPOSED);
});

test('host resize events update the virtual window, fire resize listeners and sync layout viewport', async () => {
  const resized = [];
  const html = '<html><body><div id="content"></div><script>watch</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        resized.push([record.win.innerWidth, record.win.innerHeight, record.win.devicePixelRatio]);
      });
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: createStubAssemblyFactory({
          buildLayoutNodes() {
            const vp = boot.viewport;
            return new Map([
              [boot.doc.documentElement, { x: 0, y: 0, w: vp.width, h: vp.height }],
              [boot.doc.body, { x: 0, y: 0, w: vp.width, h: vp.height }],
            ]);
          },
        }),
      },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.doc.body.clientWidth, 0, 'no viewport root fallback before real layout capture');
    boot.render(16);
    assert.equal(boot.doc.body.clientWidth, 800);
    hostBundle.emitResize({ width: 320, height: 200, dpr: 2 });
    assert.deepEqual(boot.viewport, { width: 320, height: 200, dpr: 2 });
    assert.equal(boot.window.innerWidth, 320);
    assert.equal(boot.window.innerHeight, 200);
    assert.equal(boot.window.devicePixelRatio, 2);
    assert.deepEqual(resized, [[320, 200, 2]]);
    assert.equal(boot.doc.body.clientWidth, 320);
    assert.equal(boot.doc.body.clientHeight, 200);
    assert.deepEqual(boot.getViewport(), { width: 320, height: 200, dpr: 2 });
    hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    assert.deepEqual(resized, [[320, 200, 2], [500, 300, 1]]);
    assert.deepEqual(boot.viewport, { width: 500, height: 300, dpr: 1 });
  } finally {
    boot.dispose();
    assert.equal(hostBundle.state.resizeSubscribers.length, 0);
  }
});

test('frame failures fail closed as structured results, record errors, and rethrow with throwOnFrameError', async () => {
  const html = '<html><body><canvas id="game" width="10" height="10"></canvas><script>ctx</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.document.getElementById('game').getContext('2d');
    },
  });
  const failingPresenter = () => ({
    upload() { throw new Error('upload boom'); },
    getTextureInfo() { return { ready: false }; },
    drawReady() { return false; },
    getStats() { return {}; },
    dispose() {},
  });
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stubAssembly, createPresenter: failingPresenter },
    },
  });
  try {
    await boot.init();
    const result = boot.render(10);
    assert.equal(result.rendered, false);
    assert.equal(result.code, CODES.FRAME_FAILED);
    assert.match(result.error, /upload boom/);
    assert.equal(stubAssembly.instances[0].record.renderFrameCalls.length, 0, 'assembly frame never runs after upload failure');
    assert.equal(boot.getDiagnostics().errors.some((e) => e.phase === 'frame' && e.code === CODES.FRAME_FAILED), true);
    assert.equal(boot.getDiagnostics().frames.renderCalls, 1);
    assert.equal(boot.getDiagnostics().frames.renderedFrames, 0);
  } finally {
    boot.dispose();
  }

  const throwingEvents = [];
  const presenterStub = createStubPresenterFactory({ events: throwingEvents });
  const stub2 = createStubAssemblyFactory({ events: throwingEvents });
  const throwing = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: evaluator.evaluate,
      throwOnFrameError: true,
      present() { throw new Error('present boom'); },
      deps: { createAssembly: stub2, createPresenter: presenterStub },
    },
  });
  try {
    await throwing.init();
    assert.throws(
      () => throwing.render(20),
      (err) => {
        assert.equal(err.code, CODES.FRAME_FAILED);
        assert.match(err.message, /present boom/);
        return true;
      },
    );
    const diag = throwing.getDiagnostics();
    assert.equal(diag.frames.presentErrors, 1);
    assert.equal(diag.frames.renderedFrames, 0);
    assert.equal(diag.errors.some((e) => e.phase === 'frame'), true);
  } finally {
    throwing.dispose();
  }

  const stub3 = createStubAssemblyFactory({
    onRenderFrame() { return { rendered: false, error: 'layout exploded', phase: 'layout' }; },
  });
  const returning = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div>x</div></body></html>',
      deps: { createAssembly: stub3 },
    },
  });
  try {
    await returning.init();
    const result = returning.render(5);
    assert.equal(result.rendered, false);
    assert.equal(result.assembly.error, 'layout exploded');
    assert.equal(returning.lastFrame.assembly.phase, 'layout');
    assert.equal(returning.getDiagnostics().errors.some((e) => e.phase === 'assembly-frame' && /layout exploded/.test(e.message)), true);
  } finally {
    returning.dispose();
  }
});

test('options.clearColor is injected into renderer.beginFrame for boot-owned frame ordering', async () => {
  const events = [];
  const stubAssembly = createStubAssemblyFactory({ events });
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><div style="width:20px;height:20px;background:#fff"></div></body></html>',
      mode: 'webgl2',
      clearColor: [0.1, 0.2, 0.3, 1],
      deps: { createAssembly: stubAssembly },
    },
  });
  try {
    await boot.init();
    assert.deepEqual(boot.clearColor, [0.1, 0.2, 0.3, 1]);
    assert.deepEqual(boot.getDiagnostics().clearColor, [0.1, 0.2, 0.3, 1]);
    const result = boot.render(7);
    assert.equal(result.rendered, true);
    const begin = stubAssembly.instances[0].record.beginFrameOptions[0];
    assert.deepEqual(begin.color, [0.1, 0.2, 0.3, 1]);
    assert.equal('clear' in begin, false, 'dom-ui keeps the default clear flag');
  } finally {
    boot.dispose();
  }
  const renderer = stubAssembly.instances[0].renderer;
  assert.equal(renderer.beginFrame.name, 'beginFrame', 'dispose restores the original renderer.beginFrame');
  assert.throws(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      baseUrl: undefined,
      options: { html: '<html></html>', clearColor: ['x', 0, 0, 1] },
    }),
    (err) => err.code === CODES.INVALID_OPTIONS,
  );
});
