#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CORE_FUNCTION_EXPORTS = Object.freeze([
  'air_core_abi_version',
  'air_core_capabilities',
]);
export const REQUIRED_LINKER_EXPORTS = Object.freeze(['memory', '__data_end', '__heap_base']);
export const EXPECTED_ABI_VERSION = 1;
export const EXPECTED_BOOTSTRAP_CAPABILITIES = 0;
// Canonical capability mapping (M102/M110/M113/M114/M99 majority):
// bit0 RESERVED (must be 0), bit1 LAYOUT=0x02, bit2 STYLE=0x04,
// bit3 RENDER_PLAN=0x08, bit4 FONT=0x10, bit5 SHARED_MEMORY=0x20,
// bit6 ZERO_COPY_ARENA=0x40; KNOWN_MASK = 0x7e (bits 1..6).
export const CAP_RESERVED_BIT0 = 0x01;
export const CAP_LAYOUT = 0x02;
export const CAP_STYLE = 0x04;
export const CAP_RENDER_PLAN = 0x08;
export const CAP_FONT = 0x10;
export const CAP_SHARED_MEMORY = 0x20;
export const CAP_ZERO_COPY_ARENA = 0x40;
export const KNOWN_CAPABILITIES = 0x7e;

const EXPORT_KINDS = ['function', 'table', 'memory', 'global', 'tag'];

function fail(message) {
  throw new Error(message);
}

function readU32Leb(bytes, cursor) {
  let result = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (cursor.offset >= bytes.length) fail('truncated u32 leb128');
    const byte = bytes[cursor.offset++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return result >>> 0;
    shift += 7;
  }
  fail('u32 leb128 exceeds 5 bytes');
}

function readName(bytes, cursor) {
  const length = readU32Leb(bytes, cursor);
  if (cursor.offset + length > bytes.length) fail('truncated name');
  const value = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + cursor.offset,
    length,
  ).toString('utf8');
  cursor.offset += length;
  return value;
}

function skipLimits(bytes, cursor) {
  const flags = readU32Leb(bytes, cursor);
  if (flags > 7) fail(`unsupported limits flags ${flags}`);
  if ((flags & 4) !== 0) {
    readU32Leb(bytes, cursor);
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) {
      readU32Leb(bytes, cursor);
      readU32Leb(bytes, cursor);
    }
  } else {
    readU32Leb(bytes, cursor);
    if ((flags & 1) !== 0) readU32Leb(bytes, cursor);
  }
}

export function parseWasmModule(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8) fail('truncated wasm header');
  for (const [index, expected] of [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].entries()) {
    if (bytes[index] !== expected) fail(`bad wasm header byte at ${index}`);
  }
  const cursor = { offset: 8 };
  const imports = [];
  const exports = [];
  const sections = [];
  while (cursor.offset < bytes.length) {
    const id = bytes[cursor.offset++];
    const size = readU32Leb(bytes, cursor);
    const end = cursor.offset + size;
    if (end > bytes.length) fail(`section ${id} overruns module`);
    sections.push(id);
    if (id === 2) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const module = readName(bytes, cursor);
        const field = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated import kind');
        const kind = bytes[cursor.offset++];
        if (kind === 0) {
          readU32Leb(bytes, cursor);
        } else if (kind === 1) {
          cursor.offset += 1;
          skipLimits(bytes, cursor);
        } else if (kind === 2) {
          skipLimits(bytes, cursor);
        } else if (kind === 3) {
          cursor.offset += 2;
        } else if (kind === 4) {
          cursor.offset += 1;
          readU32Leb(bytes, cursor);
        } else {
          fail(`unknown import kind ${kind}`);
        }
        imports.push({ module, field, kind });
      }
    } else if (id === 7) {
      const count = readU32Leb(bytes, cursor);
      for (let i = 0; i < count; i++) {
        const name = readName(bytes, cursor);
        if (cursor.offset >= bytes.length) fail('truncated export kind');
        const kind = bytes[cursor.offset++];
        const index = readU32Leb(bytes, cursor);
        exports.push({
          name,
          kind,
          kindName: EXPORT_KINDS[kind] ?? `unknown(${kind})`,
          index,
        });
      }
    }
    cursor.offset = end;
  }
  return { bytes, imports, exports, sections };
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyCoreWasm(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const parsed = parseWasmModule(bytes);
  if (parsed.imports.length !== 0) {
    fail(`expected 0 imports, got ${parsed.imports.length}`);
  }
  const exportNames = parsed.exports.map((entry) => entry.name);
  if (new Set(exportNames).size !== exportNames.length) fail('duplicate export names');
  const memories = parsed.exports.filter((entry) => entry.kind === 2);
  if (memories.length !== 1 || memories[0].name !== 'memory') {
    fail(
      `expected exactly one memory export named "memory", got ${memories.map((m) => m.name).join(', ') || 'none'}`,
    );
  }
  const globals = parsed.exports.filter((entry) => entry.kind === 3).map((entry) => entry.name);
  for (const required of ['__data_end', '__heap_base']) {
    if (!globals.includes(required)) fail(`missing linker global export ${required}`);
  }
  const expectedFunctions = [...(options.expectedFunctions ?? CORE_FUNCTION_EXPORTS)].sort();
  const actualFunctions = parsed.exports
    .filter((entry) => entry.kind === 0)
    .map((entry) => entry.name)
    .sort();
  if (JSON.stringify(actualFunctions) !== JSON.stringify(expectedFunctions)) {
    fail(
      `function export mismatch: expected [${expectedFunctions.join(', ')}], got [${actualFunctions.join(', ')}]`,
    );
  }
  let instance;
  try {
    instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  } catch (error) {
    fail(`instantiation failed: ${error.message}`);
  }
  const exports = instance.exports;
  const abiVersion = exports.air_core_abi_version();
  if (abiVersion !== EXPECTED_ABI_VERSION) {
    fail(`air_core_abi_version()=${abiVersion}, expected ${EXPECTED_ABI_VERSION}`);
  }
  const capabilities = exports.air_core_capabilities();
  const expectedCapabilities =
    options.expectedCapabilities ?? EXPECTED_BOOTSTRAP_CAPABILITIES;
  if (capabilities !== expectedCapabilities) {
    fail(
      `air_core_capabilities()=${capabilities}, expected ${expectedCapabilities}`,
    );
  }
  if ((capabilities & CAP_RESERVED_BIT0) !== 0) {
    fail(`air_core_capabilities()=${capabilities} sets reserved bit 0`);
  }
  if ((capabilities & ~KNOWN_CAPABILITIES) !== 0) {
    fail(
      `air_core_capabilities()=${capabilities} sets bits outside KNOWN_CAPABILITIES (0x${KNOWN_CAPABILITIES.toString(16)})`,
    );
  }
  return {
    size: bytes.length,
    sha256: sha256Hex(bytes),
    imports: parsed.imports.length,
    memories: memories.length,
    globals,
    functions: actualFunctions,
    exports: parsed.exports.map((entry) => `${entry.name}:${entry.kindName}`),
    abiVersion,
    capabilities,
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST = path.resolve(HERE, '..', 'dist', 'audit_core.wasm');

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_DIST;
    const summary = verifyCoreWasm(readFileSync(target));
    console.log(JSON.stringify({ path: target, ...summary }, null, 2));
  } catch (error) {
    console.error(`[audit-core verify] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
