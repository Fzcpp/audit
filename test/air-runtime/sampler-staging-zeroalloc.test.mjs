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
import { createAnimKernelAdapter, packUst1SideTables } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';

function opacityOfRow(r) {
  return f32Of(r[WORD_OPACITY_VALUE]);
}

test('zeroalloc sampler keeps element and ::before rowOf entries isolated on the same node', () => {
  const tables = emptyTables();
  const node = { nodeId: 77, nodeType: 1 };
  const kf = {
    fade: KEYFRAMES.fade,
    fadeSlow: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }],
  };
  const kfOf = (n) => kf[n] || null;
  const visits = [
    { node, pseudo: null, styleRecordV2: rev3Row(1), style: { animation: 'fade 1000ms linear both' } },
    { node, pseudo: '::before', styleRecordV2: rev3Row(1), style: { animation: 'fadeSlow 2000ms linear both' } },
  ];
  const sampler = createHostAnimationSampler({ core: CORE });
  try {
    for (const t of [0, 200, 500, 800]) {
      const c = sampler.sample({ visits, tables, timeMs: t, keyframesOf: kfOf, transitions: false });
      const elRow = c.rowOf(node, null);
      const beRow = c.rowOf(node, '::before');
      const afterRow = c.rowOf(node, '::after');
      assert.ok(elRow && beRow, 'both element and ::before sampled rows present');
      assert.equal(afterRow, null, 'unvisited ::after returns null');
      assert.ok(Math.abs(opacityOfRow(elRow.row) - t / 1000) < 1e-4, 'element opacity at ' + t + ': ' + opacityOfRow(elRow.row));
      assert.ok(Math.abs(opacityOfRow(beRow.row) - t / 2000) < 1e-4, 'pseudo ::before opacity at ' + t + ': ' + opacityOfRow(beRow.row));
      assert.notEqual(elRow.row, beRow.row, 'distinct row objects per pseudo key');
    }
  } finally {
    sampler.dispose();
  }
});

test('anim-kernel-adapter skipSideTablesDecode flag validation and normal sample compatibility', () => {
  const adapter = createAnimKernelAdapter({ core: CORE });
  const session = adapter.createSession();
  session.setSideTables(packUst1SideTables(emptyTables()));
  try {
    assert.throws(() => session.sample({ timeMs: 0, styleRows: [rev3Row(1)], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1, skipSideTablesDecode: 'yes' }));
    const resDefault = session.sample({ timeMs: 10, styleRows: [rev3Row(1)], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1 });
    const resSkip = session.sample({ timeMs: 10, styleRows: [rev3Row(1)], nodeRows: [{ nodeId: 1, styleRow: 0 }], flags: 1, skipSideTablesDecode: true });
    assert.equal(resDefault.status, 0);
    assert.equal(resSkip.status, 0);
    assert.deepEqual(resSkip.rows.map((r) => Array.from(r)), resDefault.rows.map((r) => Array.from(r)));
    assert.equal(resSkip.sideTables, null);
  } finally {
    session.dispose();
  }
  void createRenderPlanCoreAdapter;
});
