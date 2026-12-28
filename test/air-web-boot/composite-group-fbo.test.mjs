// M1474: air-web-boot composite hook group-FBO wiring.
//
// - The boot composite hook always exposes `applyGroups(ctx)` (alias
//   `compositeGroups`): with no user composite it forwards to the boot-owned
//   composite pipeline (which executes group boundaries through the group
//   layer FBO path); with a user composite exposing its own applyGroups it
//   delegates verbatim, and one without fails closed with RenderContractError
//   for executable groups (non-normal blend / opacity < 1).
// - `ownsGroupContent` mirrors whether the hook paints group content itself
//   (runtime draw-view exclusion).
// - The boot-wrapped renderer.drawPlan passes offscreen `ctx.target` draws
//   straight through to the original renderer (no scene-pass split / game
//   drain / frame diagnostics mutation for the auxiliary group-FBO pass).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { createMockGL } from '../air-composite/helpers.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="menu">MENU</div><script>setup</script></body></html>';
const CANVAS_HTML = '<html><body><canvas id="gl" width="64" height="64"></canvas><div id="menu">MENU</div><script>setup</script></body></html>';

function makeBoot({ composite, glFactory, onRenderFrame, events = [] } = {}) {
  const envBundle = createFakeEnv();
  const factory = createStubAssemblyFactory({
    events,
    ...(onRenderFrame ? { onRenderFrame } : {}),
  });
  const useCanvas = typeof glFactory === 'function';
  const evaluator = useCanvas
    ? createRecordingEvaluator({
      run(record) {
        record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2');
      },
    }).evaluate
    : createRecordingEvaluator().evaluate;
  const options = {
    html: useCanvas ? CANVAS_HTML : DOM_HTML,
    mode: 'webgl2',
    virtualTime: 0,
    evaluator,
    deps: { createAssembly: factory },
  };
  if (useCanvas) options.deps.getSharedWebGL2 = glFactory;
  if (composite) options.composite = composite;
  const boot = createAirGameBoot({ env: envBundle.env, baseUrl: BASE, options });
  return { boot, factory, envBundle };
}

function groupPlan(mode = 'multiply', opacity = 1) {
  const bounds = [10, 20, 100, 50];
  const items = [
    { kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [0, 0, 800, 600], color: [1, 0, 0, 1] },
    { kind: RENDER_KIND.LAYER_QUAD, role: 'group-open', nodeId: 2, rect: bounds, groupId: 0, groupBoundary: 'open', blendMode: mode, mixBlendMode: mode, opacity },
    { kind: RENDER_KIND.BOX, role: 'background', nodeId: 2, rect: bounds, color: [0, 1, 0, 1] },
    { kind: RENDER_KIND.LAYER_QUAD, role: 'group-close', nodeId: 2, rect: bounds, groupId: 0, groupBoundary: 'close', blendMode: mode, mixBlendMode: mode, opacity },
  ];
  const group = {
    groupId: 0, nodeId: 2, openItemIndex: 1, closeItemIndex: 3, itemStart: 2, itemEnd: 3,
    bounds: bounds.slice(), rect: bounds.slice(), opacity, blendMode: mode, mixBlendMode: mode,
    isolation: 'auto', isolated: true,
  };
  const plan = {
    items, boxes: [], textRuns: [], images: [], backdropBlurs: [], filters: [], groups: [group],
    gradTable: null, viewport: { width: 800, height: 600, dpr: 1 },
  };
  return { plan, packed: packRenderPlan(plan) };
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

test('group-fbo boot: default composite hook exposes applyGroups/compositeGroups and ownsGroupContent', async () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const { boot, factory } = makeBoot({ glFactory: () => env.gl });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(typeof hook.applyGroups, 'function');
    assert.equal(hook.compositeGroups, hook.applyGroups);
    assert.equal(hook.ownsGroupContent, true);
    assert.equal(typeof hook.composite, 'function');
    assert.equal(typeof hook.snapshot, 'function');
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: default hook executes a multiply group through the boot pipeline FBO path', async () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const host = makeTarget(env, 800, 600);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  const { boot, factory } = makeBoot({ glFactory: () => env.gl });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    const { plan, packed } = groupPlan('multiply');
    const draws = [];
    const renderer = {
      drawPlan(input, subPacked, ctx) {
        draws.push({ input, subPacked, ctx, boundFramebuffer: env.state.framebuffers.draw });
        return { drawCalls: 1, instanceCount: input.count };
      },
    };
    const result = hook.applyGroups({
      viewport: { width: 800, height: 600, dpr: 1 },
      plan,
      packed,
      groups: plan.groups,
      renderer,
      textures: [],
      timestamp: 11,
    });
    assert.ok(boot.compositePipeline, 'boot-owned pipeline created lazily for groups');
    assert.equal(result.ok, true);
    assert.equal(result.applied, true);
    assert.equal(result.appliedCount, 1);
    assert.equal(result.groups[0].blendId, 1);
    assert.equal(draws.length, 1);
    assert.equal(draws[0].boundFramebuffer, draws[0].ctx.target.framebuffer, 'content drew into the group FBO');
    assert.equal(draws[0].boundFramebuffer !== host.fb, true);
    assert.deepEqual(draws[0].input.items.map((item) => item.nodeId), [2]);
    assert.equal(env.state.copyHistory.length, 1);
    assert.equal(env.state.copyHistory[0].readFramebuffer, host.fb);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(draw.framebuffer, host.fb);
    assert.equal(draw.uniforms.u_blendId, 1);
    assert.equal(draw.uniforms.u_opacity, 1);
    assert.equal(env.state.framebuffers.draw, host.fb);
    assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
    assert.deepEqual(env.errors, []);
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: default hook with a non-FBO-capable GL fails closed with RenderContractError', async () => {
  const { boot, factory } = makeBoot();
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    const { plan, packed } = groupPlan('overlay');
    assert.throws(
      () => hook.applyGroups({
        viewport: { width: 800, height: 600, dpr: 1 },
        plan,
        packed,
        groups: plan.groups,
        timestamp: 1,
      }),
      (err) => err instanceof RenderContractError
        && typeof err.code === 'string'
        && /createFboPool|composite pipeline|group FBO/.test(err.message),
      'missing FBO capability fails closed as RenderContractError',
    );
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: user composite without applyGroups fails closed for executable groups, isolation-only passes', async () => {
  const userCalls = [];
  const userComposite = {
    composite(ctx) { userCalls.push(ctx); },
  };
  const { boot, factory } = makeBoot({ composite: userComposite });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(hook.ownsGroupContent, false, 'user composite without ownsGroupContent keeps legacy draw view');
    assert.equal(typeof hook.applyGroups, 'function');
    assert.equal(hook.applyGroups === hook.compositeGroups, true);
    assert.throws(
      () => hook.applyGroups({ groups: [{ nodeId: 7, mixBlendMode: 'multiply', opacity: 1 }] }),
      (err) => err instanceof RenderContractError
        && err.code === 'RENDER_CONTRACT_INVALID'
        && /applyGroups\(ctx\) nor compositeGroups\(ctx\)/.test(err.message)
        && err.errors[0].field === 'mix-blend-mode'
        && err.errors[0].nodeId === 7,
    );
    assert.throws(
      () => hook.applyGroups({ groups: [{ nodeId: 8, mixBlendMode: 'normal', opacity: 0.5 }] }),
      (err) => err instanceof RenderContractError
        && /group opacity 0\.5/.test(err.message),
    );
    assert.equal(
      hook.applyGroups({ groups: [{ nodeId: 9, mixBlendMode: 'normal', opacity: 1, isolated: true }] }),
      undefined,
      'isolation-only groups need no executor on a user composite',
    );
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: user composite with applyGroups/ownsGroupContent wins verbatim', async () => {
  const seen = [];
  const userComposite = {
    composite() {},
    applyGroups(ctx, options) {
      seen.push({ ctx, options });
      return { ok: true, delegated: true };
    },
    ownsGroupContent: true,
  };
  const { boot, factory } = makeBoot({ composite: userComposite });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    assert.equal(hook.ownsGroupContent, true);
    const ctx = { groups: [{ nodeId: 1, mixBlendMode: 'screen', opacity: 1 }] };
    const out = hook.applyGroups(ctx, { throwOnError: true });
    assert.deepEqual(out, { ok: true, delegated: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].ctx, ctx);
    assert.deepEqual(seen[0].options, { throwOnError: true });
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: wrapped drawPlan passes offscreen ctx.target draws straight through without split diagnostics', async () => {
  const events = [];
  let duringRender = null;
  const factoryHolder = {};
  const { boot, factory } = makeBoot({
    events,
    onRenderFrame(timestamp, handle) {
      const fbo = { __mockFbo: true, id: 'group-fbo' };
      duringRender = handle.renderer.drawPlan(
        { instances: new Float32Array(0), count: 0, items: [{ kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [0, 0, 4, 4] }] },
        { instanceCount: 0, items: [] },
        { target: { framebuffer: fbo, viewport: [0, 0, 4, 4] }, timestamp },
      );
      void factoryHolder;
    },
  });
  try {
    await boot.init();
    const result = boot.render(16);
    assert.equal(result.rendered, true, result.error || 'render failed');
    assert.ok(duringRender && typeof duringRender === 'object', 'stub renderer drawPlan was called for the offscreen draw');
    assert.equal(duringRender.drawCalls, 1);
    const drawEvents = events.filter((e) => e === 'assembly:drawPlan');
    assert.equal(drawEvents.length, 2, 'one offscreen pass-through draw + one normal frame draw');
    const split = boot.getDiagnostics().backdropSplitDiagnostics;
    assert.equal(split.drawPlanCalls, 1, 'offscreen target draw did not enter the scene-pass split diagnostics');
    assert.equal(factory.instances.length, 1);
  } finally {
    boot.dispose();
  }
});

test('group-fbo boot: pipeline handle remains a real air-composite pipeline with applyGroups', async () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const { boot, factory } = makeBoot({ glFactory: () => env.gl });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    const { plan, packed } = groupPlan('normal', 0.5);
    const draws = [];
    const result = hook.applyGroups({
      viewport: { width: 800, height: 600, dpr: 1 },
      plan,
      packed,
      groups: plan.groups,
      renderer: { drawPlan(input) { draws.push(input); return { drawCalls: 1, instanceCount: input.count }; } },
      timestamp: 2,
    });
    assert.equal(result.ok, true);
    assert.equal(result.appliedCount, 1);
    assert.equal(draws.length, 1);
    assert.equal(typeof boot.compositePipeline.applyGroups, 'function');
    assert.equal(boot.compositePipeline.ownsGroupContent, true);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.equal(draw.uniforms.u_opacity, 0.5);
    assert.equal(env.state.copyHistory.length, 0);
    assert.deepEqual(env.errors, []);
    const direct = createCompositePipeline({ gl: env.gl, viewport: { width: 800, height: 600, dpr: 1 } });
    assert.equal(typeof direct.applyGroups, 'function');
    direct.dispose();
  } finally {
    boot.dispose();
  }
});
