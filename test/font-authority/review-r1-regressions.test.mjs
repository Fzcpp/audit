import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority, REJECT_REASONS } from '../../src/font-authority/index.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { measureSlotText } from '../../src/text-l1/pen-run.mjs';
import { GlyphAtlasTable, TEX_FLOATS, T_INDEX } from '../../src/text-pack/glyph-atlas-index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { encodeFontMetricsBinary } from '../../tools/font-baker/format-fbm.mjs';
import { buildCustomTtf, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';
import { buildGsubLigaTtf } from './liga-fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const ARIAL_PATH = 'C:/Windows/Fonts/arial.ttf';
const HAS_ARIAL = fs.existsSync(ARIAL_PATH);

function rangesForText(codePoints, advanceFn) {
  return {
    codePoints,
    advances: codePoints.map((cp) => advanceFn(cp)),
  };
}

async function makeFontAndRfa(charAdvances, { fontSizePx = 16, kernUnits = {}, faceIndex = 0, extraCp = [] } = {}) {
  const ttf = buildCustomTtf({
    unitsPerEm: 1000,
    glyph0Advance: 500,
    charAdvances,
    kernUnits,
  });
  const s = await loadFontShaper(WASM_BYTES);
  s.openFont(ttf, { faceIndex, fontSizePx });
  const codePoints = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i).concat(extraCp);
  const advances = Array.from(s.getAdvances(codePoints));
  const kernPairs = [];
  for (const [pair, units] of Object.entries(kernUnits)) {
    const [l, r] = pair.split(',');
    kernPairs.push([l.codePointAt(0), r.codePointAt(0), (units * fontSizePx) / 1000]);
  }
  const rfa = encodeRfa1({
    codePoints,
    advances,
    kernPairs,
    fontHash: s.face.fontHash,
    faceIndex,
    fontSizePx,
    unitsPerEm: s.face.unitsPerEm,
    glyph0AdvancePx: s.exports.fs_advance_of(0xd800),
  });
  return { ttf, rfa, fontHash: s.face.fontHash, shaper: s, fontSizePx };
}

test('P1-1: cross-font prebuilt AdvanceCache is rejected (no fontHash provenance, mismatched fontHash, tampered tag) and never rewrites cache.fontHash or mislabels sourceKind', async () => {
  const fontA = await makeFontAndRfa({ A: 600, '0': 500, V: 700 }, { kernUnits: { 'A,V': -80 } });
  const fontB = await makeFontAndRfa({ A: 1100, '0': 900, V: 1200 }, { kernUnits: { 'A,V': -80 } });

  // M26 default AdvanceCache has NO intrinsic fontHash metadata -> must be rejected by contract.
  const cacheB = createAdvanceCache({
    fontKeyId: 1,
    advanceResolver: () => 17.6,
    advanceResolverArg: 'cp',
  });
  cacheB.resolveBaseAdvance(1, 65);
  cacheB.resolveBaseAdvance(1, 48);

  const auth = createFontMetricsAuthority({ wasmModule: new WebAssembly.Module(WASM_BYTES) });
  const rBind = auth.bindFontFace(fontA.ttf, { fontSizePx: 16, advanceCache: cacheB, contextStable: true });
  assert.equal(rBind.ok, false, 'anonymous prebuilt AdvanceCache must be rejected even with contextStable:true');
  assert.equal(rBind.reasonCode, REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED);
  assert.equal(cacheB.fontHash, undefined, 'caller cache.fontHash must never be written by authority');
  assert.equal(auth.authorityId, null);

  const rReg = auth.registerSnapshot(cacheB, { fontHash: fontA.fontHash, fontSizePx: 16, contextStable: true });
  assert.equal(rReg.ok, false, 'options.fontHash must not substitute for cache intrinsic fontHash provenance');
  assert.equal(rReg.reasonCode, REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED);

  // Path B from review: tag cacheB.fontHash = hashA with contextStable = true.
  cacheB.fontHash = fontA.fontHash;
  cacheB.contextStable = true;
  const rTamperedHash = auth.registerSnapshot(cacheB, { fontSizePx: 16 });
  assert.equal(rTamperedHash.ok, false, 'cache carrying only forged fontHash but foreign prewarmed advances must be rejected');
  assert.equal(rTamperedHash.reasonCode, REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED);

  // Prebuilt cache with genuine intrinsic fontHash of font B bound to font A -> FONT_HASH_MISMATCH.
  const cacheBTagged = createAdvanceCache({
    fontKeyId: 2,
    advanceResolver: () => 17.6,
    advanceResolverArg: 'cp',
    fontHash: fontB.fontHash,
    fontSizePx: 16,
    faceIndex: 0,
    metricAlgoVersion: 'audit-metrics-v1',
    contextStable: true,
  });
  cacheBTagged.fontHash = fontB.fontHash;
  cacheBTagged.contextStable = true;
  const origHashBefore = cacheBTagged.fontHash;
  const rCross = auth.bindFontFace(fontA.ttf, { fontSizePx: 16, advanceCache: cacheBTagged, contextStable: true });
  assert.equal(rCross.ok, false);
  assert.equal(rCross.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);
  assert.equal(cacheBTagged.fontHash, origHashBefore, 'authority must not mutate caller-provided cache.fontHash');

  // Genuine matching static advanceTable path works and carries honest sourceKind.
  const staticTableAuth = createFontMetricsAuthority({ fontSizePx: 16 });
  const sTable = staticTableAuth.registerSnapshot({
    kind: 'advance-table',
    isStaticAdvanceTable: true,
    advanceTable: (cp) => fontA.shaper.getAdvance(cp),
    kernOf: () => 0,
  }, {
    fontHash: fontA.fontHash,
    fontSizePx: 16,
    fontKerning: 'none',
    contextStable: true,
  });
  assert.equal(sTable.ok, true, `static advanceTable path should bind: ${sTable.reasonCode}`);
  assert.equal(staticTableAuth.authorityId.sourceKind, 'advance-cache', 'non-shaper advance source must not pretend to be rust-font-shaper');
  assert.equal(staticTableAuth.getAdvance('A'), fontA.shaper.getAdvance(65));

  // contextStable symmetry: either source explicitly false -> false/reject.
  const fbmUnstableOpt = encodeFontMetricsBinary({
    fontSizePx: 16,
    fontFamily: 'ctx',
    referenceProbes: [{ probeString: 'A', advance: 9.6 }],
    codePoints: [65],
    advances: [9.6],
    metadata: { fontHash: fontA.fontHash, contextStable: true, screeningRule: 'context-additivity-screen-v1' },
  });
  const stableCtxReject = staticTableAuth.registerSnapshot(fbmUnstableOpt, {
    fontSizePx: 16,
    fontKerning: 'none',
    contextStable: false,
  });
  assert.equal(stableCtxReject.ok, false, 'options.contextStable=false must override metadata contextStable=true');
  assert.equal(stableCtxReject.reasonCode, REJECT_REASONS.CONTEXT_UNSTABLE);
});

test('P1-2: registerSnapshot cannot override active face fontHash, faceIndex stays bound to active face, and TTC faceIndex mismatch / missing faceIndex rejected', async () => {
  const fontA = await makeFontAndRfa({ A: 600, '0': 500, V: 700 });
  const fontB = await makeFontAndRfa({ A: 1100, '0': 900, V: 1200 });

  // Problem 1: override via mergedOpts.fontHash when font A is already bound.
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });
  assert.equal(auth.authorityId.fontHash, fontA.fontHash);
  const rOverride = auth.registerSnapshot(fontB.rfa, {
    fontHash: fontB.fontHash,
    fontSizePx: 16,
  });
  assert.equal(rOverride.ok, false, 'caller fontHash option must not override already-bound font A');
  assert.equal(rOverride.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);
  assert.equal(auth._activeFace.fontHash, fontA.fontHash);
  assert.equal(auth.activeBinding.fontHash, fontA.fontHash);
  assert.ok(Math.abs(auth.getAdvance('A') - 9.6) < 1e-5);

  // Problem 2: TTC faceIndex=1 active, register faceIndex=0 rfa -> FACE_INDEX_MISMATCH.
  const face0 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 900 } });
  const ttc = buildTtc([face0, face1]);
  const s1 = await loadFontShaper(WASM_BYTES);
  s1.openFont(ttc, { faceIndex: 1, fontSizePx: 16 });
  const face1Hash = s1.face.fontHash;
  const rfaFace1 = encodeRfa1({
    codePoints: [65],
    advances: [s1.getAdvance(65)],
    fontHash: face1Hash,
    faceIndex: 1,
    fontSizePx: 16,
  });
  const rfaFace0 = encodeRfa1({
    codePoints: [65],
    advances: [9.6],
    fontHash: face1Hash,
    faceIndex: 0,
    fontSizePx: 16,
  });
  const ttcAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ttc, faceIndex: 1, fontSizePx: 16 });
  assert.equal(ttcAuth._activeFace.faceIndex, 1);
  const rWrongFace = ttcAuth.registerSnapshot(rfaFace0, { fontSizePx: 16 });
  assert.equal(rWrongFace.ok, false);
  assert.equal(rWrongFace.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);

  const rGoodFace = ttcAuth.registerSnapshot(rfaFace1, { fontSizePx: 16 });
  assert.equal(rGoodFace.ok, true, `matching face 1 rfa should bind: ${rGoodFace.message}`);
  assert.equal(ttcAuth.authorityId.faceIndex, 1);
  assert.equal(ttcAuth._activeFace.faceIndex, 1);
  assert.ok(Math.abs(ttcAuth.getAdvance('A') - 14.4) < 1e-4);

  // .fbm1 has no faceIndex in header/metadata and active face is 1 -> must reject rather than silently default 0.
  const fbmNoFace = encodeFontMetricsBinary({
    fontSizePx: 16,
    fontFamily: 'TTC',
    fontKerning: 'none',
    referenceProbes: [{ probeString: 'A', advance: 14.4 }],
    codePoints: [65],
    advances: [14.4],
    metadata: {
      fontHash: face1Hash,
      contextStable: true,
      screeningRule: 'context-additivity-screen-v1',
    },
  });
  const ttcAuthFresh = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ttc, faceIndex: 1, fontSizePx: 16 });
  const rFbmFace = ttcAuthFresh.registerSnapshot(fbmNoFace, { fontBytes: ttc, fontSizePx: 16, fontKerning: 'none' });
  assert.equal(rFbmFace.ok, false, 'fbm1 without faceIndex must not default to face 0 when active face is 1');
  assert.equal(rFbmFace.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);
  const rFbmFaceExplicit = ttcAuthFresh.registerSnapshot(fbmNoFace, {
    fontBytes: ttc,
    faceIndex: 1,
    fontSizePx: 16,
    fontKerning: 'none',
  });
  assert.equal(rFbmFaceExplicit.ok, true, `explicit faceIndex=1 should bind on face 1: ${rFbmFaceExplicit.message}`);
  assert.equal(ttcAuthFresh.authorityId.faceIndex, 1);
});

test('P1-2: request-level fontKerning, fontHash, metricAlgoVersion, fontSizePx and faceIndex are hard-matched on penRun/buildPenInstancePlan/buildTextBundle', async () => {
  const fontA = await makeFontAndRfa({ A: 700, V: 700, '0': 600 }, { kernUnits: { 'A,V': -80 } });
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg = auth.registerSnapshot(fontA.rfa, { fontSizePx: 16, fontKerning: 'normal' });
  assert.equal(reg.ok, true);

  const penNormal = auth.penRun('AV');
  assert.equal(penNormal.fastPath, true);
  assert.ok(Math.abs(penNormal.x[1] - (11.2 - 1.28)) < 1e-4, `normal kern applies: x[1]=${penNormal.x[1]}`);

  // fontKerning:'none' on request -> either recomputes with zero kern (x[1] = 11.2) or returns fallback with fastPath false.
  const penNoKern = auth.penRun('AV', { fontKerning: 'none' });
  assert.ok(Math.abs(penNoKern.x[1] - 11.2) < 1e-3 || penNoKern.fastPath === false, `fontKerning:'none' must not add kern (x[1]=${penNoKern.x[1]}, fastPath=${penNoKern.fastPath}, reason=${penNoKern.reason})`);
  if (penNoKern.fastPath) {
    assert.equal(penNoKern.fontKerningMismatch, undefined);
    const bundleNoKern = auth.buildTextBundle('AV', { fontKerning: 'none' });
    assert.ok(Math.abs(bundleNoKern.advances[0] - 11.2) < 1e-3, `derived no-kern TextBundle advances[0]=${bundleNoKern.advances[0]}`);
  }

  // fontHash mismatch must reject cleanly.
  const penWrongHash = auth.penRun('AV', { fontHash: 0x12345678 });
  assert.equal(penWrongHash.fastPath, false, 'fontHash mismatch must never return fastPath:true');
  assert.equal(penWrongHash.needsLayout, true);
  assert.equal(penWrongHash.reason, REJECT_REASONS.FONT_HASH_MISMATCH);

  const planWrongHash = auth.buildPenInstancePlan('AV', { fontHash: 0x12345678 });
  assert.equal(planWrongHash.ok, false);
  assert.equal(planWrongHash.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  const planWrongAlgo = auth.buildPenInstancePlan('AV', { metricAlgoVersion: 'wrong-algo' });
  assert.equal(planWrongAlgo.ok, false);
  assert.equal(planWrongAlgo.reasonCode, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH);

  const penWrongSize = auth.penRun('AV', { fontSizePx: 20 });
  assert.equal(penWrongSize.fastPath, false, 'snapshot size mismatch must not return fastPath:true');
  assert.equal(penWrongSize.reason, REJECT_REASONS.FONT_SIZE_MISMATCH);

  const planWrongSize = auth.buildPenInstancePlan('AV', { fontSizePx: 20 });
  assert.equal(planWrongSize.ok, false);
  assert.equal(planWrongSize.reasonCode, REJECT_REASONS.FONT_SIZE_MISMATCH);

  const bundleWrongSize = auth.buildTextBundle('AV', { fontSizePx: 20 });
  assert.equal(bundleWrongSize.ok, false, 'buildTextBundle default non-throwing failure path is consistent with buildPenInstancePlan');
  assert.equal(bundleWrongSize.reasonCode, REJECT_REASONS.FONT_SIZE_MISMATCH);

  // Live-face binding can also derive a new fontKerning:'none' binding cleanly.
  const liveAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16, fontKerning: 'normal' });
  const livePenNormal = liveAuth.penRun('AV');
  assert.ok(Math.abs(livePenNormal.x[1] - (11.2 - 1.28)) < 1e-4);
  const livePenNoKern = liveAuth.penRun('AV', { fontKerning: 'none' });
  assert.equal(livePenNoKern.fastPath, true);
  assert.ok(Math.abs(livePenNoKern.x[1] - 11.2) < 1e-3, `live face fontKerning:none x[1] should be 11.2, got ${livePenNoKern.x[1]}`);
});

test('P1-3: snapshot hasLiga via fontBytes, conservative unknown-liga routing, font-kerning:none keeps liga, letterSpacing inherited into routeFor', async (t) => {
  // 1) Snapshot on liga font + fontBytes -> routeFor('ffi') non l1-direct.
  const ligaTtf = buildGsubLigaTtf({ f: 500, i: 300, l: 300, A: 700, V: 700 }, [
    { components: ['f', 'i'], result: 'ﬁ' },
  ]);
  const s = await loadFontShaper(WASM_BYTES);
  s.openFont(ligaTtf, { faceIndex: 0, fontSizePx: 16 });
  const cps = Array.from({ length: 95 }, (_, i) => 0x20 + i);
  const rfa = encodeRfa1({ codePoints: cps, advances: Array.from(s.getAdvances(cps)), fontHash: s.face.fontHash, faceIndex: 0, fontSizePx: 16 });

  const snapAuth = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg = snapAuth.registerSnapshot(rfa, { fontBytes: ligaTtf, fontSizePx: 16 });
  assert.equal(reg.ok, true);
  const rFfi = snapAuth.routeFor('ffi');
  assert.notEqual(rFfi.route, 'l1-direct', 'snapshot bound with liga fontBytes must route ffi away from l1-direct');
  assert.equal(rFfi.reasonCode, 'gsub-ligature-sequence');
  const strictFfi = snapAuth.buildPenInstancePlan('ffi', {}, { strictRoute: true });
  assert.equal(strictFfi.ok, false);
  assert.equal(strictFfi.coherent, false);
  assert.notEqual(strictFfi.route, 'l1-direct');

  // Without fontBytes / metadata.hasLiga, liga capability unknown -> conservative non-l1-direct for ffi.
  const unknownLigaAuth = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(unknownLigaAuth.registerSnapshot(rfa, { fontHash: s.face.fontHash, fontSizePx: 16 }).ok, true);
  const rUnknown = unknownLigaAuth.routeFor('ffi');
  assert.notEqual(rUnknown.route, 'l1-direct', 'unknown liga capability + liga candidate ffi must be conservative non-l1');
  assert.equal(rUnknown.needsAdvancedShaping, true);

  // Explicit metadata.hasLiga=false marks absence so ffi can route L1.
  const explicitNoLiga = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(explicitNoLiga.registerSnapshot(rfa, { fontHash: s.face.fontHash, fontSizePx: 16, hasLiga: false }).ok, true);
  assert.equal(explicitNoLiga.routeFor('ffi').route, 'l1-direct');

  // 2) fontKerning:'none' does NOT disable liga.
  const ligaFaceAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ligaTtf, fontSizePx: 16 });
  const ffiKernNone = ligaFaceAuth.routeFor('ffi', { fontKerning: 'none' });
  assert.notEqual(ffiKernNone.route, 'l1-direct');
  assert.equal(ffiKernNone.reasonCode, 'gsub-ligature-sequence');
  assert.equal(ligaFaceAuth.buildPenInstancePlan('ffi', { fontKerning: 'none' }, { strictRoute: true }).ok, false);

  // HUD strings are unaffected and stay l1-direct even with fontKerning:none.
  for (const hud of ['3:00', '8/10', '0123456789']) {
    assert.equal(ligaFaceAuth.routeFor(hud, { fontKerning: 'none' }).route, 'l1-direct', `HUD ${hud} stays l1-direct`);
  }

  // 3) routeFor inherits binding letterSpacingPx (and strictRoute rejects).
  const lsAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: ligaTtf, fontSizePx: 16, letterSpacingPx: 2 });
  const lsRoute = lsAuth.routeFor('AV', {});
  assert.notEqual(lsRoute.route, 'l1-direct', 'binding letterSpacingPx=2 must be inherited by routeFor');
  assert.equal(lsRoute.needsAdvancedShaping, true);
  assert.equal(lsAuth.buildPenInstancePlan('AV', {}, { strictRoute: true }).ok, false);

  if (HAS_ARIAL) {
    const arial = fs.readFileSync(ARIAL_PATH);
    const arialAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontSizePx: 16 });
    const arSha = await loadFontShaper(WASM_BYTES);
    arSha.openFont(arial, { fontSizePx: 16, faceIndex: 0 });
    const cpList = cps;
    const arialRfa = encodeRfa1({ codePoints: cpList, advances: Array.from(arSha.getAdvances(cpList)), fontHash: arSha.face.fontHash, fontSizePx: 16, faceIndex: 0 });
    assert.equal(arialAuth.registerSnapshot(arialRfa, { fontBytes: arial, fontSizePx: 16 }).ok, true);
    assert.notEqual(arialAuth.routeFor('ffi').route, 'l1-direct');
    t.diagnostic('arial .rfa1 + fontBytes ffi route non-l1 verified');
  }
});

test('P1-4: measureSlotText preserves caller fontGeneration/epoch/metricsRev, same shaper idempotent, retired rebind recovers, bumpMetricsRev isolates caches', async () => {
  const fontA = await makeFontAndRfa({ '0': 500, '1': 500, A: 600 });
  const fontB = await makeFontAndRfa({ '0': 900, '1': 900, A: 900 });

  // 1) measureSlotText with stale fontGeneration=2 while current is 3 -> M26 tier 2 font-generation-mismatch.
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });
  const genBefore = auth.generation;
  auth.bindFontFace(fontB.ttf, { fontSizePx: 16 });
  const genAfter = auth.generation;
  assert.ok(genAfter > genBefore);

  const slotRes = auth.measureSlotText({
    fontKeyId: auth.activeBinding.fontKeyId,
    fontGeneration: genBefore,
    epoch: genBefore,
    fixedWidth: 120,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  }, '0');
  assert.equal(slotRes.tier, 2, `stale generation slot must not run L1 (got tier ${slotRes.tier}, reason ${slotRes.reason})`);
  assert.equal(slotRes.reason, 'font-generation-mismatch');

  const slotMetrics = auth.measureSlotText({
    fontKeyId: auth.activeBinding.fontKeyId,
    metricsRev: auth.metricsRev - 1,
    fixedWidth: 120,
    intrinsicWidthIsolation: true,
  }, '0');
  assert.equal(slotMetrics.tier, 2, 'stale metricsRev on slot must be preserved for M26 mismatch check');
  assert.equal(slotMetrics.reason, 'metrics-rev-mismatch');

  // 2) Same shaper bound twice (shaper-only vs with fontBytes) is idempotent and does not self-retire.
  const sAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const rFirst = sAuth.bindFontFace(fontA.shaper, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(rFirst.ok, true);
  const rSecond = sAuth.bindFontFace(fontA.shaper, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(rSecond.ok, true);
  assert.equal(rSecond.binding, rFirst.binding, 'repeating identical bindFontFace is idempotent');
  assert.equal(sAuth.activeBinding.retired, false);
  assert.ok(sAuth.getAdvance('A') > 0);

  const rThirdBytes = sAuth.bindFontFace(fontA.ttf, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(rThirdBytes.ok, true);
  assert.equal(rThirdBytes.binding.retired, false, 'binding after switching fontBytes/font shaper form must be live');
  assert.ok(sAuth.getAdvance('A') > 0);

  // metricAlgoVersion change then restore, then rebind same font -> recovers cleanly.
  sAuth.metricAlgoVersion = 'audit-metrics-v2';
  assert.equal(sAuth.getAdvance('A'), undefined);
  sAuth.metricAlgoVersion = 'audit-metrics-v1';
  const rebind = sAuth.bindFontFace(fontA.ttf, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(rebind.ok, true);
  assert.equal(rebind.binding.retired, false);
  assert.ok(sAuth.getAdvance('A') > 0, 'rebinding after metricAlgoVersion roundtrip restores advance measurement');

  // invalidate({ retireAll: true }) then rebind same font recovers.
  sAuth.invalidate('test-retire-all', { retireAll: true });
  assert.equal(sAuth.getAdvance('A'), undefined);
  const rebind2 = sAuth.bindFontFace(fontA.ttf, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(rebind2.binding.retired, false);
  assert.ok(sAuth.getAdvance('A') > 0);

  // 3) bumpMetricsRev isolates caches and old penRun epochs.
  const cacheBeforeRev = sAuth.activeBinding.advanceCache;
  const bindingBeforeRev = sAuth.activeBinding;
  cacheBeforeRev.resolveBaseAdvance(sAuth.activeBinding.fontKeyId, 65);
  sAuth.controller.bumpMetricsRev();
  const penAfterRev = sAuth.penRun('A');
  assert.equal(penAfterRev.metricsRev, sAuth.metricsRev);
  assert.equal(penAfterRev.epoch, sAuth.generation);
  assert.notEqual(penAfterRev.epoch, bindingBeforeRev.epoch, 'old binding must not be reused after metricsRev change');
});

test('P1-4: createSlotPacker survives cross-generation font changes without returning stale advances or same-value cache results', async () => {
  // Font A digit advance = 500/1000*16 = 8px; font B digit advance = 900/1000*16 = 14.4px.
  const fontA = await makeFontAndRfa({ '0': 500, '1': 500, '2': 500 });
  const fontB = await makeFontAndRfa({ '0': 900, '1': 900, '2': 900 });

  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });
  const packer = auth.createSlotPacker({
    slotByteOffsetInPool: 0,
    maxGlyphs: 8,
    fixedWidthPx: 100,
    target: new Float32Array(32 * TEX_FLOATS),
  });

  const rA = packer.update('01');
  const xA = [rA.pack.f32[0], rA.pack.f32[TEX_FLOATS]];
  assert.ok(Math.abs(xA[0] - 0) < 1e-4 && Math.abs(xA[1] - 8) < 1e-3, `initial font A positions ${xA}`);

  // Swap font bytes -> same packer reference must rebuild and output font B positions.
  auth.bindFontFace(fontB.ttf, { fontSizePx: 16 });
  const rB1 = packer.update('01');
  const xsB1 = [rB1.pack.f32[0], rB1.pack.f32[TEX_FLOATS]];
  assert.ok(Math.abs(xsB1[0] - 0) < 1e-4 && Math.abs(xsB1[1] - 14.4) < 1e-3, `after font change update('01') positions ${xsB1} must use font B 14.4px`);

  const rB2 = packer.update('10');
  const xsB2 = [rB2.pack.f32[0], rB2.pack.f32[TEX_FLOATS]];
  assert.ok(Math.abs(xsB2[0] - 0) < 1e-4 && Math.abs(xsB2[1] - 14.4) < 1e-3, `update('10') positions ${xsB2} must use font B 14.4px advance for '1'`);

  // metricsRev bump also refreshes packer caches.
  auth.controller.bumpMetricsRev();
  const rB3 = packer.update('10');
  assert.equal(rB3.pack.f32[TEX_FLOATS] > 14, true);
});

test('P1-5: buildPenInstancePlan non-zero slotByteOffsetInPool with sentinel-prefilled target reads exact slot view and pack consistent', async () => {
  const fontA = await makeFontAndRfa({ A: 700, V: 700, '0': 600 }, { kernUnits: { 'A,V': -80 } });
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });
  const id = auth.activeBinding.fontKeyId;

  for (const slotByteOffsetInPool of [128, 256, 4096]) {
    const f32 = new Float32Array((slotByteOffsetInPool / 4) + 128 * TEX_FLOATS).fill(999);
    const plan = auth.buildPenInstancePlan('AV0', { fontKeyId: id }, { slotByteOffsetInPool, targetF32: f32 });
    assert.equal(plan.ok, true, `slotByteOffsetInPool=${slotByteOffsetInPool} must not throw`);
    assert.equal(plan.coherent, true);
    assert.ok(plan.maxAdvanceDeltaPx < 0.01);

    for (let i = 0; i < slotByteOffsetInPool / 4; i += 1) {
      assert.equal(f32[i], 999, `sentinel before slot offset ${slotByteOffsetInPool} at float ${i} must be untouched`);
    }

    const expectedStartFloat = slotByteOffsetInPool / 4;
    for (let g = 0; g < plan.count; g += 1) {
      const actualX = f32[expectedStartFloat + g * TEX_FLOATS + T_INDEX.X0];
      assert.equal(plan.texInstanceX[g], actualX, `texInstanceX[${g}] matches actual slot write at offset ${slotByteOffsetInPool}`);
      assert.equal(plan.texInstances[g * TEX_FLOATS + T_INDEX.X0], actualX, `texInstances[${g}] matches actual slot write`);
      assert.equal(plan.texRect[g][0], actualX, `texRect[${g}] matches actual slot write`);
      assert.equal(plan.pack.f32[expectedStartFloat + g * TEX_FLOATS + T_INDEX.X0], actualX, `plan.pack.f32 slot region agrees`);
    }
  }

  // Default allocation with non-zero offset (no caller targetF32) must also succeed and be coherent.
  const autoPlan = auth.buildPenInstancePlan('AV0', {}, { slotByteOffsetInPool: 128 });
  assert.equal(autoPlan.ok, true);
  assert.equal(autoPlan.coherent, true);
  assert.ok(Math.abs(autoPlan.texInstanceX[1] - 9.92) < 1e-3);
});

test('P1-5: glyph table bearing uses M53 sizeBucketPx quantization (no false bearingOffsetsExact mismatch)', async () => {
  const fontA = await makeFontAndRfa({ A: 700, V: 700, '0': 600, '1': 600 }, {});
  const table = new GlyphAtlasTable({
    capacity: 128,
    atlasWidth: 128,
    atlasHeight: 128,
    sizeQuantumPx: 10,
  });
  // Override sizeBucketOf to quantize 18px -> 20 (explicit size bucket).
  table.sizeBucketOf = (sizePx) => Math.round(Number(sizePx) / 10) * 10;

  for (const [bucket, bearing] of [[20, 3.25], [30, 1.5]]) {
    for (const cp of [65, 86, 48, 49]) {
      const adv = fontA.shaper.getAdvance(cp);
      table.register({
        fontKeyId: 1,
        codePoint: cp,
        sizeBucketPx: bucket,
        u0: 0, v0: 0, spanU: 10 / 128, spanV: 10 / 128,
        widthPx: 10, heightPx: 10,
        bearingX: bearing, bearingY: -10, advance: adv,
      });
    }
  }
  table.registerAdvance(1, 65, fontA.shaper.getAdvance(65));
  table.registerAdvance(1, 86, fontA.shaper.getAdvance(86));

  const auth = createFontMetricsAuthority({
    wasmBytes: WASM_BYTES,
    fontBytes: fontA.ttf,
    fontSizePx: 18,
    fontKeyId: 1,
  });
  const plan = auth.buildPenInstancePlan('AV01', { fontSizePx: 18, fontKeyId: 1 }, {
    glyphTable: table,
    fontSizePx: 18,
  });
  assert.equal(plan.sizeBucketPx, 20, `18px must quantize to bucket 20, got ${plan.sizeBucketPx}`);
  assert.equal(plan.bearingOffsetsExact, true, 'bearing recorded for coherence check matches the bucket M53 actually packed');
  assert.ok(Math.abs(plan.maxAdvanceDeltaPx) < 0.01);
  assert.equal(plan.coherent, true);
});

test('P2-1: whiteSpace/direction/needsLayout passthrough and non-L1 route never marked coherent (strictRoute rejects)', async () => {
  const fontA = await makeFontAndRfa({ A: 700, V: 700, B: 700, C: 700, D: 700 });
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });

  const nlPlan = auth.buildPenInstancePlan('AB\nCD', {}, {});
  assert.equal(nlPlan.coherent, false, 'newline multiline plan is not a coherent single-line L1 plan');
  assert.equal(nlPlan.route, 'l2-layout-fallback');
  assert.equal(nlPlan.needsLayout, true, 'pen fastPath=false / non-L1 route truthfully surfaced on plan.needsLayout');
  assert.equal(nlPlan.pen.fastPath, false, 'penRun fastPath=false preserved on raw pen object (M26 marks control char fastPath rejection)');
  const nlStrict = auth.buildPenInstancePlan('AB\nCD', {}, { strictRoute: true });
  assert.equal(nlStrict.ok, false);

  const rtlPlan = auth.buildPenInstancePlan('ABCD', { direction: 'rtl' }, {});
  assert.equal(rtlPlan.route, 'l2-layout-fallback');
  assert.equal(rtlPlan.coherent, false, 'RTL direction must never be marked coherent:true');
  assert.equal(rtlPlan.pen.needsLayout, true);
  assert.equal(auth.buildPenInstancePlan('ABCD', { direction: 'rtl' }, { strictRoute: true }).ok, false);

  const lsPlan = auth.buildPenInstancePlan('AV', { letterSpacingPx: 1 }, {});
  assert.notEqual(lsPlan.route, 'l1-direct');
  assert.equal(lsPlan.coherent, false);
  assert.equal(auth.buildPenInstancePlan('AV', { letterSpacingPx: 1 }, { strictRoute: true }).ok, false);

  const bundle = auth.buildTextBundle('AV', { whiteSpace: 'pre-wrap', direction: 'rtl', textAlign: 'center', lineHeight: 20 });
  assert.equal(bundle.whiteSpace, 'pre-wrap');
  assert.equal(bundle.direction, 'rtl');
  assert.equal(bundle.textAlign, 'center');
  assert.equal(bundle.needsLayout, true, 'buildTextBundle reports pen needsLayout=true rather than masking it');
});

test('P2-1: buildTextBundle never emits zero-width advance for excluded/missing fbm1 glyphs; falls back to authority source or rejects', async () => {
  const fontA = await makeFontAndRfa({ A: 700, V: 700, '(': 400 });
  const fbm = encodeFontMetricsBinary({
    fontSizePx: 16,
    fontFamily: 'Excl',
    fontKerning: 'none',
    referenceProbes: [{ probeString: 'A', advance: 11.2 }],
    codePoints: [65, 86],
    advances: [11.2, 11.2],
    metadata: {
      fontHash: fontA.fontHash,
      contextStable: true,
      screeningRule: 'context-additivity-screen-v1',
      excludedCodePoints: ['('.codePointAt(0)],
    },
  });

  // Snapshot-only authority (no live face -> cannot compute '(' -> must fail without feeding 0 advance).
  const snapOnly = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg1 = snapOnly.registerSnapshot(fbm, { fontSizePx: 16, fontKerning: 'none' });
  assert.equal(reg1.ok, true, `fbm1 with metadata fontHash binds: ${reg1.message}`);
  assert.equal(snapOnly.activeBinding.defaultMissingGlyphPolicy, 'strict');
  const bundleStrict = snapOnly.buildTextBundle('A(V', {}, {});
  assert.equal(bundleStrict.ok, false, 'missing glyph must return ok:false when no authority shaper can measure it');
  assert.equal(bundleStrict.reasonCode, REJECT_REASONS.ADVANCE_MISSING);
  assert.ok(!Array.isArray(bundleStrict.advances) || bundleStrict.advances.length === 0, 'failed TextBundle carries no zero-filled advances');
  assert.throws(
    () => snapOnly.buildTextBundle('A(V', {}, { throwOnError: true }),
    (err) => err && err.code === REJECT_REASONS.ADVANCE_MISSING,
    'throwOnError:true throws FontAuthorityError with ADVANCE_MISSING code',
  );
});

test('P2-1: buildTextBundle without missingGlyphPolicy glyph0 fallback never silently emits zero advance', async () => {
  const fontA = await makeFontAndRfa({ A: 700 });
  const snapOnly = createFontMetricsAuthority({ fontSizePx: 16 });
  const fbm = encodeFontMetricsBinary({
    fontSizePx: 16,
    fontFamily: 'Strict',
    fontKerning: 'none',
    referenceProbes: [{ probeString: 'A', advance: 11.2 }],
    codePoints: [65],
    advances: [11.2],
    metadata: { fontHash: fontA.fontHash, contextStable: true, screeningRule: 'context-additivity-screen-v1' },
  });
  assert.equal(snapOnly.registerSnapshot(fbm, { fontSizePx: 16, fontKerning: 'none', missingGlyphPolicy: 'strict' }).ok, true);
  const b = snapOnly.buildTextBundle('A(', {}, {});
  assert.equal(b.ok, false);
  assert.equal(b.reasonCode, REJECT_REASONS.ADVANCE_MISSING);
  assert.ok(!b.advances || !b.advances.includes(0), 'no zero advance leaked into TextBundle.advances');
});

test('P2-1: environmentTag strict symmetric check (missing or mismatched tag rejected when authority expects one)', async () => {
  const fontA = await makeFontAndRfa({ A: 700 });
  const auth = createFontMetricsAuthority({ fontSizePx: 16, environmentTag: 'prod-cn' });
  const rfaNoEnv = encodeRfa1({ codePoints: [65], advances: [11.2], fontHash: fontA.fontHash, faceIndex: 0, fontSizePx: 16 });
  const rMissing = auth.registerSnapshot(rfaNoEnv, { fontSizePx: 16 });
  assert.equal(rMissing.ok, false, 'expected environmentTag prod-cn rejects snapshot missing environmentTag');
  assert.equal(rMissing.reasonCode, REJECT_REASONS.ENVIRONMENT_TAG_MISSING);

  const rWrong = auth.registerSnapshot(rfaNoEnv, { fontSizePx: 16, environmentTag: 'staging-us' });
  assert.equal(rWrong.ok, false);
  assert.equal(rWrong.reasonCode, REJECT_REASONS.ENVIRONMENT_TAG_MISMATCH);

  const rMatch = auth.registerSnapshot(rfaNoEnv, { fontSizePx: 16, environmentTag: 'prod-cn' });
  assert.equal(rMatch.ok, true);
});

test('P2-1: genuine advance tampering (>0.5px quad placement discrepancy) produces coherent:false and strict rejects', async () => {
  const fontA = await makeFontAndRfa({ '0': 500, '1': 500 });
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });

  const clean = auth.buildPenInstancePlan('0123');
  assert.equal(clean.coherent, true);

  // Tamper the packed TexInstance placement buffer directly after packing via a glyph provider bearing vs metric mismatch:
  // Use a custom slotPacker stub that places quads with a +2.0px offset from penX (not bearing) into a target buffer.
  const f32 = new Float32Array(64 * TEX_FLOATS);
  const fakeSlotPacker = {
    f32,
    _localFloatOffset: 0,
    update(text) {
      const adv = 8;
      for (let i = 0; i < text.length; i += 1) {
        const b = i * TEX_FLOATS;
        f32[b] = i * adv + 2.0;
        f32[b + 2] = f32[b] + 8;
      }
      return { pack: { f32, count: text.length, startFloatIndex: 0 }, f32, count: text.length };
    },
  };
  // Pen origin derived by our bearing subtraction uses bearingByCp=0, so +2px placement is a real 2px >0.5px discrepancy.
  const tampered = auth.buildPenInstancePlan('0123', {}, { slotPacker: fakeSlotPacker });
  assert.ok(tampered.maxAdvanceDeltaPx >= 1.99, `maxAdvanceDeltaPx reflects 2px tamper (got ${tampered.maxAdvanceDeltaPx})`);
  assert.equal(tampered.coherent, false, '2px discrepancy must set coherent:false');

  const tamperedStrict = auth.buildPenInstancePlan('0123', {}, { slotPacker: fakeSlotPacker, strict: true });
  assert.equal(tamperedStrict.ok, false);
  assert.equal(tamperedStrict.coherent, false);
  assert.equal(tamperedStrict.reasonCode, 'COHERENCE_DELTA_EXCEEDED');
});

test('P1-4 supplemental: reusing a packer returned by createSlotPacker inside buildPenInstancePlan after font change stays coherent', async () => {
  const fontA = await makeFontAndRfa({ '0': 500, '1': 500, A: 700 });
  const fontB = await makeFontAndRfa({ '0': 900, '1': 900, A: 1100 });
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: fontA.ttf, fontSizePx: 16 });
  const packer = auth.createSlotPacker({ maxGlyphs: 16 });
  const p1 = auth.buildPenInstancePlan('012', {}, { slotPacker: packer });
  assert.equal(p1.coherent, true);
  assert.ok(Math.abs(p1.texInstanceX[1] - 8) < 1e-3);

  auth.bindFontFace(fontB.ttf, { fontSizePx: 16 });
  const p2 = auth.buildPenInstancePlan('012', {}, { slotPacker: packer });
  assert.equal(p2.coherent, true, `plan after font change stays coherent, got ${p2.coherenceReason}, maxDelta=${p2.maxAdvanceDeltaPx}`);
  assert.ok(Math.abs(p2.texInstanceX[1] - 14.4) < 1e-3, `second glyph pen X uses font B 14.4px advance, got ${p2.texInstanceX[1]}`);
});

test('P2-1 supplemental: TTC faceIndex=1 fbm1 binding with fontBytes binds to exact face 1 fontSize/faceIndex and advances', async () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 1000 } });
  const ttc = buildTtc([face0, face1]);
  const s1 = await loadFontShaper(WASM_BYTES);
  s1.openFont(ttc, { faceIndex: 1, fontSizePx: 16 });
  const fbm = encodeFontMetricsBinary({
    fontSizePx: 16,
    fontFamily: 'TTC1',
    fontKerning: 'none',
    referenceProbes: [{ probeString: 'A', advance: s1.getAdvance(65) }],
    codePoints: [65],
    advances: [s1.getAdvance(65)],
    metadata: { faceIndex: 1, contextStable: true, screeningRule: 'context-additivity-screen-v1' },
  });
  const auth = createFontMetricsAuthority({ fontSizePx: 16 });
  const reg = auth.registerSnapshot(fbm, { fontBytes: ttc, faceIndex: 1, fontSizePx: 16, fontKerning: 'none' });
  assert.equal(reg.ok, true, reg.message);
  assert.equal(auth.authorityId.faceIndex, 1);
  assert.equal(auth.authorityId.fontHash, s1.face.fontHash);
  assert.ok(Math.abs(auth.getAdvance('A') - 16) < 1e-5, 'advance is 16px from face 1 (1000 units), not 9.6px from face 0');
});
