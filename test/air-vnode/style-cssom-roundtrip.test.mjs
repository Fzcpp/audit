import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const v5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const v5Adapter = createInlineCoreAdapter({ exports: v5Instance.exports, memory: v5Instance.exports.memory });
const initialProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(() => v5Adapter);
});

after(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

function makeStyle() {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  return el.style;
}

test('cssText round-trip preserves !important on re-serialization', () => {
  const s = makeStyle();
  s.cssText = 'color: red !important; margin: 1px 2px !IMPORTANT';
  assert.equal(s.getPropertyPriority('color'), 'important');
  assert.equal(s.getPropertyPriority('margin-top'), 'important');
  assert.equal(s.getPropertyValue('margin'), '1px 2px 1px 2px'.replace('1px 2px 1px 2px', '1px 2px'));
  const once = s.cssText;
  assert.ok(once.includes('color: red !important'));
  const s2 = makeStyle();
  s2.cssText = once;
  assert.equal(s2.cssText, once);
  assert.equal(s2.getPropertyPriority('margin-left'), 'important');
});

test('cssText splits on top-level semicolons only (url data URI and quoted strings)', () => {
  const s = makeStyle();
  s.cssText = 'background-image: url(data:image/png;base64,AAA); content: "a;b:c"; color: red';
  assert.equal(s.getPropertyValue('background-image'), 'url(data:image/png;base64,AAA)');
  assert.equal(s.getPropertyValue('content'), '"a;b:c"');
  assert.equal(s.getPropertyValue('color'), 'red');
  assert.equal(s.length, 3);
});

test('cssText splits declaration name on first top-level colon only', () => {
  const s = makeStyle();
  s.cssText = 'url(a:b); color: red';
  assert.equal(s.cssText, 'color: red');
  assert.equal(s.length, 1);
});

test('cssText strips CSS comments without breaking declarations', () => {
  const s = makeStyle();
  s.cssText = '/* a;b:c:d */ color: /* warm */ red; margin-top: 1px';
  assert.equal(s.getPropertyValue('color'), 'red');
  assert.equal(s.getPropertyValue('margin-top'), '1px');
  assert.equal(s.cssText, 'color: red; margin-top: 1px');
});

test('malformed declarations are dropped without throwing', () => {
  const s = makeStyle();
  assert.doesNotThrow(() => {
    s.cssText = 'garbage; color: red; : noval; width: ; height: 5px; --x:;';
  });
  assert.equal(s.cssText, 'color: red; height: 5px');
  assert.equal(s.length, 2);
});

test('quoted trailing !important text is not treated as priority', () => {
  const s = makeStyle();
  s.cssText = 'content: "hi !important"; color: red';
  assert.equal(s.getPropertyValue('content'), '"hi !important"');
  assert.equal(s.getPropertyPriority('content'), '');
});

test('pure-whitespace assignment removes declaration', () => {
  const s = makeStyle();
  s.color = 'red';
  s.color = '   ';
  assert.equal(s.color, '');
  assert.equal(s.length, 0);
});

test('removing a single longhand after shorthand expansion preserves siblings', () => {
  const s = makeStyle();
  s.margin = '1px 2px 3px 4px';
  assert.equal(s.removeProperty('margin-top'), '1px');
  assert.equal(s.cssText, 'margin-right: 2px; margin-bottom: 3px; margin-left: 4px');
  assert.equal(s.getPropertyValue('margin'), '');
  assert.equal(s.marginRight, '2px');
  assert.equal(s.marginBottom, '3px');
  assert.equal(s.marginLeft, '4px');
});

test('background shorthand keeps gradient parentheses with commas intact', () => {
  const s = makeStyle();
  s.background = 'linear-gradient(red, blue) no-repeat center / cover';
  assert.equal(s.getPropertyValue('background-image'), 'linear-gradient(red, blue)');
  assert.equal(s.backgroundRepeat, 'no-repeat');
  assert.equal(s.cssText, 'background: linear-gradient(red, blue) center / cover no-repeat');
});

test('border-radius shorthand with slash serializes back through cssText', () => {
  const s = makeStyle();
  s.borderRadius = '10px 20px / 5px';
  assert.equal(s.getPropertyValue('border-radius'), '10px 20px / 5px');
  assert.ok(s.cssText.includes('border-top-left-radius: 10px 5px'));
});
