/**
 * M393 SVG-1 parity: Rust `air_svg_query_*` exports in the unified core
 * (`crates/audit-core/dist-v5/audit_core.wasm`, resolved via
 * `CORE_WASM_RELATIVE_PATH`) vs the JS oracle helpers in
 * `src/air-svg/svg-query.mjs`, plus the opt-in `configureSvgQueryKernel`
 * wiring and the SVGQ request negative matrix.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import * as query from '../../src/air-svg/svg-query.mjs';

const WASM_URL = new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url);
const wasmBytes = readFileSync(WASM_URL);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmExports = new WebAssembly.Instance(wasmModule, {}).exports;

const QUERY_FUNCTION_EXPORTS = [
  'air_svg_query_abi_version',
  'air_svg_query_input_ensure',
  'air_svg_query_last_status',
  'air_svg_query_output_len',
  'air_svg_query_output_ptr',
  'air_svg_query_run',
];

const SERIALIZE_FUNCTION_EXPORTS = [
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
];

const adapter = query.createSvgQueryKernelAdapter(wasmExports);

function withKernel(fn) {
  query.configureSvgQueryKernel(adapter);
  try {
    return fn();
  } finally {
    query.clearSvgQueryKernel();
  }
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

const V2_WIDTH_UNIT = {
  [UNIT.PX]: 'px',
  [UNIT.PCT]: '%',
  [UNIT.EM]: 'em',
  [UNIT.REM]: 'rem',
  [UNIT.AUTO]: 'auto',
  [UNIT.NONE]: 'none',
};

function widthRecord(unit, value) {
  return encodeStyleRecordV2({ width: { value, unit: V2_WIDTH_UNIT[unit] || 'px' } });
}

// Stage an SVGQ word stream into wasm memory and run it; returns status + output bytes.
function stageAndRun(words) {
  const ptr = wasmExports.air_svg_query_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_svg_query_input_ensure must succeed');
  const view = new DataView(wasmExports.memory.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i] >>> 0, true);
  const status = wasmExports.air_svg_query_run(ptr, words.length);
  const len = wasmExports.air_svg_query_output_len();
  let bytes = new Uint8Array(0);
  if (len > 0) {
    const outPtr = wasmExports.air_svg_query_output_ptr();
    assert.notEqual(outPtr, 0);
    bytes = new Uint8Array(wasmExports.memory.buffer, outPtr, len).slice();
  }
  return { status, bytes };
}

test('M393 svg-query surface on the unified core: 0 imports, 15 air_svg_* function exports, ABI 1', () => {
  assert.deepEqual(Array.from(wasmBytes.slice(0, 8)), [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.deepEqual(WebAssembly.Module.imports(wasmModule), [], 'unified core wasm must have 0 imports');
  const names = WebAssembly.Module.exports(wasmModule).map((e) => e.name);
  const svgNames = names.filter((n) => n.startsWith('air_svg_')).sort();
  const expectedSvg = [
    ...SERIALIZE_FUNCTION_EXPORTS,
    ...QUERY_FUNCTION_EXPORTS,
  ].sort();
  assert.deepEqual(svgNames, expectedSvg);
  assert.equal(svgNames.length, 15);
  assert.ok(names.includes('memory'), 'unified core exports memory');
  assert.equal(wasmExports.air_svg_query_abi_version(), query.SVG_QUERY_KERNEL_ABI_VERSION);
  assert.equal(wasmExports.air_svg_abi_version(), 1);
});

test('M393 adapter fails closed on missing exports, bad memory or wrong query ABI', () => {
  assert.throws(() => query.createSvgQueryKernelAdapter(null), TypeError);
  assert.throws(
    () => query.createSvgQueryKernelAdapter({ ...wasmExports, air_svg_query_run: undefined }),
    /missing export air_svg_query_run/,
  );
  assert.throws(
    () => query.createSvgQueryKernelAdapter({
      ...wasmExports,
      air_svg_query_abi_version: () => 2,
    }),
    /abi_version/,
  );
  const noMemory = { ...wasmExports, memory: null };
  assert.throws(() => query.createSvgQueryKernelAdapter(noMemory), /missing wasm memory/);
});

test('M393 resolveVarTokens parity: defined/missing/cycles/fallbacks/strict/odd shapes', () => {
  const scope = new Map([
    ['--paper', '#f3ead8'],
    ['--ink', 'rgb(1, 2, 3)'],
    ['--chain', 'var(--paper)'],
    ['--cycle-a', 'var(--cycle-b)'],
    ['--cycle-b', 'var(--cycle-a)'],
    ['--empty', ''],
    ['--num', '12'],
  ]);
  const scopeObj = { '--paper': '#f3ead8', '--ink': 'rgb(1, 2, 3)', '--empty': '' };
  const cases = [
    ['color: var(--paper)', scope, false],
    ['color: var(--missing)', scope, false],
    ['color: var(--missing, #123456)', scope, false],
    ['color: var(--missing, var(--paper))', scope, false],
    ['color: var(--missing, var(--paper, #000))', scope, false],
    ['color: var(--missing, var(--nope, #000))', scope, false],
    ['color: var(--cycle-a)', scope, false],
    ['color: var(--chain)', scope, false],
    ['color: var(--empty)', scope, false],
    ['color: var(--num)', scope, false],
    ['color: VAR(--paper)', scope, false],
    ['color: myvar(--paper)', scope, false],
    ['color: var(--paper) var(--ink)', scope, false],
    ['color: var(--paper', scope, false],
    ['fill: var( --paper , red )', scope, false],
    ['no vars here', scope, false],
    ['color: var(--missing, #123456)', scope, true],
    ['color: var(--missing, var(--nope))', scope, true],
    ['color: var(--paper)', scopeObj, false],
    ['color: var(--missing, var(--paper))', scopeObj, false],
    ['color: var(--empty, red)', scopeObj, false],
    ['color: var(--paper)', null, false],
    ['color: var(--x)', { '--x': 0 }, false],
    ['', scope, false],
  ];
  for (const [value, sc, useFallback] of cases) {
    const expected = query.resolveVarTokens(value, sc, 0, new Set(), useFallback);
    const actual = adapter.resolveVarTokens(value, sc, useFallback);
    assert.equal(actual, expected, `resolveVarTokens(${JSON.stringify(value)}, useFallback=${useFallback})`);
  }
  // Configured module-level hook must agree with the direct adapter result.
  withKernel(() => {
    for (const [value, sc, useFallback] of cases) {
      const viaHook = query.resolveVarTokens(value, sc, 0, new Set(), useFallback);
      assert.equal(viaHook, adapter.resolveVarTokens(value, sc, useFallback));
    }
  });
});

test('M393 resolveVarTokenValue parity: strict fallback semantics and null on unresolved', () => {
  const scope = new Map([
    ['--paper', '#f3ead8'],
    ['--ve', 'non-scaling-stroke'],
    ['--chain', 'var(--paper)'],
  ]);
  const cases = [
    ['var(--paper)', scope],
    ['var(--missing)', scope],
    ['var(--missing, non-scaling-stroke)', scope],
    ['var(--missing, var(--paper))', scope],
    ['var(--chain)', scope],
    ['10px', scope],
    ['var(--ve)', scope],
    ['var(--missing, var(--nope))', scope],
    ['var(--paper, #000)', scope],
  ];
  for (const [value, sc] of cases) {
    const expected = query.resolveVarTokenValue(value, sc);
    const actual = adapter.resolveVarTokenValue(value, sc);
    assert.equal(actual, expected, `resolveVarTokenValue(${JSON.stringify(value)})`);
  }
  assert.equal(query.resolveVarTokenValue(42, scope), null);
  withKernel(() => {
    for (const [value, sc] of cases) {
      assert.equal(query.resolveVarTokenValue(value, sc), adapter.resolveVarTokenValue(value, sc));
    }
    assert.equal(query.resolveVarTokenValue(42, scope), null);
  });
});

test('M393 custom-scope parity: ancestor inline customs, resolver rawCustom, node override, merge filter', () => {
  const grandparent = duckSvg({}, { style: '--a: red; --b: 1px; color: var(--a)' });
  const parent = duckSvg({}, { style: '--b: 2px; --c: blue' });
  const node = duckSvg({}, { style: '--c: green; --d:   spaced   ; --bad name: x' });
  parent.parentNode = grandparent;
  node.parentNode = parent;

  const entry = { rawCustom: new Map([['--b', 'resolver-b'], ['--e', 5]]) };
  const expectedScope = query.customScopeFor(node, entry);
  withKernel(() => {
    const viaHook = query.customScopeFor(node, entry);
    assert.deepEqual([...viaHook], [...expectedScope]);
    assert.ok(viaHook instanceof Map);
  });
  // Direct adapter call over explicit ordered entries: last-wins, insertion order kept.
  const actualScope = adapter.customScope(
    [['--a', 'red'], ['--b', '1px'], ['--b', '2px'], ['--c', 'blue'], ['--b', 'resolver-b'], ['--e', '5'], ['--c', 'green'], ['--d', 'spaced'], ['--bad name', 'x']],
    null,
    false,
  );
  assert.deepEqual([...actualScope], [...expectedScope]);

  // mergeCustomPropsIntoScope filter: --name shape only, string values, trimmed non-empty.
  const base = new Map([['--keep', '1'], ['--drop', '2']]);
  const customProps = {
    '--keep': '  3  ',
    '--new': ' 4 ',
    '--empty': '   ',
    'not-a-custom': 'x',
    '--num': 7,
  };
  const expectedMerge = query.mergeCustomPropsIntoScope(new Map(base), customProps);
  withKernel(() => {
    const merged = query.mergeCustomPropsIntoScope(new Map(base), customProps);
    assert.deepEqual([...merged], [...expectedMerge]);
    assert.equal(merged.get('--keep'), '3');
    assert.equal(merged.has('--new'), true);
    assert.equal(merged.has('--empty'), false);
    assert.equal(merged.has('not-a-custom'), false);
    assert.equal(merged.has('--num'), false);
  });
  // Map-form customProps + buildCustomScopeFor parity.
  const mapCustom = new Map([['--x', '  #abc  '], ['--y', ''], [7, 'ignored']]);
  const expectedMapMerge = query.mergeCustomPropsIntoScope(new Map(base), mapCustom);
  withKernel(() => {
    assert.deepEqual(
      [...query.mergeCustomPropsIntoScope(new Map(base), mapCustom)],
      [...expectedMapMerge],
    );
    const expectedBuild = query.buildCustomScopeFor(node, { '--z': ' #def ' });
    const actualBuild = query.buildCustomScopeFor(node, { '--z': ' #def ' });
    assert.deepEqual([...actualBuild], [...expectedBuild]);
  });
});

test('M393 svgIntrinsicSizeOf / svgAspectRatioOf parity: pairs, rescale, viewBox, invalid', () => {
  const nodes = [
    duckSvg({ width: '32', viewBox: '0 0 100 50' }),
    duckSvg({ width: '48', height: '48', viewBox: '0 0 100 100' }),
    duckSvg({ viewBox: '0 0 34.2 18.7' }),
    duckSvg({ viewBox: '-0.5 -0.5 34.2 18.7' }),
    duckSvg({ height: '20', viewBox: '0 0 100 50' }),
    duckSvg({ width: '32' }),
    duckSvg({ width: '60%', viewBox: '0 0 24 24' }),
    duckSvg({ width: '10px', height: '20px' }),
    duckSvg({ width: '1.5px', viewBox: '0 0 3 1' }),
    duckSvg({ viewBox: '0 0 0 10' }),
    duckSvg({ viewBox: '1,2,3,4' }),
    duckSvg({ viewBox: '1e1 2 3 4' }),
    duckSvg({ viewBox: '0 0 1 1 1' }),
    duckSvg({ viewBox: '0 0 1e-2 4' }),
    duckSvg({ width: '0', height: '10' }),
    duckSvg({ width: '-5', viewBox: '0 0 10 10' }),
    duckSvg({ width: '32PX', viewBox: '0 0 100 50' }),
    duckSvg({}),
    { nodeType: 3 },
    null,
  ];
  for (const node of nodes) {
    const expectedSize = query.svgIntrinsicSizeOf(node);
    const expectedAspect = query.svgAspectRatioOf(node);
    const actualSize = withKernel(() => query.svgIntrinsicSizeOf(node));
    const actualAspect = withKernel(() => query.svgAspectRatioOf(node));
    assert.deepEqual(actualSize, expectedSize, `intrinsic ${JSON.stringify(node && node._attrs ? [...node._attrs] : node)}`);
    assert.deepEqual(actualAspect, expectedAspect, `aspect ${JSON.stringify(node && node._attrs ? [...node._attrs] : node)}`);
  }
});

test('M393 svgCssWidthPxOf parity across record/raw/inline/resolver channels', () => {
  const svg = duckSvg({ viewBox: '0 0 24 24' });
  const inlineSvg = duckSvg({ viewBox: '0 0 24 24' }, { style: 'width: 120px' });
  const inlinePct = duckSvg({ viewBox: '0 0 24 24' }, { style: 'width: 50%' });
  const inlineImportant = duckSvg({ viewBox: '0 0 24 24' }, { style: 'width: 10px; width: 20px !important' });

  const recordResolvers = [
    { name: 'px', resolveStyle: () => widthRecord(UNIT.PX, 304) },
    { name: 'rem rfs 16', resolveStyle: () => widthRecord(UNIT.REM, 19), rootFontSize: 16 },
    { name: 'rem no rfs', resolveStyle: () => widthRecord(UNIT.REM, 19) },
    { name: 'em rfs 16', resolveStyle: () => widthRecord(UNIT.EM, 2), rootFontSize: 16 },
    { name: 'pct', resolveStyle: () => widthRecord(UNIT.PCT, 100) },
    { name: 'auto', resolveStyle: () => widthRecord(UNIT.AUTO, 0) },
    { name: 'none unit', resolveStyle: () => widthRecord(UNIT.NONE, 0) },
    { name: 'zero value', resolveStyle: () => widthRecord(UNIT.PX, 0) },
    { name: 'raw px string', resolveStyle: () => ({ width: '304px' }) },
    { name: 'raw min', resolveStyle: () => ({ width: 'min(19rem, 100%)' }) },
    { name: 'raw empty', resolveStyle: () => ({ width: '' }) },
    { name: 'raw number', resolveStyle: () => ({ width: 88 }) },
    { name: 'raw number zero', resolveStyle: () => ({ width: 0 }) },
    { name: 'raw rem', resolveStyle: () => ({ width: '19rem' }), rootFontSize: 16 },
  ];
  for (const c of recordResolvers) {
    const opts = { resolveStyle: c.resolveStyle, ...(c.rootFontSize ? { rootFontSize: c.rootFontSize } : {}) };
    const expected = query.svgCssWidthPxOf(svg, opts);
    const actual = withKernel(() => query.svgCssWidthPxOf(svg, opts));
    assert.deepEqual(actual, expected, c.name);
  }

  // resolveStyle object with resolveNode + _cache effective-map channel.
  const resolverNode = {
    _cache: new Map(),
    _rules: [],
    resolveNode: () => null,
  };
  resolverNode._cache.set(svg, { effective: new Map([['width', '19rem']]), rawCustom: new Map() });
  const nodeOpts = { resolveStyle: resolverNode, rootFontSize: 16 };
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(svg, nodeOpts)),
    query.svgCssWidthPxOf(svg, nodeOpts),
  );
  resolverNode._cache.set(svg, { effective: new Map([['width', '50%']]), rawCustom: new Map() });
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(svg, nodeOpts)),
    query.svgCssWidthPxOf(svg, nodeOpts),
  );
  resolverNode._cache.set(svg, { effective: new Map([['width', 42]]), rawCustom: new Map() });
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(svg, nodeOpts)),
    query.svgCssWidthPxOf(svg, nodeOpts),
  );

  // resolveStyle.get channel.
  const getResolver = { get: (n) => (n === svg ? widthRecord(UNIT.PX, 200) : null) };
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(svg, { resolveStyle: getResolver })),
    query.svgCssWidthPxOf(svg, { resolveStyle: getResolver }),
  );
  const getResolverObj = { get: () => ({ width: '77px' }) };
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(svg, { resolveStyle: getResolverObj })),
    query.svgCssWidthPxOf(svg, { resolveStyle: getResolverObj }),
  );

  // Inline style channels.
  for (const node of [inlineSvg, inlinePct, inlineImportant, svg]) {
    assert.deepEqual(
      withKernel(() => query.svgCssWidthPxOf(node)),
      query.svgCssWidthPxOf(node),
    );
    assert.deepEqual(
      withKernel(() => query.svgCssWidthPxOf(node, { rootFontSize: 16 })),
      query.svgCssWidthPxOf(node, { rootFontSize: 16 }),
    );
  }
  // Record AUTO falls through to inline style in both paths.
  assert.deepEqual(
    withKernel(() => query.svgCssWidthPxOf(inlineSvg, { resolveStyle: () => widthRecord(UNIT.AUTO, 0) })),
    query.svgCssWidthPxOf(inlineSvg, { resolveStyle: () => widthRecord(UNIT.AUTO, 0) }),
  );
  // Invalid node -> none in both paths.
  assert.deepEqual(withKernel(() => query.svgCssWidthPxOf(null)), { kind: 'none', value: null });
});

test('M393 resolvedStyleSignature parity: object/Map/resolver-entry sources + resets/direct', () => {
  const el = duckSvg({});
  const cases = [];
  cases.push(new Map([[el, { 'stop-color': '#ff0000' }]]));
  cases.push(new Map([[el, { 'font-size': '12px', 'stroke-dasharray': '4 2', visibility: 'hidden' }]]));
  cases.push(new Map([[el, { display: 'none', 'clip-path': 'url(#c)', 'font-variant-numeric': 'tabular-nums' }]]));
  cases.push(new Map([[el, {}]]));
  for (const resolver of cases) {
    const expected = query.resolvedStyleSignature(el, resolver);
    const actual = withKernel(() => query.resolvedStyleSignature(el, resolver));
    assert.equal(actual, expected);
  }
  assert.equal(withKernel(() => query.resolvedStyleSignature(el, null)), '');

  // Resolver object with resolveNode + _cache effective map + inline reset/direct declarations.
  const inlineNode = duckSvg({}, { style: 'fill: initial; stroke: #123; stroke-width: initial' });
  const record = encodeStyleRecordV2({});
  const resolver = {
    _cache: new Map(),
    _rules: [],
    resolveNode: () => record,
  };
  resolver._cache.set(inlineNode, {
    effective: new Map([
      ['fill', '#0f0'],
      ['stroke', '#00f'],
      ['font-size', '12px'],
      ['opacity', '0.5'],
    ]),
    rawCustom: new Map([['--paper', '#f3ead8']]),
  });
  const expected = query.resolvedStyleSignature(inlineNode, resolver);
  const actual = withKernel(() => query.resolvedStyleSignature(inlineNode, resolver));
  assert.equal(actual, expected);
  assert.match(expected, /#record/);
  assert.match(expected, /#opacity-cascade/);
  assert.match(expected, /#direct=/);
  assert.match(expected, /~stroke-width=1px/);
});

test('M393 parse helpers parity: parseViewBox / parseSvgLengthAttr / parseCssLengthPx', () => {
  const viewBoxes = [
    '0 0 24 24', '-0.5 -0.5 34.2 18.7', '0,0,24,24', ' 0 0 24 24 ',
    '1e1 2 3 4', '0 0 0 10', '0 0 10 -1', 'a b c d', '0 0 1', '0 0 1 1 1',
    '', '   ', '0x10 0 1 1', '0 0 NaN 1', '0 0 Infinity 1',
  ];
  for (const raw of viewBoxes) {
    assert.deepEqual(adapter.parseViewBox(raw), query.parseViewBox(raw), `parseViewBox(${JSON.stringify(raw)})`);
  }
  assert.equal(adapter.parseViewBox(null), null);

  const lengths = ['32', '32px', '32PX', '0', '0.5', '.5', '1.', '1.5px', '-5', '1e2', '32 px', 'abc', ''];
  for (const raw of lengths) {
    assert.equal(adapter.parseSvgLengthAttr(raw), query.parseSvgLengthAttr(raw), `parseSvgLengthAttr(${JSON.stringify(raw)})`);
  }
  assert.equal(adapter.parseSvgLengthAttr(32), null);

  const cssLengths = [
    ['304px', undefined], ['304', undefined], ['19rem', 16], ['19rem', undefined],
    ['2em', 16], ['2em', 0], ['2em', -1], ['2EM', 16], ['50%', 16], ['min(19rem, 100%)', 16],
    ['0px', 16], ['-1px', 16], ['1e2px', 16], ['.5px', 16], ['1.px', 16], [' 304px', 16],
    ['304px ', 16], ['304 px', 16],
  ];
  for (const [text, rfs] of cssLengths) {
    assert.equal(
      adapter.parseCssLengthPx(text, rfs),
      query.parseCssLengthPx(text, rfs),
      `parseCssLengthPx(${JSON.stringify(text)}, ${rfs})`,
    );
  }
});

test('M393 SVGQ request negative matrix: typed statuses, fail-closed output', () => {
  const good = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 24 12']));
  assert.equal(stageAndRun(good).status, query.SVG_QUERY_STATUS.OK);

  const expectStatus = (words, status) => {
    const r = stageAndRun(words);
    assert.equal(r.status, status);
    assert.equal(r.bytes.length, 0, 'non-OK status clears the output buffer');
    assert.equal(wasmExports.air_svg_query_last_status(), status);
  };

  const badMagic = good.slice();
  badMagic[0] = 0;
  expectStatus(badMagic, query.SVG_QUERY_STATUS.BAD_MAGIC);

  const badVersion = good.slice();
  badVersion[1] = 2;
  expectStatus(badVersion, query.SVG_QUERY_STATUS.UNSUPPORTED_VERSION);

  const badTotal = good.slice();
  badTotal[2] = badTotal.length + 1;
  expectStatus(badTotal, query.SVG_QUERY_STATUS.TOTAL_WORDS_MISMATCH);

  const unknownOp = good.slice();
  unknownOp[3] = 999;
  expectStatus(unknownOp, query.SVG_QUERY_STATUS.UNKNOWN_OP);

  const badArgs = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [], ['0 0 1 1']));
  expectStatus(badArgs, query.SVG_QUERY_STATUS.INVALID_ARGS);

  const badSid = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [5], ['0 0 1 1']));
  expectStatus(badSid, query.SVG_QUERY_STATUS.STRING_ID_OUT_OF_RANGE);

  const badPairCount = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.RESOLVE_VAR_TOKENS, 0, [3], ['var(--a)']));
  expectStatus(badPairCount, query.SVG_QUERY_STATUS.INVALID_ARGS);

  const badChannel = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.CSS_WIDTH_PX, 0, [1, 0, 0, 0, 7, 0, 0], []));
  expectStatus(badChannel, query.SVG_QUERY_STATUS.INVALID_ARGS);

  // Truncated header.
  expectStatus(good.slice(0, 4), query.SVG_QUERY_STATUS.TRUNCATED);
  // String pool trailing words.
  const trailing = good.concat([0]);
  trailing[2] = trailing.length;
  expectStatus(trailing, query.SVG_QUERY_STATUS.STRING_POOL_INVALID);
  // Non-zero padding byte in the string pool (string '0 0 1 1' is 7 bytes -> 1 padding byte).
  const badPad = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 1 1']));
  badPad[badPad.length - 1] = 0x01000000;
  expectStatus(badPad, query.SVG_QUERY_STATUS.STRING_POOL_INVALID);
  // Invalid UTF-8 lead byte in the string pool.
  const badUtf8 = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 1 1']));
  badUtf8[badUtf8.length - 2] = 0xff;
  expectStatus(badUtf8, query.SVG_QUERY_STATUS.INVALID_UTF8);

  // Wrapped pair counts (wasm32 usize wrap) must fail closed with typed 305,
  // never trap the instance, and clear any stale OK output/status.
  const okWords = Array.from(query.encodeSvgQueryRequest(query.SVG_QUERY_OP.PARSE_VIEW_BOX, 0, [0], ['0 0 24 12']));
  const okRun = stageAndRun(okWords);
  assert.equal(okRun.status, 0);
  assert.equal(okRun.bytes.length, 36);
  const wrappedCases = [
    [query.SVG_QUERY_OP.RESOLVE_VAR_TOKENS, [0x80000000], ['a']],
    [query.SVG_QUERY_OP.RESOLVE_VAR_TOKENS, [0xffffffff], []],
    [query.SVG_QUERY_OP.RESOLVE_VAR_TOKENS, [0x7fffffff], ['a']],
    [query.SVG_QUERY_OP.RESOLVE_VAR_TOKEN_VALUE, [0x80000000], ['a']],
    [query.SVG_QUERY_OP.RESOLVE_VAR_TOKEN_VALUE, [0xffffffff], []],
    [query.SVG_QUERY_OP.CUSTOM_SCOPE, [0xffffffff, 1], []],
    [query.SVG_QUERY_OP.CUSTOM_SCOPE, [0x80000000, 0], []],
    [query.SVG_QUERY_OP.CUSTOM_SCOPE, [0, 0x80000000], []],
    [query.SVG_QUERY_OP.CUSTOM_SCOPE, [1, 0xffffffff], []],
    [query.SVG_QUERY_OP.CUSTOM_SCOPE, [0x40000000, 0x40000000], []],
    [query.SVG_QUERY_OP.RESOLVED_STYLE_SIGNATURE, [0x80000000, 0, 0], []],
    [query.SVG_QUERY_OP.RESOLVED_STYLE_SIGNATURE, [0, 0, 0x80000000], []],
  ];
  for (const [op, args, strings] of wrappedCases) {
    const words = Array.from(query.encodeSvgQueryRequest(op, 0, args, strings));
    // stageAndRun would throw a WebAssembly.RuntimeError on a trap; a typed
    // 305 return proves the request failed closed.
    const r = stageAndRun(words);
    assert.equal(r.status, query.SVG_QUERY_STATUS.INVALID_ARGS, `op ${op} args ${args}`);
    assert.equal(r.bytes.length, 0);
    assert.equal(wasmExports.air_svg_query_last_status(), query.SVG_QUERY_STATUS.INVALID_ARGS);
    assert.equal(wasmExports.air_svg_query_output_len(), 0);
  }

  // Zero-word request is a truncated header, null pointer with words is invalid argument.
  assert.equal(wasmExports.air_svg_query_run(0, 0), query.SVG_QUERY_STATUS.TRUNCATED);
  assert.equal(wasmExports.air_svg_query_run(0, 4), 2);
  // Staging cap: 64 MiB ok-bounded, above cap fails closed.
  assert.equal(wasmExports.air_svg_query_input_ensure(query.SVG_QUERY_MAX_INPUT_BYTES + 4), 0);
  assert.notEqual(wasmExports.air_svg_query_input_ensure(16), 0);
  // A subsequent OK op replaces the cleared output buffer.
  const ok = stageAndRun(good);
  assert.equal(ok.status, 0);
  assert.equal(ok.bytes.length, 36);
});

test('M393 opt-in lifecycle: default is the JS oracle, configure/clear toggles, validation', () => {
  assert.equal(query.getSvgQueryKernel(), null);
  const svg = duckSvg({ width: '32', viewBox: '0 0 100 50' });
  const oracle = query.svgIntrinsicSizeOf(svg);
  assert.deepEqual(oracle, { width: 32, height: 16 });

  assert.throws(() => query.configureSvgQueryKernel({}), /kernel\.resolveVarTokens must be a function/);
  query.configureSvgQueryKernel(adapter);
  assert.equal(query.getSvgQueryKernel(), adapter);
  assert.deepEqual(query.svgIntrinsicSizeOf(svg), oracle);
  query.clearSvgQueryKernel();
  assert.equal(query.getSvgQueryKernel(), null);
  assert.deepEqual(query.svgIntrinsicSizeOf(svg), oracle);
  // configure(null) also clears.
  query.configureSvgQueryKernel(adapter);
  query.configureSvgQueryKernel(null);
  assert.equal(query.getSvgQueryKernel(), null);
});
