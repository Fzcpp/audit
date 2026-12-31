// M483 S5-7a: core ABI 1-4 JS profile retirement. Core ABI 5 (dist-v5, 322
// exports / caps 0x7ffffffe) is the only accepted profile across
// core-loader, capability-router, core-bootstrap, handoff-segments and the
// air-core-gate tool; the retired ABI 1-4 profile values fail closed with
// typed errors, and the ABI 1-4 artifacts fail closed as missing exports.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CORE_ABI_PROFILES,
  CORE_ABI_VERSION,
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_NAMESPACE_EXPORTS_V5,
  CORE_REQUIRED_EXPORTS_V5,
  CORE_WASM_RELATIVE_PATH,
  CORE_WASM_RELATIVE_PATH_V5,
  CORE_LOADER_ERROR,
  CoreLoaderError,
  loadCoreWasm,
  resolveCoreAbiProfile,
  resolveCoreAbiProfiles,
  validateCoreCapabilities,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_CAPABILITY_PROFILES,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACES_V5,
  CAPABILITY_ROUTER_ERROR,
  CapabilityRouterError,
  resolveCapabilityProfile,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_ERROR,
  CORE_NAMESPACE_ABI_VERSION_V5,
  bootstrapCore,
  resolveBootstrapAbiProfile,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';
import {
  CORE_HANDOFF_ERROR,
  CORE_HANDOFF_KNOWN_CAPABILITIES,
  CORE_HANDOFF_KNOWN_CAPABILITIES_V5,
  CORE_HANDOFF_SUPPORTED_ABI_VERSIONS,
  loadCoreHandoff,
} from '../../src/air-kernel-core/handoff-segments.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const DIST_V4 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const DIST_V3 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm');
const DIST_V2 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
const DIST_V1 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

const V5_BYTES = fs.readFileSync(DIST_V5);

function assertLoaderInvalidOptions(fn, label) {
  assert.throws(
    fn,
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
    label,
  );
}

test('M483 core-loader: ABI 5 is the default and only profile (CORE_ABI_PROFILES lists 5 only)', () => {
  assert.deepEqual(Object.keys(CORE_ABI_PROFILES), ['5']);
  assert.equal(CORE_ABI_VERSION, 5);
  assert.equal(CORE_ABI_VERSION_V5, 5);
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(CORE_WASM_RELATIVE_PATH_V5, CORE_WASM_RELATIVE_PATH);
  assert.equal(CORE_ABI_PROFILES[5].functionExportCount, 321);
  assert.equal(CORE_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(CORE_ABI_PROFILES[5].capabilityBits.KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 321);
  assert.equal(CORE_FUNCTION_EXPORTS_V5.length, 321);
  assert.equal(CORE_REQUIRED_EXPORTS_V5.length, 322);
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.layout.length, 54);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.style.length, 101);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.render.length, 101);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.font.length, 18);
  assert.equal(CORE_NAMESPACE_EXPORTS_V5.svg.length, 15);

  // Retired ABI version literals are distinct from ABI 5 and never resolve.
  for (const legacyAbi of [2, 3, 4]) {
    assert.notEqual(legacyAbi, 5);
    assert.equal(CORE_ABI_PROFILES[legacyAbi], undefined);
  }

  // Default resolution is ABI 5; explicit 5 and [5] resolve to it.
  assert.equal(resolveCoreAbiProfile(undefined), CORE_ABI_PROFILES[5]);
  assert.equal(resolveCoreAbiProfile(5), CORE_ABI_PROFILES[5]);
  assert.deepEqual(resolveCoreAbiProfiles(undefined).map((p) => p.abi), [5]);
  assert.deepEqual(resolveCoreAbiProfiles([5]).map((p) => p.abi), [5]);
});

test('M483 core-loader: options.abi 1..4 fail closed with typed CORE_LOADER_INVALID_OPTIONS', () => {
  for (const abi of [1, 2, 3, 4]) {
    assertLoaderInvalidOptions(() => resolveCoreAbiProfile(abi), `resolveCoreAbiProfile(${abi})`);
    assertLoaderInvalidOptions(() => resolveCoreAbiProfiles(abi), `resolveCoreAbiProfiles(${abi})`);
    assertLoaderInvalidOptions(() => resolveCoreAbiProfiles([abi]), `resolveCoreAbiProfiles([${abi}])`);
    assertLoaderInvalidOptions(() => resolveCoreAbiProfiles([4, 5]), 'resolveCoreAbiProfiles([4,5])');
    assertLoaderInvalidOptions(
      () => loadCoreWasm({ wasmBytes: V5_BYTES, abi }),
      `loadCoreWasm(abi=${abi})`,
    );
    assertLoaderInvalidOptions(
      () => validateCoreCapabilities(0x7ffffffe, { abi }),
      `validateCoreCapabilities(abi=${abi})`,
    );
    assertLoaderInvalidOptions(
      () => validateCoreExports({}, { abi }),
      `validateCoreExports(abi=${abi})`,
    );
  }
  for (const [abi, legacyMask] of [[2, 0xffe], [3, 0x1ffe], [4, 0x7ffe]]) {
    assertLoaderInvalidOptions(
      () => loadCoreWasm({ wasmBytes: V5_BYTES, abi, capabilities: legacyMask }),
      `loadCoreWasm(abi=${abi}, legacyMask=0x${legacyMask.toString(16)})`,
    );
    assertLoaderInvalidOptions(
      () => validateCoreCapabilities(legacyMask, { abi }),
      `validateCoreCapabilities(0x${legacyMask.toString(16)}, { abi: ${abi} })`,
    );
    assert.throws(
      () => validateCapabilities(legacyMask, { abi }),
      (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      `router validateCapabilities(0x${legacyMask.toString(16)}, { abi: ${abi} })`,
    );
  }
  assertLoaderInvalidOptions(() => loadCoreWasm({ wasmBytes: V5_BYTES, abi: [5, 6] }), 'abi [5,6]');
  assertLoaderInvalidOptions(() => loadCoreWasm({ wasmBytes: V5_BYTES, abi: [] }), 'abi []');
  assertLoaderInvalidOptions(() => loadCoreWasm({ wasmBytes: V5_BYTES, abi: '5' }), 'abi "5"');
});

test('M483 core-loader: committed dist-v5 passes resolution (322 exports / caps 0x7ffffffe)', () => {
  const loaded = loadCoreWasm({ wasmBytes: V5_BYTES });
  assert.equal(loaded.exports.air_core_abi_version(), 5);
  assert.equal(loaded.exports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(loaded.capabilities, 0x7ffffffe);
  assert.ok(Object.keys(loaded.exports).length >= 322);

  const explicit = loadCoreWasm({ wasmBytes: V5_BYTES, abi: 5 });
  assert.equal(explicit.capabilities, 0x7ffffffe);

  const candidates = loadCoreWasm({ wasmBytes: V5_BYTES, abi: [5] });
  assert.equal(candidates.capabilities, 0x7ffffffe);

  // Capability mask rules: reserved bit 0 and unknown bits outside 0x7ffffffe
  // fail closed; ABI 5 subsets are accepted.
  assert.equal(validateCoreCapabilities(0x7ffffffe), 0x7ffffffe);
  assert.throws(
    () => validateCoreCapabilities(0x4000001),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES,
  );
  assert.throws(
    () => validateCoreCapabilities(0x7ffffff),
    (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_CAPABILITIES,
  );
});

test('M483 core-loader: committed ABI 1-4 artifacts (when present) fail closed as missing exports', () => {
  for (const [label, dist] of [['v1', DIST_V1], ['v2', DIST_V2], ['v3', DIST_V3], ['v4', DIST_V4]]) {
    if (!fs.existsSync(dist)) continue;
    const bytes = fs.readFileSync(dist);
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bytes }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.MISSING_EXPORT,
      `dist-${label} must fail closed as missing ABI 5 exports`,
    );
    assert.throws(
      () => loadCoreWasm({ wasmBytes: bytes, abi: 5 }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.MISSING_EXPORT,
      `dist-${label} must fail closed under explicit abi 5`,
    );
  }
});

test('M483 capability-router: CORE_CAPABILITY_PROFILES only ABI 5; abi != 5 fails closed typed', () => {
  assert.deepEqual(Object.keys(CORE_CAPABILITY_PROFILES), ['5']);
  assert.equal(CORE_CAPABILITY_PROFILES[5].abi, 5);
  assert.equal(CORE_CAPABILITY_PROFILES[5].knownMask, 0x7ffffffe);
  assert.equal(CORE_KNOWN_MASK_V5, 0x7ffffffe);
  assert.deepEqual([...CORE_NAMESPACES_V5].sort(), ['anim', 'arena', 'font', 'hit', 'layout', 'render', 'style', 'svg']);
  assert.equal(resolveCapabilityProfile(undefined), CORE_CAPABILITY_PROFILES[5]);
  assert.equal(resolveCapabilityProfile(5), CORE_CAPABILITY_PROFILES[5]);

  for (const abi of [1, 2, 3, 4, 6, '5']) {
    assert.throws(
      () => resolveCapabilityProfile(abi),
      (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      `resolveCapabilityProfile(${String(abi)}) must fail closed`,
    );
    assert.throws(
      () => validateCapabilities(0x7ffffffe, { abi }),
      (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
      `validateCapabilities(abi=${String(abi)}) must fail closed`,
    );
  }

  assert.equal(validateCapabilities(0x7ffffffe), 0x7ffffffe);
  assert.equal(validateCapabilities(0x7ffffffe, { abi: 5 }), 0x7ffffffe);
  assert.throws(
    () => validateCapabilities(0x7ffffff),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
  assert.throws(
    () => validateCapabilities(0x4000001),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
  );
});

test('M483 core-bootstrap: profiles 1..4 retired, default/only 5; dist-v5 bootstraps', () => {
  assert.deepEqual(Object.keys(CORE_BOOTSTRAP_ABI_PROFILES), ['5']);
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(CORE_NAMESPACE_ABI_VERSION_V5.layout, 2);
  assert.equal(CORE_NAMESPACE_ABI_VERSION_V5.arena, 1);
  assert.equal(resolveBootstrapAbiProfile(undefined), CORE_BOOTSTRAP_ABI_PROFILES[5]);

  for (const abi of [1, 2, 3, 4, 6, '5']) {
    assert.throws(
      () => resolveBootstrapAbiProfile(abi),
      (err) => err.name === 'CoreBootstrapError' && err.code === CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `resolveBootstrapAbiProfile(${String(abi)}) must fail closed`,
    );
  }

  const loaded = loadCoreWasm({ wasmBytes: V5_BYTES });
  const validated = validateBootstrapCore(loaded);
  assert.equal(validated.capabilities, 0x7ffffffe);
  const boot = bootstrapCore(loaded);
  assert.equal(boot.abiVersion, 5);
  assert.deepEqual(Object.keys(boot.namespaces).sort(), ['anim', 'arena', 'font', 'hit', 'layout', 'render', 'style', 'svg']);
  assert.equal(boot.capabilities, 0x7ffffffe);

  for (const abi of [1, 2, 3, 4]) {
    assert.throws(
      () => bootstrapCore(loaded, { abi }),
      (err) => err.name === 'CoreBootstrapError' && err.code === CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `bootstrapCore(abi=${abi}) must fail closed`,
    );
    assert.throws(
      () => validateBootstrapCore(loaded, { abi }),
      (err) => err.name === 'CoreBootstrapError' && err.code === CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
      `validateBootstrapCore(abi=${abi}) must fail closed`,
    );
  }
});

test('M483 handoff-segments: supported ABI versions = [5]; ABI 5 known mask 0x7ffffffe; dist-v5 binds', () => {
  assert.deepEqual([...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(CORE_HANDOFF_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.equal(CORE_HANDOFF_KNOWN_CAPABILITIES_V5, 0x7ffffffe);

  const binding = loadCoreHandoff({ wasmBytes: V5_BYTES });
  assert.equal(binding.abiVersion, 5);
  assert.equal(binding.capabilities, 0x7ffffffe);
  assert.equal(binding.handoffAbiVersion, 1);

  for (const abi of [1, 2, 3, 4]) {
    assert.throws(
      () => loadCoreHandoff({ wasmBytes: V5_BYTES, abi }),
      (err) => err.name === 'CoreHandoffError' && err.code === CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      `loadCoreHandoff(abi=${abi}) must fail closed`,
    );
  }
});
