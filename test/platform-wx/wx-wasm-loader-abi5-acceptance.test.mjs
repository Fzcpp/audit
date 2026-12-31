// M418/M442/M456/M485/M518: wx wasm loader accepts only core ABI 5 (the
// committed dist-v5 artifact: 322 exports = 321 functions + memory, 0 linker
// globals, 322 required, caps known/required 0x7ffffffe)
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
  AUDIT_CORE_V5_ADDITIVE_EXPORTS,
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
const DIST_V5 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const V5_BYTES = new Uint8Array(fs.readFileSync(DIST_V5));

// M555: dist-v4 is deleted from the tree. The retired ABI 4 core is emulated
// in memory by dropping the 119 additive v5 slice exports from dist-v5
// (203 remaining exports = 200 v4 base functions + 2 core ABI + memory), so
// the ABI 5 strict profile reports the 119 missing functions.
function readLeb(bytes, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    const b = bytes[pos++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: value >>> 0, next: pos };
    shift += 7;
  }
}

function encodeLeb(value) {
  const out = [];
  let v = value >>> 0;
  for (;;) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
    if (v === 0) return out;
  }
}

function makeReducedCoreBytes() {
  const drop = new Set(AUDIT_CORE_V5_ADDITIVE_EXPORTS);
  const sections = [];
  let offset = 8;
  while (offset < V5_BYTES.length) {
    const id = V5_BYTES[offset++];
    const sizeInfo = readLeb(V5_BYTES, offset);
    offset = sizeInfo.next;
    let payload = V5_BYTES.slice(offset, offset + sizeInfo.value);
    offset += sizeInfo.value;
    if (id === 7) {
      const countInfo = readLeb(payload, 0);
      let p = countInfo.next;
      const kept = [];
      for (let i = 0; i < countInfo.value; i += 1) {
        const start = p;
        const lenInfo = readLeb(payload, p);
        p = lenInfo.next + lenInfo.value;
        const name = Buffer.from(payload.buffer, payload.byteOffset + lenInfo.next, lenInfo.value).toString('utf8');
        const kind = payload[p++];
        p = readLeb(payload, p).next;
        if (!drop.has(name)) kept.push(payload.slice(start, p));
      }
      payload = Buffer.concat([Buffer.from(encodeLeb(kept.length)), ...kept]);
    }
    sections.push(Buffer.concat([Buffer.from([id, ...encodeLeb(payload.length)]), payload]));
  }
  return new Uint8Array(Buffer.concat([Buffer.from(V5_BYTES.slice(0, 8)), ...sections]));
}

const V4_BYTES = makeReducedCoreBytes();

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

test('M418/M442/M485/M518/M531/M545 wx loader ABI 5 profile tables (322 exports / 322 required / caps 0x7ffffffe)', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 5);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V5, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.deepEqual([...WX_WASM_CORE_SUPPORTED_ABI_VERSIONS], [5]);

  assert.equal(AUDIT_CORE_V5_NAMESPACE_EXPORTS.length, 319);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS.length, 322);
  assert.equal(AUDIT_CORE_V5_EXPORTS.length, 322);
  assert.equal(new Set(AUDIT_CORE_V5_EXPORTS).size, 322);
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
  assert.equal(v5Profile.expectedExportCount, 322);
  assert.equal(v5Profile.requiredExportCount, 322);
  assert.equal(v5Profile.rejectUnexpectedExports, true);
  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES), ['5']);
  assert.equal(WASM_CORE_ABI_PROFILES[5], v5Profile);
  assert.equal(Object.keys(WASM_EXPORT_PROFILES).length, 1);
});

test('M418/M442/M485/M518 wx loader accepts the committed dist-v5 (abi 5 / caps 0x7ffffffe) and rejects dist-v4', async () => {
  const v5Bytes = new Uint8Array(fs.readFileSync(DIST_V5));
  const v5Entries = WebAssembly.Module.exports(new WebAssembly.Module(v5Bytes));
  assert.equal(v5Entries.length, 322, 'committed dist-v5 exports 322 names');
  assert.equal(v5Entries.filter((e) => e.kind === 'function').length, 321, 'committed dist-v5 exports 321 functions');
  assert.equal(v5Entries.filter((e) => e.kind === 'memory').length, 1, 'committed dist-v5 exports exactly one memory');
  assert.equal(v5Entries.filter((e) => e.kind === 'global').length, 0, 'committed dist-v5 exports 0 linker globals');
  const host5 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v5Bytes });
  const res5 = await loadWxCoreWasm({ host: host5.host, brFallback: false });
  assert.equal(res5.coreAbiVersion, 5);
  assert.equal(res5.capabilities, 0x7ffffffe);
  assert.equal(res5.exportCount, 322);
  assert.equal(res5.profile, 'audit-core');
  assert.equal(res5.expectedExports.length, 322);

  // The retired ABI 4 core fails closed on the strict ABI 5 export surface.
  const v4Bytes = V4_BYTES;
  const host4 = makeBytePathHost({ 'audit-wasm/audit_core.wasm': v4Bytes });
  await assert.rejects(
    () => loadWxCoreWasm({ host: host4.host, brFallback: false }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
  );

  // ABI 5 mock with the v4 surface fails closed on the missing 119 v5 exports.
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
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS && e.missing.length === 119,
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
