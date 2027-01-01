// M37: render hot-path optimizations — batch building, instance preparation,
// clipping and draw-call generation.
//
// Pins the optimizations while proving byte/stats parity with the pre-M37
// semantics:
// - groupInstances array-spec path is linear (single expansion pass, inline
//   meta alignment) and byte-identical to the reference expansion writer;
// - RenderBatcher.push / groupInstances / _repackLegacyPlanItems run
//   expandShadowSpecs once per spec;
// - createInstanceFields hoisted helpers keep origin/gradient/outline
//   packing byte-identical;
// - renderer stencil clip-shape cache + stencil-clip pre-normalized geometry
//   + flatten/bbox memo keep GL draw/stats parity, restore ambient state and
//   never leak shared arrays through public descriptors;
// - the draw-loop scan hints produce identical draw calls/stats vs the
//   unhinted scan path.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});
import {
  RenderBatcher,
  GradientTableBuilder,
  ClipShapeTableBuilder,
  groupInstances,
  writeRenderInstance,
  createInstanceFields,
  expandShadowSpecs,
  normalizeResolvedClipShape,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import {
  createStencilClipStack,
  normalizeClipShape,
  triangulateSimplePolygon,
  STENCIL_CLIP_PRE_NORMALIZED,
} from '../../src/air-render/stencil-clip.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const STRIDE = INSTANCE_STRIDE_FLOATS;
const CLIP_OFFSET = 23; // aParams.w flags offset

function mixedSpecs(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const m = i % 6;
    if (m === 0) {
      out.push({ kind: RENDER_KIND.BOX, rect: [i, 0, 10, 10], color: [0.2, 0.3, 0.4, 1], borderWidth: 1, borderColor: [0, 0, 0, 1] });
    } else if (m === 1) {
      out.push({ kind: RENDER_KIND.BOX, rect: [i, 0, 10, 10], color: '#ff8800', boxShadow: [{ x: 1, y: 2, blur: 3, spread: 0, color: 'rgba(0, 0, 0, 0.5)' }] });
    } else if (m === 2) {
      out.push({ kind: RENDER_KIND.GLYPH, rect: [i, 0, 20, 20], color: [1, 1, 1, 1], uvRect: [0, 0, 1, 1], textStroke: { width: 1.5, color: '#000' } });
    } else if (m === 3) {
      out.push({ kind: RENDER_KIND.BOX, rect: [i, 0, 10, 10], color: [1, 0, 0, 1], outline: { width: 2, color: '#0f0', offset: 1 } });
    } else if (m === 4) {
      out.push({
        kind: RENDER_KIND.BOX,
        rect: [i, 0, 10, 10],
        color: [0.5, 0.5, 0.5, 1],
        resolvedClipPath: { type: 'inset', rect: { x: 0, y: 0, w: 10, h: 10 }, round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] } },
      });
    } else {
      out.push({ kind: RENDER_KIND.LINEAR_GRAD, rect: [i, 0, 20, 20], angle: 90, stops: [[1, 0, 0, 1, 0], [0, 0, 1, 1, 1]] });
    }
  }
  return out;
}

// Reference: expandShadowSpecs once per spec, then write each expanded item
// with writeRenderInstance into a fresh buffer/builders (pre-M37 semantics).
function writeReference(specs) {
  const gradBuilder = new GradientTableBuilder();
  const clipBuilder = new ClipShapeTableBuilder();
  const expansions = [];
  let expandedCount = 0;
  for (const spec of specs) {
    const expansion = expandShadowSpecs(spec);
    expansions.push(expansion);
    expandedCount += expansion.length;
  }
  const data = new Float32Array(expandedCount * STRIDE);
  let index = 0;
  for (const expansion of expansions) {
    for (const item of expansion) {
      writeRenderInstance(data, index, item, gradBuilder, clipBuilder);
      index += 1;
    }
  }
  return {
    data,
    count: index,
    gradTable: gradBuilder.build(),
    clipTable: clipBuilder.build(),
  };
}

function bytesOf(view) {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

function snapshotAmbient(gl) {
  return {
    colorMask: gl.state.colorMask.slice(),
    caps: [...gl.state.enabledCaps].sort((a, b) => a - b),
    scissor: gl.state.scissor ? gl.state.scissor.slice() : null,
    stencilMask: gl.state.stencilMask,
    stencilFunc: { ...gl.state.stencilFunc },
    stencilOp: { ...gl.state.stencilOp },
  };
}

function setAmbient(gl) {
  gl.enable(gl.BLEND);
  gl.colorMask(true, false, true, false);
  gl.scissor(3, 4, 50, 60);
}

test('M37 groupInstances array path is linear and byte-identical to the reference expansion writer', () => {
  const specs = mixedSpecs(240);
  const reference = writeReference(specs);
  const grouped = groupInstances(specs);
  assert.equal(grouped.instanceCount, reference.count);
  assert.equal(grouped.count, reference.count);
  // 40 groups of 6 specs: the shadow/outline/stroke specs each add one copy
  // (m1 boxShadow, m2 textStroke pair, m3 outline band) → 240 + 120 = 360.
  assert.equal(grouped.instanceCount, 360, 'shadow/stroke/outline specs each write one extra copy');
  assert.equal(
    Buffer.compare(bytesOf(grouped.instances.subarray(0, grouped.instanceCount * STRIDE)), bytesOf(reference.data)),
    0,
    'packed instance bytes match the reference writer',
  );
  assert.equal(grouped.gradTable.stopCount, reference.gradTable.stopCount);
  assert.equal(Buffer.compare(bytesOf(grouped.gradTable.data), bytesOf(reference.gradTable.data)), 0, 'gradient table matches');
  assert.equal(grouped.clipTable.shapeCount, reference.clipTable.shapeCount);
  assert.equal(Buffer.compare(bytesOf(grouped.clipTable.data), bytesOf(reference.clipTable.data)), 0, 'clip table matches');
});

test('M37 groupInstances linear-time guard: 3000 mixed specs with shadows/outline/strokes stay fast', () => {
  const specs = mixedSpecs(3000);
  const t0 = Date.now();
  const grouped = groupInstances(specs);
  const elapsed = Date.now() - t0;
  assert.equal(grouped.instanceCount, 4500, '500 groups of 6 specs: 3000 + 500*3 expanded copies');
  assert.ok(elapsed < 4000, `groupInstances(3000 specs) took ${elapsed}ms (quadratic scan suspected)`);
});

test('M37 RenderBatcher.batch matches groupInstances and the reference writer byte-for-byte', () => {
  const specs = mixedSpecs(120);
  const reference = writeReference(specs);
  const batched = new RenderBatcher().batch(specs);
  const grouped = groupInstances(specs);
  assert.equal(batched.instanceCount, reference.count);
  assert.equal(grouped.instanceCount, reference.count);
  assert.equal(
    Buffer.compare(bytesOf(batched.instances.subarray(0, batched.count * STRIDE)), bytesOf(reference.data)),
    0,
    'RenderBatcher bytes match the reference',
  );
  assert.equal(
    Buffer.compare(bytesOf(grouped.instances.subarray(0, grouped.count * STRIDE)), bytesOf(batched.instances.subarray(0, batched.count * STRIDE))),
    0,
    'groupInstances bytes match RenderBatcher',
  );
  assert.equal(batched.drawCalls, grouped.drawCalls, 'batch grouping parity');
  assert.deepEqual(
    batched.batches.map((b) => [b.firstInstance, b.count, b.kind, b.hasGradient, b.hasClipPath]),
    grouped.batches.map((b) => [b.firstInstance, b.count, b.kind, b.hasGradient, b.hasClipPath]),
  );
  assert.equal(batched.gradTable.stopCount, reference.gradTable.stopCount);
  assert.equal(Buffer.compare(bytesOf(batched.gradTable.data), bytesOf(reference.gradTable.data)), 0);
  assert.equal(batched.clipTable.shapeCount, reference.clipTable.shapeCount);
  assert.equal(Buffer.compare(bytesOf(batched.clipTable.data), bytesOf(reference.clipTable.data)), 0);
});

test('M37 expandShadowSpecs runs once per spec in RenderBatcher.push, groupInstances and legacy repack', () => {
  function countingSpec() {
    let reads = 0;
    const spec = { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1] };
    Object.defineProperty(spec, 'boxShadow', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return [{ x: 1, y: 1, blur: 2, color: '#000' }];
      },
    });
    return { spec, reads: () => reads };
  }

  const baseline = countingSpec();
  const baseExpansion = expandShadowSpecs(baseline.spec);
  assert.equal(baseExpansion.length, 2, 'shadow copy + fill');
  const perExpand = baseline.reads();
  assert.ok(perExpand > 0, 'getter observed the single expandShadowSpecs pass');

  const pushed = countingSpec();
  new RenderBatcher().batch([pushed.spec]);
  assert.equal(pushed.reads(), perExpand, 'RenderBatcher.push expands once per spec');

  const grouped = countingSpec();
  groupInstances([grouped.spec]);
  assert.equal(grouped.reads(), perExpand, 'groupInstances expands once per spec');

  const repacked = countingSpec();
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl });
  try {
    const out = renderer._repackLegacyPlanItems([repacked.spec], null, undefined);
    assert.equal(out.instanceCount, 2, 'repack writes shadow copy + fill');
    assert.equal(repacked.reads(), perExpand, 'legacy repack expands once per item');
  } finally {
    renderer.dispose();
  }
});

test('M37 legacy repack output matches the reference writer', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl });
  try {
    // Exclude the resolvedClipPath items: the legacy repack applies its
    // documented M788/M1415 clip inheritance to later overlapping items,
    // which the plain reference writer intentionally does not model.
    const items = mixedSpecs(36).filter((_spec, i) => i % 6 !== 4);
    const reference = writeReference(items);
    const repacked = renderer._repackLegacyPlanItems(items, null, undefined);
    assert.equal(repacked.instanceCount, reference.count);
    assert.equal(
      Buffer.compare(bytesOf(repacked.data.subarray(0, repacked.instanceCount * STRIDE)), bytesOf(reference.data)),
      0,
      'repacked buffer prefix is byte-identical to the reference',
    );
    assert.equal(reference.clipTable.shapeCount, 0, 'reference has no clip shapes without resolvedClipPath items');
    assert.equal(repacked.clipTable, undefined, 'repack returns the plan clip table when none was interned');
    assert.equal(repacked.gradTable.stopCount, reference.gradTable.stopCount);
    assert.equal(Buffer.compare(bytesOf(repacked.gradTable.data), bytesOf(reference.gradTable.data)), 0);
  } finally {
    renderer.dispose();
  }
});

test('M37 createInstanceFields hoisted helpers keep origin tokens and gradient slots byte-identical', () => {
  // Origin token matrix (M712/M1392 semantics preserved by module-level
  // helpers). aMatLoc2 is [tx, ty, originX, originY].
  const rect = [10, 20, 100, 50];
  const originCases = [
    ['bottom center', [0, 0, 50, 50]],
    ['top left', [0, 0, 0, 0]],
    ['right bottom', [0, 0, 100, 50]],
    [['25%', '75%'], [0, 0, 25, 37.5]],
    [{ x: 'right' }, [0, 0, 100, 25]],
    [{ x: 12, y: '50%' }, [0, 0, 12, 25]],
    [undefined, [0, 0, 0, 0]],
  ];
  for (const [origin, expected] of originCases) {
    const fields = createInstanceFields({ kind: RENDER_KIND.BOX, rect, origin });
    assert.deepEqual(fields.aMatLoc2, expected, `origin ${JSON.stringify(origin)}`);
  }
  // originX/originY fallbacks (no origin token) stay verbatim.
  const fallback = createInstanceFields({ kind: RENDER_KIND.BOX, rect, originX: 7, originY: 9 });
  assert.deepEqual(fallback.aMatLoc2, [0, 0, 7, 9]);

  // Gradient slot resolution via the hoisted resolveGradientStopsFor: inline
  // stops intern once and prepacked slot/stopBase pass through unchanged.
  const builder = new GradientTableBuilder();
  const linear = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [0, 0, 100, 20],
    angle: 90,
    borderWidth: 3,
    stops: [[1, 0, 0, 1, 0], [0, 1, 0, 1, 1]],
  }, builder);
  assert.deepEqual(linear.aExtra, [90, 0, 2, 3]);
  assert.deepEqual(linear.aUVRect, [0, 0, 1, 1]);

  const radial = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD,
    rect: [0, 0, 40, 40],
    stops: [{ color: '#00f', pos: 0 }, { color: '#0f0', pos: 1 }],
  }, builder);
  assert.equal(radial.aUVRect[0], 2, 'radial stopBase appends after the first gradient');
  assert.equal(radial.aUVRect[1], 2);
  assert.deepEqual(radial.aExtra, [20, 20, 0, 0]);
  assert.equal(builder.stopCount, 4);

  const prepacked = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [0, 0, 10, 10],
    aExtra: [45, 6, 3, 1],
  }, builder);
  assert.deepEqual(prepacked.aExtra, [45, 6, 3, 1], 'explicit aExtra passes through verbatim');
  assert.equal(builder.stopCount, 4, 'explicit packing interns nothing');
});

function clippedInstancesFixture() {
  const clipBuilder = new ClipShapeTableBuilder();
  const slotPoly = clipBuilder.addShape({
    type: 'polygon',
    fillRule: 'nonzero',
    points: [[5, 5], [60, 5], [60, 60], [30, 80], [5, 40]],
  });
  const slotInset = clipBuilder.addShape({
    type: 'inset',
    rect: { x: 2, y: 3, w: 40, h: 50 },
    round: { horizontal: [4, 4, 4, 4], vertical: [4, 4, 4, 4] },
  });
  const clipTable = clipBuilder.build();
  const count = 96;
  const data = new Float32Array(count * STRIDE);
  // Pattern: clipped pairs/runs alternate with unclipped runs so both the
  // run-splitting and the clip-cache paths are exercised.
  const pattern = ['p', 'p', 'u', 'u', 'i', 'u', 'p', 'u', 'i', 'i', 'u', 'p'];
  let clippedCount = 0;
  let runs = 0;
  let clippedRuns = 0;
  let prevClipped = null;
  let prevSlot = null;
  for (let i = 0; i < count; i += 1) {
    const token = pattern[i % pattern.length];
    const spec = { kind: RENDER_KIND.BOX, rect: [i * 3, 2, 12, 12], color: [0.25, 0.5, 0.75, 1] };
    let clipped = false;
    let slot = -1;
    if (token === 'p') {
      clipped = true;
      slot = slotPoly;
      clippedCount += 1;
    } else if (token === 'i') {
      clipped = true;
      slot = slotInset;
      clippedCount += 1;
    }
    if (clipped) spec.clipSlot = slot;
    writeRenderInstance(data, i, spec, null, clipBuilder);
    if (i === 0 || clipped !== prevClipped || (clipped && slot !== prevSlot)) {
      runs += 1;
      if (clipped) clippedRuns += 1;
    }
    prevClipped = clipped;
    prevSlot = slot;
  }
  return { data, count, clipTable, clippedCount, runs, clippedRuns, slotPoly, slotInset };
}

test('M37 renderer stencil clip shape cache: identity, pre-normalized geometry, content reuse and version invalidation', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl });
  try {
    const clipBuilder = new ClipShapeTableBuilder();
    const slot = clipBuilder.addShape({
      type: 'polygon',
      fillRule: 'nonzero',
      points: [[5, 5], [60, 5], [60, 60], [30, 80], [5, 40]],
    });
    const descriptor = clipBuilder.build();
    const first = renderer._stencilShapeForSlot(descriptor, slot);
    const second = renderer._stencilShapeForSlot(descriptor, slot);
    assert.equal(second, first, 'same table/version/slot returns the cached shape object');
    assert.equal(first.kind, 'polygon');
    assert.equal(first.fillRule, 'nonzero');
    const normalized = first[STENCIL_CLIP_PRE_NORMALIZED];
    assert.ok(normalized, 'cached shape carries pre-normalized geometry');
    assert.deepEqual(normalized, normalizeClipShape(first), 'pre-normalized geometry matches normalizeClipShape');
    assert.equal(normalized.triangles.length, 3, '5-point convex polygon triangulates to 3 triangles');

    // Same clip content in a different table object hits the content cache.
    const otherBuilder = new ClipShapeTableBuilder();
    const otherSlot = otherBuilder.addShape({
      type: 'polygon',
      fillRule: 'nonzero',
      points: [[5, 5], [60, 5], [60, 60], [30, 80], [5, 40]],
    });
    const otherDescriptor = otherBuilder.build();
    const viaContent = renderer._stencilShapeForSlot(otherDescriptor, otherSlot);
    assert.equal(viaContent, first, 'identical clip content reuses the cached shape across table objects');

    // Version bump (reset + new shape) invalidates the slot cache.
    clipBuilder.reset();
    const circleSlot = clipBuilder.addShape({ type: 'circle', center: [20, 30], radius: 15 });
    const afterReset = renderer._stencilShapeForSlot(descriptor, circleSlot);
    assert.notEqual(afterReset, first, 'version bump invalidates the cached slot shape');
    assert.equal(afterReset.kind, 'circle');
    assert.equal(afterReset.cx, 20);
    assert.equal(afterReset.rx, 15);
    assert.ok(afterReset[STENCIL_CLIP_PRE_NORMALIZED], 'new shape is pre-normalized as well');
  } finally {
    renderer.dispose();
  }
});

test('M37 clipped drawPlan: cached geometry keeps draw/stats/ambient parity across frames', () => {
  const fx = clippedInstancesFixture();
  const gl = createMockGL2();
  // M500: builtin-shader instances skip the stencil pass (shader clip), so the
  // stencil mask cache parity assertions run against the custom-program fallback.
  const renderer = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1, program: gl.createProgram() });
  try {
    setAmbient(gl);
    const ambient = snapshotAmbient(gl);
    const batchesInfo = [{ firstInstance: 0, count: fx.count }];
    const maskWrites = () => ({
      subData: gl.callsOf('bufferSubData').filter((call) => call[2] instanceof Float32Array).length,
      data: gl.callsOf('bufferData').filter((call) => call[1] instanceof Float32Array).length,
    });
    const frames = [];
    for (let frame = 0; frame < 3; frame += 1) {
      gl.clearCallLog();
      renderer.beginFrame({ clear: false });
      renderer.drawPlan({ instances: fx.data, count: fx.count, batchesInfo, clipTable: fx.clipTable });
      const stats = renderer.endFrame();
      assert.deepEqual(snapshotAmbient(gl), ambient, `frame ${frame} restores ambient GL state`);
      assert.equal(gl.callsOf('drawArraysInstanced').length, fx.runs, `frame ${frame} emits one draw per clip/page run`);
      const writes = maskWrites();
      assert.equal(writes.subData + writes.data, fx.clippedRuns * 3, `frame ${frame} writes mask geometry exactly 3 times per clipped run (clear + coverage + pop clear)`);
      if (frame > 0) {
        assert.equal(writes.data, 0, `frame ${frame} reuses the retained mask VBO (no bufferData)`);
        assert.equal(writes.subData, fx.clippedRuns * 3, `frame ${frame} refreshes the mask VBO via bufferSubData only`);
      }
      assert.equal(stats.drawCalls, fx.runs);
      assert.equal(stats.instanceCount, fx.count);
      assert.equal(stats.clippedInstances, fx.clippedCount);
      frames.push(stats);
    }
    for (const stats of frames.slice(1)) {
      assert.equal(stats.drawCalls, frames[0].drawCalls);
      assert.equal(stats.instanceCount, frames[0].instanceCount);
      assert.equal(stats.clippedInstances, frames[0].clippedInstances);
      assert.equal(stats.clipChanges, frames[0].clipChanges);
      assert.deepEqual(stats.drawCallsByReason, frames[0].drawCallsByReason);
    }
    assert.equal(renderer._clipStencilContentCache.size, 2, 'content cache holds exactly the two clip shapes');
    const shapes = renderer._clipStencilContentCache;
    assert.ok(shapes.size <= 256);
  } finally {
    renderer.dispose();
  }
});

test('M37 draw-loop scan hint parity: hinted runs generate identical draws and stats as unhinted scans', () => {
  const fx = clippedInstancesFixture();
  function runFrame(withHint) {
    const gl = createMockGL2();
    const renderer = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
    try {
      setAmbient(gl);
      if (!withHint) {
        const original = renderer._drawInstanceRange.bind(renderer);
        renderer._drawInstanceRange = (first, n, uploadData, clipTableRef, program) => original(first, n, uploadData, clipTableRef, program);
      }
      const drawLog = [];
      const origDraw = gl.drawArraysInstanced;
      gl.drawArraysInstanced = (...args) => {
        drawLog.push(args.slice());
        return origDraw(...args);
      };
      renderer.beginFrame({ clear: false });
      renderer.drawPlan({ instances: fx.data, count: fx.count, batchesInfo: [{ firstInstance: 0, count: fx.count }], clipTable: fx.clipTable });
      const stats = renderer.endFrame();
      return {
        stats: {
          drawCalls: stats.drawCalls,
          instanceCount: stats.instanceCount,
          clippedInstances: stats.clippedInstances,
          clipChanges: stats.clipChanges,
          skippedInstances: stats.skippedInstances,
          splitBatches: stats.splitBatches,
          drawCallsByReason: stats.drawCallsByReason,
        },
        draws: drawLog,
        ambient: snapshotAmbient(gl),
      };
    } finally {
      renderer.dispose();
    }
  }
  const hinted = runFrame(true);
  const unhinted = runFrame(false);
  assert.deepEqual(hinted.stats, unhinted.stats, 'stats equal with and without scan hints');
  assert.deepEqual(hinted.draws, unhinted.draws, 'drawArraysInstanced calls identical');
  assert.deepEqual(hinted.ambient, unhinted.ambient, 'ambient restore identical');
});

test('M37 stencil-clip cached geometry: bounded arrays stay private, triangulate override still honored, throws restore', () => {
  // Non-enumerable memo keys must not appear as enumerable normalized fields.
  const shape = { kind: 'polygon', fillRule: 'nonzero', points: [[0, 0], [40, 0], [40, 40], [0, 40]] };
  const normalized = normalizeClipShape(shape);
  assert.deepEqual(Object.keys(normalized).sort(), ['bounds', 'fillRule', 'kind', 'points', 'triangles']);
  assert.equal(normalized.triangles.length, 2);

  // drawClipped returns a bounds copy: mutating it never corrupts cached geometry.
  const pre = normalizeClipShape(shape);
  Object.defineProperty(shape, STENCIL_CLIP_PRE_NORMALIZED, { value: pre, enumerable: false, configurable: true });
  const gl = createMockGL2();
  const draws = [];
  const stack = createStencilClipStack(gl, { drawGeometry: (vertices, mode) => draws.push(vertices.length) });
  const first = stack.drawClipped(shape, () => {});
  assert.equal(first.mode, 'stencil');
  assert.equal(first.triangleCount, 2);
  first.bounds[0] = 9999;
  const second = stack.drawClipped(shape, () => {});
  assert.deepEqual(second.bounds, [0, 0, 40, 40], 'mutating a returned descriptor bounds never leaks into the cached geometry');
  assert.equal(stack.getState().depth, 0);

  // options.triangulate overrides pre-normalized geometry (never bypassed).
  const overrideGl = createMockGL2();
  let overrideCalls = 0;
  const overrideStack = createStencilClipStack(overrideGl, {
    drawGeometry: () => {},
    triangulate: (points) => {
      overrideCalls += 1;
      return triangulateSimplePolygon(points);
    },
  });
  const overrideRes = overrideStack.drawClipped(shape, () => {});
  assert.equal(overrideCalls, 1, 'triangulate override runs for a shape carrying pre-normalized geometry');
  assert.equal(overrideRes.mode, 'stencil');
  assert.equal(overrideRes.triangleCount, 2);
  assert.equal(overrideStack.getState().depth, 0);

  // Throwing content still unwinds and restores ambient state with cached geometry.
  const throwGl = createMockGL2();
  setAmbient(throwGl);
  const throwAmbient = snapshotAmbient(throwGl);
  const throwStack = createStencilClipStack(throwGl, { drawGeometry: () => {} });
  assert.throws(() => throwStack.drawClipped(shape, () => { throw new Error('boom'); }), /boom/);
  assert.equal(throwStack.getState().depth, 0);
  assert.deepEqual(snapshotAmbient(throwGl), throwAmbient);
});

test('M37 writeRenderInstance clip slot handling: inline read preserves outer-then-fields precedence', () => {
  const builder = new ClipShapeTableBuilder();
  const target = new Float32Array(4 * STRIDE);
  const shape = normalizeResolvedClipShape({ type: 'circle', center: [10, 10], radius: 5 });

  // A resolved shape always interns its own slot; an inner clipSlot is only a
  // fallback identity when no shape travels with the spec.
  writeRenderInstance(target, 0, { kind: RENDER_KIND.BOX, rect: [0, 0, 4, 4], resolvedClipPath: shape, fields: { clipSlot: 3 } }, null, builder);
  assert.equal(Math.round(target[0 * STRIDE + 22]), 0, 'resolved shape wins the slot over a prepacked clipSlot');
  assert.ok((Math.round(target[0 * STRIDE + CLIP_OFFSET]) & INSTANCE_FLAGS.CLIP_PATH) !== 0);

  // clipSlot is probed outer then inner before clipHandle (per-key precedence).
  writeRenderInstance(target, 1, { kind: RENDER_KIND.BOX, rect: [0, 0, 4, 4], clipHandle: 5, fields: { clipSlot: 2 } }, null, builder);
  assert.equal(Math.round(target[1 * STRIDE + 22]), 2, 'inner clipSlot beats outer clipHandle');
  writeRenderInstance(target, 2, { kind: RENDER_KIND.BOX, rect: [0, 0, 4, 4], clipSlot: 4, fields: { clipSlot: 2 } }, null, builder);
  assert.equal(Math.round(target[2 * STRIDE + 22]), 4, 'outer clipSlot beats inner clipSlot');
  writeRenderInstance(target, 3, { kind: RENDER_KIND.BOX, rect: [0, 0, 4, 4], fields: { clipHandle: 6 } }, null, builder);
  assert.equal(Math.round(target[3 * STRIDE + 22]), 6, 'nested clipHandle is read when no clipSlot exists');

  // no clip input at all leaves auxHandle/flags untouched
  const plain = new Float32Array(STRIDE);
  writeRenderInstance(plain, 0, { kind: RENDER_KIND.BOX, rect: [0, 0, 4, 4] }, null, builder);
  assert.equal(Math.round(plain[CLIP_OFFSET]) & INSTANCE_FLAGS.CLIP_PATH, 0);
  assert.equal(builder.shapeCount, 1, 'only the explicit resolvedClipPath interned a shape');
});
