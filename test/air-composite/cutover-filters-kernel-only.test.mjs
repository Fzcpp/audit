// Kernel-only cutover of filter-list parsing in src/air-composite/filters.mjs.
//
// Loads the committed unified core `crates/audit-core/dist-v5/audit_core.wasm`,
// wraps its filter-list parse export (`air_style_value_parse_filter` — the ABI
// export behind `adapter.parseFilterList`; also exposes the descriptive alias
// `air_style_value_parse_filter_list` on the spy exports object) BEFORE calling
// `createValueCoreAdapter`, and binds via `setValueCoreAdapterProvider`.
//
// Verifies:
//  1. All exported filter parse surfaces in filters.mjs (`parseCssFilter`,
//     `parseCssFilterChain`, plus string-parsing consumers `buildFilterState`,
//     `buildFilterMatrix`, `isIdentityFilterDescriptor`, `isIdentityFilterPlan`)
//     invoke the kernel spy (>0 calls) and produce adapter-consistent filter
//     structures across blur/brightness/contrast/drop-shadow/grayscale/
//     hue-rotate/invert/opacity/saturate/sepia, multi-function chains, currentColor
//     / lengthCtx options, `none`/`''`, and invalid CSS strings (non-strict null
//     per-token diagnosis vs `strict: true` typed INVALID_VALUE / STATUS_EMPTY).
//  2. Unbound adapter (provider `null` or `() => null`) throws typed
//     `ValueCoreAdapterError` (never a JS oracle result, 0 kernel calls, and
//     filters.mjs has zero `values.mjs` imports / `node:` imports, LF endings).
//  3. Status 11 (`OUT_OF_BOUNDS`, with `air_style_value_error_code() === 11`)
//     fault injection throws `ValueCoreAdapterError` out of every parse surface
//     — both on the initial full-chain parse and on the per-token diagnostic
//     recovery branch — and is never swallowed into `'none'`, an empty filter
//     list, `supported: false` warnings, or an identity matrix.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as filters from '../../src/air-composite/filters.mjs';
import {
  buildFilterMatrix,
  buildFilterState,
  isIdentityFilterDescriptor,
  isIdentityFilterPlan,
  parseCssFilter,
  parseCssFilterChain,
} from '../../src/air-composite/filters.mjs';
import { parseFilterList as oracleParseFilterList } from '../../src/air-style/values.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const wasmBytes = readFileSync(WASM_URL);
const realExports = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(wasmBytes)), {}).exports;
const realMemory = realExports.memory;

const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const EPS = 1e-5;
const FILTER_EXPORT = 'air_style_value_parse_filter';
const FILTER_EXPORT_ALIAS = 'air_style_value_parse_filter_list';

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function wrapExports(hooks = {}) {
  let lastStatus = 0;
  const wrapped = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const value = realExports[key];
    if (typeof value !== 'function') {
      wrapped[key] = value;
      continue;
    }
    if (key === 'air_style_value_error_code') {
      wrapped[key] = (...args) => {
        if (hooks.errorCode) return hooks.errorCode(lastStatus, ...args);
        if (hooks.parseFilter) return lastStatus;
        return value.apply(realExports, args);
      };
      continue;
    }
    wrapped[key] = (...args) => {
      if (key === FILTER_EXPORT && hooks.parseFilter) {
        const status = hooks.parseFilter(value, args);
        lastStatus = typeof status === 'number' ? status >>> 0 : 0;
        return status;
      }
      const result = value.apply(realExports, args);
      if (key.startsWith('air_style_value_parse_')) {
        lastStatus = typeof result === 'number' ? result >>> 0 : 0;
      }
      return result;
    };
  }
  wrapped[FILTER_EXPORT_ALIAS] = wrapped[FILTER_EXPORT];
  return wrapped;
}

function makeCountingAdapter() {
  const counts = { air_style_value_parse_filter: 0, air_style_value_parse_filter_list: 0 };
  const exportsObj = wrapExports({
    parseFilter: (fn, args) => {
      counts.air_style_value_parse_filter += 1;
      counts.air_style_value_parse_filter_list += 1;
      return fn(...args);
    },
  });
  const adapter = createValueCoreAdapter({ exports: exportsObj, memory: realMemory });
  return { adapter, counts, exportsObj };
}

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function approxEqual(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(
    Math.abs(actual - expected) <= EPS * Math.max(1, Math.abs(expected)),
    `${label}: expected ${expected} ± ${EPS}, got ${actual}`,
  );
}

function assertDeepClose(actual, expected, label) {
  if (typeof expected === 'number') {
    approxEqual(actual, expected, label);
    return;
  }
  if (expected === null || typeof expected !== 'object') {
    assert.equal(actual, expected, `${label}: primitive mismatch`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${label}: array expected`);
    assert.equal(actual.length, expected.length, `${label}: length mismatch`);
    for (let i = 0; i < expected.length; i += 1) {
      assertDeepClose(actual[i], expected[i], `${label}[${i}]`);
    }
    return;
  }
  assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual), `${label}: object expected`);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${label}: key set mismatch`);
  for (const key of Object.keys(expected)) {
    assertDeepClose(actual[key], expected[key], `${label}.${key}`);
  }
}

function canonicalAdapterOptions(options) {
  const out = { strict: false };
  if (options && options.currentColor !== undefined) out.currentColor = options.currentColor;
  if (options && options.lengthCtx !== undefined && options.lengthCtx !== null) out.lengthCtx = options.lengthCtx;
  return out;
}

function expectedFunctionEntries(steps) {
  const out = [];
  for (const step of steps) {
    if (step.type === 'url') out.push({ name: 'url', value: step.url });
    else if (step.type === 'drop-shadow') {
      out.push({
        name: 'drop-shadow',
        value: {
          type: 'drop-shadow',
          offsetX: step.offsetX,
          offsetY: step.offsetY,
          blur: step.blur,
          color: { ...step.color },
        },
      });
    } else out.push({ name: step.type, value: step.value });
  }
  return out;
}

function assertParseMatchesAdapter(adapter, css, options = {}) {
  const adapterOpts = canonicalAdapterOptions(options);
  const kernelSteps = adapter.parseFilterList(css, adapterOpts);
  const pc = parseCssFilter(css, options);
  const chainAlias = parseCssFilterChain(css, options);
  assertDeepClose(chainAlias, pc, `parseCssFilterChain(${JSON.stringify(css)}) alias`);
  for (const entry of pc.functions) {
    assert.equal(typeof entry.raw, 'string', `function entry raw string for ${JSON.stringify(css)}`);
  }

  if (Array.isArray(kernelSteps)) {
    assertDeepClose(
      pc.functions.map((fn) => ({ name: fn.name, value: fn.value })),
      expectedFunctionEntries(kernelSteps),
      `functions match adapter steps for ${JSON.stringify(css)}`,
    );
    let expectedBlur = 0;
    let expectedHue = 0;
    let expectedBrightness = 1;
    for (const step of kernelSteps) {
      if (step.type === 'blur') expectedBlur += step.value;
      if (step.type === 'hue-rotate') expectedHue += step.value;
      if (step.type === 'brightness') expectedBrightness *= step.value;
    }
    approxEqual(pc.blurPx, expectedBlur, `blurPx for ${JSON.stringify(css)}`);
    approxEqual(pc.hueRotateDeg, expectedHue, `hueRotateDeg for ${JSON.stringify(css)}`);
    if (css.trim() === '' || css.trim().toLowerCase() === 'none') {
      assert.equal(pc.hueRotate, undefined, 'empty/none keeps base empty-parse record without hueRotate alias');
    } else {
      approxEqual(pc.hueRotate, expectedHue, `hueRotate alias for ${JSON.stringify(css)}`);
    }
    approxEqual(pc.brightness, expectedBrightness, `brightness for ${JSON.stringify(css)}`);
    if (kernelSteps.some((step) => step.type === 'url')) {
      assert.equal(pc.supported, false, 'url() is unsupported for rendering');
      assert.ok(pc.unsupported.includes('url'));
    } else {
      assert.equal(pc.supported, true, `valid chain supported: ${JSON.stringify(css)}`);
      assert.deepEqual(pc.unsupported, []);
    }
  } else {
    assert.equal(kernelSteps, null, 'non-array adapter result is null');
    if (css.trim() === '') {
      assert.equal(pc.supported, true, 'empty string stays supported empty filter result in module semantics');
      assert.deepEqual(pc.functions, []);
      return { pc, kernelSteps };
    }
    assert.equal(pc.supported, false, `invalid chain fails closed: ${JSON.stringify(css)}`);
    assert.ok(pc.unsupported.length > 0, `invalid chain records unsupported diagnostics: ${JSON.stringify(css)}`);
    assert.ok(pc.warnings.length > 0, `invalid chain records warnings: ${JSON.stringify(css)}`);
  }
  return { pc, kernelSteps };
}

const COLOR_CASES = [
  { label: 'blur', css: 'blur(4px)' },
  { label: 'brightness', css: 'brightness(1.25)' },
  { label: 'contrast', css: 'contrast(0.75)' },
  { label: 'drop-shadow', css: 'drop-shadow(2px 3px 4px rgba(255, 0, 128, 0.5))' },
  { label: 'grayscale', css: 'grayscale(0.6)' },
  { label: 'hue-rotate', css: 'hue-rotate(45deg)' },
  { label: 'invert', css: 'invert(0.25)' },
  { label: 'opacity', css: 'opacity(0.4)' },
  { label: 'saturate', css: 'saturate(1.8)' },
  { label: 'sepia', css: 'sepia(0.3)' },
  { label: 'multi-function', css: 'brightness(0.8) grayscale(0.5) blur(3px) contrast(1.2) saturate(1.5) drop-shadow(1px 2px 3px red) hue-rotate(30deg) invert(0.1) opacity(0.7) sepia(0.2)' },
  { label: 'percent-amounts', css: 'brightness(80%) saturate(150%) opacity(50%)' },
  { label: 'omitted-args', css: 'blur() grayscale() brightness()' },
  { label: 'none', css: 'none' },
  { label: 'empty', css: '' },
  { label: 'url', css: 'url(#f)' },
];

const INVALID_CASES = [
  'bloom(2)',
  'blur(bad)',
  'blur(2px) bogus(3) contrast(1.2)',
  'blur(-1px) brightness(2)',
  'hue-rotate(90) brightness(1.1)',
  'blur(2px',
  'brightness(0.5) garbage',
];

test('filters.mjs source hygiene and exported surface are kernel-only and intact', async () => {
  const source = readFileSync(new URL('../../src/air-composite/filters.mjs', import.meta.url), 'utf8');
  assert.ok(!source.includes('\r'), 'filters.mjs must use LF line endings');
  assert.ok(!/from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/.test(source), 'filters.mjs must have 0 node: imports');
  assert.ok(!source.includes('air-style/values.mjs'), 'filters.mjs must not import ../air-style/values.mjs');
  assert.ok(!/import\s*\{[^}]*\bparseFilterList\b[^}]*\}\s*from/.test(source), 'filters.mjs must not import JS parseFilterList');

  const groupLayer = await import('../../src/air-composite/group-layer.mjs');
  const filterExec = await import('../../src/air-composite/filter-exec.mjs');
  assert.equal(typeof groupLayer.normalizeGroupFilter, 'function');
  assert.equal(typeof filterExec.isIdentityFilterPlan, 'function');
  assert.ok(Object.keys(filterExec).length > 0);

  for (const name of [
    'parseCssFilter',
    'parseCssFilterChain',
    'buildFilterState',
    'buildFilterMatrix',
    'filterMatrixFor',
    'composeFilterMatrices',
    'isIdentityColorMatrix',
    'isIdentityFilterDescriptor',
    'isIdentityFilterPlan',
  ]) {
    assert.equal(typeof filters[name], 'function', `export ${name} preserved`);
  }

  assert.equal(typeof realExports[FILTER_EXPORT], 'function', `dist-v5 provides ${FILTER_EXPORT}`);
});

test('parseCssFilter and parseCssFilterChain invoke kernel spy and match adapter structures', () => {
  const { adapter, counts } = makeCountingAdapter();
  withProvider(adapter, () => {
    for (const { label, css } of COLOR_CASES) {
      const before = counts.air_style_value_parse_filter;
      assertParseMatchesAdapter(adapter, css);
      assert.ok(
        counts.air_style_value_parse_filter - before > 0,
        `${label}: kernel spy called (>0) for parseCssFilter/parseCssFilterChain`,
      );
    }

    const currentColor = { r: 0.2, g: 0.4, b: 0.6, a: 0.8 };
    const beforeCurrent = counts.air_style_value_parse_filter;
    const ccParsed = parseCssFilter('drop-shadow(1px 2px 3px currentcolor)', { currentColor });
    assert.equal(ccParsed.supported, true);
    assert.equal(ccParsed.functions.length, 1);
    approxEqual(ccParsed.functions[0].value.color.r, currentColor.r, 'currentColor.r');
    approxEqual(ccParsed.functions[0].value.color.g, currentColor.g, 'currentColor.g');
    approxEqual(ccParsed.functions[0].value.color.b, currentColor.b, 'currentColor.b');
    approxEqual(ccParsed.functions[0].value.color.a, currentColor.a, 'currentColor.a');
    assert.ok(counts.air_style_value_parse_filter > beforeCurrent, 'currentColor parse went through kernel');

    const beforeLen = counts.air_style_value_parse_filter;
    const lenOpts = { lengthCtx: { parentFontSize: 20, rootFontSize: 16, viewport: { width: 800, height: 600 } } };
    assertParseMatchesAdapter(adapter, 'blur(2vw) drop-shadow(1em 0 2px)', lenOpts);
    const vwParsed = parseCssFilter('blur(2vw)', lenOpts);
    approxEqual(vwParsed.blurPx, 16, 'blur(2vw) at 800px viewport');
    assert.ok(counts.air_style_value_parse_filter > beforeLen, 'lengthCtx parse went through kernel');
  });

  // Lazy `{ exports, memory }` binding object (exercises resolveValueCoreAdapter creation path).
  const lazyBinding = { exports: wrapExports(), memory: realMemory };
  withProvider(lazyBinding, () => {
    const out = parseCssFilter('brightness(0.5) blur(2px)');
    assert.equal(out.supported, true);
    approxEqual(out.brightness, 0.5, 'lazy binding brightness');
    approxEqual(out.blurPx, 2, 'lazy binding blurPx');
  });
});

test('invalid CSS preserves module null/per-token semantics and strict option', () => {
  const { adapter, counts } = makeCountingAdapter();
  withProvider(adapter, () => {
    for (const css of INVALID_CASES) {
      const before = counts.air_style_value_parse_filter;
      assert.equal(adapter.parseFilterList(css, { strict: false }), null, `adapter rejects ${JSON.stringify(css)}`);
      assert.equal(oracleParseFilterList(css), null, `oracle rejects ${JSON.stringify(css)}`);
      const pc = parseCssFilter(css);
      assert.equal(pc.supported, false, `parseCssFilter rejects ${JSON.stringify(css)}`);
      assert.ok(pc.unsupported.length > 0, `${css}: unsupported populated`);
      assert.ok(counts.air_style_value_parse_filter - before >= 2, `${css}: kernel called for chain and token recovery`);

      assert.throws(
        () => parseCssFilter(css, { strict: true }),
        (err) => err instanceof ValueCoreAdapterError
          && (err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE || err.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY),
        `strict: true throws typed ValueCoreAdapterError for ${JSON.stringify(css)}`,
      );
    }

    const mixed = parseCssFilter('blur(2px) bogus(3) contrast(1.2)');
    assert.equal(mixed.supported, false);
    assert.ok(mixed.unsupported.includes('bogus'));
    const names = mixed.functions.map((fn) => fn.name);
    assert.deepEqual(names, ['blur', 'contrast'], 'valid siblings kept for diagnostics');

    assert.throws(
      () => parseCssFilter('', { strict: true }),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY
        && err.status === 1,
      'strict: true on empty string throws STATUS_EMPTY',
    );
    assert.equal(parseCssFilter('', { strict: false }).supported, true, 'non-strict empty keeps module empty filter result');
    assert.equal(parseCssFilter('none').supported, true);
  });
});

test('other exported string-parsing surfaces route through kernel and match adapter', () => {
  const { adapter, counts } = makeCountingAdapter();
  withProvider(adapter, () => {
    for (const css of ['blur(4px) brightness(0.8)', 'brightness(2) contrast(0.5) opacity(0.5)', 'grayscale(1)', 'none']) {
      const before = counts.air_style_value_parse_filter;
      const state = buildFilterState(css);
      const pc = parseCssFilter(css);
      assert.ok(counts.air_style_value_parse_filter - before > 0, `buildFilterState(${css}) called kernel`);
      assert.deepEqual(state.functions, pc.functions, `buildFilterState(${css}) functions match parseCssFilter`);
      assert.deepEqual(state.steps.map((s) => s.name), pc.functions.map((f) => f.name).filter((n) => [
        'brightness', 'contrast', 'grayscale', 'sepia', 'saturate', 'hue-rotate', 'invert',
      ].includes(n)));

      const beforeMatrix = counts.air_style_value_parse_filter;
      const matrixDescriptor = buildFilterMatrix(css === 'none' ? 'brightness(1)' : css);
      assert.ok(counts.air_style_value_parse_filter - beforeMatrix > 0, `buildFilterMatrix(${css}) called kernel`);
      assert.ok(Array.isArray(matrixDescriptor.steps));
      assert.ok(matrixDescriptor.composed && Array.isArray(matrixDescriptor.composed.matrix));
    }

    const beforeId = counts.air_style_value_parse_filter;
    assert.equal(isIdentityFilterDescriptor('blur(0px)'), true);
    assert.equal(isIdentityFilterDescriptor('brightness(1)'), true);
    assert.equal(isIdentityFilterDescriptor('blur(2px)'), false);
    assert.ok(counts.air_style_value_parse_filter - beforeId >= 3, 'isIdentityFilterDescriptor string parses hit kernel');

    const beforePlan = counts.air_style_value_parse_filter;
    assert.equal(isIdentityFilterPlan({ filter: 'brightness(1)', supported: true, functions: [] }), true);
    assert.ok(counts.air_style_value_parse_filter > beforePlan, 'isIdentityFilterPlan string filter parse hit kernel');
  });
});

test('unbound value core adapter throws typed ValueCoreAdapterError with 0 kernel calls and no JS fallback', () => {
  const { counts } = makeCountingAdapter();
  for (const unboundProvider of [null, () => null]) {
    withProvider(unboundProvider, () => {
      const current = getValueCoreAdapterProvider();
      assert.ok(current === null || (typeof current === 'function' && current() === null));
      const before = counts.air_style_value_parse_filter;
      const calls = [
        () => parseCssFilter('blur(2px)'),
        () => parseCssFilterChain('brightness(0.8)'),
        () => parseCssFilter('none'),
        () => parseCssFilter(''),
        () => parseCssFilter('bloom(2)'),
        () => buildFilterState('blur(2px)'),
        () => buildFilterState('none'),
        () => buildFilterMatrix('blur(2px)'),
        () => buildFilterMatrix('none'),
        () => isIdentityFilterDescriptor('blur(0px)'),
        () => isIdentityFilterPlan({ filter: 'brightness(1)', supported: true, functions: [] }),
      ];
      for (let i = 0; i < calls.length; i += 1) {
        assert.throws(
          calls[i],
          (err) => err instanceof ValueCoreAdapterError
            && typeof err.code === 'string'
            && err.code.length > 0,
          `call #${i} must throw ValueCoreAdapterError when unbound`,
        );
      }
      assert.equal(counts.air_style_value_parse_filter - before, 0, 'unbound never invokes kernel');
    });
  }
});

function assertOobThrown(fn, label) {
  assert.throws(
    fn,
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.OOB
      && err.status === 11,
    label,
  );
}

test('status 11 fault injection throws ValueCoreAdapterError out of all parse surfaces (never swallowed)', () => {
  const oobExports = wrapExports({
    parseFilter: () => 11,
    errorCode: () => 11,
  });
  const oobAdapter = createValueCoreAdapter({ exports: oobExports, memory: realMemory });

  withProvider(oobAdapter, () => {
    assertOobThrown(() => parseCssFilter('blur(2px)'), 'parseCssFilter blur(2px) status 11');
    assertOobThrown(() => parseCssFilter('blur(2px) bogus(3)'), 'parseCssFilter invalid chain status 11');
    assertOobThrown(() => parseCssFilter('none'), 'parseCssFilter none status 11');
    assertOobThrown(() => parseCssFilter(''), 'parseCssFilter empty status 11');
    assertOobThrown(() => parseCssFilterChain('brightness(1.2)'), 'parseCssFilterChain status 11');
    assertOobThrown(() => buildFilterState('brightness(1.2)'), 'buildFilterState status 11');
    assertOobThrown(() => buildFilterMatrix('brightness(1.2)'), 'buildFilterMatrix status 11');
    assertOobThrown(() => isIdentityFilterDescriptor('blur(2px)'), 'isIdentityFilterDescriptor status 11 (not false)');
    assertOobThrown(() => isIdentityFilterPlan({ filter: 'blur(2px)' }), 'isIdentityFilterPlan status 11 (not false)');
  });

  // Full chain returns status 2 (invalid -> null), then per-token recovery hits status 11.
  let calls = 0;
  const tokenFaultExports = wrapExports({
    parseFilter: () => {
      calls += 1;
      return calls === 1 ? 2 : 11;
    },
  });
  const tokenFaultAdapter = createValueCoreAdapter({ exports: tokenFaultExports, memory: realMemory });
  withProvider(tokenFaultAdapter, () => {
    assertOobThrown(() => parseCssFilter('blur(2px) bogus(3)'), 'per-token status 11 must propagate');
    assert.ok(calls >= 2, `expected full-chain + per-token kernel calls, got ${calls}`);
  });

  // Kernel export throwing a plain Error is wrapped by the adapter as KERNEL_FAILURE and never swallowed.
  const trapExports = wrapExports({
    parseFilter: () => { throw new Error('kernel trap'); },
  });
  const trapAdapter = createValueCoreAdapter({ exports: trapExports, memory: realMemory });
  withProvider(trapAdapter, () => {
    assert.throws(
      () => parseCssFilter('blur(2px)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause instanceof Error
        && err.cause.message === 'kernel trap',
      'kernel trap propagates as typed KERNEL_FAILURE',
    );
    assert.throws(
      () => isIdentityFilterDescriptor('blur(2px)'),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      'isIdentityFilterDescriptor never swallows kernel trap into false',
    );
  });
});

test('provider restored to initial value after tests', () => {
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});
