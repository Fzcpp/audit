import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GlyphAtlasTable,
  glyphAtlasBatchKey,
  quantizeSizeBucketPx,
  ATLAS_OVERFLOW,
} from '../../src/text-pack/glyph-atlas-index.mjs';
import { packBatchKey, unpackBatchKey, batchKeyEquals, PROGRAM_KIND } from '../../src/render-plan/batch-key.mjs';

function makeUv(digit, page) {
  const out = {
    glyphId: digit,
    u0: digit * 0.05,
    v0: 0.1,
    u1: digit * 0.05 + 0.04,
    v1: 0.16,
    widthPx: 10,
    heightPx: 12,
    bearingX: 1,
    bearingY: -10,
    advance: 11,
    texWidth: 200,
    texHeight: 200,
  };
  if (page !== undefined) out.atlasPage = page;
  return out;
}

test('GlyphAtlasTable indexes by (fontKeyId, codePoint, sizeBucketPx) and glyphKey with stable zero-allocation record hits', () => {
  const table = new GlyphAtlasTable({ capacity: 32, atlasWidth: 200, atlasHeight: 200 });
  const res = table.register({
    fontKeyId: 7,
    codePoint: 48,
    sizeBucketPx: 32,
    ...makeUv(0),
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, ATLAS_OVERFLOW.OK);
  const rec = res.record;

  assert.equal(table.lookup(7, 48, 32), rec, 'same key returns identical record object');
  assert.equal(table.lookup(7, '0', 32), rec, 'char string resolves to codePoint');
  assert.equal(table.lookup({ fontKeyId: 7, codePoint: 48, sizeBucketPx: 32 }), rec);
  assert.equal(table.get(7, 48, 32), rec);
  assert.equal(table.getByIndex(rec.index), rec);

  const id1 = table.fixedIdOf(7, 48, 32);
  const id2 = table.fixedIdOf(7, 48, 32);
  assert.equal(id1, id2, 'fixedIdOf is stable across calls');
  assert.notEqual(table.fixedIdOf(7, 48, 16), id1);

  const keyRec = table.register({ fontKeyId: 7, glyphKey: 'emoji-star', u0: 0.5, v0: 0.5, spanU: 0.1, spanV: 0.1, widthPx: 20, heightPx: 20, advance: 20 }).record;
  assert.equal(table.lookup(7, undefined, undefined, undefined, undefined), null);
  assert.equal(table.lookup(7, 'emoji-star'), keyRec, 'string glyph key lookup finds record');
  assert.ok(keyRec.spanU === 0.1 && keyRec.spanV === 0.1);

  table.register({ fontKeyId: 7, codePoint: 48, sizeBucketPx: 32, u0: 0.25, advance: 12.5 });
  assert.equal(table.lookup(7, 48, 32), rec, 're-register same key does not allocate a new record');
  assert.equal(rec.u0, 0.25);
  assert.equal(rec.advance, 12.5);
  assert.equal(rec.atlasPage, 0);
  assert.equal(table.size, 2, 'upsert keeps total record count unchanged');
});

test('GlyphAtlasTable overflow modes: explicit overflow code vs controlled atlasPage switch with distinct batchKey texBinding', () => {
  const strictTable = new GlyphAtlasTable({ capacity: 10, pageCapacity: 2, maxPages: 4, overflowMode: 'overflow' });
  assert.equal(strictTable.register(1, 65, 0, makeUv(0)).ok, true);
  assert.equal(strictTable.register(1, 66, 0, makeUv(1)).ok, true);
  const full = strictTable.register(1, 67, 0, makeUv(2));
  assert.equal(full.ok, false);
  assert.equal(full.overflow, true);
  assert.equal(full.status, ATLAS_OVERFLOW.PAGE_FULL);
  assert.ok(typeof full.code === 'number' && full.code !== 0, 'overflow carries explicit non-zero numeric code');
  assert.equal(strictTable.size, 2, 'rejected entry is not inserted');

  const switchTable = new GlyphAtlasTable({ capacity: 10, pageCapacity: 2, maxPages: 2, overflowMode: 'switch-page' });
  const r0 = switchTable.register(1, 65, 0, makeUv(0)).record;
  const r1 = switchTable.register(1, 66, 0, makeUv(1)).record;
  const r2Res = switchTable.register(1, 67, 0, makeUv(2));
  const r3Res = switchTable.register(1, 68, 0, makeUv(3));
  const r4Res = switchTable.register(1, 69, 0, makeUv(4));
  const r5Res = switchTable.register(1, 70, 0, makeUv(5));

  assert.equal(r0.atlasPage, 0);
  assert.equal(r1.atlasPage, 0);
  assert.equal(r2Res.record.atlasPage, 1);
  assert.equal(r2Res.pageSwitched, true);
  assert.equal(r3Res.record.atlasPage, 1);
  assert.equal(r4Res.ok, false);
  assert.equal(r4Res.overflow, true);
  assert.equal(r4Res.status, ATLAS_OVERFLOW.MAX_PAGES);
  assert.equal(r5Res.ok, false);

  const page0Key = glyphAtlasBatchKey(0);
  const page1Key = glyphAtlasBatchKey(1);
  assert.equal(page0Key.word2 & 0xffff, 0);
  assert.equal(page1Key.word2 & 0xffff, 1);
  assert.equal(batchKeyEquals(page0Key, page1Key), false, 'different atlas pages never merge into one 2D texture batchKey');
  assert.equal(batchKeyEquals(glyphAtlasBatchKey(0), glyphAtlasBatchKey(0)), true);
  assert.deepEqual(unpackBatchKey(page1Key).texBinding, 1);
  assert.equal(packBatchKey({ programKind: PROGRAM_KIND.TEX_B, texBinding: 1 }).word2, page1Key.word2);

  const capTable = new GlyphAtlasTable({ capacity: 3, pageCapacity: 10, maxPages: 5, overflowMode: 'switch-page' });
  capTable.register(1, 65, 0, makeUv(0));
  capTable.register(1, 66, 0, makeUv(1));
  capTable.register(1, 67, 0, makeUv(2));
  const capFull = capTable.register(1, 68, 0, makeUv(3));
  assert.equal(capFull.ok, false);
  assert.equal(capFull.status, ATLAS_OVERFLOW.CAPACITY_EXCEEDED);
});

test('GlyphAtlasTable resolves glyphSource UV records, quantizes size buckets, and provides advance/kerning tables', () => {
  const table = new GlyphAtlasTable({
    atlasWidth: 512,
    atlasHeight: 512,
    sizeQuantumPx: 0.5,
    glyphSource(fontKeyId, codePoint, sizeBucketPx) {
      return {
        glyphId: codePoint,
        codePoint,
        fontKeyId,
        sizeBucketPx,
        u0: 0.1, v0: 0.2, u1: 0.15, v1: 0.3,
        widthPx: 25.6, heightPx: 51.2,
        bearingX: -2, bearingY: -14,
        advance: 18,
        atlasPage: codePoint % 2,
      };
    },
  });

  const recA = table.resolveFromGlyphSource(3, 65, 16);
  assert.ok(recA);
  assert.equal(recA.atlasPage, 1, 'odd codePoint atlasPage preserved');
  assert.equal(table.resolveFromGlyphSource(3, 65, 16), recA, 'second resolve hits cached record without glyphSource redraw');
  assert.equal(table.lookup(3, 65, 16).widthPx, 25.6);

  assert.equal(quantizeSizeBucketPx(16.2, 0.5), 32);
  assert.equal(table.sizeBucketOf(16.2), 32);
  const rB = table.resolveFromGlyphSource(3, 65, quantizeSizeBucketPx(16.2, 0.5));
  assert.equal(table.lookup(3, 65, quantizeSizeBucketPx(16.2, 0.5)), rB);
  assert.ok(rB !== recA, 'distinct sizeBucketPx gets distinct atlas record');

  table.registerAdvances(3, new Map([['A', 18], ['V', 17]]));
  assert.equal(table.getCharAdvance(3, 65), 18);
  assert.equal(table.resolveBaseAdvance(3, 86), 17);
  table.setKerning(3, 65, 86, -2);
  assert.equal(table.getKerning(3, 65, 86), -2);
  assert.equal(table.kern(65, 86, 3), -2);
  assert.equal(table.getAdvance(3, 65), 18);
});

test('glyph-atlas-index and sibling packer modules are browser-safe (no node: imports, no eval or new Function)', async () => {
  const { readFileSync } = await import('node:fs');
  const files = [
    new URL('../../src/text-pack/glyph-atlas-index.mjs', import.meta.url),
    new URL('../../src/text-pack/pack-text-slots.mjs', import.meta.url),
    new URL('../../src/text-pack/l1-text-slot.mjs', import.meta.url),
  ];
  for (const url of files) {
    const text = readFileSync(url, 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(/\bfrom\s+['"]node:/.test(text), false, `${url.pathname} must not import node:*`);
    assert.equal(/\bimport\s*\(\s*['"]node:/.test(text), false, `${url.pathname} must not dynamic-import node:*`);
    assert.equal(text.includes('eval('), false);
    assert.equal(text.includes('new Function'), false);
    assert.equal(text.includes('\r'), false, `${url.pathname} must be LF only`);
  }
});
