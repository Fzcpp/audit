// M106/M223/M232/M256/M375: wx wasm loader unified audit-core dual-ABI profile tests (L1-static-host-shim).
// Covers the unified core contract under the M375/M380 R2 dual-ABI window:
// ABI v3 (173 namespace exports incl. the 7 air_arena_* handoff registry
// functions and the 3 content-info exports + 2 core ABI + memory = 176
// required / 178 allowed; caps known 0x1ffe, required 0x111e) and ABI v4
// (191 namespace exports incl. the 18 ABI v4 additive render exports + 2 core
// ABI + memory = 194 required / 196 allowed; caps known 0x7ffe, required
// 0x711e), selected by the core's air_core_abi_version() probe. Strict
// fail-closed rejection of missing / extra / malformed exports (a
// missing/partial content-info trio fails closed), copy-on-write safety for
// caller-supplied expectedExports, and that the retired legacy layout/font
// profiles are rejected fail-closed and only the canonical core package paths
// (audit-wasm/audit_core.wasm[.br]) are loadable (single unified core only, M329).
// Pure Node unit tests with mock export objects; no simulator/browser/wasm build.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V4_EXPORTS,
  AUDIT_CORE_V4_NAMESPACE_EXPORTS,
  AUDIT_CORE_V4_REQUIRED_EXPORTS,
  CANONICAL_CORE_WASM_PACKAGE_PATHS,
  WASM_CORE_ABI_PROFILES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_ABI_VERSION_V4,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_MASK_V4,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4,
  WX_WASM_CORE_PACKAGE_PATHS,
  WX_WASM_CORE_PROFILE,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  coreWasmBrPath,
  instantiateWxWasm,
  isCanonicalCoreWasmPackagePath,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import * as indexExports from '../../src/platform/wx/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const WASM_DISTS = Object.freeze({
  coreV4: path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm'),
  coreV3: path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm'),
  coreV2: path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm'),
  coreV1: path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'),
  layout: path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'),
  font: path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'),
});

function distExports(wasmPath) {
  const mod = new WebAssembly.Module(fs.readFileSync(wasmPath));
  return WebAssembly.Module.exports(mod).map((e) => e.name);
}

function makeMockExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

// M336 test helper: byte instantiate lives in tests (the production loader is
// path-only). Maps canonical package paths to committed wasm bytes and lets
// Node's WebAssembly do the byte compile behind an injected path host.
function createBytePathHost(entries) {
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

const isLoaderError = (code) => (e) => e instanceof WxWasmLoaderError
  && e.code === code && e.errCode === code;

test('audit-core profile: dual ABI v3 (173 namespace / 178 allowed / 176 required) + v4 (191 namespace / 196 allowed / 194 required)', () => {
  const CONTENT_INFO = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];

  // ABI v3 (default/compat profile for tools/wx-build/build-wx.mjs).
  assert.equal(WX_WASM_CORE_ABI_VERSION, 3);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x1ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x111e);
  assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.length, 173);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 176);
  assert.equal(AUDIT_CORE_EXPORTS.length, 178);
  assert.equal(new Set(AUDIT_CORE_NAMESPACE_EXPORTS).size, 173);
  assert.equal(new Set(AUDIT_CORE_REQUIRED_EXPORTS).size, 176);
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 178);

  // ABI v4 (M367/M375 aggregated profile, probe-selected).
  assert.equal(WX_WASM_CORE_ABI_VERSION_V4, 4);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V4, 0x7ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4, 0x711e);
  assert.equal(AUDIT_CORE_V4_NAMESPACE_EXPORTS.length, 191);
  assert.equal(AUDIT_CORE_V4_REQUIRED_EXPORTS.length, 194);
  assert.equal(AUDIT_CORE_V4_EXPORTS.length, 196);
  assert.equal(new Set(AUDIT_CORE_V4_NAMESPACE_EXPORTS).size, 191);
  assert.equal(new Set(AUDIT_CORE_V4_REQUIRED_EXPORTS).size, 194);
  assert.equal(new Set(AUDIT_CORE_V4_EXPORTS).size, 196);

  assert.deepEqual(
    AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith('air_style_content_')).sort(),
    [...CONTENT_INFO].sort(),
  );
  for (const name of ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']) {
    assert.ok(AUDIT_CORE_NAMESPACE_EXPORTS.includes(name), `M256: ${name} is now a required render namespace export`);
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `M256: ${name} is required`);
  }
  for (const name of CONTENT_INFO) {
    assert.ok(AUDIT_CORE_NAMESPACE_EXPORTS.includes(name), `M349: ${name} is a required v3 namespace export`);
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `M349: ${name} is required`);
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `M349: ${name} is in the v3 allowed surface`);
    assert.ok(AUDIT_CORE_V4_NAMESPACE_EXPORTS.includes(name), `M349: ${name} is a required v4 namespace export`);
    assert.ok(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(name), `M349: ${name} is required`);
    assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name), `M349: ${name} is in the v4 allowed surface`);
  }

  const groupsV3 = {
    'air_layout_': 44,
    'air_style_': 20,
    'air_render_': 55,
    'fs_': 15,
    'air_hit_': 11,
    'air_svg_': 9,
    'air_anim_': 12,
    'air_arena_': 7,
  };
  for (const [prefix, count] of Object.entries(groupsV3)) {
    assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, count, `v3 ${prefix}* count`);
  }
  assert.equal(
    Object.keys(groupsV3).reduce((sum, prefix) => sum + AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, 0),
    173,
    'v3 namespace list contains only air_layout_*/air_style_*/air_render_*/fs_*/air_hit_*/air_svg_*/air_anim_*/air_arena_*',
  );

  const groupsV4 = { ...groupsV3, 'air_render_': 73 };
  for (const [prefix, count] of Object.entries(groupsV4)) {
    assert.equal(AUDIT_CORE_V4_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, count, `v4 ${prefix}* count`);
  }
  assert.equal(
    Object.keys(groupsV4).reduce((sum, prefix) => sum + AUDIT_CORE_V4_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, 0),
    191,
    'v4 namespace list contains only air_layout_*/air_style_*/air_render_*/fs_*/air_hit_*/air_svg_*/air_anim_*/air_arena_*',
  );
  for (const name of [
    'air_render_set_blend',
    'air_render_group_count',
    'air_render_filter_state_ptr',
    'air_render_image_item_count',
    'air_render_set_resources',
  ]) {
    assert.ok(AUDIT_CORE_V4_NAMESPACE_EXPORTS.includes(name), `v4 namespace includes ${name}`);
    assert.ok(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(name), `v4 required includes ${name}`);
    assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.includes(name), false, `v3 namespace excludes ${name}`);
  }

  for (const name of ['air_core_abi_version', 'air_core_capabilities', 'memory']) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `v3 required includes ${name}`);
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `v3 full includes ${name}`);
    assert.ok(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(name), `v4 required includes ${name}`);
    assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name), `v4 full includes ${name}`);
  }
  assert.ok(AUDIT_CORE_EXPORTS.includes('__data_end'));
  assert.ok(AUDIT_CORE_EXPORTS.includes('__heap_base'));
  assert.ok(AUDIT_CORE_V4_EXPORTS.includes('__data_end'));
  assert.ok(AUDIT_CORE_V4_EXPORTS.includes('__heap_base'));
  for (const list of [AUDIT_CORE_REQUIRED_EXPORTS, AUDIT_CORE_V4_REQUIRED_EXPORTS]) {
    assert.equal(list.includes('__data_end'), false, 'internal globals are optional in required list');
    assert.equal(list.includes('__heap_base'), false, 'internal globals are optional in required list');
  }

  for (const name of AUDIT_CORE_NAMESPACE_EXPORTS) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name));
    assert.ok(AUDIT_CORE_EXPORTS.includes(name));
  }
  for (const name of AUDIT_CORE_V4_NAMESPACE_EXPORTS) {
    assert.ok(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(name));
    assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name));
  }
  assert.equal(AUDIT_CORE_EXPORTS.length - AUDIT_CORE_REQUIRED_EXPORTS.length, 2, 'only __data_end/__heap_base are allowed but not required (v3)');
  assert.equal(AUDIT_CORE_V4_EXPORTS.length - AUDIT_CORE_V4_REQUIRED_EXPORTS.length, 2, 'only __data_end/__heap_base are allowed but not required (v4)');

  const profile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(profile, 'audit-core profile registered');
  assert.equal(profile.profile, 'audit-core');
  assert.equal(profile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(profile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(Object.prototype.hasOwnProperty.call(profile, 'optionalExports'), false);
  assert.equal(profile.expectedExportCount, 178);
  assert.equal(profile.requiredExportCount, 176);
  assert.equal(profile.rejectUnexpectedExports, true);
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_NAMESPACE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_REQUIRED_EXPORTS), true);

  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES).sort(), ['3', '4']);
  const v4Profile = WASM_CORE_ABI_PROFILES[4];
  assert.equal(v4Profile.exportNames, AUDIT_CORE_V4_EXPORTS);
  assert.equal(v4Profile.requiredExports, AUDIT_CORE_V4_REQUIRED_EXPORTS);
  assert.equal(v4Profile.expectedExportCount, 196);
  assert.equal(v4Profile.requiredExportCount, 194);
  assert.equal(v4Profile.rejectUnexpectedExports, true);

  assert.equal(indexExports.AUDIT_CORE_NAMESPACE_EXPORTS, AUDIT_CORE_NAMESPACE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS, 'WX_WASM_UNEXPECTED_EXPORTS');
});

test('audit-core namespace list matches the committed ABI v3 and ABI v4 core dist exports (no duplicates)', () => {
  // ABI v3 committed dist-v3 (178 exports).
  const v3Exports = distExports(WASM_DISTS.coreV3);
  assert.equal(v3Exports.length, 178);
  assert.equal(v3Exports.length, AUDIT_CORE_EXPORTS.length, 'committed dist-v3 core must carry the full pinned v3 allowed surface');
  assert.equal(new Set(v3Exports).size, 178, 'no duplicate export names in dist-v3');
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) assert.ok(v3Exports.includes(name), `dist-v3 must carry required export ${name}`);
  for (const name of v3Exports) assert.ok(AUDIT_CORE_EXPORTS.includes(name), `dist-v3 export ${name} must be inside the pinned v3 allowed surface`);
  assert.ok(v3Exports.includes('__data_end') && v3Exports.includes('__heap_base'));
  const namespaceV3 = v3Exports.filter((n) => AUDIT_CORE_NAMESPACE_EXPORTS.includes(n));
  assert.deepEqual([...namespaceV3].sort(), [...AUDIT_CORE_NAMESPACE_EXPORTS].sort());
  assert.equal(namespaceV3.length, 173);
  assert.equal(new Set(namespaceV3).size, 173, 'no duplicate v3 function names across namespaces');
  assert.equal(namespaceV3.includes('air_core_abi_version'), false);
  assert.equal(namespaceV3.includes('air_core_capabilities'), false);

  // ABI v4 committed dist-v4 (196 exports).
  const v4Exports = distExports(WASM_DISTS.coreV4);
  assert.equal(v4Exports.length, 196);
  assert.equal(v4Exports.length, AUDIT_CORE_V4_EXPORTS.length, 'committed dist-v4 core must carry the full pinned v4 allowed surface');
  assert.equal(new Set(v4Exports).size, 196, 'no duplicate export names in dist-v4');
  for (const name of AUDIT_CORE_V4_REQUIRED_EXPORTS) assert.ok(v4Exports.includes(name), `dist-v4 must carry required export ${name}`);
  for (const name of v4Exports) assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name), `dist-v4 export ${name} must be inside the pinned v4 allowed surface`);
  assert.ok(v4Exports.includes('__data_end') && v4Exports.includes('__heap_base'));
  const namespaceV4 = v4Exports.filter((n) => AUDIT_CORE_V4_NAMESPACE_EXPORTS.includes(n));
  assert.deepEqual([...namespaceV4].sort(), [...AUDIT_CORE_V4_NAMESPACE_EXPORTS].sort());
  const groupsV4 = {
    'air_layout_': 44,
    'air_style_': 20,
    'air_render_': 73,
    'fs_': 15,
    'air_hit_': 11,
    'air_svg_': 9,
    'air_anim_': 12,
    'air_arena_': 7,
  };
  for (const [prefix, count] of Object.entries(groupsV4)) {
    assert.equal(namespaceV4.filter((n) => n.startsWith(prefix)).length, count, `${prefix}* committed dist-v4 count`);
  }
  assert.equal(namespaceV4.length, 191);
  assert.equal(new Set(namespaceV4).size, 191, 'no duplicate v4 function names across namespaces');
  assert.equal(namespaceV4.includes('air_core_abi_version'), false);
  assert.equal(namespaceV4.includes('air_core_capabilities'), false);

  // M232/M256/M375 negative: the retired v1 core dist (112 exports, abi 1)
  // and v2 core dist (159 exports, abi 2) fail the dual audit-core profile
  // closed (missing the additive v3/v4 namespaces).
  assert.equal(distExports(WASM_DISTS.coreV1).length, 112);
  assert.equal(distExports(WASM_DISTS.coreV2).length, 159);
  for (const retired of [WASM_DISTS.coreV1, WASM_DISTS.coreV2]) {
    assert.throws(
      () => validateWasmExports(makeMockExports(distExports(retired)), { profile: 'audit-core' }),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
    );
  }
});

test('audit-core profile accepts required-only and full allowed mock exports for both ABI v3 (176/178) and ABI v4 (194/196)', async () => {
  // ABI v3 (no probe / probe returns 3 -> v3 profile).
  const required = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(validateWasmExports(required, { profile: 'audit-core' }), required);
  assert.equal(validateWasmExports({ exports: required }, { profile: 'audit-core' }), required);
  assert.equal(validateWasmExports({ instance: { exports: required } }, { profile: 'audit-core' }), required);

  const full = makeMockExports(AUDIT_CORE_EXPORTS);
  assert.equal(validateWasmExports(full, { profile: 'audit-core' }), full);
  assert.equal(validateWasmExports(full, { profile: 'audit-core', expectedExports: AUDIT_CORE_EXPORTS }), full);

  const hostCalls = [];
  const host = {
    instantiate(p) {
      hostCalls.push(p);
      return { instance: { exports: makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS) } };
    },
  };
  const res = await instantiateWxWasm('./audit_core.wasm', { host, profile: 'audit-core' });
  assert.equal(hostCalls.length, 1);
  assert.equal(res.profile, 'audit-core');
  assert.equal(res.validatedExports, true);
  assert.equal(res.expectedExports.length, 176);
  assert.equal(res.exportCount, 176);
  assert.equal(res.expectedExports.includes('__data_end'), false);
  assert.equal(res.expectedExports.includes('__heap_base'), false);

  const fullHost = { instantiate: () => ({ instance: { exports: makeMockExports(AUDIT_CORE_EXPORTS) } }) };
  const fullRes = await instantiateWxWasm('audit_core.wasm', { host: fullHost, profile: 'audit-core' });
  assert.equal(fullRes.exportCount, 178);
  assert.ok(fullRes.exportNames.includes('__data_end'));
  assert.ok(fullRes.exportNames.includes('__heap_base'));
  assert.equal(typeof fullRes.exports.air_core_abi_version, 'function');
  assert.equal(typeof fullRes.exports.air_core_capabilities, 'function');

  // ABI v4 (probe returns 4 -> v4 profile).
  const v4Required = makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe });
  assert.equal(validateWasmExports(v4Required, { profile: 'audit-core' }), v4Required);
  assert.equal(validateWasmExports({ exports: v4Required }, { profile: 'audit-core' }), v4Required);
  assert.equal(validateWasmExports({ instance: { exports: v4Required } }, { profile: 'audit-core' }), v4Required);

  const v4Full = makeCoreMockExports(AUDIT_CORE_V4_EXPORTS, { abi: 4, caps: 0x7ffe });
  assert.equal(validateWasmExports(v4Full, { profile: 'audit-core' }), v4Full);
  assert.equal(validateWasmExports(v4Full, { profile: 'audit-core', expectedExports: AUDIT_CORE_V4_EXPORTS }), v4Full);

  const v4Host = { instantiate: () => ({ instance: { exports: makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe }) } }) };
  const v4Res = await instantiateWxWasm('audit_core.wasm', { host: v4Host, profile: 'audit-core' });
  assert.equal(v4Res.expectedExports.length, 194);
  assert.equal(v4Res.exportCount, 194);
  assert.equal(v4Res.expectedExports.includes('air_render_set_blend'), true);
  assert.equal(v4Res.expectedExports.includes('__data_end'), false);

  const v4FullHost = { instantiate: () => ({ instance: { exports: makeCoreMockExports(AUDIT_CORE_V4_EXPORTS, { abi: 4, caps: 0x7ffe }) } }) };
  const v4FullRes = await instantiateWxWasm('audit_core.wasm', { host: v4FullHost, profile: 'audit-core' });
  assert.equal(v4FullRes.exportCount, 196);
  assert.ok(v4FullRes.exportNames.includes('__data_end'));
  assert.ok(v4FullRes.exportNames.includes('__heap_base'));
});

test('audit-core profile fails closed on missing exports (namespace, core ABI, memory)', async () => {
  const cases = [
    ['air_layout_relayout', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_style_resolve', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_render_build', AUDIT_CORE_REQUIRED_EXPORTS],
    ['fs_parse_face', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_hit_test', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_svg_serialize', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_anim_sample', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_style_content_count', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_style_content_len', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_style_content_ptr', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_core_abi_version', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_core_capabilities', AUDIT_CORE_REQUIRED_EXPORTS],
    ['memory', AUDIT_CORE_REQUIRED_EXPORTS],
    ['air_layout_relayout', AUDIT_CORE_EXPORTS],
    ['__data_end', AUDIT_CORE_EXPORTS],
  ];
  for (const [missingName, names] of cases) {
    const exportsObj = makeMockExports(names);
    // Removing __data_end when expectedExportCount-full names are not required:
    // required list does not include internal globals, so explicitly require it
    // through expectedExports to exercise the missing path.
    const options = names === AUDIT_CORE_EXPORTS && missingName.startsWith('__')
      ? { profile: 'audit-core', expectedExports: [missingName] }
      : { profile: 'audit-core' };
    delete exportsObj[missingName];
    assert.throws(
      () => validateWasmExports(exportsObj, options),
      (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
        && Array.isArray(e.missing) && e.missing.includes(missingName) && e.phase === 'exports',
      `expected WX_WASM_MISSING_EXPORTS for ${missingName}`,
    );
  }

  let readCalls = 0;
  const incomplete = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  delete incomplete.air_layout_relayout;
  const host = { instantiate: () => ({ instance: { exports: incomplete } }) };
  await assert.rejects(
    instantiateWxWasm('audit_core.wasm', {
      host,
      profile: 'audit-core',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    isLoaderError('WX_WASM_MISSING_EXPORTS'),
  );
  assert.equal(readCalls, 0, 'missing exports fail closed (retired readBytes option is never consulted)');
});

test('audit-core profile rejects unexpected extra exports fail-closed', async () => {
  for (const extraName of ['extra_fn', 'air_layout_bogus', 'air_core_extra', 'fs_bogus']) {
    const withExtra = { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), [extraName]: () => 0 };
    assert.throws(
      () => validateWasmExports(withExtra, { profile: 'audit-core' }),
      (e) => isLoaderError('WX_WASM_UNEXPECTED_EXPORTS')(e)
        && Array.isArray(e.unexpected) && e.unexpected.length === 1
        && e.unexpected[0] === extraName && e.phase === 'exports',
      `expected unexpected-export rejection for ${extraName}`,
    );
    // Full 196 allowed set plus an unknown extra must also reject.
    const fullWithExtra = { ...makeMockExports(AUDIT_CORE_EXPORTS), [extraName]: () => 0 };
    assert.throws(
      () => validateWasmExports(fullWithExtra, { profile: 'audit-core' }),
      isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'),
    );
  }

  const multipleExtras = {
    ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS),
    bogus_a: 1,
    bogus_b: () => 0,
  };
  assert.throws(
    () => validateWasmExports(multipleExtras, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_UNEXPECTED_EXPORTS')(e)
      && e.unexpected.length === 2
      && e.unexpected.includes('bogus_a') && e.unexpected.includes('bogus_b'),
  );

  // instantiateWxWasm: extra exports reject fail-closed (retired byte-source options stay inert).
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('audit_core.wasm', {
      host: { instantiate: () => ({ instance: { exports: { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), extra_fn: () => 0 } } }) },
      profile: 'audit-core',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'),
  );
  assert.equal(readCalls, 0, 'unexpected exports fail closed (retired readBytes option is never consulted)');
});

test('audit-core profile rejects malformed exports objects and wrong export types', async () => {
  const required = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  for (const bad of [null, undefined, 'exports', 42, []]) {
    assert.throws(
      () => validateWasmExports(bad, { profile: 'audit-core' }),
      isLoaderError('WX_WASM_EXPORTS_INVALID'),
      `malformed candidate ${JSON.stringify(bad)} must fail closed`,
    );
  }
  for (const emptyLike of [{}, { instance: {} }, { instance: { exports: [] } }, { exports: [] }, { instance: null }]) {
    assert.throws(
      () => validateWasmExports(emptyLike, { profile: 'audit-core' }),
      isLoaderError('WX_WASM_MISSING_EXPORTS'),
      `empty exports shape ${JSON.stringify(emptyLike)} must fail closed as missing`,
    );
  }

  const badCases = [
    ['air_core_abi_version', 1],
    ['air_core_capabilities', 'bits'],
    ['air_layout_relayout', {}],
    ['air_style_resolve', null],
    ['air_render_build', 123],
    ['fs_parse_face', true],
    ['air_hit_test', 0],
    ['air_anim_sample', 'fn'],
    ['memory', null],
    ['memory', {}],
    ['memory', { buffer: {} }],
    ['memory', { buffer: { byteLength: '64' } }],
  ];
  for (const [name, value] of badCases) {
    const exportsObj = { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), [name]: value };
    assert.throws(
      () => validateWasmExports(exportsObj, { profile: 'audit-core' }),
      (e) => isLoaderError('WX_WASM_EXPORTS_INVALID')(e)
        && Array.isArray(e.invalid) && e.invalid.some((item) => item.name === name),
      `wrong type for ${name} (${JSON.stringify(value)}) must reject`,
    );
  }

  // Internal globals are existence-only (like existing profiles).
  for (const value of [0, 123, 'str', null, false]) {
    const exportsObj = { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), __data_end: value, __heap_base: value };
    assert.equal(validateWasmExports(exportsObj, { profile: 'audit-core' }), exportsObj);
  }

  // Enumeration failure (hostile Proxy) surfaces as EXPORTS_INVALID.
  const hostile = new Proxy(makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), {
    ownKeys() { throw new Error('ownKeys denied'); },
  });
  assert.throws(
    () => validateWasmExports(hostile, { profile: 'audit-core' }),
    isLoaderError('WX_WASM_EXPORTS_INVALID'),
  );

  await assert.rejects(
    instantiateWxWasm('audit_core.wasm', {
      host: { instantiate: () => ({ instance: { exports: { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), fs_parse_face: 7 } } }) },
      profile: 'audit-core',
    }),
    isLoaderError('WX_WASM_EXPORTS_INVALID'),
  );
});

test('audit-core caller expectedExports merge extends allowed set copy-on-write without poisoning shared sets', () => {
  const withExtra = { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), custom_export: () => 0 };

  // Declaring the extra export via expectedExports allows it.
  assert.equal(
    validateWasmExports(withExtra, { profile: 'audit-core', expectedExports: ['custom_export'] }),
    withExtra,
  );
  // Undeclared again: the passing merge must not poison the shared allowed set.
  assert.throws(
    () => validateWasmExports(withExtra, { profile: 'audit-core' }),
    isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'),
  );
  // Missing caller-required extra still fails closed, repeatedly.
  const opts = { profile: 'audit-core', expectedExports: ['never_present'] };
  const required = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  assert.throws(() => validateWasmExports(required, opts), (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('never_present'));
  assert.throws(() => validateWasmExports(required, opts), (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('never_present'));
  // Profile-only validation still passes after the failing merges.
  assert.equal(validateWasmExports(required, { profile: 'audit-core' }), required);
  // Extra name already in the required list is de-duped, still no poisoning.
  assert.equal(validateWasmExports(required, { profile: 'audit-core', expectedExports: ['memory', 'air_core_abi_version'] }), required);
  assert.throws(() => validateWasmExports(withExtra, { profile: 'audit-core' }), isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'));
});

test('M223/M329 legacy layout/font profiles are retired and only canonical core package paths are loadable', async () => {
  // Only the unified core profile exists; both legacy profile names are gone.
  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core']);
  assert.equal(WASM_EXPORT_PROFILES['audit-layout-kernel'], undefined);
  assert.equal(WASM_EXPORT_PROFILES['audit-font-shaper'], undefined);

  const someExports = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  for (const legacyProfile of ['audit-layout-kernel', 'audit-font-shaper']) {
    assert.throws(
      () => validateWasmExports(someExports, { profile: legacyProfile }),
      isLoaderError('WX_WASM_INVALID_OPTIONS'),
      `retired profile ${legacyProfile} must be rejected fail-closed`,
    );
  }
  assert.throws(
    () => validateWasmExports(someExports, { profile: 'no-such-profile' }),
    isLoaderError('WX_WASM_INVALID_OPTIONS'),
  );

  // M329 canonical package-path rule: only the unified core pair inside the
  // canonical audit-wasm/ subpackage is loadable; every other wasm path
  // (retired standalone basenames, custom dirs, case variants) is rejected
  // before any instantiate attempt.
  assert.equal(WX_WASM_ERROR_CODES.LEGACY_KERNEL_PATH, undefined, 'legacy path error code retired');
  assert.equal(WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH, 'WX_WASM_NON_CANONICAL_CORE_PATH');
  assert.deepEqual([...CANONICAL_CORE_WASM_PACKAGE_PATHS].sort(), [
    'audit-wasm/audit_core.wasm',
    'audit-wasm/audit_core.wasm.br',
  ]);
  for (const corePath of CANONICAL_CORE_WASM_PACKAGE_PATHS) {
    assert.equal(isCanonicalCoreWasmPackagePath(corePath), true, `${corePath} is canonical`);
  }
  const nonCanonicalPaths = [
    'audit_layout_kernel.wasm',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit_layout_kernel.wasm.br',
    'audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm.br',
    'audit_core.wasm',
    'nested/audit_core.wasm',
    'audit-wasm/other.wasm',
    'audit-wasm/audit_core.WASM',
    'other/audit_core.wasm.br',
    '',
    null,
    undefined,
  ];
  for (const nonCanonical of nonCanonicalPaths) {
    assert.equal(isCanonicalCoreWasmPackagePath(nonCanonical), false, `${JSON.stringify(nonCanonical)} is not canonical`);
  }

  // The core loader refuses a non-canonical package path before any
  // instantiate attempt, with a typed error.
  let instantiateCalls = 0;
  const host = { instantiate() { instantiateCalls += 1; return Promise.resolve({ instance: { exports: someExports } }); } };
  for (const badPath of [
    'audit_layout_kernel.wasm',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit_layout_kernel.wasm.br',
    'audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm.br',
    'nested/audit_core.wasm',
    'audit_core.wasm',
    'audit-wasm/other.wasm',
  ]) {
    await assert.rejects(
      () => loadWxCoreWasm({ packagePath: badPath, host }),
      (e) => e instanceof WxWasmLoaderError
        && e.code === WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH
        && e.errCode === WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH
        && e.path === badPath
        && e.phase === 'core-load',
      `non-canonical packagePath ${badPath} must fail closed`,
    );
  }
  // Explicit brPackagePath is held to the same canonical rule.
  await assert.rejects(
    () => loadWxCoreWasm({ brPackagePath: 'nested/audit_core.wasm.br', host }),
    (e) => e instanceof WxWasmLoaderError
      && e.code === WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH
      && e.path === 'nested/audit_core.wasm.br',
  );
  assert.equal(instantiateCalls, 0, 'non-canonical paths must not instantiate anything');

  // Explicit packagePath inside the canonical dir is accepted after "./"
  // normalization; the canonical .wasm.br twin input is accepted too.
  const explicitCalls = [];
  const explicit = await loadWxCoreWasm({
    packagePath: './audit-wasm/audit_core.wasm',
    host: { instantiate(p) { explicitCalls.push(p); return Promise.resolve({ instance: { exports: makeCoreMockExports() } }); } },
  });
  assert.equal(explicit.corePath, 'audit-wasm/audit_core.wasm');
  assert.deepEqual(explicitCalls, ['audit-wasm/audit_core.wasm']);
  const brCalls = [];
  const brExplicit = await loadWxCoreWasm({
    packagePath: './audit-wasm/audit_core.wasm.br',
    host: { instantiate(p) { brCalls.push(p); return Promise.resolve({ instance: { exports: makeCoreMockExports() } }); } },
  });
  assert.equal(brExplicit.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(brExplicit.coreBrFallback, false);
  assert.deepEqual(brCalls, ['audit-wasm/audit_core.wasm.br']);

  // The committed standalone layout/font dist modules and the retired ABI
  // v1/v2 core dists are NOT valid unified cores: the strict audit-core
  // profile rejects them fail-closed (ABI v3 dist-v3 is accepted by the
  // dual-ABI probe).
  for (const dist of [WASM_DISTS.layout, WASM_DISTS.font, WASM_DISTS.coreV1, WASM_DISTS.coreV2]) {
    assert.throws(
      () => validateWasmExports(makeMockExports(distExports(dist)), { profile: 'audit-core' }),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
    );
  }
});

function makeCoreMockExports(names = AUDIT_CORE_REQUIRED_EXPORTS, { abi = 3, caps = 0x1ffe } = {}) {
  const out = makeMockExports(names);
  out.air_core_abi_version = () => abi;
  out.air_core_capabilities = () => caps;
  return out;
}

test('M186 coreWasmBrPath derives the canonical .wasm.br twin and rejects non-strings', () => {
  assert.equal(coreWasmBrPath('audit-wasm/audit_core.wasm'), 'audit-wasm/audit_core.wasm.br');
  assert.equal(coreWasmBrPath('audit-wasm/audit_core.wasm.br'), 'audit-wasm/audit_core.wasm.br');
  for (const bad of ['', null, undefined, 42]) {
    assert.throws(
      () => coreWasmBrPath(bad),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INVALID_PATH,
    );
  }
});

test('M186/M232/M256/M375 verifyCoreWasmAbi accepts ABI v3 (0x1ffe/0x111e) and ABI v4 (0x7ffe/0x711e) and fails closed on everything else', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 3);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x1ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x111e);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V4, 4);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V4, 0x7ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4, 0x711e);
  assert.equal(WX_WASM_CORE_PROFILE, 'audit-core');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');

  // ABI v3 (default mock) and ABI v4 both accepted with per-ABI masks.
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports()), { abiVersion: 3, capabilities: 0x1ffe });
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports(AUDIT_CORE_EXPORTS, { caps: 0x111e })), { abiVersion: 3, capabilities: 0x111e });
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe })), { abiVersion: 4, capabilities: 0x7ffe });
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports(AUDIT_CORE_V4_EXPORTS, { abi: 4, caps: 0x711e })), { abiVersion: 4, capabilities: 0x711e });

  const rejected = [
    ['retired v2 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 2 })],
    ['retired v1 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 1 })],
    ['zero version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 0 })],
    ['unknown v5 version', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 5, caps: 0x7ffe })],
    // ABI v3 masks.
    ['v3 reserved bit 0', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1fff })],
    ['v3 unknown high bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x3ffe })],
    ['v3 missing layout bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x2 })],
    ['v3 missing style bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x4 })],
    ['v3 missing render-plan bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x8 })],
    ['v3 missing font bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x10 })],
    ['v3 missing hit-test bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x100 })],
    ['v3 missing arena-handoff bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe & ~0x1000 })],
    ['legacy v2 mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe })],
    ['legacy v1 mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7e })],
    ['zero mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x00 })],
    // ABI v4 masks.
    ['v4 reserved bit 0', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7fff })],
    ['v4 unknown high bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0xfffe })],
    ['v4 missing layout bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x2 })],
    ['v4 missing style bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x4 })],
    ['v4 missing render-plan bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x8 })],
    ['v4 missing font bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x10 })],
    ['v4 missing hit-test bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x100 })],
    ['v4 missing arena-handoff bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x1000 })],
    ['v4 missing render-filters-groups bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x2000 })],
    ['v4 missing render-resources bit', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe & ~0x4000 })],
    ['v4 given legacy v3 mask', makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x1ffe })],
    ['non-integer mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 1.5 })],
    ['string mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: '0x1ffe' })],
  ];
  for (const [label, exportsObj] of rejected) {
    assert.throws(
      () => verifyCoreWasmAbi(exportsObj),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID && e.phase === 'core-abi',
      `expected CORE_ABI_INVALID for ${label}`,
    );
  }
  const throwing = makeCoreMockExports();
  throwing.air_core_abi_version = () => { throw new Error('abi boom'); };
  assert.throws(
    () => verifyCoreWasmAbi(throwing),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID && e.cause instanceof Error,
  );
  assert.throws(
    () => verifyCoreWasmAbi({}),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
  );
});

test('M186 loadWxCoreWasm loads plain, falls back to .wasm.br once, and fails closed when both are missing', async () => {
  const calls = [];
  const host = {
    instantiate(p) {
      calls.push(p);
      if (p === 'audit-wasm/audit_core.wasm') return Promise.resolve({ instance: { exports: makeCoreMockExports(AUDIT_CORE_EXPORTS) } });
      return Promise.reject(new Error(`unexpected ${p}`));
    },
  };
  const res = await loadWxCoreWasm({ host });
  assert.deepEqual(calls, ['audit-wasm/audit_core.wasm']);
  assert.equal(res.profile, 'audit-core');
  assert.equal(res.corePath, 'audit-wasm/audit_core.wasm');
  assert.equal(res.coreBrFallback, false);
  assert.deepEqual(res.attemptedPaths, ['audit-wasm/audit_core.wasm']);
  assert.equal(res.coreAbiVersion, 3);
  assert.equal(res.capabilities, 0x1ffe);
  assert.equal(res.exportCount, AUDIT_CORE_EXPORTS.length);
  // M375 dual-ABI: an ABI v4 mock core is also accepted by the probe.
  const v4Res = await loadWxCoreWasm({
    host: { instantiate: () => Promise.resolve({ instance: { exports: makeCoreMockExports(AUDIT_CORE_V4_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe }) } }) },
  });
  assert.equal(v4Res.coreAbiVersion, 4);
  assert.equal(v4Res.capabilities, 0x7ffe);
  assert.equal(v4Res.exportCount, 194);

  const brCalls = [];
  const brHost = {
    instantiate(p) {
      brCalls.push(p);
      if (p === 'audit-wasm/audit_core.wasm.br') return Promise.resolve({ instance: { exports: makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS) } });
      return Promise.reject(new Error('plain missing'));
    },
  };
  const brRes = await loadWxCoreWasm({ host: brHost });
  assert.deepEqual(brCalls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);
  assert.equal(brRes.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(brRes.coreBrFallback, true);
  assert.equal(brRes.profile, 'audit-core');

  // Explicit .wasm.br packagePath: no plain attempt.
  const brOnlyCalls = [];
  const brOnlyRes = await loadWxCoreWasm({
    packagePath: 'audit-wasm/audit_core.wasm.br',
    host: { instantiate(p) { brOnlyCalls.push(p); return Promise.resolve({ instance: { exports: makeCoreMockExports() } }); } },
  });
  assert.deepEqual(brOnlyCalls, ['audit-wasm/audit_core.wasm.br']);
  assert.equal(brOnlyRes.coreBrFallback, false);

  // Both missing: typed CORE_UNAVAILABLE listing both attempts.
  const failCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({ host: { instantiate(p) { failCalls.push(p); return Promise.reject(new Error('missing')); } } }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_UNAVAILABLE
      && e.path === 'audit-wasm/audit_core.wasm' && e.brPath === 'audit-wasm/audit_core.wasm.br'
      && Array.isArray(e.attempts) && e.attempts.length === 2 && e.attempts.every((a) => a.ok === false),
  );
  assert.deepEqual(failCalls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);

  // expectedExports cannot widen the strict 196-allowed audit-core profile: the
  // option is rejected fail-closed before any instantiate attempt.
  await assert.rejects(
    () => loadWxCoreWasm({ expectedExports: ['custom_export'], host: { instantiate() { throw new Error('must not instantiate'); } } }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INVALID_OPTIONS,
  );

  // ABI/export validation failures on the plain path are NEVER masked by the .br retry.
  const noRetryCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({
      host: {
        instantiate(p) {
          noRetryCalls.push(p);
          return Promise.resolve({ instance: { exports: makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 1 }) } });
        },
      },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
  );
  assert.deepEqual(noRetryCalls, ['audit-wasm/audit_core.wasm']);

  // Missing exports on plain path: MISSING_EXPORTS with no br attempt.
  const missingCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({
      host: {
        instantiate(p) {
          missingCalls.push(p);
          const exportsObj = makeCoreMockExports();
          delete exportsObj.fs_parse_face;
          return Promise.resolve({ instance: { exports: exportsObj } });
        },
      },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
  );
  assert.deepEqual(missingCalls, ['audit-wasm/audit_core.wasm']);

  // brFallback:false disables the .br retry.
  const disabledCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({
      brFallback: false,
      host: { instantiate(p) { disabledCalls.push(p); return Promise.reject(new Error('plain missing')); } },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INSTANTIATE_FAILED,
  );
  assert.deepEqual(disabledCalls, ['audit-wasm/audit_core.wasm']);
});

test('M232/M256/M336/M375 loadWxCoreWasm validates the committed ABI v3 and ABI v4 audit_core.wasm and .br twins through an injected path host (byte instantiate lives in the test helper)', async () => {
  for (const [distPath, expectedCount, expectedAbi, expectedCaps] of [
    [WASM_DISTS.coreV3, 178, 3, 0x1ffe],
    [WASM_DISTS.coreV4, 196, 4, 0x7ffe],
  ]) {
    const corePath = distPath;
    const coreBrPath = `${corePath}.br`;
    const plain = new Uint8Array(fs.readFileSync(corePath));
    const br = new Uint8Array(fs.readFileSync(coreBrPath));
    const decompressed = new Uint8Array(brotliDecompressSync(br));
    const committedCount = distExports(distPath).length;
    assert.equal(committedCount, expectedCount);

    const plainHost = createBytePathHost({ 'audit-wasm/audit_core.wasm': plain });
    const fromPlain = await loadWxCoreWasm({ host: plainHost.host });
    assert.deepEqual(plainHost.calls, ['audit-wasm/audit_core.wasm']);
    assert.equal(fromPlain.profile, 'audit-core');
    assert.equal(fromPlain.exportCount, committedCount);
    assert.equal(fromPlain.coreAbiVersion, expectedAbi);
    assert.equal(fromPlain.capabilities, expectedCaps);
    assert.equal(fromPlain.coreBrFallback, false);
    assert.equal(fromPlain.mode, undefined, 'retired loader byte mode field is gone');

    // Mock WXWebAssembly path host serving only the committed .br twin: plain
    // misses and the .br retry succeeds with the decompressed bytes.
    const brHost = createBytePathHost({ 'audit-wasm/audit_core.wasm.br': decompressed });
    const viaHost = await loadWxCoreWasm({ host: brHost.host });
    assert.deepEqual(brHost.calls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);
    assert.equal(viaHost.coreBrFallback, true);
    assert.equal(viaHost.corePath, 'audit-wasm/audit_core.wasm.br');
    assert.equal(viaHost.exportCount, committedCount);
    assert.equal(viaHost.coreAbiVersion, expectedAbi);
    assert.equal(viaHost.capabilities, expectedCaps);
    assert.ok(viaHost.exports.memory.buffer.byteLength > 0);
  }

  // M256/M375 negative: the retired ABI v2 dist-v2 and v1 dist bytes fail
  // closed (missing the additive v3/v4 namespaces).
  for (const retiredDist of [WASM_DISTS.coreV2, WASM_DISTS.coreV1]) {
    const retiredPlain = new Uint8Array(fs.readFileSync(retiredDist));
    const retiredHost = createBytePathHost({ 'audit-wasm/audit_core.wasm': retiredPlain });
    await assert.rejects(
      () => loadWxCoreWasm({ host: retiredHost.host, brFallback: false }),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
    );
    assert.deepEqual(retiredHost.calls, ['audit-wasm/audit_core.wasm']);
  }
});

test('M349/M375 audit-core content-info trio is required: absent/partial trio fails closed, full v3 178 and v4 196 pass', async () => {
  const CONTENT_INFO = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
  // Trio-less v3 base surface (required set + linker globals, no trio) now fails closed.
  const baseNames = [...AUDIT_CORE_REQUIRED_EXPORTS, '__data_end', '__heap_base']
    .filter((name) => !CONTENT_INFO.includes(name));
  assert.equal(baseNames.length, 175);
  const base = makeMockExports(baseNames);
  assert.throws(
    () => validateWasmExports(base, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
      && Array.isArray(e.missing)
      && e.missing.length === 3
      && CONTENT_INFO.every((name) => e.missing.includes(name))
      && e.phase === 'exports',
    'trio-less v3 base surface must fail closed',
  );

  // Full 178-export v3 surface passes.
  const full = makeMockExports(AUDIT_CORE_EXPORTS);
  assert.equal(validateWasmExports(full, { profile: 'audit-core' }), full);

  // Trio-less v4 base surface (191 namespace + 2 core ABI + memory + 2 globals - 3 = 191) fails closed.
  const v4BaseNames = [...AUDIT_CORE_V4_REQUIRED_EXPORTS, '__data_end', '__heap_base']
    .filter((name) => !CONTENT_INFO.includes(name));
  assert.equal(v4BaseNames.length, 193);
  const v4Base = makeCoreMockExports(v4BaseNames, { abi: 4, caps: 0x7ffe });
  assert.throws(
    () => validateWasmExports(v4Base, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
      && Array.isArray(e.missing)
      && e.missing.length === 3
      && CONTENT_INFO.every((name) => e.missing.includes(name))
      && e.phase === 'exports',
    'trio-less v4 base surface must fail closed',
  );

  // Full 196-export v4 surface passes.
  const v4Full = makeCoreMockExports(AUDIT_CORE_V4_EXPORTS, { abi: 4, caps: 0x7ffe });
  assert.equal(validateWasmExports(v4Full, { profile: 'audit-core' }), v4Full);

  // Partial trio (1 or 2 present) fails closed listing only the missing names.
  for (const keep of [1, 2]) {
    const partialNames = [...baseNames, ...CONTENT_INFO.slice(0, keep)];
    const partial = makeMockExports(partialNames);
    assert.throws(
      () => validateWasmExports(partial, { profile: 'audit-core' }),
      (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
        && Array.isArray(e.missing)
        && e.missing.length === 3 - keep
        && e.missing.every((name) => CONTENT_INFO.slice(keep).includes(name))
        && e.phase === 'exports',
      `partial content-info trio keep=${keep} must fail closed`,
    );
  }

  // Present content-info export with a non-function value fails closed as invalid.
  const wrongKind = { ...full, air_style_content_ptr: 0 };
  assert.throws(
    () => validateWasmExports(wrongKind, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_EXPORTS_INVALID')(e)
      && Array.isArray(e.invalid)
      && e.invalid.some((item) => item.name === 'air_style_content_ptr'),
  );

  // Partial trio through instantiateWxWasm fails closed (retired byte options stay inert).
  let readCalls = 0;
  const partialExports = makeMockExports([...baseNames, CONTENT_INFO[0]]);
  await assert.rejects(
    instantiateWxWasm('audit_core.wasm', {
      host: { instantiate: () => ({ instance: { exports: partialExports } }) },
      profile: 'audit-core',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    isLoaderError('WX_WASM_MISSING_EXPORTS'),
  );
  assert.equal(readCalls, 0, 'partial content-info trio fails closed (retired readBytes option is never consulted)');

  // The retired optional-group error code is gone.
  assert.equal(WX_WASM_ERROR_CODES.OPTIONAL_EXPORTS_PARTIAL, undefined);
});
