import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

function makeFakeManager() {
  let nextId = 1;
  const created = [];
  const released = [];
  const updates = [];
  return {
    created,
    released,
    updates,
    createTexture(opts) {
      const texId = nextId;
      nextId += 1;
      created.push({ texId, opts });
      return texId;
    },
    release(texId) {
      released.push(texId);
    },
    updateSubTexture(texId, opts) {
      updates.push({ texId, opts });
    },
    getTextureHandle(texId) {
      return { texId };
    },
  };
}

function makeFakeDoc(initial = {}) {
  const cache = new Map(Object.entries(initial));
  const subscribers = new Set();
  return {
    imageCache: cache,
    _imageCache: cache,
    cache,
    subscribers,
    getDecodedImage(src) {
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    getDecodedImageFor(img) {
      if (img && img._decodedImage) return img._decodedImage;
      const src = img && img._attrs && typeof img._attrs.get === 'function' ? img._attrs.get('src') : undefined;
      if (src === undefined || src === null) return null;
      const value = cache.get(String(src));
      return value === undefined ? null : value;
    },
    onDirtyBatch(cb) {
      subscribers.add(cb);
      return () => {
        subscribers.delete(cb);
      };
    },
    fireDirty() {
      for (const cb of Array.from(subscribers)) cb([{ node: null, mask: 4 }]);
    },
  };
}

function decodedEntry(src, width, height, extra = {}) {
  return { image: { native: src }, width, height, src, ...extra };
}

function pixelsEntry(src, width, height, fill) {
  return {
    data: new Uint8Array(width * height * 4).fill(fill),
    width,
    height,
    src,
  };
}

function assertUnknownPage(fn, page, startPage = IMAGE_PAGE_BASE) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RangeError, `expected RangeError, got ${err}`);
    assert.equal(err.code, 'ERR_AIR_TEXTURE_IMAGE_UNKNOWN_PAGE');
    assert.equal(err.page, page);
    assert.equal(err.startPage, startPage);
    return true;
  });
}

test('releasePage frees the GL texture and unpublishes the owning entry', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const resource = uploader.upload('a.png');
  assert.equal(tm.getStats().textures, 1);

  assert.equal(uploader.releasePage(resource.page), true);
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(gl.textures[0].deleted, true);
  assert.equal(uploader.has('a.png'), false);
  assert.equal(uploader.resourceMap.has('a.png'), false);
  assert.equal(uploader.getTextureHandle(resource.page), null);
});

test('releasePage is idempotent for an already-released page', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('a.png');
  assert.equal(uploader.releasePage(IMAGE_PAGE_BASE), true);
  assert.equal(uploader.releasePage(IMAGE_PAGE_BASE), false);
  assert.equal(uploader.releasePage(IMAGE_PAGE_BASE), false);
  assert.equal(gl.callsTo('deleteTexture').length, 1, 'GL texture deleted exactly once');
});

test('releaseImageTexture(page) is an alias for releasePage(page)', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  const texId = uploader.getEntry('a.png').texId;

  assert.equal(uploader.releaseImageTexture(IMAGE_PAGE_BASE), true);
  assert.deepEqual(manager.released, [texId]);
  assert.equal(uploader.has('a.png'), false);
  assert.equal(uploader.releaseImageTexture(IMAGE_PAGE_BASE), false);
});

test('releasePage on a valid but unowned page is a no-op returning false', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  assert.equal(uploader.releasePage(IMAGE_PAGE_BASE + 4096), false);
  assert.equal(uploader.has('a.png'), true, 'live entry untouched');
  assert.equal(manager.released.length, 0);
});

test('releasePage rejects invalid page tokens with a structured error and keeps state intact', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  for (const bad of [null, undefined, NaN, 1.5, -1, 0, IMAGE_PAGE_BASE - 1, String(IMAGE_PAGE_BASE), true, {}, []]) {
    assertUnknownPage(() => uploader.releasePage(bad), bad);
  }
  assert.equal(uploader.has('a.png'), true);
  assert.equal(manager.released.length, 0);
});

test('released page is reused lowest-free by the next allocation', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
    'd.png': decodedEntry('d.png', 1, 1),
    'e.png': decodedEntry('e.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.equal(uploader.upload('a.png').page, IMAGE_PAGE_BASE);
  assert.equal(uploader.upload('b.png').page, IMAGE_PAGE_BASE + 1);
  assert.equal(uploader.upload('c.png').page, IMAGE_PAGE_BASE + 2);

  assert.equal(uploader.releasePage(IMAGE_PAGE_BASE + 1), true);
  assert.equal(uploader.upload('d.png').page, IMAGE_PAGE_BASE + 1, 'hole reused before extending');
  assert.equal(uploader.upload('e.png').page, IMAGE_PAGE_BASE + 3);
  assert.deepEqual(
    uploader.getStats().pages,
    [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2, IMAGE_PAGE_BASE + 3],
  );
});

test('reuse respects a custom startPage', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, startPage: 70000 });

  assert.equal(uploader.upload('a.png').page, 70000);
  assert.equal(uploader.releasePage(70000), true);
  assert.equal(uploader.upload('b.png').page, 70000);
  assertUnknownPage(() => uploader.releasePage(69999), 69999, 70000);
});

test('release(src) returns the page to the reuse pool', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  uploader.upload('b.png');
  assert.equal(uploader.release('a.png'), true);

  assert.equal(uploader.upload('c.png').page, IMAGE_PAGE_BASE, 'page freed via release(src) reused');
});

test('releaseAll frees every page so allocation restarts at startPage', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.upload('a.png');
  uploader.upload('b.png');
  assert.deepEqual(uploader.releaseAll(), { released: true });
  assert.equal(manager.released.length, 2);
  assert.deepEqual(uploader.getStats().pages, []);

  assert.equal(uploader.upload('c.png').page, IMAGE_PAGE_BASE);
});

test('syncFromDoc prune returns the evicted page to the pool', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  uploader.syncFromDoc();
  assert.deepEqual(uploader.getStats().pages, [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1]);

  doc.cache.delete('b.png');
  uploader.syncFromDoc();
  assert.equal(uploader.has('b.png'), false);

  doc.cache.set('c.png', decodedEntry('c.png', 1, 1));
  const resource = uploader.upload('c.png');
  assert.equal(resource.page, IMAGE_PAGE_BASE + 1, 'pruned page reused');
});

test('releasePage only affects the owning entry', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const a = uploader.upload('a.png');
  const b = uploader.upload('b.png');
  const bTexId = uploader.getEntry('b.png').texId;

  assert.equal(uploader.releasePage(a.page), true);
  assert.equal(uploader.has('b.png'), true);
  assert.equal(uploader.get('b.png'), b);
  assert.equal(uploader.getTextureHandle(b.page).texId, bTexId);
  assert.deepEqual(manager.released, [uploader.getEntry('a.png')?.texId ?? manager.created[0].texId]);
});

test('a reused page releases its new owner, not the stale one (ownership/ABA)', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const aPage = uploader.upload('a.png').page;
  const aTexId = uploader.getEntry('a.png').texId;
  assert.equal(uploader.releasePage(aPage), true);

  const b = uploader.upload('b.png');
  assert.equal(b.page, aPage, 'page reused by b');
  const bTexId = uploader.getEntry('b.png').texId;
  assert.notEqual(bTexId, aTexId);
  assert.equal(uploader.getTextureHandle(aPage).texId, bTexId, 'handle lookup follows current owner');

  assert.equal(uploader.releasePage(aPage), true);
  assert.equal(uploader.has('b.png'), false);
  assert.deepEqual(manager.released, [aTexId, bTexId]);
});

test('replacing an entry texture keeps the same page', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const firstTexId = uploader.getEntry('a.png').texId;

  doc.cache.set('a.png', { image: { native: 'a-v2' }, width: 3, height: 3, src: 'a.png' });
  const second = uploader.upload('a.png');

  assert.equal(second.page, first.page);
  assert.deepEqual(manager.released, [firstTexId], 'stale texture released on replace');
  assert.equal(uploader.getStats().entries, 1);
});

test('updateImageTexture replaces a source-handle texture in place on the same page', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const firstTexId = uploader.getEntry('a.png').texId;

  doc.cache.set('a.png', { image: { native: 'a-v2' }, width: 2, height: 2, src: 'a.png' });
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(second.src, 'a.png');
  assert.deepEqual(manager.released, [firstTexId]);
  assert.equal(manager.created.length, 2);
  assert.equal(uploader.getEntry('a.png').texId, manager.created[1].texId);
  assert.equal(uploader.resourceMap.get('a.png'), second);
});

test('updateImageTexture accepts an explicit decoded override', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const override = { image: { native: 'override' }, width: 4, height: 1, src: 'a.png' };
  const second = uploader.updateImageTexture(first.page, override);

  assert.equal(second.page, first.page);
  assert.equal(second.width, 4);
  assert.equal(second.height, 1);
  assert.equal(manager.released.length, 1);
});

test('updateImageTexture re-uploads pixel data in place without churning the texture', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': pixelsEntry('a.png', 2, 2, 10) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const texId = uploader.getEntry('a.png').texId;

  doc.cache.set('a.png', pixelsEntry('a.png', 2, 2, 200));
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(manager.created.length, 1, 'no new texture allocated');
  assert.equal(manager.released.length, 0, 'texture not released');
  assert.equal(manager.updates.length, 1);
  assert.equal(manager.updates[0].texId, texId);
  assert.equal(uploader.getEntry('a.png').texId, texId);
});

test('updateImageTexture with changed pixel dimensions recreates the texture on the same page', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({ 'a.png': pixelsEntry('a.png', 2, 2, 10) });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const first = uploader.upload('a.png');
  const firstHandle = uploader.getTextureHandle(first.page);

  doc.cache.set('a.png', pixelsEntry('a.png', 3, 1, 90));
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(second.width, 3);
  assert.equal(second.height, 1);
  assert.equal(tm.getStats().textures, 1, 'old texture released, exactly one live');
  assert.notEqual(uploader.getTextureHandle(first.page), firstHandle);
  assert.equal(firstHandle.deleted, true);
});

test('updateImageTexture with pixel data updates the real GL texture in place', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({ 'a.png': pixelsEntry('a.png', 2, 2, 10) });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const first = uploader.upload('a.png');
  const handleBefore = uploader.getTextureHandle(first.page);
  assert.equal(tm.getStats().textures, 1);

  doc.cache.set('a.png', pixelsEntry('a.png', 2, 2, 200));
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(tm.getStats().textures, 1);
  assert.equal(uploader.getTextureHandle(first.page), handleBefore);
  assert.equal(handleBefore.deleted, false);
  assert.equal(handleBefore.backing[0], 200);
});

test('updateImageTexture on an unknown or invalid page fails closed with a structured error', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png');
  assertUnknownPage(() => uploader.updateImageTexture(IMAGE_PAGE_BASE + 777), IMAGE_PAGE_BASE + 777);
  assertUnknownPage(() => uploader.updateImageTexture(null), null);
  assertUnknownPage(() => uploader.updateImageTexture('65536'), '65536');
  assertUnknownPage(() => uploader.updateImageTexture(1.5), 1.5);

  assert.equal(uploader.get('a.png'), resource, 'published entry untouched');
  assert.equal(manager.released.length, 0);
  assert.equal(manager.created.length, 1);
});

test('updateImageTexture after releasePage of that page fails closed', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png');
  assert.equal(uploader.releasePage(resource.page), true);
  assertUnknownPage(() => uploader.updateImageTexture(resource.page), resource.page);
});

test('updateImageTexture with no decoded image fails closed and unpublishes the entry', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png');
  const texId = uploader.getEntry('a.png').texId;
  doc.cache.delete('a.png');

  assert.throws(
    () => uploader.updateImageTexture(resource.page),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING',
  );
  assert.equal(uploader.has('a.png'), false);
  assert.deepEqual(manager.released, [texId]);
  assert.equal(uploader.getError('a.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
});

test('a failed upload does not leak or consume a page', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'bad.png': { image: { native: 'bad' }, width: 0, height: 2, src: 'bad.png' },
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.equal(uploader.upload('a.png').page, IMAGE_PAGE_BASE);
  assert.throws(() => uploader.upload('bad.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(uploader.upload('c.png').page, IMAGE_PAGE_BASE + 1, 'no page leaked by the failed upload');
  assert.deepEqual(uploader.getStats().pages, [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1]);
});

test('maxEntries cap is freed by releasePage for reuse', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc, maxEntries: 2 });

  uploader.upload('a.png');
  const b = uploader.upload('b.png');
  assert.throws(() => uploader.upload('c.png'), (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_CAP');

  assert.equal(uploader.releasePage(b.page), true);
  assert.equal(uploader.upload('c.png').page, b.page, 'freed page reused after cap release');
});

test('releasePage after dispose is a harmless false; updateImageTexture reports disposed', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png');
  uploader.dispose();

  assert.equal(uploader.releasePage(resource.page), false);
  assert.throws(
    () => uploader.updateImageTexture(resource.page),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
  );
});

test('page ids stay bounded across heavy upload/release churn (real GL)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  let maxPage = IMAGE_PAGE_BASE;
  for (let i = 0; i < 2000; i += 1) {
    const src = `churn-${i % 8}.png`;
    doc.cache.set(src, { image: { native: src, rev: i }, width: 1, height: 1, src });
    const resource = uploader.upload(src);
    maxPage = Math.max(maxPage, resource.page);
    assert.equal(tm.getStats().textures, uploader.resourceMap.size);
    if (i % 3 === 0) {
      assert.equal(uploader.releasePage(resource.page), true);
    }
  }
  uploader.releaseAll();

  assert.ok(
    maxPage - IMAGE_PAGE_BASE <= 7,
    `pages bounded by the live working set (max offset ${maxPage - IMAGE_PAGE_BASE}), not total uploads`,
  );
  assert.equal(tm.getStats().textures, 0);
  assert.equal(tm.getStats().totalTextureBytes, 0);
  assert.equal(gl.callsTo('deleteTexture').length, gl.textures.length, 'every created GL texture deleted');
  assert.ok(gl.textures.every((handle) => handle.deleted));
});

test('lowest-free allocation and hole reuse stay bounded with 1000 live entries', () => {
  const manager = makeFakeManager();
  const initial = {};
  for (let i = 0; i < 1000; i += 1) {
    initial[`img-${i}.png`] = decodedEntry(`img-${i}.png`, 1, 1);
  }
  const doc = makeFakeDoc(initial);
  const uploader = createImageResourceUploader({ textureManager: manager, doc, maxEntries: 1200 });

  const started = performance.now();
  const resources = uploader.syncFromDoc();
  assert.equal(resources.length, 1000);
  const pages = uploader.getStats().pages;
  assert.equal(pages.length, 1000);
  assert.equal(pages[0], IMAGE_PAGE_BASE);
  assert.equal(pages[999], IMAGE_PAGE_BASE + 999);
  assert.equal(new Set(pages).size, 1000, 'pages unique');

  const holePage = IMAGE_PAGE_BASE + 500;
  assert.equal(uploader.releasePage(holePage), true);
  doc.cache.set('late.png', decodedEntry('late.png', 1, 1));
  assert.equal(uploader.upload('late.png').page, holePage, 'middle hole reused');

  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 2000, `1000-entry allocation+reuse took ${elapsedMs.toFixed(1)}ms (limit 2000ms)`);
});

test('without any release the page sequence is unchanged (sequential from startPage)', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 1, 1),
    'b.png': decodedEntry('b.png', 1, 1),
    'c.png': decodedEntry('c.png', 1, 1),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  assert.equal(uploader.upload('a.png').page, IMAGE_PAGE_BASE);
  assert.equal(uploader.upload('b.png').page, IMAGE_PAGE_BASE + 1);
  assert.equal(uploader.upload('c.png').page, IMAGE_PAGE_BASE + 2);
  assert.deepEqual(uploader.getStats().pages, [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2]);
});

test('updateImageTexture force re-uploads an in-place mutated pixel buffer passed as override (same entry object)', () => {
  const manager = makeFakeManager();
  const entry = pixelsEntry('p.png', 2, 2, 10);
  const doc = makeFakeDoc({ 'p.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('p.png');
  const texId = uploader.getEntry('p.png').texId;

  entry.data.fill(200);
  const second = uploader.updateImageTexture(first.page, entry);

  assert.equal(second.page, first.page);
  assert.equal(manager.created.length, 1, 'no new texture allocated for matching pixel dims');
  assert.equal(manager.released.length, 0, 'texture not released');
  assert.equal(manager.updates.length, 1, 'in-place mutation reached updateSubTexture');
  assert.equal(manager.updates[0].texId, texId);
  assert.equal(manager.updates[0].opts.data[0], 200);
});

test('updateImageTexture applies in-place pixel mutation to the real GL texture without a version bump', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const entry = pixelsEntry('p.png', 2, 2, 10);
  const doc = makeFakeDoc({ 'p.png': entry });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const first = uploader.upload('p.png');
  const handleBefore = uploader.getTextureHandle(first.page);
  assert.equal(handleBefore.backing[0], 10);

  entry.data.fill(200);
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(tm.getStats().textures, 1, 'same single texture, no churn');
  assert.equal(uploader.getTextureHandle(first.page), handleBefore, 'same GL texture updated in place');
  assert.equal(handleBefore.deleted, false);
  assert.equal(handleBefore.backing[0], 200, 'mutated bytes reached the GL texture');
});

test('updateImageTexture(page) with no override on an explicit upload and no doc keeps/re-uploads the texture', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });
  const image = { native: 'explicit' };
  const entry = { image, width: 2, height: 2, src: 'explicit.png' };

  const first = uploader.upload('explicit.png', entry);
  assert.equal(uploader.has('explicit.png'), true);

  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(second.image, image, 'the explicit image is re-uploaded, not dropped');
  assert.equal(uploader.has('explicit.png'), true, 'entry stays published');
  assert.equal(uploader.resourceMap.get('explicit.png'), second);
  assert.equal(manager.released.length, 1, 'old texture released by the forced re-upload');
  assert.equal(manager.created.length, 2);
  assert.equal(manager.created[1].opts.source, image);
  assert.equal(uploader.getEntry('explicit.png').texId, manager.created[1].texId);
  assert.equal(uploader.getError('explicit.png'), undefined);
});

test('updateImageTexture(page) with no override on an explicit upload with a doc lacking the src keeps the texture', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({});
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const image = { native: 'explicit2' };

  const first = uploader.upload('explicit.png', { image, width: 2, height: 2, src: 'explicit.png' });
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(second.image, image);
  assert.equal(uploader.has('explicit.png'), true, 'no doc cache entry must not unpublish an explicit texture');
  assert.equal(manager.created.length, 2);
  assert.equal(manager.created[1].opts.source, image);
});

test('updateImageTexture(page) with no override on an explicit pixel upload re-uploads mutated bytes in place', () => {
  const manager = makeFakeManager();
  const uploader = createImageResourceUploader({ textureManager: manager });
  const entry = pixelsEntry('face.png', 2, 2, 10);

  const first = uploader.upload('face.png', entry);
  entry.data.fill(77);
  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(manager.created.length, 1, 'matching pixel dims keep the texture');
  assert.equal(manager.released.length, 0);
  assert.equal(manager.updates.length, 1);
  assert.equal(manager.updates[0].opts.data[0], 77);
  assert.equal(uploader.has('face.png'), true);
});

test('an explicit entry whose src is also in the doc cache is not clobbered by a no-override update', () => {
  const manager = makeFakeManager();
  const docImage = { native: 'from-doc' };
  const doc = makeFakeDoc({ 'a.png': { image: docImage, width: 4, height: 4, src: 'a.png' } });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });
  const explicitImage = { native: 'explicit' };

  const first = uploader.upload('a.png', { image: explicitImage, width: 2, height: 2, src: 'a.png' });
  assert.equal(first.image, explicitImage);
  assert.equal(first.width, 2);

  const second = uploader.updateImageTexture(first.page);

  assert.equal(second.page, first.page);
  assert.equal(second.image, explicitImage, 'doc cache entry must not replace the explicit image');
  assert.equal(second.width, 2, 'explicit dimensions retained');
  assert.equal(manager.created[1].opts.source, explicitImage);
  assert.equal(uploader.has('a.png'), true);
});

test('no-override update after a dimension-changing pixel replacement keeps the replacement bytes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });

  const first = uploader.upload('p.png', pixelsEntry('p.png', 2, 2, 10));
  const second = uploader.updateImageTexture(first.page, pixelsEntry('p.png', 4, 4, 99));
  assert.equal(second.width, 4);
  assert.equal(second.height, 4);
  assert.equal(second.page, first.page);
  const handleAfterReplace = uploader.getTextureHandle(first.page);
  assert.equal(handleAfterReplace.backing[0], 99);

  const third = uploader.updateImageTexture(first.page);
  assert.equal(third.page, first.page);
  assert.equal(third.width, 4, 'no-override update must not revert to the pre-replacement 2x2 dims');
  assert.equal(third.height, 4);
  assert.equal(uploader.getTextureHandle(first.page).backing[0], 99, 'live bytes stay the replacement bytes');
  assert.equal(uploader.get('p.png').width, 4);
});

test('no-override update after a source replacement via upload keeps the replacement image', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const imgA = { native: 'A' };
  const imgB = { native: 'B' };

  const first = uploader.upload('s.png', { image: imgA, width: 2, height: 2, src: 's.png' });
  const second = uploader.upload('s.png', { image: imgB, width: 3, height: 3, src: 's.png' });
  assert.equal(second.page, first.page);
  assert.equal(second.image, imgB);
  assert.equal(second.width, 3);

  const third = uploader.updateImageTexture(first.page);
  assert.equal(third.page, first.page);
  assert.equal(third.image, imgB, 'no-override update must not resurrect the superseded image handle');
  assert.equal(third.width, 3);
  assert.equal(third.height, 3);
  assert.equal(uploader.get('s.png').image, imgB);
});

test('no-override update after a source-to-pixel kind switch keeps the pixel replacement', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm });
  const srcImg = { native: 'src' };

  const first = uploader.upload('x.png', { image: srcImg, width: 2, height: 2, src: 'x.png' });
  const second = uploader.updateImageTexture(first.page, pixelsEntry('x.png', 3, 3, 55));
  assert.equal(second.page, first.page);
  assert.equal(second.width, 3);
  assert.equal(second.height, 3);
  assert.equal(uploader.getTextureHandle(first.page).backing[0], 55);

  const third = uploader.updateImageTexture(first.page);
  assert.equal(third.page, first.page);
  assert.equal(third.width, 3, 'no-override update must not revert to the pre-switch 2x2 dims');
  assert.equal(third.height, 3);
  assert.equal(uploader.getTextureHandle(first.page).backing[0], 55, 'live bytes stay the pixel replacement');
  assert.notEqual(third.image, srcImg, 'the superseded source handle must not be republished');
});

test('releasePage after dispose: malformed tokens throw DISPOSED, valid tokens return false', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({ 'a.png': decodedEntry('a.png', 1, 1) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('a.png');
  uploader.dispose();

  assert.equal(uploader.releasePage(resource.page), false, 'valid token after dispose is an idempotent false');
  assert.throws(
    () => uploader.releasePage(null),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
  );
  assert.throws(
    () => uploader.releasePage(1.5),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
  );
  assert.throws(
    () => uploader.releaseImageTexture(IMAGE_PAGE_BASE - 1),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
  );
  assert.throws(
    () => uploader.updateImageTexture(null),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DISPOSED',
  );
});
