import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { approx, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const V2_LENGTH_WORD = {
  FONT_SIZE: STYLE_V2_WORD.FONT_SIZE_VALUE,
  LETTER_SPACING: 105,
};
const f = (rec, index) => readV2F32(rec, index);

function styleOf(res, node) {
  const rec = res.stylesV2.get(node);
  assert.ok(rec, 'expected a StyleRecord v2 row for node');
  return rec;
}

function harness(rules = []) {
  return createKernelTestHarness(rules);
}

test('letter-spacing em resolves against own font-size, not parent (16 -> 15, .08em = 1.2)', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '15px', letterSpacing: '.08em' } });
  const root = el('div', { style: { fontSize: '16px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, root), V2_LENGTH_WORD.FONT_SIZE), 16);
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.FONT_SIZE), 15);
  approx(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  r.dispose();
});

test('letter-spacing em on root-less nested element uses own font-size (30, .1em = 3)', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '30px', letterSpacing: '.1em' } });
  const root = el('div', { style: { fontSize: '16px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.FONT_SIZE), 30);
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 3);
  r.dispose();
});

test('letter-spacing rem still uses root font-size, px unaffected', () => {
  const r = harness();
  const remChild = el('span', { style: { fontSize: '30px', letterSpacing: '.1rem' } });
  const pxChild = el('span', { style: { fontSize: '15px', letterSpacing: '2.5px' } });
  const root = el('div', { style: { fontSize: '20px' }, children: [remChild, pxChild] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, remChild), V2_LENGTH_WORD.LETTER_SPACING), 2);
  assert.equal(f(styleOf(res, pxChild), V2_LENGTH_WORD.LETTER_SPACING), 2.5);
  r.dispose();
});

test('letter-spacing normal is zero regardless of own font-size', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '30px', letterSpacing: 'normal' } });
  const root = el('div', { style: { fontSize: '16px', letterSpacing: '4px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, root), V2_LENGTH_WORD.LETTER_SPACING), 4);
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 0);
  r.dispose();
});

test('inherited letter-spacing passes computed px, not re-resolved em', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '30px' } });
  const root = el('div', {
    style: { fontSize: '15px', letterSpacing: '.08em' },
    children: [child],
  });
  const res = r.resolveTree(root, { viewport: VP });
  approx(f(styleOf(res, root), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.FONT_SIZE), 30);
  approx(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  r.dispose();
});

test('explicit letter-spacing: inherit passes parent computed px', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '30px', letterSpacing: 'inherit' } });
  const root = el('div', {
    style: { fontSize: '15px', letterSpacing: '.08em' },
    children: [child],
  });
  const res = r.resolveTree(root, { viewport: VP });
  approx(f(styleOf(res, root), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  approx(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  r.dispose();
});

test('letter-spacing % keeps viewport-width percent base unchanged', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '15px', letterSpacing: '1%' } });
  const root = el('div', { style: { fontSize: '16px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 10);
  r.dispose();
});

test('letter-spacing calc with em uses own font-size', () => {
  const r = harness();
  const child = el('span', { style: { fontSize: '15px', letterSpacing: 'calc(.08em + 0px)' } });
  const root = el('div', { style: { fontSize: '16px' }, children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  approx(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  r.dispose();
});

test('letter-spacing em inherits own font-size through stylesheet rules', () => {
  const r = harness([
    { selector: '.p', declarations: { 'font-size': '16px' } },
    { selector: '.c', declarations: { 'font-size': '15px', 'letter-spacing': '.08em' } },
  ]);
  const child = el('span', { className: 'c' });
  const root = el('div', { className: 'p', children: [child] });
  const res = r.resolveTree(root, { viewport: VP });
  assert.equal(f(styleOf(res, child), V2_LENGTH_WORD.FONT_SIZE), 15);
  approx(f(styleOf(res, child), V2_LENGTH_WORD.LETTER_SPACING), 1.2);
  r.dispose();
});
