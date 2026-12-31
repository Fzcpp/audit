import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  adaptGridStyleRecord,
  buildLayoutCallContext,
  collectLayoutExtrasRow,
  createResolverLayoutHooks,
  serializeGridTrack,
  serializeGridTrackList,
} from '../../src/air-assembly/layout-options.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
const LENGTH_EXPORT = 'air_style_value_parse_length';
const FONT_STYLE_EXPORT = 'air_style_value_parse_font_style';

const wasmBytes = fs.readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(wasmBytes);
const realExports = new WebAssembly.Instance(wasmModule, {}).exports;
const realMemory = realExports.memory;

const EPS = 1e-5;

const LENGTH_TRACK_CASES = [
  { unit: 'px', expected: '4px', kernelProbe: false },
  { unit: 'PT', expected: 'auto', kernelProbe: true },
  { unit: 'pt', expected: 'auto', kernelProbe: true },
  { unit: 'ch', expected: '4ch', kernelProbe: false },
  { unit: 'CH', expected: '4ch', kernelProbe: false },
  { unit: 'rem', expected: '4rem', kernelProbe: false },
  { unit: 'Q', expected: 'auto', kernelProbe: true },
  { unit: 'cm', expected: 'auto', kernelProbe: true },
  { unit: 'mm', expected: 'auto', kernelProbe: true },
  { unit: 'in', expected: 'auto', kernelProbe: true },
  { unit: 'pc', expected: 'auto', kernelProbe: true },
  { unit: 'lh', expected: 'auto', kernelProbe: true },
  { unit: 'vmin', expected: 'auto', kernelProbe: true },
  { unit: 's', expected: 'auto', kernelProbe: true },
  { unit: 'fr', expected: 'auto', kernelProbe: true },
  { unit: '', expected: 'auto', kernelProbe: true },
  { unit: 'bogus-unit', expected: 'auto', kernelProbe: true },
  { unit: 'CALC', expected: 'auto', kernelProbe: true },
  { unit: 'calc', expected: 'auto', kernelProbe: false },
  { unit: 'var', expected: 'auto', kernelProbe: true },
];

// CSS length spec expectations: bare units without a number, unsupported units
// (pt/auto/none/calc) and surrounding whitespace reject to null; uppercase unit
// letters normalize to lowercase; unitless zero is `0px`.
const EXTRA_LENGTH_PROBES = [
  { text: 'pt', expected: null },
  { text: '1px', expected: { value: 1, unit: 'px' } },
  { text: '1PT', expected: null },
  { text: '1ch', expected: { value: 1, unit: 'ch' } },
  { text: '1em', expected: { value: 1, unit: 'em' } },
  { text: '1rem', expected: { value: 1, unit: 'rem' } },
  { text: '1%', expected: { value: 1, unit: '%' } },
  { text: '1vw', expected: { value: 1, unit: 'vw' } },
  { text: '1vh', expected: { value: 1, unit: 'vh' } },
  { text: '1auto', expected: null },
  { text: '1none', expected: null },
  { text: '1calc', expected: null },
  { text: '0', expected: { value: 0, unit: 'px' } },
  { text: '10PX', expected: { value: 10, unit: 'px' } },
  { text: '10pt', expected: null },
  { text: 'px ', expected: null },
  { text: ' px', expected: null },
];

const FONT_STYLE_STRINGS = [
  'normal',
  'italic',
  'oblique',
  'NORMAL',
  'Italic',
  'OBLIQUE',
  'oblique 10deg',
  'oblique -15deg',
  'oblique 0.25turn',
  'oblique 100grad',
  'oblique 0.5rad',
  'oblique   12.5deg',
  'oblique\t20DEG',
  'oblique 10',
  'oblique 1e5deg',
  'oblique foo',
  'oblique 10deg extra',
  'italic 10deg',
  'normal 10deg',
  '10deg',
  '45deg',
  'bold',
  'inherit',
  'initial',
  'unset',
  'revert',
  'var(--style)',
  'calc(1deg + 2deg)',
  '',
  '   ',
  'font-style: italic',
  'oblique -0.25turn',
  'oblique 1e-2rad',
  'oblique 1.5grad',
  'oblique +8deg',
  'oblique .25turn',
  'ObLiQuE 33deg',
  'italic!important',
  'normal  !important',
  'oblique!important 10deg',
  'inherit !important',
];

// Expected reported `fontStyle` values (CSS Fonts 4 grammar): `normal`/`italic`,
// `oblique` optionally followed by an angle (deg/grad/rad/turn, no exponent),
// `!important` stripped; everything else (bare angles, CSS-wide keywords,
// var()/calc(), extra tokens) is omitted as undefined.
const FONT_STYLE_EXPECTED = new Map([
  ['normal', 'normal'],
  ['italic', 'italic'],
  ['oblique', 'oblique'],
  ['NORMAL', 'normal'],
  ['Italic', 'italic'],
  ['OBLIQUE', 'oblique'],
  ['oblique 10deg', 'oblique 10deg'],
  ['oblique -15deg', 'oblique -15deg'],
  ['oblique 0.25turn', 'oblique 0.25turn'],
  ['oblique 100grad', 'oblique 100grad'],
  ['oblique 0.5rad', 'oblique 0.5rad'],
  ['oblique   12.5deg', 'oblique 12.5deg'],
  ['oblique\t20DEG', 'oblique 20deg'],
  ['oblique 10', undefined],
  ['oblique 1e5deg', undefined],
  ['oblique foo', undefined],
  ['oblique 10deg extra', undefined],
  ['italic 10deg', undefined],
  ['normal 10deg', undefined],
  ['10deg', undefined],
  ['45deg', undefined],
  ['bold', undefined],
  ['inherit', undefined],
  ['initial', undefined],
  ['unset', undefined],
  ['revert', undefined],
  ['var(--style)', undefined],
  ['calc(1deg + 2deg)', undefined],
  ['', undefined],
  ['   ', undefined],
  ['font-style: italic', undefined],
  ['oblique -0.25turn', 'oblique -0.25turn'],
  ['oblique 1e-2rad', undefined],
  ['oblique 1.5grad', 'oblique 1.5grad'],
  ['oblique +8deg', 'oblique +8deg'],
  ['oblique .25turn', 'oblique .25turn'],
  ['ObLiQuE 33deg', 'oblique 33deg'],
  ['italic!important', 'italic'],
  ['normal  !important', 'normal'],
  ['oblique!important 10deg', undefined],
  ['inherit !important', undefined],
]);

const initialProvider = getValueCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(initialProvider);
});

function makeWrappedExports(overrides = {}) {
  const out = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    out[key] = (...args) => realExports[key](...args);
  }
  return Object.assign(out, overrides);
}

function makeSpyHarness() {
  const calls = { length: 0, fontStyle: 0, probedUnits: [] };
  const exportsObj = makeWrappedExports({
    [LENGTH_EXPORT](ptr, len) {
      calls.length += 1;
      const bytes = new Uint8Array(realMemory.buffer, ptr, len);
      calls.probedUnits.push(Buffer.from(bytes).toString('utf8'));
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
  const entry = { effective: new Map([['font-style', value]]) };
  return {
    resolveNode() {},
    _lookupSideEntry() {
      return entry;
    },
  };
}

function assertThrowsStatus11(run) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.code, VALUE_CORE_ADAPTER_ERROR.OOB);
    assert.equal(error.status, 11);
    return true;
  });
}

test('M552 layout-options binds to committed unified dist-v5 with parseLength and parseFontStyle exports', () => {
  assert.equal(typeof realExports.air_style_value_abi_version, 'function');
  assert.equal(typeof realExports[LENGTH_EXPORT], 'function');
  assert.equal(typeof realExports[FONT_STYLE_EXPORT], 'function');
  assert.equal(typeof realExports.memory, 'object');
  assert.ok(realExports.air_style_value_abi_version() >= 1);

  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  assert.deepEqual(adapter.parseLength('12px'), { value: 12, unit: 'px' });
  assert.equal(adapter.parseFontStyle('italic'), 'italic');
  assert.equal(adapter.parseFontStyle('oblique 15deg'), 'oblique');
});

test('M552 canonicalTrackUnit routes non-table parseLength probes through bound kernel and fails closed when unbound', () => {
  const { calls, binding } = makeSpyHarness();
  assert.ok(LENGTH_TRACK_CASES.filter((c) => c.kernelProbe).length >= 10);

  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    for (const item of LENGTH_TRACK_CASES) {
      if (item.kernelProbe) {
        assert.throws(
          () => serializeGridTrack({ type: 'length', value: 4, unit: item.unit }),
          (error) => error instanceof ValueCoreAdapterError
            && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
            && error.reason === 'value-core-adapter-unbound',
          `unbound non-table unit ${JSON.stringify(item.unit)} must fail closed`,
        );
      } else {
        assert.equal(
          serializeGridTrack({ type: 'length', value: 4, unit: item.unit }),
          item.expected,
          `canonical fast-path unit ${JSON.stringify(item.unit)}`,
        );
      }
    }
    assert.equal(calls.length, 0, 'unbound must execute zero kernel parseLength calls');

    setValueCoreAdapterProvider(binding);
    const list = [];
    for (const item of LENGTH_TRACK_CASES) {
      assert.equal(
        serializeGridTrack({ type: 'length', value: 4, unit: item.unit }),
        item.expected,
        `bound unit ${JSON.stringify(item.unit)}`,
      );
      list.push({ type: 'length', value: 4, unit: item.unit });
    }
    assert.ok(calls.length > 0, `bound must call kernel parseLength, got ${calls.length}`);

    const probedBefore = calls.length;
    serializeGridTrackList(list);
    assert.ok(calls.length - probedBefore >= LENGTH_TRACK_CASES.filter((c) => c.kernelProbe).length);

    const adapted = adaptGridStyleRecord({
      templateColumns: list,
      autoRows: [{ type: 'length', value: 2, unit: 'ch' }],
    });
    assert.ok(typeof adapted.gridTemplateColumns === 'string');
    assert.ok(!adapted.gridTemplateColumns.includes('pt'), adapted.gridTemplateColumns);
    assert.equal(calls.fontStyle, 0, 'length path must not call font-style kernel');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M552 adapter parseLength probes match the CSS length contract on valid and invalid length strings', () => {
  const { adapter } = makeSpyHarness();
  for (const { text, expected } of EXTRA_LENGTH_PROBES) {
    const actual = adapter.parseLength(text);
    if (expected === null) {
      assert.equal(actual, null, `invalid length rejected for ${JSON.stringify(text)}`);
    } else {
      assert.ok(actual !== null, `kernel non-null for ${JSON.stringify(text)}`);
      assert.ok(Math.abs(actual.value - expected.value) <= EPS, `value for ${text}: ${actual.value} vs ${expected.value}`);
      assert.equal(actual.unit, expected.unit, `unit for ${text}`);
    }
  }
});

function reachesParseFontStyle(text) {
  const keyword = text.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
  if (keyword === '') return false;
  if (['initial', 'inherit', 'unset', 'revert', 'revert-layer', 'auto'].includes(keyword)) return false;
  return !keyword.startsWith('var(') && !keyword.startsWith('calc(');
}

test('M552 parseFontStyle validation through getTextStyle hooks uses kernel and fails closed when unbound', () => {
  assert.ok(FONT_STYLE_STRINGS.length >= 30);
  assert.ok(FONT_STYLE_STRINGS.filter(reachesParseFontStyle).length >= 25);
  assert.equal(FONT_STYLE_EXPECTED.size, FONT_STYLE_STRINGS.length);
  for (const text of FONT_STYLE_STRINGS) {
    assert.ok(FONT_STYLE_EXPECTED.has(text), `expected table covers ${JSON.stringify(text)}`);
  }
  const { calls, binding } = makeSpyHarness();
  const prior = getValueCoreAdapterProvider();
  const assertUnboundMissing = (fn) => assert.throws(fn, (error) => (
    error instanceof ValueCoreAdapterError
    && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
    && error.reason === 'value-core-adapter-unbound'
  ));
  try {
    for (const text of FONT_STYLE_STRINGS) {
      const accessorHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver(text));
      const effectiveHooks = createResolverLayoutHooks(makeFontStyleEffectiveResolver(text));

      setValueCoreAdapterProvider(null);
      const beforeFs = calls.fontStyle;
      if (reachesParseFontStyle(text)) {
        assertUnboundMissing(() => accessorHooks.getTextStyle({ nodeType: 1, tagName: 'div' }));
        assertUnboundMissing(() => effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' }));
      } else {
        const unboundAccessor = accessorHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
        const unboundEffective = effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
        assert.equal(unboundAccessor && unboundAccessor.fontStyle, undefined);
        assert.equal(unboundEffective && unboundEffective.fontStyle, undefined);
      }
      assert.equal(calls.fontStyle - beforeFs, 0, `unbound path must make 0 kernel calls for ${JSON.stringify(text)}`);

      setValueCoreAdapterProvider(binding);
      const boundBeforeFs = calls.fontStyle;
      const boundAccessor = accessorHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
      const accessorKernelCalls = calls.fontStyle - boundBeforeFs;
      const boundEffectiveBefore = calls.fontStyle;
      const boundEffective = effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' });
      const effectiveKernelCalls = calls.fontStyle - boundEffectiveBefore;
      if (reachesParseFontStyle(text)) {
        assert.ok(accessorKernelCalls > 0, `bound getTextStyle (accessor) must invoke kernel for ${JSON.stringify(text)}`);
        assert.ok(effectiveKernelCalls > 0, `bound getTextStyle (effective) must invoke kernel for ${JSON.stringify(text)}`);
      }
      assert.equal(boundAccessor && boundAccessor.fontStyle, boundEffective && boundEffective.fontStyle, `accessor/effective agreement for ${JSON.stringify(text)}`);
      const expectedValue = FONT_STYLE_EXPECTED.get(text);
      const reported = boundAccessor && boundAccessor.fontStyle;
      if (expectedValue === undefined) assert.equal(reported, undefined, `expected omitted for ${JSON.stringify(text)}`);
      else assert.equal(reported, expectedValue, `expected ${expectedValue} for ${JSON.stringify(text)}`);
    }

    setValueCoreAdapterProvider(null);
    const afterUnbind = calls.fontStyle;
    const hooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('italic'));
    assertUnboundMissing(() => hooks.getTextStyle({ nodeType: 1, tagName: 'div' }));
    assert.equal(calls.fontStyle, afterUnbind, 'kernel spy count stays flat once unbound');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M552 buildLayoutCallContext getTextStyle and collectLayoutExtrasRow exercise kernel parseFontStyle', () => {
  const { calls, adapter } = makeSpyHarness();
  const prior = getValueCoreAdapterProvider();
  try {
    const hooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('oblique 12deg'));
    const node = { nodeType: 1, tagName: 'div' };

    setValueCoreAdapterProvider(null);
    const ctxUnbound = buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, hooks);
    assert.throws(() => ctxUnbound.getTextStyle(node), (error) => (
      error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
    ));
    assert.throws(() => collectLayoutExtrasRow(node, hooks, { width: 800, height: 600 }), (error) => (
      error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
    ));
    assert.equal(calls.fontStyle, 0);

    setValueCoreAdapterProvider(adapter);
    const beforeBound = calls.fontStyle;
    const ctxBound = buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, hooks);
    const bound = ctxBound.getTextStyle(node);
    assert.ok(calls.fontStyle > beforeBound, 'bound context getTextStyle must reach kernel');

    const beforeExtras = calls.fontStyle;
    const rowBound = collectLayoutExtrasRow(node, hooks, { width: 800, height: 600 });
    assert.ok(calls.fontStyle > beforeExtras, 'bound collectLayoutExtrasRow must reach kernel via getTextStyle');

    assert.deepEqual(bound, { fontStyle: 'oblique 12deg' });
    assert.ok(rowBound !== null && typeof rowBound === 'object');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M552 status 11 kernel faults raise ValueCoreAdapterError instead of silently passing or failing validation', () => {
  let errorCodeSlot = 11;
  const faultExports = makeWrappedExports({
    [LENGTH_EXPORT]() {
      errorCodeSlot = 11;
      return 11;
    },
    [FONT_STYLE_EXPORT]() {
      errorCodeSlot = 11;
      return 11;
    },
    air_style_value_error_code() {
      return errorCodeSlot;
    },
  });
  const faultBinding = { exports: faultExports, memory: realMemory };
  const adapter = createValueCoreAdapter(faultBinding);
  const prior = getValueCoreAdapterProvider();

  try {
    for (const provider of [faultBinding, adapter, () => faultBinding, () => adapter]) {
      setValueCoreAdapterProvider(provider);

      assertThrowsStatus11(() => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }));
      assertThrowsStatus11(() => serializeGridTrackList([{ type: 'length', value: 4, unit: 'foo' }]));
      assertThrowsStatus11(() => adaptGridStyleRecord({
        templateColumns: [{ type: 'length', value: 4, unit: 'badunit' }],
      }));

      const accessorHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('italic'));
      assertThrowsStatus11(() => accessorHooks.getTextStyle({ nodeType: 1, tagName: 'div' }));

      const effectiveHooks = createResolverLayoutHooks(makeFontStyleEffectiveResolver('oblique 10deg'));
      assertThrowsStatus11(() => effectiveHooks.getTextStyle({ nodeType: 1, tagName: 'div' }));

      const ctx = buildLayoutCallContext({ viewport: { width: 800, height: 600 } }, accessorHooks);
      assertThrowsStatus11(() => ctx.getTextStyle({ nodeType: 1, tagName: 'div' }));

      assertThrowsStatus11(() => collectLayoutExtrasRow(
        { nodeType: 1, tagName: 'div' },
        accessorHooks,
        { width: 800, height: 600 },
      ));
    }

    setValueCoreAdapterProvider(null);
    assert.throws(() => serializeGridTrack({ type: 'length', value: 4, unit: 'pt' }), (error) => (
      error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
    ));
    const unboundHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('italic'));
    assert.throws(() => unboundHooks.getTextStyle({ nodeType: 1, tagName: 'div' }), (error) => (
      error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS
    ));
    assert.equal(serializeGridTrack({ type: 'length', value: 4, unit: 'px' }), '4px');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('M552 mixed fault on only one kernel export does not affect the other and never falls back to JS', () => {
  let lengthFault = true;
  let fontStyleFault = false;
  let stubError = null;
  const exportsObj = makeWrappedExports({
    [LENGTH_EXPORT](ptr, len) {
      if (lengthFault) {
        stubError = 11;
        return 11;
      }
      stubError = null;
      return realExports[LENGTH_EXPORT](ptr, len);
    },
    [FONT_STYLE_EXPORT](ptr, len) {
      if (fontStyleFault) {
        stubError = 11;
        return 11;
      }
      stubError = null;
      return realExports[FONT_STYLE_EXPORT](ptr, len);
    },
    air_style_value_error_code() {
      return stubError !== null ? stubError : realExports.air_style_value_error_code();
    },
  });
  const binding = { exports: exportsObj, memory: realMemory };
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(binding);

    assertThrowsStatus11(() => serializeGridTrack({ type: 'length', value: 1, unit: 'pt' }));
    // Canonical fast-path units do not call parseLength at all, matching unbound behavior.
    assert.equal(serializeGridTrack({ type: 'length', value: 1, unit: 'px' }), '1px');

    const italicHooks = createResolverLayoutHooks(makeFontStyleAccessorResolver('italic'));
    assert.deepEqual(italicHooks.getTextStyle({ nodeType: 1, tagName: 'div' }), { fontStyle: 'italic' });

    lengthFault = false;
    fontStyleFault = true;
    assert.equal(serializeGridTrack({ type: 'length', value: 1, unit: 'pt' }), 'auto');
    assertThrowsStatus11(() => italicHooks.getTextStyle({ nodeType: 1, tagName: 'div' }));
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});
