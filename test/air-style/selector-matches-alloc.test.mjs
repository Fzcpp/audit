import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  getAttribute,
  getClassName,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorAst,
  matchSelectorBoolean,
  matches,
  parseSelectorList,
  resolvePseudoStates,
} from '../../src/air-style/selector.mjs';
import { append, el, textNode } from './helpers.mjs';

const STATE_NAMES = ['hover', 'active', 'focus', 'focus-visible', 'focus-within'];

function buildTree() {
  const root = el('ul', { id: 'list', className: 'list root', attributes: { 'data-kind': 'primary' } });
  const items = [];
  for (let i = 0; i < 6; i++) {
    const li = el('li', {
      id: `item-${i}`,
      className: i % 2 === 0 ? 'item even' : 'item odd',
      attributes: { 'data-index': String(i), 'data-kind': i % 2 === 0 ? 'Primary' : 'secondary' },
    });
    if (i === 1) li.disabled = true;
    if (i === 2) li.attributes.checked = '';
    const span = el('span', { className: 'label inner' });
    append(span, textNode(`label ${i}`));
    append(li, span);
    append(root, li);
    items.push(li);
  }
  return { root, items };
}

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

function pseudoStateShapes(node) {
  return [
    undefined,
    null,
    false,
    'hover',
    'HOVER',
    ['hover'],
    ['Hover', 'active'],
    new Set(['hover']),
    new Set(['HOVER', 'focus']),
    { hover: true, active: false },
    { HOVER: true },
    { hover: false },
    Object.assign(Object.create({ hover: true }), { active: false }),
    new Map([[node, ['hover']]]),
    new Map([[node.nodeId, 'hover']]),
    new Map([[String(node.nodeId), 'active']]),
    new WeakMap([[node, ['hover']]]),
    (n) => (n === node ? ['hover'] : []),
    { [node.nodeId]: ['hover'], hover: true },
    { [node.nodeId]: { hover: true } },
  ];
}

test('pseudo-state matching agrees with resolvePseudoStates().includes across every accepted pseudoStates shape', () => {
  const { root, items } = buildTree();
  const nodes = [root, ...items, items[0].childNodes[0]];
  for (const node of nodes) {
    for (const ps of pseudoStateShapes(node)) {
      const expected = resolvePseudoStates(ps, node);
      for (const name of STATE_NAMES) {
        assert.equal(matches(node, `:${name}`, ps), expected.includes(name), `:${name} for shape ${String(ps)}`);
      }
      const checkedExpected = getAttribute(node, 'checked') !== null
        || node.checked === true
        || expected.includes('checked');
      assert.equal(matches(node, ':checked', ps), checkedExpected);
    }
  }
});

test('inherited pseudo-state keys are ignored (own-property scan only)', () => {
  const node = el('li', { className: 'item' });
  const inherited = Object.create({ hover: true, bogus: 'not-a-boolean' });
  inherited.active = false;
  assert.equal(matches(node, ':hover', inherited), false);
  assert.equal(matches(node, ':active', inherited), false);
  assert.deepEqual(resolvePseudoStates(inherited, node), []);
  const mixed = Object.assign(Object.create({ hover: true }), { hover: true });
  assert.equal(matches(node, ':hover', mixed), true);
  assert.equal(matches(node, ':hover', Object.create({ hover: true })), false);
});

test('pseudo-state matching on plain boolean state objects never allocates an Object.keys array', () => {
  const node = el('li', { className: 'item even', attributes: { 'data-kind': 'primary' } });
  const states = { hover: true, active: false, focus: false, 'focus-visible': false };
  const ast = parseSelectorList('li.item:hover[data-kind]');
  const original = Object.keys;
  let calls = 0;
  Object.keys = function patchedKeys(...args) {
    calls += 1;
    return original.apply(this, args);
  };
  let r1;
  let r2;
  let r3;
  let r4;
  try {
    r1 = matchSelectorBoolean(ast, node, states);
    r2 = matches(node, 'li.item:hover', states);
    r3 = matches(node, '.item:focus', states);
    r4 = matchSelector(ast, node, states);
  } finally {
    Object.keys = original;
  }
  assert.equal(calls, 0);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(r3, false);
  assert.equal(r4.matched, true);
  assert.deepEqual(r4.specificity, [0, 3, 1]);
});

test('matches / matchSelector / matchSelectorAst / matchSelectorBoolean agree for every node and selector', () => {
  const { root, items } = buildTree();
  const nodes = collectAll(root);
  const selectors = [
    'li',
    '.item',
    'li.item.even',
    '#item-3',
    'ul > li',
    'ul li span.label',
    'li + li',
    'li ~ li',
    'li:nth-child(2n+1)',
    'li:first-child',
    'li:last-child',
    'li:only-child',
    'li:first-of-type',
    'li:empty',
    'ul:root',
    '[data-kind]',
    '[data-kind="Primary" i]',
    '[data-index^="1"]',
    '[data-index$="2"]',
    '[data-index*="4"]',
    '[data-kind|="primary"]',
    '[data-kind~="primary"]',
    'li:not(.odd)',
    'li:is(.even, #item-3)',
    'li:where(.odd)',
    'li:has(> span.label)',
    'li:has(+ li.odd)',
    'li:has(~ li.odd span.label)',
    'button:disabled',
    'li:checked',
    'li:hover',
    'li.item:hover[data-kind]',
    'li::before',
    'li.item::after',
    '*',
  ];
  for (const selector of selectors) {
    const ast = parseSelectorList(selector);
    const single = ast.selectors[0];
    for (const node of nodes) {
      const viaString = matches(node, selector);
      assert.equal(matchSelectorBoolean(ast, node), viaString, selector);
      assert.equal(matchSelectorAst(ast, node), viaString, selector);
      const viaSelector = matchSelector(ast, node);
      assert.equal(viaSelector.matched, viaString, selector);
      if (viaString && !single.pseudoElement) {
        assert.deepEqual(viaSelector.specificity, ast.specificity, selector);
      } else if (!viaString) {
        assert.deepEqual(viaSelector.specificity, [0, 0, 0], selector);
      }
      // Single-complex AST (what a caller holding one parsed complex passes)
      // must behave identically to the list wrapper.
      assert.deepEqual(matchSelector(single, node), viaSelector, selector);
      assert.equal(matchSelectorBoolean(single, node), viaString, selector);
      if (single.kind === 'compound') {
        assert.deepEqual(matchSelector(single, node), viaSelector, selector);
        assert.equal(matchSelectorBoolean(single, node), viaString, selector);
        assert.equal(matchPseudoElementSelector(single, node, '::before').matched, false, selector);
      }
    }
  }
});

test('matchPseudoElementSelector agrees across list and single-complex ASTs and accepts both spellings', () => {
  const { root, items } = buildTree();
  const nodes = collectAll(root);
  for (const selector of ['li.item::before', 'li::after', 'li.item::before, li.odd', 'ul > li:first-child::marker']) {
    const ast = parseSelectorList(selector);
    const single = ast.selectors[0];
    for (const node of nodes) {
      for (const spelling of ['::before', 'before', ':BEFORE']) {
        const fromList = matchPseudoElementSelector(ast, node, spelling);
        const fromSingle = matchPseudoElementSelector(single, node, spelling);
        assert.deepEqual(fromSingle, fromList, `${selector} ${spelling}`);
      }
      const wanted = single.pseudoElement;
      if (wanted) {
        const res = matchPseudoElementSelector(single, node, wanted);
        assert.deepEqual(res, matchPseudoElementSelector(ast, node, wanted));
      }
    }
  }
  // A lone compound AST never carries a pseudo-element match through the
  // list wrapper either (old toComplexList wrapped it without pseudoElement).
  const compound = parseSelectorList('li.item').selectors[0].parts[0];
  assert.equal(matchPseudoElementSelector(compound, items[0], '::before').matched, false);
});

test('returned specificity arrays are fresh per matched call (no shared mutable internal state)', () => {
  const { items } = buildTree();
  const ast = parseSelectorList('li.item.even, ul > li');
  const first = matchSelector(ast, items[0]);
  assert.equal(first.matched, true);
  assert.deepEqual(first.specificity, [0, 2, 1]);
  first.specificity[0] = 99;
  first.specificity[1] = 99;
  const second = matchSelector(ast, items[0]);
  assert.equal(second.matched, true);
  assert.deepEqual(second.specificity, [0, 2, 1]);
  assert.notEqual(first.specificity, second.specificity);
  const third = matchSelector(ast.selectors[0], items[0]);
  assert.deepEqual(third.specificity, [0, 2, 1]);
  assert.notEqual(second.specificity, third.specificity);
  // Unmatched results keep the shared frozen zero triple.
  const none = matchSelector(ast, el('div', { className: 'other' }));
  assert.equal(none.matched, false);
  assert.deepEqual(none.specificity, [0, 0, 0]);
  assert.equal(Object.isFrozen(none.specificity), true);
});

test('specificity selection picks the highest matching complex regardless of order', () => {
  const { items } = buildTree();
  const node = items[0]; // li#item-0.item.even inside ul#list.list.root
  assert.deepEqual(matchSelector(parseSelectorList('li, li.item, li.item.even, #item-0'), node).specificity, [1, 0, 0]);
  assert.deepEqual(matchSelector(parseSelectorList('#item-0, li.item.even, li.item, li'), node).specificity, [1, 0, 0]);
  assert.deepEqual(matchSelector(parseSelectorList('li.item.even, #nope'), node).specificity, [0, 2, 1]);
  assert.deepEqual(matchSelector(parseSelectorList('li, #nope'), node).specificity, [0, 0, 1]);
  // Compound single AST keeps the compound's own specificity.
  const compound = parseSelectorList('li.item.even').selectors[0].parts[0];
  assert.deepEqual(matchSelector(compound, node), { matched: true, specificity: [0, 2, 1] });
});

test('getAttribute lower-case fast path agrees with toLowerCase for ASCII and non-ASCII names', () => {
  const node = el('div', {
    attributes: { 'data-k': 'Value', 'data-ä': 'umlaut', 'x-y': '1' },
  });
  for (const name of ['data-k', 'DATA-K', 'Data-K', new String('DATA-K'), 'data-ä', 'DATA-Ä', 'Data-Ä', 'X-Y', 'x-y']) {
    assert.equal(getAttribute(node, name), getAttribute(node, String(name).toLowerCase()));
  }
  assert.equal(getAttribute(node, 'DATA-K'), 'Value');
  assert.equal(getAttribute(node, 'DATA-Ä'), 'umlaut');
  assert.equal(getAttribute(node, 'MISSING'), null);
  assert.equal(getAttribute(node, 'MİSSING'), null);
  const plain = el('div', { className: 'Btn Primary' });
  assert.equal(getAttribute(plain, 'CLASS'), 'Btn Primary');
  assert.equal(getAttribute(plain, 'class'), 'Btn Primary');
});

test('attribute selectors match case-insensitively with non-ASCII values preserved', () => {
  const node = el('div', { attributes: { 'data-label': 'ÉCOLE Kelvin', 'data-k': 'Primary' } });
  assert.equal(matches(node, '[data-label="ÉCOLE Kelvin"]'), true);
  assert.equal(matches(node, '[data-label="école kelvin" i]'), false); // ASCII-only folding: É stays distinct
  assert.equal(matches(node, '[data-label="ÉCOLE kelvin" i]'), true);
  assert.equal(matches(node, '[data-k="primary" i]'), true);
  assert.equal(matches(node, '[data-k="PRIMARY" i]'), true);
  assert.equal(matches(node, '[data-k="primary"]'), false);
});

test('classList-only nodes enumerate tokens without changing getClassName/matches results', () => {
  const shapes = [
    { forEach(cb) { ['alpha', 'beta'].forEach((t) => cb(t)); } },
    { values() { const arr = ['alpha', 'beta']; let i = 0; return { next: () => (i < arr.length ? { done: false, value: arr[i++] } : { done: true }) }; } },
    { [Symbol.iterator]() { return ['alpha', 'beta'][Symbol.iterator](); } },
    { length: 2, 0: 'alpha', 1: 'beta' },
    { length: 2, item(i) { return ['alpha', 'beta'][i] ?? null; } },
  ];
  for (const classList of shapes) {
    const node = { nodeId: 900, nodeType: 1, tagName: 'DIV', className: '', classList, attributes: {}, childNodes: [] };
    assert.equal(getClassName(node), 'alpha beta');
    assert.equal(matches(node, '.alpha'), true);
    assert.equal(matches(node, '.beta'), true);
    assert.equal(matches(node, '.gamma'), false);
    assert.equal(matches(node, 'div.alpha.beta'), true);
  }
  const empty = { nodeId: 901, nodeType: 1, tagName: 'DIV', className: '', classList: { forEach() {} }, attributes: {}, childNodes: [] };
  assert.equal(getClassName(empty), '');
  assert.equal(matches(empty, '.alpha'), false);
  const containsOnly = { nodeId: 902, nodeType: 1, tagName: 'DIV', className: '', classList: { contains: (t) => t === 'only' }, attributes: {}, childNodes: [] };
  assert.equal(matches(containsOnly, '.only'), true);
  assert.equal(matches(containsOnly, '.other'), false);
});

test(':has() sibling and descendant anchors select the same candidate sets', () => {
  const { items } = buildTree();
  const idsOf = (selector) => items.filter((li) => matches(li, selector)).map((li) => li.id);
  assert.deepEqual(idsOf('li:has(+ li.odd)'), ['item-0', 'item-2', 'item-4']);
  assert.deepEqual(idsOf('li:has(~ li.odd span.label)'), ['item-0', 'item-1', 'item-2', 'item-3', 'item-4']);
  assert.deepEqual(idsOf('li:has(> span.label)'), ['item-0', 'item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
  assert.deepEqual(idsOf('li:has(span.inner)'), ['item-0', 'item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
  assert.deepEqual(idsOf('li:has(+ li#item-5)'), ['item-4']);
  for (const selector of ['li:has(+ li.odd)', 'li:has(~ li.odd span.label)', 'li:has(> span.label)']) {
    const ast = parseSelectorList(selector);
    for (const li of items) {
      assert.equal(matchSelectorBoolean(ast, li), matches(li, selector), selector);
      assert.equal(matchSelectorAst(ast, li), matches(li, selector), selector);
    }
  }
});

test('malformed selector text and hostile shapes throw typed errors; non-selector AST shapes stay non-matching', () => {
  const node = el('li', { className: 'item' });
  const nonMatchingShapes = [
    null,
    undefined,
    42,
    { kind: 'list', selectors: 'nope' },
    { kind: 'list', selectors: [null, 5, { kind: 'complex', parts: 'x' }] },
    { kind: 'complex', parts: [null], combinators: [] },
    { kind: 'other' },
  ];
  for (const ast of nonMatchingShapes) {
    const res = matchSelector(ast, node);
    assert.equal(res.matched, false);
    assert.deepEqual(res.specificity, [0, 0, 0]);
    assert.equal(matchSelectorBoolean(ast, node), false);
    assert.equal(matchSelectorAst(ast, node), false);
    assert.equal(matchPseudoElementSelector(ast, node, '::before').matched, false);
  }
  const invalidTextChecks = [
    (s) => matchSelector(s, node),
    (s) => matchSelectorBoolean(s, node),
    (s) => matchSelectorAst(s, node),
    (s) => matchPseudoElementSelector(s, node, '::before'),
  ];
  for (const check of invalidTextChecks) {
    assert.throws(
      () => check('not-a-valid['),
      (err) => err instanceof SelectorError && err.code === 'SELECTOR_INVALID' && err.selector === 'not-a-valid[',
    );
  }
  const compoundNoSimples = { kind: 'compound', simples: [], specificity: [0, 0, 0] };
  assert.equal(matchSelectorBoolean(compoundNoSimples, node), true);
  assert.deepEqual(matchSelector(compoundNoSimples, node), { matched: true, specificity: [0, 0, 0] });
  const boom = new Error('boom');
  const throwing = { kind: 'list', get selectors() { throw boom; } };
  for (const check of invalidTextChecks) {
    assert.throws(
      () => check(throwing),
      (err) => err instanceof SelectorError && err.code === 'SELECTOR_HOST_FAULT' && err.cause === boom,
    );
  }
});
