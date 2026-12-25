import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADVANCE_CACHE_DEFAULTS,
  AdvanceCache,
  STABLE_GENERATION_SNAPSHOT,
  kerningPairKey,
  splitKerningPairKey,
} from '../../src/text-l1/advance-cache.mjs';
import { FontGenerationController } from '../../src/text-l1/font-generation.mjs';

test('character-level cache uses two-level fontKeyId -> codePoint maps, supports string/number fontKeyId and exact value roundtrip', () => {
  const cache = new AdvanceCache();
  assert.equal(cache.charCapacity, 8192);
  assert.equal(cache.runCapacity, 2048);

  assert.equal(cache.getCharAdvance(7, 50), undefined);
  assert.equal(cache.setCharAdvance(7, 50, 12.34), true);
  assert.equal(cache.getCharAdvance(7, 50), 12.34);
  assert.equal(cache.getCharAdvance('font-num', 65), undefined);
  cache.set('font-num', 'A', 8.75);
  assert.equal(cache.getCharAdvance('font-num', 65), 8.75);
  assert.equal(cache.getCharAdvance('font-num', 'A'), 8.75);

  assert.ok(cache.charMap instanceof Map);
  assert.ok(cache.charMap.get(7) instanceof Map, 'outer Map maps fontKeyId to inner Map');
  assert.ok(cache.charMap.get(7).has(50));

  const stats = cache.getStats();
  assert.equal(stats.charHits, 3);
  assert.equal(stats.charMisses, 2);
  assert.equal(stats.misses, 2);
  assert.equal(stats.hits, 3);

  assert.throws(() => cache.setCharAdvance(7, 50, NaN), TypeError);
  assert.throws(() => cache.setCharAdvance(7, -1, 1), RangeError);
});

test('character-level LRU respects global capacity across fontKeyIds and touch order', () => {
  const cache = new AdvanceCache({ charCapacity: 3 });
  cache.setCharAdvance(1, 10, 100);
  cache.setCharAdvance(2, 20, 200);
  cache.setCharAdvance(1, 30, 300);
  assert.equal(cache.charSize, 3);

  assert.equal(cache.getCharAdvance(1, 10), 100);
  cache.setCharAdvance(2, 40, 400);

  assert.equal(cache.charSize, 3);
  assert.equal(cache.getCharAdvance(2, 20), undefined, 'least recently used key (1,20 in font bucket 2) evicted');
  assert.equal(cache.getCharAdvance(1, 10), 100);
  assert.equal(cache.getCharAdvance(1, 30), 300);
  assert.equal(cache.getCharAdvance(2, 40), 400);
  assert.equal(cache.charMap.has(2), true);
  assert.equal(cache.charMap.get(2).size, 1);

  const evictionsBefore = cache.stats.charEvictions;
  assert.equal(evictionsBefore, 1, 'only capacity overflow evicts; later cache miss on evicted key does not increment charEvictions');
});

test('character-level eviction count is exact and updating existing keys does not evict others', () => {
  const cache = new AdvanceCache({ charCapacity: 2 });
  cache.setCharAdvance(1, 1, 10);
  cache.setCharAdvance(1, 2, 20);
  cache.setCharAdvance(1, 2, 99);
  assert.equal(cache.stats.charEvictions, 0, 'overwriting an existing key must not trigger capacity eviction');
  assert.equal(cache.getCharAdvance(1, 2), 99);

  cache.setCharAdvance(1, 3, 30);
  assert.equal(cache.stats.charEvictions, 1);
  assert.equal(cache.stats.evictions, 1);
  assert.equal(cache.charSize, 2);
  assert.equal(cache.getCharAdvance(1, 1), undefined);
  assert.equal(cache.getCharAdvance(1, 2), 99);
});

test('run-level cache keys by text + fontKeyId + spacing/metricsRev without JSON stringification and respects runCapacity LRU', () => {
  const origStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = (...args) => {
    stringifyCalls += 1;
    return origStringify(...args);
  };
  try {
    const cache = new AdvanceCache({ runCapacity: 3, generation: { epoch: 1, metricsRev: 5 } });
    const runA = { width: 30.5, advances: [10, 10, 10.5] };
    cache.setRun('abc', 1, 0, 5, runA);
    assert.equal(cache.getRun('abc', 1, 0, 5), runA, 'object value returned by identity');
    assert.equal(cache.getRun('abc', 1, 2, 5), undefined, 'different letterSpacing misses');
    assert.equal(cache.getRun('abc', 2, 0, 5), undefined, 'different fontKeyId misses');
    assert.equal(cache.getRun('abc', 1, 0, 6), undefined, 'different explicit metricsRev misses');

    cache.setRun('abc', 1, 2, 5, 44);
    cache.setRun('abc', 1, 0, 6, 55);
    assert.equal(cache.getRun('abc', 1, 0, 5), runA, 'coexisting run entries for different spacing/rev do not clobber');
    assert.equal(cache.getRun('abc', 1, 2, 5), 44);
    assert.equal(cache.getRun('abc', 1, 0, 6), 55);

    const small = new AdvanceCache({ runCapacity: 2 });
    small.setRun('one', 1, 0, 0, 11);
    small.setRun('two', 1, 0, 0, 22);
    assert.equal(small.getRun('two', 1, 0, 0), 22, 'touch run two to most recent');
    small.setRun('three', 1, 0, 0, 33);
    assert.equal(small.runSize, 2);
    assert.equal(small.getRun('one', 1, 0, 0), undefined, 'LRU evicted oldest run one');
    assert.equal(small.getRun('two', 1, 0, 0), 22);
    assert.equal(small.getRun('three', 1, 0, 0), 33);
    assert.equal(small.stats.runEvictions, 1);
    assert.equal(stringifyCalls, 0, 'zero JSON.stringify calls in run cache get/set');
  } finally {
    JSON.stringify = origStringify;
  }
});

test('kerning pair cache supports compact numeric/string/nested Map tables and kerningResolver with memoized hits', () => {
  const leftA = 65;
  const rightV = 86;
  const pairKey = kerningPairKey(leftA, rightV);
  assert.deepEqual(splitKerningPairKey(pairKey), [leftA, rightV]);

  for (const table of [
    new Map([[pairKey, -2.5]]),
    new Map([['65:86', -2.5]]),
    new Map([['AV', -2.5]]),
    new Map([[leftA, new Map([[rightV, -2.5]])]]),
  ]) {
    const cache = new AdvanceCache({ kerningTable: table });
    assert.equal(cache.hasKerning, true);
    assert.equal(cache.advance(leftA, rightV), -2.5);
    assert.equal(cache.advance(leftA, rightV), -2.5, 'second lookup hits internal kerning cache');
    assert.equal(cache.getKerning(1, leftA, rightV), -2.5);
    assert.equal(cache.advance(leftA, 66), 0, 'unlisted pair returns zero kern delta');
  }

  const perFontTable = new Map([
    ['font-5', new Map([[pairKey, -2.5]])],
    [9, new Map([[pairKey, -3.5]])],
  ]);
  const perFontCache = new AdvanceCache({ kerningTable: perFontTable });
  assert.equal(perFontCache.advance(leftA, rightV, 'font-5'), -2.5, 'string fontKeyId-specific kerning bucket');
  assert.equal(perFontCache.advance(leftA, rightV, 9), -3.5, 'numeric fontKeyId-specific kerning bucket');
  assert.equal(perFontCache.advance(leftA, rightV, 1), 0, 'other fontKeyId falls back to wildcard bucket (0)');

  let resolverCalls = 0;
  const resolverCache = new AdvanceCache({
    kerningResolver: (left, right) => {
      resolverCalls += 1;
      return left === 84 && right === 111 ? -1.25 : undefined;
    },
  });
  assert.equal(resolverCache.advance(84, 111), -1.25);
  assert.equal(resolverCache.advance(84, 111), -1.25);
  assert.equal(resolverCalls, 1, 'cached kerning pair must not re-invoke kerningResolver');
  assert.equal(resolverCache.advance(84, 112), 0);
  assert.equal(resolverCache.advance(84, 112), 0);
  assert.equal(resolverCalls, 2, 'negative/zero kerning result also cached');
  assert.ok(resolverCache.stats.kerningHits >= 2);

  const noKern = new AdvanceCache();
  assert.equal(noKern.hasKerning, false);
  assert.equal(noKern.advance(65, 86), 0);

  const customKern = new AdvanceCache();
  customKern.setKerning(1, 65, 86, -3);
  assert.equal(customKern.getKerning(1, 65, 86), -3);
  assert.equal(customKern.advance(65, 86, 1), -3);
});

test('kerning applies into advanceOf and penRun character advance with kern delta', () => {
  const kernTable = new Map([[kerningPairKey(65, 86), -1.5]]);
  const cache = new AdvanceCache({
    advanceTable: new Map([[65, 12], [86, 11], [66, 10]]),
    kerningTable: kernTable,
  });
  assert.equal(cache.advanceOf(1, 65, -1), 12);
  assert.equal(cache.advanceOf(1, 86, 65), 9.5, 'right advance 11 + kern -1.5');
  assert.equal(cache.advanceOf(1, 66, 86), 10, 'B has no kern pair after V');

  const out = new Float32Array(4);
  const filled = cache.fillAdvances(1, 'AVB', out);
  assert.equal(filled, 3);
  assert.deepEqual(Array.from(out.subarray(0, 3)), [12, 9.5, 10]);
});

test('generation change O(1) invalidates char, run and kerning caches without scanning and records generationDrops', () => {
  const controller = new FontGenerationController({ epoch: 1, metricsRev: 10 });
  const cache = new AdvanceCache({
    generation: controller,
    kerningTable: new Map([[kerningPairKey(65, 86), -2]]),
  });

  cache.setCharAdvance(1, 65, 12);
  cache.setRun('AV', 1, 0, 10, { width: 21 });
  assert.equal(cache.advance(65, 86), -2);
  assert.equal(cache.getCharAdvance(1, 65), 12);
  assert.equal(cache.generationDrops, 0);

  const outerMapBefore = cache.charMap;
  controller.invalidate('fonts-loaded');
  assert.equal(cache.getCharAdvance(1, 65), undefined, 'char cache auto-miss after epoch bump');
  assert.notEqual(cache.charMap, outerMapBefore, 'generation change replaces outer Map reference in O(1) rather than iterating keys');
  assert.equal(cache.getRun('AV', 1, 0, 10), undefined, 'run cache auto-miss after epoch bump');
  assert.equal(cache.advance(65, 86), -2, 'kerning re-resolves from compact table after generation bump');

  const dropsAfterFirstSync = cache.generationDrops;
  assert.equal(dropsAfterFirstSync, 1, 'exactly one generation drop recorded for one invalidate cycle');
  assert.ok(cache.stats.generationDroppedEntries >= 2);
  cache.getCharAdvance(1, 65);
  assert.equal(cache.generationDrops, 1, 'repeated lookups in same generation do not re-count generationDrops');

  cache.setCharAdvance(1, 65, 13);
  assert.equal(cache.getCharAdvance(1, 65), 13);
  controller.bumpMetricsRev();
  assert.equal(cache.getCharAdvance(1, 65), undefined, 'metricsRev bump also invalidates cache');
  assert.equal(cache.generationDrops, 2);

  cache.setCharAdvance(1, 65, 14);
  controller.setFontProfileHash('1111222233334444');
  assert.equal(cache.getCharAdvance(1, 65), undefined, 'fontProfileHash change also invalidates cache');
  assert.equal(cache.generationDrops, 3);
});

test('generation numeric source and metricsRev changes from plain generation objects invalidate O(1)', () => {
  const genObj = { epoch: 3, metricsRev: 1 };
  const cache = new AdvanceCache({ generation: genObj });
  cache.setCharAdvance('font', 48, 8);
  assert.equal(cache.getCharAdvance('font', 48), 8);
  genObj.metricsRev = 2;
  assert.equal(cache.getCharAdvance('font', 48), undefined);
  assert.equal(cache.generationDrops, 1);

  let rawGen = 100;
  const rawCache = new AdvanceCache({ generation: rawGen });
  rawCache.setCharAdvance(1, 48, 8);
  rawGen = 101;
  assert.equal(rawCache.getCharAdvance(1, 48), 8, 'cache holds bound primitive value until bindGeneration is called');
  assert.equal(rawCache.generationDrops, 0);
  rawCache.bindGeneration(rawGen);
  assert.equal(rawCache.getCharAdvance(1, 48), undefined, 'explicitly rebound primitive generation invalidates entries');
  assert.equal(rawCache.generationDrops, 1);
});

test('default capacities exported match spec and custom capacities bound entries', () => {
  assert.equal(ADVANCE_CACHE_DEFAULTS.charCapacity, 8192);
  assert.equal(ADVANCE_CACHE_DEFAULTS.runCapacity, 2048);
  const cache = new AdvanceCache({ charCapacity: 0, runCapacity: 0 });
  assert.equal(cache.setCharAdvance(1, 1, 1), false);
  assert.equal(cache.setRun('a', 1, 0, 0, 1), false);
  assert.equal(cache.charSize, 0);
  assert.equal(cache.runSize, 0);
});

test('M225: read-counting generation source stable snapshot keeps generationTag stable while per-lookup drops stay', () => {
  let reads = 0;
  const stable = Object.freeze({ epoch: 'read-counting', metricsRev: 0 });
  const source = {
    get epoch() { reads += 1; return reads; },
    metricsRev: 0,
    [STABLE_GENERATION_SNAPSHOT]: () => stable,
  };
  const cache = new AdvanceCache({ generation: source, advanceTable: new Map([[65, 10]]) });
  const readsAfterBind = reads;
  const tag1 = cache.generationTag();
  const tag2 = cache.generationTag();
  assert.equal(tag1, tag2, 'stable snapshot tag reused while the logical generation is stable');
  assert.equal(tag1.epoch, 'read-counting');
  assert.equal(tag1.metricsRev, 0);
  assert.ok(reads > readsAfterBind, 'generationTag still syncs against the read-counting source');

  cache.setCharAdvance(1, 65, 10);
  const dropsBefore = cache.generationDrops;
  assert.equal(cache.getCharAdvance(1, 65), undefined, 'read-counting source still drops stores on every lookup');
  assert.ok(cache.generationDrops > dropsBefore);
});

test('M225: stable snapshot changes still surface as a fresh generationTag', () => {
  let snapshot = { epoch: 'gen-a', metricsRev: 0 };
  const source = {
    get epoch() { return 42; },
    metricsRev: 0,
    [STABLE_GENERATION_SNAPSHOT]: () => snapshot,
  };
  const cache = new AdvanceCache({ generation: source, advanceTable: new Map([[65, 10]]) });
  const t1 = cache.generationTag();
  assert.equal(t1.epoch, 'gen-a');
  snapshot = { epoch: 'gen-b', metricsRev: 0 };
  const t2 = cache.generationTag();
  assert.notEqual(t2, t1);
  assert.equal(t2.epoch, 'gen-b');
  assert.equal(cache.generationTag(), t2);
});

test('M225: hostile stable snapshot accessor degrades to live generation comparison', () => {
  const source = { epoch: 1, metricsRev: 0 };
  Object.defineProperty(source, STABLE_GENERATION_SNAPSHOT, {
    enumerable: false,
    get() { throw new Error('snapshot boom'); },
  });
  const cache = new AdvanceCache({ generation: source, advanceTable: new Map([[65, 10]]) });
  const t1 = cache.generationTag();
  assert.equal(t1.epoch, 1);
  source.epoch = 2;
  const t2 = cache.generationTag();
  assert.equal(t2.epoch, 2);
  assert.notEqual(t2, t1);
});
