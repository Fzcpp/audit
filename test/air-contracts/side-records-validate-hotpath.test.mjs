import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateBoxExtrasRecord,
  validateClipGeometryRecord,
  validateClipPathRecord,
} from '../../src/air-contracts/side-records.mjs';

test('validateBoxExtrasRecord strict accepts declared fields and rejects unknown ones', () => {
  const ok = validateBoxExtrasRecord(Object.freeze({
    fontStyle: 'italic',
    whiteSpace: 'normal',
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
    backgroundClip: 'padding-box',
    textFillColor: [0, 0, 0, 1],
    animation: 'none',
    transition: null,
    boxShadow: null,
    transformOrigin: { x: '50%', y: '50%', z: null },
  }), { strict: true });
  assert.deepEqual(ok, { ok: true, errors: [] });

  const bad = validateBoxExtrasRecord(Object.freeze({ bogus: 1, fontStyle: 'italic' }), { strict: true });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors, ['boxExtras.bogus is not a declared field']);
});

test('validateBoxExtrasRecord returns fresh result objects and fresh errors arrays', () => {
  const input = Object.freeze({ textFillColor: [0, 0, 0], fontStyle: 'italic' });
  const first = validateBoxExtrasRecord(input, { strict: true });
  assert.equal(first.ok, true);
  assert.deepEqual(first.errors, []);
  first.errors.push('caller mutation');
  first.ok = false;
  const second = validateBoxExtrasRecord(input, { strict: true });
  assert.notEqual(second, first);
  assert.notEqual(second.errors, first.errors);
  assert.equal(second.ok, true);
  assert.deepEqual(second.errors, []);

  const failing = validateBoxExtrasRecord(Object.freeze({ bogus: true }), { strict: true });
  assert.equal(failing.ok, false);
  failing.errors.push('caller mutation');
  const failingAgain = validateBoxExtrasRecord(Object.freeze({ bogus: true }), { strict: true });
  assert.deepEqual(failingAgain.errors, ['boxExtras.bogus is not a declared field']);
});

test('validateBoxExtrasRecord rejects repeated unknown keys on every call (no cached ok)', () => {
  const bad = Object.freeze({ alpha: 1, beta: 2 });
  for (let i = 0; i < 3; i += 1) {
    const r = validateBoxExtrasRecord(bad, { strict: true });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, [
      'boxExtras.alpha is not a declared field',
      'boxExtras.beta is not a declared field',
    ]);
  }
  const good = Object.freeze({ fontStyle: 'normal' });
  for (let i = 0; i < 3; i += 1) {
    const r = validateBoxExtrasRecord(good, { strict: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.errors, []);
  }
});

test('validateBoxExtrasRecord non-strict ignores unknown keys and still validates declared fields', () => {
  const r = validateBoxExtrasRecord(Object.freeze({ bogus: 1, whiteSpace: 'nope' }), { strict: false });
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /boxExtras\.whiteSpace must be one of/);
});

test('validateClipGeometryRecord and validateClipPathRecord keep their Set/list strict checks', () => {
  const badGeom = validateClipGeometryRecord(Object.freeze({ clipBox: { x: 0, y: 0, w: 1, h: 1 }, extra: 1 }), { strict: true });
  assert.equal(badGeom.ok, false);
  assert.deepEqual(badGeom.errors, ['clipGeometry.extra is not a declared field']);

  const okGeom = validateClipGeometryRecord(Object.freeze({ clipBox: { x: 0, y: 0, w: 1, h: 1 } }), { strict: true });
  assert.deepEqual(okGeom, { ok: true, errors: [] });

  const zero = { type: 'length', value: 0, unit: 'px' };
  const okClip = validateClipPathRecord(Object.freeze({ type: 'inset', top: zero, right: zero, bottom: zero, left: zero }), { strict: true });
  assert.deepEqual(okClip, { ok: true, errors: [] });
  const badClip = validateClipPathRecord(Object.freeze({ type: 'inset', top: zero, right: zero, bottom: zero, left: zero, extra: 1 }), { strict: true });
  assert.equal(badClip.ok, false);
  assert.deepEqual(badClip.errors, ['clipPath.extra is not a declared field']);
});
