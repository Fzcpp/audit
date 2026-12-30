// M251/M289/M349: live real-artifact profile tests for the JS kernel-core loaders
// against the committed core ABI v3 wasm artifact
// (crates/audit-core/dist-v3/audit_core.wasm, 178 exports = 175 functions +
// memory / __data_end / __heap_base, abi 3, capabilities 0x1ffe; 19 additive
// exports: 7 air_arena_* + 4 layout + 5 style [2 handoff + 3 content-info] +
// 3 render).
//
//   - core-loader loadCoreWasm({ abi: 3 }) accepts dist-v3 and validates its
//     full 175 required function table (incl. the M349-required content-info
//     trio) + memory + abiVersion 3 + capabilities 0x1ffe; absent/partial
//     content-info fails closed with MISSING_EXPORT
//   - default abi 1 and abi 2 reject dist-v3 fail-closed (ABI_VERSION_MISMATCH)
//   - v2 committed dist fails closed under abi 3 (MISSING_EXPORT, 16 short)
//   - core-bootstrap bootstrapCore(core, { abi: 3 }) binds all eight
//     namespaces (arena via CAP_ARENA_HANDOFF 0x1000, namespace ABI 1, no
//     session), probes every namespace ABI version and binds session
//     lifecycles for layout/style/render/hit/svg/anim (font and arena have none)
//   - live air_arena_* registry exports respond through the loaded module

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_ABI_PROFILES,
  CORE_ABI_VERSION,
  CORE_ABI_VERSION_V2,
  CORE_ABI_VERSION_V3,
  CORE_ARENA_EXPORTS,
  CORE_FUNCTION_EXPORT_COUNT_V3,
  CORE_FUNCTION_EXPORTS_V3,
  CORE_LOADER_ERROR,
  CORE_NAMESPACE_EXPORTS_V3,
  CORE_REQUIRED_EXPORTS_V3,
  CORE_STYLE_CONTENT_INFO_EXPORTS,
  CORE_WASM_RELATIVE_PATH_V3,
  CoreLoaderError,
  loadCoreWasm,
  validateCoreCapabilities,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAP_V3,
  CORE_KNOWN_MASK_V3,
  CORE_NAMESPACE_CAP_V3,
  CORE_NAMESPACE_PREFIX_V3,
  CapabilityRouterError,
  canUseCore,
  describeCapabilities,
  isKnownNamespace,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_NAMESPACES_V3,
  CORE_NAMESPACE_ABI_EXPORT_V3,
  bootstrapCore,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';

const CORE_V3_WASM_URL = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
const CORE_V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const CORE_V1_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

test('M251 core-loader: committed dist-v3 wasm loads under abi: 3 and is rejected under abi 1/2', () => {
  assert.equal(CORE_ABI_PROFILES[3].wasmRelativePath, CORE_WASM_RELATIVE_PATH_V3);
  assert.equal(CORE_WASM_RELATIVE_PATH_V3, 'crates/audit-core/dist-v3/audit_core.wasm');
  const bytes = readBytes(CORE_V3_WASM_URL);

  const core = loadCoreWasm({ wasmBytes: bytes, abi: 3 });
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION_V3);
  assert.equal(core.capabilities, 0x1ffe);
  assert.equal(core.memory, core.exports.memory);
  assert.equal(Object.keys(core.exports).length, 178);
  for (const name of CORE_FUNCTION_EXPORTS_V3) {
    assert.equal(typeof core.exports[name], 'function', `dist-v3 must export ${name}`);
  }
  assert.equal(CORE_FUNCTION_EXPORTS_V3.length, 175);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V3, 175);
  assert.equal(CORE_REQUIRED_EXPORTS_V3.length, 176);
  assert.equal(CORE_REQUIRED_EXPORTS_V3[175], 'memory');
  assert.equal(CORE_STYLE_CONTENT_INFO_EXPORTS.length, 3);
  assert.deepEqual(CORE_STYLE_CONTENT_INFO_EXPORTS, [
    'air_style_content_count',
    'air_style_content_len',
    'air_style_content_ptr',
  ]);
  for (const name of CORE_STYLE_CONTENT_INFO_EXPORTS) {
    assert.ok(CORE_FUNCTION_EXPORTS_V3.includes(name), `M349: ${name} is a required v3 function export`);
    assert.ok(CORE_NAMESPACE_EXPORTS_V3.style.includes(name), `M349: ${name} is in the v3 style namespace`);
    assert.equal(typeof core.exports[name], 'function', `dist-v3 must export ${name}`);
  }
  assert.equal(CORE_NAMESPACE_EXPORTS_V3.style.length, 20);
  assert.equal(CORE_ABI_PROFILES[3].optionalFunctionExportCount, 0);
  assert.equal(CORE_ABI_PROFILES[3].optionalFunctionExports.length, 0);
  assert.equal(CORE_ABI_PROFILES[3].functionExportCount, 175);
  assert.equal(CORE_ABI_PROFILES[3].functionExportCountWithOptional, 175);
  assert.deepEqual(CORE_ABI_PROFILES[3].functionExportsWithOptional, CORE_FUNCTION_EXPORTS_V3);
  assert.equal(Object.prototype.hasOwnProperty.call(CORE_BOOTSTRAP_ABI_PROFILES[3], 'optionalNamespaceExports'), false, 'M349: no optional namespace export table in the v3 bootstrap profile');
  for (const name of CORE_ARENA_EXPORTS) {
    assert.equal(typeof core.exports[name], 'function', `dist-v3 must export ${name}`);
  }
  assert.equal(CORE_ARENA_EXPORTS.length, 7);

  const revalidated = validateCoreExports(core.exports, { abi: 3 });
  assert.equal(revalidated.capabilities, 0x1ffe);
  assert.equal(revalidated.memory, core.memory);

  // Lower profiles reject the v3 artifact at the ABI version probe.
  for (const [abi, expectedVersion] of [[1, CORE_ABI_VERSION], [2, CORE_ABI_VERSION_V2]]) {
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bytes, abi }),
      (err) => err instanceof CoreLoaderError
        && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH
        && err.expected === abi
        && err.abiVersion === CORE_ABI_VERSION_V3,
    );
    assert.ok(expectedVersion < CORE_ABI_VERSION_V3);
  }
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
  );
});

test('M251/M349 core-loader: committed dist-v2 fails closed under abi 3 (19 exports short)', () => {
  const v2Bytes = readBytes(CORE_V2_WASM_URL);
  assert.throws(
    () => loadCoreWasm({ wasmBytes: v2Bytes, abi: 3 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && Array.isArray(err.missing)
      && err.missing.length === 19,
  );
  const v1Bytes = readBytes(CORE_V1_WASM_URL);
  assert.throws(
    () => loadCoreWasm({ wasmBytes: v1Bytes, abi: 3 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && Array.isArray(err.missing)
      && err.missing.length === 66,
  );
});

test('M251 core-bootstrap: real dist-v3 bootstraps all eight namespaces with live arena routing', () => {
  const bytes = readBytes(CORE_V3_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: bytes, abi: 3 });

  assert.throws(
    () => bootstrapCore(core),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 2 }),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 4 }),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 4
      && err.actual === 3,
  );
  // M418: abi 5 is a supported bootstrap profile: a v3 core fails with an ABI
  // version mismatch, and an unknown abi 6 fails closed as INVALID_OPTIONS.
  assert.throws(
    () => bootstrapCore(core, { abi: 5 }),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 5
      && err.actual === 3,
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 6 }),
    (err) => err.code === 'CORE_BOOTSTRAP_INVALID_OPTIONS' && err.key === 'abi',
  );

  const boot = bootstrapCore(core, {
    abi: 3,
    require: ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena'],
  });
  assert.equal(boot.abiVersion, 3);
  assert.equal(boot.capabilities, 0x1ffe);
  assert.equal(boot.capabilitiesInfo.abi, 3);
  assert.equal(boot.capabilitiesInfo.features.arenaHandoff, true);
  assert.deepEqual(Object.keys(boot.namespaces), [
    'layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena',
  ]);
  assert.deepEqual({ ...boot.capabilitiesInfo.namespaces }, {
    layout: true, style: true, render: true, font: true,
    hit: true, svg: true, anim: true, arena: true,
  });

  const expectedNamespaceAbi = CORE_BOOTSTRAP_ABI_PROFILES[3].namespaceAbiVersion;
  assert.deepEqual({ ...expectedNamespaceAbi }, {
    layout: 2, style: 1, render: 3, font: null, hit: 1, svg: 1, anim: 1, arena: 1,
  });
  for (const ns of CORE_BOOTSTRAP_NAMESPACES_V3) {
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, true, `${ns}.claimed`);
    assert.equal(descriptor.available, true, `${ns}.available`);
    assert.equal(descriptor.abiVersionActual, expectedNamespaceAbi[ns], `${ns}.abiVersionActual`);
    assert.equal(boot.canUse(ns), true, `${ns}.canUse`);
    assert.equal(boot.isAvailable(ns), true, `${ns}.isAvailable`);
    assert.equal(descriptor.exports.memory, core.memory);
    assert.ok(descriptor.binding, `${ns}.binding`);
    assert.equal(boot.requireBinding(ns), descriptor.binding);
    if (ns === 'font' || ns === 'arena') {
      assert.equal(descriptor.sessions, null);
    } else {
      assert.ok(descriptor.sessions, `${ns}.sessions`);
    }
    const abiExport = CORE_NAMESPACE_ABI_EXPORT_V3[ns];
    if (abiExport !== null) {
      assert.equal(core.exports[abiExport](), expectedNamespaceAbi[ns], `${ns} live abi probe`);
    }
  }

  // Live arena handoff registry probe through the bootstrap view.
  const arena = boot.namespaces.arena;
  assert.equal(arena.abiVersion, 1);
  assert.equal(arena.abiVersionExport, 'air_arena_handoff_abi_version');
  assert.equal(arena.prefix, 'air_arena_');
  assert.equal(arena.exports.air_arena_handoff_abi_version(), 1);
  assert.equal(arena.exports.air_arena_segment_count(), 0);
  assert.equal(arena.exports.air_arena_segment_epoch(), 0);
  assert.equal(arena.exports.air_arena_segment_ptr(1), 0);
  assert.equal(arena.exports.air_arena_segment_validate(1, 1, 0, 4), 1);
  assert.equal(arena.exports.air_arena_segment_release(1), 1);
  assert.equal(arena.exports.air_arena_segment_desc(1, 0), 9);
  assert.equal(boot.bindings.arena.namespace, 'arena');
  assert.equal(boot.bindings.arena.sessionNamespace, null);
  assert.equal(boot.bindings.arena.sessions, null);
  assert.equal(boot.bindings.arena.exports, arena.exports);

  // M349: the content-info trio is a required part of the style namespace
  // view/binding of the 178-export core and responds live (0 before resolve).
  const styleView = boot.namespaces.style;
  for (const name of CORE_STYLE_CONTENT_INFO_EXPORTS) {
    assert.equal(typeof styleView.exports[name], 'function', `style view must expose ${name}`);
    assert.equal(styleView.exports[name], core.exports[name]);
    assert.equal(boot.bindings.style.exports[name], core.exports[name]);
  }
  const styleHandle = styleView.sessions.allocate();
  assert.equal(styleView.exports.air_style_content_count(styleHandle.coreHandle), 0);
  assert.equal(styleView.exports.air_style_content_len(styleHandle.coreHandle), 0);
  assert.equal(styleView.exports.air_style_content_ptr(styleHandle.coreHandle), 0);
  styleView.sessions.release(styleHandle);
  styleView.sessions.assertNoLeaks();

  // Live session allocation/release through the v2 namespace bindings.
  for (const ns of ['hit', 'svg', 'anim']) {
    const sessions = boot.namespaces[ns].sessions;
    assert.equal(sessions.namespace, `air_${ns}`);
    const handle = sessions.allocate();
    assert.equal(sessions.use(handle), handle.coreHandle);
    sessions.release(handle);
    sessions.assertNoLeaks();
  }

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
  assert.equal(boot.describe().abiVersion, 3);
  assert.deepEqual(Object.keys(boot.describe().namespaces), [
    'layout', 'style', 'render', 'font', 'hit', 'svg', 'anim', 'arena',
  ]);

  const validated = validateBootstrapCore(core, { abi: 3 });
  assert.equal(validated.capabilities, 0x1ffe);
  assert.equal(validated.memory, core.memory);
  assert.throws(
    () => validateBootstrapCore(core, { abi: 2 }),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  assert.throws(
    () => validateBootstrapCore(core),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
});

test('M251 router: committed dist-v3 capabilities route the arena namespace via bit 12', () => {
  const bytes = readBytes(CORE_V3_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: bytes, abi: 3 });

  assert.equal(validateCoreCapabilities(core.capabilities, { abi: 3 }), 0x1ffe);
  assert.throws(
    () => validateCoreCapabilities(core.capabilities, { abi: 2 }),
    (err) => err instanceof CoreLoaderError && err.unknownBits === 0x1000,
  );

  assert.equal(CORE_CAP_V3.ARENA_HANDOFF, 0x1000);
  assert.equal(CORE_KNOWN_MASK_V3, 0x1ffe);
  assert.equal(CORE_NAMESPACE_CAP_V3.arena, 0x1000);
  assert.equal(CORE_NAMESPACE_PREFIX_V3.arena, 'air_arena_');
  assert.equal(isKnownNamespace('arena', { abi: 3 }), true);
  assert.equal(canUseCore(core.capabilities, 'arena', { abi: 3 }), true);
  assert.equal(validateCapabilities(core.capabilities, { abi: 3 }), 0x1ffe);
  assert.throws(
    () => validateCapabilities(core.capabilities, { abi: 2 }),
    (err) => err instanceof CapabilityRouterError && err.details.unknownBits === 0x1000,
  );
  assert.throws(
    () => validateCapabilities(core.capabilities),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );

  const described = describeCapabilities(core.capabilities, { abi: 3 });
  assert.equal(described.abi, 3);
  assert.deepEqual({ ...described.namespaces }, {
    layout: true, style: true, render: true, font: true,
    hit: true, svg: true, anim: true, arena: true,
  });
  assert.deepEqual({ ...described.features }, {
    text: true, hitTest: true, svg: true, anim: true, renderExt: true, arenaHandoff: true,
    renderFiltersGroups: false, renderResources: false,
    renderS2fContext: false, renderS2iInstanceRange: false, renderGeomClip: false,
    layoutText: false, styleSelectorParse: false, svgQuery: false, fontAtlasPlan: false,
    renderFilterMatrix: false, renderBgGeometry: false,
    layoutStickyV1: false, styleSelectorQuery: false,
  });
});

test('M349 core-loader: content-info trio is required under abi 3 (absent/partial/non-callable fail closed)', () => {
  const bytes = readBytes(CORE_V3_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: bytes, abi: 3 });
  const trio = [...CORE_STYLE_CONTENT_INFO_EXPORTS];

  // Absent trio (legacy 175-export v3 surface) fails closed: all 3 listed missing.
  const absent = { ...core.exports };
  for (const name of trio) delete absent[name];
  assert.throws(
    () => validateCoreExports(absent, { abi: 3 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && Array.isArray(err.missing)
      && err.missing.length === 3
      && trio.every((name) => err.missing.includes(name)),
  );

  // Partial trio (1 or 2 present) fails closed listing only the missing names.
  for (const keep of [1, 2]) {
    const partial = { ...core.exports };
    for (const name of trio.slice(keep)) delete partial[name];
    assert.throws(
      () => validateCoreExports(partial, { abi: 3 }),
      (err) => err instanceof CoreLoaderError
        && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
        && err.missing.length === 3 - keep
        && err.missing.every((name) => trio.slice(keep).includes(name)),
      `partial content-info trio keep=${keep} must fail closed`,
    );
  }

  // Present but non-callable content-info export fails closed as wrong type.
  for (const name of trio) {
    const wrongType = { ...core.exports, [name]: 0 };
    assert.throws(
      () => validateCoreExports(wrongType, { abi: 3 }),
      (err) => err instanceof CoreLoaderError
        && err.code === CORE_LOADER_ERROR.INVALID_EXPORT_TYPE
        && err.invalid.some((item) => item.name === name),
      `${name} non-callable must fail closed`,
    );
  }

  // The tightened v3 profile no longer exposes an optional-group error code.
  assert.equal(Object.prototype.hasOwnProperty.call(CORE_LOADER_ERROR, 'OPTIONAL_EXPORT_GROUP'), false);
  assert.equal(CORE_ABI_PROFILES[3].optionalFunctionExports.length, 0);
});
