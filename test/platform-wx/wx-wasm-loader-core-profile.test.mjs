// M106/M223/M232: wx wasm loader unified audit-core ABI v2 profile tests (L1-static-host-shim).
// Covers the unified core contract: 152 required namespace exports + 2 optional
// additive render exports (air_render_text_shadow_count/_ptr from the M231/M234
// contract) + 2 core ABI exports + memory + 2 internal globals = 159 allowed
// names, required set of 155 (no optional additive exports, no internal
// globals), strict fail-closed rejection of missing / extra / malformed
// exports, copy-on-write safety for caller-supplied expectedExports, and that
// the retired legacy layout/font profiles and standalone kernel basenames are
// rejected fail-closed (single unified core only).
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
  AUDIT_CORE_OPTIONAL_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  LEGACY_STANDALONE_KERNEL_WASM_BASENAMES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_PACKAGE_PATHS,
  WX_WASM_CORE_PROFILE,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  coreWasmBrPath,
  instantiateWxWasm,
  isLegacyStandaloneKernelWasmPath,
  loadWxCoreWasm,
  validateWasmExports,
  verifyCoreWasmAbi,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import * as indexExports from '../../src/platform/wx/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const WASM_DISTS = Object.freeze({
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

const isLoaderError = (code) => (e) => e instanceof WxWasmLoaderError
  && e.code === code && e.errCode === code;

test('audit-core profile: 152 namespace + 2 optional + 2 core ABI + memory + 2 globals = 159 allowed (155 required)', () => {
  assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.length, 152);
  assert.equal(AUDIT_CORE_OPTIONAL_EXPORTS.length, 2);
  assert.deepEqual([...AUDIT_CORE_OPTIONAL_EXPORTS], ['air_render_text_shadow_count', 'air_render_text_shadow_ptr']);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 155);
  assert.equal(AUDIT_CORE_EXPORTS.length, 159);
  assert.equal(new Set(AUDIT_CORE_NAMESPACE_EXPORTS).size, 152);
  assert.equal(new Set(AUDIT_CORE_REQUIRED_EXPORTS).size, 155);
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 159);
  for (const name of AUDIT_CORE_OPTIONAL_EXPORTS) {
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), 'allowed list includes optional additive export ' + name);
    assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), false, 'optional additive export is not required: ' + name);
  }

  const groups = {
    'air_layout_': 40,
    'air_style_': 15,
    'air_render_': 50,
    'fs_': 15,
    'air_hit_': 11,
    'air_svg_': 9,
    'air_anim_': 12,
  };
  for (const [prefix, count] of Object.entries(groups)) {
    const names = AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix));
    assert.equal(names.length, count, `${prefix}* count`);
  }
  assert.equal(
    Object.keys(groups).reduce((sum, prefix) => sum + AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, 0),
    152,
    'namespace list contains only air_layout_*/air_style_*/air_render_*/fs_*/air_hit_*/air_svg_*/air_anim_*',
  );

  for (const name of ['air_core_abi_version', 'air_core_capabilities', 'memory']) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `required includes ${name}`);
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `full includes ${name}`);
  }
  assert.ok(AUDIT_CORE_EXPORTS.includes('__data_end'));
  assert.ok(AUDIT_CORE_EXPORTS.includes('__heap_base'));
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__data_end'), false, 'internal globals are optional in required list');
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__heap_base'), false, 'internal globals are optional in required list');

  for (const name of AUDIT_CORE_NAMESPACE_EXPORTS) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name));
    assert.ok(AUDIT_CORE_EXPORTS.includes(name));
  }
  assert.equal(AUDIT_CORE_EXPORTS.length - AUDIT_CORE_REQUIRED_EXPORTS.length, 4, '2 optional additive render exports + __data_end/__heap_base are allowed but not required');

  const profile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(profile, 'audit-core profile registered');
  assert.equal(profile.profile, 'audit-core');
  assert.equal(profile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(profile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(profile.expectedExportCount, 159);
  assert.equal(profile.rejectUnexpectedExports, true);
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_NAMESPACE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_REQUIRED_EXPORTS), true);

  assert.equal(indexExports.AUDIT_CORE_NAMESPACE_EXPORTS, AUDIT_CORE_NAMESPACE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS, 'WX_WASM_UNEXPECTED_EXPORTS');
});

test('audit-core namespace list matches the committed ABI v2 core dist exports (no duplicates)', () => {
  const v2Exports = distExports(WASM_DISTS.coreV2);
  const committedCount = v2Exports.length;
  assert.ok(committedCount === 157 || committedCount === 159, `committed dist-v2 core must carry 157 (base) or 159 (M234 additive) exports, got ${committedCount}`);
  assert.equal(new Set(v2Exports).size, committedCount, 'no duplicate export names in dist-v2');
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) {
    assert.ok(v2Exports.includes(name), `dist-v2 must carry required export ${name}`);
  }
  for (const name of v2Exports) {
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `dist-v2 export ${name} must be inside the pinned audit-core allowed surface`);
  }
  assert.ok(v2Exports.includes('__data_end') && v2Exports.includes('__heap_base'));
  const namespaceNames = v2Exports.filter((n) => AUDIT_CORE_NAMESPACE_EXPORTS.includes(n));
  assert.deepEqual([...namespaceNames].sort(), [...AUDIT_CORE_NAMESPACE_EXPORTS].sort());
  const groups = {
    'air_layout_': 40,
    'air_style_': 15,
    'air_render_': 50,
    'fs_': 15,
    'air_hit_': 11,
    'air_svg_': 9,
    'air_anim_': 12,
  };
  for (const [prefix, count] of Object.entries(groups)) {
    assert.equal(namespaceNames.filter((n) => n.startsWith(prefix)).length, count, `${prefix}* committed dist count`);
  }
  const union = namespaceNames;
  assert.equal(union.length, 152);
  assert.equal(new Set(union).size, 152, 'no duplicate function names across namespaces');
  assert.deepEqual([...union].sort(), [...AUDIT_CORE_NAMESPACE_EXPORTS].sort());
  // Optional additive render exports may or may not be linked yet.
  for (const name of AUDIT_CORE_OPTIONAL_EXPORTS) {
    if (v2Exports.includes(name)) assert.ok(AUDIT_CORE_EXPORTS.includes(name));
  }
  // Union functions never collide with the core ABI names.
  assert.equal(union.includes('air_core_abi_version'), false);
  assert.equal(union.includes('air_core_capabilities'), false);

  // M232 negative: the retired v1 core dist (112 exports, abi 1) fails the v2
  // audit-core profile closed (missing the additive v2 namespaces).
  assert.equal(distExports(WASM_DISTS.coreV1).length, 112);
  assert.throws(
    () => validateWasmExports(makeMockExports(distExports(WASM_DISTS.coreV1)), { profile: 'audit-core' }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
  );
});

test('audit-core profile accepts required-only (155) and full allowed (159) mock exports via all result shapes', async () => {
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
  assert.equal(res.expectedExports.length, 155);
  assert.equal(res.exportCount, 155);
  assert.equal(res.expectedExports.includes('__data_end'), false);
  assert.equal(res.expectedExports.includes('__heap_base'), false);

  const fullHost = { instantiate: () => ({ instance: { exports: makeMockExports(AUDIT_CORE_EXPORTS) } }) };
  const fullRes = await instantiateWxWasm('audit_core.wasm', { host: fullHost, profile: 'audit-core' });
  assert.equal(fullRes.exportCount, 159);
  assert.ok(fullRes.exportNames.includes('__data_end'));
  assert.ok(fullRes.exportNames.includes('__heap_base'));
  assert.equal(typeof fullRes.exports.air_core_abi_version, 'function');
  assert.equal(typeof fullRes.exports.air_core_capabilities, 'function');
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
  assert.equal(readCalls, 0, 'missing exports must not be masked by byte fallback');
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
    // Full 159 allowed set plus an unknown extra must also reject.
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

  // instantiateWxWasm: extra exports reject and never trigger byte fallback.
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('audit_core.wasm', {
      host: { instantiate: () => ({ instance: { exports: { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), extra_fn: () => 0 } } }) },
      profile: 'audit-core',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'),
  );
  assert.equal(readCalls, 0, 'unexpected exports must not be masked by byte fallback');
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

test('M223 legacy layout/font profiles and standalone kernel basenames are retired fail-closed', async () => {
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

  // Standalone layout/font shaper basenames (plain and .br twins) are retired.
  assert.deepEqual([...LEGACY_STANDALONE_KERNEL_WASM_BASENAMES].sort(), [
    'audit_font_shaper.wasm',
    'audit_font_shaper.wasm.br',
    'audit_layout_kernel.wasm',
    'audit_layout_kernel.wasm.br',
  ]);
  for (const legacyPath of [
    'audit_layout_kernel.wasm',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit_layout_kernel.wasm.br',
    'audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm.br',
  ]) {
    assert.equal(isLegacyStandaloneKernelWasmPath(legacyPath), true, `${legacyPath} is a retired standalone kernel`);
  }
  for (const corePath of ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br', 'audit_core.wasm']) {
    assert.equal(isLegacyStandaloneKernelWasmPath(corePath), false, `${corePath} is not a standalone kernel`);
  }
  assert.equal(isLegacyStandaloneKernelWasmPath(''), false);
  assert.equal(isLegacyStandaloneKernelWasmPath(null), false);

  // The core loader refuses a retired standalone kernel package path before
  // any instantiate attempt, with a typed error.
  let instantiateCalls = 0;
  const host = { instantiate() { instantiateCalls += 1; return Promise.resolve({ instance: { exports: someExports } }); } };
  await assert.rejects(
    () => loadWxCoreWasm({ packagePath: 'audit-wasm/audit_layout_kernel.wasm', host }),
    (e) => e instanceof WxWasmLoaderError
      && e.code === WX_WASM_ERROR_CODES.LEGACY_KERNEL_PATH
      && e.path === 'audit-wasm/audit_layout_kernel.wasm'
      && e.phase === 'core-load',
  );
  await assert.rejects(
    () => loadWxCoreWasm({ packagePath: 'audit-wasm/audit_font_shaper.wasm.br', host }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.LEGACY_KERNEL_PATH,
  );
  assert.equal(instantiateCalls, 0, 'retired kernel paths must not instantiate anything');

  // The committed standalone layout/font dist modules and the retired ABI v1
  // core dist are NOT valid v2 unified cores: the strict audit-core profile
  // rejects them fail-closed.
  for (const dist of [WASM_DISTS.layout, WASM_DISTS.font, WASM_DISTS.coreV1]) {
    assert.throws(
      () => validateWasmExports(makeMockExports(distExports(dist)), { profile: 'audit-core' }),
      (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.MISSING_EXPORTS,
    );
  }
});

function makeCoreMockExports(names = AUDIT_CORE_REQUIRED_EXPORTS, { abi = 2, caps = 0xffe } = {}) {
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

test('M186/M232 verifyCoreWasmAbi pins ABI version 2 and the known 0xffe capability mask fail-closed', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 2);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0xffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x11e);
  assert.equal(WX_WASM_CORE_PROFILE, 'audit-core');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');

  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports()), { abiVersion: 2, capabilities: 0xffe });
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports(AUDIT_CORE_EXPORTS, { caps: 0x11e })), { abiVersion: 2, capabilities: 0x11e });

  const rejected = [
    ['retired v1 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 1 })],
    ['zero version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 0 })],
    ['reserved bit 0', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xfff })],
    ['unknown high bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe })],
    ['missing layout bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe & ~0x2 })],
    ['missing style bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe & ~0x4 })],
    ['missing render-plan bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe & ~0x8 })],
    ['missing font bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe & ~0x10 })],
    ['missing hit-test bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xffe & ~0x100 })],
    ['legacy v1 mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7e })],
    ['zero mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x00 })],
    ['non-integer mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 1.5 })],
    ['string mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: '0xffe' })],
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
  assert.equal(res.coreAbiVersion, 2);
  assert.equal(res.capabilities, 0xffe);
  assert.equal(res.exportCount, AUDIT_CORE_EXPORTS.length);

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

  // expectedExports cannot widen the strict 159-allowed audit-core profile: the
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

test('M232 loadWxCoreWasm validates the committed ABI v2 audit_core.wasm and its .br twin bytes end-to-end', async () => {
  const corePath = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
  const coreBrPath = `${corePath}.br`;
  const plain = new Uint8Array(fs.readFileSync(corePath));
  const br = new Uint8Array(fs.readFileSync(coreBrPath));
  const decompressed = new Uint8Array(brotliDecompressSync(br));

  const fromPlain = await loadWxCoreWasm({ bytes: plain });
  assert.equal(fromPlain.profile, 'audit-core');
  const committedCount = distExports(WASM_DISTS.coreV2).length;
  assert.equal(fromPlain.exportCount, committedCount);
  assert.equal(fromPlain.coreAbiVersion, 2);
  assert.equal(fromPlain.capabilities, 0xffe);
  assert.equal(fromPlain.mode, 'bytes');

  const fromBrBytes = await loadWxCoreWasm({ bytes: decompressed });
  assert.equal(fromBrBytes.exportCount, committedCount);

  // Mock WXWebAssembly path host serving only the committed .br twin.
  const served = [];
  const host = {
    instantiate(p, imports) {
      served.push(p);
      if (p === 'audit-wasm/audit_core.wasm.br') return WebAssembly.instantiate(decompressed, imports || {});
      return Promise.reject(new Error(`missing ${p}`));
    },
  };
  const viaHost = await loadWxCoreWasm({ host });
  assert.deepEqual(served, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);
  assert.equal(viaHost.coreBrFallback, true);
  assert.equal(viaHost.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(viaHost.exportCount, committedCount);
  assert.ok(viaHost.exports.memory.buffer.byteLength > 0);
});
