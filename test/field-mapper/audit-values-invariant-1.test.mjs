// M1132: field-mapper values invariant hardening regressions.
// Each test below pins a hardening fix in src/field-mapper/values.mjs that
// failed on the pre-hardening code (mutation-checked by temporarily
// restoring the original file). Valid-input behaviour is pinned alongside
// so the hardening cannot silently narrow the documented contract.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NAMED_COLORS,
  normalizeNewlines,
  toFiniteNumber,
  extractFunctionCall,
  splitTopLevel,
  splitTopLevelWords,
  splitWhitespaceTopLevel,
  missingCalcBase,
  evaluateCalc,
  hasOnlyPercentageMathTerms,
  parseColor,
  resolveCssVars,
  parseLengthPx,
  parseOpacity,
  normalizeCssPropertyName,
  stripImportant,
  parseQuadTokens,
  expandQuadTokens,
} from '../../src/field-mapper/values.mjs';

function assertAllFiniteColor(color, label) {
  assert.equal(color.length, 4, label);
  for (const channel of color) {
    assert.ok(typeof channel === 'number' && Number.isFinite(channel), `${label}: channel must be finite, got ${channel}`);
    assert.ok(channel >= 0 && channel <= 1, `${label}: channel must be in [0,1], got ${channel}`);
    assert.ok(!Object.is(channel, -0), `${label}: -0 must not leak`);
  }
}

test('toFiniteNumber accepts only primitive numbers and numeric literals, canonicalizing -0', () => {
  assert.equal(toFiniteNumber(5, 'L'), 5);
  assert.equal(toFiniteNumber('5', 'L'), 5);
  assert.equal(toFiniteNumber(' 5 ', 'L'), 5);
  assert.equal(toFiniteNumber('-2.5e3', 'L'), -2500);
  assert.ok(!Object.is(toFiniteNumber(-0, 'L'), -0), 'number -0 canonicalizes to +0');
  assert.ok(!Object.is(toFiniteNumber('-0', 'L'), -0), 'string -0 canonicalizes to +0');

  // Coercible-but-not-primitive inputs used to leak through String()/Number().
  for (const bad of [true, false, null, undefined, 5n, [], [5], {}, Symbol('a'), () => 5]) {
    assert.throws(() => toFiniteNumber(bad, 'L'), RangeError, `rejects ${typeof bad}`);
  }
  assert.throws(() => toFiniteNumber(new Number(5), 'L'), RangeError, 'boxed Number rejects');
  assert.throws(() => toFiniteNumber(new String('5'), 'L'), RangeError, 'boxed String rejects');
  assert.throws(() => toFiniteNumber('0x10', 'L'), RangeError, 'hex literal rejects');
  assert.throws(() => toFiniteNumber('1e999', 'L'), RangeError, 'overflowing literal rejects');
  assert.throws(() => toFiniteNumber(NaN, 'L'), RangeError);
  assert.throws(() => toFiniteNumber(Infinity, 'L'), RangeError);

  const throwingString = Object.create(null, {
    toString: { value: () => { throw new Error('boom'); } },
  });
  assert.throws(() => toFiniteNumber(throwingString, 'L'), RangeError, 'throwing toString becomes RangeError');
  assert.throws(() => toFiniteNumber({ [Symbol.toPrimitive]() { throw new Error('boom'); } }, 'L'), RangeError);
  // Hostile label getters must not escape either.
  const hostileLabel = { toString() { throw new Error('boom'); } };
  assert.throws(() => toFiniteNumber(true, hostileLabel), RangeError);
});

test('normalizeNewlines never throws on hostile input and still normalizes CR/LF', () => {
  assert.equal(normalizeNewlines('a\r\nb\rc'), 'a\nb\nc');
  assert.equal(normalizeNewlines(42), '42');
  assert.equal(normalizeNewlines(null), 'null', 'String(null) parity kept');
  assert.equal(normalizeNewlines({ toString() { throw new Error('boom'); } }), '');
  assert.equal(normalizeNewlines(Object.create(null)), '');
});

test('parseColor numeric channels reject coercible non-primitives and canonicalize -0', () => {
  assert.deepEqual(parseColor([1, 0, 0, 1]), [1, 0, 0, 1]);
  assert.deepEqual(parseColor(new Float32Array([1, 0, 0, 1])), [1, 0, 0, 1]);
  assertAllFiniteColor(parseColor([-0, 0, 0, 1]), 'array -0');
  assertAllFiniteColor(parseColor('rgb(-0 0 0)'), 'rgb -0');
  assert.throws(() => parseColor([true, 0, 0, 1]), RangeError, 'boolean channel rejects');
  assert.throws(() => parseColor([1n, 0, 0, 1]), RangeError, 'BigInt channel rejects');
  assert.throws(() => parseColor([null, 0, 0, 1]), RangeError, 'null channel rejects');
  assert.throws(() => parseColor([undefined, 0, 0, 1]), RangeError, 'undefined channel rejects');
  assert.throws(() => parseColor([[1], 0, 0, 1]), RangeError, 'array channel rejects');

  // A throwing accessor on the array must surface as RangeError, not leak.
  const hostile = [0, 0, 0, 1];
  Object.defineProperty(hostile, '0', { get() { throw new Error('boom'); } });
  assert.throws(() => parseColor(hostile), RangeError);

  assert.throws(() => parseColor(5), TypeError);
  assert.throws(() => parseColor(5n), TypeError);
  assert.throws(() => parseColor(Symbol('r')), TypeError);
  assert.throws(() => parseColor(null), TypeError);
});

test('parseColor currentColor object channels are contained and strict', () => {
  assert.deepEqual(parseColor('currentColor', { currentColor: { r: 2, g: -1, b: 0.5 } }), [1, 0, 0.5, 1]);
  assert.deepEqual(parseColor('currentColor', { currentColor: {} }), [0, 0, 0, 1]);
  assert.throws(() => parseColor('currentColor', { currentColor: { r: 1n, g: 0, b: 0 } }), RangeError, 'BigInt channel rejects');
  assert.throws(() => parseColor('currentColor', { currentColor: { r: true, g: 0, b: 0 } }), RangeError, 'boolean channel rejects');
  assert.throws(() => parseColor('currentColor', { currentColor: { r: NaN, g: 0, b: 0 } }), RangeError);

  const throwingGetter = { g: 0, b: 0, get r() { throw new Error('boom'); } };
  assert.throws(() => parseColor('currentColor', { currentColor: throwingGetter }), RangeError, 'throwing channel getter becomes RangeError');
  assert.deepEqual(parseColor('red', { get label() { throw new Error('boom'); } }), [1, 0, 0, 1], 'hostile ctx.label falls back to the default label');
  assert.deepEqual(parseColor('red', Object.create(null)), [1, 0, 0, 1]);
  assert.throws(() => parseColor('currentColor', { currentColor: 5 }), TypeError, 'numeric currentColor rejects');
});

test('hsl hue and saturation/lightness overflow tokens throw instead of wrapping', () => {
  assert.deepEqual(parseColor('hsl(120 100% 25%)'), [0, 0.5, 0, 1]);
  for (const css of [
    'hsl(1e999 100% 50%)',
    'hsl(120 1e999% 50%)',
    'hsl(120 100% 1e999%)',
    'hsl(120,1e999%,50%)',
    'hsl(1e308turn 100% 50%)',
    'hsl(1e308rad 100% 50%)',
  ]) {
    assert.throws(() => parseColor(css), RangeError, css);
  }
});

test('wide-gamut conversions never emit NaN/Infinity channels for extreme finite inputs', () => {
  // Ordinary values keep exact parity with the pre-hardening formulas.
  assert.deepEqual(parseColor('oklab(0.5 0.1 -0.1)'), [0.5050078301625797, 0.2724751436283078, 0.6021294563180773, 1]);
  assert.deepEqual(parseColor('oklab(10 0 0)'), [1, 1, 1, 1]);
  assert.deepEqual(parseColor('oklab(0 -10 0)'), parseColor('oklab(0 -10 0)'));

  for (const css of [
    'oklab(1e308 1e308 1e308)',
    'oklch(1e308 1e308 1e308)',
    'lab(1e308 1e308 1e308)',
    'lch(50% 1e308 1e308)',
    'oklch(0.5 0.1 1e308)',
    'lab(10000% 0 0)',
  ]) {
    assertAllFiniteColor(parseColor(css), css);
  }
  // Hue-unit overflow is a RangeError here too, not a silent black.
  assert.throws(() => parseColor('oklch(0.5 0.1 1e308turn)'), RangeError);
  assert.throws(() => parseColor('hwb(1e308turn 0% 0%)'), RangeError);
  assert.throws(() => parseColor('oklch(0.5 0.1 1e999)'), RangeError);
});

test('splitTopLevel requires a single-character delimiter and matches bracket types', () => {
  assert.deepEqual(splitTopLevel('a,b,c'), ['a', 'b', 'c']);
  assert.deepEqual(splitTopLevel('a(b,c),d'), ['a(b,c)', 'd']);
  assert.deepEqual(splitTopLevel('a[ b, c],d'), ['a[ b, c]', 'd']);
  assert.deepEqual(splitTopLevel('a{b,c},d'), ['a{b,c}', 'd']);
  assert.deepEqual(splitTopLevel(''), ['']);
  assert.deepEqual(splitTopLevel('a,'), ['a', '']);

  for (const badDelimiter of ['::', '', 44, null, Symbol(',')]) {
    assert.throws(() => splitTopLevel('a,b', badDelimiter), TypeError, `delimiter ${String(badDelimiter)}`);
  }
  assert.deepEqual(splitTopLevel('a,b', undefined), ['a', 'b'], 'default delimiter kept');

  for (const unbalanced of ['a([b)],c', 'a(b],c', 'a]b', 'a)b', 'a"b']) {
    assert.throws(() => splitTopLevel(unbalanced), RangeError, unbalanced);
  }
});

test('splitTopLevelWords tracks all bracket types and rejects stray closers', () => {
  assert.deepEqual(splitTopLevelWords('rgb(1, 2, 3) solid'), ['rgb(1, 2, 3)', 'solid']);
  assert.deepEqual(splitTopLevelWords('a [b c] d'), ['a', '[b c]', 'd']);
  assert.deepEqual(splitTopLevelWords('a {b c} d'), ['a', '{b c}', 'd']);
  assert.deepEqual(splitTopLevelWords('a\tb\nc'), ['a', 'b', 'c']);
  assert.deepEqual(splitTopLevelWords(''), []);
  assert.deepEqual(splitTopLevelWords('   '), []);
  assert.deepEqual(splitWhitespaceTopLevel('a [b c]'), ['a', '[b c]']);

  for (const unbalanced of ['a (b c', 'a)b c', 'a]b', 'a(b] c)', 'a [b c', 'a "b c']) {
    assert.throws(() => splitTopLevelWords(unbalanced), RangeError, unbalanced);
  }
});

test('extractFunctionCall returns null (never throws) for non-string input', () => {
  assert.deepEqual(extractFunctionCall('rgb(1)'), { name: 'rgb', args: '1', raw: 'rgb(1)' });
  assert.equal(extractFunctionCall('rgb(1) extra'), null);
  for (const bad of [42, null, undefined, Symbol('x'), {}, ['rgb(1)'], new String('rgb(1)')]) {
    assert.equal(extractFunctionCall(bad), null, `rejects ${typeof bad}`);
  }
});

test('resolveCssVars uses own-key lookup only and contains hostile resolvers/getters', () => {
  assert.equal(resolveCssVars('var(--MyColor)', { vars: { '--MyColor': 'red' } }), 'red');
  assert.equal(resolveCssVars('var(--missing, blue)', {}), 'blue');
  assert.equal(resolveCssVars('var(--x)px', { resolveVar: () => 42 }), '42px', 'numeric resolver result still stringifies');

  // Prototype members must never resolve as custom properties.
  for (const name of ['__proto__', 'toString', 'constructor', 'valueOf']) {
    assert.throws(() => resolveCssVars(`var(${name})`, { vars: {} }), /without fallback/, name);
    assert.equal(resolveCssVars(`var(${name}, fb)`, { vars: {} }), 'fb', `${name} uses fallback`);
  }

  const throwingVars = { get '--x'() { throw new Error('boom'); } };
  assert.throws(() => resolveCssVars('var(--x)', { vars: throwingVars }), /without fallback/, 'throwing vars getter falls back to unresolved error');
  assert.equal(resolveCssVars('var(--x, fb)', { vars: throwingVars }), 'fb');

  assert.throws(
    () => resolveCssVars('var(--x)', { resolveVar: () => { throw new Error('boom'); } }),
    /without fallback/,
    'throwing resolveVar becomes unresolved-variable error',
  );
  const hostileCtx = { get resolveVar() { throw new Error('boom'); } };
  assert.throws(() => resolveCssVars('var(--x)', hostileCtx), /without fallback/);

  const nullProtoVars = Object.create(null);
  nullProtoVars['--x'] = 'red';
  assert.equal(resolveCssVars('var(--x)', { vars: nullProtoVars }), 'red');
});

test('resolveCssVars bounds total expansion instead of materializing exponential text', () => {
  const doubling = { '--x': 'var(--x) var(--x)' };
  assert.throws(() => resolveCssVars('var(--x)', { vars: doubling }), Error, 'self-referential expansion terminates via the recursion cap');

  assert.throws(
    () => resolveCssVars('var(--x)', { resolveVar: () => 'a'.repeat(70000) }),
    RangeError,
    'oversized resolver replacement rejects on the size cap',
  );

  const manyTokens = `var(--x)${'a'.repeat(70000)}`;
  assert.throws(
    () => resolveCssVars(manyTokens, { vars: { '--x': 'red' } }),
    RangeError,
    'oversized input rejects up front',
  );
  assert.equal(resolveCssVars('var(--x)', { vars: { '--x': 'red' } }), 'red');
});

test('evaluateCalc and missingCalcBase contain throwing ctx getters', () => {
  const hostile = { get fontSizePx() { throw new Error('boom'); } };
  assert.deepEqual(evaluateCalc('calc(1px + 2px)', hostile), { value: 3, unit: 'px' }, 'px-only calc needs no base');
  assert.equal(evaluateCalc('calc(1em)', hostile), null, 'throwing base getter reads as absent');
  assert.deepEqual(missingCalcBase('calc(1em)', hostile), { unit: 'em', ctxName: 'fontSizePx' });
  assert.deepEqual(missingCalcBase('calc(1px)', hostile), null);

  const hostileViewport = { get viewport() { throw new Error('boom'); } };
  assert.deepEqual(evaluateCalc('calc(1px)', hostileViewport), { value: 1, unit: 'px' });
  assert.equal(evaluateCalc('calc(1vw)', hostileViewport), null);

  assert.deepEqual(evaluateCalc('calc(1px)', null), { value: 1, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1px)', Symbol('ctx')), { value: 1, unit: 'px' });
  assert.equal(missingCalcBase(42, {}), null);
});

test('evaluateCalc canonicalizes -0 results to +0', () => {
  assert.deepEqual(evaluateCalc('calc(2px + 3px)', {}), { value: 5, unit: 'px' });
  for (const expr of ['calc(-0px)', 'calc(0px * -1)']) {
    const result = evaluateCalc(expr, {});
    assert.ok(result, expr);
    assert.ok(!Object.is(result.value, -0), `${expr} must not return -0`);
  }
  assert.equal(evaluateCalc('calc(1e999px)', {}), null);
  assert.equal(evaluateCalc('calc(1e308px * 10)', {}), null);
});

test('hasOnlyPercentageMathTerms returns false for non-string input instead of throwing', () => {
  assert.equal(hasOnlyPercentageMathTerms('calc(50% + 10%)'), true);
  assert.equal(hasOnlyPercentageMathTerms('calc(50px)'), false);
  assert.equal(hasOnlyPercentageMathTerms('calc(2)'), false);
  for (const bad of [42, null, undefined, Symbol('p'), {}, ['50%']]) {
    assert.equal(hasOnlyPercentageMathTerms(bad), false, `rejects ${typeof bad}`);
  }
});

test('parseColorMix depth must be a finite non-negative level', () => {
  assert.deepEqual(parseColor('color-mix(in srgb, red, blue)'), [0.5, 0, 0.5, 1]);
  for (const badDepth of [NaN, Infinity, -3, -0.5, '2']) {
    assert.throws(
      () => parseColor('color-mix(in srgb, red, blue)', {}, badDepth),
      RangeError,
      `depth ${String(badDepth)}`,
    );
  }
});

test('parseLengthPx contains hostile ctx/opts getters and resolveCalc failures', () => {
  assert.equal(parseLengthPx('calc(2px + 3px)'), 5);
  assert.equal(parseLengthPx('calc(2px + 3px)', { resolveCalc: () => '42px' }), 42);
  assert.equal(parseLengthPx('-0px'), 0);
  assert.ok(!Object.is(parseLengthPx('-0px'), -0));

  assert.throws(
    () => parseLengthPx('calc(2px)', { resolveCalc: () => { throw new Error('boom'); } }),
    /unresolved calc\(\)/,
    'throwing resolveCalc becomes the unresolved-calc error',
  );
  assert.throws(
    () => parseLengthPx('calc(2px)', { resolveCalc: () => null }),
    /unresolved calc\(\)/,
    'null resolveCalc result becomes the unresolved-calc error',
  );
  assert.throws(() => parseLengthPx(true), TypeError);
  assert.throws(() => parseLengthPx(5n), TypeError);
  assert.throws(() => parseLengthPx(new String('5px')), TypeError);

  const hostileOpts = { get allowNegative() { throw new Error('boom'); } };
  assert.equal(parseLengthPx('5px', {}, hostileOpts), 5, 'throwing opts getter reads as absent');
  const hostileCtx = { get percentBasePx() { throw new Error('boom'); } };
  assert.throws(() => parseLengthPx('50%', hostileCtx), /percentBasePx/, 'throwing base getter reads as absent');
});

test('parseOpacity contains hostile ctx/resolveCalc and canonicalizes -0', () => {
  assert.equal(parseOpacity('calc(0.5)'), 0.5);
  assert.equal(parseOpacity('calc(0.5)', { resolveCalc: () => '0.75' }), 0.75);
  assert.ok(!Object.is(parseOpacity('-0'), -0));
  assert.ok(!Object.is(parseOpacity(-0), -0));
  assert.equal(parseOpacity('200%'), 1);
  assert.equal(parseOpacity('-1'), 0);

  assert.throws(
    () => parseOpacity('calc(0.5)', { resolveCalc: () => { throw new Error('boom'); } }),
    RangeError,
    'throwing resolveCalc becomes RangeError',
  );
  assert.throws(() => parseOpacity('calc(0.5)', { resolveCalc: () => null }), RangeError);
  assert.throws(() => parseOpacity(true), TypeError);
  assert.throws(() => parseOpacity(1n), TypeError);
});

test('parseQuadTokens accepts only strings and arrays; expandQuadTokens keeps defaults', () => {
  assert.deepEqual(parseQuadTokens('1px 2px'), ['1px', '2px']);
  assert.deepEqual(parseQuadTokens(['1px']), ['1px']);
  assert.deepEqual(expandQuadTokens(['1px']), { top: '1px', right: '1px', bottom: '1px', left: '1px' });
  assert.deepEqual(expandQuadTokens(['1px', '2px']), { top: '1px', right: '2px', bottom: '1px', left: '2px' });
  assert.deepEqual(expandQuadTokens(['1px', undefined]), { top: '1px', right: '1px', bottom: '1px', left: '1px' });

  for (const bad of [null, undefined, 42, true, Symbol('q'), { 0: '1px', length: 1 }]) {
    assert.throws(() => parseQuadTokens(bad), TypeError, `rejects ${typeof bad}`);
  }
  assert.throws(() => parseQuadTokens(''), RangeError);
  assert.throws(() => parseQuadTokens(['1', '2', '3', '4', '5']), RangeError);
});

test('misc helpers keep their documented valid-input behaviour', () => {
  assert.equal(normalizeCssPropertyName('BackgroundColor'), 'background-color');
  assert.equal(normalizeCssPropertyName('--MyVar'), '--MyVar');
  assert.throws(() => normalizeCssPropertyName(42), TypeError);
  assert.throws(() => normalizeCssPropertyName(Symbol('p')), TypeError);

  assert.deepEqual(stripImportant('red !important'), { value: 'red', important: true });
  assert.deepEqual(stripImportant('red'), { value: 'red', important: false });
  const numeric = stripImportant(42);
  assert.equal(numeric.value, 42, 'non-string passthrough kept');
  assert.equal(numeric.important, false);

  assert.equal(Object.isFrozen(NAMED_COLORS), true);
  assert.equal(NAMED_COLORS.red, '#ff0000');
});
