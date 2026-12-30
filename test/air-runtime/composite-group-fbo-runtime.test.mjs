import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  isGroupRenderItem,
} from '../../src/air-runtime/render-plan.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';

const { createCompositePipeline } = await import(
  new URL('../../src/air-composite/composite-pipeline.mjs', import.meta.url).href
);
const { createFboPool } = await import(
  new URL('../../src/air-composite/fbo-pool.mjs', import.meta.url).href
);
const { createMockGL } = await import(
  new URL('../air-composite/helpers.mjs', import.meta.url).href
);

const VIEWPORT = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeEl(nodeId, tagName = 'DIV', opts = {}) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  for (const child of opts.children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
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

function setupGroupRuntime(options = {}) {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { ...VIEWPORT },
  });
  const calls = { composite: [], applyGroups: [] };
  const composite = options.composite || {
    composite(ctx) {
      calls.composite.push(ctx);
      return pipeline.composite(ctx);
    },
    applyGroups(ctx) {
      calls.applyGroups.push(ctx);
      return pipeline.applyGroups(ctx);
    },
    ownsGroupContent: options.ownsGroupContent !== false,
  };
  const drawCalls = [];
  const renderer = options.renderer === undefined
    ? {
      drawPlan(input, packed, ctx) {
        drawCalls.push({
          input,
          packed,
          ctx,
          boundFramebuffer: env.state.framebuffers.draw,
          viewport: env.state.viewport.slice(),
        });
        return {
          drawCalls: 1,
          instanceCount: input.instanceCount !== undefined ? input.instanceCount : input.count,
          drawMs: 0.1,
        };
      },
    }
    : options.renderer;
  const resolver = new StyleResolver();
  resolver.setRules(options.rules || []);
  const boxes = new Map(options.boxes || []);
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: options.omitRenderer === true ? undefined : renderer,
    composite,
    viewport: { ...VIEWPORT },
    now: () => 1000,
  });
  const root = options.root || makeEl(1, 'DIV', { className: 'backdrop' });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  return { env, pool, host, pipeline, calls, drawCalls, renderer, result, root };
}

function blendTree() {
  const root = makeEl(1, 'DIV', { className: 'backdrop' });
  const child = makeEl(2, 'DIV', { className: 'blend' });
  root.childNodes.push(child);
  child.parentNode = root;
  const boxes = [
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [child, { x: 10, y: 20, width: 100, height: 50 }],
  ];
  const rules = [
    { selector: '.backdrop', declarations: { backgroundColor: '#224466' } },
    { selector: '.blend', declarations: { backgroundColor: '#336699', 'mix-blend-mode': 'multiply' } },
  ];
  return { root, boxes, rules };
}

function isGroupDraw(call) {
  return Boolean(call.ctx && typeof call.ctx === 'object' && call.ctx.target);
}

test('group-fbo runtime: mix-blend-mode multiply executes FBO begin -> content draw -> blend composite -> end without RenderContractError', () => {
  const tree = blendTree();
  const { env, pool, host, pipeline, calls, drawCalls, renderer, result } = setupGroupRuntime(tree);
  assert.equal(result.rendered, true, result.error || 'frame failed');
  assert.equal(result.code, undefined);

  assert.equal(calls.composite.length, 1);
  assert.equal(calls.applyGroups.length, 1);
  const ctx = calls.applyGroups[0];
  assert.equal(ctx.groups.length, 1);
  assert.equal(ctx.groups[0].mixBlendMode, 'multiply');
  assert.equal(ctx.groups[0].opacity, 1);
  assert.equal(ctx.renderer, renderer, 'runtime exposes the frame renderer for group content draws');
  assert.ok(ctx.textures !== undefined, 'runtime exposes texture bindings for group content draws');

  const mainDraws = drawCalls.filter((call) => !isGroupDraw(call));
  const groupDraws = drawCalls.filter(isGroupDraw);
  assert.equal(mainDraws.length, 1);
  assert.equal(groupDraws.length, 1);

  // Main draw view excludes the group content (ownsGroupContent: no flat double draw).
  assert.deepEqual(mainDraws[0].input.items.map((item) => item.role), ['background']);
  assert.deepEqual(mainDraws[0].input.items.map((item) => item.nodeId), [1]);
  assert.equal(mainDraws[0].input.items.some((item) => isGroupRenderItem(item)), false);
  assert.equal(mainDraws[0].boundFramebuffer, host.fb);

  // Group boundary: beginGroup bound an offscreen FBO; content drew into it.
  const groupDraw = groupDraws[0];
  assert.equal(groupDraw.ctx.target.framebuffer !== host.fb, true, 'group content target is an offscreen FBO');
  assert.equal(groupDraw.boundFramebuffer, groupDraw.ctx.target.framebuffer, 'content was drawn while the group FBO was bound');
  assert.deepEqual(groupDraw.input.items.map((item) => item.nodeId), [2]);
  assert.deepEqual(groupDraw.input.items.map((item) => item.role), ['background']);
  assert.deepEqual(groupDraw.viewport, groupDraw.ctx.target.viewport);
  assert.equal(groupDraw.ctx.groupId, 0);
  assert.equal(groupDraw.ctx.offscreenTarget, true);

  // End: shader-blend composite over the host backdrop snapshot.
  assert.equal(env.state.copyHistory.length, 1);
  assert.equal(env.state.copyHistory[0].readFramebuffer, host.fb);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, host.fb);
  assert.equal(draw.uniforms.u_blendId, 1, 'multiply blend id uploaded');
  assert.equal(draw.uniforms.u_opacity, 1);
  assert.equal(draw.textures.u_texture, groupDraw.ctx.target.texture);
  assert.equal(pool.getStats().inUse, 0, 'group FBO released');
  assert.equal(env.state.framebuffers.draw, host.fb, 'host framebuffer restored');
  assert.deepEqual(env.state.viewport, [0, 0, VIEWPORT.width, VIEWPORT.height], 'host viewport restored');
  assert.deepEqual(env.errors, []);
  assert.equal(pipeline.getStats().groupApplied, 1);
  assert.equal(pipeline.getStats().groupFailures, 0);
});

test('group-fbo runtime: overlay blend reaches the shader blend pass with u_blendId 3', () => {
  const root = makeEl(1, 'DIV', { className: 'backdrop' });
  const child = makeEl(2, 'DIV', { className: 'grain' });
  root.childNodes.push(child);
  child.parentNode = root;
  const boxes = [
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [child, { x: 0, y: 0, width: 400, height: 300 }],
  ];
  const rules = [
    { selector: '.backdrop', declarations: { backgroundColor: '#0a0f14' } },
    { selector: '.grain', declarations: { backgroundColor: '#ffffff', opacity: '0.045', 'mix-blend-mode': 'overlay' } },
  ];
  const { env, pool, host, calls, drawCalls, result } = setupGroupRuntime({ root, boxes, rules });
  assert.equal(result.rendered, true, result.error || 'frame failed');
  assert.equal(calls.applyGroups.length, 1);
  const ctx = calls.applyGroups[0];
  assert.equal(ctx.groups.length, 1);
  assert.equal(ctx.groups[0].mixBlendMode, 'overlay');
  assert.ok(Math.abs(ctx.groups[0].opacity - 0.045) < 1e-6, 'group opacity carries the resolved value');
  const groupDraws = drawCalls.filter(isGroupDraw);
  assert.equal(groupDraws.length, 1);
  assert.equal(groupDraws[0].boundFramebuffer, groupDraws[0].ctx.target.framebuffer);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, host.fb);
  assert.equal(draw.uniforms.u_blendId, 3, 'overlay blend id uploaded');
  assert.ok(Math.abs(draw.uniforms.u_opacity - 0.045) < 1e-6, 'group opacity applied once at composite');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-fbo runtime: group opacity (isolation: isolate) composites once at 0.5 with child content kept at alpha 1', () => {
  const root = makeEl(1, 'DIV', { className: 'backdrop' });
  const child = makeEl(2, 'DIV', { className: 'dim' });
  root.childNodes.push(child);
  child.parentNode = root;
  const boxes = [
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [child, { x: 10, y: 20, width: 100, height: 50 }],
  ];
  const rules = [
    { selector: '.backdrop', declarations: { backgroundColor: '#224466' } },
    { selector: '.dim', declarations: { backgroundColor: '#336699', opacity: '0.5', isolation: 'isolate' } },
  ];
  const { env, pool, host, calls, drawCalls, result } = setupGroupRuntime({ root, boxes, rules });
  assert.equal(result.rendered, true, result.error || 'frame failed');
  assert.equal(calls.applyGroups.length, 1);
  const ctx = calls.applyGroups[0];
  assert.equal(ctx.groups.length, 1);
  assert.equal(ctx.groups[0].opacity, 0.5);
  assert.equal(ctx.groups[0].mixBlendMode, 'normal');
  const mainDraws = drawCalls.filter((call) => !isGroupDraw(call));
  const groupDraws = drawCalls.filter(isGroupDraw);
  assert.equal(mainDraws.length, 1);
  assert.deepEqual(mainDraws[0].input.items.map((item) => item.nodeId), [1]);
  assert.equal(groupDraws.length, 1);
  assert.equal(groupDraws[0].input.items[0].nodeId, 2);
  assert.equal(groupDraws[0].input.items[0].color[3], 1, 'group content keeps alpha 1 inside the FBO');
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, host.fb);
  assert.equal(draw.uniforms.u_opacity, 0.5);
  assert.equal(draw.uniforms.u_blendId === undefined || draw.uniforms.u_blendId === 0, true);
  assert.equal(env.state.copyHistory.length, 0, 'normal opacity group takes no blend snapshot');
  const halfUploads = env.callsTo('uniform1f')
    .filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && c.args[1] === 0.5);
  assert.equal(halfUploads.length, 1, 'group opacity 0.5 uploaded once');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.deepEqual(env.errors, []);
});

test('group-fbo runtime: no-group frame keeps the legacy path and GL call count unchanged', () => {
  function renderPlain(composite) {
    const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
    const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
    const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
    env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
    env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
    const root = makeEl(1, 'DIV', { className: 'backdrop' });
    const child = makeEl(2, 'DIV', { className: 'plain' });
    root.childNodes.push(child);
    child.parentNode = root;
    const resolver = new StyleResolver();
    resolver.setRules([
      { selector: '.backdrop', declarations: { backgroundColor: '#224466' } },
      { selector: '.plain', declarations: { backgroundColor: '#00ff00' } },
    ]);
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [child, { x: 10, y: 20, width: 100, height: 50 }],
    ]);
    const drawCalls = [];
    const renderer = {
      drawPlan(input, packed, ctx) {
        drawCalls.push({ input, packed, ctx });
        return { drawCalls: 1, instanceCount: input.instanceCount, drawMs: 0.1 };
      },
    };
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: resolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
      renderer,
      composite,
      viewport: { ...VIEWPORT },
      now: () => 1000,
    });
    runtime.init({ root });
    const result = runtime.renderFrame(0);
    return { env, pool, host, drawCalls, result };
  }

  const compositeCalls = [];
  const pipeline = {
    composite(ctx) {
      compositeCalls.push({ kind: 'composite', ctx });
      return { ok: true, noop: true };
    },
    applyGroups(ctx) {
      compositeCalls.push({ kind: 'applyGroups', ctx });
      return { ok: true, noop: true };
    },
    ownsGroupContent: true,
  };
  const withPipeline = renderPlain(pipeline);
  const baselineCalls = [];
  const explicit = {
    composite(ctx) { baselineCalls.push(ctx); },
  };
  const baseline = renderPlain(explicit);
  assert.equal(withPipeline.result.rendered, true, withPipeline.result.error);
  assert.equal(baseline.result.rendered, true, baseline.result.error);
  assert.equal(compositeCalls.length, 1, 'group-free frame calls composite only');
  assert.equal(compositeCalls[0].kind, 'composite');
  assert.equal(baselineCalls.length, 1);
  const ctx = compositeCalls[0].ctx;
  assert.equal('groups' in ctx, false, 'no groups field on group-free composite ctx');
  assert.equal('renderer' in ctx, false, 'no renderer field on group-free composite ctx');
  assert.equal('textures' in ctx, false, 'no textures field on group-free composite ctx');
  assert.equal(withPipeline.drawCalls.length, 1, 'renderer called once');
  assert.deepEqual(withPipeline.drawCalls[0].input.items.map((item) => item.nodeId), [1, 2]);
  assert.equal(withPipeline.env.calls.length, baseline.env.calls.length, 'group-free GL call count unchanged vs explicit no-op composite');
  assert.equal(withPipeline.pool.getStats().inUse, 0);
  assert.deepEqual(withPipeline.env.errors, []);
});

test('group-fbo runtime: hook exposing applyGroups without ownsGroupContent keeps the historical flat draw view', () => {
  const tree = blendTree();
  const seen = { composite: [], applyGroups: [], draws: [] };
  const composite = {
    composite(ctx) { seen.composite.push(ctx); },
    applyGroups(ctx) { seen.applyGroups.push(ctx); },
  };
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32 });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const resolver = new StyleResolver();
  resolver.setRules(tree.rules);
  const boxes = new Map(tree.boxes);
  const renderer = {
    drawPlan(input, packed, ctx) {
      seen.draws.push({ input, packed, ctx });
      return { drawCalls: 1, instanceCount: input.instanceCount, drawMs: 0.1 };
    },
  };
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer,
    composite,
    viewport: { ...VIEWPORT },
    now: () => 1000,
  });
  runtime.init({ root: tree.root });
  const result = runtime.renderFrame(0);
  assert.equal(result.rendered, true, result.error);
  assert.equal(seen.applyGroups.length, 1);
  assert.equal(seen.draws.length, 1);
  assert.deepEqual(seen.draws[0].input.items.map((item) => item.role), ['background', 'background'], 'legacy hooks keep group content in the draw view');
  assert.equal(isGroupDraw(seen.draws[0]), false);
  assert.equal(pool.getStats().inUse, 0);
});

test('group-fbo runtime: missing renderer fails closed with RenderContractError and releases state', () => {
  const tree = blendTree();
  const { env, pool, host, result, drawCalls, pipeline } = setupGroupRuntime({ ...tree, omitRenderer: true });
  assert.equal(result.rendered, false);
  assert.equal(result.code, 'RENDER_CONTRACT_INVALID');
  assert.equal(result.phase, 'composite');
  assert.match(result.error, /group content requires a renderer with drawPlan or a drawGroupContent hook/);
  assert.equal(drawCalls.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.deepEqual(env.state.viewport, [0, 0, VIEWPORT.width, VIEWPORT.height]);
  assert.equal(pipeline.getStats().groupFailures, 1);
  assert.ok(pipeline.getStats().groupLastError instanceof RenderContractError);
  assert.deepEqual(env.errors, []);
});

test('group-fbo runtime: createDrawRenderPlan excludeGroupContent drops group content and filters mirrors', () => {
  const root = makeEl(1, 'DIV', { className: 'backdrop' });
  const child = makeEl(2, 'DIV', { className: 'blend' });
  root.childNodes.push(child);
  child.parentNode = root;
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 1, 0, 1], mixBlendMode: 'multiply' }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || {},
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 50 }),
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  assert.equal(plan.groups.length, 1);
  const legacy = createDrawRenderPlan(plan);
  assert.notEqual(legacy, plan, 'markers are excluded from the draw view');
  assert.deepEqual(legacy.items.map((item) => item.role), ['background', 'background']);
  const owned = createDrawRenderPlan(plan, { excludeGroupContent: true });
  assert.notEqual(owned, plan);
  assert.deepEqual(owned.items.map((item) => item.role), ['background'], 'only the root background stays in the draw view');
  assert.equal(owned.items.some((item) => isGroupRenderItem(item)), false);
  assert.equal(owned.groups, plan.groups, 'group mirror keeps full-plan indices');
  const excludedContentIndex = plan.groups[0].itemStart;
  assert.equal(owned.boxes.some((box) => box.itemIndex === excludedContentIndex), false, 'mirror entries for excluded group content are dropped');
  assert.ok(owned.boxes.length >= 1);
  const plain = buildRenderPlan({
    root: makeEl(3, 'DIV'),
    styleOf: () => ({ bgColor: [0, 0, 1, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 20, height: 20 }),
    viewport: { width: 400, height: 300, dpr: 1 },
  });
  assert.equal(createDrawRenderPlan(plain, { excludeGroupContent: true }), plain, 'group-free plan keeps identity');
});
