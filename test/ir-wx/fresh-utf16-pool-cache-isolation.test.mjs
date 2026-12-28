import test from 'node:test';
import assert from 'node:assert/strict';

import { buildStringPool, encodeStringPool } from '../../src/ir/container.mjs';
import { createUtf16StringPoolReader } from '../../src/ir-wx/utf16-pool.mjs';

test('fresh: LRU cache cannot leak between readers or across dispose and clearCache', () => {
  const encoded = encodeStringPool(['alpha', 'beta', 'gamma']);
  const first = createUtf16StringPoolReader(encoded, { cacheSize: 2 });
  const second = createUtf16StringPoolReader(encoded, { cacheSize: 2 });

  first.materializeString(0);
  first.materializeString(1);
  assert.equal(first.cacheEntryCount, 2);
  assert.equal(second.cacheEntryCount, 0, 'first reader cache must not appear in the second');

  first.materializeString(2);
  assert.equal(first.cacheEntryCount, 2, 'cache stays at capacity');
  assert.equal(first.materializeString(1), 'beta');
  assert.equal(first.cacheEntryCount, 2);

  first.clearCache();
  assert.equal(first.cacheEntryCount, 0);
  assert.equal(second.cacheEntryCount, 0, 'clearCache on one reader leaves the other untouched');
  assert.equal(first.materializeString(0), 'alpha');
  assert.equal(first.cacheEntryCount, 1);
  assert.equal(second.cacheEntryCount, 0);

  second.dispose();
  assert.equal(second.cacheEntryCount, 0);
  assert.equal(first.isViewIntact(), true, 'disposing one reader must not poison its sibling');
  assert.equal(first.materializeString(0), 'alpha');
});

test('fresh: cacheSize 1 evicts before growth and uncached readers never store', () => {
  const strings = Array.from({ length: 8 }, (_, i) => `s${i}`);
  const one = createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: 1 });
  for (let i = 0; i < strings.length; i += 1) {
    one.materializeString(i);
    assert.equal(one.cacheEntryCount, 1, `cacheSize 1 after reading ${i}`);
  }
  assert.equal(one.materializeString(7), 's7');
  assert.equal(one.materializeString(0), 's0', 'evicted entry recomputes identically');

  const uncached = createUtf16StringPoolReader(encodeStringPool(strings), { cacheSize: false });
  assert.equal(uncached.cacheSize, 0);
  assert.equal(uncached.materializeString(3), 's3');
  assert.equal(uncached.cacheEntryCount, 0, 'cacheSize false never stores (not even the empty string path)');
});

test('fresh: cached strings survive code-unit mutation while uncached reads observe it', () => {
  const cachedPool = buildStringPool(['abc']);
  const cachedReader = createUtf16StringPoolReader({ offsets: cachedPool.offsets, codeUnits: cachedPool.units });
  assert.equal(cachedReader.materializeString(0), 'abc');
  cachedPool.units[0] = 'Z'.charCodeAt(0);
  assert.equal(cachedReader.materializeString(0), 'abc', 'materialized cache is returned verbatim');
  assert.equal(cachedReader.equalsAscii(0, 'Zbc'), true, 'equality reads still use the live zero-copy units');

  const livePool = buildStringPool(['abc']);
  const liveReader = createUtf16StringPoolReader({ offsets: livePool.offsets, codeUnits: livePool.units }, { cacheSize: 0 });
  assert.equal(liveReader.materializeString(0), 'abc');
  livePool.units[0] = 'Z'.charCodeAt(0);
  assert.equal(liveReader.materializeString(0), 'Zbc', 'uncached materialization observes the live units');
});
