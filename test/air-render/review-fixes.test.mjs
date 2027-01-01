import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  groupInstances,
  createInstanceFields,
  normalizeStops,
  writeRenderInstance,
  resolveShadowEncoding,
  sanitizeInstanceFlags,
  unwrapTextureHandle,
  isTexturedRenderKind,
} from '../../src/air-render/batch.mjs';
import {
  createWebGL2Renderer,
  RENDER_ERROR_CODES,
} from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
} from '../../src/air-render/shaders.mjs';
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

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
}));
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const ATTRIB_OFFSET = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.offsetFloats]));
const ATTRIB_LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

function fetchAttrib(gl, draw, name, instanceIndex) {
  return fetchInstancedAttribute(draw, ATTRIB_LOC[name], instanceIndex);
}

function fetchInstance(gl, draw, instanceIndex) {
  const out = {};
  for (const a of INSTANCE_ATTRIBS) out[a.name] = fetchInstancedAttribute(draw, a.location, instanceIndex);
  return out;
}

function instancedDrawsSince(gl, fromIndex) {
  return gl.state.draws.slice(fromIndex).filter((d) => d.type === 'drawArraysInstanced');
}

function makeRawInstances(specs) {
  const out = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((s, i) => writeRenderInstance(out, i, s));
  return out;
}

function makeOldPlanItem(fields) {
  const item = {
    kind: fields.kind,
    role: fields.role || 'box',
    nodeId: fields.nodeId !== undefined ? fields.nodeId : 1,
    rect: fields.rect.slice(),
    radius: (fields.radius || [0, 0, 0, 0]).slice(),
    color: (fields.color || [0, 0, 0, 0]).slice(),
    borderColor: (fields.borderColor || [0, 0, 0, 0]).slice(),
    borderWidth: fields.borderWidth || 0,
    matrix: (fields.matrix || [1, 0, 0, 1, 0, 0]).slice(),
    clipRect: fields.clipRect || null,
    textureRef: fields.textureRef !== undefined ? fields.textureRef : null,
    texOrAtlasPage: fields.texOrAtlasPage || 0,
    glyphUvs: fields.glyphUvs || null,
    uvRect: fields.uvRect || null,
    auxHandle: fields.auxHandle !== undefined ? fields.auxHandle : -1,
    flags: fields.flags || 0,
    opacity: fields.opacity !== undefined ? fields.opacity : 1,
    extra: (fields.extra || [0, 0, 0, 0]).slice(),
  };
  if (fields.shadow) item.shadow = fields.shadow;
  if (fields.gradient) item.gradient = fields.gradient;
  if (fields.text !== undefined) item.text = fields.text;
  return item;
}

// Mirrors M520 packRenderPlan output shape: item.extra / item.flags / item.uvRect verbatim.
function packRenderPlanLike(items) {
  const buffer = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
  items.forEach((item, i) => {
    const uv = item.glyphUvs || item.uvRect || [0, 0, 1, 1];
    writeInstance(buffer, i, {
      aPosSize: item.rect,
      aMatLoc1: [item.matrix[0], item.matrix[1], item.matrix[2], item.matrix[3]],
      aMatLoc2: [item.matrix[4], item.matrix[5], 0, 0],
      aRadius: item.radius,
      aColor: item.color,
      aParams: [item.kind, item.texOrAtlasPage, item.auxHandle, item.flags],
      aExtra: item.extra,
      aBorderColor: item.borderColor,
      aClipRect: item.clipRect || [0, 0, -1, 0],
      aUVRect: uv,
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

function makePlanObject(items, viewport, extra) {
  return {
    items,
    boxes: items.filter((it) => it.role === 'background' || it.role === 'border').map((it, i) => ({
      nodeId: it.nodeId,
      itemIndex: i,
      role: it.role,
      rect: it.rect.slice(),
    })),
    textRuns: [],
    images: [],
    itemCount: items.length,
    texturePages: [...new Set(items.map((it) => it.texOrAtlasPage))].sort((a, b) => a - b),
    viewport: viewport || { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
    ...(extra || {}),
  };
}

function oldRedBoxPlan() {
  const item = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [10, 20, 100, 50],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    opacity: 1,
    extra: [0, 1, 0, 0],
  });
  return { plan: makePlanObject([item]), packed: packRenderPlanLike([item]) };
}

function oldShadowGradientPlan() {
  const baseRect = [10, 20, 100, 50];
  const shadow = { x: 5, y: 10, blur: 4, spread: 2, color: [0, 0, 0, 0.5] };
  const shadowRect = [baseRect[0] + shadow.x - shadow.spread, baseRect[1] + shadow.y - shadow.spread, baseRect[2] + shadow.spread * 2, baseRect[3] + shadow.spread * 2];
  const shadowItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: shadowRect,
    color: shadow.color,
    flags: 0,
    opacity: 1,
    extra: [0, 1, shadow.blur, shadow.spread],
    shadow,
  });
  const gradient = {
    kind: 'linear',
    stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    angle: 90,
    radius: 0,
  };
  const gradientItem = makeOldPlanItem({
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    rect: baseRect,
    color: [1, 0, 0, 1],
    flags: 0,
    opacity: 1,
    extra: [gradient.stops.length, 1, gradient.angle, gradient.radius],
    gradient,
  });
  const boxItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: baseRect,
    color: [1, 1, 1, 0.5],
    flags: 0,
    opacity: 1,
    extra: [0, 1, 0, 0],
  });
  return { plan: makePlanObject([shadowItem, gradientItem, boxItem]), packed: packRenderPlanLike([shadowItem, gradientItem, boxItem]), baseRect, shadow };
}

function canonicalPlan() {
  const baseRect = [10, 20, 100, 50];
  const shadow = { x: 5, y: 10, blur: 4, spread: 2, color: [0, 0, 0, 0.5] };
  const builder = new GradientTableBuilder({ initialTexels: 16 });
  const stops = [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }];
  const stopBase = builder.addStops(stops);
  const stopCount = stops.length;
  const gradTable = builder.build();
  const shadowItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: baseRect,
    color: shadow.color,
    flags: INSTANCE_FLAGS.OUTER_SHADOW,
    opacity: 1,
    extra: [shadow.blur, shadow.spread, shadow.x, shadow.y],
    shadow,
  });
  const gradientItem = makeOldPlanItem({
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    rect: baseRect,
    color: [1, 0, 0, 1],
    flags: 0,
    opacity: 1,
    extra: [90, stopBase, stopCount, 0],
    gradient: { kind: 'linear', stops, angle: 90, stopBase, stopCount },
  });
  const textureItem = makeOldPlanItem({
    kind: RENDER_KIND.TEXTURE_QUAD,
    role: 'image',
    rect: [200, 10, 20, 20],
    color: [1, 1, 1, 1],
    flags: 0,
    opacity: 1,
    textureRef: 2,
    texOrAtlasPage: 2,
    uvRect: [0, 0, 1, 1],
    extra: [0, 0, 0, 0],
  });
  const items = [shadowItem, gradientItem, textureItem];
  const plan = makePlanObject(items, { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 }, { gradTable });
  const packed = { ...packRenderPlanLike(items), gradTable };
  return { plan, packed, baseRect, shadow, stopBase, stopCount, stops, gradTable };
}

function texturedInstance(page) {
  const inst = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeRenderInstance(inst, 0, { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, y: 0, w: 10, h: 10, texturePage: page });
  return inst;
}

// ---------------------------------------------------------------------------
// P1-1: multi-batch instanced vertex fetch
// ---------------------------------------------------------------------------

test('P1-1 multi-batch draw fetches each batch own instances via per-draw attribute offsets', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex0 = { id: 'page0' };
  const tex1 = { id: 'page1' };
  const b = new RenderBatcher();
  const out = b.batch([
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, y: 1, w: 5, h: 5, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 20, y: 2, w: 5, h: 5, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 300, y: 3, w: 5, h: 5, texturePage: 1 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 320, y: 4, w: 5, h: 5, texturePage: 1 },
  ], { textures: [tex0, tex1] });
  assert.equal(out.drawCalls, 2);

  const before = gl.state.draws.length;
  r.beginFrame();
  const stats = r.drawPlan({
    instances: out.instances,
    count: out.instanceCount,
    batchesInfo: out.batches,
    textures: [tex0, tex1],
  });
  r.endFrame();

  assert.equal(stats.drawCalls, 2);
  assert.equal(stats.instanceCount, 4);
  const draws = instancedDrawsSince(gl, before);
  assert.equal(draws.length, 2);
  assert.deepEqual(gl.callsOf('drawArraysInstanced').slice(-2), [
    [gl.TRIANGLE_STRIP, 0, 4, 2],
    [gl.TRIANGLE_STRIP, 0, 4, 2],
  ]);
  const drawXs = draws.map((d) => [0, 1].map((i) => fetchAttrib(gl, d, 'aPosSize', i)[0]));
  assert.deepEqual(drawXs, [[10, 20], [300, 320]], 'batch 2 must fetch instances [300,320], not [10,20]');
  const drawYs = draws.map((d) => [0, 1].map((i) => fetchAttrib(gl, d, 'aPosSize', i)[1]));
  assert.deepEqual(drawYs, [[1, 2], [3, 4]]);
  const drawColors = draws.map((d) => fetchAttrib(gl, d, 'aColor', 0));
  assert.deepEqual(drawColors, [[1, 1, 1, 1], [1, 1, 1, 1]]);
  assert.equal(gl.state.vaos.get(r.vao).attribs.get(ATTRIB_LOC.aPosSize).divisor, 1, 'VAO divisor stays 1');
});

test('P1-1 attribute offsets are advanced by firstInstance * 160 bytes for mid-buffer batches', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300 });
  const data = makeRawInstances([
    { kind: 1, x: 11, y: 1, w: 4, h: 4, color: [1, 0, 0, 1] },
    { kind: 1, x: 22, y: 2, w: 4, h: 4, color: [0, 1, 0, 1] },
    { kind: 1, x: 33, y: 3, w: 4, h: 4, color: [0, 0, 1, 1] },
    { kind: 1, x: 44, y: 4, w: 4, h: 4, color: [1, 1, 0, 1] },
  ]);
  const before = gl.state.draws.length;
  r.beginFrame();
  r.drawPlan({
    instances: data,
    count: 4,
    batchesInfo: [
      { firstInstance: 1, count: 2 },
      { firstInstance: 3, count: 1 },
    ],
  });
  r.endFrame();
  const draws = instancedDrawsSince(gl, before);
  assert.equal(draws.length, 2);
  assert.deepEqual([0, 1].map((i) => fetchAttrib(gl, draws[0], 'aPosSize', i)[0]), [22, 33]);
  assert.deepEqual([0].map((i) => fetchAttrib(gl, draws[1], 'aPosSize', i)[0]), [44]);
  assert.deepEqual(fetchAttrib(gl, draws[0], 'aColor', 1), [0, 0, 1, 1]);
});

// ---------------------------------------------------------------------------
// P1-2: M520 RenderPlan / packed shapes + viewport
// ---------------------------------------------------------------------------

test('P1-2 drawPlan accepts M520 RenderPlan + packed buffer shape and honors viewport', () => {
  const { plan, packed } = oldRedBoxPlan();
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 1024, height: 768, dpr: 1 });
  gl.clearCallLog();
  const before = gl.state.draws.length;
  r.beginFrame({ plan, packed, viewport: plan.viewport, timestamp: 1 });
  assert.equal(r.width, 800);
  assert.equal(r.height, 600);
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport, timestamp: 2 });
  assert.deepEqual(gl.callsOf('viewport').slice(-1)[0], [0, 0, 800, 600]);
  assert.deepEqual(gl.state.uniform_uViewport, [800, 600]);
  r.endFrame({ plan, packed, viewport: plan.viewport, timestamp: 3, stats });

  assert.equal(stats.drawCalls, 1);
  assert.equal(stats.instanceCount, 1);
  const draws = instancedDrawsSince(gl, before);
  assert.equal(draws.length, 1);
  assert.deepEqual(fetchAttrib(gl, draws[0], 'aPosSize', 0), [10, 20, 100, 50]);
  assert.deepEqual(fetchAttrib(gl, draws[0], 'aColor', 0), [1, 0, 0, 1]);
  assert.deepEqual(fetchAttrib(gl, draws[0], 'aParams', 0), [RENDER_KIND.BOX, 0, -1, 0]);
});

test('P1-2 drawPlan() with no args uses plan/packed bound by beginFrame', () => {
  const { plan, packed } = oldRedBoxPlan();
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 1024, height: 768, dpr: 1 });
  const before = gl.state.draws.length;
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan();
  r.endFrame();
  assert.equal(stats.drawCalls, 1);
  assert.equal(stats.instanceCount, 1);
  assert.equal(r.width, 800);
  assert.equal(instancedDrawsSince(gl, before).length, 1);
});

test('P1-2 count is never inferred from plan.items when no instance buffer is supplied', () => {
  const { plan } = oldRedBoxPlan();
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  r.beginFrame({ plan, viewport: plan.viewport });
  const before = gl.state.draws.length;
  const stats = r.drawPlan(plan);
  r.endFrame();
  assert.equal(stats.drawCalls, 0);
  assert.equal(stats.instanceCount, 0);
  assert.equal(instancedDrawsSince(gl, before).length, 0);
});

test('P1-2 new M520 drawInput shape (instances/count/textures/gradTable + canonical items) draws correctly', () => {
  const { plan, packed, baseRect, stopBase, stopCount, gradTable } = canonicalPlan();
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 1024, height: 768, dpr: 1 });
  const tex2 = { id: 'tex-page-2' };
  const drawInput = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    textures: new Map([[2, { handle: tex2 }]]),
    gradTable,
  };
  const before = gl.state.draws.length;
  r.beginFrame({ plan: drawInput, packed, viewport: plan.viewport });
  const stats = r.drawPlan(drawInput, packed, { viewport: plan.viewport });
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE1)[gl.TEXTURE_2D] !== r._defaultGradTexture, true, 'versioned gradTable bound on unit 1');
  r.endFrame();

  assert.equal(stats.drawCalls, 2);
  assert.equal(stats.instanceCount, 3);
  assert.equal(stats.textureUploads, 1);
  assert.equal(stats.textureBinds, 1);
  const draws = instancedDrawsSince(gl, before);
  assert.equal(draws.length, 2);
  assert.equal(instancedDrawsSince(gl, before).map((d) => d.instances).join(','), '2,1');
  // Batch 0: shadow + gradient (page 0, no texture needed). Batch 1: texture item page 2.
  const shadow = fetchInstance(gl, draws[0], 0);
  assert.deepEqual(shadow.aPosSize, baseRect, 'canonical shadow rect is NOT expanded/unexpanded again');
  assert.deepEqual(shadow.aExtra, [4, 2, 5, 10]);
  assert.equal(shadow.aParams[3], INSTANCE_FLAGS.OUTER_SHADOW);
  assert.deepEqual(shadow.aColor, [0, 0, 0, 0.5]);
  const grad = fetchInstance(gl, draws[0], 1);
  assert.equal(grad.aParams[0], RENDER_KIND.LINEAR_GRAD);
  assert.deepEqual(grad.aExtra, [90, stopBase, stopCount, 0]);
  const image = fetchInstance(gl, draws[1], 0);
  assert.deepEqual(image.aPosSize, [200, 10, 20, 20]);
  assert.equal(image.aParams[0], RENDER_KIND.TEXTURE_QUAD);
  assert.equal(image.aParams[1], 2);
  assert.ok(gl.callsOf('bindTexture').some(([, tex]) => tex === tex2), 'texture resolved through Map value wrapper handle');
});

test('P1-2 legacy M520 shadow + gradient items fail closed before draw (M153)', () => {
  // No producer emits the legacy M520 layouts any more (buildRenderPlan
  // stamps canonical slots); the renderer must reject them with a typed
  // error instead of silently reinterpret-ing pre-expanded rects / aux
  // slots. Both direct field construction and the drawPlan repack path
  // surface the same TypeError.
  const { plan, packed } = oldShadowGradientPlan();
  assert.throws(
    () => createInstanceFields(plan.items[0]),
    /legacy M520 shadow plan item rejected/,
  );
  assert.throws(
    () => createInstanceFields(plan.items[1], new GradientTableBuilder({ initialTexels: 16 })),
    /legacy M520 gradient plan item rejected/,
  );
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600 });
  assert.throws(
    () => r.drawPlan(plan, packed, { viewport: plan.viewport }),
    /legacy M520 (shadow|gradient) plan item rejected/,
  );
});

// ---------------------------------------------------------------------------
// P1-3: gradient / shadow / stop encoding
// ---------------------------------------------------------------------------

test('P1-3 normalizeStops follows CSS Images 3.4.1 (no sort, gap distribution, string/short entries)', () => {
  assert.deepEqual(normalizeStops(['#ff0000', '#00ff00']).map((s) => s.pos), [0, 1], 'plain string stops accepted');
  const m513 = [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
  ];
  const parsed = normalizeStops(m513);
  assert.deepEqual(parsed.map((s) => s.pos), [0, 1], 'M513 { color, position } null positions become 0/1');
  assert.deepEqual(parsed[0].color, [1, 0, 0, 1]);
  assert.deepEqual(parsed[1].color, [0, 0, 1, 1]);

  const explicitPosition = normalizeStops([
    { color: '#f00', position: 0.1 },
    { color: '#0f0', position: 0.4 },
  ]);
  assert.deepEqual(explicitPosition.map((s) => s.pos), [0.1, 0.4], 'position field honored');

  const interior = normalizeStops([
    { color: '#f00', position: 0.1 },
    { color: '#0f0' },
    { color: '#00f', position: 0.4 },
  ]);
  assert.deepEqual(interior.map((s) => s.pos), [0.1, 0.25, 0.4], 'omitted stop distributed between nearest neighbors');
  assert.deepEqual(interior[1].color, [0, 1, 0, 1], 'omitted stop keeps its own color');

  const outOfOrder = normalizeStops([
    { color: '#f00', position: 0.8 },
    { color: '#00f', position: 0.2 },
  ]);
  assert.deepEqual(outOfOrder.map((s) => s.pos), [0.8, 0.8], 'explicit out-of-order stops clamp non-decreasing');
  assert.deepEqual(outOfOrder[0].color, [1, 0, 0, 1], 'colors are never reordered');
  assert.deepEqual(outOfOrder[1].color, [0, 0, 1, 1]);

  assert.deepEqual(normalizeStops([[[1, 0, 0, 1], 0.25], ['#00ff00', 0.75]]).map((s) => s.pos), [0.25, 0.75]);
  assert.deepEqual(normalizeStops([{ color: '#fff', pos: null }, { color: '#000', pos: 0.5 }]).map((s) => s.pos), [0, 0.5]);
});

test('P1-3 finiteOr ignores null/undefined so null angle defaults to 180 and M513 null positions stay unspecified', () => {
  const builder = new GradientTableBuilder({ initialTexels: 16 });
  const f1 = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    x: 0,
    y: 0,
    w: 10,
    h: 10,
    angle: null,
    stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: null }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: null }],
  }, builder);
  assert.equal(f1.aExtra[0], 180, 'null angle falls back to CSS default 180deg');
  assert.equal(f1.aExtra[2], 2);
  assert.equal(builder.stopCount, 2);
  const f2 = createInstanceFields({ kind: RENDER_KIND.LINEAR_GRAD, angleDeg: null, stops: [[1, 0, 0, 1, 0], [0, 1, 0, 1, 1]] }, new GradientTableBuilder({ initialTexels: 16 }));
  assert.equal(f2.aExtra[0], 180);
  const f3 = createInstanceFields({ kind: RENDER_KIND.RADIAL_GRAD, w: 40, h: 20, rx: null, ry: null, centerX: null, centerY: null });
  assert.deepEqual(f3.aExtra, [20, 10, 0, 0], 'null radial radii/center fall back to box half size / 0');
});

test('P1-3 M113 parseGradient-shaped stops produce correct gradient slots and gradTable bytes', () => {
  const parsed = {
    type: 'linear',
    angle: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  };
  const b = new RenderBatcher();
  const res = b.batch([{ kind: RENDER_KIND.LINEAR_GRAD, x: 0, y: 0, w: 100, h: 20, angle: parsed.angle, stops: parsed.stops }]);
  const exOff = ATTRIB_OFFSET.aExtra;
  assert.deepEqual(Array.from(res.instances.slice(exOff, exOff + 4)), [180, 0, 2, 0]);
  assert.equal(res.gradTable.stopCount, 2);
  assert.deepEqual(Array.from(res.gradTable.data.slice(0, 16)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
  ]);
});

test('P1-3 legacy M520 gradient plan items fail closed; canonical plan items map into canonical slots', () => {
  const legacyLinear = makeOldPlanItem({
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    rect: [0, 0, 100, 20],
    color: [1, 0, 0, 1],
    opacity: 1,
    extra: [2, 1, 90, 0],
    gradient: {
      kind: 'linear',
      stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
      angle: 90,
      radius: 0,
    },
  });
  assert.throws(
    () => createInstanceFields(legacyLinear, new GradientTableBuilder({ initialTexels: 16 })),
    /legacy M520 gradient plan item rejected/,
  );
  assert.throws(() => new RenderBatcher().batch([legacyLinear]), /legacy M520 gradient plan item rejected/);

  // Canonical counterpart (interned stopBase/stopCount on the gradient,
  // canonical extra slots) still maps normally — the rejection above is
  // scoped to the legacy layout, not to gradient plan items in general.
  const builder = new GradientTableBuilder({ initialTexels: 16 });
  const stops = [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }];
  const stopBase = builder.addStops(stops);
  const canonicalLinear = makeOldPlanItem({
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    rect: [0, 0, 100, 20],
    color: [1, 0, 0, 1],
    opacity: 1,
    extra: [90, stopBase, stops.length, 0],
    gradient: { kind: 'linear', stops, angle: 90, stopBase, stopCount: stops.length },
  });
  const fields = createInstanceFields(canonicalLinear, builder);
  assert.deepEqual(fields.aExtra, [90, stopBase, stops.length, 0]);
  assert.equal(fields.aParams[0], RENDER_KIND.LINEAR_GRAD);

  // Generic positional extra follows the canonical LINEAR slot layout [angle, stopBase, stopCount, borderWidth].
  const generic = createInstanceFields({ kind: RENDER_KIND.LINEAR_GRAD, extra: [45, 5, 2, 3] });
  assert.deepEqual(generic.aExtra, [45, 5, 2, 3]);
  const genericRadial = createInstanceFields({ kind: RENDER_KIND.RADIAL_GRAD, extra: [30, 20, 2, -4] });
  assert.deepEqual(genericRadial.aExtra, [30, 20, 2, -4]);
});

test('P1-3 groupInstances interns stops into a gradient table and returns gradTable', () => {
  const g = groupInstances([
    { kind: RENDER_KIND.LINEAR_GRAD, w: 10, h: 10, stops: [[1, 0, 0, 1, 0], [1, 0, 0, 1, 1]] },
    { kind: RENDER_KIND.LINEAR_GRAD, w: 10, h: 10, stops: [[0, 0, 1, 1, 0], [0, 0, 1, 1, 1]] },
  ]);
  assert.equal(g.drawCalls, 1);
  assert.ok(g.gradTable && g.gradTable.stopCount === 4, 'gradTable returned with both stop sets interned');
  assert.equal(g.instances[ATTRIB_OFFSET.aExtra + 1], 0, 'first gradient stopBase 0');
  assert.equal(g.instances[INSTANCE_STRIDE_FLOATS + ATTRIB_OFFSET.aExtra + 1], 2, 'second gradient stopBase 2');
  assert.equal(g.instances[ATTRIB_OFFSET.aExtra + 2], 2, 'stopCount 2');
});

test('P1-3 shadow specs map to INSTANCE_FLAGS + aExtra on unexpanded box rect; legacy shadow items fail closed, canonical items agree', () => {
  const enc = resolveShadowEncoding({ blur: 8, spread: 2, offsetX: 3, offsetY: 4 });
  assert.equal(enc.flags, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.deepEqual(enc.aExtra, [8, 2, 3, 4]);
  assert.equal(resolveShadowEncoding({ blur: 8, spread: 2, x: 1, y: 2, inset: true }).flags, INSTANCE_FLAGS.INSET_SHADOW);

  const direct = createInstanceFields({
    rect: [10, 20, 100, 50],
    shadow: { blur: 4, spread: 2, offsetX: 5, offsetY: 10, color: [0, 0, 0, 0.5] },
  });
  assert.deepEqual(direct.aPosSize, [10, 20, 100, 50]);
  assert.deepEqual(direct.aExtra, [4, 2, 5, 10]);
  assert.equal(direct.aParams[3], INSTANCE_FLAGS.OUTER_SHADOW);
  assert.deepEqual(direct.aColor, [0, 0, 0, 0.5]);

  const shadow = { x: 5, y: 10, blur: 4, spread: 2, color: [0, 0, 0, 0.5] };
  const legacyItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: [13, 28, 104, 54],
    color: shadow.color,
    flags: 0,
    opacity: 1,
    extra: [0, 1, 4, 2],
    shadow,
  });
  assert.throws(
    () => createInstanceFields(legacyItem),
    /legacy M520 shadow plan item rejected/,
    'legacy [0, opacity, blur, spread] shadow extra without shadow flags fails closed',
  );

  const canonicalItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: [10, 20, 100, 50],
    color: shadow.color,
    flags: INSTANCE_FLAGS.OUTER_SHADOW,
    opacity: 1,
    extra: [4, 2, 5, 10],
    shadow,
  });
  const canonicalFields = createInstanceFields(canonicalItem);
  assert.deepEqual(canonicalFields.aPosSize, [10, 20, 100, 50], 'canonical shadow rect stays unexpanded');
  assert.deepEqual(canonicalFields.aExtra, [4, 2, 5, 10]);
  assert.equal(canonicalFields.aParams[3], INSTANCE_FLAGS.OUTER_SHADOW);

  const insetItem = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: [10, 20, 100, 50],
    color: [0, 0, 0, 0.5],
    flags: INSTANCE_FLAGS.INSET_SHADOW,
    opacity: 1,
    extra: [4, 2, 5, 10],
    shadow: { ...shadow, inset: true },
  });
  assert.equal(createInstanceFields(insetItem).aParams[3], INSTANCE_FLAGS.INSET_SHADOW);
});

test('P1-3 opacity is not double-applied on M520 plan items; flags are sanitized and style flags rejected', () => {
  const generic = createInstanceFields({ kind: RENDER_KIND.BOX, color: [1, 0, 0, 1], opacity: 0.5 });
  assert.equal(generic.aColor[3], 0.5);
  const planBox = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [0, 0, 10, 10],
    color: [1, 0, 0, 0.5],
    opacity: 0.5,
    extra: [0, 0.5, 0, 0],
  });
  assert.equal(createInstanceFields(planBox).aColor[3], 0.5, 'plan item color already carries opacity');
  const oldShadow = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: [13, 28, 104, 54],
    color: [0, 0, 0, 0.25],
    opacity: 0.5,
    extra: [0, 0.5, 4, 2],
    shadow: { x: 5, y: 10, blur: 4, spread: 2, color: [0, 0, 0, 0.5] },
  });
  assert.throws(
    () => createInstanceFields(oldShadow),
    /legacy M520 shadow plan item rejected/,
    'legacy shadow item is rejected before any opacity handling',
  );
  // Canonical shadow item: color already carries opacity, never doubled.
  const canonicalShadow = makeOldPlanItem({
    kind: RENDER_KIND.BOX,
    role: 'shadow',
    rect: [10, 20, 100, 50],
    color: [0, 0, 0, 0.25],
    flags: INSTANCE_FLAGS.OUTER_SHADOW,
    opacity: 0.5,
    extra: [4, 2, 5, 10],
    shadow: { x: 5, y: 10, blur: 4, spread: 2, color: [0, 0, 0, 0.5] },
  });
  assert.equal(createInstanceFields(canonicalShadow).aColor[3], 0.25);

  assert.equal(sanitizeInstanceFlags(INSTANCE_FLAGS.UV_FLIP_Y | 0x800 | 0x1000), INSTANCE_FLAGS.UV_FLIP_Y); // M873: bit10 0x400 now known; unknown bits stay >=2048
  assert.equal(sanitizeInstanceFlags(null), 0);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff); // M873 bit10 FORM_CONTROL (M852: bit9 OUTLINE added (M820 bit8, M788 bit7, M613 bit6)
  assert.throws(() => sanitizeInstanceFlags({}), TypeError);
  assert.throws(() => createInstanceFields({ fromStyleFlags: true, flags: 1 }), TypeError);
  assert.throws(() => createInstanceFields({ kind: 1, flags: {} }), TypeError);
  assert.equal(createInstanceFields({ kind: 1, flags: INSTANCE_FLAGS.UV_FLIP_Y | 0x800 }).aParams[3], INSTANCE_FLAGS.UV_FLIP_Y);
});

// ---------------------------------------------------------------------------
// P1-4: texture: null metadata
// ---------------------------------------------------------------------------

test('P1-4 texture: null items across pages split into batches with correct texture bindings', () => {
  const texA = { id: 'tex-A' };
  const texB = { id: 'tex-B' };
  const items = [
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, w: 8, h: 8, texture: null, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 50, w: 8, h: 8, texture: null, texturePage: 1 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 90, w: 8, h: 8, texture: null, texturePage: 0 },
  ];
  const out = new RenderBatcher().batch(items, { textures: [texA, texB] });
  assert.equal(out.drawCalls, 3);
  assert.deepEqual(out.batches.map((b) => b.texture), [texA, texB, texA]);
  assert.deepEqual(out.batches.map((b) => b.texturePage), [0, 1, 0]);
  assert.deepEqual(out.batches.map((b) => b.count), [1, 1, 1]);

  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 200, height: 200 });
  const before = gl.state.draws.length;
  gl.clearCallLog();
  r.beginFrame();
  const stats = r.drawPlan({
    instances: out.instances,
    count: out.instanceCount,
    batchesInfo: out.batches,
    textures: [texA, texB],
  });
  r.endFrame();
  assert.equal(stats.drawCalls, 3);
  assert.equal(stats.instanceCount, 3);
  const draws = instancedDrawsSince(gl, before);
  assert.deepEqual(draws.map((d) => fetchAttrib(gl, d, 'aPosSize', 0)[0]), [10, 50, 90]);
  const binds = gl.callsOf('bindTexture').map(([, tex]) => tex).filter((tex) => tex === texA || tex === texB);
  assert.deepEqual(binds, [texA, texB, texA]);
});

test('P1-4 texture handle wrappers unwrap consistently for merge keys and batch texture', () => {
  const texA = { id: 'tex-A' };
  const out = new RenderBatcher().batch([
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, w: 5, h: 5, texture: texA, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, w: 5, h: 5, texture: { texture: texA }, texturePage: 0 },
  ]);
  assert.equal(out.drawCalls, 1, 'handle and wrapped handle share one texture key');
  assert.equal(out.batches[0].texture, texA);
  assert.equal(unwrapTextureHandle({ handle: texA }), texA);
  assert.equal(unwrapTextureHandle({ texture: null, handle: texA }), texA);

  const raw = groupInstances([
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, w: 5, h: 5, texture: null, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, w: 5, h: 5, texture: null, texturePage: 1 },
  ]);
  assert.equal(raw.drawCalls, 2);
  assert.deepEqual(raw.batches.map((b) => b.texturePage), [0, 1]);
  assert.equal(raw.batches[0].texture, null);
});

test('P1-4 empty texture wrappers { texture: null } fall through to page lookup and never merge pages', () => {
  const texA = { id: 'A' };
  const texB = { id: 'B' };
  const out = new RenderBatcher().batch([
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, w: 5, h: 5, texture: { texture: null }, texturePage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 10, w: 5, h: 5, texture: { handle: null }, texturePage: 1 },
  ], { textures: [texA, texB] });
  assert.equal(out.drawCalls, 2);
  assert.deepEqual(out.batches.map((b) => b.texture), [texA, texB]);
  assert.deepEqual(out.batches.map((b) => b.texturePage), [0, 1]);
  assert.equal(unwrapTextureHandle({ texture: null }), null);
  assert.equal(unwrapTextureHandle({ handle: null }), null);
});

// ---------------------------------------------------------------------------
// P1-5: numeric texturePages must never be treated as handles
// ---------------------------------------------------------------------------

test('P1-5 numeric texturePages arrays are never used as texture handles', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
  gl.clearCallLog();
  r.beginFrame();
  assert.throws(
    () => r.drawPlan({ instances: texturedInstance(2), count: 1, texturePages: [2, 5] }),
    (err) => err instanceof Error && err.code === RENDER_ERROR_CODES.TEXTURE_MISSING && err.page === 2,
  );
  assert.equal(gl.callsOf('bindTexture').length, 0, 'no bindTexture call with numeric/null handle');
  assert.equal(gl.state.invalidTextureBinds, undefined);
  assert.throws(
    () => r.drawPlan({ instances: texturedInstance(1), count: 1, texturePages: [2, 5] }),
    (err) => err.code === RENDER_ERROR_CODES.TEXTURE_MISSING && err.page === 1,
  );
  r.endFrame();
});

test('P1-5 invalid numeric or null entries in texture tables are rejected instead of bound', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
  gl.clearCallLog();
  r.beginFrame();
  assert.throws(
    () => r.drawPlan({ instances: texturedInstance(2), count: 1, textures: [10, 20, 30] }),
    (err) => err.code === RENDER_ERROR_CODES.TEXTURE_MISSING && err.page === 2,
  );
  assert.throws(
    () => r.drawPlan({ instances: texturedInstance(0), count: 1, textures: [null, undefined] }),
    (err) => err.code === RENDER_ERROR_CODES.TEXTURE_MISSING && err.page === 0,
  );
  assert.equal(gl.state.invalidTextureBinds, undefined);
  assert.equal(gl.callsOf('bindTexture').length, 0);
  r.endFrame();

  const gl2 = createMockGL2();
  const r2 = createWebGL2Renderer({ gl: gl2, width: 100, height: 100, missingTexturePolicy: 'skip' });
  gl2.clearCallLog();
  r2.beginFrame();
  const stats = r2.drawPlan({ instances: texturedInstance(2), count: 1, texturePages: [2, 5] });
  r2.endFrame();
  assert.equal(stats.drawCalls, 0);
  assert.equal(stats.missingTextures, 1);
  assert.equal(stats.skippedBatches, 1);
  assert.equal(gl2.state.invalidTextureBinds, undefined);
  assert.equal(gl2.callsOf('bindTexture').filter(([, tex]) => tex !== null && tex !== undefined).length, 0, 'no texture handle bound for skipped batch');

  // Untextured kinds ignore texturePages entirely.
  const gl3 = createMockGL2();
  const r3 = createWebGL2Renderer({ gl: gl3, width: 100, height: 100 });
  const box = makeRawInstances([{ kind: RENDER_KIND.BOX, x: 0, y: 0, w: 10, h: 10 }]);
  r3.beginFrame();
  const boxStats = r3.drawPlan({ instances: box, count: 1, texturePages: [2, 5] });
  r3.endFrame();
  assert.equal(boxStats.drawCalls, 1);
});

test('P1-5 textureBindings supports Map, { get(page) }, array, plain object and function forms', () => {
  const tex2 = { id: 'page-2' };
  const tables = [
    new Map([[2, tex2]]),
    { get: (page) => (page === 2 ? { handle: tex2 } : undefined) },
    { 2: { texture: tex2 } },
    [null, null, tex2],
    (page) => (page === 2 ? tex2 : null),
  ];
  for (const table of tables) {
    const gl = createMockGL2();
    const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
    gl.clearCallLog();
    r.beginFrame();
    const stats = r.drawPlan({ instances: texturedInstance(2), count: 1, textures: table });
    assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], tex2);
    r.endFrame();
    assert.equal(stats.drawCalls, 1);
    assert.equal(stats.textureBinds, 1);
  }
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
  gl.clearCallLog();
  r.beginFrame();
  r.drawPlan({ instances: texturedInstance(2), count: 1, textureBindings: new Map([[2, tex2]]) });
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], tex2);
  r.endFrame();
});

// ---------------------------------------------------------------------------
// P2-1: resize mid-frame applies uniforms
// ---------------------------------------------------------------------------

test('P2-1 resize mid-frame reapplies uViewport/uDpr uniforms for the next draw', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const box = makeRawInstances([{ kind: 1, x: 0, y: 0, w: 10, h: 10 }]);
  r.beginFrame();
  r.drawPlan({ instances: box, count: 1 });
  gl.clearCallLog();
  r.resize(1200, 900, 1);
  const stats = r.drawPlan({ instances: box, count: 1 });
  assert.ok(gl.callsOf('uniform2f').some(([loc, w, h]) => loc && loc.name === 'uViewport' && w === 1200 && h === 900));
  assert.ok(gl.callsOf('uniform1f').some(([loc, v]) => loc && loc.name === 'uDpr' && v === 1));
  assert.ok(gl.callsOf('uniform1i').length >= 2, 'sampler uniforms reapplied');
  assert.deepEqual(gl.state.uniform_uViewport, [1200, 900]);
  r.endFrame();
  assert.equal(stats.drawCalls, 2, 'frame stats accumulate both draws in the frame');

  gl.clearCallLog();
  r.resize(640, 480, 2);
  r.beginFrame();
  r.drawPlan({ instances: box, count: 1 });
  assert.deepEqual(gl.state.uniform_uViewport, [640, 480]);
  assert.equal(gl.state.uniform_uDpr, 2);
  assert.deepEqual(gl.callsOf('viewport').slice(-1)[0], [0, 0, 1280, 960]);
  r.endFrame();
});

// ---------------------------------------------------------------------------
// P2-4 / M495: raw Float32Array gradTable re-checked once per frame, uploaded
// only when the texel content changes
// ---------------------------------------------------------------------------

test('P2-4 raw Float32Array gradTable re-checks once per frame and uploads only on content change', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
  const rawTable = new Float32Array([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  const instances = makeRawInstances([
    { kind: RENDER_KIND.LINEAR_GRAD, x: 0, w: 10, h: 10, angle: 90, stopBase: 0, stopCount: 2 },
    { kind: RENDER_KIND.LINEAR_GRAD, x: 20, w: 10, h: 10, angle: 90, stopBase: 0, stopCount: 2 },
    { kind: RENDER_KIND.LINEAR_GRAD, x: 40, w: 10, h: 10, angle: 90, stopBase: 0, stopCount: 2 },
  ]);
  const batches = [
    { firstInstance: 0, count: 1 },
    { firstInstance: 1, count: 1 },
    { firstInstance: 2, count: 1 },
  ];
  gl.clearCallLog();
  r.beginFrame();
  const s1 = r.drawPlan({ instances, count: 3, batchesInfo: batches, gradTable: rawTable });
  assert.equal(s1.drawCalls, 3);
  assert.equal(s1.textureUploads, 1);
  assert.equal(gl.callsOf('texSubImage2D').length, 1);

  r.drawPlan({ instances, count: 2, batchesInfo: batches.slice(0, 2), gradTable: rawTable });
  assert.equal(gl.callsOf('texSubImage2D').length, 1, 'second drawPlan in same frame reuses checked table');
  r.endFrame();

  gl.clearCallLog();
  r.beginFrame();
  const s2 = r.drawPlan({ instances, count: 3, batchesInfo: batches, gradTable: rawTable });
  assert.equal(s2.textureUploads, 0, 'next frame re-checks raw table and skips unchanged content');
  assert.equal(gl.callsOf('texSubImage2D').length, 0, 'unchanged raw table issues no upload');
  r.endFrame();

  // Same reference mutated in place: the next frame's re-check must observe the
  // new texel words and upload exactly once.
  rawTable[0] = 0.25;
  gl.clearCallLog();
  r.beginFrame();
  const s2b = r.drawPlan({ instances, count: 3, batchesInfo: batches, gradTable: rawTable });
  assert.equal(s2b.textureUploads, 1, 'mutated raw table content uploads after re-check');
  assert.equal(gl.callsOf('texSubImage2D').length, 1);
  r.endFrame();

  const otherTable = new Float32Array([0, 1, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 0, 0]);
  gl.clearCallLog();
  r.beginFrame();
  const s3 = r.drawPlan({
    instances,
    count: 2,
    batchesInfo: [
      { firstInstance: 0, count: 1, gradTable: rawTable },
      { firstInstance: 1, count: 1, gradTable: otherTable },
    ],
  });
  assert.equal(s3.textureUploads, 1, 'unchanged raw table dedupes while the new table uploads once');
  assert.equal(gl.callsOf('texSubImage2D').length, 1);
  r.endFrame();
});

// ---------------------------------------------------------------------------
// P2-5: shared-context state hygiene, scissor origin, program ownership
// ---------------------------------------------------------------------------

test('P2-5 beginFrame resets blend equation, color mask and STENCIL_TEST; endFrame restores previous context state', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const otherVao = gl.createVertexArray();
  const otherBuf = gl.createBuffer();
  const otherProg = gl.createProgram();
  const texX = gl.createTexture();
  const texY = gl.createTexture();
  const texA = { id: 'tex-A' };
  gl.bindVertexArray(otherVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, otherBuf);
  gl.useProgram(otherProg);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texX);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, texY);
  gl.activeTexture(gl.TEXTURE1);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  gl.blendEquation(gl.MAX);
  gl.colorMask(false, false, false, false);
  gl.viewport(0, 0, 100, 100);

  r.beginFrame();
  assert.equal(gl.state.boundVao, r.vao);
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false);
  assert.equal(gl.state.enabledCaps.has(gl.DEPTH_TEST), false);
  assert.equal(gl.state.enabledCaps.has(gl.BLEND), true);
  assert.equal(gl.state.blendEquation, gl.FUNC_ADD);
  assert.deepEqual(gl.callsOf('blendEquation').pop(), [gl.FUNC_ADD]);
  assert.deepEqual(gl.state.colorMask, [true, true, true, true]);
  assert.deepEqual(gl.callsOf('colorMask').pop(), [true, true, true, true]);
  r.drawPlan({ instances: texturedInstance(0), count: 1, textures: [texA] });
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], texA);
  r.endFrame();

  assert.equal(gl.state.boundVao, otherVao);
  assert.equal(gl.state.arrayBuffer, otherBuf);
  assert.equal(gl.state.currentProgram, otherProg);
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE1);
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE0)[gl.TEXTURE_2D], texX);
  assert.equal(gl.state.textureUnits.get(gl.TEXTURE1)[gl.TEXTURE_2D], texY);
  assert.deepEqual(gl.state.viewport, [0, 0, 100, 100]);
  assert.deepEqual(gl.state.colorMask, [false, false, false, false]);
  assert.equal(gl.state.blendEquation, gl.MAX);
  assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), true);
  assert.equal(gl.state.enabledCaps.has(gl.DEPTH_TEST), true);
  assert.equal(gl.state.enabledCaps.has(gl.BLEND), false);
});

test('P2-5 scissor converts top-left CSS y to GL bottom-left window coordinates', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  gl.clearCallLog();
  r.beginFrame();
  r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1, scissor: [0, 50, 100, 100] }],
  });
  assert.deepEqual(gl.callsOf('scissor').pop(), [0, 450, 100, 100]);
  r.endFrame();

  const gl2 = createMockGL2();
  const r2 = createWebGL2Renderer({ gl: gl2, width: 400, height: 300, dpr: 2 });
  gl2.clearCallLog();
  r2.beginFrame();
  r2.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1, scissor: [10, 20, 30, 40] }],
  });
  assert.deepEqual(gl2.callsOf('scissor').pop(), [20, 480, 60, 80]);
  r2.endFrame();
});

test('P2-5 dispose only deletes owned programs and all gradient texture states', () => {
  const gl = createMockGL2();
  const extProg = gl.createProgram();
  const rExt = createWebGL2Renderer({ gl, width: 10, height: 10, program: extProg });
  gl.clearCallLog();
  rExt.dispose();
  assert.equal(extProg.deleted, undefined);
  assert.equal(gl.callsOf('deleteProgram').length, 0);

  const gl2 = createMockGL2();
  const rOwn = createWebGL2Renderer({ gl: gl2, width: 10, height: 10 });
  const ownProg = rOwn.program;
  const rawTable = new Float32Array([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  const instances = makeRawInstances([{ kind: RENDER_KIND.LINEAR_GRAD, w: 10, h: 10, angle: 90, stopBase: 0, stopCount: 2 }]);
  rOwn.beginFrame();
  rOwn.drawPlan({ instances, count: 1, gradTable: rawTable });
  rOwn.endFrame();
  const gradTexCount = gl2.callsOf('createTexture').length;
  rOwn.dispose();
  assert.equal(ownProg.deleted, true);
  assert.equal(gl2.callsOf('deleteTexture').length, gradTexCount, 'default + cached grad textures deleted');
});

// ---------------------------------------------------------------------------
// P2-6: allocation reuse and buffer copy semantics
// ---------------------------------------------------------------------------

test('P2-6 stats, lastFrame snapshots and _lastClip are reused without steady-state object churn', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 100, height: 100 });
  const statsRef = r._stats;
  const clipRef = r._lastClip;
  const inst = makeRawInstances([{ kind: 1, w: 10, h: 10, clipRect: [0, 0, 50, 50] }]);
  r.beginFrame();
  r.drawPlan({ instances: inst, count: 1 });
  const f0 = r.endFrame();
  assert.equal(r._stats, statsRef);
  assert.equal(r._lastClip, clipRef);
  r.beginFrame();
  r.drawPlan({ instances: inst, count: 1 });
  const f1 = r.endFrame();
  assert.notEqual(f0, f1, 'consecutive frames use different snapshot objects');
  assert.equal(f0.instanceCount, 1);
  assert.equal(f1.instanceCount, 1);
  assert.equal(f0.clipChanges, 0);
  assert.equal(f1.clipChanges, 0);
  assert.equal(r.getStats(), f1);
  r.beginFrame();
  const f2 = r.endFrame();
  assert.equal(f2, f0, 'double-buffered lastFrame views alternate without allocation');
});

test('P2-6 RenderBatcher copies typed-array views via subarray set without mutating caller view', () => {
  const backing = new Float32Array(12 * INSTANCE_STRIDE_FLOATS);
  const sub = backing.subarray(3 * INSTANCE_STRIDE_FLOATS, 8 * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < 5; i += 1) writeRenderInstance(sub, i, { kind: 1, x: 100 + i, w: 5, h: 5 });
  const b = new RenderBatcher({ initialCapacity: 4 });
  const res = b.batch(sub, 4);
  assert.equal(res.instanceCount, 4);
  assert.equal(res.instances[0], 100);
  assert.equal(res.instances[3 * INSTANCE_STRIDE_FLOATS], 103);
  assert.equal(sub.byteOffset, 3 * INSTANCE_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT);
  assert.equal(backing[0], 0);
});

test('P2-6 helper exports are reachable from index (flags, shadow encoding, texture kind predicate)', () => {
  assert.equal(typeof resolveShadowEncoding, 'function');
  assert.equal(typeof sanitizeInstanceFlags, 'function');
  assert.equal(typeof unwrapTextureHandle, 'function');
  assert.equal(typeof isTexturedRenderKind, 'function');
  assert.equal(INSTANCE_FLAGS.GLYPH_RGBA, 32);
  assert.equal(isTexturedRenderKind(RENDER_KIND.GLYPH), true);
  assert.equal(isTexturedRenderKind(RENDER_KIND.LINEAR_GRAD), false);
  assert.ok(RENDER_ERROR_CODES.TEXTURE_MISSING);
});
