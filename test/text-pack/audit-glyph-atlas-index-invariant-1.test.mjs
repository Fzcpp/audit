import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GlyphAtlasTable,
  makeGlyphAtlasKey,
  glyphAtlasBatchKey,
  quantizeSizeBucketPx,
  createGlyphAtlasTable,
} from '../../src/text-pack/glyph-atlas-index.mjs';

test('M1141 INV-1: maxPages is capped at the 16-bit texBinding page range', () => {
  const table = new GlyphAtlasTable({ capacity: 4, maxPages: 0x100000 });
  assert.ok(table.maxPages <= 0x10000);
  const created = createGlyphAtlasTable({ capacity: 2, pageCapacity: 1, maxPages: 0x100000 });
  assert.ok(created.maxPages <= 0x10000);
});

test('M1141 INV-2: numeric subkey coerces consistently across register and both lookup forms', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 42, u0: 0.5 });
  assert.equal(res.ok, true);
  assert.equal(res.record.subkey, '42');
  assert.equal(table.lookup(7, 65, 32, 42), res.record);
  assert.equal(table.lookup(7, 65, 32, '42'), res.record);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 42 }), res.record);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: '42' }), res.record);
});

test('M1141 INV-3: string/number bucket spellings share one normalized bucket key', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: '32', u0: 0.1 });
  assert.equal(res.ok, true);
  assert.equal(res.record.sizeBucketPx, 32);
  assert.equal(table.lookup(7, 65, '32'), res.record);
  assert.equal(table.lookup(7, 65, 32), res.record);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: '32' }), res.record);
});

test('M1141 INV-4: -0 bucket normalizes to +0 across register and lookup', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: -0 });
  assert.equal(res.ok, true);
  assert.ok(Object.is(res.record.sizeBucketPx, 0));
  assert.equal(table.lookup(7, 65, -0), res.record);
  assert.equal(makeGlyphAtlasKey(7, 65, -0, ''), makeGlyphAtlasKey(7, 65, 0, ''));
});

test('M1141 INV-5: makeGlyphAtlasKey tolerates hostile coercions without leaking raw errors', () => {
  const bad = { toString() { throw new Error('bad-toString'); } };
  assert.doesNotThrow(() => makeGlyphAtlasKey(bad, 65, 0, ''));
  const key = makeGlyphAtlasKey(bad, 65, 0, '');
  assert.equal(typeof key, 'string');
  assert.equal(key.split('|').length, 4);
  assert.doesNotThrow(() => makeGlyphAtlasKey(Symbol('fk'), 65n, 32n, 10n));
  assert.equal(makeGlyphAtlasKey(7n, 65n, 32n, 10n), '7|65|32|10');
  assert.doesNotThrow(() => quantizeSizeBucketPx({ valueOf() { throw new Error('bad-valueOf'); } }));
  assert.equal(quantizeSizeBucketPx(16.2, 0.5), 32);
});

test('M1141 INV-6: glyphAtlasBatchKey converts hostile option getters to TypeError', () => {
  const evil = { toString() { throw new Error('evil-target'); } };
  assert.throws(() => glyphAtlasBatchKey(0, { targetId: evil }), TypeError);
  assert.throws(() => glyphAtlasBatchKey(0, { auxTexId: 1n }), RangeError);
  assert.doesNotThrow(() => glyphAtlasBatchKey(1));
});

test('M1141 INV-7: records getter returns a snapshot; mutating it cannot corrupt the table', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 1, codePoint: 65, u0: 0.2 });
  assert.equal(res.ok, true);
  const snapshot = table.records;
  assert.equal(snapshot.length, 1);
  snapshot.push({ fake: true });
  snapshot.length = 0;
  assert.equal(table.size, 1);
  assert.equal(table.records.length, 1);
  assert.equal(table.getByIndex(0), res.record);
  assert.equal(table.lookup(1, 65, 0), res.record);
});

test('M1141 INV-8: key segment escaping keeps pipe-bearing font and subkey fields distinct and round-trippable', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const a = table.register({ fontKeyId: 'a|12', codePoint: 65, sizeBucketPx: 32, subkey: 'x|y', u0: 0.1 });
  const b = table.register({ fontKeyId: 'a', codePoint: 65, sizeBucketPx: 32, subkey: '12|x|y', u0: 0.2 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.record, b.record);
  assert.equal(table.size, 2);
  assert.notEqual(a.record.key, b.record.key);

  const again = table.register({ key: a.record.key, u1: 0.15 });
  assert.equal(again.record, a.record, 'record key re-register resolves to the same record');
  assert.equal(table.size, 2);
});

test('M1141 INV-9: non-finite clamp components never poison record clamp fields with NaN', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const both = table.register({ fontKeyId: 1, codePoint: 65, cx0: NaN, cy0: 1, cx1: Infinity, clamp: [NaN, 2, 3, Infinity] });
  assert.equal(both.ok, true);
  for (const value of [both.record.cx0, both.record.cy0, both.record.cx1, both.record.cy1]) {
    assert.ok(value === undefined || Number.isFinite(value), `clamp field must be finite or undefined, got ${value}`);
  }
  assert.equal(both.record.cx1, 3);
  assert.equal(both.record.cy0, 2);
});

test('M1141 INV-10: pageCount validates its page argument like the other page APIs', () => {
  const table = new GlyphAtlasTable({ capacity: 4 });
  table.register(1, 65, 0, {});
  assert.equal(table.pageCount(0), 1);
  assert.equal(table.pageCount(9), 0);
  assert.throws(() => table.pageCount('x'), RangeError);
  assert.throws(() => table.pageCount(-1), RangeError);
  assert.throws(() => table.pageCount(1.5), RangeError);
  assert.throws(() => table.pageCount(undefined), RangeError);
});

test('M1141 INV-11: registerBatch skips invalid entries without inventing replacement glyphs', () => {
  const scalarTable = new GlyphAtlasTable({ capacity: 16 });
  assert.deepEqual(scalarTable.registerBatch(42), []);
  assert.equal(scalarTable.size, 0);

  const table = new GlyphAtlasTable({ capacity: 16 });
  const out = table.registerBatch([
    null,
    undefined,
    { fontKeyId: 1, codePoint: 65, u0: 0.1 },
    { fontKeyId: 1, codePoint: 66, u0: 0.2 },
  ]);
  assert.equal(out.length, 2);
  assert.equal(table.size, 2);
  assert.ok(out.every((record) => record != null));
  assert.equal(table.lookup(1, 65, 0)?.u0, 0.1);
  assert.equal(table.lookup(1, 66, 0)?.u0, 0.2);
});

test('M1141 INV-12: constructor capacity stays a RangeError for BigInt input', () => {
  assert.throws(() => new GlyphAtlasTable({ capacity: 1n }), RangeError);
  assert.throws(() => createGlyphAtlasTable({ capacity: 1n }), RangeError);
});

test('M1141 INV-13: prototype-pollution-shaped subkeys are stored as plain map keys without polluting', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register({ fontKeyId: 1, codePoint: 65, subkey: '__proto__', u0: 0.4 });
  assert.equal(res.ok, true);
  assert.equal(table.lookup(1, 65, 0, '__proto__'), res.record);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});
