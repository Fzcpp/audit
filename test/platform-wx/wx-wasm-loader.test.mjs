// M424/M256/M336: wx wasm loader 单测（L1-static-host-shim 口径）。
// 覆盖：统一 audit-core 双 ABI profile（M375/M380 R2，按 air_core_abi_version() 探针选择）：ABI v3（173 命名空间 + 2 core ABI + memory + 2 globals = 178 allowed / 176 required）与 ABI v4（191 命名空间（含 content-info 三导出与 18 个 ABI v4 render 导出）+ 2 core ABI + memory + 2 globals = 196 allowed / 194 required）分别与 committed dist-v3 / dist-v4 core 对拍、包路径守卫负例矩阵、
// 假 WXWebAssembly 的 {instance}/直接 instance 两种返回形态（同步与 Promise）、
// 注入宿主 path instantiate（测试侧 helper 负责用 Node WebAssembly + 读取 committed wasm 字节）、
// 导出缺失/类型不符 fail-closed、明确错误码与 default host 适配。
// M336: 环境性 WebAssembly 字节兜底及 fetch/readBytes/mode/allowByteFallback/byteHost
// 选项已退役（这些选项传入后完全惰性，不再触发任何字节实例化）。
// 纯 Node 单测，不启动模拟器、不启浏览器、不改 build-wx。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V4_EXPORTS,
  AUDIT_CORE_V4_REQUIRED_EXPORTS,
  WASM_CORE_ABI_PROFILES,
  WASM_EXPORT_PROFILES,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_ABI_VERSION_V4,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_CAPABILITY_MASK_V4,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4,
  WX_WASM_ERROR_CODES,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_LOADER_SCHEMA_VERSION,
  WxWasmLoaderError,
  cleanPackageWasmPath,
  instantiateWxWasm,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import * as loaderExports from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';
import * as indexExports from '../../src/platform/wx/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v3', 'audit_core.wasm');
const CORE_WASM_PATH_V4 = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH))).length;
const CORE_WASM_EXPORT_COUNT_V4 = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH_V4))).length;

function makeFakeExports(names) {
  const out = {};
  for (const name of names) {
    if (name === 'memory') out.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) out[name] = 0;
    else out[name] = () => 0;
  }
  return out;
}

function makeHost(impl) {
  const calls = [];
  return {
    calls,
    host: {
      instantiate(input, imports) {
        calls.push([input, imports]);
        return impl(input, imports);
      },
    },
  };
}

const isLoaderError = (code) => (e) => e instanceof WxWasmLoaderError && e.code === code && e.errCode === code;

test('export profiles: only the audit-core profile exists (dual ABI v3 178/176 + v4 196/194) and it matches committed dist-v3 / dist-v4 core export names', () => {
  assert.equal(WX_WASM_LOADER_SCHEMA_VERSION, 'audit-wx-wasm-loader/1');
  assert.equal(WX_WASM_LOADER_EVIDENCE_LAYER, 'L1-static-host-shim');

  // ABI v3 stays the default/compat profile (build-wx imports these constants).
  assert.equal(WX_WASM_CORE_ABI_VERSION, 3);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK, 0x1ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK, 0x111e);
  assert.equal(WX_WASM_CORE_ABI_VERSION_V4, 4);
  assert.equal(WX_WASM_CORE_CAPABILITY_MASK_V4, 0x7ffe);
  assert.equal(WX_WASM_CORE_REQUIRED_CAPABILITY_MASK_V4, 0x711e);

  assert.ok(Array.isArray(AUDIT_CORE_EXPORTS));
  assert.ok(Array.isArray(AUDIT_CORE_REQUIRED_EXPORTS));
  assert.equal(AUDIT_CORE_EXPORTS.length, 178, 'v3 allowed: 173 namespace (incl. content-info trio) + 2 core ABI + memory + 2 globals');
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.length, 176, 'v3 required: 173 namespace + 2 core ABI + memory');
  assert.equal(new Set(AUDIT_CORE_EXPORTS).size, 178);
  assert.equal(new Set(AUDIT_CORE_REQUIRED_EXPORTS).size, 176);
  assert.equal(AUDIT_CORE_V4_EXPORTS.length, 196, 'v4 allowed: 191 namespace (incl. content-info trio + 18 ABI v4 render exports) + 2 core ABI + memory + 2 globals');
  assert.equal(AUDIT_CORE_V4_REQUIRED_EXPORTS.length, 194, 'v4 required: 191 namespace + 2 core ABI + memory');
  assert.equal(new Set(AUDIT_CORE_V4_EXPORTS).size, 196);
  assert.equal(new Set(AUDIT_CORE_V4_REQUIRED_EXPORTS).size, 194);
  for (const name of ['air_style_content_count', 'air_style_content_len', 'air_style_content_ptr']) {
    assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes(name), `M349: ${name} is a required v3 audit-core export`);
    assert.ok(AUDIT_CORE_V4_REQUIRED_EXPORTS.includes(name), `M349: ${name} is a required v4 audit-core export`);
  }
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) {
    assert.ok(AUDIT_CORE_EXPORTS.includes(name), `required export ${name} must be in full list`);
  }
  for (const name of AUDIT_CORE_V4_REQUIRED_EXPORTS) {
    assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name), `v4 required export ${name} must be in full list`);
  }
  assert.ok(AUDIT_CORE_REQUIRED_EXPORTS.includes('memory'));
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__data_end'), false);
  assert.equal(AUDIT_CORE_REQUIRED_EXPORTS.includes('__heap_base'), false);

  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core']);
  const coreProfile = WASM_EXPORT_PROFILES['audit-core'];
  assert.ok(Object.isFrozen(WASM_EXPORT_PROFILES));
  assert.equal(coreProfile.exportNames, AUDIT_CORE_EXPORTS);
  assert.equal(coreProfile.requiredExports, AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(coreProfile.expectedExportCount, 178);
  assert.equal(coreProfile.requiredExportCount, 176);
  assert.equal(Object.prototype.hasOwnProperty.call(coreProfile, 'optionalExports'), false);
  assert.equal(coreProfile.rejectUnexpectedExports, true);
  assert.equal(WASM_EXPORT_PROFILES['audit-layout-kernel'], undefined);
  assert.equal(WASM_EXPORT_PROFILES['audit-font-shaper'], undefined);

  // M375/M380 R2 dual-ABI: ABI v4 profile is selected by the air_core_abi_version() probe.
  assert.deepEqual(Object.keys(WASM_CORE_ABI_PROFILES).sort(), ['3', '4']);
  const v4Profile = WASM_CORE_ABI_PROFILES[4];
  assert.equal(v4Profile.exportNames, AUDIT_CORE_V4_EXPORTS);
  assert.equal(v4Profile.requiredExports, AUDIT_CORE_V4_REQUIRED_EXPORTS);
  assert.equal(v4Profile.expectedExportCount, 196);
  assert.equal(v4Profile.requiredExportCount, 194);
  assert.equal(v4Profile.rejectUnexpectedExports, true);

  const modV3 = new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH));
  const actualV3 = WebAssembly.Module.exports(modV3).map((e) => e.name).sort();
  assert.equal(new Set(actualV3).size, actualV3.length, 'committed dist-v3 exports are unique');
  assert.equal(CORE_WASM_EXPORT_COUNT, 178, `committed dist-v3 export count ${CORE_WASM_EXPORT_COUNT}`);
  assert.equal(CORE_WASM_EXPORT_COUNT, AUDIT_CORE_EXPORTS.length, 'committed dist-v3 surface equals the pinned v3 allowed surface');
  for (const name of AUDIT_CORE_REQUIRED_EXPORTS) assert.ok(actualV3.includes(name), 'committed dist-v3 carries required export ' + name);
  for (const name of actualV3) assert.ok(AUDIT_CORE_EXPORTS.includes(name), 'committed dist-v3 export ' + name + ' is inside the pinned v3 allowed surface');

  const modV4 = new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH_V4));
  const actualV4 = WebAssembly.Module.exports(modV4).map((e) => e.name).sort();
  assert.equal(new Set(actualV4).size, actualV4.length, 'committed dist-v4 exports are unique');
  assert.equal(CORE_WASM_EXPORT_COUNT_V4, 196, `committed dist-v4 export count ${CORE_WASM_EXPORT_COUNT_V4}`);
  assert.equal(CORE_WASM_EXPORT_COUNT_V4, AUDIT_CORE_V4_EXPORTS.length, 'committed dist-v4 surface equals the pinned v4 allowed surface');
  for (const name of AUDIT_CORE_V4_REQUIRED_EXPORTS) assert.ok(actualV4.includes(name), 'committed dist-v4 carries required export ' + name);
  for (const name of actualV4) assert.ok(AUDIT_CORE_V4_EXPORTS.includes(name), 'committed dist-v4 export ' + name + ' is inside the pinned v4 allowed surface');
});

test('path guard accepts only clean relative .wasm/.wasm.br package paths (fail-closed rejects)', async () => {
  assert.equal(cleanPackageWasmPath('kernel.wasm'), 'kernel.wasm');
  assert.equal(cleanPackageWasmPath('./kernel.wasm'), 'kernel.wasm');
  assert.equal(cleanPackageWasmPath('games/boxhead/kernel.wasm.br'), 'games/boxhead/kernel.wasm.br');
  assert.equal(cleanPackageWasmPath('./games/a/k.wasm'), 'games/a/k.wasm');
  assert.equal(cleanPackageWasmPath('audit_layout_kernel.WASM'), 'audit_layout_kernel.WASM');

  const badPaths = [
    '../kernel.wasm',
    'games/../kernel.wasm',
    './../kernel.wasm',
    '/kernel.wasm',
    '//host/share/kernel.wasm',
    'C:/kernel.wasm',
    'C:\\kernel.wasm',
    'file:///kernel.wasm',
    'https://example.com/kernel.wasm',
    'http://example.com/kernel.wasm',
    'wxfile://usr/kernel.wasm',
    'kernel.wasm?v=1',
    'kernel.wasm?x=1',
    'kernel.wasm?v=1.wasm',
    '?v=1',
    'kernel.wasm#hash',
    'kernel.wasm#v.wasm',
    './kernel.wasm?v=1',
    'kernel.js',
    'kernel.wasm.gz',
    'kernel.wasm.br?',
    'kernel',
    '',
    '   ',
    './',
    'games//kernel.wasm',
    'games/./kernel.wasm',
    'games/kernel.wasm/',
    'games/kernel.wasm ',
    'games/ kernel.wasm',
    'con.wasm',
    'nul.wasm.br',
    'kernel\u0000.wasm',
    'kernel\n.wasm',
    'a\\..\\b.wasm',
    null,
    undefined,
    42,
    {},
    new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
  ];
  for (const bad of badPaths) {
    assert.throws(
      () => cleanPackageWasmPath(bad),
      (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_PATH' && e.errCode === 'WX_WASM_INVALID_PATH',
      `expected WX_WASM_INVALID_PATH for ${JSON.stringify(String(bad))}`,
    );
  }

  // 路径守卫必须在触碰宿主之前 fail-closed：假宿主零调用。
  const { host, calls } = makeHost(() => ({ instance: { exports: makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS) } }));
  for (const bad of badPaths) {
    await assert.rejects(
      instantiateWxWasm(bad, { host, profile: 'audit-core' }),
      (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_PATH',
      `instantiate must reject invalid path ${JSON.stringify(String(bad))}`,
    );
  }
  assert.equal(calls.length, 0, 'invalid paths must never reach host.instantiate');
});

test('fake WXWebAssembly: {instance} and direct instance shapes (sync + Promise) with imports forwarded', async () => {
  const exportsObj = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  const fakeModule = { tag: 'fake-module' };
  const imports = { env: { log: () => 0 } };

  // 同步 { instance, module }
  const syncWrap = makeHost(() => ({ module: fakeModule, instance: { exports: exportsObj } }));
  const res1 = await instantiateWxWasm('./audit_layout_kernel.wasm', {
    host: syncWrap.host,
    profile: 'audit-core',
    imports,
  });
  assert.equal(syncWrap.calls.length, 1);
  assert.equal(syncWrap.calls[0][0], 'audit_layout_kernel.wasm', './ prefix normalized before host call');
  assert.equal(syncWrap.calls[0][1], imports, 'imports object forwarded unchanged');
  assert.equal(res1.path, 'audit_layout_kernel.wasm');
  assert.equal(res1.exports, exportsObj);
  assert.equal(res1.instance.exports, exportsObj);
  assert.equal(res1.module, fakeModule);
  assert.equal(res1.validatedExports, true);
  assert.equal(res1.profile, 'audit-core');
  assert.equal(res1.expectedExports.length, 176);
  assert.equal(res1.exportCount, 176);
  assert.deepEqual([...res1.exportNames].sort(), [...AUDIT_CORE_REQUIRED_EXPORTS].sort());
  assert.equal(res1.hostKind, 'injected');
  assert.equal(res1.hostSource, 'options.host');
  for (const retired of ['mode', 'usedByteFallback', 'fallbackReason']) {
    assert.equal(Object.prototype.hasOwnProperty.call(res1, retired), false, `result must not carry retired field ${retired}`);
  }

  // 同步直接 instance
  const directInstance = { exports: exportsObj };
  const syncDirect = makeHost(() => directInstance);
  const res2 = await instantiateWxWasm('k.wasm', { host: syncDirect.host, profile: 'audit-core' });
  assert.equal(res2.instance, directInstance);
  assert.equal(res2.exports, exportsObj);

  // Promise 直接 instance
  const asyncDirect = makeHost(async () => directInstance);
  const res3 = await instantiateWxWasm('k.wasm', { host: asyncDirect.host, profile: 'audit-core' });
  assert.equal(res3.instance, directInstance);
  assert.equal(res3.exports, exportsObj);

  // Promise { instance }
  const inner = { exports: exportsObj };
  const asyncWrap = makeHost(async () => ({ instance: inner }));
  const res4 = await instantiateWxWasm('k.wasm', { host: asyncWrap.host, profile: 'audit-core', imports });
  assert.equal(res4.instance, inner);
  assert.equal(asyncWrap.calls[0][1], imports);

  // 178 allowed 完整 v3 列表（173 命名空间（含 content-info 三导出）+ 2 core ABI + memory + 2 个内部 global）也要能作为 expectedExports 通过
  const fullExports = makeFakeExports(AUDIT_CORE_EXPORTS);
  const fullHost = makeHost(() => ({ instance: { exports: fullExports } }));
  const res5 = await instantiateWxWasm('audit_layout_kernel.wasm', {
    host: fullHost.host,
    profile: 'audit-core',
    expectedExports: AUDIT_CORE_EXPORTS,
  });
  assert.equal(res5.exportCount, 178);
  assert.ok(res5.exportNames.includes('__data_end'));
  assert.ok(res5.exportNames.includes('__heap_base'));
  assert.equal(res5.expectedExports.length, 178);

  // M375/M380 R2 dual-ABI: an ABI v4 core (probe returns 4) validates against the
  // exact v4 surface (194 required / 196 allowed).
  const v4FullExports = makeFakeExports(AUDIT_CORE_V4_EXPORTS);
  v4FullExports.air_core_abi_version = () => 4;
  v4FullExports.air_core_capabilities = () => 0x7ffe;
  const v4Host = makeHost(() => ({ instance: { exports: v4FullExports } }));
  const res6 = await instantiateWxWasm('audit_layout_kernel.wasm', {
    host: v4Host.host,
    profile: 'audit-core',
  });
  assert.equal(res6.exportCount, 196);
  assert.equal(res6.expectedExports.length, 194);
  assert.ok(res6.expectedExports.includes('air_render_set_blend'));
  assert.ok(res6.expectedExports.includes('air_render_set_resources'));
  assert.equal(res6.expectedExports.includes('__data_end'), false);
});

test('default host adaptation binds WXWebAssembly only; no ambient WebAssembly host discovery or byte fallback', async () => {
  const hadWx = Object.prototype.hasOwnProperty.call(globalThis, 'WXWebAssembly');
  const prevWx = globalThis.WXWebAssembly;
  const exportsObj = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  try {
    const calls = [];
    globalThis.WXWebAssembly = {
      instantiate(p, i) {
        calls.push([p, i]);
        return { instance: { exports: exportsObj } };
      },
    };
    const res = await instantiateWxWasm('audit_layout_kernel.wasm', { profile: 'audit-core' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'audit_layout_kernel.wasm');
    assert.equal(res.hostSource, 'WXWebAssembly');
    assert.equal(res.hostKind, 'wxwebassembly');
    assert.equal(res.exports, exportsObj);
  } finally {
    if (hadWx) globalThis.WXWebAssembly = prevWx;
    else delete globalThis.WXWebAssembly;
  }

  // No WXWebAssembly: fail closed with WX_WASM_HOST_UNAVAILABLE even though
  // Node's WebAssembly exists. Ambient WebAssembly is never used as a host or
  // byte fallback; retired byte-source options are inert.
  let sourceCalls = 0;
  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', { profile: 'audit-core' }),
    isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
  );
  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', {
      profile: 'audit-core',
      readBytes: () => { sourceCalls += 1; return fs.readFileSync(CORE_WASM_PATH); },
      fetch: async () => { sourceCalls += 1; return { arrayBuffer: async () => fs.readFileSync(CORE_WASM_PATH) }; },
      bytes: fs.readFileSync(CORE_WASM_PATH),
      byteHost: { instantiate: () => { sourceCalls += 1; throw new Error('byteHost must not be used'); } },
      allowByteFallback: true,
      mode: 'bytes',
    }),
    isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
  );
  assert.equal(sourceCalls, 0, 'retired byte options must never be consulted');

  // Explicitly injected invalid host fails closed, never falling back to ambient WebAssembly.
  for (const host of [null, {}, { instantiate: 42 }]) {
    await assert.rejects(
      instantiateWxWasm('audit_layout_kernel.wasm', { host, profile: 'audit-core' }),
      isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
    );
  }
});

test('injected host path instantiate (test helper) runs the committed dist-v3 and dist-v4 core wasm through Node WebAssembly', async () => {
  for (const [corePath, expectedCount] of [[CORE_WASM_PATH, CORE_WASM_EXPORT_COUNT], [CORE_WASM_PATH_V4, CORE_WASM_EXPORT_COUNT_V4]]) {
    const calls = [];
    const byteHost = {
      async instantiate(packagePath, imports) {
        calls.push(packagePath);
        if (packagePath === 'audit_layout_kernel.wasm' || packagePath === 'audit-wasm/audit_core.wasm') {
          return WebAssembly.instantiate(fs.readFileSync(corePath), imports || {});
        }
        throw new Error(`unexpected wasm path ${packagePath}`);
      },
    };
    const res = await instantiateWxWasm('./audit_layout_kernel.wasm', {
      host: byteHost,
      profile: 'audit-core',
    });
    assert.deepEqual(calls, ['audit_layout_kernel.wasm']);
    assert.equal(res.hostSource, 'options.host');
    assert.equal(res.hostKind, 'injected');
    assert.equal(res.validatedExports, true);
    assert.equal(res.exportCount, expectedCount);
    assert.equal(typeof res.exports.air_layout_relayout, 'function');
    assert.ok(res.exports.memory.buffer.byteLength > 0);
  }
});

test('no WXWebAssembly host fails with WX_WASM_HOST_UNAVAILABLE (no ambient WebAssembly fallback)', async () => {
  const hadWx = Object.prototype.hasOwnProperty.call(globalThis, 'WXWebAssembly');
  const prevWx = globalThis.WXWebAssembly;
  try {
    delete globalThis.WXWebAssembly;
    assert.equal(typeof WebAssembly, 'object', 'Node WebAssembly global stays available but must not be used');
    await assert.rejects(
      instantiateWxWasm('k.wasm', { profile: 'audit-core' }),
      isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
    );
  } finally {
    if (hadWx) globalThis.WXWebAssembly = prevWx;
    else delete globalThis.WXWebAssembly;
  }
});

test('retired byte fallback: path failure never falls back to fetch/readBytes/bytes/byteHost', async () => {
  const layoutExports = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  const imports = { env: {} };
  const fakeBytes = Uint8Array.from([0, 97, 115, 109]).buffer;

  // Synchronous path host failure: retired byte-source options are inert.
  const pathHost = makeHost(() => {
    throw new Error('WXWebAssembly.instantiate: only support file type .wasm or .wasm.br');
  });
  let sourceCalls = 0;
  const byteCalls = [];
  await assert.rejects(
    instantiateWxWasm('./audit_layout_kernel.wasm', {
      host: pathHost.host,
      profile: 'audit-core',
      imports,
      fetch: async () => { sourceCalls += 1; return { arrayBuffer: async () => fakeBytes }; },
      readBytes: () => { sourceCalls += 1; return new Uint8Array([1, 2, 3, 4]); },
      bytes: fakeBytes,
      byteHost: {
        instantiate(buf, imp) {
          byteCalls.push([buf, imp]);
          return { instance: { exports: layoutExports } };
        },
      },
      allowByteFallback: true,
      mode: 'bytes',
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED'
      && e.errCode === 'WX_WASM_INSTANTIATE_FAILED' && e.cause instanceof Error
      && /only support file type/.test(e.cause.message) && e.path === 'audit_layout_kernel.wasm',
  );
  assert.equal(pathHost.calls.length, 1);
  assert.equal(pathHost.calls[0][0], 'audit_layout_kernel.wasm');
  assert.equal(sourceCalls, 0, 'retired byte sources must never be called');
  assert.equal(byteCalls.length, 0, 'retired byteHost must never be called');

  // Promise-rejecting path host: same fail-closed INSTANTIATE_FAILED result.
  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', {
      host: { instantiate: async () => { throw new Error('path mode unsupported'); } },
      profile: 'audit-core',
      readBytes: () => new Uint8Array([1, 2, 3, 4]),
      byteHost: { instantiate: () => ({ exports: layoutExports }) },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED'
      && e.cause instanceof Error && e.cause.message === 'path mode unsupported',
  );

  // A standard WebAssembly-like injected host is called with the normalized
  // package path string (never with bytes).
  const fakeWaCalls = [];
  const fakeWa = {
    Module: function FakeModule() {},
    Instance: function FakeInstance() {},
    Memory: function FakeMemory() {},
    instantiate(input, imp) {
      fakeWaCalls.push([input, imp]);
      return { instance: { exports: layoutExports } };
    },
  };
  const res = await instantiateWxWasm('k.wasm', { host: fakeWa, profile: 'audit-core', bytes: fakeBytes });
  assert.equal(fakeWaCalls.length, 1);
  assert.equal(fakeWaCalls[0][0], 'k.wasm', 'injected host receives the normalized package path, not bytes');
  assert.equal(res.hostKind, 'webassembly');
  assert.equal(res.validatedExports, true);
});

test('retired byte fallback error codes are gone and path failures stay explicit', async () => {
  assert.equal(WX_WASM_ERROR_CODES.FALLBACK_UNAVAILABLE, undefined);
  assert.equal(WX_WASM_ERROR_CODES.FALLBACK_FAILED, undefined);

  const rejecting = { instantiate: () => { throw new Error('only support file type'); } };
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('k.wasm', {
      host: rejecting,
      profile: 'audit-core',
      allowByteFallback: false,
      readBytes: () => { readCalls += 1; return fs.readFileSync(CORE_WASM_PATH); },
      fetch: async () => { readCalls += 1; return { arrayBuffer: async () => fs.readFileSync(CORE_WASM_PATH) }; },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED'
      && e.errCode === 'WX_WASM_INSTANTIATE_FAILED' && e.cause instanceof Error
      && /only support file type/.test(e.cause.message) && e.path === 'k.wasm',
  );
  assert.equal(readCalls, 0, 'retired byte sources are never invoked');

  // A standard WebAssembly-like host that rejects path strings surfaces
  // INSTANTIATE_FAILED (never a byte fallback).
  const fakeWa = {
    Module: function FakeModule() {},
    Instance: function FakeInstance() {},
    Memory: function FakeMemory() {},
    instantiate: () => { throw new Error('primary path boom'); },
  };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: fakeWa, profile: 'audit-core' }),
    (e) => e.code === 'WX_WASM_INSTANTIATE_FAILED' && /primary path boom/.test(e.message),
  );
});

test('export validation fails closed on missing or wrong-type exports and never falls back', async () => {
  const missingStep = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  delete missingStep.air_layout_relayout;
  const ctx = makeHost(() => ({ instance: { exports: missingStep } }));
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', {
      host: ctx.host,
      profile: 'audit-core',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS'
      && Array.isArray(e.missing) && e.missing.includes('air_layout_relayout') && e.path === 'audit_layout_kernel.wasm',
  );
  assert.equal(ctx.calls.length, 1);
  assert.equal(readCalls, 0, 'retired readBytes must never be called (no byte fallback)');

  const missingFont = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  delete missingFont.fs_parse_face;
  await assert.rejects(
    instantiateWxWasm('audit_font_shaper.wasm', {
      host: { instantiate: () => ({ instance: { exports: missingFont } }) },
      profile: 'audit-core',
    }),
    (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('fs_parse_face'),
  );

  const wrongType = { ...makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS), air_layout_relayout: 123 };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: wrongType }) }, profile: 'audit-core' }),
    (e) => e.code === 'WX_WASM_EXPORTS_INVALID' && e.invalid.some((x) => x.name === 'air_layout_relayout'),
  );

  const badMemory = { ...makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS), memory: {} };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: badMemory }) }, profile: 'audit-core' }),
    (e) => e.code === 'WX_WASM_EXPORTS_INVALID' && e.invalid.some((x) => x.name === 'memory'),
  );

  const noMemory = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  delete noMemory.memory;
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: noMemory }) }, profile: 'audit-core' }),
    (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('memory'),
  );

  // 自定义 expectedExports：通过时必须原样回报
  const good = { foo() {}, bar() {}, memory: { buffer: new ArrayBuffer(8) } };
  const ok = await instantiateWxWasm('k.wasm', {
    host: { instantiate: () => ({ instance: { exports: good } }) },
    expectedExports: ['foo', 'bar'],
  });
  assert.equal(ok.validatedExports, true);
  assert.deepEqual(ok.expectedExports, ['foo', 'bar']);
  assert.equal(ok.profile, null);

  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: { foo() {} } }) }, expectedExports: ['foo', 'bar'] }),
    (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('bar'),
  );

  // expectedExports 非空断言（空数组 / 非数组 / 空名均 INVALID_OPTIONS）
  for (const expectedExports of [[], 'foo', [''], ['foo', ''], [' foo'], null]) {
    await assert.rejects(
      instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: good }) }, expectedExports }),
      isLoaderError('WX_WASM_INVALID_OPTIONS'),
      `expectedExports ${JSON.stringify(expectedExports)} must be rejected`,
    );
  }
});

test('validateWasmExports direct API: exports/instance shapes, explicit codes, non-empty list', () => {
  const exportsObj = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  assert.equal(validateWasmExports(exportsObj, { profile: 'audit-core' }), exportsObj);
  assert.equal(validateWasmExports({ exports: exportsObj }, { profile: 'audit-core' }), exportsObj);
  assert.equal(validateWasmExports({ instance: { exports: exportsObj } }, { profile: 'audit-core' }), exportsObj);
  assert.equal(validateWasmExports(exportsObj), exportsObj);

  assert.throws(() => validateWasmExports(null, { profile: 'audit-core' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports('not-object', { profile: 'audit-core' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports([], { profile: 'audit-core' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports(null), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: [] }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: 'air_layout_relayout' }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: ['air_layout_relayout', ''] }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { profile: 'nope' }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(
    () => validateWasmExports(exportsObj, { profile: 'audit-core', expectedExports: ['not_there'] }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('not_there'),
  );
  assert.throws(() => validateWasmExports(exportsObj, null), TypeError);
});

test('instantiateWxWasm validates options, host results, and error class shape fail-closed', async () => {
  const exportsObj = makeFakeExports(AUDIT_CORE_REQUIRED_EXPORTS);
  const okHost = { instantiate: () => ({ instance: { exports: exportsObj } }) };

  const err = new WxWasmLoaderError('msg', 'WX_CODE', { phase: 'x', missing: ['a'] });
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'WxWasmLoaderError');
  assert.equal(err.code, 'WX_CODE');
  assert.equal(err.errCode, 'WX_CODE');
  assert.equal(err.phase, 'x');
  assert.deepEqual(err.missing, ['a']);

  await assert.rejects(instantiateWxWasm('k.wasm', null), TypeError);
  await assert.rejects(instantiateWxWasm('k.wasm', []), TypeError);

  const optionCases = [
    [{ host: okHost, imports: [] }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, imports: null }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, hostKind: 'bogus' }, 'WX_WASM_INVALID_OPTIONS'],
    [{ hostKind: 'webassembly' }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, expectedExports: [] }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, profile: 'nope' }, 'WX_WASM_INVALID_OPTIONS'],
  ];
  for (const [opts, code] of optionCases) {
    await assert.rejects(
      instantiateWxWasm('k.wasm', opts),
      isLoaderError(code),
      `expected ${code} for ${JSON.stringify(opts)}`,
    );
  }

  // host 返回畸形结果 → INVALID_RESULT（不伪造成功）
  for (const bad of [null, undefined, 'instance', 42, {}, { instance: null }, { instance: {} }, { instance: { exports: null } }, { exports: [] }]) {
    await assert.rejects(
      instantiateWxWasm('k.wasm', { host: { instantiate: () => bad }, profile: 'audit-core' }),
      (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_RESULT' && e.path === 'k.wasm',
      `expected WX_WASM_INVALID_RESULT for ${JSON.stringify(bad)}`,
    );
  }

  // host 同步抛错 / Promise 拒绝 → INSTANTIATE_FAILED，保留 cause
  const boom = new Error('boom');
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => { throw boom; } }, profile: 'audit-core' }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED' && e.cause === boom && /boom/.test(e.message),
  );
  const rejected = new Error('rejected');
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: async () => { throw rejected; } }, profile: 'audit-core' }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED' && e.cause === rejected,
  );
});

test('wx-env unsupported contract stays untouched (44 implemented / 76 unsupported, no WXWebAssembly)', () => {
  assert.equal(WX_ENV_IMPLEMENTED_APIS.length, 44);
  assert.equal(WX_ENV_UNSUPPORTED_APIS.length, 76);
  assert.ok(!WX_ENV_IMPLEMENTED_APIS.includes('WXWebAssembly'));
  assert.ok(!WX_ENV_UNSUPPORTED_APIS.includes('WXWebAssembly'));
  const { wx } = createWxEnv();
  const list = wx.__audit_listApis();
  assert.equal(list.implemented.length, 44);
  assert.equal(list.unsupported.length, 76);
  assert.equal('WXWebAssembly' in wx, false);
});

test('loader source hygiene and platform index re-export are intact', () => {
  const srcPath = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-wasm-loader.mjs');
  const raw = fs.readFileSync(srcPath, 'utf8');
  assert.equal(raw.includes('\r'), false, 'must be pure LF');
  assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, 'no node: imports');
  assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, 'no eval(');
  assert.equal(/\bnew\s+Function\b/.test(raw), false, 'no new Function');
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, 'no TextEncoder/TextDecoder');
  assert.equal(/\binstantiateStreaming\b/.test(raw), false, 'no streaming instantiate');
  assert.equal(/\b(?:window|document)\b/.test(raw), false, 'no window/document globals');
  assert.ok(raw.includes("typeof WXWebAssembly !== 'undefined'"), 'WXWebAssembly default host must be typeof-guarded');
  assert.equal(/(?<![A-Za-z0-9_])WebAssembly\b/.test(raw), false, 'no ambient WebAssembly host discovery or byte fallback');
  for (const retiredSurface of [
    'LEGACY_STANDALONE_KERNEL_WASM_BASENAMES',
    'isLegacyStandaloneKernelWasmPath',
    'selectCoreNamespaceExports',
    'LOADER_MODES',
    'resolveByteHost',
    'fetchWasmBytes',
    'readWasmBytes',
    'loadViaBytes',
    'byteHost',
    'allowByteFallback',
    'FALLBACK_UNAVAILABLE',
    'FALLBACK_FAILED',
    'usedByteFallback',
    'fallbackReason',
    'options.fetch',
    'options.readBytes',
    'options.bytes',
    'options.mode',
  ]) {
    assert.equal(raw.includes(retiredSurface), false, `retired loader surface ${retiredSurface} must be gone from source`);
  }

  assert.equal(indexExports.instantiateWxWasm, instantiateWxWasm);
  assert.equal(indexExports.cleanPackageWasmPath, cleanPackageWasmPath);
  assert.equal(indexExports.validateWasmExports, validateWasmExports);
  assert.equal(indexExports.WX_WASM_ERROR_CODES, WX_WASM_ERROR_CODES);
  assert.equal(indexExports.WxWasmLoaderError, WxWasmLoaderError);
  assert.equal(indexExports.AUDIT_CORE_EXPORTS, AUDIT_CORE_EXPORTS);
  assert.equal(indexExports.WASM_EXPORT_PROFILES, WASM_EXPORT_PROFILES);
  assert.equal(Object.prototype.hasOwnProperty.call(WX_WASM_ERROR_CODES, 'LEGACY_KERNEL_PATH'), false, 'retired legacy path error code must be gone');
  assert.equal(Object.prototype.hasOwnProperty.call(WX_WASM_ERROR_CODES, 'FALLBACK_UNAVAILABLE'), false, 'retired byte fallback error code must be gone');
  assert.equal(Object.prototype.hasOwnProperty.call(WX_WASM_ERROR_CODES, 'FALLBACK_FAILED'), false, 'retired byte fallback error code must be gone');
  assert.equal(WX_WASM_ERROR_CODES.NON_CANONICAL_CORE_PATH, 'WX_WASM_NON_CANONICAL_CORE_PATH');
  for (const retired of [
    'AUDIT_LAYOUT_KERNEL_EXPORTS',
    'AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS',
    'AUDIT_FONT_SHAPER_EXPORTS',
    'AUDIT_FONT_SHAPER_REQUIRED_EXPORTS',
    'WX_ENTRY_AUDIT_WASM_PATHS',
    'WX_ENTRY_DEFAULT_FONT_WASM_PATH',
    'LEGACY_STANDALONE_KERNEL_WASM_BASENAMES',
    'isLegacyStandaloneKernelWasmPath',
    'selectCoreNamespaceExports',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(indexExports, retired), false, `retired export ${retired} must be gone from index`);
  }
  for (const retired of [
    'LEGACY_STANDALONE_KERNEL_WASM_BASENAMES',
    'isLegacyStandaloneKernelWasmPath',
    'selectCoreNamespaceExports',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(loaderExports, retired), false, `retired export ${retired} must be gone from loader`);
  }
});
