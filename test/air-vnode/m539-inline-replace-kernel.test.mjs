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
 *   2. `_replaceEntries` (cloneNode / importNode path) calls
 *      `adapter.expandNewProperty` PER ENTRY (kernel `set_property`), never
 *      re-serializing stored triples into CSS text — stored values containing
 *      `!important`, `;`, CSS comment openers, unterminated quotes or trailing
 *      backslash survive cloneNode/importNode verbatim (M539 r1 P1 rows);
 *   3. `removeAttribute('style')` clears via `_replaceEntries([])` (entries
 *      `[]`, cssText `''`, no JS expansion, adapter still resolved fail-closed);
 *   4. `_onChange` observer semantics stay identical to the unbound legacy
 *      path (zero extra `_onChange` calls on attribute replace / remove /
 *      clone / direct `_replaceEntries`);
 *   5. kernel failures fail closed: typed `InlineCoreAdapterError` propagates
 *      out of `setAttribute` / `cloneNode` / `_replaceEntries`, entries stay
 *      untouched and no JS parser fallback runs;
 *   6. the unbound path keeps the exact legacy JS parse + expansion behavior,
 *      and bound clone/import results are byte-identical to the unbound ones.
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

function makeElement(doc = createVirtualDocument()) {
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  return el;
}

/**
 * Binding whose kernel exports count calls:
 *   - `parseCssText`: `air_style_inline_parse_css_text` with a non-empty span
 *     (real CSS text parse, used by setAttribute);
 *   - `parseCssTextClear`: the `(0, 0)` clear call that `expandNewProperty`
 *     issues before each `set_property`;
 *   - `setProperty`: `air_style_inline_set_property` (used by
 *     `expandNewProperty`, i.e. the per-entry `_replaceEntries` path).
 */
function makeSpyBinding() {
  const counts = { parseCssText: 0, parseCssTextClear: 0, setProperty: 0 };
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
  };
  return { binding: { exports: wrapped, memory: ex.memory }, counts };
}

/** Adapter double that records every call and returns fixed entries. */
function makeTrapAdapter(entries = [['trapProp', 'trapValue', 'important']]) {
  const calls = { parseCssText: [], expandNewProperty: [] };
  const adapter = {
    name: INLINE_CORE_ADAPTER_NAME,
    abiVersion: 1,
    parseCssText(text) {
      calls.parseCssText.push(String(text));
      return entries;
    },
    expandNewProperty(name, value, priority) {
      calls.expandNewProperty.push([name, value, priority]);
      return { invalid: false, entries: [['trapProp', 'trapValue', 'important']] };
    },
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
  assert.equal(counts.setProperty, 0, 'attribute path must not use per-entry set_property');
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

test('M539 bound: _replaceEntries uses kernel expandNewProperty per entry (JS shorthand expansion bypassed)', () => {
  const { adapter, calls } = makeTrapAdapter();
  setInlineCoreAdapterProvider(adapter);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  assert.deepEqual(el.style._entriesArray(), [['trapProp', 'trapValue', 'important']]);
  assert.equal(calls.parseCssText.length, 1);
  assert.equal(calls.parseCssText[0], 'margin: 1px 2px; color: red', 'raw attribute text must reach the kernel unparsed');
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
});

test('M539 bound: _replaceEntries expands shorthands and merges with legacy position semantics', () => {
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

  // Empty values clear/skip exactly like legacy (`v === ''` continue).
  const empty = makeElement();
  empty.style._entries = [['color', 'blue', '']];
  empty.style._replaceEntries([['color', '', ''], ['margin', '   ', '']]);
  assert.deepEqual(empty.style._entriesArray(), []);
});

test('M539 bound: cloneNode/importNode preserve lossless custom/unknown values (r1 P1 rows)', () => {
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
    const setup = (provider) => {
      setInlineCoreAdapterProvider(provider);
      const doc = createVirtualDocument();
      const el = makeElement(doc);
      el.style.setProperty(name, value);
      if (name === '--q') el.style.setProperty('color', 'red');
      return { doc, el };
    };

    const bound = setup(binding);
    assert.deepEqual(bound.el.style._entriesArray(), expectedEntries[i], `bound source entries for ${name}`);
    const boundClone = bound.el.cloneNode(true);
    assert.deepEqual(boundClone.style._entriesArray(), bound.el.style._entriesArray(), `bound clone entries for ${name}`);
    assert.equal(boundClone.getAttribute('style'), boundClone.style.cssText, `bound clone attr/cssText sync for ${name}`);
    assert.equal(boundClone.getAttribute('style'), bound.el.getAttribute('style'), `bound clone attr parity for ${name}`);

    const otherDoc = createVirtualDocument();
    const imported = otherDoc.importNode(bound.el, true);
    assert.deepEqual(imported.style._entriesArray(), bound.el.style._entriesArray(), `bound importNode entries for ${name}`);
    assert.equal(imported.getAttribute('style'), imported.style.cssText, `bound importNode attr/cssText sync for ${name}`);
    assert.equal(imported.ownerDocument, otherDoc);

    setInlineCoreAdapterProvider(null);
    const unbound = setup(null);
    const unboundClone = unbound.el.cloneNode(true);
    assert.deepEqual(bound.el.style._entriesArray(), unbound.el.style._entriesArray(), `bound/unbound source parity for ${name}`);
    assert.deepEqual(boundClone.style._entriesArray(), unboundClone.style._entriesArray(), `bound/unbound clone parity for ${name}`);
    assert.equal(boundClone.getAttribute('style'), unboundClone.getAttribute('style'), `bound/unbound clone attr parity for ${name}`);
  }
});

test('M539 bound: cloneNode routes _replaceEntries through kernel and normalizes cleanly', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const source = makeElement();
  source.setAttribute('style', COMPOUND_CSS);
  const sourceEntries = source.style._entriesArray();
  assert.equal(counts.parseCssText, 1);
  assert.equal(counts.setProperty, 0);

  const deepClone = source.cloneNode(true);
  assert.deepEqual(deepClone.style._entriesArray(), sourceEntries);
  assert.equal(deepClone.getAttribute('style'), source.getAttribute('style'));
  assert.equal(counts.setProperty, sourceEntries.length, 'cloneNode must invoke kernel set_property per entry');
  const afterDeep = counts.setProperty;

  const shallowClone = source.cloneNode(false);
  assert.deepEqual(shallowClone.style._entriesArray(), sourceEntries);
  assert.equal(counts.setProperty, afterDeep + sourceEntries.length, 'shallow cloneNode must invoke kernel set_property per entry');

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
  const before = counts.setProperty;
  const boundClone = unboundSource.cloneNode(false);
  assert.ok(counts.setProperty > before);
  assert.deepEqual(boundClone.style._entriesArray(), unboundSource.style._entriesArray());
  assert.equal(boundClone.getAttribute('style'), unboundSource.getAttribute('style'));
});

test('M539 bound: removeAttribute(style) clears entries without JS expansion', () => {
  const { binding: spyBinding, counts } = makeSpyBinding();
  setInlineCoreAdapterProvider(spyBinding);

  const el = makeElement();
  el.setAttribute('style', 'margin: 1px 2px; color: red');
  const before = { ...counts };
  el.removeAttribute('style');
  assert.deepEqual(el.style._entriesArray(), []);
  assert.equal(el.style.cssText, '');
  assert.equal(el.style.length, 0);
  assert.equal(el.getAttribute('style'), null);
  assert.equal(counts.parseCssText, before.parseCssText, 'empty replace must not parse CSS text');
  assert.equal(counts.setProperty, before.setProperty, 'empty replace has no entries to expand');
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

test('M539 fail-closed: kernel failures on setAttribute/clone/_replaceEntries throw typed errors without JS fallback', () => {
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

  // Throwing kernel export propagates (never swallowed, never JS fallback).
  const throwing = { ...ex, air_style_inline_parse_css_text: () => { throw new Error('kernel boom'); } };
  setInlineCoreAdapterProvider({ exports: throwing, memory: throwing.memory });
  const el = makeElement();
  assert.throws(() => el.setAttribute('style', 'color: red'), /kernel boom/);
  assert.deepEqual(el.style._entriesArray(), []);

  // Invalid bound provider binding fails closed with a typed adapter error,
  // including on removeAttribute (empty replace still resolves the adapter).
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
});
