/**
 * HOT2 inline style declaration hot-path equivalence tests.
 *
 * Pins the externally visible contract of `src/air-vnode/style.mjs` across the
 * allocation-reduced hot paths (module-level Proxy handler, linear entry
 * lookup without callback closures, in-place entry updates, pre-sized
 * shorthand rebuilds, lazily compacted removal, cached bound methods):
 * property order, priority normalization, `cssText` serialization strings,
 * `setProperty`/`removeProperty`/`delete`/`cssText` behavior, `has`/numeric
 * index/descriptor traps, change notifications, and fresh-copy aliasing
 * guarantees. Runs against the committed unified core wasm inline exports
 * (self-contained Node, no cargo, no browser).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as styleModule from '../../src/air-vnode/style.mjs';
import {
  createStyleDeclaration,
  parseStyleTextToEntries,
  serializeStyleEntries,
} from '../../src/air-vnode/style.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const coreAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function makeDecl() {
  let changes = 0;
  const style = createStyleDeclaration(() => {
    changes += 1;
  });
  return { style, changes: () => changes };
}

test('HOT2 style.mjs keeps its exact four named exports', () => {
  assert.deepEqual(Object.keys(styleModule).sort(), [
    'VStyleDeclaration',
    'createStyleDeclaration',
    'parseStyleTextToEntries',
    'serializeStyleEntries',
  ]);
});

test('HOT2 setProperty keeps insertion order, priority and exact cssText strings', () => {
  const { style, changes } = makeDecl();
  style.transform = 'translateX(1px)';
  style.setProperty('opacity', '0.5');
  style.setProperty('background-color', 'red', 'IMPORTANT');
  style.setProperty('z-index', '3');
  style.setProperty('COLOR', 'green', 'not-important');
  assert.deepEqual(style._entriesArray(), [
    ['transform', 'translateX(1px)', ''],
    ['opacity', '0.5', ''],
    ['backgroundColor', 'red', 'important'],
    ['zIndex', '3', ''],
    ['color', 'green', ''],
  ]);
  assert.equal(
    style.cssText,
    'transform: translateX(1px); opacity: 0.5; background-color: red !important; z-index: 3; color: green',
  );
  assert.equal(changes(), 5);
  assert.equal(style.getPropertyPriority('background-color'), 'important');
  assert.equal(style.getPropertyPriority('color'), '');
});

test('HOT2 shorthand writes replace longhands at the first longhand slot and skip no-op rewrites', () => {
  const { style, changes } = makeDecl();
  style.marginTop = '1px';
  style.color = 'red';
  style.marginLeft = '3px';
  assert.equal(changes(), 3);
  style.margin = '1px 2px';
  assert.deepEqual(style._entriesArray(), [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
    ['color', 'red', ''],
  ]);
  assert.equal(
    style.cssText,
    'margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px; color: red',
  );
  assert.equal(changes(), 4);
  style.margin = '1px 2px';
  assert.equal(changes(), 4);
  assert.deepEqual(style._entriesArray().map((e) => e[0]), [
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft', 'color',
  ]);
  style.margin = '5px 6px 7px 8px';
  assert.equal(changes(), 5);
  assert.equal(style.getPropertyValue('margin'), '5px 6px 7px 8px');
  assert.equal(
    style.cssText,
    'margin-top: 5px; margin-right: 6px; margin-bottom: 7px; margin-left: 8px; color: red',
  );
});

test('HOT2 border shorthand rebuild keeps untouched entries around the first longhand slot', () => {
  const { style, changes } = makeDecl();
  style.color = 'red';
  style.borderLeftColor = 'blue';
  style.zIndex = '9';
  style.borderTopWidth = '3px';
  const before = changes();
  style.border = '1px solid green';
  assert.equal(changes(), before + 1);
  assert.deepEqual(style._entriesArray().map((e) => e[0]), [
    'color',
    'borderTopWidth', 'borderTopStyle', 'borderTopColor',
    'borderRightWidth', 'borderRightStyle', 'borderRightColor',
    'borderBottomWidth', 'borderBottomStyle', 'borderBottomColor',
    'borderLeftWidth', 'borderLeftStyle', 'borderLeftColor',
    'zIndex',
  ]);
  assert.equal(style.borderTopColor, 'green');
  assert.equal(style.borderLeftColor, 'green');
  assert.equal(style.getPropertyValue('border'), '1px solid green');
  assert.equal(
    style.cssText,
    'color: red; border-top-width: 1px; border-top-style: solid; border-top-color: green; border-right-width: 1px; border-right-style: solid; border-right-color: green; border-bottom-width: 1px; border-bottom-style: solid; border-bottom-color: green; border-left-width: 1px; border-left-style: solid; border-left-color: green; z-index: 9',
  );
});

test('HOT2 removeProperty returns synthesized shorthand, removes all longhands and notifies once', () => {
  const { style, changes } = makeDecl();
  style.margin = '1px 2px';
  style.color = 'red';
  const before = changes();
  assert.equal(style.removeProperty('margin'), '1px 2px');
  assert.equal(changes(), before + 1);
  assert.deepEqual(style._entriesArray(), [['color', 'red', '']]);
  assert.equal(style.removeProperty('margin'), '');
  assert.equal(changes(), before + 1);
  assert.equal(style.removeProperty('color'), 'red');
  assert.deepEqual(style._entriesArray(), []);
  assert.equal(changes(), before + 2);
  assert.equal(style.removeProperty('color'), '');
  assert.equal(style.removeProperty(''), '');
  assert.equal(changes(), before + 2);
});

test('HOT2 delete and whitespace-only clears remove entries without disturbing order', () => {
  const { style, changes } = makeDecl();
  style.color = 'red';
  style.marginTop = '1px';
  style.marginLeft = '3px';
  style.zIndex = '2';
  const before = changes();
  delete style.margin;
  assert.equal(changes(), before + 1);
  assert.deepEqual(style._entriesArray(), [['color', 'red', ''], ['zIndex', '2', '']]);
  assert.equal(style.cssText, 'color: red; z-index: 2');
  delete style.nothing;
  delete style.margin;
  assert.equal(changes(), before + 1);
  style.setProperty('zIndex', '   ');
  assert.equal(changes(), before + 2);
  assert.deepEqual(style._entriesArray(), [['color', 'red', '']]);
  style.setProperty('zIndex', '');
  style.zIndex = '';
  assert.equal(changes(), before + 2);
  style.setProperty('color', '\t\n\f\r \u00a0\u3000');
  assert.deepEqual(style._entriesArray(), []);
  assert.equal(changes(), before + 3);
});

test('HOT2 bound method reads are cached per declaration and stay callable detached', () => {
  const a = createStyleDeclaration();
  const b = createStyleDeclaration();
  const setProperty = a.setProperty;
  assert.equal(typeof setProperty, 'function');
  assert.equal(a.setProperty, setProperty, 'repeated method reads reuse the cached bound function');
  assert.equal(a.setProperty !== b.setProperty, true, 'cache is per declaration');
  setProperty('color', 'red');
  assert.equal(a.getPropertyValue('color'), 'red');
  const item = a.item;
  assert.equal(item(0), 'color');
  assert.equal(a.item, item);
  assert.equal(a.setProperty.call(null, 'opacity', '0.5'), undefined);
  assert.equal(a.cssText, 'color: red; opacity: 0.5');
});

test('HOT2 has, numeric index and own descriptor traps keep DOM-like key semantics', () => {
  const { style } = makeDecl();
  style.transform = 'translateX(1px)';
  style.opacity = '0.5';
  assert.equal(style.length, 2);
  assert.equal(style[0], 'transform');
  assert.equal(style[1], 'opacity');
  assert.equal(style['01'], 'opacity', 'digits-only get trap converts with Number (pre-existing quirk)');
  assert.equal(style['1.0'], '');
  assert.equal(style['-1'], '');
  assert.equal(style['2'], '');
  assert.equal('0' in style, true);
  assert.equal('1' in style, true);
  assert.equal('2' in style, false);
  assert.equal('01' in style, false);
  assert.equal('1.0' in style, false);
  assert.equal('cssText' in style, true);
  assert.equal('setProperty' in style, true);
  assert.equal('length' in style, true);
  assert.equal('margin' in style, false);
  assert.equal('transform' in style, true);
  assert.deepEqual(Object.keys(style), ['transform', 'opacity']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(style, 'transform'), {
    value: 'translateX(1px)', writable: true, enumerable: true, configurable: true,
  });
  assert.equal(Object.getOwnPropertyDescriptor(style, 'zIndex'), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(style, 'length'), undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptor(style, 'cssText'), {
    value: 'transform: translateX(1px); opacity: 0.5', writable: true, enumerable: true, configurable: true,
  });
});

test('HOT2 reads return fresh arrays that cannot poison declaration state', () => {
  const { style } = makeDecl();
  style.borderColor = 'red #00f';
  style.borderRadius = '10px 20px / 5px';
  const expected = style._entriesArray();
  const keys = Object.keys(style);
  keys.push('poison');
  keys.length = 0;
  assert.deepEqual(Object.keys(style), expected.map((e) => e[0]));
  const arr = style._entriesArray();
  arr[0][1] = 'POISONED';
  arr.push(['poison', '1px', '']);
  arr.length = 0;
  assert.deepEqual(style._entriesArray(), expected);
  assert.equal(style.borderColor, 'red #00f');
  assert.equal(style.borderRadius, '10px 20px / 5px');
  assert.equal(style.getPropertyValue('borderColor'), 'red #00f');
});

test('HOT2 parseStyleTextToEntries and serializeStyleEntries delegate with exact strings', () => {
  assert.deepEqual(parseStyleTextToEntries('color: red; margin: 1px 2px'), [
    ['color', 'red', ''],
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
  ]);
  assert.equal(
    serializeStyleEntries([['color', 'red', ''], ['marginTop', '1px', 'important']]),
    'color: red; margin-top: 1px !important',
  );
  assert.equal(serializeStyleEntries([]), '');
  assert.equal(serializeStyleEntries(), '');
});

test('HOT2 each write expands once and cssText forwards live entries in order to the kernel serializer', () => {
  const counts = { expand: 0, serialize: 0 };
  const captured = [];
  const spyAdapter = {
    name: coreAdapter.name,
    abiVersion: coreAdapter.abiVersion,
    parseCssText: (text) => coreAdapter.parseCssText(text),
    validateLonghand: (name, value) => coreAdapter.validateLonghand(name, value),
    expandNewProperty(name, value, priority) {
      counts.expand += 1;
      return coreAdapter.expandNewProperty(name, value, priority);
    },
    serializeEntries(entries) {
      counts.serialize += 1;
      captured.push(entries.map((e) => [e[0], e[1], e[2]]));
      return coreAdapter.serializeEntries(entries);
    },
  };
  setInlineCoreAdapterProvider(spyAdapter);
  try {
    const { style, changes } = makeDecl();
    style.transform = 'translateX(1px)';
    style.margin = '1px 2px';
    style.setProperty('color', 'red');
    assert.equal(counts.expand, 3);
    assert.equal(counts.serialize, 0);
    assert.equal(changes(), 3);
    const before = counts.serialize;
    assert.equal(
      style.cssText,
      'transform: translateX(1px); margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px; color: red',
    );
    assert.equal(counts.serialize - before, 1);
    assert.deepEqual(captured.at(-1), [
      ['transform', 'translateX(1px)', ''],
      ['marginTop', '1px', ''],
      ['marginRight', '2px', ''],
      ['marginBottom', '1px', ''],
      ['marginLeft', '2px', ''],
      ['color', 'red', ''],
    ]);
    style.transform = 'translateX(1px)';
    style.margin = '1px 2px';
    assert.equal(counts.expand, 5, 'same-value rewrites still validate through the kernel once each');
    assert.equal(changes(), 3, 'same-value rewrites do not notify');
  } finally {
    setInlineCoreAdapterProvider(coreAdapter);
  }
});

test('HOT2 priority normalization and empty writes preserve clear-on-write semantics', () => {
  const { style, changes } = makeDecl();
  style.setProperty('color', 'red', 'IMPORTANT');
  assert.equal(style.getPropertyPriority('color'), 'important');
  style.setProperty('color', 'blue', ' Important ');
  assert.equal(style.cssText, 'color: blue !important');
  style.setProperty('color', 'yellow', 'not-important');
  assert.equal(style.cssText, 'color: yellow');
  style.setProperty('color', 'green', 'important');
  style.setProperty('color', '');
  assert.deepEqual(style._entriesArray(), []);
  assert.equal(style.cssText, '');
  assert.equal(changes(), 5);
});
