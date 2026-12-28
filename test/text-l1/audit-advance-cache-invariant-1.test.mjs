// M1134 advance-cache invariant hardening: public-contract edge cases that
// must hold after hardening (each RED on the unhardened source for the
// hardened cases; valid-input pins stay GREEN both before and after).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AdvanceCache,
  buildKerningIndex,
  callAdvanceResolver,
  createKerningLookup,
  kerningPairKey,
  lookupCompactKern,
  normalizeCodePoint,
  numericOrUndefined,
  readGlyphAdvanceFromSource,
  splitKerningPairKey,
} from '../../src/text-l1/advance-cache.mjs';

const hostile = (obj, prop) => {
  Object.defineProperty(obj, prop, {
    enumerable: true,
    get() { throw new Error(`${prop} boom`); },
  });
  return obj;
};

test('kerningPairKey rejects invalid inputs with a consistent RangeError (no Symbol/BigInt leak)', () => {
  for (const bad of [[Symbol('l'), 65], [65, Symbol('r')], [10n, 65], [65, 10n], [-1, 65], [65, 0x110000]]) {
    assert.throws(() => kerningPairKey(...bad), RangeError, `kerningPairKey(${String(bad[0])}, ${String(bad[1])}) must throw RangeError`);
  }
  assert.equal(kerningPairKey(65, 86), 65 * 0x110000 + 86);
});

test('splitKerningPairKey is the exact inverse of kerningPairKey and rejects out-of-domain keys', () => {
  assert.deepEqual(splitKerningPairKey(kerningPairKey(0x10ffff, 0x10ffff)), [0x10ffff, 0x10ffff]);
  assert.deepEqual(splitKerningPairKey(kerningPairKey(0, 0)), [0, 0]);
  assert.deepEqual(splitKerningPairKey(String(kerningPairKey(65, 86))), [65, 86], 'numeric string key stays accepted');
  const maxKey = kerningPairKey(0x10ffff, 0x10ffff);
  for (const bad of [maxKey + 1, 2 ** 53, -1, NaN, Infinity, null, undefined, 10n, Symbol('k'), {}, []]) {
    assert.throws(() => splitKerningPairKey(bad), RangeError, `splitKerningPairKey(${typeof bad}) must throw RangeError`);
  }
});

test('numericOrUndefined never lets a hostile accessor escape', () => {
  const throwingDelta = hostile({}, 'delta');
  assert.equal(numericOrUndefined(throwingDelta), undefined);
  const cyclic = {};
  cyclic.delta = cyclic;
  assert.equal(numericOrUndefined(cyclic), undefined);
  const throwingWidth = hostile({}, 'width');
  assert.equal(numericOrUndefined(throwingWidth), undefined);
  assert.equal(numericOrUndefined({ width: 7 }), 7, 'valid wrapper still unwraps');
  assert.equal(numericOrUndefined(' 12.5 '), 12.5);
  assert.equal(numericOrUndefined(Symbol('s')), undefined);
  assert.equal(numericOrUndefined(5n), undefined);
});

test('normalizeCodePoint stays total for exotic inputs', () => {
  for (const bad of [Symbol('x'), 10n, {}, [], true, null, undefined, NaN, Infinity, 65.5, -1, 0x110000]) {
    assert.equal(normalizeCodePoint(bad), -1);
  }
  assert.equal(normalizeCodePoint(65), 65);
  assert.equal(normalizeCodePoint('A'), 65);
  assert.equal(normalizeCodePoint(-0), 0);
});

test('lookupCompactKern degrades a null or hostile index to undefined', () => {
  assert.equal(lookupCompactKern(null, 1, 123), undefined);
  assert.equal(lookupCompactKern(undefined, 1, 123), undefined);
  const throwingGet = { get() { throw new Error('get boom'); } };
  assert.equal(lookupCompactKern(throwingGet, 1, 123), undefined);
  const pk = kerningPairKey(65, 86);
  const index = buildKerningIndex(new Map([[pk, -2]]));
  assert.equal(lookupCompactKern(index, 0, pk), -2, 'valid index still resolves');
  assert.equal(lookupCompactKern(index, Symbol('f'), pk), -2, 'Symbol fontKeyId falls back to ANY bucket without throwing');
});

test('buildKerningIndex drops overflow keys and survives hostile shapes', () => {
  assert.equal(buildKerningIndex(new Map([[99999999999999, -1]])).size, 0, 'overflow pair key is dropped, never stored');
  assert.equal(buildKerningIndex(new Map([[kerningPairKey(65, 86), -2]])).size, 1);
  const hostileKeys = hostile({}, 'keys');
  hostileKeys.values = [1];
  assert.equal(buildKerningIndex(hostileKeys).size, 1, 'throwing keys getter degrades without aborting; values-only own-key scan stores at most the readable entry');
  const cyclicValue = {};
  cyclicValue['65:86'] = cyclicValue;
  assert.equal(buildKerningIndex(cyclicValue).size, 0, 'cyclic wrapper value degrades instead of looping');
  const throwingForEach = new (class extends Map {
    forEach() { throw new Error('forEach boom'); }
  })([[kerningPairKey(65, 86), -2]]);
  assert.equal(buildKerningIndex(throwingForEach).size, 0);
});

test('callAdvanceResolver and readGlyphAdvanceFromSource never throw on invalid code points', () => {
  assert.equal(callAdvanceResolver(() => 5, 1, 0x110000, -1), undefined);
  assert.equal(callAdvanceResolver((c) => String(c).length, 1, Symbol('cp'), -1), undefined);
  assert.equal(callAdvanceResolver(() => 5, 1, -1, -1), undefined);
  const table = new Map([[65, 10]]);
  assert.equal(readGlyphAdvanceFromSource(table, 1, 65.5), undefined);
  assert.equal(readGlyphAdvanceFromSource(table, 1, 0x110000), undefined);
  assert.equal(readGlyphAdvanceFromSource(table, 1, Symbol('cp')), undefined);
  assert.equal(readGlyphAdvanceFromSource(table, 1, 'A'), 10, 'char-string code point still resolves');
  const cyclicTable = {};
  cyclicTable.tables = cyclicTable;
  assert.equal(readGlyphAdvanceFromSource(cyclicTable, 1, 65), undefined, 'self-referential tables degrade instead of recursing forever');
  const cyclicNested = {};
  cyclicNested[1] = cyclicNested;
  assert.equal(readGlyphAdvanceFromSource(cyclicNested, 1, 65), undefined);
});

test('AdvanceCache construction validates capacities consistently and degrades hostile option getters', () => {
  assert.throws(() => new AdvanceCache({ charCapacity: Symbol('c') }), RangeError);
  assert.throws(() => new AdvanceCache({ charCapacity: 5n }), RangeError);
  assert.throws(() => new AdvanceCache({ charCapacity: Infinity }), RangeError);
  assert.throws(() => new AdvanceCache({ charCapacity: -1 }), RangeError);
  assert.equal(new AdvanceCache({ charCapacity: '16' }).charCapacity, 16, 'numeric-string capacity unchanged');
  assert.equal(new AdvanceCache({ charCapacity: 2.9 }).charCapacity, 2, 'fractional capacity truncates as before');
  const capHostile = hostile({}, 'charCapacity');
  assert.equal(new AdvanceCache(capHostile).charCapacity, 8192, 'throwing capacity getter falls back to default');
  const tableHostile = hostile({}, 'advanceTable');
  assert.equal(new AdvanceCache(tableHostile).charCapacity, 8192, 'throwing advanceTable getter must not abort construction');
});

test('cache mutators keep their documented error contract without Symbol coercion leaks', () => {
  const cache = new AdvanceCache();
  assert.throws(() => cache.setCharAdvance(1, Symbol('cp'), 10), RangeError);
  assert.throws(() => cache.setCharAdvance(1, 65, Symbol('a')), TypeError);
  assert.throws(() => cache.setKerning(1, Symbol('l'), 86, -1), RangeError);
  const hostileAdvance = hostile({}, 'valueOf');
  assert.throws(() => cache.setCharAdvance(1, 65, hostileAdvance), TypeError);
  assert.equal(cache.setCharAdvance(1, 65, 10), true);
  assert.equal(cache.getCharAdvance(1, 65), 10);
});

test('getRun/setRun tolerate a throwing text conversion and hostile run options', () => {
  const cache = new AdvanceCache();
  const badText = { toString() { throw new Error('text boom'); } };
  assert.equal(cache.getRun(badText, 1, 0, 0), undefined);
  assert.equal(cache.setRun(badText, 1, 0, 0, 5), false);
  const hostileOpts = hostile({}, 'fontKeyId');
  assert.equal(cache.getRun('A', hostileOpts), undefined);
  const fk = Symbol('run-font');
  assert.equal(cache.setRun('A', fk, 0, 0, 5), true);
  assert.equal(cache.getRun('A', fk, 0, 0), 5);
});

test('fillAdvances tolerates null/hostile options instead of aborting the fill', () => {
  const cache = new AdvanceCache({ advanceTable: new Map([[65, 10]]) });
  const out1 = new Float32Array(2);
  assert.equal(cache.fillAdvances(1, 'A', out1, null), 1);
  assert.equal(out1[0], 10);
  const hostileOpts = hostile({}, 'letterSpacing');
  const out2 = new Float32Array(2);
  assert.equal(cache.fillAdvances(1, 'A', out2, hostileOpts), 1);
  assert.equal(out2[0], 10, 'unreadable letterSpacing degrades to 0');
  const out3 = new Float32Array(2);
  assert.equal(cache.fillAdvances(1, 'A', out3, { letterSpacing: Symbol('ls') }), 1);
  assert.equal(out3[0], 10);
});

test('createKerningLookup tolerates a hostile resolver accessor without losing the table', () => {
  const opts = { kerningTable: new Map([[kerningPairKey(65, 86), -2]]) };
  hostile(opts, 'kerningResolver');
  const lookup = createKerningLookup(opts);
  assert.equal(lookup(65, 86), -2);
  const lookupSymbolFk = createKerningLookup({ kerningTable: new Map([[kerningPairKey(65, 86), -3]]), fontKeyId: Symbol('def') });
  assert.equal(lookupSymbolFk(65, 86), -3);
});

test('valid-input behavior is unchanged (regression pins)', () => {
  const cache = new AdvanceCache({
    advanceTable: new Map([[65, 12], [86, 11]]),
    kerningTable: new Map([[kerningPairKey(65, 86), -1.5]]),
  });
  assert.equal(cache.resolveBaseAdvance(1, 65), 12);
  assert.equal(cache.advance(65, 86), -1.5);
  assert.equal(cache.advanceOf(1, 86, 65), 9.5);
  const out = new Float32Array(4);
  assert.equal(cache.fillAdvances(1, 'AV', out), 2);
  assert.deepEqual(Array.from(out.subarray(0, 2)), [12, 9.5]);
  cache.setKerning(1, 65, 86, -3);
  assert.equal(cache.getKerning(1, 65, 86), -3);
  assert.equal(splitKerningPairKey(kerningPairKey(65, 86)).join(','), '65,86');
});
