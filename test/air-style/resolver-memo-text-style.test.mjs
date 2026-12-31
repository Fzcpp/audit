import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { append, el, textNode } from './helpers.mjs';

function styleWords(rec) {
  return rec ? Array.from(rec) : null;
}

function freshRec(rules, node, options) {
  return new StyleResolver().setRules(rules).resolveNode(node, options);
}

function assertEqualsFresh(memo, rules, node, vp, label) {
  const memoRec = memo.resolveNode(node, { viewport: vp });
  assert.deepEqual(styleWords(memoRec), styleWords(freshRec(rules, node, { viewport: vp })), label);
  return memoRec;
}

function f32At(rec, word) {
  return new Float32Array(rec.buffer, rec.byteOffset, rec.length)[word];
}
function bgR(rec) {
  return Math.round(f32At(rec, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R) * 255);
}
function ml(rec) {
  return decodeStyleRecordV2Fields(rec).lengths.marginLeft.value;
}

// --- Round-2 P1 case 1 (:empty text-child content) -------------------------

test('M948 r2 P1-1: :empty text-child content change at constant childNodes length without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .e { margin-left: 2px; }
    .e:empty { margin-left: 21px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const tn = textNode('');
  const node = el('div', { className: 'e', children: [tn] });

  const memo = new StyleResolver().setRules(rules);
  const before = assertEqualsFresh(memo, rules, node, vp, 'memo equals fresh on baseline');
  assert.equal(ml(before), 21, 'baseline: empty text child -> :empty applies');

  tn.textContent = 'hello';
  const after = assertEqualsFresh(memo, rules, node, vp, 'memo equals fresh after text child gains content');
  assert.equal(ml(after), 2, ':empty drops after text child textContent mutation without invalidate()');
  assert.notDeepEqual(styleWords(before), styleWords(after), 'non-vacuous: matching actually changed the record');

  tn.textContent = 'world';
  const swapped = assertEqualsFresh(memo, rules, node, vp);
  assert.equal(ml(swapped), 2, 'stays non-empty while text stays non-empty');
  assert.deepEqual(styleWords(swapped), styleWords(after));

  tn.textContent = '';
  const cleared = assertEqualsFresh(memo, rules, node, vp, 'memo equals fresh after text child cleared');
  assert.equal(ml(cleared), 21, ':empty reapplies after text child cleared without invalidate()');
  assert.deepEqual(styleWords(cleared), styleWords(before), 'revert restores baseline record');
});

test('M948 r2 P1-1: :empty with non-empty text child mutating to empty without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .e { margin-left: 2px; }
    .e:empty { margin-left: 21px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const tn = textNode('hello');
  const node = el('div', { className: 'e', children: [tn] });

  const memo = new StyleResolver().setRules(rules);
  const before = assertEqualsFresh(memo, rules, node, vp);
  assert.equal(ml(before), 2, 'baseline: non-empty text child blocks :empty');

  tn.textContent = '';
  const after = assertEqualsFresh(memo, rules, node, vp, 'memo equals fresh after text cleared');
  assert.equal(ml(after), 21, ':empty applies after textContent cleared without invalidate()');
  assert.notDeepEqual(styleWords(before), styleWords(after), 'non-vacuous');
});

test('M948 r2 P1-1: :empty text child via data-only node and via :not(:empty) without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .e { margin-left: 2px; }
    .e:empty { margin-left: 21px; }
    .e:not(:empty) { flex-basis: 9px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const memo = new StyleResolver().setRules(rules);

  // data-only text node: matcher falls back to `data` only when textContent
  // is not a string, so drop textContent entirely and carry text in data.
  const tn = textNode('');
  delete tn.textContent;
  tn.data = 'x';
  const node = el('div', { className: 'e', children: [tn] });
  const before = assertEqualsFresh(memo, rules, node, vp);
  assert.equal(ml(before), 2, 'data-bearing text child blocks :empty');
  assert.equal(memo.getFlexBasis(node, { viewport: vp }).value, 9, ':not(:empty) applies');

  tn.data = '';
  const after = assertEqualsFresh(memo, rules, node, vp, 'memo equals fresh after data cleared');
  assert.equal(ml(after), 21, ':empty applies after data cleared without invalidate()');
  const basis = memo.getFlexBasis(node, { viewport: vp });
  // No :not(:empty) declaration applies once empty (getFlexBasis returns null)
  assert.equal(basis, null, ':not(:empty) flex-basis drops after data cleared');
  assert.deepEqual(styleWords(after), styleWords(freshRec(rules, node, { viewport: vp })));
  assert.notDeepEqual(styleWords(before), styleWords(after), 'non-vacuous');
});

// --- Round-2 P1 case 2 (:has() descendant / sibling inline style) ----------

test('M948 r2 P1-2: :has(span[style]) descendant style-attribute mutation without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .w { background-color: rgb(10, 10, 10); }
    .w:has(span[style]) { background-color: rgb(200, 0, 0); }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const span = el('span', {});
  const host = el('div', { className: 'w', children: [el('div', { children: [span] })] });

  const memo = new StyleResolver().setRules(rules);
  const before = assertEqualsFresh(memo, rules, host, vp);
  assert.equal(bgR(before), 10, 'baseline: no descendant style attribute');

  span.attributes.style = 'color: red';
  const after = assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant style attribute appears');
  assert.equal(bgR(after), 200, ':has(span[style]) applies after descendant attributes.style mutation without invalidate()');
  assert.notDeepEqual(styleWords(before), styleWords(after), 'non-vacuous');

  delete span.attributes.style;
  const reverted = assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant style attribute removed');
  assert.equal(bgR(reverted), 10, ':has(span[style]) drops after descendant style attribute removal');
});

test('M948 r2 P1-2: :has() descendant inline style-object mutation without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .w { background-color: rgb(10, 10, 10); }
    .w:has(span[style]) { background-color: rgb(200, 0, 0); }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const span = el('span', {});
  const host = el('div', { className: 'w', children: [el('div', { children: [span] })] });

  const memo = new StyleResolver().setRules(rules);
  const before = assertEqualsFresh(memo, rules, host, vp);
  assert.equal(bgR(before), 10, 'baseline background');

  // The style-object spellings below exercise the extended descendant
  // fingerprint directly: the resolver must treat any style-object change
  // as a fingerprint change (fresh compute), even where the current matcher
  // only surfaces [style] through the attributes bag.
  span.style = { color: 'red' };
  const afterObj = assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant style object set');
  assert.equal(bgR(afterObj), bgR(freshRec(rules, host, { viewport: vp })), 'memo tracks fresh resolver after style object mutation');

  span.style.color = 'blue';
  assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant style value change');

  span.style = { cssText: 'color: red;' };
  assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant cssText set');

  span.style = {};
  const cleared = assertEqualsFresh(memo, rules, host, vp, 'memo equals fresh after descendant style cleared');
  assert.equal(bgR(cleared), 10, 'cleared descendant style returns to baseline background');
});

test('M948 r2 P1-2: sibling [style] inline-style mutation for + combinator without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .t { margin-left: 3px; }
    .s[style] + .t { margin-left: 44px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const host = el('div', {});
  const sib = el('div', { className: 's' });
  const target = el('div', { className: 't' });
  append(host, sib);
  append(host, target);

  const memo = new StyleResolver().setRules(rules);
  const before = assertEqualsFresh(memo, rules, target, vp);
  assert.equal(ml(before), 3, 'baseline: sibling has no style attribute');

  sib.attributes.style = 'color: red';
  const after = assertEqualsFresh(memo, rules, target, vp, 'memo equals fresh after sibling style attribute appears');
  assert.equal(ml(after), 44, 'adjacent-sibling [style] rule applies after sibling attributes.style mutation without invalidate()');
  assert.notDeepEqual(styleWords(before), styleWords(after), 'non-vacuous');

  sib.style = { color: 'blue' };
  assertEqualsFresh(memo, rules, target, vp, 'memo equals fresh after sibling style object change');

  delete sib.attributes.style;
  sib.style = {};
  const reverted = assertEqualsFresh(memo, rules, target, vp, 'memo equals fresh after sibling style cleared');
  assert.equal(ml(reverted), 3, 'adjacent-sibling rule drops after sibling style cleared');
});

// --- Randomized differential: cached vs fresh across mutation sequences ----

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('M948 r2: randomized cached-vs-fresh differential across :empty / :has / sibling / style mutations', () => {
  const rules = compileCssTextsToRules([`
    .box { margin-left: 1px; background-color: rgb(5, 5, 5); }
    .box:empty { margin-left: 11px; }
    .sib { margin-left: 1px; }
    .hot + .sib { margin-left: 31px; }
    .host:has(.deep) { background-color: rgb(120, 0, 0); }
    .host:has(span[style]) { background-color: rgb(200, 0, 0); }
    .host:has(.hot) { flex-basis: 77px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };

  const host = el('div', {});
  const box = el('div', { className: 'box' });
  const text = textNode('');
  append(box, text);
  const pre = el('div', { className: 'plain' });
  const sib = el('div', { className: 'sib' });
  const deep = el('span', { className: 'deep' });
  const wrap = el('div', { className: 'host', children: [el('div', { children: [deep] })] });
  append(host, box);
  append(host, pre);
  append(host, sib);
  append(host, wrap);

  const memo = new StyleResolver().setRules(rules);
  const watched = [box, sib, wrap];
  const rnd = mulberry32(9482026);
  const texts = ['', 'x', 'hello', '', 'y'];
  let step = 0;
  const checkAll = (label) => {
    for (const node of watched) {
      assert.deepEqual(
        styleWords(memo.resolveNode(node, { viewport: vp })),
        styleWords(freshRec(rules, node, { viewport: vp })),
        `step ${step} ${label}: cached resolver must equal fresh resolver`,
      );
    }
  };
  checkAll('baseline');
  for (let i = 0; i < 160; i++) {
    step = i + 1;
    const pick = Math.floor(rnd() * 8);
    if (pick === 0) {
      text.textContent = texts[Math.floor(rnd() * texts.length)];
    } else if (pick === 1) {
      text.data = texts[Math.floor(rnd() * texts.length)];
    } else if (pick === 2) {
      pre.className = rnd() < 0.5 ? 'hot' : 'plain';
    } else if (pick === 3) {
      deep.className = rnd() < 0.5 ? 'deep' : 'gone';
    } else if (pick === 4) {
      if (rnd() < 0.5) deep.attributes.style = 'color: red';
      else delete deep.attributes.style;
    } else if (pick === 5) {
      deep.style = rnd() < 0.5 ? { color: 'red' } : {};
    } else if (pick === 6) {
      pre.style = rnd() < 0.5 ? { color: 'red' } : {};
    } else {
      box.className = rnd() < 0.5 ? 'box' : 'box other';
    }
    checkAll(`mutation pick=${pick}`);
  }
});
