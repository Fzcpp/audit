import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { BORDER_STYLE, VISIBILITY } from '../../src/air-contracts/index.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  AIR_PLAN_TRANSITION_META,
  INSTANCE_FLAGS,
  buildRenderPlan,
  createTransitionRegistryOracle as createTransitionRegistry,
  normalizeStyle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { evaluateTimingFunction } from '../../src/air-style/values.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`,
  );
}

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${typeof actual}`);
  assert.equal(actual.length, expected.length, `${msg || 'length'}: ${actual.length} !== ${expected.length}`);
  for (let i = 0; i < expected.length; i += 1) {
    close(actual[i], expected[i], eps, msg ? `${msg} [${i}]` : `index ${i}: ${actual[i]} ~= ${expected[i]}`);
  }
}

const VP = { width: 100, height: 100 };
const CORE_WASM_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
let cachedCore = null;
let cachedAnimAdapter = null;
function realAdapter() {
  if (cachedAnimAdapter === null) {
    if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 3 });
    cachedAnimAdapter = createAnimKernelAdapter({ core: cachedCore });
  }
  return cachedAnimAdapter;
}
function resolverSampling(resolver, res) {
  return {
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animKernel: realAdapter(),
  };
}
function makeResolver(rules, frames) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  if (frames !== undefined && frames !== null) {
    const entries = frames instanceof Map ? [...frames.entries()] : Object.entries(frames);
    resolver.setKeyframes(entries.map(([name, list]) => ({ name, frames: list })));
  }
  return resolver;
}

function rect(x, y, w, h = w) {
  return { x, y, width: w, height: h };
}

function el(nodeId, children = []) {
  return { nodeId, tagName: 'DIV', childNodes: children };
}

function pair(from, to) {
  return [
    { offset: 0, declarations: from },
    { offset: 1, declarations: to },
  ];
}

function singleNodeScene(initialStyle) {
  const node = el(2);
  const root = el(1, [node]);
  const current = { style: { ...initialStyle } };
  const styleOf = (n) => (n === node ? current.style : { bgColor: [1, 1, 1, 1] });
  const layoutOf = () => rect(0, 0, 50);
  const build = (registry, timeMs, extra = {}) => buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    viewport: { width: 100, height: 100 },
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
    ...extra,
  });
  const buildStatic = (extra = {}) => buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    viewport: { width: 100, height: 100 },
    ...extra,
  });
  const itemOf = (plan) => plan.items.find((item) => item.nodeId === 2 && item.role === 'background');
  return { node, root, current, build, buildStatic, itemOf };
}

// ---------------------------------------------------------------------------
// Registry state, baseline, timeline, settle
// ---------------------------------------------------------------------------

test('M699 transition registry: baseline pass adopts computed values verbatim and starts no tracks', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const registry = createTransitionRegistry();
  const plan = scene.build(registry, 0);
  close(scene.itemOf(plan).opacity, 1);
  const meta = plan[AIR_PLAN_TRANSITION_META];
  assert.ok(meta, 'transition meta must be attached when a registry and clock are active');
  assert.equal(meta.count, 2, 'root + child visits');
  assert.equal(meta.runningCount, 0);
  assert.equal(meta.trackCount, 0);
  assert.equal(meta.startedCount, 0);
  assert.equal(meta.retargetedCount, 0);
  assert.equal(meta.settledCount, 0);
  assert.equal(meta.timeMs, 0);
  assert.equal(meta.originMs, 0);
  assert.deepEqual(Object.getOwnPropertyNames(plan).filter((k) => k.includes('transition')), []);
  assert.deepEqual(Object.keys(plan), Object.keys({ ...plan }));
  const inspected = registry.inspect(scene.node);
  assert.ok(inspected);
  assert.equal(inspected.tracks.length, 0);
  assert.equal(inspected.computed.opacity, 1);
  closeArray(inspected.computed.transform, [1, 0, 0, 1, 0, 0]);
  assert.equal(registry.size, 2, 'root + child baseline entries');
});

test('M699 opacity transition: delay-free linear timeline samples old->new and settles byte-identically', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear' };
  const start = scene.build(registry, 100);
  close(scene.itemOf(start).opacity, 1, 1e-9, 'change instant paints the before-change value');
  assert.equal(start[AIR_PLAN_TRANSITION_META].startedCount, 1);
  assert.equal(start[AIR_PLAN_TRANSITION_META].runningCount, 1);
  const mid = scene.build(registry, 600);
  close(scene.itemOf(mid).opacity, 0.6, 1e-9);
  assert.equal(mid[AIR_PLAN_TRANSITION_META].trackCount, 1);
  const track = registry.inspect(scene.node).tracks.find((t) => t.property === 'opacity');
  assert.ok(track);
  assert.equal(track.startTimeMs, 100);
  assert.equal(track.durationMs, 1000);
  assert.equal(track.delayMs, 0);
  assert.equal(track.timingFunction, 'linear');
  assert.equal(track.from, 1);
  assert.equal(track.to, 0.2);
  const settled = scene.build(registry, 1100);
  close(scene.itemOf(settled).opacity, 0.2, 1e-9);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].runningCount, 0);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].settledCount, 1);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].trackCount, 0);
  assert.deepEqual(settled, scene.buildStatic(), 'settled plan equals the static path (meta is non-enumerable)');
  assert.equal(registry.inspect(scene.node).tracks.length, 0);
});

test('M699 transition delay: positive delay holds from-value; negative delay starts mid-flight', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear 500ms' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear 500ms' };
  close(scene.itemOf(scene.build(registry, 100)).opacity, 1, 1e-9);
  close(scene.itemOf(scene.build(registry, 350)).opacity, 1, 1e-9);
  close(scene.itemOf(scene.build(registry, 600)).opacity, 1, 1e-9, 'delay boundary elapsed = 0 holds from');
  close(scene.itemOf(scene.build(registry, 1100)).opacity, 0.6, 1e-9);
  const settled = scene.build(registry, 1600);
  close(scene.itemOf(settled).opacity, 0.2, 1e-9);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].runningCount, 0);

  const neg = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear -500ms' });
  const regNeg = createTransitionRegistry();
  neg.build(regNeg, 0);
  neg.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear -500ms' };
  const startNeg = neg.build(regNeg, 200);
  close(neg.itemOf(startNeg).opacity, 0.6, 1e-9, 'negative delay jumps to half progress at the change instant');
  const negTrack = regNeg.inspect(neg.node).tracks.find((t) => t.property === 'opacity');
  assert.ok(negTrack);
  assert.equal(negTrack.delayMs, -500);
  assert.equal(negTrack.startTimeMs, 200);
  close(neg.itemOf(neg.build(regNeg, 700)).opacity, 0.2, 1e-9);
});

test('M699 transition easing: ease keyword and steps() timing drive the sampled fraction', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s ease' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0, transition: 'opacity 1s ease' };
  const start = scene.build(registry, 100);
  const mid = scene.build(registry, 600);
  const expectedEase = evaluateTimingFunction('ease', 0.5);
  close(scene.itemOf(start).opacity, 1, 1e-9);
  close(scene.itemOf(mid).opacity, 1 - expectedEase, 1e-9);
  assert.ok(Math.abs(expectedEase - 0.5) > 0.05, 'ease must be distinguishable from linear');

  const steps = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s steps(2, jump-end)' });
  const regSteps = createTransitionRegistry();
  steps.build(regSteps, 0);
  steps.current.style = { bgColor: [1, 0, 0, 1], opacity: 0, transition: 'opacity 1s steps(2, jump-end)' };
  steps.build(regSteps, 0);
  close(steps.itemOf(steps.build(regSteps, 250)).opacity, 1, 1e-9, 'steps(2,jump-end) at 25% -> eased 0');
  close(steps.itemOf(steps.build(regSteps, 750)).opacity, 0.5, 1e-9, 'steps(2,jump-end) at 75% -> eased 0.5');
  const stepsSettled = steps.build(regSteps, 1000);
  close(steps.itemOf(stepsSettled).opacity, 0, 1e-9);
  assert.equal(stepsSettled[AIR_PLAN_TRANSITION_META].runningCount, 0);
});

test('M699 transition matching: all/specific lists use the last match; unmatched properties snap immediately', () => {
  const scene = singleNodeScene({
    bgColor: [1, 0, 0, 1],
    opacity: 1,
    transform: [1, 0, 0, 1, 0, 0],
    transition: 'opacity 1s linear, opacity 2s linear, background-color 1s linear',
  });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = {
    bgColor: [0, 0, 1, 1],
    opacity: 0,
    transform: [1, 0, 0, 1, 100, 0],
    transition: 'opacity 1s linear, opacity 2s linear, background-color 1s linear',
  };
  scene.build(registry, 0);
  const mid = scene.build(registry, 500);
  const item = scene.itemOf(mid);
  close(item.opacity, 1 - 0.25, 1e-9, 'last matching opacity record is 2s -> 25% at 500ms');
  closeArray(item.color, [0.5, 0, 0.5, 0.75], 1e-9, 'background-color 1s at 50% (premultiplied opaque mix) * opacity 0.75');
  close(item.matrix[4], 100, 1e-9, 'transform has no matching transition record -> snaps to target');
  const track = registry.inspect(scene.node).tracks.find((t) => t.property === 'opacity');
  assert.equal(track.durationMs, 2000);

  const all = singleNodeScene({
    bgColor: [1, 0, 0, 1],
    opacity: 1,
    transform: [1, 0, 0, 1, 0, 0],
    transition: 'all 1s linear',
  });
  const regAll = createTransitionRegistry();
  all.build(regAll, 0);
  all.current.style = {
    bgColor: [0, 0, 1, 1],
    opacity: 0.2,
    transform: [1, 0, 0, 1, 60, 0],
    transition: 'all 1s linear',
  };
  all.build(regAll, 0);
  const allMid = all.build(regAll, 500);
  const allItem = all.itemOf(allMid);
  close(allItem.opacity, 0.6, 1e-9);
  closeArray(allItem.color, [0.5, 0, 0.5, 0.6], 1e-9);
  close(allItem.matrix[4], 30, 1e-9, 'all matches transform too');
});

test('M699 structured transitions: style transitions/transitionStyle and transitionStyleOf override shorthand', () => {
  const record = { property: 'opacity', duration: 2, delay: 0, timingFunction: 'linear' };
  const normalized = normalizeStyle({ transitions: [record] });
  assert.deepEqual(normalized.transitions, [record]);
  assert.equal('transitions' in normalizeStyle({ bgColor: [0, 0, 0, 0] }), false, 'no transitions key when absent');

  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transitionStyle: { transitions: [record] } });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0, transitionStyle: { transitions: [{ ...record }] } };
  scene.build(registry, 0);
  const mid = scene.build(registry, 500);
  close(scene.itemOf(mid).opacity, 0.75, 1e-9, 'structured 2s linear at 500ms -> 25% progress');
  assert.equal(registry.inspect(scene.node).tracks[0].durationMs, 2000);

  const cbScene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const regCb = createTransitionRegistry();
  const transitionStyleOf = () => ({ transitions: [{ property: 'opacity', duration: 4, delay: 0, timingFunction: 'linear' }] });
  const buildCb = (r, t) => buildRenderPlan({
    root: cbScene.root,
    styleOf: (n) => (n === cbScene.node ? cbScene.current.style : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionRegistry: r,
    transitionTimeMs: t,
    transitionStyleOf,
  });
  buildCb(regCb, 0);
  cbScene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0, transition: 'opacity 1s linear' };
  buildCb(regCb, 0);
  const cbMid = buildCb(regCb, 500);
  close(cbScene.itemOf(cbMid).opacity, 1 - 500 / 4000, 1e-9, 'callback 4s record wins over 1s shorthand');
});

// ---------------------------------------------------------------------------
// Interruption, cancellation, restart
// ---------------------------------------------------------------------------

test('M699 transition interruption: retargets from the exact interpolated value at the interruption instant', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear' };
  scene.build(registry, 0);
  close(scene.itemOf(scene.build(registry, 500)).opacity, 0.6, 1e-9);
  // Interrupt at t=500: target becomes 1; from must be the exact 0.6 at that instant.
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' };
  const interrupted = scene.build(registry, 500);
  close(scene.itemOf(interrupted).opacity, 0.6, 1e-9, 'interruption instant keeps the interpolated value');
  const meta = interrupted[AIR_PLAN_TRANSITION_META];
  assert.equal(meta.retargetedCount, 1);
  assert.equal(meta.startedCount, 0);
  const track = registry.inspect(scene.node).tracks.find((t) => t.property === 'opacity');
  assert.ok(track);
  assert.equal(track.startTimeMs, 500);
  assert.equal(track.durationMs, 1000);
  close(track.from, 0.6, 1e-9);
  close(track.to, 1, 1e-9);
  close(scene.itemOf(scene.build(registry, 1000)).opacity, 0.8, 1e-9);
  const settled = scene.build(registry, 1500);
  close(scene.itemOf(settled).opacity, 1, 1e-9);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].runningCount, 0);
  // A later change after settling starts a fresh track from the settled value.
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0, transition: 'opacity 1s linear' };
  const fresh = scene.build(registry, 2000);
  close(scene.itemOf(fresh).opacity, 1, 1e-9, 'fresh transition starts from settled 1');
  assert.equal(fresh[AIR_PLAN_TRANSITION_META].startedCount, 1);
  assert.equal(fresh[AIR_PLAN_TRANSITION_META].retargetedCount, 0);
  close(scene.itemOf(scene.build(registry, 2500)).opacity, 0.5, 1e-9);
});

test('M699 transition cancellation: removing transition or 0s duration snaps to the new value', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear' };
  scene.build(registry, 0);
  close(scene.itemOf(scene.build(registry, 400)).opacity, 1 + (0.2 - 1) * 0.4, 1e-9);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.9, transition: 'none' };
  const cancelled = scene.build(registry, 500);
  close(scene.itemOf(cancelled).opacity, 0.9, 1e-9, 'transition removed -> jump to new value');
  assert.equal(cancelled[AIR_PLAN_TRANSITION_META].runningCount, 0);
  assert.equal(cancelled[AIR_PLAN_TRANSITION_META].trackCount, 0);
  assert.equal(cancelled[AIR_PLAN_TRANSITION_META].settledCount, 1);
  assert.equal(registry.inspect(scene.node).tracks.length, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.1, transition: 'opacity 0s linear' };
  const zero = scene.build(registry, 600);
  close(scene.itemOf(zero).opacity, 0.1, 1e-9);
  assert.equal(zero[AIR_PLAN_TRANSITION_META].runningCount, 0);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' };
  scene.build(registry, 700);
  close(scene.itemOf(scene.build(registry, 1200)).opacity, 0.55, 1e-9, 'later transition restarts from snapped 0.1');
});

// ---------------------------------------------------------------------------
// Paint property coverage
// ---------------------------------------------------------------------------

test('M699 transition colors: background-color premultiplied mixing; color reaches inherited glyphs', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'background-color 1s linear' });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = { bgColor: [0, 0, 1, 0], opacity: 1, transition: 'background-color 1s linear' };
  scene.build(registry, 0);
  const mid = scene.build(registry, 500);
  closeArray(scene.itemOf(mid).color, [1, 0, 0, 0.5], 1e-9, 'premultiplied: red@1 -> blue@0 keeps red RGB, alpha 0.5');

  const text = { nodeType: 3, nodeId: 3, textContent: 'A' };
  const root = el(1, [text]);
  let style = { color: [1, 0, 0, 1], bgColor: [0, 0, 0, 0], transition: 'color 1s linear' };
  const build = (reg, timeMs) => buildRenderPlan({
    root,
    styleOf: (n) => (n === root ? style : null),
    layoutOf: (n) => (n === root ? rect(0, 0, 50) : rect(2, 2, 10, 10)),
    fontGlyphsOf: (n) => (n === text
      ? { runs: [{ text: 'A', rect: [2, 2, 10, 10], glyphs: [{ rect: [2, 2, 10, 10], uvs: [0, 0, 0.5, 1], textureRef: 1 }] }] }
      : null),
    viewport: { width: 100, height: 100 },
    transitionRegistry: reg,
    transitionTimeMs: timeMs,
  });
  const regColor = createTransitionRegistry();
  const base = build(regColor, 0);
  closeArray(base.items.find((i) => i.nodeId === 3 && i.role === 'glyph').color, [1, 0, 0, 1], 1e-9);
  style = { color: [0, 0, 1, 1], bgColor: [0, 0, 0, 0], transition: 'color 1s linear' };
  build(regColor, 0);
  const midColor = build(regColor, 500);
  closeArray(midColor.items.find((i) => i.nodeId === 3 && i.role === 'glyph').color, [0.5, 0, 0.5, 1], 1e-9);
  const settled = build(regColor, 1000);
  closeArray(settled.items.find((i) => i.nodeId === 3 && i.role === 'glyph').color, [0, 0, 1, 1], 1e-9);
});

test('M699 transition paint properties: transform, border-width, border-color and border-radius interpolate', () => {
  const initial = {
    bgColor: [1, 1, 1, 1],
    borderWidth: 0,
    borderStyle: BORDER_STYLE.SOLID,
    borderColor: [1, 0, 0, 1],
    radius: [0, 0, 0, 0],
    transform: [1, 0, 0, 1, 0, 0],
    transition: 'transform 1s linear, border-width 1s linear, border-color 1s linear, border-radius 1s linear',
  };
  const scene = singleNodeScene(initial);
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = {
    bgColor: [1, 1, 1, 1],
    borderWidth: 10,
    borderStyle: BORDER_STYLE.SOLID,
    borderColor: [0, 0, 1, 1],
    radius: [10, 20, 30, 40],
    transform: [1, 0, 0, 1, 100, 0],
    transition: 'transform 1s linear, border-width 1s linear, border-color 1s linear, border-radius 1s linear',
  };
  scene.build(registry, 0);
  const mid = scene.build(registry, 500);
  const item = scene.itemOf(mid);
  assert.ok(item);
  close(item.borderWidth, 5, 1e-9);
  closeArray(item.borderColor, [0.5, 0, 0.5, 1], 1e-9);
  closeArray(item.radius, [5, 10, 15, 20], 1e-9);
  close(item.matrix[4], 50, 1e-9);
  close(item.matrix[5], 0, 1e-9);
  const settled = scene.build(registry, 1000);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].runningCount, 0);
  const settledItem = scene.itemOf(settled);
  close(settledItem.borderWidth, 10, 1e-9);
  // M992: settled [10,20,30,40] on the 50x50 fixture box breaches the bottom
  // edge (30+40=70 > 50), so CSS Backgrounds corner-overlap scaling f=50/70
  // applies at paint time. The transition sampler still targets the authored
  // values; the painted radius is the overlap-scaled tuple below.
  closeArray(settledItem.radius, [10 * 50 / 70, 20 * 50 / 70, 30 * 50 / 70, 40 * 50 / 70], 1e-9);
  close(settledItem.matrix[4], 100, 1e-9);
});

test('M699 transition border-style: discrete flip at eased midpoint', () => {
  const solid = {
    bgColor: [0, 0, 0, 0],
    borderWidth: 4,
    borderStyle: BORDER_STYLE.SOLID,
    borderColor: [1, 0, 0, 1],
    transition: 'border-style 1s linear',
  };
  const scene = singleNodeScene(solid);
  const registry = createTransitionRegistry();
  const hasNode = (plan) => plan.items.some((i) => i.nodeId === 2);
  assert.equal(hasNode(scene.build(registry, 0)), true);
  scene.current.style = { ...solid, borderStyle: BORDER_STYLE.NONE };
  assert.equal(hasNode(scene.build(registry, 0)), true, 'change instant still paints solid (eased 0)');
  assert.equal(hasNode(scene.build(registry, 250)), true, 'eased < 0.5 keeps from');
  assert.equal(hasNode(scene.build(registry, 750)), false, 'eased > 0.5 flips to none; no background/border item');
  const settled = scene.build(registry, 1000);
  assert.equal(hasNode(settled), false);
  assert.equal(settled[AIR_PLAN_TRANSITION_META].runningCount, 0);
});

test('M699 transition visibility: CSS visible-throughout rule with authored endpoints', () => {
  const visible = (plan) => plan.items.some((i) => i.nodeId === 2);
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], visibility: VISIBILITY.VISIBLE, transition: 'visibility 1s linear' });
  const registry = createTransitionRegistry();
  assert.equal(visible(scene.build(registry, 0)), true);
  scene.current.style = { bgColor: [1, 0, 0, 1], visibility: VISIBILITY.HIDDEN, transition: 'visibility 1s linear' };
  assert.equal(visible(scene.build(registry, 0)), true, 'start of visible->hidden');
  assert.equal(visible(scene.build(registry, 250)), true, 'visible endpoint wins strictly inside');
  assert.equal(visible(scene.build(registry, 999)), true, 'still visible before the end');
  const end = scene.build(registry, 1000);
  assert.equal(visible(end), false, 'settled hidden');
  assert.equal(end[AIR_PLAN_TRANSITION_META].runningCount, 0);

  const sceneIn = singleNodeScene({ bgColor: [1, 0, 0, 1], visibility: VISIBILITY.HIDDEN, transition: 'visibility 1s linear' });
  const regIn = createTransitionRegistry();
  assert.equal(visible(sceneIn.build(regIn, 0)), false);
  sceneIn.current.style = { bgColor: [1, 0, 0, 1], visibility: VISIBILITY.VISIBLE, transition: 'visibility 1s linear' };
  assert.equal(visible(sceneIn.build(regIn, 0)), false, 'hidden->visible at exact start stays hidden');
  assert.equal(visible(sceneIn.build(regIn, 250)), true, 'strictly inside visible endpoint wins');
  assert.equal(visible(sceneIn.build(regIn, 1000)), true);
});

test('M699 transition box-shadow: layer interpolation with padding and discrete inset flips', () => {
  const scene = singleNodeScene({
    bgColor: [1, 1, 1, 1],
    shadowRef: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
    transition: 'box-shadow 1s linear',
  });
  const registry = createTransitionRegistry();
  scene.build(registry, 0);
  scene.current.style = {
    bgColor: [1, 1, 1, 1],
    shadowRef: [{ x: 10, y: 20, blur: 4, spread: 2, color: [0, 0, 1, 0.5], inset: false }],
    transition: 'box-shadow 1s linear',
  };
  scene.build(registry, 0);
  const mid = scene.build(registry, 500);
  const shadowItem = mid.items.find((i) => i.nodeId === 2 && i.role === 'shadow');
  assert.ok(shadowItem);
  close(shadowItem.shadow.x, 5, 1e-9);
  close(shadowItem.shadow.y, 10, 1e-9);
  close(shadowItem.shadow.blur, 2, 1e-9);
  close(shadowItem.shadow.spread, 1, 1e-9);
  closeArray(shadowItem.shadow.color, [0, 0, 1 / 3, 0.75], 1e-6);
  closeArray(shadowItem.extra, [2, 1, 5, 10], 1e-6);

  const insetScene = singleNodeScene({
    bgColor: [1, 1, 1, 1],
    shadowRef: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: true }],
    transition: 'box-shadow 1s linear',
  });
  const regInset = createTransitionRegistry();
  insetScene.build(regInset, 0);
  insetScene.current.style = {
    bgColor: [1, 1, 1, 1],
    shadowRef: [{ x: 8, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
    transition: 'box-shadow 1s linear',
  };
  insetScene.build(regInset, 0);
  const early = insetScene.build(regInset, 250).items.find((i) => i.nodeId === 2 && i.role === 'shadow');
  assert.ok(early);
  assert.ok((early.flags & INSTANCE_FLAGS.INSET_SHADOW) !== 0, 'inset mismatch discrete: <0.5 stays inset');
  const late = insetScene.build(regInset, 750).items.find((i) => i.nodeId === 2 && i.role === 'shadow');
  assert.ok(late);
  assert.equal(late.flags & INSTANCE_FLAGS.INSET_SHADOW, 0, '>0.5 flips to outer');
});

test('M699 transition pseudo-elements: per-pseudo entries track independently of their origin element', () => {
  const root = el(2);
  let pseudoStyle = { bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' };
  const build = (registry, timeMs) => buildRenderPlan({
    root,
    styleOf: () => ({ bgColor: [0, 0, 0, 0], opacity: 1 }),
    layoutOf: () => rect(0, 0, 50),
    pseudoElements: [{ originNode: root, pseudo: '::before', style: pseudoStyle, layoutBox: [0, 0, 10, 10] }],
    viewport: { width: 100, height: 100 },
    transitionRegistry: registry,
    transitionTimeMs: timeMs,
  });
  const registry = createTransitionRegistry();
  const base = build(registry, 0);
  assert.ok(base.items.some((i) => i.pseudo === '::before'));
  assert.equal(registry.size, 2, 'element entry + pseudo entry');
  pseudoStyle = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear' };
  build(registry, 0);
  const mid = build(registry, 500);
  const pseudoItem = mid.items.find((i) => i.pseudo === '::before');
  assert.ok(pseudoItem);
  close(pseudoItem.opacity, 0.6, 1e-9);
  assert.equal(registry.inspect(root, '::before').tracks.length, 1);
  assert.equal(registry.inspect(root).tracks.length, 0, 'element and pseudo entries do not share tracks');
  const settled = build(registry, 1000);
  close(settled.items.find((i) => i.pseudo === '::before').opacity, 0.2, 1e-9);
  assert.equal(registry.inspect(root, '::before').tracks.length, 0);
});

test('M699 transition over animation: running transition overrides the animation sampler output', () => {
  const scene = singleNodeScene({
    bgColor: [1, 0, 0, 1],
    opacity: 1,
    animation: 'a 1s linear',
    transition: 'opacity 1s linear',
  });
  scene.node.className = 'anim';
  const resolver = makeResolver([
    {
      selector: '.anim',
      declarations: {
        'background-color': 'rgb(255, 0, 0)',
        opacity: '1',
        animation: 'a 1s linear',
        transition: 'opacity 1s linear',
      },
    },
    { selector: '.anim2', declarations: { opacity: '0.2', transition: 'opacity 1s linear' } },
  ], { a: pair({ opacity: 0.3 }, { opacity: 0.3 }) });
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  const sampling = resolverSampling(resolver, res);
  const registry = createTransitionRegistry();
  const build = (t) => {
    resolver.resolveTree(scene.root, { viewport: VP });
    return buildRenderPlan({
      root: scene.root,
      styleOf: () => null,
      layoutOf: () => rect(0, 0, 50),
      viewport: VP,
      ...sampling,
      styleRecordV2Of: (n, pseudo) => resolver.getStyleRecordV2(n, pseudo),
      styleRecordV2SideTables: () => resolver.getStyleRecordV2SideTables(),
      animationTimeMs: t,
      transitionRegistry: registry,
      transitionTimeMs: t,
    });
  };
  const base = build(100);
  close(scene.itemOf(base).opacity, 0.3, 1e-6, 'animation drives baseline (no transition change yet)');
  scene.node.className = 'anim anim2';
  const start = build(200);
  close(scene.itemOf(start).opacity, 1, 1e-9, 'transition from static 1 overrides animation 0.3 at change instant');
  const mid = build(700);
  close(scene.itemOf(mid).opacity, 0.6, 1e-6, 'transition progress 0.5 overrides animation 0.3');
});

// ---------------------------------------------------------------------------
// M684 F10: two-pass currentColor animation evaluation
// ---------------------------------------------------------------------------

test('M699 F10 two-pass currentColor: animated color resolves currentColor in border/background/shadow', () => {
  const keyframes = {
    a: pair(
      {
        color: 'rgb(255, 0, 0)',
        'border-color': 'currentColor',
        'background-color': 'currentColor',
        'box-shadow': '0px 0px 0px 0px currentColor',
      },
      {
        color: 'rgb(0, 0, 255)',
        'border-color': 'currentColor',
        'background-color': 'currentColor',
        'box-shadow': '0px 0px 0px 0px currentColor',
      },
    ),
  };
  const at = (t) => sampleAnimatedStyle({
    style: {
      color: [0, 1, 0, 1],
      borderColor: [1, 1, 1, 1],
      bgColor: [1, 1, 1, 1],
      animation: 'a 1s linear forwards',
    },
    keyframesOf: keyframes,
    timeMs: t,
  });
  const start = at(0);
  closeArray(start.color, [1, 0, 0, 1], 1e-9);
  closeArray(start.borderColor, [1, 0, 0, 1], 1e-9);
  closeArray(start.bgColor, [1, 0, 0, 1], 1e-9);
  closeArray(start.shadowRef[0].color, [1, 0, 0, 1], 1e-9);
  const mid = at(500);
  closeArray(mid.color, [0.5, 0, 0.5, 1], 1e-9);
  closeArray(mid.borderColor, [0.5, 0, 0.5, 1], 1e-9, 'border-color currentColor follows animated color');
  closeArray(mid.bgColor, [0.5, 0, 0.5, 1], 1e-9, 'background-color currentColor follows animated color');
  closeArray(mid.shadowRef[0].color, [0.5, 0, 0.5, 1], 1e-9, 'box-shadow currentColor follows animated color');
  const end = at(1000);
  closeArray(end.color, [0, 0, 1, 1], 1e-9);
  closeArray(end.borderColor, [0, 0, 1, 1], 1e-9);
  closeArray(end.bgColor, [0, 0, 1, 1], 1e-9);
  closeArray(end.shadowRef[0].color, [0, 0, 1, 1], 1e-9);

  // An animated `color` keyframe of currentColor itself resolves against the static color (no cycle).
  const cycle = {
    c: pair({ color: 'rgb(255, 0, 0)' }, { color: 'currentColor' }),
  };
  const cycleStyle = { color: [0, 1, 0, 1], animation: 'c 1s linear forwards' };
  closeArray(sampleAnimatedStyle({ style: cycleStyle, keyframesOf: cycle, timeMs: 500 }).color, [0.5, 0.5, 0, 1], 1e-9);
  closeArray(sampleAnimatedStyle({ style: cycleStyle, keyframesOf: cycle, timeMs: 1000 }).color, [0, 1, 0, 1], 1e-9);
});

test('M699 F10 two-pass currentColor under buildRenderPlan isolates animated color per node', () => {
  const nodeRed = el(2);
  const nodeBlue = el(3);
  const root = el(1, [nodeRed, nodeBlue]);
  nodeRed.className = 'red';
  nodeBlue.className = 'green';
  nodeRed.parentNode = root;
  nodeBlue.parentNode = root;
  const frames = {
    c: pair({ color: 'currentColor' }, { color: 'rgb(0, 0, 255)' }),
    b: pair({ 'border-color': 'currentColor' }, { 'border-color': 'currentColor' }),
  };
  const resolver = makeResolver([
    {
      selector: '.red',
      declarations: {
        color: 'rgb(255, 0, 0)',
        'border-color': 'rgb(0, 0, 0)',
        'border-width': '2px',
        'border-style': 'solid',
        'background-color': 'rgba(0, 0, 0, 0)',
        animation: 'c 1s linear, b 1s linear',
      },
    },
    {
      selector: '.green',
      declarations: {
        color: 'rgb(0, 255, 0)',
        'border-color': 'rgb(0, 0, 0)',
        'border-width': '2px',
        'border-style': 'solid',
        'background-color': 'rgba(0, 0, 0, 0)',
        animation: 'c 1s linear, b 1s linear',
      },
    },
  ], frames);
  const res = resolver.resolveTree(root, { viewport: VP });
  const base = { borderColor: [0, 0, 0, 1], borderWidth: 2, borderStyle: BORDER_STYLE.SOLID, bgColor: [0, 0, 0, 0], animation: 'c 1s linear, b 1s linear' };
  const styleOf = (n) => {
    if (n === nodeRed) return { ...base, color: [1, 0, 0, 1] };
    if (n === nodeBlue) return { ...base, color: [0, 1, 0, 1] };
    return { bgColor: [0, 0, 0, 0] };
  };
  const plan = buildRenderPlan({
    root,
    styleOf,
    layoutOf: () => rect(0, 0, 50),
    viewport: VP,
    ...resolverSampling(resolver, res),
    animationTimeMs: 500,
  });
  const borderRed = plan.items.find((i) => i.nodeId === 2 && i.role === 'border');
  const borderBlue = plan.items.find((i) => i.nodeId === 3 && i.role === 'border');
  assert.ok(borderRed);
  assert.ok(borderBlue);
  closeArray(borderRed.borderColor, [0.5, 0, 0.5, 1], 1e-9, 'red static -> blue animated midpoint');
  closeArray(borderBlue.borderColor, [0, 0.5, 0.5, 1], 1e-9, 'green static -> blue midpoint, isolated from node 2');
});

// ---------------------------------------------------------------------------
// Registry lifecycle / hygiene / runtime wiring
// ---------------------------------------------------------------------------

test('M699 transition registry hygiene: no registry/clock is byte-identical; lifecycle prunes/clears; inspect clones', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const legacy = scene.buildStatic();
  const registry = createTransitionRegistry();
  const noClock = buildRenderPlan({
    root: scene.root,
    styleOf: (n) => (n === scene.node ? scene.current.style : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionRegistry: registry,
  });
  assert.deepEqual(noClock, legacy);
  assert.equal(registry.size, 0, 'registry without a clock is untouched');
  assert.equal(noClock[AIR_PLAN_TRANSITION_META], undefined);
  const noRegistry = buildRenderPlan({
    root: scene.root,
    styleOf: (n) => (n === scene.node ? scene.current.style : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionTimeMs: 0,
  });
  assert.deepEqual(noRegistry, legacy);
  assert.equal(noRegistry[AIR_PLAN_TRANSITION_META], undefined);
  const ignored = buildRenderPlan({
    root: scene.root,
    styleOf: (n) => (n === scene.node ? scene.current.style : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionRegistry: { advance: 'not-a-function' },
    transitionTimeMs: 0,
  });
  assert.deepEqual(ignored, legacy, 'malformed registry opt-in is ignored');

  const root = el(1);
  const child = el(2);
  root.childNodes.push(child);
  const styleOf = (n) => (n === child ? scene.current.style : { bgColor: [1, 1, 1, 1] });
  const buildTree = (r, t) => buildRenderPlan({
    root,
    styleOf,
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionRegistry: r,
    transitionTimeMs: t,
  });
  const r2 = createTransitionRegistry();
  buildTree(r2, 0);
  assert.equal(r2.size, 2);
  root.childNodes = [];
  buildTree(r2, 50);
  assert.equal(r2.size, 2, 'registry is not auto-pruned');
  assert.equal(r2.pruneUnvisited(new Set([root])), 1);
  assert.equal(r2.size, 1);
  assert.equal(r2.inspect(child), null);
  assert.ok(r2.inspect(root));
  assert.deepEqual(r2.advance(), { overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0 });
  assert.equal(r2.pruneUnvisited(null), 0);
  const snapshot = r2.inspect(root);
  snapshot.computed.transform[0] = 99;
  snapshot.computed.color[0] = 42;
  const fresh = r2.inspect(root);
  assert.equal(fresh.computed.transform[0], 1, 'inspect returns cloned arrays');
  assert.equal(fresh.computed.color[0], 0);
  assert.equal(r2.pruneUnvisited([root]), 0);
  assert.equal(r2.pruneUnvisited(new Map([[root, true]])), 0);
  r2.clear();
  assert.equal(r2.size, 0);
  assert.equal(r2.inspect(root), null);

  const badScene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s 2s 3s' });
  const r3 = createTransitionRegistry();
  badScene.build(r3, 0);
  badScene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s 2s 3s' };
  const jumped = badScene.build(r3, 100);
  close(badScene.itemOf(jumped).opacity, 0.2, 1e-9, 'malformed shorthand -> no transition, snaps');
  assert.equal(jumped[AIR_PLAN_TRANSITION_META].runningCount, 0);

  const noneScene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'none 1s linear' });
  const r4 = createTransitionRegistry();
  noneScene.build(r4, 0);
  noneScene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'none 1s linear' };
  const nonePlan = noneScene.build(r4, 100);
  close(noneScene.itemOf(nonePlan).opacity, 0.2, 1e-9, 'transition-property none disables interpolation');
});

test('M699 transition clock: timeMs fallback and transitionStartMs origin shift track start times', () => {
  const scene = singleNodeScene({ bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' });
  const registry = createTransitionRegistry();
  const buildAt = (t) => buildRenderPlan({
    root: scene.root,
    styleOf: (n) => (n === scene.node ? scene.current.style : { bgColor: [1, 1, 1, 1] }),
    layoutOf: () => rect(0, 0, 50),
    viewport: { width: 100, height: 100 },
    transitionRegistry: registry,
    timeMs: t,
    transitionStartMs: 900,
  });
  buildAt(1000);
  scene.current.style = { bgColor: [1, 0, 0, 1], opacity: 0.2, transition: 'opacity 1s linear' };
  const start = buildAt(1100);
  close(scene.itemOf(start).opacity, 1, 1e-9);
  const track = registry.inspect(scene.node).tracks.find((t) => t.property === 'opacity');
  assert.ok(track);
  assert.equal(track.startTimeMs, 200, 'track start uses the transitionStartMs-shifted clock');
  assert.equal(start[AIR_PLAN_TRANSITION_META].timeMs, 1100);
  assert.equal(start[AIR_PLAN_TRANSITION_META].originMs, 900);
  close(scene.itemOf(buildAt(1600)).opacity, 0.6, 1e-9, 'effective elapsed 500ms at raw 1600ms');
});

function makeRuntimeScene(registry, extraDeps = {}) {
  const child = el(2);
  const root = el(1, [child]);
  const styles = new Map([
    [root, { bgColor: [1, 1, 1, 1] }],
    [child, { bgColor: [1, 0, 0, 1], opacity: 1, transition: 'opacity 1s linear' }],
  ]);
  const boxes = new Map([[root, rect(0, 0, 50)], [child, rect(5, 5, 20)]]);
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: (n) => styles.get(n) || null },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxes.get(n) || null }; } },
    renderer: { drawPlan(plan) { return { drawCalls: 1, instanceCount: plan.items.length }; } },
    composite: { composite(ctx) { frames.push(ctx.plan); } },
    viewport: { width: 100, height: 100 },
    transitionRegistry: registry,
    ...extraDeps,
  });
  return { child, root, styles, boxes, frames, runtime };
}

function opacityItem(plan, nodeId) {
  const item = plan.items.find((i) => i.nodeId === nodeId);
  return item ? item.opacity : null;
}

test('M699 runtime: renderFrame steps the transition registry and settles into clean frames', () => {
  const registry = createTransitionRegistry();
  const s = makeRuntimeScene(registry);
  assert.equal(s.runtime.init({ root: s.root }).mounted, true);
  const first = s.runtime.renderFrame(0);
  assert.equal(first.rendered, true);
  close(opacityItem(s.frames[0], 2), 1, 1e-9);
  assert.equal(s.frames[0][AIR_PLAN_TRANSITION_META].runningCount, 0);
  assert.deepEqual(s.runtime.renderFrame(50), { rendered: false, reason: 'clean' });
  s.styles.get(s.child).opacity = 0.2;
  const dirty = s.runtime.markRenderOnlyDirty();
  assert.equal(dirty.accepted, true);
  assert.equal(dirty.renderOnly, true);
  const start = s.runtime.renderFrame(100);
  assert.equal(start.rendered, true);
  close(opacityItem(s.frames[1], 2), 1, 1e-9, 'transition starts from before-change value');
  assert.equal(s.frames[1][AIR_PLAN_TRANSITION_META].startedCount, 1);
  assert.equal(s.frames[1][AIR_PLAN_TRANSITION_META].runningCount, 1);
  const mid = s.runtime.renderFrame(600);
  assert.equal(mid.rendered, true, 'running transition drives a render-only frame without dirty marks');
  close(opacityItem(s.frames[2], 2), 0.6, 1e-9);
  const settled = s.runtime.renderFrame(1100);
  assert.equal(settled.rendered, true);
  close(opacityItem(s.frames[3], 2), 0.2, 1e-9);
  assert.equal(s.frames[3][AIR_PLAN_TRANSITION_META].runningCount, 0);
  assert.deepEqual(s.runtime.renderFrame(1200), { rendered: false, reason: 'clean' });
});

test('M699 runtime: running transitions schedule follow-up frames through the host and stop after settle', () => {
  const registry = createTransitionRegistry();
  const pending = [];
  let nextHandle = 1;
  const s = makeRuntimeScene(registry, {
    requestFrame: (cb) => {
      const handle = nextHandle;
      nextHandle += 1;
      pending.push({ handle, cb });
      return handle;
    },
    cancelFrame: () => {},
  });
  const flush = (timestamp) => {
    const entry = pending.shift();
    assert.ok(entry, 'expected a scheduled frame');
    entry.cb(timestamp);
  };
  s.runtime.init({ root: s.root });
  assert.equal(pending.length, 1, 'init schedules the first frame');
  flush(0);
  assert.equal(pending.length, 0, 'settled baseline schedules no follow-up');
  s.styles.get(s.child).opacity = 0.2;
  s.runtime.markRenderOnlyDirty();
  assert.equal(pending.length, 1);
  flush(100);
  close(opacityItem(s.frames.at(-1), 2), 1, 1e-9);
  assert.equal(pending.length, 1, 'running transition schedules the next frame');
  flush(600);
  close(opacityItem(s.frames.at(-1), 2), 0.6, 1e-9);
  assert.equal(pending.length, 1, 'still running in delay/active span');
  flush(1100);
  close(opacityItem(s.frames.at(-1), 2), 0.2, 1e-9);
  assert.equal(pending.length, 0, 'settled transition stops self-scheduling');
  assert.deepEqual(s.runtime.renderFrame(1200), { rendered: false, reason: 'clean' });
});

test('M699 runtime: resolver getAnimationStyle structured transitions feed sampling; animationAutoPlay false disables drive', () => {
  const child = el(2);
  const root = el(1, [child]);
  const styles = new Map([
    [root, { bgColor: [1, 1, 1, 1] }],
    [child, { bgColor: [1, 0, 0, 1], opacity: 1 }],
  ]);
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      styleOf: (n) => styles.get(n) || null,
      getAnimationStyle: (n) => (n === child
        ? { animations: null, transitions: { property: 'opacity', duration: 2, delay: 0, timingFunction: 'linear' } }
        : null),
    },
    layoutEngine: { layoutTree() { return { layoutOf: () => rect(0, 0, 50) }; } },
    renderer: { drawPlan() { return { drawCalls: 1 }; } },
    composite: { composite(ctx) { frames.push(ctx.plan); } },
    viewport: { width: 100, height: 100 },
    transitionRegistry: createTransitionRegistry(),
    animationAutoPlay: false,
  });
  assert.equal(runtime.init({ root }).mounted, true);
  runtime.renderFrame(0);
  styles.get(child).opacity = 0.2;
  runtime.markRenderOnlyDirty();
  runtime.renderFrame(100);
  assert.equal(frames.at(-1)[AIR_PLAN_TRANSITION_META].startedCount, 1);
  close(opacityItem(frames.at(-1), 2), 1, 1e-9);
  // animationAutoPlay false disables self-scheduling: no automatic render at t=600.
  assert.deepEqual(runtime.renderFrame(600), { rendered: false, reason: 'clean' });
  runtime.markRenderOnlyDirty();
  runtime.renderFrame(600);
  close(opacityItem(frames.at(-1), 2), 0.8, 1e-9, '2s structured transition: 500ms -> 25% -> opacity 0.8');
});
