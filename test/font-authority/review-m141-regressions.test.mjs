import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontMetricsAuthority,
  REJECT_REASONS,
  hashValuesEqual,
  fnv1a32,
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

test('M141 D1: routeFor/classifyShaping/needsAdvancedShaping refuse l1-direct for unknown font identity constraints', () => {
  const auth = boundAuthority();
  assert.equal(auth.activeBinding.fontKeyId, 7);
  assert.equal(auth.activeBinding.fontKey, 'probe');

  const unknownIdentitySpecs = [
    { fontKeyId: 999 },
    { fontKey: '__proto__' },
    { fontKey: 'constructor' },
    { fontKey: '' },
    { fontKey: 'no-such-font' },
    { fontFamily: 'no-such-family' },
  ];
  for (const spec of unknownIdentitySpecs) {
    const decision = auth.routeFor('AV', spec);
    assert.notEqual(decision.route, 'l1-direct', `routeFor must not stay on l1-direct for unknown spec ${JSON.stringify(spec)}`);
    assert.equal(decision.needsAdvancedShaping, true, `needsAdvancedShaping must be true for ${JSON.stringify(spec)}`);
    assert.equal(decision.reasonCode, REJECT_REASONS.FONT_NOT_BOUND, `routeFor reason for ${JSON.stringify(spec)}`);

    assert.equal(auth.classifyShaping('AV', spec).route, decision.route, 'classifyShaping agrees with routeFor');
    assert.equal(auth.needsAdvancedShaping('AV', spec), true, 'needsAdvancedShaping() helper agrees');

    // penRun already rejects the same request; route and pen must agree on honesty.
    const pen = auth.penRun('AV', spec);
    assert.equal(pen.fastPath, false);
    assert.equal(pen.reason, REJECT_REASONS.FONT_NOT_BOUND);
  }

  // Correct identity and unconstrained requests still route to l1-direct.
  for (const spec of [{}, { fontKeyId: 7 }, { fontKey: 'probe' }, { fontKey: 'PROBE' }, { fontFamily: 'probe' }]) {
    const decision = auth.routeFor('AV', spec);
    assert.equal(decision.route, 'l1-direct', `known spec ${JSON.stringify(spec)} stays l1-direct`);
    assert.equal(decision.needsAdvancedShaping, false);
  }
});

test('M141 D1b: routeFor on an authority with no bound font never claims l1-direct for explicit constraints', () => {
  const empty = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(empty.authorityId, null);

  for (const spec of [
    { fontKeyId: 999 },
    { fontKey: 'x' },
    { fontHash: 0xdeadbeef },
    { metricAlgoVersion: 'audit-metrics-v99' },
    { faceIndex: 3 },
  ]) {
    const decision = empty.routeFor('AV', spec);
    assert.notEqual(decision.route, 'l1-direct', `empty authority must not route ${JSON.stringify(spec)} to l1-direct`);
    assert.equal(decision.needsAdvancedShaping, true);
    assert.equal(typeof decision.reasonCode, 'string');
    assert.ok(decision.reasonCode.length > 0);
  }

  // Unconstrained text-only routing on an empty authority keeps its pure shape classification
  // (routeFor is also a stateless shaping classifier); binding honesty is enforced by pen/bundle APIs.
  const unconstrained = empty.routeFor('AV', {});
  assert.equal(unconstrained.route, 'l1-direct');
  assert.equal(unconstrained.reasonCode, 'l1-simple-codepoint-run');
});

test('M141 D2: validateAuthorityId requires an exact full-field match against the active authorityId', () => {
  const auth = boundAuthority();
  const id = auth.authorityId;

  // Exact copy (and the frozen object itself) validate.
  assert.equal(auth.validateAuthorityId({ ...id }).ok, true);
  assert.equal(auth.validateAuthorityId(id).ok, true);
  assert.equal(auth.validateAuthorityId({ ...id, generation: auth.generation }).ok, true);

  // Partial candidates must fail closed, naming the first missing/mismatched field.
  const partials = [
    [{}, 'sourceKind'],
    [{ sourceKind: id.sourceKind }, 'fontHash'],
    [{ sourceKind: id.sourceKind, fontHash: id.fontHash }, 'faceIndex'],
    [{ sourceKind: id.sourceKind, fontHash: id.fontHash, faceIndex: id.faceIndex }, 'metricAlgoVersion'],
    [{ sourceKind: id.sourceKind, fontHash: id.fontHash, faceIndex: id.faceIndex, metricAlgoVersion: id.metricAlgoVersion }, 'fontSizePx'],
    [{ sourceKind: id.sourceKind, fontHash: id.fontHash, faceIndex: id.faceIndex, metricAlgoVersion: id.metricAlgoVersion, fontSizePx: id.fontSizePx }, 'letterSpacingPx'],
    [{ sourceKind: id.sourceKind, fontHash: id.fontHash, faceIndex: id.faceIndex, metricAlgoVersion: id.metricAlgoVersion, fontSizePx: id.fontSizePx, letterSpacingPx: id.letterSpacingPx }, 'fontKerning'],
    [{ fontHash: id.fontHash }, 'sourceKind'],
  ];
  for (const [candidate, field] of partials) {
    const res = auth.validateAuthorityId(candidate);
    assert.equal(res.ok, false, `partial candidate missing fields must fail: ${JSON.stringify(candidate)}`);
    assert.equal(res.field, field, `first missing field reported for ${JSON.stringify(candidate)}`);
  }

  // Explicit undefined / null fields count as missing, not wildcards.
  for (const candidate of [
    { ...id, fontHash: undefined },
    { ...id, fontHash: null },
    { ...id, faceIndex: undefined },
    { ...id, metricAlgoVersion: null },
    { ...id, sourceKind: undefined },
  ]) {
    assert.equal(auth.validateAuthorityId(candidate).ok, false, `undefined/null field must fail: ${JSON.stringify(candidate)}`);
  }

  // Single-field tampering keeps its precise reason codes.
  const tampered = [
    [{ ...id, fontHash: id.fontHash ^ 1 }, REJECT_REASONS.FONT_HASH_MISMATCH],
    [{ ...id, faceIndex: id.faceIndex + 1 }, REJECT_REASONS.FACE_INDEX_MISMATCH],
    [{ ...id, metricAlgoVersion: 'audit-metrics-v99' }, REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH],
    [{ ...id, fontSizePx: 999 }, REJECT_REASONS.FONT_SIZE_MISMATCH],
    [{ ...id, letterSpacingPx: 3 }, REJECT_REASONS.LETTER_SPACING_MISMATCH],
    [{ ...id, fontKerning: 'none' }, REJECT_REASONS.FONT_KERNING_MISMATCH],
    [{ ...id, sourceKind: 'fbm1-snapshot' }, REJECT_REASONS.SOURCE_KIND_MISMATCH],
  ];
  for (const [candidate, reasonCode] of tampered) {
    const res = auth.validateAuthorityId(candidate);
    assert.equal(res.ok, false);
    assert.equal(res.reasonCode, reasonCode);
  }

  // An authority with no active binding validates nothing.
  const empty = createFontMetricsAuthority({ fontSizePx: 16 });
  assert.equal(empty.validateAuthorityId({ ...id }).ok, false, 'no active binding => nothing validates');
  assert.equal(empty.validateAuthorityId({}).ok, false);
  assert.equal(empty.validateAuthorityId({ fontHash: 0 }).ok, false);
  assert.equal(
    empty.validateAuthorityId({ ...id }, { authorityId: id }).ok,
    true,
    'explicit options.authorityId target still validates a complete exact candidate',
  );
});

test('M141 hardening: hashValuesEqual and fnv1a32 boundary semantics stay fail-closed', () => {
  assert.equal(hashValuesEqual(FONT_HASH, FONT_HASH), true);
  assert.equal(hashValuesEqual(FONT_HASH, FONT_HASH.toString(16).padStart(8, '0')), true);
  assert.equal(hashValuesEqual(FONT_HASH, `0x${FONT_HASH.toString(16)}`), true);
  assert.equal(hashValuesEqual(FONT_HASH, FONT_HASH ^ 1), false);
  assert.equal(hashValuesEqual(null, FONT_HASH), false);
  assert.equal(hashValuesEqual(undefined, FONT_HASH), false);
  assert.equal(hashValuesEqual(null, null), false, 'two missing hashes are not equal provenance');
  assert.equal(hashValuesEqual(-1, FONT_HASH), false);
  assert.equal(hashValuesEqual(1.5, FONT_HASH), false);
  assert.equal(hashValuesEqual(FONT_HASH, `${FONT_HASH}`), false, 'decimal string is not a hex hash label');

  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.equal(fnv1a32(bytes, 99), 0x811c9dc5, 'start beyond length yields the offset basis, loop never runs');
  assert.equal(fnv1a32(bytes, 3, 1), 0x811c9dc5, 'end before start yields the offset basis');
  assert.equal(fnv1a32(new Uint8Array(0)), 0x811c9dc5);
  assert.equal(fnv1a32(bytes, 0, 999), fnv1a32(bytes), 'end is clamped to byte length');
});
