import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_ABI_VERSION,
  CORE_CAPABILITY_BITS,
  CORE_CORE_EXPORTS,
  CORE_FONT_EXPORTS,
  CORE_FUNCTION_EXPORTS,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_LAYOUT_EXPORTS,
  CORE_LOADER_ERROR,
  CORE_MEMORY_EXPORT,
  CORE_NAMESPACE_CAPABILITY,
  CORE_NAMESPACE_EXPORTS,
  CORE_RENDER_EXPORTS,
  CORE_REQUIRED_EXPORTS,
  CORE_STYLE_EXPORTS,
  CORE_WASM_RELATIVE_PATH,
  CoreLoaderError,
  loadCoreWasm,
  loadCoreWasmAsync,
  validateCoreCapabilities,
  validateCoreExports,
  validateCoreModule,
} from '../../src/air-kernel-core/core-loader.mjs';

const SRC_URL = new URL('../../src/air-kernel-core/core-loader.mjs', import.meta.url);
const FIXTURE_URLS = Object.freeze({
  layout: new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url),
  style: new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url),
  render: new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url),
  font: new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url),
});

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

// ---------------------------------------------------------------------------
// Synthetic wasm builder (all 109 functions return i32; memory min 1 page)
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
    abiVersion = 1,
    capabilities = 0x7e,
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
  const funcIndex = new Map(CORE_FUNCTION_EXPORTS.map((name, index) => [name, index]));

  const typeSection = wasmSection(1, [1, 0x60, 0x00, 0x01, 0x7f]);
  const funcSection = wasmSection(3, [
    ...uleb(CORE_FUNCTION_EXPORTS.length),
    ...new Array(CORE_FUNCTION_EXPORTS.length).fill(0),
  ]);
  const memoryPayload = [...uleb(memoryCount)];
  for (let i = 0; i < memoryCount; i += 1) memoryPayload.push(0x00, 0x01);
  const memorySection = wasmSection(5, memoryPayload);

  const exportsList = [];
  if (exportMemory) exportsList.push([memoryMemoryName, 0x02, 0]);
  extraMemoryExportNames.forEach((name, index) => exportsList.push([name, 0x02, index + 1]));
  for (const name of CORE_FUNCTION_EXPORTS) {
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

  const bodies = CORE_FUNCTION_EXPORTS.map((name) => {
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
  for (const name of CORE_FUNCTION_EXPORTS) exportsObj[name] = () => 0;
  exportsObj.air_core_abi_version = () => 1;
  exportsObj.air_core_capabilities = () => 0x7e;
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

// ---------------------------------------------------------------------------
// 1. Contract constants (frozen exported names)
// ---------------------------------------------------------------------------

test('export contract: 109 function exports across four namespaces + core probes', () => {
  assert.equal(CORE_ABI_VERSION, 1);
  assert.equal(CORE_MEMORY_EXPORT, 'memory');
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm');

  assert.deepEqual(CORE_CORE_EXPORTS, ['air_core_abi_version', 'air_core_capabilities']);
  assert.equal(CORE_LAYOUT_EXPORTS.length, 34);
  assert.equal(CORE_STYLE_EXPORTS.length, 15);
  assert.equal(CORE_RENDER_EXPORTS.length, 43);
  assert.equal(CORE_FONT_EXPORTS.length, 15);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT, 109);
  assert.equal(CORE_FUNCTION_EXPORTS.length, 109);
  assert.equal(CORE_REQUIRED_EXPORTS.length, 110);
  assert.equal(CORE_REQUIRED_EXPORTS[109], 'memory');
  assert.deepEqual(CORE_NAMESPACE_EXPORTS.layout, CORE_LAYOUT_EXPORTS);
  assert.deepEqual(CORE_NAMESPACE_EXPORTS.style, CORE_STYLE_EXPORTS);
  assert.deepEqual(CORE_NAMESPACE_EXPORTS.render, CORE_RENDER_EXPORTS);
  assert.deepEqual(CORE_NAMESPACE_EXPORTS.font, CORE_FONT_EXPORTS);

  const all = new Set(CORE_FUNCTION_EXPORTS);
  assert.equal(all.size, 109);
  for (const name of CORE_LAYOUT_EXPORTS) assert.ok(name.startsWith('air_layout_'), name);
  for (const name of CORE_STYLE_EXPORTS) assert.ok(name.startsWith('air_style_'), name);
  for (const name of CORE_RENDER_EXPORTS) assert.ok(name.startsWith('air_render_'), name);
  for (const name of CORE_FONT_EXPORTS) assert.ok(name.startsWith('fs_'), name);
  for (const namespace of Object.keys(CORE_NAMESPACE_EXPORTS)) {
    assert.ok(Object.isFrozen(CORE_NAMESPACE_EXPORTS[namespace]));
    assert.ok(Object.isFrozen(CORE_NAMESPACE_EXPORTS));
  }
  for (const list of [
    CORE_CORE_EXPORTS,
    CORE_LAYOUT_EXPORTS,
    CORE_STYLE_EXPORTS,
    CORE_RENDER_EXPORTS,
    CORE_FONT_EXPORTS,
    CORE_FUNCTION_EXPORTS,
    CORE_REQUIRED_EXPORTS,
    CORE_CAPABILITY_BITS,
    CORE_NAMESPACE_CAPABILITY,
    CORE_LOADER_ERROR,
  ]) {
    assert.ok(Object.isFrozen(list));
  }
});

test('export contract matches the committed four-kernel dist artifacts (union = 107 + 2 core)', () => {
  const namespaceToFile = ['layout', 'style', 'render', 'font'];
  const namespaceToExpected = {
    layout: CORE_LAYOUT_EXPORTS,
    style: CORE_STYLE_EXPORTS,
    render: CORE_RENDER_EXPORTS,
    font: CORE_FONT_EXPORTS,
  };
  const union = [];
  for (const namespace of namespaceToFile) {
    const module = new WebAssembly.Module(readBytes(FIXTURE_URLS[namespace]));
    assert.equal(WebAssembly.Module.imports(module).length, 0, `${namespace} dist must have 0 imports`);
    const fnNames = WebAssembly.Module.exports(module)
      .filter((entry) => entry.kind === 'function')
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(fnNames, [...namespaceToExpected[namespace]].sort(), `${namespace} namespace list drifted`);
    union.push(...fnNames);
  }
  assert.equal(union.length, 107);
  const expected = [...CORE_CORE_EXPORTS, ...union].sort();
  assert.deepEqual([...CORE_FUNCTION_EXPORTS].sort(), expected);
});

test('capability bit constants align with the capability-router contract', () => {
  assert.equal(CORE_CAPABILITY_BITS.RESERVED, 1);
  assert.equal(CORE_CAPABILITY_BITS.LAYOUT, 2);
  assert.equal(CORE_CAPABILITY_BITS.STYLE, 4);
  assert.equal(CORE_CAPABILITY_BITS.RENDER, 8);
  assert.equal(CORE_CAPABILITY_BITS.FONT, 16);
  assert.equal(CORE_CAPABILITY_BITS.SHARED_MEMORY, 32);
  assert.equal(CORE_CAPABILITY_BITS.ZERO_COPY_ARENA, 64);
  assert.equal(CORE_CAPABILITY_BITS.KNOWN_MASK, 0x7e);
  assert.equal(
    CORE_NAMESPACE_CAPABILITY.layout
      | CORE_NAMESPACE_CAPABILITY.style
      | CORE_NAMESPACE_CAPABILITY.render
      | CORE_NAMESPACE_CAPABILITY.font,
    0x1e,
  );
});

// ---------------------------------------------------------------------------
// 2. Capability mask validation (fail-closed)
// ---------------------------------------------------------------------------

test('validateCoreCapabilities accepts valid masks (bit 0 clear, known bits only)', () => {
  for (const mask of [0, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x1e, 0x3e, 0x7e]) {
    assert.equal(validateCoreCapabilities(mask), mask);
  }
  assert.equal(validateCoreCapabilities(0x0000007e), 0x7e);
});

test('validateCoreCapabilities rejects reserved bit, unknown bits and non-uint32 values', () => {
  const invalidValues = [
    0x01, // reserved bit 0
    0x03, // reserved bit 0 + layout
    0x0f & ~0x0e | 0x01, // 0x01 again
    0x80, // unknown bit 7
    0x7e | 0x80, // known + unknown
    0x100,
    0x80000000,
    0xffffffff,
    -1,
    -2,
    2.5,
    NaN,
    Infinity,
    -Infinity,
    0x100000000,
    '126',
    '0x7e',
    null,
    undefined,
    true,
    2n,
    [0x7e],
    { mask: 0x7e },
  ];
  for (const value of invalidValues) {
    assert.throws(
      () => validateCoreCapabilities(value),
      (err) => {
        assert.ok(err instanceof CoreLoaderError, `value ${String(value)}`);
        assert.equal(err.code, CORE_LOADER_ERROR.INVALID_CAPABILITIES);
        return true;
      },
      `expected reject for ${String(value)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. validateCoreExports — mock export objects
// ---------------------------------------------------------------------------

test('validateCoreExports returns { exports, memory, capabilities } for a valid mock exports object', () => {
  const mock = createMockExports();
  const result = validateCoreExports(mock);
  assert.equal(result.exports, mock);
  assert.equal(result.memory, mock.memory);
  assert.equal(result.capabilities, 0x7e);
  assert.deepEqual(Object.keys(result).sort(), ['capabilities', 'exports', 'memory']);
  assert.ok(!('abiVersion' in result));

  const realMemory = new WebAssembly.Memory({ initial: 1 });
  const withRealMemory = createMockExports({ memory: realMemory });
  const result2 = validateCoreExports(withRealMemory);
  assert.equal(result2.memory, realMemory);
});

test('validateCoreExports rejects every missing function export (all 109 names)', () => {
  for (const name of CORE_FUNCTION_EXPORTS) {
    const broken = createMockExports();
    delete broken[name];
    assert.throws(
      () => validateCoreExports(broken),
      (err) => {
        assert.equal(err.code, CORE_LOADER_ERROR.MISSING_EXPORT);
        assert.deepEqual(err.missing, [name]);
        assert.deepEqual(err.details.missing, [name]);
        return true;
      },
      `deleting ${name} must fail closed`,
    );
  }
});

test('validateCoreExports rejects every non-function function export (all 109 names)', () => {
  for (const name of CORE_FUNCTION_EXPORTS) {
    const broken = createMockExports({ [name]: 42 });
    assert.throws(
      () => validateCoreExports(broken),
      (err) => {
        assert.equal(err.code, CORE_LOADER_ERROR.INVALID_EXPORT_TYPE);
        assert.equal(err.invalid.length, 1);
        assert.equal(err.invalid[0].name, name);
        assert.match(err.invalid[0].reason, /expected function, got number/);
        return true;
      },
      `non-function ${name} must fail closed`,
    );
  }
  // An explicit undefined value is reported as missing, not as a wrong type.
  const withUndefined = createMockExports({ fs_parse_face: undefined });
  assert.throws(
    () => validateCoreExports(withUndefined),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('fs_parse_face'),
  );
});

test('validateCoreExports reports both missing and invalid exports distinctly (missing first)', () => {
  const broken = createMockExports({ fs_glyph_bbox: 'nope' });
  delete broken.air_render_build;
  assert.throws(
    () => validateCoreExports(broken),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.MISSING_EXPORT);
      assert.deepEqual(err.missing, ['air_render_build']);
      return true;
    },
  );
  const onlyInvalid = createMockExports({ fs_glyph_bbox: 'nope' });
  assert.throws(
    () => validateCoreExports(onlyInvalid),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.INVALID_EXPORT_TYPE);
      assert.equal(err.invalid[0].name, 'fs_glyph_bbox');
      assert.match(err.invalid[0].reason, /got string/);
      return true;
    },
  );
});

test('validateCoreExports enforces exactly one memory named memory', () => {
  const missing = createMockExports();
  delete missing.memory;
  assert.throws(
    () => validateCoreExports(missing),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY,
  );

  for (const badMemory of [42, 'memory', () => {}, {}, { buffer: null, grow() {} }, { buffer: {}, grow() {} }, { buffer: new ArrayBuffer(8) }]) {
    const broken = createMockExports({ memory: badMemory });
    assert.throws(
      () => validateCoreExports(broken),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_MEMORY,
      `memory=${String(badMemory)} must be rejected`,
    );
  }

  const secondFakeMemory = createMockExports({ memory2: mockMemory() });
  assert.throws(
    () => validateCoreExports(secondFakeMemory),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.MULTIPLE_MEMORIES);
      assert.deepEqual(err.memories, ['memory', 'memory2']);
      return true;
    },
  );

  const secondRealMemory = createMockExports({ extraMemory: new WebAssembly.Memory({ initial: 1 }) });
  assert.throws(
    () => validateCoreExports(secondRealMemory),
    (err) => err.code === CORE_LOADER_ERROR.MULTIPLE_MEMORIES && err.memories.includes('extraMemory'),
  );

  // Extra non-memory exports (for example the __data_end / __heap_base globals
  // or arbitrary metadata) are permitted.
  const withExtras = createMockExports({
    __data_end: { value: 1024 },
    __heap_base: { value: 2048 },
    extraMetadata: 'ok',
  });
  assert.equal(validateCoreExports(withExtras).capabilities, 0x7e);
});

test('validateCoreExports enforces air_core_abi_version === 1', () => {
  for (const version of [0, 2, -1, 1.5, '1', null, undefined, NaN, 0x100000001]) {
    const broken = createMockExports({ air_core_abi_version: () => version });
    assert.throws(
      () => validateCoreExports(broken),
      (err) => {
        assert.equal(err.code, CORE_LOADER_ERROR.ABI_VERSION_MISMATCH, `version ${String(version)}`);
        assert.equal(err.expected, 1);
        assert.equal(err.abiVersion, version);
        assert.ok(Object.is(err.details.abiVersion, version));
        return true;
      },
      `abi version ${String(version)} must mismatch`,
    );
  }
  const throwing = createMockExports({
    air_core_abi_version: () => {
      throw new Error('trap');
    },
  });
  assert.throws(
    () => validateCoreExports(throwing),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.EXPORT_CALL_FAILED);
      assert.equal(err.exportName, 'air_core_abi_version');
      assert.equal(err.cause.message, 'trap');
      return true;
    },
  );
});

test('validateCoreExports validates air_core_capabilities fail-closed', () => {
  for (const caps of [1, 3, 0x80, 0x7f, -1, 1.5, NaN, '0x7e', null, 0x100000000]) {
    const broken = createMockExports({ air_core_capabilities: () => caps });
    assert.throws(
      () => validateCoreExports(broken),
      (err) => {
        assert.equal(err.code, CORE_LOADER_ERROR.INVALID_CAPABILITIES, `caps ${String(caps)}`);
        return true;
      },
      `capabilities ${String(caps)} must be rejected`,
    );
  }
  const validZero = createMockExports({ air_core_capabilities: () => 0 });
  assert.equal(validateCoreExports(validZero).capabilities, 0);

  const validNamespacesOnly = createMockExports({ air_core_capabilities: () => 0x1e });
  assert.equal(validateCoreExports(validNamespacesOnly).capabilities, 0x1e);

  const throwing = createMockExports({
    air_core_capabilities: () => {
      throw new Error('caps trap');
    },
  });
  assert.throws(
    () => validateCoreExports(throwing),
    (err) => err.code === CORE_LOADER_ERROR.EXPORT_CALL_FAILED && err.exportName === 'air_core_capabilities',
  );
});

test('validateCoreExports rejects non-object export values', () => {
  for (const bad of [null, undefined, 42, 'exports', true, new Uint8Array(4), []]) {
    assert.throws(
      () => validateCoreExports(bad),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_EXPORTS,
      `exports=${String(bad)} must be rejected`,
    );
  }
});

// ---------------------------------------------------------------------------
// 4. loadCoreWasm — options and direct exports / instances
// ---------------------------------------------------------------------------

test('loadCoreWasm validates invalid options fail-closed', () => {
  for (const bad of [null, [], 'options', 42, true, () => {}]) {
    assert.throws(
      () => loadCoreWasm(bad),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
      `options=${String(bad)}`,
    );
  }
  const mock = createMockExports();
  assert.throws(
    () => loadCoreWasm({ exports: mock, imports: 'bad' }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => loadCoreWasm({ exports: mock, instantiate: 'bad' }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
  assert.throws(
    () => loadCoreWasm({}),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE && err.expectedPath === CORE_WASM_RELATIVE_PATH,
  );
  assert.throws(
    () => loadCoreWasm({ exports: 42 }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => loadCoreWasm({ exports: new Uint8Array(8) }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => loadCoreWasm({ instance: {} }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => loadCoreWasm({ instance: { exports: 'bad' } }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
});

test('loadCoreWasm accepts direct exports/instance options and validates them', () => {
  const mock = createMockExports();
  for (const key of ['exports', 'wasmExports']) {
    const result = loadCoreWasm({ [key]: mock });
    assert.equal(result.exports, mock);
    assert.equal(result.memory, mock.memory);
    assert.equal(result.capabilities, 0x7e);
  }
  for (const key of ['instance', 'wasmInstance']) {
    const result = loadCoreWasm({ [key]: { exports: mock } });
    assert.equal(result.exports, mock);
    assert.equal(result.capabilities, 0x7e);
  }
  const broken = withoutKey(mock, 'air_layout_set_tree');
  assert.throws(
    () => loadCoreWasm({ exports: broken }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('air_layout_set_tree'),
  );
});

// ---------------------------------------------------------------------------
// 5. Byte normalization, header guard, compile/instantiate failures
// ---------------------------------------------------------------------------

test('loadCoreWasm rejects invalid byte sources and invalid wasm headers with typed errors', () => {
  for (const bad of ['wasm-bytes', {}, { length: 8 }, 42, true, [0, 1, 2, 999], [0, 1, 2, -1], [0, 1, 2, 1.5]]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bad }),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
      `wasmBytes=${JSON.stringify(bad)}`,
    );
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
    new Uint8Array(8), // zeros: bad magic
  ];
  for (const bad of invalidHeaders) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bad }),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_BYTES,
      `header ${Array.from(bad).join(',')}`,
    );
  }
  // Valid header, malformed body: compile failure from WebAssembly.Module.
  const malformedBody = new Uint8Array([...validMagic, 0xff, 0xff, 0xff]);
  assert.throws(
    () => loadCoreWasm({ wasmBytes: malformedBody }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED && err.cause instanceof Error,
  );
  // Empty / wrong-type wasmModule candidates are rejected as invalid sources.
  for (const bad of [{}, 'module', new Uint8Array(8)]) {
    assert.throws(
      () => loadCoreWasm({ wasmModule: bad }),
      (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
      `wasmModule=${String(bad)}`,
    );
  }
});

test('loadCoreWasm rejects non-byte explicit module/bytes source misuse', () => {
  const mock = createMockExports();
  assert.throws(
    () => loadCoreWasm({ wasmBytes: mock }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
});

// ---------------------------------------------------------------------------
// 6. Real wasm paths (synthetic 109-export module)
// ---------------------------------------------------------------------------

test('loadCoreWasm loads synthetic bytes (Uint8Array / ArrayBuffer / view / byte array) and returns contract shape', () => {
  const bytes = buildCoreWasm({ capabilities: 0x1e });
  const inputs = [
    ['wasmBytes', bytes],
    ['bytes', bytes],
    ['embeddedBytes', new Uint8Array(bytes)], // copy
    ['wasmBytes', bytes.buffer], // ArrayBuffer
    ['wasmBytes', new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)],
    ['wasmBytes', Array.from(bytes)], // plain byte array
  ];
  for (const [key, value] of inputs) {
    const result = loadCoreWasm({ [key]: value });
    assert.equal(typeof result.exports, 'object');
    assert.ok(result.exports.memory instanceof WebAssembly.Memory);
    assert.equal(result.memory, result.exports.memory);
    assert.equal(result.capabilities, 0x1e);
    assert.equal(result.exports.air_core_abi_version(), 1);
    assert.equal(typeof result.exports.air_core_capabilities, 'function');
    assert.equal(result.exports.air_layout_relayout(), 0);
    assert.equal(result.exports.fs_parse_face(), 0);
    assert.equal(result.exports.air_style_resolve(), 0);
    assert.equal(result.exports.air_render_build(), 0);
    assert.deepEqual(Object.keys(result).sort(), ['capabilities', 'exports', 'memory']);
  }

  // Sub-view with non-zero byteOffset is normalized correctly.
  const padded = new Uint8Array(bytes.length + 8);
  padded.set(bytes, 4);
  const view = padded.subarray(4, 4 + bytes.length);
  const fromView = loadCoreWasm({ wasmBytes: view });
  assert.equal(fromView.capabilities, 0x1e);
});

test('loadCoreWasm attaches extra exports transparently (__data_end / __heap_base)', () => {
  const bytes = buildCoreWasm({ extraFunctionExports: ['__data_end', '__heap_base'] });
  const result = loadCoreWasm({ wasmBytes: bytes });
  assert.equal(result.capabilities, 0x7e);
  assert.equal(typeof result.exports.__data_end, 'function');
  assert.equal(typeof result.exports.__heap_base, 'function');
});

test('loadCoreWasm validates WebAssembly.Module input before instantiation', () => {
  const bytes = buildCoreWasm();
  const module = new WebAssembly.Module(bytes);
  for (const key of ['wasmModule', 'module', 'WebAssemblyModule', 'webAssemblyModule']) {
    const result = loadCoreWasm({ [key]: module });
    assert.equal(result.capabilities, 0x7e);
    assert.ok(result.memory instanceof WebAssembly.Memory);
  }
  // validateCoreModule returns the validated module and does not instantiate.
  assert.equal(validateCoreModule(module), module);
});

test('validateCoreModule and loadCoreWasm reject missing exports, wrong kinds and memory violations before instantiation', () => {
  const missingExportModule = new WebAssembly.Module(buildCoreWasm({ omitExports: ['air_style_resolve'] }));
  let instantiateCalls = 0;
  const spy = () => {
    instantiateCalls += 1;
    return { exports: createMockExports() };
  };
  assert.throws(
    () => loadCoreWasm({ wasmModule: missingExportModule, instantiate: spy }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.length === 1 && err.missing[0] === 'air_style_resolve',
  );
  assert.equal(instantiateCalls, 0);

  const missingCapabilitiesModule = new WebAssembly.Module(buildCoreWasm({ omitExports: ['air_core_capabilities'] }));
  assert.throws(
    () => validateCoreModule(missingCapabilitiesModule),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('air_core_capabilities'),
  );

  const wrongKindModule = new WebAssembly.Module(
    buildCoreWasm({ omitExports: ['fs_glyph_bbox'], wrongKindExports: { fs_glyph_bbox: 0x02 } }),
  );
  assert.throws(
    () => loadCoreWasm({ wasmModule: wrongKindModule, instantiate: spy }),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.INVALID_EXPORT_TYPE);
      assert.equal(err.invalid[0].name, 'fs_glyph_bbox');
      assert.match(err.invalid[0].reason, /expected export kind "function", got "memory"/);
      return true;
    },
  );
  assert.equal(instantiateCalls, 0);

  const twoMemoriesModule = new WebAssembly.Module(
    buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] }),
  );
  assert.throws(
    () => loadCoreWasm({ wasmModule: twoMemoriesModule, instantiate: spy }),
    (err) => {
      assert.equal(err.code, CORE_LOADER_ERROR.MULTIPLE_MEMORIES);
      assert.deepEqual(err.memories, ['memory', 'memory2']);
      return true;
    },
  );
  assert.equal(instantiateCalls, 0);

  const noMemoryModule = new WebAssembly.Module(buildCoreWasm({ exportMemory: false }));
  assert.throws(
    () => loadCoreWasm({ wasmModule: noMemoryModule, instantiate: spy }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY,
  );
  assert.equal(instantiateCalls, 0);

  const misnamedMemoryModule = new WebAssembly.Module(buildCoreWasm({ memoryMemoryName: 'linear_memory' }));
  assert.throws(
    () => loadCoreWasm({ wasmModule: misnamedMemoryModule, instantiate: spy }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY && err.memoryExport === 'linear_memory' && err.expected === 'memory',
  );
  assert.equal(instantiateCalls, 0);

  const zeroMemoryModule = new WebAssembly.Module(buildCoreWasm({ memoryCount: 0, exportMemory: false }));
  assert.throws(
    () => validateCoreModule(zeroMemoryModule),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY,
  );
});

test('loadCoreWasm rejects ABI mismatch and invalid capability masks from compiled synthetic wasm', () => {
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ abiVersion: 2 }) }),
    (err) => err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH && err.abiVersion === 2 && err.expected === 1,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ abiVersion: 0 }) }),
    (err) => err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH && err.abiVersion === 0,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 1 }) }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES && err.reservedBit === true,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 0x80 }) }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES && err.unknownBits === 0x80,
  );
  assert.equal(loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 0 }) }).capabilities, 0);
});

test('loadCoreWasm enforces module metadata validation on compiled bytes (multi-memory / missing export)', () => {
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] }) }),
    (err) => err.code === CORE_LOADER_ERROR.MULTIPLE_MEMORIES && err.memories.length === 2,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ omitExports: ['fs_input_ptr'] }) }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('fs_input_ptr'),
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: buildCoreWasm({ exportMemory: false }) }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY,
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
  const result = loadCoreWasm({ wasmBytes: buildCoreWasm({ capabilities: 0x3e }), WebAssembly: fakeWebAssembly });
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
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  assert.throws(
    () => loadCoreWasm({ wasmModule: module, WebAssembly: null }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: {} }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: { Module: class {} } }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: 'not-a-namespace' }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  // Direct exports still validate without any WebAssembly namespace at all.
  const mock = createMockExports();
  assert.equal(loadCoreWasm({ exports: mock, WebAssembly: null }).capabilities, 0x7e);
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
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: compileFail }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED && err.cause.message === 'bad binary',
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
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: instanceFail }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED && err.cause.message === 'link failure',
  );
  // Generic compile failure from injected Module ctor without CompileError name.
  const plainModuleFail = { Module: class { constructor() { throw new Error('boom'); } }, Instance: class {} };
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: plainModuleFail }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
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

  // Direct exports return shape and instance return shape.
  assert.equal(
    loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => mock }).exports,
    mock,
  );
  assert.equal(
    loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => ({ exports: mock }) }).exports,
    mock,
  );
  // Real instantiation through injected instantiate.
  const real = loadCoreWasm({
    wasmBytes: bytes,
    WebAssembly: null,
    instantiate: (input, imports) => new WebAssembly.Instance(new WebAssembly.Module(input), imports),
  });
  assert.equal(real.capabilities, 0x7e);
  assert.ok(real.memory instanceof WebAssembly.Memory);

  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: () => ({}) }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  assert.throws(
    () => loadCoreWasm({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: () => {
        const err = new Error('compile gone');
        err.name = 'CompileError';
        throw err;
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  assert.throws(
    () => loadCoreWasm({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: () => {
        throw new Error('instantiate gone');
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, WebAssembly: null, instantiate: async () => ({ exports: mock }) }),
    (err) => err.code === CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
  // Mock instantiate bypassing bytes still validates the header first.
  assert.throws(
    () => loadCoreWasm({
      wasmBytes: new Uint8Array(4),
      WebAssembly: null,
      instantiate: () => ({ exports: mock }),
    }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_BYTES,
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

  assert.throws(
    () => loadCoreWasm({ loadBytes: () => null }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => loadCoreWasm({ loadBytes: () => undefined }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  assert.throws(
    () => loadCoreWasm({
      loadBytes: () => {
        throw new Error('read failed');
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE && err.cause.message === 'read failed',
  );
  assert.throws(
    () => loadCoreWasm({ loadBytes: async () => bytes }),
    (err) => err.code === CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: Promise.resolve(bytes) }),
    (err) => err.code === CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
  assert.throws(
    () => loadCoreWasm({ wasmModule: Promise.resolve(module) }),
    (err) => err.code === CORE_LOADER_ERROR.ASYNC_LOAD_REQUIRED,
  );
  assert.throws(
    () => loadCoreWasm({ loadBytes: () => new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]) }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  assert.throws(
    () => loadCoreWasm({ loadBytes: () => ({ not: 'wasm' }) }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
});

// ---------------------------------------------------------------------------
// 8. Async loader
// ---------------------------------------------------------------------------

test('loadCoreWasmAsync resolves Promise bytes, async loadBytes and async WebAssembly.instantiate', async () => {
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

  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ abiVersion: 2 }) }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
  );
});

test('loadCoreWasmAsync fail-closed on bad bytes, compile failures, missing exports and memory violations', async () => {
  const validMagic = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: new Uint8Array(0) }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_BYTES,
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: new Uint8Array([...validMagic, 0xff, 0xff]) }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ omitExports: ['air_layout_abi_version'] }) }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('air_layout_abi_version'),
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ memoryCount: 2, extraMemoryExportNames: ['memory2'] }) }),
    (err) => err.code === CORE_LOADER_ERROR.MULTIPLE_MEMORIES,
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ memoryMemoryName: 'linear_memory' }) }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_MEMORY,
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: buildCoreWasm({ omitExports: ['fs_glyph_bbox'] }) }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.includes('fs_glyph_bbox'),
  );
  await assert.rejects(
    loadCoreWasmAsync({}),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
  );
  await assert.rejects(
    loadCoreWasmAsync(null),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
  );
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

  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: bytes, WebAssembly: null }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_UNAVAILABLE,
  );
  await assert.rejects(
    loadCoreWasmAsync({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: async () => {
        const err = new Error('compile err');
        err.name = 'CompileError';
        throw err;
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_COMPILE_FAILED,
  );
  await assert.rejects(
    loadCoreWasmAsync({
      wasmBytes: bytes,
      WebAssembly: null,
      instantiate: async () => {
        throw new Error('link err');
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: bytes, WebAssembly: null, instantiate: async () => ({}) }),
    (err) => err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
  );

  // Async loader falls back to Module+Instance when WA.instantiate is absent.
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
  assert.equal(viaCtor.capabilities, 0x7e);

  // Rejected source promises fail closed as invalid source.
  await assert.rejects(
    loadCoreWasmAsync({
      wasmBytes: Promise.reject(new Error('network')),
    }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE && err.cause.message === 'network',
  );
  await assert.rejects(
    loadCoreWasmAsync({
      loadBytes: async () => {
        throw new Error('read err');
      },
    }),
    (err) => err.code === CORE_LOADER_ERROR.INVALID_WASM_SOURCE && err.cause.message === 'read err',
  );
  assert.equal((await loadCoreWasmAsync({ loadBytes: async () => mock })).exports, mock);
  assert.equal((await loadCoreWasmAsync({ exports: mock })).exports, mock);
});

// ---------------------------------------------------------------------------
// 9. Existing committed wasm fixtures fail closed (partial kernels are rejected)
// ---------------------------------------------------------------------------

test('existing per-kernel dist wasm artifacts fail closed with the exact missing export list', () => {
  const layoutBytes = readBytes(FIXTURE_URLS.layout);
  const layoutError = captureThrow(() => loadCoreWasm({ wasmBytes: layoutBytes }));
  assert.equal(layoutError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(layoutError.missing.length, 109 - 34);
  assert.ok(layoutError.missing.includes('air_core_abi_version'));
  assert.ok(layoutError.missing.includes('air_core_capabilities'));
  assert.ok(layoutError.missing.includes('air_style_abi_version'));
  assert.ok(layoutError.missing.includes('air_render_abi_version'));
  assert.ok(layoutError.missing.includes('fs_parse_face'));
  assert.ok(!layoutError.missing.some((name) => name.startsWith('air_layout_')));

  const fontBytes = readBytes(FIXTURE_URLS.font);
  const fontError = captureThrow(() => loadCoreWasm({ wasmBytes: fontBytes }));
  assert.equal(fontError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(fontError.missing.length, 109 - 15);
  assert.ok(fontError.missing.includes('air_core_abi_version'));
  assert.ok(fontError.missing.includes('air_layout_abi_version'));
  assert.ok(!fontError.missing.some((name) => name.startsWith('fs_')));

  // Module metadata path produces the same fail-closed result without instantiation.
  const moduleError = captureThrow(() => validateCoreModule(new WebAssembly.Module(layoutBytes)));
  assert.equal(moduleError.code, CORE_LOADER_ERROR.MISSING_EXPORT);
  assert.equal(moduleError.missing.length, 75);
});

test('existing per-kernel dist wasm artifacts also fail closed through loadCoreWasmAsync', async () => {
  const layoutBytes = readBytes(FIXTURE_URLS.layout);
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: layoutBytes }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.length === 75,
  );
  const styleBytes = readBytes(FIXTURE_URLS.style);
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes: styleBytes }),
    (err) => err.code === CORE_LOADER_ERROR.MISSING_EXPORT && err.missing.length === 109 - 15,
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
