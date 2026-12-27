import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  matchSelector,
  matches,
  normalizePseudoElement,
  parseSelectorList,
  specificityOf,
} from '../../src/air-style/selector.mjs';
import { append, el, textNode } from './helpers.mjs';

test('M849 :is() matches complex members and takes max specificity', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { id: 'b' });
  const c = el('span');
  assert.equal(matches(a, ':is(.a, #b)'), true);
  assert.equal(matches(b, ':is(.a, #b)'), true);
  assert.equal(matches(c, ':is(.a, #b)'), false);
  assert.deepEqual(specificityOf(':is(.a, #b)'), [1, 0, 0]);
  assert.deepEqual(specificityOf('div:is(.a)'), [0, 1, 1]);
  assert.deepEqual(specificityOf(':is(div > .a)'), [0, 1, 1]);
  assert.deepEqual(specificityOf(':is(:not(.a))'), [0, 1, 0]);

  const inner = el('span');
  const outer = el('div');
  append(outer, inner);
  assert.equal(matches(inner, ':is(div span)'), true);
  assert.equal(matches(inner, ':is(div > span)'), true);
  assert.equal(matches(inner, ':is(section span)'), false);
  const res = matchSelector(parseSelectorList('span, :is(.a, #b)'), a);
  assert.equal(res.matched, true);
  assert.deepEqual(res.specificity, [1, 0, 0]);

  assert.equal(matches(a, 'div:not(:is(.a, .c))'), false);
  assert.equal(matches(b, 'div:not(:is(.a, .c))'), true);
  assert.equal(matches(a, 'div:is(:not(.a))'), false);
  assert.equal(matches(b, 'div:is(:not(.a))'), true);
});

test('M849 :where() matches like :is() but contributes zero specificity', () => {
  const a = el('div', { className: 'a' });
  const b = el('div');
  assert.equal(matches(a, ':where(.a)'), true);
  assert.equal(matches(a, ':where(.nope)'), false);
  assert.equal(matches(b, ':where(.a, div)'), true);
  assert.deepEqual(specificityOf(':where(.a, #b)'), [0, 0, 0]);
  assert.deepEqual(specificityOf('div:where(.a, #b)'), [0, 0, 1]);
  assert.deepEqual(specificityOf(':where(div > .a)'), [0, 0, 0]);
  assert.deepEqual(specificityOf(':where(.a)::before'), [0, 0, 1]);
  // :where() around a pseudo-element selector still parses (origin match).
  assert.equal(matches(a, ':where(::before)'), true);
});

test('M849 :has() relative anchors (descendant, child, next-sibling, general-sibling)', () => {
  const deep = el('div', { className: 'deep' });
  const deepSpan = el('span');
  append(deep, deepSpan);
  const shallow = el('div', { className: 'shallow' });
  append(shallow, el('span'));
  const plain = el('div', { className: 'plain' });
  assert.equal(matches(deep, 'div:has(span)'), true);
  assert.equal(matches(shallow, 'div:has(span)'), true);
  assert.equal(matches(plain, 'div:has(span)'), false);
  assert.equal(matches(deep, 'div:has(> span)'), true);

  const grandparent = el('div', { className: 'gp' });
  append(grandparent, deep);
  assert.equal(matches(grandparent, 'div:has(span)'), true);
  assert.equal(matches(grandparent, 'div:has(> span)'), false);
  assert.equal(matches(grandparent, 'div:has(> .deep)'), true);

  const wrap = el('div');
  const first = el('p', { className: 'x' });
  const mid = el('i');
  const last = el('span');
  append(wrap, first);
  append(wrap, mid);
  append(wrap, last);
  assert.equal(matches(first, ':has(+ i)'), true);
  assert.equal(matches(first, ':has(+ span)'), false);
  assert.equal(matches(first, ':has(~ span)'), true);
  assert.equal(matches(first, ':has(~ em)'), false);
  assert.equal(matches(mid, ':has(+ span)'), true);

  assert.deepEqual(specificityOf('div:has(> .x)'), [0, 1, 1]);
  assert.deepEqual(specificityOf(':has(#a, .b)'), [1, 0, 0]);
  const withX = el('div');
  append(withX, el('span', { className: 'x' }));
  assert.equal(matches(withX, 'div:has(span.x, em)'), true);
  assert.equal(matches(withX, 'div:has(em, strong)'), false);
});

test('M849 :has() multi-compound chains anchor every segment to the scope node', () => {
  // '>' anchor: terminal element may sit below the first compound.
  const gp = el('div');
  const deep = el('div', { className: 'deep' });
  const deepSpan = el('span');
  append(gp, deep);
  append(deep, deepSpan);
  assert.equal(matches(gp, 'div:has(> .deep span)'), true);
  assert.equal(matches(gp, 'div:has(> .deep > span)'), true);
  assert.equal(matches(gp, 'div:has(> .deep > em)'), false);
  assert.equal(matches(deep, 'div:has(> span)'), true);

  // ' ' anchor: chain must stay inside the scope subtree; an ancestor above
  // the scope never satisfies the first compound.
  const outerDeep = el('div', { className: 'deep' });
  const scope = el('div');
  const scopeSpan = el('span');
  append(outerDeep, scope);
  append(scope, scopeSpan);
  assert.equal(matches(scope, 'div:has(.deep span)'), false);
  const innerDeep = el('div', { className: 'deep' });
  append(scope, innerDeep);
  append(innerDeep, el('span'));
  assert.equal(matches(scope, 'div:has(.deep span)'), true);
  assert.equal(matches(scope, 'div:has(.deep > span)'), true);

  // '+' / '~' anchors: chain may descend into the sibling subtree.
  const wrap = el('div');
  const anchorEl = el('p');
  const x = el('div', { className: 'x' });
  const xSpan = el('span');
  const gap = el('i');
  const y = el('div', { className: 'y' });
  append(wrap, anchorEl);
  append(wrap, x);
  append(x, xSpan);
  append(wrap, gap);
  append(wrap, y);
  append(y, el('span'));
  assert.equal(matches(anchorEl, ':has(+ .x span)'), true);
  assert.equal(matches(anchorEl, ':has(+ .x > span)'), true);
  assert.equal(matches(anchorEl, ':has(+ .y span)'), false);
  assert.equal(matches(anchorEl, ':has(~ .y span)'), true);
  assert.equal(matches(anchorEl, ':has(~ .y > span)'), true);
  assert.equal(matches(anchorEl, ':has(~ .x > em)'), false);
});

test('M849 :nth-last-child / of-type family and :only-*/:first-of-type counting', () => {
  const parent = el('div');
  const p1 = el('p');
  const s1 = el('span');
  const p2 = el('p');
  const p3 = el('p');
  append(parent, p1);
  append(parent, s1);
  append(parent, p2);
  append(parent, p3);
  assert.equal(matches(p1, 'p:first-of-type'), true);
  assert.equal(matches(p2, 'p:first-of-type'), false);
  assert.equal(matches(p3, 'p:last-of-type'), true);
  assert.equal(matches(s1, ':only-of-type'), true);
  assert.equal(matches(p1, ':only-of-type'), false);
  assert.equal(matches(p2, 'p:nth-of-type(2)'), true);
  assert.equal(matches(p2, 'p:nth-of-type(odd)'), false);
  assert.equal(matches(p1, 'p:nth-of-type(odd)'), true);
  assert.equal(matches(p3, 'p:nth-last-of-type(1)'), true);
  assert.equal(matches(p1, 'p:nth-last-of-type(3)'), true);
  assert.equal(matches(s1, 'span:nth-of-type(1)'), true);

  const ul = el('ul');
  append(ul, textNode('t'));
  const l1 = el('li');
  const l2 = el('li');
  const l3 = el('li');
  append(ul, l1);
  append(ul, textNode('x'));
  append(ul, l2);
  append(ul, l3);
  assert.equal(matches(l1, 'li:nth-last-child(3)'), true);
  assert.equal(matches(l2, 'li:nth-last-child(2)'), true);
  assert.equal(matches(l3, 'li:nth-last-child(1)'), true);
  assert.equal(matches(l3, 'li:last-child'), true);
  assert.equal(matches(l1, 'li:only-child'), false);

  const soloWrap = el('div');
  const only = el('b');
  append(soloWrap, textNode('hi'));
  append(soloWrap, only);
  assert.equal(matches(only, ':only-child'), true);
  assert.equal(matches(only, ':first-child'), true);
  assert.equal(matches(only, ':last-child'), true);

  assert.deepEqual(specificityOf(':nth-last-child(2)'), [0, 1, 0]);
});

test('M849 :nth-*() "of S" filters siblings before counting and adds specificity', () => {
  const parent = el('div');
  const p1 = el('p', { className: 'item' });
  const s1 = el('span', { className: 'item' });
  const p2 = el('p');
  const p3 = el('p', { className: 'item' });
  append(parent, p1);
  append(parent, s1);
  append(parent, p2);
  append(parent, p3);
  assert.equal(matches(p1, ':nth-child(1 of p)'), true);
  assert.equal(matches(p1, ':nth-child(1 of .item)'), true);
  assert.equal(matches(s1, ':nth-child(1 of .item)'), false);
  assert.equal(matches(s1, ':nth-child(2 of .item)'), true);
  assert.equal(matches(p3, ':nth-child(3 of .item)'), true);
  assert.equal(matches(s1, ':nth-child(1 of p)'), false);
  assert.equal(matches(p2, ':nth-child(2 of p)'), true);
  assert.equal(matches(p2, ':nth-child(1 of p)'), false);
  assert.equal(matches(p3, ':nth-last-child(1 of p)'), true);
  assert.equal(matches(p3, ':nth-child(odd of p)'), true);
  assert.equal(matches(p2, ':nth-of-type(2 of p)'), true);
  assert.equal(matches(s1, ':nth-child(2 of .item, span)'), true);
  assert.deepEqual(specificityOf('li:nth-child(2n of .x)'), [0, 2, 1]);
  assert.deepEqual(specificityOf('li:nth-child(2n of #x)'), [1, 1, 1]);
  assert.deepEqual(specificityOf('li:nth-child(2n of div.item)'), [0, 2, 2]);
  assert.deepEqual(specificityOf('li:nth-child(2n of .x > #y)'), [1, 2, 1]);
  assert.deepEqual(specificityOf('li:nth-child(2n of .x, #y)'), [1, 1, 1]);
  assert.deepEqual(specificityOf('p:nth-of-type(2 of .x)'), [0, 2, 1]);
});

test('M849 :empty and :enabled semantics', () => {
  const emptySpan = el('span');
  const withChild = el('span');
  append(withChild, el('b'));
  const emptyText = el('span');
  append(emptyText, textNode(''));
  const withText = el('span');
  append(withText, textNode('x'));
  const ownText = el('span', { textContent: 'y' });
  assert.equal(matches(emptySpan, ':empty'), true);
  assert.equal(matches(withChild, ':empty'), false);
  assert.equal(matches(emptyText, ':empty'), true);
  assert.equal(matches(withText, ':empty'), false);
  // Helpers seed textContent on the element itself; real text children are
  // covered by withText above. A bare textContent field without child text
  // nodes still reports empty (no child text node exists to count).
  assert.equal(matches(ownText, ':empty'), true);

  const button = el('button');
  const disabledInput = el('input', { disabled: true });
  const plainInput = el('input');
  const div = el('div');
  assert.equal(matches(button, ':enabled'), true);
  assert.equal(matches(disabledInput, ':enabled'), false);
  assert.equal(matches(disabledInput, ':disabled'), true);
  assert.equal(matches(plainInput, ':enabled'), true);
  assert.equal(matches(div, ':enabled'), false);
});

test('M849 :focus-within reads the pseudo-state set like other state pseudos', () => {
  const outer = el('div', { className: 'menu' });
  const btn = el('button');
  append(outer, btn);
  assert.equal(matches(outer, '.menu:focus-within', new Set(['focus-within'])), true);
  assert.equal(matches(outer, '.menu:focus-within'), false);
  assert.equal(matches(btn, ':focus-within', new Set(['focus-within'])), true);
  assert.equal(matches(btn, '.menu:focus-within > button', new Set(['focus-within'])), true);
  assert.equal(matches(btn, '.menu:focus > button', new Set(['focus-within'])), false);
  assert.deepEqual(specificityOf('.menu:focus-within'), [0, 2, 0]);
});

test('M849 hex escapes in identifiers and attribute values decode to code points', () => {
  const node = el('div', { className: '123 a:b', id: 'a b', attributes: { 'data-x': 'a:b', title: '12' } });
  assert.equal(matches(node, '.\\31 23'), true);
  assert.equal(matches(node, '.a\\:b'), true);
  assert.equal(matches(node, '#a\\ b'), true);
  assert.equal(matches(node, '[data-x="a\\:b"]'), true);
  assert.equal(matches(node, '[data-x=a\\:b]'), true);
  assert.equal(matches(node, '[title="\\31 2"]'), true);
  const ast = parseSelectorList('.\\31 23');
  assert.equal(ast.selectors[0].parts[0].simples[0].name, '123');
  assert.throws(() => parseSelectorList('.a\\'), SelectorError);
});

test('M849 malformed functional pseudos and empty pseudo-element args throw SelectorError', () => {
  const bad = [
    ':is()',
    ':where()',
    ':is(.a,)',
    ':has()',
    ':has(>)',
    ':has(.a,)',
    ':nth-child(1 of)',
    ':nth-child(of .a)',
    ':nth-child(2n of .a of .b)',
    'div::before()',
    'div::part()',
  ];
  for (const text of bad) {
    assert.throws(() => parseSelectorList(text), SelectorError, `expected SelectorError for ${JSON.stringify(text)}`);
  }
  assert.equal(normalizePseudoElement('::before()'), null);
  assert.equal(normalizePseudoElement('::part()'), null);
  assert.equal(normalizePseudoElement(':before()'), null);
  assert.equal(normalizePseudoElement('::before( x )'), '::before(x)');
  // Uppercase pseudo-element names normalize to lower-case (existing behavior).
  assert.equal(normalizePseudoElement('::BEFORE'), '::before');
});

test('M849 attribute case flags s/I and quoted values keep earlier semantics', () => {
  const node = el('input', { attributes: { type: 'TEXT', 'data-id': 'Item-42' } });
  assert.equal(matches(node, '[type=text i]'), true);
  assert.equal(matches(node, '[type=text I]'), true);
  assert.equal(matches(node, '[type=text s]'), false);
  assert.equal(matches(node, '[type="text"i]'), true);
  assert.equal(matches(node, '[type="text" i]'), true);
  assert.equal(matches(node, '[type=text]'), false);
  assert.equal(matches(node, '[data-id^=item i]'), true);
  assert.equal(matches(node, '[data-id^=item]'), false);
});
