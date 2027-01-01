// M627: host-animation-sampler hot-path memoization regression pins.
//
// `sample()` now memoizes pure string/object-keyed parse results across
// frames and visits:
//   - shorthand animation/transition strings resolve once (value-core
//     shorthand + easing parsing) and are shared as frozen record lists;
//   - the synthesized UST1 animations document persists while the base side
//     tables are unchanged and synthesized row entries are cached by record
//     value;
//   - row word-116 animations decode is cached per row identity (word 116 /
//     tables checked);
//   - the KEY1 keyframes blob is cached by the referenced name-set signature.
//
// Pins:
//   - linear / ease / ease-in / ease-out / ease-in-out / cubic-bezier and
//     steps() shorthand easings sample exact f32 values at t = 0 / 0.25 / 0.5 /
//     0.75 / 1;
//   - a multi-frame loop matches independent per-frame sampler instances
//     exactly (no persistent cache drift);
//   - shared frozen shorthand records never leak mutable state between visits,
//     frames or samplers (play-state override memo key separation, distinct
//     easings in one frame, mutated returned rows isolated, keyframes lookup
//     change invalidates the KEY1 cache).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const CORE = instantiate();
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE.exports,
  memory: CORE.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) {
  f32Scratch[0] = Math.fround(v);
  return u32Scratch[0] >>> 0;
}
function f32Of(bits) {
  u32Scratch[0] = bits >>> 0;
  return f32Scratch[0];
}

const WORD_OPACITY_KIND = 83;
const WORD_OPACITY_VALUE = 84;

function rev3Row(opacity = 1) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[1] = STYLE_V2_ENUM.display.block;
  row[92] = f32Bits(1);
  row[WORD_OPACITY_KIND] = 1;
  row[WORD_OPACITY_VALUE] = f32Bits(opacity);
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  return row;
}

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

const KEYFRAMES = Object.freeze({
  fade: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
  ]),
});
function keyframesOf(name) {
  return KEYFRAMES[name] || null;
}

const SAMPLE_TIMES = [0, 0.25, 0.5, 0.75, 1];
const SAMPLE_MS = [0, 250, 500, 750, 1000];

// Expected opacity (linear interpolation of the fade keyframes weighted by the
// easing curve) as exact f32 bits produced by the anim kernel core.
const EASING_CASES = [
  ['linear', [0, 0.25, 0.5, 0.75, 1]],
  ['ease', [0, 0.40851059556007385, 0.8024033904075623, 0.9604589939117432, 1]],
  ['ease-in', [0, 0.09346465021371841, 0.3153568208217621, 0.6218618750572205, 1]],
  ['ease-out', [0, 0.37813812494277954, 0.6846432089805603, 0.9065353274345398, 1]],
  ['ease-in-out', [0, 0.12916192412376404, 0.5, 0.8708380460739136, 1]],
  ['cubic-bezier(0.4, 0, 0.2, 1)', [0, 0.23658734560012817, 0.7755613327026367, 0.9593677520751953, 1]],
  ['steps(4, end)', [0, 0.25, 0.5, 0.75, 1]],
  ['steps(4, start)', [0.25, 0.5, 0.75, 1, 1]],
  ['steps(4, jump-none)', [0, 0.3333333432674408, 0.6666666865348816, 1, 1]],
  ['steps(2, jump-both)', [0.3333333432674408, 0.3333333432674408, 0.6666666865348816, 0.6666666865348816, 1]],
];

function sampleOpacity(sampler, node, tables, animation, timeMs, extra = {}) {
  const style = { animation };
  if (extra.playState !== undefined) style.animationPlayState = extra.playState;
  const contract = sampler.sample({
    visits: [{ node, styleRecordV2: rev3Row(1), style }],
    tables,
    timeMs,
    keyframesOf,
    transitions: false,
  });
  const hit = contract.rowOf(node);
  assert.ok(hit && hit.row instanceof Uint32Array, 'sampled row returned');
  return {
    opacityBits: hit.row[WORD_OPACITY_VALUE] >>> 0,
    opacity: f32Of(hit.row[WORD_OPACITY_VALUE]),
    runningCount: contract.animationMeta ? contract.animationMeta.runningCount : null,
    count: contract.animationMeta ? contract.animationMeta.count : 0,
  };
}

test('M627 linear/ease/cubic-bezier/steps shorthand easings sample exact f32 values', () => {
  for (const [easing, expected] of EASING_CASES) {
    const tables = emptyTables();
    const node = { nodeId: 1, nodeType: 1 };
    const sampler = createHostAnimationSampler({ core: CORE });
    try {
      const got = SAMPLE_MS.map((timeMs) => sampleOpacity(sampler, node, tables, `fade 1000ms ${easing} both`, timeMs));
      got.forEach((sample, i) => {
        assert.equal(sample.opacityBits, f32Bits(expected[i]), `${easing} t=${SAMPLE_TIMES[i]} bits`);
        assert.equal(sample.opacity, Math.fround(expected[i]), `${easing} t=${SAMPLE_TIMES[i]} value`);
      });
      assert.deepEqual(got.map((g) => g.runningCount), [1, 1, 1, 1, 0], `${easing} runningCount`);
      assert.deepEqual(got.map((g) => g.count), [1, 1, 1, 1, 1], `${easing} count`);
    } finally {
      sampler.dispose();
    }
  }
});

test('M627 looping frames matches independent per-frame sampler instances exactly', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 4 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  for (const [easing] of EASING_CASES) {
    const loopSampler = createHostAnimationSampler({ core: CORE });
    try {
      for (let rep = 0; rep < 2; rep += 1) {
        SAMPLE_MS.forEach((timeMs, step) => {
          const looped = nodes.map((node) => sampleOpacity(
            loopSampler, node, tables, `fade 1000ms ${easing} both`, timeMs,
          ));
          const fresh = createHostAnimationSampler({ core: CORE });
          try {
            const independent = nodes.map((node) => sampleOpacity(
              fresh, node, tables, `fade 1000ms ${easing} both`, timeMs,
            ));
            assert.deepEqual(looped, independent, `${easing} t=${SAMPLE_TIMES[step]} rep=${rep} loop vs independent`);
          } finally {
            fresh.dispose();
          }
        });
      }
    } finally {
      loopSampler.dispose();
    }
  }
});

test('M627 shared memoized shorthand records do not leak mutable state across visits or frames', () => {
  const tables = emptyTables();
  const nodeA = { nodeId: 1, nodeType: 1 };
  const nodeB = { nodeId: 2, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const styleA = { animation: 'fade 1000ms linear both' };
    const styleB = { animation: 'fade 1000ms ease both' };
    // Two distinct easings for the same shorthand keyframe in one frame must
    // stay independent even though the base records were memoized.
    const frame = sampler.sample({
      visits: [
        { node: nodeA, styleRecordV2: rev3Row(1), style: styleA },
        { node: nodeB, styleRecordV2: rev3Row(1), style: styleB },
      ],
      tables,
      timeMs: 250,
      keyframesOf,
      transitions: false,
    });
    const rowA = frame.rowOf(nodeA).row;
    const rowB = frame.rowOf(nodeB).row;
    assert.equal(f32Of(rowA[WORD_OPACITY_VALUE]), Math.fround(0.25));
    assert.equal(f32Of(rowB[WORD_OPACITY_VALUE]), Math.fround(0.40851059556007385));
    assert.equal(frame.animationMeta.runningCount, 2);

    // Caller mutation of a returned row must not touch the next frame's output.
    rowA[WORD_OPACITY_VALUE] = f32Bits(0.123);
    const next = sampleOpacity(sampler, nodeA, tables, 'fade 1000ms linear both', 250);
    assert.equal(next.opacity, Math.fround(0.25), 'next frame row unaffected by caller mutation');

    // Frames keep returning fresh row objects.
    const one = sampleOpacity(sampler, nodeA, tables, 'fade 1000ms linear both', 250);
    const two = sampleOpacity(sampler, nodeA, tables, 'fade 1000ms linear both', 250);
    assert.deepEqual(one, two);
  } finally {
    sampler.dispose();
  }
});

test('M627 play-state override memo keys stay separated from the base shorthand', () => {
  const tables = emptyTables();
  const node = { nodeId: 5, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const running = sampleOpacity(sampler, node, tables, 'fade 1000ms linear both', 250);
    assert.equal(running.runningCount, 1);
    assert.equal(running.opacity, Math.fround(0.25));

    const pausedStyle = { animation: 'fade 1000ms linear both', animationPlayState: 'paused' };
    const pausedContract = sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(1), style: pausedStyle }],
      tables,
      timeMs: 250,
      keyframesOf,
      transitions: false,
    });
    assert.equal(pausedContract.animationMeta.runningCount, 0, 'paused override not collapsed into running memo');
    assert.equal(pausedContract.animationMeta.count, 1);
    const pausedRow = pausedContract.rowOf(node).row;
    // Paused records without a runtime pause entry sample at elapsed 0 (opacity 0).
    assert.equal(f32Of(pausedRow[WORD_OPACITY_VALUE]), 0, 'paused samples at elapsed 0');

    const stillRunning = sampleOpacity(sampler, node, tables, 'fade 1000ms linear both', 250);
    assert.equal(stillRunning.runningCount, 1, 'running shorthand unaffected by paused memo entry');
  } finally {
    sampler.dispose();
  }
});

test('M627 transition shorthand memo stays per-string and keyframes lookup changes invalidate KEY1', () => {
  const tables = emptyTables();
  const node = { nodeId: 7, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const transitionStyle = { transition: 'opacity 400ms linear' };
    const frame = (timeMs, opacity, style) => {
      const contract = sampler.sample({
        visits: [{ node, styleRecordV2: rev3Row(opacity), style }],
        tables,
        timeMs,
      });
      return f32Of(contract.rowOf(node).row[WORD_OPACITY_VALUE]);
    };
    // Quiet frame seeds the registry baseline (opacity 1).
    assert.ok(Math.abs(frame(0, 1, {}) - 1) < 1e-6, 'quiet frame opacity 1');
    assert.ok(Math.abs(frame(100, 0.2, transitionStyle) - 1) < 1e-6, 'transition starts from before-change value');
    assert.ok(Math.abs(frame(300, 0.2, transitionStyle) - 0.6) < 1e-5, 'transition midway');
    assert.ok(Math.abs(frame(650, 0.2, transitionStyle) - 0.2) < 1e-6, 'transition settled');

    // Changing the keyframes lookup identity resets the KEY1 cache: a lookup
    // that returns no frames for `fade` must sample no running animation.
    const emptyLookup = () => null;
    const contract = sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(1), style: { animation: 'fade 1000ms linear both' } }],
      tables,
      timeMs: 250,
      keyframesOf: emptyLookup,
      transitions: false,
    });
    assert.equal(contract.animationMeta.runningCount, 0, 'KEY1 cache invalidated with lookup identity');
  } finally {
    sampler.dispose();
  }
});
