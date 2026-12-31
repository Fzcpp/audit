// M171/M186/M223/M256/M265/M324/M336: wx canonical font bridge parity —
// createWxFontShaper consumes caller-preloaded, validated unified core exports
// (options.coreExports; M324 retired self-load) and wires the canonical
// font-core adapter into the canonical AirFontShaper wrapper. The single
// unified audit_core.wasm (`audit-core` ABI v5 322-export profile, path from
// core-loader's CORE_WASM_RELATIVE_PATH) is passed in full to the canonical
// adapter (no fs_* namespace projection; the adapter re-probes abi 5 /
// caps 0x7ffffffe / font bit itself). The retired standalone
// audit_font_shaper.wasm profile is rejected fail-closed.
// L1-static-host-shim only (pure Node, real committed dist wasm).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_AIR_FONT_ERROR_CODES,
  WxAirFontError,
  createWxFontShaper,
} from '../../src/platform/wx/wx-air-font.mjs';
import {
  WX_WASM_ERROR_CODES,
  WxWasmLoaderError,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createFontCoreAdapter,
  isFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from '../air-font/fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, ...CORE_WASM_RELATIVE_PATH.split('/'));
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH))).length;

function readWasmBytes(filePath) {
  const buf = fs.readFileSync(filePath);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function instantiateCoreExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(readWasmBytes(CORE_WASM_PATH))).exports;
}

test('M186/M324 createWxFontShaper consumes preloaded unified audit_core coreExports and wires the canonical font-core adapter', async () => {
  const ttf = buildMinimalTtf({ includeKern: true });
  const coreExports = instantiateCoreExports();
  const result = await createWxFontShaper({
    coreExports,
    fontBytes: ttf,
    family: 'TestSans',
    fontSizePx: 20,
  });
  assert.ok(result.shaper instanceof AirFontShaper);
  assert.equal(isFontCoreAdapter(result.shaper.adapter), true, 'wx shaper exposes the canonical adapter');
  assert.equal(result.shaper.adapter.mode, 'unified-core', 'adapter consumes the full validated ABI v5 core exports and re-probes it');
  assert.equal(result.shaper.adapter.coreAbiVersion, 5);
  assert.equal(result.shaper.adapter.capabilities, 0x7ffffffe);
  assert.equal(result.shaper.adapter.exports, result.wasmExports, 'adapter wraps the full unified core exports');
  assert.equal(result.shaper.exports, result.wasmExports);
  assert.equal(result.wasmExports.air_core_abi_version(), 5);
  assert.equal(result.wasmExports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(result.profile, 'audit-core');
  assert.equal(result.exportCount, CORE_WASM_EXPORT_COUNT);
  assert.equal(result.exportCount, Object.keys(result.wasmExports).length);

  // The font namespace really comes from the unified ABI 5 core: the 18 fs_*
  // functions (15 base + 3 atlas-plan) are part of the validated export table
  // the bridge hands to the canonical adapter.
  const fsExportNames = Object.keys(result.wasmExports).filter((name) => name.startsWith('fs_'));
  assert.equal(fsExportNames.length, 18, 'unified ABI 5 core carries the 18 fs_* font exports');
  for (const name of ['fs_parse_face', 'fs_fill_advances', 'fs_advance_of', 'fs_kern_of', 'fs_line_height_px']) {
    assert.equal(typeof result.wasmExports[name], 'function', `${name} is callable on the unified core`);
  }

  // Parity against a direct canonical adapter + AirFontShaper on a fresh instance.
  const directExports = instantiateCoreExports();
  const directAdapter = createFontCoreAdapter({ fontExports: directExports });
  const directShaper = new AirFontShaper(directAdapter);
  directShaper.openFace(ttf, { family: 'TestSans', fontSizePx: 20 });

  const face = { family: 'TestSans', sizePx: 20 };
  for (const cp of [65, 86, 32, 0x4e00]) {
    assert.equal(
      result.fontMetricsProvider.getAdvance(face, cp),
      directShaper.getAdvance(face, cp),
      `wx provider advance parity U+${cp.toString(16)}`,
    );
  }
  assert.equal(
    result.fontMetricsProvider.getMetrics(face).lineHeightPx,
    directShaper.getMetrics(face).lineHeightPx,
  );
  assert.equal(result.openedFaces.length, 1);
  assert.equal(result.openedFaces[0].family, 'TestSans');
  result.shaper.dispose();
  directShaper.dispose();
});

test('M223 retired audit-font-shaper profile is rejected fail-closed (single unified core only)', async () => {
  const ttf = buildMinimalTtf({ includeKern: true });
  const coreExports = instantiateCoreExports();
  await assert.rejects(
    () => createWxFontShaper({
      coreExports,
      profile: 'audit-font-shaper',
      fontBytes: ttf,
      family: 'TestSans',
      fontSizePx: 20,
    }),
    (err) => err instanceof WxAirFontError
      && err.code === WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS
      && /audit-core/.test(err.message)
      && /audit-font-shaper/.test(err.message),
  );
  // The bridge never self-loads wasm (M324/M336): a retired standalone package
  // path without coreExports fails closed on the coreExports requirement and
  // never touches a wasm host.
  let hostCalls = 0;
  const fakeWx = {
    WXWebAssembly: {
      instantiate() {
        hostCalls += 1;
        throw new Error('must not instantiate a retired standalone kernel');
      },
    },
  };
  await assert.rejects(
    () => createWxFontShaper({
      wx: fakeWx,
      packagePath: 'audit-wasm/audit_font_shaper.wasm',
      fontBytes: ttf,
    }),
    (err) => err instanceof WxAirFontError
      && err.code === WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS
      && /coreExports/.test(err.message),
  );
  assert.equal(hostCalls, 0, 'retired self-load path must never touch a wasm host');
});

test('M485 wx bridge rejects a retired ABI 4 core fail-closed on the air_core_abi_version probe', async () => {
  const ttf = buildMinimalTtf({ includeKern: true });
  // Same ABI 5 export surface, but the ABI probe reports the retired ABI 4.
  const abi4Exports = { ...instantiateCoreExports(), air_core_abi_version: () => 4 };
  await assert.rejects(
    () => createWxFontShaper({
      coreExports: abi4Exports,
      fontBytes: ttf,
      family: 'TestSans',
      fontSizePx: 20,
    }),
    (err) => err instanceof WxWasmLoaderError
      && err.code === WX_WASM_ERROR_CODES.CORE_ABI_INVALID
      && /air_core_abi_version\(\) returned number\(4\)/.test(err.message)
      && /expected 5/.test(err.message),
  );
});

test('M171 wx bridge rejects fontShaperOptions.adapter override because wasm exports are always injected from the loader', async () => {
  await assert.rejects(
    () => createWxFontShaper({
      bytes: readWasmBytes(CORE_WASM_PATH),
      fontShaperOptions: { adapter: {} },
    }),
    (err) => err instanceof WxAirFontError
      && err.code === WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS
      && /must not set "adapter"/.test(err.message),
  );
  // Preloaded coreExports cannot be combined with a self-load byte/package source.
  await assert.rejects(
    () => createWxFontShaper({
      coreExports: instantiateCoreExports(),
      bytes: readWasmBytes(CORE_WASM_PATH),
      fontBytes: buildMinimalTtf({ includeKern: true }),
    }),
    (err) => err instanceof WxAirFontError
      && err.code === WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS
      && /cannot be combined with packagePath\/bytes\/wasmBytes/.test(err.message),
  );
});
