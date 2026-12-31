import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, parseTransform } from '../../src/air-style/resolver.mjs';
import { expandShorthand, parseFontStyle } from '../../src/air-style/values.mjs';
import {
  AUX_NONE,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolve(nodes, rules = [], options = {}) {
  const resolver = new StyleResolver(options);
  resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function nearMatrix(actual, expected) {
  assert.ok(Array.isArray(actual), 'matrix present');
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-9, `matrix[${i}] ${actual[i]} != ${expected[i]}`);
  }
}

test('m578 parseFontStyle accepts normal italic oblique and oblique angle', () => {
  assert.equal(parseFontStyle('normal'), 'normal');
  assert.equal(parseFontStyle('ITALIC'), 'italic');
  assert.equal(parseFontStyle('oblique'), 'oblique');
  assert.equal(parseFontStyle('oblique 10deg'), 'oblique');
  assert.equal(parseFontStyle(' oblique -0.25turn '), 'oblique');
  assert.equal(parseFontStyle('banana'), null);
  assert.equal(parseFontStyle('oblique 10deg 40deg'), null);
  assert.equal(parseFontStyle(''), null);
  assert.equal(parseFontStyle(null), null);
  assert.equal(parseFontStyle(42), null);
});

test('m578 font shorthand keeps oblique angle without breaking expansion', () => {
  const expanded = expandShorthand('font', 'oblique 10deg bold 16px/1.5 Arial, sans-serif');
  assert.ok(expanded);
  assert.equal(expanded['font-style'], 'oblique');
  assert.equal(expanded['font-weight'], 'bold');
  assert.equal(expanded['font-size'], '16px');
  assert.equal(expanded['line-height'], '1.5');
});

test('m578 font-style cascades, inherits and resets through inherit initial unset', () => {
  const child = el('span');
  const grandchild = el('b', { style: { fontStyle: 'inherit' } });
  const reset = el('span', { className: 'reset' });
  const unsetNode = el('span', { className: 'unsetnode' });
  const parent = el('div', {
    className: 'it',
    children: [child, reset, unsetNode],
  });
  append(child, grandchild);
  const { resolver } = resolve([parent], [
    { selector: '.it', declarations: { fontStyle: 'italic' } },
    { selector: '.reset', declarations: { fontStyle: 'initial' } },
    { selector: '.unsetnode', declarations: { fontStyle: 'unset' } },
  ]);
  assert.equal(resolver.getBoxExtras(parent).fontStyle, 'italic');
  assert.equal(resolver.getBoxExtras(child).fontStyle, 'italic');
  assert.equal(resolver.getBoxExtras(grandchild).fontStyle, 'italic');
  assert.equal(resolver.getBoxExtras(reset).fontStyle, 'normal');
  assert.equal(resolver.getBoxExtras(unsetNode).fontStyle, 'italic');
});

test('m578 invalid font-style is ignored so a valid lower declaration wins', () => {
  const node = el('div', { className: 'good bad' });
  const { resolver } = resolve([node], [
    { selector: '.good', declarations: { fontStyle: 'oblique' } },
    { selector: '.bad', declarations: { fontStyle: 'banana' } },
  ]);
  assert.equal(resolver.getBoxExtras(node).fontStyle, 'oblique');
});

test('m578 font shorthand italic reaches box extras and record bytes stay frozen', () => {
  const node = el('div', { className: 'ft' });
  const { resolver, res } = resolve([node], [
    { selector: '.ft', declarations: { font: 'italic bold 20px/1.5 Arial, sans-serif' } },
  ]);
  assert.equal(resolver.getBoxExtras(node).fontStyle, 'italic');
  const rec = res.styles.get(node);
  assert.equal(rec.u32.length, STYLE_STRIDE_U32);
  assert.equal(STYLE_STRIDE_U32, 80);
  assert.equal(rec.buffer.byteLength, STYLE_RECORD_BYTES);
});

test('m578 font-style on pseudo element and unresolved nodes', () => {
  const node = el('div', { className: 'p' });
  const { resolver } = resolve([node], [
    { selector: '.p::before', declarations: { fontStyle: 'italic', content: '"x"' } },
  ]);
  resolver.resolvePseudo(node, '::before', { viewport: VP });
  assert.equal(resolver.getBoxExtras(node, '::before').fontStyle, 'italic');
  assert.equal(resolver.getBoxExtras(node, '!!'), null);
  assert.equal(resolver.getBoxExtras(null), null);
  assert.equal(resolver.getBoxExtras(textNode('hi')), null);
});

test('m578 UA defaults italicize em and i only and ignore author overrides', () => {
  const em = el('em');
  const i = el('i');
  const span = el('span');
  const plain = resolve([em, i, span]);
  assert.equal(plain.resolver.getBoxExtras(em).fontStyle, 'italic');
  assert.equal(plain.resolver.getBoxExtras(i).fontStyle, 'italic');
  assert.equal(plain.resolver.getBoxExtras(span), null);

  const styled = el('em', { style: { fontStyle: 'normal' } });
  const overridden = resolve([styled]);
  assert.equal(overridden.resolver.getBoxExtras(styled).fontStyle, 'normal');

  const offEm = el('em');
  const disabled = resolve([offEm], [], { uaDefaults: false });
  assert.equal(disabled.resolver.getBoxExtras(offEm), null);
  assert.equal(disabled.resolver.getBoxExtras(offEm)?.fontStyle, undefined);
});

test('m578 UA small sub sup scale font-size and sub sup reset line-height', () => {
  const small = el('small');
  const sub = el('sub');
  const sup = el('sup');
  const parent = el('div', { style: { fontSize: '24px', lineHeight: '32px' }, children: [small, sub, sup] });
  const { res } = resolve([parent]);
  const f = (node) => readStyleF32(res.styles.get(node), STYLE_U32.FONT_SIZE);
  assert.ok(Math.abs(f(small) - 20) < 1e-4, `small ${f(small)}`);
  assert.ok(Math.abs(f(sub) - 20) < 1e-4, `sub ${f(sub)}`);
  assert.ok(Math.abs(f(sup) - 20) < 1e-4, `sup ${f(sup)}`);
  const lh = readStyleF32(res.styles.get(sub), STYLE_U32.LINE_HEIGHT);
  assert.ok(Math.abs(lh - 24) < 1e-4, `sub line-height normal ${lh}`);
});

test('m578 font shorthand without italic oblique resets inherited and UA italic to normal', () => {
  assert.equal(expandShorthand('font', 'bold 16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', '16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', 'normal 16px Arial')['font-style'], 'normal');
  assert.equal(expandShorthand('font', 'italic bold 16px Arial')['font-style'], 'italic');
  assert.equal(expandShorthand('font', 'oblique 10deg bold 16px Arial')['font-style'], 'oblique');

  const child = el('span', { style: { font: 'bold 16px Arial' } });
  const parent = el('div', { style: { fontStyle: 'italic' }, children: [child] });
  const inherited = resolve([parent]);
  assert.equal(inherited.resolver.getBoxExtras(parent).fontStyle, 'italic');
  assert.equal(inherited.resolver.getBoxExtras(child).fontStyle, 'normal');

  const em = el('em', { style: { font: 'bold 16px Arial' } });
  assert.equal(resolve([em]).resolver.getBoxExtras(em).fontStyle, 'normal');

  const emItalic = el('em', { style: { font: 'italic bold 16px Arial' } });
  assert.equal(resolve([emItalic]).resolver.getBoxExtras(emItalic).fontStyle, 'italic');

  const emExplicit = el('em', { style: { font: 'bold 16px Arial', fontStyle: 'oblique' } });
  assert.equal(resolve([emExplicit]).resolver.getBoxExtras(emExplicit).fontStyle, 'oblique');
});

test('m578 parseTransform accepts exact 2D projections for Z aliases', () => {
  nearMatrix(parseTransform('translateZ(10px)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(parseTransform('scaleZ(2)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(parseTransform('scaleZ(150%)'), [1, 0, 0, 1, 0, 0]);
  nearMatrix(parseTransform('rotateZ(45deg)'), parseTransform('rotate(45deg)'));
  nearMatrix(parseTransform('rotateZ(0.25turn)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(parseTransform('rotateZ(0.5turn)'), [-1, 0, 0, -1, 0, 0]);
  nearMatrix(parseTransform('translateX(5px) translateZ(3px) scaleZ(2) rotateZ(90deg)'), [0, 1, -1, 0, 5, 0]);
  assert.equal(parseTransform('translateZ(bogus)'), null);
  assert.equal(parseTransform('scaleZ(bogus)'), null);
  assert.equal(parseTransform('rotateZ(bogus)'), null);
  assert.equal(parseTransform('rotateX(45deg)'), null);
  // M604: translate3d now projects exactly to its x/y components.
  nearMatrix(parseTransform('translate3d(1px, 2px, 3px)'), [1, 0, 0, 1, 1, 2]);
  assert.equal(parseTransform('perspective(500px)'), null);
});

test('m578 Z-alias transforms intern into TRANSFORM_REF side table', () => {
  const rotated = el('div', { className: 'rz' });
  const shifted = el('div', { className: 'tz' });
  const { res } = resolve([rotated, shifted], [
    { selector: '.rz', declarations: { transform: 'rotateZ(90deg)' } },
    { selector: '.tz', declarations: { transform: 'translateZ(10px)' } },
  ]);
  const rzRef = readStyleU32(res.styles.get(rotated), STYLE_U32.TRANSFORM_REF);
  const tzRef = readStyleU32(res.styles.get(shifted), STYLE_U32.TRANSFORM_REF);
  assert.notEqual(rzRef, AUX_NONE);
  assert.notEqual(tzRef, AUX_NONE);
  nearMatrix(res.sideTables.transforms[rzRef], [0, 1, -1, 0, 0, 0]);
  nearMatrix(res.sideTables.transforms[tzRef], [1, 0, 0, 1, 0, 0]);
});

test('m578 many font-style nodes stay linear and identical inputs intern once', () => {
  const nodes = [];
  for (let i = 0; i < 1200; i += 1) nodes.push(el('div', { className: 'it' }));
  const { resolver, res } = resolve(nodes, [
    { selector: '.it', declarations: { fontStyle: 'italic' } },
  ]);
  for (const node of nodes) assert.equal(resolver.getBoxExtras(node).fontStyle, 'italic');
  const first = nodes[0];
  assert.equal(resolver.getBoxExtras(first), resolver.getBoxExtras(first));
});
