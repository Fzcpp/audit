/**
 * Node driver for the committed `audit_svg_kernel.wasm` (M202): loads the
 * standalone cdylib through raw `WebAssembly` (no runtime wiring, no host
 * imports) and exposes the 9 `air_svg_*` exports over the SVG1 word stream.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

export const WASM_PATH = join(
  HERE, '..', '..', 'crates', 'audit-svg-kernel', 'dist', 'audit_svg_kernel.wasm',
);
export const wasmBytes = readFileSync(WASM_PATH);
export const wasmModule = new WebAssembly.Module(wasmBytes);
export const wasmExports = new WebAssembly.Instance(wasmModule, {}).exports;

export const ABI_VERSION = 1;
export const CAP_SVG = 0x200;
export const SVG1_MAGIC = 0x31475653;
export const STATUS_OK = 0;
export const STATUS_BAD_HANDLE = 1;
export const STATUS_INVALID_ARGUMENT = 2;
export const STATUS_BAD_POINTER = 3;
export const STATUS_INPUT_NOT_SET = 4;

export const EXPECTED_FUNCTION_EXPORTS = [
  'air_svg_abi_version',
  'air_svg_input_ensure',
  'air_svg_last_status',
  'air_svg_output_len',
  'air_svg_output_ptr',
  'air_svg_serialize',
  'air_svg_session_free',
  'air_svg_session_new',
  'air_svg_set_input',
];

export const EXPECTED_ALL_EXPORTS = [
  ...EXPECTED_FUNCTION_EXPORTS,
  'memory',
  '__data_end',
  '__heap_base',
].sort();

/** Typed SVG1 decode error codes (`crates/audit-svg-kernel/src/svg1.rs`). */
export const SVG1_ERROR = {
  BAD_MAGIC: 100,
  UNSUPPORTED_VERSION: 101,
  UNKNOWN_FLAGS: 102,
  TRUNCATED_HEADER: 103,
  TOTAL_WORDS_MISMATCH: 104,
  RESERVED_WORD_NON_ZERO: 105,
  OPTION_FIELD_INCONSISTENT: 106,
  SECTION_OUT_OF_BOUNDS: 107,
  SECTION_OVERLAP: 108,
  GAP_WORD_NON_ZERO: 109,
  STRING_POOL_SIZE_MISMATCH: 110,
  STRING_POOL_PADDING_NON_ZERO: 111,
  INVALID_UTF8: 112,
  DUPLICATE_STRING: 113,
  STRING_POOL_TOO_LARGE: 114,
  NODE_COUNT_INVALID: 115,
  NODE_ROW_INVALID: 116,
  ROOT_INVALID: 117,
  CHILD_LINK_INVALID: 118,
  ATTR_ROW_INVALID: 119,
  STYLE_ROW_INVALID: 120,
  CUSTOM_ROW_INVALID: 121,
  TREE_TOO_DEEP: 122,
  INPUT_TOO_LARGE: 123,
};

/** Serializer option error codes. */
export const OPTION_ERROR = {
  INVALID_WIDTH_OPTION: 200,
  INVALID_HEIGHT_OPTION: 201,
  INVALID_COLOR_OPTION: 202,
  INVALID_OVERRIDE_COLOR_OPTION: 203,
};

export const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function newSession() {
  return wasmExports.air_svg_session_new();
}

export function freeSession(handle) {
  return wasmExports.air_svg_session_free(handle);
}

/** Stage a word array into linear memory and return its pointer (0 on failure). */
export function stageWords(words) {
  const byteLen = words.length * 4;
  if (byteLen === 0) return 0;
  const ptr = wasmExports.air_svg_input_ensure(byteLen);
  if (ptr === 0) return 0;
  const view = new DataView(wasmExports.memory.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(ptr + i * 4, words[i] >>> 0, true);
  return ptr;
}

export function readOutput(handle) {
  const len = wasmExports.air_svg_output_len(handle);
  if (len === 0) return { bytes: new Uint8Array(0), ptr: wasmExports.air_svg_output_ptr(handle) };
  const ptr = wasmExports.air_svg_output_ptr(handle);
  if (ptr === 0) throw new Error('air_svg_output_ptr returned null with non-zero length');
  return { bytes: new Uint8Array(wasmExports.memory.buffer, ptr, len).slice(), ptr };
}

/** set_input + serialize one word stream in a fresh session. */
export function runRust(words) {
  const handle = newSession();
  if (handle === 0) throw new Error('air_svg_session_new returned 0');
  try {
    const ptr = stageWords(words);
    const setStatus = wasmExports.air_svg_set_input(handle, ptr, words.length);
    const setLastStatus = wasmExports.air_svg_last_status(handle);
    let serializeStatus = null;
    let lastStatus = setLastStatus;
    let bytes = new Uint8Array(0);
    let text = null;
    if (setStatus === STATUS_OK) {
      serializeStatus = wasmExports.air_svg_serialize(handle);
      lastStatus = wasmExports.air_svg_last_status(handle);
      if (serializeStatus === STATUS_OK) {
        bytes = readOutput(handle).bytes;
        text = textDecoder.decode(bytes);
      }
    }
    return { setStatus, setLastStatus, serializeStatus, lastStatus, bytes, text };
  } finally {
    freeSession(handle);
  }
}
