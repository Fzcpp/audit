import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatFontFamilyList,
  parseFontFamilyList,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

test('formatFontFamilyList matches original formatting for arrays and strings', () => {
  assert.equal(formatFontFamilyList(['Inter', 'Times New Roman', 'serif']), 'Inter, Times New Roman, serif');
  assert.equal(formatFontFamilyList(['  Inter  ', 'serif']), 'Inter, serif');
  assert.equal(formatFontFamilyList(['Arial', 'sans-serif']), 'Arial, sans-serif');
  assert.equal(formatFontFamilyList(['"Quoted"', 'monospace']), '"\\"Quoted\\"", monospace');
  assert.equal(formatFontFamilyList(['a\\b', 'serif']), '"a\\\\b", serif');
  assert.equal(formatFontFamilyList(['  ', '', 'Inter']), 'Inter');
  assert.equal(formatFontFamilyList([]), null);
  assert.equal(formatFontFamilyList(['   ', '']), null);
  assert.equal(formatFontFamilyList('Inter, "Times New Roman", serif'), 'Inter, Times New Roman, serif');
  assert.equal(formatFontFamilyList(''), null);
  assert.equal(formatFontFamilyList('   '), null);
  assert.equal(formatFontFamilyList(null), null);
  assert.equal(formatFontFamilyList(undefined), null);
  assert.equal(formatFontFamilyList(42), null);
  assert.equal(formatFontFamilyList([1, null, 'Inter', {}]), 'Inter');
});

test('same content in distinct array instances yields identical cached string', () => {
  const a = formatFontFamilyList(['Inter', 'system-ui', 'sans-serif']);
  const b = formatFontFamilyList(['Inter', 'system-ui', 'sans-serif']);
  assert.equal(a, b);
  assert.equal(a, 'Inter, system-ui, sans-serif');

  const c = formatFontFamilyList(['Inter', 'system-ui', 'sans-serif']);
  assert.equal(c, a);

  const s1 = formatFontFamilyList('Inter, system-ui, sans-serif');
  const s2 = formatFontFamilyList('Inter, system-ui, sans-serif');
  assert.equal(s1, s2);
  assert.equal(s1, a);
});

test('mutating array contents produces the new formatted string', () => {
  const names = ['Inter', 'serif'];
  const first = formatFontFamilyList(names);
  assert.equal(first, 'Inter, serif');

  names.push('monospace');
  const second = formatFontFamilyList(names);
  assert.equal(second, 'Inter, serif, monospace');
  assert.notEqual(second, first);

  names[0] = 'Times New Roman';
  assert.equal(formatFontFamilyList(names), 'Times New Roman, serif, monospace');

  names.length = 0;
  assert.equal(formatFontFamilyList(names), null);
});

test('key encoding does not collide across element boundaries', () => {
  assert.equal(formatFontFamilyList(['a', 'bc']), 'a, bc');
  assert.equal(formatFontFamilyList(['a', 'b', 'c']), 'a, b, c');
  assert.notEqual(formatFontFamilyList(['a', 'bc']), formatFontFamilyList(['a', 'b', 'c']));
  assert.equal(formatFontFamilyList(['ab', 'c']), 'ab, c');
  assert.notEqual(formatFontFamilyList(['ab', 'c']), formatFontFamilyList(['a', 'bc']));

  const nonStringInterleaved = formatFontFamilyList(['a', 123, 'b']);
  const plain = formatFontFamilyList(['a', 'b']);
  assert.equal(nonStringInterleaved, plain);
});

test('cache remains correct past the 2048 entry bound', () => {
  for (let i = 0; i < 2200; i++) {
    assert.equal(formatFontFamilyList([`Family ${i}`, 'serif']), `Family ${i}, serif`);
  }
  assert.equal(formatFontFamilyList(['Family 2199', 'serif']), 'Family 2199, serif');
  assert.equal(formatFontFamilyList(['Family 0', 'serif']), 'Family 0, serif');
  assert.equal(formatFontFamilyList('Family 2199, serif'), 'Family 2199, serif');
});

test('parseFontFamilyList behavior is preserved alongside the format memo', () => {
  const parsed = parseFontFamilyList('Inter, "Times New Roman", serif');
  assert.deepEqual(parsed, ['Inter', 'Times New Roman', 'serif']);
  assert.equal(formatFontFamilyList(parsed), 'Inter, Times New Roman, serif');
  parsed.push('monospace');
  assert.deepEqual(parseFontFamilyList('Inter, "Times New Roman", serif'), ['Inter', 'Times New Roman', 'serif']);
});
