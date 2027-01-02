import test from 'node:test';
import assert from 'node:assert/strict';

import { trackAtlasMutations, invalidateAtlasContent } from '../../src/air-assembly/atlas-tracker.mjs';

function makePage(pageIndex, seed = 0) {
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
  return {
    pages,
    getPages() {
      return pages.slice();
    },
    addGlyph(page, glyphIsNew = true) {
      if (page && glyphIsNew) page.glyphCount += 1;
      return page;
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
}

function parseToken(token) {
  const match = /^(\d+):(\d+)$/.exec(token);
  assert.ok(match, `page token ${token} keeps the "<invalidation>:<epoch>" string shape`);
  return { invalidation: Number(match[1]), epoch: Number(match[2]) };
}

function epochOf(token) {
  return parseToken(token).epoch;
}

function invalidationOf(token) {
  return parseToken(token).invalidation;
}

function indicesOf(pages) {
  return pages.map((page) => page.pageIndex);
}

test('dirty add: only the changed page advances once and a no-op wrapped call stays clean', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const atlas = makeAtlas([p0, p1, p2]);
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const zero = `${tracker.invalidation}:0`;
  assert.deepEqual([p0, p1, p2].map((page) => tracker.pageToken(page)), [zero, zero, zero]);

  atlas.addGlyph(p0, false);
  assert.equal(tracker.generation, gen0, 'no-op add leaves generation untouched');
  assert.equal(tracker.pageToken(p0), zero);

  atlas.addGlyph(p1, true);
  assert.equal(tracker.generation, gen0 + 1);
  assert.equal(tracker.pageToken(p0), zero);
  assert.equal(tracker.pageToken(p2), zero);
  const token1 = tracker.pageToken(p1);
  assert.equal(epochOf(token1), 1);
  assert.notEqual(token1, zero);

  atlas.addGlyph(p2, true);
  atlas.addGlyph(p0, true);
  assert.equal(tracker.generation, gen0 + 3);
  const token2 = tracker.pageToken(p2);
  const token0 = tracker.pageToken(p0);
  assert.equal(epochOf(token2), 2);
  assert.equal(epochOf(token0), 3);
  assert.equal(new Set([token0, token1, token2]).size, 3, 'each dirty page keeps its own token');
  assert.equal(tracker.pageToken(p1), token1, 'earlier dirty page token stays stable');
});

test('dirty merge: repeated writes inside one wrapped call collapse per page and bump generation once', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const pages = [p0, p1, p2];
  const atlas = {
    getPages() {
      return pages.slice();
    },
    addGlyph(page) {
      page.glyphCount += 1;
      page.shelf.cursorX += 8;
      return `merged:${page.pageIndex}`;
    },
    addGlyphFromPlatform(first, second) {
      first.glyphCount += 1;
      second.glyphCount += 1;
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const zero = `${tracker.invalidation}:0`;

  assert.equal(atlas.addGlyph(p0), 'merged:0');
  assert.equal(tracker.generation, gen0 + 1, 'one generation bump for a call that writes a page twice');
  const token0 = tracker.pageToken(p0);
  assert.equal(epochOf(token0), 1, 'two writes to the same page merge into one dirty mark');
  assert.equal(tracker.pageToken(p1), zero);
  assert.equal(tracker.pageToken(p2), zero);

  assert.equal(atlas.addGlyphFromPlatform(p0, p1), true);
  assert.equal(tracker.generation, gen0 + 2, 'one generation bump for a call dirtying two pages');
  assert.equal(epochOf(tracker.pageToken(p0)), 2);
  const token1 = tracker.pageToken(p1);
  assert.equal(epochOf(token1), 3);
  assert.equal(tracker.pageToken(p2), zero, 'page untouched by the merged call stays clean');
  assert.notEqual(token0, tracker.pageToken(p0));
  assert.notEqual(token1, tracker.pageToken(p0));
});

test('dirty clear and repack: clear bumps generation once, vanished pages keep tokens, recycled indexes get fresh tokens', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  atlas.clear();
  assert.equal(tracker.generation, gen0 + 1);
  assert.deepEqual(atlas.getPages(), []);
  assert.equal(tracker.pageToken(p0), token0, 'vanished page token does not change on clear');
  assert.equal(tracker.pageToken(p1), token1);

  const fresh0 = makePage(0, 1);
  const fresh1 = makePage(1, 1);
  atlas.pages.push(fresh0, fresh1);
  atlas.addGlyph(fresh0, true);
  assert.equal(tracker.generation, gen0 + 2, 'new page after clear is detected through the misaligned path');
  const freshToken0 = tracker.pageToken(fresh0);
  assert.equal(epochOf(freshToken0), 1);
  assert.notEqual(freshToken0, token0);
  assert.equal(tracker.pageToken(fresh1), `${tracker.invalidation}:0`);

  atlas.addGlyph(fresh1, true);
  assert.equal(tracker.generation, gen0 + 3);
  const freshToken1 = tracker.pageToken(fresh1);
  assert.equal(epochOf(freshToken1), 2);
  assert.notEqual(freshToken1, freshToken0);
  assert.equal(tracker.pageToken(fresh0), freshToken0, 'clean sibling keeps its token');
});

test('evict-refill sequence: replacing one page object marks only the replacement and keeps surviving tokens', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token1 = tracker.pageToken(p1);

  atlas.addGlyph(p0, true);
  const dirty0 = tracker.pageToken(p0);
  assert.equal(epochOf(dirty0), 1);

  const fresh1 = makePage(1, 2);
  atlas.pages[1] = fresh1;
  atlas.addGlyph(fresh1, true);
  assert.equal(tracker.generation, gen0 + 2);
  assert.equal(tracker.pageToken(p0), dirty0, 'surviving page keeps its dirty token');
  const freshToken1 = tracker.pageToken(fresh1);
  assert.equal(epochOf(freshToken1), 2);
  assert.notEqual(freshToken1, token1);
  assert.equal(tracker.pageToken(p1), token1, 'evicted page object keeps its old token string');
});

test('nested wrapped mutation keeps outer and inner dirty snapshots independent', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const pages = [p0, p1];
  const atlas = {
    getPages() {
      return pages.slice();
    },
    addGlyph(page, nested) {
      page.glyphCount += 1;
      if (nested) this.addGlyphFromPlatform(page, true);
      return `added:${page.pageIndex}`;
    },
    addGlyphFromPlatform(page, glyphIsNew = true) {
      if (page && glyphIsNew) page.shelf.cursorX += 8;
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  assert.equal(atlas.addGlyph(p0, true), 'added:0');
  assert.equal(tracker.generation, gen0 + 2, 'inner and outer wrapped calls each bump generation once');
  assert.equal(epochOf(tracker.pageToken(p0)), epochOf(token0) + 2, 'same page is marked by both inner and outer call');
  assert.equal(tracker.pageToken(p1), token1, 'unrelated page stays clean across nesting');

  assert.equal(atlas.addGlyph(p1, false), 'added:1');
  assert.equal(tracker.generation, gen0 + 3);
  assert.equal(epochOf(tracker.pageToken(p1)), 3, 'mark sequence is global across pages (inner, outer, then p1)');
});

test('a wrapped method that throws after mutating still records the dirty page and restores depth for later calls', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const pages = [p0, p1];
  const failure = new Error('raster failed');
  const atlas = {
    getPages() {
      return pages.slice();
    },
    addGlyph(page, shouldThrow) {
      page.glyphCount += 1;
      if (shouldThrow) throw failure;
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  assert.throws(() => atlas.addGlyph(p0, true), (error) => error === failure);
  assert.equal(tracker.generation, gen0 + 1);
  assert.equal(epochOf(tracker.pageToken(p0)), epochOf(token0) + 1);
  assert.equal(tracker.pageToken(p1), token1);

  assert.equal(atlas.addGlyph(p1, false), true);
  assert.equal(tracker.generation, gen0 + 2);
  assert.equal(epochOf(tracker.pageToken(p1)), 2, 'depth restored after throw: next dirty page takes the next mark');
});

test('getPages failure propagates fail-closed and unwinds snapshot depth; non-array still invalidates', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const pages = [p0, p1];
  let mode = 'ok';
  const boom = new Error('transient getPages failure');
  const atlas = {
    getPages() {
      if (mode === 'throw') throw boom;
      if (mode === 'non-array') return { not: 'an array' };
      return pages.slice();
    },
    addGlyph(page, nextMode) {
      page.glyphCount += 1;
      if (nextMode) mode = nextMode;
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const inv0 = tracker.invalidation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  mode = 'throw';
  assert.throws(() => atlas.addGlyph(p0, false), (err) => err === boom);
  assert.equal(tracker.invalidation, inv0, 'failed before-snapshot propagates without invalidating');
  assert.equal(tracker.generation, gen0);
  assert.equal(tracker.pageToken(p0), token0);
  assert.equal(tracker.pageToken(p1), token1);

  mode = 'ok';
  assert.equal(atlas.addGlyph(p0, false), true, 'snapshot depth restored after throwing getPages');
  assert.equal(tracker.invalidation, inv0);

  atlas.addGlyph(p0, 'non-array');
  assert.equal(tracker.invalidation, inv0 + 1, 'non-array after-snapshot invalidates all pages');
  assert.equal(tracker.generation, gen0 + 2);
  const token0Now = tracker.pageToken(p0);

  mode = 'ok';
  atlas.addGlyph(p1, false);
  assert.equal(tracker.invalidation, inv0 + 1, 'recovered tracking does not invalidate all pages');
  assert.equal(tracker.generation, gen0 + 3);
  assert.equal(tracker.pageToken(p0), token0Now, 'clean page keeps its token after recovery');
  assert.notEqual(tracker.pageToken(p1), token1);
});

test('page tokens preserve string shape and identity across reads, page invalidation and coarse invalidation', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = makeAtlas([p0, p1]);
  const tracker = trackAtlasMutations(atlas);
  const inv0 = tracker.invalidation;
  const zero0 = `${inv0}:0`;

  assert.equal(tracker.pageToken(p0), zero0, 'unmarked pages share the zero epoch token');
  assert.equal(tracker.pageToken(p1), zero0);
  assert.equal(tracker.pageToken(null), zero0);
  assert.equal(tracker.pageToken(undefined), zero0);
  assert.equal(tracker.pageToken({ pageIndex: 0 }), zero0, 'a non-page object is not the tracked page object');
  assert.equal(tracker.pageToken(makePage(3)), zero0);

  const gen0 = tracker.generation;
  atlas.addGlyph(p0, true);
  assert.equal(tracker.generation, gen0 + 1);
  const token0 = tracker.pageToken(p0);
  assert.equal(invalidationOf(token0), inv0);
  assert.equal(epochOf(token0), 1);
  assert.equal(tracker.pageToken(p0), token0, 'repeated reads return the identical cached string');
  assert.equal(tracker.pageToken(p1), zero0, 'unmarked sibling keeps the zero epoch token');
  assert.notEqual(token0, zero0);

  tracker.invalidate(p1);
  assert.equal(tracker.invalidation, inv0, 'page-scoped invalidation leaves invalidation untouched');
  assert.equal(tracker.generation, gen0 + 2);
  const token1 = tracker.pageToken(p1);
  assert.equal(epochOf(token1), 2);
  assert.equal(tracker.pageToken(p0), token0);
  assert.notEqual(token1, token0, 'distinct dirty pages never merge into one token');

  assert.equal(invalidateAtlasContent(atlas), true);
  assert.equal(tracker.invalidation, inv0 + 1);
  const coarse0 = tracker.pageToken(p0);
  const coarse1 = tracker.pageToken(p1);
  assert.equal(invalidationOf(coarse0), inv0 + 1);
  assert.equal(invalidationOf(coarse1), inv0 + 1);
  assert.equal(epochOf(coarse0), 1);
  assert.equal(epochOf(coarse1), 2);
  assert.notEqual(coarse0, token0);
  assert.notEqual(coarse1, token1);
  assert.equal(tracker.pageToken(null), `${inv0 + 1}:0`);
  assert.equal(tracker.pageToken(makePage(4)), `${inv0 + 1}:0`);
  assert.equal(tracker.pageToken(p0), coarse0, 'coarse-invalidated token is cached for repeat reads');

  tracker.invalidate(p0);
  const rekeyed0 = tracker.pageToken(p0);
  assert.equal(invalidationOf(rekeyed0), inv0 + 1);
  assert.equal(epochOf(rekeyed0), 3);
  assert.equal(tracker.pageToken(p1), coarse1);

  assert.equal(invalidateAtlasContent(null), false);
});

test('frame residency sets follow add, clear and recycle sequences against expected page sets', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const atlas = makeAtlas([p0, p1, p2]);
  const tracker = trackAtlasMutations(atlas);
  const overview = () => ({
    resident: indicesOf(tracker.residentPages()),
    evictable: indicesOf(tracker.evictablePages()),
    candidates: indicesOf(tracker.evictionCandidates()),
  });

  assert.deepEqual(overview(), { resident: [], evictable: [0, 1, 2], candidates: [0, 1, 2] });

  tracker.beginFrame();
  tracker.recordPageReference(p0);
  tracker.recordPageReference(p1);
  assert.deepEqual(overview(), { resident: [0, 1], evictable: [2], candidates: [2] });
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(overview(), { resident: [0, 1], evictable: [2], candidates: [2] });

  tracker.beginFrame();
  tracker.recordPageReference(p2);
  assert.deepEqual(overview(), { resident: [0, 1, 2], evictable: [], candidates: [] });
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(overview(), { resident: [2], evictable: [0, 1], candidates: [0, 1] });

  tracker.beginFrame();
  atlas.clear();
  assert.deepEqual(overview(), { resident: [], evictable: [], candidates: [] });
  assert.equal(tracker.endFrame(), 3);
  assert.equal(tracker.isResident(p2), false, 'cleared page is unpinned at the frame boundary');

  const fresh0 = makePage(0, 1);
  atlas.pages.push(fresh0);
  tracker.beginFrame();
  tracker.recordPageReference(fresh0);
  atlas.addGlyph(fresh0, true);
  assert.deepEqual(overview(), { resident: [0], evictable: [], candidates: [] });
  assert.equal(tracker.endFrame(), 4);
  assert.deepEqual(overview(), { resident: [0], evictable: [], candidates: [] });
  assert.equal(tracker.isResident(fresh0), true);
  assert.equal(tracker.isResident(p2), false, 'recycled page index does not inherit the old pin');
});

test('dirty mutations act as LRU touches and eviction candidates keep least-recently-used order', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const p2 = makePage(2);
  const atlas = makeAtlas([p0, p1, p2]);
  const tracker = trackAtlasMutations(atlas);

  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2]);
  assert.equal(tracker.pickEvictionVictim(), p0);

  atlas.addGlyph(p0, true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 2, 0], 'dirty page becomes most recently used');
  assert.equal(tracker.pickEvictionVictim(), p1);

  atlas.addGlyph(p1, false);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 2, 0], 'no-op call is not a touch');

  assert.equal(tracker.touchPage(p2), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 0, 2]);
  assert.equal(tracker.pickEvictionVictim(), p1);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2], 'evictablePages keeps atlas page order');

  tracker.beginFrame();
  tracker.recordPageReference(p1);
  tracker.recordPageReference(p2);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0], 'pinned/building pages are not candidates');
  assert.equal(tracker.pickEvictionVictim(), p0);
  const snapshot = tracker.evictionCandidates();
  snapshot.length = 0;
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0], 'returned candidate arrays are independent copies');

  assert.equal(tracker.touchPage(p2), true);
  assert.equal(tracker.touchPage(p2), true);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0], 'pinned pages stay excluded after frame commit');

  assert.equal(tracker.releasePageReference(p1), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1]);
  assert.equal(tracker.releasePageReference(p2), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2]);
  assert.equal(tracker.touchPage(p0), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 2, 0]);
  assert.equal(tracker.pickEvictionVictim(), p1);

  atlas.addGlyph(p2, true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 0, 2], 'dirty page 2 moves behind page 0');
  assert.equal(tracker.pickEvictionVictim(), p1);
});

test('eviction refill on the same page object advances token and generation even with identical dimensions', () => {
  const p0 = makePage(0);
  const pages = [p0];
  const atlas = {
    getPages() {
      return pages.slice();
    },
    addGlyph(page, refill) {
      if (!refill) return false;
      page.data = new Uint8Array(page.data.byteLength);
      page.shelf = { cursorX: 0, cursorY: 0, shelfHeight: 16 };
      page.glyphCount = 1;
      return true;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);

  assert.equal(atlas.addGlyph(p0, false), false);
  assert.equal(tracker.generation, gen0);
  assert.equal(tracker.pageToken(p0), token0);

  assert.equal(atlas.addGlyph(p0, true), true);
  assert.equal(tracker.generation, gen0 + 1);
  assert.notEqual(tracker.pageToken(p0), token0);
  assert.equal(epochOf(tracker.pageToken(p0)), epochOf(token0) + 1);
});

test('non-object entries in getPages are skipped symmetrically on both snapshot passes', () => {
  const p0 = makePage(0);
  const p1 = makePage(1);
  const atlas = {
    getPages() {
      return [p0, null, p1, 'junk', undefined];
    },
    addGlyph(page, glyphIsNew = true) {
      if (page && glyphIsNew) page.glyphCount += 1;
      return page;
    },
  };
  const tracker = trackAtlasMutations(atlas);
  const gen0 = tracker.generation;
  const token0 = tracker.pageToken(p0);
  const token1 = tracker.pageToken(p1);

  atlas.addGlyph(p1, true);
  assert.equal(tracker.generation, gen0 + 1);
  assert.equal(tracker.pageToken(p0), token0);
  assert.equal(epochOf(tracker.pageToken(p1)), epochOf(token1) + 1);
});
