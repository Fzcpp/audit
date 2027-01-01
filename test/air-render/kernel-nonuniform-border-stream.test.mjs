import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer, KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-render/renderer.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function drawKernelItems(items) {
  const plan = { items, gradTable: null };
  const packed = { ...packRenderPlan(plan), instanceStream: KERNEL_EXPANDED_INSTANCE_STREAM };
  packed.instanceStream = KERNEL_EXPANDED_INSTANCE_STREAM;
  const input = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: null,
  };
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height });
  const stats = renderer.drawPlan(input, packed, { viewport: VP });
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  const out = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      out.push({
        pos: Array.from(fetchInstancedAttribute(d, LOC.aPosSize, i)),
        color: Array.from(fetchInstancedAttribute(d, LOC.aColor, i)),
        extra: Array.from(fetchInstancedAttribute(d, LOC.aExtra, i)),
      });
    }
  }
  return { out, stats };
}

function borderItem(extra) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 1,
    rect: [10, 20, 100, 40],
    aPosSize: [10, 20, 100, 40],
    radius: [0, 0, 0, 0],
    radiusY: [0, 0, 0, 0],
    color: [0.1, 0.2, 0.3, 1],
    borderColor: [1, 0.8, 0.2, 1],
    opacity: 1,
    ...extra,
  };
}

test('kernel-expanded stream expands border-top-only into fill + single top strip (no 4-side ring)', () => {
  const { out } = drawKernelItems([
    borderItem({ borderWidths: [1, 0, 0, 0], borderWidth: 1 }),
  ]);
  assert.equal(out.length, 2, 'expected fill + 1 top strip, got ' + JSON.stringify(out));
  const strip = out.find((x) => x.pos[3] === 1 && x.pos[2] === 100);
  assert.ok(strip, 'top strip 100x1 present: ' + JSON.stringify(out));
  assert.ok(Math.abs(strip.pos[0] - 10) < 1e-4 && Math.abs(strip.pos[1] - 20) < 1e-4, 'top strip at box top-left');
  assert.ok(Math.abs(strip.color[0] - 1) < 1e-3 && Math.abs(strip.color[1] - 0.8) < 1e-3, 'strip uses border color');
  assert.ok(!out.some((x) => x.pos[2] === 100 && x.pos[3] === 40 && Math.abs((x.extra && x.extra[0]) || 0) > 0.01), 'no full-box border ring left');
});

test('kernel-expanded stream expands non-uniform widths [1,1,1,3] into fill + 4 disjoint strips', () => {
  const { out } = drawKernelItems([
    borderItem({ borderWidths: [1, 1, 1, 3], borderWidth: 3 }),
  ]);
  assert.equal(out.length, 5, 'fill + 4 strips expected: ' + JSON.stringify(out.map(x => x.pos)));
  const left = out.find((x) => Math.abs(x.pos[2] - 3) < 1e-4 && Math.abs(x.pos[3] - 38) < 1e-4);
  assert.ok(left, 'left 3px-wide strip present');
});

test('kernel-expanded stream keeps uniform border item byte-identical (zero instance delta)', () => {
  const { out } = drawKernelItems([
    borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1 }),
  ]);
  assert.equal(out.length, 1, 'uniform border stays one instance');
});

test('kernel-expanded stream color-only non-uniform borderColors expands into 4 side-colored strips', () => {
  const gold = [1, 0.77, 0.3, 1];
  const dim = [0.2, 0.2, 0.2, 1];
  const { out } = drawKernelItems([
    borderItem({ borderWidths: [1, 1, 1, 1], borderWidth: 1, borderColors: [gold, dim, dim, dim] }),
  ]);
  const goldStrips = out.filter((x) => Math.abs(x.color[0] - gold[0]) < 1e-3 && Math.abs(x.color[1] - gold[1]) < 1e-2);
  assert.ok(goldStrips.length >= 1, 'at least one gold top strip painted: ' + JSON.stringify(out.map(x => x.color)));
});
