import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluateTimingFunction } from '../../src/air-style/values.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  buildRenderPlan,
  getAnimKernelAdapter,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

const VP = { width: 400, height: 300 };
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

const FADE_FRAMES = [
  { offset: 0, declarations: { opacity: '0' } },
  { offset: 1, declarations: { opacity: '1' } },
];
const FRAMES_BY_NAME = new Map([['fade', FADE_FRAMES]]);

function fadeStyle(animation) {
  return { opacity: 0.3, animation };
}

test('M655 paused: record freezes at the clock origin regardless of time', () => {
  for (const timeMs of [0, 1, 1000, 5000, 60000]) {
    const paused = sampleAnimatedStyle({
      style: fadeStyle('fade 2s linear paused'),
      keyframesOf: FRAMES_BY_NAME,
      timeMs,
    });
    assert.ok(paused, `paused at ${timeMs}ms must yield the frozen origin value`);
    close(paused.opacity, 0, 1e-6, `paused stays at the origin at ${timeMs}ms`);
  }
  const running = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1000,
  });
  assert.ok(running);
  close(running.opacity, 0.5, 1e-6, 'running control advances to the midpoint');
  // Uppercase token normalizes to the same play state.
  const upper = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear PAUSED'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1000,
  });
  assert.ok(upper);
  close(upper.opacity, 0);
});

test('M655 paused: delay and fill still apply at the frozen origin', () => {
  const backwards = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear 1s backwards paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 500,
  });
  assert.ok(backwards, 'fill backwards shows the directed start while paused in the delay');
  close(backwards.opacity, 0);
  const noFill = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear 1s paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 500,
  });
  assert.equal(noFill, null, 'fill none before the delay yields nothing even when paused');
  const afterDelay = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear 1s paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1500,
  });
  assert.equal(afterDelay, null, 'frozen at the origin, the delay never elapses: still fill-none nothing');
  const backwardsLater = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear 1s backwards paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1500,
  });
  assert.ok(backwardsLater);
  close(backwardsLater.opacity, 0, 1e-6, 'fill backwards holds the directed start at any later clock time');
});

test('M655 paused: direction applies to the frozen value; negative delay pre-advances it', () => {
  const reversed = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear reverse paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1000,
  });
  assert.ok(reversed);
  close(reversed.opacity, 1, 1e-6, 'reverse + paused freezes at the directed origin (end)');
  const negativeDelay = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear -0.5s paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1000,
  });
  assert.ok(negativeDelay);
  close(negativeDelay.opacity, 0.25, 1e-6, 'negative delay shifts the frozen origin 0.5s into the run');
  const zeroDuration = sampleAnimatedStyle({
    style: fadeStyle('fade 0s linear forwards paused'),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1000,
  });
  assert.ok(zeroDuration);
  close(zeroDuration.opacity, 1, 1e-6, 'zero-duration forwards holds the end value while paused');
});

test('M655 paused: freeze is per record when animations compose', () => {
  const frames = new Map([
    ['fade', FADE_FRAMES],
    ['half', [
      { offset: 0, declarations: { opacity: '0.8' } },
      { offset: 1, declarations: { opacity: '0.8' } },
    ]],
  ]);
  const pausedLast = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear, half 2s linear paused'),
    keyframesOf: frames,
    timeMs: 1000,
  });
  assert.ok(pausedLast);
  close(pausedLast.opacity, 0.8, 1e-6, 'later paused record wins with its constant value');
  const pausedFirst = sampleAnimatedStyle({
    style: fadeStyle('half 2s linear paused, fade 2s linear'),
    keyframesOf: frames,
    timeMs: 1000,
  });
  assert.ok(pausedFirst);
  close(pausedFirst.opacity, 0.5, 1e-6, 'later running record overrides the frozen earlier one');
  const pausedWins = sampleAnimatedStyle({
    style: fadeStyle('fade 2s linear, fade 2s linear paused'),
    keyframesOf: frames,
    timeMs: 1000,
  });
  assert.ok(pausedWins);
  close(pausedWins.opacity, 0, 1e-6, 'later paused copy of the same name freezes over the running one');
});

const PULSE_KF_TIMING = new Map([['pulse', [
  { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'ease-in' } },
  { offset: 0.5, declarations: { opacity: '1' } },
  { offset: 1, declarations: { opacity: '0' } },
]]]);

test('M655 per-keyframe timing: block timing eases its outgoing segment', () => {
  const eased = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'pulse 2s linear' },
    keyframesOf: PULSE_KF_TIMING,
    timeMs: 500,
  });
  assert.ok(eased);
  close(eased.opacity, evaluateTimingFunction('ease-in', 0.5), 1e-9, 'first segment uses the 0% block timing');
  assert.ok(eased.opacity < 0.5, 'ease-in first half stays below the linear midpoint');
  const secondSegment = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'pulse 2s linear' },
    keyframesOf: PULSE_KF_TIMING,
    timeMs: 1500,
  });
  assert.ok(secondSegment);
  close(secondSegment.opacity, 0.5, 1e-6, 'the 50% block carries no timing, so segment two stays linear');
});

test('M655 per-keyframe timing: second-segment block, inert `to` timing, invalid fallback', () => {
  const secondBlock = new Map([['pulse', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 0.5, declarations: { opacity: '1', 'animation-timing-function': 'ease-in' } },
    { offset: 1, declarations: { opacity: '0' } },
  ]]]);
  const seg2 = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'pulse 2s linear' },
    keyframesOf: secondBlock,
    timeMs: 1500,
  });
  assert.ok(seg2);
  close(seg2.opacity, 1 - evaluateTimingFunction('ease-in', 0.5), 1e-9, 'second segment uses the 50% block timing');
  const toBlock = new Map([['pulse', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 0.5, declarations: { opacity: '1' } },
    { offset: 1, declarations: { opacity: '0', 'animation-timing-function': 'ease-in' } },
  ]]]);
  for (const timeMs of [500, 1500]) {
    const inert = sampleAnimatedStyle({
      style: { opacity: 0.3, animation: 'pulse 2s linear' },
      keyframesOf: toBlock,
      timeMs,
    });
    assert.ok(inert);
    close(inert.opacity, 0.5, 1e-6, `timing on the final keyframe is inert at ${timeMs}ms`);
  }
  const invalid = new Map([['pulse', [
    { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'not-a-timing' } },
    { offset: 0.5, declarations: { opacity: '1' } },
    { offset: 1, declarations: { opacity: '0' } },
  ]]]);
  const fallback = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'pulse 2s linear' },
    keyframesOf: invalid,
    timeMs: 500,
  });
  assert.ok(fallback);
  close(fallback.opacity, 0.5, 1e-6, 'invalid keyframe timing falls back to the animation-level function');
});

test('M655 easing range: cubic-bezier overshoot and undershoot reach transform', () => {
  const slide = new Map([['slide', [
    { offset: 0, declarations: { transform: 'translateX(0px)' } },
    { offset: 1, declarations: { transform: 'translateX(100px)' } },
  ]]]);
  const over = (timeMs, timing) => sampleAnimatedStyle({
    style: { opacity: 1, animation: `slide 1s ${timing}` },
    keyframesOf: slide,
    timeMs,
  });
  const peak = over(420, 'cubic-bezier(0.2, 1.6, 0.4, 1)');
  assert.ok(peak);
  assert.ok(peak.transform[4] > 105, `overshoot exceeds the end value mid-flight, got ${peak.transform[4]}`);
  const late = over(900, 'cubic-bezier(0.2, 1.6, 0.4, 1)');
  assert.ok(late);
  assert.ok(late.transform[4] > 100 && late.transform[4] < peak.transform[4], 'curve settles back toward the end value');
  const noFill = over(5000, 'cubic-bezier(0.2, 1.6, 0.4, 1)');
  assert.equal(noFill, null, 'fill none past the final iteration yields no override');
  const settled = sampleAnimatedStyle({
    style: { opacity: 1, animation: 'slide 1s cubic-bezier(0.2, 1.6, 0.4, 1) forwards' },
    keyframesOf: slide,
    timeMs: 5000,
  });
  assert.ok(settled);
  close(settled.transform[4], 100, 1e-6, 'forwards fill settles exactly on the end value');
  const under = over(90, 'cubic-bezier(0.2, -0.5, 0.4, 1)');
  assert.ok(under);
  assert.ok(under.transform[4] < -5, `undershoot dips below the start value, got ${under.transform[4]}`);
});

test('M655 easing range: opacity mix still clamps its own channel', () => {
  const mid = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'fade 1s cubic-bezier(0.2, 1.6, 0.4, 1)' },
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 420,
  });
  assert.ok(mid);
  close(mid.opacity, 1, 1e-9, 'overshoot past 1 clamps at the opacity channel');
  const early = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'fade 1s cubic-bezier(0.2, 1.6, 0.4, 1)' },
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 100,
  });
  assert.ok(early);
  close(early.opacity, evaluateTimingFunction('cubic-bezier(0.2, 1.6, 0.4, 1)', 0.1), 1e-9);
});

test('M655 steps: jump-start first jump applies at t=0, jump-end stays at the start', () => {
  const jumpStart = { opacity: 0.3, animation: 'fade 1s steps(2, jump-start)' };
  const atZero = sampleAnimatedStyle({ style: jumpStart, keyframesOf: FRAMES_BY_NAME, timeMs: 0 });
  assert.ok(atZero);
  close(atZero.opacity, 0.5, 1e-9, 'jump-start yields its first jump at progress 0');
  const beforeHalf = sampleAnimatedStyle({ style: jumpStart, keyframesOf: FRAMES_BY_NAME, timeMs: 499 });
  assert.ok(beforeHalf);
  close(beforeHalf.opacity, 0.5, 1e-9);
  const atHalf = sampleAnimatedStyle({ style: jumpStart, keyframesOf: FRAMES_BY_NAME, timeMs: 500 });
  assert.ok(atHalf);
  close(atHalf.opacity, 1, 1e-9, 'jump-start reaches the end value at the second step');
  const jumpEndZero = sampleAnimatedStyle({
    style: { opacity: 0.3, animation: 'fade 1s steps(2)' },
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 0,
  });
  assert.ok(jumpEndZero);
  close(jumpEndZero.opacity, 0, 1e-9, 'jump-end control holds the authored value at progress 0');
  const kfLinear = new Map([['fade', [
    { offset: 0, declarations: { opacity: '0', 'animation-timing-function': 'linear' } },
    { offset: 1, declarations: { opacity: '1' } },
  ]]]);
  const overridden = sampleAnimatedStyle({
    style: jumpStart,
    keyframesOf: kfLinear,
    timeMs: 0,
  });
  assert.ok(overridden);
  close(overridden.opacity, 0, 1e-9, 'a keyframe linear timing beats the global jump-start at t=0');
});

function makeScene(styleOverrides = {}) {
  const child = { nodeId: 2, tagName: 'DIV', className: 'child', childNodes: [], parentNode: null };
  const root = { nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [child], parentNode: null };
  child.parentNode = root;
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 0, 1, 1], opacity: 1, ...styleOverrides }],
  ]);
  return {
    root,
    child,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
  };
}

function boxItemsFor(plan, nodeId) {
  return plan.items.filter((item) => item.nodeId === nodeId && item.role === 'background');
}

test('M655 buildRenderPlan: paused freezes element and pseudo opacity across clocks', () => {
  const scene = makeScene({ animation: 'fade 2s linear paused' });
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'fade 2s linear paused' },
    },
    {
      selector: '.child::before',
      declarations: {
        content: '""',
        'background-color': 'rgb(0, 255, 0)',
        opacity: '1',
        animation: 'fade 2s linear paused',
      },
    },
  ], FRAMES_BY_NAME);
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  resolver.resolvePseudo(scene.child, '::before', { viewport: VP });
  const sampling = resolverSampling(resolver, res);
  const early = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...sampling,
    animationTimeMs: 1000,
  });
  const late = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...sampling,
    animationTimeMs: 5000,
  });
  close(boxItemsFor(early, 2)[0].opacity, 0, 1e-9, 'paused element frozen at the origin');
  assert.deepEqual(late, early, 'paused plans do not advance with the clock');
  const pseudoPlan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...sampling,
    animationTimeMs: 1500,
    pseudoElements: new Map([[scene.child, [{
      pseudo: '::before',
      style: { bgColor: [0, 1, 0, 1], opacity: 1, animation: 'fade 2s linear paused' },
      layoutBox: { x: 10, y: 10, width: 40, height: 20 },
    }]]]),
  });
  const pseudoItems = pseudoPlan.items.filter((item) => item.pseudo === '::before');
  assert.ok(pseudoItems.length > 0, 'pseudo box paints');
  for (const item of pseudoItems) {
    close(item.opacity, 0, 1e-9, 'paused pseudo frozen at the origin');
  }
});

test('M655 runtime: paused animation stays frozen end to end across frames', () => {
  const child = { nodeId: 2, tagName: 'DIV', className: 'child', childNodes: [], parentNode: null };
  const root = { nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [child], parentNode: null };
  child.parentNode = root;
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'fade 2s linear paused' },
    },
  ], FRAMES_BY_NAME);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  const drawn = [];
  const previousAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(realAdapter());
  try {
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: resolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
      keyframesOf: FRAMES_BY_NAME,
      renderer: {
        drawPlan(plan) {
          drawn.push(plan);
          return { drawCalls: 1, textureUploads: 0 };
        },
      },
    });
    runtime.init({ root });
    const first = runtime.renderFrame(500);
    assert.equal(first.rendered, true);
    close(drawn[drawn.length - 1].items.find((item) => item.nodeId === 2).opacity, 0, 1e-9);
    runtime.handleDirty(child);
    const second = runtime.renderFrame(1500);
    assert.equal(second.rendered, true);
    close(
      drawn[drawn.length - 1].items.find((item) => item.nodeId === 2).opacity,
      0,
      1e-9,
      'paused opacity does not advance between frames (teeth: dropping the freeze reddens this)',
    );
    runtime.stop();
  } finally {
    setAnimKernelAdapter(previousAdapter);
  }
});
