// M171: font-engine unified-core binding wiring through the canonical fs_*
// adapter (createFontCoreAdapter -> AirFontShaper via options.adapter).
import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import {
  FONT_CORE_ABI_VERSION,
  FONT_CORE_CAPABILITY,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_REQUIRED_FUNCTIONS,
  FontCoreAdapterError,
  FONT_CORE_ERROR,
  isFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildTestTtf, readFontShaperWasm } from './helpers.mjs';

const FONT_WASM = readFontShaperWasm();

function freshFontExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(FONT_WASM)).exports;
}

test('M171 createAssemblyFontEngine wires shaperExports through the canonical font-core adapter', () => {
  const exportsObj = freshFontExports();
  const ttf = buildTestTtf();
  const engine = createAssemblyFontEngine({
    shaperExports: exportsObj,
    fontBytes: ttf,
    fontFamily: 'TestSans',
  });
  try {
    assert.ok(engine.shaper instanceof AirFontShaper);
    assert.equal(isFontCoreAdapter(engine.shaper.adapter), true, 'shaper is backed by the canonical adapter');
    // The retired standalone audit_font_shaper.wasm is gone; the shaper fixture
    // is the committed dist-v5 unified core, which advertises ABI 5 and the full
    // capability mask, so the canonical adapter binds it in unified-core mode.
    assert.equal(engine.shaper.adapter.mode, 'unified-core');
    assert.equal(engine.shaper.adapter.coreAbiVersion, FONT_CORE_ABI_VERSION);
    assert.equal(engine.shaper.adapter.capabilities, FONT_CORE_KNOWN_CAPABILITIES);
    assert.equal(engine.shaper.adapter.hasCapability(FONT_CORE_CAPABILITY.FONT), true);
    assert.equal(engine.shaper.adapter.exports, exportsObj, 'adapter wraps the injected exports table');
    assert.equal(engine.shaper.adapter.memory, exportsObj.memory);
    assert.equal(engine.shaper.exports, exportsObj);
    assert.equal(engine.shaper.memory, exportsObj.memory);
    for (const name of FONT_CORE_REQUIRED_FUNCTIONS) {
      assert.equal(typeof exportsObj[name], 'function', `unified core exports ${name}`);
    }
    const advance = engine.shaper.getAdvance({ family: 'TestSans', sizePx: 20 }, 65);
    assert.ok(Math.abs(advance - 12) < 1e-3, `expected A advance 12px, got ${advance}`);
    const metrics = engine.shaper.getMetrics({ family: 'TestSans', sizePx: 20 });
    assert.equal(metrics.unitsPerEm, 1000);
    assert.equal(metrics.ascent, 16);
    assert.equal(metrics.descent, 4);
    const kern = engine.shaper.getKern({ family: 'TestSans', sizePx: 20 }, 65, 86);
    assert.ok(Math.abs(kern - (-1)) < 1e-3, `expected AV kern -1px, got ${kern}`);
  } finally {
    engine.dispose();
  }
});

test('M171 unified-core probes/capabilities on shaperExports are validated by the canonical adapter', () => {
  const base = freshFontExports();
  const unifiedExports = {
    ...base,
    air_core_abi_version: () => FONT_CORE_ABI_VERSION,
    air_core_capabilities: () => 0x7e,
  };
  const engine = createAssemblyFontEngine({ shaperExports: unifiedExports });
  try {
    assert.ok(engine.shaper instanceof AirFontShaper);
    assert.equal(isFontCoreAdapter(engine.shaper.adapter), true);
    assert.equal(engine.shaper.adapter.mode, 'unified-core');
    assert.equal(engine.shaper.adapter.coreAbiVersion, FONT_CORE_ABI_VERSION);
    assert.equal(engine.shaper.adapter.capabilities, 0x7e);
  } finally {
    engine.dispose();
  }

  const badMask = {
    ...freshFontExports(),
    air_core_abi_version: () => FONT_CORE_ABI_VERSION,
    air_core_capabilities: () => 0x08, // FONT namespace capability bit missing
  };
  assert.throws(
    () => createAssemblyFontEngine({ shaperExports: badMask }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.SHAPER_FAILED
      && err.cause instanceof FontCoreAdapterError
      && err.cause.code === FONT_CORE_ERROR.CAPABILITY_UNSUPPORTED,
  );
});

test('M171 canonical adapter enforces the full 15-function font namespace for shaperExports', () => {
  const exportsObj = freshFontExports();
  const partial = { ...exportsObj };
  delete partial.fs_glyph_bbox;
  assert.throws(
    () => createAssemblyFontEngine({ shaperExports: partial }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.SHAPER_FAILED
      && /missing font shaper exports/.test(err.message)
      && Array.isArray(err.details && err.details.missing)
      && err.details.missing.length === 1
      && err.details.missing[0] === 'fs_glyph_bbox',
  );
});
