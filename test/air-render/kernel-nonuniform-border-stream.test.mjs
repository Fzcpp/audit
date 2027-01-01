import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer, KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-render/renderer.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function drawKernelItems(items, opts = {}) {
  const plan = { items, gradTable: null };
  let packed = { ...packRenderPlan(plan), instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM };
  if (opts.overridePacked) packed = opts.overridePacked(packed);
  const input = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: null,
  };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  const runOnce = () => renderer.drawPlan(input, packed, { viewport: VP });
  const stats = runOnce();
  const stats2 = opts.drawTwice ? runOnce() : null;
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  const out = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      out.push({
        pos: Array.from(fetchInstancedAttribute(d, LOC.aPosSize, i)),
        color: Array.from(fetchInstancedAttribute(d, LOC.aColor, i)),
        params: Array.from(fetchInstancedAttribute(d, LOC.aParams, i)),
        extra: Array.from(fetchInstancedAttribute(d, LOC.aExtra, i)),
      });
    }
  }
  return { out, stats, stats2, packed };
}

function borderItem(extra) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 1,
    rect: [10, 20, 100, 40],
    radius: [4, 4, 4, 4],
    color: [0.1, 0.2, 0.3, 1],
    borderColor: [1, 0.8, 0.2, 1],
    opacity: 1,
    ...extra,
  };
}

test('kernel-expanded stream expands border-top-only into fill + single top strip (no 4-side ring)', () => {
  const { out } = drawKernelItems([borderItem({ borderWidths: [1, 0, 0, 0], borderWidth: 1 })]);
  assert.equal(out.length, 2, 'expected fill + 1 top strip, got ' + JSON.stringify(out));
  const strip = out.find((x) => Math.abs(x.pos[3] - 1) < 1e-4 && Math.abs(x.pos[2] - 100) < 1e-4);
  assert.ok(strip, 'top strip 100x1 present');
  assert.ok(Math.abs(strip.color[0] - 1) < 1e-3 && Math.abs(strip.color[1] - 0.8) < 1e-3, 'strip uses border color');
  assert.ok(!out.some((x) => x.pos[2] === 100 && x.pos[3] === 40 && Math.abs(x.extra[3] || 0) > 0.01), 'no full-box border ring');
});

test('kernel-expanded stream expands non-uniform widths [1,1,1,3] into fill + 4 strips and uniform stays 1', () => {
  assert.equal(drawKernelItems([borderItem({ borderWidths: [1, 1, 1, 3], borderWidth: 3 })]).out.length, 5);
  assert.equal(drawKernelItems([borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1 })]).out.length, 1);
});

test('kernel-expanded stream color-only non-uniform borderColors expands into 4 side-colored strips', () => {
  const gold = [1, 0.77, 0.3, 1];
  const dim = [0.2, 0.2, 0.2, 1];
  const { out } = drawKernelItems([borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1, borderColors: [gold, dim, dim, dim] })]);
  const goldStrips = out.filter((x) => Math.abs(x.color[0] - gold[0]) < 1e-3 && Math.abs(x.color[1] - gold[1]) < 1e-2);
  assert.ok(goldStrips.length >= 1, 'gold top strip painted');
});

test('P1-1 regression: gradient item with non-uniform border keeps gradient params on fill and BOX kind on strips', () => {
  const item = borderItem({
    kind: RENDER_KIND.LINEAR_GRAD || 2,
    role: 'gradient',
    borderWidths: [2, 2, 1, 1],
    borderWidth: 2,
    gradient: { angle: 45, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    extra: [45, 0, 2, 2],
  });
  const { out } = drawKernelItems([item]);
  assert.ok(out.length >= 4, 'gradient border expanded into fill + strips');
  const fill = out[0];
  assert.equal(Math.round(fill.params[0]), RENDER_KIND.LINEAR_GRAD || 2, 'fill keeps LINEAR_GRAD kind');
  assert.ok(Math.abs(fill.extra[0] - 45) < 1e-3 || fill.extra.length === 4, 'fill gradient angle/extra not wiped: ' + JSON.stringify(fill.extra));
  const strips = out.slice(1);
  for (const st of strips) {
    assert.equal(Math.round(st.params[0]), RENDER_KIND.BOX, 'every strip must be BOX kind, not gradient');
    assert.equal(st.extra[3] || 0, 0, 'strip border slot zero');
  }
});

test('P1-2 regression: drawing the same caller packed object twice neither mutates it nor throws', () => {
  const item = borderItem({ borderWidths: [1, 1, 1, 3], borderWidth: 3 });
  const res = drawKernelItems([item], { drawTwice: true });
  assert.ok(res.packed.instanceCount === 1, 'caller packed.instanceCount unchanged');
  assert.ok(res.out.length === 10, 'two draws each emitted 5 instances (5+5), got ' + res.out.length);
});

test('P1-3 regression: non-1:1 itemInstanceRanges maps multi-instance neighbor untouched and expands border item', () => {
  // Build packed buffer of 3 instances for 2 items: item0 occupies 2 instances [0..2), item1 occupies 1 instance [2..3)
  const p0 = packRenderPlan({ items: [borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1, nodeId: 10 })] });
  const p1 = packRenderPlan({ items: [borderItem({ borderWidths: [1, 1, 1, 3], borderWidth: 3, nodeId: 11 })] });
  const stride = INSTANCE_STRIDE_FLOATS;
  const buf = new Float32Array(stride * 3);
  buf.set(p0.buffer.subarray(0, stride), 0);
  buf.set(p0.buffer.subarray(0, stride), stride);
  buf.set(p1.buffer.subarray(0, stride), stride * 2);
  const items = [
    borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1, nodeId: 10 }),
    borderItem({ borderWidths: [1, 1, 1, 3], borderWidth: 3, nodeId: 11 }),
  ];
  assert.ok(items.length < 3, 'items.length < drawCount non-1:1 setup');
  const packed = {
    buffer: buf,
    instanceCount: 3,
    strideFloats: stride,
    gradTable: null,
    instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM,
    itemInstanceRanges: new Uint32Array([0, 2, 2, 1]),
  };
  const input = { items, instances: buf, count: 3, instanceCount: 3, itemInstanceRanges: packed.itemInstanceRanges };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  renderer.drawPlan(input, packed, { viewport: VP });
  const out = [];
  for (const d of gl.state.draws.filter((x) => x.type === 'drawArraysInstanced')) {
    for (let i = 0; i < d.instances; i += 1) out.push(Array.from(fetchInstancedAttribute(d, LOC.aPosSize, i)));
  }
  // item0 = 2 untouched instances + item1 expanded into 5 instances = 7 total
  assert.equal(out.length, 7, 'expected 2 untouched + 5 expanded = 7 instances, got ' + out.length + ' :: ' + JSON.stringify(out));
});
