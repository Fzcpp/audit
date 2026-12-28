import test from 'node:test';
import assert from 'node:assert/strict';
import { GlyphAtlasTable } from '../../src/text-pack/glyph-atlas-index.mjs';

test('M1141 INV-2 (positional): numeric subkey round-trips through positional register and lookup forms', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register(7, 65, 32, 42);
  assert.equal(res.ok, true);
  assert.equal(res.record.subkey, '42');
  assert.equal(table.lookup(7, 65, 32, 42), res.record);
  assert.equal(table.lookup(7, 65, 32, '42'), res.record);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 42 }), res.record);

  const empty = table.register(7, 65, 32);
  assert.notEqual(empty.record, res.record);
  assert.equal(empty.record.subkey, '');
  assert.equal(table.size, 2);
  assert.equal(table.register(7, 65, 32, 42).record, res.record);
  assert.equal(table.size, 2);
  assert.equal(table.lookup(7, 65, 32), empty.record);
});

test('M1141 INV-2 (positional): 5-arg register and single-codepoint forms keep a numeric subkey', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const fiveArg = table.register(7, 65, 32, 42, { u0: 0.5 });
  assert.equal(fiveArg.record.subkey, '42');
  assert.equal(fiveArg.record.u0, 0.5);
  assert.equal(table.lookup(7, 65, 32, 42), fiveArg.record);

  const single = table.register(65, undefined, 32, 42);
  assert.equal(single.record.subkey, '42');
  assert.equal(table.lookup(65, undefined, 32, 42), single.record);
  assert.equal(table.lookup(65, undefined, 32, '42'), single.record);

  const cObject = table.register(7, 65, { sizeBucketPx: '32', u0: 0.1 }, 42);
  assert.equal(cObject.record.subkey, '42');
  assert.equal(cObject.record.sizeBucketPx, 32);
  assert.equal(table.lookup(7, 65, '32', 42), cObject.record);
  assert.equal(cObject.record, fiveArg.record);
});

test('M1141 INV-2 (batch): array-entry numeric subkey round-trips', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const [record] = table.registerBatch([[7, 65, 32, 42]]);
  assert.equal(record.subkey, '42');
  assert.equal(table.lookup(7, 65, 32, 42), record);
  const empty = table.register(7, 65, 32);
  assert.notEqual(empty.record, record);
  assert.equal(table.size, 2);
});

test('M1141 INV-2 (variant spelling): boolean and bigint positional subkeys share one key', () => {
  const flags = new GlyphAtlasTable({ capacity: 16 });
  const boolRecord = flags.register(7, 65, 32, true).record;
  assert.equal(boolRecord.subkey, 'true');
  assert.equal(flags.lookup(7, 65, 32, true), boolRecord);
  assert.equal(flags.lookup(7, 65, 32, 'true'), boolRecord);

  const bigints = new GlyphAtlasTable({ capacity: 16 });
  const bigintRecord = bigints.register(7, 65, 32, 42n).record;
  assert.equal(bigintRecord.subkey, '42');
  assert.equal(bigints.lookup(7, 65, 32, 42n), bigintRecord);
  assert.equal(bigints.lookup(7, 65, 32, 42), bigintRecord);
});

test('M1141 INV-3 (positional): string bucket normalizes and never merges with the bucket-0 record', () => {
  const table = new GlyphAtlasTable({ capacity: 16 });
  const res = table.register(7, 65, '32');
  assert.equal(res.ok, true);
  assert.equal(res.record.sizeBucketPx, 32);
  assert.equal(table.lookup(7, 65, '32'), res.record);
  assert.equal(table.lookup(7, 65, 32), res.record);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: '32' }), res.record);
  assert.equal(table.lookup(7, 65, 0), null);

  const zero = table.register(7, 65, 0);
  assert.notEqual(zero.record, res.record);
  assert.equal(zero.record.sizeBucketPx, 0);
  assert.equal(table.size, 2);
  assert.equal(table.register(7, 65, '32').record, res.record);
  assert.equal(table.lookup(7, 65, '32'), res.record);
});

test('M1141 INV-3 (parts spellings): c-object sizeBucket alias and b-object positional string bucket', () => {
  const cObject = new GlyphAtlasTable({ capacity: 16 });
  const alias = cObject.register(7, 65, { sizeBucket: 32, u0: 0.1 });
  assert.equal(alias.record.sizeBucketPx, 32);
  assert.equal(cObject.lookup(7, 65, 32), alias.record);
  assert.equal(cObject.lookup({ fontKeyId: 7, codePoint: 65, sizeBucket: 32 }), alias.record);

  const bObject = new GlyphAtlasTable({ capacity: 16 });
  const bRecord = bObject.register(65, { u0: 0.1, sizeBucketPx: 32 }, '32');
  assert.equal(bRecord.record.sizeBucketPx, 32);
  assert.equal(bRecord.record.subkey, '32');
  assert.equal(bObject.lookup(65, undefined, '32', '32'), bRecord.record);
});
