// M1098 regression tests for gradient-params invariant hardening.
// Covers: gradientLineLengthFor finite-input validation, maxStops validation,
// parsed-gradient / resolver-info immutability, hashGradientRow length gate,
// and GradientParamTable.rowHash bounds. Documented live-view semantics of
// textureData/rowSubarray are pinned so future changes stay deliberate.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  gradientLineLengthFor,
  hashGradientRow,
  hashRowContent,
  linearGradientSpec,
  normalizeAngleDeg,
  packLinearGradientRow,
  parseLinearGradient,
  GradientParamTable,
} from '../../src/field-mapper/gradient-params.mjs';
import { PARAM_ROW_FLOATS } from '../../prototypes/batch/param-table.mjs';

test('gradientLineLengthFor validates finite box/dir inputs instead of returning NaN', () => {
  assert.equal(gradientLineLengthFor(200, 100, [1, 0]), 200);
  assert.equal(gradientLineLengthFor(200, 100, [0, -1]), 100);
  assert.equal(gradientLineLengthFor('200', 100, [1, 0]), 200, 'numeric strings coerce via toFiniteNumber');

  assert.throws(() => gradientLineLengthFor(NaN, 10, [1, 0]), /finite/);
  assert.throws(() => gradientLineLengthFor(Infinity, 10, [1, 0]), /finite/);
  assert.throws(() => gradientLineLengthFor(10, 10, [NaN, 0]), /finite/);
  assert.throws(() => gradientLineLengthFor(10, 10, null), TypeError);
  assert.throws(() => gradientLineLengthFor(10, 10, undefined), TypeError);
  assert.throws(() => gradientLineLengthFor(10, 10, []), TypeError);
  assert.throws(() => gradientLineLengthFor(10, 10, [1]), TypeError);
  assert.throws(() => gradientLineLengthFor(1e308, 1e308, [1, 1]), /overflow|finite/);
});

test('maxStops must be a non-negative integer when supplied (NaN no longer disables the cap)', () => {
  for (const bad of [NaN, 2.5, Infinity, -Infinity, -1, '2']) {
    assert.throws(
      () => parseLinearGradient('linear-gradient(red, blue)', { maxStops: bad }),
      /maxStops/,
      `parse maxStops=${String(bad)}`,
    );
    assert.throws(
      () => packLinearGradientRow('linear-gradient(red, blue)', null, { maxStops: bad }),
      /maxStops/,
      `pack maxStops=${String(bad)}`,
    );
  }
  // null/undefined keep the historical "no extra cap beyond MAX_GRADIENT_STOPS" meaning.
  assert.equal(parseLinearGradient('linear-gradient(red, blue)', { maxStops: null }).stopCount, 2);
  assert.equal(packLinearGradientRow('linear-gradient(red, blue)', null, { maxStops: null }).length, PARAM_ROW_FLOATS);
  // A valid cap below the stop count still rejects.
  assert.throws(() => parseLinearGradient('linear-gradient(red, blue)', { maxStops: 1 }), /maxStops/);
});

test('parseLinearGradient result is immutable and double-position stops do not share color arrays', () => {
  const parsed = parseLinearGradient('linear-gradient(rgba(255, 0, 0, 0.5) 0% 20%, blue)');
  assert.equal(parsed.stops.length, 3);
  assert.notEqual(parsed.stops[0].color, parsed.stops[1].color, 'expanded stops carry distinct color copies');
  assert.notEqual(parsed._entries[0].color, parsed._entries[1].color, '_entries colors are distinct copies');

  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed.stops));
  assert.ok(Object.isFrozen(parsed.stops[0].color));
  assert.ok(Object.isFrozen(parsed._entries[0]));
  assert.ok(Object.isFrozen(parsed._entries[0].color));
  assert.throws(() => { parsed.stops.push({}); }, TypeError);
  assert.throws(() => { parsed._entries[0].color[0] = 9; }, TypeError);
  // M1098 round-2 (P2-1): the _entries array itself is frozen, so a holder
  // cannot grow it and poison later builds from the same parsed object.
  assert.ok(Object.isFrozen(parsed._entries));
  assert.throws(() => { parsed._entries.push({ color: [9, 9, 9, 9] }); }, TypeError);
  assert.equal(parsed._entries.length, parsed.stopCount);

  const corner = parseLinearGradient('linear-gradient(to top right, red, blue)');
  assert.ok(Object.isFrozen(corner.cornerVector));
  assert.throws(() => { corner.cornerVector[0] = 77; }, TypeError);
  // Frozen corner vector still drives the box-aspect angle correctly.
  assert.equal(linearGradientSpec(corner, null, { box: [100, 100] }).angleDeg, 45);
});

test('a mutating color resolver cannot poison a parsed gradient for later builds', () => {
  const parsed = parseLinearGradient('linear-gradient(currentColor, blue)');
  const row = packLinearGradientRow(parsed, (token, info) => {
    assert.ok(Object.isFrozen(info.stop), 'resolver receives a frozen snapshot');
    if (info.stop.color) assert.ok(Object.isFrozen(info.stop.color));
    // M1098 round-2 (P2-1): the resolver's `gradient` handle is the live
    // parsed object — its _entries array must stay frozen against push.
    assert.ok(Object.isFrozen(info.gradient._entries), 'resolver-facing gradient._entries is frozen');
    assert.throws(() => { info.gradient._entries.push({ color: [9, 9, 9, 9] }); }, TypeError);
    assert.equal(info.gradient._entries.length, info.gradient.stopCount);
    return '#00ff00';
  }, { box: [100, 100] });
  assert.equal(row[13], 0, 'first stop red channel from #00ff00');
  assert.equal(row[14], 1, 'first stop green channel from #00ff00');

  // The parsed gradient is untouched: a later build with currentColor still resolves red.
  const spec = linearGradientSpec(parsed, null, { box: [100, 100], ctx: { currentColor: '#ff0000' } });
  assert.deepEqual(spec.stops[0].color, [1, 0, 0, 1]);

  // A direct holder-side push attempt throws and leaves later builds unchanged.
  assert.throws(() => { parsed._entries.push({ color: [9, 9, 9, 9] }); }, TypeError);
  assert.throws(() => { parsed._entries.pop(); }, TypeError);
  assert.equal(parsed._entries.length, parsed.stopCount);
  const rebuilt = linearGradientSpec(parsed, null, { box: [100, 100], ctx: { currentColor: '#ff0000' } });
  assert.deepEqual(rebuilt.stops.map((s) => s.color), spec.stops.map((s) => s.color));
  assert.deepEqual(
    packLinearGradientRow(parsed, null, { box: [100, 100], ctx: { currentColor: '#ff0000' } }),
    packLinearGradientRow(parsed, null, { box: [100, 100], ctx: { currentColor: '#ff0000' } }),
  );
});

test('buildGradientSpecFromParsed copies caller-owned stop colors (manual parsed objects)', () => {
  const manual = {
    repeating: false,
    angleDeg: 90,
    isCorner: false,
    cornerVector: null,
    stops: [
      { color: [1, 0, 0, 1], colorRaw: 'red', needsCurrentColor: false, posKind: 'percent', posPercent: 0, posPx: null, posRaw: '0%' },
      { color: [0, 0, 1, 1], colorRaw: 'blue', needsCurrentColor: false, posKind: 'percent', posPercent: 1, posPx: null, posRaw: '100%' },
    ],
  };
  const spec = linearGradientSpec(manual, null, { box: [100, 100] });
  assert.deepEqual(spec.stops[0].color, [1, 0, 0, 1]);
  spec.stops[0].color[0] = 0.25;
  assert.equal(manual.stops[0].color[0], 1, 'mutating spec output does not write back into caller stops');
});

test('hashGradientRow rejects wrong-length rows up front (same gate as normalizeParamRow)', () => {
  assert.throws(() => hashGradientRow(new Float32Array(10)), /128/);
  assert.throws(() => hashGradientRow(null), /128/);
  assert.throws(() => hashGradientRow(undefined), /128/);
  assert.throws(() => hashRowContent(new Float32Array(129)), /128/);
  const ok = hashGradientRow(new Float32Array(PARAM_ROW_FLOATS));
  assert.equal(typeof ok, 'number');
  assert.equal(ok >>> 0, ok);
});

test('GradientParamTable.rowHash enforces the same bounds as getRow/rowSubarray', () => {
  const table = new GradientParamTable(2);
  const idx = table.intern('linear-gradient(red, blue)');
  assert.equal(table.rowHash(idx), hashGradientRow(table.getRow(idx)));
  assert.throws(() => table.rowHash(99), RangeError);
  assert.throws(() => table.rowHash(-1), RangeError);
  assert.throws(() => table.rowHash(0.5), RangeError);
  assert.throws(() => table.rowHash(idx + 1), /not allocated/, 'in-range but unallocated still rejected');
});

test('textureData and rowSubarray are documented live views; build()/getRow() stay independent copies', () => {
  const table = new GradientParamTable(2);
  const idx = table.intern('linear-gradient(red, blue)');

  // Live view semantics (pinned): writes through rowSubarray land in the backing store.
  const view = table.rowSubarray(idx);
  const before = table.data[0];
  view[0] = before === 9 ? 8 : 9;
  assert.equal(table.data[0], view[0]);
  assert.equal(table.textureData, table.data, 'textureData aliases the backing store by design');

  // Copies stay independent.
  const built = table.build();
  built.data[0] = 42;
  assert.notEqual(table.data[0], 42);
  const rowCopy = table.getRow(idx);
  rowCopy[0] = 42;
  assert.notEqual(table.data[0], 42);
});

test('normalizeAngleDeg contract is preserved (finite coercion, wrap, +0)', () => {
  assert.equal(normalizeAngleDeg(450), 90);
  assert.equal(normalizeAngleDeg(-90), 270);
  assert.ok(Object.is(normalizeAngleDeg(-360), 0));
  assert.throws(() => normalizeAngleDeg(NaN), /finite/);
  assert.throws(() => normalizeAngleDeg(Infinity), /finite/);
});
