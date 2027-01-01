import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  SelectorError,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorAst,
  matchSelectorBoolean,
  matches,
  normalizePseudoElement,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import { append, el } from './helpers.mjs';

function collectAll(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    out.push(cur);
    const kids = cur.childNodes || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out;
}

function matchedNodes(root, selector) {
  const ast = parseSelectorList(selector);
  return collectAll(root).filter((node) => matchSelectorBoolean(ast, node, null));
}

function buildList() {
  const list = el('ul', { className: 'list' });
  const items = [];
  for (let i = 0; i < 6; i++) {
    const li = el('li', { id: `item-${i}`, className: i % 2 === 0 ? 'item even' : 'item odd' });
    append(list, li);
    items.push(li);
  }
  return { list, items };
}

function itemIndices(list, items, selector) {
  return matchedNodes(list, selector)
    .filter((node) => items.includes(node))
    .map((node) => items.indexOf(node));
}

function buildHasTree() {
  const root = el('div', { id: 'root', className: 'root' });
  const s1 = el('section', { className: 'first box' });
  const s2 = el('section', { className: 'second box' });
  const s3 = el('section', { className: 'third box' });
  const a1 = el('div', { className: 'a1' });
  const b1 = el('span', { className: 'b1' });
  const c1 = el('em', { className: 'c1' });
  const a2 = el('div', { className: 'a2' });
  const c2 = el('em', { className: 'c2' });
  const a3 = el('div', { className: 'a3' });
  append(b1, c1);
  append(a1, b1);
  append(s1, a1);
  append(a2, c2);
  append(s2, a2);
  append(s3, a3);
  append(root, s1);
  append(root, s2);
  append(root, s3);
  return { root, s1, s2, s3, a1, b1, c1, a2, c2, a3 };
}

test('normalizePseudoElement is stable across repeated calls (shared PSEUDO_ELEMENT_RE)', () => {
  const inputs = [
    '::before', ':before', '::after', ':after', '::first-line', '::placeholder',
    '::before()', '::before( )', '::before(a b)', '::part(foo)', '::', ':', '',
    '::1bad', '::before(x', 'before', '::a-b_c(inner)',
  ];
  const first = inputs.map((v) => normalizePseudoElement(v));
  for (let round = 0; round < 100; round++) {
    for (let i = 0; i < inputs.length; i++) {
      assert.deepEqual(normalizePseudoElement(inputs[i]), first[i], inputs[i]);
    }
  }
  assert.equal(typeof first[0], 'string');
  assert.ok(first[0].includes('before'));
  assert.equal(first[0], first[1]);
  assert.equal(first[2], first[3]);
  assert.equal(first[6], null);
  assert.equal(first[7], null);
  assert.equal(first[10], null);
  assert.equal(first[11], null);
  assert.equal(first[12], null);
  assert.equal(first[13], null);
  assert.equal(first[14], null);
  assert.notEqual(first[8], null);
  assert.notEqual(first[9], null);
});

test('matchPseudoElementSelector accepts both :: and : spellings repeatedly', () => {
  const node = el('div', { className: 'box' });
  for (let i = 0; i < 50; i++) {
    assert.equal(matchPseudoElementSelector('div::before', node, '::before').matched, true);
    assert.equal(matchPseudoElementSelector('div::before', node, ':before').matched, true);
    assert.equal(matchPseudoElementSelector('div::after', node, '::before').matched, false);
  }
});

test('nth-child parsing forms match expected positions (shared INTEGER_RE / AN_PLUS_B_RE / OF_KEYWORD_RE)', () => {
  const { list, items } = buildList();
  const cases = [
    ['li:nth-child(2n+1)', [0, 2, 4]],
    ['li:nth-child(odd)', [0, 2, 4]],
    ['li:nth-child(even)', [1, 3, 5]],
    ['li:nth-child(3)', [2]],
    ['li:nth-child(-n+2)', [0, 1]],
    ['li:nth-child(n+5)', [4, 5]],
    ['li:nth-child(+2n+1)', [0, 2, 4]],
    ['li:nth-child(2n-1)', [0, 2, 4]],
    ['li:nth-child(-2n+5)', [0, 2, 4]],
    ['li:nth-child( 2n + 1 )', [0, 2, 4]],
    ['li:nth-child(2n+1 of .even)', [0, 4]],
    ['li:nth-child(even of .even)', [2]],
    ['li:nth-child(odd of .odd)', [1, 5]],
    ['li:nth-child(2 of .odd)', [3]],
    ['li:nth-child(-n+2 of .odd)', [1, 3]],
    ['li:nth-child(2n+1 of .item)', [0, 2, 4]],
    ['li:nth-child(1 of .item)', [0]],
  ];
  for (let round = 0; round < 20; round++) {
    for (const [selector, expected] of cases) {
      assert.deepEqual(itemIndices(list, items, selector), expected, selector);
    }
  }
  const bad = [
    'li:nth-child(of)',
    'li:nth-child(2n+1 of)',
    'li:nth-child(2n+)',
    'li:nth-child(2n+1of .even)',
    'li:nth-child()',
    'li:nth-child(1.5)',
  ];
  for (const selector of bad) {
    assert.throws(() => parseSelectorList(selector), SelectorError, selector);
  }
});

test('uppercase OF keyword stays consistent with lowercase', () => {
  const { list, items } = buildList();
  const lower = itemIndices(list, items, 'li:nth-child(2n+1 of .even)');
  let upper;
  try {
    upper = itemIndices(list, items, 'li:nth-child(2n+1 OF .even)');
  } catch (err) {
    assert.ok(err instanceof SelectorError);
    upper = null;
  }
  assert.deepEqual(lower, [0, 4]);
  if (upper !== null) assert.deepEqual(upper, [0, 4]);
});

test('hex escapes in identifiers stay equivalent across repeated calls (shared HEX_DIGIT_RE)', () => {
  const a1 = el('div', { className: 'a1' });
  const xA = el('div', { className: 'xA' });
  const xa = el('div', { className: 'xa' });
  const x1 = el('div', { className: 'x1' });
  const cases = [
    [a1, '.a\\31', true],
    [a1, '.a\\000031', true],
    [a1, '.a\\0031', true],
    [xa, '.a\\31', false],
    [x1, '.x\\31', true],
    [x1, '.x\\0031', true],
    [xA, '.x\\41', true],
    [xA, '.x\\000041', true],
    [xa, '.x\\41', false],
    [xa, '.x\\61', true],
    [xA, '.x\\61', false],
  ];
  for (let round = 0; round < 40; round++) {
    for (const [node, selector, expected] of cases) {
      assert.equal(matches(node, selector), expected, selector);
      assert.equal(matchSelectorBoolean(parseSelectorList(selector), node, null), expected, selector);
    }
  }
});

test(':has() matching is equivalent across pooled cycle-guard sets and repeated interleaved calls', () => {
  const { root, s1, s2, s3 } = buildHasTree();
  const all = collectAll(root);
  const cases = [
    ['section:has(> .a1)', [s1]],
    ['section:has(.c1)', [s1]],
    ['section:has(.b1 > .c1)', [s1]],
    ['section:has(> .a1 > .b1)', [s1]],
    ['section:has(+ .second)', [s1]],
    ['section:has(~ .third)', [s1, s2]],
    ['section:has(+ .second > .a2)', [s1]],
    ['section:has(~ .third .a3)', [s1, s2]],
    ['div:has(section:has(> .a1:has(> .b1:has(> .c1))))', [root]],
    ['section:not(:has(.c1))', [s2, s3]],
    [':is(section):has(> .a2)', [s2]],
    ['section:has(> .a1):has(> .a2)', []],
    ['section:has(> .a1):has(+ .second)', [s1]],
    ['div:has(> section + section)', [root]],
    ['section:has(~ section .c2)', [s1]],
    ['em:has(+ .missing)', []],
  ];
  for (let round = 0; round < 40; round++) {
    for (const [selector, expected] of cases) {
      const ast = parseSelectorList(selector);
      for (const node of all) {
        const want = expected.includes(node);
        assert.equal(matches(node, selector), want, `${selector} round ${round}`);
        assert.equal(matchSelectorBoolean(ast, node, null), want, `${selector} round ${round}`);
        assert.equal(matchSelectorAst(ast, node, null), want, `${selector} round ${round}`);
        assert.equal(matchSelector(ast, node, null).matched, want, `${selector} round ${round}`);
      }
    }
  }
});

test('repeated interleaved matching is deterministic (no shared regex or set state leaks)', () => {
  const { root, s1 } = buildHasTree();
  const { list, items } = buildList();
  const ops = [
    () => matches(s1, 'section:has(> .a1)'),
    () => normalizePseudoElement('::before'),
    () => matches(items[0], 'li:nth-child(2n+1)'),
    () => normalizePseudoElement('::after( x )'),
    () => matches(items[1], 'li:nth-child(2n+1 of .even)'),
    () => matchPseudoElementSelector('section::before', s1, '::before').matched,
    () => matches(root, 'div:has(section:has(.c1))'),
    () => normalizePseudoElement('::bad()'),
    () => matches(items[4], '.item:nth-child(odd of .even)'),
  ];
  const first = ops.map((fn) => fn());
  assert.equal(first[0], true);
  assert.equal(typeof first[1], 'string');
  assert.equal(first[2], true);
  assert.equal(typeof first[3], 'string');
  assert.equal(first[4], false);
  assert.equal(first[5], true);
  assert.equal(first[6], true);
  assert.equal(first[7], null);
  assert.equal(first[8], true);
  for (let round = 0; round < 200; round++) {
    for (let i = 0; i < ops.length; i++) {
      assert.deepEqual(ops[i](), first[i], `op ${i} round ${round}`);
    }
  }
});

test('hoisted selector regex constants are module-level and non-global', () => {
  const src = readFileSync(new URL('../../src/air-style/selector.mjs', import.meta.url), 'utf8');
  for (const name of ['PSEUDO_ELEMENT_RE', 'HEX_DIGIT_RE', 'OF_KEYWORD_RE', 'INTEGER_RE', 'AN_PLUS_B_RE']) {
    const m = new RegExp(`^const ${name} = /(.*)\\/([a-z]*);$`, 'm').exec(src);
    assert.ok(m, `${name} should be a module-level constant`);
    assert.ok(!m[2].includes('g'), `${name} must not be global`);
  }
});
