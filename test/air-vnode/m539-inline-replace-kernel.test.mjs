/**
 * M539 inline kernel routing for the attribute-path style replacement tests.
 *
 * Self-contained Node suite (no cargo): instantiates the committed
 * `crates/audit-style-kernel/dist-inline-parse/audit_style_kernel.wasm` and
 * pins that, with an inline core provider bound:
 *   1. `el.setAttribute('style', ...)` routes through
 *      `VStyleDeclaration._replaceFromAttributeValue` -> `adapter.parseCssText`
 *      directly (no JS `parseStyleTextToEntries` pre-parse), producing entries
 *      identical to the kernel's own `[name, value, prio]` triples with
 *      shorthands expanded by the kernel;
 *   2. `_replaceEntries` (cloneNode path) serializes `[name, value, prio]`
 *      triples into declaration text and hands it to the kernel (no JS
 *      shorthand expansion / validation), prio `'important'` / `''` /
 *      undefined / `'!important'` never emit `!!important`;
 *   3. `removeAttribute('style')` clears via `_replaceEntries([])` with the
 *      kernel authoritative (entries `[]`, cssText `''`);
 *   4. `_onChange` observer semantics stay identical to the unbound legacy
 *      path (zero extra `_onChange` calls on attribute replace / remove /
 *      clone / direct `_replaceEntries`);
 *   5. kernel failures fail closed: typed `InlineCoreAdapterError` propagates
 *      out of `setAttribute` / `cloneNode`, entries stay untouched and no JS
 *      parser fallback runs;
 *   6. the unbound path keeps the exact legacy JS parse + expansion behavior.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  INLINE_CORE_ADAPTER_ERROR,
  INLINE_CORE_ADAPTER_NAME,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-style-kernel/dist-inline-parse/audit_style_kernel.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const ex = new WebAssembly.Instance(wasmModule, {}).exports;
const binding = { exports: ex, memory: ex.memory };

const SAMPLE_CSS = 'margin: 1px 2px; color: red; unknown-prop: 3px; width: bad-value';
const SAMPLE_ENTRIES = [
  ['marginTop', '1px', ''],
  ['marginRight', '2px', ''],
  ['marginBottom', '1px', ''],
  ['marginLeft', '2px', ''],
  ['color', 'red', ''],
  ['unknownProp', '3px', ''],
];
const SAMPLE_ATTR = 'margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px; color: red; unknown-prop: 3px';
const COMPOUND_CSS = 'border: 1px solid red; padding: 4px 8px !important';

afterEach(() => {
  setInlineCoreAdapterProvider(null);
});

function makeElement() {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return el;
}

/** Binding whose `air_style_inline_parse_css_text` export counts kernel calls. */
function makeSpyBinding() {
  const counts = { parseCssText: 0 };
  const wrapped = {
    ...ex,
    air_style_inline_parse_css_text(ptr, len) {
      counts.parseCssText += 1;
      return ex.air_style_inline_parse_css_text(ptr, len);
    },
  };
  return { binding: { exports: wrapped, memory: ex.memory }, counts };
}

/** Adapter double that records the CSS text it receives and returns fixed entries. */
function makeTrapAdapter(entries = [['trapProp', 'trapValue', 'important']]) {
  const calls = { parseCssText: [], expandNewProperty: 0 };
  const adapter = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: 1,
    parseCssText(text) {
      calls.parseCssText.push(String(text));
      return entries;
    },
    expandNewProperty() { calls.expandNewProperty += 1; return { invalid: false, entries: [] }; },
    validateLonghand() { return true; },
  };
  return { adapter, calls };
}

function expectAdapterError(fn, code, label) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof InlineCoreAdapterError, `${label}: expected InlineCoreAdapterError, got ${err && err.name}`);
    assert.equal(err.code, code, `${label}: error code ${err.code} != ${code}`);
    return true;
  });
}

test('M539 unbound: setAttribute/removeAttribute/_replaceEntries keep legacy JS behavior', () => {
  const el = makeElement();
  el.setAttribute('style', SAMPLE_CSS);
  assert.deepEqual(el.style._entriesArray(), SAMPLE_ENTRIES);
  assert.equal(el.style.cssText, SAMPLE_ATTR);
  assert.equal(el.getAttribute('style'), SAMPLE_ATTR);

  const compound = makeElement();
  compound.setAttribute('style', COMPOUND_CSS);
  assert.deepEqual(compound.style._entriesArray(), [
    ['borderTopWidth', '1px', ''],
    ['borderTopStyle', 'solid', ''],
    ['borderTopColor', 'red', ''],
    ['borderRightWidth', '1px', ''],
    ['borderRightStyle', 'solid', ''],
    ['borderRightColor', 'red', ''],
    ['borderBottomWidth', '1px', ''],
    ['borderBottomStyle', 'solid', ''],
    ['borderBottomColor', 'red', ''],
    ['borderLeftWidth', '1px', ''],
    ['borderLeftStyle', 'solid', ''],
    ['borderLeftColor', 'red', ''],
    ['paddingTop', '4px', 'important'],
    ['paddingRight', '8px', 'important'],
    ['paddingBottom', '4px', 'important'],
    ['paddingLeft', '8px', 'important'],
  ]);

  const direct = makeElement();
  direct.style._replaceEntries([
    ['margin', '1px 2px', 'important'],
    ['width', 'bad-value', ''],
    ['color', 'red', ''],
  ]);
  assert.deepEqual(direct.style._entriesArray(), [
    ['marginTop', '1px', 'important'],
    ['marginRight', '2px', 'important'],
    ['marginBottom', '1px', 'important'],
    ['marginLeft', '2px', 'important'],
    ['color', 'red', ''],
  ]);

  direct.removeAttribute('style');
  assert.deepEqual(direct.style._entriesArray(), []);
  assert.equal(direct.style.cssText, '');
  assert.equal(direct.getAttribute('style'), null);
});

test('M539 bound: setAttribute(style) routes through kernel parseCssText with exact triple parity', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const expected = createInlineCoreAdapter(binding).parseCssText(SAMPLE_CSS);
  const el = makeElement();
  el.setAttribute('style', SAMPLE_CSS);
  assert.equal(counts.parseCssText, 1, 'setAttribute(style) must issue exactly one kernel parse');
  assert.deepEqual(el.style._entriesArray(), expected);
  assert.deepEqual(el.style._entriesArray(), SAMPLE_ENTRIES);
  assert.equal(el.getAttribute('style'), SAMPLE_ATTR);
  assert.equal(el.style.getPropertyValue('margin'), '1px 2px');
  assert.equal(el.style.getPropertyValue('width'), '');

  const compound = makeElement();
  compound.setAttribute('style', COMPOUND_CSS);
  assert.equal(counts.parseCssText, 2);
  const expectedCompound = createInlineCoreAdapter(binding).parseCssText(COMPOUND_CSS);
  assert.deepEqual(compound.style._entriesArray(), expectedCompound);
  assert.equal(compound.style.length, 16);
  assert.equal(compound.style.getPropertyValue('borderTopColor'), 'red');
  assert.equal(compound.style.getPropertyValue('paddingLeft'), '8px');
  assert.equal(compound.style.getPropertyPriority('paddingLeft'), 'important');
  assert.equal(compound.style.getPropertyValue('padding'), '4px 8px');
  assert.equal(compound.getAttribute('style'), compound.style.cssText);
});

test('M539 bound: JS shorthand expansion is bypassed for setAttribute/_replaceEntries/clone', () => {
  const { adapter, calls } = makeTrapAdapter();
  setInlineCoreAdapterProvider(adapter);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  assert.deepEqual(el.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 1);
  assert.equal(calls.expandNewProperty, 0, 'attribute path must never call JS expansion');

  el.style._replaceEntries([['margin', '3px 4px', ''], ['width', 'bad-value', '']]);
  assert.deepEqual(el.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 2);
  assert.equal(calls.expandNewProperty, 0);

  const clone = el.cloneNode(true);
  assert.deepEqual(clone.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 3);
  assert.equal(calls.expandNewProperty, 0);
  assert.equal(calls.parseCssText[0], 'margin: 1px 2px; color: red', 'raw attribute text must reach the kernel unparsed');
});

test('M539 bound: _replaceEntries serializes [name,value,prio] triples without !!important', () => {
  const { adapter, calls } = makeTrapAdapter([]);
  setInlineCoreAdapterProvider(adapter);

  const el = makeElement();
  el.style._replaceEntries([
    null,
    [undefined, 'x', ''],
    ['margin', '1px 2px', 'important'],
    ['color', 'red', ''],
    ['padding', '3px', undefined],
    ['--Custom', '5px', 'IMPORTANT'],
    ['borderTop', '1px solid red', '!important'],
    ['marginTop', '9px', ''],
  ]);
  assert.deepEqual(el.style._entriesArray(), []);
  assert.equal(calls.parseCssText.length, 1);
  const text = calls.parseCssText[0];
  assert.equal(text, 'margin: 1px 2px !important; color: red; padding: 3px; --Custom: 5px !important; border-top: 1px solid red !important; margin-top: 9px');
  assert.equal(text.includes('!!important'), false, 'priority must never be double-banged');
  assert.equal(text.includes('!important !important'), false);
});

test('M539 bound: cloneNode routes _replaceEntries through kernel and normalizes cleanly', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const source = makeElement();
  source.setAttribute('style', COMPOUND_CSS);
  const sourceEntries = source.style._entriesArray();
  assert.equal(counts.parseCssText, 1);

  const deepClone = source.cloneNode(true);
  assert.deepEqual(deepClone.style._entriesArray(), sourceEntries);
  assert.equal(deepClone.getAttribute('style'), source.getAttribute('style'));
  assert.ok(counts.parseCssText > 1, 'cloneNode must invoke the kernel parse');
  const afterDeep = counts.parseCssText;

  const shallowClone = source.cloneNode(false);
  assert.deepEqual(shallowClone.style._entriesArray(), sourceEntries);
  assert.ok(counts.parseCssText > afterDeep, 'shallow cloneNode must invoke the kernel parse');

  // Element created while unbound, then cloned after a provider is bound:
  // the clone's _replaceEntries runs through the kernel and normalizes.
  setInlineCoreAdapterProvider(null);
  const unboundSource = makeElement();
  unboundSource.setAttribute('style', 'margin: 1px 2px; color: red; width: bad-value');
  assert.deepEqual(unboundSource.style._entriesArray(), [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
    ['color', 'red', ''],
  ]);
  setInlineCoreAdapterProvider(spyBinding);
  const before = counts.parseCssText;
  const boundClone = unboundSource.cloneNode(false);
  assert.ok(counts.parseCssText > before);
  assert.deepEqual(boundClone.style._entriesArray(), unboundSource.style._entriesArray());
  assert.equal(boundClone.getAttribute('style'), unboundSource.getAttribute('style'));
});

test('M539 bound: removeAttribute(style) clears via kernel _replaceEntries([])', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  const before = counts.parseCssText;
  el.removeAttribute('style');
  assert.ok(counts.parseCssText > before, 'removeAttribute(style) must run the kernel parse for []');
  assert.deepEqual(el.style._entriesArray(), []);
  assert.equal(el.style.cssText, '');
  assert.equal(el.style.length, 0);
  assert.equal(el.getAttribute('style'), null);
});

test('M539 bound/unbound: _onChange observer counts match for attribute replace/remove/clone', () => {
  const run = (provider) => {
    setInlineCoreAdapterProvider(provider);
    const el = makeElement();
    let onChanges = 0;
    el.style._onChange = () => { onChanges += 1; };
    el.setAttribute('style', SAMPLE_CSS);
    el.removeAttribute('style');
    el.setAttribute('style', COMPOUND_CSS);
    const clone = el.cloneNode(true);
    el.style._replaceEntries([['margin', '1px 2px', '']]);
    const direct = el.style._entriesArray();
    const attr = el.getAttribute('style');
    const cssText = el.style.cssText;
    const cloneEntries = clone.style._entriesArray();
    return { onChanges, direct, attr, cssText, cloneEntries };
  };

  const unbound = run(null);
  const bound = run(binding);
  assert.equal(unbound.onChanges, 0);
  assert.equal(bound.onChanges, 0);
  assert.equal(bound.onChanges, unbound.onChanges);
  assert.deepEqual(bound.direct, unbound.direct);
  assert.equal(bound.attr, unbound.attr);
  assert.equal(bound.cssText, unbound.cssText);
  assert.deepEqual(bound.cloneEntries, unbound.cloneEntries);
});

test('M539 fail-closed: kernel failures on setAttribute/clone/remove throw typed errors without JS fallback', () => {
  const statusCases = [
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ];
  for (const [status, code] of statusCases) {
    const wrapped = { ...ex, air_style_inline_parse_css_text: () => status };
    setInlineCoreAdapterProvider({ exports: wrapped, memory: wrapped.memory });

    const el = makeElement();
    expectAdapterError(() => el.setAttribute('style', 'color: red'), code, `setAttribute status ${status}`);
    assert.deepEqual(el.style._entriesArray(), [], 'failed setAttribute must not fall back to JS parse');

    el.style._entries = [['color', 'blue', '']];
    expectAdapterError(() => el.cloneNode(false), code, `cloneNode status ${status}`);
    expectAdapterError(() => el.style._replaceEntries([['color', 'red', '']]), code, `_replaceEntries status ${status}`);
    assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']], 'entries must stay untouched on failure');
    expectAdapterError(() => el.removeAttribute('style'), code, `removeAttribute status ${status}`);
    assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']], 'removeAttribute failure must not clear via JS');
  }

  // Throwing kernel export propagates (never swallowed, never JS fallback).
  const throwing = { ...ex, air_style_inline_parse_css_text: () => { throw new Error('kernel boom'); } };
  setInlineCoreAdapterProvider({ exports: throwing, memory: throwing.memory });
  const el = makeElement();
  assert.throws(() => el.setAttribute('style', 'color: red'), /kernel boom/);
  assert.deepEqual(el.style._entriesArray(), []);

  // Invalid bound provider binding fails closed with a typed adapter error.
  setInlineCoreAdapterProvider({ exports: {}, memory: ex.memory });
  const el2 = makeElement();
  expectAdapterError(
    () => el2.setAttribute('style', 'color: red'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'invalid provider binding',
  );
  assert.deepEqual(el2.style._entriesArray(), []);
});
