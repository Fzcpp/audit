// M119 R1 P1-1/P1-2/P1-3 regressions (先红后绿, 修前 fail):
//  P1-1 fontKeyId=null 时桶缓存哨兵撞键导致 kerning 全丢 (advance-cache.mjs)
//  P1-2 状态型 kerning 回调双趟双调变单趟 (stepOrigins 漂移 + stats 缺第二趟 hit)
//  P1-3 spec.cache 等别名下 kern 回退路径新增启用 (回退只认 spec.advancesRef)
import test from 'node:test';
import assert from 'node:assert/strict';
import { penRun as penRunNew, measureSlotText as measureSlotTextNew } from '../../src/text-l1/pen-run.mjs';
import { AdvanceCache as AdvanceCacheNew, createKerningLookup, kerningPairKey } from '../../src/text-l1/advance-cache.mjs';
import { penRun as penRunLegacy, measureSlotText as measureSlotTextLegacy } from './legacy/pen-run-legacy.mjs';
import { AdvanceCache as AdvanceCacheLegacy, createKerningLookup as createKerningLookupLegacy } from './legacy/advance-cache-legacy.mjs';

function typedEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.constructor !== b.constructor) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) return false;
  return true;
}

function comparePen(actual, expected, ctx) {
  for (const k of ['fastPath', 'needsLayout', 'tier', 'reason', 'layoutReason', 'count', 'glyphCount', 'naturalWidth', 'maxLineWidth', 'width', 'lineCount', 'firstLineWidth', 'totalHeight', 'lineHeight', 'baseline', 'originX', 'letterSpacing', 'textAlign', 'whiteSpace', 'text', 'fontKeyId', 'metricsRev', 'epoch', 'fontGeneration']) {
    if (typeof actual[k] === 'number' && Number.isNaN(actual[k]) && Number.isNaN(expected[k])) continue;
    assert.equal(actual[k], expected[k], `${ctx}: pen.${k} ${String(actual[k])} !== ${String(expected[k])}`);
  }
  for (const k of ['codePoints', 'x', 'widths', 'advances', 'stepOrigins', 'lineWidths', 'lineBaselines']) {
    assert.ok(typedEqual(actual[k], expected[k]), `${ctx}: pen.${k} typed arrays differ`);
  }
}

test('P1-1: fontKeyId=null keeps kerning (bucket-cache sentinel never collides with a legal key)', () => {
  const kernTable = new Map([[kerningPairKey(65, 86), -3]]);
  const lookupNew = createKerningLookup({ kerningTable: kernTable, fontKeyId: null });
  const lookupLegacy = createKerningLookupLegacy({ kerningTable: kernTable, fontKeyId: null });
  assert.equal(lookupNew(65, 86), -3, 'direct null-fontKeyId lookup must return the kern value');
  assert.equal(lookupNew(65, 86), lookupLegacy(65, 86));
  // explicit null argument overrides a non-null default the same way in both
  const lookupDefault3 = createKerningLookup({ kerningTable: kernTable, fontKeyId: 3 });
  assert.equal(lookupDefault3(65, 86, null), -3);
  assert.equal(lookupDefault3(65, 86, null), createKerningLookupLegacy({ kerningTable: kernTable, fontKeyId: 3 })(65, 86, null));

  const spec = {
    text: 'AV',
    fontKeyId: null,
    advancesRef: new Map([[65, 12], [86, 11]]),
    kerningTable: kernTable,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  const a = penRunNew(spec);
  const b = penRunLegacy(spec);
  assert.equal(a.width, 20, 'penRun with fontKeyId=null must apply kerning (12+11-3)');
  assert.equal(a.x[1], 9, 'second glyph position shifts by the kern');
  comparePen(a, b, 'P1-1 penRun');
  const mA = measureSlotTextNew({ ...spec, text: undefined }, 'AV');
  const mB = measureSlotTextLegacy({ ...spec, text: undefined }, 'AV');
  assert.equal(mA.width, mB.width, 'P1-1 measure width');
  comparePen(mA.pen, mB.pen, 'P1-1 measure pen');
});

test('P1-2: stateful kerning resolver is called twice per adjacent pair with legacy values', () => {
  const advMap = new Map([[65, 10], [86, 10], [66, 10]]);
  const specBase = {
    text: 'AVB',
    advancesRef: advMap,
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  // stateful resolver: returns -n with n incrementing per call
  const makeStateful = (counter) => () => -counter.n++;
  const counterNew = { n: 1 };
  const counterLegacy = { n: 1 };
  const a = penRunNew({ ...specBase, kerningResolver: makeStateful(counterNew) });
  const b = penRunLegacy({ ...specBase, kerningResolver: makeStateful(counterLegacy) });
  assert.equal(counterNew.n, 5, 'kernNext+kernPrev must each be resolved once per pair (4 calls for 2 pairs)');
  assert.equal(counterNew.n, counterLegacy.n, 'call counts must match legacy');
  comparePen(a, b, 'P1-2 stateful kerningResolver');
  assert.equal(a.x[1], 7, 'second glyph position uses the second-call kern value');
  // single-pair case: calls must be 2, not 1
  const cNew = { n: 1 };
  const cLegacy = { n: 1 };
  penRunNew({ ...specBase, text: 'AV', kerningResolver: makeStateful(cNew) });
  penRunLegacy({ ...specBase, text: 'AV', kerningResolver: makeStateful(cLegacy) });
  assert.equal(cNew.n, 3, 'single pair => two kern calls');
  assert.equal(cNew.n, cLegacy.n);
});

test('P1-2b: stateful AdvanceCache getKerning fallback — call order, positions and kerning stats match legacy', () => {
  const advMap = new Map([[65, 10], [86, 10], [66, 10]]);
  const makeCache = (Ctor) => new Ctor({ kerningResolver: (() => { let n = 1; return () => -n++; })() });
  const cacheNew = makeCache(AdvanceCacheNew);
  const cacheLegacy = makeCache(AdvanceCacheLegacy);
  const spec = {
    text: 'AVB',
    fontKeyId: 1,
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  const a = penRunNew({ ...spec, advancesRef: cacheNew });
  const b = penRunLegacy({ ...spec, advancesRef: cacheLegacy });
  comparePen(a, b, 'P1-2 AdvanceCache fallback');
  assert.deepEqual(cacheNew.getStats(), cacheLegacy.getStats(), 'kerning stats (miss/hit counts) must match legacy');
});

test('P1-2c: kerning stats — second pass hits the cache exactly as legacy', () => {
  const advMap = new Map([[65, 10], [86, 11], [66, 9]]);
  const kernTable = new Map([[kerningPairKey(65, 86), -2], [kerningPairKey(86, 66), -1]]);
  const cacheNew = new AdvanceCacheNew({ advanceTable: advMap, kerningTable: kernTable });
  const cacheLegacy = new AdvanceCacheLegacy({ advanceTable: advMap, kerningTable: kernTable });
  const spec = {
    text: 'AVB',
    fontKeyId: 1,
    availWidth: 200,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  const a = penRunNew({ ...spec, advancesRef: cacheNew });
  const b = penRunLegacy({ ...spec, advancesRef: cacheLegacy });
  comparePen(a, b, 'P1-2 stats warm cache');
  assert.deepEqual(cacheNew.getStats(), cacheLegacy.getStats(), 'stats incl. kerningHits must match legacy');
});

test('P1-3: kerning fallback is NOT enabled via cache/advanceTable/glyphAdvances aliases (spec.advancesRef only)', () => {
  // AdvanceCache with a kern path (-2 on A->V)
  const mkCache = () => new AdvanceCacheNew({ advanceTable: new Map([[65, 12], [86, 11]]), kerningTable: new Map([[kerningPairKey(65, 86), -2]]) });
  for (const alias of ['cache', 'advanceTable', 'glyphAdvances', 'advanceProvider']) {
    const spec = {
      text: 'AV',
      fontKeyId: 1,
      availWidth: 100,
      fixedWidth: true,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
      [alias]: mkCache(),
    };
    const a = penRunNew(spec);
    const b = penRunLegacy(spec);
    assert.equal(a.width, 23, `${alias}: legacy semantics keep widths at 23 (no kern fallback)`);
    comparePen(a, b, `P1-3 alias ${alias}`);
  }
  // positive control: explicit spec.advancesRef must still enable the fallback
  const cacheNew = new AdvanceCacheNew({ advanceTable: new Map([[65, 12], [86, 11]]), kerningTable: new Map([[kerningPairKey(65, 86), -2]]) });
  const cacheLegacy = new AdvanceCacheLegacy({ advanceTable: new Map([[65, 12], [86, 11]]), kerningTable: new Map([[kerningPairKey(65, 86), -2]]) });
  const spec = {
    text: 'AV',
    fontKeyId: 1,
    advancesRef: cacheNew,
    availWidth: 100,
    fixedWidth: true,
    intrinsicWidthIsolation: true,
    whiteSpace: 'nowrap',
  };
  const a = penRunNew(spec);
  const b = penRunLegacy({ ...spec, advancesRef: cacheLegacy });
  assert.equal(a.width, 21, 'explicit advancesRef must apply kern (-2)');
  comparePen(a, b, 'P1-3 explicit advancesRef control');
  // measureSlotText via its own cache alias (deps): legacy builds penSpec with advancesRef=cache,
  // so the fallback was enabled there historically — must stay enabled. (penSpec only carries advancesRef.)
  const mCacheNew = new AdvanceCacheNew({ advanceTable: new Map([[65, 12], [86, 11]]), kerningTable: new Map([[kerningPairKey(65, 86), -2]]) });
  const mCacheLegacy = new AdvanceCacheLegacy({ advanceTable: new Map([[65, 12], [86, 11]]), kerningTable: new Map([[kerningPairKey(65, 86), -2]]) });
  const mA = measureSlotTextNew({ cache: mCacheNew, fixedWidth: true, intrinsicWidthIsolation: true, whiteSpace: 'nowrap', availWidth: 100 }, 'AV');
  const mB = measureSlotTextLegacy({ cache: mCacheLegacy, fixedWidth: true, intrinsicWidthIsolation: true, whiteSpace: 'nowrap', availWidth: 100 }, 'AV');
  assert.equal(mA.width, mB.width, 'measure cache-alias width must match legacy');
  comparePen(mA.pen, mB.pen, 'P1-3 measure cache alias');
});
