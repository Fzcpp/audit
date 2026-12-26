// M433: applyKernelDrawList optional third argument (groupedCounts).
// _syncPoolFromKernel emits drawItems component-major in drawPlan.components
// order and records per-component drawItem counts in an Int32Array, so
// applyKernelDrawList can skip the M291 Map/flatOrder grouping when the
// explicit counts are an array/typed array with one non-negative integer per
// component summing to drawItems.length. Invalid counts (wrong length, a
// negative entry, a sum mismatch, fractional/non-array values) fall back to
// the old grouping and keep rotated/interleaved and 2-arg calls byte-identical.
// Pure Node, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createEnginePlaceholderBundle } from '../../prototypes/mountir/mountir.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { OwnRustKernelMountController } from '../../prototypes/mountir/own-kernel-session.mjs';
import { V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const EXPECTED_DPR1_POOL = 'f2b575f57edf68661d51515dfdf2d85b5fc3d365831937a519f2f30260895046';
const EXPECTED_DPR1_BOX = '273d092ba50e0b566632a0d43582b6487226226346c5a27895d9a3b661f4fd88';
const DRAW_ITEM_KEYS = ['compKey', 'nodeId', 'node', 'kindLabel', 'kind', 'quadIndex', 'glyphIndex', 'active', 'localRect', 'rect', 'opacity', 'baseOpacity', 'kernelBox'];

const provider = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });

function fullInstances() {
  return [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

function sumOf(counts) {
  let sum = 0;
  for (let i = 0; i < counts.length; i += 1) sum += counts[i];
  return sum;
}

function expectedCountsFor(plan, items) {
  const counts = new Int32Array(plan.components.length);
  const indexByKey = new Map(plan.components.map((c, i) => [c.key, i]));
  for (const item of items) {
    const ci = indexByKey.get(item.compKey);
    assert.ok(ci !== undefined, `drawItem compKey '${item.compKey}' maps to a component`);
    counts[ci] += 1;
  }
  return counts;
}

// Same direct-controller setup as M420/M428 so the baseline hash constants
// are the exact DPR1 values pinned there.
async function setup() {
  const glyphMetrics = createFallbackGlyphMetrics();
  const ctrl = await OwnRustKernelMountController.create({
    kernelWasmBytes: readOwnKernelWasm(),
    bundle: createEnginePlaceholderBundle(),
    runtime: createRuntime(),
    drawPlan: null,
    glyphMetrics,
    viewport: { width: 390, height: 844, dpr: 1 },
    textProvider: provider,
  });
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
    metricsRev: 0,
    rootPx: 16,
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 16384 });
  ctrl.attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport: { width: 390, height: 844, dpr: 1 } });
  return { ctrl, bundle, runtime, drawPlan, glyphMetrics };
}

function spyFallback(drawPlan) {
  assert.equal(typeof drawPlan._groupKernelDrawItemsFallback, 'function', 'fallback grouping helper exists');
  const calls = [];
  const hadOwn = Object.prototype.hasOwnProperty.call(drawPlan, '_groupKernelDrawItemsFallback');
  const orig = drawPlan._groupKernelDrawItemsFallback;
  drawPlan._groupKernelDrawItemsFallback = function spyFallbackHelper(drawItems) {
    calls.push(drawItems);
    return orig.call(this, drawItems);
  };
  return {
    calls,
    restore: () => {
      if (hadOwn) drawPlan._groupKernelDrawItemsFallback = orig;
      else delete drawPlan._groupKernelDrawItemsFallback;
    },
  };
}

async function captureScene() {
  const ctx = await setup();
  const { drawPlan } = ctx;
  const calls = [];
  const origApply = drawPlan.applyKernelDrawList;
  drawPlan.applyKernelDrawList = function captureApply(items, options, groupedCounts) {
    calls.push({ items, options, groupedCounts });
    return origApply.call(this, items, options, groupedCounts);
  };
  try {
    ctx.mounted = ctx.ctrl.mount(fullInstances(), {});
  } finally {
    drawPlan.applyKernelDrawList = origApply;
  }
  assert.equal(calls.length, 1, 'cold mount applies one kernel draw list');
  return { ...ctx, items: calls[0].items, options: calls[0].options, groupedCounts: calls[0].groupedCounts };
}

function applyAndCheck(drawPlan, items, options, groupedCounts, label, expectFallback) {
  const fallback = spyFallback(drawPlan);
  try {
    drawPlan.applyKernelDrawList(items, options, groupedCounts);
    assert.equal(fallback.calls.length, expectFallback ? 1 : 0, `${label}: ${expectFallback ? 'fallback grouping' : 'explicit grouped path'}`);
  } finally {
    fallback.restore();
  }
  assert.equal(drawPlan.pool.slotCount, 333, `${label}: slot count`);
  assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, `${label}: pool bytes equal DPR1 baseline`);
  assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, `${label}: logical boxes equal DPR1 baseline`);
}

test('M433: _syncPoolFromKernel passes compItemCounts and the valid grouped path keeps DPR1 baseline bytes', async () => {
  const { ctrl, drawPlan, mounted } = await captureScene();
  try {
    assert.equal(mounted.length, 29);
    assert.equal(drawPlan.components.length, 29);
    assert.equal(drawPlan.pool.slotCount, 333);

    const calls = [];
    const origApply = drawPlan.applyKernelDrawList;
    const fallback = spyFallback(drawPlan);
    drawPlan.applyKernelDrawList = function captureApply(items, options, groupedCounts) {
      calls.push({ items, options, groupedCounts });
      return origApply.call(this, items, options, groupedCounts);
    };
    let resync;
    try {
      resync = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      drawPlan.applyKernelDrawList = origApply;
      fallback.restore();
    }
    assert.equal(resync.drawItemCount, 333);
    assert.equal(calls.length, 1, 'direct _syncPoolFromKernel applies one kernel draw list');
    const { items, groupedCounts } = calls[0];
    assert.equal(items.length, 333, 'drawItems length unchanged');
    for (const item of items) {
      assert.deepEqual(Object.keys(item), DRAW_ITEM_KEYS, `uniform drawItem shape for ${item.kindLabel}`);
    }
    assert.ok(groupedCounts instanceof Int32Array, 'third arg is the precomputed Int32Array compItemCounts');
    assert.equal(groupedCounts.length, drawPlan.components.length, 'one count per component');
    const expected = expectedCountsFor(drawPlan, items);
    assert.deepEqual(Array.from(groupedCounts), Array.from(expected), 'compItemCounts equals per-component drawItem counts');
    for (let ci = 0; ci < groupedCounts.length; ci += 1) {
      assert.ok(Number.isInteger(groupedCounts[ci]) && groupedCounts[ci] >= 0, `count ${ci} non-negative integer`);
    }
    assert.equal(sumOf(groupedCounts), items.length, 'counts sum equals drawItems length');
    assert.equal(fallback.calls.length, 0, 'valid grouped counts skip the fallback grouping');
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'cold + re-sync pool bytes equal DPR1 baseline');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'cold + re-sync logical boxes equal DPR1 baseline');

    // Valid plain arrays / typed arrays with integer entries are accepted too,
    // and applyKernelDrawList never mutates the supplied counts.
    const countsSnapshot = Array.from(groupedCounts);
    applyAndCheck(drawPlan, items, { fullUpload: true }, groupedCounts, 'valid Int32Array', false);
    assert.deepEqual(Array.from(groupedCounts), countsSnapshot, 'caller Int32Array is not mutated');
    const plainArray = Array.from(groupedCounts);
    applyAndCheck(drawPlan, items, { fullUpload: true }, plainArray, 'valid plain array', false);
    assert.deepEqual(plainArray, countsSnapshot, 'caller plain array is not mutated');
    applyAndCheck(drawPlan, items, { fullUpload: true }, Float64Array.from(groupedCounts), 'valid integer Float64Array', false);
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M433: length mismatch, negative or sum-mismatched groupedCounts fall back to old grouping with identical hashes', async () => {
  const { ctrl, drawPlan, items, groupedCounts } = await captureScene();
  try {
    const n = drawPlan.components.length;
    const base = Array.from(groupedCounts);
    assert.equal(n, 29);
    assert.equal(sumOf(base), items.length);

    // Length +1 with a zero tail: length mismatches while entries/sum stay valid.
    const tooLong = new Int32Array(n + 1);
    tooLong.set(groupedCounts);
    tooLong[n] = 0;
    assert.equal(sumOf(tooLong), items.length);
    // Length -1 with the dropped count folded into the new last entry: sum preserved.
    const tooShort = Int32Array.from(groupedCounts.slice(0, n - 1));
    tooShort[n - 2] += base[n - 1];
    assert.equal(sumOf(tooShort), items.length);
    // One negative count compensated elsewhere: length and sum stay valid.
    const posA = base.findIndex((c) => c > 0);
    const posB = base.findIndex((c, i) => i !== posA);
    assert.ok(posA >= 0 && posB >= 0, 'fixture: at least two components');
    const negative = Int32Array.from(groupedCounts);
    negative[posA] = -1;
    negative[posB] += base[posA] + 1;
    assert.equal(sumOf(negative), items.length);
    assert.ok(Array.from(negative).some((c) => c < 0), 'fixture: negative entry present');
    // Sum mismatch in both directions with valid length and non-negative entries.
    const sumHigh = Int32Array.from(groupedCounts);
    sumHigh[0] += 1;
    const lastPos = base.length - 1 - [...base].reverse().findIndex((c) => c > 0);
    const sumLow = Int32Array.from(groupedCounts);
    sumLow[lastPos] -= 1;
    assert.equal(sumOf(sumHigh), items.length + 1);
    assert.equal(sumOf(sumLow), items.length - 1);
    // Fractional typed-array entry, sum preserved: only the integer check fails.
    const posC = base.findIndex((c, i) => i !== posA && c > 0);
    assert.ok(posC >= 0, 'fixture: another non-zero component');
    const fractional = Float64Array.from(groupedCounts);
    fractional[posA] = base[posA] + 0.5;
    fractional[posC] = base[posC] - 0.5;
    assert.equal(sumOf(fractional), items.length);
    // Array-like object and string are not arrays/typed arrays.
    const arrayLike = { length: n };
    for (let i = 0; i < n; i += 1) arrayLike[i] = base[i];
    assert.equal(sumOf(arrayLike), items.length);

    const cases = [
      ['length +1', tooLong],
      ['length -1', tooShort],
      ['negative entry', negative],
      ['sum +1', sumHigh],
      ['sum -1', sumLow],
      ['fractional entry', fractional],
      ['array-like object', arrayLike],
      ['string', base.join(',')],
      ['null', null],
      ['undefined', undefined],
      ['plain object', { counts: base }],
    ];
    for (const [label, counts] of cases) {
      applyAndCheck(drawPlan, items, { fullUpload: true }, counts, label, true);
    }
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M433: direct 2-arg calls and rotated/interleaved inputs keep the old grouping bytes', async () => {
  const { ctrl, drawPlan, items, groupedCounts } = await captureScene();
  try {
    // Direct 2-arg call (and explicit null) still routes through the old path.
    applyAndCheck(drawPlan, items, { fullUpload: true }, undefined, '2-arg call', true);
    applyAndCheck(drawPlan, items, { fullUpload: true }, null, 'explicit null', true);

    // Rotated component blocks.
    const firstKey = items[0].compKey;
    const rotated = [...items.filter((it) => it.compKey !== firstKey), ...items.filter((it) => it.compKey === firstKey)];
    assert.notEqual(rotated[0].compKey, firstKey, 'rotation reorders components');
    assert.equal(rotated.length, items.length);
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'baseline before rotated apply');
    applyAndCheck(drawPlan, rotated, { fullUpload: true }, undefined, 'rotated 2-arg', true);
    // Invalid counts must fall back even when the third argument is present.
    applyAndCheck(drawPlan, rotated, { fullUpload: true }, groupedCounts.slice(0, -1), 'rotated wrong-length counts', true);

    // Round-robin interleave preserving each component's relative item order.
    const buckets = new Map();
    for (const it of items) {
      if (!buckets.has(it.compKey)) buckets.set(it.compKey, []);
      buckets.get(it.compKey).push(it);
    }
    const lists = [...buckets.values()];
    const interleaved = [];
    for (let round = 0; ; round += 1) {
      let added = false;
      for (const list of lists) {
        if (round < list.length) { interleaved.push(list[round]); added = true; }
      }
      if (!added) break;
    }
    assert.equal(interleaved.length, items.length);
    assert.notEqual(interleaved[1].compKey, items[1].compKey, 'interleave mixes components');
    applyAndCheck(drawPlan, interleaved, { fullUpload: true }, undefined, 'interleaved 2-arg', true);
    applyAndCheck(drawPlan, interleaved, { fullUpload: true }, null, 'interleaved null counts', true);

    // Valid grouped counts on the original grouped items still reproduce the
    // same bytes after all fallback applies.
    applyAndCheck(drawPlan, items, { fullUpload: true }, groupedCounts, 'grouped after fallbacks', false);
  } finally {
    try { ctrl.dispose(); } catch {}
  }

  // Fresh controller/plan mounts through the grouped path stay byte-identical.
  for (let i = 0; i < 2; i += 1) {
    const fresh = await setup();
    try {
      fresh.ctrl.mount(fullInstances(), {});
      assert.equal(poolHash(fresh.drawPlan), EXPECTED_DPR1_POOL, `fresh grouped mount ${i} pool bytes`);
      assert.equal(boxHash(fresh.drawPlan), EXPECTED_DPR1_BOX, `fresh grouped mount ${i} boxes`);
    } finally {
      try { fresh.ctrl.dispose(); } catch {}
    }
  }
});

test('M433: zero-count components keep empty slots and pack identically in both grouping paths', async () => {
  const { ctrl, drawPlan, items, groupedCounts } = await captureScene();
  try {
    const zeroPositions = [0, 1, drawPlan.components.length - 1];
    for (const zi of zeroPositions) {
      const dropKey = drawPlan.components[zi].key;
      const subset = items.filter((it) => it.compKey !== dropKey);
      const countsWithZero = Int32Array.from(groupedCounts);
      const dropped = countsWithZero[zi];
      assert.ok(dropped > 0, `fixture: component ${zi} (${dropKey}) has items to drop`);
      countsWithZero[zi] = 0;
      assert.equal(countsWithZero.length, drawPlan.components.length, `zero@${zi}: counts length`);
      assert.equal(sumOf(countsWithZero), subset.length, `zero@${zi}: counts sum equals subset length`);
      assert.equal(countsWithZero.includes(-1), false);

      const spyGrouped = spyFallback(drawPlan);
      try {
        drawPlan.applyKernelDrawList(subset, { fullUpload: true }, countsWithZero);
        assert.equal(spyGrouped.calls.length, 0, `zero@${zi}: explicit grouped path`);
      } finally {
        spyGrouped.restore();
      }
      assert.equal(drawPlan.components[zi].poolSlots.length, 0, `zero@${zi}: component keeps empty slots`);
      assert.equal(drawPlan.pool.slotCount, subset.length, `zero@${zi}: slotCount equals kept items`);
      const groupedPool = poolHash(drawPlan);
      const groupedBox = boxHash(drawPlan);

      const spyFallbackArm = spyFallback(drawPlan);
      try {
        drawPlan.applyKernelDrawList(subset, { fullUpload: true });
        assert.equal(spyFallbackArm.calls.length, 1, `zero@${zi}: 2-arg fallback path`);
      } finally {
        spyFallbackArm.restore();
      }
      assert.equal(poolHash(drawPlan), groupedPool, `zero@${zi}: fallback pool bytes equal grouped`);
      assert.equal(boxHash(drawPlan), groupedBox, `zero@${zi}: fallback boxes equal grouped`);
    }
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});

test('M433: _syncPoolFromKernel records 0 for components skipped by continue', async () => {
  const { ctrl, drawPlan } = await captureScene();
  try {
    // Mount a component that is absent from the kernel tree's compMeta: the
    // sync loop continues over it before appending any drawItem.
    const ghostMounted = drawPlan.mount([{ template: 'handCard', key: 'ghost' }], { deferPoolPacking: true });
    assert.equal(ghostMounted.length, 1);
    assert.equal(drawPlan.components.length, 30);
    const ghostIndex = drawPlan.components.findIndex((c) => c.key === 'ghost');
    assert.equal(ghostIndex, 29);
    assert.equal(ctrl.tree.compMeta.has('ghost'), false, 'fixture: ghost component has no kernel compMeta');

    const calls = [];
    const origApply = drawPlan.applyKernelDrawList;
    const fallback = spyFallback(drawPlan);
    drawPlan.applyKernelDrawList = function captureApply(items, options, groupedCounts) {
      calls.push({ items, options, groupedCounts });
      return origApply.call(this, items, options, groupedCounts);
    };
    let resync;
    try {
      resync = ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      drawPlan.applyKernelDrawList = origApply;
      fallback.restore();
    }
    assert.equal(resync.drawItemCount, 333);
    assert.equal(calls.length, 1);
    const { items, groupedCounts } = calls[0];
    assert.equal(groupedCounts.length, 30);
    assert.equal(groupedCounts[ghostIndex], 0, 'continue component records a 0 count');
    assert.equal(sumOf(groupedCounts), items.length, 'counts sum equals drawItems length');
    const expected = expectedCountsFor(drawPlan, items);
    assert.deepEqual(Array.from(groupedCounts), Array.from(expected), 'all non-skipped component counts exact');
    assert.equal(fallback.calls.length, 0, 'zero-count valid counts still use the explicit grouped path');
    assert.equal(drawPlan.pool.slotCount, 333);
    assert.equal(poolHash(drawPlan), EXPECTED_DPR1_POOL, 'pool bytes equal DPR1 baseline with skipped component');
    assert.equal(boxHash(drawPlan), EXPECTED_DPR1_BOX, 'logical boxes equal DPR1 baseline with skipped component');
  } finally {
    try { ctrl.dispose(); } catch {}
  }
});
