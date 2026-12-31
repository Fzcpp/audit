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

function make() {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return { doc, el, style: el.style };
}

test('cssText setter fully replaces block: old display:none is gone', () => {
  const { el, style: s } = make();
  s.cssText = 'display:none;color:blue';
  assert.equal(s.cssText, 'display: none; color: blue');
  assert.equal(s.length, 2);
  s.cssText = 'color:red';
  assert.equal(s.display, '');
  assert.equal(s.getPropertyValue('display'), '');
  assert.equal(s.getPropertyPriority('display'), '');
  assert.equal(s.color, 'red');
  assert.equal(s.length, 1);
  assert.equal(s.item(0), 'color');
  assert.equal(s.cssText, 'color: red');
  assert.equal(el.getAttribute('style'), 'color: red');
});

test('cssText replacement clears custom properties absent from new text', () => {
  const { el, style: s } = make();
  s.setProperty('--x', '10px');
  s.setProperty('--Y', '2');
  s.color = 'red';
  assert.equal(s.length, 3);
  s.cssText = 'color:green';
  assert.equal(s.getPropertyValue('--x'), '');
  assert.equal(s.getPropertyValue('--Y'), '');
  assert.equal(s.getPropertyPriority('--x'), '');
  assert.equal(s.length, 1);
  s.cssText = '';
  assert.equal(s.length, 0);
  assert.equal(s.cssText, '');
  assert.equal(el.getAttribute('style'), '');
});

test('cssText replacement keeps listed custom properties with new value/priority', () => {
  const { style: s } = make();
  s.setProperty('--x', 'old');
  s.setProperty('--gone', '1');
  s.cssText = '--x: 10px !important; color: red';
  assert.equal(s.getPropertyValue('--x'), '10px');
  assert.equal(s.getPropertyPriority('--x'), 'important');
  assert.equal(s.getPropertyValue('--gone'), '');
  assert.equal(s.length, 2);
});

test('style attribute replacement mirrors cssText replacement', () => {
  const { el, style: s } = make();
  el.setAttribute('style', 'display:none;color:blue;--x:1');
  assert.equal(s.display, 'none');
  el.setAttribute('style', 'color:red');
  assert.equal(s.display, '');
  assert.equal(s.getPropertyValue('--x'), '');
  assert.equal(s.length, 1);
  assert.equal(s.color, 'red');
});

test('cssText with only garbage clears the whole block', () => {
  const { style: s } = make();
  s.cssText = 'display:none;color:blue';
  s.cssText = 'garbage;;;';
  assert.equal(s.length, 0);
  assert.equal(s.display, '');
  assert.equal(s.cssText, '');
});

test('assigning empty string via property removes only that declaration', () => {
  const { el, style: s } = make();
  s.display = 'none';
  s.color = 'red';
  s.display = '';
  assert.equal(s.display, '');
  assert.equal(s.length, 1);
  assert.equal(s.color, 'red');
  assert.equal(s.cssText, 'color: red');
  assert.equal(el.getAttribute('style'), 'color: red');
  s.display = '';
  assert.equal(s.length, 1);
});

test('empty assignment via kebab key and custom property removes declaration', () => {
  const { style: s } = make();
  s['font-size'] = '12px';
  assert.equal(s.fontSize, '12px');
  s['font-size'] = '';
  assert.equal(s.fontSize, '');
  assert.equal(s.length, 0);
  s.setProperty('--x', '1');
  s['--x'] = '';
  assert.equal(s.getPropertyValue('--x'), '');
  assert.equal(s.length, 0);
});

test('empty assignment to shorthand clears all its longhands only', () => {
  const { style: s } = make();
  s.color = 'red';
  s.margin = '1px 2px';
  assert.equal(s.length, 5);
  s.margin = '';
  assert.equal(s.marginTop, '');
  assert.equal(s.getPropertyValue('margin'), '');
  assert.equal(s.color, 'red');
  assert.equal(s.length, 1);
});

test('whitespace-only assignment removes declaration', () => {
  const { style: s } = make();
  s.display = 'none';
  s.display = '   ';
  assert.equal(s.display, '');
  assert.equal(s.length, 0);
});

test('setProperty empty value removes declaration and its priority', () => {
  const { style: s } = make();
  s.setProperty('color', 'red', 'important');
  assert.equal(s.getPropertyPriority('color'), 'important');
  s.setProperty('color', '');
  assert.equal(s.color, '');
  assert.equal(s.getPropertyPriority('color'), '');
  assert.equal(s.length, 0);
});

test('setProperty kebab and camel stay in sync with the camel accessor', () => {
  const { style: s } = make();
  s.setProperty('font-size', '12px');
  const missionValue = s.fontSize; // must be 12px per mission example
  assert.equal(missionValue, '12px');
  assert.equal(s.getPropertyValue('fontSize'), '12px');
  assert.equal(s.getPropertyValue('font-size'), '12px');
  s.fontSize = '14px';
  assert.equal(s.getPropertyValue('font-size'), '14px');
  assert.equal(s.cssText, 'font-size: 14px');
  assert.equal(s.length, 1);
  s.setProperty('fontSize', '16px');
  assert.equal(s.getPropertyValue('font-size'), '16px');
  assert.equal(s.length, 1);
  assert.equal(s.cssText, 'font-size: 16px');
});

test('getPropertyValue agrees across kebab/camel for longhand set via marginTop', () => {
  const { style: s } = make();
  s.setProperty('margin-top', '3px');
  assert.equal(s.marginTop, '3px');
  s.marginTop = '4px';
  assert.equal(s.getPropertyValue('margin-top'), '4px');
  assert.equal(s.removeProperty('marginTop'), '4px');
  assert.equal(s.marginTop, '');
  assert.equal(s.length, 0);
});

test('removeProperty returns the previous value (kebab, camel, missing)', () => {
  const { style: s } = make();
  s.setProperty('font-size', '16px');
  assert.equal(s.removeProperty('font-size'), '16px');
  assert.equal(s.fontSize, '');
  s.fontWeight = 'bold';
  assert.equal(s.removeProperty('fontWeight'), 'bold');
  assert.equal(s.removeProperty('font-weight'), '');
  assert.equal(s.length, 0);
});

test('removeProperty on shorthand returns synthesized value and clears longhands', () => {
  const { style: s } = make();
  s.margin = '1px 2px';
  assert.equal(s.getPropertyValue('margin'), '1px 2px');
  assert.equal(s.removeProperty('margin'), '1px 2px');
  assert.equal(s.length, 0);
  s.setProperty('margin', '1px 2px', 'important');
  assert.equal(s.removeProperty('margin'), '1px 2px');
  assert.equal(s.length, 0);
});

test('removeProperty on partial shorthand returns empty and clears remaining longhands', () => {
  const { style: s } = make();
  s.margin = '5px';
  assert.equal(s.removeProperty('margin-top'), '5px');
  assert.equal(s.getPropertyValue('margin'), '');
  assert.equal(s.length, 3);
  assert.equal(s.removeProperty('margin'), '');
  assert.equal(s.length, 0);
});

test('priority: setProperty important sticks via kebab and camel names, plain set clears it', () => {
  const { style: s } = make();
  s.setProperty('color', 'red', 'important');
  assert.equal(s.getPropertyPriority('color'), 'important');
  assert.equal(s.getPropertyPriority('Color'), 'important');
  assert.equal(s.cssText, 'color: red !important');
  s.setProperty('color', 'blue');
  assert.equal(s.getPropertyPriority('color'), '');
  assert.equal(s.cssText, 'color: blue');
  s.setProperty('font-size', '12px', 'IMPORTANT');
  assert.equal(s.getPropertyPriority('fontSize'), 'important');
  assert.equal(s.getPropertyPriority('font-size'), 'important');
  assert.equal(s.removeProperty('font-size'), '12px');
});

test('priority: unrecognized priority argument is treated as normal priority', () => {
  const { style: s } = make();
  s.color = 'red';
  s.setProperty('color', 'green', 'bogus');
  assert.equal(s.color, 'green');
  assert.equal(s.getPropertyPriority('color'), '');
  assert.equal(s.cssText, 'color: green');
});

test('priority: shorthand priority readable via shorthand and longhand names', () => {
  const { style: s } = make();
  s.setProperty('margin', '1px 2px', 'important');
  assert.equal(s.getPropertyPriority('margin'), 'important');
  assert.equal(s.getPropertyPriority('margin-top'), 'important');
  assert.equal(s.getPropertyPriority('marginTop'), 'important');
});

test('values containing !important text via direct/setProperty do not become priority', () => {
  const { style: s } = make();
  s.color = 'red !important';
  assert.equal(s.color, '');
  assert.equal(s.length, 0);
  s.setProperty('color', 'red !important');
  assert.equal(s.color, '');
  assert.equal(s.length, 0);
  s.color = 'blue';
  assert.equal(s.color, 'blue');
});

test('iteration: length/item/numeric index follow declaration order after cssText', () => {
  const { style: s } = make();
  s.cssText = 'color:red; font-size:12px; display:block';
  assert.equal(s.length, 3);
  assert.deepEqual([s.item(0), s.item(1), s.item(2)], ['color', 'font-size', 'display']);
  assert.deepEqual([s[0], s[1], s[2]], ['color', 'font-size', 'display']);
  assert.equal(s.item(3), '');
  assert.equal(s.item(-1), '');
  assert.equal(s[3], '');
  assert.deepEqual(Object.keys(s), ['color', 'fontSize', 'display']);
});

test('iteration: updates keep position, removals shift, new properties append', () => {
  const { style: s } = make();
  s.cssText = 'color:red; font-size:12px; display:block';
  s.fontSize = '20px';
  assert.equal(s.item(1), 'font-size');
  assert.equal(s.length, 3);
  s.removeProperty('color');
  assert.deepEqual([s.item(0), s.item(1), s.length], ['font-size', 'display', 2]);
  s.setProperty('opacity', '0.5');
  assert.equal(s.item(2), 'opacity');
  assert.equal(s.length, 3);
  s.display = '';
  assert.deepEqual([s.item(0), s.item(1), s.length], ['font-size', 'opacity', 2]);
  assert.equal('display' in s, false);
  assert.equal('font-size' in s, true);
  assert.equal('fontSize' in s, true);
});

test('item() applies WebIDL unsigned-long conversion to its index', () => {
  const { style: s } = make();
  s.cssText = 'color:red; font-size:12px; display:block';
  assert.equal(s.item(1.9), 'font-size');
  assert.equal(s.item(-0.5), 'color');
  assert.equal(s.item(null), 'color');
  assert.equal(s.item(undefined), 'color');
  assert.equal(s.item(NaN), 'color');
  assert.equal(s.item(Infinity), 'color');
  assert.equal(s.item(-Infinity), 'color');
  assert.equal(s.item(-1), '');
  assert.equal(s.item(4294967297), 'font-size');
});

test('empty property name is ignored by every entry point', () => {
  const { el, style: s } = make();
  s.color = 'red';
  s.setProperty('', 'blue');
  assert.equal(s.length, 1);
  assert.equal(s.cssText, 'color: red');
  assert.equal(s.getPropertyValue(''), '');
  assert.equal(s.removeProperty(''), '');
  assert.equal(s.length, 1);
  s[''] = 'blue';
  assert.equal(s.length, 1);
  assert.equal(s.cssText, 'color: red');
  s.setProperty('  ', 'blue');
  assert.equal(s.length, 1);
  assert.equal(s.cssText, 'color: red');
  assert.equal(el.getAttribute('style'), 'color: red');
  assert.equal('' in s, false);
});

test('cssText duplicates: last declaration wins including priority', () => {
  const { style: s } = make();
  s.cssText = 'color:red !important; color:blue';
  assert.equal(s.color, 'blue');
  assert.equal(s.getPropertyPriority('color'), '');
  assert.equal(s.length, 1);
  s.cssText = 'color:blue; color:red !important';
  assert.equal(s.color, 'red');
  assert.equal(s.getPropertyPriority('color'), 'important');
  assert.equal(s.length, 1);
});

test('cssText replacement after shorthand clears expanded longhands', () => {
  const { style: s } = make();
  s.cssText = 'display:none; margin:1px 2px; color:blue';
  assert.equal(s.length, 6);
  assert.deepEqual(
    [s.item(0), s.item(1), s.item(2), s.item(3), s.item(4), s.item(5)],
    ['display', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'color'],
  );
  s.cssText = 'margin:1px 2px; color:red';
  assert.equal(s.display, '');
  assert.equal(s.marginTop, '1px');
  assert.equal(s.length, 5);
  s.cssText = 'color:red';
  assert.equal(s.marginTop, '');
  assert.equal(s.getPropertyValue('margin'), '');
  assert.equal(s.length, 1);
});

test('attribute stays in sync after empty assignment and removeProperty', () => {
  const { el, style: s } = make();
  s.cssText = 'display:none;color:blue';
  s.display = '';
  assert.equal(el.getAttribute('style'), 'color: blue');
  assert.equal(s.removeProperty('color'), 'blue');
  assert.equal(el.getAttribute('style'), '');
});

test('delete operator removes longhand, kebab key, and shorthand groups', () => {
  const { style: s } = make();
  s.display = 'none';
  assert.equal(delete s.display, true);
  assert.deepEqual([s.display, s.length], ['', 0]);
  s['font-size'] = '9px';
  assert.equal(delete s['font-size'], true);
  assert.equal(s.fontSize, '');
  s.margin = '7px';
  assert.equal(delete s.margin, true);
  assert.equal(s.length, 0);
});
