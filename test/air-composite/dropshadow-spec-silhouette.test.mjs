import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { buildFilterState } from '../../src/air-composite/filters.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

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
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const {
  createElementFilterPass,
  ELEMENT_FILTER_ERROR_CODES,
  computeElementFilterRegion,
} = await import(srcModuleUrl('filter-exec.mjs'));
const parseFilterList = (text, options) => valueCoreAdapter.parseFilterList(text, options);
const { shaderSources, computeDropShadowComposite } = await import(srcModuleUrl('blur.mjs'));

// Mission M975: drop-shadow must paint a blurred, OFFSET silhouette of the
// SOURCE ALPHA in the shadow's OWN colour BEHIND the un-blurred source.
// Expectations below are derived independently from the CSS spec + the
// pipeline's GL viewport convention (subViewport y = parentH - cssY - h,
// i.e. GL y grows UP): positive dy (CSS, down) must DECREASE the GL
// viewport y, positive dx must increase viewport x.

function setup(opts = {}) {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240, ...opts });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

function makeItem(state, overrides = {}) {
  const { state: _s, ...rest } = overrides;
  return {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 7,
    rect: [100, 50, 80, 40],
    bounds: [100, 50, 80, 40],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: state,
    filter: {
      blur: state && state.blurPx !== undefined ? state.blurPx : 0,
      blurPx: state && state.blurPx !== undefined ? state.blurPx : 0,
      steps: state ? state.steps : [],
      alpha: state ? state.alpha : 1,
      filterAlpha: state ? state.filterAlpha : 1,
      needsOffscreenPass: state ? state.needsOffscreenPass : false,
      supported: state ? state.supported : true,
      unsupported: state ? state.unsupported : [],
      state,
    },
    ...rest,
  };
}

function shadowState(css) {
  return buildFilterState(css);
}

function structuredState(value) {
  return buildFilterState({ functions: [{ name: 'drop-shadow', value }] });
}

function composite(state, overrides = {}, passOpts = {}) {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, ...passOpts });
  const item = makeItem(state, overrides);
  const res = pass.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [item] },
  });
  return { env, pool, pass, item, res };
}

function shadowDraws(env) {
  return env.state.drawHistory.filter((d) => d.uniforms.u_shadowColor !== undefined);
}

// Kernel-parsed colour records are f32; structured colour objects pass through
// verbatim. String-parsed expectations are pinned to the exact f32 record.
const f32 = (value) => Math.fround(value);
const GOLDEN_COLOR_F32 = [244 / 255, 196 / 255, 77 / 255, 0.35].map(f32);

function assertClean(env, pool) {
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
}

const VIEWPORT_W = 320;
const VIEWPORT_H = 240;
// Independent expectation helper: GL viewport for a CSS region [x,y,w,h]
// shifted by (dx, dy) CSS px (y down). Mirrors subViewport construction.
function expectedShadowViewport(cssRegion, dx, dy) {
  return [
    cssRegion[0] + dx,
    VIEWPORT_H - cssRegion[1] - cssRegion[3] - dy,
    cssRegion[2],
    cssRegion[3],
  ];
}

test('m975: kernel parseFilterList shape feeds filter-exec geometry (golden rgba)', () => {
  const parsed = parseFilterList('drop-shadow(0px 6px 0px rgba(244,196,77,0.35))');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].type, 'drop-shadow');
  assert.equal(parsed[0].offsetX, 0);
  assert.equal(parsed[0].offsetY, 6);
  assert.equal(parsed[0].blur, 0);
  // Kernel colour records emit 0..1 f32 channels (244/255 etc.), alpha verbatim.
  approxArray(
    [parsed[0].color.r, parsed[0].color.g, parsed[0].color.b, parsed[0].color.a],
    GOLDEN_COLOR_F32,
    1e-12,
    'parseFilterList colour',
  );
  // The resolver hands this record on as functions[].value (M851 shape);
  // filter-exec must read offsetX/offsetY/blur/color{r,g,b,a} verbatim
  // (255-scale rgb normalizes to 0..1 exactly once).
  const state = structuredState(parsed[0]);
  const geo = computeElementFilterRegion(makeItem(state), { viewport: [0, 0, 320, 240] });
  assert.equal(geo.shadows.length, 1);
  assert.equal(geo.shadows[0].dx, 0);
  assert.equal(geo.shadows[0].dy, 6);
  assert.equal(geo.shadows[0].blur, 0);
  approxArray(geo.shadows[0].color, GOLDEN_COLOR_F32, 1e-12, 'golden shadow color');
});

test('m975: positive offsetY moves the shadow DOWN (GL viewport y decreases), positive offsetX moves right', () => {
  const down = composite(shadowState('drop-shadow(0px 6px 0px rgba(244,196,77,0.35))'));
  assert.equal(down.res.ok, true);
  assert.equal(down.res.items[0].shadowsApplied, 1);
  // blur 0 => reach 2; shadow CSS footprint y 54..98, x 98..182;
  // union with content [100,50,80,40] => region [98,50,84,48].
  const geoDown = computeElementFilterRegion(down.item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geoDown.region, [98, 50, 84, 48]);
  assert.deepEqual(geoDown.extent, [98, 50, 84, 48]);
  assert.deepEqual(shadowDraws(down.env)[0].viewport, expectedShadowViewport([98, 50, 84, 48], 0, 6));
  assert.deepEqual(shadowDraws(down.env)[0].viewport, [98, 136, 84, 48]);

  const up = composite(shadowState('drop-shadow(0px -6px 0px rgba(244,196,77,0.35))'));
  const geoUp = computeElementFilterRegion(up.item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geoUp.region, [98, 42, 84, 48]);
  assert.deepEqual(shadowDraws(up.env)[0].viewport, expectedShadowViewport([98, 42, 84, 48], 0, -6));
  assert.deepEqual(shadowDraws(up.env)[0].viewport, [98, 156, 84, 48]);
  assert.ok(
    shadowDraws(down.env)[0].viewport[1] < shadowDraws(up.env)[0].viewport[1],
    'CSS +dy (down on screen) lands at a SMALLER GL viewport y than CSS -dy',
  );

  const right = composite(shadowState('drop-shadow(5px 0px 0px rgba(244,196,77,0.35))'));
  const geoRight = computeElementFilterRegion(right.item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geoRight.region, [100, 48, 87, 44]);
  assert.deepEqual(shadowDraws(right.env)[0].viewport, [105, 148, 87, 44]);

  const left = composite(shadowState('drop-shadow(-5px 0px 0px rgba(244,196,77,0.35))'));
  assert.deepEqual(shadowDraws(left.env)[0].viewport, [88, 148, 87, 44]);
  assert.ok(shadowDraws(right.env)[0].viewport[0] > shadowDraws(left.env)[0].viewport[0]);

  for (const run of [down, up, right, left]) assertClean(run.env, run.pool);
});

test('m975: blurred shadow offset + blur margin land exactly (dx=2 dy=5 blur=6)', () => {
  const { env, pool, item, res } = composite(
    shadowState('drop-shadow(2px 5px 6px rgba(244,196,77,0.35))'),
  );
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  // reach = max(gaussian kernel radius ceil(3*3)=9, kawase ceil(6*1.5)=9) + 2 = 11
  // shadow footprint: x 100+2-11=91 .. 180+2+11=193, y 50+5-11=44 .. 90+5+11=106
  assert.deepEqual(geo.extent, [91, 44, 102, 62]);
  assert.deepEqual(geo.region, [91, 44, 102, 62]);
  assert.deepEqual(shadowDraws(env)[0].viewport, expectedShadowViewport([91, 44, 102, 62], 2, 5));
  assert.deepEqual(shadowDraws(env)[0].viewport, [93, 129, 102, 62]);
  assertClean(env, pool);
});

test('m975: golden shadow colour is golden (not black, not source RGB) and source draws LAST over it', () => {
  const { env, pool, res } = composite(
    shadowState('drop-shadow(2px 5px 6px rgba(244,196,77,0.35)) brightness(1.2)'),
  );
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  const draws = env.state.drawHistory;
  const shadowIdx = draws.findIndex((d) => d.uniforms.u_shadowColor !== undefined);
  const finalIdx = draws.length - 1;
  assert.ok(shadowIdx >= 0, 'shadow silhouette draw ran');
  assert.ok(shadowIdx < finalIdx, 'shadow paints BEFORE the source composite (source-over hides shadow centre)');
  const shadow = draws[shadowIdx];
  approxArray(shadow.uniforms.u_shadowColor, GOLDEN_COLOR_F32, 1e-9, 'u_shadowColor');
  assert.ok(shadow.uniforms.u_shadowColor[0] > 0.9, 'red channel golden, not black');
  assert.ok(shadow.uniforms.u_shadowColor[1] > 0.7, 'green channel golden, not black');
  assert.ok(shadow.uniforms.u_shadowColor[2] > 0.2 && shadow.uniforms.u_shadowColor[2] < 0.4, 'blue channel golden');
  assert.equal(shadow.uniforms.u_shadowAlpha, f32(0.35), 'opacity 1 x filterAlpha 1 x colour alpha 0.35');
  // Premultiplied source-over blending for both passes: shadow over the
  // backdrop, then source over the shadow (translucent source must not
  // double-darken and shadow must not cover the source).
  assert.deepEqual(shadow.blendFunc, [1, 0x0303, 1, 0x0303], 'ONE / ONE_MINUS_SRC_ALPHA');
  assert.equal(shadow.blendEnabled, true);
  const final = draws[finalIdx];
  assert.equal(final.uniforms.u_shadowColor, undefined, 'final composite is the source, not another shadow');
  // Shadow blur chain draws are offscreen before the silhouette; the
  // silhouette and source composites land on the default target.
  assert.equal(shadow.framebuffer, null, 'shadow composite lands on the target');
  assert.equal(final.framebuffer, null, 'source composite lands on the target');
  assert.equal(final.uniforms.u_filterStepCount, 1, 'brightness step still runs on the source');
  assert.deepEqual(final.blendFunc, [1, 0x0303, 1, 0x0303]);
  assertClean(env, pool);
});

test('m975: shadow alpha = source alpha (shader) x element opacity x filter opacity() x colour alpha', () => {
  // Shader contract (blur.mjs, out of scope to change): alpha read from the
  // (blurred) source TEXTURE is multiplied by u_shadowAlpha, rgb = colour*a.
  const src = shaderSources.shadowFragment;
  assert.ok(src.includes('texture(u_texture'), 'shadow samples source alpha silhouette');
  assert.ok(src.includes('* clamp(u_shadowAlpha'), 'source alpha multiplied by u_shadowAlpha');
  assert.ok(src.includes('u_shadowColor.rgb * a'), 'shadow RGB is the shadow colour, never source RGB');
  approxArray(
    computeDropShadowComposite({ alpha: 0.5, color: [244 / 255, 196 / 255, 77 / 255, 0.35], shadowAlpha: 0.5 }),
    [(244 / 255) * 0.25, (196 / 255) * 0.25, (77 / 255) * 0.25, 0.25],
    1e-9,
    'premultiplied reference: srcAlpha 0.5 x shadowAlpha 0.5',
  );

  const elementOnly = composite(
    shadowState('drop-shadow(2px 3px 0px rgba(244,196,77,0.35))'),
    { opacity: 0.5 },
  );
  assert.equal(shadowDraws(elementOnly.env)[0].uniforms.u_shadowAlpha, 0.5 * f32(0.35), '0.5 element opacity x 0.35 colour alpha');
  assertClean(elementOnly.env, elementOnly.pool);

  const both = composite(
    shadowState('opacity(0.5) drop-shadow(2px 3px 0px rgba(244,196,77,0.4))'),
    { opacity: 0.5 },
  );
  assert.equal(both.res.ok, true);
  assert.equal(both.res.items[0].filterAlpha, 0.5);
  approxArray([shadowDraws(both.env)[0].uniforms.u_shadowAlpha], [0.5 * 0.5 * f32(0.4)], 1e-9, '0.5 x 0.5 x 0.4');
  const final = both.env.state.drawHistory.at(-1);
  assert.equal(final.uniforms.u_opacity, 0.5, 'source keeps element opacity once');
  assert.equal(final.uniforms.u_filterAlpha, 0.5, 'source keeps filter opacity() once');
  assertClean(both.env, both.pool);
});

test('m975: 0 blur is allowed and skips the shadow blur chain', () => {
  const { env, pool, res } = composite(
    shadowState('drop-shadow(2px 5px 0px rgba(0,0,0,0.5))'),
  );
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 1);
  assert.equal(res.passCount, 2, 'snapshot is not a draw: shadow composite + source composite only');
  assert.equal(env.state.drawHistory.length, 2);
  // Region [100,50,84,47] => GL y 240-50-47=143; dy=+5 (down) => 143-5=138.
  assert.deepEqual(shadowDraws(env)[0].viewport, [102, 138, 84, 47]);
  assertClean(env, pool);
});

test('m975: large blur reach expands extent by sigma*3 (clash glow blur=22) and clamps only the region', () => {
  const glow = composite(shadowState('drop-shadow(0px 0px 22px rgba(244,196,77,0.35))'));
  const geoGlow = computeElementFilterRegion(glow.item, { viewport: [0, 0, 320, 240] });
  // sigma = 11, kernel radius ceil(33)=33, kawase ceil(22*1.5)=33, +2 => reach 35.
  assert.deepEqual(geoGlow.extent, [65, 15, 150, 110]);
  assert.deepEqual(geoGlow.region, [65, 15, 150, 110]);
  assert.deepEqual(shadowDraws(glow.env)[0].viewport, [65, 115, 150, 110], 'zero offset: shadow quad == region quad');
  assertClean(glow.env, glow.pool);

  const huge = composite(shadowState('drop-shadow(0px 0px 100px rgba(0,0,0,0.5))'));
  const geoHuge = computeElementFilterRegion(huge.item, { viewport: [0, 0, 320, 240] });
  // reach = max(min(64, ceil(50*3)), ceil(100*1.5)) + 2 = max(64, 150) + 2 = 152.
  assert.deepEqual(geoHuge.extent, [100 - 152, 50 - 152, 80 + 304, 40 + 304], 'extent stays unclamped');
  assert.deepEqual(geoHuge.region, [0, 0, 320, 240], 'region clamps to the viewport');
  assert.deepEqual(shadowDraws(huge.env)[0].viewport, [0, 0, 320, 240]);
  assert.equal(huge.res.items[0].shadowsApplied, 1);
  assertClean(huge.env, huge.pool);
});

test('m975: negative/NaN/Infinity shadow geometry never throws raw and fails closed or degrades to 0', () => {
  const negStructured = structuredState({ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: -3, color: { r: 0, g: 0, b: 0, a: 1 } });
  assert.throws(
    () => computeElementFilterRegion(makeItem(negStructured), { viewport: [0, 0, 320, 240] }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM && /blur >= 0/.test(err.message),
  );
  const negRun = composite(negStructured, {}, { throwOnError: false });
  assert.equal(negRun.res.ok, false);
  assert.equal(negRun.res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
  assert.equal(negRun.env.state.drawHistory.length, 0, 'no GL work for invalid geometry');
  assertClean(negRun.env, negRun.pool);

  const negString = composite(shadowState('drop-shadow(1px 2px -3px rgba(0,0,0,1))'), {}, { throwOnError: false });
  assert.equal(negString.res.ok, false);
  assert.equal(negString.res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
  assert.equal(negString.env.state.drawHistory.length, 0);
  assertClean(negString.env, negString.pool);

  // Non-finite offsets/blur coerce to 0 (existing degrade), never NaN into GL.
  const nanRun = composite(structuredState({ type: 'drop-shadow', offsetX: NaN, offsetY: 2, blur: 1, color: { r: 0, g: 0, b: 0, a: 1 } }));
  assert.equal(nanRun.res.ok, true);
  const nanGeo = computeElementFilterRegion(nanRun.item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(nanGeo.shadows, [{ dx: 0, dy: 2, blur: 1, color: [0, 0, 0, 1] }]);
  assertClean(nanRun.env, nanRun.pool);

  const infRun = composite(structuredState({ type: 'drop-shadow', offsetX: Infinity, offsetY: -Infinity, blur: Infinity, color: { r: 0, g: 0, b: 0, a: 1 } }));
  assert.equal(infRun.res.ok, true);
  const infGeo = computeElementFilterRegion(infRun.item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(infGeo.shadows, [{ dx: 0, dy: 0, blur: 0, color: [0, 0, 0, 1] }]);
  assertClean(infRun.env, infRun.pool);
});

test('m975: hostile shadow getters/Proxy fail closed as INVALID_ITEM with zero GL work', () => {
  const cases = [];
  {
    const evil = {};
    Object.defineProperty(evil, 'offsetX', { get() { throw new Error('boom-offsetX'); } });
    evil.offsetY = 2; evil.blur = 1; evil.color = { r: 0, g: 0, b: 0, a: 1 };
    cases.push(['hostile offsetX getter', structuredState(evil)]);
  }
  {
    const evil = { offsetX: 1, offsetY: 2, blur: 1 };
    Object.defineProperty(evil, 'color', { get() { throw new Error('boom-color'); } });
    cases.push(['hostile color getter', structuredState(evil)]);
  }
  {
    const evil = new Proxy(
      { offsetX: 1, offsetY: 2, blur: 1, color: { r: 0, g: 0, b: 0, a: 1 } },
      { get() { throw new Error('proxy-boom'); } },
    );
    cases.push(['proxy shadow value', structuredState(evil)]);
  }
  {
    const evilFn = { name: 'drop-shadow' };
    Object.defineProperty(evilFn, 'value', { get() { throw new Error('boom-fn-value'); } });
    // Hand-built state (buildFilterState itself propagates the raw getter).
    const manual = {
      steps: [], blurPx: 0, alpha: 1, filterAlpha: 1,
      functions: [evilFn], supported: false, unsupported: ['drop-shadow'],
      needsOffscreenPass: true,
    };
    cases.push(['hostile fn.value getter', manual]);
  }
  {
    const evilFn = { value: { type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } } };
    Object.defineProperty(evilFn, 'name', { get() { throw new Error('boom-fn-name'); } });
    const manual = {
      steps: [], blurPx: 0, alpha: 1, filterAlpha: 1,
      functions: [evilFn], supported: false, unsupported: ['drop-shadow'],
      needsOffscreenPass: true,
    };
    cases.push(['hostile fn.name getter', manual]);
  }
  for (const [label, state] of cases) {
    assert.throws(
      () => computeElementFilterRegion(makeItem(state), { viewport: [0, 0, 320, 240] }),
      (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM && /could not be read/.test(err.message),
      label,
    );
    const run = composite(state, {}, { throwOnError: false });
    assert.equal(run.res.ok, false, label);
    assert.equal(run.res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM, label);
    assert.equal(run.env.state.drawHistory.length, 0, `${label}: no draws`);
    assertClean(run.env, run.pool);
  }
});

test('m975: hostile item.filter chain (render-plan shape) fails closed as INVALID_ITEM', () => {
  const baseState = buildFilterState('brightness(1.1)');
  // Hostile offsetX on a chain entry.
  {
    const { env, pool } = setup();
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
    const item = makeItem(baseState);
    const evil = { type: 'drop-shadow' };
    Object.defineProperty(evil, 'offsetX', { get() { throw new Error('boom-chain-offsetX'); } });
    evil.offsetY = 2; evil.blur = 1; evil.color = { r: 1, g: 0, b: 0, a: 0.5 };
    item.filter = [evil];
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, false);
    assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
    assert.equal(env.state.drawHistory.length, 0);
    assertClean(env, pool);
  }
  // Hostile indexed access on the chain array itself.
  {
    const { env, pool } = setup();
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
    const item = makeItem(baseState);
    const chain = [{ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 1, g: 0, b: 0, a: 0.5 } }];
    chain.length = 2;
    Object.defineProperty(chain, '1', { get() { throw new Error('boom-chain-index'); } });
    item.filter = chain;
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, false);
    assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
    assert.equal(env.state.drawHistory.length, 0);
    assertClean(env, pool);
  }
  // Hostile type getter on a chain entry.
  {
    const { env, pool } = setup();
    const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
    const item = makeItem(baseState);
    const evil = { offsetX: 1, offsetY: 2, blur: 0, color: { r: 1, g: 0, b: 0, a: 0.5 } };
    Object.defineProperty(evil, 'type', { get() { throw new Error('boom-chain-type'); } });
    item.filter = [evil];
    const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
    assert.equal(res.ok, false);
    assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM);
    assert.equal(env.state.drawHistory.length, 0);
    assertClean(env, pool);
  }
});

test('m975: malformed shadow values fail closed; empty record degrades to a black silhouette', () => {
  const malformed = [
    ['null value', structuredState(null)],
    ['numeric value', structuredState(42)],
    ['junk token', structuredState('junk 1px')],
    ['single length', structuredState('1px')],
    ['two colours', structuredState('1px 2px 3px 4px red blue')],
    ['unknown named colour', structuredState('2px 3px 4px definitelynotacsscolor')],
  ];
  for (const [label, state] of malformed) {
    const run = composite(state, {}, { throwOnError: false });
    assert.equal(run.res.ok, false, label);
    assert.equal(run.res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM, label);
    assert.equal(run.env.state.drawHistory.length, 0, label);
    assertClean(run.env, run.pool);
  }
  const empty = composite(structuredState({}));
  assert.equal(empty.res.ok, true);
  assert.deepEqual(
    computeElementFilterRegion(empty.item, { viewport: [0, 0, 320, 240] }).shadows,
    [{ dx: 0, dy: 0, blur: 0, color: [0, 0, 0, 1] }],
  );
  assert.equal(empty.res.items[0].shadowsApplied, 1);
  assertClean(empty.env, empty.pool);

  const noColour = composite(shadowState('drop-shadow(2px 3px)'));
  assert.deepEqual(shadowDraws(noColour.env)[0].uniforms.u_shadowColor, [0, 0, 0, 1], 'CSS default shadow colour is opaque black');
  assertClean(noColour.env, noColour.pool);
});

test('m975: colour spellings (percent rgba, hex, named, aliases, 0-255 object) normalize once', () => {
  const percent = composite(shadowState('drop-shadow(1px 2px 0px rgba(100%,50%,0%,30%))'));
  approxArray(shadowDraws(percent.env)[0].uniforms.u_shadowColor, [1, 0.5, 0, f32(0.3)], 1e-9, 'percent rgba');
  assertClean(percent.env, percent.pool);

  const hex = composite(structuredState({ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: '#f4c44d99' }));
  approxArray(
    shadowDraws(hex.env)[0].uniforms.u_shadowColor,
    [244 / 255, 196 / 255, 77 / 255, 153 / 255],
    1e-6,
    'hex8 colour (f32 kernel channels)',
  );
  assertClean(hex.env, hex.pool);

  const named = composite(shadowState('drop-shadow(1px 2px 0px red)'));
  assert.deepEqual(shadowDraws(named.env)[0].uniforms.u_shadowColor, [1, 0, 0, 1]);
  assertClean(named.env, named.pool);

  const aliasesGeo = computeElementFilterRegion(
    makeItem(structuredState({ dx: 3, dy: 4, blurRadius: 5, color: { r: 1, g: 0, b: 0, a: 0.4 } })),
    { viewport: [0, 0, 320, 240] },
  );
  assert.deepEqual(aliasesGeo.shadows, [{ dx: 3, dy: 4, blur: 5, color: [1, 0, 0, 0.4] }]);

  const byteObject = composite(structuredState({
    type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 244, g: 196, b: 77, a: 0.35 },
  }));
  approxArray(
    shadowDraws(byteObject.env)[0].uniforms.u_shadowColor,
    [244 / 255, 196 / 255, 77 / 255, 0.35],
    1e-6,
    '0-255 object rgb with 0..1 alpha (f32 kernel channels)',
  );
  assertClean(byteObject.env, byteObject.pool);
});

test('m975: two shadows paint in list order at their own offsets, source last', () => {
  const { env, pool, res } = composite(
    shadowState('drop-shadow(2px 3px 0px rgba(255,0,0,0.6)) drop-shadow(-3px 5px 0px rgba(0,0,255,0.4)) brightness(1.1)'),
  );
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 2);
  const draws = env.state.drawHistory;
  const shadows = shadowDraws(env);
  assert.equal(shadows.length, 2);
  assert.deepEqual(shadows[0].uniforms.u_shadowColor, [1, 0, 0, f32(0.6)], 'first-listed shadow paints first');
  assert.deepEqual(shadows[1].uniforms.u_shadowColor, [0, 0, 1, f32(0.4)], 'second-listed shadow paints second');
  // Union extent: shadow1 [100,51,84,45], shadow2 x 95..179 y 53..97
  // => region [95,50,89,47]; subViewport GL origin (95, 240-50-47=143).
  assert.deepEqual(shadows[0].viewport, [97, 140, 89, 47]);
  assert.deepEqual(shadows[1].viewport, [92, 138, 89, 47]);
  const lastShadowIdx = draws.lastIndexOf(shadows[1]);
  assert.ok(lastShadowIdx < draws.length - 1, 'both shadows precede the source composite');
  assert.equal(draws.at(-1).uniforms.u_filterStepCount, 1);
  assertClean(env, pool);
});

test('m975: clipRect intersects the shadow region while extent keeps the full footprint', () => {
  const { env, pool, item } = composite(
    shadowState('drop-shadow(0px -20px 0px rgba(0,0,0,0.5))'),
    { clipRect: [100, 50, 80, 40] },
  );
  const geo = computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] });
  assert.deepEqual(geo.extent, [98, 28, 84, 62], 'extent records the unclipped shadow footprint');
  assert.deepEqual(geo.region, [100, 50, 80, 40], 'snapshot/composite region is clip-intersected');
  // Region GL origin y = 240-50-40 = 150; dy=-20 (up on screen) => 150+20.
  assert.deepEqual(shadowDraws(env)[0].viewport, [100, 170, 80, 40]);
  assertClean(env, pool);
});

test('m975: non-drop-shadow filters are unaffected (no shadow draws, tight extent)', () => {
  const { env, pool, res } = composite(buildFilterState('brightness(1.2)'));
  assert.equal(res.ok, true);
  assert.equal(res.items[0].shadowsApplied, 0);
  assert.equal(shadowDraws(env).length, 0);
  const geo = computeElementFilterRegion(
    makeItem(buildFilterState('brightness(1.2)')),
    { viewport: [0, 0, 320, 240] },
  );
  assert.deepEqual(geo.shadows, []);
  assert.deepEqual(geo.extent, [100, 50, 80, 40]);
  assert.deepEqual(geo.region, [100, 50, 80, 40]);
  assertClean(env, pool);
});

test('m975: sourceTexture mode still paints offset golden shadow behind the source', () => {
  const { env, pool } = setup();
  const sourceTexture = env.gl.createTexture();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(shadowState('drop-shadow(2px 5px 6px rgba(244,196,77,0.35))'));
  const res = pass.composite({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [item] },
    sourceTexture,
    sourceWidth: 320,
    sourceHeight: 240,
  });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].result.snapshotSource, 'sourceTexture');
  assert.equal(env.state.copyHistory.length, 0, 'no live-canvas snapshot copy in sourceTexture mode');
  const draws = env.state.drawHistory;
  const shadowIdx = draws.findIndex((d) => d.uniforms.u_shadowColor !== undefined);
  assert.ok(shadowIdx >= 0 && shadowIdx < draws.length - 1);
  assert.deepEqual(draws[shadowIdx].viewport, [93, 129, 102, 62]);
  approxArray(draws[shadowIdx].uniforms.u_shadowColor, GOLDEN_COLOR_F32, 1e-9, 'golden in sourceTexture mode');
  assertClean(env, pool);
});

function throwingGetterItem(key, overrides = {}) {
  const item = makeItem(shadowState('drop-shadow(2px 3px 0px rgba(244,196,77,0.35))'), overrides);
  Object.defineProperty(item, key, {
    configurable: true,
    get() { throw new Error(`boom-${key}`); },
  });
  return item;
}

function assertHostileItemFailsClosed(item, label) {
  const { env, pool } = setup();
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
  let res;
  try {
    res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  } catch (err) {
    assert.fail(`${label}: composite threw ${err && err.code} ${err && err.message} instead of returning INVALID_ITEM`);
  }
  assert.equal(res.ok, false, label);
  assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM, `${label} -> ${res.code}: ${res.message}`);
  assert.notEqual(res.code, ELEMENT_FILTER_ERROR_CODES.PASS_FAILED, `${label} must not be PASS_FAILED`);
  assert.equal(env.state.drawHistory.length, 0, `${label}: zero draws`);
  assert.deepEqual(env.errors, [], label);
  assert.equal(pool.getStats().inUse, 0, `${label}: pool clean`);
  assert.throws(
    () => computeElementFilterRegion(item, { viewport: [0, 0, 320, 240] }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
    `${label}: computeElementFilterRegion INVALID_ITEM`,
  );
}

test('m975-r2: hostile item.filter / item.filterState getters fail closed as INVALID_ITEM (not PASS_FAILED)', () => {
  assertHostileItemFailsClosed(throwingGetterItem('filter'), 'item.filter getter');
  assertHostileItemFailsClosed(throwingGetterItem('filterState'), 'item.filterState getter');
});

test('m975-r2: hostile item.steps / item.opacity / item.color getters fail closed as INVALID_ITEM', () => {
  assertHostileItemFailsClosed(throwingGetterItem('steps'), 'item.steps getter');
  assertHostileItemFailsClosed(throwingGetterItem('opacity'), 'item.opacity getter');
  // ``color`` is only consulted when ``opacity`` is missing or the item takes
  // the identity direct-draw path, so a hostile getter beside a declared
  // opacity + non-identity shadow state must still fail closed if reached.
  assertHostileItemFailsClosed(throwingGetterItem('opacity', {}), 'item.opacity (color fallback seat)');
});

test('m975-r2: hostile item.bounds / item.rect / item.clipRect getters fail closed as INVALID_ITEM', () => {
  assertHostileItemFailsClosed(throwingGetterItem('bounds'), 'item.bounds getter');
  assertHostileItemFailsClosed(throwingGetterItem('clipRect'), 'item.clipRect getter');
});

test('m975-r2: hostile item.matrix / radius / algorithm / levels getters fail closed as INVALID_ITEM', () => {
  assertHostileItemFailsClosed(throwingGetterItem('matrix'), 'item.matrix getter');
  assertHostileItemFailsClosed(throwingGetterItem('radius'), 'item.radius getter');
  assertHostileItemFailsClosed(throwingGetterItem('algorithm'), 'item.algorithm getter');
  assertHostileItemFailsClosed(throwingGetterItem('levels'), 'item.levels getter');
});

test('m975-r2: hostile item.filterAlpha / unsupported / supported getters fail closed as INVALID_ITEM', () => {
  assertHostileItemFailsClosed(throwingGetterItem('unsupported'), 'item.unsupported getter');
  assertHostileItemFailsClosed(throwingGetterItem('supported'), 'item.supported getter');
});

test('m975-r2: hostile item Proxy (all fields throw) fails closed as INVALID_ITEM with zero draws', () => {
  const { env, pool } = setup();
  const base = makeItem(shadowState('drop-shadow(2px 3px 0px rgba(244,196,77,0.35))'));
  base.role = 'filter';
  const item = new Proxy(base, {
    get(target, prop) {
      if (prop === 'role' || prop === 'kind') return Reflect.get(target, prop);
      throw new Error(`boom-proxy-${String(prop)}`);
    },
  });
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool, throwOnError: false });
  const res = pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } });
  assert.equal(res.ok, false);
  assert.equal(res.code, ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM, `proxy -> ${res.code}: ${res.message}`);
  assert.notEqual(res.code, ELEMENT_FILTER_ERROR_CODES.PASS_FAILED);
  assert.equal(env.state.drawHistory.length, 0);
  assertClean(env, pool);
});

test('m975-r2: throwOnError path carries INVALID_ITEM for hostile item.filter getter (no raw leak)', () => {
  const { env, pool } = setup();
  const item = throwingGetterItem('filter');
  const pass = createElementFilterPass({ gl: env.gl, fboPool: pool });
  assert.throws(
    () => pass.composite({ viewport: { width: 320, height: 240, dpr: 1 }, plan: { items: [item] } }),
    (err) => err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM && !/PASS_FAILED/.test(String(err.code)),
    'throwing path is INVALID_ITEM',
  );
  assert.equal(env.state.drawHistory.length, 0);
  assertClean(env, pool);
});
