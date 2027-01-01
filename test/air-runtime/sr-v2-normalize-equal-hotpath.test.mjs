// SRV2EQHOT: equivalence coverage for the allocation-free clip equality hot
// path (v2ClipResolvedEqual / v2ClipPathsAgree) and the side-row snapshot
// cache lookup in normalizeStyleRecordV2Only. Comparisons walk arrays and
// side rows in place by index without materialising key arrays or row
// tuples, while keeping exact NaN / -0 (Object.is) and 1e-6 tolerance
// semantics and the typed fail-closed errors for invalid side refs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  normalizeStyleRecordV2Only,
  styleV2MetaOf,
  v2ClipPathsAgree,
  v2ClipResolvedEqual,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function baseRow() {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(0.3);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.8);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(0.7);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(1);
  return row;
}

function sideRowRef() {
  const row = baseRow();
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  return row;
}

function familiesTables(extraFields) {
  return {
    textExtras: [{ fontFamilyId: 1, ...(extraFields || {}) }],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
}

const CIRCLE_CENTER_KEYWORD = {
  type: 'circle',
  radius: { type: 'length', value: 50, unit: 'px' },
  position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
};

const CIRCLE_CENTER_PERCENT = {
  type: 'circle',
  radius: { type: 'length', value: 50, unit: 'px' },
  position: { x: { type: 'length', value: 50, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
};

test('v2ClipResolvedEqual keeps tolerance, NaN and -0 semantics for numbers', () => {
  assert.equal(v2ClipResolvedEqual(5, 5), true);
  assert.equal(v2ClipResolvedEqual(1, 1 + 5e-7), true, 'within 1e-6 tolerance');
  assert.equal(v2ClipResolvedEqual(1, 1 + 2e-6), false, 'beyond 1e-6 tolerance');
  assert.equal(v2ClipResolvedEqual(-0, 0), true, '-0 === 0 stays equal');
  assert.equal(v2ClipResolvedEqual(0, -0), true);
  assert.equal(v2ClipResolvedEqual(NaN, NaN), false, 'NaN never equals NaN');
  assert.equal(v2ClipResolvedEqual(NaN, 0), false);
  assert.equal(v2ClipResolvedEqual(Infinity, 1), false, 'non-finite numbers fail the tolerance gate');
  assert.equal(v2ClipResolvedEqual(null, null), true);
  assert.equal(v2ClipResolvedEqual(undefined, undefined), true);
  assert.equal(v2ClipResolvedEqual(null, 0), false);
  assert.equal(v2ClipResolvedEqual('a', 'a'), true);
  assert.equal(v2ClipResolvedEqual('a', 'b'), false);
  assert.equal(v2ClipResolvedEqual(0, null), false);
});

test('v2ClipResolvedEqual compares arrays in place by index', () => {
  assert.equal(v2ClipResolvedEqual([1, [2, 3]], [1, [2, 3]]), true);
  assert.equal(v2ClipResolvedEqual([1, 2], [1, 2, 3]), false, 'length mismatch');
  assert.equal(v2ClipResolvedEqual([1, [2, 3]], [1, [2, 4]]), false, 'nested mismatch');
  assert.equal(v2ClipResolvedEqual([NaN], [NaN]), false, 'NaN element preserves NaN semantics');
  assert.equal(v2ClipResolvedEqual([-0], [0]), true, '-0 element equals 0');
  assert.equal(v2ClipResolvedEqual([1, 2], { 0: 1, 1: 2 }), false, 'array vs plain object stays unequal');
  assert.equal(v2ClipResolvedEqual([1, 2], new Float32Array([1, 2])), false, 'array vs typed array stays unequal');
  assert.equal(v2ClipResolvedEqual(new Float32Array([1, 2]), new Float32Array([1, 2])), true, 'typed views compare by index');
  assert.equal(v2ClipResolvedEqual(new Float32Array([1, 2]), new Float32Array([1, 3])), false);
});

test('v2ClipResolvedEqual walks plain, null-prototype and inherited keys without key arrays', () => {
  assert.equal(v2ClipResolvedEqual({ a: 1, b: { c: [2, 3] } }, { b: { c: [2, 3] }, a: 1 }), true, 'key order does not matter');
  assert.equal(v2ClipResolvedEqual({ a: 1 }, { a: 1, b: 2 }), false, 'extra key on b');
  assert.equal(v2ClipResolvedEqual({ a: 1, b: 2 }, { a: 1 }), false, 'extra key on a');
  assert.equal(v2ClipResolvedEqual({ a: 1 }, { b: 1 }), false, 'same key count, different keys');
  assert.equal(v2ClipResolvedEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(v2ClipResolvedEqual({ x: NaN }, { x: NaN }), false, 'nested NaN preserves Object.is semantics');
  assert.equal(v2ClipResolvedEqual({ x: -0 }, { x: 0 }), true, 'nested -0 equals 0');
  const nullProto = Object.assign(Object.create(null), { x: 1, y: 'two' });
  assert.equal(v2ClipResolvedEqual(nullProto, { x: 1, y: 'two' }), true, 'null-prototype keys compare by own keys');
  assert.equal(v2ClipResolvedEqual(nullProto, nullProto), true);
  const inherited = Object.create({ inherited: 1 });
  inherited.x = 1;
  assert.equal(v2ClipResolvedEqual(inherited, { x: 1 }), true, 'inherited enumerable keys are ignored');
  const hidden = { x: 1 };
  Object.defineProperty(hidden, 'hidden', { value: 2, enumerable: false });
  assert.equal(v2ClipResolvedEqual(hidden, { x: 1 }), true, 'non-enumerable own keys are ignored');
  assert.equal(v2ClipResolvedEqual(hidden, hidden), true);
});

test('v2ClipPathsAgree keeps the JSON fast path and fails closed without an adapter', () => {
  const previous = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.equal(v2ClipPathsAgree(null, null), true, 'both absent agree');
    assert.equal(v2ClipPathsAgree(undefined, null), true);
    assert.equal(v2ClipPathsAgree(null, CIRCLE_CENTER_KEYWORD), false, 'one absent disagrees');
    assert.equal(v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, undefined), false);
    const sameA = { type: 'inset', round: true };
    const sameB = { type: 'inset', round: true };
    assert.equal(v2ClipPathsAgree(sameA, sameB), true, 'identical JSON short-circuits without an adapter');
    let caught = null;
    try {
      v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, CIRCLE_CENTER_PERCENT);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof ValueCoreAdapterError, 'different JSON shapes require the value-core adapter');
    assert.equal(caught.code, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const realExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH))),
  {},
).exports;
const realAdapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });

test('v2ClipPathsAgree resolves agreed geometry through the bound adapter with a shared frozen box', () => {
  const previous = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(realAdapter);
    assert.equal(v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, CIRCLE_CENTER_PERCENT), true, 'center == 50% 50% geometry');
    assert.equal(v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, CIRCLE_CENTER_PERCENT), true, 'repeat call stays stable');
    const smaller = {
      type: 'circle',
      radius: { type: 'length', value: 10, unit: 'px' },
      position: { x: { type: 'keyword', value: 'center' }, y: { type: 'keyword', value: 'center' } },
    };
    assert.equal(v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, smaller), false, 'different radius disagrees');
    assert.equal(v2ClipPathsAgree(CIRCLE_CENTER_KEYWORD, CIRCLE_CENTER_PERCENT), true, 'shared box was not mutated');
  } finally {
    setValueCoreAdapterProvider(previous);
  }
});

test('side-ref normalization cache hits stay fresh-copied and invalidate on in-place edits', () => {
  const row = sideRowRef();
  const tables = familiesTables();
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Arial');
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(second, first);
  assert.notEqual(second, first);
  assert.equal(styleV2MetaOf(second), styleV2MetaOf(first), 'repeat call must hit the side-form cache');
  assert.notEqual(second.fontFamilyList, first.fontFamilyList);
  second.fontFamilyList.push('Hacked');
  second.color[0] = 0.99;
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(third.fontFamilyList, ['Arial', 'sans-serif']);
  assert.equal(third.color[0], Math.fround(0.9));

  tables.textExtras[0].fontFamilyId = 2;
  const edited = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(edited.fontFamily, 'Verdana');
  assert.notEqual(styleV2MetaOf(edited), styleV2MetaOf(first), 'in-place row edit must miss the cache');

  tables.textExtras[0].fontFamilyId = 1;
  const restored = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(restored.fontFamily, 'Arial');
  assert.deepStrictEqual(restored, first);
});

test('side-row snapshot equality preserves NaN and -0 semantics', () => {
  const row = sideRowRef();
  const tables = familiesTables({ extra: { nan: NaN, negZero: -0, list: [1, NaN] } });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(second), styleV2MetaOf(first), 'NaN fields compare equal through Object.is');

  tables.textExtras[0].extra.negZero = 0;
  const plusZero = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(plusZero.fontFamily, 'Arial');
  assert.notEqual(styleV2MetaOf(plusZero), styleV2MetaOf(first), '-0 and +0 are distinct snapshot values');

  const plusZeroHit = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(plusZeroHit), styleV2MetaOf(plusZero), '+0 entry now hits');

  tables.textExtras[0].extra.negZero = -0;
  const restored = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepStrictEqual(restored, first);
  assert.notEqual(styleV2MetaOf(restored), styleV2MetaOf(plusZero), 'restoring -0 misses the +0 entry');
});

test('invalid side refs fail closed with typed errors before any cache hit is served', () => {
  const row = sideRowRef();
  const tables = familiesTables();
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const hit = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(hit), styleV2MetaOf(first));

  const expectCode = (fn, code) => {
    let caught = null;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, `expected StyleRecordV2NormalizeError ${code}`);
    assert.equal(caught.code, code);
  };
  expectCode(() => normalizeStyleRecordV2Only({ words: row, tables: null }), 'MISSING_SIDE_TABLES');
  expectCode(() => normalizeStyleRecordV2Only({ words: row, tables: { textExtras: [] } }), 'INVALID_SIDE_TABLE_REF');
  expectCode(() => normalizeStyleRecordV2Only({ words: row, tables: { textExtras: [[1, 2]] } }), 'INVALID_SIDE_TABLE_REF');
  expectCode(() => normalizeStyleRecordV2Only({ words: row, tables: { textExtras: ['row'] } }), 'INVALID_SIDE_TABLE_REF');
  expectCode(() => normalizeStyleRecordV2Only({ words: row, tables: { textExtras: {} } }), 'INVALID_SIDE_TABLE_REF');

  const again = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(styleV2MetaOf(again), styleV2MetaOf(first), 'valid entry still hits after failed calls');
});
