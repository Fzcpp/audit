import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateAllContracts, validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { GRID_TRACK_KIND_NAMES } from '../../src/air-contracts/side-records.mjs';

const BASE_SHA = '250a95f3f3ca16cae54d617cabb264842e781d5c';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VALIDATE_PATH = path.join(ROOT, 'src/air-contracts/validate.mjs');

function assertZeroCatchSwallow(source, label) {
  assert.equal(source.includes('\r'), false, `${label} must use LF line endings`);
  assert.equal(/\bcatch\s*(?:\([^)]*\))?\s*\{/.test(source), false, `${label} must contain zero catch blocks`);
  assert.equal(/\bsafe(Get|Entries|Values|HasOwn|IsArray|IsFrozen)\b/.test(source), false, `${label} must not define safe* swallow wrappers`);
  assert.equal(/from\s+['"]node:/.test(source), false, `${label} must not import node: builtins`);
  assert.equal(/TextEncoder|TextDecoder/.test(source), false, `${label} must not reference TextEncoder/TextDecoder`);
}

function withThrowingGetter(obj, key, message) {
  const out = { ...obj };
  Object.defineProperty(out, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(message);
    },
  });
  return out;
}

function revoked(target = {}) {
  const pr = Proxy.revocable(target, {});
  pr.revoke();
  return pr.proxy;
}

test('M1158 BASE_SHA pin and ADR-037 zero-catch source guards with mutation negatives', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const src = fs.readFileSync(VALIDATE_PATH, 'utf8');
  assertZeroCatchSwallow(src, 'validate.mjs');
  assert.equal(/new Function|\beval\(/.test(src), false);

  const anchor = 'export function validateSideRecordContracts(overrides) {';
  assert.equal(src.includes(anchor), true);
  const mutatedCatch = src.replace(anchor, `${anchor}\n  try { return { ok: false, errors: [] }; } catch { return { ok: true, errors: [] }; }`);
  assert.notEqual(mutatedCatch, src);
  assert.throws(() => assertZeroCatchSwallow(mutatedCatch, 'mutated catch'), /zero catch blocks/);

  const mutatedSafeGet = src.replace(anchor, `${anchor}\n  const safeGet = (o, k) => o[k]; void safeGet;`);
  assert.notEqual(mutatedSafeGet, src);
  assert.throws(() => assertZeroCatchSwallow(mutatedSafeGet, 'mutated safeGet'), /safe\* swallow wrappers/);
});

test('public export surface and fn.length stay pinned', () => {
  assert.equal(typeof validateSideRecordContracts, 'function');
  assert.equal(typeof validateAllContracts, 'function');
  assert.equal(validateSideRecordContracts.length, 1);
  assert.equal(validateAllContracts.length, 0);
});

test('default and non-throwing invalid value overrides return structured { ok, errors }', () => {
  assert.deepEqual(validateSideRecordContracts(), { ok: true, errors: [] });
  assert.deepEqual(validateSideRecordContracts(null), { ok: true, errors: [] });
  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });

  const badValueCases = [
    [123, /overrides must be an object/],
    [{ fields: 'nope' }, /overrides\.fields is not readable/],
    [{ fields: { GRID_STYLE_FIELDS: 42 } }, /GRID_STYLE_FIELDS must be an array/],
    [{ fields: { TRANSITION_FIELDS: ['duration'] } }, /TRANSITION_FIELDS must include property/],
    [{ trackKindNames: { ...GRID_TRACK_KIND_NAMES, fr: 'wrong-type' } }, /GRID_TRACK_KIND_NAMES\.fr does not match/],
    [{ trackKindNames: 123 }, /GRID_TRACK_KIND_NAMES is not readable/],
    [{ transformOriginSlot: 'wrongSlot' }, /TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD must be the additive/],
    [{ validators: { validateTextStrokeRecord: () => ({ ok: false, errors: ['x'] }) } }, /validateTextStrokeRecord rejects its canonical shape/],
  ];
  for (const [overrides, pattern] of badValueCases) {
    const r = validateSideRecordContracts(overrides);
    assert.equal(r.ok, false);
    assert.equal(Array.isArray(r.errors), true);
    assert.match(r.errors.join(' '), pattern);
  }
});

test('throwing getters on overrides and nested option slots propagate original errors', () => {
  for (const key of ['fields', 'boxExtrasFields', 'transformOriginSlot', 'trackKindNames', 'validators']) {
    const bomb = withThrowingGetter({}, key, `opt-${key}-boom`);
    assert.throws(() => validateSideRecordContracts(bomb), new RegExp(`opt-${key}-boom`));
  }

  for (const fieldName of ['TEXT_STROKE_FIELDS', 'TEXT_STROKE_COLOR_FIELDS', 'ANIMATION_FIELDS', 'TRANSITION_FIELDS', 'TRANSFORM_ORIGIN_FIELDS', 'GRID_STYLE_FIELDS']) {
    const fields = withThrowingGetter({}, fieldName, `fld-${fieldName}-boom`);
    assert.throws(() => validateSideRecordContracts({ fields }), new RegExp(`fld-${fieldName}-boom`));
  }

  const trackBomb = withThrowingGetter(GRID_TRACK_KIND_NAMES, 'fr', 'track-fr-boom');
  assert.throws(() => validateSideRecordContracts({ trackKindNames: trackBomb }), /track-fr-boom/);
});

test('revoked proxies, throwing traps, hostile iterators and throwing validators propagate', () => {
  assert.throws(() => validateSideRecordContracts(revoked()), TypeError);
  assert.throws(() => validateSideRecordContracts({ fields: revoked() }), TypeError);
  assert.throws(() => validateSideRecordContracts({ trackKindNames: revoked() }), TypeError);
  assert.throws(() => validateSideRecordContracts({ boxExtrasFields: revoked([]) }), TypeError);
  assert.throws(() => validateSideRecordContracts({ validators: revoked() }), TypeError);

  const getTrapBomb = new Proxy({ ...GRID_TRACK_KIND_NAMES }, {
    get() { throw new Error('trap-get-boom'); },
  });
  assert.throws(() => validateSideRecordContracts({ trackKindNames: getTrapBomb }), /trap-get-boom/);

  const ownKeysBomb = new Proxy({ ...GRID_TRACK_KIND_NAMES }, {
    ownKeys() { throw new Error('trap-ownkeys-boom'); },
  });
  assert.throws(() => validateSideRecordContracts({ trackKindNames: ownKeysBomb }), /trap-ownkeys-boom/);

  const iteratorBomb = [];
  Object.defineProperty(iteratorBomb, Symbol.iterator, {
    get() { throw new Error('iter-get-boom'); },
  });
  assert.throws(() => validateSideRecordContracts({ boxExtrasFields: iteratorBomb }), /iter-get-boom/);
  assert.throws(
    () => validateSideRecordContracts({ fields: { ANIMATION_FIELDS: iteratorBomb } }),
    /iter-get-boom/,
  );

  assert.throws(
    () => validateSideRecordContracts({ validators: { validateTransitionRecord: () => { throw new Error('validator-throw-boom'); } } }),
    /validator-throw-boom/,
  );
  assert.throws(
    () => validateSideRecordContracts({
      validators: { validateBoxExtrasRecord: () => { throw new Error('box-validator-boom'); } },
    }),
    /box-validator-boom/,
  );
  assert.throws(
    () => validateSideRecordContracts({
      validators: { validateTextStrokeRecord: () => ({ get ok() { throw new Error('result-ok-boom'); } }) },
    }),
    /result-ok-boom/,
  );
  assert.throws(
    () => validateSideRecordContracts({ validators: { validateTextStrokeRecord: null } }),
    TypeError,
  );
});
