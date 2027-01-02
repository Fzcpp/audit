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
