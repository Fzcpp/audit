// M1459/M324: wx canonical AirFontShaper 桥单测（L1-static-host-shim 口径）。
// createWxFontShaper 只消费调用方预注入的、经 audit-core profile 校验的统一核心
// 导出表（coreExports）；自身不再加载 wasm，也不导出 createWxFontMetricsProvider。
// 单测直接实例化 committed dist-v5 audit_core.wasm（M446 默认核心）并注入真实导出表，使 profile
// 校验 + canonical createFontShaper/createFontMetricsProvider 全链路在纯 Node 下
// 真实运行；不启动模拟器、不启浏览器。
// 字体面用纯 JS 合成最小合法 TTF（与 air-font/font-shaper.test.mjs 同口径）
// 并在系统字体可用时额外验证真实 .ttf 度量（无系统字体时只跳过该块）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as wxAirFontModule from '../../src/platform/wx/wx-air-font.mjs';
import {
  WX_AIR_FONT_CORE_PACKAGE_PATH,
  WX_AIR_FONT_CORE_PROFILE,
  WX_AIR_FONT_ERROR_CODES,
  WX_AIR_FONT_SCHEMA_VERSION,
  WxAirFontError,
  buildWxFontMetricsDefaults,
  createWxFontShaper,
} from '../../src/platform/wx/wx-air-font.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  AUDIT_CORE_V5_EXPORTS,
  AUDIT_CORE_V5_REQUIRED_EXPORTS,
  WASM_EXPORT_PROFILES,
  WxWasmLoaderError,
  instantiateWxWasm,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');
const CORE_WASM_MODULE = new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH));
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(CORE_WASM_MODULE).length;
const SRC_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-font.mjs');

function readCoreWasmBytes() {
  const buf = fs.readFileSync(CORE_WASM_PATH);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

// Fresh core instance per test: the persistent core keeps per-session state.
function freshCoreExports() {
  return new WebAssembly.Instance(CORE_WASM_MODULE, {}).exports;
}

// 纯 JS 最小合法 TrueType：A(65)->glyph1 adv=600, V(86)->glyph2 adv=620,
// 中(U+4E00)->glyph3 adv=1000；upem=1000, ascent=800, descent=-200。
function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushU16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
  });

  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

const isAirFontError = (code) => (e) => e instanceof WxAirFontError && e.code === code && e.errCode === code;
const isLoaderError = (code) => (e) => e instanceof WxWasmLoaderError && e.code === code && e.errCode === code;

test('happy path: preloaded committed dist-v5 coreExports yields genuine AirFontShaper from the unified core namespace', async () => {
  assert.equal(WX_AIR_FONT_SCHEMA_VERSION, 'audit-wx-air-font/1');
  // M186/M223/M232/M256/M386/M446: the unified audit-core family profile (ABI 4 =
  // 194 required / 196 allowed, ABI 5 = 240 required / 242 allowed; probe-selected)
  // is the only font wasm profile.
  assert.equal(WX_AIR_FONT_CORE_PROFILE, 'audit-core');
  assert.equal(WX_AIR_FONT_CORE_PACKAGE_PATH, 'audit-wasm/audit_core.wasm');
  assert.equal(WASM_EXPORT_PROFILES[WX_AIR_FONT_CORE_PROFILE].expectedExportCount, AUDIT_CORE_EXPORTS.length);
  assert.deepEqual(Object.keys(WASM_EXPORT_PROFILES), ['audit-core', 'audit-core-v5']);
  assert.equal(typeof wxAirFontModule.createWxFontMetricsProvider, 'undefined', 'retired convenience provider must not be exported');
  assert.equal(
    Object.prototype.hasOwnProperty.call(WX_AIR_FONT_ERROR_CODES, 'LEGACY_PROFILE_UNSUPPORTED'),
    false,
    'legacy profile error code is retired (C1)',
  );

  const result = await createWxFontShaper({ coreExports: freshCoreExports() });

  assert.equal(result.profile, 'audit-core');
  assert.equal(WASM_EXPORT_PROFILES['audit-core-v5'].expectedExportCount, AUDIT_CORE_V5_EXPORTS.length);
  assert.equal(result.exportCount, CORE_WASM_EXPORT_COUNT, 'committed dist-v5 unified core export count');
  for (const field of ['path', 'mode', 'hostKind', 'hostSource', 'usedByteFallback', 'usedBrFallback']) {
    assert.equal(Object.prototype.hasOwnProperty.call(result, field), false, `preloaded-only result must not carry loader provenance field ${field}`);
  }
  const wasmExportNames = Object.keys(result.wasmExports);
  for (const name of AUDIT_CORE_V5_REQUIRED_EXPORTS) assert.ok(wasmExportNames.includes(name), 'committed core carries required export ' + name);
  for (const name of wasmExportNames) assert.ok(AUDIT_CORE_V5_EXPORTS.includes(name), 'committed core export ' + name + ' is inside the pinned allowed surface');
  assert.equal(typeof result.wasmExports.fs_parse_face, 'function');
  assert.equal(typeof result.wasmExports.fs_advance_of, 'function');
  assert.equal(typeof result.wasmExports.air_core_abi_version, 'function');
  assert.ok(result.wasmExports.memory.buffer.byteLength > 0);

  assert.ok(result.shaper instanceof AirFontShaper, 'shaper must be a genuine canonical AirFontShaper');
  assert.equal(result.shaper.constructor.name, 'AirFontShaper');
  assert.equal(typeof result.shaper.openFace, 'function');
  assert.equal(typeof result.shaper.getAdvance, 'function');
  assert.equal(typeof result.shaper.getKern, 'function');
  assert.equal(typeof result.shaper.getMetrics, 'function');
  assert.equal(result.shaper.adapter.mode, 'unified-core', 'canonical adapter consumes the full validated ABI v5 core exports directly');
  assert.equal(result.shaper.adapter.coreAbiVersion, 5);
  assert.equal(result.shaper.adapter.capabilities, 0x3fffffe);
  assert.equal(result.shaper.exports, result.wasmExports);
  assert.equal(result.shaper.adapter.exports, result.wasmExports);
  assert.equal(result.wasmExports.air_core_abi_version(), 5);
  assert.equal(result.wasmExports.air_core_capabilities(), 0x3fffffe);

  const provider = result.fontMetricsProvider;
  assert.ok(provider && typeof provider === 'object');
  assert.equal(typeof provider.getAdvance, 'function');
  assert.equal(typeof provider.getKern, 'function');
  assert.equal(typeof provider.getMetrics, 'function');
  assert.deepEqual(result.openedFaces, []);

  result.shaper.dispose();

  // M324 C1: the retired standalone profile name is rejected by the generic profile lock.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: freshCoreExports(), profile: 'audit-font-shaper' }),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /audit-core/.test(e.message),
  );
});

test('synthetic face: provider advances match direct shaper calls exactly (no guessed fallback)', async () => {
  const faceBytes = buildTestTtf();
  const { shaper, fontMetricsProvider: provider, openedFaces } = await createWxFontShaper({
    coreExports: freshCoreExports(),
    faces: { TestSans: faceBytes },
    defaults: { sizePx: 20 },
  });

  assert.equal(openedFaces.length, 1);
  assert.equal(openedFaces[0].family, 'TestSans');
  assert.equal(openedFaces[0].unitsPerEm, 1000);
  assert.equal(openedFaces[0].sizePx, 16, 'openFace default size is canonical 16px; defaults.sizePx only steers the provider closure');

  // 20px 下 A=600->12, V=620->12.4, 中=1000->20；kern(A,V)=-50 units->-1px
  const face = { family: 'TestSans', sizePx: 20 };
  for (const [cp, expected] of [[65, 12], [86, 12.4], [0x4e00, 20]]) {
    const viaProvider = provider.getAdvance(face, cp);
    const viaShaper = shaper.getAdvance(face, cp);
    assert.ok(Number.isFinite(viaProvider) && viaProvider > 0, `advance for U+${cp.toString(16)} must be finite and > 0`);
    assert.ok(Math.abs(viaProvider - expected) < 1e-3, `provider advance must match synthetic hmtx (${expected})`);
    assert.ok(Math.abs(viaProvider - viaShaper) <= 1e-3, 'provider must match direct shaper advance within 1e-3 (exact same path)');
  }
  assert.ok(Math.abs(provider.getKern(face, 65, 86) - (-1)) < 1e-3);

  const metrics = provider.getMetrics(face);
  assert.equal(metrics.unitsPerEm, 1000);
  assert.ok(Math.abs(metrics.ascent - 16) < 1e-3);
  assert.ok(Math.abs(metrics.descent - 4) < 1e-3);

  assert.throws(
    () => provider.getAdvance({ family: 'NoSuchFamily', sizePx: 20 }, 65),
    (e) => e && e.code === 'FACE_NOT_FOUND',
    'unregistered family must fail closed, never fall back to a guessed advance',
  );

  shaper.dispose();
});

test('faces map forms: Map and descriptor array also register faces', async () => {
  const { shaper, fontMetricsProvider: provider } = await createWxFontShaper({
    coreExports: freshCoreExports(),
    faces: new Map([['MapSans', buildTestTtf()]]),
    defaults: { sizePx: 16 },
  });
  assert.ok(Math.abs(provider.getAdvance({ family: 'MapSans', sizePx: 16 }, 65) - 9.6) < 1e-3);
  shaper.dispose();

  const second = await createWxFontShaper({
    coreExports: freshCoreExports(),
    faces: [{ family: 'ArraySans', bytes: buildTestTtf(), fontSizePx: 10 }],
  });
  assert.ok(Math.abs(second.fontMetricsProvider.getAdvance({ family: 'ArraySans', sizePx: 10 }, 0x4e00) - 10) < 1e-3);
  second.shaper.dispose();

  // 单 face 便捷面 options.fontBytes 顶层指定 family（与 Web font-engine openFace 同形态）
  const third = await createWxFontShaper({
    coreExports: freshCoreExports(),
    fontBytes: buildTestTtf(),
    family: 'SingleSans',
    fontSizePx: 20,
  });
  assert.equal(third.openedFaces[0].family, 'SingleSans');
  assert.ok(Math.abs(third.fontMetricsProvider.getAdvance({ family: 'SingleSans', sizePx: 20 }, 86) - 12.4) < 1e-3);
  third.shaper.dispose();
});

test('real system font face (when available): provider matches shaper on ASCII and CJK', async (t) => {
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/calibri.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ];
  const fontPath = candidates.find((p) => fs.existsSync(p));
  if (!fontPath) {
    t.skip('no system .ttf face available on this host; synthetic-face block already covers the measuring path');
    return;
  }

  const raw = fs.readFileSync(fontPath);
  const faceBytes = new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  const { shaper, fontMetricsProvider: provider, openedFaces } = await createWxFontShaper({
    coreExports: freshCoreExports(),
    faces: { SystemSans: faceBytes },
    defaults: { sizePx: 16 },
  });
  assert.equal(openedFaces.length, 1);
  assert.equal(openedFaces[0].family, 'SystemSans');
  assert.ok(openedFaces[0].unitsPerEm > 0);

  const face = { family: 'SystemSans', sizePx: 16 };
  for (const ch of ['A', 'B', 'C', 'H', 'e', 'l', 'o', '中']) {
    const cp = ch.codePointAt(0);
    const viaProvider = provider.getAdvance(face, cp);
    const viaShaper = shaper.getAdvance(face, cp);
    assert.ok(Number.isFinite(viaProvider), `advance for ${JSON.stringify(ch)} must be finite`);
    assert.ok(Math.abs(viaProvider - viaShaper) <= 1e-3, 'provider must match direct shaper advance within 1e-3');
    if (ch !== '中') {
      assert.ok(viaProvider > 0, `advance for ASCII ${JSON.stringify(ch)} must be > 0`);
    }
  }
  // "ABC" / "Hello" 串行求和一致性（provider 与 shaper 逐字同口径）
  let providerSum = 0;
  let shaperSum = 0;
  for (const ch of 'ABCHello') {
    providerSum += provider.getAdvance(face, ch.codePointAt(0));
    shaperSum += shaper.getAdvance(face, ch.codePointAt(0));
  }
  assert.ok(providerSum > 0);
  assert.ok(Math.abs(providerSum - shaperSum) <= 1e-3);

  const metrics = provider.getMetrics(face);
  assert.ok(metrics.unitsPerEm > 0);
  assert.ok(Number.isFinite(metrics.ascent) && metrics.ascent > 0);
  assert.ok(Number.isFinite(metrics.descent) && metrics.descent >= 0);

  shaper.dispose();
});

test('failure paths: missing coreExports, self-load conflicts, and missing fs_* exports fail closed', async () => {
  // (a) self-load retired: without coreExports the bridge fails closed and never touches a wasm host.
  let hostCalls = 0;
  const throwingWx = {
    WXWebAssembly: {
      instantiate() { hostCalls += 1; throw new Error('mock WXWebAssembly boom'); },
    },
  };
  await assert.rejects(
    () => createWxFontShaper({ wx: throwingWx }),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /coreExports/.test(e.message),
  );
  await assert.rejects(
    () => createWxFontShaper({ bytes: readCoreWasmBytes() }),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /coreExports/.test(e.message),
  );
  await assert.rejects(
    () => createWxFontShaper({ packagePath: 'audit-wasm/audit_core.wasm' }),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /coreExports/.test(e.message),
  );
  assert.equal(hostCalls, 0, 'retired self-load branch must never touch a wasm host');

  // coreExports cannot be combined with retired loader sources.
  for (const extra of [
    { packagePath: 'audit-wasm/audit_core.wasm' },
    { bytes: readCoreWasmBytes() },
    { wasmBytes: readCoreWasmBytes() },
  ]) {
    await assert.rejects(
      () => createWxFontShaper({ coreExports: freshCoreExports(), ...extra }),
      isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
      `coreExports + ${Object.keys(extra)[0]} must be rejected`,
    );
  }

  // (b) core exports missing fs_parse_face -> profile validation MISSING_EXPORTS, never masked
  const missingExports = { memory: { buffer: new ArrayBuffer(64) } };
  for (const name of [
    'fs_input_capacity', 'fs_input_ensure_capacity', 'fs_input_ptr', 'fs_units_per_em',
    'fs_font_hash', 'fs_ascender_px', 'fs_descender_px', 'fs_line_height_px',
    'fs_advance_of', 'fs_kern_of', 'fs_output_ptr', 'fs_fill_advances', 'fs_check_shaping',
  ]) {
    missingExports[name] = () => 0;
  }
  await assert.rejects(
    () => createWxFontShaper({ coreExports: missingExports }),
    (e) => isLoaderError('WX_WASM_MISSING_EXPORTS')(e) && Array.isArray(e.missing) && e.missing.includes('fs_parse_face'),
  );

  // (c) null/non-object coreExports fails closed before any wrapper work.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: null }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
  );
  for (const badCore of [42, 'nope', [], true]) {
    await assert.rejects(
      () => createWxFontShaper({ coreExports: badCore }),
      isLoaderError('WX_WASM_EXPORTS_INVALID'),
      `coreExports ${JSON.stringify(badCore)} must be rejected`,
    );
  }

  // (d) options object not mutated (frozen options incl. frozen faces/defaults)
  const frozenOpts = Object.freeze({
    coreExports: freshCoreExports(),
    faces: Object.freeze({ TestSans: buildTestTtf() }),
    defaults: Object.freeze({ sizePx: 20 }),
  });
  const frozen = await createWxFontShaper(frozenOpts);
  assert.ok(Math.abs(frozen.fontMetricsProvider.getAdvance({ family: 'TestSans', sizePx: 20 }, 65) - 12) < 1e-3);
  frozen.shaper.dispose();
});

test('option validation: profile lock, coreExports requirement, host inertness, faces shape, defaults shape, fontShaperOptions conflicts', async () => {
  const core = () => freshCoreExports();

  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), profile: 'audit-layout-kernel' }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
  );
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), profile: 'audit-font-shaper' }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
  );
  await assert.rejects(
    () => createWxFontShaper({}),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /coreExports/.test(e.message),
  );
  await assert.rejects(
    () => createWxFontShaper(),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && /coreExports/.test(e.message),
  );
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), fontShaperOptions: 'nope' }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
  );
  for (const key of ['adapter', 'exports', 'instance', 'shaperSource', 'wasmBytes', 'WebAssemblyModule', 'WebAssembly', 'instantiate']) {
    await assert.rejects(
      () => createWxFontShaper({ coreExports: core(), fontShaperOptions: { [key]: {} } }),
      (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS)(e) && e.message.includes(JSON.stringify(key)),
      `fontShaperOptions.${key} must be rejected`,
    );
  }
  const withCacheLimit = await createWxFontShaper({ coreExports: core(), fontShaperOptions: { metricsCacheLimit: 8 } });
  assert.equal(withCacheLimit.shaper.metricsCacheLimit, 8, 'non-conflicting fontShaperOptions still pass through');
  withCacheLimit.shaper.dispose();

  // Retired host/loader options are inert once coreExports is preloaded (wx-air-boot still passes wx).
  const inert = await createWxFontShaper({
    coreExports: core(),
    wx: 42,
    hostKind: 'bogus',
    instantiateWxWasmFn: 'nope',
    byteHost: {},
  });
  assert.equal(inert.profile, 'audit-core');
  inert.shaper.dispose();

  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), faces: { Bad: 'not-bytes' } }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_FACES),
  );
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), faces: { Empty: new Uint8Array(0) } }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_FACES),
  );
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), faces: [{ bytes: buildTestTtf(), family: '' }] }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_FACES),
  );
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), faces: 42 }),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_FACES),
  );

  // 非法 face 字节（可达 wasm 但 openFace 解析失败）-> FACE_OPEN_FAILED 且保留 cause
  await assert.rejects(
    () => createWxFontShaper({ coreExports: core(), faces: { Junk: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) } }),
    (e) => isAirFontError(WX_AIR_FONT_ERROR_CODES.FACE_OPEN_FAILED)(e) && e.family === 'Junk' && e.cause instanceof Error,
  );

  // buildWxFontMetricsDefaults 纯函数口径
  assert.deepEqual(buildWxFontMetricsDefaults(), {});
  assert.deepEqual(
    buildWxFontMetricsDefaults({ sizePx: 18, defaults: { family: 'TestSans', fallbackFamilies: ['Fallback'] } }),
    { sizePx: 18, family: 'TestSans', fallbackFamilies: ['Fallback'] },
  );
  assert.throws(() => buildWxFontMetricsDefaults({ defaults: { sizePx: -1 } }), isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS));
  assert.throws(() => buildWxFontMetricsDefaults({ defaults: { family: ' ' } }), isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS));
  await assert.rejects(
    () => createWxFontShaper(null),
    isAirFontError(WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS),
  );
});

test('module hygiene: zero node imports, no eval/Function, no second font pipeline, no self-load, LF only', () => {
  const raw = fs.readFileSync(SRC_PATH, 'utf8');
  assert.equal(raw.includes('\r'), false, 'source must be pure LF');
  assert.equal(/(?:\bfrom|\bimport)\s*\(?\s*['"]node:/.test(raw), false, 'no node: imports in wx runtime module');
  assert.equal(/(?:[^\w$.]|^)eval\s*\(/.test(raw), false, 'no eval(');
  assert.equal(/\bnew\s+Function\b/.test(raw), false, 'no new Function');
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(raw), false, 'no TextEncoder/TextDecoder hard dependency');
  assert.equal(/\bfont-shaper-rs\b/.test(raw), false, 'no second shaper wrapper reference');
  assert.equal(/\b0\.5\s*\*\s*(?:sizePx|fontSizePx|defaultSizePx|spec\.sizePx)\b/.test(raw), false, 'no hardcoded size-based guessed advance');
  assert.equal(/\bsizePx\s*\*\s*0\.5\b|\bspec\.sizePx\s*\*\s*0\.5\b/.test(raw), false, 'no hardcoded size-based guessed advance (variant)');
  assert.ok(raw.includes("from '../../air-font/font-shaper.mjs'"), 'must use the canonical AirFontShaper wrapper');
  assert.ok(raw.includes("from '../../air-font/font-core-adapter.mjs'"), 'must wire the canonical fs_* adapter');
  assert.ok(raw.includes("from './wx-wasm-loader.mjs'"), 'must validate exports through the wx-wasm-loader helpers');
  assert.ok(raw.includes("'audit-core'"), 'must pin the unified audit-core profile');
  assert.equal(raw.includes('audit-font-shaper'), false, 'retired legacy profile name must be gone (C1)');
  assert.ok(raw.includes('validateWasmExports'), 'must validate preloaded wasm exports');
  assert.ok(raw.includes('verifyCoreWasmAbi'), 'must enforce the core ABI 4/5 contract');
  assert.equal(raw.includes('loadWxCoreWasm'), false, 'must not self-load wasm; coreExports are preloaded by the caller (C2)');
  assert.equal(raw.includes('cleanPackageWasmPath'), false, 'must not carry loader path handling (C2)');
  assert.equal(raw.includes('extractWasmExports'), false, 'must consume coreExports directly without shape tolerance (C4)');
  assert.equal(raw.includes('LOADER_PASSTHROUGH_KEYS'), false, 'loader passthrough list is retired (C3)');
  assert.equal(raw.includes('createWxFontMetricsProvider'), false, 'retired convenience provider must be gone (C2)');
  assert.equal(raw.includes('instantiateWxWasmFn'), false, 'self-load injection seam is retired (C2)');
  assert.equal(raw.includes('selectCoreNamespaceExports'), false, 'must not project the fs_* namespace; the canonical adapter consumes the full validated core exports');
  assert.equal(raw.includes('fontNamespaceExports'), false, 'no projected font namespace surface');
});



test('M223/M329 loader cross-check: the retired standalone profile is rejected; the unified core profile passes on committed dist via an injected path host', async () => {
  // M329/M336: readBytes/byte fallback are retired; host injection is the only
  // loader seam. The retired standalone profile is rejected before any host call.
  let hostCalls = 0;
  await assert.rejects(
    () => instantiateWxWasm('audit-wasm/audit_font_shaper.wasm', {
      profile: 'audit-font-shaper',
      host: {
        instantiate() {
          hostCalls += 1;
          throw new Error('must not instantiate a retired standalone kernel');
        },
      },
    }),
    isLoaderError('WX_WASM_INVALID_OPTIONS'),
  );
  assert.equal(hostCalls, 0, 'retired profile is rejected before any host instantiate');

  const coreBytes = readCoreWasmBytes();
  const loaded = [];
  const host = {
    instantiate(packagePath, imports) {
      loaded.push(packagePath);
      if (packagePath !== 'audit-wasm/audit_core.wasm') {
        return Promise.reject(new Error(`unexpected package path ${packagePath}`));
      }
      return WebAssembly.instantiate(coreBytes, imports || {});
    },
  };
  const res = await instantiateWxWasm('audit-wasm/audit_core.wasm', {
    host,
    profile: 'audit-core',
  });
  assert.deepEqual(loaded, ['audit-wasm/audit_core.wasm']);
  assert.equal(res.profile, 'audit-core-v5');
  assert.equal(res.exportCount, CORE_WASM_EXPORT_COUNT);
  assert.equal(res.validatedExports, true);
  assert.equal(res.hostSource, 'options.host');
  assert.equal(res.hostKind, 'injected');
});

test('M232/M256/M386/M446 P1 preloaded coreExports enforces the core ABI v5 / capability contract fail-closed', async () => {
  const realExports = freshCoreExports();
  const ok = await createWxFontShaper({ coreExports: realExports });
  assert.ok(ok.shaper instanceof AirFontShaper);
  ok.shaper.dispose();

  // Wrong core ABI version (v1/v2/v3 retired) fails closed on the preloaded path.
  // Use the ABI v4-shaped export surface so the wrong-version probe (not the
  // v5 strict surface check) is what rejects.
  const v4Shape = {};
  for (const name of AUDIT_CORE_EXPORTS) {
    if (name === 'memory') v4Shape.memory = { buffer: new ArrayBuffer(64) };
    else if (name.startsWith('__')) v4Shape[name] = 0;
    else v4Shape[name] = () => 0;
  }
  for (const wrongVersion of [1, 2, 3]) {
    await assert.rejects(
      () => createWxFontShaper({ coreExports: { ...v4Shape, air_core_abi_version: () => wrongVersion, air_core_capabilities: () => 0x7ffe } }),
      isLoaderError('WX_WASM_CORE_ABI_INVALID'),
    );
  }
  // Missing FONT capability bit (0x10) fails closed.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: { ...realExports, air_core_capabilities: () => 0x7ffe & ~0x10 } }),
    isLoaderError('WX_WASM_CORE_ABI_INVALID'),
  );
  // Missing HIT_TEST capability bit (0x100) fails closed.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: { ...realExports, air_core_capabilities: () => 0x7ffe & ~0x100 } }),
    isLoaderError('WX_WASM_CORE_ABI_INVALID'),
  );
  // Missing ARENA_HANDOFF capability bit (0x1000) fails closed.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: { ...realExports, air_core_capabilities: () => 0x7ffe & ~0x1000 } }),
    isLoaderError('WX_WASM_CORE_ABI_INVALID'),
  );
  // Legacy v2 capability mask (0xffe) fails closed.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: { ...realExports, air_core_capabilities: () => 0xffe } }),
    isLoaderError('WX_WASM_CORE_ABI_INVALID'),
  );
  // Legacy v1 capability mask (0x7e) fails closed.
  await assert.rejects(
    () => createWxFontShaper({ coreExports: { ...realExports, air_core_capabilities: () => 0x7e } }),
    isLoaderError('WX_WASM_CORE_ABI_INVALID'),
  );
});
