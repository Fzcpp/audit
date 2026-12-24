import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLinearGradient,
  packLinearGradientRow,
  GradientParamTable,
  hashGradientRow,
  linearGradientSpec,
} from '../../src/field-mapper/gradient-params.mjs';
import {
  PARAM_ROW_FLOATS,
  PARAM_TEXELS_PER_ROW,
  PARAM_ROW_KIND,
  GRADIENT_SLOTS,
  MAX_GRADIENT_STOPS,
  buildGradientSpec,
  encodeGradientRow,
  decodeGradientRow,
  paramSlotTexel,
} from '../../prototypes/batch/param-table.mjs';
import { compileStyleDelta } from '../../src/field-mapper/style-to-slots.mjs';

function assertRowsBitEqual(actual, expected) {
  assert.equal(actual.length, PARAM_ROW_FLOATS);
  assert.ok(actual instanceof Float32Array);
  for (let i = 0; i < PARAM_ROW_FLOATS; i += 1) {
    assert.equal(Object.is(actual[i], expected[i]) || actual[i] === expected[i], true, `row[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

test('parseLinearGradient parses directions, angles, percentages, px and double-position stops', () => {
  const a = parseLinearGradient('linear-gradient(to right, #ff0000, blue)');
  assert.equal(a.angleDeg, 90);
  assert.equal(a.direction, 'to right');
  assert.equal(a.stops.length, 2);
  assert.deepEqual(a.stops[0].color, [1, 0, 0, 1]);
  assert.deepEqual(a.stops[1].color, [0, 0, 1, 1]);

  assert.equal(parseLinearGradient('linear-gradient(red, blue)').angleDeg, 180);
  assert.equal(parseLinearGradient('linear-gradient(to bottom, red, blue)').angleDeg, 180);
  assert.equal(parseLinearGradient('linear-gradient(to top, red, blue)').angleDeg, 0);
  assert.equal(parseLinearGradient('linear-gradient(to left, red, blue)').angleDeg, 270);
  assert.equal(parseLinearGradient('linear-gradient(0.5turn, red, blue)').angleDeg, 180);
  assert.equal(parseLinearGradient('linear-gradient(100grad, red, blue)').angleDeg, 90);
  assert.ok(Math.abs(parseLinearGradient('linear-gradient(3.141592653589793rad, red, blue)').angleDeg - 180) < 1e-9);
  assert.equal(parseLinearGradient('linear-gradient(-90deg, red, blue)').angleDeg, 270);

  const corner = parseLinearGradient('linear-gradient(to bottom right, red, blue)');
  assert.equal(corner.isCorner, true);
  assert.equal(corner.angleDeg, 135);

  const stops = parseLinearGradient('linear-gradient(rgba(255, 0, 0, 0.5) 0% 20%, rgb(0, 255, 0) , blue 100%)').stops;
  // First stop double position expands to 2 stops (0, 0.2); implicit middle stop -> 0.6; last -> 1
  assert.equal(stops.length, 4);
  assert.equal(stops[0].pos, 0);
  assert.equal(stops[1].pos, 0.2);
  assert.ok(Math.abs(stops[2].pos - 0.6) < 1e-12);
  assert.equal(stops[3].pos, 1);

  const r = parseLinearGradient('repeating-linear-gradient(to right, red 0%, blue 25%)');
  assert.equal(r.repeating, true);
  assert.equal(r.type, 'repeating-linear-gradient');

  assert.throws(() => parseLinearGradient('radial-gradient(red, blue)'), /linear-gradient/);
  assert.throws(() => parseLinearGradient('linear-gradient(red)'), /2/);
  assert.throws(() => parseLinearGradient('linear-gradient(red, blue'), /linear-gradient/);
  assert.throws(() => parseLinearGradient('linear-gradient(to nowhere, red, blue)'), /direction/);
  assert.throws(() => parseLinearGradient('linear-gradient(red 10% 20% 30%, blue)'), /2 positions/);
});

test('packLinearGradientRow matches prototypes/batch/param-table.mjs buildGradientSpec+encodeGradientRow bit-for-bit', () => {
  const cases = [
    { css: 'linear-gradient(90deg, red 0%, blue 50%, white 100%)', angleDeg: 90, box: [200, 100], stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 0.5], [1, 1, 1, 1, 1]] },
    { css: 'linear-gradient(180deg, rgba(16, 32, 64, 0.5) 10%, transparent 90%)', angleDeg: 180, box: [390, 844], stops: [[16 / 255, 32 / 255, 64 / 255, 0.5, 0.1], [0, 0, 0, 0, 0.9]] },
    { css: 'linear-gradient(45deg, #123456, #abcdef 25%, rgba(255,255,255,0.25) 75%, #000000)', angleDeg: 45, box: [128, 256], stops: [[0x12 / 255, 0x34 / 255, 0x56 / 255, 1, 0], [0xab / 255, 0xcd / 255, 0xef / 255, 1, 0.25], [1, 1, 1, 0.25, 0.75], [0, 0, 0, 1, 1]] },
    { css: 'linear-gradient(to top, #000, #fff)', angleDeg: 0, box: [80, 300], stops: [[0, 0, 0, 1, 0], [1, 1, 1, 1, 1]] },
  ];

  for (const c of cases) {
    const spec = buildGradientSpec({
      angleDeg: c.angleDeg,
      box: c.box,
      stops: c.stops.map(([r, g, b, a, pos]) => ({ color: [r, g, b, a], pos })),
    });
    const expected = encodeGradientRow(spec);
    const actual = packLinearGradientRow(c.css, null, { box: c.box });
    assertRowsBitEqual(actual, expected);

    const decoded = decodeGradientRow(actual);
    assert.equal(decoded.rowKind, PARAM_ROW_KIND.GRADIENT_LINEAR);
    assert.equal(decoded.stopCount, c.stops.length);
    assert.equal(actual[GRADIENT_SLOTS.rowKind], 0x01);
    assert.equal(actual[GRADIENT_SLOTS.fieldCount], c.stops.length * GRADIENT_SLOTS.stopStride);
    assert.equal(actual[GRADIENT_SLOTS.versionTag], 1);
    assert.equal(actual[GRADIENT_SLOTS.reserved], 0);
  }

  // Pixel positions for px stops follow baseline parseGradientStops contract
  const pxRow = packLinearGradientRow('linear-gradient(90deg, red 10px, blue 40px)', null, { box: [200, 100] });
  assert.equal(pxRow[GRADIENT_SLOTS.stopBase + 4], 10);
  assert.equal(pxRow[GRADIENT_SLOTS.stopBase + GRADIENT_SLOTS.stopStride + 4], 40);
  assert.equal(pxRow[GRADIENT_SLOTS.length], 200);

  // implicit middle stop positions computed along pixel len
  const imp = packLinearGradientRow('linear-gradient(to right, red, lime, blue)', null, { box: [300, 20] });
  assert.equal(imp[GRADIENT_SLOTS.stopBase + 4], 0);
  assert.equal(imp[GRADIENT_SLOTS.stopBase + GRADIENT_SLOTS.stopStride + 4], 150);
  assert.equal(imp[GRADIENT_SLOTS.stopBase + 2 * GRADIENT_SLOTS.stopStride + 4], 300);

  // repeating-linear-gradient sets repeat slot (11) to last stop position in px
  const rep = packLinearGradientRow('repeating-linear-gradient(90deg, red 0%, blue 20%)', null, { box: [100, 100] });
  assert.equal(rep[GRADIENT_SLOTS.repeat], 20);

  // Corner direction uses exact box-aspect angle when box provided
  const cornerSpec = linearGradientSpec('linear-gradient(to bottom right, red, blue)', null, { box: [200, 100] });
  assert.ok(Math.abs(cornerSpec.angleDeg - (Math.atan2(200, -100) * 180) / Math.PI) < 1e-10);
  const cornerSquare = linearGradientSpec('linear-gradient(to bottom right, red, blue)', null, { box: [100, 100] });
  assert.ok(Math.abs(cornerSquare.angleDeg - 135) < 1e-10);

  // currentColor resolves via prevColorResolver (function or { currentColor })
  const ccRow1 = packLinearGradientRow('linear-gradient(currentColor, transparent)', '#ff0000', { box: [100, 100] });
  assert.equal(ccRow1[GRADIENT_SLOTS.stopBase], 1);
  assert.equal(ccRow1[GRADIENT_SLOTS.stopBase + 3], 1);
  assert.equal(ccRow1[GRADIENT_SLOTS.stopBase + 5], 0);
  assert.equal(ccRow1[GRADIENT_SLOTS.stopBase + 7], 0);

  const ccRow2 = packLinearGradientRow('linear-gradient(currentColor, #0000ff)', (token) => (token === 'currentColor' ? 'rgb(0, 255, 0)' : undefined), { box: [100, 100] });
  assert.equal(ccRow2[GRADIENT_SLOTS.stopBase], 0);
  assert.equal(ccRow2[GRADIENT_SLOTS.stopBase + 1], 1);

  assert.throws(() => packLinearGradientRow('linear-gradient(currentColor, red)'), /currentColor/);
  assert.throws(() => packLinearGradientRow('linear-gradient(red, blue, lime, yellow, cyan, magenta, white, black, red)'), /8/);
  assert.throws(() => packLinearGradientRow('linear-gradient(red, blue)', null, { box: [0, 0] }), /length/);

  assert.equal(paramSlotTexel(0).texelX, 0);
  assert.equal(paramSlotTexel(53).texelX, 13);
  assert.equal(paramSlotTexel(53).component, 1);
  assert.ok(53 < 32 * PARAM_TEXELS_PER_ROW / 1);
});

test('GradientParamTable interns equal rows to same index, stable hash, rejects full capacity, reuses freed rows', () => {
  const table = new GradientParamTable({ capacity: 3 });
  assert.equal(table.capacity, 3);
  assert.equal(table.size, 0);

  const r1 = table.intern('linear-gradient(90deg, red, blue)');
  const r2 = table.intern('linear-gradient(90deg, red, blue)', null, { box: [1, 1] });
  const r3 = table.intern(packLinearGradientRow('linear-gradient(90deg, #ff0000 0%, #0000ff 100%)'));
  assert.equal(r1, 0);
  assert.equal(r2, r1, 'same gradient value returns identical row');
  assert.equal(r3, r1, 'bit-identical encoded row interns to same row');

  const h1 = hashGradientRow(table.getRow(r1));
  assert.equal(h1, table.rowHash(r1));
  assert.equal(h1, table.hashRow(r1));
  assert.equal(h1, hashGradientRow(packLinearGradientRow('linear-gradient(90deg, red, blue)')), 'hash stable across computations');

  // hash-bucket collision safety: different content gets a different row
  const rB = table.intern('linear-gradient(90deg, red, lime)');
  assert.equal(rB, 1);
  const rC = table.intern('linear-gradient(180deg, red, blue)');
  assert.equal(rC, 2);
  assert.equal(table.size, 3);
  assert.equal(table.isFull, true);

  assert.throws(() => table.intern('linear-gradient(180deg, red, lime)'), /capacity|exhausted/i);

  // existing entries still intern while full
  assert.equal(table.intern('linear-gradient(90deg, red, lime)'), rB);

  // release/free allows reuse of row slots; freed row data is cleared
  table.release(rB);
  assert.equal(table.size, 2);
  assert.ok(table.getRow(rB) === null);
  assert.throws(() => table.getRow(99), RangeError);
  const rNew = table.intern('linear-gradient(180deg, red, lime)');
  assert.equal(rNew, rB, 'freed slot index reused');
});

test('GradientParamTable reference counting and build() texture layout work', () => {
  const table = new GradientParamTable(2);
  const a = table.retain('linear-gradient(90deg, red, blue)');
  table.retain('linear-gradient(90deg, red, blue)');
  assert.equal(table.release(a), false, 'ref count 2->1 keeps row alive');
  assert.equal(table.has('linear-gradient(90deg, red, blue)'), true);
  assert.equal(table.release(a), true, 'ref count 1->0 releases row');
  assert.equal(table.has('linear-gradient(90deg, red, blue)'), false);

  table.intern('linear-gradient(90deg, red, blue)');
  const built = table.build();
  assert.equal(built.width, 32);
  assert.equal(built.height, 2);
  assert.equal(built.floatsPerRow, 128);
  assert.equal(built.data.length, 2 * 128);
  assert.deepEqual(built.data.subarray(0, 128), table.rowSubarray(0));
});

test('compileStyleDelta integrates with GradientParamTable interning and currentColor context', () => {
  const table = new GradientParamTable(4);
  const c1 = compileStyleDelta({ backgroundImage: 'linear-gradient(to right, currentColor, transparent)' }, {
    gradientTable: table,
    currentColor: '#336699',
    box: [120, 40],
  });
  assert.equal(c1.dirtyClassMask, 4);
  assert.equal(c1.paramRows.length, 1);
  assert.equal(c1.paramRows[0].paramRow, 0);

  const c2 = compileStyleDelta({ backgroundImage: 'linear-gradient(to right, #336699, transparent)' }, {
    gradientTable: table,
    box: [120, 40],
  });
  assert.equal(c2.paramRows[0].paramRow, c1.paramRows[0].paramRow, 'equivalent resolved gradients intern to same row');
  assert.equal(table.size, 1);

  // non-strict mode marks unresolved lengths with needsLayoutResolve and writes nothing for that field
  const loose = compileStyleDelta({ opacity: 0.3, width: 'var(--missing)' }, { strict: false });
  assert.equal(loose.needsLayoutResolve, true);
  assert.equal(loose.ops.length, 1);
  assert.ok(loose.dirtyClassMask & 1);
});
