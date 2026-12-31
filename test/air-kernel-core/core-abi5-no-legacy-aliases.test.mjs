// M561: no fake ABI 2/3/4 compatibility aliases remain on the core-loader,
// core-bootstrap, or capability-router namespaces; ABI 1-4 inputs fail closed
// with typed errors; ABI 5 (dist-v5, 322 exports / caps 0x7ffffffe) is intact.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as loaderNs from '../../src/air-kernel-core/core-loader.mjs';
import * as bootstrapNs from '../../src/air-kernel-core/core-bootstrap.mjs';
import * as routerNs from '../../src/air-kernel-core/capability-router.mjs';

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
  loadCoreWasmAsync,
  resolveCoreAbiProfile,
  resolveCoreAbiProfiles,
  validateCoreCapabilities,
  validateCoreExports,
  validateCoreModule,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  CORE_BOOTSTRAP_ABI_PROFILES,
  CORE_BOOTSTRAP_ERROR,
  CORE_NAMESPACE_ABI_VERSION_V5,
  CoreBootstrapError,
  bootstrapCore,
  resolveBootstrapAbiProfile,
  validateBootstrapCore,
} from '../../src/air-kernel-core/core-bootstrap.mjs';
import {
  CORE_CAPABILITY_PROFILES,
  CORE_CAP_V5,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACES_V5,
  CAPABILITY_ROUTER_ERROR,
  CapabilityRouterError,
  createCapabilityRouter,
  canUseCore,
  resolveCapabilityProfile,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_HANDOFF_ERROR,
  loadCoreHandoff,
} from '../../src/air-kernel-core/handoff-segments.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const V5_BYTES = fs.readFileSync(DIST_V5);

const DELETED_LOADER_ALIASES = Object.freeze([
  'CORE_ABI_VERSION_V2',
  'CORE_ABI_VERSION_V3',
  'CORE_ABI_VERSION_V4',
  'CORE_CAPABILITY_BITS_V3',
  'CORE_CAPABILITY_BITS_V4',
  'CORE_LAYOUT_EXPORTS_V3',
  'CORE_STYLE_EXPORTS_V3',
  'CORE_NAMESPACE_EXPORTS_V2',
  'CORE_NAMESPACE_EXPORTS_V3',
  'CORE_NAMESPACE_EXPORTS_V4',
  'CORE_RENDER_EXPORTS_V2',
  'CORE_RENDER_EXPORTS_V3',
]);

const DELETED_BOOTSTRAP_ALIASES = Object.freeze([
  'CORE_BOOTSTRAP_NAMESPACES_V2',
  'CORE_BOOTSTRAP_NAMESPACES_V3',
  'CORE_BOOTSTRAP_NAMESPACES_V4',
  'CORE_NAMESPACE_ABI_VERSION_V2',
  'CORE_NAMESPACE_ABI_VERSION_V3',
  'CORE_NAMESPACE_ABI_VERSION_V4',
  'CORE_NAMESPACE_ABI_EXPORT_V2',
  'CORE_NAMESPACE_ABI_EXPORT_V3',
  'CORE_NAMESPACE_ABI_EXPORT_V4',
  'CORE_NAMESPACE_SESSION_V2',
  'CORE_NAMESPACE_SESSION_V3',
  'CORE_NAMESPACE_SESSION_V4',
]);

const DELETED_ROUTER_ALIASES = Object.freeze([
  'CORE_CAP_V2',
  'CORE_CAP_V3',
  'CORE_CAP_V4',
  'CORE_KNOWN_MASK_V2',
  'CORE_KNOWN_MASK_V3',
  'CORE_KNOWN_MASK_V4',
  'CORE_NAMESPACE_CAP_V2',
  'CORE_NAMESPACE_CAP_V3',
  'CORE_NAMESPACE_CAP_V4',
  'CORE_NAMESPACES_V2',
  'CORE_NAMESPACES_V3',
  'CORE_NAMESPACES_V4',
  'CORE_NAMESPACE_PREFIX_V2',
  'CORE_NAMESPACE_PREFIX_V3',
  'CORE_NAMESPACE_PREFIX_V4',
]);

const ALL_DELETED_ALIASES = Object.freeze([
  ...DELETED_LOADER_ALIASES,
  ...DELETED_BOOTSTRAP_ALIASES,
  ...DELETED_ROUTER_ALIASES,
]);

test('M561: core-loader/core-bootstrap/capability-router export zero legacy V2/V3/V4 names', () => {
  for (const [label, ns, deleted] of [
    ['core-loader', loaderNs, DELETED_LOADER_ALIASES],
    ['core-bootstrap', bootstrapNs, DELETED_BOOTSTRAP_ALIASES],
    ['capability-router', routerNs, DELETED_ROUTER_ALIASES],
  ]) {
    const keys = Object.keys(ns);
    for (const name of deleted) {
      assert.equal(name in ns, false, `${label} must not export deleted alias ${name}`);
    }
    assert.deepEqual(
      keys.filter((key) => /(^|_)V[234]$/.test(key)),
      [],
      `${label} must have zero exports matching /(^|_)V[234]$/`,
    );
    assert.deepEqual(
      keys.filter((key) => /_V[234](_|$)/.test(key)),
      [],
      `${label} must have zero V2/V3/V4 profile exports`,
    );
  }

  assert.equal(Object.keys(loaderNs).some((k) => ALL_DELETED_ALIASES.includes(k)), false);
  assert.equal(Object.keys(bootstrapNs).some((k) => ALL_DELETED_ALIASES.includes(k)), false);
  assert.equal(Object.keys(routerNs).some((k) => ALL_DELETED_ALIASES.includes(k)), false);
});

test('M561: ABI 5 profile tables and *_V5 exports are unchanged', () => {
  assert.equal(CORE_ABI_VERSION, 5);
  assert.equal(CORE_ABI_VERSION_V5, 5);
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist-v5/audit_core.wasm');
  assert.equal(CORE_WASM_RELATIVE_PATH_V5, CORE_WASM_RELATIVE_PATH);
  assert.deepEqual(Object.keys(CORE_ABI_PROFILES), ['5']);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 321);
  assert.equal(CORE_FUNCTION_EXPORTS_V5.length, 321);
  assert.equal(CORE_REQUIRED_EXPORTS_V5.length, 322);
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(CORE_ABI_PROFILES[5].functionExportCount, 321);
  assert.equal(CORE_ABI_PROFILES[5].capabilityBits.KNOWN_MASK, 0x7ffffffe);

  assert.deepEqual(Object.keys(CORE_BOOTSTRAP_ABI_PROFILES), ['5']);
  assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[5].abiVersion, 5);
  assert.equal(CORE_NAMESPACE_ABI_VERSION_V5.layout, 2);
  assert.equal(CORE_NAMESPACE_ABI_VERSION_V5.render, 3);

  assert.deepEqual(Object.keys(CORE_CAPABILITY_PROFILES), ['5']);
  assert.equal(CORE_KNOWN_MASK_V5, 0x7ffffffe);
  assert.equal(CORE_CAPABILITY_PROFILES[5].knownMask, 0x7ffffffe);
  assert.equal(CORE_CAP_V5.LAYOUT, 2);
  assert.deepEqual([...CORE_NAMESPACES_V5].sort(), ['anim', 'arena', 'font', 'hit', 'layout', 'render', 'style', 'svg']);
});

test('M561: profile resolvers and loadCoreWasm reject literal ABI 1,2,3,4 with typed errors and accept 5', async () => {
  assert.equal(resolveCoreAbiProfile(5), CORE_ABI_PROFILES[5]);
  assert.equal(resolveCoreAbiProfile(undefined), CORE_ABI_PROFILES[5]);
  assert.equal(resolveBootstrapAbiProfile(5), CORE_BOOTSTRAP_ABI_PROFILES[5]);
  assert.equal(resolveCapabilityProfile(5), CORE_CAPABILITY_PROFILES[5]);

  const loaded = loadCoreWasm({ wasmBytes: V5_BYTES, abi: 5 });
  assert.equal(loaded.exports.air_core_abi_version(), 5);
  assert.equal(loaded.capabilities, 0x7ffffffe);

  const loadedAsync = await loadCoreWasmAsync({ wasmBytes: V5_BYTES, abi: 5 });
  assert.equal(loadedAsync.capabilities, 0x7ffffffe);

  for (const abi of [1, 2, 3, 4]) {
    for (const fn of [
      () => resolveCoreAbiProfile(abi),
      () => resolveCoreAbiProfiles(abi),
      () => resolveCoreAbiProfiles([abi]),
      () => resolveCoreAbiProfiles([5, abi]),
      () => loadCoreWasm({ wasmBytes: V5_BYTES, abi }),
      () => loadCoreWasm({ wasmBytes: V5_BYTES, abi: [abi] }),
      () => validateCoreCapabilities(0x7ffffffe, { abi }),
      () => validateCoreExports({}, { abi }),
      () => validateCoreModule({}, { abi }),
    ]) {
      assert.throws(
        fn,
        (err) => err instanceof CoreLoaderError
          && err.name === 'CoreLoaderError'
          && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
        `core-loader must reject abi=${abi} with CoreLoaderError(CORE_LOADER_INVALID_OPTIONS)`,
      );
    }

    await assert.rejects(
      () => loadCoreWasmAsync({ wasmBytes: V5_BYTES, abi }),
      (err) => err instanceof CoreLoaderError && err.code === CORE_LOADER_ERROR.INVALID_OPTIONS,
    );

    for (const fn of [
      () => resolveBootstrapAbiProfile(abi),
      () => bootstrapCore(loaded, { abi }),
      () => validateBootstrapCore(loaded, { abi }),
    ]) {
      assert.throws(
        fn,
        (err) => err instanceof CoreBootstrapError
          && err.code === CORE_BOOTSTRAP_ERROR.INVALID_OPTIONS,
        `core-bootstrap must reject abi=${abi} with CoreBootstrapError(CORE_BOOTSTRAP_INVALID_OPTIONS)`,
      );
    }

    for (const fn of [
      () => resolveCapabilityProfile(abi),
      () => validateCapabilities(0x7ffffffe, { abi }),
      () => canUseCore(0x7ffffffe, 'layout', { abi }),
      () => createCapabilityRouter({ capabilities: 0x7ffffffe, abi }),
    ]) {
      assert.throws(
        fn,
        (err) => err instanceof CapabilityRouterError
          && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
        `capability-router must reject abi=${abi} with CapabilityRouterError(CAPABILITY_ROUTER_INVALID_OPTIONS)`,
      );
    }

    assert.throws(
      () => loadCoreHandoff({ wasmBytes: V5_BYTES, abi }),
      (err) => err.name === 'CoreHandoffError' && err.code === CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
      `handoff-segments must reject abi=${abi}`,
    );

    assert.equal(CORE_ABI_PROFILES[abi], undefined);
    assert.equal(CORE_BOOTSTRAP_ABI_PROFILES[abi], undefined);
    assert.equal(CORE_CAPABILITY_PROFILES[abi], undefined);
  }

  // Retired capability masks (0x7e / 0xffe / 0x1ffe / 0x7ffe) are subsets of the
  // ABI 5 known mask 0x7ffffffe, so mask-only validation is ABI 5 surface, while
  // pairing them with a retired ABI selector fails closed above.
  for (const legacyMask of [0x7e, 0xffe, 0x1ffe, 0x7ffe]) {
    assert.equal(validateCapabilities(legacyMask), legacyMask);
    assert.equal(validateCoreCapabilities(legacyMask), legacyMask);
  }
});

test('M561/M142: dist-v5 loads and exposes ABI 5, caps 0x7ffffffe, 322 exports, and bootstraps cleanly', () => {
  const loaded = loadCoreWasm({ wasmBytes: V5_BYTES });
  assert.equal(loaded.exports.air_core_abi_version(), 5);
  assert.equal(loaded.exports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(loaded.capabilities, 0x7ffffffe);
  assert.equal(Object.keys(loaded.exports).length, 322);
  assert.equal(loaded.memory, loaded.exports.memory);
  assert.ok(loaded.memory.buffer.byteLength > 0);

  for (const name of CORE_REQUIRED_EXPORTS_V5) {
    if (name === 'memory') assert.ok(loaded.exports.memory);
    else assert.equal(typeof loaded.exports[name], 'function', `missing callable export ${name}`);
  }
  assert.deepEqual(CORE_NAMESPACE_EXPORTS_V5.layout.length, 54);

  const validated = validateBootstrapCore(loaded, { abi: 5 });
  assert.equal(validated.capabilities, 0x7ffffffe);
  const boot = bootstrapCore(loaded, { abi: 5 });
  assert.equal(boot.abiVersion, 5);
  assert.equal(boot.capabilities, 0x7ffffffe);
  assert.deepEqual(Object.keys(boot.namespaces).sort(), ['anim', 'arena', 'font', 'hit', 'layout', 'render', 'style', 'svg']);
});
