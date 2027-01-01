// M471: host-animation-sampler per-frame allocation + empty transition walk.
//
// `sample()` used to run the full kernel transition walk whenever `timeMs` was
// finite, even for pages with no transition records at all. The sampler now
// drops the TRANSITIONS sample flag while the frame has no transition records
// and the session's transition registry has never held a track, and reuses
// per-frame scratch containers instead of allocating them every frame.
//
// Pins:
//   - a frame with `timeMs` but zero transition records returns the exact
//     slow-path contract (fields, counters, stats flags and sampled rows);
//   - repeated identical frames stay numerically stable and never alias a
//     returned row into later frames;
//   - providers are queried exactly once per visit per frame (no amplification
//     across frames);
//   - adding a transition to a visit updates the very next frame;
//   - fail-closed row validation still runs on the empty-transition shortcut.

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

test('M471 empty-transition frame matches the slow-path contract and rows', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 8 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const row = rev3Row(1);
  const visits = nodes.map((node) => ({ node, styleRecordV2: row, style: {} }));
  const fast = createHostAnimationSampler({ core: CORE });
  const slow = createHostAnimationSampler({ core: CORE });
  try {
    // Prime the slow sampler with one transition record so its persistent
    // transition registry is live and the measured frame runs the full
    // transition walk. Node 9001 is absent from the measured frame, so it
    // only affects the registry, not the sampled rows or counters.
    slow.sample({
      visits: [{
        node: { nodeId: 9001, nodeType: 1 },
        styleRecordV2: rev3Row(1),
        style: { transition: 'opacity 400ms linear' },
      }],
      tables,
      timeMs: 0,
    });
    const fastOut = fast.sample({ visits, tables, timeMs: 100 });
    const slowOut = slow.sample({ visits, tables, timeMs: 100 });
    assert.deepEqual(snapshot(fastOut, nodes), snapshot(slowOut, nodes), 'shortcut frame equals slow-path frame');
    assert.equal(fastOut.active, true);
    assert.equal(fastOut.sideTables, null);
    assert.equal(fastOut.animationMeta, null);
    assert.deepEqual(fastOut.transitionMeta, {
      count: nodes.length,
      runningCount: 0,
      trackCount: 0,
      startedCount: 0,
      retargetedCount: 0,
      settledCount: 0,
      timeMs: 100,
      originMs: 0,
    });
    assert.deepEqual(fastOut.stats, {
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
    const hit = fastOut.rowOf(nodes[0]);
    assert.ok(hit && hit.row instanceof Uint32Array, 'sampled row returned');
    assert.equal(hit.row.length, 128);
    assert.equal(hit.row[STYLE_V2_WORD.SCHEMA_REV], 3);
    assert.equal(hit.row[WORD_OPACITY_VALUE], f32Bits(1));
    assert.equal(
      hit.row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      'rev3 extras bit preserved',
    );
    assert.equal(fastOut.rowOf(nodes[0], '::before'), null, 'missing pseudo visit stays null');
  } finally {
    fast.dispose();
    slow.dispose();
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

test('M471 adding a transition to a visit updates the next frame', () => {
  const tables = emptyTables();
  const node = { nodeId: 11, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const quiet = sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(1), style: {} }],
      tables,
      timeMs: 0,
    });
    assert.equal(quiet.transitionMeta.count, 1);
    assert.equal(quiet.transitionMeta.runningCount, 0);
    assert.equal(quiet.transitionMeta.trackCount, 0);
    assert.ok(Math.abs(f32Of(quiet.rowOf(node).row[WORD_OPACITY_VALUE]) - 1) < 1e-6, 'quiet opacity 1');

    const frame = (timeMs, opacity, style) => sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(opacity), style }],
      tables,
      timeMs,
    });
    // Transition style appears: the next frame registers the baseline track.
    const baseline = frame(0, 1, { transition: 'opacity 400ms linear' });
    assert.equal(baseline.transitionMeta.count, 1);
    assert.ok(Math.abs(f32Of(baseline.rowOf(node).row[WORD_OPACITY_VALUE]) - 1) < 1e-6, 'baseline opacity 1');

    const started = frame(100, 0.2, { transition: 'opacity 400ms linear' });
    assert.equal(started.transitionMeta.count, 1);
    assert.ok(started.transitionMeta.trackCount >= 1, 'transition track registered on the next frame');
    assert.ok(
      Math.abs(f32Of(started.rowOf(node).row[WORD_OPACITY_VALUE]) - 1) < 1e-6,
      'change frame paints before-change value',
    );

    const mid = frame(300, 0.2, { transition: 'opacity 400ms linear' });
    assert.ok(mid.transitionMeta.runningCount >= 1, 'mid-transition frame reports a running transition');
    const midOpacity = f32Of(mid.rowOf(node).row[WORD_OPACITY_VALUE]);
    assert.ok(Math.abs(midOpacity - 0.6) < 1e-5, `mid opacity ${midOpacity}`);

    const settled = frame(700, 0.2, { transition: 'opacity 400ms linear' });
    assert.equal(settled.transitionMeta.runningCount, 0);
    assert.ok(
      Math.abs(f32Of(settled.rowOf(node).row[WORD_OPACITY_VALUE]) - 0.2) < 1e-6,
      'settled opacity 0.2',
    );
  } finally {
    sampler.dispose();
  }
});

test('M471 empty-transition shortcut keeps fail-closed row validation', () => {
  const tables = emptyTables();
  const node = { nodeId: 3, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const rev4 = rev3Row(1);
    rev4[STYLE_V2_WORD.SCHEMA_REV] = 4;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: rev4 }], tables, timeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev4 row rejected on the shortcut path',
    );
    const badBit = rev3Row(1);
    badBit[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = (1 << 21) | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: badBit }], tables, timeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev3 reserved bit 21 rejected on the shortcut path',
    );
    // A failed frame must not leave stale scratch state for the next sample.
    const ok = sampler.sample({ visits: [{ node, styleRecordV2: rev3Row(1) }], tables, timeMs: 0 });
    assert.equal(ok.active, true);
    assert.equal(ok.stats.sampledRows, 1);
    assert.equal(ok.transitionMeta.count, 1);
    assert.equal(ok.transitionMeta.runningCount, 0);
  } finally {
    sampler.dispose();
  }
});
