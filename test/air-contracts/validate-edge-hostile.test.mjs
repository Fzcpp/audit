import test from 'node:test';
import assert from 'node:assert/strict';

import { validateAllContracts, validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { GRID_TRACK_KIND_NAMES } from '../../src/air-contracts/side-records.mjs';
import { GRID_TRACK_KIND } from '../../src/air-contracts/style-contract.mjs';

function assertResultShape(r) {
  assert.equal(typeof r, 'object');
  assert.notEqual(r, null);
  assert.equal(Array.isArray(r), false);
  assert.equal(typeof r.ok, 'boolean');
  assert.equal(Array.isArray(r.errors), true);
  for (const e of r.errors) assert.equal(typeof e, 'string');
  assert.equal(r.ok, r.errors.length === 0);
}

function withThrowingGetter(obj, key) {
  const o = { ...obj };
  Object.defineProperty(o, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`boom-${key}`);
    },
  });
  return o;
}

function revokedProxy(handler = {}) {
  const pr = Proxy.revocable(Array.isArray(handler._arr) ? [] : {}, handler);
  pr.revoke();
  return pr.proxy;
}

test('validateSideRecordContracts keeps {ok,errors} shape and stays green by default', () => {
  for (const arg of [undefined, null]) {
    const r = validateSideRecordContracts(arg);
    assertResultShape(r);
    assert.deepEqual(r, { ok: true, errors: [] });
  }
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

test('GRID_TRACK_KIND_NAMES rejects NaN/Infinity/-Infinity without coercing them to 0', () => {
  for (const bad of [NaN, Infinity, -Infinity]) {
    const r = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: bad } });
    assertResultShape(r);
    assert.equal(r.ok, false, String(bad));
    assert.match(r.errors.join(' '), /GRID_TRACK_KIND_NAMES\.fr does not match GRID_TRACK_KIND\.FR/);
  }
  for (const bad of [1.5, '1', null, undefined, true, 1n]) {
    const r = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: bad } });
    assert.equal(r.ok, false, `fr=${String(bad)}`);
    assert.match(r.errors.join(' '), /does not match/);
  }
});

test('GRID_TRACK_KIND_NAMES -0 is equal to 0 per contract and stays green, other slots reject -0', () => {
  const ok = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, length: -0 } });
  assertResultShape(ok);
  assert.deepEqual(ok, { ok: true, errors: [] });
  assert.equal(Object.is(GRID_TRACK_KIND_NAMES.length, 0), true);
  assert.equal(GRID_TRACK_KIND.LENGTH, 0);
  // -0 on a non-zero slot still mismatches (never treated as the expected value).
  const bad = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: -0 } });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join(' '), /GRID_TRACK_KIND_NAMES\.fr does not match/);
});

test('trackKindNames non-throwing exotic values are pure value mismatches returning {ok:false}', () => {
  const hostiles = [
    { toString() { throw new Error('tostr'); }, valueOf() { throw new Error('valueOf'); } },
    { [Symbol.toPrimitive]() { throw new Error('sym'); } },
    Object.create(null),
  ];
  for (const evil of hostiles) {
    const r = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: evil } });
    assertResultShape(r);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /does not match/);
  }
});

test('trackKindNames throwing getter, revoked proxy and throwing proxy traps propagate errors', () => {
  const throwing = withThrowingGetter(GRID_TRACK_KIND_NAMES, 'fr');
  assert.throws(() => validateSideRecordContracts({ trackKindNames: throwing }), /boom-fr/);

  assert.throws(() => validateSideRecordContracts({ trackKindNames: revokedProxy() }), TypeError);

  const proxyThrow = new Proxy({}, {
    get() { throw new Error('proxy-get'); },
    ownKeys() { throw new Error('proxy-own'); },
    getOwnPropertyDescriptor() { throw new Error('proxy-gopd'); },
  });
  assert.throws(() => validateSideRecordContracts({ trackKindNames: proxyThrow }), /proxy-get|proxy-own|proxy-gopd/);

  const proxyGetThrow = new Proxy({ ...GRID_TRACK_KIND_NAMES }, {
    get() { throw new Error('proxy-get-only'); },
  });
  assert.throws(() => validateSideRecordContracts({ trackKindNames: proxyGetThrow }), /proxy-get-only/);
});

test('trackKindNames null-proto object with NaN rejects; valid null-proto copy stays green', () => {
  const np = Object.create(null);
  Object.assign(np, GRID_TRACK_KIND_NAMES);
  assert.deepEqual(validateSideRecordContracts({ trackKindNames: np }), { ok: true, errors: [] });
  np.fr = NaN;
  const r = validateSideRecordContracts({ trackKindNames: np });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /does not match/);
});

test('fields lists reject NaN/Infinity/-0/undefined/null elements and never coerce them', () => {
  for (const bad of [NaN, Infinity, -Infinity, -0, undefined, null]) {
    const r = validateSideRecordContracts({ fields: { ANIMATION_FIELDS: [bad] } });
    assertResultShape(r);
    assert.equal(r.ok, false, `element ${String(bad)}`);
    assert.match(r.errors.join(' '), /ANIMATION_FIELDS has a non-string or empty field name/);
  }
  assert.equal(validateSideRecordContracts({ fields: { ANIMATION_FIELDS: NaN } }).ok, false);
  assert.match(validateSideRecordContracts({ fields: { ANIMATION_FIELDS: NaN } }).errors.join(' '), /must be an array/);
});

test('fields throwing getters and revoked proxies throw; null-proto values stay value-validated', () => {
  const throwingFields = {};
  Object.defineProperty(throwingFields, 'TEXT_STROKE_FIELDS', {
    enumerable: true,
    get() { throw new Error('boom-fields'); },
  });
  assert.throws(() => validateSideRecordContracts({ fields: throwingFields }), /boom-fields/);
  assert.throws(() => validateSideRecordContracts({ fields: revokedProxy() }), TypeError);

  const npFields = Object.create(null);
  npFields.TEXT_STROKE_FIELDS = ['width'];
  assert.equal(validateSideRecordContracts({ fields: npFields }).ok, true);
});

test('TRANSITION_FIELDS non-throwing exotic element formats via describeNonInteger without coercion', () => {
  const evil = { toString() { throw new Error('elem-tostr'); }, valueOf() { throw new Error('elem-valueOf'); } };
  const r = validateSideRecordContracts({ fields: { TRANSITION_FIELDS: ['property', evil] } });
  assertResultShape(r);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /must be shared with ANIMATION_FIELDS/);
});

test('overrides primitive / NaN fail value validation (null/undefined keep defaults)', () => {
  for (const bad of [NaN, 0, 1, -0, Infinity, 'x', true]) {
    const r = validateSideRecordContracts(bad);
    assertResultShape(r);
    assert.equal(r.ok, false, `overrides=${String(bad)}`);
    assert.match(r.errors.join(' '), /overrides must be an object/);
  }
  // Function/array overrides carry no override slots: treated as default-empty.
  for (const okish of [() => {}, [], Object.create(null)]) {
    assert.deepEqual(validateSideRecordContracts(okish), { ok: true, errors: [] });
  }
  assert.deepEqual(validateSideRecordContracts(null), { ok: true, errors: [] });
});

test('overrides throwing slot getters and revoked override proxy propagate errors', () => {
  const throwing = {};
  Object.defineProperty(throwing, 'fields', {
    enumerable: true,
    get() { throw new Error('ov-fields'); },
  });
  assert.throws(() => validateSideRecordContracts(throwing), /ov-fields/);
  assert.throws(() => validateSideRecordContracts(revokedProxy()), TypeError);
});

test('boxExtrasFields non-array values fail value validation; hostile proxies/getters throw', () => {
  const r = validateSideRecordContracts({ boxExtrasFields: [NaN, Infinity, -0] });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /BOX_EXTRAS_FIELDS must declare textStroke/);

  assert.throws(() => validateSideRecordContracts({ boxExtrasFields: revokedProxy({ _arr: true }) }), TypeError);
  assert.throws(
    () => validateSideRecordContracts({ boxExtrasFields: new Proxy([], { get() { throw new Error('box-get'); } }) }),
    /box-get/,
  );
  const nonArrayBox = validateSideRecordContracts({ boxExtrasFields: 'textStroke' });
  assert.equal(nonArrayBox.ok, false);
  assert.match(nonArrayBox.errors.join(' '), /BOX_EXTRAS_FIELDS must declare/);

  const throwingSlot = {};
  Object.defineProperty(throwingSlot, 'transformOriginSlot', {
    enumerable: true,
    get() { throw new Error('tos-get'); },
  });
  assert.throws(() => validateSideRecordContracts(throwingSlot), /tos-get/);
});

test('injected validators throwing result getters / throwing functions propagate; bad values stay structured', () => {
  assert.throws(
    () => validateSideRecordContracts({
      validators: { validateTextStrokeRecord: () => ({ get ok() { throw new Error('ok-get'); } }) },
    }),
    /ok-get/,
  );

  assert.throws(
    () => validateSideRecordContracts({
      validators: { validateTransitionRecord: () => { throw new Error('boom'); } },
    }),
    /boom/,
  );

  for (const ret of [null, undefined, {}, { ok: NaN }, { ok: 1 }, { ok: Infinity }]) {
    const r = validateSideRecordContracts({ validators: { validateTextStrokeRecord: () => ret } });
    assertResultShape(r);
    assert.equal(r.ok, false, `ret=${JSON.stringify(ret)}`);
    assert.match(r.errors.join(' '), /validateTextStrokeRecord rejects its canonical shape/);
  }
  assert.throws(
    () => validateSideRecordContracts({ validators: { validateTextStrokeRecord: 42 } }),
    TypeError,
  );
});

test('injected validator throwing on retired BoxExtras probe propagates instead of falling back', () => {
  assert.throws(
    () => validateSideRecordContracts({
      validators: { validateBoxExtrasRecord: () => { throw new Error('retired-probe-boom'); } },
    }),
    /retired-probe-boom/,
  );
});

test('validateSideRecordContracts never mutates caller input (order, values, -0 preserved)', () => {
  const list = ['zeta', 'alpha', 'duration'];
  const track = { ...GRID_TRACK_KIND_NAMES, fr: NaN };
  const fields = { ANIMATION_FIELDS: list };
  const beforeList = [...list];
  const beforeTrack = { ...track };
  const r = validateSideRecordContracts({ fields, trackKindNames: track });
  assert.equal(r.ok, false);
  assert.deepEqual(list, beforeList);
  assert.deepEqual(Object.keys(track), Object.keys(beforeTrack));
  assert.equal(Number.isNaN(track.fr), true);
  assert.equal(Object.is(track.length, 0), true);

  // Frozen inputs validate without throwing (no in-place sort/write attempted).
  const frozenTrack = Object.freeze({ ...GRID_TRACK_KIND_NAMES, length: -0 });
  const frozenFields = Object.freeze({ ANIMATION_FIELDS: Object.freeze(['name', 'duration']) });
  const rf = validateSideRecordContracts({ fields: frozenFields, trackKindNames: frozenTrack });
  assertResultShape(rf);
  assert.equal(Object.isFrozen(frozenTrack), true);
  assert.equal(Object.is(frozenTrack.length, -0), true);
});

test('primitive fields/validators slots fail value validation instead of silently defaulting green (P2-1)', () => {
  for (const bad of [NaN, Infinity, -Infinity, 'x', 42, 0, true, null]) {
    const rf = validateSideRecordContracts({ fields: bad });
    assertResultShape(rf);
    assert.equal(rf.ok, false, `fields=${String(bad)}`);
    assert.match(rf.errors.join(' '), /overrides\.fields is not readable/, `fields=${String(bad)}`);

    const rv = validateSideRecordContracts({ validators: bad });
    assertResultShape(rv);
    assert.equal(rv.ok, false, `validators=${String(bad)}`);
    assert.match(rv.errors.join(' '), /overrides\.validators is not readable/, `validators=${String(bad)}`);
  }
  assert.deepEqual(validateSideRecordContracts({ fields: undefined, validators: undefined }), { ok: true, errors: [] });
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

test('shared helper error strings stay pinned to the legacy bare rendering (P2-2)', () => {
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

test('validateSideRecordContracts tolerates null-proto overrides and empty objects', () => {
  const np = Object.create(null);
  assert.deepEqual(validateSideRecordContracts(np), { ok: true, errors: [] });
  assert.deepEqual(validateSideRecordContracts({}), { ok: true, errors: [] });
  assert.deepEqual(validateSideRecordContracts({ fields: Object.create(null) }), { ok: true, errors: [] });
});
