/**
 * M118 tests: pure JS core bootstrap over a loaded unified core
 * `{ exports, memory, capabilities }`.
 *
 * Covers core-contract validation (ABI probe, capability mask self-consistency,
 * shared memory identity), capability-gated binding construction for the four
 * namespaces (layout/style/render/font), M113/M114 injection payload shapes
 * verified against the real dist wasm artifacts and their adapters, M103
 * session registries, non-allocating rust-owned arena metadata (M169: JS
 * never bump-allocates over core.memory; M190: canonical Rust audit-arena
 * constants mirrored from core-arena-layout.mjs), and fail-closed missing
 * export / ABI / memory / option errors.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_BOOTSTRAP_ARENA_OWNER,
  CORE_BOOTSTRAP_ARENA_SOURCE,
  CORE_BOOTSTRAP_ERROR as E,
  CORE_BOOTSTRAP_NAMESPACES,
  CORE_BOOTSTRAP_SCHEMA,
  CORE_NAMESPACE_ABI_VERSION,
  CoreBootstrapError,
  bootstrapCore,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';
import { SharedArena } from '../../src/air-kernel-core/shared-arena.mjs';
import {
  CORE_ARENA_CANONICAL_CONSTANTS,
  CORE_ARENA_DEFAULT_RESERVE_ALIGN,
  CORE_ARENA_JS_ALLOCATES,
  CORE_ARENA_MAX_ALIGN,
  CORE_ARENA_MAX_BYTES,
  CORE_ARENA_MIN_SLOT_CAPACITY,
  CORE_ARENA_OWNER,
  CORE_ARENA_SLOTS,
  CORE_ARENA_SLOT_ALIGN,
  CORE_ARENA_SOURCE,
} from '../../src/air-kernel-core/core-arena-layout.mjs';
import {
  CORE_CAP,
  CORE_KNOWN_MASK,
  CORE_NAMESPACES,
  CORE_NAMESPACE_CAP,
} from '../../src/air-kernel-core/capability-router.mjs';
import { CORE_NAMESPACE_EXPORTS } from '../../src/air-kernel-core/core-loader.mjs';
import { createRustLayout, hasDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import {
  createRenderPlanKernel,
  resolveRenderPlanKernel,
  resolveRuntimeRenderPlanKernel,
} from '../../src/air-runtime/render-plan-kernel.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { createStyleKernelBridge } from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import {
  DISPLAY,
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';

const WASM_URLS = {
  core: new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  layout: new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url),
  style: new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url),
  render: new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url),
  font: new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url),
};

const EMPTY_RENDER_INPUT = Object.freeze({
  viewport: { width: 10, height: 10 },
  tables: {
    nodes: [],
    children: [],
    styles: [],
    runs: [],
    glyphs: [],
    gradients: [],
    gradientStops: [],
    transforms: [],
  },
});

function loadWasmExports(url) {
  const buf = readFileSync(url);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
}

function wrapRealNamespace(realExports, mask) {
  const exportsObj = {};
  for (const key of Object.keys(realExports)) {
    if (key === '__data_end' || key === '__heap_base') continue;
    exportsObj[key] = realExports[key];
  }
  exportsObj.air_core_abi_version = () => 1;
  exportsObj.air_core_capabilities = () => mask;
  return { exports: exportsObj, memory: realExports.memory, capabilities: mask };
}

function mockCore(options = {}) {
  const {
    mask = 0x7e,
    memory = new WebAssembly.Memory({ initial: 1 }),
    abiVersion = 1,
    overrides = {},
    omit = [],
    includeMemoryOnExports = true,
  } = options;
  const exportsObj = {};
  let nextSession = 1;
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    for (const name of CORE_NAMESPACE_EXPORTS[ns]) exportsObj[name] = () => 0;
  }
  exportsObj.air_layout_abi_version = () => 2;
  exportsObj.air_style_abi_version = () => 1;
  exportsObj.air_render_abi_version = () => 3;
  for (const prefix of ['air_layout', 'air_style', 'air_render']) {
    exportsObj[`${prefix}_session_new`] = () => nextSession++;
    exportsObj[`${prefix}_session_free`] = () => 0;
  }
  exportsObj.air_core_abi_version = () => abiVersion;
  exportsObj.air_core_capabilities = () => mask;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete exportsObj[key];
    else exportsObj[key] = value;
  }
  for (const key of omit) delete exportsObj[key];
  if (includeMemoryOnExports) exportsObj.memory = memory;
  return { exports: exportsObj, memory, capabilities: mask };
}

function makeEl(display, width, height, children = []) {
  const record = createStyleRecord();
  writeStyleU32(record, STYLE_U32.DISPLAY, display);
  writeStyleU32(record, STYLE_U32.WIDTH_U, UNIT.PX);
  writeStyleF32(record, STYLE_U32.WIDTH_U + 1, width);
  writeStyleU32(record, STYLE_U32.HEIGHT_U, UNIT.PX);
  writeStyleF32(record, STYLE_U32.HEIGHT_U + 1, height);
  return { tag: 'DIV', children, record };
}

function expectBootstrapError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreBootstrapError, `expected CoreBootstrapError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'CoreBootstrapError');
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    assert.equal(err.errorCode, code);
    assert.ok(typeof err.message === 'string' && err.message.length > 0);
    if (check) {
      const result = check(err);
      assert.notEqual(result, false, `extra check failed for ${code}: ${err.message}`);
    }
    return true;
  });
}

test('M118 module contract: schema, four namespaces, namespace ABI versions and frozen constants', () => {
  assert.equal(CORE_BOOTSTRAP_SCHEMA, 'air-kernel-core-bootstrap/1');
  assert.deepEqual(CORE_BOOTSTRAP_NAMESPACES, ['layout', 'style', 'render', 'font']);
  assert.equal(CORE_BOOTSTRAP_NAMESPACES, CORE_NAMESPACES);
  assert.deepEqual(CORE_NAMESPACE_ABI_VERSION, { layout: 2, style: 1, render: 3, font: null });
  assert.ok(Object.isFrozen(CORE_NAMESPACE_ABI_VERSION));
  assert.ok(Object.isFrozen(E));
  assert.equal(typeof bootstrapCore, 'function');
  assert.equal(typeof validateBootstrapCore, 'function');
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.ok(CORE_NAMESPACE_EXPORTS[ns].length > 0);
    assert.ok(Number.isInteger(CORE_NAMESPACE_CAP[ns]));
  }
  assert.equal(new CoreBootstrapError('x', 'CODE').name, 'CoreBootstrapError');
});

test('M133 real unified audit-core (capabilities 0x7e, 112 exports) validates with all bindings and no default switch', () => {
  const real = loadWasmExports(WASM_URLS.core);
  assert.equal(real.air_core_abi_version(), 1);
  assert.equal(real.air_core_capabilities(), 0x7e);
  assert.equal(real.air_core_capabilities(), CORE_KNOWN_MASK);
  assert.equal(Object.keys(real).length, 112);
  assert.equal(real.air_layout_abi_version(), 2);
  assert.equal(real.air_style_abi_version(), 1);
  assert.equal(real.air_render_abi_version(), 3);
  const before = hasDefaultLayoutWasmSource();
  const boot = bootstrapCore({ exports: real, memory: real.memory, capabilities: 0x7e });
  assert.equal(hasDefaultLayoutWasmSource(), before);
  assert.equal(before, false);
  assert.equal(boot.schema, CORE_BOOTSTRAP_SCHEMA);
  assert.equal(boot.abiVersion, 1);
  assert.equal(boot.exports, real);
  assert.equal(boot.memory, real.memory);
  assert.equal(boot.capabilities, 0x7e);
  assert.equal(boot.capabilitiesInfo.mask, 0x7e);
  assert.equal(boot.capabilitiesInfo.sharedMemory, true);
  assert.equal(boot.capabilitiesInfo.zeroCopyArena, true);
  assert.equal(boot.capabilitiesInfo.anyNamespace, true);
  assert.deepEqual(boot.capabilitiesInfo.namespaces, { layout: true, style: true, render: true, font: true });
  assert.equal(boot.canUse('layout'), true);
  assert.equal(boot.isAvailable('layout'), true);
  assert.ok(boot.bindings.layout);
  assert.ok(boot.bindings.style);
  assert.ok(boot.bindings.renderPlan);
  assert.ok(boot.bindings.runtime);
  assert.ok(boot.bindings.font);
  const expectedAbiActual = { layout: 2, style: 1, render: 3, font: null };
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, true, `${ns}.claimed`);
    assert.equal(descriptor.available, true, `${ns}.available`);
    assert.equal(descriptor.reason, null, `${ns}.reason`);
    assert.equal(descriptor.abiVersionActual, expectedAbiActual[ns], `${ns}.abiVersionActual`);
    assert.ok(descriptor.exports && typeof descriptor.exports === 'object', `${ns}.exports`);
    assert.equal(descriptor.exports.memory, real.memory, `${ns}.exports.memory`);
    assert.equal(descriptor.exports.air_core_capabilities(), 0x7e, `${ns}.exports capabilities`);
    assert.ok(descriptor.binding, `${ns}.binding`);
    assert.equal(boot.requireBinding(ns), descriptor.binding, `${ns} requireBinding`);
    if (ns === 'font') {
      assert.equal(descriptor.sessions, null);
    } else {
      assert.ok(descriptor.sessions, `${ns}.sessions`);
    }
  }
  assert.equal(boot.namespaces.layout.binding, boot.bindings.layout);
  assert.equal(boot.namespaces.style.binding, boot.bindings.style);
  assert.equal(boot.namespaces.render.binding, boot.bindings.renderPlan);
  assert.equal(boot.namespaces.font.binding, boot.bindings.font);
  assert.deepEqual(boot.describe().bindings, { layout: true, style: true, renderPlan: true, runtime: true, font: true });
  assert.equal(boot.describe().capabilities, 0x7e);
  expectBootstrapError(() => boot.requireBinding('nope'), E.UNKNOWN_NAMESPACE);
  const required = bootstrapCore(
    { exports: real, memory: real.memory, capabilities: 0x7e },
    { require: ['layout', 'style', 'render', 'font'] },
  );
  assert.equal(required.capabilities, 0x7e);
  // Fail-closed preserved: the old skeleton mask 0 now disagrees with the
  // real unified-core probe and must be rejected, not silently accepted.
  expectBootstrapError(
    () => bootstrapCore({ exports: real, memory: real.memory, capabilities: 0 }),
    E.CAPABILITIES_MISMATCH,
    (err) => err.capabilities === 0 && err.probeCapabilities === 0x7e,
  );
  // M169: arena is non-allocating rust-owned metadata, never a raw JS
  // SharedArena bump allocator over core.memory (offset 0 / __heap_base).
  assert.equal(boot.arena, boot.rustOwnedArena);
  assert.equal(boot.arena.source, 'rust-owned');
  assert.equal(boot.arena.owner, 'rust');
  assert.equal(boot.arena.jsAllocates, false);
  assert.equal(boot.arena.memory, real.memory);
  assert.equal(boot.arena.bufferByteLength, real.memory.buffer.byteLength);
  assert.equal(boot.arena.capacityBytes, real.memory.buffer.byteLength);
  assert.ok(Object.isFrozen(boot.arena));
  assert.ok(!(boot.arena instanceof SharedArena));
  assert.equal(typeof boot.arena.reserve, 'undefined');
  assert.equal(typeof boot.arena.allocU8, 'undefined');
  // M190: metadata mirrors the canonical Rust audit-arena layout constants.
  assert.equal(boot.arena.source, CORE_ARENA_SOURCE);
  assert.equal(boot.arena.owner, CORE_ARENA_OWNER);
  assert.equal(boot.arena.jsAllocates, CORE_ARENA_JS_ALLOCATES);
  assert.equal(boot.arena.slotAlign, CORE_ARENA_SLOT_ALIGN);
  assert.equal(boot.arena.slotAlign, 64);
  assert.equal(boot.arena.maxAlign, CORE_ARENA_MAX_ALIGN);
  assert.equal(boot.arena.maxAlign, 64);
  assert.equal(boot.arena.defaultReserveAlign, CORE_ARENA_DEFAULT_RESERVE_ALIGN);
  assert.equal(boot.arena.defaultReserveAlign, 8);
  assert.equal(boot.arena.minSlotCapacity, CORE_ARENA_MIN_SLOT_CAPACITY);
  assert.equal(boot.arena.minSlotCapacity, 0);
  assert.equal(boot.arena.maxBytes, CORE_ARENA_MAX_BYTES);
  assert.equal(boot.arena.maxBytes, 64 * 1024 * 1024);
  assert.equal(boot.arena.slots, CORE_ARENA_SLOTS);
  assert.deepEqual([...boot.arena.slots], ['font', 'style', 'layout', 'render']);
  for (const key of [
    'reserve',
    'reserveAligned',
    'alloc',
    'allocU8',
    'ensure',
    'allocate',
    'grow',
    'offset',
    'cursor',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(boot.arena, key),
      false,
      `JS bump-allocator surface must be absent on arena metadata: ${key}`,
    );
  }
});

test('M133 mock capabilities-0 skeleton core still validates with no bindings and fails closed on require', () => {
  const skeleton = mockCore({ mask: 0 });
  const boot = bootstrapCore(skeleton);
  assert.equal(boot.capabilities, 0);
  assert.equal(boot.capabilitiesInfo.mask, 0);
  assert.equal(boot.capabilitiesInfo.anyNamespace, false);
  assert.equal(boot.canUse('layout'), false);
  assert.equal(boot.isAvailable('layout'), false);
  assert.equal(boot.bindings.layout, null);
  assert.equal(boot.bindings.style, null);
  assert.equal(boot.bindings.renderPlan, null);
  assert.equal(boot.bindings.runtime, null);
  assert.equal(boot.bindings.font, null);
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, false);
    assert.equal(descriptor.available, false);
    assert.equal(descriptor.reason, 'capability-bit-not-set');
    assert.equal(descriptor.exports, null);
    assert.equal(descriptor.sessions, null);
    assert.equal(descriptor.binding, null);
  }
  assert.equal(boot.describe().bindings.layout, false);
  expectBootstrapError(() => boot.requireBinding('layout'), E.BINDING_UNAVAILABLE, (err) => err.namespace === 'layout');
  expectBootstrapError(() => boot.requireBinding('nope'), E.UNKNOWN_NAMESPACE);
  expectBootstrapError(
    () => bootstrapCore(skeleton, { require: ['layout'] }),
    E.CAPABILITY_MISSING,
    (err) => err.namespace === 'layout' && err.capabilityBit === CORE_CAP.LAYOUT && err.capabilities === 0,
  );
});

test('M118 capability routing matrix builds only advertised namespace bindings', () => {
  const cases = [
    { mask: CORE_CAP.LAYOUT, expected: { layout: true, style: false, render: false, font: false } },
    { mask: CORE_CAP.STYLE, expected: { layout: false, style: true, render: false, font: false } },
    { mask: CORE_CAP.RENDER, expected: { layout: false, style: false, render: true, font: false } },
    { mask: CORE_CAP.FONT, expected: { layout: false, style: false, render: false, font: true } },
    { mask: CORE_CAP.LAYOUT | CORE_CAP.RENDER, expected: { layout: true, style: false, render: true, font: false } },
    { mask: CORE_KNOWN_MASK, expected: { layout: true, style: true, render: true, font: true } },
  ];
  for (const { mask, expected } of cases) {
    const core = mockCore({ mask });
    const boot = bootstrapCore(core);
    assert.equal(boot.capabilities, mask);
    for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
      const descriptor = boot.namespaces[ns];
      assert.equal(descriptor.claimed, expected[ns], `mask ${mask}: ${ns}.claimed`);
      assert.equal(descriptor.available, expected[ns], `mask ${mask}: ${ns}.available`);
      assert.equal(boot.canUse(ns), expected[ns], `mask ${mask}: canUse(${ns})`);
      assert.equal(boot.isAvailable(ns), expected[ns], `mask ${mask}: isAvailable(${ns})`);
      if (expected[ns]) {
        assert.equal(descriptor.reason, null);
        assert.ok(descriptor.exports && typeof descriptor.exports === 'object');
        assert.equal(descriptor.exports.memory, core.memory);
        assert.equal(descriptor.exports.air_core_abi_version(), 1);
        assert.equal(descriptor.exports.air_core_capabilities(), mask);
        assert.equal(boot.requireBinding(ns), descriptor.binding);
      } else {
        assert.equal(descriptor.reason, 'capability-bit-not-set');
        assert.equal(descriptor.exports, null);
        assert.equal(descriptor.binding, null);
        assert.equal(descriptor.sessions, null);
        expectBootstrapError(() => boot.requireBinding(ns), E.BINDING_UNAVAILABLE, (err) => err.namespace === ns);
      }
    }
    if (expected.layout) {
      assert.deepEqual(Object.keys(boot.bindings.layout), ['layoutCore']);
      assert.equal(boot.bindings.layout.layoutCore.exports, core.exports);
      assert.equal(boot.bindings.layout.layoutCore.memory, core.memory);
      assert.equal(boot.bindings.layout.layoutCore.capabilities, mask);
      assert.equal(boot.namespaces.layout.binding, boot.bindings.layout);
      assert.ok(boot.namespaces.layout.sessions);
      assert.equal(boot.namespaces.layout.sessions.namespace, 'air_layout');
      assert.equal(boot.namespaces.layout.abiVersionActual, 2);
    } else {
      assert.equal(boot.bindings.layout, null);
      assert.equal(boot.namespaces.layout.sessions, null);
    }
    if (expected.style) {
      assert.equal(boot.bindings.style.namespace, 'style');
      assert.equal(boot.bindings.style.exports, boot.namespaces.style.exports);
      assert.equal(boot.bindings.style.sessions, boot.namespaces.style.sessions);
      assert.equal(boot.bindings.style.sessions.namespace, 'air_style');
      assert.equal(boot.bindings.style.memory, core.memory);
      assert.equal(boot.bindings.style.capabilities, mask);
      assert.equal(boot.namespaces.style.abiVersionActual, 1);
    } else {
      assert.equal(boot.bindings.style, null);
    }
    if (expected.render) {
      assert.deepEqual(Object.keys(boot.bindings.renderPlan), ['core']);
      assert.equal(boot.bindings.renderPlan.core.exports, core.exports);
      assert.equal(boot.bindings.renderPlan.core.memory, core.memory);
      assert.equal(boot.bindings.renderPlan.core.capabilities, mask);
      assert.equal(boot.namespaces.render.binding, boot.bindings.renderPlan);
      assert.equal(boot.namespaces.render.abiVersionActual, 3);
      assert.deepEqual(Object.keys(boot.bindings.runtime), ['unifiedCore']);
      assert.equal(boot.bindings.runtime.unifiedCore.exports, core.exports);
      assert.equal(boot.bindings.runtime.unifiedCore.memory, core.memory);
      assert.equal(boot.bindings.runtime.unifiedCore.capabilities, mask);
    } else {
      assert.equal(boot.bindings.renderPlan, null);
      assert.equal(boot.bindings.runtime, null);
    }
    if (expected.font) {
      assert.equal(boot.bindings.font.namespace, 'font');
      assert.equal(boot.bindings.font.exports, boot.namespaces.font.exports);
      assert.equal(boot.bindings.font.sessions, null);
      assert.equal(boot.namespaces.font.sessions, null);
      assert.equal(boot.namespaces.font.abiVersion, null);
      assert.equal(boot.namespaces.font.abiVersionActual, null);
    } else {
      assert.equal(boot.bindings.font, null);
    }
  }
});

test('M118 options.require asserts advertised namespaces; unknown/invalid options fail closed', () => {
  const core = mockCore({ mask: CORE_CAP.LAYOUT | CORE_CAP.RENDER });
  const boot = bootstrapCore(core, { require: 'layout' });
  assert.equal(boot.namespaces.layout.available, true);
  bootstrapCore(core, { require: ['layout', 'render', 'layout'] });
  assert.equal(bootstrapCore(core, null).namespaces.render.available, true);
  expectBootstrapError(
    () => bootstrapCore(core, { require: ['layout', 'style'] }),
    E.CAPABILITY_MISSING,
    (err) => err.namespace === 'style' && err.capabilityBit === CORE_CAP.STYLE && err.capabilities === core.capabilities,
  );
  expectBootstrapError(() => bootstrapCore(core, { require: ['bogus'] }), E.UNKNOWN_NAMESPACE, (err) => err.namespace === 'bogus');
  expectBootstrapError(() => bootstrapCore(core, { require: 5 }), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, { require: [1] }), E.UNKNOWN_NAMESPACE);
  expectBootstrapError(() => bootstrapCore(core, []), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, 'layout'), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, { extra: true }), E.INVALID_OPTIONS, (err) => err.key === 'extra');
  const hostileOptions = {};
  Object.defineProperty(hostileOptions, 'require', {
    enumerable: true,
    get() {
      throw new Error('options-getter-boom');
    },
  });
  expectBootstrapError(
    () => bootstrapCore(core, hostileOptions),
    E.INVALID_OPTIONS,
    (err) => err.cause instanceof Error && /options-getter-boom/.test(err.cause.message),
  );
});

test('M118 core shape and shared memory validation fail closed', () => {
  for (const bad of [undefined, null, 'core', 42, [], () => {}]) {
    expectBootstrapError(() => bootstrapCore(bad), E.INVALID_CORE);
  }
  const core = mockCore({ mask: 0 });
  expectBootstrapError(() => bootstrapCore({ memory: core.memory, capabilities: 0 }), E.INVALID_EXPORTS);
  expectBootstrapError(() => bootstrapCore({ exports: 'nope', memory: core.memory, capabilities: 0 }), E.INVALID_EXPORTS);
  expectBootstrapError(() => bootstrapCore({ exports: [], memory: core.memory, capabilities: 0 }), E.INVALID_EXPORTS);
  expectBootstrapError(() => bootstrapCore({ exports: core.exports, capabilities: 0 }), E.MEMORY_REQUIRED);
  expectBootstrapError(() => bootstrapCore({ exports: core.exports, memory: null, capabilities: 0 }), E.MEMORY_REQUIRED);
  expectBootstrapError(
    () => bootstrapCore({ exports: core.exports, memory: new ArrayBuffer(1024), capabilities: 0 }),
    E.INVALID_MEMORY,
  );
  expectBootstrapError(
    () => bootstrapCore({ exports: core.exports, memory: new Uint8Array(1024), capabilities: 0 }),
    E.INVALID_MEMORY,
  );
  expectBootstrapError(() => bootstrapCore({ exports: core.exports, memory: {}, capabilities: 0 }), E.INVALID_MEMORY);
  expectBootstrapError(
    () => bootstrapCore({ exports: core.exports, memory: { buffer: new ArrayBuffer(0) }, capabilities: 0 }),
    E.INVALID_MEMORY,
  );
  expectBootstrapError(
    () => bootstrapCore({ exports: core.exports, memory: { buffer: 'nope' }, capabilities: 0 }),
    E.INVALID_MEMORY,
  );
  const memory = new WebAssembly.Memory({ initial: 1 });
  const otherMemoryExports = { ...core.exports, memory: new WebAssembly.Memory({ initial: 1 }) };
  expectBootstrapError(() => bootstrapCore({ exports: otherMemoryExports, memory, capabilities: 0 }), E.MEMORY_MISMATCH);

  // exports.memory may be absent when core.memory is supplied explicitly
  const noMemoryOnExports = mockCore({ mask: 0, includeMemoryOnExports: false });
  const boot = bootstrapCore(noMemoryOnExports);
  assert.equal(boot.memory, noMemoryOnExports.memory);
  assert.equal(boot.bindings.layout, null);

  // hostile getters are wrapped into typed errors with cause preserved
  const hostileCore = {};
  Object.defineProperty(hostileCore, 'exports', {
    enumerable: true,
    get() {
      throw new Error('core-exports-getter');
    },
  });
  expectBootstrapError(
    () => bootstrapCore(hostileCore),
    E.INVALID_CORE,
    (err) => err.key === 'exports' && err.cause instanceof Error,
  );
  const hostileExports = { ...core.exports };
  Object.defineProperty(hostileExports, 'memory', {
    configurable: true,
    get() {
      throw new Error('memory-getter');
    },
  });
  expectBootstrapError(
    () => bootstrapCore({ exports: hostileExports, memory: core.memory, capabilities: 0 }),
    E.INVALID_EXPORTS,
    (err) => err.exportName === 'memory' && err.cause instanceof Error,
  );
  const hostileMemory = {
    get buffer() {
      throw new Error('buffer-getter');
    },
  };
  expectBootstrapError(
    () => bootstrapCore({ exports: core.exports, memory: hostileMemory, capabilities: 0 }),
    E.INVALID_MEMORY,
    (err) => err.reason === 'buffer-getter' && err.cause instanceof Error,
  );

  // validateBootstrapCore returns a frozen normalized core (core-level only)
  const validated = validateBootstrapCore({ exports: core.exports, memory: core.memory, capabilities: 0 });
  assert.ok(Object.isFrozen(validated));
  assert.equal(validated.exports, core.exports);
  assert.equal(validated.memory, core.memory);
  assert.equal(validated.capabilities, 0);
  assert.deepEqual(Object.keys(validated), ['exports', 'memory', 'capabilities']);
});

test('M118 core ABI and capability probe failures are typed and fail closed', () => {
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_abi_version: undefined } })),
    E.MISSING_EXPORT,
    (err) => err.exportName === 'air_core_abi_version' && err.scope === 'core',
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_abi_version: 1 } })),
    E.MISSING_EXPORT,
    (err) => err.exportName === 'air_core_abi_version',
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_capabilities: undefined } })),
    E.MISSING_EXPORT,
    (err) => err.exportName === 'air_core_capabilities',
  );
  const abiThrow = mockCore({
    mask: CORE_CAP.LAYOUT,
    overrides: {
      air_core_abi_version: () => {
        throw new Error('abi-boom');
      },
    },
  });
  expectBootstrapError(
    () => bootstrapCore(abiThrow),
    E.ABI_PROBE_FAILED,
    (err) => err.exportName === 'air_core_abi_version' && err.cause instanceof Error && /abi-boom/.test(err.cause.message),
  );
  const capsThrow = mockCore({
    mask: CORE_CAP.LAYOUT,
    overrides: {
      air_core_capabilities: () => {
        throw new Error('caps-boom');
      },
    },
  });
  expectBootstrapError(
    () => bootstrapCore(capsThrow),
    E.ABI_PROBE_FAILED,
    (err) => err.exportName === 'air_core_capabilities' && err.cause instanceof Error,
  );
  for (const badVersion of [0, 2, -1, 1.5, '1', null]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_abi_version: () => badVersion } });
    expectBootstrapError(
      () => bootstrapCore(core),
      E.ABI_VERSION_MISMATCH,
      (err) => err.scope === 'core' && err.expected === 1 && err.actual === badVersion,
    );
  }
  for (const badMask of [0x01, 0x7f, 0x80, -1, 1.5, '0x02', 0x100000000]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT });
    core.capabilities = badMask;
    expectBootstrapError(() => bootstrapCore(core), E.CAPABILITIES_INVALID, (err) => err.capabilities === badMask);
  }
  for (const badProbe of [0x01, 0x80, 255, '0x02', undefined]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_capabilities: () => badProbe } });
    expectBootstrapError(
      () => bootstrapCore(core),
      E.CAPABILITIES_INVALID,
      (err) => err.source === 'air_core_capabilities',
    );
  }
  const mismatch = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_capabilities: () => 0x06 } });
  expectBootstrapError(
    () => bootstrapCore(mismatch),
    E.CAPABILITIES_MISMATCH,
    (err) => err.capabilities === 0x02 && err.probeCapabilities === 0x06,
  );

  // validateBootstrapCore enforces the core probes but leaves namespace
  // validation to bootstrapCore
  expectBootstrapError(
    () => validateBootstrapCore(mockCore({ mask: 0, overrides: { air_core_abi_version: undefined } })),
    E.MISSING_EXPORT,
  );
  const minimalMemory = new WebAssembly.Memory({ initial: 1 });
  const minimalCore = {
    exports: { air_core_abi_version: () => 1, air_core_capabilities: () => 0x7e },
    memory: minimalMemory,
    capabilities: 0x7e,
  };
  assert.equal(validateBootstrapCore(minimalCore).capabilities, 0x7e);
  expectBootstrapError(
    () => bootstrapCore(minimalCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'layout' && err.missing.length === CORE_NAMESPACE_EXPORTS.layout.length,
  );
});

test('M118 claimed namespace with missing/non-callable exports fails closed', () => {
  const layoutCore = mockCore({ mask: CORE_CAP.LAYOUT, omit: ['air_layout_set_tree'] });
  expectBootstrapError(
    () => bootstrapCore(layoutCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'layout' && err.capabilityBit === CORE_CAP.LAYOUT && err.missing.includes('air_layout_set_tree'),
  );
  const styleCore = mockCore({ mask: CORE_CAP.STYLE, overrides: { air_style_resolve: 0 } });
  expectBootstrapError(
    () => bootstrapCore(styleCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'style' && err.missing.includes('air_style_resolve'),
  );
  const renderCore = mockCore({ mask: CORE_CAP.RENDER, omit: ['air_render_build'] });
  expectBootstrapError(
    () => bootstrapCore(renderCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'render' && err.missing.includes('air_render_build'),
  );
  const fontCore = mockCore({ mask: CORE_CAP.FONT, omit: ['fs_parse_face'] });
  expectBootstrapError(
    () => bootstrapCore(fontCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'font' && err.missing.includes('fs_parse_face'),
  );
  const multiCore = mockCore({
    mask: CORE_CAP.LAYOUT,
    omit: ['air_layout_session_new', 'air_layout_session_free'],
  });
  expectBootstrapError(
    () => bootstrapCore(multiCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.missing.length === 2
      && err.missing.includes('air_layout_session_new')
      && err.missing.includes('air_layout_session_free'),
  );

  // unclaimed namespaces are not inspected
  const onlyLayout = mockCore({ mask: CORE_CAP.LAYOUT });
  for (const ns of ['style', 'render', 'font']) {
    for (const name of CORE_NAMESPACE_EXPORTS[ns]) delete onlyLayout.exports[name];
  }
  const boot = bootstrapCore(onlyLayout);
  assert.equal(boot.namespaces.layout.available, true);
  assert.equal(boot.namespaces.style.available, false);
  assert.equal(boot.namespaces.render.available, false);
  assert.equal(boot.namespaces.font.available, false);

  // hostile getter on a claimed namespace export
  const hostile = mockCore({ mask: CORE_CAP.LAYOUT });
  Object.defineProperty(hostile.exports, 'air_layout_set_tree', {
    configurable: true,
    enumerable: true,
    get() {
      throw new Error('export-getter');
    },
  });
  expectBootstrapError(
    () => bootstrapCore(hostile),
    E.INVALID_EXPORTS,
    (err) => err.namespace === 'layout' && err.exportName === 'air_layout_set_tree' && err.cause instanceof Error,
  );
});

test('M118 namespace ABI version probes fail closed (layout 2, style 1, render 3; font has none)', () => {
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_layout_abi_version: () => 1 } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.namespace === 'layout' && err.exportName === 'air_layout_abi_version' && err.expected === 2 && err.actual === 1,
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.STYLE, overrides: { air_style_abi_version: () => 2 } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.namespace === 'style' && err.expected === 1 && err.actual === 2,
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.RENDER, overrides: { air_render_abi_version: () => 2 } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.namespace === 'render' && err.expected === 3 && err.actual === 2,
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.RENDER, overrides: { air_render_abi_version: () => '3' } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.namespace === 'render' && err.actual === '3',
  );
  for (const [ns, mask, name] of [
    ['layout', CORE_CAP.LAYOUT, 'air_layout_abi_version'],
    ['style', CORE_CAP.STYLE, 'air_style_abi_version'],
    ['render', CORE_CAP.RENDER, 'air_render_abi_version'],
  ]) {
    const core = mockCore({
      mask,
      overrides: {
        [name]: () => {
          throw new Error('ns-abi-boom');
        },
      },
    });
    expectBootstrapError(
      () => bootstrapCore(core),
      E.NAMESPACE_ABI_PROBE_FAILED,
      (err) => err.namespace === ns && err.exportName === name && err.cause instanceof Error,
    );
  }
  const fontBoot = bootstrapCore(mockCore({ mask: CORE_CAP.FONT }));
  assert.equal(fontBoot.namespaces.font.available, true);
  assert.equal(fontBoot.namespaces.font.abiVersion, null);
  assert.equal(fontBoot.namespaces.font.abiVersionExport, null);
  assert.equal(fontBoot.namespaces.font.abiVersionActual, null);
});

test('M118 real layout wasm: binding.layout drives M113 createRustLayout and M103 sessions', () => {
  const real = loadWasmExports(WASM_URLS.layout);
  const core = wrapRealNamespace(real, CORE_CAP.LAYOUT);
  const boot = bootstrapCore(core);
  const descriptor = boot.namespaces.layout;
  assert.equal(descriptor.claimed, true);
  assert.equal(descriptor.available, true);
  assert.equal(descriptor.abiVersionActual, 2);
  assert.equal(descriptor.exports.memory, real.memory);
  assert.equal(descriptor.exports.air_layout_abi_version(), 2);
  assert.equal(descriptor.exports.air_core_abi_version(), 1);
  assert.equal(descriptor.exports.air_core_capabilities(), CORE_CAP.LAYOUT);
  assert.equal(boot.bindings.layout.layoutCore.exports, core.exports);
  assert.equal(boot.bindings.layout.layoutCore.memory, real.memory);
  assert.equal(boot.bindings.layout.layoutCore.capabilities, CORE_CAP.LAYOUT);

  const engine = createRustLayout(boot.bindings.layout);
  try {
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.injected, true);
    assert.equal(caps.wasm.available, true);
    assert.deepEqual(caps.wasm.missingExports, []);
    const root = makeEl(DISPLAY.BLOCK, 100, 50);
    const result = engine.layoutTree(root, {
      viewport: { width: 200, height: 100 },
      getStyleRecord: (node) => node.record || null,
    });
    const box = result.nodes.get(root);
    assert.equal(box.w, 100);
    assert.equal(box.h, 50);
  } finally {
    engine.dispose();
  }

  const sessions = descriptor.sessions;
  assert.equal(sessions.namespace, 'air_layout');
  const handle = sessions.allocate();
  assert.equal(sessions.use(handle), handle.coreHandle);
  sessions.release(handle);
  sessions.assertNoLeaks();
});

test('M118 real render-plan wasm: renderPlan/runtime bindings drive M114 kernel and runtime injection', () => {
  const real = loadWasmExports(WASM_URLS.render);
  const core = wrapRealNamespace(real, CORE_CAP.RENDER);
  const boot = bootstrapCore(core);
  assert.equal(boot.namespaces.render.available, true);
  assert.equal(boot.namespaces.render.abiVersionActual, 3);
  assert.equal(boot.bindings.runtime.unifiedCore.exports, core.exports);
  assert.equal(boot.bindings.runtime.unifiedCore.memory, real.memory);

  const kernel = createRenderPlanKernel(boot.bindings.renderPlan);
  try {
    assert.equal(kernel.mode, 'unified-core');
    assert.equal(kernel.namespace, 'render');
    assert.equal(kernel.abiVersion, 3);
    assert.equal(kernel.capabilities, CORE_CAP.RENDER);
    assert.equal(kernel.hasCapability(CORE_CAP.RENDER), true);
    assert.equal(kernel.hasCapability(CORE_CAP.LAYOUT), false);
    const built = kernel.build(EMPTY_RENDER_INPUT);
    assert.equal(built.itemCount, 0);
    assert.equal(built.planVersion, 1);
  } finally {
    assert.equal(kernel.dispose(), true);
    assert.equal(kernel.dispose(), false);
  }

  const resolved = resolveRenderPlanKernel(boot.bindings.renderPlan);
  assert.equal(resolved.mode, 'unified-core');
  assert.equal(resolved.build(EMPTY_RENDER_INPUT).itemCount, 0);
  assert.equal(resolved.dispose(), true);

  const runtimeHandle = resolveRuntimeRenderPlanKernel(boot.bindings.runtime);
  assert.equal(runtimeHandle.mode, 'unified-core');
  assert.equal(runtimeHandle.build(EMPTY_RENDER_INPUT).itemCount, 0);
  assert.equal(runtimeHandle.dispose(), true);

  const runtime = createAirRuntime({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
    renderPlanKernelResolver: resolveRenderPlanKernel,
    ...boot.bindings.runtime,
  });
  try {
    assert.equal(runtime.renderPlanKernel.mode, 'unified-core');
    assert.equal(runtime.invokeRenderPlanKernel(EMPTY_RENDER_INPUT).itemCount, 0);
    assert.equal(runtime.disposeRenderPlanKernel(), true);
  } finally {
    runtime.stop();
  }
});

test('M118 real style/font wasm: namespace bindings feed existing adapters and expose sessions only where applicable', () => {
  const styleReal = loadWasmExports(WASM_URLS.style);
  const styleCore = wrapRealNamespace(styleReal, CORE_CAP.STYLE);
  const styleBoot = bootstrapCore(styleCore);
  const styleDescriptor = styleBoot.namespaces.style;
  assert.equal(styleDescriptor.available, true);
  assert.equal(styleDescriptor.abiVersionActual, 1);
  assert.equal(styleDescriptor.sessionNamespace, 'air_style');
  assert.ok(styleDescriptor.sessions);
  assert.equal(styleBoot.bindings.style.exports, styleDescriptor.exports);
  assert.equal(styleBoot.bindings.style.memory, styleReal.memory);
  assert.equal(styleBoot.bindings.style.sessions, styleDescriptor.sessions);
  for (const name of CORE_NAMESPACE_EXPORTS.style) {
    assert.equal(typeof styleDescriptor.exports[name], 'function');
  }
  assert.equal(typeof styleDescriptor.exports.air_layout_set_tree, 'undefined');
  const styleBridge = createStyleKernelBridge({ wasmExports: styleDescriptor.exports, memory: styleDescriptor.exports.memory });
  assert.equal(styleBridge.abiVersion, 1);
  const styleHandle = styleDescriptor.sessions.allocate();
  styleDescriptor.sessions.use(styleHandle);
  styleDescriptor.sessions.release(styleHandle);
  styleDescriptor.sessions.assertNoLeaks();

  const fontReal = loadWasmExports(WASM_URLS.font);
  const fontCore = wrapRealNamespace(fontReal, CORE_CAP.FONT);
  const fontBoot = bootstrapCore(fontCore);
  const fontDescriptor = fontBoot.namespaces.font;
  assert.equal(fontDescriptor.available, true);
  assert.equal(fontDescriptor.abiVersion, null);
  assert.equal(fontDescriptor.abiVersionActual, null);
  assert.equal(fontDescriptor.sessionNamespace, null);
  assert.equal(fontDescriptor.sessions, null);
  assert.equal(fontBoot.bindings.font.exports, fontDescriptor.exports);
  assert.equal(fontBoot.bindings.font.sessions, null);
  assert.equal(fontBoot.bindings.font.memory, fontReal.memory);
  for (const name of CORE_NAMESPACE_EXPORTS.font) {
    assert.equal(typeof fontDescriptor.exports[name], 'function');
  }
  const shaper = createFontShaper({ exports: fontDescriptor.exports });
  assert.equal(shaper.exports, fontDescriptor.exports);
  assert.equal(shaper.memory, fontReal.memory);
});

test('M118 bootstrap output is frozen and leaves runtime defaults untouched', () => {
  const before = hasDefaultLayoutWasmSource();
  const core = mockCore({ mask: CORE_KNOWN_MASK });
  const boot = bootstrapCore(core);
  assert.equal(hasDefaultLayoutWasmSource(), before);
  assert.equal(before, false);
  assert.ok(Object.isFrozen(boot));
  assert.ok(Object.isFrozen(boot.namespaces));
  assert.ok(Object.isFrozen(boot.bindings));
  assert.ok(Object.isFrozen(boot.capabilitiesInfo));
  assert.ok(Object.isFrozen(boot.bindings.layout));
  assert.ok(Object.isFrozen(boot.bindings.layout.layoutCore));
  assert.ok(Object.isFrozen(boot.bindings.renderPlan));
  assert.ok(Object.isFrozen(boot.bindings.renderPlan.core));
  assert.ok(Object.isFrozen(boot.bindings.runtime));
  assert.ok(Object.isFrozen(boot.bindings.runtime.unifiedCore));
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.ok(Object.isFrozen(boot.namespaces[ns]));
    assert.ok(Object.isFrozen(boot.namespaces[ns].exports));
  }
  assert.throws(() => {
    boot.bindings.layout = null;
  }, TypeError);

  const defaultEngine = createRustLayout();
  const caps = defaultEngine.getCapabilities();
  assert.equal(caps.wasm.injected, false);
  assert.equal(caps.wasm.available, false);

  const summary = boot.describe();
  assert.ok(Object.isFrozen(summary));
  assert.deepEqual(summary.bindings, { layout: true, style: true, renderPlan: true, runtime: true, font: true });
  assert.equal(summary.namespaces.layout.abiVersionActual, 2);
  assert.equal(summary.namespaces.style.abiVersionActual, 1);
  assert.equal(summary.namespaces.render.abiVersionActual, 3);
  assert.equal(summary.namespaces.font.abiVersionActual, null);
});

test('M118 source stays browser/wx-safe: LF, no node: imports, no default switch, no DOM globals', () => {
  const raw = readFileSync(new URL('../../src/air-kernel-core/core-bootstrap.mjs', import.meta.url), 'utf8');
  assert.equal(raw.includes('\r'), false);
  const executable = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
  for (const code of [raw, executable]) {
    assert.doesNotMatch(code, /\bfrom\s*['"]node:/);
    assert.doesNotMatch(code, /import\s*\(\s*['"]node:/);
    assert.doesNotMatch(code, /\brequire\s*\(/);
    assert.doesNotMatch(code, /\beval\s*\(/);
    assert.doesNotMatch(code, /\bnew\s+Function\s*\(/);
    assert.doesNotMatch(code, /\b[A-Za-z]:[\\/]/);
  }
  for (const token of [
    'document',
    'window',
    'HTMLElement',
    'getComputedStyle',
    'MutationObserver',
    'navigator',
    'performance',
    'requestAnimationFrame',
    'setDefaultLayoutWasmExports',
    'setDefaultLayoutWasmSource',
  ]) {
    assert.doesNotMatch(executable, new RegExp(`\\b${token}\\b`));
  }
  const imports = [...raw.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map((match) => match[1]);
  assert.ok(imports.length >= 3);
  for (const spec of imports) {
    assert.ok(spec.startsWith('./'), `unexpected import ${spec}`);
    assert.ok(
      [
        './capability-router.mjs',
        './core-loader.mjs',
        './session-lifecycle.mjs',
        './core-arena-layout.mjs',
      ].includes(spec),
      `unexpected import ${spec}`,
    );
  }
  assert.ok(imports.includes('./core-arena-layout.mjs'), 'M190 canonical arena constants import missing');
  // M169: no raw JS bump allocator over core.memory anywhere in the source
  // (executable code or comments): createSharedArena / SharedArena / offset-0
  // cursor must stay out of core-bootstrap entirely.
  assert.doesNotMatch(raw, /\bcreateSharedArena\b/);
  assert.doesNotMatch(raw, /\bSharedArena\b/);
  assert.doesNotMatch(executable, /\bcreateSharedArena\s*\(/);
  // M190: core-bootstrap must never allocate typed arrays / buffers / wasm
  // memory; arena metadata only reads live memory.buffer.byteLength.
  assert.doesNotMatch(
    executable,
    /\bnew\s+(?:Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|BigInt64Array|BigUint64Array|ArrayBuffer|SharedArrayBuffer|DataView|WebAssembly)\b/,
  );
  assert.doesNotMatch(executable, /\.grow\s*\(/);
});

test('M169 bootstrapCore never allocates over core.memory: wasm bytes untouched after bootstrap', () => {
  const real = loadWasmExports(WASM_URLS.core);
  const before = new Uint8Array(real.memory.buffer).slice(0, 4096);
  const boot = bootstrapCore({ exports: real, memory: real.memory, capabilities: 0x7e });
  assert.equal(boot.arena.source, CORE_BOOTSTRAP_ARENA_SOURCE);
  assert.equal(CORE_BOOTSTRAP_ARENA_SOURCE, 'rust-owned');
  assert.equal(CORE_BOOTSTRAP_ARENA_OWNER, 'rust');
  assert.equal(boot.rustOwnedArena.jsAllocates, false);
  assert.deepEqual(new Uint8Array(real.memory.buffer).slice(0, 4096), before);
  // describe() stays truthful without inventing a JS arena.
  const summary = boot.describe();
  assert.equal(summary.capabilities, 0x7e);
  assert.equal(summary.schema, CORE_BOOTSTRAP_SCHEMA);
});

test('M190 bootstrap arena metadata mirrors canonical Rust audit-arena constants with no JS allocator', () => {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const core = mockCore({ mask: 0, memory });
  const boot = bootstrapCore(core);
  const arena = boot.arena;
  assert.equal(arena, boot.rustOwnedArena);
  assert.equal(arena.source, CORE_ARENA_SOURCE);
  assert.equal(arena.source, 'rust-owned');
  assert.equal(arena.owner, CORE_ARENA_OWNER);
  assert.equal(arena.owner, 'rust');
  assert.equal(arena.jsAllocates, CORE_ARENA_JS_ALLOCATES);
  assert.equal(arena.jsAllocates, false);
  assert.equal(arena.slotAlign, CORE_ARENA_SLOT_ALIGN);
  assert.equal(arena.slotAlign, 64);
  assert.equal(arena.maxAlign, CORE_ARENA_MAX_ALIGN);
  assert.equal(arena.maxAlign, 64);
  assert.equal(arena.defaultReserveAlign, CORE_ARENA_DEFAULT_RESERVE_ALIGN);
  assert.equal(arena.defaultReserveAlign, 8);
  assert.equal(arena.minSlotCapacity, CORE_ARENA_MIN_SLOT_CAPACITY);
  assert.equal(arena.minSlotCapacity, 0);
  assert.equal(arena.maxBytes, CORE_ARENA_MAX_BYTES);
  assert.equal(arena.maxBytes, 64 * 1024 * 1024);
  assert.equal(arena.slots, CORE_ARENA_SLOTS);
  assert.equal(arena.slots, CORE_ARENA_CANONICAL_CONSTANTS.slots);
  assert.equal(arena.maxBytes, CORE_ARENA_CANONICAL_CONSTANTS.maxBytes);
  assert.equal(arena.memory, memory);
  assert.ok(Object.isFrozen(arena));
  assert.deepEqual(Object.keys(arena).sort(), [
    'bufferByteLength',
    'capacityBytes',
    'defaultReserveAlign',
    'jsAllocates',
    'maxAlign',
    'maxBytes',
    'memory',
    'minSlotCapacity',
    'owner',
    'slotAlign',
    'slots',
    'source',
  ]);

  // Live backing capacity tracks memory.grow (buffer detachment) and never
  // hands out a JS bump cursor over core.memory.
  assert.equal(arena.bufferByteLength, memory.buffer.byteLength);
  assert.equal(arena.capacityBytes, memory.buffer.byteLength);
  const before = arena.bufferByteLength;
  memory.grow(1);
  assert.equal(arena.bufferByteLength, before + 65536);
  assert.equal(arena.capacityBytes, before + 65536);
  for (const key of [
    'reserve',
    'reserveAligned',
    'alloc',
    'allocU8',
    'allocU16',
    'allocU32',
    'allocF32',
    'allocF64',
    'ensure',
    'allocate',
    'grow',
    'offset',
    'cursor',
    'usedBytes',
    'bump',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(arena, key),
      false,
      `JS bump-allocator surface must be absent on arena metadata: ${key}`,
    );
  }
});
