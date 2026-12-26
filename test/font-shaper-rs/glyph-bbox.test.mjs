import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FontShaper,
  FontShaperError,
  GlyphBBoxError,
  GLYPH_BBOX_OK,
  GLYPH_BBOX_NO_FACE,
  GLYPH_BBOX_NO_GLYPH,
  GLYPH_BBOX_NO_OUTLINE,
  glyphBBoxReasonForCode,
  loadFontShaper,
} from '../../src/font-shaper-rs/index.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function buildOutlinedFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    glyph0Advance: 500,
    charAdvances: { A: 600, V: 620, 中: 1000 },
    kernUnits: { 'A,V': -40 },
    glyphBoxes: {
      A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 },
      V: [10, 0, 600, 700],
      中: { xMin: 0, yMin: -120, xMax: 1000, yMax: 880 },
    },
  });
}

test('M525: glyph bbox status constants and reason mapping', () => {
  assert.equal(GLYPH_BBOX_OK, 0);
  assert.equal(GLYPH_BBOX_NO_FACE, 1);
  assert.equal(GLYPH_BBOX_NO_GLYPH, 2);
  assert.equal(GLYPH_BBOX_NO_OUTLINE, 3);
  assert.equal(glyphBBoxReasonForCode(0), 'ok');
  assert.equal(glyphBBoxReasonForCode(1), 'no-face');
  assert.equal(glyphBBoxReasonForCode(2), 'no-glyph');
  assert.equal(glyphBBoxReasonForCode(3), 'no-outline');
  assert.equal(glyphBBoxReasonForCode(9), 'unknown');
});

test('M525: glyphBoundingBox returns exact font-unit ink boxes and leaves advance/kerning paths intact', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(buildOutlinedFont(), { fontSizePx: 16 });
  assert.equal(shaper.supportsGlyphBoundingBox, true);
  assert.equal(typeof shaper.exports.fs_glyph_bbox, 'function');

  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.deepEqual(shaper.glyphBoundingBox(86), { xMin: 10, yMin: 0, xMax: 600, yMax: 700 });
  assert.deepEqual(shaper.glyphBoundingBox('中'), { xMin: 0, yMin: -120, xMax: 1000, yMax: 880 });
  assert.deepEqual(shaper.getGlyphBBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.deepEqual(shaper.glyphBBox(0x4e2d), { xMin: 0, yMin: -120, xMax: 1000, yMax: 880 });

  // Boxes are font-unit ink boxes (negative origins preserved) and independent of fontSizePx.
  shaper.openFont(buildOutlinedFont(), { fontSizePx: 64 });
  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  shaper.openFont(buildOutlinedFont(), { fontSizePx: 16 });

  // Interleaving bbox queries with the shared wasm output buffer does not disturb advances.
  const before = Array.from(shaper.getAdvances([65, 86, 0x4e2d]));
  assert.deepEqual(before, [Math.fround(9.6), Math.fround(9.92), 16]);
  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.equal(shaper.getAdvance(65), Math.fround(9.6));
  assert.equal(shaper.getAdvance(86), Math.fround(9.92));
  assert.ok(Math.abs(shaper.getKerning(65, 86) - -0.64) < 1e-5);
  assert.deepEqual(shaper.glyphBoundingBox(86), { xMin: 10, yMin: 0, xMax: 600, yMax: 700 });
  const big = shaper.getAdvances(new Array(3000).fill(65));
  assert.equal(big.length, 3000);
  assert.equal(big[2999], Math.fround(9.6));
  assert.deepEqual(shaper.glyphBoundingBox('中'), { xMin: 0, yMin: -120, xMax: 1000, yMax: 880 });
  assert.deepEqual(Array.from(shaper.getAdvances([65, 86, 0x4e2d])), before);

  assert.throws(() => shaper.glyphBoundingBox(-1), RangeError);
  assert.throws(() => shaper.glyphBoundingBox(1.5), RangeError);
  assert.throws(() => shaper.glyphBoundingBox(''), RangeError);
  assert.throws(() => shaper.glyphBoundingBox(0x110000), RangeError);
});

test('M525: glyphBoundingBox throws structured GlyphBBoxError for missing glyph and missing outline', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(buildCustomTtf({
    unitsPerEm: 1000,
    charAdvances: { A: 600, V: 620, 中: 1000 },
    glyphBoxes: { A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 } },
  }), { fontSizePx: 16 });

  const expectCode = (cp, status, reason) => {
    assert.throws(() => shaper.glyphBoundingBox(cp), (err) => {
      assert.ok(err instanceof GlyphBBoxError);
      assert.ok(err instanceof FontShaperError);
      assert.equal(err.name, 'GlyphBBoxError');
      assert.equal(err.code, status);
      assert.equal(err.errorCode, status);
      assert.equal(err.statusCode, status);
      assert.equal(err.reason, reason);
      assert.ok(err.message.includes(reason));
      return true;
    });
  };

  expectCode('B', GLYPH_BBOX_NO_GLYPH, 'no-glyph');
  expectCode(0x4e01, GLYPH_BBOX_NO_GLYPH, 'no-glyph');
  expectCode(0xd800, GLYPH_BBOX_NO_GLYPH, 'no-glyph');
  expectCode('V', GLYPH_BBOX_NO_OUTLINE, 'no-outline');
  expectCode('中', GLYPH_BBOX_NO_OUTLINE, 'no-outline');

  // Mapped + outlined glyph still works after error throws; advance/kerning stay untouched.
  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.ok(Math.abs(shaper.getAdvance('A') - 9.6) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance('V') - 9.92) < 1e-4);
  assert.equal(shaper.getKerning('A', 'V'), 0);
});

test('M525 R1: U+FFFF sentinel and U+4E01 wrap-to-glyph-0 report no-glyph (2), never .notdef ink', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);

  // (a) synthetic fixture: the format-4 sentinel maps U+FFFF to GlyphId(0) and the
  // U+4E01 segment wraps to GlyphId(0); both must be no-glyph, buffer untouched.
  shaper.openFont(buildOutlinedFont(), { fontSizePx: 16 });
  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  const advanceBefore = shaper.getAdvance('A');
  for (const cp of [0xffff, '￿', 0x4e01]) {
    assert.throws(() => shaper.glyphBoundingBox(cp), (err) => {
      assert.ok(err instanceof GlyphBBoxError);
      assert.equal(err.code, GLYPH_BBOX_NO_GLYPH);
      assert.equal(err.reason, 'no-glyph');
      assert.ok(err.message.includes('no-glyph'));
      return true;
    });
    assert.equal(shaper.getAdvance('A'), advanceBefore, 'advance unaffected after rejection');
  }
  assert.deepEqual(shaper.glyphBoundingBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });

  // (b) real system font: Arial .notdef HAS ink, so pre-fix U+FFFF returned status 0
  // with the .notdef box; post-fix it must throw GlyphBBoxError code 2.
  const fontPath = 'C:/Windows/Fonts/arial.ttf';
  if (fs.existsSync(fontPath)) {
    shaper.openFont(fs.readFileSync(fontPath), { fontSizePx: 16 });
    const aAdvance = shaper.getAdvance('A');
    assert.throws(() => shaper.glyphBoundingBox(0xffff), (err) => {
      assert.ok(err instanceof GlyphBBoxError);
      assert.equal(err.code, GLYPH_BBOX_NO_GLYPH);
      assert.equal(err.reason, 'no-glyph');
      return true;
    });
    assert.equal(shaper.getAdvance('A'), aAdvance);
    assert.ok(shaper.glyphBoundingBox('A').xMax > shaper.glyphBoundingBox('A').xMin);
  }
});

test('M525: glyphBoundingBox before openFont fails the face guard and raw wasm export reports status 1 (no-face)', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  assert.equal(typeof shaper.exports.fs_glyph_bbox, 'function');
  assert.equal(shaper.exports.fs_glyph_bbox(65), GLYPH_BBOX_NO_FACE);
  assert.throws(() => shaper.glyphBoundingBox(65), (err) => {
    assert.ok(err instanceof FontShaperError);
    assert.equal(err.code, -1);
    return true;
  });
  // A failed openFont also leaves the no-face status.
  assert.throws(() => shaper.openFont(new Uint8Array([1, 2, 3, 4])), FontShaperError);
  assert.equal(shaper.exports.fs_glyph_bbox(65), GLYPH_BBOX_NO_FACE);
  shaper.openFont(buildOutlinedFont(), { fontSizePx: 16 });
  assert.deepEqual(shaper.glyphBoundingBox(65), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
});

test('M525: glyphBoundingBox degrades to null when wasm lacks fs_glyph_bbox (legacy export set)', async () => {
  // (a) Real M525 exports with fs_glyph_bbox removed: constructor still accepts the legacy 14+memory set.
  const modern = await loadFontShaper(WASM_BYTES);
  modern.openFont(buildOutlinedFont(), { fontSizePx: 16 });
  const legacyExports = { ...modern.exports };
  delete legacyExports.fs_glyph_bbox;
  assert.equal('fs_glyph_bbox' in legacyExports, false);
  const legacy = new FontShaper(legacyExports);
  assert.equal(legacy.supportsGlyphBoundingBox, false);
  legacy.openFont(buildOutlinedFont(), { fontSizePx: 16 });
  assert.equal(legacy.glyphBoundingBox('A'), null);
  assert.equal(legacy.getGlyphBBox('A'), null);
  assert.equal(legacy.glyphBBox('A'), null);
  assert.equal(legacy.glyphBoundingBox('B'), null, 'missing glyph also degrades to null on legacy wasm');
  assert.ok(Math.abs(legacy.getAdvance('A') - 9.6) < 1e-4);
  assert.equal(legacy.getAdvances([65, 86, 0x4e2d]).length, 3);

  // (b) Hand-written legacy mock of the 14 required exports + memory (pre-M525 ABI).
  const memory = new WebAssembly.Memory({ initial: 1 });
  const mocks = {
    memory,
    fs_input_capacity: () => 4096,
    fs_input_ensure_capacity: () => 1024,
    fs_input_ptr: () => 1024,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 7,
    fs_ascender_px: () => 12.8,
    fs_descender_px: () => -3.2,
    fs_line_height_px: () => 16,
    fs_advance_of: () => 9.5,
    fs_kern_of: () => -0.5,
    fs_output_ptr: () => 0,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
  };
  const mockShaper = new FontShaper(mocks);
  assert.equal(mockShaper.supportsGlyphBoundingBox, false);
  const info = mockShaper.openFont(buildMinimalTtf(), { fontSizePx: 16 });
  assert.equal(info.unitsPerEm, 1000);
  assert.equal(mockShaper.glyphBoundingBox('A'), null);
  assert.equal(mockShaper.glyphBoundingBox(65), null);
  assert.equal(mockShaper.getAdvance('A'), 9.5);
  assert.equal(mockShaper.getKerning('A', 'V'), -0.5);
});

test('M525: real system font glyphBoundingBox yields plausible font-unit boxes (skip only when no font present)', async (t) => {
  const candidates = [
    ['C:/Windows/Fonts/arial.ttf', false],
    ...(process.platform === 'win32' ? [] : [
      ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', false],
      ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', false],
    ]),
  ];
  const found = candidates.filter(([p]) => fs.existsSync(p));
  if (found.length === 0) {
    t.skip('no system font found at known Windows/Linux paths');
    return;
  }
  const shaper = await loadFontShaper(WASM_BYTES);
  for (const [fontPath] of found) {
    const meta = shaper.openFont(fs.readFileSync(fontPath), { fontSizePx: 16 });
    const a = shaper.glyphBoundingBox('A');
    const sideBearingSlack = meta.unitsPerEm * 0.1;
    assert.ok(a.xMin >= -sideBearingSlack && a.xMin < a.xMax, `${fontPath} 'A' x range ${JSON.stringify(a)}`);
    assert.ok(a.yMin >= -sideBearingSlack && a.yMax > meta.unitsPerEm * 0.5 && a.yMax <= meta.unitsPerEm * 1.5, `${fontPath} 'A' y range ${JSON.stringify(a)}`);
    const i = shaper.glyphBoundingBox('i');
    assert.ok(i.xMax - i.xMin < a.xMax - a.xMin, `${fontPath} 'A' ink must be wider than 'i' ink`);
    const g = shaper.glyphBoundingBox('g');
    assert.ok(g.yMin < 0 && g.yMax > 0, `${fontPath} 'g' descends below baseline ${JSON.stringify(g)}`);
    const space = (() => {
      try {
        return shaper.glyphBoundingBox(' ');
      } catch (err) {
        return err;
      }
    })();
    assert.ok(
      space === null || (space instanceof GlyphBBoxError && (space.code === GLYPH_BBOX_NO_OUTLINE || space.code === GLYPH_BBOX_NO_GLYPH)),
      `${fontPath} space must have no outline or no glyph mapping`,
    );
  }
});
