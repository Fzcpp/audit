import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareSpecificity,
  matchPseudoElementSelector,
  matchSelector,
  matches,
  parseSelectorList,
  specificityOf,
} from '../../src/air-style/selector.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { append, el } from './helpers.mjs';

const manyClasses = (n) => Array.from({ length: n }, (_, i) => `.c${i}`).join('');

test('M1009 :where() contributes (0,0,0), even nested under :is()/:not()', () => {
  assert.deepEqual(specificityOf(':where(#x .a div)'), [0, 0, 0]);
  assert.deepEqual(specificityOf('div:where(.a, #b) span'), [0, 0, 2]);
  assert.deepEqual(specificityOf(':where(.a):is(.b)'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':is(:where(#x))'), [0, 0, 0]);
  assert.deepEqual(specificityOf(':not(:where(#x, .y))'), [0, 0, 0]);
});

test('M1009 :is()/:not() specificity is the max complex selector in the list', () => {
  assert.deepEqual(specificityOf(':is(div, #x .a)'), [1, 1, 0]);
  assert.deepEqual(specificityOf('div:is(.a, #b)'), [1, 0, 1]);
  assert.deepEqual(specificityOf(':is(.a > .b)'), [0, 2, 0]);
  assert.deepEqual(specificityOf(':not(.a, #b)'), [1, 0, 0]);
  assert.deepEqual(specificityOf('div:not(.a, span)'), [0, 1, 1]);
  assert.deepEqual(specificityOf('div:not(.a > .b)'), [0, 2, 1]);
});

test('M1009 :is()/:not() match complex selectors in their lists', () => {
  const inner = el('span', { className: 'b' });
  const holder = el('div', { className: 'a' });
  append(holder, inner);
  assert.equal(matches(inner, ':is(.a > .b)'), true);
  assert.equal(matches(inner, ':is(.x > .b, .a > .b)'), true);
  assert.equal(matches(inner, 'div:is(.a > .b)'), false);
  assert.equal(matches(inner, ':not(.a > .b)'), false);
  assert.equal(matches(holder, ':not(.a > .b)'), true);
  assert.equal(matches(inner, ':is(section, .b)'), true);
  assert.equal(matches(inner, ':where(.a > .b)'), true);
});

test('M1009 :has() specificity is max of its relative selectors; anchors stay out of the tuple', () => {
  assert.deepEqual(specificityOf(':has(> img)'), [0, 0, 1]);
  assert.deepEqual(specificityOf('div:has(> .a, #b span)'), [1, 0, 2]);
  assert.deepEqual(specificityOf('div:has(> img, span)'), [0, 0, 2]);
  assert.deepEqual(specificityOf(':has(+ .b)'), [0, 1, 0]);
  assert.deepEqual(specificityOf(':has(~ .b .c)'), [0, 2, 0]);
});

test('M1009 :has() relative anchors match child/adjacent/general/descendant', () => {
  const a = el('div', { className: 'a' });
  const b = el('span', { className: 'b' });
  const c = el('em', { className: 'c' });
  const wrap = el('div');
  append(wrap, a); append(wrap, b); append(wrap, c);
  assert.equal(matches(a, ':has(+ .b)'), true);
  assert.equal(matches(a, ':has(+ .c)'), false);
  assert.equal(matches(a, ':has(~ .c)'), true);
  assert.equal(matches(b, ':has(+ .c)'), true);
  assert.equal(matches(c, ':has(+ .b)'), false);
  assert.equal(matches(a, ':has(> .b)'), false);

  const t = el('span', { className: 't' });
  const mid = el('div', { className: 'mid' });
  append(mid, t);
  const outer = el('section', { className: 'outer' });
  append(outer, mid);
  assert.equal(matches(outer, ':has(.mid .t)'), true);
  assert.equal(matches(outer, ':has(> .mid)'), true);
  assert.equal(matches(outer, ':has(> .t)'), false);
});

test('M1009 :nth-child(An+B of S) counts only siblings matching S', () => {
  const p1 = el('p');
  const d1 = el('div', { className: 'item' });
  const p2 = el('p', { className: 'item' });
  const d2 = el('div', { className: 'item' });
  const p3 = el('p');
  const root = el('div');
  for (const n of [p1, d1, p2, d2, p3]) append(root, n);

  // .item siblings in order are d1 (1st), p2 (2nd), d2 (3rd)
  assert.equal(matches(d1, ':nth-child(1 of .item)'), true);
  assert.equal(matches(p2, ':nth-child(2 of .item)'), true);
  assert.equal(matches(d2, ':nth-child(2 of .item)'), false);
  assert.equal(matches(d2, ':nth-child(3 of .item)'), true);
  assert.equal(matches(p1, ':nth-child(1 of .item)'), false);
  assert.equal(matches(d1, ':nth-child(odd of .item)'), true);
  assert.equal(matches(p2, ':nth-child(odd of .item)'), false);
  assert.equal(matches(p3, ':nth-child(odd of .item)'), false);
  assert.equal(matches(d2, ':nth-last-child(1 of .item)'), true);
  assert.equal(matches(p2, ':nth-last-child(1 of .item)'), false);
  // `of S` may equal the pseudo-type itself
  assert.equal(matches(p2, ':nth-child(2 of p)'), true);
  assert.equal(matches(p1, ':nth-child(2 of p)'), false);
  assert.equal(matches(p3, ':nth-child(3 of p)'), true);
  assert.deepEqual(specificityOf(':nth-child(2 of .item, #x)'), [1, 1, 0]);
  assert.deepEqual(specificityOf(':nth-child(2n+1)'), [0, 1, 0]);
});

test('M1009 :nth-of-type(An+B of S) counts only siblings matching S (Selectors 4 §9.2.1)', () => {
  const plain = el('li');
  const first = el('li', { className: 'item' });
  const second = el('li', { className: 'item' });
  const ul = el('ul');
  append(ul, plain); append(ul, first); append(ul, second);

  // Without `of`, :nth-of-type counts the whole same-tag run: first is 2nd li.
  assert.equal(matches(first, ':nth-of-type(2)'), true);
  assert.equal(matches(first, ':nth-of-type(1)'), false);
  // With `of S`, only the .item lis count and no extra tag filter applies on top.
  assert.equal(matches(first, ':nth-of-type(1 of .item)'), true);
  assert.equal(matches(first, ':nth-of-type(2 of .item)'), false);
  assert.equal(matches(second, ':nth-of-type(2 of .item)'), true);
  assert.equal(matches(plain, ':nth-of-type(1 of .item)'), false);
  assert.equal(matches(second, ':nth-of-type(even of .item)'), true);
  assert.equal(matches(second, ':nth-last-of-type(1 of .item)'), true);
  assert.deepEqual(specificityOf('p:nth-of-type(2 of .x)'), [0, 2, 1]);
  assert.deepEqual(specificityOf('p:nth-of-type(2)'), [0, 1, 1]);

  // Cross-type `of`: a later-tag .item starts the .item run at 1.
  const q1 = el('p');
  const e1 = el('em', { className: 'item' });
  const q2 = el('p', { className: 'item' });
  const host = el('div');
  append(host, q1); append(host, e1); append(host, q2);
  assert.equal(matches(e1, ':nth-of-type(1 of .item)'), true);
  assert.equal(matches(q2, ':nth-of-type(2 of .item)'), true);
  assert.equal(matches(q2, ':nth-of-type(1 of .item)'), false);
});

test('M1009 :first-of-type differs from :first-child', () => {
  const p1 = el('p');
  const d1 = el('div');
  const p2 = el('p');
  const root = el('div');
  append(root, p1); append(root, d1); append(root, p2);
  assert.equal(matches(p1, ':first-child'), true);
  assert.equal(matches(p1, ':first-of-type'), true);
  assert.equal(matches(d1, ':first-child'), false);
  assert.equal(matches(d1, ':first-of-type'), true);
  assert.equal(matches(p2, ':first-of-type'), false);
  assert.equal(matches(p2, ':last-of-type'), true);
  assert.equal(matches(d1, ':only-of-type'), true);
  assert.equal(matches(p1, ':only-of-type'), false);
});

test('M1009 [attr|=val] dash-match requires exact value or value followed by "-"', () => {
  const withLang = (v) => el('div', { attributes: { lang: v } });
  assert.equal(matches(withLang('en'), '[lang|=en]'), true);
  assert.equal(matches(withLang('en-US'), '[lang|=en]'), true);
  assert.equal(matches(withLang('en-'), '[lang|=en]'), true);
  assert.equal(matches(withLang('english'), '[lang|=en]'), false);
  assert.equal(matches(withLang('en'), '[lang|=e]'), false);
  assert.equal(matches(withLang('en-US-x'), '[lang|=en-US]'), true);
  assert.equal(matches(withLang('en-US'), '[lang|=EN]'), false);
  assert.equal(matches(withLang('en-US'), '[lang|=EN i]'), true);
  assert.equal(matches(withLang('en-US'), '[lang|="en"]'), true);
  assert.equal(matches(withLang('EN-us'), '[lang|=en s]'), false);
  assert.equal(matches(withLang('en'), '[lang|=""]'), false);
  assert.equal(matches(el('div'), '[lang|=en]'), false);
  assert.deepEqual(specificityOf('[lang|=en]'), [0, 1, 0]);
});

test('M1009 attribute `i` flag folds ASCII case only; default is case-sensitive', () => {
  const kelvin = el('div', { attributes: { 'data-k': '\u212A' } }); // folds to "k" in Unicode
  const longS = el('div', { attributes: { 'data-k': '\u017F' } }); // folds to "s" in Unicode
  const upperK = el('div', { attributes: { 'data-k': 'K' } });
  assert.equal(matches(kelvin, '[data-k=k i]'), false);
  assert.equal(matches(kelvin, '[data-k=K i]'), false);
  assert.equal(matches(longS, '[data-k=s i]'), false);
  assert.equal(matches(upperK, '[data-k=k i]'), true);
  assert.equal(matches(upperK, '[data-k=k I]'), true);
  assert.equal(matches(upperK, '[data-k=k s]'), false);
  assert.equal(matches(upperK, '[data-k=k]'), false);
  assert.equal(matches(upperK, '[data-k=K]'), true);
  assert.equal(matches(kelvin, '[data-k=\u212A]'), true);
});

test('M1009 specificity tuples compare lexicographically at any magnitude (no packed decimal overflow)', () => {
  assert.equal(compareSpecificity([1, 0, 0], [0, 120, 0]), 1);
  assert.equal(compareSpecificity([0, 120, 0], [1, 0, 0]), -1);
  assert.equal(compareSpecificity([0, 100, 0], [0, 99, 0]), 1);
  assert.equal(compareSpecificity([0, 0, 101], [0, 1, 0]), -1);
  assert.equal(compareSpecificity([0, 2, 0], [0, 1, 999]), 1);
  assert.deepEqual(specificityOf(manyClasses(120)), [0, 120, 0]);
  assert.deepEqual(specificityOf('#x'), [1, 0, 0]);
  assert.equal(compareSpecificity(specificityOf(manyClasses(120)), specificityOf('#x')), -1);
  assert.deepEqual(specificityOf('.menu-btn.battle-cta .mb-text small'), [0, 3, 1]);
});

test('M1009 legacy single-colon pseudo-elements count as (0,0,1) and are not pseudo-classes', () => {
  assert.deepEqual(specificityOf('div::before'), [0, 0, 2]);
  assert.deepEqual(specificityOf('div:before'), [0, 0, 2]);
  assert.deepEqual(specificityOf('div:first-line'), [0, 0, 2]);
  assert.deepEqual(specificityOf('div::first-line'), [0, 0, 2]);
  assert.deepEqual(specificityOf('div:hover'), [0, 1, 1]);
  assert.deepEqual(specificityOf('div:hover::before'), [0, 1, 2]);
  assert.deepEqual(specificityOf('button.card::before:hover'), [0, 2, 2]);

  const btn = el('button', { className: 'card' });
  assert.equal(matches(btn, 'button.card::before'), false);
  assert.equal(matches(btn, 'button:before'), false);
  assert.deepEqual(matchPseudoElementSelector('button.card:before', btn, '::before'), { matched: true, specificity: [0, 1, 2] });
  assert.deepEqual(matchPseudoElementSelector('button.card::before', btn, ':before'), { matched: true, specificity: [0, 1, 2] });
  assert.deepEqual(matchPseudoElementSelector('button.card::before:hover', btn, '::before'), { matched: false, specificity: [0, 0, 0] });
  assert.deepEqual(
    matchPseudoElementSelector('button.card::before:hover', btn, '::before', new Set(['hover'])),
    { matched: true, specificity: [0, 2, 2] },
  );
  assert.throws(() => parseSelectorList('button::before .x'), /must be last/);
});

test('M1009 namespace-prefixed type/universal selectors parse and match by tag', () => {
  const div = el('div', { className: 'x' });
  for (const sel of ['*|div', '|div', 'ns|div', '*|div.x', '*|.x', '|.x', 'ns|.x']) {
    assert.equal(matches(div, sel), true, sel);
  }
  for (const sel of ['*|*', '|*', 'ns|*']) {
    assert.equal(matches(div, sel), true, sel);
    assert.deepEqual(specificityOf(sel), [0, 0, 0], sel);
  }
  assert.deepEqual(specificityOf('*|div'), [0, 0, 1]);
  assert.deepEqual(specificityOf('|div'), [0, 0, 1]);
  assert.deepEqual(specificityOf('ns|div'), [0, 0, 1]);
  assert.equal(matches(div, 'div|span'), false);
  assert.equal(matches(div, 'ns|span'), false);
  assert.throws(() => parseSelectorList('ns|'));
  assert.throws(() => parseSelectorList('|'));
  assert.throws(() => parseSelectorList('*| > div'));
});

test('M1009 game-shaped selectors keep working end to end', () => {
  const small = el('small');
  const mbText = el('span', { className: 'mb-text' });
  append(mbText, small);
  const menuBtn = el('button', { className: 'menu-btn battle-cta' });
  append(menuBtn, mbText);
  assert.equal(matches(small, '.menu-btn.battle-cta .mb-text small'), true);

  const play = el('button', { attributes: { 'data-act': 'play' } });
  assert.equal(matches(play, '[data-act="play"]'), true);
  assert.equal(matches(play, '[data-act="PLAY" i]'), true);
  assert.equal(matches(play, '[data-act="PLAY"]'), false);
  assert.equal(matches(play, 'button:not(.hidden)'), true);

  const input = el('input', { checked: true });
  assert.equal(matches(input, 'input:checked'), true);
  assert.equal(matches(input, 'input:checked:not([disabled])'), true);

  const card = el('div', { className: 'card' });
  assert.equal(matches(card, '.card:hover', new Set(['hover'])), true);
  assert.equal(matches(card, '.card:hover'), false);
});

test('M1009 cascade preserves kernel tuple specificity: 120 classes still lose to one id', () => {
  // The kernel cascade compares specificity as an [a,b,c] tuple component-wise;
  // the selector must never flatten or cap the b component.
  const r = createKernelTestHarness([
    { selector: `.${Array.from({ length: 120 }, (_, i) => `c${i}`).join('.')}`, declarations: { color: 'rgb(200, 0, 0)' } },
    { selector: '#winner', declarations: { color: 'rgb(0, 0, 200)' } },
  ]);
  try {
    const classes = Array.from({ length: 120 }, (_, i) => `c${i}`).join(' ');
    const node = el('div', { className: classes, attributes: { id: 'winner' } });
    const res = r.resolveTree(node, { viewport: { width: 800, height: 600 } });
    const blue = normalizeStyle(null, null, null, { words: res.stylesV2.get(node), tables: res.sideTablesV2 }).color[2];
    assert.ok(Math.abs(blue - 200 / 255) < 1e-4, `expected id rule to win, got blue=${blue}`);
    const m = matchSelector(parseSelectorList('#winner'), node);
    assert.deepEqual(m.specificity, [1, 0, 0]);
  } finally {
    r.dispose();
  }
});
