// wx wasm loader unified audit-core ABI 5 profile tests (L1-static-host-shim).
// Covers the single accepted unified core contract: ABI v5 only
// (319 namespace exports + 2 core ABI + memory = 322 required / 322 allowed,
// 0 linker globals; caps known and required 0x7ffffffe; air_core_abi_version()
// must return 5).
// Retired ABI v1-v4 probes fail closed. Covers strict fail-closed rejection of
// missing / extra / malformed exports (a missing/partial content-info trio fails
// closed), copy-on-write safety for caller-supplied expectedExports, and that
// only the canonical core package paths (audit-wasm/audit_core.wasm[.br]) are
// loadable. Pure Node unit tests; only crates/audit-core/dist-v5 is read from disk.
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
  AUDIT_CORE_V5_ADDITIVE_EXPORTS,
  AUDIT_CORE_V5_EXPORTS,
  AUDIT_CORE_V5_NAMESPACE_EXPORTS,
  AUDIT_CORE_V5_REQUIRED_EXPORTS,
  CANONICAL_CORE_WASM_PACKAGE_PATHS,
  WASM_CORE_ABI_PROFILES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_ABI_VERSION_V5,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_MASK_V5,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5,
  WX_WASM_CORE_PACKAGE_PATHS,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_SUPPORTED_ABI_VERSIONS,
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
const CORE_V5_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_V5_BR_PATH = `${CORE_V5_PATH}.br`;

const CONTENT_INFO = ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr'];
const GROUP_COUNTS = {
  'air_layout_': 54,
  'air_style_': 101,
  'air_render_': 101,
  'fs_': 18,
  'air_hit_': 11,
  'air_svg_': 15,
  'air_anim_': 12,
  'air_arena_': 7,
};

function makeMockExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

function makeCoreMockExports(names = AUDIT_CORE_REQUIRED_EXPORTS, { abi = 5, caps = 0x7ffffffe } = {}) {
  const out = makeMockExports(names);
  out.air_core_abi_version = () => abi;
  out.air_core_capabilities = () => caps;
  return out;
}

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

test('audit-core profile: ABI v5 only (319 namespace / 322 allowed / 322 required)', () => {
  assert.equal(WX_WASM_CORE_ABI_VERSION, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V5, 5);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V5, 0x7ffffffe);
  assert.deepEqual([...WX_WASM_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.length, 319);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 322);
  assert.equal(AUDIT_CORE_EXPORTS.length, 322);
  assert.equal(new Set(AUDIT_CORE_NAMESPACE_EXPORTS).size, 319);
  assert.equal(new Set(AUDIT_CORE_REQUIRED_EXPORTS).size, 322);
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 322);

  assert.equal(AUDIT_CORE_V5_NAMESPACE_EXPORTS, AUDIT_CORE_NAMESPACE_EXPORTS);
  assert.equal(AUDIT_CORE_V5_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(AUDIT_CORE_V5_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(AUDIT_CORE_V5_ADDITIVE_EXPORTS.length, 119);

  assert.deepEqual(
    AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith('air_style_content_')).sort(),
    [...CONTENT_INFO].sort(),
  );

  for (const [prefix, count] of Object.entries(GROUP_COUNTS)) {
    assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, count, `${prefix}* count`);
  }
  assert.equal(
    Object.keys(GROUP_COUNTS).reduce((sum, prefix) => sum + AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, 0),
    319,
    'namespace list contains only the eight kernel namespaces',
  );

  for (const name of ['air_core_abi_version', 'air_core_capabilities', 'memory']) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `required includes ${name}`);
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `full includes ${name}`);
  }
  assert.equal(AUDIT_CORE_EXPORTS.includes('__data_end'), false);
  assert.equal(AUDIT_CORE_EXPORTS.includes('__heap_base'), false);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__data_end'), false);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__heap_base'), false);

  for (const name of AUDIT_CORE_NAMESPACE_EXPORTS) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name));
    assert.ok(AUDIT_CORE_EXPORTS.includes(name));
  }
  assert.equal(AUDIT_CORE_EXPORTS.length - AUDIT_CORE_REQUIRED_EXPORTS.length, 0);

  const profile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(profile, 'audit-core profile registered');
  assert.equal(profile.profile, 'audit-core');
  assert.equal(profile.abiVersion, 5);
  assert.equal(profile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(profile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(Object.prototype.hasOwnProperty.call(profile, 'optionalExports'), false);
  assert.equal(profile.expectedExportCount, 322);
  assert.equal(profile.requiredExportCount, 322);
  assert.equal(profile.rejectUnexpectedExports, true);
  assert.equal(Object.isFrozen(profile), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_NAMESPACE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_EXPORTS), true);
  assert.equal(Object.isFrozen(AUDIT_CORE_REQUIRED_EXPORTS), true);

  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES), ['5']);
  assert.equal(WASM_CORE_ABI_PROFILES[5], profile);
  for (const retiredAbi of [1, 2, 3, 4]) assert.equal(WASM_CORE_ABI_PROFILES[retiredAbi], undefined);

  assert.equal(indexExports.AUDIT_CORE_NAMESPACE_EXPORTS, AUDIT_CORE_NAMESPACE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(indexExports.AUDIT_CORE_REQUIRED_EXPORTS, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(indexExports.WX_WASM_CORE_ABI_VERSION, 5);
  assert.equal(WX_WASM_ERROR_CODES.UNEXPECTED_EXPORTS, 'WX_WASM_UNEXPECTED_EXPORTS');
  for (const retired of ['AUDIT_CORE_V4_EXPORTS', 'AUDIT_CORE_V4_REQUIRED_EXPORTS', 'WX_WASM_CORE_ABI_VERSION_V4']) {
    assert.equal(Object.prototype.hasOwnProperty.call(indexExports, retired), false, `retired ${retired} is gone`);
  }
});

test('audit-core namespace list matches committed dist-v5 core exports', () => {
  const mod = new WebAssembly.Module(fs.readFileSync(CORE_V5_PATH));
  const entries = WebAssembly.Module.exports(mod);
  const v5Exports = entries.map((e) => e.name);
  assert.equal(v5Exports.length, 322);
  assert.equal(new Set(v5Exports).size, 322, 'no duplicate export names in dist-v5');
  assert.equal(entries.filter((e) => e.kind === 'function').length, 321, 'dist-v5 exports 321 functions');
  assert.equal(entries.filter((e) => e.kind === 'memory').length, 1, 'dist-v5 exports exactly one memory');
  assert.equal(entries.filter((e) => e.kind === 'global').length, 0, 'dist-v5 exports 0 linker globals (__data_end/__heap_base stripped)');
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'dist-v5 stays import-free');
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) assert.ok(v5Exports.includes(name), `dist-v5 must carry required export ${name}`);
  for (const name of v5Exports) assert.ok(AUDIT_CORE_EXPORTS.includes(name), `dist-v5 export ${name} must be inside the pinned v5 allowed surface`);
  const namespaceV5 = v5Exports.filter((n) => AUDIT_CORE_NAMESPACE_EXPORTS.includes(n));
  assert.deepEqual([...namespaceV5].sort(), [...AUDIT_CORE_NAMESPACE_EXPORTS].sort());
  assert.equal(namespaceV5.length, 319);
  assert.equal(v5Exports.filter((n) => n.startsWith('air_style_')).length, 101, 'dist-v5 style namespace is 101 exports');
  assert.equal(namespaceV5.includes('air_core_abi_version'), false);
  assert.equal(namespaceV5.includes('air_core_capabilities'), false);
});

test('audit-core profile accepts required-only and full allowed mock exports for ABI v5 (322/322)', async () => {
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
  assert.equal(res.expectedExports.length, 322);
  assert.equal(res.exportCount, 322);
  assert.equal(res.expectedExports.includes('__data_end'), false);

  const fullHost = { instantiate: () => ({ instance: { exports: makeMockExports(AUDIT_CORE_EXPORTS) } }) };
  const fullRes = await instantiateWxWasm('audit_core.wasm', { host: fullHost, profile: 'audit-core' });
  assert.equal(fullRes.exportCount, 322);
  assert.equal(fullRes.exportNames.includes('__data_end'), false);
  assert.equal(fullRes.exportNames.includes('__heap_base'), false);

  const v5Required = makeCoreMockExports(AUDIT_CORE_V5_REQUIRED_EXPORTS);
  assert.equal(validateWasmExports(v5Required, { profile: 'audit-core' }), v5Required);
  const v5Full = makeCoreMockExports(AUDIT_CORE_V5_EXPORTS);
  assert.equal(validateWasmExports(v5Full, { profile: 'audit-core' }), v5Full);
});

test('audit-core profile fails closed on missing exports (namespace, core ABI, memory)', async () => {
  const cases = [
    'air_layout_relayout',
    'air_style_resolve',
    'air_render_build',
    'fs_parse_face',
    'air_hit_test',
    'air_svg_serialize',
    'air_anim_sample',
    'air_style_content_count',
    'air_style_content_len',
    'air_style_content_ptr',
    'air_core_abi_version',
    'air_core_capabilities',
    'memory',
  ];
  for (const missingName of cases) {
    const exportsObj = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
    delete exportsObj[missingName];
    assert.throws(
      () => validateWasmExports(exportsObj, { profile: 'audit-core' }),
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
});

test('audit-core profile rejects malformed exports objects and wrong export types', async () => {
  const required = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  for (const bad of [null, undefined, 'exports', 42, []]) {
    assert.throws(
      () => validateWasmExports(bad, { profile: 'audit-core' }),
      isLoaderError('WX_WASM_EXPORTS_INVALID'),
    );
  }
  for (const emptyLike of [{}, { instance: {} }, { instance: { exports: [] } }, { exports: [] }, { instance: null }]) {
    assert.throws(
      () => validateWasmExports(emptyLike, { profile: 'audit-core' }),
      isLoaderError('WX_WASM_MISSING_EXPORTS'),
    );
  }

  const badCases = [
    ['air_core_abi_version', 1],
    ['air_core_capabilities', 'bits'],
    ['air_layout_relayout', {}],
    ['fs_parse_face', true],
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
      `wrong type for ${name} must reject`,
    );
  }

  for (const value of [0, 123, 'str', null, false]) {
    const exportsObj = { ...makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), __data_end: value, __heap_base: value };
    assert.throws(() => validateWasmExports(exportsObj, { profile: 'audit-core' }), (e) => e && e.code === 'WX_WASM_UNEXPECTED_EXPORTS');
  }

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
  assert.equal(
    validateWasmExports(withExtra, { profile: 'audit-core', expectedExports: ['custom_export'] }),
    withExtra,
  );
  assert.throws(
    () => validateWasmExports(withExtra, { profile: 'audit-core' }),
    isLoaderError('WX_WASM_UNEXPECTED_EXPORTS'),
  );
  const opts = { profile: 'audit-core', expectedExports: ['never_present'] };
  const required = makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS);
  assert.throws(() => validateWasmExports(required, opts), (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('never_present'));
  assert.throws(() => validateWasmExports(required, opts), (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('never_present'));
  assert.equal(validateWasmExports(required, { profile: 'audit-core' }), required);
});

test('legacy layout/font profiles are retired and only canonical core package paths are loadable', async () => {
  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core']);
  assert.equal(WASM_EXPORT_PROFILES['audit-layout-kernel'], undefined);
  assert.equal(WASM_EXPORT_PROFILES['audit-font-shaper'], undefined);

  const someExports = makeCoreMockExports();
  for (const legacyProfile of ['audit-layout-kernel', 'audit-font-shaper']) {
    assert.throws(
      () => validateWasmExports(someExports, { profile: legacyProfile }),
      isLoaderError('WX_WASM_INVALID_OPTIONS'),
    );
  }
  assert.throws(
    () => validateWasmExports(someExports, { profile: 'no-such-profile' }),
    isLoaderError('WX_WASM_INVALID_OPTIONS'),
  );

  assert.equal(WX_WASM_ERROR_CODES.LEGACY_KERNEL_PATH, undefined);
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
    'audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm',
    'audit_core.wasm',
    'nested/audit_core.wasm',
    'audit-wasm/other.wasm',
    'audit-wasm/audit_core.WASM',
    '',
    null,
    undefined,
  ];
  for (const nonCanonical of nonCanonicalPaths) {
    assert.equal(isCanonicalCoreWasmPackagePath(nonCanonical), false, `${JSON.stringify(nonCanonical)} is not canonical`);
  }

  let instantiateCalls = 0;
  const host = { instantiate() { instantiateCalls += 1; return Promise.resolve({ instance: { exports: someExports } }); } };
  for (const badPath of [
    'audit_layout_kernel.wasm',
    'audit-wasm/audit_layout_kernel.wasm',
    'audit_font_shaper.wasm',
    'audit-wasm/audit_font_shaper.wasm',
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
    );
  }
  await assert.rejects(
    () => loadWxCoreWasm({ brPackagePath: 'nested/audit_core.wasm.br', host }),
    (e) => e instanceof WxWasmLoaderError
      && e.code === WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH,
  );
  assert.equal(instantiateCalls, 0);

  const explicit = await loadWxCoreWasm({
    packagePath: './audit-wasm/audit_core.wasm',
    host: { instantiate: () => Promise.resolve({ instance: { exports: makeCoreMockExports() } }) },
  });
  assert.equal(explicit.corePath, 'audit-wasm/audit_core.wasm');
  const brExplicit = await loadWxCoreWasm({
    packagePath: './audit-wasm/audit_core.wasm.br',
    host: { instantiate: () => Promise.resolve({ instance: { exports: makeCoreMockExports() } }) },
  });
  assert.equal(brExplicit.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(brExplicit.coreBrFallback, false);
});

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

test('verifyCoreWasmAbi accepts only ABI v5 (0x7ffffffe) and fails closed on everything else', () => {
  assert.equal(WX_WASM_CORE_PROFILE, 'audit-core');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_WASM_CORE_PACKAGE_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');

  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports()), { abiVersion: 5, capabilities: 0x7ffffffe });
  assert.deepEqual(verifyCoreWasmAbi(makeCoreMockExports(AUDIT_CORE_EXPORTS)), { abiVersion: 5, capabilities: 0x7ffffffe });

  const rejected = [
    ['abi 4 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe })],
    ['abi 3 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 3, caps: 0x1ffe })],
    ['abi 2 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 2 })],
    ['abi 1 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 1 })],
    ['abi 6 version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 6 })],
    ['zero version', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 0 })],
    ['reserved bit 0', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7fffffff })],
    ['unknown high bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0xfffffffe })],
    ['missing layout bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffffffe & ~0x2 })],
    ['missing style bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffffffe & ~0x4 })],
    ['missing render bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffffffe & ~0x8 })],
    ['missing font bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffffffe & ~0x10 })],
    ['missing v5 slice bit', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffffffe & ~0x8000 })],
    ['legacy v4 mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x7ffe })],
    ['legacy v3 mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0x1ffe })],
    ['zero mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 0 })],
    ['non-integer mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: 1.5 })],
    ['string mask', makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { caps: '0x7ffffffe' })],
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

test('loadWxCoreWasm loads plain, falls back to .wasm.br once, and fails closed when both are missing', async () => {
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
  assert.equal(res.coreAbiVersion, 5);
  assert.equal(res.capabilities, 0x7ffffffe);
  assert.equal(res.exportCount, AUDIT_CORE_EXPORTS.length);

  const brCalls = [];
  const brHost = {
    instantiate(p) {
      brCalls.push(p);
      if (p === 'audit-wasm/audit_core.wasm.br') return Promise.resolve({ instance: { exports: makeCoreMockExports() } });
      return Promise.reject(new Error('plain missing'));
    },
  };
  const brRes = await loadWxCoreWasm({ host: brHost });
  assert.deepEqual(brCalls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);
  assert.equal(brRes.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(brRes.coreBrFallback, true);
  assert.equal(brRes.profile, 'audit-core');

  const failCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({ host: { instantiate(p) { failCalls.push(p); return Promise.reject(new Error('missing')); } } }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_UNAVAILABLE
      && e.path === 'audit-wasm/audit_core.wasm' && e.brPath === 'audit-wasm/audit_core.wasm.br'
      && Array.isArray(e.attempts) && e.attempts.length === 2 && e.attempts.every((a) => a.ok === false),
  );
  assert.deepEqual(failCalls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);

  await assert.rejects(
    () => loadWxCoreWasm({ expectedExports: ['custom_export'], host: { instantiate() { throw new Error('must not instantiate'); } } }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.INVALID_OPTIONS,
  );

  // ABI validation failures on plain are never masked by .br retry.
  const noRetryCalls = [];
  await assert.rejects(
    () => loadWxCoreWasm({
      host: {
        instantiate(p) {
          noRetryCalls.push(p);
          return Promise.resolve({ instance: { exports: makeCoreMockExports(AUDIT_CORE_REQUIRED_EXPORTS, { abi: 4, caps: 0x7ffe }) } });
        },
      },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID,
  );
  assert.deepEqual(noRetryCalls, ['audit-wasm/audit_core.wasm']);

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

test('loadWxCoreWasm validates the committed dist-v5 audit_core.wasm and .br twin through an injected path host', async () => {
  const plain = new Uint8Array(fs.readFileSync(CORE_V5_PATH));
  const br = new Uint8Array(fs.readFileSync(CORE_V5_BR_PATH));
  const decompressed = new Uint8Array(brotliDecompressSync(br));

  const plainHost = createBytePathHost({ 'audit-wasm/audit_core.wasm': plain });
  const fromPlain = await loadWxCoreWasm({ host: plainHost.host });
  assert.deepEqual(plainHost.calls, ['audit-wasm/audit_core.wasm']);
  assert.equal(fromPlain.profile, 'audit-core');
  assert.equal(fromPlain.exportCount, 322);
  assert.equal(fromPlain.coreAbiVersion, 5);
  assert.equal(fromPlain.capabilities, 0x7ffffffe);
  assert.equal(fromPlain.coreBrFallback, false);

  const brHost = createBytePathHost({ 'audit-wasm/audit_core.wasm.br': decompressed });
  const viaHost = await loadWxCoreWasm({ host: brHost.host });
  assert.deepEqual(brHost.calls, ['audit-wasm/audit_core.wasm', 'audit-wasm/audit_core.wasm.br']);
  assert.equal(viaHost.coreBrFallback, true);
  assert.equal(viaHost.corePath, 'audit-wasm/audit_core.wasm.br');
  assert.equal(viaHost.exportCount, 322);
  assert.equal(viaHost.coreAbiVersion, 5);
  assert.equal(viaHost.capabilities, 0x7ffffffe);
  assert.ok(viaHost.exports.memory.buffer.byteLength > 0);
});

test('audit-core content-info trio is required: absent/partial trio fails closed, full v5 322 passes', async () => {
  const baseNames = [...AUDIT_CORE_REQUIRED_EXPORTS, '__data_end', '__heap_base']
    .filter((name) => !CONTENT_INFO.includes(name));
  assert.equal(baseNames.length, 321);
  const base = makeMockExports(baseNames);
  assert.throws(
    () => validateWasmExports(base, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
      && Array.isArray(e.missing)
      && e.missing.length === 3
      && CONTENT_INFO.every((name) => e.missing.includes(name))
      && e.phase === 'exports',
  );

  const full = makeCoreMockExports(AUDIT_CORE_EXPORTS);
  assert.equal(validateWasmExports(full, { profile: 'audit-core' }), full);

  for (const keep of [1, 2]) {
    const partialNames = [...baseNames, ...CONTENT_INFO.slice(0, keep)];
    const partial = makeMockExports(partialNames);
    assert.throws(
      () => validateWasmExports(partial, { profile: 'audit-core' }),
      (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e)
        && Array.isArray(e.missing)
        && e.missing.length === 3 - keep
        && e.missing.every((name) => CONTENT_INFO.slice(keep).includes(name)),
    );
  }

  const wrongKind = { ...full, air_style_content_ptr: 0 };
  assert.throws(
    () => validateWasmExports(wrongKind, { profile: 'audit-core' }),
    (e) => isLoaderError('WX_WASM_EXPORTS_INVALID')(e)
      && Array.isArray(e.invalid)
      && e.invalid.some((item) => item.name === 'air_style_content_ptr'),
  );

  assert.equal(WX_WASM_ERROR_CODES.OPTIONAL_EXPORTS_PARTIAL, undefined);
});
