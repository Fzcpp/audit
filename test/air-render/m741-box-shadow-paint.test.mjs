import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  createInstanceFields,
  expandBoxShadowSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeBoxShadowLayers,
  writeInstanceWithBoxShadow,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueCoreProvider = getValueCoreAdapterProvider();
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

// Mirrors the resolver output shape (air-style/values.mjs parseShadowList):
// layers carry offsetX/offsetY (not x/y), spread, color {r,g,b,a}, inset.
const RESOLVER_LAYER = {
  offsetX: 0, offsetY: 6, blur: 12, spread: 4,
  color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false,
};

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

test('M741 normalizeBoxShadowLayers: resolver/plan/tuple shapes, drops, hostile input', () => {
  assert.deepEqual(normalizeBoxShadowLayers(null), []);
  assert.deepEqual(normalizeBoxShadowLayers(undefined), []);
  assert.deepEqual(normalizeBoxShadowLayers('0 6px 12px rgba(0,0,0,.5)'), [], 'strings are not layer lists here');
  assert.deepEqual(
    normalizeBoxShadowLayers([RESOLVER_LAYER]),
    [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5], inset: false }],
    'resolver offsetX/offsetY + {r,g,b,a} color shape',
  );
  assert.deepEqual(
    normalizeBoxShadowLayers([{ x: 1, y: 2, blur: -3, spread: 0, color: [1, 0, 0, 1], inset: true }]),
    [{ x: 1, y: 2, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: true }],
    'plan x/y shape, negative blur clamped, inset kept',
  );
  assert.deepEqual(
    normalizeBoxShadowLayers({ x: 1, y: 2, blur: 3, spread: 4, color: 'rgb(0 0 0 / 0.25)' }),
    [{ x: 1, y: 2, blur: 3, spread: 4, color: [0, 0, 0, 0.25], inset: false }],
    'single object form',
  );
  assert.deepEqual(
    normalizeBoxShadowLayers([[1, 2, 3, 4, [0, 0, 0, 1]]]),
    [{ x: 1, y: 2, blur: 3, spread: 4, color: [0, 0, 0, 1], inset: false }],
    'tuple form',
  );
  // Fully transparent layer drops; missing color defaults opaque black.
  assert.deepEqual(normalizeBoxShadowLayers([{ x: 1, y: 1, blur: 0, color: [1, 0, 0, 0] }]), []);
  assert.deepEqual(
    normalizeBoxShadowLayers([{ x: 1, y: 1, blur: 0 }]),
    [{ x: 1, y: 1, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
  );
  // Non-finite geometry drops the layer, keeps the rest.
  assert.equal(normalizeBoxShadowLayers([
    { x: NaN, y: 1, blur: 0, color: [1, 0, 0, 1] },
    { x: 5, y: 5, blur: 1, color: [0, 1, 0, 1] },
  ]).length, 1);
});

test('M741 expandBoxShadowSpecs: resolver-shape layers become shadow copies in reverse order, fill last', () => {
  const spec = boxSpec({
    boxShadow: [
      { ...RESOLVER_LAYER }, // first listed => painted on top => emitted second
      { offsetX: 2, offsetY: 0, blur: 0, spread: 0, color: { r: 0, g: 1, b: 0, a: 1 }, inset: true },
    ],
  });
  const out = expandBoxShadowSpecs(spec);
  assert.equal(out.length, 3);
  assert.equal(out[2], spec, 'fill spec identity preserved last');

  const insetFields = createInstanceFields(out[0]);
  assert.equal(insetFields.aParams[0], RENDER_KIND.BOX, 'copy stays BOX kind');
  assert.equal(insetFields.aParams[3] & 2, 2, 'inset layer carries INSET_SHADOW');
  assert.equal(insetFields.aParams[3] & 1, 0, 'inset copy has no OUTER bit');
  closeArray(insetFields.aExtra, [0, 0, 2, 0], 0, 'inset copy aExtra [blur, spread, x, y]');
  closeArray(insetFields.aColor, [0, 1, 0, 1], 0, 'inset copy takes layer color');
  closeArray(insetFields.aPosSize, spec.rect, 0, 'copy keeps the unexpanded element rect (shader offsets)');

  const outerFields = createInstanceFields(out[1]);
  assert.equal(outerFields.aParams[3] & 1, 1, 'outer layer carries OUTER_SHADOW');
  closeArray(outerFields.aExtra, [12, 4, 0, 6], 0, 'outer copy aExtra');
  closeArray(outerFields.aColor, [0, 0, 0, 0.5], 0, 'outer copy color');

  const fillFields = createInstanceFields(out[2]);
  assert.equal(fillFields.aParams[3], 0, 'fill carries no shadow flags');
  closeArray(fillFields.aColor, [1, 0, 0, 1], 0, 'fill color unchanged');
  // Original spec is not mutated by expansion.
  assert.equal(spec.boxShadow.length, 2);
  assert.equal(spec.shadow, undefined);
});

test('M741 expandBoxShadowSpecs: pass-through cases stay identity', () => {
  const plain = boxSpec();
  assert.equal(expandBoxShadowSpecs(plain)[0], plain, 'no layers: untouched');
  const emptyLayers = boxSpec({ boxShadow: [] });
  assert.equal(expandBoxShadowSpecs(emptyLayers)[0], emptyLayers, 'empty layers: untouched');
  const transparent = boxSpec({ boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 0] }] });
  assert.equal(expandBoxShadowSpecs(transparent)[0], transparent, 'fully transparent layer: untouched');
  const glyph = { kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }] };
  assert.equal(expandBoxShadowSpecs(glyph)[0], glyph, 'GLYPH kind untouched (text-shadow path owns it)');
  const withShadowObj = boxSpec({
    shadow: { blur: 2, spread: 0, offsetX: 1, offsetY: 1 },
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }],
  });
  assert.equal(expandBoxShadowSpecs(withShadowObj)[0], withShadowObj, 'already-encoded singular shadow untouched');
  const withFlags = boxSpec({
    flags: 1,
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }],
  });
  assert.equal(expandBoxShadowSpecs(withFlags)[0], withFlags, 'already-flagged spec untouched');
  const roleShadow = boxSpec({
    role: 'shadow',
    flags: 1, extra: [12, 4, 0, 6],
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }],
  });
  assert.equal(expandBoxShadowSpecs(roleShadow)[0], roleShadow, 'role=shadow items are themselves shadow instances');
  assert.deepEqual(expandBoxShadowSpecs(null), [null]);
  assert.deepEqual(expandBoxShadowSpecs(42), [42]);
});

test('M741 expandBoxShadowSpecs: opacity premultiply follows the plan/non-plan split', () => {
  // Non-plan spec: createInstanceFields multiplies opacity into color, so the
  // copy must do the same (and reset its own opacity so it is not applied twice).
  const nonPlan = boxSpec({
    opacity: 0.5,
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 0.8] }],
  });
  const [nonPlanCopy] = expandBoxShadowSpecs(nonPlan);
  closeArray(createInstanceFields(nonPlanCopy).aColor, [0, 0, 0, 0.4], 1e-9, 'layer 0.8 * element opacity 0.5');

  // Plan item: color already premultiplied by opacity upstream; layer alpha
  // must pass through untouched (mirrors the text-shadow expansion).
  const plan = boxSpec({
    role: 'background',
    extra: [0, 0, 0, 0],
    opacity: 0.5,
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 0.8] }],
  });
  const [planCopy] = expandBoxShadowSpecs(plan);
  closeArray(createInstanceFields(planCopy).aColor, [0, 0, 0, 0.8], 1e-9, 'plan layer alpha not double-multiplied');
});

test('M741 expandBoxShadowSpecs: fields-nested layers expand; copies carry no border/gradient payload', () => {
  const nested = boxSpec({
    borderWidth: 3,
    borderColor: [0, 1, 0, 1],
    fields: {
      color: [1, 0, 0, 1],
      boxShadow: [{ x: 3, y: 4, blur: 5, spread: 6, color: [0, 0, 0, 0.25] }],
    },
  });
  const out = expandBoxShadowSpecs(nested);
  assert.equal(out.length, 2, 'fields.boxShadow expands');
  const copyFields = createInstanceFields(out[0]);
  closeArray(copyFields.aExtra, [5, 6, 3, 4], 0, 'nested copy aExtra');
  closeArray(copyFields.aColor, [0, 0, 0, 0.25], 0, 'nested copy color');
  assert.equal(copyFields.aParams[3] & 1, 1, 'nested copy carries OUTER_SHADOW');
  // Border payload must not leak into the shadow copy's slots.
  assert.deepEqual(copyFields.aBorderColor, [0, 0, 0, 0], 'copy border transparent');

  const bordered = boxSpec({
    borderWidth: 3,
    borderColor: [0, 1, 0, 1],
    boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }],
  });
  const [copy] = expandBoxShadowSpecs(bordered);
  const borderedFields = createInstanceFields(copy);
  assert.deepEqual(borderedFields.aBorderColor, [0, 0, 0, 0], 'outer borderColor stripped from copy');
  assert.equal(borderedFields.aExtra[0], 1, 'copy aExtra[0] is blur, not borderWidth');
});

test('M741 expandBoxShadowSpecs: hostile enumerable getter degrades to identity, never throws', () => {
  const boom = () => { throw new Error('hostile getter'); };
  const spec = boxSpec({ boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }] });
  Object.defineProperty(spec, 'customUnrelatedKey', { enumerable: true, configurable: true, get: boom });
  let out;
  assert.doesNotThrow(() => { out = expandBoxShadowSpecs(spec); });
  assert.equal(out.length, 1, 'hostile spec degrades to the single fill instance');
  assert.equal(out[0], spec, 'identity pass-through');
  const batcher = new RenderBatcher();
  assert.doesNotThrow(() => batcher.push(spec));
  assert.equal(batcher.instanceCount, 1, 'hostile spec pushes one fill instance only');
});

test('M741 writeInstanceWithBoxShadow / RenderBatcher.push / groupInstances emit shadow instances before the fill', () => {
  const spec = boxSpec({ boxShadow: [{ ...RESOLVER_LAYER }] });

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 2);
  const next = writeInstanceWithBoxShadow(target, 0, spec);
  assert.equal(next, 2);
  assert.equal(Math.round(target[OFF_PARAMS + 3]), 1, 'instance 0 is the OUTER_SHADOW copy');
  closeArray(Array.from(target.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [12, 4, 0, 6], 0, 'copy aExtra');
  closeArray(Array.from(target.subarray(OFF_COLOR, OFF_COLOR + 4)), [0, 0, 0, 0.5], 0, 'copy color');
  assert.equal(Math.round(target[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]), 0, 'instance 1 is the plain fill');

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2);
  assert.equal(fillIndex, 1, 'returned index is the fill (copy precedes it)');
  assert.equal(batcher.build().count, 2);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, 2, 'box + shadow copy');
  closeArray(Array.from(grouped.instances.subarray(OFF_POS, OFF_POS + 4)), [10, 10, 100, 50], 0, 'copy keeps element rect');
});

test('M741 expandShadowSpecs: the combined writer keeps text-shadow expansion intact', () => {
  const glyph = {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 20, 24],
    color: [1, 1, 1, 1],
    textShadow: [{ x: 3, y: 0, blur: 0, color: [1, 0, 0, 1] }],
  };
  const out = expandShadowSpecs(glyph);
  assert.equal(out.length, 2, 'GLYPH text-shadow still expands through the combined path');
  assert.equal(out[1], glyph, 'fill identity preserved');
  closeArray(createInstanceFields(out[0]).aPosSize, [13, 20, 20, 24], 0, 'text copy shifted');
  const box = boxSpec({ boxShadow: [{ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1] }] });
  assert.equal(expandShadowSpecs(box).length, 2, 'BOX box-shadow expands through the combined path');
});

// Mirrors packRenderPlan output for a raw plan item: one packed instance per
// item, verbatim slots, and NO shadow expansion (the M730 bug shape).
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

test('M741 drawPlan repack: BOX plan item carrying boxShadow emits a shadow instance (M730 fruit-ninja B2)', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 9,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
    boxShadow: [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] }],
  };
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

  assert.equal(stats.instanceCount, 2, 'one BOX item with one box-shadow layer yields copy + fill');
  assert.equal(stats.drawCalls, 1, 'copy and fill merge into one draw');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0].instances, 2, 'draw issues 2 instances');
  const shadowParams = fetchInstancedAttribute(draws[0], LOC.aParams, 0);
  assert.equal(Math.round(shadowParams[3]) & 1, 1, 'first instance carries OUTER_SHADOW');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aExtra, 0), [12, 4, 0, 6], 'shadow copy aExtra [blur, spread, x, y]');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aColor, 0), [0, 0, 0, 0.5], 'shadow copy color');
  assert.deepEqual(fetchInstancedAttribute(draws[0], LOC.aPosSize, 0), [10, 10, 100, 50], 'shadow copy keeps element rect');
  const fillParams = fetchInstancedAttribute(draws[0], LOC.aParams, 1);
  assert.equal(Math.round(fillParams[3]), 0, 'fill instance carries no shadow flags');
});

test('M741 drawPlan without boxShadow keeps one-to-one packing (no needless repack)', () => {
  const item = {
    kind: RENDER_KIND.BOX,
    role: 'background',
    nodeId: 10,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    extra: [0, 0, 0, 0],
    flags: 0,
  };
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
  assert.equal(stats.instanceCount, 1, 'no layers: packed buffer drawn as-is');
  assert.equal(stats.drawCalls, 1);
});
