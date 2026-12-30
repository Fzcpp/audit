// M171/M186/M223/M256/M265/M324/M336: wx canonical font bridge parity —
// createWxFontShaper consumes caller-preloaded, validated unified core exports
// (options.coreExports; M324 retired self-load) and wires the canonical
// font-core adapter into the canonical AirFontShaper wrapper. The single
// unified audit_core.wasm (`audit-core` ABI v4 196-export profile) is passed
// in full to the canonical adapter (no fs_* namespace projection; the adapter
// re-probes abi 4 / caps 0x7ffe / font bit itself). The retired standalone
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
  createFontCoreAdapter,
  isFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from '../air-font/fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const CORE_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v4', 'audit_core.wasm');
const CORE_WASM_EXPORT_COUNT = WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH))).length;

function readWasmBytes(filePath) {
  const buf = fs.readFileSync(filePath);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

test('M186/M324 createWxFontShaper consumes preloaded unified audit_core coreExports and wires the canonical font-core adapter', async () => {
  const ttf = buildMinimalTtf({ includeKern: true });
  const coreExports = new WebAssembly.Instance(new WebAssembly.Module(readWasmBytes(CORE_WASM_PATH))).exports;
  const result = await createWxFontShaper({
    coreExports,
    fontBytes: ttf,
    family: 'TestSans',
    fontSizePx: 20,
  });
  assert.ok(result.shaper instanceof AirFontShaper);
  assert.equal(isFontCoreAdapter(result.shaper.adapter), true, 'wx shaper exposes the canonical adapter');
  assert.equal(result.shaper.adapter.mode, 'unified-core', 'adapter consumes the full validated ABI v4 core exports and re-probes it');
  assert.equal(result.shaper.adapter.coreAbiVersion, 4);
  assert.equal(result.shaper.adapter.capabilities, 0x7ffe);
  assert.equal(result.shaper.adapter.exports, result.wasmExports, 'adapter wraps the full unified core exports');
  assert.equal(result.shaper.exports, result.wasmExports);
  assert.equal(result.wasmExports.air_core_abi_version(), 4);
  assert.equal(result.wasmExports.air_core_capabilities(), 0x7ffe);
  assert.equal(result.profile, 'audit-core');
  assert.equal(result.exportCount, CORE_WASM_EXPORT_COUNT);

  // Parity against a direct canonical adapter + AirFontShaper on a fresh instance.
  const directExports = new WebAssembly.Instance(new WebAssembly.Module(readWasmBytes(CORE_WASM_PATH))).exports;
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
  const coreExports = new WebAssembly.Instance(new WebAssembly.Module(readWasmBytes(CORE_WASM_PATH))).exports;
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
});
