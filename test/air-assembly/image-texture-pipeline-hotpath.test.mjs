import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { normalizeImageRendering, resolveObjectFitConcrete } from '../../src/air-assembly/image-resources.mjs';

function createCountingTextureBackend() {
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
      const texId = nextTexId;
      nextTexId += 1;
      const handle = { __fakeGlTexture: true, texId };
      textures.set(texId, { texId, handle, opts, released: false });
      return texId;
    },
    release(texId) {
      releaseCalls.push(texId);
      const rec = textures.get(texId);
      if (!rec || rec.released) return false;
      rec.released = true;
      textures.delete(texId);
      return true;
    },
    updateSubTexture(texId) {
      const rec = textures.get(texId);
      if (!rec) throw new Error(`unknown texture ${texId}`);
      return true;
    },
    getTextureHandle(texId) {
      const rec = textures.get(texId);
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

function createPipeline(extraOptions = {}) {
  const backend = createCountingTextureBackend();
  const pipeline = createAssemblyTexturePipeline({ gl: { __fakeGl: true }, manager: backend, ...extraOptions });
  return { pipeline, backend };
}

test('same URL + equal options across 20 frames parses and uploads the image texture once', () => {
  const { pipeline, backend } = createPipeline();
  const source = { id: 'decoded-hero' };
  const spec = { src: 'https://cdn.example/hero.png', width: 16, height: 16, source, filter: 'linear', wrap: 'clamp' };
  const keys = [];
  const handles = [];
  for (let frame = 0; frame < 20; frame += 1) {
    const page = 70000 + frame;
    const syncResult = pipeline.sync();
    assert.equal(syncResult.textureUploads, 0);
    const entry = pipeline.createImageTexture({ ...spec, page });
    keys.push(pipeline.getCanonicalImageKey(spec));
    handles.push(pipeline.getTexture(page));
    assert.equal(entry.width, 16);
    assert.equal(entry.height, 16);
    assert.equal(entry.page, page);
  }
  assert.equal(backend.createCalls.length, 1, 'one GL upload for 20 identical frames');
  assert.equal(pipeline.getStats().imageUploads, 1);
  assert.equal(pipeline.getStats().imageTextures, 1);
  assert.equal(pipeline.getStats().imageDedupeHits, 19);
  assert.equal(new Set(keys).size, 1, 'canonical key is stable across frames');
  assert.equal(keys[0], keys[19]);
  assert.ok(handles.every((handle) => handle && handle === handles[0]), 'every page binds the one shared handle');
  const entryA = pipeline.getImageTextureEntry(70000);
  const entryZ = pipeline.getImageTextureEntry(70019);
  assert.equal(entryA.texId, entryZ.texId);
  assert.equal(entryA.resourceKey, keys[0]);
  assert.equal(entryZ.resourceKey, keys[0]);
});

test('in-place spec edits (filter/src/version) re-derive keys and re-upload instead of serving stale memo entries', () => {
  const { pipeline, backend } = createPipeline();
  const spec = { page: 71000, width: 16, height: 16, source: { id: 'hero-a' }, src: 'https://cdn.example/a.png' };
  const first = pipeline.createImageTexture(spec);
  const firstKey = first.resourceKey;
  assert.equal(backend.createCalls.length, 1);
  assert.equal(pipeline.getCanonicalImageKey(spec), firstKey);

  spec.filter = 'nearest';
  const filtered = pipeline.createImageTexture(spec);
  assert.notEqual(filtered.resourceKey, firstKey, 'filter edit produces a new canonical key');
  assert.equal(backend.createCalls.length, 2);
  assert.equal(pipeline.getCanonicalImageKey(spec), filtered.resourceKey);
  assert.equal(backend.releaseCalls.length, 1, 'rebinding the page released the previous texture');

  spec.src = 'https://cdn.example/b.png';
  const moved = pipeline.createImageTexture(spec);
  assert.notEqual(moved.resourceKey, filtered.resourceKey, 'src edit produces a new canonical key');
  assert.equal(backend.createCalls.length, 3);
  assert.equal(moved.src, 'https://cdn.example/b.png');

  spec.version = 2;
  const versioned = pipeline.createImageTexture(spec);
  assert.equal(versioned.version, 'n:2');
  assert.notEqual(versioned.texId, moved.texId);
  assert.equal(backend.createCalls.length, 4);
  assert.equal(versioned.key.endsWith(';v=n%3A2'), true);

  for (let frame = 0; frame < 5; frame += 1) pipeline.createImageTexture(spec);
  assert.equal(backend.createCalls.length, 4, 'unchanged mutated spec stays a dedupe hit');
  assert.equal(pipeline.getCanonicalImageKey(spec), versioned.resourceKey);
});

test('released image textures are never returned again; a new request uploads a fresh texture', () => {
  const { pipeline, backend } = createPipeline();
  const spec = { page: 72000, width: 8, height: 8, source: { id: 'tile' }, src: 'https://cdn.example/tile.png' };
  const first = pipeline.createImageTexture(spec);
  const firstHandle = pipeline.getTexture(72000);
  assert.ok(firstHandle);
  assert.equal(pipeline.releaseImageTexture(72000), true);
  assert.equal(backend.releaseCalls.length, 1);
  assert.equal(pipeline.getTexture(72000), null, 'released page no longer resolves a handle');
  assert.equal(pipeline.getImageTextureEntry(72000), null);
  assert.equal(pipeline.getImageTextureEntry('https://cdn.example/tile.png'), null, 'retired record is not findable by URL');

  const second = pipeline.createImageTexture(spec);
  assert.notEqual(second.texId, first.texId);
  assert.equal(backend.createCalls.length, 2);
  const secondHandle = pipeline.getTexture(72000);
  assert.ok(secondHandle && secondHandle !== firstHandle);
  assert.equal(backend.textures.has(first.texId), false, 'released texture id stays freed');
  assert.equal(pipeline.getStats().imageReleases, 1);
});

test('loadImageTexture decodes once per unchanged URL across frames, reloads on version bump, and re-decodes after release', async () => {
  let decodeCalls = 0;
  const backend = createCountingTextureBackend();
  const loadImage = (input) => {
    decodeCalls += 1;
    return Promise.resolve({ image: { id: `decoded-${decodeCalls}`, input }, width: 8, height: 8 });
  };
  const pipeline = createAssemblyTexturePipeline({ gl: { __fakeGl: true }, manager: backend, loadImage });
  const spec = { page: 73000, src: 'https://cdn.example/lazy.png', width: 8, height: 8 };
  const first = await pipeline.loadImageTexture(spec);
  assert.equal(decodeCalls, 1);
  assert.equal(backend.createCalls.length, 1);

  for (let frame = 0; frame < 20; frame += 1) {
    const again = await pipeline.loadImageTexture(spec);
    assert.equal(again.texId, first.texId);
  }
  assert.equal(decodeCalls, 1, '20 frames of the unchanged URL never re-decode');
  assert.equal(backend.createCalls.length, 1);
  assert.equal(pipeline.getStats().imageInFlight, 0);

  const versionedSpec = { ...spec, version: 2 };
  const bumped = await pipeline.loadImageTexture(versionedSpec);
  assert.equal(decodeCalls, 2, 'version bump re-decodes');
  assert.notEqual(bumped.texId, first.texId);
  assert.equal(bumped.version, 'n:2');
  assert.equal(backend.createCalls.length, 2);

  assert.equal(pipeline.releaseImageTexture(73000), true);
  assert.equal(pipeline.getTexture(73000), null);
  const afterRelease = await pipeline.loadImageTexture(spec);
  assert.equal(decodeCalls, 3, 'post-release request decodes again instead of reusing the freed record');
  assert.notEqual(afterRelease.texId, bumped.texId);
  assert.notEqual(afterRelease.texId, first.texId);
  assert.equal(pipeline.getStats().imageInFlight, 0);
});

test('destroyAll clears record and key caches without leaving stale bindings', () => {
  const { pipeline, backend } = createPipeline();
  const spec = { page: 74000, width: 8, height: 8, source: { id: 'x' }, src: 'https://cdn.example/x.png' };
  const first = pipeline.createImageTexture(spec);
  assert.equal(backend.createCalls.length, 1);
  pipeline.destroyAll();
  assert.equal(pipeline.getStats().imageTextures, 0);
  assert.equal(pipeline.getStats().imageEntries, 0);
  assert.equal(backend.textures.size, 0);
  assert.equal(pipeline.getTexture(74000), null);
  const after = pipeline.createImageTexture(spec);
  assert.equal(backend.createCalls.length, 2);
  assert.notEqual(after.texId, first.texId);
  assert.equal(pipeline.getCanonicalImageKey(spec), after.resourceKey);
});

test('normalizeImageRendering memoizes keywords to frozen singletons and object-fit fallbacks stay finite', () => {
  const pixelated = normalizeImageRendering('pixelated');
  assert.equal(normalizeImageRendering('  PIXELATED '), pixelated, 'same keyword returns the cached frozen object');
  assert.deepEqual(pixelated, { keyword: 'pixelated', sampling: 'nearest', filter: 'nearest' });
  assert.ok(Object.isFrozen(pixelated));
  assert.equal(normalizeImageRendering('crisp_edges').keyword, 'crisp-edges');
  const smooth = normalizeImageRendering('smooth');
  assert.equal(normalizeImageRendering('  SMOOTH '), smooth, 'smooth keyword also memoizes to one frozen object');
  assert.deepEqual(smooth, { keyword: 'smooth', sampling: 'linear', filter: 'linear' });
  const auto = normalizeImageRendering('auto');
  assert.equal(normalizeImageRendering(undefined), auto);
  assert.equal(normalizeImageRendering('bogus-rendering'), auto);
  assert.deepEqual(auto, { keyword: 'auto', sampling: 'linear', filter: 'linear' });

  const fit = resolveObjectFitConcrete({
    fit: 'contain',
    contentRect: { x: 0, y: 0, w: 100, h: 50 },
    natural: { width: 100, height: 100 },
  });
  assert.equal(fit.broken, false);
  assert.deepEqual(fit.concreteRect, { x: 25, y: 0, w: 50, h: 50 });
  assert.deepEqual(fit.rect, { x: 25, y: 0, w: 50, h: 50 });
  assert.deepEqual(fit.uvFractions, [0, 0, 1, 1]);
});
