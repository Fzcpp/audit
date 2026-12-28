// M1157 invariant hardening for src/lk2/style-font-id.mjs public contract.
// Covers fnv1a32Bytes / normalizeFamilyList / filterFontSignatureInputs /
// computeFontMetricsKey edges that the original module mishandled, while
// pinning the documented valid behavior (empty-hash 0, numeric family coercion,
// two-read getter semantics, default L2FS1 key) against regression.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeFontMetricsId,
  computeFontMetricsKey,
  filterFontSignatureInputs,
  fnv1a32Bytes,
  normalizeFamilyList,
} from '../../src/lk2/style-font-id.mjs';

const DEFAULT_KEY = '["L2FS1",["sans-serif"],["px",1098907648],["w",400],["n"],["pct",1120403456],["px",0],["px",0],"none",[],["entries"],"auto","ltr",[],[]]';
const DEFAULT_ID = computeFontMetricsId({});

test('fnv1a32Bytes: documented valid inputs keep pinned hashes', () => {
  assert.equal(fnv1a32Bytes(new Uint8Array(0)), 0);
  assert.equal(fnv1a32Bytes(Uint8Array.of(0x61)), 0xe40c292c);
  assert.equal(fnv1a32Bytes([]), 0);
  assert.equal(fnv1a32Bytes(null), 0);
  assert.equal(fnv1a32Bytes(undefined), 0);
  assert.equal(fnv1a32Bytes([97]), fnv1a32Bytes(new Uint8Array([97])));
  assert.equal(fnv1a32Bytes([97, 98]), fnv1a32Bytes(new Uint8Array([97, 98])));
  // Byte truncation via & 0xff for out-of-range plain numbers.
  assert.equal(fnv1a32Bytes([256]), fnv1a32Bytes([0]));
  assert.equal(fnv1a32Bytes([-1]), fnv1a32Bytes([255]));
  // Uint8Array subarray keeps its view-relative bytes.
  assert.equal(fnv1a32Bytes(new Uint8Array([0, 97, 98]).subarray(1)), fnv1a32Bytes([97, 98]));
});

test('fnv1a32Bytes: length is read once and clamped; non-number lengths hash as empty', () => {
  let reads = 0;
  const counted = {
    0: 97,
    get length() { reads += 1; return 1; },
  };
  assert.equal(fnv1a32Bytes(counted), fnv1a32Bytes([97]));
  assert.equal(reads, 1, 'length getter must be read exactly once');

  // Fractional length truncates toward zero (ToLength-style), like loop bounds.
  assert.equal(fnv1a32Bytes({ length: 1.9, 0: 97, 1: 98 }), fnv1a32Bytes([97]));
  assert.equal(fnv1a32Bytes({ length: 2n, 0: 97, 1: 98 }), 0, 'BigInt length must not coerce');
  assert.equal(fnv1a32Bytes({ length: '2', 0: 97, 1: 98 }), 0, 'string length must not coerce');
  assert.equal(fnv1a32Bytes({ length: null, 0: 97 }), 0);
  assert.equal(fnv1a32Bytes({ length: NaN, 0: 97 }), 0);
  assert.equal(fnv1a32Bytes({ length: -1, 0: 97 }), 0);
  assert.equal(fnv1a32Bytes({ length: Infinity, 0: 97 }), 0, 'infinite length must terminate as empty');
  assert.equal(fnv1a32Bytes({ length: -Infinity, 0: 97 }), 0);
  assert.equal(fnv1a32Bytes(42), 0, 'number has no length -> empty hash, no throw');
  // String input keeps its legacy & 0xff coercion: 'a' & 0xff is 0, not 97.
  assert.equal(fnv1a32Bytes('a'), 84696351);
  assert.equal(fnv1a32Bytes('a'), fnv1a32Bytes([0]));
});

test('fnv1a32Bytes: BigInt elements throw a TypeError naming the index', () => {
  assert.throws(
    () => fnv1a32Bytes([97n]),
    (err) => err instanceof TypeError && /index 0/.test(err.message) && /BigInt/.test(err.message),
  );
  assert.throws(
    () => fnv1a32Bytes(new Uint8Array([97, 98]).length === 2 ? [97, 98n] : []),
    (err) => err instanceof TypeError && /index 1/.test(err.message),
  );
});

test('normalizeFamilyList: coercion never throws and falls back to the default family', () => {
  // Documented valid coercions preserved.
  assert.deepEqual(normalizeFamilyList(123), ['123']);
  assert.deepEqual(normalizeFamilyList(undefined), ['sans-serif']);
  assert.deepEqual(normalizeFamilyList(null), ['sans-serif']);
  assert.deepEqual(normalizeFamilyList(''), ['sans-serif']);
  assert.deepEqual(normalizeFamilyList('Arial'), ['Arial']);
  assert.deepEqual(normalizeFamilyList('SERIF'), ['serif']);

  // Hostile conversions degrade to '' -> default family instead of throwing.
  const throwingPrimitive = { [Symbol.toPrimitive]() { throw new RangeError('prim-boom'); } };
  assert.deepEqual(normalizeFamilyList(throwingPrimitive), ['sans-serif']);
  const throwingToString = { toString() { throw new RangeError('str-boom'); } };
  assert.deepEqual(normalizeFamilyList(throwingToString), ['sans-serif']);
  assert.deepEqual(normalizeFamilyList(Object.create(null)), ['sans-serif']);

  // Fresh array on every call: mutating a result must not poison later calls.
  const first = normalizeFamilyList('Arial');
  first.push('evil');
  assert.deepEqual(normalizeFamilyList('Arial'), ['Arial']);
  assert.notEqual(normalizeFamilyList('Arial'), normalizeFamilyList('Arial'));
});

test('filterFontSignatureInputs: only strings survive, including on the second getter read', () => {
  assert.deepEqual(
    { ...filterFontSignatureInputs({ fontSize: 14, fontFamily: 'Arial', fontWeight: true, fontWeightString: 'x' }) },
    { fontFamily: 'Arial', fontWeightString: 'x' },
  );

  // String -> number flip: the key must be dropped, not leaked as a number.
  let reads = 0;
  const flipDown = {};
  Object.defineProperty(flipDown, 'fontSize', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? '14px' : 14; },
  });
  const filteredDown = filterFontSignatureInputs(flipDown);
  assert.equal(Object.hasOwn(filteredDown, 'fontSize'), false, 'second-read non-string must be dropped');
  assert.equal(reads, 2, 'documented two-read semantics preserved');

  // Number -> string flip: single probe, stays dropped (M331 semantics).
  reads = 0;
  const flipUp = {};
  Object.defineProperty(flipUp, 'fontSize', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? 14 : '20px'; },
  });
  assert.equal(Object.hasOwn(filterFontSignatureInputs(flipUp), 'fontSize'), false);
  assert.equal(reads, 1);

  // Input object is never mutated.
  const style = { fontSize: '14px', color: 5 };
  filterFontSignatureInputs(style);
  assert.deepEqual(style, { fontSize: '14px', color: 5 });
});

test('filterFontSignatureInputs: __proto__ / constructor keys cannot pollute or vanish', () => {
  const withProto = { fontSize: '14px' };
  Object.defineProperty(withProto, '__proto__', { value: 'x', enumerable: true, configurable: true });
  const filtered = filterFontSignatureInputs(withProto);
  assert.equal(Object.hasOwn(filtered, '__proto__'), true, '__proto__ string key kept as data');
  assert.equal(filtered['__proto__'], 'x');
  assert.equal(Object.getPrototypeOf(filtered), Object.prototype, 'result prototype must stay Object.prototype');
  assert.equal({}.polluted, undefined, 'Object.prototype must not be polluted');

  const withCtor = {};
  Object.defineProperty(withCtor, 'constructor', { value: 'evil', enumerable: true, configurable: true });
  const filteredCtor = filterFontSignatureInputs(withCtor);
  assert.equal(filteredCtor.constructor, 'evil');
  assert.equal(Object.getPrototypeOf(filteredCtor), Object.prototype);
  assert.equal(Object.hasOwn(filteredCtor, 'constructor'), true);

  // JSON-shaped __proto__ payload (own data property, enumerable string value).
  const parsed = JSON.parse('{"__proto__":"polluted","fontSize":"14px"}');
  const fromJson = filterFontSignatureInputs(parsed);
  assert.equal(fromJson['__proto__'], 'polluted');
  assert.equal({}.polluted, undefined);
});

test('computeFontMetricsKey: getter string->number flip hashes as absent, input untouched', () => {
  assert.equal(computeFontMetricsKey({}), DEFAULT_KEY);
  assert.equal(computeFontMetricsId({}), DEFAULT_ID);

  let reads = 0;
  const flip = { display: 'block' };
  Object.defineProperty(flip, 'fontSize', {
    enumerable: true,
    get() { reads += 1; return reads === 1 ? '14px' : 14; },
  });
  assert.equal(computeFontMetricsKey(flip), DEFAULT_KEY, 'flipped-away fontSize must hash as default');
  assert.equal(reads, 2);

  // Frozen / sealed inputs hash fine and are not mutated.
  const frozen = Object.freeze({ fontSize: '14px' });
  assert.equal(computeFontMetricsKey(frozen), computeFontMetricsKey({ fontSize: '14px' }));
  assert.deepEqual(Object.keys(frozen), ['fontSize']);

  // Non-object styles keep the documented default behavior.
  for (const style of [null, undefined, 42, 'x', 10n, Symbol('s')]) {
    assert.equal(computeFontMetricsKey(style), DEFAULT_KEY);
    assert.equal(computeFontMetricsId(style), DEFAULT_ID);
  }
});

test('computeFontMetricsKey: throwing font getter still propagates (documented M331 behavior)', () => {
  const throwing = {};
  Object.defineProperty(throwing, 'fontSize', {
    enumerable: true,
    get() { throw new Error('font-getter-boom'); },
  });
  assert.throws(() => computeFontMetricsKey(throwing), /font-getter-boom/);
  assert.throws(() => filterFontSignatureInputs(throwing), /font-getter-boom/);
});
