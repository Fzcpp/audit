// M211/M234/M239/M244: live real-artifact profile tests for the JS kernel-core loaders
// against the committed core ABI v2 wasm artifact
// (crates/audit-core/dist-v2/audit_core.wasm, 159 exports = 156 functions +
// memory / __data_end / __heap_base / abi 2 / 0xffe; M234 rebuild carries the
// two M231 render-plan text-shadow output exports; M239 rebuilt both
// profiles against the M229 layout UST1 side-table consumer kernel; M244
// rebuilt both profiles again against the M236 style gridTracks + env()
// safe-area kernel, with the same 159 / 156 / abi 2 / 0xffe export surface).
//
// The existing abi-v2-profile tests cover the JS-side v2 tables with
// synthetic export objects; this file pins the actual linked wasm module:
//   - core-loader loadCoreWasm({ abi: 2 }) accepts dist-v2 and validates its
//     full 156-function table + memory + abiVersion 2 + capabilities 0xffe
//     (the post-M231 v2 table includes the two text-shadow output exports,
//     air_render_text_shadow_count / _ptr)
//   - default abi 1 rejects dist-v2 fail-closed (ABI_VERSION_MISMATCH)
//   - v1 committed dist still loads under the default abi 1 profile and is
//     rejected under abi 2 (MISSING_EXPORT, 47 exports short)
//   - core-bootstrap bootstrapCore(core, { abi: 2 }) binds all seven
//     namespaces, probes their namespace ABI versions, and binds session
//     lifecycles for layout/style/render/hit/svg/anim (font has none)

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CORE_ABI_VERSION,
  CORE_ABI_VERSION_V2,
  CORE_ABI_PROFILES,
  CORE_FUNCTION_EXPORTS_V2,
  CORE_LOADER_ERROR,
  CORE_WASM_RELATIVE_PATH_V2,
  CoreLoaderError,
  loadCoreWasm,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_NAMESPACES_V2,
  CORE_NAMESPACE_ABI_EXPORT_V2,
  bootstrapCore,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';

const CORE_V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const CORE_V1_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

test('M211 core-loader: committed dist-v2 wasm loads under abi: 2 and is rejected under default abi 1', () => {
  assert.equal(CORE_ABI_PROFILES[2].wasmRelativePath, CORE_WASM_RELATIVE_PATH_V2);
  assert.equal(CORE_WASM_RELATIVE_PATH_V2, 'crates/audit-core/dist-v2/audit_core.wasm');
  const bytes = readBytes(CORE_V2_WASM_URL);

  const core = loadCoreWasm({ wasmBytes: bytes, abi: 2 });
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION_V2);
  assert.equal(core.capabilities, 0xffe);
  assert.equal(core.memory, core.exports.memory);
  assert.equal(Object.keys(core.exports).length, 159);
  for (const name of CORE_FUNCTION_EXPORTS_V2) {
    assert.equal(typeof core.exports[name], 'function', `dist-v2 must export ${name}`);
  }
  assert.equal(CORE_FUNCTION_EXPORTS_V2.length, 156);
  for (const name of ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']) {
    assert.ok(CORE_FUNCTION_EXPORTS_V2.includes(name), `core-loader v2 table must contain ${name}`);
    assert.equal(typeof core.exports[name], 'function', `dist-v2 must export M231 ${name}`);
    assert.equal(Object.keys(core.exports).includes(name), true);
  }

  // Re-validating the real exports object under the v2 profile agrees.
  const revalidated = validateCoreExports(core.exports, { abi: 2 });
  assert.equal(revalidated.capabilities, 0xffe);
  assert.equal(revalidated.memory, core.memory);

  // Default profile (abi 1) rejects the v2 artifact at the ABI version probe.
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH
      && err.expected === CORE_ABI_VERSION
      && err.abiVersion === CORE_ABI_VERSION_V2,
  );
  assert.throws(
    () => loadCoreWasm({ wasmBytes: bytes, abi: 1 }),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
  );
});

test('M211 core-loader: committed v1 dist still loads under default abi 1 and fails closed under abi 2', () => {
  const v1Bytes = readBytes(CORE_V1_WASM_URL);
  const v1Core = loadCoreWasm({ wasmBytes: v1Bytes });
  assert.equal(v1Core.exports.air_core_abi_version(), CORE_ABI_VERSION);
  assert.equal(v1Core.capabilities, 0x7e);
  assert.equal(Object.keys(v1Core.exports).length, 112);

  assert.throws(
    () => loadCoreWasm({ wasmBytes: v1Bytes, abi: 2 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && Array.isArray(err.missing)
      && err.missing.length === 47,
  );
});

test('M211 core-bootstrap: real dist-v2 bootstraps all seven namespaces with live v2 capability routing', () => {
  const bytes = readBytes(CORE_V2_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: bytes, abi: 2 });

  assert.throws(
    () => bootstrapCore(core),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 3 }),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 3
      && err.actual === 2,
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 4 }),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 4
      && err.actual === 2,
  );
  // M418: abi 5 is a supported bootstrap profile: a v2 core fails with an ABI
  // version mismatch, and an unknown abi 6 fails closed as INVALID_OPTIONS.
  assert.throws(
    () => bootstrapCore(core, { abi: 5 }),
    (err) => err.code === 'CORE_BOOTSTRAP_ABI_VERSION_MISMATCH'
      && err.expected === 5
      && err.actual === 2,
  );
  assert.throws(
    () => bootstrapCore(core, { abi: 6 }),
    (err) => err.code === 'CORE_BOOTSTRAP_INVALID_OPTIONS' && err.key === 'abi',
  );

  const boot = bootstrapCore(core, {
    abi: 2,
    require: ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim'],
  });
  assert.equal(boot.abiVersion, 2);
  assert.equal(boot.capabilities, 0xffe);
  assert.equal(boot.capabilitiesInfo.abi, 2);
  assert.deepEqual(Object.keys(boot.namespaces), ['layout', 'style', 'render', 'font', 'hit', 'svg', 'anim']);
  assert.deepEqual({ ...boot.capabilitiesInfo.namespaces }, {
    layout: true, style: true, render: true, font: true, hit: true, svg: true, anim: true,
  });

  const expectedNamespaceAbi = CORE_BOOTSTRAP_ABI_PROFILES[2].namespaceAbiVersion;
  assert.deepEqual({ ...expectedNamespaceAbi }, {
    layout: 2, style: 1, render: 3, font: null, hit: 1, svg: 1, anim: 1,
  });
  for (const ns of CORE_BOOTSTRAP_NAMESPACES_V2) {
    const descriptor = boot.namespaces[ns];
    assert.equal(descriptor.claimed, true, `${ns}.claimed`);
    assert.equal(descriptor.available, true, `${ns}.available`);
    assert.equal(descriptor.abiVersionActual, expectedNamespaceAbi[ns], `${ns}.abiVersionActual`);
    assert.equal(boot.canUse(ns), true, `${ns}.canUse`);
    assert.equal(boot.isAvailable(ns), true, `${ns}.isAvailable`);
    assert.equal(descriptor.exports.memory, core.memory);
    assert.ok(descriptor.binding, `${ns}.binding`);
    assert.equal(boot.requireBinding(ns), descriptor.binding);
    if (ns === 'font') {
      assert.equal(descriptor.sessions, null);
    } else {
      assert.ok(descriptor.sessions, `${ns}.sessions`);
    }
    const abiExport = CORE_NAMESPACE_ABI_EXPORT_V2[ns];
    if (abiExport !== null) {
      assert.equal(core.exports[abiExport](), expectedNamespaceAbi[ns], `${ns} live abi probe`);
    }
  }

  // Live session allocation/release through the new v2 namespace bindings.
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
  });
  assert.equal(boot.describe().abiVersion, 2);

  const validated = validateBootstrapCore(core, { abi: 2 });
  assert.equal(validated.capabilities, 0xffe);
  assert.equal(validated.memory, core.memory);
  assert.throws(
    () => validateBootstrapCore(core),
    (err) => err.code === 'CORE_BOOTSTRAP_CAPABILITIES_INVALID',
  );
});

test('M211 core-bootstrap: committed v1 dist still bootstraps under the default abi 1 profile', () => {
  const v1Bytes = readBytes(CORE_V1_WASM_URL);
  const v1Core = loadCoreWasm({ wasmBytes: v1Bytes });
  const boot = bootstrapCore(v1Core);
  assert.equal(boot.abiVersion, 1);
  assert.equal(boot.capabilities, 0x7e);
  assert.deepEqual(Object.keys(boot.namespaces), ['layout', 'style', 'render', 'font']);
  assert.equal(boot.namespaces.layout.available, true);
  assert.equal(boot.namespaces.style.available, true);
  assert.equal(boot.namespaces.render.available, true);
  assert.equal(boot.namespaces.font.available, true);
});

test('M251 v2 artifact separation: dist-v2 is rejected under abi 3 and v1 dist is rejected under abi 3', () => {
  const v2Bytes = readBytes(CORE_V2_WASM_URL);
  assert.throws(
    () => loadCoreWasm({ wasmBytes: v2Bytes, abi: 3 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.missing.length === 19,
  );
  const v1Bytes = readBytes(CORE_V1_WASM_URL);
  assert.throws(
    () => loadCoreWasm({ wasmBytes: v1Bytes, abi: 3 }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.MISSING_EXPORT
      && err.missing.length === 66,
  );
});
