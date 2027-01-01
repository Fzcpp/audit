import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

const ATTRIB_NAMES = [
  'aPosSize',
  'aMatLoc1',
  'aMatLoc2',
  'aRadius',
  'aColor',
  'aParams',
  'aExtra',
  'aBorderColor',
  'aClipRect',
  'aUVRect',
];

// Reference copy of the pre-HOTB01 writeInstance body: every component goes
// through `Number(v[k]) || 0`. writeInstance must stay byte-identical to this.
function writeInstanceLegacy(target, instanceIndex, fields) {
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  let v;
  v = fields.aPosSize;
  if (v) { target[base] = Number(v[0]) || 0; target[base + 1] = Number(v[1]) || 0; target[base + 2] = Number(v[2]) || 0; target[base + 3] = Number(v[3]) || 0; }
  v = fields.aMatLoc1;
  if (v) { target[base + 4] = Number(v[0]) || 0; target[base + 5] = Number(v[1]) || 0; target[base + 6] = Number(v[2]) || 0; target[base + 7] = Number(v[3]) || 0; }
  v = fields.aMatLoc2;
  if (v) { target[base + 8] = Number(v[0]) || 0; target[base + 9] = Number(v[1]) || 0; target[base + 10] = Number(v[2]) || 0; target[base + 11] = Number(v[3]) || 0; }
  v = fields.aRadius;
  if (v) { target[base + 12] = Number(v[0]) || 0; target[base + 13] = Number(v[1]) || 0; target[base + 14] = Number(v[2]) || 0; target[base + 15] = Number(v[3]) || 0; }
  v = fields.aColor;
  if (v) { target[base + 16] = Number(v[0]) || 0; target[base + 17] = Number(v[1]) || 0; target[base + 18] = Number(v[2]) || 0; target[base + 19] = Number(v[3]) || 0; }
  v = fields.aParams;
  if (v) { target[base + 20] = Number(v[0]) || 0; target[base + 21] = Number(v[1]) || 0; target[base + 22] = Number(v[2]) || 0; target[base + 23] = Number(v[3]) || 0; }
  v = fields.aExtra;
  if (v) { target[base + 24] = Number(v[0]) || 0; target[base + 25] = Number(v[1]) || 0; target[base + 26] = Number(v[2]) || 0; target[base + 27] = Number(v[3]) || 0; }
  v = fields.aBorderColor;
  if (v) { target[base + 28] = Number(v[0]) || 0; target[base + 29] = Number(v[1]) || 0; target[base + 30] = Number(v[2]) || 0; target[base + 31] = Number(v[3]) || 0; }
  v = fields.aClipRect;
  if (v) { target[base + 32] = Number(v[0]) || 0; target[base + 33] = Number(v[1]) || 0; target[base + 34] = Number(v[2]) || 0; target[base + 35] = Number(v[3]) || 0; }
  v = fields.aUVRect;
  if (v) { target[base + 36] = Number(v[0]) || 0; target[base + 37] = Number(v[1]) || 0; target[base + 38] = Number(v[2]) || 0; target[base + 39] = Number(v[3]) || 0; }
  v = fields.aRadiusY || fields.aRadius;
  if (v) { target[base + 40] = Number(v[0]) || 0; target[base + 41] = Number(v[1]) || 0; target[base + 42] = Number(v[2]) || 0; target[base + 43] = Number(v[3]) || 0; }
  return target;
}

function bytesOf(f32) {
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function assertByteIdentical(fields, label, instanceIndex = 0, slots = 2) {
  const fresh = new Float32Array(slots * INSTANCE_STRIDE_FLOATS);
  const legacy = new Float32Array(slots * INSTANCE_STRIDE_FLOATS);
  const sentinel = 7.5;
  fresh.fill(sentinel);
  legacy.fill(sentinel);
  const outFresh = writeInstance(fresh, instanceIndex, fields);
  const outLegacy = writeInstanceLegacy(legacy, instanceIndex, fields);
  assert.equal(outFresh, fresh, `${label}: returns target`);
  assert.equal(outLegacy, legacy);
  assert.deepEqual(bytesOf(fresh), bytesOf(legacy), `${label}: byte-identical Float32Array`);
  assert.deepEqual(Array.from(fresh), Array.from(legacy), `${label}: element-identical`);
  return fresh;
}

test('writeInstance numeric fast path matches legacy Number()||0 byte-for-byte', () => {
  const fields = {};
  for (const name of ATTRIB_NAMES) fields[name] = [1.5, -2.25, 0.125, 3];
  fields.aRadiusY = [4, 5.5, 6, 7];
  const out = assertByteIdentical(fields, 'all-numeric');
  assert.equal(out[0], 1.5);
  assert.equal(out[3], 3);
  assert.equal(out[40], 4);
  assert.equal(out[43], 7);
});

test('writeInstance handles NaN, -0, null, undefined, numeric strings and non-numeric strings like legacy', () => {
  const cases = [
    ['numeric-mix', [0, -0, NaN, Infinity]],
    ['numeric-neg', [-Infinity, 0.5, -0.5, -0]],
    ['numeric-string', ['2', '3.5', '-1', '0']],
    ['non-numeric-string', ['abc', '', 'NaN', '  ']],
    ['null-undef', [null, undefined, null, undefined]],
    ['booleans', [true, false, true, false]],
    ['mixed', [42, 'abc', null, undefined]],
    ['mixed2', ['2', NaN, -0, 7]],
    ['empty-string-and-obj', ['', new Number(5), { valueOf: () => 9 }, [3]]],
  ];
  for (const [label, tuple] of cases) {
    for (const name of ATTRIB_NAMES) {
      const fields = { [name]: tuple };
      assertByteIdentical(fields, `${label}:${name}`);
    }
    const fieldsY = { aRadiusY: tuple };
    assertByteIdentical(fieldsY, `${label}:aRadiusY`);
    // aRadius-only mirror (no aRadiusY) still mirrors horizontal radii
    const fieldsMirror = { aRadius: tuple };
    assertByteIdentical(fieldsMirror, `${label}:aRadius-mirror`);
  }
});

test('writeInstance specific component outcomes are preserved', () => {
  const out = writeInstance(new Float32Array(INSTANCE_STRIDE_FLOATS), 0, {
    aPosSize: [NaN, -0, '2', 'abc'],
    aMatLoc1: [null, undefined, true, false],
    aColor: [1, 0.5, -0.25, 2],
  });
  // NaN||0 -> 0, -0||0 -> 0, '2'->2, 'abc'->NaN||0->0
  assert.equal(out[0], 0);
  assert.equal(Object.is(out[1], 0), true);
  assert.equal(out[2], 2);
  assert.equal(out[3], 0);
  // null->0, undefined->0, true->1, false->0
  assert.equal(out[4], 0);
  assert.equal(out[5], 0);
  assert.equal(out[6], 1);
  assert.equal(out[7], 0);
  // plain numbers
  assert.equal(out[16], 1);
  assert.equal(out[17], 0.5);
  assert.equal(out[18], -0.25);
  assert.equal(out[19], 2);
});

test('writeInstance falsy attrib slots are skipped exactly like legacy', () => {
  const fields = {
    aPosSize: undefined,
    aMatLoc1: null,
    aMatLoc2: 0,
    aRadius: false,
    aColor: [0.1, 0.2, 0.3, 0.4],
    aParams: undefined,
    aExtra: null,
    aBorderColor: undefined,
    aClipRect: null,
    aUVRect: undefined,
    aRadiusY: null,
  };
  const fresh = assertByteIdentical(fields, 'falsy-slots');
  assert.equal(fresh[0], 7.5, 'untouched slot keeps sentinel');
  assert.equal(fresh[16], Math.fround(0.1));
  assert.equal(fresh[40], 7.5, 'aRadiusY falsy and aRadius falsy leaves slot untouched');
});

test('writeInstance Float32Array inputs and non-zero instance index match legacy', () => {
  const f32 = new Float32Array([1.25, 2.5, 3.75, 4.125]);
  const fields = { aPosSize: f32, aRadius: [9, 8, 7, 6] };
  const fresh = assertByteIdentical(fields, 'f32-input', 3, 5);
  assert.equal(fresh[3 * INSTANCE_STRIDE_FLOATS + 0], 1.25);
  assert.equal(fresh[3 * INSTANCE_STRIDE_FLOATS + 12], 9);
  assert.equal(fresh[3 * INSTANCE_STRIDE_FLOATS + 40], 9, 'aRadius mirrors to aRadiusY');
});

test('writeInstance deterministic pseudo-random tuples match legacy byte-for-byte', () => {
  const pool = [
    0, -0, 1, -1, 0.5, -0.5, 1e-7, 1e7, 3.4028234663852886e38,
    NaN, Infinity, -Infinity, null, undefined, '', '0', '2', '-3.5',
    'abc', 'NaN', true, false, new Number(4), { valueOf: () => 6 },
  ];
  let seed = 0x12345678;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = () => pool[next() % pool.length];
  for (let iter = 0; iter < 60; iter += 1) {
    const fields = {};
    for (const name of ATTRIB_NAMES) {
      if (next() % 5 === 0) continue;
      fields[name] = [pick(), pick(), pick(), pick()];
    }
    if (next() % 2 === 0) fields.aRadiusY = [pick(), pick(), pick(), pick()];
    const idx = next() % 4;
    assertByteIdentical(fields, `random#${iter}`, idx, 4);
  }
});

test('INSTANCE_ATTRIBS layout contract is intact', () => {
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(INSTANCE_ATTRIBS.length, 11);
  const offsets = INSTANCE_ATTRIBS.map((a) => a.offsetFloats);
  assert.deepEqual(offsets, [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40]);
  for (const a of INSTANCE_ATTRIBS) assert.equal(a.size, 4);
});
