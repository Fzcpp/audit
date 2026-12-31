import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
} from '../../src/air-style/value-core-adapter.mjs';

// ADR-030/033: the JS duplicate value parser is retired. Every
// parse/evaluate below runs on the real Rust kernel through
// value-core-adapter (committed dist-v5 unified core). Expected values stay
// hand-derived CSS literals; no expected value is produced by calling any
// implementation under test.
//
// Kernel contract notes pinned by this file (verified against the adapter):
//   - channels/lengths are f32 -> compared within F32_EPS;
//   - non-string text and non-finite numeric options fail closed with typed
//     ValueCoreAdapterError (INPUT_INVALID / INVALID_OPTIONS), while invalid
//     CSS text returns null (or typed LIMIT_EXCEEDED / KERNEL_FAILURE faults);
//   - the kernel LengthCtx is scalar-only: measured-ch keys (chAdvancePx,
//     chAdvance, font, metrics, ...) are rejected with INVALID_OPTIONS and
//     `ch` resolves through the 0.5em fallback;
//   - the filter kernel ABI (air_style_value_parse_filter) takes only
//     parentFontSize/rootFontSize/viewport w+h: filter `env()` terms resolve
//     with zero safe-area insets (evaluateCalc carries the four insets).
const WASM_BYTES = readFileSync(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(WASM_BYTES)),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});

const parseFilterList = (text, opts) => adapter.parseFilterList(text, opts);
const parseClipPath = (text, opts) => adapter.parseClipPath(text, opts);
const parseLength = (text) => adapter.parseLength(text);
const evaluateCalc = (text, ctx) => adapter.evaluateCalc(text, ctx);
const resolveLength = (len, ctx) => adapter.resolveLength(len, ctx);

const F32_EPS = 1e-6;
const VP = { width: 1000, height: 800 };

function closeColor(actual, expected, eps = F32_EPS) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) <= eps, `${k}: ${actual[k]} != ${expected[k]} (eps ${eps})`);
  }
}

function closeLength(actual, expected, eps = F32_EPS) {
  assert.ok(actual, 'length present');
  assert.equal(actual.unit, expected.unit, 'unit');
  assert.ok(Math.abs(actual.value - expected.value) <= eps, `value: ${actual.value} != ${expected.value} (eps ${eps})`);
}

function assertAdapterError(fn, code, msg) {
  assert.throws(
    fn,
    (err) => err instanceof ValueCoreAdapterError && err.code === code,
    `${msg}: expected ValueCoreAdapterError ${code}`,
  );
}

// ---------------------------------------------------------------------------
// drop-shadow / blur lengths without lengthCtx (M920 #3, M925)
// ---------------------------------------------------------------------------

test('m925 drop-shadow resolves rem lengths with the 16px default when lengthCtx is omitted', () => {
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2rem 0.5rem red)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 8, color: { r: 1, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(1rem)'), [{ type: 'blur', value: 16 }]);
  assert.deepEqual(parseFilterList('drop-shadow(1em 2em)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

test('m925 drop-shadow em uses a distinct parentFontSize without lengthCtx defaults interfering (P2-5)', () => {
  // With a lengthCtx, em follows parentFontSize (20), rem follows
  // rootFontSize (10) — the two bases stay distinct.
  const out = parseFilterList('drop-shadow(1em 1rem)', {
    lengthCtx: { rootFontSize: 10, parentFontSize: 20, viewport: VP },
  });
  assert.ok(out);
  assert.equal(out[0].offsetX, 20);
  assert.equal(out[0].offsetY, 10);
  // Without a lengthCtx both em and rem use the 16px defaults.
  const bare = parseFilterList('drop-shadow(1em 1rem)');
  assert.ok(bare);
  assert.equal(bare[0].offsetX, 16);
  assert.equal(bare[0].offsetY, 16);
});

test('m925 drop-shadow rem honors a supplied rootFontSize (including 0) and rejects non-finite bases', () => {
  const ctx20 = { lengthCtx: { rootFontSize: 20, parentFontSize: 16, viewport: VP } };
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2rem)', ctx20), [{
    type: 'drop-shadow', offsetX: 20, offsetY: 40, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(2rem)', ctx20), [{ type: 'blur', value: 40 }]);
  assert.deepEqual(
    parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: 0 } }),
    [{ type: 'drop-shadow', offsetX: 0, offsetY: 0, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
  // Kernel contract: non-finite numeric options fail closed with typed
  // INVALID_OPTIONS instead of silently resolving through the 16px default.
  assertAdapterError(
    () => parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: NaN } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'NaN rootFontSize',
  );
});

test('m925 drop-shadow mixes px/rem/vw when a viewport context is supplied', () => {
  const out = parseFilterList('drop-shadow(1rem 1vw 2px red)', {
    lengthCtx: { rootFontSize: 20, parentFontSize: 16, viewport: VP },
  });
  assert.ok(out);
  assert.equal(out[0].offsetX, 20);
  assert.equal(out[0].offsetY, 10);
  assert.equal(out[0].blur, 2);
  closeColor(out[0].color, { r: 1, g: 0, b: 0, a: 1 });
});

test('m925 viewport lengths and viewport calc stay fail-closed without a usable viewport', () => {
  assert.equal(parseFilterList('drop-shadow(1vw 2px)'), null);
  assert.equal(parseFilterList('blur(1vw)'), null);
  assert.equal(parseFilterList('drop-shadow(calc(1vw + 2px) 2px)'), null);
  assert.equal(parseFilterList('drop-shadow(1vw 2px)', { lengthCtx: { rootFontSize: 16 } }), null);
  // P2-2: calc viewport terms gate on hasUsableViewport even when a
  // lengthCtx is present without a viewport (literal blur(1vw) parity).
  assert.equal(parseFilterList('drop-shadow(calc(1vw + 2px) 2px)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('blur(calc(1vh + 2px))', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('blur(1vw)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('drop-shadow(1rem 1vw 2px)'), null);
  assert.deepEqual(
    parseFilterList('drop-shadow(calc(1vw + 2px) 2px)', { lengthCtx: { viewport: VP } }),
    [{ type: 'drop-shadow', offsetX: 12, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
});

test('m925 font-only calc resolves without lengthCtx, negative blur still fails', () => {
  assert.deepEqual(parseFilterList('drop-shadow(calc(1rem + 2px) 2px)'), [{
    type: 'drop-shadow', offsetX: 18, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(calc(0.5rem))'), [{ type: 'blur', value: 8 }]);
  assert.equal(parseFilterList('drop-shadow(1px 2px -1rem)'), null);
  assert.equal(parseFilterList('drop-shadow(1px 2px -1rem)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.deepEqual(parseFilterList('drop-shadow(-1rem -2px)'), [{
    type: 'drop-shadow', offsetX: -16, offsetY: -2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

// ---------------------------------------------------------------------------
// color-mix in the drop-shadow color slot (M920 #3, M925)
// ---------------------------------------------------------------------------

test('m925 drop-shadow resolves color-mix in trailing and leading color positions', () => {
  const trailing = parseFilterList('drop-shadow(0 0 6px color-mix(in srgb, red 60%, transparent))');
  assert.ok(trailing);
  closeColor(trailing[0].color, { r: 1, g: 0, b: 0, a: 0.6 });
  const leading = parseFilterList('drop-shadow(color-mix(in srgb, red, blue) 1px 2px)');
  assert.ok(leading);
  closeColor(leading[0].color, { r: 0.5, g: 0, b: 0.5, a: 1 });
  assert.equal(leading[0].offsetX, 1);
  assert.equal(leading[0].offsetY, 2);
  const linear = parseFilterList('drop-shadow(1px 2px color-mix(in srgb-linear, red 60%, transparent))');
  assert.ok(linear);
  assert.ok(Number.isFinite(linear[0].color.r));
  closeColor(linear[0].color, { r: 1, g: 0, b: 0, a: 0.6 });
  const nested = parseFilterList('drop-shadow(1px 2px color-mix(in srgb, color-mix(in srgb, red, blue), blue))');
  assert.ok(nested);
  closeColor(nested[0].color, { r: 0.25, g: 0, b: 0.75, a: 1 });
  // M1502: supported polar mix space resolves in the drop-shadow color slot.
  const hslMix = parseFilterList('drop-shadow(1px 2px color-mix(in hsl, red, blue))');
  assert.ok(hslMix);
  closeColor(hslMix[0].color, { r: 1, g: 0, b: 1, a: 1 });
});

test('m925 malformed color-mix in drop-shadow fails closed without throwing', () => {
  for (const bad of [
    'drop-shadow(1px 2px color-mix(in display-p3, red, blue))',
    'drop-shadow(1px 2px color-mix(in srgb, red))',
    'drop-shadow(1px 2px color-mix(in srgb, red -10%, blue))',
    'drop-shadow(1px 2px color-mix(red, blue))',
    'drop-shadow(1px 2px color-mix(in srgb, red, blue) color-mix(in srgb, red, blue))',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseFilterList(bad); });
    assert.equal(out, null, bad);
  }
});

// ---------------------------------------------------------------------------
// ch unit: distinct parse, stable enum, fallback resolution (M920 #16, M925)
// ---------------------------------------------------------------------------

test('m925 ch roundtrips through parseLength and keeps every existing UNIT index', () => {
  assert.deepEqual(parseLength('12ch'), { value: 12, unit: 'ch' });
  assert.deepEqual(parseLength('2CH'), { value: 2, unit: 'ch' });
  // Frozen 80-word ABI: existing indices must not renumber; ch has no slot.
  assert.equal(UNIT.PX, 0);
  assert.equal(UNIT.PCT, 1);
  assert.equal(UNIT.AUTO, 2);
  assert.equal(UNIT.EM, 3);
  assert.equal(UNIT.REM, 4);
  assert.equal(UNIT.VW, 5);
  assert.equal(UNIT.VH, 6);
  assert.equal(UNIT.NONE, 7);
  assert.equal(UNIT.CH, undefined, 'ch has no frozen UNIT slot');
  assert.equal(Object.values(UNIT).includes('ch'), false);
  // P2-5(a): case-insensitive units (mirrors parseLength lowercasing).
  assert.equal(parseLength('12PX')?.unit, 'px');
  assert.equal(parseLength('2Rem')?.unit, 'rem');
  assert.equal(parseLength('10VW')?.unit, 'vw');
  assert.equal(parseLength('10VH')?.unit, 'vh');
  assert.equal(parseLength('2EM')?.unit, 'em');
  assert.equal(parseLength('AUTO')?.unit, 'auto');
  assert.equal(parseLength('NONE')?.unit, 'none');
  assert.equal(parseLength('2pt'), null);
  assert.equal(parseLength(''), null);
});

test('m925 ch resolves through the 0.5em fallback; measured-ch context keys fail closed', () => {
  const len = parseLength('2ch');
  assert.equal(resolveLength(len, { parentFontSize: 20 }), 20);
  assert.equal(resolveLength(len, {}), 16);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20 }), { value: 30, unit: 'px' });
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: { parentFontSize: 20 } }), [{
    type: 'drop-shadow', offsetX: 20, offsetY: 10, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 8, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  // Kernel contract: the kernel LengthCtx has no measured-ch advance field.
  // Every measured-ch spelling fails closed with typed INVALID_OPTIONS
  // (never silently resolving against the wrong base) — pinned in
  // test/air-style/value-core-kernel-ext-valabi.test.mjs.
  for (const [label, ctx] of [
    ['chAdvancePx', { parentFontSize: 20, chAdvancePx: 9 }],
    ['chPx', { parentFontSize: 20, chPx: 9 }],
    ['chBase', { parentFontSize: 20, chBase: 9 }],
    ['zeroAdvancePx', { parentFontSize: 20, zeroAdvancePx: 9 }],
    ['glyphAdvancePx', { parentFontSize: 20, glyphAdvancePx: 9 }],
    ['characterAdvancePx', { parentFontSize: 20, characterAdvancePx: 9 }],
    ['chAdvance fn', { parentFontSize: 20, chAdvance: () => 7 }],
    ['glyphAdvance fn', { parentFontSize: 20, glyphAdvance: () => 7 }],
    ['characterAdvance fn', { parentFontSize: 20, characterAdvance: () => 7 }],
    ['font', { parentFontSize: 20, font: { chAdvancePx: 4 } }],
    ['metrics', { parentFontSize: 20, metrics: { glyphAdvancePx: 4 } }],
  ]) {
    assertAdapterError(
      () => resolveLength(len, ctx),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `resolveLength measured-ch ${label}`,
    );
  }
  assertAdapterError(
    () => evaluateCalc('calc(2ch)', { parentFontSize: 20, chAdvancePx: 9 }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'evaluateCalc measured-ch chAdvancePx',
  );
  // Filter lengthCtx ignores keys outside the kernel LengthCtx fields
  // (parentFontSize/rootFontSize/viewport), so a measured-ch key there
  // cannot influence resolution: `2ch` still resolves via the 0.5em fallback
  // (2 * 0.5 * 20 = 20), never via the supplied advance (2 * 9 = 18).
  assert.deepEqual(
    parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: { chAdvancePx: 9, parentFontSize: 20 } }),
    [{
      type: 'drop-shadow', offsetX: 20, offsetY: 10, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
    }],
  );
});

// CSS measured-advance expectations that the retired JS ch resolver honored.
// The kernel LengthCtx has no measured-ch advance field, so these contexts
// fail closed with typed INVALID_OPTIONS today; kept as failing todos.
test('m925 ch resolution uses measured advance when a context supplies one (P2-3)', {
  todo: 'kernel LengthCtx has no measured-ch advance field — .tower/comms/findings/20270101-wk-valt-182-52103-improve-value-kernel-gaps-writing-mode-aware-logical-mapping-measure.md',
}, () => {
  const len = parseLength('2ch');
  assert.equal(resolveLength(len, { parentFontSize: 20, chAdvancePx: 9 }), 18);
  assert.equal(resolveLength(len, { parentFontSize: 20, glyphAdvance: () => 7 }), 14);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20, chAdvancePx: 9 }), { value: 28, unit: 'px' });
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: { chAdvancePx: 9, parentFontSize: 20 } }), [{
    type: 'drop-shadow', offsetX: 18, offsetY: 9, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  // A `this`-bound chAdvance method resolves against its owning context.
  const direct = {
    parentFontSize: 20,
    chAdvance() { return this.parentFontSize * 0.6; },
  };
  assert.equal(resolveLength(len, direct), 24);
});

test('m925 ch resolution never yields NaN or a negative base on hostile contexts', () => {
  const len = parseLength('2ch');
  // Negative bases clamp to the 16px default; zero is honored as 0.
  assert.equal(resolveLength(len, { parentFontSize: -10 }), 16);
  assert.equal(resolveLength(len, { parentFontSize: 0 }), 0);
  // Non-finite / non-numeric bases fail closed with typed INVALID_OPTIONS.
  for (const bad of [
    { parentFontSize: NaN },
    { parentFontSize: Infinity },
    { parentFontSize: 'bogus' },
  ]) {
    assertAdapterError(
      () => resolveLength(len, bad),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `resolveLength hostile ${JSON.stringify(bad)}`,
    );
  }
  // Non-finite length values are rejected by the adapter (never NaN output).
  assertAdapterError(
    () => resolveLength({ value: NaN, unit: 'ch' }, { parentFontSize: 20 }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'resolveLength NaN ch value',
  );
  // Every accepted result stays finite and non-negative.
  for (const ctx of [{ parentFontSize: -10 }, { parentFontSize: 0 }, { parentFontSize: 20 }, {}]) {
    const out = resolveLength(len, ctx);
    assert.ok(Number.isFinite(out) && out >= 0, `${JSON.stringify(ctx)} -> ${out}`);
  }
});

test('m925 negative font-size bases fall back to 16 for em/rem (P2-4)', () => {
  const em = parseLength('2em');
  const rem = parseLength('2rem');
  assert.equal(resolveLength(em, { parentFontSize: -10 }), 32);
  assert.equal(resolveLength(rem, { rootFontSize: -10 }), 32);
  assert.equal(resolveLength(em, { parentFontSize: 0 }), 0);
  // Zero length x negative base is still 0, never -0 weirdness.
  assert.equal(resolveLength(parseLength('0em'), { parentFontSize: -10 }), 0);
  // calc() paths share the same base handling.
  assert.deepEqual(evaluateCalc('calc(2rem + 2px)', { rootFontSize: -10 }), { value: 34, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(2em + 2px)', { parentFontSize: -10 }), { value: 34, unit: 'px' });
});

test('m925 self-referential ch context fails closed typed without stack churn (P2-3)', () => {
  const len = parseLength('2ch');
  // The kernel LengthCtx is scalar-only: it never traverses nested ctx
  // objects (no font/metrics probe), so cyclic/self-referential contexts
  // fail closed with typed INVALID_OPTIONS in bounded time instead of
  // recursing.
  const selfCtx = { parentFontSize: 20 };
  selfCtx.font = selfCtx;
  selfCtx.metrics = selfCtx;
  const t0 = Date.now();
  assertAdapterError(
    () => resolveLength(len, selfCtx),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'self-referential ctx',
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, `self-referential probe took ${elapsed}ms`);
  // A long chain of distinct nested objects is likewise rejected without
  // walking the chain.
  let chain = { parentFontSize: 20 };
  for (let i = 0; i < 200; i += 1) {
    chain = { font: chain };
  }
  assertAdapterError(
    () => resolveLength(len, chain),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'deep nested ctx chain',
  );
  // The plain scalar context still resolves through the 0.5em fallback.
  assert.equal(resolveLength(len, { parentFontSize: 20 }), 20);
});

// ---------------------------------------------------------------------------
// Scientific notation lengths (M925 clip-path / parseLength)
// ---------------------------------------------------------------------------

test('m925 parseLength accepts scientific notation without breaking unit-led tokens', () => {
  assert.deepEqual(parseLength('1e2px'), { value: 100, unit: 'px' });
  closeLength(parseLength('1.5e-1rem'), { value: 0.15, unit: 'rem' });
  assert.deepEqual(parseLength('1e2%'), { value: 100, unit: '%' });
  assert.deepEqual(parseLength('-2.5E2ch'), { value: -250, unit: 'ch' });
  assert.deepEqual(parseLength('1em'), { value: 1, unit: 'em' });
  assert.deepEqual(parseLength('0e0'), { value: 0, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1e2px + 1px)', {}), { value: 101, unit: 'px' });
  assert.equal(parseLength('1e'), null);
  assert.equal(parseLength('1epx'), null);
  assert.equal(parseLength('1e+px'), null);
  assert.equal(parseLength('1e2'), null);
  assert.equal(parseLength('1e999px'), null);
  const under = parseLength('1e-999px');
  assert.ok(under && Number.isFinite(under.value) && under.value === 0);
});

// ---------------------------------------------------------------------------
// parseClipPath: whitespace, commas, scientific notation, calc, var (M920 #4)
// ---------------------------------------------------------------------------

const L = (value, unit) => ({ type: 'length', value, unit });

test('m925 parseClipPath handles whitespace and comma variations', () => {
  const expected = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: L(0, 'px'), y: L(0, 'px') },
      { x: L(100, '%'), y: L(0, 'px') },
      { x: L(0, 'px'), y: L(100, '%') },
    ],
  };
  assert.deepEqual(parseClipPath('polygon(0 0, 100% 0, 0 100%)'), expected);
  assert.deepEqual(parseClipPath('polygon(  0\t0 ,\n100%   0 ,  0 100%  )'), expected);
  assert.deepEqual(parseClipPath('polygon(0 0,100% 0,0 100%)'), expected);
});

test('m925 parseClipPath accepts scientific notation and negative coordinates', () => {
  assert.deepEqual(parseClipPath('polygon(0 0, 1e2% 0, 0 5e1%)'), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: L(0, 'px'), y: L(0, 'px') },
      { x: L(100, '%'), y: L(0, 'px') },
      { x: L(0, 'px'), y: L(50, '%') },
    ],
  });
  assert.deepEqual(parseClipPath('inset(1e2%)'), {
    type: 'inset', top: L(100, '%'), right: L(100, '%'), bottom: L(100, '%'), left: L(100, '%'), round: null,
  });
  const neg = parseClipPath('polygon(-10px -5%, 2e1px 30px, 40% 50%)');
  assert.ok(neg);
  assert.deepEqual(neg.points[0], { x: L(-10, 'px'), y: L(-5, '%') });
  assert.deepEqual(neg.points[1], { x: L(20, 'px'), y: L(30, 'px') });
});

test('m925 parseClipPath keeps calc coordinates symbolic and rejects malformed lists', () => {
  const calc = parseClipPath('polygon(calc(100% - 10px) 0, calc(1e2% - 10px) 100%, 0 100%)');
  assert.ok(calc);
  assert.deepEqual(calc.points[0].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  assert.deepEqual(calc.points[1].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(1e2% - 10px)' });
  for (const bad of [
    'polygon(0 0, 100% 0, 0 100%,)',
    'polygon(0 0,, 100% 0, 0 100%)',
    'polygon(0 0 100% 0 0 100%)',
    'polygon(0 0, 100% 0)',
    'polygon(var(--x) 0, 100% 0, 0 100%)',
    'polygon(calc(var(--x) + 10px) 0, 100% 0, 0 100%)',
    'polygon(1e999% 0, 100% 0, 0 100%)',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseClipPath(bad); });
    assert.equal(out, null, bad);
  }
});

// ---------------------------------------------------------------------------
// Hostile inputs: fail closed with typed errors, never corrupt output
// ---------------------------------------------------------------------------

test('m925 hostile length contexts fail closed typed and huge strings never corrupt output', () => {
  const evilCtx = {};
  Object.defineProperty(evilCtx, 'parentFontSize', { get() { throw new Error('boom'); } });
  assertAdapterError(
    () => resolveLength(parseLength('2ch'), evilCtx),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing parentFontSize getter',
  );

  const evilValueOf = { parentFontSize: { valueOf() { throw new Error('vo'); } } };
  assertAdapterError(
    () => resolveLength(parseLength('2ch'), evilValueOf),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing valueOf parentFontSize',
  );

  const evilOpts = {};
  Object.defineProperty(evilOpts, 'lengthCtx', { get() { throw new Error('boom'); } });
  assertAdapterError(
    () => parseFilterList('blur(1rem)', evilOpts),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing lengthCtx getter',
  );

  const evilColor = { currentColor: {} };
  Object.defineProperty(evilColor.currentColor, 'r', { get() { throw new Error('no'); } });
  assertAdapterError(
    () => parseFilterList('drop-shadow(1px 2px)', evilColor),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing currentColor.r getter',
  );

  let out;
  assert.doesNotThrow(() => { out = parseFilterList(`blur(${'1'.repeat(100000)}px)`); });
  assert.equal(out, null);
  // Kernel clip-path limit: 64 points parse, 65+ fail closed with typed
  // LIMIT_EXCEEDED (pinned in test/air-style/m542-value-inline-ext-adapter.test.mjs).
  const atLimit = Array.from({ length: 64 }, (_, i) => `${i}px ${i}px`).join(', ');
  const polygon = parseClipPath(`polygon(${atLimit})`);
  assert.ok(polygon && polygon.type === 'polygon');
  assert.ok(polygon.points.every((p) => Number.isFinite(p.x.value) && Number.isFinite(p.y.value)));
  assertAdapterError(
    () => parseClipPath(`polygon(${'0 0,'.repeat(5000)} 1px 1px)`),
    VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED,
    'over-limit clip polygon',
  );
});

test('m925 non-string and malformed inputs fail closed with typed errors or null', () => {
  for (const bad of [null, undefined, 42, {}, []]) {
    assertAdapterError(
      () => parseFilterList(bad),
      VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
      `parseFilterList(${JSON.stringify(bad)})`,
    );
    assertAdapterError(
      () => parseClipPath(bad),
      VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
      `parseClipPath(${JSON.stringify(bad)})`,
    );
    assertAdapterError(
      () => parseLength(bad),
      VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
      `parseLength(${JSON.stringify(bad)})`,
    );
  }
  for (const blank of ['', '   ']) {
    assert.equal(parseFilterList(blank), null, `parseFilterList(${JSON.stringify(blank)})`);
    assert.equal(parseClipPath(blank), null, `parseClipPath(${JSON.stringify(blank)})`);
    assert.equal(parseLength(blank), null, `parseLength(${JSON.stringify(blank)})`);
  }
  for (const bad of [
    'blur(',
    'blur)',
    'blur()extra',
    'drop-shadow()',
    'drop-shadow(1px)',
    'drop-shadow(1px 2px 3px 4px 5px)',
    'drop-shadow(var(--x) 2px)',
    'blur(NaNpx)',
    'blur(Infinitypx)',
    'blur(1e999px)',
    'bogus(1px)',
    'polygon(',
    'inset(1e999%)',
    'circle(NaN%)',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseFilterList(bad); });
    if (bad.startsWith('polygon') || bad.startsWith('inset') || bad.startsWith('circle')) {
      assert.doesNotThrow(() => { out = parseClipPath(bad); });
    }
    assert.equal(out, null, bad);
  }
});

// ---------------------------------------------------------------------------
// Round-2 P2-1: ch measurement callback spellings fail closed typed
// ---------------------------------------------------------------------------

test('m925 chAdvance/glyphAdvance receiver bindings fail closed typed (round-2 P2-1)', () => {
  const len = parseLength('2ch');
  // The retired JS resolver probed `this`-bound chAdvance/glyphAdvance
  // callbacks on ctx/font/metrics. The kernel LengthCtx is scalar-only and
  // rejects those keys with typed INVALID_OPTIONS, so the callback receiver
  // hazard cannot arise; each spelling is pinned as fail-closed here.
  const direct = {
    parentFontSize: 20,
    chAdvance() { return this.parentFontSize * 0.6; },
  };
  assertAdapterError(
    () => resolveLength(len, direct),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'top-level chAdvance',
  );
  assertAdapterError(
    () => evaluateCalc('calc(2ch)', direct),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'evaluateCalc top-level chAdvance',
  );
  // Filter lengthCtx ignores unknown keys (the kernel filter LengthCtx is
  // parentFontSize/rootFontSize/viewport only), so the callback is never
  // invoked and `2ch` resolves via the 0.5em fallback (2 * 0.5 * 20 = 20).
  assert.deepEqual(
    parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: direct }),
    [{
      type: 'drop-shadow', offsetX: 20, offsetY: 10, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
    }],
  );

  const nestedFont = {
    parentFontSize: 20,
    font: {
      parentFontSize: 20,
      fontSize: 20,
      chAdvance() { return this.parentFontSize * 0.6; },
    },
  };
  assertAdapterError(
    () => resolveLength(len, nestedFont),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'nested font.chAdvance',
  );

  const nestedMetrics = {
    parentFontSize: 16,
    metrics: {
      parentFontSize: 20,
      glyphAdvance() { return this.parentFontSize * 0.6; },
    },
  };
  assertAdapterError(
    () => resolveLength(len, nestedMetrics),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'nested metrics.glyphAdvance',
  );
  assertAdapterError(
    () => evaluateCalc('calc(2ch)', nestedMetrics),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'evaluateCalc nested metrics.glyphAdvance',
  );
});

// ---------------------------------------------------------------------------
// Round-2 P2-2: hostile ctx getters / Proxies fail closed typed
// ---------------------------------------------------------------------------

function throwingProxy(label) {
  return new Proxy({}, {
    get() { throw new Error(`${label} get`); },
    getOwnPropertyDescriptor() { throw new Error(`${label} gopd`); },
    ownKeys() { throw new Error(`${label} ownKeys`); },
    has() { throw new Error(`${label} has`); },
  });
}

test('m925 evaluateCalc hostile ctx getters and Proxies fail closed typed (round-2 P2-2)', () => {
  const parentThrow = { get parentFontSize() { throw new Error('boom'); } };
  const vpThrow = { get viewport() { throw new Error('vp boom'); } };
  const proxyThrow = throwingProxy('proxy');
  assertAdapterError(
    () => evaluateCalc('calc(2em)', parentThrow),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'parentFontSize getter',
  );
  assertAdapterError(
    () => evaluateCalc('calc(1vw)', vpThrow),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'viewport getter',
  );
  assertAdapterError(
    () => evaluateCalc('calc(1px)', proxyThrow),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing Proxy ctx',
  );

  // Also rootFontSize / percentBase / viewport.width / valueOf-throwing objects.
  assertAdapterError(
    () => evaluateCalc('calc(1rem + 2px)', { get rootFontSize() { throw new Error('root boom'); } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'rootFontSize getter',
  );
  assertAdapterError(
    () => evaluateCalc('calc(50% + 2px)', { get percentBase() { throw new Error('pct boom'); }, viewport: { width: 400 } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'percentBase getter',
  );
  assertAdapterError(
    () => evaluateCalc('calc(1vw)', { viewport: { get width() { throw new Error('w boom'); }, height: 500 } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'viewport.width getter',
  );
  assertAdapterError(
    () => evaluateCalc('calc(1em + 1px)', { parentFontSize: { valueOf() { throw new Error('vo'); } } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'throwing valueOf',
  );
  assertAdapterError(
    () => evaluateCalc('calc(env(safe-area-inset-top) + 2px)', proxyThrow),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'env() on throwing Proxy ctx',
  );

  // Deeply nested parentheses: the kernel resolves moderate nesting and a
  // pathological chain overflows the wasm stack, which the adapter surfaces
  // as a typed KERNEL_FAILURE (never a raw RangeError and never a wrong value).
  const nested = `calc(${'('.repeat(1000)}1px${')'.repeat(1000)})`;
  assert.deepEqual(evaluateCalc(nested, {}), { value: 1, unit: 'px' });
  const deep = `calc(${'('.repeat(20000)}1px${')'.repeat(20000)})`;
  assertAdapterError(
    () => evaluateCalc(deep, {}),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    'pathological nesting',
  );
});

test('m925 resolveLength calc and parseFilterList hostile Proxy/getter contexts fail closed typed (round-2 P2-2)', () => {
  const proxyThrow = throwingProxy('proxy');
  // resolveLength calc path reads options through the adapter's safe readers.
  assertAdapterError(
    () => resolveLength(parseLength('calc(1rem + 2px)'), proxyThrow),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'resolveLength calc Proxy ctx',
  );

  // An unrelated own enumerable getter on ctx must not fire on calc() resolution.
  let unrelatedHits = 0;
  const withUnrelatedTrap = {
    parentFontSize: 20,
    get unrelated() { unrelatedHits += 1; throw new Error('unrelated getter'); },
  };
  assert.equal(resolveLength(parseLength('calc(1em + 1px)'), withUnrelatedTrap), 21);
  assert.equal(unrelatedHits, 0);

  // Non-length calc filter paths with a throwing Proxy lengthCtx.
  for (const expr of [
    'brightness(calc(2em))',
    'contrast(calc(1vw))',
    'grayscale(calc(1rem))',
    'invert(calc(2em))',
    'opacity(calc(1rem))',
    'saturate(calc(2em))',
    'sepia(calc(1rem))',
    'hue-rotate(calc(2em))',
    'hue-rotate(calc(1vw))',
  ]) {
    assertAdapterError(
      () => parseFilterList(expr, { lengthCtx: proxyThrow }),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `parseFilterList ${expr} proxy lengthCtx`,
    );
  }

  // Hostile viewport getters on lengthCtx for literal and calc viewport lengths.
  const evilVpProxy = new Proxy({}, { get() { throw new Error('vp proxy'); } });
  const lengthCtxVpProxy = { get viewport() { throw new Error('vp getter'); } };
  assertAdapterError(
    () => parseFilterList('blur(1vw)', { lengthCtx: lengthCtxVpProxy }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'lengthCtx.viewport getter',
  );
  assertAdapterError(
    () => parseFilterList('blur(1vw)', { lengthCtx: { viewport: evilVpProxy } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'lengthCtx.viewport Proxy',
  );

  // opts Proxy throwing on lengthCtx/currentColor is likewise contained.
  const optsProxy = new Proxy({}, { get() { throw new Error('opts proxy'); } });
  assertAdapterError(
    () => parseFilterList('blur(1rem)', optsProxy),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    'opts Proxy',
  );
});

// ---------------------------------------------------------------------------
// Round-2 P2-3: literal env() == calc(env()) in filters + usable viewport gate
// ---------------------------------------------------------------------------

test('m925 literal env() and calc(env()) filter lengths resolve identically without viewport insets (round-2 P2-3)', () => {
  const vpNoInsets = { width: 1000, height: 800 };
  const opts = { lengthCtx: { viewport: vpNoInsets } };
  const literalBlur = parseFilterList('blur(env(safe-area-inset-top))', opts);
  const calcBlur = parseFilterList('blur(calc(env(safe-area-inset-top)))', opts);
  assert.deepEqual(literalBlur, calcBlur);
  assert.deepEqual(literalBlur, [{ type: 'blur', value: 0 }]);

  const literalDs = parseFilterList('drop-shadow(env(safe-area-inset-top) env(safe-area-inset-bottom) 2px)', opts);
  const calcDs = parseFilterList('drop-shadow(calc(env(safe-area-inset-top)) calc(env(safe-area-inset-bottom)) 2px)', opts);
  assert.deepEqual(literalDs, calcDs);
  assert.deepEqual(literalDs, [{
    type: 'drop-shadow',
    offsetX: 0,
    offsetY: 0,
    blur: 2,
    color: { r: 0, g: 0, b: 0, a: 1 },
  }]);

  // Fallback for unknown env() names works in both forms; unknown without fallback fails closed in both.
  assert.deepEqual(
    parseFilterList('blur(env(unknown-inset, 9px))', opts),
    parseFilterList('blur(calc(env(unknown-inset, 9px)))', opts),
  );
  assert.deepEqual(parseFilterList('blur(env(unknown-inset, 9px))', opts), [{ type: 'blur', value: 9 }]);
  assert.equal(parseFilterList('blur(env(unknown-inset))', opts), null);
  assert.equal(parseFilterList('blur(calc(env(unknown-inset)))', opts), null);
});

// CSS spec expectations for filter env() safe-area insets (47/34/21) that the
// retired JS parser honored. air_style_value_parse_filter takes no safe-area
// inset args, so the kernel resolves these to 0px today; kept as failing
// todos until the filter ABI carries the insets.
test('m925 filter env() honors viewport safe-area insets on notched viewports (round-2 P2-3)', {
  todo: 'air_style_value_parse_filter ignores viewport safeAreaInsets in filter env() — .tower/comms/findings/20270101-wk-valt-183-52103-bug-parsefilterlist-kernel-path-ignores-safe-area-insets-env-in.md',
}, () => {
  const vpWithInsets = { width: 1000, height: 800, safeAreaInsets: { top: 47, bottom: 34 } };
  const opts = { lengthCtx: { viewport: vpWithInsets } };
  const literalBlur = parseFilterList('blur(env(safe-area-inset-top))', opts);
  const calcBlur = parseFilterList('blur(calc(env(safe-area-inset-top)))', opts);
  assert.deepEqual(literalBlur, calcBlur);
  assert.deepEqual(literalBlur, [{ type: 'blur', value: 47 }]);

  const literalDs = parseFilterList('drop-shadow(env(safe-area-inset-top) env(safe-area-inset-bottom) 2px)', opts);
  const calcDs = parseFilterList('drop-shadow(calc(env(safe-area-inset-top)) calc(env(safe-area-inset-bottom)) 2px)', opts);
  assert.deepEqual(literalDs, calcDs);
  assert.deepEqual(literalDs, [{
    type: 'drop-shadow',
    offsetX: 47,
    offsetY: 34,
    blur: 2,
    color: { r: 0, g: 0, b: 0, a: 1 },
  }]);

  // camelCase viewport inset fields also match between literal and calc forms.
  const camelVp = { width: 400, height: 800, safeAreaInsetTop: 21 };
  assert.deepEqual(
    parseFilterList('blur(env(safe-area-inset-top))', { lengthCtx: { viewport: camelVp } }),
    parseFilterList('blur(calc(env(safe-area-inset-top)))', { lengthCtx: { viewport: camelVp } }),
  );
  assert.deepEqual(parseFilterList('blur(env(safe-area-inset-top))', { lengthCtx: { viewport: camelVp } }), [{ type: 'blur', value: 21 }]);
});

test('m925 env() and vw/vh filter lengths fail closed null on missing or negative viewport; zero viewport usable (round-2 P2-3)', () => {
  assert.equal(parseFilterList('blur(env(safe-area-inset-top))'), null);
  assert.equal(parseFilterList('blur(calc(env(safe-area-inset-top)))'), null);
  assert.equal(parseFilterList('blur(env(safe-area-inset-top))', { lengthCtx: {} }), null);
  assert.equal(parseFilterList('blur(calc(env(safe-area-inset-top)))', { lengthCtx: {} }), null);

  for (const badVp of [
    { width: -100, height: 800 },
    { width: 1000, height: -5 },
    { width: -100, height: -5 },
  ]) {
    const opts = { lengthCtx: { viewport: badVp } };
    assert.equal(parseFilterList('blur(env(safe-area-inset-top))', opts), null, `literal env ${badVp.width}x${badVp.height}`);
    assert.equal(parseFilterList('blur(calc(env(safe-area-inset-top) + 2px))', opts), null, `calc env ${badVp.width}x${badVp.height}`);
    assert.equal(parseFilterList('drop-shadow(env(safe-area-inset-left) 2px)', opts), null);
    assert.equal(parseFilterList('blur(1vw)', opts), null);
    assert.equal(parseFilterList('blur(1vh)', opts), null);
    assert.equal(parseFilterList('blur(calc(1vw + 2px))', opts), null);
    assert.equal(evaluateCalc('env(safe-area-inset-top)', { viewport: badVp }), null);
    assert.equal(evaluateCalc('calc(env(safe-area-inset-top) + 1px)', { viewport: badVp }), null);
  }

  // Non-finite viewport dimensions are rejected as typed INVALID_OPTIONS
  // (adapter option contract), never silently treated as a usable viewport.
  for (const badVp of [
    { width: NaN, height: 800 },
    { width: 1000, height: Infinity },
  ]) {
    const opts = { lengthCtx: { viewport: badVp } };
    assertAdapterError(
      () => parseFilterList('blur(env(safe-area-inset-top))', opts),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `non-finite viewport ${badVp.width}x${badVp.height} filter`,
    );
    assertAdapterError(
      () => evaluateCalc('env(safe-area-inset-top)', { viewport: badVp }),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `non-finite viewport ${badVp.width}x${badVp.height} evaluateCalc`,
    );
  }

  // 0x0 is a usable (non-negative finite) viewport: 1vw and env() both resolve to 0px.
  const zeroVp = { viewport: { width: 0, height: 0 } };
  assert.deepEqual(parseFilterList('blur(1vw)', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(parseFilterList('blur(env(safe-area-inset-top))', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(parseFilterList('blur(calc(env(safe-area-inset-top)))', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(evaluateCalc('env(safe-area-inset-top)', zeroVp), { value: 0, unit: 'px' });
  // evaluateCalc treats an absent viewport as the 0x0 default, unlike
  // parseFilterList which gates env()/vw/vh on a supplied usable viewport.
  assert.deepEqual(evaluateCalc('env(safe-area-inset-top)', {}), { value: 0, unit: 'px' });
});

// Base JS contract for absent-viewport env(): resolveEnvLengthPxSafe returned
// null, matching parseFilterList's fail-closed gate above. evaluateCalc now
// returns 0px; kept as a failing todo until the two entry points agree.
test('m925 evaluateCalc env() with absent viewport fails closed null (round-2 P2-3)', {
  todo: 'evaluateCalc absent-viewport env() returns 0px while parseFilterList fails closed null — .tower/comms/findings/20270101-wk-m183-fin-improve-evaluatecalc-absent-viewport-env-returns-0px-instead-of-null.md',
}, () => {
  assert.equal(evaluateCalc('env(safe-area-inset-top)', {}), null);
  assert.equal(evaluateCalc('calc(env(safe-area-inset-top) + 1px)', {}), null);
});
