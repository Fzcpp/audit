import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { collectHitElementsAtPoint, hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const BOX = { x: 0, y: 0, width: 100, height: 100 };

function providerScene(html) {
  const d = createVirtualDocument();
  const map = new Map();
  d._layoutProvider = (n) => map.get(n) ?? null;
  d.body.innerHTML = html;
  return { d, map };
}

function fakeEl(name, tag, children = [], box = null) {
  const node = {
    nodeType: 1,
    _tagLower: tag,
    tagName: tag.toUpperCase(),
    name,
    childNodes: children,
    style: {},
  };
  if (box) node._layoutRect = () => box;
  return node;
}

test('M194 canonical hitTestDocument prunes [hidden] only when display is not explicitly specified', () => {
  const { d, map } = providerScene('<div id="under"></div><div id="gone" hidden></div>');
  const under = d.getElementById('under');
  const gone = d.getElementById('gone');
  map.set(under, { x: 0, y: 0, width: 100, height: 100 });
  map.set(gone, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, under, '[hidden] pruned without explicit display');
  gone.style.display = 'block';
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, gone, 'explicit display overrides [hidden]');
});

test('M194 canonical hitTestDocument prunes input[type=hidden] and template subtrees', () => {
  const { d, map } = providerScene('<input id="hid" type="hidden"><div id="plain"></div>');
  const hid = d.getElementById('hid');
  const plain = d.getElementById('plain');
  map.set(hid, { x: 0, y: 0, width: 100, height: 100 });
  map.set(plain, { x: 0, y: 0, width: 100, height: 100 });
  assert.equal(hitTestDocument({ doc: d, x: 10, y: 10 }).target, plain, 'hidden input never hits');

  const inner = fakeEl('inner', 'span', [], BOX);
  const tpl = fakeEl('tpl', 'template', [inner]);
  const root = fakeEl('root', 'div', [tpl]);
  assert.equal(hitTestDocument({ doc: { documentElement: root }, x: 10, y: 10 }), null, 'template subtree inert');
  assert.equal(
    hitTestDocument({
      doc: { documentElement: fakeEl('host', 'div', [tpl]) },
      x: 10,
      y: 10,
      getLayoutOf: (n) => (n === inner ? BOX : null),
    }),
    null,
    'template children never dereferenced into hits',
  );
});

test('M194 canonical hitTestDocument treats display:contents as boxless wrapper (self skipped, children hit)', () => {
  const { d, map } = providerScene('<div id="wrap"><span id="inner"></span></div>');
  const wrap = d.getElementById('wrap');
  const inner = d.getElementById('inner');
  map.set(wrap, { x: 0, y: 0, width: 100, height: 100 });
  map.set(inner, { x: 10, y: 10, width: 20, height: 20 });
  wrap.style.display = 'contents';
  const hit = hitTestDocument({ doc: d, x: 15, y: 15 });
  assert.equal(hit.target, inner, 'contents wrapper itself is never the target');
  assert.deepEqual(collectHitElementsAtPoint(d, 15, 15), [inner], 'contents wrapper excluded from element list');
});

test('M194 canonical traversal is cycle-safe and reuses shared nodes per parent context', () => {
  const a = fakeEl('a', 'div');
  const b = fakeEl('b', 'div', [a], BOX);
  a.childNodes = [b];
  const res = hitTestDocument({ doc: { documentElement: a }, x: 10, y: 10 });
  assert.equal(res.target, b, 'two-node cycle terminates and keeps the covering node');

  const shared = fakeEl('shared', 'div', [], BOX);
  const noneParent = fakeEl('noneParent', 'div', [shared], BOX);
  noneParent.style = { pointerEvents: 'none' };
  const autoParent = fakeEl('autoParent', 'div', [shared]);
  const root = fakeEl('root', 'div', [noneParent, autoParent]);
  assert.equal(
    hitTestDocument({ doc: { documentElement: root }, x: 10, y: 10 }).target,
    shared,
    'shared node under none parent still hits via auto parent context',
  );
  assert.deepEqual(
    collectHitElementsAtPoint({ documentElement: root }, 10, 10).map((n) => n.name),
    ['shared'],
    'shared node appears once; none parent itself never hits',
  );
});

test('M194 readStyleInfo keeps legacy enumerable shape while exposing display state non-enumerably', () => {
  const info = readStyleInfo({ display: 'contents' });
  assert.deepEqual(Object.keys(info), [
    'displayNone', 'visibilityHidden', 'pointerEventsNone', 'zIndex', 'effectiveZ', 'stackingContext',
  ]);
  assert.equal(info.displaySpecified, true);
  assert.equal(info.displayContents, true);
  assert.equal(info.displayNone, false);
  const plain = readStyleInfo({});
  assert.equal(plain.displaySpecified, false);
  assert.equal(plain.displayContents, false);
  const none = readStyleInfo({ display: 'none' });
  assert.equal(none.displayNone, true);
  assert.equal(none.displaySpecified, true);
});
