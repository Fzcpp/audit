import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontMetricsAuthority,
  FontAuthorityError,
  REJECT_REASONS,
} from '../../src/font-authority/index.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';
import { TEX_FLOATS } from '../../src/text-pack/glyph-atlas-index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const FONT_BYTES = buildCustomTtf({
  unitsPerEm: 1000,
  charAdvances: { A: 700, V: 700, '0': 600, ' ': 250 },
  kernUnits: { 'A,V': -80 },
});

function detachBuffer(buffer) {
  structuredClone(buffer, { transfer: [buffer] });
  assert.throws(() => new DataView(buffer), TypeError);
  return buffer;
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

function assertPenRejected(auth, spec, reasonCode, label) {
  const pen = auth.penRun('AV', spec);
  assert.equal(pen.fastPath, false, `${label}: penRun must reject, got fastPath=${pen.fastPath} width=${pen.width}`);
  assert.equal(pen.reason, reasonCode, `${label}: penRun reason`);
  const decision = auth.routeFor('AV', spec);
  assert.equal(decision.reasonCode, reasonCode, `${label}: routeFor reasonCode (got ${decision.reasonCode}/${decision.route})`);
  assert.equal(decision.needsAdvancedShaping, true, `${label}: routeFor needsAdvancedShaping`);
  const bundle = auth.buildTextBundle('AV', spec);
  assert.equal(bundle.ok, false, `${label}: buildTextBundle must fail closed`);
  assert.equal(bundle.reasonCode, reasonCode, `${label}: buildTextBundle reasonCode`);
}

// M1207 audit-authority invariant hardening. Each case pins a public-contract
// invariant that the original authority violated by silent coercion or a stray
// throw: request-size/face-index values must fail closed with the shared
// REJECT_REASONS codes instead of being silently treated as the bound value.

test('M1207-1: non-numeric fontSizePx requests fail closed (FONT_SIZE_MISMATCH), never silently serve the bound size', () => {
  const auth = boundAuthority();
  assert.equal(auth.penRun('AV').fastPath, true, 'sanity: unconstrained request binds');
  for (const bad of ['garbage', '16px', NaN, true, [16], '', null]) {
    assertPenRejected(auth, { fontSizePx: bad }, REJECT_REASONS.FONT_SIZE_MISMATCH, `fontSizePx=${String(bad)}`);
  }
  // The numeric-string alias stays a valid derivation (documented Number() coercion
  // in every shipped test uses numbers; '20' must derive size 20 exactly like 20).
  const derived = auth.penRun('AV', { fontSizePx: '20' });
  assert.equal(derived.fastPath, true);
  assert.ok(Math.abs(derived.x[1] - auth.penRun('AV', { fontSizePx: 20 }).x[1]) < 1e-6);
});

test('M1207-2: non-positive fontSizePx requests fail closed instead of throwing RangeError out of request paths', () => {
  const auth = boundAuthority();
  for (const bad of [0, -1, Infinity]) {
    assertPenRejected(auth, { fontSizePx: bad }, REJECT_REASONS.FONT_SIZE_MISMATCH, `fontSizePx=${String(bad)}`);
  }
  // Derivation to a valid new size still works after the rejected requests.
  assert.equal(auth.penRun('AV', { fontSizePx: 20 }).fastPath, true);
});

test('M1207-3: non-numeric letterSpacingPx requests fail closed (LETTER_SPACING_MISMATCH)', () => {
  const auth = boundAuthority();
  for (const bad of ['garbage', NaN, Infinity, 'abcem', 'em', {}]) {
    assertPenRejected(auth, { letterSpacingPx: bad }, REJECT_REASONS.LETTER_SPACING_MISMATCH, `letterSpacingPx=${String(bad)}`);
    assertPenRejected(auth, { letterSpacing: bad }, REJECT_REASONS.LETTER_SPACING_MISMATCH, `letterSpacing=${String(bad)}`);
  }
  // Valid numeric and CSS-unit forms still derive.
  const base = auth.penRun('AV').width;
  assert.ok(auth.penRun('AV', { letterSpacingPx: 2 }).width > base);
  assert.ok(auth.penRun('AV', { letterSpacingPx: '0.125em' }).width > base);
});

test('M1207-4: empty-string / boolean / array faceIndex requests fail closed (FACE_INDEX_MISMATCH)', () => {
  const auth = boundAuthority();
  for (const bad of ['', true, [0], []]) {
    assertPenRejected(auth, { faceIndex: bad }, REJECT_REASONS.FACE_INDEX_MISMATCH, `faceIndex=${JSON.stringify(bad)}`);
  }
  assert.equal(auth.penRun('AV', { faceIndex: 0 }).fastPath, true, 'exact faceIndex still binds');
});

test('M1207-5: bindFontFace rejects non-u32 faceIndex forms instead of coercing them', () => {
  for (const bad of ['', true, [], [1]]) {
    const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
    const result = auth.bindFontFace(FONT_BYTES, { faceIndex: bad });
    assert.equal(result.ok, false, `faceIndex=${JSON.stringify(bad)} must reject`);
    assert.equal(result.reasonCode, REJECT_REASONS.FACE_INDEX_MISMATCH);
  }
  // Numeric faceIndex still binds.
  const okAuth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  assert.equal(okAuth.bindFontFace(FONT_BYTES, { faceIndex: 0 }).ok, true);
});

test('M1207-6: slot packer honors validated per-create/per-update fontSizePx instead of ignoring string sizes', () => {
  const auth = boundAuthority();
  const target = () => new Float32Array(64 * TEX_FLOATS);

  const pkString = auth.createSlotPacker({ fontSizePx: '20', target: target(), maxGlyphs: 8 });
  pkString.update('AV');
  const pen20 = auth.penRun('AV', { fontSizePx: 20 });
  assert.ok(
    Math.abs(pkString.f32[TEX_FLOATS] - pen20.x[1]) < 1e-4,
    `packer created with fontSizePx '20' must pack at size 20 (x1=${pkString.f32[TEX_FLOATS]}, pen20 x1=${pen20.x[1]})`,
  );

  const pk = auth.createSlotPacker({ target: target(), maxGlyphs: 8 });
  pk.update('AV');
  assert.throws(
    () => pk.update('AV', { fontSizePx: 0 }),
    (err) => err instanceof FontAuthorityError && err.code === REJECT_REASONS.FONT_SIZE_MISMATCH,
    'per-update fontSizePx 0 must throw FontAuthorityError(FONT_SIZE_MISMATCH), not the internal RangeError',
  );
  assert.throws(
    () => pk.update('AV', { fontSizePx: 'garbage' }),
    (err) => err instanceof FontAuthorityError && (err.code === REJECT_REASONS.FONT_SIZE_MISMATCH || err.reasonCode === REJECT_REASONS.FONT_SIZE_MISMATCH),
    'per-update garbage fontSizePx must throw FontAuthorityError(FONT_SIZE_MISMATCH)',
  );
  assert.equal(pk.update('AV').count, 2, 'packer stays usable after rejected updates');
});

test('M1207-7: FontAuthorityError details cannot overwrite the canonical identity fields', () => {
  const err = new FontAuthorityError('boom', 'ORIGINAL_CODE', {
    code: 'PATCHED',
    errorCode: 'PATCHED',
    reasonCode: 'PATCHED',
    reason: 'PATCHED',
    name: 'Evil',
    message: 'evil',
    codePoint: 65,
  });
  assert.ok(err instanceof FontAuthorityError);
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'FontAuthorityError');
  assert.equal(err.message, 'boom', 'details.message must not replace the constructor message');
  assert.equal(err.code, 'ORIGINAL_CODE');
  assert.equal(err.errorCode, 'ORIGINAL_CODE');
  assert.equal(err.reasonCode, 'ORIGINAL_CODE');
  assert.equal(err.reason, 'ORIGINAL_CODE');
  assert.equal(err.codePoint, 65, 'non-identity detail fields still attach');

  const protoErr = new FontAuthorityError('boom', 'ORIGINAL_CODE', JSON.parse('{"__proto__":{"polluted":true}}'));
  assert.ok(protoErr instanceof FontAuthorityError, 'details.__proto__ must not reparent the error');
  assert.equal({}.polluted, undefined, 'details.__proto__ must not pollute Object.prototype');

  const evil = {};
  Object.defineProperty(evil, 'explosive', { enumerable: true, get() { throw new Error('evil getter'); } });
  const guarded = new FontAuthorityError('boom', 'ORIGINAL_CODE', evil);
  assert.equal(guarded.code, 'ORIGINAL_CODE', 'a throwing details getter must not break error construction');
});

test('M1207-8: constructor validates tolerancePx and metricAlgoVersion instead of storing invalid values', () => {
  for (const bad of [-1, -0.5, NaN, Infinity, '0.01', true, [1]]) {
    assert.throws(
      () => createFontMetricsAuthority({ tolerancePx: bad }),
      RangeError,
      `tolerancePx=${String(bad)} must throw RangeError at construction`,
    );
  }
  assert.equal(createFontMetricsAuthority({ tolerancePx: 0 }).defaultTolerancePx, 0, 'zero tolerance is valid');
  assert.equal(createFontMetricsAuthority({ tolerancePx: 2 }).defaultTolerancePx, 2);
  assert.equal(createFontMetricsAuthority({}).defaultTolerancePx, 0.5, 'default tolerance unchanged');

  for (const bad of [null, '', 0, false]) {
    assert.throws(
      () => createFontMetricsAuthority({ metricAlgoVersion: bad }),
      RangeError,
      `metricAlgoVersion=${String(bad)} must throw RangeError at construction`,
    );
  }
  assert.equal(
    createFontMetricsAuthority({ metricAlgoVersion: 'audit-metrics-v2' }).metricAlgoVersion,
    'audit-metrics-v2',
    'explicit valid version is preserved',
  );

  const auth = createFontMetricsAuthority({});
  assert.throws(() => { auth.metricAlgoVersion = null; }, RangeError, 'setter rejects null version');
  assert.throws(() => { auth.metricAlgoVersion = ''; }, RangeError, 'setter rejects empty version');
  assert.equal(auth.metricAlgoVersion, 'audit-metrics-v1', 'rejected assignments leave the version untouched');
});

test('M1207-9: detached byte sources reject with documented codes instead of throwing TypeError', () => {
  const detachedBuffer = () => {
    const buf = new ArrayBuffer(16);
    const view = new Uint8Array(buf);
    view.set([0, 1, 0, 0, 0, 0, 0, 0]);
    detachBuffer(buf);
    return buf;
  };

  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const bySource = auth.bindFontFace(detachedBuffer(), {});
  assert.equal(bySource.ok, false);
  assert.equal(bySource.reasonCode, 'FONT_BYTES_INVALID');

  const bySpec = auth.bindFontFace(FONT_BYTES, { fontBytes: detachedBuffer() });
  assert.equal(bySpec.ok, false);
  assert.equal(bySpec.reasonCode, 'FONT_BYTES_INVALID');

  const viaRegister = createFontMetricsAuthority({});
  const reg = viaRegister.registerSnapshot(new Uint8Array([1, 2, 3]), { fontBytes: detachedBuffer() });
  assert.equal(reg.ok, false, 'registerSnapshot with detached fontBytes must reject, not throw');
  assert.equal(reg.reasonCode, 'FONT_BYTES_INVALID');

  assert.throws(
    () => createFontMetricsAuthority({ wasmBytes: detachedBuffer() }),
    (err) => err instanceof FontAuthorityError && err.code === 'FONT_BYTES_INVALID',
    'constructor with detached wasmBytes must throw FontAuthorityError(FONT_BYTES_INVALID)',
  );
});

test('M1207-10: DataView fontBytes bind like their Uint8Array equivalents (byte-source parity)', () => {
  const auth = createFontMetricsAuthority({ wasmBytes: WASM_BYTES });
  const asView = new DataView(FONT_BYTES.buffer, FONT_BYTES.byteOffset, FONT_BYTES.byteLength);
  const result = auth.bindFontFace(asView, {});
  assert.equal(result.ok, true, `DataView fontBytes must bind (got ${result.reasonCode}: ${result.message})`);
  assert.equal(auth.penRun('AV').fastPath, true);
});
