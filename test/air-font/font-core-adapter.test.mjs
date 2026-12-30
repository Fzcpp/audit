// M131: pure JS font-shaper namespace adapter over injected unified-core
// exports/memory: fail-closed ABI/capability/memory/argument checks, typed
// native status errors, mock exports plus the committed real dist wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FONT_CORE_ABI_VERSION,
  FONT_CORE_ABI_VERSION_V4,
  FONT_CORE_ABI_VERSION_V5,
  FONT_CORE_CAPABILITY,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_KNOWN_CAPABILITIES_V4,
  FONT_CORE_KNOWN_CAPABILITIES_V5,
  FONT_CORE_SUPPORTED_ABI_VERSIONS,
  FONT_CORE_REQUIRED_FUNCTIONS,
  FONT_CORE_REQUIRED_EXPORTS,
  FONT_CORE_ERROR,
  FONT_CORE_PARSE_STATUS,
  FONT_CORE_GLYPH_BBOX_STATUS,
  FONT_CORE_SHAPING,
  FontCoreAdapterError,
  createFontCoreAdapter,
  resolveFontCoreAdapter,
  isFontCoreAdapter,
  default as defaultExport,
} from '../../src/air-font/font-core-adapter.mjs';
import { buildMinimalTtf } from './fixture.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);

function freshRealInstance() {
  const bytes = new Uint8Array(fs.readFileSync(WASM_URL));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function withCoreProbes(exportsObj, probes = {}) {
  const out = { ...exportsObj };
  if ('abi' in probes) out.air_core_abi_version = probes.abi;
  if ('caps' in probes) out.air_core_capabilities = probes.caps;
  return out;
}

function assertClose(actual, expected, epsilon = 1e-4, label = '') {
  assert.equal(typeof actual, 'number', `${label} must be a number`);
  assert.ok(Number.isFinite(actual), `${label} must be finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label}: ${actual} not within ${epsilon} of ${expected}`);
}

function expectError(fn, code, check) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a ${code} FontCoreAdapterError`);
  assert.ok(thrown instanceof FontCoreAdapterError, `expected FontCoreAdapterError, got ${thrown.name}: ${thrown.message}`);
  assert.ok(thrown instanceof Error);
  assert.equal(thrown.code, code, `expected code ${code}, got ${thrown.code}: ${thrown.message}`);
  assert.equal(thrown.errorCode, code);
  assert.equal(typeof thrown.message, 'string');
  assert.ok(thrown.message.startsWith('font-core-adapter:'));
  if (check) check(thrown);
  return thrown;
}

function createMockFontCore(options = {}) {
  let buffer = new ArrayBuffer(options.memorySize ?? 4096);
  const inputPtr = options.inputPtr ?? 256;
  const outputPtr = options.outputPtr ?? 1024;
  const calls = [];
  const state = {
    capacity: 0,
    parsedFace: null,
    get buffer() { return buffer; },
  };
  const memory = {
    get buffer() { return buffer; },
  };
  const record = (name, ...args) => {
    if (options.recordCalls !== false) calls.push([name, ...args]);
  };
  const advanceFor = (cp) => {
    if (!state.parsedFace) return 0;
    if (cp === 65) return 9.5;
    if (cp === 86) return 9.8;
    return 8;
  };
  const exportsObj = {
    memory,
    fs_input_capacity: () => {
      record('fs_input_capacity');
      return state.capacity;
    },
    fs_input_ensure_capacity: (bytes) => {
      record('fs_input_ensure_capacity', bytes);
      state.capacity = bytes;
      if (bytes > 0 && inputPtr + bytes > buffer.byteLength) {
        buffer = new ArrayBuffer(Math.max(inputPtr + bytes, buffer.byteLength * 2, 1024));
      }
      return inputPtr;
    },
    fs_input_ptr: () => {
      record('fs_input_ptr');
      return inputPtr;
    },
    fs_parse_face: (faceIndex, fontSizePx) => {
      record('fs_parse_face', faceIndex, fontSizePx);
      const status = typeof options.parseStatus === 'function'
        ? options.parseStatus(faceIndex, fontSizePx)
        : (options.parseStatus ?? 0);
      state.parsedFace = status === 0 ? { faceIndex, fontSizePx } : null;
      return status;
    },
    fs_units_per_em: () => (state.parsedFace ? 1000 : 0),
    fs_font_hash: () => (state.parsedFace ? 0x0badf00d : 0),
    fs_ascender_px: () => (state.parsedFace ? 12.8 : 0),
    fs_descender_px: () => (state.parsedFace ? -3.2 : 0),
    fs_line_height_px: () => (state.parsedFace ? 16 : 0),
    fs_advance_of: (cp) => {
      record('fs_advance_of', cp);
      return advanceFor(cp);
    },
    fs_kern_of: (left, right) => {
      record('fs_kern_of', left, right);
      if (!state.parsedFace) return 0;
      return left === 65 && right === 86 ? -0.75 : 0;
    },
    fs_glyph_bbox: (cp) => {
      record('fs_glyph_bbox', cp);
      if (options.glyphBbox) return options.glyphBbox(cp, { buffer, inputPtr, outputPtr, state });
      if (!state.parsedFace) return 1;
      if (cp === 65) {
        const dv = new DataView(buffer);
        dv.setFloat32(outputPtr, -20, true);
        dv.setFloat32(outputPtr + 4, -10, true);
        dv.setFloat32(outputPtr + 8, 580, true);
        dv.setFloat32(outputPtr + 12, 720, true);
        return 0;
      }
      if (cp === 0x4e00) return 3;
      return 2;
    },
    fs_output_ptr: () => {
      record('fs_output_ptr');
      return outputPtr;
    },
    fs_fill_advances: (count) => {
      record('fs_fill_advances', count);
      if (options.fillAdvances) return options.fillAdvances(count, { buffer, inputPtr, outputPtr, state });
      if (!state.parsedFace) return 0;
      const dv = new DataView(buffer);
      for (let i = 0; i < count; i += 1) {
        const cp = dv.getUint32(inputPtr + i * 4, true);
        dv.setFloat32(outputPtr + i * 4, advanceFor(cp), true);
      }
      return count;
    },
    fs_check_shaping: (count) => {
      record('fs_check_shaping', count);
      if (options.checkShaping) return options.checkShaping(count, { buffer, inputPtr, outputPtr, state });
      if (!state.parsedFace) return 0;
      const dv = new DataView(buffer);
      const cps = [];
      for (let i = 0; i < count; i += 1) cps.push(dv.getUint32(inputPtr + i * 4, true));
      if (cps.includes(0x4e00)) return 42;
      if (cps.length >= 2 && cps[0] === 65 && cps[1] === 86) return 41;
      return 0;
    },
  };
  if (options.core) {
    for (const [name, fn] of Object.entries(options.core)) exportsObj[name] = fn;
  }
  if (options.overrides) Object.assign(exportsObj, options.overrides);
  if (options.omitMemoryExport) delete exportsObj.memory;
  return { exports: exportsObj, memory, state, calls, inputPtr, outputPtr };
}

function callsFor(mock, name) {
  return mock.calls.filter((entry) => entry[0] === name);
}

// ---------------------------------------------------------------------------
// Surface, constants, hygiene
// ---------------------------------------------------------------------------

test('M131 exports the font-shaper namespace contract constants', () => {
  assert.equal(defaultExport, createFontCoreAdapter);
  assert.equal(FONT_CORE_ABI_VERSION, 3);
  assert.equal(FONT_CORE_ABI_VERSION_V4, 4);
  assert.equal(FONT_CORE_ABI_VERSION_V5, 5);
  assert.equal(FONT_CORE_CAPABILITY.FONT, 0x10);
  assert.equal(FONT_CORE_CAPABILITY.SHARED_MEMORY, 0x20);
  assert.equal(FONT_CORE_CAPABILITY.ARENA_HANDOFF, 0x1000);
  assert.equal(FONT_CORE_CAPABILITY.RENDER_FILTERS_GROUPS, 0x2000);
  assert.equal(FONT_CORE_CAPABILITY.RENDER_RESOURCES, 0x4000);
  assert.equal(FONT_CORE_CAPABILITY.RENDER_FILTER_MATRIX, 0x400000);
  assert.equal(FONT_CORE_CAPABILITY.RENDER_BG_GEOMETRY, 0x800000);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES, 0x1ffe);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES_V5, 0x3fffffe);
  assert.deepEqual([...FONT_CORE_SUPPORTED_ABI_VERSIONS], [1, 2, 3, 4, 5]);
  assert.equal(FONT_CORE_REQUIRED_FUNCTIONS.length, 15);
  assert.equal(FONT_CORE_REQUIRED_EXPORTS.length, 16);
  assert.equal(FONT_CORE_REQUIRED_EXPORTS[0], 'memory');
  assert.equal(new Set(FONT_CORE_REQUIRED_FUNCTIONS).size, 15);
  for (const name of FONT_CORE_REQUIRED_FUNCTIONS) {
    assert.ok(name.startsWith('fs_'), `unexpected export name ${name}`);
    assert.ok(FONT_CORE_REQUIRED_EXPORTS.includes(name));
  }
  for (const required of [
    'fs_input_ensure_capacity',
    'fs_input_ptr',
    'fs_parse_face',
    'fs_advance_of',
    'fs_kern_of',
    'fs_glyph_bbox',
    'fs_check_shaping',
    'fs_fill_advances',
  ]) {
    assert.ok(FONT_CORE_REQUIRED_FUNCTIONS.includes(required), `missing ${required}`);
  }
  assert.equal(FONT_CORE_PARSE_STATUS.INVALID_FONT_SIZE, 7);
  assert.equal(FONT_CORE_GLYPH_BBOX_STATUS.NO_OUTLINE, 3);
  assert.equal(FONT_CORE_SHAPING.UNSUPPORTED_LIGATURE, 41);
  assert.equal(FONT_CORE_SHAPING.UNSUPPORTED_CONTEXTUAL, 42);
  assert.equal(Object.isFrozen(FONT_CORE_CAPABILITY), true);
  assert.equal(Object.isFrozen(FONT_CORE_REQUIRED_FUNCTIONS), true);
  assert.equal(Object.isFrozen(FONT_CORE_ERROR), true);
  const codes = Object.values(FONT_CORE_ERROR);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) assert.equal(typeof code, 'string');
});

test('M131 font-core-adapter.mjs is runtime hygienic (no node:/host globals/eval/CRLF/drive letters)', () => {
  const raw = fs.readFileSync(new URL('../../src/air-font/font-core-adapter.mjs', import.meta.url), 'utf8');
  assert.equal(raw.includes('\r'), false, 'must use LF line endings');
  const forbidden = [
    /\bfrom\s+['"]node:/,
    /\bimport\s*\(\s*['"]node:/,
    /\brequire\s*\(\s*['"]node:/,
    /\bdocument\b/,
    /\bwindow\b/,
    /\bHTMLElement\b/,
    /\bgetComputedStyle\b/,
    /\belementFromPoint\b/,
    /\bMutationObserver\b/,
    /\bcustomElements\b/,
    /\.measureText\s*\(/,
    /\bctx\.measureText\b/,
    /\bHTMLCanvasElement\b/,
    /\bgetContext\s*\(/,
    /\beval\s*\(/,
    /\bnew\s+Function\b/,
    /[A-Za-z]:[\\/]/,
  ];
  for (const re of forbidden) {
    assert.equal(re.test(raw), false, `font-core-adapter.mjs contains forbidden pattern ${re}`);
  }
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false);
});

// ---------------------------------------------------------------------------
// Source resolution and injection aliases
// ---------------------------------------------------------------------------

test('M131 resolve/create source semantics and option type errors', () => {
  assert.equal(resolveFontCoreAdapter(undefined), null);
  assert.equal(resolveFontCoreAdapter(null), null);
  assert.equal(resolveFontCoreAdapter({}), null);
  assert.equal(resolveFontCoreAdapter({ capabilities: 0x7e }), null);
  expectError(() => createFontCoreAdapter(), FONT_CORE_ERROR.INVALID_SOURCE);
  expectError(() => createFontCoreAdapter(null), FONT_CORE_ERROR.INVALID_SOURCE);
  expectError(() => createFontCoreAdapter({}), FONT_CORE_ERROR.INVALID_SOURCE);
  expectError(() => createFontCoreAdapter({ capabilities: 0x7e }), FONT_CORE_ERROR.INVALID_SOURCE);
  for (const bad of ['exports', 42, true, [], new Uint8Array(4)]) {
    expectError(() => createFontCoreAdapter(bad), FONT_CORE_ERROR.INVALID_OPTIONS);
    expectError(() => resolveFontCoreAdapter(bad), FONT_CORE_ERROR.INVALID_OPTIONS);
  }
});

test('M131 accepts raw exports, instance-like, wrapper and alias injections', () => {
  const forms = [
    ['raw exports', (m) => m.exports],
    ['instance-like', (m) => ({ exports: m.exports })],
    ['exports+memory', (m) => ({ exports: m.exports, memory: m.memory })],
    ['fontExports (memory from exports)', (m) => ({ fontExports: m.exports })],
    ['fontExports + memory', (m) => ({ fontExports: funcsOnly(m.exports), memory: m.memory })],
    ['fsExports + sharedMemory', (m) => ({ fsExports: funcsOnly(m.exports), sharedMemory: m.memory })],
    ['wasmExports + wasmMemory', (m) => ({ wasmExports: funcsOnly(m.exports), wasmMemory: m.memory })],
    ['fontWasmExports + coreMemory', (m) => ({ fontWasmExports: funcsOnly(m.exports), coreMemory: m.memory })],
    ['coreExports + fontMemory', (m) => ({ coreExports: funcsOnly(m.exports), fontMemory: m.memory })],
    ['fontCore wrapper', (m) => ({ fontCore: { exports: funcsOnly(m.exports), memory: m.memory } })],
    ['core wrapper', (m) => ({ core: { exports: funcsOnly(m.exports), memory: m.memory } })],
    ['unifiedCore wrapper', (m) => ({ unifiedCore: { exports: funcsOnly(m.exports), memory: m.memory } })],
    ['fontInstance', (m) => ({ fontInstance: { exports: m.exports } })],
    ['wasmInstance', (m) => ({ wasmInstance: { exports: m.exports } })],
    ['fontCore { instance, memory }', (m) => ({ fontCore: { instance: { exports: m.exports }, memory: m.memory } })],
    ['wrapper with nested exports', (m) => ({ fontCore: { exports: m.exports } })],
  ];
  for (const [label, build] of forms) {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter(build(mock));
    assert.equal(adapter.mode, 'standalone', label);
    assert.equal(adapter.namespace, 'font', label);
    assert.equal(adapter.capabilities, null, label);
    assert.equal(adapter.coreAbiVersion, null, label);
    assert.equal(adapter.memory, mock.memory, label);
    assert.equal(adapter.disposed, false, label);
    assert.equal(typeof adapter.exports.fs_parse_face, 'function', label);
    assert.equal(isFontCoreAdapter(adapter), true, label);
    assert.equal(createFontCoreAdapter(adapter), adapter, label);
    assert.equal(resolveFontCoreAdapter(adapter), adapter, label);
    assert.deepEqual(adapter.describe(), {
      mode: 'standalone',
      namespace: 'font',
      coreAbiVersion: null,
      capabilities: null,
      disposed: false,
    }, label);
    assert.equal(Object.isFrozen(adapter), true, label);
    assert.deepEqual(adapter.parseFace(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 }, label);
    assert.equal(adapter.advanceOf(65), 9.5, label);
    assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), false, label);
  }
});

test('M131 aliases resolving to the same exports/memory are accepted; differing bindings conflict', () => {
  const mock = createMockFontCore();
  const fns = funcsOnly(mock.exports);
  const adapter = createFontCoreAdapter({
    fontExports: fns,
    fontCore: { exports: fns, memory: mock.memory },
    memory: mock.memory,
  });
  assert.equal(adapter.memory, mock.memory);
  assert.equal(adapter.exports, fns);
  adapter.parseFace(0, 16);
  assert.equal(adapter.advanceOf(65), 9.5);

  const other = createMockFontCore();
  expectError(() => createFontCoreAdapter({
    fontExports: funcsOnly(mock.exports),
    wasmExports: funcsOnly(other.exports),
    memory: mock.memory,
  }), FONT_CORE_ERROR.INJECTION_CONFLICT, (err) => {
    assert.deepEqual(err.conflict, ['fontExports', 'wasmExports']);
  });
});

test('M131 rejects malformed injection values, hostile getters and missing fs_* exports', () => {
  const mock = createMockFontCore();
  expectError(() => createFontCoreAdapter({ fontExports: 'nope' }), FONT_CORE_ERROR.INVALID_EXPORTS, (err) => {
    assert.equal(err.source, 'fontExports');
  });
  expectError(() => createFontCoreAdapter({ fontCore: 42, memory: mock.memory }), FONT_CORE_ERROR.INVALID_EXPORTS);
  expectError(() => createFontCoreAdapter({ fontCore: { exports: 'nope', memory: mock.memory } }), FONT_CORE_ERROR.INVALID_EXPORTS, (err) => {
    assert.equal(err.reason, 'exports-not-object');
  });
  expectError(() => createFontCoreAdapter({ fontCore: { instance: 7, memory: mock.memory } }), FONT_CORE_ERROR.INVALID_EXPORTS, (err) => {
    assert.equal(err.reason, 'instance-not-object');
  });

  const hostileOptions = {};
  Object.defineProperty(hostileOptions, 'fontExports', {
    enumerable: true,
    get() { throw new Error('options boom'); },
  });
  expectError(() => createFontCoreAdapter(hostileOptions), FONT_CORE_ERROR.INVALID_OPTIONS, (err) => {
    assert.equal(err.key, 'fontExports');
    assert.equal(err.cause.message, 'options boom');
  });

  const noGlyphBbox = funcsOnly(mock.exports);
  delete noGlyphBbox.fs_glyph_bbox;
  delete noGlyphBbox.fs_check_shaping;
  expectError(() => createFontCoreAdapter({ fontExports: noGlyphBbox, memory: mock.memory }), FONT_CORE_ERROR.MISSING_EXPORTS, (err) => {
    assert.deepEqual(err.missing, ['fs_glyph_bbox', 'fs_check_shaping']);
  });

  const nonCallable = funcsOnly(mock.exports);
  nonCallable.fs_advance_of = 'not a function';
  expectError(() => createFontCoreAdapter({ fontExports: nonCallable, memory: mock.memory }), FONT_CORE_ERROR.MISSING_EXPORTS, (err) => {
    assert.deepEqual(err.missing, ['fs_advance_of']);
  });

  const hostileExports = funcsOnly(mock.exports);
  Object.defineProperty(hostileExports, 'fs_kern_of', {
    enumerable: true,
    get() { throw new Error('kern getter boom'); },
  });
  expectError(() => createFontCoreAdapter({ fontExports: hostileExports, memory: mock.memory }), FONT_CORE_ERROR.INVALID_EXPORTS, (err) => {
    assert.equal(err.exportName, 'fs_kern_of');
    assert.equal(err.cause.message, 'kern getter boom');
  });

  expectError(() => createFontCoreAdapter({ fontExports: {} }), FONT_CORE_ERROR.MISSING_EXPORTS, (err) => {
    assert.equal(err.missing.length, 15);
  });
});

// ---------------------------------------------------------------------------
// Memory validation
// ---------------------------------------------------------------------------

test('M131 memory validation fails closed on missing, wrong-type, empty and conflicting memories', () => {
  const mock = createMockFontCore();
  expectError(() => createFontCoreAdapter({ fontExports: funcsOnly(mock.exports) }), FONT_CORE_ERROR.MEMORY_INVALID, (err) => {
    assert.equal(err.reason, 'missing');
  });

  const invalidMemories = [
    ['bare ArrayBuffer', new ArrayBuffer(4096), 'not-memory'],
    ['bare view', new Uint8Array(16), 'not-memory'],
    ['plain object', {}, 'invalid-buffer'],
    ['string buffer', { buffer: 'nope' }, 'invalid-buffer'],
    ['empty buffer', { buffer: new ArrayBuffer(0) }, 'invalid-buffer'],
    ['view buffer', { buffer: new Uint8Array(16) }, 'invalid-buffer'],
    ['null buffer', { buffer: null }, 'invalid-buffer'],
  ];
  for (const [label, badMemory, reason] of invalidMemories) {
    expectError(
      () => createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: badMemory }),
      FONT_CORE_ERROR.MEMORY_INVALID,
      (err) => {
        assert.equal(err.source, 'options.memory', label);
        assert.equal(err.reason, reason, label);
      },
    );
  }

  const throwingMemory = { get buffer() { throw new Error('memory getter boom'); } };
  expectError(
    () => createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: throwingMemory }),
    FONT_CORE_ERROR.MEMORY_INVALID,
    (err) => {
      assert.equal(err.reason, 'buffer-getter');
      assert.equal(err.cause.message, 'memory getter boom');
    },
  );

  const wrapperThrowingMemory = {
    exports: funcsOnly(mock.exports),
    get memory() { throw new Error('wrapper memory boom'); },
  };
  expectError(
    () => createFontCoreAdapter({ fontCore: wrapperThrowingMemory }),
    FONT_CORE_ERROR.MEMORY_INVALID,
    (err) => {
      assert.equal(err.source, 'fontCore.memory');
      assert.equal(err.cause.message, 'wrapper memory boom');
    },
  );

  const other = createMockFontCore();
  expectError(
    () => createFontCoreAdapter({ fontExports: mock.exports, memory: other.memory }),
    FONT_CORE_ERROR.MEMORY_MISMATCH,
    (err) => {
      assert.deepEqual(err.sources, ['exports.memory', 'options.memory']);
    },
  );
  expectError(
    () => createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: other.memory },
      memory: mock.memory,
    }),
    FONT_CORE_ERROR.MEMORY_MISMATCH,
    (err) => {
      assert.equal(err.sources.length, 2);
      assert.ok(err.sources.includes('options.memory'));
      assert.ok(err.sources.includes('fontCore.memory'));
    },
  );

  expectError(() => createFontCoreAdapter({ memory: mock.memory }), FONT_CORE_ERROR.MISSING_EXPORTS, (err) => {
    assert.equal(err.reason, 'memory-without-exports');
    assert.equal(err.missing.length, 15);
  });
  expectError(() => createFontCoreAdapter({ memory: {} }), FONT_CORE_ERROR.MEMORY_INVALID);
});

test('M131 SharedArrayBuffer-backed memory is accepted and staged through', () => {
  if (typeof SharedArrayBuffer !== 'function') return;
  const sab = new SharedArrayBuffer(4096);
  const memory = { buffer: sab };
  const mock = createMockFontCore({ omitMemoryExport: true, overrides: { fs_input_capacity: () => 16 } });
  const adapter = createFontCoreAdapter({ fontExports: mock.exports, memory });
  const staged = adapter.stageInput(new Uint8Array([1, 2, 3, 4]));
  assert.equal(staged.byteLength, 4);
  const view = new Uint8Array(sab, staged.ptr, 4);
  assert.deepEqual(Array.from(view), [1, 2, 3, 4]);
});

// ---------------------------------------------------------------------------
// Unified core ABI and capability validation
// ---------------------------------------------------------------------------

test('M131 unified core ABI v1 + FONT capability masks are accepted and described', () => {
  for (const caps of [0x10, 0x12, 0x1e, 0x32, 0x7e]) {
    const mock = createMockFontCore();
    const exportsObj = withCoreProbes(funcsOnly(mock.exports), {
      abi: () => 1,
      caps: () => caps,
    });
    const adapter = createFontCoreAdapter({ fontExports: exportsObj, memory: mock.memory });
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, 1);
    assert.equal(adapter.capabilities, caps);
    assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), true);
    assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.SHARED_MEMORY), (caps & 0x20) !== 0);
    assert.equal(
      adapter.hasCapability(FONT_CORE_CAPABILITY.FONT | FONT_CORE_CAPABILITY.SHARED_MEMORY),
      (caps & 0x30) === 0x30,
    );
    assert.equal(adapter.hasCapability(0), false);
    assert.equal(adapter.hasCapability(-1), false);
    assert.equal(adapter.hasCapability(1.5), false);
    assert.equal(adapter.hasCapability('16'), false);
    assert.deepEqual(adapter.describe(), {
      mode: 'unified-core',
      namespace: 'font',
      coreAbiVersion: 1,
      capabilities: caps,
      disposed: false,
    });
    assert.equal(Object.isFrozen(adapter.describe()), true);
    adapter.parseFace(0, 16);
    assert.equal(adapter.advanceOf(65), 9.5);
  }
});

test('M131 unified core validation rejects bad capability masks fail-closed', () => {
  const cases = [
    [0x08, FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED, (err) => assert.equal(err.requiredBit, 0x10)],
    [0x02, FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED],
    [0x00, FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED],
    [0x11, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'reserved-bit')],
    [0x1010, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => {
      assert.equal(err.reason, 'unknown-bits');
      assert.equal(err.unknownBits, 0x1000);
    }],
    [0x80000010, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'unknown-bits')],
    [0xffffffff, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'reserved-bit')],
    ['0x7e', FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
    [NaN, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
    [-1, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
    [1.5, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
    [0x100000000, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
    [undefined, FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32')],
  ];
  for (const [caps, code, check] of cases) {
    const mock = createMockFontCore();
    const exportsObj = withCoreProbes(funcsOnly(mock.exports), {
      abi: () => 1,
      caps: () => caps,
    });
    expectError(
      () => createFontCoreAdapter({ fontExports: exportsObj, memory: mock.memory }),
      code,
      check,
    );
  }
});

test('M131 unified core probes: incomplete, throwing, wrong version and foreign namespace detection', () => {
  const make = (probes) => {
    const mock = createMockFontCore();
    const exportsObj = withCoreProbes(funcsOnly(mock.exports), probes);
    return () => createFontCoreAdapter({ fontExports: exportsObj, memory: mock.memory });
  };

  expectError(make({ abi: () => 1 }), FONT_CORE_ERROR.CORE_PROBES_MISSING, (err) => {
    assert.deepEqual(err.missing, ['air_core_capabilities']);
  });
  expectError(make({ caps: () => 0x7e }), FONT_CORE_ERROR.CORE_PROBES_MISSING, (err) => {
    assert.deepEqual(err.missing, ['air_core_abi_version']);
  });
  expectError(make({ abi: 1, caps: () => 0x7e }), FONT_CORE_ERROR.CORE_PROBES_MISSING, (err) => {
    assert.deepEqual(err.missing, ['air_core_abi_version']);
  });
  expectError(make({ abi: () => 1, caps: null }), FONT_CORE_ERROR.CORE_PROBES_MISSING, (err) => {
    assert.deepEqual(err.missing, ['air_core_capabilities']);
  });

  for (const badAbi of [0, 6, -1, 1.5, '1', null, NaN, Infinity, 0x100000001]) {
    expectError(make({ abi: () => badAbi, caps: () => 0x7e }), FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH, (err) => {
      assert.equal(err.expected, 3);
      assert.deepEqual([...err.supported], [1, 2, 3, 4, 5]);
    });
  }

  expectError(make({ abi: () => { throw new Error('abi trap'); }, caps: () => 0x7e }), FONT_CORE_ERROR.CORE_PROBE_FAILED, (err) => {
    assert.equal(err.probe, 'air_core_abi_version');
    assert.equal(err.cause.message, 'abi trap');
  });
  expectError(make({ abi: () => 1, caps: () => { throw new Error('caps trap'); } }), FONT_CORE_ERROR.CORE_PROBE_FAILED, (err) => {
    assert.equal(err.probe, 'air_core_capabilities');
    assert.equal(err.cause.message, 'caps trap');
  });

  const mock = createMockFontCore();
  const foreign = { ...funcsOnly(mock.exports), air_layout_abi_version: () => 2 };
  expectError(
    () => createFontCoreAdapter({ fontExports: foreign, memory: mock.memory }),
    FONT_CORE_ERROR.CORE_PROBES_MISSING,
    (err) => {
      assert.deepEqual(err.missing, ['air_core_abi_version', 'air_core_capabilities']);
    },
  );
});

test('M131 wrapper-declared capabilities are validated and must agree with export probes', () => {
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: 0x7e },
    });
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.coreAbiVersion, null);
    assert.equal(adapter.capabilities, 0x7e);
    assert.equal(adapter.hasCapability(0x10), true);
  }
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: { mask: 0x12 } },
    });
    assert.equal(adapter.capabilities, 0x12);
  }
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, airCoreCapabilities: 0x20 | 0x10 },
    });
    assert.equal(adapter.capabilities, 0x30);
  }
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter({
      exports: funcsOnly(mock.exports),
      memory: mock.memory,
      capabilities: 0x7e,
    });
    assert.equal(adapter.mode, 'unified-core');
    assert.equal(adapter.capabilities, 0x7e);
    assert.equal(adapter.coreAbiVersion, null);
  }
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: [0x10, 0x10] },
    });
    assert.equal(adapter.capabilities, 0x10);
  }
  {
    const mock = createMockFontCore();
    expectError(() => createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: [0x10, 0x7e] },
    }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'disagree'));
  }
  {
    const mock = createMockFontCore();
    expectError(() => createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: 0x08 },
    }), FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED);
  }
  {
    const mock = createMockFontCore();
    expectError(() => createFontCoreAdapter({
      fontCore: { exports: funcsOnly(mock.exports), memory: mock.memory, capabilities: 'x' },
    }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => assert.equal(err.reason, 'not-u32'));
  }
  {
    const mock = createMockFontCore();
    const exportsObj = withCoreProbes(funcsOnly(mock.exports), { abi: () => 1, caps: () => 0x10 });
    expectError(() => createFontCoreAdapter({
      fontCore: { exports: exportsObj, memory: mock.memory, capabilities: 0x7e },
    }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => {
      assert.equal(err.reason, 'mismatch');
      assert.equal(err.expected, 0x10);
      assert.equal(err.actual, 0x7e);
    });
    const adapter = createFontCoreAdapter({
      fontCore: { exports: exportsObj, memory: mock.memory, capabilities: 0x10 },
    });
    assert.equal(adapter.capabilities, 0x10);
    assert.equal(adapter.coreAbiVersion, 1);
  }
  {
    const mock = createMockFontCore();
    const wrapper = {
      exports: funcsOnly(mock.exports),
      memory: mock.memory,
      get capabilities() { throw new Error('caps getter boom'); },
    };
    expectError(() => createFontCoreAdapter({ fontCore: wrapper }), FONT_CORE_ERROR.CAPABILITIES_INVALID, (err) => {
      assert.equal(err.cause.message, 'caps getter boom');
    });
  }
  {
    const mock = createMockFontCore();
    const wrapper = {
      exports: funcsOnly(mock.exports),
      memory: mock.memory,
      capabilities: { get mask() { throw new Error('mask getter boom'); } },
    };
    expectError(() => createFontCoreAdapter({ fontCore: wrapper }), FONT_CORE_ERROR.CAPABILITIES_INVALID);
  }
});

// ---------------------------------------------------------------------------
// Input staging and memory growth
// ---------------------------------------------------------------------------

test('M131 inputPtr/inputCapacity/ensureInputCapacity validate arguments and capacity', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  assert.equal(adapter.inputPtr(), 256);
  assert.equal(adapter.inputCapacity(), 0);

  const ensured = adapter.ensureInputCapacity(400);
  assert.deepEqual(ensured, { ptr: 256, capacity: 400 });
  assert.equal(adapter.inputCapacity(), 400);
  assert.equal(adapter.inputPtr(), 256);

  const ensuredZero = adapter.ensureInputCapacity(0);
  assert.deepEqual(ensuredZero, { ptr: 256, capacity: 0 });

  const ensureCallsBefore = callsFor(mock, 'fs_input_ensure_capacity').length;
  for (const bad of [-1, 1.5, NaN, Infinity, '4', null, 2 ** 32]) {
    expectError(() => adapter.ensureInputCapacity(bad), FONT_CORE_ERROR.INVALID_INPUT_LENGTH);
  }
  assert.equal(callsFor(mock, 'fs_input_ensure_capacity').length, ensureCallsBefore);
});

test('M131 ensureInputCapacity fail-closed on short capacity, bad pointers and traps', () => {
  {
    const mock = createMockFontCore({
      overrides: {
        fs_input_ensure_capacity: () => 256,
        fs_input_capacity: () => 8,
      },
    });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    expectError(() => adapter.ensureInputCapacity(16), FONT_CORE_ERROR.INPUT_CAPACITY_SHORT, (err) => {
      assert.equal(err.requested, 16);
      assert.equal(err.capacity, 8);
      assert.equal(err.pointer, 256);
    });
  }
  {
    const mock = createMockFontCore({
      overrides: {
        fs_input_ensure_capacity: () => 0xffff0000,
        fs_input_capacity: () => 16,
      },
    });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    expectError(() => adapter.stageInput(new Uint8Array(16)), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, (err) => {
      assert.equal(err.target, 'input');
      assert.equal(err.pointer, 0xffff0000);
    });
  }
  {
    const mock = createMockFontCore({
      overrides: {
        fs_input_ensure_capacity: () => 0,
        fs_input_capacity: () => 16,
      },
    });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    expectError(() => adapter.stageInput(new Uint8Array(16)), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, (err) => {
      assert.equal(err.reason, 'null-pointer');
    });
  }
  {
    const mock = createMockFontCore({
      overrides: {
        fs_input_ensure_capacity: () => { throw new Error('ensure trap'); },
      },
    });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    expectError(() => adapter.ensureInputCapacity(8), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (err) => {
      assert.equal(err.exportName, 'fs_input_ensure_capacity');
      assert.equal(err.cause.message, 'ensure trap');
    });
  }
  {
    const mock = createMockFontCore({ overrides: { fs_input_ptr: () => '256' } });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    expectError(() => adapter.inputPtr(), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
      assert.equal(err.exportName, 'fs_input_ptr');
    });
  }
  {
    const mock = createMockFontCore({ overrides: { fs_input_ptr: () => -1 } });
    const adapter = createFontCoreAdapter({ fontExports: funcsOnly(mock.exports), memory: mock.memory });
    assert.equal(adapter.inputPtr(), 0xffffffff);
  }
});

test('M131 stageInput copies bytes/views and re-reads memory.buffer after growth', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  const payload = Uint8Array.from([9, 8, 7, 6, 5]);
  assert.deepEqual(adapter.stageInput(payload), { ptr: 256, byteLength: 5 });
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, 256, 5)), [9, 8, 7, 6, 5]);

  assert.deepEqual(adapter.stageInput(payload.buffer), { ptr: 256, byteLength: 5 });
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, 256, 5)), [9, 8, 7, 6, 5]);

  const dv = new DataView(payload.buffer);
  assert.deepEqual(adapter.stageInput(dv), { ptr: 256, byteLength: 5 });
  assert.deepEqual(Array.from(new Uint8Array(mock.memory.buffer, 256, 5)), [9, 8, 7, 6, 5]);

  const empty = adapter.stageInput(new Uint8Array(0));
  assert.equal(empty.byteLength, 0);
  assert.equal(empty.ptr, 256);

  for (const bad of [{}, 'bytes', 123, null]) {
    expectError(() => adapter.stageInput(bad), FONT_CORE_ERROR.INVALID_ARGUMENT);
  }

  const growth = createMockFontCore({ memorySize: 64, inputPtr: 16 });
  const initialBuffer = growth.memory.buffer;
  assert.equal(initialBuffer.byteLength, 64);
  const growthAdapter = createFontCoreAdapter(growth);
  const big = new Uint8Array(400);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 7 + 3) & 0xff;
  const staged = growthAdapter.stageInput(big);
  assert.equal(staged.ptr, 16);
  assert.equal(staged.byteLength, 400);
  assert.notEqual(growth.memory.buffer, initialBuffer);
  assert.ok(growth.memory.buffer.byteLength >= 416);
  assert.deepEqual(new Uint8Array(growth.memory.buffer, 16, 400), big);
  assert.deepEqual(Array.from(new Uint8Array(initialBuffer)), new Array(64).fill(0));
});

test('M131 stageCodePoints validates code points and writes LE u32 values', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  const staged = adapter.stageCodePoints(['A', 0x1f600, '中']);
  assert.deepEqual(staged, { ptr: 256, count: 3, byteLength: 12 });
  const dv = new DataView(mock.memory.buffer);
  assert.equal(dv.getUint32(256, true), 65);
  assert.equal(dv.getUint32(260, true), 0x1f600);
  assert.equal(dv.getUint32(264, true), 0x4e2d);
  assert.equal(adapter.stageCodePoints([]).count, 0);

  for (const bad of ['', 'AV', -1, 1.5, NaN, 0x110000, {}, null]) {
    expectError(() => adapter.stageCodePoints([bad]), FONT_CORE_ERROR.INVALID_CODE_POINT);
  }
  expectError(() => adapter.stageCodePoints('AV'.split('').concat([''])), FONT_CORE_ERROR.INVALID_CODE_POINT);
  expectError(() => adapter.stageCodePoints({}), FONT_CORE_ERROR.INVALID_CODE_POINT);
});

// ---------------------------------------------------------------------------
// parseFace and metrics
// ---------------------------------------------------------------------------

test('M131 parseFace validates arguments, records f32 size and maps native statuses', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  assert.deepEqual(adapter.parseFace(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 });
  assert.deepEqual(callsFor(mock, 'fs_parse_face'), [['fs_parse_face', 0, 16]]);

  const size = 16.26;
  assert.deepEqual(adapter.parseFace(2, size), {
    ok: true,
    status: 0,
    faceIndex: 2,
    fontSizePx: Math.fround(size),
  });

  const parseCallsBefore = callsFor(mock, 'fs_parse_face').length;
  for (const badFace of [-1, 1.5, NaN, '0', 0x100000000, null]) {
    expectError(() => adapter.parseFace(badFace, 16), FONT_CORE_ERROR.INVALID_FACE_INDEX);
  }
  for (const badSize of [0, -1, NaN, Infinity, '16', null, 1e39, 1e-50]) {
    expectError(() => adapter.parseFace(0, badSize), FONT_CORE_ERROR.INVALID_FONT_SIZE);
  }
  assert.equal(callsFor(mock, 'fs_parse_face').length, parseCallsBefore);

  for (const [status, reason] of [
    [1, 'unknown-magic'],
    [2, 'face-index-out-of-bounds'],
    [3, 'malformed-font'],
    [4, 'no-head-table'],
    [5, 'no-hhea-table'],
    [6, 'no-maxp-table'],
    [7, 'invalid-font-size'],
    [8, 'zero-units-per-em'],
    [9, 'unsupported-cmap-format'],
    [99, 'unknown'],
  ]) {
    const failing = createMockFontCore({ parseStatus: status });
    const failingAdapter = createFontCoreAdapter(failing);
    expectError(() => failingAdapter.parseFace(3, 20), FONT_CORE_ERROR.PARSE_FAILED, (err) => {
      assert.equal(err.nativeCode, status);
      assert.equal(err.parseErrorCode, status);
      assert.equal(err.parseError, reason);
      assert.equal(err.faceIndex, 3);
      assert.equal(err.fontSizePx, 20);
    });
  }

  const throwing = createMockFontCore({
    overrides: { fs_parse_face: () => { throw new Error('parse trap'); } },
  });
  const throwingAdapter = createFontCoreAdapter({ fontExports: funcsOnly(throwing.exports), memory: throwing.memory });
  expectError(() => throwingAdapter.parseFace(0, 16), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (err) => {
    assert.equal(err.exportName, 'fs_parse_face');
    assert.equal(err.cause.message, 'parse trap');
  });

  for (const badReturn of [1.5, '0', NaN, 0x100000000]) {
    const weird = createMockFontCore({ overrides: { fs_parse_face: () => badReturn } });
    const weirdAdapter = createFontCoreAdapter({ fontExports: funcsOnly(weird.exports), memory: weird.memory });
    expectError(() => weirdAdapter.parseFace(0, 16), FONT_CORE_ERROR.INVALID_RESULT);
  }
});

test('M131 metrics getters return typed values and reject invalid results', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  assert.equal(adapter.unitsPerEm(), 0);
  assert.equal(adapter.fontHash(), 0);
  assert.equal(adapter.ascenderPx(), 0);
  assert.equal(adapter.descenderPx(), 0);
  assert.equal(adapter.lineHeightPx(), 0);

  adapter.parseFace(0, 16);
  assert.equal(adapter.unitsPerEm(), 1000);
  assert.equal(adapter.fontHash(), 0x0badf00d);
  assert.equal(adapter.ascenderPx(), 12.8);
  assert.equal(adapter.descenderPx(), -3.2);
  assert.equal(adapter.lineHeightPx(), 16);
  assert.equal(adapter.outputPtr(), 1024);

  const badU32 = createMockFontCore({ overrides: { fs_units_per_em: () => '1000' } });
  const badU32Adapter = createFontCoreAdapter({ fontExports: funcsOnly(badU32.exports), memory: badU32.memory });
  expectError(() => badU32Adapter.unitsPerEm(), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.exportName, 'fs_units_per_em');
  });

  const signedHash = createMockFontCore({ overrides: { fs_font_hash: () => -1 } });
  const signedHashAdapter = createFontCoreAdapter({ fontExports: funcsOnly(signedHash.exports), memory: signedHash.memory });
  assert.equal(signedHashAdapter.fontHash(), 0xffffffff);

  const badNumber = createMockFontCore({ overrides: { fs_ascender_px: () => NaN } });
  const badNumberAdapter = createFontCoreAdapter({ fontExports: funcsOnly(badNumber.exports), memory: badNumber.memory });
  expectError(() => badNumberAdapter.ascenderPx(), FONT_CORE_ERROR.INVALID_RESULT);

  const badLine = createMockFontCore({ overrides: { fs_line_height_px: () => Infinity } });
  const badLineAdapter = createFontCoreAdapter({ fontExports: funcsOnly(badLine.exports), memory: badLine.memory });
  expectError(() => badLineAdapter.lineHeightPx(), FONT_CORE_ERROR.INVALID_RESULT);

  const badOutput = createMockFontCore({ overrides: { fs_output_ptr: () => 'x' } });
  const badOutputAdapter = createFontCoreAdapter({ fontExports: funcsOnly(badOutput.exports), memory: badOutput.memory });
  expectError(() => badOutputAdapter.outputPtr(), FONT_CORE_ERROR.INVALID_RESULT);
});

// ---------------------------------------------------------------------------
// advanceOf / kernOf
// ---------------------------------------------------------------------------

test('M131 advanceOf and kernOf accept code points, validate inputs and reject non-finite results', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  adapter.parseFace(0, 16);

  assert.equal(adapter.advanceOf(65), 9.5);
  assert.equal(adapter.advanceOf('A'), 9.5);
  assert.equal(adapter.advanceOf(0x1f600), 8);
  assert.equal(adapter.kernOf(65, 86), -0.75);
  assert.equal(adapter.kernOf('A', 'V'), -0.75);
  assert.equal(adapter.kernOf(86, 65), 0);
  assert.deepEqual(callsFor(mock, 'fs_advance_of'), [
    ['fs_advance_of', 65],
    ['fs_advance_of', 65],
    ['fs_advance_of', 0x1f600],
  ]);
  assert.deepEqual(callsFor(mock, 'fs_kern_of'), [
    ['fs_kern_of', 65, 86],
    ['fs_kern_of', 65, 86],
    ['fs_kern_of', 86, 65],
  ]);

  for (const bad of ['AV', '', -1, 1.5, NaN, 0x110000, {}, null, undefined]) {
    expectError(() => adapter.advanceOf(bad), FONT_CORE_ERROR.INVALID_CODE_POINT);
  }
  expectError(() => adapter.kernOf(65, 'AV'), FONT_CORE_ERROR.INVALID_CODE_POINT, (err) => {
    assert.equal(err.label, 'rightCodePoint');
  });
  expectError(() => adapter.kernOf(-1, 86), FONT_CORE_ERROR.INVALID_CODE_POINT, (err) => {
    assert.equal(err.label, 'leftCodePoint');
  });

  const nanAdvance = createMockFontCore({ overrides: { fs_advance_of: () => NaN } });
  const nanAdvanceAdapter = createFontCoreAdapter({ fontExports: funcsOnly(nanAdvance.exports), memory: nanAdvance.memory });
  expectError(() => nanAdvanceAdapter.advanceOf(65), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.exportName, 'fs_advance_of');
  });

  const infKern = createMockFontCore({ overrides: { fs_kern_of: () => Infinity } });
  const infKernAdapter = createFontCoreAdapter({ fontExports: funcsOnly(infKern.exports), memory: infKern.memory });
  expectError(() => infKernAdapter.kernOf(65, 86), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
    assert.equal(err.exportName, 'fs_kern_of');
  });
});

// ---------------------------------------------------------------------------
// fillAdvances
// ---------------------------------------------------------------------------

test('M131 fillAdvances stages code points, reads output and supports out buffers', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  adapter.parseFace(0, 16);

  const values = adapter.fillAdvances([65, 86, 0x1f600]);
  assert.ok(values instanceof Float32Array);
  assert.equal(values.length, 3);
  assert.equal(values[0], 9.5);
  assert.equal(values[1], Math.fround(9.8));
  assert.equal(values[2], 8);
  assert.deepEqual(callsFor(mock, 'fs_fill_advances'), [['fs_fill_advances', 3]]);
  const dv = new DataView(mock.memory.buffer);
  assert.equal(dv.getUint32(256, true), 65);
  assert.equal(dv.getUint32(260, true), 86);
  assert.equal(dv.getUint32(264, true), 0x1f600);

  const fromString = adapter.fillAdvances('AV');
  assert.equal(fromString.length, 2);
  assert.equal(fromString[0], 9.5);
  assert.equal(fromString[1], Math.fround(9.8));

  const fromSet = adapter.fillAdvances(new Set([65, 'V']));
  assert.deepEqual(Array.from(fromSet), Array.from(fromString));

  const out = new Float32Array(4);
  out[2] = 123;
  out[3] = 456;
  const returned = adapter.fillAdvances([65, 86], out);
  assert.equal(returned, out);
  assert.equal(out[0], 9.5);
  assert.equal(out[1], Math.fround(9.8));
  assert.equal(out[2], 123);
  assert.equal(out[3], 456);

  expectError(() => adapter.fillAdvances([65, 86], new Float32Array(1)), FONT_CORE_ERROR.INVALID_ARGUMENT, (err) => {
    assert.equal(err.argument, 'out');
  });
  expectError(() => adapter.fillAdvances([65], [9]), FONT_CORE_ERROR.INVALID_ARGUMENT);

  mock.calls.length = 0;
  const empty = adapter.fillAdvances([]);
  assert.ok(empty instanceof Float32Array);
  assert.equal(empty.length, 0);
  assert.deepEqual(mock.calls, [['fs_fill_advances', 0]]);
});

test('M131 fillAdvances fails closed on incomplete writes, bad outputs and invalid code points', () => {
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter(mock);
    expectError(() => adapter.fillAdvances([65]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, (err) => {
      assert.equal(err.expected, 1);
      assert.equal(err.written, 0);
      assert.equal(err.nativeCode, 0);
    });
  }
  {
    const mock = createMockFontCore({ fillAdvances: () => 2 });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65, 86, 0x1f600]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, (err) => {
      assert.equal(err.expected, 3);
      assert.equal(err.written, 2);
    });
  }
  {
    const mock = createMockFontCore({ fillAdvances: () => 5 });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, (err) => {
      assert.equal(err.expected, 1);
      assert.equal(err.written, 5);
    });
  }
  {
    const mock = createMockFontCore({
      fillAdvances: (count, ctx) => {
        if (count > 0) new DataView(ctx.buffer).setFloat32(ctx.outputPtr, Number.NaN, true);
        return count;
      },
    });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65]), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
      assert.equal(err.exportName, 'fs_fill_advances');
      assert.equal(err.index, 0);
    });
  }
  {
    const mock = createMockFontCore({ outputPtr: 1025 });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65]), FONT_CORE_ERROR.MEMORY_ALIGNMENT, (err) => {
      assert.equal(err.target, 'output');
      assert.equal(err.pointer, 1025);
      assert.equal(err.alignment, 4);
    });
  }
  {
    const mock = createMockFontCore({
      outputPtr: 4092,
      fillAdvances: (count) => count,
    });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65, 86]), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, (err) => {
      assert.equal(err.target, 'output');
      assert.equal(err.pointer, 4092);
      assert.equal(err.byteLength, 8);
      assert.equal(err.memoryByteLength, 4096);
    });
  }
  {
    const mock = createMockFontCore();
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.fillAdvances([65, 'too long']), FONT_CORE_ERROR.INVALID_CODE_POINT, (err) => {
      assert.equal(err.label, 'codePoints[1]');
    });
  }
});

// ---------------------------------------------------------------------------
// glyphBBox
// ---------------------------------------------------------------------------

test('M131 glyphBBox reads four f32 font-unit values and maps bbox status codes', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  adapter.parseFace(0, 16);

  assert.deepEqual(adapter.glyphBBox(65), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.deepEqual(adapter.glyphBBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  expectError(() => adapter.glyphBBox(66), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 2);
    assert.equal(err.bboxCode, 2);
    assert.equal(err.bboxReason, 'no-glyph');
    assert.equal(err.codePoint, 66);
  });
  expectError(() => adapter.glyphBBox(0x4e00), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 3);
    assert.equal(err.bboxReason, 'no-outline');
  });
  expectError(() => adapter.glyphBBox(-1), FONT_CORE_ERROR.INVALID_CODE_POINT);

  const noFace = createMockFontCore();
  const noFaceAdapter = createFontCoreAdapter(noFace);
  expectError(() => noFaceAdapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 1);
    assert.equal(err.bboxReason, 'no-face');
  });

  const unknownStatus = createMockFontCore({ glyphBbox: () => 9 });
  const unknownAdapter = createFontCoreAdapter(unknownStatus);
  unknownAdapter.parseFace(0, 16);
  expectError(() => unknownAdapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 9);
    assert.equal(err.bboxReason, 'unknown');
  });
});

test('M131 glyphBBox fails closed on misaligned, out-of-range and non-finite output', () => {
  {
    const mock = createMockFontCore({ outputPtr: 1025 });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.MEMORY_ALIGNMENT, (err) => {
      assert.equal(err.target, 'output');
      assert.equal(err.alignment, 4);
    });
  }
  {
    const mock = createMockFontCore({
      outputPtr: 4096,
      glyphBbox: () => 0,
    });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.MEMORY_OUT_OF_BOUNDS, (err) => {
      assert.equal(err.target, 'output');
      assert.equal(err.byteLength, 16);
      assert.equal(err.memoryByteLength, 4096);
    });
  }
  {
    const mock = createMockFontCore({
      glyphBbox: (cp, ctx) => {
        new DataView(ctx.buffer).setFloat32(ctx.outputPtr, Number.NaN, true);
        return 0;
      },
    });
    const adapter = createFontCoreAdapter(mock);
    adapter.parseFace(0, 16);
    expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.INVALID_RESULT, (err) => {
      assert.equal(err.exportName, 'fs_glyph_bbox');
      assert.equal(err.index, 0);
    });
  }
});

// ---------------------------------------------------------------------------
// checkShaping
// ---------------------------------------------------------------------------

test('M131 checkShaping returns structured statuses and rejects unknown codes', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  adapter.parseFace(0, 16);

  assert.deepEqual(adapter.checkShaping([65, 86]), { ok: false, code: 41, reason: 'unsupported-ligature' });
  assert.deepEqual(adapter.checkShaping([65, 0x4e00]), { ok: false, code: 42, reason: 'unsupported-contextual' });
  const dv = new DataView(mock.memory.buffer);
  assert.equal(dv.getUint32(256, true), 65);
  assert.equal(dv.getUint32(260, true), 0x4e00);
  assert.deepEqual(adapter.checkShaping(['A']), { ok: true, code: 0, reason: 'ok' });
  assert.deepEqual(adapter.checkShaping('AV'), { ok: false, code: 41, reason: 'unsupported-ligature' });

  mock.calls.length = 0;
  assert.deepEqual(adapter.checkShaping([]), { ok: true, code: 0, reason: 'ok' });
  assert.deepEqual(mock.calls, [['fs_check_shaping', 0]]);

  expectError(() => adapter.checkShaping([0x110000]), FONT_CORE_ERROR.INVALID_CODE_POINT);

  const unknown = createMockFontCore({ checkShaping: () => 7 });
  const unknownAdapter = createFontCoreAdapter(unknown);
  unknownAdapter.parseFace(0, 16);
  expectError(() => unknownAdapter.checkShaping([65]), FONT_CORE_ERROR.CHECK_SHAPING_FAILED, (err) => {
    assert.equal(err.nativeCode, 7);
  });

  const weird = createMockFontCore({ overrides: { fs_check_shaping: () => 41.5 } });
  const weirdAdapter = createFontCoreAdapter({ fontExports: funcsOnly(weird.exports), memory: weird.memory });
  expectError(() => weirdAdapter.checkShaping([65]), FONT_CORE_ERROR.INVALID_RESULT);

  const throwing = createMockFontCore({
    overrides: { fs_check_shaping: () => { throw new Error('shaping trap'); } },
  });
  const throwingAdapter = createFontCoreAdapter({ fontExports: funcsOnly(throwing.exports), memory: throwing.memory });
  expectError(() => throwingAdapter.checkShaping([65]), FONT_CORE_ERROR.EXPORT_CALL_FAILED, (err) => {
    assert.equal(err.exportName, 'fs_check_shaping');
  });
});

// ---------------------------------------------------------------------------
// Aliases and dispose
// ---------------------------------------------------------------------------

test('M131 ABI-name snake_case aliases and inputEnsureCapacity alias are wired', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  assert.equal(adapter.inputEnsureCapacity, adapter.ensureInputCapacity);
  assert.equal(adapter.input_ptr, adapter.inputPtr);
  assert.equal(adapter.input_capacity, adapter.inputCapacity);
  assert.equal(adapter.input_ensure_capacity, adapter.ensureInputCapacity);
  assert.equal(adapter.parse_face, adapter.parseFace);
  assert.equal(adapter.advance_of, adapter.advanceOf);
  assert.equal(adapter.kern_of, adapter.kernOf);
  assert.equal(adapter.glyph_bbox, adapter.glyphBBox);
  assert.equal(adapter.check_shaping, adapter.checkShaping);
  assert.equal(adapter.fill_advances, adapter.fillAdvances);

  assert.deepEqual(adapter.parse_face(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 });
  assert.equal(adapter.advance_of(65), 9.5);
  assert.equal(adapter.kern_of(65, 86), -0.75);
  assert.deepEqual(adapter.glyph_bbox(65), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.deepEqual(adapter.check_shaping([65]), { ok: true, code: 0, reason: 'ok' });
  assert.equal(adapter.fill_advances([65])[0], 9.5);
  const { ptr } = adapter.input_ensure_capacity(12);
  assert.equal(ptr, 256);
  assert.equal(typeof adapter.input_ptr(), 'number');
  assert.equal(adapter.input_capacity(), 12);
});

test('M131 dispose invalidates every operation and is idempotent', () => {
  const mock = createMockFontCore();
  const adapter = createFontCoreAdapter(mock);
  assert.equal(adapter.dispose(), true);
  assert.equal(adapter.dispose(), false);
  assert.equal(adapter.disposed, true);
  assert.deepEqual(adapter.describe(), {
    mode: 'standalone',
    namespace: 'font',
    coreAbiVersion: null,
    capabilities: null,
    disposed: true,
  });
  const operations = [
    () => adapter.inputPtr(),
    () => adapter.inputCapacity(),
    () => adapter.ensureInputCapacity(4),
    () => adapter.inputEnsureCapacity(4),
    () => adapter.stageInput(new Uint8Array(2)),
    () => adapter.stageCodePoints('A'),
    () => adapter.parseFace(0, 16),
    () => adapter.parse_face(0, 16),
    () => adapter.unitsPerEm(),
    () => adapter.fontHash(),
    () => adapter.ascenderPx(),
    () => adapter.descenderPx(),
    () => adapter.lineHeightPx(),
    () => adapter.advanceOf(65),
    () => adapter.kernOf(65, 86),
    () => adapter.glyphBBox(65),
    () => adapter.checkShaping([65]),
    () => adapter.fillAdvances([65]),
    () => adapter.outputPtr(),
  ];
  for (const op of operations) expectError(op, FONT_CORE_ERROR.DISPOSED);
  expectError(() => createFontCoreAdapter(adapter), FONT_CORE_ERROR.DISPOSED);
  expectError(() => resolveFontCoreAdapter(adapter), FONT_CORE_ERROR.DISPOSED);
  assert.equal(isFontCoreAdapter(adapter), true);
  assert.equal(adapter.hasCapability(0x10), false);
});

// ---------------------------------------------------------------------------
// Real committed dist wasm
// ---------------------------------------------------------------------------

test('M131 real audit_font_shaper.wasm works through an injected Instance (standalone)', () => {
  const instance = freshRealInstance();
  const adapter = createFontCoreAdapter(instance);
  assert.equal(adapter.mode, 'standalone');
  assert.equal(adapter.namespace, 'font');
  assert.equal(adapter.coreAbiVersion, null);
  assert.equal(adapter.capabilities, null);
  assert.equal(adapter.memory, instance.exports.memory);
  assert.equal(typeof adapter.exports.fs_glyph_bbox, 'function');

  assert.equal(adapter.unitsPerEm(), 0);
  assert.equal(adapter.fontHash(), 0);
  assert.equal(adapter.ascenderPx(), 0);
  expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 1);
    assert.equal(err.bboxReason, 'no-face');
  });
  expectError(() => adapter.fillAdvances([65]), FONT_CORE_ERROR.FILL_ADVANCES_FAILED, (err) => {
    assert.equal(err.expected, 1);
    assert.equal(err.written, 0);
  });

  const font = buildMinimalTtf();
  const staged = adapter.stageInput(font);
  assert.equal(staged.byteLength, font.byteLength);
  assert.equal(adapter.inputPtr(), staged.ptr);
  assert.ok(adapter.inputCapacity() >= font.byteLength, 'Font slot capacity is high-water >= requested');
  assert.equal(adapter.inputCapacity() % 64, 0, 'Font slot capacity is 64-byte aligned');

  assert.deepEqual(adapter.parseFace(0, 16), { ok: true, status: 0, faceIndex: 0, fontSizePx: 16 });
  assert.equal(adapter.unitsPerEm(), 1000);
  const hash = adapter.fontHash();
  assert.ok(Number.isInteger(hash) && hash > 0 && hash <= 0xffffffff);
  assertClose(adapter.ascenderPx(), 12.8, 1e-4, 'ascenderPx');
  assertClose(adapter.descenderPx(), -3.2, 1e-4, 'descenderPx');
  assertClose(adapter.lineHeightPx(), 16, 1e-4, 'lineHeightPx');
  assertClose(adapter.advanceOf(65), 9.6, 1e-4, 'advanceOf(A)');
  assertClose(adapter.advanceOf('A'), 9.6, 1e-4, 'advanceOf("A")');
  assertClose(adapter.kernOf(65, 86), -0.8, 1e-4, 'kernOf(A,V)');
  assertClose(adapter.kernOf(86, 65), -0.48, 1e-4, 'kernOf(V,A)');

  const advances = adapter.fillAdvances([65, 86, 0x1f600]);
  assert.ok(advances instanceof Float32Array);
  assert.equal(advances.length, 3);
  assertClose(advances[0], 9.6, 1e-4, 'fill[0]');
  assertClose(advances[1], 9.92, 1e-4, 'fill[1]');
  assertClose(advances[2], 8, 1e-4, 'fill[2]');

  // The code-point fill overwrote the input staging buffer; restage + reparse.
  adapter.stageInput(font);
  adapter.parseFace(0, 16);
  assert.equal(adapter.unitsPerEm(), 1000);
  assert.equal(adapter.fontHash(), hash);
  assert.deepEqual(adapter.checkShaping([65, 86]), { ok: true, code: 0, reason: 'ok' });

  expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 3);
    assert.equal(err.bboxReason, 'no-outline');
  });

  adapter.stageInput(new Uint8Array(64));
  expectError(() => adapter.parseFace(0, 16), FONT_CORE_ERROR.PARSE_FAILED, (err) => {
    assert.equal(err.nativeCode, 1);
    assert.equal(err.parseErrorCode, 1);
    assert.equal(err.parseError, 'unknown-magic');
    assert.equal(err.faceIndex, 0);
    assert.equal(err.fontSizePx, 16);
  });
  expectError(() => adapter.glyphBBox(65), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 1);
    assert.equal(err.bboxReason, 'no-face');
  });

  assert.equal(adapter.dispose(), true);
  expectError(() => adapter.advanceOf(65), FONT_CORE_ERROR.DISPOSED);
});

test('M131 real audit_font_shaper.wasm glyphBBox outlines and unified-core wrapper shape', () => {
  const instance = freshRealInstance();
  const wrapped = withCoreProbes(funcsOnly(instance.exports), {
    abi: () => 2,
    caps: () => 0xffe,
  });
  const adapter = createFontCoreAdapter({ exports: wrapped, memory: instance.exports.memory });
  assert.equal(adapter.mode, 'unified-core');
  assert.equal(adapter.coreAbiVersion, 2);
  assert.equal(adapter.capabilities, 0xffe);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), true);
  assert.equal(adapter.hasCapability(FONT_CORE_CAPABILITY.SHARED_MEMORY), true);

  // M256: core ABI v3 handles with the 0x1ffe known mask (incl. CAP_ARENA_HANDOFF)
  // are accepted too; per-ABI unknown bits stay rejected.
  const wrappedV3 = withCoreProbes(funcsOnly(instance.exports), {
    abi: () => 3,
    caps: () => 0x1ffe,
  });
  const adapterV3 = createFontCoreAdapter({ exports: wrappedV3, memory: instance.exports.memory });
  assert.equal(adapterV3.mode, 'unified-core');
  assert.equal(adapterV3.coreAbiVersion, 3);
  assert.equal(adapterV3.capabilities, 0x1ffe);
  expectError(
    () => createFontCoreAdapter({
      exports: withCoreProbes(funcsOnly(instance.exports), { abi: () => 2, caps: () => 0x1ffe }),
      memory: instance.exports.memory,
    }),
    FONT_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x1000,
  );

  // M376: core ABI v4 handles with the 0x7ffe known mask (bits 1..14 incl.
  // CAP_RENDER_FILTERS_GROUPS 0x2000 and CAP_RENDER_RESOURCES 0x4000) are
  // accepted; v3 still rejects bits above 0x1ffe.
  const wrappedV4 = withCoreProbes(funcsOnly(instance.exports), {
    abi: () => 4,
    caps: () => 0x7ffe,
  });
  const adapterV4 = createFontCoreAdapter({ exports: wrappedV4, memory: instance.exports.memory });
  assert.equal(adapterV4.mode, 'unified-core');
  assert.equal(adapterV4.coreAbiVersion, 4);
  assert.equal(adapterV4.capabilities, 0x7ffe);
  expectError(
    () => createFontCoreAdapter({
      exports: withCoreProbes(funcsOnly(instance.exports), { abi: () => 3, caps: () => 0x7ffe }),
      memory: instance.exports.memory,
    }),
    FONT_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x6000,
  );
  expectError(
    () => createFontCoreAdapter({
      exports: withCoreProbes(funcsOnly(instance.exports), { abi: () => 4, caps: () => 0xfffe }),
      memory: instance.exports.memory,
    }),
    FONT_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x8000,
  );

  // M444/M456: core ABI v5 handles with the 0x3fffffe known mask (bits 1..25
  // incl. CAP_RENDER_FILTER_MATRIX 0x400000, CAP_RENDER_BG_GEOMETRY 0x800000,
  // CAP_LAYOUT_STICKY_V1 0x1000000 and CAP_STYLE_SELECTOR_QUERY 0x2000000)
  // are accepted; v4 still rejects bits above 0x7ffe.
  const wrappedV5 = withCoreProbes(funcsOnly(instance.exports), {
    abi: () => 5,
    caps: () => 0x3fffffe,
  });
  const adapterV5 = createFontCoreAdapter({ exports: wrappedV5, memory: instance.exports.memory });
  assert.equal(adapterV5.mode, 'unified-core');
  assert.equal(adapterV5.coreAbiVersion, 5);
  assert.equal(adapterV5.capabilities, 0x3fffffe);
  expectError(
    () => createFontCoreAdapter({
      exports: withCoreProbes(funcsOnly(instance.exports), { abi: () => 4, caps: () => 0xfffffe }),
      memory: instance.exports.memory,
    }),
    FONT_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0xff8000,
  );
  expectError(
    () => createFontCoreAdapter({
      exports: withCoreProbes(funcsOnly(instance.exports), { abi: () => 5, caps: () => 0x7fffffe }),
      memory: instance.exports.memory,
    }),
    FONT_CORE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits' && err.unknownBits === 0x4000000,
  );

  const font = buildCustomTtf({
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    glyph0Advance: 500,
    charAdvances: { A: 600 },
    glyphBoxes: { A: { xMin: -20, yMin: -10, xMax: 580, yMax: 720 } },
  });
  adapter.stageInput(font);
  adapter.parseFace(0, 20);
  assert.equal(adapter.unitsPerEm(), 1000);
  assert.deepEqual(adapter.glyphBBox(65), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  assert.deepEqual(adapter.glyphBBox('A'), { xMin: -20, yMin: -10, xMax: 580, yMax: 720 });
  expectError(() => adapter.glyphBBox(66), FONT_CORE_ERROR.GLYPH_BBOX_FAILED, (err) => {
    assert.equal(err.nativeCode, 2);
    assert.equal(err.bboxReason, 'no-glyph');
  });
  assertClose(adapter.advanceOf(65), 12, 1e-4, 'advanceOf(A) at 20px');

  // Wrapper-declared capability mask without export probes still fails closed.
  const second = freshRealInstance();
  const wrapperOnly = createFontCoreAdapter({
    fontCore: {
      exports: funcsOnly(second.exports),
      memory: second.exports.memory,
      capabilities: 0x10,
    },
  });
  assert.equal(wrapperOnly.mode, 'unified-core');
  assert.equal(wrapperOnly.coreAbiVersion, null);
  assert.equal(wrapperOnly.capabilities, 0x10);
});
