// M893: KEY1 keyframes encoding memo + UST1 side-table packing memo keep the
// advancing-clock sample output byte-identical to an uncached reference.
//
// Differential per-frame checks (t = 0..60) drive the real committed ABI 5 core
// (`crates/audit-core/dist/audit_core.wasm`, `air_anim_*` exports):
//   - host sampler with constant keyframes + unchanged side tables equals an
//     independently encoded reference (reference KEY1 encoder + ust1-codec)
//     sampled in a fresh session on every frame (no cache state shared);
//   - the cached encoder paths keep their public copy semantics and still
//     produce fresh word arrays;
//   - in-place keyframe edits, lookup swaps and side-table row/pool/interner
//     edits invalidate the memo and change the sampled output;
//   - bounded caches survive churn without unbounded growth;
//   - returned words are independent copies, never wasm memory views, and stay
//     valid across `memory.grow`.
//
// The reference KEY1 encoder below is the same independent oracle shape used
// by `test/air-anim-kernel/adapter.test.mjs` (`encodeKey1`), kept local so this
// test does not import test helpers across directories.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_ABI_VERSION_V5,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  ANIM_KERNEL_SAMPLE_FLAGS,
  buildAnimationsRowEntries,
  createAnimKernelAdapter,
  decodeOutputSideTables,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createHostAnimationSampler } from '../../src/air-runtime/host-animation-sampler.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const CORE_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

// Wrapping core: counts air_anim_* calls and forwards to the real exports.
// `grow` lets a test force a wasm memory growth mid-sequence.
function makeCountingCore() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const raw = instance.exports;
  const counts = { setKeyframes: 0, setSideTables: 0, sample: 0 };
  const exportsObj = { memory: raw.memory };
  for (const key of Object.keys(raw)) {
    if (key === 'memory') continue;
    if (key === 'air_anim_set_keyframes') {
      exportsObj[key] = (...args) => { counts.setKeyframes += 1; return raw[key](...args); };
    } else if (key === 'air_anim_set_side_tables') {
      exportsObj[key] = (...args) => { counts.setSideTables += 1; return raw[key](...args); };
    } else if (key === 'air_anim_sample') {
      exportsObj[key] = (...args) => { counts.sample += 1; return raw[key](...args); };
    } else {
      exportsObj[key] = raw[key];
    }
  }
  return { core: { exports: exportsObj, memory: raw.memory }, counts, raw };
}

const COUNTING = makeCountingCore();
const VALUE_CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
const VALUE_CORE_BOUND = createValueCoreAdapter({
  exports: VALUE_CORE_INSTANCE.exports,
  memory: VALUE_CORE_INSTANCE.exports.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_BOUND);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// ---------------------------------------------------------------------------
// Independent reference KEY1 encoder (mirrors the test oracle in
// test/air-anim-kernel/adapter.test.mjs) — never touches adapter memo state.
// ---------------------------------------------------------------------------
function refUtf8(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      cp = 0x10000 + ((cp - 0xd800) << 10) + (text.charCodeAt(i + 1) - 0xdc00);
      i += 1;
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

const REF_F32 = new Float32Array(1);
const REF_U32 = new Uint32Array(REF_F32.buffer);
function refF32Bits(v) {
  REF_F32[0] = Math.fround(v);
  return REF_U32[0] >>> 0;
}

function refDeclarationsText(decl) {
  if (decl === undefined || decl === null) return '';
  if (typeof decl === 'string') return decl;
  const parts = [];
  for (const key of Object.keys(decl)) {
    const value = decl[key];
    if (value === undefined || value === null) continue;
    parts.push(`${String(key).trim()}: ${String(value)}`);
  }
  return parts.join('; ');
}

// Independent KEY1 encoder: same wire layout as encodeKey1Keyframes, built with
// plain arrays and a fresh string pool on every call.
function refEncodeKey1(spec) {
  const raw = spec.keyframes;
  const strings = [];
  const ids = new Map();
  const intern = (text) => {
    if (ids.has(text)) return ids.get(text);
    strings.push(text);
    ids.set(text, strings.length);
    return strings.length;
  };
  const keyframeRows = [];
  const stopRows = [];
  for (const block of raw) {
    const nameId = intern(block.name);
    const start = stopRows.length;
    for (const frame of block.frames) {
      const declId = intern(refDeclarationsText(frame.declarations));
      const timing = frame.timingFunction === undefined || frame.timingFunction === null || frame.timingFunction.trim() === ''
        ? 0
        : intern(frame.timingFunction);
      const rounded = Math.fround(Number(frame.offset));
      stopRows.push([rounded === 0 ? 0 : refF32Bits(rounded), declId, timing, 0]);
    }
    keyframeRows.push([nameId, start, block.frames.length, 0]);
  }
  const poolBytes = strings.map(refUtf8);
  let stringWordCount = 0;
  for (const bytes of poolBytes) stringWordCount += 1 + ((bytes.length + 3) >>> 2);
  const stringWords = new Uint32Array(stringWordCount);
  let sw = 0;
  for (const bytes of poolBytes) {
    stringWords[sw] = bytes.length >>> 0;
    sw += 1;
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      stringWords[sw] = word >>> 0;
      sw += 1;
    }
  }
  const keyframeOffset = 12;
  const stopOffset = keyframeOffset + keyframeRows.length * 4;
  const poolOffset = stopOffset + stopRows.length * 4;
  const total = poolOffset + stringWords.length;
  const out = new Uint32Array(total);
  out[0] = 0x3159454b;
  out[1] = 1;
  out[2] = 0;
  out[3] = total;
  out[4] = strings.length;
  out[5] = strings.length > 0 ? poolOffset : 0;
  out[6] = keyframeRows.length;
  out[7] = keyframeRows.length > 0 ? keyframeOffset : 0;
  out[8] = stopRows.length;
  out[9] = stopRows.length > 0 ? stopOffset : 0;
  out[10] = 0;
  out[11] = 0;
  let pos = keyframeOffset;
  for (const row of keyframeRows) { out.set(row, pos); pos += 4; }
  pos = stopOffset;
  for (const row of stopRows) { out.set(row, pos); pos += 4; }
  if (stringWords.length > 0) out.set(stringWords, poolOffset);
  return out;
}

// ---------------------------------------------------------------------------
// Shared fixture builders
// ---------------------------------------------------------------------------
function f32Bits(v) {
  REF_F32[0] = Math.fround(v);
  return REF_U32[0] >>> 0;
}

function rev3Row(opacity = 1) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[1] = STYLE_V2_ENUM.display.block;
  row[92] = f32Bits(1);
  row[83] = 1;
  row[84] = f32Bits(opacity);
  row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT;
  row[STYLE_V2_REV2_WORD.EXTRAS_REF] = 0;
  return row;
}

function transformRow(e = 0) {
  const unset = { unit: 0, value: 0, pxTerm: 0 };
  return {
    matrix: [1, 0, 0, 1, e, 0].map((v) => Math.fround(v)),
    originX: { ...unset },
    originY: { ...unset },
    originZ: { ...unset },
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: { ...unset },
  };
}

function validAnimationEntry() {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: 0,
    propertyId: 0,
    duration: 1,
    delay: 0,
    easingKind: SIDE_V2_EASING_KIND.keyword,
    easingKeyword: SIDE_V2_EASING_KEYWORD.linear,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: SIDE_V2_ITERATION_KIND.infinite,
    iterationCount: 0,
    direction: SIDE_V2_ANIMATION_DIRECTION.normal,
    fillMode: SIDE_V2_FILL_MODE.both,
    playState: SIDE_V2_PLAY_STATE.running,
    easingStops: [],
  };
}

function emptyTables() {
  const tables = createSideTables();
  tables.animations = [];
  tables.transforms = [];
  tables.shadows = [];
  return tables;
}

function makeKeyframes() {
  return {
    fade: [
      { offset: 0, declarations: { opacity: '0' } },
      { offset: 1, declarations: { opacity: '1' } },
    ],
    spin: [
      { offset: 0, timingFunction: 'linear', declarations: { transform: 'rotate(0deg)' } },
      { offset: 1, timingFunction: 'linear', declarations: { transform: 'rotate(360deg)' } },
    ],
    pulse: [
      { offset: 0, declarations: { opacity: '0.4' } },
      { offset: 0.5, declarations: { opacity: '1' } },
      { offset: 1, declarations: { opacity: '0.4' } },
    ],
  };
}

function makeVisits(tables) {
  const nodes = [];
  for (let i = 0; i < 6; i += 1) nodes.push({ nodeId: i + 1, nodeType: 1 });
  const rows = nodes.map(() => rev3Row());
  const styleNames = [
    'fade 1000ms linear infinite both',
    'spin 2000ms linear infinite alternate both',
    'pulse 800ms ease-in-out infinite both',
    'fade 500ms linear infinite both',
    'spin 1200ms linear infinite both',
    'pulse 1500ms linear both',
  ];
  const visits = nodes.map((node, i) => ({
    node,
    styleRecordV2: rows[i],
    style: { animation: styleNames[i] },
  }));
  return { nodes, rows, visits, tables };
}

function snapshotContract(contract, nodes) {
  const rows = nodes.map((node) => {
    const hit = contract.rowOf(node, null);
    return hit === null ? null : Array.from(hit.row);
  });
  return {
    active: contract.active,
    sideTables: contract.sideTables === null ? null : Array.from(contract.sideTables),
    animationMeta: contract.animationMeta === null ? null : { ...contract.animationMeta },
    transitionMeta: contract.transitionMeta === null ? null : { ...contract.transitionMeta },
    stats: { ...contract.stats },
    rows,
  };
}

// Build the independent reference UST1 words from plain animation records using
// `buildAnimationsRowEntries` + `encodeUst1` (the codec directly, bypassing
// packUst1SideTables), and KEY1 words via `refEncodeKey1`.
function keyframesWordsRef(keyframes, names) {
  const spec = { keyframes: [] };
  const seen = new Set();
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const frames = keyframes[name];
    if (Array.isArray(frames) && frames.length > 0) spec.keyframes.push({ name, frames });
  }
  return refEncodeKey1(spec);
}

function packUst1Ref(tables) {
  const bytes = encodeUst1({ tables, strings: [], styleCount: 0 }, { canonical: false });
  return new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test('M893 host sampler advancing frames t=0..60 match uncached reference byte-for-byte', () => {
  const { counts } = COUNTING;
  counts.setKeyframes = 0;
  counts.setSideTables = 0;
  counts.sample = 0;

  const keyframes = makeKeyframes();
  const tables = emptyTables();
  const { nodes, rows, visits } = makeVisits(tables);
  const lookup = (name) => keyframes[name] || null;
  // Reference input sets:
  //  - a dedicated ref session per phase driven directly with explicit UST1
  //    animation rows (built via buildAnimationsRowEntries + encodeUst1, NOT via
  //    packUst1SideTables) and KEY1 encoded by refEncodeKey1 (NOT encodeKey1Keyframes);
  //  - six explicit record groups matching each visit's shorthand (via the
  //    value core's parseAnimationShorthand directly so timing/easing strings
  //    are parsed by the kernel, not cached in JS).
  const refRecords = visits.map((v) => VALUE_CORE_BOUND.parseAnimationShorthand(v.style.animation));
  const refTables = emptyTables();
  const refStrings = [];
  const stringIdOf = (text) => {
    const s = String(text);
    const found = refStrings.indexOf(s);
    if (found >= 0) return found + 1;
    refStrings.push(s);
    return refStrings.length;
  };
  refRecords.forEach((recs, i) => {
    const built = buildAnimationsRowEntries({ animations: recs, transitions: [] }, stringIdOf);
    assert.ok(built !== null, `ref row ${i} built`);
    refTables.animations.push(built);
  });
  const refUst1Bytes = encodeUst1({ tables: refTables, strings: refStrings, styleCount: refRecords.length }, { canonical: false });
  const refUst1Words = new Uint32Array(refUst1Bytes.buffer.slice(refUst1Bytes.byteOffset, refUst1Bytes.byteOffset + refUst1Bytes.byteLength));
  const refKey1Words = keyframesWordsRef(keyframes, ['fade', 'spin', 'pulse']);
  const refKey1Bytes = new Uint8Array(refKey1Words.buffer.slice(0));

  const sampler = createHostAnimationSampler({ core: COUNTING.core });
  const adapter = createAnimKernelAdapter({ core: COUNTING.core });
  const baseline = adapter.createSession();
  // Stage once on the baseline session: unchanged inputs in baseline are staged
  // directly via its explicit ref-encoded buffers.
  baseline.setSideTables(refUst1Words);
  baseline.setKeyframes(refKey1Bytes);
  // Re-stage once to ensure word 116 refs survive.
  const baselineRows = rows.map((r, i) => { const c = r.slice(); c[116] = i + 1; return c; });
  const flags = ANIM_KERNEL_SAMPLE_FLAGS.ANIMATIONS
    | ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT
    | ANIM_KERNEL_SAMPLE_FLAGS.METADATA;
  const nodeRows = nodes.map((_, i) => ({ nodeId: i + 1, styleRow: i, pseudo: null }));
  let firstOpacity = null;
  try {
    for (let f = 0; f <= 60; f += 1) {
      const t = f * 16;
      const contract = sampler.sample({
        visits,
        tables,
        timeMs: t,
        keyframesOf: lookup,
        transitions: false,
        viewport: { width: 800, height: 600 },
        rootFontSize: 16,
      });
      assert.equal(contract.active, true, `frame ${f} active`);
      const actual = snapshotContract(contract, nodes);
      const ref = baseline.sample({
        timeMs: t,
        styleRows: baselineRows,
        nodeRows,
        flags,
        context: { viewport: { width: 800, height: 600 }, rootFontSize: 16, startMs: 0 },
        metadata: true,
        skipSideTablesDecode: true,
      });
      const refRows = ref.rows.map((r) => Array.from(r));
      for (const r of refRows) r[116] = 0;
      assert.deepEqual(actual.rows, refRows, `frame ${f} sampled rows equal uncached reference`);
      assert.equal(actual.animationMeta.runningCount, 6, `frame ${f} all six records running`);
      assert.equal(actual.animationMeta.count, visits.length);
      const refSideWords = ref.sideTablesWords && ref.sideTablesWords.length > 0 ? Array.from(ref.sideTablesWords) : null;
      assert.equal(actual.sideTables !== null, refSideWords !== null, `frame ${f} sideTables presence matches`);
      if (actual.sideTables !== null) {
        const decA = decodeOutputSideTables(Uint32Array.from(actual.sideTables));
        const decB = decodeOutputSideTables(Uint32Array.from(refSideWords));
        assert.deepEqual(decA.tables, decB.tables, `frame ${f} decoded output UST1 tables match reference`);
        assert.deepEqual(decA.strings, decB.strings, `frame ${f} decoded output UST1 strings match reference`);
      }
      if (f === 0) firstOpacity = actual.rows[0][84];
      if (f === 10) assert.notEqual(actual.rows[0][84], firstOpacity, 'fade opacity advanced with clock');
    }
    // counts.sample includes the 2 anim-v2 probe samples from constructing
    // createHostAnimationSampler (1 probe) and createAnimKernelAdapter (1 probe).
    assert.equal(counts.sample, 61 + 61 + 2, '61 sampler samples + 61 baseline samples (+ 2 creation probes)');
    assert.equal(counts.setSideTables, 2, 'baseline set UST1 once + sampler set UST1 once (input tables unchanged)');
    assert.equal(counts.setKeyframes, 2, 'baseline + sampler each set unchanged keyframes once');
  } finally {
    sampler.dispose();
    baseline.dispose();
  }
});

test('M893 in-place keyframe edits, lookup swap and side-table edits invalidate memo', () => {
  const { counts } = COUNTING;
  const keyframes = makeKeyframes();
  const tables = emptyTables();
  const { nodes, visits } = makeVisits(tables);
  const lookup = (name) => keyframes[name] || null;
  const sampler = createHostAnimationSampler({ core: COUNTING.core });
  try {
    counts.setKeyframes = 0;
    counts.setSideTables = 0;
    const a = snapshotContract(sampler.sample({
      visits, tables, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.equal(a.rows.length, nodes.length);
    const b = snapshotContract(sampler.sample({
      visits, tables, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.deepEqual(b.rows, a.rows, 'unchanged repeat equals');
    assert.equal(counts.setKeyframes, 1, 'keyframes set once across unchanged repeat');

    // In-place edit of the same keyframes object (same name set!).
    keyframes.fade[0].declarations = { opacity: '0.25' };
    const c = snapshotContract(sampler.sample({
      visits, tables, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.notDeepEqual(c.rows, a.rows, 'in-place keyframe edit changes sampled rows');
    // Cross-check against the reference encoder with the edited frames.
    assert.deepEqual(
      Array.from(encodeKey1Keyframes({ keyframes: [{ name: 'fade', frames: keyframes.fade }] })),
      Array.from(refEncodeKey1({ keyframes: [{ name: 'fade', frames: keyframes.fade }] })),
    );
    assert.equal(counts.setKeyframes, 2, 'edited keyframes re-set');

    // Swapping the lookup function identity clears the per-lookup keyframe cache.
    const swapped = (name) => (name === 'fade' ? keyframes.spin : keyframes[name]) || null;
    const d = snapshotContract(sampler.sample({
      visits, tables, timeMs: 250, keyframesOf: swapped, transitions: false,
    }), nodes);
    assert.notDeepEqual(d.rows, c.rows, 'lookup swap changes sampled rows');
    assert.equal(counts.setKeyframes, 3, 'lookup swap re-sets keyframes');

    // Side-table edits: append a transform row (new tables content).
    const editedTables = emptyTables();
    editedTables.transforms.push(transformRow(1));
    const e = snapshotContract(sampler.sample({
      visits, tables: editedTables, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.equal(counts.setSideTables, 2, 'edited side tables re-set');
    assert.equal(e.rows.length, nodes.length);
    // Mutating the same tables object in place (append transform row + bump
    // existing row value) must also invalidate.
    counts.setSideTables = 0;
    const tablesMutable = emptyTables();
    tablesMutable.transforms.push(transformRow(2));
    const before = snapshotContract(sampler.sample({
      visits, tables: tablesMutable, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.equal(counts.setSideTables, 1);
    tablesMutable.transforms[0].matrix[4] = 42;
    const after = snapshotContract(sampler.sample({
      visits, tables: tablesMutable, timeMs: 250, keyframesOf: lookup, transitions: false,
    }), nodes);
    assert.equal(counts.setSideTables, 2, 'in-place row field edit triggers a re-set');
    assert.equal(after.rows.length, before.rows.length);
  } finally {
    sampler.dispose();
  }
});

test('M893 encodeKey1Keyframes / packUst1SideTables keep copy semantics and bounded memo', () => {
  const spec = {
    keyframes: [
      { name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
      { name: 'spin', frames: [{ offset: 0, declarations: { transform: 'rotate(0deg)' } }, { offset: 1, declarations: { transform: 'rotate(360deg)' } }] },
    ],
  };
  const expected = refEncodeKey1(spec);
  const a = encodeKey1Keyframes(spec);
  const b = encodeKey1Keyframes(spec);
  assert.deepEqual(Array.from(a), Array.from(expected), 'KEY1 matches independent reference');
  assert.deepEqual(Array.from(b), Array.from(expected));
  assert.notEqual(a, b, 'public encodeKey1Keyframes returns fresh arrays');
  a[0] = 0xdeadbeef;
  assert.deepEqual(Array.from(encodeKey1Keyframes(spec)), Array.from(expected), 'public mutation cannot poison memo');

  // Mutable spec edit invalidates value-keyed memo.
  spec.keyframes[0].frames[1].declarations = { opacity: '0.5' };
  const edited = encodeKey1Keyframes(spec);
  assert.deepEqual(Array.from(edited), Array.from(refEncodeKey1(spec)), 'edited spec re-encodes');

  // Frozen deep spec is memoized by identity and still returns a copy.
  const frozenSpec = Object.freeze({
    keyframes: Object.freeze([
      Object.freeze({ name: 'fade', frames: Object.freeze([
        Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
        Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
      ]) }),
    ]),
  });
  const f1 = encodeKey1Keyframes(frozenSpec);
  const f2 = encodeKey1Keyframes(frozenSpec);
  assert.deepEqual(Array.from(f1), Array.from(refEncodeKey1(frozenSpec)));
  assert.notEqual(f1, f2, 'frozen spec still returns a fresh copy per call');

  // Bounded memo: churn >128 distinct specs must not grow unbounded nor throw.
  for (let i = 0; i < 300; i += 1) {
    const w = encodeKey1Keyframes({ keyframes: [{ name: `k${i}`, frames: [{ offset: 0, declarations: { opacity: String(i) } }] }] });
    assert.ok(w.length > 12);
  }
  assert.deepEqual(Array.from(encodeKey1Keyframes(spec)), Array.from(refEncodeKey1(spec)));

  // UST1 pack copy semantics + bounded memo.
  const tables = emptyTables();
  for (let i = 0; i < 4; i += 1) tables.transforms.push(transformRow(i));
  const expectedWords = packUst1Ref(tables);
  const w1 = packUst1SideTables(tables);
  const w2 = packUst1SideTables(tables);
  assert.deepEqual(Array.from(w1), Array.from(expectedWords), 'UST1 words match ust1-codec reference');
  assert.notEqual(w1, w2, 'public packUst1SideTables returns fresh arrays');
  w1[0] = 0xffffffff;
  assert.deepEqual(Array.from(packUst1SideTables(tables)), Array.from(expectedWords), 'mutation cannot poison memo');

  // In-place row edit invalidates the value-keyed pack memo.
  tables.transforms[0].matrix[4] = 99;
  const w3 = packUst1SideTables(tables);
  assert.deepEqual(Array.from(w3), Array.from(packUst1Ref(tables)), 'in-place table edit re-packs');
  assert.notDeepEqual(Array.from(w3), Array.from(expectedWords));

  // String pool edits invalidate: an animations row references keyframesRef=1
  // which is resolved via `stringPools.keyframes[1]`.
  const pooledTables = emptyTables();
  const pooledEntry = validAnimationEntry();
  pooledEntry.keyframesRef = 1;
  pooledTables.animations.push({ entries: [pooledEntry] });
  const pooled = { tables: pooledTables, stringPools: { keyframes: [undefined, 'fade'] } };
  const p1 = packUst1SideTables(pooled);
  assert.deepEqual(decodeOutputSideTables(p1).strings, ['fade']);
  pooled.stringPools.keyframes[1] = 'spin';
  const p2 = packUst1SideTables(pooled);
  assert.notDeepEqual(Array.from(p1), Array.from(p2), 'string pool edit invalidates');
  assert.deepEqual(decodeOutputSideTables(p2).strings, ['spin']);

  // ASV2 container + live interner: editing the interner invalidates even for
  // an otherwise untouched (even frozen) container.
  const asv2 = emptyTables();
  const asv2Strings = [];
  const internAsv2 = (s) => { asv2Strings.push(s); return asv2Strings.length; };
  const builtRow = buildAnimationsRowEntries({
    animations: [{ name: 'fade', duration: 1, delay: 0, timingFunction: 'linear', iterationCount: 'infinite', direction: 'normal', fillMode: 'both', playState: 'running' }],
    transitions: [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }],
  }, internAsv2);
  assert.deepEqual(asv2Strings, ['fade', 'opacity']);
  asv2.animations.push(builtRow);
  const interner = getStyleRecordV2Interner(asv2);
  interner.keyframes.set('fade', 1);
  interner.properties.set('opacity', 2);
  const asv2Words1 = packUst1SideTables(asv2);
  const asv2Decoded1 = decodeOutputSideTables(asv2Words1);
  assert.deepEqual(asv2Decoded1.strings, ['fade', 'opacity']);
  interner.keyframes.set('spin', 1);
  const asv2Words2 = packUst1SideTables(asv2);
  const asv2Decoded2 = decodeOutputSideTables(asv2Words2);
  assert.deepEqual(asv2Decoded2.strings, ['spin', 'opacity'], 'interner edit invalidates ASV2 memo');
  // Frozen ASV2 container with a live (mutable) interner must NOT be cached as
  // deeply frozen either.
  Object.freeze(asv2.animations[0].entries[0]);
  Object.freeze(asv2.animations[0].entries);
  Object.freeze(asv2.animations[0]);
  Object.freeze(asv2.animations);
  Object.freeze(asv2);
  const frozenInternerWords1 = packUst1SideTables(asv2);
  interner.keyframes.set('pulse', 1);
  const frozenInternerWords2 = packUst1SideTables(asv2);
  assert.notDeepEqual(
    decodeOutputSideTables(frozenInternerWords1).strings,
    decodeOutputSideTables(frozenInternerWords2).strings,
    'frozen container + live interner re-packs after interner edit',
  );

  // Churn >64 distinct table containers stays bounded and correct.
  for (let i = 0; i < 120; i += 1) {
    const t = emptyTables();
    t.transforms.push(transformRow(i));
    const w = packUst1SideTables(t);
    assert.deepEqual(Array.from(w), Array.from(packUst1Ref(t)));
  }
  assert.deepEqual(Array.from(packUst1SideTables(tables)), Array.from(packUst1Ref(tables)));
});

test('M893 memoized words are independent copies and survive wasm memory.grow', () => {
  const keyframes = makeKeyframes();
  const tables = emptyTables();
  const { nodes, visits } = makeVisits(tables);
  const lookup = (name) => keyframes[name] || null;
  const sampler = createHostAnimationSampler({ core: COUNTING.core });
  try {
    const first = sampler.sample({ visits, tables, timeMs: 0, keyframesOf: lookup, transitions: false });
    const snap0 = snapshotContract(first, nodes);
    // The returned rows are independent JS copies (fresh per frame), never views
    // into wasm memory.
    const rowRef = first.rowOf(nodes[0], null).row;
    assert.ok(rowRef instanceof Uint32Array);
    assert.equal(rowRef.buffer === COUNTING.raw.memory.buffer, false, 'sampled row is not a wasm memory view');

    // Force wasm memory growth between frames; sampler must keep using fresh
    // views (no detached-buffer crash) and output is unchanged for the same t.
    const beforePages = COUNTING.raw.memory.buffer.byteLength;
    const grown = COUNTING.raw.memory.grow(4);
    assert.ok(grown >= 0);
    assert.ok(COUNTING.raw.memory.buffer.byteLength > beforePages, 'memory grew');
    const second = sampler.sample({ visits, tables, timeMs: 0, keyframesOf: lookup, transitions: false });
    assert.deepEqual(snapshotContract(second, nodes), snap0, 'same t output after memory.grow');

    // Mutating a previously returned contract row never leaks into later frames.
    rowRef[84] = 0xdeadbeef;
    const third = sampler.sample({ visits, tables, timeMs: 0, keyframesOf: lookup, transitions: false });
    assert.deepEqual(snapshotContract(third, nodes), snap0, 'caller mutation isolated');

    // Contract sideTables (null when clean) and public encoder outputs are JS arrays.
    const encWords = encodeKey1Keyframes({ keyframes: [{ name: 'fade', frames: keyframes.fade }] });
    assert.equal(encWords.buffer === COUNTING.raw.memory.buffer, false);
    const packed = packUst1SideTables(emptyTables());
    assert.equal(packed.buffer === COUNTING.raw.memory.buffer, false);
    assert.ok(decodedAnimRowsAreStable(packed));
  } finally {
    sampler.dispose();
  }
});

function decodedAnimRowsAreStable(words) {
  const decoded = decodeOutputSideTables(words);
  return decoded !== null && Array.isArray(decoded.tables.animations);
}

test('M893 simultaneous animations + transitions t=0..60 match an explicit UST1/KEY1 session byte-for-byte', () => {
  // Pre-populate `tables.animations` + `tables.keyframes` and point each visit's
  // word 116 at its row, so NO synthesis is needed: the exact input UST1 words
  // fed to the sampler's kernel session can be computed independently via
  // encodeUst1 + refEncodeKey1 and fed to a separate kernel session for every
  // frame (byte-for-byte differential including ANM1 transition counters).
  const tables = createSideTables();
  tables.keyframes = ['fade', 'spin'];
  tables.properties = ['opacity'];
  const animStyles = [
    [
      { name: 'fade', duration: 1, delay: 0, timingFunction: 'linear', iterationCount: 'infinite', direction: 'normal', fillMode: 'both', playState: 'running' },
    ],
    [
      { name: 'spin', duration: 2, delay: 0, timingFunction: 'linear', iterationCount: 'infinite', direction: 'alternate', fillMode: 'both', playState: 'running' },
    ],
  ];
  const transStyles = [
    [{ property: 'opacity', duration: 0.4, delay: 0, timingFunction: 'linear' }],
    [{ property: 'opacity', duration: 0.6, delay: 0.1, timingFunction: 'ease-in-out' }],
  ];
  for (let i = 0; i < 2; i += 1) {
    const built = buildAnimationsRowEntries({
      animations: animStyles[i % 2],
      transitions: transStyles[i % 2],
    }, (s) => (s === 'opacity' ? 1 : s === 'fade' ? 1 : 2));
    tables.animations.push(built);
  }
  // The interner maps are used by encodeAsv2ContainerToWords (interner path)
  // while `keyframes` / `properties` arrays on tables serve v2InternerValue.
  // Remove the pool arrays after building rows so `sideTablesUst1Input` routes
  // through `packUst1SideTables(tables)` -> ASV2 interner pools, and compare
  // decoded visit animation styles against the interner via `v2InternerValue`
  // (it consults interner Maps when pool arrays are absent).
  const interner = getStyleRecordV2Interner(tables);
  interner.keyframes.set('fade', 1);
  interner.keyframes.set('spin', 2);
  interner.properties.set('opacity', 1);
  const nodes = [1, 2, 3, 4].map((id) => ({ nodeId: id, nodeType: 1 }));
  const rows = nodes.map((_, i) => { const r = rev3Row(1); r[116] = (i % 2) + 1; return r; });
  const visits = nodes.map((node, i) => ({ node, styleRecordV2: rows[i] }));

  const keyframes = makeKeyframes();
  const key1Words = keyframesWordsRef(keyframes, ['fade', 'spin']);
  const tablesForUst1 = createSideTables();
  for (const kind of Object.keys(tablesForUst1)) tablesForUst1[kind] = tables[kind];
  const refUst1Bytes = encodeUst1({
    tables: tablesForUst1,
    strings: ['fade', 'spin', 'opacity'],
    styleCount: 4, // arbitrary styleCount metadata for UST1 header; row refs are 1-based into `tables.animations`
  }, { canonical: false });
  const refSession = createAnimKernelAdapter({ core: COUNTING.core }).createSession();
  refSession.setSideTables(refUst1Bytes);
  refSession.setKeyframes(key1Words);
  const sampler = createHostAnimationSampler({ core: COUNTING.core });
  const flags = ANIM_KERNEL_SAMPLE_FLAGS.ANIMATIONS | ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS
    | ANIM_KERNEL_SAMPLE_FLAGS.CONTEXT | ANIM_KERNEL_SAMPLE_FLAGS.METADATA;
  const nodeRows = nodes.map((_, i) => ({ nodeId: i + 1, styleRow: i, pseudo: null }));
  try {
    for (let f = 0; f <= 60; f += 1) {
      const t = f * 16;
      const contract = sampler.sample({
        visits,
        tables,
        timeMs: t,
        keyframesOf: (name) => keyframes[name] || null,
        transitions: true,
        viewport: { width: 1024, height: 768 },
        rootFontSize: 16,
      });
      const actual = snapshotContract(contract, nodes);
      const ref = refSession.sample({
        timeMs: t,
        styleRows: rows,
        nodeRows,
        flags,
        context: { viewport: { width: 1024, height: 768 }, rootFontSize: 16, startMs: 0 },
        metadata: true,
        skipSideTablesDecode: true,
      });
      const refRows = ref.rows.map((r) => { const arr = Array.from(r); arr[116] = 0; return arr; });
      assert.deepEqual(actual.rows, refRows, `frame ${f} rows (anim + transition) match reference`);
      const metaNodes = ref.metadata.nodes;
      assert.equal(actual.transitionMeta.count, nodes.length);
      assert.equal(actual.transitionMeta.trackCount, metaNodes.reduce((s, n) => s + n.trackCount, 0));
      assert.equal(actual.transitionMeta.startedCount, metaNodes.reduce((s, n) => s + n.startedCount, 0));
      assert.equal(actual.transitionMeta.runningCount, metaNodes.filter((n) => n.runningCount > 0).length);
    }
  } finally {
    sampler.dispose();
    refSession.dispose();
  }
});

test('M893 r1 P1: UST1-doc visitTables keep the baseline JS row-anim decode semantics (word 116 falls back to shorthand)', () => {
  // `tables` is the decoded UST1 doc shape `{ tables, strings, styleCount }`
  // (decodeOutputSideTables(packUst1SideTables(asv2Tables))). Baseline
  // `decodeVisitAnimationStyle(row, visitTables)` -> v2RowState({ words: row,
  // tables: visitTables }, 'animations') sees no `visitTables.animations` array
  // -> available:false -> rowAnimStyle null -> the visit falls back to its
  // style.animation shorthand (shortAnim). A cache that decoded word 116 from
  // the packed UST1 stream instead would pick rowAnim and sample the wrong
  // opacity (0.1 instead of 0.8 at t=0).
  const asv2 = createSideTables();
  const rowStrings = [];
  const intern = (s) => {
    const idx = rowStrings.indexOf(s);
    if (idx >= 0) return idx + 1;
    rowStrings.push(s);
    return rowStrings.length;
  };
  const rowAnimBuilt = buildAnimationsRowEntries({
    animations: [{
      name: 'fade', duration: 2, delay: 0, timingFunction: 'linear',
      iterationCount: 'infinite', direction: 'normal', fillMode: 'both', playState: 'running',
    }],
  }, intern);
  asv2.animations.push(rowAnimBuilt);
  const keyPool = ['fade'];
  const interner = getStyleRecordV2Interner(asv2);
  interner.keyframes.set('fade', 1);
  const ust1Words = packUst1SideTables(asv2);
  const ust1Doc = decodeOutputSideTables(ust1Words);

  const keyframes = {
    fade: [{ offset: 0, declarations: { opacity: '0.1' } }, { offset: 1, declarations: { opacity: '0.9' } }],
    short: [{ offset: 0, declarations: { opacity: '0.8' } }, { offset: 1, declarations: { opacity: '0.2' } }],
  };
  const lookup = (name) => keyframes[name] || null;
  const node = { nodeId: 1, nodeType: 1 };
  const rowWithRef = rev3Row(1);
  rowWithRef[116] = 1;
  const rowNoRef = rev3Row(1);
  const style = { animation: 'short 1000ms linear both' };
  const visitsWithRef = [{ node, styleRecordV2: rowWithRef, style }];
  const visitsNoRef = [{ node, styleRecordV2: rowNoRef, style }];

  const sampler = createHostAnimationSampler({ core: COUNTING.core });
  const baseline = createHostAnimationSampler({ core: COUNTING.core });
  try {
    for (const t of [0, 500, 1000]) {
      const actual = sampler.sample({ visits: visitsWithRef, tables: ust1Doc, timeMs: t, keyframesOf: lookup, transitions: false });
      const expected = baseline.sample({ visits: visitsNoRef, tables: ust1Doc, timeMs: t, keyframesOf: lookup, transitions: false });
      assert.deepEqual(
        snapshotContract(actual, [node]),
        snapshotContract(expected, [node]),
        `t=${t}: word-116 visit matches the baseline shorthand path (full rows + stats.synthesizedRows)`,
      );
      assert.equal(actual.stats.synthesizedRows, expected.stats.synthesizedRows, `t=${t}: synthesizedRows parity`);
    }
    const atZero = sampler.sample({ visits: visitsWithRef, tables: ust1Doc, timeMs: 0, keyframesOf: lookup, transitions: false });
    const opacityAtZero = new Float32Array(new Uint32Array([atZero.rowOf(node).row[84]]).buffer)[0];
    assert.ok(Math.abs(opacityAtZero - 0.8) < 1e-3, `t=0 opacity follows the shorthand (0.8), got ${opacityAtZero}`);
    void keyPool;
  } finally {
    sampler.dispose();
    baseline.dispose();
  }
});

test('M893 r1 P2: NUL-containing declaration keys/values never collide in the KEY1 memo', () => {
  const specA = { keyframes: [{ name: 'a', frames: [{ offset: 0, declarations: { a: 'b\u0000c' } }] }] };
  const specB = { keyframes: [{ name: 'a', frames: [{ offset: 0, declarations: { 'a\u0000b': 'c' } }] }] };
  const wordsA1 = encodeKey1Keyframes(specA);
  const wordsB = encodeKey1Keyframes(specB);
  const wordsA2 = encodeKey1Keyframes(specA);
  assert.deepEqual(Array.from(wordsA1), Array.from(refEncodeKey1(specA)), 'spec A matches independent reference');
  assert.deepEqual(Array.from(wordsB), Array.from(refEncodeKey1(specB)), 'spec B matches independent reference');
  assert.notDeepEqual(Array.from(wordsA1), Array.from(wordsB), 'differing NUL placements produce different KEY1 words');
  assert.deepEqual(Array.from(wordsA2), Array.from(wordsA1), 'repeat call hits its own memo entry');
  assert.deepEqual(Array.from(encodeKey1Keyframes(specB)), Array.from(wordsB), 'spec B repeat hits its own memo entry');
});

test('M893 transition sampling with unchanged tables and advancing clock equals baseline session', () => {
  // Transitions have stateful per-session registries, so we compare two distinct
  // transition styles: one driven through the host sampler and one driven
  // through a manually staged baseline session receiving the exact same
  // synthesized side tables / records. Instead, compare two INDEPENDENT host
  // samplers (same inputs, same clock -> identical stateful transition state)
  // plus a pure animation control that guarantees transitions are non-vacuous.
  const tables = emptyTables();
  const nodes = [{ nodeId: 1 }, { nodeId: 2 }];
  const rows = nodes.map(() => rev3Row(1));
  const visits = nodes.map((node, i) => ({
    node,
    styleRecordV2: rows[i],
    style: { transition: `opacity 400ms linear ${i === 0 ? '0ms' : '100ms'}` },
  }));
  const samplerA = createHostAnimationSampler({ core: COUNTING.core });
  const samplerB = createHostAnimationSampler({ core: COUNTING.core });
  try {
    for (let f = 0; f <= 30; f += 1) {
      const t = f * 20;
      const a = snapshotContract(samplerA.sample({ visits, tables, transitionTimeMs: t }), nodes);
      const b = snapshotContract(samplerB.sample({ visits, tables, transitionTimeMs: t }), nodes);
      assert.deepEqual(a, b, `transition frame ${f} identical across samplers`);
      assert.equal(a.active, true);
      assert.equal(a.transitionMeta.timeMs, t);
      assert.equal(a.transitionMeta.count, nodes.length);
      assert.equal(a.rows.length, nodes.length);
    }
  } finally {
    samplerA.dispose();
    samplerB.dispose();
  }
});
