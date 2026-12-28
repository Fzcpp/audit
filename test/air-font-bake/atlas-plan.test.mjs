import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ATLAS_PLAN_ERROR,
  ATLAS_PLAN_SCHEMA,
  AtlasPlanError,
  PHASE_COUNT,
  buildRasterRequests,
  createAtlasFromManifest,
  indexAtlasManifest,
  planGlyphAtlas,
  resolveGlyphQuad,
  selectPhase,
  stringifyAtlasPlan,
} from '../../tools/air-font-bake/atlas-plan.mjs';
import { createFontShaperAsync } from '../../src/air-font/font-shaper.mjs';
import { buildCustomTtf } from '../air-font/ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function buildFixtureFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 100,
    glyph0Advance: 500,
    charAdvances: {
      A: 600,
      V: 620,
      中: 1000,
      ' ': 250,
    },
    glyphBoxes: {
      A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 },
      V: [10, 0, 600, 700],
      中: { xMin: 0, yMin: -120, xMax: 1000, yMax: 880 },
    },
  });
}

const FIXTURE_FONT = buildFixtureFont();
const CJK = 0x4e2d; // 中
const KEY_PREFIX = 'BakeFixture|400|normal|20';

function plan(overrides = {}) {
  return planGlyphAtlas({
    fontBytes: FIXTURE_FONT,
    codePoints: [65, 86, CJK],
    family: 'BakeFixture',
    weight: '400',
    style: 'normal',
    sizePx: 20,
    dpr: 1,
    phases: 1,
    pageWidth: 256,
    pageHeight: 256,
    padding: 2,
    maxPages: 16,
    shaperWasmBytes: WASM_BYTES,
    ...overrides,
  });
}

function approx(actual, expected, eps = 1e-4) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ~= ${expected} (±${eps})`);
}

test('planGlyphAtlas computes exact ink cells, bearings, advances and UVs from fs_glyph_bbox', async () => {
  const manifest = await plan();
  const shaper = await createFontShaperAsync({ wasmBytes: WASM_BYTES });
  const face = shaper.openFont(FIXTURE_FONT, { fontSizePx: 20 });

  assert.equal(manifest.schema, ATLAS_PLAN_SCHEMA);
  assert.equal(manifest.kind, 'glyph-atlas-plan');
  assert.deepEqual(manifest.fontKey, {
    family: 'BakeFixture',
    weight: 400,
    style: 'normal',
    sizePx: 20,
    dpr: 1,
    rasterSizePx: 20,
    keyPrefix: KEY_PREFIX,
    fontHash: face.fontHash,
    unitsPerEm: 1000,
  });
  assert.equal(manifest.unitsPerEm, 1000);
  assert.equal(manifest.sizePx, 20);
  assert.equal(manifest.dpr, 1);
  assert.equal(manifest.rasterSizePx, 20);
  assert.equal(manifest.ascentPx, face.ascenderPx);
  assert.equal(manifest.descentPx, face.descenderPx);
  assert.equal(manifest.ascentPx, 16);
  assert.equal(manifest.descentPx, 4);
  assert.equal(manifest.lineHeightPx, 22);
  assert.equal(manifest.ascentDevicePx, 16);
  assert.equal(manifest.descentDevicePx, 4);
  assert.equal(manifest.lineHeightDevicePx, 22);
  assert.equal(manifest.phases, 1);
  assert.equal(manifest.pageWidth, 256);
  assert.equal(manifest.pageHeight, 256);
  assert.equal(manifest.padding, 2);
  assert.equal(manifest.maxPages, 16);
  assert.equal(manifest.pageCount, 1);
  assert.equal(manifest.glyphCount, 3);
  assert.deepEqual(manifest.missingCodePoints, []);
  assert.deepEqual(manifest.counts, {
    requestedCodePoints: 3,
    presentCodePoints: 3,
    missingCodePoints: 0,
    glyphEntries: 3,
    pages: 1,
  });
  assert.deepEqual(manifest.pages, [
    { pageIndex: 0, width: 256, height: 256, format: 'r8', glyphCount: 3 },
  ]);

  assert.deepEqual(manifest.glyphs.map((g) => g.codePoint), [65, 86, CJK]);
  assert.deepEqual(manifest.glyphs.map((g) => g.key), [
    `${KEY_PREFIX}|65`,
    `${KEY_PREFIX}|86`,
    `${KEY_PREFIX}|${CJK}`,
  ]);

  const [a, v, cjk] = manifest.glyphs;

  // A: bbox [-20,-10,580,720] * 0.02 = [-0.4,-0.2,11.6,14.4]
  assert.equal(a.char, 'A');
  assert.equal(a.phase, 0);
  assert.equal(a.page, 0);
  assert.equal(a.x, 2);
  assert.equal(a.y, 2);
  assert.equal(a.w, 17);
  assert.equal(a.h, 20);
  assert.equal(a.u0, 2 / 256);
  assert.equal(a.v0, 2 / 256);
  assert.equal(a.u1, 19 / 256);
  assert.equal(a.v1, 22 / 256);
  assert.equal(a.offsetX, -3);
  assert.equal(a.offsetY, -17);
  assert.equal(a.baseline, 17);
  assert.equal(a.bearingX, -3);
  assert.equal(a.bearingY, 17);
  assert.equal(a.advancePx, 12);
  assert.equal(a.advanceCssPx, 12);
  assert.equal(a.phaseOffsetPx, 0);

  // V: bbox [10,0,600,700] * 0.02 = [0.2,0,12,14]; 放在 A 后（2 + 17 + 2 = 21）
  assert.equal(v.char, 'V');
  assert.equal(v.page, 0);
  assert.equal(v.x, 21);
  assert.equal(v.y, 2);
  assert.equal(v.w, 16);
  assert.equal(v.h, 18);
  assert.equal(v.u0, 21 / 256);
  assert.equal(v.v0, 2 / 256);
  assert.equal(v.u1, 37 / 256);
  assert.equal(v.v1, 20 / 256);
  assert.equal(v.offsetX, -2);
  assert.equal(v.offsetY, -16);
  assert.equal(v.baseline, 16);
  assert.equal(v.bearingX, -2);
  assert.equal(v.bearingY, 16);
  approx(v.advancePx, 12.4);
  approx(v.advanceCssPx, 12.4);

  // 中: bbox [0,-120,1000,880] * 0.02 = [0,-2.4,20,17.6]; 放在 V 后（21 + 16 + 2 = 39）
  assert.equal(cjk.char, '中');
  assert.equal(cjk.page, 0);
  assert.equal(cjk.x, 39);
  assert.equal(cjk.y, 2);
  assert.equal(cjk.w, 24);
  assert.equal(cjk.h, 25);
  assert.equal(cjk.u0, 39 / 256);
  assert.equal(cjk.v0, 2 / 256);
  assert.equal(cjk.u1, 63 / 256);
  assert.equal(cjk.v1, 27 / 256);
  assert.equal(cjk.offsetX, -2);
  assert.equal(cjk.offsetY, -20);
  assert.equal(cjk.baseline, 20);
  assert.equal(cjk.bearingX, -2);
  assert.equal(cjk.bearingY, 20);
  assert.equal(cjk.advancePx, 20);
  assert.equal(cjk.advanceCssPx, 20);
});

test('planGlyphAtlas collects missing code points separately without crashing and keeps blank glyphs', async () => {
  const manifest = await plan({ codePoints: [32, 65, 90, 86, 0x4e02, CJK] });
  assert.deepEqual(manifest.missingCodePoints, [90, 0x4e02]);
  assert.deepEqual(manifest.glyphs.map((g) => g.codePoint), [32, 65, 86, CJK]);
  assert.deepEqual(manifest.counts, {
    requestedCodePoints: 6,
    presentCodePoints: 4,
    missingCodePoints: 2,
    glyphEntries: 4,
    pages: 1,
  });
  assert.equal(manifest.pageCount, 1);
  assert.equal(manifest.pages[0].glyphCount, 4);

  const space = manifest.glyphs[0];
  assert.equal(space.char, ' ');
  assert.equal(space.key, `${KEY_PREFIX}|32`);
  assert.equal(space.page, 0);
  assert.equal(space.x, 0);
  assert.equal(space.y, 0);
  assert.equal(space.w, 0);
  assert.equal(space.h, 0);
  assert.equal(space.u0, 0);
  assert.equal(space.v0, 0);
  assert.equal(space.u1, 0);
  assert.equal(space.v1, 0);
  assert.equal(space.offsetX, 0);
  assert.equal(space.offsetY, 0);
  assert.equal(space.baseline, 0);
  assert.equal(space.bearingX, 0);
  assert.equal(space.bearingY, 0);
  assert.equal(space.advancePx, 5);
  assert.equal(space.phase, 0);

  // 0x0 空字形不占 shelf，后续字形仍从 padding 处开始
  assert.equal(manifest.glyphs[1].x, 2);
  assert.equal(manifest.glyphs[1].y, 2);
  assert.equal(manifest.glyphs[2].x, 21);
  assert.equal(manifest.glyphs[3].x, 39);
});

test('planGlyphAtlas phases=4 expands 4 subpixel phase cells per glyph with distinct keys/UVs', async () => {
  const manifest = await plan({ phases: 4, codePoints: [65, 86, CJK] });
  assert.equal(PHASE_COUNT, 4);
  assert.equal(manifest.phases, 4);
  assert.equal(manifest.glyphCount, 12);
  assert.equal(manifest.pageCount, 1);
  assert.equal(manifest.pages[0].glyphCount, 12);
  assert.equal(manifest.glyphs.length, 12);

  const expectedCodePoints = [...Array(4).fill(65), ...Array(4).fill(86), ...Array(4).fill(CJK)];
  assert.deepEqual(manifest.glyphs.map((g) => g.codePoint), expectedCodePoints);
  assert.deepEqual(manifest.glyphs.map((g) => g.phase), [0, 1, 2, 3, 0, 1, 2, 3, 0, 1, 2, 3]);
  assert.deepEqual(manifest.glyphs.map((g) => g.phaseOffsetPx), [
    0, 0.25, 0.5, 0.75,
    0, 0.25, 0.5, 0.75,
    0, 0.25, 0.5, 0.75,
  ]);

  const a = manifest.glyphs.slice(0, 4);
  assert.deepEqual(a.map((g) => g.key), [
    `${KEY_PREFIX}|65|p0`,
    `${KEY_PREFIX}|65|p1`,
    `${KEY_PREFIX}|65|p2`,
    `${KEY_PREFIX}|65|p3`,
  ]);
  // A: 左界 -0.4+phaseShift -> floor: phase0/1 = -1，phase2/3 = 0；右界 11.6+phaseShift -> ceil: 12,12,13,13
  assert.deepEqual(a.map((g) => g.w), [17, 17, 17, 17]);
  assert.deepEqual(a.map((g) => g.h), [20, 20, 20, 20]);
  assert.deepEqual(a.map((g) => g.bearingX), [-3, -3, -2, -2]);
  assert.deepEqual(a.map((g) => g.baseline), [17, 17, 17, 17]);
  assert.deepEqual(a.map((g) => g.x), [2, 21, 40, 59]);
  assert.deepEqual(a.map((g) => g.y), [2, 2, 2, 2]);

  // V: 右界 12+phaseShift -> ceil: 12,13,13,13；左界 0.2+phaseShift -> floor 恒 0
  const v = manifest.glyphs.slice(4, 8);
  assert.deepEqual(v.map((g) => g.bearingX), [-2, -2, -2, -2]);
  assert.deepEqual(v.map((g) => g.w), [16, 17, 17, 17]);
  assert.deepEqual(v.map((g) => g.baseline), [16, 16, 16, 16]);

  // 中: 右界 20+phaseShift -> ceil: 20,21,21,21；左界 0+phaseShift -> floor 恒 0
  const cjk = manifest.glyphs.slice(8, 12);
  assert.deepEqual(cjk.map((g) => g.bearingX), [-2, -2, -2, -2]);
  assert.deepEqual(cjk.map((g) => g.w), [24, 25, 25, 25]);
  assert.deepEqual(cjk.map((g) => g.baseline), [20, 20, 20, 20]);

  // 12 个相位 cell 的 key 与图集位置/UV 两两不同
  assert.equal(new Set(manifest.glyphs.map((g) => g.key)).size, 12);
  assert.equal(new Set(manifest.glyphs.map((g) => `${g.page}:${g.x}:${g.y}`)).size, 12);
  assert.equal(new Set(manifest.glyphs.map((g) => `${g.page}:${g.u0}:${g.v0}`)).size, 12);
  for (const g of manifest.glyphs) {
    assert.equal(g.page, 0);
    assert.equal(g.u0, g.x / 256);
    assert.equal(g.v0, g.y / 256);
    assert.equal(g.u1, (g.x + g.w) / 256);
    assert.equal(g.v1, (g.y + g.h) / 256);
  }
});

test('planGlyphAtlas UVs are normalized to page size and exclude the padding gap between cells', async () => {
  const manifest = await plan();
  for (const g of manifest.glyphs) {
    assert.equal(g.u0, g.x / manifest.pageWidth);
    assert.equal(g.v0, g.y / manifest.pageHeight);
    assert.equal(g.u1, (g.x + g.w) / manifest.pageWidth);
    assert.equal(g.v1, (g.y + g.h) / manifest.pageHeight);
    assert.ok(g.u0 > 0 && g.v0 > 0 && g.u1 < 1 && g.v1 < 1);
    assert.ok(g.u1 > g.u0 && g.v1 > g.v0);
  }
  const [a, v] = manifest.glyphs;
  // A 的 UV 右界止于 19px，下一字形 V 从 21px 起，2px padding 间隙不进入任何 UV
  assert.equal(a.u1 * manifest.pageWidth, 19);
  assert.equal(v.u0 * manifest.pageWidth, 21);
  assert.equal(v.x, a.x + a.w + manifest.padding);
});

test('planGlyphAtlas shelf packing has no overlaps, respects padding and stays in page bounds', async () => {
  const padding = 3;
  const manifest = await plan({
    phases: 4,
    pageWidth: 96,
    pageHeight: 96,
    padding,
    codePoints: [65, 86, CJK],
  });
  assert.equal(manifest.glyphs.length, 12);
  assert.ok(manifest.pageCount >= 1);
  assert.equal(manifest.pages.reduce((sum, p) => sum + p.glyphCount, 0), 12);

  const solid = manifest.glyphs.filter((g) => g.w > 0 && g.h > 0);
  assert.equal(solid.length, 12);
  for (const g of solid) {
    assert.ok(g.x >= padding, `${g.key} x=${g.x} < padding`);
    assert.ok(g.y >= padding, `${g.key} y=${g.y} < padding`);
    assert.ok(g.x + g.w <= manifest.pageWidth - padding, `${g.key} overflows right`);
    assert.ok(g.y + g.h <= manifest.pageHeight - padding, `${g.key} overflows bottom`);
  }
  for (let i = 0; i < solid.length; i += 1) {
    for (let j = i + 1; j < solid.length; j += 1) {
      const a = solid[i];
      const b = solid[j];
      if (a.page !== b.page) continue;
      // 每侧各扩 padding：shelf 间隔若 < padding 会在此报重叠
      const overlaps = a.x < b.x + b.w + padding
        && b.x < a.x + a.w + padding
        && a.y < b.y + b.h + padding
        && b.y < a.y + a.h + padding;
      assert.equal(overlaps, false, `padding-expanded overlap between ${a.key} and ${b.key}`);
    }
  }
});

test('planGlyphAtlas spills onto a new page when the current page shelf cannot fit a glyph', async () => {
  const manifest = await plan({ pageWidth: 64, pageHeight: 48, padding: 2, codePoints: [65, 86, CJK] });
  assert.equal(manifest.pageCount, 2);
  assert.deepEqual(manifest.pages, [
    { pageIndex: 0, width: 64, height: 48, format: 'r8', glyphCount: 2 },
    { pageIndex: 1, width: 64, height: 48, format: 'r8', glyphCount: 1 },
  ]);
  assert.deepEqual(manifest.glyphs.map((g) => g.page), [0, 0, 1]);
  const [a, v, cjk] = manifest.glyphs;
  assert.equal(a.x, 2);
  assert.equal(a.y, 2);
  assert.equal(v.x, 21);
  assert.equal(v.y, 2);
  assert.equal(cjk.page, 1);
  assert.equal(cjk.x, 2);
  assert.equal(cjk.y, 2);
  assert.equal(cjk.u0, 2 / 64);
  assert.equal(cjk.v0, 2 / 48);
  assert.equal(cjk.u1, 26 / 64);
  assert.equal(cjk.v1, 27 / 48);
});

test('planGlyphAtlas manifest JSON is byte-identical across runs and free of timestamps/paths', async () => {
  const first = await plan();
  const second = await plan();
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(stringifyAtlasPlan(first), stringifyAtlasPlan(second));
  assert.deepEqual(JSON.parse(stringifyAtlasPlan(first)), first);
  assert.equal(stringifyAtlasPlan(first, { pretty: false }), JSON.stringify(first));

  assert.deepEqual(Object.keys(first), [
    'schema',
    'kind',
    'fontKey',
    'unitsPerEm',
    'sizePx',
    'dpr',
    'rasterSizePx',
    'ascentPx',
    'descentPx',
    'ascentDevicePx',
    'descentDevicePx',
    'lineHeightPx',
    'lineHeightDevicePx',
    'phases',
    'pageWidth',
    'pageHeight',
    'padding',
    'maxPages',
    'pageCount',
    'glyphCount',
    'pages',
    'glyphs',
    'missingCodePoints',
    'counts',
  ]);

  const text = stringifyAtlasPlan(first);
  assert.equal(text.includes(os.tmpdir()), false);
  assert.equal(text.includes(process.cwd()), false);
  assert.equal(/[A-Za-z]:[\\/]/.test(text), false);
  assert.equal(/timestamp|generatedAt|createdAt|absolutePath/i.test(text), false);

  const seenKeys = new Set();
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        seenKeys.add(key);
        visit(value[key]);
      }
    }
  };
  visit(first);
  for (const forbidden of ['timestamp', 'time', 'generatedAt', 'createdAt', 'fontPath', 'siteDir', 'absPath']) {
    assert.equal(seenKeys.has(forbidden), false, forbidden);
  }
});

test('planGlyphAtlas dpr=2 keeps CSS ascent/descent at sizePx while atlas geometry scales in device pixels', async () => {
  const manifest = await plan({ dpr: 2, pageWidth: 512, pageHeight: 512, codePoints: [65, CJK] });
  assert.equal(manifest.sizePx, 20);
  assert.equal(manifest.dpr, 2);
  assert.equal(manifest.rasterSizePx, 40);
  assert.equal(manifest.fontKey.dpr, 2);
  assert.equal(manifest.fontKey.rasterSizePx, 40);
  assert.equal(manifest.fontKey.sizePx, 20);
  assert.equal(manifest.fontKey.keyPrefix, KEY_PREFIX);
  assert.equal(manifest.ascentPx, 16);
  assert.equal(manifest.descentPx, 4);
  assert.equal(manifest.lineHeightPx, 22);
  assert.equal(manifest.ascentDevicePx, 32);
  assert.equal(manifest.descentDevicePx, 8);
  assert.equal(manifest.lineHeightDevicePx, 44);

  const [a, cjk] = manifest.glyphs;
  // A: bbox * 0.04 = [-0.8,-0.4,23.2,28.8]
  assert.equal(a.w, 29);
  assert.equal(a.h, 34);
  assert.equal(a.bearingX, -3);
  assert.equal(a.baseline, 31);
  assert.equal(a.offsetX, -3);
  assert.equal(a.offsetY, -31);
  assert.equal(a.advancePx, 24);
  assert.equal(a.advanceCssPx, 12);
  assert.deepEqual(manifest.glyphs.map((g) => g.page), [0, 0]);
  assert.equal(manifest.glyphs[1].page, 0);
  assert.equal(manifest.glyphs[1].x, 2 + 29 + 2);
  // 中: bbox * 0.04 = [0,-4.8,40,35.2]
  assert.equal(cjk.w, 44);
  assert.equal(cjk.h, 45);
  assert.equal(cjk.bearingX, -2);
  assert.equal(cjk.baseline, 38);
  assert.equal(cjk.advancePx, 40);
  assert.equal(cjk.advanceCssPx, 20);
});

test('planGlyphAtlas rejects missing/invalid wasm and font bytes with structured errors', async () => {
  await assert.rejects(
    plan({ shaperWasmBytes: undefined }),
    (err) => err instanceof AtlasPlanError && err.name === 'AtlasPlanError'
      && err.code === ATLAS_PLAN_ERROR.MISSING_WASM && err.errorCode === 'missing-wasm',
  );
  await assert.rejects(
    plan({ shaperWasmBytes: new Uint8Array(0) }),
    (err) => err instanceof AtlasPlanError && err.code === 'missing-wasm',
  );
  await assert.rejects(
    plan({ shaperWasmBytes: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]) }),
    (err) => err instanceof AtlasPlanError && err.code === 'invalid-wasm',
  );
  await assert.rejects(
    plan({ fontBytes: undefined }),
    (err) => err instanceof AtlasPlanError && err.code === ATLAS_PLAN_ERROR.MISSING_FONT && err.code === 'missing-font',
  );
  await assert.rejects(
    plan({ fontBytes: new Uint8Array(0) }),
    (err) => err instanceof AtlasPlanError && err.code === 'missing-font',
  );
  await assert.rejects(
    plan({ fontBytes: Uint8Array.from([0, 1, 2, 3]) }),
    (err) => err instanceof AtlasPlanError && err.code === 'font-parse-failed'
      && err.fontErrorCode !== null && err.fontErrorCode !== undefined,
  );
});

test('planGlyphAtlas validates phases, family, numeric options and onOverflow', async () => {
  for (const phases of [0, 2, 3, 5, '4']) {
    await assert.rejects(
      plan({ phases }),
      (err) => err instanceof AtlasPlanError && err.code === ATLAS_PLAN_ERROR.INVALID_PHASES && err.code === 'invalid-phases',
    );
  }
  for (const overrides of [
    { family: '' },
    { family: null },
    { sizePx: 0 },
    { sizePx: -1 },
    { dpr: 0 },
    { dpr: -2 },
    { pageWidth: 10.5 },
    { pageHeight: 0 },
    { padding: -1 },
    { padding: 1.5 },
    { maxPages: 0 },
    { weight: 0 },
    { style: '' },
    { onOverflow: 'evict' },
  ]) {
    await assert.rejects(
      plan(overrides),
      (err) => err instanceof AtlasPlanError && err.code === ATLAS_PLAN_ERROR.INVALID_OPTION && err.code === 'invalid-option',
    );
  }
});

test('planGlyphAtlas reports max-pages overflow (structured error by default, null on request)', async () => {
  const params = { pageWidth: 64, pageHeight: 40, padding: 2, maxPages: 1, codePoints: [65, 86, CJK] };
  await assert.rejects(plan(params), (err) => {
    assert.ok(err instanceof AtlasPlanError);
    assert.equal(err.code, 'max-pages');
    assert.equal(err.errorCode, ATLAS_PLAN_ERROR.MAX_PAGES);
    assert.equal(err.codePoint, CJK);
    assert.equal(err.phase, 0);
    assert.equal(err.pageWidth, 64);
    assert.equal(err.pageHeight, 40);
    assert.equal(err.maxPages, 1);
    assert.equal(err.lastError.code, 'max-pages');
    return true;
  });
  assert.equal(await plan({ ...params, onOverflow: 'null' }), null);
});

test('planGlyphAtlas reports glyphs taller/wider than a blank page as glyph-too-large', async () => {
  const params = { pageWidth: 20, pageHeight: 20, padding: 2, maxPages: 4, codePoints: [CJK] };
  await assert.rejects(plan(params), (err) => {
    assert.ok(err instanceof AtlasPlanError);
    assert.equal(err.code, 'glyph-too-large');
    assert.equal(err.codePoint, CJK);
    assert.equal(err.lastError.code, 'glyph-too-large');
    return true;
  });
  assert.equal(await plan({ ...params, onOverflow: 'null' }), null);
});

test('planGlyphAtlas with empty codePoints returns an empty deterministic manifest', async () => {
  const manifest = await plan({ codePoints: [] });
  assert.equal(manifest.pageCount, 0);
  assert.equal(manifest.glyphCount, 0);
  assert.deepEqual(manifest.pages, []);
  assert.deepEqual(manifest.glyphs, []);
  assert.deepEqual(manifest.missingCodePoints, []);
  assert.deepEqual(manifest.counts, {
    requestedCodePoints: 0,
    presentCodePoints: 0,
    missingCodePoints: 0,
    glyphEntries: 0,
    pages: 0,
  });
});

test('selectPhase implements the quarter-pixel 4-phase runtime formula', () => {
  assert.deepEqual(selectPhase(12.37, 1), {
    phase: 0,
    basePenX: 12.37,
    snappedPenX: 12.37,
    residualPx: 0,
  });

  const cases = [
    // [penX, phase, basePenX, snappedPenX, residualPx]
    [0, 0, 0, 0, 0],
    [0.12, 0, 0, 0, 0.12],
    [0.13, 1, 0, 0.25, -0.12],
    [0.3, 1, 0, 0.25, 0.05],
    [0.5, 2, 0, 0.5, 0],
    [0.9, 0, 1, 1, -0.1],
    [1.6, 2, 1, 1.5, 0.1],
    [2.75, 3, 2, 2.75, 0],
    [-0.3, 3, -1, -0.25, -0.05],
    [-1.1, 0, -1, -1, -0.1],
  ];
  for (const [pen, phase, base, snapped, residual] of cases) {
    const res = selectPhase(pen, 4);
    assert.equal(res.phase, phase, `phase for pen ${pen}`);
    assert.equal(res.basePenX, base, `base for pen ${pen}`);
    assert.equal(res.snappedPenX, snapped, `snapped for pen ${pen}`);
    approx(res.residualPx, residual, 1e-12);
    assert.ok(Math.abs(res.residualPx) <= 0.125 + 1e-12);
    assert.equal(Number.isInteger(res.basePenX), true);
    assert.equal(res.snappedPenX, res.basePenX + res.phase / 4);
  }

  assert.throws(() => selectPhase(1, 3), (err) => err instanceof AtlasPlanError && err.code === 'invalid-phases');
  assert.throws(() => selectPhase(Number.NaN, 4), TypeError);
  assert.throws(() => selectPhase(Infinity, 1), TypeError);
});

test('resolveGlyphQuad and indexAtlasManifest pick the phase entry and apply offsets', async () => {
  const manifest4 = await plan({ phases: 4, codePoints: [65, 86, CJK] });
  const index = indexAtlasManifest(manifest4);
  assert.equal(index.size, 12);
  assert.equal(index.get('65|1').phase, 1);

  // penX=10.3 -> q=41 -> phase 1, basePenX=10；A phase1 在 (21,2)，offsetX=-3, offsetY=-17
  const hit = resolveGlyphQuad(manifest4, 65, 10.3, 100, index);
  assert.equal(hit.entry, index.get('65|1'));
  assert.equal(hit.selection.phase, 1);
  assert.equal(hit.selection.basePenX, 10);
  assert.equal(hit.selection.snappedPenX, 10.25);
  approx(hit.selection.residualPx, 0.05, 1e-12);
  assert.deepEqual(hit.quad, {
    pageIndex: 0,
    x: 7,
    y: 83,
    w: 17,
    h: 20,
    u0: 21 / 256,
    v0: 2 / 256,
    u1: 38 / 256,
    v1: 22 / 256,
  });

  assert.equal(resolveGlyphQuad(manifest4, 90, 10, 0, index), null);
  assert.equal(resolveGlyphQuad(manifest4, 65, 10, 0, new Map()), null);

  const manifest1 = await plan();
  const single = resolveGlyphQuad(manifest1, 65, 10.3, 100);
  assert.equal(single.selection.phase, 0);
  assert.equal(single.selection.basePenX, 10.3);
  approx(single.quad.x, 10.3 - 3, 1e-9);
  assert.equal(single.quad.y, 100 - 17);
  assert.equal(single.quad.pageIndex, 0);

  // 无 index 时线性扫描也能命中 V
  const v = resolveGlyphQuad(manifest1, 86, 5, 10);
  assert.equal(v.entry.key, `${KEY_PREFIX}|86`);
  assert.equal(v.quad.x, 5 - 2);
  assert.equal(v.quad.y, 10 - 16);

  assert.throws(() => resolveGlyphQuad(null, 65, 0, 0), TypeError);
  assert.throws(() => indexAtlasManifest({}), TypeError);
});

test('createAtlasFromManifest rebuilds preset pages with exact metrics and coordinates', async () => {
  const manifest = await plan({ phases: 4, codePoints: [65, 86, CJK] });
  const atlas = createAtlasFromManifest(manifest);
  assert.equal(atlas.pageCount, manifest.pageCount);
  assert.equal(atlas.size, manifest.glyphCount);
  const pages = atlas.getPages();
  assert.deepEqual(
    pages.map((p) => ({ width: p.width, height: p.height, format: p.format, preset: p.preset })),
    manifest.pages.map((p) => ({ width: p.width, height: p.height, format: p.format, preset: true })),
  );
  for (const entry of manifest.glyphs) {
    const info = atlas.getGlyph(entry.key);
    assert.ok(info, `missing preset glyph ${entry.key}`);
    assert.equal(info.pageIndex, entry.page);
    assert.equal(info.x, entry.x);
    assert.equal(info.y, entry.y);
    assert.equal(info.width, entry.w);
    assert.equal(info.height, entry.h);
    assert.equal(info.u0, entry.u0);
    assert.equal(info.v0, entry.v0);
    assert.equal(info.u1, entry.u1);
    assert.equal(info.v1, entry.v1);
    assert.equal(info.bearingX, entry.bearingX);
    assert.equal(info.baselineY, entry.baseline);
    assert.equal(info.advancePx, entry.advancePx);
    assert.equal(info.codePoint, entry.codePoint);
    assert.equal(info.char, entry.char);
  }

  const small = await plan({ pageWidth: 64, pageHeight: 48, padding: 2, codePoints: [65, 86, CJK] });
  const smallAtlas = createAtlasFromManifest(small);
  assert.equal(smallAtlas.pageCount, 2);
  const cjkEntry = small.glyphs.find((g) => g.codePoint === CJK);
  const cjkInfo = smallAtlas.getGlyph(cjkEntry.key);
  assert.equal(cjkInfo.pageIndex, 1);
  assert.equal(cjkInfo.x, 2);
  assert.equal(cjkInfo.y, 2);

  assert.throws(() => createAtlasFromManifest(null), TypeError);
  assert.throws(() => createAtlasFromManifest({ glyphs: [] }), TypeError);
});

test('createAtlasFromManifest rejects orphan-page glyphs instead of silently dropping them (M589 G1)', () => {
  const manifest = {
    schema: ATLAS_PLAN_SCHEMA,
    kind: 'glyph-atlas-plan',
    phases: 1,
    pageWidth: 256,
    pageHeight: 256,
    padding: 2,
    maxPages: 16,
    fontKey: {
      family: 'T', weight: 400, style: 'normal', sizePx: 20, dpr: 1,
      rasterSizePx: 20, keyPrefix: 'T|400|normal|20', fontHash: 1, unitsPerEm: 1000,
    },
    pages: [{ pageIndex: 0, width: 256, height: 256, format: 'r8', glyphCount: 2 }],
    glyphs: [
      {
        codePoint: 65, char: 'A', phase: 0, key: 'T|65', page: 0, x: 2, y: 2, w: 10, h: 10,
        u0: 2 / 256, v0: 2 / 256, u1: 12 / 256, v1: 12 / 256,
        offsetX: -1, offsetY: -12, baseline: 12, bearingX: -1, bearingY: 12,
        advancePx: 12, advanceCssPx: 12, phaseOffsetPx: 0,
      },
      {
        codePoint: 66, char: 'B', phase: 0, key: 'T|66', page: 9, x: 2, y: 2, w: 10, h: 10,
        u0: 2 / 256, v0: 2 / 256, u1: 12 / 256, v1: 12 / 256,
        offsetX: -1, offsetY: -12, baseline: 12, bearingX: -1, bearingY: 12,
        advancePx: 12, advanceCssPx: 12, phaseOffsetPx: 0,
      },
    ],
  };
  assert.throws(
    () => createAtlasFromManifest(manifest),
    (err) => {
      assert.ok(err instanceof AtlasPlanError);
      assert.equal(err.code, ATLAS_PLAN_ERROR.INVALID_OPTION);
      assert.equal(err.errorCode, 'invalid-option');
      assert.equal(err.codePoint, 66);
      assert.equal(err.key, 'T|66');
      assert.equal(err.page, 9);
      return true;
    },
  );

  // 同一 manifest 的合法条目在无孤儿时行为不变（页与字形数与坐标逐项保留）。
  // M603：合法声明须 pageIndex 与序位一致（pages[i].pageIndex === i），故第二页为 1 而非 9；
  // 非连续声明由下方 M603 连续性测试结构化拒收。
  const valid = { ...manifest, pages: [
    { pageIndex: 0, width: 256, height: 256, format: 'r8', glyphCount: 1 },
    { pageIndex: 1, width: 256, height: 256, format: 'r8', glyphCount: 1 },
  ], glyphs: manifest.glyphs.map((g) => (g.key === 'T|66' ? { ...g, page: 1 } : g)) };
  const atlas = createAtlasFromManifest(valid);
  assert.equal(atlas.pageCount, 2);
  assert.equal(atlas.size, 2);
  assert.equal(atlas.getGlyph('T|65').pageIndex, 0);
  assert.equal(atlas.getGlyph('T|66').pageIndex, 1);
});

function atlasManifestWithPages(pages, glyphPages) {
  const baseGlyph = {
    char: 'A', phase: 0, x: 2, y: 2, w: 10, h: 10,
    u0: 2 / 256, v0: 2 / 256, u1: 12 / 256, v1: 12 / 256,
    offsetX: -1, offsetY: -12, baseline: 12, bearingX: -1, bearingY: 12,
    advancePx: 12, advanceCssPx: 12, phaseOffsetPx: 0,
  };
  return {
    schema: ATLAS_PLAN_SCHEMA,
    kind: 'glyph-atlas-plan',
    phases: 1,
    pageWidth: 256,
    pageHeight: 256,
    padding: 2,
    maxPages: 16,
    fontKey: {
      family: 'T', weight: 400, style: 'normal', sizePx: 20, dpr: 1,
      rasterSizePx: 20, keyPrefix: 'T|400|normal|20', fontHash: 1, unitsPerEm: 1000,
    },
    pages,
    glyphs: glyphPages.map((page, i) => ({
      ...baseGlyph,
      codePoint: 65 + i,
      char: String.fromCodePoint(65 + i),
      key: `T|${65 + i}`,
      page,
    })),
  };
}

test('createAtlasFromManifest rejects non-sequential pageIndex declarations (M603 H1)', () => {
  const page = (pageIndex) => ({ pageIndex, width: 256, height: 256, format: 'r8', glyphCount: 1 });
  const cases = [
    // [声明页, 字形页, 期望 position, 期望声明值]
    [[page(2)], [2], 0, 2],
    [[page(0), page(0)], [0], 1, 0],
    [[page(0), page(2)], [0, 2], 1, 2],
    [[page(1), page(0)], [1, 0], 0, 1],
    [[page(0), page(1.5)], [0], 1, 1.5],
    [[page(-1)], [0], 0, -1],
  ];
  for (const [pages, glyphPages, position, declared] of cases) {
    const manifest = atlasManifestWithPages(pages, glyphPages);
    assert.throws(
      () => createAtlasFromManifest(manifest),
      (err) => {
        assert.ok(err instanceof AtlasPlanError, `pages=${JSON.stringify(pages.map((p) => p.pageIndex))}`);
        assert.equal(err.code, ATLAS_PLAN_ERROR.INVALID_OPTION);
        assert.equal(err.errorCode, 'invalid-option');
        assert.equal(err.option, 'pages');
        assert.equal(err.position, position);
        assert.equal(err.expectedPageIndex, position);
        assert.equal(err.pageIndex, declared);
        return true;
      },
      `pages=${JSON.stringify(pages.map((p) => p.pageIndex))} must be rejected`,
    );
  }
});

test('createAtlasFromManifest keeps sequential multi-page manifests byte-identical (M603 H1)', () => {
  const manifest = atlasManifestWithPages(
    [
      { pageIndex: 0, width: 256, height: 256, format: 'r8', glyphCount: 1 },
      { pageIndex: 1, width: 256, height: 256, format: 'r8', glyphCount: 1 },
    ],
    [0, 1],
  );
  const atlas = createAtlasFromManifest(manifest);
  assert.equal(atlas.pageCount, 2);
  assert.equal(atlas.size, 2);
  assert.equal(atlas.getGlyph('T|65').pageIndex, 0);
  assert.equal(atlas.getGlyph('T|66').pageIndex, 1);
  for (const entry of manifest.glyphs) {
    const info = atlas.getGlyph(entry.key);
    assert.equal(info.x, entry.x);
    assert.equal(info.y, entry.y);
    assert.equal(info.width, entry.w);
    assert.equal(info.height, entry.h);
    assert.equal(info.u0, entry.u0);
    assert.equal(info.v0, entry.v0);
    assert.equal(info.u1, entry.u1);
    assert.equal(info.v1, entry.v1);
  }
  // 与 resolveGlyphQuad 的声明页号一致（这正是 H1 静默重映射要防的漂移）。
  assert.equal(resolveGlyphQuad(manifest, 66, 10, 0).quad.pageIndex, atlas.getGlyph('T|66').pageIndex);
});

test('createAtlasFromManifest rejects sparse or null page entries (M603 H1)', () => {
  for (const pages of [[null], [{}], [undefined]]) {
    const manifest = atlasManifestWithPages(pages, [0]);
    assert.throws(
      () => createAtlasFromManifest(manifest),
      (err) => err instanceof AtlasPlanError
        && err.code === ATLAS_PLAN_ERROR.INVALID_OPTION
        && err.option === 'pages'
        && err.position === 0
        && err.expectedPageIndex === 0
        && err.pageIndex === null,
    );
  }
  // 空 pages + 空 glyphs 仍是合法边界（空图集不抛）。
  const empty = atlasManifestWithPages([], []);
  assert.equal(createAtlasFromManifest(empty).pageCount, 0);
});

test('buildRasterRequests derives in-cell pen positions for every phase entry', async () => {
  const manifest = await plan({ phases: 4, codePoints: [65] });
  const requests = buildRasterRequests(manifest);
  assert.equal(requests.length, 4);
  for (let i = 0; i < 4; i += 1) {
    const entry = manifest.glyphs[i];
    const req = requests[i];
    assert.equal(req.key, entry.key);
    assert.equal(req.codePoint, 65);
    assert.equal(req.char, 'A');
    assert.equal(req.phase, i);
    assert.equal(req.phaseOffsetPx, entry.phaseOffsetPx);
    assert.equal(req.cellWidth, entry.w);
    assert.equal(req.cellHeight, entry.h);
    assert.equal(req.baselineCellY, entry.baseline);
    assert.equal(req.advancePx, entry.advancePx);
    assert.equal(req.penCellX, 2 - (entry.bearingX + 2) + entry.phaseOffsetPx);
    assert.ok(req.penCellX >= 0 && req.penCellX <= req.cellWidth);
    assert.ok(req.baselineCellY >= 0 && req.baselineCellY <= req.cellHeight);
    assert.deepEqual(req.fontKey, manifest.fontKey);
  }
  // A 的 phase 0/1 bearingX=-3 -> inkLeft=-1 -> penCellX=3, 3.25；phase 2/3 bearingX=-2 -> inkLeft=0 -> 2.5, 2.75
  assert.deepEqual(requests.map((r) => r.penCellX), [3, 3.25, 2.5, 2.75]);
  assert.deepEqual(requests.map((r) => r.baselineCellY), [17, 17, 17, 17]);
  assert.deepEqual(requests.map((r) => r.cellHeight), [20, 20, 20, 20]);

  assert.throws(() => buildRasterRequests(null), TypeError);
});
