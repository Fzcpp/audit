import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { invalidateAtlasContent, trackAtlasMutations } from '../../src/air-assembly/atlas-tracker.mjs';

// A 58x58 glyph + padding 2 no longer fits a second glyph on a 64x64 page, so each
// addGlyph below lands on its own page: page 0, page 1, page 2.
function makeGlyph(key, codePoint, fill = 7) {
  return {
    key,
    codePoint,
    width: 58,
    height: 58,
    data: new Uint8Array(58 * 58).fill(fill),
    bearingX: 0,
    baselineY: 58,
    advancePx: 58,
  };
}

function makeAtlasWithPages() {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
  const tracker = trackAtlasMutations(atlas);
  assert.ok(tracker, 'tracker installed');
  atlas.addGlyph(makeGlyph('menu-a', 65)); // page 0
  atlas.addGlyph(makeGlyph('menu-b', 66)); // page 1
  atlas.addGlyph(makeGlyph('battle-a', 67)); // page 2
  const pages = atlas.getPages();
  assert.equal(pages.length, 3, 'setup produced three atlas pages');
  return { atlas, tracker, pages };
}

function indicesOf(pages) {
  return pages.map((page) => page.pageIndex);
}

test('two consecutive frames with disjoint glyph sets: frame 1 pages become evictable only after frame 2 completes', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [menuPageA, menuPageB, battlePage] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(menuPageA);
  tracker.recordPageReference(menuPageB);
  assert.equal(tracker.frameIndex, 0, 'first frame has not completed yet');
  // Mid-frame: the building frame is visible as resident, but nothing is pinned yet,
  // so the unreferenced battle page is already evictable.
  assert.equal(tracker.isResident(menuPageA), true, 'building reference counts as resident');
  assert.equal(tracker.isResident(battlePage), false, 'page not yet referenced stays non-resident');
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'referenced pages are never evictable mid-frame');
  assert.equal(tracker.endFrame(), 1, 'frame 1 completes');

  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'frame 1 pages pinned by completed frame 1');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'page never referenced by any completed frame is evictable');

  // Frame 2 shows a disjoint glyph set (the battle screen).
  tracker.beginFrame();
  tracker.recordPageReference(battlePage);
  // Mid-frame 2: frame 1 pages are still pinned by the completed frame 1 (double buffer),
  // so eviction during frame 2 must not touch the previous screen's pages yet.
  assert.equal(tracker.isResident(menuPageA), true, 'previous-frame page stays resident until frame 2 completes');
  assert.equal(tracker.isResident(menuPageB), true);
  assert.equal(tracker.isResident(battlePage), true, 'current-frame page is resident');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [], 'no page is evictable while frame 2 is building');
  assert.equal(tracker.frameIndex, 1, 'frame 2 has not completed yet');

  assert.equal(tracker.endFrame(), 2, 'frame 2 completes');
  assert.deepEqual(indicesOf(tracker.residentPages()), [2], 'only frame 2 pages remain pinned');
  assert.equal(tracker.isResident(menuPageA), false, 'stale frame 1 page released after frame 2 completes');
  assert.equal(tracker.isResident(menuPageB), false);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1], 'frame 1 pages are evictable after frame 2 completes');

  // Frame 3 returns to the menu screen: the same pages pin again.
  tracker.beginFrame();
  tracker.recordPageReference(menuPageA);
  tracker.recordPageReference(menuPageB);
  assert.equal(tracker.endFrame(), 3);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'battle page now evictable');
});

test('repeated references to the same page within a frame are deduplicated (set semantics)', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'duplicate references appear exactly once');

  // The next frame references nothing: both pages drop out in one step, proving the
  // duplicated references did not accumulate into a ref-count that would need balancing.
  tracker.beginFrame();
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(indicesOf(tracker.residentPages()), []);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2]);
});

test('releasing a page that was never recorded is a safe no-op and unbalanced endFrame does not advance', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const neverRecorded = { pageIndex: 99, width: 64, height: 64 };

  assert.equal(tracker.releasePageReference(neverRecorded), false, 'unknown page release reports no removal');
  assert.equal(tracker.releasePageReference(null), false);
  assert.equal(tracker.releasePageReference(undefined), false);
  assert.equal(tracker.isResident(neverRecorded), false);
  assert.equal(tracker.isResident(null), false);
  tracker.recordPageReference(null);
  tracker.recordPageReference('not-a-page');

  assert.equal(tracker.endFrame(), 0, 'endFrame without beginFrame is a no-op');
  assert.equal(tracker.frameIndex, 0);
  assert.equal(tracker.buildingFrame, false);

  tracker.beginFrame();
  tracker.recordPageReference(pages[0]);
  assert.equal(tracker.releasePageReference(pages[0]), true, 'recorded page release removes it');
  assert.equal(tracker.releasePageReference(pages[0]), false, 'second release of the same page is a no-op');
  assert.equal(tracker.isResident(pages[0]), false);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), []);
  assert.equal(tracker.endFrame(), 1, 'double endFrame does not advance the frame index');
});

test('beginFrame while a frame is building does not discard references recorded so far', () => {
  const { tracker, pages } = makeAtlasWithPages();

  tracker.beginFrame();
  tracker.recordPageReference(pages[0]);
  tracker.beginFrame();
  assert.equal(tracker.buildingFrame, true);
  tracker.recordPageReference(pages[1]);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1], 'both references survive the nested beginFrame');
});

test('pages removed by atlas.clear() are pruned at the next frame boundary instead of staying pinned', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(pageA), true);

  atlas.clear();
  assert.equal(atlas.getPages().length, 0, 'atlas clear removed every page');

  tracker.beginFrame();
  assert.equal(tracker.endFrame(), 2);
  assert.equal(tracker.isResident(pageA), false, 'vanished page is no longer resident after the frame boundary');
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(tracker.evictablePages(), []);
});

test('tracker without getPages support still reports recorded references until released', () => {
  const fakeAtlas = {
    addGlyph(value) {
      return value;
    },
    clear() {},
  };
  const tracker = trackAtlasMutations(fakeAtlas);
  assert.equal(tracker.tracksPages, false);

  const page = { pageIndex: 0 };
  tracker.beginFrame();
  tracker.recordPageReference(page);
  tracker.recordPageReference(page);
  assert.equal(tracker.isResident(page), true);
  assert.deepEqual(tracker.residentPages(), [page], 'no live-page list to prune against, recorded page reported once');
  assert.deepEqual(tracker.evictablePages(), [], 'no pages listed by the atlas, nothing evictable');
  assert.equal(tracker.endFrame(), 1);
  assert.equal(tracker.isResident(page), true, 'completed frame pins the page');

  assert.equal(tracker.releasePageReference(page), true);
  assert.equal(tracker.isResident(page), false);
  assert.deepEqual(tracker.residentPages(), []);
});

test('residency tracking leaves mutation generation, tokens and invalidation untouched', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA] = pages;

  const generation = tracker.generation;
  const token = tracker.pageToken(pageA);
  const invalidation = tracker.invalidation;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.endFrame();
  tracker.releasePageReference(pageA);

  assert.equal(tracker.generation, generation, 'frame lifecycle does not advance mutation generation');
  assert.equal(tracker.pageToken(pageA), token, 'page token unchanged by residency operations');
  assert.equal(tracker.invalidation, invalidation);

  // Mutation tracking still works after residency operations.
  const before = tracker.generation;
  assert.ok(atlas.addGlyph(makeGlyph('deck-a', 68)), 'addGlyph returns glyph info');
  assert.ok(tracker.generation > before, 'mutation generation advances on a real atlas mutation');
  assert.equal(invalidateAtlasContent(atlas, pageA), true);
  assert.notEqual(tracker.pageToken(pageA), token, 'page invalidation advances the page token');
});

test('trackAtlasMutations stays idempotent and shares one residency state per atlas', () => {
  const { tracker } = makeAtlasWithPages();
  const atlas2 = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  const first = trackAtlasMutations(atlas2);
  const second = trackAtlasMutations(atlas2);
  assert.equal(first, second, 'same atlas returns the same tracker instance');

  const page = { pageIndex: 0 };
  first.beginFrame();
  first.recordPageReference(page);
  assert.equal(second.isResident(page), true, 'reference recorded through one handle is visible through the other');
  assert.equal(first.frameIndex, 0);
  assert.equal(tracker.frameIndex, 0, 'other atlases keep independent frame state');
});

test('mid-frame releasePageReference removes only building references and never unpins frame N-1 pages', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB, pageC] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);

  tracker.beginFrame();
  // Page A is recorded twice in the building set and released once: Set semantics drop it
  // from building, but completed frame 1 still pins it until frame 2 completes.
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageA);
  assert.equal(tracker.releasePageReference(pageA), true, 'release removes the building reference');
  assert.equal(tracker.isResident(pageA), true, 'frame N-1 pin keeps page A resident mid-frame');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'releasing building A does not make pinned A evictable');

  // Releasing a pinned page that is not in the building set must not touch pinned either.
  assert.equal(tracker.releasePageReference(pageB), false, 'page B is not in the building set');
  assert.equal(tracker.isResident(pageB), true, 'pinned page B survives mid-frame release attempt');
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2]);

  tracker.recordPageReference(pageC);
  assert.equal(tracker.releasePageReference(pageC), true);
  assert.equal(tracker.isResident(pageC), false, 'never-pinned page C drops out once its building ref is released');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2], 'released unreferenced building page C is evictable');

  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(indicesOf(tracker.residentPages()), [], 'neither A nor B was in frame 2 building set at endFrame');
  assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 1, 2], 'unreferenced pages become evictable only after completion');
});

test('glyph-run inputs (getGlyph info, emitGlyphQuads quads, numeric pageIndex) pin canonical live pages', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB, battlePage] = pages;

  const glyphA = atlas.getGlyph('menu-a');
  assert.ok(glyphA && glyphA.pageIndex === 0, 'getGlyph returns glyph info on page 0');
  assert.notEqual(glyphA, pageA, 'glyph info is a different object from the atlas page');

  tracker.beginFrame();
  tracker.recordPageReference(glyphA);
  tracker.recordPageReference(pageA); // same page via object identity -> deduplicated with glyphA
  tracker.recordPageReference(1); // numeric pageIndex for page 1
  tracker.recordPageReference({ pageIndex: 1 }); // quad-shaped object for page 1 -> deduplicated
  assert.equal(tracker.isResident(pageA), true);
  assert.equal(tracker.isResident(glyphA), true, 'glyph info resolves to its page');
  assert.equal(tracker.isResident(0), true, 'numeric pageIndex lookup matches');
  assert.equal(tracker.isResident(pageB), true);
  assert.equal(tracker.isResident({ pageIndex: 1 }), true);
  assert.deepEqual(indicesOf(tracker.residentPages()), [0, 1]);
  assert.equal(tracker.residentPages()[0], pageA, 'residentPages returns canonical atlas pages, not glyph info');
  assert.equal(tracker.residentPages()[1], pageB);
  assert.deepEqual(indicesOf(tracker.evictablePages()), [2]);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(tracker.residentPages(), [pageA, pageB], 'frame 1 pins exactly the canonical page objects');
  assert.deepEqual(tracker.evictablePages(), [battlePage]);

  const quads = emitGlyphQuads({
    atlas,
    skipMissing: false,
    lines: [{
      baselineY: 58,
      glyphs: [
        { key: 'battle-a', codePoint: 67, x: 0 },
        { key: 'missing-glyph', codePoint: 9999, x: 60 },
      ],
    }],
  });
  const hitQuads = quads.filter((q) => !q.missing);
  const missingQuads = quads.filter((q) => q.missing);
  assert.equal(hitQuads.length, 1, 'one battle glyph quad emitted');
  assert.equal(hitQuads[0].pageIndex, 2, 'battle quad lives on page 2');
  assert.equal(missingQuads.length, 1, 'missing glyph quad emitted because skipMissing=false');
  assert.equal(missingQuads[0].pageIndex, -1, 'missing quad has sentinel pageIndex -1');

  tracker.beginFrame();
  for (const quad of quads) tracker.recordPageReference(quad);
  tracker.recordPageReference(-1);
  tracker.recordPageReference(1.5);
  tracker.recordPageReference(NaN);
  tracker.recordPageReference({ pageIndex: -1 });
  assert.equal(tracker.isResident(-1), false, 'sentinel pageIndex -1 is never resident');
  assert.equal(tracker.isResident(1.5), false, 'non-integer pageIndex is ignored');
  assert.equal(tracker.isResident(battlePage), true, 'quad pageIndex pins the battle page');
  assert.equal(tracker.isResident(pageA), true, 'previous frame page still pinned mid-frame 2');
  assert.deepEqual(tracker.evictablePages(), [], 'no page evictable mid-frame 2');
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(tracker.residentPages(), [battlePage], 'frame 2 pins only the battle page');
  assert.deepEqual(tracker.evictablePages(), [pageA, pageB], 'menu pages become evictable after frame 2');
});

test('transient getPages throw or non-array return at frame boundaries preserves pinned pages and exposes nothing evictable', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB, pageC] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);

  const originalGetPages = atlas.getPages;
  let mode = 'ok';
  atlas.getPages = function stubbedGetPages(...args) {
    if (mode === 'throw') throw new Error('transient getPages failure');
    if (mode === 'non-array') return null;
    return originalGetPages.apply(this, args);
  };

  try {
    // 1. getPages throws during beginFrame and throughout frame 2 including endFrame.
    mode = 'throw';
    tracker.beginFrame();
    assert.equal(tracker.isResident(pageA), true, 'beginFrame must not wipe pinned A on transient getPages throw');
    assert.equal(tracker.isResident(pageB), true, 'beginFrame must not wipe pinned B on transient getPages throw');
    assert.equal(tracker.isResident(pageC), false, 'unreferenced C is still not resident');
    assert.deepEqual(tracker.evictablePages(), [], 'nothing is reported evictable while getPages is unavailable');
    const residentsDuringOutage = tracker.residentPages();
    assert.ok(residentsDuringOutage.length >= 2, 'residentPages still reports pinned residents during outage');
    for (const page of residentsDuringOutage) {
      assert.equal(tracker.isResident(page), true, 'residentPages agrees with isResident during outage');
    }

    tracker.recordPageReference(pageA);
    assert.equal(tracker.endFrame(), 2, 'endFrame completes while getPages throws');
    assert.equal(tracker.isResident(pageA), true, 'page A stays pinned after endFrame under getPages failure');
    assert.deepEqual(tracker.evictablePages(), [], 'still nothing evictable while getPages throws after endFrame');

    mode = 'ok';
    assert.equal(tracker.isResident(pageA), true, 'page A still pinned once getPages recovers');
    assert.deepEqual(indicesOf(tracker.evictablePages()), [1, 2], 'page A is not evictable after recovery');

    // 2. getPages returns a non-array during endFrame of frame 3 referencing page B.
    tracker.beginFrame();
    tracker.recordPageReference(pageB);
    mode = 'non-array';
    assert.deepEqual(tracker.evictablePages(), [], 'non-array getPages return also exposes nothing evictable');
    assert.equal(tracker.endFrame(), 3);
    assert.equal(tracker.isResident(pageB), true, 'page B pinned despite non-array getPages at endFrame');
    mode = 'ok';
    assert.equal(tracker.isResident(pageB), true, 'page B still pinned after non-array outage ends');
    assert.deepEqual(indicesOf(tracker.evictablePages()), [0, 2], 'page B is pinned after recovery, A and C evictable');

    // 3. Non-array getPages during beginFrame also preserves existing pinned set.
    mode = 'non-array';
    tracker.beginFrame();
    assert.equal(tracker.isResident(pageB), true, 'beginFrame preserves pinned B on non-array getPages');
    assert.deepEqual(tracker.evictablePages(), []);
    tracker.recordPageReference(pageB);
    mode = 'ok';
    assert.equal(tracker.endFrame(), 4);
    assert.equal(tracker.isResident(pageB), true);
  } finally {
    atlas.getPages = originalGetPages;
  }
});

test('recordPageReference outside an explicit frame is ignored and never leaks into a later frame', () => {
  const { tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB, pageC] = pages;

  tracker.recordPageReference(pageA);
  assert.equal(tracker.buildingFrame, false, 'implicit record does not start a frame');
  assert.equal(tracker.isResident(pageA), false, 'implicit record outside a frame is not tracked');
  assert.equal(tracker.frameIndex, 0);
  assert.equal(tracker.endFrame(), 0, 'endFrame after out-of-frame record is still a no-op');
  assert.equal(tracker.frameIndex, 0);

  tracker.recordPageReference(pageA);
  tracker.beginFrame();
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);
  assert.deepEqual(tracker.residentPages(), [pageB], 'pre-beginFrame record A did not leak into frame 1 pinned set');
  assert.equal(tracker.isResident(pageA), false);
  assert.deepEqual(tracker.evictablePages(), [pageA, pageC]);

  tracker.recordPageReference(pageC);
  assert.equal(tracker.endFrame(), 1, 'post-endFrame record C followed by endFrame is still a no-op');
  assert.equal(tracker.frameIndex, 1);
  assert.deepEqual(tracker.residentPages(), [pageB], 'frame 1 pinned set unchanged by post-frame record');
});

test('pages vanishing mid-frame are pruned at beginFrame and endFrame while live referenced pages stay pinned', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB, pageC] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);

  const originalGetPages = atlas.getPages;
  let visiblePages = [pageA, pageB, pageC];
  atlas.getPages = function filteredGetPages() {
    return visiblePages.slice();
  };

  try {
    // Scenario A: page A removed from the atlas before frame 2 beginFrame, page B still live.
    // Page A must be unpinned at beginFrame itself (before endFrame replaces pinned).
    visiblePages = [pageB, pageC];
    tracker.beginFrame();
    assert.equal(tracker.isResident(pageA), false, 'vanished page A is unpinned at beginFrame boundary');
    assert.equal(tracker.isResident(pageB), true, 'still-live frame N-1 page B remains pinned mid-frame');
    assert.deepEqual(tracker.residentPages(), [pageB]);
    assert.deepEqual(tracker.evictablePages(), [pageC], 'only live unreferenced page C is evictable mid-frame');
    tracker.recordPageReference(pageB);
    assert.equal(tracker.endFrame(), 2);
    assert.deepEqual(tracker.residentPages(), [pageB]);

    // Scenario B: page B stays live, page A re-appears in live list only via record then vanishes mid-frame.
    // Keep page A in BOTH building and pinned at endFrame so pruning (not the building swap) must remove it.
    visiblePages = [pageA, pageB, pageC];
    tracker.beginFrame();
    tracker.recordPageReference(pageA);
    tracker.recordPageReference(pageB);
    visiblePages = [pageB, pageC]; // page A vanishes mid-frame while frame 2 recorded it
    assert.deepEqual(tracker.residentPages(), [pageB], 'residentPages lists only live pages mid-frame');
    assert.deepEqual(tracker.evictablePages(), [pageC], 'vanished A is never offered as an evictable live page');
    assert.equal(tracker.endFrame(), 3);
    assert.equal(tracker.isResident(pageA), false, 'endFrame prunes recorded page A that vanished from getPages');
    assert.equal(tracker.isResident(pageB), true, 'live referenced page B stays pinned after endFrame');
    assert.deepEqual(tracker.residentPages(), [pageB]);
    assert.deepEqual(tracker.evictablePages(), [pageC]);
  } finally {
    atlas.getPages = originalGetPages;
  }
});

test('atlas.clear() mid-frame unpins prior-frame pages at beginFrame without waiting for endFrame commit', () => {
  const { atlas, tracker, pages } = makeAtlasWithPages();
  const [pageA, pageB] = pages;

  tracker.beginFrame();
  tracker.recordPageReference(pageA);
  tracker.recordPageReference(pageB);
  assert.equal(tracker.endFrame(), 1);

  atlas.clear();
  assert.deepEqual(atlas.getPages(), []);

  tracker.beginFrame();
  assert.equal(tracker.isResident(pageA), false, 'cleared page A unpinned at beginFrame');
  assert.equal(tracker.isResident(pageB), false, 'cleared page B unpinned at beginFrame');
  assert.deepEqual(tracker.residentPages(), []);
  assert.deepEqual(tracker.evictablePages(), []);
  assert.equal(tracker.endFrame(), 2);
  assert.deepEqual(tracker.residentPages(), []);
});
