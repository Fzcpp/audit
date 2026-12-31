/**
 * M539 inline kernel routing for the attribute-path style replacement tests
 * (modernized for M571 kernel-only CSSOM).
 *
 * Self-contained Node suite (no cargo): instantiates the committed unified core
 * `crates/audit-core/dist-v5/audit_core.wasm` (full inline-parse-ext surface)
 * and pins that, with an inline core provider bound:
 *   1. `el.setAttribute('style', ...)` routes through
 *      `VStyleDeclaration._replaceFromAttributeValue` -> `adapter.parseCssText`
 *      directly (raw attribute text reaches the kernel unparsed), producing
 *      entries identical to the kernel's own `[name, value, prio]` triples with
 *      shorthands expanded and invalid declarations dropped by the kernel;
 *   2. `_replaceEntries` (cloneNode / importNode path) calls
 *      `adapter.expandNewProperty` PER ENTRY (kernel `set_property`), never
 *      re-serializing stored triples into CSS text — stored values containing
 *      `!important`, `;`, CSS comment openers, unterminated quotes or trailing
 *      backslash survive cloneNode/importNode verbatim (M539 r1 P1 rows);
 *   3. `removeAttribute('style')` clears via `_replaceEntries([])` (entries
 *      `[]`, cssText `''`, no CSS text parse / per-entry expansion, adapter
 *      still resolved fail-closed);
 *   4. `_onChange` observer semantics stay unchanged on attribute replace /
 *      remove / clone / direct `_replaceEntries` (zero `_onChange` calls);
 *   5. kernel failures fail closed: typed `InlineCoreAdapterError` propagates
 *      out of `setAttribute` / `cloneNode` / `_replaceEntries`, entries stay
 *      untouched and no JS parser fallback runs;
 *   6. unbound usage and plain 12-export `dist-inline-parse` bindings lacking
 *      `air_style_inline_serialize_entries` fail closed with typed
 *      `InlineCoreAdapterError` (`MISSING_EXPORTS`) instead of falling back to JS.
 */

import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  INLINE_CORE_ADAPTER_ERROR,
  INLINE_CORE_ADAPTER_NAME,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createVirtualDocument,
  parseStyleTextToEntries,
  serializeStyleEntries,
} from '../../src/air-vnode/index.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const PLAIN_WASM_URL = new URL('../../crates/audit-style-kernel/dist-inline-parse/audit_style_kernel.wasm', import.meta.url);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(WASM_URL))));
const ex = new WebAssembly.Instance(wasmModule, {}).exports;
const binding = { exports: ex, memory: ex.memory };
const kernelAdapter = createInlineCoreAdapter(binding);

const plainInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(PLAIN_WASM_URL)))),
  {},
);
const plainEx = plainInstance.exports;
const plainBinding = { exports: plainEx, memory: plainEx.memory };

const previousProvider = getInlineCoreAdapterProvider();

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

before(() => {
  setInlineCoreAdapterProvider(binding);
});

afterEach(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function makeElement(doc = createVirtualDocument()) {
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return el;
}

/**
 * Binding whose kernel exports count calls on the dist-v5 core:
 *   - `parseCssText`: `air_style_inline_parse_css_text` with a non-empty span;
 *   - `parseCssTextClear`: the `(0, 0)` clear call issued by `expandNewProperty`
 *     and `serializeEntries`;
 *   - `setProperty`: `air_style_inline_set_property` (per-entry expand / serialize);
 *   - `serializeEntries`: `air_style_inline_serialize_entries` (cssText getter).
 */
function makeSpyBinding() {
  const counts = { parseCssText: 0, parseCssTextClear: 0, setProperty: 0, serializeEntries: 0 };
  const wrapped = {
    ...ex,
    air_style_inline_parse_css_text(ptr, len) {
      if (ptr === 0 && len === 0) counts.parseCssTextClear += 1;
      else counts.parseCssText += 1;
      return ex.air_style_inline_parse_css_text(ptr, len);
    },
    air_style_inline_set_property(nPtr, nLen, vPtr, vLen, pPtr, pLen) {
      counts.setProperty += 1;
      return ex.air_style_inline_set_property(nPtr, nLen, vPtr, vLen, pPtr, pLen);
    },
    air_style_inline_serialize_entries() {
      counts.serializeEntries += 1;
      return ex.air_style_inline_serialize_entries();
    },
  };
  return { binding: { exports: wrapped, memory: ex.memory }, counts };
}

/** Adapter double that records calls and delegates serializeEntries to the real kernel. */
function makeTrapAdapter(entries = [['trapProp', 'trapValue', 'important']]) {
  const calls = { parseCssText: [], expandNewProperty: [], serializeEntries: [] };
  const adapter = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: 1,
    parseCssText(text) {
      calls.parseCssText.push(String(text));
      return entries.map((e) => [...e]);
    },
    expandNewProperty(name, value, priority) {
      calls.expandNewProperty.push([name, value, priority]);
      return { invalid: false, entries: entries.map((e) => [...e]) };
    },
    validateLonghand() { return true; },
    serializeEntries(serializeInput) {
      calls.serializeEntries.push(serializeInput.map((e) => [...e]));
      return kernelAdapter.serializeEntries(serializeInput);
    },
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

test('M539 unbound: CSSOM setAttribute/removeAttribute/clone/_replaceEntries/cssText fail closed with MISSING_EXPORTS', () => {
  setInlineCoreAdapterProvider(null);

  const el = makeElement();
  expectAdapterError(
    () => el.setAttribute('style', SAMPLE_CSS),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound setAttribute',
  );
  assert.deepEqual(el.style._entriesArray(), [], 'failed unbound setAttribute must not parse via JS');
  assert.equal(el.getAttribute('style'), SAMPLE_CSS, 'nodes.mjs stores raw attribute before kernel parse throws');

  setInlineCoreAdapterProvider(binding);
  el.setAttribute('style', 'color: blue');
  assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']]);

  setInlineCoreAdapterProvider(null);
  expectAdapterError(
    () => el.style._replaceEntries([['margin', '1px 2px', '']]),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound _replaceEntries',
  );
  expectAdapterError(
    () => el.style._replaceEntries([]),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound _replaceEntries([]) still resolves adapter fail-closed',
  );
  assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']]);

  expectAdapterError(
    () => el.removeAttribute('style'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound removeAttribute',
  );
  assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']], 'unbound removeAttribute failure must not clear via JS');

  expectAdapterError(() => el.cloneNode(true), INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'unbound cloneNode');
  expectAdapterError(
    () => createVirtualDocument().importNode(el, true),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound importNode',
  );
  expectAdapterError(() => el.style.cssText, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'unbound cssText getter');
  expectAdapterError(
    () => parseStyleTextToEntries(SAMPLE_CSS),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'unbound parseStyleTextToEntries',
  );
});

test('M539 bound: setAttribute(style) routes through kernel parseCssText with exact triple parity', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const expected = kernelAdapter.parseCssText(SAMPLE_CSS);
  const el = makeElement();
  el.setAttribute('style', SAMPLE_CSS);
  assert.equal(counts.parseCssText, 1, 'setAttribute(style) must issue exactly one kernel parse');
  assert.equal(counts.parseCssTextClear, 1, 'attribute normalization serializeEntries clears kernel state once');
  assert.equal(counts.setProperty, SAMPLE_ENTRIES.length, 'attribute normalization serializes parsed longhands via kernel set_property');
  assert.equal(counts.serializeEntries, 1, 'attribute normalization serializes via kernel serializeEntries');
  assert.deepEqual(el.style._entriesArray(), expected);
  assert.deepEqual(el.style._entriesArray(), SAMPLE_ENTRIES);
  assert.equal(el.getAttribute('style'), SAMPLE_ATTR);
  assert.equal(el.style.cssText, SAMPLE_ATTR);
  assert.equal(el.style.getPropertyValue('margin'), '1px 2px');
  assert.equal(el.style.getPropertyValue('width'), '');
  assert.deepEqual(parseStyleTextToEntries(SAMPLE_CSS), kernelAdapter.parseCssText(SAMPLE_CSS));

  const compound = makeElement();
  const before = counts.parseCssText;
  compound.setAttribute('style', COMPOUND_CSS);
  assert.equal(counts.parseCssText, before + 1);
  const expectedCompound = kernelAdapter.parseCssText(COMPOUND_CSS);
  assert.deepEqual(compound.style._entriesArray(), expectedCompound);
  assert.equal(compound.style.length, 16);
  assert.equal(compound.style.getPropertyValue('borderTopColor'), 'red');
  assert.equal(compound.style.getPropertyValue('paddingLeft'), '8px');
  assert.equal(compound.style.getPropertyPriority('paddingLeft'), 'important');
  assert.equal(compound.style.getPropertyValue('padding'), '4px 8px');
  assert.equal(compound.getAttribute('style'), compound.style.cssText);
});

test('M539 bound: _replaceEntries uses kernel expandNewProperty per entry (JS shorthand expansion bypassed)', () => {
  const { adapter, calls } = makeTrapAdapter();
  setInlineCoreAdapterProvider(adapter);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  assert.deepEqual(el.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.deepEqual(calls.parseCssText, ['margin: 1px 2px; color: red'], 'raw attribute text must reach the kernel unparsed');
  assert.equal(calls.expandNewProperty.length, 0, 'attribute path must never call expandNewProperty');

  el.style._replaceEntries([['margin', '3px 4px', ''], ['width', 'bad-value', '']]);
  assert.deepEqual(el.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 1, '_replaceEntries must not re-serialize entries into CSS text');
  assert.deepEqual(calls.expandNewProperty, [
    ['margin', '3px 4px', ''],
    ['width', 'bad-value', ''],
  ]);

  const clone = el.cloneNode(true);
  assert.deepEqual(clone.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 1, 'cloneNode must not call parseCssText');
  assert.deepEqual(calls.expandNewProperty, [
    ['margin', '3px 4px', ''],
    ['width', 'bad-value', ''],
    ['trapProp', 'trapValue', 'important'],
  ]);
  assert.equal(calls.serializeEntries.length, 1, 'setAttribute normalization serializes through adapter.serializeEntries');
  assert.equal(el.style.cssText, kernelAdapter.serializeEntries([['trapProp', 'trapValue', 'important']]));
  assert.equal(calls.serializeEntries.length, 2, 'cssText getter delegates to adapter.serializeEntries');
});

test('M539 bound: _replaceEntries expands shorthands and merges with position semantics', () => {
  setInlineCoreAdapterProvider(binding);

  const el = makeElement();
  el.style._replaceEntries([
    null,
    [undefined, 'x', ''],
    ['margin', '1px 2px', ''],
    ['color', 'red', ''],
    ['width', 'bad-value', ''],
    ['--bang', 'red !important', ''],
    ['--semi', 'a;b', ''],
    ['marginTop', '9px', 'important'],
  ]);
  assert.deepEqual(el.style._entriesArray(), [
    ['marginTop', '9px', 'important'],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
    ['color', 'red', ''],
    ['--bang', 'red !important', ''],
    ['--semi', 'a;b', ''],
  ]);

  const priorities = makeElement();
  priorities.style._replaceEntries([
    ['margin', '1px 2px', 'important'],
    ['padding', '3px', undefined],
    ['--Custom', '5px', 'IMPORTANT'],
    ['borderTop', '1px solid red', '!important'],
  ]);
  assert.deepEqual(priorities.style._entriesArray(), [
    ['marginTop', '1px', 'important'],
    ['marginRight', '2px', 'important'],
    ['marginBottom', '1px', 'important'],
    ['marginLeft', '2px', 'important'],
    ['paddingTop', '3px', ''],
    ['paddingRight', '3px', ''],
    ['paddingBottom', '3px', ''],
    ['paddingLeft', '3px', ''],
    ['--Custom', '5px', 'important'],
    // Kernel normalizePriority accepts only trimmed case-insensitive `important`;
    // `!important` normalizes to '' (same as bound setProperty).
    ['borderTopWidth', '1px', ''],
    ['borderTopStyle', 'solid', ''],
    ['borderTopColor', 'red', ''],
  ]);

  const empty = makeElement();
  empty.style._entries = [['color', 'blue', '']];
  empty.style._replaceEntries([['color', '', ''], ['margin', '   ', '']]);
  assert.deepEqual(empty.style._entriesArray(), []);
});

test('M539 bound: cloneNode/importNode preserve lossless custom/unknown values (r1 P1 rows)', () => {
  setInlineCoreAdapterProvider(binding);
  const rows = [
    ['--bang', 'red !important'],
    ['--semi', 'a;b'],
    ['--c', 'a/*x*/b'],
    ['unknown-prop', 'red !important'],
    ['--x', 'trail\\'],
    ['--q', '"abc'],
  ];
  const expectedEntries = [
    [['--bang', 'red !important', '']],
    [['--semi', 'a;b', '']],
    [['--c', 'a/*x*/b', '']],
    [['unknownProp', 'red !important', '']],
    [['--x', 'trail\\', '']],
    [['--q', '"abc', ''], ['color', 'red', '']],
  ];

  for (let i = 0; i < rows.length; i++) {
    const [name, value] = rows[i];
    const doc = createVirtualDocument();
    const el = makeElement(doc);
    el.style.setProperty(name, value);
    if (name === '--q') el.style.setProperty('color', 'red');

    assert.deepEqual(el.style._entriesArray(), expectedEntries[i], `bound source entries for ${name}`);
    assert.deepEqual(el.style._entriesArray(), kernelAdapter.expandNewProperty(name, value, '').entries
      .concat(name === '--q' ? kernelAdapter.expandNewProperty('color', 'red', '').entries : []));

    const clone = el.cloneNode(true);
    assert.deepEqual(clone.style._entriesArray(), el.style._entriesArray(), `clone entries for ${name}`);
    assert.equal(clone.getAttribute('style'), clone.style.cssText, `clone attr/cssText sync for ${name}`);
    assert.equal(clone.getAttribute('style'), el.getAttribute('style'), `clone attr parity for ${name}`);

    const otherDoc = createVirtualDocument();
    const imported = otherDoc.importNode(el, true);
    assert.deepEqual(imported.style._entriesArray(), el.style._entriesArray(), `importNode entries for ${name}`);
    assert.equal(imported.getAttribute('style'), imported.style.cssText, `importNode attr/cssText sync for ${name}`);
    assert.equal(imported.getAttribute('style'), el.getAttribute('style'), `importNode attr parity for ${name}`);
    assert.equal(imported.ownerDocument, otherDoc);
  }
});

test('M539 bound: cloneNode routes _replaceEntries through kernel and normalizes cleanly', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const source = makeElement();
  source.setAttribute('style', COMPOUND_CSS);
  const sourceEntries = source.style._entriesArray();
  assert.equal(counts.parseCssText, 1);
  assert.equal(counts.setProperty, sourceEntries.length, 'setAttribute normalize serializes via kernel set_property');
  const afterAttrSetProperty = counts.setProperty;

  const deepClone = source.cloneNode(true);
  assert.deepEqual(deepClone.style._entriesArray(), sourceEntries);
  assert.equal(deepClone.getAttribute('style'), source.getAttribute('style'));
  assert.equal(counts.setProperty - afterAttrSetProperty, sourceEntries.length, 'cloneNode must invoke kernel set_property per entry');
  assert.equal(counts.parseCssText, 1, 'cloneNode must not re-parse CSS text');
  const afterDeep = counts.setProperty;

  const shallowClone = source.cloneNode(false);
  assert.deepEqual(shallowClone.style._entriesArray(), sourceEntries);
  assert.equal(counts.setProperty, afterDeep + sourceEntries.length, 'shallow cloneNode must invoke kernel set_property per entry');

  // Element created under a separate provider instance, then cloned under spyBinding:
  // the clone's _replaceEntries runs through the currently bound kernel.
  const otherInstance = new WebAssembly.Instance(wasmModule, {});
  setInlineCoreAdapterProvider({ exports: otherInstance.exports, memory: otherInstance.exports.memory });
  const otherSource = makeElement();
  otherSource.setAttribute('style', 'margin: 1px 2px; color: red; width: bad-value');
  assert.deepEqual(otherSource.style._entriesArray(), SAMPLE_ENTRIES.slice(0, 5));

  setInlineCoreAdapterProvider(spyBinding);
  const before = counts.setProperty;
  const boundClone = otherSource.cloneNode(false);
  assert.equal(counts.setProperty, before + otherSource.style.length);
  assert.deepEqual(boundClone.style._entriesArray(), otherSource.style._entriesArray());
  assert.equal(boundClone.getAttribute('style'), otherSource.getAttribute('style'));
});

test('M539 bound: removeAttribute(style) clears entries without JS expansion', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  const before = { ...counts };
  el.removeAttribute('style');
  assert.deepEqual(el.style._entriesArray(), []);
  assert.equal(el.style.length, 0);
  assert.equal(el.getAttribute('style'), null);
  assert.equal(counts.parseCssText, before.parseCssText, 'empty replace must not parse CSS text');
  assert.equal(counts.setProperty, before.setProperty, 'empty replace has no entries to expand');
  assert.equal(counts.serializeEntries, before.serializeEntries, 'removeAttribute clears without serializing');
  assert.equal(el.style.cssText, '');
});

test('M539 bound: _onChange observer counts stay zero and kernel results match across providers', () => {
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

  const viaBinding = run(binding);
  const secondInstance = new WebAssembly.Instance(wasmModule, {}).exports;
  const viaSecondBinding = run({ exports: secondInstance, memory: secondInstance.memory });
  assert.equal(viaBinding.onChanges, 0);
  assert.equal(viaSecondBinding.onChanges, 0);
  assert.deepEqual(viaBinding.direct, viaSecondBinding.direct);
  assert.equal(viaBinding.attr, viaSecondBinding.attr);
  assert.equal(viaBinding.cssText, viaSecondBinding.cssText);
  assert.deepEqual(viaBinding.cloneEntries, viaSecondBinding.cloneEntries);
});

test('M539 fail-closed: kernel faults, invalid provider and plain dist-inline-parse missing serialize ext never fall back to JS', () => {
  const statusCases = [
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ];
  for (const [status, code] of statusCases) {
    const parseWrapped = { ...ex, air_style_inline_parse_css_text: () => status };
    setInlineCoreAdapterProvider({ exports: parseWrapped, memory: parseWrapped.memory });
    const el = makeElement();
    expectAdapterError(() => el.setAttribute('style', 'color: red'), code, `setAttribute status ${status}`);
    assert.deepEqual(el.style._entriesArray(), [], 'failed setAttribute must not fall back to JS parse');

    const setWrapped = { ...ex, air_style_inline_set_property: () => status };
    setInlineCoreAdapterProvider({ exports: setWrapped, memory: setWrapped.memory });
    el.style._entries = [['color', 'blue', '']];
    expectAdapterError(() => el.cloneNode(false), code, `cloneNode status ${status}`);
    expectAdapterError(() => el.style._replaceEntries([['color', 'red', '']]), code, `_replaceEntries status ${status}`);
    assert.deepEqual(el.style._entriesArray(), [['color', 'blue', '']], 'entries must stay untouched on failure');
  }

  const throwing = { ...ex, air_style_inline_parse_css_text: () => { throw new Error('kernel boom'); } };
  setInlineCoreAdapterProvider({ exports: throwing, memory: throwing.memory });
  const el = makeElement();
  assert.throws(() => el.setAttribute('style', 'color: red'), /kernel boom/);
  assert.deepEqual(el.style._entriesArray(), []);

  setInlineCoreAdapterProvider({ exports: {}, memory: ex.memory });
  const el2 = makeElement();
  expectAdapterError(
    () => el2.setAttribute('style', 'color: red'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'invalid provider binding setAttribute',
  );
  assert.deepEqual(el2.style._entriesArray(), []);
  el2.style._entries = [['color', 'blue', '']];
  expectAdapterError(
    () => el2.removeAttribute('style'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'invalid provider binding removeAttribute',
  );
  assert.deepEqual(el2.style._entriesArray(), [['color', 'blue', '']], 'removeAttribute failure must not clear via JS');

  // Plain 12-export dist-inline-parse binding constructs and parses/expands via
  // kernel, but lacks air_style_inline_serialize_entries -> cssText fails closed.
  setInlineCoreAdapterProvider(plainBinding);
  const plainEl = makeElement();
  expectAdapterError(
    () => plainEl.style.setProperty('color', 'red'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'plain binding setProperty onChange attribute serialization',
  );
  assert.equal(plainEl.style.getPropertyValue('color'), 'red');
  assert.deepEqual(plainEl.style._entriesArray(), createInlineCoreAdapter(plainBinding).parseCssText('color: red'));
  expectAdapterError(() => plainEl.style.cssText, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS, 'plain binding cssText getter');
  expectAdapterError(
    () => serializeStyleEntries([['color', 'red', '']]),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'plain binding serializeStyleEntries',
  );

  const plainAttrEl = makeElement();
  expectAdapterError(
    () => plainAttrEl.setAttribute('style', 'color: blue'),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'plain binding setAttribute cssText normalization',
  );
  assert.deepEqual(plainAttrEl.style._entriesArray(), [['color', 'blue', '']], 'kernel parsed entries stored before serialize fails');
});
