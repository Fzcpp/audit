import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function countGlCalls(gl, name) {
  return gl.calls.filter((c) => c.method === name).length;
}

test('real createTextureManager over mock GL2 uploads shared URL once and deletes GL texture only after last alias release', () => {
  const gl = createMockGL2({});
  const pipeline = createAssemblyTexturePipeline({ gl });
  const source = { __mockSource: true, width: 32, height: 32 };

  for (let i = 0; i < 20; i += 1) {
    pipeline.createImageTexture({
      page: IMAGE_PAGE_BASE + 1000 + i,
      width: 32,
      height: 32,
      src: 'https://cdn.test/cards/knight.png',
      source,
    });
  }

  assert.equal(countGlCalls(gl, 'createTexture'), 1, 'GL createTexture called exactly once');
  assert.equal(countGlCalls(gl, 'texStorage2D'), 1, 'GL texStorage2D allocated once');
  assert.equal(countGlCalls(gl, 'texSubImage2D'), 1, 'pixels uploaded once to GPU');
  assert.equal(pipeline.manager.getStats().textures, 1);

  const sharedHandle = pipeline.getTexture(IMAGE_PAGE_BASE + 1000);
  assert.ok(sharedHandle);
  for (let i = 1; i < 20; i += 1) {
    assert.equal(pipeline.getTexture(IMAGE_PAGE_BASE + 1000 + i), sharedHandle);
  }

  for (let i = 0; i < 19; i += 1) {
    assert.equal(pipeline.releaseImageTexture(IMAGE_PAGE_BASE + 1000 + i), true);
  }
  assert.equal(countGlCalls(gl, 'deleteTexture'), 0, 'GL texture not deleted while one page still binds it');
  assert.equal(pipeline.getTexture(IMAGE_PAGE_BASE + 1019), sharedHandle);

  assert.equal(pipeline.releaseImageTexture(IMAGE_PAGE_BASE + 1019), true);
  assert.equal(countGlCalls(gl, 'deleteTexture'), 1, 'GL texture deleted when final alias released');
  assert.equal(pipeline.manager.getStats().textures, 0);

  // Re-registering a page with a fresh URL after release uploads cleanly and never serves retired binding.
  pipeline.createImageTexture({
    page: IMAGE_PAGE_BASE + 1000,
    width: 32,
    height: 32,
    src: 'https://cdn.test/cards/knight.png',
    source,
  });
  assert.equal(countGlCalls(gl, 'createTexture'), 2);
  pipeline.dispose();
  assert.equal(pipeline.manager.getStats().textures, 0);
});

test('synchronous createImageTexture with version bump or reload replaces page binding and releases superseded texture', () => {
  const created = new Map();
  let seq = 1;
  let releases = 0;
  const fakeManager = {
    createTexture(opts) {
      const texId = seq++;
      created.set(texId, { texId, opts });
      return texId;
    },
    release(texId) {
      if (!created.delete(texId)) return false;
      releases += 1;
      return true;
    },
    getTextureHandle(texId) {
      return created.get(texId).handle || (created.get(texId).handle = { texId });
    },
    updateSubTexture() {
      return true;
    },
  };
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager: fakeManager });
  const page = IMAGE_PAGE_BASE + 1100;
  const e1 = pipeline.createImageTexture({ page, width: 8, height: 8, src: 'sprite.png', version: 1, source: { id: 'v1' } });
  const h1 = pipeline.getTexture(page);
  assert.equal(created.size, 1);

  const e2 = pipeline.createImageTexture({ page, width: 8, height: 8, src: 'sprite.png', version: 2, source: { id: 'v2' } });
  const h2 = pipeline.getTexture(page);
  assert.notEqual(e2, e1);
  assert.notEqual(h2, h1, 'version bump produced a new GL texture handle');
  assert.equal(created.size, 1, 'only one live texture after version bump');
  assert.equal(releases, 1, 'old v1 texture released');

  const e2Repeat = pipeline.createImageTexture({ page, width: 8, height: 8, src: 'sprite.png', version: 2, source: { id: 'v2-other-obj' } });
  assert.equal(e2Repeat, e2, 'same page + same version stays idempotent');
  assert.equal(created.size, 1);

  const eReload = pipeline.createImageTexture({ page, width: 8, height: 8, src: 'sprite.png', version: 2, reload: true, source: { id: 'v2-forced' } });
  assert.notEqual(eReload, e2, 'explicit reload:true re-uploads even for same version');
  assert.equal(created.size, 1);
  assert.equal(releases, 2);

  // Explicit invalidateImageTexture on page drops binding; subsequent createImageTexture uploads once.
  assert.equal(pipeline.invalidateImageTexture(page), true);
  assert.equal(pipeline.getTexture(page), null);
  assert.equal(created.size, 0, 'no unreferenced texture left behind after page invalidation');
  pipeline.createImageTexture({ page, width: 8, height: 8, src: 'sprite.png', version: 2, source: { id: 'v2-after' } });
  assert.ok(pipeline.getTexture(page));
  assert.equal(created.size, 1);
});

test('updateImageTexture re-uploads pixels in place on same page and same texture handle', () => {
  const updates = [];
  const handles = new Map();
  let creates = 0;
  const fakeManager = {
    createTexture() {
      creates += 1;
      return creates;
    },
    release() { return true; },
    getTextureHandle(texId) {
      if (!handles.has(texId)) handles.set(texId, { texId });
      return handles.get(texId);
    },
    updateSubTexture(texId, opts) {
      updates.push({ texId, ...opts });
      return true;
    },
  };
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager: fakeManager });
  const page = IMAGE_PAGE_BASE + 1200;
  const pixels1 = new Uint8Array(8 * 8 * 4).fill(10);
  const e1 = pipeline.createImageTexture({ page, width: 8, height: 8, data: pixels1, src: 'tile.png' });
  const handle1 = pipeline.getTexture(page);

  const pixels2 = new Uint8Array(8 * 8 * 4).fill(200);
  const e2 = pipeline.updateImageTexture(page, { data: pixels2, width: 8, height: 8 });
  assert.ok(e2);
  assert.equal(pipeline.getTexture(page), handle1, 'in-place pixel update keeps texture handle');
  assert.equal(creates, 1, 'no new texture allocated for in-place pixel update');
  assert.equal(updates.length, 1);
  assert.deepEqual(Array.from(updates[0].data), Array.from(pixels2));
  assert.equal(e1.texId, e2.texId);
});

test('page src change replaces binding and frees orphan old texture without touching shared users', () => {
  const gl = createMockGL2({});
  const pipeline = createAssemblyTexturePipeline({ gl });
  const sharedUrl = 'https://cdn.test/shared-icon.png';
  const otherUrl = 'https://cdn.test/other-icon.png';
  const pA = IMAGE_PAGE_BASE + 1400;
  const pB = IMAGE_PAGE_BASE + 1401;
  const pOther = IMAGE_PAGE_BASE + 1402;

  pipeline.createImageTexture({ page: pA, width: 16, height: 16, src: sharedUrl, source: { id: 'a' } });
  pipeline.createImageTexture({ page: pB, width: 16, height: 16, src: sharedUrl, source: { id: 'b' } });
  const sharedHandle = pipeline.getTexture(pA);
  assert.equal(pipeline.getTexture(pB), sharedHandle);
  assert.equal(countGlCalls(gl, 'createTexture'), 1);

  // pA switches to a different URL directly (no explicit release first); pB still uses shared texture.
  pipeline.createImageTexture({ page: pA, width: 16, height: 16, src: otherUrl, source: { id: 'c' } });
  assert.equal(countGlCalls(gl, 'createTexture'), 2, 'src change on page uploaded the new URL');
  assert.equal(countGlCalls(gl, 'deleteTexture'), 0, 'shared texture not deleted because pB still binds it');
  assert.equal(pipeline.getTexture(pB), sharedHandle);
  assert.notEqual(pipeline.getTexture(pA), sharedHandle);

  // Move pB to otherUrl too: now last shared user left, old shared texture must be released (no leak).
  pipeline.createImageTexture({ page: pB, width: 16, height: 16, src: otherUrl, source: { id: 'c' } });
  assert.equal(pipeline.getTexture(pA), pipeline.getTexture(pB), 'pB reuses already-cached otherUrl texture');
  assert.equal(countGlCalls(gl, 'createTexture'), 2, 'no extra upload for already-cached otherUrl');
  assert.equal(countGlCalls(gl, 'deleteTexture'), 1, 'orphan old shared texture deleted once unreferenced');
  pipeline.dispose();
});

test('releasing one page during an in-flight shared load does not cancel the load for the other page', async () => {
  let resolveDecode;
  let decodeCalls = 0;
  const decodeImage = () => {
    decodeCalls += 1;
    return new Promise((res) => { resolveDecode = res; });
  };
  const gl = createMockGL2({});
  const pipeline = createAssemblyTexturePipeline({ gl, decodeImage });
  const p1 = IMAGE_PAGE_BASE + 1500;
  const p2 = IMAGE_PAGE_BASE + 1501;

  const first = pipeline.loadImageTexture({ page: p1, src: 'shared-load.png' });
  const second = pipeline.loadImageTexture({ page: p2, src: 'shared-load.png' });
  pipeline.releaseImageTexture(p1);

  resolveDecode({ image: { id: 'late' }, width: 10, height: 10 });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(decodeCalls, 1, 'single decode shared');
  assert.equal(r1, null, 'released page 1 does not bind a late result');
  assert.equal(pipeline.getTexture(p1), null);
  assert.ok(r2 && pipeline.getTexture(p2), 'page 2 still receives the shared texture');
  assert.equal(pipeline.manager.getStats().textures, 1);
  pipeline.dispose();
});

test('20 shuffled frame descriptor objects with non-content keys and node ids still collapse to one upload', () => {
  const gl = createMockGL2({});
  const pipeline = createAssemblyTexturePipeline({ gl });
  const source = { id: 'sheep-tile-42', width: 40, height: 40 };
  const order = Array.from({ length: 20 }, (_, i) => i).sort(() => 0.5 - Math.random());
  for (const index of order) {
    const page = IMAGE_PAGE_BASE + 1300 + index;
    pipeline.createImageTexture({
      page,
      src: index % 2 === 0 ? 'tiles/sheep.png' : '/tiles/sheep.png',
      baseUrl: undefined,
      width: 40,
      height: 40,
      source,
      frameIndex: index,
      drawItemIndex: 19 - index,
      atlasPageIndex: undefined,
      nodeId: 10000 + index,
    });
  }
  assert.equal(pipeline.getStats().imageUploads, 1);
  assert.equal(pipeline.getStats().imageTextures, 1);
  assert.equal(pipeline.getStats().imageEntries, 20);
  assert.equal(countGlCalls(gl, 'texSubImage2D'), 1);
});
