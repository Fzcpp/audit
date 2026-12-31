import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, approx, doc, el, removeChild, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const ALL_FALSE = { top: false, right: false, bottom: false, left: false };
const MARGIN_VALUE_WORD = {
  MT: STYLE_V2_WORD.MARGIN_TOP_VALUE,
  MR: STYLE_V2_WORD.MARGIN_RIGHT_VALUE,
  MB: STYLE_V2_WORD.MARGIN_BOTTOM_VALUE,
  ML: STYLE_V2_WORD.MARGIN_LEFT_VALUE,
};
const f = (rec, slot) => readV2F32(rec, MARGIN_VALUE_WORD[slot]);
const sides = (m) => [m.top, m.right, m.bottom, m.left];

test('getMarginAuto returns null before resolution, for non-elements and unknown pseudo-elements', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.a', declarations: { margin: '0 auto' } }]);
  const a = el('div', { className: 'a' });
  assert.equal(r.getMarginAuto(a), null);
  assert.equal(r.getMarginAuto(null), null);
  assert.equal(r.getMarginAuto(textNode('x')), null);
  r.resolveTree(a, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(a), { top: false, right: true, bottom: false, left: true });
  assert.equal(r.getMarginAuto(a, '::before'), null);
  assert.equal(r.getMarginAuto(a, '!!'), null);
  assert.equal(r.getMarginAuto(textNode('x')), null);
});

test('getMarginAuto returns a frozen shared all-false object for resolved nodes without auto margins', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.px', declarations: { margin: '10px 20px' } }]);
  const a = el('div', { className: 'px' });
  const b = el('div');
  r.resolveTree(doc([a, b]), { viewport: VP });
  const ma = r.getMarginAuto(a);
  const mb = r.getMarginAuto(b);
  assert.deepEqual(ma, ALL_FALSE);
  assert.equal(ma, mb);
  assert.equal(Object.isFrozen(ma), true);
  assert.deepEqual(Object.keys(ma), ['top', 'right', 'bottom', 'left']);
});

test('margin shorthand auto forms flag exactly the auto sides and zero their v2 margin words', () => {
  const cases = [
    ['auto', [true, true, true, true]],
    ['0 auto', [false, true, false, true]],
    ['auto 0', [true, false, true, false]],
    ['10px auto 20px', [false, true, false, true]],
    ['1px 2px auto', [false, false, true, false]],
    ['auto 1px 2px 3px', [true, false, false, false]],
    ['1px auto 2px 3px', [false, true, false, false]],
    ['1px 2px auto 3px', [false, false, true, false]],
    ['1px 2px 3px auto', [false, false, false, true]],
    ['  AUTO  ', [true, true, true, true]],
  ];
  const sideKey = { top: 'MT', right: 'MR', bottom: 'MB', left: 'ML' };
  for (const [value, expected] of cases) {
    const r = new StyleResolver();
    r.setRules([{ selector: '.m', declarations: { margin: value } }]);
    const node = el('div', { className: 'm' });
    const res = r.resolveTree(node, { viewport: VP });
    const m = r.getMarginAuto(node);
    assert.deepEqual(sides(m), expected, `margin: ${value}`);
    const rec = r.resolveNode(node, { viewport: VP });
    for (const side of Object.keys(sideKey)) {
      if (m[side]) {
        assert.equal(f(rec, sideKey[side]), 0, `${side} auto float slot stays 0 for margin: ${value}`);
      }
    }
    assert.ok(Object.isFrozen(m));
  }
});

test('margin longhands cascade with shorthand declarations and auto slots stay 0', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { margin: '0 auto', marginLeft: '5px' } },
    { selector: '.b', declarations: { marginLeft: '5px', margin: '0 auto' } },
    { selector: '.c', declarations: { marginLeft: 'auto', marginRight: 'auto' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const res = r.resolveTree(doc([a, b, c]), { viewport: VP });
  assert.deepEqual(r.getMarginAuto(a), { top: false, right: true, bottom: false, left: false });
  assert.equal(f(r.resolveNode(a, { viewport: VP }), 'ML'), 5);
  assert.deepEqual(r.getMarginAuto(b), { top: false, right: true, bottom: false, left: true });
  assert.equal(f(r.resolveNode(b, { viewport: VP }), 'ML'), 0);
  assert.deepEqual(r.getMarginAuto(c), { top: false, right: true, bottom: false, left: true });
  assert.equal(f(r.resolveNode(c, { viewport: VP }), 'ML'), 0);
  assert.equal(f(r.resolveNode(c, { viewport: VP }), 'MR'), 0);
});

test('inline style auto margins and !important priority control getMarginAuto', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { marginLeft: '10px' } },
    { selector: '.b', declarations: { marginLeft: '10px !important' } },
    { selector: '.c', declarations: { marginLeft: '10px !important' } },
    { selector: '.d', declarations: { margin: '0 auto !important' } },
    { selector: '.d', declarations: { margin: '2px' } },
  ]);
  const a = el('div', { className: 'a', style: { margin: '0 auto' } });
  const b = el('div', { className: 'b', style: { marginLeft: 'auto' } });
  const c = el('div', { className: 'c', style: 'margin-left: auto !important; margin-right: 4px' });
  const d = el('div', { className: 'd' });
  const res = r.resolveTree(doc([a, b, c, d]), { viewport: VP });
  assert.deepEqual(r.getMarginAuto(a), { top: false, right: true, bottom: false, left: true });
  assert.equal(f(r.resolveNode(a, { viewport: VP }), 'ML'), 0);
  assert.deepEqual(r.getMarginAuto(b), ALL_FALSE);
  assert.equal(f(r.resolveNode(b, { viewport: VP }), 'ML'), 10);
  assert.deepEqual(r.getMarginAuto(c), { top: false, right: false, bottom: false, left: true });
  assert.equal(f(r.resolveNode(c, { viewport: VP }), 'MR'), 4);
  assert.deepEqual(r.getMarginAuto(d), { top: false, right: true, bottom: false, left: true });
});

test('var() resolves auto margins in shorthands, longhands, fallbacks and inline style', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.h', declarations: { '--m': '0 auto', margin: 'var(--m)' } },
    { selector: '.v', declarations: { '--side': 'auto', marginRight: 'var(--side)' } },
    { selector: '.fb', declarations: { marginLeft: 'var(--gap, auto)' } },
    { selector: '.miss', declarations: { marginTop: 'var(--nope)', marginBottom: 'var(--nope, 3px)' } },
    { selector: '.p', declarations: { '--auto': 'auto' } },
  ]);
  const h = el('div', { className: 'h' });
  const v = el('div', { className: 'v' });
  const fb = el('div', { className: 'fb' });
  const miss = el('div', { className: 'miss' });
  const p = el('div', { className: 'p' });
  const child = el('span', { className: 'child', style: { marginLeft: 'var(--auto)' } });
  append(p, child);
  const res = r.resolveTree(doc([h, v, fb, miss, p]), { viewport: VP });
  assert.deepEqual(r.getMarginAuto(h), { top: false, right: true, bottom: false, left: true });
  assert.equal(r.getMarginAuto(v).right, true);
  assert.equal(r.getMarginAuto(v).left, false);
  assert.equal(r.getMarginAuto(fb).left, true);
  assert.deepEqual(r.getMarginAuto(miss), ALL_FALSE);
  assert.equal(f(r.resolveNode(miss, { viewport: VP }), 'MB'), 3);
  assert.equal(r.getMarginAuto(child).left, true);
});

test('inherit copies parent auto margins; initial and unset reset them to non-auto', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { margin: '0 auto' } },
    { selector: '.c', declarations: { margin: 'inherit' } },
    { selector: '.p2', declarations: { marginLeft: 'auto', marginTop: '6px' } },
    { selector: '.c2', declarations: { marginLeft: 'inherit', marginTop: 'inherit' } },
    { selector: '.reset', declarations: { margin: 'auto', marginLeft: 'initial', marginTop: 'unset' } },
  ]);
  const p = el('div', { className: 'p' });
  const c = el('span', { className: 'c' });
  append(p, c);
  const p2 = el('div', { className: 'p2' });
  const c2 = el('span', { className: 'c2' });
  append(p2, c2);
  const reset = el('div', { className: 'reset' });
  const lone = el('div', { className: 'c' });
  const res = r.resolveTree(doc([p, p2, reset, lone]), { viewport: VP });
  assert.deepEqual(r.getMarginAuto(c), { top: false, right: true, bottom: false, left: true });
  assert.equal(f(r.resolveNode(c, { viewport: VP }), 'ML'), 0);
  assert.equal(f(r.resolveNode(c, { viewport: VP }), 'MR'), 0);
  assert.deepEqual(r.getMarginAuto(c2), { top: false, right: false, bottom: false, left: true });
  assert.equal(f(r.resolveNode(c2, { viewport: VP }), 'ML'), 0);
  assert.equal(f(r.resolveNode(c2, { viewport: VP }), 'MT'), 6);
  assert.deepEqual(r.getMarginAuto(reset), { top: false, right: true, bottom: true, left: false });
  assert.deepEqual(r.getMarginAuto(lone), ALL_FALSE);
});

test('invalid margin declarations are ignored so valid lower-priority declarations win', () => {
  const badLonghands = ['banana', 'none', 'auto auto', '10px 20px', 'calc(1px +)', '10', '-'];
  for (const bad of badLonghands) {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.x', declarations: { marginLeft: 'auto' } },
      { selector: '.x', declarations: { marginLeft: bad } },
    ]);
    const x = el('div', { className: 'x' });
    r.resolveTree(x, { viewport: VP });
    assert.equal(r.getMarginAuto(x).left, true, `margin-left: ${bad} must be ignored`);
  }
  const badShorthands = ['banana', 'none', '10', 'auto auto auto auto auto', '10px banana', '1px / 2px', 'calc(1px +) 2px'];
  for (const bad of badShorthands) {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.x', declarations: { margin: '0 auto' } },
      { selector: '.x', declarations: { margin: bad } },
    ]);
    const x = el('div', { className: 'x' });
    const res = r.resolveTree(x, { viewport: VP });
    assert.deepEqual(r.getMarginAuto(x), { top: false, right: true, bottom: false, left: true }, `margin: ${bad} must be ignored as a whole`);
    assert.equal(f(r.resolveNode(x, { viewport: VP }), 'MT'), 0, `invalid margin: ${bad} must not leak partial px values`);
  }
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.x', declarations: { margin: 'auto' } },
    { selector: '.x', declarations: { marginLeft: '10px 20px' } },
  ]);
  const x2 = el('div', { className: 'x' });
  r2.resolveTree(x2, { viewport: VP });
  assert.deepEqual(r2.getMarginAuto(x2), { top: true, right: true, bottom: true, left: true });
});

test('valid margin lengths percentages negative values and calc stay non-auto with resolved v2 margin words', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { margin: '-10px 5% auto calc(10% + 4px)' } },
    { selector: '.b', declarations: { margin: 'calc(2px * 3) 0 calc(1em + 2px) 7px' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const res = r.resolveTree(doc([a, b]), { viewport: VP });
  const ra = r.resolveNode(a, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(a), { top: false, right: false, bottom: true, left: false });
  assert.equal(f(ra, 'MT'), -10);
  assert.equal(f(ra, 'MR'), 50);
  assert.equal(f(ra, 'MB'), 0);
  assert.equal(f(ra, 'ML'), 104);
  const rb = r.resolveNode(b, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(b), ALL_FALSE);
  assert.equal(f(rb, 'MT'), 6);
  assert.equal(f(rb, 'MB'), 18);
  assert.equal(f(rb, 'ML'), 7);
});

test('UA default margins remain non-auto and keep their v2 margin words', () => {
  const r = new StyleResolver();
  const h1 = el('h1');
  const p = el('p');
  const res = r.resolveTree(doc([h1, p]), { viewport: VP });
  const hr = r.resolveNode(h1, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(h1), ALL_FALSE);
  approx(f(hr, 'MT'), 21.44, 1e-3);
  approx(f(hr, 'MB'), 21.44, 1e-3);
  assert.equal(f(hr, 'ML'), 0);
  assert.equal(f(hr, 'MR'), 0);
  assert.deepEqual(r.getMarginAuto(p), ALL_FALSE);
  assert.equal(f(r.resolveNode(p, { viewport: VP }), 'MT'), 16);

  const r2 = new StyleResolver();
  r2.setRules([{ selector: 'h1', declarations: { margin: 'auto 0' } }]);
  const h2 = el('h1');
  const res2 = r2.resolveTree(h2, { viewport: VP });
  assert.deepEqual(r2.getMarginAuto(h2), { top: true, right: false, bottom: true, left: false });
  assert.equal(f(r2.resolveNode(h2, { viewport: VP }), 'MT'), 0);
  assert.equal(f(r2.resolveNode(h2, { viewport: VP }), 'MB'), 0);
});

test('getMarginAuto supports resolved pseudo-elements and explicit inherit from the origin', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.q', declarations: { marginLeft: 'auto' } },
    { selector: '.q::before', declarations: { content: '""', marginLeft: 'auto', marginRight: '2px' } },
    { selector: '.q::after', declarations: { content: '""', margin: '0 auto' } },
    { selector: '.inh', declarations: { margin: '0 auto' } },
    { selector: '.inh::before', declarations: { content: '""', margin: 'inherit' } },
  ]);
  const q = el('div', { className: 'q' });
  const inh = el('span', { className: 'inh' });
  r.resolveTree(doc([q, inh]), { viewport: VP });
  assert.equal(r.getMarginAuto(q, '::before'), null);
  const beforeRecord = r.resolvePseudo(q, '::before', { viewport: VP });
  const afterRecord = r.resolvePseudo(q, '::after', { viewport: VP });
  assert.ok(beforeRecord);
  assert.ok(afterRecord);
  assert.deepEqual(r.getMarginAuto(q, '::before'), { top: false, right: false, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(q, ':after'), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(q, 'after'), { top: false, right: true, bottom: false, left: true });
  assert.equal(r.getMarginAuto(q, '::placeholder'), null);
  assert.deepEqual(r.getMarginAuto(q), { top: false, right: false, bottom: false, left: true });
  assert.equal(f(beforeRecord, 'ML'), 0);
  assert.equal(f(afterRecord, 'MR'), 0);
  assert.ok(r.resolvePseudo(inh, '::before', { viewport: VP }));
  assert.deepEqual(r.getMarginAuto(inh, '::before'), { top: false, right: true, bottom: false, left: true });
});

test('getMarginAuto accepts resolve options to resolve on demand', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.x', declarations: { margin: '0 auto' } }]);
  const x = el('div', { className: 'x' });
  assert.equal(r.getMarginAuto(x), null);
  assert.deepEqual(r.getMarginAuto(x, { viewport: VP }), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(x), { top: false, right: true, bottom: false, left: true });
  assert.equal(r.getMarginAuto(textNode('t'), { viewport: VP }), null);
});

test('getMarginAuto tracks resolveDirty style updates and inherited changes', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { marginLeft: 'auto', marginRight: 'auto' } },
    { selector: '.p', declarations: { marginLeft: '5px' } },
    { selector: '.c', declarations: { marginLeft: 'inherit' } },
  ]);
  const x = el('div', { className: 'x' });
  const p = el('div', { className: 'p' });
  const c = el('span', { className: 'c' });
  append(p, c);
  const root = doc([x, p]);
  r.resolveTree(root, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(x), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(c), ALL_FALSE);

  x.style = { marginLeft: '10px' };
  const d1 = r.resolveDirty([{ node: x, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(r.getMarginAuto(x), { top: false, right: true, bottom: false, left: false });
  assert.equal(f(r.resolveNode(x, { viewport: VP }), 'ML'), 10);
  assert.ok(d1.recomputedNodes.includes(x));

  p.style = { marginLeft: 'auto' };
  const d2 = r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(r.getMarginAuto(p), { top: false, right: false, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(c), { top: false, right: false, bottom: false, left: true });
  assert.ok(d2.recomputedNodes.includes(c), 'child with margin-left: inherit re-resolves when parent changes');

  x.style = { margin: 'auto' };
  r.resolveDirty([{ node: x, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(r.getMarginAuto(x), { top: true, right: true, bottom: true, left: true });

  x.style = {};
  r.resolveDirty([{ node: x, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(r.getMarginAuto(x), { top: false, right: true, bottom: false, left: true });
});

test('getMarginAuto tracks removed nodes, re-resolution and invalidateAll', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.x', declarations: { margin: '0 auto' } }]);
  const child = el('span', { className: 'x' });
  const parent = el('div', { children: [child] });
  r.resolveTree(parent, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(child), { top: false, right: true, bottom: false, left: true });
  removeChild(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.equal(r.getMarginAuto(child), null);
  append(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(child), { top: false, right: true, bottom: false, left: true });
  r.invalidateAll();
  assert.equal(r.getMarginAuto(child), null);
  r.resolveTree(parent, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(child), { top: false, right: true, bottom: false, left: true });
});

test('StyleRecord v2 is 128 words and auto margins carry the auto unit tag', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.px', declarations: { margin: '10px 20px 30px 40px' } },
    { selector: '.auto', declarations: { margin: '0 auto 6px auto' } },
  ]);
  const px = el('div', { className: 'px' });
  const auto = el('div', { className: 'auto' });
  const res = r.resolveTree(doc([px, auto]), { viewport: VP });
  const pr = r.resolveNode(px, { viewport: VP });
  const ar = r.resolveNode(auto, { viewport: VP });
  assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
  for (const rec of [pr, ar]) {
    assert.ok(rec instanceof Uint32Array);
    assert.equal(rec.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.equal(rec.buffer.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
  }
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(pr, s)), [10, 20, 30, 40]);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(ar, s)), [0, 0, 6, 0]);
  assert.deepEqual(r.getMarginAuto(auto), { top: false, right: true, bottom: false, left: true });
});

test('margin auto works with array and object declaration forms plus camelCase spellings', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: [['margin', '0 auto', true]] },
    { selector: '.b', declarations: [{ property: 'marginLeft', value: 'auto' }] },
    { selector: '.c', declarations: { marginLeft: 'AUTO', marginTop: '  Auto  ' } },
    { selector: '.d', declarations: [{ name: 'margin-right', value: 'auto', important: true }] },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  r.resolveTree(doc([a, b, c, d]), { viewport: VP });
  assert.deepEqual(r.getMarginAuto(a), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(b), { top: false, right: false, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(c), { top: true, right: false, bottom: false, left: true });
  assert.deepEqual(r.getMarginAuto(d), { top: false, right: true, bottom: false, left: false });
});

test('valid non-parseLength length units override auto margins (12pt/vmin regression)', () => {
  const units = ['12pt', '1in', '5vmin', '3ex', '1cm', '10mm', '2pc', '5vmax', '3svw', '2dvh', '1q', '2lh', '1cap', '1ic', '2vi', '2vb', '2lvh', '3svh', '1rlh'];
  for (const unitValue of units) {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.a', declarations: { margin: '0 auto' } },
      { selector: '.b', declarations: { marginLeft: unitValue } },
    ]);
    const node = el('div', { className: 'a b' });
    r.resolveTree(node, { viewport: VP });
    assert.equal(r.getMarginAuto(node).left, false, `margin-left: ${unitValue} must win over margin: 0 auto`);
    assert.equal(r.getMarginAuto(node).right, true, `margin-right from margin: 0 auto stays auto with margin-left: ${unitValue}`);
  }
  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.a', declarations: { margin: '1ch 2pt 3vmin 4ex' } }]);
  const n2 = el('div', { className: 'a' });
  const res2 = r2.resolveTree(n2, { viewport: VP });
  assert.deepEqual(r2.getMarginAuto(n2), ALL_FALSE);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(r2.resolveNode(n2, { viewport: VP }), s)), [8, 0, 0, 0]);
  const r3 = new StyleResolver();
  r3.setRules([{ selector: '.a', declarations: { margin: 'calc(2ch + 1px) auto' } }]);
  const n3 = el('div', { className: 'a' });
  r3.resolveTree(n3, { viewport: VP });
  assert.deepEqual(r3.getMarginAuto(n3), { top: false, right: true, bottom: false, left: true });
});

test('StyleRecord margin v2 margin words keep base winners for non-auto extended units (12pt parity)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { margin: '10px' } },
    { selector: '.x', declarations: { marginLeft: '12pt' } },
  ]);
  const x = el('div', { className: 'x' });
  const res = r.resolveTree(x, { viewport: VP });
  const rec = r.resolveNode(x, { viewport: VP });
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(rec, s)), [10, 10, 10, 0]);
  assert.deepEqual(r.getMarginAuto(x), ALL_FALSE);

  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.y', declarations: { margin: '10px' } },
    { selector: '.y', declarations: { marginTop: '2ch', marginRight: '5vmin' } },
  ]);
  const y = el('div', { className: 'y' });
  const res2 = r2.resolveTree(y, { viewport: VP });
  const rec2 = r2.resolveNode(y, { viewport: VP });
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(rec2, s)), [16, 0, 10, 10]);
});

test('revert and revert-layer reset auto margins like unset for non-inherited margin', () => {
  for (const kw of ['revert', 'revert-layer', 'REVERT']) {
    const r = new StyleResolver();
    r.setRules([{ selector: '.a', declarations: { margin: '0 auto', marginLeft: kw } }]);
    const node = el('div', { className: 'a', style: { margin: kw } });
    r.resolveTree(node, { viewport: VP });
    assert.deepEqual(r.getMarginAuto(node), ALL_FALSE, `inline margin: ${kw} must reset auto margins`);

    const r2 = new StyleResolver();
    r2.setRules([
      { selector: '.a', declarations: { margin: '0 auto' } },
      { selector: '.a', declarations: { marginLeft: kw } },
    ]);
    const n2 = el('div', { className: 'a' });
    const res2 = r2.resolveTree(n2, { viewport: VP });
    assert.deepEqual(r2.getMarginAuto(n2), { top: false, right: true, bottom: false, left: false }, `margin-left: ${kw} must reset left auto`);
    assert.equal(f(r2.resolveNode(n2, { viewport: VP }), 'ML'), 0);
    assert.equal(f(r2.resolveNode(n2, { viewport: VP }), 'MR'), 0);
  }
  const r3 = new StyleResolver();
  r3.setRules([
    { selector: '.a', declarations: { margin: '0 auto', '--m': 'revert' } },
    { selector: '.a', declarations: { marginLeft: 'var(--m)' } },
  ]);
  const n3 = el('div', { className: 'a' });
  r3.resolveTree(n3, { viewport: VP });
  assert.equal(r3.getMarginAuto(n3).left, false);
  assert.equal(r3.getMarginAuto(n3).right, true);
});

test('unknown margin units and unitless non-zero stay invalid over auto margins', () => {
  for (const bad of ['12zz', '10', 'banana']) {
    const r = new StyleResolver();
    r.setRules([
      { selector: '.a', declarations: { margin: '0 auto' } },
      { selector: '.b', declarations: { marginLeft: bad } },
    ]);
    const node = el('div', { className: 'a b' });
    r.resolveTree(node, { viewport: VP });
    assert.equal(r.getMarginAuto(node).left, true, `margin-left: ${bad} must be ignored`);
  }
});

test('getMarginAuto coexists with other side tables and does not change them', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.mix',
      declarations: {
        display: 'flex',
        flexBasis: '40%',
        margin: '0 auto',
        clipPath: 'circle(10px)',
        backgroundImage: 'linear-gradient(red, blue)',
      },
    },
  ]);
  const node = el('div', { className: 'mix' });
  r.resolveTree(node, { viewport: VP });
  assert.deepEqual(r.getMarginAuto(node), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(r.getFlexBasis(node), { unit: '%', value: 40 });
  assert.equal(r.getGridStyle(node), null);
  assert.equal(r.getBoxExtras(node).clipPath.type, 'circle');
  assert.equal(r.getBackgroundLayers(node).length, 1);
});
