/**
 * Node harness for the VNODE-1a selector parser wasm surface carried by the
 * unified core (`crates/audit-core/dist-v5/audit_core.wasm`; the retired
 * standalone `dist-selector` / `dist-selector-query` style-kernel artifacts
 * are gone, ADR-033).
 *
 * Staging follows the style kernel ABI: UTF-8 selector text is written into
 * the shared `audit-arena` Style slot via `air_style_input_ensure`, then
 * `air_style_selector_parse(ptr, len, dialect)` returns 0 (ok) or a parse
 * error status. Success exposes the deterministic CSP1 program bytes; failure
 * exposes the error code / UTF-16 position / UTF-16LE message. Test-only
 * helper (reads the wasm file through node:fs).
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

export const SELECTOR_WASM_PATH = fileURLToPath(
  new URL(`../../${CORE_WASM_RELATIVE_PATH}`, import.meta.url),
);

export const DIALECT_STYLE = 0;
export const DIALECT_QUERY = 1;
export const NO_POSITION = 0xffffffff;

let cachedInstance = null;

export function loadSelectorWasmBytes() {
  return new Uint8Array(readFileSync(SELECTOR_WASM_PATH));
}

export async function instantiateSelectorKernel() {
  if (cachedInstance) return cachedInstance;
  const bytes = loadSelectorWasmBytes();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  cachedInstance = instance;
  return instance;
}

const encoder = new TextEncoder();

/** Decode a UTF-16LE byte buffer (from the wasm error message getter). */
export function decodeUtf16Le(bytes) {
  const units = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) units.push(bytes[i] | (bytes[i + 1] << 8));
  let out = '';
  for (let i = 0; i < units.length; i += 4096) {
    out += String.fromCharCode(...units.slice(i, i + 4096));
  }
  return out;
}

/**
 * Parse selector text through the Rust selector parser.
 * @param {WebAssembly.Exports} exports
 * @param {string} text
 * @param {number} dialect DIALECT_STYLE | DIALECT_QUERY
 * @returns {{ok:true,status:0,program:Uint8Array}|{ok:false,status:number,errorCode:number,errorPosition:number,errorMessage:string}}
 */
export function parseSelectorWithRust(exports, text, dialect) {
  const input = encoder.encode(text);
  const ptr = exports.air_style_input_ensure(input.length);
  if (input.length > 0 && ptr === 0) {
    throw new Error(`air_style_input_ensure(${input.length}) returned 0`);
  }
  if (input.length > 0) {
    new Uint8Array(exports.memory.buffer, ptr, input.length).set(input);
  }
  const status = exports.air_style_selector_parse(ptr, input.length, dialect) >>> 0;
  if (status === 0) {
    const programPtr = exports.air_style_selector_program_ptr() >>> 0;
    const programLen = exports.air_style_selector_program_len() >>> 0;
    const program = programLen > 0
      ? new Uint8Array(exports.memory.buffer, programPtr, programLen).slice()
      : new Uint8Array(0);
    return { ok: true, status, program };
  }
  const errorCode = exports.air_style_selector_error_code() >>> 0;
  const errorPosition = exports.air_style_selector_error_position() >>> 0;
  const msgPtr = exports.air_style_selector_error_message_ptr() >>> 0;
  const msgLen = exports.air_style_selector_error_message_len() >>> 0;
  let errorMessage = '';
  if (msgPtr !== 0 && msgLen > 0) {
    const msgBytes = new Uint8Array(exports.memory.buffer, msgPtr, msgLen).slice();
    errorMessage = decodeUtf16Le(msgBytes);
  }
  return { ok: false, status, errorCode, errorPosition, errorMessage };
}
