import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontMetricsAuthority,
  REJECT_REASONS,
  computeFontFingerprint,
  hashValuesEqual,
  fnv1a32,
  hasLigaFeature,
} from '../../src/font-authority/index.mjs';
import { buildCustomTtf, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { encodeRfa1 } from '../../tools/rust-font-baker/rfa1-encoder.mjs';
import { TEX_FLOATS } from '../../src/text-pack/glyph-atlas-index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));

const FONT_BYTES = buildCustomTtf({
  unitsPerEm: 1000,
  charAdvances: { A: 700, V: 700, '0': 600, ' ': 250 },
  kernUnits: { 'A,V': -80 },
});

async function makeRfa(fontBytes) {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(fontBytes, { faceIndex: 0, fontSizePx: 16 });
  const cps = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);
  const rfa = encodeRfa1({
    codePoints: cps,
    advances: Array.from(shaper.getAdvances(cps)),
    kernPairs: [[65, 86, shaper.getKerning(65, 86)]],
    includeKerning: true,
    fontHash: shaper.face.fontHash,
    fontSizePx: 16,
  });
  return { shaper, fontHash: shaper.face.fontHash, rfa };
}

function boundAuthority() {
  return createFontMetricsAuthority({
    wasmBytes: WASM_BYTES,
    fontBytes: FONT_BYTES,
    fontSizePx: 16,
    fontKeyId: 7,
    fontKey: 'probe',
  });
}

function boundDigestOf(auth) {
  const face = auth.activeBinding && auth.activeBinding.face;
  const digest = (face && face.fontFaceDigest) || (face && face.fingerprint && face.fingerprint.digest)
    || (auth.activeBinding && auth.activeBinding.fontFingerprint)
    || (auth.activeBinding && auth.activeBinding.fontFaceDigest)
    || (auth.authorityId && auth.authorityId.fontFingerprint);
  assert.equal(typeof digest, 'string', 'bound authority exposes a face digest/fingerprint');
  assert.ok(digest.length > 0);
  return digest;
}

const REAL_DIGEST = computeFontFingerprint(FONT_BYTES, 0).digest;

function assertRequestRejected(auth, spec, reasonCode, label) {
  const decision = auth.routeFor('AV', spec);
  assert.notEqual(decision.route, 'l1-direct', `${label}: routeFor must not stay l1-direct for ${JSON.stringify(spec)}`);
  assert.equal(decision.needsAdvancedShaping, true, `${label}: needsAdvancedShaping for ${JSON.stringify(spec)}`);
  assert.equal(decision.reasonCode, reasonCode, `${label}: routeFor reasonCode for ${JSON.stringify(spec)}`);
  assert.equal(auth.classifyShaping('AV', spec).route, decision.route, `${label}: classifyShaping agrees`);
  assert.equal(auth.needsAdvancedShaping('AV', spec), true, `${label}: helper agrees`);
  const pen = auth.penRun('AV', spec);
  assert.equal(pen.fastPath, false, `${label}: penRun must reject ${JSON.stringify(spec)}`);
  assert.equal(pen.reason, reasonCode, `${label}: penRun reason for ${JSON.stringify(spec)}`);
}

test('M191-A: request-time faceIndex is a hard constraint (no cross-face derivation on live authorities)', () => {
  const auth = boundAuthority();
  assert.equal(auth.activeBinding.faceIndex, 0);

  for (const spec of [
    { faceIndex: 1 },
    { faceIndex: 1, fontKeyId: 7 },
    { faceIndex: 1, fontHash: auth.activeBinding.fontHash },
    { faceIndex: 1, fontSizePx: 20 },
    { faceIndex: -1 },
    { faceIndex: 1.5 },
    { faceIndex: 'x' },
    { faceIndex: NaN },
  ]) {
    assertRequestRejected(auth, spec, REJECT_REASONS.FACE_INDEX_MISMATCH, 'live faceIndex');
  }

  // buildTextBundle / buildPenInstancePlan agree with penRun.
  const bundle = auth.buildTextBundle('AV', { faceIndex: 1 });
  assert.equal(bundle.ok, false);
  assert.equal(bundle.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);
  const plan = auth.buildPenInstancePlan('AV', { faceIndex: 1 });
  assert.equal(plan.ok, false);
  assert.equal(plan.coherent, false);
  assert.equal(plan.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);
  const measured = auth.measureSlotText({ faceIndex: 1 }, 'AV');
  assert.equal(measured.fastPath, false);
  assert.equal(measured.reason, REJECT_REASONS.FACE_INDEX_MISMATCH);

  // The derivable dimensions still derive: a fresh size on the same face binds.
  assert.equal(auth.penRun('AV', { fontSizePx: 20 }).fastPath, true, 'fontSizePx derivation on the same face still works');
  assert.equal(auth.penRun('AV', { faceIndex: 0 }).fastPath, true, 'exact faceIndex still binds');
  assert.equal(auth.routeFor('AV', { faceIndex: 0 }).route, 'l1-direct');
});

test('M191-A2: TTC faces never cross-bind on fontKeyId+faceIndex or bare faceIndex requests', async () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 600, V: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { A: 900, V: 900 } });
  const ttc = buildTtc([face0, face1]);
  const fp0 = computeFontFingerprint(ttc, 0);
  const fp1 = computeFontFingerprint(ttc, 1);
  assert.notEqual(fp0.digest, fp1.digest, 'TTC faces have distinct table fingerprints');

  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  assert.equal(auth.bindFontFace(ttc, { faceIndex: 0, fontSizePx: 16, fontKeyId: 11, fontKey: 'face0' }).ok, true);

  // Face 1 is not bound yet: bare and identity-locked faceIndex=1 requests must reject, never
  // silently serve face 0 advances.
  assertRequestRejected(auth, { faceIndex: 1 }, REJECT_REASONS.FACE_INDEX_MISMATCH, 'ttc unbound face1 bare');
  assertRequestRejected(auth, { fontKeyId: 11, faceIndex: 1 }, REJECT_REASONS.FACE_INDEX_MISMATCH, 'ttc unbound face1 locked');
  assertRequestRejected(auth, { fontFaceDigest: fp1.digest }, REJECT_REASONS.FONT_HASH_MISMATCH, 'ttc unbound face1 digest');
  assert.equal(auth.getAdvance(65, { faceIndex: 1 }), undefined, 'getAdvance refuses the unbound face');

  assert.equal(auth.bindFontFace(ttc, { faceIndex: 1, fontSizePx: 16, fontKeyId: 12, fontKey: 'face1' }).ok, true);
  const advFace0 = auth.getAdvance(65, { fontKeyId: 11 });
  const advFace1 = auth.getAdvance(65, { fontKeyId: 12 });
  assert.ok(Math.abs(advFace0 - 9.6) < 1e-4, `face0 advance ${advFace0}`);
  assert.ok(Math.abs(advFace1 - 14.4) < 1e-4, `face1 advance ${advFace1}`);

  // Each face binds under its own identity/digest; crossed identity+faceIndex pairs reject.
  assert.equal(auth.penRun('AV', { fontKeyId: 11 }).fastPath, true);
  assert.ok(Math.abs(auth.penRun('AV', { fontKeyId: 11 }).x[1] - 9.6) < 1e-4);
  assert.equal(auth.penRun('AV', { fontKeyId: 12 }).fastPath, true);
  assert.equal(auth.penRun('AV', { faceIndex: 0 }).fastPath, true);
  assert.ok(Math.abs(auth.penRun('AV', { faceIndex: 0 }).x[1] - 9.6) < 1e-4, 'bare faceIndex=0 serves face 0');
  assert.equal(auth.penRun('AV', { fontFaceDigest: fp0.digest }).fastPath, true);
  assert.ok(Math.abs(auth.penRun('AV', { fontFaceDigest: fp0.digest }).x[1] - 9.6) < 1e-4, 'face0 digest serves face 0');
  assertRequestRejected(auth, { fontKeyId: 11, faceIndex: 1 }, REJECT_REASONS.FACE_INDEX_MISMATCH, 'ttc crossed 11+face1');
  assertRequestRejected(auth, { fontKeyId: 12, faceIndex: 0 }, REJECT_REASONS.FACE_INDEX_MISMATCH, 'ttc crossed 12+face0');
  assertRequestRejected(auth, { fontKeyId: 11, fontFaceDigest: fp1.digest }, REJECT_REASONS.FONT_HASH_MISMATCH, 'ttc crossed 11+fp1');
  assertRequestRejected(auth, { faceIndex: 2 }, REJECT_REASONS.FACE_INDEX_MISMATCH, 'ttc faceIndex out of range');
});

test('M191-A3: createSlotPacker faceIndex lock is enforced at creation and per update', () => {
  const auth = boundAuthority();
  const target = () => new Float32Array(64 * TEX_FLOATS);

  assert.throws(
    () => auth.createSlotPacker({ faceIndex: 1, target: target() }),
    (err) => err && err.reasonCode === REJECT_REASONS.FACE_INDEX_MISMATCH,
    'creation with mismatched faceIndex throws FACE_INDEX_MISMATCH',
  );
  assert.throws(
    () => auth.createSlotPacker({ fontSpec: { faceIndex: 1 }, target: target() }),
    (err) => err && err.reasonCode === REJECT_REASONS.FACE_INDEX_MISMATCH,
    'fontSpec.faceIndex mismatch throws at creation',
  );

  const packer = auth.createSlotPacker({ fontKeyId: 7, target: target() });
  assert.equal(packer.update('AV').count, 2);
  assert.throws(
    () => packer.update('AV', { faceIndex: 1 }),
    (err) => err && err.reasonCode === REJECT_REASONS.FACE_INDEX_MISMATCH,
    'per-call faceIndex mismatch throws FACE_INDEX_MISMATCH',
  );
  // The failed call leaves the packer usable.
  assert.equal(packer.update('AV').count, 2);
});

test('M191-B: bindFontFace validates fontFaceDigest/fontFingerprint aliases against the face (fail-closed)', () => {
  const bogusSpecs = [
    { fontFaceDigest: 'totally-bogus' },
    { fontFingerprint: 'totally-bogus' },
    { fontFaceDigest: REAL_DIGEST, fontFingerprint: 'totally-bogus' },
    { fontFaceDigest: 'totally-bogus', fontFingerprint: REAL_DIGEST },
    { fontFaceDigest: '' },
    { fontFingerprint: 12345 },
  ];
  for (const extra of bogusSpecs) {
    const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
    const res = auth.bindFontFace(FONT_BYTES, { fontSizePx: 16, fontKeyId: 7, ...extra });
    assert.equal(res.ok, false, `bindFontFace must reject ${JSON.stringify(extra)}`);
    assert.equal(res.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH, `bindFontFace reason for ${JSON.stringify(extra)}`);

    const viaCtor = createFontMetricsAuthority({ wasmBytes: WASM_BYTES, fontBytes: FONT_BYTES, fontSizePx: 16, fontKeyId: 7, ...extra });
    assert.equal(viaCtor.activeBinding, null, `constructor path must not bind with ${JSON.stringify(extra)}`);
  }

  for (const extra of [
    { fontFaceDigest: REAL_DIGEST },
    { fontFingerprint: REAL_DIGEST },
    { fontFaceDigest: REAL_DIGEST, fontFingerprint: REAL_DIGEST },
    { fontFaceDigest: REAL_DIGEST, fontFingerprint: null },
  ]) {
    const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
    const res = auth.bindFontFace(FONT_BYTES, { fontSizePx: 16, fontKeyId: 7, ...extra });
    assert.equal(res.ok, true, `bindFontFace accepts correct digest ${JSON.stringify(extra)}`);
    assert.equal(res.fontFingerprint, REAL_DIGEST);
  }
});

test('M191-B2: shaper-only bindFontFace validates digest aliases against the shaper-reported fingerprint', async () => {
  const shaper = await loadFontShaper(WASM_BYTES);
  shaper.openFont(FONT_BYTES, { faceIndex: 0, fontSizePx: 16 });

  const auth = createFontMetricsAuthority({});
  const bound = auth.bindFontFace(shaper, { fontSizePx: 16, fontKeyId: 7 });
  assert.equal(bound.ok, true);
  const fabricated = bound.fontFingerprint;
  assert.equal(typeof fabricated, 'string');
  assert.notEqual(fabricated, REAL_DIGEST, 'shaper-only fingerprint is the face-scoped fabricated digest');

  const rejected = createFontMetricsAuthority({});
  const res = rejected.bindFontFace(shaper, { fontSizePx: 16, fontKeyId: 7, fontFaceDigest: REAL_DIGEST });
  assert.equal(res.ok, false, 'table-level digest must not validate against a faces-only shaper digest');
  assert.equal(res.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  const rejectedBogus = createFontMetricsAuthority({});
  const resBogus = rejectedBogus.bindFontFace(shaper, { fontSizePx: 16, fontKeyId: 7, fontFingerprint: 'bogus' });
  assert.equal(resBogus.ok, false);
  assert.equal(resBogus.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);

  // Bare shaper bind (no digest claims) still works.
  const plain = createFontMetricsAuthority({});
  assert.equal(plain.bindFontFace(shaper, { fontSizePx: 16, fontKeyId: 7 }).ok, true);
});

test('M191-B3: registerSnapshot rejects caller digest aliases that disagree with every available reference', async () => {
  const { fontHash, rfa } = await makeRfa(FONT_BYTES);

  // Snapshot-only authority: no fontBytes, no bound face. The snapshot's intrinsic fontHash is the
  // only reference, and its deterministic face fingerprint (fnv:<dec>:face:<n>) is derivable.
  const intrinsic = `fnv:${fontHash}:face:0`;
  for (const extra of [
    { fontFaceDigest: 'bogus' },
    { fontFingerprint: 'bogus' },
    { fontFaceDigest: intrinsic, fontFingerprint: 'bogus' },
    { fontFaceDigest: REAL_DIGEST },
  ]) {
    const auth = createFontMetricsAuthority({ fontSizePx: 16 });
    const res = auth.registerSnapshot(rfa, { fontSizePx: 16, fontKerning: 'normal', ...extra });
    assert.equal(res.ok, false, `registerSnapshot must reject ${JSON.stringify(extra)} without a digest reference`);
    assert.equal(res.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH, `registerSnapshot reason for ${JSON.stringify(extra)}`);
  }
  for (const extra of [
    { fontFaceDigest: intrinsic },
    { fontFingerprint: intrinsic },
    { fontFaceDigest: intrinsic, fontFingerprint: intrinsic },
    { fontFaceDigest: intrinsic, fontFingerprint: null },
    {},
  ]) {
    const auth = createFontMetricsAuthority({ fontSizePx: 16 });
    const res = auth.registerSnapshot(rfa, { fontSizePx: 16, fontKerning: 'normal', ...extra });
    assert.equal(res.ok, true, `registerSnapshot accepts ${JSON.stringify(extra)}`);
    assert.equal(res.fontFingerprint, intrinsic);
  }

  // With fontBytes supplied the table-level digest becomes the reference (already covered for the
  // bound-face case by M141; here on a fresh authority).
  const withBytes = createFontMetricsAuthority({ fontSizePx: 16 });
  const resBytes = withBytes.registerSnapshot(rfa, { fontBytes: FONT_BYTES, fontSizePx: 16, fontKerning: 'normal', fontFaceDigest: 'bogus' });
  assert.equal(resBytes.ok, false);
  assert.equal(resBytes.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH);
  const withBytesGood = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(withBytesGood.registerSnapshot(rfa, { fontBytes: FONT_BYTES, fontSizePx: 16, fontKerning: 'normal', fontFaceDigest: REAL_DIGEST }).ok, true);
});

test('M191-C: hash normalization is canonical (0x-prefixed short hex, trim/case) and stays fail-closed', async () => {
  const { fontHash } = await makeRfa(FONT_BYTES);
  const hex8 = fontHash.toString(16).padStart(8, '0');

  // The same hash in every accepted textual spelling compares equal.
  assert.equal(hashValuesEqual(0, '0x0'), true, '0x0 is the u32 zero');
  assert.equal(hashValuesEqual(0, '0x00000000'), true);
  assert.equal(hashValuesEqual(fontHash, hex8), true);
  assert.equal(hashValuesEqual(fontHash, `0x${hex8}`), true);
  assert.equal(hashValuesEqual(fontHash, `0X${hex8.toUpperCase()}`), true);
  assert.equal(hashValuesEqual(fontHash, `  ${hex8}  `), true);
  assert.equal(hashValuesEqual(fontHash, hex8.slice(0, 4)), false, 'truncated hex is not the same hash');
  assert.equal(hashValuesEqual(fontHash, `0x${hex8.slice(0, 4)}`), false, 'truncated 0x hex is not the same hash');

  // Non-canonical / non-hash inputs never compare equal to a real hash.
  for (const bad of ['', '   ', 'x', '0x', '0xZZ', 'deadbeefzz', null, undefined, NaN, -1, 1.5, true]) {
    assert.equal(hashValuesEqual(fontHash, bad), false, `hashValuesEqual(fontHash, ${JSON.stringify(bad)}) must be false`);
  }
  // String-kind equality survives for genuine string digests, but empty strings are not provenance.
  assert.equal(hashValuesEqual('some-digest', 'some-digest'), true);
  assert.equal(hashValuesEqual('', ''), false, 'two empty labels are not equal provenance');
  assert.equal(hashValuesEqual('  ', '  '), false);
  assert.equal(hashValuesEqual(1.5, 1.5), false, 'non-integer numbers are not hashes');
  assert.equal(hashValuesEqual(-1, -1), false);
  assert.equal(hashValuesEqual(true, true), false);

  // End to end: the short 0x spelling binds, a wrong truncated spelling rejects.
  const auth = boundAuthority();
  assert.equal(auth.penRun('AV', { fontHash: `0x${hex8}` }).fastPath, true, '0x-prefixed full hex binds');
  assert.equal(auth.penRun('AV', { fontHash: hex8 }).fastPath, true, 'bare 8-digit hex binds');
  assert.equal(auth.penRun('AV', { fontHash: `0x${hex8.slice(0, 4)}` }).fastPath, false, 'truncated 0x hex rejects');
  assert.equal(auth.validateAuthorityId({ ...auth.authorityId, fontHash: `0x${hex8}` }).ok, true);
});

test('M191-C2: fnv1a32 range arguments are clamped to the buffer and never read out of bounds', () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const full = fnv1a32(bytes);
  assert.equal(fnv1a32(bytes, 0, 999), full, 'end beyond length clamps');
  assert.equal(fnv1a32(bytes, -3), full, 'negative start clamps to 0');
  assert.equal(fnv1a32(bytes, 0, -1), 0x811c9dc5, 'negative end yields the offset basis');
  assert.equal(fnv1a32(bytes, 99), 0x811c9dc5, 'start beyond length yields the offset basis');
  assert.equal(fnv1a32(bytes, 3, 1), 0x811c9dc5, 'end before start yields the offset basis');
  assert.equal(fnv1a32(bytes, NaN), full, 'NaN start falls back to 0');
  assert.equal(fnv1a32(bytes, Infinity), 0x811c9dc5, 'infinite start yields the offset basis');
  assert.equal(fnv1a32(bytes, 1.9), fnv1a32(bytes, 1), 'fractional start truncates');
  assert.equal(fnv1a32(new Uint8Array(0)), 0x811c9dc5);
});

test('M191-D: createSlotPacker locks fontFaceDigest/fontFingerprint identity across font switches', () => {
  const auth = boundAuthority();
  const digest = boundDigestOf(auth);
  const target = () => new Float32Array(64 * TEX_FLOATS);

  assert.throws(
    () => auth.createSlotPacker({ fontFaceDigest: 'bogus', target: target() }),
    (err) => err && err.reasonCode === REJECT_REASONS.FONT_HASH_MISMATCH,
    'creation with bogus digest throws',
  );

  const packer = auth.createSlotPacker({ fontFaceDigest: digest, target: target() });
  assert.equal(packer.update('AV').count, 2);
  const fontKeyIdBefore = packer.inner.fontKeyId;
  assert.equal(fontKeyIdBefore, 7);

  // Per-call digest mismatch throws rather than silently following the anchor.
  assert.throws(
    () => packer.update('AV', { fontFaceDigest: 'bogus' }),
    (err) => err && err.reasonCode === REJECT_REASONS.FONT_HASH_MISMATCH,
    'per-call bogus digest throws FONT_HASH_MISMATCH',
  );

  // Bind a different font: an unlocked packer follows the active binding, a digest-locked one
  // refuses to draw the wrong font.
  const FONT_B = buildCustomTtf({
    unitsPerEm: 1000,
    charAdvances: { A: 900, V: 900, '0': 600, ' ': 250 },
    kernUnits: { 'A,V': -40 },
  });
  assert.equal(auth.bindFontFace(FONT_B, { fontSizePx: 16, fontKeyId: 8, fontKey: 'probeB' }).ok, true);
  assert.throws(
    () => packer.update('AV'),
    (err) => err && err.reasonCode === REJECT_REASONS.FONT_HASH_MISMATCH,
    'digest-locked packer refuses to follow a font switch',
  );

  // Correct per-call identity on the new font still works for an unlocked packer.
  const free = auth.createSlotPacker({ fontKeyId: 8, target: target() });
  assert.equal(free.update('AV').count, 2);
});

test('M191-D2: fontFamily resolves through the bound fontKey/fontFamily aliases (comma lists, case, quotes)', () => {
  const auth = createFontMetricsAuthority({
    wasmBytes: WASM_BYTES,
    fontBytes: FONT_BYTES,
    fontSizePx: 16,
    fontKeyId: 7,
    fontKey: 'probe',
    fontFamily: 'My Font',
  });
  assert.equal(auth.activeBinding.fontKeyId, 7);

  for (const spec of [
    { fontFamily: 'My Font' },
    { fontFamily: 'my font' },
    { fontFamily: "'My Font'" },
    { fontFamily: 'My Font, sans-serif' },
    { fontFamily: 'probe' },
  ]) {
    const decision = auth.routeFor('AV', spec);
    assert.equal(decision.route, 'l1-direct', `fontFamily ${JSON.stringify(spec)} resolves to the bound face`);
    assert.equal(auth.penRun('AV', spec).fastPath, true, `penRun binds for ${JSON.stringify(spec)}`);
  }
  assertRequestRejected(auth, { fontFamily: 'Other Font' }, REJECT_REASONS.FONT_NOT_BOUND, 'unknown fontFamily');

  // A font bound only by fontFamily (no explicit fontKey) is reachable by family and key alike.
  const byFamily = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  assert.equal(byFamily.bindFontFace(FONT_BYTES, { fontSizePx: 16, fontKeyId: 7, fontFamily: 'Solo Family' }).ok, true);
  assert.equal(byFamily.penRun('AV', { fontFamily: 'Solo Family' }).fastPath, true, 'family-only binding resolves by family');
  assert.equal(byFamily.penRun('AV', { fontFamily: 'solo family, serif' }).fastPath, true, 'comma list resolves by first family');
});

test('M191-E: invalid faceIndex values are honest rejects (never throws, never fast-paths)', async () => {
  const { rfa } = await makeRfa(FONT_BYTES);

  // Creation-time invalid faceIndex on registerSnapshot: reject result, not a bare throw.
  for (const fi of [-1, 1.5, 'x', NaN, Infinity]) {
    const auth = createFontMetricsAuthority({ fontSizePx: 16 });
    const res = auth.registerSnapshot(rfa, { faceIndex: fi, fontSizePx: 16, fontKerning: 'normal' });
    assert.equal(res.ok, false, `registerSnapshot faceIndex=${String(fi)} rejects`);
    assert.equal(res.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH, `registerSnapshot faceIndex=${String(fi)} reason`);
  }

  // bindFontFace with an out-of-range face for a single-face font: reject result, not a throw.
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const res = auth.bindFontFace(FONT_BYTES, { fontSizePx: 16, faceIndex: 1 });
  assert.equal(res.ok, false, 'bindFontFace out-of-range faceIndex rejects without throwing');
  assert.equal(auth.activeBinding, null, 'failed bind leaves no active binding');

  const resNegative = auth.bindFontFace(FONT_BYTES, { fontSizePx: 16, faceIndex: -1 });
  assert.equal(resNegative.ok, false, 'bindFontFace negative faceIndex rejects without throwing');

  // computeFontFingerprint still throws RangeError for malformed indices (documented low-level contract),
  // but an in-range-but-absent face degrades to the base hash instead of inventing a table digest.
  assert.throws(() => computeFontFingerprint(FONT_BYTES, -1), RangeError);
  const absent = computeFontFingerprint(FONT_BYTES, 99);
  assert.equal(absent.tablesHashHex, absent.fontHashHex, 'absent face falls back to the whole-file hash');
  assert.equal(hasLigaFeature(FONT_BYTES, 99), false);
});

test('M191-F: M141 invariants still hold (unknown identity, single-field digest, dual aliases fail-closed)', () => {
  const auth = boundAuthority();
  const digest = boundDigestOf(auth);

  assertRequestRejected(auth, { fontKeyId: 999 }, REJECT_REASONS.FONT_NOT_BOUND, 'unknown fontKeyId');
  assertRequestRejected(auth, { fontFaceDigest: 'bogus' }, REJECT_REASONS.FONT_HASH_MISMATCH, 'single bogus digest');
  assertRequestRejected(auth, { fontFaceDigest: digest, fontFingerprint: 'bogus' }, REJECT_REASONS.FONT_HASH_MISMATCH, 'dual alias bogus fingerprint');
  assertRequestRejected(auth, { fontFaceDigest: 'bogus', fontFingerprint: digest }, REJECT_REASONS.FONT_HASH_MISMATCH, 'dual alias bogus face digest');

  // Exact authorityId still validates; a partial candidate still fails closed.
  assert.equal(auth.validateAuthorityId({ ...auth.authorityId }).ok, true);
  assert.equal(auth.validateAuthorityId({ fontHash: auth.authorityId.fontHash }).ok, false);

  // Correct digest forms still bind on every surface.
  assert.equal(auth.penRun('AV', { fontFaceDigest: digest }).fastPath, true);
  assert.equal(auth.penRun('AV', { fontFaceDigest: digest, fontFingerprint: digest }).fastPath, true);
});
