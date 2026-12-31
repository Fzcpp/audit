import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseCssTextToRules } from '../../src/air-assembly/css-text.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseKeyframes = (text) => valueCoreAdapter.parseKeyframes(text);
let priorValueProvider = null;

before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
});

const VP = { width: 800, height: 600 };

let nextId = 1;
function el(tagName, opts = {}) {
  const node = {
    nodeId: nextId++,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: opts.className || '',
    attributes: {},
    style: {},
    flags: 0,
  };
  return node;
}
function doc(children) {
  const root = {
    nodeId: nextId++, tagName: '#DOCUMENT', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0,
  };
  for (const child of children) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}

test('m641 @supports recurses: nested rules keep enclosing media', () => {
  const parsed = parseCssTextToRules('@supports (display: grid) { .a { color: red; } }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].selector, '.a');
  assert.equal(parsed.rules[0].media, null);
  assert.equal(parsed.skippedRules, 0);
});

test('m641 @keyframes inside @supports are captured', () => {
  const parsed = parseCssTextToRules('@supports (display: grid) { @keyframes pop { from { opacity: 0; } to { opacity: 1; } } }');
  assert.equal(parsed.keyframes.length, 1);
  assert.equal(parsed.keyframes[0].name, 'pop');
  assert.deepEqual(parsed.keyframes[0].frames.map((f) => f.offset), [0, 1]);
  assert.equal(parsed.skippedRules, 0);
});

test('m641 @supports inside @media keeps the media query on nested rules', () => {
  const parsed = parseCssTextToRules('@media (min-width: 100px) { @supports (display: grid) { .a { color: red; } @keyframes pop { to { opacity: 1; } } } }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].media, '(min-width: 100px)');
  assert.equal(parsed.keyframes.length, 1);
  assert.equal(parsed.skippedRules, 0);
});

test('m641 @media inside @supports keeps the media query on nested rules', () => {
  const parsed = parseCssTextToRules('@supports (display: grid) { @media (min-width: 100px) { .a { color: red; } } }');
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].media, '(min-width: 100px)');
  assert.equal(parsed.skippedRules, 0);
});

test('m641 @supports without condition or closing brace is skipped and counted', () => {
  const noQuery = parseCssTextToRules('@supports { .a { color: red; } }');
  assert.equal(noQuery.rules.length, 0);
  assert.equal(noQuery.skippedRules, 1);
  assert.match(noQuery.parseErrors.join(' '), /@supports without condition/);
  const unclosed = parseCssTextToRules('@supports (display: grid) { .a { color: red; }');
  assert.equal(unclosed.rules.length, 0, 'unclosed @supports is dropped like unclosed @media');
  assert.equal(unclosed.skippedRules, 1);
  assert.match(unclosed.parseErrors.join(' '), /@supports block missing closing brace/);
});

test('m641 @supports not/selector conditions recurse without evaluation', () => {
  for (const css of [
    '@supports not (display: grid) { .a { color: red; } }',
    '@supports selector(.a) { .a { color: red; } }',
  ]) {
    const parsed = parseCssTextToRules(css);
    assert.equal(parsed.rules.length, 1, css);
    assert.equal(parsed.skippedRules, 0, css);
  }
});

test('m641 @-o-keyframes captured by css-text and parseKeyframes', () => {
  const parsed = parseCssTextToRules('@-o-keyframes pop { to { opacity: 1; } }');
  assert.equal(parsed.keyframes.length, 1);
  assert.equal(parsed.keyframes[0].name, 'pop');
  assert.equal(parsed.skippedRules, 0);
  const direct = parseKeyframes('@-o-keyframes pop { to { opacity: 1; } }');
  assert.equal(direct.length, 1);
  assert.equal(direct[0].name, 'pop');
});

test('m641 compileCssTextsToRules counts @supports-nested keyframes', () => {
  const compiled = compileCssTextsToRules(['@supports (display: grid) { @keyframes pop { to { opacity: 1; } } .a { color: red; } }']);
  assert.equal(compiled.stats.keyframesCount, 1);
  assert.equal(compiled.stats.ruleCount, 1);
  assert.equal(compiled.stats.skippedRules, 0);
});

test('m641 resolver normalizes -o- animation/transition properties', () => {
  const a = el('div', { className: 'a' });
  const r = createKernelTestHarness([{
    selector: '.a',
    declarations: { '-o-animation': 'pop 1s', '-o-animation-duration': '5s', '-o-transition': 'opacity 2s' },
  }]);
  try {
    r.resolveTree(doc([a]), { viewport: VP });
    const style = r.getAnimationStyle(a);
    assert.equal(style.animations.name, 'pop');
    assert.equal(style.animations.duration, 5);
    assert.equal(style.transitions.property, 'opacity');
    assert.equal(style.transitions.duration, 2);
  } finally {
    r.dispose();
  }
});
