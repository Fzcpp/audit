import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  Lk2EncodeError,
  LK2_OPCODES,
  normalizeStyle,
  normalizeTextBundle,
  styleContentKey,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';
import { applyDeltaOps, createEmptyTreeState } from '../../src/lk2/session.mjs';

function makeRng(initialSeed) {
  let seed = initialSeed >>> 0;
  return {
    next() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    },
    int(maxExclusive) {
      return Math.floor(this.next() * maxExclusive);
    },
    pick(list) {
      return list[this.int(list.length)];
    },
  };
}

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function legacyStyleKey(input) {
  try {
    return { ok: true, key: JSON.stringify(normalizeStyle(input)) };
  } catch (error) {
    return { ok: false, name: error.name, code: error.code, message: error.message };
  }
}

function legacyBundleKey(input) {
  try {
    return { ok: true, key: JSON.stringify(normalizeTextBundle(input)) };
  } catch (error) {
    return { ok: false, name: error.name, code: error.code, message: error.message };
  }
}

function captureOutcome(fn, input) {
  try {
    const key = fn(input);
    assert.equal(typeof key, 'string', 'content key must return a string');
    return { ok: true, key };
  } catch (error) {
    assert.ok(error instanceof Lk2EncodeError, `expected Lk2EncodeError, got ${error}`);
    return { ok: false, name: error.name, code: error.code, message: error.message };
  }
}

function assertSameOutcome(actual, expected, label) {
  if (expected.ok) {
    assert.equal(actual.ok, true, `${label}: expected success, got failure ${actual.code} ${actual.message}`);
    assert.equal(typeof actual.key, 'string');
  } else {
    assert.equal(actual.ok, false, `${label}: expected failure ${expected.code}, got success key`);
    assert.equal(actual.name, expected.name, `${label}: error name`);
    assert.equal(actual.code, expected.code, `${label}: error code`);
    assert.equal(actual.message, expected.message, `${label}: error message`);
  }
}

function assertIsomorphicSamples(samples, label, minDistinct) {
  const legacyToNew = new Map();
  const newToLegacy = new Map();
  for (const s of samples) {
    if (!s.expected.ok) continue;
    if (legacyToNew.has(s.expected.key)) {
      assert.equal(s.key, legacyToNew.get(s.expected.key), `${label}: equal legacy normalized JSON must give equal new key`);
    } else {
      legacyToNew.set(s.expected.key, s.key);
      assert.equal(newToLegacy.has(s.key), false, `${label}: collision — distinct normalized JSON shared a new key`);
      newToLegacy.set(s.key, s.expected.key);
    }
  }
  assert.equal(newToLegacy.size, legacyToNew.size, `${label}: bijection between new keys and distinct legacy normalized JSON`);
  assert.ok(legacyToNew.size >= minDistinct, `${label}: expected at least ${minDistinct} distinct normalized results, got ${legacyToNew.size}`);
  return legacyToNew.size;
}

const WEIRD_STRINGS = [
  '',
  'a',
  'b',
  '1',
  'true',
  'false',
  'null',
  'n',
  's',
  'd',
  'b',
  'undefined',
  '0',
  '1|b:2',
  '|',
  '%',
  '%25',
  '%7C',
  '|:',
  ',',
  '"',
  '\\',
  '\n',
  '\r',
  '\t',
  '\b',
  '\f',
  '\0',
  '\u0001\u001f',
  '\u007f',
  '\u2028\u2029',
  '中文样式',
  '😀🐑🎲',
  '\ud800',
  '\udfff',
  '\ud800a\udc00',
  '\udc00\ud800',
  'a"b\\c\nd|e:f',
  '"x":1,"y":"',
  '{"a":1}',
  '[]',
  '__proto__',
  '|%|',
  'a|b|c:d',
];

const STYLE_KEYS = [
  'a', 'b', 'c', 'fontSize', 'font_size', 'opacity', 'display', 'width',
  '0', '2', '10', '01', '4294967294', '4294967295',
  '__proto__', 'constructor', 'toString', 'hasOwnProperty', '', '键', '\ud800',
  '|', '%', 'k|1', 'k%2',
];

const RANDOM_NUMBERS = [
  0, -0, 1, -1, 0.1, -0.30000000000000004, 1e-7, 1e21, -1e21,
  1.7976931348623157e308, 5e-324, 123456.789, -98765.4321, 0.30000001192092896,
];

function randomTaggedValue(rng) {
  switch (rng.int(8)) {
    case 0: return undefined;
    case 1: return null;
    case 2: return rng.next() < 0.5;
    case 3: return rng.pick(RANDOM_NUMBERS);
    case 4: return (rng.int(200000) - 100000) / (rng.int(7) + 1);
    case 5: return rng.int(2000) - 1000;
    default: return rng.pick(WEIRD_STRINGS) + (rng.int(4) === 0 ? String(rng.int(50)) : '');
  }
}

function randomStyleInput(rng, index) {
  const style = {};
  if (index % 17 !== 0) {
    const keyCount = rng.int(12);
    for (let i = 0; i < keyCount; i += 1) {
      defineOwn(style, rng.pick(STYLE_KEYS), randomTaggedValue(rng));
    }
  }
  if (index % 29 === 0) defineOwn(style, '', 5);
  if (index % 31 === 0) defineOwn(style, 'badNonFinite', rng.next() < 0.5 ? NaN : Infinity);
  if (index % 37 === 0) defineOwn(style, 'badNested', { nested: 1 });
  if (index % 41 === 0) defineOwn(style, 'badArray', [1, 2]);
  return style;
}

function randomOptionalF32(rng) {
  if (rng.next() < 0.25) return undefined;
  if (rng.next() < 0.2) return null;
  return (rng.int(4000) - 1000) / (rng.int(9) + 1);
}

function randomAdvances(rng) {
  const kind = rng.int(8);
  if (kind === 0) return undefined;
  if (kind === 1) return null;
  const len = rng.int(8);
  const arr = [];
  for (let i = 0; i < len; i += 1) arr.push(rng.next() < 0.2 ? -0 : (rng.int(1000) - 500) / 4);
  if (kind === 2) return new Float32Array(arr);
  if (kind === 3) arr.push('not-a-number');
  return arr;
}

function randomFirstLine(rng) {
  if (rng.next() < 0.25) return rng.next() < 0.5 ? null : undefined;
  const out = {};
  const fields = [
    'width', 'ascent', 'descent', 'normalLineHeight', 'normal_line_height',
    'trimWidth', 'trim_width', 'strutAscent', 'strut_ascent', 'naturalLineHeight', 'natural_line_height',
    'lineAscent', 'line_ascent', 'lineBoxHeight', 'line_box_height',
  ];
  for (const f of fields) {
    if (rng.next() < 0.5) defineOwn(out, f, randomOptionalF32(rng));
  }
  if (rng.next() < 0.7) defineOwn(out, 'advances', randomAdvances(rng));
  return out;
}

function randomInlineEntry(rng) {
  if (rng.next() < 0.05) return rng.next() < 0.5 ? null : 'bad-entry';
  const entry = {};
  const kindRoll = rng.int(10);
  if (kindRoll < 7) {
    if (rng.next() < 0.7) defineOwn(entry, 'kind', rng.pick(['text', 'Text', 0]));
    if (rng.next() < 0.5) defineOwn(entry, 'type', rng.pick(['text', 'element', 'Element', 1, undefined]));
  } else if (kindRoll < 9) {
    if (rng.next() < 0.6) defineOwn(entry, 'kind', rng.pick(['element', 'Element', 1]));
    if (rng.next() < 0.6) defineOwn(entry, 'nodeId', rng.int(1000) + 1);
    if (rng.next() < 0.5) defineOwn(entry, 'node_id', rng.int(1000) + 1);
    if (rng.next() < 0.5) defineOwn(entry, 'id', rng.int(1000) + 1);
    return entry;
  } else if (rng.next() < 0.5) {
    defineOwn(entry, 'nodeId', rng.int(1000) + 1);
  } else {
    defineOwn(entry, 'kind', rng.pick([2, 'bogus', null]));
  }

  const f32Aliases = [
    ['width', 'width'], ['ascent', 'ascent'], ['descent', 'descent'],
    ['normalLineHeight', 'normal_line_height'], ['trimWidth', 'trim_width'], ['strutAscent', 'strut_ascent'],
    ['lineAscent', 'line_ascent'], ['lineBoxHeight', 'line_box_height'], ['naturalLineHeight', 'natural_line_height'],
  ];
  for (const [camel, snake] of f32Aliases) {
    if (rng.next() < 0.5) defineOwn(entry, camel, randomOptionalF32(rng));
    if (snake !== camel && rng.next() < 0.5) defineOwn(entry, snake, randomOptionalF32(rng));
  }
  if (rng.next() < 0.6) defineOwn(entry, 'text', rng.next() < 0.2 ? null : rng.pick(WEIRD_STRINGS));
  if (rng.next() < 0.5) defineOwn(entry, 'textOffset', rng.next() < 0.25 ? null : rng.int(500));
  if (rng.next() < 0.5) defineOwn(entry, 'text_offset', rng.next() < 0.25 ? null : rng.int(500));
  if (rng.next() < 0.6) defineOwn(entry, 'advances', randomAdvances(rng));
  if (rng.next() < 0.6) defineOwn(entry, 'advanceOnly', rng.next() < 0.25 ? undefined : rng.next() < 0.5);
  if (rng.next() < 0.5) defineOwn(entry, 'advance_only', rng.next() < 0.25 ? undefined : rng.next() < 0.5);
  if (rng.next() < 0.6) defineOwn(entry, 'firstLine', randomFirstLine(rng));
  if (rng.next() < 0.5) defineOwn(entry, 'first_line', randomFirstLine(rng));
  return entry;
}

function randomMetricsObject(rng, kind) {
  if (rng.next() < 0.25) return rng.next() < 0.5 ? null : undefined;
  const out = {};
  const common = [
    ['width', 'width'], ['ascent', 'ascent'], ['descent', 'descent'], ['strutAscent', 'strut_ascent'],
    ['normalLineHeight', 'normal_line_height'], ['lineAscent', 'line_ascent'], ['lineBoxHeight', 'line_box_height'],
  ];
  for (const [camel, snake] of common) {
    if (kind === 'font' && camel === 'width') continue;
    if (rng.next() < 0.6) defineOwn(out, camel, randomOptionalF32(rng));
    if (snake !== camel && rng.next() < 0.5) defineOwn(out, snake, randomOptionalF32(rng));
  }
  if (kind === 'text') {
    if (rng.next() < 0.6) defineOwn(out, 'xHeight', randomOptionalF32(rng));
    if (rng.next() < 0.6) defineOwn(out, 'x_height', randomOptionalF32(rng));
  } else {
    if (rng.next() < 0.6) defineOwn(out, 'primaryNormalLineHeight', randomOptionalF32(rng));
    if (rng.next() < 0.5) defineOwn(out, 'primary_normal_line_height', randomOptionalF32(rng));
    if (rng.next() < 0.6) defineOwn(out, 'primaryLineAscent', randomOptionalF32(rng));
    if (rng.next() < 0.5) defineOwn(out, 'primary_line_ascent', randomOptionalF32(rng));
  }
  defineOwn(out, 'ignoredUnknownField', 'ignored');
  return out;
}

function randomBundleInput(rng, index) {
  if (index % 23 === 0) return rng.next() < 0.5 ? null : undefined;
  const bundle = {};
  if (rng.next() < 0.85) defineOwn(bundle, 'text', rng.next() < 0.1 ? undefined : rng.pick(WEIRD_STRINGS));
  if (rng.next() < 0.7) {
    const inlineRoll = rng.int(10);
    if (inlineRoll < 2) defineOwn(bundle, 'inline', inlineRoll === 0 ? null : undefined);
    else {
      const arr = [];
      const len = rng.int(7);
      for (let i = 0; i < len; i += 1) arr.push(randomInlineEntry(rng));
      if (len > 2 && rng.next() < 0.04) delete arr[rng.int(len)];
      defineOwn(bundle, 'inline', arr);
    }
  }
  if (rng.next() < 0.7) defineOwn(bundle, 'textMetrics', randomMetricsObject(rng, 'text'));
  if (rng.next() < 0.5) defineOwn(bundle, 'text_metrics', randomMetricsObject(rng, 'text'));
  if (rng.next() < 0.7) defineOwn(bundle, 'fontMetrics', randomMetricsObject(rng, 'font'));
  if (rng.next() < 0.5) defineOwn(bundle, 'font_metrics', randomMetricsObject(rng, 'font'));
  if (rng.next() < 0.7) defineOwn(bundle, 'metricsRev', rng.next() < 0.1 ? -1 : rng.next() < 0.1 ? null : rng.int(1000000));
  if (rng.next() < 0.5) defineOwn(bundle, 'metrics_rev', rng.next() < 0.1 ? 0x100000000 : rng.int(1000000));
  return bundle;
}

function withStringifyCounter(run) {
  const original = JSON.stringify;
  let calls = 0;
  try {
    JSON.stringify = function countedStringify(...args) {
      calls += 1;
      return original.apply(this, args);
    };
    const value = run();
    return { calls, value };
  } finally {
    JSON.stringify = original;
  }
}

function assertDirectPairEquivalence(samples, fn, rng, pairCount, label) {
  const valid = samples.filter((s) => s.expected.ok);
  for (let i = 0; i < pairCount; i += 1) {
    const a = valid[rng.int(valid.length)];
    const b = valid[rng.int(valid.length)];
    const newEq = fn(a.input) === fn(b.input);
    const legacyEq = a.expected.key === b.expected.key;
    assert.equal(newEq, legacyEq, `${label}: pair equivalence mismatch at pair ${i}: newEq=${newEq} legacyEq=${legacyEq}`);
  }
}

test('styleContentKey is 100% isomorphic to legacy JSON.stringify(normalizeStyle) equivalence across 20,000+ edge and random styles', () => {
  const rng = makeRng(0x9e3779b9);
  const explicit = [
    undefined, null, {}, { b: -0, a: undefined, c: true },
    { a: '1|b:2' }, { a: '1', b: '2' }, { a: '1', b: '2c' }, { a: '1:b', c: 2 },
    { '': undefined }, { '': 1 }, { '10': 'ten', '2': 'two', '01': 'one', a: 1, '4294967294': 9, '4294967295': 10 },
    { font_size: '14px', fontSize: undefined }, { font_size: undefined, fontSize: '14px' }, { font_size: '14px', fontSize: '16px' },
    { opacity: '1' }, { opacity: 1 }, { opacity: true }, { opacity: 'true' }, { opacity: null },
    { a: '\ud800', b: '\udc00' }, { a: '😀🐑', b: '中文' }, { a: -0 }, { a: 0 },
    { a: '%' }, { a: '%25' }, { a: '|' }, { a: 'a|b' }, { 'a|b': 'c' }, { 'a': '|b' },
  ];
  for (const sample of explicit) {
    assertSameOutcome(captureOutcome(styleContentKey, sample), legacyStyleKey(sample), `explicit style ${String(JSON.stringify(sample))}`);
  }

  const samples = [];
  for (let i = 0; i < 20000; i += 1) {
    const input = randomStyleInput(rng, i);
    const expected = legacyStyleKey(input);
    const actual = captureOutcome(styleContentKey, input);
    assertSameOutcome(actual, expected, `random style #${i}`);
    if (expected.ok) {
      assert.equal(styleContentKey(input), styleContentKey(normalizeStyle(input)), 'styleContentKey must be idempotent under normalizeStyle');
      samples.push({ input, key: actual.key, expected });
    }
  }
  assertIsomorphicSamples(samples, 'style', 3000);
  assertDirectPairEquivalence(samples, styleContentKey, rng, 60000, 'style');

  for (let i = 0; i < 600; i += 1) {
    const keysA = rng.int(20) + 5;
    const a = {};
    for (let k = 0; k < keysA; k += 1) defineOwn(a, `prop${String(k).padStart(2, '0')}`, rng.int(4) === 0 ? null : k * 1.5);
    const b = {};
    const entries = Object.entries(a).reverse();
    for (const [k, v] of entries) defineOwn(b, k, v);
    assert.equal(styleContentKey(a), styleContentKey(b), 'permuted insertion order must produce identical key');
    assert.equal(legacyStyleKey(a).key, legacyStyleKey(b).key, 'permuted insertion order must keep legacy normalized JSON');
  }

  const bigA = {};
  for (let i = 0; i < 40; i += 1) defineOwn(bigA, `k${i}`, i % 3 === 0 ? null : `val|${i}%`);
  const bigB = {};
  for (let i = 39; i >= 0; i -= 1) defineOwn(bigB, `k${i}`, i % 3 === 0 ? null : `val|${i}%`);
  assert.equal(styleContentKey(bigA), styleContentKey(bigB), 'multi-chunk (>25 fields) sorted canonical key matches');
});

test('textBundleContentKey is 100% isomorphic to legacy JSON.stringify(normalizeTextBundle) equivalence across 20,000+ edge and random bundles', () => {
  const rng = makeRng(0x85ebca6b);
  const explicit = [
    undefined, null, {}, { text: 'HP 128', textMetrics: { ascent: 12, descent: 3, lineHeight: 16 } },
    { text: 'a|b:2', metrics_rev: 3, text_metrics: { x_height: 5, normal_line_height: null } },
    { text: '\ud800' + '\udfff' + '😀\n"|\\%' },
    { metricsRev: undefined, metrics_rev: 5 },
    { textMetrics: { normalLineHeight: null, normal_line_height: 20 } },
    { textMetrics: { normalLineHeight: null } },
    {
      inline: [
        { kind: 'element', nodeId: 3, text: 'ignored' },
        { kind: 'text', text: 'hi|there:1', advances: new Float32Array([1.5, -0, 2]), advance_only: true },
      ],
    },
  ];
  for (const sample of explicit) {
    assertSameOutcome(captureOutcome(textBundleContentKey, sample), legacyBundleKey(sample), `explicit bundle ${String(sample && sample.text)}`);
  }

  const samples = [];
  for (let i = 0; i < 20000; i += 1) {
    const input = randomBundleInput(rng, i);
    const expected = legacyBundleKey(input);
    const actual = captureOutcome(textBundleContentKey, input);
    assertSameOutcome(actual, expected, `random bundle #${i}`);
    if (expected.ok) {
      assert.equal(textBundleContentKey(input), textBundleContentKey(normalizeTextBundle(input)), 'textBundleContentKey must be idempotent under normalizeTextBundle');
      samples.push({ input, key: actual.key, expected });
    }
  }
  assertIsomorphicSamples(samples, 'bundle', 3000);
  assertDirectPairEquivalence(samples, textBundleContentKey, rng, 60000, 'bundle');

  const semanticPairs = [
    [{ text: 'hp' }, { text: 'hp', metricsRev: 0, textMetrics: undefined, fontMetrics: null, inline: null }],
    [{ textMetrics: { normalLineHeight: null } }, { text_metrics: { normal_line_height: undefined } }],
    [{ textMetrics: { width: 0 } }, { textMetrics: { width: undefined } }],
    [{ textMetrics: { width: 0 } }, { textMetrics: {} }],
    [{ metrics_rev: 7 }, { metricsRev: 7 }],
    [{ metricsRev: undefined, metrics_rev: 7 }, { metricsRev: 7, metrics_rev: 99 }],
    [{ textMetrics: { normalLineHeight: undefined, normal_line_height: 20 } }, { textMetrics: { normalLineHeight: 20 } }],
    [{ inline: [{ kind: 'element', nodeId: 4 }] }, { inline: [{ type: 'Element', id: 4, text: 'ignored' }] }],
    [{ inline: [{ nodeId: 4 }] }, { inline: [{ kind: 'element', nodeId: 4 }] }],
    [{ inline: [{ kind: 'text', advanceOnly: false }] }, { inline: [{ kind: 0, advance_only: undefined }] }],
  ];
  for (const [a, b] of semanticPairs) {
    assert.equal(legacyBundleKey(a).key, legacyBundleKey(b).key, 'semantic pair must share legacy normalized JSON');
    assert.equal(textBundleContentKey(a), textBundleContentKey(b), 'semantic pair must share new bundle key');
  }

  assert.notEqual(styleContentKey({ font_size: 1 }), styleContentKey({ fontSize: 1 }), 'style has no snake/camel alias in normalizeStyle — keys differ');
  assert.equal(
    textBundleContentKey({ textMetrics: { normalLineHeight: null, normal_line_height: 20 } }),
    textBundleContentKey({ textMetrics: { normalLineHeight: null } }),
    'explicit null normalLineHeight takes priority over normal_line_height alias and equals null result',
  );
  assert.notEqual(
    textBundleContentKey({ textMetrics: { normalLineHeight: null, normal_line_height: 20 } }),
    textBundleContentKey({ textMetrics: { normalLineHeight: 20 } }),
    'explicit null normalLineHeight blocks normal_line_height alias fallback',
  );
});

test('zero JSON.stringify calls on valid hot-path inputs including special-character strings and nested bundles', () => {
  const typicalStyle = {
    fontSize: '14px', color: '#ffffff', display: 'flex', flexDirection: 'row',
    justifyContent: 'center', alignItems: 'center', opacity: 1, fontWeight: 700, zIndex: 12,
  };
  const specialStyle = { 'k|1': 'v|%:\n"😀', 'a%b': -12.5, plain: 'normal' };
  const typicalBundle = {
    text: 'HP: 128/200|%"\n😀',
    inline: [
      { kind: 'text', width: 48.5, ascent: 12, descent: 3, normalLineHeight: 18, text: 'HP: |%', advances: [7.5, 8, 8], firstLine: { width: 20, trimWidth: null, advances: [5, 6] } },
      { kind: 'element', nodeId: 42 },
      { kind: 'text', width: 32, ascent: 12, descent: 3, text: '128/200', textOffset: 4, advances: [8, 8, 8] },
    ],
    textMetrics: { width: 80.5, ascent: 12, descent: 3, normalLineHeight: 18, xHeight: 7, strutAscent: 11, lineAscent: 14, lineBoxHeight: 18 },
    fontMetrics: { ascent: 12, descent: 3, strutAscent: 11, normalLineHeight: 18, lineAscent: 14, lineBoxHeight: 18, primaryNormalLineHeight: 18, primaryLineAscent: 14 },
    metricsRev: 7,
  };
  const bundleOfficial = { text: 'HP 128', textMetrics: { ascent: 12, descent: 3, lineHeight: 16 } };

  for (let i = 0; i < 500; i += 1) {
    styleContentKey(typicalStyle);
    styleContentKey(specialStyle);
    textBundleContentKey(typicalBundle);
    textBundleContentKey(bundleOfficial);
  }

  const counted = withStringifyCounter(() => {
    let sink = '';
    for (let i = 0; i < 5000; i += 1) {
      sink = styleContentKey(i % 2 === 0 ? typicalStyle : { ...typicalStyle, zIndex: i, label: `item|${i}%` });
      sink += styleContentKey(specialStyle);
      sink += textBundleContentKey(i % 2 === 0 ? typicalBundle : { ...typicalBundle, metricsRev: 7 + (i % 5) });
      sink += textBundleContentKey(bundleOfficial);
    }
    return sink.length;
  });
  assert.equal(counted.calls, 0, `expected 0 JSON.stringify calls across 20,000 content-key invocations, got ${counted.calls}`);
  assert.ok(counted.value > 0, 'keys must be non-trivially produced (not DCE-eliminated)');
});

test('adversarial delimiter / escape / length-prefix / type-confusion samples never collide', () => {
  const attackStylePairs = [
    [{ a: '1|b:2' }, { a: '1', b: '2' }],
    [{ a: '1:2|b' }, { a: '1', b: 2 }],
    [{ a: '1' }, { a: 1 }],
    [{ a: 'true' }, { a: true }],
    [{ a: 'null' }, { a: null }],
    [{ a: '0' }, { a: 0 }],
    [{ a: 0 }, { a: -0 }],
    [{ a: '' }, { a: undefined }],
    [{ a: '' }, {}],
    [{ a: 'n' }, { a: null }],
    [{ a: '%7C' }, { a: '|' }],
    [{ a: '%25' }, { a: '%' }],
    [{ 'a|b': 'c' }, { 'a': 'b|c' }],
    [{ 'a%': 'b' }, { 'a': '%b' }],
    [{ '0': 'x', '00': 'y' }, { '0x': '0y' }],
  ];
  for (const [a, b] of attackStylePairs) {
    const la = legacyStyleKey(a), lb = legacyStyleKey(b);
    const ka = captureOutcome(styleContentKey, a), kb = captureOutcome(styleContentKey, b);
    if (la.ok && lb.ok) {
      assert.equal(ka.key === kb.key, la.key === lb.key, `style attack pair equality mismatch ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    } else {
      assert.equal(ka.ok, la.ok);
      assert.equal(kb.ok, lb.ok);
    }
  }

  const attackBundlePairs = [
    [{ text: '1|metricsRev:2' }, { text: '1', metricsRev: 2 }],
    [{ text: 'n' }, { text: 'n', inline: null }],
    [{ inline: [] }, { inline: null }],
    [{ inline: [{ kind: 'element', nodeId: 1 }] }, { inline: [{ kind: 'text', text: 'element', nodeId: 1 }] }],
    [{ inline: [{ text: '12' }, { text: '3' }] }, { inline: [{ text: '1' }, { text: '23' }] }],
    [{ inline: [{ text: 'null' }] }, { inline: [{ text: null }] }],
    [{ inline: [{ text: 's' }] }, { inline: [{ text: '' }] }],
    [{ textMetrics: { width: 0 } }, { textMetrics: null }],
    [{ textMetrics: { normalLineHeight: null } }, { textMetrics: {} }],
    [{ metricsRev: 0 }, { metricsRev: '0' }],
  ];
  for (const [a, b] of attackBundlePairs) {
    const la = legacyBundleKey(a), lb = legacyBundleKey(b);
    const ka = captureOutcome(textBundleContentKey, a), kb = captureOutcome(textBundleContentKey, b);
    if (la.ok && lb.ok) {
      assert.equal(ka.key === kb.key, la.key === lb.key, `bundle attack pair equality mismatch ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    } else {
      assert.equal(ka.ok, la.ok);
      assert.equal(kb.ok, lb.ok);
    }
  }

  const sparse = [{ kind: 'element', nodeId: 1 }, , { kind: 'element', nodeId: 2 }];
  assert.equal(legacyBundleKey({ inline: sparse }).key.includes('null'), true);
  assertSameOutcome(captureOutcome(textBundleContentKey, { inline: sparse }), legacyBundleKey({ inline: sparse }), 'sparse inline array');
  assertSameOutcome(captureOutcome(textBundleContentKey, { inline: [undefined] }), legacyBundleKey({ inline: [undefined] }), 'explicit undefined inline element');
  assertSameOutcome(captureOutcome(textBundleContentKey, { inline: [null] }), legacyBundleKey({ inline: [null] }), 'explicit null inline element rejected like legacy');
});

test('reentrant getters, inherited properties, null-prototype objects, and __proto__ behave safely without module state corruption', () => {
  const inner = { color: 'red', zIndex: 5 };
  const innerKeyBefore = styleContentKey(inner);
  const innerBundle = { text: 'reentrant|%', metricsRev: 3 };
  const innerBundleKeyBefore = textBundleContentKey(innerBundle);
  const outer = { fontSize: 16 };
  let reentered = 0;
  Object.defineProperty(outer, 'trigger', {
    enumerable: true,
    get() {
      reentered += 1;
      assert.equal(styleContentKey(inner), innerKeyBefore, 'reentrant style key call from getter returns canonical key');
      assert.equal(textBundleContentKey(innerBundle), innerBundleKeyBefore, 'reentrant bundle key call from getter returns canonical key');
      return 'after';
    },
  });
  const key = styleContentKey(outer);
  assert.ok(reentered >= 1, 'outer getter invoked and reentered key functions safely');
  assert.equal(key, styleContentKey({ fontSize: 16, trigger: 'after' }));
  assertSameOutcome(captureOutcome(styleContentKey, outer), legacyStyleKey(outer), 'outer style after reentry');
  assertSameOutcome(captureOutcome(styleContentKey, inner), legacyStyleKey(inner), 'inner style after reentry');
  assertSameOutcome(captureOutcome(textBundleContentKey, { text: 'reentrant' }), legacyBundleKey({ text: 'reentrant' }), 'bundle after reentry');

  for (const makeProtoVal of [
    () => { const o = {}; defineOwn(o, '__proto__', 'primitive-ignored-by-setter'); defineOwn(o, 'b', 2); return o; },
    () => { const o = {}; defineOwn(o, '__proto__', null); defineOwn(o, 'b', 2); return o; },
    () => { const o = {}; defineOwn(o, '__proto__', { bad: 1 }); defineOwn(o, 'b', 2); return o; },
  ]) {
    const o = makeProtoVal();
    assertSameOutcome(captureOutcome(styleContentKey, o), legacyStyleKey(o), '__proto__ own property handling');
  }

  const protoParent = { inheritedShouldIgnore: 'yes' };
  const childStyle = Object.create(protoParent);
  defineOwn(childStyle, 'own', 'v');
  assertSameOutcome(captureOutcome(styleContentKey, childStyle), legacyStyleKey(childStyle), 'inherited style properties ignored');
  assertSameOutcome(captureOutcome(textBundleContentKey, Object.assign(Object.create({ textMetrics: { width: 99 } }), { text: 'ok' })), legacyBundleKey({ text: 'ok' }), 'inherited textMetrics ignored');

  const nullProtoStyle = Object.create(null);
  nullProtoStyle.a = 'x|y';
  nullProtoStyle.b = -0;
  assertSameOutcome(captureOutcome(styleContentKey, nullProtoStyle), legacyStyleKey(nullProtoStyle), 'null-prototype style object');
  const nullProtoBundle = Object.create(null);
  nullProtoBundle.text = 'null-proto';
  nullProtoBundle.metrics_rev = 3;
  assertSameOutcome(captureOutcome(textBundleContentKey, nullProtoBundle), legacyBundleKey(nullProtoBundle), 'null-prototype bundle object');
});

test('Lk2Session.applyDeltaOps dedup and UPSERT_IMMUTABLE rejection work identically with new content keys', () => {
  const base = createEmptyTreeState(0);
  const style = { fontSize: 14, color: 'red', b: -0 };
  const bundle = { text: 'hello|world:1', metricsRev: 2, textMetrics: { width: 50, ascent: 10 } };
  const first = applyDeltaOps(base, [
    { op: LK2_OPCODES.UPSERT_STYLE, styleId: 1, style },
    { op: LK2_OPCODES.UPSERT_TEXT, textId: 1, bundle },
  ]);
  assert.equal(styleContentKey(style), styleContentKey(normalizeStyle(style)));

  const equivalentSecond = applyDeltaOps(first, [
    { op: LK2_OPCODES.UPSERT_STYLE, styleId: 1, style: { b: 0, color: 'red', fontSize: 14 } },
    { op: LK2_OPCODES.UPSERT_TEXT, textId: 1, bundle: { metrics_rev: 2, textMetrics: { ascent: 10, width: 50 }, text: 'hello|world:1' } },
  ]);
  assert.deepEqual(equivalentSecond.styles.get(1), first.styles.get(1));

  assert.throws(
    () => applyDeltaOps(first, [{ op: LK2_OPCODES.UPSERT_STYLE, styleId: 1, style: { fontSize: '14', color: 'red', b: 0 } }]),
    (error) => error.code === 'UPSERT_IMMUTABLE',
  );
  assert.throws(
    () => applyDeltaOps(first, [{ op: LK2_OPCODES.UPSERT_TEXT, textId: 1, bundle: { text: 'hello|world:1', metricsRev: 3, textMetrics: { width: 50, ascent: 10 } } }]),
    (error) => error.code === 'UPSERT_IMMUTABLE',
  );
});

test('frame.mjs source hygiene: pure LF, no node:/eval/TextEncoder/process/Date.now/Math.random/performance', () => {
  const source = readFileSync(new URL('../../src/lk2/frame.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(source), false);
  assert.equal(source.includes('eval('), false);
  assert.equal(source.includes('new Function'), false);
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.equal(source.includes('process.'), false);
  assert.equal(source.includes('Date.now'), false);
  assert.equal(source.includes('Math.random'), false);
  assert.equal(source.includes('performance'), false);
  assert.equal(/(^|[^\w.])window\s*[.[]/.test(source), false);
  assert.equal(source.includes('document.'), false);
});

test('textBundleContentKey never pre-reads entry fields before validation (R1 P2-1 regressions)', () => {
  const withThrowingUnusedGetters = (base) => {
    Object.defineProperties(base, {
      advances: { enumerable: true, get() { throw new Error('element advances getter must never be read'); } },
      firstLine: { enumerable: true, get() { throw new Error('element firstLine getter must never be read'); } },
      first_line: { enumerable: true, get() { throw new Error('element first_line getter must never be read'); } },
      text: { enumerable: true, get() { throw new Error('element text getter must never be read'); } },
    });
    return base;
  };
  const elementInputs = [
    { kind: 'element', nodeId: 7 },
    { kind: 1, node_id: 9 },
    { type: 'Element', id: 11 },
    { nodeId: 13 },
  ];
  for (const base of elementInputs) {
    const bundle = { text: 'with-element', inline: [withThrowingUnusedGetters(base)], metricsRev: 4 };
    const expected = legacyBundleKey(bundle);
    assert.equal(expected.ok, true);
    assert.equal(typeof textBundleContentKey(bundle), 'string');
    assert.equal(textBundleContentKey(bundle), textBundleContentKey(normalizeTextBundle(bundle)));
  }

  const log = [];
  const tracked = (tag, props) => {
    const obj = {};
    for (const [key, value] of Object.entries(props)) {
      Object.defineProperty(obj, key, {
        enumerable: true,
        configurable: true,
        get() {
          log.push(`${tag}.${key}`);
          return value;
        },
      });
    }
    return obj;
  };

  const firstLineObj = tracked('fl', {
    width: 20, ascent: 10, descent: 3, advances: [4, 5, 6], lineHeight: 99,
  });
  const textEntry = tracked('e0', {
    kind: 'text',
    width: 48.5,
    ascent: 12,
    descent: 3,
    normalLineHeight: 18,
    lineHeight: 99,
    text: 'hi',
    advances: [8, 8],
    firstLine: firstLineObj,
  });
  const elementEntry = tracked('e1', {
    kind: 'element',
    nodeId: 42,
    advances: [1, 2],
    firstLine: { width: 5 },
    text: 'ignored',
  });
  const tm = tracked('tm', { width: 80, ascent: 12, descent: 3 });
  const fm = tracked('fm', { ascent: 12, descent: 3, strutAscent: 11 });
  const bundle = tracked('b', {
    text: 'outer',
    inline: [textEntry, elementEntry],
    textMetrics: tm,
    fontMetrics: fm,
    metricsRev: 7,
  });

  log.length = 0;
  const keyWithGetters = textBundleContentKey(bundle);
  const keyLog = log.slice();
  log.length = 0;
  const legacyJson = JSON.stringify(normalizeTextBundle(bundle));
  const legacyLog = log.slice();
  const normalized = normalizeTextBundle(bundle);
  assert.equal(typeof legacyJson, 'string');
  assert.equal(keyWithGetters, textBundleContentKey(normalized), 'getter-backed bundle key matches normalized bundle key');
  assert.deepEqual(keyLog, legacyLog, 'getter read sequence matches legacy normalizeTextBundle exactly');

  for (const forbidden of [
    'e1.advances', 'e1.firstLine', 'e1.text',
    'e0.lineHeight', 'fl.lineHeight',
  ]) {
    assert.equal(keyLog.includes(forbidden), false, `${forbidden} must never be read by normalize`);
  }
  assert.ok(keyLog.includes('e0.width') && keyLog.includes('fl.width'), 'text entry and firstLine getters were read');
  assert.ok(keyLog.includes('e1.nodeId'), 'element entry nodeId was read');

  log.length = 0;
  const elementOnly = { inline: [tracked('el', { kind: 'element', nodeId: 5, advances: [1], firstLine: null })] };
  textBundleContentKey(elementOnly);
  assert.deepEqual(log.filter((x) => x === 'el.advances' || x === 'el.firstLine'), [], 'element entry advances/firstLine never touched');

  const makeAbortBundle = () => {
    const laterLog = [];
    const later = {};
    for (const prop of ['kind', 'width', 'advances', 'firstLine', 'text']) {
      Object.defineProperty(later, prop, {
        enumerable: true,
        get() {
          laterLog.push(prop);
          return prop === 'kind' ? 'text' : prop === 'advances' ? [1] : 1;
        },
      });
    }
    return { bundle: { inline: [{ kind: 'text', width: 'bad' }, later] }, laterLog };
  };
  {
    const expected = legacyBundleKey(makeAbortBundle().bundle);
    assert.equal(expected.ok, false);
    const { bundle, laterLog } = makeAbortBundle();
    const actual = captureOutcome(textBundleContentKey, bundle);
    assertSameOutcome(actual, expected, 'inline[0] invalid width abort');
    assert.equal(actual.code, 'INVALID_NUMBER');
    assert.deepEqual(laterLog, [], 'later inline entries must not be touched after inline[0] width validation fails');
  }
  {
    const laterLog = [];
    const later = {};
    Object.defineProperty(later, 'advances', { enumerable: true, get() { laterLog.push('advances'); return [1]; } });
    const input = { inline: [null, later] };
    const expected = legacyBundleKey(input);
    const actual = captureOutcome(textBundleContentKey, input);
    assertSameOutcome(actual, expected, 'inline[0] null abort');
    assert.deepEqual(laterLog, [], 'inline[1] untouched when inline[0] is null');
  }
});

test('textBundleContentKey matches legacy errors for non-array advances lengths (R1 P2-1)', () => {
  const badLengths = [1.5, -100, NaN, Infinity, -Infinity, 1e10, 0.1, '4', {}];
  const placements = [
    (adv) => ({ inline: [{ kind: 'text', advances: adv }] }),
    (adv) => ({ inline: [{ kind: 'text', firstLine: { advances: adv } }] }),
    (adv) => ({ inline: [{ kind: 'text', first_line: { advances: adv } }] }),
    (adv) => ({ inline: [{ kind: 'text', width: 'bad', advances: adv }] }),
    (adv) => ({ inline: [{ kind: 'text', width: 10, firstLine: { width: 'bad', advances: adv } }] }),
    (adv) => ({ inline: [{ kind: 'text', advances: adv }, null] }),
  ];

  for (const advInput of badLengths) {
    for (const wrap of placements) {
      const input = wrap(advInput);
      const expected = legacyBundleKey(input);
      const actual = captureOutcome(textBundleContentKey, input);
      assertSameOutcome(actual, expected, `bad advances ${String(advInput && advInput.length)} in ${JSON.stringify(Object.keys(input.inline[0] || {}))}`);
      assert.equal(expected.ok, false);
      assert.equal(actual.name, 'Lk2EncodeError');
      assert.ok(actual.code === 'INVALID_TYPE' || actual.code === 'INVALID_NUMBER');
      assert.notEqual(actual.code, undefined);
      assert.equal(actual.message.startsWith('RangeError'), false);
    }
  }

  const nonIntegerContainer = { advances: { length: 1.5, 0: 2 } };
  assertSameOutcome(captureOutcome(textBundleContentKey, { inline: [nonIntegerContainer] }), legacyBundleKey({ inline: [nonIntegerContainer] }), 'array-like non-array advances');
});

test('textBundleContentKey handles large advances arrays beyond initial capacity without collision', () => {
  const rng = makeRng(0x12345678);
  const samples = [];
  for (let i = 0; i < 300; i += 1) {
    const inlineCount = rng.int(40);
    const inline = [];
    for (let j = 0; j < inlineCount; j += 1) {
      if (rng.next() < 0.3) {
        inline.push({ kind: 'element', nodeId: j + 1 });
      } else {
        const advLen = rng.int(250);
        const advances = [];
        for (let k = 0; k < advLen; k += 1) advances.push((rng.int(10000) - 5000) / 8);
        const flAdvLen = rng.int(200);
        const flAdvances = [];
        for (let k = 0; k < flAdvLen; k += 1) flAdvances.push(k * 0.5);
        inline.push({
          kind: 'text',
          width: rng.int(500),
          text: `t${j}|${i}`,
          advances,
          firstLine: { width: 12, advances: flAdvances },
        });
      }
    }
    const input = { text: `bundle-${i}`, inline, metricsRev: i };
    const expected = legacyBundleKey(input);
    assert.equal(expected.ok, true);
    const key = textBundleContentKey(input);
    assert.equal(typeof key, 'string');
    assert.equal(key, textBundleContentKey(normalizeTextBundle(input)), 'large advances key must be idempotent');
    samples.push({ input, key, expected });
  }
  assertIsomorphicSamples(samples, 'large-advances-bundle', 200);
});
