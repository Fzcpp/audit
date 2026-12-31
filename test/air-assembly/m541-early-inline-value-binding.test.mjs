// M541: bind inline/value core adapter providers before document HTML parse.
//
// 1. An explicit options.inlineCore binding (and options.valueCore) is installed
//    BEFORE `doc = providedDoc || buildDocumentFromHtml(html)`, so every inline
//    `style="..."` attribute parsed during document construction executes the
//    bound Rust inline-parse kernel (`air_style_inline_parse_css_text` spy is
//    already > 0 when createAir1RuntimeAssembly returns, before `ready`), and
//    the element style carries kernel-expanded longhands. dispose() restores
//    the previous providers.
// 2. A construction failure AFTER the early bind + HTML parse (decoded
//    precompiled rules table rejected by the kernel bytes check) rolls the
//    inline/value providers back to the exact prior providers; the kernel spy
//    proves the early bind already ran before the failure.
// 3. Nested assemblies with different explicit inlineCore bindings restore in
//    LIFO order from the early binding point through dispose().
// 4. Unbound CSSOM fails closed: explicit `inlineCore: null` with no module inline
//    provider leaves CSSOM unbound, so HTML style attribute parsing throws
//    InlineCoreAdapterError (wrapped as cause by assembly) and assembly rolls back
//    the installed provider; default assembly binds inline kernel early.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createAir1RuntimeAssembly,
  decodePrecompiledRules,
} from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const HTML_STYLE_VALUE = 'margin: 4px 8px; width: 30px; bad-prop: 1; color: rgb(255, 0, 0)';
const HTML_WITH_STYLE = `<div id="box" style="${HTML_STYLE_VALUE}"></div>`;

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

function wrapInlineExportsSpy(realExports, counts) {
  const spied = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const fn = realExports[key];
    spied[key] = (...args) => {
      if (key === 'air_style_inline_parse_css_text') counts.parseCssText += 1;
      if (key === 'air_style_inline_set_property') counts.setProperty += 1;
      return fn(...args);
    };
  }
  return spied;
}

function makeHtmlAssemblyOptions(core, html, extra = {}) {
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  return {
    platform,
    html,
    precompiledRules: EMPTY_RULES,
    styleKernelMode: 'kernel',
    renderPlanMode: 'kernel',
    fontAsset: testFontAsset(),
    unifiedCore: core,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Early inline/value binding before document HTML parse
// ---------------------------------------------------------------------------

test('M541 explicit inlineCore runs the inline kernel during HTML style attribute parse before ready', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const valueExports = loadValueExports();
  const counts = { parseCssText: 0, setProperty: 0 };
  const spied = wrapInlineExportsSpy(inlineExports, counts);
  const inlineBinding = { exports: spied, memory: inlineExports.memory };
  const valueBinding = { exports: valueExports, memory: valueExports.memory };
  setInlineCoreAdapterProvider(null);
  setValueCoreAdapterProvider(null);

  const handle = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
    inlineCore: inlineBinding,
    valueCore: valueBinding,
  }));
  try {
    // Synchronous evidence: the document HTML parse that ran inside
    // createAir1RuntimeAssembly already executed the bound inline kernel, and
    // both module providers are active before `ready` is awaited.
    assert.ok(
      counts.parseCssText > 0,
      'air_style_inline_parse_css_text was invoked during document HTML parse (before ready)',
    );
    assert.equal(getInlineCoreAdapterProvider(), inlineBinding, 'inline provider installed synchronously at construction');
    assert.equal(getValueCoreAdapterProvider(), valueBinding, 'value provider installed synchronously at construction');

    const ready = await handle.ready;
    assert.equal(ready.ok, true, 'assembly ready resolves ok');

    const box = handle.doc.getElementById('box');
    assert.ok(box && box.style, 'parsed document element exposes a style declaration');

    // Kernel-expanded longhands from the inline style attribute.
    assert.equal(box.style.getPropertyValue('margin-top'), '4px');
    assert.equal(box.style.getPropertyValue('margin-right'), '8px');
    assert.equal(box.style.getPropertyValue('margin-bottom'), '4px');
    assert.equal(box.style.getPropertyValue('margin-left'), '8px');
    assert.equal(box.style.getPropertyValue('width'), '30px');
    assert.equal(box.style.getPropertyValue('color'), 'rgb(255, 0, 0)');

    // Entries match the unbound kernel oracle exactly (proves the kernel path
    // produced them, including the shorthand -> longhand expansion).
    const oracleExports = loadInlineExports();
    const oracle = createInlineCoreAdapter({
      exports: oracleExports,
      memory: oracleExports.memory,
    });
    assert.deepEqual(box.style._entriesArray(), oracle.parseCssText(HTML_STYLE_VALUE));

    // Value adapter installed early resolves against the value kernel surface
    // (CSS `12px` is the kernel length record { value: 12, unit: 'px' }).
    const valueAdapter = createValueCoreAdapter(getValueCoreAdapterProvider());
    assert.deepEqual(
      valueAdapter.parseLength('12px'),
      { value: 12, unit: 'px' },
      'early-bound value adapter parses the CSS 12px literal',
    );
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), null, 'inline provider restored after dispose');
  assert.equal(getValueCoreAdapterProvider(), null, 'value provider restored after dispose');
});

test('M541 sentinel providers are preserved across early binding and restored on dispose', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const counts = { parseCssText: 0, setProperty: 0 };
  const binding = { exports: wrapInlineExportsSpy(inlineExports, counts), memory: inlineExports.memory };
  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  const sentinelValue = (() => { const e = loadValueExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);
  setValueCoreAdapterProvider(sentinelValue);

  const handle = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
    inlineCore: binding,
  }));
  try {
    assert.equal(getInlineCoreAdapterProvider(), binding, 'early bind replaced the sentinel before ready');
    assert.ok(counts.parseCssText > 0, 'inline kernel ran during HTML parse');
    await handle.ready;
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'sentinel inline provider restored after dispose');
  assert.equal(getValueCoreAdapterProvider(), sentinelValue, 'untouched value sentinel still in place');
});

// ---------------------------------------------------------------------------
// 2. Construction failure after early bind rolls back
// ---------------------------------------------------------------------------

test('M541 a construction failure after the early bind rolls the providers back and the kernel already ran', () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const valueExports = loadValueExports();
  const counts = { parseCssText: 0, setProperty: 0 };
  const inlineBinding = { exports: wrapInlineExportsSpy(inlineExports, counts), memory: inlineExports.memory };
  const valueBinding = { exports: valueExports, memory: valueExports.memory };
  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  const sentinelValue = (() => { const e = loadValueExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);
  setValueCoreAdapterProvider(sentinelValue);

  // Decoded rule table is accepted by normalizePrecompiledRulesOption but the
  // kernel style resolver requires APR1 bytes: the assembly parses the HTML
  // (early kernel-bound inline parse) and then fails closed at the style
  // kernel binding step.
  const decodedRules = decodePrecompiledRules(EMPTY_RULES);
  assert.throws(
    () => createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
      inlineCore: inlineBinding,
      valueCore: valueBinding,
      precompiledRules: decodedRules,
    })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
    'decoded precompiled rules fail construction after the early bind',
  );
  assert.ok(
    counts.parseCssText > 0,
    'the inline kernel ran during HTML parse before the construction failure (proves early bind)',
  );
  assert.strictEqual(getInlineCoreAdapterProvider(), sentinelInline, 'inline provider rolled back to sentinel after failure');
  assert.strictEqual(getValueCoreAdapterProvider(), sentinelValue, 'value provider rolled back to sentinel after failure');

  // Failure inside the early bind itself (invalid valueCore option after the
  // inline provider was installed) also rolls back.
  const counts2 = { parseCssText: 0, setProperty: 0 };
  const inlineBinding2 = { exports: wrapInlineExportsSpy(loadInlineExports(), counts2), memory: inlineExports.memory };
  assert.throws(
    () => createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
      inlineCore: inlineBinding2,
      valueCore: 42,
    })),
    (err) => err && err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'invalid valueCore option fails closed with typed AirAssemblyError',
  );
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'inline provider rolled back after early-bind failure');
  assert.strictEqual(getValueCoreAdapterProvider(), sentinelValue, 'value provider untouched after early-bind failure');
});

// ---------------------------------------------------------------------------
// 3. Nested LIFO restore from the early binding point
// ---------------------------------------------------------------------------

test('M541 nested assemblies with distinct early inlineCore bindings restore in LIFO order', async () => {
  const core = loadUnifiedCore();
  const inlineExports = loadInlineExports();
  const sentinelInline = (() => { const e = loadInlineExports(); return { exports: e, memory: e.memory }; })();
  setInlineCoreAdapterProvider(sentinelInline);

  const outerProvider = createInlineCoreAdapter({ exports: inlineExports, memory: inlineExports.memory });
  const innerProvider = createInlineCoreAdapter({ exports: inlineExports, memory: inlineExports.memory });
  assert.notEqual(outerProvider, innerProvider);

  const outer = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
    inlineCore: outerProvider,
  }));
  let inner = null;
  try {
    assert.equal(getInlineCoreAdapterProvider(), outerProvider, 'outer assembly binds early at construction');
    await outer.ready;

    inner = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
      inlineCore: innerProvider,
    }));
    assert.equal(getInlineCoreAdapterProvider(), innerProvider, 'inner assembly binds early at construction');
    await inner.ready;

    inner.dispose();
    inner = null;
    assert.equal(getInlineCoreAdapterProvider(), outerProvider, 'inner dispose restores the outer early provider');
  } finally {
    if (inner) closeHandle(inner);
    closeHandle(outer);
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinelInline, 'outer dispose restores the original sentinel');
});

// ---------------------------------------------------------------------------
// 4. Fail-closed unbound CSSOM and default kernel-bound HTML parse
// ---------------------------------------------------------------------------

test('M541 explicit inlineCore: null with no module provider fails closed on HTML style parse and rolls back', () => {
  const core = loadUnifiedCore();
  setInlineCoreAdapterProvider(null);

  assert.throws(
    () => createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE, {
      inlineCore: null,
    })),
    (err) => err
      && err.name === 'AirAssemblyError'
      && err.cause instanceof InlineCoreAdapterError,
    'unbound HTML style attribute parse fails closed with InlineCoreAdapterError cause (no JS fallback)',
  );
  assert.equal(getInlineCoreAdapterProvider(), null, 'failed construction leaves the inline provider unset');

  let handle = null;
  try {
    handle = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, '<div id="plain"></div>', {
      inlineCore: null,
    }));
    assert.equal(getInlineCoreAdapterProvider(), null, 'inlineCore: null keeps module inline provider unset');
    assert.throws(
      () => handle.doc.createElement('div').style.setProperty('color', 'red'),
      InlineCoreAdapterError,
      'style.setProperty is also fail-closed when inlineCore: null disables the provider',
    );
    assert.throws(
      () => { handle.doc.createElement('div').style.cssText = 'color: red'; },
      InlineCoreAdapterError,
      'style.cssText setter is also fail-closed when inlineCore: null disables the provider',
    );
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), null, 'inline provider stays unset');
});

test('M541 default assembly without inlineCore opt-out binds inline kernel early and parses HTML style via Rust', async () => {
  const core = loadUnifiedCore();
  setInlineCoreAdapterProvider(null);

  const handle = createAir1RuntimeAssembly(makeHtmlAssemblyOptions(core, HTML_WITH_STYLE));
  try {
    assert.notEqual(getInlineCoreAdapterProvider(), null, 'default assembly auto-binds inline provider from unified core');
    const ready = await handle.ready;
    assert.equal(ready.ok, true);

    const oracleExports = loadInlineExports();
    const oracle = createInlineCoreAdapter({ exports: oracleExports, memory: oracleExports.memory });
    const box = handle.doc.getElementById('box');
    assert.ok(box && box.style, 'parsed HTML exposes the element style declaration');
    assert.deepEqual(box.style._entriesArray(), oracle.parseCssText(HTML_STYLE_VALUE), 'HTML style entries match the inline kernel');
    assert.equal(box.style.getPropertyValue('margin-top'), '4px');
    assert.equal(box.style.getPropertyValue('margin-left'), '8px');
    assert.equal(box.style.getPropertyValue('color'), 'rgb(255, 0, 0)');
    assert.equal(box.style.cssText, oracle.serializeEntries(oracle.parseCssText(HTML_STYLE_VALUE)));
  } finally {
    closeHandle(handle);
  }
  assert.equal(getInlineCoreAdapterProvider(), null, 'inline provider restored to prior null on dispose');
});
