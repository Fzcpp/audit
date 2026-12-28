import test from 'node:test';
import assert from 'node:assert/strict';
import { GlyphAtlasTable, makeGlyphAtlasKey } from '../../src/text-pack/glyph-atlas-index.mjs';

test('M1321: same codepoint under different font/size/weight keys returns distinct entries', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const base = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: '', u0: 0.1 }).record;
  const otherFont = table.register({ fontKeyId: 8, codePoint: 65, sizeBucketPx: 32, subkey: '', u0: 0.2 }).record;
  const otherSize = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 64, subkey: '', u0: 0.3 }).record;
  const bold = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 'bold', u0: 0.4 }).record;
  const italic = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 'italic', u0: 0.5 }).record;
  const boldLarge = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 64, subkey: 'bold', u0: 0.6 }).record;

  const all = [base, otherFont, otherSize, bold, italic, boldLarge];
  assert.equal(new Set(all).size, 6, 'font/size/subkey variants are six distinct records');
  assert.equal(table.size, 6);

  assert.equal(table.lookup(7, 65, 32), base);
  assert.equal(table.lookup(8, 65, 32), otherFont);
  assert.equal(table.lookup(7, 65, 64), otherSize);
  assert.equal(table.lookup(7, 65, 32, 'bold'), bold);
  assert.equal(table.lookup(7, 65, 32, 'italic'), italic);
  assert.equal(table.lookup(7, 65, 64, 'bold'), boldLarge);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 'bold' }), bold);
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 64, variantKey: 'bold' }), boldLarge);

  assert.equal(table.lookup(7, 65, 0), null, 'unregistered bucket must miss');
  assert.equal(table.lookup(9, 65, 32), null, 'unregistered font must miss');
  assert.equal(table.lookup(7, 65, 32, 'oblique'), null, 'unregistered subkey must miss');

  const keys = all.map((r) => r.key);
  assert.equal(new Set(keys).size, 6, 'record string keys are pairwise distinct');
  for (const rec of all) {
    assert.equal(makeGlyphAtlasKey(rec.fontKeyId, rec.codePoint, rec.sizeBucketPx, rec.subkey), rec.key);
  }
});

test('M1321: numeric and canonical-string font ids share one bucket; distinct fonts stay distinct', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const numeric = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, u0: 0.1 }).record;
  const stringy = table.register({ fontKeyId: '7', codePoint: 65, sizeBucketPx: 32, u0: 0.2 }).record;
  assert.equal(stringy, numeric, 'registering font "7" upserts the font 7 record');
  assert.equal(table.size, 1);
  assert.equal(table.lookup('7', 65, 32), numeric);
  assert.equal(table.lookup(7n, 65, 32), numeric);
  assert.equal(makeGlyphAtlasKey(7n, 65, 32, ''), makeGlyphAtlasKey(7, 65, 32, ''));
  assert.equal(makeGlyphAtlasKey('7', 65, 32, ''), makeGlyphAtlasKey(7, 65, 32, ''));

  const other = table.register({ fontKeyId: 'serif-bold', codePoint: 65, sizeBucketPx: 32, u0: 0.3 }).record;
  assert.notEqual(other, numeric);
  assert.equal(table.lookup('serif-bold', 65, 32), other);
  assert.equal(table.lookup(7, 65, 32), numeric);
  assert.equal(table.size, 2);
});

test('M1321: numeric codepoint key and string-alias codepoint key never collide; both round-trip by record key', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const letter = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, u0: 0.1 }).record;
  const alias = table.register({ fontKeyId: 7, glyphKey: 'A', sizeBucketPx: 32, u0: 0.2 }).record;
  assert.notEqual(alias, letter);
  assert.equal(table.size, 2);
  assert.notEqual(alias.key, letter.key);
  assert.equal(table.lookup(7, 65, 32), letter);
  assert.equal(table.lookup(7, 'A', 32), alias);

  assert.equal(table.register({ key: letter.key, u1: 0.15 }).record, letter);
  assert.equal(table.register({ key: alias.key, u1: 0.25 }).record, alias);
  assert.equal(table.size, 2, 'record-key re-register must not allocate');

  assert.notEqual(makeGlyphAtlasKey(7, 65, 32, ''), makeGlyphAtlasKey(7, '65', 32, ''));
  assert.notEqual(makeGlyphAtlasKey(7, 65, 32, ''), makeGlyphAtlasKey(7, 'A', 32, ''));

  const charTable = new GlyphAtlasTable({ capacity: 16 });
  const zero = charTable.register({ fontKeyId: 7, codePoint: 48, sizeBucketPx: 32, u0: 0.1 }).record;
  assert.equal(charTable.lookup(7, '0', 32), zero, 'single-char string still resolves the numeric codepoint');
});

test('M1321: glyphKey fallback is scoped to its font, bucket and subkey', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const star7 = table.register({ fontKeyId: 7, glyphKey: 'star', sizeBucketPx: 32, u0: 0.1 }).record;
  const star8 = table.register({ fontKeyId: 8, glyphKey: 'star', sizeBucketPx: 64, u0: 0.2 }).record;
  assert.notEqual(star8, star7);
  assert.equal(table.size, 2);
  assert.equal(table.lookup(7, 'star', 32), star7);
  assert.equal(table.lookup(8, 'star', 64), star8);
  assert.equal(table.lookup(7, 'star', 0), null, 'glyphKey must not leak across size buckets');
  assert.equal(table.lookup(7, 'star', 64), null, 'glyphKey must not leak across size buckets');
  assert.equal(table.lookup(8, 'star', 32), null, 'glyphKey must not leak across fonts');
  assert.equal(table.lookup(99, 'star', 32), null, 'glyphKey must not leak to unregistered fonts');

  const boldStar = table.register({ fontKeyId: 7, glyphKey: 'star', sizeBucketPx: 32, subkey: 'bold', u0: 0.3 }).record;
  assert.equal(table.lookup(7, 'star', 32, 'bold'), boldStar);
  assert.equal(table.lookup(7, 'star', 32), star7, 'plain glyphKey lookup keeps returning the plain record');

  const subkeyOnly = new GlyphAtlasTable({ capacity: 16 });
  const boldOnly = subkeyOnly.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 'bold', glyphKey: 'g1', u0: 0.5 }).record;
  assert.equal(subkeyOnly.lookup(7, 65, 32), null, 'bold record must not satisfy a plain lookup');
  assert.equal(subkeyOnly.lookup(7, 'g1', 32), null, 'bold glyphKey record must not satisfy a plain lookup');
  assert.equal(subkeyOnly.lookup(7, 65, 32, 'bold'), boldOnly);
  assert.equal(subkeyOnly.lookup(7, 'g1', 32, 'bold'), boldOnly);
});

test('M1321: many insert/lookup stays exact across the font x size x subkey grid', () => {
  const table = new GlyphAtlasTable({ capacity: 4096 });
  const fonts = [1, 2, 'serif', 7];
  const buckets = [0, 16, 32, 64];
  const subkeys = ['', 'bold', 'italic', 'bold-italic'];
  const codePoints = [32, 48, 65, 97, 0x4e2d, 0x1f600];
  const expected = new Map();
  let serial = 0;
  for (const fontKeyId of fonts) {
    for (const sizeBucketPx of buckets) {
      for (const subkey of subkeys) {
        for (const codePoint of codePoints) {
          serial += 1;
          const rec = table.register({ fontKeyId, codePoint, sizeBucketPx, subkey, u0: serial / 10000 }).record;
          expected.set(`${String(fontKeyId)}|${codePoint}|${sizeBucketPx}|${subkey}`, rec);
        }
      }
    }
  }
  assert.equal(table.size, fonts.length * buckets.length * subkeys.length * codePoints.length);
  assert.equal(new Set(expected.values()).size, table.size, 'every grid cell is a distinct record');
  assert.equal(new Set([...expected.values()].map((r) => r.key)).size, table.size, 'every grid cell has a distinct string key');

  for (const [slot, rec] of expected) {
    assert.equal(table.lookup(rec.fontKeyId, rec.codePoint, rec.sizeBucketPx, rec.subkey), rec, `exact hit for ${slot}`);
    assert.equal(table.getByIndex(rec.index), rec);
  }

  assert.equal(table.lookup(3, 65, 32, ''), null);
  assert.equal(table.lookup(1, 65, 32, 'oblique'), null);
  assert.equal(table.lookup(1, 66, 32, ''), null);
  assert.equal(table.lookup(1, 65, 48, ''), null);
});

test('M1321: same glyphKey+font at two buckets/subkeys keeps both records reachable by glyphKey spelling', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const small = table.register({ fontKeyId: 7, codePoint: 65, glyphKey: 'g1', sizeBucketPx: 32, subkey: '', u0: 0.1 }).record;
  const large = table.register({ fontKeyId: 7, codePoint: 65, glyphKey: 'g1', sizeBucketPx: 64, subkey: '', u0: 0.2 }).record;
  assert.notEqual(large, small);
  assert.equal(table.lookup(7, 'g1', 32), small, 'earlier bucket must survive a later same-glyphKey registration');
  assert.equal(table.lookup(7, 'g1', 64), large);
  assert.equal(table.lookup(7, 65, 32), small);
  assert.equal(table.lookup(7, 65, 64), large);

  const bold = table.register({ fontKeyId: 7, codePoint: 65, glyphKey: 'g1', sizeBucketPx: 32, subkey: 'bold', u0: 0.3 }).record;
  assert.notEqual(bold, small);
  assert.equal(table.lookup(7, 'g1', 32), small, 'plain glyphKey lookup must not be overwritten by the bold record');
  assert.equal(table.lookup(7, 'g1', 32, 'bold'), bold);
  assert.equal(table.lookup(7, 'g1', 64), large, 'plain 64 bucket must survive the bold registration');
  assert.equal(table.lookup(7, 'g1', 64, 'bold'), null, 'unregistered bucket+subkey combo must miss');
});

test('M1321: advance and kerning maps fold numeric/string/bigint font spellings', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  assert.equal(table.registerAdvance(7n, 66, 9), true);
  assert.equal(table.getAdvance(7, 66), 9);
  assert.equal(table.getAdvance('7', 66), 9);
  assert.equal(table.getAdvance(7n, 66), 9);
  assert.equal(table.registerAdvance('7', 67, 10), true);
  assert.equal(table.getAdvance(7n, 67), 10);
  assert.equal(table.getAdvance(8, 66), undefined, 'distinct font must not see the advance');

  assert.equal(table.setKerning(7n, 65, 66, -2), true);
  assert.equal(table.getKerning(7, 65, 66), -2);
  assert.equal(table.getKerning('7', 65, 66), -2);
  assert.equal(table.getKerning(7n, 65, 66), -2);
  table.registerKerning('7', 66, 67, -3);
  assert.equal(table.getKerning(7n, 66, 67), -3);
  assert.equal(table.getKerning(8, 65, 66), 0, 'distinct font must not see the kern pair');
});

test('M1321: clear empties every index and a re-register starts from index 0', () => {
  const table = new GlyphAtlasTable({ capacity: 64 });
  const plain = table.register({ fontKeyId: 7, codePoint: 65, sizeBucketPx: 32, subkey: 'bold', glyphKey: 'g1', u0: 0.1 }).record;
  const glyph = table.register({ fontKeyId: 8, glyphKey: 'star', sizeBucketPx: 64, u0: 0.2 }).record;
  table.registerAdvances(7, new Map([[65, 12]]));
  assert.equal(table.size, 2);
  assert.ok(table.lookup(7, 65, 32, 'bold') === plain);
  assert.ok(table.lookup(8, 'star', 64) === glyph);

  table.clear();
  assert.equal(table.size, 0);
  assert.equal(table.count, 0);
  assert.deepEqual(table.records, []);
  assert.equal(table.lookup(7, 65, 32, 'bold'), null);
  assert.equal(table.lookup(7, 65, 32), null);
  assert.equal(table.lookup(8, 'star', 64), null);
  assert.equal(table.lookup(7, 'g1', 32, 'bold'), null);
  assert.equal(table.getCharAdvance(7, 65), undefined);
  assert.equal(table.pageCount(0), 0);
  assert.equal(table.getByIndex(0), null);

  const fresh = table.register({ fontKeyId: 7, codePoint: 66, sizeBucketPx: 32, u0: 0.3 }).record;
  assert.equal(fresh.index, 0);
  assert.equal(table.size, 1);
  assert.equal(table.lookup(7, 66, 32), fresh);
});
