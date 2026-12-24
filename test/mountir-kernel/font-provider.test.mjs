import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  createFontShaperTextProvider,
  createSyntheticAdvanceTable,
  createTextMeasurementProvider,
} from '../../prototypes/mountir/font-metrics-provider.mjs';
import { normalizeTextBundle } from '../../src/lk2/frame.mjs';
import { FontShaper } from '../../src/font-shaper-rs/index.mjs';
import { findSystemFontPath, readFontShaperWasm } from './helpers.mjs';

test('synthetic fixed-advance table provider is self-contained (never skipped) and produces valid M71 text bundles', () => {
  const provider = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const t200 = provider.textBundle('2:00', { fontSize: 20, lineHeight: 24 });
  assert.equal(t200.text, '2:00');
  assert.equal(t200.inline.length, 1);
  assert.deepEqual(t200.inline[0].advances, [12, 6, 12, 12]);
  assert.equal(t200.inline[0].width, 42);
  assert.equal(t200.textMetrics.width, 42);
  assert.equal(t200.fontMetrics.lineBoxHeight, 24);
  // Must pass src/lk2/frame.mjs strict normalizer (same encoder M71 uses).
  const norm = normalizeTextBundle(t200);
  assert.equal(norm.textMetrics.width, 42);

  const adm = provider.measureForSlot('1:59', { fontSize: 20, lineHeight: 24, fixedWidth: 100, intrinsicWidthIsolation: true });
  assert.equal(adm.tier, 1);
  assert.equal(adm.accepted, true);

  const nonIso = provider.measureForSlot('1:59', { fixedWidth: 100, intrinsicWidthIsolation: false });
  assert.equal(nonIso.tier, 2);
  assert.equal(nonIso.accepted, false);
});

test('createTextMeasurementProvider accepts injected font ArrayBuffer + font-shaper wasm bytes (browser-style byte inputs)', async () => {
  const fsWasm = readFontShaperWasm();
  const sysFont = findSystemFontPath();
  if (!sysFont) {
    // Clean clone without system fonts: synthetic fallback remains deterministic and non-throwing.
    const fallback = createTextMeasurementProvider({ mode: 'synthetic' });
    assert.equal(typeof fallback.textBundle, 'function');
    return;
  }
  const fontBuf = fs.readFileSync(sysFont);
  const fontAb = fontBuf.buffer.slice(fontBuf.byteOffset, fontBuf.byteOffset + fontBuf.byteLength);
  const wasmAb = fsWasm.buffer.slice(fsWasm.byteOffset, fsWasm.byteOffset + fsWasm.byteLength);
  const provider = await createTextMeasurementProvider({ fontBytes: fontAb, fontShaperWasmBytes: wasmAb, fontSizePx: 24 });
  assert.equal(provider.kind, 'font-shaper-rs');
  assert.ok(provider.shaper instanceof FontShaper);

  // Open a second size directly via FontShaper API to compare scaled advances
  const direct = new FontShaper((await WebAssembly.instantiate(fsWasm)).instance.exports);
  direct.openFont(fontBuf, { fontSizePx: 24 });
  const directBundle = direct.buildTextBundleAdvances('2:00');
  const shaped = provider.shapeText('2:00', { fontSize: 24 });
  assert.equal(shaped.advances.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(shaped.advances[i] - directBundle.advances[i]) < 1e-4, `advance[${i}] matches FontShaper`);
  }
  const sum = shaped.advances.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(shaped.width - sum) < 1e-3);

  // Scale to fontSize 12 -> half advances
  const half = provider.shapeText('2:00', { fontSize: 12 });
  for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(half.advances[i] - shaped.advances[i] / 2) < 0.01);

  // textBundle passes strict LK2/M71 normalizeTextBundle
  const tb = provider.textBundle('12:34', { fontSize: 24, lineHeight: 32 });
  const norm = normalizeTextBundle(tb);
  assert.equal(norm.text, '12:34');
  assert.ok(Math.abs(norm.textMetrics.width - tb.textMetrics.width) < 1e-6);
});

test('FontShaper system font (OS font directory or AUDIT_TEST_FONT candidates) real advances are non-uniform and L1 admission works', async (t) => {
  const sysFont = findSystemFontPath();
  if (!sysFont) {
    t.skip('system TTF/TTC font not found on this host (synthetic test covers core path without skip)');
    return;
  }
  const provider = await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 });
  const label = provider.shapeText('WWW', { fontSize: 24 });
  const narrow = provider.shapeText('iii', { fontSize: 24 });
  assert.ok(label.width > narrow.width * 2, `proportional font check: W width ${label.width} >> i width ${narrow.width}`);

  // Digits in arial are tabular -> 2:00 and 1:59 have identical advances, so strict M20 width equality ALSO passes!
  const t1 = provider.textBundle('2:00', { fontSize: 24 });
  const t2 = provider.textBundle('1:59', { fontSize: 24 });
  assert.ok(Math.abs(t1.textMetrics.width - t2.textMetrics.width) < 1e-6);

  const admOk = provider.measureForSlot('2:00', { fontSize: 24, lineHeight: 36, fixedWidth: 116, intrinsicWidthIsolation: true });
  assert.equal(admOk.tier, 1);
  const admNotIso = provider.measureForSlot('2:00', { fontSize: 24, lineHeight: 36, fixedWidth: 116, intrinsicWidthIsolation: false });
  assert.equal(admNotIso.tier, 2);
});
