// M115: dist-v5 linker-global strip pin.
// Asserts both at the raw section-7 byte level and at runtime
// (WebAssembly.Module.exports) that the committed unified core carries
// 298 exports = 297 functions + 1 memory, 0 global exports, 0 imports,
// and that the skewY parse_transform arm returns the spec shear matrix
// through the real value core adapter.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const DIST_V5_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const EXPORT_KINDS = ['function', 'table', 'memory', 'global', 'tag'];

function readUleb(bytes, cursor) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 5; i += 1) {
    assert.ok(cursor.offset < bytes.length, 'truncated uleb128');
    const byte = bytes[cursor.offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value >>> 0;
    shift += 7;
  }
  throw new Error('uleb128 exceeds 5 bytes');
}

function parseExportSectionEntries(bytes) {
  const cursor = { offset: 8 };
  let found = null;
  while (cursor.offset < bytes.length) {
    const id = bytes[cursor.offset++];
    const size = readUleb(bytes, cursor);
    const end = cursor.offset + size;
    assert.ok(end <= bytes.length, `section ${id} overruns module`);
    if (id === 7) {
      assert.equal(found, null, 'duplicate export section');
      const count = readUleb(bytes, cursor);
      const entries = [];
      for (let i = 0; i < count; i += 1) {
        const nameLen = readUleb(bytes, cursor);
        const name = Buffer.from(bytes.buffer, bytes.byteOffset + cursor.offset, nameLen).toString('utf8');
        cursor.offset += nameLen;
        const kind = bytes[cursor.offset++];
        const index = readUleb(bytes, cursor);
        entries.push({ name, kind, kindName: EXPORT_KINDS[kind] ?? `unknown(${kind})`, index });
      }
      assert.equal(cursor.offset, end, 'export section trailing bytes');
      found = entries;
    }
    cursor.offset = end;
  }
  assert.ok(found !== null, 'wasm module has no export section');
  return found;
}

test('M115 dist-v5 raw section 7: no global export entries, 297 functions + 1 memory', () => {
  const bytes = fs.readFileSync(DIST_V5_WASM);
  const entries = parseExportSectionEntries(bytes);
  const globals = entries.filter((entry) => entry.kind === 3);
  assert.deepEqual(globals, [], 'export section must contain no kind===3 (global) entries');
  assert.equal(entries.some((entry) => entry.name === '__data_end'), false);
  assert.equal(entries.some((entry) => entry.name === '__heap_base'), false);
  assert.equal(entries.length, 298, 'raw export section entry count');
  assert.equal(entries.filter((entry) => entry.kind === 0).length, 297);
  assert.equal(entries.filter((entry) => entry.kind === 2).length, 1);
  assert.equal(entries.filter((entry) => entry.kind === 2)[0].name, 'memory');
});

test('M115 dist-v5 runtime surface: 298 exports = 297 functions + memory, 0 globals, 0 imports', () => {
  const bytes = fs.readFileSync(DIST_V5_WASM);
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  assert.equal(imports.length, 0, '0 imports');
  assert.equal(exports.length, 298, 'total exports');
  assert.equal(exports.filter((entry) => entry.kind === 'global').length, 0, '0 global exports');
  assert.equal(exports.filter((entry) => entry.kind === 'function').length, 297, '297 functions');
  const memories = exports.filter((entry) => entry.kind === 'memory');
  assert.equal(memories.length, 1, 'exactly 1 memory');
  assert.equal(memories[0].name, 'memory');

  const instance = new WebAssembly.Instance(module, {});
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(instance.exports.air_core_capabilities() >>> 0, 0x7ffffffe);
});

test('M115 skewY parse_transform through value core adapter: spec shear matrices', () => {
  const bytes = fs.readFileSync(DIST_V5_WASM);
  const exports = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
  const value = createValueCoreAdapter({ exports, memory: exports.memory });
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } };
  const close = (actual, expected, label) => {
    assert.equal(actual.length, expected.length, `${label}: length`);
    for (let i = 0; i < expected.length; i += 1) {
      assert.ok(Math.abs(actual[i] - expected[i]) <= 1e-4, `${label}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
    }
  };
  close(value.parseTransform('skewY(45deg)', ctx), [1, 1, 0, 1, 0, 0], 'skewY(45deg)');
  close(
    value.parseTransform('skewY(30deg)', ctx),
    [1, Math.tan((30 * Math.PI) / 180), 0, 1, 0, 0],
    'skewY(30deg)',
  );
  close(
    value.parseTransform('skewX(30deg)', ctx),
    [1, 0, Math.tan((30 * Math.PI) / 180), 1, 0, 0],
    'skewX(30deg)',
  );
});
