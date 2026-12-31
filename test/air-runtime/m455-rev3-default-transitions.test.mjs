// M455: StyleRecord v2 rev 3 (`background-clip: text`, word 126 bit 20) rows
// through the host animation sampler + anim kernel default transition frames.
//
// Before M455 the anim kernel `decode_style_row` accepted schema rev 0/1/2
// only, so any rev3 row failed `air_anim_sample` with status 6
// (INVALID_STYLE_ROWS) and a kernel-mode frame with the default transition
// registry active threw HOST_SAMPLER_KERNEL. Pins:
//   - the unified core anim kernel accepts rev3 rows through the adapter
//     contract (core probe wrapping the real dist-v5 wasm) and preserves word
//     0 / word 126 bit 20 in sampled rows;
//   - default transition sampling runs frames on a rev3 row (baseline ->
//     start -> mid -> settle) with the transition clock active;
//   - rev4 rows and rev3 reserved bit 21 still fail closed (status 6).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ANIM_KERNEL_REQUIRED_EXPORTS,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

// The anim kernel namespace is part of the committed unified core
// `crates/audit-core/dist-v5/audit_core.wasm` (Core ABI 5, caps 0x7ffffffe).
const CORE_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);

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

function unifiedAnimCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const ex = instance.exports;
  const exportsObj = { memory: ex.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = ex[name];
  exportsObj.air_core_abi_version = ex.air_core_abi_version;
  exportsObj.air_core_capabilities = ex.air_core_capabilities;
  return { exports: exportsObj, memory: ex.memory, capabilities: ex.air_core_capabilities() };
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

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function rev3Row(flags = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, opacity = 1) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[1] = STYLE_V2_ENUM.display.block;
  row[92] = f32Bits(1);
  row[WORD_OPACITY_KIND] = 1;
  row[WORD_OPACITY_VALUE] = f32Bits(opacity);
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = flags;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  return row;
}

test('M455 anim kernel + host sampler accept rev3 rows and preserve word 0 / bit 20', () => {
  const core = unifiedAnimCore();
  const sampler = createHostAnimationSampler({ core });
  try {
    const node = { nodeId: 7, nodeType: 1 };
    const row = rev3Row(1 | (1 << 7) | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
    const contract = sampler.sample({
      visits: [{ node, styleRecordV2: row }],
      tables: emptyTables(),
      transitionTimeMs: 0,
    });
    assert.equal(contract.active, true);
    assert.equal(contract.stats.sampledRows, 1);
    const sampled = contract.rowOf(node);
    assert.ok(sampled && sampled.row instanceof Uint32Array, 'sampled row returned');
    assert.equal(sampled.row[STYLE_V2_WORD.SCHEMA_REV], 3, 'rev3 schema rev preserved');
    assert.notEqual(
      sampled.row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      0,
      'word 126 bit 20 preserved',
    );
    assert.equal(sampled.row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS], 1 | (1 << 7) | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
  } finally {
    sampler.dispose();
  }
});

test('M455 default transition frames run on a rev3 row (baseline -> start -> mid -> settle)', () => {
  const core = unifiedAnimCore();
  const sampler = createHostAnimationSampler({ core });
  try {
    const node = { nodeId: 11, nodeType: 1 };
    const style = { transition: 'opacity 400ms linear' };
    const frame = (timeMs, opacity) => sampler.sample({
      visits: [{ node, styleRecordV2: rev3Row(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT, opacity), style }],
      tables: emptyTables(),
      transitionTimeMs: timeMs,
    });
    const opacityOf = (contract) => f32Of(contract.rowOf(node).row[WORD_OPACITY_VALUE]);

    const baseline = frame(0, 1);
    assert.equal(baseline.active, true);
    assert.ok(Math.abs(opacityOf(baseline) - 1) < 1e-6, 'baseline opacity 1');
    assert.equal(baseline.rowOf(node).row[0], 3, 'rev3 preserved on baseline frame');

    const start = frame(100, 0.2);
    assert.ok(Math.abs(opacityOf(start) - 1) < 1e-6, 'change frame paints before-change value');
    assert.equal(start.rowOf(node).row[0], 3, 'rev3 preserved on start frame');
    assert.notEqual(
      start.rowOf(node).row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT,
      0,
      'bit 20 preserved on start frame',
    );

    const mid = frame(300, 0.2);
    assert.ok(Math.abs(opacityOf(mid) - 0.6) < 1e-5, `mid opacity ${opacityOf(mid)}`);
    assert.equal(mid.rowOf(node).row[0], 3, 'rev3 preserved on mid frame');

    const settled = frame(700, 0.2);
    assert.ok(Math.abs(opacityOf(settled) - 0.2) < 1e-6, 'settled opacity 0.2');
    assert.equal(settled.rowOf(node).row[0], 3, 'rev3 preserved on settled frame');
  } finally {
    sampler.dispose();
  }
});

test('M455 rev4 rows and rev3 reserved bit 21 still fail closed through the sampler', () => {
  const core = unifiedAnimCore();
  const sampler = createHostAnimationSampler({ core });
  try {
    const node = { nodeId: 3, nodeType: 1 };
    const rev4 = rev3Row(STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
    rev4[STYLE_V2_WORD.SCHEMA_REV] = 4;
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: rev4 }], tables: emptyTables(), transitionTimeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev4 row rejected fail-closed',
    );
    const badBit = rev3Row((1 << 21) | STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT);
    assert.throws(
      () => sampler.sample({ visits: [{ node, styleRecordV2: badBit }], tables: emptyTables(), transitionTimeMs: 0 }),
      (err) => err && err.code === 'HOST_SAMPLER_KERNEL',
      'rev3 reserved bit 21 rejected fail-closed',
    );
  } finally {
    sampler.dispose();
  }
});
