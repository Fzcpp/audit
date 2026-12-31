import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';

const ML = Symbol('ml');
const COLOR_G = Symbol('colorG');
const BG_COLOR_R = Symbol('bgColorR');
const BG_COLOR_G = Symbol('bgColorG');
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { append, el, textNode } from './helpers.mjs';

function styleWords(rec) {
  return rec ? Array.from(rec) : null;
}

function freshRec(rules, node, options) {
  return new StyleResolver().setRules(rules).resolveNode(node, options);
}

function readChannel(rec, slot) {
  const d = decodeStyleRecordV2Fields(rec);
  if (slot === ML) return d.lengths.marginLeft.value;
  if (slot === COLOR_G) return d.paint.color[1];
  if (slot === BG_COLOR_R) return d.paint.background[0];
  if (slot === BG_COLOR_G) return d.paint.background[1];
  throw new Error('unknown channel');
}

function assertColor255(rec, slot, expected255, msg) {
  const got = readChannel(rec, slot) * 255;
  assert.ok(Math.abs(got - expected255) < 0.01, `${msg || 'color'}: got ${got} expected ~${expected255}`);
}

test('M948 r1 P1-1: previous-sibling class mutation without invalidate() never stale (adjacent + general sibling)', () => {
  const rules = compileCssTextsToRules([`
    .item { margin-left: 1px; flex-basis: 2px; }
    .hot + .item { margin-left: 25px; flex-basis: 30px; }
    .hot2 ~ .item { color: rgb(1, 200, 3); }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const host = el('div', {});
  const prev = el('div', { className: 'other' });
  const item = el('div', { className: 'item' });
  append(host, prev);
  append(host, item);

  const memo = new StyleResolver().setRules(rules);
  const before = memo.resolveNode(item, { viewport: vp });
  assert.equal(readChannel(before, ML), 1, 'baseline margin before sibling mutation');
  assert.deepEqual(styleWords(before), styleWords(freshRec(rules, item, { viewport: vp })));

  prev.className = 'hot';
  const afterHot = memo.resolveNode(item, { viewport: vp });
  const freshHot = freshRec(rules, item, { viewport: vp });
  assert.equal(readChannel(afterHot, ML), 25, 'adjacent-sibling rule applies after prev className mutation without invalidate()');
  assert.equal(memo.getFlexBasis(item, { viewport: vp }).value, 30, 'flex-basis via adjacent sibling rule after class mutation');
  assert.deepEqual(styleWords(afterHot), styleWords(freshHot), 'memo equals fresh resolver after prev sibling class mutation');
  assert.notDeepEqual(styleWords(before), styleWords(freshHot), 'non-vacuous: matching actually changed the record');

  const ma = memo.getMarginAuto(item, { viewport: vp });
  assert.equal(ma.left, false, 'getMarginAuto never reports auto for a fixed 25px left margin (fresh value, not stale auto)');

  prev.className = 'hot2';
  const afterGeneral = memo.resolveNode(item, { viewport: vp });
  const freshGeneral = freshRec(rules, item, { viewport: vp });
  assert.equal(readChannel(afterGeneral, ML), 1, 'adjacent rule drops when prev no longer .hot (general-sibling rule only sets color)');
  assertColor255(afterGeneral, COLOR_G, 200, 'general sibling rule applies after prev className mutation without invalidate()');
  assert.deepEqual(styleWords(afterGeneral), styleWords(freshGeneral));

  prev.className = 'other';
  const reverted = memo.resolveNode(item, { viewport: vp });
  assert.equal(readChannel(reverted, ML), 1);
  assertColor255(reverted, COLOR_G, 0, 'reverted color');
  assert.notDeepEqual(styleWords(afterGeneral), styleWords(freshRec(rules, item, { viewport: vp })), 'non-vacuous revert');
});

test('M948 r1 P1-1: :nth-child(of S) over sibling class change without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .cell { margin-left: 2px; }
    .cell:nth-child(2 of .hot) { margin-left: 17px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const host = el('div', {});
  const c1 = el('div', { className: 'cell' });
  const c2 = el('div', { className: 'cell' });
  const c3 = el('div', { className: 'cell' });
  append(host, c1);
  append(host, c2);
  append(host, c3);

  const memo = new StyleResolver().setRules(rules);
  assert.equal(readChannel(memo.resolveNode(c2, { viewport: vp }), ML), 2, 'baseline: no .hot siblings yet');
  // A fresh resolver must agree on the baseline before we mutate.
  assert.equal(readChannel(freshRec(rules, c2, { viewport: vp }), ML), 2);
  c1.className = 'cell hot';
  // c2 is .hot #2? No: of-filter is [.hot] = [c1] only, so c2 is not in the filtered list -> rule cannot apply.
  // The observable must be that memo tracks the fresh resolver across the sibling mutation either way.
  const after = memo.resolveNode(c2, { viewport: vp });
  assert.deepEqual(styleWords(after), styleWords(freshRec(rules, c2, { viewport: vp })), 'memo equals fresh after sibling gains .hot');
  // Now make c2 itself first .hot match handling observable via general sibling rule instead:
  c1.className = 'cell';
  const reverted = memo.resolveNode(c2, { viewport: vp });
  assert.equal(readChannel(reverted, ML), 2);
  assert.deepEqual(styleWords(reverted), styleWords(freshRec(rules, c2, { viewport: vp })));
});

test('M948 r1 P1-1b: sibling-driven :first-child / :nth-child structural change without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .cell { margin-left: 2px; }
    .cell:first-child { margin-left: 9px; }
    .cell:nth-child(2) { margin-left: 14px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const host = el('div', {});
  const c1 = el('div', { className: 'cell' });
  const c2 = el('div', { className: 'cell' });
  append(host, c1);
  append(host, c2);

  const memo = new StyleResolver().setRules(rules);
  const before2 = memo.resolveNode(c2, { viewport: vp });
  assert.equal(readChannel(before2, ML), 14, 'baseline nth-child(2)');
  host.childNodes.shift();
  c1.parentNode = null;
  const after = memo.resolveNode(c2, { viewport: vp });
  assert.equal(readChannel(after, ML), 9, 'becomes :first-child after preceding sibling removed from childNodes without invalidate()');
  assert.deepEqual(styleWords(after), styleWords(freshRec(rules, c2, { viewport: vp })));
  assert.notDeepEqual(styleWords(before2), styleWords(after), 'non-vacuous');
});

test('M948 r1 P1-2: deep descendant insertion for :has() without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .wrap { background: rgb(10, 10, 10); }
    .wrap:has(.deep) { background: rgb(200, 30, 40); }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const wrap = el('div', { className: 'wrap' });
  const mid = el('div', { className: 'mid' });
  const leaf = el('div', { className: 'leaf' });
  append(wrap, mid);
  append(mid, leaf);

  const memo = new StyleResolver().setRules(rules);
  const before = memo.resolveNode(wrap, { viewport: vp });
  assertColor255(before, BG_COLOR_R, 10, 'baseline :has() unchecked');
  assert.deepEqual(styleWords(before), styleWords(freshRec(rules, wrap, { viewport: vp })));

  const deep = el('span', { className: 'deep' });
  append(leaf, deep);
  const after = memo.resolveNode(wrap, { viewport: vp });
  const fresh = freshRec(rules, wrap, { viewport: vp });
  assertColor255(after, BG_COLOR_R, 200, ':has(.deep) applies after deep descendant insertion without invalidate()');
  assertColor255(after, BG_COLOR_G, 30);
  assert.deepEqual(styleWords(after), styleWords(fresh));
  assert.notDeepEqual(styleWords(before), styleWords(fresh), 'non-vacuous');

  deep.className = 'shallow';
  const reverted = memo.resolveNode(wrap, { viewport: vp });
  assertColor255(reverted, BG_COLOR_R, 10, 'removing deep class from descendant reverts without invalidate()');
  assert.deepEqual(styleWords(reverted), styleWords(freshRec(rules, wrap, { viewport: vp })));

  deep.className = 'deep';
  const again = memo.resolveNode(wrap, { viewport: vp });
  assertColor255(again, BG_COLOR_R, 200);
  const inner = el('b', { className: 'inner' });
  append(deep, inner);
  const withInner = memo.resolveNode(wrap, { viewport: vp });
  assertColor255(withInner, BG_COLOR_R, 200);
  deep.className = 'shallow';
  const noDeep = memo.resolveNode(wrap, { viewport: vp });
  assertColor255(noDeep, BG_COLOR_R, 10, 'descendant class mutation (nested two levels) seen without invalidate()');
  assert.notDeepEqual(styleWords(again), styleWords(noDeep), 'non-vacuous');
});

test('M948 r1 P1-3: children-only host shape (:has(> .k), structural, sibling) without invalidate() never stale, with plain childNodes control', () => {
  const rules = compileCssTextsToRules([`
    .p { color: rgb(5, 5, 5); }
    .p:has(> .k) { color: rgb(9, 180, 20); }
    .k { margin-left: 3px; }
    .p > :first-child { margin-left: 11px; }
    .p > .k + .k { margin-left: 13px; }
  `]).rules;
  const vp = { width: 1000, height: 800 };

  const kids = [el('div', { className: 'k' })];
  const p = {
    tagName: 'DIV',
    parentNode: null,
    children: kids,
    textContent: '',
    className: 'p',
    attributes: {},
    style: {},
  };
  kids[0].parentNode = p;

  const memo = new StyleResolver().setRules(rules);
  const before = memo.resolveNode(p, { viewport: vp });
  assertColor255(before, COLOR_G, 180, 'baseline :has(> .k) matches children-only shape');
  assert.deepEqual(styleWords(before), styleWords(freshRec(rules, p, { viewport: vp })));

  const kid2 = el('div', { className: 'k' });
  kid2.parentNode = p;
  kids.push(kid2);
  const after2 = memo.resolveNode(p, { viewport: vp });
  assertColor255(after2, COLOR_G, 180, ':has(> .k) still matches after second child added via .children');
  const kid2Rec = memo.resolveNode(kid2, { viewport: vp });
  assert.equal(readChannel(kid2Rec, ML), 13, 'immediately-preceding .k sibling (children-only shape) applies without invalidate()');
  assert.deepEqual(styleWords(kid2Rec), styleWords(freshRec(rules, kid2, { viewport: vp })));
  const kid1Rec = memo.resolveNode(kids[0], { viewport: vp });
  assert.equal(readChannel(kid1Rec, ML), 11, ':first-child valid on children-only shape');
  assert.deepEqual(styleWords(kid1Rec), styleWords(freshRec(rules, kids[0], { viewport: vp })));

  kids.shift();
  kid2.parentNode = p;
  const only = memo.resolveNode(kid2, { viewport: vp });
  assert.equal(readChannel(only, ML), 11, 'after removing first child via .children, remaining kid becomes :first-child without invalidate()');
  assert.deepEqual(styleWords(only), styleWords(freshRec(rules, kid2, { viewport: vp })));
  assert.notDeepEqual(styleWords(kid2Rec), styleWords(only), 'non-vacuous sibling-structure change');

  kids.length = 0;
  const emptied = memo.resolveNode(p, { viewport: vp });
  assertColor255(emptied, COLOR_G, 5, ':has(> .k) drops after emptying .children without invalidate()');
  assert.deepEqual(styleWords(emptied), styleWords(freshRec(rules, p, { viewport: vp })));
  assert.notDeepEqual(styleWords(before), styleWords(emptied), 'non-vacuous');

  const ctrlHost = el('div', { className: 'p' });
  const ctrlKid = el('div', { className: 'k' });
  append(ctrlHost, ctrlKid);
  const ctrlMemo = new StyleResolver().setRules(rules);
  const ctrlBefore = ctrlMemo.resolveNode(ctrlHost, { viewport: vp });
  assertColor255(ctrlBefore, COLOR_G, 180, 'control: childNodes shape baseline');
  const ctrlKid2 = el('div', { className: 'k' });
  append(ctrlHost, ctrlKid2);
  const ctrlKid2Rec = ctrlMemo.resolveNode(ctrlKid2, { viewport: vp });
  assert.equal(readChannel(ctrlKid2Rec, ML), 13, 'control: childNodes shape adjacent sibling rule');
  assert.deepEqual(styleWords(ctrlKid2Rec), styleWords(freshRec(rules, ctrlKid2, { viewport: vp })));
  const ws = textNode(' ');
  append(ctrlHost, ws);
  const ctrlAfterWs = ctrlMemo.resolveNode(ctrlKid2, { viewport: vp });
  assert.equal(readChannel(ctrlAfterWs, ML), 13, 'control: trailing text node does not affect element sibling rule');
});

test('M948 r1 P1: general sibling + :has(+ .deep) following-sibling insertion without invalidate() never stale', () => {
  const rules = compileCssTextsToRules([`
    .anchor { margin-left: 4px; }
    .anchor:has(+ .deep) { margin-left: 19px; }
    .before { color: rgb(7, 7, 7); }
    .before:has(~ .deep) { color: rgb(8, 190, 9); }
  `]).rules;
  const vp = { width: 1000, height: 800 };
  const host = el('div', {});
  const anchor = el('div', { className: 'anchor' });
  const before = el('div', { className: 'before' });
  append(host, before);
  append(host, anchor);

  const memo = new StyleResolver().setRules(rules);
  const aBefore = memo.resolveNode(anchor, { viewport: vp });
  assert.equal(readChannel(aBefore, ML), 4);
  assertColor255(memo.resolveNode(before, { viewport: vp }), COLOR_G, 7);

  const deep = el('div', { className: 'deep' });
  append(host, deep);
  const aAfter = memo.resolveNode(anchor, { viewport: vp });
  assert.equal(readChannel(aAfter, ML), 19, ':has(+ .deep) applies after following-sibling insertion without invalidate()');
  assert.deepEqual(styleWords(aAfter), styleWords(freshRec(rules, anchor, { viewport: vp })));
  const bAfter = memo.resolveNode(before, { viewport: vp });
  assertColor255(bAfter, COLOR_G, 190, ':has(~ .deep) applies without invalidate()');
  assert.deepEqual(styleWords(bAfter), styleWords(freshRec(rules, before, { viewport: vp })));
  assert.notDeepEqual(styleWords(aBefore), styleWords(aAfter), 'non-vacuous');
});
