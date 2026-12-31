// M320 S3a: render-plan fail-closed telemetry (runtime counters + renderPlan
// aggregate + structured frame failure fields).
//
// Covers: zeroed aggregate before any frame + top-level kernel counter
// compatibility; kernel unsupported-feature and pre-scan fail-closed counters,
// rates and lastKernelFailClosed; structured failure fields on runtime frame
// failures; local kernel feature label map for codes 25..29; M413 fail-closed
// semantics (the removed renderPlanFallback cannot rescue a typed failure);
// non-typed KERNEL_UNAVAILABLE exclusion; host-sampled animations against the
// committed ABI 5 core (`crates/audit-core/dist-v5/audit_core.wasm`); the
// STAGING_UNSUPPORTED_ANIMATION pre-scan path reached through a core without
// the air_anim_* namespace; kernel build UNSUPPORTED_FEATURE via the real ABI 5
// core or a synthetic status-3 mock.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { RENDER_PLAN_CORE_ERROR } from '../../src/air-runtime/render-plan-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const V5_BINDING = { exports: V5_CORE.exports, memory: V5_CORE.memory };
// M363 S2h-4: kernel mode host-samples animations when the core exposes the
// air_anim_* namespace. A core without it leaves the legacy pre-scan gate in
// charge so the STAGING_UNSUPPORTED_ANIMATION telemetry path stays reachable.
const NO_ANIM_CORE_EXPORTS = {};
for (const key of Object.keys(V5_CORE.exports)) {
  if (!key.startsWith('air_anim_')) NO_ANIM_CORE_EXPORTS[key] = V5_CORE.exports[key];
}
const NO_ANIM_CORE_BINDING = { exports: NO_ANIM_CORE_EXPORTS, memory: V5_CORE.memory };

// Synthetic status-3 kernel responses carrying a chosen feature code. The ABI 5
// render kernel supports drop-shadow/brightness and the extras-only rev2 paint
// features, so the telemetry failure shapes are driven through a wrapped
// air_render_build that returns UNSUPPORTED_FEATURE (3) with the requested code.
function featureBinding(feature, nodeId = 2) {
  return {
    exports: {
      ...V5_CORE.exports,
      air_render_build: () => 3,
      air_render_unsupported_feature: () => feature,
      air_render_unsupported_node: () => nodeId,
    },
    memory: V5_CORE.memory,
  };
}

const BASE_RULES = [
  { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
  { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
];
const SUPPORTED_RULES = [{
  selector: '.card',
  declarations: { 'background-color': 'rgb(9, 9, 9)' },
}];
const ANIMATION_RULES = [{
  selector: '.card',
  declarations: { 'background-color': 'rgb(9, 9, 9)', animation: 'spin 1s linear infinite' },
}];

function makeRig(options = {}) {
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const baseResolver = createKernelTestHarness(options.rules || BASE_RULES);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.stylesV2 ? lastResult.stylesV2.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      lastResult = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    resolveDirty(nodes, ctx) {
      lastResult = baseResolver.resolveDirty(nodes, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
  };
  const drawn = [];
  const deps = {
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input, packed) {
        drawn.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount };
      },
    },
    viewport: VP,
    now: () => 1000,
  };
  if (options.mode !== undefined) deps.renderPlanMode = options.mode;
  if (options.fallback !== undefined) deps.renderPlanFallback = options.fallback;
  if (options.deps) Object.assign(deps, options.deps);
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  return { runtime, root, card, drawn, resolver: baseResolver };
}

test('M320 runtime: renderPlan aggregate starts zeroed and keeps top-level kernel counters; snapshots are fresh objects', () => {
  const rig = makeRig({ mode: 'kernel', deps: { renderPlanCore: V5_BINDING } });
  const stats = rig.runtime.getStats();
  assert.equal(stats.kernelPlanBuilds, 0, 'top-level kernelPlanBuilds compatibility field');
  assert.equal(stats.kernelFallbacks, 0, 'top-level kernelFallbacks compatibility field');
  assert.deepEqual(stats.renderPlan, {
    mode: 'kernel',
    framesAttempted: 0,
    planBuilds: 0,
    kernelPlanBuilds: 0,
    kernelFailClosed: 0,
    kernelFallbacks: 0,
    kernelFailClosedRate: 0,
    kernelFailClosedBuildRate: 0,
    kernelFailClosedByCode: {},
    kernelFailClosedByFeature: {},
    lastKernelFailClosed: null,
  });
  // Aggregate snapshots are fresh objects: mutating one must not corrupt counters.
  stats.renderPlan.kernelFailClosedByCode.INJECTED = 5;
  stats.renderPlan.kernelFailClosedByFeature.INJECTED = 5;
  const again = rig.runtime.getStats().renderPlan;
  assert.deepEqual(again.kernelFailClosedByCode, {});
  assert.deepEqual(again.kernelFailClosedByFeature, {});
  // A successful ABI 5 kernel frame increments the build counters.
  const res = rig.runtime.renderFrame(1000);
  assert.equal(res.rendered, true);
  const after = rig.runtime.getStats();
  assert.equal(after.kernelPlanBuilds, 1);
  assert.equal(after.kernelFallbacks, 0);
  assert.equal(after.renderPlan.framesAttempted, 1);
  assert.equal(after.renderPlan.planBuilds, 1);
  assert.equal(after.renderPlan.kernelPlanBuilds, 1);
  assert.equal(after.renderPlan.kernelFailClosed, 0);
  assert.equal(after.renderPlan.lastKernelFailClosed, null);
  rig.runtime.stop();
});

test('M320 runtime: kernel fail-closed counters, rates and structured frame failure fields', () => {
  let forcedFeature = 17;
  const wrapped = {
    exports: {
      ...V5_CORE.exports,
      air_render_build: (handle) => (forcedFeature === null ? V5_CORE.exports.air_render_build(handle) : 3),
      air_render_unsupported_feature: () => (forcedFeature === null ? 0 : forcedFeature),
      air_render_unsupported_node: () => 2,
    },
    memory: V5_CORE.memory,
  };
  const rig = makeRig({ mode: 'kernel', deps: { renderPlanCore: wrapped } });

  // Frame 1: kernel unsupported feature 17 fails closed.
  const first = rig.runtime.renderFrame(1000);
  assert.equal(first.rendered, false);
  assert.equal(first.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.equal(first.phase, 'build');
  assert.equal(first.feature, 17);
  assert.equal(first.featureName, 'filter-drop-shadow');
  assert.equal(typeof first.nodeId, 'number');
  assert.equal(first.nodeId, rig.card.nodeId);
  assert.equal(first.reason, null);
  assert.equal(first.stage, 'build');
  assert.match(first.error, /unsupported feature 17/);
  assert.equal(rig.drawn.length, 0, 'no draw on a fail-closed frame');

  let stats = rig.runtime.getStats();
  assert.equal(stats.kernelPlanBuilds, 0);
  assert.equal(stats.kernelFallbacks, 0);
  assert.equal(stats.planBuilds, 1);
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderPlan.mode, 'kernel');
  assert.equal('fallback' in stats.renderPlan, false, 'renderPlan aggregate has no fallback field');
  assert.equal(stats.renderPlan.kernelFailClosed, 1);
  assert.equal(stats.renderPlan.kernelFailClosedRate, 1);
  assert.equal(stats.renderPlan.kernelFailClosedBuildRate, 1);
  assert.deepEqual(stats.renderPlan.kernelFailClosedByCode, {
    [RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE]: 1,
  });
  assert.deepEqual(stats.renderPlan.kernelFailClosedByFeature, { 'filter-drop-shadow': 1 });
  assert.deepEqual(stats.renderPlan.lastKernelFailClosed, {
    code: RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE,
    feature: 17,
    featureName: 'filter-drop-shadow',
    nodeId: rig.card.nodeId,
    reason: null,
    stage: 'build',
    protocolError: null,
    phase: 'build',
    frameIndex: 1,
    message: first.error,
  });

  // Frame 2: a different kernel feature (18) accumulates.
  forcedFeature = 18;
  rig.resolver.setRules(SUPPORTED_RULES);
  rig.runtime.handleDirty({ node: rig.card });
  const second = rig.runtime.renderFrame(1016);
  assert.equal(second.rendered, false);
  assert.equal(second.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.equal(second.feature, 18);
  assert.equal(second.featureName, 'filter-composite');
  assert.equal(second.stage, 'build');
  stats = rig.runtime.getStats();
  assert.equal(stats.renderPlan.kernelFailClosed, 2);
  assert.equal(stats.renderPlan.kernelFailClosedRate, 1);
  assert.deepEqual(stats.renderPlan.kernelFailClosedByCode, {
    [RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE]: 2,
  });
  assert.deepEqual(stats.renderPlan.kernelFailClosedByFeature, {
    'filter-drop-shadow': 1,
    'filter-composite': 1,
  });
  assert.equal(stats.renderPlan.lastKernelFailClosed.feature, 18);
  assert.equal(stats.renderPlan.lastKernelFailClosed.featureName, 'filter-composite');
  assert.equal(stats.renderPlan.lastKernelFailClosed.frameIndex, 2);

  // Frame 3: the real ABI 5 kernel renders and dilutes the frame/build rates.
  forcedFeature = null;
  rig.resolver.setRules(SUPPORTED_RULES);
  rig.runtime.handleDirty({ node: rig.card });
  const third = rig.runtime.renderFrame(1032);
  assert.equal(third.rendered, true);
  stats = rig.runtime.getStats();
  assert.equal(stats.kernelPlanBuilds, 1);
  assert.equal(stats.planBuilds, 3);
  assert.equal(stats.renderPlan.framesAttempted, 3);
  assert.equal(stats.renderPlan.kernelFailClosed, 2);
  assert.equal(stats.renderPlan.kernelFailClosedRate, 2 / 3, 'kernelFailClosed / framesAttempted');
  assert.equal(stats.renderPlan.kernelFailClosedBuildRate, 2 / 3, 'kernelFailClosed / planBuilds');
  assert.equal(stats.renderPlan.lastKernelFailClosed.feature, 18, 'last failure survives a later success');
  rig.runtime.stop();
});

test('M320 runtime: pre-scan failure fields (feature/reason/stage/nodeId) and counters', () => {
  const animRig = makeRig({
    mode: 'kernel',
    rules: ANIMATION_RULES,
    deps: { renderPlanCore: NO_ANIM_CORE_BINDING, keyframesOf: () => null },
  });
  const animRes = animRig.runtime.renderFrame(1000);
  assert.equal(animRes.rendered, false);
  assert.equal(animRes.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION);
  assert.equal(animRes.feature, 'animations');
  assert.equal(animRes.featureName, 'animations');
  assert.equal(animRes.nodeId, animRig.card.nodeId);
  assert.equal(animRes.reason, null);
  assert.equal(animRes.stage, 'pre-scan');
  const animStats = animRig.runtime.getStats().renderPlan;
  assert.equal(animStats.kernelFailClosed, 1);
  assert.deepEqual(animStats.kernelFailClosedByCode, {
    [RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION]: 1,
  });
  assert.deepEqual(animStats.kernelFailClosedByFeature, { animations: 1 });
  assert.equal(animStats.lastKernelFailClosed.stage, 'pre-scan');
  assert.equal(animStats.lastKernelFailClosed.featureName, 'animations');
  assert.equal(animStats.lastKernelFailClosed.protocolError, null);
  animRig.runtime.stop();

  // Text-gradient stop cap pre-scan carries an explicit reason string (v2 rev2/rev3 textGradient row).
  const reasonStops = Array.from({ length: 23 }, (_, i) => 'rgb(' + i + ',' + i + ',' + i + ') ' + ((i * 100) / 22) + '%').join(', ');
  const reasonRig = makeRig({
    mode: 'kernel',
    rules: [...SUPPORTED_RULES, { selector: '.card', declarations: { 'background-clip': 'text', 'text-gradient': 'linear-gradient(90deg, ' + reasonStops + ')' } }],
    deps: {
      renderPlanCore: V5_BINDING,
    },
  });
  const reasonRes = reasonRig.runtime.renderFrame(1000);
  assert.equal(reasonRes.rendered, false);
  assert.equal(reasonRes.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_TEXT);
  assert.equal(reasonRes.feature, 'text-gradient-stops');
  assert.equal(reasonRes.featureName, 'text-gradient-stops');
  assert.equal(reasonRes.reason, 'text-gradient-stops');
  assert.equal(reasonRes.stage, 'pre-scan');
  assert.equal(reasonRes.nodeId, reasonRig.card.nodeId);
  const reasonStats = reasonRig.runtime.getStats().renderPlan;
  assert.equal(reasonStats.lastKernelFailClosed.reason, 'text-gradient-stops');
  assert.equal(reasonStats.lastKernelFailClosed.stage, 'pre-scan');
  assert.deepEqual(reasonStats.kernelFailClosedByFeature, { 'text-gradient-stops': 1 });
  reasonRig.runtime.stop();
});

test('M413 runtime: removed renderPlanFallback cannot rescue a typed failure (fail-closed telemetry)', () => {
  const rig = makeRig({
    mode: 'kernel',
    fallback: 'js',
    rules: SUPPORTED_RULES,
    deps: { renderPlanCore: featureBinding(17) },
  });
  assert.equal('renderPlanFallback' in rig.runtime, false, 'runtime exposes no renderPlanFallback');
  const res = rig.runtime.renderFrame(1000);
  assert.equal(res.rendered, false, 'typed failure fails closed; stale fallback dep is ignored');
  assert.equal(res.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  const stats = rig.runtime.getStats();
  assert.equal(stats.kernelFallbacks, 0, 'no JS fallback counted');
  assert.equal(stats.kernelPlanBuilds, 0);
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderPlan.kernelFailClosed, 1, 'typed fail-closed counted');
  assert.equal(stats.renderPlan.kernelFailClosedRate, 1);
  assert.deepEqual(stats.renderPlan.kernelFailClosedByCode, {
    [RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE]: 1,
  });
  assert.deepEqual(stats.renderPlan.kernelFailClosedByFeature, { 'filter-drop-shadow': 1 });
  assert.equal(stats.renderPlan.lastKernelFailClosed.feature, 17);
  assert.equal(stats.renderPlan.lastKernelFailClosed.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.equal('fallback' in stats.renderPlan, false);
  rig.runtime.stop();
});

test('M320 runtime: kernel feature codes 25..29 use the local label map', () => {
  const labels = {
    25: 'pseudo-decoration',
    26: 'pseudo-selection',
    27: 'pseudo-text-gradient',
    28: 'pseudo-content-box-unit',
    29: 'text-gradient-stops',
  };
  for (const [codeText, label] of Object.entries(labels)) {
    const code = Number(codeText);
    const rig = makeRig({
      mode: 'kernel',
      deps: { renderPlanCore: featureBinding(code, 42) },
    });
    const res = rig.runtime.renderFrame(1000);
    assert.equal(res.rendered, false, `feature ${code} fails closed`);
    assert.equal(res.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
    assert.equal(res.feature, code);
    assert.equal(res.featureName, label, `feature ${code} local label`);
    assert.equal(res.nodeId, 42);
    assert.equal(res.stage, 'build');
    assert.match(res.error, new RegExp(`unsupported feature ${code}`));
    const rp = rig.runtime.getStats().renderPlan;
    assert.deepEqual(rp.kernelFailClosedByFeature, { [label]: 1 });
    assert.equal(rp.lastKernelFailClosed.feature, code);
    assert.equal(rp.lastKernelFailClosed.featureName, label);
    assert.equal(rp.lastKernelFailClosed.nodeId, 42);
    rig.runtime.disposeRenderPlanKernel();
    rig.runtime.stop();
  }
});

test('M320 runtime: non-core kernel-mode failures stay out of the typed fail-closed counters', () => {
  const rig = makeRig({ mode: 'kernel' });
  const res = rig.runtime.renderFrame(1000);
  assert.equal(res.rendered, false);
  assert.equal(res.code, 'KERNEL_UNAVAILABLE');
  const rp = rig.runtime.getStats().renderPlan;
  assert.equal(rp.kernelFailClosed, 0, 'KERNEL_UNAVAILABLE is not a typed RenderPlanCoreError');
  assert.deepEqual(rp.kernelFailClosedByCode, {});
  assert.deepEqual(rp.kernelFailClosedByFeature, {});
  assert.equal(rp.lastKernelFailClosed, null);
  assert.equal(rp.kernelFailClosedRate, 0);
  rig.runtime.stop();
});
