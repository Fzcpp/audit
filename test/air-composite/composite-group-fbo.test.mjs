import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { RENDER_KIND, INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';

const VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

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
  return { env, pool, host, pipeline };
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

function groupPlan(options = {}) {
  const mode = options.mode === undefined ? 'multiply' : options.mode;
  const opacity = options.opacity === undefined ? 1 : options.opacity;
  const bounds = options.bounds === undefined ? [10, 20, 100, 50] : options.bounds;
  const isolation = options.isolation === undefined ? 'auto' : options.isolation;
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
    isolation,
    isolated: true,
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

function makeRecordingRenderer(env) {
  const calls = [];
  const renderer = {
    drawPlan(input, packed, ctx) {
      calls.push({
        input,
        packed,
        ctx,
        boundFramebuffer: env.state.framebuffers.draw,
        viewport: env.state.viewport.slice(),
      });
      return { drawCalls: 1, instanceCount: input.count };
    },
  };
  return { renderer, calls };
}

function groupCtx(plan, packed, renderer, extra = {}) {
  return {
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    renderer,
    textures: [{ texture: 'page0' }],
    timestamp: 5,
    ...extra,
  };
}

function assertContractFailure(fn, field) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderContractError, 'expected RenderContractError');
    assert.equal(err.code, 'RENDER_CONTRACT_INVALID');
    assert.ok(err.errors.some((entry) => entry.field === field), `expected field ${field}, got ${JSON.stringify(err.errors)}`);
    return true;
  });
}

test('group-fbo: pipeline exposes applyGroups/compositeGroups and advertises ownsGroupContent', () => {
  const { pipeline } = setup();
  assert.equal(typeof pipeline.applyGroups, 'function');
  assert.equal(pipeline.compositeGroups, pipeline.applyGroups);
  assert.equal(pipeline.ownsGroupContent, true);
});

test('group-fbo: no groups returns a GL-free no-op result and leaves stats counters untouched', () => {
  const { env, pipeline } = setup();
  const callsBefore = env.calls.length;
  const res = pipeline.applyGroups({
    viewport: { ...VIEWPORT },
    plan: { items: [boxItem(1, [0, 0, 10, 10])], groups: [] },
    groups: [],
    timestamp: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.noop, true);
  assert.equal(res.applied, false);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.groupCount, 0);
  assert.deepEqual(res.groups, []);
  assert.equal(env.calls.length, callsBefore, 'no-group applyGroups issues zero GL calls');
  const res2 = pipeline.applyGroups({ plan: { items: [] } });
  assert.equal(res2.ok, true);
  assert.equal(res2.noop, true);
  assert.equal(env.calls.length, callsBefore);
  const stats = pipeline.getStats();
  assert.equal(stats.groupRuns, 2);
  assert.equal(stats.groupNoopRuns, 2);
  assert.equal(stats.groupApplied, 0);
  assert.equal(stats.groupFailures, 0);
});

test('group-fbo: mix-blend-mode groups run begin FBO -> content draw -> shader blend composite -> end for every supported CSS mode', () => {
  for (const [mode, id] of [['multiply', 1], ['overlay', 3], ['screen', 2], ['darken', 4], ['lighten', 5]]) {
    const { env, pool, host, pipeline } = setup();
    const { plan, group, packed } = groupPlan({ mode });
    const { renderer, calls } = makeRecordingRenderer(env);
    const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
    assert.equal(result.ok, true, `${mode} ok`);
    assert.equal(result.applied, true, `${mode} applied`);
    assert.equal(result.appliedCount, 1, `${mode} appliedCount`);
    assert.equal(result.drawCalls, 1, `${mode} content drawCalls`);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].blendId, id, `${mode} blendId`);
    assert.equal(result.groups[0].mixBlendMode, mode);
    assert.equal(result.groups[0].opacity, 1);

    // FBO begin -> content draw into the bound layer FBO.
    assert.equal(calls.length, 1, `${mode} one group content draw`);
    const call = calls[0];
    assert.ok(call.ctx && call.ctx.target, `${mode} content draw carries an offscreen target`);
    assert.equal(call.ctx.target.framebuffer !== host.fb, true, `${mode} target is an offscreen FBO`);
    assert.equal(call.boundFramebuffer, call.ctx.target.framebuffer, `${mode} content drew into the group FBO`);
    assert.equal(call.boundFramebuffer !== null, true, `${mode} group FBO bound during content draw`);
    assert.deepEqual(call.viewport, call.ctx.target.viewport, `${mode} content uses the layer device viewport`);
    assert.deepEqual(call.input.items.map((item) => item.nodeId), [2], `${mode} content items only`);
    assert.equal(call.input.count, 1);
    assert.equal(call.input.instanceCount, 1);
    assert.deepEqual(
      Array.from(call.input.instances),
      Array.from(packed.buffer.subarray(2 * INSTANCE_STRIDE_FLOATS, 3 * INSTANCE_STRIDE_FLOATS)),
      `${mode} group instance slice copied from full-plan packed buffer`,
    );
    assert.equal(Array.isArray(call.input.textures), true, 'texture bindings forwarded to the content draw');

    // End: backdrop snapshot + shader blend composite into the host target.
    assert.equal(env.state.copyHistory.length, 1, `${mode} backdrop snapshot taken`);
    assert.equal(env.state.copyHistory[0].readFramebuffer, host.fb, `${mode} snapshot reads the parent target`);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(draw.framebuffer, host.fb, `${mode} composite draws to the parent target`);
    assert.equal(draw.uniforms.u_blendId, id, `${mode} u_blendId uploaded`);
    assert.equal(draw.uniforms.u_opacity, 1, `${mode} u_opacity uploaded`);
    assert.equal(draw.blendEnabled, false, `${mode} shader blend path disables fixed-function BLEND`);
    assert.equal(draw.textures.u_texture, call.ctx.target.texture, `${mode} group FBO texture sampled`);
    assert.equal(pool.getStats().inUse, 0, `${mode} FBO released`);
    assert.equal(env.state.framebuffers.draw, host.fb, `${mode} host FBO restored`);
    assert.deepEqual(env.state.viewport, [0, 0, VIEWPORT.width, VIEWPORT.height], `${mode} host viewport restored`);
    assert.deepEqual(env.errors, []);
    assert.equal(group.itemStart, 2);
  }
});

test('group-fbo: group opacity composites once through premult-over without backdrop snapshot', () => {
  const { env, pool, host, pipeline } = setup();
  const { plan, packed } = groupPlan({ mode: 'normal', opacity: 0.5, isolation: 'isolate' });
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 1);
  assert.equal(result.groups[0].blendId, 0);
  assert.equal(result.groups[0].opacity, 0.5);
  assert.equal(result.groups[0].mixBlendMode, 'normal');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].boundFramebuffer, calls[0].ctx.target.framebuffer);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, host.fb);
  assert.equal(draw.uniforms.u_opacity, 0.5, 'group opacity applied at composite');
  assert.equal(draw.uniforms.u_blendId === undefined || draw.uniforms.u_blendId === 0, true, 'normal group does not request a CSS blend shader id');
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(env.state.copyHistory.length, 0, 'normal opacity group needs no backdrop snapshot');
  const halfUploads = env.callsTo('uniform1f')
    .filter((c) => c.args[0] && c.args[0].name === 'u_opacity' && c.args[1] === 0.5);
  assert.equal(halfUploads.length, 1, '0.5 uploaded exactly once');
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.deepEqual(env.errors, []);
});

test('group-fbo: nested groups recurse into nested FBOs (inner blend into outer layer, outer opacity once)', () => {
  const { env, pool, host, pipeline } = setup();
  const bounds = [0, 0, 200, 200];
  const items = [
    boxItem(1, [0, 0, VIEWPORT.width, VIEWPORT.height]),
    markerItem(2, bounds, 'open', 'normal', 0, 0.5),
    boxItem(2, [10, 10, 60, 40]),
    markerItem(3, [20, 20, 50, 50], 'open', 'multiply', 1, 1),
    boxItem(3, [20, 20, 50, 50]),
    markerItem(3, [20, 20, 50, 50], 'close', 'multiply', 1, 1),
    boxItem(2, [80, 80, 60, 40]),
    markerItem(2, bounds, 'close', 'normal', 0, 0.5),
  ];
  const groups = [
    {
      groupId: 0, nodeId: 2, openItemIndex: 1, closeItemIndex: 7, itemStart: 2, itemEnd: 7,
      bounds: bounds.slice(), rect: bounds.slice(), opacity: 0.5, blendMode: 'normal',
      mixBlendMode: 'normal', isolation: 'auto', isolated: true,
    },
    {
      groupId: 1, nodeId: 3, openItemIndex: 3, closeItemIndex: 5, itemStart: 4, itemEnd: 5,
      bounds: [20, 20, 50, 50], rect: [20, 20, 50, 50], opacity: 1, blendMode: 'multiply',
      mixBlendMode: 'multiply', isolation: 'auto', isolated: true,
    },
  ];
  const plan = {
    items, boxes: [], textRuns: [], images: [], backdropBlurs: [], filters: [], groups,
    gradTable: null, viewport: { ...VIEWPORT },
  };
  const packed = packRenderPlan(plan);
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 2);
  assert.equal(result.drawCalls, 3, 'outer A, inner, outer B content draws');
  assert.equal(result.groups.length, 2);
  assert.deepEqual(result.groups.map((g) => g.nodeId), [3, 2], 'inner finishes first, outer last');
  assert.equal(calls.length, 3);
  const outerFbo = calls[0].ctx.target.framebuffer;
  const innerFbo = calls[1].ctx.target.framebuffer;
  assert.notEqual(outerFbo, innerFbo, 'nested group uses its own FBO');
  assert.equal(calls[0].boundFramebuffer, outerFbo);
  assert.equal(calls[1].boundFramebuffer, innerFbo);
  assert.equal(calls[2].boundFramebuffer, outerFbo, 'outer content resumes in the outer FBO after inner endGroup');
  assert.deepEqual(calls.map((c) => c.input.items.map((i) => i.nodeId)), [[2], [3], [2]]);

  const draws = env.state.drawHistory;
  const innerComposite = draws[draws.length - 2];
  const outerComposite = draws[draws.length - 1];
  assert.equal(innerComposite.framebuffer, outerFbo, 'inner multiply composites into the outer layer FBO');
  assert.equal(innerComposite.uniforms.u_blendId, 1);
  assert.equal(innerComposite.uniforms.u_opacity, 1);
  assert.equal(outerComposite.framebuffer, host.fb, 'outer group composites into the host target');
  assert.equal(outerComposite.uniforms.u_opacity, 0.5);
  assert.equal(env.state.copyHistory.length, 1, 'only the inner blend snapshots its parent layer');
  assert.equal(env.state.copyHistory[0].readFramebuffer, outerFbo);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.equal(env.state.viewport[2], VIEWPORT.width);
  assert.deepEqual(env.errors, []);
});

test('group-fbo: invalid group data fails closed with RenderContractError before any GL work', () => {
  const cases = [
    {
      label: 'unsupported blend mode',
      field: 'mix-blend-mode',
      build() {
        const { plan } = groupPlan({ mode: 'banana' });
        plan.groups[0].blendMode = 'banana';
        plan.groups[0].mixBlendMode = 'banana';
        return { plan, packed: packRenderPlan(plan) };
      },
    },
    {
      label: 'non-finite opacity',
      field: 'opacity',
      build() {
        const { plan } = groupPlan({ opacity: 1 });
        plan.groups[0].opacity = Number.NaN;
        return { plan, packed: packRenderPlan(plan) };
      },
    },
    {
      label: 'zero-size bounds',
      field: 'group.bounds',
      build() {
        const { plan } = groupPlan({ bounds: [0, 0, 0, 10] });
        plan.groups[0].bounds = [0, 0, 0, 10];
        return { plan, packed: packRenderPlan(plan) };
      },
    },
    {
      label: 'item range out of bounds',
      field: 'group.range',
      build() {
        const { plan } = groupPlan();
        plan.groups[0].itemEnd = 99;
        return { plan, packed: packRenderPlan(plan) };
      },
    },
    {
      label: 'crossing ranges',
      field: 'group.range',
      build() {
        const items = [0, 1, 2, 3, 4].map((i) => boxItem(i + 1, [0, 0, 10, 10]));
        const groups = [
          { groupId: 0, nodeId: 1, itemStart: 1, itemEnd: 3, bounds: [0, 0, 10, 10], opacity: 1, mixBlendMode: 'multiply' },
          { groupId: 1, nodeId: 2, itemStart: 2, itemEnd: 4, bounds: [0, 0, 10, 10], opacity: 1, mixBlendMode: 'normal' },
        ];
        const plan = { items, groups, viewport: { ...VIEWPORT } };
        return { plan, packed: packRenderPlan(plan) };
      },
    },
    {
      label: 'non-object descriptor',
      field: 'group',
      build() {
        const plan = { items: [boxItem(1, [0, 0, 10, 10])], groups: ['nope'], viewport: { ...VIEWPORT } };
        return { plan, packed: packRenderPlan(plan) };
      },
    },
  ];
  for (const entry of cases) {
    const { env, pool, host, pipeline } = setup();
    const { plan, packed } = entry.build();
    const { renderer } = makeRecordingRenderer(env);
    const callsBefore = env.calls.length;
    const ctx = {
      viewport: { ...VIEWPORT },
      plan,
      packed,
      groups: plan.groups,
      renderer,
      timestamp: 1,
    };
    assertContractFailure(() => pipeline.applyGroups(ctx), entry.field);
    assert.equal(env.calls.length, callsBefore, `${entry.label}: validation fails before any GL call`);
    assert.equal(pool.getStats().inUse, 0, `${entry.label}: no FBO leaked`);
    assert.equal(env.state.framebuffers.draw, host.fb, `${entry.label}: host FBO intact`);
  }
});

test('group-fbo: missing content drawer fails closed with RenderContractError and releases acquired FBOs', () => {
  const { env, pool, host, pipeline } = setup();
  const { plan, packed } = groupPlan({ mode: 'multiply' });
  const ctx = {
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    timestamp: 1,
  };
  assertContractFailure(() => pipeline.applyGroups(ctx), 'group.draw');
  assert.equal(pool.getStats().inUse, 0, 'group FBO released after fail-closed unwind');
  assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored after throw');
  assert.deepEqual(env.state.viewport, [0, 0, VIEWPORT.width, VIEWPORT.height], 'host viewport restored after throw');
  assert.equal(pipeline.getStats().groupFailures, 1);
  assert.ok(pipeline.getStats().groupLastError instanceof RenderContractError);
});

test('group-fbo: ADR-037 rejects errorMode return and throws RenderContractError on invalid group blend', () => {
  assert.throws(
    () => setup({ errorMode: 'return' }),
    (err) => {
      assert.equal(err.name, 'CompositePipelineError');
      assert.equal(err.code, 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS');
      assert.match(err.message, /errorMode:'return' is disabled/);
      return true;
    },
  );

  const { pipeline } = setup();
  const { plan, packed } = groupPlan({ mode: 'banana' });
  plan.groups[0].blendMode = 'banana';
  plan.groups[0].mixBlendMode = 'banana';
  assert.throws(() => pipeline.applyGroups({
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    timestamp: 1,
  }), (err) => {
    assert.ok(err instanceof RenderContractError);
    assert.equal(err.code, 'RENDER_CONTRACT_INVALID');
    return true;
  });
  assert.equal(pipeline.getStats().groupFailures, 1);
});

test('group-fbo: drawGroupContent hook replaces renderer.drawPlan and still composites through the FBO', () => {
  const hookCalls = [];
  const env2 = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const host2 = makeTarget(env2, VIEWPORT.width, VIEWPORT.height);
  env2.gl.bindFramebuffer(env2.gl.DRAW_FRAMEBUFFER, host2.fb);
  env2.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipeline2 = createCompositePipeline({
    gl: env2.gl,
    fboPool: pool2,
    viewport: { ...VIEWPORT },
    drawGroupContent(info) {
      hookCalls.push(info);
    },
  });
  const { plan, packed } = groupPlan({ mode: 'overlay' });
  const result = pipeline2.applyGroups({
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    timestamp: 7,
  });
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 1);
  assert.equal(hookCalls.length, 1);
  assert.deepEqual(hookCalls[0].items.map((item) => item.nodeId), [2]);
  assert.deepEqual(hookCalls[0].itemIndices, [2]);
  assert.equal(hookCalls[0].target.framebuffer !== host2.fb, true);
  assert.equal(hookCalls[0].viewport.width, VIEWPORT.width);
  const draw = env2.state.drawHistory[env2.state.drawHistory.length - 1];
  assert.equal(draw.framebuffer, host2.fb);
  assert.equal(draw.uniforms.u_blendId, 3);
  assert.equal(pool2.getStats().inUse, 0);
});

test('group-fbo: default pipeline lazily materializes the backdrop-owned pool at group execution (M153)', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pipeline = createCompositePipeline({ gl: env.gl, viewport: { ...VIEWPORT } });
  assert.equal(pipeline.fboPool, null, 'no pool is allocated before group execution');
  const { plan, packed } = groupPlan({ mode: 'multiply' });
  const { renderer, calls } = makeRecordingRenderer(env);
  const result = pipeline.applyGroups(groupCtx(plan, packed, renderer));
  assert.equal(result.ok, true);
  assert.equal(result.appliedCount, 1);
  assert.equal(result.groups[0].blendId, 1);
  assert.equal(calls.length, 1);
  assert.notEqual(calls[0].boundFramebuffer, host.fb);
  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.equal(typeof pipeline.fboPool.acquire, 'function');
  assert.equal(typeof pipeline.fboPool.release, 'function');
  assert.equal(pipeline.getStats().ownsFboPool, true, 'backdrop pass owns the lazily created pool');
  assert.equal(pipeline.getStats().poolInUse, 0);
  pipeline.dispose();
  assert.equal(pipeline.fboPool, null, 'dispose releases the owned pool');
});

test('group-fbo: a GL that cannot create pool FBOs fails closed at group execution without a pipeline-owned fallback pool (M153)', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const host = makeTarget(env, VIEWPORT.width, VIEWPORT.height);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  // Keep pool creation blocked through applyGroups: the backdrop pass
  // canCreatePoolFor gate requires createTexture/createFramebuffer.
  const realCreateTexture = env.gl.createTexture;
  const realCreateFramebuffer = env.gl.createFramebuffer;
  delete env.gl.createTexture;
  delete env.gl.createFramebuffer;
  let pipeline;
  let error;
  try {
    pipeline = createCompositePipeline({ gl: env.gl, viewport: { ...VIEWPORT } });
    assert.equal(pipeline.fboPool, null, 'no explicit/backdrop-owned pool is available');
    const { plan, packed } = groupPlan({ mode: 'multiply' });
    const { renderer } = makeRecordingRenderer(env);
    try {
      pipeline.applyGroups(groupCtx(plan, packed, renderer));
    } catch (err) {
      error = err;
    }
    assert.equal(pipeline.fboPool, null, 'no pipeline-owned fallback pool was allocated');
    assert.equal(pipeline.getStats().groupFailures, 1);
    assert.equal(pipeline.getStats().ownsFboPool, false);
  } finally {
    env.gl.createTexture = realCreateTexture;
    env.gl.createFramebuffer = realCreateFramebuffer;
    if (pipeline) pipeline.dispose();
  }
  assert.ok(error instanceof RenderContractError, 'expected RenderContractError');
  assert.equal(error.name, 'CompositePipelineError');
  assert.equal(error.code, 'ERR_AIR_COMPOSITE_PIPELINE_FBO_POOL_REQUIRED');
  assert.ok(error.errors.some((entry) => entry.field === 'group'));
  assert.match(error.message, /group FBO pool/);
});

test('group-fbo: disposed pipeline rejects applyGroups fail-closed', () => {
  const { env, pipeline } = setup();
  void env;
  pipeline.dispose();
  const { plan, packed } = groupPlan();
  assertContractFailure(() => pipeline.applyGroups({
    viewport: { ...VIEWPORT },
    plan,
    packed,
    groups: plan.groups,
    timestamp: 1,
  }), 'dispose');
});
