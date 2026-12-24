import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority, FontAuthorityError, REJECT_REASONS } from '../../src/font-authority/index.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { TEX_FLOATS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const ARIAL_PATH = 'C:/Windows/Fonts/arial.ttf';
const HAS_ARIAL = fs.existsSync(ARIAL_PATH);

async function loadFontAndRfa(fontBytes) {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  const cps = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);
  const advances = Array.from(shaper.getAdvances(cps));
  const kernPairs = [];
  for (const l of cps) {
    for (const r of cps) {
      const k = shaper.getKerning(l, r);
      if (k !== 0) kernPairs.push([l, r, k]);
    }
  }
  const rfa = encodeRfa1({
    codePoints: cps,
    advances,
    kernPairs,
    includeKerning: true,
    fontHash: shaper.face.fontHash,
    fontSizePx: 16,
  });
  return { shaper, fontBytes, rfa, fontHash: shaper.face.fontHash };
}

test('R5 P1-1: createSlotPacker with fontKeyId / fontHash / fontSpec / ...authorityId works on both snapshot and live-face authorities; wrong fontHash rejects', async (t) => {
  const fontBytes = HAS_ARIAL ? fs.readFileSync(ARIAL_PATH) : buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 700, V: 700 }, kernUnits: { 'A,V': -80 } });
  const { shaper, rfa } = await loadFontAndRfa(fontBytes);

  const liveAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes, fontSizePx: 16, fontKerning: 'normal' });
  const snapAuth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(snapAuth.registerSnapshot(rfa, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  for (const [label, auth] of [['live-face', liveAuth], ['rfa-snapshot', snapAuth]]) {
    const expectedPen = auth.penRun('AV').x[1];
    const builders = [
      () => ({ fontKeyId: auth.activeBinding.fontKeyId }),
      () => ({ fontHash: auth.authorityId.fontHash }),
      () => ({ fontSpec: { fontKerning: 'normal' } }),
      () => ({ ...auth.authorityId }),
      () => ({ fontKeyId: auth.activeBinding.fontKeyId, fontSizePx: 16, letterSpacingPx: 0 }),
    ];
    for (const makeOpts of builders) {
      const opts = { ...makeOpts(), target: new Float32Array(32 * TEX_FLOATS) };
      const pk = auth.createSlotPacker(opts);
      const res = pk.update('AV');
      assert.equal(res.count, 2, `${label} packer writes 2 glyphs`);
      assert.ok(Math.abs(pk.f32[TEX_FLOATS + T_INDEX.X0] - expectedPen) < 1e-5, `${label} packer x1 (${pk.f32[TEX_FLOATS + T_INDEX.X0]}) matches penRun (${expectedPen}) for ${JSON.stringify(Object.keys(opts))}`);
    }

    assert.throws(
      () => auth.createSlotPacker({ fontHash: 0x12345678, target: new Float32Array(32 * TEX_FLOATS) }),
      (err) => err instanceof FontAuthorityError && err.code === REJECT_REASONS.FONT_HASH_MISMATCH,
      `${label} rejects mismatched explicit fontHash with FONT_HASH_MISMATCH`,
    );
  }
  if (HAS_ARIAL) assert.ok(Math.abs(snapAuth.penRun('AV').x[1] - 9.484375) < 1e-5);
});

test('R5 P1-2: packer without explicit letterSpacing follows active letterSpacing changes on bindFontFace (0->2, 2->0, cross-font with ls=2)', async (t) => {
  const fontABytes = HAS_ARIAL ? fs.readFileSync(ARIAL_PATH) : buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 700, V: 700 }, kernUnits: { 'A,V': -80 } });
  const fontBBytes = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 1000, V: 1000 }, kernUnits: { 'A,V': -50 } });

  // Scenario 1: ls 0 -> 2 via bindFontFace, old packer follows.
  const a1 = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontABytes, fontSizePx: 16, letterSpacingPx: 0 });
  const pk1 = a1.createSlotPacker({ target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
  pk1.update('AV');
  a1.bindFontFace(fontABytes, { fontSizePx: 16, letterSpacingPx: 2 });
  const r1 = pk1.update('AV');
  const pen1 = a1.penRun('AV').x[1];
  assert.notEqual(r1.reason, 'same-value', '0->2 must not return same-value');
  assert.ok(Math.abs(pk1.f32[TEX_FLOATS + T_INDEX.X0] - pen1) < 1e-5, `0->2 packer x1 (${pk1.f32[TEX_FLOATS + T_INDEX.X0]}) matches penRun (${pen1})`);
  const plan1 = a1.buildPenInstancePlan('AV', {}, { slotPacker: pk1 });
  assert.ok(plan1.maxAdvanceDeltaPx === 0 || Math.abs(plan1.maxAdvanceDeltaPx) < 1e-4, `plan layout vs draw pen origins align (maxAdvanceDeltaPx=${plan1.maxAdvanceDeltaPx}, penRunX=${plan1.penRunX}, texPenOriginX=${plan1.texPenOriginX})`);
  assert.equal(plan1.maxAdvanceDeltaPx, 0);

  // Scenario 2: ls 2 -> 0.
  a1.bindFontFace(fontABytes, { fontSizePx: 16, letterSpacingPx: 2 });
  pk1.update('AV');
  assert.ok(Math.abs(pk1.f32[TEX_FLOATS + T_INDEX.X0] - a1.penRun('AV').x[1]) < 1e-5);
  a1.bindFontFace(fontABytes, { fontSizePx: 16, letterSpacingPx: 0 });
  pk1.update('AV');
  assert.ok(Math.abs(pk1.f32[TEX_FLOATS + T_INDEX.X0] - a1.penRun('AV').x[1]) < 1e-5);
  if (HAS_ARIAL) {
    assert.ok(Math.abs(pk1.f32[TEX_FLOATS + T_INDEX.X0] - 9.484375) < 1e-5);
  }

  // Scenario 3: cross-font A (ls=0) -> B (ls=2).
  const a2 = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontABytes, fontSizePx: 16, letterSpacingPx: 0 });
  const pk2 = a2.createSlotPacker({ target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
  pk2.update('AV');
  a2.bindFontFace(fontBBytes, { fontSizePx: 16, letterSpacingPx: 2 });
  pk2.update('AV');
  const penB = a2.penRun('AV').x[1];
  assert.ok(Math.abs(pk2.f32[TEX_FLOATS + T_INDEX.X0] - penB) < 1e-5, `cross-font ls=2 packer x1 (${pk2.f32[TEX_FLOATS + T_INDEX.X0]}) matches penRun (${penB})`);

  // Scenario 4: explicitly locked letterSpacingPx in createSlotPacker is respected as fixed constraint (0 stays 0 even after active ls changes; mismatch throws when not derivable).
  const aFixed = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontABytes, fontSizePx: 16, letterSpacingPx: 0 });
  const pkFixed0 = aFixed.createSlotPacker({ letterSpacingPx: 0, target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
  pkFixed0.update('AV');
  const fixedBaseline = pkFixed0.f32[TEX_FLOATS + T_INDEX.X0];
  aFixed.bindFontFace(fontABytes, { fontSizePx: 16, letterSpacingPx: 2 });
  pkFixed0.update('AV');
  assert.ok(Math.abs(pkFixed0.f32[TEX_FLOATS + T_INDEX.X0] - fixedBaseline) < 1e-5, 'explicitly locked letterSpacingPx:0 keeps its own fixed letterSpacing binding');

  t.diagnostic(`P1-2 checks passed: pen1=${pen1}, penB=${penB}`);
});

test('R5 note: measureSlotText preserves slot.fontMetricsRev so M26 detects metrics-rev-mismatch', async (t) => {
  const fontBytes = HAS_ARIAL ? fs.readFileSync(ARIAL_PATH) : buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 700, V: 700 }, kernUnits: { 'A,V': -80 } });
  const { rfa } = await loadFontAndRfa(fontBytes);
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(rfa, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);
  const slot = auth.toPenRunSpec('AV');
  assert.ok(auth.metricsRev !== 999, 'sanity current metricsRev != 999');

  const res = auth.measureSlotText({ ...slot, metricsRev: auth.metricsRev, fontMetricsRev: 999 }, 'AV');
  assert.equal(res.tier, 2, 'fontMetricsRev=999 must trigger tier 2, not tier 1');
  assert.equal(res.reason, 'metrics-rev-mismatch');

  // Valid fontMetricsRev matching current metricsRev still passes L1.
  const okRes = auth.measureSlotText({ ...slot, fontMetricsRev: auth.metricsRev }, 'AV');
  assert.equal(okRes.tier, 1);
});
