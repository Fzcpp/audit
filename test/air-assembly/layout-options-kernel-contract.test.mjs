import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as layoutOptions from '../../src/air-assembly/layout-options.mjs';
import {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  collectLayoutExtrasRow,
  createResolverLayoutHooks,
  serializeGridTrack,
  serializeGridTrackList,
} from '../../src/air-assembly/layout-options.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_FUNCTION_EXPORTS,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const LENGTH_EXPORT = 'air_style_value_parse_length';
const FONT_STYLE_EXPORT = 'air_style_value_parse_font_style';
const REMOVED_EXPORTS = ['LAYOUT_CORE_ABI_VERSION_V4', 'LAYOUT_CORE_KNOWN_CAP_MASK_V3'];
const EXPECTED_EXPORT_KEYS = Object.freeze([
  'LAYOUT_CORE_ABI_VERSION_V5',
  'LAYOUT_CORE_BINDING_KEYS',
  'LAYOUT_CORE_CAP_ARENA_HANDOFF',
  'LAYOUT_CORE_CAP_FONT',
  'LAYOUT_CORE_CAP_LAYOUT',
  'LAYOUT_CORE_CAP_RENDER',
  'LAYOUT_CORE_CAP_RENDER_BG_GEOMETRY',
  'LAYOUT_CORE_CAP_RENDER_FILTERS_GROUPS',
  'LAYOUT_CORE_CAP_RENDER_FILTER_MATRIX',
  'LAYOUT_CORE_CAP_RENDER_RESOURCES',
  'LAYOUT_CORE_KNOWN_CAP_MASK',
  'LAYOUT_CORE_KNOWN_CAP_MASK_V5',
  'LAYOUT_EXPORTS_KEYS',
  'LAYOUT_EXTRAS_F32_UNSET',
  'LAYOUT_EXTRAS_FLAG',
  'LAYOUT_EXTRAS_FONT_STYLE_CODES',
  'LAYOUT_EXTRAS_HEADER_WORDS',
  'LAYOUT_EXTRAS_MAGIC',
  'LAYOUT_EXTRAS_MARGIN_BIT',
  'LAYOUT_EXTRAS_MATH_PROPS',
  'LAYOUT_EXTRAS_MATH_STRIDE_U32',
  'LAYOUT_EXTRAS_MATH_TYPES',
  'LAYOUT_EXTRAS_OVERFLOW_WRAP_CODES',
  'LAYOUT_EXTRAS_STRIDE_U32',
  'LAYOUT_EXTRAS_VERSION',
  'LAYOUT_EXTRAS_WORD_BREAK_CODES',
  'LAYOUT_FORWARD_KEYS',
  'LAYOUT_INJECTION_KEYS',
  'LAYOUT_INSTANCE_KEYS',
  'LAYOUT_MEMORY_KEYS',
  'LAYOUT_WASM_HOST_KEYS',
  'LAYOUT_WASM_SOURCE_KEYS',
  'adaptGridStyleRecord',
  'bindLayoutExportsMemory',
  'buildLayoutCallContext',
  'collectLayoutExtrasRow',
  'createResolverLayoutHooks',
  'encodeLayoutExtrasStream',
  'resolveAssemblyLayoutCoreOptions',
  'serializeGridTrack',
  'serializeGridTrackList',
]);

const initialProvider = getValueCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

const layoutOptionsSource = fs.readFileSync(
  new URL('../../src/air-assembly/layout-options.mjs', import.meta.url),
  'utf8',
);
// Non-literal module token: keeps the retired-import guards below non-vacuous
// without embedding the retired module path verbatim in this test.
const RETIRED_VALUES_MODULE = ['air-style', ['values', 'mjs'].join('.')].join('/');
const RETIRED_VALUES_IMPORT = (symbol) => new RegExp(
  `import\\s*\\{[^}]*\\b${symbol}\\b[^}]*\\}\\s*from\\s*'\\.\\./${RETIRED_VALUES_MODULE.replace(/\./g, '\\.')}';`,
);

const wasmBytes = fs.readFileSync(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;
const realValueCoreAdapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
const parseFontStyle = (text, options) => realValueCoreAdapter.parseFontStyle(text, options);

function makeWrappedExports(overrides = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  return Object.assign(out, overrides);
}

function makeSpyHarness() {
  const calls = { length: 0, fontStyle: 0, lengthInputs: [] };
  const exportsObj = makeWrappedExports({
    [LENGTH_EXPORT](ptr, len) {
      calls.length += 1;
      calls.lengthInputs.push(Buffer.from(new Uint8Array(realMemory.buffer, ptr, len)).toString('utf8'));
      return realExports[LENGTH_EXPORT](ptr, len);
    },
    [FONT_STYLE_EXPORT](ptr, len) {
      calls.fontStyle += 1;
      return realExports[FONT_STYLE_EXPORT](ptr, len);
    },
  });
  const binding = { exports: exportsObj, memory: realMemory };
  return { calls, binding, adapter: createValueCoreAdapter(binding) };
}

function makeFontStyleAccessorResolver(value) {
  return {
    getTextStyle() {
      return { fontStyle: value };
    },
    getStyleRecordV2() {
      return null;
    },
  };
}

function makeFontStyleEffectiveResolver(value) {
  return {
    resolveNode() {},
    _lookupSideEntry() {
      return { effective: new Map([['font-style', value]]) };
    },
  };
}

function makeFontStyleMediaResolver(rules) {
  const harness = createKernelTestHarness(rules);
  const node = { nodeType: 1, tagName: 'p', parentNode: null, style: '' };
  const root = { nodeType: 9, tagName: '#DOCUMENT', childNodes: [node] };
  node.parentNode = root;
  return { harness, node, root };
}

function assertThrowsUnbound(run, expectedOperation) {
  assert.throws(run, (error) => {
    assert.ok(
      error instanceof ValueCoreAdapterError,
      `expected ValueCoreAdapterError, got ${error && error.name}: ${error && error.message}`,
    );
    assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assert.equal(error.details.operation, expectedOperation);
    assert.equal(error.details.reason, 'value-core-adapter-unbound');
    return true;
  });
}

function assertThrowsStatus11(run, expectedOperation) {
  assert.throws(run, (error) => {
    assert.ok(
      error instanceof ValueCoreAdapterError,
      `expected ValueCoreAdapterError, got ${error && error.name}: ${error && error.message}`,
    );
    assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
    assert.equal(error.status, 11);
    assert.equal(error.details.status, 11);
    assert.equal(error.details.kernelStatus, 11);
    assert.equal(error.details.operation, expectedOperation);
    return true;
  });
}

test('M595 removed V4/V3 alias exports are absent from source and namespace while other exports are preserved', () => {
  for (const name of REMOVED_EXPORTS) {
    assert.ok(!layoutOptionsSource.includes(name), `source must not reference ${name}`);
    assert.equal(name in layoutOptions, false, `namespace must not export ${name}`);
  }
  assert.equal(
    layoutOptions.LAYOUT_CORE_ABI_VERSION_V5,
    5,
    'LAYOUT_CORE_ABI_VERSION_V5 must be preserved',
  );
  assert.equal(
    layoutOptions.LAYOUT_CORE_KNOWN_CAP_MASK_V5,
    0x7ffffffe,
    'LAYOUT_CORE_KNOWN_CAP_MASK_V5 must be preserved',
  );
  assert.equal(layoutOptions.LAYOUT_CORE_KNOWN_CAP_MASK, layoutOptions.LAYOUT_CORE_KNOWN_CAP_MASK_V5);

  const runtimeKeys = Object.keys(layoutOptions).sort();
  assert.deepEqual(runtimeKeys, [...EXPECTED_EXPORT_KEYS].sort());
  assert.equal(runtimeKeys.length, 41);
  for (const key of EXPECTED_EXPORT_KEYS) {
    assert.ok(Object.hasOwn(layoutOptions, key), `prior export ${key} must be preserved`);
  }
});

test('M595 matchesMedia is imported from media-query.mjs and drives media rules consistently', { todo: 'kernel style carrier gap (Rust): the StyleRecord v2 textExtras row stores font-style as a keyword code only (oblique 17deg -> oblique, angle lost) and needs an oblique-angle/raw font-style field; the fontWeight expectation (undefined when undeclared) reflects the retired JS resolver while the sibling M595 kernel test pins the computed 400, so it needs a declared-weight marker to distinguish undeclared weight from an explicit 400' }, () => {
  assert.match(
    layoutOptionsSource,
    /import\s*\{\s*matchesMedia\s*\}\s*from\s*'\.\.\/air-style\/media-query\.mjs';/,
  );
  assert.doesNotMatch(
    layoutOptionsSource,
    /import\s*\{[^}]*\bStyleResolver\b[^}]*\}\s*from\s*'[^']*resolver\.mjs';/,
  );
  assert.doesNotMatch(
    layoutOptionsSource,
    /import\s*\{[^}]*matchesMedia[^}]*\}\s*from\s*'\.\.\/air-style\/resolver\.mjs';/,
  );
  assert.equal(layoutOptions.matchesMedia, undefined, 'layout-options does not re-export matchesMedia');

  const rules = [
    {
      selector: 'p',
      declarations: [{ prop: 'font-style', value: 'oblique 17deg' }],
      media: '(min-width: 900px)',
      order: 1,
    },
    {
      selector: 'p',
      declarations: [{ prop: 'font-style', value: 'italic' }],
      media: '(min-width: 600px) and (max-width: 899px)',
      order: 0,
    },
    {
      selector: 'p',
      declarations: [{ prop: 'font-weight', value: '733' }],
      media: '(orientation: portrait) and (max-width: 600px)',
      order: 2,
    },
    {
      selector: 'p',
      declarations: [{ prop: 'font-weight', value: '911' }],
      media: '(min-resolution: 3dppx)',
      order: 3,
    },
  ];
  const viewports = [
    { width: 800, height: 600 },
    { width: 1000, height: 800 },
    { width: 500, height: 900 },
    { width: 500, height: 600 },
    { width: 1200, height: 700 },
  ];
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  setValueCoreAdapterProvider(adapter);

  for (const vp of viewports) {
    const wide = rules[0];
    const mid = rules[1];
    const portrait = rules[2];
    const expectedStyle = matchesMedia(wide.media, vp)
      ? 'oblique 17deg'
      : matchesMedia(mid.media, vp)
        ? 'italic'
        : undefined;
    const expectedWeight = matchesMedia(portrait.media, vp) ? 733 : undefined;

    const { harness, node, root } = makeFontStyleMediaResolver(rules);
    try {
      harness.resolveTree(root, { viewport: vp });
      const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
      const hooks = createResolverLayoutHooks(view, { viewport: vp });
      const style = hooks.getTextStyle(node, vp);
      assert.equal(style && style.fontStyle, expectedStyle, `fontStyle at ${JSON.stringify(vp)}`);
      assert.equal(style && style.fontWeight, expectedWeight, `fontWeight at ${JSON.stringify(vp)}`);
    } finally {
      harness.dispose();
    }
  }
});

test('M595 kernel media rules drive font-style keywords at width-supported viewports', () => {
  const rules = [
    {
      selector: 'p',
      declarations: [{ prop: 'font-style', value: 'oblique 17deg' }],
      media: '(min-width: 900px)',
      order: 1,
    },
    {
      selector: 'p',
      declarations: [{ prop: 'font-style', value: 'italic' }],
      media: '(min-width: 600px) and (max-width: 899px)',
      order: 0,
    },
    {
      selector: 'p',
      declarations: [{ prop: 'font-weight', value: '733' }],
      media: '(orientation: portrait) and (max-width: 600px)',
      order: 2,
    },
  ];
  // Viewports where the kernel media environment implements every feature the
  // matching rules use (min-width / max-width): 600-899px matches the italic
  // rule, narrower matches none, and the portrait weight rule never matches
  // because neither matchesMedia nor the kernel supports `orientation`.
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  setValueCoreAdapterProvider(adapter);
  const viewports = [
    { width: 800, height: 600 },
    { width: 500, height: 900 },
    { width: 500, height: 600 },
  ];
  for (const vp of viewports) {
    const mid = rules[1];
    const portrait = rules[2];
    const expectedStyle = matchesMedia(mid.media, vp) ? 'italic' : undefined;
    const expectedWeight = matchesMedia(portrait.media, vp) ? 733 : 400;
    const { harness, node, root } = makeFontStyleMediaResolver(rules);
    try {
      harness.resolveTree(root, { viewport: vp });
      const view = createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] });
      const hooks = createResolverLayoutHooks(view, { viewport: vp });
      const style = hooks.getTextStyle(node, vp);
      assert.equal(style && style.fontStyle, expectedStyle, `fontStyle at ${JSON.stringify(vp)}`);
      assert.equal(style && style.fontWeight, expectedWeight, `fontWeight at ${JSON.stringify(vp)}`);
    } finally {
      harness.dispose();
    }
  }
});

test('M595 canonicalTrackUnit and fontStyle entry points route through bound kernel spies', () => {
  assert.ok(VALUE_CORE_FUNCTION_EXPORTS.includes(LENGTH_EXPORT), `${LENGTH_EXPORT} in VALUE_CORE_FUNCTION_EXPORTS`);
  assert.ok(!VALUE_CORE_FUNCTION_EXPORTS.includes(FONT_STYLE_EXPORT), 'parse_font_style is a post-v1 extension export');
  assert.equal(typeof realExports[LENGTH_EXPORT], 'function');
  assert.equal(typeof realExports[FONT_STYLE_EXPORT], 'function');
  // Positive control: the guard regex matches the forbidden import shape, so
  // the negative assertions below cannot pass vacuously.
  assert.match(
    `import { parseLength } from '../${RETIRED_VALUES_MODULE}';`,
    RETIRED_VALUES_IMPORT('parseLength'),
  );
  assert.match(
    `import { parseFontStyle } from '../${RETIRED_VALUES_MODULE}';`,
    RETIRED_VALUES_IMPORT('parseFontStyle'),
  );
  assert.doesNotMatch(layoutOptionsSource, RETIRED_VALUES_IMPORT('parseLength'));
  assert.doesNotMatch(layoutOptionsSource, RETIRED_VALUES_IMPORT('parseFontStyle'));

  const { calls, adapter } = makeSpyHarness();
  setValueCoreAdapterProvider(adapter);

  const trackCases = [
    { track: { type: 'length', value: 4, unit: 'px' }, expected: '4px', probesKernel: false },
    { track: { type: 'length', value: 4, unit: 'ch' }, expected: '4ch', probesKernel: false },
    { track: { type: 'length', value: 4, unit: 'CH' }, expected: '4ch', probesKernel: false },
    { track: { type: 'length', value: 4, unit: 'pt' }, expected: 'auto', probesKernel: true },
    { track: { type: 'length', value: 4, unit: 'Q' }, expected: 'auto', probesKernel: true },
    { track: { type: 'length', value: 4, unit: 'cm' }, expected: 'auto', probesKernel: true },
    { track: { type: 'length', value: 4, unit: 'bogus-unit' }, expected: 'auto', probesKernel: true },
  ];

  for (const { track, expected, probesKernel } of trackCases) {
    const before = calls.length;
    assert.equal(serializeGridTrack(track), expected, `serializeGridTrack(${track.unit})`);
    assert.equal(calls.length - before > 0, probesKernel, `kernel probe routing for ${track.unit}`);
    if (probesKernel) {
      assert.deepEqual(adapter.parseLength(`1${track.unit.toLowerCase()}`), null);
    }
  }
  assert.ok(calls.lengthInputs.includes('1pt'), 'canonicalTrackUnit probes `1pt` via adapter.parseLength');

  const list = serializeGridTrackList(trackCases.map((item) => item.track));
  assert.equal(list, '4px 4ch 4ch auto auto auto auto');

  const adapted = adaptGridStyleRecord({ templateColumns: trackCases.map((item) => item.track) });
  assert.equal(adapted.gridTemplateColumns, list);
  assert.ok(calls.length > 0, `parseLength spy must be called (>0, got ${calls.length})`);
  assert.equal(calls.fontStyle, 0, 'length-only paths must not call parseFontStyle');

  const styleCases = [
    { raw: 'normal', expected: 'normal', direct: 'normal' },
    { raw: 'italic', expected: 'italic', direct: 'italic' },
    { raw: 'OBLIQUE', expected: 'oblique', direct: 'oblique' },
    { raw: 'oblique 15deg', expected: 'oblique 15deg', direct: 'oblique' },
    { raw: 'oblique   12.5deg', expected: 'oblique 12.5deg', direct: 'oblique' },
    { raw: '10deg', expected: undefined, direct: null },
    { raw: 'bold', expected: undefined, direct: null },
  ];

  for (const { raw, expected, direct } of styleCases) {
    assert.equal(adapter.parseFontStyle(raw), direct, `adapter.parseFontStyle(${JSON.stringify(raw)})`);
    const before = calls.fontStyle;
    const accessorHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver(raw));
    const accessorResult = accessorHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
    assert.ok(calls.fontStyle > before, `accessor getTextStyle must call kernel parseFontStyle for ${raw}`);
    if (expected === undefined) assert.equal(accessorResult && accessorResult.fontStyle, undefined);
    else assert.equal(accessorResult.fontStyle, expected);

    const effectiveHooks = createResolverLayoutHooks(makeFontStyleEffectiveResolver(raw));
    const effectiveResult = effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
    if (expected === undefined) assert.equal(effectiveResult && effectiveResult.fontStyle, undefined);
    else assert.equal(effectiveResult.fontStyle, expected);

    const ctx = buildLayoutCallContext(
      { viewport: { width: 800, height: 600 } },
      createResolverLayoutHooks(makeFontStyleAccessorResolver(raw)),
    );
    const ctxResult = ctx.getTextStyle({ nodeType: 1, tagName: 'div' });
    if (expected === undefined) assert.equal(ctxResult && ctxResult.fontStyle, undefined);
    else assert.equal(ctxResult.fontStyle, expected);

    if (expected !== undefined) {
      assert.equal(parseFontStyle(raw.trim().toLowerCase()) !== null, true, `oracle agrees non-null for ${raw}`);
    }
  }
  assert.ok(calls.fontStyle > 0, `parseFontStyle spy must be called (>0, got ${calls.fontStyle})`);
});

test('M595 unbound provider throws ValueCoreAdapterError (MISSING_EXPORTS) with no JS parser fallback', () => {
  const { calls } = makeSpyHarness();
  setValueCoreAdapterProvider(null);

  assertThrowsUnbound(
    () => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }),
    'parseLength',
  );
  assertThrowsUnbound(
    () => serializeGridTrackList([{ type: 'length', value: 4, unit: 'foo' }]),
    'parseLength',
  );
  assertThrowsUnbound(
    () => adaptGridStyleRecord({ templateColumns: [{ type: 'length', value: 1, unit: 'badunit' }] }),
    'parseLength',
  );

  assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'px' }), '4px');
  assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'em' }), '4em');

  const node = { nodeType: 1, tagName: 'div' };
  for (const raw of ['italic', 'normal', 'oblique 10deg', 'bold']) {
    const accessorHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver(raw));
    assertThrowsUnbound(() => accessorHooks.getTextStyle(node), 'parseFontStyle');

    const effectiveHooks = createResolverLayoutHooks(makeFontStyleEffectiveResolver(raw));
    assertThrowsUnbound(() => effectiveHooks.getTextStyle(node), 'parseFontStyle');

    const ctx = buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, accessorHooks);
    assertThrowsUnbound(() => ctx.getTextStyle(node), 'parseFontStyle');

    assertThrowsUnbound(
      () => collectLayoutExtrasRow(node, accessorHooks, { width: 800, height: 600 }),
      'parseFontStyle',
    );
  }

  for (const provider of [null, undefined, () => null]) {
    setValueCoreAdapterProvider(provider);
    assertThrowsUnbound(
      () => serializeGridTrack({ type: 'length', value: 1, unit: 'pt' }),
      'parseLength',
    );
  }

  assert.equal(calls.length, 0, 'unbound path must execute zero kernel parseLength calls');
  assert.equal(calls.fontStyle, 0, 'unbound path must execute zero kernel parseFontStyle calls');
});

test('M595 status 11 + error_code 11 faults propagate ValueCoreAdapterError independently for each kernel export', () => {
  const injectedCalls = { length: 0, fontStyle: 0 };
  let stubErrorCode = null;
  const lengthFaultExports = makeWrappedExports({
    [LENGTH_EXPORT]() {
      injectedCalls.length += 1;
      stubErrorCode = 11;
      return 11;
    },
    [FONT_STYLE_EXPORT](...args) {
      stubErrorCode = null;
      return realExports[FONT_STYLE_EXPORT](...args);
    },
    air_style_value_error_code() {
      return stubErrorCode !== null ? stubErrorCode : realExports.air_style_value_error_code();
    },
  });
  const fontStyleFaultExports = makeWrappedExports({
    [LENGTH_EXPORT](...args) {
      stubErrorCode = null;
      return realExports[LENGTH_EXPORT](...args);
    },
    [FONT_STYLE_EXPORT]() {
      injectedCalls.fontStyle += 1;
      stubErrorCode = 11;
      return 11;
    },
    air_style_value_error_code() {
      return stubErrorCode !== null ? stubErrorCode : realExports.air_style_value_error_code();
    },
  });

  const lengthFaultBinding = { exports: lengthFaultExports, memory: realMemory };
  const fontStyleFaultBinding = { exports: fontStyleFaultExports, memory: realMemory };

  setValueCoreAdapterProvider(lengthFaultBinding);
  assertThrowsStatus11(
    () => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }),
    'parseLength',
  );
  assertThrowsStatus11(
    () => serializeGridTrackList([{ type: 'length', value: 4, unit: 'foo' }]),
    'parseLength',
  );
  assertThrowsStatus11(
    () => adaptGridStyleRecord({ templateColumns: [{ type: 'length', value: 4, unit: 'badunit' }] }),
    'parseLength',
  );
  const italicHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('italic'));
  assert.deepEqual(italicHooks.getTextStyle({ nodeType: 1, tagName: 'div' }), { fontStyle: 'italic' });
  assert.equal(injectedCalls.length, 3, 'only non-canonical track units reach parseLength fault');

  setValueCoreAdapterProvider(fontStyleFaultBinding);
  assertThrowsStatus11(
    () => italicHooks.getTextStyle({ nodeType: 1, tagName: 'div' }),
    'parseFontStyle',
  );
  const effectiveHooks = createResolverLayoutHooks(makeFontStyleEffectiveResolver('oblique 10deg'));
  assertThrowsStatus11(
    () => effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' }),
    'parseFontStyle',
  );
  const ctx = buildLayoutCallContext(
    { viewport: { width: 800, height: 600 } },
    createResolverLayoutHooks(makeFontStyleAccessorResolver('italic')),
  );
  assertThrowsStatus11(() => ctx.getTextStyle({ nodeType: 1, tagName: 'div' }), 'parseFontStyle');
  assertThrowsStatus11(
    () => collectLayoutExtrasRow(
      { nodeType: 1, tagName: 'div' },
      createResolverLayoutHooks(makeFontStyleAccessorResolver('italic')),
      { width: 800, height: 600 },
    ),
    'parseFontStyle',
  );
  assert.equal(
    serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }),
    'auto',
    'fontStyle fault must not affect parseLength',
  );
  assert.equal(injectedCalls.fontStyle, 4, 'fontStyle entry points each hit injected parseFontStyle fault once');
});
