import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  compareSpecificity,
  getAttribute,
  isElementNode,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorAst,
  matches,
  parseSelectorList,
  specificityOf,
  specificityToString,
} from '../../src/air-style/selector.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32, STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createDocument } from '../../src/air-vnode/document.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

function commentNode(text = 'comment') {
  return {
    nodeType: 8,
    tagName: '#COMMENT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
  };
}

function domNodeStub(nodeType, tagName, opts = {}) {
  return {
    nodeType,
    tagName,
    parentNode: null,
    children: opts.children || [],
    childNodes: opts.childNodes || [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
  };
}

function attachStub(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  if (child.nodeType === 1) parent.children.push(child);
  return child;
}

const VP = { width: 1000, height: 800 };

test('M949 exact specificity tuples for real game and compound selectors', () => {
  const cases = [
    ['input[type="range"]::-webkit-slider-thumb', [0, 1, 2]],
    ['input[type="range"]::-webkit-slider-track', [0, 1, 2]],
    ['input[type=range]:focus::-webkit-slider-thumb', [0, 2, 2]],
    ['input[type="range"]', [0, 1, 1]],
    ['input[type=range]', [0, 1, 1]],
    ['.btn:not(.disabled):hover', [0, 3, 0]],
    ['.card:nth-child(2n+1) > span', [0, 2, 1]],
    ['#id .cls[attr=x]', [1, 2, 0]],
    ['#id .cls[attr="x"]', [1, 2, 0]],
    ['[type=range]', [0, 1, 0]],
    ['[aria-pressed="true"]', [0, 1, 0]],
    ['[data-dir=left]', [0, 1, 0]],
    ['button.btn[type=button][aria-pressed=true]', [0, 3, 1]],
    ['ul > li:first-child', [0, 1, 2]],
    ['ul > li:last-child', [0, 1, 2]],
    ['li:only-child', [0, 1, 1]],
    [':root', [0, 1, 0]],
    [':focus-visible', [0, 1, 0]],
    ['::before', [0, 0, 1]],
    ['::after', [0, 0, 1]],
    [':before', [0, 0, 1]],
    [':after', [0, 0, 1]],
    ['::-webkit-slider-thumb', [0, 0, 1]],
    ['*', [0, 0, 0]],
    ['* > *', [0, 0, 0]],
    ['*.cls', [0, 1, 0]],
    ['*::before', [0, 0, 1]],
  ];
  for (const [selector, expected] of cases) {
    assert.deepEqual(specificityOf(selector), expected, `specificityOf(${selector})`);
    const ast = parseSelectorList(selector);
    assert.deepEqual(ast.selectors[0].specificity, expected, `AST specificity ${selector}`);
  }
});

test('M949 vendor pseudo-element plus pseudo-class counts (0,1,1) without double element', () => {
  for (const selector of [
    '*::-webkit-scrollbar-thumb:hover',
    '::-webkit-scrollbar-thumb:hover',
  ]) {
    assert.deepEqual(specificityOf(selector), [0, 1, 1], selector);
  }
  assert.deepEqual(specificityOf('*::-webkit-scrollbar-thumb'), [0, 0, 1]);
  assert.deepEqual(specificityOf('::-webkit-slider-thumb:hover'), [0, 1, 1]);
  assert.deepEqual(specificityOf('::-webkit-slider-thumb:focus'), [0, 1, 1]);
  assert.deepEqual(specificityOf('::-webkit-slider-thumb:hover:active'), [0, 2, 1]);
  assert.deepEqual(specificityOf('input::-webkit-slider-thumb:hover'), [0, 1, 2]);
  assert.deepEqual(specificityOf('div.a::-webkit-scrollbar-thumb:focus-visible'), [0, 2, 2]);
  assert.deepEqual(specificityOf('::-webkit-scrollbar-thumb:hover, ::-webkit-slider-thumb'), [0, 1, 1]);
});

test('M949 pseudo-class after pseudo-element rejects non-user-action continuations', () => {
  const invalid = [
    'div::before.foo',
    'div::before#x',
    'div::before[href]',
    'div::before::after',
    'div::before:not(.a)',
    'div::before:first-child',
    '*::-webkit-scrollbar-thumb:hover > div',
    '*::-webkit-scrollbar-thumb:hover span',
    '::-webkit-scrollbar-thumb:hover::before',
  ];
  for (const s of invalid) {
    assert.throws(() => parseSelectorList(s), SelectorError, s);
    assert.deepEqual(specificityOf(s), [0, 0, 0], s);
  }
});

test('M949 :not() specificity adds inner max and never :not itself', () => {
  assert.deepEqual(specificityOf(':not(.high)'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':not(div)'), [0, 0, 1]);
  assert.deepEqual(specificityOf(':not(#high)'), [1, 0, 0]);
  assert.deepEqual(specificityOf(':not(*)'), [0, 0, 0]);
  assert.deepEqual(specificityOf(':not(.a.b)'), [0, 2, 0]);
  assert.deepEqual(specificityOf(':not(div.a)'), [0, 1, 1]);
  assert.deepEqual(specificityOf(':not([type=range])'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':not(:hover)'), [0, 1, 0]);
  // CSS Selectors 4: :not(selector-list) takes max specificity in the list
  assert.deepEqual(specificityOf(':not(a, .b)'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':not(.b, #a)'), [1, 0, 0]);
  assert.deepEqual(specificityOf(':not(div, span)'), [0, 0, 1]);
  assert.deepEqual(specificityOf(':not(:where(#a), .b)'), [0, 1, 0]);
  // Nested :not is allowed in Selectors 4; each inner contributes its own argument specificity
  assert.deepEqual(specificityOf(':not(:not(.a))'), [0, 1, 0]);
  assert.deepEqual(specificityOf('div:not(.a):not(#x)'), [1, 1, 1]);
  assert.deepEqual(specificityOf('div:not(.a, .b).c'), [0, 2, 1]);
  assert.deepEqual(specificityOf(':nth-child(2n of .item, #x)'), [1, 1, 0]);
});

test('M949 :nth-child specificity is (0,1,0) regardless of An+B argument', () => {
  for (const arg of ['odd', 'even', '2n+1', '2n + 1', '3', '2n', 'n', '-n+3', '+2n-1', '0', '0n+5', '100']) {
    assert.deepEqual(specificityOf(`:nth-child(${arg})`), [0, 1, 0], `:nth-child(${arg})`);
    assert.deepEqual(specificityOf(`li:nth-child(${arg})`), [0, 1, 1], `li:nth-child(${arg})`);
  }
  // Selectors 4 `of S` clause adds max specificity of S (already supported by air-style)
  assert.deepEqual(specificityOf(':nth-child(2n+1 of .item)'), [0, 2, 0]);
});

test('M949 specificity ordering: :not variants outrank single classes and lexicographic compare holds', () => {
  assert.ok(compareSpecificity(specificityOf('button:not(.high)'), specificityOf('.low')) > 0);
  assert.ok(compareSpecificity(specificityOf('.btn:not(.high)'), specificityOf('.low')) > 0);
  assert.ok(compareSpecificity(specificityOf(':not(#high)'), specificityOf('.low')) > 0);
  assert.ok(compareSpecificity(specificityOf('.btn:not(.disabled)'), specificityOf('.btn')) > 0);
  assert.ok(compareSpecificity(specificityOf('.btn:not(.a.b)'), specificityOf('.btn:not(.a)')) > 0);
  assert.ok(compareSpecificity(specificityOf('input[type=range]::-webkit-slider-thumb'), specificityOf('input[type=range]')) > 0);
  // Lexicographic, not sum: one id beats arbitrary classes/types
  assert.ok(compareSpecificity([1, 0, 0], [0, 20, 20]) > 0);
  assert.ok(compareSpecificity([0, 2, 0], [0, 1, 99]) > 0);
  assert.equal(compareSpecificity([0, 1, 1], [0, 1, 1]), 0);
  assert.equal(specificityToString(specificityOf('.card:nth-child(2n+1) > span')), '0,2,1');
});

test('M949 :not() matching negates inner selector or compound correctly', () => {
  const plain = el('button', { className: 'btn' });
  const disabledClass = el('button', { className: 'btn disabled' });
  const spanBtn = el('span', { className: 'btn' });
  const wrap = el('div', { className: 'menu' });
  append(wrap, plain); append(wrap, disabledClass); append(wrap, spanBtn);

  assert.equal(matches(plain, 'button.btn:not(.disabled)'), true);
  assert.equal(matches(disabledClass, 'button.btn:not(.disabled)'), false);
  assert.equal(matches(spanBtn, 'button.btn:not(.disabled)'), false);

  assert.equal(matches(plain, '.btn:not(.disabled)'), true);
  assert.equal(matches(disabledClass, '.btn:not(.disabled)'), false);
  assert.equal(matches(spanBtn, '.btn:not(.disabled)'), true);

  // Compound argument: negation of (.a AND .b), i.e. fails only when BOTH match
  const onlyA = el('div', { className: 'a' });
  const onlyB = el('div', { className: 'b' });
  const both = el('div', { className: 'a b' });
  const neither = el('div');
  for (const [node, expected] of [[onlyA, true], [onlyB, true], [both, false], [neither, true]]) {
    assert.equal(matches(node, ':not(.a.b)'), expected);
  }

  // Selector list inside :not(): :not(.a, .b) matches iff element matches NEITHER
  for (const [node, expected] of [[onlyA, false], [onlyB, false], [both, false], [neither, true]]) {
    assert.equal(matches(node, ':not(.a, .b)'), expected);
    assert.equal(matches(node, ':not(.a):not(.b)'), expected);
  }

  // Complex selector inside :not(): only negates elements matching the full relation
  const outer = el('section', { className: 'panel' });
  const innerItem = el('span', { className: 'item' });
  const innerDiv = el('div');
  const divItem = el('span', { className: 'item' });
  append(outer, innerItem); append(outer, innerDiv);
  append(innerDiv, divItem);
  assert.equal(matches(divItem, ':not(.panel > .item)'), true);
  assert.equal(matches(innerItem, ':not(.panel > .item)'), false);
  assert.equal(matches(divItem, ':not(.panel .item)'), false);
  assert.equal(matches(innerItem, ':not(.panel .item)'), false);

  // Nested :not double negation
  assert.equal(matches(onlyA, ':not(:not(.a))'), true);
  assert.equal(matches(onlyB, ':not(:not(.a))'), false);

  // :not with :hover via pseudoStates
  assert.equal(matches(plain, '.btn:not(:hover)'), true);
  assert.equal(matches(plain, '.btn:not(:hover)', new Set(['hover'])), false);
});

test('M949 :nth-child odd/even/An+B uses 1-based element index skipping text, whitespace and comments', () => {
  const parent = el('ul');
  const items = [];
  // Non-element nodes placed around and between elements must be ignored
  append(parent, textNode('   \n\t  '));
  append(parent, commentNode('before first'));
  for (let i = 1; i <= 7; i++) {
    const li = el('li', { className: 'row' });
    items.push(li);
    append(parent, li);
    append(parent, textNode(i % 2 === 0 ? '  ' : 'between text'));
    if (i % 3 === 0) append(parent, commentNode(`after ${i}`));
  }
  append(parent, textNode('trailing whitespace   '));
  append(parent, commentNode('after last'));

  assert.equal(parent.childNodes.length, 2 + 7 + 7 + 2 + 2); // 20 childNodes vs 7 element children

  const checkAll = (selector, expectedPositions) => {
    const expected = items.map((_, idx) => expectedPositions.includes(idx + 1));
    assert.deepEqual(items.map((n) => matches(n, selector)), expected, selector);
    assert.deepEqual(items.map((n) => matchSelectorAst(parseSelectorList(selector), n)), expected, `ast ${selector}`);
  };

  checkAll('li:nth-child(odd)', [1, 3, 5, 7]);
  checkAll('li:nth-child(even)', [2, 4, 6]);
  checkAll('li:nth-child(2n+1)', [1, 3, 5, 7]);
  checkAll('li:nth-child(2n + 1)', [1, 3, 5, 7]);
  checkAll('li:nth-child(2n)', [2, 4, 6]);
  checkAll('li:nth-child(3)', [3]);
  checkAll(':nth-child(3)', [3]);
  checkAll(':nth-child(1)', [1]);
  checkAll(':nth-child(7)', [7]);
  checkAll(':nth-child(8)', []);
  checkAll(':nth-child(0)', []);
  checkAll(':nth-child(n+3)', [3, 4, 5, 6, 7]);
  checkAll(':nth-child(-n+3)', [1, 2, 3]);
  checkAll(':nth-child(3n-1)', [2, 5]);
  checkAll(':nth-child(2n+3)', [3, 5, 7]);
  checkAll('li:nth-last-child(1)', [7]);
  checkAll('li:nth-last-child(odd)', [1, 3, 5, 7].filter((n) => (8 - n) % 2 === 1));
});

test('M949 :nth-child counts all element types while :first/:last/:only-child skip non-elements', () => {
  const parent = el('div');
  append(parent, textNode('   '));
  append(parent, commentNode('c0'));
  const s1 = el('span');
  const d1 = el('div');
  const s2 = el('span');
  append(parent, s1); append(parent, d1); append(parent, s2);
  append(parent, commentNode('c1'));
  append(parent, textNode(' \n '));

  assert.equal(matches(s1, ':nth-child(1)'), true);
  assert.equal(matches(d1, ':nth-child(2)'), true);
  assert.equal(matches(s2, ':nth-child(3)'), true);
  assert.equal(matches(s2, 'span:nth-child(2)'), false);
  assert.equal(matches(s2, 'span:nth-of-type(2)'), true);
  assert.equal(matches(d1, 'div:nth-of-type(1)'), true);
  assert.equal(matches(d1, 'div:first-of-type'), true);
  assert.equal(matches(d1, 'div:last-of-type'), true);
  assert.equal(matches(d1, ':only-of-type'), true);

  assert.equal(matches(s1, ':first-child'), true);
  assert.equal(matches(s1, ':last-child'), false);
  assert.equal(matches(s2, ':last-child'), true);
  assert.equal(matches(s2, ':first-child'), false);
  assert.equal(matches(d1, ':only-child'), false);

  // Single element child surrounded by text and comments is :only-child, :first-child and :last-child
  const soloParent = el('div');
  append(soloParent, textNode('  before  '));
  append(soloParent, commentNode('comment before'));
  const solo = el('button', { className: 'only' });
  append(soloParent, solo);
  append(soloParent, textNode(' after '));
  append(soloParent, commentNode('comment after'));
  assert.equal(matches(solo, ':only-child'), true);
  assert.equal(matches(solo, ':first-child'), true);
  assert.equal(matches(solo, ':last-child'), true);
  assert.equal(matches(solo, 'button.only:nth-child(1)'), true);
  assert.equal(matches(solo, 'button.only:nth-child(2)'), false);

  // Non-element nodes themselves never match element selectors
  for (const nonEl of [textNode('hello'), commentNode('hi'), doc([])]) {
    assert.equal(isElementNode(nonEl), false);
    assert.equal(matches(nonEl, '*'), false);
    assert.equal(matches(nonEl, ':first-child'), false);
    assert.equal(matches(nonEl, ':nth-child(1)'), false);
    assert.equal(matches(nonEl, '[type=range]'), false);
    assert.equal(matches(nonEl, ':not(.never)'), false);
  }
});

test('M949 numeric nodeType stubs with children/childNodes and real air-vnode DOM match consistently', () => {
  const parent = domNodeStub(1, 'UL', { className: 'list' });
  const t1 = domNodeStub(3, '#text', { textContent: '  ' });
  const c1 = domNodeStub(1, 'LI', { className: 'a' });
  const cm = domNodeStub(8, '#comment', { textContent: 'sep' });
  const c2 = domNodeStub(1, 'LI', { className: 'b' });
  attachStub(parent, t1);
  attachStub(parent, c1);
  attachStub(parent, cm);
  attachStub(parent, c2);
  attachStub(parent, domNodeStub(3, '#text', { textContent: '\n' }));

  assert.equal(isElementNode(parent), true);
  assert.equal(isElementNode(t1), false);
  assert.equal(isElementNode(cm), false);
  assert.equal(matches(c1, 'ul.list > li.a:first-child'), true);
  assert.equal(matches(c2, 'li.b:nth-child(2)'), true);
  assert.equal(matches(c2, 'li.b:last-child'), true);
  assert.equal(matches(c2, 'li.b:nth-child(4)'), false);

  // children-only fallback when childNodes is absent (NodeList-like or plain array)
  const stubParent = { nodeType: 1, tagName: 'UL', parentNode: null, children: [] };
  const s1 = { nodeType: 1, tagName: 'LI', parentNode: stubParent, className: 'x', attributes: {} };
  const s2 = { nodeType: 1, tagName: 'LI', parentNode: stubParent, className: 'y', attributes: {} };
  stubParent.children.push(s1, s2);
  assert.equal(matches(s1, 'li:first-child'), true);
  assert.equal(matches(s2, 'li:nth-child(2)'), true);
  assert.equal(matches(s2, 'li:last-child'), true);

  // Real virtual DOM from air-vnode
  const d = createDocument();
  const ul = d.createElement('ul');
  ul.setAttribute('class', 'menu');
  d.appendChild(ul);
  ul.appendChild(d.createTextNode('  \n '));
  const li1 = d.createElement('li');
  li1.setAttribute('data-dir', 'left');
  ul.appendChild(li1);
  ul.appendChild(d.createComment('separator'));
  const input = d.createElement('input');
  input.setAttribute('type', 'range');
  input.setAttribute('aria-pressed', 'true');
  ul.appendChild(input);
  ul.appendChild(d.createTextNode('  '));

  assert.equal(matches(li1, 'ul.menu > li[data-dir=left]:nth-child(1)'), true);
  assert.equal(matches(li1, 'li:first-child'), true);
  assert.equal(matches(li1, 'li:last-child'), false);
  assert.equal(matches(input, 'input[type="range"][aria-pressed="true"]:nth-child(2)'), true);
  assert.equal(matches(input, 'li:last-child'), false);
  assert.equal(matches(input, 'input:last-child'), true);
});

test('M949 attribute presence vs exact value, case sensitivity and compound input[type=range]', () => {
  const range = el('input', { attributes: { type: 'range', 'aria-pressed': 'true', 'data-dir': 'left', 'data-empty': '' } });
  const text = el('input', { attributes: { type: 'text', 'aria-pressed': 'false' } });
  const upperRange = el('input', { attributes: { type: 'RANGE', 'aria-pressed': 'True' } });
  const divRange = el('div', { className: 'range', attributes: { type: 'range', 'data-dir': 'left' } });
  const lowerTagStub = { nodeType: 1, tagName: 'input', parentNode: null, childNodes: [], className: '', attributes: { type: 'range' } };

  assert.equal(matches(range, 'input[type=range]'), true);
  assert.equal(matches(range, 'input[type="range"]'), true);
  assert.equal(matches(range, 'input[type=range]'), true);
  assert.equal(matches(range, 'input[type="range"]'), true);
  assert.equal(matches(lowerTagStub, 'input[type=range]'), true);
  assert.equal(matches(lowerTagStub, 'INPUT[type=range]'), true);
  assert.equal(matches(text, 'input[type=range]'), false);
  assert.equal(matches(divRange, 'input[type=range]'), false); // attr matches, tag does not
  assert.equal(matches(range, 'div[type=range]'), false); // tag does not match

  // [attr] presence includes empty string values; missing attribute never matches
  assert.equal(matches(range, '[data-empty]'), true);
  assert.equal(matches(range, '[data-empty=""]'), true);
  assert.equal(matches(range, '[data-empty=x]'), false);
  assert.equal(matches(text, '[data-empty]'), false);
  assert.equal(matches(range, '[type]'), true);
  assert.equal(matches(range, '[aria-pressed]'), true);
  assert.equal(matches(text, '[data-dir]'), false);

  // Exact value match is case-sensitive by default; `i` makes it case-insensitive, `s` explicit sensitive
  assert.equal(matches(range, '[aria-pressed="true"]'), true);
  assert.equal(matches(range, '[aria-pressed="True"]'), false);
  assert.equal(matches(upperRange, '[aria-pressed=true]'), false);
  assert.equal(matches(upperRange, '[aria-pressed=true i]'), true);
  assert.equal(matches(upperRange, '[aria-pressed=true s]'), false);
  assert.equal(matches(upperRange, '[type="range" i]'), true);
  assert.equal(matches(upperRange, 'input[type="range" i]'), true);
  assert.equal(matches(upperRange, 'input[type=range]'), false);

  // Attribute names are ASCII case-insensitive
  const upperAttrKey = el('input', { attributes: { TYPE: 'range', 'DATA-DIR': 'left' } });
  assert.equal(matches(upperAttrKey, '[type=range]'), true);
  assert.equal(matches(upperAttrKey, '[TYPE=range]'), true);
  assert.equal(matches(upperAttrKey, 'input[type=range][data-dir=left]'), true);
  assert.equal(getAttribute(upperAttrKey, 'TYPE'), 'range');

  // Exact value is whole-value, not substring
  assert.equal(matches(el('div', { attributes: { 'aria-pressed': 'truex' } }), '[aria-pressed=true]'), false);
  assert.equal(matches(el('div', { attributes: { type: 'range-horizontal' } }), '[type=range]'), false);

  // Map attributes (contract shape used by VNode) and boolean-like attribute values
  const mapAttrs = el('input', { attributes: new Map([['type', 'range'], ['data-dir', 'up'], ['disabled', '']]) });
  assert.equal(matches(mapAttrs, 'input[type=range][data-dir=up][disabled]'), true);
  assert.equal(matches(mapAttrs, 'input:disabled'), true);
  assert.equal(matches(mapAttrs, 'input:not(:disabled)'), false);

  // [attr~=word] uses ASCII whitespace tokenization
  const multi = el('div', { className: 'btn\tprimary\nactive' });
  assert.equal(matches(multi, '[class~=btn]'), true);
  assert.equal(matches(multi, '[class~=primary]'), true);
  assert.equal(matches(multi, '[class~=pri]'), false);
  assert.equal(matches(multi, '.btn.primary'), true);
});

test('M949 child, descendant and sibling combinators compose with nth-child and :not()', () => {
  const nav = el('div', { className: 'nav' });
  const other = el('div', { className: 'other' });
  const root = el('div');
  append(root, nav); append(root, other);
  const rows = [];
  for (let i = 1; i <= 5; i++) {
    append(nav, textNode(' '));
    const row = el('button', { className: i === 2 ? 'item active' : 'item' });
    row.attributes['data-idx'] = String(i);
    append(nav, row);
    rows.push(row);
  }
  const nestedBtn = el('button', { className: 'item' });
  append(rows[0], nestedBtn);

  assert.equal(matches(rows[0], '.nav > .item:first-child'), true);
  assert.equal(matches(nestedBtn, '.nav > .item'), false);
  assert.equal(matches(nestedBtn, '.nav .item'), true);
  assert.equal(matches(rows[1], '.item:nth-child(even):not(.active)'), false); // element index 2 is even and active
  assert.equal(matches(rows[2], '.item:nth-child(even):not(.active)'), false); // element index 3 is odd
  assert.equal(matches(rows[3], '.item:nth-child(even):not(.active)'), true); // element index 4 is even and not active
  assert.equal(matches(rows[0], '.item:nth-child(odd):not(.active)'), true); // element index 1 is odd, text nodes skipped
  assert.equal(matches(rows[0], '.nav > button.item:nth-child(2n+1)[data-idx="1"]'), true);
  assert.equal(matches(rows[4], '.other + .nav > .item'), false);
});

test('M949 vendor pseudo-element matching targets originating element and honors :hover state', () => {
  const rangeInput = el('input', { attributes: { type: 'range' } });
  const textInput = el('input', { attributes: { type: 'text' } });
  const scrollDiv = el('div', { className: 'panel' });
  append(scrollDiv, rangeInput); append(scrollDiv, textInput);

  const thumbAst = parseSelectorList('input[type="range"]::-webkit-slider-thumb');
  assert.deepEqual(thumbAst.selectors[0].pseudoElement, '::-webkit-slider-thumb');
  assert.deepEqual(matchPseudoElementSelector(thumbAst, rangeInput, '::-webkit-slider-thumb'), {
    matched: true, specificity: [0, 1, 2],
  });
  assert.deepEqual(matchPseudoElementSelector(thumbAst, rangeInput, '-webkit-slider-thumb'), {
    matched: true, specificity: [0, 1, 2],
  });
  assert.deepEqual(matchPseudoElementSelector(thumbAst, textInput, '::-webkit-slider-thumb'), {
    matched: false, specificity: [0, 0, 0],
  });
  assert.deepEqual(matchPseudoElementSelector(thumbAst, rangeInput, '::-webkit-slider-track'), {
    matched: false, specificity: [0, 0, 0],
  });
  // Pseudo-element rules never style the element box itself via matchSelector/matches
  assert.deepEqual(matchSelector(thumbAst, rangeInput), { matched: false, specificity: [0, 0, 0] });
  assert.equal(matches(rangeInput, 'input[type="range"]::-webkit-slider-thumb'), false);

  // *::-webkit-scrollbar-thumb:hover: origin must have :hover pseudo state
  const scrollAst = parseSelectorList('*::-webkit-scrollbar-thumb:hover');
  const noHover = matchPseudoElementSelector(scrollAst, scrollDiv, '::-webkit-scrollbar-thumb');
  assert.deepEqual(noHover, { matched: false, specificity: [0, 0, 0] });
  const hover = matchPseudoElementSelector(scrollAst, scrollDiv, '::-webkit-scrollbar-thumb', new Set(['hover']));
  assert.deepEqual(hover, { matched: true, specificity: [0, 1, 1] });
  assert.deepEqual(
    matchPseudoElementSelector(scrollAst, rangeInput, '::-webkit-scrollbar-thumb', new Map([[rangeInput, ['hover']]])),
    { matched: true, specificity: [0, 1, 1] },
  );
  assert.deepEqual(
    matchPseudoElementSelector(scrollAst, scrollDiv, '::-webkit-scrollbar-thumb:active', new Set(['hover'])),
    { matched: false, specificity: [0, 0, 0] },
  );
  assert.deepEqual(
    matchPseudoElementSelector(scrollAst, scrollDiv, '::-webkit-scrollbar-track', new Set(['hover'])),
    { matched: false, specificity: [0, 0, 0] },
  );

  // Combinator before vendor pseudo-element resolves ancestor of originating element
  const descendantThumb = parseSelectorList('.panel input::-webkit-slider-thumb');
  assert.deepEqual(matchPseudoElementSelector(descendantThumb, rangeInput, '::-webkit-slider-thumb'), {
    matched: true, specificity: [0, 1, 2],
  });

  // Mixed selector lists: element match takes max of matched element branches only
  const mixed = parseSelectorList('input[type=range], input::-webkit-slider-thumb, #other');
  assert.deepEqual(matchSelector(mixed, rangeInput), { matched: true, specificity: [0, 1, 1] });
  assert.deepEqual(matchPseudoElementSelector(mixed, rangeInput, '::-webkit-slider-thumb'), {
    matched: true, specificity: [0, 0, 2],
  });
});

test('M949 parseSelectorList throws SelectorError on syntax errors while match/specificity APIs fail closed', () => {
  const badStrings = [
    '', '   ', '\t\n', 'div >', '> div', 'div,,p', ',div', 'div,', '..a', '#', '.',
    '[', '[]', '[a', '[a=', '[a==b]', '[a="b]', ':not(', ':not()', ':not(.a,)',
    ':nth-child()', ':nth-child(abc)', ':nth-child(2n+)', ':nth-child(1 of)',
    '::', ':::before', '::before..', '*::-webkit-scrollbar-thumb:hover > div',
    'div::before.foo', 'div::after#x', 'div::after[x]', 'div::after::before',
    '\\', 'a\\', ':unknown', ':has()', ':where(', '\u0000div', 'a\u0000b',
    ':not('.repeat(5000) + '.a' + ')'.repeat(5000),
    'div > '.repeat(5000) + 'div',
    ':nth-child(' + '9'.repeat(400) + ')',
  ];
  const node = el('div', { className: 'a' });
  for (const s of badStrings) {
    assert.throws(() => parseSelectorList(s), SelectorError, `parseSelectorList must throw SelectorError for ${s.slice(0, 30)}`);
    assert.equal(matches(node, s), false, `matches(${s.slice(0, 20)})`);
    assert.equal(matchSelectorAst(s, node), false);
    assert.deepEqual(specificityOf(s), [0, 0, 0], `specificityOf(${s.slice(0, 20)})`);
    assert.deepEqual(matchSelector(s, node), { matched: false, specificity: [0, 0, 0] });
    assert.deepEqual(matchPseudoElementSelector(s, node, '::before'), { matched: false, specificity: [0, 0, 0] });
  }

  const hostileValues = [null, undefined, 0, 42, NaN, Infinity, true, false, {}, [], [1, 2, 3], () => {}, Symbol('x')];
  for (const v of hostileValues) {
    assert.equal(matches(node, v), false);
    assert.equal(matches(v, '.a'), false);
    assert.equal(matches(node, v, { toString() { throw new Error('bad'); } }), false);
    assert.deepEqual(specificityOf(v), [0, 0, 0]);
    assert.deepEqual(matchSelector(v, node), { matched: false, specificity: [0, 0, 0] });
    assert.equal(matchSelectorAst(v, node), false);
    assert.deepEqual(matchPseudoElementSelector(v, node, '::before'), { matched: false, specificity: [0, 0, 0] });
    assert.deepEqual(matchPseudoElementSelector(parseSelectorList('::before'), node, v), { matched: false, specificity: [0, 0, 0] });
  }

  // Malformed AST shapes fail closed without throwing
  const badAsts = [
    { kind: 'complex', parts: [], combinators: [] },
    { kind: 'complex', parts: [{ kind: 'compound', simples: [{ kind: 'bogus-kind' }] }], combinators: [] },
    { kind: 'list', selectors: null },
    { kind: 'list', selectors: [null, 'bad', { kind: 'complex' }] },
    { kind: 'unknown' },
    Object.create(null),
  ];
  for (const ast of badAsts) {
    assert.equal(matches(node, ast), false);
    assert.deepEqual(matchSelector(ast, node), { matched: false, specificity: [0, 0, 0] });
    assert.deepEqual(matchPseudoElementSelector(ast, node, '::before'), { matched: false, specificity: [0, 0, 0] });
  }

  // Cyclic parentNode/childNodes graphs terminate and never throw
  const n1 = el('div');
  const n2 = el('span');
  append(n1, n2);
  n1.parentNode = n2;
  n2.childNodes.push(n1);
  assert.equal(typeof matches(n2, 'div span'), 'boolean');
  assert.equal(typeof matches(n1, ':root'), 'boolean');
  assert.equal(typeof matches(n1, ':has(span)'), 'boolean');
});

test('M949 StyleResolver cascade honors :not(), :nth-child(), attribute selectors and specificity order', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.btn', declarations: { color: 'rgb(10, 20, 30)' } },
    { selector: '.low', declarations: { color: 'rgb(200, 0, 0)' } },
    { selector: 'button:not(.disabled)', declarations: { color: 'rgb(0, 150, 0)' } },
    { selector: 'ul > li:nth-child(odd)', declarations: { opacity: '0.5' } },
    { selector: 'input[type=range]', declarations: { opacity: '0.75' } },
  ]);

  const enabledBtn = el('button', { className: 'btn low' });
  const disabledBtn = el('button', { className: 'btn low disabled' });
  const ul = el('ul');
  const li1 = el('li');
  const li2 = el('li');
  append(ul, textNode('  ')); append(ul, li1); append(ul, textNode(' ')); append(ul, li2);
  const range = el('input', { attributes: { type: 'range' } });
  const root = doc([enabledBtn, disabledBtn, ul, range]);

  const res = r.resolveTree(root, { viewport: VP });
  const colorG = (n) => readStyleF32(res.styles.get(n), STYLE_U32.COLOR_G);
  const opacity = (n) => readStyleF32(res.styles.get(n), STYLE_U32.OPACITY);

  // button:not(.disabled) has specificity (0,2,1) which beats .low (0,1,0) and .btn (0,1,0)
  assert.ok(Math.abs(colorG(enabledBtn) - 150 / 255) < 1e-4, `enabled button green channel got ${colorG(enabledBtn)}`);
  // :not(.disabled) does not apply to disabled button, so .low red wins
  assert.ok(Math.abs(colorG(disabledBtn) - 0) < 1e-4, `disabled button green channel got ${colorG(disabledBtn)}`);
  assert.ok(Math.abs(opacity(li1) - 0.5) < 1e-4);
  assert.ok(Math.abs(opacity(li2) - 1) < 1e-4);
  assert.ok(Math.abs(opacity(range) - 0.75) < 1e-4);

  // Re-resolving with a fresh resolver after mutating classes honors :not() cleanly
  disabledBtn.className = 'btn low';
  assert.equal(matches(disabledBtn, 'button:not(.disabled)'), true);
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.btn', declarations: { color: 'rgb(10, 20, 30)' } },
    { selector: '.low', declarations: { color: 'rgb(200, 0, 0)' } },
    { selector: 'button:not(.disabled)', declarations: { color: 'rgb(0, 150, 0)' } },
  ]);
  const res2 = r2.resolveTree(root, { viewport: VP });
  assert.ok(Math.abs(readStyleF32(res2.styles.get(disabledBtn), STYLE_U32.COLOR_G) - 150 / 255) < 1e-4);

  // removeChild updates sibling indices for nth-child
  removeChild(ul, li1);
  assert.equal(matches(li2, 'li:nth-child(odd)'), true);
  assert.equal(matches(li2, 'li:nth-child(2)'), false);
});
