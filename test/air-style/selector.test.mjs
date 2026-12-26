import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  compareSpecificity,
  getAttribute,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorAst,
  matches,
  normalizePseudoElement,
  parseSelectorList,
  resolvePseudoStates,
  specificityOf,
  specificityToString,
} from '../../src/air-style/selector.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

test('parseSelectorList parses type/universal/id/class/attribute/combinator AST', () => {
  const ast = parseSelectorList('div#app.card[data-x="1" i] > span, *[hidden] + p');
  assert.equal(ast.kind, 'list');
  assert.equal(ast.selectors.length, 2);
  const first = ast.selectors[0];
  assert.equal(first.kind, 'complex');
  assert.equal(first.parts.length, 2);
  assert.deepEqual(first.combinators, ['>']);
  assert.deepEqual(first.parts[0].simples.map((s) => s.kind), ['type', 'id', 'class', 'attr']);
  assert.deepEqual(first.parts[0].simples[0], { kind: 'type', name: 'DIV', specificity: [0, 0, 1] });
  assert.deepEqual(first.parts[0].simples[1], { kind: 'id', name: 'app', specificity: [1, 0, 0] });
  assert.deepEqual(first.parts[0].simples[2], { kind: 'class', name: 'card', specificity: [0, 1, 0] });
  assert.deepEqual(first.parts[0].simples[3], {
    kind: 'attr', name: 'data-x', op: '=', value: '1', caseInsensitive: true, specificity: [0, 1, 0],
  });
  const second = ast.selectors[1];
  assert.deepEqual(second.combinators, ['+']);
  assert.equal(second.parts[0].simples[0].kind, 'universal');
  assert.equal(second.parts[0].simples[1].op, null);
});

test('parseSelectorList parses all attribute operators and case flag', () => {
  const ast = parseSelectorList('[a][b=v][c~=w][d^=x][e$=y][f*=z][g=Q s]');
  const sims = ast.selectors[0].parts[0].simples;
  assert.deepEqual(sims.map((s) => s.op), [null, '=', '~=', '^=', '$=', '*=', '=']);
  assert.equal(sims[1].caseInsensitive, false);
  assert.equal(sims[6].caseInsensitive, false);
  assert.equal(sims[6].value, 'Q');
  const ci = parseSelectorList('[g=Q I]').selectors[0].parts[0].simples[0];
  assert.equal(ci.caseInsensitive, true);
});

test('specificity is computed per complex selector and list max', () => {
  assert.deepEqual(specificityOf('div'), [0, 0, 1]);
  assert.deepEqual(specificityOf('*'), [0, 0, 0]);
  assert.deepEqual(specificityOf('.a.b[data-x]:hover'), [0, 4, 0]);
  assert.deepEqual(specificityOf('#id .a div'), [1, 1, 1]);
  assert.deepEqual(specificityOf('div, .a.b, #x'), [1, 0, 0]);
  assert.deepEqual(specificityOf(':nth-child(2n+1)'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':not(.a, #b)'), [1, 0, 0]);
  assert.deepEqual(specificityOf('div:not(.a):first-child'), [0, 2, 1]);
  assert.equal(specificityToString([1, 2, 3]), '1,2,3');
});

test('compareSpecificity orders id > class/attr/pseudo > type', () => {
  assert.equal(compareSpecificity([0, 1, 0], [0, 0, 9]), 1);
  assert.equal(compareSpecificity([1, 0, 0], [0, 99, 99]), 1);
  assert.equal(compareSpecificity([0, 2, 1], [0, 2, 1]), 0);
  assert.equal(compareSpecificity([0, 2, 1], [0, 2, 2]), -1);
  assert.equal(compareSpecificity([0, 1, 0], [0, 1, 0]), 0);
});

test('matchSelector reports matched specificity of the matching list member', () => {
  const node = el('div', { className: 'a', attributes: { id: 'main' } });
  const ast = parseSelectorList('span, .a, #main');
  const res = matchSelector(ast, node);
  assert.equal(res.matched, true);
  assert.deepEqual(res.specificity, [1, 0, 0]);
  const ast2 = parseSelectorList('span, .a');
  assert.deepEqual(matchSelector(ast2, node).specificity, [0, 1, 0]);
});

test('type, universal, id, class matching is case-sensible per CSS', () => {
  const node = el('div', { className: 'Card active', id: 'Main' });
  assert.equal(matches(node, 'div'), true);
  assert.equal(matches(node, 'DIV'), true);
  assert.equal(matches(node, 'span'), false);
  assert.equal(matches(node, '*'), true);
  assert.equal(matches(node, '#Main'), true);
  assert.equal(matches(node, '#main'), false);
  assert.equal(matches(node, '.Card'), true);
  assert.equal(matches(node, '.card'), false);
  assert.equal(matches(node, '.Card.active'), true);
});

test('attribute operators match exact, word, prefix, suffix, substring and i flag', () => {
  const node = el('input', { attributes: { type: 'Text', 'data-tags': 'alpha beta gamma', 'data-id': 'item-42' } });
  assert.equal(matches(node, '[type]'), true);
  assert.equal(matches(node, '[missing]'), false);
  assert.equal(matches(node, '[type=Text]'), true);
  assert.equal(matches(node, '[type=text]'), false);
  assert.equal(matches(node, '[type=text i]'), true);
  assert.equal(matches(node, '[data-tags~=beta]'), true);
  assert.equal(matches(node, '[data-tags~=bet]'), false);
  assert.equal(matches(node, '[data-id^=item]'), true);
  assert.equal(matches(node, '[data-id$=42]'), true);
  assert.equal(matches(node, '[data-id*=m-4]'), true);
  assert.equal(matches(node, '[data-id^=""]'), false);
});

test('attributes Map form is supported and class attribute can select', () => {
  const attrs = new Map([['data-role', 'button'], ['aria-label', 'Close Dialog']]);
  const node = el('button', { className: 'btn primary', attributes: attrs });
  assert.equal(matches(node, '[data-role=button]'), true);
  assert.equal(matches(node, '[aria-label*="dialog" i]'), true);
  assert.equal(matches(node, '[class~=primary]'), true);
  assert.equal(getAttribute(node, 'class'), 'btn primary');
});

test('combinators: descendant, child, adjacent sibling, general sibling', () => {
  const h1 = el('h1', { className: 'title' });
  const p1 = el('p', { className: 'lead' });
  const p2 = el('p', { className: 'body' });
  const span = el('span', { className: 'note' });
  const div = el('div', { className: 'wrap' });
  append(div, p2);
  append(p2, span);
  const section = el('section', { className: 'root' });
  append(section, h1);
  append(section, p1);
  append(section, div);

  assert.equal(matches(h1, 'section h1'), true);
  assert.equal(matches(h1, 'section > h1'), true);
  assert.equal(matches(h1, 'section > section h1'), false);
  assert.equal(matches(p1, 'h1 + p'), true);
  assert.equal(matches(p2, 'h1 + p'), false);
  assert.equal(matches(p1, 'h1 ~ p'), true);
  assert.equal(matches(p2, 'h1 ~ p'), false);
  assert.equal(matches(span, 'section .wrap span'), true);
  assert.equal(matches(span, 'section > span'), false);
  assert.equal(matches(span, 'div > p > span'), true);
  assert.equal(matches(h1, 'div h1'), false);
});

test('pseudo-class states via global Set and per-node Map', () => {
  const a = el('button', { className: 'btn' });
  const b = el('button', { className: 'btn' });
  assert.equal(matches(a, '.btn:hover'), false);
  assert.equal(matches(a, '.btn:hover', new Set(['hover'])), true);
  assert.equal(matches(a, '.btn:focus-visible', ['focus-visible']), true);
  const map = new Map([[a, new Set(['active'])], [b, ['focus']]]);
  assert.equal(matches(a, '.btn:active', map), true);
  assert.equal(matches(a, '.btn:hover', map), false);
  assert.equal(matches(b, '.btn:focus', map), true);
  assert.equal(matches(b, '.btn:active', map), false);
  assert.equal(matches(a, '.btn:hover', { hover: true }), true);
  assert.equal(matches(a, '.btn:hover', { hover: false }), false);
  assert.equal(matches(a, '.btn:hover', () => ['hover']), true);
  assert.deepEqual(resolvePseudoStates({ hover: true, focus: false }, a), ['hover']);
});

test('pseudo-state on ancestor works through combinators with per-node Map', () => {
  const parent = el('div', { className: 'menu' });
  const item = el('span', { className: 'item' });
  append(parent, item);
  const states = new Map([[parent, new Set(['hover'])]]);
  assert.equal(matches(item, '.menu:hover > .item', states), true);
  assert.equal(matches(item, '.menu:focus > .item', states), false);
  assert.equal(matches(item, '.menu:hover .item .x', states), false);
});

test(':disabled and :checked match attributes or node properties', () => {
  const byAttr = el('input', { attributes: { disabled: '', checked: '' } });
  const byProp = el('input', { disabled: true, checked: true });
  const plain = el('input');
  assert.equal(matches(byAttr, 'input:disabled'), true);
  assert.equal(matches(byAttr, 'input:checked'), true);
  assert.equal(matches(byProp, 'input:disabled'), true);
  assert.equal(matches(byProp, 'input:checked'), true);
  assert.equal(matches(plain, 'input:disabled'), false);
  assert.equal(matches(plain, 'input:checked'), false);
});

test(':first-child/:last-child ignore non-element siblings', () => {
  const parent = el('ul');
  append(parent, textNode('hello'));
  const a = el('li', { className: 'a' });
  const b = el('li', { className: 'b' });
  append(parent, a);
  append(parent, b);
  append(parent, textNode('world'));
  assert.equal(matches(a, 'li:first-child'), true);
  assert.equal(matches(a, 'li:last-child'), false);
  assert.equal(matches(b, 'li:last-child'), true);
  assert.equal(matches(b, 'li:first-child'), false);
  assert.equal(matches(a, 'ul > li:first-child'), true);
});

test(':nth-child An+B forms', () => {
  const parent = el('ul');
  const items = [];
  for (let i = 0; i < 5; i++) {
    const li = el('li');
    items.push(li);
    append(parent, li);
  }
  const odd = items.map((n) => matches(n, 'li:nth-child(odd)'));
  assert.deepEqual(odd, [true, false, true, false, true]);
  assert.deepEqual(items.map((n) => matches(n, 'li:nth-child(2n + 1)')), odd);
  assert.deepEqual(items.map((n) => matches(n, 'li:nth-child(even)')), [false, true, false, true, false]);
  assert.deepEqual(items.map((n) => matches(n, 'li:nth-child(3)')), [false, false, true, false, false]);
  assert.deepEqual(items.map((n) => matches(n, 'li:nth-child(-n+3)')), [true, true, true, false, false]);
  assert.deepEqual(items.map((n) => matches(n, 'li:nth-child(n+3)')), [false, false, true, true, true]);
  assert.equal(matches(items[2], 'li:nth-child(2n)'), false);
});

test(':not(simple list) and its specificity', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div');
  assert.equal(matches(a, 'div:not(.a)'), false);
  assert.equal(matches(b, 'div:not(.a)'), true);
  assert.equal(matches(c, 'div:not(.a, .b)'), true);
  assert.equal(matches(b, 'div:not(.a, .b)'), false);
  assert.equal(matches(a, ':not(span):not(#x)'), true);
  const ast = parseSelectorList('div:not(.a):not(#x)');
  assert.deepEqual(ast.specificity, [1, 1, 1]);
});

test('parse errors throw SelectorError', () => {
  const bad = ['', '   ', 'div >', '> div', 'div,,span', 'div..a', ':unknown', '::', 'div::before > span', 'div::after.foo', ':before()', '[a', '[a=]', '[a==b]', ':nth-child(2x)', ':nth-child()', ':not()', 'div ~ ~ p', 'div +', 'a:not(.b'];
  for (const text of bad) {
    assert.throws(() => parseSelectorList(text), SelectorError, `expected SelectorError for ${JSON.stringify(text)}`);
  }
});

test('pseudo-element selectors parse without throwing and keep sibling selectors', () => {
  const ast = parseSelectorList('*, *::before, *::after');
  assert.equal(ast.selectors.length, 3);
  assert.equal(ast.selectors[0].pseudoElement, null);
  assert.equal(ast.selectors[0].parts[0].simples[0].kind, 'universal');
  assert.equal(ast.selectors[1].pseudoElement, '::before');
  assert.equal(ast.selectors[2].pseudoElement, '::after');
  assert.deepEqual(ast.selectors[1].specificity, [0, 0, 1]);
  assert.equal(ast.selectors[1].parts[0].simples.length, 1);

  const legacy = parseSelectorList('p:before, p:after, div::placeholder, span::part(label)');
  assert.deepEqual(
    legacy.selectors.map((s) => s.pseudoElement),
    ['::before', '::after', '::placeholder', '::part(label)'],
  );
  const vendor = parseSelectorList('input::-webkit-input-placeholder, input::-moz-placeholder');
  assert.deepEqual(vendor.selectors.map((s) => s.pseudoElement), ['::-webkit-input-placeholder', '::-moz-placeholder']);
  assert.deepEqual(specificityOf('div::before'), [0, 0, 2]);
  assert.deepEqual(specificityOf(':hover::after'), [0, 1, 1]);
  assert.deepEqual(specificityOf('p::before, p'), [0, 0, 2]);
  assert.equal(normalizePseudoElement('BEFORE'), '::before');
  assert.equal(normalizePseudoElement(':after'), '::after');
  assert.equal(normalizePseudoElement('::part( label )'), '::part(label)');
  assert.equal(normalizePseudoElement('::'), null);
  assert.equal(normalizePseudoElement(''), null);
});

test('element matching ignores pseudo-element selectors while pseudo matching targets origin', () => {
  const node = el('div', { className: 'card' });
  const list = parseSelectorList('*, *::before, *::after');
  const elementMatch = matchSelector(list, node);
  assert.equal(elementMatch.matched, true);
  assert.deepEqual(elementMatch.specificity, [0, 0, 0]);
  assert.equal(matches(node, '::before'), false);
  assert.equal(matches(node, 'div::after'), false);
  assert.equal(matches(node, 'div, div::before'), true);

  const before = matchPseudoElementSelector(list, node, '::before');
  assert.equal(before.matched, true);
  assert.deepEqual(before.specificity, [0, 0, 1]);
  assert.equal(matchPseudoElementSelector(list, node, ':after').matched, true);
  assert.equal(matchPseudoElementSelector(list, node, '::placeholder').matched, false);

  const rule = parseSelectorList('p::before, .card:before');
  assert.equal(matchPseudoElementSelector(rule, node, '::before').matched, true);
  assert.deepEqual(matchPseudoElementSelector(rule, node, '::before').specificity, [0, 1, 1]);
  assert.equal(matchPseudoElementSelector(rule, node, '::after').matched, false);
  assert.equal(matchPseudoElementSelector(rule, node, '::bogus(').matched, false);
});

test(':root matches the top-level element only', () => {
  const html = el('html');
  const body = el('body');
  const section = el('section');
  append(html, body);
  append(body, section);
  const root = doc([html]);
  assert.equal(matches(html, ':root'), true);
  assert.equal(matches(body, ':root'), false);
  assert.equal(matches(section, ':root'), false);
  assert.equal(matches(html, ':root > body'), false);
  assert.equal(matches(html, 'html:root'), true);
  assert.equal(matches(body, 'html :root'), false);
  assert.equal(matches(el('div'), ':root'), true);
  const standalone = el('main');
  append(root, standalone);
  assert.equal(matches(standalone, ':root'), false);
  assert.equal(parseSelectorList(':root').selectors[0].specificity[0], 0);
  assert.equal(parseSelectorList(':root').selectors[0].specificity[1], 1);
});

test('matches accepts string or AST and selector lists are OR', () => {
  const node = el('span', { className: 'tag' });
  const ast = parseSelectorList('div, span, .tag');
  assert.equal(matches(node, ast), true);
  assert.equal(matchSelectorAst(ast, node), true);
  assert.equal(matches(node, 'p, a'), false);
  assert.equal(matches(el('a'), 'p, a'), true);
});
