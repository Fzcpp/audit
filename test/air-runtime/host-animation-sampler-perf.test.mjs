// M471: host-animation-sampler per-frame allocation reduction.
//
// `sample()` used to allocate fresh temporary containers on every frame
// (viewport literal, rows / kernelRows / nodeRows / visitStates / pauseElapsed
// arrays, a keyframe-name Set, per-visit node + state objects, a `{ transitions }`
// wrapper). Those internal containers are now pooled on the sampler instance and
// reused across frames; the returned contract still owns fresh per-frame maps
// and fresh kernel output rows.
//
// An earlier revision also dropped the kernel TRANSITIONS sample flag on frames
// with no transition records. That was reverted: the anim kernel's transition
// registry is session-persistent state, and `registry.advance` seeds/refreshes
// the per-(node_id, pseudo) computed baseline on every frame even when the frame
// has no transition records. Skipping quiet frames silently dropped a transition
// introduced after a quiet frame.
//
// Pins:
//   - the review's 3-frame A/B repro: quiet frame -> frame that adds a
//     transition and changes opacity -> later frame; the transition must start
//     and interpolate exactly as on the base revision;
//   - quiet frames with changing computed values keep refreshing the registry
//     baseline before a transition is introduced;
//   - TRANSITIONS is passed to the kernel on every frame while the transition
//     channel is active, including frames with no transition records;
//   - repeated identical frames are numerically stable and never alias a
//     returned row into later frames;
//   - providers are queried once per visit per frame;
//   - pooled scratch objects are allocated once per visit slot and reused on
//     later frames;
//   - fail-closed row validation is unaffected.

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
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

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

function opacityOf(contract, node) {
  const hit = contract.rowOf(node, null);
  assert.ok(hit && hit.row instanceof Uint32Array, 'sampled row returned');
  return f32Of(hit.row[WORD_OPACITY_VALUE]);
}

function snapshot(contract, nodes) {
  return {
    active: contract.active,
    sideTables: contract.sideTables === null ? null : Array.from(contract.sideTables),
    animationMeta: contract.animationMeta,
    transitionMeta: contract.transitionMeta,
    stats: contract.stats,
    rows: nodes.map((node) => {
      const hit = contract.rowOf(node, null);
      return hit === null ? null : Array.from(hit.row);
    }),
  };
}

// Captures the flags word handed to `air_anim_sample` so the test can assert the
// TRANSITIONS bit is never dropped for a stateful session.
function instrumentedCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const real = instance.exports;
  const sampleFlags = [];
  const exportsObj = { memory: real.memory };
  for (const key of Object.keys(real)) {
    if (key === 'memory') continue;
    exportsObj[key] = key === 'air_anim_sample'
      ? (...args) => {
        sampleFlags.push(args[6]);
        return real[key](...args);
      }
      : real[key];
  }
  return { core: { exports: exportsObj, memory: real.memory }, sampleFlags };
}

test('M471 quiet frame -> transition + property change starts and interpolates (review 3-frame repro)', () => {
  const tables = emptyTables();
  const node = { nodeId: 11, nodeType: 1 };
  const { core, sampleFlags } = instrumentedCore();
  const sampler = createHostAnimationSampler({ core });
  try {
    const frame = (timeMs, opacity, style) => sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(opacity), style }],
      tables,
      timeMs,
    });

    // Frame 0: quiet, no transition record. Must still advance the kernel
    // registry so the baseline entry is seeded.
    const f0 = frame(0, 1, {});
    assert.ok(Math.abs(opacityOf(f0, node) - 1) < 1e-6, 'f0 opacity 1');
    assert.equal(f0.transitionMeta.count, 1);
    assert.equal(f0.transitionMeta.runningCount, 0);
    assert.equal(f0.transitionMeta.trackCount, 0);
    assert.equal(f0.transitionMeta.startedCount, 0);

    // Frame 1: transition appears and opacity changes 1 -> 0.2 in the same
    // frame. Base behaviour: paints the before-change value (1) and starts the
    // transition track.
    const f1 = frame(100, 0.2, { transition: 'opacity 400ms linear' });
    assert.ok(Math.abs(opacityOf(f1, node) - 1) < 1e-6, `f1 opacity before-change 1, got ${opacityOf(f1, node)}`);
    assert.equal(f1.transitionMeta.count, 1);
    assert.equal(f1.transitionMeta.runningCount, 1, 'f1 runningCount 1');
    assert.equal(f1.transitionMeta.trackCount, 1, 'f1 trackCount 1');
    assert.equal(f1.transitionMeta.startedCount, 1, 'f1 startedCount 1');
    assert.equal(f1.transitionMeta.retargetedCount, 0);
    assert.equal(f1.transitionMeta.settledCount, 0);
    assert.equal(f1.stats.flags, 14, 'stats.flags keeps the logical channel mask');

    // Frame 2: 200ms into a 400ms transition => halfway between 1 and 0.2.
    const f2 = frame(300, 0.2, { transition: 'opacity 400ms linear' });
    assert.ok(Math.abs(opacityOf(f2, node) - 0.6) < 1e-5, `f2 opacity 0.6, got ${opacityOf(f2, node)}`);
    assert.equal(f2.transitionMeta.runningCount, 1, 'f2 runningCount 1');
    assert.equal(f2.transitionMeta.trackCount, 1, 'f2 trackCount 1');
    assert.equal(f2.transitionMeta.startedCount, 0);
    assert.equal(f2.transitionMeta.settledCount, 0);

    // Every sampled frame must carry the TRANSITIONS bit (1 << 1) plus CONTEXT
    // | METADATA (12), the quiet frame included. The adapter's session-creation
    // capability probe (flags 8, no CONTEXT bit) is filtered out.
    const frameFlags = sampleFlags.filter((flags) => (flags & 4) !== 0);
    assert.deepEqual(frameFlags, [14, 14, 14], 'kernel sample flags per frame');
    assert.ok(frameFlags.every((flags) => (flags & 2) !== 0), 'TRANSITIONS bit kept on every frame');
  } finally {
    sampler.dispose();
  }
});

test('M471 quiet frames with changing computed values refresh the registry baseline before a transition', () => {
  const tables = emptyTables();
  const node = { nodeId: 11, nodeType: 1 };
  const transitionStyle = { transition: 'opacity 400ms linear' };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const frame = (timeMs, opacity, style) => sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(opacity), style }],
      tables,
      timeMs,
    });

    // Quiet frames with changing computed values (1 -> 0.8 -> 0.5), no
    // transition record yet: each must update the registry baseline.
    const q0 = frame(0, 1, {});
    const q1 = frame(50, 0.8, {});
    const q2 = frame(100, 0.5, {});
    assert.ok(Math.abs(opacityOf(q0, node) - 1) < 1e-6, 'q0 opacity 1');
    assert.ok(Math.abs(opacityOf(q1, node) - 0.8) < 1e-6, 'q1 opacity 0.8');
    assert.ok(Math.abs(opacityOf(q2, node) - 0.5) < 1e-6, 'q2 opacity 0.5');
    for (const quiet of [q0, q1, q2]) {
      assert.equal(quiet.transitionMeta.runningCount, 0);
      assert.equal(quiet.transitionMeta.trackCount, 0);
      assert.equal(quiet.transitionMeta.startedCount, 0);
    }

    // Transition appears with opacity 0.5 -> 0.2: the diff must run against the
    // last quiet computed value (0.5), not a stale earlier baseline.
    const t1 = frame(150, 0.2, transitionStyle);
    assert.ok(Math.abs(opacityOf(t1, node) - 0.5) < 1e-6, `t1 opacity 0.5, got ${opacityOf(t1, node)}`);
    assert.equal(t1.transitionMeta.runningCount, 1);
    assert.equal(t1.transitionMeta.startedCount, 1);
    assert.equal(t1.transitionMeta.trackCount, 1);
    assert.equal(t1.transitionMeta.settledCount, 0);

    // 200ms into a 400ms transition 0.5 -> 0.2 => 0.35.
    const t2 = frame(350, 0.2, transitionStyle);
    assert.ok(Math.abs(opacityOf(t2, node) - 0.35) < 1e-5, `t2 opacity 0.35, got ${opacityOf(t2, node)}`);
    assert.equal(t2.transitionMeta.runningCount, 1);
    assert.equal(t2.transitionMeta.startedCount, 0);
    assert.equal(t2.transitionMeta.trackCount, 1);

    // Settled at 0.2.
    const t3 = frame(650, 0.2, transitionStyle);
    assert.ok(Math.abs(opacityOf(t3, node) - 0.2) < 1e-6, `t3 opacity 0.2, got ${opacityOf(t3, node)}`);
    assert.equal(t3.transitionMeta.runningCount, 0);
    assert.equal(t3.transitionMeta.trackCount, 0);
    assert.equal(t3.transitionMeta.settledCount, 1);
  } finally {
    sampler.dispose();
  }
});

test('M471 empty-transition frame keeps the full slow-path contract and rows', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 8 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const row = rev3Row(1);
  const visits = nodes.map((node) => ({ node, styleRecordV2: row, style: {} }));
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const out = sampler.sample({ visits, tables, timeMs: 100 });
    assert.equal(out.active, true);
    assert.equal(out.sideTables, null);
    assert.equal(out.animationMeta, null);
    assert.deepEqual(out.transitionMeta, {
      count: nodes.length,
      runningCount: 0,
      trackCount: 0,
      startedCount: 0,
      retargetedCount: 0,
      settledCount: 0,
      timeMs: 100,
      originMs: 0,
    });
    assert.deepEqual(out.stats, {
      sampledRows: nodes.length,
      overridesApplied: 0,
      metadataAvailable: 1,
      animationMetaPresent: 0,
      transitionMetaPresent: 1,
      synthesizedRows: 0,
      flags: 14,
      timeMs: 100,
      startMs: 0,
    });
    const hit = out.rowOf(nodes[0]);
    assert.ok(hit && hit.row instanceof Uint32Array, 'sampled row returned');
    assert.equal(hit.row.length, 128);
    assert.equal(hit.row[STYLE_V2_WORD.SCHEMA_REV], 3);
    assert.equal(hit.row[WORD_OPACITY_VALUE], f32Bits(1));
    assert.equal(
      hit.row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      'rev3 extras bit preserved',
    );
    assert.equal(out.rowOf(nodes[0], '::before'), null, 'missing pseudo visit stays null');
  } finally {
    sampler.dispose();
  }
});

test('M471 repeated identical frames are stable and never alias returned rows', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 4 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const row = rev3Row(1);
  const visits = nodes.map((node) => ({ node, styleRecordV2: row, style: {} }));
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const input = { visits, tables, timeMs: 250 };
    const first = sampler.sample(input);
    const firstSnapshot = snapshot(first, nodes);
    const keptRow = first.rowOf(nodes[0]).row;
    const keptWords = Array.from(keptRow);
    for (let f = 0; f < 5; f += 1) {
      const out = sampler.sample(input);
      assert.deepEqual(snapshot(out, nodes), firstSnapshot, `frame ${f} matches frame 0`);
      assert.deepEqual(Array.from(keptRow), keptWords, `frame ${f} does not mutate the earlier returned row`);
    }
  } finally {
    sampler.dispose();
  }
});

test('M471 providers are queried exactly once per visit per frame', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 6 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const row = rev3Row(1);
  const visits = nodes.map((node) => ({ node, styleRecordV2: row, style: {} }));
  let animationCalls = 0;
  let transitionCalls = 0;
  const animationStyleOf = () => {
    animationCalls += 1;
    return null;
  };
  const transitionStyleOf = () => {
    transitionCalls += 1;
    return null;
  };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const frames = 6;
    let firstOut = null;
    for (let f = 0; f < frames; f += 1) {
      const out = sampler.sample({
        visits,
        tables,
        timeMs: 100 + f * 16,
        keyframesOf: () => null,
        animationStyleOf,
        transitionStyleOf,
      });
      if (f === 0) firstOut = out;
      assert.equal(animationCalls, (f + 1) * nodes.length, `frame ${f}: one animationStyleOf query per visit`);
      assert.equal(transitionCalls, (f + 1) * nodes.length, `frame ${f}: one transitionStyleOf query per visit`);
      assert.equal(out.transitionMeta.count, nodes.length);
    }
    assert.equal(firstOut.transitionMeta.runningCount, 0);
    assert.equal(firstOut.transitionMeta.trackCount, 0);
    assert.equal(firstOut.animationMeta, null);
  } finally {
    sampler.dispose();
  }
});

test('M471 pooled per-visit scratch is allocated once and reused on later frames', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 6 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const row = rev3Row(1);
  const visits = nodes.map((node) => ({ node, styleRecordV2: row, style: {} }));
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const first = sampler.sample({ visits, tables, timeMs: 0 });
    const afterFirst = sampler.report().stats;
    // 6 node-row slots + 6 visit-state slots allocated on the first frame.
    assert.equal(afterFirst.scratchAllocations, nodes.length * 2, 'one allocation per visit slot');
    assert.equal(afterFirst.scratchReuses, 0, 'nothing reused on the first frame');
    assert.equal(first.stats.sampledRows, nodes.length);

    const frames = 5;
    for (let f = 1; f <= frames; f += 1) {
      const out = sampler.sample({ visits, tables, timeMs: f * 16 });
      assert.equal(out.stats.sampledRows, nodes.length);
    }
    const afterFrames = sampler.report().stats;
    assert.equal(afterFrames.scratchAllocations, nodes.length * 2, 'no new scratch objects after the first frame');
    assert.equal(afterFrames.scratchReuses, nodes.length * 2 * frames, 'both slots reused every later frame');
    assert.equal(afterFrames.frames, frames + 1);
  } finally {
    sampler.dispose();
  }
});

test('M471 fail-closed row validation is unaffected by scratch reuse', () => {
  const tables = emptyTables();
  const node = { nodeId: 3, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const rev4 = rev3Row(1);
    rev4[STYLE_V2_WORD.SCHEMA_REV] = 4;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: rev4 }], tables, timeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev4 row rejected',
    );
    const badBit = rev3Row(1);
    badBit[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = (1 << 21) | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: badBit }], tables, timeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev3 reserved bit 21 rejected',
    );
    // A failed frame must not leave stale scratch state for the next sample.
    const ok = sampler.sample({ visits: [{ node, styleRecordV2: rev3Row(1) }], tables, timeMs: 0 });
    assert.equal(ok.active, true);
    assert.equal(ok.stats.sampledRows, 1);
    assert.equal(ok.transitionMeta.count, 1);
    assert.equal(ok.transitionMeta.runningCount, 0);
    assert.equal(ok.rowOf(node).row[WORD_OPACITY_VALUE], f32Bits(1));
  } finally {
    sampler.dispose();
  }
});
