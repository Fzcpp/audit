// M395 RES-1: Rust atlas-plan shelf packing vs the canonical JS oracles.
//
// The JS implementations stay the production default and the parity oracle:
//   - `createGlyphAtlas` + `addGlyph` (src/air-font/glyph-atlas.mjs) for the
//     multi-page fresh-atlas loop (`ensureSpaceFor` reverse page scan,
//     `fitsBlankPage` glyph-too-large split, `max-pages`, zero-size glyphs);
//   - `createGlyphPageSurface` (src/air-texture/atlas-dirty.mjs) for the
//     single-page `alloc` sequence with arbitrary `gap`.
//
// The Rust planner is the additive `atlas-plan` slice of the unified core
// (`crates/audit-core/dist-v5/audit_core.wasm`; the standalone font-shaper
// dist-atlas-plan artifact is retired).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAtlasPlanKernel } from '../../src/air-texture/atlas-plan-kernel.mjs';
import { createGlyphPageSurface } from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const CORE_BYTES = new Uint8Array(readFileSync(CORE_WASM_URL));
const KERNEL = createAtlasPlanKernel(new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {}));

const STATUS_BY_ATLAS_ERROR = Object.freeze({
  'glyph-too-large': 1,
  'max-pages': 2,
});

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function randomSizes(rng, pageWidth, pageHeight, count) {
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const roll = rng();
    if (roll < 0.06) {
      // Zero-size glyphs: (0, 0), (0, h) and (w, 0) variants.
      const pick = Math.floor(rng() * 3);
      const w = pick === 0 ? 0 : 1 + Math.floor(rng() * 8);
      const h = pick === 1 ? 0 : 1 + Math.floor(rng() * 8);
      sizes.push([pick === 2 ? 0 : w, pick === 2 ? h : 0]);
    } else if (roll < 0.16) {
      // Oversized / edge-of-page glyphs.
      const w = Math.max(1, Math.floor(pageWidth * (0.55 + rng() * 0.55)));
      const h = Math.max(1, Math.floor(pageHeight * (0.55 + rng() * 0.55)));
      sizes.push([w, h]);
    } else if (roll < 0.24) {
      // Full-width shelf-breaker.
      sizes.push([Math.max(1, pageWidth - 2), 1 + Math.floor(rng() * 5)]);
    } else {
      sizes.push([
        1 + Math.floor(rng() * Math.max(1, Math.floor(pageWidth * 0.45))),
        1 + Math.floor(rng() * Math.max(1, Math.floor(pageHeight * 0.45))),
      ]);
    }
  }
  return sizes;
}

function runJsAtlasOracle({ pageWidth, pageHeight, padding, maxPages }, sizes) {
  const atlas = createGlyphAtlas({
    maxWidth: pageWidth,
    maxHeight: pageHeight,
    padding,
    format: 'r8',
    maxPages,
    overflowPolicy: 'fail',
  });
  const glyphs = [];
  for (let i = 0; i < sizes.length; i += 1) {
    const [width, height] = sizes[i];
    const info = atlas.addGlyph({ key: `g${i}`, width, height });
    if (info) {
      glyphs.push({ pageIndex: info.pageIndex, x: info.x, y: info.y, status: 0 });
    } else {
      const code = atlas.lastError && atlas.lastError.code;
      assert.ok(
        code === 'glyph-too-large' || code === 'max-pages',
        `step ${i} (${width}x${height}): unexpected atlas error ${code}`,
      );
      glyphs.push({ pageIndex: 0, x: 0, y: 0, status: STATUS_BY_ATLAS_ERROR[code] });
    }
  }
  const pages = atlas.getPages().map((page) => ({
    cursorX: page.shelf.cursorX,
    cursorY: page.shelf.cursorY,
    shelfHeight: page.shelf.shelfHeight,
  }));
  return { glyphs, pages, pageCount: atlas.pageCount };
}

function assertPlanMatchesOracle(result, oracle, label) {
  assert.equal(result.pageCount, oracle.pageCount, `${label}: pageCount`);
  assert.equal(result.placedCount, oracle.glyphs.filter((g) => g.status === 0).length, `${label}: placedCount`);
  assert.equal(result.failedCount, oracle.glyphs.filter((g) => g.status !== 0).length, `${label}: failedCount`);
  assert.equal(result.glyphs.length, oracle.glyphs.length, `${label}: glyph count`);
  for (let i = 0; i < oracle.glyphs.length; i += 1) {
    const want = oracle.glyphs[i];
    const got = result.glyphs[i];
    assert.equal(got.status, want.status, `${label}: glyph ${i} status`);
    assert.equal(got.placed, want.status === 0, `${label}: glyph ${i} placed flag`);
    if (want.status === 0) {
      assert.equal(got.pageIndex, want.pageIndex, `${label}: glyph ${i} pageIndex`);
      assert.equal(got.x, want.x, `${label}: glyph ${i} x`);
      assert.equal(got.y, want.y, `${label}: glyph ${i} y`);
    }
  }
  assert.deepEqual(result.pages, oracle.pages, `${label}: final page shelf states`);
}

test('atlas-plan kernel matches createGlyphAtlas addGlyph over randomized multi-page sequences', () => {
  const configs = [
    { pageWidth: 32, pageHeight: 32, padding: 1, maxPages: 1, seed: 0x3951 },
    { pageWidth: 64, pageHeight: 48, padding: 2, maxPages: 3, seed: 0x3952 },
    { pageWidth: 40, pageHeight: 40, padding: 3, maxPages: 2, seed: 0x3953 },
    { pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 4, seed: 0x3954 },
    { pageWidth: 128, pageHeight: 64, padding: 2, maxPages: 2, seed: 0x3955 },
    { pageWidth: 24, pageHeight: 20, padding: 0, maxPages: 3, seed: 0x3956 },
  ];
  for (const config of configs) {
    const rng = makeRng(config.seed);
    const sizes = randomSizes(rng, config.pageWidth, config.pageHeight, 220);
    const oracle = runJsAtlasOracle(config, sizes);
    const result = KERNEL.plan({
      pageWidth: config.pageWidth,
      pageHeight: config.pageHeight,
      padding: config.padding,
      gap: config.padding,
      maxPages: config.maxPages,
      glyphs: sizes,
    });
    assertPlanMatchesOracle(result, oracle, `seed 0x${config.seed.toString(16)}`);
    assert.ok(result.placedCount > 0, 'fixture placed glyphs');
    assert.ok(result.failedCount > 0, 'fixture exercised overflow/oversize failures');
  }
});

test('atlas-plan kernel single-page shelf alloc matches createGlyphPageSurface with arbitrary gap', () => {
  const cases = [
    { width: 64, height: 48, padding: 2, gap: 0, seed: 0x3961 },
    { width: 48, height: 32, padding: 1, gap: 3, seed: 0x3962 },
    { width: 32, height: 32, padding: 4, gap: 2, seed: 0x3963 },
  ];
  for (const spec of cases) {
    const rng = makeRng(spec.seed);
    const sizes = [];
    for (let i = 0; i < 180; i += 1) {
      sizes.push([
        1 + Math.floor(rng() * Math.floor(spec.width * 0.5)),
        1 + Math.floor(rng() * Math.floor(spec.height * 0.5)),
      ]);
    }
    const surface = createGlyphPageSurface({
      width: spec.width,
      height: spec.height,
      format: 'r8',
      padding: spec.padding,
      gap: spec.gap,
    });
    const oracleGlyphs = [];
    for (const [width, height] of sizes) {
      const spot = surface.alloc(width, height);
      oracleGlyphs.push(spot ? { pageIndex: 0, x: spot.x, y: spot.y, status: 0 } : { pageIndex: 0, x: 0, y: 0, status: 2 });
    }
    const result = KERNEL.plan({
      pageWidth: spec.width,
      pageHeight: spec.height,
      padding: spec.padding,
      gap: spec.gap,
      maxPages: 1,
      glyphs: sizes,
    });
    assertPlanMatchesOracle(
      result,
      {
        glyphs: oracleGlyphs,
        pages: [{ cursorX: surface.shelf.cursorX, cursorY: surface.shelf.cursorY, shelfHeight: surface.shelf.shelfHeight }],
        pageCount: 1,
      },
      `single-page ${spec.width}x${spec.height} pad ${spec.padding} gap ${spec.gap}`,
    );
  }
});

test('atlas-plan kernel edge cases match the JS oracle (exact fit, zero-size, oversized padding, empty)', () => {
  // Exact-fit glyph + shelf-breaker failure on a 1-page atlas.
  const exact = { pageWidth: 16, pageHeight: 16, padding: 1, maxPages: 1 };
  const exactSizes = [[14, 14], [14, 1], [1, 1]];
  assertPlanMatchesOracle(
    KERNEL.plan({ ...exact, gap: 1, glyphs: exactSizes }),
    runJsAtlasOracle(exact, exactSizes),
    'exact-fit',
  );

  // Zero-size glyphs: first creates the page at (0,0), later ones stay on the
  // last page and never consume shelf space.
  const zeroSizes = [[0, 0], [4, 4], [0, 7], [7, 0], [0, 0]];
  assertPlanMatchesOracle(
    KERNEL.plan({ ...exact, gap: 1, glyphs: zeroSizes }),
    runJsAtlasOracle(exact, zeroSizes),
    'zero-size',
  );

  // Padding larger than the page: every positive glyph is glyph-too-large and
  // a zero-size glyph still opens the first page at (0, 0).
  const tight = { pageWidth: 8, pageHeight: 8, padding: 5, maxPages: 2 };
  const tightSizes = [[1, 1], [0, 0], [2, 2]];
  assertPlanMatchesOracle(
    KERNEL.plan({ ...tight, gap: 5, glyphs: tightSizes }),
    runJsAtlasOracle(tight, tightSizes),
    'oversized padding',
  );

  // Empty request plans zero pages / zero glyphs (JS atlas has no pages yet).
  const empty = KERNEL.plan({ ...exact, gap: 1, glyphs: [] });
  assert.deepEqual(empty, { ok: true, pageCount: 0, placedCount: 0, failedCount: 0, glyphs: [], pages: [] });
  const emptyAtlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 1, overflowPolicy: 'fail' });
  assert.equal(emptyAtlas.pageCount, 0);

  // maxPages 0 is rejected by both sides.
  assert.throws(
    () => KERNEL.plan({ pageWidth: 16, pageHeight: 16, padding: 1, gap: 1, maxPages: 0, glyphs: [[1, 1]] }),
    (error) => error && error.code === 'ATLAS_PLAN_INVALID_ARGUMENT',
  );
  assert.throws(() => createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 0, overflowPolicy: 'fail' }));
});

test('atlas-plan kernel reverse page scan reuses earlier shelf space before opening a page', () => {
  // Page 24x24, padding 1, gap 1, maxPages 2. The 20x16 glyph fills page 0's
  // shelf; a 20x12 glyph opens page 1; a small 2x2 glyph must land on page 1
  // (last page first), then a 20x1 glyph wraps onto page 1's second shelf.
  const sizes = [[20, 16], [20, 12], [2, 2], [20, 1], [1, 1]];
  const config = { pageWidth: 24, pageHeight: 24, padding: 1, maxPages: 2 };
  const oracle = runJsAtlasOracle(config, sizes);
  const result = KERNEL.plan({ ...config, gap: 1, glyphs: sizes });
  assertPlanMatchesOracle(result, oracle, 'reverse scan');
  assert.equal(result.placedCount, sizes.length);
  assert.deepEqual(result.glyphs.map((g) => [g.pageIndex, g.x, g.y]), [
    [0, 1, 1],
    [1, 1, 1],
    [1, 1, 14],
    [1, 1, 17],
    [1, 22, 17],
  ]);
});
