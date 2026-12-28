// M680 air-web-boot followups after M640 / M626 (pure Node, no browser):
// - C1: unseeded virtual clock memoizes its first read and stays pinned.
// - C2: virtual boot clock wins over options.clock on webhost performance.now.
// - C3: failed-init cleanup does not leave a non-disposed boot with a frozen clock.
// - P1: present hooks get the active render tick timestamp even when drawPlan has none.
// - P2: root pseudo items (body::after) stay in the UI suffix after present.
// - P3: sliceDrawPlanView remaps plan mirror arrays to the slice indices.
// - G1: insertOwnedResource refcounting + fail-closed resourceTarget helpers.
// - D1/D2: dispose completes and reports errors even when loader getStats throws.
// - D3: dispose during rAF/present and reentrant render fail closed cleanly.
// - Q1: frame queue drain stops invoking callbacks once disposed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createBootClock, createFrameQueue } from '../../src/air-web-boot/platform.mjs';
import { resourceTargetDelete, resourceTargetSetIfAbsent } from '../../src/air-web-boot/images.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  buildScenePassGraph,
  collectRootNodeIds,
  sliceDrawPlanView,
} from '../../src/air-web-boot/scene-pass-graph.mjs';

import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
  utf8Bytes,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="box">hi</div><script>run()</script></body></html>';
const CANVAS_HTML = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';

async function flushAsync(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(text) {
  const bytes = utf8Bytes(text);
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
  };
}

function createRecordingPipeline(options = {}) {
  const entries = new Map();
  const calls = { create: [], release: [] };
  const pipeline = {
    entries,
    calls,
    createImageTexture(spec) {
      calls.create.push({ ...spec });
      if (options.failCreate) throw new Error('upload failed');
      const existing = entries.get(spec.page);
      if (existing) return existing;
      const entry = { page: spec.page, width: spec.width, height: spec.height, texId: entries.size + 1 };
      entries.set(spec.page, entry);
      return entry;
    },
    getTexture(page) {
      const entry = entries.get(page);
      return entry ? { handle: entry.texId } : null;
    },
    releaseImageTexture(page) {
      calls.release.push(page);
      return entries.delete(page);
    },
  };
  return pipeline;
}

test('m680 C1: unseeded virtual clock memoizes the first source read and stays pinned', () => {
  let src = 3000;
  const clock = createBootClock({ now: () => src, virtual: true });
  assert.equal(clock.now(), 3000);
  src = 99999;
  assert.equal(clock.now(), 3000, 'virtual now() must not follow a moving source before the first tick');
  assert.deepEqual(clock.tick(), { timestamp: 3000, advanced: false, deltaMs: 0 });
  assert.equal(clock.tick(3100).timestamp, 3100);
  assert.equal(clock.tick().timestamp, 3100, 'no-arg virtual tick after a tick keeps the pinned instant');

  const clockWithSeed = createBootClock({ now: () => 500, virtual: true, startTime: 500 });
  clockWithSeed.setTime(200);
  assert.equal(clockWithSeed.tick().timestamp, 200, 'setTime before first tick pins subsequent no-arg ticks');

  // Existing contract preserved: explicit tick timestamps (incl. negative) still pass verbatim pre-tick.
  const explicit = createBootClock({ now: () => 100, virtual: true, startTime: 100 });
  assert.equal(explicit.tick(-5).timestamp, -5);
});

test('m680 C1 boot integration: virtualTime:true does not jump first render to a later source value', async () => {
  let envNow = 3000;
  const env = createFakeEnv().env;
  env.performance.now = () => envNow;
  const fired = [];
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      virtualTime: true,
      evaluator: createRecordingEvaluator({
        run(r) {
          r.win.setTimeout(() => fired.push(r.win.performance.now()), 50);
        },
      }).evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await boot.init();
    envNow = 99999;
    const first = boot.render();
    assert.equal(first.timestamp, 3000, 'first no-arg virtual render uses the init-pinned instant, not a late source jump');
    assert.deepEqual(fired, [], '50ms timer scheduled at 3000 has not reached its deadline at 3000');
    const next = boot.render(3050);
    assert.equal(next.timestamp, 3050, 'explicit render(3050) is not clamped by a bogus 99999 floor');
    assert.deepEqual(fired, [3050], 'timer fires on the tick crossing 3050');
    assert.equal(boot.getDiagnostics().clock.clampedTicks, 0);
  } finally {
    boot.dispose();
  }
});

test('m680 C2: virtualTime pins webhost performance.now even when options.clock is supplied (live keeps options.clock)', async () => {
  let ext = 5000;
  const virtualBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div>x</div></body></html>',
      mode: 'webgl2',
      virtualTime: 1000,
      clock: () => ext,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await virtualBoot.init();
    assert.equal(virtualBoot.now(), 1000);
    assert.equal(virtualBoot.window.performance.now(), 1000, 'webhost performance.now uses the pinned virtual clock, not options.clock');
    virtualBoot.render(1016);
    ext = 9000;
    assert.equal(virtualBoot.window.performance.now(), 1016, 'webhost performance.now stays on the last tick instant after external clock moves');
  } finally {
    virtualBoot.dispose();
  }

  const liveBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div>x</div></body></html>',
      mode: 'webgl2',
      clock: () => ext,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await liveBoot.init();
    assert.equal(liveBoot.window.performance.now(), 9000, 'live mode still honors caller options.clock on webhost');
    ext = 1234;
    assert.equal(liveBoot.window.performance.now(), 1234);
  } finally {
    liveBoot.dispose();
  }
});

test('m680 C3: failed init cleanup does not leave a non-disposed boot clock frozen', async () => {
  let src = 555;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div>x</div></body></html>',
      mode: 'webgl2',
      now: () => src,
      evaluator: createRecordingEvaluator().evaluate,
      deps: {
        createAssembly: async () => {
          boot.now();
          throw new Error('assembly factory boom');
        },
      },
    },
  });
  await assert.rejects(boot.init(), /assembly factory boom/);
  assert.equal(boot.disposed, false);
  assert.equal(boot.state, 'failed');
  src = 777;
  assert.equal(boot.now(), 777, 'boot.now() must not stay frozen at a pre-failure value when boot itself was not disposed');
  const clockDiag = boot.getDiagnostics().clock;
  if (clockDiag !== null) assert.equal(clockDiag.disposed, false);
  const dres = boot.dispose();
  assert.equal(dres.disposed, true);
  assert.equal(boot.getDiagnostics().clock.disposed, true, 'terminal dispose still freezes the clock');
});

test('m680 P1: present hook receives active tick timestamp when drawPlan lacks timestamps', async () => {
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, {});
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  const presents = [];
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      virtualTime: 2000,
      evaluator: createRecordingEvaluator().evaluate,
      present(ctx) { presents.push(ctx.timestamp); },
      deps: { createAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    boot.render();
    boot.render(2040);
    assert.deepEqual(presents, [2000, 2040], 'present hooks receive the pinned/ticked frame instant instead of null');
  } finally {
    boot.dispose();
  }
});

test('m680 P2: root ::before/::after pseudo items are excluded from the background prefix and stay after present', async () => {
  const htmlNode = { nodeId: 10, tagName: 'HTML', childNodes: [], parentNode: null };
  const bodyNode = { nodeId: 11, tagName: 'BODY', childNodes: [], parentNode: htmlNode };
  const canvasNode = { nodeId: 12, tagName: 'CANVAS', childNodes: [], parentNode: bodyNode };
  htmlNode.childNodes.push(bodyNode);
  bodyNode.childNodes.push(canvasNode);
  const doc = { documentElement: htmlNode, body: bodyNode };
  const items = [
    { nodeId: 10, role: 'background' },
    { nodeId: 11, role: 'background' },
    { nodeId: 11, role: 'background', pseudo: '::after' },
    { nodeId: 12, role: 'background' },
  ];
  const graph = buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvasNode, gameKind: '2d' });
  assert.equal(graph.insertionIndex, 2, 'body::after ends the below-canvas root prefix');
  const beforeGraph = buildScenePassGraph({
    doc,
    plan: { items: [{ nodeId: 11, role: 'background', pseudo: '::before' }, { nodeId: 11, role: 'background' }] },
    mainCanvas: canvasNode,
    gameKind: '2d',
  });
  assert.equal(beforeGraph.insertionIndex, 2, 'body::before paints below the game canvas node');

  let order = null;
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      const htmlId = handle.doc.documentElement.nodeId ?? handle.doc.documentElement.id;
      const bodyId = handle.doc.body.nodeId ?? handle.doc.body.id;
      const stride = INSTANCE_STRIDE_FLOATS;
      const planItems = [
        { nodeId: htmlId, role: 'background' },
        { nodeId: bodyId, role: 'background', pseudo: '::after' },
        { nodeId: 999999, role: 'box' },
      ];
      const plan = {
        items: planItems,
        instances: new Float32Array(planItems.length * stride),
        count: planItems.length,
        instanceCount: planItems.length,
      };
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: 3 }, { timestamp });
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  const trace = [];
  const wrappedCreateAssembly = async (opts) => {
    const handle = await createAssembly(opts);
    const originalDraw = handle.renderer.drawPlan;
    handle.renderer.drawPlan = (p, pk, ctx) => {
      trace.push({ kind: 'draw', nodeIds: p.items.map((i) => i.nodeId), pseudo: p.items.map((i) => i.pseudo || null) });
      return originalDraw.call(handle.renderer, p, pk, ctx);
    };
    return handle;
  };
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      present() { trace.push({ kind: 'present' }); },
      deps: { createAssembly: wrappedCreateAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(16).rendered, true);
    order = trace;
    assert.equal(order.length, 3, 'root bg draw, present, suffix draw (body::after + UI) all ran');
    assert.equal(order[0].kind, 'draw');
    assert.deepEqual(order[0].pseudo, [null], 'only the element root background draws before present');
    assert.equal(order[1].kind, 'present', 'game canvas presents before body::after');
    assert.equal(order[2].kind, 'draw');
    assert.deepEqual(order[2].pseudo, ['::after', null], 'body::after paints in the suffix over the presented canvas');
  } finally {
    boot.dispose();
  }
});

test('m680 P3: sliceDrawPlanView remaps and filters mirror arrays consistently with itemCount', () => {
  const stride = INSTANCE_STRIDE_FLOATS;
  const plan = {
    items: [0, 1, 2, 3].map((i) => ({ nodeId: 10 + i, itemIndex: i, texOrAtlasPage: i % 2 })),
    boxes: [0, 1, 2, 3].map((i) => ({ itemIndex: i, tag: `b${i}` })),
    textRuns: [1, 3].map((i) => ({ instanceIndex: i, tag: `t${i}` })),
    images: [{ itemIndex: 0, tag: 'i0' }, { itemIndex: 3, tag: 'i3' }],
    backdropBlurs: [{ itemIndex: 2, tag: 'blur2' }],
    backgroundLayers: [
      { nodeId: 10, itemIndex: 0, layers: [{ itemIndex: 0 }, { itemIndex: 2 }] },
      { nodeId: 13, itemIndex: 3, layers: [{ itemIndex: 3 }] },
    ],
    instances: new Float32Array(4 * stride),
    count: 4,
    itemCount: 4,
  };
  const { plan: suffix } = sliceDrawPlanView(plan, null, 1, 3);
  assert.equal(suffix.itemCount, 2);
  assert.deepEqual(suffix.boxes.map((b) => b.itemIndex), [0, 1]);
  assert.deepEqual(suffix.boxes.map((b) => b.tag), ['b1', 'b2']);
  assert.deepEqual(suffix.textRuns.map((r) => r.instanceIndex), [0]);
  assert.deepEqual(suffix.images, [], 'images at indices 0 and 3 are outside [1, 3)');
  assert.deepEqual(suffix.backdropBlurs.map((b) => b.itemIndex), [1]);
  assert.equal(suffix.backgroundLayers.length, 1);
  assert.deepEqual(suffix.backgroundLayers[0].layers.map((l) => l.itemIndex), [1], 'only layer indices inside [1,3) survive');
  assert.equal(plan.boxes[0].itemIndex, 0, 'source plan mirrors are not mutated');
  assert.equal(plan.textRuns[1].instanceIndex, 3);
});

test('m680 G1: external deletion of a boot-owned resourceMap key does not corrupt refcount or leak pages', async () => {
  const pipeline = createRecordingPipeline();
  const env = createFakeEnv().env;
  env.fetch = () => Promise.resolve(bytesResponse('png-bytes'));
  env.decodeImage = () => Promise.resolve({ image: { ok: true }, width: 8, height: 8 });
  const inner = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><img id="a" src="a.png"><img id="b" src="a.png"></body></html>',
      evaluator: createRecordingEvaluator().evaluate,
      deps: {
        createAssembly: async (opts) => {
          const h = await inner(opts);
          h.textureManager = pipeline;
          return h;
        },
      },
    },
  });
  try {
    await boot.init();
    await flushAsync();
    boot.render(16);
    assert.equal(boot.getDiagnostics().imageResources.textures.pages, 1, 'one shared page for both images using a.png');
    assert.ok(boot.resourceMap.get('a.png'));

    // External writer removes the key from the shared map without informing boot bookkeeping.
    boot.resourceMap.delete('a.png');
    assert.equal(boot.resourceMap.has('a.png'), false);
    boot.render(32);
    assert.ok(boot.resourceMap.get('a.png'), 'boot restores its owned entry on the next sync');
    assert.equal(boot.getDiagnostics().imageResources.textures.pages, 1);

    // Removing all <img> elements prunes both keys; the page must be released, not leaked.
    boot.doc.getElementById('a').remove();
    boot.doc.getElementById('b').remove();
    boot.render(48);
    const tex = boot.getDiagnostics().imageResources.textures;
    assert.equal(tex.pages, 0, 'page released after all keys pruned (pre-fix refcount leak left pages=1)');
    assert.equal(pipeline.entries.size, 0, 'pipeline texture binding released');

    // Foreign overwrite of a boot-owned key: boot reclaims ownership while active, and once
    // removed from DOM, prune releases its own page without deleting a foreign replacement entry.
    boot.doc.body.appendChild((() => {
      const el = boot.doc.createElement('img');
      el.setAttribute('id', 'c');
      el.setAttribute('src', 'c.png');
      return el;
    })());
    await flushAsync();
    boot.render(64);
    const cRes = boot.resourceMap.get('c.png');
    assert.ok(cRes, 'c.png synced');
    const foreign = { foreign: true };
    boot.resourceMap.set('c.png', foreign);
    boot.doc.getElementById('c').remove();
    boot.render(80);
    assert.equal(boot.resourceMap.get('c.png'), foreign, 'prune leaves an externally replaced foreign target entry intact');
    assert.equal(boot.getDiagnostics().imageResources.textures.pages, 0, 'boot page for c.png released');
  } finally {
    boot.dispose();
  }
});

test('m680 G1: resourceTarget helpers fail closed and non-extensible targets do not fail frames or leak pages', async () => {
  const nonExt = Object.preventExtensions({ keep: 1 });
  assert.equal(resourceTargetSetIfAbsent(nonExt, 'added', 2), false, 'preventExtensions target fails closed to false');
  assert.equal(resourceTargetDelete(nonExt, 'keep'), true);
  const frozen = Object.freeze({ keep: 1 });
  assert.equal(resourceTargetSetIfAbsent(frozen, 'added', 2), false);
  assert.equal(resourceTargetDelete(frozen, 'keep'), false);
  const nonConfig = {};
  Object.defineProperty(nonConfig, 'k', { value: 1, configurable: false, writable: true });
  assert.equal(resourceTargetDelete(nonConfig, 'k'), false, 'non-configurable property delete reports false, never throws');
  assert.equal(nonConfig.k, 1);

  const pipeline = createRecordingPipeline();
  const objMap = Object.preventExtensions({});
  const env = createFakeEnv().env;
  env.fetch = () => Promise.resolve(bytesResponse('png-bytes'));
  env.decodeImage = () => Promise.resolve({ image: { ok: true }, width: 8, height: 8 });
  const inner = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><img id="a" src="a.png"></body></html>',
      evaluator: createRecordingEvaluator().evaluate,
      deps: {
        createAssembly: async (opts) => {
          const h = await inner(opts);
          h.textureManager = pipeline;
          h.resourceMap = objMap;
          return h;
        },
      },
    },
  });
  try {
    await boot.init();
    await flushAsync();
    const r = boot.render(16);
    assert.equal(r.rendered, true, 'render succeeds even though the target map rejects new keys');
    assert.equal(boot.getDiagnostics().imageResources.textures.pages, 0, 'orphaned upload released instead of leaking');
    assert.equal(pipeline.entries.size, 0);
  } finally {
    boot.dispose();
  }
});

test('m680 G1: failed replacement insert preserves the previous target entry and its page', async () => {
  const pipeline = createRecordingPipeline();
  const objMap = {};
  const env = createFakeEnv().env;
  env.fetch = () => Promise.resolve(bytesResponse('png-bytes'));
  env.decodeImage = () => Promise.resolve({ image: { ok: true }, width: 8, height: 8 });
  const inner = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><img id="a" src="a.png"></body></html>',
      evaluator: createRecordingEvaluator().evaluate,
      deps: {
        createAssembly: async (opts) => {
          const h = await inner(opts);
          h.textureManager = pipeline;
          h.resourceMap = objMap;
          return h;
        },
      },
    },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const originalRes = objMap['a.png'];
    assert.ok(originalRes);
    Object.defineProperty(objMap, 'a.png', {
      value: originalRes,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    const cache = boot.doc.imageCache || boot.doc._imageCache;
    cache.set('a.png', { image: { fresh: true }, width: 8, height: 8 });
    boot.doc.getElementById('a').setAttribute('data-trigger', '1');
    const r = boot.render(32);
    assert.equal(r.rendered, true, 'replacement failure on non-configurable key fails closed without failing the frame');
    assert.equal(objMap['a.png'], originalRes, 'previous target entry intact');
    assert.equal(objMap['a.png'].page !== null && objMap['a.png'].page !== undefined, true, 'previous resource page still live');
    assert.equal(boot.getDiagnostics().imageResources.textures.pages, 1);
  } finally {
    boot.dispose();
  }
  assert.equal(boot.getDiagnostics().imageResources.textures.pages, 0);
});

test('m680 D1/D2: dispose completes even when loader getStats throws, and reports teardown errors accurately', async () => {
  const inner = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div>x</div></body></html>',
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: inner },
    },
  });
  await boot.init();
  const loader = boot.docImageLoader;
  assert.ok(loader);
  loader.getStats = () => { throw new Error('loader getStats boom'); };
  boot.canvasBackend.dispose = () => { throw new Error('backend dispose boom'); };

  const res = boot.dispose();
  assert.equal(res.disposed, true);
  assert.equal(res.alreadyDisposed, false);
  assert.equal(boot.state, 'disposed');
  assert.equal(inner.instances[0].record.disposeCalls, 1, 'assembly disposed despite loader getStats throwing');
  assert.equal(boot.frameQueue.isDisposed(), true, 'frame queue disposed despite loader getStats throwing');
  assert.ok(res.errors.length >= 1, 'first dispose() reports teardown errors in errors as well as teardownErrors');
  assert.deepEqual(res.errors, res.teardownErrors);
  assert.ok(res.errors.some((e) => e.label === 'canvasBackend'));

  const diag = boot.getDiagnostics();
  assert.equal(diag.state, 'disposed');
  assert.equal(diag.clock.disposed, true);
  assert.equal(diag.imageResources.textures.pages, 0);
  assert.equal(boot.dispose().alreadyDisposed, true);
});

test('m680 D3: dispose during rAF or present exits the frame cleanly without errors', async () => {
  const createStub = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: createStub, createPresenter: createStubPresenterFactory() },
    },
  });
  await boot.init();
  boot.window.requestAnimationFrame(() => boot.dispose());
  const r = boot.render(33);
  assert.equal(r.rendered, false);
  assert.equal(r.reason, 'disposed');
  assert.equal(boot.state, 'disposed');
  assert.equal(createStub.instances[0].record.renderFrameCalls.length, 1, 'unified scene pass drains at the in-frame game node; the rAF dispose still aborts the tick');
  assert.equal(boot.getErrors().filter((e) => e.code === 'AIR_WEB_BOOT_FRAME_FAILED').length, 0, 'no spurious FRAME_FAILED recorded on dispose');

  let boot2 = null;
  const createStub2 = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, { timestamp });
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  boot2 = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      present() { boot2.dispose(); },
      deps: { createAssembly: createStub2, createPresenter: createStubPresenterFactory() },
    },
  });
  await boot2.init();
  const r2 = boot2.render(50);
  assert.equal(r2.rendered, false);
  assert.equal(r2.reason, 'disposed');
  assert.equal(boot2.state, 'disposed');
  assert.equal(boot2.getErrors().filter((e) => e.code === 'AIR_WEB_BOOT_FRAME_FAILED').length, 0);
});

test('m680 D3: reentrant render() from inside present fails closed without nesting frames', async () => {
  let boot = null;
  const innerResults = [];
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, { timestamp });
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  const presentTs = [];
  boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      present() {
        presentTs.push(boot.lastFrame ? boot.lastFrame.timestamp : null);
        innerResults.push(boot.render(999));
      },
      deps: { createAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    const outer = boot.render(16);
    assert.equal(outer.rendered, true);
    assert.equal(outer.timestamp, 16);
    assert.equal(innerResults.length, 1);
    assert.equal(innerResults[0].rendered, false);
    assert.equal(innerResults[0].reason, 'render-in-progress');
    assert.equal(boot.getDiagnostics().assembly.stats.renders, 1, 'nested assembly renderFrame was never invoked');
    assert.equal(boot.getDiagnostics().frames.presentedFrames, 1, 'presented once, not twice');
  } finally {
    boot.dispose();
  }

  // throwOnFrameError: true rethrows the reentrant error to the hook caller; outer frame still closes cleanly.
  let throwBoot = null;
  const createAssembly2 = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, { timestamp });
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  let caughtCode = null;
  throwBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      throwOnFrameError: true,
      evaluator: createRecordingEvaluator().evaluate,
      present() {
        try { throwBoot.render(99); } catch (err) { caughtCode = err.code; }
      },
      deps: { createAssembly: createAssembly2, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await throwBoot.init();
    assert.equal(throwBoot.render(16).rendered, true);
    assert.equal(caughtCode, 'AIR_WEB_BOOT_FRAME_FAILED');
    assert.equal(throwBoot.render(32).rendered, true, 'rendering flag reset in finally after outer frame');
  } finally {
    throwBoot.dispose();
  }
});

test('m680 Q1: frame queue drain stops invoking callbacks once disposed mid-drain', () => {
  const q = createFrameQueue();
  const ran = [];
  q.add(() => {
    ran.push('first');
    q.dispose();
  });
  q.add(() => {
    ran.push('second-after-dispose');
  });
  const res = q.drain(16);
  assert.deepEqual(ran, ['first']);
  assert.deepEqual(res, { drained: 1, invoked: 1, errors: 0 });
  assert.equal(q.getStats().invoked, 1);
  assert.equal(q.getStats().pending, 0);
});

test('m680 P1 + clock: present hook drawOptions timestamps and internal layout pass do not tick the clock', async () => {
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, {});
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  const draws = [];
  const presenterFactory = createStubPresenterFactory();
  const innerFactory = presenterFactory;
  const createPresenter = (opts) => {
    const p = innerFactory(opts);
    const origDraw = p.draw.bind(p);
    p.draw = (drawOpts) => {
      draws.push(drawOpts && drawOpts.timestamp);
      return origDraw(drawOpts);
    };
    return p;
  };
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      virtualTime: 1000,
      drawGameTexture() {},
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly, createPresenter },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.getDiagnostics().clock.ticks, 0, 'init-time layout passes never tick the clock');
    boot.render(1016);
    boot.render(); // pinned at 1016
    assert.deepEqual(draws, [1016, 1016], 'presenter draw receives the active tick timestamp on each frame');
  } finally {
    boot.dispose();
  }
});
