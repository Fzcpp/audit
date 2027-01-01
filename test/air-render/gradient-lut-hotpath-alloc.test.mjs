// M768 regression: the gradient LUT hot path no longer materializes per-stop
// objects / intermediate `.slice()` copies inside GradientTableBuilder.addStops
// and parseColorInto avoids a 4-array per stop on already-normalized inputs.
// These tests pin behavioral equivalence with the referenced old pipeline
// (normalizeStops -> slice(0, MAX_STOPS) -> key dedup -> pack), byte-identical
// LUT floats, re-entrancy safety, and non-aliasing of returned data.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GradientTableBuilder,
  buildGradientTable,
  normalizeStops,
  parseColor,
} from '../../src/air-render/batch.mjs';
import { GRADIENT_TABLE_LAYOUT } from '../../src/air-render/shaders.mjs';

const FPS = GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
const MAX = GRADIENT_TABLE_LAYOUT.MAX_STOPS;

// Straightforward reference for normalizeStops semantics (pre-M768 shape).
function refNormalize(stops) {
  const n = stops.length;
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const raw = stops[i];
    let colorValue;
    let posRaw;
    if (typeof raw === 'string') colorValue = raw;
    else if (Array.isArray(raw)) {
      if (raw.length >= 5 && typeof raw[0] === 'number') { colorValue = raw; posRaw = raw[4]; }
      else if (raw.length === 2 && typeof raw[0] === 'number') { colorValue = raw[1]; posRaw = raw[0]; }
      else if (raw.length === 2) { colorValue = raw[0]; posRaw = raw[1]; }
      else { colorValue = raw; posRaw = undefined; }
    } else if (raw && typeof raw === 'object') {
      colorValue = Object.prototype.hasOwnProperty.call(raw, 'color') ? raw.color : raw;
      posRaw = raw.pos ?? raw.offset ?? raw.position;
    }
    let pos;
    if (typeof posRaw === 'number' && Number.isFinite(posRaw)) pos = posRaw;
    else if (typeof posRaw === 'string' && posRaw.trim() !== '') {
      const t = posRaw.trim();
      const v = t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
      if (Number.isFinite(v)) pos = v;
    }
    out[i] = { color: parseColor(colorValue), pos };
  }
  if (out[0].pos === undefined) out[0].pos = 0;
  if (n > 1 && out[n - 1].pos === undefined) out[n - 1].pos = 1;
  let i = 0;
  while (i < n) {
    if (out[i].pos !== undefined) { i += 1; continue; }
    const prev = i - 1;
    let next = i;
    while (next < n && out[next].pos === undefined) next += 1;
    if (prev < 0 || next >= n) break;
    const p0 = out[prev].pos;
    const p1 = out[next].pos;
    const span = next - prev;
    for (let k = i; k < next; k += 1) out[k].pos = p0 + ((p1 - p0) * (k - prev)) / span;
    i = next;
  }
  let prevPos = 0;
  for (let k = 0; k < n; k += 1) {
    let p = out[k].pos;
    if (typeof p !== 'number' || !Number.isFinite(p)) p = 0;
    p = p < 0 ? 0 : (p > 1 ? 1 : p);
    if (p < prevPos) p = prevPos;
    out[k].pos = p === 0 ? 0 : p;
    prevPos = p;
  }
  return out;
}

function refKey(normalized) {
  const parts = new Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const s = normalized[i];
    parts[i] = `${s.pos}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}

const MIXED_FORMS = [
  [1, 0, 0, 1],
  [0, 1, 0, 0.5, 0.25],
  [0.5, [0, 0, 1, 1]],
  [0.75, { r: 1, g: 1, b: 0, a: 0.9 }],
  { r: 0.2, g: 0.3, b: 0.4, a: 0.6, offset: '80%' },
  [0.1, 0.2, 0.3],
];

test('M768 normalizeStops matches reference across stop entry forms', () => {
  const got = normalizeStops(MIXED_FORMS);
  const want = refNormalize(MIXED_FORMS);
  assert.deepEqual(got, want);
});

test('M768 normalizeStops omitted interior positions distribute and clamp non-decreasing', () => {
  const stops = [
    { color: [0, 0, 0, 1] },
    { color: [1, 0, 0, 1] },
    { color: [0, 1, 0, 1] },
    { color: [0, 0, 1, 1], pos: 0.9 },
    [0.1, [1, 1, 1, 1]],
    { r: 0.5, g: 0.5, b: 0.5, a: 1, pos: -3 },
  ];
  const got = normalizeStops(stops);
  const want = refNormalize(stops);
  assert.deepEqual(got, want);
  for (let i = 1; i < got.length; i += 1) assert.ok(got[i].pos >= got[i - 1].pos);
});

test('M768 normalizeStops returns fresh unaliased objects and arrays', () => {
  const input = [[1, 0, 0, 1], [0, 1, 0, 1]];
  const a = normalizeStops(input);
  const b = normalizeStops(input);
  assert.notEqual(a, b);
  assert.notEqual(a[0], b[0]);
  assert.notEqual(a[0].color, b[0].color);
  assert.notEqual(a[0].color, input[0]);
  a[0].color[0] = 0.5;
  a[0].pos = 0.25;
  assert.deepEqual(b, normalizeStops(input));
  assert.deepEqual(b[0].color, [1, 0, 0, 1]);
});

test('M768 normalizeStops rejects hostile inputs without leaking internal state', () => {
  assert.throws(() => normalizeStops(null), RangeError);
  assert.throws(() => normalizeStops([]), RangeError);
  assert.throws(() => normalizeStops([42]), TypeError);
  assert.throws(() => normalizeStops([[1]]), TypeError);
});

// Reference build emulating the pre-M768 addStops pipeline via normalizeStops.
function refBuild(stopsList) {
  const used = new Map();
  const floats = [];
  let stopCount = 0;
  for (const item of stopsList) {
    const stops = Array.isArray(item) ? item : (item.stops || item.gradient.stops);
    const normalized = normalizeStops(stops).slice(0, MAX);
    const key = refKey(normalized);
    if (used.has(key)) continue;
    used.set(key, stopCount);
    for (const s of normalized) {
      floats.push(s.color[0], s.color[1], s.color[2], s.color[3], s.pos, 0, 0, 0);
    }
    stopCount += normalized.length;
  }
  return { floats, stopCount };
}

test('M768 addStops LUT floats are byte-identical to the normalize-based pipeline', () => {
  const list = [
    MIXED_FORMS,
    [[1, 0, 0, 1], [0, 0, 1, 1]],
    { stops: [{ offset: 0, color: [0.1, 0.2, 0.3, 0.4] }, { offset: 1, color: [0.9, 0.8, 0.7, 0.6] }] },
    // duplicate of the second gradient -> dedup hit, no new texels
    [[1, 0, 0, 1], [0, 0, 1, 1]],
  ];
  const builder = new GradientTableBuilder();
  const bases = list.map((item) => builder.addGradient(item));
  const ref = refBuild(list);
  assert.equal(builder.stopCount, ref.stopCount);
  assert.equal(builder.data.length, new Float32Array(Math.max(128, ref.stopCount * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP) * 4).length);
  const got = builder.data.subarray(0, ref.floats.length);
  // builder.data is a Float32Array; round the reference through f32 the same way
  assert.deepEqual(Array.from(got), Array.from(new Float32Array(ref.floats)));
  // dedup hit returned the same base as the first occurrence
  assert.equal(bases[3], bases[1]);
});

test('M768 buildGradientTable equals sequential addStops on the same builder', () => {
  const list = [MIXED_FORMS, [[1, 0, 0, 1], [0, 0, 1, 1]]];
  const desc = buildGradientTable(list);
  const b = new GradientTableBuilder();
  for (const item of list) b.addStops(Array.isArray(item) ? item : item.stops);
  assert.equal(desc.stopCount, b.stopCount);
  assert.equal(desc.version, b.version);
  assert.deepEqual(Array.from(desc.data.subarray(0, desc.stopCount * FPS)), Array.from(b.data.subarray(0, b.stopCount * FPS)));
});

test('M768 addStops over MAX_STOPS keeps only the 64-stop prefix and still validates the tail', () => {
  const stops = Array.from({ length: 70 }, (_, i) => ({ color: [i / 69, 0, 0, 1], pos: i / 69 }));
  const b = new GradientTableBuilder();
  assert.equal(b.addStops(stops), 0);
  assert.equal(b.stopCount, MAX);
  const lastBase = (MAX - 1) * FPS;
  assert.equal(b.data[lastBase], Math.fround(63 / 69));
  assert.equal(b.data[lastBase + 4], Math.fround(63 / 69));
  // the pre-M768 pipeline normalized the whole array, so a malformed tail entry threw
  const hostile = stops.slice(0, 69).concat([[1]]);
  assert.throws(() => b.addStops(hostile), TypeError);
  assert.equal(b.stopCount, MAX, 'failed addStops must not mutate the table');
  const invalidStillChecked = stops.slice(0, 69).concat([{ color: 42 }]);
  assert.throws(() => b.addStops(invalidStillChecked), TypeError);
});

test('M768 addStops dedup hit does not bump version or append texels', () => {
  const b = new GradientTableBuilder();
  const first = b.addStops([[1, 0, 0, 1], [0, 1, 0, 1]]);
  const versionAfterFirst = b.version;
  const countAfterFirst = b.stopCount;
  const second = b.addStops([[1, 0, 0, 1], [0, 1, 0, 1]]);
  assert.equal(second, first);
  assert.equal(b.version, versionAfterFirst);
  assert.equal(b.stopCount, countAfterFirst);
});

test('M768 addStops rejects invalid stop lists and non-finite length consistently', () => {
  const b = new GradientTableBuilder();
  assert.throws(() => b.addStops(null), RangeError);
  assert.throws(() => b.addStops([]), RangeError);
  assert.throws(() => b.addStops([1]), TypeError);
  assert.throws(() => b.addStops({ length: 2.5, 0: [1, 0, 0, 1], 1: [0, 1, 0, 1] }), RangeError);
  assert.equal(b.stopCount, 0);
});

test('M768 addStops re-entrant call from a stop getter does not corrupt the outer normalization', () => {
  const b = new GradientTableBuilder();
  const inner = [[0, 0, 1, 1], [1, 1, 0, 1]];
  let innerBase = -1;
  const stops = [
    { color: [1, 0, 0, 1], pos: 0 },
    {
      get color() {
        innerBase = b.addStops(inner);
        return [0, 1, 0, 1];
      },
      pos: 1,
    },
  ];
  const outerBase = b.addStops(stops);
  assert.equal(innerBase, 0);
  assert.equal(outerBase, 2);
  // outer texels intact at its base
  const o = outerBase * FPS;
  assert.deepEqual(Array.from(b.data.subarray(o, o + FPS)), [1, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(b.data.subarray(o + FPS, o + 2 * FPS)), [0, 1, 0, 1, 1, 0, 0, 0]);
  // inner texels intact at base 0
  assert.deepEqual(Array.from(b.data.subarray(0, FPS)), [0, 0, 1, 1, 0, 0, 0, 0]);
});

test('M768 addStops never returns or exposes shared scratch arrays', () => {
  const b = new GradientTableBuilder();
  const base = b.addStops([[1, 0, 0, 1], [0, 1, 0, 1]]);
  assert.equal(typeof base, 'number');
  const before = Array.from(b.data.subarray(0, 2 * FPS));
  // a caller mutating its own input arrays after interning must not affect the LUT
  const input = [[1, 0, 0, 1], [0, 1, 0, 1]];
  const b2 = new GradientTableBuilder();
  b2.addStops(input);
  input[0][0] = 0.123;
  input[1][3] = 0.456;
  assert.deepEqual(Array.from(b2.data.subarray(0, 2 * FPS)), before);
  // normalizeStops output mutated after the fact does not bleed into the builder
  const norm = normalizeStops([[1, 0, 0, 1], [0, 1, 0, 1]]);
  norm[0].color[0] = 9;
  norm[0].pos = 0.9;
  const b3 = new GradientTableBuilder();
  b3.addStops([[1, 0, 0, 1], [0, 1, 0, 1]]);
  assert.deepEqual(Array.from(b3.data.subarray(0, 2 * FPS)), before);
});
