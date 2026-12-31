import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createValueCoreAdapter, ValueCoreAdapterError } from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const evaluateCalc = (text, ctx) => VALUE_CORE_ADAPTER.evaluateCalc(text, ctx);
const parseLength = (text) => VALUE_CORE_ADAPTER.parseLength(text);
const resolveLength = (len, ctx) => VALUE_CORE_ADAPTER.resolveLength(len, ctx);
// `resolveCalcLength` was a JS-parser projection of evaluateCalc that kept px
// results and dropped unitless numbers; the same contract is pinned on the
// kernel result here.
const resolveCalcLength = (text, ctx) => {
  const res = evaluateCalc(text, ctx);
  return res && res.unit === 'px' ? res.value : null;
};
const expectAdapterRejection = (fn) => assert.throws(
  fn,
  (error) => error instanceof ValueCoreAdapterError
    && error.code === 'VALUE_CORE_ADAPTER_INVALID_OPTIONS',
);

const CTX = Object.freeze({
  parentFontSize: 24,
  rootFontSize: 10,
  viewport: Object.freeze({ width: 800, height: 600 }),
  percentBase: 300,
});

function assertInvalidEverywhere(expression, ctx = CTX) {
  const evaluated = evaluateCalc(expression, ctx);
  assert.equal(evaluated, null, `evaluateCalc(${JSON.stringify(expression)}) must be null, got ${JSON.stringify(evaluated)}`);
  assert.equal(resolveCalcLength(expression, ctx), null, `resolveCalcLength(${JSON.stringify(expression)}) must be null`);
  const parsed = parseLength(expression);
  assert.notEqual(parsed, null, `parseLength classifies ${JSON.stringify(expression)} symbolically`);
  const resolved = resolveLength(parsed, ctx);
  assert.equal(resolved, null, `resolveLength(parseLength(${JSON.stringify(expression)})) must be null, got ${resolved}`);
  assert.ok(resolved === null || Number.isFinite(resolved));
}

function assertFiniteLength(expression, expectedPx, ctx = CTX) {
  const evaluated = evaluateCalc(expression, ctx);
  assert.deepEqual(evaluated, { value: expectedPx, unit: 'px' }, `evaluateCalc(${expression})`);
  assert.equal(resolveCalcLength(expression, ctx), expectedPx, `resolveCalcLength(${expression})`);
  const resolved = resolveLength(parseLength(expression), ctx);
  assert.equal(resolved, expectedPx, `resolveLength(parseLength(${expression}))`);
  assert.ok(Number.isFinite(resolved));
}

test('values-calc: calc(100% - 10px) resolves against explicit percentBase over viewport width', () => {
  assertFiniteLength('calc(100% - 10px)', 290, CTX);
  assertFiniteLength('calc(100% - 10px)', 190, { ...CTX, percentBase: 200 });
  assertFiniteLength('calc(100% - 10px)', -10, { ...CTX, percentBase: 0 });
  assertFiniteLength('calc(100% - 10px)', -60, { ...CTX, percentBase: -50 });

  const withoutPercentBase = { parentFontSize: 24, rootFontSize: 10, viewport: { width: 800, height: 600 } };
  assertFiniteLength('calc(100% - 10px)', 790, withoutPercentBase);

  const explicitZero = { ...withoutPercentBase, percentBase: 0 };
  assertFiniteLength('calc(100% - 10px)', -10, explicitZero);

  const fontSizeCtx = { parentFontSize: 20, rootFontSize: 12, percentBase: 20, viewport: { width: 800, height: 600 } };
  assertFiniteLength('calc(150% - 0.5em)', 20, fontSizeCtx);
});

test('values-calc: context bases stay distinct across %, em, rem, vw and vh terms', () => {
  assertFiniteLength('calc(50% + 1em + 1rem + 10vw + 5vh)', 150 + 24 + 10 + 80 + 30, CTX);
  assertFiniteLength('calc(50% - 1em + 2rem - 5vw + 10vh)', 150 - 24 + 20 - 40 + 60, CTX);

  assert.equal(resolveLength({ value: 50, unit: '%' }, CTX), 150);
  assert.equal(resolveLength({ value: 1, unit: 'em' }, CTX), 24);
  assert.equal(resolveLength({ value: 1, unit: 'rem' }, CTX), 10);
  assert.equal(resolveLength({ value: 10, unit: 'vw' }, CTX), 80);
  assert.equal(resolveLength({ value: 10, unit: 'vh' }, CTX), 60);

  assertFiniteLength('calc(2em + 1rem)', 58, CTX);
  assert.equal(resolveLength(parseLength('2em'), CTX), 48);
  assert.equal(resolveLength(parseLength('2rem'), CTX), 20);

  const defaults = evaluateCalc('calc(1em + 1rem + 1vw + 1vh + 10%)');
  assert.deepEqual(defaults, { value: 16 + 16 + 0 + 0 + 0, unit: 'px' });
});

test('values-calc: multiplication requires a number operand and handles signs', () => {
  assertFiniteLength('calc(2 * 10px)', 20);
  assertFiniteLength('calc(10px * 2)', 20);
  assertFiniteLength('calc(2.5 * 4px)', 10);
  assertFiniteLength('calc(-3 * 10px)', -30);
  assertFiniteLength('calc(2 * -10px)', -20);
  assertFiniteLength('calc(-2 * -10px)', 20);
  assertFiniteLength('calc(0.5 * 50%)', 75, CTX);
  assertFiniteLength('calc((2 + 1) * 10px)', 30);
  assertFiniteLength('calc(min(2, 3) * 10px)', 20);
  assertFiniteLength('calc(clamp(1, 4, 3) * 5px)', 15);

  assert.deepEqual(evaluateCalc('calc(2 * 3)', CTX), { value: 6, unit: 'number' });
  assert.equal(resolveCalcLength('calc(2 * 3)', CTX), null);
  assert.equal(resolveLength(parseLength('calc(2 * 3)'), CTX), null);

  assertFiniteLength('calc(2px * 0)', 0);
  assertFiniteLength('calc(0 * 10px)', 0);

  for (const bad of [
    'calc(2px * 3px)',
    'calc(2em * 3rem)',
    'calc(50% * 2%)',
    'calc(50% * 10px)',
    'calc(10vw * 2vh)',
    'calc((10px + 5px) * (2em))',
    'calc(2 * 3 * 10px * 1px)',
  ]) {
    assertInvalidEverywhere(bad);
  }
});

test('values-calc: nested parentheses and operator precedence are respected', () => {
  assertFiniteLength('calc((10px + 5px) * 2)', 30);
  assertFiniteLength('calc(10px + 5px * 2)', 20);
  assertFiniteLength('calc(100px - 10px * 2)', 80);
  assertFiniteLength('calc(100px / 2 * 3)', 150);
  assertFiniteLength('calc(100px / (2 * 5))', 10);
  assertFiniteLength('calc(10px / 2 / 5)', 1);
  assertFiniteLength('calc(10px / (2 / 5))', 25);
  assertFiniteLength('calc((100% - 20px) / 2 * 3)', 420, CTX);
  assertFiniteLength('calc(calc(10px + calc(5px * 2)) * (3 - 1))', 40);
  assertFiniteLength('calc((10px + (5px - 20px)) * -2)', 10);
  assertFiniteLength('calc(10px + -5px)', 5);
  assertFiniteLength('calc(8px + -50%)', -142, CTX);
  assertFiniteLength('calc(1e-3px + 2e-3px)', 0.003);
  assertFiniteLength('calc(min(50px, 2em) + max(1rem, 15px))', 48 + 15);
});

test('values-calc: division requires a nonzero number right operand and never returns Infinity/NaN', () => {
  assertFiniteLength('calc(10px / 2)', 5);
  assertFiniteLength('calc(100% / 4)', 75, CTX);
  assertFiniteLength('calc(-20px / 4)', -5);
  assertFiniteLength('calc(10px / -2.5)', -4);
  assertFiniteLength('calc(10 / 4 * 8px)', 20);
  assertFiniteLength('calc(20px / min(2, 4))', 10);
  assertFiniteLength('calc(20px / max(2, 5))', 4);
  assertFiniteLength('calc(1em / 2)', 12, CTX);

  for (const bad of [
    'calc(10px / 0)',
    'calc(10px / 0.0)',
    'calc(10px / -0)',
    'calc(10px / (5 - 5))',
    'calc(10px / (3 - 3 * 1))',
    'calc(10px / min(0, 5))',
    'calc(10px / max(-2, 0))',
    'calc(10px / (50% - 50%))',
    'calc(0px / 0)',
    'calc(1em / 0)',
    'calc(10px / 2px)',
    'calc(10px / 1em)',
    'calc(10px / 2rem)',
    'calc(10px / 50%)',
    'calc(10px / (10px - 5px))',
    'calc(10px / max(2px, 4px))',
    'calc(20 / 2px)',
    'calc(50% / 2em)',
  ]) {
    assertInvalidEverywhere(bad);
  }

  assert.equal(resolveLength(parseLength('calc(10px / 0)'), CTX), null);
  assert.equal(resolveCalcLength('calc(100px / (100 - 100))', CTX), null);
});

test('values-calc: binary + and - require whitespace on both sides (CSS Values 4 §10.8)', () => {
  for (const bad of [
    'calc(10px-5px)',
    'calc(10px+5px)',
    'calc(10px- 5px)',
    'calc(10px -5px)',
    'calc(10px+ 5px)',
    'calc(10px +5px)',
    'calc(100%-10px)',
    'calc(100% -10px)',
    'calc(100%+10px)',
    'calc(100%+ 10px)',
    'calc((10px + 5px)-2px)',
    'calc((10px + 5px)- 2px)',
    'calc(10px-5px + 2px)',
  ]) {
    assertInvalidEverywhere(bad);
  }
});

test('values-calc: resolveLength and evaluateCalc never leak NaN or Infinity on overflow or bad inputs', () => {
  const huge = Number.MAX_VALUE;
  // The kernel stages context scalars and length operands as f32, so values
  // outside the finite f32 range fail closed with a typed adapter error
  // instead of producing NaN/Infinity (no JS fallback).
  expectAdapterRejection(() => resolveLength({ value: 1e308, unit: 'em' }, { parentFontSize: 10 }));
  expectAdapterRejection(() => resolveLength({ value: 1e308, unit: 'rem' }, { rootFontSize: 10 }));
  expectAdapterRejection(() => resolveLength({ value: 1e308, unit: 'ch' }, { chAdvancePx: 10 }));
  expectAdapterRejection(() => resolveLength({ value: 200, unit: '%' }, { percentBase: huge }));
  // A viewport dimension beyond f32 range is not a usable viewport: the kernel
  // treats it as 0, so vw/vh lengths resolve to a finite 0 (never NaN/Inf).
  // Base JS resolveLength returned null here; tracked as an out-of-f32
  // viewport contract follow-up (see M182 finding for viewport gating).
  assert.equal(resolveLength({ value: 200, unit: 'vw' }, { viewport: { width: huge, height: 600 } }), 0);
  assert.equal(resolveLength({ value: 200, unit: 'vh' }, { viewport: { width: 800, height: huge } }), 0);

  // Percent bases beyond f32 range fail closed with a typed error.
  expectAdapterRejection(() => evaluateCalc('calc(50%)', { percentBase: 1e308 }));
  expectAdapterRejection(() => resolveLength({ value: 50, unit: '%' }, { percentBase: 1e308 }));
  assert.equal(resolveLength({ value: 50, unit: 'vw' }, { viewport: { width: 1e308, height: 600 } }), 0);

  assert.equal(resolveLength({ value: 1, unit: '%' }, { percentBase: 70 }), 0.7);
  assert.equal(evaluateCalc('calc(1%)', { percentBase: 70 }).value, 0.7);
  assert.equal(resolveLength({ value: 7, unit: 'vw' }, { viewport: { width: 333, height: 600 } }), 23.31);
  assert.equal(evaluateCalc('calc(7vw)', { viewport: { width: 333, height: 600 } }).value, 23.31);

  expectAdapterRejection(() => resolveLength({ value: NaN, unit: 'px' }, CTX));
  expectAdapterRejection(() => resolveLength({ value: Infinity, unit: 'em' }, CTX));
  expectAdapterRejection(() => resolveLength({ value: -Infinity, unit: 'rem' }, CTX));
  assertInvalidEverywhere('calc(1e309px)');
  assertInvalidEverywhere('calc(1e308px * 2)');
  assertInvalidEverywhere('calc(1e308px + 1e308px)');
  assertInvalidEverywhere('calc(1px + 2em * 1e308)');
});
