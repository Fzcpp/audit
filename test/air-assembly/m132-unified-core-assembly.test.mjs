// Unified-core binding injected as `options.unifiedCore` reaches the AIR1
// assembly consumers in kernel-only mode:
//   - layout engine (injected core layout exports run the layout tree),
//   - style kernel (STYLE capability + APR1 precompiledRules bytes),
//   - font engine (FONT capability -> shaper wrapping core fs_* exports;
//     explicit shaperWasmBytes still wins; fontAsset supplies FAF1 metrics),
//   - runtime render-plan core adapter (RENDER capability -> deps.unifiedCore
//     resolved by runtime into a createRenderPlanCoreAdapter handle exposed as
//     runtime.renderPlanCore / runtime.renderPlanKernel).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { isRenderPlanCoreAdapter, createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import { buildTestTtf, createFakePlatform, readLayoutWasm } from './helpers.mjs';

const BOX_HTML = '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>';
const CSS_TEXTS = ['#box { width: 120px; height: 40px; font-family: TestSans; font-size: 20px; background: #ff0000; }'];

const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM_BYTES));
const CORE_EXPORTS = CORE_INSTANCE.exports;
const CORE_MEMORY = CORE_EXPORTS.memory;
const CORE_CAPS = 0x7ffffffe;
const RULES_BYTES = await bakeCssTextsToPrecompiled(CSS_TEXTS);

function makeFontAssetBytes() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x56],
    advancesUnits: [250, 620, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}
const FONT_ASSET = makeFontAssetBytes();

function withClearedDefaultLayout(fn) {
  clearDefaultLayoutWasmExports();
  try {
    return fn();
  } finally {
    setDefaultLayoutWasmSource(readLayoutWasm());
  }
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

// Build a handle backed by the committed ABI v5 dist exports so layout/style/
// render exports stay consistent with the air_core_capabilities() probe mask.
function buildCoreHandle(options = {}) {
  const capabilities = options.capabilities === undefined ? CORE_CAPS : options.capabilities;
  const stripExportsMemory = options.stripExportsMemory === true;
  const includeFontExports = options.includeFontExports !== false;
  const omitExports = options.omitExports || [];
  const coreExports = {};
  const calls = { setTree: 0 };
  for (const key of Object.keys(CORE_EXPORTS)) {
    if (key === 'memory' || key === '__data_end' || key === '__heap_base') continue;
    if (omitExports.includes(key)) continue;
    if (!includeFontExports && key.startsWith('fs_')) continue;
    const value = CORE_EXPORTS[key];
    if (key === 'air_layout_set_tree') {
      coreExports[key] = (...args) => {
        calls.setTree += 1;
        return value(...args);
      };
    } else {
      coreExports[key] = value;
    }
  }
  if (!stripExportsMemory) coreExports.memory = CORE_MEMORY;
  coreExports.air_core_abi_version = () => 5;
  coreExports.air_core_capabilities = () => capabilities;
  const handle = { exports: coreExports, memory: CORE_MEMORY, capabilities };
  return { handle, exports: coreExports, memory: CORE_MEMORY, calls };
}

function createAssembly(extra = {}) {
  return createAir1RuntimeAssembly({
    platform: createFakePlatform({}),
    html: BOX_HTML,
    precompiledRules: RULES_BYTES,
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
    ...extra,
  });
}

test('unifiedCore feeds layout, shaper and runtime render-plan core adapter from dist without fetches', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle, exports: coreExports, calls } = buildCoreHandle();
    const platform = createFakePlatform({});
    const assembly = createAssembly({ platform, unifiedCore: coreHandle });
    try {
      assert.equal(platform.__state.fetchCalls.length, 0, 'no standalone wasm fetch with unifiedCore');
      assert.equal('renderPlanMode' in assembly, false, 'legacy render-plan mode knob is not exposed');
      assert.equal('styleKernelMode' in assembly, false, 'legacy style kernel mode knob is not exposed');
      const frame = assembly.renderFrame(16);
      assert.equal(frame.rendered, true, frame.error || 'frame rendered');
      const box = assembly.runtime.getLayoutBox(assembly.doc.getElementById('box'));
      assert.ok(box, 'box laid out');
      assert.equal(box.w, 120);
      assert.equal(box.h, 40);
      assert.ok(calls.setTree > 0, 'injected core layout exports were called');
      assert.ok(assembly.shaper instanceof AirFontShaper, 'font shaper created from unified core exports');
      assert.equal(assembly.shaper.exports, coreExports, 'shaper wraps the unified core exports table');
      const adapter = assembly.runtime.renderPlanCore;
      assert.ok(isRenderPlanCoreAdapter(adapter), 'runtime resolved a render-plan core adapter');
      assert.equal(assembly.runtime.renderPlanKernel, adapter);
      assert.equal(adapter.mode, 'core');
      assert.equal(adapter.coreAbiVersion, 5);
      assert.equal(adapter.capabilities, CORE_CAPS);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('unifiedCore font binding attaches the handle memory when exports omit it', () => {
  withClearedDefaultLayout(() => {
    const { handle: coreHandle, exports: coreExports, memory } = buildCoreHandle({ stripExportsMemory: true });
    assert.equal('memory' in coreExports, false);
    const assembly = createAssembly({ unifiedCore: coreHandle });
    try {
      assert.equal(assembly.renderFrame(16).rendered, true);
      assert.ok(assembly.shaper instanceof AirFontShaper);
      assert.notEqual(assembly.shaper.exports, coreExports, 'font adapter binds handle memory into a copied exports table');
      assert.equal(assembly.shaper.exports.memory, memory);
      assert.equal(assembly.shaper.exports.fs_parse_face, coreExports.fs_parse_face);
    } finally {
      closeHandle(assembly);
    }
  });
});

test('legacy shaperWasmBytes is ignored: unifiedCore FONT capability still supplies the shaper and bad core exports fail closed', () => {
  withClearedDefaultLayout(() => {
    const fontWasm = new Uint8Array(
      fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
    );
    const { handle: coreHandle, exports: coreExports } = buildCoreHandle();
    const assembly = createAssembly({ shaperWasmBytes: fontWasm, unifiedCore: coreHandle });
    try {
      assert.equal(assembly.renderFrame(16).rendered, true);
      assert.ok(assembly.shaper instanceof AirFontShaper);
      assert.equal(assembly.shaper.exports, coreExports, 'legacy shaper wasm key is ignored: unified core exports feed the shaper');
    } finally {
      closeHandle(assembly);
    }
    // Strict fail-closed on the unified core itself: FONT capability advertised with
    // fs_* exports stripped still fails closed with SHAPER_FAILED.
    const badFontCore = buildCoreHandle({ includeFontExports: false });
    assert.throws(
      () => createAssembly({ shaperWasmBytes: fontWasm, unifiedCore: badFontCore.handle }),
      (err) => err.name === 'AirAssemblyError'
        && err.code === AIR_ASSEMBLY_ERROR.SHAPER_FAILED
        && /missing font shaper exports/.test(err.message),
    );
  });
});

test('font/style/render capability bits gate consumers; missing fs_* exports fail closed SHAPER_FAILED', () => {
  withClearedDefaultLayout(() => {
    // FONT bit absent: no wasm shaper is built from the core; FAF1 fontAsset still renders.
    const noFontCap = buildCoreHandle({ capabilities: (CORE_CAPS & ~0x10) >>> 0 });
    const noFontAssembly = createAssembly({ unifiedCore: noFontCap.handle });
    try {
      assert.equal(noFontAssembly.shaper, null);
      assert.equal(noFontAssembly.renderFrame(16).rendered, true);
    } finally {
      closeHandle(noFontAssembly);
    }

    // FONT bit present but required fs_* exports missing: typed fail-closed.
    const missingFontExports = buildCoreHandle({ includeFontExports: false });
    assert.throws(
      () => createAssembly({ unifiedCore: missingFontExports.handle }),
      (err) => {
        assert.equal(err.name, 'AirAssemblyError');
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.SHAPER_FAILED);
        assert.match(err.message, /missing font shaper exports/);
        assert.ok(Array.isArray(err.details.missing) && err.details.missing.includes('fs_parse_face'));
        return true;
      },
    );

    // STYLE bit absent: kernel-only style mode fails closed rather than falling back to JS.
    const noStyleCap = buildCoreHandle({ capabilities: (CORE_CAPS & ~0x04) >>> 0 });
    assert.throws(
      () => createAssembly({ unifiedCore: noStyleCap.handle }),
      (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
        && /STYLE capability/.test(err.message),
    );
  });
});

test('pre-resolved renderPlanCore adapter wins over RENDER-capable unifiedCore forwarding', () => {
  withClearedDefaultLayout(() => {
    const renderInstance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM_BYTES));
    const preResolved = createRenderPlanCoreAdapter({
      exports: renderInstance.exports,
      memory: renderInstance.exports.memory,
    });
    try {
      const { handle: coreHandle } = buildCoreHandle();
      const assembly = createAssembly({
        unifiedCore: coreHandle,
        renderPlanCore: preResolved,
      });
      try {
        assert.equal(assembly.runtime.renderPlanCore, preResolved);
        assert.equal(assembly.runtime.renderPlanKernel, preResolved);
        assert.equal(assembly.renderFrame(16).rendered, true, 'frame renders with pre-resolved core adapter');
      } finally {
        closeHandle(assembly);
      }
    } finally {
      preResolved.dispose();
    }
  });
});

test('without the RENDER namespace capability no render-plan core adapter is wired and kernel frames fail closed', () => {
  withClearedDefaultLayout(() => {
    const layoutOnlyCaps = (CORE_CAPS & ~(0x08 | 0x10)) >>> 0;
    const layoutCore = buildCoreHandle({ capabilities: layoutOnlyCaps });
    const assembly = createAssembly({ unifiedCore: layoutCore.handle });
    try {
      assert.equal(assembly.runtime.renderPlanCore, null);
      assert.equal(assembly.runtime.renderPlanKernel, null);
      const frame = assembly.renderFrame(16);
      assert.equal(frame.rendered, false, 'kernel-only mode has no JS planner fallback');
      assert.equal(frame.code, 'KERNEL_UNAVAILABLE');
    } finally {
      closeHandle(assembly);
    }
  });
});

test('legacy mode and standalone wasm option keys are ignored while invalid unifiedCore fails closed', () => {
  // Retired option keys never select another mode or wasm source: the kernel path still runs.
  const { handle: coreHandle } = buildCoreHandle();
  for (const extra of [
    {},
    { renderPlanMode: 'kernel', styleKernelMode: 'kernel' },
    { legacyWasm: true },
    { layoutWasmUrl: 'https://games.test/layout.wasm' },
    { shaperWasmBytes: new Uint8Array([1, 2, 3, 4]) },
  ]) {
    const assembly = createAssembly({ unifiedCore: coreHandle, ...extra });
    try {
      const frame = assembly.renderFrame(16);
      assert.equal(frame.rendered, true, `${JSON.stringify(Object.keys(extra))}: kernel frame still renders: ${frame.error}`);
      assert.ok(assembly.runtime.renderPlanCore, 'kernel render-plan core adapter still resolved from the unified core');
      assert.equal(assembly.runtime.renderPlanCore.coreAbiVersion, 5, 'unified core ABI 5 adapter in use');
      assert.equal(assembly.shaper.exports, coreHandle.exports, 'legacy shaper wasm key never replaces the unified core');
    } finally {
      closeHandle(assembly);
    }
  }
  // Strict fail-closed on invalid unifiedCore (ABI 4): the legacy keys never rescue it.
  const abi4 = buildCoreHandle();
  abi4.exports.air_core_abi_version = () => 4;
  assert.throws(
    () => createAssembly({ unifiedCore: abi4.handle, legacyWasm: true }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    'non-ABI5 unifiedCore still fails closed with a typed binding error',
  );
});

test('unifiedCore binding rejects retired ABI v4 render-plan core adapter creation', () => {
  const { exports: coreExports, memory } = buildCoreHandle();
  assert.throws(
    () => createRenderPlanCoreAdapter({ exports: { ...coreExports, air_core_abi_version: () => 4 }, memory }),
    (err) => err.name === 'RenderPlanCoreError' && err.code === 'CORE_ABI_VERSION_UNSUPPORTED',
  );
});

test('createAssemblyFontEngine wraps shaperExports via font core adapter with FAF1 metrics', () => {
  const engine = createAssemblyFontEngine({
    shaperExports: CORE_EXPORTS,
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
  });
  try {
    assert.ok(engine.shaper instanceof AirFontShaper);
    assert.equal(engine.shaper.exports, CORE_EXPORTS);
    assert.equal(typeof engine.shaper.adapter, 'object');
    const measured = engine.measureText('A', { family: 'TestSans', sizePx: 20 });
    assert.ok(Math.abs(measured.width - 12.4) < 1e-3, `expected A advance 12.4px from FAF1, got ${measured.width}`);
  } finally {
    engine.dispose();
  }

  const engWithTtf = createAssemblyFontEngine({
    shaperExports: CORE_EXPORTS,
    fontBytes: buildTestTtf(),
    fontFamily: 'TestSans',
    fontAsset: FONT_ASSET,
    fontAssetFamily: 'TestSans',
  });
  try {
    assert.equal(engWithTtf.shaper instanceof AirFontShaper, true);
    assert.equal(engWithTtf.faceOpened, true);
  } finally {
    engWithTtf.dispose();
  }

  // A legacy standalone shaper wasm key is ignored: with shaperExports present the
  // unified core feeds the shaper; without any shaper source the engine fails closed.
  const engWithLegacyKey = createAssemblyFontEngine({
    shaperWasmBytes: new Uint8Array(0),
    shaperExports: CORE_EXPORTS,
    fontBytes: buildTestTtf(),
    fontFamily: 'TestSans',
  });
  try {
    assert.equal(engWithLegacyKey.shaper instanceof AirFontShaper, true, 'unified core exports still build the shaper');
    assert.equal(engWithLegacyKey.shaper.exports, CORE_EXPORTS, 'legacy shaper wasm key is ignored');
  } finally {
    engWithLegacyKey.dispose();
  }
  assert.throws(
    () => createAssemblyFontEngine({
      shaperWasmBytes: new Uint8Array(0),
      fontBytes: buildTestTtf(),
      fontFamily: 'TestSans',
    }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.SHAPER_REQUIRED,
  );
});
