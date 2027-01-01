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
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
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

const ATTRIB_LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const ATTRIB_OFF = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.offsetFloats]));

function fetchAttrib(draw, name, instanceIndex) {
  return fetchInstancedAttribute(draw, ATTRIB_LOC[name], instanceIndex);
}

function instancedDrawsSince(gl, fromIndex) {
  return gl.state.draws.slice(fromIndex).filter((d) => d.type === 'drawArraysInstanced');
}

function makeLegacyRadialItem(overrides = {}) {
  const gradient = overrides.gradient || {
    kind: 'radial',
    radius: 40,
    stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
  };
  return {
    kind: RENDER_KIND.RADIAL_GRAD,
    role: 'gradient',
    nodeId: overrides.nodeId !== undefined ? overrides.nodeId : 7,
    rect: (overrides.rect || [0, 0, 200, 100]).slice(),
    radius: overrides.radius !== undefined ? overrides.radius.slice() : [0, 0, 0, 0],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    textureRef: null,
    texOrAtlasPage: 0,
    glyphUvs: null,
    uvRect: null,
    auxHandle: -1,
    flags: 0,
    opacity: 1,
    extra: (overrides.extra || [2, 1, 0, 40]).slice(),
    gradient,
  };
}

// ---------------------------------------------------------------------------
// R2-P1 (M153): legacy M520 radial plan layout fails closed; canonical and
// non-plan radial specs keep their radii. No producer emits the legacy
// extra=[stopCount, opacity, ?, radius] layout without stopBase any more.
// ---------------------------------------------------------------------------

test('R2-P1 legacy radial plan item fails closed instead of resolving radius from gradient.radius / extra[3]', () => {
  assert.equal(RENDER_KIND.RADIAL_GRAD, 3);
  const item = makeLegacyRadialItem();
  assert.equal(item.kind, 3);
  assert.deepEqual(item.radius, [0, 0, 0, 0]);
  assert.deepEqual(item.extra, [2, 1, 0, 40]);
  assert.equal(item.gradient.radius, 40);

  assert.throws(
    () => createInstanceFields(item, new GradientTableBuilder({ initialTexels: 16 })),
    /legacy M520 gradient plan item rejected/,
  );
  assert.throws(() => groupInstances([item], undefined, {}), /legacy M520 gradient plan item rejected/);
  assert.throws(() => new RenderBatcher().batch([item]), /legacy M520 gradient plan item rejected/);

  const fromExtraOnly = makeLegacyRadialItem({
    gradient: {
      kind: 'radial',
      stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    },
  });
  assert.throws(
    () => createInstanceFields(fromExtraOnly, new GradientTableBuilder({ initialTexels: 16 })),
    /legacy M520 gradient plan item rejected/,
  );
});

test('R2-P1 canonical radial items and non-plan radial specs keep their radii', () => {
  const builder = new GradientTableBuilder({ initialTexels: 16 });
  const stops = [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }];
  const stopBase = builder.addStops(stops);
  const canonical = makeLegacyRadialItem({
    extra: [55, 33, 7, -3],
    gradient: { kind: 'radial', stops, stopBase, stopCount: 2 },
  });
  canonical.flags = 0;
  const canonicalFields = createInstanceFields(canonical, builder);
  assert.deepEqual(canonicalFields.aExtra, [55, 33, 7, -3], 'canonical radial extra [rx,ry,cx,cy] is preserved');
  assert.deepEqual(canonicalFields.aUVRect, [stopBase, 2, 0, 0]);

  const nonPlan = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD,
    x: 0,
    y: 0,
    w: 200,
    h: 100,
    radius: [0, 0, 0, 0],
    gradient: {
      kind: 'radial',
      radius: 40,
      stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
    },
  }, new GradientTableBuilder({ initialTexels: 16 }));
  assert.deepEqual(nonPlan.aExtra, [40, 40, 0, 0], 'non-plan spec with array border-radius still uses gradient.radius');

  // groupInstances / RenderBatcher keep working for the canonical item.
  const grouped = groupInstances([canonical], undefined, {});
  assert.deepEqual(
    Array.from(grouped.instances.slice(ATTRIB_OFF.aExtra, ATTRIB_OFF.aExtra + 4)),
    [55, 33, 7, -3],
    'groupInstances packs the canonical radial item',
  );
  const batched = new RenderBatcher().batch([canonical]);
  assert.deepEqual(
    Array.from(batched.instances.slice(ATTRIB_OFF.aExtra, ATTRIB_OFF.aExtra + 4)),
    [55, 33, 7, -3],
    'RenderBatcher.batch packs the canonical radial item',
  );
});

test('R2-P1 drawPlan repack of legacy radial plan item fails closed (M153)', () => {
  const item = makeLegacyRadialItem();
  const plan = {
    items: [item],
    itemCount: 1,
    texturePages: [0],
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 },
  };
  // Packed buffer carries the raw legacy extra verbatim, like M520 packRenderPlan.
  const packedBuffer = new Float32Array(INSTANCE_STRIDE_FLOATS);
  const packed = {
    buffer: packedBuffer,
    instanceCount: 1,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    byteLength: packedBuffer.byteLength,
    floatLength: packedBuffer.length,
  };

  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const before = gl.state.draws.length;
  assert.throws(
    () => r.drawPlan(plan, packed, { viewport: plan.viewport }),
    /legacy M520 gradient plan item rejected/,
  );
  assert.equal(instancedDrawsSince(gl, before).length, 0, 'no instance drawn for the rejected legacy radial item');
});

// ---------------------------------------------------------------------------
// R2-P2-1 / P2-2: shared-context scissor box and alpha blend restoration
// ---------------------------------------------------------------------------

test('R2-P2 scissor box and blendFuncSeparate alpha state are restored on endFrame', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });

  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(5, 6, 50, 60);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  r.beginFrame();
  r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1, scissor: [0, 50, 100, 100] }],
  });
  assert.deepEqual(gl.callsOf('scissor').pop(), [0, 450, 100, 100], 'batch scissor applied');
  r.endFrame();

  assert.deepEqual(gl.state.scissor, [5, 6, 50, 60], 'scissor box restored');
  assert.equal(gl.state.enabledCaps.has(gl.SCISSOR_TEST), true, 'SCISSOR_TEST enable state restored');
  assert.ok(gl.callsOf('scissor').some((a) => a[0] === 5 && a[1] === 6 && a[2] === 50 && a[3] === 60), 'scissor restore call recorded');
  assert.deepEqual(
    gl.state.blendFunc,
    [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
    'alpha blend factors restored via separate state, not clobbered by blendFunc',
  );
  const separateCalls = gl.callsOf('blendFuncSeparate');
  assert.deepEqual(
    separateCalls[separateCalls.length - 1],
    [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA],
    'endFrame restores with blendFuncSeparate',
  );
  assert.equal(gl.state.blendEquationAlpha, gl.FUNC_ADD, 'alpha blend equation restored');
});

// ---------------------------------------------------------------------------
// R2-P2-3: stop entry nullish precedence and tuple orders
// ---------------------------------------------------------------------------

test('R2-P2 stop entries fall through null position keys and accept both tuple orders', () => {
  const nullOffset = normalizeStops([{ color: '#000000', offset: null, position: 0.3 }, { color: '#ffffff', offset: 1 }]);
  assert.equal(nullOffset[0].pos, 0.3, 'null offset falls through to position');
  assert.deepEqual(nullOffset[0].color, [0, 0, 0, 1]);

  const nullPos = normalizeStops([{ color: '#000000', pos: null, offset: 0.2 }, { color: '#ffffff', pos: 1 }]);
  assert.equal(nullPos[0].pos, 0.2, 'null pos falls through to offset');

  const posFirst = normalizeStops([[0.25, [1, 0, 0, 1]], [0.75, '#00ff00']]);
  assert.deepEqual(posFirst.map((s) => s.pos), [0.25, 0.75], '[pos, color] tuples accepted');
  assert.deepEqual(posFirst[0].color, [1, 0, 0, 1]);
  assert.deepEqual(posFirst[1].color, [0, 1, 0, 1]);

  const colorFirst = normalizeStops([[[1, 0, 0, 1], 0.25], ['#00ff00', 0.75]]);
  assert.deepEqual(colorFirst.map((s) => s.pos), [0.25, 0.75], '[color, pos] tuples still accepted');
});
