// M418/M442/M456/M485/M518: wx wasm loader accepts only core ABI 5 (the
// committed dist-v5 artifact: 300 exports = 297 functions + memory +
// __data_end + __heap_base, 298 required, caps known/required 0x7ffffffe)
// selected by the core's own air_core_abi_version() probe. L1-static-host-shim
// (pure Node mock/byte-host tests; no simulator/browser).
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

test('M418/M442/M485/M518/M531/M545 wx loader ABI 5 profile tables (300 exports / 298 required / caps 0x7ffffffe)', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 5);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V5, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.deepEqual([...WX_WASM_CORE_SUPPORTED_ABI_VERSIONS], [5]);

  assert.equal(AUDIT_CORE_V5_NAMESPACE_EXPORTS.length, 295);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS.length, 298);
  assert.equal(AUDIT_CORE_V5_EXPORTS.length, 300);
  assert.equal(new Set(AUDIT_CORE_V5_EXPORTS).size, 300);
  assert.equal(AUDIT_CORE_V5_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  for (const name of [
    'air_layout_text_abi_version',
    'air_style_selector_parse',
    'air_style_value_parse_length',
    'air_style_inline_parse_css_text',
    'air_render_set_context',
    'air_render_item_instance_range_count',
    'air_render_set_clip_refbox',
    'air_render_filter_matrix_count',
    'air_render_bg_geometry_count',
    'air_render_filter_step_matrix_count',
    'air_render_bg_conic_count',
    'air_render_group_bounds_compute',
    'air_svg_query_run',
    'fs_atlas_plan',
  ]) {
    assert.ok(AUDIT_CORE_V5_NAMESPACE_EXPORTS.includes(name), `v5 namespace includes ${name}`);
  }

  const v5Profile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(v5Profile);
  assert.equal(v5Profile.abiVersion, 5);
  assert.equal(v5Profile.exportNames, AUDIT_CORE_V5_EXPORTS);
  assert.equal(v5Profile.requiredExports, AUDIT_CORE_V5_REQUIRED_EXPORTS);
  assert.equal(v5Profile.expectedExportCount, 300);
  assert.equal(v5Profile.requiredExportCount, 298);
  assert.equal(v5Profile.rejectUnexpectedExports, true);
  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES), ['5']);
  assert.equal(WASM_CORE_ABI_PROFILES[5], v5Profile);
  assert.equal(Object.keys(WASM_EXPORT_PROFILES).length, 1);
});

test('M418/M442/M485/M518 wx loader accepts the committed dist-v5 (abi 5 / caps 0x7ffffffe) and rejects dist-v4', async () => {
  const v5Bytes = new Uint8Array(fs.readFileSync(DIST_V5));
  const host5 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v5Bytes });
  const res5 = await loadWxCoreWasm({ host: host5.host, brFallback: false });
  assert.equal(res5.coreAbiVersion, 5);
  assert.equal(res5.capabilities, 0x7ffffffe);
  assert.equal(res5.exportCount, 300);
  assert.equal(res5.profile, 'audit-core');
  assert.equal(res5.expectedExports.length, 298);

  // The retired ABI 4 artifact fails closed on the strict ABI 5 export surface.
  const v4Bytes = new Uint8Array(fs.readFileSync(DIST_V4));
  const host4 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v4Bytes });
  await assert.rejects(
    () => loadWxCoreWasm({ host: host4.host, brFallback: false }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
  );

  // ABI 5 mock with the v4 surface fails closed on the missing 95 v5 exports.
  const mockV4Surface = {};
  const v4Module = new WebAssembly.Module(v4Bytes);
  for (const entry of WebAssembly.Module.exports(v4Module)) {
    mockV4Surface[entry.name] = entry.kind === 'memory'
      ? { buffer: new ArrayBuffer(64) }
      : (entry.kind === 'global' ? 0 : () => 0);
  }
  mockV4Surface.air_core_abi_version = () => 5;
  mockV4Surface.air_core_capabilities = () => 0xfffffe;
  assert.throws(
    () => validateWasmExports(mockV4Surface, { profile: 'audit-core' }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS && e.missing.length === 95,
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
