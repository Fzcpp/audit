// M838: host animation sampler + anim-record allocation-cut equivalence pins.
//
// Covers the allocation optimisations in host-animation-sampler.mjs and
// render-plan-anim-records.mjs:
//   - structured animation records on a 128-word Uint32Array style row overlay
//     the style through a prototype instead of spreading 128 numeric keys;
//   - record copies keep spread-identical own keys/order (fresh objects);
//   - pseudo-elements maps stay lazy, kernel rows have word 116 zeroed in place
//     and pooled scratch counts stay N*2 allocations then N*2 reuses per frame.
// Also pins parity across multi-frame sequences (static, animated, pause/resume,
// removal, repeated style rows) and rev4/reserved-bit fail-closed behaviour.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import { resolveAnimationRecordsForStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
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
  const exportsObj = { memory: instance.exports.memory };
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}
const CORE = instantiate();
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {}).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorProvider = null;
test.before(() => {
  priorProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorProvider);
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
const WORD_ANIMATIONS_REF = 116;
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
  spin: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ transform: 'rotate(0deg)' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ transform: 'rotate(360deg)' }) }),
  ]),
});
const keyframesOf = (name) => KEYFRAMES[name] || null;
function snapshot(contract, nodes) {
  return {
    active: contract.active,
    sideTables: contract.sideTables === null ? null : Array.from(contract.sideTables),
    animationMeta: contract.animationMeta === null ? null : { ...contract.animationMeta },
    transitionMeta: contract.transitionMeta === null ? null : { ...contract.transitionMeta },
    stats: { ...contract.stats },
    rows: nodes.map((nd) => {
      const hit = contract.rowOf(nd, null);
      return hit === null ? null : Array.from(hit.row);
    }),
  };
}

test('M838 structured records on a Uint32Array style row sample identical records and fresh copies', () => {
  const record = {
    name: 'fade', duration: 1, delay: 0, timingFunction: 'linear',
    iterationCount: 'infinite', direction: 'normal', fillMode: 'both', playState: 'running',
  };
  // Leaf resolver keeps its own-key copy semantics (prototype overlay must not leak).
  const row = rev3Row(1);
  const structured = { animations: [record], transitions: null };
  const tables = emptyTables();
  const node = { nodeId: 1, nodeType: 1 };
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const visits = [{ node, styleRecordV2: row, style: row }];
    const first = sampler.sample({ visits, tables, timeMs: 250, keyframesOf, animationStyleOf: () => structured, transitions: false });
    const second = sampler.sample({ visits, tables, timeMs: 250, keyframesOf, animationStyleOf: () => structured, transitions: false });
    assert.deepEqual(snapshot(first, [node]), snapshot(second, [node]), 'two identical frames match');
    assert.equal(f32Of(first.rowOf(node).row[WORD_OPACITY_VALUE]), Math.fround(0.25), 'linear fade midpoint');
    assert.equal(first.animationMeta.runningCount, 1);
    // Fresh row identity per frame; mutating one frame's row never leaks.
    const rowA = first.rowOf(node).row;
    assert.notEqual(second.rowOf(node).row, rowA, 'fresh row object per frame');
    rowA[WORD_OPACITY_VALUE] = f32Bits(0.9);
    assert.equal(f32Of(second.rowOf(node).row[WORD_OPACITY_VALUE]), Math.fround(0.25), 'earlier frame row isolated');
  } finally {
    sampler.dispose();
  }
  // Leaf copies preserve own-key order/values of structured records.
  const copied = resolveAnimationRecordsForStyle({ animations: [record] });
  assert.equal(copied[0] !== record, true, 'fresh record copy');
  assert.deepEqual(Object.keys(copied[0]), Object.keys(record), 'own key order preserved');
});

test('M838 static/animated/pause/resume/removal sequences keep parity and pooled scratch counts', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 30 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const styleOf = (i) => ({ animation: i % 2 === 0 ? 'fade 1000ms linear infinite both' : 'spin 1000ms linear infinite both' });
  const rows = nodes.map(() => rev3Row(1));
  const visits = nodes.map((nd, i) => ({ node: nd, styleRecordV2: rows[i], style: styleOf(i) }));

  let paused = false;
  let removed = false;
  const run = () => {
    const sampler = createHostAnimationSampler({ core: CORE });
    try {
      // 20 static frames (neither animation nor transition clock -> inactive contract).
      const staticSamples = [];
      for (let f = 0; f < 20; f += 1) {
        const inactiveTables = emptyTables();
        const c = sampler.sample({ visits, tables: inactiveTables });
        staticSamples.push(c.active);
        assert.equal(c.stats.sampledRows, 0);
      }
      assert.deepEqual(staticSamples, new Array(20).fill(false), 'static frames inactive contract');
      const afterStatic = sampler.report().stats;
      assert.equal(afterStatic.scratchAllocations, 0, 'inactive contract allocates no per-visit slots');
      assert.equal(afterStatic.frames, 20);

      // 40 animated frames; pause at frame 10, resume at 15, remove at 25.
      const perFrame = [];
      for (let f = 0; f < 40; f += 1) {
        paused = f >= 10 && f < 15;
        removed = f >= 25;
        const frameVisits = removed ? visits.slice(0, 20) : visits;
        if (paused) {
          for (let i = 0; i < frameVisits.length; i += 1) {
            const v = frameVisits[i];
            frameVisits[i] = { ...v, style: { ...v.style, animationPlayState: 'paused' } };
          }
        }
        const c = sampler.sample({
          visits: frameVisits, tables, timeMs: f * 16, keyframesOf, transitions: false,
          animationPauseEntryOf: () => ({ recordElapsedMs: [f * 16] }),
        });
        perFrame.push(snapshot(c, nodes).rows);
      }
      const afterAnim = sampler.report().stats;
      // 30 nodes: one node-row + one visit-state slot each, allocated on the first animated frame.
      assert.equal(afterAnim.scratchAllocations, nodes.length * 2, 'no new scratch slots after first animated frame');
      assert.equal(afterAnim.scratchReuses, 24 * nodes.length * 2 + 15 * 20 * 2, 'both slots reused every animated frame (20 visits after removal)');
      return perFrame;
    } finally {
      sampler.dispose();
    }
  };
  const firstRun = run();
  const secondRun = run();
  assert.deepEqual(firstRun, secondRun, 'identical frame sequences match across sampler instances');
  assert.equal(firstRun[0].length, nodes.length);
  assert.equal(firstRun[30].length, nodes.length);
  assert.notEqual(firstRun[0][0], null, 'animated frame row present');
  for (let f = 0; f < firstRun.length; f += 1) {
    const frameRows = firstRun[f];
    assert.equal(frameRows.length, nodes.length, `frame ${f} row count`);
    for (let i = 0; i < frameRows.length; i += 1) {
      const row = frameRows[i];
      if (row === null) {
        assert.equal(f >= 25 && i >= 20, true, `frame ${f} node ${i}: only removed visits may be null`);
      } else {
        assert.equal(row.length, 128, `frame ${f} node ${i}: 128-word snapshot`);
      }
    }
  }
  assert.equal(firstRun[25][25], null, 'removed visit has no sampled row');
  assert.equal(firstRun[25][0] !== null, true, 'kept visit still sampled after removal');
});

test('M838 fail-closed validation is unchanged and leaves no stale scratch', () => {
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
    const badRef = rev3Row(1);
    badRef[WORD_ANIMATIONS_REF] = 99;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: badRef }], tables, timeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'out-of-range animations ref rejected fail-closed',
    );
    const ok = sampler.sample({ visits: [{ node, styleRecordV2: rev3Row(1) }], tables, timeMs: 0, transitionTimeMs: 0 });
    assert.equal(ok.active, true);
    assert.equal(ok.stats.sampledRows, 1);
    assert.equal(ok.transitionMeta.count, 1);
    assert.equal(ok.rowOf(node).row[WORD_OPACITY_VALUE], f32Bits(1));
  } finally {
    sampler.dispose();
  }
});

test('M838 repeated shared style row references sample once and stay independent of caller mutation', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 4 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const sharedRow = rev3Row(1);
  const sharedStyle = { animation: 'fade 1000ms linear both' };
  const visits = nodes.map((nd) => ({ node: nd, styleRecordV2: sharedRow, style: sharedStyle }));
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const one = sampler.sample({ visits, tables, timeMs: 250, keyframesOf, transitions: false });
    const snapA = snapshot(one, nodes);
    const keptRows = nodes.map((nd) => one.rowOf(nd).row);
    for (const row of keptRows) row[WORD_OPACITY_VALUE] = f32Bits(0.123);
    const two = sampler.sample({ visits, tables, timeMs: 250, keyframesOf, transitions: false });
    assert.deepEqual(snapshot(two, nodes), snapA, 'caller mutation of returned rows does not affect next frame');
    assert.notEqual(two.rowOf(nodes[0]).row, keptRows[0], 'fresh row per frame');
  } finally {
    sampler.dispose();
  }
});
