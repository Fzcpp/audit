// M626 follow-up gaps after M566/M609/M610 (pure Node, stub assembly):
// - A1: presentCalls counts attempts (incl. throwing hooks/draws);
//   presentedFrames stays success-only, throws count into presentErrors.
// - A3: pool `reused` counts only verified-free pages that actually stamp.
// - B1: an uploaded resource whose insert loses to a foreign key releases
//   its page instead of leaking it with zero synced keys.
// - E1/E2: post-dispose diagnostics serve the torn-down snapshot (zeroed
//   pool state, loader stats preserved from before teardown).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
  utf8Bytes,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const BOOT_PAGE_BASE = IMAGE_PAGE_BASE + 0x10000;

async function flushAsync(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes));
  const copy = view.slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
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
      if (typeof options.onCreate === 'function') options.onCreate(spec, calls.create.length);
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
  };
  if (options.releaseHook === true) {
    pipeline.releaseImageTexture = (page) => {
      calls.release.push(page);
      return entries.delete(page);
    };
  }
  return pipeline;
}

function createPoolBoot({ html, pipeline, extraOptions = {}, configureAssembly = null }) {
  const env = createFakeEnv().env;
  env.fetch = () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
  env.decodeImage = (input) => Promise.resolve({ image: { id: String(input) }, width: 8, height: 8 });
  const inner = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const handle = await inner(assemblyOptions);
    handle.textureManager = pipeline;
    if (configureAssembly) configureAssembly(handle);
    return handle;
  };
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
      ...extraOptions,
    },
  });
  return { boot, env };
}

function texturesOf(boot) {
  return boot.getDiagnostics().imageResources.textures;
}

test('m626 A1: throwing present hook counts a call and an error, never a presented frame', async () => {
  const html = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';
  const presenterStub = createStubPresenterFactory();
  let attempts = 0;
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      throwOnFrameError: true,
      present() {
        attempts += 1;
        if (attempts === 1) throw new Error('present boom');
      },
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: presenterStub },
    },
  });
  try {
    await boot.init();
    assert.throws(
      () => boot.render(20),
      (err) => /present boom/.test(err.message) && err.code === 'AIR_WEB_BOOT_FRAME_FAILED',
    );
    let frames = boot.getDiagnostics().frames;
    assert.equal(frames.presentCalls, 1, 'throwing attempt registered as a call');
    assert.equal(frames.presentedFrames, 0, 'no success credited');
    assert.equal(frames.presentErrors, 1);
    const ok = boot.render(36);
    assert.equal(ok.rendered, true, 'next frame presents cleanly');
    frames = boot.getDiagnostics().frames;
    assert.equal(frames.presentCalls, 2);
    assert.equal(frames.presentedFrames, 1);
    assert.equal(frames.presentErrors, 1, 'earlier failure stays counted');
  } finally {
    boot.dispose();
  }
});

test('m626 A1: presentGameCanvas counts attempts and errors on throwing draws', async () => {
  const html = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';
  const presenterStub = createStubPresenterFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: undefined,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: presenterStub },
    },
  });
  const drawState = { fail: true };
  try {
    await boot.init();
    Object.assign(boot.presenter, {
      draw() {
        if (drawState.fail) throw new Error('draw boom');
        return { drawn: true };
      },
    });
    boot.render(16);
    const before = boot.getDiagnostics().frames;
    assert.throws(() => boot.presentGameCanvas({ drawFn: () => {} }), /draw boom/);
    let frames = boot.getDiagnostics().frames;
    assert.equal(frames.presentCalls, before.presentCalls + 1, 'throwing draw counted as a call');
    assert.equal(frames.presentedFrames, before.presentedFrames, 'no phantom present credited');
    assert.equal(frames.presentErrors, before.presentErrors + 1);
    drawState.fail = false;
    const out = boot.presentGameCanvas({ drawFn: () => {} });
    assert.equal(out.presented, true);
    frames = boot.getDiagnostics().frames;
    assert.equal(frames.presentedFrames, before.presentedFrames + 1);
  } finally {
    boot.dispose();
  }
});

test('m626 B1: upload losing the insert race to a foreign key releases its page', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const foreignEntry = { foreign: true, width: 8, height: 8 };
  const { boot } = createPoolBoot({
    html: '<html><body><img id="a" src="a.png"></body></html>',
    pipeline,
    configureAssembly(handle) {
      // The assembly publishes its own entries into the shared map after
      // creation; simulate the race by pre-seeding the foreign entry into
      // the boot map before the first media sync inserts the doc image.
      const map = handle.resourceMap || boot.resourceMap;
      map.set('a.png', foreignEntry);
    },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.resourceMap.get('a.png'), foreignEntry, 'caller/assembly entry wins');
    const tex = texturesOf(boot);
    assert.equal(tex.pages, 0, 'the lost upload leaked no live page (M626 B1 guard)');
    assert.equal(tex.uploaded, 1, 'the upload happened before the loss was known');
    assert.deepEqual(pipeline.calls.release, [BOOT_PAGE_BASE], 'guard released the orphaned page');
    assert.equal(pipeline.entries.size, 0, 'pipeline binding released');
  } finally {
    boot.dispose();
  }
});

test('m626 A3: failed upload on a reused page does not count as a reuse', async () => {
  let failCreate = false;
  const pipeline = createRecordingPipeline({
    releaseHook: true,
    onCreate() {
      if (failCreate) throw new Error('upload boom');
    },
  });
  const html = '<html><body><img id="a" src="a.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const aRes = boot.resourceMap.get('a.png');
    assert.equal(aRes.page, BOOT_PAGE_BASE);

    failCreate = true;
    boot.doc.getElementById('a').setAttribute('src', 'b.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.resourceMap.has('b.png'), false, 'failed upload skips the resource');
    const tex = texturesOf(boot);
    assert.equal(tex.pages, 0, 'released page returned to the pool after the failure');
    assert.equal(tex.reused, 0, 'the popped-but-failed reuse is not counted');
    assert.equal(tex.failed, 1);

    // The returned page is handed out again on the next successful upload.
    failCreate = false;
    boot.doc.getElementById('a').setAttribute('src', 'c.png');
    await flushAsync();
    assert.equal(boot.render(48).rendered, true);
    const cRes = boot.resourceMap.get('c.png');
    assert.ok(cRes, 'replacement synced after the failure clears');
    assert.equal(cRes.page, BOOT_PAGE_BASE, 'same pooled page reused');
    assert.equal(texturesOf(boot).reused, 1, 'successful reuse now counted');
    assert.equal(texturesOf(boot).pages, 1);
  } finally {
    boot.dispose();
  }
});

test('m626 E1/E2: post-dispose diagnostics report the torn-down pool with loader stats kept', async () => {
  const pipeline = createRecordingPipeline({ releaseHook: true });
  const html = '<html><body><img id="a" src="a.png"><img id="b" src="b.png"></body></html>';
  const { boot } = createPoolBoot({ html, pipeline });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const live = texturesOf(boot);
    assert.equal(live.pages, 2, 'two live pages before dispose');
    assert.ok(live.uploaded >= 2);
    const liveDoc = boot.getDiagnostics().imageResources.docImages;
    assert.ok(liveDoc.loadCalls >= 2, 'doc loader counted the loads');

    boot.dispose();
    const after = boot.getDiagnostics();
    assert.equal(after.disposed, true);
    const tex = after.imageResources.textures;
    assert.equal(tex.pages, 0, 'post-dispose snapshot reports the torn-down pool');
    assert.equal(tex.poolFree, 0);
    assert.equal(tex.poolRetired, 0);
    assert.equal(tex.highWater, 0);
    assert.equal(tex.reused, 0);
    assert.equal(tex.uploaded, live.uploaded, 'lifetime totals preserved');
    assert.equal(after.imageResources.docImages.loadCalls, liveDoc.loadCalls, 'loader stats survive teardown');
    assert.equal(after.imageResources.docImages.decoded, liveDoc.decoded);
    assert.equal(pipeline.entries.size, 0, 'pipeline registry empty after dispose release');
  } finally {
    boot.dispose();
  }
});
