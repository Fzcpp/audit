import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, UA_DEFAULT_RULES } from '../../src/air-style/resolver.mjs';
import {
  AUX_NONE,
  DISPLAY,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  WHITE_SPACE,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, approx, doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolveAll(nodes, rules = [], options = {}) {
  const resolver = new StyleResolver(options);
  if (rules.length > 0) resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

const u = (res, node, slot) => readStyleU32(res.styles.get(node), STYLE_U32[slot]);
const f = (res, node, slot) => readStyleF32(res.styles.get(node), STYLE_U32[slot]);

test('UA defaults give inline display to phrasing tags', () => {
  const tags = ['span', 'a', 'b', 'strong', 'em', 'i', 'kbd', 'small', 'code', 'label', 'sub', 'sup', 'mark'];
  const nodes = tags.map((tag) => el(tag));
  const { res } = resolveAll(nodes);
  for (let i = 0; i < tags.length; i += 1) {
    assert.equal(u(res, nodes[i], 'DISPLAY'), DISPLAY.INLINE, `${tags[i]} should default to inline`);
  }
  assert.ok(Array.isArray(UA_DEFAULT_RULES) && UA_DEFAULT_RULES.length > 0);
});

test('UA defaults keep block tags as block display', () => {
  const tags = ['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'body', 'html'];
  const nodes = tags.map((tag) => el(tag));
  const { res } = resolveAll(nodes);
  for (let i = 0; i < tags.length; i += 1) {
    assert.equal(u(res, nodes[i], 'DISPLAY'), DISPLAY.BLOCK, `${tags[i]} should default to block`);
  }
});

test('UA defaults make form controls inline-block', () => {
  const tags = ['button', 'input', 'select', 'textarea'];
  const nodes = tags.map((tag) => el(tag));
  const { res } = resolveAll(nodes);
  for (let i = 0; i < tags.length; i += 1) {
    assert.equal(u(res, nodes[i], 'DISPLAY'), DISPLAY.INLINE_BLOCK, `${tags[i]} should default to inline-block`);
  }
});

test('UA defaults set bold font-weight on b strong headings and th', () => {
  const boldTags = ['b', 'strong', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'th'];
  const nodes = boldTags.map((tag) => el(tag));
  const plain = ['span', 'div', 'p', 'td'].map((tag) => el(tag));
  const { res } = resolveAll([...nodes, ...plain]);
  for (const node of nodes) assert.equal(f(res, node, 'FONT_WEIGHT'), 700, `${node.tagName} weight`);
  for (const node of plain) assert.equal(f(res, node, 'FONT_WEIGHT'), 400, `${node.tagName} weight`);
});

test('UA heading font sizes match browser defaults and scale with parent font size', () => {
  const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((tag) => el(tag));
  const parent = el('div', { style: { fontSize: '20px' } });
  const nested = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((tag) => el(tag));
  for (const h of nested) append(parent, h);
  const { res } = resolveAll([...headings, parent]);
  const expected = [32, 24, 18.72, 16, 13.28, 10.72];
  for (let i = 0; i < headings.length; i += 1) {
    approx(f(res, headings[i], 'FONT_SIZE'), expected[i], 1e-4);
  }
  const nestedExpected = [40, 30, 23.4, 20, 16.6, 13.4];
  for (let i = 0; i < nested.length; i += 1) {
    approx(f(res, nested[i], 'FONT_SIZE'), nestedExpected[i], 1e-4);
  }
});

test('UA monospace family applies to kbd code pre and samp', () => {
  const mono = ['kbd', 'code', 'pre', 'samp'].map((tag) => el(tag));
  const span = el('span');
  const { res } = resolveAll([...mono, span]);
  assert.equal(u(res, span, 'FONT_FAMILY_STR_ID'), AUX_NONE);
  for (const node of mono) {
    const id = u(res, node, 'FONT_FAMILY_STR_ID');
    assert.notEqual(id, AUX_NONE, `${node.tagName} needs a family ref`);
    assert.equal(res.sideTables.fontFamilies[id], 'monospace');
  }
  assert.equal(res.sideTables.fontFamilies.length, 1, 'monospace interns once');
  const pre = mono[2];
  assert.equal(u(res, pre, 'WHITE_SPACE'), WHITE_SPACE.PRE);
});

test('UA default margins cover body paragraphs lists quotes and rules', () => {
  const body = el('body');
  const p = el('p');
  const ul = el('ul');
  const ol = el('ol');
  const blockquote = el('blockquote');
  const figure = el('figure');
  const dl = el('dl');
  const dd = el('dd');
  const hr = el('hr');
  const { res } = resolveAll([body, p, ul, ol, blockquote, figure, dl, dd, hr]);
  for (const slot of ['MT', 'MR', 'MB', 'ML']) assert.equal(f(res, body, slot), 0, `body ${slot}`);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, p, s)), [16, 0, 16, 0]);
  for (const list of [ul, ol]) {
    assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, list, s)), [16, 0, 16, 0], `${list.tagName} margin`);
    assert.deepEqual(['PT', 'PR', 'PB', 'PL'].map((s) => f(res, list, s)), [0, 0, 0, 40], `${list.tagName} padding`);
  }
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, blockquote, s)), [16, 40, 16, 40]);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, figure, s)), [16, 40, 16, 40]);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, dl, s)), [16, 0, 16, 0]);
  assert.equal(f(res, dd, 'ML'), 40);
  assert.equal(f(res, hr, 'MT'), 8);
  assert.equal(f(res, hr, 'MB'), 8);
});

test('UA heading margins follow browser em proportions', () => {
  const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map((tag) => el(tag));
  const parent = el('div', { style: { fontSize: '20px' } });
  const h1 = el('h1');
  append(parent, h1);
  const { res } = resolveAll([...headings, parent]);
  const expectedTop = [21.44, 19.92, 18.72, 21.28, 22.1776, 24.9776];
  for (let i = 0; i < headings.length; i += 1) {
    approx(f(res, headings[i], 'MT'), expectedTop[i], 1e-3);
    approx(f(res, headings[i], 'MB'), expectedTop[i], 1e-3);
    assert.equal(f(res, headings[i], 'ML'), 0);
    assert.equal(f(res, headings[i], 'MR'), 0);
  }
  approx(f(res, h1, 'MT'), 26.8, 1e-3);
});

test('author rules override UA defaults regardless of specificity', () => {
  const span = el('span');
  const b = el('b');
  const h1 = el('h1', { id: 'hero', className: 'x' });
  const p = el('p');
  const { res } = resolveAll([span, b, h1, p], [
    { selector: '*', declarations: { display: 'inline-block' } },
    { selector: 'h1', declarations: { fontSize: '10px', fontWeight: '400' } },
    { selector: 'p', declarations: { display: 'none' } },
  ]);
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.INLINE_BLOCK);
  assert.equal(u(res, b, 'DISPLAY'), DISPLAY.INLINE_BLOCK);
  assert.equal(u(res, h1, 'DISPLAY'), DISPLAY.INLINE_BLOCK);
  assert.equal(f(res, h1, 'FONT_SIZE'), 10);
  assert.equal(f(res, h1, 'FONT_WEIGHT'), 400);
  assert.equal(u(res, p, 'DISPLAY'), DISPLAY.NONE);
});

test('author declarations only override the longhands they set', () => {
  const p = el('p', { className: 'p' });
  const b = el('b', { className: 'b' });
  const kbd = el('kbd', { className: 'k' });
  const { res } = resolveAll([p, b, kbd], [
    { selector: '.p', declarations: { marginTop: '2px' } },
    { selector: '.b', declarations: { color: 'red' } },
    { selector: '.k', declarations: { fontSize: '11px' } },
  ]);
  assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(res, p, s)), [2, 0, 16, 0]);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 700, 'unrelated author declaration keeps UA bold');
  assert.equal(f(res, kbd, 'FONT_SIZE'), 11);
  assert.equal(res.sideTables.fontFamilies[u(res, kbd, 'FONT_FAMILY_STR_ID')], 'monospace');
});

test('inline style overrides UA defaults', () => {
  const span = el('span', { style: { display: 'block' } });
  const b = el('b', { style: { fontWeight: '400' } });
  const h1 = el('h1', { style: { fontSize: '12px', marginTop: '0px' } });
  const kbd = el('kbd', { style: { fontFamily: 'Arial' } });
  const { res } = resolveAll([span, b, h1, kbd]);
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.BLOCK);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 400);
  assert.equal(f(res, h1, 'FONT_SIZE'), 12);
  assert.equal(f(res, h1, 'MT'), 0);
  approx(f(res, h1, 'MB'), 21.44, 1e-3);
  assert.equal(res.sideTables.fontFamilies[u(res, kbd, 'FONT_FAMILY_STR_ID')], 'Arial');
});

test('author !important wins over normal author and UA defaults', () => {
  const h1 = el('h1', { id: 'hero', className: 'x' });
  const p = el('p', { className: 'x' });
  const { res } = resolveAll([h1, p], [
    { selector: '.x', declarations: { fontWeight: '600', marginTop: '3px' } },
    { selector: '#hero', declarations: { fontWeight: '300 !important' } },
    { selector: 'p', declarations: { marginTop: '1px !important' } },
  ]);
  assert.equal(f(res, h1, 'FONT_WEIGHT'), 300);
  assert.equal(f(res, p, 'MT'), 1);
  assert.equal(f(res, p, 'MB'), 16);
});

test('explicit initial resets UA defaults back to contract defaults', () => {
  const span = el('span', { style: { display: 'initial' } });
  const b = el('b', { style: { fontWeight: 'initial' } });
  const h1 = el('h1', { style: { fontSize: 'initial', margin: 'initial' } });
  const ul = el('ul', { style: { padding: 'initial', margin: 'initial' } });
  const kbd = el('kbd', { style: { fontFamily: 'initial' } });
  const pre = el('pre', { style: { whiteSpace: 'initial' } });
  const { res } = resolveAll([span, b, h1, ul, kbd, pre]);
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.BLOCK);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 400);
  assert.equal(f(res, h1, 'FONT_SIZE'), 16);
  assert.equal(f(res, h1, 'MT'), 0);
  assert.equal(f(res, ul, 'PL'), 0);
  assert.equal(f(res, ul, 'MT'), 0);
  assert.equal(u(res, kbd, 'FONT_FAMILY_STR_ID'), AUX_NONE);
  assert.equal(u(res, pre, 'WHITE_SPACE'), WHITE_SPACE.NORMAL);
});

test('explicit inherit copies parent computed values instead of UA defaults', () => {
  const parent = el('div', { style: { display: 'flex', fontWeight: '600', fontFamily: 'Georgia' } });
  const span = el('span', { style: { display: 'inherit' } });
  const b = el('b', { style: { fontWeight: 'inherit' } });
  const code = el('code', { style: { fontFamily: 'inherit' } });
  append(parent, span);
  append(parent, b);
  append(parent, code);
  const { res } = resolveAll([parent]);
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.FLEX);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 600);
  const familyId = u(res, code, 'FONT_FAMILY_STR_ID');
  assert.equal(res.sideTables.fontFamilies[familyId], 'Georgia');
});

test('unset behaves as inherit on font props and initial on display', () => {
  const parent = el('div', { style: { fontWeight: '600', fontSize: '22px' } });
  const b = el('b', { style: { fontWeight: 'unset' } });
  const h1 = el('h1', { style: { fontSize: 'unset' } });
  const span = el('span', { style: { display: 'unset' } });
  append(parent, b);
  append(parent, h1);
  const { res } = resolveAll([parent, span]);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 600);
  assert.equal(f(res, h1, 'FONT_SIZE'), 22);
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.BLOCK);
});

test('UA defaults can be disabled per resolver instance', () => {
  const span = el('span');
  const b = el('b');
  const h1 = el('h1');
  const kbd = el('kbd');
  const p = el('p');
  const { res } = resolveAll([span, b, h1, kbd, p], [], { uaDefaults: false });
  assert.equal(u(res, span, 'DISPLAY'), DISPLAY.BLOCK);
  assert.equal(f(res, b, 'FONT_WEIGHT'), 400);
  assert.equal(f(res, h1, 'FONT_SIZE'), 16);
  assert.equal(f(res, h1, 'MT'), 0);
  assert.equal(u(res, kbd, 'FONT_FAMILY_STR_ID'), AUX_NONE);
  assert.equal(f(res, p, 'MT'), 0);
});

test('UA defaults survive cache hits and style-only dirty updates', () => {
  const r = new StyleResolver();
  const b = el('b', { className: 'label' });
  const first = r.resolveTree(doc([b]), { viewport: VP });
  assert.equal(f(first, b, 'FONT_WEIGHT'), 700);
  const second = r.resolveTree(doc([b]), { viewport: VP });
  assert.equal(second.recomputedCount, 0);
  assert.equal(second.cacheHitCount, 1);
  assert.equal(second.styles.get(b), first.styles.get(b));
  assert.equal(f(second, b, 'FONT_WEIGHT'), 700);
  b.style = { color: 'red' };
  const dirty = r.resolveDirty([{ node: b, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(dirty.recomputedCount, 1);
  assert.equal(f(dirty, b, 'FONT_WEIGHT'), 700);
  assert.equal(f(dirty, b, 'COLOR_R'), 1);
});

test('UA defaults do not create box extras background layers or pseudo rules', () => {
  const span = el('span');
  const kbd = el('kbd');
  const r = new StyleResolver();
  r.setRules([]);
  r.resolveTree(doc([span, kbd]), { viewport: VP });
  assert.equal(r.getBoxExtras(span), null);
  assert.equal(r.getBackgroundLayers(span), null);
  assert.equal(r.getPseudoRules().length, 0);
  assert.equal(r.resolvePseudo(span, '::before', { viewport: VP }), null);
});

test('UA default rules are frozen tag-only metadata', () => {
  assert.ok(Object.isFrozen(UA_DEFAULT_RULES));
  for (const rule of UA_DEFAULT_RULES) {
    assert.ok(Object.isFrozen(rule));
    assert.ok(Object.isFrozen(rule.declarations));
    for (const tag of rule.selector.split(',')) {
      assert.match(tag.trim(), /^[a-z][a-z0-9]*$/, `unexpected UA selector ${rule.selector}`);
    }
  }
  const allSelectors = UA_DEFAULT_RULES.map((r) => r.selector).join(', ');
  for (const tag of ['span', 'b', 'h1', 'kbd', 'p', 'ul', 'ol', 'body', 'html', 'th']) {
    assert.ok(allSelectors.split(/,\s*/).includes(tag), `UA rules should cover ${tag}`);
  }
});

test('UA defaults keep StyleRecord stride and byte size at 80 words', () => {
  const span = el('span');
  const h1 = el('h1');
  const kbd = el('kbd');
  const { res } = resolveAll([span, h1, kbd]);
  for (const node of [span, h1, kbd]) {
    const rec = res.styles.get(node);
    assert.equal(rec.u32.length, STYLE_STRIDE_U32);
    assert.equal(STYLE_STRIDE_U32, 80);
    assert.equal(rec.buffer.byteLength, STYLE_RECORD_BYTES);
  }
});

test('resolveNode applies UA defaults to on-demand ancestors and leaf', () => {
  const leaf = el('b');
  const mid = el('span', { children: [leaf] });
  const r = new StyleResolver();
  const leafRec = r.resolveNode(leaf, { viewport: VP });
  assert.ok(leafRec);
  assert.equal(readStyleF32(leafRec, STYLE_U32.FONT_WEIGHT), 700);
  const midRec = r.resolveNode(mid, { viewport: VP });
  assert.equal(readStyleU32(midRec, STYLE_U32.DISPLAY), DISPLAY.INLINE);
});
