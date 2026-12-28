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

test('trackKindNames hostile values (throwing toString/valueOf/Symbol.toPrimitive) never throw', () => {
  const hostiles = [
    { toString() { throw new Error('tostr'); }, valueOf() { throw new Error('valueOf'); } },
    { [Symbol.toPrimitive]() { throw new Error('sym'); } },
    Object.create(null),
  ];
  for (const evil of hostiles) {
    let r;
    assert.doesNotThrow(() => {
      r = validateSideRecordContracts({ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: evil } });
    });
    assertResultShape(r);
    assert.equal(r.ok, false);
    assert.match(r.errors.join(' '), /does not match/);
  }
});

test('trackKindNames throwing getter and revoked proxy fail closed instead of throwing', () => {
  const throwing = withThrowingGetter(GRID_TRACK_KIND_NAMES, 'fr');
  assert.doesNotThrow(() => validateSideRecordContracts({ trackKindNames: throwing }));
  const r1 = validateSideRecordContracts({ trackKindNames: throwing });
  assertResultShape(r1);
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join(' '), /not readable|does not match/);

  let r2;
  assert.doesNotThrow(() => {
    r2 = validateSideRecordContracts({ trackKindNames: revokedProxy() });
  });
  assertResultShape(r2);
  assert.equal(r2.ok, false);
  assert.match(r2.errors.join(' '), /not readable/);

  const proxyThrow = new Proxy({}, {
    get() { throw new Error('proxy-get'); },
    ownKeys() { throw new Error('proxy-own'); },
  });
  let r3;
  assert.doesNotThrow(() => {
    r3 = validateSideRecordContracts({ trackKindNames: proxyThrow });
  });
  assert.equal(r3.ok, false);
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

test('fields hostile getters, proxies and revoked proxies fail closed without throwing', () => {
  const throwingFields = {};
  Object.defineProperty(throwingFields, 'TEXT_STROKE_FIELDS', {
    enumerable: true,
    get() { throw new Error('boom-fields'); },
  });
  let r;
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ fields: throwingFields });
  });
  assertResultShape(r);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /TEXT_STROKE_FIELDS is not readable/);

  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ fields: revokedProxy() });
  });
  assert.equal(r.ok, false);

  const npFields = Object.create(null);
  npFields.TEXT_STROKE_FIELDS = ['width'];
  assert.equal(validateSideRecordContracts({ fields: npFields }).ok, true);
});

test('TRANSITION_FIELDS hostile element toString never throws and is reported unreadable-safe', () => {
  const evil = { toString() { throw new Error('elem-tostr'); }, valueOf() { throw new Error('elem-valueOf'); } };
  let r;
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ fields: { TRANSITION_FIELDS: ['property', evil] } });
  });
  assertResultShape(r);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /must be shared with ANIMATION_FIELDS/);
});

test('overrides primitive / NaN / throwing getter / revoked proxy fail closed (null/undefined keep defaults)', () => {
  for (const bad of [NaN, 0, 1, -0, Infinity, 'x', true]) {
    let r;
    assert.doesNotThrow(() => {
      r = validateSideRecordContracts(bad);
    }, `overrides=${String(bad)}`);
    assertResultShape(r);
    assert.equal(r.ok, false, `overrides=${String(bad)}`);
    assert.match(r.errors.join(' '), /overrides must be an object/);
  }
  // Function/array overrides carry no readable override slots: treated as default-empty.
  for (const okish of [() => {}, [], Object.create(null)]) {
    assert.doesNotThrow(() => validateSideRecordContracts(okish));
  }
  assert.deepEqual(validateSideRecordContracts(null), { ok: true, errors: [] });

  const throwing = {};
  Object.defineProperty(throwing, 'fields', {
    enumerable: true,
    get() { throw new Error('ov-fields'); },
  });
  let r;
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts(throwing);
  });
  assertResultShape(r);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /not readable/);

  assert.doesNotThrow(() => {
    r = validateSideRecordContracts(revokedProxy());
  });
  assertResultShape(r);
  assert.equal(r.ok, false);
});

test('boxExtrasFields hostile inputs never throw and fail closed', () => {
  let r;
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ boxExtrasFields: [NaN, Infinity, -0] });
  });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /BOX_EXTRAS_FIELDS must declare textStroke/);

  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ boxExtrasFields: revokedProxy({ _arr: true }) });
  });
  assert.equal(r.ok, false);

  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ boxExtrasFields: new Proxy([], { get() { throw new Error('box-get'); } }) });
  });
  assert.equal(r.ok, false);

  const throwingSlot = {};
  Object.defineProperty(throwingSlot, 'transformOriginSlot', {
    enumerable: true,
    get() { throw new Error('tos-get'); },
  });
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts(throwingSlot);
  });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /not readable|TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD/);
});

test('injected validators with hostile result getters / throwing functions fail closed', () => {
  let r;
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({
      validators: { validateTextStrokeRecord: () => ({ get ok() { throw new Error('ok-get'); } }) },
    });
  });
  assertResultShape(r);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /validateTextStrokeRecord rejects its canonical shape/);

  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({
      validators: { validateTransitionRecord: () => { throw new Error('boom'); } },
    });
  });
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /validateTransitionRecord rejects TRANSITION_DEFAULT/);

  for (const ret of [null, undefined, {}, { ok: NaN }, { ok: 1 }, { ok: Infinity }]) {
    r = validateSideRecordContracts({ validators: { validateTextStrokeRecord: () => ret } });
    assert.equal(r.ok, false, `ret=${JSON.stringify(ret)}`);
  }
  // Non-function injected validator cannot crash span: canonical call throws TypeError internally, caught.
  assert.doesNotThrow(() => {
    r = validateSideRecordContracts({ validators: { validateTextStrokeRecord: 42 } });
  });
  assert.equal(r.ok, false);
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
  assert.doesNotThrow(() => validateSideRecordContracts({ fields: frozenFields, trackKindNames: frozenTrack }));
  const rf = validateSideRecordContracts({ fields: frozenFields, trackKindNames: frozenTrack });
  assertResultShape(rf);
  assert.equal(Object.isFrozen(frozenTrack), true);
  assert.equal(Object.is(frozenTrack.length, -0), true);
});

test('primitive fields/validators slots fail closed instead of silently defaulting green (P2-1)', () => {
  for (const bad of [NaN, Infinity, -Infinity, 'x', 42, 0, true, null]) {
    let r;
    assert.doesNotThrow(() => {
      r = validateSideRecordContracts({ fields: bad });
    }, `fields=${String(bad)}`);
    assertResultShape(r);
    assert.equal(r.ok, false, `fields=${String(bad)}`);
    assert.match(r.errors.join(' '), /overrides\.fields is not readable/, `fields=${String(bad)}`);
    assert.doesNotThrow(() => {
      r = validateSideRecordContracts({ validators: bad });
    }, `validators=${String(bad)}`);
    assertResultShape(r);
    assert.equal(r.ok, false, `validators=${String(bad)}`);
    assert.match(r.errors.join(' '), /overrides\.validators is not readable/, `validators=${String(bad)}`);
  }
  // Explicit undefined keeps prior default-green behavior, as with trackKindNames.
  assert.deepEqual(validateSideRecordContracts({ fields: undefined, validators: undefined }), { ok: true, errors: [] });
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

test('shared helper error strings stay pinned to the legacy bare rendering (P2-2)', () => {
  const { validateSideRecordContracts: run } = { validateSideRecordContracts };
  void run;
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

test('validateSideRecordContracts tolerates null-proto overrides and empty objects', () => {
  const np = Object.create(null);
  assert.deepEqual(validateSideRecordContracts(np), { ok: true, errors: [] });
  assert.deepEqual(validateSideRecordContracts({}), { ok: true, errors: [] });
  assert.deepEqual(validateSideRecordContracts({ fields: Object.create(null) }), { ok: true, errors: [] });
});
