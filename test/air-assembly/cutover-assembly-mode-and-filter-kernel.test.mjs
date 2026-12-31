// M562: cutover of assembly JS mode constants and assembly filter parsing to
// the value-core kernel.
//
// (a) `STYLE_KERNEL_MODE_JS` and `RENDER_PLAN_MODE_JS` are no longer exported
//     by `src/air-assembly/assembly.mjs`, every other prior named export is
//     still present, and explicit `styleKernelMode: 'js'` / `renderPlanMode:
//     'js'` still fail closed with `AirAssemblyError(INVALID_OPTIONS)` while
//     omitted/null defaults stay `'kernel'`.
// (b) On real dist-v5 bytes with a `createValueCoreAdapter` spy on
//     `air_style_value_parse_filter`, assembly filter and backdrop-filter
//     declarations parsed on the assembly render path call the Rust value
//     kernel (spy count > 0 for both `blur` and `brightness`), and invalid CSS
//     filter syntax keeps its `null` (no chain) contract rather than throwing.
// (c) A kernel status 11 (`OUT_OF_BOUNDS`) fault on `air_style_value_parse_filter`
//     propagates a typed `ValueCoreAdapterError(OOB, status 11)` out of the
//     assembly API instead of being swallowed into `filter: none`.
// (d) When unbound (`resolveValueCoreAdapter() === null`, `valueCore: null` +
//     `setValueCoreAdapterProvider(null)`), assembly filter parsing fails
//     closed with a typed `ValueCoreAdapterError` instead of running a JS
//     filter parser or dropping silently to `filter: none`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as ns from '../../src/air-assembly/assembly.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_KERNEL_STATUS,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createFakePlatform, createBackdropCapableGL2, createMockGL2 } from './helpers.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const PRIOR_EXPORT_NAMES = [
  'AIR1_ASSEMBLY_VERSION',
  'RENDER_PLAN_MODE_JS',
  'RENDER_PLAN_MODE_KERNEL',
  'STYLE_KERNEL_MODE_JS',
  'STYLE_KERNEL_MODE_KERNEL',
  'createAir1RuntimeAssembly',
  'decodePrecompiledRules',
  'default',
  'normalizePrecompiledRulesOption',
];
const EXPECTED_CURRENT_EXPORTS = PRIOR_EXPORT_NAMES
  .filter((name) => name !== 'STYLE_KERNEL_MODE_JS' && name !== 'RENDER_PLAN_MODE_JS')
  .sort();

const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
});

let coreCache = null;
function distV5Core() {
  if (coreCache === null) {
    const buf = fs.readFileSync(DIST_V5_URL);
    const wasmBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    coreCache = loadCoreWasm({ wasmBytes, abi: 5 });
  }
  return coreCache;
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

// Build a wrapper export table over dist-v5 so `createValueCoreAdapter` and the
// assembly both execute the same spy / fault hooks on `air_style_value_parse_filter`.
function makeSpiedValueExports({ onParseFilter, faultStatus = null } = {}) {
  const core = distV5Core();
  const state = {
    calls: [],
    enabled: true,
    faultStatus,
    lastStatus: 0,
  };
  const exportsObj = {};
  for (const key of Object.keys(core.exports)) {
    let value;
    if (key === 'air_style_value_parse_filter') {
      value = (...args) => {
        const [ptr, len] = args;
        const text = new TextDecoder().decode(new Uint8Array(core.memory.buffer, ptr, len));
        state.calls.push(text);
        if (typeof onParseFilter === 'function') onParseFilter(text, args);
        let status;
        if (state.enabled && state.faultStatus !== null) {
          status = state.faultStatus;
        } else {
          status = core.exports.air_style_value_parse_filter(...args);
        }
        state.lastStatus = status >>> 0;
        return status;
      };
    } else if (key === 'air_style_value_error_code') {
      value = () => state.lastStatus;
    } else {
      value = core.exports[key];
    }
    Object.defineProperty(exportsObj, key, { enumerable: true, value });
  }
  const binding = { exports: exportsObj, memory: core.memory, capabilities: core.capabilities };
  return { binding, state };
}

function makeAssemblyOptions(extra = {}, rules = ['#box { width: 120px; height: 40px; background-color: #204060; }']) {
  const core = distV5Core();
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const platform = createFakePlatform({ gl: createBackdropCapableGL2(createMockGL2({})), viewport: VIEWPORT });
  return {
    platform,
    doc: buildDocumentFromHtml('<div id="box"></div>'),
    precompiledRules: baked.bytes,
    unifiedCore: core,
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
    ...extra,
  };
}

function closeHandle(handle) {
  try {
    if (handle && typeof handle.dispose === 'function') handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function expectInvalidOptions(fn, label, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected createAir1RuntimeAssembly to throw`);
  assert.ok(caught instanceof AirAssemblyError, `${label}: expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `${label}: expected INVALID_OPTIONS, got ${caught.code}: ${caught.message}`);
  if (pattern) assert.match(caught.message, pattern, `${label}: message pattern`);
  return caught;
}

test('M562 (a) assembly.mjs drops the two JS mode constants, keeps all other exports, and rejects js modes', () => {
  for (const name of PRIOR_EXPORT_NAMES) {
    if (name === 'STYLE_KERNEL_MODE_JS' || name === 'RENDER_PLAN_MODE_JS') continue;
    assert.ok(name in ns, `prior export ${name} still present`);
  }
  assert.equal('STYLE_KERNEL_MODE_JS' in ns, false, 'STYLE_KERNEL_MODE_JS is not exported');
  assert.equal('RENDER_PLAN_MODE_JS' in ns, false, 'RENDER_PLAN_MODE_JS is not exported');
  assert.deepEqual(Object.keys(ns).sort(), EXPECTED_CURRENT_EXPORTS, 'exact named export surface');
  assert.equal(ns.STYLE_KERNEL_MODE_KERNEL, 'kernel');
  assert.equal(ns.RENDER_PLAN_MODE_KERNEL, 'kernel');
  assert.equal(typeof ns.createAir1RuntimeAssembly, 'function');
  assert.equal(ns.default, ns.createAir1RuntimeAssembly);

  // Minimal platform-only options: mode normalization fails closed before any binding checks.
  const barePlatform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
  expectInvalidOptions(
    () => createAir1RuntimeAssembly({ platform: barePlatform, styleKernelMode: 'js' }),
    'bare styleKernelMode js',
    /styleKernelMode.*retired/,
  );
  expectInvalidOptions(
    () => createAir1RuntimeAssembly({ platform: barePlatform, renderPlanMode: 'js' }),
    'bare renderPlanMode js',
    /renderPlanMode 'js'.*retired/,
  );

  // Fully valid kernel options: explicit 'js' on either option still fails closed.
  expectInvalidOptions(
    () => createAir1RuntimeAssembly(makeAssemblyOptions({ styleKernelMode: 'js' })),
    'valid-options styleKernelMode js',
    /styleKernelMode.*retired/,
  );
  expectInvalidOptions(
    () => createAir1RuntimeAssembly(makeAssemblyOptions({ renderPlanMode: 'js' })),
    'valid-options renderPlanMode js',
    /renderPlanMode 'js'.*retired/,
  );
});

test('M562 (a2) omitted/null mode defaults stay kernel and assembly.mjs has zero values.mjs imports', async () => {
  for (const extra of [{}, { styleKernelMode: null, renderPlanMode: null }]) {
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions(extra));
    try {
      assert.equal(handle.styleKernelMode, 'kernel');
      assert.equal(handle.renderPlanMode, 'kernel');
      assert.equal(handle.runtime.renderPlanMode, 'kernel');
      await handle.ready;
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `default kernel frame renders: ${frame.error}`);
    } finally {
      closeHandle(handle);
    }
  }

  const source = fs.readFileSync(new URL('../../src/air-assembly/assembly.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('values.mjs'), false, 'assembly.mjs has zero values.mjs references');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'no node: imports');
  assert.equal(source.includes('\r'), false, 'LF-only');
  assert.equal(/\bSTYLE_KERNEL_MODE_JS\b/.test(source), false, 'no STYLE_KERNEL_MODE_JS token in source');
  assert.equal(/\bRENDER_PLAN_MODE_JS\b/.test(source), false, 'no RENDER_PLAN_MODE_JS token in source');
});

test('M562 (b) assembly filter & backdrop-filter paths call value-core air_style_value_parse_filter', async () => {
  const { binding, state } = makeSpiedValueExports();
  // Bind via createValueCoreAdapter + setValueCoreAdapterProvider, and pass the
  // same adapter/binding into the assembly scope so M520 scope binding and the
  // module provider both resolve to this adapter (never auto-overridden by
  // unifiedCore feature detection).
  const adapter = createValueCoreAdapter(binding);
  setValueCoreAdapterProvider(adapter);

  const doc = buildDocumentFromHtml(
    '<div id="box" style="width: 120px; height: 40px; filter: blur(3px); backdrop-filter: brightness(1.2)"></div>',
  );
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc,
    valueCore: adapter,
    // unifiedCore also carries the spy table so feature-detected auto-binding
    // cannot install a non-spy provider inside this scope.
    unifiedCore: binding,
  }, ['#box { width: 120px; height: 40px; }']));
  try {
    assert.equal(resolveValueCoreAdapter(), adapter, 'module-level resolveValueCoreAdapter sees the bound adapter');
    assert.equal(getValueCoreAdapterProvider(), adapter, 'module provider is the bound adapter');
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(resolveValueCoreAdapter(), adapter, 'adapter still bound after ready');

    state.calls.length = 0;
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `filter frame renders: ${frame.error}`);
    assert.ok(state.calls.length > 0, `air_style_value_parse_filter spy called >0 times (got ${state.calls.length})`);
    assert.ok(state.calls.includes('blur(3px)'), `filter blur(3px) reached kernel: ${JSON.stringify(state.calls)}`);
    assert.ok(state.calls.includes('brightness(1.2)'), `backdrop-filter brightness(1.2) reached kernel: ${JSON.stringify(state.calls)}`);

    // Stylesheet declaration path (not just inline style) also routes through the kernel.
    state.calls.length = 0;
    const doc2 = buildDocumentFromHtml('<div id="sheetBox" class="glass"></div>');
    const handle2 = createAir1RuntimeAssembly(makeAssemblyOptions({
      doc: doc2,
      valueCore: binding,
      unifiedCore: binding,
    }, ['.glass { width: 80px; height: 30px; filter: blur(2px); backdrop-filter: brightness(1.4); }']));
    try {
      await handle2.ready;
      state.calls.length = 0;
      handle2.doc.getElementById('sheetBox').style.setProperty('filter', 'blur(2px)');
      handle2.doc.getElementById('sheetBox').style.setProperty('backdrop-filter', 'brightness(1.4)');
      handle2.doc.flushDirtyBatch();
      const frame2 = handle2.renderFrame(16);
      assert.equal(frame2.rendered, true, `stylesheet filter frame renders: ${frame2.error}`);
      assert.ok(state.calls.length > 0, 'stylesheet filter/backdrop-filter parse hit the kernel');
    } finally {
      closeHandle(handle2);
    }
  } finally {
    closeHandle(handle);
  }

  // After dispose the assembly restores the prior provider; here prior was
  // explicitly `adapter`, so clear it and verify explicit `valueCore` binding
  // (without any pre-existing module provider) also routes through the kernel.
  setValueCoreAdapterProvider(null);
  assert.equal(resolveValueCoreAdapter(), null);
  const { binding: binding2, state: state2 } = makeSpiedValueExports();
  const scoped = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc: buildDocumentFromHtml('<div id="box" style="filter: blur(4px); backdrop-filter: brightness(1.1)"></div>'),
    valueCore: binding2,
    unifiedCore: binding2,
  }));
  try {
    await scoped.ready;
    assert.notEqual(resolveValueCoreAdapter(), null, 'assembly scope installed value provider');
    const f = scoped.renderFrame(16);
    assert.equal(f.rendered, true, `scoped frame rendered: ${f.error}`);
    assert.ok(state2.calls.includes('blur(4px)'));
    assert.ok(state2.calls.includes('brightness(1.1)'));
  } finally {
    closeHandle(scoped);
  }
  assert.equal(resolveValueCoreAdapter(), null, 'dispose restores unbound module provider');
});

test('M562 (b2) invalid CSS filter syntax stays null (no chain) without failing the frame', async () => {
  const { binding, state } = makeSpiedValueExports();
  const adapter = createValueCoreAdapter(binding);
  assert.equal(adapter.parseFilterList('bogus(1px'), null, 'adapter contract: invalid filter syntax -> null');
  assert.deepEqual(adapter.parseFilterList('none'), [], 'adapter contract: none -> []');

  const doc = buildDocumentFromHtml('<div id="box" style="width: 60px; height: 40px; filter: blur(3px); backdrop-filter: brightness(1.2)"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({ doc, valueCore: binding, unifiedCore: binding }));
  try {
    await handle.ready;
    const box = doc.getElementById('box');
    state.calls.length = 0;
    box.style.setProperty('filter', 'not-a-valid-filter(');
    box.style.setProperty('backdrop-filter', 'blur(nope)');
    let frame = null;
    assert.doesNotThrow(() => {
      frame = handle.renderFrame(16);
    }, 'invalid CSS filter syntax must not throw');
    assert.equal(frame.rendered, true, `invalid filter syntax does not fail the frame: ${frame.error}`);
    assert.ok(state.calls.includes('not-a-valid-filter('), 'invalid filter text went to kernel parseFilterList');
    assert.ok(state.calls.includes('blur(nope)'), 'invalid backdrop-filter text went to kernel parseFilterList');
  } finally {
    closeHandle(handle);
  }
});

test('M562 (c) status 11 fault on parse_filter_list propagates ValueCoreAdapterError (never swallowed to filter:none)', async () => {
  const { binding, state } = makeSpiedValueExports({ faultStatus: VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS });
  const adapter = createValueCoreAdapter(binding);
  const doc = buildDocumentFromHtml('<div id="box" style="width: 120px; height: 40px"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({ doc, valueCore: adapter, unifiedCore: binding }));
  try {
    await handle.ready;
    const box = doc.getElementById('box');
    box.style.setProperty('filter', 'blur(3px)');
    box.style.setProperty('backdrop-filter', 'brightness(1.2)');
    state.calls.length = 0;
    state.enabled = true;

    assert.throws(
      () => handle.renderFrame(16),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
        && err.status === 11,
      'status 11 kernel fault surfaces as typed ValueCoreAdapterError OOB(status 11) from handle.renderFrame',
    );
    assert.ok(state.calls.length > 0, 'kernel parse_filter_list was actually called');

    // Even a clean follow-up render frame must not silently paint the chain as none
    // while the fault persists.
    assert.throws(
      () => handle.renderFrame(32),
      (err) => err instanceof ValueCoreAdapterError && err.status === 11,
      'fault stays fail-closed on subsequent frames',
    );

    // Turning the kernel fault off and mutating the filter recovers cleanly.
    state.faultStatus = null;
    box.style.setProperty('filter', 'blur(5px)');
    let recovered = null;
    assert.doesNotThrow(() => {
      recovered = handle.renderFrame(48);
    }, 'recovers once kernel stops returning status 11');
    assert.equal(recovered.rendered, true, `recovered frame renders: ${recovered.error}`);
  } finally {
    closeHandle(handle);
  }
});

test('M562 (c2) status 11 fault on backdrop-filter-only chains also propagates ValueCoreAdapterError', async () => {
  const { binding, state } = makeSpiedValueExports({ faultStatus: VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS });
  const doc = buildDocumentFromHtml('<div id="box" style="width: 100px; height: 50px; backdrop-filter: blur(6px)"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({ doc, valueCore: binding, unifiedCore: binding }));
  try {
    await handle.ready;
    assert.throws(
      () => handle.renderFrame(16),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.OOB && err.status === 11,
    );
    assert.ok(state.calls.includes('blur(6px)'), 'backdrop-filter text reached the faulting kernel export');
  } finally {
    closeHandle(handle);
  }
});

test('M562 (d) unbound resolveValueCoreAdapter() === null fails closed (no JS filter parse, no filter:none)', async () => {
  setValueCoreAdapterProvider(null);
  const { binding, state } = makeSpiedValueExports();
  // `valueCore: null` explicitly opts the assembly scope out of M520 unified-core
  // value provider auto-binding, and module provider is null: resolveValueCoreAdapter()
  // returns null inside the assembly scope.
  const doc = buildDocumentFromHtml('<div id="box" style="width: 100px; height: 40px; filter: blur(3px); backdrop-filter: brightness(1.2)"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc,
    valueCore: null,
    inlineCore: null,
    unifiedCore: binding,
  }));
  try {
    assert.equal(getValueCoreAdapterProvider(), null, 'valueCore:null left module provider unset during scope');
    assert.equal(resolveValueCoreAdapter(), null, 'unbound resolveValueCoreAdapter() === null');
    await handle.ready;
    assert.equal(resolveValueCoreAdapter(), null, 'still unbound after ready');
    state.calls.length = 0;

    let thrown = null;
    try {
      handle.renderFrame(16);
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError when unbound, got ${thrown && thrown.name}: ${thrown && thrown.message}`);
    assert.equal(typeof thrown.code, 'string', 'typed error code present');
    assert.equal(state.calls.length, 0, 'no kernel parse ran while unbound');

    // Also unbound when a non-value core assembly runs with default (no valueCore) options
    // and module provider cleared after construction.
    setValueCoreAdapterProvider(null);
    const handle2 = createAir1RuntimeAssembly(makeAssemblyOptions({
      doc: buildDocumentFromHtml('<div id="box" style="filter: blur(3px)"></div>'),
      valueCore: null,
      inlineCore: null,
      unifiedCore: binding,
    }));
    try {
      await handle2.ready;
      setValueCoreAdapterProvider(null);
      assert.equal(resolveValueCoreAdapter(), null);
      assert.throws(
        () => handle2.renderFrame(16),
        (err) => err instanceof ValueCoreAdapterError,
        'module provider cleared to null after construction also fails closed typed',
      );
    } finally {
      closeHandle(handle2);
    }
  } finally {
    closeHandle(handle);
    setValueCoreAdapterProvider(null);
  }
});
