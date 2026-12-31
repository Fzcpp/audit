/**
 * M554: svg query kernel-only configuration and fail-closed fault propagation.
 *
 * Uses the committed ABI v5 unified core (`crates/audit-core/dist-v5/audit_core.wasm`)
 * which always links the 6 `air_svg_query_*` exports. Verifies:
 *   - `configureSvgCore` binds both the core adapter and its query kernel;
 *   - the exported `svg-query.mjs` helpers route through `air_svg_query_*`
 *     (call spies increase) and return the unbound JS oracle results;
 *   - a core missing all or part of `air_svg_query_*` (or carrying an
 *     incomplete query kernel) fails `configureSvgCore` closed with a typed
 *     `SvgCoreAdapterError` and leaves the prior adapter and query kernel
 *     installed and serving helpers;
 *   - kernel faults (thrown typed errors, non-OK statuses, failed input
 *     ensure) propagate out of the helpers instead of falling back to the
 *     JS oracle;
 *   - `clearConfiguredSvgCore` clears its own binding (and only the query
 *     kernel it installed) and restores cleanly.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import * as query from '../../src/air-svg/svg-query.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_QUERY_ABI_VERSION,
  SVG_CORE_QUERY_REQUIRED_FUNCTIONS,
} from '../../src/air-svg/svg-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const coreBytes = readFileSync(CORE_WASM_URL);
const wasmModule = new WebAssembly.Module(coreBytes);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const realExports = wasmInstance.exports;
const memory = realExports.memory;

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: realExports, memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const QUERY_METHODS = [
  'resolveVarTokens',
  'resolveVarTokenValue',
  'customScope',
  'intrinsicSizeOf',
  'aspectRatioOf',
  'cssWidthPxOf',
  'resolvedStyleSignature',
];

function snapshotState() {
  return { configured: getConfiguredSvgCore(), kernel: query.getSvgQueryKernel() };
}

function restoreState(saved) {
  if (!saved) return;
  if (saved.configured !== null) {
    configureSvgCore(saved.configured);
  } else {
    clearConfiguredSvgCore();
  }
  if (query.getSvgQueryKernel() !== saved.kernel) {
    query.configureSvgQueryKernel(saved.kernel);
  }
}

let baseline = null;
test.beforeEach(() => {
  baseline = snapshotState();
});

test.afterEach(() => {
  restoreState(baseline);
  baseline = null;
});

function wrapExports({ omit = [], overrides = {} } = {}) {
  const omitSet = new Set(omit);
  const counts = Object.create(null);
  const exportsObj = {};
  for (const key of Object.keys(realExports)) {
    if (omitSet.has(key)) continue;
    const value = realExports[key];
    if (typeof value !== 'function') {
      exportsObj[key] = value;
      continue;
    }
    counts[key] = 0;
    exportsObj[key] = (...args) => {
      counts[key] += 1;
      return value.apply(realExports, args);
    };
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete exportsObj[key];
    else exportsObj[key] = value;
  }
  return { binding: { exports: exportsObj, memory }, exportsObj, counts };
}

function makeFixtures() {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 100 50" width="32" style="--paper: #f3ead8; color: var(--paper); fill: currentColor; width: 3rem"><rect width="10" height="10"/></svg>';
  const svg = host.firstChild;
  assert.ok(svg, 'fixture svg element parsed');
  const scope = new Map([['--paper', '#f3ead8'], ['--chain', 'var(--paper)']]);
  const resolveStyle = (node) => (node === svg ? { color: '#123456', fill: '#abcdef', opacity: 0.5 } : null);
  const calls = [
    ['resolveVarTokens', () => query.resolveVarTokens('var(--paper) var(--chain)', scope)],
    ['resolveVarTokenValue', () => query.resolveVarTokenValue('var(--chain)', scope)],
    ['resolveVarTokenValue unresolved', () => query.resolveVarTokenValue('var(--missing, var(--also-missing))', scope)],
    ['customScopeFor', () => query.customScopeFor(svg, { rawCustom: new Map([['--ink', '#111111']]) })],
    ['mergeCustomPropsIntoScope', () => query.mergeCustomPropsIntoScope(new Map([['--paper', '#000000']]), { '--accent': '#ff0000', notcustom: 'skip' })],
    ['buildCustomScopeFor', () => query.buildCustomScopeFor(svg, { '--accent': '#ff0000' })],
    ['svgIntrinsicSizeOf', () => query.svgIntrinsicSizeOf(svg)],
    ['svgAspectRatioOf', () => query.svgAspectRatioOf(svg)],
    ['svgCssWidthPxOf', () => query.svgCssWidthPxOf(svg, { rootFontSize: 16 })],
    ['resolvedStyleSignature', () => query.resolvedStyleSignature(svg, resolveStyle)],
    ['rootEffectiveColor', () => query.rootEffectiveColor(svg)],
    ['rootEffectiveFill', () => query.rootEffectiveFill(svg)],
  ];
  return { svg, scope, resolveStyle, calls };
}

test('M554 dist-v5 wasm exports all 6 air_svg_query_* functions and configureSvgCore binds/clears both bindings', () => {
  const prev = snapshotState();
  try {
    const moduleExports = new Set(WebAssembly.Module.exports(wasmModule).map((entry) => entry.name));
    assert.equal(SVG_CORE_QUERY_REQUIRED_FUNCTIONS.length, 6);
    assert.equal(SVG_CORE_QUERY_ABI_VERSION, 1);
    for (const name of SVG_CORE_QUERY_REQUIRED_FUNCTIONS) {
      assert.ok(moduleExports.has(name), `dist-v5 module exports ${name}`);
      assert.equal(typeof realExports[name], 'function', `${name} is callable`);
    }

    clearConfiguredSvgCore();
    assert.equal(getConfiguredSvgCore(), null);
    assert.equal(query.getSvgQueryKernel(), null);

    const adapter = configureSvgCore({ exports: realExports, memory });
    assert.ok(adapter);
    assert.equal(getConfiguredSvgCore(), adapter);
    assert.equal(adapter.hasQueryKernel, true);
    assert.equal(adapter.queryAbiVersion, SVG_CORE_QUERY_ABI_VERSION);
    assert.equal(query.getSvgQueryKernel(), adapter.queryKernel);
    for (const method of QUERY_METHODS) {
      assert.equal(typeof adapter.queryKernel[method], 'function', `kernel.${method} present`);
    }

    // An externally replaced query kernel is not clobbered by clearConfiguredSvgCore.
    const externalKernel = Object.fromEntries(QUERY_METHODS.map((name) => [name, () => null]));
    query.configureSvgQueryKernel(externalKernel);
    clearConfiguredSvgCore();
    assert.equal(getConfiguredSvgCore(), null);
    assert.equal(query.getSvgQueryKernel(), externalKernel);

    // Rebinding and clearing when the configured kernel is active clears both.
    configureSvgCore({ exports: realExports, memory });
    clearConfiguredSvgCore();
    assert.equal(getConfiguredSvgCore(), null);
    assert.equal(query.getSvgQueryKernel(), null);
  } finally {
    restoreState(prev);
  }
});

test('M554 configured query kernel serves every svg-query helper branch with JS oracle parity', () => {
  const prev = snapshotState();
  try {
    const { calls } = makeFixtures();

    clearConfiguredSvgCore();
    query.clearSvgQueryKernel();
    assert.equal(query.getSvgQueryKernel(), null);
    const oracleResults = calls.map(([, fn]) => fn());
    assert.deepEqual(oracleResults[6], { width: 32, height: 16 });
    assert.deepEqual(oracleResults[7], { width: 100, height: 50 });
    assert.deepEqual(oracleResults[8], { kind: 'px', value: 48 });
    assert.equal(oracleResults[1], '#f3ead8');
    assert.equal(oracleResults[2], null);
    assert.ok(typeof oracleResults[9] === 'string' && oracleResults[9].length > 0);

    const { binding, counts } = wrapExports();
    const adapter = configureSvgCore(binding);
    assert.equal(getConfiguredSvgCore(), adapter);
    assert.equal(query.getSvgQueryKernel(), adapter.queryKernel);

    calls.forEach(([label, fn], i) => {
      const beforeRun = counts.air_svg_query_run || 0;
      const beforeEnsure = counts.air_svg_query_input_ensure || 0;
      const result = fn();
      assert.deepEqual(result, oracleResults[i], `${label} matches unbound JS oracle`);
      assert.ok((counts.air_svg_query_run || 0) > beforeRun, `${label} called air_svg_query_run`);
      assert.ok((counts.air_svg_query_input_ensure || 0) > beforeEnsure, `${label} called air_svg_query_input_ensure`);
    });
  } finally {
    restoreState(prev);
  }
});

test('M554 configureSvgCore fails closed on missing or partial query kernel and keeps prior binding serving', () => {
  const prev = snapshotState();
  try {
    const { calls } = makeFixtures();
    const good = wrapExports();
    const priorAdapter = configureSvgCore(good.binding);
    const priorKernel = query.getSvgQueryKernel();
    assert.equal(priorKernel, priorAdapter.queryKernel);

    const cases = [
      {
        label: 'all air_svg_query_* absent',
        source: wrapExports({ omit: [...SVG_CORE_QUERY_REQUIRED_FUNCTIONS] }).binding,
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'air_svg_query_run omitted',
        source: wrapExports({ omit: ['air_svg_query_run'] }).binding,
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'air_svg_query_abi_version omitted',
        source: wrapExports({ omit: ['air_svg_query_abi_version'] }).binding,
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'air_svg_query_abi_version non-callable',
        source: wrapExports({ overrides: { air_svg_query_abi_version: 1 } }).binding,
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'air_svg_query_abi_version wrong version',
        source: wrapExports({ overrides: { air_svg_query_abi_version: () => 99 } }).binding,
        code: SVG_CORE_ERROR.QUERY_ABI_VERSION_MISMATCH,
      },
    ];

    const baseAdapter = createSvgCoreAdapter({ exports: realExports, memory });
    const brand = Object.getOwnPropertySymbols(baseAdapter)
      .find((sym) => String(sym) === 'Symbol(svgCoreAdapter)');
    assert.ok(brand, 'adapter brand symbol found');
    const brandedWithKernel = (queryKernel) => {
      const fake = { ...baseAdapter, queryKernel };
      Object.defineProperty(fake, brand, { value: true });
      return fake;
    };
    cases.push(
      {
        label: 'prebuilt adapter with queryKernel null',
        source: brandedWithKernel(null),
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'prebuilt adapter with incomplete queryKernel methods',
        source: brandedWithKernel({ ...baseAdapter.queryKernel, customScope: undefined }),
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
      {
        label: 'prebuilt adapter missing resolvedStyleSignature',
        source: brandedWithKernel({ ...baseAdapter.queryKernel, resolvedStyleSignature: 'nope' }),
        code: SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
      },
    );

    for (const entry of cases) {
      assert.throws(
        () => configureSvgCore(entry.source),
        (err) => err instanceof SvgCoreAdapterError
          && err.code === entry.code
          && err.errorCode === entry.code,
        `${entry.label} must throw typed ${entry.code}`,
      );
      assert.equal(getConfiguredSvgCore(), priorAdapter, `${entry.label} left prior adapter untouched`);
      assert.equal(query.getSvgQueryKernel(), priorKernel, `${entry.label} left prior query kernel untouched`);

      // Prior kernel still serves helpers after the failed configure.
      const beforeRun = good.counts.air_svg_query_run;
      assert.deepEqual(query.svgIntrinsicSizeOf(makeFixtures().svg), { width: 32, height: 16 });
      assert.ok(good.counts.air_svg_query_run > beforeRun, 'prior query kernel still serving after failed configure');
    }

    // Also fail closed from a completely unbound state without mutating globals.
    clearConfiguredSvgCore();
    assert.throws(
      () => configureSvgCore(wrapExports({ omit: [...SVG_CORE_QUERY_REQUIRED_FUNCTIONS] }).binding),
      (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
    );
    assert.equal(getConfiguredSvgCore(), null);
    assert.equal(query.getSvgQueryKernel(), null);
    for (const [, fn] of calls) assert.doesNotThrow(fn);
  } finally {
    restoreState(prev);
  }
});

test('M554 kernel faults propagate out of helpers and never fall back to the JS oracle', () => {
  const prev = snapshotState();
  try {
    const { calls } = makeFixtures();

    clearConfiguredSvgCore();
    query.clearSvgQueryKernel();
    for (const [, fn] of calls) assert.doesNotThrow(fn, 'JS oracle answers these inputs without throwing');

    const typedBoom = new SvgCoreAdapterError('simulated query kernel trap', SVG_CORE_ERROR.EXPORT_CALL_FAILED);
    const plainBoom = new Error('simulated plain kernel fault');
    const faultModes = [
      {
        label: 'export throws typed SvgCoreAdapterError',
        overrides: { air_svg_query_run: () => { throw typedBoom; } },
        check: (err) => err === typedBoom,
      },
      {
        label: 'export throws plain Error',
        overrides: { air_svg_query_run: () => { throw plainBoom; } },
        check: (err) => err === plainBoom,
      },
      {
        label: 'air_svg_query_run returns non-OK status',
        overrides: {
          air_svg_query_run: (...args) => {
            realExports.air_svg_query_run(...args);
            return 399;
          },
        },
        check: (err) => err instanceof RangeError && /status 399/.test(err.message),
      },
      {
        label: 'air_svg_query_input_ensure returns null pointer',
        overrides: { air_svg_query_input_ensure: () => 0 },
        check: (err) => err instanceof RangeError && /air_svg_query_input_ensure failed/.test(err.message),
      },
      {
        label: 'air_svg_query_output_ptr returns null pointer for non-empty output',
        overrides: {
          air_svg_query_output_ptr: () => {
            if (realExports.air_svg_query_output_len() > 0) return 0;
            return realExports.air_svg_query_output_ptr();
          },
        },
        check: (err) => err instanceof RangeError && /null output pointer/.test(err.message),
      },
    ];

    for (const mode of faultModes) {
      const { binding } = wrapExports({ overrides: mode.overrides });
      configureSvgCore(binding);
      for (const [label, fn] of calls) {
        if (label === 'resolveVarTokenValue unresolved' && /output_ptr/.test(mode.label)) {
          assert.equal(fn(), null, 'UNRESOLVED sentinel return is a value, not an exception');
          continue;
        }
        assert.throws(fn, mode.check, `${mode.label}: ${label} must propagate kernel fault`);
      }
      // Helper-internal try/catch around style/custom-prop collection must not
      // swallow kernel faults from the kernel call itself either.
      const { svg, resolveStyle } = makeFixtures();
      assert.throws(() => query.customScopeFor(svg, { rawCustom: new Map([['--x', '1']]) }), mode.check);
      assert.throws(() => query.resolvedStyleSignature(svg, resolveStyle), mode.check);
    }
  } finally {
    restoreState(prev);
  }
});
