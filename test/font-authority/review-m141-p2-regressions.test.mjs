import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontMetricsAuthority,
  REJECT_REASONS,
} from '../../src/font-authority/index.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));

const FONT_BYTES = buildCustomTtf({
  unitsPerEm: 1000,
  charAdvances: { A: 700, V: 700, '0': 600, ' ': 250 },
  kernUnits: { 'A,V': -80 },
});
const SHAPER = await loadFontShaper(WASM_BYTES);
SHAPER.openFont(FONT_BYTES, { faceIndex: 0, fontSizePx: 16 });
const FONT_HASH = SHAPER.face.fontHash;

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
    || auth.authorityId && auth.authorityId.fontFingerprint;
  assert.equal(typeof digest, 'string', 'bound authority exposes a face digest/fingerprint');
  assert.ok(digest.length > 0);
  return digest;
}

test('M141 P2: bound authority rejects bogus fontFaceDigest/fontFingerprint at request time (route + pen agree)', () => {
  const auth = boundAuthority();
  assert.equal(auth.activeBinding.fontKeyId, 7);
  const digest = boundDigestOf(auth);

  const bogusSpecs = [
    { fontFaceDigest: 'totally-bogus' },
    { fontFingerprint: 'totally-bogus' },
    { fontKeyId: 7, fontFaceDigest: 'bogus-digest' },
    { fontKeyId: 7, fontFingerprint: 'bogus-digest' },
    { fontKey: 'probe', fontFaceDigest: 'bogus-digest' },
    { fontHash: FONT_HASH, fontFaceDigest: 'bogus-digest' },
    { fontFaceDigest: '' },
    { fontFingerprint: '' },
  ];
  for (const spec of bogusSpecs) {
    const decision = auth.routeFor('AV', spec);
    assert.notEqual(decision.route, 'l1-direct', `routeFor must not stay on l1-direct for bogus digest spec ${JSON.stringify(spec)}`);
    assert.equal(decision.needsAdvancedShaping, true, `needsAdvancedShaping must be true for ${JSON.stringify(spec)}`);
    assert.equal(decision.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH, `routeFor reasonCode for ${JSON.stringify(spec)}`);

    assert.equal(auth.classifyShaping('AV', spec).route, decision.route, 'classifyShaping agrees with routeFor');
    assert.equal(auth.needsAdvancedShaping('AV', spec), true, 'needsAdvancedShaping() helper agrees');

    const pen = auth.penRun('AV', spec);
    assert.equal(pen.fastPath, false, `penRun must reject ${JSON.stringify(spec)}`);
    assert.equal(pen.reason, REJECT_REASONS.FONT_HASH_MISMATCH, `penRun reason for ${JSON.stringify(spec)}`);
  }

  // The correct digest/fingerprint (alone, and combined with correct identity/hash) still binds.
  const goodSpecs = [
    {},
    { fontFaceDigest: digest },
    { fontFingerprint: digest },
    { fontKeyId: 7, fontFaceDigest: digest },
    { fontKeyId: 7, fontFingerprint: digest },
    { fontKey: 'probe', fontFingerprint: digest },
    { fontHash: FONT_HASH, fontFaceDigest: digest },
  ];
  for (const spec of goodSpecs) {
    const decision = auth.routeFor('AV', spec);
    assert.equal(decision.route, 'l1-direct', `correct digest spec ${JSON.stringify(spec)} stays l1-direct`);
    assert.equal(decision.needsAdvancedShaping, false);
    const pen = auth.penRun('AV', spec);
    assert.equal(pen.fastPath, true, `penRun fastPath for correct spec ${JSON.stringify(spec)}`);
  }
});

test('M141 R2 P2-1: both digest aliases present -> each field fail-closed (route/pen/packer agree)', () => {
  const auth = boundAuthority();
  const digest = boundDigestOf(auth);

  const bogusDualSpecs = [
    { fontFaceDigest: digest, fontFingerprint: 'totally-bogus' },
    { fontFaceDigest: digest, fontFingerprint: '' },
    { fontKeyId: 7, fontFaceDigest: digest, fontFingerprint: 'bogus-digest' },
    { fontKeyId: 7, fontFaceDigest: 'totally-bogus', fontFingerprint: digest },
    { fontFaceDigest: 'totally-bogus', fontFingerprint: 'also-bogus' },
    { fontFaceDigest: digest, fontFingerprint: 12345 },
  ];
  for (const spec of bogusDualSpecs) {
    const decision = auth.routeFor('AV', spec);
    assert.notEqual(decision.route, 'l1-direct', `routeFor must not stay on l1-direct for dual-alias spec ${JSON.stringify(spec)}`);
    assert.equal(decision.needsAdvancedShaping, true, `needsAdvancedShaping must be true for ${JSON.stringify(spec)}`);
    assert.equal(decision.reasonCode, REJECT_REASONS.FONT_HASH_MISMATCH, `routeFor reasonCode for ${JSON.stringify(spec)}`);

    assert.equal(auth.classifyShaping('AV', spec).route, decision.route, 'classifyShaping agrees with routeFor');
    assert.equal(auth.needsAdvancedShaping('AV', spec), true, 'needsAdvancedShaping() helper agrees');

    const pen = auth.penRun('AV', spec);
    assert.equal(pen.fastPath, false, `penRun must reject ${JSON.stringify(spec)}`);
    assert.equal(pen.reason, REJECT_REASONS.FONT_HASH_MISMATCH, `penRun reason for ${JSON.stringify(spec)}`);

    assert.throws(
      () => auth.createSlotPacker(spec),
      (err) => err && err.reasonCode === REJECT_REASONS.FONT_HASH_MISMATCH,
      `createSlotPacker must throw FONT_HASH_MISMATCH for ${JSON.stringify(spec)}`,
    );
  }

  // Both aliases correct (or one null/absent alias with the other correct) still binds.
  const goodDualSpecs = [
    { fontFaceDigest: digest, fontFingerprint: digest },
    { fontKeyId: 7, fontFaceDigest: digest, fontFingerprint: digest },
    { fontFaceDigest: digest, fontFingerprint: null },
    { fontFaceDigest: null, fontFingerprint: digest },
  ];
  for (const spec of goodDualSpecs) {
    const decision = auth.routeFor('AV', spec);
    assert.equal(decision.route, 'l1-direct', `dual-alias correct spec ${JSON.stringify(spec)} stays l1-direct`);
    assert.equal(decision.needsAdvancedShaping, false);
    const pen = auth.penRun('AV', spec);
    assert.equal(pen.fastPath, true, `penRun fastPath for dual-alias correct spec ${JSON.stringify(spec)}`);
    assert.doesNotThrow(() => auth.createSlotPacker(spec), `createSlotPacker accepts ${JSON.stringify(spec)}`);
  }
});

test('M141 P2: empty authority still rejects any explicit digest/fingerprint constraint (no D1b regression)', () => {
  const empty = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(empty.authorityId, null);

  for (const spec of [
    { fontFaceDigest: 'anything' },
    { fontFingerprint: 'anything' },
    { fontKeyId: 7, fontFaceDigest: 'anything' },
  ]) {
    const decision = empty.routeFor('AV', spec);
    assert.notEqual(decision.route, 'l1-direct', `empty authority must not route ${JSON.stringify(spec)} to l1-direct`);
    assert.equal(decision.needsAdvancedShaping, true);
    assert.equal(typeof decision.reasonCode, 'string');
    assert.ok(decision.reasonCode.length > 0);
  }
});
