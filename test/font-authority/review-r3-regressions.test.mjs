import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority, REJECT_REASONS } from '../../src/font-authority/index.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { TEX_FLOATS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const ARIAL_PATH = 'C:/Windows/Fonts/arial.ttf';
const HAS_ARIAL = fs.existsSync(ARIAL_PATH);

async function loadTestFontContext() {
  const shaper = await loadFontShaper(WASM_BYTES);
  let fontBytes;
  if (HAS_ARIAL) {
    fontBytes = fs.readFileSync(ARIAL_PATH);
    shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  } else {
    fontBytes = buildCustomTtf({
      unitsPerEm: 1000,
      glyph0Advance: 500,
      charAdvances: { A: 700, V: 700, '0': 600, '1': 600 },
      kernUnits: { 'A,V': -80 },
    });
    shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  }
  const cps = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);
  const advances = Array.from(shaper.getAdvances(cps));
  const kernPairs = [];
  for (const l of cps) {
    for (const r of cps) {
      const k = shaper.getKerning(l, r);
      if (k !== 0) kernPairs.push([l, r, k]);
    }
  }
  const rfaKern = encodeRfa1({
    codePoints: cps,
    advances,
    kernPairs,
    includeKerning: true,
    fontHash: shaper.face.fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });
  const rfaNoKern = encodeRfa1({
    codePoints: cps,
    advances,
    includeKerning: false,
    fontHash: shaper.face.fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });
  return { shaper, fontBytes, cps, advances, kernPairs, rfaKern, rfaNoKern, fontHash: shaper.face.fontHash };
}

function syncGpuFromDirty(cpu, gpu, dirtyRanges) {
  for (const item of dirtyRanges) {
    const s = Array.isArray(item) ? item[0] : item.start;
    const e = Array.isArray(item) ? item[1] : item.end;
    for (let b = s; b < e; b += 4) gpu[b >>> 2] = cpu[b >>> 2];
  }
}

test('R3 P1-1A: kern-less rfa1 rejects 3rd-arg fontKerning normal on penRun/buildTextBundle/buildPenInstancePlan (incl strictRoute)', async () => {
  const ctx = await loadTestFontContext();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaNoKern, { fontSizePx: 16, fontKerning: 'none' }).ok, true);

  for (const reqKern of ['normal', 'auto']) {
    const pen = auth.penRun('AV', {}, { fontKerning: reqKern });
    assert.equal(pen.fastPath, false, `3rd-arg fontKerning:${reqKern} must not yield fastPath:true on kern-less snapshot`);
    assert.equal(pen.needsLayout, true);

    const bundle = auth.buildTextBundle('AV', {}, { fontKerning: reqKern });
    assert.equal(bundle.ok, false, `buildTextBundle 3rd-arg fontKerning:${reqKern} must return ok:false`);
    assert.equal(bundle.reasonCode, REJECT_REASONS.FONT_KERNING_MISMATCH);

    const planStrict = auth.buildPenInstancePlan('AV', {}, { fontKerning: reqKern, strictRoute: true });
    assert.equal(planStrict.ok, false, `strictRoute with 3rd-arg fontKerning:${reqKern} must return ok:false`);
    const planLoose = auth.buildPenInstancePlan('AV', {}, { fontKerning: reqKern });
    assert.ok(!(planLoose.ok && planLoose.coherent), 'non-strict plan must not claim ok && coherent:true for failed kerning match');
  }
});

test('R3 P1-1B: kern-bearing normal snapshot 3rd-arg fontKerning none produces matching layout & draw positions (no 1.1875px split)', async (t) => {
  const ctx = await loadTestFontContext();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  const baseA = ctx.shaper.getAdvance('A'.codePointAt(0));
  const kernAV = ctx.shaper.getKerning(65, 86);
  assert.ok(Math.abs(kernAV) > 0.5, `fixture/arial kern(AV) non-zero (${kernAV})`);

  const pen = auth.penRun('AV', {}, { fontKerning: 'none' });
  assert.equal(pen.fastPath, true);
  assert.ok(Math.abs(pen.x[1] - baseA) < 1e-4, `3rd-arg none penRun x1 must equal base advance ${baseA}, got ${pen.x[1]}`);

  const bundle = auth.buildTextBundle('AV', {}, { fontKerning: 'none', strict: true });
  assert.equal(bundle.ok, true);
  assert.ok(Math.abs(bundle.advances[0] - baseA) < 1e-4);

  const plan = auth.buildPenInstancePlan('AV', {}, { fontKerning: 'none' });
  assert.equal(plan.coherent, true, `layout and draw must be coherent on same binding, got maxAdvanceDeltaPx=${plan.maxAdvanceDeltaPx}`);
  assert.ok(plan.maxAdvanceDeltaPx < 0.01, `maxAdvanceDeltaPx must be <0.01, got ${plan.maxAdvanceDeltaPx}`);
  assert.deepEqual(plan.penRunX, plan.texPenOriginX, 'penRunX and texPenOriginX are elementwise identical');
  if (HAS_ARIAL) {
    assert.ok(Math.abs(plan.penRunX[1] - 10.671875) < 1e-4, 'Arial base advance at 16px = 10.671875');
    assert.ok(Math.abs(auth.penRun('AV', {}, { fontKerning: 'normal' }).x[1] - 9.484375) < 1e-4, 'Arial kerned advance at 16px = 9.484375');
  }
  t.diagnostic(`3rd-arg none penRunX1=${plan.penRunX[1]} texPenOriginX1=${plan.texPenOriginX[1]} maxAdvanceDeltaPx=${plan.maxAdvanceDeltaPx}`);
});

test('R3 P1-1C: fontHash / metricAlgoVersion / fontSizePx in 3rd-arg options or outer object spec match 2nd-arg strict rejection', async () => {
  const ctx = await loadTestFontContext();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);
  const fk = auth.activeBinding.fontKeyId;

  // fontHash
  const hash2nd = auth.penRun('AV', { fontHash: 0x12345678 });
  const hash3rd = auth.penRun('AV', {}, { fontHash: 0x12345678 });
  const hashOuter = auth.penRun({ text: 'AV', fontSpec: { fontKeyId: fk }, fontHash: 0x12345678 });
  assert.equal(hash2nd.fastPath, false);
  assert.equal(hash3rd.fastPath, false);
  assert.equal(hashOuter.fastPath, false);
  assert.equal(hash3rd.reason, REJECT_REASONS.FONT_HASH_MISMATCH);
  assert.equal(hashOuter.reason, REJECT_REASONS.FONT_HASH_MISMATCH);

  // metricAlgoVersion
  const algo2nd = auth.penRun('AV', { metricAlgoVersion: 'audit-metrics-WRONG' });
  const algo3rd = auth.penRun('AV', {}, { metricAlgoVersion: 'audit-metrics-WRONG' });
  const algoOuter = auth.penRun({ text: 'AV', fontSpec: { fontKeyId: fk }, metricAlgoVersion: 'audit-metrics-WRONG' });
  for (const p of [algo2nd, algo3rd, algoOuter]) {
    assert.equal(p.fastPath, false);
    assert.equal(p.reason, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH);
  }

  // fontSizePx
  const size2nd = auth.penRun('AV', { fontSizePx: 20 });
  const size3rd = auth.penRun('AV', {}, { fontSizePx: 20 });
  const sizeOuter = auth.penRun({ text: 'AV', fontSpec: { fontKeyId: fk }, fontSizePx: 20 });
  for (const p of [size2nd, size3rd, sizeOuter]) {
    assert.equal(p.fastPath, false);
    assert.equal(p.reason, REJECT_REASONS.FONT_SIZE_MISMATCH);
  }

  // Plan/bundle 3rd-arg hash mismatch also rejected.
  assert.equal(auth.buildPenInstancePlan('AV', {}, { fontHash: 0x12345678 }).ok, false);
  assert.equal(auth.buildTextBundle('AV', {}, { fontHash: 0x12345678 }).ok, false);
});

test('R3 P1-1D: letterSpacingPx in 3rd-arg is routed and matched consistently (no silent drop or per-path mismatch)', async (t) => {
  const ctx = await loadTestFontContext();
  const authNoOracle = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(authNoOracle.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  // Snapshot-only without oracle: cannot re-derive a different letterSpacing binding -> reject cleanly and route non-l1-direct.
  const penLs = authNoOracle.penRun('AV', {}, { letterSpacingPx: 2 });
  assert.equal(penLs.fastPath, false, 'snapshot letterSpacing mismatch on 3rd arg must not silently add 2px in penRun only');
  const planLsStrict = authNoOracle.buildPenInstancePlan('AVA', {}, { letterSpacingPx: 2, strictRoute: true });
  assert.equal(planLsStrict.ok, false, 'strictRoute plan with 3rd-arg letterSpacingPx:2 rejects instead of ignoring it');

  // With fontBytes oracle (live face): derived letterSpacing=2 binding exists, and penRun + plan agree, while routeFor sees non-zero letterSpacing.
  const liveAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ctx.fontBytes, fontSizePx: 16, letterSpacingPx: 0 });
  const lsRoute = liveAuth.routeFor('AVA', {}, { letterSpacingPx: 2 });
  assert.notEqual(lsRoute.route, 'l1-direct', 'routeFor sees 3rd-arg letterSpacingPx:2 and routes non-l1-direct');
  const livePenLs = liveAuth.penRun('AV', {}, { letterSpacingPx: 2 });
  if (livePenLs.fastPath) {
    const base0 = ctx.shaper.getAdvance('A'.codePointAt(0));
    const kern0 = ctx.shaper.getKerning('A'.codePointAt(0), 'V'.codePointAt(0));
    assert.ok(Math.abs(livePenLs.x[1] - (base0 + kern0 + 2)) < 1e-4, `derived letterSpacing=2 penRun uses binding letterSpacing 2px plus kern (x1=${livePenLs.x[1]})`);
  }
  const livePlanStrict = liveAuth.buildPenInstancePlan('AVA', {}, { letterSpacingPx: 2, strictRoute: true });
  assert.equal(livePlanStrict.ok, false, 'strictRoute with non-zero letterSpacingPx:2 returns ok:false consistently with route');
  t.diagnostic(`letterSpacing 3rd arg consistency verified (route=${lsRoute.route})`);
});

test('R3 P1-2A: three consecutive packer updates AVAV normal -> AVAV none -> AV default leave zero tail alpha in CPU and dirtyRanges-synced GPU', async (t) => {
  const ctx = await loadTestFontContext();
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(ctx.rfaKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  for (const slotByteOffsetInPool of [0, 256]) {
    const poolBytes = 16 * 1024;
    const cpu = new Float32Array(poolBytes / 4);
    const gpu = new Float32Array(poolBytes / 4);
    // Put sentinel in neighbor slot BEFORE slotByteOffsetInPool so we prove tail clear never touches it.
    for (let i = 0; i < slotByteOffsetInPool / 4; i += 1) cpu[i] = gpu[i] = -77;

    const pk = auth.createSlotPacker({
      fontKerning: 'normal',
      slotByteOffsetInPool,
      poolByteOffset: 0,
      maxGlyphs: 16,
      target: cpu,
    });

    const readAlpha = (arr) => Array.from({ length: 4 }, (_, i) => arr[(slotByteOffsetInPool / 4) + i * TEX_FLOATS + T_INDEX.A]);
    const readX0 = () => Array.from({ length: 4 }, (_, i) => +cpu[(slotByteOffsetInPool / 4) + i * TEX_FLOATS + T_INDEX.X0].toFixed(3));

    const r1 = pk.update('AVAV');
    syncGpuFromDirty(cpu, gpu, r1.dirtyRanges);
    assert.equal(r1.count, 4);
    assert.deepEqual(readAlpha(cpu), [1, 1, 1, 1]);
    assert.deepEqual(readAlpha(gpu), [1, 1, 1, 1]);

    const r2 = pk.update('AVAV', { fontKerning: 'none' });
    syncGpuFromDirty(cpu, gpu, r2.dirtyRanges);
    assert.equal(r2.count, 4);
    assert.deepEqual(readAlpha(gpu), [1, 1, 1, 1]);
    const kernStep = ctx.shaper.getKerning(65, 86);
    const baseA = ctx.shaper.getAdvance(65);
    assert.ok(Math.abs(readX0()[1] - baseA) < 1e-3, `step 2 x1 should be un-kerned base ${baseA}`);

    const r3 = pk.update('AV');
    syncGpuFromDirty(cpu, gpu, r3.dirtyRanges);
    assert.equal(r3.count, 2);
    assert.deepEqual(readAlpha(cpu), [1, 1, 0, 0], `CPU tail alphas must be 0 at offset ${slotByteOffsetInPool}, got ${readAlpha(cpu)}`);
    assert.deepEqual(readAlpha(gpu), [1, 1, 0, 0], `GPU tail alphas must be 0 via dirtyRanges at offset ${slotByteOffsetInPool}, got ${readAlpha(gpu)}`);
    assert.equal(r3.dirtyRanges.some(([s, e]) => s < slotByteOffsetInPool + 2 * 128 + 4 && e > slotByteOffsetInPool + 2 * 128 + 4) || r3.dirtyRanges.some(([s, e]) => s <= slotByteOffsetInPool + 2 * 128 && e >= slotByteOffsetInPool + 4 * 128), true, 'dirtyRanges cover tail instances 3 and 4');
    assert.ok(Math.abs(readX0()[1] - (baseA + kernStep)) < 1e-3, 'front glyphs have kern applied after returning to default');

    // Full CPU vs GPU buffer equality on all slot bytes, and sentinels untouched.
    assert.deepEqual(Array.from(gpu.subarray(0, slotByteOffsetInPool / 4)), Array.from(cpu.subarray(0, slotByteOffsetInPool / 4)), 'slot-before bytes untouched');
    for (let i = 0; i < cpu.length; i += 1) {
      if (i < slotByteOffsetInPool / 4) continue;
      assert.equal(gpu[i], cpu[i], `gpu[${i}] matches cpu[${i}] after dirtyRanges sync`);
    }
    t.diagnostic(`slotByteOffsetInPool=${slotByteOffsetInPool}: step3 alphas=${JSON.stringify(readAlpha(gpu))}, dirtyRanges=${JSON.stringify(r3.dirtyRanges)}`);
  }
});

test('R3 P1-2B: letterSpacingPx switch tail cleanup and read-only getters do not revert inner kern mode', async (t) => {
  const ctx = await loadTestFontContext();
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ctx.fontBytes, fontSizePx: 16, letterSpacingPx: 0 });
  const kernAV = ctx.shaper.getKerning(65, 86);

  const cpu = new Float32Array(64 * TEX_FLOATS);
  const gpu = new Float32Array(64 * TEX_FLOATS);
  const pk = auth.createSlotPacker({ fontKerning: 'normal', slotByteOffsetInPool: 0, maxGlyphs: 16, target: cpu });

  // LetterSpacing variant (评审第 4 点).
  const r1 = pk.update('AVAV');
  syncGpuFromDirty(cpu, gpu, r1.dirtyRanges);
  assert.equal(r1.count, 4);

  // Switch to letterSpacingPx:2 (only valid on live face where derived binding exists).
  const r2 = pk.update('AVAV', { letterSpacingPx: 2 });
  syncGpuFromDirty(cpu, gpu, r2.dirtyRanges);
  const x1AfterLs = cpu[TEX_FLOATS + T_INDEX.X0];
  assert.ok(Math.abs(x1AfterLs - (ctx.shaper.getAdvance(65) + kernAV + 2)) < 1e-3, `letterSpacingPx:2 applied in packer (x1=${x1AfterLs})`);

  // Read getters multiple times: must NOT revert inner kern/size/letterSpacing back to base options.
  const gInner1 = pk.inner;
  const f32Ref = pk.f32;
  const gInner2 = pk.inner;
  assert.equal(gInner1, gInner2, 'read-only getters return the current inner without rebuilding');
  assert.equal(pk.f32, f32Ref);

  // Same text with no overrides reverts to base letterSpacing 0 (default from initial packer options) cleanly, or keep explicit 2 and switch text:
  const r3 = pk.update('AV', { letterSpacingPx: 2 });
  syncGpuFromDirty(cpu, gpu, r3.dirtyRanges);
  assert.equal(r3.count, 2);
  assert.equal(cpu[2 * TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(cpu[3 * TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(gpu[2 * TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(gpu[3 * TEX_FLOATS + T_INDEX.A], 0);
  assert.ok(Math.abs(cpu[TEX_FLOATS + T_INDEX.X0] - x1AfterLs) < 1e-5, 'same letterSpacingPx:2 preserved in front glyph positions');

  // Now switch fontKerning without specifying letterSpacingPx on base: base packer letterSpacing is 0, kern none -> x1 = baseA.
  const r4 = pk.update('AV', { fontKerning: 'none' });
  syncGpuFromDirty(cpu, gpu, r4.dirtyRanges);
  assert.ok(Math.abs(cpu[TEX_FLOATS + T_INDEX.X0] - ctx.shaper.getAdvance(65)) < 1e-3, 'fontKerning none packer update uses no kern');
  assert.equal(gpu[2 * TEX_FLOATS + T_INDEX.A], 0);
  assert.equal(gpu[3 * TEX_FLOATS + T_INDEX.A], 0);
});
