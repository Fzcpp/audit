import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function setup(rules) {
  return new StyleResolver().setRules(rules);
}

test('inherit-fingerprint: parent inline backdrop-filter updates child backdrop-filter:inherit through STYLE-only dirty', () => {
  const rules = [
    { selector: '.c', declarations: { 'backdrop-filter': 'inherit' } },
    { selector: '.plain', declarations: { color: 'rgb(10, 20, 30)' } },
  ];
  const child = el('div', { className: 'c' });
  const sibling = el('div', { className: 'plain' });
  const parent = el('div', { className: 'p', children: [child, sibling] });
  const root = doc([parent]);
  const resolver = setup(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).backdropFilter, []);
  assert.equal(resolver.getBoxExtras(sibling), null, 'sibling without box extras stays null');

  parent.style.backdropFilter = 'blur(9px)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).backdropFilter, [{ type: 'blur', value: 9 }]);

  parent.style.backdropFilter = 'blur(4px)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).backdropFilter, [{ type: 'blur', value: 4 }]);

  parent.style.backdropFilter = 'none';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).backdropFilter, []);

  const fresh = setup(rules);
  fresh.resolveTree(root, { viewport: VP });
  assert.deepEqual(
    resolver.getBoxExtras(child).backdropFilter,
    fresh.getBoxExtras(child).backdropFilter,
  );
});

test('inherit-fingerprint: parent inline filter updates child filter:inherit through STYLE-only dirty', () => {
  const rules = [
    { selector: '.c', declarations: { filter: 'inherit' } },
  ];
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const root = doc([parent]);
  const resolver = setup(rules);
  resolver.resolveTree(root, { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).filter, []);

  parent.style.filter = 'blur(3px)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).filter, [{ type: 'blur', value: 3 }]);

  parent.style.filter = 'blur(6px) contrast(1.5)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).filter, [
    { type: 'blur', value: 6 },
    { type: 'contrast', value: 1.5 },
  ]);

  parent.style.filter = 'none';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.deepEqual(resolver.getBoxExtras(child).filter, []);
});

test('inherit-fingerprint: text-stroke and text-shadow fingerprints do not mask each other', () => {
  const rules = [
    {
      selector: '.c',
      declarations: { 'text-shadow': 'inherit', '-webkit-text-stroke': 'inherit' },
    },
  ];
  const child = el('div', { className: 'c' });
  const parent = el('div', { className: 'p', children: [child] });
  const root = doc([parent]);
  const resolver = setup(rules);
  parent.style.textShadow = '1px 2px 3px rgb(10, 20, 30)';
  parent.style.webkitTextStroke = '2px rgb(200, 10, 10)';
  resolver.resolveTree(root, { viewport: VP });
  let extras = resolver.getBoxExtras(child);
  assert.equal(extras.textShadow.length, 1);
  assert.equal(extras.textShadow[0].offsetX, 1);
  assert.equal(extras.textStroke.width, 2);
  assert.equal(Math.round(extras.textStroke.color.r * 255), 200);

  // Change ONLY text-shadow; text-stroke stays fixed.
  parent.style.textShadow = '4px 5px 6px rgb(30, 40, 50)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  extras = resolver.getBoxExtras(child);
  assert.equal(extras.textShadow[0].offsetX, 4);
  assert.equal(extras.textStroke.width, 2, 'unchanged stroke stays inherited');

  // Change ONLY text-stroke; text-shadow stays fixed. Before the ts/tsh key
  // split the duplicate `ts` key held only textShadow, so this child kept the
  // stale width=2 entry.
  parent.style.webkitTextStroke = '5px rgb(0, 128, 0)';
  resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  extras = resolver.getBoxExtras(child);
  assert.equal(extras.textShadow[0].offsetX, 4, 'unchanged shadow stays inherited');
  assert.equal(extras.textStroke.width, 5, 'text-stroke fingerprint change reaches inherit child');
  assert.equal(Math.round(extras.textStroke.color.g * 255), 128);
  assert.equal(Math.round(extras.textStroke.color.r * 255), 0);

  const fresh = setup(rules);
  fresh.resolveTree(root, { viewport: VP });
  const freshExtras = fresh.getBoxExtras(child);
  assert.deepEqual(extras.textShadow, freshExtras.textShadow);
  assert.deepEqual(extras.textStroke, freshExtras.textStroke);
});

test('inherit-fingerprint: sibling without inherit is not dirtied when parent fingerprint is unchanged', () => {
  const rules = [
    { selector: '.c', declarations: { 'backdrop-filter': 'inherit', filter: 'inherit' } },
    { selector: '.sib', declarations: { color: 'rgb(1, 2, 3)' } },
  ];
  const child = el('div', { className: 'c' });
  const sibling = el('div', { className: 'sib' });
  const parent = el('div', { className: 'p', children: [child, sibling] });
  const root = doc([parent]);
  const resolver = setup(rules);
  const initial = resolver.resolveTree(root, { viewport: VP });
  const siblingRecord = initial.stylesV2.get(sibling);
  const childRecord = initial.stylesV2.get(child);

  // Inline `width` is not part of the inherited fingerprint (no inherited
  // property changed), so children stay cache hits.
  parent.style.width = '50px';
  const dirty = resolver.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.ok(dirty.recomputedNodes.includes(parent), 'parent itself recomputed');
  assert.equal(dirty.stylesV2.get(sibling), siblingRecord, 'sibling without inherit keeps record identity');
  assert.equal(dirty.stylesV2.get(child), childRecord, 'inherit child keeps record identity when fingerprint unchanged');
  assert.ok(!dirty.recomputedNodes.includes(sibling), 'sibling not recomputed');
  assert.ok(!dirty.recomputedNodes.includes(child), 'child not recomputed');
});
