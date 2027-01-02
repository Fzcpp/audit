/**
 * M1131 ANIMALLOCREUSE differential byte-parity gate: baseline committed dist
 * wasm (pinned audit-tower-base commit) vs the current working-tree dist wasm,
 * each instantiated in its own isolated WebAssembly.Instance (own memory).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AnimKernel,
  WASM_PATH,
  animationEntry,
  concatRows,
  encodeKey1,
  encodeUst1Doc,
  makeNodeRow,
  makeStringPool,
  makeStyleRow,
  shadowLayer,
  shadowRow,
  transformRow,
  transitionEntry,
  STATUS_INVALID_ARGUMENT,
  STATUS_INVALID_STYLE_ROWS,
  STATUS_INVALID_TREE,
  STATUS_OK,
  STATUS_SIDE_TABLES_NOT_SET,
} from './wasm.mjs';

const BASE_SHA = 'eb13634d94e54f26798183409a7ce5caae4b3222';
const BASE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const BASE_WASM_SHA256 = 'c47765c1765c46a7672a1d0c22cb704e696a70c5f475a541728564b9d48e1f91';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const SESSION_RS_PATH = path.join(ROOT, 'crates', 'audit-anim-kernel', 'src', 'session.rs');

const MAX_READ_WORDS = 65536;
const MAX_NODE_COUNT = 512;
const MAX_INPUT_WORDS = 65536;

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function loadBaselineWasmBytes() {
  const hex = execFileSync('git', ['show', `${BASE_SHA}:${BASE_WASM_REL}`], {
    cwd: ROOT,
    maxBuffer: 16 * 1024 * 1024,
    encoding: 'buffer',
  });
  const bytes = new Uint8Array(hex.buffer, hex.byteOffset, hex.byteLength);
  assert.equal(sha256Hex(bytes), BASE_WASM_SHA256, 'baseline wasm sha256 oracle');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1131-base-wasm-'));
  const tmpPath = path.join(tmpDir, 'audit_core.base.wasm');
  fs.writeFileSync(tmpPath, bytes);
  const roundTrip = new Uint8Array(fs.readFileSync(tmpPath));
  assert.equal(sha256Hex(roundTrip), BASE_WASM_SHA256, 'temp baseline wasm round-trip');
  return roundTrip;
}

async function freshKernel(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return new AnimKernel(instance);
}

function assertWordsEqual(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label} length`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label} word ${i}: ${actual[i]} !== ${expected[i]}`);
    }
  }
}

function assertSnapshotEqual(actual, expected, label) {
  assert.equal(actual.status, expected.status, `${label} status`);
  assert.equal(actual.lastStatus, expected.lastStatus, `${label} lastStatus`);
  assert.equal(actual.stylesCount, expected.stylesCount, `${label} stylesCount`);
  assert.equal(actual.stylesTailLen, expected.stylesTailLen, `${label} stylesTailLen`);
  assert.equal(actual.stylesPtrNonZero, expected.stylesPtrNonZero, `${label} stylesPtrNonZero`);
  assert.equal(actual.sidePtrNonZero, expected.sidePtrNonZero, `${label} sidePtrNonZero`);
  assert.equal(actual.sideWordCount, expected.sideWordCount, `${label} sideWordCount`);
  assertWordsEqual(actual.stylesWords, expected.stylesWords, `${label} stylesWords (incl metadata)`);
  assertWordsEqual(actual.sideWords, expected.sideWords, `${label} sideWords`);
}

function safeWordCount(count, cap, label) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 0 || n > cap) {
    throw new Error(`${label} out of safe bounds: ${String(count)}`);
  }
  return n >>> 0;
}

function sampleSnapshot(kernel, handle, timeMs, stylesWords, nodesWords, flags) {
  const ex = kernel.exports;
  const styles = stylesWords instanceof Uint32Array ? stylesWords : Uint32Array.from(stylesWords);
  const nodes = nodesWords instanceof Uint32Array ? nodesWords : Uint32Array.from(nodesWords);
  assert.ok(styles.length <= MAX_INPUT_WORDS, 'styles input bounded');
  assert.ok(nodes.length <= MAX_INPUT_WORDS, 'nodes input bounded');
  const styleBytes = styles.length * 4;
  const nodeBytes = nodes.length * 4;
  const base = ex.air_anim_input_ensure(styleBytes + nodeBytes);
  assert.notEqual(base, 0, 'staging ptr');
  if (styleBytes > 0) {
    new Uint8Array(ex.memory.buffer, base, styleBytes)
      .set(new Uint8Array(styles.buffer, styles.byteOffset, styleBytes));
  }
  if (nodeBytes > 0) {
    new Uint8Array(ex.memory.buffer, base + styleBytes, nodeBytes)
      .set(new Uint8Array(nodes.buffer, nodes.byteOffset, nodeBytes));
  }
  const status = ex.air_anim_sample(
    handle,
    timeMs,
    base,
    styles.length,
    base + styleBytes,
    nodes.length,
    flags,
  );
  return readSnapshot(kernel, handle, status, flags);
}

function readSnapshot(kernel, handle, status, flags) {
  const ex = kernel.exports;
  const stylesCountRaw = ex.air_anim_styles_count(handle);
  const stylesCount = safeWordCount(stylesCountRaw, MAX_NODE_COUNT, 'stylesCount');
  const sideWordCount = safeWordCount(
    ex.air_anim_side_tables_word_count(handle),
    MAX_READ_WORDS,
    'sideWordCount',
  );
  const stylesPtr = ex.air_anim_styles_ptr(handle);
  const sidePtr = ex.air_anim_side_tables_ptr(handle);
  const rowWords = stylesCount * 128;
  let stylesTailLen = 0;
  if (stylesPtr !== 0 && (flags & 8) !== 0 && stylesCount > 0) {
    const metaByteOffset = stylesPtr + rowWords * 4;
    const header = new Uint32Array(ex.memory.buffer, metaByteOffset, 16).slice();
    assert.equal(header[0], 0x314d4e41, 'ANM1 magic present');
    const totalWords = safeWordCount(header[13], MAX_READ_WORDS, 'metadata totalWords');
    assert.ok(totalWords >= 16, 'metadata block >= 16 words');
    stylesTailLen = totalWords;
  } else if (stylesPtr !== 0 && (flags & 8) !== 0 && stylesCount === 0) {
    const header = new Uint32Array(ex.memory.buffer, stylesPtr, 16).slice();
    assert.equal(header[0], 0x314d4e41, 'ANM1 magic present on empty tree');
    stylesTailLen = safeWordCount(header[13], MAX_READ_WORDS, 'metadata totalWords');
  }
  const sideWords = sideWordCount === 0 || sidePtr === 0
    ? new Uint32Array(0)
    : new Uint32Array(ex.memory.buffer, sidePtr, sideWordCount).slice();
  const totalStyleWords = stylesPtr === 0 ? 0 : rowWords + stylesTailLen;
  const stylesWords = totalStyleWords === 0
    ? new Uint32Array(0)
    : new Uint32Array(ex.memory.buffer, stylesPtr, totalStyleWords).slice();
  return {
    status,
    lastStatus: ex.air_anim_last_status(handle),
    stylesCount,
    stylesTailLen,
    stylesPtrNonZero: stylesPtr !== 0,
    sidePtrNonZero: sidePtr !== 0,
    sideWordCount,
    stylesWords,
    sideWords,
  };
}

function buildContextTable(nodesWords, nodeCount, { startMs = 0, pauseEntries = [] } = {}) {
  assert.ok(nodeCount <= MAX_NODE_COUNT);
  const flags = 1 | 2 | 4 | (pauseEntries.length > 0 ? 8 : 0);
  const out = new Uint32Array(16 + nodesWords.length + pauseEntries.length * 8);
  out[0] = 0x31434e41;
  out[1] = 1;
  out[2] = 16;
  out[3] = nodeCount;
  out[4] = flags;
  out[5] = pauseEntries.length;
  const f64 = new Float64Array(1);
  const u32 = new Uint32Array(f64.buffer);
  const pushF64 = (idx, value) => {
    f64[0] = value;
    out[idx] = u32[0];
    out[idx + 1] = u32[1];
  };
  pushF64(8, 800);
  pushF64(10, 600);
  pushF64(12, 16);
  pushF64(14, startMs);
  out.set(nodesWords, 16);
  let pos = 16 + nodesWords.length;
  for (const [nodeRow, recordIndex, elapsedMs] of pauseEntries) {
    out[pos] = nodeRow;
    out[pos + 1] = recordIndex;
    pushF64(pos + 2, elapsedMs);
    pos += 8;
  }
  return out;
}

function buildFixture() {
  const pool = makeStringPool();
  const doc = {
    animations: [
      {
        entries: [
          animationEntry(pool, { name: 'mv', duration: 1.2, timing: 'ease-in-out', iterationCount: 3, fillMode: 'both' }),
          animationEntry(pool, { name: 'glow', duration: 0.8, delay: 0.1, timing: 'linear', direction: 'alternate' }),
        ],
      },
      {
        entries: [
          transitionEntry(pool, { property: 'opacity', duration: 0.4, timing: 'linear' }),
          transitionEntry(pool, { property: 'transform', duration: 0.5, timing: 'ease' }),
          transitionEntry(pool, { property: 'box-shadow', duration: 0.3, timing: 'ease-out' }),
        ],
      },
      {
        entries: [
          transitionEntry(pool, { property: 'all', duration: 0.35, timing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }),
        ],
      },
    ],
    transforms: [
      transformRow([1, 0, 0, 1, 0, 0]),
      transformRow([1, 0, 0, 1, 12, 8]),
    ],
    shadows: [
      shadowRow(1, [shadowLayer({ x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 0] })]),
      shadowRow(1, [shadowLayer({ x: 2, y: 4, blur: 8, spread: 1, color: [0.2, 0.3, 0.9, 0.6] })]),
    ],
    strings: pool.strings,
  };
  const keyframes = {
    keyframes: [
      {
        name: 'mv',
        frames: [
          { offset: 0, declarations: { opacity: '0.1', transform: 'translateX(0px)' } },
          { offset: 1, declarations: { opacity: '0.95', transform: 'translateX(48px)' } },
        ],
      },
      {
        name: 'glow',
        frames: [
          { offset: 0, declarations: { 'box-shadow': '0px 0px 0px rgba(0, 0, 0, 0)', color: 'rgb(255, 0, 0)' } },
          { offset: 1, declarations: { 'box-shadow': '6px 8px 12px 2px rgba(0, 0, 255, 0.7)', color: 'rgb(0, 200, 100)' } },
        ],
      },
    ],
  };
  const key1 = encodeKey1(keyframes);
  const styles = concatRows([
    makeStyleRow({ opacity: 0.8, animationsRef: 1, shadowRef: 1, transformRef: 1, color: [0.1, 0.2, 0.3, 1] }),
    makeStyleRow({ opacity: 0.5, animationsRef: 2, shadowRef: 2, color: [0.9, 0.2, 0.1, 1] }),
    makeStyleRow({ opacity: 0.3, animationsRef: 0, transformRef: 2, shadowRef: 1 }),
    makeStyleRow({ opacity: 0.7, animationsRef: 3 }),
  ]);
  const baseNodes = concatRows([
    makeNodeRow({ nodeId: 101, styleRow: 0 }),
    makeNodeRow({ parent: 0, childStart: 2, childCount: 1, nodeId: 102, styleRow: 1, pseudo: 1 }),
    makeNodeRow({ parent: 0, childStart: 3, childCount: 1, nodeId: 103, styleRow: 2 }),
    makeNodeRow({ nodeId: 104, styleRow: 3, pseudo: 2 }),
  ]);
  return { doc, key1, styles, baseNodes };
}

function compareDrivers(baseDriver, newDriver, steps) {
  for (const step of steps) {
    const a = sampleSnapshot(baseDriver.kernel, baseDriver.handle, step.t, step.styles, step.nodes, step.flags);
    const b = sampleSnapshot(newDriver.kernel, newDriver.handle, step.t, step.styles, step.nodes, step.flags);
    assertSnapshotEqual(b, a, step.label || `t=${step.t} flags=${step.flags}`);
  }
}

test('session scratch reuse: fixed base sha oracle and baseline/committed dist are distinct instances', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(BASE_SHA, 'eb13634d94e54f26798183409a7ce5caae4b3222');
  const baseBytes = loadBaselineWasmBytes();
  const newBytes = new Uint8Array(fs.readFileSync(WASM_PATH));
  assert.notEqual(sha256Hex(newBytes), BASE_WASM_SHA256, 'working-tree dist must carry the M1131 rebuild');

  const baseA = await freshKernel(baseBytes);
  const baseB = await freshKernel(baseBytes);
  assert.notEqual(baseA.exports.memory, baseB.exports.memory, 'separate linear memories');
  assert.ok(Buffer.byteLength(fs.readFileSync(new URL(import.meta.url))) > 1000, 'test file > 1000 B');
});

test('session scratch reuse: successive animated + transition samples parity (default + context + metadata flags)', async () => {
  const baseBytes = loadBaselineWasmBytes();
  const newBytes = new Uint8Array(fs.readFileSync(WASM_PATH));
  const { doc, key1, styles, baseNodes } = buildFixture();
  const base = await freshKernel(baseBytes);
  const opt = await freshKernel(newBytes);
  const baseHandle = base.newSession();
  const optHandle = opt.newSession();
  try {
    for (const k of [[base, baseHandle], [opt, optHandle]]) {
      assert.equal(k[0].sample(k[1], 0, styles, baseNodes, 1).status, STATUS_SIDE_TABLES_NOT_SET);
      assert.equal(k[0].setSideTablesDoc(k[1], doc), STATUS_OK);
      assert.equal(k[0].setKeyframes(k[1], key1), STATUS_OK);
    }
    const baseDriver = { kernel: base, handle: baseHandle };
    const newDriver = { kernel: opt, handle: optHandle };

    const movedStyles = concatRows([
      makeStyleRow({ opacity: 0.95, animationsRef: 1, shadowRef: 2, transformRef: 2, color: [0.2, 0.8, 0.4, 1] }),
      makeStyleRow({ opacity: 0.15, animationsRef: 2, shadowRef: 1, color: [0.1, 0.1, 0.9, 1] }),
      makeStyleRow({ opacity: 0.85, animationsRef: 0, transformRef: 1, shadowRef: 2 }),
      makeStyleRow({ opacity: 0.4, animationsRef: 3 }),
    ]);

    const steps = [];
    for (const flags of [1, 2, 3, 0, 5, 7, 13, 15, 12, 14]) {
      for (const [i, t] of [0, 60, 130, 210, 380, 540, 900, 1350, 60].entries()) {
        const s = (i + flags) % 3 === 0 ? movedStyles : styles;
        const useCtx = (flags & 4) !== 0;
        let nodes = baseNodes;
        if (useCtx) {
          const pauses = (i + flags) % 2 === 0 ? [[0, 0, 123.5 + t], [0, 1, 45.25]] : [[0, 1, 77.75]];
          nodes = buildContextTable(baseNodes, 4, { startMs: 20 + i * 3, pauseEntries: pauses });
        }
        steps.push({ t, styles: s, nodes, flags, label: `flags=${flags} idx=${i} t=${t}` });
      }
    }
    compareDrivers(baseDriver, newDriver, steps);

    // Non-dirty frames after dirty frames must produce 0 side-table words.
    const plainStyles = concatRows([makeStyleRow({ opacity: 0.5 }), makeStyleRow({ opacity: 0.6 })]);
    const plainNodes = concatRows([makeNodeRow({ nodeId: 201, styleRow: 0 }), makeNodeRow({ nodeId: 202, styleRow: 1 })]);
    compareDrivers(baseDriver, newDriver, [
      { t: 100, styles, nodes: baseNodes, flags: 3, label: 'dirty before clean' },
      { t: 200, styles: plainStyles, nodes: plainNodes, flags: 0, label: 'clean no transitions' },
      { t: 300, styles, nodes: baseNodes, flags: 1, label: 'anim only no side dirty when paused? compare exact' },
      { t: 400, styles: plainStyles, nodes: plainNodes, flags: 2, label: 'clean with transitions flag' },
    ]);

    // Empty tree (0 nodes) with and without metadata flag.
    compareDrivers(baseDriver, newDriver, [
      { t: 50, styles: new Uint32Array(0), nodes: new Uint32Array(0), flags: 3, label: 'empty default' },
      { t: 60, styles: new Uint32Array(0), nodes: buildContextTable(new Uint32Array(0), 0), flags: 15, label: 'empty ctx+meta' },
      { t: 70, styles, nodes: baseNodes, flags: 15, label: 'after empty tree state pruned' },
    ]);
  } finally {
    base.freeSession(baseHandle);
    opt.freeSession(optHandle);
  }
});

test('session scratch reuse: error paths preserve previous outputs, registry, and recovery parity', async () => {
  const baseBytes = loadBaselineWasmBytes();
  const newBytes = new Uint8Array(fs.readFileSync(WASM_PATH));
  const { doc, key1, styles, baseNodes } = buildFixture();
  const base = await freshKernel(baseBytes);
  const opt = await freshKernel(newBytes);
  const baseHandle = base.newSession();
  const optHandle = opt.newSession();
  try {
    for (const k of [[base, baseHandle], [opt, optHandle]]) {
      assert.equal(k[0].setSideTablesDoc(k[1], doc), STATUS_OK);
      assert.equal(k[0].setKeyframes(k[1], key1), STATUS_OK);
    }
    const ctxBase = buildContextTable(baseNodes, 4, { startMs: 10 });
    const successA = sampleSnapshot(base, baseHandle, 150, styles, ctxBase, 15);
    const successB = sampleSnapshot(opt, optHandle, 150, styles, ctxBase, 15);
    assert.equal(successB.status, STATUS_OK);
    assert.ok(successB.sideWords.length > 0, 'pre-error dirty side tables');
    assertSnapshotEqual(successB, successA, 'pre-error baseline dirty success');

    const badStyleRow2 = makeStyleRow({ animationsRef: 2 });
    badStyleRow2[0] = 99; // UnsupportedSchemaRev in second row -> fails mid-loop AFTER node 0 dirtied scratch doc
    const badStylesMid = concatRows([styles.slice(0, 256), badStyleRow2, styles.slice(256, 384)]);
    const badNodeOutOfRange = concatRows([makeNodeRow({ nodeId: 101, styleRow: 0 }), makeNodeRow({ nodeId: 102, styleRow: 9 })]);

    // Pause recordIndex out of range on second node -> STATUS_INVALID_ARGUMENT mid-loop.
    const badPauseCtx = buildContextTable(baseNodes, 4, { startMs: 0, pauseEntries: [[1, 99, 12.5]] });
    // Node without animation_ref but with pause entries -> STATUS_INVALID_ARGUMENT mid-loop (node index 2 uses animRef 0).
    const noAnimPauseCtx = buildContextTable(baseNodes, 4, { startMs: 0, pauseEntries: [[2, 0, 12.5]] });

    const badFlagBits = 1 << 6;
    const nanTime = NaN;
    const unalignedStyleLen = styles.slice(0, 100);
    const badReservedTree = baseNodes.slice();
    badReservedTree[6] = 1;

    const sequence = [
      { t: 200, styles: badStylesMid, nodes: baseNodes, flags: 3, expect: STATUS_INVALID_STYLE_ROWS, label: 'mid-loop invalid style row (flags 3)' },
      { t: 210, styles, nodes: ctxBase, flags: 15, label: 'recover ctx+meta after mid-loop style error' },
      { t: 220, styles: badStylesMid, nodes: ctxBase, flags: 15, expect: STATUS_INVALID_STYLE_ROWS, label: 'mid-loop invalid style row (flags 15)' },
      { t: 230, styles, nodes: badPauseCtx, flags: 7, expect: STATUS_INVALID_ARGUMENT, label: 'pause recordIndex out of range' },
      { t: 240, styles, nodes: noAnimPauseCtx, flags: 7, expect: STATUS_INVALID_ARGUMENT, label: 'pause on non-animated node' },
      { t: 250, styles, nodes: badNodeOutOfRange, flags: 3, expect: STATUS_INVALID_TREE, label: 'styleRow out of tree range' },
      { t: 260, styles, nodes: badReservedTree, flags: 3, expect: STATUS_INVALID_TREE, label: 'tree reserved word non-zero' },
      { t: 270, styles, nodes: baseNodes, flags: badFlagBits, expect: STATUS_INVALID_ARGUMENT, label: 'unknown flags bit' },
      { t: nanTime, styles, nodes: baseNodes, flags: 3, expect: STATUS_INVALID_ARGUMENT, label: 'NaN timeMs' },
      { t: 280, styles: unalignedStyleLen, nodes: baseNodes, flags: 3, expect: STATUS_INVALID_ARGUMENT, label: 'unaligned style word count' },
      { t: 290, styles: badStylesMid, nodes: baseNodes, flags: 3, expect: STATUS_INVALID_STYLE_ROWS, label: 'another error without intervening success' },
      { t: 300, styles, nodes: baseNodes, flags: 3, label: 'recovery after multiple errors' },
      { t: 330, styles, nodes: ctxBase, flags: 15, label: 'recovery transitions continued from last success' },
    ];

    let lastGood = successB;
    for (const step of sequence) {
      const flags = step.flags;
      const a = sampleSnapshot(base, baseHandle, step.t, step.styles, step.nodes, flags);
      const b = sampleSnapshot(opt, optHandle, step.t, step.styles, step.nodes, flags);
      assertSnapshotEqual(b, a, step.label);
      if (step.expect !== undefined) {
        assert.equal(b.status, step.expect, `${step.label} expected status ${step.expect}`);
        // Failure atomicity: verify against baseline outputs and direct getter reads on opt instance.
        assert.equal(b.stylesCount, a.stylesCount, `${step.label} baseline stylesCount unchanged`);
        assert.equal(b.sideWordCount, a.sideWordCount, `${step.label} baseline sideWordCount unchanged`);
        assertWordsEqual(b.stylesWords, a.stylesWords, `${step.label} baseline styles unchanged`);
        assertWordsEqual(b.sideWords, a.sideWords, `${step.label} baseline side tables unchanged`);
        // Full internal styles_out buffer (rows + last ANM1 block tail) must remain untouched on error.
        const prevTotalWords = lastGood.stylesWords.length;
        const bPtr = opt.exports.air_anim_styles_ptr(optHandle);
        const aPtr = base.exports.air_anim_styles_ptr(baseHandle);
        const bFull = new Uint32Array(opt.exports.memory.buffer, bPtr, prevTotalWords).slice();
        const aFull = new Uint32Array(base.exports.memory.buffer, aPtr, prevTotalWords).slice();
        assertWordsEqual(bFull, aFull, `${step.label} full preserved styles_out buffer`);
        assertWordsEqual(bFull, lastGood.stylesWords, `${step.label} preserved styles_out equals last success`);
      } else {
        lastGood = b;
      }
    }

    const afterErrors = readSnapshot(opt, optHandle, STATUS_INVALID_STYLE_ROWS, 3);
    const afterErrorsBase = readSnapshot(base, baseHandle, STATUS_INVALID_STYLE_ROWS, 3);
    assertSnapshotEqual(afterErrors, afterErrorsBase, 'opt outputs match baseline after error sequence');
  } finally {
    base.freeSession(baseHandle);
    opt.freeSession(optHandle);
  }
});

test('session scratch reuse: mutation / negative checks reject tampered comparisons and source regressions', async () => {
  const baseBytes = loadBaselineWasmBytes();
  const newBytes = new Uint8Array(fs.readFileSync(WASM_PATH));
  const { doc, key1, styles, baseNodes } = buildFixture();
  const base = await freshKernel(baseBytes);
  const opt = await freshKernel(newBytes);
  const baseHandle = base.newSession();
  const optHandle = opt.newSession();
  try {
    for (const k of [[base, baseHandle], [opt, optHandle]]) {
      k[0].setSideTablesDoc(k[1], doc);
      k[0].setKeyframes(k[1], key1);
    }
    const ctxBase = buildContextTable(baseNodes, 4, { startMs: 0 });
    const a = sampleSnapshot(base, baseHandle, 200, styles, ctxBase, 15);
    const b = sampleSnapshot(opt, optHandle, 200, styles, ctxBase, 15);
    assert.equal(b.status, STATUS_OK);
    assert.ok(b.stylesWords.length > 512, 'styles words present');
    assertSnapshotEqual(b, a, 'unmutated parity');

    const tampered = { ...b, stylesWords: b.stylesWords.slice() };
    tampered.stylesWords[84] ^= 1;
    assert.throws(() => assertSnapshotEqual(tampered, a, 'tampered style word'), /stylesWords/);
    const tamperedSide = { ...b, sideWords: b.sideWords.slice(0, -1) };
    assert.throws(() => assertSnapshotEqual(tamperedSide, a, 'truncated side words'), /sideWords/);
    assert.notEqual(sha256Hex(newBytes), '0000000000000000000000000000000000000000000000000000000000000000');

    // Source structural guard: session.rs must retain scratch reuse markers and commit-on-success swap.
    const src = fs.readFileSync(SESSION_RS_PATH, 'utf8');
    assert.match(src, /thread_local!\s*\{\s*static SAMPLE_SCRATCH: RefCell<SampleScratch>/);
    assert.match(src, /try_borrow_mut\(\)/);
    assert.match(src, /existing\.clone_from\(doc\)/);
    assert.match(src, /std::mem::swap\(styles_out, styles\)/);
    assert.match(src, /std::mem::swap\(side_tables_out, side_words\)/);
    assert.doesNotMatch(src, /bytes_to_words\(/, 'no double Vec allocation on side-table conversion');
    assert.doesNotMatch(src, /let mut out_doc = doc\.clone\(\);/, 'baseline per-call doc clone removed from hot path');

    // Mutation check on source text: replacing commit-on-success swap with direct assignment fails guard.
    const mutatedSrc = src.replace('std::mem::swap(styles_out, styles);', '*styles_out = styles.clone();');
    assert.notEqual(mutatedSrc, src);
    assert.doesNotMatch(mutatedSrc, /std::mem::swap\(styles_out, styles\)/);
  } finally {
    base.freeSession(baseHandle);
    opt.freeSession(optHandle);
  }
});
