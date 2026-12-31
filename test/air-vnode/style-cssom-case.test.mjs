import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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

test('setProperty priority is case-insensitive (IMPORTANT)', () => {
  const s = makeStyle();
  s.setProperty('color', 'red', 'IMPORTANT');
  assert.equal(s.cssText, 'color: red !important');
  assert.equal(s.getPropertyPriority('color'), 'important');
  s.setProperty('color', 'blue', ' Important ');
  assert.equal(s.getPropertyPriority('COLOR'), 'important');
  assert.equal(s.cssText, 'color: blue !important');
});

test('standard property names are ASCII case-insensitive across APIs', () => {
  const s = makeStyle();
  s.setProperty('COLOR', 'red');
  assert.equal(s.getPropertyValue('color'), 'red');
  assert.equal(s.cssText, 'color: red');
  s.setProperty('  Font-Weight  ', 'bold');
  assert.equal(s.getPropertyValue('font-weight'), 'bold');
  assert.equal(s.getPropertyValue('FONT-WEIGHT'), 'bold');
  assert.equal(s.fontWeight, 'bold');
});

test('cssText with uppercase property names round-trips lowercase', () => {
  const s = makeStyle();
  s.cssText = 'FONT-WEIGHT: bold; Color: red';
  assert.equal(s.cssText, 'font-weight: bold; color: red');
  assert.equal(s.fontWeight, 'bold');
  assert.equal(s.color, 'red');
});

test('custom property names are case-sensitive', () => {
  const s = makeStyle();
  s.setProperty('--Foo', '1');
  s.setProperty('--foo', '2');
  assert.equal(s.length, 2);
  assert.equal(s.getPropertyValue('--Foo'), '1');
  assert.equal(s.getPropertyValue('--foo'), '2');
  assert.equal(s.cssText, '--Foo: 1; --foo: 2');
});

test('vendor-prefixed property round-trips through kebab and camel forms', () => {
  const s = makeStyle();
  s.setProperty('-webkit-transform', 'scale(1)');
  assert.equal(s.cssText, '-webkit-transform: scale(1)');
  assert.equal(s.WebkitTransform, 'scale(1)');
  assert.equal(s.webkitTransform, 'scale(1)');
  assert.equal(s.item(0), '-webkit-transform');
  s.WebkitTransform = 'scale(2)';
  assert.equal(s.cssText, '-webkit-transform: scale(2)');
  s.webkitTransform = 'scale(3)';
  assert.equal(s.cssText, '-webkit-transform: scale(3)');
  assert.equal(s.getPropertyValue('-webkit-transform'), 'scale(3)');
});

test('camelCase and kebab-case accessors agree for standard properties', () => {
  const s = makeStyle();
  s['margin-top'] = '1px';
  assert.equal(s.marginTop, '1px');
  s.marginTop = '2px';
  assert.equal(s.getPropertyValue('margin-top'), '2px');
  assert.equal(s.cssText, 'margin-top: 2px');
});

test('prefixed spellings inside quoted content do not trigger dynamic pass-through for registered longhands', () => {
  const s = makeStyle();
  // `-webkit-calc(` is not a dynamic function; as an unknown keyword for width it is invalid and dropped.
  s.setProperty('width', '-webkit-calc(10px)');
  assert.equal(s.getPropertyValue('width'), '');
  s.setProperty('width', 'calc(10px)');
  assert.equal(s.getPropertyValue('width'), 'calc(10px)');
  s.setProperty('width', 'var(--w)');
  assert.equal(s.getPropertyValue('width'), 'var(--w)');
});
