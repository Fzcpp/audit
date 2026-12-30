// M363 S2h-4: runtime kernel-mode host animation sampling integration.
//
// Covers:
//   - animated scene frame parity kernel vs JS oracle (sampled paint values,
//     packed instances, AIR_PLAN_ANIMATION_META symbol deep-equal to the JS
//     walker meta, non-enumerable + frozen);
//   - multi-node order, display:none element and pseudo-element visits;
//   - transitions across frames (baseline / start / mid / settle) parity vs the
//     JS oracle registry, including ANM1 transition counters; the caller-owned
//     transition registry is never stepped in kernel mode;
//   - settled render-only reuse: planReuses increments, reused plan clone keeps
//     the non-enumerable meta symbols, running frames rebuild, unversioned
//     provider plans stay conservative;
//   - failure frame preservation: clock mismatch / anim-v2-unavailable /
//     sampler-less core fail closed with typed codes and keep the previous
//     drawn frame, then recover on the next clean frame;
//   - JS mode unchanged (JS walker samples, caller registry stepped, kernel
//     counters stay 0);
//   - sampler lifecycle: disposed with the runtime and rebound when the
//     render-plan core adapter is replaced.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import {
  AIR_PLAN_ANIMATION_META,
  AIR_PLAN_TRANSITION_META,
  createTransitionRegistryOracle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { RENDER_PLAN_CORE_ERROR } from '../../src/air-runtime/render-plan-core.mjs';
import { RENDER_PLAN_KERNEL_ERROR } from '../../src/air-runtime/render-plan-kernel.mjs';
import { HOST_SAMPLER_ERROR } from '../../src/air-runtime/host-animation-sampler.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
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
const CORE_SOURCE = () => ({ exports: V3_CORE.exports, memory: V3_CORE.memory });

const FADE_KEYFRAMES = [{
  name: 'fade',
  frames: [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ],
}];

const PAINT_KEYFRAMES = [{
  name: 'paint',
  frames: [
    { offset: 0, declarations: { opacity: '0.2', 'background-color': 'rgb(0, 128, 0)' } },
    { offset: 1, declarations: { opacity: '1', 'background-color': 'rgb(200, 100, 50)' } },
  ],
}];

function makeNodes(options = {}) {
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
  let hidden = null;
  if (options.hidden) {
    hidden = el('div', 'hidden');
    root.childNodes.push(hidden);
    hidden.parentNode = root;
  }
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
  return { root, card, hidden, text };
}

function makeRig(options = {}) {
  const nodes = options.nodes || makeNodes({ hidden: options.hidden, text: options.text });
  const { root, card, hidden, text } = nodes;
  const baseResolver = new StyleResolver();
  baseResolver.setRules(options.rules || []);
  if (options.keyframes) baseResolver.setKeyframes(options.keyframes);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 10, y: 20, width: 100, height: 40 }],
  ]);
  if (hidden) boxes.set(hidden, { x: 0, y: 0, width: 20, height: 10 });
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
    resolveDirty(dirty, ctx) {
      lastResult = baseResolver.resolveDirty(dirty, { viewport: ctx && ctx.viewport });
      return lastResult;
    },
    getStyleRecordV2(node, pseudo) {
      return baseResolver.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2SideTables() {
      return baseResolver.getStyleRecordV2SideTables();
    },
    getAnimationStyle(node, pseudo) {
      return baseResolver.getAnimationStyle(node, pseudo);
    },
    getKeyframes(name) {
      return baseResolver.getKeyframes(name);
    },
  };
  const drawn = [];
  const plans = [];
  const deps = {
    styleResolver,
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(input, packed) {
        drawn.push({ input, packed });
        return { drawCalls: 1, instanceCount: packed.instanceCount };
      },
    },
    composite: {
      present(ctx) {
        plans.push(ctx.plan);
        return { presented: true };
      },
    },
    viewport: VP,
    now: () => 1000,
  };
  // M425: makeRig defaults to the explicit JS oracle mode; kernel-path rigs
  // pass mode: 'kernel' plus a renderPlanCore adapter.
  deps.renderPlanMode = options.mode === undefined ? 'js' : options.mode;
  if (options.providerVersion !== undefined) {
    deps.getRenderPlanProviderVersion = () => options.providerVersion;
  }
  if (options.text) deps.textRunsProvider = options.textRunsProvider || null;
  if (options.deps) Object.assign(deps, options.deps);
  const runtime = createAirRuntime(deps);
  runtime.init({ root });
  const rig = {
    runtime,
    root,
    card,
    hidden,
    text,
    drawn,
    plans,
    boxes,
    deps,
    baseResolver,
    lastPlan() {
      return plans.length > 0 ? plans[plans.length - 1] : null;
    },
    lastDrawn() {
      return drawn.length > 0 ? drawn[drawn.length - 1] : null;
    },
    setRules(nextRules) {
      baseResolver.setRules(nextRules);
      runtime.handleDirty({ node: root });
    },
  };
  return rig;
}

function drawRoles(input) {
  return input.items.map((item) => `${item.role}:${Math.round(item.kind)}`);
}

function assertFrameParity(jsRig, kernelRig, label) {
  const jsDraw = jsRig.lastDrawn();
  const kDraw = kernelRig.lastDrawn();
  assert.ok(jsDraw && kDraw, `${label}: both rigs drew`);
  assert.equal(kDraw.packed.instanceCount, jsDraw.packed.instanceCount, `${label}: packed instance count`);
  assert.equal(kDraw.input.instanceCount, jsDraw.input.instanceCount, `${label}: draw input instance count`);
  assert.deepEqual(drawRoles(kDraw.input), drawRoles(jsDraw.input), `${label}: draw view roles/kinds`);
  assert.equal(kDraw.packed.buffer.length, jsDraw.packed.buffer.length, `${label}: buffer length`);
  for (let i = 0; i < kDraw.packed.buffer.length; i += 1) {
    assert.ok(
      Math.abs(kDraw.packed.buffer[i] - jsDraw.packed.buffer[i]) <= 1e-6,
      `${label}: instance float ${i} ${kDraw.packed.buffer[i]} != ${jsDraw.packed.buffer[i]}`,
    );
  }
  const jsItems = jsDraw.input.items;
  const kItems = kDraw.input.items;
  for (let i = 0; i < jsItems.length; i += 1) {
    assert.ok(Math.abs(kItems[i].opacity - jsItems[i].opacity) <= 1e-6, `${label}: item ${i} opacity`);
    for (let c = 0; c < 4; c += 1) {
      assert.ok(
        Math.abs(kItems[i].color[c] - jsItems[i].color[c]) <= 1e-6,
        `${label}: item ${i} color[${c}] ${kItems[i].color[c]} != ${jsItems[i].color[c]}`,
      );
    }
  }
}

function assertMetaSymbol(plan, symbol, expected, label) {
  const actual = plan ? plan[symbol] : undefined;
  if (expected === null || expected === undefined) {
    assert.equal(actual, undefined, `${label}: meta symbol must be absent`);
    return;
  }
  assert.ok(actual, `${label}: meta symbol present`);
  assert.deepEqual(actual, expected, `${label}: meta deep-equal JS oracle`);
  assert.equal(Object.prototype.propertyIsEnumerable.call(plan, symbol), false, `${label}: meta symbol non-enumerable`);
  assert.equal(Object.isFrozen(actual), true, `${label}: meta frozen`);
}

function withJsAnimAdapter(fn) {
  setAnimKernelAdapter(CORE_SOURCE());
  try {
    return fn();
  } finally {
    setAnimKernelAdapter(null);
  }
}

test('M363 runtime kernel animation: animated scene frame parity vs JS oracle + animation meta symbol', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(200, 100, 50)',
        opacity: '0.5',
        animation: 'paint 1s linear infinite',
      },
    },
  ];
  withJsAnimAdapter(() => {
    const jsRig = makeRig({ rules, keyframes: PAINT_KEYFRAMES });
    const kernelRig = makeRig({
      rules,
      keyframes: PAINT_KEYFRAMES,
      mode: 'kernel',
      deps: { renderPlanCore: CORE_SOURCE() },
    });
    const jsRes = jsRig.runtime.renderFrame(250);
    const kRes = kernelRig.runtime.renderFrame(250);
    assert.equal(jsRes.rendered, true, `js frame: ${jsRes.error}`);
    assert.equal(kRes.rendered, true, `kernel frame: ${kRes.error}`);
    assert.equal(kernelRig.runtime.getStats().kernelPlanBuilds, 1);
    assert.equal(kernelRig.runtime.getStats().kernelFallbacks, 0);
    assertFrameParity(jsRig, kernelRig, 'paint animation @250ms');

    // Sampled values land on the kernel plan: opacity 0.2 + (1-0.2)*0.25 = 0.4,
    // background 0,128,0 -> 200,100,50 at 25%.
    const kBg = kernelRig.lastDrawn().input.items.find(
      (item) => Math.round(item.nodeId) === kernelRig.card.nodeId && item.role === 'background',
    );
    assert.ok(kBg, 'kernel card background item present');
    assert.ok(Math.abs(kBg.opacity - 0.4) <= 1e-5, `kernel opacity 0.4, got ${kBg.opacity}`);
    assert.ok(Math.abs(kBg.color[0] - (0 + (200 - 0) * 0.25) / 255) <= 1e-4, `kernel bg red ${kBg.color[0]}`);

    // Meta symbol parity with the JS walker (non-enumerable, frozen, deep-equal).
    const jsMeta = jsRig.lastPlan()[AIR_PLAN_ANIMATION_META];
    assert.deepEqual(jsMeta, { count: 1, runningCount: 1, timeMs: 250 });
    assertMetaSymbol(kernelRig.lastPlan(), AIR_PLAN_ANIMATION_META, jsMeta, 'kernel animation meta');
    assertMetaSymbol(kernelRig.lastPlan(), AIR_PLAN_TRANSITION_META, null, 'kernel transition meta absent');
    assertMetaSymbol(jsRig.lastPlan(), AIR_PLAN_TRANSITION_META, null, 'js transition meta absent');
    kernelRig.runtime.stop();
    jsRig.runtime.stop();
  });
});

test('M363 runtime kernel animation: multi-node, display:none element and pseudo visits match JS meta/paint', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
    { selector: '.hidden', declarations: { 'background-color': 'rgb(5, 6, 7)', display: 'none', animation: 'fade 1s linear infinite' } },
    { selector: '.card::before', declarations: { content: '"hi"', 'background-color': 'rgb(1, 2, 3)', animation: 'fade 1s linear infinite' } },
  ];
  const makePseudoElements = (rig) => (node) => {
    if (!rig || node !== rig.card) return null;
    const recBefore = rig.baseResolver.resolvePseudo(node, '::before', { viewport: VP });
    if (!recBefore) return null;
    return [{
      originNode: node,
      pseudo: '::before',
      style: recBefore,
      layoutBox: { x: 12, y: 22, width: 30, height: 14 },
      content: '"hi"',
      order: 0,
    }];
  };
  withJsAnimAdapter(() => {
    const jsRig = makeRig({ rules, keyframes: FADE_KEYFRAMES, hidden: true });
    jsRig.deps.pseudoElements = makePseudoElements(jsRig);
    const kernelRig = makeRig({
      rules,
      keyframes: FADE_KEYFRAMES,
      hidden: true,
      mode: 'kernel',
      deps: { renderPlanCore: CORE_SOURCE() },
    });
    kernelRig.deps.pseudoElements = makePseudoElements(kernelRig);
    const jsRes = jsRig.runtime.renderFrame(250);
    const kRes = kernelRig.runtime.renderFrame(250);
    assert.equal(jsRes.rendered, true, `js frame: ${jsRes.error}`);
    assert.equal(kRes.rendered, true, `kernel frame: ${kRes.error}`);
    assertFrameParity(jsRig, kernelRig, 'multi-node + display:none + pseudo');

    // JS walker samples elements before the display check (root + card + hidden)
    // and the pseudo visit: 3 animation samples, all running.
    const jsMeta = jsRig.lastPlan()[AIR_PLAN_ANIMATION_META];
    assert.deepEqual(jsMeta, { count: 3, runningCount: 3, timeMs: 250 });
    assertMetaSymbol(kernelRig.lastPlan(), AIR_PLAN_ANIMATION_META, jsMeta, 'multi-node animation meta');
    assert.equal(
      kernelRig.lastDrawn().input.items.some((item) => Math.round(item.nodeId) === kernelRig.hidden.nodeId),
      false,
      'display:none element emits no items',
    );
    assert.ok(kernelRig.lastDrawn().input.items.some((item) => item.pseudo === '::before'), 'pseudo item emitted');
    kernelRig.runtime.stop();
    jsRig.runtime.stop();
  });
});

test('M363 runtime kernel transitions: baseline/start/mid/settle parity vs JS oracle; caller registry not stepped', () => {
  const rulesFor = (bg) => [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': bg, transition: 'background-color 1s linear' } },
  ];
  const nodes = makeNodes({});
  const oracle = createTransitionRegistryOracle();
  let kernelRegistryCalls = 0;
  withJsAnimAdapter(() => {
    const jsRig = makeRig({ nodes, rules: rulesFor('rgb(200, 0, 0)'), deps: { transitionRegistry: oracle } });
    const kernelRig = makeRig({
      nodes: makeNodes({}),
      rules: rulesFor('rgb(200, 0, 0)'),
      mode: 'kernel',
      deps: {
        transitionRegistry: {
          advance: () => {
            kernelRegistryCalls += 1;
            return null;
          },
        },
        renderPlanCore: CORE_SOURCE(),
      },
    });
    const step = (bg, timeMs, label) => {
      if (bg !== null) {
        jsRig.setRules(rulesFor(bg));
        kernelRig.setRules(rulesFor(bg));
      }
      const jsRes = jsRig.runtime.renderFrame(timeMs);
      const kRes = kernelRig.runtime.renderFrame(timeMs);
      assert.equal(jsRes.rendered, true, `${label}: js frame: ${jsRes.error}`);
      assert.equal(kRes.rendered, true, `${label}: kernel frame: ${kRes.error}`);
      assertFrameParity(jsRig, kernelRig, label);
      assertMetaSymbol(
        kernelRig.lastPlan(),
        AIR_PLAN_TRANSITION_META,
        jsRig.lastPlan()[AIR_PLAN_TRANSITION_META],
        `${label} transition meta`,
      );
      // The resolver always exposes getKeyframes, so the animation channel is
      // "active" with a transitions-only row: both paths report the same
      // animation meta (count 1, runningCount 0) and kernel meta must match JS.
      assertMetaSymbol(
        kernelRig.lastPlan(),
        AIR_PLAN_ANIMATION_META,
        jsRig.lastPlan()[AIR_PLAN_ANIMATION_META],
        `${label} animation meta`,
      );
    };
    // Baseline frame: registry snapshot only, no overrides.
    step(null, 0, 'transition baseline');
    assert.deepEqual(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META], {
      count: 2, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs: 0, originMs: 0,
    });
    // Start at t=500 (bg red -> blue).
    step('rgb(0, 0, 200)', 500, 'transition start');
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].startedCount, 1);
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].runningCount, 1);
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].trackCount, 1);
    // Mid-flight at t=1000: half-way red -> blue.
    step(null, 1000, 'transition mid');
    const kBgMid = kernelRig.lastDrawn().input.items.find(
      (item) => Math.round(item.nodeId) === kernelRig.card.nodeId && item.role === 'background',
    );
    assert.ok(Math.abs(kBgMid.color[0] - 100 / 255) <= 1e-4, `mid red ${kBgMid.color[0]}`);
    assert.ok(Math.abs(kBgMid.color[2] - 100 / 255) <= 1e-4, `mid blue ${kBgMid.color[2]}`);
    // Settle at t=1900: past the 1s track started at 500.
    step(null, 1900, 'transition settle');
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].settledCount, 1);
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].runningCount, 0);
    assert.equal(kernelRig.lastPlan()[AIR_PLAN_TRANSITION_META].trackCount, 0);
    const kBgSettled = kernelRig.lastDrawn().input.items.find(
      (item) => Math.round(item.nodeId) === kernelRig.card.nodeId && item.role === 'background',
    );
    assert.ok(Math.abs(kBgSettled.color[2] - 200 / 255) <= 1e-4, `settled blue ${kBgSettled.color[2]}`);
    assert.equal(kernelRegistryCalls, 0, 'kernel mode never steps the caller-owned JS transition registry');
    kernelRig.runtime.stop();
    jsRig.runtime.stop();
  });
});

test('M363 runtime kernel reuse: settled render-only frame reuses cached plan and keeps meta symbols; running frames rebuild', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear 1' } },
  ];
  withJsAnimAdapter(() => {
    // Versioned provider bundle (assembly supplies deps.getRenderPlanProviderVersion):
    // settled plans (runningCount 0) are reusable.
    const rig = makeRig({
      rules,
      keyframes: FADE_KEYFRAMES,
      mode: 'kernel',
      providerVersion: 1,
      deps: { renderPlanCore: CORE_SOURCE() },
    });
    const running = rig.runtime.renderFrame(250);
    assert.equal(running.rendered, true, `running frame: ${running.error}`);
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 1);
    assert.deepEqual(rig.lastPlan()[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 1, timeMs: 250 });

    // A running animation blocks reuse even on a clean render-only request.
    rig.runtime.markRenderOnlyDirty('running-animation');
    const whileRunning = rig.runtime.renderFrame(266);
    assert.equal(whileRunning.rendered, true);
    assert.equal(whileRunning.renderOnly, true);
    assert.equal(rig.runtime.getStats().planReuses, 0, 'running animation must rebuild, not reuse');
    assert.equal(rig.runtime.getStats().planBuilds, 2);
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 2);
    assert.deepEqual(rig.lastPlan()[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 1, timeMs: 266 });

    // Past the 1-iteration animation (fill none): runningCount 0 -> settled.
    const settled = rig.runtime.renderFrame(2000);
    assert.equal(settled.rendered, true, `settled frame: ${settled.error}`);
    assert.deepEqual(rig.lastPlan()[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 0, timeMs: 2000 });
    assert.equal(rig.runtime.getStats().planBuilds, 3);

    // Clean render-only frame reuses the cached kernel plan (no rebuild).
    rig.runtime.markRenderOnlyDirty('settled');
    const reuse = rig.runtime.renderFrame(2016);
    assert.equal(reuse.rendered, true, `reuse frame: ${reuse.error}`);
    assert.equal(reuse.renderOnly, true);
    assert.equal(rig.runtime.getStats().planReuses, 1, 'settled render-only frame reuses the cached plan');
    assert.equal(rig.runtime.getStats().planBuilds, 3, 'reuse does not build a plan');
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 3, 'reuse does not call the kernel adapter');

    // The reused plan clone keeps the non-enumerable meta symbols (Object.defineProperty
    // copy in cloneCachedPlanForFrame): meta timeMs is the cached plan's 2000, not 2016.
    const reusedPlan = rig.lastPlan();
    assert.ok(reusedPlan, 'reuse frame published a plan');
    assertMetaSymbol(reusedPlan, AIR_PLAN_ANIMATION_META, { count: 1, runningCount: 0, timeMs: 2000 }, 'reused plan animation meta');
    assertMetaSymbol(reusedPlan, AIR_PLAN_TRANSITION_META, null, 'reused plan transition meta absent');
    rig.runtime.stop();

    // Unversioned provider path stays conservative: meta-bearing plans never reuse.
    const unversioned = makeRig({
      rules,
      keyframes: FADE_KEYFRAMES,
      mode: 'kernel',
      deps: { renderPlanCore: CORE_SOURCE() },
    });
    unversioned.runtime.renderFrame(2000);
    unversioned.runtime.markRenderOnlyDirty('settled-unversioned');
    const unversionedRes = unversioned.runtime.renderFrame(2016);
    assert.equal(unversionedRes.rendered, true);
    assert.equal(unversioned.runtime.getStats().planReuses, 0, 'unversioned meta-bearing plan never reuses');
    assert.equal(unversioned.runtime.getStats().planBuilds, 2);
    unversioned.runtime.stop();
  });
});

test('M363 runtime kernel reuse: settled transition plan reuses with transition meta preserved', () => {
  const rulesFor = (bg) => [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': bg, transition: 'background-color 1s linear' } },
  ];
  withJsAnimAdapter(() => {
    const rig = makeRig({
      rules: rulesFor('rgb(200, 0, 0)'),
      mode: 'kernel',
      providerVersion: 1,
      deps: {
        transitionRegistry: { advance: () => null },
        renderPlanCore: CORE_SOURCE(),
      },
    });
    rig.runtime.renderFrame(0);
    rig.setRules(rulesFor('rgb(0, 0, 200)'));
    rig.runtime.renderFrame(500);
    const mid = rig.runtime.renderFrame(1000);
    assert.equal(mid.rendered, true, `transition mid: ${mid.error}`);
    const settle = rig.runtime.renderFrame(1900);
    assert.equal(settle.rendered, true, `transition settle: ${settle.error}`);
    const settledMeta = rig.lastPlan()[AIR_PLAN_TRANSITION_META];
    assert.equal(settledMeta.runningCount, 0);
    assert.equal(settledMeta.trackCount, 0);
    assert.equal(settledMeta.settledCount, 1);
    const buildsBefore = rig.runtime.getStats().planBuilds;

    rig.runtime.markRenderOnlyDirty('settled-transition');
    const reuse = rig.runtime.renderFrame(1916);
    assert.equal(reuse.rendered, true, `transition reuse: ${reuse.error}`);
    assert.equal(reuse.renderOnly, true);
    assert.equal(rig.runtime.getStats().planReuses, 1);
    assert.equal(rig.runtime.getStats().planBuilds, buildsBefore);
    assertMetaSymbol(rig.lastPlan(), AIR_PLAN_TRANSITION_META, settledMeta, 'reused transition meta');
    rig.runtime.stop();
  });
});

test('M363 runtime kernel failure: clock mismatch / anim-v2 unavailable / sampler-less core fail closed and keep the previous frame', () => {
  const rulesFor = (bg) => [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: { 'background-color': bg, transition: 'background-color 1s linear', animation: 'fade 1s linear infinite' },
    },
  ];
  withJsAnimAdapter(() => {
    const rig = makeRig({
      rules: rulesFor('rgb(200, 0, 0)'),
      keyframes: FADE_KEYFRAMES,
      mode: 'kernel',
      deps: {
        transitionRegistry: { advance: () => null },
        animationStartMs: 0,
        transitionStartMs: 0,
        renderPlanCore: CORE_SOURCE(),
      },
    });
    const ok = rig.runtime.renderFrame(250);
    assert.equal(ok.rendered, true, `first frame: ${ok.error}`);
    assert.equal(rig.drawn.length, 1);
    const previousDrawn = rig.lastDrawn();
    const previousPlan = rig.lastPlan();

    // Split animation / transition clock origins while both channels are active:
    // the single-sample kernel contract cannot represent two origins -> fail closed.
    rig.deps.transitionStartMs = 100;
    rig.runtime.handleDirty({ node: rig.card });
    const failed = rig.runtime.renderFrame(300);
    assert.equal(failed.rendered, false);
    assert.equal(failed.code, HOST_SAMPLER_ERROR.CLOCK_MISMATCH);
    assert.equal(failed.phase, 'build');
    assert.match(failed.error, /shared clock/);
    assert.equal(rig.drawn.length, 1, 'failed frame does not draw');
    assert.equal(rig.lastDrawn(), previousDrawn, 'previous drawn frame preserved');
    assert.equal(rig.lastPlan(), previousPlan, 'previous plan preserved');
    assert.equal(rig.runtime.getStats().failedFrames, 1);
    assert.match(rig.runtime.getStats().lastError, /shared clock/);

    // Restoring the shared origin recovers on the next frame.
    rig.deps.transitionStartMs = 0;
    const recovered = rig.runtime.renderFrame(400);
    assert.equal(recovered.rendered, true, `recovered frame: ${recovered.error}`);
    assert.equal(rig.drawn.length, 2);
    assert.equal(rig.runtime.getStats().failedFrames, 1);
    rig.runtime.stop();
  });

  // A core whose air_anim_sample rejects ANC1/ANM1 flags (anim-v2 disabled)
  // fails the animation channel closed with the typed sampler code.
  const animV2DisabledCore = {
    exports: {
      ...V3_CORE.exports,
      air_anim_sample: (...args) => {
        const flags = args[6] ?? 0;
        if ((flags & 12) !== 0) return 2;
        return V3_CORE.exports.air_anim_sample(...args);
      },
    },
    memory: V3_CORE.memory,
  };
  const v2Rig = makeRig({
    rules: [
      { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
      { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', animation: 'fade 1s linear infinite' } },
    ],
    keyframes: FADE_KEYFRAMES,
    mode: 'kernel',
    deps: { renderPlanCore: animV2DisabledCore },
  });
  const v2Res = v2Rig.runtime.renderFrame(250);
  assert.equal(v2Res.rendered, false);
  assert.equal(v2Res.code, HOST_SAMPLER_ERROR.ANIM_V2_UNAVAILABLE);
  assert.equal(v2Rig.drawn.length, 0);
  v2Rig.runtime.stop();

  // A core without the air_anim_* namespace cannot build a host sampler; the
  // legacy animation gate stays in charge and fails the word 116 row closed.
  const noAnimExports = {};
  for (const key of Object.keys(V3_CORE.exports)) {
    if (!key.startsWith('air_anim_')) noAnimExports[key] = V3_CORE.exports[key];
  }
  const noAnimRig = makeRig({
    rules: [
      { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
      { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', animation: 'fade 1s linear infinite' } },
    ],
    keyframes: FADE_KEYFRAMES,
    mode: 'kernel',
    deps: { renderPlanCore: { exports: noAnimExports, memory: V3_CORE.memory } },
  });
  const noAnimRes = noAnimRig.runtime.renderFrame(250);
  assert.equal(noAnimRes.rendered, false);
  assert.equal(noAnimRes.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_ANIMATION);
  assert.equal(noAnimRig.drawn.length, 0);
  noAnimRig.runtime.stop();
});

test('M363 runtime JS mode unchanged: JS walker samples, caller registry stepped, kernel counters stay 0', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    {
      selector: '.card',
      declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' },
    },
  ];
  withJsAnimAdapter(() => {
    const jsRig = makeRig({ rules, keyframes: FADE_KEYFRAMES });
    const res = jsRig.runtime.renderFrame(250);
    assert.equal(res.rendered, true, `js frame: ${res.error}`);
    assert.equal(jsRig.runtime.getStats().kernelPlanBuilds, 0, 'js mode never builds a kernel plan');
    assert.equal(jsRig.runtime.getStats().planBuilds, 1);
    const jsBg = jsRig.lastDrawn().input.items.find(
      (item) => Math.round(item.nodeId) === jsRig.card.nodeId && item.role === 'background',
    );
    assert.ok(Math.abs(jsBg.opacity - 0.25) <= 1e-5, `js opacity 0.25, got ${jsBg.opacity}`);
    assert.deepEqual(jsRig.lastPlan()[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 1, timeMs: 250 });
    jsRig.runtime.stop();

    // JS mode still steps the caller-owned transition registry once per visit.
    let jsRegistryCalls = 0;
    const oracle = createTransitionRegistryOracle();
    const jsTransitionRig = makeRig({
      rules: [
        { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
        { selector: '.card', declarations: { 'background-color': 'rgb(200, 0, 0)', transition: 'background-color 1s linear' } },
      ],
      deps: {
        transitionRegistry: {
          advance(input) {
            jsRegistryCalls += 1;
            return oracle.advance(input);
          },
        },
      },
    });
    const jsTransRes = jsTransitionRig.runtime.renderFrame(0);
    assert.equal(jsTransRes.rendered, true, `js transition frame: ${jsTransRes.error}`);
    assert.equal(jsRegistryCalls, 2, 'js mode advances the caller registry per element visit');
    assert.equal(jsTransitionRig.runtime.getStats().kernelPlanBuilds, 0);
    jsTransitionRig.runtime.stop();
  });
});

test('M363 runtime kernel sampler lifecycle: rebound when the render-plan core adapter is replaced and disposed with the runtime', () => {
  const rules = [
    { selector: '.root', declarations: { 'background-color': 'rgb(10, 20, 30)' } },
    { selector: '.card', declarations: { 'background-color': 'rgb(200, 100, 50)', opacity: '0.5', animation: 'fade 1s linear infinite' } },
  ];
  withJsAnimAdapter(() => {
    const rig = makeRig({ rules, keyframes: FADE_KEYFRAMES, mode: 'kernel', deps: { renderPlanCore: CORE_SOURCE() } });
    assert.equal(rig.runtime.renderFrame(250).rendered, true);
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 1);

    // Swap in a second core adapter: the runtime disposes the old sampler and
    // binds a fresh one to the new adapter's core on the next build.
    const replacement = instantiate(V3_WASM);
    const installed = rig.runtime.setRenderPlanKernel({ exports: replacement.exports, memory: replacement.memory });
    assert.ok(installed, 'replacement adapter installed');
    rig.runtime.handleDirty({ node: rig.card });
    const afterSwap = rig.runtime.renderFrame(300);
    assert.equal(afterSwap.rendered, true, `post-swap frame: ${afterSwap.error}`);
    assert.equal(rig.runtime.getStats().kernelPlanBuilds, 2);
    assert.deepEqual(rig.lastPlan()[AIR_PLAN_ANIMATION_META], { count: 1, runningCount: 1, timeMs: 300 });

    // Disposing the kernel adapter tears down the sampler; a rebuild fails closed.
    assert.equal(rig.runtime.disposeRenderPlanKernel(), true);
    rig.runtime.handleDirty({ node: rig.card });
    const afterDispose = rig.runtime.renderFrame(350);
    assert.equal(afterDispose.rendered, false);
    assert.equal(afterDispose.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
    rig.runtime.stop();
  });
});
