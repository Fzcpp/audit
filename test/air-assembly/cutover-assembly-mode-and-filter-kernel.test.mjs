// M562: cutover of assembly JS mode constants and assembly filter handling to
// the Rust style kernel + value-core kernel.
//
// Architecture under test (kernel-only assembly, ADR-030 / ADR-032 / ADR-033):
// - The retired mode constants (both JS and kernel spellings) are gone from
//   assembly.mjs; the engine is kernel-only with no JS engine fallback path, so
//   legacy mode option keys on the JS options object are ignored and the pure
//   kernel path still executes.
// - Element and pseudo `filter` / `backdrop-filter` chains are cascaded and parsed
//   by the Rust style kernel into StyleRecord v2 ref words 112 (`filters`) and 113
//   (`backdropFilters`) plus v2 side tables. render-plan-core consumes those v2
//   rows/side tables directly (`normalizeStyleRecordV2Only` +
//   `mergeV2HostExtrasFields`, which only reads `extras.filter` /
//   `extras.backdropFilter` when the ref word is 0 and whose `checkStyleSupport`
//   fails closed on non-row chains).
// - assembly.mjs therefore installs NO kernel-only JS filter/cascade bridge:
//   `styleResolver` omits `getBoxExtras` (per `createStyleKernelResolverView`),
//   so `boxExtrasOf` / `pseudoBoxExtrasOf` filter providers are not installed,
//   no losing raw CSS declarations are re-parsed from DOM/source-order guesses,
//   no pre-frame per-element walk runs, and filters are NOT double-parsed per
//   frame via `air_style_value_parse_filter` (the style kernel calls
//   `parse_filter_list` inside Rust).
// - Where assembly.mjs legitimately parses filter strings through the value-core
//   adapter (`parseBackdropFilterList` and `adaptBackdropFilterExtrasForPaint`
//   on a resolver that supplies `getBoxExtras` side entries), routing is 100%
//   through lazy `resolveValueCoreAdapter().parseFilterList`: unbound adapter
//   (`null`) fails closed with typed `ValueCoreAdapterError`, kernel status 11
//   faults propagate `ValueCoreAdapterError(OOB, status=11)` (never swallowed
//   into `filter: none` by the extras helper's catch), and invalid CSS filter
//   syntax still yields `null` / leaves the chain unchanged without throwing.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import * as ns from '../../src/air-assembly/assembly.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const cssomCoreBytes = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const cssomCoreExports = new WebAssembly.Instance(new WebAssembly.Module(cssomCoreBytes), {}).exports;
const cssomInlineAdapter = createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory });
let priorInlineProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(cssomInlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});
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
const ASSEMBLY_FILE_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WORD_FILTERS = SIDE_TABLE_REF_WORD.filters;
const WORD_BACKDROP_FILTERS = SIDE_TABLE_REF_WORD.backdropFilters;

const PRIOR_EXPORT_NAMES = [
  'AIR1_ASSEMBLY_VERSION',
  'RENDER_PLAN_MODE_KERNEL',
  'STYLE_KERNEL_MODE_KERNEL',
  'createAir1RuntimeAssembly',
  'decodePrecompiledRules',
  'default',
  'normalizePrecompiledRulesOption',
];
const EXPECTED_CURRENT_EXPORTS = PRIOR_EXPORT_NAMES
  .filter((name) => name !== 'STYLE_KERNEL_MODE_KERNEL' && name !== 'RENDER_PLAN_MODE_KERNEL')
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

// Wrapper export table over dist for `air_style_value_parse_filter` (the
// wasm export backing `createValueCoreAdapter(...).parseFilterList`). Keeps the
// adapter error slot in sync on injected faults so `verifyErrorSlot` sees a
// consistent status + `air_style_value_error_code()` pair.
function makeSpiedValueExports({ onParseFilter } = {}) {
  const core = distV5Core();
  const state = {
    calls: [],
    faultStatus: null,
    faultPredicate: null,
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
        let status = core.exports.air_style_value_parse_filter(...args);
        if (typeof onParseFilter === 'function') onParseFilter(text, args);
        if (state.faultStatus !== null) {
          const match = state.faultPredicate === null || state.faultPredicate(text);
          if (match) status = state.faultStatus;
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

function presentCapture() {
  const plans = [];
  return {
    plans,
    composite: {
      present(ctx) {
        if (ctx && ctx.plan) plans.push(ctx.plan);
      },
    },
  };
}

function filterRoleItems(plan) {
  if (!plan || !Array.isArray(plan.items)) return [];
  return plan.items.filter((item) => item && item.role === 'filter');
}

function backdropBlurItems(plan) {
  if (!plan || !Array.isArray(plan.items)) return [];
  return plan.items.filter((item) => item && item.kind === 8);
}

function expectInvalidOptions(fn, label, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected createAir1RuntimeAssembly to throw`);
  assert.ok(caught instanceof AirAssemblyError, `${label}: expected AirAssemblyError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.equal(caught.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `${label}: expected INVALID_OPTIONS, got ${caught.code}: ${caught.message}`);
  if (pattern) assert.match(caught.message, pattern, `${label}: message pattern`);
  return caught;
}

// Load assembly.mjs with all relative imports rewritten to absolute file URLs
// so an added `export { ... }` test hook can exercise the real module-internal
// kernel-only filter parse helpers directly against the module-level value-core
// provider (`resolveValueCoreAdapter()`).
let helperModulePromise = null;
function loadAssemblyFilterHelpers() {
  if (helperModulePromise) return helperModulePromise;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm562-asm-filter-'));
  const filePath = path.join(dir, 'assembly-under-test.mjs');
  const asmUrl = ASSEMBLY_FILE_URL.href;
  let source = fs.readFileSync(ASSEMBLY_FILE_URL, 'utf8');
  source = source.replace(/(from\s+['"])(\.[^'"]*)(['"])/g, (_m, pre, rel, post) => pre + new URL(rel, asmUrl).href + post);
  source += '\nexport { parseBackdropFilterList, adaptBackdropFilterExtrasForPaint };\n';
  fs.writeFileSync(filePath, source, 'utf8');
  helperModulePromise = import(pathToFileURL(filePath).href)
    .then((mod) => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_cleanupError) {
        // best-effort temp cleanup
      }
      return mod;
    });
  return helperModulePromise;
}

test('M562 (a) assembly.mjs drops the retired mode constants, keeps the kernel-only export surface, and ignores legacy mode keys', () => {
  for (const name of EXPECTED_CURRENT_EXPORTS) {
    assert.ok(name in ns, `prior export ${name} still present`);
  }
  assert.equal('STYLE_KERNEL_MODE_JS' in ns, false, 'STYLE_KERNEL_MODE_JS is not exported');
  assert.equal('RENDER_PLAN_MODE_JS' in ns, false, 'RENDER_PLAN_MODE_JS is not exported');
  assert.equal('STYLE_KERNEL_MODE_KERNEL' in ns, false, 'STYLE_KERNEL_MODE_KERNEL is not exported');
  assert.equal('RENDER_PLAN_MODE_KERNEL' in ns, false, 'RENDER_PLAN_MODE_KERNEL is not exported');
  assert.deepEqual(Object.keys(ns).sort(), EXPECTED_CURRENT_EXPORTS, 'exact named export surface');
  assert.equal(typeof ns.createAir1RuntimeAssembly, 'function');
  assert.equal(ns.default, ns.createAir1RuntimeAssembly);

  // Legacy mode keys are ignored by the JS options object: with real options the
  // pure kernel path still constructs, resolves styles through the kernel facade
  // and renders.
  for (const extra of [
    { styleKernelMode: 'js' },
    { renderPlanMode: 'js' },
    { styleKernelMode: 'kernel', renderPlanMode: 'kernel' },
    { renderPlanFallback: 'js' },
  ]) {
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions(extra));
    try {
      assert.notEqual(handle.styleKernelFacade, null, `${JSON.stringify(extra)}: kernel facade constructed`);
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', 'kernel resolver view is active');
      assert.ok(handle.runtime.renderPlanCore, 'kernel render-plan core adapter resolved from the unified core');
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `${JSON.stringify(extra)}: kernel frame renders: ${frame.error}`);
      assert.equal(handle.getStats().kernelPlanBuilds, 1, 'frame built through the kernel adapter');
      assert.equal(handle.getStats().kernelFallbacks, 0, 'no JS fallback');
    } finally {
      closeHandle(handle);
    }
  }
});

test('M562 (a2) legacy mode keys keep the kernel path active and assembly.mjs has zero values.mjs references', async () => {
  for (const extra of [{}, { styleKernelMode: null, renderPlanMode: null }]) {
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions(extra));
    try {
      assert.equal('styleKernelMode' in handle, false, 'legacy style mode knob is not exposed on the handle');
      assert.equal('renderPlanMode' in handle, false, 'legacy render-plan mode knob is not exposed on the handle');
      assert.notEqual(handle.styleKernelFacade, null, 'kernel style facade constructed');
      assert.ok(handle.runtime.renderPlanCore, 'kernel render-plan core adapter resolved');
      await handle.ready;
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `default kernel frame renders: ${frame.error}`);
    } finally {
      closeHandle(handle);
    }
  }

  const source = fs.readFileSync(ASSEMBLY_FILE_URL, 'utf8');
  assert.equal(source.includes('values.mjs'), false, 'assembly.mjs has zero values.mjs references');
  assert.equal(/from\s+['"][^'"]*values\.mjs['"]/.test(source), false, 'no values.mjs import');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'no node: imports');
  assert.equal(source.includes('\r'), false, 'LF-only');
  assert.equal(/\bSTYLE_KERNEL_MODE_JS\b/.test(source), false, 'no STYLE_KERNEL_MODE_JS token in source');
  assert.equal(/\bRENDER_PLAN_MODE_JS\b/.test(source), false, 'no RENDER_PLAN_MODE_JS token in source');
  assert.equal(/\bSTYLE_KERNEL_MODE_KERNEL\b/.test(source), false, 'no STYLE_KERNEL_MODE_KERNEL token in source');
  assert.equal(/\bRENDER_PLAN_MODE_KERNEL\b/.test(source), false, 'no RENDER_PLAN_MODE_KERNEL token in source');
  assert.equal(/\bstyleKernelMode\b/.test(source), false, 'no legacy style mode option key in source');
  assert.equal(/\brenderPlanMode\b/.test(source), false, 'no legacy render-plan mode option key in source');
  assert.equal(/\brenderPlanFallback\b/.test(source), false, 'no legacy render-plan fallback key in source');
  assert.equal(/parseFilterList\s*\(/.test(source), true, 'parseFilterList invoked only through adapter member calls');
  assert.equal(/\bparseFilterList\s*\(/g.test(source.replace(/\.\s*parseFilterList\s*\(/g, '')), false, 'no bare parseFilterList( calls in assembly.mjs');
});

test('M562 (b) element filter & backdrop-filter come from style-kernel v2 rows/side tables (not a JS value-core re-parse bridge)', async () => {
  setValueCoreAdapterProvider(null);
  const { binding, state } = makeSpiedValueExports();
  const adapter = createValueCoreAdapter(binding);
  setValueCoreAdapterProvider(adapter);
  const capture = presentCapture();

  const doc = buildDocumentFromHtml(
    '<div id="box" style="width:120px;height:40px;background:#204060;filter:blur(3px);backdrop-filter:blur(4px) brightness(1.2)"></div>',
  );
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc,
    valueCore: adapter,
    inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
    unifiedCore: binding,
    composite: capture.composite,
  }, ['#box { width: 120px; height: 40px; background: #204060; }']));
  try {
    assert.equal(resolveValueCoreAdapter(), adapter, 'module-level resolveValueCoreAdapter sees the bound adapter');
    await handle.ready;
    assert.equal(typeof handle.styleResolver.getBoxExtras, 'undefined', 'kernel resolver view omits getBoxExtras');
    state.calls.length = 0;
    capture.plans.length = 0;

    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `filter frame renders: ${frame.error}`);
    assert.equal(capture.plans.length, 1, 'composite present observed the full kernel render plan');
    const plan = capture.plans[0];
    const box = handle.doc.getElementById('box');
    const row = handle.styleResolver.getStyleRecordV2(box);
    assert.ok(row && row.length >= 128, '128-word v2 row present');
    assert.equal(row[WORD_FILTERS] >>> 0, 1, 'v2 row word 112 (filters ref) is nonzero from style kernel');
    assert.equal(row[WORD_BACKDROP_FILTERS] >>> 0, 1, 'v2 row word 113 (backdropFilters ref) is nonzero from style kernel');

    const sideTables = handle.styleResolver.getStyleRecordV2SideTables();
    assert.ok(Array.isArray(sideTables.filters) && sideTables.filters.length >= 1, 'style kernel side table carries filter chain');
    assert.ok(Array.isArray(sideTables.backdropFilters) && sideTables.backdropFilters.length >= 1, 'style kernel side table carries backdrop filter chain');

    const computed = handle.styleResolver.getComputedBox(box);
    assert.deepEqual(computed.filter.map((s) => s.type), ['blur']);
    assert.equal(computed.filter[0].value, 3);
    assert.deepEqual(computed.backdropFilter.map((s) => s.type), ['blur', 'brightness']);

    const roleFilters = filterRoleItems(plan);
    assert.equal(roleFilters.length, 1, 'exactly one rendered filter item staged from v2 side table');
    assert.equal(roleFilters[0].extra[0], 3, 'rendered filter item blur = 3px from kernel side table');
    assert.ok(plan.filters.length >= 1 && plan.filters.some((f) => f.blur === 3), 'plan.filters mirror carries blur 3px');

    const backdropItems = backdropBlurItems(plan);
    assert.equal(backdropItems.length, 1, 'one backdrop-blur item staged from backdropFilters side table');
    assert.equal(backdropItems[0].extra[0], 4, 'backdrop blur = 4px from kernel side table');

    assert.equal(state.calls.length, 0, `no JS air_style_value_parse_filter re-parse per frame (got ${JSON.stringify(state.calls)})`);
  } finally {
    closeHandle(handle);
    setValueCoreAdapterProvider(null);
  }

  // Single element with ONLY filter: blur(3px) also has zero duplicate value-core filter parses per frame.
  const { binding: b2, state: s2 } = makeSpiedValueExports();
  const a2 = createValueCoreAdapter(b2);
  setValueCoreAdapterProvider(null);
  assert.equal(getValueCoreAdapterProvider(), null, 'provider cleared before scoped assembly construction');
  const capture2 = presentCapture();
  const handle2 = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc: buildDocumentFromHtml('<div id="box" style="width:100px;height:30px;background:#102030;filter:blur(3px)"></div>'),
    valueCore: a2,
    inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
    unifiedCore: b2,
    composite: capture2.composite,
  }));
  try {
    await handle2.ready;
    s2.calls.length = 0;
    capture2.plans.length = 0;
    const f = handle2.renderFrame(16);
    assert.equal(f.rendered, true, `scoped frame rendered: ${f.error}`);
    assert.equal(s2.calls.length, 0, 'filter chain is not re-parsed via value-core adapter on renderFrame');
    assert.equal(filterRoleItems(capture2.plans[0]).length, 1, 'filter item still staged from style kernel side table');
    assert.equal(filterRoleItems(capture2.plans[0])[0].extra[0], 3);
  } finally {
    closeHandle(handle2);
  }
  assert.equal(resolveValueCoreAdapter(), null, 'dispose restores unbound module provider');
});

// Known src/ defect: synthetic pseudo layout nodes ({ nodeType: 1, tag: '::before', pseudoOf, pseudo })
// reach resolver.getVerticalAlign/getAspectRatio as AST1 root and Rust decode_tree rejects the
// encoded tree with BAD_PARENT (status 105). See tower.finding/report for the src/ patch.
test('M562 (b2) ::before filter comes from style kernel side tables and renders filter items on both bound and unbound value-core states', async () => {
  for (const bind of [true, false]) {
    setValueCoreAdapterProvider(null);
    const { binding, state } = makeSpiedValueExports();
    const adapter = createValueCoreAdapter(binding);
    if (bind) setValueCoreAdapterProvider(adapter);
    const capture = presentCapture();
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
      doc: buildDocumentFromHtml('<div id="box" class="pb"></div>'),
      valueCore: bind ? binding : null,
      inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
      unifiedCore: binding,
      composite: capture.composite,
    }, ['.pb::before { content: "x"; display: block; width: 30px; height: 20px; background: #ff0000; filter: blur(2px); }']));
    try {
      await handle.ready;
      state.calls.length = 0;
      capture.plans.length = 0;
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `::before frame renders (bind=${bind}): ${frame.error}`);

      const el = handle.doc.getElementById('box');
      const pseudoRow = handle.styleResolver.getStyleRecordV2(el, '::before');
      assert.ok(pseudoRow && (pseudoRow[WORD_FILTERS] >>> 0) > 0, `::before v2 row word 112 nonzero (bind=${bind})`);
      const pseudoBox = handle.styleResolver.getComputedBox(el, '::before');
      assert.deepEqual(pseudoBox.filter.map((s) => s.type), ['blur']);
      assert.equal(pseudoBox.filter[0].value, 2);

      const plan = capture.plans[0];
      const pseudoFilterItems = filterRoleItems(plan).filter((item) => item.pseudo === '::before');
      assert.equal(pseudoFilterItems.length, 1, `::before filter item staged from side table (bind=${bind})`);
      assert.equal(pseudoFilterItems[0].extra[0], 2);
      assert.equal(plan.filters.some((f) => f.pseudo === '::before' && f.blur === 2), true, 'plan.filters mirror carries ::before blur 2');

      // Value-core filter export is not consulted for pseudo side-table chains, so neither unbound adapter
      // nor status-11 fault on value-core parse_filter is swallowed into filter:none nor spuriously thrown:
      // the Rust style kernel already owns the chain.
      assert.equal(state.calls.length, 0, `zero value-core filter calls for pseudo side-table filter (bind=${bind})`);
    } finally {
      closeHandle(handle);
      setValueCoreAdapterProvider(null);
    }
  }
});

test('M562 (b3) invalid CSS filter syntax stays none/empty without throwing on assembly render', async () => {
  setValueCoreAdapterProvider(null);
  const { binding, state } = makeSpiedValueExports();
  const adapter = createValueCoreAdapter(binding);
  assert.equal(adapter.parseFilterList('not-a-valid-filter(', {}), null, 'value-core adapter: invalid filter syntax -> null');
  assert.deepEqual(adapter.parseFilterList('none', {}), [], 'value-core adapter: none -> []');
  setValueCoreAdapterProvider(adapter);

  const capture = presentCapture();
  const doc = buildDocumentFromHtml('<div id="box" style="width:60px;height:40px;background:#123456;filter:blur(3px)"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc,
    valueCore: binding,
    inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
    unifiedCore: binding,
    composite: capture.composite,
  }));
  try {
    await handle.ready;
    const box = doc.getElementById('box');
    box.style.setProperty('filter', 'not-a-valid-filter(');
    box.style.setProperty('backdrop-filter', 'blur(nope)');
    capture.plans.length = 0;
    let frame = null;
    assert.doesNotThrow(() => {
      frame = handle.renderFrame(16);
    }, 'invalid CSS filter syntax must not throw');
    assert.equal(frame.rendered, true, `invalid filter syntax does not fail the frame: ${frame.error}`);
    assert.equal(filterRoleItems(capture.plans[0]).length, 0, 'invalid filter computes to none (no filter item)');
    assert.equal(backdropBlurItems(capture.plans[0]).length, 0, 'invalid backdrop-filter computes to none (no backdrop-blur item)');
    const row = handle.styleResolver.getStyleRecordV2(box);
    assert.equal(row[WORD_FILTERS] >>> 0, 0, 'invalid filter ref word 112 is 0');
    assert.equal(row[WORD_BACKDROP_FILTERS] >>> 0, 0, 'invalid backdrop-filter ref word 113 is 0');
  } finally {
    closeHandle(handle);
    setValueCoreAdapterProvider(null);
  }
});

test('M562 (P1-1) specificity & !important filter:none losers never re-parse losing blur or throw when unbound / status 11', async () => {
  const cases = [
    {
      label: '#id { filter: none } beats later .class { filter: blur(4px) }',
      html: '<div id="box" class="c" style="width:50px;height:20px;background:#123456"></div>',
      rules: ['#box { filter: none; }', '.c { filter: blur(4px); }'],
    },
    {
      label: '#id { filter: none !important } beats inline filter: blur(4px)',
      html: '<div id="box" style="width:50px;height:20px;background:#123456;filter:blur(4px)"></div>',
      rules: ['#box { filter: none !important; }'],
    },
  ];
  for (const scenario of cases) {
    for (const mode of ['unbound', 'fault']) {
      setValueCoreAdapterProvider(null);
      const { binding, state } = makeSpiedValueExports();
      if (mode === 'fault') state.faultStatus = VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS;
      const capture = presentCapture();
      const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
        doc: buildDocumentFromHtml(scenario.html),
        valueCore: mode === 'unbound' ? null : binding,
        inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
        unifiedCore: mode === 'unbound' ? binding : binding,
        composite: capture.composite,
      }, scenario.rules));
      try {
        if (mode === 'unbound') {
          setValueCoreAdapterProvider(null);
          assert.equal(resolveValueCoreAdapter(), null, `${scenario.label} [${mode}]: unbound adapter`);
        }
        await handle.ready;
        if (mode === 'unbound') setValueCoreAdapterProvider(null);
        state.calls.length = 0;
        capture.plans.length = 0;

        let frame = null;
        assert.doesNotThrow(() => {
          frame = handle.renderFrame(16);
        }, `${scenario.label} [${mode}] must not throw`);
        assert.equal(frame.rendered, true, `${scenario.label} [${mode}] frame renders: ${frame.error}`);

        const el = handle.doc.getElementById('box');
        const row = handle.styleResolver.getStyleRecordV2(el);
        assert.equal(row[WORD_FILTERS] >>> 0, 0, `${scenario.label} [${mode}]: style kernel computed filter:none (row[112]=0)`);
        assert.equal(row[WORD_BACKDROP_FILTERS] >>> 0, 0);
        assert.equal(filterRoleItems(capture.plans[0]).length, 0, 'no filter item painted for computed filter:none');
        assert.equal(state.calls.includes('blur(4px)'), false, 'losing blur(4px) is never parsed through value-core');
        assert.equal(state.calls.length, 0, 'zero filter parse calls on computed filter:none');
      } finally {
        closeHandle(handle);
        setValueCoreAdapterProvider(null);
      }
    }
  }
});

test('M562 (P1-3) plain non-filter pages make zero air_style_value_parse_filter calls and zero JS pre-frame extras reads per frame', async () => {
  const source = fs.readFileSync(ASSEMBLY_FILE_URL, 'utf8');
  assert.equal(source.includes('verifyFilterChainsOutsideRuntimeGuard'), false, 'no pre-frame verification walk remains');
  assert.equal(source.includes('rawFilterChainForNode'), false, 'no partial cascade raw-filter recovery remains');
  assert.equal(source.includes('recoveredFilterRules'), false, 'no filter rule recovery snapshot remains');
  assert.equal(source.includes('readKernelExtras'), false, 'no kernel extras re-parse bridge remains');
  for (const bind of [true, false]) {
    setValueCoreAdapterProvider(null);
    const { binding, state } = makeSpiedValueExports();
    if (bind) setValueCoreAdapterProvider(createValueCoreAdapter(binding));
    if (!bind) state.faultStatus = VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS;
    const capture = presentCapture();
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
      doc: buildDocumentFromHtml('<div id="box" style="width:80px;height:30px;background:#204060"><span style="color:#ffffff">hi</span></div>'),
      valueCore: bind ? binding : null,
      inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
      unifiedCore: binding,
      composite: capture.composite,
    }));
    try {
      await handle.ready;
      if (!bind) setValueCoreAdapterProvider(null);
      state.calls.length = 0;
      capture.plans.length = 0;

      assert.equal(handle.renderFrame(16).rendered, true, 'first plain page frame renders');
      const cleanFrame = handle.renderFrame(32);
      assert.ok(cleanFrame.rendered === true || cleanFrame.reason === 'clean', 'clean follow-up frame skips or renders');
      const box = handle.doc.getElementById('box');
      box.style.setProperty('background-color', '#336699');
      box.style.setProperty('width', '90px');
      assert.equal(handle.renderFrame(48).rendered, true, 'dirty plain page frame renders');
      assert.equal(state.calls.length, 0, `plain page made ${state.calls.length} filter calls (bind=${bind})`);
      assert.equal(filterRoleItems(capture.plans[0]).length, 0, 'no filter items on plain page');
      assert.equal(typeof handle.styleResolver.getBoxExtras, 'undefined', 'no legacy getBoxExtras bridge installed');
    } finally {
      closeHandle(handle);
      setValueCoreAdapterProvider(null);
    }
  }
});

test('M562 (c/d) assembly kernel filter entry points fail closed on status 11 and unbound, keep null on invalid CSS', async () => {
  const helpers = await loadAssemblyFilterHelpers();
  const { parseBackdropFilterList, adaptBackdropFilterExtrasForPaint } = helpers;

  // 1) Direct kernel parse entry point: bound -> kernel result; invalid CSS -> null (not thrown).
  setValueCoreAdapterProvider(null);
  const { binding, state } = makeSpiedValueExports();
  const adapter = createValueCoreAdapter(binding);
  setValueCoreAdapterProvider(adapter);
  assert.equal(resolveValueCoreAdapter(), adapter);

  const opts = {
    currentColor: { r: 1, g: 0, b: 0, a: 1 },
    lengthCtx: { parentFontSize: 20, rootFontSize: 16, viewport: { width: 800, height: 600 } },
  };
  state.calls.length = 0;
  const parsedBlur = parseBackdropFilterList('blur(3px)', opts);
  assert.deepEqual(parsedBlur, [{ type: 'blur', value: 3 }], 'blur(3px) parsed by value-core kernel');
  assert.deepEqual(state.calls, ['blur(3px)'], 'kernel air_style_value_parse_filter invoked once per parse');

  state.calls.length = 0;
  const parsedBackdrop = parseBackdropFilterList('brightness(1.2)', opts);
  assert.equal(parsedBackdrop.length, 1);
  assert.equal(parsedBackdrop[0].type, 'brightness');
  assert.ok(Math.abs(parsedBackdrop[0].value - 1.2) < 1e-5);
  assert.deepEqual(state.calls, ['brightness(1.2)'], 'backdrop-filter text also reaches kernel parseFilterList');

  state.calls.length = 0;
  assert.equal(parseBackdropFilterList('not-a-valid-filter(', opts), null, 'invalid CSS syntax returns null');
  assert.deepEqual(state.calls, ['not-a-valid-filter('], 'invalid CSS still went to kernel (null outcome, no throw)');

  // 2) Extras adaptation entry point (used when resolver exposes getBoxExtras side entries):
  // valid side-entry raw text parses via kernel; invalid syntax leaves extras unchanged without throwing.
  const makeSideResolver = (raw) => {
    const entry = { dirty: false, effective: new Map([['backdrop-filter', raw]]) };
    return {
      _lookupSideEntry: () => entry,
      resolveNode: () => entry,
    };
  };
  const node = { tagName: 'DIV' };
  state.calls.length = 0;
  const adapted = adaptBackdropFilterExtrasForPaint(
    { objectFit: 'fill', backdropFilter: [] },
    makeSideResolver('blur(5px) brightness(1.2)'),
    node, undefined, [], [], {}, VIEWPORT,
  );
  assert.deepEqual(adapted.backdropFilter.map((s) => s.type), ['blur', 'brightness']);
  assert.equal(adapted.backdropFilter[0].value, 5);
  assert.deepEqual(state.calls, ['blur(5px) brightness(1.2)']);

  state.calls.length = 0;
  const baseExtras = { objectFit: 'fill', backdropFilter: [] };
  const invalidExtras = adaptBackdropFilterExtrasForPaint(
    baseExtras,
    makeSideResolver('not-a-valid-filter('),
    node, undefined, [], [], {}, VIEWPORT,
  );
  assert.equal(invalidExtras, baseExtras, 'invalid syntax returns original extras unchanged');
  assert.deepEqual(state.calls, ['not-a-valid-filter('], 'invalid syntax still reached kernel');

  // 3) Status-11 kernel fault on parseFilterList / extras adaptation throws typed ValueCoreAdapterError(OOB, 11),
  // never swallowed into filter:none by adaptBackdropFilterExtrasForPaint's catch.
  state.faultStatus = VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS;
  state.faultPredicate = null;
  assert.throws(
    () => parseBackdropFilterList('blur(3px)', opts),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11,
    'status 11 throws ValueCoreAdapterError OOB(status=11)',
  );
  assert.throws(
    () => adaptBackdropFilterExtrasForPaint(
      { objectFit: 'fill', backdropFilter: [] },
      makeSideResolver('blur(6px)'),
      node, undefined, [], [], {}, VIEWPORT,
    ),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11,
    'adaptBackdropFilterExtrasForPaint rethrows ValueCoreAdapterError instead of dropping backdrop-filter to none',
  );
  assert.ok(state.calls.includes('blur(6px)'), 'faulting backdrop-filter parse actually reached kernel');

  // Fault scoped only to a specific declaration text while another parses normally.
  state.faultPredicate = (text) => text === 'blur(7px)';
  assert.throws(
    () => parseBackdropFilterList('blur(7px)', opts),
    (err) => err instanceof ValueCoreAdapterError && err.status === 11,
  );
  state.faultStatus = null;
  state.faultPredicate = null;
  assert.deepEqual(parseBackdropFilterList('blur(3px)', opts), [{ type: 'blur', value: 3 }], 'recovers once kernel fault clears');

  // 4) Unbound resolveValueCoreAdapter() === null fails closed with typed ValueCoreAdapterError (no JS parse).
  setValueCoreAdapterProvider(null);
  assert.equal(resolveValueCoreAdapter(), null);
  const prevCalls = state.calls.length;
  assert.throws(
    () => parseBackdropFilterList('blur(3px)', opts),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && err.details && err.details.reason === 'adapter-unbound',
    'unbound adapter throws typed ValueCoreAdapterError(adapter-unbound)',
  );
  assert.throws(
    () => adaptBackdropFilterExtrasForPaint(
      { objectFit: 'fill', backdropFilter: [] },
      makeSideResolver('blur(5px)'),
      node, undefined, [], [], {}, VIEWPORT,
    ),
    (err) => err instanceof ValueCoreAdapterError,
    'unbound adapter fails closed in adaptBackdropFilterExtrasForPaint (not silently none)',
  );
  assert.equal(state.calls.length, prevCalls, 'no wasm filter parse executed while unbound');
  setValueCoreAdapterProvider(null);
});

test('M562 (d2) unbound scope on real assembly keeps filters driven by kernel side tables and no value-core parse fallback', async () => {
  setValueCoreAdapterProvider(null);
  const { binding, state } = makeSpiedValueExports({ faultStatus: VALUE_CORE_KERNEL_STATUS.OUT_OF_BOUNDS });
  const doc = buildDocumentFromHtml('<div id="box" style="width:100px;height:40px;background:#204060;filter:blur(3px)"></div>');
  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    doc,
    valueCore: null,
    inlineCore: createInlineCoreAdapter({ exports: cssomCoreExports, memory: cssomCoreExports.memory }),
    unifiedCore: binding,
  }));
  try {
    assert.equal(getValueCoreAdapterProvider(), null, 'valueCore:null left module provider unset');
    assert.equal(resolveValueCoreAdapter(), null, 'unbound resolveValueCoreAdapter() === null');
    await handle.ready;
    assert.equal(resolveValueCoreAdapter(), null, 'still unbound after ready');
    state.calls.length = 0;

    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, `assembly renders from style kernel side tables without value-core filter parse: ${frame.error}`);
    assert.equal(state.calls.length, 0, 'zero air_style_value_parse_filter calls (no JS or unbound value-core filter parse fallback)');
  } finally {
    closeHandle(handle);
    setValueCoreAdapterProvider(null);
  }
});
