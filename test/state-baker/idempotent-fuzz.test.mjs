import test from 'node:test';
import assert from 'node:assert/strict';

import { applySlotOps } from '../../src/ir/slots.mjs';
import { compileAir1Package } from '../../tools/compiler/compile-templates.mjs';
import { openContainer } from '../../src/ir/container.mjs';
import {
  buildIdempotentStatePatches,
  buildAir1CompilerInput,
  applyBakedPatchToBlock,
  applyStatePatch16B,
  applyStatePatch16BByPool,
  applyStatePatch16BToBlock,
  createHotPathWorkspace,
  createWorkspaceWithScratch,
  createM14StatePatchRunner,
  decodeOpsPoolView,
  readDirRows,
  normalizeInstanceBlock,
  blocksByteIdentical,
  writeEntriesIntoBlock,
  validatePatchEntries,
} from '../../tools/state-baker/state-patch-core.mjs';

// Deterministic fuzz over idempotent state patches (M125).
// Seeded PRNG: same seed -> same sequences on every machine/run.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 0x125f125;
const SEQUENCE_COUNT = Number(process.env.M125_FUZZ_SEQUENCES || 400);
const MAX_STEPS = 24;

function buildBakedSet() {
  const base = {
    'background-color': 'rgba(12, 24, 36, 0.95)',
    color: 'rgb(220, 230, 240)',
    'border-top-color': 'rgb(80, 90, 100)',
    'border-left-color': 'rgb(80, 90, 100)',
    opacity: '1',
    transform: 'matrix(1, 0, 0, 1, 0, 0)',
    'transform-origin': '60px 40px',
    width: '120px',
    height: '80px',
    'border-top-width': '2px',
    'border-left-width': '2px',
    paddingTop: '4px',
    paddingLeft: '8px',
    display: 'block',
    visibility: 'visible',
    'z-index': 'auto',
    'font-weight': '400',
    'border-top-style': 'solid',
    'border-left-style': 'solid',
  };
  const variants = [
    { 'background-color': 'rgba(200, 60, 60, 0.8)', opacity: '0.5' },
    { color: 'rgb(10, 255, 10)', 'border-top-color': 'rgb(255, 233, 163)', 'border-left-color': 'rgb(255, 233, 163)' },
    { width: '160px', height: '100px', 'z-index': '9', transform: 'matrix(1, 0, 0, 1, 6, -4)' },
    { visibility: 'hidden', display: 'none', opacity: '0.25' },
    { 'border-top-width': '6px', 'border-left-width': '6px', 'font-weight': '700', 'border-top-style': 'dashed', 'border-left-style': 'dashed' },
    { paddingTop: '12px', paddingLeft: '20px', color: 'rgb(0, 0, 255)', 'background-color': 'rgb(0, 0, 0)' },
  ];
  const states = [{ stateKey: 'base', stateId: 0, fields: base }];
  variants.forEach((v, i) => states.push({ stateKey: `v${i}`, stateId: i + 1, fields: v }));
  // child-color target exercises the f32 slots beyond the base block length
  const baked = buildIdempotentStatePatches(base, states, {
    childColorTargets: [{ selector: '.rarity' }],
  });
  // child color inputs per state (baked above with defaults) -> re-bake with per-state child colors
  const statesWithChildren = states.map((s, i) => ({
    ...s,
    fields: {
      ...s.fields,
      __children: { '.rarity': { color: `rgb(${20 + i * 30}, ${200 - i * 25}, ${i * 40})` } },
    },
  }));
  const bakedFull = buildIdempotentStatePatches(
    { ...base, __children: { '.rarity': { color: 'rgb(20, 200, 0)' } } },
    statesWithChildren,
    { childColorTargets: [{ selector: '.rarity' }] },
  );
  return bakedFull;
}

function directViaSlotOps(initialBlock, patch) {
  const norm = normalizeInstanceBlock(initialBlock);
  applySlotOps(
    { f32: norm.f32, u32: norm.u32, u16: norm.u16, u8: norm.u8 },
    [{ op: 4, instanceByteOffset: 0, baseByteOffset: 0, patches: patch.entries.map((e) => [e.byteOffset, e.valueType, e.value]) }],
    [],
  );
  return norm;
}

test('M125 fuzz: deterministic random state sequences settle byte-identically (baked writer, M14 oracle, 16B hot loop)', () => {
  const baked = buildBakedSet();
  assert.ok(baked.patches.length >= 7);
  for (const p of baked.patches) assert.ok(p.entries.length > 10, `patch ${p.stateKey} covers all mutable slots`);

  const bytes = new Uint8Array(compileAir1Package(buildAir1CompilerInput(baked, { templateSourceId: 'm125-fuzz:case.mjs:1:1' })));
  const container = openContainer(bytes);
  const { bytes: opsBytes, u32: entryU32, f32: entryF32 } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);
  const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);
  const ws = createHotPathWorkspace(256);
  const rng = mulberry32(SEED);
  const initial = baked.defaultInstanceBlock;

  let totalSteps = 0;
  let idempotentReplays = 0;
  for (let s = 0; s < SEQUENCE_COUNT; s += 1) {
    const len = 1 + Math.floor(rng() * MAX_STEPS);
    const seq = Array.from({ length: len }, () => Math.floor(rng() * baked.patches.length));
    const lastIdx = seq[seq.length - 1];

    // Path 1: baked entries writer (normalize -> copy -> write)
    let chainBaked = normalizeInstanceBlock(initial);
    for (const idx of seq) chainBaked = applyBakedPatchToBlock(chainBaked, baked.patches[idx]);
    const directBaked = applyBakedPatchToBlock(initial, baked.patches[lastIdx]);
    assert.ok(blocksByteIdentical(chainBaked, directBaked), `seq ${s}: baked chain != direct last patch`);

    // Path 2: M14 applySlotOps chain vs direct M14
    const chainM14 = normalizeInstanceBlock(initial);
    for (const idx of seq) m14.apply(chainM14, idx, []);
    const directM14 = directViaSlotOps(initial, baked.patches[lastIdx]);
    assert.ok(blocksByteIdentical(chainM14, directM14), `seq ${s}: M14 chain != direct`);

    // Path 3: 16B hot loop chain vs direct
    const chainHot = normalizeInstanceBlock(initial);
    for (const idx of seq) {
      applyStatePatch16B(
        { f32: chainHot.f32, u32: chainHot.u32, i32: new Int32Array(chainHot.u32.buffer), u16: chainHot.u16, u8: chainHot.u8 },
        entryU32, entryF32, dirU32, idx, null, ws,
      );
    }
    const directHot = normalizeInstanceBlock(initial);
    applyStatePatch16B(
      { f32: directHot.f32, u32: directHot.u32, i32: new Int32Array(directHot.u32.buffer), u16: directHot.u16, u8: directHot.u8 },
      entryU32, entryF32, dirU32, lastIdx, null, ws,
    );
    assert.ok(blocksByteIdentical(chainHot, directHot), `seq ${s}: hot chain != direct`);
    assert.ok(blocksByteIdentical(chainBaked, chainM14), `seq ${s}: baked != M14`);
    assert.ok(blocksByteIdentical(chainBaked, chainHot), `seq ${s}: baked != hot`);

    // Idempotent replay: applying the settled patch twice more changes nothing.
    const replayed = applyBakedPatchToBlock(applyBakedPatchToBlock(chainBaked, baked.patches[lastIdx]), baked.patches[lastIdx]);
    assert.ok(blocksByteIdentical(chainBaked, replayed), `seq ${s}: double replay drifted`);
    idempotentReplays += 2;
    totalSteps += len;
  }
  assert.ok(totalSteps >= SEQUENCE_COUNT, 'fuzz actually stepped');
  assert.ok(idempotentReplays === SEQUENCE_COUNT * 2);
});

test('M125 order contract: any permutation of distinct patches ending at the same final patch converges byte-identically', () => {
  const baked = buildBakedSet();
  const initial = baked.defaultInstanceBlock;
  const rng = mulberry32(SEED ^ 0x9e3779b9);
  const idxs = baked.patches.map((_, i) => i);
  // Design contract (full-coverage absolute patches): only the LAST applied patch
  // determines the settled block; earlier order is irrelevant.
  for (let trial = 0; trial < 60; trial += 1) {
    const finalIdx = Math.floor(rng() * idxs.length);
    const others = idxs.filter((i) => i !== finalIdx);
    // Fisher-Yates shuffle of the non-final patches
    for (let i = others.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [others[i], others[j]] = [others[j], others[i]];
    }
    let block = normalizeInstanceBlock(initial);
    for (const oi of others) block = applyBakedPatchToBlock(block, baked.patches[oi]);
    block = applyBakedPatchToBlock(block, baked.patches[finalIdx]);
    const direct = applyBakedPatchToBlock(initial, baked.patches[finalIdx]);
    assert.ok(blocksByteIdentical(block, direct), `trial ${trial}: permutation ending at ${finalIdx} did not converge`);
  }
  // Every ordered pair, both directions.
  for (const a of idxs) {
    for (const b of idxs) {
      if (a === b) continue;
      const ab = applyBakedPatchToBlock(applyBakedPatchToBlock(initial, baked.patches[a]), baked.patches[b]);
      const direct = applyBakedPatchToBlock(initial, baked.patches[b]);
      assert.ok(blocksByteIdentical(ab, direct), `pair ${a}->${b} != direct ${b}`);
    }
  }
});

test('M125 rejection: out-of-bounds / misaligned / wrong-type patch entries throw and write nothing (all-or-nothing)', () => {
  const baked = buildBakedSet();
  const initial = baked.defaultInstanceBlock;
  const snapshot = normalizeInstanceBlock(initial);

  const cases = [
    ['oob-second-entry', [{ pool: 'f32', byteOffset: 0, valueType: 1, value: 99 }, { pool: 'f32', byteOffset: 1e6, valueType: 1, value: 1 }], /out of bounds/],
    ['negative-offset', [{ pool: 'f32', byteOffset: -4, valueType: 1, value: 1 }], /non-negative integer/],
    ['fractional-offset', [{ pool: 'f32', byteOffset: 2.5, valueType: 1, value: 1 }], /non-negative integer/],
    ['unaligned-offset', [{ pool: 'f32', byteOffset: 2, valueType: 1, value: 1 }], /aligned/],
    ['string-offset', [{ pool: 'f32', byteOffset: '0', valueType: 1, value: 1 }], /non-negative integer/],
    ['unknown-valueType', [{ pool: 'f32', byteOffset: 0, valueType: 99, value: 1 }], /valueType/],
    ['string-valueType', [{ pool: 'f32', byteOffset: 0, valueType: 'f32', value: 1 }], /valueType/],
    ['pool-mismatch-f32-vt2', [{ pool: 'f32', byteOffset: 0, valueType: 2, value: 5 }], /does not match/],
    ['pool-mismatch-u32-vt1', [{ pool: 'u32', byteOffset: 0, valueType: 1, value: 1.5 }], /does not match/],
    ['unknown-pool', [{ pool: 'f99', byteOffset: 0, valueType: 1, value: 1 }], /does not match/],
    ['string-f32-value', [{ pool: 'f32', byteOffset: 0, valueType: 1, value: 'hello' }], /finite/],
    ['nan-f32-value', [{ pool: 'f32', byteOffset: 0, valueType: 1, value: NaN }], /finite/],
    ['infinity-f32-value', [{ pool: 'f32', byteOffset: 0, valueType: 1, value: Infinity }], /finite/],
    ['negative-u32-value', [{ pool: 'u32', byteOffset: 0, valueType: 2, value: -1 }], /out of range/],
    ['overflow-u32-value', [{ pool: 'u32', byteOffset: 0, valueType: 2, value: 0x100000000 }], /out of range/],
    ['fractional-u16-value', [{ pool: 'u16', byteOffset: 0, valueType: 4, value: 1.5 }], /out of range/],
    ['u8-too-big', [{ pool: 'u8', byteOffset: 0, valueType: 5, value: 256 }], /(out of range|out of bounds)/],
    ['null-entry', [null], /entry object/],
    ['array-entry', [[0, 1, 1]], /entry object/],
    ['oob-u8-empty-pool', (() => {
      const e = baked.patches[0].entries.find((x) => x.pool === 'u8');
      return e ? [e] : [{ pool: 'u8', byteOffset: 0, valueType: 5, value: 1 }];
    })(), /out of bounds/],
  ];

  for (const [name, entries, pattern] of cases) {
    // entries without pool rely on valueType inference ONLY when pool is omitted AND valid;
    // every case above passes pool explicitly except none -- assert throw + no partial write.
    assert.throws(() => writeEntriesIntoBlock(initial, entries), pattern, `${name} must throw`);
    assert.ok(blocksByteIdentical(initial, snapshot), `${name}: rejected patch partially wrote the block`);
    // validatePatchEntries alone also rejects before any write.
    assert.throws(() => validatePatchEntries(entries, normalizeInstanceBlock(initial)), pattern, `${name} (validate) must throw`);
  }

  // Valid entry without explicit pool: pool inferred from valueType.
  const inferred = writeEntriesIntoBlock(initial, [{ byteOffset: 0, valueType: 1, value: 3.5 }]);
  assert.equal(inferred.f32[0], 3.5);
  assert.ok(blocksByteIdentical(initial, snapshot), 'valid inferred-pool write must not mutate the input block either');

  // applyBakedPatchToBlock shape errors are explicit TypeErrors.
  for (const bad of [null, undefined, 42, 'patch', [], {}, { entries: null }, { entries: 3 }, { entries: 'x' }]) {
    assert.throws(() => applyBakedPatchToBlock(initial, bad), TypeError);
    assert.ok(blocksByteIdentical(initial, snapshot));
  }
  assert.ok(blocksByteIdentical(initial, snapshot), 'block untouched after all rejected patches');
});

test('M125 rejection: 16B hot paths reject bad ops pools atomically (no partial writes, no silent drops)', () => {
  const mkPair = (entries) => {
    const entryU32 = new Uint32Array(entries.length * 4);
    const entryF32 = new Float32Array(entryU32.buffer);
    entries.forEach(([off, vt, val], i) => {
      const w = i * 4;
      entryU32[w] = off;
      entryU32[w + 1] = vt;
      if (vt === 1) entryF32[w + 2] = val;
      else entryU32[w + 2] = val >>> 0;
      entryU32[w + 3] = 0;
    });
    const dirU32 = new Uint32Array([0, entries.length, 4, 0]);
    return { entryU32, entryF32, dirU32 };
  };
  const freshTarget = () => ({
    f32: new Float32Array(8).fill(9),
    u32: new Uint32Array(8).fill(7),
    u16: new Uint16Array(8).fill(3),
    u8: new Uint8Array(8).fill(1),
  });
  const snapOf = (t) => ({
    f32: t.f32.slice(), u32: t.u32.slice(), u16: t.u16.slice(), u8: t.u8.slice(),
  });

  const badCases = [
    ['unknown-vt-second', [[0, 1, 1.0], [0, 99, 7]], /valueType/],
    ['oob-second', [[0, 1, 1.0], [4000, 1, 2.0]], /out of bounds/],
    ['unaligned', [[2, 1, 1.0]], /aligned/],
    ['huge-offset', [[0xffffffff, 1, 1.0]], /(out of bounds|aligned)/],
    ['missing-u16-view', [[0, 4, 5]], /target\.u16/],
  ];
  for (const [name, entries, pattern] of badCases) {
    const { entryU32, entryF32, dirU32 } = mkPair(entries);
    const tgt = freshTarget();
    if (name === 'missing-u16-view') { delete tgt.u16; delete tgt.i16; }
    const before = snapOf(freshTarget());
    const ws = createHotPathWorkspace(16);
    assert.throws(
      () => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 0, null, ws),
      pattern,
      `${name} must throw`,
    );
    for (const pool of ['f32', 'u32', 'u16', 'u8']) {
      if (!tgt[pool]) continue;
      assert.deepEqual(Array.from(tgt[pool]), Array.from(before[pool]), `${name}: ${pool} partially written`);
    }
  }

  // Bad patchIndex / dir overrun.
  {
    const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 1.0]]);
    const tgt = freshTarget();
    const before = snapOf(tgt);
    assert.throws(() => applyStatePatch16B(tgt, entryU32, entryF32, dirU32, 7, null, null), /out of range/);
    assert.ok(blocksByteIdentical(tgt, before));
    const badDir = new Uint32Array([0, 500, 4, 0]);
    assert.throws(() => applyStatePatch16B(tgt, entryU32, entryF32, badDir, 0, null, null), /exceed ops pool/);
    assert.ok(blocksByteIdentical(tgt, before));
    const unalignedDir = new Uint32Array([4, 1, 4, 0]);
    assert.throws(() => applyStatePatch16B(tgt, entryU32, entryF32, unalignedDir, 0, null, null), /16-byte aligned/);
    assert.ok(blocksByteIdentical(tgt, before));
  }

  // ByPool: full value-type coverage incl. i32 (vt3) and i16 (vt6) against full views.
  {
    const { entryU32, entryF32, dirU32 } = mkPair([
      [0, 1, 2.5], [0, 2, 0xdeadbeef], [4, 3, -5],
      [0, 4, 0x1234], [2, 6, -32000], [3, 5, 200],
    ]);
    const tgt = freshTarget();
    tgt.i32 = new Int32Array(tgt.u32.buffer);
    tgt.i16 = new Int16Array(tgt.u16.buffer);
    const ws = createWorkspaceWithScratch(16);
    applyStatePatch16BByPool(tgt, entryU32, entryF32, dirU32, 0, [], ws);
    assert.equal(tgt.f32[0], 2.5);
    assert.equal(tgt.u32[0], 0xdeadbeef);
    assert.equal(tgt.i32[1], -5);
    assert.equal(tgt.u16[0], 0x1234);
    assert.equal(tgt.i16[1], -32000);
    assert.equal(tgt.u8[3], 200);
    // Idempotent hot replay.
    const settled = snapOf(tgt);
    applyStatePatch16BByPool(tgt, entryU32, entryF32, dirU32, 0, [], ws);
    assert.ok(blocksByteIdentical(tgt, settled), 'ByPool replay drifted');
  }

  // ToBlock: rejected patch throws and the caller's block is untouched (copy semantics preserved).
  {
    const { entryU32, entryF32, dirU32 } = mkPair([[0, 1, 1.0], [100000, 1, 2.0]]);
    const blk = freshTarget();
    const before = snapOf(blk);
    assert.throws(() => applyStatePatch16BToBlock(blk, entryU32, entryF32, dirU32, 0, createHotPathWorkspace(16)), /out of bounds/);
    assert.ok(blocksByteIdentical(blk, before));
  }
});

test('M125 normalize/identical semantics: copies never alias, padding bytes count, empty blocks compare correctly', () => {
  const blk = normalizeInstanceBlock({
    f32: new Float32Array([1, 2, 3]), u32: new Uint32Array([4]), u16: new Uint16Array([5]), u8: new Uint8Array([6]),
  });
  const copy = normalizeInstanceBlock(blk);
  copy.f32[0] = 999;
  assert.equal(blk.f32[0], 1, 'normalize must copy, not alias');

  // Sub-array views keep only the viewed window.
  const big = new Float32Array(16); big[4] = 7.5;
  const sub = normalizeInstanceBlock({
    f32: new Float32Array(big.buffer, 16, 2), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0),
  });
  assert.equal(sub.f32.length, 2);
  assert.equal(sub.f32[0], 7.5);

  // Padding / uninitialised slots are real bytes: a difference there breaks identity.
  const a = normalizeInstanceBlock(blk);
  const b = normalizeInstanceBlock(blk);
  b.f32[b.f32.length - 1] = b.f32[b.f32.length - 1] + 1;
  assert.equal(blocksByteIdentical(a, b), false, 'padding-byte difference must be detected');

  // Empty blocks: identical to each other, not identical to non-empty or nullish.
  const e1 = { f32: new Float32Array(0), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0) };
  const e2 = { f32: new Float32Array(0), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0) };
  assert.equal(blocksByteIdentical(e1, e2), true);
  assert.equal(blocksByteIdentical(e1, blk), false);
  assert.equal(blocksByteIdentical(null, e1), false);
  assert.equal(blocksByteIdentical(e1, null), false);
  assert.equal(blocksByteIdentical(undefined, undefined), false);
  assert.equal(blocksByteIdentical({ f32: e1.f32 }, e1), false, 'missing pool view is not identical');

  // -0 and +0 have different bytes and must not compare identical.
  const zp = { f32: new Float32Array([0]), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0) };
  const zn = { f32: new Float32Array([-0]), u32: new Uint32Array(0), u16: new Uint16Array(0), u8: new Uint8Array(0) };
  assert.equal(blocksByteIdentical(zp, zn), false);
});

test('M125 M14 runner: corrupt ops pool entry is rejected before applySlotOps writes anything', () => {
  const baked = buildBakedSet();
  const bytes = new Uint8Array(compileAir1Package(buildAir1CompilerInput(baked, { templateSourceId: 'm125-m14-reject:case.mjs:1:1' })));
  const container = openContainer(bytes);
  const { bytes: opsBytes } = decodeOpsPoolView(container);
  const { dirU32 } = readDirRows(container);
  const m14 = createM14StatePatchRunner(applySlotOps, opsBytes, dirU32);

  // Tiny target: every real patch is out of bounds for it -> must throw, not partially write.
  const tiny = {
    f32: new Float32Array(2).fill(9), u32: new Uint32Array(2), u16: new Uint16Array(2), u8: new Uint8Array(0),
  };
  const before = { f32: tiny.f32.slice(), u32: tiny.u32.slice(), u16: tiny.u16.slice(), u8: tiny.u8.slice() };
  assert.throws(() => m14.apply(tiny, 0, []), /out of bounds/);
  assert.ok(blocksByteIdentical(tiny, before), 'M14 runner partially wrote a rejected patch');
});
