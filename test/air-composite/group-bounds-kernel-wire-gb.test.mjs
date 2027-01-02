// M139 (GBW): production group-bounds kernel wiring in the layer compositor
// path (`src/air-composite/composite-pipeline.mjs`).
//
// Loads the committed unified core (`crates/audit-core/dist/audit_core.wasm`)
// and verifies:
//   1. ambient default: a unified core installed through the value-core
//      adapter provider (the production boot/assembly path) is auto-bound as
//      the group bounds kernel by `createCompositePipeline` -> `applyGroups`
//      with zero caller changes — spy proves `air_render_group_*` exports are
//      really invoked, and the auto-expanded group FBO rect matches the
//      kernel-backed bounds (hand-computed literal) with outward non-shrink
//      vs the pure-JS formula;
//   2. explicit `options.groupBoundsKernel` wins over the ambient core; an
//      explicit `null` disables the ambient binding (0 kernel calls, pure JS
//      rect);
//   3. fail-closed: a throwing / non-finite / bad-status group bounds export
//      surfaces as a typed pipeline group failure (no silent JS fallback to a
//      wrong smaller rect) and leaks zero FBOs;
//   4. pure JS group path still works when no unified core is bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createMockGL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  clearGroupBoundsKernel,
  computeGroupPaintBounds,
  getGroupBoundsKernel,
  setGroupBoundsKernel,
} from '../../src/air-composite/group-layer.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH)));
const coreInstance = new WebAssembly.Instance(wasmModule, {});
const coreExports = coreInstance.exports;

const GROUP_BOUNDS_EXPORTS = [
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
  'air_render_input_ensure_capacity',
];

// Counting spy wrapper over the real dist exports: every call increments
// the counter and forwards to the real wasm export.
function makeSpiedCore({ overrides = {} } = {}) {
  const counts = new Map();
  const exportsView = {};
  for (const key of Object.keys(coreExports)) {
    const value = coreExports[key];
    if (typeof value === 'function') {
      exportsView[key] = (...args) => {
        counts.set(key, (counts.get(key) || 0) + 1);
        if (typeof overrides[key] === 'function') return overrides[key](...args);
        return value(...args);
      };
    } else {
      exportsView[key] = value;
    }
  }
  const binding = { exports: exportsView, memory: coreExports.memory };
  return { counts, binding, adapter: createValueCoreAdapter(binding) };
}

function realBinding() {
  return { exports: coreExports, memory: coreExports.memory };
}

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function setup(options = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { ...VIEWPORT },
    ...options,
  });
  const acquires = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (req) => {
    acquires.push({ ...req });
    return origAcquire(req);
  };
  return { env, pool, host, pipeline, acquires };
}

function boxItem(nodeId, rect, role = 'background') {
  return {
    kind: RENDER_KIND.BOX,
    role,
    nodeId,
    rect: rect.slice(),
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
  };
}

function markerItem(nodeId, rect, boundary, mode, groupId = 0, opacity = 1) {
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: boundary === 'open' ? 'group-open' : 'group-close',
    nodeId,
    rect: rect.slice(),
    groupId,
    groupBoundary: boundary,
    blendMode: mode,
    mixBlendMode: mode,
    opacity,
    isolated: true,
  };
}

// Group plan carrying a paint effect on the group descriptor (`boxShadow` /
// `filter`) so the production `applyGroups` -> `beginGroup` bounds path has
// an outset to compute through the bound kernel.
function groupPlan({ mode = 'multiply', opacity = 1, bounds = [10, 20, 100, 50], effects = {} } = {}) {
  const items = [
    boxItem(1, [0, 0, VIEWPORT.width, VIEWPORT.height]),
    markerItem(2, bounds, 'open', mode, 0, opacity),
    boxItem(2, bounds),
    markerItem(2, bounds, 'close', mode, 0, opacity),
  ];
  const group = {
    groupId: 0,
    nodeId: 2,
    openItemIndex: 1,
    closeItemIndex: 3,
    itemStart: 2,
    itemEnd: 3,
    bounds: bounds.slice(),
    rect: bounds.slice(),
    opacity,
    blendMode: mode,
    mixBlendMode: mode,
    isolation: 'auto',
    isolated: true,
    ...effects,
  };
  const plan = {
    items,
    boxes: [],
    textRuns: [],
    images: [],
    backdropBlurs: [],
    filters: [],
    groups: [group],
    gradTable: null,
    viewport: { ...VIEWPORT },
  };
  return { plan, group, packed: packRenderPlan(plan) };
}

function makeRecordingRenderer() {
  const calls = [];
  const renderer = {
    drawPlan(input, packed, ctx) {
      calls.push({ input, packed, ctx });
      return { drawCalls: 1, instanceCount: input.count };
    },
  };
  return { renderer, calls };
}

function groupCtx(plan, packed, renderer) {
  return {
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    renderer,
    textures: [{ texture: 'page0' }],
    timestamp: 5,
  };
}

function withValueProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

function covers(kernelRect, jsRect, label) {
  assert.ok(kernelRect.x <= jsRect.x, `${label}: left shrunk ${kernelRect.x} > ${jsRect.x}`);
  assert.ok(kernelRect.y <= jsRect.y, `${label}: top shrunk ${kernelRect.y} > ${jsRect.y}`);
  assert.ok(kernelRect.x + kernelRect.width >= jsRect.x + jsRect.width,
    `${label}: right shrunk ${kernelRect.x + kernelRect.width} < ${jsRect.x + jsRect.width}`);
  assert.ok(kernelRect.y + kernelRect.height >= jsRect.y + jsRect.height,
    `${label}: bottom shrunk ${kernelRect.y + kernelRect.height} < ${jsRect.y + jsRect.height}`);
}

// ---------------------------------------------------------------------------
// 1. Ambient unified core auto-binds the group bounds kernel (production path)
// ---------------------------------------------------------------------------

test('gbw: createCompositePipeline auto-binds the ambient unified core as the group bounds kernel (spy proves Rust exports run)', () => {
  clearGroupBoundsKernel();
  assert.equal(getGroupBoundsKernel(), null, 'no explicit module provider installed');
  const spied = makeSpiedCore();
  withValueProvider(spied.adapter, () => {
    const { env, pool, pipeline, acquires } = setup();
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)' },
    });
    const { renderer } = makeRecordingRenderer();
    const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
    assert.equal(result.ok, true, 'applyGroups ok');
    assert.equal(result.appliedCount, 1, 'one group executed');
    // CSS hand-computed outset: sigma = blur/2 = 15 -> 3*sigma = 45,
    // plus hypot(0, 10) = 10 -> reach 55. Content [10,20,100,50] expands to
    // [-45,-35,210,160] in pure JS f64.
    const jsRect = computeGroupPaintBounds(
      { x: 10, y: 20, width: 100, height: 50 },
      [{ bounds: [10, 20, 100, 50], boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)' }],
      { groupBoundsKernel: null },
    );
    assert.deepEqual(jsRect, { x: -45, y: -35, width: 210, height: 160 }, 'hand-written CSS outset literal');
    // The FBO is allocated at the kernel-backed (outward-widened) extent: the
    // kernel path rounds the f32 inputs outward, so it covers the JS rect and
    // lands within the documented 1px expansion band.
    assert.ok(acquires.length >= 1, 'group FBO acquired');
    const layerW = acquires[0].width;
    const layerH = acquires[0].height;
    assert.ok(layerW >= 210 && layerW <= 212, `kernel layer width ${layerW} covers JS 210 within 1px/edge`);
    assert.ok(layerH >= 160 && layerH <= 162, `kernel layer height ${layerH} covers JS 160 within 1px/edge`);
    covers({ x: 10 - (layerW - 100) / 2, y: 20 - (layerH - 50) / 2, width: layerW, height: layerH }, jsRect, 'layer rect');
    // Spy proof: the Rust exports actually ran through the production path.
    assert.ok((spied.counts.get('air_render_group_bounds_compute') || 0) >= 1,
      'air_render_group_bounds_compute invoked via applyGroups');
    assert.ok((spied.counts.get('air_render_group_shadow_outset') || 0) >= 1,
      'air_render_group_shadow_outset invoked via applyGroups');
    assert.ok((spied.counts.get('air_render_input_ensure_capacity') || 0) >= 1,
      'air_render_input_ensure_capacity staging invoked via applyGroups');
    assert.equal(pool.getStats().inUse, 0, 'FBO released');
    assert.deepEqual(env.errors, []);
  });
});

test('gbw: ambient core filter blur routes through air_render_group_blur_outset in applyGroups', () => {
  clearGroupBoundsKernel();
  const spied = makeSpiedCore();
  withValueProvider(spied.adapter, () => {
    const { env, pool, pipeline, acquires } = setup();
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { filter: 'blur(20px)' },
    });
    const { renderer } = makeRecordingRenderer();
    const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
    assert.equal(result.ok, true);
    // blur(20px): sigma = 10 -> 3*sigma = 30; [10,20,100,50] -> [-20,-10,160,110].
    const jsRect = computeGroupPaintBounds(
      { x: 10, y: 20, width: 100, height: 50 },
      [{ bounds: [10, 20, 100, 50], filter: 'blur(20px)' }],
      { groupBoundsKernel: null },
    );
    assert.deepEqual(jsRect, { x: -20, y: -10, width: 160, height: 110 }, 'hand-written CSS blur literal');
    assert.ok(acquires[0].width >= 160 && acquires[0].width <= 162, `kernel layer width ${acquires[0].width}`);
    assert.ok(acquires[0].height >= 110 && acquires[0].height <= 112, `kernel layer height ${acquires[0].height}`);
    assert.ok((spied.counts.get('air_render_group_blur_outset') || 0) >= 1,
      'air_render_group_blur_outset invoked');
    assert.ok((spied.counts.get('air_render_group_bounds_compute') || 0) >= 1,
      'air_render_group_bounds_compute invoked');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  });
});

test('gbw: ambient kernel rect matches direct group-layer kernel call (parity through production path)', () => {
  clearGroupBoundsKernel();
  const spied = makeSpiedCore();
  withValueProvider(spied.adapter, () => {
    const { pipeline, acquires } = setup();
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: '0 10px 30px red' },
    });
    const { renderer } = makeRecordingRenderer();
    pipeline.applyGroups(groupCtx(plan, packed, renderer));
    const direct = computeGroupPaintBounds(
      { x: 10, y: 20, width: 100, height: 50 },
      [{ bounds: [10, 20, 100, 50], boxShadow: '0 10px 30px red' }],
      { groupBoundsKernel: realBinding() },
    );
    assert.equal(acquires[0].width, direct.width, 'pipeline FBO width == direct kernel bounds width');
    assert.equal(acquires[0].height, direct.height, 'pipeline FBO height == direct kernel bounds height');
  });
});

// ---------------------------------------------------------------------------
// 2. Explicit option precedence + null disables ambient binding
// ---------------------------------------------------------------------------

test('gbw: explicit options.groupBoundsKernel wins over the ambient unified core', () => {
  clearGroupBoundsKernel();
  const ambient = makeSpiedCore();
  const explicit = makeSpiedCore();
  withValueProvider(ambient.adapter, () => {
    const { pipeline } = setup({ groupBoundsKernel: explicit.binding });
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: '0 10px 30px red' },
    });
    const { renderer } = makeRecordingRenderer();
    assert.equal(pipeline.applyGroups(groupCtx(plan, packed, renderer)).ok, true);
    assert.ok((explicit.counts.get('air_render_group_bounds_compute') || 0) >= 1,
      'explicit binding used');
    assert.equal(ambient.counts.get('air_render_group_bounds_compute') || 0, 0,
      'ambient core not consulted when explicit binding supplied');
  });
});

test('gbw: explicit groupBoundsKernel: null disables the ambient unified core (0 kernel calls, pure JS rect)', () => {
  clearGroupBoundsKernel();
  const ambient = makeSpiedCore();
  withValueProvider(ambient.adapter, () => {
    const { pipeline, acquires } = setup({ groupBoundsKernel: null });
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)' },
    });
    const { renderer } = makeRecordingRenderer();
    assert.equal(pipeline.applyGroups(groupCtx(plan, packed, renderer)).ok, true);
    assert.deepEqual(acquires[0].width, 210, 'pure JS width');
    assert.deepEqual(acquires[0].height, 160, 'pure JS height');
    assert.equal(ambient.counts.get('air_render_group_bounds_compute') || 0, 0,
      'explicit null made 0 kernel calls');
  });
});

test('gbw: module provider setGroupBoundsKernel takes precedence over the ambient unified core', () => {
  const ambient = makeSpiedCore();
  const moduleSpy = makeSpiedCore();
  setGroupBoundsKernel(moduleSpy.binding);
  try {
    withValueProvider(ambient.adapter, () => {
      const { pipeline } = setup();
      const { plan, packed } = groupPlan({
        mode: 'normal',
        opacity: 0.5,
        effects: { boxShadow: '0 10px 30px red' },
      });
      const { renderer } = makeRecordingRenderer();
      assert.equal(pipeline.applyGroups(groupCtx(plan, packed, renderer)).ok, true);
      assert.ok((moduleSpy.counts.get('air_render_group_bounds_compute') || 0) >= 1,
        'module provider used');
      assert.equal(ambient.counts.get('air_render_group_bounds_compute') || 0, 0,
        'ambient core not consulted');
    });
  } finally {
    clearGroupBoundsKernel();
  }
});

// ---------------------------------------------------------------------------
// 3. Fail-closed: kernel errors never silently fall back to JS bounds
// ---------------------------------------------------------------------------

test('gbw: ambient kernel fault fails closed in applyGroups (typed group failure, no JS fallback, zero FBO leak)', () => {
  clearGroupBoundsKernel();
  for (const [label, overrides] of [
    ['throwing bounds compute', { air_render_group_bounds_compute: () => { throw new Error('boom compute'); } }],
    ['throwing shadow outset', { air_render_group_shadow_outset: () => { throw new Error('boom shadow'); } }],
    ['non-finite shadow outset', { air_render_group_shadow_outset: () => NaN }],
    ['bad compute status', { air_render_group_bounds_compute: () => 11 }],
  ]) {
    const spied = makeSpiedCore({ overrides });
    withValueProvider(spied.adapter, () => {
      const { env, pool, pipeline, acquires } = setup();
      const { plan, packed } = groupPlan({
        mode: 'normal',
        opacity: 0.5,
        effects: { boxShadow: '0 10px 30px red' },
      });
      const { renderer } = makeRecordingRenderer();
      assert.throws(
        () => pipeline.applyGroups(groupCtx(plan, packed, renderer)),
        (err) => {
          assert.ok(err instanceof RenderContractError, `${label}: RenderContractError`);
          assert.equal(err.code, 'ERR_AIR_COMPOSITE_PIPELINE_GROUP_FAILED', `${label}: group failure code`);
          assert.ok(err.cause, `${label}: underlying kernel error preserved as cause`);
          return true;
        },
        `${label}: fails closed instead of JS fallback`,
      );
      assert.equal(acquires.length, 0, `${label}: no FBO acquired on kernel failure`);
      assert.equal(pool.getStats().inUse, 0, `${label}: no FBO leaked`);
      assert.deepEqual(env.errors, [], `${label}: no GL errors`);
    });
  }
});

test('gbw: errorMode return is rejected fail-closed and group kernel failure throws (never a silently wrong rect)', () => {
  clearGroupBoundsKernel();
  const spied = makeSpiedCore({ overrides: { air_render_group_bounds_compute: () => 11 } });
  withValueProvider(spied.adapter, () => {
    assert.throws(
      () => setup({ errorMode: 'return' }),
      (err) => {
        assert.equal(err.name, 'CompositePipelineError');
        assert.equal(err.code, 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS');
        assert.ok(err instanceof TypeError);
        assert.match(err.message, /errorMode:'return' is disabled/);
        return true;
      },
    );
    const { env, pool, pipeline, acquires } = setup();
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: '0 10px 30px red' },
    });
    const { renderer } = makeRecordingRenderer();
    assert.throws(
      () => pipeline.applyGroups(groupCtx(plan, packed, renderer)),
      (err) => {
        assert.ok(err instanceof RenderContractError);
        assert.equal(err.code, 'ERR_AIR_COMPOSITE_PIPELINE_GROUP_FAILED');
        assert.ok(err.cause);
        return true;
      },
    );
    assert.equal(acquires.length, 0, 'kernel failure acquires no FBO');
    assert.equal(pool.getStats().inUse, 0, 'no FBO leaked');
    assert.deepEqual(env.errors, []);
  });
});

// ---------------------------------------------------------------------------
// 4. No ambient unified core: documented pure-JS contract unchanged
// ---------------------------------------------------------------------------

test('gbw: no ambient unified core keeps the pure-JS group bounds path working', () => {
  clearGroupBoundsKernel();
  withValueProvider(null, () => {
    const { env, pool, pipeline, acquires } = setup();
    const { plan, packed } = groupPlan({
      mode: 'normal',
      opacity: 0.5,
      effects: { boxShadow: { offsetX: 0, offsetY: 10, blur: 30 } },
    });
    const { renderer } = makeRecordingRenderer();
    assert.equal(pipeline.applyGroups(groupCtx(plan, packed, renderer)).ok, true);
    assert.deepEqual(acquires[0].width, 210, 'pure JS width with no core bound');
    assert.deepEqual(acquires[0].height, 160, 'pure JS height with no core bound');
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  });
});
