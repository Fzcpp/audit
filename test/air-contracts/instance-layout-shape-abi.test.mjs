import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_STRIDE_FLOATS,
  QUAD_ATTRIB,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

// M1085 instance ABI pin: the interleaved instance layout is frozen by the
// render pipeline (160 bytes/instance). These tests iterate the live contract
// tables and pin alignment, non-overlap, exact stride coverage and location
// uniqueness so any drift from the pinned ABI fails loudly instead of silently
// corrupting WebGL2 vertex attribute reads.

const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;

function byteRange(attrib) {
  const start = attrib.offsetFloats * FLOAT_BYTES;
  return [start, start + attrib.size * FLOAT_BYTES];
}

function rangesOverlap(a, b) {
  return a[0] < b[1] && b[0] < a[1];
}

test('M1085 stride constants are pinned at 44 floats / 176 bytes', () => {
  assert.equal(FLOAT_BYTES, 4);
  assert.equal(INSTANCE_STRIDE_FLOATS, 44);
  assert.equal(INSTANCE_STRIDE_BYTES, 176);
  assert.equal(INSTANCE_STRIDE_BYTES, INSTANCE_STRIDE_FLOATS * FLOAT_BYTES);
  assert.equal(INSTANCE_STRIDE_BYTES % 4, 0, 'stride bytes must be 4-byte aligned');
});

test('M1085 INSTANCE_ATTRIBS match the exact pinned ABI table', () => {
  assert.deepEqual(
    INSTANCE_ATTRIBS.map((a) => ({
      name: a.name,
      location: a.location,
      offsetFloats: a.offsetFloats,
      size: a.size,
      divisor: a.divisor,
    })),
    [
      { name: 'aPosSize', location: 1, offsetFloats: 0, size: 4, divisor: 1 },
      { name: 'aMatLoc1', location: 2, offsetFloats: 4, size: 4, divisor: 1 },
      { name: 'aMatLoc2', location: 3, offsetFloats: 8, size: 4, divisor: 1 },
      { name: 'aRadius', location: 4, offsetFloats: 12, size: 4, divisor: 1 },
      { name: 'aColor', location: 5, offsetFloats: 16, size: 4, divisor: 1 },
      { name: 'aParams', location: 6, offsetFloats: 20, size: 4, divisor: 1 },
      { name: 'aExtra', location: 7, offsetFloats: 24, size: 4, divisor: 1 },
      { name: 'aBorderColor', location: 8, offsetFloats: 28, size: 4, divisor: 1 },
      { name: 'aClipRect', location: 9, offsetFloats: 32, size: 4, divisor: 1 },
      { name: 'aUVRect', location: 10, offsetFloats: 36, size: 4, divisor: 1 },
      { name: 'aRadiusY', location: 11, offsetFloats: 40, size: 4, divisor: 1 },
    ],
    'any offset/stride/location/name change is an ABI break and must be deliberate',
  );
});

test('M1085 field sizes sum exactly to the stride with no gaps or overrun', () => {
  assert.equal(INSTANCE_ATTRIBS.length, 11);
  const sumFloats = INSTANCE_ATTRIBS.reduce((acc, a) => acc + a.size, 0);
  assert.equal(sumFloats, INSTANCE_STRIDE_FLOATS, 'sum of attrib sizes (floats) must equal stride floats');
  assert.equal(sumFloats * FLOAT_BYTES, INSTANCE_STRIDE_BYTES, 'sum of attrib sizes (bytes) must equal stride bytes');

  const byOffset = [...INSTANCE_ATTRIBS].sort((x, y) => x.offsetFloats - y.offsetFloats);
  let cursorFloats = 0;
  for (const a of byOffset) {
    assert.equal(a.offsetFloats, cursorFloats, `${a.name} must start exactly where the previous attribute ended (no gap/overlap)`);
    cursorFloats += a.size;
    assert.ok(cursorFloats <= INSTANCE_STRIDE_FLOATS, `${a.name} must end within the stride`);
  }
  assert.equal(cursorFloats, INSTANCE_STRIDE_FLOATS, 'attributes must tile the whole stride exactly');
});

test('M1085 attribute byte ranges are pairwise non-overlapping and inside the stride', () => {
  const ranges = INSTANCE_ATTRIBS.map((a) => ({ name: a.name, range: byteRange(a) }));
  for (const { name, range } of ranges) {
    assert.ok(range[0] >= 0, `${name} byte start must be >= 0`);
    assert.ok(range[1] <= INSTANCE_STRIDE_BYTES, `${name} byte end ${range[1]} must be <= stride ${INSTANCE_STRIDE_BYTES}`);
    assert.ok(range[1] > range[0], `${name} byte range must be non-empty`);
  }
  for (let i = 0; i < ranges.length; i++) {
    for (let j = i + 1; j < ranges.length; j++) {
      assert.equal(
        rangesOverlap(ranges[i].range, ranges[j].range),
        false,
        `${ranges[i].name} [${ranges[i].range}) must not overlap ${ranges[j].name} [${ranges[j].range})`,
      );
    }
  }
});

test('M1085 every attribute offset and size is 4-byte aligned (vec4 slots are 16-byte aligned)', () => {
  for (const a of INSTANCE_ATTRIBS) {
    assert.ok(Number.isInteger(a.offsetFloats), `${a.name}.offsetFloats must be an integer`);
    assert.ok(Number.isInteger(a.size), `${a.name}.size must be an integer`);
    assert.ok(a.size >= 1 && a.size <= 4, `${a.name}.size must be a vec component count 1..4`);
    const offsetBytes = a.offsetFloats * FLOAT_BYTES;
    assert.equal(offsetBytes % 4, 0, `${a.name} offset ${offsetBytes}B must be 4-byte aligned`);
    assert.equal(offsetBytes % 16, 0, `${a.name} offset ${offsetBytes}B must be 16-byte aligned for a full vec4 slot`);
    assert.equal(a.size * FLOAT_BYTES % 4, 0, `${a.name} byte size must be 4-byte aligned`);
  }
  assert.equal(QUAD_ATTRIB.offsetFloats * FLOAT_BYTES % 4, 0, 'QUAD_ATTRIB offset must be 4-byte aligned');
});

test('M1085 locations are unique across QUAD_ATTRIB and INSTANCE_ATTRIBS and contiguous 0..11', () => {
  const all = [QUAD_ATTRIB, ...INSTANCE_ATTRIBS];
  const locations = all.map((a) => a.location);
  assert.equal(new Set(locations).size, locations.length, `locations must be unique, got ${locations}`);
  assert.deepEqual([...locations].sort((x, y) => x - y), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  for (const a of all) {
    assert.ok(Number.isInteger(a.location) && a.location >= 0, `${a.name}.location must be a non-negative integer`);
  }
  const names = all.map((a) => a.name);
  assert.equal(new Set(names).size, names.length, `attribute names must be unique, got ${names}`);
});

test('M1085 declaration order, location order and offset order agree and strictly increase', () => {
  for (let i = 0; i < INSTANCE_ATTRIBS.length; i++) {
    const a = INSTANCE_ATTRIBS[i];
    assert.equal(a.location, i + 1, `${a.name} location must be ${i + 1}`);
    assert.equal(a.divisor, 1, `${a.name} must be instanced (divisor 1)`);
    if (i > 0) {
      const prev = INSTANCE_ATTRIBS[i - 1];
      assert.ok(a.location > prev.location, `${a.name} location must strictly increase after ${prev.name}`);
      assert.ok(a.offsetFloats > prev.offsetFloats, `${a.name} offset must strictly increase after ${prev.name}`);
      assert.ok(
        a.offsetFloats >= prev.offsetFloats + prev.size,
        `${a.name} offset must start at or after ${prev.name} end`,
      );
    }
  }
});

test('M1085 QUAD_ATTRIB is pinned as the separate non-instanced vertex attribute', () => {
  assert.deepEqual({ ...QUAD_ATTRIB }, {
    name: 'aQuadPos',
    location: 0,
    offsetFloats: 0,
    size: 2,
    divisor: 0,
  });
  assert.equal(QUAD_ATTRIB.size * FLOAT_BYTES, 8, 'quad vertex is one vec2 = 8 bytes in its own (non-instanced) buffer');
  assert.ok(!INSTANCE_ATTRIBS.some((a) => a.name === QUAD_ATTRIB.name), 'quad attrib must not reappear among instance attribs');
  assert.ok(!INSTANCE_ATTRIBS.some((a) => a.location === QUAD_ATTRIB.location), 'no instance attrib may reuse quad location 0');
});

test('M1085 contract tables are frozen against runtime mutation', () => {
  assert.equal(Object.isFrozen(QUAD_ATTRIB), true);
  assert.equal(Object.isFrozen(INSTANCE_ATTRIBS), true);
  assert.equal(Object.isFrozen(RENDER_KIND), true);
  for (const a of INSTANCE_ATTRIBS) assert.equal(Object.isFrozen(a), true, `${a.name} entry must be frozen`);
  const kinds = Object.values(RENDER_KIND);
  assert.equal(new Set(kinds).size, kinds.length, 'RENDER_KIND values must be unique (aParams kind component)');
  assert.ok(kinds.every((v) => Number.isInteger(v) && v > 0), 'RENDER_KIND values must be positive integers');
});

test('M1085 named contract slots resolve to their pinned locations and offsets', () => {
  const byName = new Map(INSTANCE_ATTRIBS.map((a) => [a.name, a]));
  // aParams (loc 6) carries [kind, texOrAtlasPage, auxHandle, flags].
  assert.deepEqual({ ...byName.get('aParams') }, { name: 'aParams', location: 6, offsetFloats: 20, size: 4, divisor: 1 });
  assert.equal(byName.get('aColor').location, 5);
  assert.equal(byName.get('aColor').offsetFloats, 16);
  assert.equal(byName.get('aClipRect').location, 9);
  assert.equal(byName.get('aClipRect').offsetFloats, 32);
  assert.equal(byName.get('aRadiusY').location, 11);
  assert.equal(byName.get('aRadiusY').offsetFloats, 40);
  assert.equal(byName.get('aRadiusY').offsetFloats + byName.get('aRadiusY').size, INSTANCE_STRIDE_FLOATS, 'last attribute must end exactly at the stride');
});

test('M1085 writeInstance round-trips every attribute into its own slot without bleed', () => {
  const SENTINEL = -999;
  const buf = new Float32Array(3 * INSTANCE_STRIDE_FLOATS).fill(SENTINEL);
  const fields = {};
  INSTANCE_ATTRIBS.forEach((a, attribIndex) => {
    const values = [];
    for (let i = 0; i < a.size; i++) values.push(attribIndex * 10 + i + 1);
    fields[a.name] = values;
  });
  writeInstance(buf, 1, fields);

  // Instance 0 and 2 untouched.
  assert.ok(buf.subarray(0, INSTANCE_STRIDE_FLOATS).every((v) => v === SENTINEL), 'instance 0 must stay untouched');
  assert.ok(buf.subarray(2 * INSTANCE_STRIDE_FLOATS).every((v) => v === SENTINEL), 'instance 2 must stay untouched');

  // Each attribute lands exactly in its pinned slot; whole instance equals the packed expectation.
  const expected = new Float32Array(INSTANCE_STRIDE_FLOATS);
  for (const a of INSTANCE_ATTRIBS) {
    fields[a.name].forEach((v, i) => { expected[a.offsetFloats + i] = v; });
  }
  assert.deepEqual([...buf.subarray(INSTANCE_STRIDE_FLOATS, 2 * INSTANCE_STRIDE_FLOATS)], [...expected]);

  // Writing instance 2 must use base = 2 * stride and not disturb instance 1.
  writeInstance(buf, 2, { aPosSize: [7, 8, 9, 10] });
  assert.deepEqual([...buf.subarray(2 * INSTANCE_STRIDE_FLOATS, 2 * INSTANCE_STRIDE_FLOATS + 4)], [7, 8, 9, 10]);
  assert.deepEqual([...buf.subarray(INSTANCE_STRIDE_FLOATS, 2 * INSTANCE_STRIDE_FLOATS)], [...expected]);
});

test('M1085 writeInstance with empty or partial fields leaves other slots untouched', () => {
  const SENTINEL = -999;
  const buf = new Float32Array(INSTANCE_STRIDE_FLOATS).fill(SENTINEL);
  writeInstance(buf, 0, {});
  assert.ok(buf.every((v) => v === SENTINEL), 'empty fields must be a no-op');
  writeInstance(buf, 0, { aColor: [0.25, 0.5, 0.75, 1] });
  const color = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor');
  assert.deepEqual([...buf.subarray(color.offsetFloats, color.offsetFloats + color.size)], [0.25, 0.5, 0.75, 1]);
  assert.ok(
    buf.every((v, i) => i >= color.offsetFloats && i < color.offsetFloats + color.size || v === SENTINEL),
    'partial write must not bleed into neighbouring attributes',
  );
});

test('M1085 overlap predicate sanity: synthetic overlaps are detected, touching ranges are not', () => {
  // Guards the non-overlap assertions above against a vacuous predicate.
  assert.equal(rangesOverlap([0, 16], [8, 24]), true);
  assert.equal(rangesOverlap([8, 24], [0, 16]), true);
  assert.equal(rangesOverlap([0, 16], [16, 32]), false, 'adjacent ranges share only an endpoint and must not count as overlap');
  assert.equal(rangesOverlap([32, 48], [0, 16]), false);
  // And the real table passes the same predicate pairwise (re-asserted compactly).
  const real = INSTANCE_ATTRIBS.map(byteRange);
  for (let i = 0; i < real.length; i++) {
    for (let j = i + 1; j < real.length; j++) {
      assert.equal(rangesOverlap(real[i], real[j]), false, `real ranges ${i}/${j} must not overlap`);
    }
  }
});
