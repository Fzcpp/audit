/**
 * HOTC04: transform-percent hotpath memo.
 *
 * `mathHasPercentUnderBranchDecision` now classifies a calc() expression with
 * an ASCII charCode scan and a bounded module-level memo (512 entries, cleared
 * when full) returning an immutable boolean. The percent-branch decision must
 * stay identical to the uncached scan: a `%` term under min()/max()/clamp()
 * (case-insensitive, arbitrarily nested) rejects the translate parts, while a
 * `%` outside those branches stays affine. The memo must never alias returned
 * objects: translate parts, cleaned matrices and folded matrices are fresh
 * copies on every call.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as leafMod from '../../src/air-style/transform-percent.mjs';

const {
  cleanMatrix,
  parseLengthMemo,
  parseTransformLength,
  parseTransformTranslateParts,
  resolveTransformPercentMatrix,
} = leafMod;

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const adapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});

const initialProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(initialProvider);
});

const VP = { width: 1000, height: 800 };
const parts = (raw) => parseTransformTranslateParts(raw, 16, 16, VP);

test('hotc04 percent-branch decision keeps min/max/clamp rejection semantics', () => {
  assert.deepEqual(parts('calc(50% - 10px)'), { abs: -10, pct: 50 });
  assert.deepEqual(parts('calc(100% - 20px)'), { abs: -20, pct: 100 });
  assert.deepEqual(parts('calc(50% + 10px)'), { abs: 10, pct: 50 });
  assert.deepEqual(parts('50%'), { abs: 0, pct: 50 });
  assert.deepEqual(parts('0'), { abs: 0, pct: 0 });
  assert.deepEqual(parts('max(1px, 2px)'), { abs: 2, pct: 0 });

  assert.equal(parts('min(50%, 120px)'), null);
  assert.equal(parts('max(10%, 20px)'), null);
  assert.equal(parts('clamp(10%, 20px, 30%)'), null);
  assert.equal(parts('calc(MIN(10%, 20px) + 5px)'), null);
  assert.equal(parts('calc(calc(min(10%, 5px)) + 2px)'), null);

  assert.equal(parts('auto'), null);
  assert.equal(parts('10'), null);
});

test('hotc04 branch decision: percent outside a branch stays affine', () => {
  assert.deepEqual(parts('calc(min(10px, 20px) + 50%)'), { abs: 10, pct: 50 });
  assert.deepEqual(parts('calc(50% - min(10px, 20px))'), { abs: -10, pct: 50 });
});

test('hotc04 repeated calls return fresh parts objects', () => {
  const first = parts('calc(50% - 10px)');
  const second = parts('calc(50% - 10px)');
  assert.deepEqual(first, { abs: -10, pct: 50 });
  assert.deepEqual(second, { abs: -10, pct: 50 });
  assert.notEqual(first, second);
  first.pct = 999;
  first.abs = 999;
  assert.deepEqual(parts('calc(50% - 10px)'), { abs: -10, pct: 50 });
});

test('hotc04 bounded branch memo stays correct past its 512-entry limit', () => {
  // 600 distinct affine expressions and 600 distinct branch-decision
  // expressions exceed the 512-entry memo, forcing the clear-and-refill path.
  for (let i = 1; i <= 600; i += 1) {
    assert.deepEqual(parts(`calc(50% - ${i}px)`), { abs: -i, pct: 50 });
    assert.equal(parts(`min(${i}%, 5px)`), null);
  }
  // Expressions classified before the eviction must re-classify identically.
  assert.deepEqual(parts('calc(50% - 10px)'), { abs: -10, pct: 50 });
  assert.equal(parts('min(50%, 120px)'), null);
  assert.equal(parts('calc(min(10%, 5px) + 1px)'), null);
  assert.deepEqual(parts('calc(100% - 20px)'), { abs: -20, pct: 100 });
});

test('hotc04 cleanMatrix and resolveTransformPercentMatrix return new arrays', () => {
  const raw = [1, 0, 0, 1, 1e-13, -2e-13];
  const c1 = cleanMatrix(raw);
  const c2 = cleanMatrix(raw);
  assert.deepEqual(c1, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(c2, [1, 0, 0, 1, 0, 0]);
  assert.notEqual(c1, c2);
  assert.deepEqual(raw, [1, 0, 0, 1, 1e-13, -2e-13]);

  const record = Object.freeze({
    matrix: Object.freeze([1, 0, 0, 1, 0, 0]),
    pctW: Object.freeze([50, 0]),
    pctH: Object.freeze([0, 25]),
  });
  const r1 = resolveTransformPercentMatrix(record, 200, 100);
  const r2 = resolveTransformPercentMatrix(record, 200, 100);
  assert.deepEqual(r1, [1, 0, 0, 1, 100, 25]);
  assert.deepEqual(r2, [1, 0, 0, 1, 100, 25]);
  assert.notEqual(r1, r2);
  r1[4] = 999;
  assert.deepEqual(resolveTransformPercentMatrix(record, 200, 100), [1, 0, 0, 1, 100, 25]);
  assert.equal(resolveTransformPercentMatrix(null, 200, 100), null);
});

test('hotc04 parsed-length helpers keep their results', () => {
  assert.deepEqual(parseLengthMemo('50%'), { value: 50, unit: '%' });
  assert.deepEqual(parseLengthMemo('auto'), { value: 0, unit: 'auto' });
  assert.equal(parseLengthMemo('10'), null);
  assert.equal(parseLengthMemo(null), null);
  assert.equal(parseTransformLength('1em', 16, 16, VP, 1000), 16);
  assert.equal(parseTransformLength('50%', 16, 16, VP, 1000), 500);
  assert.equal(parseTransformLength('0', 16, 16, VP, 1000), 0);
  assert.equal(parseTransformLength('auto', 16, 16, VP, 1000), null);
});

test('hotc04 transform-percent leaf keeps its export surface and browser-safe source', () => {
  assert.deepEqual(Object.keys(leafMod).sort(), [
    'cleanMatrix',
    'parseLengthMemo',
    'parseTransformLength',
    'parseTransformTranslateParts',
    'resolveTransformPercentMatrix',
  ]);
  const source = readFileSync(
    fileURLToPath(new URL('../../src/air-style/transform-percent.mjs', import.meta.url)),
    'utf8',
  );
  assert.ok(!source.includes('\r'), 'source stays LF-only');
  assert.ok(!/from\s+['"]node:/.test(source), 'no node: imports in src leaf');
  assert.ok(!source.includes('TextEncoder') && !source.includes('TextDecoder'));
});
