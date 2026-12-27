import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

// Mirrors M520 packRenderPlan output: one packed instance per item, verbatim
// slots (aParams kind/flags, aExtra) and no shadow expansion.
function packItemsLike(items) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  items.forEach((item, i) => {
    writeInstance(buffer, i, {
      aPosSize: item.rect,
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: [0, 0, 0, 0],
      aColor: item.color || [1, 1, 1, 1],
      aParams: [item.kind, item.texOrAtlasPage || 0, -1, item.flags || 0],
      aExtra: item.extra || [0, 0, 0, 0],
      aBorderColor: [0, 0, 0, 0],
      aClipRect: [0, 0, -1, 0],
      aUVRect: item.uvRect || [0, 0, 1, 1],
    });
  });
  return {
    buffer,
    instanceCount: items.length,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: buffer.byteLength,
    floatLength: buffer.length,
  };
}

function glyphPlanItem(overrides = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    role: 'glyph',
    nodeId: 7,
    rect: [10, 20, 20, 24],
    color: [1, 1, 1, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    textShadow: [{ x: 3, y: 0, blur: 0, color: [1, 0, 0, 1] }],
    ...overrides,
  };
}

// M700 R2 (rev2 P2-2): drawPlan's legacy-plan repack path must expand a
// GLYPH item carrying textShadow into shadow copy + fill (2 instances),
// instead of packing the raw buffer and silently dropping the layers.
test('M700 R2 P2-2: drawPlan repack expands GLYPH plan item textShadow to 2 instances', () => {
  const item = glyphPlanItem();
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  const before = gl.state.draws.length;
  let stats;
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();

  assert.equal(stats.drawCalls, 1, 'shadow copy and fill merge into one draw');
  assert.equal(stats.instanceCount, 2, 'one GLYPH item with one shadow layer yields 2 instances');
  const draws = gl.state.draws.slice(before).filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 2, 'draw issues 2 instances');
  const shadowPos = fetchInstancedAttribute(draws[0], LOC.aPosSize, 0);
  const fillPos = fetchInstancedAttribute(draws[0], LOC.aPosSize, 1);
  assert.deepEqual(shadowPos, [13, 20, 20, 24], 'shadow copy shifted by layer offset');
  assert.deepEqual(fillPos, [10, 20, 20, 24], 'fill unshifted');
  const shadowColor = fetchInstancedAttribute(draws[0], LOC.aColor, 0);
  assert.deepEqual(shadowColor, [1, 0, 0, 1], 'shadow copy tinted by layer color');
});

test('M700 R2 P2-2: drawPlan without textShadow keeps one-to-one packing', () => {
  const item = glyphPlanItem({ textShadow: undefined });
  delete item.textShadow;
  const items = [item];
  const packed = packItemsLike(items);
  const plan = {
    items,
    count: items.length,
    instances: packed.buffer,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  assert.equal(stats.instanceCount, 1, 'no layers: no expansion, packed buffer drawn as-is');
  assert.equal(stats.drawCalls, 1);
});
