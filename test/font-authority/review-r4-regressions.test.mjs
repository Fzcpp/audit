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

async function fixture() {
  const shaper = await loadFontShaper(WASM_BYTES);
  let fontBytes;
  if (HAS_ARIAL) {
    fontBytes = fs.readFileSync(ARIAL_PATH);
  } else {
    fontBytes = buildCustomTtf({
      unitsPerEm: 1000,
      glyph0Advance: 500,
      charAdvances: { A: 700, V: 700, '0': 600, '1': 600 },
      kernUnits: { 'A,V': -80 },
    });
  }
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
  const rfaKern = encodeRfa1({ codePoints: cps, advances, kernPairs, includeKerning: true, fontHash: shaper.face.fontHash, fontSizePx: 16 });
  const rfaNoKern = encodeRfa1({ codePoints: cps, advances, includeKerning: false, fontHash: shaper.face.fontHash, fontSizePx: 16 });
  return { shaper, fontBytes, cps, advances, kernPairs, rfaKern, rfaNoKern, fontHash: shaper.face.fontHash };
}

function expectCode(code) {
  return (err) => err instanceof FontAuthorityError && (err.code === code || err.reasonCode === code);
}

test('R4 P1-1: measureSlotText rejects on null binding and forces metric fields from resolved binding (never stale slot)', async (t) => {
  const ctx = await fixture();
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);
  const slot = auth.toPenRunSpec('AV');

  // Happy path first: same params -> tier 1 and correct kerned positions matching penRun.
  const penBase = auth.penRun('AV');
  const slotBase = auth.measureSlotText(slot, 'AV');
  assert.equal(slotBase.tier, 1);
  assert.equal(slotBase.fastPath, true);
  assert.equal(slotBase.reason, 'ok');
  assert.ok(Math.abs(slotBase.pen.x[1] - penBase.x[1]) < 1e-6);

  // 1) fontKerning:'none' via deps, slot.fontSpec, and slot top-level all follow resolved binding.
  for (const run of [
    () => auth.measureSlotText(slot, 'AV', { fontKerning: 'none' }),
    () => auth.measureSlotText({ ...slot, fontSpec: { fontKerning: 'none' } }, 'AV'),
    () => auth.measureSlotText({ ...slot, fontKerning: 'none' }, 'AV'),
  ]) {
    const r = run();
    const pen = auth.penRun('AV', {}, { fontKerning: 'none' });
    assert.equal(r.tier, 1, `expected tier 1 for fontKerning none (got ${r.tier} reason ${r.reason})`);
    assert.ok(r.pen && r.pen.x, 'returned result exposes pen positions');
    assert.ok(Math.abs(r.pen.x[1] - pen.x[1]) < 1e-6, `measureSlotText x1 (${r.pen.x[1]}) equals penRun x1 (${pen.x[1]})`);
    if (HAS_ARIAL) assert.ok(Math.abs(r.pen.x[1] - 10.671875) < 1e-5);
  }

  // 2) Hard constraint mismatches via deps or slot.fontSpec must never fall back to slot.advancesRef.
  for (const req of [
    { fontHash: 0x12345678 },
    { fontSizePx: 20 },
    { metricAlgoVersion: 'audit-metrics-WRONG' },
  ]) {
    const expectedCode = req.fontHash ? REJECT_REASONS.FONT_HASH_MISMATCH
      : (req.fontSizePx ? REJECT_REASONS.FONT_SIZE_MISMATCH : REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH);
    for (const r of [
      auth.measureSlotText(slot, 'AV', req),
      auth.measureSlotText({ ...slot, fontSpec: req }, 'AV'),
      auth.measureSlotText({ ...slot, ...req }, 'AV'),
    ]) {
      assert.equal(r.tier, 2, `${JSON.stringify(req)} must return tier 2`);
      assert.equal(r.fastPath, false);
      assert.equal(r.needsLayout, true);
      assert.equal(r.reason, expectedCode);
    }
  }

  // 3) letterSpacingPx via deps:
  // Snapshot without oracle cannot derive -> LETTER_SPACING_MISMATCH matching penRun.
  const lsSlotSnap = auth.measureSlotText(slot, 'AV', { letterSpacingPx: 2 });
  const lsPenSnap = auth.penRun('AV', {}, { letterSpacingPx: 2 });
  assert.equal(lsSlotSnap.tier, 2);
  assert.equal(lsSlotSnap.reason, lsPenSnap.reason);

  // Live face authority CAN derive letterSpacingPx:2 binding: measureSlotText must use binding letterSpacing (2px), not stale slot.letterSpacing=0.
  const liveAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ctx.fontBytes, fontSizePx: 16, letterSpacingPx: 0 });
  const liveSlot = liveAuth.toPenRunSpec('AV');
  assert.equal(liveSlot.letterSpacing, 0, 'toPenRunSpec carries internal letterSpacing=0');
  const liveSlotRes = liveAuth.measureSlotText(liveSlot, 'AV', { letterSpacingPx: 2 });
  const livePenRes = liveAuth.penRun('AV', {}, { letterSpacingPx: 2 });
  assert.equal(liveSlotRes.tier, 1);
  assert.ok(liveSlotRes.pen && livePenRes.x, 'both produce pen coordinates');
  assert.ok(Math.abs(liveSlotRes.pen.x[1] - livePenRes.x[1]) < 1e-6, `live measureSlotText matches live penRun with ls=2 (${liveSlotRes.pen.x[1]} vs ${livePenRes.x[1]})`);
  if (HAS_ARIAL) assert.ok(Math.abs(liveSlotRes.pen.x[1] - 11.484375) < 1e-5, `Arial ls=2 x1 should be 11.484375, got ${liveSlotRes.pen.x[1]}`);

  // 4) Kern-less snapshot requested normal via measureSlotText returns tier 2.
  const authNone = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(authNone.registerSnapshot(ctx.rfaNoKern, { fontSizePx: 16, fontKerning: 'none' }).ok, true);
  const slotNone = authNone.toPenRunSpec('AV');
  for (const r of [
    authNone.measureSlotText(slotNone, 'AV', { fontKerning: 'normal' }),
    authNone.measureSlotText({ ...slotNone, fontKerning: 'normal' }, 'AV'),
    authNone.measureSlotText({ ...slotNone, fontSpec: { fontKerning: 'normal' } }, 'AV'),
  ]) {
    assert.equal(r.tier, 2);
    assert.equal(r.fastPath, false);
    assert.equal(r.reason, REJECT_REASONS.FONT_KERNING_MISMATCH);
  }

  // 5) R1 generation guard preserved: old fontGeneration on slot returns tier 2 font-generation-mismatch.
  const genSlot = { ...slot, fontGeneration: auth.generation + 10 };
  const genRes = auth.measureSlotText(genSlot, 'AV');
  assert.equal(genRes.tier, 2);
  assert.equal(genRes.reason, 'font-generation-mismatch');
  t.diagnostic('measureSlotText matches penRun across all parameter positions');
});

test('R4 P1-2: penRun object form merges 2nd arg maybeFontSpec and 3rd arg maybeOptions without default {} swallowing', async (t) => {
  const ctx = await fixture();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  const p1 = auth.penRun({ text: 'AV' }, { fontKerning: 'none' });
  assert.equal(p1.fastPath, true);
  const baseA = ctx.shaper.getAdvance(65);
  assert.ok(Math.abs(p1.x[1] - baseA) < 1e-5, `penRun({text}, {fontKerning:none}) x1 must be ${baseA}, got ${p1.x[1]}`);

  for (const [req, code] of [
    [{ fontHash: 0x12345678 }, REJECT_REASONS.FONT_HASH_MISMATCH],
    [{ metricAlgoVersion: 'WRONG' }, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH],
    [{ fontSizePx: 20 }, REJECT_REASONS.FONT_SIZE_MISMATCH],
  ]) {
    const r = auth.penRun({ text: 'AV' }, req);
    assert.equal(r.fastPath, false, `${JSON.stringify(req)} in 2nd arg must reject`);
    assert.equal(r.reason, code);
    const r3 = auth.penRun({ text: 'AV' }, req, { letterSpacingPx: 0 });
    // letterSpacing 0 matches binding ls=0, so hard constraint req must still reject.
    assert.equal(r3.fastPath, false);
  }

  const pOverride = auth.penRun({ text: 'AV', fontKerning: 'normal' }, { fontKerning: 'none' });
  assert.ok(Math.abs(pOverride.x[1] - baseA) < 1e-5, '2nd arg overrides top-level object fontKerning');

  const pOuterFontSpec = auth.penRun({ text: 'AV', fontSpec: { fontKerning: 'normal' }, fontKerning: 'normal' }, { fontKerning: 'none' });
  assert.ok(Math.abs(pOuterFontSpec.x[1] - baseA) < 1e-5, '2nd arg overrides nested fontSpec too');

  // 3rd arg overrides 2nd arg: normal wins again -> kerned position.
  const pThirdWins = auth.penRun({ text: 'AV' }, { fontKerning: 'none' }, { fontKerning: 'normal' });
  assert.equal(pThirdWins.fastPath, true);
  const kernAV = ctx.shaper.getKerning(65, 86);
  assert.ok(Math.abs(pThirdWins.x[1] - (baseA + kernAV)) < 1e-5, `3rd arg fontKerning normal overrides 2nd none (expected ${baseA + kernAV}, got ${pThirdWins.x[1]})`);
  if (HAS_ARIAL) {
    assert.ok(Math.abs(p1.x[1] - 10.671875) < 1e-5);
    assert.ok(Math.abs(pThirdWins.x[1] - 9.484375) < 1e-5);
  }
});

test('R4 P1-3: consecutive registerSnapshot switching font A to B makes existing createSlotPacker follow current active binding', async () => {
  const s = await loadFontShaper(WASM_BYTES);
  const fontA = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600, V: 600 }, kernUnits: {} });
  const fontB = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 1000, V: 1000 }, kernUnits: {} });
  s.openFont(fontA, { fontSizePx: 16 });
  const aAdv = s.getAdvance(65);
  const hashA = s.face.fontHash;
  s.openFont(fontB, { fontSizePx: 16 });
  const bAdv = s.getAdvance(65);
  const hashB = s.face.fontHash;
  const rfaA = encodeRfa1({ codePoints: [65, 86], advances: [aAdv, aAdv], kernPairs: [[65, 86, -1]], fontHash: hashA, fontSizePx: 16 });
  const rfaB = encodeRfa1({ codePoints: [65, 86], advances: [bAdv, bAdv], kernPairs: [[65, 86, -1]], fontHash: hashB, fontSizePx: 16 });
  assert.notEqual(aAdv, bAdv);

  for (const withBytes of [false, true]) {
    for (const explicitKeyId of [false, true]) {
      const auth = createFontMetricsAuthority({ fontSizePx: 16 });
      const rA = auth.registerSnapshot(rfaA, {
        fontSizePx: 16,
        fontKerning: 'normal',
        ...(withBytes ? { fontBytes: fontA } : {}),
        ...(explicitKeyId ? { fontKeyId: 1 } : {}),
      });
      assert.equal(rA.ok, true, `regA ok (withBytes=${withBytes})`);

      const pk = auth.createSlotPacker({ target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
      const first = pk.update('AV');
      assert.ok(Math.abs(first.pack.f32[TEX_FLOATS + T_INDEX.X0] - (aAdv - 1)) < 1e-4);

      const rB = auth.registerSnapshot(rfaB, {
        fontSizePx: 16,
        fontKerning: 'normal',
        ...(withBytes ? { fontBytes: fontB } : {}),
        ...(explicitKeyId ? { fontKeyId: 1 } : {}),
      });
      assert.equal(rB.ok, true, `regB ok: ${rB.reasonCode}`);

      const penB = auth.penRun('AV');
      const after = pk.update('AV');
      assert.notEqual(after.reason, 'same-value', 'switching font bytes must invalidate previous cached pen positions');
      assert.ok(Math.abs(after.pack.f32[TEX_FLOATS + T_INDEX.X0] - penB.x[1]) < 1e-5, `packer x1 (${after.pack.f32[TEX_FLOATS + T_INDEX.X0]}) must equal current penRun x1 (${penB.x[1]}) for withBytes=${withBytes} explicitFk=${explicitKeyId}`);
      assert.ok(Math.abs(after.pack.f32[TEX_FLOATS + T_INDEX.X0] - (bAdv - 1)) < 1e-4, `packer uses font B kerned advance ${bAdv - 1}, not A's ${aAdv - 1}`);
    }
  }

  // Also cover: bindFontFace(A) -> registerSnapshot(B with fontBytes) — when authority currently bound to live face A,
  // R1 active-face binding contract holds or switches cleanly; verify activeBinding.fontHash, _activeFace, and packer agree.
  const authMixed = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontSizePx: 16 });
  authMixed.registerSnapshot(rfaA, { fontSizePx: 16, fontBytes: fontA });
  const pk2 = authMixed.createSlotPacker({ target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
  pk2.update('AV');
  const rb2 = authMixed.registerSnapshot(rfaB, { fontSizePx: 16, fontBytes: fontB });
  assert.equal(rb2.ok, true);
  const penMixed = authMixed.penRun('AV');
  const pkRes = pk2.update('AV');
  assert.ok(Math.abs(pkRes.pack.f32[TEX_FLOATS + T_INDEX.X0] - penMixed.x[1]) < 1e-5);
});

test('R4 P1-4: createSlotPacker per-call letterSpacingPx/fontKeyId/fontSizePx obey binding contract rather than leaking to M53', async (t) => {
  const ctx = await fixture();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  const cpu = new Float32Array(32 * TEX_FLOATS);
  const pk = auth.createSlotPacker({ fontKerning: 'normal', target: cpu });
  assert.throws(
    () => pk.update('AV', { letterSpacingPx: 2 }),
    expectCode(REJECT_REASONS.LETTER_SPACING_MISMATCH),
    'snapshot-only packer update with ls=2 throws LETTER_SPACING_MISMATCH',
  );

  // Subsequent normal update unaffected by failed call.
  const okRes = pk.update('AV');
  const baseA = ctx.shaper.getAdvance(65);
  const kernAV = ctx.shaper.getKerning(65, 86);
  assert.ok(Math.abs(okRes.pack.f32[TEX_FLOATS + T_INDEX.X0] - (baseA + kernAV)) < 1e-4, 'normal update after failed ls=2 call still outputs kerned positions');

  // fontKeyId:999 does not cause glyph lookup by 999 producing wrong advance — forced to targetBinding.fontKeyId.
  const fkOverride = pk.update('AV', { fontKeyId: 999 });
  assert.equal(fkOverride.count, 2);
  assert.ok(Math.abs(fkOverride.pack.f32[TEX_FLOATS + T_INDEX.X0] - (baseA + kernAV)) < 1e-4, 'fontKeyId override cannot force different glyph metrics');

  // Live face with ls=2 derivation: packer output x1 equals penRun('AV', { letterSpacingPx: 2 }) penX.
  const liveAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ctx.fontBytes, fontSizePx: 16, letterSpacingPx: 0 });
  const livePk = liveAuth.createSlotPacker({ target: new Float32Array(32 * TEX_FLOATS), maxGlyphs: 8 });
  const livePkRes = livePk.update('AV', { letterSpacingPx: 2 });
  const livePen = liveAuth.penRun('AV', {}, { letterSpacingPx: 2 });
  assert.ok(Math.abs(livePkRes.pack.f32[TEX_FLOATS + T_INDEX.X0] - livePen.x[1]) < 1e-4, `live packer x1 (${livePkRes.pack.f32[TEX_FLOATS + T_INDEX.X0]}) matches live penRun x1 (${livePen.x[1]}) for ls=2`);
});
