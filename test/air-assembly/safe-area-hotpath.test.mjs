import test from 'node:test';
import assert from 'node:assert/strict';
import {
  safeAreaEdgeForEnvName,
  normalizeSafeAreaEdge,
  normalizeSafeAreaInsetsInput,
} from '../../src/viewport-env/safe-area.mjs';

test('safeAreaEdgeForEnvName resolves env names and camel/kebab/underscore variants identically to pre-memo behavior', () => {
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-top'), 'top');
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-right'), 'right');
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-bottom'), 'bottom');
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-left'), 'left');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetTop'), 'top');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetLeft'), 'left');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetRight'), 'right');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetBottom'), 'bottom');
  assert.equal(safeAreaEdgeForEnvName('safe_area_inset_top'), 'top');
  assert.equal(safeAreaEdgeForEnvName('  safe-area-inset-left  '), 'left');
  assert.equal(safeAreaEdgeForEnvName('SAFE-AREA-INSET-TOP'.toLowerCase()), 'top');
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-Center'), null);
  assert.equal(safeAreaEdgeForEnvName('top'), null);
  assert.equal(safeAreaEdgeForEnvName(''), null);
  assert.equal(safeAreaEdgeForEnvName(null), null);
  assert.equal(safeAreaEdgeForEnvName(123), null);
});

test('memo handles camelCase boundary without inserting extra hyphens', () => {
  assert.equal(safeAreaEdgeForEnvName('safeAreaAreaInsetLeft'), null);
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-left'), 'left');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetLeft'), 'left');
  assert.equal(safeAreaEdgeForEnvName('SafeAreaInsetLeft'), 'left');
});

test('memo cache stays bounded and returns correct results past 256 distinct keys', () => {
  for (let i = 0; i < 600; i++) {
    const name = `safe-area-inset-unknown-${i}`;
    assert.equal(safeAreaEdgeForEnvName(name), null);
  }
  assert.equal(safeAreaEdgeForEnvName('safe-area-inset-top'), 'top');
  assert.equal(safeAreaEdgeForEnvName('safeAreaInsetBottom'), 'bottom');
});

test('normalizeSafeAreaEdge matches env names and plain edges', () => {
  assert.equal(normalizeSafeAreaEdge('safe-area-inset-top', 'edge'), 'top');
  assert.equal(normalizeSafeAreaEdge('safeAreaInsetLeft', 'edge'), 'left');
  assert.equal(normalizeSafeAreaEdge(' Right ', 'edge'), 'right');
  assert.throws(() => normalizeSafeAreaEdge('center', 'edge'), RangeError);
});

test('normalizeSafeAreaInsetsInput accepts numbers and numeric strings with strict parity', () => {
  assert.deepEqual(
    normalizeSafeAreaInsetsInput({ left: 1, top: 2, right: 3, bottom: 4 }),
    { left: 1, top: 2, right: 3, bottom: 4 },
  );
  assert.deepEqual(
    normalizeSafeAreaInsetsInput({ left: '1', top: '2.5', right: '3', bottom: ' 4 ' }),
    { left: 1, top: 2.5, right: 3, bottom: 4 },
  );
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: -1, top: 0, right: 0, bottom: 0 }), RangeError);
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: '-1', top: 0, right: 0, bottom: 0 }), RangeError);
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: NaN, top: 0, right: 0, bottom: 0 }), TypeError);
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: 'abc', top: 0, right: 0, bottom: 0 }), TypeError);
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: '   ', top: 0, right: 0, bottom: 0 }), TypeError);
  assert.throws(() => normalizeSafeAreaInsetsInput({ left: Infinity, top: 0, right: 0, bottom: 0 }), TypeError);
});
