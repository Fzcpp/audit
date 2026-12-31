/**
 * M547 cssText serialization through the inline kernel serializer when supported.
 *
 * Self-contained Node suite (no cargo): instantiates the committed unified core
 * `crates/audit-core/dist-v5/audit_core.wasm` (full inline-parse-ext surface),
 * plus a binding derived from it without the `air_style_inline_serialize_*`
 * exports for the missing-ext fail-closed path.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import * as styleModule from '../../src/air-vnode/style.mjs';
import {
  VStyleDeclaration,
  createStyleDeclaration,
  parseStyleTextToEntries,
  serializeStyleEntries,
} from '../../src/air-vnode/style.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

function instantiateExports(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  const bytes = readFileSync(fileURLToPath(url));
  const mod = new WebAssembly.Module(new Uint8Array(bytes));
  return new WebAssembly.Instance(mod, {}).exports;
}

const extExports = instantiateExports('../../crates/audit-core/dist-v5/audit_core.wasm');
const plainExports = { ...extExports };
delete plainExports.air_style_inline_serialize_entries;
delete plainExports.air_style_inline_serialize_result_ptr;
delete plainExports.air_style_inline_serialize_result_len;

const initialProvider = getInlineCoreAdapterProvider();
const restoreProvider = () => setInlineCoreAdapterProvider(initialProvider);

afterEach(restoreProvider);

function makeSpyBinding(baseExports, overrides = {}) {
  const counts = { serialize: 0, setProperty: 0, parseCssText: 0 };
  const wrappedExports = new Proxy({}, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return overrides[prop];
      }
      if (prop === 'air_style_inline_serialize_entries') {
        return () => {
          counts.serialize += 1;
          return baseExports.air_style_inline_serialize_entries();
        };
      }
      if (prop === 'air_style_inline_set_property') {
        const fn = baseExports.air_style_inline_set_property;
        return (...args) => {
          counts.setProperty += 1;
          return fn(...args);
        };
      }
      if (prop === 'air_style_inline_parse_css_text') {
        const fn = baseExports.air_style_inline_parse_css_text;
        return (ptr, len) => {
          if (ptr !== 0 || len !== 0) counts.parseCssText += 1;
          return fn(ptr, len);
        };
      }
      return Reflect.get(baseExports, prop, receiver);
    },
  });
  return { binding: { exports: wrappedExports, memory: baseExports.memory }, counts };
}

test('M547 style.mjs keeps exact 4 named exports and unified core profile matches expectations', () => {
  assert.deepEqual(Object.keys(styleModule).sort(), [
    'VStyleDeclaration',
    'createStyleDeclaration',
    'parseStyleTextToEntries',
    'serializeStyleEntries',
  ]);
  assert.equal(typeof extExports.air_style_inline_serialize_entries, 'function');
  assert.equal(typeof extExports.air_style_inline_serialize_result_ptr, 'function');
  assert.equal(typeof extExports.air_style_inline_serialize_result_len, 'function');
  assert.equal(extExports.air_style_inline_serialize_entries === undefined, false);
  assert.equal(plainExports.air_style_inline_serialize_entries, undefined);
  assert.equal(plainExports.air_style_inline_serialize_result_ptr, undefined);
  assert.equal(plainExports.air_style_inline_serialize_result_len, undefined);
});

test('M547 bound on unified core: cssText uses kernel serializer, round-trips entries, zero state/_onChange mutation', () => {
  try {
    const { binding, counts } = makeSpyBinding(extExports);
    const kernelAdapter = createInlineCoreAdapter(binding);
    setInlineCoreAdapterProvider(binding);

    const inputs = [
      {
        text: 'margin: 1px 2px; color: rgb(1, 2, 3); --x: a;b',
        expectedEntries: [
          ['marginTop', '1px', ''],
          ['marginRight', '2px', ''],
          ['marginBottom', '1px', ''],
          ['marginLeft', '2px', ''],
          ['color', 'rgb(1, 2, 3)', ''],
          ['--x', 'a', ''],
        ],
      },
      {
        text: 'padding: 1px 2px 3px 4px !important; --semi: "a;b"; color: blue',
        expectedEntries: [
          ['paddingTop', '1px', 'important'],
          ['paddingRight', '2px', 'important'],
          ['paddingBottom', '3px', 'important'],
          ['paddingLeft', '4px', 'important'],
          ['--semi', '"a;b"', ''],
          ['color', 'blue', ''],
        ],
      },
      {
        text: 'background: red url("a.png") no-repeat center / cover',
        expectedEntries: kernelAdapter.parseCssText('background: red url("a.png") no-repeat center / cover'),
      },
      {
        text: 'background: linear-gradient(red, blue), url(x.png) 10% 20% / 30px 40px no-repeat fixed padding-box content-box rgb(1, 2, 3)',
        expectedEntries: kernelAdapter.parseCssText('background: linear-gradient(red, blue), url(x.png) 10% 20% / 30px 40px no-repeat fixed padding-box content-box rgb(1, 2, 3)'),
      },
      {
        text: 'border: 1px solid red; border-radius: 4px 8px; font: bold 12px/14px Arial, sans-serif !important',
        expectedEntries: kernelAdapter.parseCssText('border: 1px solid red; border-radius: 4px 8px; font: bold 12px/14px Arial, sans-serif !important'),
      },
    ];

    for (const { text, expectedEntries } of inputs) {
      let onChangeCount = 0;
      const decl = new VStyleDeclaration(() => { onChangeCount += 1; });
      decl.cssText = text;
      assert.deepEqual(decl._entriesArray(), expectedEntries);
      const onChangeAfterWrite = onChangeCount;
      const entriesRef = decl._entries;
      const entriesSnapshot = structuredClone(decl._entriesArray());

      const beforeReads = counts.serialize;
      const first = decl.cssText;
      assert.ok(counts.serialize > beforeReads, 'reading cssText must invoke kernel air_style_inline_serialize_entries');
      const afterFirst = counts.serialize;
      const second = decl.cssText;
      assert.ok(counts.serialize > afterFirst, 'second cssText read must invoke kernel serializer again');
      assert.equal(first, second);
      assert.equal(typeof first, 'string');
      assert.ok(first.length > 0);

      assert.strictEqual(decl._entries, entriesRef, 'cssText getter must not replace _entries array');
      assert.deepEqual(decl._entriesArray(), entriesSnapshot, 'cssText getter must not mutate _entries');
      assert.deepEqual(decl._entriesArray(), expectedEntries);
      assert.equal(onChangeCount, onChangeAfterWrite, 'cssText getter must never call _onChange');

      const desc = Object.getOwnPropertyDescriptor(decl, 'cssText');
      assert.equal(desc.value, first);

      const moduleSerialized = serializeStyleEntries(decl._entriesArray());
      assert.equal(moduleSerialized, first, 'serializeStyleEntries and cssText getter stay consistent');
      assert.equal(counts.serialize > afterFirst + 2 || counts.serialize > beforeReads + 2, true);

      assert.deepEqual(kernelAdapter.parseCssText(first), decl._entriesArray(), 'kernel parseCssText(cssText) reproduces _entries');
      assert.equal(decl.cssText, first, 'cssText stays stable after external kernel parseCssText call');
      assert.deepEqual(decl._entriesArray(), entriesSnapshot);
      assert.equal(onChangeCount, onChangeAfterWrite);
    }
  } finally {
    restoreProvider();
  }
});

test('M547 bound on unified core: element style attribute sync and subsequent writes stay consistent after kernel serialize', () => {
  try {
    const { binding, counts } = makeSpyBinding(extExports);
    setInlineCoreAdapterProvider(binding);
    const doc = createVirtualDocument();
    const el = doc.createElement('div');
    doc.body.appendChild(el);

    el.style.cssText = 'margin: 1px 2px; color: rgb(1, 2, 3); --x: "a;b"; background: url(bg.png) center/cover no-repeat red';
    const snapshot = el.style._entriesArray();
    assert.ok(snapshot.length > 0);

    const before = counts.serialize;
    const css1 = el.style.cssText;
    assert.ok(counts.serialize > before, 'element style.cssText read runs kernel serializer');
    assert.equal(el.getAttribute('style'), css1, 'style attribute synced to serialized cssText');

    el.style.setProperty('color', 'blue', 'important');
    el.style.width = '42px';
    const afterMutations = el.style.cssText;
    assert.equal(el.getAttribute('style'), afterMutations);
    assert.ok(afterMutations.includes('color: blue !important'));
    assert.ok(afterMutations.includes('width: 42px'));
    assert.deepEqual(el.style._entriesArray().slice(0, snapshot.length - 1)[0], snapshot[0]);

    const clone = el.cloneNode(true);
    assert.deepEqual(clone.style._entriesArray(), el.style._entriesArray(), 'cloneNode after cssText reads matches entries');
    assert.equal(clone.style.cssText, el.style.cssText);
    assert.equal(clone.getAttribute('style'), el.getAttribute('style'));
  } finally {
    restoreProvider();
  }
});

test('M547 unbound (provider null): cssText and serializeStyleEntries fail closed with MISSING_EXPORTS (no JS fallback)', () => {
  try {
    const { binding, counts } = makeSpyBinding(extExports);
    setInlineCoreAdapterProvider(binding);
    const decl = createStyleDeclaration();
    decl.cssText = 'margin: 1px 2px; color: rgb(1, 2, 3); --x: a';
    const expected = 'margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px; color: rgb(1, 2, 3); --x: a';
    assert.equal(decl.cssText, expected);
    assert.ok(counts.serialize > 0);

    const snapshot = structuredClone(decl._entriesArray());
    const serializeBefore = counts.serialize;
    setInlineCoreAdapterProvider(null);
    const isMissingExports = (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS;
    assert.throws(() => decl.cssText, isMissingExports);
    assert.throws(() => serializeStyleEntries(decl._entriesArray()), isMissingExports);
    assert.throws(() => serializeStyleEntries([]), isMissingExports);
    assert.throws(() => { decl.cssText = 'color: blue'; }, isMissingExports);
    assert.throws(() => decl.setProperty('color', 'blue'), isMissingExports);
    assert.throws(() => parseStyleTextToEntries('color: blue'), isMissingExports);
    assert.deepEqual(decl._entriesArray(), snapshot, 'unbound failures must leave stored entries untouched');
    assert.equal(counts.serialize, serializeBefore, 'unbound cssText must make zero kernel serialize calls');

    setInlineCoreAdapterProvider(binding);
    assert.equal(decl.cssText, expected);
    assert.ok(counts.serialize > serializeBefore);
  } finally {
    restoreProvider();
  }
});

test('M547 bound to a serialize-less binding (no serialize ext): cssText fails closed with MISSING_EXPORTS while parse works', () => {
  try {
    const plainBinding = { exports: plainExports, memory: plainExports.memory };
    const adapter = createInlineCoreAdapter(plainBinding);
    const isMissingExports = (err) => err instanceof InlineCoreAdapterError
      && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS;
    assert.throws(
      () => adapter.serializeEntries([['color', 'red', '']]),
      isMissingExports,
    );

    for (const provider of [plainBinding, createInlineCoreAdapter(plainBinding)]) {
      setInlineCoreAdapterProvider(provider);
      const decl = new VStyleDeclaration();
      const text = 'margin: 1px 2px; color: red !important; border: 1px solid black';
      decl.cssText = text;
      const snapshot = structuredClone(decl._entriesArray());
      assert.ok(snapshot.length > 0);
      assert.deepEqual(adapter.parseCssText(text), snapshot);

      assert.throws(() => decl.cssText, isMissingExports);
      assert.throws(() => Object.getOwnPropertyDescriptor(decl, 'cssText').value, isMissingExports);
      assert.throws(() => serializeStyleEntries(decl._entriesArray()), isMissingExports);
      assert.deepEqual(decl._entriesArray(), snapshot);

      // setProperty still expands via the 12-export inline kernel.
      decl.setProperty('width', '10px');
      assert.equal(decl.getPropertyValue('width'), '10px');
      assert.throws(() => decl.cssText, isMissingExports);
    }

    const partial = { ...plainExports };
    partial.air_style_inline_serialize_entries = extExports.air_style_inline_serialize_entries;
    setInlineCoreAdapterProvider({ exports: partial, memory: plainExports.memory });
    const partialDecl = new VStyleDeclaration();
    partialDecl.cssText = 'margin: 1px 2px; color: red';
    const partialSnapshot = structuredClone(partialDecl._entriesArray());
    assert.throws(() => partialDecl.cssText, isMissingExports);
    assert.deepEqual(partialDecl._entriesArray(), partialSnapshot);
  } finally {
    restoreProvider();
  }
});

test('M547 fail-closed: kernel serialize status errors and thrown faults propagate without JS fallback', () => {
  try {
    const cases = [
      [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
      [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
      [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
      [3, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8],
      [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
    ];

    for (const [status, expectedCode] of cases) {
      const { binding } = makeSpyBinding(extExports, {
        air_style_inline_serialize_entries: () => status,
      });
      setInlineCoreAdapterProvider(binding);
      let onChangeCalls = 0;
      const decl = new VStyleDeclaration(() => { onChangeCalls += 1; });
      decl.cssText = 'color: red; margin-top: 5px';
      const entriesBefore = structuredClone(decl._entriesArray());
      const onChangeBefore = onChangeCalls;

      for (const read of [
        () => decl.cssText,
        () => Object.getOwnPropertyDescriptor(decl, 'cssText').value,
        () => serializeStyleEntries(decl._entriesArray()),
      ]) {
        assert.throws(read, (err) => {
          assert.ok(err instanceof InlineCoreAdapterError, `expected InlineCoreAdapterError, got ${err && err.name}`);
          assert.equal(err.code, expectedCode, `status ${status} maps to ${expectedCode}, got ${err.code}`);
          assert.equal(err.kernelStatus, status);
          return true;
        });
      }
      assert.deepEqual(decl._entriesArray(), entriesBefore, 'failed cssText serialization must leave _entries untouched');
      assert.equal(onChangeCalls, onChangeBefore, 'failed cssText serialization must not fire _onChange');
    }

    const boom = new Error('kernel serialize trap boom');
    const { binding: throwingBinding } = makeSpyBinding(extExports, {
      air_style_inline_serialize_entries: () => { throw boom; },
    });
    setInlineCoreAdapterProvider(throwingBinding);
    const throwDecl = new VStyleDeclaration();
    throwDecl.cssText = 'color: red';
    assert.throws(() => throwDecl.cssText, (err) => err === boom, 'non-status kernel exception must propagate verbatim');

    const setPropertyFail = makeSpyBinding(extExports, {
      air_style_inline_set_property: () => 4,
    });
    setInlineCoreAdapterProvider(setPropertyFail.binding);
    const stageDecl = new VStyleDeclaration();
    stageDecl._entries = [['color', 'red', '']];
    assert.throws(
      () => stageDecl.cssText,
      (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
      'staging failure must fail closed with typed error',
    );
    assert.deepEqual(stageDecl._entries, [['color', 'red', '']]);
  } finally {
    restoreProvider();
  }
});
