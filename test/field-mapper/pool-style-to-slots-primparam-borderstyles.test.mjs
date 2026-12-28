import test from 'node:test';
import assert from 'node:assert/strict';

import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';
import { decodePrimParam } from '../../src/field-mapper/vec-layout.mjs';
import { DIRTY_MASK } from '../../src/field-mapper/vec-layout.mjs';

test('M1099: invalid fillPrimParam values throw instead of writing a bogus primParam', () => {
  // Encodable domain is [0, 65295] (primMode + subFlags*256); 256 is valid
  // (see pool-style-to-slots-review-r1.test.mjs, P1-2).
  for (const bad of [-1, 1.5, 65296, 70000, NaN, Infinity]) {
    assert.throws(
      () => compileStyleDelta({ 'background-image': 'none' }, { fillPrimParam: bad }),
      (err) => err instanceof RangeError && /fillPrimParam/.test(err.message),
      `fillPrimParam=${bad}`,
    );
  }
});

test('M1099: valid fillPrimParam 0 keeps FILL primMode and clears the param row', () => {
  const r = compileStyleDelta({ 'background-image': 'none' }, { fillPrimParam: 0 });
  const prim = r.ops.find((op) => op[1] === 44);
  assert.ok(prim, 'primParam write present');
  assert.equal(decodePrimParam(prim[2]).primMode, 0);
  assert.equal(r.dirtyClassMask & DIRTY_MASK.FIELD, DIRTY_MASK.FIELD);
});

test('M1099: compile never mutates the caller ctx.borderStyles map', () => {
  const shared = { top: 'solid' };
  const r = compileStyleDelta({ 'border-top-style': 'dashed' }, { ctx: { borderStyles: shared } });
  assert.deepEqual(shared, { top: 'solid' }, 'caller borderStyles untouched');
  assert.ok(r.dirtyClassMask & DIRTY_MASK.GEOM);
  assert.ok(r.deferredProperties.some((d) => d.property === 'border-top-style'));
});

test('M1099: frozen ctx.borderStyles no longer crashes the border-style path', () => {
  const frozen = Object.freeze({ top: 'solid' });
  const r = compileStyleDelta({ 'border-top-style': 'dashed' }, { ctx: { borderStyles: frozen } });
  assert.deepEqual({ ...frozen }, { top: 'solid' });
  assert.ok(r.dirtyClassMask & DIRTY_MASK.GEOM);
  assert.equal(r.ops.length, 0);
});

test('M1099: border-style solid still writes RING primParam without touching ctx', () => {
  const shared = {};
  const r = compileStyleDelta({ 'border-style': 'solid' }, { ctx: { borderStyles: shared } });
  assert.deepEqual(shared, {});
  const prim = r.ops.find((op) => op[1] === 44);
  assert.ok(prim);
  assert.equal(decodePrimParam(prim[2]).primMode, 1);
});
