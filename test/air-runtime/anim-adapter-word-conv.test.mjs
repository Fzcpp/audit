/**
 * HOT2 directed test: anim-kernel-adapter word/byte conversion and packing
 * helpers (bytesToWordsLittleEndian / wordsToBytes / f64 word pairs / KEY1
 * string pool) preserve the exact little-endian layout, alignment checks and
 * copy semantics on aligned buffers, odd byteOffsets and fallback views.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import { decodeUst1, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import { createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  ANIM_KERNEL_CONTEXT,
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_METADATA,
  AnimKernelAdapterError,
  decodeAnimMetadataBlock,
  decodeOutputSideTables,
  encodeAnimContextTable,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

function byteView(bytes) {
  return bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Reference oracle: arithmetic little-endian u32 assembly, independent of the
// typed-array path used by the adapter.
function refBytesToWords(bytes) {
  const view = byteView(bytes);
  const out = new Uint32Array(view.byteLength / 4);
  for (let i = 0; i < out.length; i += 1) {
    const base = i * 4;
    out[i] = (view[base] + view[base + 1] * 0x100 + view[base + 2] * 0x10000 + view[base + 3] * 0x1000000) >>> 0;
  }
  return out;
}

// Reference oracle: explicit little-endian f64 bit pattern via DataView.
function refF64Words(value) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, value, true);
  return [dv.getUint32(0, true), dv.getUint32(4, true)];
}

function expectAdapterError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof AnimKernelAdapterError, `expected adapter error, got ${error}`);
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  });
}

test('byte -> word conversion keeps little-endian word order on aligned buffers, odd byteOffsets and fallback views', () => {
  const payload = new Uint8Array([
    0x01, 0x02, 0x03, 0x04,
    0xff, 0x00, 0x80, 0xfe,
    0x00, 0x00, 0x00, 0x80,
    0xef, 0xbe, 0xad, 0xde,
  ]);
  const expected = refBytesToWords(payload);
  assert.deepEqual(Array.from(expected), [0x04030201, 0xfe8000ff, 0x80000000, 0xdeadbeef]);

  assert.deepEqual(Array.from(encodeKey1Keyframes(payload)), Array.from(expected));
  assert.deepEqual(Array.from(encodeKey1Keyframes(payload.buffer)), Array.from(expected));
  assert.deepEqual(Array.from(packUst1SideTables(payload)), Array.from(expected));
  assert.deepEqual(Array.from(packUst1SideTables(payload.buffer)), Array.from(expected));

  for (const offset of [1, 2, 3, 4, 5, 7, 8]) {
    const backing = new Uint8Array(payload.length + 16).fill(0xaa);
    backing.set(payload, offset);
    const view = new Uint8Array(backing.buffer, offset, payload.length);
    assert.deepEqual(Array.from(encodeKey1Keyframes(view)), Array.from(expected), `keyframes view offset ${offset}`);
    assert.deepEqual(Array.from(packUst1SideTables(view)), Array.from(expected), `side tables view offset ${offset}`);
    assert.deepEqual(
      Array.from(encodeKey1Keyframes(new DataView(backing.buffer, offset, payload.length))),
      Array.from(expected),
      `keyframes DataView offset ${offset}`,
    );
    if ((offset & 1) === 0) {
      assert.deepEqual(
        Array.from(packUst1SideTables(new Uint16Array(backing.buffer, offset, payload.length / 2))),
        Array.from(expected),
        `side tables Uint16Array view offset ${offset}`,
      );
    }
    if ((offset & 7) === 0) {
      assert.deepEqual(
        Array.from(encodeKey1Keyframes(new Float64Array(backing.buffer, offset, payload.length / 8))),
        Array.from(expected),
        `keyframes Float64Array view offset ${offset}`,
      );
    }
  }

  // Results are fresh copies: mutating one never leaks into the source bytes or
  // into a sibling call.
  const source = new Uint8Array(payload);
  const first = encodeKey1Keyframes(source);
  const second = encodeKey1Keyframes(source);
  assert.notEqual(first, second);
  first[0] = 0xdeadbeef;
  assert.equal(second[0], expected[0]);
  assert.deepEqual(Array.from(source), Array.from(payload));
  const wordsIn = new Uint32Array([1, 2, 3, 4]);
  const wordsOut = encodeKey1Keyframes(wordsIn);
  assert.notEqual(wordsOut, wordsIn);
  wordsIn[0] = 9;
  assert.deepEqual(Array.from(wordsOut), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(packUst1SideTables(wordsIn)), [9, 2, 3, 4]);
  assert.deepEqual(Array.from(encodeKey1Keyframes(wordsIn)), [9, 2, 3, 4]);

  // Unaligned byte lengths still fail closed with the exact INVALID_INPUT message.
  const bad = new Uint8Array(6);
  expectAdapterError(() => encodeKey1Keyframes(bad), ANIM_KERNEL_ERROR.INVALID_INPUT, /keyframes byte length 6 must be 4-byte aligned/);
  expectAdapterError(() => encodeKey1Keyframes(bad.buffer), ANIM_KERNEL_ERROR.INVALID_INPUT, /keyframes byte length 6 must be 4-byte aligned/);
  expectAdapterError(() => packUst1SideTables(bad), ANIM_KERNEL_ERROR.INVALID_INPUT, /side tables byte length 6 must be 4-byte aligned/);
  expectAdapterError(() => packUst1SideTables(bad.buffer), ANIM_KERNEL_ERROR.INVALID_INPUT, /side tables byte length 6 must be 4-byte aligned/);
  const oddBad = new Uint8Array(new ArrayBuffer(16), 3, 6);
  expectAdapterError(() => packUst1SideTables(oddBad), ANIM_KERNEL_ERROR.INVALID_INPUT, /side tables byte length 6 must be 4-byte aligned/);
  expectAdapterError(() => encodeKey1Keyframes(oddBad), ANIM_KERNEL_ERROR.INVALID_INPUT, /keyframes byte length 6 must be 4-byte aligned/);
});

test('word -> byte conversion round-trips UST1 streams with the exact little-endian layout', () => {
  const tables = createSideTables();
  const bytes = encodeUst1({ tables, strings: ['alpha', 'beta', 'gamma'], styleCount: 0 }, { canonical: false });
  const expectedWords = refBytesToWords(bytes);
  const words = packUst1SideTables(bytes);
  assert.deepEqual(Array.from(words), Array.from(expectedWords));

  const decodedFromWords = decodeOutputSideTables(words);
  const decodedFromBytes = decodeOutputSideTables(bytes);
  assert.deepEqual(decodedFromWords, decodeUst1(bytes));
  assert.deepEqual(decodedFromWords, decodedFromBytes);
  assert.deepEqual([...decodedFromWords.strings].sort(), ['alpha', 'beta', 'gamma']);

  // Odd-offset byte views of the same stream decode identically.
  for (const offset of [1, 2, 3, 4, 5, 7]) {
    const backing = new Uint8Array(bytes.length + 16).fill(0x5a);
    backing.set(bytes, offset);
    assert.deepEqual(
      decodeOutputSideTables(new Uint8Array(backing.buffer, offset, bytes.length)),
      decodedFromBytes,
      `Uint8Array offset ${offset}`,
    );
    assert.deepEqual(
      decodeOutputSideTables(new DataView(backing.buffer, offset, bytes.length)),
      decodedFromBytes,
      `DataView offset ${offset}`,
    );
  }

  // Word input is converted to bytes before strict UST1 decoding: garbage words
  // fail closed as MALFORMED_OUTPUT.
  expectAdapterError(
    () => decodeOutputSideTables(new Uint32Array([1, 2, 3])),
    ANIM_KERNEL_ERROR.MALFORMED_OUTPUT,
    /malformed output UST1 side tables/,
  );
});

test('f64 word pairs stay bit-exact little-endian in ANC1 context tables and ANM1 metadata decoding', () => {
  const context = encodeAnimContextTable(
    {
      viewport: { width: 375.25, height: 0 },
      rootFontSize: 1 / 3,
      startMs: -987654321.0625,
      pauseElapsed: [
        { nodeRow: 0, recordIndex: 0, elapsedMs: 5e-324 },
        { nodeRow: 1, recordIndex: 0, elapsedMs: -12.75 },
        { nodeRow: 1, recordIndex: 1, elapsedMs: Number.MAX_VALUE },
      ],
    },
    [{ nodeId: 1 }, { nodeId: 2 }],
  );
  assert.equal(context.length, 56);
  assert.equal(context[0], ANIM_KERNEL_CONTEXT.MAGIC);
  assert.equal(context[1], ANIM_KERNEL_CONTEXT.VERSION);
  assert.equal(context[2], ANIM_KERNEL_CONTEXT.HEADER_WORDS);
  assert.equal(context[3], 2);
  assert.equal(context[4] & 0xf, 0xf, 'viewport + rootFontSize + startMs + pauseElapsed flags');
  assert.equal(context[5], 3);
  assert.deepEqual([context[8], context[9]], refF64Words(375.25));
  assert.deepEqual([context[10], context[11]], refF64Words(0));
  assert.deepEqual([context[12], context[13]], refF64Words(1 / 3));
  assert.deepEqual([context[14], context[15]], refF64Words(-987654321.0625));
  assert.equal(context[16], 0xffffffff, 'node row 0 parent -1');
  assert.equal(context[19], 1);
  assert.equal(context[24], 0xffffffff, 'node row 1 parent -1');
  assert.equal(context[27], 2);
  const pauseWords = [
    [0, 0, ...refF64Words(5e-324), 0, 0, 0, 0],
    [1, 0, ...refF64Words(-12.75), 0, 0, 0, 0],
    [1, 1, ...refF64Words(Number.MAX_VALUE), 0, 0, 0, 0],
  ];
  assert.deepEqual(Array.from(context.subarray(32, 56)), pauseWords.flat());

  // ANM1 decoding reads f64 tracks through the same conversion helpers.
  const anmNodes = [
    {
      overrideMask: 0b101,
      transitionMask: 0b11,
      startedCount: 1,
      nodeId: 7,
      pseudo: 1,
      tracks: [
        { kind: 0, startTimeMs: 0, durationMs: 16.5, delayMs: 0, keyword: 1, from: 0.1, to: -0.1 },
        {
          kind: 9,
          startTimeMs: 4,
          durationMs: 8,
          delayMs: 2,
          keyword: 2,
          from: [{ x: 0.5, y: -0.25, blur: 1 / 3, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
          to: [{ x: 5e-324, y: Number.MAX_VALUE, blur: -0, spread: 12.125, color: [1, 0.25, 0.5, 1], inset: true }],
        },
        {
          kind: 1,
          startTimeMs: 0,
          durationMs: 100,
          delayMs: 0,
          keyword: 1,
          from: [0.25, -0.5, 0.125, 1, 0, -1e-10],
          to: [1, 2, 3, 4, 5, 6],
        },
      ],
    },
    { overrideMask: 0, transitionMask: 0, nodeId: -5, pseudo: 2, tracks: [] },
  ];
  const words = encodeAnmBlock(anmNodes);
  const decoded = decodeAnimMetadataBlock(words);
  assert.equal(decoded.metadataFlags, 0);
  assert.equal(decoded.nodeCount, 2);
  assert.equal(decoded.trackRecordCount, 3);
  assert.equal(decoded.tracks.length, 3);
  assert.equal(decoded.nodes[0].nodeId, 7);
  assert.equal(decoded.nodes[0].pseudo, 1);
  assert.equal(decoded.nodes[1].nodeId, -5);
  assert.equal(decoded.nodes[1].pseudo, 2);
  assert.deepEqual(decoded.nodes[1].tracks, []);
  const [t0, t1, t2] = decoded.nodes[0].tracks;
  assert.equal(t0.kind, 0);
  assert.equal(t0.property, 'opacity');
  assert.equal(t0.timingFunction, 'linear');
  assert.equal(t0.startTimeMs, 0);
  assert.equal(t0.durationMs, 16.5);
  assert.equal(t0.delayMs, 0);
  assert.equal(t0.from, 0.1);
  assert.equal(t0.to, -0.1);
  assert.equal(t1.kind, 9);
  assert.equal(t1.timingFunction, 'ease');
  assert.equal(t1.startTimeMs, 4);
  assert.equal(t1.durationMs, 8);
  assert.equal(t1.delayMs, 2);
  assert.deepEqual(t1.from, anmNodes[0].tracks[1].from);
  assert.deepEqual(t1.to, anmNodes[0].tracks[1].to);
  assert.equal(t2.kind, 1);
  assert.equal(t2.property, 'transform');
  assert.deepEqual(t2.from, anmNodes[0].tracks[2].from);
  assert.deepEqual(t2.to, anmNodes[0].tracks[2].to);

  // Byte inputs (aligned, odd byteOffsets, 2-byte-offset DataView, JS array)
  // decode to the same block.
  const blockLen = words.length * 4;
  const blockBytes = new Uint8Array(blockLen);
  new Uint32Array(blockBytes.buffer).set(words);
  assert.deepEqual(decodeAnimMetadataBlock(blockBytes), decoded);
  assert.deepEqual(decodeAnimMetadataBlock(blockBytes.buffer), decoded);
  assert.deepEqual(decodeAnimMetadataBlock(new DataView(blockBytes.buffer)), decoded);
  for (const offset of [1, 2, 3, 4, 7]) {
    const padded = new Uint8Array(blockLen + 16).fill(0x33);
    padded.set(blockBytes, offset);
    assert.deepEqual(
      decodeAnimMetadataBlock(new Uint8Array(padded.buffer, offset, blockLen)),
      decoded,
      `Uint8Array offset ${offset}`,
    );
    assert.deepEqual(
      decodeAnimMetadataBlock(new DataView(padded.buffer, offset, blockLen)),
      decoded,
      `DataView offset ${offset}`,
    );
  }
  assert.deepEqual(decodeAnimMetadataBlock(Array.from(words)), decoded);

  // Non-finite doubles are rejected on decode: patch the high word of the
  // first track's `from` f64 to +Infinity.
  const corrupt = words.slice();
  assert.equal(corrupt[56], refF64Words(0.1)[0]);
  corrupt[57] = 0x7ff00000;
  assert.throws(() => decodeAnimMetadataBlock(corrupt), (error) => {
    assert.ok(error instanceof AnimKernelAdapterError);
    assert.match(error.message, /non-finite scalar track value/);
    return true;
  });
});

function encodeAnmTrackValue(kind, value, out) {
  if (kind === 0 || kind === 5) {
    pushAnmF64(out, value);
    return;
  }
  if (kind === 1 || kind === 7 || kind === 2 || kind === 3 || kind === 4) {
    for (const v of value) pushAnmF64(out, v);
    return;
  }
  if (kind === 6 || kind === 8) {
    out.push(value >>> 0);
    return;
  }
  if (kind === 9) {
    out.push(value.length);
    for (const layer of value) {
      pushAnmF64(out, layer.x);
      pushAnmF64(out, layer.y);
      pushAnmF64(out, layer.blur);
      pushAnmF64(out, layer.spread);
      for (const c of layer.color) pushAnmF64(out, c);
      out.push(layer.inset ? 1 : 0);
    }
    return;
  }
  throw new Error(`test mirror: unsupported track kind ${kind}`);
}

function pushAnmF64(out, value) {
  out.push(...refF64Words(value));
}

function encodeAnmTrack(track) {
  const out = [track.kind, 0];
  pushAnmF64(out, track.startTimeMs || 0);
  pushAnmF64(out, track.durationMs || 0);
  pushAnmF64(out, track.delayMs || 0);
  out.push(1, track.keyword || 1, 0, 0, 0, 0, 0, 0);
  encodeAnmTrackValue(track.kind, track.from, out);
  encodeAnmTrackValue(track.kind, track.to, out);
  out[1] = out.length;
  return out;
}

// Test-side mirror of extension.rs::encode_metadata_block (same layout the
// adapter's decodeAnimMetadataBlock consumes).
function encodeAnmBlock(nodes) {
  const headerWords = ANIM_KERNEL_METADATA.HEADER_WORDS;
  const recordWords = ANIM_KERNEL_METADATA.NODE_RECORD_WORDS;
  const tracksOffset = headerWords + nodes.length * recordWords;
  let trackWords = [];
  const records = [];
  let started = 0;
  let retargeted = 0;
  let settled = 0;
  let running = 0;
  let trackRecords = 0;
  for (const node of nodes) {
    const tracks = node.tracks || [];
    const offset = tracks.length === 0 ? 0 : tracksOffset + trackWords.length;
    for (const track of tracks) trackWords = trackWords.concat(encodeAnmTrack(track));
    const startedCount = node.startedCount || 0;
    const retargetedCount = node.retargetedCount || 0;
    const settledCount = node.settledCount || 0;
    const runningCount = tracks.length > 0 ? 1 : 0;
    records.push(
      node.overrideMask || 0,
      node.transitionMask || 0,
      startedCount,
      retargetedCount,
      settledCount,
      tracks.length,
      runningCount,
      offset,
      tracks.length,
      (node.nodeId | 0) >>> 0,
      node.pseudo || 0,
      0,
    );
    started = (started + startedCount) >>> 0;
    retargeted = (retargeted + retargetedCount) >>> 0;
    settled = (settled + settledCount) >>> 0;
    running = (running + runningCount) >>> 0;
    trackRecords = (trackRecords + tracks.length) >>> 0;
  }
  const totalWords = headerWords + records.length + trackWords.length;
  return Uint32Array.from([
    ANIM_KERNEL_METADATA.MAGIC,
    ANIM_KERNEL_METADATA.VERSION,
    headerWords,
    nodes.length,
    recordWords,
    trackWords.length === 0 ? 0 : tracksOffset,
    trackWords.length,
    started,
    retargeted,
    settled,
    running,
    trackRecords,
    0,
    totalWords,
    0,
    0,
    ...records,
    ...trackWords,
  ]);
}

function expectedPoolWords(strings) {
  const out = [];
  for (const text of strings) {
    const bytes = Buffer.from(text, 'utf8');
    out.push(bytes.length >>> 0);
    for (let i = 0; i < bytes.length; i += 4) {
      let word = 0;
      for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
      out.push(word >>> 0);
    }
  }
  return out;
}

test('KEY1 encoding pre-sizes the UST1 string pool exactly for UTF-8 strings of every tail length', () => {
  const blocks = [
    {
      name: 'fade',
      frames: [
        { offset: 0, declarations: 'opacity: 0' },
        { offset: 0.5, declarations: 'opacity: 0.5', timingFunction: 'linear' },
      ],
    },
    { name: '淡出', frames: [{ offset: 1, declarations: 'opacity: 1' }] },
    {
      name: 'fade-😀',
      frames: [{ offset: 0.25, declarations: 'opacity: 0.25', timingFunction: 'ease-in' }],
    },
    { name: 'empty', frames: [{ offset: 1, declarations: '' }] },
  ];
  const expectedStrings = [
    'fade', 'opacity: 0', 'opacity: 0.5', 'linear',
    '淡出', 'opacity: 1',
    'fade-😀', 'opacity: 0.25', 'ease-in',
    'empty', '',
  ];
  const expectedPool = expectedPoolWords(expectedStrings);
  const keyframeRows = [
    1, 0, 2, 0,
    5, 2, 1, 0,
    7, 3, 1, 0,
    10, 4, 1, 0,
  ];
  const stopRows = [
    0, 2, 0, 0,
    0x3f000000, 3, 4, 0,
    0x3f800000, 6, 0, 0,
    0x3e800000, 8, 9, 0,
    0x3f800000, 11, 0, 0,
  ];
  const keyframeOffset = 12;
  const stopOffset = 12 + keyframeRows.length;
  const poolOffset = stopOffset + stopRows.length;
  assert.equal(stopOffset, 28);
  assert.equal(poolOffset, 48);

  const words = encodeKey1Keyframes({ keyframes: blocks });
  assert.equal(words[0], 0x3159454b);
  assert.equal(words[1], 1);
  assert.equal(words[2], 0);
  assert.equal(words[3], words.length);
  assert.equal(words[4], expectedStrings.length);
  assert.equal(words[5], poolOffset);
  assert.equal(words[6], 4);
  assert.equal(words[7], keyframeOffset);
  assert.equal(words[8], 5);
  assert.equal(words[9], stopOffset);
  assert.equal(words[10], 0);
  assert.equal(words[11], 0);
  assert.equal(words.length, poolOffset + expectedPool.length);
  assert.deepEqual(Array.from(words.subarray(12, 28)), keyframeRows);
  assert.deepEqual(Array.from(words.subarray(28, 48)), stopRows);
  assert.deepEqual(Array.from(words.subarray(48)), expectedPool);

  // Repeated calls are byte-identical and independent copies.
  const again = encodeKey1Keyframes({ keyframes: blocks });
  assert.notEqual(again, words);
  assert.deepEqual(Array.from(again), Array.from(words));
  const snapshot = Array.from(again);
  words[0] = 0;
  words[48] = 0xdeadbeef;
  assert.deepEqual(Array.from(again), snapshot);
  assert.equal(again[0], 0x3159454b);

  // Lone surrogates still fail closed during pool interning.
  expectAdapterError(
    () => encodeKey1Keyframes({ keyframes: [{ name: 'bad\uD800', frames: [{ offset: 0, declarations: 'x' }] }] }),
    ANIM_KERNEL_ERROR.INVALID_KEYFRAMES,
    /lone UTF-16 surrogate/,
  );
});
