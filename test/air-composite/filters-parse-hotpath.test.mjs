// M637 (HOT05): hotpath regression tests for the bounded token-split memo in
// src/air-composite/filters.mjs. Pure Node, no browser.
//
// Covers:
//  1. Functional equivalence across repeated parses and fresh result objects.
//  2. Caller mutation of returned results never poisons later parses.
//  3. The bounded memo (> FILTER_TOKEN_CACHE_LIMIT distinct strings) still
//     returns identical results after eviction.
//  4. The memo never bypasses kernel fail-closed: a token-cached string parsed
//     while the value-core adapter is unbound still throws.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseCssFilter,
  parseCssFilterChain,
} from '../../src/air-composite/filters.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const VALID_CHAINS = [
  'brightness(1.1) contrast(0.9) blur(2px)',
  'drop-shadow(1px 2px 3px rgba(0, 0, 0, 0.5)) saturate(1.2)',
  'grayscale(50%) hue-rotate(90deg) invert(0.25)',
  'none',
  'opacity(0.5) brightness(0.8)',
];

test('repeated parses are deep-equal and return independent result objects', () => {
  for (const css of VALID_CHAINS) {
    const a = parseCssFilter(css);
    const b = parseCssFilter(css);
    assert.deepEqual(b, a, `${css}: repeated parse deep-equal`);
    assert.notEqual(a, b, `${css}: fresh result object`);
    assert.notEqual(a.functions, b.functions, `${css}: fresh functions array`);
    assert.notEqual(a.unsupported, b.unsupported, `${css}: fresh unsupported array`);
    assert.notEqual(a.warnings, b.warnings, `${css}: fresh warnings array`);
    assert.deepEqual(parseCssFilterChain(css), a, `${css}: chain alias equivalent`);
  }
});

test('mutating a returned result does not poison later parses', () => {
  for (const css of VALID_CHAINS) {
    const baseline = parseCssFilter(css);
    const snapshot = JSON.parse(JSON.stringify(baseline));
    baseline.functions.push({ name: 'brightness', value: 99, raw: 'brightness(99)' });
    baseline.unsupported.push('injected');
    baseline.warnings.push('injected');
    baseline.brightness = 12345;
    baseline.supported = !baseline.supported;
    baseline.hueRotateDeg = 999;
    const again = parseCssFilter(css);
    assert.deepEqual(again, snapshot, `${css}: cache not polluted by caller mutation`);
  }
});

test('invalid-token diagnostics are stable across repeated parses', () => {
  const css = 'bloom(2) brightness(1.1) not-a-fn( ';
  const first = parseCssFilter(css);
  assert.equal(first.supported, false, 'invalid token fails closed');
  assert.ok(first.unsupported.length > 0, 'unsupported populated');
  assert.ok(first.functions.some((fn) => fn.name === 'brightness'), 'valid sibling kept');
  const snapshot = JSON.parse(JSON.stringify(first));
  first.functions.length = 0;
  first.unsupported.length = 0;
  first.warnings.length = 0;
  const second = parseCssFilter(css);
  assert.deepEqual(second, snapshot, 'repeated invalid parse identical after mutation');
});

test('bounded memo eviction keeps results identical past the cache limit', () => {
  const firstCss = 'brightness(1.05) blur(1px)';
  const firstBaseline = JSON.parse(JSON.stringify(parseCssFilter(firstCss)));
  for (let i = 0; i < 96; i += 1) {
    const css = `brightness(1.${String(i).padStart(2, '0')}) saturate(1.1)`;
    const parsed = parseCssFilter(css);
    assert.equal(parsed.supported, true, `${css}: supported`);
    assert.equal(parsed.functions.length, 2, `${css}: two functions`);
  }
  const afterEviction = parseCssFilter(firstCss);
  assert.deepEqual(afterEviction, firstBaseline, 'evicted entry re-tokenizes identically');
});

test('token memo never bypasses kernel fail-closed when adapter is unbound', () => {
  const css = 'blur(3px) brightness(1.1)';
  const bound = parseCssFilter(css);
  assert.equal(bound.supported, true, 'bound parse succeeds and warms token memo');
  setValueCoreAdapterProvider(null);
  try {
    assert.throws(
      () => parseCssFilter(css),
      (err) => err instanceof ValueCoreAdapterError,
      'unbound adapter throws even for a token-cached string',
    );
    assert.throws(
      () => parseCssFilter('none'),
      (err) => err instanceof ValueCoreAdapterError,
      'none also routes through the kernel and throws when unbound',
    );
  } finally {
    setValueCoreAdapterProvider(() => valueCoreAdapter);
  }
  const restored = parseCssFilter(css);
  assert.deepEqual(restored, bound, 'result identical after provider restore');
});
