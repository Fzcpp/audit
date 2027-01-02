import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import * as filters from '../../src/air-composite/filters.mjs';
import {
  applyFilterMatrix,
  buildFilterMatrix,
  buildFilterState,
  filterMatrixFor,
  isIdentityFilterDescriptor,
  isIdentityFilterPlan,
  parseCssFilter,
  parseCssFilterChain,
} from '../../src/air-composite/filters.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/air-composite/filters.mjs';
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

const WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const REAL_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(WASM_BYTES)), {}).exports;
const REAL_MEMORY = REAL_EXPORTS.memory;

const EXPECTED_ARITY = {
  applyFilterMatrix: 4,
  buildFilterMatrix: 2,
  buildFilterState: 1,
  clamp01: 1,
  composeFilterMatrices: 1,
  filterMatrixFor: 2,
  hasIndependentGroupLayerReason: 1,
  isIdentityColorMatrix: 2,
  isIdentityFilterDescriptor: 1,
  isIdentityFilterPlan: 1,
  multiplyColorMatrices: 2,
  omittedFilterDefault: 1,
  parseCssFilter: 1,
  parseCssFilterChain: 1,
};

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature present: ${signature}`);
  const parenOpen = source.indexOf('(', start);
  let parenDepth = 0;
  let parenClose = -1;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    else if (source[i] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { parenClose = i; break; }
    }
  }
  assert.ok(parenClose > parenOpen, `closed parameter list: ${signature}`);
  const open = source.indexOf('{', parenClose);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function: ${signature}`);
}

function makeRealAdapter() {
  return createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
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

test('BASE_SHA integrity, export keys/fn.length parity, LF, and zero swallow catches in filters.mjs', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);
  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const rawCurrent = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');
  assert.equal(rawCurrent.includes('\r'), false, 'filters.mjs must use pure LF line endings');

  const baseExportNames = [...baseSource.matchAll(/^export (?:function|const) (\w+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(filters).sort(), baseExportNames, 'export keys unchanged vs BASE_SHA');
  for (const [name, arity] of Object.entries(EXPECTED_ARITY)) {
    assert.equal(filters[name].length, arity, `${name}.length === ${arity}`);
  }
  for (const m of baseSource.matchAll(/^export function (\w+)\(([^)]*)\)/gm)) {
    const baseArity = m[2].trim() === '' ? 0 : m[2].split(',').filter((p) => !p.includes('=')).length;
    assert.equal(filters[m[1]].length, baseArity, `${m[1]}.length matches BASE_SHA fn.length`);
  }
  assert.equal(Object.keys(EXPECTED_ARITY).length, baseExportNames.filter((k) => typeof filters[k] === 'function').length);

  assert.equal(/from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:/.test(rawCurrent), false, '0 node: imports');
  assert.equal(rawCurrent.includes('air-style/values.mjs'), false, 'no legacy JS values module import');

  const baseIsIdentityDescriptor = extractFunction(baseSource, 'export function isIdentityFilterDescriptor(');
  const baseIsIdentityPlan = extractFunction(baseSource, 'export function isIdentityFilterPlan(');
  assert.ok(baseIsIdentityDescriptor.includes('return false;') && baseIsIdentityDescriptor.includes('catch (error)'));
  assert.ok(baseIsIdentityPlan.includes('catch (error)'));

  for (const sig of [
    'function isNoopFunctionEntry(',
    'export function isIdentityFilterDescriptor(',
    'export function isIdentityFilterPlan(',
  ]) {
    const currentFn = extractFunction(rawCurrent, sig);
    const baseFn = extractFunction(baseSource, sig);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(baseFn), `${sig} slice changed from BASE_SHA`);
    assert.notEqual(sha256Hex(currentFn), sha256Hex(`${currentFn}\n`), `${sig} 1-char mutation changes sha256`);
    assert.equal(currentFn.includes('catch'), false, `${sig} has no catch fallback leg`);
  }

  const canonicalFn = extractFunction(rawCurrent, 'function parseCanonicalFilterList(');
  assert.equal((canonicalFn.match(/catch\s*\(error\)\s*\{/g) || []).length, 2, 'both catches bind error');
  assert.equal((canonicalFn.match(/throw new ValueCoreAdapterError\(/g) || []).length, 3, 'rethrows/wraps typed error');
  assert.equal((canonicalFn.match(/cause: error/g) || []).length, 2, 'typed wrappers carry cause');
  assert.equal(/return\s+(?:null|false|\[\]|\{\})/.test(canonicalFn), false, 'parseCanonicalFilterList returns no fallback');
});

test('non-exceptional CSS grammar null and omitted defaults stay intact when bound', () => {
  const adapter = makeRealAdapter();
  withProvider(adapter, () => {
    const invalid = parseCssFilter('bloom(2)');
    assert.equal(invalid.supported, false, 'kernel null grammar result maps to supported:false');
    assert.ok(invalid.unsupported.includes('bloom'));
    assert.ok(invalid.warnings.length > 0);

    assert.equal(isIdentityFilterDescriptor('url(#f)'), false, 'url() is non-identity grammar result');
    assert.equal(isIdentityFilterPlan({ filter: 'url(#f)', supported: true }), false);
    assert.equal(isIdentityFilterDescriptor('blur(2px)'), false, 'non-zero blur is non-identity');
    assert.equal(isIdentityFilterDescriptor('brightness(1)'), true);
    assert.equal(isIdentityFilterDescriptor('none'), true);

    assert.throws(
      () => parseCssFilter('bloom(2)', { strict: true }),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
      'strict:true grammar rejection uses documented typed error channel',
    );

    assert.deepEqual(filterMatrixFor('grayscale', undefined).matrix, filters.filterMatrixFor('grayscale', 1).matrix);
    assert.equal(filterMatrixFor('brightness', null).matrix[0], 1);
  });
});

test('mutation negative: throwing getters and malformed descriptor amounts throw instead of false fallback', () => {
  const adapter = makeRealAdapter();
  withProvider(adapter, () => {
    const getterBoom = new Error('functions-getter-boom');
    let fallbackReads = 0;
    const hostilePlan = {
      supported: true,
      get functions() { throw getterBoom; },
      get fallback() { fallbackReads += 1; return 'none'; },
    };
    assert.throws(() => isIdentityFilterPlan(hostilePlan), (err) => err === getterBoom);
    assert.equal(fallbackReads, 0, 'fallback property never consulted');

    const descBoom = new Error('steps-getter-boom');
    assert.throws(
      () => isIdentityFilterDescriptor({ get steps() { throw descBoom; } }),
      (err) => err === descBoom,
    );

    const alphaBoom = new Error('alpha-getter-boom');
    assert.throws(
      () => isIdentityFilterPlan({ get alpha() { throw alphaBoom; } }),
      (err) => err === alphaBoom,
    );

    assert.throws(
      () => isIdentityFilterPlan({ steps: [], functions: [{ name: 'opacity', value: 'garbage' }], supported: true }),
      RangeError,
      'isIdentityFilterPlan no longer swallows RangeError into false',
    );
    assert.throws(
      () => isIdentityFilterDescriptor({ steps: [], functions: [{ name: 'opacity', value: 'garbage' }] }),
      RangeError,
      'isIdentityFilterDescriptor no longer swallows RangeError into false',
    );
    assert.throws(
      () => isIdentityFilterPlan({ steps: [], get blurSigma() { throw getterBoom; } }),
      (err) => err === getterBoom,
      'isIdentityFilterPlan never swallows throwing numeric getters',
    );
  });
});

test('mutation negative: throwing provider wraps into ValueCoreAdapterError with cause across all surfaces', () => {
  const providerBoom = new Error('provider-exploded');
  const calls = [
    () => parseCssFilter('blur(2px)'),
    () => parseCssFilterChain('brightness(0.8)'),
    () => buildFilterState('blur(2px)'),
    () => buildFilterMatrix('blur(2px)'),
    () => isIdentityFilterDescriptor('blur(0px)'),
    () => isIdentityFilterPlan({ filter: 'blur(0px)' }),
  ];
  withProvider(() => { throw providerBoom; }, () => {
    for (let i = 0; i < calls.length; i += 1) {
      assert.throws(
        calls[i],
        (err) => err instanceof ValueCoreAdapterError
          && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
          && err.cause === providerBoom,
        `surface #${i} must throw ValueCoreAdapterError with cause (never false/identity fallback)`,
      );
    }
  });
});

test('mutation negative: adapter/kernel throws wrap with cause and never return none/false', () => {
  const adapterBoom = new Error('kernel-export-threw');
  const throwingBinding = {
    exports: {
      ...REAL_EXPORTS,
      memory: REAL_MEMORY,
      air_style_value_parse_filter: () => { throw adapterBoom; },
    },
    memory: REAL_MEMORY,
  };

  withProvider(throwingBinding, () => {
    const surfaces = [
      () => parseCssFilter('blur(2px)'),
      () => parseCssFilter('none'),
      () => parseCssFilter(''),
      () => buildFilterState('blur(2px)'),
      () => buildFilterMatrix('blur(2px)'),
      () => isIdentityFilterDescriptor('blur(2px)'),
      () => isIdentityFilterPlan({ filter: 'blur(2px)' }),
    ];
    for (let i = 0; i < surfaces.length; i += 1) {
      assert.throws(
        surfaces[i],
        (err) => err instanceof ValueCoreAdapterError
          && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
          && err.cause === adapterBoom,
        `adapter throw surface #${i} typed KERNEL_FAILURE with cause`,
      );
    }
  });

  const tokenBoom = new Error('per-token-kernel-fault');
  let calls = 0;
  const tokenBinding = {
    exports: {
      ...REAL_EXPORTS,
      memory: REAL_MEMORY,
      air_style_value_parse_filter: (...args) => {
        calls += 1;
        if (calls === 1) return 2;
        throw tokenBoom;
      },
    },
    memory: REAL_MEMORY,
  };
  withProvider(tokenBinding, () => {
    assert.throws(
      () => isIdentityFilterDescriptor('blur(2px) bogus(3)'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === tokenBoom,
      'per-token recovery fault never swallowed into false',
    );
    assert.throws(
      () => isIdentityFilterPlan({ filter: 'blur(2px) bogus(3)' }),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === tokenBoom,
      'isIdentityFilterPlan per-token fault never swallowed into false',
    );
    assert.ok(calls >= 3, `expected >=3 kernel calls across both chains, got ${calls}`);
  });
});

test('happy path on bound adapter and unbound adapter both honor fail-closed contract', () => {
  withProvider(null, () => {
    for (const fn of [
      () => parseCssFilter('blur(2px)'),
      () => isIdentityFilterDescriptor('blur(0px)'),
      () => isIdentityFilterPlan({ filter: 'blur(0px)' }),
    ]) {
      assert.throws(fn, (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    }
  });

  withProvider(makeRealAdapter(), () => {
    assert.equal(isIdentityFilterDescriptor('brightness(1) contrast(1)'), true);
    assert.equal(isIdentityFilterPlan({ filter: 'brightness(1)', supported: true, functions: [] }), true);
    const state = buildFilterState('brightness(1.5) opacity(0.5)');
    assert.equal(state.steps.length, 1);
    assert.equal(state.alpha, 0.5);
    const applied = applyFilterMatrix(state, [0.4, 0.4, 0.4, 1]);
    for (const ch of applied.slice(0, 3)) assert.ok(Math.abs(ch - 0.3) < 1e-12);
    assert.equal(applied[3], 0.5);
  });
});
