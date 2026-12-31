// M520: inline/value core adapter lifecycle binding in createAir1RuntimeAssembly.
//
// 1. Explicit options.inlineCore installs the provider for the assembly scope;
//    cssText/setProperty writes route through the Rust inline kernel and match
//    direct inline adapter results (unbound CSSOM fails closed with InlineCoreAdapterError).
// 2. Explicit options.valueCore installs the provider; the resolved adapter
//    parses lengths/colours per the CSS literals and is restored on dispose().
// 3. Previous providers (sentinels) are preserved and restored exactly;
//    explicit null disables providers for the scope; nested assemblies and
//    construction failures restore without clobbering.
// 4. Without explicit options the unified core is feature-detected: a core
//    carrying the full adapter export surface auto-binds (and restores on
//    dispose), while a core without it leaves the module provider untouched
//    and never throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const INLINE_CSS_TEXT = 'margin: 10px 20px; color: red';
const INLINE_SET_PROPERTY = ['padding', '4px 8px'];

const INITIAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();
const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setInlineCoreAdapterProvider(INITIAL_INLINE_PROVIDER);
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
});

function readDist(rel) {
  const buf = fs.readFileSync(path.join(AUDIT_ROOT, ...rel.split('/')));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function instantiateWasm(rel) {
  const bytes = readDist(rel);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function loadUnifiedCore() {
  return loadCoreWasm({
    wasmBytes: readDist('crates/audit-core/dist-v5/audit_core.wasm'),
    abi: 5,
  });
}

function loadInlineExports() {
  return instantiateWasm('crates/audit-core/dist-v5/audit_core.wasm');
}

function loadValueExports() {
  return instantiateWasm('crates/audit-core/dist-v5/audit_core.wasm');
}

function makeAssemblyOptions(core, extra = {}) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  const doc = buildDocumentFromHtml('<div id="box"></div>');
  return {
    platform,
    doc,
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'kernel',
    renderPlanMode: 'kernel',
    fontAsset: testFontAsset(),
    unifiedCore: core,
    ...extra,
  };
}

function wrapInlineExportsSpy(realExports, counts) {
  const spied = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    spied[key] = (...args) => {
      if (key === 'air_style_inline_parse_css_text') counts.parseCssText += 1;
      if (key === 'air_style_inline_set_property') counts.setProperty += 1;
      if (key === 'air_style_inline_serialize_entries') counts.serialize = (counts.serialize || 0) + 1;
      return fn(...args);
    };
  }
  return spied;
}

function approxEqual(actual, expected, eps = 1e-6) {
  return typeof actual === 'number' && typeof expected === 'number'
    && Math.abs(actual - expected) <= eps;
}

// ---------------------------------------------------------------------------
// 1. Explicit inlineCore wiring through the full assembly
// ---------------------------------------------------------------------------

test('M520 explicit inlineCore routes document-element style writes through the Rust inline kernel', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const counts = { parseCssText: 0, setProperty: 0, serialize: 0 };
  const spiedExports = wrapInlineExportsSpy(inlineExports, counts);
  const inlineBinding = { exports: spiedExports, memory: inlineExports.memory };

  // Unbound CSSOM is fail-closed (kernel-only, no JS oracle fallback).
  setInlineCoreAdapterProvider(null);
  assert.throws(() => {
    const unbound = createStyleDeclaration();
    unbound.cssText = INLINE_CSS_TEXT;
  }, InlineCoreAdapterError, 'unbound cssText assignment throws InlineCoreAdapterError');
  assert.throws(() => {
    const unbound = createStyleDeclaration();
    unbound.setProperty(INLINE_SET_PROPERTY[0], INLINE_SET_PROPERTY[1]);
  }, InlineCoreAdapterError, 'unbound setProperty throws InlineCoreAdapterError');

  // Expected results computed directly from the Rust inline kernel adapter.
  const oracleExports = loadInlineExports();
  const kernelOracle = createInlineCoreAdapter({ exports: oracleExports, memory: oracleExports.memory });
  const parsedEntries = kernelOracle.parseCssText(INLINE_CSS_TEXT);
  const extraExpansion = kernelOracle.expandNewProperty(INLINE_SET_PROPERTY[0], INLINE_SET_PROPERTY[1], '');
  assert.equal(extraExpansion.invalid, false);
  const oracleEntries = [...parsedEntries, ...extraExpansion.entries];
  const oracleCssText = kernelOracle.serializeEntries(oracleEntries);
  assert.ok(oracleEntries.length > 0, 'kernel oracle produced style entries');

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(core, { inlineCore: inlineBinding }));
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(getInlineCoreAdapterProvider(), inlineBinding, 'explicit inlineCore binding is the installed provider');

    const before = { ...counts };
    const el = handle.doc.documentElement;
    assert.ok(el && el.style, 'assembly document element exposes a style declaration');
    el.style.cssText = INLINE_CSS_TEXT;
    el.style.setProperty(INLINE_SET_PROPERTY[0], INLINE_SET_PROPERTY[1]);

    assert.deepEqual(el.style._entriesArray(), oracleEntries, 'bound entries match the direct kernel adapter');
    assert.equal(el.style.cssText, oracleCssText, 'bound cssText matches the direct kernel adapter');
    assert.ok(
      counts.parseCssText > before.parseCssText,
      'air_style_inline_parse_css_text was invoked by the style writes',
    );
    assert.ok(
      counts.setProperty > before.setProperty,
      'air_style_inline_set_property was invoked by setProperty',
    );
    assert.ok(
      counts.serialize > before.serialize,
      'air_style_inline_serialize_entries was invoked by the cssText getter',
    );
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), INITIAL_INLINE_PROVIDER, 'provider restored after dispose');
});

// ---------------------------------------------------------------------------
// 2. Explicit valueCore wiring + dispose restoration
// ---------------------------------------------------------------------------

test('M520 explicit valueCore installs a working value adapter and restores the previous provider on dispose', async () => {
  const core = loadUnifiedCore();
  const valueExports = loadValueExports();
  const valueBinding = { exports: valueExports, memory: valueExports.memory };

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(core, { valueCore: valueBinding }));
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(getValueCoreAdapterProvider(), valueBinding, 'explicit valueCore binding is the installed provider');

    const fromGetter = createValueCoreAdapter(getValueCoreAdapterProvider());
    const resolved = resolveValueCoreAdapter();
    assert.ok(fromGetter && typeof fromGetter.parseLength === 'function', 'getter binding creates an adapter');
    assert.ok(resolved && typeof resolved.parseLength === 'function', 'resolveValueCoreAdapter returns an adapter');

    for (const adapter of [fromGetter, resolved]) {
      assert.deepEqual(adapter.parseLength('12px'), { value: 12, unit: 'px' }, 'parseLength parses the CSS 12px literal');
      const gotColor = adapter.parseColor('#336699');
      assert.ok(gotColor, 'parseColor returned a colour');
      // CSS #336699 = rgb(51, 102, 153) = 0.2 / 0.4 / 0.6 with alpha 1
      // (f32 kernel channels compared with 1e-6 tolerance).
      const expectedChannels = { r: 0.2, g: 0.4, b: 0.6, a: 1 };
      for (const channel of ['r', 'g', 'b', 'a']) {
        assert.ok(
          approxEqual(gotColor[channel], expectedChannels[channel]),
          `parseColor.${channel} matches #336699 literal (${gotColor[channel]} vs ${expectedChannels[channel]})`,
        );
      }
    }
  } finally {
    closeHandle(handle);
  }
  assert.equal(getValueCoreAdapterProvider(), INITIAL_VALUE_PROVIDER, 'provider restored after dispose');
});

// ---------------------------------------------------------------------------
// 3. Previous provider preservation, explicit null, nesting, failure rollback
// ---------------------------------------------------------------------------

test('M520 sentinel providers are preserved across explicit wiring and explicit null disables the scope', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const valueExports = loadValueExports();
  const inlineBinding = { exports: inlineExports, memory: inlineExports.memory };
  const valueBinding = { exports: valueExports, memory: valueExports.memory };

  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  const sentinelValue = (() => { const e = loadValueExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);
  setValueCoreAdapterProvider(sentinelValue);

  // Explicit bindings install for the scope and restore the sentinels on dispose.
  const bound = createAir1RuntimeAssembly(makeAssemblyOptions(core, {
    inlineCore: inlineBinding,
    valueCore: valueBinding,
  }));
  try {
    await bound.ready;
    assert.equal(getInlineCoreAdapterProvider(), inlineBinding);
    assert.equal(getValueCoreAdapterProvider(), valueBinding);
  } finally {
    closeHandle(bound);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'sentinel inline provider restored');
  assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'sentinel value provider restored');

  // Explicit null disables both providers for the scope, then restores sentinels.
  const disabled = createAir1RuntimeAssembly(makeAssemblyOptions(core, {
    inlineCore: null,
    valueCore: null,
  }));
  try {
    await disabled.ready;
    assert.equal(getInlineCoreAdapterProvider(), null, 'explicit inlineCore null disables provider');
    assert.equal(getValueCoreAdapterProvider(), null, 'explicit valueCore null disables provider');
  } finally {
    closeHandle(disabled);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'sentinel inline provider restored after null scope');
  assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'sentinel value provider restored after null scope');
});

test('M520 nested assemblies restore in LIFO order without clobbering the outer provider', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);

  const outerProvider = createInlineCoreAdapter({ exports: inlineExports, memory: inlineExports.memory });
  const innerProvider = createInlineCoreAdapter({ exports: inlineExports, memory: inlineExports.memory });
  assert.notEqual(outerProvider, innerProvider);

  const outer = createAir1RuntimeAssembly(makeAssemblyOptions(core, { inlineCore: outerProvider }));
  let inner = null;
  try {
    await outer.ready;
    assert.equal(getInlineCoreAdapterProvider(), outerProvider);
    inner = createAir1RuntimeAssembly(makeAssemblyOptions(core, { inlineCore: innerProvider }));
    await inner.ready;
    assert.equal(getInlineCoreAdapterProvider(), innerProvider, 'inner assembly installs its own provider');
    inner.dispose();
    inner = null;
    assert.equal(getInlineCoreAdapterProvider(), outerProvider, 'inner dispose restores the outer provider');
  } finally {
    if (inner) closeHandle(inner);
    closeHandle(outer);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'outer dispose restores the original sentinel');
});

test('M520 a construction failure after provider install rolls the previous providers back', () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const inlineBinding = { exports: inlineExports, memory: inlineExports.memory };
  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  const sentinelValue = (() => { const e = loadValueExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);
  setValueCoreAdapterProvider(sentinelValue);

  assert.throws(
    () => createAir1RuntimeAssembly(makeAssemblyOptions(core, {
      inlineCore: inlineBinding,
      valueCore: 42,
    })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'invalid valueCore option fails closed with typed AirAssemblyError',
  );
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'inline provider rolled back after failure');
  assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'value provider unchanged after failure');
});

// ---------------------------------------------------------------------------
// 4. Auto feature-detect from the unified core (robust pre/post M518)
// ---------------------------------------------------------------------------

test('M520 unified-core auto-bind leaves providers untouched when the export surface is absent, and installs when present', async () => {
  const core = loadUnifiedCore();
  const hasInlineExports = typeof core.exports.air_style_inline_parse_css_text === 'function';
  const hasValueExports = typeof core.exports.air_style_value_parse_length === 'function';

  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  const sentinelValue = (() => { const e = loadValueExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);
  setValueCoreAdapterProvider(sentinelValue);

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions(core));
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true, 'assembly without explicit adapter options constructs cleanly');

    if (hasInlineExports) {
      assert.notEqual(getInlineCoreAdapterProvider(), sentinelInline, 'auto-bind installed the inline provider');
      const adapter = resolveInlineCoreAdapter();
      assert.ok(adapter && typeof adapter.parseCssText === 'function', 'auto-bound inline adapter resolves');
      assert.ok(adapter.parseCssText('color: red').length > 0, 'auto-bound inline adapter parses cssText');
    } else {
      assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'absent inline surface leaves provider untouched');
    }

    if (hasValueExports) {
      assert.notEqual(getValueCoreAdapterProvider(), sentinelValue, 'auto-bind installed the value provider');
      const adapter = resolveValueCoreAdapter();
      assert.ok(adapter && typeof adapter.parseLength === 'function', 'auto-bound value adapter resolves');
      assert.deepEqual(adapter.parseLength('12px'), { value: 12, unit: 'px' });
    } else {
      assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'absent value surface leaves provider untouched');
    }
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'inline provider restored after auto-bind dispose');
  assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'value provider restored after auto-bind dispose');

  // With no prior provider the same create/dispose cycle leaves null untouched.
  setInlineCoreAdapterProvider(null);
  setValueCoreAdapterProvider(null);
  const second = createAir1RuntimeAssembly(makeAssemblyOptions(core));
  try {
    await second.ready;
  } finally {
    closeHandle(second);
  }
  assert.equal(getInlineCoreAdapterProvider(), null);
  assert.equal(getValueCoreAdapterProvider(), null);
});
