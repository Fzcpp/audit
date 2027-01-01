// M797: host-animation-sampler hot-path deallocation parity pins.
//
// Pins output parity of sample() after removing per-visit/per-frame throwaway
// allocations (pooled resolve-result scratch, inline memo lookups, cached empty
// UST1 words, pooled ANC1 pause entries, indexed loops). No wall-clock checks.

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
function opacityOf(contract, node) {
  const hit = contract.rowOf(node, null);
  assert.ok(hit && hit.row instanceof Uint32Array, 'sampled row returned');
  return f32Of(hit.row[WORD_OPACITY_VALUE]);
}

test('M797 active/settled/staggered animation records keep exact f32 sampling parity', () => {
  const tables = emptyTables();
  const nodes = Array.from({ length: 3 }, (_, i) => ({ nodeId: i + 1, nodeType: 1 }));
  const visits = nodes.map((node) => ({
    node,
    styleRecordV2: rev3Row(1),
    style: { animation: 'fade 1000ms linear both' },
  }));
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const mid = sampler.sample({ visits, tables, timeMs: 250, keyframesOf, transitions: false });
    for (const node of nodes) {
      assert.equal(opacityOf(mid, node), Math.fround(0.25), 'active midpoint opacity');
    }
    assert.deepEqual({ ...mid.animationMeta }, { count: 3, runningCount: 3, timeMs: 250 });

    const settled = sampler.sample({ visits, tables, timeMs: 1500, keyframesOf, transitions: false });
    for (const node of nodes) {
      assert.equal(opacityOf(settled, node), Math.fround(1), 'settled fill end opacity');
    }
    assert.deepEqual({ ...settled.animationMeta }, { count: 3, runningCount: 0, timeMs: 1500 });

    // Staggered: 200ms delay record starts later and samples from its own progress.
    const delayedVisits = [{
      node: nodes[0],
      styleRecordV2: rev3Row(1),
      style: { animation: 'fade 1000ms linear 200ms both' },
    }];
    const early = sampler.sample({ visits: delayedVisits, tables, timeMs: 100, keyframesOf, transitions: false });
    assert.equal(opacityOf(early, nodes[0]), Math.fround(0), 'delayed record before start');
    assert.equal(early.animationMeta.runningCount, 1, 'delayed record still running');
    const midDelay = sampler.sample({ visits: delayedVisits, tables, timeMs: 700, keyframesOf, transitions: false });
    assert.equal(opacityOf(midDelay, nodes[0]), Math.fround(0.5), 'delayed record midpoint');
  } finally {
    sampler.dispose();
  }
});

test('M797 pause entries and repeated frames stay isolated across pooled scratch reuse', () => {
  const tables = emptyTables();
  const node = { nodeId: 9, nodeType: 1 };
  const style = { animation: 'fade 1000ms linear both', animationPlayState: 'paused' };
  const visits = [{ node, styleRecordV2: rev3Row(1), style }];
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    const at = (elapsed) => sampler.sample({
      visits,
      tables,
      timeMs: 250,
      keyframesOf,
      transitions: false,
      animationPauseEntryOf: () => ({ recordElapsedMs: [elapsed] }),
    });
    const half = at(500);
    assert.equal(opacityOf(half, node), Math.fround(0.5), 'pause elapsed 500 -> 0.5');
    assert.equal(half.animationMeta.runningCount, 0, 'paused record not running');
    const start = at(0);
    assert.equal(opacityOf(start, node), Math.fround(0), 'pooled pause entry reset to 0');
    const halfAgain = at(500);
    assert.equal(opacityOf(halfAgain, node), Math.fround(0.5), 'pooled pause entry reused correctly');

    // Each frame returns fresh row objects; earlier returned rows are never mutated.
    const kept = half.rowOf(node, null).row;
    const keptWords = Array.from(kept);
    const again = at(500);
    assert.notEqual(again.rowOf(node, null).row, kept, 'fresh row identity per frame');
    assert.deepEqual(Array.from(kept), keptWords, 'earlier returned row untouched');
  } finally {
    sampler.dispose();
  }
});
