import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createTransitionRegistryOracle,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const WASM_MODULE = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));

const TIMING_EXPORT = 'air_style_value_evaluate_timing_function';
const VALUE_SLOT_ACCESSORS = new Set([
  'air_style_value_abi_version',
  'air_style_value_error_code',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
]);

function wrapExports(instanceExports, counts) {
  let lastErrorCode = 0;
  const out = { memory: instanceExports.memory };
  for (const key of Object.keys(instanceExports)) {
    if (key === 'memory') continue;
    const raw = instanceExports[key];
    if (typeof raw !== 'function') {
      out[key] = raw;
      continue;
    }
    out[key] = (...args) => {
      if (key === TIMING_EXPORT) counts.timing += 1;
      const status = raw(...args);
      if (key.startsWith('air_style_value_') && !VALUE_SLOT_ACCESSORS.has(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  out.air_style_value_error_code = () => lastErrorCode;
  return out;
}

function makeAdapter(counts = null) {
  const instanceExports = new WebAssembly.Instance(WASM_MODULE, {}).exports;
  const exportsTable = counts ? wrapExports(instanceExports, counts) : instanceExports;
  return createValueCoreAdapter({ exports: exportsTable, memory: instanceExports.memory });
}

const ADAPTER_A = makeAdapter();
let priorProvider = null;
test.before(() => {
  priorProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => ADAPTER_A);
});
test.after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

function withProvider(adapter, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const VIEWPORT = { width: 800, height: 600 };
const ROOT_FONT_SIZE = 16;
const TIMES = [0, 0, 120, 240, 240, 360, 480, 500, 600, 750, 1000, 1000, 1250, 1500];

function makeKeyframes() {
  return new Map([
    ['pulse', [
      { offset: 0, declarations: { opacity: '0', transform: 'translateX(0px)', color: 'rgb(10, 20, 30)', 'background-color': 'rgba(255, 0, 0, 1)' } },
      { offset: 0.4, declarations: { opacity: '0.8', 'animation-timing-function': 'ease-out' } },
      { offset: 1, declarations: { opacity: '0.25', transform: 'translateX(100px)', color: 'rgb(200, 100, 50)', 'background-color': 'rgba(0, 0, 255, 0.5)' } },
    ]],
    ['frame', [
      { offset: 0, declarations: { 'border-width': '2px', 'border-radius': '4px', 'border-style': 'solid', visibility: 'hidden', 'box-shadow': '0px 0px 0px 0px rgb(0, 0, 0)' } },
      { offset: 0.5, declarations: { 'border-width': '6px', 'border-radius': '12px', 'border-style': 'dashed', visibility: 'visible', 'box-shadow': '4px 6px 8px 2px rgba(0, 0, 0, 0.5)' } },
      { offset: 1, declarations: { 'border-width': 'thin', 'border-radius': '0px', 'border-style': 'none', visibility: 'visible', 'box-shadow': '0px 0px 0px 0px rgb(0, 0, 0)' } },
    ]],
    ['shadowed', [
      { offset: 0, declarations: { 'text-shadow': '0px 0px 0px rgb(0, 0, 0)' } },
      { offset: 1, declarations: { 'text-shadow': '2px 3px 4px rgb(10, 20, 30)' } },
    ]],
    ['spin', [
      { offset: 0, declarations: { transform: 'rotate(0deg)', 'animation-timing-function': 'steps(4, jump-start)' } },
      { offset: 1, declarations: { transform: 'rotate(90deg)' } },
    ]],
    ['stepsy', [
      { offset: 0, declarations: { opacity: '1', 'animation-timing-function': 'steps(2, jump-start)' } },
      { offset: 0.5, declarations: { opacity: '0.2', 'animation-timing-function': 'steps(3, jump-end)' } },
      { offset: 1, declarations: { opacity: '1' } },
    ]],
  ]);
}

const NODES = [
  { label: 'pulse-infinite', style: { animation: 'pulse 1s ease-in-out infinite', fontSize: 16 } },
  { label: 'pulse-alternate', style: { animation: 'pulse 2s linear 0.25s 2 alternate both', fontSize: 20 } },
  { label: 'frame', style: { animation: 'frame 1s linear infinite', fontSize: 16 } },
  { label: 'shadowed', style: { animation: 'shadowed 1s linear infinite', fontSize: 16 } },
  { label: 'spin', style: { animation: 'spin 1s linear infinite', fontSize: 16 } },
  { label: 'stepsy', style: { animation: 'stepsy 1s linear infinite', fontSize: 16 } },
  {
    label: 'structured',
    style: {
      animations: [
        { name: 'pulse', duration: 1, delay: 0.1, iterationCount: 'infinite', direction: 'alternate', fillMode: 'both', timingFunction: 'ease-in', playState: 'running' },
        { name: 'shadowed', duration: 0.5, iterationCount: 2, timingFunction: 'linear', playState: 'running' },
      ],
      fontSize: 16,
    },
  },
  { label: 'paused', style: { animation: 'pulse 1s linear infinite', animationPlayState: 'paused', fontSize: 16 } },
];

function sampleFrame(node, frames, timeMs, stopsMemo) {
  const input = {
    style: node.style,
    keyframesOf: frames,
    timeMs,
    viewport: VIEWPORT,
    rootFontSize: ROOT_FONT_SIZE,
  };
  if (stopsMemo) input.__stopsMemo = stopsMemo;
  return sampleAnimatedStyle(input);
}

function computedBase(overrides = {}) {
  return {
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
    ...overrides,
  };
}

const TRANSITION_RECORDS = [
  { property: 'all', duration: 0.4, delay: 0, timingFunction: 'ease' },
];

test('multi-node multi-track warm sampling equals per-frame cold sampling', () => {
  const warmFrames = makeKeyframes();
  const warmMemo = new Map();
  const warm = [];
  for (const timeMs of TIMES) {
    for (const node of NODES) {
      warm.push(sampleFrame(node, warmFrames, timeMs, warmMemo));
    }
  }
  let index = 0;
  for (const timeMs of TIMES) {
    for (const node of NODES) {
      const cold = sampleFrame(node, makeKeyframes(), timeMs, null);
      assert.deepEqual(warm[index], cold, `${node.label}@${timeMs}ms warm vs cold`);
      index += 1;
    }
  }
  const pulseNode = NODES[0];
  assert.ok(warm[0] && warm[0].opacity === 0, 'pulse starts at opacity 0');
  const mid = sampleFrame(pulseNode, warmFrames, 240, warmMemo);
  assert.ok(mid && typeof mid.opacity === 'number' && mid.opacity > 0 && mid.opacity < 1, 'pulse mid opacity animated');
});

test('tampering with one sampled frame does not pollute subsequent frames', () => {
  const frames = makeKeyframes();
  const memo = new Map();

  const frameNode = NODES[2];
  const first = sampleFrame(frameNode, frames, 240, memo);
  assert.ok(first && Array.isArray(first.shadowRef) && first.shadowRef.length > 0);
  first.borderWidth = -9;
  first.borderWidths[0] = -7;
  first.radius[0] = -1;
  first.shadowRef[0].x = 999;
  first.shadowRef[0].color[0] = 123;
  first.shadowRef.push({ x: 1, y: 1, blur: 1, spread: 0, color: [0, 0, 0, 1], inset: false });
  const second = sampleFrame(frameNode, frames, 240, memo);
  const coldFrame = sampleFrame(frameNode, frames, 240, null);
  assert.deepEqual(second, coldFrame, 'frame node after tamper');
  assert.ok(second.borderWidth > 0 && second.borderWidth !== -9, 'tampered scalar not reused');

  const pulseNode = NODES[0];
  const p1 = sampleFrame(pulseNode, frames, 240, memo);
  assert.ok(p1 && Array.isArray(p1.transform) && Array.isArray(p1.color) && Array.isArray(p1.bgColor));
  p1.transform[4] = -1000;
  p1.color[0] = -5;
  p1.bgColor[3] = -1;
  const p2 = sampleFrame(pulseNode, frames, 240, memo);
  assert.deepEqual(p2, sampleFrame(pulseNode, frames, 240, null), 'pulse node after tamper');

  const shadowNode = NODES[3];
  const s1 = sampleFrame(shadowNode, frames, 500, memo);
  assert.ok(s1 && Array.isArray(s1.textShadowRef) && s1.textShadowRef.length > 0);
  s1.textShadowRef[0].x = 55;
  s1.textShadowRef[0].color[0] = 77;
  const s2 = sampleFrame(shadowNode, frames, 500, memo);
  assert.deepEqual(s2, sampleFrame(shadowNode, frames, 500, null), 'text shadow node after tamper');
});

test('transition registry warm frames equal cold replay from scratch', () => {
  const nodeA = { id: 'A' };
  const nodeB = { id: 'B' };
  const nodeC = { id: 'C' };
  const base = computedBase();
  const changed = computedBase({
    opacity: 0.2,
    transform: [2, 0, 0, 2, 10, 20],
    color: [1, 0, 0, 1],
    borderWidth: 4,
    radius: [2, 2, 2, 2],
    shadow: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
  });
  const retargeted = computedBase({
    opacity: 0.7,
    transform: [1.5, 0, 0, 1.5, 30, 5],
    borderWidth: 1,
    visibility: 1,
  });
  const steps = [
    { node: nodeA, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 0 },
    { node: nodeB, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 0 },
    { node: nodeA, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 100 },
    { node: nodeB, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 100 },
    { node: nodeA, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 300 },
    { node: nodeB, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 300 },
    { node: nodeA, computed: retargeted, transitionRecords: TRANSITION_RECORDS, timeMs: 350 },
    { node: nodeB, computed: retargeted, transitionRecords: TRANSITION_RECORDS, timeMs: 350 },
    { node: nodeA, computed: retargeted, transitionRecords: TRANSITION_RECORDS, timeMs: 600 },
    { node: nodeC, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 600 },
    { node: nodeA, computed: retargeted, transitionRecords: TRANSITION_RECORDS, timeMs: 900 },
    { node: nodeC, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 900 },
  ];
  const warmRegistry = createTransitionRegistryOracle();
  for (let i = 0; i < steps.length; i += 1) {
    const warm = warmRegistry.advance(steps[i]);
    const coldRegistry = createTransitionRegistryOracle();
    let cold = null;
    for (let j = 0; j <= i; j += 1) cold = coldRegistry.advance(steps[j]);
    assert.deepEqual(warm, cold, `step ${i} warm vs cold replay`);
  }
});

test('tampering with transition overrides and inspect output does not pollute later frames', () => {
  const node = { id: 'T' };
  const base = computedBase();
  const changed = computedBase({
    opacity: 0.2,
    transform: [2, 0, 0, 2, 10, 20],
    color: [1, 0, 0, 1],
    borderWidth: 4,
    radius: [2, 2, 2, 2],
    shadow: [{ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 1], inset: false }],
  });
  const steps = [
    { node, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 0 },
    { node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 100 },
    { node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 300 },
    { node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 600 },
  ];
  const warmRegistry = createTransitionRegistryOracle();
  warmRegistry.advance(steps[0]);
  warmRegistry.advance(steps[1]);
  const tampered = warmRegistry.advance(steps[2]);
  assert.ok(tampered.overrides && tampered.overrides.transform && tampered.overrides.radius && tampered.overrides.shadow);
  tampered.overrides.opacity = 42;
  tampered.overrides.transform[0] = 999;
  tampered.overrides.color[0] = -7;
  tampered.overrides.radius.push(123);
  tampered.overrides.shadow[0].color[0] = 88;
  const inspected = warmRegistry.inspect(node);
  assert.ok(inspected && inspected.computed && inspected.tracks.length > 0);
  inspected.computed.transform[0] = -5;
  inspected.tracks[0].from = [0, 0, 0, 0, 0, 0];
  const next = warmRegistry.advance(steps[3]);
  const coldRegistry = createTransitionRegistryOracle();
  let cold = null;
  for (const step of steps) cold = coldRegistry.advance(step);
  assert.deepEqual(next, cold, 'transition frame after tamper matches cold replay');
});

test('transition timing evaluation is memoized per frame within one bound adapter', () => {
  const counts = { timing: 0 };
  const adapter = makeAdapter(counts);
  withProvider(adapter, () => {
    const registry = createTransitionRegistryOracle();
    const nodes = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const base = computedBase();
    const changed = computedBase({
      opacity: 0.2,
      transform: [2, 0, 0, 2, 10, 20],
      color: [1, 0, 0, 1],
      borderWidth: 4,
      radius: [2, 2, 2, 2],
    });
    for (const node of nodes) registry.advance({ node, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 0 });
    for (const node of nodes) registry.advance({ node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 100 });
    assert.equal(counts.timing, 0, 'starting tracks sample at elapsed 0 without easing');
    for (const node of nodes) registry.advance({ node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 300 });
    assert.equal(counts.timing, 1, '3 nodes x 5 tracks at identical progress share one easing evaluation');
    for (const node of nodes) registry.advance({ node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 400 });
    assert.equal(counts.timing, 2, 'next frame adds one new progress evaluation');
  });
});

test('easing memo is isolated per bound adapter instance', () => {
  const countsA = { timing: 0 };
  const countsB = { timing: 0 };
  const adapterA = makeAdapter(countsA);
  const adapterB = makeAdapter(countsB);
  const run = () => {
    const registry = createTransitionRegistryOracle();
    const node = { id: 'swap' };
    const base = computedBase();
    const changed = computedBase({ opacity: 0.1 });
    registry.advance({ node, computed: base, transitionRecords: TRANSITION_RECORDS, timeMs: 0 });
    registry.advance({ node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 100 });
    return registry.advance({ node, computed: changed, transitionRecords: TRANSITION_RECORDS, timeMs: 300 });
  };
  const first = withProvider(adapterA, run);
  assert.equal(countsA.timing, 1);
  assert.equal(countsB.timing, 0);
  const second = withProvider(adapterB, run);
  assert.equal(countsA.timing, 1, 'adapter A is not re-invoked after swap');
  assert.equal(countsB.timing, 1, 'adapter B computes its own easing rather than reusing A memo');
  assert.deepEqual(second, first);
});

test('animation sampling easing evaluations are shared across kinds with identical segment progress', () => {
  const counts = { timing: 0 };
  const adapter = makeAdapter(counts);
  withProvider(adapter, () => {
    const frames = makeKeyframes();
    const node = NODES[0];
    const first = sampleFrame(node, frames, 250, null);
    assert.ok(first && typeof first.opacity === 'number');
    const afterFirst = counts.timing;
    assert.equal(afterFirst, 2, 'one evaluation per distinct (timing, segment progress) pair');
    const second = sampleFrame(node, frames, 250, null);
    assert.deepEqual(second, first);
    assert.equal(counts.timing, afterFirst, 'repeated identical sample reuses cached easing');
  });
});
