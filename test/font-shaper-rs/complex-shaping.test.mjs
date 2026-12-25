import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FontShaperError, UnsupportedShapingError, loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createFontShaperAdvanceProvider } from '../../src/font-shaper-rs/l1-bridge.mjs';
import { measureSlotText, penRun } from '../../src/text-l1/pen-run.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);

function ligaFont() {
  return buildCustomTtf({
    unitsPerEm: 1000,
    glyph0Advance: 500,
    charAdvances: { A: 600, V: 620, '\u0301': 450 },
    kernUnits: { '65,769': -100, '65,86': -50 },
    gsubLigature: true,
  });
}

test('M124: FontShaper.checkShaping agrees with Rust (41 ligature / 0 ok)', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  assert.deepEqual(shaper.checkShaping([65, 86]), { code: 41, ok: false, reason: 'unsupported-ligature' });
  assert.deepEqual(shaper.checkShaping([86, 65]), { code: 0, ok: true, reason: 'ok' });
  assert.deepEqual(shaper.checkShaping([65]), { code: 0, ok: true, reason: 'ok' });
  assert.deepEqual(shaper.checkShaping([]), { code: 0, ok: true, reason: 'ok' });
});

test('M124: buildTextBundleAdvances rejects ligature by default, strict:false keeps legacy sum', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  assert.throws(() => shaper.buildTextBundleAdvances('AV'), (err) => {
    assert.ok(err instanceof UnsupportedShapingError);
    assert.ok(err instanceof FontShaperError);
    assert.equal(err.code, 41);
    assert.equal(err.shapingCode, 41);
    assert.equal(err.reason, 'unsupported-ligature');
    return true;
  });
  const legacy = shaper.buildTextBundleAdvances('AV', { strict: false });
  assert.equal(legacy.advances.length, 2);
  assert.ok(Math.abs(legacy.advances[0] - 9.6) < 1e-4);
});

test('M124: combining mark advance is 0 and kern is suppressed at every layer', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  assert.equal(shaper.getAdvance(0x0301), 0);
  assert.equal(shaper.getKerning(65, 0x0301), 0);
  assert.equal(shaper.getKerning(0x0301, 65), 0);

  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    assert.equal(provider.resolveBaseAdvance(3, 0x0301), 0);
    assert.equal(provider.kerningResolver(3, 65, 0x0301), 0);
    const run = provider.measureRun('A\u0301', { fontKeyId: 3, fontSizePx: 16 });
    assert.equal(run.ok, true);
    assert.equal(run.baseAdvances[1], 0);
    assert.ok(Math.abs(run.width - 9.6) < 1e-4);
  } finally {
    provider.dispose();
  }
});

test('M124: unsupported cmap formats are rejected (code 9) without crashing', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  for (const format of [0, 6]) {
    const ttf = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600 }, cmapFormat: format });
    assert.throws(() => shaper.openFont(ttf, { fontSizePx: 16 }), (err) => {
      assert.ok(err instanceof FontShaperError);
      assert.equal(err.code, 9);
      return true;
    });
    const res = shaper.tryOpenFont(ttf, { fontSizePx: 16 });
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, 9);
  }
  // Format 4 still opens cleanly afterwards.
  shaper.openFont(ligaFont(), { fontSizePx: 16 });
  assert.ok(Math.abs(shaper.getAdvance(65) - 9.6) < 1e-4);
});

test('M124: bridge measureRun reports unsupported-shaping and whole-text provider returns NaN', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    const run = provider.measureRun('AV', { fontKeyId: 3, fontSizePx: 16 });
    assert.equal(run.ok, false);
    assert.equal(run.reason, 'unsupported-shaping');
    assert.equal(run.shapingCode, 41);
    assert.equal(run.shapingReason, 'unsupported-ligature');
    assert.ok(Number.isNaN(run.width));
    assert.ok(Number.isNaN(provider('AV', { fontKeyId: 3, fontSizePx: 16 })));
    // Non-ligature direction still measures.
    const okRun = provider.measureRun('VA', { fontKeyId: 3, fontSizePx: 16 });
    assert.equal(okRun.ok, true);
    assert.ok(Number.isFinite(okRun.width));
    // Bundle building must fail rather than emit wrong advances.
    assert.throws(() => provider.buildTextBundle('AV', { fontKeyId: 3, fontSizePx: 16 }), /unsupported-shaping/);
  } finally {
    provider.dispose();
  }
});

test('M124: L1 admission never reports ligature sequences as tier 1 (penRun / measureSlotText)', () => {
  const provider = createFontShaperAdvanceProvider({ wasmBytes: WASM_BYTES, fontBytes: ligaFont(), fontKey: 'liga', fontKeyId: 3, fontSizePx: 16 });
  try {
    // toPenRunSpec pre-check poisons the ref so penRun falls to tier 2.
    const spec = provider.toPenRunSpec('AV', { fontKeyId: 3, whiteSpace: 'nowrap', intrinsicWidthIsolation: true });
    const pen = penRun(spec);
    assert.equal(pen.tier, 2);
    assert.equal(pen.fastPath, false);
    const slot = measureSlotText({ fontKeyId: 3, ...provider.toPenRunSpec('AV', { whiteSpace: 'nowrap', intrinsicWidthIsolation: true }) }, 'AV');
    assert.equal(slot.tier, 2);
    assert.equal(slot.needsLayout, true);
    // Control: a sequence the font does not substitute stays tier 1.
    const okPen = penRun(provider.toPenRunSpec('VA', { fontKeyId: 3, whiteSpace: 'nowrap', intrinsicWidthIsolation: true }));
    assert.equal(okPen.tier, 1);
    assert.equal(okPen.fastPath, true);
  } finally {
    provider.dispose();
  }
});
