import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_FIELD_KEYS,
  computeFontMetricsId,
  encodeNormalizedStyleRecord,
  encodeNormalizedTextBundle,
  encodeStyleRecord,
  encodeTextBundle,
  normalizeStyle,
  normalizeTextBundle,
  styleContentKey,
  styleContentKeyNormalized,
  styleFontMetricsCacheKey,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function capture(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, name: error && error.name, code: error && error.code, message: error && error.message };
  }
}

const FONT_FIELDS = Object.freeze([
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch',
  'letterSpacing', 'wordSpacing', 'textTransform', 'fontVariantNumeric',
  'fontFeatureSettings', 'fontKerning', 'direction', 'writingMode',
  'textOrientation', 'unicodeBidi', 'lang', 'opticalSizing', 'variationSettings', 'synthesis',
]);

const STYLE_VALUE_POOL = [
  'block', 'flex', '10px', '12.5px', 'calc(1px + 2%)', 'a|b', '50%', '10%', '0', '1',
  '\u00e9', '\ud800', '\u4e2d\u6587', 'normal', 'tabular-nums', 'bold', 'italic', 'ltr',
  0, -0, 1, 14.5, -3, 0.25, true, false, null,
];

function randomStyle(rand) {
  const style = {};
  const extraKeys = ['zIndex', 'customProp', 'aa', '__x', 'label|1', 'pct%', 'zz'];
  const keyPool = [...STYLE_FIELD_KEYS, ...extraKeys];
  const count = rand() < 0.15 ? 0 : 1 + Math.floor(rand() * 12);
  for (let i = 0; i < count; i += 1) {
    const key = keyPool[Math.floor(rand() * keyPool.length)];
    if (rand() < 0.1) {
      style[key] = undefined;
    } else {
      style[key] = STYLE_VALUE_POOL[Math.floor(rand() * STYLE_VALUE_POOL.length)];
    }
  }
  if (rand() < 0.08) {
    for (let i = 0; i < 30; i += 1) {
      style[`extra${String(i).padStart(2, '0')}`] = i % 3 === 0 ? `v|${i}%` : i;
    }
  }
  return style;
}

test('styleContentKeyNormalized matches canonical styleContentKey and encodeNormalizedStyleRecord matches encodeStyleRecord bytes', () => {
  const fixed = [
    {},
    null,
    { width: '10px', height: '20px', fontSize: 14, display: 'flex' },
    { width: '10px', display: 'flex', height: '20px' },
    { a: null, b: 'x|y%z', c: 0, d: -0, e: true, f: false },
    { width: undefined, height: '1px' },
    { '10': 'a', '2': 'b' },
    JSON.parse('{"__proto__":"x","fontSize":"12px"}'),
    { fontFamily: 'DejaVu Sans, sans-serif', fontSize: '16px', fontWeight: '700', fontStyle: 'italic', letterSpacing: '0.5px' },
    { text: 'a\ud800b', value: '\udc00', extra: 1.25 },
  ];
  {
    const big = {};
    for (let i = 0; i < 32; i += 1) big[`k${String(i).padStart(2, '0')}`] = i % 2 === 0 ? `v|${i}` : i;
    fixed.push(big);
  }
  const rand = mulberry32(0x248a);
  const samples = fixed.slice();
  for (let i = 0; i < 400; i += 1) samples.push(randomStyle(rand));

  for (const input of samples) {
    const normalized = normalizeStyle(input);
    const keyFromInput = styleContentKey(input);
    const keyCanonical = styleContentKey(normalized);
    assert.equal(keyCanonical, keyFromInput, `normalized key drift on ${JSON.stringify(input)}`);
    assert.equal(styleContentKeyNormalized(normalized), keyCanonical, `fast key mismatch on ${JSON.stringify(input)}`);

    const canonicalBytes = encodeStyleRecord(input);
    const fastBytes = encodeNormalizedStyleRecord(normalized, computeFontMetricsId(normalized));
    assert.deepEqual(Array.from(fastBytes), Array.from(canonicalBytes), `style bytes mismatch on ${JSON.stringify(input)}`);
    const fastNoId = encodeNormalizedStyleRecord(normalized);
    assert.deepEqual(Array.from(fastNoId), Array.from(canonicalBytes), `style bytes without cached id mismatch on ${JSON.stringify(input)}`);
  }

  // Canonical error behavior is unchanged and the fast path refuses non-plain inputs.
  assert.equal(capture(() => encodeStyleRecord({ width: Number.NaN })).code, 'INVALID_STYLE_VALUE');
  assert.equal(capture(() => encodeStyleRecord({ width: [1] })).code, 'INVALID_STYLE_VALUE');
  assert.equal(capture(() => encodeNormalizedStyleRecord(null)).code, 'INVALID_TYPE');
  assert.equal(capture(() => encodeNormalizedStyleRecord([])).code, 'INVALID_TYPE');
  assert.equal(capture(() => encodeNormalizedStyleRecord({ width: '10px' }, -1)).code, 'OUT_OF_RANGE');
});

test('styleContentKeyNormalized falls back to canonical key for non-normalized or unsorted styles', () => {
  const cases = [
    { b: 1, a: 2 },
    { a: 2, b: undefined, c: 3 },
    { '2': 'b', '10': 'a' },
    { width: Number.NaN },
    { a: [1] },
    Object.assign(Object.create({ inherited: 'x' }), { a: '1' }),
    [],
    null,
  ];
  for (const input of cases) {
    const expected = capture(() => styleContentKey(input));
    const actual = capture(() => styleContentKeyNormalized(input));
    assert.deepEqual(actual, expected, `fallback outcome mismatch on ${String(JSON.stringify(input))}`);
  }
  const numeric = normalizeStyle({ '10': 'a', '2': 'b' });
  assert.equal(styleContentKeyNormalized(numeric), styleContentKey(numeric));
});

test('styleFontMetricsCacheKey is a sound cache key: equal keys always yield equal computeFontMetricsId', () => {
  const rand = mulberry32(0x248b);
  const fontValuePool = ['sans-serif', 'serif', 'monospace', 'DejaVu Sans, sans-serif', '16px', '12pt', 'bold', '700',
    'italic', 'oblique 10deg', 'condensed', '0.5px', '2px', 'uppercase', 'tabular-nums', 'tnum', 'normal', '\u4e2d\u6587'];
  const samples = [{}, { fontSize: '16px', fontFamily: 'serif' }, Object.create({ fontSize: '99px' })];
  for (let i = 0; i < 300; i += 1) {
    const style = {};
    for (const key of FONT_FIELDS) {
      const r = rand();
      if (r < 0.45) continue;
      if (r < 0.5) {
        style[key] = Math.floor(rand() * 30);
      } else {
        style[key] = fontValuePool[Math.floor(rand() * fontValuePool.length)];
      }
    }
    if (rand() < 0.5) style.width = `${10 + i}px`;
    if (rand() < 0.2) style.fontSize = undefined;
    samples.push(style);
  }

  const idByKey = new Map();
  for (const style of samples) {
    const key = styleFontMetricsCacheKey(style);
    const id = computeFontMetricsId(style);
    if (idByKey.has(key)) {
      assert.equal(id, idByKey.get(key), `font metrics id collision mismatch for key ${key}`);
    } else {
      idByKey.set(key, id);
    }
  }
  assert.ok(idByKey.size > 1, 'fuzz must exercise multiple font signature keys');

  // Irrelevant fields do not change the key or the id.
  const base = { fontFamily: 'DejaVu Sans, sans-serif', fontSize: '14px', fontWeight: '600', width: '12px', display: 'block' };
  const variant = { ...base, fontSize: '14px', width: '999px', color: 'red', display: 'flex' };
  assert.equal(styleFontMetricsCacheKey(base), styleFontMetricsCacheKey(variant));
  assert.equal(computeFontMetricsId(base), computeFontMetricsId(variant));

  // Non-enumerable own and inherited properties are ignored like filterFontSignatureInputs (Object.keys).
  const hidden = { fontSize: '12px' };
  Object.defineProperty(hidden, 'fontWeight', { value: 'bold', enumerable: false, configurable: true });
  const inherited = Object.create({ fontFamily: 'serif' });
  inherited.fontSize = '12px';
  const plain = { fontSize: '12px' };
  assert.equal(styleFontMetricsCacheKey(hidden), styleFontMetricsCacheKey(plain));
  assert.equal(computeFontMetricsId(hidden), computeFontMetricsId(plain));
  assert.equal(styleFontMetricsCacheKey(inherited), styleFontMetricsCacheKey(plain));
  assert.equal(computeFontMetricsId(inherited), computeFontMetricsId(plain));

  // Changing any present font-signature string changes the key.
  for (const key of FONT_FIELDS) {
    const a = { [key]: 'value-a' };
    const b = { [key]: 'value-b' };
    assert.notEqual(styleFontMetricsCacheKey(a), styleFontMetricsCacheKey(b), `key must change for ${key}`);
  }
});

function randomTextBundle(rand) {
  const textPool = ['', 'abc', '\u4e2d\u6587', 'a\ud800b', '\udc00', '\ud83d\ude00', 'x|y%z', '2:00'];
  const pickString = () => textPool[Math.floor(rand() * textPool.length)];
  const num = (lo, hi) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;
  const optNum = () => (rand() < 0.5 ? null : num(0, 30));
  const advances = rand() < 0.5 ? null : Array.from({ length: 1 + Math.floor(rand() * 4) }, () => num(0, 20));

  const inline = rand() < 0.4 ? null : Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, index) => {
    if (rand() < 0.25) return { kind: 'element', nodeId: 1 + Math.floor(rand() * 1000) };
    const entry = {
      kind: 'text',
      width: num(0, 200),
      ascent: num(0, 20),
      descent: num(0, 10),
      normalLineHeight: optNum(),
      trimWidth: optNum(),
      strutAscent: num(0, 20),
      text: rand() < 0.8 ? pickString() : null,
      textOffset: rand() < 0.5 ? null : Math.floor(rand() * 100),
      advances: rand() < 0.5 ? null : Array.from({ length: Math.floor(rand() * 4) }, () => num(0, 20)),
      lineAscent: num(0, 20),
      lineBoxHeight: num(0, 30),
      advanceOnly: rand() < 0.2,
      naturalLineHeight: optNum(),
      firstLine: rand() < 0.3 ? null : {
        width: num(0, 100),
        ascent: num(0, 20),
        descent: num(0, 10),
        normalLineHeight: optNum(),
        trimWidth: optNum(),
        strutAscent: num(0, 20),
        naturalLineHeight: optNum(),
        lineAscent: num(0, 20),
        lineBoxHeight: num(0, 30),
        advances: rand() < 0.5 ? null : Array.from({ length: Math.floor(rand() * 3) }, () => num(0, 20)),
      },
    };
    if (index === 0 && rand() < 0.2) entry.text = undefined;
    return entry;
  });

  return {
    text: pickString(),
    inline,
    textMetrics: rand() < 0.5 ? null : {
      width: num(0, 200),
      ascent: num(0, 20),
      descent: num(0, 10),
      normalLineHeight: optNum(),
      xHeight: num(0, 10),
      strutAscent: num(0, 20),
      lineAscent: num(0, 20),
      lineBoxHeight: num(0, 30),
    },
    fontMetrics: rand() < 0.5 ? null : {
      ascent: num(0, 20),
      descent: num(0, 10),
      strutAscent: num(0, 20),
      normalLineHeight: optNum(),
      lineAscent: num(0, 20),
      lineBoxHeight: num(0, 30),
      primaryNormalLineHeight: optNum(),
      primaryLineAscent: optNum(),
    },
    metricsRev: Math.floor(rand() * 5),
    advances,
  };
}

test('encodeNormalizedTextBundle matches canonical encodeTextBundle bytes and empty bundle constant', () => {
  const empty = normalizeTextBundle({});
  const emptyBytes = encodeNormalizedTextBundle(empty);
  assert.deepEqual(Array.from(emptyBytes), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(encodeTextBundle({})), Array.from(emptyBytes));
  assert.equal(textBundleContentKey({}), textBundleContentKey({
    text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0,
  }));

  const fixed = [
    {},
    { text: '' },
    { text: 'hello' },
    { text: '\ud800' },
    { text: 'a\ud800b\udc00c\ud83d\ude00' },
    { text: 'hi', inline: [{ kind: 'text', text: 'hi', width: 12, advances: [5, 7], advanceOnly: false }] },
    { text: '', inline: [{ kind: 'element', nodeId: 7 }], metricsRev: 3 },
    {
      text: 'x',
      inline: [{
        kind: 'text',
        text: 'x',
        width: 9,
        ascent: 8,
        descent: 2,
        normalLineHeight: 10,
        trimWidth: 9,
        strutAscent: 8,
        lineAscent: 8,
        lineBoxHeight: 10,
        firstLine: { width: 9, ascent: 8, descent: 2, advances: [4, 5] },
      }],
      textMetrics: { width: 9, ascent: 8, descent: 2, normalLineHeight: 10, xHeight: 4, strutAscent: 8, lineAscent: 8, lineBoxHeight: 10 },
      fontMetrics: { ascent: 8, descent: 2, strutAscent: 8, normalLineHeight: 10, lineAscent: 8, lineBoxHeight: 10 },
      metricsRev: 2,
    },
  ];
  const rand = mulberry32(0x248c);
  for (let i = 0; i < 250; i += 1) fixed.push(randomTextBundle(rand));

  for (const input of fixed) {
    const normalized = normalizeTextBundle(input);
    const canonical = encodeTextBundle(input);
    const fast = encodeNormalizedTextBundle(normalized);
    assert.deepEqual(Array.from(fast), Array.from(canonical), `bundle bytes mismatch on ${JSON.stringify(input)}`);
  }

  // Sparse/invalid inputs keep the canonical error outcomes on both paths.
  const sparse = new Array(1);
  const sparseCanonical = capture(() => encodeTextBundle({ inline: sparse }));
  const sparseNormalized = capture(() => encodeNormalizedTextBundle(normalizeTextBundle({ inline: sparse })));
  assert.equal(sparseCanonical.code, 'INVALID_TYPE');
  assert.equal(sparseNormalized.code, sparseCanonical.code);
  assert.equal(capture(() => encodeNormalizedTextBundle(null)).code, 'INVALID_TYPE');
  assert.equal(capture(() => encodeTextBundle({ metricsRev: -1 })).code, 'OUT_OF_RANGE');
  assert.equal(capture(() => encodeNormalizedTextBundle([])).code, 'INVALID_TYPE');
});
