import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { trackAtlasMutations } from '../../src/air-assembly/atlas-tracker.mjs';

function makeGlyph(key, codePoint, size, fill = 7) {
  return {
    key,
    codePoint,
    width: size,
    height: size,
    data: new Uint8Array(size * size).fill(fill),
    bearingX: 0,
    baselineY: size,
    advancePx: size,
  };
}

function indicesOf(pages) {
  return pages.map((page) => page.pageIndex);
}

// 64x64 page with padding 2 fits exactly one 58x58 glyph, so each addGlyph lands on its own page.
function makeOneGlyphPerPageAtlas(count) {
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    format: 'r8',
    maxPages: count + 1,
    overflowPolicy: 'evict-lru',
  });
  const tracker = trackAtlasMutations(atlas);
  assert.ok(tracker, 'tracker installed');
  const keys = [];
  for (let i = 0; i < count; i += 1) {
    const key = `page-${i}`;
    const info = atlas.addGlyph(makeGlyph(key, 65 + i, 58, 10 + i));
    assert.ok(info, `setup glyph ${key} placed`);
    keys.push(key);
  }
  const pages = atlas.getPages();
  assert.equal(pages.length, count, `setup created ${count} atlas pages`);
  return { atlas, tracker, pages, keys };
}

function makeFakePage(index) {
  return {
    pageIndex: index,
    data: new Uint8Array(4),
    shelf: { cursorX: 0, cursorY: 0, shelfHeight: 0 },
    glyphCount: 0,
  };
}

test('per-frame touches update LRU order so older untouched pages are evicted before recently referenced ones', () => {
  const { tracker, pages } = makeOneGlyphPerPageAtlas(4);
  const [page0, page1, page2, page3] = pages;

  // Frame 1 references every page in order; all are pinned once completed.
  tracker.beginFrame();
  for (const page of pages) tracker.recordPageReference(page);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(tracker.evictionCandidates(), [], 'all four pages are pinned after frame 1');
  assert.equal(tracker.pickEvictionVictim(), null);

  // Frame 2 only reference-touches pages 0 and 2; pages 1 and 3 stop being referenced.
  tracker.beginFrame();
  tracker.recordPageReference(page0);
  tracker.recordPageReference(page2);
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [1, 3], 'unreferenced pages remain evictable');
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 3], 'page 1 was touched before page 3, so it is the oldest candidate');
  assert.equal(tracker.pickEvictionVictim(), page1, 'LRU victim is the older untouched-by-frame-2 page');

  // Frame 3 returns to page 3 only; page 3 is pinned while pages 0, 1 and 2 become candidates.
  tracker.beginFrame();
  tracker.recordPageReference(page3);
  assert.equal(tracker.endFrame(), 3);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 0, 2], 'recency: page 1 (frame 1) < page 0 (frame 2) < page 2 (frame 2, touched after page 0)');
  assert.equal(tracker.pickEvictionVictim(), page1);

  // An explicit touch on page 1 makes it the most recently used candidate and moves it last.
  assert.equal(tracker.touchPage(page1), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 2, 1], 'touching page 1 moves it behind the untouched older candidates');
  assert.equal(tracker.pickEvictionVictim(), page0);
});

test('pinned and in-use pages are never eviction candidates even when older than unpinned pages', () => {
  const { tracker, pages } = makeOneGlyphPerPageAtlas(3);
  const [page0, page1, page2] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(page0);
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(page0), true);

  // Make both unpinned pages more recently used than the pinned page 0.
  assert.equal(tracker.touchPage(page1), true);
  assert.equal(tracker.touchPage(page2), true);

  tracker.beginFrame();
  assert.equal(tracker.isResident(page0), true, 'frame N-1 pin stays resident mid-frame');
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 2], 'pinned page 0 is excluded even though it is the oldest touched page');
  assert.equal(tracker.pickEvictionVictim(), page1, 'victim is the older unpinned page, never the pinned page');

  // Recording page 1 into the building set makes it in-use: only page 2 stays a candidate.
  tracker.recordPageReference(page1);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [2], 'in-use building page 1 is also excluded from eviction');
  assert.equal(tracker.pickEvictionVictim(), page2);
  assert.equal(tracker.endFrame(), 2);

  // Frame 2 completed with page 1 pinned; page 0 is now unpinned and oldest overall.
  assert.equal(tracker.isResident(page0), false);
  assert.equal(tracker.isResident(page1), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 2], 'unpinned page 0 becomes the LRU victim while pinned page 1 stays excluded');
  assert.equal(tracker.pickEvictionVictim(), page0);

  // Releasing the pin outside a frame exposes page 1, whose last touch is newer than page 0 and page 2.
  assert.equal(tracker.releasePageReference(page1), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 2, 1]);
});

test('emitGlyphQuads active text run references pin their pages and shield them from middle-frame eviction', () => {
  const { atlas, tracker, pages } = makeOneGlyphPerPageAtlas(3);
  const [menuPageA, menuPageB, battlePage] = pages;

  const menuQuads = emitGlyphQuads({
    atlas,
    skipMissing: false,
    lines: [{
      baselineY: 58,
      glyphs: [
        { key: 'page-0', codePoint: 65, x: 0 },
        { key: 'page-1', codePoint: 66, x: 60 },
      ],
    }],
  });
  assert.deepEqual(menuQuads.map((quad) => quad.pageIndex), [0, 1], 'menu glyphs live on pages 0 and 1');

  tracker.beginFrame();
  for (const quad of menuQuads) tracker.recordPageReference(quad);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(tracker.residentPages(), [menuPageA, menuPageB], 'active quads pin canonical pages');
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [2], 'battle page is the only eviction candidate');

  const battleQuad = emitGlyphQuads({
    atlas,
    skipMissing: false,
    lines: [{
      baselineY: 58,
      glyphs: [{ key: 'page-2', codePoint: 67, x: 0 }],
    }],
  })[0];
  assert.equal(battleQuad.pageIndex, 2);

  tracker.beginFrame();
  tracker.recordPageReference(battleQuad);
  assert.deepEqual(tracker.evictionCandidates(), [], 'frame 1 menu pages and frame 2 battle page are all in use mid-frame');
  assert.equal(tracker.pickEvictionVictim(), null, 'no live page is safe to evict mid-frame');

  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(tracker.residentPages(), [battlePage]);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1], 'menu pages become unpinned candidates only after frame 2 commits');
  assert.equal(tracker.pickEvictionVictim(), menuPageA, 'menu page 0 was touched before page 1');

  tracker.beginFrame();
  tracker.recordPageReference(menuQuads[1]);
  tracker.recordPageReference(menuQuads[0]);
  assert.equal(tracker.endFrame(), 3);
  assert.deepEqual(tracker.residentPages(), [menuPageA, menuPageB]);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [2], 'battle page is unpinned again after the menu frame commits');
});

test('glyph-atlas overflowPolicy evict-lru touches: getGlyph touch protects a page and the untouched older page is evicted first under maxPages capacity', () => {
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    format: 'r8',
    maxPages: 2,
    overflowPolicy: 'evict-lru',
  });
  const tracker = trackAtlasMutations(atlas);

  const early = [];
  for (let i = 0; i < 8; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`early-${i}`, 0x5000 + i, 24, 10 + i));
    assert.ok(info, `early-${i} placed`);
    early.push(info);
  }
  assert.equal(atlas.getPages().length, 2, 'two pages created and filled to maxPages capacity');
  assert.equal(new Set(early.map((info) => info.pageIndex)).size, 2, 'glyphs span both atlas pages');

  // Touch every page-0 glyph after page 1 was filled: page 0 becomes more recently used than page 1.
  for (const info of early) {
    if (info.pageIndex !== 0) continue;
    const hit = atlas.getGlyph(info.key);
    assert.ok(hit, `touch ${info.key}`);
  }

  const before = new Map(early.map((info) => [info.key, {
    pageIndex: info.pageIndex,
    x: info.x,
    y: info.y,
    width: info.width,
    height: info.height,
  }]));
  const page1Before = atlas.getPages()[1];
  const generationBefore = tracker.generation;
  const page1TokenBefore = tracker.pageToken(page1Before);

  const placed = atlas.addGlyph(makeGlyph('late-0', 0x6000, 24, 99));
  assert.ok(placed, 'new glyph placed by evicting the least recently used page');
  assert.equal(atlas.getPages().length, 2, 'page count never exceeds maxPages capacity after overflow insert');
  assert.ok(atlas.getPages().length <= atlas.maxPages);
  assert.equal(placed.pageIndex, 1, 'page 1 (untouched since fill) is evicted before touched page 0');
  assert.equal(atlas.getPages()[1], page1Before, 'eviction reuses the victim page object');

  const placedPage = atlas.getPages()[placed.pageIndex];
  assert.ok(placed.x >= 0 && placed.y >= 0 && placed.x + placed.width <= placedPage.width && placed.y + placed.height <= placedPage.height);
  assert.ok(placed.u1 > placed.u0 && placed.v1 > placed.v0, 'placed glyph has a real non-empty UV rect');

  for (const [key, rect] of before) {
    const now = atlas.getGlyph(key);
    if (rect.pageIndex === placed.pageIndex) {
      assert.equal(now, null, `evicted key ${key} returns miss on lookup`);
      assert.equal(atlas.hasGlyph(key), false, `evicted key ${key} reports hasGlyph false`);
    } else {
      assert.ok(now, `surviving key ${key} still resolves`);
      assert.equal(now.pageIndex, rect.pageIndex);
      assert.equal(now.x, rect.x);
      assert.equal(now.y, rect.y);
      assert.equal(now.width, rect.width);
      assert.equal(now.height, rect.height);
    }
  }

  assert.ok(tracker.generation > generationBefore, 'eviction refill advances the tracker mutation generation');
  assert.notEqual(tracker.pageToken(page1Before), page1TokenBefore, 'eviction refill advances the reused page content token');
});

test('capacity limit enforced under fail policy: over-capacity insert returns null without eviction or tracker mutation drift', () => {
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    format: 'r8',
    maxPages: 2,
    overflowPolicy: 'fail',
  });
  const tracker = trackAtlasMutations(atlas);

  for (let i = 0; i < 8; i += 1) {
    assert.ok(atlas.addGlyph(makeGlyph(`fit-${i}`, 0x5000 + i, 24, 10 + i)), `fit-${i} placed`);
  }
  assert.equal(atlas.getPages().length, 2, 'both pages filled to capacity');

  const generationBefore = tracker.generation;
  const firstBefore = atlas.getGlyph('fit-0');
  assert.ok(firstBefore);
  const overflow = atlas.addGlyph(makeGlyph('overflow', 0x6000, 24, 99));
  assert.equal(overflow, null, 'over-capacity insert under fail policy returns null');
  assert.equal(atlas.lastError && atlas.lastError.code, 'max-pages');
  assert.equal(atlas.getPages().length, 2, 'capacity limit stays enforced; no page was added or evicted');
  assert.equal(tracker.generation, generationBefore, 'failed insert leaves mutation generation untouched');

  const firstAfter = atlas.getGlyph('fit-0');
  assert.ok(firstAfter, 'existing glyph survives a rejected insert');
  assert.equal(firstAfter.x, firstBefore.x);
  assert.equal(firstAfter.y, firstBefore.y);
  assert.equal(atlas.getGlyph('overflow'), null, 'rejected glyph is not present');
  assert.equal(tracker.evictablePages().length, 2, 'tracker still reports both live pages as evictable');
});

test('evicted keys return miss on lookup and re-inserting same-shape glyphs allocates cleanly without stale slot collision', () => {
  const atlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    format: 'r8',
    maxPages: 1,
    overflowPolicy: 'evict-lru',
  });
  const tracker = trackAtlasMutations(atlas);

  const first = atlas.addGlyph(makeGlyph('g1', 65, 58, 11));
  assert.ok(first, 'g1 placed');
  assert.equal(first.pageIndex, 0);
  const page = atlas.getPages()[0];
  const generationAfterFirst = tracker.generation;
  const tokenAfterFirst = tracker.pageToken(page);

  // Same-size glyph forces a whole-page eviction and refill at the identical slot; shelf object
  // identity changes, so the tracker must still see a content mutation.
  const second = atlas.addGlyph(makeGlyph('g2', 66, 58, 22));
  assert.ok(second, 'g2 placed after evicting the page');
  assert.equal(atlas.getPages().length, 1, 'capacity maxPages=1 respected');
  assert.equal(atlas.getPages()[0], page, 'victim page object is reused');
  assert.equal(atlas.getGlyph('g1'), null, 'evicted key returns miss on lookup');
  assert.equal(atlas.hasGlyph('g1'), false, 'evicted key reports hasGlyph false');
  assert.equal(second.x, first.x, 'refilled glyph reuses the cleared slot cleanly');
  assert.equal(second.y, first.y);
  assert.ok(tracker.generation > generationAfterFirst, 'same-shape eviction refill advances generation');
  assert.notEqual(tracker.pageToken(page), tokenAfterFirst, 'same-shape eviction refill advances the page token');
  assert.equal(page.data.includes(22), true, 'new glyph pixels were written to the page buffer');
  assert.equal(page.data.includes(11), false, 'evicted glyph pixels were cleared from the page buffer');

  const generationAfterSecond = tracker.generation;
  const tokenAfterSecond = tracker.pageToken(page);
  const readded = atlas.addGlyph(makeGlyph('g1', 65, 58, 33));
  assert.ok(readded, 're-inserting the evicted key allocates cleanly');
  assert.equal(readded.pageIndex, 0);
  assert.ok(readded.width > 0 && readded.height > 0);
  assert.ok(readded.x >= 0 && readded.x + readded.width <= page.width && readded.y >= 0 && readded.y + readded.height <= page.height);
  assert.ok(readded.u1 > readded.u0 && readded.v1 > readded.v0, 're-inserted glyph has a real non-empty UV rect');
  assert.ok(atlas.getGlyph('g1'), 're-inserted key resolves');
  assert.equal(atlas.getGlyph('g2'), null, 'g2 was evicted by the re-insert');
  assert.ok(tracker.generation > generationAfterSecond);
  assert.notEqual(tracker.pageToken(page), tokenAfterSecond);
  assert.equal(page.data.includes(33), true, 're-inserted glyph pixels were written');
  assert.equal(page.data.includes(22), false, 'previous occupant pixels were cleared before the re-insert');
});

test('clear() plus repack at recycled pageIndex drops stale pins and recency instead of pinning the new page', () => {
  const { atlas, tracker, pages } = makeOneGlyphPerPageAtlas(3);
  const [oldPage0, oldPage1] = pages;

  tracker.beginFrame();
  for (const page of pages) tracker.recordPageReference(page);
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(oldPage0), true);

  atlas.clear();
  assert.equal(atlas.getPages().length, 0);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(atlas.addGlyph(makeGlyph(`recycled-${i}`, 0x5100 + i, 58, 40 + i)), `recycled-${i} placed`);
  }
  const freshPages = atlas.getPages();
  assert.equal(freshPages.length, 3);
  assert.notEqual(freshPages[0], oldPage0, 'repack created a new page object at recycled pageIndex 0');
  assert.equal(freshPages[0].pageIndex, 0);

  tracker.beginFrame();
  assert.equal(tracker.isResident(freshPages[0]), false, 'new page at recycled index is not pinned by the old page');
  assert.equal(tracker.isResident(freshPages[1]), false);
  assert.equal(tracker.isResident(oldPage0), false, 'vanished old page is not resident');
  assert.equal(tracker.isResident(oldPage1), false);
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2]);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2]);
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2]);
});

test('recycled pages at the same pageIndex do not inherit stale LRU recency', () => {
  let pages = [makeFakePage(0), makeFakePage(1)];
  const atlas = { getPages: () => pages.slice() };
  const tracker = trackAtlasMutations(atlas);
  const [oldPage0, oldPage1] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(oldPage1); // touched first
  tracker.recordPageReference(oldPage0); // touched second -> more recent
  assert.equal(tracker.endFrame(), 1);

  const [newPage0, newPage1] = [makeFakePage(0), makeFakePage(1)];
  pages = [newPage0, newPage1];

  tracker.beginFrame();
  assert.equal(tracker.isResident(newPage0), false, 'recycled page identity is not pinned');
  assert.equal(tracker.isResident(oldPage0), false);
  assert.deepEqual(tracker.evictionCandidates(), [newPage0, newPage1], 'stale recency of old page objects is dropped; untouched ties keep atlas order');
  assert.equal(tracker.pickEvictionVictim(), newPage0);

  assert.equal(tracker.touchPage(newPage1), true);
  assert.deepEqual(tracker.evictionCandidates(), [newPage0, newPage1], 'fresh touch makes newPage1 newer than untouched newPage0');
  assert.equal(tracker.touchPage(newPage0), true);
  assert.deepEqual(tracker.evictionCandidates(), [newPage1, newPage0], 'touching newPage0 flips the LRU order');
  assert.equal(tracker.endFrame(), 2);
});

test('numeric pageIndex and glyph/quad references keep residentPages canonical during a transient getPages outage', () => {
  const { atlas, tracker, pages } = makeOneGlyphPerPageAtlas(3);
  const [page0, page1, page2] = pages;
  const glyphInfo = atlas.getGlyph('page-1');
  assert.ok(glyphInfo);
  assert.equal(glyphInfo.pageIndex, 1);
  assert.notEqual(glyphInfo, page1);

  tracker.beginFrame();
  tracker.recordPageReference(0);
  tracker.recordPageReference(glyphInfo);
  tracker.recordPageReference({ pageIndex: 2 });
  assert.equal(tracker.endFrame(), 1);

  const originalGetPages = atlas.getPages;
  atlas.getPages = function throwingGetPages() {
    throw new Error('transient getPages outage');
  };
  try {
    assert.equal(tracker.isResident(page0), true);
    assert.equal(tracker.isResident(page1), true);
    assert.equal(tracker.isResident(page2), true);
    const residents = tracker.residentPages();
    assert.equal(residents.length, 3, 'every referenced page is reported during the outage');
    assert.equal(residents[0], page0, 'numeric pageIndex reference resolves to the canonical page');
    assert.equal(residents[1], page1, 'glyph info reference resolves to the canonical page object');
    assert.equal(residents[2], page2, 'quad-shaped reference resolves to the canonical page object');
    assert.deepEqual(tracker.evictablePages(), []);
    assert.deepEqual(tracker.evictionCandidates(), []);
    assert.equal(tracker.pickEvictionVictim(), null);
    assert.equal(tracker.touchPage(page0), true, 'explicit touch remains available while liveness is unknown');
  } finally {
    atlas.getPages = originalGetPages;
  }
  assert.deepEqual(tracker.residentPages(), [page0, page1, page2], 'canonical pages stay consistent after getPages recovers');
});

test('touchPage reorders LRU candidates without affecting residency, mutation generation, or page tokens', () => {
  const { atlas, tracker, pages } = makeOneGlyphPerPageAtlas(3);
  const [page0, page1, page2] = pages;
  const generation = tracker.generation;
  const token0 = tracker.pageToken(page0);

  assert.equal(tracker.touchPage(null), false);
  assert.equal(tracker.touchPage(undefined), false);
  assert.equal(tracker.touchPage(-1), false);
  assert.equal(tracker.touchPage(1.5), false);
  assert.equal(tracker.touchPage({ pageIndex: 99 }), false, 'non-live pageIndex is rejected when getPages is available');
  assert.equal(tracker.touchPage(99), false);

  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2], 'creation order is initial touch order');
  assert.equal(tracker.touchPage(page2), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2], 're-touching the newest page keeps it last');
  assert.equal(tracker.touchPage(page0), true);
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [1, 2, 0], 'touching page 0 moves it behind pages 1 and 2');
  assert.equal(tracker.pickEvictionVictim(), page1);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2], 'evictablePages keeps atlas page order for existing callers');

  assert.equal(tracker.isResident(page0), false, 'touch does not claim residency');
  assert.equal(tracker.isResident(page1), false);
  assert.equal(tracker.isResident(page2), false);
  assert.deepEqual(tracker.residentPages(), []);
  assert.equal(tracker.generation, generation, 'touch leaves mutation generation untouched');
  assert.equal(tracker.pageToken(page0), token0, 'touch leaves page tokens untouched');

  assert.equal(tracker.touchPage(1), true, 'numeric pageIndex touch works');
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [2, 0, 1]);
  const glyphInfo2 = atlas.getGlyph('page-2');
  assert.ok(glyphInfo2);
  assert.equal(tracker.touchPage(glyphInfo2), true, 'glyph info touch resolves to its page');
  assert.deepEqual(indicesOf(tracker.evictionCandidates()), [0, 1, 2]);
});
