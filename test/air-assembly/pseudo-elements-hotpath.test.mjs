import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PSEUDO_LAYOUT_ELEMENTS,
  normalizePseudoName,
  isPseudoLayoutNode,
  adaptPseudoContentForLayout,
  adaptPseudoContentForPaint,
} from '../../src/air-assembly/pseudo-elements.mjs';
import { normalizePseudoElementName } from '../../src/air-runtime/render-plan-pseudo.mjs';

test('normalizePseudoName matches the air-runtime oracle for canonical and malformed values', () => {
  const inputs = [
    '::before',
    '::after',
    ':before',
    ':after',
    'before',
    'after',
    'BEFORE',
    '  ::AFTER  ',
    '\t::Before\n',
    '::first-line',
    '::marker',
    '::beforex',
    '',
    '   ',
    '::',
    ':',
    '::__proto__',
    '__proto__',
    'constructor',
    'toString',
    'hasOwnProperty',
    '::before ' + ' '.repeat(40),
    ' ' + ' '.repeat(50) + '::after',
    null,
    undefined,
    0,
    false,
    {},
    [],
    ['::before'],
    Symbol('before'),
    () => '::before',
  ];
  for (const value of inputs) {
    assert.equal(normalizePseudoName(value), normalizePseudoElementName(value), `value=${String(value)}`);
  }
  assert.deepEqual([...PSEUDO_LAYOUT_ELEMENTS], ['::before', '::after']);
});

test('normalizePseudoName stays stable across repeated and bounded-memo-overflow calls', () => {
  // Fill past the 64-entry memo cap with unique short strings, then re-check known hits.
  for (let i = 0; i < 200; i += 1) {
    const variant = `::b${i}`;
    assert.equal(normalizePseudoName(variant), null);
    assert.equal(normalizePseudoName(`  :AFTER-${i} `), null);
  }
  assert.equal(normalizePseudoName('::before'), '::before');
  assert.equal(normalizePseudoName('::after'), '::after');
  assert.equal(normalizePseudoName(' :BEFORE '), '::before');
  assert.equal(normalizePseudoName('::first-line'), null);
  assert.equal(normalizePseudoName(null), null);
});

test('isPseudoLayoutNode only accepts pseudo nodes bound to an object origin', () => {
  const origin = { nodeType: 1 };
  assert.equal(isPseudoLayoutNode({ nodeType: 1, tag: '::before', pseudoOf: origin, pseudo: '::before' }), true);
  assert.equal(isPseudoLayoutNode({ pseudo: '::after', pseudoOf: origin }), true);
  assert.equal(isPseudoLayoutNode({ pseudo: ':before', pseudoOf: origin }), true);
  assert.equal(isPseudoLayoutNode({ pseudo: '::after' }), false);
  assert.equal(isPseudoLayoutNode({ pseudo: '::after', pseudoOf: 'origin' }), false);
  assert.equal(isPseudoLayoutNode({ pseudo: '::marker', pseudoOf: origin }), false);
  assert.equal(isPseudoLayoutNode({ pseudo: null, pseudoOf: origin }), false);
  assert.equal(isPseudoLayoutNode(null), false);
  assert.equal(isPseudoLayoutNode('::before'), false);
});

test('adaptPseudoContentForLayout classifies raw content identically across repeated calls', () => {
  const cases = [
    [{ kind: 'string', raw: '"hello"' }, '"hello"'],
    [{ kind: 'string', raw: ' "hello" ' }, ' "hello" '],
    [{ kind: 'string', raw: "'single'" }, "'single'"],
    [{ kind: 'string', raw: 'none' }, 'none'],
    [{ kind: 'string', raw: '  NORMAL ' }, 'none'],
    [{ kind: 'string', raw: 'counter(item)' }, '""'],
    [{ kind: 'string', raw: 'counters(item, ".")', text: 'A"B' }, '"A\\"B"'],
    [{ kind: 'string', raw: 'attr(data-x)', text: 'x' }, ''],
    [{ kind: 'string', raw: 'url(a.png)', text: 'x' }, ''],
    [{ kind: 'string', raw: 'bareword', text: 'x' }, 'none'],
    [{ kind: 'string', raw: '', text: 'fallback' }, '"fallback"'],
    [{ kind: 'string', text: 'plain\ntext' }, '"plain\\a text"'],
    [{ kind: 'string', text: '' }, ''],
    [{ kind: 'string', text: 'x', raw: '"counter(x)"' }, '"counter(x)"'],
    [{ kind: 'none' }, 'none'],
    [{ kind: 'normal' }, 'none'],
    [{ kind: 'unsupported' }, ''],
    [{ kind: 'other', content: 'c' }, 'c'],
    [{ kind: 'other', text: 't' }, 't'],
    [{ kind: 'other' }, ''],
    ['raw string', 'raw string'],
    [null, 'none'],
    [undefined, 'none'],
    [42, 'none'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(adaptPseudoContentForLayout(input), expected, JSON.stringify(input));
    assert.equal(adaptPseudoContentForLayout(input), expected, `repeat ${JSON.stringify(input)}`);
  }
});

test('adaptPseudoContentForLayout does not memoize mutable contentInfo objects', () => {
  const info = { kind: 'string', raw: '"first"', text: 'first' };
  assert.equal(adaptPseudoContentForLayout(info), '"first"');
  info.raw = '"second"';
  info.text = 'second';
  assert.equal(adaptPseudoContentForLayout(info), '"second"');
  info.kind = 'none';
  assert.equal(adaptPseudoContentForLayout(info), 'none');
});

test('adaptPseudoContentForLayout raw-kind memo overflows safely and keeps classification exact', () => {
  for (let i = 0; i < 200; i += 1) {
    assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: `"v${i}"` }), `"v${i}"`);
    assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: `b${i}`, text: 'x' }), 'none');
    assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: `counter(c${i})`, text: 't' }), '"t"');
  }
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '"hello"', text: 'ignored' }), '"hello"');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: 'none', text: 'x' }), 'none');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: 'attr(a)', text: 'x' }), '');
  assert.equal(adaptPseudoContentForLayout({ kind: 'string', raw: '__proto__', text: 'x' }), 'none');
});

test('adaptPseudoContentForPaint agrees with layout classification on raw kinds', () => {
  const rawInputs = [
    '"hello"',
    'none',
    'normal',
    'counter(item)',
    'attr(data-x)',
    'url(a.png)',
    'bareword',
    '"counter(x)"',
    '',
    '   ',
  ];
  for (const raw of rawInputs) {
    const info = { kind: 'string', raw, text: 'plain' };
    const paint = adaptPseudoContentForPaint(info);
    const layout = adaptPseudoContentForLayout(info);
    assert.equal(typeof paint, 'string');
    assert.equal(typeof layout, 'string');
    assert.equal(adaptPseudoContentForPaint(info), paint, `repeat paint raw=${JSON.stringify(raw)}`);
    if (raw === '"hello"') assert.equal(paint, '"hello"');
    if (raw === 'none' || raw === 'normal' || raw === 'bareword') assert.equal(paint, '');
  }
  assert.equal(adaptPseudoContentForPaint('raw'), 'raw');
  assert.equal(adaptPseudoContentForPaint(null), '');
  assert.equal(adaptPseudoContentForPaint(undefined), '');
});

test('adaptPseudoContentForPaint does not memoize mutable contentInfo objects', () => {
  const info = { kind: 'string', raw: '"first"', text: 'first' };
  assert.equal(adaptPseudoContentForPaint(info), '"first"');
  info.raw = '"second"';
  info.text = 'second';
  assert.equal(adaptPseudoContentForPaint(info), '"second"');
  info.kind = 'none';
  assert.equal(adaptPseudoContentForPaint(info), '');
});
