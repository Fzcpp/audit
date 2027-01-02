import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_ADD_ERROR,
  GLYPH_ATLAS_PLAN_BACKEND,
  createGlyphAtlas,
  emitGlyphQuads,
  planGlyphAtlas,
} from '../../src/air-font/glyph-atlas.mjs';
import {
  FONT_CORE_ERROR,
  FontCoreAdapterError,
} from '../../src/air-font/font-core-adapter.mjs';
import { readFileSync } from 'node:fs';

const CORE_MODULE = new WebAssembly.Module(
  new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
);

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function isPositiveRect(g) {
  return g.width > 0 && g.height > 0;
}

function rectsOverlap(a, b) {
  return isPositiveRect(a) && isPositiveRect(b)
    && a.x < b.x + b.width && b.x < a.x + a.width
    && a.y < b.y + b.height && b.y < a.y + a.height;
}

function labelOf(g) {
  return g.key !== undefined ? String(g.key) : `rect(${g.x},${g.y},${g.width},${g.height})`;
}

// Verifies the full glyph-atlas placement contract consumed by emitGlyphQuads /
// the atlas texture uploader: valid pageIndex, in-bounds pixel rects, padding
// border, normalized UVs matching the pixel rect / page size, pairwise
// non-overlap and at least `padding` separation between live shelf-packed rects.
function assertPackedInvariants(atlas, glyphs, options = {}) {
  const { padding = atlas.padding, pageWidth, pageHeight, enforcePadding = true } = options;
  const pages = atlas.getPages();
  for (const g of glyphs) {
    const label = labelOf(g);
    assert.ok(
      Number.isInteger(g.pageIndex) && g.pageIndex >= 0 && g.pageIndex < pages.length,
      `${label}: pageIndex ${g.pageIndex} must reference an existing page`,
    );
    const page = pages[g.pageIndex];
    if (pageWidth !== undefined) assert.equal(page.width, pageWidth, `${label}: page width`);
    if (pageHeight !== undefined) assert.equal(page.height, pageHeight, `${label}: page height`);
    assert.ok(Number.isInteger(g.width) && g.width >= 0, `${label}: width must be a non-negative integer`);
    assert.ok(Number.isInteger(g.height) && g.height >= 0, `${label}: height must be a non-negative integer`);
    assert.ok(g.x >= 0 && g.y >= 0, `${label}: origin must be non-negative`);
    assert.ok(g.x + g.width <= page.width, `${label}: rect must stay within page width`);
    assert.ok(g.y + g.height <= page.height, `${label}: rect must stay within page height`);
    if (enforcePadding && isPositiveRect(g) && !page.preset) {
      assert.ok(g.x >= padding, `${label}: left padding`);
      assert.ok(g.y >= padding, `${label}: top padding`);
      assert.ok(g.x + g.width <= page.width - padding, `${label}: right padding`);
      assert.ok(g.y + g.height <= page.height - padding, `${label}: bottom padding`);
    }
    assert.equal(g.u0, g.x / page.width, `${label}: u0 matches pixel rect`);
    assert.equal(g.v0, g.y / page.height, `${label}: v0 matches pixel rect`);
    assert.equal(g.u1, (g.x + g.width) / page.width, `${label}: u1 matches pixel rect`);
    assert.equal(g.v1, (g.y + g.height) / page.height, `${label}: v1 matches pixel rect`);
    assert.ok(g.u0 >= 0 && g.u1 <= 1 && g.v0 >= 0 && g.v1 <= 1, `${label}: UV stays normalized in [0,1]`);
    assert.ok(g.u1 >= g.u0 && g.v1 >= g.v0, `${label}: UV is never inverted`);
    if (g.width > 0) assert.ok(g.u1 > g.u0, `${label}: non-empty glyph has u1 > u0`);
    if (g.height > 0) assert.ok(g.v1 > g.v0, `${label}: non-empty glyph has v1 > v0`);
  }
  for (let i = 0; i < glyphs.length; i += 1) {
    for (let j = i + 1; j < glyphs.length; j += 1) {
      const a = glyphs[i];
      const b = glyphs[j];
      if (a.pageIndex !== b.pageIndex) continue;
      assert.equal(
        rectsOverlap(a, b),
        false,
        `rects overlap on page ${a.pageIndex}: ${labelOf(a)} and ${labelOf(b)}`,
      );
      if (enforcePadding && isPositiveRect(a) && isPositiveRect(b) && !pages[a.pageIndex].preset) {
        const separated = a.x + a.width + padding <= b.x
          || b.x + b.width + padding <= a.x
          || a.y + a.height + padding <= b.y
          || b.y + b.height + padding <= a.y;
        assert.ok(separated, `gap smaller than padding ${padding}: ${labelOf(a)} and ${labelOf(b)}`);
      }
    }
  }
}

// Verifies the deterministic shelf algorithm exactly: first shelf starts at
// padding, shelf entries run left-to-right separated by padding, and each next
// shelf starts below the previous shelf's tallest glyph plus padding.
function assertExactShelfPacking(infos, padding) {
  const byPage = new Map();
  for (const g of infos) {
    if (!byPage.has(g.pageIndex)) byPage.set(g.pageIndex, []);
    byPage.get(g.pageIndex).push(g);
  }
  for (const [pageIndex, pageInfos] of byPage) {
    const rows = new Map();
    for (const g of pageInfos) {
      if (!rows.has(g.y)) rows.set(g.y, []);
      rows.get(g.y).push(g);
    }
    const rowYs = Array.from(rows.keys()).sort((a, b) => a - b);
    assert.equal(rowYs[0], padding, `page ${pageIndex}: first shelf starts at padding`);
    for (let r = 0; r < rowYs.length; r += 1) {
      const row = rows.get(rowYs[r]).slice().sort((a, b) => a.x - b.x);
      assert.equal(row[0].x, padding, `page ${pageIndex}: shelf y=${rowYs[r]} starts at padding`);
      for (let k = 1; k < row.length; k += 1) {
        assert.equal(
          row[k].x,
          row[k - 1].x + row[k - 1].width + padding,
          `page ${pageIndex}: shelf y=${rowYs[r]} slot ${k} advances by width + padding`,
        );
      }
      if (r > 0) {
        const prevMaxHeight = Math.max(...rows.get(rowYs[r - 1]).map((g) => g.height));
        assert.equal(
          rowYs[r],
          rowYs[r - 1] + prevMaxHeight + padding,
          `page ${pageIndex}: shelf ${r} starts below tallest previous glyph + padding`,
        );
      }
    }
  }
}

test('300 varied glyphs pack deterministically into 256x256 shelves across pages with no overlap, in-bounds rects and rect-consistent UVs', () => {
  const maxWidth = 256;
  const maxHeight = 256;
  const padding = 2;
  const build = () => {
    const atlas = createGlyphAtlas({ maxWidth, maxHeight, padding, format: 'r8', maxPages: 32, overflowPolicy: 'fail' });
    const rng = makeRng(0x5eed1234);
    const infos = [];
    const fills = [];
    for (let i = 0; i < 300; i += 1) {
      const width = 8 + Math.floor(rng() * 57);
      const height = 10 + Math.floor(rng() * 71);
      const fill = (i % 250) + 1;
      const info = atlas.addGlyph({
        key: `g${i}`,
        codePoint: 0x4e00 + i,
        width,
        height,
        data: new Uint8Array(width * height).fill(fill),
        bearingX: 1,
        baselineY: height - 2,
        advancePx: width + 1,
      });
      assert.ok(info, `glyph g${i} (${width}x${height}) should pack`);
      assert.equal(info.width, width);
      assert.equal(info.height, height);
      infos.push(info);
      fills.push(fill);
    }
    return { atlas, infos, fills };
  };

  const { atlas, infos, fills } = build();
  assert.equal(infos.length, 300);
  assert.ok(atlas.pageCount > 1, `300 varied glyphs must span multiple pages (got ${atlas.pageCount})`);
  assert.ok(atlas.pageCount <= 32);
  assertPackedInvariants(atlas, infos, { padding, pageWidth: maxWidth, pageHeight: maxHeight });
  assertExactShelfPacking(infos, padding);

  const pages = atlas.getPages();
  for (let i = 0; i < infos.length; i += 1) {
    const g = infos[i];
    const page = pages[g.pageIndex];
    const fill = fills[i];
    const at = (x, y) => page.data[y * page.width + x];
    assert.equal(at(g.x, g.y), fill, `g${i} top-left pixel intact`);
    assert.equal(at(g.x + g.width - 1, g.y), fill, `g${i} top-right pixel intact`);
    assert.equal(at(g.x, g.y + g.height - 1), fill, `g${i} bottom-left pixel intact`);
    assert.equal(at(g.x + g.width - 1, g.y + g.height - 1), fill, `g${i} bottom-right pixel intact`);
    assert.equal(at(g.x + (g.width >> 1), g.y + (g.height >> 1)), fill, `g${i} centre pixel intact`);
    assert.equal(at(g.x - 1, g.y), 0, `g${i} left gutter zero`);
    assert.equal(at(g.x + g.width, g.y), 0, `g${i} right gutter zero`);
    assert.equal(at(g.x, g.y - 1), 0, `g${i} top gutter zero`);
    assert.equal(at(g.x, g.y + g.height), 0, `g${i} bottom gutter zero`);
  }

  const geometry = (list) => list.map((g) => [g.pageIndex, g.x, g.y, g.width, g.height, g.u0, g.v0, g.u1, g.v1]);
  const second = build();
  assert.equal(second.atlas.pageCount, atlas.pageCount, 'same seed reproduces the same page count');
  assert.deepEqual(geometry(second.infos), geometry(infos), 'same seed reproduces identical shelf geometry and UVs');
});

test('small atlas forces multiple shelves and pages with exact shelf geometry, and cached keys never consume shelf space', () => {
  const padding = 2;
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 48, padding, maxPages: 16, overflowPolicy: 'fail' });
  const widths = [8, 20, 30, 12, 5, 24, 16];
  const heights = [10, 24, 8, 14, 30, 12, 18];
  const infos = [];
  for (let i = 0; i < 36; i += 1) {
    const width = widths[i % widths.length];
    const height = heights[(i * 3) % heights.length];
    const info = atlas.addGlyph({ key: `s${i}`, width, height });
    assert.ok(info, `s${i} should pack`);
    infos.push(info);
  }
  assert.ok(atlas.pageCount >= 2, 'small atlas forces multiple pages');
  assert.equal(atlas.size, 36);
  assert.ok(infos.some((g) => g.pageIndex > 0), 'some glyph lives on a later page');
  assert.ok(new Set(infos.map((g) => g.y)).size >= 3, 'multiple distinct shelf rows used');
  assertPackedInvariants(atlas, infos, { padding, pageWidth: 64, pageHeight: 48 });
  assertExactShelfPacking(infos, padding);

  const pageIndex = infos[7].pageIndex;
  const pageBefore = atlas.getPages()[pageIndex];
  const before = {
    size: atlas.size,
    pageCount: atlas.pageCount,
    glyphCount: pageBefore.glyphCount,
    shelf: { ...pageBefore.shelf },
    data: Uint8Array.from(pageBefore.data),
  };
  const again = atlas.addGlyph({ key: 's7', width: 50, height: 40 });
  assert.ok(again);
  assert.equal(again.pageIndex, infos[7].pageIndex);
  assert.equal(again.x, infos[7].x);
  assert.equal(again.y, infos[7].y);
  assert.equal(again.width, widths[7 % widths.length], 'cache keeps original glyph width');
  assert.equal(again.height, heights[(7 * 3) % heights.length], 'cache keeps original glyph height');
  assert.equal(again.u0, infos[7].u0);
  assert.equal(again.u1, infos[7].u1);
  assert.equal(atlas.size, before.size);
  assert.equal(atlas.pageCount, before.pageCount);
  assert.equal(pageBefore.glyphCount, before.glyphCount);
  assert.deepEqual({ ...pageBefore.shelf }, before.shelf);
  assert.deepEqual(pageBefore.data, before.data);
});

test('atlas-full under fail policy returns null with structured error, preserves live rects/pixels, and still fills remaining shelf space', () => {
  const padding = 2;
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding, maxPages: 2, overflowPolicy: 'fail' });
  const big = [];
  for (let i = 0; i < 2; i += 1) {
    const info = atlas.addGlyph({
      key: `big${i}`,
      codePoint: 0x41 + i,
      width: 15,
      height: 15,
      data: new Uint8Array(225).fill(10 + i),
    });
    assert.ok(info);
    big.push(info);
  }
  assert.equal(atlas.pageCount, 2);
  assert.equal(big[0].pageIndex, 0);
  assert.equal(big[1].pageIndex, 1);
  const pagesBefore = atlas.getPages();
  const dataBefore = pagesBefore.map((p) => Uint8Array.from(p.data));
  const shelvesBefore = pagesBefore.map((p) => ({ ...p.shelf }));
  const countsBefore = pagesBefore.map((p) => p.glyphCount);

  const overflow = atlas.addGlyph({
    key: 'overflow',
    codePoint: 0x43,
    width: 15,
    height: 15,
    data: new Uint8Array(225).fill(99),
  });
  assert.equal(overflow, null);
  assert.equal(atlas.lastError.ok, false);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.MAX_PAGES);
  assert.equal(atlas.hasGlyph('overflow'), false);
  assert.equal(atlas.getGlyph('overflow'), null);
  assert.equal(atlas.pageCount, 2);
  assert.equal(atlas.size, 2);
  for (let i = 0; i < pagesBefore.length; i += 1) {
    assert.equal(atlas.getPages()[i], pagesBefore[i], 'page object stays the same on failed insert');
    assert.deepEqual(atlas.getPages()[i].data, dataBefore[i], 'pixel buffer untouched on failed insert');
    assert.deepEqual({ ...atlas.getPages()[i].shelf }, shelvesBefore[i], 'shelf cursor untouched on failed insert');
    assert.equal(atlas.getPages()[i].glyphCount, countsBefore[i]);
  }
  const live = big.map((g) => atlas.getGlyph(g.key));
  for (let i = 0; i < big.length; i += 1) {
    assert.equal(live[i].pageIndex, big[i].pageIndex);
    assert.equal(live[i].x, big[i].x);
    assert.equal(live[i].y, big[i].y);
    assert.equal(live[i].u0, big[i].u0);
    assert.equal(live[i].u1, big[i].u1);
  }

  const small = atlas.addGlyph({ key: 'small', codePoint: 0x44, width: 5, height: 5, data: new Uint8Array(25).fill(77) });
  assert.ok(small, 'residual shelf space stays allocatable after a max-pages failure');
  assert.equal(small.pageIndex, 1, 'newest page fills its remaining shelf first');
  assert.equal(small.x, 19);
  assert.equal(small.y, 2);
  assert.ok(atlas.hasGlyph('big0'));
  assert.ok(atlas.hasGlyph('big1'));
  assertPackedInvariants(atlas, [...live, small], { padding });

  const big0Again = atlas.addGlyph({ key: 'big0', width: 15, height: 15 });
  assert.ok(big0Again);
  assert.equal(big0Again.x, big[0].x);
  assert.equal(big0Again.y, big[0].y);
  assert.equal(atlas.size, 3);
  assert.equal(atlas.pageCount, 2);

  const huge = atlas.addGlyph({ key: 'huge', width: 30, height: 30 });
  assert.equal(huge, null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.GLYPH_TOO_LARGE);
  assert.equal(atlas.size, 3);
  assert.equal(atlas.pageCount, 2);
});

test('atlas-full under evict-lru clears the victim page cleanly and keeps live UVs non-overlapping across repeated evictions', () => {
  const padding = 2;
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding, maxPages: 2, overflowPolicy: 'evict-lru' });
  const added = new Map();
  const add = (key, cp, fill, w = 10, h = 10) => {
    const info = atlas.addGlyph({
      key,
      codePoint: cp,
      width: w,
      height: h,
      data: new Uint8Array(w * h).fill(fill),
    });
    assert.ok(info, `${key} placed`);
    added.set(key, info);
    return info;
  };
  for (let i = 0; i < 4; i += 1) add(`a${i}`, 0x61 + i, 1 + i);
  for (let i = 0; i < 4; i += 1) add(`b${i}`, 0x71 + i, 11 + i);
  assert.equal(atlas.pageCount, 2);
  const page0 = ['a0', 'a1', 'a2', 'a3'].map((k) => added.get(k));
  const page1 = ['b0', 'b1', 'b2', 'b3'].map((k) => added.get(k));
  assert.ok(page0.every((g) => g.pageIndex === 0));
  assert.ok(page1.every((g) => g.pageIndex === 1));

  for (const k of ['a0', 'a1', 'a2', 'a3']) atlas.getGlyph(k);
  const fresh = add('fresh', 0x7a, 99);
  assert.equal(atlas.pageCount, 2);
  assert.equal(fresh.pageIndex, 1, 'LRU victim page is reused');
  assert.equal(fresh.x, 2);
  assert.equal(fresh.y, 2);
  for (const k of ['b0', 'b1', 'b2', 'b3']) {
    assert.equal(atlas.getGlyph(k), null, `evicted key ${k} has no dangling record`);
    assert.equal(atlas.hasGlyph(k), false);
  }
  for (let i = 0; i < 4; i += 1) {
    const survivor = atlas.getGlyph(`a${i}`);
    assert.ok(survivor, `survivor a${i} stays cached`);
    assert.equal(survivor.pageIndex, 0);
    assert.equal(survivor.x, page0[i].x);
    assert.equal(survivor.y, page0[i].y);
    assert.equal(survivor.u0, page0[i].u0);
    assert.equal(survivor.u1, page0[i].u1);
  }
  const victimPage = atlas.getPages()[1];
  assert.equal(victimPage.data[2 * 32 + 2], 99, 'fresh glyph pixel written at its new rect');
  assert.equal(victimPage.data[2 * 32 + 14], 0, 'old neighbour cell cleared');
  assert.equal(victimPage.data[14 * 32 + 2], 0, 'old second-shelf cell cleared');
  assert.equal(victimPage.data[14 * 32 + 14], 0, 'old bottom-right cell cleared');

  const readded = add('b0', 0x71, 11);
  assert.equal(readded.pageIndex, 1);
  assert.equal(readded.x, 14);
  assert.equal(readded.y, 2);
  assert.equal(readded.width, 10);
  assert.equal(readded.height, 10);
  assert.ok(readded.u1 > readded.u0 && readded.v1 > readded.v0);

  const allKeys = ['a0', 'a1', 'a2', 'a3', 'b0', 'b1', 'b2', 'b3', 'fresh'];
  let evictionsObserved = 0;
  for (let i = 0; i < 12; i += 1) {
    const key = `cycle-${i}`;
    const info = add(key, 0x100 + i, 40 + i);
    allKeys.push(key);
    assert.equal(info.width, 10);
    assert.equal(info.height, 10);
    assert.equal(atlas.pageCount, 2, 'page count capped at maxPages');
    const live = [];
    for (const k of allKeys) {
      const g = atlas.getGlyph(k);
      if (g) live.push(g);
    }
    if (!live.some((g) => g.key === 'a0')) evictionsObserved += 1;
    assertPackedInvariants(atlas, live, { padding });
    assert.ok(live.some((g) => g.key === key), `${key} is live after insertion`);
    assert.ok(atlas.size <= 8, `two 32x32 pages hold at most eight 10px glyphs (got ${atlas.size})`);
  }
  assert.ok(evictionsObserved > 0, 'overflow loop exercised page eviction');
});

test('repeated allocation of the same key is a cache hit that never duplicates atlas space across addGlyph, ensureGlyph and addGlyphFromPlatform', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2, overflowPolicy: 'fail' });
  const first = atlas.addGlyph({ key: 'k1', codePoint: 107, width: 20, height: 16, data: new Uint8Array(320).fill(5) });
  assert.ok(first);
  const page0 = atlas.getPages()[0];
  const dataCopy = Uint8Array.from(page0.data);
  const shelf0 = { ...page0.shelf };
  const repeat = atlas.addGlyph({ key: 'k1', codePoint: 107, width: 30, height: 30 });
  assert.equal(repeat.x, first.x);
  assert.equal(repeat.y, first.y);
  assert.equal(repeat.u0, first.u0);
  assert.equal(repeat.u1, first.u1);
  assert.equal(repeat.width, 20, 'cached record keeps original width');
  assert.equal(repeat.height, 16, 'cached record keeps original height');
  assert.equal(atlas.size, 1);
  assert.equal(atlas.pageCount, 1);
  assert.equal(page0.glyphCount, 1);
  assert.deepEqual({ ...page0.shelf }, shelf0, 'cache hit leaves shelf cursor untouched');
  assert.deepEqual(page0.data, dataCopy, 'cache hit leaves pixel buffer untouched');

  let factoryCalls = 0;
  const factory = () => {
    factoryCalls += 1;
    return { width: 12, height: 12, data: new Uint8Array(144).fill(9) };
  };
  const ensured = atlas.ensureGlyph('k2', factory);
  assert.ok(ensured);
  assert.equal(factoryCalls, 1);
  const shelfAfterEnsure = { ...page0.shelf };
  const ensuredAgain = atlas.ensureGlyph('k2', factory);
  assert.equal(factoryCalls, 1, 'ensureGlyph cache hit does not call the factory');
  assert.equal(ensuredAgain.x, ensured.x);
  assert.equal(ensuredAgain.y, ensured.y);
  assert.equal(ensuredAgain.u1, ensured.u1);
  let throwingFactoryCalls = 0;
  const cachedByKey = atlas.ensureGlyph('k1', () => {
    throwingFactoryCalls += 1;
    throw new Error('must not be called on cache hit');
  });
  assert.equal(cachedByKey.x, first.x);
  assert.equal(cachedByKey.y, first.y);
  assert.equal(throwingFactoryCalls, 0);
  assert.deepEqual({ ...page0.shelf }, shelfAfterEnsure, 'repeated allocation leaves shelf cursor untouched');

  let rasterCalls = 0;
  const source = { tag: 'raster-1' };
  const rasterizer = () => {
    rasterCalls += 1;
    return { width: 14, height: 14, bearingX: 2, baselineY: 12, advancePx: 14, source };
  };
  const font = { family: 'PackTest', weight: 400, style: 'normal', sizePx: 16 };
  const platformFirst = atlas.addGlyphFromPlatform(rasterizer, 0x41, font);
  assert.ok(platformFirst);
  assert.equal(rasterCalls, 1);
  assert.equal(platformFirst.key, 'PackTest|400|normal|16|65');
  assert.equal(atlas.getSource('PackTest|400|normal|16|65'), source);
  const platformPage = atlas.getPages()[platformFirst.pageIndex];
  const shelfBefore = { ...platformPage.shelf };
  const sizeBefore = atlas.size;
  const platformAgain = atlas.addGlyphFromPlatform(rasterizer, 0x41, font);
  assert.equal(rasterCalls, 1, 'platform cache hit never re-rasterizes');
  assert.equal(platformAgain.pageIndex, platformFirst.pageIndex);
  assert.equal(platformAgain.x, platformFirst.x);
  assert.equal(platformAgain.y, platformFirst.y);
  assert.equal(platformAgain.u0, platformFirst.u0);
  assert.equal(platformAgain.u1, platformFirst.u1);
  assert.equal(atlas.size, sizeBefore);
  assert.deepEqual({ ...platformPage.shelf }, shelfBefore);
});

test('caching an existing canonical glyph through a new platform alias preserves its source and never duplicates space', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  let firstCalls = 0;
  const firstSource = { tag: 'first-raster-source' };
  const first = atlas.addGlyphFromPlatform(() => {
    firstCalls += 1;
    return { width: 12, height: 12, bearingX: 2, baselineY: 10, advancePx: 12, key: 'packed|65', source: firstSource };
  }, 65, { family: 'aliasfam', weight: 400, style: 'normal', sizePx: 16 });
  assert.ok(first);
  assert.equal(first.key, 'packed|65');
  assert.equal(firstCalls, 1);
  assert.equal(atlas.getSource('packed|65'), firstSource);
  assert.equal(atlas.pageCount, 1);
  const page0 = atlas.getPages()[0];
  const shelfBefore = { ...page0.shelf };
  const sizeBefore = atlas.size;

  let secondCalls = 0;
  const second = atlas.addGlyphFromPlatform(() => {
    secondCalls += 1;
    return { width: 12, height: 12, bearingX: 2, baselineY: 10, advancePx: 12, key: 'packed|65' };
  }, 65, { family: 'aliasfam', weight: 700, style: 'normal', sizePx: 16 });
  assert.ok(second);
  assert.equal(second.key, 'packed|65');
  assert.equal(second.x, first.x);
  assert.equal(second.y, first.y);
  assert.equal(second.u0, first.u0);
  assert.equal(second.u1, first.u1);
  assert.equal(secondCalls, 1);
  assert.equal(atlas.getSource('packed|65'), firstSource, 'cached glyph source is not clobbered by a later alias raster');
  assert.equal(atlas.size, sizeBefore, 'alias cache hit adds no glyph or shelf space');
  assert.equal(atlas.pageCount, 1);
  assert.deepEqual({ ...page0.shelf }, shelfBefore);

  const viaAlias = atlas.getGlyph('aliasfam|700|normal|16|65');
  assert.ok(viaAlias);
  assert.equal(viaAlias.x, first.x);
  assert.equal(viaAlias.y, first.y);
  const third = atlas.addGlyphFromPlatform(() => {
    secondCalls += 1;
    return { width: 12, height: 12, key: 'packed|65' };
  }, 65, { family: 'aliasfam', weight: 700, style: 'normal', sizePx: 16 });
  assert.equal(third.x, first.x);
  assert.equal(third.y, first.y);
  assert.equal(secondCalls, 1, 'subsequent alias lookup uses the cache without rasterizing');
});

test('stateful descriptor and raster getters cannot desynchronize packed slots from recorded rects, UV bounds or keys', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4 });
  let widthReads = 0;
  let heightReads = 0;
  const stateful = { key: 'stateful' };
  Object.defineProperty(stateful, 'width', {
    enumerable: true,
    get() {
      widthReads += 1;
      return widthReads === 1 ? 10 : 200;
    },
  });
  Object.defineProperty(stateful, 'height', {
    enumerable: true,
    get() {
      heightReads += 1;
      return heightReads === 1 ? 8 : 300;
    },
  });
  const firstResult = atlas.addGlyph(stateful);
  assert.ok(firstResult);
  assert.equal(widthReads, 1, 'width read exactly once for packing and recording');
  assert.equal(heightReads, 1, 'height read exactly once for packing and recording');
  assert.equal(firstResult.width, 10);
  assert.equal(firstResult.height, 8);
  assert.equal(firstResult.x, 2);
  assert.equal(firstResult.y, 2);
  assert.ok(firstResult.u1 < 1 && firstResult.v1 < 1, 'UV stays inside [0,1]');
  const neighbour = atlas.addGlyph({ key: 'neighbour', width: 10, height: 8 });
  assert.ok(neighbour);
  assert.equal(neighbour.x, 14);
  assert.equal(neighbour.y, 2);
  assertPackedInvariants(atlas, [firstResult, neighbour], { padding: 2 });

  let keyReads = 0;
  const statefulKey = { width: 8, height: 8 };
  Object.defineProperty(statefulKey, 'key', {
    enumerable: true,
    get() {
      keyReads += 1;
      return keyReads === 1 ? 'stable-key' : 'mutated-key';
    },
  });
  const keyResult = atlas.addGlyph(statefulKey);
  assert.ok(keyResult);
  assert.equal(keyReads, 1);
  assert.equal(keyResult.key, 'stable-key');
  assert.equal(atlas.hasGlyph('stable-key'), true);
  assert.equal(atlas.hasGlyph('mutated-key'), false);
  assert.equal(atlas.getGlyph('stable-key').x, keyResult.x);

  let zeroWidthReads = 0;
  const statefulZero = { key: 'zero-stateful', height: 5 };
  Object.defineProperty(statefulZero, 'width', {
    enumerable: true,
    get() {
      zeroWidthReads += 1;
      return zeroWidthReads === 1 ? 0 : 90;
    },
  });
  const zeroResult = atlas.addGlyph(statefulZero);
  assert.ok(zeroResult);
  assert.equal(zeroWidthReads, 1);
  assert.equal(zeroResult.width, 0);
  assert.equal(zeroResult.height, 5);
  assert.equal(zeroResult.x, 0);
  assert.equal(zeroResult.y, 0);
  assert.equal(zeroResult.u0, 0);
  assert.equal(zeroResult.u1, 0);
  assert.ok(zeroResult.v1 <= 1);

  let rasterWidthReads = 0;
  let rasterHeightReads = 0;
  const statefulRaster = { bearingX: 2, baselineY: 8, advancePx: 10 };
  Object.defineProperty(statefulRaster, 'width', {
    enumerable: true,
    get() {
      rasterWidthReads += 1;
      return rasterWidthReads === 1 ? 10 : 999;
    },
  });
  Object.defineProperty(statefulRaster, 'height', {
    enumerable: true,
    get() {
      rasterHeightReads += 1;
      return rasterHeightReads === 1 ? 6 : 999;
    },
  });
  const platformResult = atlas.addGlyphFromPlatform(
    () => statefulRaster,
    0x42,
    { family: 'Stateful', weight: 400, style: 'normal', sizePx: 16 },
  );
  assert.ok(platformResult);
  assert.equal(rasterWidthReads, 1, 'raster width read once');
  assert.equal(rasterHeightReads, 1, 'raster height read once');
  assert.equal(platformResult.width, 10);
  assert.equal(platformResult.height, 6);
  assert.ok(platformResult.x + platformResult.width <= 64 - 2);
  assert.ok(platformResult.y + platformResult.height <= 64 - 2);
  assert.ok(platformResult.u1 <= 1 && platformResult.v1 <= 1);
  const live = [
    atlas.getGlyph('stateful'),
    atlas.getGlyph('neighbour'),
    atlas.getGlyph('stable-key'),
    atlas.getGlyph('zero-stateful'),
    atlas.getGlyph(platformResult.key),
  ];
  assertPackedInvariants(atlas, live, { padding: 2 });
});

test('zero-size glyphs are recorded on a dynamic page instead of a preset page when one exists', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 2, maxPages: 3, overflowPolicy: 'fail' });
  const presetA = atlas.loadPresetPage({
    width: 32,
    height: 32,
    source: { tag: 'preset-a' },
    glyphs: [{ key: 'preA', x: 4, y: 4, width: 12, height: 12, codePoint: 0x41 }],
  });
  assert.ok(presetA);
  assert.equal(presetA.pageIndex, 0);
  const dynamic = atlas.addGlyph({
    key: 'dyn',
    codePoint: 0x42,
    width: 10,
    height: 10,
    data: new Uint8Array(100).fill(3),
  });
  assert.ok(dynamic);
  assert.equal(dynamic.pageIndex, 1, 'dynamic glyph opens a non-preset page');
  const presetB = atlas.loadPresetPage({
    width: 32,
    height: 32,
    source: { tag: 'preset-b' },
    glyphs: [{ key: 'preB', x: 4, y: 4, width: 12, height: 12, codePoint: 0x43 }],
  });
  assert.ok(presetB);
  assert.equal(presetB.pageIndex, 2);
  assert.equal(atlas.pageCount, 3);

  const space = atlas.addGlyph({ key: 'space', codePoint: 0x20, width: 0, height: 0, advancePx: 4 });
  assert.ok(space);
  assert.equal(space.pageIndex, 1, 'zero-size glyph prefers the dynamic page over the trailing preset page');
  assert.equal(space.x, 0);
  assert.equal(space.y, 0);
  assert.equal(space.width, 0);
  assert.equal(space.height, 0);
  const thin = atlas.addGlyph({ key: 'thin', codePoint: 0x200b, width: 0, height: 5, advancePx: 0 });
  assert.ok(thin);
  assert.equal(thin.pageIndex, 1);
  assert.equal(thin.x, 0);
  assert.equal(thin.y, 0);
  assert.equal(thin.width, 0);
  assert.equal(thin.height, 5);

  const pages = atlas.getPages();
  assert.equal(pages[0].glyphCount, 1, 'preset page A untouched by zero-size dynamic glyphs');
  assert.equal(pages[2].glyphCount, 1, 'preset page B untouched by zero-size dynamic glyphs');
  assert.equal(pages[1].glyphCount, 3, 'dynamic page owns dyn + space + thin');
  assert.equal(pages.reduce((sum, p) => sum + p.glyphCount, 0), atlas.size);
  assertPackedInvariants(atlas, [atlas.getGlyph('dyn'), space, thin], { padding: 2 });
  assert.equal(atlas.getGlyph('preA').x, 4);
  assert.equal(atlas.getGlyph('preB').x, 4);

  const presetOnly = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  presetOnly.loadPresetPage({
    width: 16,
    height: 16,
    glyphs: [{ key: 'onlyPre', x: 1, y: 1, width: 10, height: 10, codePoint: 0x50 }],
  });
  const blocked = presetOnly.addGlyph({ key: 'blocked', width: 10, height: 10 });
  assert.equal(blocked, null);
  assert.equal(presetOnly.lastError.code, ATLAS_ADD_ERROR.MAX_PAGES, 'preset page is never evicted under evict-lru');
  const spaceOnPresetOnly = presetOnly.addGlyph({ key: 'space-only', width: 0, height: 0, advancePx: 3 });
  assert.ok(spaceOnPresetOnly);
  assert.equal(spaceOnPresetOnly.pageIndex, 0);
  assert.equal(spaceOnPresetOnly.width, 0);
  assert.equal(spaceOnPresetOnly.height, 0);
  assert.equal(presetOnly.getGlyph('onlyPre').x, 1);
  assert.equal(presetOnly.getGlyph('onlyPre').y, 1);
});

test('packed glyph UVs round-trip through emitGlyphQuads unchanged and follow the page pixel convention', () => {
  const padding = 2;
  const atlas = createGlyphAtlas({ maxWidth: 40, maxHeight: 28, padding, maxPages: 4, overflowPolicy: 'fail' });
  const infos = [];
  for (let i = 0; i < 8; i += 1) {
    const info = atlas.addGlyph({
      key: `q${i}`,
      codePoint: 0x61 + i,
      width: 14,
      height: 10,
      bearingX: 1,
      baselineY: 8,
      advancePx: 15,
    });
    assert.ok(info);
    infos.push(info);
  }
  assert.ok(atlas.pageCount >= 2, 'fixture spans multiple texture pages');
  assertPackedInvariants(atlas, infos, { padding, pageWidth: 40, pageHeight: 28 });

  const lines = [{
    baselineY: 20,
    glyphs: infos.map((_g, i) => ({ codePoint: 0x61 + i, x: 10 + i * 15 })),
  }];
  const quads = emitGlyphQuads({ lines, atlas, originX: 5, originY: 3 });
  assert.equal(quads.length, infos.length);
  const pages = atlas.getPages();
  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i];
    const quad = quads[i];
    const page = pages[info.pageIndex];
    assert.equal(quad.u0, info.u0);
    assert.equal(quad.v0, info.v0);
    assert.equal(quad.u1, info.u1);
    assert.equal(quad.v1, info.v1);
    assert.equal(quad.w, info.width);
    assert.equal(quad.h, info.height);
    assert.equal(quad.pageIndex, info.pageIndex);
    assert.equal(quad.key, info.key);
    assert.equal(quad.u0, info.x / page.width);
    assert.equal(quad.v0, info.y / page.height);
    assert.equal(quad.u1, (info.x + info.width) / page.width);
    assert.equal(quad.v1, (info.y + info.height) / page.height);
    assert.ok(quad.u0 >= 0 && quad.u1 <= 1 && quad.v0 >= 0 && quad.v1 <= 1);
    assert.ok(quad.u1 > quad.u0 && quad.v1 > quad.v0);
    assert.equal(quad.x, 5 + 10 + i * 15 + info.penOffsetX);
    assert.equal(quad.y, 3 + 20 - info.baselineY);
  }
});

test('Rust fs_atlas_plan planGlyphAtlas rects satisfy the same non-overlap, bounds and padding invariants', () => {
  const pageWidth = 96;
  const pageHeight = 80;
  const padding = 2;
  const gap = 3;
  const maxPages = 12;
  const rng = makeRng(0x1153aa11);
  const sizes = [];
  for (let i = 0; i < 180; i += 1) {
    const w = 2 + Math.floor(rng() * 30);
    const h = 2 + Math.floor(rng() * 24);
    sizes.push([w, h]);
  }
  sizes.push([pageWidth + 5, 10], [10, pageHeight + 5]);
  const request = { pageWidth, pageHeight, padding, gap, maxPages, glyphs: sizes };
  const instance = new WebAssembly.Instance(CORE_MODULE, {});
  const plan = planGlyphAtlas(request, { exports: instance.exports });
  assert.equal(plan.backend, GLYPH_ATLAS_PLAN_BACKEND.KERNEL);
  assert.equal(plan.ok, true);
  assert.equal(plan.placedCount + plan.failedCount, sizes.length);
  assert.ok(plan.pageCount <= maxPages);
  assert.equal(plan.pages.length, plan.pageCount);

  const rects = [];
  for (let i = 0; i < sizes.length; i += 1) {
    const [width, height] = sizes[i];
    const g = plan.glyphs[i];
    if (!g.placed) {
      assert.equal(g.status === 1 || g.status === 2, true, `failed glyph ${i} has a typed status`);
      continue;
    }
    assert.ok(Number.isInteger(g.pageIndex) && g.pageIndex >= 0 && g.pageIndex < plan.pageCount);
    assert.ok(g.x >= padding && g.y >= padding, `glyph ${i} respects origin padding`);
    assert.ok(g.x + width <= pageWidth - padding, `glyph ${i} respects right padding`);
    assert.ok(g.y + height <= pageHeight - padding, `glyph ${i} respects bottom padding`);
    rects.push({ key: `p${i}`, pageIndex: g.pageIndex, x: g.x, y: g.y, width, height, preset: false });
  }
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      if (a.pageIndex !== b.pageIndex) continue;
      assert.equal(rectsOverlap(a, b), false, `${a.key} and ${b.key} overlap on page ${a.pageIndex}`);
      const separated = a.x + a.width + gap <= b.x
        || b.x + b.width + gap <= a.x
        || a.y + a.height + gap <= b.y
        || b.y + b.height + gap <= a.y;
      assert.ok(separated, `${a.key} and ${b.key} violate gap ${gap}`);
    }
  }

  assert.throws(
    () => planGlyphAtlas(request, { kernel: null }),
    (error) => error instanceof FontCoreAdapterError && error.code === FONT_CORE_ERROR.ATLAS_PLAN_UNAVAILABLE,
  );
});
