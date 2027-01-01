// M259/M387 runtime render-plan tests (kernel-only frame path, no JS engine
// fallback path; the JS render-plan planner was retired from src and M413
// removed the migration-only fallback escape hatch). Legacy render-plan mode
// option keys are ignored by the runtime and the kernel path always runs.
//
// Covers: kernel-only frame path without a core failing closed; legacy
// render-plan mode option keys ignored; kernel-only path
// via the committed ABI 5 core (`crates/audit-core/dist/audit_core.wasm`)
// raw binding with frame output, cache reuse and text; render-only plan cache
// reuse; backdrop composite draw view; fail-closed errors (no core, synthetic
// unsupported feature, disposed adapter) with diagnostics.error +
// previous-frame guard; M363 S2h-4 host-sampled animation/transition scenes on
// the kernel-only path (the host sampler owns sampling and the caller transition
// registry is not stepped); M413 fail-closed semantics (a stale fallback dep is
// ignored and cannot rescue); retired ABI 1-4 mock
// core versions fail closed with CORE_ABI_VERSION_UNSUPPORTED; late
// setRenderPlanKernel wiring on the kernel-only path; invalid option negatives.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  isRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { RUNTIME_KERNEL_ERROR_CODES } from '../../src/air-runtime/runtime.mjs';
import * as renderPlanCoreModule from '../../src/air-runtime/render-plan-core.mjs';
import * as runtimeModule from '../../src/air-runtime/runtime.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));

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

// The v2-only style normalizer serializes animation/transition side rows
// (word 116) through the bound value core adapter; the real app boot binds it
// alongside the unified core, so the fixture does the same here.
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(createValueCoreAdapter(V5_BINDING));
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 60, 16],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

const BASE_RULES = [
  { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
  {
    selector: '.card',
    declarations: {
      'background-color': 'rgba(200, 100, 50, 0.5)',
      border: '2px solid rgb(10, 20, 30)',
      'border-radius': '6px 4px 3px 2px',
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)',
      transform: 'translate(10px, 20px) rotate(30deg)',
      'transform-origin': '25% 75%',
    },
  },
];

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
  let text = null;
  if (options.text) {
    text = {
      nodeType: 3,
      nodeId: nextId++,
      tagName: '#TEXT',
      parentNode: card,
      childNodes: [],
      textContent: 'Hi',
      className: '',
      attributes: {},
      style: {},
      flags: 0,
    };
    card.childNodes.push(text);
  }
  const baseResolver = createKernelTestHarness(options.rules || BASE_RULES);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (text) boxes.set(text, { x: 12, y: 24, width: 60, height: 16 });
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
  if (options.text) deps.textRunsProvider = options.provider || TEXT_PROVIDER;
  if (options.deps) Object.assign(deps, options.deps);
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  return { runtime, root, card, text, drawn, boxes, resolver: baseResolver };
}

function drawRoles(input) {
  return input.items.map((item) => `${item.role}:${Math.round(item.kind)}`);
}

function assertDrawRecordParity(a, b, label) {
  assert.ok(a && b, `${label}: both draws recorded`);
  assert.equal(b.packed.instanceCount, a.packed.instanceCount, `${label}: packed instance count`);
  assert.equal(b.input.instanceCount, a.input.instanceCount, `${label}: draw input instance count`);
  assert.deepEqual(drawRoles(b.input), drawRoles(a.input), `${label}: draw view roles/kinds`);
  assert.equal(b.packed.buffer.length, a.packed.buffer.length, `${label}: buffer length`);
  for (let i = 0; i < b.packed.buffer.length; i += 1) {
    assert.ok(Math.abs(b.packed.buffer[i] - a.packed.buffer[i]) <= 1e-6, `${label}: instance float ${i} ${b.packed.buffer[i]} != ${a.packed.buffer[i]}`);
  }
}

function renderRig(rig, ts = 1000) {
  return rig.runtime.renderFrame(ts);
}

function forcedFeatureBinding(feature, nodeId = 2) {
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

test('M387 runtime: kernel-only frame path (no core fails closed) ignores legacy render-plan mode option keys', () => {
  // No core adapter resolves; extra mode keys are ignored and the frame path
  // stays kernel-only (fail closed without a core, no JS fallback path).
  const defaultRig = makeRig({});
  assert.equal('renderPlanMode' in defaultRig.runtime, false, 'runtime exposes no renderPlanMode getter');
  assert.equal('renderPlanFallback' in defaultRig.runtime, false, 'runtime exposes no renderPlanFallback getter');
  assert.equal(defaultRig.runtime.renderPlanCore, null);
  const defaultRes = renderRig(defaultRig);
  assert.equal(defaultRes.rendered, false);
  assert.equal(defaultRes.code, RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE);
  assert.match(String(defaultRes.error), /render-plan core adapter/);
  assert.equal(defaultRig.runtime.getStats().kernelPlanBuilds, 0);
  assert.equal(defaultRig.runtime.getStats().kernelFallbacks, 0);
  assert.equal(defaultRig.runtime.getStats().failedFrames, 1);
  assert.equal(defaultRig.runtime.getStats().renderPlan.mode, 'kernel');
  assert.equal(defaultRig.drawn.length, 0, 'no renderer draw on failed frame');
  defaultRig.runtime.stop();

  const nullRig = makeRig({ mode: null });
  assert.equal('renderPlanMode' in nullRig.runtime, false);
  assert.equal('renderPlanFallback' in nullRig.runtime, false);
  assert.equal(nullRig.runtime.getStats().renderPlan.mode, 'kernel');
  nullRig.runtime.stop();

  // Extra legacy render-plan mode option keys are ignored: construction
  // succeeds and the engine still runs the pure kernel path (a wired core
  // builds a kernel plan; no JS planner path exists).
  for (const legacyMode of ['js', 'bogus', 1]) {
    const ignored = makeRig({ mode: legacyMode, deps: { renderPlanCore: V5_BINDING } });
    assert.equal(ignored.runtime.getStats().renderPlan.mode, 'kernel', `renderPlanMode=${String(legacyMode)} is ignored`);
    const res = renderRig(ignored);
    assert.equal(res.rendered, true, `kernel plan built despite renderPlanMode=${String(legacyMode)}`);
    assert.equal(ignored.runtime.getStats().kernelPlanBuilds, 1);
    assert.equal(ignored.runtime.getStats().kernelFallbacks, 0);
    ignored.runtime.stop();
  }
});

test('M259 runtime: legacy render-plan mode option keys are ignored and the kernel-only path still runs', () => {
  const make = (extra) => createAirRuntime({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map() }) },
    viewport: VP,
    now: () => 0,
    ...extra,
  });
  // Extra legacy render-plan mode keys never fail construction and never expose a mode getter.
  for (const value of ['bogus', 1, 'js']) {
    const runtime = make({ renderPlanMode: value });
    assert.equal('renderPlanMode' in runtime, false, `runtime ignores renderPlanMode=${String(value)}`);
    assert.equal(runtime.getStats().renderPlan.mode, 'kernel');
    assert.equal(runtime.renderPlanCore, null);
    runtime.stop();
  }
  // A legacy fallback option key is ignored and not exposed.
  const stale = make({ renderPlanFallback: 'js' });
  assert.equal('renderPlanFallback' in stale, false, 'runtime exposes no renderPlanFallback');
  assert.equal(stale.getStats().renderPlan.mode, 'kernel');
  assert.equal('renderPlanMode' in stale, false);
  stale.stop();
});

test('M259 runtime: kernel-only (Core ABI 5 raw binding) renders frame + cache reuse + text', () => {
  const kernelRig = makeRig({ text: true, deps: { renderPlanCore: V5_BINDING } });
  assert.equal(kernelRig.runtime.getStats().renderPlan.mode, 'kernel');
  assert.equal('renderPlanMode' in kernelRig.runtime, false, 'runtime exposes no renderPlanMode getter');
  assert.equal(isRenderPlanCoreAdapter(kernelRig.runtime.renderPlanCore), true);
  assert.equal(kernelRig.runtime.renderPlanCore, kernelRig.runtime.renderPlanKernel);
  assert.equal(kernelRig.runtime.renderPlanCore.coreAbiVersion, 5);
  const kRes = renderRig(kernelRig);
  assert.equal(kRes.rendered, true);
  assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(kernelRig.runtime.getStats().planBuilds, 1);
  assert.equal(kRes.drawnBoxes, 2, 'box items counted');
  assert.equal(kRes.drawnGlyphs, 2, 'glyph items counted');
  assert.equal(kRes.drawnTextRuns, 1, 'text run mirror synthesized');
  assert.deepEqual(
    drawRoles(kernelRig.drawn[0].input),
    ['background:1', 'shadow:1', 'background:1', 'glyph:5', 'glyph:5'],
    'draw view roles/kinds from the ABI 5 kernel',
  );

  // Clean render-only frame reuses the cached kernel plan (no rebuild).
  kernelRig.runtime.markRenderOnlyDirty('m259-test');
  const reuse = renderRig(kernelRig, 1016);
  assert.equal(reuse.rendered, true);
  assert.equal(reuse.renderOnly, true);
  assert.equal(kernelRig.runtime.getStats().planReuses, 1);
  assert.equal(kernelRig.runtime.getStats().planBuilds, 1);
  assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(reuse.drawnBoxes, kRes.drawnBoxes);
  assert.equal(reuse.drawnTextRuns, kRes.drawnTextRuns);
  assert.equal(reuse.drawnGlyphs, kRes.drawnGlyphs);
  assertDrawRecordParity(kernelRig.drawn[0], kernelRig.drawn[kernelRig.drawn.length - 1], 'kernel reuse frame');

  // Disposing the runtime-held adapter fails the next rebuild closed (a clean
  // render-only frame may still reuse the already-built cached plan).
  assert.equal(kernelRig.runtime.disposeRenderPlanKernel(), true);
  assert.equal(kernelRig.runtime.renderPlanCore, null);
  kernelRig.runtime.handleDirty({ node: kernelRig.card });
  const failed = renderRig(kernelRig, 1032);
  assert.equal(failed.rendered, false);
  assert.equal(failed.code, RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE);
  assert.match(failed.error, /render-plan core adapter/);
  assert.equal(kernelRig.runtime.getStats().failedFrames, 1);

  // Rewire a new adapter, render, then dispose the adapter externally: the
  // next rebuild fails with the adapter DISPOSED code.
  const external = createRenderPlanCoreAdapter(V5_BINDING);
  kernelRig.runtime.setRenderPlanKernel(external);
  kernelRig.runtime.markRenderOnlyDirty('m259-rewired');
  const rewired = renderRig(kernelRig, 1048);
  assert.equal(rewired.rendered, true);
  assert.equal(external.buildCount, 1);
  external.dispose();
  kernelRig.runtime.handleDirty({ node: kernelRig.card });
  const disposedRes = renderRig(kernelRig, 1064);
  assert.equal(disposedRes.rendered, false);
  assert.equal(disposedRes.code, RENDER_PLAN_CORE_ERROR.DISPOSED);
  kernelRig.runtime.stop();
});

test('M259 runtime: retired ABI 1-4 mock core versions fail closed with CORE_ABI_VERSION_UNSUPPORTED', () => {
  for (const abi of [1, 2, 3, 4, 6]) {
    assert.throws(
      () => createRenderPlanCoreAdapter({
        exports: { ...V5_CORE.exports, air_core_abi_version: () => abi },
        memory: V5_CORE.memory,
      }),
      (err) => {
        assert.equal(err.name, 'RenderPlanCoreError');
        assert.equal(err.code, RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED);
        return true;
      },
      `synthetic non-ABI-5 version ${abi} rejected`,
    );
  }
  assert.throws(
    () => makeRig({
      deps: { unifiedCore: { exports: { ...V5_CORE.exports, air_core_abi_version: () => 4 }, memory: V5_CORE.memory } },
    }),
    (err) => {
      assert.equal(err.name, 'RenderPlanCoreError');
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.CORE_ABI_VERSION_UNSUPPORTED);
      return true;
    },
  );
});

test('M259 runtime: backdrop blur kernel plan draw view excludes composite markers', () => {
  const rules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', 'backdrop-filter': 'blur(3px)' },
  }];
  const kernelRig = makeRig({ rules, deps: { renderPlanCore: V5_BINDING } });
  const res = renderRig(kernelRig);
  assert.equal(res.rendered, true);
  assert.deepEqual(drawRoles(kernelRig.drawn[0].input), ['background:1']);
  assert.equal(kernelRig.drawn[0].packed.instanceCount, 1);
  assert.equal(kernelRig.drawn[0].input.clipTable, null);
  kernelRig.runtime.stop();
});

test('M259 runtime: kernel-only path fails closed without a core and on synthetic unsupported features, and host-samples animations', () => {
  // No core adapter configured.
  const noCore = makeRig({});
  const noCoreRes = renderRig(noCore);
  assert.equal(noCoreRes.rendered, false);
  assert.equal(noCoreRes.code, RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE);
  assert.match(noCoreRes.error, /render-plan core adapter/);
  assert.equal(noCore.runtime.getStats().failedFrames, 1);
  assert.equal(noCore.runtime.getStats().errorCount, 1);
  noCore.runtime.stop();

  // Kernel UNSUPPORTED_FEATURE (status 3 with feature 17) fails closed by
  // default (no silent JS fallback) and prescribes the previous-frame guard.
  const failRig = makeRig({ deps: { renderPlanCore: forcedFeatureBinding(17) } });
  const failRes = renderRig(failRig);
  assert.equal(failRes.rendered, false);
  assert.equal(failRes.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.match(failRes.error, /unsupported feature 17/);
  assert.equal(failRig.drawn.length, 0, 'no renderer draw on failed frame');
  assert.equal(failRig.runtime.getStats().failedFrames, 1);
  assert.match(failRig.runtime.getStats().lastError, /unsupported feature 17/);
  assert.equal(failRig.runtime.getStats().kernelFallbacks, 0);
  failRig.runtime.stop();

  const core = V5_BINDING;

  // M363 S2h-4: active animation sampling on an animated element is host-sampled
  // on the kernel-only path instead of failing the legacy pre-scan. The keyframes lookup
  // resolves nothing here, so the sampled row is static while the plan still
  // carries the JS-equivalent animation meta.
  const animatedRules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', animation: 'spin 1s linear infinite' },
  }];
  const animRig = makeRig({
    rules: animatedRules,
    deps: { renderPlanCore: core, keyframesOf: () => null },
  });
  const animRes = renderRig(animRig);
  assert.equal(animRes.rendered, true, `host-sampled animation frame renders: ${animRes.error}`);
  assert.equal(animRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(animRig.runtime.getStats().kernelFallbacks, 0);
  assert.equal(animRig.runtime.getStats().failedFrames, 0);
  assert.equal(animRig.drawn.length, 1);
  animRig.runtime.stop();

  // M363 S2h-4: a clocked transition registry enables the transition channel in
  // kernel-only path and the host sampler owns the transition state — the caller's
  // registry object is only stepped by the retired JS plan walker.
  let kernelRegistryAdvanceCalls = 0;
  const animRegistryRig = makeRig({
    rules: animatedRules,
    deps: {
      renderPlanCore: core,
      transitionRegistry: {
        advance: () => {
          kernelRegistryAdvanceCalls += 1;
          return null;
        },
      },
    },
  });
  const animRegistryRes = renderRig(animRegistryRig);
  assert.equal(animRegistryRes.rendered, true, `host-sampled transition frame renders: ${animRegistryRes.error}`);
  assert.equal(animRegistryRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(kernelRegistryAdvanceCalls, 0, 'kernel-only path never steps the caller-owned JS transition registry');
  animRegistryRig.runtime.stop();

  // A static page (no word 116 animation side rows) stays permitted even when
  // the runtime exposes a keyframes lookup + clock.
  const staticRig = makeRig({ deps: { renderPlanCore: core, keyframesOf: () => null } });
  const staticRes = renderRig(staticRig);
  assert.equal(staticRes.rendered, true);
  staticRig.runtime.stop();
});

test('M413 runtime: removed deps.renderPlanFallback cannot rescue a typed kernel error (fail-closed)', () => {
  const rig = makeRig({
    fallback: 'js',
    deps: { renderPlanCore: forcedFeatureBinding(17) },
  });
  assert.equal('renderPlanFallback' in rig.runtime, false, 'runtime exposes no renderPlanFallback');
  const res = renderRig(rig);
  assert.equal(res.rendered, false, 'typed kernel error fails closed; stale fallback dep is ignored');
  assert.equal(res.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.match(String(res.error), /unsupported feature 17/);
  const stats = rig.runtime.getStats();
  assert.equal(stats.kernelFallbacks, 0, 'no JS fallback counted');
  assert.equal(stats.kernelPlanBuilds, 0);
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderPlan.kernelFailClosed, 1);
  assert.equal('fallback' in stats.renderPlan, false, 'renderPlan aggregate has no fallback field');
  rig.runtime.stop();
});

test('M259 runtime: kernel-only late wiring via setRenderPlanKernel (adapter / raw core binding / legacy handle rejected)', () => {
  const core = { exports: V5_CORE.exports, memory: V5_CORE.memory };
  const rig = makeRig({});
  assert.equal(rig.runtime.renderPlanCore, null);
  // Legacy bridge-based kernel handle is rejected on the kernel-only path.
  expectKernelError(
    () => rig.runtime.setRenderPlanKernel({ build: () => ({}), invoke: () => ({}) }),
    RUNTIME_KERNEL_ERROR_CODES.INVALID_SOURCE,
  );
  // Raw core binding is wrapped into a core adapter.
  const installed = rig.runtime.setRenderPlanKernel(core);
  assert.equal(isRenderPlanCoreAdapter(installed), true);
  assert.equal(rig.runtime.renderPlanCore, installed);
  const res = renderRig(rig);
  assert.equal(res.rendered, true);
  assert.equal(rig.runtime.getStats().kernelPlanBuilds, 1);
  // Adapter replacement + clear.
  const replacement = createRenderPlanCoreAdapter(core);
  assert.equal(rig.runtime.setRenderPlanKernel(replacement), replacement);
  assert.equal(rig.runtime.renderPlanCore, replacement);
  assert.equal(rig.runtime.setRenderPlanKernel(null), null);
  assert.equal(rig.runtime.renderPlanCore, null);
  // Disposed adapter rejected.
  replacement.dispose();
  expectKernelError(
    () => rig.runtime.setRenderPlanKernel(replacement),
    RUNTIME_KERNEL_ERROR_CODES.DISPOSED,
  );
  rig.runtime.stop();
});

function expectKernelError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.equal(err.name, 'RenderPlanKernelError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

test('M259/M437 concrete render-plan core module exports the adapter API; kernel-only runtime accepts deps.renderPlanKernel = adapter', () => {
  assert.equal(typeof renderPlanCoreModule.createRenderPlanCoreAdapter, 'function');
  assert.equal(typeof renderPlanCoreModule.resolveRuntimeRenderPlanCore, 'function');
  assert.equal(typeof renderPlanCoreModule.normalizeStyleRowForKernel, 'function');
  assert.equal(renderPlanCoreModule.RenderPlanCoreError, RenderPlanCoreError);
  // Legacy standalone kernel module API is gone from the concrete modules.
  for (const mod of [renderPlanCoreModule, runtimeModule]) {
    assert.equal('resolveRenderPlanKernel' in mod, false);
    assert.equal('createRenderPlanKernel' in mod, false);
    assert.equal('resolveRuntimeRenderPlanKernel' in mod, false);
  }

  const adapter = createRenderPlanCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
  assert.equal(renderPlanCoreModule.resolveRuntimeRenderPlanCore({ renderPlanCore: adapter }), adapter);
  assert.equal(renderPlanCoreModule.resolveRuntimeRenderPlanCore({ renderPlanKernel: adapter }), adapter);

  // Kernel-only runtime accepts deps.renderPlanKernel = adapter handle.
  const rig = makeRig({ deps: { renderPlanKernel: adapter } });
  assert.equal(rig.runtime.renderPlanCore, adapter);
  const res = renderRig(rig);
  assert.equal(res.rendered, true);
  rig.runtime.stop();
  adapter.dispose();
  assert.throws(
    () => renderPlanCoreModule.resolveRuntimeRenderPlanCore({ renderPlanCore: adapter }),
    (err) => {
      assert.equal(err.name, 'RenderPlanCoreError');
      assert.equal(err.code, RENDER_PLAN_CORE_ERROR.DISPOSED);
      return true;
    },
  );
});

test('M259 runtime: kernel-only path works directly with the real style-kernel resolver facade (unconditional pseudo/background providers are not pseudo usage)', () => {
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1, nodeId: nextId++, tagName: tag.toUpperCase(), parentNode: null, childNodes: [],
    textContent: '', className: cls || '', attributes: {}, style: {}, flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = createKernelTestHarness([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', border: '2px solid rgb(255, 0, 0)' } }]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [card, { x: 10, y: 20, width: 100, height: 40 }]]);
  let drawCount = 0;
  const runtime = createAirRuntime({
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: { drawPlan(input, packed) { drawCount += 1; return { drawCalls: 1, instanceCount: packed.instanceCount }; } },
    viewport: VP,
    now: () => 1000,
    renderPlanCore: V5_BINDING,
  });
  runtime.init({ root });
  const res = runtime.renderFrame(1000);
  assert.equal(res.rendered, true, `kernel-only real resolver frame: ${res.error}`);
  assert.equal(res.instanceCount, 1, 'combined background+border box item');
  assert.equal(drawCount, 1);
  assert.equal(runtime.getStats().kernelPlanBuilds, 1);
  runtime.stop();
});

test('M259 P2: legacy render-plan mode option keys are never read and no mode getter exists', () => {
  const baseDeps = () => ({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map() }) },
    viewport: VP,
    now: () => 0,
  });
  // A throwing getter on the legacy option key is never consulted: the runtime
  // ignores extra option keys entirely and runs the kernel-only path.
  const deps = baseDeps();
  Object.defineProperty(deps, 'renderPlanMode', {
    enumerable: true,
    get() { throw new Error('renderPlanMode boom'); },
  });
  const runtime = createAirRuntime(deps);
  assert.equal('renderPlanMode' in runtime, false, 'runtime exposes no renderPlanMode getter');
  assert.equal(runtime.getStats().renderPlan.mode, 'kernel');
  runtime.stop();

  // The removed renderPlanFallback dep is never read either.
  const ignored = baseDeps();
  Object.defineProperty(ignored, 'renderPlanFallback', {
    enumerable: true,
    get() { throw new Error('renderPlanFallback boom'); },
  });
  const ignoredRuntime = createAirRuntime(ignored);
  assert.equal(ignoredRuntime.getStats().renderPlan.mode, 'kernel');
  assert.equal('renderPlanFallback' in ignoredRuntime, false);
  ignoredRuntime.stop();
});

test('M259 P2: typed corrupt-core INVALID_OUTPUT_POINTER fails closed (no renderPlanFallback rescue)', () => {
  const corruptCore = {
    exports: { ...V5_CORE.exports, air_render_item_count: () => 0x100000 },
    memory: V5_CORE.memory,
  };
  const strict = makeRig({ deps: { renderPlanCore: corruptCore } });
  const strictRes = renderRig(strict);
  assert.equal(strictRes.rendered, false);
  assert.equal(strictRes.code, RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER);
  assert.equal(strict.runtime.getStats().failedFrames, 1);
  strict.runtime.stop();

  const staleFallback = makeRig({ fallback: 'js', deps: { renderPlanCore: corruptCore } });
  assert.equal('renderPlanFallback' in staleFallback.runtime, false);
  const staleRes = renderRig(staleFallback);
  assert.equal(staleRes.rendered, false, 'typed adapter error fails closed even with a stale fallback dep');
  assert.equal(staleRes.code, RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER);
  assert.equal(staleFallback.runtime.getStats().kernelFallbacks, 0);
  assert.equal(staleFallback.runtime.getStats().renderPlan.kernelFailClosed, 1);
  staleFallback.runtime.stop();
});

test('M315 runtime: kernel-only path stages pseudo elements (before/after) from the real style-kernel resolver facade', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(40, 50, 60)', width: '100px', height: '40px' } },
    {
      selector: '.card::before',
      declarations: {
        content: '"x"',
        'background-color': 'rgb(255, 0, 0)',
        'border-radius': '6px',
        opacity: '0.5',
      },
    },
    {
      selector: '.card::after',
      declarations: {
        content: '"L"',
        'background-color': 'rgb(0, 0, 255)',
        color: 'rgb(0, 255, 0)',
        border: '1px solid rgb(255, 255, 0)',
        'font-size': '12px',
      },
    },
  ];
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1, nodeId: nextId++, tagName: tag.toUpperCase(), parentNode: null, childNodes: [],
    textContent: '', className: cls || '', attributes: {}, style: {}, flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = createKernelTestHarness(rules);
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [card, { x: 10, y: 20, width: 100, height: 40 }]]);
  const state = { rig: null };
  const pseudoProvider = (node, ctx) => {
    if (!node || node.nodeType !== 3 || node.pseudo !== '::after') return null;
    const q = ctx.rect;
    return {
      runs: [{
        text: node.textContent,
        rect: [q.x, q.y, q.w, q.h],
        glyphs: [
          { rect: [q.x + 2, q.y + 2, 28, 16], uvs: [0, 0, 0.5, 1], textureRef: 4 },
          { rect: [q.x + 31, q.y + 2, 28, 16], uvs: [0.5, 0, 1, 1], textureRef: 4 },
        ],
      }],
    };
  };
  const pseudoElements = (node) => {
    const rig = state.rig;
    if (!rig || node !== rig.card) return null;
    const recBefore = rig.resolver.resolvePseudo(node, '::before', { viewport: VP });
    const recAfter = rig.resolver.resolvePseudo(node, '::after', { viewport: VP });
    if (!recBefore || !recAfter) return null;
    return [
      { originNode: node, pseudo: '::before', style: recBefore, layoutBox: { x: 12, y: 22, width: 30, height: 20 }, content: '"x"', order: 0 },
      { originNode: node, pseudo: '::after', style: recAfter, layoutBox: { x: 40, y: 40, width: 60, height: 20 }, content: '"L"', order: 1 },
    ];
  };
  const drawn = [];
  const runtime = createAirRuntime({
    styleResolver: {
      styleOf: (node) => resolver.getStyleRecordV2(node, null),
      resolveTree: (rootNode, ctx) => resolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport }),
      resolveDirty: (nodes, ctx) => resolver.resolveDirty(nodes, { viewport: ctx && ctx.viewport }),
      getStyleRecordV2: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input, packed) {
        drawn.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount };
      },
    },
    viewport: VP,
    now: () => 1000,
    renderPlanCore: V5_BINDING,
    pseudoElements,
    textRunsProvider: pseudoProvider,
  });
  state.rig = { card, resolver };
  runtime.init({ root });
  const kRes = runtime.renderFrame(1000);
  assert.equal(kRes.rendered, true, `kernel pseudo frame: ${kRes.error}`);
  assert.equal(runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(runtime.getStats().kernelFallbacks, 0);
  assert.equal(kRes.drawnBoxes, 5, 'pseudo boxes painted');
  assert.equal(kRes.drawnTextRuns, 1, 'pseudo text run mirrored');
  assert.equal(kRes.drawnGlyphs, 2, 'pseudo glyphs painted');
  assert.deepEqual(
    drawRoles(drawn[0].input),
    ['background:1', 'background:1', 'background:1', 'pseudo-content:1', 'background:1', 'glyph:5', 'glyph:5'],
    'pseudo frame draw view roles/kinds',
  );
  runtime.stop();
});
