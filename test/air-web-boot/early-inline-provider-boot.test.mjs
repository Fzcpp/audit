// BOOTFIX regression: inline + value kernel adapter providers must be
// bound on the loaded ABI v5 dist unified core BEFORE air-web-boot builds the
// initial VirtualDocument (`buildDocumentFromHtml`) and runs page scripts via
// webhost `runScripts` (both precede `createAir1RuntimeAssembly`).
//
// Contract covered end-to-end against the real `createAirGameBoot` in
// `src/air-web-boot/boot.mjs`:
//   1. HTML `style="margin: 1px 2px; color: rgb(10, 20, 30)"` parses cleanly with
//      no module providers pre-bound; pre-assembly inline scripts calling
//      `document.createElement`, `element.style.setProperty`,
//      `element.style.cssText` (setter + getter via `serialize_entries`) and 2D
//      canvas color draws succeed and match direct inline/value kernel oracles.
//   2. Kernel spies on dist `air_style_inline_parse_css_text`,
//      `air_style_inline_set_property` and `air_style_value_parse_color` prove
//      the pre-assembly script phase executes the kernel exports from the boot's
//      loaded core, with module providers already installed before scripts run.
//   3. Failed boot AFTER early binding (script failure during runScripts and
//      assembly creation failure after scripts ran) restores the exact prior
//      module providers, leaving no leaked provider pointing at a disposed
//      session. Normal `boot.dispose()` likewise restores prior providers.
//   4. Assembly M541 provider LIFO: assembly's own provider nests over boot's
//      during assembly lifetime; disposing the assembly restores boot's
//      provider so the host document's CSSOM stays kernel-bound and functional
//      until `boot.dispose()` restores the original module providers.
// Pure Node with mocked fetch/GL/evaluator; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { resolveCoreWasmUrl } from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { decodePrecompiledRules } from '../../src/air-assembly/assembly.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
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
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  readLayoutWasm,
} from './helpers.mjs';

const BASE = 'https://games.test/early-inline/index.html';
const CORE_URL = resolveCoreWasmUrl(BASE);
const CORE_BYTES = readDist('crates/audit-core/dist/audit_core.wasm');
const CORE_RAW_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {}).exports;
const CSS_TEXT = 'margin: 1px 2px; color: rgb(10, 20, 30)';
const HTML_WITH_STYLE = `<html><body><div id="box" style="${CSS_TEXT}">box</div><script>bootfixProbe</script></body></html>`;
const RULES_BYTES = bakeCssTextsToPrecompiledTable([]).bytes;

const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();
const ORIGINAL_VALUE_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
  setValueCoreAdapterProvider(ORIGINAL_VALUE_PROVIDER);
});

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function fontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x62, 0x6f, 0x78],
    advancesUnits: [500, 600, 600, 600, 600],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function makeKernelOracles() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {});
  const handle = { exports: instance.exports, memory: instance.exports.memory };
  return {
    inline: createInlineCoreAdapter(handle),
    value: createValueCoreAdapter(handle),
  };
}

function createCanvasTextureMockGL2() {
  const gl = createMockGL2({});
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => (pname === gl.MAX_TEXTURE_SIZE ? 16384 : baseGetParameter(pname));
  return gl;
}

function makeSentinelAdapters() {
  const oracle = makeKernelOracles();
  return { inline: oracle.inline, value: oracle.value };
}

function makeSpiedCoreExports(counts) {
  const exportsObj = { memory: CORE_RAW_EXPORTS.memory };
  for (const key of Object.keys(CORE_RAW_EXPORTS)) {
    if (key === 'memory') continue;
    const fn = CORE_RAW_EXPORTS[key];
    if (key === 'air_style_inline_parse_css_text') {
      exportsObj[key] = (...args) => { counts.parseCssText += 1; return fn(...args); };
    } else if (key === 'air_style_inline_set_property') {
      exportsObj[key] = (...args) => { counts.setProperty += 1; return fn(...args); };
    } else if (key === 'air_style_inline_serialize_entries') {
      exportsObj[key] = (...args) => { counts.serialize += 1; return fn(...args); };
    } else if (key === 'air_style_value_parse_color') {
      exportsObj[key] = (...args) => { counts.valueParseColor += 1; return fn(...args); };
    } else {
      exportsObj[key] = fn;
    }
  }
  return exportsObj;
}

function baseOptions(overrides = {}) {
  return {
    html: HTML_WITH_STYLE,
    precompiledRules: RULES_BYTES,
    keyframes: [],
    fontAsset: fontAssetBytes(),
    fontAssetFamily: 'TestSans',
    ...overrides,
  };
}

test('early inline provider boot: default fetch loads dist core before HTML style parse and pre-assembly scripts', async () => {
  setInlineCoreAdapterProvider(null);
  setValueCoreAdapterProvider(null);
  const oracle = makeKernelOracles();
  const fetchCalls = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const doc = win.document;
      const probe = {};
      const box = doc.getElementById('box');
      probe.htmlMargins = [
        box.style.getPropertyValue('margin-top'),
        box.style.getPropertyValue('margin-right'),
        box.style.getPropertyValue('margin-bottom'),
        box.style.getPropertyValue('margin-left'),
      ];
      probe.htmlColor = box.style.getPropertyValue('color');
      probe.inlineBoundInScript = getInlineCoreAdapterProvider() !== null;
      probe.valueBoundInScript = getValueCoreAdapterProvider() !== null;
      probe.providersDuringScript = {
        inline: getInlineCoreAdapterProvider(),
        value: getValueCoreAdapterProvider(),
      };

      const el = doc.createElement('div');
      el.setAttribute('id', 'script-made');
      el.style.setProperty('margin', '3px 4px');
      el.style.setProperty('opacity', '0.5');
      probe.scriptSetProperty = [
        el.style.getPropertyValue('margin-top'),
        el.style.getPropertyValue('margin-right'),
        el.style.getPropertyValue('opacity'),
      ];
      el.style.cssText = 'padding: 5px 6px; color: rgb(1, 2, 3);';
      probe.scriptCssTextGet = el.style.cssText;
      probe.scriptCssTextColor = el.style.getPropertyValue('color');
      doc.body.appendChild(el);

      const canvas = doc.createElement('canvas');
      canvas.width = 16;
      canvas.height = 16;
      doc.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      ctx.shadowColor = 'rgba(10, 20, 30, 0.5)';
      ctx.shadowBlur = 2;
      ctx.fillStyle = '#336699';
      ctx.fillRect(0, 0, 4, 4);
      probe.canvas2dValueKernelOk = true;

      win.__bootfixProbe = probe;
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createCanvasTextureMockGL2() }).env,
    baseUrl: BASE,
    fetchBytes: (url) => {
      fetchCalls.push(String(url));
      if (String(url) === CORE_URL) return Promise.resolve(CORE_BYTES);
      return Promise.reject(new Error(`404 ${url}`));
    },
    options: baseOptions({ evaluator: evaluator.evaluate }),
  });

  try {
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.deepEqual(fetchCalls, [CORE_URL], 'boot fetched only the dist unified core candidate');
    assert.ok(boot.core, 'unified core exposed on boot');
    assert.ok(boot.runtimeHandle, 'real AIR1 assembly handle created after pre-assembly script phase');

    const probe = boot.window.__bootfixProbe;
    assert.ok(probe, 'pre-assembly script probe ran');
    assert.equal(probe.inlineBoundInScript, true, 'inline provider was already bound when scripts ran');
    assert.equal(probe.valueBoundInScript, true, 'value provider was already bound when scripts ran');
    assert.deepEqual(probe.htmlMargins, ['1px', '2px', '1px', '2px']);
    assert.equal(probe.htmlColor, 'rgb(10, 20, 30)');
    assert.deepEqual(probe.scriptSetProperty, ['3px', '4px', '0.5']);

    const oracleCssTextAdapter = makeKernelOracles().inline;
    const expectedEntries = oracleCssTextAdapter.parseCssText('padding: 5px 6px; color: rgb(1, 2, 3);');
    assert.equal(probe.scriptCssTextGet, oracleCssTextAdapter.serializeEntries(expectedEntries));
    assert.equal(probe.scriptCssTextColor, 'rgb(1, 2, 3)');
    assert.equal(probe.canvas2dValueKernelOk, true);

    const box = boot.doc.getElementById('box');
    assert.deepEqual(box.style._entriesArray(), oracle.inline.parseCssText(CSS_TEXT), 'HTML inline style entries equal the kernel oracle');
    const scriptMade = boot.doc.getElementById('script-made');
    assert.deepEqual(
      scriptMade.style._entriesArray(),
      oracle.inline.parseCssText('padding: 5px 6px; color: rgb(1, 2, 3);'),
      'pre-assembly script cssText entries equal the kernel oracle',
    );

    const frame = boot.render(16);
    assert.equal(frame.rendered, true, `boot renders after early-bound assembly creation: ${JSON.stringify({ reason: frame.reason, code: frame.code, error: frame.error, assembly: frame.assembly ?? null, lastError: boot.diagnostics?.().errors?.slice?.(-1) })}`);
  } finally {
    boot.dispose();
  }

  assert.equal(getInlineCoreAdapterProvider(), null, 'boot.dispose restores prior null inline provider');
  assert.equal(getValueCoreAdapterProvider(), null, 'boot.dispose restores prior null value provider');
  assert.throws(
    () => boot.doc.createElement('span').style.setProperty('color', 'red'),
    InlineCoreAdapterError,
    'after boot teardown the disposed session provider is not left bound on module state',
  );
});

test('early inline provider boot: kernel spies prove pre-assembly script phase uses the boot dist core exports', async () => {
  const counts = { parseCssText: 0, setProperty: 0, serialize: 0, valueParseColor: 0 };
  const spiedExports = makeSpiedCoreExports(counts);
  const sentinels = makeSentinelAdapters();
  setInlineCoreAdapterProvider(sentinels.inline);
  setValueCoreAdapterProvider(sentinels.value);

  const seenInScript = {};
  const evaluator = createRecordingEvaluator({
    run(record) {
      const doc = record.win.document;
      seenInScript.inlineProvider = getInlineCoreAdapterProvider();
      seenInScript.valueProvider = getValueCoreAdapterProvider();
      seenInScript.parseBefore = counts.parseCssText;
      seenInScript.setBefore = counts.setProperty;
      seenInScript.valueBefore = counts.valueParseColor;

      const el = doc.createElement('div');
      el.style.setProperty('margin', '7px 9px');
      el.style.cssText = 'border-top-width: 2px; color: rgb(40, 50, 60)';
      record.win.__scriptEl = el;

      const ctx = doc.createElement('canvas').getContext('2d');
      ctx.shadowColor = 'rgb(40, 50, 60)';
      ctx.fillStyle = 'rgb(40, 50, 60)';
      ctx.fillRect(0, 0, 2, 2);
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    fetchBytes: (url) => Promise.reject(new Error(`unexpected fetch ${url}`)),
    options: baseOptions({
      unifiedCore: { exports: spiedExports },
      evaluator: evaluator.evaluate,
    }),
  });

  try {
    await boot.init();
    assert.notEqual(seenInScript.inlineProvider, null);
    assert.notEqual(seenInScript.inlineProvider, sentinels.inline, 'boot replaced sentinel inline provider before runScripts');
    assert.notEqual(seenInScript.valueProvider, null);
    assert.notEqual(seenInScript.valueProvider, sentinels.value, 'boot replaced sentinel value provider before runScripts');

    assert.ok(counts.parseCssText > seenInScript.parseBefore, 'script cssText assignment called dist parse_css_text export');
    assert.ok(counts.setProperty > seenInScript.setBefore, 'script setProperty called dist set_property export');
    assert.ok(counts.serialize > 0, 'script cssText getter called dist serialize_entries export');
    assert.ok(counts.valueParseColor > seenInScript.valueBefore, 'pre-assembly canvas color draw called dist value parse_color export');
    assert.equal(boot.core.exports.air_style_inline_parse_css_text !== undefined, true);
    const activeAdapter = resolveInlineCoreAdapter();
    assert.ok(activeAdapter && typeof activeAdapter.parseCssText === 'function');
    assert.equal(seenInScript.inlineProvider.exports, boot.core.exports, 'pre-assembly inline provider is backed by the boot unified core exports');

    const box = boot.doc.getElementById('box');
    assert.equal(box.style.getPropertyValue('margin-top'), '1px');
    assert.equal(box.style.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(boot.window.__scriptEl.style.getPropertyValue('border-top-width'), '2px');
  } finally {
    boot.dispose();
  }

  assert.equal(getInlineCoreAdapterProvider(), sentinels.inline, 'sentinel inline provider restored exactly after dispose');
  assert.equal(getValueCoreAdapterProvider(), sentinels.value, 'sentinel value provider restored exactly after dispose');
});

test('early inline provider boot: script failure after early binding rolls back prior providers during init rejection', async () => {
  const sentinels = makeSentinelAdapters();
  setInlineCoreAdapterProvider(sentinels.inline);
  setValueCoreAdapterProvider(sentinels.value);

  let scriptObservedBoundProviders = false;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const el = record.win.document.createElement('div');
      el.style.cssText = 'margin: 1px 2px; color: rgb(10, 20, 30)';
      el.style.setProperty('padding', '4px');
      scriptObservedBoundProviders = getInlineCoreAdapterProvider() !== sentinels.inline
        && getValueCoreAdapterProvider() !== sentinels.value;
      throw new Error('injected script failure after early binding');
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    fetchBytes: (url) => (url === CORE_URL ? Promise.resolve(CORE_BYTES) : Promise.reject(new Error(`404 ${url}`))),
    options: baseOptions({ evaluator: evaluator.evaluate }),
  });

  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.SCRIPT_ERROR);
      return true;
    });
    assert.equal(scriptObservedBoundProviders, true, 'script ran with boot-bound inline/value providers before failing');
    assert.equal(boot.state, 'failed');
    assert.equal(boot.runtimeHandle, null);
    assert.equal(getInlineCoreAdapterProvider(), sentinels.inline, 'failed init restored exact prior inline provider');
    assert.equal(getValueCoreAdapterProvider(), sentinels.value, 'failed init restored exact prior value provider');
  } finally {
    boot.dispose();
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinels.inline);
  assert.equal(getValueCoreAdapterProvider(), sentinels.value);
});

test('early inline provider boot: assembly factory failure after scripts ran restores exact prior providers and no disposed-session leak', async () => {
  const sentinels = makeSentinelAdapters();
  setInlineCoreAdapterProvider(sentinels.inline);
  setValueCoreAdapterProvider(sentinels.value);

  const scriptState = {};
  const evaluator = createRecordingEvaluator({
    run(record) {
      const el = record.win.document.createElement('div');
      el.style.setProperty('margin', '2px 4px');
      record.win.__preAssemblyStyle = el.style.getPropertyValue('margin-left');
      scriptState.ran = true;
      scriptState.inlineProviderInScript = getInlineCoreAdapterProvider();
      scriptState.valueProviderInScript = getValueCoreAdapterProvider();
    },
  });

  // Decoded precompiled rules tables pass boot normalization and script
  // execution, then fail kernel assembly construction AFTER scripts ran and
  // after assembly's own M541 inline/value binding nested over boot's.
  const decodedRules = decodePrecompiledRules(RULES_BYTES);
  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    fetchBytes: (url) => (url === CORE_URL ? Promise.resolve(CORE_BYTES) : Promise.reject(new Error(`404 ${url}`))),
    options: baseOptions({
      evaluator: evaluator.evaluate,
      precompiledRules: decodedRules,
    }),
  });

  try {
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.ASSEMBLY_FAILED);
      return true;
    });
    assert.equal(scriptState.ran, true, 'script phase completed before the injected assembly failure');
    assert.equal(boot.window.__preAssemblyStyle, '4px', 'pre-assembly setProperty worked before failure');
    assert.notEqual(scriptState.inlineProviderInScript, sentinels.inline);
    assert.notEqual(scriptState.valueProviderInScript, sentinels.value);
    assert.equal(boot.state, 'failed');
    assert.equal(getInlineCoreAdapterProvider(), sentinels.inline, 'exact prior inline provider restored on init failure');
    assert.equal(getValueCoreAdapterProvider(), sentinels.value, 'exact prior value provider restored on init failure');

    const leakedAdapter = scriptState.inlineProviderInScript;
    assert.throws(
      () => leakedAdapter.parseCssText('color: red'),
      (err) => err instanceof InlineCoreAdapterError && err.code === 'INLINE_CORE_ADAPTER_DISPOSED',
      'boot-owned inline adapter was disposed during failed-init teardown so no live session leaks',
    );
  } finally {
    boot.dispose();
  }
});

test('early inline provider boot: assembly creation/disposal LIFO keeps host CSSOM working until boot disposal restores prior providers', async () => {
  const sentinels = makeSentinelAdapters();
  setInlineCoreAdapterProvider(sentinels.inline);
  setValueCoreAdapterProvider(sentinels.value);

  let bootInlineProviderInScript = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      const el = record.win.document.createElement('div');
      el.style.setProperty('color', 'rgb(3, 4, 5)');
      bootInlineProviderInScript = getInlineCoreAdapterProvider();
    },
  });

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    fetchBytes: (url) => (url === CORE_URL ? Promise.resolve(CORE_BYTES) : Promise.reject(new Error(`404 ${url}`))),
    options: baseOptions({ evaluator: evaluator.evaluate }),
  });

  try {
    await boot.init();
    const bootInlineProvider = bootInlineProviderInScript;
    assert.ok(bootInlineProvider, 'boot installed an inline provider before scripts');

    const assemblyProvider = getInlineCoreAdapterProvider();
    assert.notEqual(assemblyProvider, sentinels.inline, 'assembly did not leave prior sentinel installed during assembly lifetime');
    assert.ok(assemblyProvider, 'module inline provider active during assembly lifetime');
    assert.equal(getValueCoreAdapterProvider() !== null, true, 'value provider active during assembly lifetime');

    const asmHandle = boot.runtimeHandle;
    const disposed = asmHandle.dispose();
    assert.equal(disposed.disposed, true);
    assert.equal(getInlineCoreAdapterProvider(), bootInlineProvider, 'assembly.dispose restores the boot provider beneath it (LIFO)');
    assert.equal(getValueCoreAdapterProvider().name, 'value-core-adapter');

    const box = boot.doc.getElementById('box');
    box.style.setProperty('margin-left', '42px');
    assert.equal(box.style.getPropertyValue('margin-left'), '42px', 'host document CSSOM still kernel-bound after assembly disposal');
    box.style.cssText = 'margin: 1px 2px; color: rgb(10, 20, 30)';
    assert.equal(box.style.getPropertyValue('color'), 'rgb(10, 20, 30)');
    assert.equal(resolveValueCoreAdapter() !== null, true, 'value adapter still resolvable while boot is live');

    boot.dispose();
    assert.equal(getInlineCoreAdapterProvider(), sentinels.inline, 'boot.dispose restores original sentinel inline provider');
    assert.equal(getValueCoreAdapterProvider(), sentinels.value, 'boot.dispose restores original sentinel value provider');
  } finally {
    boot.dispose();
  }
});

test('early inline provider boot: boot disposal does not clobber a provider rebound by a foreign owner', async () => {
  const sentinels = makeSentinelAdapters();
  setInlineCoreAdapterProvider(null);
  setValueCoreAdapterProvider(null);

  const boot = createAirGameBoot({
    env: createFakeEnv({ gl: createMockGL2({}) }).env,
    baseUrl: BASE,
    fetchBytes: (url) => (url === CORE_URL ? Promise.resolve(CORE_BYTES) : Promise.reject(new Error(`404 ${url}`))),
    options: baseOptions({ evaluator: createRecordingEvaluator().evaluate }),
  });

  await boot.init();
  const foreignInline = makeKernelOracles().inline;
  const foreignValue = makeKernelOracles().value;
  setInlineCoreAdapterProvider(foreignInline);
  setValueCoreAdapterProvider(foreignValue);
  boot.dispose();

  assert.equal(getInlineCoreAdapterProvider(), foreignInline, 'ownership-guarded restore leaves foreign inline provider untouched');
  assert.equal(getValueCoreAdapterProvider(), foreignValue, 'ownership-guarded restore leaves foreign value provider untouched');
});
