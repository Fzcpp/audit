import test from 'node:test';
import assert from 'node:assert/strict';

import { splitValueTokens, splitTopLevel } from '../../src/air-style/value-tokenize.mjs';

function referenceSplitValueTokens(text) {
  if (typeof text !== 'string') return [];
  const tokens = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function referenceSplitTopLevel(text, sep) {
  if (typeof text !== 'string') return [];
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const VALUE_CASES = [
  '1px solid rgb(0, 0, 0)',
  '  calc(100% - (2px + 3px))   "a  b"  \'c d\'  ',
  'url("a b.png") no-repeat center / cover',
  'cubic-bezier(0.1, 0.2, 0.3, 1)',
  'content: "esc \\" quote" tail',
  'translate(10px, 20px)   rotate(45deg)',
  'font-family: "Helvetica Neue", Arial, sans-serif',
  'unbalanced( paren quote "open',
  'extra) close ((( nested ))) end',
  '',
  '   \t\n  ',
  'single\\ token',
];

const TOP_LEVEL_CASES = [
  ['1px solid rgb(0, 0, 0) / 50%', '/'],
  ['a,b, c ,, d', ','],
  ['"x,y" \'p,q\' calc(1px, 2px), z', ','],
  ['a:b:c', ':'],
  ['a|b|c', '|'],
  ['no-separator-here', ';'],
  ['trailing;', ';'],
  [';leading', ';'],
  ['', ','],
  ['a\\,b,c', ','],
  ['"unterminated, b', ','],
  ['fn(a, b, c(d, e)), g', ','],
];

test('splitValueTokens matches reference semantics across cases', () => {
  for (const input of VALUE_CASES) {
    assert.deepEqual(splitValueTokens(input), referenceSplitValueTokens(input), `input=${JSON.stringify(input)}`);
  }
  for (const bad of [null, undefined, 42, {}, [], Symbol('s')]) {
    assert.deepEqual(splitValueTokens(bad), []);
  }
});

test('splitTopLevel matches reference semantics across cases', () => {
  for (const [input, sep] of TOP_LEVEL_CASES) {
    assert.deepEqual(splitTopLevel(input, sep), referenceSplitTopLevel(input, sep), `input=${JSON.stringify(input)} sep=${JSON.stringify(sep)}`);
  }
  for (const bad of [null, undefined, 42, {}, []]) {
    assert.deepEqual(splitTopLevel(bad, ','), []);
  }
});

test('splitValueTokens returns a fresh array so caller mutation cannot pollute cache', () => {
  const input = '1px solid rgb(0, 0, 0)';
  const expected = referenceSplitValueTokens(input);
  const first = splitValueTokens(input);
  assert.deepEqual(first, expected);
  first.push('POLLUTED');
  first[0] = 'MUTATED';
  first.length = 0;
  const second = splitValueTokens(input);
  assert.deepEqual(second, expected);
  assert.notEqual(second, first);
  const third = splitValueTokens(input);
  assert.notEqual(third, second);
});

test('splitTopLevel returns a fresh array so caller mutation cannot pollute cache', () => {
  const input = 'rgb(1, 2, 3), rgba(4, 5, 6, 0.5)';
  const expected = referenceSplitTopLevel(input, ',');
  const first = splitTopLevel(input, ',');
  assert.deepEqual(first, expected);
  first.splice(0, first.length, 'POLLUTED');
  const second = splitTopLevel(input, ',');
  assert.deepEqual(second, expected);
  assert.notEqual(second, first);
});

test('cache key distinguishes separator and text in splitTopLevel', () => {
  assert.deepEqual(splitTopLevel('a,b;c', ','), ['a', 'b;c']);
  assert.deepEqual(splitTopLevel('a,b;c', ';'), ['a,b', 'c']);
  assert.deepEqual(splitTopLevel('a,b;c', ','), ['a', 'b;c']);
  assert.deepEqual(splitTopLevel('1:2', ':'), ['1', '2']);
  assert.deepEqual(splitTopLevel('1,2', ':'), ['1,2']);
});

test('repeated calls stay equivalent to reference across varied inputs', () => {
  for (let round = 0; round < 3; round++) {
    for (const input of VALUE_CASES) {
      assert.deepEqual(splitValueTokens(input), referenceSplitValueTokens(input));
    }
    for (const [input, sep] of TOP_LEVEL_CASES) {
      assert.deepEqual(splitTopLevel(input, sep), referenceSplitTopLevel(input, sep));
    }
  }
});

test('bounded cache eviction preserves correctness past 512 distinct entries', () => {
  for (let i = 0; i < 700; i++) {
    const input = `calc(${i}px + ${i % 7}em) solid rgb(${i}, ${i % 255}, 0)`;
    const got = splitValueTokens(input);
    assert.deepEqual(got, referenceSplitValueTokens(input));
  }
  for (let i = 0; i < 700; i++) {
    const input = `a${i},b${i},calc(c${i}, d${i})`;
    const got = splitTopLevel(input, ',');
    assert.deepEqual(got, referenceSplitTopLevel(input, ','));
  }
  // Re-query early entries that were evicted; results must still be exact.
  for (let i = 0; i < 10; i++) {
    const input = `calc(${i}px + ${i % 7}em) solid rgb(${i}, ${i % 255}, 0)`;
    assert.deepEqual(splitValueTokens(input), referenceSplitValueTokens(input));
  }
  const probe = '1px solid rgb(0, 0, 0)';
  const a = splitValueTokens(probe);
  a.push('X');
  assert.deepEqual(splitValueTokens(probe), referenceSplitValueTokens(probe));
});
