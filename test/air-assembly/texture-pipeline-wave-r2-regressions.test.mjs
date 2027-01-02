import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { createImageResourceLoader, normalizeImageDescriptors } from '../../src/air-assembly/image-resources.mjs';
import { createMockGL2 } from './mock-gl.mjs';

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

function createFakeTextureBackend() {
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

function fakePipeline(extraOptions = {}) {
  const backend = createFakeTextureBackend();
  const pipeline = createAssemblyTexturePipeline({ gl: { __fakeGl: true }, manager: backend, ...extraOptions });
  return { pipeline, backend };
}

function texParamsForHandle(gl) {
  const texId = (target) => target && target.id;
  const byHandle = new Map();
  for (const call of gl.calls) {
    if (call.method === 'texParameteri') {
      const handle = gl.state.textureUnits.get(gl.state.activeTextureUnit)?.[gl.TEXTURE_2D];
      void handle;
    }
    void texId;
  }
  return byHandle;
}

test('P1-1a: slow v1 load without dims never overwrites or retires sync v2 on the same page', async () => {
  const slowGate = createDeferred();
  const { pipeline, backend } = fakePipeline({
    decodeImage: () => slowGate.promise,
  });
  const page = IMAGE_PAGE_BASE + 2000;
  const slow = pipeline.loadImageTexture({ page, src: 'icon.png', version: 1 });
  await flushMicrotasks(4);

  const v2 = pipeline.createImageTexture({ page, width: 16, height: 16, src: 'icon.png', version: 2, source: { id: 'v2' } });
  const v2Handle = pipeline.getTexture(page);
  assert.ok(v2Handle);
  assert.equal(backend.createCalls.length, 1);

  slowGate.resolve({ image: { id: 'v1-late' }, width: 16, height: 16 });
  const lateResult = await slow;
  assert.equal(pipeline.getTexture(page), v2Handle, 'stale v1 did not overwrite the v2 binding');
  assert.equal(pipeline.getTexture(page) === v2Handle, true);
  assert.equal(backend.createCalls.length, 1, 'stale v1 never uploaded');
  assert.equal(backend.textures.size, 1, 'v2 GPU texture was not retired by the stale load');
  assert.equal(backend.releaseCalls.length, 0, 'stale load released nothing');
  const lateEntry = lateResult;
  if (lateEntry) {
    assert.equal(lateEntry.texId, v2.texId, 'stale caller resolves to the current record, not its own upload');
  }
  pipeline.dispose();
});

test('P1-1a mirror: v1 with dims then v2 without dims (both loadImageTexture) keeps v2', async () => {
  const slowGate = createDeferred();
  const fastGate = createDeferred();
  let call = 0;
  const { pipeline, backend } = fakePipeline({
    decodeImage: () => {
      call += 1;
      return call === 1 ? slowGate.promise : fastGate.promise;
    },
  });
  const page = IMAGE_PAGE_BASE + 2001;
  const slow = pipeline.loadImageTexture({ page, width: 16, height: 16, src: 'icon.png', version: 1 });
  await flushMicrotasks(4);
  const fast = pipeline.loadImageTexture({ page, src: 'icon.png', version: 2 });
  await flushMicrotasks(4);
  fastGate.resolve({ image: { id: 'v2' }, width: 16, height: 16 });
  await fast;
  const v2Handle = pipeline.getTexture(page);
  assert.ok(v2Handle);
  assert.equal(backend.createCalls.length, 1);

  slowGate.resolve({ image: { id: 'v1-late' }, width: 16, height: 16 });
  await slow;
  assert.equal(pipeline.getTexture(page), v2Handle, 'late v1 did not overwrite v2');
  assert.equal(backend.createCalls.length, 1, 'late v1 never uploaded');
  assert.equal(backend.textures.size, 1);
  pipeline.dispose();
});

test('P1-1b: sync rebind to another URL wins over a late async load for the old URL (and vice versa orderings)', async () => {
  const gate = createDeferred();
  const { pipeline, backend } = fakePipeline({ decodeImage: () => gate.promise });
  const page = IMAGE_PAGE_BASE + 2002;
  const slow = pipeline.loadImageTexture({ page, src: 'icon.png' });
  await flushMicrotasks(4);
  pipeline.createImageTexture({ page, width: 8, height: 8, src: 'other.png', source: { id: 'other' } });
  const otherHandle = pipeline.getTexture(page);
  assert.ok(otherHandle);

  gate.resolve({ image: { id: 'icon-late' }, width: 8, height: 8 });
  await slow;
  assert.equal(pipeline.getTexture(page), otherHandle, 'late icon.png load did not overwrite other.png');
  assert.equal(backend.textures.size, 1, 'late load uploaded nothing');
  pipeline.dispose();
});

test('P1-1b: two concurrent loads on one page for different URLs; later URL wins regardless of resolve order', async () => {
  const gateA = createDeferred();
  const gateB = createDeferred();
  let call = 0;
  const { pipeline, backend } = fakePipeline({
    decodeImage: () => {
      call += 1;
      return call === 1 ? gateA.promise : gateB.promise;
    },
  });
  const page = IMAGE_PAGE_BASE + 2003;
  const a = pipeline.loadImageTexture({ page, src: 'a.png' });
  const b = pipeline.loadImageTexture({ page, src: 'b.png' });
  await flushMicrotasks(4);
  gateB.resolve({ image: { id: 'b' }, width: 8, height: 8 });
  await b;
  const bHandle = pipeline.getTexture(page);
  assert.ok(bHandle);
  gateA.resolve({ image: { id: 'a-late' }, width: 8, height: 8 });
  await a;
  assert.equal(pipeline.getTexture(page), bHandle, 'older A load resolving last did not overwrite B');
  assert.equal(backend.textures.size, 1, 'A never uploaded a second texture');
  pipeline.dispose();
});

test('P1-2: sync version bump on one page keeps sibling pages on the old version alive', () => {
  const { pipeline, backend } = fakePipeline();
  const pa = IMAGE_PAGE_BASE + 2100;
  const pb = IMAGE_PAGE_BASE + 2101;
  const pc = IMAGE_PAGE_BASE + 2102;
  pipeline.createImageTexture({ page: pa, width: 16, height: 16, src: 'a.png', version: 1, source: { id: 'v1' } });
  pipeline.createImageTexture({ page: pb, width: 16, height: 16, src: 'a.png', version: 1, source: { id: 'v1' } });
  pipeline.createImageTexture({ page: pc, width: 16, height: 16, src: 'a.png', version: 1, source: { id: 'v1' } });
  const v1Handle = pipeline.getTexture(pb);
  assert.equal(backend.createCalls.length, 1);

  pipeline.createImageTexture({ page: pa, width: 16, height: 16, src: 'a.png', version: 2, source: { id: 'v2' } });
  assert.equal(pipeline.getTexture(pb), v1Handle, 'pb still binds v1 after pa bumped to v2');
  assert.equal(pipeline.getTexture(pc), v1Handle, 'pc still binds v1 after pa bumped to v2');
  assert.notEqual(pipeline.getTexture(pa), v1Handle, 'pa binds v2');
  assert.equal(backend.textures.size, 2, 'v1 and v2 both live while bound');
  assert.equal(backend.releaseCalls.length, 0, 'v1 not released while siblings bind it');

  pipeline.releaseImageTexture(pb);
  assert.equal(backend.textures.size, 2, 'v1 still live via pc');
  pipeline.releaseImageTexture(pc);
  assert.equal(backend.textures.size, 1, 'v1 freed after its last alias released');
  assert.equal(backend.releaseCalls.length, 1);
  pipeline.dispose();
});

test('P1-3: different canonical URLs sharing one source handle never merge', () => {
  const { pipeline, backend } = fakePipeline();
  const shared = { id: 'shared-wrapper' };
  const p1 = IMAGE_PAGE_BASE + 2200;
  const p2 = IMAGE_PAGE_BASE + 2201;
  pipeline.createImageTexture({ page: p1, width: 32, height: 32, src: 'https://a.com/1.png', source: shared });
  pipeline.createImageTexture({ page: p2, width: 32, height: 32, src: 'https://b.com/2.png', source: shared });
  assert.notEqual(pipeline.getTexture(p1), pipeline.getTexture(p2), 'distinct URLs keep distinct textures');
  assert.equal(backend.createCalls.length, 2, 'one upload per distinct URL');
  pipeline.dispose();
});

test('P1-4: uvRect/atlasRect/subRect are draw-time windows and never split the texture', () => {
  const { pipeline, backend } = fakePipeline();
  const source = { id: 'atlas-img' };
  let page = IMAGE_PAGE_BASE + 2300;
  const handles = [];
  for (const crop of [
    {},
    { uvRect: [0, 0, 0.5, 0.5] },
    { uvRect: [0.5, 0.5, 1, 1] },
    { atlasRect: { x: 0, y: 0, width: 16, height: 16 } },
    { subRect: [0, 0, 32, 32] },
    { region: { u0: 0.25, v0: 0.25, u1: 0.75, v1: 0.75 } },
  ]) {
    const current = page;
    page += 1;
    pipeline.createImageTexture({ page: current, width: 32, height: 32, src: 'tile.png', source, ...crop });
    handles.push(pipeline.getTexture(current));
  }
  assert.equal(new Set(handles).size, 1, 'all UV crops share one texture');
  assert.equal(backend.createCalls.length, 1, 'one upload for all crops of the same image');
  pipeline.dispose();
});

test('P1-4 GL fidelity: premultiply/flipY/colorSpace key as applied state; wrap and sampler state is what is uploaded', () => {
  const gl = createMockGL2({});
  const pipeline = createAssemblyTexturePipeline({ gl });
  const source = { id: 'opaque', width: 16, height: 16 };
  const basePage = IMAGE_PAGE_BASE + 2400;
  pipeline.createImageTexture({ page: basePage, width: 16, height: 16, src: 'gl.png', source, premultiply: true, flipY: true, colorSpace: 'display-p3' });
  pipeline.createImageTexture({ page: basePage + 1, width: 16, height: 16, src: 'gl.png', source });
  assert.equal(pipeline.getTexture(basePage), pipeline.getTexture(basePage + 1), 'unsupported variants share the applied-state texture');
  assert.equal(gl.calls.filter((c) => c.method === 'createTexture').length, 1);
  const pixelStores = gl.calls.filter((c) => c.method === 'pixelStorei');
  for (const call of pixelStores) {
    // UNPACK_FLIP_Y_WEBGL (0x9240) and UNPACK_PREMULTIPLY_ALPHA_WEBGL (0x9241)
    // stay pinned false by the manager; the pipeline must not claim otherwise.
    if (call.args[0] === 0x9240 || call.args[0] === 0x9241) {
      assert.equal(call.args[1], false);
    }
  }

  // Wrap fidelity: wrapS repeat + wrapT clamp must upload CLAMP on both axes
  // (the single applied mode), and mirrored-repeat must share with clamp.
  const gl2 = createMockGL2({});
  const p2 = createAssemblyTexturePipeline({ gl: gl2 });
  p2.createImageTexture({ page: basePage + 10, width: 16, height: 16, src: 'w.png', source, wrapS: 'repeat', wrapT: 'clamp' });
  p2.createImageTexture({ page: basePage + 11, width: 16, height: 16, src: 'w.png', source, wrap: 'clamp' });
  p2.createImageTexture({ page: basePage + 12, width: 16, height: 16, src: 'w.png', source, wrap: 'mirrored-repeat' });
  assert.equal(p2.getTexture(basePage + 10), p2.getTexture(basePage + 11), 'mixed-axis wrap collapses to the applied clamp mode');
  assert.equal(p2.getTexture(basePage + 12), p2.getTexture(basePage + 11), 'mirrored-repeat shares the applied clamp texture');
  assert.equal(gl2.calls.filter((c) => c.method === 'createTexture').length, 1);
  const wrapParams = gl2.calls.filter((c) => c.method === 'texParameteri' && (c.args[1] === gl2.TEXTURE_WRAP_S || c.args[1] === gl2.TEXTURE_WRAP_T));
  assert.ok(wrapParams.length > 0);
  for (const call of wrapParams) {
    assert.equal(call.args[2], gl2.CLAMP_TO_EDGE, 'WRAP_S/T both upload CLAMP_TO_EDGE for the collapsed mode');
  }

  // Both-axes repeat uploads REPEAT on both axes as its own texture.
  p2.createImageTexture({ page: basePage + 13, width: 16, height: 16, src: 'w.png', source, wrap: 'repeat' });
  assert.notEqual(p2.getTexture(basePage + 13), p2.getTexture(basePage + 11), 'repeat/repeat is a distinct applied mode');
  pipeline.dispose();
  p2.dispose();
});

test('P2-1: same-page rebind to bare data (no src) replaces a URL-bound page', () => {
  const { pipeline, backend } = fakePipeline();
  const page = IMAGE_PAGE_BASE + 2500;
  const urlEntry = pipeline.createImageTexture({ page, width: 8, height: 8, src: 'b.png', source: { id: 'b' } });
  const pixels = new Uint8Array(8 * 8 * 4).fill(7);
  const dataEntry = pipeline.createImageTexture({ page, width: 8, height: 8, data: pixels });
  assert.notEqual(dataEntry.texId, urlEntry.texId, 'bare-data rebind uploads the new payload instead of returning the URL entry');
  assert.equal(backend.createCalls.length, 2);
  assert.equal(backend.createCalls[1].data, pixels, 'second upload carries the new pixel buffer');
  assert.equal(backend.textures.size, 1, 'old URL texture released after its last alias rebound');
  // Repeating the identical data request is idempotent.
  const again = pipeline.createImageTexture({ page, width: 8, height: 8, data: pixels });
  assert.equal(again, dataEntry);
  // Different pixels on the same page upload again.
  const pixels2 = new Uint8Array(8 * 8 * 4).fill(9);
  const replaced = pipeline.createImageTexture({ page, width: 8, height: 8, data: pixels2 });
  assert.notEqual(replaced.texId, dataEntry.texId);
  pipeline.dispose();
});

test('P2-2: shared entries are per-page wrappers whose .page matches the caller', () => {
  const { pipeline } = fakePipeline();
  const e1 = pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 65536, width: 8, height: 8, src: 'x.png', source: { id: 'x' } });
  const e2 = pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 65537, width: 8, height: 8, src: 'x.png', source: { id: 'x' } });
  assert.equal(e1.page, IMAGE_PAGE_BASE + 65536);
  assert.equal(e2.page, IMAGE_PAGE_BASE + 65537, 'second page does not inherit the first caller page');
  assert.notEqual(e1, e2, 'per-page entry objects');
  assert.equal(e1.texId, e2.texId, 'entries still share the one GPU texture');
  assert.equal(e1.record, e2.record);
  pipeline.dispose();
});

test('P2-3: updateImageTexture on a shared record rebinds only the updated page', () => {
  const { pipeline, backend } = fakePipeline();
  const pa = IMAGE_PAGE_BASE + 2600;
  const pb = IMAGE_PAGE_BASE + 2601;
  pipeline.createImageTexture({ page: pa, width: 8, height: 8, src: 'shared.png', data: new Uint8Array(8 * 8 * 4).fill(1) });
  pipeline.createImageTexture({ page: pb, width: 8, height: 8, src: 'shared.png', data: new Uint8Array(8 * 8 * 4).fill(1) });
  const sharedTexId = pipeline.getImageTextureEntry(pa).texId;
  assert.equal(pipeline.getImageTextureEntry(pb).texId, sharedTexId);

  const newPixels = new Uint8Array(8 * 8 * 4).fill(200);
  const entryB = pipeline.updateImageTexture(pb, { data: newPixels, width: 8, height: 8 });
  assert.notEqual(entryB.texId, sharedTexId, 'shared record is not mutated in place for one page');
  assert.equal(pipeline.getImageTextureEntry(pa).texId, sharedTexId, 'page A keeps the original shared texture');
  const aUpload = backend.textures.get(sharedTexId);
  assert.ok(aUpload, 'original texture still live for A');
  assert.equal(aUpload.lastUpdate, undefined, 'no in-place texSubImage2D touched the shared texture');
  pipeline.dispose();
});

test('review P2-1: solo premultiply updateImageTexture uploads premultiplied pixels in place', () => {
  const { pipeline, backend } = fakePipeline();
  const page = IMAGE_PAGE_BASE + 2620;
  const entry = pipeline.createImageTexture({
    page, width: 1, height: 1, data: new Uint8Array([200, 100, 50, 128]), premultiply: true,
  });
  assert.deepEqual(Array.from(backend.textures.get(entry.texId).opts.data), [100, 50, 25, 128]);

  const upd = new Uint8Array([100, 100, 100, 128]);
  const updated = pipeline.updateImageTexture(page, { data: upd, width: 1, height: 1, premultiply: true });
  assert.equal(updated.texId, entry.texId, 'solo record updates in place');
  assert.deepEqual(
    Array.from(backend.textures.get(entry.texId).lastUpdate.data),
    [50, 50, 50, 128],
    'in-place upload carries premultiplied pixels, not raw payload',
  );
  assert.deepEqual(Array.from(upd), [100, 100, 100, 128], 'caller buffer is not mutated');
  pipeline.dispose();
});

test('review P2-1: solo flipY updateImageTexture uploads row-flipped pixels in place', () => {
  const { pipeline, backend } = fakePipeline();
  const page = IMAGE_PAGE_BASE + 2621;
  const entry = pipeline.createImageTexture({
    page, width: 1, height: 2,
    data: new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]), flipY: true,
  });
  assert.deepEqual(Array.from(backend.textures.get(entry.texId).opts.data), [40, 50, 60, 255, 10, 20, 30, 255]);

  const upd = new Uint8Array([70, 80, 90, 255, 100, 110, 120, 255]);
  const updated = pipeline.updateImageTexture(page, { data: upd, width: 1, height: 2, flipY: true });
  assert.equal(updated.texId, entry.texId, 'solo record updates in place');
  assert.deepEqual(
    Array.from(backend.textures.get(entry.texId).lastUpdate.data),
    [100, 110, 120, 255, 70, 80, 90, 255],
    'in-place upload carries flipped rows, not raw payload order',
  );
  assert.deepEqual(Array.from(upd), [70, 80, 90, 255, 100, 110, 120, 255], 'caller buffer is not mutated');
  pipeline.dispose();
});

test('P2-4: identical concurrent same-page calls return the identical promise', async () => {
  const gate = createDeferred();
  const { pipeline } = fakePipeline({ decodeImage: () => gate.promise.then(() => ({ image: { id: 'p' }, width: 8, height: 8 })) });
  const page = IMAGE_PAGE_BASE + 2700;
  const first = pipeline.loadImageTexture({ page, src: 'same.png' });
  const second = pipeline.loadImageTexture({ page, src: 'same.png' });
  assert.equal(first, second, 'same in-flight same-page request returns the same promise object');
  gate.resolve();
  await Promise.all([first, second]);
  assert.ok(pipeline.getTexture(page));
  pipeline.dispose();
});

test('P2-5: draw-time uvRect stays out of texture identity while hostile atlas identity getters throw', () => {
  const { pipeline } = fakePipeline();
  let decodeCalls = 0;
  const decodeSpy = () => {
    decodeCalls += 1;
    return Promise.resolve({ source: { id: 'fallback' }, width: 4, height: 4 });
  };
  const hostileUv = [0, 0, 1, 1];
  Object.defineProperty(hostileUv, 'map', {
    get() { throw new Error('hostile map getter'); },
  });
  const hostileAtlasOptions = new Proxy({}, {
    ownKeys() { throw new Error('hostile ownKeys'); },
  });

  assert.doesNotThrow(() => pipeline.getCanonicalImageKey({ src: 'a.png', uvRect: hostileUv }));
  assert.throws(
    () => pipeline.getCanonicalImageKey({ src: 'a.png', atlasKey: hostileUv }),
    /hostile map getter/,
  );
  assert.throws(
    () => pipeline.getCanonicalImageKey({ src: 'a.png', atlasOptions: hostileAtlasOptions }),
    /hostile ownKeys/,
  );
  assert.throws(
    () => pipeline.invalidateImageTexture({ src: 'a.png', atlasKey: hostileUv }),
    /hostile map getter/,
  );
  assert.throws(
    () => pipeline.invalidateImageTexture({ src: 'a.png', atlasOptions: hostileAtlasOptions }),
    /hostile ownKeys/,
  );
  assert.throws(
    () => pipeline.loadImageTexture({ src: 'a.png', atlasOptions: hostileAtlasOptions, page: IMAGE_PAGE_BASE + 2800, decodeImage: decodeSpy }),
    /hostile ownKeys/,
  );
  assert.equal(decodeCalls, 0, 'fallback decoder spy never invoked on key derivation failure');
  assert.equal(pipeline.getStats().imageInFlight, 0);
  pipeline.dispose();
});

test('P2-6 (probe): real image loader dedupes relative-vs-absolute spellings to one decode/upload on the shared page', async () => {
  const decodeInputs = [];
  const descriptors = normalizeImageDescriptors([
    { src: 'icons/sword.png' },
    { src: './icons/sword.png' },
    { src: 'icons/../icons/sword.png' },
    { src: 'https://site.com/games/clash/icons/sword.png' },
  ], { baseUrl: 'https://site.com/games/clash/' });
  assert.ok(Array.isArray(descriptors) && descriptors.length === 4, 'loader descriptors built for all four spellings');

  let decodeCount = 0;
  const gl = createMockGL2({});
  const texturePipeline = createAssemblyTexturePipeline({ gl }); // as assembly.mjs constructs it: no baseUrl
  const loader = createImageResourceLoader({
    platform: {
      decodeImage: (input) => {
        decodeCount += 1;
        decodeInputs.push(input);
        return Promise.resolve({ image: { id: `decoded-${input}` }, width: 16, height: 16 });
      },
    },
    texturePipeline,
    descriptors,
    baseUrl: 'https://site.com/games/clash/',
  });
  const result = await loader.load();
  assert.equal(result.ok, true, `image loader uploads all descriptors (${result.message || ''})`);
  assert.equal(decodeCount, 1, 'M1372 loader dedup: four spellings of one resolved URL decode once');
  assert.deepEqual(decodeInputs, ['https://site.com/games/clash/icons/sword.png'], 'loader resolves every spelling to the same absolute decode input');
  assert.equal(gl.calls.filter((c) => c.method === 'createTexture').length, 1, 'M1372 dedup: all four spellings share a single upload on the shared IMAGE_PAGE_BASE page');
  const entries = loader.getEntries();
  assert.equal(entries.length, 1, 'getEntries lists only the unique uploaded page after dedup');
  assert.equal(entries[0].page, IMAGE_PAGE_BASE, 'the single uploaded page is IMAGE_PAGE_BASE');
  assert.equal(loader.getStats().loaded, 4, 'getStats().loaded counts every descriptor including duplicates');
  assert.deepEqual(loader.getStats().pages, [IMAGE_PAGE_BASE], 'getStats().pages lists only the unique uploaded page');
  assert.equal(result.entries.length, 4, 'load() result publishes an entry per descriptor');
  assert.ok(result.entries.every((entry) => entry.page === IMAGE_PAGE_BASE), 'all four descriptor entries share IMAGE_PAGE_BASE');
  texturePipeline.dispose();
});

test('P2-6: per-spec baseUrl canonicalizes relative and absolute spellings to one texture', () => {
  const { pipeline, backend } = fakePipeline();
  const source = { id: 'sword' };
  let page = IMAGE_PAGE_BASE + 2900;
  for (const src of ['icons/sword.png', './icons/sword.png', 'icons/../icons/sword.png', 'https://site.com/games/clash/icons/sword.png']) {
    const current = page;
    page += 1;
    pipeline.createImageTexture({ page: current, width: 16, height: 16, src, source, baseUrl: 'https://site.com/games/clash/' });
  }
  assert.equal(backend.createCalls.length, 1, 'all four spellings share one upload when the descriptor carries baseUrl');
  const handles = new Set([2900, 2901, 2902, 2903].map((n) => pipeline.getTexture(IMAGE_PAGE_BASE + n)));
  assert.equal(handles.size, 1);
  pipeline.dispose();
});
