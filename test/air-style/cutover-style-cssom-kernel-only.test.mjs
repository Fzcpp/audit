/**
 * M571: VStyleDeclaration CSSOM cutover to the inline Rust kernel only (zero JS
 * parser/expansion/validation/serializer fallback).
 *
 * Pure Node suite against committed `crates/audit-core/dist-v5/audit_core.wasm`:
 *   1. Bound CSSOM routes parse/expand/serialize through inline kernel exports
 *      (spy counters > 0) and matches direct `createInlineCoreAdapter` calls;
 *   2. Unbound CSSOM fails closed with typed `InlineCoreAdapterError` on every
 *      CSSOM read/parse/write/replace/serialize path (never silently using JS);
 *   3. Fault injection on inline kernel status exports (LIMIT_EXCEEDED / KERNEL_ERROR,
 *      non-MISSING_EXPORTS) and synthetic adapter stubs throwing MISSING_EXPORTS
 *      (or lacking `serializeEntries`) propagate `InlineCoreAdapterError` out of
 *      `cssText` getters and setters (0 JS fallback);
 *   4. `style.mjs` named exports are identical to base and `style.mjs` source
 *      contains no `style-grammar.mjs` import and no `node:` import.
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
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const STYLE_SOURCE_URL = new URL('../../src/air-vnode/style.mjs', import.meta.url);
const BASE_EXPORT_KEYS = [
  'VStyleDeclaration',
  'createStyleDeclaration',
  'parseStyleTextToEntries',
  'serializeStyleEntries',
];

const initialProvider = getInlineCoreAdapterProvider();
afterEach(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

const baseInstance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(WASM_URL)))), {});
const baseAdapter = createInlineCoreAdapter({ exports: baseInstance.exports, memory: baseInstance.exports.memory });

function makeSpyInstance(overrides = {}) {
  const realExports = baseInstance.exports;
  const counts = {
    parseCssText: 0,
    parseCssTextClear: 0,
    setProperty: 0,
    serializeEntries: 0,
    validateLonghand: 0,
  };
  const wrappedExports = new Proxy({}, {
    get(target, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return overrides[prop];
      }
      if (prop === 'air_style_inline_parse_css_text') {
        return (ptr, len) => {
          if (ptr === 0 && len === 0) counts.parseCssTextClear += 1;
          else counts.parseCssText += 1;
          return realExports.air_style_inline_parse_css_text(ptr, len);
        };
      }
      if (prop === 'air_style_inline_set_property') {
        return (...args) => {
          counts.setProperty += 1;
          return realExports.air_style_inline_set_property(...args);
        };
      }
      if (prop === 'air_style_inline_serialize_entries') {
        return () => {
          counts.serializeEntries += 1;
          return realExports.air_style_inline_serialize_entries();
        };
      }
      if (prop === 'air_style_inline_validate_longhand') {
        return (...args) => {
          counts.validateLonghand += 1;
          return realExports.air_style_inline_validate_longhand(...args);
        };
      }
      return Reflect.get(realExports, prop, receiver);
    },
  });
  const binding = { exports: wrappedExports, memory: realExports.memory };
  const adapter = createInlineCoreAdapter(binding);
  return { adapter, binding, counts };
}

function isTypedInlineError(err, expectedCode = null) {
  if (!(err instanceof InlineCoreAdapterError) || err.name !== 'InlineCoreAdapterError') return false;
  if (expectedCode !== null) return err.code === expectedCode;
  return typeof err.code === 'string' && Object.values(INLINE_CORE_ADAPTER_ERROR).includes(err.code);
}

test('M571 style.mjs keeps exact base named exports, no style-grammar import, no node: imports', () => {
  assert.deepEqual(Object.keys(styleModule).sort(), BASE_EXPORT_KEYS);
  const source = readFileSync(fileURLToPath(STYLE_SOURCE_URL), 'utf8');
  assert.equal(source.includes('style-grammar.mjs'), false, 'style.mjs must not reference style-grammar.mjs');
  assert.equal(/\bfrom\s*['"][^'"]*style-grammar/.test(source), false, 'no style-grammar import statement');
  assert.equal(source.includes('node:'), false, 'src style.mjs must not contain node: imports');
  assert.equal(source.includes('\r'), false, 'LF only');
});

test('M571 bound CSSOM runs on inline kernel exports and matches direct adapter results', () => {
  const { adapter, counts } = makeSpyInstance();
  setInlineCoreAdapterProvider(() => adapter);

  let changes = 0;
  const style = new VStyleDeclaration(() => { changes += 1; });
  assert.ok(style instanceof VStyleDeclaration);

  style.setProperty('margin', '1px 2px');
  assert.deepEqual(style._entriesArray(), [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
  ], 'margin shorthand expands into the four TRBL longhands');
  assert.equal(style.getPropertyValue('margin-left'), '2px');
  assert.equal(style.getPropertyValue('margin'), '1px 2px');
  assert.equal(style.marginLeft, '2px');
  assert.equal(style.getPropertyPriority('margin'), '');

  style.setProperty('color', 'red', 'important');
  assert.equal(style.getPropertyValue('color'), 'red');
  assert.equal(style.getPropertyPriority('color'), 'important');
  assert.deepEqual(
    style._entriesArray(),
    baseAdapter.expandNewProperty('margin', '1px 2px', '').entries
      .concat(baseAdapter.expandNewProperty('color', 'red', 'important').entries),
  );

  const beforeInvalid = style._entriesArray();
  style.setProperty('color', 'notacolor!!');
  assert.deepEqual(style._entriesArray(), beforeInvalid, 'kernel status 2 invalid drops declaration and keeps prior entries');
  assert.deepEqual(baseAdapter.expandNewProperty('color', 'notacolor!!', ''), { invalid: true, entries: [] });

  const cssInput = 'margin: 4px; --custom: a;b; color: blue';
  style.cssText = cssInput;
  assert.deepEqual(style._entriesArray(), baseAdapter.parseCssText(cssInput), 'cssText setter matches adapter.parseCssText');
  const expectedCssText = baseAdapter.serializeEntries(baseAdapter.parseCssText(cssInput));
  assert.equal(style.cssText, expectedCssText, 'cssText getter matches adapter.serializeEntries');
  assert.equal(style['--custom'], 'a');
  assert.equal(style.color, 'blue');

  // Shorthand replacement lands at first replaced longhand position without onChange spam on same value.
  changes = 0;
  style.setProperty('margin', '10px 20px 30px 40px');
  assert.deepEqual(style._entriesArray(), [
    ...baseAdapter.expandNewProperty('margin', '10px 20px 30px 40px', '').entries,
    ['--custom', 'a', ''],
    ['color', 'blue', ''],
  ]);
  assert.equal(changes, 1, 'one actual shorthand change triggers onChange once');
  style.setProperty('margin', '10px 20px 30px 40px');
  assert.equal(changes, 1, 'same-value write does not trigger onChange');

  // removeProperty removes longhands / shorthands without needing CSS grammar.
  const removed = style.removeProperty('margin');
  assert.equal(removed, '10px 20px 30px 40px');
  assert.equal(style.getPropertyValue('margin-top'), '');
  assert.equal(style.removeProperty('missing-prop'), '');

  // Proxy camelCase, kebab-case and cssFloat assignments route through kernel set_property.
  style.fontSize = '16px';
  assert.equal(style.getPropertyValue('font-size'), '16px');
  style['background-color'] = 'blue';
  assert.equal(style.getPropertyValue('backgroundColor'), 'blue');
  style.cssFloat = 'left';
  assert.equal(style.getPropertyValue('float'), 'left');
  style.borderRadius = '1px/2px';
  assert.equal(style.getPropertyValue('borderTopLeftRadius'), '1px 2px');

  // Proxy invariants: ownKeys, has, getOwnPropertyDescriptor, item, index get.
  const keys = Object.keys(style);
  assert.deepEqual(keys, style._entriesArray().map((e) => e[0]));
  assert.ok('fontSize' in style);
  assert.equal('notSetProp' in style, false);
  assert.equal(style.notSetProp, '');
  assert.equal('cssText' in style, true);
  assert.equal(Object.getOwnPropertyDescriptor(style, 'fontSize').value, '16px');
  assert.equal(style[0], style.item(0));
  assert.equal(typeof style.item, 'function');
  assert.equal(style.length, style._entriesArray().length);
  delete style.fontSize;
  assert.equal(style.getPropertyValue('fontSize'), '');

  // _replaceEntries and setAttribute('style') attribute path route through kernel.
  style._replaceEntries([
    ['margin', '3px 5px', 'important'],
    ['paddingLeft', '7px', ''],
    ['color', 'bogus!!', ''],
  ]);
  assert.deepEqual(style._entriesArray(), [
    ...baseAdapter.expandNewProperty('margin', '3px 5px', 'important').entries,
    ...baseAdapter.expandNewProperty('paddingLeft', '7px', '').entries,
  ]);

  style._replaceFromAttributeValue('gap: 2px 4px; opacity: 0.5');
  assert.deepEqual(style._entriesArray(), baseAdapter.parseCssText('gap: 2px 4px; opacity: 0.5'));

  // Module-level named exports route through kernel too.
  assert.deepEqual(parseStyleTextToEntries('margin: 1px 2px; color: green'), baseAdapter.parseCssText('margin: 1px 2px; color: green'));
  const sampleTriples = baseAdapter.parseCssText('margin: 1px 2px; color: green');
  assert.equal(serializeStyleEntries(sampleTriples), baseAdapter.serializeEntries(sampleTriples));

  // Real DOM path via buildDocumentFromHtml uses bound kernel.
  const doc = buildDocumentFromHtml('<div id="k" style="margin: 6px 8px; color: teal"></div>');
  const box = doc.getElementById('k');
  assert.deepEqual(box.style._entriesArray(), baseAdapter.parseCssText('margin: 6px 8px; color: teal'));
  box.setAttribute('style', 'padding: 1px 3px; color: navy');
  assert.deepEqual(box.style._entriesArray(), baseAdapter.parseCssText('padding: 1px 3px; color: navy'));
  box.style.cssText = 'border: 1px solid red';
  assert.equal(box.style.borderTopColor, 'red');

  assert.ok(counts.parseCssText > 0, 'air_style_inline_parse_css_text spy called > 0');
  assert.ok(counts.setProperty > 0, 'air_style_inline_set_property spy called > 0');
  assert.ok(counts.serializeEntries > 0, 'air_style_inline_serialize_entries spy called > 0');
});

test('M571 unbound provider fails closed on every CSSOM mutation/read/serialize path', () => {
  setInlineCoreAdapterProvider(null);
  const expectUnbound = (fn, label) => {
    assert.throws(fn, (err) => isTypedInlineError(err), `unbound ${label} must throw InlineCoreAdapterError`);
  };

  // Constructing the object itself does not parse CSS; any CSSOM parse/serialize/write fails closed.
  const decl = new VStyleDeclaration();
  decl._entries = [['color', 'red', '']];

  expectUnbound(() => decl.cssText, 'cssText getter');
  expectUnbound(() => Object.getOwnPropertyDescriptor(decl, 'cssText'), 'cssText getOwnPropertyDescriptor');
  expectUnbound(() => { decl.cssText = 'margin: 4px'; }, 'cssText setter');
  expectUnbound(() => decl._applyCssText('margin: 4px'), '_applyCssText');
  expectUnbound(() => decl.setProperty('margin', '1px 2px'), 'setProperty');
  expectUnbound(() => { decl.marginLeft = '2px'; }, 'Proxy named setter');
  expectUnbound(() => { decl['margin-left'] = '2px'; }, 'Proxy kebab setter');
  expectUnbound(() => { decl[0] = 'red'; }, 'Proxy numeric-key setter');
  assert.equal(decl.length, 1, 'read-only length is unaffected');
  expectUnbound(() => decl._setProp('color', 'blue', ''), '_setProp');
  expectUnbound(() => decl._replaceEntries([['color', 'red', '']]), '_replaceEntries');
  expectUnbound(() => decl._replaceEntries([]), '_replaceEntries([])');
  expectUnbound(() => decl._replaceFromAttributeValue('color: red'), '_replaceFromAttributeValue');
  expectUnbound(() => parseStyleTextToEntries('color: red'), 'parseStyleTextToEntries');
  expectUnbound(() => serializeStyleEntries([['color', 'red', '']]), 'serializeStyleEntries');
  expectUnbound(() => serializeStyleEntries([]), 'serializeStyleEntries([])');
  expectUnbound(() => buildDocumentFromHtml('<div style="color: red"></div>'), 'buildDocumentFromHtml style attribute');

  // Local non-CSSOM reads (getPropertyValue on stored entries, removeProperty) still work without grammar.
  assert.equal(decl.getPropertyValue('color'), 'red');
  assert.equal(decl.removeProperty('color'), 'red');
  assert.deepEqual(decl._entriesArray(), []);

  // Provider function returning null is also unbound.
  setInlineCoreAdapterProvider(() => null);
  expectUnbound(() => new VStyleDeclaration().setProperty('color', 'red'), 'provider()=>null setProperty');
  expectUnbound(() => new VStyleDeclaration().cssText, 'provider()=>null cssText getter');
});

test('M571 kernel faults propagate out of cssText getter and setters without JS fallback', () => {
  // (a) Real kernel status error injection: status 4 -> LIMIT_EXCEEDED (non-MISSING_EXPORTS).
  const { adapter, counts } = makeSpyInstance({
    air_style_inline_serialize_entries: () => 4,
  });
  setInlineCoreAdapterProvider(() => adapter);
  const decl = new VStyleDeclaration();
  decl._entries = [['color', 'red', '']];
  assert.throws(
    () => decl.cssText,
    (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED) && err.code !== INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assert.throws(
    () => serializeStyleEntries([['color', 'red', '']]),
    (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED),
  );
  assert.ok(counts.parseCssText === 0, 'no CSS text parse attempted on serialize fault');

  // Inject status 11 (OUT_OF_BOUNDS) and unexpected status 77 (KERNEL_ERROR) on set_property during serializeEntries.
  for (const [status, expectedCode] of [
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [77, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ]) {
    const fault = makeSpyInstance({ air_style_inline_set_property: () => status });
    setInlineCoreAdapterProvider(() => fault.adapter);
    const target = new VStyleDeclaration();
    target._entries = [['color', 'red', '']];
    assert.throws(
      () => target.cssText,
      (err) => isTypedInlineError(err, expectedCode),
      `serialize kernel status ${status} propagates typed error`,
    );
  }

  // Fault on parse_css_text (status 4 LIMIT_EXCEEDED) and set_property (status 4) used by expandNewProperty.
  const parseFault = makeSpyInstance({
    air_style_inline_parse_css_text: (ptr, len) => (ptr === 0 && len === 0 ? 1 : 4),
  });
  setInlineCoreAdapterProvider(() => parseFault.adapter);
  const parseTarget = new VStyleDeclaration();
  assert.throws(() => { parseTarget.cssText = 'margin: 1px'; }, (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.throws(() => parseTarget._replaceFromAttributeValue('margin: 1px'), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.throws(() => parseStyleTextToEntries('margin: 1px'), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.deepEqual(parseTarget._entriesArray(), [], 'failed parse leaves entries unchanged');

  const expandFault = makeSpyInstance({
    air_style_inline_parse_css_text: () => 1,
    air_style_inline_entry_count: () => 0,
    air_style_inline_set_property: () => 4,
  });
  setInlineCoreAdapterProvider(() => expandFault.adapter);
  const expandTarget = new VStyleDeclaration();
  assert.throws(() => expandTarget.setProperty('margin', '1px 2px'), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.throws(() => { expandTarget.marginLeft = '2px'; }, (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.throws(() => expandTarget._replaceEntries([['margin', '1px', '']]), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED));
  assert.deepEqual(expandTarget._entriesArray(), [], 'failed expand leaves entries unchanged');

  // (b) Synthetic adapter stubs throwing MISSING_EXPORTS or lacking serializeEntries.
  const missingExportsError = new InlineCoreAdapterError(
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'synthetic missing inline-parse-ext export',
  );
  const stubMissingMethod = {
    name: 'inline-core-adapter',
    parseCssText(text) { return baseAdapter.parseCssText(text); },
    expandNewProperty(n, v, p) { return baseAdapter.expandNewProperty(n, v, p); },
    validateLonghand(n, v) { return baseAdapter.validateLonghand(n, v); },
    serializeEntries() { throw missingExportsError; },
  };
  setInlineCoreAdapterProvider(() => stubMissingMethod);
  const stubTarget = new VStyleDeclaration();
  stubTarget.setProperty('margin', '1px 2px');
  assert.throws(
    () => stubTarget.cssText,
    (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS),
    'MISSING_EXPORTS from adapter.serializeEntries propagates (no JS serializer fallback)',
  );
  assert.throws(() => serializeStyleEntries([['marginTop', '1px', '']]), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS));

  const stubNoSerialize = {
    name: 'inline-core-adapter',
    parseCssText(text) { return baseAdapter.parseCssText(text); },
    expandNewProperty(n, v, p) { return baseAdapter.expandNewProperty(n, v, p); },
    validateLonghand(n, v) { return baseAdapter.validateLonghand(n, v); },
  };
  setInlineCoreAdapterProvider(() => stubNoSerialize);
  assert.throws(() => stubTarget.cssText, (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS));

  const stubMissingOnWrite = {
    name: 'inline-core-adapter',
    parseCssText() { throw missingExportsError; },
    expandNewProperty() { throw missingExportsError; },
    validateLonghand() { return false; },
    serializeEntries() { return ''; },
  };
  setInlineCoreAdapterProvider(() => stubMissingOnWrite);
  const writeStubTarget = new VStyleDeclaration();
  assert.throws(() => writeStubTarget.setProperty('color', 'red'), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS));
  assert.throws(() => writeStubTarget._replaceEntries([['color', 'red', '']]), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS));
  assert.throws(() => { writeStubTarget.cssText = 'color: red'; }, (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS));

  // Stub where parseCssText / expandNewProperty throw kernel fault errors: setters propagate.
  const stubThrowOnParse = {
    name: 'inline-core-adapter',
    parseCssText() {
      throw new InlineCoreAdapterError(INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR, 'synthetic parse kernel fault');
    },
    expandNewProperty() {
      throw new InlineCoreAdapterError(INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR, 'synthetic expand kernel fault');
    },
    validateLonghand() { return true; },
    serializeEntries() { return 'color: red'; },
  };
  setInlineCoreAdapterProvider(() => stubThrowOnParse);
  const throwTarget = new VStyleDeclaration();
  assert.throws(() => { throwTarget.cssText = 'margin: 1px'; }, (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR));
  assert.throws(() => throwTarget.setProperty('margin', '1px'), (err) => isTypedInlineError(err, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR));
  assert.equal(throwTarget.cssText, 'color: red');
});
