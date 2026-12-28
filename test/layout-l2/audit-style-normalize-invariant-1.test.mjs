import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PAINT_ONLY_STYLE_KEYS,
  buildTextBundle,
  estimateTextMetrics,
  formatStyleValue,
  isLayoutStyleProp,
  normalizeCssPropName,
  normalizeKernelStyle,
  styleFontMetricsId,
} from '../../src/layout-l2/style-normalize.mjs';

function evilPrimitive() {
  return {
    [Symbol.toPrimitive]() { throw new Error('toPrimitive boom'); },
    toString() { throw new Error('toString boom'); },
  };
}

function throwingGetter(prop, message = 'getter boom') {
  const obj = {};
  Object.defineProperty(obj, prop, {
    enumerable: true,
    configurable: true,
    get() { throw new Error(message); },
  });
  return obj;
}

const ROOT_SENTINEL = 0xffffffff;
const MAX_NODE_ID = ROOT_SENTINEL - 1;

test('normalizeCssPropName never throws on hostile non-string input', () => {
  assert.equal(normalizeCssPropName(evilPrimitive()), '');
  assert.equal(normalizeCssPropName(Symbol('x')), 'Symbol(x)');
  assert.equal(normalizeCssPropName(10n), '10');
  assert.equal(normalizeCssPropName(null), '');
  assert.equal(normalizeCssPropName(undefined), '');
  assert.equal(normalizeCssPropName(0), '');
  assert.equal(normalizeCssPropName(false), '');
});

test('normalizeCssPropName preserves documented string behavior', () => {
  assert.equal(normalizeCssPropName('font-size'), 'fontSize');
  assert.equal(normalizeCssPropName('width'), 'width');
  assert.equal(normalizeCssPropName('--custom'), '--custom');
  assert.equal(normalizeCssPropName(''), '');
  assert.equal(normalizeCssPropName('margin-top'), 'marginTop');
});

test('isLayoutStyleProp never throws on hostile input and stays consistent with normalizeCssPropName', () => {
  assert.equal(isLayoutStyleProp(evilPrimitive()), false);
  assert.equal(isLayoutStyleProp(Symbol('x')), false);
  assert.equal(isLayoutStyleProp(10n), false);
  assert.equal(isLayoutStyleProp('width'), true);
  assert.equal(isLayoutStyleProp('font-size'), true);
  assert.equal(isLayoutStyleProp('color'), false);
  assert.equal(isLayoutStyleProp('background-color'), false);
  assert.equal(isLayoutStyleProp('--x'), false);
  assert.equal(isLayoutStyleProp('not-a-real-prop'), false);
  // Object whose toString yields a layout prop resolves through the same path.
  assert.equal(isLayoutStyleProp({ toString: () => 'width' }), true);
});

test('formatStyleValue drops hostile non-string values instead of coercing them', () => {
  assert.equal(formatStyleValue('width', evilPrimitive()), undefined);
  assert.equal(formatStyleValue('width', 10n), undefined);
  assert.equal(formatStyleValue('width', [10]), undefined);
  assert.equal(formatStyleValue('width', []), undefined);
  assert.equal(formatStyleValue('width', () => 1), undefined);
  assert.equal(formatStyleValue('width', Symbol('x')), undefined);
  assert.equal(formatStyleValue('width', new Date(0)), undefined);
  assert.equal(formatStyleValue('width', Object.create(null)), undefined);
  assert.equal(formatStyleValue('width', { toString: () => '9px' }), undefined);
});

test('formatStyleValue preserves documented valid formatting', () => {
  assert.equal(formatStyleValue('width', 300), '300px');
  assert.equal(formatStyleValue('flexGrow', 2), '2');
  assert.equal(formatStyleValue('lineHeight', 20), '20px');
  assert.equal(formatStyleValue('lineHeight', 1.5), '1.5');
  assert.equal(formatStyleValue('width', ' 10px '), '10px');
  assert.equal(formatStyleValue('width', '2rem'), '32px');
  assert.equal(formatStyleValue('width', '2REM'), '32px');
  assert.equal(formatStyleValue('width', null), null);
  assert.equal(formatStyleValue('width', ''), undefined);
  assert.equal(formatStyleValue('width', '   '), undefined);
  assert.equal(formatStyleValue('width', Infinity), null);
  assert.equal(formatStyleValue('opacity', 0.5), '0.5');
});

test('formatStyleValue normalizes -0 and never emits non-finite px text', () => {
  assert.equal(formatStyleValue('width', -0), '0px');
  assert.equal(formatStyleValue('lineHeight', -0), '0');
  assert.equal(formatStyleValue('flexGrow', -0), '0');
  for (const badRoot of [NaN, Infinity, -Infinity, 0, -16, 1e308]) {
    const out = formatStyleValue('width', '2rem', badRoot);
    assert.notEqual(out, 'NaNpx', `rootPx=${badRoot} must not produce NaNpx`);
    assert.notEqual(out, 'Infinitypx', `rootPx=${badRoot} must not produce Infinitypx`);
    if (out !== undefined) assert.ok(Number.isFinite(parseFloat(out)), `rootPx=${badRoot} produced ${out}`);
  }
  assert.equal(formatStyleValue('width', '2rem', NaN), '32px');
  // rootPx coerces numeric strings/BigInt via Number() (original behavior);
  // a hostile rootPx without a usable numeric coercion falls back to 16.
  assert.equal(formatStyleValue('width', '2rem', '20'), '40px');
  assert.equal(formatStyleValue('width', '2rem', 20n), '40px');
  assert.equal(formatStyleValue('width', '2rem', evilPrimitive()), '32px');
  assert.equal(formatStyleValue('width', '1rem', '20'), '20px');
});

test('normalizeKernelStyle skips throwing getters per-property without losing siblings', () => {
  const input = throwingGetter('width', 'width getter boom');
  input.height = '5px';
  assert.deepEqual(normalizeKernelStyle(input), { height: '5px' });

  const values = throwingGetter('width', 'values width boom');
  const styleObj = { getPropertyValue() { return ''; }, _values: values };
  styleObj._values.height = '7px';
  assert.deepEqual(normalizeKernelStyle(styleObj), { height: '7px' });
});

test('normalizeKernelStyle tolerates throwing _values/getPropertyValue accessors', () => {
  const a = { width: '5px' };
  Object.defineProperty(a, 'getPropertyValue', {
    enumerable: false,
    configurable: true,
    get() { throw new Error('gPV boom'); },
  });
  assert.deepEqual(normalizeKernelStyle(a), { width: '5px' });

  const b = { width: '6px' };
  Object.defineProperty(b, '_values', {
    enumerable: false,
    configurable: true,
    get() { throw new Error('_values boom'); },
  });
  assert.deepEqual(normalizeKernelStyle(b), { width: '6px' });
});

test('normalizeKernelStyle tolerates proxy ownKeys/get traps and hostile option bags', () => {
  const throwingOwnKeys = new Proxy({ width: '5px' }, {
    ownKeys() { throw new Error('ownKeys boom'); },
  });
  assert.deepEqual(normalizeKernelStyle(throwingOwnKeys), {});

  const throwingGet = new Proxy({ width: '5px', height: '6px' }, {
    get(t, p) {
      if (p === 'width') throw new Error('get boom');
      return t[p];
    },
  });
  assert.deepEqual(normalizeKernelStyle(throwingGet), { height: '6px' });

  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }, null), { width: '32px' });
  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }, { rootPx: NaN }), { width: '32px' });
  // Numeric rootPx strings/BigInt coerce via Number() (original behavior).
  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }, { rootPx: 20n }), { width: '40px' });
  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }, { rootPx: '20' }), { width: '40px' });
  const badOpts = throwingGetter('rootPx', 'rootPx boom');
  assert.deepEqual(normalizeKernelStyle({ width: '2rem' }, badOpts), { width: '32px' });
});

test('normalizeKernelStyle drops unsupported value types and non-finite numbers', () => {
  assert.deepEqual(normalizeKernelStyle({ width: evilPrimitive(), height: '5px' }), { height: '5px' });
  assert.deepEqual(normalizeKernelStyle({ width: 10n, height: '5px' }), { height: '5px' });
  assert.deepEqual(normalizeKernelStyle({ width: [10], height: '5px' }), { height: '5px' });
  assert.deepEqual(normalizeKernelStyle({ width: Symbol('x'), height: '5px' }), { height: '5px' });
  assert.deepEqual(normalizeKernelStyle({ flexGrow: Infinity, width: '5px' }), { flexGrow: null, width: '5px' });
  assert.deepEqual(normalizeKernelStyle({ width: '5px', flexGrow: NaN }), { flexGrow: null, width: '5px' });
});

test('normalizeKernelStyle preserves valid behavior and never mutates inputs', () => {
  const frozen = Object.freeze({ width: '5px', 'font-size': '2rem', color: 'red' });
  assert.deepEqual(normalizeKernelStyle(frozen), { fontSize: '32px', width: '5px' });
  assert.deepEqual(Object.keys(frozen).sort(), ['color', 'font-size', 'width']);

  const values = { width: '5px' };
  const holder = { getPropertyValue() { return ''; }, _values: values };
  assert.deepEqual(normalizeKernelStyle(holder), { width: '5px' });
  assert.deepEqual(values, { width: '5px' });

  const nullProto = Object.create(null);
  nullProto.width = '5px';
  assert.deepEqual(normalizeKernelStyle(nullProto), { width: '5px' });

  // Inherited enumerable keys are not own keys: only own height is kept.
  const inherited = Object.create({ width: '99px' });
  inherited.height = '5px';
  assert.deepEqual(normalizeKernelStyle(inherited), { height: '5px' });

  // __proto__/constructor keys never pollute and never enter the output.
  const parsed = JSON.parse('{"__proto__":{"polluted":1},"constructor":"x","width":"5px"}');
  assert.deepEqual(normalizeKernelStyle(parsed), { width: '5px' });
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('normalizeKernelStyle output is fully normalized (no NaNpx/Infinitypx/-0px remnants)', () => {
  for (const badRoot of [NaN, Infinity, 0, -16, 1e308]) {
    const out = normalizeKernelStyle({ width: '2rem' }, { rootPx: badRoot });
    for (const v of Object.values(out)) {
      assert.ok(!String(v).includes('NaN'), `rootPx=${badRoot} leaked NaN: ${v}`);
      assert.ok(!String(v).includes('Infinity'), `rootPx=${badRoot} leaked Infinity: ${v}`);
    }
  }
  assert.deepEqual(normalizeKernelStyle({ width: -0 }), { width: '0px' });
  assert.deepEqual(normalizeKernelStyle({ zIndex: -0 }), {});
  assert.deepEqual(normalizeKernelStyle({ opacity: 2 }), {});
});

test('estimateTextMetrics coerces non-string text and null style safely', () => {
  const fromNumber = estimateTextMetrics(123, { fontSize: '16px' });
  assert.equal(fromNumber.advances.length, 3);
  assert.equal(fromNumber.width, 24);

  const fromNull = estimateTextMetrics('ab', null);
  assert.equal(fromNull.width, 16);

  const fromNullText = estimateTextMetrics(null, { fontSize: '16px' });
  assert.equal(fromNullText.width, 0);
  assert.deepEqual(fromNullText.advances, []);

  const fromSymbol = estimateTextMetrics(Symbol('x'), { fontSize: '16px' });
  assert.ok(Number.isFinite(fromSymbol.width));

  const fromEvil = estimateTextMetrics(evilPrimitive(), { fontSize: '16px' });
  assert.equal(fromEvil.width, 0);
});

test('estimateTextMetrics survives throwing style getters and sanitizes metricsRev', () => {
  const style = throwingGetter('fontSize', 'fontSize boom');
  const est = estimateTextMetrics('ab', style);
  assert.equal(est.width, 16);

  assert.equal(estimateTextMetrics('ab', {}, -1).metricsRev, 0);
  assert.equal(estimateTextMetrics('ab', {}, NaN).metricsRev, 0);
  assert.equal(estimateTextMetrics('ab', {}, 1.5).metricsRev, 0);
  assert.equal(estimateTextMetrics('ab', {}, 4294967296).metricsRev, 0);
  assert.equal(estimateTextMetrics('ab', {}, 7).metricsRev, 7);
  assert.equal(estimateTextMetrics('ab', {}, 10n).metricsRev, 0);
});

test('estimateTextMetrics preserves valid estimates', () => {
  const est = estimateTextMetrics('AB', { fontSize: '20px' });
  assert.deepEqual(est.advances, [10, 10]);
  assert.equal(est.width, 20);
  assert.equal(est.metricsRev, 0);
  assert.deepEqual(estimateTextMetrics('AB', { fontSize: '20px' }, 3).metricsRev, 3);
  const empty = estimateTextMetrics('', { fontSize: '16px' });
  assert.equal(empty.width, 0);
  assert.deepEqual(empty.advances, []);
});

test('styleFontMetricsId never throws on hostile styles and falls back to the default id', () => {
  const fallback = styleFontMetricsId({});
  assert.equal(styleFontMetricsId(null), fallback);
  assert.equal(styleFontMetricsId(undefined), fallback);
  assert.equal(styleFontMetricsId('x'), fallback);
  assert.equal(styleFontMetricsId(42), fallback);

  const throwing = throwingGetter('fontSize', 'fontSize boom');
  assert.equal(styleFontMetricsId(throwing), fallback);

  const proxy = new Proxy({ fontSize: '16px' }, {
    ownKeys() { throw new Error('ownKeys boom'); },
  });
  assert.equal(styleFontMetricsId(proxy), fallback);
});

test('buildTextBundle tolerates null input/options and hostile text values', () => {
  assert.equal(buildTextBundle(null).text, '');
  assert.equal(buildTextBundle({ text: 'AB' }, null).text, 'AB');
  assert.equal(buildTextBundle(undefined, undefined).text, '');

  const fromNumber = buildTextBundle({ text: 123, style: { fontSize: '16px' } });
  assert.equal(fromNumber.text, '123');

  const fromBigInt = buildTextBundle({ text: 10n, style: { fontSize: '16px' } });
  assert.equal(fromBigInt.text, '10');

  assert.equal(buildTextBundle({ text: evilPrimitive() }).text, '');
});

test('buildTextBundle sanitizes out-of-range metricsRev instead of throwing Lk2EncodeError', () => {
  assert.equal(buildTextBundle({ text: 'AB' }, { metricsRev: -1 }).metricsRev, 0);
  assert.equal(buildTextBundle({ text: 'AB' }, { metricsRev: 1.5 }).metricsRev, 0);
  assert.equal(buildTextBundle({ text: 'AB' }, { metricsRev: 4294967296 }).metricsRev, 0);
  assert.equal(buildTextBundle({ text: 'AB', metricsRev: -5 }).metricsRev, 0);
  assert.equal(buildTextBundle({ text: 'AB' }, { metricsRev: 7 }).metricsRev, 7);
  assert.equal(buildTextBundle({ text: 'AB' }, { metricsRev: 10n }).metricsRev, 0);
});

test('buildTextBundle drops invalid element nodeIds uniformly (0/negative/fraction/sentinel/overflow)', () => {
  for (const bad of [0, -1, 1.5, ROOT_SENTINEL, MAX_NODE_ID + 1, NaN, Infinity, '3', 3n]) {
    const b = buildTextBundle({ text: '', inline: [{ kind: 'element', nodeId: bad }] });
    assert.equal(b.inline, null, `nodeId=${String(bad)} must be dropped`);
  }
  const ok = buildTextBundle({ text: '', inline: [{ kind: 'element', nodeId: 7 }] });
  assert.deepEqual(ok.inline, [{ kind: 'element', nodeId: 7 }]);
  const maxOk = buildTextBundle({ text: '', inline: [{ kind: 'element', nodeId: MAX_NODE_ID }] });
  assert.deepEqual(maxOk.inline, [{ kind: 'element', nodeId: MAX_NODE_ID }]);
});

test('buildTextBundle resolveNodeId failures drop the entry instead of throwing', () => {
  assert.equal(
    buildTextBundle({ text: '', inline: [{ kind: 'element', path: 'r0' }] }, { resolveNodeId: () => ROOT_SENTINEL }).inline,
    null,
  );
  assert.equal(
    buildTextBundle({ text: '', inline: [{ kind: 'element', path: 'r0' }] }, { resolveNodeId: () => { throw new Error('resolve boom'); } }).inline,
    null,
  );
  assert.equal(
    buildTextBundle({ text: '', inline: [{ kind: 'element', path: 'r0' }] }, { resolveNodeId: () => 0 }).inline,
    null,
  );
  const ok = buildTextBundle({ text: '', inline: [{ kind: 'element', path: 'r0' }] }, { resolveNodeId: () => 9 });
  assert.deepEqual(ok.inline, [{ kind: 'element', nodeId: 9 }]);
});

test('buildTextBundle sanitizes NaN/Infinity own metrics to estimated values', () => {
  const nanWidth = buildTextBundle({ text: 'AB', textMetrics: { width: NaN, ascent: 10 } });
  assert.ok(Number.isFinite(nanWidth.textMetrics.width));
  assert.equal(nanWidth.textMetrics.width, 16);

  const infEntry = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB', width: Infinity, advances: [8, 8] }],
  });
  const textEntry = infEntry.inline.find((e) => e.kind === 'text');
  assert.ok(Number.isFinite(textEntry.width));
  assert.ok(Number.isFinite(infEntry.textMetrics.width));
});

test('buildTextBundle survives hostile measured advances and throwing style getters', () => {
  const evilAdv = buildTextBundle({ text: 'AB' }, { fontMetricsProvider: () => ({ advances: [evilPrimitive(), 8] }) });
  assert.deepEqual(evilAdv.inline[0].advances, [0, 8]);

  const style = throwingGetter('fontSize', 'fontSize boom');
  const b = buildTextBundle({ text: 'AB', style });
  assert.equal(b.textMetrics.width, 16);
});

test('buildTextBundle preserves documented valid behavior (provider fn, measure object, mixed inline)', () => {
  const valid = buildTextBundle({ text: 'AB', style: { fontSize: '16px' } });
  assert.equal(valid.textMetrics.width, 16);
  assert.deepEqual(valid.inline[0].advances, [8, 8]);

  const viaMeasure = buildTextBundle({ text: 'AB' }, { fontMetricsProvider: { measure: () => ({ advances: [8, 8] }) } });
  assert.equal(viaMeasure.textMetrics.width, 16);

  const mixed = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB', width: 16, advances: [8, 8] }],
  });
  assert.equal(mixed.inline.length, 2);
  assert.deepEqual(mixed.inline[0], { kind: 'element', nodeId: 3 });

  const empty = buildTextBundle({});
  assert.equal(empty.text, '');
  assert.equal(empty.inline, null);
  assert.equal(empty.metricsRev, 0);
});

test('buildTextBundle does not mutate caller inline entries', () => {
  const entry = { kind: 'element', nodeId: 3 };
  const textEntry = { text: 'AB', width: 16, advances: [8, 8] };
  const input = { text: 'AB', inline: [entry, textEntry] };
  buildTextBundle(input);
  assert.deepEqual(entry, { kind: 'element', nodeId: 3 });
  assert.deepEqual(textEntry, { text: 'AB', width: 16, advances: [8, 8] });
});

test('M1170-R1 buildTextBundle mixed-inline gate tolerates throwing kind/type getters', () => {
  const withSibling = buildTextBundle({
    text: 'AB',
    inline: [throwingGetter('kind', 'kind boom'), { text: 'AB' }],
  });
  assert.equal(withSibling.text, 'AB');
  assert.deepEqual(withSibling.inline.map((e) => e.kind), ['text']);

  const aloneKind = buildTextBundle({ text: 'AB', inline: [throwingGetter('kind', 'kind boom')] });
  assert.equal(aloneKind.text, 'AB');
  assert.deepEqual(aloneKind.inline.map((e) => e.kind), ['text']);

  const aloneType = buildTextBundle({ text: 'AB', inline: [throwingGetter('type', 'type boom')] });
  assert.equal(aloneType.text, 'AB');
});

test('M1170-R1 buildTextBundle bundle passthrough guards hostile spreads and sanitizes in-bundle metricsRev', () => {
  const hostile = { text: 'AB', inline: null, metricsRev: 2 };
  Object.defineProperty(hostile, 'inlineHostile', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('extra getter boom'); },
  });
  const spreadGuarded = buildTextBundle({ bundle: hostile });
  assert.equal(spreadGuarded.text, 'AB');
  assert.equal(spreadGuarded.metricsRev, 2);

  const throwingInline = { text: 'AB', metricsRev: 0 };
  Object.defineProperty(throwingInline, 'inline', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('inline boom'); },
  });
  assert.equal(buildTextBundle({ bundle: throwingInline }).text, 'AB');

  assert.equal(buildTextBundle({ bundle: { text: 'AB', inline: null, metricsRev: -9 } }).metricsRev, 0);
  assert.equal(buildTextBundle({ bundle: { text: 'AB', inline: null, metricsRev: null } }).metricsRev, 0);
  assert.equal(buildTextBundle({ bundle: { text: 'AB', inline: null, metricsRev: 5 } }).metricsRev, 5);
  assert.equal(
    buildTextBundle({ text: 'AB', bundle: { text: 'AB', inline: [{ kind: 'element', nodeId: 3 }], metricsRev: -9 } }).metricsRev,
    0,
  );

  // Passthrough spread guard also survives a Proxy whose ownKeys trap throws.
  const throwingKeys = new Proxy({ text: 'AB' }, {
    ownKeys() { throw new Error('ownKeys boom'); },
  });
  assert.equal(buildTextBundle({ bundle: throwingKeys }).text, '');

  // Remaining in-bundle contents stay strict-gated by lk2 (documented):
  // a non-object textMetrics in a passthrough bundle still throws.
  assert.throws(
    () => buildTextBundle({ bundle: { text: 'AB', inline: null, textMetrics: 42 } }),
    (err) => err && err.code === 'INVALID_TYPE',
  );
});

test('M1170-R1 buildTextBundle sanitizes own/font metrics uniformly on empty, mixed and single paths', () => {
  const mixedNaN = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    textMetrics: { width: NaN },
  });
  assert.ok(Number.isFinite(mixedNaN.textMetrics.width));
  assert.equal(mixedNaN.textMetrics.width, 16);

  const mixedInfFont = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    fontMetrics: { ascent: Infinity },
  });
  assert.ok(Number.isFinite(mixedInfFont.fontMetrics.ascent));

  const emptyBadFont = buildTextBundle({ text: '', fontMetrics: { ascent: 'x' } });
  assert.ok(Number.isFinite(emptyBadFont.fontMetrics.ascent));

  const singleBadFont = buildTextBundle({ text: 'AB', fontMetrics: { ascent: 'x' } });
  assert.ok(Number.isFinite(singleBadFont.fontMetrics.ascent));

  // A caller fontMetrics with only undefined fields falls back to the
  // estimated metrics instead of zeroed fields.
  const mixedEmptyFont = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    fontMetrics: {},
  });
  const estimated = buildTextBundle({ text: 'AB' }).fontMetrics;
  assert.equal(mixedEmptyFont.fontMetrics.ascent, estimated.ascent);
  assert.equal(mixedEmptyFont.fontMetrics.lineBoxHeight, estimated.lineBoxHeight);
});

test('M1170-R1 buildTextBundle tolerates throwing metrics getters and preserves valid caller metrics', () => {
  const entry = { text: 'AB' };
  Object.defineProperty(entry, 'width', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('entry width boom'); },
  });
  const deep = buildTextBundle({ text: 'AB', inline: [{ kind: 'element', nodeId: 3 }, entry] });
  assert.equal(deep.inline.length, 2);
  assert.ok(Number.isFinite(deep.inline[1].width));

  const badInput = { text: 'AB' };
  Object.defineProperty(badInput, 'fontMetrics', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('input fontMetrics boom'); },
  });
  assert.ok(Number.isFinite(buildTextBundle(badInput).fontMetrics.ascent));

  const mixedValid = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    textMetrics: {
      width: 99, ascent: 7, descent: 2, normalLineHeight: 11,
      xHeight: 5, strutAscent: 7, lineAscent: 7, lineBoxHeight: 11,
    },
  });
  assert.deepEqual(mixedValid.textMetrics, {
    width: 99, ascent: 7, descent: 2, normalLineHeight: 11,
    xHeight: 5, strutAscent: 7, lineAscent: 7, lineBoxHeight: 11,
  });
});

test('M1170-R2 buildTextBundle single/mixed parity for partial caller metrics', () => {
  const fontMetrics = {
    ascent: 7, descent: 2, strutAscent: 7, normalLineHeight: 11,
    lineAscent: 7, lineBoxHeight: 11, primaryNormalLineHeight: 11, primaryLineAscent: 7,
  };
  const partialTextMetrics = { width: 99 };
  const single = buildTextBundle({ text: 'AB', fontMetrics, textMetrics: partialTextMetrics });
  const mixed = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    fontMetrics,
    textMetrics: partialTextMetrics,
  });
  // Fields missing on textMetrics resolve from the sanitized caller
  // fontMetrics on both paths (xHeight has no fontMetrics counterpart and
  // comes from the estimate, 8 for the default 16px font size).
  const expected = {
    width: 99, ascent: 7, descent: 2, normalLineHeight: 11,
    xHeight: 8, strutAscent: 7, lineAscent: 7, lineBoxHeight: 11,
  };
  assert.deepEqual(single.textMetrics, expected);
  assert.deepEqual(mixed.textMetrics, expected);
  assert.deepEqual(single.textMetrics, mixed.textMetrics);
  // The single-text inline entry agrees with the top-level textMetrics.
  assert.equal(single.inline[0].ascent, single.textMetrics.ascent);
  assert.equal(single.inline[0].descent, single.textMetrics.descent);
  assert.equal(single.inline[0].lineBoxHeight, single.textMetrics.lineBoxHeight);

  // Without own textMetrics the two paths still agree (width from the
  // respective inline sum / estimate, fields from fontMetrics).
  const singleNoOwn = buildTextBundle({ text: 'AB', fontMetrics });
  const mixedNoOwn = buildTextBundle({
    text: 'AB',
    inline: [{ kind: 'element', nodeId: 3 }, { text: 'AB' }],
    fontMetrics,
  });
  assert.deepEqual(singleNoOwn.textMetrics, mixedNoOwn.textMetrics);

  // Fully-specified caller textMetrics are preserved exactly on single too.
  const full = {
    width: 99, ascent: 9, descent: 3, normalLineHeight: 12,
    xHeight: 4, strutAscent: 9, lineAscent: 9, lineBoxHeight: 12,
  };
  assert.deepEqual(buildTextBundle({ text: 'AB', fontMetrics, textMetrics: full }).textMetrics, full);
});

test('PAINT_ONLY_STYLE_KEYS remains a frozen sorted array', () => {
  assert.ok(Object.isFrozen(PAINT_ONLY_STYLE_KEYS));
  assert.deepEqual([...PAINT_ONLY_STYLE_KEYS], [...PAINT_ONLY_STYLE_KEYS].sort());
  assert.ok(PAINT_ONLY_STYLE_KEYS.includes('opacity'));
  assert.ok(PAINT_ONLY_STYLE_KEYS.includes('color'));
  assert.ok(!PAINT_ONLY_STYLE_KEYS.includes('width'));
});
