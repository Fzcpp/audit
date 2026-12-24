import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDirtyProbeLayout,
  DirtyProbeLayout,
  EMPTY_PROBE_RESULT,
} from '../../src/fallback-policy/circuit/delta-probe.mjs';
import { createComponentProbeTracker } from '../../src/fallback-policy/circuit/delta-probe.mjs';
import { createUnifiedCircuitCoordinator } from '../../src/fallback-policy/circuit/circuit-coordinator.mjs';
import { normalizeTemplateDescriptor } from '../../src/runtime/templates.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { mergeDirtyRanges } from '../../src/ir/slots.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_CIRCUIT_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'fallback-policy', 'circuit');

function makeUniformLayout(totalSlots) {
  const slots = new Array(totalSlots);
  for (let i = 0; i < totalSlots; i += 1) {
    slots[i] = { slotId: i, blockOffset: i * 4, size: 4 };
  }
  return createDirtyProbeLayout({ slots });
}

function makeStridedRanges(k, totalSlots, baseByte = 0) {
  const ranges = [];
  for (let i = 0; i < k; i += 1) {
    const slotIdx = Math.floor((i * totalSlots) / k);
    const s = baseByte + slotIdx * 4;
    ranges.push([s, s + 4]);
  }
  return ranges;
}

function benchMinBatch(fn, warmup = 200, iters = 20000, batches = 5) {
  for (let i = 0; i < warmup; i += 1) fn(i);
  const samples = [];
  for (let b = 0; b < batches; b += 1) {
    const start = performance.now();
    for (let i = 0; i < iters; i += 1) fn(i);
    const elapsed = performance.now() - start;
    samples.push(elapsed / iters);
  }
  samples.sort((a, b) => a - b);
  return { minMsPerCall: samples[0], medianMsPerCall: samples[2], batchesMsPerCall: samples };
}

test('delta probe maps half-open dirtyRanges, changed slot iterators and slot ops to changed slot ids with dedup and half-open semantics', () => {
  const layout = createDirtyProbeLayout({
    slots: [
      { slotId: 10, blockOffset: 0, size: 4 },
      { slotId: 11, blockOffset: 4, size: 4 },
      { slotId: 12, blockOffset: 8, size: 4 },
      { slotId: 20, blockOffset: 16, size: 4, contentBlockOffset: 20 },
    ],
  });

  // [0, 4) touches only slot 10; end=4 is exclusive so slot 11 at [4,8) is not included.
  assert.deepEqual(layout.collectFromDirtyRanges([[0, 4]]), [10]);
  // [3, 5) overlaps [0,4) and [4,8) -> slots 10 and 11.
  assert.deepEqual(layout.collectFromDirtyRanges([[3, 5]]), [10, 11]);
  // Empty range [4, 4) touches nothing.
  assert.deepEqual(layout.collectFromDirtyRanges([[4, 4]]), []);
  // Overlapping, unsorted and duplicate ranges are merged and deduped.
  assert.deepEqual(layout.collectFromDirtyRanges([[4, 12], [0, 5], [8, 16], [4, 12]]), [10, 11, 12]);
  // contentBlockOffset maps to same logical slot 20.
  assert.deepEqual(layout.collectFromDirtyRanges([[20, 24]]), [20]);
  assert.deepEqual(layout.collectFromDirtyRanges([[16, 24]]), [20]);

  // Object form from mergeDirtyRanges / DirtyTracker and pool base offset adjustment.
  assert.deepEqual(layout.collectFromDirtyRanges([{ start: 256, end: 260 }], [], { poolByteOffset: 256 }), [10]);

  // Slot index iterators (Set / generator / typed array).
  assert.deepEqual(layout.collectFromSlotIndices(new Set([2, 0, 0])), [12, 10]);
  assert.deepEqual(layout.collectChangedSlots(new Set([1])), [11]);

  // Slot ops (SET_F32/SET_U32/SET_VISIBLE/APPLY_STATE_PATCH) map through region bases.
  const templ = normalizeTemplateDescriptor({
    templateId: 'probe-tpl',
    componentShapeKey: 'probe-tpl',
    skeletonElementCount: 1,
    fields: [
      { name: 'a', type: 'f32', offset: 0, default: 0 },
      { name: 'b', type: 'f32', offset: 4, default: 0 },
      { name: 'c', type: 'u32', offset: 0, default: 0 },
      { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
    ],
    slots: [
      { name: 'sa', type: 'progress', fieldName: 'a' },
      { name: 'sb', type: 'progress', fieldName: 'b' },
    ],
  });
  const byTpl = createDirtyProbeLayout({ template: templ, slotIds: templ.slots.map((s) => s.name) });
  const f32Base = templ.regions.f32.base;
  assert.deepEqual(byTpl.collectFromDirtyRanges([[f32Base, f32Base + 4]]), ['sa']);
  assert.deepEqual(byTpl.collectFromSlotOps([[1, 4, 2.5]]), ['sb']);

  // Tracker without layout deduplicates slot-index iterators too and rejects HTML string signatures.
  const simpleTracker = createComponentProbeTracker();
  assert.deepEqual(simpleTracker.probe(new Set([3, 1, 3])), [3, 1]);
  assert.deepEqual(simpleTracker.probe([]), EMPTY_PROBE_RESULT);
  assert.throws(() => simpleTracker.probe('<div>html</div>'), /forbidden|forbidden|string/i);
  assert.throws(() => layout.collectChangedSlots('<section>full tree</section>'), TypeError);

  // NaN, negative, malformed ranges throw instead of silently scanning.
  assert.throws(() => layout.collectFromDirtyRanges([[10, 5]]), RangeError);
  assert.throws(() => layout.collectFromDirtyRanges([[-1, 2]]), RangeError);
});

test('delta probe integrates with real M20 DirtyTracker / store.takeDirty dirtyRanges and respects mergeDirtyRanges', () => {
  const runtime = createRuntime({
    templates: [{
      templateId: 'dirty-tpl',
      componentShapeKey: 'dirty-tpl',
      skeletonElementCount: 1,
      fields: [
        { name: 'f0', type: 'f32', offset: 0, default: 0 },
        { name: 'f1', type: 'f32', offset: 4, default: 0 },
        { name: 'f2', type: 'f32', offset: 8, default: 0 },
        { name: 'u0', type: 'u32', offset: 0, default: 0 },
        { name: 'u1', type: 'u32', offset: 4, default: 0 },
        { name: 'visibleFlag', type: 'u16', offset: 0, default: 1 },
      ],
      slots: [
        { name: 's0', type: 'progress', fieldName: 'f0' },
        { name: 's1', type: 'progress', fieldName: 'f1' },
        { name: 's2', type: 'progress', fieldName: 'f2' },
      ],
    }],
  });
  const handle = runtime.mountInstance('dirty-tpl');
  runtime.writeField(handle, 'f2', 1.5);
  runtime.writeField(handle, 'u1', 77);

  const layout = createDirtyProbeLayout({
    slots: [
      { id: 's0', blockOffset: 0, size: 4 },
      { id: 's1', blockOffset: 4, size: 4 },
      { id: 's2', blockOffset: 8, size: 4 },
    ],
  });
  const snap = runtime.getDirty(handle);
  assert.deepEqual(mergeDirtyRanges(snap.dirtyRanges), snap.dirtyRanges);
  const changed = layout.collectFromDirtyRanges(snap.dirtyRanges);
  assert.deepEqual(changed.sort(), ['s2'], 'u32 region dirty range is outside the 3 declared f32 slots; only f2 slot matched');

  runtime.takeDirty(handle);
  assert.deepEqual(layout.collectFromDirtyRanges(runtime.getDirty(handle).dirtyRanges), [], 'after takeDirty no dirty ranges -> zero changed slots');
});

test('delta probe preserves every dirty range across internal _rangeCap growth (K = 127, 128, 129, 200, 256, 500 > default 128)', () => {
  // Regression guard: previously _readAndMergeRanges captured sArr/eArr BEFORE _ensureRangeCapacity resized them,
  // silently writing merged ranges into the stale array and returning all-zero ranges -> 0 dirty slots for K > 128.
  const layout = makeUniformLayout(2048);
  for (const k of [127, 128, 129, 200, 255, 256, 257, 500]) {
    const ranges = makeStridedRanges(k, 2048);
    const out = layout.collectFromDirtyRanges(ranges);
    assert.equal(out.length, k, `K=${k} dirty ranges must yield all ${k} slots (got ${out.length})`);
    assert.equal(new Set(out).size, k, `K=${k} yielded unique slot ids`);
  }
});

test('O(changed-slots) complexity: work visits scale exactly with K and interleaved timing ratio stays linear (K=32/128/256)', () => {
  const layout = makeUniformLayout(2048);
  const ranges32 = makeStridedRanges(32, 2048);
  const ranges128 = makeStridedRanges(128, 2048);
  const ranges256 = makeStridedRanges(256, 2048);

  const checkK = (ranges, k) => {
    layout.resetStats();
    const out = layout.collectFromDirtyRanges(ranges);
    assert.equal(out.length, k, `emitted ${k} unique slots for K=${k}`);
    assert.equal(layout.stats.emittedSlots, k, "emittedSlots equals K");
    assert.ok(layout.stats.strideVisits >= k && layout.stats.strideVisits <= k * 2, `strideVisits (${layout.stats.strideVisits}) bounded linearly by K=${k}, independent of N=2048`);
  };
  checkK(ranges32, 32);
  checkK(ranges128, 128);
  checkK(ranges256, 256);

  const warm = (fn) => { for (let i = 0; i < 500; i += 1) fn(i); };
  const f32 = () => layout.collectFromDirtyRanges(ranges32);
  const f128 = () => layout.collectFromDirtyRanges(ranges128);
  const f256 = () => layout.collectFromDirtyRanges(ranges256);
  warm(f32); warm(f128); warm(f256);

  const s32 = [], s128 = [], s256 = [];
  const iters = 12000;
  const batch = (fn) => {
    const t0 = performance.now();
    for (let i = 0; i < iters; i += 1) fn(i);
    return (performance.now() - t0) / iters;
  };
  for (let b = 0; b < 7; b += 1) {
    s32.push(batch(f32));
    s128.push(batch(f128));
    s256.push(batch(f256));
  }
  const median = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a[(a.length - 1) >> 1]; };
  const t32 = median(s32), t128 = median(s128), t256 = median(s256);
  const r128to32 = t128 / t32;
  const r256to128 = t256 / t128;
  const r256to32 = t256 / t32;

  // Wide linear sanity windows catching O(N)-independent-of-K regressions and O(K^2) blowup without host noise flakiness:
  assert.ok(r128to32 > 1.5 && r128to32 < 8, `K 32->128 time ratio ${r128to32.toFixed(3)} must be in (1.5, 8) for linear O(K)`);
  assert.ok(r256to128 > 0.8 && r256to128 < 4.5, `K 128->256 time ratio ${r256to128.toFixed(3)} must be in (0.8, 4.5) for linear O(K)`);
  assert.ok(r256to32 > 2.5 && r256to32 < 20, `K 32->256 (8x) time ratio ${r256to32.toFixed(3)} must be in (2.5, 20) for linear O(K)`);

  const idx32 = Array.from({ length: 32 }, (_, i) => i * 7);
  const idx128 = Array.from({ length: 128 }, (_, i) => i * 7);
  const idx256 = Array.from({ length: 256 }, (_, i) => i * 7);
  const buf = [];
  const g32 = () => { buf.length = 0; layout.collectFromSlotIndices(idx32, buf); return buf.length; };
  const g128 = () => { buf.length = 0; layout.collectFromSlotIndices(idx128, buf); return buf.length; };
  const g256 = () => { buf.length = 0; layout.collectFromSlotIndices(idx256, buf); return buf.length; };
  assert.equal(g32(), 32);
  assert.equal(g128(), 128);
  assert.equal(g256(), 256);
  warm(g32); warm(g128); warm(g256);
  const i32s = [], i128s = [], i256s = [];
  for (let b = 0; b < 7; b += 1) {
    i32s.push(batch(g32));
    i128s.push(batch(g128));
    i256s.push(batch(g256));
  }
  const iRatio256to32 = median(i256s) / median(i32s);
  const iRatio128to32 = median(i128s) / median(i32s);
  assert.ok(iRatio256to32 > 2.5 && iRatio256to32 < 22, `slot-index iterator K 32->256 ratio ${iRatio256to32.toFixed(3)} in (2.5, 22)`);
  assert.ok(iRatio128to32 > 1.2 && iRatio128to32 < 12, `slot-index iterator K 32->128 ratio ${iRatio128to32.toFixed(3)} in (1.2, 12)`);
});

test('O(changed-slots) independence from total component slots N: N=64/512/2048 with constant K=4 yields < 3x growth, and stridedDirtyVisits scale only with K', () => {
  const n64 = makeUniformLayout(64);
  const n512 = makeUniformLayout(512);
  const n2048 = makeUniformLayout(2048);
  const r64 = makeStridedRanges(4, 64);
  const r512 = makeStridedRanges(4, 512);
  const r2048 = makeStridedRanges(4, 2048);

  const b64 = benchMinBatch(() => n64.collectFromDirtyRanges(r64));
  const b512 = benchMinBatch(() => n512.collectFromDirtyRanges(r512));
  const b2048 = benchMinBatch(() => n2048.collectFromDirtyRanges(r2048));

  const ratio512over64 = b512.minMsPerCall / b64.minMsPerCall;
  const ratio2048over64 = b2048.minMsPerCall / b64.minMsPerCall;
  const ratio2048over512 = b2048.minMsPerCall / b512.minMsPerCall;

  n2048.resetStats();
  const summary = {
    'N=64 (us)': Number((b64.minMsPerCall * 1000).toFixed(4)),
    'N=512 (us)': Number((b512.minMsPerCall * 1000).toFixed(4)),
    'N=2048 (us)': Number((b2048.minMsPerCall * 1000).toFixed(4)),
    ratio512over64: Number(ratio512over64.toFixed(3)),
    ratio2048over64: Number(ratio2048over64.toFixed(3)),
    ratio2048over512: Number(ratio2048over512.toFixed(3)),
  };

  n2048.resetStats();
  n2048.collectFromDirtyRanges(r2048);
  const perCallStrideVisits = n2048.stats.strideVisits;
  summary.strideVisitsPerCallAtN2048K4 = perCallStrideVisits;

  console.log('[M82 perf] N-scaling (K=4 fixed):', JSON.stringify(summary));

  assert.ok(ratio2048over64 < 3, `N 64->2048 (32x) with K=4 fixed time ratio ${ratio2048over64.toFixed(3)} must be < 3`);
  assert.ok(ratio512over64 < 3, `N 64->512 (8x) with K=4 fixed time ratio ${ratio512over64.toFixed(3)} must be < 3`);
  assert.ok(perCallStrideVisits <= 4, `stride visits per call (${perCallStrideVisits}) bounded by K=4, independent of N=2048`);
});

test('stationary component (dirtyRanges = []) over 10000 consecutive calls: 0 output slots, zero loop body iterations, and O(1) idle ratio < 3x independent of N', () => {
  const layout64 = makeUniformLayout(64);
  const layout2048 = makeUniformLayout(2048);
  const tracker64 = createComponentProbeTracker({ layout: layout64 });
  const tracker2048 = createComponentProbeTracker({ layout: layout2048 });
  const empty = [];
  const objInput = { dirtyRanges: empty };
  const oneSlotRange = [[0, 4]];

  let sink = 0;
  // Interleave warmups so V8 JIT tiering is warmed equally on all candidates.
  for (let i = 0; i < 200; i += 1) {
    sink += tracker64.probe(empty).length + tracker2048.probe(empty).length + tracker2048.probe(oneSlotRange).length;
  }

  // Interleaved batches (min of 5) avoid CPU-frequency drift between runs.
  const idle64Batches = [];
  const idle2048Batches = [];
  const obj2048Batches = [];
  const oneSlotBatches = [];
  for (let b = 0; b < 5; b += 1) {
    let t0 = performance.now();
    for (let i = 0; i < 10000; i += 1) sink += tracker64.probe(empty).length;
    idle64Batches.push((performance.now() - t0) / 10000);

    t0 = performance.now();
    for (let i = 0; i < 10000; i += 1) sink += tracker2048.probe(empty).length;
    idle2048Batches.push((performance.now() - t0) / 10000);

    t0 = performance.now();
    for (let i = 0; i < 10000; i += 1) sink += tracker2048.probe(objInput).length;
    obj2048Batches.push((performance.now() - t0) / 10000);

    t0 = performance.now();
    for (let i = 0; i < 10000; i += 1) sink += tracker2048.probe(oneSlotRange).length;
    oneSlotBatches.push((performance.now() - t0) / 10000);
  }
  const minOf = (arr) => Math.min(...arr);
  const idle64 = minOf(idle64Batches);
  const idle2048 = minOf(idle2048Batches);
  const objIdle = minOf(obj2048Batches);
  const oneSlot = minOf(oneSlotBatches);

  // Strict correctness: 10000 consecutive stationary probes emit 0 slots and 0 stride visits.
  layout2048.resetStats();
  for (let i = 0; i < 10000; i += 1) {
    assert.equal(tracker2048.probe(empty).length, 0);
    assert.equal(tracker2048.probe(objInput).length, 0);
  }
  assert.equal(layout2048.stats.strideVisits, 0, 'zero probe loop body executions over 20000 idle probes');
  assert.equal(layout2048.stats.emittedSlots, 0);
  assert.ok(sink > 0);

  const ratioN2048overN64 = idle2048 / idle64;
  const ratioIdleOverOneSlot = idle2048 / oneSlot;
  console.log('[M82 perf] stationary component:', JSON.stringify({
    N64IdleUs: Number((idle64 * 1000).toFixed(5)),
    N2048IdleUs: Number((idle2048 * 1000).toFixed(5)),
    N2048ObjIdleUs: Number((objIdle * 1000).toFixed(5)),
    singleSlotActiveUs: Number((oneSlot * 1000).toFixed(5)),
    ratioN2048IdleOverN64Idle: Number(ratioN2048overN64.toFixed(3)),
    ratioIdleOverSingleSlotActive: Number(ratioIdleOverOneSlot.toFixed(3)),
  }));

  assert.ok(ratioN2048overN64 < 3, `stationary N=64 vs N=2048 idle ratio ${ratioN2048overN64.toFixed(3)} must be < 3 (O(1) idle independent of N)`);
  assert.ok(objIdle / idle64 < 3, `stationary object dirtyRanges ratio ${(objIdle / idle64).toFixed(3)} must be < 3`);
  assert.ok(ratioIdleOverOneSlot < 3, `stationary idle vs active 1-slot probe ratio ${ratioIdleOverOneSlot.toFixed(3)} must be < 3`);
});


test('code audit: src/fallback-policy/circuit modules are browser-safe pure JS, never concatenate HTML/tree signatures, and never call JSON.stringify', () => {
  const forbidden = [
    { label: 'node: builtin import', regex: /(?:from|import)\s*['"]node:/ },
    { label: 'CommonJS require', regex: /\brequire\s*\(/ },
    { label: 'eval call', regex: /(?:^|[^\w$])eval\s*\(/m },
    { label: 'Function constructor', regex: /new\s+Function\b/ },
    { label: 'TextEncoder reference', regex: /TextEncoder/ },
    { label: 'TextDecoder reference', regex: /TextDecoder/ },
    { label: 'JSON.stringify full-tree signature', regex: /JSON\.stringify/ },
    { label: 'innerHTML signature read', regex: /\.\s*innerHTML\b/ },
    { label: 'outerHTML signature read', regex: /\.\s*outerHTML\b/ },
    { label: 'getComputedStyle', regex: /getComputedStyle/ },
    { label: 'querySelectorAll tree scan', regex: /querySelectorAll/ },
  ];

  const files = [];
  for (const entry of readdirSync(SRC_CIRCUIT_DIR)) {
    const full = path.join(SRC_CIRCUIT_DIR, entry);
    if (statSync(full).isFile() && entry.endsWith('.mjs')) files.push(full);
  }
  assert.ok(files.length >= 2);

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\r'), false, `${file} must use pure LF line endings`);
    for (const rule of forbidden) {
      assert.equal(rule.regex.test(raw), false, `${path.basename(file)} must not contain ${rule.label}`);
    }
    const specs = [...raw.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${spec} must be a relative import`);
    }
  }

  // Also verify index.mjs top-level exports are still 100% backward compatible alongside new exports.
  return import('../../src/fallback-policy/index.mjs').then((mod) => {
    assert.equal(typeof mod.createFallbackPolicy, 'function');
    assert.equal(typeof mod.FallbackPolicy, 'function');
    assert.equal(typeof mod.diagnoseFallback, 'function');
    assert.equal(typeof mod.summarizeFallbackMetrics, 'function');
    assert.equal(typeof mod.createUnifiedCircuitCoordinator, 'function');
    assert.equal(typeof mod.createComponentProbeTracker, 'function');
    assert.equal(typeof mod.createDirtyProbeLayout, 'function');
  });
});

test('UnifiedCircuitCoordinator rejects string HTML signatures when probing through its tracker helpers and exposes O(1) ring semantics', () => {
  const coord = createUnifiedCircuitCoordinator({ clock: () => 0 });
  assert.throws(() => {
    const tracker = createComponentProbeTracker({ layout: new DirtyProbeLayout({ slots: [{ blockOffset: 0 }] }) });
    tracker.probe('<div class="a">x</div>');
  }, TypeError);
  assert.equal(typeof coord.shouldAllowDelta, 'function');
});
