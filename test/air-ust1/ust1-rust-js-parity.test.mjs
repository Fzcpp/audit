/**
 * M168 UST1 cross-language parity harness (Rust `crates/audit-ust1` vs JS
 * `src/air-contracts/ust1-codec.mjs`).
 *
 * The Rust codec is compiled as a small `cdylib` (committed at
 * `crates/audit-ust1/dist/audit_ust1.wasm`, 0 imports, minimal byte-stream
 * ABI documented in `crates/audit-ust1/README.md`) and driven from Node
 * through raw `WebAssembly` — no runtime wiring, no host imports.
 *
 * Coverage:
 *   - wasm module shape (0 imports, exact `ust1_*` export surface, size cap)
 *     and staging-buffer / invalid-argument / clear-semantics contract;
 *   - M144 corpus UST1 golden pins: for every `test/air-ust1/golden/*.json`
 *     fixture and the supplementary typed rows, Rust reproduces the pinned
 *     non-canonical (runtime insertion order) bytes, the separate canonical
 *     bytes, and every decode/re-encode fixed point;
 *   - insertion-order vs canonical separation: row order, cross-table ref
 *     remapping (gradientRef/imageRef/shadowRef) and UTF-8 byte-order string
 *     pool sorting with StringId remapping across tables;
 *   - error class alignment: a crafted corruption matrix covers all 44
 *     `Ust1Error` classes; Rust `ust1_error_class()` and the JS message
 *     classify identically and Rust/JS messages match (the one documented
 *     exception is the value token of float `invalid value` messages: JS
 *     prints the JS number, Rust prints the f32 bit pattern — same class and
 *     same context suffix, asserted explicitly);
 *   - corruption sweeps: every single-byte flip, every word-aligned prefix
 *     (raw and with repaired totalWords/checksum), every header/directory
 *     word flip and a deterministic PRNG fuzz compare accept/reject, error
 *     class/message, and — for mutants both sides accept — re-encoded bytes.
 *
 * The ABI is stream-level: it proves decode/validate/re-encode/canonicalize
 * parity on wire bytes. Rust encode-side document validation (typed
 * `Ust1Document`) and duplicate-row/string dedup on raw documents stay
 * covered by `crates/audit-ust1/tests/*` and the JS codec tests.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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
  decodeUst1Clearable,
  encodeUst1,
  ust1GridTracksFieldMask,
  validateUst1,
} from '../../src/air-contracts/ust1-codec.mjs';
import { SIDE_V2_GRID_TRACK_KIND, createSideTables } from '../../src/air-contracts/style-side-tables-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = join(HERE, '..', '..', 'crates', 'audit-ust1', 'dist', 'audit_ust1.wasm');
const GOLDEN_DIR = join(HERE, 'golden');

const UST1_ABI_VERSION = 1;
const STATUS_OK = 0;
const STATUS_ERROR = 1;
const STATUS_INVALID_ARGUMENT = 2;
const STATUS_CLEARED = 1;
const STATUS_CLEARABLE_ERROR = 2;
const STATUS_CLEARABLE_INVALID_ARGUMENT = 3;

const EXPECTED_FUNCTION_EXPORTS = [
  'ust1_abi_version',
  'ust1_decode',
  'ust1_decode_clearable',
  'ust1_encode',
  'ust1_error_class',
  'ust1_error_len',
  'ust1_error_ptr',
  'ust1_input_capacity',
  'ust1_input_ensure_capacity',
  'ust1_output_len',
  'ust1_output_ptr',
];

// Mirrors `error_class()` in `crates/audit-ust1/src/wasm_abi.rs` (stable
// numeric class per `Ust1Error` variant, index 0 = no error).
const RUST_ERROR_CLASS_NAMES = [
  'NONE',
  'EMPTY_STREAM',
  'UNALIGNED_LENGTH',
  'TRUNCATED_HEADER',
  'TRUNCATED',
  'TRUNCATED_TABLE_DIRECTORY',
  'BAD_MAGIC',
  'UNSUPPORTED_VERSION',
  'UNSUPPORTED_SCHEMA_REV',
  'UNSUPPORTED_STYLE_SCHEMA_REV',
  'UNKNOWN_FLAGS',
  'STRING_POOL_FLAG_MISMATCH',
  'RESERVED_WORD_NON_ZERO',
  'WORD_COUNT_OVERFLOW',
  'TOTAL_WORDS_MISMATCH',
  'BAD_TABLE_COUNT',
  'BAD_TABLE_DIR_OFFSET',
  'BAD_TABLE_DIR_WORDS',
  'BAD_TABLE_KIND',
  'UNSUPPORTED_TABLE_VERSION',
  'UNKNOWN_FIELD_MASK',
  'NON_CANONICAL_FIELD_MASK',
  'ROW_COUNT_LIMIT',
  'ROW_COUNT_OVERFLOW',
  'ROWS_OFFSET_MISMATCH',
  'STRING_POOL_OFFSET_MISMATCH',
  'STRING_POOL_SIZE_MISMATCH',
  'STRING_COUNT_MISMATCH',
  'STRING_OFFSETS_NOT_MONOTONIC',
  'STRING_OFFSET_OUT_OF_BOUNDS',
  'STRING_POOL_PADDING_NONZERO',
  'INVALID_UTF8',
  'DUPLICATE_STRING',
  'STRINGS_NOT_SORTED',
  'NON_FINITE_F32',
  'NON_CANONICAL_NEGATIVE_ZERO',
  'INVALID_BOOL',
  'INVALID_ENUM',
  'INVALID_REF',
  'LIMIT_EXCEEDED',
  'INVALID_VALUE',
  'DUPLICATE_ROW',
  'ROWS_NOT_SORTED',
  'CHECKSUM_MISMATCH',
  'TRAILING_WORDS',
];

// ---- wasm loading + ABI wrapper ----

const wasmBytes = readFileSync(WASM_PATH);
const wasmModule = new WebAssembly.Module(wasmBytes);
const wasmExports = new WebAssembly.Instance(wasmModule, {}).exports;
const textDecoder = new TextDecoder('utf-8');

function stageInput(bytes) {
  const ptr = wasmExports.ust1_input_ensure_capacity(bytes.length);
  if (bytes.length > 0) {
    assert.notEqual(ptr, 0, 'ust1_input_ensure_capacity returned null for a valid size');
    new Uint8Array(wasmExports.memory.buffer, ptr, bytes.length).set(bytes);
  }
  return bytes.length;
}

function readBuffer(ptrFn, lenFn) {
  const len = lenFn();
  if (len === 0) return new Uint8Array(0);
  const ptr = ptrFn();
  assert.notEqual(ptr, 0, 'buffer pointer must be non-null when length > 0');
  return new Uint8Array(wasmExports.memory.buffer, ptr, len).slice();
}

function snapshotResult(status) {
  return {
    status,
    output: readBuffer(wasmExports.ust1_output_ptr, wasmExports.ust1_output_len),
    error: (() => {
      const bytes = readBuffer(wasmExports.ust1_error_ptr, wasmExports.ust1_error_len);
      return bytes.length === 0 ? null : textDecoder.decode(bytes);
    })(),
    errorClass: wasmExports.ust1_error_class(),
  };
}

function rustDecode(bytes) {
  const len = stageInput(bytes);
  return snapshotResult(wasmExports.ust1_decode(len));
}

function rustDecodeClearable(bytes) {
  const len = stageInput(bytes);
  return snapshotResult(wasmExports.ust1_decode_clearable(len));
}

function rustEncode(bytes, canonical) {
  const len = stageInput(bytes);
  return snapshotResult(wasmExports.ust1_encode(len, canonical ? 1 : 0));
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

// ---- JS-side error helpers ----

function jsDecodeOutcome(bytes) {
  try {
    return { ok: true, doc: decodeUst1(bytes) };
  } catch (err) {
    assert.ok(err instanceof RangeError, `unexpected JS error class: ${err}`);
    return { ok: false, message: err.message.replace(/^decodeUst1: /, '') };
  }
}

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

function classifyJsMessage(message) {
  for (const [pattern, className] of JS_ERROR_CLASS_RULES) {
    if (pattern.test(message)) return className;
  }
  return null;
}

// The only known Rust/JS wording difference: `InvalidValue` carrying an f32
// violation prints the JS number in JS (`invalid value 1 at ...`) while the
// Rust enum carries the f32 bit pattern (`invalid value 1065353216 at ...`).
// Class and context suffix still align; everything else must match verbatim.
const FLOAT_INVALID_VALUE_RE = /^invalid value \S+ at (.+)$/;

function messagesAlign(rustMessage, jsMessage) {
  if (rustMessage === jsMessage) return true;
  const rustMatch = FLOAT_INVALID_VALUE_RE.exec(rustMessage);
  const jsMatch = FLOAT_INVALID_VALUE_RE.exec(jsMessage);
  return rustMatch !== null && jsMatch !== null && rustMatch[1] === jsMatch[1];
}

function assertErrorParity(label, jsMessage, rustResult) {
  assert.equal(rustResult.status, STATUS_ERROR, `${label}: rust must reject`);
  assert.equal(rustResult.output.length, 0, `${label}: failed call clears output`);
  assert.ok(rustResult.error !== null, `${label}: rust error message present`);
  const rustClassName = RUST_ERROR_CLASS_NAMES[rustResult.errorClass];
  assert.ok(rustClassName !== undefined && rustClassName !== 'NONE', `${label}: rust error class set`);
  const jsClassName = classifyJsMessage(jsMessage);
  assert.ok(jsClassName !== null, `${label}: JS message classified ("${jsMessage}")`);
  assert.equal(rustClassName, jsClassName, `${label}: error class alignment (rust="${rustResult.error}", js="${jsMessage}")`);
  assert.ok(
    messagesAlign(rustResult.error, jsMessage),
    `${label}: message alignment failed: rust="${rustResult.error}" js="${jsMessage}"`,
  );
  return rustClassName;
}

// ---- generic parity check used by the corruption sweeps ----

function assertParity(label, bytes) {
  const js = jsDecodeOutcome(bytes);
  const rust = rustDecode(bytes);
  assert.equal(rust.status === STATUS_OK, js.ok, `${label}: accept/reject parity (js=${js.ok ? 'ok' : js.message}, rust=${rust.status}/${rust.error})`);
  assert.equal(rust.output.length, 0, `${label}: decode clears output buffer`);
  if (!js.ok) {
    assertErrorParity(label, js.message, rust);
    return;
  }
  assert.equal(rust.error, null, `${label}: success clears error message`);
  assert.equal(rust.errorClass, 0, `${label}: success clears error class`);
  for (const canonical of [0, 1]) {
    const jsBytes = encodeUst1(js.doc, { canonical: canonical === 1 });
    const r = rustEncode(bytes, canonical);
    assert.equal(r.status, STATUS_OK, `${label}: rust encode(${canonical}) status (error=${r.error})`);
    assert.equal(r.error, null, `${label}: rust encode(${canonical}) clears error`);
    assert.ok(bytesEqual(r.output, jsBytes), `${label}: encode(${canonical}) byte parity`);
  }
  // JS `validateUst1` agrees with the strict decode used above.
  assert.equal(validateUst1(bytes).valid, true, `${label}: JS validate reports valid`);
}

// ---- fixture row builders for insertion-order / canonical tests ----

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
// 1. wasm module shape + ABI contract
// ---------------------------------------------------------------------------

test('wasm module shape: 0 imports, exact ust1_* surface, small cdylib artifact', () => {
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, 'wasm must have zero imports');
  const functions = WebAssembly.Module.exports(wasmModule)
    .filter((entry) => entry.kind === 'function')
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(functions, [...EXPECTED_FUNCTION_EXPORTS].sort());
  const globals = WebAssembly.Module.exports(wasmModule)
    .filter((entry) => entry.kind === 'global')
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(globals, ['__data_end', '__heap_base']);
  assert.ok(WebAssembly.Module.exports(wasmModule).some((e) => e.kind === 'memory' && e.name === 'memory'));
  assert.deepEqual([...wasmBytes.subarray(0, 8)], [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  assert.ok(wasmBytes.length > 1024 && wasmBytes.length < 512 * 1024, `unexpected wasm size ${wasmBytes.length}`);
  assert.equal(wasmExports.ust1_abi_version(), UST1_ABI_VERSION);
});

test('staging buffer contract: growth, oversize cap, invalid arguments fail closed', () => {
  // growth keeps capacity >= requested and never shrinks
  const first = wasmExports.ust1_input_ensure_capacity(8);
  assert.notEqual(first, 0);
  assert.ok(wasmExports.ust1_input_capacity() >= 8);
  const grown = wasmExports.ust1_input_ensure_capacity(4096);
  assert.notEqual(grown, 0);
  assert.ok(wasmExports.ust1_input_capacity() >= 4096);
  wasmExports.ust1_input_ensure_capacity(16);
  assert.ok(wasmExports.ust1_input_capacity() >= 4096, 'capacity never shrinks');

  // oversize requests are rejected without allocating
  assert.equal(wasmExports.ust1_input_ensure_capacity(0xffffffff), 0);
  assert.equal(wasmExports.ust1_input_ensure_capacity(UST1_MAX_WORDS * 4 + 4), 0);

  // invalid argument: input_len beyond staged capacity
  const cap = wasmExports.ust1_input_capacity();
  assert.equal(wasmExports.ust1_decode(cap + 1), STATUS_INVALID_ARGUMENT);
  assert.equal(wasmExports.ust1_error_len(), 0);
  assert.equal(wasmExports.ust1_error_class(), 0);
  assert.equal(wasmExports.ust1_output_len(), 0);
  assert.equal(wasmExports.ust1_encode(cap + 1, 0), STATUS_INVALID_ARGUMENT);
  assert.equal(wasmExports.ust1_encode(cap + 1, 1), STATUS_INVALID_ARGUMENT);
  assert.equal(wasmExports.ust1_decode_clearable(cap + 1), STATUS_CLEARABLE_INVALID_ARGUMENT);

  // invalid argument: canonical flag must be 0 or 1
  const valid = wasmExports.ust1_input_ensure_capacity(0);
  assert.notEqual(valid, 0);
  assert.equal(wasmExports.ust1_encode(0, 2), STATUS_INVALID_ARGUMENT);
  assert.equal(wasmExports.ust1_encode(0, 0xffffffff), STATUS_INVALID_ARGUMENT);
  assert.equal(wasmExports.ust1_error_len(), 0);
  assert.equal(wasmExports.ust1_output_len(), 0);

  // a successful encode populates output and clears the error; a failing
  // decode clears output and sets error + class; a later success clears both.
  const golden = readGolden('plain-empty.json');
  const bytes = goldenBytes(golden, 'nonCanonical');
  const encoded = rustEncode(bytes, 1);
  assert.equal(encoded.status, STATUS_OK);
  assert.equal(encoded.error, null);
  assert.equal(encoded.errorClass, 0);
  assert.ok(bytesEqual(encoded.output, goldenBytes(golden, 'canonical')));
  const badMagic = new Uint8Array(64);
  new DataView(badMagic.buffer).setUint32(0, 0x04030201, true);
  const failed = rustDecode(badMagic);
  assert.equal(failed.status, STATUS_ERROR);
  assert.equal(failed.output.length, 0, 'failing decode clears previous output');
  assert.equal(failed.error, 'bad UST1 magic 0x04030201');
  assert.equal(RUST_ERROR_CLASS_NAMES[failed.errorClass], 'BAD_MAGIC');
  const decoded = rustDecode(bytes);
  assert.equal(decoded.status, STATUS_OK);
  assert.equal(decoded.output.length, 0);
  assert.equal(decoded.error, null);
  assert.equal(decoded.errorClass, 0);
  assert.equal(wasmExports.ust1_output_len(), 0);
});

test('clear semantics parity: empty stream clears, malformed non-empty stays an error', () => {
  const empty = new Uint8Array(0);
  assert.equal(decodeUst1Clearable(empty), null);
  const cleared = rustDecodeClearable(empty);
  assert.equal(cleared.status, STATUS_CLEARED);
  assert.equal(cleared.error, null);
  assert.equal(cleared.errorClass, 0);

  const golden = readGolden('plain-empty.json');
  const bytes = goldenBytes(golden, 'nonCanonical');
  assert.deepEqual(rustDecodeClearable(bytes), {
    status: STATUS_OK,
    output: new Uint8Array(0),
    error: null,
    errorClass: 0,
  });
  assert.deepEqual(decodeUst1Clearable(bytes), decodeUst1(bytes));

  const malformed = new Uint8Array(64); // all zeros -> bad magic, non-empty
  assert.throws(() => decodeUst1Clearable(malformed), /bad UST1 magic/);
  const failed = rustDecodeClearable(malformed);
  assert.equal(failed.status, STATUS_CLEARABLE_ERROR);
  assert.equal(failed.error, 'bad UST1 magic 0x00000000');
  assert.equal(RUST_ERROR_CLASS_NAMES[failed.errorClass], 'BAD_MAGIC');
});

// ---------------------------------------------------------------------------
// 2. M144 corpus UST1 golden pins ↔ Rust <-> JS byte equality
// ---------------------------------------------------------------------------

test('M144 corpus UST1 pins: Rust reproduces non-canonical and canonical JS bytes for every fixture', () => {
  assert.deepEqual(
    [...RUST_ERROR_CLASS_NAMES.slice(1)].sort(),
    JS_ERROR_CLASS_RULES.map(([, name]) => name).sort(),
    'Rust class table and JS message classifier cover the same 44 classes',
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

    // Re-derive both pins from the pinned ASV2 stream + interner pools;
    // ASV2 now carries the full gridTracks extension for every fixture.
    const asv2 = new Uint8Array(Buffer.from(golden.asv2Base64, 'base64'));
    const stringPools = poolsFromInterner(golden.internerPools);
    assert.equal(golden.ust1Extensions, undefined, `${corpusCase.id}: no projection-only marker`);
    const derivedNc = asv2ToUst1(asv2, { stringPools });
    const derivedCn = asv2ToUst1(asv2, { stringPools, canonical: true });
    assert.ok(bytesEqual(derivedNc, nc), `${corpusCase.id}: non-canonical UST1 pin re-derives from pinned ASV2`);
    assert.ok(bytesEqual(derivedCn, cn), `${corpusCase.id}: canonical UST1 pin re-derives from pinned ASV2`);

    // JS decode → canonical matches the canonical pin; decoded metadata matches.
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

    // Rust wasm: decode accepts both, encode(0) preserves, encode(1) matches
    // the pinned canonical bytes, and re-encoding the canonical stream
    // without the flag equals the JS non-canonical re-encode of it.
    assert.equal(rustDecode(nc).status, STATUS_OK, `${corpusCase.id}: rust decode non-canonical`);
    assert.equal(rustDecode(cn).status, STATUS_OK, `${corpusCase.id}: rust decode canonical`);
    const rustNc0 = rustEncode(nc, 0);
    assert.equal(rustNc0.status, STATUS_OK, `${corpusCase.id}: rust encode(0) non-canonical`);
    assert.ok(bytesEqual(rustNc0.output, nc), `${corpusCase.id}: Rust encode(0) preserves non-canonical bytes`);
    const rustNc1 = rustEncode(nc, 1);
    assert.equal(rustNc1.status, STATUS_OK, `${corpusCase.id}: rust encode(1) non-canonical`);
    assert.ok(bytesEqual(rustNc1.output, cn), `${corpusCase.id}: Rust canonicalizes non-canonical pin to canonical pin`);
    const rustCn1 = rustEncode(cn, 1);
    assert.equal(rustCn1.status, STATUS_OK, `${corpusCase.id}: rust encode(1) canonical`);
    assert.ok(bytesEqual(rustCn1.output, cn), `${corpusCase.id}: Rust canonical encode fixed point`);
    const rustCn0 = rustEncode(cn, 0);
    assert.equal(rustCn0.status, STATUS_OK, `${corpusCase.id}: rust encode(0) canonical input`);
    assert.ok(
      bytesEqual(rustCn0.output, encodeUst1(decodedCn)),
      `${corpusCase.id}: Rust plain re-encode of canonical input matches JS`,
    );
    assert.equal((decodeUst1(rustCn0.output).header.flags & UST1_FLAG_CANONICAL_SORTED_ROWS), 0);
  }
});

test('supplementary UST1 pins: Rust matches the pinned synthetic-pool translation', () => {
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
  assert.equal(rustDecode(nc).status, STATUS_OK);
  assert.equal(rustDecode(cn).status, STATUS_OK);
  assert.ok(bytesEqual(rustEncode(nc, 0).output, nc));
  assert.ok(bytesEqual(rustEncode(nc, 1).output, cn));
  assert.ok(bytesEqual(rustEncode(cn, 1).output, cn));
  assert.ok(bytesEqual(rustEncode(cn, 0).output, encodeUst1(decodeUst1(cn))));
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
    assert.equal(rustDecode(raw).status, STATUS_OK, `${label}: rust decode`);
    const r0 = rustEncode(raw, 0);
    assert.equal(r0.status, STATUS_OK);
    assert.ok(bytesEqual(r0.output, raw), `${label}: Rust keeps insertion order on encode(0)`);
    const r1 = rustEncode(raw, 1);
    assert.equal(r1.status, STATUS_OK);
    assert.ok(bytesEqual(r1.output, canon), `${label}: Rust canonical encode matches JS`);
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
  assert.ok(bytesEqual(rustEncode(refRaw, 0).output, refRaw), 'Rust preserves non-canonical ref stream');
  const rustRefCanon = rustEncode(refRaw, 1);
  assert.equal(rustRefCanon.status, STATUS_OK);
  assert.ok(bytesEqual(rustRefCanon.output, refCanon), 'Rust canonical ref remap matches JS bytes');
  assert.equal(rustDecode(refCanon).status, STATUS_OK);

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
  for (const [label, bytes] of [['raw', strRaw], ['canonical', strCanon]]) {
    assert.equal(rustDecode(bytes).status, STATUS_OK, `${label}: rust decode string stream`);
  }
  assert.ok(bytesEqual(rustEncode(strRaw, 0).output, strRaw), 'Rust preserves string insertion order');
  const rustStrCanon = rustEncode(strRaw, 1);
  assert.equal(rustStrCanon.status, STATUS_OK);
  assert.ok(bytesEqual(rustStrCanon.output, strCanon), 'Rust UTF-8 string sort + StringId remap matches JS bytes');
  assert.ok(bytesEqual(rustEncode(strCanon, 1).output, strCanon), 'Rust canonical string stream fixed point');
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

test('error class alignment: crafted corruption matrix covers all 44 classes with aligned messages', () => {
  const cases = buildCorruptionMatrix();
  const covered = new Set();
  for (const entry of cases) {
    const js = jsDecodeOutcome(entry.bytes);
    assert.equal(js.ok, false, `${entry.label}: JS must reject`);
    const rust = rustDecode(entry.bytes);
    const className = assertErrorParity(entry.label, js.message, rust);
    assert.equal(className, entry.expectedClass, `${entry.label}: expected class ${entry.expectedClass}`);
    assert.equal(classifyJsMessage(js.message), entry.expectedClass, `${entry.label}: JS class`);
    if (entry.floatValueToken) {
      const rustMatch = FLOAT_INVALID_VALUE_RE.exec(rust.error);
      const jsMatch = FLOAT_INVALID_VALUE_RE.exec(js.message);
      assert.ok(rustMatch && jsMatch, `${entry.label}: float invalid value shape`);
      assert.equal(rustMatch[1], 'textExtras.flexBasisPxTerm');
      assert.equal(jsMatch[1], 'textExtras.flexBasisPxTerm');
      assert.match(js.message, /^invalid value 1 at textExtras\.flexBasisPxTerm$/);
      assert.equal(rust.error, `invalid value ${0x3f800000} at textExtras.flexBasisPxTerm`);
    } else {
      assert.equal(rust.error, js.message, `${entry.label}: exact Rust/JS message parity`);
    }
    covered.add(className);
  }
  const allClasses = RUST_ERROR_CLASS_NAMES.slice(1);
  assert.deepEqual([...covered].sort(), [...allClasses].sort(), 'corruption matrix reaches every error class');
});

// ---------------------------------------------------------------------------
// 5. Corruption sweeps + deterministic fuzz
// ---------------------------------------------------------------------------

test('corruption parity sweeps: byte flips, word prefixes, header/dir word flips and fuzz all agree', () => {
  const rich = readGolden('rich-all-tables.json');
  const nc = goldenBytes(rich, 'nonCanonical');
  const cn = goldenBytes(rich, 'canonical');

  // Single-byte flips of both forms (no checksum repair): every flip must be
  // rejected identically (class + aligned message).
  for (const [form, base] of [['non-canonical', nc], ['canonical', cn]]) {
    for (let i = 0; i < base.length; i += 1) {
      const mutated = new Uint8Array(base);
      mutated[i] ^= 0x01;
      assertParity(`${form} byte flip ${i}`, mutated);
    }
  }

  // Every word-aligned prefix, raw (totalWords unchanged) and with
  // totalWords/checksum repaired.
  for (let words = 0; words <= nc.length / 4; words += 1) {
    const rawPrefix = new Uint8Array(nc.slice(0, words * 4));
    assertParity(`non-canonical raw prefix ${words} words`, rawPrefix);
    if (words >= 16) {
      const repaired = new Uint8Array(rawPrefix);
      new DataView(repaired.buffer).setUint32(20, words, true);
      assertParity(`non-canonical repaired prefix ${words} words`, withChecksum(repaired));
    }
  }

  // Header/directory word flips with repaired checksum.
  for (let word = 0; word < 88; word += 1) {
    for (const mask of [0x00000001, 0x80000000, 0x01010101]) {
      assertParity(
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
    assertParity(`fuzz iter ${iter}`, buf);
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
    assertParity(`M224 gridTracks ${label}`, bytes);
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
  const rustCanon = rustEncode(nc, 1);
  assert.equal(rustCanon.status, STATUS_OK);
  assert.ok(bytesEqual(rustCanon.output, cn), 'Rust canonicalization matches JS grid extension bytes');

  // Invalid masks fail identically in JS and Rust.
  const negativeMasks = [
    ['unknown bit5 (old templateAreas slot)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x20; })],
    ['unknown bit6 (old area slot)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x40; })],
    ['derived autoColumns bit without payload (non-canonical)', mutateWords(baseNc, (w) => { w[gridMaskWord] = 0x07 | 0x08; })],
    ['derived autoRows bit without payload (canonical)', mutateWords(baseCn, (w) => { w[gridMaskWord] = 0x07 | 0x10; })],
    ['canonical mask missing base flags bit', mutateWords(cn, (w) => { w[gridMaskWord] = 0x03; })],
    ['canonical mask missing derived autoColumns bit', mutateWords(cn, (w) => { w[gridMaskWord] = 0x07 | 0x10; })],
  ];
  for (const [label, bytes] of negativeMasks) {
    assertParity(`M224 gridTracks ${label}`, bytes);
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
    assertParity(`M224 gridTracks truncated row (${shortBy} words short)`, withChecksum(cut));
  }
});
