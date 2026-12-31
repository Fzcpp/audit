import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL))),
  {},
).exports;
const CORE_VALUE_BINDING = { exports: coreExports, memory: coreExports.memory };

let priorValueProvider = null;
test.before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(CORE_VALUE_BINDING);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

// Namespace import so a missing `shouldAllocateGroupLayer` export fails its own
// assertions below instead of aborting the whole file at link time.
const glmod = await import(srcModuleUrl('group-layer.mjs'));
const {
  createLayerCompositor,
  computeGroupPaintBounds,
} = glmod;
const shouldAllocateGroupLayer = glmod.shouldAllocateGroupLayer;

// 120x40 badge at (10, 10) carrying `0 10px 30px` shadow reach:
// sigma = 15 -> 3*sigma = 45, plus hypot(0, 10) = 10 -> outset 55.
const BADGE = [10, 10, 120, 40];
const BADGE_SHADOW = { bounds: BADGE, boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)' };
const BADGE_LAYER = { x: -45, y: -45, width: 230, height: 150 };

function setup(options = {}) {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({
    gl: env.gl,
    maxWidth: options.poolMaxWidth || 2048,
    maxHeight: options.poolMaxHeight || 2048,
    bucketSize: 32,
  });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, viewport: [0, 0, 800, 600] });
  const acquireSizes = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (req) => {
    acquireSizes.push([req.width, req.height]);
    return origAcquire(req);
  };
  return { env, pool, comp, acquireSizes };
}

test('m1262: badge with box-shadow and omitted bounds derives a shadow-inflated layer, never fullscreen', () => {
  const { env, pool, comp, acquireSizes } = setup();
  const h = comp.beginGroup({ opacity: 0.5, children: [BADGE_SHADOW] });
  assert.deepEqual(h.rect, { x: 10, y: 10, width: 120, height: 40 },
    'content rect derived from the child, not the 800x600 frame');
  assert.deepEqual(h.layerRect, BADGE_LAYER, 'layer clipped to the shadow-inflated box');
  assert.deepEqual(h.contentOffsetPx, [55, 55]);
  assert.deepEqual(acquireSizes, [[230, 150]], 'FBO sized to the badge halo, not the viewport');
  const params = comp.endGroup(h);
  assert.deepEqual(params.rect, BADGE);
  assert.deepEqual(params.layerSize, [230, 150]);
  assert.ok(params.layerSize[0] < 800 && params.layerSize[1] < 600, 'no fullscreen backdrop copy');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);

  // Plain child without any outset: layer is exactly the child rect.
  const plain = comp.beginGroup({ opacity: 0.5, children: [{ bounds: BADGE }] });
  assert.deepEqual(plain.layerRect, { x: 10, y: 10, width: 120, height: 40 });
  comp.endGroup(plain);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: badge blend backdrop snapshot stays inside the local footprint (no fullscreen copy)', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    blendMode: 'multiply',
    children: [BADGE_SHADOW],
  });
  assert.deepEqual(h.layerRect, BADGE_LAYER);
  const params = comp.endGroup(h);
  // Footprint (-45,-45)..(185,105) intersected with the 800x600 root frame.
  assert.deepEqual(params.backdropRect, [0, 0, 185, 105],
    'backdrop snapshot covers only the badge footprint, not the full viewport');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1262: top-level boxShadow on the group expands the layer for the badge', () => {
  const { env, pool, comp, acquireSizes } = setup();
  const h = comp.beginGroup({
    opacity: 1,
    bounds: BADGE,
    boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5)',
  });
  assert.deepEqual(h.layerRect, BADGE_LAYER, 'group-level box-shadow halo is not hard-clipped');
  assert.deepEqual(h.contentOffsetPx, [55, 55]);
  assert.deepEqual(acquireSizes, [[230, 150]]);
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: finite guards — Infinity bounds fail closed, huge finite reach fails fast with RenderContractError', () => {
  const { env, pool, comp, acquireSizes } = setup();
  assert.throws(
    () => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, Infinity, 40] }),
    RangeError,
  );
  assert.equal(acquireSizes.length, 0, 'no FBO acquired for non-finite bounds');
  assert.equal(comp.getStackDepth(), 0);

  // Infinity structured shadow geometry reads as zero outset, never NaN/Infinity sizes.
  const inf = computeGroupPaintBounds({ x: 10, y: 10, width: 120, height: 40 }, [{
    bounds: BADGE,
    boxShadow: { offsetX: Infinity, offsetY: 0, blur: 10 },
  }]);
  assert.deepEqual(inf, { x: 10, y: 10, width: 120, height: 40 });

  // M1477 (blueprint §4.3): finite-but-enormous spread exceeding the pool/
  // device limit fails fast with RenderContractError BEFORE acquire instead
  // of silently clamping to the pool max and drawing a clipped shadow window.
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: BADGE,
      children: [{ bounds: BADGE, boxShadow: '0 0 0 10000px black' }],
    }),
    (err) => err instanceof RenderContractError
      && err.code === 'FBO_EXTENT_EXCEEDS_LIMIT'
      && err.context.maxWidth === 2048
      && err.context.maxHeight === 2048
      && err.context.requiredWidth > 2048
      && err.context.requiredHeight > 2048,
    'huge finite spread throws RenderContractError instead of clamping inside the pool',
  );
  assert.equal(acquireSizes.length, 0, 'no FBO acquired for over-limit spread');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: clip-path polygon mask is retained on composite params (points and fill rule survive)', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 80],
    clipPath: { type: 'polygon', fillRule: 'evenodd', points: [[0, 0], [100, 0], [50, 80]] },
  });
  const params = comp.endGroup(h);
  assert.ok(params.clipPath, 'clipPath record present after composite');
  assert.equal(params.clipPath.kind, 'polygon');
  assert.equal(params.clipPath.type, 'polygon');
  assert.equal(params.clipPath.fillRule, 'evenodd');
  assert.deepEqual(params.clipPath.points, [[0, 0], [100, 0], [50, 80]],
    'polygon points retained instead of being dropped for a zero-radii rounded-rect');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);

  // {x, y} point objects normalize to [x, y] pairs.
  const h2 = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 100, 80],
    clipPath: { kind: 'polygon', points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 50, y: 80 }, { x: 0, y: 80 }] },
  });
  const params2 = comp.endGroup(h2);
  assert.deepEqual(params2.clipPath.points, [[0, 0], [100, 0], [50, 80], [0, 80]]);
  assert.equal(params2.clipPath.fillRule, 'nonzero', 'fillRule defaults to nonzero');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: malformed polygon clip-path fails closed before any FBO acquire', () => {
  const { env, pool, comp, acquireSizes } = setup();
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [0, 0, 100, 80],
      clipPath: { type: 'polygon', points: [[0, 0], [100, 0]] },
    }),
    RangeError,
  );
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [0, 0, 100, 80],
      clipPath: { type: 'polygon', points: [[0, 0], [100, 0], [Number.NaN, 80]] },
    }),
    RangeError,
  );
  assert.equal(acquireSizes.length, 0, 'invalid clip mask never acquires a layer');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: rounded-rect clipPath regression — radii and mode still drive the composite', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [0, 0, 60, 30],
    clipPath: { kind: 'rounded-rect', radii: [4, 6, 8, 10], mode: 'stencil' },
  });
  const params = comp.endGroup(h);
  assert.deepEqual(params.clipPath.radii, [4, 6, 8, 10]);
  assert.equal(params.clipPath.mode, 'stencil');
  assert.deepEqual(params.radii, [4, 6, 8, 10]);
  const draw = env.lastDraw();
  assert.deepEqual(draw.uniforms.u_radius, [4, 6, 8, 10], 'radii uploaded to the composite shader');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262: perf guard predicate — opacity 1 without effects needs no offscreen group layer', () => {
  assert.equal(typeof shouldAllocateGroupLayer, 'function',
    'group-layer exports an allocation predicate for direct-draw callers');
  assert.equal(shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE }), false);
  assert.equal(shouldAllocateGroupLayer({ bounds: BADGE }), false, 'absent opacity defaults to 1');
  assert.equal(shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, filter: 'brightness(1)' }), false,
    'identity filter collapses to no layer');
  assert.equal(shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, blendMode: 'normal' }), false);
  assert.equal(shouldAllocateGroupLayer({
    opacity: 1, bounds: BADGE, children: [{ bounds: BADGE }],
  }), false, 'plain in-bounds children paint directly');
  assert.equal(shouldAllocateGroupLayer({
    opacity: 1, bounds: BADGE, children: [{ bounds: BADGE, boxShadow: 'inset 0 10px 30px red' }],
  }), false, 'inset shadow paints inside the box');
});

test('m1262: perf guard predicate — effects and opacity<1 require the group layer', () => {
  assert.equal(typeof shouldAllocateGroupLayer, 'function');
  const cases = [
    ['opacity < 1', { opacity: 0.5, bounds: BADGE }],
    ['opacity 0', { opacity: 0, bounds: BADGE }],
    ['blur filter', { opacity: 1, bounds: BADGE, filter: 'blur(10px)' }],
    ['drop-shadow filter', { opacity: 1, bounds: BADGE, filter: 'drop-shadow(0 10px 30px red)' }],
    ['top-level boxShadow', { opacity: 1, bounds: BADGE, boxShadow: '0 10px 30px red' }],
    ['child boxShadow', { opacity: 1, bounds: BADGE, children: [BADGE_SHADOW] }],
    ['child drop-shadow filter', {
      opacity: 1, bounds: BADGE,
      children: [{ bounds: BADGE, filter: 'drop-shadow(0 10px 30px red)' }],
    }],
    ['polygon clipPath', {
      opacity: 1, bounds: [0, 0, 100, 80],
      clipPath: { type: 'polygon', points: [[0, 0], [100, 0], [50, 80]] },
    }],
    ['multiply blend', { opacity: 1, bounds: BADGE, blendMode: 'multiply' }],
    ['isolated', { opacity: 1, bounds: BADGE, isolated: true }],
    ['backdrop-filter blur', { opacity: 1, bounds: BADGE, backdropFilter: 'blur(8px)' }],
    ['extent window', { opacity: 1, bounds: BADGE, extent: [0, 0, 200, 100] }],
    ['clipRect', { opacity: 1, bounds: BADGE, clipRect: [0, 0, 50, 50] }],
  ];
  for (const [label, opts] of cases) {
    assert.equal(shouldAllocateGroupLayer(opts), true, `${label} needs a group layer`);
  }
});

test('m1262: identity-filter opacity-1 group stays legacy-sized (no extended allocation)', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: BADGE, filter: 'brightness(1)' });
  assert.deepEqual(h.layerRect, { x: 10, y: 10, width: 120, height: 40 });
  assert.equal(h.quadSizePx, null, 'no extended quad for an identity filter');
  assert.equal(h.filter, null, 'identity filter descriptor collapses to null');
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262 r1: polygon point count is bounded by the sibling shader domain ceiling (fail-closed before acquire)', () => {
  const { env, pool, comp, acquireSizes } = setup();
  const points64 = Array.from({ length: 64 }, (_, i) => [i, i % 7]);
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 80],
    clipPath: { type: 'polygon', points: points64 },
  });
  const params = comp.endGroup(h);
  assert.equal(params.clipPath.points.length, 64, 'a 64-point polygon is accepted');

  // M1476: the sibling mask shader is texture-backed with a 4096-point domain
  // ceiling, so 100-point and 4096-point clipPath polygons are valid records.
  const points100 = Array.from({ length: 100 }, (_, i) => [i, i % 7]);
  const h100 = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 80],
    clipPath: { type: 'polygon', points: points100 },
  });
  assert.equal(comp.endGroup(h100).clipPath.points.length, 100, 'a 100-point polygon is accepted (no 64-slot cap)');

  const pointsCeiling = Array.from({ length: 4096 }, (_, i) => [i, i % 7]);
  const hCeiling = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 80],
    clipPath: { type: 'polygon', points: pointsCeiling },
  });
  assert.equal(comp.endGroup(hCeiling).clipPath.points.length, 4096, 'a 4096-point polygon (the domain ceiling) is accepted');

  const before = acquireSizes.length;
  const pointsOverflow = Array.from({ length: 4097 }, (_, i) => [i, i % 7]);
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [0, 0, 100, 80],
      clipPath: { type: 'polygon', points: pointsOverflow },
    }),
    /4096 point mask domain ceiling/,
    'a polygon above the domain ceiling fails closed instead of truncating in the mask consumer',
  );
  assert.equal(acquireSizes.length, before, 'over-ceiling polygon throws before any FBO acquire');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262 r1: render-plan array/tuple shadow shapes expand the layer and the allocation predicate', () => {
  const { env, pool, comp, acquireSizes } = setup();
  // Array of layer objects (cf. normalizeShadowLayers) on a child.
  const byObjects = comp.beginGroup({
    opacity: 0.5,
    bounds: BADGE,
    children: [{ bounds: BADGE, boxShadow: [{ x: 0, y: 10, blur: 30, color: 'red' }] }],
  });
  assert.deepEqual(byObjects.layerRect, BADGE_LAYER, 'array-of-objects shadow halo expands the layer');
  comp.endGroup(byObjects);

  // Flat render-plan tuple `[x, y, blur, spread, color]` on the group itself.
  const byTuple = comp.beginGroup({
    opacity: 1,
    bounds: BADGE,
    boxShadow: [0, 10, 30, 0, 'red'],
  });
  assert.deepEqual(byTuple.layerRect, BADGE_LAYER, 'top-level tuple shadow halo expands the layer');
  comp.endGroup(byTuple);

  // Inset tuple (6th slot) paints inside the box: no expansion.
  const inset = comp.beginGroup({
    opacity: 1,
    bounds: BADGE,
    boxShadow: [0, 10, 30, 0, 'red', true],
  });
  assert.deepEqual(inset.layerRect, { x: 10, y: 10, width: 120, height: 40 });
  comp.endGroup(inset);

  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1262 r1: allocation predicate aligns with hasIndependentGroupLayerReason on isolation/rendererCapture', () => {
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, isolation: 'isolate' }),
    true,
    "isolation: 'isolate' needs a layer (sibling hasIndependentGroupLayerReason agrees)",
  );
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, isolation: 'auto' }),
    false,
    "isolation: 'auto' does not force a layer",
  );
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, rendererCapture: true }),
    true,
    'rendererCapture needs a layer (sibling agrees)',
  );
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, children: [{ bounds: BADGE, boxShadow: [{ x: 0, y: 10, blur: 30 }] }] }),
    true,
    'child shadow layers in render-plan object-array shape need a layer',
  );
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, children: [{ bounds: BADGE, textShadow: [0, 10, 30, 0] }] }),
    true,
    'child text-shadow tuple needs a layer',
  );
  assert.equal(
    shouldAllocateGroupLayer({ opacity: 1, bounds: BADGE, boxShadow: [0, 10, 30, 0, 'red'] }),
    true,
    'top-level shadow tuple needs a layer',
  );
  assert.equal(typeof shouldAllocateGroupLayer, 'function');
});
