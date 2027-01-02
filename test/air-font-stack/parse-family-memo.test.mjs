import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  parseFontFamilyList,
} from '../../src/air-font-stack/index.mjs';

// M454: parseFontFamilyList memoizes string inputs in a bounded FIFO cache
// (2048 keys, oldest 512 evicted on overflow). The cached families array is
// frozen and every public call returns a fresh slice, so callers can mutate
// their own result without poisoning later calls.

test('M454 memoized parse handles plain, quoted, escaped, and repeated families', () => {
  const plain = parseFontFamilyList('Arial, sans-serif');
  assert.deepEqual(plain, ['Arial', 'sans-serif']);

  const quotedComma = parseFontFamilyList('"Foo, Bar", serif');
  assert.deepEqual(quotedComma, ['Foo, Bar', 'serif']);

  const escaped = parseFontFamilyList('"A \\"quoted\\" name", \\73 erif');
  assert.deepEqual(escaped, ['A "quoted" name', 'serif']);

  const repeated = parseFontFamilyList('Arial, Arial, "Arial"');
  assert.deepEqual(repeated, ['Arial', 'Arial', 'Arial']);

  // Cached repeat calls return the same values.
  assert.deepEqual(parseFontFamilyList('Arial, sans-serif'), ['Arial', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList('"Foo, Bar", serif'), ['Foo, Bar', 'serif']);
  assert.deepEqual(parseFontFamilyList('Arial, Arial, "Arial"'), ['Arial', 'Arial', 'Arial']);
});

test('M454 mutating a returned array does not affect subsequent cached calls', () => {
  const value = '"Segoe UI", "Microsoft YaHei", sans-serif';
  const first = parseFontFamilyList(value);
  const second = parseFontFamilyList(value);
  assert.notEqual(first, second);
  assert.deepEqual(first, second);

  first.push('Injected');
  first[0] = 'Mutated';
  first.splice(1, 1);

  assert.deepEqual(parseFontFamilyList(value), ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
  assert.deepEqual(second, ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
});

test('M454 non-string inputs follow the original error path and are not cached', () => {
  for (const bad of [null, undefined, 42, ['Arial'], { length: 1 }]) {
    assert.throws(
      () => parseFontFamilyList(bad),
      (err) => err instanceof FontStackError
        && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE
        && err.message.includes('cssValue must be a string'),
      String(bad),
    );
  }
  assert.deepEqual(parseFontFamilyList('Arial'), ['Arial']);
});

test('M454 invalid string inputs throw consistently and failures are not cached', () => {
  assert.deepEqual(parseFontFamilyList('"unterminated'), ['unterminated']);
  assert.deepEqual(parseFontFamilyList('"unterminated'), ['unterminated']);
  const badValues = ['Arial,', ', Arial', '"unterminated\nnext"', 'Arial, inherit'];
  for (const value of badValues) {
    for (let i = 0; i < 2; i += 1) {
      assert.throws(
        () => parseFontFamilyList(value),
        (err) => err instanceof FontStackError && err.code === FONT_STACK_ERROR.INVALID_CSS_VALUE,
        value,
      );
    }
  }
  assert.deepEqual(parseFontFamilyList('Arial'), ['Arial']);
});

test('M454 cache works within capacity and stays correct across FIFO overflow', () => {
  const total = 2600;
  for (let i = 0; i < total; i += 1) {
    assert.deepEqual(parseFontFamilyList(`"Family ${i}", Arial`), [`Family ${i}`, 'Arial']);
  }
  // Newest entries remain cached and correct after the 2048-entry bound evicts oldest 512.
  assert.deepEqual(parseFontFamilyList(`"Family ${total - 1}", Arial`), [`Family ${total - 1}`, 'Arial']);
  assert.deepEqual(parseFontFamilyList('"Family 0", Arial'), ['Family 0', 'Arial']);
  assert.deepEqual(parseFontFamilyList('"Segoe UI", sans-serif'), ['Segoe UI', 'sans-serif']);
});
