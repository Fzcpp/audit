import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createImageResourceUploader, IMAGE_PAGE_BASE } from '../../src/air-texture/image-resource-uploader.mjs';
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

test('texture manager cumulative stats count creates, releases, budget rejects and peak bytes while getStats shape stays pinned', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 150 });

  assert.deepEqual(tm.getCumulativeStats(), {
    uploadBytes: 0,
    uploads: 0,
    bindChanges: 0,
    suppressedBinds: 0,
    suppressedBindsFrame: 0,
    created: 0,
    released: 0,
    budgetRejections: 0,
    peakTextureBytes: 0,
    texParameteriIssued: 0,
    texParameteriSuppressed: 0,
  });

  const a = tm.createTexture({ width: 5, height: 5 });
  const b = tm.createTexture({ width: 3, height: 3, data: new Uint8Array(36) });
  assert.throws(() => tm.createTexture({ width: 2, height: 2 }), /budget exceeded/);

  let cum = tm.getCumulativeStats();
  assert.equal(cum.created, 2);
  assert.equal(cum.released, 0);
  assert.equal(cum.budgetRejections, 1);
  assert.equal(cum.peakTextureBytes, 136);
  assert.equal(cum.uploads, 1, 'only the data-carrying create uploaded pixels');

  tm.release(a);
  tm.acquire(b);
  tm.release(b);
  cum = tm.getCumulativeStats();
  assert.equal(cum.released, 1, 'refcounted partial release is not a destroy');
  assert.equal(cum.peakTextureBytes, 136, 'peak is monotonic across releases');

  tm.release(b);
  cum = tm.getCumulativeStats();
  assert.equal(cum.released, 2);
  assert.equal(cum.created - cum.released, tm.getStats().textures);
  assert.deepEqual(Object.keys(tm.getStats()).sort(), [
    'boundTexId', 'lastBindChanges', 'textures', 'totalTextureBytes', 'uploadBytes', 'uploads',
  ], 'getStats key set unchanged (pinned contract)');
});

test('glyph page getStats reports occupancy and failed allocs, and reset() mirrors clear()', () => {
  const page = createGlyphPageAllocator({ width: 16, height: 16, format: 'r8' });

  let stats = page.getStats();
  assert.equal(stats.allocated, 0);
  assert.equal(stats.allocatedPixels, 0);
  assert.equal(stats.totalPixels, 256);
  assert.equal(stats.occupancy, 0);
  assert.equal(stats.failedAllocs, 0);
  assert.equal(stats.penX, 1);
  assert.equal(stats.penY, 1);

  page.alloc({ width: 4, height: 3 });
  page.alloc({ width: 2, height: 2 });
  assert.equal(page.alloc({ width: 99, height: 99 }), null, 'oversize alloc fails');

  stats = page.getStats();
  assert.equal(stats.allocated, 2);
  assert.equal(stats.allocatedPixels, 16);
  assert.equal(stats.occupancy, 16 / 256);
  assert.equal(stats.failedAllocs, 1);
  assert.equal(stats.format, 'r8');
  assert.equal(stats.channels, 1);

  const first = page.alloc({ width: 1, height: 1 });
  assert.ok(first !== null);
  page.reset();
  stats = page.getStats();
  assert.equal(stats.allocated, 0);
  assert.equal(stats.failedAllocs, 0);
  assert.deepEqual(page.alloc({ width: 4, height: 3 }), { x: 1, y: 1 }, 'reset restores initial placement');

  page.clear();
  assert.equal(page.getStats().allocated, 0, 'clear still zeroes accounting');
});

test('uploader page index keeps lowest-free reuse after interleaved release and re-upload', () => {
  const manager = makeFakeManager();
  const doc = makeFakeDoc({
    'a.png': decodedEntry('a.png', 2, 2),
    'b.png': decodedEntry('b.png', 2, 2),
    'c.png': decodedEntry('c.png', 2, 2),
    'd.png': decodedEntry('d.png', 2, 2),
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const a = uploader.upload('a.png');
  const b = uploader.upload('b.png');
  const c = uploader.upload('c.png');
  assert.deepEqual([a.page, b.page, c.page], [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2]);

  assert.equal(uploader.releasePage(b.page), true);
  const d = uploader.upload('d.png');
  assert.equal(d.page, IMAGE_PAGE_BASE + 1, 'freed middle page is reused (lowest-free)');

  assert.deepEqual(uploader.getTextureHandle(IMAGE_PAGE_BASE + 1), uploader.getTextureHandle('d.png'));
  assert.equal(uploader.getTextureHandle('b.png'), null, 'released src resolves no handle');

  assert.equal(uploader.release('a.png'), true);
  assert.equal(uploader.release('a.png'), false, 'second release is an idempotent no-op');
  assert.equal(uploader.getTextureHandle(IMAGE_PAGE_BASE), null, 'page index entry removed on release');

  const a2 = uploader.upload('a.png');
  assert.equal(a2.page, IMAGE_PAGE_BASE, 'page reused after release');
  assert.deepEqual(uploader.getStats().pages, [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2]);
});

test('uploader stats count uploads, dedupe hits and releases cumulatively', () => {
  const manager = makeFakeManager();
  const entryA = decodedEntry('a.png', 2, 2);
  const doc = makeFakeDoc({ 'a.png': entryA, 'b.png': decodedEntry('b.png', 2, 2) });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  let stats = uploader.getStats();
  assert.equal(stats.uploads, 0);
  assert.equal(stats.releases, 0);
  assert.equal(stats.dedupeHits, 0);

  uploader.upload('a.png');
  uploader.upload('a.png');
  uploader.upload('b.png');
  stats = uploader.getStats();
  assert.equal(stats.uploads, 2, 'second identical upload is deduped, not counted');
  assert.equal(stats.dedupeHits, 1);

  doc.cache.set('a.png', decodedEntry('a.png', 3, 3));
  uploader.upload('a.png');
  stats = uploader.getStats();
  assert.equal(stats.uploads, 3, 'dimension change forces a real re-upload');
  assert.equal(stats.dedupeHits, 1);

  assert.equal(uploader.release('a.png'), true);
  assert.equal(uploader.release('nope.png'), false);
  stats = uploader.getStats();
  assert.equal(stats.releases, 1, 'no-op release of unknown src is not counted');

  uploader.releaseAll();
  stats = uploader.getStats();
  assert.equal(stats.releases, 2, 'releaseAll counts the remaining live entry');
  assert.equal(stats.entries, 0);
});

test('uploader stats count forced refresh and in-place pixel updates as uploads', () => {
  const manager = makeFakeManager();
  const pixels = { data: new Uint8Array(16).fill(1), width: 2, height: 2, src: 'p.png' };
  const uploader = createImageResourceUploader({ textureManager: manager });

  const res = uploader.upload('p.png', pixels);
  assert.equal(uploader.getStats().uploads, 1);

  pixels.data.fill(9);
  uploader.updateImageTexture(res.page);
  assert.equal(manager.updates.length, 1, 'forced refresh takes the in-place path');
  assert.equal(uploader.getStats().uploads, 2);
  assert.equal(uploader.getStats().dedupeHits, 0, 'forced refresh bypasses the dedupe short-circuit');

  uploader.dispose();
  assert.equal(uploader.getStats().releases, 1, 'dispose counts as a release');
});
