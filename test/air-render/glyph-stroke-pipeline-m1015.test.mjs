/**
 * M1015: glyph -webkit-text-stroke must survive the renderer pipeline.
 *
 * Trace (code-verified on tower-base): batch.createInstanceFields packs a
 * GLYPH spec's textStroke into flags|GLYPH_STROKE, aExtra=[widthPx, sdfRadiusPx,0,0]
 * (CSS px, clamped) and aBorderColor=stroke color; shaders.mjs' stroke branch
 * reads exactly those slots. But renderer.drawPlan only canonicalizes a plan
 * item when planItemRequiresCanonicalization fires — and for text stroke the
 * only trigger was planItemHasTextShadow (expandGlyphTextShadowSpecs length>1),
 * which is identity for a hollow stroke-only glyph (fill alpha 0). So an M520
 * legacy plan {items, count} + verbatim packed buffer uploaded the packed
 * slots (flags 0, extra 0) and the stroke vanished; a visible fill+stroke
 * glyph only worked by accident via the length>1 stroke-pair expansion.
 */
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
import { RenderBatcher, normalizeTextStrokeSpec } from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';

const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const STROKE_BIT = INSTANCE_FLAGS.GLYPH_STROKE;
const AMBER = [1, 0.65, 0, 1];

// Mirrors M520 packRenderPlan output: one packed instance per item, verbatim
// slots (aParams kind/flags, aExtra) and no stroke expansion.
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
    rect: [10, 20, 40, 30],
    color: [0, 0, 0, 0],
    extra: [0, 0, 0, 0],
    flags: 0,
    textStroke: { width: 2, color: AMBER.slice() },
    uvRect: [0, 0, 0.5, 0.5],
    texOrAtlasPage: 0,
    ...overrides,
  };
}

function drawLegacyPlan(items) {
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
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  const draws = gl.state.draws.slice(before).filter((d) => d.type === 'drawArraysInstanced');
  return { stats, draws };
}

function inst(draw, attr, i) {
  const v = fetchInstancedAttribute(draw, LOC[attr], i);
  assert.ok(v, `fetch ${attr}[${i}]`);
  return v;
}

function assertStrokeInstance(draw, i, width, border, label) {
  const params = inst(draw, 'aParams', i);
  assert.equal(Math.round(params[0]), RENDER_KIND.GLYPH, `${label}: kind GLYPH`);
  assert.ok((Math.round(params[3]) & STROKE_BIT) !== 0, `${label}: GLYPH_STROKE bit set (flags=${params[3]})`);
  const extra = inst(draw, 'aExtra', i);
  assert.equal(extra[0], width, `${label}: aExtra.x = stroke width CSS px verbatim`);
  assert.equal(extra[1], 1.0, `${label}: aExtra.y = default sdf radius 1.0`);
  assert.equal(extra[2], 0, `${label}: aExtra.z`);
  assert.equal(extra[3], 0, `${label}: aExtra.w`);
  const bc = inst(draw, 'aBorderColor', i);
  for (let k = 0; k < 4; k += 1) {
    assert.ok(Math.abs(bc[k] - border[k]) < 1e-6, `${label}: aBorderColor[${k}]=${bc[k]} expected ${border[k]}`);
  }
}

test('M1015 hollow stroke-only glyph (transparent fill): legacy plan repacks to one GLYPH_STROKE instance', () => {
  const { stats, draws } = drawLegacyPlan([glyphPlanItem()]);
  assert.equal(stats.instanceCount, 1, 'hollow stroke stays a single instance');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 1);
  assertStrokeInstance(draws[0], 0, 2, AMBER, 'stroke-only');
  assert.deepEqual(inst(draws[0], 'aColor', 0), [0, 0, 0, 0], 'fill stays transparent (hollow)');
});

test('M1015 flat strokeWidth/strokeColor aliases and fields-nested textStroke also reach the GPU slots', () => {
  const flat = glyphPlanItem();
  delete flat.textStroke;
  flat.strokeWidth = '2.5px';
  flat.strokeColor = [0, 1, 0, 0.75];
  let out = drawLegacyPlan([flat]);
  assert.equal(out.stats.instanceCount, 1);
  assertStrokeInstance(out.draws[0], 0, 2.5, [0, 1, 0, 0.75], 'flat aliases (px string width)');

  const nested = glyphPlanItem({ fields: { textStroke: { width: 3, color: [0.25, 0.5, 1, 1] } } });
  delete nested.textStroke;
  out = drawLegacyPlan([nested]);
  assert.equal(out.stats.instanceCount, 1);
  assertStrokeInstance(out.draws[0], 0, 3, [0.25, 0.5, 1, 1], 'fields.textStroke');
});

test('M1015 fill+stroke glyph: hollow stroke copy paints beneath the real fill, both carry stroke slots', () => {
  const { stats, draws } = drawLegacyPlan([glyphPlanItem({ color: [1, 1, 1, 1] })]);
  assert.equal(stats.instanceCount, 2, 'visible fill splits into [hollow stroke, fill]');
  const totalDrawn = draws.reduce((n, d) => n + d.instances, 0);
  assert.equal(totalDrawn, 2);
  // Instance order is paint order across the draw segments.
  const seq = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      seq.push({ d, i, color: inst(d, 'aColor', i) });
    }
  }
  assertStrokeInstance(seq[0].d, seq[0].i, 2, AMBER, 'hollow copy');
  assert.deepEqual(seq[0].color, [0, 0, 0, 0], 'first instance is the hollow stroke copy (transparent fill)');
  assertStrokeInstance(seq[1].d, seq[1].i, 2, AMBER, 'fill instance');
  assert.deepEqual(seq[1].color, [1, 1, 1, 1], 'second instance is the real fill');
});

test('M1397/M1015 stroke+textShadow composition: single stroke pass; shadow copy carries no stroke', () => {
  const item = glyphPlanItem({
    textShadow: [{ x: 0, y: 2, blur: 0, color: [0, 0, 0, 0.5] }],
  });
  const { stats, draws } = drawLegacyPlan([item]);
  assert.equal(stats.instanceCount, 2, 'shadow copy + hollow stroke fill (no duplicate hollow stroke copy)');
  const totalDrawn = draws.reduce((n, d) => n + d.instances, 0);
  assert.equal(totalDrawn, 2);
  const seq = [];
  for (const d of draws) {
    for (let i = 0; i < d.instances; i += 1) {
      seq.push({ d, i, params: inst(d, 'aParams', i), color: inst(d, 'aColor', i) });
    }
  }
  assert.equal(Math.round(seq[0].params[3]) & STROKE_BIT, 0, 'shadow copy must not carry GLYPH_STROKE');
  assert.deepEqual(seq[0].color, [0, 0, 0, 0.5], 'shadow copy tinted by layer');
  assert.deepEqual(inst(seq[0].d, 'aPosSize', 0), [10, 22, 40, 30],
    'shadow copy keeps natural quad size, shifted by (0,2)');
  assertStrokeInstance(seq[1].d, seq[1].i, 2, AMBER, 'hollow stroke fill');
  assert.deepEqual(seq[1].color, [0, 0, 0, 0], 'hollow stroke fill stays transparent (band only)');
  let strokeInstances = 0;
  for (let i = 0; i < seq.length; i += 1) {
    if ((Math.round(seq[i].params[3]) & STROKE_BIT) !== 0) strokeInstances += 1;
  }
  assert.equal(strokeInstances, 1, 'exactly one GLYPH_STROKE instance per glyph (alpha composites once)');
});

test('M1015 unpaintable strokes never force a repack (direct path byte-identical)', () => {
  const cases = [
    ['zero width', glyphPlanItem({ textStroke: { width: 0, color: AMBER.slice() } })],
    ['alpha-0 stroke color', glyphPlanItem({ textStroke: { width: 2, color: [1, 0.65, 0, 0] } })],
    ['no stroke at all', (() => { const g = glyphPlanItem(); delete g.textStroke; return g; })()],
    ['BOX kind with textStroke', glyphPlanItem({ kind: RENDER_KIND.BOX })],
  ];
  for (const [label, item] of cases) {
    assert.equal(normalizeTextStrokeSpec(item), null, `${label}: normalizer agrees unpaintable`);
    const { stats, draws } = drawLegacyPlan([item]);
    assert.equal(stats.instanceCount, 1, `${label}: no expansion`);
    const params = inst(draws[0], 'aParams', 0);
    assert.equal(Math.round(params[3]) & STROKE_BIT, 0, `${label}: no GLYPH_STROKE bit uploaded`);
    assert.deepEqual(inst(draws[0], 'aExtra', 0), [0, 0, 0, 0], `${label}: packed aExtra verbatim`);
    assert.deepEqual(inst(draws[0], 'aBorderColor', 0), [0, 0, 0, 0], `${label}: packed aBorderColor verbatim`);
  }
});

test('M1015 RenderBatcher-packed plan still uploads identical stroke slots (regression guard)', () => {
  const batcher = new RenderBatcher();
  batcher.push(glyphPlanItem());
  const plan = batcher.build();
  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  const before = gl.state.draws.length;
  r.beginFrame();
  const stats = r.drawPlan(plan);
  r.endFrame();
  assert.equal(stats.instanceCount, 1);
  const draws = gl.state.draws.slice(before).filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assertStrokeInstance(draws[0], 0, 2, AMBER, 'batcher path');
});
