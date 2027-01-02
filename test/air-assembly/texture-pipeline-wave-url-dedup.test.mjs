import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function countGlCalls(gl, name) {
  return gl.calls.filter((c) => c.method === name).length;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(turns = 8) {
  let chain = Promise.resolve();
  for (let i = 0; i < turns; i += 1) chain = chain.then(() => {});
  return chain;
}

function createFakeTextureBackend(options = {}) {
  const textures = new Map();
  const createCalls = [];
  const releaseCalls = [];
  let nextTexId = 1;

  const backend = {
    textures,
    createCalls,
    releaseCalls,
    createTexture(opts) {
      createCalls.push({ ...opts });
      if (options.failCreateFor && options.failCreateFor(opts)) {
        throw new Error('fake texture upload failure');
      }
      const texId = nextTexId;
      nextTexId += 1;
      const handle = { __fakeGlTexture: true, texId };
      textures.set(texId, { texId, handle, opts, released: false, refCount: 1 });
      return texId;
    },
    release(texIdOrEntry) {
      const texId = typeof texIdOrEntry === 'number'
        ? texIdOrEntry
        : (texIdOrEntry && typeof texIdOrEntry.texId === 'number' ? texIdOrEntry.texId : null);
      const rec = texId !== null ? textures.get(texId) : null;
      releaseCalls.push(texId);
      if (!rec || rec.released) return false;
      rec.released = true;
      rec.refCount = 0;
      textures.delete(texId);
      return true;
    },
    updateSubTexture(texId, update) {
      const rec = textures.get(texId);
      if (!rec) throw new Error(`unknown texture ${texId}`);
      rec.lastUpdate = update;
      return true;
    },
    getTextureHandle(texIdOrEntry) {
      const texId = typeof texIdOrEntry === 'number'
        ? texIdOrEntry
        : (texIdOrEntry && typeof texIdOrEntry.texId === 'number' ? texIdOrEntry.texId : null);
      const rec = texId !== null ? textures.get(texId) : null;
      if (!rec || rec.released) throw new Error(`unknown or released texture ${String(texId)}`);
      return rec.handle;
    },
    getStats() {
      return { textures: textures.size, uploads: createCalls.length };
    },
    destroyAll() {
      for (const rec of Array.from(textures.values())) backend.release(rec.texId);
    },
  };
  return backend;
}

function createPipelineWithFakeBackend(extraOptions = {}) {
  const backend = createFakeTextureBackend();
  const glStub = { __fakeGl: true };
  const pipeline = createAssemblyTexturePipeline({ gl: glStub, manager: backend, ...extraOptions });
  return { pipeline, backend };
}

test('20 items requesting the same image URL share one upload, one handle, and one cached record', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend();
  const sharedSource = { id: 'decoded-card-icon', width: 32, height: 32 };
  const items = [];
  const entries = [];
  const urls = [
    'icons/sword.png',
    './icons/sword.png',
    'icons/../icons/sword.png',
    '  icons/sword.png  ',
  ];
  for (let i = 0; i < 20; i += 1) {
    const page = IMAGE_PAGE_BASE + 100 + i;
    // Distinct frame wrapper objects and distinct node ids per draw item.
    items.push({ nodeId: `node-${i}`, frame: { src: urls[i % urls.length], tint: i } });
    entries.push(pipeline.createImageTexture({
      page,
      width: 32,
      height: 32,
      src: urls[i % urls.length],
      source: sharedSource,
      filter: 'linear',
      wrap: 'clamp',
      tint: [i / 20, 0, 0, 1],
      color: '#ff0000',
    }));
  }

  assert.equal(backend.createCalls.length, 1, '20 items upload only 1 GPU texture');
  assert.equal(backend.textures.size, 1, 'only 1 live GPU texture allocated');
  const handles = new Set();
  for (let i = 0; i < 20; i += 1) {
    const handle = pipeline.getTexture(IMAGE_PAGE_BASE + 100 + i);
    assert.ok(handle, 'each page resolves a GL texture handle');
    handles.add(handle);
  }
  assert.equal(handles.size, 1, 'all 20 pages bind the exact same texture handle');
  assert.equal(pipeline.getStats().imageTextures, 1, 'one shared cached image record');
  assert.equal(pipeline.getStats().imageUploads, 1);
  assert.equal(backend.releaseCalls.length, 0);

  pipeline.dispose();
  assert.equal(backend.textures.size, 0, 'dispose releases the shared GPU texture once');
  assert.equal(backend.releaseCalls.length, 1);
});

test('canonical URL normalization merges query/host/case-equivalent URLs when baseUrl is set and keeps distinct URLs separate', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend({ baseUrl: 'https://Games.Example:443/hub/game.html' });
  const p1 = IMAGE_PAGE_BASE + 200;
  const p2 = IMAGE_PAGE_BASE + 201;
  const p3 = IMAGE_PAGE_BASE + 202;

  pipeline.createImageTexture({ page: p1, width: 16, height: 16, src: 'https://games.example/a/../img/card.png', source: { id: 1 } });
  pipeline.createImageTexture({ page: p2, width: 16, height: 16, src: '../img/card.png', source: { id: 2 } });
  assert.equal(backend.createCalls.length, 1, 'equivalent normalized URLs share one texture even with distinct source wrapper objects');
  assert.equal(pipeline.getTexture(p1), pipeline.getTexture(p2));

  pipeline.createImageTexture({ page: p3, width: 16, height: 16, src: 'https://games.example/img/card.png?v=2', source: { id: 1 } });
  assert.equal(backend.createCalls.length, 2, 'different query (distinct canonical URL) does not merge');
  assert.notEqual(pipeline.getTexture(p1), pipeline.getTexture(p3));
});

test('differing content-affecting options (premultiply, flipY, filter, wrap, atlas) produce distinct handles while tint does not', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend();
  const src = { id: 'shared-bitmap' };
  const base = { width: 32, height: 32, src: 'card.png', source: src };
  let page = IMAGE_PAGE_BASE + 300;
  const next = (extra) => {
    const current = page;
    page += 1;
    pipeline.createImageTexture({ ...base, ...extra, page: current });
    return pipeline.getTexture(current);
  };

  const baseHandle = next({});
  const tintHandle = next({ tint: '#ff00aa', opacity: 0.4, nodeId: 'other-node' });
  assert.equal(tintHandle, baseHandle, 'tint/opacity/nodeId are vertex/draw properties, not texture content');

  // Opaque-source premultiply/flipY variants cannot be applied by the
  // texture manager (it pins UNPACK_FLIP_Y/PREMULTIPLY off), so they must
  // NOT allocate duplicate textures for identical uploaded pixels (P1-4).
  const premultHandle = next({ premultiply: true });
  const premultAlphaHandle = next({ premultiplyAlpha: true });
  assert.equal(premultHandle, baseHandle, 'opaque-source premultiply keys as the applied (unpremultiplied) state');
  assert.equal(premultAlphaHandle, baseHandle, 'premultiply and premultiplyAlpha aliases canonicalize');

  const flipHandle = next({ flipY: true });
  assert.equal(flipHandle, baseHandle, 'opaque-source flipY keys as the applied (unflipped) state');

  const nearestHandle = next({ filter: 'nearest' });
  assert.notEqual(nearestHandle, baseHandle, 'nearest sampler differs from linear');
  const nearestViaSampling = next({ sampling: 'nearest' });
  assert.equal(nearestViaSampling, nearestHandle, 'sampling:nearest matches filter:nearest');

  const pixelatedHandle = next({ imageRendering: 'pixelated' });
  assert.equal(pixelatedHandle, nearestHandle, 'imageRendering:pixelated maps to nearest sampling');

  const repeatHandle = next({ wrap: 'repeat' });
  assert.notEqual(repeatHandle, baseHandle, 'wrap mode affects texture sampler state');

  const p3Handle = next({ colorSpace: 'display-p3' });
  assert.equal(p3Handle, baseHandle, 'colorSpace has no manager upload support and keys as the applied srgb state');

  const atlasHandle = next({ atlas: 'deck-atlas', uvRect: [0, 0, 0.5, 0.5] });
  assert.notEqual(atlasHandle, baseHandle, 'atlas region options stay distinct');
  const sameAtlasReordered = next({ uvRect: [0, 0, 0.5, 0.5], atlas: 'deck-atlas' });
  assert.equal(sameAtlasReordered, atlasHandle, 'identical atlas variant shares regardless of key order');

  const distinctCount = new Set([baseHandle, nearestHandle, repeatHandle, atlasHandle]).size;
  assert.equal(distinctCount, 4);
  assert.equal(backend.createCalls.length, 4, 'exactly 4 distinct content variants uploaded');
});

test('readable pixel payloads apply premultiply/flipY transforms in-process and key distinctly (P1-4)', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend();
  const pixels = new Uint8Array([
    200, 100, 50, 128, // top-left
    10, 20, 30, 255, // top-right
    64, 128, 192, 64, // bottom-left
    0, 0, 0, 0, // bottom-right
  ]);
  const base = { width: 2, height: 2, src: 'pixels.png' };
  let page = IMAGE_PAGE_BASE + 320;
  const nextWithPixels = (extra) => {
    const current = page;
    page += 1;
    pipeline.createImageTexture({ ...base, ...extra, page: current, data: pixels });
    return pipeline.getTexture(current);
  };

  const plainHandle = nextWithPixels({});
  const premultHandle = nextWithPixels({ premultiply: true });
  assert.notEqual(premultHandle, plainHandle, 'premultiplied pixel payload is a distinct texture');
  const premultCall = backend.createCalls.find((c) => c.data && c.data[0] === 100);
  assert.ok(premultCall, 'premultiplied upload exists with scaled RGB (200*128/255=100)');
  assert.deepEqual(Array.from(backend.createCalls[1].data), [100, 50, 25, 128, 10, 20, 30, 255, 16, 32, 48, 64, 0, 0, 0, 0]);

  const flipHandle = nextWithPixels({ flipY: true });
  assert.notEqual(flipHandle, plainHandle, 'flipped pixel payload is a distinct texture');
  assert.deepEqual(Array.from(backend.createCalls[2].data), [64, 128, 192, 64, 0, 0, 0, 0, 200, 100, 50, 128, 10, 20, 30, 255], 'flipY swaps pixel rows');

  // The caller's buffer is never mutated by the transforms.
  assert.deepEqual(Array.from(pixels), [200, 100, 50, 128, 10, 20, 30, 255, 64, 128, 192, 64, 0, 0, 0, 0]);
});

test('same source handle with different descriptor wrapper objects shares one texture when content options match', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend();
  const bitmap = { width: 64, height: 64, id: 'bitmap-handle' };
  const h1 = pipeline.getTexture(IMAGE_PAGE_BASE + 400);
  assert.equal(h1, null);
  pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 400, source: bitmap });
  pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 401, source: bitmap });
  pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 402, image: bitmap });
  assert.equal(backend.createCalls.length, 1, 'inferred dimensions from source handle + handle identity dedupe');
  assert.equal(pipeline.getTexture(IMAGE_PAGE_BASE + 400), pipeline.getTexture(IMAGE_PAGE_BASE + 402));
});

test('async concurrent in-flight requests for the same URL trigger one decode and one upload and share handle', async () => {
  const decodeGate = createDeferred();
  let decodeCalls = 0;
  const decodedImage = { id: 'async-bitmap', width: 48, height: 24 };
  const { pipeline, backend } = createPipelineWithFakeBackend({
    decodeImage: () => {
      decodeCalls += 1;
      return decodeGate.promise;
    },
  });

  const promises = [];
  for (let i = 0; i < 20; i += 1) {
    promises.push(pipeline.loadImageTexture({
      page: IMAGE_PAGE_BASE + 500 + i,
      src: './cards/clash.png',
      filter: 'nearest',
    }));
  }
  await flushMicrotasks(4);
  assert.equal(decodeCalls, 1, 'concurrent requests share a single in-flight decode');
  assert.equal(pipeline.getStats().imageInFlight, 1, 'one logical in-flight load tracked');

  decodeGate.resolve({ image: decodedImage, width: 48, height: 24 });
  const entries = await Promise.all(promises);
  assert.equal(backend.createCalls.length, 1, 'only one texture upload for all concurrent requests');
  assert.ok(entries.every(Boolean), 'every caller receives a resolved entry');
  const handles = new Set();
  for (let i = 0; i < 20; i += 1) {
    handles.add(pipeline.getTexture(IMAGE_PAGE_BASE + 500 + i));
  }
  assert.equal(handles.size, 1, 'all 20 pages resolve to the single uploaded handle');
  assert.equal(pipeline.getStats().imageInFlight, 0, 'in-flight map cleaned after settle');
  assert.equal(pipeline.getStats().imageTextures, 1);

  const after = await pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 599, src: 'cards/clash.png', filter: 'nearest' });
  assert.ok(after);
  assert.equal(backend.createCalls.length, 1, 'subsequent ready hit does not re-upload');
});

test('different sampler variants requested concurrently in-flight upload separately and never merge', async () => {
  const gate = createDeferred();
  let decodeCalls = 0;
  const { pipeline, backend } = createPipelineWithFakeBackend({
    decodeImage: () => {
      decodeCalls += 1;
      return gate.promise.then(() => ({ image: { id: 'shared' }, width: 8, height: 8 }));
    },
  });
  const a = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 600, src: 'icon.png', filter: 'linear' });
  const b = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 601, src: 'icon.png', filter: 'nearest' });
  const a2 = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 602, src: 'icon.png', filter: 'linear' });
  gate.resolve();
  await Promise.all([a, b, a2]);
  assert.equal(decodeCalls, 2, 'content-distinct variants have separate in-flight keys');
  assert.equal(backend.createCalls.length, 2);
  assert.equal(pipeline.getTexture(IMAGE_PAGE_BASE + 600), pipeline.getTexture(IMAGE_PAGE_BASE + 602));
  assert.notEqual(pipeline.getTexture(IMAGE_PAGE_BASE + 600), pipeline.getTexture(IMAGE_PAGE_BASE + 601));
});

test('failed load rejection cleans the in-flight entry and a retry succeeds without poisoned cache', async () => {
  let attempt = 0;
  const decodeGates = [];
  const { pipeline, backend } = createPipelineWithFakeBackend({
    decodeImage: () => {
      attempt += 1;
      const gate = createDeferred();
      decodeGates.push(gate);
      return gate.promise;
    },
  });

  const firstA = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 700, src: 'retry.png' });
  const firstB = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 701, src: 'retry.png' });
  await flushMicrotasks(4);
  assert.equal(attempt, 1, 'concurrent failing requests still share one in-flight load');
  decodeGates[0].reject(new Error('network boom'));

  const results = await Promise.allSettled([firstA, firstB]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'rejected');
  assert.equal(pipeline.getStats().imageInFlight, 0, 'in-flight entry removed on rejection');
  assert.equal(pipeline.getStats().imageTextures, 0, 'no partial cache record left on failure');
  assert.equal(backend.createCalls.length, 0, 'nothing uploaded on decode failure');

  // Retry after rejection must start a fresh decode (not return a rejected cached promise) and succeed.
  const retry = pipeline.loadImageTexture({ page: IMAGE_PAGE_BASE + 700, src: 'retry.png' });
  await flushMicrotasks(4);
  assert.equal(attempt, 2, 'retry starts a new decode after rejection');
  decodeGates[1].resolve({ image: { id: 'retried' }, width: 16, height: 16 });
  const entry = await retry;
  assert.ok(entry, 'retry resolves to an entry');
  assert.equal(backend.createCalls.length, 1);
  assert.ok(pipeline.getTexture(IMAGE_PAGE_BASE + 700));

  // Manager createTexture throw must also clean in-flight and release nothing twice.
  let uploadAttempt = 0;
  const failingPipelineBundle = createPipelineWithFakeBackend();
  const backend2 = failingPipelineBundle.backend;
  const origCreate = backend2.createTexture.bind(backend2);
  backend2.createTexture = (opts) => {
    uploadAttempt += 1;
    if (uploadAttempt === 1) throw new Error('gl out of memory');
    return origCreate(opts);
  };
  await assert.rejects(failingPipelineBundle.pipeline.loadImageTexture({ src: 'upload-retry.png', width: 4, height: 4, source: { id: 'u' } }));
  assert.equal(failingPipelineBundle.pipeline.getStats().imageInFlight, 0, 'in-flight cleaned when GL upload throws');
  const recovered = await failingPipelineBundle.pipeline.loadImageTexture({ src: 'upload-retry.png', width: 4, height: 4, source: { id: 'u' } });
  assert.ok(recovered);
  assert.equal(uploadAttempt, 2);
});

test('version bump reloads once, releases old texture via manager.release, and releases zero orphan textures', async () => {
  let decodeCount = 0;
  const { pipeline, backend } = createPipelineWithFakeBackend({
    decodeImage: (input) => {
      decodeCount += 1;
      return Promise.resolve({ image: { url: input, decodeNumber: decodeCount }, width: 20, height: 20 });
    },
  });
  const pages = [IMAGE_PAGE_BASE + 800, IMAGE_PAGE_BASE + 801, IMAGE_PAGE_BASE + 802];

  await Promise.all(pages.map((page) => pipeline.loadImageTexture({ page, src: 'hero.png', version: 1 })));
  assert.equal(backend.createCalls.length, 1, 'version 1 uploaded once');
  assert.equal(backend.textures.size, 1);
  const v1Handle = pipeline.getTexture(pages[0]);

  // Bump version to 2 from multiple concurrent callers: every page
  // requested v2, so v1's last alias drops during the rebinds and its GPU
  // texture is released (zero orphans).
  await Promise.all(pages.map((page) => pipeline.loadImageTexture({ page, src: 'hero.png', version: 2 })));
  assert.equal(decodeCount, 2, 'version bump decoded once more, not per page');
  assert.equal(backend.createCalls.length, 2, 'version bump uploaded once more');
  assert.equal(backend.textures.size, 1, 'old v1 GPU texture was released — zero orphan textures');
  assert.equal(backend.releaseCalls.length, 1, 'manager.release called for old v1 texture');
  const v2Handle = pipeline.getTexture(pages[0]);
  assert.ok(v2Handle && v2Handle !== v1Handle);
  assert.equal(pipeline.getTexture(pages[1]), v2Handle);
  assert.equal(pipeline.getTexture(pages[2]), v2Handle);

  // Repeat version 2 requests do not upload again.
  await Promise.all(pages.map((page) => pipeline.loadImageTexture({ page, src: 'hero.png', version: 2 })));
  assert.equal(backend.createCalls.length, 2);
  assert.equal(backend.textures.size, 1);

  // P1-2 regression: a version bump requested on ONE page must not unbind
  // or free the old-version texture pages that still bind it.
  carousel:
  {
    const p3 = createPipelineWithFakeBackend({
      decodeImage: (input) => ({ image: { url: input, marker: Math.random() }, width: 20, height: 20 }),
    });
    const pa = IMAGE_PAGE_BASE + 810;
    const pb = IMAGE_PAGE_BASE + 811;
    const pc = IMAGE_PAGE_BASE + 812;
    await Promise.all([pa, pb, pc].map((page) => p3.pipeline.loadImageTexture({ page, src: 'hero2.png', version: 1 })));
    const siblingHandle = p3.pipeline.getTexture(pb);
    assert.ok(siblingHandle);
    await p3.pipeline.loadImageTexture({ page: pa, src: 'hero2.png', version: 2 });
    assert.equal(p3.pipeline.getTexture(pb), siblingHandle, 'sibling page keeps its v1 texture after pa bumps to v2');
    assert.equal(p3.pipeline.getTexture(pc), siblingHandle, 'third page keeps its v1 texture after pa bumps to v2');
    assert.notEqual(p3.pipeline.getTexture(pa), siblingHandle, 'requesting page binds v2');
    assert.equal(p3.backend.textures.size, 2, 'v1 survives while siblings bind it; no orphan either');
    assert.equal(p3.backend.releaseCalls.length, 0, 'v1 is not released while siblings still use it');
    // Once every alias unbinds, v1 is freed exactly once.
    p3.pipeline.releaseImageTexture(pb);
    p3.pipeline.releaseImageTexture(pc);
    assert.equal(p3.backend.textures.size, 1, 'v1 freed when its last alias releases');
    assert.equal(p3.backend.releaseCalls.length, 1);
    break carousel;
  }

  // invalidateImageTexture by URL drops cache and reloads once for concurrent callers.
  pipeline.invalidateImageTexture('hero.png');
  assert.equal(backend.textures.size, 0, 'invalidation released cached texture');
  assert.equal(pipeline.getTexture(pages[0]), null, 'invalidated page no longer binds stale texture');
  await Promise.all(pages.map((page) => pipeline.loadImageTexture({ page, src: 'hero.png', version: 2 })));
  assert.equal(backend.createCalls.length, 3, 'post-invalidation reload uploads once across all pages');
  assert.equal(backend.textures.size, 1);
});

test('stale slow async resolution from an older epoch never overwrites a newer texture after invalidation/version bump', async () => {
  const slowGate = createDeferred();
  const fastGate = createDeferred();
  let decodeCalls = 0;
  const { pipeline, backend } = createPipelineWithFakeBackend({
    decodeImage: () => {
      decodeCalls += 1;
      return decodeCalls === 1 ? slowGate.promise : fastGate.promise;
    },
  });
  const page = IMAGE_PAGE_BASE + 900;

  const staleRequest = pipeline.loadImageTexture({ page, src: 'banner.png', version: 1 });
  await flushMicrotasks(4);
  assert.equal(decodeCalls, 1, 'slow v1 decode started');

  // Version 2 request starts while slow v1 is still pending and resolves first.
  const newerRequest = pipeline.loadImageTexture({ page, src: 'banner.png', version: 2 });
  await flushMicrotasks(4);
  assert.equal(decodeCalls, 2, 'v2 request started while v1 pending');
  fastGate.resolve({ image: { tag: 'v2-image' }, width: 30, height: 30 });
  await newerRequest;
  const newerHandle = pipeline.getTexture(page);
  assert.ok(newerHandle, 'v2 texture bound to page');
  assert.equal(backend.createCalls.length, 1, 'only v2 uploaded so far');

  // Now the slow v1 resolves late: it must NOT upload into cache or overwrite page's v2 handle.
  slowGate.resolve({ image: { tag: 'v1-image-late' }, width: 30, height: 30 });
  await staleRequest;
  await flushMicrotasks(4);
  assert.equal(backend.createCalls.length, 1, 'stale v1 resolution never uploaded a texture');
  assert.equal(pipeline.getTexture(page), newerHandle, 'page still binds newer v2 handle');
  assert.equal(backend.textures.size, 1, 'no orphan texture leaked by late stale resolution');

  // Also test invalidation (without version bump) while slow load is in flight.
  const invalidationPipeline = createPipelineWithFakeBackend({
    decodeImage: (url) => ({ image: { url, marker: Math.random() }, width: 10, height: 10 }),
  });
  const gates = [];
  let call = 0;
  const p2 = createAssemblyTexturePipeline({
    gl: { __fake: true },
    manager: invalidationPipeline.backend,
    decodeImage: () => {
      call += 1;
      const g = createDeferred();
      gates.push(g);
      return g.promise;
    },
  });
  const oldFlight = p2.loadImageTexture({ page: IMAGE_PAGE_BASE + 901, src: 'b.png' });
  await flushMicrotasks(4);
  p2.invalidateImageTexture('b.png');
  const newFlight = p2.loadImageTexture({ page: IMAGE_PAGE_BASE + 901, src: 'b.png' });
  await flushMicrotasks(4);
  gates[1].resolve({ image: { tag: 'new-b' }, width: 10, height: 10 });
  await newFlight;
  const currentHandle = p2.getTexture(IMAGE_PAGE_BASE + 901);
  gates[0].resolve({ image: { tag: 'old-b' }, width: 10, height: 10 });
  await oldFlight;
  assert.equal(invalidationPipeline.backend.createCalls.length, 1, 'invalidated old flight never uploaded');
  assert.equal(p2.getTexture(IMAGE_PAGE_BASE + 901), currentHandle, 'old flight did not overwrite newer binding');
});

test('releaseImageTexture / releasePage unbinds one page without freeing shared texture still used by other pages', () => {
  const { pipeline, backend } = createPipelineWithFakeBackend();
  const pa = IMAGE_PAGE_BASE + 950;
  const pb = IMAGE_PAGE_BASE + 951;
  pipeline.createImageTexture({ page: pa, width: 12, height: 12, src: 'shared.png', source: { id: 7 } });
  pipeline.createImageTexture({ page: pb, width: 12, height: 12, src: 'shared.png', source: { id: 7 } });
  assert.equal(backend.textures.size, 1);

  assert.equal(pipeline.releaseImageTexture(pa), true);
  assert.equal(pipeline.getTexture(pa), null, 'released page immediately resolves null so boot pool can reuse it');
  assert.ok(pipeline.getTexture(pb), 'other page keeps its binding');
  assert.equal(backend.textures.size, 1, 'shared GPU texture still alive while another page references it');
  assert.equal(backend.releaseCalls.length, 0);

  assert.equal(pipeline.releasePage(pb), true);
  assert.equal(backend.textures.size, 0, 'last alias release frees the GPU texture through manager.release');
  assert.equal(backend.releaseCalls.length, 1);
});

test('absent targets are no-ops while hostile-throwing image getters fail closed without fallback', async () => {
  const { pipeline } = createPipelineWithFakeBackend();

  assert.doesNotThrow(() => {
    pipeline.invalidateImageTexture(null);
    pipeline.invalidateImageTexture(undefined);
    pipeline.invalidateImageTexture('');
    pipeline.invalidateImageTexture(-5);
    pipeline.invalidateImageTexture(NaN);
    pipeline.invalidateImageTexture(0);
    pipeline.invalidateImageTexture({});
    pipeline.releaseImageTexture(null);
    pipeline.releaseImageTexture('bad');
    pipeline.releasePage(undefined);
    pipeline.getImageTextureEntry(null);
    pipeline.getImageTextureEntry(undefined);
    pipeline.getImageTextureEntry(99999999);
    pipeline.invalidate(null);
    pipeline.invalidate('not-a-resource');
  });

  const hostile = {};
  for (const key of ['src', 'width', 'height', 'source', 'data', 'version', 'filter', 'wrap', 'premultiply', 'flipY', 'colorSpace', 'page']) {
    Object.defineProperty(hostile, key, {
      get() { throw new Error(`hostile getter on ${key}`); },
    });
  }

  assert.equal(pipeline.getImageTextureEntry(hostile), null, 'lookup by non-integer/non-string key never reads descriptor getters');
  assert.throws(() => pipeline.invalidateImageTexture(hostile), /hostile getter on page/);
  assert.throws(() => pipeline.getCanonicalImageKey(hostile), /hostile getter on src/);
  assert.throws(() => pipeline.loadImageTexture(hostile), /hostile getter on src/);

  const hostileResults = await Promise.allSettled([
    Promise.resolve().then(() => pipeline.loadImageTexture(null)),
    Promise.resolve().then(() => pipeline.loadImageTexture(undefined)),
    Promise.resolve().then(() => pipeline.loadImageTexture(42)),
    Promise.resolve().then(() => pipeline.loadImageTexture({})),
    Promise.resolve().then(() => pipeline.loadImageTexture({ src: 'broken.png', failed: true, error: new Error('decode failed') })),
    Promise.resolve().then(() => pipeline.loadImageTexture({ src: 'status-error.png', status: 'error' })),
    Promise.resolve().then(() => pipeline.loadImageTexture({ src: 'null-decode.png', decodeImage: () => Promise.resolve(null) })),
    Promise.resolve().then(() => pipeline.loadImageTexture({ src: 'reject-decode.png', decodeImage: () => Promise.reject(new Error('404')) })),
    Promise.resolve().then(() => pipeline.loadImageTexture({ src: 'zero-dims.png', source: { width: 0, height: 0 } })),
  ]);
  assert.ok(hostileResults.every((r) => r.status === 'rejected' && r.reason instanceof Error), 'malformed/failed async records reject cleanly with Error rather than raw throws or hangs');
  assert.equal(pipeline.getStats().imageInFlight, 0, 'all rejected malformed loads cleaned their in-flight entries');
  assert.equal(pipeline.getStats().imageTextures, 0, 'no malformed input created a texture');
});
