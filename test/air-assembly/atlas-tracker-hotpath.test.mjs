import test from 'node:test';
import assert from 'node:assert/strict';
import { trackAtlasMutations, invalidateAtlasContent } from '../../src/air-assembly/atlas-tracker.mjs';

function makePage(seed = 0, pageIndex = seed) {
  return {
    pageIndex,
    width: 64,
    height: 64,
    format: 'rgba8',
    data: new Uint8Array(16 + seed),
    glyphCount: 0,
    shelf: { cursorX: 0, cursorY: 0, shelfHeight: 16 },
  };
}

function makeAtlas(initialPages) {
  const pages = initialPages.slice();
  const atlas = {
    pages,
    getPages() {
      return pages.slice();
    },
    addGlyph(page, glyphIsNew = true) {
      if (page && glyphIsNew) page.glyphCount += 1;
      return true;
    },
    addGlyphFromPlatform(page, glyphIsNew = true) {
      if (page && glyphIsNew) page.shelf.cursorX += 8;
      return true;
    },
    ensureGlyph() {
      return true;
    },
    loadPresetPage() {
      return true;
    },
    clear() {
      pages.length = 0;
    },
  };
  return atlas;
}

test('fast path: mutating one page in an aligned page list only advances that page token and generation once', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  // No-op glyph add leaves state untouched (matches pre-optimization semantics).
  atlas.addGlyph(p0, false);
  assert.equal(tracker.generation, gen0);
  assert.equal(tracker.pageToken(p0), token0);
  assert.equal(tracker.pageToken(p1), token1);

  atlas.addGlyph(p1, true);
  assert.equal(tracker.generation, gen0 + 1);
  assert.equal(tracker.pageToken(p0), token0);
  assert.notEqual(tracker.pageToken(p1), token1);
});

test('fast path: mutating every page marks each page but bumps generation only once per call', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const atlas = makeAtlas([p0, p1, p2]);
  const tracker = trackAtlasMutations(atlas);

  const gen0 = tracker.generation;
  const before = [p0, p1, p2].map((p) => tracker.pageToken(p));
  atlas.addGlyphFromPlatform(p0, true);
  atlas.addGlyphFromPlatform(p1, true);
  atlas.addGlyphFromPlatform(p2, true);
  assert.equal(tracker.generation, gen0 + 3);
  [p0, p1, p2].forEach((p, i) => assert.notEqual(tracker.pageToken(p), before[i]));
});

test('non-aligned page list (page replaced at same index) still marks the new page and bumps generation', () => {
  const oldPage = makePage(0);
  const other = makePage(1);
  const atlas = makeAtlas([oldPage, other]);
  const tracker = trackAtlasMutations(atlas);

  const gen0 = tracker.generation;
  const otherToken = tracker.pageToken(other);
  const newPage = makePage(2);
  atlas.pages[0] = newPage;
  atlas.addGlyph(newPage, true);

  assert.equal(tracker.generation, gen0 + 1);
  assert.notEqual(tracker.pageToken(newPage), tracker.pageToken(oldPage));
  assert.equal(tracker.pageToken(other), otherToken);
});

test('page list length change (clear) still bumps generation and marks surviving pages', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  const gen0 = tracker.generation;
  atlas.clear();
  assert.equal(tracker.generation, gen0 + 1);
  assert.deepEqual(atlas.getPages(), []);

  // A page re-added after clear is compared through the non-aligned path and marked dirty.
  const fresh = makePage(3);
  atlas.pages.push(fresh);
  const beforeToken = tracker.pageToken(fresh);
  atlas.addGlyph(fresh, true);
  assert.equal(tracker.generation, gen0 + 2);
  assert.notEqual(tracker.pageToken(fresh), beforeToken);
});

test('page data buffer swap with same byteLength inside a wrapped call marks the page dirty', () => {
  const p0 = makePage(0);
  const atlas = {
    pages: [p0],
    getPages() {
      return this.pages.slice();
    },
    addGlyph(page) {
      page.data = new Uint8Array(page.data.byteLength);
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);

  const token0 = tracker.pageToken(p0);
  const gen0 = tracker.generation;
  atlas.addGlyph(p0);
  assert.equal(tracker.generation, gen0 + 1);
  assert.notEqual(tracker.pageToken(p0), token0);
});

test('trackAtlasMutations is idempotent and does not double-wrap mutating methods', () => {
  const p0 = makePage(0);
  const atlas = makeAtlas([p0]);
  const t1 = trackAtlasMutations(atlas);
  const wrapped = atlas.addGlyph;
  const t2 = trackAtlasMutations(atlas);
  const t3 = trackAtlasMutations(atlas);
  assert.equal(t1, t2);
  assert.equal(t1, t3);
  assert.equal(atlas.addGlyph, wrapped);

  const gen0 = t1.generation;
  atlas.addGlyph(p0, true);
  assert.equal(t1.generation, gen0 + 1);
});

test('invalidateAtlasContent and tracker.invalidate follow page/all semantics', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  const inv0 = tracker.invalidation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  tracker.invalidate(p0);
  assert.equal(tracker.invalidation, inv0);
  assert.notEqual(tracker.pageToken(p0), token0);
  assert.equal(tracker.pageToken(p1), token1);

  assert.equal(invalidateAtlasContent(atlas), true);
  assert.equal(tracker.invalidation, inv0 + 1);
  assert.notEqual(tracker.pageToken(p0), tracker.pageToken(p1));

  assert.equal(invalidateAtlasContent(null), false);
});

test('frame residency double buffer: record, release, endFrame and returned arrays are copy-safe', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  assert.equal(tracker.tracksPages, true);
  tracker.beginFrame();
  tracker.recordPageReference(p1);
  // Mutating the returned array must not pollute tracker state on later calls.
  const residentDuring = tracker.residentPages();
  assert.deepEqual(residentDuring, [p1]);
  residentDuring.pop();
  residentDuring.push(p0);
  assert.deepEqual(tracker.residentPages(), [p1]);
  assert.equal(tracker.isResident(p1), true);
  assert.equal(tracker.isResident(p0), false);

  const evictable = tracker.evictablePages();
  assert.deepEqual(evictable, [p0]);
  evictable.length = 0;
  assert.deepEqual(tracker.evictablePages(), [p0]);

  const frame = tracker.endFrame();
  assert.equal(frame, 1);
  assert.equal(tracker.frameIndex, 1);
  assert.deepEqual(tracker.residentPages(), [p1]);
  assert.equal(tracker.isResident(p1), true);

  // Next frame does not reference p1: it is unpinned at endFrame.
  tracker.beginFrame();
  tracker.recordPageReference(p0);
  assert.deepEqual(tracker.residentPages(), [p0, p1].filter((p) => p === p0 || p === p1));
  tracker.endFrame();
  assert.deepEqual(tracker.residentPages(), [p0]);
  assert.equal(tracker.isResident(p1), false);
});

test('integer and glyph-record pageIndex references deduplicate under the same key during a frame', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  tracker.beginFrame();
  tracker.recordPageReference(0);
  tracker.recordPageReference({ pageIndex: 0 });
  tracker.recordPageReference({ pageIndex: 1, u0: 0, v0: 0 });
  assert.equal(tracker.isResident({ pageIndex: 0 }), true);
  assert.equal(tracker.isResident(1), true);
  assert.equal(tracker.isResident({ pageIndex: 1 }), true);
  assert.equal(tracker.isResident(2), false);
  assert.equal(tracker.releasePageReference({ pageIndex: 0 }), true);
  assert.equal(tracker.isResident({ pageIndex: 0 }), false);
  assert.equal(tracker.isResident({ pageIndex: 1 }), true);
  tracker.endFrame();
  assert.equal(tracker.isResident({ pageIndex: 1 }), true);
  assert.equal(tracker.isResident({ pageIndex: 0 }), false);
});

test('LRU eviction ordering ignores pinned pages and is not polluted by mutating returned arrays', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const atlas = makeAtlas([p0, p1, p2]);
  const tracker = trackAtlasMutations(atlas);

  // Never-touched pages come first in atlas order.
  assert.deepEqual(tracker.evictionCandidates(), [p0, p1, p2]);
  assert.equal(tracker.pickEvictionVictim(), p0);

  tracker.touchPage(p0);
  assert.equal(tracker.touchPage(p0), true);
  assert.deepEqual(tracker.evictionCandidates(), [p1, p2, p0]);
  assert.equal(tracker.pickEvictionVictim(), p1);

  const candidates = tracker.evictionCandidates();
  candidates.reverse();
  candidates.length = 0;
  assert.deepEqual(tracker.evictionCandidates(), [p1, p2, p0]);

  // Pin p2 and p0 during a frame: only p1 stays evictable.
  tracker.beginFrame();
  tracker.recordPageReference(p2);
  tracker.recordPageReference(p0);
  assert.deepEqual(tracker.evictablePages(), [p1]);
  assert.equal(tracker.pickEvictionVictim(), p1);
  tracker.endFrame();

  // Touching a vanished page fails after pages disappear.
  atlas.clear();
  assert.equal(tracker.touchPage(p1), false);
});

test('vanished pages are pruned from pins and representatives at frame boundaries', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);

  tracker.beginFrame();
  tracker.recordPageReference(p0);
  tracker.endFrame();
  assert.equal(tracker.isResident(p0), true);

  atlas.clear();
  tracker.beginFrame();
  tracker.endFrame();
  assert.equal(tracker.isResident(p0), false);
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(tracker.evictablePages(), []);
});
