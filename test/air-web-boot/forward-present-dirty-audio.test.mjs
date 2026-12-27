import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot, AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createAudioShim } from '../../src/air-audio/index.mjs';
import { hitTestDocument } from '../../src/air-input/hit-test.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const BASE = 'https://games.test/m552/index.html';

function expectBootError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected ${code} to be thrown`);
  assert.equal(caught.name, 'AirWebBootError', `expected AirWebBootError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.equal(caught.code, code);
  return caught;
}

function createBuiltInSpyPresenterFactory(config = {}) {
  const created = [];
  function createPresenter(presenterOptions) {
    const uploads = [];
    const draws = [];
    let ready = false;
    let width = 0;
    let height = 0;
    const presenter = {
      presenterOptions,
      uploads,
      draws,
      upload(target, uploadOptions) {
        uploads.push({ target, uploadOptions });
        if (config.neverReady) return { ok: true, uploaded: false, skipped: true };
        ready = true;
        width = target && typeof target.width === 'number' ? target.width : 0;
        height = target && typeof target.height === 'number' ? target.height : 0;
        return { ok: true, uploaded: true, skipped: false, width, height, texId: 1 };
      },
      getTextureInfo() {
        return { ready, handle: ready ? { mockTexture: true } : null, width, height, texId: ready ? 1 : null };
      },
      drawReady: () => ready,
      draw(ctx) {
        draws.push(ctx);
        if (ctx && typeof ctx.drawFn === 'function') {
          const out = ctx.drawFn({ mockTexture: true }, this.getTextureInfo(), ctx);
          return out === undefined ? { drawn: true } : out;
        }
        return { ok: true, mode: 'builtInQuad', via: 'builtInQuad' };
      },
      getStats() {
        return { uploadCalls: uploads.length, drawCalls: draws.length, disposed: false };
      },
      dispose() {},
    };
    if (config.builtIn !== false) presenter.drawBuiltIn = (ctx) => presenter.draw(ctx);
    created.push(presenter);
    return presenter;
  }
  createPresenter.created = created;
  return createPresenter;
}

// ---------------------------------------------------------------------------
// (1) New assembly/host option validation and forwarding
// ---------------------------------------------------------------------------

test('factory validates fontFaces/fontFamilies/images/decodeImage/layoutOptions/resourceMap/contextAttributes/canvas/gl/audio options', () => {
  const env = createFakeEnv().env;
  const bad = (options) => expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options }), CODES.INVALID_OPTIONS);
  bad({ fontFaces: 'nope' });
  bad({ fontFaces: [null] });
  bad({ fontFamilies: 42 });
  bad({ fontFamilies: [42] });
  bad({ fontFamilies: [{ fallback: 5 }, 7] });
  bad({ images: 42 });
  bad({ images: [{ src: '' }] });
  bad({ images: [{ src: 'x.png', filter: 'cubic' }] });
  bad({ decodeImage: 'nope' });
  bad({ layoutOptions: 'nope' });
  bad({ layoutOptions: [] });
  bad({ resourceMap: 'nope' });
  bad({ resourceMap: 7 });
  bad({ contextAttributes: 'nope' });
  bad({ contextAttributes: [] });
  bad({ canvas: 'nope' });
  bad({ canvas: [] });
  bad({ gl: 'nope' });
  bad({ audio: 'yes' });
  bad({ audio: [] });
  bad({ installAudio: 5 });

  const valid = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      fontFaces: [{ family: 'A', bytes: new Uint8Array([1, 2, 3]) }],
      fontFamilies: ['A', ['B'], { family: 'C' }],
      images: new Map([['a.png', 'a.png']]),
      decodeImage: () => ({ data: new Uint8Array(4), width: 1, height: 1 }),
      layoutOptions: { engine: 'js' },
      resourceMap: new Map([['pre', { page: 1 }]]),
      contextAttributes: { depth: true },
      canvas: { tagName: 'CANVAS' },
      gl: { __mock: true },
      audio: false,
      installAudio: {},
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  valid.dispose();
});

test('assembly receives fontFaces/fontFamilies/images/decodeImage/layoutOptions/resourceMap and host receives contextAttributes/canvas/gl', async () => {
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  const hostCalls = [];
  const ttf = buildTestTtf();
  const fontFaces = [{ family: 'Latin', bytes: ttf }, { family: 'Cjk', bytes: ttf, weight: 700 }];
  const fontFamilies = ['Latin', ['Cjk']];
  const images = [{ src: 'hero.png', filter: 'nearest' }];
  const decodeImage = () => ({ data: new Uint8Array(16), width: 2, height: 2 });
  const layoutOptions = { engine: 'js' };
  const resourceMap = new Map([['preloaded.png', { page: 7 }]]);
  const contextAttributes = { depth: true, antialias: false };
  const canvas = { id: 'injected-screen-canvas' };
  const gl = envBundle.gl;
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: () => Promise.resolve('<html><body><p>x</p></body></html>'),
    options: {
      fontFaces,
      fontFamilies,
      images,
      decodeImage,
      layoutOptions,
      resourceMap,
      contextAttributes,
      canvas,
      gl,
      deps: {
        createBrowserHost(env, hostOptions) {
          hostCalls.push({ env, hostOptions });
          return hostBundle.host;
        },
        createAssembly: stubAssembly,
      },
    },
  });
  try {
    await boot.init();
    assert.equal(hostCalls.length, 1);
    assert.equal(hostCalls[0].env, envBundle.env);
    assert.deepEqual(hostCalls[0].hostOptions, { contextAttributes, canvas, gl });
    const assemblyOptions = stubAssembly.instances[0].record.options;
    assert.equal(assemblyOptions.fontFaces, fontFaces);
    assert.equal(assemblyOptions.fontFamilies, fontFamilies);
    assert.equal(assemblyOptions.images, images);
    assert.equal(assemblyOptions.decodeImage, decodeImage);
    assert.equal(assemblyOptions.layoutOptions, layoutOptions);
    assert.ok(assemblyOptions.resourceMap instanceof Map, 'boot passes its live resource map');
    assert.equal(assemblyOptions.resourceMap.get('preloaded.png').page, 7, 'caller resourceMap entries seed the live map');
    assert.equal(assemblyOptions.env, envBundle.env);
  } finally {
    boot.dispose();
  }
});

test('real assembly receives fontFaces/fontFamilies/images/decodeImage and registers both faces plus decoded image texture', async () => {
  const ttf = buildTestTtf();
  const html = [
    '<html><head><style>#txt{font-family: TestSans; font-size: 20px; color: #ffffff; width: 200px; height: 40px}</style></head>',
    '<body><div id="txt">A</div><img id="pic" src="hero.png" style="width:20px;height:20px"><script>noop</script></body></html>',
  ].join('');
  const decodeCalls = [];
  const decodeImage = (input, descriptor) => {
    decodeCalls.push({ input, src: descriptor ? descriptor.src : null });
    return { data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 };
  };
  const fontFaces = [
    { family: 'TestSans', bytes: ttf },
    { family: 'TestCjk', bytes: ttf, weight: 700 },
  ];
  const fontFamilies = ['TestSans', ['TestCjk']];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const evaluator = createRecordingEvaluator();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    options: {
      html,
      evaluator: evaluator.evaluate,
      fontFaces,
      fontFamilies,
      images: [{ src: 'hero.png', filter: 'nearest' }],
      decodeImage,
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'dom-ui');
    assert.equal(boot.runtimeHandle.fontState, 'loaded', 'multi-face font registration completed through boot');
    assert.equal(envBundle.fontFaces.length, 2, 'both configured font faces reached the host FontFace registration');
    assert.deepEqual(envBundle.fontFaces.map((face) => face.family).sort(), ['TestCjk', 'TestSans']);
    assert.equal(boot.runtimeHandle.imageState, 'ready', 'image descriptors decoded before ready resolved');
    assert.equal(decodeCalls.length, 1);
    assert.equal(decodeCalls[0].src, 'hero.png');
    const merged = boot.runtimeHandle.resourceMap;
    const heroEntry = merged instanceof Map ? merged.get('hero.png') : (merged ? merged['hero.png'] : null);
    assert.ok(heroEntry, 'decoded image registered in the merged resource map');
    assert.equal(heroEntry.page, IMAGE_PAGE_BASE);
    assert.equal(heroEntry.width, 2);
    assert.equal(heroEntry.height, 2);

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.ok(first.assembly.drawnGlyphs > 0, `expected glyphs from the forwarded faces, got ${first.assembly.drawnGlyphs}`);
    const diag = boot.getDiagnostics();
    assert.equal(diag.assembly.fontState, 'loaded');
    assert.equal(diag.assembly.stats.images.loaded, 1);
    assert.equal(diag.assembly.stats.images.requested, 1);
    assert.equal(diag.assembly.stats.textures.imageTextures, 1);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
  assert.equal(envBundle.fontFaces[0].status, 'loaded');
});

// ---------------------------------------------------------------------------
// (2) Default built-in presenter draw path (presenter.draw(presentCtx))
// ---------------------------------------------------------------------------

test('canvas2d without present hook calls presenter.draw(presentCtx) built-in draw with the documented context', async () => {
  const html = '<html><body><canvas id="game" width="32" height="16"></canvas><div style="width:20px;height:10px"></div></body></html>';
  const envBundle = createFakeEnv();
  const presenterFactory = createBuiltInSpyPresenterFactory();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html,
      deps: { createAssembly: stubAssembly, createPresenter: presenterFactory },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'canvas2d');
    const presenter = boot.presenter;
    assert.ok(presenter);
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, true);
    assert.equal(presenter.draws.length, 1, 'built-in default present called presenter.draw once');
    const ctx = presenter.draws[0];
    assert.equal(ctx.presenter, presenter);
    assert.equal(ctx.handle, boot.runtimeHandle);
    assert.equal(ctx.renderer, boot.runtimeHandle.renderer);
    assert.equal(ctx.gl, envBundle.gl);
    assert.equal(ctx.backend, boot.canvasBackend);
    assert.equal(ctx.doc, boot.doc);
    assert.equal(ctx.mode, 'canvas2d');
    assert.equal(ctx.timestamp, 16);
    assert.equal(ctx.frameIndex, 1);
    assert.deepEqual(ctx.viewport, { width: 640, height: 480, dpr: 1 });
    assert.equal(ctx.info.ready, true);
    assert.equal(ctx.info.width, 32);
    assert.equal(ctx.info.height, 16);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.presentCalls, 1);
    assert.equal(diag.frames.presentedFrames, 1);
    assert.equal(diag.frames.presentSkipped, 0);
  } finally {
    boot.dispose();
  }
});

test('explicit present hook and drawGameTexture keep precedence over the built-in default path', async () => {
  const html = '<html><body><canvas id="game" width="16" height="8"></canvas></body></html>';
  const hookCalls = [];
  const presenterFactory = createBuiltInSpyPresenterFactory();
  const hookBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      present(ctx) { hookCalls.push(ctx); },
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: presenterFactory },
    },
  });
  try {
    await hookBoot.init();
    hookBoot.render(10);
    assert.equal(hookCalls.length, 1);
    assert.equal(presenterFactory.created[0].draws.length, 0, 'built-in default draw did not run when options.present exists');
  } finally {
    hookBoot.dispose();
  }

  const drawFnCalls = [];
  const drawFnFactory = createBuiltInSpyPresenterFactory();
  const drawFnBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      drawGameTexture(handle, info, opts) {
        drawFnCalls.push({ handle, info, opts });
        return { drew: true };
      },
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: drawFnFactory },
    },
  });
  try {
    await drawFnBoot.init();
    drawFnBoot.render(11);
    assert.equal(drawFnCalls.length, 1);
    assert.equal(drawFnBoot.presenter.draws.length, 1, 'drawGameTexture path delegates through presenter.draw({ drawFn })');
    assert.equal(typeof drawFnBoot.presenter.draws[0].drawFn, 'function');
    assert.equal(drawFnBoot.presenter.draws[0].presenter, undefined, 'built-in presentCtx path not used');
  } finally {
    drawFnBoot.dispose();
  }
});

test('presentSkipped semantics preserved when presenter lacks built-in draw or texture is not ready', async () => {
  const html = '<html><body><canvas id="game" width="16" height="8"></canvas></body></html>';
  const plainFactory = createBuiltInSpyPresenterFactory({ builtIn: false });
  const plainBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: plainFactory },
    },
  });
  try {
    await plainBoot.init();
    const result = plainBoot.render(12);
    assert.equal(result.rendered, true);
    assert.equal(plainBoot.presenter.draws.length, 0, 'presenter without drawBuiltIn/drawQuad/present never takes the default built-in path');
    assert.equal(plainBoot.getDiagnostics().frames.presentCalls, 0);
    assert.equal(plainBoot.getDiagnostics().frames.presentSkipped, 1);
  } finally {
    plainBoot.dispose();
  }

  const notReadyFactory = createBuiltInSpyPresenterFactory({ neverReady: true });
  const notReadyBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: notReadyFactory },
    },
  });
  try {
    await notReadyBoot.init();
    const result = notReadyBoot.render(13);
    assert.equal(result.rendered, true);
    assert.equal(result.uploaded, false);
    assert.equal(notReadyBoot.presenter.draws.length, 0, 'built-in draw waits for a ready texture');
    assert.equal(notReadyBoot.getDiagnostics().frames.presentCalls, 0);
    assert.equal(notReadyBoot.getDiagnostics().frames.presentSkipped, 1);
  } finally {
    notReadyBoot.dispose();
  }

  // Existing stub presenter (no built-in capability) with no hooks keeps skipping.
  const events = [];
  const stubPresenter = createStubPresenterFactory({ events });
  const stubBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      deps: { createAssembly: createStubAssemblyFactory({ events }), createPresenter: stubPresenter },
    },
  });
  try {
    await stubBoot.init();
    stubBoot.render(14);
    assert.equal(events.includes('presenter:draw'), false);
    assert.equal(stubBoot.getDiagnostics().frames.presentSkipped, 1);
  } finally {
    stubBoot.dispose();
  }
});

test('real presenter default built-in draw keeps working on render-only canvas2d frames while skipping style and layout', async () => {
  const html = '<html><body><canvas id="game" width="48" height="24"></canvas><div style="width:80px;height:30px;background:#00ff00"></div><script>loop</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const ctx = win.document.getElementById('game').getContext('2d');
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, 48, 24);
      win.__loop = () => {
        win.requestAnimationFrame(win.__loop);
      };
      win.requestAnimationFrame(win.__loop);
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'canvas2d');
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.uploaded, true);
    assert.equal(boot.runtimeHandle.getStats().layoutCount, 1);
    assert.equal(boot.presenter.getStats().builtInDrawCalls, 1);
    const resolver = boot.runtimeHandle.styleResolver;
    resolver.resetStats();

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.assembly.renderOnly, true, 'game rAF tick redraw uses the M547 render-only frame');
    assert.equal(second.uploaded, false, 'canvas pixels unchanged, upload skipped');
    assert.equal(boot.runtimeHandle.getStats().renderOnlyFrames, 1);
    assert.equal(boot.runtimeHandle.getStats().layoutCount, 1, 'layout did not re-run on the render-only frame');
    assert.equal(resolver.stats.recomputedCount, 0, 'style resolution did not re-run on the render-only frame');
    assert.equal(boot.presenter.getStats().builtInDrawCalls, 2, 'built-in presenter drew again on the render-only frame');
    assert.equal(
      gl.state.draws.filter((draw) => draw.type === 'drawArrays' && draw.mode === gl.TRIANGLE_STRIP && draw.count === 4).length,
      2,
      'two TRIANGLE_STRIP(4) built-in quad draws submitted on the shared GL context',
    );
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.presentCalls, 2);
    assert.equal(diag.frames.presentSkipped, 0);
    assert.equal(diag.frames.presentErrors, 0);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (3) Runtime render-only dirty + fallback, layout box query + fallback
// ---------------------------------------------------------------------------

test('webgl2-3d overlay redraws call runtime.markRenderOnlyDirty and skip style/layout until a live DOM mutation arrives', async () => {
  const html = [
    '<html><body><canvas id="gl" width="300" height="150"></canvas>',
    '<div id="hud" style="width:60px;height:20px;background:#00ff00"></div><script>start</script></body></html>',
  ].join('');
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gameGl = record.win.document.getElementById('gl').getContext('webgl2');
    },
  });
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    shaperWasmBytes: WASM,
    options: { html, evaluator: evaluator.evaluate },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2-3d');
    const runtime = boot.runtimeHandle.runtime;
    const resolver = boot.runtimeHandle.styleResolver;
    const first = boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.assembly.renderOnly, false, 'first frame is a normal mount/layout frame');
    assert.equal(runtime.getStats().layoutCount, 1);
    resolver.resetStats();
    const drawsAfterFirst = gl.callsOf('drawArraysInstanced').length;

    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.assembly.renderOnly, true, 'M547 render-only frame on the shared 3D overlay');
    const statsAfterSecond = runtime.getStats();
    assert.equal(statsAfterSecond.renderOnlyFrames, 1);
    assert.equal(statsAfterSecond.renderOnlyRequests, 2, 'both presented frames requested render-only redraw (the mount frame already had pending full/layout dirty state)');
    assert.equal(statsAfterSecond.renderOnlyDirty, false);
    assert.equal(statsAfterSecond.layoutCount, 1, 'layout was not re-run');
    assert.equal(resolver.stats.recomputedCount, 0, 'style resolution was not re-run');
    assert.equal(second.assembly.layoutMs, null, 'render-only frame reports no layout time');
    assert.ok(gl.callsOf('drawArraysInstanced').length > drawsAfterFirst, 'overlay was still drawn');

    const third = boot.render(48);
    assert.equal(third.rendered, true);
    assert.equal(third.assembly.renderOnly, true);
    assert.equal(runtime.getStats().renderOnlyFrames, 2);
    assert.equal(runtime.getStats().layoutCount, 1);
    assert.equal(resolver.stats.recomputedCount, 0);

    // A live DOM mutation queued before the frame still runs style + layout (render-only never narrows dirty state).
    const hud = boot.doc.getElementById('hud');
    hud.style.width = '140px';
    const fourth = boot.render(64);
    assert.equal(fourth.rendered, true);
    assert.equal(fourth.assembly.renderOnly, false, 'dirty live mutation forces a full layout frame');
    assert.equal(runtime.getStats().layoutCount, 2);
    assert.ok(resolver.stats.recomputedCount > 0, 'style resolution re-ran for the mutated node');
    assert.equal(hud.clientWidth, 140);
  } finally {
    boot.dispose();
  }
});

function createRuntimeProbeAssemblyFactory(runtimeFactory) {
  const base = createStubAssemblyFactory();
  const handles = [];
  async function createAssembly(assemblyOptions) {
    const handle = await base(assemblyOptions);
    handle.runtime = runtimeFactory(handle);
    handles.push(handle);
    return handle;
  }
  createAssembly.instances = handles;
  return createAssembly;
}

test('markRenderOnlyDirty falls back to STYLE-only root dirty when unsupported, rejected or throwing', async () => {
  const html = '<html><body><div id="hud">hud</div></body></html>';

  // Case 1: runtime has no markRenderOnlyDirty -> previous handleDirty STYLE-mask root mark.
  const dirtyCalls = [];
  const noRenderOnly = createRuntimeProbeAssemblyFactory(() => ({
    handleDirty(records) {
      dirtyCalls.push(records.map((record) => ({ node: record.node, mask: record.mask })));
      return { accepted: records.length, dirtyNodes: records.length };
    },
  }));
  const boot1 = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: { html, mode: 'webgl2-3d', deps: { createAssembly: noRenderOnly } },
  });
  try {
    await boot1.init();
    boot1.render(10);
    boot1.render(20);
    const root = noRenderOnly.instances[0].root;
    assert.equal(dirtyCalls.length, 2, 'fallback root dirty marked on both frames');
    for (const records of dirtyCalls) {
      assert.equal(records.length, 1);
      assert.equal(records[0].node, root);
      assert.equal(records[0].mask, DIRTY.STYLE);
    }
  } finally {
    boot1.dispose();
  }

  // Case 2: runtime.markRenderOnlyDirty rejects (accepted:false) -> fallback root dirty.
  const rejectedCalls = [];
  const rejectedReasons = [];
  const rejectedAssembly = createRuntimeProbeAssemblyFactory(() => ({
    markRenderOnlyDirty(reason) {
      rejectedReasons.push(reason);
      return { accepted: false, renderOnly: true, scheduled: false };
    },
    handleDirty(records) {
      rejectedCalls.push(records.map((record) => ({ node: record.node, mask: record.mask })));
      return { accepted: records.length, dirtyNodes: records.length };
    },
  }));
  const boot2 = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: { html, mode: 'webgl2-3d', deps: { createAssembly: rejectedAssembly } },
  });
  try {
    await boot2.init();
    boot2.render(11);
    assert.equal(rejectedReasons.length, 1);
    assert.equal(rejectedReasons[0], 'webgl2-3d-overlay');
    assert.equal(rejectedCalls.length, 1);
    assert.equal(rejectedCalls[0][0].mask, DIRTY.STYLE);
  } finally {
    boot2.dispose();
  }

  // Case 3: runtime.markRenderOnlyDirty throws -> error recorded, fallback root dirty still runs.
  const throwingCalls = [];
  const throwingAssembly = createRuntimeProbeAssemblyFactory(() => ({
    markRenderOnlyDirty() {
      throw new Error('render-only unavailable');
    },
    handleDirty(records) {
      throwingCalls.push(records.map((record) => ({ node: record.node, mask: record.mask })));
      return { accepted: records.length, dirtyNodes: records.length };
    },
  }));
  const boot3 = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: { html, mode: 'webgl2-3d', deps: { createAssembly: throwingAssembly } },
  });
  try {
    await boot3.init();
    boot3.render(12);
    assert.equal(throwingCalls.length, 1);
    assert.equal(throwingCalls[0][0].mask, DIRTY.STYLE);
    assert.ok(boot3.getDiagnostics().errors.some((e) => e.phase === 'dirty-mark' && /render-only unavailable/.test(e.message)));
  } finally {
    boot3.dispose();
  }

  // Case 4: runtime.markRenderOnlyDirty accepts -> root dirty fallback is NOT used.
  const acceptedCalls = [];
  const acceptedReasons = [];
  const acceptedAssembly = createRuntimeProbeAssemblyFactory(() => ({
    markRenderOnlyDirty(reason) {
      acceptedReasons.push(reason);
      return { accepted: true, renderOnly: true, scheduled: true };
    },
    handleDirty(records) {
      acceptedCalls.push(records);
      return { accepted: records.length, dirtyNodes: records.length };
    },
  }));
  const boot4 = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: { html, mode: 'webgl2-3d', deps: { createAssembly: acceptedAssembly } },
  });
  try {
    await boot4.init();
    boot4.render(13);
    assert.deepEqual(acceptedReasons, ['webgl2-3d-overlay']);
    assert.equal(acceptedCalls.length, 0, 'STYLE-mask root dirty is not emitted when render-only is accepted');
  } finally {
    boot4.dispose();
  }
});

test('layout feedback prefers runtime.getLayoutBox over captured layout maps', () => {
  const live = buildDocumentFromHtml('<html><body><div id="a"></div></body></html>');
  const asm = buildDocumentFromHtml('<html><body><div id="a"></div></body></html>');
  const liveA = live.getElementById('a');
  const asmA = asm.getElementById('a');
  const runtimeCalls = [];
  const feedback = createLayoutFeedback({
    doc: live,
    resolveNode: (node) => (node === liveA ? asmA : null),
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
  });
  feedback.attach();
  const engine = {
    layoutTree() {
      return { nodes: new Map([[asmA, { x: 1, y: 1, w: 5, h: 5 }]]) };
    },
  };
  feedback.attachAssembly({
    doc: asm,
    layoutEngine: engine,
    runtime: {
      getLayoutBox(node) {
        runtimeCalls.push(node);
        return node === asmA ? { x: 9, y: 8, w: 30, h: 20, contentW: 28 } : null;
      },
    },
  });
  engine.layoutTree();
  const rect = feedback.getRect(liveA);
  assert.deepEqual(runtimeCalls, [asmA]);
  assert.deepEqual(rect, {
    x: 9, y: 8, width: 30, height: 20, left: 9, top: 8, right: 39, bottom: 28, clipRect: null,
  });
  const stats = feedback.getStats();
  assert.equal(stats.runtimeQuery, true);
  assert.equal(stats.runtimeQueries, 1);
  assert.equal(stats.runtimeHits, 1);
  assert.ok(stats.captures >= 1);
  assert.equal(rect.width, 30, 'runtime box preferred over the captured 5px box');
  feedback.detach();
  assert.equal(feedback.getStats().runtimeQuery, false);
});

test('layout feedback uses runtime.layoutBoxes when getLayoutBox is absent and invalidates its cache on layout passes', () => {
  const live = buildDocumentFromHtml('<html><body><div id="b"></div></body></html>');
  const asm = buildDocumentFromHtml('<html><body><div id="b"></div></body></html>');
  const liveB = live.getElementById('b');
  const asmB = asm.getElementById('b');
  let boxMap = new Map([[asmB, { x: 2, y: 3, w: 40, h: 10 }]]);
  let layoutBoxesCalls = 0;
  const engine = {
    layoutTree() {
      return { nodes: boxMap };
    },
  };
  const feedback = createLayoutFeedback({
    doc: live,
    resolveNode: (node) => (node === liveB ? asmB : null),
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: asm,
    layoutEngine: engine,
    runtime: {
      layoutBoxes() {
        layoutBoxesCalls += 1;
        return new Map(boxMap);
      },
    },
  });
  engine.layoutTree();
  const first = feedback.getRect(liveB);
  assert.equal(first.width, 40);
  assert.equal(first.x, 2);
  assert.equal(feedback.getRect(liveB).width, 40);
  assert.equal(layoutBoxesCalls, 1, 'layoutBoxes snapshot cached across lookups between layout passes');

  boxMap = new Map([[asmB, { x: 4, y: 5, w: 60, h: 12 }]]);
  engine.layoutTree();
  const second = feedback.getRect(liveB);
  assert.equal(second.width, 60, 'layout pass invalidated the cached layoutBoxes snapshot');
  assert.equal(layoutBoxesCalls, 2);
  const stats = feedback.getStats();
  assert.equal(stats.runtimeQuery, true);
  assert.equal(stats.runtimeHits, 3);
  feedback.detach();
});

test('layout feedback falls back to captured layout maps with structural pairing when runtime query is absent', () => {
  const live = buildDocumentFromHtml('<html><body><div id="c"></div></body></html>');
  const asm = buildDocumentFromHtml('<html><body><div id="c"></div></body></html>');
  const liveC = live.getElementById('c');
  const asmC = asm.getElementById('c');
  const engine = {
    layoutTree() {
      return { nodes: new Map([[asmC, { x: 7, y: 8, w: 9, h: 10 }]]) };
    },
  };
  const feedback = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({ doc: asm, layoutEngine: engine });
  engine.layoutTree();
  const rect = feedback.getRect(liveC);
  assert.deepEqual(rect, {
    x: 7, y: 8, width: 9, height: 10, left: 7, top: 8, right: 16, bottom: 18, clipRect: null,
  });
  const stats = feedback.getStats();
  assert.equal(stats.runtimeQuery, false);
  assert.equal(stats.runtimeHits, 0);
  assert.ok(stats.hits >= 1);
  assert.ok(stats.pairedNodes >= 1, 'structural pairing fallback paired live document nodes');
  feedback.detach();
});

test('real assembly layout feedback reports runtime box queries including post-init dynamic nodes', async () => {
  const html = '<html><body><div id="box" style="width:100px;height:40px;background:#ff0000"></div></body></html>';
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: () => Promise.resolve(html),
    shaperWasmBytes: WASM,
  });
  try {
    await boot.init();
    assert.equal(boot.layout.getStats().runtimeQuery, true);
    boot.render(16);
    const box = boot.doc.getElementById('box');
    const rect = boot.layout.getRect(box);
    const asmBox = boot.documentSync.resolveAssemblyNode(box);
    const runtimeBox = boot.runtimeHandle.runtime.getLayoutBox(asmBox);
    assert.ok(runtimeBox, 'runtime getLayoutBox returned a box after the layout pass');
    assert.deepEqual(rect, {
      x: runtimeBox.x,
      y: runtimeBox.y,
      width: runtimeBox.w,
      height: runtimeBox.h,
      left: runtimeBox.x,
      top: runtimeBox.y,
      right: runtimeBox.x + runtimeBox.w,
      bottom: runtimeBox.y + runtimeBox.h,
      clipRect: null,
    });
    const statsAfterFirst = boot.layout.getStats();
    assert.ok(statsAfterFirst.runtimeQueries >= 1);
    assert.ok(statsAfterFirst.runtimeHits >= 1);

    const added = boot.doc.createElement('div');
    added.id = 'added';
    added.style.cssText = 'width:50px;height:20px;background:#00ff00';
    boot.doc.body.appendChild(added);
    boot.render(32);
    const addedRect = boot.layout.getRect(added);
    assert.ok(addedRect, 'post-init node got a runtime layout box through doc-sync pairing');
    assert.equal(addedRect.width, 50);
    assert.equal(addedRect.height, 20);
    const addedAsm = boot.documentSync.resolveAssemblyNode(added);
    assert.ok(addedAsm);
    const addedRuntimeBox = boot.runtimeHandle.runtime.getLayoutBox(addedAsm);
    assert.ok(addedRuntimeBox);
    assert.equal(addedRuntimeBox.w, 50);
    assert.equal(addedRuntimeBox.h, 20);
    const statsAfterAdded = boot.layout.getStats();
    assert.ok(statsAfterAdded.runtimeHits > statsAfterFirst.runtimeHits, 'dynamic node lookup hit the runtime box query');
  } finally {
    boot.dispose();
  }
});

test('real assembly runtime layout hits preserve ancestor clipRect so clipped children stay unhittable outside the overflow box', async () => {
  const html = [
    '<html><body>',
    '<div id="clip" style="overflow:hidden;width:100px;height:50px;position:relative">',
    '<div id="visible" style="position:absolute;top:0px;left:30px;width:20px;height:20px"></div>',
    '<div id="inner" style="position:absolute;top:200px;left:0px;width:80px;height:40px"></div>',
    '</div>',
    '</body></html>',
  ].join('');
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: () => Promise.resolve(html),
    shaperWasmBytes: WASM,
  });
  try {
    await boot.init();
    assert.equal(boot.layout.getStats().runtimeQuery, true, 'real M547 runtime layout query active');
    boot.render(16);
    const inner = boot.doc.getElementById('inner');
    const visible = boot.doc.getElementById('visible');
    assert.ok(inner && visible, 'overflow fixture nodes present');
    const innerRect = boot.layout.getRect(inner);
    assert.ok(innerRect, 'inner rect returned through the live layout provider');
    assert.ok(innerRect.clipRect, 'runtime hit preserves clipRect from the captured layout snapshot');
    assert.ok(innerRect.clipRect.width > 0 && innerRect.clipRect.width <= 100);
    assert.ok(innerRect.clipRect.height > 0 && innerRect.clipRect.height <= 50);
    const clippedHit = hitTestDocument({ doc: boot.doc, x: 10, y: 210 });
    assert.equal(
      clippedHit && clippedHit.target && clippedHit.target.id,
      null,
      'child positioned outside the overflow:hidden box is not hittable',
    );
    const visibleHit = hitTestDocument({ doc: boot.doc, x: 40, y: 10 });
    assert.ok(visibleHit && visibleHit.target, 'visible sibling inside the clip box is hittable');
    assert.equal(visibleHit.target.id, 'visible');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// (4) Optional audio shim
// ---------------------------------------------------------------------------

test('options.audio installs the air-audio shim on the virtual window before scripts run and disposes on dispose', async () => {
  const seen = {};
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      seen.audioContextType = typeof win.AudioContext;
      seen.webkitType = typeof win.webkitAudioContext;
      const ctx = new win.AudioContext();
      seen.sampleRate = ctx.sampleRate;
      win.__audioCtx = ctx;
      win.__gain = ctx.createGain();
      win.__gain.connect(ctx.destination);
    },
  });
  const envBundle = createFakeEnv();
  const stubAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>audio</p><script>audio</script></body></html>',
      evaluator: evaluator.evaluate,
      audio: true,
      deps: { createAssembly: stubAssembly },
    },
  });
  let shim = null;
  try {
    await boot.init();
    assert.equal(seen.audioContextType, 'function', 'AudioContext installed before game scripts evaluated');
    assert.equal(seen.webkitType, 'function', 'webkitAudioContext installed before game scripts evaluated');
    assert.equal(seen.sampleRate, 48000);
    assert.ok(boot.audio, 'boot.audio exposes the installed shim');
    assert.equal(boot.audioInstalled, true);
    shim = boot.audio;
    assert.ok(boot.window.__audioCtx && typeof boot.window.__audioCtx.createGain === 'function');
    const diag = boot.getDiagnostics();
    assert.deepEqual(diag.audio, {
      enabled: true,
      installed: true,
      disposed: false,
      contextCount: 1,
      nodeCount: 2,
      bufferCount: 0,
      edgeCount: 1,
    });
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
  assert.equal(shim.disposed, true, 'air-audio shim disposed with boot');
  assert.equal(boot.audio, null);
  assert.equal(boot.audioInstalled, false);
  assert.equal(boot.window.AudioContext, undefined, 'AudioContext uninstalled from the virtual window');
  assert.equal(boot.window.webkitAudioContext, undefined, 'webkitAudioContext uninstalled from the virtual window');
  assert.equal(typeof boot.window.__audioCtx.createGain, 'function', 'existing contexts remain readable after boot dispose');
  const diagAfter = boot.getDiagnostics();
  assert.equal(diagAfter.audio.enabled, true);
  assert.equal(diagAfter.audio.installed, false);
  assert.equal(diagAfter.audio.disposed, true);
  assert.equal(diagAfter.audio.contextCount, 1, 'final audio diagnostics snapshot kept after dispose');
});

test('options.installAudio aliases options.audio, forwards shim options, and audio:false disables install', async () => {
  const envBundle = createFakeEnv();
  const seenOptions = [];
  const realCreateShim = createAudioShim;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const ctx = new record.win.AudioContext();
      record.win.__rate = ctx.sampleRate;
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><script>audio</script></body></html>',
      evaluator: evaluator.evaluate,
      installAudio: { sampleRate: 44100, decodeAudioData: () => ({ duration: 0.5 }) },
      deps: {
        createAssembly: createStubAssemblyFactory(),
        createAudioShim(opts) {
          seenOptions.push(opts);
          return realCreateShim(opts);
        },
      },
    },
  });
  try {
    await boot.init();
    assert.equal(seenOptions.length, 1);
    assert.equal(seenOptions[0].env, envBundle.env, 'injected env forwarded to the audio shim');
    assert.equal(seenOptions[0].sampleRate, 44100);
    assert.equal(typeof seenOptions[0].decodeAudioData, 'function');
    assert.equal(boot.window.__rate, 44100);
    assert.equal(boot.getDiagnostics().audio.installed, true);
  } finally {
    boot.dispose();
  }

  const disabledEvaluator = createRecordingEvaluator();
  const audioFalseBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>x</p></body></html>',
      evaluator: disabledEvaluator.evaluate,
      audio: false,
      installAudio: true,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await audioFalseBoot.init();
    assert.equal(audioFalseBoot.window.AudioContext, undefined, 'audio:false takes precedence over installAudio');
    assert.equal(audioFalseBoot.audio, null);
    assert.deepEqual(audioFalseBoot.getDiagnostics().audio, {
      enabled: false, installed: false, disposed: false,
      contextCount: 0, nodeCount: 0, bufferCount: 0, edgeCount: 0,
    });
  } finally {
    audioFalseBoot.dispose();
  }

  const disabledObjectBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>x</p></body></html>',
      audio: { enabled: false },
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await disabledObjectBoot.init();
    assert.equal(disabledObjectBoot.window.AudioContext, undefined);
    assert.equal(disabledObjectBoot.getDiagnostics().audio.enabled, false);
  } finally {
    disabledObjectBoot.dispose();
  }
});

test('audio shim creation, missing installOn and installOn failures fail closed with AUDIO_FAILED and clean up', async () => {
  const makeBoot = (deps) => createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html: '<html><body><p>audio-fail</p></body></html>',
      audio: true,
      deps: { createAssembly: createStubAssemblyFactory(), ...deps },
    },
  });

  const createFailBoot = makeBoot({
    createAudioShim() {
      throw new Error('shim ctor boom');
    },
  });
  await assert.rejects(createFailBoot.init(), (err) => {
    assert.equal(err.code, CODES.AUDIO_FAILED);
    assert.match(err.message, /shim ctor boom/);
    return true;
  });
  assert.equal(createFailBoot.state, 'failed');
  assert.ok(createFailBoot.getDiagnostics().errors.some((e) => e.code === CODES.AUDIO_FAILED));
  assert.equal(createFailBoot.window.AudioContext, undefined);
  assert.equal(createFailBoot.doc._layoutProvider, null);
  createFailBoot.dispose();

  const missingShim = {
    disposed: false,
    dispose() { this.disposed = true; },
  };
  const missingBoot = makeBoot({ createAudioShim: () => missingShim });
  await assert.rejects(missingBoot.init(), (err) => {
    assert.equal(err.code, CODES.AUDIO_FAILED);
    assert.match(err.message, /installOn/);
    return true;
  });
  assert.equal(missingShim.disposed, true, 'shim created without installOn is disposed during cleanup');
  assert.equal(missingBoot.window.AudioContext, undefined);
  missingBoot.dispose();

  const installFailShim = {
    disposed: false,
    installOn() { throw new Error('sealed window'); },
    dispose() { this.disposed = true; },
    diagnostics() { return { disposed: this.disposed, contextCount: 0 }; },
  };
  const installFailBoot = makeBoot({ createAudioShim: () => installFailShim });
  await assert.rejects(installFailBoot.init(), (err) => {
    assert.equal(err.code, CODES.AUDIO_FAILED);
    assert.match(err.message, /sealed window/);
    return true;
  });
  assert.equal(installFailShim.disposed, true, 'shim whose installOn throws is disposed');
  const installFailDiag = installFailBoot.getDiagnostics();
  assert.equal(installFailDiag.audio.enabled, true);
  assert.equal(installFailDiag.audio.installed, false);
  assert.equal(installFailDiag.state, 'failed');
  installFailBoot.dispose();
});
