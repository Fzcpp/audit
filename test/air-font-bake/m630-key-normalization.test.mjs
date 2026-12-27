import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATLAS_PLAN_ERROR, createAtlasFromManifest, planGlyphAtlas } from '../../tools/air-font-bake/atlas-plan.mjs';
import { emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';

// M630 K2: bake-side key normalization must match the runtime canonical form
// (glyph-atlas fontFields): weight keywords, style case/angle, family trim.
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_BYTES = fs.readFileSync(path.join(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm'));
const FIXTURE_FONT = buildCustomTtf({
  unitsPerEm: 1000, ascender: 800, descender: -200, lineGap: 100, glyph0Advance: 500,
  charAdvances: { A: 600 },
  glyphBoxes: { A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 } },
});

function plan(overrides = {}) {
  return planGlyphAtlas({
    fontBytes: FIXTURE_FONT, codePoints: [65], family: 'BakeFixture', weight: 400,
    style: 'normal', sizePx: 20, dpr: 1, phases: 1, pageWidth: 256, pageHeight: 256,
    padding: 2, maxPages: 16, shaperWasmBytes: WASM_BYTES, ...overrides,
  });
}

test('M630 K2: raw weight/style/family inputs normalize to the runtime canonical key', async () => {
  const bold = await plan({ weight: 'bold', style: 'ITALIC', family: '  BakeFixture ' });
  assert.equal(bold.fontKey.weight, 700);
  assert.equal(bold.fontKey.style, 'italic');
  assert.equal(bold.fontKey.family, 'BakeFixture');
  assert.equal(bold.fontKey.keyPrefix, 'BakeFixture|700|italic|20');
  assert.equal(bold.glyphs[0].key, 'BakeFixture|700|italic|20|65');

  // The baked atlas is reachable from the runtime with the canonical font.
  const atlas = createAtlasFromManifest(bold);
  const q = emitGlyphQuads({
    lines: [{ baselineY: 30, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas, font: { family: 'BakeFixture', weight: 700, style: 'italic', sizePx: 20 },
  });
  assert.equal(q.length, 1);
  assert.equal(q[0].key, 'BakeFixture|700|italic|20|65');
  // And with the raw keyword spellings (runtime normalizes identically).
  const q2 = emitGlyphQuads({
    lines: [{ baselineY: 30, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas, font: { family: 'BakeFixture', weight: 'bold', style: 'Italic', sizePx: 20 },
  });
  assert.equal(q2.length, 1);

  // oblique angle collapses to the oblique bucket on both sides.
  const oblique = await plan({ style: 'oblique 20deg' });
  assert.equal(oblique.fontKey.style, 'oblique');
  assert.equal(oblique.fontKey.keyPrefix, 'BakeFixture|400|oblique|20');
});

test('M630 K2: canonical inputs are byte-identical; invalid weight/style still rejected', async () => {
  const canonical = await plan({ weight: '400', style: 'normal', family: 'BakeFixture' });
  assert.equal(canonical.fontKey.keyPrefix, 'BakeFixture|400|normal|20');
  assert.equal(canonical.glyphs[0].key, 'BakeFixture|400|normal|20|65');

  await assert.rejects(
    () => plan({ weight: 'heavy' }),
    (err) => err.code === ATLAS_PLAN_ERROR.INVALID_OPTION && err.option === 'weight',
  );
  await assert.rejects(
    () => plan({ style: '   ' }),
    (err) => err.code === ATLAS_PLAN_ERROR.INVALID_OPTION && err.option === 'style',
  );
  await assert.rejects(
    () => plan({ family: '   ' }),
    (err) => err.code === ATLAS_PLAN_ERROR.INVALID_OPTION && err.option === 'family',
  );
});
