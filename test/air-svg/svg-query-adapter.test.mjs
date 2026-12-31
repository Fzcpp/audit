/**
 * M403 SVG-1 query adapter wiring: feature-detect the optional
 * `air_svg_query_*` exports (Cargo feature `svg-query`, M393) on a unified
 * core binding, expose `adapter.queryKernel`, auto-install it from
 * `configureSvgCore`, and keep the JS oracle intact when the surface is
 * absent / partial / cleared.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  UNIT,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import * as query from '../../src/air-svg/svg-query.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  clearConfiguredSvgCore,
  getConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
  SVG_CORE_QUERY_ABI_VERSION,
  SVG_CORE_QUERY_REQUIRED_FUNCTIONS,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { serializeSvgNode as oracleSerialize } from '../../src/air-svg/serialize.mjs';

const QUERY_WASM_URL = new URL(
  '../../crates/audit-svg-kernel/dist-query/audit_svg_kernel.wasm',
  import.meta.url,
);
const queryWasmBytes = readFileSync(QUERY_WASM_URL);
const queryWasmInstance = new WebAssembly.Instance(
  new WebAssembly.Module(queryWasmBytes),
  {},
);
const queryWasmExports = queryWasmInstance.exports;

const V3_WASM_URL = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}
// Production default unified core (ABI v3, no `svg-query` feature compiled
// in): its export surface carries only the 9 `air_svg_*` serializer functions.
const v3Core = loadCoreWasm({ wasmBytes: readBytes(V3_WASM_URL), abi: 3 });

// A unified-core-shaped binding whose exports carry the 6 `air_svg_query_*`
// functions (the dist-query artifact also ships the 9 serializer exports, so
// the same instance serves both namespaces) plus the core probes.
function makeQueryCoreBinding(overrides = {}, opts = {}) {
  const exportsObj = { ...queryWasmExports };
  if (opts.stripMemory) delete exportsObj.memory;
  exportsObj.air_core_abi_version = () => 3;
  exportsObj.air_core_capabilities = () => 0x1ffe;
  Object.assign(exportsObj, overrides);
  return { exports: exportsObj, memory: queryWasmExports.memory, capabilities: 0x1ffe };
}

function countingQueryBinding() {
  const base = makeQueryCoreBinding();
  const counts = { run: 0, ensure: 0 };
  const exportsObj = { ...base.exports };
  const run = exportsObj.air_svg_query_run;
  const ensure = exportsObj.air_svg_query_input_ensure;
  exportsObj.air_svg_query_run = (...args) => {
    counts.run += 1;
    return run(...args);
  };
  exportsObj.air_svg_query_input_ensure = (...args) => {
    counts.ensure += 1;
    return ensure(...args);
  };
  return { binding: { ...base, exports: exportsObj }, counts };
}

function duckSvg(attrs = {}, extra = {}) {
  return {
    nodeType: 1,
    _attrs: new Map(Object.entries(attrs)),
    childNodes: [],
    style: {},
    ...extra,
  };
}

function widthRecord(unit, value) {
  const rec = createStyleRecord();
  writeStyleU32(rec, STYLE_U32.WIDTH_U, unit);
  writeStyleF32(rec, STYLE_U32.WIDTH_U + 1, value);
  return rec;
}

function expectAdapterError(fn, code, check) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof SvgCoreAdapterError, `expected SvgCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code);
    if (check) check(err);
    return err;
  }
  assert.fail(`expected SvgCoreAdapterError ${code}`);
}

test('M403 feature-detect: ABI v3 core without air_svg_query_* exports keeps queryKernel null and the JS oracle active', () => {
  assert.equal(SVG_CORE_QUERY_ABI_VERSION, query.SVG_QUERY_KERNEL_ABI_VERSION);
  assert.deepEqual([...SVG_CORE_QUERY_REQUIRED_FUNCTIONS], [...query.SVG_QUERY_KERNEL_REQUIRED_FUNCTIONS]);
  assert.equal(SVG_CORE_QUERY_REQUIRED_FUNCTIONS.length, 6);
  for (const name of SVG_CORE_QUERY_REQUIRED_FUNCTIONS) {
    assert.equal(typeof v3Core.exports[name], 'undefined', `ABI v3 core must not export ${name}`);
  }

  const adapter = createSvgCoreAdapter({ svgCore: v3Core });
  assert.equal(adapter.queryKernel, null);
  assert.equal(adapter.hasQueryKernel, false);
  assert.equal(adapter.queryAbiVersion, null);
  assert.equal(adapter.report().queryKernel, false);
  assert.equal(adapter.report().queryAbiVersion, null);

  const detected = query.detectSvgQueryKernel(adapter);
  assert.equal(detected.available, false);
  assert.equal(detected.adapter, null);
  assert.deepEqual(detected.present, []);
  assert.deepEqual(detected.missing, [...SVG_CORE_QUERY_REQUIRED_FUNCTIONS]);

  assert.equal(query.createSvgQueryKernelAdapterFromBinding(adapter), null);
  assert.equal(query.configureSvgQueryKernelFromBinding(adapter), null);
  assert.equal(query.getSvgQueryKernel(), null);

  // The serializer path is unaffected and the JS query oracle still runs.
  const node = duckSvg({ viewBox: '0 0 24 24' }, { tagName: 'svg' });
  assert.equal(adapter.serializeSvgNode(node, { width: 24 }), oracleSerialize(node, { width: 24 }));
  assert.deepEqual(query.svgIntrinsicSizeOf(duckSvg({ width: '32', viewBox: '0 0 100 50' })), {
    width: 32,
    height: 16,
  });
});

test('M403 unified core carrying air_svg_query_* exports: adapter exposes queryKernel and serializer still works', () => {
  const adapter = createSvgCoreAdapter(makeQueryCoreBinding());
  assert.notEqual(adapter.queryKernel, null);
  assert.equal(adapter.hasQueryKernel, true);
  assert.equal(adapter.queryAbiVersion, 1);
  assert.equal(adapter.queryKernel.abiVersion, 1);
  assert.equal(query.isSvgQueryKernelAdapter(adapter.queryKernel), true);
  assert.equal(adapter.report().queryKernel, true);
  assert.equal(adapter.report().queryAbiVersion, 1);
  assert.equal(adapter.report().exports, 9);

  const detected = query.detectSvgQueryKernel(adapter);
  assert.equal(detected.available, true);
  assert.equal(detected.adapter, adapter.queryKernel);
  assert.deepEqual(detected.missing, []);
  assert.deepEqual(detected.present, [...SVG_CORE_QUERY_REQUIRED_FUNCTIONS]);

  // Serializer namespace and query namespace share the one core exports table.
  const node = duckSvg({ viewBox: '0 0 24 24' }, { tagName: 'svg' });
  assert.equal(adapter.serializeSvgNode(node, { width: 24 }), oracleSerialize(node, { width: 24 }));
  assert.equal(
    adapter.queryKernel.resolveVarTokens('color: var(--paper)', new Map([['--paper', '#f3ead8']]), false),
    'color: #f3ead8',
  );
});

test('M403 binding-shape detection and fail-closed partial / wrong-ABI / throwing query probes', () => {
  // Raw exports table, wasm instance and { exports, memory } wrapper (memory
  // kept beside the exports table) all feature-detect the same surface.
  const fromExports = query.detectSvgQueryKernel(queryWasmExports);
  assert.equal(fromExports.available, true);
  assert.equal(fromExports.adapter.resolveVarTokens('var(--a)', new Map([['--a', '1']])), '1');
  const fromInstance = query.detectSvgQueryKernel(queryWasmInstance);
  assert.equal(fromInstance.available, true);
  assert.equal(fromInstance.adapter.resolveVarTokens('var(--a)', new Map([['--a', '2']])), '2');
  const stripped = { ...queryWasmExports };
  delete stripped.memory;
  const fromWrapper = query.detectSvgQueryKernel({ exports: stripped, memory: queryWasmExports.memory });
  assert.equal(fromWrapper.available, true);
  assert.equal(fromWrapper.adapter.resolveVarTokens('var(--a)', new Map([['--a', '3']])), '3');
  // A prebuilt query adapter passes through unchanged.
  assert.equal(query.createSvgQueryKernelAdapterFromBinding(fromWrapper.adapter), fromWrapper.adapter);
  assert.equal(query.detectSvgQueryKernel(fromWrapper.adapter).adapter, fromWrapper.adapter);
  // Absent / non-object bindings are simply unavailable (JS fallback).
  assert.equal(query.detectSvgQueryKernel(null).available, false);
  assert.equal(query.detectSvgQueryKernel(42).available, false);
  assert.equal(query.createSvgQueryKernelAdapterFromBinding(undefined), null);

  // Partial surface (5 of 6 exports) fails closed.
  const partial = makeQueryCoreBinding({ air_svg_query_run: undefined });
  assert.throws(
    () => query.detectSvgQueryKernel(partial),
    /incomplete air_svg_query_\* export surface \(missing air_svg_query_run\)/,
  );
  expectAdapterError(
    () => createSvgCoreAdapter(partial),
    SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
    (err) => assert.deepEqual(err.missing, ['air_svg_query_run']),
  );

  // Complete surface with a wrong query ABI fails closed.
  const wrongAbi = makeQueryCoreBinding({ air_svg_query_abi_version: () => 2 });
  assert.throws(() => query.detectSvgQueryKernel(wrongAbi), /abi_version/);
  expectAdapterError(
    () => createSvgCoreAdapter(wrongAbi),
    SVG_CORE_ERROR.QUERY_ABI_VERSION_MISMATCH,
    (err) => {
      assert.equal(err.expected, 1);
      assert.equal(err.actual, 2);
      assert.equal(err.abiVersion, 2);
      assert.equal(err.exportName, 'air_svg_query_abi_version');
    },
  );

  // Throwing ABI probe and non-numeric ABI both fail closed typed.
  const throwingProbe = makeQueryCoreBinding({
    air_svg_query_abi_version: () => { throw new Error('probe boom'); },
  });
  expectAdapterError(
    () => createSvgCoreAdapter(throwingProbe),
    SVG_CORE_ERROR.QUERY_PROBE_FAILED,
    (err) => assert.match(String(err.cause && err.cause.message), /probe boom/),
  );
  const stringAbi = makeQueryCoreBinding({ air_svg_query_abi_version: () => '1' });
  expectAdapterError(
    () => createSvgCoreAdapter(stringAbi),
    SVG_CORE_ERROR.QUERY_ABI_VERSION_MISMATCH,
    (err) => assert.equal(err.actual, '1'),
  );
});

test('M403 configureSvgCore installs the detected query kernel, routes helpers through it, clear restores the JS oracle', () => {
  query.clearSvgQueryKernel();
  clearConfiguredSvgCore();
  const node = duckSvg({ width: '32', viewBox: '0 0 100 50' });
  try {
    const oracleSize = query.svgIntrinsicSizeOf(node);
    const oracleVar = query.resolveVarTokens('color: var(--paper)', new Map([['--paper', '#f3ead8']]), 0, new Set(), false);

    const counted = countingQueryBinding();
    const adapter = configureSvgCore(counted.binding);
    assert.equal(getConfiguredSvgCore(), adapter);
    assert.equal(query.getSvgQueryKernel(), adapter.queryKernel);
    assert.equal(adapter.hasQueryKernel, true);

    assert.deepEqual(query.svgIntrinsicSizeOf(node), oracleSize);
    assert.ok(counted.counts.run >= 1, 'configured kernel must serve svgIntrinsicSizeOf');
    const afterSize = counted.counts.run;
    assert.equal(query.resolveVarTokens('color: var(--paper)', new Map([['--paper', '#f3ead8']]), 0, new Set(), false), oracleVar);
    assert.ok(counted.counts.run > afterSize, 'configured kernel must serve resolveVarTokens');

    // A rejected core keeps both the previous binding and its query kernel.
    const badCore = makeQueryCoreBinding({ air_svg_query_run: undefined });
    assert.throws(
      () => configureSvgCore(badCore),
      (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.QUERY_EXPORTS_INVALID,
    );
    assert.equal(getConfiguredSvgCore(), adapter);
    assert.equal(query.getSvgQueryKernel(), adapter.queryKernel);

    clearConfiguredSvgCore();
    assert.equal(getConfiguredSvgCore(), null);
    assert.equal(query.getSvgQueryKernel(), null);
    assert.deepEqual(query.svgIntrinsicSizeOf(node), oracleSize);

    // Installing a core without query exports leaves the JS oracle in charge.
    configureSvgCore(v3Core);
    assert.equal(getConfiguredSvgCore().queryKernel, null);
    assert.equal(query.getSvgQueryKernel(), null);
    assert.deepEqual(query.svgIntrinsicSizeOf(node), oracleSize);
  } finally {
    clearConfiguredSvgCore();
    query.clearSvgQueryKernel();
  }
});

test('M403 parity through the configured kernel path vs the JS oracle across all query helpers', () => {
  query.clearSvgQueryKernel();
  clearConfiguredSvgCore();

  const scope = new Map([
    ['--paper', '#f3ead8'],
    ['--ink', 'rgb(1, 2, 3)'],
    ['--chain', 'var(--paper)'],
    ['--cycle-a', 'var(--cycle-b)'],
    ['--cycle-b', 'var(--cycle-a)'],
  ]);
  const scopeObj = { '--paper': '#f3ead8', '--empty': '' };
  const varCases = [
    ['color: var(--paper)', scope, false],
    ['color: var(--missing)', scope, false],
    ['color: var(--missing, #123456)', scope, false],
    ['color: var(--missing, var(--paper))', scope, false],
    ['color: var(--cycle-a)', scope, false],
    ['color: var(--chain)', scope, false],
    ['fill: var( --paper , red )', scope, false],
    ['color: var(--missing, #123456)', scope, true],
    ['color: var(--paper)', scopeObj, false],
    ['color: var(--empty, red)', scopeObj, false],
    ['color: var(--paper)', null, false],
    ['no vars here', scope, false],
  ];
  const valueCases = [
    ['var(--paper)', scope],
    ['var(--missing)', scope],
    ['var(--missing, non-scaling-stroke)', scope],
    ['var(--missing, var(--paper))', scope],
    ['10px', scope],
    ['var(--paper, #000)', scope],
  ];

  const grandparent = duckSvg({}, { style: '--a: red; --b: 1px; color: var(--a)' });
  const parent = duckSvg({}, { style: '--b: 2px; --c: blue' });
  const customNode = duckSvg({}, { style: '--c: green; --d:   spaced   ; --bad name: x' });
  parent.parentNode = grandparent;
  customNode.parentNode = parent;
  const resolverEntry = { rawCustom: new Map([['--b', 'resolver-b'], ['--e', 5]]) };
  const baseScope = new Map([['--keep', '1'], ['--drop', '2']]);
  const customProps = {
    '--keep': '  3  ',
    '--new': ' 4 ',
    '--empty': '   ',
    'not-a-custom': 'x',
    '--num': 7,
  };
  const mapCustom = new Map([['--x', '  #abc  '], ['--y', ''], [7, 'ignored']]);

  const sizeNodes = [
    duckSvg({ width: '32', viewBox: '0 0 100 50' }),
    duckSvg({ width: '48', height: '48', viewBox: '0 0 100 100' }),
    duckSvg({ viewBox: '0 0 34.2 18.7' }),
    duckSvg({ height: '20', viewBox: '0 0 100 50' }),
    duckSvg({ width: '32' }),
    duckSvg({ width: '60%', viewBox: '0 0 24 24' }),
    duckSvg({ viewBox: '0 0 0 10' }),
    duckSvg({}),
    null,
  ];

  const svg = duckSvg({ viewBox: '0 0 24 24' });
  const inlineSvg = duckSvg({ viewBox: '0 0 24 24' }, { style: 'width: 120px' });
  const inlinePct = duckSvg({ viewBox: '0 0 24 24' }, { style: 'width: 50%' });
  const widthResolvers = [
    { resolveStyle: () => widthRecord(UNIT.PX, 304) },
    { resolveStyle: () => widthRecord(UNIT.REM, 19), rootFontSize: 16 },
    { resolveStyle: () => widthRecord(UNIT.REM, 19) },
    { resolveStyle: () => widthRecord(UNIT.PCT, 100) },
    { resolveStyle: () => widthRecord(UNIT.AUTO, 0) },
    { resolveStyle: () => ({ width: '304px' }) },
    { resolveStyle: () => ({ width: 88 }) },
    { resolveStyle: () => ({ width: 'min(19rem, 100%)' }) },
  ];

  const signatureEl = duckSvg({});
  const inlineSigNode = duckSvg({}, { style: 'fill: initial; stroke: #123; stroke-width: initial' });
  const sigRecord = createStyleRecord();
  const sigResolver = {
    _cache: new Map(),
    _rules: [],
    resolveNode: () => sigRecord,
  };
  sigResolver._cache.set(inlineSigNode, {
    effective: new Map([
      ['fill', '#0f0'],
      ['stroke', '#00f'],
      ['font-size', '12px'],
      ['opacity', '0.5'],
    ]),
    rawCustom: new Map([['--paper', '#f3ead8']]),
  });

  const viewBoxes = ['0 0 24 24', '-0.5 -0.5 34.2 18.7', '0,0,24,24', '1e1 2 3 4', '0 0 0 10', 'a b c d', ''];
  const lengthAttrs = ['32', '32px', '32PX', '0', '.5', '1.', '-5', '1e2', '32 px', 'abc', ''];
  const cssLengths = [
    ['304px', undefined], ['19rem', 16], ['19rem', undefined], ['2em', 16],
    ['2EM', 16], ['50%', 16], ['0px', 16], ['-1px', 16], [' 304px', 16],
  ];

  // Capture every JS-oracle answer with the kernel cleared.
  const oracle = {
    vars: varCases.map(([v, sc, fb]) => query.resolveVarTokens(v, sc, 0, new Set(), fb)),
    values: valueCases.map(([v, sc]) => query.resolveVarTokenValue(v, sc)),
    customScope: [...query.customScopeFor(customNode, resolverEntry)],
    merged: [...query.mergeCustomPropsIntoScope(new Map(baseScope), customProps)],
    mergedMap: [...query.mergeCustomPropsIntoScope(new Map(baseScope), mapCustom)],
    sizes: sizeNodes.map((n) => query.svgIntrinsicSizeOf(n)),
    aspects: sizeNodes.map((n) => query.svgAspectRatioOf(n)),
    widths: widthResolvers.map((opts) => query.svgCssWidthPxOf(svg, opts)),
    inlineWidths: [svg, inlineSvg, inlinePct].map((n) => query.svgCssWidthPxOf(n)),
    signatures: [
      query.resolvedStyleSignature(signatureEl, new Map([[signatureEl, { 'stop-color': '#ff0000' }]])),
      query.resolvedStyleSignature(signatureEl, new Map([[signatureEl, {}]])),
      query.resolvedStyleSignature(inlineSigNode, sigResolver),
      query.resolvedStyleSignature(signatureEl, null),
    ],
    viewBoxes: viewBoxes.map((raw) => query.parseViewBox(raw)),
    lengthAttrs: lengthAttrs.map((raw) => query.parseSvgLengthAttr(raw)),
    cssLengths: cssLengths.map(([text, rfs]) => query.parseCssLengthPx(text, rfs)),
  };

  try {
    const adapter = configureSvgCore(makeQueryCoreBinding());
    assert.notEqual(adapter.queryKernel, null);
    assert.equal(query.getSvgQueryKernel(), adapter.queryKernel);

    varCases.forEach(([v, sc, fb], i) => {
      assert.equal(query.resolveVarTokens(v, sc, 0, new Set(), fb), oracle.vars[i], `resolveVarTokens ${v}`);
    });
    valueCases.forEach(([v, sc], i) => {
      assert.equal(query.resolveVarTokenValue(v, sc), oracle.values[i], `resolveVarTokenValue ${v}`);
    });
    assert.equal(query.resolveVarTokenValue(42, scope), null);
    assert.deepEqual([...query.customScopeFor(customNode, resolverEntry)], oracle.customScope);
    assert.ok(query.customScopeFor(customNode, resolverEntry) instanceof Map);
    assert.deepEqual([...query.mergeCustomPropsIntoScope(new Map(baseScope), customProps)], oracle.merged);
    assert.deepEqual([...query.mergeCustomPropsIntoScope(new Map(baseScope), mapCustom)], oracle.mergedMap);
    sizeNodes.forEach((n, i) => {
      assert.deepEqual(query.svgIntrinsicSizeOf(n), oracle.sizes[i]);
      assert.deepEqual(query.svgAspectRatioOf(n), oracle.aspects[i]);
    });
    widthResolvers.forEach((opts, i) => {
      assert.deepEqual(query.svgCssWidthPxOf(svg, opts), oracle.widths[i], `width channel ${i}`);
    });
    [svg, inlineSvg, inlinePct].forEach((n, i) => {
      assert.deepEqual(query.svgCssWidthPxOf(n), oracle.inlineWidths[i]);
    });
    assert.equal(
      query.resolvedStyleSignature(signatureEl, new Map([[signatureEl, { 'stop-color': '#ff0000' }]])),
      oracle.signatures[0],
    );
    assert.equal(
      query.resolvedStyleSignature(signatureEl, new Map([[signatureEl, {}]])),
      oracle.signatures[1],
    );
    assert.equal(query.resolvedStyleSignature(inlineSigNode, sigResolver), oracle.signatures[2]);
    assert.equal(query.resolvedStyleSignature(signatureEl, null), oracle.signatures[3]);
    viewBoxes.forEach((raw, i) => {
      assert.deepEqual(adapter.queryKernel.parseViewBox(raw), oracle.viewBoxes[i], `parseViewBox ${raw}`);
    });
    lengthAttrs.forEach((raw, i) => {
      assert.equal(adapter.queryKernel.parseSvgLengthAttr(raw), oracle.lengthAttrs[i], `parseSvgLengthAttr ${raw}`);
    });
    cssLengths.forEach(([text, rfs], i) => {
      assert.equal(adapter.queryKernel.parseCssLengthPx(text, rfs), oracle.cssLengths[i], `parseCssLengthPx ${text}`);
    });
  } finally {
    clearConfiguredSvgCore();
    query.clearSvgQueryKernel();
  }
});

test('M403 large query request grows wasm memory and still matches the oracle', () => {
  query.clearSvgQueryKernel();
  clearConfiguredSvgCore();
  const big = `${'a'.repeat(400000)} var(--x) ${'b'.repeat(400000)}`;
  const scope = new Map([['--x', 'REPLACED']]);
  const oracleBig = query.resolveVarTokens(big, scope, 0, new Set(), false);
  const beforeBytes = queryWasmExports.memory.buffer.byteLength;
  try {
    const adapter = configureSvgCore(makeQueryCoreBinding());
    assert.notEqual(adapter.queryKernel, null);
    const actual = query.resolveVarTokens(big, scope, 0, new Set(), false);
    assert.equal(actual, oracleBig);
    assert.equal(actual.length, big.length);
    assert.ok(
      queryWasmExports.memory.buffer.byteLength > beforeBytes,
      'request + output buffers must grow wasm memory beyond the initial pages',
    );
    // Subsequent small requests still work after memory.grow (fresh views).
    assert.equal(query.resolveVarTokens('var(--x)', scope, 0, new Set(), false), 'REPLACED');
  } finally {
    clearConfiguredSvgCore();
    query.clearSvgQueryKernel();
  }
});
