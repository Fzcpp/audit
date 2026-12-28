// M424: wx wasm loader 单测（L1-static-host-shim 口径）。
// 覆盖：37/18 导出名列表（v2-only 34 air_layout_* + memory + 2 globals）与 committed dist 对拍、包路径守卫负例矩阵、
// 假 WXWebAssembly 的 {instance}/直接 instance 两种返回形态（同步与 Promise）、
// arrayBuffer + instantiate 字节兜底（非标准 wx fetch 只认 arrayBuffer()）、
// 导出缺失/类型不符 fail-closed、明确错误码与 default host 适配。
// 纯 Node 单测，不启动模拟器、不启浏览器、不改 build-wx。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_FONT_SHAPER_EXPORTS,
  AUDIT_FONT_SHAPER_REQUIRED_EXPORTS,
  AUDIT_LAYOUT_KERNEL_EXPORTS,
  AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WX_WASM_ERROR_CODES,
  WX_WASM_LOADER_EVIDENCE_LAYER,
  WX_WASM_LOADER_SCHEMA_VERSION,
  WxWasmLoaderError,
  cleanPackageWasmPath,
  instantiateWxWasm,
  validateWasmExports,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';
import * as indexExports from '../../src/platform/wx/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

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

test('export profiles are non-empty (37 layout / 18 font) and match committed dist wasm export names', () => {
  assert.equal(WX_WASM_LOADER_SCHEMA_VERSION, 'audit-wx-wasm-loader/1');
  assert.equal(WX_WASM_LOADER_EVIDENCE_LAYER, 'L1-static-host-shim');

  assert.ok(Array.isArray(AUDIT_LAYOUT_KERNEL_EXPORTS));
  assert.ok(Array.isArray(AUDIT_FONT_SHAPER_EXPORTS));
  assert.equal(AUDIT_LAYOUT_KERNEL_EXPORTS.length, 37, 'layout kernel dist exports 37 names (34 air_layout_* + memory + 2 globals)');
  assert.equal(AUDIT_FONT_SHAPER_EXPORTS.length, 18, 'font shaper dist exports 18 names');
  assert.ok(AUDIT_LAYOUT_KERNEL_EXPORTS.length > 0);
  assert.ok(AUDIT_FONT_SHAPER_EXPORTS.length > 0);
  assert.equal(new Set(AUDIT_LAYOUT_KERNEL_EXPORTS).size, 37);
  assert.equal(new Set(AUDIT_FONT_SHAPER_EXPORTS).size, 18);

  assert.ok(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.length > 0);
  assert.ok(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS.length > 0);
  assert.equal(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.length, 35, '34 air_layout_* functions + memory');
  assert.equal(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS.length, 15, '14 required functions + memory');
  assert.equal(new Set(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS).size, 35);
  assert.equal(new Set(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS).size, 15);
  for (const name of AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS) {
    assert.ok(AUDIT_LAYOUT_KERNEL_EXPORTS.includes(name), `layout required export ${name} must be in full list`);
  }
  for (const name of AUDIT_FONT_SHAPER_REQUIRED_EXPORTS) {
    assert.ok(AUDIT_FONT_SHAPER_EXPORTS.includes(name), `font required export ${name} must be in full list`);
  }
  assert.ok(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS.includes('memory'));
  assert.ok(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS.includes('memory'));

  const layoutProfile = WASM_EXPORT_PROFILES['audit-layout-kernel'];
  const fontProfile = WASM_EXPORT_PROFILES['audit-font-shaper'];
  assert.ok(Object.isFrozen(WASM_EXPORT_PROFILES));
  assert.equal(layoutProfile.exportNames, AUDIT_LAYOUT_KERNEL_EXPORTS);
  assert.equal(layoutProfile.requiredExports, AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  assert.equal(layoutProfile.expectedExportCount, 37);
  assert.equal(fontProfile.exportNames, AUDIT_FONT_SHAPER_EXPORTS);
  assert.equal(fontProfile.requiredExports, AUDIT_FONT_SHAPER_REQUIRED_EXPORTS);
  assert.equal(fontProfile.expectedExportCount, 18);

  for (const [label, wasmPath, expectedNames] of [
    ['layout', LAYOUT_WASM_PATH, AUDIT_LAYOUT_KERNEL_EXPORTS],
    ['font', FONT_WASM_PATH, AUDIT_FONT_SHAPER_EXPORTS],
  ]) {
    const mod = new WebAssembly.Module(fs.readFileSync(wasmPath));
    const actual = WebAssembly.Module.exports(mod).map((e) => e.name).sort();
    assert.deepEqual(actual, [...expectedNames].sort(), `${label} profile must match committed dist exports exactly`);
  }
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
  const { host, calls } = makeHost(() => ({ instance: { exports: makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS) } }));
  for (const bad of badPaths) {
    await assert.rejects(
      instantiateWxWasm(bad, { host, profile: 'audit-layout-kernel' }),
      (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_PATH',
      `instantiate must reject invalid path ${JSON.stringify(String(bad))}`,
    );
  }
  assert.equal(calls.length, 0, 'invalid paths must never reach host.instantiate');
});

test('fake WXWebAssembly: {instance} and direct instance shapes (sync + Promise) with imports forwarded', async () => {
  const exportsObj = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  const fakeModule = { tag: 'fake-module' };
  const imports = { env: { log: () => 0 } };

  // 同步 { instance, module }
  const syncWrap = makeHost(() => ({ module: fakeModule, instance: { exports: exportsObj } }));
  const res1 = await instantiateWxWasm('./audit_layout_kernel.wasm', {
    host: syncWrap.host,
    profile: 'audit-layout-kernel',
    imports,
  });
  assert.equal(syncWrap.calls.length, 1);
  assert.equal(syncWrap.calls[0][0], 'audit_layout_kernel.wasm', './ prefix normalized before host call');
  assert.equal(syncWrap.calls[0][1], imports, 'imports object forwarded unchanged');
  assert.equal(res1.path, 'audit_layout_kernel.wasm');
  assert.equal(res1.mode, 'wx-path');
  assert.equal(res1.usedByteFallback, false);
  assert.equal(res1.exports, exportsObj);
  assert.equal(res1.instance.exports, exportsObj);
  assert.equal(res1.module, fakeModule);
  assert.equal(res1.validatedExports, true);
  assert.equal(res1.profile, 'audit-layout-kernel');
  assert.equal(res1.expectedExports.length, 35);
  assert.equal(res1.exportCount, 35);
  assert.deepEqual([...res1.exportNames].sort(), [...AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS].sort());
  assert.equal(res1.hostKind, 'injected');
  assert.equal(res1.hostSource, 'options.host');
  assert.equal(res1.fallbackReason, null);

  // 同步直接 instance
  const directInstance = { exports: exportsObj };
  const syncDirect = makeHost(() => directInstance);
  const res2 = await instantiateWxWasm('k.wasm', { host: syncDirect.host, profile: 'audit-layout-kernel' });
  assert.equal(res2.instance, directInstance);
  assert.equal(res2.exports, exportsObj);
  assert.equal(res2.mode, 'wx-path');

  // Promise 直接 instance
  const asyncDirect = makeHost(async () => directInstance);
  const res3 = await instantiateWxWasm('k.wasm', { host: asyncDirect.host, profile: 'audit-layout-kernel' });
  assert.equal(res3.instance, directInstance);
  assert.equal(res3.exports, exportsObj);

  // Promise { instance }
  const inner = { exports: exportsObj };
  const asyncWrap = makeHost(async () => ({ instance: inner }));
  const res4 = await instantiateWxWasm('k.wasm', { host: asyncWrap.host, profile: 'audit-layout-kernel', imports });
  assert.equal(res4.instance, inner);
  assert.equal(asyncWrap.calls[0][1], imports);

  // 37 导出完整列表（34 个 ABI v2 air_layout_* 导出 + memory + 2 个内部 global）也要能作为 expectedExports 通过
  const fullExports = makeFakeExports(AUDIT_LAYOUT_KERNEL_EXPORTS);
  const fullHost = makeHost(() => ({ instance: { exports: fullExports } }));
  const res5 = await instantiateWxWasm('audit_layout_kernel.wasm', {
    host: fullHost.host,
    profile: 'audit-layout-kernel',
    expectedExports: AUDIT_LAYOUT_KERNEL_EXPORTS,
  });
  assert.equal(res5.exportCount, 37);
  assert.ok(res5.exportNames.includes('__data_end'));
  assert.ok(res5.exportNames.includes('__heap_base'));
  assert.equal(res5.expectedExports.length, 37);
});

test('default host adaptation prefers WXWebAssembly and uses WebAssembly byte mode when only standard host exists', async () => {
  const hadWx = Object.prototype.hasOwnProperty.call(globalThis, 'WXWebAssembly');
  const prevWx = globalThis.WXWebAssembly;
  try {
    const exportsObj = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
    const calls = [];
    globalThis.WXWebAssembly = {
      instantiate(p, i) {
        calls.push([p, i]);
        return { instance: { exports: exportsObj } };
      },
    };
    const res = await instantiateWxWasm('audit_layout_kernel.wasm', { profile: 'audit-layout-kernel' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'audit_layout_kernel.wasm');
    assert.equal(res.hostSource, 'WXWebAssembly');
    assert.equal(res.hostKind, 'wxwebassembly');
    assert.equal(res.mode, 'wx-path');
    assert.equal(res.exports, exportsObj);
  } finally {
    if (hadWx) globalThis.WXWebAssembly = prevWx;
    else delete globalThis.WXWebAssembly;
  }

  // Node 默认无 WXWebAssembly：适配到标准 WebAssembly（字节模式，需显式字节源）
  let readPath = null;
  const res = await instantiateWxWasm('./audit_layout_kernel.wasm', {
    profile: 'audit-layout-kernel',
    readBytes(p) {
      readPath = p;
      return fs.readFileSync(LAYOUT_WASM_PATH);
    },
  });
  assert.equal(readPath, 'audit_layout_kernel.wasm');
  assert.equal(res.hostSource, 'WebAssembly');
  assert.equal(res.hostKind, 'webassembly');
  assert.equal(res.mode, 'bytes');
  assert.equal(res.usedByteFallback, false);
  assert.equal(res.validatedExports, true);
  assert.equal(res.exportCount, 37);
  assert.equal(typeof res.exports.air_layout_relayout, 'function');
  assert.ok(res.exports.memory.buffer.byteLength > 0);

  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', { profile: 'audit-layout-kernel' }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_FALLBACK_UNAVAILABLE',
  );

  // 显式注入非法 host 时 fail-closed，绝不偷偷回落到全局 WebAssembly
  for (const host of [null, {}, { instantiate: 42 }]) {
    await assert.rejects(
      instantiateWxWasm('audit_layout_kernel.wasm', {
        host,
        profile: 'audit-layout-kernel',
        readBytes: () => fs.readFileSync(LAYOUT_WASM_PATH),
      }),
      isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
    );
  }
});

test('no wasm host at all fails with WX_WASM_HOST_UNAVAILABLE', async () => {
  const wasmDesc = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly');
  const hadWx = Object.prototype.hasOwnProperty.call(globalThis, 'WXWebAssembly');
  const prevWx = globalThis.WXWebAssembly;
  try {
    delete globalThis.WXWebAssembly;
    Object.defineProperty(globalThis, 'WebAssembly', { value: undefined, configurable: true, writable: true });
    await assert.rejects(
      instantiateWxWasm('k.wasm', { profile: 'audit-layout-kernel' }),
      isLoaderError('WX_WASM_HOST_UNAVAILABLE'),
    );
  } finally {
    Object.defineProperty(globalThis, 'WebAssembly', wasmDesc);
    if (hadWx) globalThis.WXWebAssembly = prevWx;
    else delete globalThis.WXWebAssembly;
  }
});

test('byte fallback: path failure falls back to arrayBuffer+instantiate via fetch or readBytes', async () => {
  const layoutExports = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  const imports = { env: {} };
  const fakeBytes = Uint8Array.from([0, 97, 115, 109]).buffer;

  // (a) 同步抛错的 path host + 非标准 wx fetch 响应（无 ok/status）+ 注入 byteHost
  const pathHost = makeHost(() => {
    throw new Error('WXWebAssembly.instantiate: only support file type .wasm or .wasm.br');
  });
  const fetchCalls = [];
  let arrayBufferCalls = 0;
  const byteCalls = [];
  const byteHost = {
    instantiate(buf, imp) {
      byteCalls.push([buf, imp]);
      return { instance: { exports: layoutExports } };
    },
  };
  const res = await instantiateWxWasm('./audit_layout_kernel.wasm', {
    host: pathHost.host,
    profile: 'audit-layout-kernel',
    imports,
    fetch: async (p) => {
      fetchCalls.push(p);
      return { arrayBuffer: async () => { arrayBufferCalls += 1; return fakeBytes; } };
    },
    byteHost,
  });
  assert.equal(pathHost.calls.length, 1);
  assert.equal(pathHost.calls[0][0], 'audit_layout_kernel.wasm');
  assert.deepEqual(fetchCalls, ['audit_layout_kernel.wasm']);
  assert.equal(arrayBufferCalls, 1);
  assert.equal(byteCalls.length, 1);
  assert.equal(byteCalls[0][0], fakeBytes);
  assert.equal(byteCalls[0][1], imports);
  assert.equal(res.mode, 'bytes-fallback');
  assert.equal(res.usedByteFallback, true);
  assert.equal(res.hostSource, 'options.byteHost');
  assert.equal(res.hostKind, 'injected');
  assert.equal(res.exports, layoutExports);
  assert.equal(res.validatedExports, true);
  assert.match(res.fallbackReason, /only support file type/);

  // (b) Promise reject 的 path host + readBytes（Uint8Array）+ 直接 instance 的 byteHost
  const readPaths = [];
  const byteInputs = [];
  const bytesView = new Uint8Array([1, 2, 3, 4]);
  const directByteHost = {
    instantiate(buf) {
      byteInputs.push(buf);
      return { exports: layoutExports };
    },
  };
  const res2 = await instantiateWxWasm('audit_layout_kernel.wasm', {
    host: { instantiate: async () => { throw new Error('path mode unsupported'); } },
    profile: 'audit-layout-kernel',
    readBytes(p) {
      readPaths.push(p);
      return bytesView;
    },
    byteHost: directByteHost,
  });
  assert.deepEqual(readPaths, ['audit_layout_kernel.wasm']);
  assert.equal(byteInputs[0], bytesView);
  assert.equal(res2.mode, 'bytes-fallback');
  assert.equal(res2.instance.exports, layoutExports);

  // (c) 真实回退：假 path host 失败 + 真实字体 wasm 字节 + 真实 WebAssembly.instantiate
  const res3 = await instantiateWxWasm('audit_font_shaper.wasm', {
    host: { instantiate: () => Promise.reject(new Error('only support file type')) },
    profile: 'audit-font-shaper',
    readBytes: () => fs.readFileSync(FONT_WASM_PATH),
  });
  assert.equal(res3.mode, 'bytes-fallback');
  assert.equal(res3.usedByteFallback, true);
  assert.equal(res3.hostSource, 'WebAssembly');
  assert.equal(res3.hostKind, 'webassembly');
  assert.equal(res3.exportCount, 18);
  assert.equal(typeof res3.exports.fs_parse_face, 'function');
  assert.equal(res3.validatedExports, true);

  // (d) options.bytes 优先于 readBytes/fetch（后者不得被调用）
  let otherSourcesCalled = 0;
  const byteInputs2 = [];
  const res4 = await instantiateWxWasm('k.wasm', {
    host: pathHost.host,
    profile: 'audit-layout-kernel',
    bytes: fakeBytes,
    readBytes: () => { otherSourcesCalled += 1; return fakeBytes; },
    fetch: () => { otherSourcesCalled += 1; return { arrayBuffer: async () => fakeBytes }; },
    byteHost: {
      instantiate(buf) {
        byteInputs2.push(buf);
        return { instance: { exports: layoutExports } };
      },
    },
  });
  assert.equal(otherSourcesCalled, 0);
  assert.equal(byteInputs2[0], fakeBytes);
  assert.equal(res4.mode, 'bytes-fallback');

  // (e) 标准 WebAssembly-like 宿主（Module/Instance/Memory 齐全）自动走字节主模式
  const fakeWaCalls = [];
  const fakeWa = {
    Module: function FakeModule() {},
    Instance: function FakeInstance() {},
    Memory: function FakeMemory() {},
    instantiate(buf, imp) {
      fakeWaCalls.push([buf, imp]);
      return { instance: { exports: layoutExports } };
    },
  };
  const res5 = await instantiateWxWasm('k.wasm', { host: fakeWa, profile: 'audit-layout-kernel', bytes: bytesView });
  assert.equal(fakeWaCalls.length, 1);
  assert.equal(fakeWaCalls[0][0], bytesView);
  assert.equal(res5.mode, 'bytes');
  assert.equal(res5.usedByteFallback, false);
  assert.equal(res5.hostKind, 'webassembly');
});

test('byte fallback failure modes are explicit and never fake success', async () => {
  const rejecting = { instantiate: () => { throw new Error('only support file type'); } };

  // 无字节源：路径失败直接 INSTANTIATE_FAILED（不假装进过 fallback）
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, profile: 'audit-layout-kernel' }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED'
      && e.errCode === 'WX_WASM_INSTANTIATE_FAILED' && e.cause instanceof Error
      && /only support file type/.test(e.cause.message) && e.path === 'k.wasm',
  );

  // allowByteFallback=false：即使有字节源也不调用 readBytes
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('k.wasm', {
      host: rejecting,
      profile: 'audit-layout-kernel',
      allowByteFallback: false,
      readBytes: () => { readCalls += 1; return fs.readFileSync(LAYOUT_WASM_PATH); },
    }),
    isLoaderError('WX_WASM_INSTANTIATE_FAILED'),
  );
  assert.equal(readCalls, 0);

  // 显式非法 byteHost → FALLBACK_UNAVAILABLE（带 primaryError）
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, readBytes: () => new Uint8Array(1), byteHost: {} }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_FALLBACK_UNAVAILABLE'
      && e.primaryError && e.primaryError.code === 'WX_WASM_INSTANTIATE_FAILED',
  );

  // 垃圾字节源 → FALLBACK_FAILED（真实 WebAssembly.instantiate 拒绝），保留 cause/primaryError
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, readBytes: () => new Uint8Array([1, 2, 3]) }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_FALLBACK_FAILED'
      && e.cause instanceof Error && e.primaryError && e.primaryError.code === 'WX_WASM_INSTANTIATE_FAILED'
      && e.path === 'k.wasm',
  );

  // fetch 抛错 / 响应缺 arrayBuffer() / arrayBuffer 返回非字节 → FALLBACK_FAILED
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, fetch: async () => { throw new Error('network down'); } }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED' && /network down/.test(e.message),
  );
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, fetch: async () => ({ ok: true }) }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED' && /arrayBuffer/.test(e.message),
  );
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, fetch: async () => ({ arrayBuffer: async () => 'not bytes' }) }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED',
  );
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: rejecting, readBytes: () => 'nope' }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED',
  );
  await assert.rejects(
    instantiateWxWasm('k.wasm', {
      host: rejecting,
      bytes: new Uint8Array([0]),
      byteHost: { instantiate: async () => { throw new Error('bad bytes'); } },
    }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED' && /bad bytes/.test(e.message),
  );

  // 字节主模式：缺字节源 → FALLBACK_UNAVAILABLE；字节 instantiate 抛错 → FALLBACK_FAILED
  const fakeWa = {
    Module: function FakeModule() {},
    Instance: function FakeInstance() {},
    Memory: function FakeMemory() {},
    instantiate: () => { throw new Error('primary bytes boom'); },
  };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: fakeWa, profile: 'audit-layout-kernel' }),
    isLoaderError('WX_WASM_FALLBACK_UNAVAILABLE'),
  );
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: fakeWa, readBytes: () => new Uint8Array([0, 97, 115, 109]) }),
    (e) => e.code === 'WX_WASM_FALLBACK_FAILED' && /primary bytes boom/.test(e.message),
  );
});

test('export validation fails closed on missing or wrong-type exports and never falls back', async () => {
  const missingStep = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  delete missingStep.air_layout_relayout;
  const ctx = makeHost(() => ({ instance: { exports: missingStep } }));
  let readCalls = 0;
  await assert.rejects(
    instantiateWxWasm('audit_layout_kernel.wasm', {
      host: ctx.host,
      profile: 'audit-layout-kernel',
      readBytes: () => { readCalls += 1; return new Uint8Array([0]); },
    }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS'
      && Array.isArray(e.missing) && e.missing.includes('air_layout_relayout') && e.path === 'audit_layout_kernel.wasm',
  );
  assert.equal(ctx.calls.length, 1);
  assert.equal(readCalls, 0, 'ABI failure must not be masked by byte fallback');

  const missingFont = makeFakeExports(AUDIT_FONT_SHAPER_REQUIRED_EXPORTS);
  delete missingFont.fs_parse_face;
  await assert.rejects(
    instantiateWxWasm('audit_font_shaper.wasm', {
      host: { instantiate: () => ({ instance: { exports: missingFont } }) },
      profile: 'audit-font-shaper',
    }),
    (e) => e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('fs_parse_face'),
  );

  const wrongType = { ...makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS), air_layout_relayout: 123 };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: wrongType }) }, profile: 'audit-layout-kernel' }),
    (e) => e.code === 'WX_WASM_EXPORTS_INVALID' && e.invalid.some((x) => x.name === 'air_layout_relayout'),
  );

  const badMemory = { ...makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS), memory: {} };
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: badMemory }) }, profile: 'audit-layout-kernel' }),
    (e) => e.code === 'WX_WASM_EXPORTS_INVALID' && e.invalid.some((x) => x.name === 'memory'),
  );

  const noMemory = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  delete noMemory.memory;
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => ({ exports: noMemory }) }, profile: 'audit-layout-kernel' }),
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
  const exportsObj = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
  assert.equal(validateWasmExports(exportsObj, { profile: 'audit-layout-kernel' }), exportsObj);
  assert.equal(validateWasmExports({ exports: exportsObj }, { profile: 'audit-layout-kernel' }), exportsObj);
  assert.equal(validateWasmExports({ instance: { exports: exportsObj } }, { profile: 'audit-layout-kernel' }), exportsObj);
  assert.equal(validateWasmExports(exportsObj), exportsObj);

  assert.throws(() => validateWasmExports(null, { profile: 'audit-layout-kernel' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports('not-object', { profile: 'audit-layout-kernel' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports([], { profile: 'audit-layout-kernel' }), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports(null), isLoaderError('WX_WASM_EXPORTS_INVALID'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: [] }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: 'air_layout_relayout' }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { expectedExports: ['air_layout_relayout', ''] }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(() => validateWasmExports(exportsObj, { profile: 'nope' }), isLoaderError('WX_WASM_INVALID_OPTIONS'));
  assert.throws(
    () => validateWasmExports(exportsObj, { profile: 'audit-layout-kernel', expectedExports: ['not_there'] }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_MISSING_EXPORTS' && e.missing.includes('not_there'),
  );
  assert.throws(() => validateWasmExports(exportsObj, null), TypeError);
});

test('instantiateWxWasm validates options, host results, and error class shape fail-closed', async () => {
  const exportsObj = makeFakeExports(AUDIT_LAYOUT_KERNEL_REQUIRED_EXPORTS);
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
    [{ host: okHost, mode: 'bogus' }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, imports: [] }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, imports: null }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, readBytes: 'no' }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, fetch: 1 }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, bytes: 'not-bytes' }, 'WX_WASM_INVALID_OPTIONS'],
    [{ host: okHost, allowByteFallback: 'yes' }, 'WX_WASM_INVALID_OPTIONS'],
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
      instantiateWxWasm('k.wasm', { host: { instantiate: () => bad }, profile: 'audit-layout-kernel' }),
      (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INVALID_RESULT' && e.path === 'k.wasm',
      `expected WX_WASM_INVALID_RESULT for ${JSON.stringify(bad)}`,
    );
  }

  // host 同步抛错 / Promise 拒绝 → INSTANTIATE_FAILED，保留 cause
  const boom = new Error('boom');
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: () => { throw boom; } }, profile: 'audit-layout-kernel' }),
    (e) => e instanceof WxWasmLoaderError && e.code === 'WX_WASM_INSTANTIATE_FAILED' && e.cause === boom && /boom/.test(e.message),
  );
  const rejected = new Error('rejected');
  await assert.rejects(
    instantiateWxWasm('k.wasm', { host: { instantiate: async () => { throw rejected; } }, profile: 'audit-layout-kernel' }),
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

  assert.equal(indexExports.instantiateWxWasm, instantiateWxWasm);
  assert.equal(indexExports.cleanPackageWasmPath, cleanPackageWasmPath);
  assert.equal(indexExports.validateWasmExports, validateWasmExports);
  assert.equal(indexExports.WX_WASM_ERROR_CODES, WX_WASM_ERROR_CODES);
  assert.equal(indexExports.WxWasmLoaderError, WxWasmLoaderError);
  assert.equal(indexExports.AUDIT_LAYOUT_KERNEL_EXPORTS, AUDIT_LAYOUT_KERNEL_EXPORTS);
  assert.equal(indexExports.AUDIT_FONT_SHAPER_EXPORTS, AUDIT_FONT_SHAPER_EXPORTS);
  assert.equal(indexExports.WASM_EXPORT_PROFILES, WASM_EXPORT_PROFILES);
});
