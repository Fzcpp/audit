/**
 * M225 production routing tests: `buildRenderPlan` / `createTransitionRegistry`
 * in `src/air-runtime/render-plan.mjs` sample animations and transitions
 * through the unified core (`anim-kernel-adapter.mjs`, `air_anim_*`,
 * CAP_ANIM 0x400) instead of the JS oracle. The JS `sampleAnimatedStyle` /
 * `createTransitionRegistryOracle` exports are parity references only.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  isAnimKernelAdapterError,
  packUst1SideTables,
  probeAnimV2Support,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  buildRenderPlan,
  createTransitionRegistry,
  createTransitionRegistryOracle,
  getAnimKernelAdapter,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseKeyframes } from '../../src/air-style/values.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url),
);
const VP = { width: 400, height: 300 };

let cachedCore = null;
function loadRealCore() {
  if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 2 });
  return cachedCore;
}
function realAdapter() {
  return createAnimKernelAdapter({ core: loadRealCore() });
}
function fakeCoreWithoutAnim() {
  const core = loadRealCore();
  const exportsObj = { memory: core.exports.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = core.exports[name];
  exportsObj.air_core_abi_version = core.exports.air_core_abi_version;
  exportsObj.air_core_capabilities = () => 0x3fe;
  return { exports: exportsObj, memory: core.exports.memory, capabilities: 0x3fe };
}

function el(tagName, opts = {}) {
  return {
    nodeId: opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: {},
    style: {},
    flags: 0,
  };
}
function doc(children) {
  const root = {
    nodeId: 1,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = root;
    root.childNodes.push(child);
  }
  return root;
}
function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function animationFixture() {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.a', declarations: { width: '100px', height: '40px', 'background-color': 'rgb(255, 0, 0)', opacity: '1', animation: 'fade 1s linear' } },
  ]);
  resolver.setKeyframes(parseKeyframes('@keyframes fade { from { opacity: 0; } to { opacity: 1; } }'));
  const node = el('div', { nodeId: 2, className: 'a' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [node, { x: 0, y: 0, width: 100, height: 40 }]]);
  const res = resolver.resolveTree(root, { viewport: VP });
  const planArgs = (extra = {}) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animationTimeMs: 500,
    styleRecordV2SideTables: res.sideTablesV2,
    viewport: VP,
    ...extra,
  });
  return { resolver, node, root, planArgs };
}

function transitionFixture() {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.t', declarations: { width: '100px', height: '40px', 'background-color': 'rgb(0, 0, 0)', transition: 'background-color 400ms linear 0s' } },
    { selector: '.t2', declarations: { 'background-color': 'rgb(200, 100, 50)' } },
  ]);
  const node = el('div', { nodeId: 3, className: 't' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [node, { x: 0, y: 0, width: 100, height: 40 }]]);
  let res = resolver.resolveTree(root, { viewport: VP });
  const planArgs = (timeMs, registry, extra = {}) => ({
    root,
    styleOf: (n) => res.styles.get(n) || null,
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
    ...extra,
  });
  const reResolve = () => {
    res = resolver.resolveTree(root, { viewport: VP });
  };
  const bgOf = (plan) => plan.items.find((i) => i.nodeId === 3 && i.role === 'background');
  return { resolver, node, root, planArgs, reResolve, bgOf };
}

test('buildRenderPlan samples animations through the injected unified core adapter', () => {
  const adapter = realAdapter();
  const { planArgs } = animationFixture();
  const plan = buildRenderPlan(planArgs({ animKernel: adapter }));
  const item = plan.items.find((i) => i.nodeId === 2 && i.role === 'background');
  assert.ok(item, 'background item emitted');
  close(item.opacity, 0.5, 1e-6, 'opacity sampled at 500ms of a 1s linear fade');
  close(item.color[3], 0.5, 1e-6, 'accumulated alpha carries the sampled opacity');
  // The same plan without a core stays static (no JS fallback in production).
  const staticPlan = buildRenderPlan(planArgs());
  const staticItem = staticPlan.items.find((i) => i.nodeId === 2 && i.role === 'background');
  close(staticItem.opacity, 1, 1e-6, 'no core -> static opacity');
  // The JS oracle sampler agrees with the core-sampled value.
  const oracleSample = sampleAnimatedStyle({
    style: {
      opacity: 1,
      transform: [1, 0, 0, 1, 0, 0],
      color: [0, 0, 0, 1],
      bgColor: [1, 0, 0, 1],
      borderColor: [0, 0, 0, 1],
      borderWidths: [0, 0, 0, 0],
      borderWidth: 0,
      borderStyle: 0,
      radius: [0, 0, 0, 0],
      visibility: 0,
      fontSize: 16,
      shadowRef: [],
      textShadowRef: [],
      animations: [{ name: 'fade', duration: 1, delay: 0, timingFunction: 'linear', iterationCount: 1, direction: 'normal', fillMode: 'none', playState: 'running' }],
    },
    keyframesOf: (name) => (name === 'fade' ? [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ] : null),
    timeMs: 500,
    startMs: 0,
  });
  close(item.opacity, oracleSample.opacity, 1e-6, 'core vs JS oracle opacity');
});

test('buildRenderPlan accepts unifiedCore binding / setAnimKernelAdapter default and rejects cores without CAP_ANIM', () => {
  const core = loadRealCore();
  const adapter = createAnimKernelAdapter({ core });
  const { planArgs } = animationFixture();
  // Raw unified-core binding ({ exports, memory, capabilities }) resolves.
  const viaCore = buildRenderPlan(planArgs({ unifiedCore: core }));
  close(viaCore.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity, 0.5, 1e-6, 'unifiedCore binding');
  // Module-level default via setAnimKernelAdapter.
  try {
    assert.equal(getAnimKernelAdapter(), null);
    setAnimKernelAdapter(adapter);
    assert.equal(getAnimKernelAdapter(), adapter);
    const viaDefault = buildRenderPlan(planArgs());
    close(viaDefault.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity, 0.5, 1e-6, 'default adapter');
  } finally {
    setAnimKernelAdapter(null);
  }
  assert.equal(getAnimKernelAdapter(), null);
  // A core lacking CAP_ANIM fails closed at plan start.
  assert.throws(
    () => buildRenderPlan(planArgs({ animKernel: { core: fakeCoreWithoutAnim() } })),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.code, ANIM_KERNEL_ERROR.CAPABILITY_MISSING);
      assert.equal(isAnimKernelAdapterError(error), true);
      return true;
    },
  );
});

test('production transition registry interpolates through the core and matches the JS oracle plan', () => {
  const adapter = realAdapter();
  const core = loadRealCore();
  const coreFixture = transitionFixture();
  const registry = createTransitionRegistry();
  const args = coreFixture.planArgs;
  buildRenderPlan(args(0, registry, { animKernel: adapter }));
  assert.ok(registry.size >= 1, 'baseline entries adopted');
  coreFixture.node.className = 't t2';
  coreFixture.reResolve();
  const start = buildRenderPlan(args(100, registry, { animKernel: adapter }));
  close(coreFixture.bgOf(start).color[0], 0, 1e-6, 'start instant paints the before-change color');
  const mid = buildRenderPlan(args(200, registry, { animKernel: adapter }));
  close(coreFixture.bgOf(mid).color[0], 50 / 255, 1e-4, '25% through the 400ms linear transition');
  close(coreFixture.bgOf(mid).color[1], 25 / 255, 1e-4);
  const end = buildRenderPlan(args(600, registry, { animKernel: adapter }));
  close(coreFixture.bgOf(end).color[0], 200 / 255, 1e-4, 'settled at the target color');
  assert.equal(registry.inspect(coreFixture.node, '').tracks.length, 0, 'settled tracks are not reported as active');
  assert.equal(registry.size >= 1, true);
  registry.clear();
  assert.equal(registry.size, 0);
  // Core binding form (unifiedCore) drives the same registry through the plan.
  const coreFixture2 = transitionFixture();
  const registry2 = createTransitionRegistry({ resolveAdapter: () => adapter });
  buildRenderPlan(coreFixture2.planArgs(0, registry2, { unifiedCore: core }));
  coreFixture2.node.className = 't t2';
  coreFixture2.reResolve();
  buildRenderPlan(coreFixture2.planArgs(100, registry2, { unifiedCore: core }));
  const mid2 = buildRenderPlan(coreFixture2.planArgs(200, registry2, { unifiedCore: core }));
  close(coreFixture2.bgOf(mid2).color[0], 50 / 255, 1e-4, 'resolveAdapter + unifiedCore');
  registry2.clear();
  // JS oracle registry plan paints the same interpolated colors.
  const oracleFixture = transitionFixture();
  const oracleRegistry = createTransitionRegistryOracle();
  buildRenderPlan(oracleFixture.planArgs(0, oracleRegistry));
  oracleFixture.node.className = 't t2';
  oracleFixture.reResolve();
  buildRenderPlan(oracleFixture.planArgs(100, oracleRegistry));
  const oracleMid = buildRenderPlan(oracleFixture.planArgs(200, oracleRegistry));
  close(oracleFixture.bgOf(oracleMid).color[0], 50 / 255, 1e-4, 'oracle parity');
  close(coreFixture.bgOf(mid).color[0], oracleFixture.bgOf(oracleMid).color[0], 1e-5, 'core vs oracle mid color');
  oracleRegistry.clear();
});

test('buildRenderPlan transform-only transition interpolates through the core (P1-1 regression)', () => {
  const adapter = realAdapter();
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.tr', declarations: { width: '100px', height: '40px', 'background-color': 'rgb(255, 0, 0)', transform: 'translateX(0px)', transition: 'transform 400ms linear 0s' } },
    { selector: '.tr2', declarations: { transform: 'translateX(100px)' } },
  ]);
  const node = el('div', { nodeId: 2, className: 'tr' });
  const root = doc([node]);
  const rects = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }], [node, { x: 0, y: 0, width: 100, height: 40 }]]);
  let res = resolver.resolveTree(root, { viewport: VP });
  const registry = createTransitionRegistry();
  const args = (timeMs) => ({
    root,
    styleOf: (n) => (res.styles.get(n) || null),
    styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
    layoutOf: (n) => rects.get(n) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    viewport: VP,
    animKernel: adapter,
  });
  const matrixAt = (plan) => plan.items.find((i) => i.nodeId === 2 && i.role === 'background').matrix;
  buildRenderPlan(args(0));
  node.className = 'tr tr2';
  res = resolver.resolveTree(root, { viewport: VP });
  const start = matrixAt(buildRenderPlan(args(100)));
  close(start[4], 0, 1e-6, 'start instant keeps the before-change matrix');
  const mid = matrixAt(buildRenderPlan(args(200)));
  close(mid[0], 1, 1e-6);
  close(mid[1], 0, 1e-6);
  close(mid[2], 0, 1e-6);
  close(mid[3], 1, 1e-6);
  close(mid[4], 25, 1e-4, 'matrix@200ms tx 25 (25% of 100px over 400ms)');
  close(mid[5], 0, 1e-6);
  const end = matrixAt(buildRenderPlan(args(600)));
  close(end[4], 100, 1e-4, 'settled at translateX(100px)');
  assert.equal(registry.inspect(node, '').tracks.length, 0, 'settled transform track is not active');
  registry.clear();
});

test('createTransitionRegistry without a core is inert (static plans, no JS fallback) and bad cores fail closed', () => {
  const fixture = transitionFixture();
  const registry = createTransitionRegistry();
  assert.equal(typeof registry.advance, 'function');
  assert.equal(typeof registry.inspect, 'function');
  assert.equal(typeof registry.pruneUnvisited, 'function');
  assert.equal(typeof registry.clear, 'function');
  buildRenderPlan(fixture.planArgs(0, registry));
  fixture.node.className = 't t2';
  fixture.reResolve();
  const plan = buildRenderPlan(fixture.planArgs(100, registry));
  close(fixture.bgOf(plan).color[0], 200 / 255, 1e-4, 'inert registry paints the static target color');
  assert.equal(registry.size, 0);
  assert.throws(
    () => createTransitionRegistry({ core: fakeCoreWithoutAnim() }),
    (error) => error instanceof AnimKernelAdapterError && error.code === ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
  );
  // An explicit bad core injected into the plan fails closed at plan start.
  assert.throws(
    () => buildRenderPlan(fixture.planArgs(100, registry, { animKernel: { core: fakeCoreWithoutAnim() } })),
    (error) => error instanceof AnimKernelAdapterError && error.code === ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
  );
});

/** Test-only pre-M307 anim-v1 core around the real core: rejects flag bits 2/3 with status 2. */
function fakeAnimV1Core() {
  const core = loadRealCore();
  const base = core.exports;
  const exportsObj = { memory: base.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = base[name];
  exportsObj.air_core_abi_version = base.air_core_abi_version;
  exportsObj.air_core_capabilities = base.air_core_capabilities;
  exportsObj.air_anim_sample = (handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags) => {
    if ((flags & 12) !== 0) return 2;
    return base.air_anim_sample(handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags);
  };
  return { exports: exportsObj, memory: base.memory, capabilities: core.capabilities };
}

const PROBE_REGISTRY_COMPUTED = Object.freeze({
  opacity: 1,
  transform: [1, 0, 0, 1, 0, 0],
  color: [0, 0, 0, 1],
  bgColor: [0, 0, 0, 0],
  borderColor: [0, 0, 0, 1],
  borderWidth: 0,
  borderStyle: 0,
  radius: [0, 0, 0, 0],
  visibility: 0,
  shadow: [],
});

test('production core probe: dist-v2 enables anim-v2 (probe status 3) with real counters/tracks and live metadata', () => {
  const core = loadRealCore();
  const adapter = realAdapter();
  assert.deepEqual({ ...probeAnimV2Support({ core }) }, { supported: true, status: 3, flags: 8 });
  assert.deepEqual({ ...probeAnimV2Support(adapter) }, { supported: true, status: 3, flags: 8 });
  assert.equal(adapter.animV2Supported, true);
  assert.equal(adapter.animV2ProbeStatus, 3);
  assert.equal(adapter.report().animV2Supported, true);
  assert.equal(adapter.report().animV2ProbeStatus, 3);
  // Plans keep sampling animations through the core.
  const { planArgs } = animationFixture();
  const plan = buildRenderPlan(planArgs({ animKernel: adapter }));
  close(plan.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity, 0.5, 1e-6, 'animation sampling on anim-v2 core');
  // Context (flags 4) and metadata (flags 8) run live on the rebuilt core.
  const emptyDoc = packUst1SideTables({ tables: createSideTables(), strings: [], styleCount: 0 });
  const ctxRes = adapter.sampleOnce({ ust1: emptyDoc, timeMs: 0, styleRows: [], nodeRows: [], flags: 4 });
  assert.equal(ctxRes.flags, 4);
  assert.equal(ctxRes.rows.length, 0);
  assert.equal(ctxRes.metadata, null);
  const metaRes = adapter.sampleOnce({ ust1: emptyDoc, timeMs: 0, styleRows: [], nodeRows: [], flags: 8 });
  assert.equal(metaRes.flags, 8);
  assert.equal(metaRes.rows.length, 0);
  assert.equal(metaRes.metadata.nodeCount, 0);
  assert.equal(metaRes.metadata.totalWords, 16);
  assert.equal(metaRes.metadata.tracksOffsetWords, 0);
  // Registry: flags 2|8 with real ANM1 counters and tracks.
  const registry = createTransitionRegistry();
  const node = {};
  const records = [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }];
  const baseline = registry.advance({ node, pseudo: '', computed: PROBE_REGISTRY_COMPUTED, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  const started = registry.advance({
    node,
    pseudo: '',
    computed: { ...PROBE_REGISTRY_COMPUTED, opacity: 0.5 },
    transitionRecords: records,
    timeMs: 100,
    startMs: 0,
    animKernelAdapter: adapter,
  });
  assert.equal(baseline.overrides, null);
  assert.equal(started.startedCount, 1, 'anim-v2 core reports real startedCount');
  assert.equal(started.retargetedCount, 0);
  assert.equal(started.settledCount, 0);
  assert.equal(started.trackCount, 1);
  assert.equal(started.runningCount, 1);
  close(started.overrides.opacity, 1, 1e-6, 'start instant paints the from value');
  const inspected = registry.inspect(node, '');
  assert.equal(inspected.tracks.length, 1);
  assert.equal(inspected.tracks[0].property, 'opacity');
  assert.equal(inspected.tracks[0].kind, 0);
  assert.equal(inspected.tracks[0].timingFunction, 'linear');
  close(inspected.tracks[0].from, 1, 1e-9, 'track from');
  close(inspected.tracks[0].to, 0.5, 1e-9, 'track to');
  registry.clear();
  // The production transition registry (render-plan re-export) shares the anim-v2 path.
  const planRegistry = createTransitionRegistry({ core });
  planRegistry.advance({ node, pseudo: '', computed: PROBE_REGISTRY_COMPUTED, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  const planStep = planRegistry.advance({
    node,
    pseudo: '',
    computed: { ...PROBE_REGISTRY_COMPUTED, opacity: 0.25 },
    transitionRecords: records,
    timeMs: 200,
    startMs: 0,
    animKernelAdapter: adapter,
  });
  close(planStep.overrides.opacity, 1, 1e-6, 'registry plan step start value');
  assert.equal(planStep.startedCount, 1);
  assert.equal(planRegistry.inspect(node, '').tracks.length, 1);
  planRegistry.clear();
});

test('production fallback (fake anim-v1 core): probe status 2, flags-2 registry, zero counters and typed fail-closed', () => {
  const core = fakeAnimV1Core();
  const adapter = createAnimKernelAdapter({ core });
  assert.deepEqual({ ...probeAnimV2Support({ core }) }, { supported: false, status: 2, flags: 8 });
  assert.deepEqual({ ...probeAnimV2Support(adapter) }, { supported: false, status: 2, flags: 8 });
  assert.equal(adapter.animV2Supported, false);
  assert.equal(adapter.animV2ProbeStatus, 2);
  assert.equal(adapter.report().animV2Supported, false);
  assert.equal(adapter.report().animV2ProbeStatus, 2);
  // Plans keep sampling animations through the default flags.
  const { planArgs } = animationFixture();
  const plan = buildRenderPlan(planArgs({ animKernel: adapter }));
  close(plan.items.find((i) => i.nodeId === 2 && i.role === 'background').opacity, 0.5, 1e-6, 'animation sampling on anim-v1 fallback core');
  // Registry fallback: flags 2, zero transition counters, no ANM1 tracks.
  const registry = createTransitionRegistry();
  const node = {};
  const records = [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }];
  const baseline = registry.advance({ node, pseudo: '', computed: PROBE_REGISTRY_COMPUTED, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  const started = registry.advance({
    node,
    pseudo: '',
    computed: { ...PROBE_REGISTRY_COMPUTED, opacity: 0.5 },
    transitionRecords: records,
    timeMs: 100,
    startMs: 0,
    animKernelAdapter: adapter,
  });
  assert.equal(baseline.overrides, null);
  assert.equal(started.trackCount, 1, 'fallback derives trackCount from sampled overrides');
  assert.equal(started.runningCount, 1);
  assert.equal(started.startedCount, 0, 'anim-v1 fallback reports zero startedCount');
  assert.equal(started.retargetedCount, 0);
  assert.equal(started.settledCount, 0);
  close(started.overrides.opacity, 1, 1e-6, 'start instant paints the from value');
  assert.equal(registry.inspect(node, '').tracks.length, 0, 'no ANM1 tracks on an anim-v1 core');
  registry.clear();
  // Explicit anim-v2 requests fail closed with typed errors.
  assert.throws(
    () => adapter.sampleOnce({ timeMs: 0, flags: 1, context: { startMs: 5 } }),
    (error) => error instanceof AnimKernelAdapterError && error.code === ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
  );
  assert.throws(
    () => adapter.sampleOnce({ timeMs: 0, flags: 1, metadata: true }),
    (error) => error instanceof AnimKernelAdapterError && error.code === ANIM_KERNEL_ERROR.ANIM_V2_UNAVAILABLE,
  );
  assert.throws(
    () => adapter.sampleOnce({ timeMs: 0, flags: 4 }),
    (error) => error instanceof AnimKernelAdapterError
      && error.code === ANIM_KERNEL_ERROR.INVALID_FLAGS
      && error.details.reason === 'anim-v2-unavailable',
  );
  // The production transition registry (render-plan re-export) shares the fallback.
  const planRegistry = createTransitionRegistry({ core });
  planRegistry.advance({ node, pseudo: '', computed: PROBE_REGISTRY_COMPUTED, transitionRecords: records, timeMs: 0, startMs: 0, animKernelAdapter: adapter });
  const planStep = planRegistry.advance({
    node,
    pseudo: '',
    computed: { ...PROBE_REGISTRY_COMPUTED, opacity: 0.25 },
    transitionRecords: records,
    timeMs: 200,
    startMs: 0,
    animKernelAdapter: adapter,
  });
  close(planStep.overrides.opacity, 1, 1e-6, 'registry plan step start value');
  assert.equal(planStep.startedCount, 0);
  assert.equal(planRegistry.inspect(node, '').tracks.length, 0);
  planRegistry.clear();
});
