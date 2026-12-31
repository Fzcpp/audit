import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';

const {
  createLayerCompositor,
  computeGroupPaintBounds,
  shadowOutsetFor,
  filterBlurOutset,
  parseShadowOutsetInput,
  parseShadowOutset,
  groupLayerShaderSources,
  GROUP_LAYER_MAX_DIMENSION,
} = await import(srcModuleUrl('group-layer.mjs'));

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});

let priorValueCoreProvider = null;
before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// P2-1 r4: program compiled from the built-in sources plus a patched fragment
// declaring u_backdropPageShift, so the mock GL (which only exposes uniforms
// referenced in shader bodies) surfaces the shift upload. The fragment patch
// mirrors the intended blur.mjs fix (page += u_backdropPageShift) in-test.
function makeShiftPrograms(env) {
  const gl = env.gl;
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, groupLayerShaderSources.fragment
    .replace('uniform vec2 u_contentOffsetPx;', 'uniform vec2 u_contentOffsetPx;\nuniform vec2 u_backdropPageShift;')
    .replace('vec2 page = (u_matrix * vec3(localPos, 1.0)).xy;',
      'vec2 page = (u_matrix * vec3(localPos, 1.0)).xy + u_backdropPageShift;'));
  gl.compileShader(fs);
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, groupLayerShaderSources.vertex);
  gl.compileShader(vs);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  return { groupLayer: program };
}

const PARENT = { x: 100, y: 50, width: 80, height: 40 };

function setup(options = {}) {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({
    gl: env.gl,
    maxWidth: options.poolMaxWidth || 2048,
    maxHeight: options.poolMaxHeight || 2048,
    bucketSize: 32,
  });
  const { poolMaxWidth, poolMaxHeight, shiftProgram, ...compOptions } = options;
  if (shiftProgram) compOptions.programs = makeShiftPrograms(env);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, viewport: [0, 0, 800, 600], ...compOptions });
  const acquireSizes = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (req) => {
    acquireSizes.push([req.width, req.height]);
    return origAcquire(req);
  };
  return { env, pool, comp, acquireSizes };
}

test('m1045: shadow outset formula covers offset + 3*sigma for drop-shadow 0 10px blur 30', () => {
  // sigma = blur/2 = 15 -> 3*sigma = 45; plus hypot(0,10) = 10 -> 55.
  const outset = shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 });
  assert.equal(outset, 55);
  assert.ok(outset >= 10 + 3 * 15, 'outset >= offset + 3*sigma');
  assert.equal(filterBlurOutset(30), 45);
  assert.equal(filterBlurOutset(0), 0);
  assert.equal(filterBlurOutset(-5), 0);
  assert.equal(shadowOutsetFor({ offsetX: 3, offsetY: 4, blur: 0, spread: 2 }), 7);
  assert.equal(shadowOutsetFor({}), 0);
});

test('m1045: CSS shadow parsing handles color-first order, spread and structured objects', () => {
  assert.deepEqual(parseShadowOutsetInput('0 10px 30px red'),
    { offsetX: 0, offsetY: 10, blur: 30, spread: 0 });
  assert.deepEqual(parseShadowOutsetInput('#000 2px 3px 4px 5px'),
    { offsetX: 2, offsetY: 3, blur: 4, spread: 5 });
  assert.deepEqual(parseShadowOutsetInput('inset 1px -2px'),
    { offsetX: 1, offsetY: -2, blur: 0, spread: 0 });
  assert.deepEqual(parseShadowOutsetInput({ dx: 5, dy: -5, blurRadius: 10, spread: 1 }),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 1 });
  assert.equal(parseShadowOutsetInput('none'), null);
  assert.equal(parseShadowOutsetInput('10px'), null);
  assert.equal(parseShadowOutsetInput(42), null);
  assert.equal(parseShadowOutsetInput(null), null);
});

test('unbound value core fails closed with ValueCoreAdapterError for CSS shadow strings', () => {
  const prev = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(() => parseShadowOutsetInput('0 10px 30px red'), ValueCoreAdapterError);
    assert.throws(() => parseShadowOutset('0 10px 30px red'), ValueCoreAdapterError);
    assert.throws(
      () => computeGroupPaintBounds(PARENT, [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }]),
      ValueCoreAdapterError,
    );
  } finally {
    setValueCoreAdapterProvider(prev);
  }
});

test('m1045: union includes child drop-shadow halo outside the parent box (>= offset + 3*sigma)', () => {
  const child = { bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' };
  const bounds = computeGroupPaintBounds(PARENT, [child]);
  const outset = shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }); // 55
  assert.deepEqual(bounds, {
    x: 100 - outset, y: 50 - outset,
    width: 80 + outset * 2, height: 40 + outset * 2,
  });
  // The halo spills past every parent edge: no hard clip at the border-box.
  assert.ok(bounds.x < PARENT.x && bounds.y < PARENT.y);
  assert.ok(bounds.x + bounds.width > PARENT.x + PARENT.width);
  assert.ok(bounds.y + bounds.height > PARENT.y + PARENT.height);
  // Bottom reach specifically covers offsetY (10) + 3*sigma (45).
  assert.ok(bounds.y + bounds.height - (PARENT.y + PARENT.height) >= 10 + 45);
});

test('m1045: box-shadow / text-shadow / blur() children expand the union; descriptor forms agree', () => {
  const viaString = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }]);
  const viaObject = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 10, blur: 30 } }]);
  const viaDropShadow = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }]);
  assert.deepEqual(viaObject, viaString);
  assert.deepEqual(viaDropShadow, viaString);

  const text = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], textShadow: '0 10px 30px red' }]);
  assert.deepEqual(text, viaString);

  const blur = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: 'blur(20px)' }]);
  assert.deepEqual(blur, { x: 70, y: 20, width: 140, height: 100 });

  // functions[] descriptor form parses the same drop-shadow value.
  const viaFns = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    filter: { functions: [{ name: 'drop-shadow', value: '0 10px 30px red' }] },
  }]);
  assert.deepEqual(viaFns, viaString);

  // A nested child rect outside the parent still unions in.
  const nested = computeGroupPaintBounds(PARENT,
    [{ bounds: [150, 70, 60, 50], filter: 'blur(10px)' }]);
  assert.ok(nested.x + nested.width >= 150 + 60 + 15);
  assert.ok(nested.y + nested.height >= 70 + 50 + 15);
});

test('m1045: NaN/Infinity/huge shadow geometry is guarded by the texture-dimension cap', () => {
  const huge = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 0, blur: 1e9 } }]);
  assert.equal(huge.width, GROUP_LAYER_MAX_DIMENSION);
  assert.equal(huge.height, GROUP_LAYER_MAX_DIMENSION);
  assert.ok(huge.x <= PARENT.x && huge.x + huge.width >= PARENT.x + PARENT.width,
    'capped paint bounds still contain the content rect');
  assert.ok(huge.y <= PARENT.y && huge.y + huge.height >= PARENT.y + PARENT.height);
  assert.ok([huge.x, huge.y, huge.width, huge.height].every(Number.isFinite));

  const nanChild = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: Number.NaN, offsetY: 0, blur: 10 } }]);
  assert.deepEqual(nanChild, PARENT, 'unreadable shadow contributes only the base rect');

  const infBlur = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: { functions: [{ name: 'blur', value: Infinity }] } }]);
  // Infinity blur fails the px parse -> no outset -> parent rect only.
  assert.deepEqual(infBlur, PARENT);

  assert.equal(computeGroupPaintBounds(null, []), null);
  assert.deepEqual(computeGroupPaintBounds(PARENT, []), PARENT);
  assert.deepEqual(computeGroupPaintBounds(PARENT), PARENT);
});

test('m1045: beginGroup auto-expands the layer FBO for child outsets (no extent passed)', () => {
  const { env, pool, comp, acquireSizes } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
  });
  assert.deepEqual(h.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  assert.deepEqual(h.contentOffsetPx, [55, 55]);
  assert.deepEqual(h.quadSizePx, [190, 150]);
  assert.deepEqual(acquireSizes[0], [190, 150], 'FBO allocated at the expanded size, not the parent box');
  assert.equal(h.rect.width, 80, 'content rect stays the parent border-box');
  const snap = comp.getStackSnapshot();
  assert.deepEqual(snap[0].layerRect, { x: 45, y: -5, width: 190, height: 150 });
  const params = comp.endGroup(h);
  assert.deepEqual(params.layerSize, [190, 150]);
  assert.deepEqual(params.contentOffsetPx, [55, 55]);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: overflow:hidden clipRect bounds the expanded layer to the clip (contrast case)', () => {
  const { env, pool, comp } = setup();
  const clipped = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [100, 50, 80, 40],
  });
  assert.deepEqual(clipped.layerRect, { x: 100, y: 50, width: 80, height: 40 },
    'halo is clipped back to the overflow clip; the backing store never exceeds it');
  assert.deepEqual(clipped.clipRect, { x: 100, y: 50, width: 80, height: 40 });
  comp.endGroup(clipped);

  // Partial clip: keeps the in-clip part of the halo, drops the rest.
  const partial = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [80, 30, 140, 100],
  });
  assert.deepEqual(partial.layerRect, { x: 80, y: 30, width: 140, height: 100 });
  assert.deepEqual(partial.contentOffsetPx, [20, 20]);
  comp.endGroup(partial);

  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: explicit extent wins over auto-expansion; clip-only group stays legacy-sized', () => {
  const { env, pool, comp } = setup();
  const withExtent = comp.beginGroup({
    opacity: 1,
    bounds: [10, 20, 100, 60],
    extent: [0, 10, 130, 90],
    children: [{ bounds: [10, 20, 100, 60], filter: 'drop-shadow(0 10px 30px red)' }],
  });
  assert.deepEqual(withExtent.layerRect, { x: 0, y: 10, width: 130, height: 90 });
  assert.deepEqual(withExtent.contentOffsetPx, [10, 10]);
  comp.endGroup(withExtent);

  const clipOnly = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    clipRect: [0, 0, 800, 600],
  });
  assert.deepEqual(clipOnly.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  assert.equal(clipOnly.quadSizePx, null, 'no outset sources -> legacy single-rect layer');
  comp.endGroup(clipOnly);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: group own filter blur/drop-shadow expands without children; identity stays legacy', () => {
  const { env, pool, comp } = setup();
  const blurred = comp.beginGroup({
    opacity: 1,
    bounds: [100, 50, 80, 40],
    filter: 'blur(20px)',
  });
  assert.deepEqual(blurred.layerRect, { x: 70, y: 20, width: 140, height: 100 });
  comp.endGroup(blurred);

  const shadowed = comp.beginGroup({
    opacity: 1,
    bounds: [100, 50, 80, 40],
    filter: 'drop-shadow(0 10px 30px red)',
  });
  assert.deepEqual(shadowed.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  comp.endGroup(shadowed);

  const identity = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    filter: 'brightness(1)',
  });
  assert.deepEqual(identity.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  assert.equal(identity.quadSizePx, null);
  comp.endGroup(identity);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: malformed clipRect and disjoint clip fail closed before acquire', () => {
  const { env, pool, comp, acquireSizes } = setup();
  assert.throws(() => comp.beginGroup({
    opacity: 0.5, bounds: [100, 50, 80, 40], clipRect: [Number.NaN, 0, 10, 10],
  }), RangeError);
  assert.throws(() => comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'blur(10px)' }],
    clipRect: [400, 400, 50, 50],
  }), /does not intersect/);
  assert.equal(acquireSizes.length, 0, 'no FBO acquired on failure');
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: nested overflow:hidden contrast — inner expanded layer clipped by its own clipRect', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 400, 300] });
  const innerPlain = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }],
  });
  assert.deepEqual(innerPlain.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  comp.endGroup(innerPlain);

  const innerClipped = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }],
    clipRect: [100, 50, 80, 40],
  });
  assert.deepEqual(innerClipped.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  comp.endGroup(innerClipped);
  comp.endGroup(outer);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1477 (replaces m1045 P2-1 silent clamp): huge finite outsets in beginGroup fail fast with RenderContractError and zero acquires; within-limit outsets still expand exactly', () => {
  const { env, pool, comp, acquireSizes } = setup();

  // Over-limit blur/shadow extents throw RenderContractError BEFORE any pool
  // acquire (blueprint §4.3: no silent window truncation to a clipped halo).
  for (const groupOptions of [
    { opacity: 0.5, bounds: [100, 50, 80, 40], children: [{ bounds: [100, 50, 80, 40], filter: 'blur(1e9px)' }] },
    { opacity: 0.5, bounds: [100, 50, 80, 40], children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 0 0 10000px black' }] },
  ]) {
    assert.throws(
      () => comp.beginGroup(groupOptions),
      (err) => {
        assert.ok(err instanceof RenderContractError, 'typed RenderContractError');
        assert.equal(err.code, 'FBO_EXTENT_EXCEEDS_LIMIT');
        assert.equal(err.context.maxWidth, 2048);
        assert.equal(err.context.maxHeight, 2048);
        assert.ok(err.context.requiredWidth > err.context.maxWidth, 'required width exceeds limit');
        assert.ok(err.context.requiredHeight > err.context.maxHeight, 'required height exceeds limit');
        assert.ok(err.context.contentRect && Number.isFinite(err.context.contentRect.width));
        return true;
      },
      'over-limit halo fails closed instead of clamping',
    );
  }
  assert.equal(acquireSizes.length, 0, 'no FBO acquired for over-limit extents');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().allocated, 0);
  assert.deepEqual(env.errors, []);

  // A legal within-limit halo still expands exactly (no clipping) and acquires once.
  const ok = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'blur(10px)' }],
  });
  assert.deepEqual(ok.layerRect, { x: 85, y: 35, width: 110, height: 70 });
  assert.deepEqual(ok.contentOffsetPx, [15, 15]);
  comp.endGroup(ok);
  assert.equal(acquireSizes.length, 1);

  // Even when pool max exceeds GROUP_LAYER_MAX_DIMENSION, the domain ceiling
  // caps the effective limit: over-limit fails fast at 16384 instead of clamping.
  const big = setup({ poolMaxWidth: 65536, poolMaxHeight: 65536 });
  let bigErr = null;
  try {
    big.comp.beginGroup({ opacity: 1, bounds: [100, 50, 80, 40], filter: 'blur(1e9px)' });
  } catch (err) {
    bigErr = err;
  }
  assert.ok(bigErr instanceof RenderContractError, 'domain-ceiling overflow throws RenderContractError');
  assert.equal(bigErr.code, 'FBO_EXTENT_EXCEEDS_LIMIT');
  assert.equal(bigErr.context.maxWidth, GROUP_LAYER_MAX_DIMENSION);
  assert.equal(bigErr.context.maxHeight, GROUP_LAYER_MAX_DIMENSION);
  assert.ok(bigErr.context.requiredWidth > GROUP_LAYER_MAX_DIMENSION);
  assert.equal(big.acquireSizes.length, 0, 'no FBO acquired at domain ceiling overflow');
  assert.equal(big.comp.getStackDepth(), 0);
  assert.equal(big.pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(big.env.errors, []);
});

test('m1045 P2-2: clipRect excludes/cuts content: disjoint fails closed, partial cut enforced by FBO and composite scissor', () => {
  const { env, pool, comp, acquireSizes } = setup();
  // Disjoint from content (overlapping only halo) -> fail closed, zero acquires.
  assert.throws(() => comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [200, 50, 50, 40],
  }), RangeError);
  assert.equal(acquireSizes.length, 0);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);

  // Partial cut of content ([150, 50, 80, 40] cuts content [100,50,80,40] at x=150):
  // backing layer shrinks to the intersection AND composite enforces scissor at the clip.
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [150, 50, 80, 40],
  });
  assert.deepEqual(h.layerRect, { x: 150, y: 50, width: 80, height: 40 },
    'layer covers expanded paint ∩ clip (halo on right kept inside clip, left of 150 clipped)');
  assert.ok(h.layerRect.x === 150 && h.quadSizePx !== null,
    'clipped backing store keeps its own origin/size instead of silently resetting to legacy parent rect');
  assert.deepEqual(h.contentOffsetPx, [-50, 0], 'content offset reflects content cut inside the backing layer');
  comp.endGroup(h);

  const draw = env.lastDraw();
  assert.equal(draw.scissorTest, true, 'SCISSOR_TEST enabled during composite drawArrays');
  // Root viewport is [0, 0, 800, 600]; clip [150,50,80,40] -> winX 150..230, winY = 600-90=510 .. 600-50=550.
  const scissorCalls = env.callsTo('scissor').map((c) => c.args);
  assert.ok(scissorCalls.some(([x, y, w, hh]) => x === 150 && y === 510 && w === 80 && hh === 40),
    `clip scissor [150, 510, 80, 40] issued before draw (got ${JSON.stringify(scissorCalls)})`);
  assert.deepEqual(env.state.scissorBox, [0, 0, 800, 600], 'caller scissor box restored after endGroup');
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), false, 'caller SCISSOR_TEST flag restored');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 P2-2b: already-active caller scissor is intersected, never widened, at composite time', () => {
  const { env, pool, comp } = setup();
  // Root viewport [0,0,800,600]; caller scissor [120, 490, 30, 40].
  env.gl.scissor(120, 490, 30, 40);
  env.gl.enable(env.gl.SCISSOR_TEST);
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    clipRect: [110, 60, 60, 30],
  });
  comp.endGroup(h);
  const draw = env.lastDraw();
  assert.equal(draw.scissorTest, true);
  const scissorCalls = env.callsTo('scissor').map((c) => c.args);
  // clip window box: x 110..170, y 510..540; caller scissor x 120..150, y 490..530 -> intersection x 120..150, y 510..530.
  assert.ok(scissorCalls.some(([x, y, w, hh]) => x === 120 && y === 510 && w === 30 && hh === 20),
    `intersected scissor issued (got ${JSON.stringify(scissorCalls)})`);
  assert.deepEqual(env.state.scissorBox, [120, 490, 30, 40]);
  assert.equal(env.state.enabled.has(env.gl.SCISSOR_TEST), true);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 P2-3: inset box-shadow contributes zero outset and never expands the layer', () => {
  assert.deepEqual(computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: 'inset 0 10px 30px red' }]), PARENT);
  assert.deepEqual(computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px rgba(0, 0, 0, 0.5) inset' }]), PARENT);
  assert.deepEqual(computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 10, blur: 30, inset: true } }]), PARENT);

  // Mixed list: inset shadow + small outer shadow -> only outer shadow expands.
  const mixed = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    boxShadow: 'inset 0 10px 30px red, 2px 2px 4px blue',
  }]);
  const outerOnly = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    boxShadow: '2px 2px 4px blue',
  }]);
  assert.deepEqual(mixed, outerOnly);
  assert.ok(parseShadowOutset('0 10px 30px red') > 0, 'non-box shadows do not treat inset specially');

  const { comp, pool, env } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: 'inset 0 10px 30px red' }],
  });
  assert.deepEqual(h.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  assert.equal(h.quadSizePx, null, 'inset-only child does not create an extended quad');
  comp.endGroup(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 P2-4: comma-separated multi-shadow lists split outside parens and take max per-shadow outset', () => {
  const single = parseShadowOutsetInput('0 10px 30px rgba(0, 0, 0, 0.5)');
  assert.deepEqual(single, { offsetX: 0, offsetY: 10, blur: 30, spread: 0 });

  const list = parseShadowOutset('0 10px 30px rgb(0, 0, 0), 5px 5px 10px blue');
  assert.equal(list, Math.max(55, parseShadowOutset('5px 5px 10px blue')));
  assert.equal(list, 55);

  // Under-expansion case from review: small first shadow, large second blur.
  const smallFirst = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    boxShadow: '1px 1px 2px red, 0 20px 100px blue',
  }]);
  const secondOnly = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    boxShadow: '0 20px 100px blue',
  }]);
  assert.deepEqual(smallFirst, secondOnly, 'max over list matches the largest shadow');
  assert.ok(smallFirst.height > 40 + 100, 'large second blur is not misparsed as spread of first');

  const textMulti = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    textShadow: '0 0 2px #fff, 3px -4px 12px rgba(0, 0, 0, 0.3)',
  }]);
  assert.deepEqual(textMulti, computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    textShadow: '3px -4px 12px rgba(0, 0, 0, 0.3)',
  }]));
});

test('m1045 P2-5: hostile top-level filter/children/clipRect getters do not leak raw host errors', () => {
  const { env, pool, comp, acquireSizes } = setup();
  for (const key of ['filter', 'children']) {
    const opts = { opacity: 0.5, bounds: [100, 50, 80, 40] };
    Object.defineProperty(opts, key, {
      get() { throw new Error('evil_' + key); },
    });
    const h = comp.beginGroup(opts);
    assert.deepEqual(h.layerRect, { x: 100, y: 50, width: 80, height: 40 },
      `hostile opts.${key} degrades to legacy layer`);
    assert.equal(h.quadSizePx, null);
    comp.endGroup(h);
  }
  // Hostile clipRect fails closed with RangeError (never silently unclipped).
  const badClip = { opacity: 0.5, bounds: [100, 50, 80, 40] };
  Object.defineProperty(badClip, 'clipRect', {
    get() { throw new Error('evil_clip'); },
  });
  assert.throws(() => comp.beginGroup(badClip), RangeError);

  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(acquireSizes.length, 2, 'only the two degraded legacy groups acquired FBOs');
  assert.deepEqual(env.errors, []);
});

test('m1045 r2 P2-1: color-first drop-shadow(rgba()/rgb()/hsl()) parses full inner args and expands', () => {
  for (const color of ['rgba(0,0,0,0.5)', 'rgb(0,0,0)', 'hsl(120, 50%, 40%)', 'hsla(0, 50%, 50%, 0.5)']) {
    const reach = parseShadowOutset(`${color} 0 10px 30px`);
    assert.equal(reach, 55, `${color} first -> outset 55`);

    const viaFilter = computeGroupPaintBounds(PARENT, [{
      bounds: [100, 50, 80, 40],
      filter: `drop-shadow(${color} 0 10px 30px)`,
    }]);
    assert.deepEqual(viaFilter, { x: 45, y: -5, width: 190, height: 150 }, `child filter ${color}`);

    const { comp, pool, env } = setup();
    const own = comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      filter: `drop-shadow(${color} 0 10px 30px)`,
    });
    assert.deepEqual(own.layerRect, { x: 45, y: -5, width: 190, height: 150 }, `opts.filter ${color}`);
    assert.notEqual(own.quadSizePx, null);
    comp.endGroup(own);

    const child = comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      children: [{ bounds: [100, 50, 80, 40], filter: `drop-shadow(${color} 0 10px 30px)` }],
    });
    assert.deepEqual(child.layerRect, { x: 45, y: -5, width: 190, height: 150 }, `child filter beginGroup ${color}`);
    comp.endGroup(child);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }

  // Mixed chain: blur(20px) + color-first drop-shadow must include drop-shadow's 55px reach.
  const { comp, pool, env } = setup();
  const chain = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    filter: 'blur(20px) drop-shadow(rgba(0,0,0,0.5) 0 10px 30px)',
  });
  assert.deepEqual(chain.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  assert.ok(chain.layerRect.y + chain.layerRect.height - (50 + 40) >= 10 + 45,
    'drop-shadow bottom reach (dy 10 + 3*sigma 45) is covered, not just blur');
  comp.endGroup(chain);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 r2 P2-2: CSS Color 4 space-separated rgb()/hsl() never contribute shadow lengths', () => {
  assert.equal(parseShadowOutset('rgb(0 0 0 / 50%) 0 10px 30px', { boxShadow: true }), 55);
  assert.equal(parseShadowOutset('0 10px 30px rgb(0 0 0 / 50%)', { boxShadow: true }), 55);
  assert.equal(parseShadowOutset('hsl(120 50% 40% / 0.5) 5px 8px 20px'), parseShadowOutset('5px 8px 20px'));

  const shifted = parseShadowOutsetInput('rgb(10 20 30) 5px 8px 20px');
  assert.deepEqual(shifted, { offsetX: 5, offsetY: 8, blur: 20, spread: 0 });

  const { comp, pool, env } = setup();
  const first = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: 'rgb(0 0 0 / 50%) 0 10px 30px' }],
  });
  assert.deepEqual(first.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  assert.ok(first.layerRect.y + first.layerRect.height >= 90 + 55,
    'shadow bottom reach down to y=145 is inside the layer');
  comp.endGroup(first);

  const last = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px rgb(0 0 0 / 50%)' }],
  });
  assert.deepEqual(last.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  comp.endGroup(last);

  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 r2 P2-3: clipRect in page space aligns with localMatrix quad footprint and clipScissor', () => {
  const { env, pool, comp, acquireSizes } = setup();

  // 1) Full containment: page clip [100,10,120,80] contains translated placement [110,20,100,60].
  const full = comp.beginGroup({
    opacity: 0.5,
    bounds: [10, 20, 100, 60],
    matrix: [1, 0, 0, 1, 100, 0],
    clipRect: [100, 10, 120, 80],
  });
  assert.deepEqual(full.layerRect, { x: 10, y: 20, width: 100, height: 60 },
    'local capture rect stays [10,20,100,60] (not intersected with page-space clip as if local)');
  const fullParams = comp.endGroup(full);
  assert.deepEqual(fullParams.placementRect, [110, 20, 100, 60]);
  assert.equal(fullParams.quadMatrix[6], 110);
  assert.equal(fullParams.quadMatrix[7], 20);
  assert.deepEqual(fullParams.clipScissor, [100, 510, 120, 80], 'window scissor x 100..220, y 510..590');

  // 2) Partial cut: clip [200,30,100,60] overlaps translated content [200,0,100,40] in y 30..40.
  const partial = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 40],
    matrix: [1, 0, 0, 1, 200, 0],
    children: [{ bounds: [0, 0, 100, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [200, 30, 100, 60],
  });
  assert.deepEqual(partial.layerRect, { x: 0, y: 30, width: 100, height: 60 },
    'inv(localMatrix) maps clip to local [0,30,100,60]; expanded local target is [-55,-5,190,150]');
  const partialParams = comp.endGroup(partial);
  assert.deepEqual(partialParams.contentOffsetPx, [0, -30]);
  // Drawn quad covers page localMatrix * layerRect = [200,30,100,60]; content pixels captured
  // from local (x, y) land at localMatrix * (x, y), so content [200,30,100,10] is drawn inside
  // the clip and the scissor [200, 600-90=510, 100, 60] clips everything outside y 30..90.
  assert.equal(partialParams.quadMatrix[6], 200);
  assert.equal(partialParams.quadMatrix[7], 30);
  assert.deepEqual(partialParams.clipScissor, [200, 510, 100, 60],
    'scissor window box x 200..300, GL y = 600-90=510 .. 600-30=570');
  const pDraw = env.lastDraw();
  assert.equal(pDraw.scissorTest, true);
  assert.ok(env.callsTo('scissor').some((c) => c.args[0] === 200 && c.args[1] === 510 && c.args[2] === 100 && c.args[3] === 60));

  // 3) Truly disjoint page clip still fails closed with zero acquires.
  const beforeAcquires = acquireSizes.length;
  assert.throws(() => comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 100, 40],
    matrix: [1, 0, 0, 1, 200, 0],
    clipRect: [0, 0, 100, 40],
  }), /does not intersect/);
  assert.equal(acquireSizes.length, beforeAcquires);

  // 4) Scaled + translated matrix with child halo: partial clip matches quad window footprint.
  const scaled = comp.beginGroup({
    opacity: 0.5,
    bounds: [0, 0, 50, 40],
    matrix: [2, 0, 0, 2, 100, 50],
    children: [{ bounds: [0, 0, 50, 40], filter: 'blur(10px)' }],
    clipRect: [120, 60, 80, 60],
  });
  // Expanded local target: blur 10px -> outset 15 -> local [-15, -15, 80, 70].
  // Page-space clip [120,60,80,60] -> inv([2,0,0,2,100,50]) -> local [10,5,40,30].
  // Intersection: [10,5,40,30]. Quad window footprint: localMatrix * ([10,5]..[50,35]) = x 120..200, y 60..120.
  assert.deepEqual(scaled.layerRect, { x: 10, y: 5, width: 40, height: 30 });
  const scaledParams = comp.endGroup(scaled);
  const qx = scaledParams.quadMatrix[0] * 0 + scaledParams.quadMatrix[6];
  const qy = scaledParams.quadMatrix[7];
  const qw = scaledParams.quadMatrix[0] * scaledParams.quadSizePx[0];
  const qh = scaledParams.quadMatrix[4] * scaledParams.quadSizePx[1];
  assert.deepEqual([qx, qy, qw, qh], [120, 60, 80, 60]);
  const [, , sw, sh] = scaledParams.clipScissor;
  assert.deepEqual(scaledParams.clipScissor, [120, 480, 80, 60]);
  assert.ok(qx === 120 && qw === sw && qh === sh, 'quad window footprint matches scissor box');

  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 P2-1: expanded layer uploads content size to u_layerSizePx (rounded-corner SDF box), quad size to u_quadSizePx', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    radii: [20, 20, 20, 20],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' }],
  });
  assert.deepEqual(h.quadSizePx, [190, 150], 'expanded window from the 55px halo');
  assert.deepEqual(h.contentOffsetPx, [55, 55]);
  comp.endGroup(h);
  const draw = env.lastDraw();
  assert.deepEqual(draw.uniforms.u_layerSizePx, [80, 40],
    'fragment SDF box = content size; localPos = windowPos - contentOffsetPx is content-local');
  assert.deepEqual(draw.uniforms.u_quadSizePx, [190, 150], 'window size carries the expansion');
  assert.deepEqual(draw.uniforms.u_contentOffsetPx, [55, 55]);
  assert.deepEqual(draw.uniforms.u_radius, [20, 20, 20, 20]);
  const coverage = (localPos) => {
    const size = draw.uniforms.u_layerSizePx;
    const radii = draw.uniforms.u_radius;
    let r = radii[0];
    if (localPos[0] > size[0] - r && localPos[1] < r) r = radii[1];
    else if (localPos[0] > size[0] - r && localPos[1] >= size[1] - r) r = radii[2];
    else if (localPos[0] <= r && localPos[1] >= size[1] - r) r = radii[3];
    const qx = Math.abs(localPos[0] - size[0] / 2) - (size[0] / 2 - r);
    const qy = Math.abs(localPos[1] - size[1] / 2) - (size[1] / 2 - r);
    const d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    return Math.min(1, Math.max(0, 0.5 - d));
  };
  assert.ok(coverage([0.5, 0.5]) < 0.05, 'top-left outer corner rounds off');
  assert.ok(coverage([79.5, 0.5]) < 0.05, 'top-right outer corner rounds off (was 1 with quad-size box)');
  assert.ok(coverage([0.5, 39.5]) < 0.05, 'bottom-left outer corner rounds off (was 1 with quad-size box)');
  assert.ok(coverage([79.5, 39.5]) < 0.05, 'bottom-right outer corner rounds off (was 1 with quad-size box)');
  assert.ok(coverage([40, 20]) === 1, 'centre still fully covered');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1045 P2-1 r4: CSS-blend vertex footprint stays at the layerRect placement (shared u_matrix)', () => {
  const { env, pool, comp } = setup({ shiftProgram: true });
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    blendMode: 'multiply',
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' }],
  });
  comp.endGroup(h);
  const draw = env.lastDraw();
  const m = draw.uniforms.u_matrix;
  assert.deepEqual(m, [1, 0, 0, 0, 1, 0, 45, -5, 1],
    'blend path uploads quadMatrix (layerRect-anchored): the shared u_matrix drives GROUP_LAYER_VERTEX');
  // Vertex stage footprint: localPx = (q.x, 1-q.y) * quadSizePx, page = u_matrix * localPx.
  // gl_VertexID order (0,0),(1,0),(0,1),(1,1) maps to localPx (0,H),(W,H),(0,0),(W,0)
  // (the 1-q.y flip), so the spanned page set is (45,-5)..(235,145) — the layerRect
  // placement, NOT shifted by +contentOffsetPx.
  const q = draw.uniforms.u_quadSizePx;
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => {
    const lx = x * q[0];
    const ly = (1 - y) * q[1];
    return [m[0] * lx + m[3] * ly + m[6], m[1] * lx + m[4] * ly + m[7]];
  });
  assert.deepEqual(corners, [[45, 145], [235, 145], [45, -5], [235, -5]],
    'vertex quad spans the layerRect placement, NOT shifted by +contentOffsetPx');
  // Fragment blend page: localPos = windowPos - offset; the built-in fragment
  // has no second matrix uniform, so page_frag = u_matrix*localPos + shift.
  // The shift uniform carries localMatrix_linear * contentOffsetPx; custom
  // programs without it keep the legacy offset sample. Pin the shift value.
  assert.deepEqual(draw.uniforms.u_backdropPageShift, [55, 55],
    'fragment page correction = contentOffsetPx rotated by localMatrix');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

// M1045 P2-2 (r4): the M872 explicit-extent CSS-blend case (bounds [10,20,100,60],
// extent [0,10,130,90], offset [10,10]) must be repaired by the same quadMatrix
// upload, not shifted by its [10,10] offset. A program compiled from the current
// blur.mjs declares no u_backdropPageShift (unknown uniform locations resolve
// null and are skipped), so the backdrop sample stays legacy-offset — pinning
// that u_quadSizePx/u_layerSize/u_layerSizePx keep their established meanings.
test('m1045 P2-2 r4: M872 explicit-extent blend group keeps quadMatrix + content u_layerSizePx', () => {
  const { env, pool, comp } = setup({ shiftProgram: true });
  const h = comp.beginGroup({
    opacity: 1,
    bounds: [10, 20, 100, 60],
    extent: [0, 10, 130, 90],
    blendMode: 'multiply',
  });
  assert.deepEqual(h.layerRect, { x: 0, y: 10, width: 130, height: 90 });
  const params = comp.endGroup(h);
  const draw = env.lastDraw();
  assert.deepEqual(draw.uniforms.u_matrix, [1, 0, 0, 0, 1, 0, 0, 10, 1],
    'u_matrix is quadMatrix (extent-anchored), so the vertex quad spans (0,10)..(130,100)');
  assert.deepEqual(params.quadMatrix, [1, 0, 0, 0, 1, 0, 0, 10, 1]);
  assert.deepEqual(params.contentMatrix, [1, 0, 0, 0, 1, 0, 10, 20, 1],
    'contentMatrix stays available for host draw loops; not uploaded to shared u_matrix');
  assert.deepEqual(draw.uniforms.u_layerSizePx, [100, 60], 'content size (P2-1 r3, shader-correct)');
  assert.deepEqual(draw.uniforms.u_quadSizePx, [130, 90]);
  assert.deepEqual(draw.uniforms.u_layerSize, [130, 90]);
  assert.deepEqual(draw.uniforms.u_backdropPageShift, [10, 10],
    'fragment page correction for the [10,10] extent offset');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045 P2-2: CSS-blend halo snapshots the quad footprint and u_matrix maps localPos to its fragment page', () => {
  const { env, pool, comp } = setup({ shiftProgram: true });
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    blendMode: 'multiply',
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' }],
  });
  assert.deepEqual(h.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  env.state.copyHistory.length = 0;
  const params = comp.endGroup(h);
  assert.deepEqual(params.backdropRect, [45, 0, 190, 145],
    'backdrop snapshot covers the expanded quad footprint, not only the content box');
  const draw = env.lastDraw();
  assert.deepEqual(draw.uniforms.u_matrix, [1, 0, 0, 0, 1, 0, 45, -5, 1],
    'blend-path u_matrix is quadMatrix (P2-1 r4): the vertex stage owns the shared uniform');
  assert.deepEqual(draw.uniforms.u_layerSizePx, [80, 40], 'blend path also uploads content size (P2-1)');
  assert.deepEqual(draw.uniforms.u_quadSizePx, [190, 150]);
  assert.deepEqual(draw.uniforms.u_contentOffsetPx, [55, 55]);
  assert.deepEqual(draw.uniforms.u_backdropPageShift, [55, 55],
    'fragment page correction = localMatrix_linear * contentOffsetPx');
  const m = draw.uniforms.u_matrix;
  const shift = draw.uniforms.u_backdropPageShift;
  const pageX = m[0] * 20 + m[3] * 20 + m[6] + shift[0];
  const pageY = m[1] * 20 + m[4] * 20 + m[7] + shift[1];
  assert.deepEqual([pageX, pageY], [120, 70],
    'fragment page (u_matrix*localPos + shift) = localMatrix*(rect+localPos)');
  assert.deepEqual(params.quadMatrix, [1, 0, 0, 0, 1, 0, 45, -5, 1]);
  assert.deepEqual(params.contentMatrix, [1, 0, 0, 0, 1, 0, 100, 50, 1]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('m1477 (replaces m1045 P2-3 silent midpoint cap): huge beginGroup outsets fail fast; within-limit halo keeps both-side margins exact', () => {
  // The pure-geometry helper keeps its documented M1045 cap for standalone callers.
  const huge = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: 'blur(1e9px)' }]);
  assert.equal(huge.width, GROUP_LAYER_MAX_DIMENSION);
  assert.equal(huge.height, GROUP_LAYER_MAX_DIMENSION);
  assert.deepEqual([huge.x, huge.y], [-8052, -8122], 'window centred on content midpoint, not pinned to contentEdge - cap');
  assert.ok(huge.x < PARENT.x && PARENT.x + PARENT.width < huge.x + huge.width,
    'both left and right margins > 0');
  assert.ok(huge.y < PARENT.y && PARENT.y + PARENT.height < huge.y + huge.height,
    'both top and bottom margins > 0');

  const { env, pool, comp, acquireSizes } = setup();
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      children: [{ bounds: [100, 50, 80, 40], filter: 'blur(1e9px)' }],
    }),
    (err) => err instanceof RenderContractError && err.code === 'FBO_EXTENT_EXCEEDS_LIMIT'
      && err.context.maxWidth === 2048 && err.context.maxHeight === 2048,
    'huge blur halo fails fast instead of clamping to a 2048x2048 window',
  );
  assert.throws(
    () => comp.beginGroup({
      opacity: 0.5,
      bounds: [100, 50, 80, 40],
      children: [{ bounds: [100, 50, 80, 40], boxShadow: '1e9px 0 0 black' }],
    }),
    (err) => err instanceof RenderContractError && err.code === 'FBO_EXTENT_EXCEEDS_LIMIT'
      && err.context.requiredWidth > 2048,
    'huge rightward shadow fails fast instead of clipping at x=180',
  );
  assert.equal(acquireSizes.length, 0, 'no FBO acquired for the rejected huge halos');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);

  // Within limit the exact halo is kept with symmetric margins on every side —
  // contentOffsetPx/quadSizePx track the unclamped desired window.
  const within = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'blur(600px)' }],
  });
  assert.deepEqual(within.layerRect, { x: -800, y: -850, width: 1880, height: 1840 },
    'exact desired halo: reach 3*sigma=900 kept on every side');
  assert.deepEqual(within.contentOffsetPx, [900, 900]);
  assert.deepEqual(within.quadSizePx, [1880, 1840]);
  assert.equal(within.layerRect.x + within.layerRect.width - (100 + 80), 900,
    'right margin non-zero');
  assert.equal(within.layerRect.y + within.layerRect.height - (50 + 40), 900,
    'bottom margin non-zero');
  comp.endGroup(within);
  assert.equal(acquireSizes.length, 1);
  assert.deepEqual(acquireSizes[0], [1880, 1840]);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
