import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AirFontShaper, DEFAULT_METRICS_CACHE_LIMIT } from '../../src/air-font/font-shaper.mjs';
import { emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { createAtlasFromManifest, planGlyphAtlas } from '../../tools/air-font-bake/atlas-plan.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';

// M630 K1: four-phase preset consumption. Bake emits `|p{phase}` suffixed keys;
// emitGlyphQuads with phases:4 must select the variant by pen quantization and
// never fall back to another phase (or to the phase-less key).
function phaseManifest(presentPhases) {
  const glyphs = presentPhases.map((p) => ({
    codePoint: 65, char: 'A', phase: p, key: `Sans|400|normal|16|65|p${p}`, page: 0,
    x: p * 12, y: 0, w: 12, h: 14, offsetX: 1, offsetY: -11, baseline: 11,
    bearingX: 1, bearingY: 11, advancePx: 12, advanceCssPx: 12, phaseOffsetPx: p / 4,
  }));
  return {
    pages: [{ pageIndex: 0, width: 128, height: 128, format: 'r8', glyphCount: glyphs.length }],
    glyphs, phases: 4, pageWidth: 128, pageHeight: 128, padding: 2, maxPages: 4,
  };
}

const FONT = { family: 'Sans', weight: 400, style: 'normal', sizePx: 16 };
const lineAt = (x) => [{ baselineY: 20, glyphs: [{ codePoint: 65, x }] }];

test('M630 K1: emitGlyphQuads phases:4 selects the baked variant by pen quantization', () => {
  const atlas = createAtlasFromManifest(phaseManifest([0, 1, 2, 3]));
  // pen 0 -> p0, 0.13 -> p1 (round(0.52)=1), 0.62 -> p2 (round(2.48)=2), 0.9 -> p0 (round(3.6)=4->phase 0)
  const cases = [[0, 0], [0.13, 1], [0.62, 2], [0.37, 1], [0.9, 0]];
  for (const [x, phase] of cases) {
    const q = emitGlyphQuads({ lines: lineAt(x), atlas, font: FONT, phases: 4 });
    assert.equal(q.length, 1, `pen ${x} should emit`);
    assert.equal(q[0].key, `Sans|400|normal|16|65|p${phase}`);
    assert.equal(q[0].u0, (phase * 12) / 128);
  }
  // Negative pen wraps like atlas-plan selectPhase (-0.1 -> phase 0).
  const neg = emitGlyphQuads({ lines: lineAt(-0.1), atlas, font: FONT, phases: 4 });
  assert.equal(neg[0].key, 'Sans|400|normal|16|65|p0');
});

test('M630 K1: missing phase variant stays missing (no fallback); default phases:1 unchanged', () => {
  const atlas = createAtlasFromManifest(phaseManifest([1]));
  // pen 0 selects p0 which was not baked -> missing, never p1.
  assert.equal(emitGlyphQuads({ lines: lineAt(0), atlas, font: FONT, phases: 4 }).length, 0);
  assert.equal(emitGlyphQuads({ lines: lineAt(0.13), atlas, font: FONT, phases: 4 }).length, 1);
  // Default (phases:1) on a four-phase atlas with font: unchanged miss behavior.
  assert.equal(emitGlyphQuads({ lines: lineAt(0.13), atlas, font: FONT }).length, 0);
  // Explicit glyph.key path is unaffected by phases.
  const q = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0, key: 'Sans|400|normal|16|65|p1' }] }],
    atlas, font: FONT, phases: 4,
  });
  assert.equal(q.length, 1);
});

test('M630 K1: real planGlyphAtlas four-phase manifest feeds emitGlyphQuads end-to-end', async () => {
  const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
  const WASM_BYTES = fs.readFileSync(path.join(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm'));
  const font = buildCustomTtf({
    unitsPerEm: 1000, ascender: 800, descender: -200, lineGap: 100, glyph0Advance: 500,
    charAdvances: { A: 600 },
    glyphBoxes: { A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 } },
  });
  const shaper = await loadFontShaper(WASM_BYTES);
  assert.ok(shaper.supportsGlyphBoundingBox);
  const manifest = await planGlyphAtlas({
    fontBytes: font, codePoints: [65], family: 'BakeFixture', weight: 400, style: 'normal',
    sizePx: 20, dpr: 1, phases: 4, pageWidth: 256, pageHeight: 256, padding: 2,
    maxPages: 16, shaperWasmBytes: WASM_BYTES,
  });
  const atlas = createAtlasFromManifest(manifest);
  const bakeFont = { family: 'BakeFixture', weight: 400, style: 'normal', sizePx: 20 };
  const at = (x) => emitGlyphQuads({ lines: [{ baselineY: 30, glyphs: [{ codePoint: 65, x }] }], atlas, font: bakeFont, phases: 4 });
  assert.equal(at(0)[0].key, 'BakeFixture|400|normal|20|65|p0');
  assert.equal(at(0.4)[0].key, 'BakeFixture|400|normal|20|65|p2');
  // Without phases:4 the same atlas + font still misses (historical behavior).
  assert.equal(emitGlyphQuads({ lines: [{ baselineY: 30, glyphs: [{ codePoint: 65, x: 0 }] }], atlas, font: bakeFont }).length, 0);
});

// M630 K3: metricsBySize bound. Mock exports count fs_parse_face calls; the
// per-face record is reached through the handle's private symbol.
function mockShaper(options) {
  let parses = 0;
  const exportsObj = {
    memory: { buffer: new ArrayBuffer(64 * 1024) },
    fs_input_capacity: () => 64 * 1024,
    fs_input_ensure_capacity: () => {},
    fs_input_ptr: () => 0,
    fs_parse_face: () => { parses += 1; return 0; },
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 7,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1100,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 0,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
  };
  const shaper = new AirFontShaper(exportsObj, options);
  return { shaper, parses: () => parses };
}

function faceRecOf(handle) {
  const sym = Object.getOwnPropertySymbols(handle).find((s) => String(s).includes('airFontFaceRecord'));
  assert.ok(sym, 'handle carries the face record symbol');
  return handle[sym];
}

test('M630 K3: metricsBySize is bounded with LRU eviction; 0 disables the bound', () => {
  assert.equal(DEFAULT_METRICS_CACHE_LIMIT, 64);
  const { shaper, parses } = mockShaper({ metricsCacheLimit: 2 });
  const handle = shaper.openFace(new Uint8Array(16), { family: 'M', sizePx: 16 });
  const rec = faceRecOf(handle);
  shaper.getMetrics({ family: 'M', sizePx: 16 }); // fast-path hit + touch
  shaper.getMetrics({ family: 'M', sizePx: 20 });
  shaper.getMetrics({ family: 'M', sizePx: 24 }); // evicts 16 (oldest)
  assert.equal(rec.metricsBySize.size, 2);
  assert.equal(rec.metricsBySize.has(16), false);
  assert.equal(rec.metricsBySize.has(20), true);
  assert.equal(rec.metricsBySize.has(24), true);
  // Touch 20 (currently loaded size is 24, so switch back first) then add 32:
  // 20 must survive, 24 (now oldest) is evicted.
  shaper.getMetrics({ family: 'M', sizePx: 20 });
  shaper.getMetrics({ family: 'M', sizePx: 20 }); // fast-path touch
  shaper.getMetrics({ family: 'M', sizePx: 32 });
  assert.equal(rec.metricsBySize.size, 2);
  assert.equal(rec.metricsBySize.has(20), true);
  assert.equal(rec.metricsBySize.has(32), true);
  assert.equal(rec.metricsBySize.has(24), false);
  assert.ok(parses() >= 4);

  const unbounded = mockShaper({ metricsCacheLimit: 0 });
  const h2 = unbounded.shaper.openFace(new Uint8Array(16), { family: 'M', sizePx: 16 });
  const rec2 = faceRecOf(h2);
  for (const s of [20, 24, 28, 32]) unbounded.shaper.getMetrics({ family: 'M', sizePx: s });
  assert.equal(rec2.metricsBySize.size, 5);
});
