// M418/M442: wx wasm loader accepts core ABI 5 (candidate [4, 5]) selected by the
// core's own air_core_abi_version() probe, while the default staged artifact
// stays the committed ABI v4 dist-v4 pair. L1-static-host-shim (pure Node
// mock/byte-host tests; no simulator/browser).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V5_EXPORTS,
  AUDIT_CORE_V5_NAMESPACE_EXPORTS,
  AUDIT_CORE_V5_REQUIRED_EXPORTS,
  WASM_CORE_ABI_PROFILES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_ABI_VERSION_V5,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_MASK_V5,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5,
  WX_WASM_CORE_SUPPORTED_ABI_VERSIONS,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
} from '../../src/platform/wx/wx-wasm-loader.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_V4 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

function makeBytePathHost(entries) {
  const calls = [];
  return {
    calls,
    host: {
      instantiate(packagePath, imports) {
        calls.push(packagePath);
        if (!Object.prototype.hasOwnProperty.call(entries, packagePath) || entries[packagePath] === null) {
          return Promise.reject(new Error(`missing ${packagePath}`));
        }
        return WebAssembly.instantiate(entries[packagePath], imports || {});
      },
    },
  };
}

test('M418/M442 wx loader ABI 5 profile tables and candidate [4, 5]', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 4);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V5, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffe);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V5, 0x3fffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5, 0x3fffffe);
  assert.deepEqual([...WX_WASM_CORE_SUPPORTED_ABI_VERSIONS], [4, 5]);

  assert.equal(AUDIT_CORE_V5_NAMESPACE_EXPORTS.length, 237);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS.length, 240);
  assert.equal(AUDIT_CORE_V5_EXPORTS.length, 242);
  assert.equal(new Set(AUDIT_CORE_V5_EXPORTS).size, 242);
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) {
    assert.ok(AUDIT_CORE_V5_REQUIRED_EXPORTS.includes(name), `v5 required keeps v4 export ${name}`);
  }
  for (const name of [
    'air_layout_text_abi_version',
    'air_style_selector_parse',
    'air_render_set_context',
    'air_render_item_instance_range_count',
    'air_render_set_clip_refbox',
    'air_render_filter_matrix_count',
    'air_render_bg_geometry_count',
    'air_svg_query_run',
    'fs_atlas_plan',
  ]) {
    assert.ok(AUDIT_CORE_V5_NAMESPACE_EXPORTS.includes(name), `v5 namespace includes ${name}`);
  }

  const v5Profile = WASM_EXPORT_PROFILES['audit-core-v5'];
  assert.ok(v5Profile);
  assert.equal(v5Profile.abiVersion, 5);
  assert.equal(v5Profile.exportNames, AUDIT_CORE_V5_EXPORTS);
  assert.equal(v5Profile.requiredExports, AUDIT_CORE_V5_REQUIRED_EXPORTS);
  assert.equal(v5Profile.expectedExportCount, 242);
  assert.equal(v5Profile.requiredExportCount, 240);
  assert.equal(v5Profile.rejectUnexpectedExports, true);
  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES), ['4', '5']);
  assert.equal(WASM_CORE_ABI_PROFILES[4], WASM_EXPORT_PROFILES['audit-core']);
  assert.equal(WASM_CORE_ABI_PROFILES[5], v5Profile);
  // Default ABI v4 pin untouched.
  assert.equal(WASM_EXPORT_PROFILES['audit-core'].expectedExportCount, AUDIT_CORE_EXPORTS.length);
  assert.equal(AUDIT_CORE_EXPORTS.length, 196);
});

test('M418/M442 wx loader accepts the committed dist-v5 (abi 5 / caps 0x3fffffe) and still accepts dist-v4', async () => {
  const v5Bytes = new Uint8Array(fs.readFileSync(DIST_V5));
  const host5 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v5Bytes });
  const res5 = await loadWxCoreWasm({ host: host5.host, brFallback: false });
  assert.equal(res5.coreAbiVersion, 5);
  assert.equal(res5.capabilities, 0x3fffffe);
  assert.equal(res5.exportCount, 242);
  assert.equal(res5.profile, 'audit-core-v5');
  assert.equal(res5.expectedExports.length, 240);

  const v4Bytes = new Uint8Array(fs.readFileSync(DIST_V4));
  const host4 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v4Bytes });
  const res4 = await loadWxCoreWasm({ host: host4.host, brFallback: false });
  assert.equal(res4.coreAbiVersion, 4);
  assert.equal(res4.capabilities, 0x7ffe);
  assert.equal(res4.exportCount, 196);
  assert.equal(res4.profile, 'audit-core');

  // ABI 5 mock with the v4 surface fails closed on the missing 46 v5 exports.
  const mockV4Surface = {};
  for (const name of AUDIT_CORE_EXPORTS) {
    mockV4Surface[name] = name === 'memory' ? { buffer: new ArrayBuffer(64) } : (name.startsWith('__') ? 0 : () => 0);
  }
  mockV4Surface.air_core_abi_version = () => 5;
  mockV4Surface.air_core_capabilities = () => 0xfffffe;
  assert.throws(
    () => validateWasmExports(mockV4Surface, { profile: 'audit-core' }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS && e.missing.length === 46,
  );

  // ABI 5 probe with a v4 capability mask fails verifyCoreWasmAbi.
  assert.throws(
    () => verifyCoreWasmAbi({ air_core_abi_version: () => 5, air_core_capabilities: () => 0x7ffe }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
  );
  // Unknown ABI 6 fails closed on the probe.
  assert.throws(
    () => verifyCoreWasmAbi({ air_core_abi_version: () => 6, air_core_capabilities: () => 0xfffffe }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
  );
});
