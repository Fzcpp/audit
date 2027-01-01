import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function makeStyle() {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  return el.style;
}

test('camelCase and kebab-case writes normalize identically across repeated calls', () => {
  const s = makeStyle();
  for (let i = 0; i < 3; i++) {
    s.transform = 'translateX(1px)';
    s.setProperty('transform', 'translateX(2px)');
    assert.equal(s.transform, 'translateX(2px)');
    assert.equal(s.getPropertyValue('transform'), 'translateX(2px)');
    s.opacity = '0.5';
    s['background-color'] = 'red';
    s.setProperty('background-color', 'blue');
    assert.equal(s.backgroundColor, 'blue');
    assert.equal(s.cssText, 'transform: translateX(2px); opacity: 0.5; background-color: blue');
    assert.equal(s.opacity, '0.5');
    assert.equal(s.getPropertyValue('OPACITY'), '0.5');
  }
});

test('uppercase and mixed-case standard names resolve through memoized canonical names', () => {
  const s = makeStyle();
  s.setProperty('COLOR', 'red');
  s.setProperty('Font-Weight', 'bold');
  s.setProperty('TRANSFORM', 'scale(2)');
  s.setProperty('COLOR', 'green');
  assert.equal(s.color, 'green');
  assert.equal(s.fontWeight, 'bold');
  assert.equal(s.transform, 'scale(2)');
  assert.equal(s.cssText, 'color: green; font-weight: bold; transform: scale(2)');
});

test('-webkit vendor prefix normalizes through both camel and kebab spellings', () => {
  const s = makeStyle();
  s.setProperty('-webkit-transform', 'scale(1)');
  s.WebkitTransform = 'scale(2)';
  s.webkitTransform = 'scale(3)';
  assert.equal(s.cssText, '-webkit-transform: scale(3)');
  assert.equal(s.getPropertyValue('-webkit-transform'), 'scale(3)');
  assert.equal(s.item(0), '-webkit-transform');
  assert.equal(s.WebkitTransform, 'scale(3)');
});

test('custom --var properties stay case-sensitive and are not camelized', () => {
  const s = makeStyle();
  s.setProperty('--Foo', '1');
  s.setProperty('--foo', '2');
  s.setProperty('--Foo', '3');
  assert.equal(s.length, 2);
  assert.equal(s.getPropertyValue('--Foo'), '3');
  assert.equal(s.getPropertyValue('--foo'), '2');
  assert.equal(s.cssText, '--Foo: 3; --foo: 2');
});

test('!important priority parsing is stable across repeated writes', () => {
  const s = makeStyle();
  s.setProperty('color', 'red', 'IMPORTANT');
  s.setProperty('color', 'blue', ' Important ');
  s.setProperty('color', 'green', 'important');
  assert.equal(s.cssText, 'color: green !important');
  assert.equal(s.getPropertyPriority('COLOR'), 'important');
  s.setProperty('color', 'yellow', 'not-important');
  assert.equal(s.cssText, 'color: yellow');
  assert.equal(s.getPropertyPriority('color'), '');
});

test('unknown property names follow kernel behavior with cache enabled', () => {
  const s = makeStyle();
  s.setProperty('not-a-real-prop', 'x');
  s.setProperty('not-a-real-prop', 'y');
  assert.equal(s.getPropertyValue('not-a-real-prop'), 'y');
  assert.equal(s.cssText, 'not-a-real-prop: y');
  s.fooBar = '1';
  assert.equal(s.getPropertyValue('foo-bar'), '1');
  assert.equal(s.cssText, 'not-a-real-prop: y; foo-bar: 1');
  s.setProperty('', '1');
  s.setProperty('   ', '1');
  assert.equal(s.length, 2);
});

test('same-value repeated writes keep skip semantics and real changes still notify once each', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d.flushDirtyBatch();

  el.style.transform = 'translateX(1px)';
  let batch = d.flushDirtyBatch();
  let rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.STYLE) !== 0);

  // Same value: skipped, no dirty enqueue.
  el.style.transform = 'translateX(1px)';
  el.style.setProperty('transform', 'translateX(1px)');
  batch = d.flushDirtyBatch();
  assert.equal(batch.find((r) => r.node === el), undefined);

  // Real change: enqueues STYLE dirty again.
  el.style.setProperty('transform', 'translateX(2px)');
  batch = d.flushDirtyBatch();
  rec = batch.find((r) => r.node === el);
  assert.ok(rec && (rec.mask & DIRTY.STYLE) !== 0);

  // Whitespace-only value clears, second clear is a no-op.
  el.style.left = '1px';
  d.flushDirtyBatch();
  el.style.left = '   ';
  batch = d.flushDirtyBatch();
  assert.ok(batch.find((r) => r.node === el));
  el.style.left = '';
  batch = d.flushDirtyBatch();
  assert.equal(batch.find((r) => r.node === el), undefined);
});

test('onChange fires once per real change and not for same-value writes', () => {
  let count = 0;
  const s = createStyleDeclaration(() => { count += 1; });
  s.transform = 'translateX(1px)';
  assert.equal(count, 1);
  s.transform = 'translateX(1px)';
  s.setProperty('transform', 'translateX(1px)');
  assert.equal(count, 1);
  s.setProperty('transform', 'translateX(2px)');
  assert.equal(count, 2);
  s.opacity = '0.5';
  assert.equal(count, 3);
  s.opacity = '0.5';
  assert.equal(count, 3);
});
