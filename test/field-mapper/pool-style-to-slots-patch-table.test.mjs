import test from 'node:test';
import assert from 'node:assert/strict';

import { compileStyleDelta, buildStatePatchTable } from '../../src/field-mapper/style-to-slots.mjs';
import { PATCH_VALUE_TYPES } from '../../src/ir/slots.mjs';

test('M1099: buildStatePatchTable defaults to canonical PATCH_VALUE_TYPES codes', () => {
  const r = compileStyleDelta({ opacity: '0.5', 'z-index': 3 });
  const t = buildStatePatchTable(r);
  assert.ok(t.every((e) => Number.isInteger(e[1]) && e[1] >= 1 && e[1] <= 6));
  assert.deepEqual(buildStatePatchTable(r, null), t);
});

test('M1099: partial or non-object valueTypes fall back per-key instead of blanking codes', () => {
  const r = compileStyleDelta({ opacity: '0.5' });
  assert.deepEqual(buildStatePatchTable(r, { U32: 9 }), [[40, PATCH_VALUE_TYPES.F32, 0.5]]);
  assert.deepEqual(buildStatePatchTable(r, 'x'), [[40, PATCH_VALUE_TYPES.F32, 0.5]]);
  assert.deepEqual(buildStatePatchTable(r, {}), [[40, PATCH_VALUE_TYPES.F32, 0.5]]);
});

test('M1099: invalid patch codes throw instead of producing unusable table entries', () => {
  const r = compileStyleDelta({ opacity: '0.5' });
  for (const bad of ['x', null, 0, 7, 1.5, NaN]) {
    assert.throws(
      () => buildStatePatchTable(r, { F32: bad }),
      (err) => err instanceof RangeError && /valueTypes\.F32/.test(err.message),
      `F32=${bad}`,
    );
  }
});

test('M1099: valid custom patch codes are honored', () => {
  const r = compileStyleDelta({ opacity: '0.5' });
  assert.deepEqual(buildStatePatchTable(r, { F32: 99 - 98 }), [[40, 1, 0.5]]);
  assert.equal(PATCH_VALUE_TYPES.F32, 1);
});
