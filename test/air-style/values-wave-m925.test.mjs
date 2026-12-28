import test from 'node:test';
import assert from 'node:assert/strict';

import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import {
  evaluateCalc,
  lengthUnitToEnum,
  parseClipPath,
  parseFilterList,
  parseLength,
  resolveLength,
} from '../../src/air-style/values.mjs';

const VP = { width: 1000, height: 800 };

function closeColor(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) < eps, `${k}: ${actual[k]} != ${expected[k]}`);
  }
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

test('m925 drop-shadow rem honors a supplied rootFontSize (including 0) and falls back on NaN', () => {
  const ctx20 = { lengthCtx: { rootFontSize: 20, parentFontSize: 16, viewport: VP } };
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2rem)', ctx20), [{
    type: 'drop-shadow', offsetX: 20, offsetY: 40, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(2rem)', ctx20), [{ type: 'blur', value: 40 }]);
  assert.deepEqual(
    parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: 0 } }),
    [{ type: 'drop-shadow', offsetX: 0, offsetY: 0, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
  assert.deepEqual(
    parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: NaN } }),
    [{ type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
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
// ch unit: distinct parse, stable enum, measured resolution (M920 #16, M925)
// ---------------------------------------------------------------------------

test('m925 ch roundtrips through parseLength and keeps every existing UNIT index', () => {
  assert.deepEqual(parseLength('12ch'), { value: 12, unit: 'ch' });
  assert.deepEqual(parseLength('2CH'), { value: 2, unit: 'ch' });
  // Frozen 80-word ABI: existing indices must not renumber; ch has no slot.
  assert.equal(lengthUnitToEnum('px'), UNIT.PX);
  assert.equal(UNIT.PX, 0);
  assert.equal(lengthUnitToEnum('%'), UNIT.PCT);
  assert.equal(UNIT.PCT, 1);
  assert.equal(lengthUnitToEnum('auto'), UNIT.AUTO);
  assert.equal(UNIT.AUTO, 2);
  assert.equal(lengthUnitToEnum('em'), UNIT.EM);
  assert.equal(UNIT.EM, 3);
  assert.equal(lengthUnitToEnum('rem'), UNIT.REM);
  assert.equal(UNIT.REM, 4);
  assert.equal(lengthUnitToEnum('vw'), UNIT.VW);
  assert.equal(UNIT.VW, 5);
  assert.equal(lengthUnitToEnum('vh'), UNIT.VH);
  assert.equal(UNIT.VH, 6);
  assert.equal(lengthUnitToEnum('none'), UNIT.NONE);
  assert.equal(UNIT.NONE, 7);
  assert.equal(lengthUnitToEnum('ch'), null);
  assert.equal(lengthUnitToEnum('CH'), null);
  // P2-5(a): case-insensitive units (mirrors parseLength lowercasing).
  assert.equal(lengthUnitToEnum('PX'), UNIT.PX);
  assert.equal(lengthUnitToEnum('Rem'), UNIT.REM);
  assert.equal(lengthUnitToEnum('VW'), UNIT.VW);
  assert.equal(lengthUnitToEnum('NONE'), UNIT.NONE);
  assert.equal(lengthUnitToEnum('pt'), null);
  assert.equal(lengthUnitToEnum(''), null);
  assert.equal(lengthUnitToEnum(null), null);
  assert.equal(lengthUnitToEnum(undefined), null);
});

test('m925 ch resolution uses the measured advance and otherwise falls back to 0.5em', () => {
  const len = parseLength('2ch');
  assert.equal(resolveLength(len, { parentFontSize: 20, chAdvancePx: 9 }), 18);
  assert.equal(resolveLength(len, { parentFontSize: 20, glyphAdvance: () => 7 }), 14);
  assert.equal(resolveLength(len, { parentFontSize: 20 }), 20);
  assert.equal(resolveLength(len, {}), 16);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20, chAdvancePx: 9 }), { value: 28, unit: 'px' });
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: { chAdvancePx: 9, parentFontSize: 20 } }), [{
    type: 'drop-shadow', offsetX: 18, offsetY: 9, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 8, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

test('m925 ch resolution never yields NaN or a negative base on hostile contexts', () => {
  const len = parseLength('2ch');
  for (const ctx of [
    { parentFontSize: NaN },
    { parentFontSize: Infinity },
    { parentFontSize: -10 },
    { parentFontSize: 'bogus' },
    { chAdvancePx: NaN, parentFontSize: 20 },
    { chAdvancePx: -3, parentFontSize: 20 },
    { chAdvance: () => NaN, parentFontSize: 20 },
    { chAdvance: () => { throw new Error('no metrics'); }, parentFontSize: 20 },
  ]) {
    let out;
    assert.doesNotThrow(() => { out = resolveLength(len, ctx); });
    assert.ok(Number.isFinite(out) && out >= 0, `${JSON.stringify(ctx)} -> ${out}`);
  }
  assert.equal(resolveLength(len, { parentFontSize: NaN }), 16);
  assert.equal(resolveLength(len, { parentFontSize: -10 }), 16);
  assert.equal(resolveLength({ value: NaN, unit: 'ch' }, { parentFontSize: 20 }), null);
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

test('m925 self-referential ch context resolves via fallback without stack churn (P2-3)', () => {
  const len = parseLength('2ch');
  const selfCtx = { parentFontSize: 20 };
  selfCtx.font = selfCtx;
  selfCtx.metrics = selfCtx;
  const t0 = Date.now();
  let out;
  assert.doesNotThrow(() => { out = resolveLength(len, selfCtx); });
  const elapsed = Date.now() - t0;
  assert.equal(out, 20);
  assert.ok(elapsed < 50, `self-referential probe took ${elapsed}ms`);
  // A long chain of distinct nested objects is also bounded by the depth cap.
  let chain = { parentFontSize: 20 };
  const head = chain;
  for (let i = 0; i < 200; i += 1) {
    const next = { font: chain };
    chain = next;
  }
  assert.doesNotThrow(() => { out = resolveLength(len, chain); });
  // The depth cap stops the probe before the deep parentFontSize, so the
  // top-level 16px default applies.
  assert.equal(out, 16);
  void head;
});

// ---------------------------------------------------------------------------
// Scientific notation lengths (M925 clip-path / parseLength)
// ---------------------------------------------------------------------------

test('m925 parseLength accepts scientific notation without breaking unit-led tokens', () => {
  assert.deepEqual(parseLength('1e2px'), { value: 100, unit: 'px' });
  assert.deepEqual(parseLength('1.5e-1rem'), { value: 0.15, unit: 'rem' });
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
// Hostile inputs: never throw, fail closed (module never-throws contract)
// ---------------------------------------------------------------------------

test('m925 hostile length contexts and huge strings never throw', () => {
  const evilCtx = {};
  Object.defineProperty(evilCtx, 'parentFontSize', { get() { throw new Error('boom'); } });
  let out;
  assert.doesNotThrow(() => { out = resolveLength(parseLength('2ch'), evilCtx); });
  assert.equal(out, 16);

  const evilValueOf = { parentFontSize: { valueOf() { throw new Error('vo'); } } };
  assert.doesNotThrow(() => { out = resolveLength(parseLength('2ch'), evilValueOf); });
  assert.equal(out, 16);

  const evilOpts = {};
  Object.defineProperty(evilOpts, 'lengthCtx', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => { out = parseFilterList('blur(1rem)', evilOpts); });
  assert.deepEqual(out, [{ type: 'blur', value: 16 }]);

  const evilColor = { currentColor: {} };
  Object.defineProperty(evilColor.currentColor, 'r', { get() { throw new Error('no'); } });
  assert.doesNotThrow(() => { out = parseFilterList('drop-shadow(1px 2px)', evilColor); });
  assert.deepEqual(out, [{
    type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);

  assert.doesNotThrow(() => { out = parseFilterList(`blur(${'1'.repeat(100000)}px)`); });
  assert.equal(out, null);
  assert.doesNotThrow(() => { out = parseClipPath(`polygon(${'0 0,'.repeat(5000)} 1px 1px)`); });
  assert.ok(out === null || out.type === 'polygon');
  if (out) assert.ok(out.points.every((p) => Number.isFinite(p.x.value) && Number.isFinite(p.y.value)));
});

test('m925 non-string and malformed inputs fail closed without throwing', () => {
  for (const bad of [null, undefined, 42, {}, [], '', '   ']) {
    assert.doesNotThrow(() => {
      assert.equal(parseFilterList(bad), null);
      assert.equal(parseClipPath(bad), null);
      assert.equal(parseLength(bad), null);
    });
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
// Round-2 P2-1: ch measurement callbacks keep their receiver (`this === ctx`)
// ---------------------------------------------------------------------------

test('m925 chAdvance/glyphAdvance methods run with this bound to their owning context (round-2 P2-1)', () => {
  const len = parseLength('2ch');
  // Reviewer probe: top-level chAdvance reads this.parentFontSize -> 12 per ch -> 24px for 2ch.
  const direct = {
    parentFontSize: 20,
    chAdvance() { return this.parentFontSize * 0.6; },
  };
  assert.equal(resolveLength(len, direct), 24);
  assert.deepEqual(evaluateCalc('calc(2ch)', direct), { value: 24, unit: 'px' });
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: direct }), [{
    type: 'drop-shadow', offsetX: 24, offsetY: 12, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);

  // Nested ctx.font.chAdvance and ctx.metrics.glyphAdvance must also bind `this`
  // to the nested object (where fontSize/parentFontSize lives), not the root ctx.
  const nestedFont = {
    parentFontSize: 20,
    font: {
      parentFontSize: 20,
      fontSize: 20,
      chAdvance() { return this.parentFontSize * 0.6; },
    },
  };
  assert.equal(resolveLength(len, nestedFont), 24);

  const nestedMetrics = {
    parentFontSize: 16,
    metrics: {
      parentFontSize: 20,
      glyphAdvance() { return this.parentFontSize * 0.6; },
    },
  };
  assert.equal(resolveLength(len, nestedMetrics), 24);
  assert.deepEqual(evaluateCalc('calc(2ch)', nestedMetrics), { value: 24, unit: 'px' });

  // A method throwing because `this` lacks a field still falls back safely.
  const throwingMethod = {
    parentFontSize: 20,
    chAdvance() { return this.missing.deep * 2; },
  };
  assert.equal(resolveLength(len, throwingMethod), 20);
});

// ---------------------------------------------------------------------------
// Round-2 P2-2: never-throws on hostile ctx getters / Proxies
// ---------------------------------------------------------------------------

function throwingProxy(label) {
  return new Proxy({}, {
    get() { throw new Error(`${label} get`); },
    getOwnPropertyDescriptor() { throw new Error(`${label} gopd`); },
    ownKeys() { throw new Error(`${label} ownKeys`); },
    has() { throw new Error(`${label} has`); },
  });
}

test('m925 evaluateCalc never throws on hostile ctx getters or Proxies (round-2 P2-2)', () => {
  // Reviewer probes (threw 'boom' / 'vp boom' / 'proxy' before fix):
  const parentThrow = { get parentFontSize() { throw new Error('boom'); } };
  const vpThrow = { get viewport() { throw new Error('vp boom'); } };
  const proxyThrow = throwingProxy('proxy');
  assert.doesNotThrow(() => evaluateCalc('calc(2em)', parentThrow));
  assert.deepEqual(evaluateCalc('calc(2em)', parentThrow), { value: 32, unit: 'px' });
  assert.doesNotThrow(() => evaluateCalc('calc(1vw)', vpThrow));
  assert.deepEqual(evaluateCalc('calc(1vw)', vpThrow), { value: 0, unit: 'px' });
  assert.doesNotThrow(() => evaluateCalc('calc(1px)', proxyThrow));
  assert.deepEqual(evaluateCalc('calc(1px)', proxyThrow), { value: 1, unit: 'px' });

  // Also rootFontSize / percentBase / valueOf-throwing objects / env() branch.
  assert.deepEqual(
    evaluateCalc('calc(1rem + 2px)', { get rootFontSize() { throw new Error('root boom'); } }),
    { value: 18, unit: 'px' },
  );
  assert.deepEqual(
    evaluateCalc('calc(50% + 2px)', { get percentBase() { throw new Error('pct boom'); }, viewport: { width: 400 } }),
    { value: 202, unit: 'px' },
  );
  assert.deepEqual(
    evaluateCalc('calc(1vw)', { viewport: { get width() { throw new Error('w boom'); }, height: 500 } }),
    { value: 0, unit: 'px' },
  );
  assert.deepEqual(
    evaluateCalc('calc(1em + 1px)', { parentFontSize: { valueOf() { throw new Error('vo'); } } }),
    { value: 17, unit: 'px' },
  );
  assert.doesNotThrow(() => evaluateCalc('calc(env(safe-area-inset-top) + 2px)', proxyThrow));
  assert.equal(evaluateCalc('calc(env(safe-area-inset-top) + 2px)', proxyThrow), null);

  // Deeply nested parentheses never leak a stack RangeError.
  const deep = `calc(${ '('.repeat(20000) }1px${ ')'.repeat(20000) })`;
  assert.doesNotThrow(() => evaluateCalc(deep, {}));
  assert.equal(evaluateCalc(deep, {}), null);
});

test('m925 resolveLength calc and parseFilterList never throw on hostile Proxy lengthCtx (round-2 P2-2)', () => {
  const proxyThrow = throwingProxy('proxy');
  // resolveLengthInner calc path previously spread `{ ...ctx }`.
  assert.doesNotThrow(() => resolveLength(parseLength('calc(1rem + 2px)'), proxyThrow));
  assert.equal(resolveLength(parseLength('calc(1rem + 2px)'), proxyThrow), 18);

  // An unrelated own enumerable getter on ctx must not fire on calc() resolution.
  let unrelatedHits = 0;
  const withUnrelatedTrap = {
    parentFontSize: 20,
    get unrelated() { unrelatedHits += 1; throw new Error('unrelated getter'); },
  };
  assert.equal(resolveLength(parseLength('calc(1em + 1px)'), withUnrelatedTrap), 21);
  assert.equal(unrelatedHits, 0);

  // Reviewer probes: parseFilterList non-length calc paths (brightness/contrast/hue-rotate).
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
    let out;
    assert.doesNotThrow(() => { out = parseFilterList(expr, { lengthCtx: proxyThrow }); }, expr);
    assert.equal(out, null, expr);
  }

  // Hostile viewport getters on lengthCtx for literal and calc viewport lengths.
  const evilVpProxy = new Proxy({}, { get() { throw new Error('vp proxy'); } });
  const lengthCtxVpProxy = { get viewport() { throw new Error('vp getter'); } };
  assert.doesNotThrow(() => parseFilterList('blur(1vw)', { lengthCtx: lengthCtxVpProxy }));
  assert.equal(parseFilterList('blur(1vw)', { lengthCtx: lengthCtxVpProxy }), null);
  assert.doesNotThrow(() => parseFilterList('blur(1vw)', { lengthCtx: { viewport: evilVpProxy } }));
  assert.equal(parseFilterList('blur(1vw)', { lengthCtx: { viewport: evilVpProxy } }), null);

  // opts Proxy throwing on lengthCtx/currentColor is also contained.
  const optsProxy = new Proxy({}, { get() { throw new Error('opts proxy'); } });
  assert.doesNotThrow(() => parseFilterList('blur(1rem)', optsProxy));
  assert.deepEqual(parseFilterList('blur(1rem)', optsProxy), [{ type: 'blur', value: 16 }]);
});

// ---------------------------------------------------------------------------
// Round-2 P2-3: literal env() == calc(env()) in filters + usable viewport gate
// ---------------------------------------------------------------------------

test('m925 literal env() and calc(env()) filter lengths resolve identically with usable viewport (round-2 P2-3)', () => {
  const vpWithInsets = { width: 1000, height: 800, safeAreaInsets: { top: 47, bottom: 34 } };
  const vpNoInsets = { width: 1000, height: 800 };

  for (const vp of [vpWithInsets, vpNoInsets]) {
    const opts = { lengthCtx: { viewport: vp } };
    const literalBlur = parseFilterList('blur(env(safe-area-inset-top))', opts);
    const calcBlur = parseFilterList('blur(calc(env(safe-area-inset-top)))', opts);
    assert.deepEqual(literalBlur, calcBlur);
    assert.deepEqual(literalBlur, [{ type: 'blur', value: vp === vpWithInsets ? 47 : 0 }]);

    const literalDs = parseFilterList('drop-shadow(env(safe-area-inset-top) env(safe-area-inset-bottom) 2px)', opts);
    const calcDs = parseFilterList('drop-shadow(calc(env(safe-area-inset-top)) calc(env(safe-area-inset-bottom)) 2px)', opts);
    assert.deepEqual(literalDs, calcDs);
    assert.deepEqual(literalDs, [{
      type: 'drop-shadow',
      offsetX: vp === vpWithInsets ? 47 : 0,
      offsetY: vp === vpWithInsets ? 34 : 0,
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
  }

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
    { width: NaN, height: 800 },
    { width: 1000, height: Infinity },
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
    assert.equal(evaluateCalc('env(safe-area-inset-top)', {}), null);
  }

  // 0x0 is a usable (non-negative finite) viewport: 1vw and env() both resolve to 0px.
  const zeroVp = { viewport: { width: 0, height: 0 } };
  assert.deepEqual(parseFilterList('blur(1vw)', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(parseFilterList('blur(env(safe-area-inset-top))', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(parseFilterList('blur(calc(env(safe-area-inset-top)))', { lengthCtx: zeroVp }), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(evaluateCalc('env(safe-area-inset-top)', zeroVp), { value: 0, unit: 'px' });
});
