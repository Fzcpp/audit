// M802: field-mapper follow-ups after M778.
//
// M778 closed the color-mix srgb-linear/nesting/box-shadow gaps and left
// gradient stop positions with var()/calc() as follow-up 2 ("needs ctx base
// plumbing"). Since then air-style M770
// (test/air-style/m770-color-mix-clip-followups.test.mjs) taught its
// parseColorMix to accept calc()/clamp()/min()/max() percentage operands.
// Probing field-mapper against that oracle found three concrete gaps, all
// fixed here:
//
// 1. color-mix() percentage operands written as math expressions
//    (`red calc(20% + 30%)`) fell through to the color path and threw
//    "side has two colors". They now resolve with air-style parity
//    (percentage-dimensioned math only; length/bare-number math rejects).
//    calc() inside rgb()/hsl()/lab()… channels rejects in BOTH parsers and
//    stays rejected here (pinned below as a deliberate divergence guard).
// 2. Gradient stop positions reject var()/calc() even when a ctx with
//    vars is supplied, and packLinearGradientRow dropped the caller's ctx
//    before parsing so var() color stops threw before the spec-build ctx
//    could apply. Stop positions now keep var()/math tokens symbolic at
//    parse time (posKind 'calc') and resolve at spec-build time against
//    the gradient-line length (the % base), with em/rem/vw/vh terms taken
//    from ctx bases. pack/spec/compileStyleDelta thread their ctx into
//    the parse step.
// 3. box-shadow calc() length tokens were misrouted to parseColor and
//    threw "unsupported or invalid CSS color". They now evaluate against
//    the ctx bases like every other length (air-style needs a lengthCtx
//    for the same inputs).
//
// parseLengthPx gains the same opt-in: calc() evaluates only when the
// caller supplied an explicit resolution base (percentBasePx/fontSizePx/
// rootPx/viewport…); bare calls keep the historical throwing contract.
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseColor, parseLengthPx, evaluateCalc, missingCalcBase } from '../../src/field-mapper/values.mjs';
import { parseColor as parseAirStyleColor, parseShadowList as parseAirShadowList, evaluateCalc as evaluateAirCalc } from '../../src/air-style/values.mjs';
import { parseLinearGradient, packLinearGradientRow, linearGradientSpec, GradientParamTable } from '../../src/field-mapper/gradient-params.mjs';
import { GRADIENT_SLOTS } from '../../prototypes/batch/param-table.mjs';
import { getCssFieldDescriptor } from '../../src/field-mapper/vec-layout.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';

function assertRgbaClose(actual, expected, eps = 1e-9) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `channel[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

function assertMixParityWithAirStyle(css) {
  const expected = parseAirStyleColor(css, null);
  assert.ok(expected, `air-style oracle parses ${css}`);
  assertRgbaClose(parseColor(css), [expected.r, expected.g, expected.b, expected.a]);
}

test('M802 evaluateCalc mirrors air-style evaluateCalc on shared expressions', () => {
  // Every base supplied: air-style's default-filling and field-mapper's
  // per-term gating agree. With bases absent they diverge deliberately —
  // pinned in the round-2 test below.
  const vp = { viewport: { width: 800, height: 2000 }, parentFontSize: 16, rootFontSize: 16, percentBase: 800 };
  for (const expr of [
    'calc(10px + 2px)', 'calc((2px + 3px) * 2 - 4px)', 'calc(2 * 3)',
    'calc(10px / 2)', 'calc(2em + 1rem)', 'calc(1vw + 2vh)', 'calc(50% - 10px)',
    'calc(100% / 3)', 'clamp(10%, 50%, 90%)', 'min(80%, 60%)', 'max(1px, 2px)',
  ]) {
    assert.deepEqual(evaluateCalc(expr, vp), evaluateAirCalc(expr, vp), expr);
  }
  for (const bad of ['', 'calc(', 'calc(1px +)', 'calc(1px + 2)', 'calc(2px * 3px)', 'calc(2px / 0)', 'unknown(1px)', 'calc(var(--x))', 'calc(1px) trailing', 'clamp(1px, 2px)', 'min(1px, 2)', 'calc(1pt)', 'calc(1px ** 2)']) {
    assert.equal(evaluateCalc(bad, vp), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('M802 color-mix percentage accepts calc()/clamp()/min()/max() with air-style parity', () => {
  for (const css of [
    'color-mix(in srgb, red calc(30%), blue)',
    'color-mix(in srgb, red calc(15% * 2), blue)',
    'color-mix(in srgb, red calc(50% / 2), blue)',
    'color-mix(in srgb, red calc(20% + 30%), blue)',
    'color-mix(in srgb, red clamp(10%, 30%, 90%), blue)',
    'color-mix(in srgb, red min(40%, 30%), blue)',
    'color-mix(in srgb, red max(10%, 30%), blue)',
    'color-mix(in srgb, calc(30%) red, blue)',
    'color-mix(in srgb, red 20%, blue calc(10% + 20%))',
    'color-mix(in srgb-linear, red calc(100% / 3), blue)',
    'color-mix(in srgb, rgba(255,0,0,0.5) calc(25% + 25%), blue)',
  ]) assertMixParityWithAirStyle(css);
  assertRgbaClose(parseColor('color-mix(in srgb, red calc(20% + 30%), blue)'), [0.5, 0, 0.5, 1]);
  assertRgbaClose(parseColor('color-mix(in srgb, red min(80%, 60%), blue)'), [0.6, 0, 0.4, 1]);
});

test('M802 color-mix percentage rejects non-percentage math (air-style null parity)', () => {
  for (const css of [
    'color-mix(in srgb, red calc(30), blue)',
    'color-mix(in srgb, red calc(30% * 2px), blue)',
    'color-mix(in srgb, red calc(30px), blue)',
    'color-mix(in srgb, red calc(1em), blue)',
    'color-mix(in srgb, red calc(30% + 5px), blue)',
    'color-mix(in srgb, red calc(-30%), blue)',
    'color-mix(in srgb, red calc(30% +), blue)',
  ]) {
    assert.equal(parseAirStyleColor(css, null), null, `oracle rejects ${css}`);
    assert.throws(() => parseColor(css), RangeError, `field-mapper rejects ${css}`);
  }
});

test('M802 color-mix math percentage resolves var() inside calc via ctx', () => {
  assertRgbaClose(
    parseColor('color-mix(in srgb, red calc(var(--p)), blue)', { vars: { '--p': '25%' } }),
    [0.25, 0, 0.75, 1],
  );
  assertRgbaClose(
    parseColor('color-mix(in srgb, red calc(var(--p) + 5%), blue)', { vars: { '--p': '20%' } }),
    [0.25, 0, 0.75, 1],
  );
  // Unresolved var keeps the throwing contract.
  assert.throws(() => parseColor('color-mix(in srgb, red calc(var(--missing)), blue)'), /var\(--missing\)/);
});

test('M802 calc() inside color channels still rejects in both parsers', () => {
  for (const css of [
    'rgb(calc(255) 0 0)',
    'rgb(255 0 0 / calc(0.5))',
    'hsl(120 50% 50% / calc(50%))',
    'hwb(120 calc(10%) 20%)',
    'lab(50% 20 -30 / calc(50%))',
    'oklch(0.5 0.1 120 / calc(50%))',
    'color(srgb 1 0 0 / calc(0.5))',
    'color-mix(in srgb, rgb(calc(255) 0 0), blue)',
  ]) {
    assert.equal(parseAirStyleColor(css, null), null, `oracle rejects ${css}`);
    assert.throws(() => parseColor(css), RangeError, `field-mapper rejects ${css}`);
  }
});

test('M802 parseLengthPx evaluates calc() per-term against supplied bases', () => {
  assert.equal(parseLengthPx('calc(100% - 10px)', { percentBasePx: 200 }), 190);
  assert.equal(parseLengthPx('calc(2px + 3px)', { fontSizePx: 16 }), 5);
  assert.equal(parseLengthPx('calc(1em + 1rem)', { fontSizePx: 10, rootPx: 20 }), 30);
  assert.equal(parseLengthPx('min(10px, 20px)', { percentBasePx: 100 }), 10);
  assert.equal(parseLengthPx('calc(var(--w) + 10px)', { vars: { '--w': '25%' }, percentBasePx: 400 }), 110);
  // Bare calls (no bases) keep the historical throwing contract.
  assert.throws(() => parseLengthPx('calc(100% - 10px)'), /percentBasePx/);
  assert.throws(() => parseLengthPx('calc(30)'), /calc\(\)/);
  assert.throws(() => parseLengthPx('calc(30)', { percentBasePx: 100 }), /calc\(\)/, 'bare-number calc is not a length');
  // A caller-supplied resolveCalc still wins.
  assert.equal(parseLengthPx('calc(2px + 3px)', { resolveCalc: () => '42px' }), 42);
});

test('M802 round 2: calc() never invents an unsupplied base (p2-1/p2-3)', () => {
  // One unrelated base must not unlock terms that need another base; the
  // calc() forms used to zero-fill (50% -> 0, 1em -> 16) instead of
  // throwing like the bare-token paths do.
  assert.throws(() => parseLengthPx('calc(50% + 10px)', { fontSizePx: 16 }), /ctx\.percentBasePx/);
  assert.throws(() => parseLengthPx('calc(1rem)', { fontSizePx: 16 }), /ctx\.rootPx/);
  assert.throws(() => parseLengthPx('calc(1em)', { percentBasePx: 200 }), /ctx\.fontSizePx/);
  assert.throws(() => parseLengthPx('calc(1vw)', { percentBasePx: 200 }), /ctx\.viewportWidthPx/);
  assert.throws(() => parseLengthPx('calc(1vh)', { percentBasePx: 200 }), /ctx\.viewportHeightPx/);
  // px-only expressions need no base at all.
  assert.equal(parseLengthPx('calc(2px + 3px)'), 5);
  assert.deepEqual(evaluateCalc('calc(2px + 3px)', {}), { value: 5, unit: 'px' });
  // Direct evaluator: absent base fails with null; % has no vw fallback.
  assert.equal(evaluateCalc('calc(1em)', {}), null);
  assert.equal(evaluateCalc('calc(50%)', { viewportWidthPx: 800 }), null);
  assert.deepEqual(evaluateCalc('calc(50%)', { percentBasePx: 200 }), { value: 100, unit: 'px' });
  assert.deepEqual(missingCalcBase('calc(1em + 5%)', { fontSizePx: 16 }), { unit: '%', ctxName: 'percentBasePx' });
  assert.equal(missingCalcBase('calc(2px + 3px)', {}), null);
  // The shared-expressions parity test above runs with every base supplied,
  // so air-style's default-filling still matches there; with only a
  // viewport the font terms now diverge deliberately (air invents 16px).
  assert.equal(evaluateCalc('calc(2em + 1rem)', { viewport: { width: 800, height: 2000 } }), null);
  assert.deepEqual(evaluateAirCalc('calc(2em + 1rem)', { viewport: { width: 800, height: 2000 } }), { value: 48, unit: 'px' });
});

test('M802 round 2: box-shadow calc() terms without a base reject (p2-1)', () => {
  const desc = getCssFieldDescriptor('box-shadow');
  assert.deepEqual(desc.transformValue('calc(2px + 3px) 4px red', {}), [
    { offsetX: 5, offsetY: 4, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false },
  ]);
  assert.throws(() => desc.transformValue('calc(5% + 2px) 2px red', {}), /calc\(5% \+ 2px\)/);
  assert.throws(() => desc.transformValue('calc(1em) 2px red', {}), /calc\(1em\)/);
  assert.throws(() => desc.transformValue('calc(1vw) 2px red', {}), /calc\(1vw\)/);
  assert.throws(() => desc.transformValue('calc(50%) 2px red', { fontSizePx: 16 }), /calc\(50%\)/);
  assert.throws(() => desc.transformValue('calc(50%) 2px red', { viewportWidthPx: 800 }), /calc\(50%\)/);
  assert.equal(desc.transformValue('calc(5% + 2px) 2px red', { percentBasePx: 200 })[0].offsetX, 12);
});

test('M802 round 2: gradient calc() stops throw on missing bases like var() stops (p2-2)', () => {
  const at = (css, opts) => linearGradientSpec(css, null, opts).stops.map((s) => s.pos);
  assert.throws(
    () => at('linear-gradient(90deg, red calc(2vw), blue)', { box: [100, 100] }),
    /ctx\.viewportWidthPx/,
  );
  assert.throws(
    () => at('linear-gradient(90deg, red calc(1em), blue)', { box: [100, 100] }),
    /ctx\.fontSizePx/,
  );
  // Same material outcomes for calc() and var() spellings of one value.
  assert.throws(
    () => at('linear-gradient(90deg, red var(--p), blue)', { box: [100, 100], ctx: { vars: { '--p': '2vw' } } }),
    /viewport base/,
  );
  assert.deepEqual(
    at('linear-gradient(90deg, red calc(2vw), blue)', { box: [100, 100], ctx: { viewportWidthPx: 800 } }),
    [16, 100],
  );
  assert.deepEqual(
    at('linear-gradient(90deg, red calc(50%), blue)', { box: [100, 100] }),
    [50, 100],
  );
  assert.throws(
    () => at('linear-gradient(90deg, red var(--p), blue)', { box: [100, 100], ctx: { vars: { '--p': '1em' } } }),
    /ctx\.fontSizePx/,
  );
});

test('M802 round 2: evaluateCalc depth-caps deep nesting instead of overflowing (p2-5)', () => {
  const deep = `calc(${'('.repeat(5000)}1px${')'.repeat(5000)})`;
  assert.equal(evaluateCalc(deep, {}), null);
  const shallow = `calc(${'('.repeat(20)}1px${')'.repeat(20)})`;
  assert.deepEqual(evaluateCalc(shallow, {}), { value: 1, unit: 'px' });
  // Callers surface the null as their usual clean throw, not a RangeError.
  assert.throws(() => parseLengthPx(deep), /length: unresolved calc\(\)/);
});

test('M802 gradient calc stop positions resolve against the gradient-line length', () => {
  const spec100 = linearGradientSpec('linear-gradient(90deg, red calc(20% + 30%), blue)', null, { box: [100, 100] });
  assert.deepEqual(spec100.stops.map((s) => s.pos), [50, 100]);
  const spec200 = linearGradientSpec('linear-gradient(90deg, red calc(20% + 30%), blue)', null, { box: [200, 100] });
  assert.deepEqual(spec200.stops.map((s) => s.pos), [100, 200]);
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red calc(10px + 5px), blue)', null, { box: [100, 100] }).stops.map((s) => s.pos),
    [15, 100],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red calc(100% - 10px), blue)', null, { box: [100, 100] }).stops.map((s) => s.pos),
    [90, 100],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red clamp(10%, 50%, 90%), blue)', null, { box: [100, 100] }).stops.map((s) => s.pos),
    [50, 100],
  );
  // Encoded row is bit-identical to the equivalent literal stop.
  const packedCalc = packLinearGradientRow('linear-gradient(90deg, red calc(20% + 30%), blue)', null, { box: [100, 100] });
  const packedLit = packLinearGradientRow('linear-gradient(90deg, red 50%, blue)', null, { box: [100, 100] });
  assert.deepEqual([...packedCalc], [...packedLit]);
});

test('M802 gradient var() stop positions resolve via ctx (%, px, calc-wrapped, em)', () => {
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red var(--p), blue)', null, { box: [200, 100], ctx: { vars: { '--p': '25%' } } }).stops.map((s) => s.pos),
    [50, 200],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red var(--p), blue)', null, { box: [200, 100], ctx: { vars: { '--p': '30px' } } }).stops.map((s) => s.pos),
    [30, 200],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red calc(var(--p)), blue)', null, { box: [200, 100], ctx: { vars: { '--p': '10%' } } }).stops.map((s) => s.pos),
    [20, 200],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red var(--p), blue)', null, { box: [100, 100], ctx: { vars: { '--p': '1em' }, fontSizePx: 20 } }).stops.map((s) => s.pos),
    [20, 100],
  );
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red calc(1em), blue)', null, { box: [100, 100], ctx: { fontSizePx: 20 } }).stops.map((s) => s.pos),
    [20, 100],
  );
  assert.throws(
    () => linearGradientSpec('linear-gradient(90deg, red var(--nope), blue)', null, { box: [100, 100] }),
    /var\(--nope\)/,
  );
  assert.throws(
    () => linearGradientSpec('linear-gradient(90deg, red calc(30), blue)', null, { box: [100, 100] }),
    /calc\(30\)/,
    'bare-number calc is not a stop position',
  );
});

test('M802 gradient deferred positions keep symbolic parse shape and interpolate/clamp', () => {
  const parsed = parseLinearGradient('linear-gradient(red calc(20% + 30%), blue)');
  assert.equal(parsed.stops[0].posKind, 'calc');
  assert.equal(parsed.stops[0].posRaw, 'calc(20% + 30%)');
  assert.equal(parsed.stops[0].pos, null);
  // Double-position stop with a calc first position expands like literals.
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red calc(10% + 10%) 30%, blue)', null, { box: [100, 100] }).stops.map((s) => s.pos),
    [20, 30, 100],
  );
  // Out-of-order calc positions clamp monotonically like literal stops.
  assert.deepEqual(
    linearGradientSpec('linear-gradient(90deg, red 80%, lime calc(20%), blue)', null, { box: [100, 100] }).stops.map((s) => s.pos),
    [80, 80, 100],
  );
  // Repeating gradients take the resolved span as the repeat period.
  const rep = linearGradientSpec('repeating-linear-gradient(90deg, red 0%, blue calc(25%))', null, { box: [100, 100] });
  assert.equal(rep.repeat, 25);
  assert.equal(rep.kind, 1);
});

test('M802 pack/spec thread ctx into parse so var() color stops resolve', () => {
  const byResolverCtx = packLinearGradientRow(
    'linear-gradient(var(--c) 20%, blue)',
    { currentColor: undefined, vars: { '--c': '#00ff00' } },
    { box: [100, 100] },
  );
  assert.equal(byResolverCtx[GRADIENT_SLOTS.stopBase + 1], 1);
  assert.equal(byResolverCtx[GRADIENT_SLOTS.stopBase + 4], 20);
  const byOptionsCtx = linearGradientSpec(
    'linear-gradient(var(--c) 20%, blue)',
    undefined,
    { box: [100, 100], ctx: { vars: { '--c': '#00ff00' } } },
  );
  assert.deepEqual(byOptionsCtx.stops[0].color, [0, 1, 0, 1]);
  assert.equal(byOptionsCtx.stops[0].pos, 20);
  // Without any ctx the historical unresolved-var error still throws.
  assert.throws(
    () => packLinearGradientRow('linear-gradient(var(--c) 20%, blue)', undefined, { box: [100, 100] }),
    /var\(--c\)/,
  );
  // compileStyleDelta forwards its ctx (vars + box) end to end.
  const table = new GradientParamTable(4);
  const compiled = compileStyleDelta(
    { 'background-image': 'linear-gradient(to right, var(--c) var(--p), blue)' },
    { gradientTable: table, vars: { '--c': '#00ff00', '--p': '25%' }, box: [200, 100] },
  );
  assert.equal(compiled.paramRows.length, 1);
  assert.equal(compiled.paramRows[0].paramRow, 0);
  const row = table.getRow(0);
  assert.equal(row[GRADIENT_SLOTS.stopBase + 1], 1);
  assert.equal(row[GRADIENT_SLOTS.stopBase + 4], 50);
});

test('M802 box-shadow calc() lengths evaluate against ctx bases', () => {
  const desc = getCssFieldDescriptor('box-shadow');
  assert.deepEqual(desc.transformValue('calc(2px + 3px) 4px red', {}), [
    { offsetX: 5, offsetY: 4, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false },
  ]);
  assert.equal(desc.transformValue('calc(1em) 2px red', { fontSizePx: 16 })[0].offsetX, 16);
  assert.equal(desc.transformValue('clamp(1px, 5px, 3px) 2px red', {})[0].offsetX, 3);
  assert.equal(desc.transformValue('calc(var(--x)) 2px red', { vars: { '--x': '3px' } })[0].offsetX, 3);
  assert.equal(desc.transformValue('calc(5% + 2px) 2px red', { percentBasePx: 200 })[0].offsetX, 12);
  // air-style resolves the same inputs with an equivalent lengthCtx.
  const airCalc = parseAirShadowList('calc(1em) 2px red', { lengthCtx: { parentFontSize: 16, rootFontSize: 16, percentBase: 0, viewport: { width: 0, height: 0 } } });
  assert.equal(airCalc[0].offsetX, 16);
  const airCalcPct = parseAirShadowList('calc(5% + 2px) 2px red', { lengthCtx: { percentBase: 200, viewport: { width: 0, height: 0 } } });
  assert.equal(airCalcPct[0].offsetX, 12);
  // Bare-number math and unresolved percentages keep throwing.
  assert.throws(() => desc.transformValue('calc(30) 2px red', {}), /calc\(30\)/);
  assert.throws(() => desc.transformValue('10% 2px red', {}), /percentBasePx/);
  // End to end through compileStyleDelta: parsed layers reach shadowWriter.
  const seen = [];
  compileStyleDelta(
    { 'box-shadow': 'calc(2px + 3px) 4px rgba(0,0,0,0.5)' },
    { shadowWriter: (raw, parsed) => { seen.push(parsed); return []; } },
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0].offsetX, 5);
});
