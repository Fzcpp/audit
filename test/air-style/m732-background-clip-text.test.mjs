// M732: sheep-sheep menu logo uses background-clip:text + -webkit-text-fill-color.
// Resolver exposes them as BoxExtras (backgroundClip / textFillColor); text-fill-color
// inherits, background-clip does not. Invalid values fall through the cascade.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolve(rules, nodes) {
  const r = new StyleResolver();
  r.setRules(rules);
  const root = doc(nodes);
  const res = r.resolveTree(root, { viewport: VP });
  return { r, res, root };
}

test('M732 sheep logo: background-clip:text + transparent fill resolve into BoxExtras', () => {
  const logo = el('h1', { className: 'logo', children: [textNode('羊了个羊')] });
  const { r } = resolve([{
    selector: '.logo',
    declarations: {
      color: 'transparent',
      background: 'linear-gradient(180deg,#fff,#d9eccf 55%,#a6e15c)',
      '-webkit-background-clip': 'text',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'transparent',
      filter: 'drop-shadow(0 6px 0 rgba(0,0,0,.25))',
    },
  }], [logo]);
  const extras = r.getBoxExtras(logo);
  assert.equal(extras.backgroundClip, 'text');
  assert.deepEqual(extras.textFillColor, [0, 0, 0, 0]);
  assert.equal(extras.filter.length, 1);
  assert.equal(extras.filter[0].type, 'drop-shadow');
  // unprefixed background-clip also normalizes (vendor prefix stripped upstream)
  const words = r.getStyleRecordV2(logo);
  const style = normalizeStyle(null, null, extras, { words, tables: r.getStyleRecordV2SideTables() });
  assert.equal(style.color[3], 0);
  // gradient layers still exposed as metadata for the clip-text paint gate
  assert.equal(r.getBackgroundLayers(logo)[0].type, 'gradient');
});

test('M732 text-fill-color inherits but background-clip does not', () => {
  const child = el('span', { className: 'inner' });
  const parent = el('div', { className: 'logo', children: [child] });
  const { r } = resolve([{
    selector: '.logo',
    declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#a6e15c' },
  }], [parent]);
  const childExtras = r.getBoxExtras(child);
  assert.equal(childExtras.backgroundClip, null, 'background-clip is not inherited');
  assert.deepEqual(childExtras.textFillColor, [166 / 255, 225 / 255, 92 / 255, 1]);
});

test('M732 invalid background-clip / fill values fall through to lower declarations', () => {
  const node = el('p', { className: 'x' });
  const { r } = resolve([
    { selector: '.x', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#112233' } },
    { selector: '.x', declarations: { 'background-clip': 'bogus', '-webkit-text-fill-color': 'bogus' } },
  ], [node]);
  const extras = r.getBoxExtras(node);
  assert.equal(extras.backgroundClip, 'text');
  assert.deepEqual(extras.textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1]);
});

test('M732 explicit initial/unset resets clip and fill; unset fill inherits', () => {
  const child = el('span', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const { r } = resolve([
    { selector: '.p', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#ff0000' } },
  ], [parent]);
  // child with no declaration inherits the fill only
  assert.deepEqual(r.getBoxExtras(child).textFillColor, [1, 0, 0, 1]);
  const node2 = el('p', { className: 'y' });
  const r2 = new StyleResolver();
  r2.setRules([
    { selector: '.y', declarations: { 'background-clip': 'text', '-webkit-text-fill-color': '#00ff00' } },
    { selector: '.y', declarations: { 'background-clip': 'initial', '-webkit-text-fill-color': 'initial' } },
  ]);
  r2.resolveTree(doc([node2]), { viewport: VP });
  assert.equal(r2.getBoxExtras(node2).backgroundClip, null);
  assert.equal(r2.getBoxExtras(node2).textFillColor, null);
});

test('M732 nodes without clip/fill declarations keep null extras fields (legacy shape)', () => {
  const plain = el('div', { className: 'plain' });
  const { r } = resolve([{
    selector: '.plain',
    declarations: { filter: 'blur(2px)' },
  }], [plain]);
  const extras = r.getBoxExtras(plain);
  assert.equal(extras.backgroundClip, null);
  assert.equal(extras.textFillColor, null);
  assert.deepEqual(extras.filter, [{ type: 'blur', value: 2 }]);
});

test('M732 clip:text without fill + element child does not crash (exact sheep logo DOM)', () => {
  const tag = el('span', { className: 'logo-tag', children: [textNode('3D')] });
  const logo = el('h1', {
    className: 'logo',
    children: [textNode('羊了个羊'), tag],
  });
  // Mirrors games/sheep-sheep styles.css:98-105: .logo has clip:text + color:transparent
  // and NO -webkit-text-fill-color; only .logo-tag declares its own fill.
  const { r } = resolve([
    {
      selector: '.logo',
      declarations: {
        color: 'transparent',
        background: 'linear-gradient(180deg,#fff,#d9eccf 55%,#a6e15c)',
        '-webkit-background-clip': 'text',
        'background-clip': 'text',
      },
    },
    {
      selector: '.logo-tag',
      declarations: { color: '#10200f', '-webkit-text-fill-color': '#10200f' },
    },
  ], [logo]);
  const logoExtras = r.getBoxExtras(logo);
  assert.equal(logoExtras.backgroundClip, 'text');
  assert.equal(logoExtras.textFillColor, null);
  const tagExtras = r.getBoxExtras(tag);
  assert.equal(tagExtras.backgroundClip, null, 'clip does not leak to the child');
  assert.deepEqual(tagExtras.textFillColor, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1], 'own fill wins');
});

test('M732 clip:text-only parent with a bare element child resolves without throwing', () => {
  const child = el('span', {});
  const parent = el('div', { className: 'logo', children: [child] });
  const { r } = resolve([{
    selector: '.logo',
    declarations: { 'background-clip': 'text', color: 'transparent' },
  }], [parent]);
  const parentExtras = r.getBoxExtras(parent);
  assert.equal(parentExtras.backgroundClip, 'text');
  assert.equal(parentExtras.textFillColor, null);
  const childExtras = r.getBoxExtras(child);
  assert.ok(childExtras === null || (childExtras.backgroundClip === null && childExtras.textFillColor === null));
});

test('M732 unset / inherit keywords for text-fill-color follow inheritance', () => {
  const parent = el('div', {
    className: 'p',
    children: [
      el('span', { className: 'u' }),
      el('span', { className: 'i' }),
      el('span', { className: 'c' }),
    ],
  });
  const { r } = resolve([
    { selector: '.p', declarations: { 'text-fill-color': '#112233' } },
    { selector: '.u', declarations: { 'text-fill-color': 'unset' } },
    { selector: '.i', declarations: { 'text-fill-color': 'inherit' } },
    { selector: '.c', declarations: { color: '#445566', 'text-fill-color': 'currentcolor' } },
  ], [parent]);
  const [u, i, c] = parent.childNodes;
  assert.deepEqual(r.getBoxExtras(u).textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1], 'unset on an inherited property inherits');
  assert.deepEqual(r.getBoxExtras(i).textFillColor, [0x11 / 255, 0x22 / 255, 0x33 / 255, 1], 'inherit copies the parent fill');
  assert.deepEqual(r.getBoxExtras(c).textFillColor, [0x44 / 255, 0x55 / 255, 0x66 / 255, 1], 'currentcolor uses the element color');
});
