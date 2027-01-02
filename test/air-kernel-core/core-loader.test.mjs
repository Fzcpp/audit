import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_ABI_PROFILES,
  CORE_ABI_VERSION,
  CORE_ABI_VERSION_V5,
  CORE_ANIM_EXPORTS,
  CORE_ARENA_EXPORTS,
  CORE_CAPABILITY_BITS,
  CORE_CAPABILITY_BITS_V5,
  CORE_CORE_EXPORTS,
  CORE_FONT_EXPORTS,
  CORE_FONT_EXPORTS_V5,
  CORE_FUNCTION_EXPORTS,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_HIT_EXPORTS,
  CORE_LAYOUT_EXPORTS,
  CORE_LAYOUT_EXPORTS_V5,
  CORE_LOADER_ERROR,
  CORE_MEMORY_EXPORT,
  CORE_NAMESPACE_CAPABILITY,
  CORE_NAMESPACE_CAPABILITY_V5,
  CORE_NAMESPACE_EXPORTS,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_RENDER_EXPORTS,
  CORE_RENDER_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS,
  CORE_REQUIRED_EXPORTS_V5,
  CORE_STYLE_EXPORTS,
  CORE_STYLE_EXPORTS_V5,
  CORE_SVG_EXPORTS,
  CORE_SVG_EXPORTS_V5,
  CORE_WASM_RELATIVE_PATH,
  CORE_WASM_RELATIVE_PATH_V5,
  CoreLoaderError,
  loadCoreWasm,
  loadCoreWasmAsync,
  resolveCoreAbiProfile,
  resolveCoreAbiProfiles,
  validateCoreCapabilities,
  validateCoreExports,
  validateCoreModule,
} from '../../src/air-kernel-core/core-loader.mjs';

const SRC_URL = new URL('../../src/air-kernel-core/core-loader.mjs', import.meta.url);
const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const ABI5_CAPS = 0x7ffffffe;

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

const V5_BYTES = readBytes(DIST_V5_URL);

// ---------------------------------------------------------------------------
// Synthetic wasm builder (ABI 5 function export list; defaults are ABI 5, and
// abiVersion/capabilities/omitExports override them for negative probes)
// ---------------------------------------------------------------------------

function uleb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function sleb(value) {
  const out = [];
  let v = value | 0;
  for (;;) {
    const byte = v & 0x7f;
    v >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
  return out;
}

function wasmSection(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

const UTF8 = new TextEncoder();

function buildCoreWasm(options = {}) {
  const {
    abiVersion = 5,
    capabilities = ABI5_CAPS,
    omitExports = [],
    memoryCount = 1,
    exportMemory = true,
    memoryMemoryName = CORE_MEMORY_EXPORT,
    extraMemoryExportNames = [],
    wrongKindExports = {},
    extraFunctionExports = [],
  } = options;
  const omit = new Set(omitExports);
  const wrongNames = new Set(Object.keys(wrongKindExports));
  const funcIndex = new Map(CORE_FUNCTION_EXPORTS_V5.map((name, index) => [name, index]));

  const typeSection = wasmSection(1, [1, 0x60, 0x00, 0x01, 0x7f]);
  const funcSection = wasmSection(3, [
    ...uleb(CORE_FUNCTION_EXPORTS_V5.length),
    ...new Array(CORE_FUNCTION_EXPORTS_V5.length).fill(0),
  ]);
  const memoryPayload = [...uleb(memoryCount)];
  for (let i = 0; i < memoryCount; i += 1) memoryPayload.push(0x00, 0x01);
  const memorySection = wasmSection(5, memoryPayload);

  const exportsList = [];
  if (exportMemory) exportsList.push([memoryMemoryName, 0x02, 0]);
  extraMemoryExportNames.forEach((name, index) => exportsList.push([name, 0x02, index + 1]));
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    if (omit.has(name) || wrongNames.has(name)) continue;
    exportsList.push([name, 0x00, funcIndex.get(name)]);
  }
  for (const [name, kind] of Object.entries(wrongKindExports)) exportsList.push([name, kind, 0]);
  for (const extra of extraFunctionExports) {
    const name = typeof extra === 'string' ? extra : extra.name;
    const index = typeof extra === 'string' ? 0 : (extra.index || 0);
    exportsList.push([name, 0x00, index]);
  }
  exportsList.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const exportPayload = [...uleb(exportsList.length)];
  for (const [name, kind, index] of exportsList) {
    const nameBytes = Array.from(UTF8.encode(name));
    exportPayload.push(...uleb(nameBytes.length), ...nameBytes, kind, ...uleb(index));
  }
  const exportSection = wasmSection(7, exportPayload);

  const bodies = CORE_FUNCTION_EXPORTS_V5.map((name) => {
    let constant = 0;
    if (name === 'air_core_abi_version') constant = abiVersion;
    else if (name === 'air_core_capabilities') constant = capabilities;
    const body = [0x00, 0x41, ...sleb(constant), 0x0b];
    return [...uleb(body.length), ...body];
  });
  const codeSection = wasmSection(10, [...uleb(bodies.length), ...bodies.flat()]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...funcSection,
    ...memorySection,
    ...exportSection,
    ...codeSection,
  ]);
}

// Minimal single-function wasm returning an i32 constant (used to probe ABI
// and capability handling on real compiled modules with tiny bodies).
function buildProbeWasm(exportName, value, { includeMemory = true } = {}) {
  const nameBytes = Array.from(UTF8.encode(exportName));
  const typeSection = wasmSection(1, [1, 0x60, 0x00, 0x01, 0x7f]);
  const funcSection = wasmSection(3, [1, 0x00]);
  const memorySection = includeMemory ? wasmSection(5, [1, 0x00, 0x01]) : [];
  const exportsPayload = includeMemory
    ? [2, ...uleb(nameBytes.length), ...nameBytes, 0x00, 0x00, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00]
    : [1, ...uleb(nameBytes.length), ...nameBytes, 0x00, 0x00];
  const exportSection = wasmSection(7, exportsPayload);
  const body = [0x00, 0x41, ...sleb(value), 0x0b];
  const codeSection = wasmSection(10, [1, ...uleb(body.length), ...body]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...funcSection,
    ...memorySection,
    ...exportSection,
    ...codeSection,
  ]);
}

// ---------------------------------------------------------------------------
// Mock export objects (no Node APIs in the loader; mocks exercise the same contract)
// ---------------------------------------------------------------------------

function mockMemory() {
  return {
    buffer: new ArrayBuffer(65536),
    grow() {
      return 1;
    },
  };
}

function createMockExports(overrides = {}) {
  const exportsObj = { memory: mockMemory() };
  for (const name of CORE_FUNCTION_EXPORTS_V5) exportsObj[name] = () => 0;
  exportsObj.air_core_abi_version = () => 5;
  exportsObj.air_core_capabilities = () => ABI5_CAPS;
  Object.assign(exportsObj, overrides);
  return exportsObj;
}

function withoutKey(obj, name) {
  const copy = { ...obj };
  delete copy[name];
  return copy;
}

function captureThrow(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected function to throw');
  return null;
}

function assertLoaderError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreLoaderError, `expected CoreLoaderError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'CoreLoaderError');
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `detail check failed for ${code}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 1. Contract constants (frozen exported names, ABI 5 surface)
// ---------------------------------------------------------------------------

test('export contract: 324 ABI 5 function exports across 8 namespaces + core probes, 325 dist exports', () => {
  assert.equal(CORE_ABI_VERSION, 5);
  assert.equal(CORE_ABI_VERSION_V5, 5);
  assert.equal(CORE_MEMORY_EXPORT, 'memory');
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm');
  assert.equal(CORE_WASM_RELATIVE_PATH_V5, CORE_WASM_RELATIVE_PATH);

  assert.deepEqual(CORE_CORE_EXPORTS, ['air_core_abi_version', 'air_core_capabilities']);
  assert.equal(CORE_ARENA_EXPORTS.length, 7);
  assert.equal(CORE_LAYOUT_EXPORTS_V5.length, 54);
  assert.equal(CORE_STYLE_EXPORTS_V5.length, 104);
  assert.equal(CORE_RENDER_EXPORTS_V5.length, 101);
  assert.equal(CORE_FONT_EXPORTS_V5.length, 18);
  assert.equal(CORE_HIT_EXPORTS.length, 11);
  assert.equal(CORE_SVG_EXPORTS_V5.length, 15);
  assert.equal(CORE_ANIM_EXPORTS.length, 12);

  // Unversioned names are the ABI 5 surface.
  assert.equal(CORE_LAYOUT_EXPORTS, CORE_LAYOUT_EXPORTS_V5);
  assert.equal(CORE_STYLE_EXPORTS, CORE_STYLE_EXPORTS_V5);
  assert.equal(CORE_RENDER_EXPORTS, CORE_RENDER_EXPORTS_V5);
  assert.equal(CORE_FONT_EXPORTS, CORE_FONT_EXPORTS_V5);
  assert.equal(CORE_SVG_EXPORTS, CORE_SVG_EXPORTS_V5);
  assert.equal(CORE_NAMESPACE_EXPORTS, CORE_NAMESPACE_EXPORTS_V5);
  assert.equal(CORE_FUNCTION_EXPORTS, CORE_FUNCTION_EXPORTS_V5);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT, CORE_FUNCTION_EXPORT_COUNT_V5);
  assert.equal(CORE_REQUIRED_EXPORTS, CORE_REQUIRED_EXPORTS_V5);
  assert.equal(CORE_CAPABILITY_BITS, CORE_CAPABILITY_BITS_V5);
  assert.equal(CORE_NAMESPACE_CAPABILITY, CORE_NAMESPACE_CAPABILITY_V5);

  assert.equal(CORE_FUNCTION_EXPORT_COUNT, 324);
  assert.equal(CORE_FUNCTION_EXPORTS.length, 324);
  assert.equal(CORE_REQUIRED_EXPORTS.length, 325);
  assert.equal(CORE_REQUIRED_EXPORTS[324], 'memory');
  assert.deepEqual(Object.keys(CORE_NAMESPACE_EXPORTS).sort(), [
    'anim', 'arena', 'font', 'hit', 'layout', 'render', 'style', 'svg',
  ]);
  for (const [ns, list] of Object.entries(CORE_NAMESPACE_EXPORTS)) {
    assert.ok(Object.isFrozen(list), `${ns} list frozen`);
    assert.ok(Object.isFrozen(CORE_NAMESPACE_EXPORTS));
  }
  assert.deepEqual([...CORE_FUNCTION_EXPORTS], [
    ...CORE_CORE_EXPORTS,
    ...CORE_ARENA_EXPORTS,
    ...CORE_LAYOUT_EXPORTS_V5,
    ...CORE_STYLE_EXPORTS_V5,
    ...CORE_RENDER_EXPORTS_V5,
    ...CORE_FONT_EXPORTS_V5,
    ...CORE_HIT_EXPORTS,
    ...CORE_SVG_EXPORTS_V5,
    ...CORE_ANIM_EXPORTS,
  ]);

  const all = new Set(CORE_FUNCTION_EXPORTS);
  assert.equal(all.size, 324);
  for (const name of CORE_LAYOUT_EXPORTS) assert.ok(name.startsWith('air_layout_'), name);
  for (const name of CORE_STYLE_EXPORTS) assert.ok(name.startsWith('air_style_'), name);
  for (const name of CORE_RENDER_EXPORTS) assert.ok(name.startsWith('air_render_'), name);
  for (const name of CORE_FONT_EXPORTS) assert.ok(name.startsWith('fs_'), name);
  for (const name of CORE_HIT_EXPORTS) assert.ok(name.startsWith('air_hit_'), name);
  for (const name of CORE_SVG_EXPORTS) assert.ok(name.startsWith('air_svg_'), name);
  for (const name of CORE_ANIM_EXPORTS) assert.ok(name.startsWith('air_anim_'), name);
  for (const name of CORE_ARENA_EXPORTS) assert.ok(name.startsWith('air_arena_'), name);

  for (const list of [
    CORE_CORE_EXPORTS,
    CORE_ARENA_EXPORTS,
    CORE_LAYOUT_EXPORTS,
    CORE_STYLE_EXPORTS,
    CORE_RENDER_EXPORTS,
    CORE_FONT_EXPORTS,
    CORE_HIT_EXPORTS,
    CORE_SVG_EXPORTS,
    CORE_ANIM_EXPORTS,
    CORE_FUNCTION_EXPORTS,
    CORE_REQUIRED_EXPORTS,
    CORE_CAPABILITY_BITS,
    CORE_NAMESPACE_CAPABILITY,
    CORE_LOADER_ERROR,
    CORE_ABI_PROFILES,
    CORE_ABI_PROFILES[5],
  ]) {
    assert.ok(Object.isFrozen(list));
  }

  assert.deepEqual(Object.keys(CORE_ABI_PROFILES), ['5']);
  assert.equal(CORE_ABI_PROFILES[5].abi, 5);
  assert.equal(CORE_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(CORE_ABI_PROFILES[5].functionExportCount, 324);
  assert.equal(CORE_ABI_PROFILES[5].optionalFunctionExportCount, 0);
  assert.equal(CORE_ABI_PROFILES[5].wasmRelativePath, CORE_WASM_RELATIVE_PATH);
  assert.equal(resolveCoreAbiProfile(undefined), CORE_ABI_PROFILES[5]);
  assert.equal(resolveCoreAbiProfile(null), CORE_ABI_PROFILES[5]);
  assert.equal(resolveCoreAbiProfile(5), CORE_ABI_PROFILES[5]);
  assert.deepEqual(resolveCoreAbiProfiles(undefined), [CORE_ABI_PROFILES[5]]);
  assert.deepEqual(resolveCoreAbiProfiles([5, 5]), [CORE_ABI_PROFILES[5]]);
});

test('ABI 5 contract matches the committed crates/audit-core/dist/audit_core.wasm export table', () => {
  const module = new WebAssembly.Module(V5_BYTES);
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'dist must have 0 imports');
  const entries = WebAssembly.Module.exports(module);
  assert.equal(entries.length, 325);
  const nonFunctions = entries
    .filter((entry) => entry.kind !== 'function')
    .map((entry) => `${entry.name}:${entry.kind}`)
    .sort();
  assert.deepEqual(nonFunctions, ['memory:memory']);
  const fnNames = entries.filter((entry) => entry.kind === 'function').map((entry) => entry.name);
  assert.equal(fnNames.length, 324);
  assert.equal(new Set(fnNames).size, 324);
  assert.deepEqual([...fnNames].sort(), [...CORE_FUNCTION_EXPORTS_V5].sort());
  assert.deepEqual([...CORE_REQUIRED_EXPORTS_V5].sort(), entries.map((entry) => entry.name).sort());

  for (const [ns, expectedList] of Object.entries(CORE_NAMESPACE_EXPORTS_V5)) {
    const prefix = ns === 'font' ? 'fs_' : `air_${ns}_`;
    const actual = fnNames.filter((name) => name.startsWith(prefix)).sort();
    assert.deepEqual(actual, [...expectedList].sort(), `${ns} export list drifted from dist`);
  }

  const loaded = loadCoreWasm({ wasmBytes: V5_BYTES });
  assert.equal(loaded.exports.air_core_abi_version(), 5);
  assert.equal(loaded.exports.air_core_capabilities(), ABI5_CAPS);
  assert.equal(loaded.capabilities, ABI5_CAPS);
  assert.equal(loaded.memory, loaded.exports.memory);
  assert.equal(loaded.memory.buffer.byteLength / 65536, 20);
});

test('capability bit constants pin the ABI 5 layout (bits 1..30 known mask 0x7ffffffe)', () => {
  assert.equal(CORE_CAPABILITY_BITS.RESERVED, 1);
  assert.equal(CORE_CAPABILITY_BITS.LAYOUT, 2);
  assert.equal(CORE_CAPABILITY_BITS.STYLE, 4);
  assert.equal(CORE_CAPABILITY_BITS.RENDER, 8);
  assert.equal(CORE_CAPABILITY_BITS.FONT, 16);
  assert.equal(CORE_CAPABILITY_BITS.SHARED_MEMORY, 32);
  assert.equal(CORE_CAPABILITY_BITS.ZERO_COPY_ARENA, 64);
  assert.equal(CORE_CAPABILITY_BITS.TEXT, 0x80);
  assert.equal(CORE_CAPABILITY_BITS.HIT_TEST, 0x100);
  assert.equal(CORE_CAPABILITY_BITS.SVG, 0x200);
  assert.equal(CORE_CAPABILITY_BITS.ANIM, 0x400);
  assert.equal(CORE_CAPABILITY_BITS.ARENA_HANDOFF, 0x1000);
  assert.equal(CORE_CAPABILITY_BITS.STYLE_INLINE_PARSE, 0x40000000);
  assert.equal(CORE_CAPABILITY_BITS.KNOWN_MASK, 0x7ffffffe);
  assert.deepEqual(CORE_NAMESPACE_CAPABILITY, {
    layout: 2,
    style: 4,
    render: 8,
    font: 16,
    hit: 0x100,
    svg: 0x200,
    anim: 0x400,
    arena: 0x1000,
  });
  assert.equal(
    Object.values(CORE_NAMESPACE_CAPABILITY).reduce((acc, bit) => acc | bit, 0),
    0x171e,
  );
});

// ---------------------------------------------------------------------------
// 2. Capability mask validation + retired ABI 1-4 profile rejection
// ---------------------------------------------------------------------------

test('validateCoreCapabilities accepts valid ABI 5 masks (bit 0 clear, within 0x7ffffffe)', () => {
  for (const mask of [0, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x1e, 0x3e, 0x7e, 0xffe, 0x1ffe, 0x7ffe, 0x171e, 0x40000000, 0x7ffffffe]) {
    assert.equal(validateCoreCapabilities(mask), mask);
    assert.equal(validateCoreCapabilities(mask, { abi: 5 }), mask);
    assert.equal(validateCoreCapabilities(mask, { abi: [5] }), mask);
  }
});

test('validateCoreCapabilities rejects reserved bit, bits above 30, retired abi options and non-uint32 values', () => {
  const invalidValues = [
    0x01,
    0x03,
    0x7fffffff,
    0x80000000,
    0x80000002,
    0xffffffff,
    -1,
    -2,
    2.5,
    NaN,
    Infinity,
    -Infinity,
    0x100000000,
    '126',
    '0x7ffffffe',
    null,
    undefined,
    true,
    2n,
    [0x7ffffffe],
    { mask: 0x7ffffffe },
  ];
  for (const value of invalidValues) {
    assertLoaderError(
      () => validateCoreCapabilities(value),
      CORE_LOADER_ERROR.INVALID_CAPABILITIES,
      (err) => Object.is(err.capabilities, value),
    );
  }
  assertLoaderError(
    () => validateCoreCapabilities(0x01),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.reservedBit === true,
  );
  assertLoaderError(
    () => validateCoreCapabilities(0x80000000),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.unknownBits === 0x80000000,
  );

  for (const abi of [1, 2, 3, 4, 0, 6, '5', [1], [5, 2], []]) {
    assertLoaderError(
      () => validateCoreCapabilities(ABI5_CAPS, { abi }),
      CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
    assertLoaderError(() => resolveCoreAbiProfile(abi), CORE_LOADER_ERROR.INVALID_OPTIONS);
    assertLoaderError(() => resolveCoreAbiProfiles(abi), CORE_LOADER_ERROR.INVALID_OPTIONS);
  }
});

test('retired ABI 1, 2, 3 and 4 values fail closed with CoreLoaderError INVALID_OPTIONS on every entry point', async () => {
  const syntheticLegacy = new Map([[1, 0x7e], [2, 0xffe], [3, 0x1ffe], [4, 0x7ffe]]);
  for (const [abi, mask] of syntheticLegacy) {
    const legacyBytes = buildCoreWasm({ abiVersion: abi, capabilities: mask });
    assertLoaderError(() => loadCoreWasm({ wasmBytes: legacyBytes, abi }), CORE_LOADER_ERROR.INVALID_OPTIONS);
    await assert.rejects(
      loadCoreWasmAsync({ wasmBytes: legacyBytes, abi }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
    assertLoaderError(
      () => validateCoreModule(new WebAssembly.Module(legacyBytes), { abi }),
      CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
    assertLoaderError(
      () => validateCoreExports(createMockExports({ air_core_abi_version: () => abi, air_core_capabilities: () => mask }), { abi }),
      CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
    assertLoaderError(
      () => loadCoreWasm({ wasmBytes: V5_BYTES, abi: [5, abi] }),
      CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
  }
  // Without options.abi, ABI 1-4 probe words in an otherwise complete module are ABI_VERSION_MISMATCH.
  for (const [abi, mask] of syntheticLegacy) {
    const legacyBytes = buildCoreWasm({ abiVersion: abi, capabilities: mask });
    assertLoaderError(
      () => loadCoreWasm({ wasmBytes: legacyBytes }),
      CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
      (err) => err.abiVersion === abi && err.expected === 5,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. validateCoreExports — mock export objects
// ---------------------------------------------------------------------------

test('validateCoreExports returns { exports, memory, capabilities } for a valid ABI 5 mock exports object', () => {
  const mock = createMockExports();
  const result = validateCoreExports(mock);
  assert.equal(result.exports, mock);
  assert.equal(result.memory, mock.memory);
  assert.equal(result.capabilities, ABI5_CAPS);
  assert.deepEqual(Object.keys(result).sort(), ['capabilities', 'exports', 'memory']);
  assert.ok(!('abiVersion' in result));

  const realMemory = new WebAssembly.Memory({ initial: 1 });
  const withRealMemory = createMockExports({ memory: realMemory });
  const result2 = validateCoreExports(withRealMemory);
  assert.equal(result2.memory, realMemory);
});

test('validateCoreExports rejects every missing function export (all 324 names)', () => {
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    const broken = createMockExports();
    delete broken[name];
    assertLoaderError(
      () => validateCoreExports(broken),
      CORE_LOADER_ERROR.MISSING_EXPORT,
      (err) => JSON.stringify(err.missing) === JSON.stringify([name])
        && JSON.stringify(err.details.missing) === JSON.stringify([name]),
    );
  }
});

test('validateCoreExports rejects every non-function function export (all 324 names)', () => {
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    const broken = createMockExports({ [name]: 42 });
    assertLoaderError(
      () => validateCoreExports(broken),
      CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
      (err) => err.invalid.length === 1
        && err.invalid[0].name === name
        && /expected function, got number/.test(err.invalid[0].reason),
    );
  }
  const withUndefined = createMockExports({ fs_parse_face: undefined });
  assertLoaderError(
    () => validateCoreExports(withUndefined),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('fs_parse_face'),
  );
});

test('validateCoreExports reports both missing and invalid exports distinctly (missing first)', () => {
  const broken = createMockExports({ fs_glyph_bbox: 'nope' });
  delete broken.air_render_build;
  assertLoaderError(
    () => validateCoreExports(broken),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => JSON.stringify(err.missing) === JSON.stringify(['air_render_build']),
  );
  const onlyInvalid = createMockExports({ fs_glyph_bbox: 'nope' });
  assertLoaderError(
    () => validateCoreExports(onlyInvalid),
    CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
    (err) => err.invalid[0].name === 'fs_glyph_bbox' && /got string/.test(err.invalid[0].reason),
  );
});

test('validateCoreExports enforces exactly one memory named memory', () => {
  const missing = createMockExports();
  delete missing.memory;
  assertLoaderError(() => validateCoreExports(missing), CORE_LOADER_ERROR.MISSING_MEMORY);

  for (const badMemory of [42, 'memory', () => {}, {}, { buffer: null, grow() {} }, { buffer: {}, grow() {} }, { buffer: new ArrayBuffer(8) }]) {
    assertLoaderError(
      () => validateCoreExports(createMockExports({ memory: badMemory })),
      CORE_LOADER_ERROR.INVALID_MEMORY,
    );
  }

  assertLoaderError(
    () => validateCoreExports(createMockExports({ memory2: mockMemory() })),
    CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
    (err) => JSON.stringify(err.memories) === JSON.stringify(['memory', 'memory2']),
  );
  assertLoaderError(
    () => validateCoreExports(createMockExports({ extraMemory: new WebAssembly.Memory({ initial: 1 }) })),
    CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
    (err) => err.memories.includes('extraMemory'),
  );

  const withExtras = createMockExports({
    __data_end: { value: 1024 },
    __heap_base: { value: 2048 },
    extraMetadata: 'ok',
  });
  assert.equal(validateCoreExports(withExtras).capabilities, ABI5_CAPS);
});

test('validateCoreExports enforces air_core_abi_version === 5 (ABI 1-4 rejected)', () => {
  for (const version of [0, 1, 2, 3, 4, 6, -1, 1.5, '5', null, undefined, NaN, 0x100000001]) {
    const broken = createMockExports({ air_core_abi_version: () => version });
    assertLoaderError(
      () => validateCoreExports(broken),
      CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
      (err) => err.expected === 5
        && Object.is(err.abiVersion, version)
        && Object.is(err.details.abiVersion, version),
    );
  }
  const throwing = createMockExports({
    air_core_abi_version: () => {
      throw new Error('trap');
    },
  });
  assertLoaderError(
    () => validateCoreExports(throwing),
    CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_core_abi_version' && err.cause.message === 'trap',
  );
});

test('validateCoreExports validates air_core_capabilities fail-closed', () => {
  for (const caps of [0x7fffffff, 0x80000000, -1, 1.5, NaN, '0x7ffffffe', null, 0x100000000]) {
    assertLoaderError(
      () => validateCoreExports(createMockExports({ air_core_capabilities: () => caps })),
      CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    );
  }
  // Reserved bit 0 is rejected even when combined with ABI 1's known bits.
  assertLoaderError(
    () => validateCoreExports(createMockExports({ air_core_capabilities: () => 0x7f })),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.reservedBit === true,
  );
  for (const validCaps of [0, 0x1e, 0x7e, 0xffe, 0x1ffe, 0x7ffe, ABI5_CAPS]) {
    const ok = createMockExports({ air_core_capabilities: () => validCaps });
    assert.equal(validateCoreExports(ok).capabilities, validCaps);
  }

  const throwing = createMockExports({
    air_core_capabilities: () => {
      throw new Error('caps trap');
    },
  });
  assertLoaderError(
    () => validateCoreExports(throwing),
    CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
    (err) => err.exportName === 'air_core_capabilities',
  );
});

test('validateCoreExports rejects non-object export values', () => {
  for (const bad of [null, undefined, 42, 'exports', true, new Uint8Array(4), []]) {
    assertLoaderError(() => validateCoreExports(bad), CORE_LOADER_ERROR.INVALID_EXPORTS);
  }
});

// ---------------------------------------------------------------------------
// 4. loadCoreWasm — options and direct exports / instances
// ---------------------------------------------------------------------------

test('loadCoreWasm validates invalid options and retired abi values fail-closed', () => {
  for (const bad of [null, [], 'options', 42, true, () => {}]) {
    assertLoaderError(() => loadCoreWasm(bad), CORE_LOADER_ERROR.INVALID_OPTIONS);
  }
  const mock = createMockExports();
  assertLoaderError(() => loadCoreWasm({ exports: mock, imports: 'bad' }), CORE_LOADER_ERROR.INVALID_OPTIONS);
  assertLoaderError(() => loadCoreWasm({ exports: mock, instantiate: 'bad' }), CORE_LOADER_ERROR.INVALID_OPTIONS);
  assertLoaderError(
    () => loadCoreWasm({}),
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    (err) => err.expectedPath === CORE_WASM_RELATIVE_PATH,
  );
  assertLoaderError(() => loadCoreWasm({ exports: 42 }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  assertLoaderError(() => loadCoreWasm({ exports: new Uint8Array(8) }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  assertLoaderError(() => loadCoreWasm({ instance: {} }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  assertLoaderError(() => loadCoreWasm({ instance: { exports: 'bad' } }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);

  for (const badAbi of [1, 2, 3, 4, 0, 6, '5', [], [1], [5, 4]]) {
    assertLoaderError(() => loadCoreWasm({ wasmBytes: V5_BYTES, abi: badAbi }), CORE_LOADER_ERROR.INVALID_OPTIONS);
  }
});

test('loadCoreWasm accepts direct ABI 5 exports/instance options and validates them', () => {
  const mock = createMockExports();
  for (const key of ['exports', 'wasmExports']) {
    const result = loadCoreWasm({ [key]: mock });
    assert.equal(result.exports, mock);
    assert.equal(result.memory, mock.memory);
    assert.equal(result.capabilities, ABI5_CAPS);
  }
  for (const key of ['instance', 'wasmInstance']) {
    const result = loadCoreWasm({ [key]: { exports: mock } });
    assert.equal(result.exports, mock);
    assert.equal(result.capabilities, ABI5_CAPS);
  }
  const broken = withoutKey(mock, 'air_layout_set_tree');
  assertLoaderError(
    () => loadCoreWasm({ exports: broken }),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('air_layout_set_tree'),
  );
  for (const abi of [1, 2, 3, 4]) {
    assertLoaderError(() => loadCoreWasm({ exports: mock, abi }), CORE_LOADER_ERROR.INVALID_OPTIONS);
  }
});

// ---------------------------------------------------------------------------
// 5. Byte normalization, header guard, compile/instantiate failures
// ---------------------------------------------------------------------------

test('loadCoreWasm rejects invalid byte sources and invalid wasm headers with typed errors', () => {
  for (const bad of ['wasm-bytes', {}, { length: 8 }, 42, true, [0, 1, 2, 999], [0, 1, 2, -1], [0, 1, 2, 1.5]]) {
    assertLoaderError(() => loadCoreWasm({ wasmBytes: bad }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  }
  const validMagic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const invalidHeaders = [
    new Uint8Array(0),
    new Uint8Array([0x00, 0x61, 0x73]),
    new Uint8Array([0x01, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    new Uint8Array([0x00, 0x61, 0x73, 0x6e, 0x01, 0x00, 0x00, 0x00]),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x02, 0x00, 0x00, 0x00]),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x01, 0x00]),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x00, 0x00, 0x00, 0x01]),
    new Uint8Array(8),
  ];
  for (const bad of invalidHeaders) {
    assertLoaderError(() => loadCoreWasm({ wasmBytes: bad }), CORE_LOADER_ERROR.INVALID_BYTES);
  }
  const malformedBody = new Uint8Array([...validMagic, 0xff, 0xff, 0xff]);
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: malformedBody }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
    (err) => err.cause instanceof Error,
  );
  for (const bad of [{}, 'module', new Uint8Array(8)]) {
    assertLoaderError(() => loadCoreWasm({ wasmModule: bad }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  }
  // Minimal valid probe wasm confirms real WebAssembly compilation happens (before export-set checks).
  const probeBytes = buildProbeWasm('air_core_abi_version', 1);
  assert.ok(new WebAssembly.Module(probeBytes) instanceof WebAssembly.Module);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: probeBytes }), CORE_LOADER_ERROR.MISSING_EXPORT);
});

test('loadCoreWasm rejects non-byte explicit module/bytes source misuse', () => {
  assertLoaderError(() => loadCoreWasm({ wasmBytes: createMockExports() }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
});

// ---------------------------------------------------------------------------
// 6. Real wasm paths (synthetic 321-function ABI 5 module + committed dist)
// ---------------------------------------------------------------------------

test('loadCoreWasm loads committed dist bytes across accepted byte source shapes', () => {
  const inputs = [
    ['wasmBytes', V5_BYTES],
    ['bytes', V5_BYTES],
    ['embeddedBytes', new Uint8Array(V5_BYTES)],
    ['wasmBytes', V5_BYTES.buffer.slice(V5_BYTES.byteOffset, V5_BYTES.byteOffset + V5_BYTES.byteLength)],
    ['wasmBytes', new DataView(V5_BYTES.buffer, V5_BYTES.byteOffset, V5_BYTES.byteLength)],
    ['wasmBytes', Array.from(V5_BYTES)],
  ];
  for (const [key, value] of inputs) {
    const result = loadCoreWasm({ [key]: value, abi: 5 });
    assert.equal(typeof result.exports, 'object');
    assert.ok(result.exports.memory instanceof WebAssembly.Memory);
    assert.equal(result.memory, result.exports.memory);
    assert.equal(result.capabilities, ABI5_CAPS);
    assert.equal(result.exports.air_core_abi_version(), 5);
    assert.equal(typeof result.exports.air_core_capabilities, 'function');
    assert.equal(typeof result.exports.air_layout_relayout, 'function');
    assert.equal(typeof result.exports.fs_parse_face, 'function');
    assert.equal(typeof result.exports.air_style_resolve, 'function');
    assert.equal(typeof result.exports.air_render_build, 'function');
    assert.deepEqual(Object.keys(result).sort(), ['capabilities', 'exports', 'memory']);
  }

  const padded = new Uint8Array(V5_BYTES.length + 8);
  padded.set(V5_BYTES, 4);
  const view = padded.subarray(4, 4 + V5_BYTES.length);
  const fromView = loadCoreWasm({ wasmBytes: view });
  assert.equal(fromView.capabilities, ABI5_CAPS);
});

test('loadCoreWasm loads synthetic ABI 5 bytes and accepts ABI 5 capability subsets (incl. legacy subset masks)', () => {
  const bytes = buildCoreWasm({ capabilities: 0x1e });
  const result = loadCoreWasm({ wasmBytes: bytes });
  assert.equal(result.capabilities, 0x1e);
  assert.equal(result.exports.air_core_abi_version(), 5);
  assert.equal(result.exports.air_layout_relayout(), 0);
  assert.equal(result.exports.fs_parse_face(), 0);
  assert.equal(result.exports.air_style_resolve(), 0);
  assert.equal(result.exports.air_render_build(), 0);

  for (const mask of [0, 0x7e, 0xffe, 0x1ffe, 0x7ffe, ABI5_CAPS]) {
    assert.equal(loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: mask }) }).capabilities, mask);
  }

  // Non-function extras (__data_end / __heap_base are globals in dist) are permitted.
  const withFnExtras = loadCoreWasm({
    wasmBytes: buildCoreWasm({ extraFunctionExports: ['__extra_a', '__extra_b'] }),
  });
  assert.equal(typeof withFnExtras.exports.__extra_a, 'function');
  assert.equal(typeof withFnExtras.exports.__extra_b, 'function');
  const fromReal = loadCoreWasm({ wasmBytes: V5_BYTES });
  assert.equal('__data_end' in fromReal.exports, false, 'linker globals not exported by unified core');
  assert.equal('__heap_base' in fromReal.exports, false, 'linker globals not exported by unified core');
});

test('loadCoreWasm validates WebAssembly.Module input before instantiation', () => {
  const module = new WebAssembly.Module(V5_BYTES);
  for (const key of ['wasmModule', 'module', 'WebAssemblyModule', 'webAssemblyModule']) {
    const result = loadCoreWasm({ [key]: module, abi: 5 });
    assert.equal(result.capabilities, ABI5_CAPS);
    assert.ok(result.memory instanceof WebAssembly.Memory);
    assert.equal(result.exports.air_core_abi_version(), 5);
  }
  assert.equal(validateCoreModule(module), module);
  assert.equal(validateCoreModule(module, { abi: 5 }), module);
});

test('validateCoreModule and loadCoreWasm reject missing exports, wrong kinds and memory violations before instantiation', () => {
  const missingExportModule = new WebAssembly.Module(buildCoreWasm({ omitExports: ['air_style_resolve'] }));
  let instantiateCalls = 0;
  const spy = () => {
    instantiateCalls += 1;
    return { exports: createMockExports() };
  };
  assertLoaderError(
    () => loadCoreWasm({ wasmModule: missingExportModule, instantiate: spy }),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => err.missing.length === 1 && err.missing[0] === 'air_style_resolve',
  );
  assert.equal(instantiateCalls, 0);

  const missingCapabilitiesModule = new WebAssembly.Module(buildCoreWasm({ omitExports: ['air_core_capabilities'] }));
  assertLoaderError(
    () => validateCoreModule(missingCapabilitiesModule),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('air_core_capabilities'),
  );

  const wrongKindModule = new WebAssembly.Module(
    buildCoreWasm({ omitExports: ['fs_glyph_bbox'], wrongKindExports: { fs_glyph_bbox: 0x02 } }),
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmModule: wrongKindModule, instantiate: spy }),
    CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
    (err) => err.invalid[0].name === 'fs_glyph_bbox'
      && /expected export kind "function", got "memory"/.test(err.invalid[0].reason),
  );
  assert.equal(instantiateCalls, 0);

  assertLoaderError(
    () => loadCoreWasm({
      wasmModule: new WebAssembly.Module(buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] })),
      instantiate: spy,
    }),
    CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
    (err) => JSON.stringify(err.memories) === JSON.stringify(['memory', 'memory2']),
  );
  assert.equal(instantiateCalls, 0);

  assertLoaderError(
    () => loadCoreWasm({ wasmModule: new WebAssembly.Module(buildCoreWasm({ exportMemory: false })), instantiate: spy }),
    CORE_LOADER_ERROR.MISSING_MEMORY,
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmModule: new WebAssembly.Module(buildCoreWasm({ memoryMemoryName: 'linear_memory' })), instantiate: spy }),
    CORE_LOADER_ERROR.MISSING_MEMORY,
    (err) => err.memoryExport === 'linear_memory' && err.expected === 'memory',
  );
  assertLoaderError(
    () => validateCoreModule(new WebAssembly.Module(buildCoreWasm({ memoryCount: 0, exportMemory: false }))),
    CORE_LOADER_ERROR.MISSING_MEMORY,
  );
  assertLoaderError(() => validateCoreModule({}), CORE_LOADER_ERROR.INVALID_MODULE);
  assertLoaderError(() => validateCoreModule(new WebAssembly.Module(V5_BYTES), { abi: 4 }), CORE_LOADER_ERROR.INVALID_OPTIONS);
  assert.equal(instantiateCalls, 0);
});

test('loadCoreWasm rejects ABI 1-4 and invalid capability masks from compiled synthetic wasm', () => {
  for (const abiVersion of [0, 1, 2, 3, 4]) {
    assertLoaderError(
      () => loadCoreWasm({ wasmBytes: buildCoreWasm({ abiVersion }) }),
      CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
      (err) => err.abiVersion === abiVersion && err.expected === 5,
    );
  }
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 1 }) }),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.reservedBit === true,
  );
  // wasm i32.const 0x80000000 returns the signed i32 -2147483648, rejected as negative;
  // the unsigned unknownBits detail is observable on JS mock export objects.
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 0x80000000 }) }),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.capabilities === -2147483648,
  );
  assertLoaderError(
    () => loadCoreWasm({ exports: createMockExports({ air_core_capabilities: () => 0x80000000 }) }),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    (err) => err.unknownBits === 0x80000000,
  );
  // Reserved bit 0 set on a probe function is rejected once the full module validates.
  const mockReserved = createMockExports({ air_core_capabilities: () => 0x7f });
  assertLoaderError(() => loadCoreWasm({ exports: mockReserved }), CORE_LOADER_ERROR.INVALID_CAPABILITIES);
});

test('loadCoreWasm enforces module metadata validation on compiled bytes (multi-memory / missing export)', () => {
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] }) }),
    CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
    (err) => err.memories.length === 2,
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ omitExports: ['fs_input_ptr'] }) }),
    CORE_LOADER_ERROR.MISSING_EXPORT,
    (err) => err.missing.includes('fs_input_ptr'),
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ exportMemory: false }) }),
    CORE_LOADER_ERROR.MISSING_MEMORY,
  );
});

// ---------------------------------------------------------------------------
// 7. Injected WebAssembly / instantiate
// ---------------------------------------------------------------------------

test('loadCoreWasm uses injected WebAssembly namespace instead of the global', () => {
  const calls = { module: 0, instance: 0, moduleStaticExports: 0 };
  class FakeModule {
    constructor(bytes) {
      calls.module += 1;
      this.inner = new WebAssembly.Module(bytes);
    }

    static exports(module) {
      calls.moduleStaticExports += 1;
      return WebAssembly.Module.exports(module.inner);
    }
  }
  class FakeInstance {
    constructor(module, imports) {
      calls.instance += 1;
      this.inner = new WebAssembly.Instance(module.inner, imports);
      this.exports = this.inner.exports;
    }
  }
  const fakeWebAssembly = { Module: FakeModule, Instance: FakeInstance };
  const result = loadCoreWasm({
    wasmBytes: buildCoreWasm({ capabilities: 0x3e }),
    WebAssembly: fakeWebAssembly,
  });
  assert.equal(result.capabilities, 0x3e);
  assert.equal(calls.module, 1);
  assert.equal(calls.instance, 1);
  assert.equal(calls.moduleStaticExports, 1);

  const aliasResult = loadCoreWasm({
    wasmBytes: buildCoreWasm({ capabilities: 0x1e }),
    webAssembly: fakeWebAssembly,
  });
  assert.equal(aliasResult.capabilities, 0x1e);
});

test('loadCoreWasm fail-closed when WebAssembly is unavailable or injected namespace is incomplete', () => {
  const bytes = buildCoreWasm();
  const module = new WebAssembly.Module(bytes);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  assertLoaderError(() => loadCoreWasm({ wasmModule: module, WebAssembly: null }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: bytes, WebAssembly: {} }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: bytes, WebAssembly: { Module: class {} } }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: bytes, WebAssembly: 'not-a-namespace' }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  assert.equal(loadCoreWasm({ exports: createMockExports(), WebAssembly: null }).capabilities, ABI5_CAPS);
});

test('loadCoreWasm wraps injected WebAssembly compile / instantiate failures with typed codes', () => {
  const bytes = buildCoreWasm();
  const compileFail = {
    Module: class {
      constructor() {
        const err = new Error('bad binary');
        err.name = 'CompileError';
        throw err;
      }
    },
    Instance: class {},
  };
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: compileFail }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
    (err) => err.cause.message === 'bad binary',
  );
  const instanceFail = {
    Module: class {
      constructor(inner) {
        this.inner = new WebAssembly.Module(inner);
      }

      static exports(module) {
        return WebAssembly.Module.exports(module.inner);
      }
    },
    Instance: class {
      constructor() {
        const err = new Error('link failure');
        err.name = 'LinkError';
        throw err;
      }
    },
  };
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: instanceFail }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
    (err) => err.cause.message === 'link failure',
  );
  const plainModuleFail = { Module: class { constructor() { throw new Error('boom'); } }, Instance: class {} };
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: plainModuleFail }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
});

test('loadCoreWasm supports injected sync instantiate(input, imports) and return shapes', () => {
  const bytes = buildCoreWasm();
  const mock = createMockExports();
  const seen = [];
  const result = loadCoreWasm({
    wasmBytes: bytes,
    WebAssembly: null,
    imports: { env: {} },
    instantiate: (input, imports) => {
      seen.push({ input, imports });
      return { instance: { exports: mock } };
    },
  });
  assert.equal(result.exports, mock);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].input instanceof Uint8Array);
  assert.deepEqual(seen[0].imports, { env: {} });

  assert.equal(
    loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => mock }).exports,
    mock,
  );
  assert.equal(
    loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => ({ exports: mock }) }).exports,
    mock,
  );
  const real = loadCoreWasm({
    wasmBytes: bytes,
    WebAssembly: null,
    instantiate: (input, imports) => new WebAssembly.Instance(new WebAssembly.Module(input), imports),
  });
  assert.equal(real.capabilities, ABI5_CAPS);
  assert.ok(real.memory instanceof WebAssembly.Memory);

  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => ({}) }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  assertLoaderError(
    () => loadCoreWasm({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: () => {
        const err = new Error('compile gone');
        err.name = 'CompileError';
        throw err;
      },
    }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  assertLoaderError(
    () => loadCoreWasm({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: () => {
        throw new Error('instantiate gone');
      },
    }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: async () => ({ exports: mock }) }),
    CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
  assertLoaderError(
    () => loadCoreWasm({
      wasmBytes: new Uint8Array(4),
      WebAssembly: null,
      instantiate: () => ({ exports: mock }),
    }),
    CORE_LOADER_ERROR.INVALID_BYTES,
  );
});

test('loadCoreWasm supports loadBytes / loadWasmBytes (sync fn, bytes value, module, instance, exports)', () => {
  const bytes = buildCoreWasm({ capabilities: 0x3e });
  const mock = createMockExports();
  const module = new WebAssembly.Module(bytes);

  assert.equal(loadCoreWasm({ loadBytes: () => bytes }).capabilities, 0x3e);
  assert.equal(loadCoreWasm({ loadBytes: bytes }).capabilities, 0x3e);
  assert.equal(loadCoreWasm({ loadWasmBytes: () => Array.from(bytes) }).capabilities, 0x3e);
  assert.equal(loadCoreWasm({ loadBytes: () => module }).capabilities, 0x3e);
  assert.equal(loadCoreWasm({ loadBytes: () => mock }).exports, mock);
  assert.equal(loadCoreWasm({ loadBytes: () => ({ instance: { exports: mock } }) }).exports, mock);
  assert.equal(loadCoreWasm({ loadBytes: () => ({ exports: mock }) }).exports, mock);
  assert.equal(loadCoreWasm({ loadBytes: () => new WebAssembly.Instance(module, {}) }).capabilities, 0x3e);

  assertLoaderError(() => loadCoreWasm({ loadBytes: () => null }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  assertLoaderError(() => loadCoreWasm({ loadBytes: () => undefined }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
  assertLoaderError(
    () => loadCoreWasm({
      loadBytes: () => {
        throw new Error('read failed');
      },
    }),
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    (err) => err.cause.message === 'read failed',
  );
  assertLoaderError(() => loadCoreWasm({ loadBytes: async () => bytes }), CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED);
  assertLoaderError(() => loadCoreWasm({ wasmBytes: Promise.resolve(bytes) }), CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED);
  assertLoaderError(() => loadCoreWasm({ wasmModule: Promise.resolve(module) }), CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED);
  assertLoaderError(
    () => loadCoreWasm({ loadBytes: () => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]) }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  assertLoaderError(() => loadCoreWasm({ loadBytes: () => ({ not: 'wasm' }) }), CORE_LOADER_ERROR.INVALID_WASM_SOURCE);
});

// ---------------------------------------------------------------------------
// 8. Async loader
// ---------------------------------------------------------------------------

test('loadCoreWasmAsync resolves committed dist and synthetic ABI 5 sources and rejects ABI 1-4 probes', async () => {
  const fromDist = await loadCoreWasmAsync({ wasmBytes: V5_BYTES, abi: 5 });
  assert.equal(fromDist.capabilities, ABI5_CAPS);
  assert.equal(fromDist.exports.air_core_abi_version(), 5);

  const bytes = buildCoreWasm({ capabilities: 0x3e });
  const fromPromise = await loadCoreWasmAsync({ wasmBytes: Promise.resolve(bytes) });
  assert.equal(fromPromise.capabilities, 0x3e);
  assert.ok(fromPromise.memory instanceof WebAssembly.Memory);

  const fromLoader = await loadCoreWasmAsync({ loadBytes: async () => bytes });
  assert.equal(fromLoader.capabilities, 0x3e);

  const fromModule = await loadCoreWasmAsync({ wasmModule: new WebAssembly.Module(bytes) });
  assert.equal(fromModule.capabilities, 0x3e);

  const fromLoadWasmBytes = await loadCoreWasmAsync({ loadWasmBytes: Promise.resolve(bytes) });
  assert.equal(fromLoadWasmBytes.capabilities, 0x3e);

  for (const abiVersion of [1, 2, 3, 4]) {
    await assert.rejects(
      loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ abiVersion }) }),
      (err) => err instanceof CoreLoaderError
        && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH
        && err.abiVersion === abiVersion
        && err.expected === 5,
    );
    await assert.rejects(
      loadCoreWasmAsync({ wasmBytes: V5_BYTES, abi: abiVersion }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
    );
  }
});

test('loadCoreWasmAsync fail-closed on bad bytes, compile failures, missing exports and memory violations', async () => {
  const validMagic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  const cases = [
    [{ wasmBytes: new Uint8Array(0) }, CORE_LOADER_ERROR.INVALID_BYTES],
    [{ wasmBytes: new Uint8Array([...validMagic, 0xff, 0xff]) }, CORE_LOADER_ERROR.WASM_COMPILE_FAILED],
    [{ wasmBytes: buildCoreWasm({ omitExports: ['air_layout_abi_version'] }) }, CORE_LOADER_ERROR.MISSING_EXPORT],
    [{ wasmBytes: buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] }) }, CORE_LOADER_ERROR.MULTIPLE_MEMORIES],
    [{ wasmBytes: buildCoreWasm({ memoryMemoryName: 'linear_memory' }) }, CORE_LOADER_ERROR.MISSING_MEMORY],
    [{ wasmBytes: buildCoreWasm({ omitExports: ['fs_glyph_bbox'] }) }, CORE_LOADER_ERROR.MISSING_EXPORT],
    [{ wasmBytes: buildProbeWasm('air_core_abi_version', 1) }, CORE_LOADER_ERROR.MISSING_EXPORT],
    [{}, CORE_LOADER_ERROR.INVALID_WASM_SOURCE],
    [null, CORE_LOADER_ERROR.INVALID_OPTIONS],
  ];
  for (const [options, code] of cases) {
    await assert.rejects(
      loadCoreWasmAsync(options),
      (err) => err instanceof CoreLoaderError && err.code === code,
    );
  }
});

test('loadCoreWasmAsync supports injected async WebAssembly / instantiate and rejects failures', async () => {
  const bytes = buildCoreWasm();
  const mock = createMockExports({ air_core_capabilities: () => 0x3e });
  let calls = 0;
  const fakeWA = {
    instantiate: async (input, imports) => {
      calls += 1;
      assert.ok(input instanceof Uint8Array);
      assert.deepEqual(imports, {});
      return { module: null, instance: { exports: mock } };
    },
  };
  const result = await loadCoreWasmAsync({ wasmBytes: bytes, WebAssembly: fakeWA });
  assert.equal(result.capabilities, 0x3e);
  assert.equal(calls, 1);

  let injectedCalls = 0;
  const injected = await loadCoreWasmAsync({
    wasmBytes: bytes,
    WebAssembly: null,
    instantiate: async (input) => {
      injectedCalls += 1;
      assert.equal(input.byteLength, bytes.byteLength);
      return { exports: mock };
    },
  });
  assert.equal(injected.capabilities, 0x3e);
  assert.equal(injectedCalls, 1);

  const rejectsCode = async (promise, code, check) => {
    await assert.rejects(promise, (err) => {
      assert.ok(err instanceof CoreLoaderError, `expected CoreLoaderError, got ${err}`);
      assert.equal(err.code, code);
      if (check) assert.notEqual(check(err), false);
      return true;
    });
  };
  await rejectsCode(loadCoreWasmAsync({ wasmBytes: bytes, WebAssembly: null }), CORE_LOADER_ERROR.WASM_UNAVAILABLE);
  await rejectsCode(
    loadCoreWasmAsync({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: async () => {
        const err = new Error('compile err');
        err.name = 'CompileError';
        throw err;
      },
    }),
    CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  await rejectsCode(
    loadCoreWasmAsync({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: async () => {
        throw new Error('link err');
      },
    }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  await rejectsCode(
    loadCoreWasmAsync({ wasmBytes: bytes, WebAssembly: null, instantiate: async () => ({}) }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );

  class FakeModule {
    constructor(input) {
      this.inner = new WebAssembly.Module(input);
    }

    static exports(module) {
      return WebAssembly.Module.exports(module.inner);
    }
  }
  class FakeInstance {
    constructor(module, imports) {
      this.inner = new WebAssembly.Instance(module.inner, imports);
      this.exports = this.inner.exports;
    }
  }
  const viaCtor = await loadCoreWasmAsync({
    wasmBytes: bytes,
    WebAssembly: { Module: FakeModule, Instance: FakeInstance },
  });
  assert.equal(viaCtor.capabilities, ABI5_CAPS);

  await rejectsCode(
    loadCoreWasmAsync({ wasmBytes: Promise.reject(new Error('network')) }),
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    (err) => err.cause.message === 'network',
  );
  await rejectsCode(
    loadCoreWasmAsync({
      loadBytes: async () => {
        throw new Error('read err');
      },
    }),
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    (err) => err.cause.message === 'read err',
  );
  assert.equal((await loadCoreWasmAsync({ loadBytes: async () => mock })).exports, mock);
  assert.equal((await loadCoreWasmAsync({ exports: mock })).exports, mock);
});

// ---------------------------------------------------------------------------
// 9. Partial / single-namespace synthetic modules fail closed on missing exports
// ---------------------------------------------------------------------------

test('synthetic single-namespace and partial modules fail closed with exact missing export sets', async () => {
  // A module exporting only the layout namespace's functions + memory.
  const layoutOnlyExports = new Set(CORE_LAYOUT_EXPORTS_V5);
  const omitExcept = (keep) => CORE_FUNCTION_EXPORTS_V5.filter((name) => !keep.has(name));

  const layoutOnlyBytes = buildCoreWasm({ omitExports: omitExcept(layoutOnlyExports) });
  const layoutError = captureThrow(() => loadCoreWasm({ wasmBytes: layoutOnlyBytes }));
  assert.ok(layoutError instanceof CoreLoaderError);
  assert.equal(layoutError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(layoutError.missing.length, 324 - CORE_LAYOUT_EXPORTS_V5.length);
  assert.ok(layoutError.missing.includes('air_core_abi_version'));
  assert.ok(layoutError.missing.includes('air_core_capabilities'));
  assert.ok(layoutError.missing.includes('air_style_abi_version'));
  assert.ok(layoutError.missing.includes('air_render_build'));
  assert.ok(layoutError.missing.includes('fs_parse_face'));
  assert.ok(!layoutError.missing.some((name) => name.startsWith('air_layout_')));

  const fontOnlyExports = new Set(CORE_FONT_EXPORTS_V5);
  const fontError = captureThrow(() => loadCoreWasm({
    wasmBytes: buildCoreWasm({ omitExports: omitExcept(fontOnlyExports) }),
  }));
  assert.equal(fontError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(fontError.missing.length, 324 - CORE_FONT_EXPORTS_V5.length);
  assert.ok(fontError.missing.includes('air_core_abi_version'));
  assert.ok(fontError.missing.includes('air_layout_abi_version'));
  assert.ok(!fontError.missing.some((name) => name.startsWith('fs_')));

  const moduleError = captureThrow(() => validateCoreModule(new WebAssembly.Module(layoutOnlyBytes)));
  assert.equal(moduleError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(moduleError.missing.length, 324 - CORE_LAYOUT_EXPORTS_V5.length);

  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: layoutOnlyBytes }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.missing.length === 324 - CORE_LAYOUT_EXPORTS_V5.length,
  );
  const styleOnlyExports = new Set(CORE_STYLE_EXPORTS_V5);
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ omitExports: omitExcept(styleOnlyExports) }) }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.missing.length === 324 - CORE_STYLE_EXPORTS_V5.length,
  );

  // Even with only one extra missing export on an otherwise complete ABI 5 surface, it fails closed.
  const oneMissing = captureThrow(() => loadCoreWasm({
    wasmBytes: buildCoreWasm({ omitExports: ['air_arena_segment_ptr', 'air_hit_test'] }),
  }));
  assert.equal(oneMissing.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.deepEqual([...oneMissing.missing].sort(), ['air_arena_segment_ptr', 'air_hit_test'].sort());
});

test('ADR-037: throwing export and memory getters fail closed instead of being silently skipped', () => {
  const exportErr = new Error('export getter trap');
  const extraMock = createMockExports();
  Object.defineProperty(extraMock, 'extra_export', {
    enumerable: true,
    get() {
      throw exportErr;
    },
  });
  assertLoaderError(
    () => validateCoreExports(extraMock),
    CORE_LOADER_ERROR.INVALID_EXPORTS,
    (err) => err.cause === exportErr,
  );

  const memoryErr = new Error('memory buffer trap');
  const memMock = createMockExports();
  memMock.memory = {
    grow() {},
    get buffer() {
      throw memoryErr;
    },
  };
  assertLoaderError(
    () => validateCoreExports(memMock),
    CORE_LOADER_ERROR.INVALID_MEMORY,
    (err) => err.cause === memoryErr,
  );
});

// ---------------------------------------------------------------------------
// 10. Source hygiene: pure leaf module, no I/O, no built-ins, no DOM
// ---------------------------------------------------------------------------

test('core-loader.mjs is a pure ESM leaf: no imports, no require/eval, no DOM, LF endings', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.ok(!source.includes('\r'), 'source must use LF line endings');
  assert.ok(!/^\s*import\b/m.test(source), 'source must not import any module');
  assert.ok(!/\brequire\s*\(/.test(source), 'source must not call require()');
  assert.ok(!/\bimport\s*\(/.test(source), 'source must not use dynamic import()');
  assert.ok(!/\beval\s*\(/.test(source), 'source must not use eval()');
  assert.ok(!/new\s+Function\b/.test(source), 'source must not use new Function');
  assert.ok(!/\bdocument\b/.test(source), 'source must not touch the DOM document');
  assert.ok(!/\bwindow\b/.test(source), 'source must not touch the DOM window');
  assert.ok(!/\bfetch\s*\(/.test(source), 'source must not perform network fetch');
  assert.ok(source.includes('export function loadCoreWasm('));
  assert.ok(source.includes('export async function loadCoreWasmAsync('));
  assert.ok(source.includes('export function validateCoreExports('));
  assert.ok(source.includes('export function validateCoreModule('));
  assert.ok(source.includes('export function validateCoreCapabilities('));
});
