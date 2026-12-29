// M171: wx canonical font bridge parity — createWxFontShaper now builds the
// canonical font-core adapter from the validated wasm exports and hands it to
// the canonical AirFontShaper wrapper. L1-static-host-shim only (pure Node,
// real committed audit_font_shaper.wasm).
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
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

function readWasmBytes() {
  const buf = fs.readFileSync(FONT_WASM_PATH);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

test('M171 createWxFontShaper wires the canonical font-core adapter into the AirFontShaper', async () => {
  const ttf = buildMinimalTtf({ includeKern: true });
  const result = await createWxFontShaper({
    bytes: readWasmBytes(),
    fontBytes: ttf,
    family: 'TestSans',
    fontSizePx: 20,
  });
  assert.ok(result.shaper instanceof AirFontShaper);
  assert.equal(isFontCoreAdapter(result.shaper.adapter), true, 'wx shaper exposes the canonical adapter');
  assert.equal(result.shaper.adapter.mode, 'standalone');
  assert.equal(result.shaper.adapter.exports, result.wasmExports, 'adapter wraps the validated wasm exports');
  assert.equal(result.shaper.exports, result.wasmExports);
  assert.equal(result.profile, 'audit-font-shaper');

  // Parity against a direct canonical adapter + AirFontShaper on a fresh instance.
  const directExports = new WebAssembly.Instance(new WebAssembly.Module(readWasmBytes())).exports;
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
});

test('M171 wx bridge rejects fontShaperOptions.adapter override because wasm exports are always injected from the loader', async () => {
  await assert.rejects(
    () => createWxFontShaper({
      bytes: readWasmBytes(),
      fontShaperOptions: { adapter: {} },
    }),
    (err) => err instanceof WxAirFontError
      && err.code === WX_AIR_FONT_ERROR_CODES.INVALID_OPTIONS
      && /must not set "adapter"/.test(err.message),
  );
});
