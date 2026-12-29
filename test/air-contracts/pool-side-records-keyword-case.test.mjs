// M1095 pool regression: canonical lowercase keyword enforcement must be
// uniform across every token position of the background token lists.
//
// validateBackgroundSizeInner already rejects non-lowercase keywords in the
// single-token layer form ('AUTO', 'COVER' fail — pinned by
// m858-table-background-side-records.test.mjs). The two-token branch accepted
// 'AUTO 50%' because it lowered the token for the auto/cover/contain lookup
// without requiring the canonical lowercase form. The vnode producer stores
// author strings verbatim (style-grammar backgroundSize grammar admits any
// case), so the contract record form is canonical lowercase only — a mixed
// case 'auto' in the two-token form must fail exactly like the one-token form.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateBackgroundSizeRecord,
  validateBoxExtrasRecord,
} from '../../src/air-contracts/side-records.mjs';

test('M1095 backgroundSize two-token layer rejects non-canonical AUTO', () => {
  for (const bad of ['AUTO 50%', '50% AUTO', 'Auto 100px', '100px Auto']) {
    const r = validateBackgroundSizeRecord(bad);
    assert.equal(r.ok, false, `backgroundSize=${bad} must fail (non-canonical case)`);
    assert.match(r.errors.join(' '), /backgroundSize/);
    assert.equal(validateBoxExtrasRecord({ backgroundSize: bad }, { strict: true }).ok, false, 'retired BoxExtras field rejects in strict mode');
  }
});

test('M1095 backgroundSize two-token layer keeps canonical lowercase auto', () => {
  for (const good of ['auto 50%', '50% auto', 'auto auto', 'Auto'.toLowerCase() + ' 100px']) {
    assert.equal(validateBackgroundSizeRecord(good).ok, true, `backgroundSize=${good} must pass`);
  }
});

test('M1095 backgroundSize single-token canonical rule unchanged', () => {
  assert.equal(validateBackgroundSizeRecord('AUTO').ok, false);
  assert.equal(validateBackgroundSizeRecord('auto').ok, true);
  assert.equal(validateBackgroundSizeRecord('cover').ok, true);
  assert.equal(validateBackgroundSizeRecord('COVER').ok, false);
});
