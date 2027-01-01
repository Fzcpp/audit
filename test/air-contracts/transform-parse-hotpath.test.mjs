import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCssTransformList,
  computeCssTransformMatrix,
  multiplyCssTransformMatrices,
} from '../../src/air-contracts/transform-parse.mjs';

test('HOTC03 transform memo returns fresh arrays and survives caller mutation', () => {
  const text = 'translate(10px, 20px) rotate(30deg) scale(2, 3)';
  const expectedMatrix = [1.7320508075688774, 0.9999999999999999, -1.4999999999999998, 2.598076211353316, 10, 20];
  const first = parseCssTransformList(text);
  assert.ok(first);
  assert.deepEqual(first.matrix, expectedMatrix);
  assert.equal(first.hasPercent, false);
  assert.equal(first.functions.length, 3);

  const snapshotArgs = first.functions[0].args.slice();
  first.matrix[0] = 999;
  first.matrix[4] = -999;
  first.functions[0].args.push('junk');
  first.functions[0].matrix[0] = 42;
  first.pctW[0] = 7;
  first.pctH[1] = 8;

  const second = parseCssTransformList(text);
  assert.deepEqual(second.matrix, expectedMatrix);
  assert.deepEqual(second.functions[0].args, snapshotArgs);
  assert.deepEqual(second.functions[0].matrix, [1, 0, 0, 1, 10, 20]);
  assert.deepEqual(second.pctW, [0, 0]);
  assert.deepEqual(second.pctH, [0, 0]);
  assert.notEqual(second.matrix, first.matrix);
  assert.notEqual(second.functions[0].args, first.functions[0].args);
  assert.notEqual(second.functions[0], first.functions[0]);

  const m1 = computeCssTransformMatrix(text);
  assert.deepEqual(m1, expectedMatrix);
  m1[5] = 12345;
  const m2 = computeCssTransformMatrix(text);
  assert.deepEqual(m2, expectedMatrix);
  assert.notEqual(m1, m2);
});

test('HOTC03 transform memo distinguishes options and keeps semantics', () => {
  const scaled = computeCssTransformMatrix('translate(50%, 25%) scale(2)', { percentBaseWidth: 200, percentBaseHeight: 100 });
  assert.deepEqual(scaled, [2, 0, 0, 2, 100, 25]);
  const listed = parseCssTransformList('translate(50%, 25%) scale(2)', { percentBaseWidth: 200, percentBaseHeight: 100 });
  assert.equal(listed.hasPercent, true);
  assert.deepEqual(listed.matrix, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(listed.pctW, [50, 0]);
  assert.deepEqual(listed.pctH, [0, 25]);
  const wide = computeCssTransformMatrix('translate(50%, 25%) scale(2)', { percentBaseWidth: 400, percentBaseHeight: 100 });
  assert.deepEqual(wide, [2, 0, 0, 2, 200, 25]);
  const listedWide = parseCssTransformList('translate(50%, 25%) scale(2)', { percentBaseWidth: 400, percentBaseHeight: 100 });
  assert.deepEqual(listedWide.matrix, [2, 0, 0, 2, 0, 0]);
  assert.notEqual(listedWide, listed);

  const two = computeCssTransformMatrix('matrix(1, 0, 0, 1, 3, 4)');
  const three = computeCssTransformMatrix('matrix(1, 0, 0, 1, 5, 6)');
  assert.deepEqual(two, [1, 0, 0, 1, 3, 4]);
  assert.deepEqual(three, [1, 0, 0, 1, 5, 6]);
  assert.deepEqual(multiplyCssTransformMatrices(two, three), [1, 0, 0, 1, 8, 10]);
});

test('HOTC03 transform memo is bounded at 256 entries and evicts without breaking results', () => {
  assert.deepEqual(computeCssTransformMatrix('translate(1px, 2px)'), [1, 0, 0, 1, 1, 2]);
  for (let i = 0; i < 300; i += 1) {
    assert.deepEqual(computeCssTransformMatrix(`translate(${i}px, ${i + 1}px)`), [1, 0, 0, 1, i, i + 1]);
  }
  assert.deepEqual(computeCssTransformMatrix('translate(1px, 2px)'), [1, 0, 0, 1, 1, 2]);
  const a = parseCssTransformList('translate(5px, 6px) rotate(45deg)');
  a.matrix[0] = -1;
  const b = parseCssTransformList('translate(5px, 6px) rotate(45deg)');
  assert.notDeepEqual(b.matrix[0], -1);
  assert.deepEqual(b.matrix, parseCssTransformList('translate(5px, 6px) rotate(45deg)').matrix);
});

test('HOTC03 transform memo preserves null results and calc() parsing', () => {
  assert.equal(parseCssTransformList('none'), null);
  assert.equal(parseCssTransformList(''), null);
  assert.equal(parseCssTransformList('rotate(10deg'), null);
  assert.equal(parseCssTransformList(42), null);
  assert.equal(parseCssTransformList('none'), null);
  assert.equal(computeCssTransformMatrix(null), null);
  assert.equal(computeCssTransformMatrix(''), null);

  const a = parseCssTransformList('translate(calc(10px + 5px), 2px)');
  assert.deepEqual(a.matrix, [1, 0, 0, 1, 15, 2]);
  a.matrix[0] = 77;
  const b = parseCssTransformList('translate(calc(10px + 5px), 2px)');
  assert.deepEqual(b.matrix, [1, 0, 0, 1, 15, 2]);
  assert.equal(b.hasPercent, false);

  const pct = parseCssTransformList('translate(calc(100% + 1px))');
  assert.equal(pct.hasPercent, true);
  assert.deepEqual(pct.matrix, [1, 0, 0, 1, 1, 0]);
  assert.deepEqual(pct.pctW, [100, 0]);
  assert.deepEqual(computeCssTransformMatrix('translate(calc(100% + 1px))'), [1, 0, 0, 1, 1, 0]);
});
