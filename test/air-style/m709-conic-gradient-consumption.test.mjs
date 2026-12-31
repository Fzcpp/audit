// M709: M685 G6 follow-up — conic-gradient resolver consumption lockstep.
// The resolver keeps complete conic-gradient metadata (getBackgroundLayers +
// sideTables.backgroundLayers) while GRAD_REF stays AUX_NONE because the
// frozen gradient record/shader has no conic kind. Air-assembly adapts these
// layers to metadata-only paint markers (see air-assembly tests).
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  AUX_NONE,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolveAll(nodes, rules = [], options = {}) {
  const resolver = new StyleResolver(options);
  if (rules.length > 0) resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

const u = (res, node, slot) => readStyleU32(res.styles.get(node), STYLE_U32[slot]);

test('M709 resolver keeps conic-gradient metadata complete and out of GRAD_REF', () => {
  const conic = el('div', { className: 'conic' });
  const repeat = el('div', { className: 'repeat' });
  const shorthand = el('div', { className: 'shorthand' });
  const mixed = el('div', { className: 'mixed' });
  const linear = el('div', { className: 'linear' });
  const { resolver, res } = resolveAll([conic, repeat, shorthand, mixed, linear], [
    { selector: '.conic', declarations: { backgroundImage: 'conic-gradient(from 45deg at 50% 50%, red, blue)' } },
    { selector: '.repeat', declarations: { backgroundImage: 'repeating-conic-gradient(from 45deg, red 0deg 10deg, blue 20deg)' } },
    { selector: '.shorthand', declarations: { background: 'conic-gradient(red, blue)' } },
    { selector: '.mixed', declarations: { backgroundImage: 'conic-gradient(red, blue), linear-gradient(red, blue)' } },
    { selector: '.linear', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
  ]);

  const conicLayers = resolver.getBackgroundLayers(conic);
  assert.equal(conicLayers.length, 1);
  assert.equal(conicLayers[0].type, 'gradient');
  assert.equal(conicLayers[0].gradient.type, 'conic');
  assert.equal(conicLayers[0].gradient.angle, 45);
  assert.equal(conicLayers[0].gradient.descriptor, 'at 50% 50%');
  assert.equal(conicLayers[0].gradient.stops.length, 2);

  const repeatLayers = resolver.getBackgroundLayers(repeat);
  assert.equal(repeatLayers[0].gradient.type, 'conic');
  assert.equal(repeatLayers[0].gradient.repeating, true);
  assert.equal(repeatLayers[0].gradient.angle, 45);
  assert.equal(repeatLayers[0].gradient.stops.length, 3);

  const shorthandLayers = resolver.getBackgroundLayers(shorthand);
  assert.equal(shorthandLayers.length, 1);
  assert.equal(shorthandLayers[0].gradient.type, 'conic');

  const mixedLayers = resolver.getBackgroundLayers(mixed);
  assert.equal(mixedLayers.length, 2);
  assert.equal(mixedLayers[0].gradient.type, 'conic');
  assert.equal(mixedLayers[1].gradient.type, 'linear');

  const linearLayers = resolver.getBackgroundLayers(linear);
  assert.equal(linearLayers.length, 1);
  assert.equal(linearLayers[0].gradient.type, 'linear');

  for (const node of [conic, repeat, shorthand, mixed]) {
    assert.equal(u(res, node, 'GRAD_REF'), AUX_NONE, `${node.className} conic stays out of GRAD_REF`);
  }
  assert.notEqual(u(res, linear, 'GRAD_REF'), AUX_NONE, 'linear single gradient still interns GRAD_REF');

  assert.equal(res.sideTables.backgroundLayers.length, 5);
  assert.ok(res.sideTables.backgroundLayers.includes(conicLayers));
  assert.equal(res.sideTables.gradients.length, 1, 'only the linear single gradient enters the gradient side table');

  for (const node of [conic, repeat, shorthand, mixed, linear]) {
    const rec = res.styles.get(node);
    assert.equal(rec.u32.length, STYLE_STRIDE_U32);
    assert.equal(rec.buffer.byteLength, STYLE_RECORD_BYTES);
  }
});

test('M709 conic gradients resolve on pseudo-elements and keep mixed layer order', () => {
  const origin = el('div', { className: 'p' });
  const { resolver } = resolveAll([origin], [
    {
      selector: '.p::before',
      declarations: {
        content: '""',
        backgroundImage: 'linear-gradient(red, blue), conic-gradient(from 90deg, red, blue)',
      },
    },
  ]);
  assert.equal(resolver.getBackgroundLayers(origin), null);
  const pseudoRec = resolver.resolvePseudo(origin, '::before', { viewport: VP });
  assert.ok(pseudoRec);
  const layers = resolver.getBackgroundLayers(origin, '::before');
  assert.equal(layers.length, 2);
  assert.equal(layers[0].gradient.type, 'linear');
  assert.equal(layers[1].gradient.type, 'conic');
  assert.equal(layers[1].gradient.angle, 90);
  assert.equal(readStyleU32(pseudoRec, STYLE_U32.GRAD_REF), AUX_NONE, 'multi-layer pseudo list never writes GRAD_REF');
  assert.equal(resolver.getBackgroundLayers(origin, '::after'), null);
});

test('M709 dirty update transitions between linear GRAD_REF and conic metadata-only', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.d', declarations: { backgroundImage: 'linear-gradient(red, blue)' } }]);
  const node = el('div', { className: 'd' });
  const first = resolver.resolveTree(doc([node]), { viewport: VP });
  assert.equal(first.recomputedCount, 1);
  assert.notEqual(u(first, node, 'GRAD_REF'), AUX_NONE);
  assert.equal(resolver.getBackgroundLayers(node)[0].gradient.type, 'linear');
  assert.equal(first.sideTables.gradients.length, 1);

  node.style = { backgroundImage: 'conic-gradient(red, blue)' };
  const dirtyConic = resolver.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(dirtyConic.recomputedCount, 1);
  assert.equal(u(dirtyConic, node, 'GRAD_REF'), AUX_NONE);
  assert.equal(resolver.getBackgroundLayers(node).length, 1);
  assert.equal(resolver.getBackgroundLayers(node)[0].gradient.type, 'conic');
  assert.equal(dirtyConic.sideTables.gradients.length, 1, 'conic adds no gradient side-table entry');
  assert.equal(dirtyConic.sideTables.backgroundLayers.length, 2, 'conic layer list is interned once');
  assert.ok(dirtyConic.sideTables.backgroundLayers.includes(resolver.getBackgroundLayers(node)));

  node.style = { backgroundImage: 'linear-gradient(red, blue)' };
  const dirtyLinear = resolver.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(dirtyLinear.recomputedCount, 1);
  assert.notEqual(u(dirtyLinear, node, 'GRAD_REF'), AUX_NONE);
  assert.equal(resolver.getBackgroundLayers(node)[0].gradient.type, 'linear');
  assert.equal(dirtyLinear.sideTables.gradients.length, 1, 'linear gradient dedupes to the existing side-table entry');
  assert.equal(dirtyLinear.sideTables.backgroundLayers.length, 2, 'returning to identical linear layers dedupes');
});
