import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority, REJECT_REASONS } from '../../src/font-authority/index.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { TEX_FLOATS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { encodeFontMetricsBinary } from '../../tools/font-baker/format-fbm.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const ARIAL_PATH = 'C:/Windows/Fonts/arial.ttf';
const ARIAL = fs.existsSync(ARIAL_PATH) ? fs.readFileSync(ARIAL_PATH) : null;

async function openShaperOn(fontBytes, fontSizePx = 16) {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx });
  return shaper;
}

test('R2 P1-1A: AdvanceCache with polluted AV kern (+50px) bound via bindFontFace with fontBytes never leaks kern into getKerning/penRun/TextBundle/plan', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const arialHash = shaper.face.fontHash;
  const oracleKernAV = shaper.getKerning(65, 86);
  t.diagnostic(`Arial 16px FontShaper kern(AV) = ${oracleKernAV}`);

  for (const mode of ['kerningTable', '_kerningResolver-constant']) {
    let cache;
    if (mode === 'kerningTable') {
      cache = createAdvanceCache({
        fontKeyId: 1,
        advanceResolver: (fk, cp) => shaper.getAdvance(cp),
        advanceResolverArg: 'fontKeyId_cp',
        kerningTable: { fontKeyId: 1, keys: Float64Array.from([65 * 0x110000 + 86]), values: Float32Array.from([50]) },
      });
    } else {
      cache = createAdvanceCache({
        fontKeyId: 1,
        advanceResolver: (fk, cp) => shaper.getAdvance(cp),
        advanceResolverArg: 'fontKeyId_cp',
        kerningResolver: () => 50,
      });
    }
    cache.fontHash = arialHash;
    cache.contextStable = true;

    const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
    const reg = auth.bindFontFace(ARIAL, { fontSizePx: 16, advanceCache: cache, fontKeyId: 1, fontKerning: 'normal' });
    assert.equal(reg.ok, true, `fontBytes-backed cache binding succeeds (dirty external kern is sampled & ignored), mode=${mode}`);
    assert.equal(auth.authorityId.sourceKind, 'advance-cache');

    const gotKern = auth.getKerning(65, 86);
    assert.ok(Math.abs(gotKern - oracleKernAV) < 1e-6, `getKerning(65,86) must equal FontShaper truth (${oracleKernAV}), got ${gotKern}`);
    assert.ok(Math.abs(gotKern - 50) > 40, 'polluted +50px kern is never served');

    const pen = auth.penRun('AV');
    assert.equal(pen.fastPath, true);
    // A advance (11.453125 at 16px on Arial upem 2048 -> 1464*16/2048 = 11.4375? use shaper exact value) + kernAV.
    const expectedX1 = Math.fround(shaper.getAdvance(65) + oracleKernAV);
    assert.ok(Math.abs(pen.x[1] - expectedX1) < 1e-5, `penRun('AV').x[1] must be ${expectedX1}, got ${pen.x[1]}`);
    assert.ok(Math.abs(pen.x[1] - 60.671875) > 40);

    const bundle = auth.buildTextBundle('AV');
    assert.equal(bundle.ok, true);
    assert.ok(Math.abs(bundle.advances[0] - expectedX1) < 1e-5, `TextBundle.advances[0] must be ${expectedX1}, got ${bundle.advances[0]}`);

    const plan = auth.buildPenInstancePlan('AV');
    assert.equal(plan.coherent, true);
    assert.equal(plan.route, 'l1-direct');
    assert.ok(Math.abs(plan.penRunX[1] - expectedX1) < 1e-5);
    assert.ok(Math.abs(plan.texPenOriginX[1] - expectedX1) < 1e-5);
  }
});

test('R2 P1-1B: standalone registerSnapshot(cache, { fontBytes }) uses FontShaper oracle for every code point (un-sampled 你 U+4F60 returns 12px, not 77.7px)', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const arialHash = shaper.face.fontHash;
  const niCp = '你'.codePointAt(0);
  assert.equal(niCp, 0x4f60);

  const cache = createAdvanceCache({
    fontKeyId: 1,
    advanceResolver: (fk, cp) => (cp === niCp ? 77.7 : shaper.getAdvance(cp)),
    advanceResolverArg: 'fontKeyId_cp',
    kerningResolver: () => 50,
  });
  cache.fontHash = arialHash;
  // Note: contextStable omitted on cache intentionally -> caller confirms via options.contextStable:true (also tests P2-1 happy path).

  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const reg = auth.registerSnapshot(cache, {
    fontBytes: ARIAL,
    fontSizePx: 16,
    fontKerning: 'normal',
    contextStable: true,
  });
  assert.equal(reg.ok, true, `registerSnapshot with fontBytes and options.contextStable:true must pass: ${reg.reasonCode}`);

  const truthNi = shaper.getAdvance(niCp);
  assert.ok(Math.abs(truthNi - 12) < 1e-4, `FontShaper truth for 你 is ~12px (got ${truthNi})`);
  assert.ok(Math.abs(auth.getAdvance('你') - truthNi) < 1e-6);
  assert.ok(Math.abs(auth.getAdvance('你') - 77.7) > 50, 'un-sampled external 77.7px advance never leaks');

  const pen = auth.penRun('你');
  assert.equal(pen.fastPath, true);
  assert.ok(Math.abs(pen.width - truthNi) < 1e-5, `penRun('你').width must be ${truthNi}, got ${pen.width}`);

  const bundle = auth.buildTextBundle('你');
  assert.equal(bundle.ok, true);
  assert.equal(bundle.advances.length, 1);
  assert.ok(Math.abs(bundle.advances[0] - truthNi) < 1e-5, `TextBundle.advances for 你 must be ${truthNi}, got ${bundle.advances[0]}`);

  const plan = auth.buildPenInstancePlan('你');
  assert.equal(plan.coherent, true);
  assert.ok(Math.abs(plan.width - truthNi) < 1e-5);

  // P2-1: cache intrinsic contextStable:false still rejects even when options.contextStable:true.
  cache.contextStable = false;
  const rejected = auth.registerSnapshot(cache, {
    fontBytes: ARIAL,
    fontSizePx: 16,
    contextStable: true,
  });
  assert.equal(rejected.ok, false, 'explicit cache.contextStable=false must override options.contextStable:true');
  assert.equal(rejected.reasonCode, REJECT_REASONS.CONTEXT_UNSTABLE);
});

test('R2 P1-1C: dynamic prebuilt AdvanceCache without fontBytes and without already-bound fontBytes face is rejected (CACHE_PROVENANCE_UNVERIFIED)', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const cache = createAdvanceCache({
    fontKeyId: 1,
    advanceResolver: (fk, cp) => shaper.getAdvance(cp),
    advanceResolverArg: 'fontKeyId_cp',
  });
  cache.fontHash = shaper.face.fontHash;
  cache.contextStable = true;

  const standalone = createFontMetricsAuthority({ fontSizePx: 16 });
  const r = standalone.registerSnapshot(cache, { fontSizePx: 16 });
  assert.equal(r.ok, false);
  assert.equal(r.reasonCode, REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED);
});

test('R2 P1-2A: kern-less rfa1 (fontKerning none) requested with normal/auto must NOT emit fake normal fastPath/coherent with 10.671875', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const cps = Array.from({ length: 95 }, (_, i) => 0x20 + i);
  // Encode rfa1 with no kernPairs (includeKerning:false).
  const noKernRfa = encodeRfa1({
    codePoints: cps,
    advances: Array.from(shaper.getAdvances(cps)),
    includeKerning: false,
    fontHash: shaper.face.fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });

  // Variant 1: bound with fontKerning:'none' and NO fontBytes live oracle on the snapshot binding.
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg = auth.registerSnapshot(noKernRfa, { fontSizePx: 16, fontKerning: 'none', metricAlgoVersion: 'audit-metrics-v1' });
  assert.equal(reg.ok, true);
  assert.equal(auth.authorityId.fontKerning, 'none');

  for (const requestedKern of ['normal', 'auto']) {
    const pen = auth.penRun('AV', { fontKerning: requestedKern });
    assert.equal(pen.fastPath, false, `penRun(AV, fontKerning:${requestedKern}) must not return fastPath:true on kern-less snapshot`);
    assert.equal(pen.needsLayout, true);

    const plan = auth.buildPenInstancePlan('AV', { fontKerning: requestedKern });
    assert.equal(plan.ok === true && plan.coherent === true, false, `buildPenInstancePlan must not claim coherent:true with fontKerning:${requestedKern} on kern-less snapshot`);
    const bundle = auth.buildTextBundle('AV', { fontKerning: requestedKern });
    assert.equal(bundle.ok === true && bundle.fastPath === true, false, `buildTextBundle must not return fastPath:true with fake normal kerning`);
  }

  // Variant 2 (also with fontBytes passed to registerSnapshot): with an authoritative fontBytes oracle attached to the binding,
  // a derived normal binding is allowed ONLY if it computes real FontShaper kern (9.484375-ish) — never fake 10.671875.
  const authOracle = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontSizePx: 16 });
  const regO = authOracle.registerSnapshot(noKernRfa, {
    fontBytes: ARIAL,
    fontSizePx: 16,
    fontKerning: 'none',
  });
  assert.equal(regO.ok, true);
  const penOracle = authOracle.penRun('AV', { fontKerning: 'normal' });
  const expectedKern = shaper.getKerning(65, 86);
  const oracleExpectedX1 = Math.fround(shaper.getAdvance(65) + expectedKern);
  if (penOracle.fastPath) {
    assert.ok(Math.abs(penOracle.x[1] - oracleExpectedX1) < 1e-4, `if kern derivation succeeds via fontBytes oracle, x1 must be true kerned ${oracleExpectedX1}, got ${penOracle.x[1]}`);
    assert.ok(Math.abs(penOracle.x[1] - 10.671875) > 1, 'never output 10.671875 (un-kerned) under normal label');
  } else {
    assert.equal(penOracle.needsLayout, true);
  }
});

test('R2 P1-2B: snapshot with kernPairs explicitly bound as fontKerning:none can derive normal and uses kern map (not stale none closure)', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const cps = Array.from({ length: 95 }, (_, i) => 0x20 + i);
  const rfaWithKern = encodeRfa1({
    codePoints: cps,
    advances: Array.from(shaper.getAdvances(cps)),
    kernPairs: [[65, 86, shaper.getKerning(65, 86)], [86, 65, shaper.getKerning(86, 65)]],
    includeKerning: true,
    fontHash: shaper.face.fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });

  // Bind with explicit fontKerning:'none' on an rfa1 that DOES contain kern pairs.
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg = auth.registerSnapshot(rfaWithKern, { fontSizePx: 16, fontKerning: 'none' });
  assert.equal(reg.ok, true, reg.message);
  assert.equal(auth.authorityId.fontKerning, 'none');

  const penNone = auth.penRun('AV');
  assert.ok(Math.abs(penNone.x[1] - Math.fround(shaper.getAdvance(65))) < 1e-4, 'explicit none binding outputs un-kerned advance');

  const penNormal = auth.penRun('AV', { fontKerning: 'normal' });
  assert.equal(penNormal.fastPath, true);
  const expectedKernedX1 = Math.fround(shaper.getAdvance(65) + shaper.getKerning(65, 86));
  assert.ok(Math.abs(penNormal.x[1] - expectedKernedX1) < 1e-4, `derived normal from kern-containing snapshot must apply kern (expected ${expectedKernedX1}, got ${penNormal.x[1]})`);
  assert.equal(penNormal.fontKerningMismatch, undefined);
  assert.ok(auth.activeBinding !== undefined);
});

test('R2 P1-3: createSlotPacker honors fontKerning option and callOpts.fontKerning toggles on identical string without same-value short circuit', async (t) => {
  if (!ARIAL) { t.skip('arial.ttf unavailable on host'); return; }
  const shaper = await openShaperOn(ARIAL, 16);
  const cps = Array.from({ length: 95 }, (_, i) => 0x20 + i);
  const rfaWithKern = encodeRfa1({
    codePoints: cps,
    advances: Array.from(shaper.getAdvances(cps)),
    kernPairs: [[65, 86, shaper.getKerning(65, 86)]],
    includeKerning: true,
    fontHash: shaper.face.fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });

  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(auth.registerSnapshot(rfaWithKern, { fontSizePx: 16, fontKerning: 'normal' }).ok, true);

  const expectedKernedX1 = Math.fround(shaper.getAdvance(65) + shaper.getKerning(65, 86));
  const expectedBaseX1 = Math.fround(shaper.getAdvance(65));
  t.diagnostic(`expected normal x1=${expectedKernedX1}, none x1=${expectedBaseX1}`);

  // Case 1: createSlotPacker({ fontKerning:'none' }) on a normal snapshot.
  const pkNone = auth.createSlotPacker({ fontKerning: 'none', maxGlyphs: 16, target: new Float32Array(32 * TEX_FLOATS) });
  const resNone = pkNone.update('AV');
  const viewNone = resNone.pack.f32;
  assert.ok(Math.abs(viewNone[TEX_FLOATS + T_INDEX.X0] - expectedBaseX1) < 1e-4, `pkNone('AV') x1 must be ${expectedBaseX1}, got ${viewNone[TEX_FLOATS + T_INDEX.X0]}`);

  // Case 2: default normal packer toggles on the same string.
  const pk = auth.createSlotPacker({ fontKerning: 'normal', maxGlyphs: 16, target: new Float32Array(32 * TEX_FLOATS) });
  const r1 = pk.update('AV');
  assert.ok(Math.abs(r1.pack.f32[TEX_FLOATS + T_INDEX.X0] - expectedKernedX1) < 1e-4, `initial normal x1=${r1.pack.f32[TEX_FLOATS + T_INDEX.X0]}`);

  const r2 = pk.update('AV', { fontKerning: 'none' });
  assert.equal(r2.reason, 'ok');
  assert.ok(Math.abs(r2.pack.f32[TEX_FLOATS + T_INDEX.X0] - expectedBaseX1) < 1e-4, `after switching to none on same string x1 must be ${expectedBaseX1}, got ${r2.pack.f32[TEX_FLOATS + T_INDEX.X0]}`);

  const r3 = pk.update('AV', { fontKerning: 'normal' });
  assert.equal(r3.reason, 'ok');
  assert.ok(Math.abs(r3.pack.f32[TEX_FLOATS + T_INDEX.X0] - expectedKernedX1) < 1e-4, `after switching back to normal on same string x1 must be ${expectedKernedX1}, got ${r3.pack.f32[TEX_FLOATS + T_INDEX.X0]}`);

  const r4 = pk.update('AV', { fontKerning: 'none' });
  assert.ok(Math.abs(r4.pack.f32[TEX_FLOATS + T_INDEX.X0] - expectedBaseX1) < 1e-4);

  // Case 3: when current snapshot has NO kern data (and no shaper oracle on it), requesting normal on packer must throw explicitly rather than silently use wrong kern.
  const noKernRfa = encodeRfa1({ codePoints: cps, advances: Array.from(shaper.getAdvances(cps)), includeKerning: false, fontHash: shaper.face.fontHash, faceIndex: 0, fontSizePx: 16 });
  const authNoKern = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(authNoKern.registerSnapshot(noKernRfa, { fontSizePx: 16, fontKerning: 'none' }).ok, true);
  assert.throws(
    () => {
      const pkBad = authNoKern.createSlotPacker({ fontKerning: 'normal', target: new Float32Array(16 * TEX_FLOATS), maxGlyphs: 8 });
      pkBad.update('AV');
    },
    (err) => err && err.code === REJECT_REASONS.FONT_KERNING_MISMATCH,
    'packer requesting normal on kern-less source without oracle rejects with FontAuthorityError(FONT_KERNING_MISMATCH)',
  );
});
