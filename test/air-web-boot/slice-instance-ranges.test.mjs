import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-web-boot/scene-pass-graph.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { expandShadowSpecs } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const BASE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASE_SHA}:src/air-web-boot/scene-pass-graph.mjs`], {
    cwd: ROOT_DIR, encoding: 'utf8',
  });
  const instanceUrl = new URL('../../src/air-contracts/instance-layout.mjs', import.meta.url).href;
  const nodesUrl = new URL('../../src/air-vnode/nodes.mjs', import.meta.url).href;
  const rewritten = source
    .replaceAll("'../air-contracts/instance-layout.mjs'", `'${instanceUrl}'`)
    .replaceAll("'../air-vnode/nodes.mjs'", `'${nodesUrl}'`);
  const dir = mkdtempSync(join(tmpdir(), 'slice-instance-ranges-base-'));
  const file = join(dir, 'scene-pass-graph-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const baselineMod = await loadBaselineModule();
const STRIDE = INSTANCE_STRIDE_FLOATS;

function expandItemsToStream(items) {
  const rows = [];
  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    const ex = expandShadowSpecs(items[i]);
    rows.push([total, ex.length]);
    total += ex.length;
  }
  const buffer = new Float32Array(total * STRIDE);
  let cursor = 0;
  const meta = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const ex = expandShadowSpecs(item);
    for (let k = 0; k < ex.length; k += 1) {
      const base = packRenderPlan({ items: [ex[k]] }).buffer;
      for (let f = 0; f < STRIDE; f += 1) buffer[cursor * STRIDE + f] = base[f] + k * 0.001 + i * 0.25;
      meta.push(item);
      cursor += 1;
    }
  }
  return { buffer, meta, ranges: new Uint32Array(rows.flat()), instanceCount: total };
}

function makeExpandedInputs(items, withRanges) {
  const packedBase = packRenderPlan({ items });
  const stream = expandItemsToStream(items);
  const packed = {
    ...packedBase,
    buffer: stream.buffer,
    instanceCount: stream.instanceCount,
    floatLength: stream.buffer.length,
    byteLength: stream.buffer.length * 4,
  };
  const plan = {
    items,
    itemCount: items.length,
    instances: stream.buffer,
    count: stream.instanceCount,
    instanceCount: stream.instanceCount,
    strideFloats: STRIDE,
    meta: stream.meta,
    boxes: items.map((it, idx) => ({ itemIndex: idx, tag: `b${idx}` })),
    textRuns: items.map((it, idx) => ({ instanceIndex: idx, tag: `t${idx}` })),
    texturePages: [0, 2, 4],
  };
  if (withRanges) {
    packed.instanceStream = 'kernel-expanded';
    packed.itemInstanceRanges = stream.ranges;
    packed.itemInstanceRangeCount = items.length;
    plan.itemInstanceRanges = stream.ranges;
    plan.itemInstanceRangeCount = items.length;
  }
  return { plan, packed, stream };
}

function concatFloat32(a, b) {
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function makeNonUniformItems() {
  const items = [];
  for (let i = 0; i < 8; i += 1) {
    const item = {
      nodeId: 100 + i,
      kind: 'box',
      role: 'box',
      texOrAtlasPage: i % 3,
      rect: [10 + i * 20, 20 + i * 5, 40, 30],
      color: [0.2 + i * 0.05, 0.4, 0.6, 1],
    };
    if (i % 4 === 1) {
      item.borderWidths = [4, 0, 3, 2];
    } else if (i % 4 === 2) {
      item.boxShadow = [
        { x: 2, y: 2, blur: 0, spread: 0, color: [0, 0, 0, 0.5] },
        { x: 4, y: 4, blur: 0, spread: 0, color: [0, 0, 0, 0.3] },
        { x: 6, y: 6, blur: 0, spread: 0, color: [0, 0, 0, 0.2] },
        { x: 8, y: 8, blur: 0, spread: 0, color: [0, 0, 0, 0.15] },
      ];
    } else if (i % 4 === 3) {
      item.borderWidths = [3, 5, 2, 4];
    }
    items.push(item);
  }
  return items;
}

test('slice-instance-ranges: non-uniform expanded stream slices losslessly with and without ranges', () => {
  const items = makeNonUniformItems();
  const perItemCounts = items.map((it) => expandShadowSpecs(it).length);
  assert.ok(perItemCounts.includes(1) && perItemCounts.includes(5) && perItemCounts.includes(4),
    `expected 1/4/5 expansions, got ${perItemCounts}`);

  for (const withRanges of [true, false]) {
    const { plan, packed, stream } = makeExpandedInputs(items, withRanges);
    const expectedBuffer = withRanges ? stream.buffer : packRenderPlan({ items }).buffer;
    assert.ok(stream.instanceCount > items.length);
    assert.ok(baselineMod.sliceDrawPlanView(plan, packed, 0, 3).plan.instances.length < stream.instanceCount * STRIDE / 3 + STRIDE * 10,
      'baseline item-index slice is the buggy reference');
    for (let k = 0; k <= items.length; k += 1) {
      const pre = currentMod.sliceDrawPlanView(plan, packed, 0, k);
      const post = currentMod.sliceDrawPlanView(plan, packed, k, items.length);
      assert.deepStrictEqual([...pre.plan.items, ...post.plan.items], items);
      assert.equal(pre.plan.items.length, k);
      assert.equal(post.plan.items.length, items.length - k);
      const joined = concatFloat32(pre.plan.instances, post.plan.instances);
      assert.equal(joined.length, expectedBuffer.length, `float length at k=${k} ranges=${withRanges}`);
      assert.deepStrictEqual(Array.from(joined), Array.from(expectedBuffer), `floats at k=${k} ranges=${withRanges}`);
      const joinedPacked = concatFloat32(pre.packed.buffer, post.packed.buffer);
      assert.deepStrictEqual(Array.from(joinedPacked), Array.from(expectedBuffer));
      assert.equal(pre.plan.count, pre.plan.instances.length / STRIDE);
      assert.equal(pre.plan.instanceCount, pre.plan.count);
      assert.equal(pre.packed.instanceCount, pre.plan.instanceCount);
      assert.equal(pre.plan.itemCount, k);
      assert.equal(post.plan.itemCount, items.length - k);
      assert.equal(pre.plan.meta.length, pre.plan.count);
      assert.equal(post.plan.meta.length, post.plan.count);
      if (withRanges) {
        for (const v of [pre.plan, post.plan]) {
          assert.equal(v.itemInstanceRanges.length, v.itemCount * 2);
          if (v.itemCount > 0) assert.equal(v.itemInstanceRanges[0], 0);
          assert.equal(v.itemInstanceRangeCount, v.itemCount);
        }
        let runningStart = 0;
        for (let r = 0; r < k; r += 1) {
          assert.equal(pre.plan.itemInstanceRanges[r * 2], runningStart);
          assert.equal(pre.plan.itemInstanceRanges[r * 2 + 1], perItemCounts[r]);
          runningStart += perItemCounts[r];
        }
      }
      assert.deepStrictEqual(pre.plan.boxes.map((b) => b.itemIndex), items.slice(0, k).map((_, i) => i));
    }
    const full = currentMod.sliceDrawPlanView(plan, packed, 0, items.length);
    assert.deepStrictEqual(Array.from(full.plan.instances), Array.from(expectedBuffer));
    const empty = currentMod.sliceDrawPlanView(plan, packed, 3, 3);
    assert.equal(empty.plan.items.length, 0);
    assert.equal(empty.plan.count, 0);
    assert.equal(empty.plan.instances.length, 0);
  }
});

test('slice-instance-ranges: unexpanded 1:1 views match fixed-sha baseline field-for-field', () => {
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  for (const fn of Object.keys(currentMod)) {
    if (typeof currentMod[fn] === 'function') assert.equal(currentMod[fn].length, baselineMod[fn].length);
  }
  const items = [0, 1, 2, 3, 4, 5].map((i) => ({
    nodeId: 10 + i, kind: 'box', rect: [i * 10, 0, 8, 8], color: [1, 0.5, 0.25, 1], texOrAtlasPage: i % 2,
  }));
  const packed = packRenderPlan({ items });
  const plan = {
    ...packed, items, itemCount: items.length, instances: packed.buffer,
    count: items.length, instanceCount: items.length, meta: items,
    boxes: items.map((_, i) => ({ itemIndex: i })),
    textRuns: items.map((_, i) => ({ instanceIndex: i })),
  };
  for (const [s, e] of [[0, 6], [1, 5], [2, 2], [0, 0], [6, 6]]) {
    const got = currentMod.sliceDrawPlanView(plan, packed, s, e);
    const base = baselineMod.sliceDrawPlanView(plan, packed, s, e);
    assert.deepStrictEqual(got, base);
    assert.equal(currentMod.bufferedInstanceCount(plan), baselineMod.bufferedInstanceCount(plan));
  }
});

test('slice-instance-ranges: bufferedInstanceCount preserves boot item-viewEnd semantics and instance ranges', () => {
  const items = makeNonUniformItems();
  const { plan, packed } = makeExpandedInputs(items, true);
  assert.equal(currentMod.bufferedInstanceCount(plan), packed.instanceCount);

  const cumulative = { items, instances: packed.buffer.subarray(0, 5 * STRIDE), count: 5 };
  assert.equal(currentMod.bufferedInstanceCount(cumulative), 5);

  const noRanges = makeExpandedInputs(items, false).plan;
  const bCount = currentMod.bufferedInstanceCount(noRanges);
  assert.ok(bCount >= 1 && bCount <= items.length);
  const viewEnd = Math.max(0, Math.min(bCount, items.length));
  const pre = currentMod.sliceDrawPlanView(noRanges, packed, 0, Math.min(3, viewEnd));
  const post = currentMod.sliceDrawPlanView(noRanges, packed, Math.min(3, viewEnd), viewEnd);
  assert.equal(pre.plan.items.length + post.plan.items.length, viewEnd);
});

test('slice-instance-ranges: mutation negative controls fail exact-stream invariants', () => {
  const items = makeNonUniformItems();
  const { plan, packed, stream } = makeExpandedInputs(items, true);
  const k = 3;
  const basePre = baselineMod.sliceDrawPlanView(plan, packed, 0, k);
  const basePost = baselineMod.sliceDrawPlanView(plan, packed, k, items.length);
  const baselineJoined = concatFloat32(basePre.plan.instances, basePost.plan.instances);
  assert.notDeepStrictEqual(Array.from(baselineJoined), Array.from(stream.buffer),
    'baseline BUG X drops/misplaces expanded instances under item-index slicing');

  const fixedPre = currentMod.sliceDrawPlanView(plan, packed, 0, k);
  const fixedPost = currentMod.sliceDrawPlanView(plan, packed, k, items.length);
  const mutated = concatFloat32(fixedPre.plan.instances, fixedPost.plan.instances);
  mutated[0] += 1;
  assert.notDeepStrictEqual(Array.from(mutated), Array.from(stream.buffer));

  const wrongRanges = new Uint32Array(stream.ranges);
  wrongRanges[2] = 999;
  const corruptPlan = { ...plan, itemInstanceRanges: wrongRanges };
  const corruptPre = currentMod.sliceDrawPlanView(corruptPlan, packed, 0, k);
  const corruptPost = currentMod.sliceDrawPlanView(corruptPlan, packed, k, items.length);
  assert.deepStrictEqual([...corruptPre.plan.items, ...corruptPost.plan.items], items);
  assert.equal(corruptPre.plan.count, corruptPre.plan.items.length);
  assert.equal(corruptPost.plan.count, corruptPost.plan.items.length);
  assert.equal(corruptPre.plan.instances.length, corruptPre.plan.count * STRIDE);
  assert.equal(corruptPost.plan.instances.length, corruptPost.plan.count * STRIDE);
});

function makeReviewerItemAlignedFixture(metaMode) {
  const items = [0, 1, 2, 3, 4, 5].map((i) => ({
    id: i, nodeId: 500 + i, kind: 'box', rect: [i * 10, 0, 8, 8], color: [1, 0.5, 0.25, 1], textureKey: `tex-${i}`,
  }));
  const counts = [4, 1, 1, 1, 1, 1];
  const ranges = [];
  let total = 0;
  for (const c of counts) {
    ranges.push(total, c);
    total += c;
  }
  const buffer = new Float32Array(total * STRIDE);
  for (let i = 0; i < total; i += 1) {
    for (let f = 0; f < STRIDE; f += 1) buffer[i * STRIDE + f] = i * 100 + f + 1;
  }
  const packed = {
    buffer, instanceCount: total, strideFloats: STRIDE,
    floatLength: buffer.length, byteLength: buffer.length * 4,
    instanceStream: 'kernel-expanded',
    itemInstanceRanges: new Uint32Array(ranges),
    itemInstanceRangeCount: items.length,
  };
  const meta = metaMode === 'item' ? items : (() => {
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      for (let k = 0; k < counts[i]; k += 1) out.push(items[i]);
    }
    return out;
  })();
  const plan = {
    ...packed,
    items, itemCount: items.length, instances: buffer, count: total, instanceCount: total,
    meta,
  };
  return { items, counts, buffer, packed, plan };
}

function assertSliceMetaOwners(view, items, counts, start, end) {
  const expected = [];
  for (let i = start; i < end; i += 1) {
    for (let k = 0; k < counts[i]; k += 1) expected.push(items[i]);
  }
  assert.equal(view.plan.meta.length, view.plan.count);
  assert.equal(view.plan.meta.length, view.plan.instances.length / STRIDE);
  assert.equal(view.packed.meta.length, view.plan.meta.length);
  assert.equal(view.plan.meta.length, expected.length);
  for (let m = 0; m < expected.length; m += 1) {
    assert.equal(view.plan.meta[m], expected[m], `meta[${m}] owner mismatch for [${start},${end})`);
  }
}

test('slice-instance-ranges: production item-aligned meta (meta=items, counts [4,1,1,1,1,1]) aligns by instance', () => {
  const { items, counts, buffer, packed, plan } = makeReviewerItemAlignedFixture('item');
  assert.equal(plan.meta, items);
  assert.equal(plan.meta.length, 6);
  assert.equal(plan.instanceCount, 9);

  const r13 = currentMod.sliceDrawPlanView(plan, packed, 1, 3);
  assert.deepStrictEqual(r13.plan.meta, [items[1], items[2]]);
  assert.equal(r13.plan.meta.length, r13.plan.instanceCount);
  const r24 = currentMod.sliceDrawPlanView(plan, packed, 2, 4);
  assert.deepStrictEqual(r24.plan.meta, [items[2], items[3]]);
  assert.equal(r24.plan.meta.length, r24.plan.instanceCount);
  const r25 = currentMod.sliceDrawPlanView(plan, packed, 2, 5);
  assert.deepStrictEqual(r25.plan.meta, [items[2], items[3], items[4]]);
  assert.equal(r25.plan.meta.length, r25.plan.instanceCount);
  const r03 = currentMod.sliceDrawPlanView(plan, packed, 0, 3);
  assert.deepStrictEqual(r03.plan.meta, [items[0], items[0], items[0], items[0], items[1], items[2]]);
  assert.equal(r03.plan.meta.length, r03.plan.instanceCount);
  const r06 = currentMod.sliceDrawPlanView(plan, packed, 0, 6);
  assert.deepStrictEqual(r06.plan.meta, [
    items[0], items[0], items[0], items[0], items[1], items[2], items[3], items[4], items[5],
  ]);

  for (let s = 0; s <= items.length; s += 1) {
    for (let e = s; e <= items.length; e += 1) {
      const view = currentMod.sliceDrawPlanView(plan, packed, s, e);
      assert.deepStrictEqual([...view.plan.items], items.slice(s, e));
      assertSliceMetaOwners(view, items, counts, s, e);
    }
  }
});

test('slice-instance-ranges: >=100 random ranges fuzz across item-aligned and instance-aligned meta fixtures', () => {
  let seed = 0x5eed1087;
  const nextRand = () => {
    seed = (seed + 0x6D2B79F5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const itemFixture = makeReviewerItemAlignedFixture('item');
  const instFixture = makeReviewerItemAlignedFixture('instance');
  let checked = 0;
  for (let n = 0; n < 160; n += 1) {
    const a = Math.floor(nextRand() * 7);
    const b = Math.floor(nextRand() * 7);
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    for (const fx of [itemFixture, instFixture]) {
      const view = currentMod.sliceDrawPlanView(fx.plan, fx.packed, start, end);
      assert.deepStrictEqual(view.plan.items, fx.items.slice(start, end));
      assertSliceMetaOwners(view, fx.items, fx.counts, start, end);
      const full = currentMod.sliceDrawPlanView(fx.plan, fx.packed, 0, fx.items.length);
      const prefix = currentMod.sliceDrawPlanView(fx.plan, fx.packed, 0, start);
      const suffix = currentMod.sliceDrawPlanView(fx.plan, fx.packed, end, fx.items.length);
      assert.deepStrictEqual(
        Array.from(concatFloat32(concatFloat32(prefix.plan.instances, view.plan.instances), suffix.plan.instances)),
        Array.from(full.plan.instances),
      );
      assert.deepStrictEqual(Array.from(full.plan.instances), Array.from(fx.buffer));
      checked += 1;
    }
  }
  assert.ok(checked >= 200);
});

test('slice-instance-ranges: mutation negative catches instance-offset slice of item-aligned meta', () => {
  const { items, counts, packed, plan } = makeReviewerItemAlignedFixture('item');
  const start = 1;
  const end = 3;
  const view = currentMod.sliceDrawPlanView(plan, packed, start, end);
  assertSliceMetaOwners(view, items, counts, start, end);

  const buggyMeta = plan.meta.slice(Number(plan.itemInstanceRanges[start * 2]), Number(plan.itemInstanceRanges[start * 2]) + (end - start));
  assert.throws(() => {
    assert.equal(buggyMeta.length, view.plan.instanceCount);
    assert.deepStrictEqual(buggyMeta, view.plan.meta);
  }, 'mutant slicing item-aligned meta by instance offset must be caught');

  const expandedView = currentMod.sliceDrawPlanView(plan, packed, 0, 3);
  const dropMetaMutant = expandedView.plan.meta.slice(0, expandedView.plan.itemCount);
  assert.throws(() => {
    assert.equal(dropMetaMutant.length, expandedView.plan.instances.length / STRIDE);
  }, 'mutant item-count meta on expanded slice must fail instance-length invariant');
});
