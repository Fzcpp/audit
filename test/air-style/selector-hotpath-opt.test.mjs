import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getAttribute,
  getClassName,
  getId,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorAst,
  matchSelectorBoolean,
  matches,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

function classStringHasTokenRef(raw, token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  return raw.split(/[\t\n\f\r ]+/).includes(token);
}

function buildTree() {
  const html = el('html', { id: 'root' });
  const body = el('body', { className: 'page  main\tlayout' });
  const header = el('header', { className: 'top bar', attributes: { 'data-role': 'banner' } });
  const nav = el('nav', { className: 'nav primary', attributes: { 'data-kind': 'primary-nav' } });
  const main = el('main', { className: 'content', attributes: { 'data-role': 'main' } });
  const list = el('ul', { className: 'list', attributes: { 'aria-label': 'Items List' } });
  const items = [];
  for (let i = 0; i < 6; i++) {
    const li = el('li', {
      className: i % 2 === 0 ? 'item even active' : 'item odd',
      id: `item-${i}`,
      attributes: {
        'data-index': String(i),
        'data-kind': i % 2 === 0 ? 'primary' : 'secondary',
        title: `Item ${i}`,
      },
    });
    if (i === 1) li.disabled = true;
    if (i === 2) li.attributes.checked = '';
    const span = el('span', { className: 'label inner', attributes: { 'data-role': 'label' } });
    const link = el('a', {
      className: 'link',
      attributes: { href: `#/item/${i}`, rel: 'noopener noreferrer', 'aria-label': `Item ${i} link` },
    });
    append(span, textNode(`item ${i}`));
    append(li, span);
    append(li, link);
    append(list, li);
    items.push(li);
  }
  const emptyP = el('p', { className: 'empty' });
  const button = el('button', { className: 'btn primary', attributes: { type: 'button' } });
  const input = el('input', { className: 'field', attributes: { type: 'text' } });
  input.disabled = true;
  const card = el('div', {
    className: 'card  featured\twide',
    id: 'card-1',
    attributes: { 'data-kind': 'primary', 'data-role': 'card', 'aria-label': 'Featured Card' },
  });
  const badge = el('span', { className: 'badge', attributes: { 'data-kind': 'primary' } });
  append(card, badge);
  append(nav, link0());
  function link0() {
    return el('a', { className: 'nav-link', attributes: { href: '#/home' } });
  }
  append(header, nav);
  append(main, list);
  append(main, emptyP);
  append(main, button);
  append(main, input);
  append(main, card);
  append(body, header);
  append(body, main);
  append(html, body);
  const root = doc([html]);
  return { root, html, body, header, nav, main, list, items, emptyP, button, input, card, badge };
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

function matchedIds(root, selector) {
  const ast = parseSelectorList(selector);
  return collectAll(root)
    .filter((node) => matchSelectorBoolean(ast, node, null))
    .map((node) => node.nodeId);
}

function referenceMatchedIds(root, selector) {
  const ast = parseSelectorList(selector);
  return collectAll(root)
    .filter((node) => matchSelectorAst(ast, node, null))
    .map((node) => node.nodeId);
}

test('class token cache matches naive split semantics across whitespace forms', () => {
  const nodes = [
    el('div', { className: 'a b c' }),
    el('div', { className: '  a\t b\n c  ' }),
    el('div', { className: 'a  b\fc\rd' }),
    el('div', { className: 'ab a' }),
    el('div', { className: 'a-b a_b A' }),
    el('div', { className: '' }),
    el('div', { className: 'single' }),
    el('div', { className: 'x'.repeat(64) + ' y' }),
  ];
  const tokens = ['a', 'b', 'c', 'd', 'ab', 'A', 'a-b', 'a_b', 'single', 'y', 'x'.repeat(64), 'missing'];
  for (const node of nodes) {
    for (const token of tokens) {
      const selector = `.${CSS_escape(token)}`;
      if (token !== token.replace(/[^A-Za-z0-9_-]/g, '')) continue;
      const expected = classStringHasTokenRef(node.className, token);
      assert.equal(matches(node, selector), expected, `${node.className} .${token}`);
      assert.equal(matchSelectorBoolean(parseSelectorList(selector), node, null), expected);
    }
  }
});

function CSS_escape(token) {
  return token;
}

test('class matching is stable across repeated lookups on the same className strings', () => {
  const node = el('div', { className: 'alpha beta gamma' });
  for (let i = 0; i < 5000; i++) {
    assert.equal(matches(node, '.alpha'), true);
    assert.equal(matches(node, '.gamma'), true);
    assert.equal(matches(node, '.delta'), false);
  }
});

test('attribute matching with case-insensitive flag and operators matches reference', () => {
  const node = el('div', {
    className: 'card',
    attributes: {
      'data-role': 'Button Primary',
      'data-kind': 'primary-nav',
      'aria-label': 'Featured Card',
      href: '#/item/1',
      title: 'MixedCase',
    },
  });
  const selectors = [
    '[data-role]',
    '[data-role="Button Primary"]',
    '[data-role="button primary" i]',
    '[data-role~="Button"]',
    '[data-role~="Primary"]',
    '[data-role~="Button Primary"]',
    '[data-role~="missing"]',
    '[data-kind|="primary"]',
    '[data-kind|="primary-nav"]',
    '[data-kind|="prim"]',
    '[href^="#/item"]',
    '[href$="/1"]',
    '[href*="item/1"]',
    '[title="MixedCase"]',
    '[title="mixedcase" i]',
    '[title="MIXEDCASE" i]',
    '[aria-label^="featured" i]',
    '[aria-label$="CARD" i]',
    '[aria-label*="ED CA" i]',
    '[aria-label~="Card" i]',
  ];
  for (const selector of selectors) {
    const ast = parseSelectorList(selector);
    assert.equal(matchSelectorBoolean(ast, node, null), matchSelectorAst(ast, node, null), selector);
  }
  assert.equal(matches(node, '[data-role="button primary" i]'), true);
  assert.equal(matches(node, '[data-kind|="primary"]'), true);
  assert.equal(matches(node, '[data-kind|="prim"]'), false);
  assert.equal(matches(node, '[data-role~="Button Primary"]'), false);
});

test('attribute lookup by name matches getAttribute across casing and containers', () => {
  const plain = el('div', { attributes: { 'DATA-Role': 'banner', Title: 'Mixed' } });
  assert.equal(getAttribute(plain, 'data-role'), 'banner');
  assert.equal(getAttribute(plain, 'DATA-ROLE'), 'banner');
  assert.equal(getAttribute(plain, 'title'), 'Mixed');
  const mapAttrs = new Map([['Data-Kind', 'primary'], ['aria-label', 'x']]);
  mapAttrs.has = Map.prototype.has.bind(mapAttrs);
  mapAttrs.get = Map.prototype.get.bind(mapAttrs);
  const mapNode = el('div');
  mapNode.attributes = mapAttrs;
  assert.equal(getAttribute(mapNode, 'data-kind'), 'primary');
  assert.equal(getAttribute(mapNode, 'aria-label'), 'x');
  assert.equal(getAttribute(mapNode, 'missing'), null);
  const listNode = el('div');
  listNode.attributes = [{ name: 'Data-Index', value: '7' }];
  assert.equal(getAttribute(listNode, 'data-index'), '7');
  const namedNode = el('div');
  namedNode.attributes = {
    length: 1,
    0: { name: 'Data-Role', value: 'card' },
    getNamedItem(name) {
      return name === 'data-role' ? this[0] : null;
    },
  };
  assert.equal(getAttribute(namedNode, 'data-role'), 'card');
});

test('structural pseudo-classes produce identical node sets', () => {
  const { root } = buildTree();
  const selectors = [
    'li:first-child',
    'li:last-child',
    'li:only-child',
    'li:nth-child(2n+1)',
    'li:nth-child(odd)',
    'li:nth-child(even)',
    'li:nth-last-child(2)',
    'li:first-of-type',
    'li:last-of-type',
    'li:only-of-type',
    'li:nth-of-type(2n)',
    'li:nth-last-of-type(1)',
    'li:nth-child(2n of .item)',
    'li:nth-child(1 of .item)',
    'li:nth-last-child(2 of .item)',
    'span:first-of-type',
    'a:last-of-type',
    'p:empty',
    'div:only-of-type',
    'body:first-child',
    'html:first-child',
  ];
  for (const selector of selectors) {
    assert.deepEqual(
      matchedIds(root, selector),
      referenceMatchedIds(root, selector),
      selector,
    );
  }
  const ast = parseSelectorList('li:first-child');
  const firstLi = buildTree().items[0];
  assert.equal(matchSelectorBoolean(ast, firstLi, null), true);
});

test('complex selectors with combinators and functional pseudos match identically', () => {
  const { root } = buildTree();
  const selectors = [
    '.card',
    'div.card',
    'main > ul > li.item',
    'main ul li span.label',
    'header + main',
    'header ~ main',
    'ul > li + li',
    'li ~ li',
    'li:not(.odd)',
    'li:not(.even, .odd)',
    'li:is(.even, .odd)',
    'li:where(.even)',
    'span:not([data-role="label"])',
    'a[href^="#/item/"]',
    'a[href$="/3"]',
    'a[href*="item/2"]',
    'a[rel~="noopener"]',
    'li[data-kind|="primary"]',
    'li[data-kind="PRIMARY" i]',
    'li:enabled',
    'input:disabled',
    'button:enabled',
    'li:has(> span.label)',
    'li:has(a[href="#/item/0"])',
    'main:has(.card)',
    'body :is(.card, .btn)',
    '.list > .item.active',
    '#card-1 > .badge',
    '#item-2[data-kind="primary"]',
    'html body main ul li.item.even.active',
    'li.item:not(.odd):not(:last-child)',
    'ul:has(li.odd) > li:first-child',
    'p.empty:empty',
    'a.nav-link, button.btn, input.field',
    'div.card:not(:has(span.missing))',
    'li:nth-child(2n of .item):not(.odd)',
    'span.label:is(.inner, .outer)',
    '*',
    '* > *',
    'main > *:last-child',
  ];
  for (const selector of selectors) {
    assert.deepEqual(
      matchedIds(root, selector),
      referenceMatchedIds(root, selector),
      selector,
    );
  }
});

test('matchSelector specificity and matched flags are unchanged for representative selectors', () => {
  const { root, card, items, input, button, list } = buildTree();
  const cases = [
    [card, '.card'],
    [card, 'div.card#card-1[data-kind="primary"]'],
    [card, 'main > div.card'],
    [items[0], 'li.item:first-child'],
    [items[1], 'li.item:nth-child(2)'],
    [items[2], 'li:nth-child(2n of .item)'],
    [input, 'input:disabled'],
    [button, 'button:enabled'],
    [list, 'ul:has(> li.odd)'],
    [card, '.missing, .card'],
    [card, '.missing'],
  ];
  for (const [node, selector] of cases) {
    const ast = parseSelectorList(selector);
    assert.deepEqual(matchSelector(ast, node, null), matchSelector(parseSelectorList(selector), node, null));
    assert.deepEqual(matchSelectorAst(ast, node, null), matchSelectorBoolean(ast, node, null));
  }
  assert.equal(matchSelector(parseSelectorList('.card'), card, null).matched, true);
  assert.equal(matchSelector(parseSelectorList('.missing'), card, null).matched, false);
});

test('match results are independent of cache history and pseudo-element selection is unchanged', () => {
  const { root, card } = buildTree();
  const selector = 'div.card[data-kind="primary"] > span.badge';
  const before = matchedIds(root, selector);
  const filler = [];
  for (let i = 0; i < 3000; i++) {
    const node = el('div', { className: `filler-${i} f${i % 7} common` });
    filler.push(node);
    matchSelectorBoolean(parseSelectorList('.common'), node, null);
    matchSelectorBoolean(parseSelectorList(`.f${i % 7}`), node, null);
    getAttribute(node, 'DATA-Kind');
    getClassName(node);
    getId(node);
  }
  assert.deepEqual(matchedIds(root, selector), before);
  assert.equal(filler.length, 3000);
  const ast = parseSelectorList('div.card::before');
  assert.deepEqual(matchPseudoElementSelector(ast, card, '::before', null), { matched: true, specificity: [0, 1, 2] });
  assert.equal(matchPseudoElementSelector(ast, card, '::after', null).matched, false);
});
