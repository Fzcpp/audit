import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { UNIT, createStyleRecord, readStyleF32, readStyleU32, STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { el, doc } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function buildList(rules, count) {
  const r = new StyleResolver();
  r.setRules(rules);
  const lis = Array.from({ length: count }, () => el('li'));
  const ul = el('ul', { className: 'score-list', children: lis });
  r.resolveTree(doc([ul]), { viewport: VP });
  return { r, ul, lis };
}

test('M898: counter(rank) resolves from ancestor reset + sibling increments (crossy shape)', () => {
  const { r, lis } = buildList([
    { selector: '.score-list', declarations: { 'counter-reset': 'rank' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
    { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
  ], 3);
  const texts = lis.map((li) => r.getPseudoContent(li, '::before', { viewport: VP }));
  assert.deepEqual(texts.map((t) => t.text), ['1', '2', '3']);
  assert.ok(texts.every((t) => t.kind === 'string' && t.unsupported.length === 0));
  assert.equal(texts[0].raw, 'counter(rank)');
});

test('M898: counter() honours reset value, styles and mixed string content', () => {
  const { r, lis } = buildList([
    { selector: '.score-list', declarations: { 'counter-reset': 'rank 5' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
    { selector: '.score-list li::before', declarations: { content: '"[" counter(rank, decimal-leading-zero) "]"' } },
  ], 2);
  assert.deepEqual(
    lis.map((li) => r.getPseudoContent(li, '::before', { viewport: VP }).text),
    ['[06]', '[07]'],
  );
});

test('M898: counter-set and negative increments apply in tree order', () => {
  const { r, lis } = buildList([
    { selector: '.score-list', declarations: { 'counter-reset': 'rank', 'counter-set': 'rank 10' } },
    { selector: '.score-list li', declarations: { 'counter-increment': 'rank -3' } },
    { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
  ], 2);
  assert.deepEqual(
    lis.map((li) => r.getPseudoContent(li, '::before', { viewport: VP }).text),
    ['7', '4'],
  );
});

test('M898: counter() with no counter in scope stays unsupported (no fabricated 0)', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x::before', declarations: { content: 'counter(missing)' } },
  ]);
  const x = el('div', { className: 'x' });
  r.resolveTree(doc([x]), { viewport: VP });
  const info = r.getPseudoContent(x, '::before', { viewport: VP });
  assert.equal(info.kind, 'unsupported');
  assert.equal(info.text, '');
});

test('M898: attr() content remains unsupported and empty', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x::before', declarations: { content: 'attr(data-label)' } },
  ]);
  const x = el('div', { className: 'x' });
  r.resolveTree(doc([x]), { viewport: VP });
  const info = r.getPseudoContent(x, '::before', { viewport: VP });
  assert.equal(info.kind, 'unsupported');
  assert.equal(info.text, '');
  assert.deepEqual(info.unsupported, ['attr']);
});

test('M898: percentage calc() insets decompose to PCT slot + constant side record', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.badge',
      declarations: { position: 'absolute', left: 'calc(50% + 52px)', top: 'calc(25% - 4px)', width: 'calc(50% - 10px)' },
    },
  ]);
  const badge = el('em', { className: 'badge' });
  const rec = r.resolveNode(badge, { viewport: VP });
  assert.equal(readStyleU32(rec, STYLE_U32.LEFT_U), UNIT.PCT);
  assert.equal(readStyleF32(rec, STYLE_U32.LEFT_V), 50);
  assert.equal(readStyleU32(rec, STYLE_U32.TOP_U), UNIT.PCT);
  assert.equal(readStyleF32(rec, STYLE_U32.TOP_V), 25);
  // width keeps the legacy viewport-resolved px behaviour.
  assert.equal(readStyleU32(rec, STYLE_U32.WIDTH_U), UNIT.PX);
  assert.equal(readStyleF32(rec, STYLE_U32.WIDTH_V), 490);
  assert.deepEqual(r.getCalcLengths(badge, { viewport: VP }), {
    left: { pct: 50, px: 52, expression: 'calc(50% + 52px)' },
    top: { pct: 25, px: -4, expression: 'calc(25% - 4px)' },
  });
  // Constant terms are folded into the margin slots.
  assert.equal(readStyleF32(rec, STYLE_U32.ML), 52);
  assert.equal(readStyleF32(rec, STYLE_U32.MT), -4);
});

test('M898: calc() inset with auto margin keeps legacy px resolution (no decomposition)', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.badge',
      declarations: { position: 'absolute', left: 'calc(50% + 52px)', 'margin-left': 'auto' },
    },
  ]);
  const badge = el('em', { className: 'badge' });
  const rec = r.resolveNode(badge, { viewport: VP });
  assert.equal(r.getCalcLengths(badge, { viewport: VP }), null);
  assert.equal(readStyleU32(rec, STYLE_U32.LEFT_U), UNIT.PX);
  assert.equal(readStyleF32(rec, STYLE_U32.LEFT_V), 552);
});

test('M898: resolved records stay 80 words', () => {
  const rec = createStyleRecord();
  assert.equal(rec.u32.length, 80);
});
