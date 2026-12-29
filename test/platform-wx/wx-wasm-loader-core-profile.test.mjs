// M106: wx wasm loader unified audit-core profile tests (L1-static-host-shim).
// Covers the 112-export unified core contract (107 namespace exports + 2 core
// ABI exports + memory + 2 internal globals), required set of 110 (no internal
// globals), strict fail-closed rejection of missing / extra / malformed
// exports, copy-on-write safety for caller-supplied expectedExports, and that
// the legacy layout/font profiles keep their exact behavior.
// Pure Node unit tests with mock export objects; no simulator/browser/wasm build.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_NAMESPACE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
  instantiateWxWasm,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import * as indexExports from '../../src/platform/wx/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const WASM_DISTS = Object.freeze({
  layout: path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'),
  style: path.join(AUDIT_ROOT, 'crates', 'audit-style-kernel', 'dist', 'audit_style_kernel.wasm'),
  render: path.join(AUDIT_ROOT, 'crates', 'audit-render-plan-kernel', 'dist', 'audit_render_plan_kernel.wasm'),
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

test('audit-core profile defines 107 namespace + 2 core ABI + memory = 112 exports (110 required)', () => {
  assert.equal(AUDIT_CORE_NAMESPACE_EXPORTS.length, 107);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 110);
  assert.equal(AUDIT_CORE_EXPORTS.length, 112);
  assert.equal(new Set(AUDIT_CORE_NAMESPACE_EXPORTS).size, 107);
  assert.equal(new Set(AUDIT_CORE_REQUIRED_EXPORTS).size, 110);
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 112);

  const groups = {
    'air_layout_': 34,
    'air_style_': 15,
    'air_render_': 43,
    'fs_': 15,
  };
  for (const [prefix, count] of Object.entries(groups)) {
    const names = AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix));
    assert.equal(names.length, count, `${prefix}* count`);
  }
  assert.equal(
    Object.keys(groups).reduce((sum, prefix) => sum + AUDIT_CORE_NAMESPACE_EXPORTS.filter((n) => n.startsWith(prefix)).length, 0),
    107,
    'namespace list contains only air_layout_*/air_style_*/air_render_*/fs_*',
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
  assert.equal(AUDIT_CORE_EXPORTS.length - AUDIT_CORE_REQUIRED_EXPORTS.length, 2, 'only __data_end/__heap_base are optional');

  const profile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(profile, 'audit-core profile registered');
  assert.equal(profile.profile, 'audit-core');
  assert.equal(profile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(profile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(profile.expectedExportCount, 112);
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

test('audit-core namespace list matches the union of the four committed dist wasm exports without duplicates', () => {
  const layout = distExports(WASM_DISTS.layout).filter((n) => n.startsWith('air_layout_'));
  const style = distExports(WASM_DISTS.style).filter((n) => n.startsWith('air_style_'));
  const render = distExports(WASM_DISTS.render).filter((n) => n.startsWith('air_render_'));
  const font = distExports(WASM_DISTS.font).filter((n) => n.startsWith('fs_'));
  assert.equal(layout.length, 34);
  assert.equal(style.length, 15);
  assert.equal(render.length, 43);
  assert.equal(font.length, 15);
  const union = [...layout, ...style, ...render, ...font];
  assert.equal(union.length, 107);
  assert.equal(new Set(union).size, 107, 'no duplicate function names across namespaces');
  assert.deepEqual([...union].sort(), [...AUDIT_CORE_NAMESPACE_EXPORTS].sort());
  // Union functions never collide with the core ABI names.
  assert.equal(union.includes('air_core_abi_version'), false);
  assert.equal(union.includes('air_core_capabilities'), false);
});

test('audit-core profile accepts required-only (110) and full (112) mock exports via all result shapes', async () => {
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
  assert.equal(res.expectedExports.length, 110);
  assert.equal(res.exportCount, 110);
  assert.equal(res.expectedExports.includes('__data_end'), false);
  assert.equal(res.expectedExports.includes('__heap_base'), false);

  const fullHost = { instantiate: () => ({ instance: { exports: makeMockExports(AUDIT_CORE_EXPORTS) } }) };
  const fullRes = await instantiateWxWasm('audit_core.wasm', { host: fullHost, profile: 'audit-core' });
  assert.equal(fullRes.exportCount, 112);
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
    // Full 112 set plus an unknown extra must also reject.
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

test('legacy layout/font profiles keep unchanged export lists and permissive extra-export behavior', () => {
  const layoutProfile = WASM_EXPORT_PROFILES['audit-layout-kernel'];
  const fontProfile = WASM_EXPORT_PROFILES['audit-font-shaper'];
  assert.equal(layoutProfile.expectedExportCount, 37);
  assert.equal(fontProfile.expectedExportCount, 18);
  assert.equal(layoutProfile.rejectUnexpectedExports, undefined);
  assert.equal(fontProfile.rejectUnexpectedExports, undefined);
  assert.equal(AUDIT_LAYOUT_KERNEL_EXPORTS.length, 37);
  assert.equal(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.length, 35);
  assert.equal(AUDIT_FONT_SHAPER_EXPORTS.length, 18);
  assert.equal(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS.length, 15);

  // Extra exports outside a legacy profile's full list were and remain accepted.
  const layoutWithExtra = { ...makeMockExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS), legacy_extra: () => 0 };
  assert.equal(validateWasmExports(layoutWithExtra, { profile: 'audit-layout-kernel' }), layoutWithExtra);
  const fontWithExtra = { ...makeMockExports(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS), legacy_extra: () => 0 };
  assert.equal(validateWasmExports(fontWithExtra, { profile: 'audit-font-shaper' }), fontWithExtra);

  // Missing exports still fail closed for legacy profiles.
  const missing = makeMockExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  delete missing.air_layout_relayout;
  assert.throws(
    () => validateWasmExports(missing, { profile: 'audit-layout-kernel' }),
    isLoaderError('WX_WASM_MISSING_EXPORTS'),
  );
  const missingFont = makeMockExports(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS);
  delete missingFont.fs_parse_face;
  assert.throws(
    () => validateWasmExports(missingFont, { profile: 'audit-font-shaper' }),
    isLoaderError('WX_WASM_MISSING_EXPORTS'),
  );

  // Committed layout/font dist exports still validate under their legacy profiles.
  const layoutActual = distExports(WASM_DISTS.layout);
  const layoutActualMock = makeMockExports(layoutActual);
  assert.equal(validateWasmExports(layoutActualMock, { profile: 'audit-layout-kernel' }), layoutActualMock);
  const fontActual = distExports(WASM_DISTS.font);
  const fontActualMock = makeMockExports(fontActual);
  assert.equal(validateWasmExports(fontActualMock, { profile: 'audit-font-shaper' }), fontActualMock);

  assert.throws(
    () => validateWasmExports(makeMockExports(AUDIT_CORE_REQUIRED_EXPORTS), { profile: 'no-such-profile' }),
    isLoaderError('WX_WASM_INVALID_OPTIONS'),
  );
});
