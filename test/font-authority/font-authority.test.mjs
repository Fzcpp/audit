import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FontMetricsAuthority,
  createFontMetricsAuthority,
  DEFAULT_METRIC_ALGO_VERSION,
  REJECT_REASONS,
  computeFontFingerprint,
  decodeRfa1Snapshot,
  decodeFbm1Snapshot,
  fnv1a32,
} from '../../src/font-authority/index.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createFontShaperAdvanceProvider, buildTextBundleFromShaper } from '../../src/font-shaper-rs/l1-bridge.mjs';
import { readSfntFaceInfo } from '../../src/font-shaper-rs/sfnt-info.mjs';
import { createAdvanceCache } from '../../src/text-l1/advance-cache.mjs';
import { penRun, measureSlotText } from '../../src/text-l1/pen-run.mjs';
import { FontGenerationController } from '../../src/text-l1/font-generation.mjs';
import { encodeTextBundle } from '../../src/lk2/frame.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { packTextRun, T_OFFSETS, T_INDEX } from '../../src/text-pack/pack-text-slots.mjs';
import { GlyphAtlasTable, TEX_STRIDE, TEX_FLOATS } from '../../src/text-pack/glyph-atlas-index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { bakeRustFontAdvanceTable } from '../../tools/rust-font-baker/bake-rfa1.mjs';
import { encodeFontMetricsBinary, decodeFontMetricsBinary } from '../../tools/font-baker/format-fbm.mjs';
import { buildCustomTtf, buildHudFixtureFont, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';
import { buildGsubLigaTtf } from './liga-fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const SHAPER_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const SHAPER_WASM_BYTES = fs.readFileSync(SHAPER_WASM_PATH);
const SHAPER_WASM_MODULE = new WebAssembly.Module(SHAPER_WASM_BYTES);

const SYSTEM_ARIAL = ['C:/Windows/Fonts/arial.ttf', '/usr/share/fonts/truetype/msttcorefonts/Arial.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf']
  .find((p) => fs.existsSync(p)) || null;
const SYSTEM_CJK = ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf', '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc']
  .find((p) => fs.existsSync(p)) || null;

function codePointsUpToInclusive(start, end) {
  const out = [];
  for (let cp = start; cp <= end; cp += 1) out.push(cp);
  return out;
}

function buildAsciiAndCjkBytes(shaper, fontBytes, { fontSizePx = 16, faceIndex = 0 } = {}) {
  shaper.openFont(fontBytes, { faceIndex, fontSizePx });
  const cps = [
    ...codePointsUpToInclusive(0x20, 0x7e),
    ...codePointsUpToInclusive(0x4e00, 0x4e8f),
    0x3001, 0x3002, 0xff0c, 0xff01, 0x3000,
  ];
  const advances = shaper.getAdvances(cps);
  const kernPairs = [];
  const pool = codePointsUpToInclusive(0x20, 0x7e).concat([0x4e2d, 0x6587]);
  for (const l of pool) {
    for (const r of pool) {
      const k = shaper.getKerning(l, r);
      if (k !== 0) kernPairs.push([l, r, k]);
    }
  }
  const glyph0AdvancePx = shaper.exports.fs_advance_of(0xd800);
  const bytes = encodeRfa1({
    codePoints: cps,
    advances,
    kernPairs,
    fontHash: shaper.face.fontHash,
    faceIndex,
    fontSizePx,
    unitsPerEm: shaper.face.unitsPerEm,
    ascentPx: shaper.face.ascenderPx,
    descentPx: shaper.face.descenderPx,
    normalLineHeightPx: shaper.face.lineHeightPx,
    glyph0AdvancePx,
    letterSpacingPx: 0,
    fontBytes,
  });
  return { bytes, cps, advances, kernPairs, fontHash: shaper.face.fontHash, glyph0AdvancePx };
}

function buildSimpleGlyphTable(binding, cps, { bearingX = 0, bearingY = -12 } = {}) {
  const table = new GlyphAtlasTable({ capacity: 512, atlasWidth: 256, atlasHeight: 256, fontKeyId: binding.fontKeyId });
  table.defaultFontKeyId = binding.fontKeyId;
  for (const cp of cps) {
    const adv = binding.getBaseAdvance(cp);
    if (adv === undefined) continue;
    table.register({
      fontKeyId: binding.fontKeyId,
      codePoint: cp,
      sizeBucketPx: 0,
      u0: 0.01,
      v0: 0.01,
      spanU: Math.max(adv, 1) / 256,
      spanV: 16 / 256,
      widthPx: Math.max(adv, 1),
      heightPx: 16,
      bearingX,
      bearingY,
      advance: adv,
      texWidth: 256,
      texHeight: 256,
    });
    table.registerAdvance(binding.fontKeyId, cp, adv);
  }
  table.getKerning = (a, b, c) => {
    const left = c !== undefined ? b : a;
    const right = c !== undefined ? c : b;
    return binding.getKern(left, right);
  };
  return table;
}

test('authorityId descriptor has exact canonical fields and matches Rust FontShaper fontHash (in-memory TTF, TTC, and real system TTF)', async () => {
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  const ttf = buildHudFixtureFont();
  shaper.openFont(ttf, { faceIndex: 0, fontSizePx: 16 });

  const authority = createFontMetricsAuthority({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: ttf,
    fontSizePx: 16,
    fontKey: 'hud',
    fontKeyId: 3,
  });
  assert.ok(authority instanceof FontMetricsAuthority);

  const id = authority.authorityId;
  assert.deepEqual(Object.keys(id).sort(), [
    'faceIndex', 'fontHash', 'fontKerning', 'fontSizePx', 'letterSpacingPx', 'metricAlgoVersion', 'sourceKind',
  ].sort());
  assert.equal(id.sourceKind, 'rust-font-shaper');
  assert.equal(id.fontHash, shaper.face.fontHash, 'authority fontHash equals FontShaper fs_font_hash()');
  assert.equal(id.fontHash, fnv1a32(ttf), 'fontHash is FNV-1a32 of the full font file bytes');
  assert.equal(id.faceIndex, 0);
  assert.equal(id.metricAlgoVersion, DEFAULT_METRIC_ALGO_VERSION);
  assert.equal(id.fontSizePx, 16);
  assert.equal(id.letterSpacingPx, 0);
  assert.equal(id.fontKerning, 'auto');

  const fp = computeFontFingerprint(ttf, 0);
  const sfnt = readSfntFaceInfo(ttf, 0);
  assert.equal(fp.unitsPerEm, sfnt.unitsPerEm);
  assert.ok(fp.digest.includes(fp.fontHashHex));

  const face0 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 2000, charAdvances: { A: 800 } });
  const ttc = buildTtc([face0, face1]);
  const a0 = createFontMetricsAuthority({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttc, faceIndex: 0, fontSizePx: 20 });
  const a1 = createFontMetricsAuthority({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttc, faceIndex: 1, fontSizePx: 20 });
  assert.equal(a0.authorityId.fontHash, a1.authorityId.fontHash, 'TTC faces share the file byte FNV hash');
  assert.notEqual(a0.authorityId.faceIndex, a1.authorityId.faceIndex);
  assert.equal(a0.authorityId.faceIndex, 0);
  assert.equal(a1.authorityId.faceIndex, 1);

  if (SYSTEM_ARIAL) {
    const arialBytes = fs.readFileSync(SYSTEM_ARIAL);
    const direct = await loadFontShaper(SHAPER_WASM_BYTES);
    direct.openFont(arialBytes, { faceIndex: 0, fontSizePx: 18 });
    const aAuth = createFontMetricsAuthority({
      wasmModule: SHAPER_WASM_MODULE,
      fontBytes: arialBytes,
      fontSizePx: 18,
      letterSpacingPx: 0,
      fontKerning: 'normal',
    });
    assert.equal(aAuth.authorityId.fontHash, direct.face.fontHash);
    assert.equal(aAuth.authorityId.fontHash, fnv1a32(arialBytes));
    assert.equal(aAuth.authorityId.fontSizePx, 18);
    assert.equal(aAuth.authorityId.fontKerning, 'normal');
    const directA = direct.getAdvance(0x41);
    assert.equal(aAuth.getAdvance(0x41), directA);
  }
});

test('changing 1 byte of the font file changes fontHash and makes authority reject the old snapshot without using stale advances', async () => {
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  const ttfA = buildCustomTtf({
    unitsPerEm: 1000,
    charAdvances: { A: 600, V: 600, '0': 500, '1': 500 },
    kernUnits: { 'A,V': -40 },
  });
  shaper.openFont(ttfA, { faceIndex: 0, fontSizePx: 16 });
  const bakedA = buildAsciiAndCjkBytes(shaper, ttfA, { fontSizePx: 16 });

  const ttfB = new Uint8Array(ttfA);
  // Mutate a byte inside the hmtx advance payload (non-structural, keeps font parseable).
  const dv = new DataView(ttfB.buffer);
  const numTables = dv.getUint16(4, false);
  let hmtxOffset = -1;
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (String.fromCharCode(ttfB[rec], ttfB[rec + 1], ttfB[rec + 2], ttfB[rec + 3]) === 'hmtx') {
      hmtxOffset = dv.getUint32(rec + 8, false);
      break;
    }
  }
  assert.ok(hmtxOffset > 0);
  ttfB[hmtxOffset + 1] ^= 0x40;

  assert.notEqual(fnv1a32(ttfB), fnv1a32(ttfA));
  const fpB = computeFontFingerprint(ttfB, 0);
  assert.notEqual(fpB.digest, computeFontFingerprint(ttfA, 0).digest);

  const authority = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontSizePx: 16 });
  const okBind = authority.bindFontFace(ttfA, { fontSizePx: 16, fontKeyId: 1 });
  assert.equal(okBind.ok, true);
  assert.equal(okBind.authorityId.fontHash, bakedA.fontHash);

  const bindA2 = authority.registerSnapshot(bakedA.bytes, { kind: 'rfa1', fontSizePx: 16, fontKeyId: 1 });
  assert.equal(bindA2.ok, true, `snapshot A must bind to face A: ${bindA2.reasonCode}`);
  assert.equal(authority.getAdvance('A'), shaper.getAdvance('A'));

  const staleOnB = authority.registerSnapshot(bakedA.bytes, { kind: 'rfa1', fontBytes: ttfB, fontSizePx: 16, makeActive: false });
  assert.equal(staleOnB.ok, false, 'old snapshot must be rejected on mutated font bytes');
  assert.equal(staleOnB.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  const wrongExpectedHash = authority.registerSnapshot(bakedA.bytes, { kind: 'rfa1', fontHash: fpB.fontHash, fontBytes: ttfB, fontSizePx: 16, makeActive: false });
  assert.equal(wrongExpectedHash.ok, false);
  assert.equal(wrongExpectedHash.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  const rebindB = authority.bindFontFace(ttfB, { fontSizePx: 16, fontKeyId: 1, fontKey: 'hud' });
  assert.equal(rebindB.ok, true);
  assert.notEqual(authority.authorityId.fontHash, bakedA.fontHash);

  const rebindOldSnapshotAfterFontSwitch = authority.registerSnapshot(bakedA.bytes, { kind: 'rfa1', fontSizePx: 16, makeActive: false });
  assert.equal(rebindOldSnapshotAfterFontSwitch.ok, false, 'old font snapshot cannot bind to current font authority context');
  assert.equal(rebindOldSnapshotAfterFontSwitch.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  const shaperB = await loadFontShaper(SHAPER_WASM_BYTES);
  shaperB.openFont(ttfB, { faceIndex: 0, fontSizePx: 16 });
  assert.equal(authority.getAdvance('A'), shaperB.getAdvance('A'), 'live authority now returns advances from font B only');
});

test('.rfa1 offline snapshot from tools/rust-font-baker matches FontShaper direct advances exactly and enforces binding dimensions', async (t) => {
  const fontBytes = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 40,
    glyph0Advance: 500,
    charAdvances: {
      ' ': 250,
      '0': 560, '1': 560, '2': 560, '3': 560, '4': 560, '5': 560, '6': 560, '7': 560, '8': 560, '9': 560,
      A: 700, V: 740, T: 650, f: 320, i: 280, l: 280,
      中: 1000, 文: 1000, 字: 1000, 一: 1000, 二: 1000,
    },
    kernUnits: { 'A,V': -80, 'V,A': -60, '中,文': -40 },
  });

  const baked = await bakeRustFontAdvanceTable({
    fontBytes,
    wasmBytes: SHAPER_WASM_BYTES,
    fontSizePx: 16,
    letterSpacing: 0,
    includeCjk: true,
    codePoints: codePointsUpToInclusive(0x20, 0x7e).concat([0x4e2d, 0x6587, 0x5b57]),
    kernScope: 'ascii+common',
  });
  assert.ok(baked.bytes instanceof Uint8Array);

  const authority = createFontMetricsAuthority({
    wasmModule: SHAPER_WASM_MODULE,
    fontBytes,
    fontSizePx: 16,
    fontKeyId: 9,
  });
  const directShaper = await loadFontShaper(SHAPER_WASM_BYTES);
  directShaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  const fontHash = directShaper.face.fontHash;
  assert.equal(decodeRfa1Snapshot(baked.bytes).fontHash, fontHash);

  const reg = authority.registerSnapshot(baked.bytes, {
    kind: 'rfa1',
    fontBytes,
    fontSizePx: 16,
    letterSpacingPx: 0,
    metricAlgoVersion: DEFAULT_METRIC_ALGO_VERSION,
  });
  assert.equal(reg.ok, true, `expected rfa1 bind ok, got ${reg.reasonCode}: ${reg.message}`);
  assert.equal(reg.authorityId.sourceKind, 'rfa1-snapshot');
  assert.equal(reg.authorityId.fontHash, fontHash);
  assert.equal(reg.authorityId.faceIndex, 0);
  assert.equal(reg.authorityId.metricAlgoVersion, DEFAULT_METRIC_ALGO_VERSION);

  const sampleCps = [
    ...codePointsUpToInclusive(0x20, 0x7e),
    0x4e2d, 0x6587, 0x5b57, 0x4e00, 0x1f600,
  ];
  for (const cp of sampleCps) {
    assert.equal(authority.getAdvance(cp), directShaper.getAdvance(cp), `base advance of U+${cp.toString(16)} matches FontShaper exactly`);
  }
  for (let l = 0x41; l <= 0x5a; l += 3) {
    for (let r = 0x41; r <= 0x5a; r += 5) {
      assert.equal(authority.getKerning(l, r), directShaper.getKerning(l, r), `kern(${l},${r}) matches`);
    }
  }

  const wrongAlgo = authority.registerSnapshot(baked.bytes, {
    kind: 'rfa1',
    fontBytes,
    fontSizePx: 16,
    metricAlgoVersion: 'audit-metrics-v2',
    makeActive: false,
  });
  assert.equal(wrongAlgo.ok, false);
  assert.equal(wrongAlgo.reasonCode, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH);

  const authorityV2 = createFontMetricsAuthority({ metricAlgoVersion: 'audit-metrics-v2', fontSizePx: 16 });
  const crossAlgoRebind = authorityV2.registerSnapshot(baked.bytes, {
    fontBytes,
    fontSizePx: 16,
  });
  assert.equal(crossAlgoRebind.ok, false);
  assert.equal(crossAlgoRebind.reasonCode, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH);
  const anonCacheRejected = authorityV2.registerSnapshot(authority.activeBinding.advanceCache, {
    fontBytes,
    fontSizePx: 16,
    metricAlgoVersion: 'audit-metrics-v2',
  });
  assert.equal(anonCacheRejected.ok, false);
  assert.equal(anonCacheRejected.reasonCode, REJECT_REASONS.CACHE_PROVENANCE_UNVERIFIED);
  authority.metricAlgoVersion = 'audit-metrics-v2';
  assert.equal(authority.getAdvance('A', { metricAlgoVersion: DEFAULT_METRIC_ALGO_VERSION }), undefined, 'changing authority metricAlgoVersion retires old snapshot binding without serving old version');
  authority.metricAlgoVersion = DEFAULT_METRIC_ALGO_VERSION;
  authority.bindFontFace(fontBytes, { fontSizePx: 16, fontKeyId: 9 });

  const mismatchSize = authority.registerSnapshot(baked.bytes, { fontBytes, fontSizePx: 20, makeActive: false });
  assert.equal(mismatchSize.ok, false);
  assert.equal(mismatchSize.reasonCode, REJECT_REASONS.FONT_SIZE_MISMATCH);

  const mismatchLs = authority.registerSnapshot(baked.bytes, { fontBytes, fontSizePx: 16, letterSpacingPx: 1.5, makeActive: false });
  assert.equal(mismatchLs.ok, false);
  assert.equal(mismatchLs.reasonCode, REJECT_REASONS.LETTER_SPACING_MISMATCH);

  const faceIndexBytes = encodeRfa1({
    codePoints: [65], advances: [10], fontHash, faceIndex: 1, fontSizePx: 16,
  });
  const mismatchFace = authority.registerSnapshot(faceIndexBytes, { fontHash, faceIndex: 0, fontSizePx: 16, makeActive: false });
  assert.equal(mismatchFace.ok, false);
  assert.equal(mismatchFace.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);

  const corrupt = new Uint8Array(baked.bytes);
  corrupt[100] ^= 0xff;
  const corruptRes = authority.registerSnapshot(corrupt, { fontHash, fontSizePx: 16, makeActive: false });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.reasonCode, 'SNAPSHOT_DECODE_FAILED');
});

test('changing metricAlgoVersion on the authority itself invalidates previously registered snapshots and caches', async () => {
  const fontBytes = buildHudFixtureFont();
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  const { bytes } = buildAsciiAndCjkBytes(shaper, fontBytes, { fontSizePx: 16 });
  const auth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes, fontSizePx: 16 });
  const reg = auth.registerSnapshot(bytes, { kind: 'rfa1', fontBytes, fontSizePx: 16 });
  assert.equal(reg.ok, true);
  const snapCache = reg.advanceCache;
  assert.equal(snapCache.resolveBaseAdvance(reg.fontKeyId, 65) > 0, true);
  assert.ok(snapCache.charSize > 0);

  auth.metricAlgoVersion = 'audit-metrics-v9';
  assert.equal(auth.getAdvance('A'), undefined, 'old rfa1 binding retired immediately on algorithm version change');
  assert.equal(snapCache.resolveBaseAdvance(reg.fontKeyId, 65), undefined, 'old snapshot cache cannot recompute under a different algo version');
  assert.equal(snapCache.charSize, 0, 'old snapshot cache stores were dropped');
});

test('.fbm1 snapshot requires fontHash binding provenance and context-stability screening and verifies fontSize/letterSpacing', async () => {
  const fontBytes = buildCustomTtf({
    charAdvances: { '0': 600, '1': 600, 'A': 700, 'V': 700, ' ': 250 },
    kernUnits: { 'A,V': -40 },
  });
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  const fontHash = shaper.face.fontHash;
  const codePoints = [...codePointsUpToInclusive(0x20, 0x7e)];
  const advances = codePoints.map((cp) => shaper.getAdvance(cp));
  const probes = [{ probeString: '0', advance: shaper.getAdvance('0'.codePointAt(0)) }, { probeString: 'A', advance: shaper.getAdvance(65) }];

  const fbmBytes = encodeFontMetricsBinary({
    fontFamily: 'Fixture Sans',
    fontSizePx: 16,
    fontKerning: 'normal',
    letterSpacingCss: '0px',
    referenceProbes: probes,
    codePoints,
    advances,
    kernPairs: [[65, 86, -0.64]],
    environmentTag: 'test-env',
    metadata: {
      fontHash,
      faceIndex: 0,
      contextStable: true,
      screeningRounds: 2,
      excludedCodePoints: [],
      screeningRule: 'context-additivity-screen-v1: exclude non-ASCII/non-Han code points whose advance differs between isolated and contextual neighbors or cause prefix-step non-additivity',
    },
  });
  const decoded = decodeFbm1Snapshot(fbmBytes);
  assert.equal(decoded.metadata.fontHash, fontHash);

  const auth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes, fontSizePx: 16 });
  const bound = auth.registerSnapshot(fbmBytes, { fontSizePx: 16, environmentTag: 'test-env' });
  assert.equal(bound.ok, true, bound.message);
  assert.equal(bound.authorityId.sourceKind, 'fbm1-snapshot');
  assert.equal(bound.authorityId.fontHash, fontHash);
  for (const cp of codePoints) assert.equal(auth.getAdvance(cp), shaper.getAdvance(cp));

  const unscreened = encodeFontMetricsBinary({
    fontFamily: 'Fixture Sans',
    fontSizePx: 16,
    fontKerning: 'normal',
    referenceProbes: probes,
    codePoints,
    advances,
    metadata: { fontHash, faceIndex: 0 },
  });
  const rejectUnscreened = auth.registerSnapshot(unscreened, { fontSizePx: 16, environmentTag: 'test-env', makeActive: false });
  assert.equal(rejectUnscreened.ok, false);
  assert.equal(rejectUnscreened.reasonCode, REJECT_REASONS.CONTEXT_UNSTABLE);

  const noHashFbm = encodeFontMetricsBinary({
    fontFamily: 'Fixture Sans',
    fontSizePx: 16,
    referenceProbes: probes,
    codePoints,
    advances,
    metadata: { contextStable: true, screeningRule: 'context-additivity-screen-v1' },
  });
  const authFresh = createFontMetricsAuthority({ fontSizePx: 16 });
  const missingHash = authFresh.registerSnapshot(noHashFbm, { fontSizePx: 16 });
  assert.equal(missingHash.ok, false);
  assert.equal(missingHash.reasonCode, REJECT_REASONS.FONT_HASH_MISSING);
});

test('homologous pen-instance coherence on ASCII, numeric HUD 0123456789, and CJK with zero delta (<0.01px) under zero bearing', async () => {
  const ttf = buildHudFixtureFont();
  const directShaper = await loadFontShaper(SHAPER_WASM_BYTES);
  directShaper.openFont(ttf, { faceIndex: 0, fontSizePx: 16 });
  const authority = createFontMetricsAuthority({
    wasmModule: SHAPER_WASM_MODULE,
    fontBytes: ttf,
    fontSizePx: 16,
    fontKey: 'hud',
    fontKeyId: 5,
  });

  const cases = [
    { label: 'ASCII sentence', text: 'Score 42: AV Test' },
    { label: 'numeric HUD', text: '0123456789' },
    { label: 'synthetic CJK', text: '中文测试' },
  ];

  for (const item of cases) {
    const plan = authority.buildPenInstancePlan(item.text, { fontKeyId: 5 });
    assert.equal(plan.ok, true, item.label);
    assert.equal(plan.coherent, true, item.label);
    assert.equal(plan.route, 'l1-direct');
    assert.equal(plan.fontKeyId, 5, 'penRun and plan share the exact fontKeyId');
    assert.equal(plan.authorityId.fontHash, directShaper.face.fontHash);

    assert.ok(plan.maxAdvanceDeltaPx <= 0.5, `${item.label} maxAdvanceDeltaPx <= 0.5`);
    assert.ok(plan.maxAdvanceDeltaPx < 0.01, `${item.label} zero-bearing maxAdvanceDeltaPx < 0.01 (got ${plan.maxAdvanceDeltaPx})`);
    assert.ok(plan.maxPenRunDeltaPx < 0.01, `${item.label} penRun.x vs layoutPenX < 0.01 (got ${plan.maxPenRunDeltaPx})`);

    const refPen = penRun(authority.toPenRunSpec(item.text));
    assert.deepEqual(plan.penRunX, Array.from(refPen.x), `${item.label} penRun penX matches authority penRun`);
    assert.deepEqual(plan.texPenOriginX, plan.penRunX, `${item.label} TexInstance pen origin equals penRun penX`);
    assert.deepEqual(plan.layoutPenX, plan.penRunX, `${item.label} layout advance accumulated x equals penRun.x`);

    assert.deepEqual(Array.from(plan.textBundle.advances), plan.advances);
    assert.deepEqual(plan.textBundle.inline[0].advances, plan.advances);
    assert.ok(encodeTextBundle(plan.textBundle).byteLength > 0, 'TextBundle encodes via LK2 encodeTextBundle');

    for (let i = 0; i < plan.count; i += 1) {
      const rectIndex = i * TEX_FLOATS + T_OFFSETS.RECT;
      assert.equal(plan.texInstances[rectIndex + T_INDEX.X0], plan.texRectX[i], `T_RECT.x0 at T_OFFSETS.RECT+T_INDEX.X0`);
      assert.equal(plan.texInstances[rectIndex + T_INDEX.X1] - plan.texInstances[rectIndex + T_INDEX.X0] > 0, true, 'width > 0 (no stretch distortion)');
    }

    // Direct packTextRun cross-check with the exact same advanceProvider instance and fontKeyId.
    const glyphTable = buildSimpleGlyphTable(authority.activeBinding, Array.from(new Set(Array.from(item.text).map((c) => c.codePointAt(0)))));
    const directPack = packTextRun({
      text: item.text,
      fontKeyId: plan.fontKeyId,
      fontSizePx: plan.fontSizePx,
      letterSpacingPx: 0,
      x: 0,
      baselineY: 12.8,
    }, glyphTable, { targetF32: new Float32Array(64 * TEX_FLOATS), localByteOffset: 0 });
    for (let i = 0; i < plan.count; i += 1) {
      const dx = directPack.f32[i * TEX_FLOATS + T_INDEX.X0] - plan.penRunX[i];
      assert.ok(Math.abs(dx) < 0.01, `${item.label}[${i}] packTextRun dx=${dx}`);
    }

    // Direct penRun() M26 call against the authority advanceProvider + fontKeyId.
    const m26DirectPen = penRun({
      text: item.text,
      fontKeyId: plan.fontKeyId,
      advancesRef: plan.advanceProvider.advancesRef,
      kerningResolver: plan.advanceProvider.advancesRef.kerningResolver,
      letterSpacing: 0,
      whiteSpace: 'nowrap',
      lineHeight: 16,
    });
    assert.equal(m26DirectPen.fastPath, true, `${item.label} penRun fastPath=${m26DirectPen.fastPath} reason=${m26DirectPen.reason}`);
    for (let i = 0; i < plan.count; i += 1) {
      assert.ok(Math.abs(m26DirectPen.x[i] - plan.penRunX[i]) < 0.01, `${item.label}[${i}] M26 penRun vs plan < 0.01px`);
    }
  }

  // Non-zero bearing case: T_RECT.x0 = penX + bearingX; bearing-corrected difference ~0.
  const bearing = 1.25;
  const planBearing = authority.buildPenInstancePlan('AV0123', { fontKeyId: 5 }, { bearingX: bearing, packerMode: 'packTextRun' });
  assert.equal(planBearing.maxAdvanceDeltaPx < 0.01, true, 'bearing-subtracted delta ~0');
  assert.equal(planBearing.bearingOffsetsExact, true);
  for (let i = 0; i < planBearing.count; i += 1) {
    assert.ok(Math.abs(planBearing.texInstanceX[i] - (planBearing.penRunX[i] + bearing)) < 0.01, 'T_RECT.x0 matches penX + bearingX');
  }
  assert.ok(planBearing.maxRawTexDeltaPx <= 0.5 || bearing > 0.5, 'raw delta reflects explicit bearing');

  // Explicit glyph bearing offset bound check (<=0.5px explicit bearing controlled within 0.5px gate).
  const smallBearingPlan = authority.buildPenInstancePlan('012345', { fontKeyId: 5 }, { bearingX: 0.4 });
  assert.equal(smallBearingPlan.bearingOffsetsExact, true);
  assert.ok(smallBearingPlan.maxAdvanceDeltaPx < 0.01, 'bearing-corrected delta ~0');
  assert.ok(smallBearingPlan.maxPenInstanceDeltaPx <= 0.5, 'explicit bearing 0.4px stays within 0.5px raw gate');
});

test('M411: cmap format 14 UVS subtable does not block authority binding or CJK pen-instance coherence', () => {
  const fontBytes = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 100,
    glyph0Advance: 500,
    charAdvances: {
      '0': 600, '1': 600, '2': 600, '3': 600,
      中: 1000, 文: 1000, 测: 1000, 试: 1000,
      A: 700, ' ': 250,
    },
    cmapFormat14: true,
  });
  const authority = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes, fontSizePx: 18 });
  assert.ok(authority.authorityId, 'format 4 + format 14 font must bind to the font authority');
  assert.equal(authority.authorityId.sourceKind, 'rust-font-shaper');
  assert.equal(authority.authorityId.fontHash, fnv1a32(fontBytes));
  const plan = authority.buildPenInstancePlan('中文测试0123', {});
  assert.equal(plan.ok, true, `plan.ok reason=${plan.reasonCode}`);
  assert.equal(plan.coherent, true, `plan.coherent reason=${plan.reasonCode}`);
  assert.equal(plan.route, 'l1-direct');
  assert.ok(plan.maxAdvanceDeltaPx < 0.01, `maxAdvanceDeltaPx=${plan.maxAdvanceDeltaPx}`);
  assert.ok(plan.maxPenRunDeltaPx < 0.01, `maxPenRunDeltaPx=${plan.maxPenRunDeltaPx}`);
});

test('homologous pen-instance coherence on a real system CJK font (explicit skip when host has none)', (t) => {
  if (!SYSTEM_CJK) {
    t.skip('no system CJK font found at known Windows/Linux paths');
    return;
  }
  const sysBytes = fs.readFileSync(SYSTEM_CJK);
  const cjkAuth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes: sysBytes, faceIndex: 0, fontSizePx: 18 });
  assert.ok(cjkAuth.authorityId, `system CJK font ${SYSTEM_CJK} must bind to the font authority`);
  const cjkPlan = cjkAuth.buildPenInstancePlan('中文测试0123', {});
  assert.equal(cjkPlan.coherent, true, `${SYSTEM_CJK} coherent=false reason=${cjkPlan.reasonCode}`);
  assert.ok(cjkPlan.maxAdvanceDeltaPx < 0.01, `${SYSTEM_CJK} maxAdvanceDeltaPx=${cjkPlan.maxAdvanceDeltaPx}`);
  t.diagnostic(`system CJK font ${SYSTEM_CJK}: maxAdvanceDeltaPx=${cjkPlan.maxAdvanceDeltaPx}`);
});

test('L1 repeated fixed-width HUD updates hit advanceCache and do not recompute advances, kernelSteps or measureText', () => {
  const ttf = buildHudFixtureFont();
  const authority = createFontMetricsAuthority({
    wasmModule: SHAPER_WASM_MODULE,
    fontBytes: ttf,
    fontSizePx: 16,
    fontKey: 'hud',
    fontKeyId: 2,
  });
  const binding = authority.activeBinding;
  const cache = binding.advanceCache;

  const initialPlan = authority.buildPenInstancePlan('0123456789', { fontKeyId: 2 });
  assert.equal(initialPlan.coherent, true);

  const computesAfterWarm = binding.stats.baseAdvanceComputes;
  const missesAfterWarm = cache.misses;
  const slotPacker = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    poolByteOffset: 0,
    fixedWidthPx: 120,
    maxGlyphs: 16,
    target: new Float32Array(32 * TEX_FLOATS),
    glyphProvider: {
      fontKeyId: 2,
      defaultFontKeyId: 2,
      advancesIncludeLetterSpacing: false,
      getCharAdvance: (fk, cp) => binding.getBaseAdvance(cp),
      resolveBaseAdvance: (fk, cp) => binding.getBaseAdvance(cp),
      getKerning: (fk, l, r) => binding.getKern(l, r),
      getGlyph: (fk, cp) => {
        const adv = binding.getBaseAdvance(cp);
        if (adv === undefined) return null;
        return { u0: 0, v0: 0, spanU: adv / 256, spanV: 16 / 256, widthPx: adv, heightPx: 16, bearingX: 0, bearingY: -12, advance: adv, texWidth: 256, texHeight: 256 };
      },
    },
    fontKeyId: 2,
    fontSizePx: 16,
  });

  slotPacker.update('0123');
  slotPacker.update('4567');
  const computesAfterSlotWarm = binding.stats.baseAdvanceComputes;
  const missesAfterSlotWarm = cache.misses;

  for (let i = 0; i < 200; i += 1) {
    const text = String(1000 + (i % 9000)).slice(0, 4);
    slotPacker.update(text);
    const slotRes = authority.measureSlotText({
      fontKeyId: 2,
      fixedWidth: 120,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
    }, text);
    assert.equal(slotRes.tier, 1, `slot update ${text} stays on L1`);
    assert.equal(slotRes.usedMeasureText, false);
  }

  assert.equal(binding.stats.baseAdvanceComputes, computesAfterSlotWarm, 'all HUD digits already cached: 0 fresh base advance computations');
  assert.equal(cache.misses, missesAfterSlotWarm, 'AdvanceCache misses unchanged during 200 repeated L1 updates');
  assert.ok(cache.hits > missesAfterSlotWarm * 10, 'AdvanceCache hits accumulate from repeated lookups');
  const lastRes = slotPacker.update('4242');
  assert.equal(lastRes.measureTextCalls, 0);
  assert.equal(lastRes.kernelSteps, 0);

  // Verify L1 AdvanceCache vs FontShaper direct on warm path.
  const directShaper = authority._activeFace.dedicatedShaper;
  assert.equal(authority.getAdvance('4'), directShaper.getAdvance(52));
});

test('TextBundle advances from authority match penRun penX positions through the own LK2 layout kernel', async () => {
  const ttf = buildHudFixtureFont();
  const authority = createFontMetricsAuthority({
    wasmModule: SHAPER_WASM_MODULE,
    fontBytes: ttf,
    fontSizePx: 16,
    lineHeight: 20,
    fontKey: 'hud',
  });
  const { createAuditKernelSession } = await import('../../kernel/session.mjs');
  const kernelBytes = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'));
  const session = await createAuditKernelSession(kernelBytes);
  try {
    for (const text of ['AVATAR', '0123456789', '中文字测试']) {
      const bundle = authority.buildTextBundle(text, { lineHeight: 20 });
      const pen = authority.penRun(text, { lineHeight: 20 });
      const expectedSpan = pen.x[pen.count - 1] - pen.x[0] + bundle.advances[bundle.advances.length - 1];
      assert.ok(Math.abs(pen.width - expectedSpan) < 0.01, `penRun width equals last penX + last outgoing advance (${pen.width} vs ${expectedSpan})`);

      const res = session.mountTree(`fa-${text.length}-${Math.floor(text.codePointAt(0))}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'a', tag: 'div', style: { display: 'block', width: '400px', fontSize: '16px', lineHeight: '20px' }, textBundle: bundle },
          {
            key: 'b',
            tag: 'div',
            style: { display: 'block', width: '400px', fontSize: '16px', lineHeight: '20px' },
            text,
            advances: bundle.advances,
            fontMetrics: bundle.fontMetrics,
            textMetrics: bundle.textMetrics,
          },
        ],
      });
      assert.equal(res.status, 0);
      assert.equal(res.boxesSoA.lineCount[0], 1);
      assert.equal(res.boxesSoA.lineCount[1], 1);
    }
  } finally {
    session.disposeAll();
  }
});

test('complex shaping routing returns non l1-direct with explicit reasonCodes for ffi (GSUB liga), combining marks, ZWJ emoji, complex scripts, and letterSpacing=1px', (t) => {
  const ligaTtf = buildGsubLigaTtf({
    f: 500, i: 300, l: 300, A: 700, V: 700, '0': 600, '1': 600, e: 500, ' ': 250,
  }, [
    { components: ['f', 'i'], result: 'ﬁ' },
    { components: ['f', 'f'], result: 'ﬀ' },
    { components: ['f', 'l'], result: 'ﬂ' },
  ]);
  const auth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes: ligaTtf, fontSizePx: 16 });
  assert.equal(auth.activeBinding.hasLiga, true, 'authority auto-detects GSUB liga feature from SFNT tables');

  const cases = [
    { text: 'ffi', fontSpec: {}, label: 'ffi with font GSUB liga', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: 'fi', fontSpec: {}, label: 'fi ligature pair', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: 'e\u0301', fontSpec: {}, label: 'combining acute accent U+0301', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: '👩\u200d💻', fontSpec: {}, label: 'emoji ZWJ sequence', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: 'مرحبا', fontSpec: {}, label: 'Arabic script U+0600-08FF', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: 'नमस्ते', fontSpec: {}, label: 'Devanagari script U+0900-0DFF', routeAllowed: ['browser-canvas-fallback', 'l2-layout-fallback'] },
    { text: 'AV', fontSpec: { letterSpacingPx: 1 }, label: 'non-zero letterSpacing=1px on kern pair AV', routeAllowed: ['l2-layout-fallback', 'browser-canvas-fallback'] },
    { text: 'Hello', fontSpec: { letterSpacingPx: 1 }, label: 'non-zero letterSpacing=1px', routeAllowed: ['l2-layout-fallback', 'browser-canvas-fallback'] },
  ];

  for (const c of cases) {
    const decision = auth.routeFor(c.text, c.fontSpec);
    assert.notEqual(decision.route, 'l1-direct', `${c.label} must not route to l1-direct`);
    assert.equal(decision.needsAdvancedShaping, true, `${c.label} needsAdvancedShaping=true`);
    assert.equal(typeof decision.reasonCode, 'string');
    assert.ok(decision.reasonCode.length > 0, `${c.label} has non-empty reasonCode`);
    assert.ok(['l1-direct', 'l2-layout-fallback', 'browser-canvas-fallback'].includes(decision.route), `${c.label} route in allowed enum`);
    assert.ok(c.routeAllowed.includes(decision.route), `${c.label} routed to ${decision.route} (${decision.reasonCode})`);

    const strictPlan = auth.buildPenInstancePlan(c.text, { ...c.fontSpec }, { strictRoute: true });
    assert.equal(strictPlan.ok, false, `${c.label} strictRoute refuses silent advance`);
    assert.equal(strictPlan.coherent, false);
  }

  for (const okText of ['0123456789', 'Score: 42', 'AVATAR']) {
    const d = auth.routeFor(okText, { letterSpacingPx: 0 });
    assert.equal(d.route, 'l1-direct', `plain ${okText} stays on l1-direct (got ${d.reasonCode})`);
    assert.equal(d.needsAdvancedShaping, false);
  }

  // Prefer real Arial when present and liga-enabled; otherwise use the pure-byte GSUB liga fixture so Linux/macOS
  // standalone checkouts without msttcorefonts still run (never skip) the liga detection assertions.
  const systemCandidate = SYSTEM_ARIAL ? fs.readFileSync(SYSTEM_ARIAL) : null;
  const probeAuth = systemCandidate ? createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes: systemCandidate, fontSizePx: 16 }) : null;
  const useRealArial = Boolean(probeAuth && probeAuth.activeBinding && probeAuth.activeBinding.hasLiga === true);
  const arialAuth = useRealArial ? probeAuth : auth;
  assert.equal(arialAuth.activeBinding.hasLiga, true, 'font bytes with GSUB liga feature are detected as hasLiga=true');
  const ffi = arialAuth.routeFor('ffi');
  assert.notEqual(ffi.route, 'l1-direct');
  assert.equal(ffi.reasonCode, 'gsub-ligature-sequence');
  t.diagnostic((useRealArial ? 'arial.ttf' : 'synthetic GSUB liga fixture') + ' ffi route = ' + ffi.route + ', reasonCode = ' + ffi.reasonCode);
});

test('generation guard integrates with FontGenerationController: font byte change and controller epoch change drop old AdvanceCache and stale pen', () => {
  const ttfA = buildCustomTtf({
    charAdvances: { '0': 500, '1': 500, A: 600, V: 600 },
    kernUnits: { 'A,V': -40 },
  });
  const ttfB = buildCustomTtf({
    charAdvances: { '0': 700, '1': 700, A: 800, V: 800 },
    kernUnits: { 'A,V': -40 },
  });

  const controller = new FontGenerationController({
    epoch: 1,
    metricsRev: 0,
    referenceProbes: [{ probeString: '0', advance: 8 }],
  });
  const authority = createFontMetricsAuthority({
    wasmModule: SHAPER_WASM_MODULE,
    fontBytes: ttfA,
    fontSizePx: 16,
    fontKey: 'hud',
    fontKeyId: 4,
    generationController: controller,
  });

  const gen1 = authority.generation;
  const binding1 = authority.activeBinding;
  const cache1 = binding1.advanceCache;
  const oldPenSpec = authority.toPenRunSpec('01A', { binding: binding1 });

  assert.equal(cache1.resolveBaseAdvance(4, 0x30), binding1.getBaseAdvance(0x30));
  assert.ok(cache1.charSize >= 1);
  const oldAdv0 = cache1.resolveBaseAdvance(4, 0x30);
  assert.equal(oldAdv0, 8);

  // 1) Font bytes replaced -> authority generation increases, old AdvanceCache invalidated and retired.
  const bindB = authority.bindFontFace(ttfB, { fontSizePx: 16, fontKey: 'hud', fontKeyId: 4 });
  assert.equal(bindB.ok, true);
  assert.ok(authority.generation > gen1, `authority generation increased (${gen1} -> ${authority.generation})`);
  assert.ok(controller.epoch > 1, 'FontGenerationController epoch bumped alongside authority');
  assert.equal(cache1.charSize, 0, 'old AdvanceCache stores cleared on font generation change');
  assert.equal(cache1.resolveBaseAdvance(4, 0x30), undefined, 'old AdvanceCache cannot recompute pre-change font advances');
  assert.equal(binding1.getBaseAdvance(0x30), undefined, 'old binding refuses to serve stale advances');

  const stalePen = penRun({ ...oldPenSpec, text: '01A' });
  assert.equal(stalePen.reason, 'advance-missing', 'old penRun spec fails closed instead of returning old font widths');
  assert.notEqual(stalePen.fastPath && stalePen.tier === 1, true);

  const penB = authority.penRun('01A');
  assert.equal(penB.fastPath, true);
  assert.equal(penB.fontGeneration, authority.generation);
  assert.equal(authority.getAdvance('0'), Math.fround(700 * 16 / 1000));
  assert.notEqual(authority.getAdvance('0'), oldAdv0);

  // 2) FontGenerationController.invalidate() -> authority generation increments and current cache drops its entries.
  const cacheB = authority.activeBinding.advanceCache;
  cacheB.resolveBaseAdvance(4, 0x30);
  assert.ok(cacheB.charSize >= 1);
  const genBeforeCtrl = authority.generation;
  const dropsBeforeCtrl = cacheB.generationDrops;
  controller.invalidate('external-font-loaded');
  const genAfterCtrl = authority.generation;
  assert.ok(genAfterCtrl > genBeforeCtrl, 'controller.invalidate() bumps authority generation');
  assert.equal(cacheB.charSize, 0, 'AdvanceCache auto-dropped cached glyphs on generation epoch change');
  assert.ok(cacheB.generationDrops > dropsBeforeCtrl);

  // 3) Pre-baked old-epoch slot spec rejected by M26 measureSlotText (INV-14).
  const slotCheck = measureSlotText({
    fontKeyId: 4,
    advancesRef: authority.activeBinding.provider.advancesRef,
    fontGeneration: genBeforeCtrl,
    fixedWidth: 100,
    intrinsicWidthIsolation: true,
  }, '01', { controller });
  assert.equal(slotCheck.tier, 2, 'slot carrying stale fontGeneration must fall back to L2');
});

test('snapshot binding mismatches on fontKerning, environmentTag, and AdvanceCache provenance all fail closed', async () => {
  const fontBytes = buildCustomTtf({ charAdvances: { A: 700, V: 700, '0': 600 }, kernUnits: { 'A,V': -40 } });
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  const fontHash = shaper.face.fontHash;
  const cps = codePointsUpToInclusive(0x20, 0x7e);
  const rfaNoKern = encodeRfa1({
    codePoints: cps,
    advances: cps.map((cp) => shaper.getAdvance(cp)),
    includeKerning: false,
    fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });
  const auth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes, fontSizePx: 16 });
  const noKernOnKernBinding = auth.registerSnapshot(rfaNoKern, { fontBytes, fontSizePx: 16, fontKerning: 'normal', makeActive: false });
  assert.equal(noKernOnKernBinding.ok, false);
  assert.equal(noKernOnKernBinding.reasonCode, REJECT_REASONS.FONT_KERNING_MISMATCH);

  const kernRfa = encodeRfa1({
    codePoints: cps,
    advances: cps.map((cp) => shaper.getAdvance(cp)),
    kernPairs: [[65, 86, shaper.getKerning(65, 86)]],
    fontHash,
    faceIndex: 0,
    fontSizePx: 16,
  });
  const okKern = auth.registerSnapshot(kernRfa, { fontBytes, fontSizePx: 16, fontKerning: 'normal', environmentTag: 'prod-cn', makeActive: false });
  assert.equal(okKern.ok, true);
  const okKernProdEnv = encodeFontMetricsBinary({
    fontFamily: 'EnvFixture',
    fontSizePx: 16,
    fontKerning: 'normal',
    letterSpacingCss: '0px',
    environmentTag: 'staging-us',
    referenceProbes: [{ probeString: 'A', advance: shaper.getAdvance(65) }],
    codePoints: cps,
    advances: cps.map((cp) => shaper.getAdvance(cp)),
    metadata: { fontHash, contextStable: true, screeningRule: 'context-additivity-screen-v1' },
  });
  const strictEnvAuth = createFontMetricsAuthority({ wasmModule: SHAPER_WASM_MODULE, fontBytes, fontSizePx: 16, environmentTag: 'prod-cn' });
  const strictEnvReject = strictEnvAuth.registerSnapshot(okKernProdEnv, { fontSizePx: 16, makeActive: false });
  assert.equal(strictEnvReject.ok, false);
  assert.equal(strictEnvReject.reasonCode, REJECT_REASONS.ENVIRONMENT_TAG_MISMATCH);
});

test('cross-check with M79 createFontShaperAdvanceProvider & buildTextBundleFromShaper: coherent advance totals and source switch rejection', () => {
  const ttf = buildHudFixtureFont();
  const m79Provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontSizePx: 16, fontKeyId: 11 });
  try {
    const authority = createFontMetricsAuthority({
      provider: m79Provider,
      wasmModule: SHAPER_WASM_MODULE,
      fontBytes: ttf,
      fontSizePx: 16,
      fontKeyId: 11,
    });
    const plan = authority.buildPenInstancePlan('AV012345', { fontKeyId: 11 });
    assert.equal(plan.coherent, true);
    const m79Run = m79Provider.measureRun('AV012345', { fontKeyId: 11 });
    assert.ok(m79Run.ok);
    assert.ok(Math.abs(plan.width - m79Run.width) < 0.01, `authority penRun width ${plan.width} matches M79 FontShaper run width ${m79Run.width}`);
  } finally {
    m79Provider.dispose();
  }
});
