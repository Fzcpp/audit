import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  DIRTY_ALL,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
  DirtyTracker,
  createDirtyTracker,
} from '../../src/runtime/dirty.mjs';
import {
  SET_F32,
  SET_U32,
  mergeDirtyRanges,
} from '../../src/ir/slots.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function naiveMerge(ranges) {
  if (ranges == null) return [];
  if (typeof ranges[Symbol.iterator] !== 'function') {
    throw new TypeError('expected iterable');
  }
  const list = [];
  for (const r of ranges) list.push(r);

  let tuplesOut = false;
  for (const r of list) {
    if (r !== null && r !== undefined) {
      tuplesOut = Array.isArray(r);
      break;
    }
  }

  const flat = [];
  for (const r of list) {
    if (r === null || r === undefined) {
      throw new TypeError('null range entry');
    }
    let s;
    let e;
    if (Array.isArray(r)) {
      s = r[0];
      e = r[1];
    } else if (typeof r === 'object') {
      if (r.start !== undefined) s = r.start;
      else if (r.startByte !== undefined) s = r.startByte;
      else s = r.from;
      if (r.end !== undefined) e = r.end;
      else if (r.endByte !== undefined) e = r.endByte;
      else e = r.to;
      if (s === undefined && r.byteOffset !== undefined && r.byteLength !== undefined) {
        s = r.byteOffset;
        e = r.byteOffset + r.byteLength;
      }
    }
    if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s) {
      throw new RangeError(`bad range [${s}, ${e})`);
    }
    if (e > s) flat.push([s, e]);
  }

  flat.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [s, e] of flat) {
    if (merged.length === 0 || merged[merged.length - 1][1] < s) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }
  if (tuplesOut) return merged;
  return merged.map(([start, end]) => ({ start, end }));
}

function oracleFromRaw(raw, flags, counts) {
  return {
    flags,
    layout: (flags & DIRTY_LAYOUT) !== 0,
    geom: (flags & DIRTY_GEOM) !== 0,
    field: (flags & DIRTY_FIELD) !== 0,
    dirtyRanges: naiveMerge(raw),
    rawRangeCount: raw.length,
    counts: {
      layout: counts.layout,
      geom: counts.geom,
      field: counts.field,
    },
  };
}

function assertTrackerMatchesOracle(tracker, context) {
  let expected;
  try {
    expected = oracleFromRaw(tracker.fieldRanges, tracker.flags, tracker.counts);
  } catch (err) {
    assert.throws(() => tracker.snapshot(), err.constructor, context);
    return;
  }
  const actual = tracker.snapshot();
  assert.deepStrictEqual(actual, expected, context);
  assert.strictEqual(tracker.rawRangeCount, undefined, 'no stray public rawRangeCount field added');

  const again = tracker.snapshot();
  assert.deepStrictEqual(again, expected, `${context}: repeated snapshot must be pure`);

  if (actual.dirtyRanges.length > 0) {
    const saved = tracker.snapshot().dirtyRanges;
    if (Array.isArray(actual.dirtyRanges[0])) {
      actual.dirtyRanges[0][0] = 999999;
    } else {
      actual.dirtyRanges[0].start = 999999;
    }
    actual.dirtyRanges.push([-999, -998]);
    assert.deepStrictEqual(tracker.snapshot().dirtyRanges, saved, 'mutating returned dirtyRanges must not pollute cache');
  }
}

function makeTwelveFieldStore() {
  const registry = createTemplateRegistry();
  const fields = [];
  for (let i = 0; i < 12; i += 1) {
    fields.push({ name: `f${i}`, type: i % 2 === 0 ? 'f32' : 'u32', default: 0 });
  }
  registry.register({
    templateId: 'perf.twelve',
    componentShapeKey: 'perf.shape.twelve',
    skeletonElementCount: 1,
    fields,
    slots: [],
  });
  const store = new InstanceStore(registry);
  const handle = store.mountInstance('perf.twelve');
  return { registry, store, handle };
}

function bestOfBatches(fn, batches = 5) {
  let best = Infinity;
  for (let b = 0; b < batches; b += 1) {
    const t0 = performance.now();
    fn();
    const dt = performance.now() - t0;
    if (dt < best) best = dt;
  }
  return best;
}

test('mergeDirtyRanges matches independent naive oracle on formats, order, adjacency and errors', () => {
  const rand = makePrng(0xc0ffee);
  for (let iter = 0; iter < 400; iter += 1) {
    const count = Math.floor(rand() * 40);
    const input = [];
    for (let i = 0; i < count; i += 1) {
      const s = Math.floor(rand() * 160);
      const w = [0, 1, 2, 4, 8, 16][Math.floor(rand() * 6)];
      const e = s + w;
      const kind = Math.floor(rand() * 6);
      if (kind === 0) input.push([s, e]);
      else if (kind === 1) input.push({ start: s, end: e });
      else if (kind === 2) input.push({ startByte: s, endByte: e });
      else if (kind === 3) input.push({ from: s, to: e });
      else if (kind === 4) input.push({ byteOffset: s, byteLength: e - s });
      else input.push(Object.freeze([s, e]));
    }
    assert.deepStrictEqual(mergeDirtyRanges(input), naiveMerge(input), `mergeDirtyRanges fuzz iter ${iter}`);
    const frozenCopy = input.slice();
    Object.freeze(input);
    assert.deepStrictEqual(mergeDirtyRanges(input), naiveMerge(frozenCopy));
  }

  assert.deepStrictEqual(mergeDirtyRanges(null), []);
  assert.deepStrictEqual(mergeDirtyRanges(undefined), []);
  assert.deepStrictEqual(mergeDirtyRanges(new Set([[4, 8], [0, 4], [2, 6]])), [[0, 8]]);
  assert.deepStrictEqual(mergeDirtyRanges([{ start: 4, end: 4 }]), []);
  assert.deepStrictEqual(mergeDirtyRanges([{ start: 0, end: 4 }]).constructor, Array);

  assert.throws(() => mergeDirtyRanges([null]), TypeError);
  assert.throws(() => mergeDirtyRanges([undefined]), TypeError);
  assert.throws(() => mergeDirtyRanges([[0, 4], null]), TypeError);
  assert.throws(() => mergeDirtyRanges([null, { start: 0, end: 4 }]), TypeError);
  assert.throws(() => mergeDirtyRanges([[-1, 4]]), RangeError);
  assert.throws(() => mergeDirtyRanges([[1.5, 4]]), RangeError);
  assert.throws(() => mergeDirtyRanges([[0, 1.5]]), RangeError);
  assert.throws(() => mergeDirtyRanges([[10, 2]]), RangeError);
  assert.throws(() => mergeDirtyRanges([{}]), RangeError);
  assert.throws(() => mergeDirtyRanges(42), TypeError);
});

test('DirtyTracker incremental cache matches naive oracle across 600 random 1-200 step sequences', () => {
  const invalidOps = [
    (t) => t.addFieldRange(-1, 4),
    (t) => t.addFieldRange(1.5, 4),
    (t) => t.addFieldRange(0, 1.5),
    (t) => t.addFieldRange(10, 4),
    (t) => t.addFieldRanges([[0, 4], [-2, 4]]),
    (t) => t.addFieldRanges([[0, 4], null]),
    (t) => t.addFieldRanges([[0, 4], { start: 5.5, end: 8 }]),
    (t) => t.addFieldRanges(123),
  ];
  const channels = [DIRTY_LAYOUT, DIRTY_GEOM, DIRTY_FIELD, DIRTY_LAYOUT | DIRTY_FIELD, DIRTY_ALL];

  for (let caseIndex = 0; caseIndex < 600; caseIndex += 1) {
    const rand = makePrng(1000003 + caseIndex * 7919);
    const tracker = caseIndex % 2 === 0 ? new DirtyTracker() : createDirtyTracker();
    const steps = 1 + Math.floor(rand() * 200);
    const poolSize = 16 + Math.floor(rand() * 128);

    for (let step = 0; step < steps; step += 1) {
      const ctx = `fuzz case=${caseIndex} step=${step} rawLen=${tracker.fieldRanges.length}`;
      const roll = rand();
      if (roll < 0.36) {
        const start = Math.floor(rand() * poolSize);
        const width = [0, 1, 2, 3, 4, 8, 16, 32][Math.floor(rand() * 8)];
        tracker.addFieldRange(start, start + width);
      } else if (roll < 0.52) {
        const batch = [];
        const len = 1 + Math.floor(rand() * 8);
        for (let j = 0; j < len; j += 1) {
          const start = Math.floor(rand() * poolSize);
          const width = [0, 1, 2, 4, 8][Math.floor(rand() * 5)];
          const end = start + width;
          const shape = j % 2 === 0 ? [start, end] : { start, end };
          batch.push(shape);
        }
        tracker.addFieldRanges(batch);
      } else if (roll < 0.64) {
        tracker.addFieldRanges([
          { startByte: 2, endByte: 6 },
          [20, 24],
          { start: 40, end: 44 },
        ]);
      } else if (roll < 0.72) {
        assertTrackerMatchesOracle(tracker, `${ctx}: explicit snapshot check`);
      } else if (roll < 0.79) {
        let expected = null;
        try {
          expected = oracleFromRaw(tracker.fieldRanges, tracker.flags, tracker.counts);
        } catch (err) {
          assert.throws(() => tracker.take(), err.constructor, `${ctx}: take() with invalid entry must throw like snapshot()`);
        }
        if (expected) {
          const taken = tracker.take();
          assert.deepStrictEqual(taken, expected, `${ctx}: take() result`);
        }
        assert.deepStrictEqual(tracker._mergedCache, expected ? [] : tracker._mergedCache);
        if (expected) {
          assert.deepStrictEqual(tracker._mergedCache, [], `${ctx}: take() resets _mergedCache`);
          assert.strictEqual(tracker._cachedRawCount, 0, `${ctx}: take() resets _cachedRawCount`);
        }
      } else if (roll < 0.85) {
        const returned = tracker.clear();
        assert.strictEqual(returned, tracker, `${ctx}: clear() returns this`);
        assert.deepStrictEqual(tracker._mergedCache, [], `${ctx}: clear() resets _mergedCache`);
        assert.strictEqual(tracker._cachedRawCount, 0, `${ctx}: clear() resets _cachedRawCount`);
      } else if (roll < 0.89) {
        tracker.mark(channels[Math.floor(rand() * channels.length)]);
      } else if (roll < 0.92) {
        const op = invalidOps[Math.floor(rand() * invalidOps.length)];
        let threw = false;
        try {
          op(tracker);
        } catch {
          threw = true;
        }
        assert.ok(threw, `${ctx}: invalid operation must throw`);
      } else if (roll < 0.95) {
        const badChoices = [null, undefined, [-1, 4], [1.5, 4], [10, 2], {}];
        tracker.fieldRanges.push(badChoices[Math.floor(rand() * badChoices.length)]);
      } else if (roll < 0.97) {
        if (tracker.fieldRanges.length > 0) {
          const newLen = Math.floor(rand() * tracker.fieldRanges.length);
          tracker.fieldRanges.length = newLen;
        }
      } else if (roll < 0.98) {
        if (tracker.fieldRanges.length > 0) {
          const idx = Math.floor(rand() * tracker.fieldRanges.length);
          const item = tracker.fieldRanges[idx];
          const s = Array.isArray(item) ? item[0] : item?.start;
          const e = Array.isArray(item) ? item[1] : item?.end;
          if (Number.isInteger(s) && Number.isInteger(e)) {
            tracker.fieldRanges[idx] = Array.isArray(item) ? { start: s, end: e } : [s, e];
          }
        }
      } else if (roll < 0.99) {
        tracker.fieldRanges = [[100, 104], [0, 4], { start: 8, end: 16 }];
      } else {
        tracker.fieldRanges.length = 0;
        tracker.flags = 0;
      }

      assertTrackerMatchesOracle(tracker, ctx);
    }

    const finalExpected = (() => {
      try {
        return oracleFromRaw(tracker.fieldRanges, tracker.flags, tracker.counts);
      } catch (err) {
        assert.throws(() => tracker.take(), err.constructor);
        assertTrackerMatchesOracle(tracker, `case ${caseIndex}: post-error snapshot still matches oracle error behavior`);
        return null;
      }
    })();
    if (finalExpected) {
      assert.deepStrictEqual(tracker.take(), finalExpected, `case ${caseIndex}: final take`);
      assert.deepStrictEqual(tracker.snapshot(), oracleFromRaw([], 0, { layout: 0, geom: 0, field: 0 }));
    }
  }
});

test('invalid snapshot entries throw atomically without poisoning subsequent valid writes', () => {
  for (const bad of [null, undefined, [-1, 4], [0, -1], [5, 2], [1.5, 4], [0, 4.5], {}]) {
    const tracker = new DirtyTracker();
    tracker.addFieldRange(0, 4);
    tracker.addFieldRange(8, 12);
    assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [[0, 4], [8, 12]]);

    tracker.fieldRanges.push(bad);
    assert.throws(() => tracker.snapshot(), bad == null ? TypeError : RangeError);
    tracker.fieldRanges.pop();

    tracker.addFieldRange(12, 16);
    tracker.addFieldRange(3, 9);
    assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [[0, 16]]);
    assert.deepStrictEqual(tracker.snapshot(), oracleFromRaw(tracker.fieldRanges, tracker.flags, tracker.counts));
  }
});

test('adjacent, overlapping, reverse-order and disjoint insertions merge identically to one-shot mergeDirtyRanges', () => {
  const tracker = new DirtyTracker();
  const chunks = [
    [100, 104],
    [92, 96],
    [96, 100],
    [80, 92],
    [0, 4],
    [8, 12],
    [4, 8],
    [4, 4],
    [200, 204],
    [150, 210],
    [12, 80],
  ];
  for (const [s, e] of chunks) {
    tracker.addFieldRange(s, e);
    assert.deepStrictEqual(tracker.snapshot().dirtyRanges, mergeDirtyRanges(tracker.fieldRanges));
  }
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [[0, 104], [150, 210]]);
  tracker.addFieldRange(104, 150);
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [[0, 210]]);

  tracker.clear();
  tracker.fieldRanges.push({ start: 0, end: 4 }, [4, 8], { startByte: 8, endByte: 12 });
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [{ start: 0, end: 12 }]);
  tracker.fieldRanges.length = 1;
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [{ start: 0, end: 4 }]);
  tracker.fieldRanges.length = 0;
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, []);
  assert.deepStrictEqual(tracker._mergedCache, []);
  assert.strictEqual(tracker._cachedRawCount, 0);

  tracker.fieldRanges.push([16, 20], [20, 24]);
  assert.deepStrictEqual(tracker.snapshot().dirtyRanges, [[16, 24]]);
});

test('InstanceStore getDirty/takeDirty/clearDirty semantics stay intact while writeField/writeSlotOps accumulate', () => {
  const { registry, store, handle } = makeTwelveFieldStore();
  const template = registry.get('perf.twelve');
  const record = store._requireRecord(handle);

  const assertStoreOracle = () => {
    assert.deepStrictEqual(store.getDirty(handle), oracleFromRaw(record.dirty.fieldRanges, record.dirty.flags, record.dirty.counts));
  };

  assertStoreOracle();
  for (let i = 0; i < 300; i += 1) {
    if (i % 3 === 0) {
      const r = store.writeField(handle, 'f0', i + 0.25);
      assert.strictEqual(r.changed, true);
      assert.deepStrictEqual(r.dirtyRanges, naiveMerge(record.dirty.fieldRanges));
    } else if (i % 3 === 1) {
      const f1 = template.fieldMap.get('f1');
      const r = store.writeSlotOps(handle, [{ op: SET_U32, byteOffset: f1.offset, value: (i % 500) + 1 }]);
      assert.strictEqual(r.changed, true);
      assert.deepStrictEqual(r.dirtyRanges, naiveMerge(record.dirty.fieldRanges));
    } else {
      const f0 = template.fieldMap.get('f0');
      const r = store.writeSlotOps(handle, [[SET_F32, f0.offset, i * 0.5]]);
      assert.strictEqual(r.changed, true);
      assert.deepStrictEqual(r.dirtyRanges, naiveMerge(record.dirty.fieldRanges));
    }
    assertStoreOracle();
    if (i === 99 || i === 199) {
      const taken = store.takeDirty(handle);
      assert.strictEqual(taken.rawRangeCount, 100);
      assert.deepStrictEqual(taken.dirtyRanges, [[0, 4], [40, 44]]);
      assert.deepStrictEqual(store.getDirty(handle).dirtyRanges, []);
      assert.deepStrictEqual(record.dirty._mergedCache, []);
      assert.strictEqual(record.dirty._cachedRawCount, 0);
    }
  }

  store.clearDirty(handle);
  assertStoreOracle();
  assert.deepStrictEqual(store.takeDirty(handle).dirtyRanges, []);
});

test('perf: writeField/writeSlotOps/snapshot do not degrade quadratically (best-of-5 timing + deterministic work)', () => {
  const runWriteFieldBatch = (n) => () => {
    const { store, handle } = makeTwelveFieldStore();
    for (let i = 0; i < n; i += 1) {
      store.writeField(handle, i % 2 === 0 ? 'f0' : 'f1', i % 2 === 0 ? i + 0.5 : (i % 1000) + 1);
    }
  };

  const runWriteSlotOpsBatch = (n) => () => {
    const { registry, store, handle } = makeTwelveFieldStore();
    const f0 = registry.get('perf.twelve').fieldMap.get('f0');
    const f1 = registry.get('perf.twelve').fieldMap.get('f1');
    for (let i = 0; i < n; i += 1) {
      if (i % 2 === 0) store.writeSlotOps(handle, [[SET_F32, f0.offset, i + 0.25]]);
      else store.writeSlotOps(handle, [[SET_U32, f1.offset, (i % 1000) + 1]]);
    }
  };

  const runTrackerBatch = (n) => () => {
    const dt = new DirtyTracker();
    for (let i = 0; i < n; i += 1) {
      const slot = (i * 7) % 12;
      dt.addFieldRange(slot * 4, slot * 4 + 4);
      dt.snapshot();
    }
  };

  const scenarios = [
    ['InstanceStore.writeField', runWriteFieldBatch],
    ['InstanceStore.writeSlotOps', runWriteSlotOpsBatch],
    ['DirtyTracker.addFieldRange+snapshot', runTrackerBatch],
  ];

  for (const [label, makeBatch] of scenarios) {
    makeBatch(200)();
    const t200 = bestOfBatches(makeBatch(200), 5);
    const t800 = bestOfBatches(makeBatch(800), 5);
    const t3200 = bestOfBatches(makeBatch(3200), 5);

    const growthRatio = t3200 / t800;
    const perOpRatio = (t3200 / 3200) / (t200 / 200);
    console.log(`[M94 perf] ${label}: best-of-5 t200=${t200.toFixed(3)}ms t800=${t800.toFixed(3)}ms t3200=${t3200.toFixed(3)}ms t3200/t800=${growthRatio.toFixed(2)} perOpRatio=${perOpRatio.toFixed(2)}`);

    assert.ok(growthRatio < 8, `${label}: t3200 (${t3200.toFixed(2)}ms) must be < t800 (${t800.toFixed(2)}ms) * 8, got ratio ${growthRatio.toFixed(2)}`);
    assert.ok(perOpRatio < 6, `${label}: amortized per-write cost ratio (t3200/3200)/(t200/200) must be < 6, got ${perOpRatio.toFixed(2)}`);
  }

  for (const n of [200, 800, 3200]) {
    const { store, handle } = makeTwelveFieldStore();
    const dt = store._requireRecord(handle).dirty;
    for (let i = 0; i < n; i += 1) {
      store.writeField(handle, i % 2 === 0 ? 'f0' : 'f1', i % 2 === 0 ? i + 0.5 : (i % 1000) + 1);
    }
    const linearBound = n * 32;
    const quadraticNaiveScans = (n * (n + 1)) / 2;
    assert.ok(dt.mergeWorkTotal < linearBound, `writeField N=${n}: mergeWorkTotal=${dt.mergeWorkTotal} must be < ${linearBound} (naive full rescan would scan ${quadraticNaiveScans})`);
    assert.ok(dt.mergeBatchTotal <= n);
  }

  const dt = new DirtyTracker();
  for (let i = 0; i < 3200; i += 1) {
    dt.addFieldRange((i % 12) * 4, (i % 12) * 4 + 4);
    dt.snapshot();
  }
  assert.ok(dt.mergeWorkTotal < 3200 * 32, `tracker mergeWorkTotal=${dt.mergeWorkTotal} must stay linear (< 102400 vs naive 5128000)`);
});

test('src changes are browser-safe pure JS with LF line endings', () => {
  for (const rel of ['../../src/runtime/dirty.mjs', '../../src/ir/slots.mjs']) {
    const raw = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} must use LF line endings`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, `${rel} must not import node:*`);
    assert.equal(raw.includes('eval('), false, `${rel} must not contain eval(`);
    assert.equal(raw.includes('new Function'), false, `${rel} must not contain new Function`);
    assert.equal(raw.includes('TextEncoder') || raw.includes('TextDecoder'), false, `${rel} must not reference TextEncoder/TextDecoder`);
  }
});
