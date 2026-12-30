// M259/M387 runtime renderPlanMode tests (deps.renderPlanMode 'kernel' default
// since M387, explicit 'js' legacy oracle; M413 removed the migration-only
// renderPlanFallback escape hatch).
//
// Covers: default kernel mode without a core failing closed; explicit js mode unchanged; kernel mode via dist-v3/dist-v2 raw core
// bindings with frame parity vs the JS oracle (draw input/packed/diagnostics);
// render-only plan cache reuse; backdrop composite draw view; fail-closed
// errors (no core, unsupported feature, disposed adapter)
// with diagnostics.error + previous-frame guard; M363 S2h-4 host-sampled
// animation/transition scenes in kernel mode (animated rows no longer hit the
// legacy STAGING_UNSUPPORTED_ANIMATION gate; the host sampler owns sampling
// and the caller transition registry is not stepped); M413 fail-closed
// semantics (a stale renderPlanFallback dep is ignored and cannot rescue);
// late setRenderPlanKernel wiring in kernel mode;
// resolveRuntimeRenderPlanKernel adapter pass-through; option validation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
  isRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  RENDER_PLAN_KERNEL_ERROR,
  createRenderPlanKernel,
  resolveRenderPlanKernel,
  resolveRuntimeRenderPlanKernel,
} from '../../src/air-runtime/render-plan-kernel.mjs';
import * as airRuntime from '../../src/air-runtime/index.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));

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

const V3_CORE = instantiate(V3_WASM);
const V2_CORE = instantiate(V2_WASM);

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
  const baseResolver = new StyleResolver();
  baseResolver.setRules(options.rules || BASE_RULES);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (text) boxes.set(text, { x: 12, y: 24, width: 60, height: 16 });
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.styles ? lastResult.styles.get(node) || null : null;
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

function assertFrameParity(jsRig, kernelRig, label) {
  const jsDraw = jsRig.drawn[jsRig.drawn.length - 1];
  const kDraw = kernelRig.drawn[kernelRig.drawn.length - 1];
  assert.ok(jsDraw && kDraw, `${label}: both rigs drew`);
  assert.equal(kDraw.packed.instanceCount, jsDraw.packed.instanceCount, `${label}: packed instance count`);
  assert.equal(kDraw.input.instanceCount, jsDraw.input.instanceCount, `${label}: draw input instance count`);
  assert.deepEqual(drawRoles(kDraw.input), drawRoles(jsDraw.input), `${label}: draw view roles/kinds`);
  assert.equal(kDraw.packed.buffer.length, jsDraw.packed.buffer.length, `${label}: buffer length`);
  for (let i = 0; i < kDraw.packed.buffer.length; i += 1) {
    assert.ok(Math.abs(kDraw.packed.buffer[i] - jsDraw.packed.buffer[i]) <= 1e-6, `${label}: instance float ${i} ${kDraw.packed.buffer[i]} != ${jsDraw.packed.buffer[i]}`);
  }
}

function renderRig(rig, ts = 1000) {
  return rig.runtime.renderFrame(ts);
}

test('M387 runtime: default renderPlanMode is kernel (no core fails closed), explicit js stays the oracle', () => {
  // Unset / null renderPlanMode default to kernel; no core adapter resolves.
  const defaultRig = makeRig({});
  assert.equal(defaultRig.runtime.renderPlanMode, 'kernel');
  assert.equal('renderPlanFallback' in defaultRig.runtime, false, 'renderPlanFallback option/getter removed');
  assert.equal(defaultRig.runtime.renderPlanCore, null);
  const defaultRes = renderRig(defaultRig);
  assert.equal(defaultRes.rendered, false);
  assert.equal(defaultRes.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
  assert.match(String(defaultRes.error), /render-plan core adapter/);
  assert.equal(defaultRig.runtime.getStats().kernelPlanBuilds, 0);
  assert.equal(defaultRig.runtime.getStats().kernelFallbacks, 0);
  assert.equal(defaultRig.runtime.getStats().failedFrames, 1);
  assert.equal(defaultRig.drawn.length, 0, 'no renderer draw on failed frame');
  defaultRig.runtime.stop();

  const nullRig = makeRig({ mode: null });
  assert.equal(nullRig.runtime.renderPlanMode, 'kernel');
  assert.equal('renderPlanFallback' in nullRig.runtime, false);
  nullRig.runtime.stop();

  // Explicit 'js' keeps the pure-JS oracle path byte-identical.
  const jsRig = makeRig({ mode: 'js' });
  assert.equal(jsRig.runtime.renderPlanMode, 'js');
  assert.equal('renderPlanFallback' in jsRig.runtime, false);
  assert.equal(jsRig.runtime.renderPlanCore, null);
  const res = renderRig(jsRig);
  assert.equal(res.rendered, true);
  assert.equal(jsRig.runtime.getStats().kernelPlanBuilds, 0);
  assert.equal(jsRig.runtime.getStats().planBuilds, 1);
  assert.equal(jsRig.drawn.length, 1);
  jsRig.runtime.stop();
});

test('M259 runtime: renderPlanMode option validation', () => {
  const make = (extra) => createAirRuntime({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map() }) },
    viewport: VP,
    now: () => 0,
    ...extra,
  });
  for (const value of ['bogus', 1]) {
    assert.throws(() => make({ renderPlanMode: value }), (err) => {
      assert.equal(err.name, 'RenderPlanKernelError');
      assert.equal(err.code, RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS);
      assert.equal(err.key, 'renderPlanMode');
      return true;
    }, `renderPlanMode=${String(value)} fails closed`);
  }
  // The removed renderPlanFallback option is no longer validated or exposed.
  const stale = make({ renderPlanFallback: 'js' });
  assert.equal('renderPlanFallback' in stale, false, 'runtime exposes no renderPlanFallback');
  assert.equal(stale.renderPlanMode, 'kernel');
  stale.stop();
});

test('M259 runtime: kernel mode (Core ABI 3 dist-v3 raw binding) frame parity vs JS oracle + cache reuse + text', () => {
  const jsRig = makeRig({ mode: 'js', text: true });
  const jsRes = renderRig(jsRig);
  const kernelRig = makeRig({ mode: 'kernel', text: true, deps: { renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } } });
  assert.equal(kernelRig.runtime.renderPlanMode, 'kernel');
  assert.equal(isRenderPlanCoreAdapter(kernelRig.runtime.renderPlanCore), true);
  assert.equal(kernelRig.runtime.renderPlanCore, kernelRig.runtime.renderPlanKernel);
  const kRes = renderRig(kernelRig);
  assert.equal(kRes.rendered, true);
  assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(kernelRig.runtime.getStats().planBuilds, 1);
  assert.equal(kRes.drawnBoxes, jsRes.drawnBoxes, 'drawnBoxes parity');
  assert.equal(kRes.drawnTextRuns, jsRes.drawnTextRuns, 'drawnTextRuns parity');
  assert.equal(kRes.drawnGlyphs, jsRes.drawnGlyphs, 'drawnGlyphs parity');
  assertFrameParity(jsRig, kernelRig, 'kernel v3 vs js');
  assert.equal(kRes.drawnGlyphs, 2, 'glyph items counted');
  assert.equal(kRes.drawnTextRuns, 1, 'text run mirror synthesized');
  assert.equal(kRes.drawnBoxes, jsRes.drawnBoxes);

  // Clean render-only frame reuses the cached kernel plan (no rebuild).
  kernelRig.runtime.markRenderOnlyDirty('m259-test');
  const reuse = renderRig(kernelRig, 1016);
  assert.equal(reuse.rendered, true);
  assert.equal(reuse.renderOnly, true);
  assert.equal(kernelRig.runtime.getStats().planReuses, 1);
  assert.equal(kernelRig.runtime.getStats().planBuilds, 1);
  assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
  assertFrameParity(jsRig, kernelRig, 'kernel reuse frame');

  // Disposing the runtime-held adapter fails the next rebuild closed (a clean
  // render-only frame may still reuse the already-built cached plan).
  assert.equal(kernelRig.runtime.disposeRenderPlanKernel(), true);
  assert.equal(kernelRig.runtime.renderPlanCore, null);
  kernelRig.runtime.handleDirty({ node: kernelRig.card });
  const failed = renderRig(kernelRig, 1032);
  assert.equal(failed.rendered, false);
  assert.equal(failed.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
  assert.match(failed.error, /render-plan core adapter/);
  assert.equal(kernelRig.runtime.getStats().failedFrames, 1);

  // Rewire a new adapter, render, then dispose the adapter externally: the
  // next rebuild fails with the adapter DISPOSED code.
  const external = createRenderPlanCoreAdapter({ exports: V3_CORE.exports, memory: V3_CORE.memory });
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
  jsRig.runtime.stop();
});

test('M259 runtime: kernel mode Core ABI 2 dist-v2 binding (rev1 -> rev0 downgrade) frame parity', () => {
  const jsRig = makeRig({ mode: 'js' });
  renderRig(jsRig);
  const kernelRig = makeRig({ mode: 'kernel', deps: { unifiedCore: { exports: V2_CORE.exports, memory: V2_CORE.memory } } });
  const res = renderRig(kernelRig);
  assert.equal(res.rendered, true);
  assert.equal(kernelRig.runtime.renderPlanCore.coreAbiVersion, 2);
  assertFrameParity(jsRig, kernelRig, 'kernel v2 vs js');
  kernelRig.runtime.stop();
  jsRig.runtime.stop();
});

test('M259 runtime: backdrop blur kernel plan draw view excludes composite markers (parity with JS draw view)', () => {
  const rules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', 'backdrop-filter': 'blur(3px)' },
  }];
  const jsRig = makeRig({ mode: 'js', rules });
  renderRig(jsRig);
  const kernelRig = makeRig({ rules, mode: 'kernel', deps: { renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } } });
  const res = renderRig(kernelRig);
  assert.equal(res.rendered, true);
  assert.deepEqual(drawRoles(jsRig.drawn[0].input), ['background:1']);
  assert.deepEqual(drawRoles(kernelRig.drawn[0].input), ['background:1']);
  assert.equal(kernelRig.drawn[0].packed.instanceCount, jsRig.drawn[0].packed.instanceCount);
  assert.equal(kernelRig.drawn[0].input.clipTable, null);
  assertFrameParity(jsRig, kernelRig, 'backdrop draw view');
  kernelRig.runtime.stop();
  jsRig.runtime.stop();
});

test('M259 runtime: kernel mode fails closed without a core, on unsupported features, and on active animation sampling', () => {
  // No core adapter configured.
  const noCore = makeRig({ mode: 'kernel' });
  const noCoreRes = renderRig(noCore);
  assert.equal(noCoreRes.rendered, false);
  assert.equal(noCoreRes.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
  assert.match(noCoreRes.error, /render-plan core adapter/);
  assert.equal(noCore.runtime.getStats().failedFrames, 1);
  assert.equal(noCore.runtime.getStats().errorCount, 1);
  noCore.runtime.stop();

  // Unsupported feature (filter drop-shadow -> kernel feature 17) fails closed
  // by default (no silent JS fallback) and prescribes the previous-frame guard.
  const unsupportedRules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'drop-shadow(1px 2px 3px rgb(10, 20, 30))' },
  }];
  const core = { exports: V3_CORE.exports, memory: V3_CORE.memory };
  const failRig = makeRig({ rules: unsupportedRules, mode: 'kernel', deps: { renderPlanCore: core } });
  const failRes = renderRig(failRig);
  assert.equal(failRes.rendered, false);
  assert.equal(failRes.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
  assert.match(failRes.error, /unsupported feature 17/);
  assert.equal(failRig.drawn.length, 0, 'no renderer draw on failed frame');
  assert.equal(failRig.runtime.getStats().failedFrames, 1);
  assert.match(failRig.runtime.getStats().lastError, /unsupported feature 17/);
  assert.equal(failRig.runtime.getStats().kernelFallbacks, 0);
  failRig.runtime.stop();

  // M363 S2h-4: active animation sampling on an animated element is host-sampled
  // in kernel mode instead of failing the legacy pre-scan. The keyframes lookup
  // resolves nothing here, so the sampled row is static while the plan still
  // carries the JS-equivalent animation meta.
  const animatedRules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', animation: 'spin 1s linear infinite' },
  }];
  const animRig = makeRig({
    rules: animatedRules,
    mode: 'kernel',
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
  // kernel mode and the host sampler owns the transition state — the caller's
  // registry object is only stepped by the JS plan walker.
  let kernelRegistryAdvanceCalls = 0;
  const animRegistryRig = makeRig({
    rules: animatedRules,
    mode: 'kernel',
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
  assert.equal(kernelRegistryAdvanceCalls, 0, 'kernel mode never steps the caller-owned JS transition registry');
  animRegistryRig.runtime.stop();

  // A static page (no word 116 animation side rows) stays permitted even when
  // the runtime exposes a keyframes lookup + clock.
  const staticRig = makeRig({ mode: 'kernel', deps: { renderPlanCore: core, keyframesOf: () => null } });
  const staticRes = renderRig(staticRig);
  assert.equal(staticRes.rendered, true);
  staticRig.runtime.stop();
});

test('M413 runtime: removed deps.renderPlanFallback cannot rescue a typed kernel error (fail-closed)', () => {
  const rules = [{
    selector: '.card',
    declarations: { 'background-color': 'rgb(9, 9, 9)', filter: 'drop-shadow(1px 2px 3px rgb(10, 20, 30))' },
  }];
  const rig = makeRig({
    rules,
    mode: 'kernel',
    fallback: 'js',
    deps: { renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } },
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

test('M259 runtime: kernel mode late wiring via setRenderPlanKernel (adapter / raw core binding / legacy handle rejected)', () => {
  const core = { exports: V3_CORE.exports, memory: V3_CORE.memory };
  const rig = makeRig({ mode: 'kernel' });
  assert.equal(rig.runtime.renderPlanCore, null);
  // Legacy bridge-based kernel handle is rejected in kernel mode.
  const split = instantiate(V3_WASM);
  expectKernelError(
    () => rig.runtime.setRenderPlanKernel({ build: () => ({}), invoke: () => ({}) }),
    RENDER_PLAN_KERNEL_ERROR.INVALID_SOURCE,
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
    RENDER_PLAN_KERNEL_ERROR.DISPOSED,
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

test('M259 kernel module accepts the core adapter handle and index re-exports the adapter API', () => {
  assert.equal(typeof airRuntime.createRenderPlanCoreAdapter, 'function');
  assert.equal(typeof airRuntime.resolveRuntimeRenderPlanCore, 'function');
  assert.equal(typeof airRuntime.normalizeStyleRowForKernel, 'function');
  assert.equal(airRuntime.RenderPlanCoreError, RenderPlanCoreError);

  const adapter = createRenderPlanCoreAdapter({ exports: V3_CORE.exports, memory: V3_CORE.memory });
  assert.equal(resolveRenderPlanKernel(adapter), adapter);
  assert.equal(resolveRuntimeRenderPlanKernel({ renderPlanCore: adapter }), adapter);
  assert.equal(resolveRuntimeRenderPlanKernel({ renderPlanKernel: adapter }), adapter);
  const kernel = createRenderPlanKernel(adapter);
  assert.equal(kernel, adapter);
  assert.equal(kernel.mode, 'core');
  // Existing render-plan-kernel bridge handles still resolve unchanged.
  const legacy = createRenderPlanKernel({ exports: V3_CORE.exports, memory: V3_CORE.memory });
  assert.equal(legacy.mode, 'unified-core');
  legacy.dispose();

  // Kernel-mode runtime accepts deps.renderPlanKernel = adapter handle.
  const rig = makeRig({ mode: 'kernel', deps: { renderPlanKernel: adapter } });
  assert.equal(rig.runtime.renderPlanCore, adapter);
  const res = renderRig(rig);
  assert.equal(res.rendered, true);
  rig.runtime.stop();
  adapter.dispose();
  expectKernelError(
    () => resolveRenderPlanKernel(adapter),
    RENDER_PLAN_KERNEL_ERROR.DISPOSED,
  );
});

test('M259 runtime: kernel mode works directly with the real StyleResolver (unconditional pseudo/background providers are not pseudo usage)', () => {
  const b = readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(b), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  let nextId = 1;
  const el = (tag, cls) => ({
    nodeType: 1, nodeId: nextId++, tagName: tag.toUpperCase(), parentNode: null, childNodes: [],
    textContent: '', className: cls || '', attributes: {}, style: {}, flags: 0,
  });
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', border: '2px solid rgb(255, 0, 0)' } }]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [card, { x: 10, y: 20, width: 100, height: 40 }]]);
  let drawCount = 0;
  const runtime = createAirRuntime({
    styleResolver: resolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: { drawPlan(input, packed) { drawCount += 1; return { drawCalls: 1, instanceCount: packed.instanceCount }; } },
    viewport: VP,
    now: () => 1000,
    renderPlanMode: 'kernel',
    renderPlanCore: { exports: exportsObj, memory: instance.exports.memory },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(1000);
  assert.equal(res.rendered, true, `kernel mode real resolver frame: ${res.error}`);
  assert.equal(res.instanceCount, 1, 'combined background+border box item');
  assert.equal(drawCount, 1);
  assert.equal(runtime.getStats().kernelPlanBuilds, 1);
  runtime.stop();
});

test('M259 P2: throwing deps.renderPlanMode getter fails closed with INVALID_OPTIONS', () => {
  const baseDeps = () => ({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map() }) },
    viewport: VP,
    now: () => 0,
  });
  const deps = baseDeps();
  Object.defineProperty(deps, 'renderPlanMode', {
    enumerable: true,
    get() { throw new Error('renderPlanMode boom'); },
  });
  assert.throws(() => createAirRuntime(deps), (err) => {
    assert.equal(err.name, 'RenderPlanKernelError');
    assert.equal(err.code, RENDER_PLAN_KERNEL_ERROR.INVALID_OPTIONS);
    assert.equal(err.key, 'renderPlanMode');
    assert.ok(err.cause instanceof Error && /renderPlanMode boom/.test(err.cause.message));
    return true;
  }, 'renderPlanMode throwing getter fails closed');

  // The removed renderPlanFallback dep is never read.
  const ignored = baseDeps();
  Object.defineProperty(ignored, 'renderPlanFallback', {
    enumerable: true,
    get() { throw new Error('renderPlanFallback boom'); },
  });
  const runtime = createAirRuntime(ignored);
  assert.equal(runtime.renderPlanMode, 'kernel');
  assert.equal('renderPlanFallback' in runtime, false);
  runtime.stop();
});

test('M259 P2: typed corrupt-core INVALID_OUTPUT_POINTER fails closed (no renderPlanFallback rescue)', () => {
  const corruptCore = {
    exports: { ...V3_CORE.exports, air_render_item_count: () => 0x100000 },
    memory: V3_CORE.memory,
  };
  const strict = makeRig({ mode: 'kernel', deps: { renderPlanCore: corruptCore } });
  const strictRes = renderRig(strict);
  assert.equal(strictRes.rendered, false);
  assert.equal(strictRes.code, RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER);
  assert.equal(strict.runtime.getStats().failedFrames, 1);
  strict.runtime.stop();

  const staleFallback = makeRig({ mode: 'kernel', fallback: 'js', deps: { renderPlanCore: corruptCore } });
  assert.equal('renderPlanFallback' in staleFallback.runtime, false);
  const staleRes = renderRig(staleFallback);
  assert.equal(staleRes.rendered, false, 'typed adapter error fails closed even with a stale fallback dep');
  assert.equal(staleRes.code, RENDER_PLAN_CORE_ERROR.INVALID_OUTPUT_POINTER);
  assert.equal(staleFallback.runtime.getStats().kernelFallbacks, 0);
  assert.equal(staleFallback.runtime.getStats().renderPlan.kernelFailClosed, 1);
  staleFallback.runtime.stop();
});

test('M315 runtime: kernel mode stages pseudo elements (before/after) with frame parity vs JS oracle', () => {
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
  const deps = { pseudoElements, textRunsProvider: pseudoProvider };
  const jsRig = makeRig({ mode: 'js', rules, deps });
  state.rig = jsRig;
  const jsRes = renderRig(jsRig);
  assert.equal(jsRes.rendered, true, `js pseudo frame: ${jsRes.error}`);
  assert.equal(jsRes.drawnGlyphs, 2, 'js pseudo glyphs painted');
  assert.equal(jsRes.drawnTextRuns, 1, 'js pseudo text run mirrored');
  assert.ok(jsRes.drawnBoxes >= 3, `js pseudo boxes painted: ${jsRes.drawnBoxes}`);

  const kernelRig = makeRig({
    rules,
    mode: 'kernel',
    deps: { ...deps, renderPlanCore: { exports: V3_CORE.exports, memory: V3_CORE.memory } },
  });
  state.rig = kernelRig;
  const kRes = renderRig(kernelRig);
  assert.equal(kRes.rendered, true, `kernel pseudo frame: ${kRes.error}`);
  assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
  assert.equal(kernelRig.runtime.getStats().kernelFallbacks, 0);
  assert.equal(kRes.drawnBoxes, jsRes.drawnBoxes, 'drawnBoxes parity');
  assert.equal(kRes.drawnTextRuns, jsRes.drawnTextRuns, 'drawnTextRuns parity');
  assert.equal(kRes.drawnGlyphs, jsRes.drawnGlyphs, 'drawnGlyphs parity');
  assertFrameParity(jsRig, kernelRig, 'kernel pseudo frame vs js');
  kernelRig.runtime.stop();
  jsRig.runtime.stop();
});
