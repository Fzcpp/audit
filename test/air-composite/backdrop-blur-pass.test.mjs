import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { readFileSync } from 'node:fs';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

const RENDER_PLAN_CORE_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const renderPlanCoreInstance = new WebAssembly.Instance(new WebAssembly.Module(RENDER_PLAN_CORE_BYTES), {});
const RENDER_PLAN_CORE_BINDING = {
  exports: renderPlanCoreInstance.exports,
  memory: renderPlanCoreInstance.exports.memory,
};

function buildKernelPlan(input) {
  const adapter = createRenderPlanCoreAdapter(RENDER_PLAN_CORE_BINDING);
  try {
    return adapter.buildPlan(input).plan;
  } finally {
    adapter.dispose();
  }
}

const {
  createBackdropBlurPass,
  BACKDROP_BLUR_ERROR_CODES,
  BACKDROP_BLUR_PASS_ORDER,
  collectBackdropBlurItems,
  computeBackdropBlurRegion,
  isBackdropBlurItem,
} = await import(srcModuleUrl('backdrop-blur-pass.mjs'));

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function makeBlurSpy(options = {}) {
  const calls = [];
  const fn = (opts) => {
    calls.push(opts);
    if (options.throwAt !== undefined && calls.length - 1 === options.throwAt) {
      if (options.glError) {
        throw new Error('runBackdropPass: composite programs are unavailable');
      }
      throw new Error(`synthetic blur failure at ${calls.length - 1}`);
    }
    if (options.returnNull) return null;
    return {
      passCount: 3,
      drawCalls: 3,
      blurPx: opts.blurPx,
      region: opts.region.slice(),
      customToken: calls.length,
    };
  };
  fn.calls = calls;
  return fn;
}

function makeFakePool() {
  let nextId = 1;
  const inUse = new Set();
  const released = [];
  return {
    inUse,
    released,
    acquire(opts) {
      const h = { id: nextId++, width: Math.ceil(opts.width), height: Math.ceil(opts.height), framebuffer: { id: nextId }, texture: { id: nextId } };
      inUse.add(h);
      return h;
    },
    release(h) {
      if (!inUse.has(h)) throw new Error('double release or foreign handle');
      inUse.delete(h);
      released.push(h);
    },
  };
}

test('exports: createBackdropBlurPass is exported from its owning leaf module without breaking existing exports', () => {
  assert.equal(typeof createBackdropBlurPass, 'function');
  assert.equal(typeof blurModule.runBackdropPass, 'function');
  assert.equal(typeof createFboPool, 'function');
  assert.equal(typeof createLayerCompositor, 'function');
  assert.ok(Object.isFrozen(BACKDROP_BLUR_ERROR_CODES));
});

test('factory validation: missing or non-object gl fails closed with structured error', () => {
  for (const opts of [undefined, {}, { gl: null }, { gl: 42 }]) {
    assert.throws(
      () => createBackdropBlurPass(opts),
      (err) => {
        assert.equal(err.name, 'BackdropBlurPassError');
        assert.equal(err.code, BACKDROP_BLUR_ERROR_CODES.GL_REQUIRED);
        assert.equal(typeof err.message, 'string');
        assert.ok(err.details && typeof err.details === 'object');
        return true;
      },
    );
  }
});

test('factory validation: invalid explicit fboPool shape fails closed with structured error', () => {
  const { gl } = createMockGL();
  for (const bad of [{}, { acquire() {} }, { release() {} }, 'pool', 123]) {
    assert.throws(
      () => createBackdropBlurPass({ gl, fboPool: bad }),
      (err) => err.code === BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
    );
  }
});

test('item detection: matches kind 8, string kind, role, and backdrop mirror entries only', () => {
  assert.equal(isBackdropBlurItem({ kind: 8, bounds: [0, 0, 10, 10] }), true);
  assert.equal(RENDER_KIND.BACKDROP_BLUR, 8);
  assert.equal(isBackdropBlurItem({ kind: 'BACKDROP_BLUR' }), true);
  assert.equal(isBackdropBlurItem({ role: 'backdrop-blur', bounds: [0, 0, 10, 10] }), true);
  assert.equal(isBackdropBlurItem({ kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10] }), false);
  assert.equal(isBackdropBlurItem({ kind: RENDER_KIND.GLYPH, bounds: [0, 0, 10, 10], blur: 3 }), false, 'explicit non-backdrop kind wins');
  assert.equal(isBackdropBlurItem({ bounds: [0, 0, 10, 10], blur: 4, radius: [0, 0, 0, 0], opacity: 1 }), true, 'plan.backdropBlurs mirror');
  assert.equal(isBackdropBlurItem(null), false);
  assert.equal(isBackdropBlurItem([0, 0, 10, 10]), false);
  const mixed = [
    { kind: 1, rect: [0, 0, 10, 10] },
    makeItem({ nodeId: 2 }),
    null,
    makeItem({ nodeId: 3 }),
  ];
  assert.deepEqual(collectBackdropBlurItems(mixed).map((e) => e.itemIndex), [1, 3]);
  assert.deepEqual(collectBackdropBlurItems({ items: mixed }).map((e) => e.itemIndex), [1, 3]);
});

test('region math: bounds are rounded/clamped to viewport and window reach expands with blurPx', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const fboPool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool, blur: blurSpy });
  const res = pass.apply({ items: [makeItem({ bounds: [-30.4, -12.6, 100.3, 60.2], blur: 8, radius: 10 })] });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(blurSpy.calls.length, 1);
  const call = blurSpy.calls[0];
  approxArray(call.region, [0, 0, 70, 48], 1e-9, 'integer-pixel outer bounds [floor(min), ceil(max)) clipped to viewport');
  assert.equal(call.blurPx, 8);
  assert.equal(call.viewportWidth, 400);
  assert.equal(call.viewportHeight, 300);

  // Default executor region/window math via backdropFilterPassPlan on fractional bounds.
  const innerPlan = blurModule.backdropFilterPassPlan({
    rect: call.region,
    radius: call.radius,
    blurPx: call.blurPx,
    viewportWidth: call.viewportWidth,
    viewportHeight: call.viewportHeight,
  });
  assert.ok(innerPlan.windowRect[0] >= 0 && innerPlan.windowRect[1] >= 0);
  assert.ok(innerPlan.windowRect[0] + innerPlan.windowRect[2] <= 400);
  assert.ok(innerPlan.windowRect[1] + innerPlan.windowRect[3] <= 300);
});

test('region math: integer pixel snapping of fractional bounds for copyTexSubImage2D and blur radius scaling', () => {
  const env = createMockGL({ defaultViewportWidth: 500, defaultViewportHeight: 400 });
  env.gl.viewport(0, 0, 500, 400);
  const fboPool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool, blurScale: 2 });
  const res = pass.apply({ items: [makeItem({ bounds: [10.2, 20.7, 100.5, 50.4], blur: 6, radius: 4 })] });
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'default blur.mjs copied bounds from current target');
  const copy = env.state.copyHistory[0];
  assert.ok(Number.isInteger(copy.srcX) && Number.isInteger(copy.srcY) && Number.isInteger(copy.width) && Number.isInteger(copy.height), 'copy rect integer pixels');
  assert.equal(res.items[0].blurPx, 12, 'blur radius scaled by blurScale=2');
  assert.equal(env.errors.length, 0);
  assert.equal(poolInUse(fboPool), 0, 'all pooled FBOs released');
  assert.equal(res.items[0].passCount > 1, true, 'blur chain passes executed');
});

function poolInUse(pool) {
  return pool.getStats().inUse;
}

test('blur pass calls: default executor runs kawase chain, gaussian chain, and copies from current target', () => {
  for (const [algorithm, expectedKinds] of [
    ['kawase', ['copy', 'down', 'down', 'up', 'up', 'composite']],
    ['gaussian', ['copy', 'gaussianH', 'gaussianV', 'composite']],
  ]) {
    const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
    env.gl.viewport(0, 0, 320, 240);
    const hostFb = env.createFramebuffer();
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
    const tex = env.createTexture();
    env.gl.bindTexture(GL.TEXTURE_2D, tex);
    env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 320, 240);
    env.gl.bindTexture(GL.TEXTURE_2D, null);
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
    // Attach color texture so framebuffer completeness and pixel copy read it.
    env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);

    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
    const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, algorithm });
    const res = pass.apply({ items: [makeItem({ bounds: [40, 50, 80, 60], blur: 4 })] });
    assert.equal(res.ok, true, `${algorithm} ok`);
    assert.deepEqual(res.items[0].result.passes.map((p) => p.kind), expectedKinds, `${algorithm} pass chain`);
    assert.ok(env.state.copyHistory.length >= 1, `${algorithm} snapshot copied`);
    for (const c of env.state.copyHistory) {
      assert.equal(c.readFramebuffer, hostFb, `${algorithm} copy reads caller DRAW framebuffer`);
    }
    const compositeDraws = env.drawsWithProgram(blurModule.createCompositePrograms(env.gl).composite);
    assert.equal(compositeDraws.length, 1, `${algorithm} one final composite draw`);
    approxArray(compositeDraws[0].uniforms.u_rect, [40, 50, 80, 60], 1e-9);
    approxArray(compositeDraws[0].uniforms.u_radius, [8, 8, 8, 8], 1e-9);
    assert.equal(compositeDraws[0].blendEnabled, true, 'composite uses premultiplied blending');
    assert.equal(compositeDraws[0].blendFunc[0], GL.ONE);
    assert.equal(compositeDraws[0].blendFunc[1], GL.ONE_MINUS_SRC_ALPHA);
    assert.deepEqual(env.errors, [], `${algorithm} zero GL errors`);
    assert.equal(pool.getStats().inUse, 0, 'zero leaked pool FBOs');
    assert.equal(env.state.framebuffers.draw, hostFb, 'caller draw framebuffer restored');
  }
});

test('opacity: passed to blur executor and to u_opacity of rounded composite shader, clamped to [0, 1]', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const r1 = pass.apply({ items: [makeItem({ opacity: 0.35 })] });
  assert.equal(r1.ok, true);
  const compositeProg = blurModule.createCompositePrograms(env.gl).composite;
  const compDraws1 = env.drawsWithProgram(compositeProg);
  assert.equal(compDraws1.length, 1);
  approxEqual(compDraws1[0].uniforms.u_opacity, 0.35, 1e-9);
  assert.equal(r1.items[0].opacity, 0.35);

  const r2 = pass.apply({ items: [makeItem({ opacity: 5 }), makeItem({ opacity: -2, nodeId: 2 })] });
  assert.equal(r2.items[0].opacity, 1);
  assert.equal(r2.items[1].opacity, 0);
  assert.equal(r2.items[1].skipped, false, 'opacity 0 still runs pass unless caller skips, documented behavior');
  assert.equal(env.errors.length, 0);

  // color[3] fallback when opacity is absent (matches M544 color=[1,1,1,accumulatedOpacity])
  const r3 = pass.apply({ items: [{ kind: 8, bounds: [0, 0, 20, 20], blur: 4, color: [1, 1, 1, 0.42] }] });
  approxEqual(r3.items[0].opacity, 0.42, 1e-9);
});

test('rounded-rect mask semantics: per-corner radii are passed to composite and clamped to half min dimension', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeItem({ bounds: [10, 10, 80, 40], radius: [10, 20, 30, 50] }),
      makeItem({ bounds: [10, 10, 80, 40], radius: 12, nodeId: 2 }),
      makeItem({ bounds: [10, 10, 80, 40], radius: { tl: 3, tr: 5, br: 7, bl: 9 }, nodeId: 3 }),
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].radius, [10, 20, 20, 20], 'radii clamped to min(w,h)/2');
  assert.deepEqual(res.items[1].radius, [12, 12, 12, 12]);
  assert.deepEqual(res.items[2].radius, [3, 5, 7, 9]);
  const compDraws = env.drawsWithProgram(blurModule.createCompositePrograms(env.gl).composite);
  approxArray(compDraws[2].uniforms.u_radius, [3, 5, 7, 9], 1e-9);
  assert.equal(env.errors.length, 0);
});

test('clip bounds clamping: item clipRect intersects bounds and viewport, clipped-out regions skipped cleanly', () => {
  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
  env.gl.viewport(0, 0, 200, 150);
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: makeFakePool(), blur: blurSpy });

  const res = pass.apply({
    items: [
      makeItem({ bounds: [0, 0, 100, 100], clipRect: [20, 30, 200, 200], nodeId: 1 }),
      makeItem({ bounds: [0, 0, 100, 100], clipRect: [150, 0, 50, 50], nodeId: 2 }),
      makeItem({ bounds: [-50, -40, 100, 100], clipRect: null, nodeId: 3 }),
      makeItem({ bounds: [300, 300, 20, 20], nodeId: 4 }),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.skippedCount, 2);
  assert.equal(blurSpy.calls.length, 2);
  approxArray(blurSpy.calls[0].region, [20, 30, 80, 70]);
  approxArray(blurSpy.calls[1].region, [0, 0, 50, 60]);
  assert.equal(res.items[1].skipped, true);
  assert.equal(res.items[1].reason, 'clipped-out', 'item nodeId=2 clip [150,0,50,50] is disjoint from bounds [0,0,100,100]');
  assert.equal(res.items[3].skipped, true);
  assert.equal(res.items[3].reason, 'outside-viewport', 'item nodeId=4 bounds lie outside viewport');
});

test('clip bounds clamping: renderPlan-style clipRect with width=-1 means unclipped, global clipRect is honored', () => {
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  const res = pass.apply(
    [makeItem({ bounds: [10, 10, 100, 100], clipRect: [0, 0, -1, 0] })],
    { viewport: [0, 0, 300, 200], clipRect: [50, 40, 500, 500] },
  );
  assert.equal(res.ok, true);
  approxArray(blurSpy.calls[0].region, [50, 40, 60, 70]);
});

test('multiple items ordering: strictly deterministic input/paint order, no sorting or reordering', () => {
  const orderSpy = [];
  const blurSpy = (opts) => {
    orderSpy.push({ order: opts.order, nodeId: opts.nodeId, itemIndex: opts.itemIndex });
    return { passCount: 1, drawCalls: 1 };
  };
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  const items = [
    { kind: 1, nodeId: 10 },
    makeItem({ nodeId: 30, bounds: [200, 0, 40, 40] }),
    { kind: 5, nodeId: 11 },
    makeItem({ nodeId: 10, bounds: [0, 0, 40, 40] }),
    makeItem({ nodeId: 20, bounds: [100, 0, 40, 40] }),
  ];
  const res1 = pass.apply({ items });
  assert.equal(res1.ok, true);
  assert.deepEqual(orderSpy, [
    { order: 0, nodeId: 30, itemIndex: 1 },
    { order: 1, nodeId: 10, itemIndex: 3 },
    { order: 2, nodeId: 20, itemIndex: 4 },
  ]);
  orderSpy.length = 0;
  pass.apply({ items });
  assert.deepEqual(orderSpy, [
    { order: 0, nodeId: 30, itemIndex: 1 },
    { order: 1, nodeId: 10, itemIndex: 3 },
    { order: 2, nodeId: 20, itemIndex: 4 },
  ]);
});

test('multiple items overlap: each item snapshots the current target state produced by earlier items', () => {
  const env = createMockGL({ defaultViewportWidth: 300, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 300, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const observedSources = [];
  const compositeProg = blurModule.createCompositePrograms(env.gl).composite;
  const origDraw = env.gl.drawArrays;
  env.gl.drawArrays = function (...args) {
    const prog = env.state.currentProgram;
    if (prog === compositeProg) {
      const drawIdx = env.state.drawHistory.length;
      observedSources.push({ drawIdx, boundTex: env.state.texturesByUnit.get(env.gl.TEXTURE0) });
    }
    return origDraw.apply(this, args);
  };
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({
    items: [
      makeItem({ nodeId: 1, bounds: [0, 0, 120, 120], blur: 4 }),
      makeItem({ nodeId: 2, bounds: [60, 60, 120, 120], blur: 4 }),
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(observedSources.length, 2);
  assert.notEqual(observedSources[0].boundTex, observedSources[1].boundTex, 'second blur samples its own freshly blurred chain output');
  assert.equal(env.state.copyHistory.length, 2, 'each item takes its own snapshot of current target');
  assert.equal(env.errors.length, 0);
});

test('blur injection: accepts function blur, object with runBackdropPass, and call-site blur override', () => {
  const fnBlur = makeBlurSpy();
  const objBlur = { runBackdropPass: makeBlurSpy() };
  const callBlur = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: fnBlur });
  pass.apply([makeItem()]);
  assert.equal(fnBlur.calls.length, 1);

  const passObj = createBackdropBlurPass({ gl: createMockGL().gl, blur: objBlur });
  passObj.apply([makeItem(), makeItem({ nodeId: 2 })]);
  assert.equal(objBlur.runBackdropPass.calls.length, 2);

  pass.apply([makeItem()], { blur: callBlur });
  assert.equal(callBlur.calls.length, 1);
  assert.equal(fnBlur.calls.length, 1, 'call-site override did not call factory blur');
});

test('viewport & DPR: viewport option and viewport.dpr scale logical CSS bounds and blur radius into device pixels', () => {
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({
    gl: createMockGL().gl,
    blur: blurSpy,
    viewport: { width: 200, height: 100, dpr: 2 },
  });
  const res = pass.apply([makeItem({ bounds: [10, 10, 50, 40], blur: 5, radius: 3, clipRect: [0, 0, 190, 80] })]);
  assert.equal(res.ok, true);
  const call = blurSpy.calls[0];
  approxArray(call.region, [20, 20, 100, 80], 1e-9);
  assert.equal(call.blurPx, 10, 'blur radius scaled by dpr');
  assert.equal(call.viewportWidth, 400);
  assert.equal(call.viewportHeight, 200);
  assert.deepEqual(call.radius, [6, 6, 6, 6]);

  const res2 = pass.apply([makeItem({ bounds: [0, 0, 500, 200], blur: 2 })], { dpr: 1 });
  approxArray(blurSpy.calls[1].region, [0, 0, 200, 100]);
  assert.equal(blurSpy.calls[1].blurPx, 2);
});

test('end-to-end render plan integration: kernel BACKDROP_BLUR items applied after UI draw via composite(ctx)', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  root.className = 'root';
  child.className = 'child';
  child.parentNode = root;
  const resolver = createKernelTestHarness([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)', 'backdrop-filter': 'blur(8px)', 'border-radius': '6px', opacity: '0.5', width: '100px', height: '80px' } },
    { selector: '.child', declarations: { 'background-color': 'rgb(0, 0, 255)', width: '20px', height: '20px' } },
  ]);
  const styleRes = resolver.resolveTree(root, { viewport: { width: 300, height: 200, dpr: 1 } });
  const rects = new Map([
    [root, { x: 5, y: 6, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 20, height: 20 }],
  ]);
  const plan = buildKernelPlan({
    root,
    styleOf: (n) => styleRes.stylesV2.get(n) || null,
    styleRecordV2Of: (n) => styleRes.stylesV2.get(n) || null,
    styleRecordV2SideTables: styleRes.sideTablesV2,
    boxExtrasOf: (n) => resolver.getComputedBox(n),
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 300, height: 200, dpr: 1 },
  });
  resolver.dispose();
  // M1474 (§4.2): backdrop-filter + opacity<1 is an isolation trigger, so the
  // element now composites through a group boundary:
  // [group-open, backdrop-blur, background(root), background(child), group-close]
  // with the group opacity 0.5 carried on the boundary markers and applied once
  // at group composite — inner items stay at full alpha/opacity.
  assert.equal(plan.items[0].kind, RENDER_KIND.LAYER_QUAD, 'group-open marker precedes the element backdrop item');
  assert.equal(plan.items[0].role, 'group-open');
  assert.equal(plan.items[0].nodeId, 1);
  assert.equal(plan.items[0].opacity, 0.5, 'group-open carries the group opacity 0.5');
  assert.equal(plan.items[0].mixBlendMode, 'normal');
  assert.equal(plan.items[0].isolated, true);
  assert.equal(plan.items[1].kind, RENDER_KIND.BACKDROP_BLUR, 'backdrop item precedes the element own background');
  assert.equal(plan.items[1].opacity, 1, 'inner backdrop item is not pre-multiplied by group opacity');
  assert.deepEqual(plan.items[1].color, [1, 1, 1, 1]);
  assert.equal(plan.items[2].kind, RENDER_KIND.BOX, 'element background paints after the backdrop item');
  assert.equal(plan.items[2].role, 'background');
  assert.equal(plan.items[2].nodeId, 1, 'plan.items[2] is the element own background');
  assert.equal(plan.items[3].kind, RENDER_KIND.BOX, 'child background follows the element own background');
  assert.equal(plan.items[3].nodeId, 2, 'plan.items[3] is the child background');
  assert.equal(plan.items[4].kind, RENDER_KIND.LAYER_QUAD);
  assert.equal(plan.items[4].role, 'group-close');
  assert.equal(plan.items[4].opacity, 0.5, 'group-close carries the group opacity 0.5');
  assert.equal(plan.groups.length, 1);
  assert.equal(plan.groups[0].nodeId, 1);
  assert.equal(plan.groups[0].opacity, 0.5);
  assert.equal(plan.groups[0].mixBlendMode, 'normal');
  assert.equal(plan.groups[0].isolated, true);
  assert.equal(plan.groups[0].itemStart, 1);
  assert.equal(plan.groups[0].itemEnd, 4);

  const env = createMockGL({ defaultViewportWidth: 300, defaultViewportHeight: 200 });
  env.gl.viewport(0, 0, 300, 200);
  const uiTarget = { tag: 'ui-drawn-target' };
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const ctx = { viewport: plan.viewport, plan };
  const res = pass.composite(ctx);

  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.items[0].nodeId, 1);
  approxArray(res.items[0].region, [5, 6, 100, 80]);
  assert.equal(res.items[0].blurPx, 8);
  assert.equal(res.items[0].opacity, 1, 'backdrop pass receives the inner item opacity 1 (not 0.5)');
  const halfUploadsDuringBackdrop = env.callsTo('uniform1f').filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && c.args[1] === 0.5);
  assert.equal(halfUploadsDuringBackdrop.length, 0, 'backdrop composite does not pre-apply group opacity per inner item');
  assert.ok(env.state.copyHistory.length > 0, 'current framebuffer copied');
  assert.equal(env.state.framebuffers.draw, null, 'restores prior framebuffer');

  // Group composite level: the group descriptor executes via the real
  // group-layer compositor, applying the group opacity 0.5 exactly once.
  const layerCompositor = createLayerCompositor({ gl: env.gl, fboPool: pool });
  env.calls.length = 0;
  const group = plan.groups[0];
  const groupHandle = layerCompositor.beginGroup({
    bounds: group.bounds,
    opacity: group.opacity,
    mixBlendMode: group.mixBlendMode,
    isolated: group.isolated,
  });
  const groupParams = layerCompositor.endGroup(groupHandle);
  assert.equal(groupParams.opacity, 0.5);
  assert.equal(groupParams.mixBlendMode, 'normal');
  const groupOpacityUploads = env.callsTo('uniform1f').filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && c.args[1] === 0.5);
  assert.equal(groupOpacityUploads.length, 1, 'group opacity 0.5 applied once at group composite level');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  assert.ok(uiTarget);
});

test('runtime composite contract: pass exposes composite(ctx) and present(ctx) hooks consumable by air-runtime deps.composite', () => {
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  assert.equal(typeof pass.composite, 'function');
  assert.equal(typeof pass.present, 'function');
  const plan = { items: [makeItem()], viewport: { width: 800, height: 600, dpr: 1 } };
  pass.composite({ plan, viewport: { width: 800, height: 600, dpr: 1 }, timestamp: 123 });
  pass.present({ plan, viewport: { width: 800, height: 600, dpr: 1 } });
  assert.equal(blurSpy.calls.length, 2);
});

test('empty plan / no BACKDROP_BLUR items: performs zero GL work and returns ok with appliedCount 0', () => {
  const env = createMockGL();
  env.clearCalls();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: makeFakePool() });
  for (const input of [{ items: [] }, { items: [{ kind: 1, rect: [0, 0, 10, 10] }] }, []]) {
    const res = pass.apply(input);
    assert.equal(res.ok, true);
    assert.equal(res.appliedCount, 0);
    assert.equal(res.skippedCount, 0);
  }
  assert.equal(env.calls.length, 0, 'zero GL calls when nothing to blur');
});

test('structured fail-closed: fboPool returning null/invalid handle or throwing is surfaced with structured code', () => {
  const env = createMockGL();
  env.gl.viewport(0, 0, 400, 300);

  const nullPool = { acquire: () => null, release: () => {} };
  const passNull = createBackdropBlurPass({ gl: env.gl, fboPool: nullPool, blur: makeBlurSpy() });
  // Injected blur spy does not touch pool handles; test default executor path with failing pool.
  const passDefault = createBackdropBlurPass({ gl: env.gl, fboPool: nullPool });
  assert.throws(
    () => passDefault.apply([makeItem()], { throwOnError: false }),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(typeof err.code, 'string');
      assert.ok(err.code.length > 0);
      return true;
    },
  );

  const throwPool = {
    acquire() {
      throw new Error('fboPool.acquire: framebuffer incomplete (status=0x8cd6)');
    },
    release() {},
  };
  const passThrow = createBackdropBlurPass({ gl: env.gl, fboPool: throwPool });
  assert.throws(
    () => passThrow.apply([makeItem()]),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.ok(
        err.code === BACKDROP_BLUR_ERROR_CODES.FBO_ACQUIRE_FAILED
        || err.code === BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE
        || err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED,
      );
      assert.ok(err.cause instanceof Error);
      return true;
    },
  );

  // Disposed fboPool detected before executing blur.
  const realPool = createFboPool({ gl: env.gl });
  realPool.dispose();
  const passDisposedPool = createBackdropBlurPass({ gl: env.gl, fboPool: realPool, blur: makeBlurSpy() });
  assert.throws(
    () => passDisposedPool.apply([makeItem()], { throwOnError: false }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
  );

  // ADR-037: throwOnError:false never converts pool failure into a return object.
  const spy = makeBlurSpy();
  const passSpyPool = createBackdropBlurPass({ gl: env.gl, fboPool: realPool, blur: spy });
  assert.throws(
    () => passSpyPool.apply([makeItem()], { throwOnError: false }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
  );
  assert.equal(spy.calls.length, 0, 'fail-closed before invoking blur when fboPool unusable');
});

test('structured fail-closed: gl without framebuffer snapshot or blur program support returns structured errors and restores GL state', () => {
  const minimalGl = {
    getParameter: () => undefined,
  };
  const pass = createBackdropBlurPass({ gl: minimalGl, fboPool: makeFakePool() });
  assert.throws(
    () => pass.apply([makeItem()], { throwOnError: false }),
    (err) => err.name === 'BackdropBlurPassError' && typeof err.code === 'string' && err.cause instanceof Error,
  );

  const env = createMockGL();
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl });
  const passShaderFail = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // Force program creation to fail by making createProgram throw.
  const origCreateProgram = env.gl.createProgram;
  env.gl.createProgram = () => {
    throw new Error('GPU context lost: createProgram failed');
  };
  assert.throws(
    () => passShaderFail.apply([makeItem()]),
    (err) => err.name === 'BackdropBlurPassError' && typeof err.code === 'string',
  );
  env.gl.createProgram = origCreateProgram;
  assert.equal(pool.getStats().inUse, 0, 'pool handles released after failure');
});

test('invalid inputs fail closed with structured errors: malformed plan, bounds, blur, radius, opacity, algorithm', () => {
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  const cases = [
    [{ items: 'not-array' }, BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN],
    [[makeItem({ bounds: undefined, rect: undefined })], BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS],
    [[makeItem({ bounds: [0, 0, Number.NaN, 10] })], BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS],
    [[makeItem({ blur: 'abc' })], BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM],
    [[makeItem({ opacity: Number.NaN })], BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM],
    [[makeItem({ radius: Number.POSITIVE_INFINITY })], BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM],
    [[makeItem({ algorithm: 'box-blur' })], BACKDROP_BLUR_ERROR_CODES.INVALID_ALGORITHM],
    ['totally invalid input', BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN],
  ];
  for (const [input, expectedCode] of cases) {
    assert.throws(
      () => pass.apply(input, { throwOnError: false }),
      (err) => err.code === expectedCode && err.name === 'BackdropBlurPassError',
    );
    assert.throws(() => pass.apply(input), (err) => err.code === expectedCode && err.name === 'BackdropBlurPassError');
  }
  assert.equal(blurSpy.calls.length, 0, 'no blur executed on invalid items before valid ones');

  // Valid first item then invalid second item: pre-validation fails closed atomically (zero blur calls).
  assert.throws(
    () => pass.apply([makeItem({ nodeId: 1 }), makeItem({ bounds: 'bad', nodeId: 2 })], { throwOnError: false }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS,
  );
  assert.equal(blurSpy.calls.length, 0, 'atomic pre-validation prevents partial UI corruption');
});

test('blur executor failure: subsequent items are not applied, error is structured, pass recovers on next call', () => {
  const blurSpy = makeBlurSpy({ throwAt: 1 });
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  assert.throws(
    () => pass.apply([makeItem({ nodeId: 1 }), makeItem({ nodeId: 2 }), makeItem({ nodeId: 3 })], { throwOnError: false }),
    (err) => {
      assert.equal(err.code, BACKDROP_BLUR_ERROR_CODES.PASS_FAILED);
      assert.equal(err.cause.message, 'synthetic blur failure at 1');
      assert.equal(err.failedItemIndex, 1);
      assert.equal(err.details.appliedCount, 1);
      return true;
    },
  );
  assert.equal(blurSpy.calls.length, 2, 'third item never started');

  // Next frame with fresh spy (non-throwing) succeeds cleanly.
  const okSpy = makeBlurSpy();
  const pass2 = createBackdropBlurPass({ gl: createMockGL().gl, blur: okSpy });
  const res2 = pass2.apply([makeItem()]);
  assert.equal(res2.ok, true);
  assert.equal(res2.appliedCount, 1);
});

test('blur executor returning false is treated as failure (fail-closed), null result is tolerated', () => {
  const falseBlur = () => false;
  const passFalse = createBackdropBlurPass({ gl: createMockGL().gl, blur: falseBlur });
  assert.throws(
    () => passFalse.apply([makeItem()], { throwOnError: false }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED,
  );

  const passNull = createBackdropBlurPass({ gl: createMockGL().gl, blur: makeBlurSpy({ returnNull: true }) });
  const resNull = passNull.apply([makeItem()]);
  assert.equal(resNull.ok, true);
  assert.equal(resNull.appliedCount, 1);
});

test('GL state save/restore: draw/read framebuffer, viewport, program, blend/scissor caps and pixelStore restored on success and failure', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });

  // Set distinctive caller state.
  const callerFb = env.createFramebuffer();
  const callerTex = env.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, callerTex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 800, 600);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, callerFb);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, callerTex, 0);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, callerFb);
  gl.viewport(12, 34, 400, 300);
  gl.enable(gl.BLEND);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(10, 20, 50, 60);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.activeTexture(gl.TEXTURE0);

  const before = {
    drawFb: env.state.framebuffers.draw,
    readFb: env.state.framebuffers.read,
    viewport: env.state.viewport.slice(),
    activeTexture: env.state.activeTexture,
    blend: env.state.enabled.has(gl.BLEND),
    scissor: env.state.enabled.has(gl.SCISSOR_TEST),
    blendFunc: env.state.blendFunc.slice(),
  };

  const res = pass.apply([makeItem({ bounds: [10, 20, 50, 40], blur: 4 })]);
  assert.equal(res.ok, true);
  assert.equal(env.state.framebuffers.draw, before.drawFb);
  assert.equal(env.state.framebuffers.read, before.readFb);
  assert.deepEqual(env.state.viewport, before.viewport);
  assert.equal(env.state.activeTexture, before.activeTexture);
  assert.equal(env.state.enabled.has(gl.BLEND), before.blend);
  assert.equal(env.state.enabled.has(gl.SCISSOR_TEST), before.scissor);
  assert.deepEqual(env.state.blendFunc, before.blendFunc);
  assert.equal(pool.getStats().inUse, 0);

  // Failure path also restores.
  const failingPass = createBackdropBlurPass({
    gl,
    fboPool: pool,
    blur: () => {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.viewport(0, 0, 10, 10);
      throw new Error('mid-pass crash');
    },
  });
  assert.throws(() => failingPass.apply([makeItem()]));
  assert.equal(env.state.framebuffers.draw, before.drawFb);
  assert.deepEqual(env.state.viewport, before.viewport);
});

test('targetFramebuffer option: composites into specified target FBO while snapshotting current DRAW target', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const makeFb = () => {
    const tex = env.createTexture();
    env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
    env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, 400, 300);
    env.gl.bindTexture(env.gl.TEXTURE_2D, null);
    const fb = env.createFramebuffer();
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
    env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
    return { fb, tex };
  };
  const src = makeFb();
  const dst = makeFb();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, src.fb);
  env.gl.viewport(0, 0, 400, 300);

  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply([makeItem({ bounds: [20, 20, 100, 80], blur: 4 })], { targetFramebuffer: dst.fb });
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory[0].readFramebuffer, src.fb, 'snapshot from current DRAW framebuffer');
  const compProg = blurModule.createCompositePrograms(env.gl).composite;
  const compDraws = env.drawsWithProgram(compProg);
  assert.equal(compDraws[compDraws.length - 1].framebuffer, dst.fb, 'composite wrote into targetFramebuffer');
  assert.equal(env.state.framebuffers.draw, src.fb, 'original framebuffer binding restored');
  assert.deepEqual(env.errors, []);
});

test('sourceTexture option: forwards pre-captured backdrop texture to blur implementation', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, 400, 300);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply([makeItem({ blur: 4 })], { sourceTexture: tex });
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 0, 'explicit sourceTexture skips framebuffer snapshot copy');
  assert.equal(env.errors.length, 0);
});

test('disposed pass fails closed and never touches GL or pool', () => {
  const env = createMockGL();
  const pool = makeFakePool();
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, blur: blurSpy });
  pass.dispose();
  pass.dispose(); // idempotent
  assert.equal(pass.disposed, true);
  assert.throws(() => pass.apply([makeItem()]), (err) => err.code === BACKDROP_BLUR_ERROR_CODES.DISPOSED);
  assert.equal(blurSpy.calls.length, 0);
});

test('internal FBO pool is created lazily when omitted and torn down on dispose without touching caller pool', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pass = createBackdropBlurPass({ gl: env.gl, blur: makeBlurSpy() });
  assert.equal(pass.fboPool, null);
  const res = pass.apply([makeItem({ blur: 4 })]);
  assert.equal(res.ok, true);
  assert.ok(pass.fboPool, 'internal pool created lazily');
  const internalPool = pass.fboPool;
  pass.dispose();
  assert.equal(internalPool.disposed, true, 'owned internal pool disposed');
});

test('computeBackdropBlurRegion pure helper returns deterministic geometry without touching GL', () => {
  const geo = computeBackdropBlurRegion(
    makeItem({ bounds: [-20, 10, 100, 50], radius: 8, blur: 4, opacity: 0.8, clipRect: [0, 0, 60, 100] }),
    { scale: 2, viewportWidth: 300, viewportHeight: 200 },
  );
  approxArray(geo.bounds, [-20, 10, 100, 50]);
  approxArray(geo.region, [0, 20, 120, 100]);
  approxArray(geo.radius, [16, 16, 16, 16]);
  assert.equal(geo.blurPx, 8);
  assert.equal(geo.opacity, 0.8);
  assert.equal(geo.skipped, false);
  assert.ok(BACKDROP_BLUR_PASS_ORDER.length === 3);
});

test('stats ledger tracks applied/skipped counts and never leaks handles across repeated frames', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  for (let frame = 0; frame < 5; frame += 1) {
    const res = pass.apply([
      makeItem({ nodeId: frame * 10 + 1, bounds: [10, 10, 100, 60] }),
      makeItem({ nodeId: frame * 10 + 2, bounds: [-500, -500, 20, 20] }),
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.appliedCount, 1);
    assert.equal(res.skippedCount, 1);
    assert.equal(pool.getStats().inUse, 0);
  }
  const s = pass.getStats();
  assert.equal(s.runs, 5);
  assert.equal(s.applied, 5);
  assert.equal(s.skipped, 5);
  assert.equal(s.failures, 0);
});

test('integration with air-runtime createAirRuntime: pass used directly as deps.composite receives composite(ctx) after UI draw', async () => {
  const { createAirRuntime } = await import('../../src/air-runtime/runtime.mjs');
  const overlay = { nodeType: 1, nodeId: 2, tagName: 'DIV', className: 'overlay', childNodes: [] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [overlay] };
  overlay.parentNode = root;
  const baseResolver = createKernelTestHarness([
    { selector: '.root', declarations: { 'background-color': 'rgba(0.2, 0.3, 0.4, 1)', width: '200px', height: '150px' } },
    { selector: '.overlay', declarations: { 'backdrop-filter': 'blur(10px)', 'border-radius': '8px', opacity: '0.6', width: '80px', height: '50px' } },
  ]);
  const res = baseResolver.resolveTree(root, { viewport: { width: 200, height: 150, dpr: 1 } });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 150 }],
    [overlay, { x: 20, y: 30, width: 80, height: 50 }],
  ]);
  const styleResolver = {
    styleOf: (n) => res.stylesV2.get(n) || null,
    getStyleRecordV2: (n) => res.stylesV2.get(n) || null,
    getStyleRecordV2SideTables: () => res.sideTablesV2,
    getBoxExtras: (n) => baseResolver.getComputedBox(n),
    resolveTree: () => res,
    resolveDirty: () => res,
  };
  const layoutEngine = { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) };
  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 150 });
  env.gl.viewport(0, 0, 200, 150);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const sequence = [];
  const compositeResults = [];
  const groupEvents = [];
  const passOpacityUploads = [];
  const layerCompositor = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const runtime = createAirRuntime({
    root,
    viewport: { width: 200, height: 150, dpr: 1 },
    styleResolver,
    layoutEngine,
    renderer: {
      beginFrame() { sequence.push('begin'); },
      drawPlan() {
        sequence.push('drawUI');
        return { drawCalls: 2 };
      },
      endFrame() { sequence.push('endUI'); },
    },
    composite: {
      composite(ctx) {
        sequence.push('composite');
        const result = pass.composite(ctx);
        compositeResults.push(result);
        for (const call of env.callsTo('uniform1f')) {
          if (call.args[0] && call.args[0].name === 'u_opacity') passOpacityUploads.push(call.args[1]);
        }
        return result;
      },
      // M1474: group-aware composite adapter mirroring the runtime handoff.
      // The M548 backdrop pass runs the inner backdrop item at full alpha
      // (opacity 1); the group-level composite applies the group opacity 0.6
      // once through the real group-layer compositor.
      applyGroups(ctx) {
        sequence.push('applyGroups');
        for (const group of ctx.groups || []) {
          const handle = layerCompositor.beginGroup({
            bounds: group.bounds,
            opacity: group.opacity,
            mixBlendMode: group.mixBlendMode,
            isolated: group.isolated,
          });
          groupEvents.push({ phase: 'begin', nodeId: group.nodeId, opacity: handle.opacity, blendMode: handle.blendMode });
          const params = layerCompositor.endGroup(handle);
          groupEvents.push({ phase: 'end', nodeId: group.nodeId, opacity: params.opacity, mixBlendMode: params.mixBlendMode, blendId: params.blendId });
        }
        return { ok: true };
      },
    },
    now: (() => { let t = 0; return () => { t += 1; return t; }; })(),
    renderPlanCore: RENDER_PLAN_CORE_BINDING,
  });
  runtime.init({ root });
  const frame = runtime.renderFrame();
  assert.equal(frame.rendered, true, `renderFrame succeeded: ${frame.error || ''}`);
  assert.deepEqual(sequence.slice(0, 5), ['begin', 'drawUI', 'endUI', 'composite', 'applyGroups'],
    'backdrop pass runs after UI draw, then the group composite executes in the composite phase');
  assert.equal(compositeResults.length, 1);
  assert.equal(compositeResults[0].ok, true);
  assert.equal(compositeResults[0].appliedCount, 1, 'backdrop blur still executes for the element inside the group');
  assert.equal(compositeResults[0].items[0].nodeId, 2);
  assert.equal(compositeResults[0].items[0].blurPx, 10);
  assert.equal(compositeResults[0].items[0].opacity, 1, 'inner backdrop item drawn with opacity 1, not group opacity 0.6');
  assert.equal(passOpacityUploads.some((v) => Math.abs(v - 0.6) < 1e-6), false, 'backdrop pass never receives the pre-multiplied 0.6 group opacity');
  assert.equal(passOpacityUploads.includes(1), true, 'backdrop pass draws the inner item at opacity 1');
  assert.equal(groupEvents.length, 2);
  assert.equal(groupEvents[0].phase, 'begin');
  assert.equal(groupEvents[0].nodeId, 2);
  assert.ok(Math.abs(groupEvents[0].opacity - 0.6) < 1e-6);
  assert.equal(groupEvents[1].phase, 'end');
  assert.ok(Math.abs(groupEvents[1].opacity - 0.6) < 1e-6, 'group opacity 0.6 applied once at the group composite');
  assert.equal(groupEvents[1].mixBlendMode, 'normal');
  assert.equal(groupEvents[1].blendId, 0);
  const groupHalfUploads = env.callsTo('uniform1f').filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && Math.abs(c.args[1] - 0.6) < 1e-6);
  assert.equal(groupHalfUploads.length, 1, 'group opacity uploaded once at group composite level');
  assert.ok(env.state.copyHistory.length >= 1, 'backdrop snapshot copied from current target');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('GL state restore: caller scissorBox and stencil/depth caps survive pass execution and failure', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const gl = env.gl;
  gl.viewport(0, 0, 640, 480);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(7, 11, 123, 77);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const res = pass.apply([makeItem({ bounds: [20, 20, 100, 80], blur: 4 })]);
  assert.equal(res.ok, true);
  assert.equal(env.state.enabled.has(gl.SCISSOR_TEST), true);
  assert.equal(env.state.enabled.has(gl.STENCIL_TEST), true);
  assert.equal(env.state.enabled.has(gl.DEPTH_TEST), true);
  // SCissor box itself is not modified by blur.mjs (it disables SCISSOR_TEST and restores the flag);
  // verify current scissorBox was never resized unexpectedly by our wrapper.
  assert.deepEqual(env.state.scissorBox, [7, 11, 123, 77]);
});

test('ADR-037: factory errorMode:"return" and throwOnError:false still throw typed errors with cause', () => {
  const injected = new Error('driver lost context');
  const failingBlur = () => {
    throw injected;
  };
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: failingBlur, errorMode: 'return' });
  assert.throws(
    () => pass.apply([makeItem()]),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(typeof err.code, 'string');
      assert.equal(err.message.includes('driver lost context'), true);
      assert.equal(err.cause, injected);
      return true;
    },
  );
  const passFlag = createBackdropBlurPass({ gl: createMockGL().gl, blur: failingBlur, throwOnError: false });
  assert.throws(
    () => passFlag.apply([makeItem()], { errorMode: 'return' }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.PASS_FAILED && err.cause === injected,
  );
});

test('blur config object { algorithm, levels, blurScale } is accepted and forwarded to default blur implementation', () => {
  const env = createMockGL({ defaultViewportWidth: 300, defaultViewportHeight: 200 });
  env.gl.viewport(0, 0, 300, 200);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, blur: { algorithm: 'gaussian', blurScale: 0.5 } });
  const res = pass.apply([makeItem({ blur: 8 })]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].result.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV', 'composite']);
  assert.equal(res.items[0].blurPx, 4, 'blurScale 0.5 from blur config');
});

test('zero viewport dimensions fail closed with INVALID_VIEWPORT structured error and zero blur calls', () => {
  const blurSpy = makeBlurSpy();
  const pass = createBackdropBlurPass({ gl: createMockGL().gl, blur: blurSpy });
  assert.throws(
    () => pass.apply([makeItem()], { viewport: { width: 0, height: 0 }, throwOnError: false }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
  );
  assert.throws(
    () => pass.apply([makeItem()], { viewport: [0, 0, -5, 100] }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
  );
  assert.equal(blurSpy.calls.length, 0);
});

test('opacity 0 item composites with zero alpha contribution via computeBackdropComposite reference semantics', () => {
  const env = createMockGL({ defaultViewportWidth: 200, defaultViewportHeight: 200 });
  env.gl.viewport(0, 0, 200, 200);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply([makeItem({ opacity: 0, blur: 0 })]);
  assert.equal(res.ok, true);
  const compDraws = env.drawsWithProgram(blurModule.createCompositePrograms(env.gl).composite);
  assert.equal(compDraws.length, 1);
  assert.equal(compDraws[0].uniforms.u_opacity, 0);
  const ref = blurModule.computeBackdropComposite({ bg: [0.5, 0.5, 0.5, 1], opacity: compDraws[0].uniforms.u_opacity, coverage: 1 });
  assert.deepEqual(ref, [0, 0, 0, 0], 'opacity=0 produces zero premultiplied source -> destination pixels unchanged under ONE/ONE_MINUS_SRC_ALPHA');
});

test('M153: backdrop.radiusY without top-level item.radiusY fails closed; top-level pair still normalizes', () => {
  // Legacy/foreign shape: vertical radii nested only under backdrop.
  // buildRenderPlan always stamps the top-level (radius, radiusY) pair, so
  // a backdrop-only radiusY must be rejected, not silently paired.
  const nestedOnly = makeItem({
    radius: [8, 8, 8, 8],
    backdrop: { blur: 6, radius: [8, 8, 8, 8], radiusY: [4, 4, 4, 4] },
  });
  assert.throws(
    () => computeBackdropBlurRegion(nestedOnly),
    (err) => err && err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM
      && /backdrop\.radiusY without top-level item\.radiusY/.test(err.message),
  );

  // Canonical top-level elliptical pair normalizes rx against width and
  // ry against height (distinct verticalRadii preserved).
  const canonical = makeItem({ radius: [8, 8, 8, 8], radiusY: [4, 4, 4, 4] });
  const region = computeBackdropBlurRegion(canonical);
  assert.deepEqual(region.verticalRadii, [4, 4, 4, 4]);
  assert.deepEqual(region.radius, [8, 8, 8, 8]);

  // backdrop.radius (horizontal fallback) without any radiusY stays legal;
  // only the radiusY fallback was removed.
  const horizontalFallback = makeItem({
    radius: undefined,
    backdrop: { blur: 6, radius: [6, 6, 6, 6] },
  });
  const region2 = computeBackdropBlurRegion(horizontalFallback);
  assert.deepEqual(region2.radius, [6, 6, 6, 6]);
  assert.deepEqual(region2.verticalRadii, [6, 6, 6, 6]);
});

test('mutation negative checks: dropping blur scale, opacity forward, or ordering guard would fail assertions', () => {
  const calls = [];
  const pass = createBackdropBlurPass({
    gl: createMockGL().gl,
    blurScale: 3,
    blur: (opts) => {
      calls.push(opts);
      return { passCount: 1 };
    },
  });
  const items = [
    makeItem({ nodeId: 7, bounds: [10, 20, 30, 40], blur: 2, opacity: 0.25 }),
    makeItem({ nodeId: 8, bounds: [50, 60, 30, 40], blur: 4, opacity: 0.75 }),
  ];
  const res = pass.apply(items);
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].blurPx, 6);
  assert.equal(calls[1].blurPx, 12);
  assert.equal(calls[0].opacity, 0.25);
  assert.equal(calls[1].opacity, 0.75);
  assert.equal(calls[0].order, 0);
  assert.equal(calls[1].order, 1);
  assert.equal(calls[0].itemIndex, 0);
  assert.equal(calls[1].itemIndex, 1);
});
