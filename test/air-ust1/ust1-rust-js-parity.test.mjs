/**
 * UST1 cross-language parity harness on the unified ABI 5 core.
 *
 * The standalone `crates/audit-ust1/dist/audit_ust1.wasm` cdylib (M168 `ust1_*`
 * byte-stream ABI) is retired under ADR-033; the Rust UST1 codec is linked into
 * the unified core (`crates/audit-core/dist-v5/audit_core.wasm`, resolved via
 * `CORE_WASM_RELATIVE_PATH` from `src/air-kernel-core/core-loader.mjs`) and is
 * exercised through its three real UST1 surfaces, each driven from Node through
 * raw `WebAssembly` with zero host imports:
 *
 *   - layout strict decode (`air_layout_set_side_tables`): any non-empty UST1
 *     stream is decoded by `audit_ust1::decode` and must agree with the JS
 *     `decodeUst1` accept/reject verdict on the entire M144 corpus, every
 *     single-byte flip, every word-aligned prefix (raw and with repaired
 *     totalWords/checksum), every header/directory word flip, and a
 *     deterministic PRNG fuzz sweep; failures stay fail-closed (status 36,
 *     `V2_ABI_ERR_INVALID_RECORD`, atomic keep-old);
 *   - anim session decode + output re-encode (`air_anim_set_side_tables` /
 *     `air_anim_sample` / `air_anim_side_tables_ptr`): non-canonical UST1
 *     streams are accepted only when JS accepts them and the flag bit0 is
 *     clear (canonical streams and malformed streams fail closed with status
 *     4); an animation transform override makes Rust re-encode the mutated
 *     document, and the emitted UST1 bytes must equal the JS `encodeUst1`
 *     bytes for the same decoded document;
 *   - style emitter parity (`air_style_*` through `createStyleCoreAdapter`):
 *     the non-canonical UST1 stream emitted by the linked style kernel must
 *     re-encode byte-identically through the JS codec, canonicalize to a
 *     different stream, and be accepted back by the layout decoder.
 *
 * Retired standalone-ABI assertions (module shape of `audit_ust1.wasm`, the
 * `ust1_*` staging buffer, clear semantics and the 44-class numeric error
 * table) have no counterpart on the unified core and are covered by the Rust
 * `crates/audit-ust1/tests/*` suites and the JS codec tests; the JS-side
 * 44-class message classifier is still asserted below against the corruption
 * matrix to keep decode error classification aligned.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORPUS_CASES,
  base64ToBytes,
  serializeSupplementary,
} from './corpus.mjs';
import {
  UST1_FLAG_CANONICAL_SORTED_ROWS,
  UST1_FLAG_HAS_STRING_POOL,
  UST1_MAX_WORDS,
  UST1_TABLE_KIND,
  UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK,
  asv2ToUst1,
  decodeUst1,
  encodeUst1,
  ust1GridTracksFieldMask,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_V2_GRID_TRACK_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { encodeTree } from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_WASM_PATH = join(HERE, '..', '..', CORE_WASM_RELATIVE_PATH);
const GOLDEN_DIR = join(HERE, 'golden');

const STATUS_OK = 0;
const LAYOUT_ERR_INVALID_RECORD = 36;
const LAYOUT_ERR_NULL_POINTER = 29;
const LAYOUT_ERR_MISALIGNED_POINTER = 30;
const LAYOUT_ERR_CAPACITY_EXCEEDED = 31;
const LAYOUT_ERR_INVALID_HANDLE = 32;
const LAYOUT_ERR_ARENA_POINTER = 43;
const ANIM_ERR_INVALID_HANDLE = 1;
const ANIM_ERR_INVALID_ARGUMENT = 2;
const ANIM_ERR_INVALID_SIDE_TABLES = 4;
const CORE_ABI_VERSION = 5;

const JS_ERROR_CLASS_RULES = [
  [/^empty UST1 stream$/, 'EMPTY_STREAM'],
  [/^UST1 byte length \d+ is not a multiple of 4$/, 'UNALIGNED_LENGTH'],
  [/^truncated UST1 header$/, 'TRUNCATED_HEADER'],
  [/^truncated UST1 table directory$/, 'TRUNCATED_TABLE_DIRECTORY'],
  [/^truncated UST1 stream at /, 'TRUNCATED'],
  [/^bad UST1 magic 0x[0-9a-f]{8}$/, 'BAD_MAGIC'],
  [/^unsupported UST1 version \d+$/, 'UNSUPPORTED_VERSION'],
  [/^unsupported UST1 schemaRev \d+$/, 'UNSUPPORTED_SCHEMA_REV'],
  [/^unsupported UST1 styleSchemaRev \d+$/, 'UNSUPPORTED_STYLE_SCHEMA_REV'],
  [/^unknown UST1 flags 0x[0-9a-f]{8}$/, 'UNKNOWN_FLAGS'],
  [/^string pool flag\/fields are inconsistent$/, 'STRING_POOL_FLAG_MISMATCH'],
  [/^reserved header word (?:13|15) is non-zero$/, 'RESERVED_WORD_NON_ZERO'],
  [/^UST1 word count \d+ exceeds maximum \d+$/, 'WORD_COUNT_OVERFLOW'],
  [/^header totalWords \d+ does not match actual \d+$/, 'TOTAL_WORDS_MISMATCH'],
  [/^unsupported tableCount \d+ \(expected 12\)$/, 'BAD_TABLE_COUNT'],
  [/^unsupported tableDirOffsetWords \d+ \(expected 16\)$/, 'BAD_TABLE_DIR_OFFSET'],
  [/^unsupported tableDirWordCount \d+ \(expected 72\)$/, 'BAD_TABLE_DIR_WORDS'],
  [/^table directory entry \d+ has unexpected kind \d+$/, 'BAD_TABLE_KIND'],
  [/^table \d+ has unsupported version \d+$/, 'UNSUPPORTED_TABLE_VERSION'],
  [/^table \d+ field mask 0x[0-9a-f]{16} has unknown bits$/, 'UNKNOWN_FIELD_MASK'],
  [/^table \d+ field mask 0x[0-9a-f]{16} is not canonical$/, 'NON_CANONICAL_FIELD_MASK'],
  [/^table \d+ row count \d+ exceeds limit \d+$/, 'ROW_COUNT_LIMIT'],
  [/^table \d+ row count \d+ cannot fit remaining words$/, 'ROW_COUNT_OVERFLOW'],
  [/^table \d+ rowsOffsetWords \d+ != expected \d+$/, 'ROWS_OFFSET_MISMATCH'],
  [/^string pool offset \d+ != expected \d+$/, 'STRING_POOL_OFFSET_MISMATCH'],
  [/^string pool size \d+ exceeds available \d+$/, 'STRING_POOL_SIZE_MISMATCH'],
  [/^stringCount \d+ does not fit pool words \d+$/, 'STRING_COUNT_MISMATCH'],
  [/^string offset entry \d+ is not monotonic$/, 'STRING_OFFSETS_NOT_MONOTONIC'],
  [/^string offset entry \d+ is out of bounds$/, 'STRING_OFFSET_OUT_OF_BOUNDS'],
  [/^string pool padding is non-zero$/, 'STRING_POOL_PADDING_NONZERO'],
  [/^string \d+ is not valid UTF-8$/, 'INVALID_UTF8'],
  [/^string \d+ is a duplicate$/, 'DUPLICATE_STRING'],
  [/^string \d+ is not in canonical ascending order$/, 'STRINGS_NOT_SORTED'],
  [/^non-finite f32 at /, 'NON_FINITE_F32'],
  [/^negative zero f32 in canonical stream at /, 'NON_CANONICAL_NEGATIVE_ZERO'],
  [/^invalid bool word \d+ at /, 'INVALID_BOOL'],
  [/^invalid enum code \d+ at /, 'INVALID_ENUM'],
  [/^reference \d+ out of range \(limit \d+\) at /, 'INVALID_REF'],
  [/^value \d+ exceeds limit \d+ at /, 'LIMIT_EXCEEDED'],
  [/^invalid value \S+ at /, 'INVALID_VALUE'],
  [/^table \d+ row \d+ duplicates an earlier row$/, 'DUPLICATE_ROW'],
  [/^table \d+ row \d+ is not in canonical ascending order$/, 'ROWS_NOT_SORTED'],
  [/^checksum mismatch: declared 0x[0-9a-f]{8}, computed 0x[0-9a-f]{8}$/, 'CHECKSUM_MISMATCH'],
  [/^\d+ trailing word\(s\) after the last section$/, 'TRAILING_WORDS'],
];

// ---- unified core loading + UST1 surface wrappers ----

const coreBytes = readFileSync(CORE_WASM_PATH);
const coreModule = new WebAssembly.Module(coreBytes);
const coreExports = new WebAssembly.Instance(coreModule, {}).exports;

function layoutSetStatus(bytes) {
  const handle = coreExports.air_layout_session_new();
  assert.notEqual(handle, 0, 'air_layout_session_new must return a handle');
  try {
    if (bytes.length === 0) {
      return coreExports.air_layout_set_side_tables(handle, 0, 0) >>> 0;
    }
    const ptr = coreExports.air_layout_input_ensure_capacity(bytes.length + 64);
    assert.notEqual(ptr, 0, 'layout staging capacity must cover the stream');
    new Uint8Array(coreExports.memory.buffer, ptr, bytes.length).set(bytes);
    return coreExports.air_layout_set_side_tables(handle, ptr, bytes.length / 4) >>> 0;
  } finally {
    coreExports.air_layout_session_free(handle);
  }
}

function animSetStatus(bytes) {
  const handle = coreExports.air_anim_session_new();
  assert.notEqual(handle, 0, 'air_anim_session_new must return a handle');
  try {
    if (bytes.length === 0) {
      return coreExports.air_anim_set_side_tables(handle, 0, 0) >>> 0;
    }
    const ptr = coreExports.air_anim_input_ensure(bytes.length + 64);
    assert.notEqual(ptr, 0, 'anim staging capacity must cover the stream');
    new Uint8Array(coreExports.memory.buffer, ptr, bytes.length).set(bytes);
    return coreExports.air_anim_set_side_tables(handle, ptr, bytes.length / 4) >>> 0;
  } finally {
    coreExports.air_anim_session_free(handle);
  }
}

// ---- byte/word helpers ----

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function readGolden(name) {
  const text = readFileSync(join(GOLDEN_DIR, name), 'utf8').replace(/\r\n?/g, '\n');
  return JSON.parse(text);
}

function goldenBytes(golden, form) {
  return new Uint8Array(Buffer.from(golden.ust1[form].base64, 'base64'));
}

function bytesToWords(bytes) {
  assert.equal(bytes.length % 4, 0, 'stream must be word aligned');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const words = new Array(bytes.byteLength / 4);
  for (let i = 0; i < words.length; i += 1) words[i] = view.getUint32(i * 4, true) >>> 0;
  return words;
}

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = (i >= 56 && i < 60) ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function withChecksum(bytes) {
  const copy = new Uint8Array(bytes);
  if (copy.length >= 60) {
    new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(56, fnv1a32(copy), true);
  }
  return copy;
}

function mutateWords(bytes, mutate) {
  const words = bytesToWords(bytes);
  mutate(words);
  return withChecksum(wordsToBytes(words));
}

function headerOnlyStream({ flags = 0, stringCount = 0, poolOffset = 0, poolWords = 0 } = {}) {
  const words = new Array(16).fill(0);
  words[0] = 0x31545355; // "UST1"
  words[1] = 1;
  words[2] = 1;
  words[3] = 1;
  words[4] = flags;
  words[5] = 16;
  words[7] = 12;
  words[8] = stringCount;
  words[9] = poolOffset;
  words[10] = poolWords;
  words[11] = 16;
  words[12] = 72;
  return withChecksum(wordsToBytes(words));
}

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = Math.fround(value);
  return new Uint32Array(buf)[0] >>> 0;
}

// ---- JS-side error helpers ----

function jsDecodeOutcome(bytes) {
  try {
    return { ok: true, doc: decodeUst1(bytes) };
  } catch (err) {
    assert.ok(err instanceof RangeError, `unexpected JS error class: ${err}`);
    return { ok: false, message: err.message.replace(/^decodeUst1: /, '') };
  }
}

function classifyJsMessage(message) {
  for (const [pattern, className] of JS_ERROR_CLASS_RULES) {
    if (pattern.test(message)) return className;
  }
  return null;
}

function assertLayoutParity(label, bytes) {
  const js = jsDecodeOutcome(bytes);
  const layoutStatus = layoutSetStatus(bytes);
  if (bytes.length === 0) {
    // The layout side-table entry point treats an empty stream as "clear".
    assert.equal(layoutStatus, STATUS_OK, `${label}: empty stream clears layout side tables`);
    return { js, rustAccepted: true };
  }
  assert.equal(
    layoutStatus,
    js.ok ? STATUS_OK : LAYOUT_ERR_INVALID_RECORD,
    `${label}: layout accept/reject parity (js=${js.ok ? 'ok' : js.message}, layout=${layoutStatus})`,
  );
  if (js.ok) {
    assert.equal(validateUst1(bytes).valid, true, `${label}: JS validate reports valid`);
  }
  return { js, rustAccepted: js.ok };
}

function assertAnimParity(label, bytes) {
  const js = jsDecodeOutcome(bytes);
  const animStatus = animSetStatus(bytes);
  if (bytes.length === 0) {
    assert.equal(animStatus, ANIM_ERR_INVALID_SIDE_TABLES, `${label}: anim rejects an empty side-table stream`);
    return;
  }
  if (!js.ok) {
    assert.equal(
      animStatus,
      ANIM_ERR_INVALID_SIDE_TABLES,
      `${label}: anim rejects a stream JS rejects (js=${js.message}, anim=${animStatus})`,
    );
    return;
  }
  const canonical = (js.doc.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS) !== 0;
  if (canonical) {
    assert.equal(
      animStatus,
      ANIM_ERR_INVALID_SIDE_TABLES,
      `${label}: anim rejects canonical UST1 streams (insertion-order contract)`,
    );
    return;
  }
  // Non-canonical JS-valid streams may still be rejected when the animation
  // row payload fails the anim kernel's semantic validation; the only hard
  // contract is that the verdict is one of the two documented statuses and a
  // rejected stream never returns OK.
  assert.ok(
    animStatus === STATUS_OK || animStatus === ANIM_ERR_INVALID_SIDE_TABLES,
    `${label}: anim status must be OK or INVALID_SIDE_TABLES, got ${animStatus}`,
  );
}

// ---- fixture row builders ----

const len = (value, unit) => ({ value, unit });
const unsetLen = () => len(0, 0);
const axisUnset = () => ({ kind: 0, keyword: 0, unit: 0, value: 0 });
const color = (r, g, b, a) => [r, g, b, a];

function transformRow(translateX) {
  return {
    matrix: [1, 0, 0, 1, 10, 20],
    originX: len(50, 2),
    originY: len(50, 2),
    originZ: unsetLen(),
    translatePercentX: translateX,
    translatePercentY: 0,
    perspective: unsetLen(),
  };
}

function gradientRow(kind) {
  return {
    kind,
    angle: kind === 1 ? len(45, 1) : unsetLen(),
    center: { x: len(50, 2), y: len(50, 2) },
    end: { x: unsetLen(), y: unsetLen() },
    shape: 0,
    sizeKind: 0,
    sizeX: unsetLen(),
    sizeY: unsetLen(),
    stops: [{ offset: len(0, 2), color: kind === 1 ? color(1, 0, 0, 1) : color(0, 0, 1, 1) }],
  };
}

function shadowRow(offsetX) {
  return {
    target: 1,
    layers: [{
      offsetX,
      offsetY: 0,
      blur: 0,
      spread: 0,
      color: color(0, 0, 0, 1),
      inset: false,
    }],
  };
}

function filterRow(shadowRef) {
  return {
    steps: [{
      kind: 11, // dropShadow
      value: 0,
      resourceId: 0,
      shadowRef,
      offsetX: 0,
      offsetY: 0,
      blur: 2,
      color: color(0, 0, 0, 1),
    }],
  };
}

function backgroundLayersRow(gradientRef) {
  return {
    layers: [{
      kind: 2, // gradient
      color: color(0, 0, 0, 0),
      gradientRef,
      imageRef: 0,
      sizeKind: 0,
      sizeX: unsetLen(),
      sizeY: unsetLen(),
      positionX: axisUnset(),
      positionY: axisUnset(),
      repeatX: 0,
      repeatY: 0,
      clip: 0,
      origin: 0,
      attachment: 0,
    }],
  };
}

function imagesRow(resourceId) {
  return {
    resourceId,
    intrinsicWidth: 10,
    intrinsicHeight: 10,
    objectFit: 0,
    objectPositionX: axisUnset(),
    objectPositionY: axisUnset(),
  };
}

function poolsFromInterner(internerPools) {
  const pools = {};
  for (const [poolName, entries] of Object.entries(internerPools)) {
    if (entries.length === 0) continue;
    const pool = new Array(entries[entries.length - 1][1] + 1);
    for (const [value, id] of entries) pool[id] = value;
    pools[poolName] = pool;
  }
  return pools;
}

// ---------------------------------------------------------------------------
// 1. unified core UST1 surface + layout decode contract
// ---------------------------------------------------------------------------

test('unified core UST1 surface: 0 imports, ABI 5, ust1 entry points present, retired standalone dist absent', () => {
  assert.equal(WebAssembly.Module.imports(coreModule).length, 0, 'unified core must have zero imports');
  assert.equal(coreExports.air_core_abi_version(), CORE_ABI_VERSION);
  const functions = WebAssembly.Module.exports(coreModule)
    .filter((entry) => entry.kind === 'function')
    .map((entry) => entry.name);
  for (const name of [
    'air_layout_set_side_tables',
    'air_layout_set_side_tables_ust1_from_segment',
    'air_anim_set_side_tables',
    'air_anim_side_tables_ptr',
    'air_anim_side_tables_word_count',
    'air_style_side_bytes_ptr',
    'air_style_side_bytes_len',
  ]) {
    assert.ok(functions.includes(name), `unified core must export ${name}`);
  }
  // The standalone M168 `ust1_*` test ABI is retired: none of its exports may
  // reappear on the unified core.
  for (const name of functions) {
    assert.equal(name.startsWith('ust1_'), false, `retired standalone export ${name} must not exist`);
  }
});

test('layout UST1 decode contract: staging caps, pointer/handle validation, fail-closed statuses', () => {
  const handle = coreExports.air_layout_session_new();
  assert.notEqual(handle, 0);
  try {
    // Staging capacity never shrinks and rejects oversized requests without
    // allocating.
    const first = coreExports.air_layout_input_ensure_capacity(8);
    assert.notEqual(first, 0);
    assert.equal(first % 4, 0, 'staging pointer must be 4-byte aligned');
    assert.ok(coreExports.air_layout_input_capacity() >= 8);
    const grown = coreExports.air_layout_input_ensure_capacity(4096);
    assert.notEqual(grown, 0);
    assert.ok(coreExports.air_layout_input_capacity() >= 4096);
    coreExports.air_layout_input_ensure_capacity(16);
    assert.ok(coreExports.air_layout_input_capacity() >= 4096, 'capacity never shrinks');
    assert.equal(coreExports.air_layout_input_ensure_capacity(0xffffffff), 0);
    assert.equal(coreExports.air_layout_input_ensure_capacity(64 * 1024 * 1024 + 4), 0);

    // Invalid arguments fail closed with the documented layout statuses and
    // leave no partial side-table state.
    assert.equal(coreExports.air_layout_set_side_tables(0, 0, 0) >>> 0, LAYOUT_ERR_INVALID_HANDLE);
    assert.equal(coreExports.air_layout_set_side_tables(handle, 0, 3) >>> 0, LAYOUT_ERR_NULL_POINTER);
    const ptr = coreExports.air_layout_input_ensure_capacity(64);
    assert.equal(coreExports.air_layout_set_side_tables(handle, ptr + 1, 1) >>> 0, LAYOUT_ERR_MISALIGNED_POINTER);
    const capWords = coreExports.air_layout_input_capacity() / 4;
    assert.equal(coreExports.air_layout_set_side_tables(handle, ptr, capWords + 1) >>> 0, LAYOUT_ERR_ARENA_POINTER);
    assert.equal(coreExports.air_layout_set_side_tables(handle, ptr, UST1_MAX_WORDS + 1) >>> 0, LAYOUT_ERR_CAPACITY_EXCEEDED);
    assert.equal(coreExports.air_layout_set_side_tables(handle, 0, 0) >>> 0, STATUS_OK, 'empty stream clears');

    // A non-empty stream that is not a valid UST1 document is rejected as
    // INVALID_RECORD (one zero word = bad magic).
    new Uint8Array(coreExports.memory.buffer, ptr, 4).fill(0);
    assert.equal(coreExports.air_layout_set_side_tables(handle, ptr, 1) >>> 0, LAYOUT_ERR_INVALID_RECORD);

    // Anim namespace argument validation (statuses 1/2/4).
    assert.equal(coreExports.air_anim_set_side_tables(0, 0, 0) >>> 0, ANIM_ERR_INVALID_HANDLE);
    const animHandle = coreExports.air_anim_session_new();
    assert.notEqual(animHandle, 0);
    try {
      assert.equal(coreExports.air_anim_set_side_tables(animHandle, 0, 3) >>> 0, ANIM_ERR_INVALID_ARGUMENT);
      const animPtr = coreExports.air_anim_input_ensure(64);
      assert.notEqual(animPtr, 0);
      assert.equal(coreExports.air_anim_set_side_tables(animHandle, animPtr + 1, 1) >>> 0, ANIM_ERR_INVALID_ARGUMENT);
      assert.equal(coreExports.air_anim_set_side_tables(animHandle, animPtr, UST1_MAX_WORDS + 1) >>> 0, ANIM_ERR_INVALID_ARGUMENT);
      assert.equal(coreExports.air_anim_set_side_tables(animHandle, 0, 0) >>> 0, ANIM_ERR_INVALID_SIDE_TABLES);
    } finally {
      coreExports.air_anim_session_free(animHandle);
    }
  } finally {
    coreExports.air_layout_session_free(handle);
  }
});

// ---------------------------------------------------------------------------
// 2. M144 corpus UST1 golden pins <-> unified core decode parity
// ---------------------------------------------------------------------------

test('M144 corpus UST1 pins: JS pins re-derive, decode round-trips, and the unified core accepts every stream', () => {
  assert.equal(
    JS_ERROR_CLASS_RULES.length,
    44,
    'JS message classifier covers the 44 Ust1Error classes of crates/audit-ust1',
  );
  for (const corpusCase of CORPUS_CASES) {
    const golden = readGolden(`${corpusCase.id}.json`);
    const nc = goldenBytes(golden, 'nonCanonical');
    const cn = goldenBytes(golden, 'canonical');
    assert.equal(sha256Hex(nc), golden.ust1.nonCanonical.sha256, `${corpusCase.id}: non-canonical pin sha256`);
    assert.equal(sha256Hex(cn), golden.ust1.canonical.sha256, `${corpusCase.id}: canonical pin sha256`);
    assert.equal(nc.length, golden.ust1.nonCanonical.bytes);
    assert.equal(cn.length, golden.ust1.canonical.bytes);
    assert.equal(golden.ust1.nonCanonical.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 0);
    assert.equal(golden.ust1.canonical.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, UST1_FLAG_CANONICAL_SORTED_ROWS);

    // Re-derive both pins from the pinned ASV2 stream + interner pools.
    const asv2 = new Uint8Array(Buffer.from(golden.asv2Base64, 'base64'));
    const stringPools = poolsFromInterner(golden.internerPools);
    assert.equal(golden.ust1Extensions, undefined, `${corpusCase.id}: no projection-only marker`);
    const derivedNc = asv2ToUst1(asv2, { stringPools });
    const derivedCn = asv2ToUst1(asv2, { stringPools, canonical: true });
    assert.ok(bytesEqual(derivedNc, nc), `${corpusCase.id}: non-canonical UST1 pin re-derives from pinned ASV2`);
    assert.ok(bytesEqual(derivedCn, cn), `${corpusCase.id}: canonical UST1 pin re-derives from pinned ASV2`);

    // JS decode -> canonical matches the canonical pin; decoded metadata matches.
    const decodedNc = decodeUst1(nc);
    const decodedCn = decodeUst1(cn);
    assert.deepEqual(decodedNc.strings, golden.ust1.nonCanonical.strings, `${corpusCase.id}: non-canonical strings`);
    assert.deepEqual(decodedCn.strings, golden.ust1.canonical.strings, `${corpusCase.id}: canonical strings`);
    assert.ok(
      bytesEqual(encodeUst1(decodedNc, { canonical: true }), cn),
      `${corpusCase.id}: JS canonical encode of non-canonical pin matches canonical pin`,
    );
    assert.ok(
      bytesEqual(encodeUst1(decodedNc), nc),
      `${corpusCase.id}: JS non-canonical re-encode fixed point`,
    );
    for (const [index, kind] of UST1_TABLE_KIND.entries()) {
      assert.equal(decodedNc.tables[kind].length, golden.tableCounts[kind], `${corpusCase.id}: ${kind} row count`);
      const expectedMask = index === 7
        ? ust1GridTracksFieldMask(decodedCn.tables.gridTracks)
        : (index === 9 ? UST1_TEXT_EXTRAS_CANONICAL_FIELD_MASK : 0);
      assert.equal(decodedCn.directory[index].fieldMaskLo, expectedMask, `${corpusCase.id}: canonical ${kind} mask`);
      assert.equal(decodedCn.directory[index].fieldMaskHi, 0);
      assert.equal(decodedNc.directory[index].fieldMaskLo, expectedMask, `${corpusCase.id}: plain ${kind} mask`);
    }

    // Unified core: layout strict decode accepts both pins; anim accepts the
    // non-canonical pin and rejects the canonical one.
    assert.equal(layoutSetStatus(nc), STATUS_OK, `${corpusCase.id}: layout accepts non-canonical pin`);
    assert.equal(layoutSetStatus(cn), STATUS_OK, `${corpusCase.id}: layout accepts canonical pin`);
    assert.equal(animSetStatus(nc), STATUS_OK, `${corpusCase.id}: anim accepts non-canonical pin`);
    assert.equal(animSetStatus(cn), ANIM_ERR_INVALID_SIDE_TABLES, `${corpusCase.id}: anim rejects canonical pin`);
  }
});

test('supplementary UST1 pins: unified core accepts the pinned synthetic-pool translation', () => {
  const golden = readGolden('supplementary-typed-rows.json');
  const snapshot = serializeSupplementary();
  assert.deepEqual(golden.ust1StringPools, { keyframes: { 11: 'supp-keyframes-11' } });
  assert.equal(snapshot.ust1.nonCanonical.base64, golden.ust1.nonCanonical.base64);
  assert.equal(snapshot.ust1.canonical.base64, golden.ust1.canonical.base64);
  assert.deepEqual(snapshot.ust1.nonCanonical.strings, ['supp-keyframes-11']);
  const nc = goldenBytes(golden, 'nonCanonical');
  const cn = goldenBytes(golden, 'canonical');
  assert.equal(sha256Hex(nc), golden.ust1.nonCanonical.sha256);
  assert.equal(sha256Hex(cn), golden.ust1.canonical.sha256);
  const asv2 = new Uint8Array(Buffer.from(golden.asv2Base64, 'base64'));
  assert.ok(bytesEqual(asv2ToUst1(asv2, { stringPools: golden.ust1StringPools }), nc));
  assert.ok(bytesEqual(asv2ToUst1(asv2, { stringPools: golden.ust1StringPools, canonical: true }), cn));
  assert.equal(decodeUst1(nc).header.flags, UST1_FLAG_HAS_STRING_POOL);
  assert.equal(
    decodeUst1(cn).header.flags,
    UST1_FLAG_HAS_STRING_POOL | UST1_FLAG_CANONICAL_SORTED_ROWS,
  );
  assert.equal(layoutSetStatus(nc), STATUS_OK);
  assert.equal(layoutSetStatus(cn), STATUS_OK);
  assertAnimParity('supplementary non-canonical pin', nc);
  assert.equal(animSetStatus(cn), ANIM_ERR_INVALID_SIDE_TABLES);
});

// ---------------------------------------------------------------------------
// 3. Insertion order (non-canonical) vs canonical form
// ---------------------------------------------------------------------------

test('non-canonical preserves runtime insertion order; canonical sorts and remaps independently', () => {
  // (a) Row insertion order: non-canonical bytes follow insertion order;
  // canonical bytes are identical for both insertion orders.
  const orderA = createSideTables();
  orderA.transforms.push(transformRow(1.5), transformRow(-2.5));
  const orderB = createSideTables();
  orderB.transforms.push(transformRow(-2.5), transformRow(1.5));
  const aRaw = encodeUst1({ tables: orderA });
  const bRaw = encodeUst1({ tables: orderB });
  assert.ok(!bytesEqual(aRaw, bRaw), 'non-canonical bytes keep row insertion order');
  assert.equal(decodeUst1(aRaw).tables.transforms[0].translatePercentX, 1.5);
  assert.equal(decodeUst1(bRaw).tables.transforms[0].translatePercentX, -2.5);
  const aCanon = encodeUst1({ tables: orderA }, { canonical: true });
  const bCanon = encodeUst1({ tables: orderB }, { canonical: true });
  assert.ok(bytesEqual(aCanon, bCanon), 'canonical bytes are insertion-order independent');
  assert.equal(decodeUst1(aRaw).header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 0);
  assert.equal(decodeUst1(aCanon).header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, UST1_FLAG_CANONICAL_SORTED_ROWS);
  for (const [label, raw, canon] of [['orderA', aRaw, aCanon], ['orderB', bRaw, bCanon]]) {
    assert.equal(layoutSetStatus(raw), STATUS_OK, `${label}: layout accepts non-canonical stream`);
    assert.equal(layoutSetStatus(canon), STATUS_OK, `${label}: layout accepts canonical stream`);
    assert.equal(animSetStatus(raw), STATUS_OK, `${label}: anim accepts non-canonical stream`);
    assert.equal(animSetStatus(canon), ANIM_ERR_INVALID_SIDE_TABLES, `${label}: anim rejects canonical stream`);
  }

  // (b) Cross-table ref remapping: canonicalization sorts the target tables
  // and rewrites gradientRef / shadowRef to the new 1-based row ids.
  const refDoc = createSideTables();
  refDoc.gradients.push(gradientRow(2), gradientRow(1)); // kind 2 first, kind 1 sorts first
  refDoc.backgroundLayers.push(backgroundLayersRow(2)); // points at row 2 (kind 1)
  refDoc.shadows.push(shadowRow(1), shadowRow(2)); // offsetX 2.0 sorts before 1.0 (LE f32 bytes)
  refDoc.filters.push(filterRow(1)); // points at row 1 (offsetX 1)
  const refRaw = encodeUst1({ tables: refDoc });
  const refCanon = encodeUst1({ tables: refDoc }, { canonical: true });
  const refRawDecoded = decodeUst1(refRaw);
  assert.equal(refRawDecoded.tables.backgroundLayers[0].layers[0].gradientRef, 2);
  assert.equal(refRawDecoded.tables.gradients[1].kind, 1);
  assert.equal(refRawDecoded.tables.filters[0].steps[0].shadowRef, 1);
  assert.equal(refRawDecoded.tables.shadows[0].layers[0].offsetX, 1);
  const refCanonDecoded = decodeUst1(refCanon);
  assert.deepEqual(refCanonDecoded.tables.gradients.map((row) => row.kind), [1, 2]);
  assert.equal(refCanonDecoded.tables.backgroundLayers[0].layers[0].gradientRef, 1, 'gradientRef remapped to the sorted row');
  assert.equal(
    refCanonDecoded.tables.gradients[refCanonDecoded.tables.backgroundLayers[0].layers[0].gradientRef - 1].kind,
    1,
  );
  assert.deepEqual(refCanonDecoded.tables.shadows.map((row) => row.layers[0].offsetX), [2, 1]);
  assert.equal(refCanonDecoded.tables.filters[0].steps[0].shadowRef, 2, 'shadowRef remapped to the sorted row');
  assert.equal(
    refCanonDecoded.tables.shadows[refCanonDecoded.tables.filters[0].steps[0].shadowRef - 1].layers[0].offsetX,
    1,
  );
  assert.equal(layoutSetStatus(refRaw), STATUS_OK, 'layout accepts non-canonical ref stream');
  assert.equal(layoutSetStatus(refCanon), STATUS_OK, 'layout accepts canonical ref stream');
  assert.equal(animSetStatus(refRaw), STATUS_OK, 'anim accepts non-canonical ref stream');
  assert.equal(animSetStatus(refCanon), ANIM_ERR_INVALID_SIDE_TABLES, 'anim rejects canonical ref stream');

  // (c) String pool order: non-canonical keeps insertion order; canonical
  // sorts by UTF-8 bytes (not JS UTF-16 code units) and remaps StringIds
  // across images and filters.
  const stringDoc = createSideTables();
  stringDoc.images.push(imagesRow(1)); // "😀"
  stringDoc.filters.push({
    steps: [{
      kind: 10, // url
      value: 0,
      resourceId: 3, // "b"
      shadowRef: 0,
      offsetX: 0,
      offsetY: 0,
      blur: 0,
      color: color(0, 0, 0, 1),
    }],
  });
  const strings = ['😀', '\uE000', 'b'];
  const strRaw = encodeUst1({ tables: stringDoc, strings });
  const strCanon = encodeUst1({ tables: stringDoc, strings }, { canonical: true });
  const strRawDecoded = decodeUst1(strRaw);
  assert.deepEqual(strRawDecoded.strings, strings, 'non-canonical keeps string insertion order');
  assert.equal(strRawDecoded.tables.images[0].resourceId, 1);
  assert.equal(strRawDecoded.tables.filters[0].steps[0].resourceId, 3);
  const strCanonDecoded = decodeUst1(strCanon);
  assert.deepEqual(strCanonDecoded.strings, ['b', '\uE000', '😀'], 'canonical sorts strings by UTF-8 bytes');
  assert.equal(strCanonDecoded.tables.images[0].resourceId, 3, 'images StringId remapped');
  assert.equal(strCanonDecoded.tables.filters[0].steps[0].resourceId, 1, 'filter StringId remapped');
  assert.ok('😀' < '\uE000', 'JS UTF-16 order would place the emoji first');
  assert.equal(layoutSetStatus(strRaw), STATUS_OK, 'layout accepts non-canonical string stream');
  assert.equal(layoutSetStatus(strCanon), STATUS_OK, 'layout accepts canonical string stream');
  assert.equal(animSetStatus(strRaw), STATUS_OK, 'anim accepts non-canonical string stream');
  assert.equal(animSetStatus(strCanon), ANIM_ERR_INVALID_SIDE_TABLES, 'anim rejects canonical string stream');
});

// ---------------------------------------------------------------------------
// 4. Error class alignment matrix (all 44 Ust1Error classes)
// ---------------------------------------------------------------------------

function buildCorruptionMatrix() {
  const rich = readGolden('rich-all-tables.json');
  const nc = goldenBytes(rich, 'nonCanonical');
  const cn = goldenBytes(rich, 'canonical');
  const ncWords = bytesToWords(nc);
  const gradientsOffset = ncWords[16 + 0 * 6 + 5];
  const shadowsOffset = ncWords[16 + 1 * 6 + 5];
  const transformsOffset = ncWords[16 + 2 * 6 + 5];
  const textExtrasOffset = ncWords[16 + 9 * 6 + 5];
  const imagesOffset = ncWords[16 + 11 * 6 + 5];
  const poolOffset = ncWords[9];
  const stringCount = ncWords[8];
  const poolWords = ncWords[10];
  const byteAreaStart = (poolOffset + stringCount + 1) * 4;

  const cases = [];
  const add = (label, bytes, expectedClass, options = {}) => {
    cases.push({ label, bytes, expectedClass, ...options });
  };

  add('empty stream', new Uint8Array(0), 'EMPTY_STREAM');
  add('unaligned length 3', new Uint8Array(3), 'UNALIGNED_LENGTH');
  add('truncated header (60 zero bytes)', new Uint8Array(60), 'TRUNCATED_HEADER');
  add('truncated table directory (valid 16-word header)', headerOnlyStream(), 'TRUNCATED_TABLE_DIRECTORY');
  add(
    'truncated table directory with consistent pool fields',
    headerOnlyStream({ flags: UST1_FLAG_HAS_STRING_POOL, stringCount: 1, poolOffset: 1, poolWords: 1 }),
    'TRUNCATED_TABLE_DIRECTORY',
  );
  add(
    'short header with pool-flag mismatch reports pool mismatch first',
    headerOnlyStream({ flags: UST1_FLAG_HAS_STRING_POOL }),
    'STRING_POOL_FLAG_MISMATCH',
  );

  // TRUNCATED: cut the last word of a string-less stream (gradient-variants)
  // and repair totalWords + checksum; decoding fails mid-row.
  const gvNc = goldenBytes(readGolden('gradient-variants.json'), 'nonCanonical');
  const gvCut = new Uint8Array(gvNc.slice(0, gvNc.length - 4));
  new DataView(gvCut.buffer).setUint32(20, gvCut.length / 4, true);
  add('truncated row payload with repaired totalWords', withChecksum(gvCut), 'TRUNCATED');

  add('bad magic', mutateWords(nc, (w) => { w[0] = 0x12345678; }), 'BAD_MAGIC');
  add('unsupported version', mutateWords(nc, (w) => { w[1] = 2; }), 'UNSUPPORTED_VERSION');
  add('unsupported schemaRev', mutateWords(nc, (w) => { w[2] = 2; }), 'UNSUPPORTED_SCHEMA_REV');
  add('unsupported styleSchemaRev', mutateWords(nc, (w) => { w[3] = 0; }), 'UNSUPPORTED_STYLE_SCHEMA_REV');
  add('unknown flags', mutateWords(nc, (w) => { w[4] |= 0x80; }), 'UNKNOWN_FLAGS');
  add('string pool flag mismatch (cleared flag)', mutateWords(nc, (w) => { w[4] &= ~UST1_FLAG_HAS_STRING_POOL; }), 'STRING_POOL_FLAG_MISMATCH');
  add('reserved word 13 non-zero', mutateWords(nc, (w) => { w[13] = 1; }), 'RESERVED_WORD_NON_ZERO');
  add('reserved word 15 non-zero', mutateWords(nc, (w) => { w[15] = 1; }), 'RESERVED_WORD_NON_ZERO');
  add('totalWords over maximum', mutateWords(nc, (w) => { w[5] = UST1_MAX_WORDS + 1; }), 'WORD_COUNT_OVERFLOW');
  add('totalWords mismatch', mutateWords(nc, (w) => { w[5] += 1; }), 'TOTAL_WORDS_MISMATCH');
  add('bad tableCount', mutateWords(nc, (w) => { w[7] = 11; }), 'BAD_TABLE_COUNT');
  add('bad tableDirOffsetWords', mutateWords(nc, (w) => { w[11] = 17; }), 'BAD_TABLE_DIR_OFFSET');
  add('bad tableDirWordCount', mutateWords(nc, (w) => { w[12] = 71; }), 'BAD_TABLE_DIR_WORDS');
  add('bad table kind in directory', mutateWords(nc, (w) => { w[16 + 3 * 6] = 9; }), 'BAD_TABLE_KIND');
  add('unsupported table version', mutateWords(nc, (w) => { w[16 + 2 * 6 + 1] = 2; }), 'UNSUPPORTED_TABLE_VERSION');
  add('unknown field mask bits (lo)', mutateWords(nc, (w) => { w[16 + 7 * 6 + 2] = 0x80; }), 'UNKNOWN_FIELD_MASK');
  add('unknown field mask bits (hi)', mutateWords(nc, (w) => { w[16 + 7 * 6 + 3] = 1; }), 'UNKNOWN_FIELD_MASK');
  add('unknown field mask on plain table', mutateWords(nc, (w) => { w[16 + 2 * 6 + 2] = 1; }), 'UNKNOWN_FIELD_MASK');
  add('canonical stream with subset field mask', mutateWords(cn, (w) => { w[16 + 7 * 6 + 2] = 0x03; }), 'NON_CANONICAL_FIELD_MASK');
  {
    // Payload-derived gridTracks mask bits: bit3/bit4 must match the decoded
    // table payload in every stream (empty table with bit3/bit4 set fails).
    const plainNc = goldenBytes(readGolden('plain-empty.json'), 'nonCanonical');
    add(
      'grid auto-columns mask bit without payload (non-canonical)',
      mutateWords(plainNc, (w) => { w[16 + 7 * 6 + 2] = 0x07 | 0x08; }),
      'NON_CANONICAL_FIELD_MASK',
    );
    const plainCn = goldenBytes(readGolden('plain-empty.json'), 'canonical');
    add(
      'grid auto-rows mask bit without payload (canonical)',
      mutateWords(plainCn, (w) => { w[16 + 7 * 6 + 2] = 0x07 | 0x10; }),
      'NON_CANONICAL_FIELD_MASK',
    );
  }
  add('row count over limit', mutateWords(nc, (w) => { w[16 + 7 * 6 + 4] = 1048577; }), 'ROW_COUNT_LIMIT');
  add('row count cannot fit remaining words', mutateWords(nc, (w) => { w[16 + 0 * 6 + 4] = 1000000; }), 'ROW_COUNT_OVERFLOW');
  add('rows offset mismatch', mutateWords(nc, (w) => { w[16 + 1 * 6 + 5] += 1; }), 'ROWS_OFFSET_MISMATCH');
  add('string pool offset mismatch', mutateWords(nc, (w) => { w[9] += 1; }), 'STRING_POOL_OFFSET_MISMATCH');
  add('string pool size mismatch', mutateWords(nc, (w) => { w[10] += 1; }), 'STRING_POOL_SIZE_MISMATCH');
  add('stringCount does not fit pool', mutateWords(nc, (w) => { w[8] = poolWords; }), 'STRING_COUNT_MISMATCH');
  add('string offset entry 0 not monotonic', mutateWords(nc, (w) => { w[poolOffset] = 1; }), 'STRING_OFFSETS_NOT_MONOTONIC');
  add('string offset out of bounds', mutateWords(nc, (w) => { w[poolOffset + 1] = 5000; }), 'STRING_OFFSET_OUT_OF_BOUNDS');
  add('string offset decreasing', mutateWords(nc, (w) => { w[poolOffset + 2] = w[poolOffset + 1] - 1; }), 'STRING_OFFSETS_NOT_MONOTONIC');
  {
    const padded = new Uint8Array(nc);
    padded[padded.length - 1] = 1;
    add('string pool padding non-zero', withChecksum(padded), 'STRING_POOL_PADDING_NONZERO');
  }
  {
    const invalid = new Uint8Array(nc);
    invalid[byteAreaStart] = 0xff;
    add('string 0 invalid UTF-8', withChecksum(invalid), 'INVALID_UTF8');
  }
  {
    // duplicate strings: ["aa","bb"] -> copy "aa" over "bb"
    const base = encodeUst1({ tables: createSideTables(), strings: ['aa', 'bb'] });
    const words = bytesToWords(base);
    const po = words[9];
    const area = (po + words[8] + 1) * 4;
    const dup = new Uint8Array(base);
    for (let i = 0; i < 2; i += 1) dup[area + words[po + 1] + i] = dup[area + words[po] + i];
    add('duplicate string pool entry', withChecksum(dup), 'DUPLICATE_STRING');
  }
  {
    // canonical unsorted strings: swap the two equal-length strings
    const base = encodeUst1({ tables: createSideTables(), strings: ['aa', 'bb'] }, { canonical: true });
    const words = bytesToWords(base);
    const po = words[9];
    const area = (po + words[8] + 1) * 4;
    const swapped = new Uint8Array(base);
    for (let i = 0; i < 2; i += 1) {
      const tmp = swapped[area + words[po] + i];
      swapped[area + words[po] + i] = swapped[area + words[po + 1] + i];
      swapped[area + words[po + 1] + i] = tmp;
    }
    add('canonical strings not sorted', withChecksum(swapped), 'STRINGS_NOT_SORTED');
  }
  add('non-finite f32 in transforms.matrix', mutateWords(nc, (w) => { w[transformsOffset] = 0x7fc00000; }), 'NON_FINITE_F32');
  add(
    'negative zero f32 in canonical stream',
    mutateWords(cn, (w) => { w[transformsOffset] = 0x80000000; }),
    'NON_CANONICAL_NEGATIVE_ZERO',
  );
  add('invalid bool word', mutateWords(nc, (w) => { w[textExtrasOffset] = 2; }), 'INVALID_BOOL');
  add('invalid enum code', mutateWords(nc, (w) => { w[gradientsOffset] = 0; }), 'INVALID_ENUM');
  add('StringId out of range', mutateWords(nc, (w) => { w[imagesOffset] = 99; }), 'INVALID_REF');
  {
    const backgroundLayersOffset = ncWords[16 + 6 * 6 + 5];
    add(
      'TableRef out of range (backgroundLayers.gradientRef)',
      mutateWords(nc, (w) => { w[backgroundLayersOffset + 6] = 3; }),
      'INVALID_REF',
    );
  }
  {
    // padding larger than 3 bytes: append a zero word and grow the pool
    const words = bytesToWords(nc);
    words.push(0);
    words[5] = words.length;
    words[10] = poolWords + 1;
    add('string pool padding exceeds limit', withChecksum(wordsToBytes(words)), 'LIMIT_EXCEEDED');
  }
  add(
    'invalid value (f32 flexBasisPxTerm)',
    mutateWords(nc, (w) => {
      w[textExtrasOffset + 17] = 1;
      w[textExtrasOffset + 19] = 0x3f800000;
    }),
    'INVALID_VALUE',
    { floatValueToken: true },
  );
  {
    const combined = readGolden('shadow-combined.json');
    const combinedNc = goldenBytes(combined, 'nonCanonical');
    const words = bytesToWords(combinedNc);
    const shadowOffset = words[16 + 1 * 6 + 5];
    add(
      'invalid value (integer shadows.boxLayers)',
      mutateWords(combinedNc, (w) => { w[shadowOffset + 1] = 0; }),
      'INVALID_VALUE',
    );
  }
  add(
    'duplicate row',
    mutateWords(nc, (w) => {
      for (let i = 0; i < 14; i += 1) w[imagesOffset + 14 + i] = w[imagesOffset + i];
    }),
    'DUPLICATE_ROW',
  );
  add(
    'canonical rows not sorted',
    mutateWords(cn, (w) => {
      const first = w.slice(imagesOffset, imagesOffset + 14);
      const second = w.slice(imagesOffset + 14, imagesOffset + 28);
      for (let i = 0; i < 14; i += 1) {
        w[imagesOffset + i] = second[i];
        w[imagesOffset + 14 + i] = first[i];
      }
    }),
    'ROWS_NOT_SORTED',
  );
  {
    const badChecksum = new Uint8Array(nc);
    badChecksum[badChecksum.length - 1] ^= 0x01;
    add('checksum mismatch (flipped payload byte)', badChecksum, 'CHECKSUM_MISMATCH');
  }
  {
    const words = bytesToWords(nc);
    words.push(0);
    words[5] = words.length;
    add('trailing word', withChecksum(wordsToBytes(words)), 'TRAILING_WORDS');
  }
  return cases;
}

test('error class alignment: corruption matrix covers all 44 JS classes and the unified core rejects every case fail-closed', () => {
  const cases = buildCorruptionMatrix();
  const covered = new Set();
  for (const entry of cases) {
    const js = jsDecodeOutcome(entry.bytes);
    assert.equal(js.ok, false, `${entry.label}: JS must reject`);
    const className = classifyJsMessage(js.message);
    assert.ok(className !== null, `${entry.label}: JS message classified ("${js.message}")`);
    assert.equal(className, entry.expectedClass, `${entry.label}: expected class ${entry.expectedClass}`);
    assert.equal(classifyJsMessage(js.message), entry.expectedClass, `${entry.label}: JS class`);

    // Unified core layout: an empty stream clears; every other case is a
    // malformed non-empty stream and must fail closed with INVALID_RECORD.
    // (The 3-byte unaligned case is not representable at the word-level
    // layout API: `word_count = 0` means "clear".)
    if (entry.expectedClass === 'UNALIGNED_LENGTH') {
      assert.equal(layoutSetStatus(entry.bytes), STATUS_OK, `${entry.label}: word-level API sees zero words (clear)`);
    } else if (entry.bytes.length === 0) {
      assert.equal(layoutSetStatus(entry.bytes), STATUS_OK, `${entry.label}: empty stream clears`);
    } else {
      assert.equal(layoutSetStatus(entry.bytes), LAYOUT_ERR_INVALID_RECORD, `${entry.label}: layout rejects fail-closed`);
    }
    assert.equal(animSetStatus(entry.bytes), ANIM_ERR_INVALID_SIDE_TABLES, `${entry.label}: anim rejects fail-closed`);
    covered.add(className);
  }
  const allClasses = JS_ERROR_CLASS_RULES.map(([, name]) => name);
  assert.deepEqual([...covered].sort(), [...allClasses].sort(), 'corruption matrix reaches every JS error class');
});

// ---------------------------------------------------------------------------
// 5. Corruption sweeps + deterministic fuzz on the unified core
// ---------------------------------------------------------------------------

test('corruption parity sweeps: byte flips, word prefixes, header/dir word flips and fuzz all agree with the unified core', () => {
  const rich = readGolden('rich-all-tables.json');
  const nc = goldenBytes(rich, 'nonCanonical');
  const cn = goldenBytes(rich, 'canonical');

  // Single-byte flips of both forms (no checksum repair): every flip must be
  // rejected identically by JS and by the unified core.
  for (const [form, base] of [['non-canonical', nc], ['canonical', cn]]) {
    for (let i = 0; i < base.length; i += 1) {
      const mutated = new Uint8Array(base);
      mutated[i] ^= 0x01;
      assertLayoutParity(`${form} byte flip ${i}`, mutated);
      assertAnimParity(`${form} byte flip ${i}`, mutated);
    }
  }

  // Every word-aligned prefix, raw (totalWords unchanged) and with
  // totalWords/checksum repaired.
  for (let words = 0; words <= nc.length / 4; words += 1) {
    const rawPrefix = new Uint8Array(nc.slice(0, words * 4));
    assertLayoutParity(`non-canonical raw prefix ${words} words`, rawPrefix);
    if (words >= 16) {
      const repaired = new Uint8Array(rawPrefix);
      new DataView(repaired.buffer).setUint32(20, words, true);
      assertLayoutParity(`non-canonical repaired prefix ${words} words`, withChecksum(repaired));
    }
  }

  // Header/directory word flips with repaired checksum.
  for (let word = 0; word < 88; word += 1) {
    for (const mask of [0x00000001, 0x80000000, 0x01010101]) {
      assertLayoutParity(
        `header/dir word ${word} ^ 0x${mask.toString(16)}`,
        mutateWords(nc, (w) => { w[word] = (w[word] ^ mask) >>> 0; }),
      );
    }
  }

  // Deterministic PRNG fuzz over multiple bases.
  const seeds = [
    nc,
    cn,
    goldenBytes(readGolden('plain-empty.json'), 'nonCanonical'),
    goldenBytes(readGolden('supplementary-typed-rows.json'), 'nonCanonical'),
    goldenBytes(readGolden('supplementary-typed-rows.json'), 'canonical'),
    encodeUst1({ tables: createSideTables() }),
  ];
  let state = 0x12345678;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  for (let iter = 0; iter < 400; iter += 1) {
    const seed = seeds[next() % seeds.length];
    let buf = new Uint8Array(seed);
    const mode = next() % 5;
    if (mode === 0) {
      const idx = next() % buf.length;
      buf[idx] ^= (1 << (next() % 8)) & 0xff;
    } else if (mode === 1) {
      const word = next() % (buf.length / 4);
      new DataView(buf.buffer).setUint32(word * 4, next() >>> 0, true);
    } else if (mode === 2) {
      const keep = 4 * (1 + (next() % (buf.length / 4)));
      buf = buf.slice(0, keep);
    } else if (mode === 3) {
      const word = next() % Math.min(88, buf.length / 4);
      const view = new DataView(buf.buffer);
      view.setUint32(word * 4, (view.getUint32(word * 4, true) ^ (1 << (next() % 32))) >>> 0, true);
    } else {
      const word = next() % (buf.length / 4);
      new DataView(buf.buffer).setUint32(word * 4, 0, true);
    }
    if (next() % 2 === 0) buf = withChecksum(buf);
    assertLayoutParity(`fuzz iter ${iter}`, buf);
    assertAnimParity(`fuzz iter ${iter}`, buf);
  }
});

// ---------------------------------------------------------------------------
// 6. M224 gridTracks extension round-trip parity
// ---------------------------------------------------------------------------

function gridTrackNode(overrides = {}) {
  return {
    kind: SIDE_V2_GRID_TRACK_KIND.auto,
    unit: 0,
    value: 0,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
    ...overrides,
  };
}

test('M224 gridTracks extension parity: canonical base, derived bits, invalid masks and truncated rows', () => {
  const tables = createSideTables();
  tables.gridTracks.push({
    axis: 3,
    tracks: [gridTrackNode()],
    columnTracks: [gridTrackNode()],
    rowTracks: [gridTrackNode({ kind: SIDE_V2_GRID_TRACK_KIND.lineNames, nameIds: [2] })],
    autoFlow: 5,
    columnStart: { kind: 3, value: 1, name: 1 },
    columnEnd: { kind: 4, value: 2, name: 1 },
    rowStart: { kind: 1, value: 2, name: 0 },
    rowEnd: { kind: 2, value: 3, name: 0 },
    flags: 1,
    autoColumns: [gridTrackNode({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 60 })],
    autoRows: [gridTrackNode({
      kind: SIDE_V2_GRID_TRACK_KIND.minmax,
      min: gridTrackNode({ kind: SIDE_V2_GRID_TRACK_KIND.length, unit: 1, value: 40 }),
      max: gridTrackNode(),
    })],
  });
  tables.gridTracks.push({ axis: 1, tracks: [gridTrackNode()], flags: 1 });
  const stringPools = { gridLineNames: [undefined, 'header', 'line-a'] };
  const nc = asv2ToUst1(tables, { stringPools });
  const cn = asv2ToUst1(tables, { stringPools, canonical: true });
  const baseTables = createSideTables();
  baseTables.gridTracks.push({ axis: 1, tracks: [gridTrackNode()], autoFlow: 2, flags: 1 });
  const baseNc = asv2ToUst1(baseTables);
  const baseCn = asv2ToUst1(baseTables, { canonical: true });
  const gridMaskWord = 16 + 7 * 6 + 2;
  assert.equal(bytesToWords(nc)[gridMaskWord], 0x1f, 'base 0x07 + derived autoColumns 0x08 + autoRows 0x10');
  assert.equal(bytesToWords(cn)[gridMaskWord], 0x1f);
  assert.equal(bytesToWords(baseNc)[gridMaskWord], 0x07);
  assert.equal(bytesToWords(baseCn)[gridMaskWord], 0x07);

  for (const [label, bytes] of [
    ['extension non-canonical', nc],
    ['extension canonical', cn],
    ['base non-canonical', baseNc],
    ['base canonical', baseCn],
  ]) {
    assertLayoutParity(`M224 gridTracks ${label}`, bytes);
    assertAnimParity(`M224 gridTracks ${label}`, bytes);
  }
  const decoded = decodeUst1(nc);
  const row = decoded.tables.gridTracks[0];
  assert.equal(row.autoFlow, 5);
  assert.equal(row.autoColumns.length, 1);
  assert.equal(row.autoRows.length, 1);
  // First-use intern order across the row: rowTracks line-a (ASV2 id 2) is
  // interned before columnStart header (ASV2 id 1).
  assert.deepEqual(decoded.strings, ['line-a', 'header']);
  assert.deepEqual(row.columnStart, { kind: 3, value: 1, name: 2 });
  assert.equal(row.rowTracks[0].nameIds[0], 1);

  // Invalid masks fail identically in JS and the unified core.
  const negativeMasks = [
    ['unknown bit5 (old templateAreas slot)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x20; })],
    ['unknown bit6 (old area slot)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x40; })],
    ['derived autoColumns bit without payload (non-canonical)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x08; })],
    ['derived autoRows bit without payload (canonical)', mutateWords(baseCn, (w) => { w[gridMaskWord] = 0x07 | 0x10; })],
    ['canonical mask missing base flags bit', mutateWords(cn, (w) => { w[gridMaskWord] = 0x03; })],
    ['canonical mask missing derived autoColumns bit', mutateWords(cn, (w) => { w[gridMaskWord] = 0x07 | 0x10; })],
  ];
  for (const [label, bytes] of negativeMasks) {
    assertLayoutParity(`M224 gridTracks ${label}`, bytes);
    assertAnimParity(`M224 gridTracks ${label}`, bytes);
  }

  // Truncated gridTracks rows: cut trailing words inside the gridTracks rows
  // (and repair totalWords/checksum) so decoding fails mid-row on both sides.
  const ncWords = bytesToWords(nc);
  const gridRowsStart = ncWords[16 + 7 * 6 + 5];
  const gridRowsEnd = ncWords[16 + 8 * 6 + 5];
  assert.ok(gridRowsEnd > gridRowsStart, 'gridTracks rows precede animations');
  for (const shortBy of [1, 2, 3, 5, 8]) {
    const cutWords = gridRowsEnd - shortBy;
    const cut = new Uint8Array(nc.slice(0, cutWords * 4));
    new DataView(cut.buffer).setUint32(20, cutWords, true);
    assertLayoutParity(`M224 gridTracks truncated row (${shortBy} words short)`, withChecksum(cut));
  }
});

// ---------------------------------------------------------------------------
// 7. Rust UST1 encode parity through the unified core's live emitters
// ---------------------------------------------------------------------------

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function elNode(nodeId, className, children = []) {
  const node = {
    nodeType: 1,
    nodeId,
    tagName: 'DIV',
    parentNode: null,
    className,
    attributes: {},
    style: {},
    childNodes: [],
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

test('Rust UST1 encode parity: style-kernel emit and anim output re-encode match JS encodeUst1 byte-for-byte', () => {
  // (a) Style kernel emits a non-canonical UST1 stream for a rich corpus; the
  // JS codec must reproduce those exact bytes from the decoded document.
  const rules = [
    {
      selector: '.a',
      declarations: {
        display: 'block',
        width: '100px',
        height: '50px',
        'background-image': 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)',
        'background-position': '10% 20%',
        'background-size': '100px 50px',
        'background-repeat': 'no-repeat',
        'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5)',
        transform: 'translate(10px, 20px) scale(1.5)',
        'transform-origin': '25% 75%',
        'clip-path': 'inset(10px 20px)',
        filter: 'blur(2px) brightness(120%)',
        'backdrop-filter': 'blur(4px)',
        animation: 'fade 1s ease-in 0.5s 2 alternate both',
        transition: 'opacity 0.3s ease',
        'font-family': '"Test Font", monospace',
        'object-fit': 'cover',
        'object-position': '25% 75%',
        '-webkit-text-stroke': '1px #ff0000',
        'font-variant-numeric': 'tabular-nums',
        'font-style': 'italic',
        'white-space': 'nowrap',
        'word-break': 'break-all',
        'overflow-wrap': 'anywhere',
      },
    },
    {
      selector: '.g',
      declarations: {
        display: 'grid',
        'grid-template-columns': '100px 1fr',
        'grid-template-rows': '40px',
        'column-gap': '10px',
        'row-gap': '4px',
      },
    },
    { selector: '.cell', declarations: { display: 'block' } },
  ];
  const root = elNode(1, 'a', [
    elNode(2, 'g', [elNode(3, 'cell'), elNode(4, 'cell')]),
  ]);
  const treeBytes = encodeTree(root, { viewport: { width: 1000, height: 800 } });
  const adapter = createStyleCoreAdapter({ core: coreExports });
  const styleOut = adapter.resolve({ rules: rulesToApr1(rules), tree: treeBytes });
  assert.equal(styleOut.status, 0);
  assert.ok(styleOut.sideBytes.length > 0, 'style kernel must emit a UST1 side-table stream');
  assert.equal(styleOut.sideBytes.length % 4, 0);
  const styleDecoded = decodeUst1(styleOut.sideBytes);
  assert.equal(styleDecoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 0, 'emitted stream is non-canonical');
  assert.equal(styleDecoded.header.flags & UST1_FLAG_HAS_STRING_POOL, UST1_FLAG_HAS_STRING_POOL);
  assert.ok(styleDecoded.strings.length > 0, 'rich corpus must intern strings');
  const jsReencoded = encodeUst1({
    tables: styleDecoded.tables,
    strings: styleDecoded.strings,
    styleCount: styleDecoded.header.styleCount,
  });
  assert.ok(
    bytesEqual(jsReencoded, styleOut.sideBytes),
    'JS encodeUst1 must reproduce the style-kernel-emitted UST1 bytes exactly',
  );
  // The canonical JS form differs (sorted rows/strings, flags bit0 set), is
  // accepted by the layout decoder, and is rejected by the anim namespace.
  const jsCanonical = encodeUst1({
    tables: styleDecoded.tables,
    strings: styleDecoded.strings,
    styleCount: styleDecoded.header.styleCount,
  }, { canonical: true });
  assert.ok(!bytesEqual(jsCanonical, styleOut.sideBytes));
  assert.equal(layoutSetStatus(styleOut.sideBytes), STATUS_OK, 'layout accepts the kernel-emitted stream');
  assert.equal(layoutSetStatus(jsCanonical), STATUS_OK, 'layout accepts the canonical form');
  assert.equal(animSetStatus(styleOut.sideBytes), STATUS_OK, 'anim accepts the kernel-emitted stream');
  assert.equal(animSetStatus(jsCanonical), ANIM_ERR_INVALID_SIDE_TABLES, 'anim rejects the canonical form');

  // (b) Anim kernel re-encodes the UST1 document when a transform override is
  // sampled; the emitted output stream must equal JS encodeUst1 for the same
  // decoded document.
  const animTables = createSideTables();
  animTables.animations = [{
    entries: [{
      entryKind: 1, // animation
      keyframesRef: 1,
      propertyId: 0,
      duration: 1,
      delay: 0,
      easingKind: 1,
      easingKeyword: 1,
      bezierX1: 0, bezierY1: 0, bezierX2: 0, bezierY2: 0,
      stepsCount: 0, stepsPosition: 0,
      iterationKind: 1,
      iterationCount: 1,
      direction: 1,
      fillMode: 1,
      playState: 1,
      easingStops: [],
    }],
  }];
  const inputBytes = encodeUst1({ tables: animTables, strings: ['mv'], styleCount: 0 });
  const handle = coreExports.air_anim_session_new();
  assert.notEqual(handle, 0);
  const stageWords = (words) => {
    const ptr = coreExports.air_anim_input_ensure(words.length * 4);
    assert.notEqual(ptr, 0);
    new Uint8Array(coreExports.memory.buffer, ptr, words.length * 4)
      .set(new Uint8Array(words.buffer, words.byteOffset, words.length * 4));
    return ptr;
  };
  try {
    const sideWords = new Uint32Array(inputBytes.length / 4);
    new Uint8Array(sideWords.buffer).set(inputBytes);
    const sidePtr = stageWords(sideWords);
    assert.equal(coreExports.air_anim_set_side_tables(handle, sidePtr, sideWords.length) >>> 0, STATUS_OK);

    // KEY1 blob with one keyframe row: mv { 0: opacity 0; transform translateX(0px), 1: ... translateX(20px) }
    const decl0 = 'opacity: 0; transform: translateX(0px)';
    const decl1 = 'opacity: 1; transform: translateX(20px)';
    const enc = new TextEncoder();
    const stringBytes = ['mv', decl0, decl1].map((text) => enc.encode(text));
    const poolWords = [];
    for (const bytes of stringBytes) {
      poolWords.push(bytes.length >>> 0);
      for (let i = 0; i < bytes.length; i += 4) {
        let word = 0;
        for (let j = 0; j < 4 && i + j < bytes.length; j += 1) word |= bytes[i + j] << (8 * j);
        poolWords.push(word >>> 0);
      }
    }
    const kfOff = 12;
    const stopOff = kfOff + 4;
    const poolOff = stopOff + 8;
    const total = poolOff + poolWords.length;
    const key1 = new Uint32Array(total);
    key1[0] = 0x3159454b; // "KEY1"
    key1[1] = 1;
    key1[3] = total;
    key1[4] = 3; // strings
    key1[5] = poolOff;
    key1[6] = 1; // keyframe rows
    key1[7] = kfOff;
    key1[8] = 2; // stops
    key1[9] = stopOff;
    key1.set([1, 0, 2, 0], kfOff); // nameId 1, start 0, count 2
    key1.set([f32Bits(0), 2, 0, 0], stopOff); // offset 0, declId 2
    key1.set([f32Bits(1), 3, 0, 0], stopOff + 4); // offset 1, declId 3
    key1.set(poolWords, poolOff);
    const key1Ptr = stageWords(key1);
    assert.equal(coreExports.air_anim_set_keyframes(handle, key1Ptr, key1.length) >>> 0, STATUS_OK);

    const styleRow = new Uint32Array(128);
    styleRow[0] = 0;
    styleRow[75] = 1;
    styleRow[76] = f32Bits(16);
    styleRow[83] = 1;
    styleRow[84] = f32Bits(1);
    styleRow[93] = f32Bits(0);
    styleRow[94] = f32Bits(0);
    styleRow[95] = f32Bits(0);
    styleRow[96] = f32Bits(1);
    styleRow[116] = 1; // animationsRef
    const nodeRow = new Uint32Array(8);
    nodeRow[0] = 0xffffffff;
    nodeRow[3] = 1; // nodeId
    nodeRow[4] = 0; // styleRow
    const base = coreExports.air_anim_input_ensure(styleRow.length * 4 + nodeRow.length * 4);
    assert.notEqual(base, 0);
    new Uint8Array(coreExports.memory.buffer, base, styleRow.length * 4)
      .set(new Uint8Array(styleRow.buffer));
    new Uint8Array(coreExports.memory.buffer, base + styleRow.length * 4, nodeRow.length * 4)
      .set(new Uint8Array(nodeRow.buffer));
    assert.equal(
      coreExports.air_anim_sample(handle, 500, base, styleRow.length, base + styleRow.length * 4, nodeRow.length, 1) >>> 0,
      STATUS_OK,
    );
    const outWords = coreExports.air_anim_side_tables_word_count(handle) >>> 0;
    assert.ok(outWords > 0, 'a transform override must produce an output UST1 stream');
    const outPtr = coreExports.air_anim_side_tables_ptr(handle) >>> 0;
    assert.notEqual(outPtr, 0);
    const outBytes = new Uint8Array(coreExports.memory.buffer, outPtr, outWords * 4).slice();
    const outDecoded = decodeUst1(outBytes);
    assert.equal(outDecoded.header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS, 0);
    assert.equal(outDecoded.tables.transforms.length, 1, 'override appends one transforms row');
    assert.deepEqual(outDecoded.tables.transforms[0].matrix, [1, 0, 0, 1, 10, 0]);
    const jsAnimOut = encodeUst1({
      tables: outDecoded.tables,
      strings: outDecoded.strings,
      styleCount: outDecoded.header.styleCount,
    });
    assert.ok(
      bytesEqual(jsAnimOut, outBytes),
      'JS encodeUst1 must reproduce the anim-kernel re-encoded UST1 bytes exactly',
    );
    assert.equal(layoutSetStatus(outBytes), STATUS_OK, 'layout accepts the anim output stream');
  } finally {
    coreExports.air_anim_session_free(handle);
  }
});
