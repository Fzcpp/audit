/**
 * Pure JS core bootstrap tests over a loaded unified ABI 5 core
 * `{ exports, memory, capabilities }`.
 *
 * Covers core-contract validation (ABI 5 probe, capability mask self-consistency,
 * shared memory identity), capability-gated binding construction for the eight
 * ABI 5 namespaces (layout/style/render/font/hit/svg/anim/arena), injection
 * payload shapes verified against the committed
 * crates/audit-core/dist-v5/audit_core.wasm and its adapters, M103 session
 * registries, non-allocating rust-owned arena metadata, retired ABI 1-4 profile
 * rejection (resolveBootstrapAbiProfile / bootstrapCore / validateBootstrapCore),
 * and fail-closed missing export / ABI / memory / option errors.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_ARENA_OWNER,
  CORE_BOOTSTRAP_ARENA_SOURCE,
  CORE_BOOTSTRAP_ERROR as E,
  CORE_BOOTSTRAP_NAMESPACES,
  CORE_BOOTSTRAP_NAMESPACES_V5,
  CORE_BOOTSTRAP_SCHEMA,
  CORE_NAMESPACE_ABI_EXPORT,
  CORE_NAMESPACE_ABI_VERSION,
  CORE_NAMESPACE_SESSION,
  CoreBootstrapError,
  bootstrapCore,
  resolveBootstrapAbiProfile,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';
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
import {
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_NAMESPACE_EXPORTS,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { createRustLayout, hasDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { createFontCoreAdapter } from '../../src/air-font/font-core-adapter.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const ABI5_CAPS = 0x7ffffffe;

const EXPECTED_ABI_ACTUAL = Object.freeze({
  layout: 2,
  style: 1,
  render: 3,
  font: null,
  hit: 1,
  svg: 1,
  anim: 1,
  arena: 1,
});

let cachedRealExports = null;
function loadRealV5Exports() {
  if (!cachedRealExports) cachedRealExports = loadCoreWasm({ wasmBytes: readFileSync(DIST_V5_URL) }).exports;
  return cachedRealExports;
}

function mockCore(options = {}) {
  const {
    mask = ABI5_CAPS,
    memory = new WebAssembly.Memory({ initial: 1 }),
    abiVersion = 5,
    overrides = {},
    omit = [],
    includeMemoryOnExports = true,
  } = options;
  const exportsObj = {};
  let nextSession = 1;
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    for (const name of CORE_NAMESPACE_EXPORTS[ns]) exportsObj[name] = () => 0;
    const abiExport = CORE_NAMESPACE_ABI_EXPORT[ns];
    if (abiExport !== null) exportsObj[abiExport] = () => CORE_NAMESPACE_ABI_VERSION[ns];
    const session = CORE_NAMESPACE_SESSION[ns];
    if (session !== null) {
      exportsObj[session.newExport] = () => nextSession++;
      exportsObj[session.freeExport] = () => 0;
    }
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

function makeEl(width, height, children = []) {
  return {
    tag: 'DIV',
    children,
    styleRecordV2: encodeStyleRecordV2({ display: 'block', width, height }),
  };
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

test('module contract: schema, eight ABI 5 namespaces, namespace ABI versions and frozen constants', () => {
  assert.equal(CORE_BOOTSTRAP_SCHEMA, 'air-kernel-core-bootstrap/1');
  assert.deepEqual([...CORE_BOOTSTRAP_NAMESPACES], ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena']);
  assert.equal(CORE_BOOTSTRAP_NAMESPACES, CORE_BOOTSTRAP_NAMESPACES_V5);
  assert.equal(CORE_BOOTSTRAP_NAMESPACES, CORE_NAMESPACES);
  assert.deepEqual({ ...CORE_NAMESPACE_ABI_VERSION }, EXPECTED_ABI_ACTUAL);
  assert.deepEqual({ ...CORE_NAMESPACE_ABI_EXPORT }, {
    layout: 'air_layout_abi_version',
    style: 'air_style_abi_version',
    render: 'air_render_abi_version',
    font: null,
    hit: 'air_hit_abi_version',
    svg: 'air_svg_abi_version',
    anim: 'air_anim_abi_version',
    arena: 'air_arena_handoff_abi_version',
  });
  assert.deepEqual(Object.keys(CORE_BOOTSTRAP_ABI_PROFILES), ['5']);
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[5].abi, 5);
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[5].abiVersion, 5);

  assert.equal(resolveBootstrapAbiProfile(undefined), CORE_BOOTSTRAP_ABI_PROFILES[5]);
  assert.equal(resolveBootstrapAbiProfile(null), CORE_BOOTSTRAP_ABI_PROFILES[5]);
  assert.equal(resolveBootstrapAbiProfile(5), CORE_BOOTSTRAP_ABI_PROFILES[5]);

  assert.ok(Object.isFrozen(CORE_NAMESPACE_ABI_VERSION));
  assert.ok(Object.isFrozen(CORE_BOOTSTRAP_ABI_PROFILES));
  assert.ok(Object.isFrozen(CORE_BOOTSTRAP_ABI_PROFILES[5]));
  assert.ok(Object.isFrozen(E));
  assert.equal(typeof bootstrapCore, 'function');
  assert.equal(typeof validateBootstrapCore, 'function');
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.ok(CORE_NAMESPACE_EXPORTS[ns].length > 0);
    assert.ok(Number.isInteger(CORE_NAMESPACE_CAP[ns]));
  }
  assert.equal(new CoreBootstrapError('x', 'CODE').name, 'CoreBootstrapError');
});

test('retired ABI 1, 2, 3 and 4 profiles fail closed with CoreBootstrapError INVALID_OPTIONS', () => {
  for (const abi of [1, 2, 3, 4, 0, 6, '5', true, []]) {
    expectBootstrapError(() => resolveBootstrapAbiProfile(abi), E.INVALID_OPTIONS, (err) => err.key === 'abi');
    expectBootstrapError(() => bootstrapCore(mockCore(), { abi }), E.INVALID_OPTIONS, (err) => err.key === 'abi');
    expectBootstrapError(() => validateBootstrapCore(mockCore(), { abi }), E.INVALID_OPTIONS, (err) => err.key === 'abi');
  }
});

test('real committed dist-v5 audit-core (abi 5, caps 0x7ffffffe, 322 exports = 321 fn + 1 memory) validates with all bindings and no default switch', () => {
  const loaded = loadCoreWasm({ wasmBytes: readFileSync(DIST_V5_URL) });
  const real = loaded.exports;
  assert.equal(real.air_core_abi_version(), 5);
  assert.equal(real.air_core_capabilities(), ABI5_CAPS);
  assert.equal(real.air_core_capabilities(), CORE_KNOWN_MASK);
  assert.equal(Object.keys(real).length, 322);
  assert.equal(Object.keys(real).filter((k) => typeof real[k] === 'function').length, CORE_FUNCTION_EXPORT_COUNT);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT, 321);
  assert.equal(real.air_layout_abi_version(), 2);
  assert.equal(real.air_style_abi_version(), 1);
  assert.equal(real.air_render_abi_version(), 3);
  assert.equal(real.air_hit_abi_version(), 1);
  assert.equal(real.air_svg_abi_version(), 1);
  assert.equal(real.air_anim_abi_version(), 1);
  assert.equal(real.air_arena_handoff_abi_version(), 1);

  const before = hasDefaultLayoutWasmSource();
  const boot = bootstrapCore(loaded, { abi: 5 });
  assert.equal(hasDefaultLayoutWasmSource(), before);
  assert.equal(before, false);
  assert.equal(boot.schema, CORE_BOOTSTRAP_SCHEMA);
  assert.equal(boot.abiVersion, 5);
  assert.equal(boot.exports, real);
  assert.equal(boot.memory, real.memory);
  assert.equal(boot.capabilities, ABI5_CAPS);
  assert.equal(boot.capabilitiesInfo.mask, ABI5_CAPS);
  assert.equal(boot.capabilitiesInfo.abi, 5);
  assert.equal(boot.capabilitiesInfo.sharedMemory, true);
  assert.equal(boot.capabilitiesInfo.zeroCopyArena, true);
  assert.equal(boot.capabilitiesInfo.anyNamespace, true);
  const allTrue = {};
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) allTrue[ns] = true;
  assert.deepEqual({ ...boot.capabilitiesInfo.namespaces }, allTrue);

  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.equal(boot.canUse(ns), true, `${ns} canUse`);
    assert.equal(boot.isAvailable(ns), true, `${ns} isAvailable`);
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, true, `${ns}.claimed`);
    assert.equal(descriptor.available, true, `${ns}.available`);
    assert.equal(descriptor.reason, null, `${ns}.reason`);
    assert.equal(descriptor.abiVersion, EXPECTED_ABI_ACTUAL[ns], `${ns}.abiVersion`);
    assert.equal(descriptor.abiVersionActual, EXPECTED_ABI_ACTUAL[ns], `${ns}.abiVersionActual`);
    assert.ok(descriptor.exports && typeof descriptor.exports === 'object', `${ns}.exports`);
    assert.equal(descriptor.exports.memory, real.memory, `${ns}.exports.memory`);
    assert.equal(descriptor.exports.air_core_abi_version(), 5, `${ns}.exports abi`);
    assert.equal(descriptor.exports.air_core_capabilities(), ABI5_CAPS, `${ns}.exports capabilities`);
    assert.ok(descriptor.binding, `${ns}.binding`);
    assert.equal(boot.requireBinding(ns), descriptor.binding, `${ns} requireBinding`);
    assert.equal(Object.isFrozen(descriptor.exports), true, `${ns}.exports frozen`);
    for (const name of CORE_NAMESPACE_EXPORTS[ns]) {
      assert.equal(typeof descriptor.exports[name], 'function', `${ns} view ${name}`);
    }
    if (CORE_NAMESPACE_SESSION[ns] === null) {
      assert.equal(descriptor.sessions, null, `${ns} has no session registry`);
      assert.equal(descriptor.sessionNamespace, null, `${ns} sessionNamespace`);
    } else {
      assert.ok(descriptor.sessions, `${ns}.sessions`);
      assert.equal(descriptor.sessionNamespace, CORE_NAMESPACE_SESSION[ns].namespace);
    }
  }

  assert.equal(boot.bindings.layout.layoutCore.exports, real);
  assert.equal(boot.bindings.style.exports, boot.namespaces.style.exports);
  assert.equal(boot.namespaces.layout.binding, boot.bindings.layout);
  assert.equal(boot.namespaces.style.binding, boot.bindings.style);
  assert.equal(boot.namespaces.render.binding, boot.bindings.renderPlan);
  assert.equal(boot.namespaces.font.binding, boot.bindings.font);
  assert.equal(boot.namespaces.hit.binding, boot.bindings.hit);
  assert.equal(boot.namespaces.svg.binding, boot.bindings.svg);
  assert.equal(boot.namespaces.anim.binding, boot.bindings.anim);
  assert.equal(boot.namespaces.arena.binding, boot.bindings.arena);
  assert.deepEqual(boot.describe().bindings, {
    layout: true,
    style: true,
    renderPlan: true,
    runtime: true,
    font: true,
    hit: true,
    svg: true,
    anim: true,
    arena: true,
  });
  assert.equal(boot.describe().capabilities, ABI5_CAPS);
  expectBootstrapError(() => boot.requireBinding('nope'), E.UNKNOWN_NAMESPACE);
  const required = bootstrapCore(loaded, { require: [...CORE_BOOTSTRAP_NAMESPACES] });
  assert.equal(required.capabilities, ABI5_CAPS);

  // Old skeleton mask 0 disagrees with the real probe and fails closed.
  expectBootstrapError(
    () => bootstrapCore({ exports: real, memory: real.memory, capabilities: 0 }),
    E.CAPABILITIES_MISMATCH,
    (err) => err.capabilities === 0 && err.probeCapabilities === ABI5_CAPS,
  );
  // Subset masks of ABI 5 also work on the real module when they match its probe only if probe agrees:
  // probe returns ABI5_CAPS, so passing 0x7e as core.capabilities mismatches.
  expectBootstrapError(
    () => bootstrapCore({ exports: real, memory: real.memory, capabilities: 0x7e }),
    E.CAPABILITIES_MISMATCH,
    (err) => err.capabilities === 0x7e && err.probeCapabilities === ABI5_CAPS,
  );

  // Arena is non-allocating rust-owned metadata, never a raw JS allocator over core.memory.
  assert.equal(boot.arena, boot.rustOwnedArena);
  assert.equal(boot.arena.source, 'rust-owned');
  assert.equal(boot.arena.owner, 'rust');
  assert.equal(boot.arena.jsAllocates, false);
  assert.equal(boot.arena.memory, real.memory);
  assert.equal(boot.arena.bufferByteLength, real.memory.buffer.byteLength);
  assert.equal(boot.arena.capacityBytes, real.memory.buffer.byteLength);
  assert.ok(Object.isFrozen(boot.arena));
  assert.equal(Object.getPrototypeOf(boot.arena), Object.prototype);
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
    'reserve', 'reserveAligned', 'alloc', 'allocU8', 'ensure', 'allocate', 'grow', 'offset', 'cursor',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(boot.arena, key),
      false,
      `JS bump-allocator surface must be absent on arena metadata: ${key}`,
    );
  }
});

test('mock capabilities-0 skeleton core still validates with no bindings and fails closed on require', () => {
  const skeleton = mockCore({ mask: 0 });
  const boot = bootstrapCore(skeleton);
  assert.equal(boot.capabilities, 0);
  assert.equal(boot.capabilitiesInfo.mask, 0);
  assert.equal(boot.capabilitiesInfo.anyNamespace, false);
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.equal(boot.canUse(ns), false);
    assert.equal(boot.isAvailable(ns), false);
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, false);
    assert.equal(descriptor.available, false);
    assert.equal(descriptor.reason, 'capability-bit-not-set');
    assert.equal(descriptor.exports, null);
    assert.equal(descriptor.sessions, null);
    assert.equal(descriptor.binding, null);
    expectBootstrapError(() => boot.requireBinding(ns), E.BINDING_UNAVAILABLE, (err) => err.namespace === ns);
  }
  assert.deepEqual(boot.describe().bindings, {
    layout: false,
    style: false,
    renderPlan: false,
    runtime: false,
    font: false,
    hit: false,
    svg: false,
    anim: false,
    arena: false,
  });
  expectBootstrapError(() => boot.requireBinding('nope'), E.UNKNOWN_NAMESPACE);
  expectBootstrapError(
    () => bootstrapCore(skeleton, { require: ['layout'] }),
    E.CAPABILITY_MISSING,
    (err) => err.namespace === 'layout' && err.capabilityBit === CORE_CAP.LAYOUT && err.capabilities === 0,
  );
  expectBootstrapError(
    () => bootstrapCore(skeleton, { require: 'hit' }),
    E.CAPABILITY_MISSING,
    (err) => err.namespace === 'hit' && err.capabilityBit === CORE_CAP.HIT_TEST,
  );
});

test('capability routing matrix builds only advertised namespace bindings across all 8 namespaces', () => {
  const cases = [
    { mask: CORE_CAP.LAYOUT, on: ['layout'] },
    { mask: CORE_CAP.STYLE, on: ['style'] },
    { mask: CORE_CAP.RENDER, on: ['render'] },
    { mask: CORE_CAP.FONT, on: ['font'] },
    { mask: CORE_CAP.HIT_TEST, on: ['hit'] },
    { mask: CORE_CAP.SVG, on: ['svg'] },
    { mask: CORE_CAP.ANIM, on: ['anim'] },
    { mask: CORE_CAP.ARENA_HANDOFF, on: ['arena'] },
    { mask: CORE_CAP.LAYOUT | CORE_CAP.RENDER | CORE_CAP.HIT_TEST, on: ['layout', 'render', 'hit'] },
    { mask: 0x7e, on: ['layout', 'style', 'render', 'font'] },
    { mask: CORE_KNOWN_MASK, on: [...CORE_BOOTSTRAP_NAMESPACES] },
  ];
  for (const { mask, on } of cases) {
    const core = mockCore({ mask });
    const boot = bootstrapCore(core);
    assert.equal(boot.capabilities, mask);
    for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
      const expected = on.includes(ns);
      const descriptor = boot.namespaces[ns];
      assert.equal(descriptor.claimed, expected, `mask ${mask}: ${ns}.claimed`);
      assert.equal(descriptor.available, expected, `mask ${mask}: ${ns}.available`);
      assert.equal(boot.canUse(ns), expected, `mask ${mask}: canUse(${ns})`);
      assert.equal(boot.isAvailable(ns), expected, `mask ${mask}: isAvailable(${ns})`);
      if (expected) {
        assert.equal(descriptor.reason, null);
        assert.ok(descriptor.exports && typeof descriptor.exports === 'object');
        assert.equal(descriptor.exports.memory, core.memory);
        assert.equal(descriptor.exports.air_core_abi_version(), 5);
        assert.equal(descriptor.exports.air_core_capabilities(), mask);
        assert.equal(boot.requireBinding(ns), descriptor.binding);
        assert.equal(descriptor.abiVersionActual, EXPECTED_ABI_ACTUAL[ns]);
      } else {
        assert.equal(descriptor.reason, 'capability-bit-not-set');
        assert.equal(descriptor.exports, null);
        assert.equal(descriptor.binding, null);
        assert.equal(descriptor.sessions, null);
        expectBootstrapError(() => boot.requireBinding(ns), E.BINDING_UNAVAILABLE, (err) => err.namespace === ns);
      }
    }
    if (on.includes('layout')) {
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
    if (on.includes('style')) {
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
    if (on.includes('render')) {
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
    for (const ns of ['font', 'hit', 'svg', 'anim', 'arena']) {
      if (on.includes(ns)) {
        assert.equal(boot.bindings[ns].namespace, ns);
        assert.equal(boot.bindings[ns].exports, boot.namespaces[ns].exports);
        assert.equal(boot.bindings[ns].memory, core.memory);
        assert.equal(boot.bindings[ns].capabilities, mask);
      } else {
        assert.equal(boot.bindings[ns], null);
      }
      if (on.includes(ns) && CORE_NAMESPACE_SESSION[ns] !== null) {
        assert.equal(boot.bindings[ns].sessions, boot.namespaces[ns].sessions);
        assert.equal(boot.bindings[ns].sessionNamespace, CORE_NAMESPACE_SESSION[ns].namespace);
      } else {
        assert.equal(boot.namespaces[ns].sessions, null);
        assert.equal(boot.bindings[ns] === null || boot.bindings[ns].sessions === null, true);
      }
    }
    assert.equal(boot.namespaces.font.abiVersion, null);
    assert.equal(boot.namespaces.arena.abiVersion, 1);
  }
});

test('options.require asserts advertised namespaces; unknown/invalid options fail closed', () => {
  const core = mockCore({ mask: CORE_CAP.LAYOUT | CORE_CAP.RENDER });
  const boot = bootstrapCore(core, { require: 'layout', abi: 5 });
  assert.equal(boot.namespaces.layout.available, true);
  bootstrapCore(core, { require: ['layout', 'render', 'layout'] });
  assert.equal(bootstrapCore(core, null).namespaces.render.available, true);
  expectBootstrapError(
    () => bootstrapCore(core, { require: ['layout', 'style'] }),
    E.CAPABILITY_MISSING,
    (err) => err.namespace === 'style' && err.capabilityBit === CORE_CAP.STYLE && err.capabilities === core.capabilities,
  );
  expectBootstrapError(() => bootstrapCore(core, { require: ['bogus'] }), E.UNKNOWN_NAMESPACE, (err) => err.namespace === 'bogus');
  expectBootstrapError(() => bootstrapCore(core, { require: ['text'] }), E.UNKNOWN_NAMESPACE, (err) => err.namespace === 'text');
  expectBootstrapError(() => bootstrapCore(core, { require: 5 }), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, { require: [1] }), E.UNKNOWN_NAMESPACE);
  expectBootstrapError(() => bootstrapCore(core, []), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, 'layout'), E.INVALID_OPTIONS);
  expectBootstrapError(() => bootstrapCore(core, { extra: true }), E.INVALID_OPTIONS, (err) => err.key === 'extra');
  const hostileAbi = {};
  Object.defineProperty(hostileAbi, 'abi', {
    enumerable: true,
    get() { throw new Error('abi-getter-boom'); },
  });
  expectBootstrapError(
    () => bootstrapCore(core, hostileAbi),
    E.INVALID_OPTIONS,
    (err) => err.cause instanceof Error && /abi-getter-boom/.test(err.cause.message),
  );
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

test('core shape and shared memory validation fail closed', () => {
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

test('core ABI 5 and capability probe failures are typed and fail closed (ABI 1-4 rejected)', () => {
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
  expectBootstrapError(
    () => bootstrapCore(mockCore({
      mask: CORE_CAP.LAYOUT,
      overrides: {
        air_core_abi_version: () => {
          throw new Error('abi-boom');
        },
      },
    })),
    E.ABI_PROBE_FAILED,
    (err) => err.exportName === 'air_core_abi_version' && err.cause instanceof Error && /abi-boom/.test(err.cause.message),
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({
      mask: CORE_CAP.LAYOUT,
      overrides: {
        air_core_capabilities: () => {
          throw new Error('caps-boom');
        },
      },
    })),
    E.ABI_PROBE_FAILED,
    (err) => err.exportName === 'air_core_capabilities' && err.cause instanceof Error,
  );
  for (const badVersion of [0, 1, 2, 3, 4, 6, -1, 1.5, '5', null]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_abi_version: () => badVersion } });
    expectBootstrapError(
      () => bootstrapCore(core),
      E.ABI_VERSION_MISMATCH,
      (err) => err.scope === 'core' && err.expected === 5 && Object.is(err.actual, badVersion),
    );
    expectBootstrapError(
      () => validateBootstrapCore(core),
      E.ABI_VERSION_MISMATCH,
      (err) => err.expected === 5 && Object.is(err.actual, badVersion),
    );
  }
  for (const badMask of [0x01, 0x7f, 0x80000000, -1, 1.5, '0x02', 0x100000000]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT });
    core.capabilities = badMask;
    expectBootstrapError(
      () => bootstrapCore(core),
      E.CAPABILITIES_INVALID,
      (err) => Object.is(err.capabilities, badMask),
    );
  }
  for (const badProbe of [0x01, 0x7fffffff, 0x80000000, '0x02', undefined]) {
    const core = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_capabilities: () => badProbe } });
    expectBootstrapError(
      () => bootstrapCore(core),
      E.CAPABILITIES_INVALID,
      (err) => err.source === 'air_core_capabilities' && Object.is(err.capabilities, badProbe),
    );
  }
  const mismatch = mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_core_capabilities: () => 0x06 } });
  expectBootstrapError(
    () => bootstrapCore(mismatch),
    E.CAPABILITIES_MISMATCH,
    (err) => err.capabilities === 0x02 && err.probeCapabilities === 0x06,
  );

  expectBootstrapError(
    () => validateBootstrapCore(mockCore({ mask: 0, overrides: { air_core_abi_version: undefined } })),
    E.MISSING_EXPORT,
  );
  const minimalMemory = new WebAssembly.Memory({ initial: 1 });
  const minimalCore = {
    exports: { air_core_abi_version: () => 5, air_core_capabilities: () => ABI5_CAPS },
    memory: minimalMemory,
    capabilities: ABI5_CAPS,
  };
  assert.equal(validateBootstrapCore(minimalCore).capabilities, ABI5_CAPS);
  expectBootstrapError(
    () => bootstrapCore(minimalCore),
    E.NAMESPACE_EXPORTS_MISSING,
    (err) => err.namespace === 'layout' && err.missing.length === CORE_NAMESPACE_EXPORTS.layout.length,
  );
});

test('claimed namespace with missing/non-callable exports fails closed (all 8 namespaces)', () => {
  const samples = [
    ['layout', CORE_CAP.LAYOUT, 'air_layout_set_tree'],
    ['style', CORE_CAP.STYLE, 'air_style_resolve'],
    ['render', CORE_CAP.RENDER, 'air_render_build'],
    ['font', CORE_CAP.FONT, 'fs_parse_face'],
    ['hit', CORE_CAP.HIT_TEST, 'air_hit_test'],
    ['svg', CORE_CAP.SVG, 'air_svg_serialize'],
    ['anim', CORE_CAP.ANIM, 'air_anim_sample'],
    ['arena', CORE_CAP.ARENA_HANDOFF, 'air_arena_segment_ptr'],
  ];
  for (const [ns, mask, fnName] of samples) {
    expectBootstrapError(
      () => bootstrapCore(mockCore({ mask, omit: [fnName] })),
      E.NAMESPACE_EXPORTS_MISSING,
      (err) => err.namespace === ns && err.capabilityBit === mask && err.missing.includes(fnName),
    );
    expectBootstrapError(
      () => bootstrapCore(mockCore({ mask, overrides: { [fnName]: 0 } })),
      E.NAMESPACE_EXPORTS_MISSING,
      (err) => err.namespace === ns && err.missing.includes(fnName),
    );
  }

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
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    if (ns === 'layout') continue;
    for (const name of CORE_NAMESPACE_EXPORTS[ns]) delete onlyLayout.exports[name];
  }
  const boot = bootstrapCore(onlyLayout);
  assert.equal(boot.namespaces.layout.available, true);
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    if (ns !== 'layout') assert.equal(boot.namespaces[ns].available, false);
  }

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

test('namespace ABI version probes fail closed for every versioned namespace; font and arena session rules hold', () => {
  for (const ns of ['layout', 'style', 'render', 'hit', 'svg', 'anim', 'arena']) {
    const expected = CORE_NAMESPACE_ABI_VERSION[ns];
    const abiExport = CORE_NAMESPACE_ABI_EXPORT[ns];
    expectBootstrapError(
      () => bootstrapCore(mockCore({ mask: CORE_NAMESPACE_CAP[ns], overrides: { [abiExport]: () => expected + 1 } })),
      E.NAMESPACE_ABI_VERSION_MISMATCH,
      (err) => err.namespace === ns && err.exportName === abiExport && err.expected === expected && err.actual === expected + 1,
    );
    expectBootstrapError(
      () => bootstrapCore(mockCore({ mask: CORE_NAMESPACE_CAP[ns], overrides: { [abiExport]: () => String(expected) } })),
      E.NAMESPACE_ABI_VERSION_MISMATCH,
      (err) => err.namespace === ns && err.actual === String(expected),
    );
    expectBootstrapError(
      () => bootstrapCore(mockCore({
        mask: CORE_NAMESPACE_CAP[ns],
        overrides: {
          [abiExport]: () => {
            throw new Error('ns-abi-boom');
          },
        },
      })),
      E.NAMESPACE_ABI_PROBE_FAILED,
      (err) => err.namespace === ns && err.exportName === abiExport && err.cause instanceof Error,
    );
  }

  // Specific ABI 1-4 era namespace ABI versions are rejected on the ABI 5 core.
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.LAYOUT, overrides: { air_layout_abi_version: () => 1 } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.expected === 2 && err.actual === 1,
  );
  expectBootstrapError(
    () => bootstrapCore(mockCore({ mask: CORE_CAP.RENDER, overrides: { air_render_abi_version: () => 2 } })),
    E.NAMESPACE_ABI_VERSION_MISMATCH,
    (err) => err.expected === 3 && err.actual === 2,
  );

  for (const ns of ['font', 'arena']) {
    const b = bootstrapCore(mockCore({ mask: CORE_NAMESPACE_CAP[ns] }));
    assert.equal(b.namespaces[ns].available, true);
    assert.equal(b.namespaces[ns].sessions, null);
  }
  assert.equal(bootstrapCore(mockCore({ mask: CORE_CAP.FONT })).namespaces.font.abiVersion, null);
});

test('real dist-v5 layout namespace: binding.layout drives createRustLayout and M103 sessions', () => {
  const realCore = loadCoreWasm({ wasmBytes: readFileSync(DIST_V5_URL) });
  const boot = bootstrapCore(realCore);
  const descriptor = boot.namespaces.layout;
  assert.equal(descriptor.claimed, true);
  assert.equal(descriptor.available, true);
  assert.equal(descriptor.abiVersionActual, 2);
  assert.equal(descriptor.exports.memory, realCore.memory);
  assert.equal(descriptor.exports.air_layout_abi_version(), 2);
  assert.equal(descriptor.exports.air_core_abi_version(), 5);
  assert.equal(descriptor.exports.air_core_capabilities(), ABI5_CAPS);
  assert.equal(boot.bindings.layout.layoutCore.exports, realCore.exports);
  assert.equal(boot.bindings.layout.layoutCore.memory, realCore.memory);
  assert.equal(boot.bindings.layout.layoutCore.capabilities, ABI5_CAPS);

  const engine = createRustLayout(boot.bindings.layout);
  try {
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.injected, true);
    assert.equal(caps.wasm.available, true);
    assert.deepEqual(caps.wasm.missingExports, []);
    const root = makeEl(100, 50);
    const result = engine.layoutTree(root, {
      viewport: { width: 200, height: 100 },
      getStyleRecordV2: (node) => node.styleRecordV2 || null,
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

test('render namespace bootstrap: renderPlan/runtime bindings feed createAirRuntime for ABI 5 and reject ABI 1-4 cores', () => {
  const core = mockCore({ mask: CORE_CAP.RENDER });
  const boot = bootstrapCore(core);
  assert.equal(boot.namespaces.render.available, true);
  assert.equal(boot.namespaces.render.abiVersionActual, 3);
  assert.deepEqual(Object.keys(boot.bindings.renderPlan), ['core']);
  assert.equal(boot.bindings.renderPlan.core.exports, core.exports);
  assert.equal(boot.bindings.renderPlan.core.memory, core.memory);
  assert.equal(boot.bindings.renderPlan.core.capabilities, CORE_CAP.RENDER);
  assert.deepEqual(Object.keys(boot.bindings.runtime), ['unifiedCore']);
  assert.equal(boot.bindings.runtime.unifiedCore.exports, core.exports);
  assert.equal(boot.bindings.runtime.unifiedCore.memory, core.memory);
  assert.equal(boot.bindings.runtime.unifiedCore.capabilities, CORE_CAP.RENDER);

  // Real dist-v5 runtime binding constructs a kernel-mode runtime.
  const realCore = loadCoreWasm({ wasmBytes: readFileSync(DIST_V5_URL) });
  const realBoot = bootstrapCore(realCore);
  const rt = createAirRuntime({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
    ...realBoot.bindings.runtime,
  });
  assert.equal(typeof rt.renderFrame, 'function');

  // Mock render-only mask fails on missing CAP_RENDER_EXT after ABI 5 passes.
  assert.throws(
    () => createAirRuntime({
      styleResolver: { styleOf: () => null },
      layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
      ...boot.bindings.runtime,
    }),
    (err) => err.name === 'RenderPlanCoreError' && err.code === 'CAPABILITY_UNSUPPORTED',
  );

  // ABI 1-4 cores are rejected by bootstrap and by the render-plan core adapter.
  for (const [abi, mask] of [[1, 0x7e], [2, 0xffe], [3, 0x1ffe], [4, 0x7ffe]]) {
    const legacy = mockCore({ mask, abiVersion: abi });
    expectBootstrapError(() => bootstrapCore(legacy), E.ABI_VERSION_MISMATCH);
    assert.throws(
      () => createAirRuntime({
        styleResolver: { styleOf: () => null },
        layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
        unifiedCore: legacy,
      }),
      (err) => err.name === 'RenderPlanCoreError' && err.code === 'CORE_ABI_VERSION_UNSUPPORTED',
    );
  }
});

test('real dist-v5 style/font namespaces: bindings feed style-core and font adapters and expose sessions only where applicable', () => {
  const realCore = loadCoreWasm({ wasmBytes: readFileSync(DIST_V5_URL) });
  const boot = bootstrapCore(realCore);
  const styleDescriptor = boot.namespaces.style;
  assert.equal(styleDescriptor.available, true);
  assert.equal(styleDescriptor.abiVersionActual, 1);
  assert.equal(styleDescriptor.sessionNamespace, 'air_style');
  assert.ok(styleDescriptor.sessions);
  assert.equal(boot.bindings.style.exports, styleDescriptor.exports);
  assert.equal(boot.bindings.style.memory, realCore.memory);
  assert.equal(boot.bindings.style.sessions, styleDescriptor.sessions);
  for (const name of CORE_NAMESPACE_EXPORTS.style) {
    assert.equal(typeof styleDescriptor.exports[name], 'function');
  }
  assert.equal(typeof styleDescriptor.exports.air_layout_set_tree, 'undefined');

  const styleAdapter = createStyleCoreAdapter({ core: boot.bindings.style });
  try {
    assert.equal(styleAdapter.coreAbiVersion, 5);
    assert.equal(styleAdapter.abiVersion, 1);
    assert.equal(styleAdapter.mode, 'unified-core');
  } finally {
    styleAdapter.dispose();
  }
  const styleHandle = styleDescriptor.sessions.allocate();
  styleDescriptor.sessions.use(styleHandle);
  styleDescriptor.sessions.release(styleHandle);
  styleDescriptor.sessions.assertNoLeaks();

  const fontDescriptor = boot.namespaces.font;
  assert.equal(fontDescriptor.available, true);
  assert.equal(fontDescriptor.abiVersion, null);
  assert.equal(fontDescriptor.abiVersionActual, null);
  assert.equal(fontDescriptor.sessionNamespace, null);
  assert.equal(fontDescriptor.sessions, null);
  assert.equal(boot.bindings.font.exports, fontDescriptor.exports);
  assert.equal(boot.bindings.font.sessions, null);
  assert.equal(boot.bindings.font.memory, realCore.memory);
  for (const name of CORE_NAMESPACE_EXPORTS.font) {
    assert.equal(typeof fontDescriptor.exports[name], 'function');
  }

  const fontAdapter = createFontCoreAdapter({ core: boot.namespaces.font.exports, memory: realCore.memory });
  assert.equal(fontAdapter.coreAbiVersion, 5);
  assert.equal(fontAdapter.capabilities, ABI5_CAPS);
  fontAdapter.dispose();

  const shaper = createFontShaper({ exports: fontDescriptor.exports });
  assert.equal(shaper.exports, fontDescriptor.exports);
  assert.equal(shaper.memory, realCore.memory);
});

test('hit, svg and anim session registries on mock cores allocate/use/release cleanly', () => {
  for (const ns of ['hit', 'svg', 'anim']) {
    const boot = bootstrapCore(mockCore({ mask: CORE_NAMESPACE_CAP[ns] }));
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.sessionNamespace, `air_${ns}`);
    assert.equal(descriptor.abiVersionActual, 1);
    const sessions = descriptor.sessions;
    assert.equal(sessions.namespace, `air_${ns}`);
    const handle = sessions.allocate();
    assert.equal(typeof handle.coreHandle, 'number');
    sessions.use(handle);
    sessions.release(handle);
    sessions.assertNoLeaks();
  }
});

test('bootstrap output is frozen and leaves runtime defaults untouched', () => {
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
  try {
    const caps = defaultEngine.getCapabilities();
    assert.equal(caps.wasm.injected, false);
    assert.equal(caps.wasm.available, false);
  } finally {
    defaultEngine.dispose();
  }

  const summary = boot.describe();
  assert.ok(Object.isFrozen(summary));
  for (const ns of CORE_BOOTSTRAP_NAMESPACES) {
    assert.equal(summary.namespaces[ns].abiVersionActual, EXPECTED_ABI_ACTUAL[ns]);
    assert.equal(summary.namespaces[ns].claimed, true);
    assert.equal(summary.namespaces[ns].available, true);
  }
  assert.equal(summary.abiVersion, 5);
});

test('source stays browser/wx-safe: LF, no node: imports, no default switch, no DOM globals', () => {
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
  assert.doesNotMatch(raw, /\bcreateSharedArena\b/);
  assert.doesNotMatch(raw, /\bSharedArena\b/);
  assert.doesNotMatch(executable, /\bcreateSharedArena\s*\(/);
  assert.doesNotMatch(
    executable,
    /\bnew\s+(?:Uint8Array|Uint16Array|Uint32Array|Int8Array|Int16Array|Int32Array|Float32Array|Float64Array|BigInt64Array|BigUint64Array|ArrayBuffer|SharedArrayBuffer|DataView|WebAssembly)\b/,
  );
  assert.doesNotMatch(executable, /\.grow\s*\(/);
});

test('bootstrapCore never allocates over core.memory: wasm bytes untouched after bootstrap', () => {
  const real = loadRealV5Exports();
  const before = new Uint8Array(real.memory.buffer).slice(0, 4096);
  const boot = bootstrapCore({ exports: real, memory: real.memory, capabilities: ABI5_CAPS });
  assert.equal(boot.arena.source, CORE_BOOTSTRAP_ARENA_SOURCE);
  assert.equal(CORE_BOOTSTRAP_ARENA_SOURCE, 'rust-owned');
  assert.equal(CORE_BOOTSTRAP_ARENA_OWNER, 'rust');
  assert.equal(boot.rustOwnedArena.jsAllocates, false);
  assert.deepEqual(new Uint8Array(real.memory.buffer).slice(0, 4096), before);
  const summary = boot.describe();
  assert.equal(summary.capabilities, ABI5_CAPS);
  assert.equal(summary.schema, CORE_BOOTSTRAP_SCHEMA);
});

test('bootstrap arena metadata mirrors canonical Rust audit-arena constants with no JS allocator', () => {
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

  assert.equal(arena.bufferByteLength, memory.buffer.byteLength);
  assert.equal(arena.capacityBytes, memory.buffer.byteLength);
  const before = arena.bufferByteLength;
  memory.grow(1);
  assert.equal(arena.bufferByteLength, before + 65536);
  assert.equal(arena.capacityBytes, before + 65536);
  for (const key of [
    'reserve', 'reserveAligned', 'alloc', 'allocU8', 'allocU16', 'allocU32', 'allocF32', 'allocF64',
    'ensure', 'allocate', 'grow', 'offset', 'cursor', 'usedBytes', 'bump',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(arena, key),
      false,
      `JS bump-allocator surface must be absent on arena metadata: ${key}`,
    );
  }
});
