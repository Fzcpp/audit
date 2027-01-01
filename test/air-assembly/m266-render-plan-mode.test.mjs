// M266/M387/M482/M562: render-plan path through the runtime assembly
// (`options.renderPlanCore` / RENDER-capable unifiedCore -> runtime deps) under
// the kernel-only contract (no JS engine fallback path).
//
// Covers: the kernel render-plan core adapter always runs (legacy mode option
// keys on the JS options object are ignored and never switch the path),
// kernel mode on a dist unified-core binding and via an explicit renderPlanCore
// binding with frame parity, fail-closed without a RENDER-capable core at frame
// time, invalid unifiedCore bindings fail closed at construction, and M413
// fail-closed semantics: the removed `renderPlanFallback` escape hatch is not
// exposed and cannot rescue a typed kernel error.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  createAir1RuntimeAssembly,
} from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { RENDER_PLAN_CORE_ERROR, RENDER_PLAN_CORE_STATUS, createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { RUNTIME_KERNEL_ERROR_CODES } from '../../src/air-runtime/runtime.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';

const CORE_V5_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BOX_HTML = '<div id="box"></div>';
const BOX_RULES = ['#box { width: 120px; height: 40px; background-color: #090909; border: 2px solid #ff0000; }'];

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  });
}

function freshCoreBinding() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_WASM), {});
  return {
    exports: instance.exports,
    memory: instance.exports.memory,
    capabilities: instance.exports.air_core_capabilities() >>> 0,
  };
}

function coreBindingWithoutRender() {
  const core = freshCoreBinding();
  const masked = (core.capabilities & ~(1 << 3)) >>> 0;
  const exportsObj = {};
  for (const key of Object.keys(core.exports)) {
    Object.defineProperty(exportsObj, key, {
      enumerable: true,
      value: key === 'air_core_capabilities' ? () => masked : core.exports[key],
    });
  }
  return { exports: exportsObj, memory: core.memory, capabilities: masked };
}

function buildAssembly({ html = BOX_HTML, rules = BOX_RULES, extra = {} } = {}) {
  const baked = bakeCssTextsToPrecompiledTable(rules);
  const options = {
    platform: createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT }),
    html,
    precompiledRules: baked.bytes,
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
    ...extra,
  };
  if (!Object.prototype.hasOwnProperty.call(extra, 'unifiedCore')
    && !Object.prototype.hasOwnProperty.call(extra, 'layoutCore')
    && !Object.prototype.hasOwnProperty.call(extra, 'core')
    && !Object.prototype.hasOwnProperty.call(extra, 'styleKernel')) {
    options.unifiedCore = freshCoreBinding();
  }
  return createAir1RuntimeAssembly(options);
}

function disposeQuietly(handle) {
  try {
    if (handle && typeof handle.dispose === 'function') handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function frameFingerprint(frame) {
  return {
    rendered: frame.rendered,
    renderOnly: frame.renderOnly,
    instanceCount: frame.instanceCount,
    drawCalls: frame.drawCalls,
    drawnBoxes: frame.drawnBoxes,
    drawnTextRuns: frame.drawnTextRuns,
    drawnGlyphs: frame.drawnGlyphs,
  };
}

function expectInvalidOptions(fn, messagePattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected createAir1RuntimeAssembly to throw');
  assert.equal(caught.name, 'AirAssemblyError', `expected AirAssemblyError, got ${caught && caught.name}`);
  assert.equal(caught.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `expected ${AIR_ASSEMBLY_ERROR.INVALID_OPTIONS}, got ${caught.code}: ${caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

test('M387/M562 legacy renderPlanMode keys are ignored; the pure kernel render-plan path always runs', async () => {
  const handles = [
    ['unset', buildAssembly()],
    ['null', buildAssembly({ extra: { renderPlanMode: null } })],
    ['kernel', buildAssembly({ extra: { renderPlanMode: 'kernel' } })],
    ['legacy js', buildAssembly({ extra: { renderPlanMode: 'js' } })],
    ['legacy bogus', buildAssembly({ extra: { renderPlanMode: 'bogus' } })],
  ];
  try {
    for (const [label, handle] of handles) {
      assert.equal('renderPlanMode' in handle, false, `${label}: handle exposes no legacy render-plan mode knob`);
      assert.equal('styleKernelMode' in handle, false, `${label}: handle exposes no legacy style kernel mode knob`);
      assert.equal('renderPlanFallback' in handle, false, `${label}: handle exposes no renderPlanFallback`);
      assert.ok(handle.runtime.renderPlanCore, `${label}: kernel render-plan core adapter resolved`);
      assert.equal(handle.runtime.renderPlanCore.coreAbiVersion, 5, `${label}: adapter reports ABI 5`);
      await handle.ready;
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `${label}: kernel frame renders: ${frame.error}`);
      const stats = handle.getStats();
      assert.equal(stats.kernelPlanBuilds, 1, `${label}: frame built through the kernel adapter`);
      assert.equal(stats.kernelFallbacks, 0, `${label}: no JS fallback`);
      assert.equal(stats.planBuilds, 1, `${label}: plan build counted once`);
      assert.equal('fallback' in stats.renderPlan, false, `${label}: renderPlan aggregate has no fallback field`);
    }
  } finally {
    for (const [, handle] of handles) disposeQuietly(handle);
  }
});

test('M266 validation: invalid unifiedCore still fails closed while legacy renderPlanMode keys are ignored', () => {
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
  const baked = bakeCssTextsToPrecompiledTable(BOX_RULES);
  const base = {
    platform,
    html: BOX_HTML,
    precompiledRules: baked.bytes,
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
  };
  // Legacy mode option values never reject a valid kernel-only assembly.
  for (const value of ['js', 'wasm', 'JS', '', 1, 0, true, false, {}, []]) {
    const handle = createAir1RuntimeAssembly({ ...base, unifiedCore: freshCoreBinding(), renderPlanMode: value });
    try {
      assert.ok(handle.runtime.renderPlanCore, `legacy renderPlanMode ${JSON.stringify(value)} ignored, kernel adapter resolved`);
      assert.equal(handle.renderFrame(16).rendered, true, `legacy renderPlanMode ${JSON.stringify(value)} still renders through the kernel`);
    } finally {
      disposeQuietly(handle);
    }
  }
  // Strict fail-closed on the unifiedCore binding itself: malformed bindings and
  // ABI-mismatched cores still reject at construction.
  assert.throws(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: 42, renderPlanMode: 'js' }),
    (err) => err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID
      && /not a layout wasm exports table/.test(err.message),
    'malformed unifiedCore still fails closed',
  );
  const abi4Core = freshCoreBinding();
  abi4Core.exports = { ...abi4Core.exports, air_core_abi_version: () => 4 };
  assert.throws(
    () => createAir1RuntimeAssembly({ ...base, unifiedCore: abi4Core }),
    (err) => err.name === 'AirAssemblyError' && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID,
    'non-ABI5 unifiedCore still fails closed',
  );
  const handle = buildAssembly({ extra: { renderPlanMode: null } });
  try {
    assert.ok(handle.runtime.renderPlanCore, 'null legacy mode key keeps the kernel adapter');
    assert.equal('renderPlanFallback' in handle, false, 'removed renderPlanFallback option is not exposed');
  } finally {
    disposeQuietly(handle);
  }
});

test('M266/M482 kernel mode: dist unifiedCore forwards to runtime kernel adapter (ABI 5, default and explicit kernel)', async () => {
  const defaultHandle = buildAssembly({ extra: { unifiedCore: freshCoreBinding() } });
  const kernelHandle = buildAssembly({
    extra: { unifiedCore: freshCoreBinding(), renderPlanMode: 'kernel' },
  });
  try {
    await Promise.all([defaultHandle.ready, kernelHandle.ready]);
    assert.equal('renderPlanMode' in defaultHandle, false, 'no legacy mode knob on the handle');
    assert.equal('renderPlanFallback' in defaultHandle, false);
    assert.ok(defaultHandle.runtime.renderPlanCore, 'default kernel mode resolved a render-plan core adapter');
    assert.equal(defaultHandle.runtime.renderPlanCore.coreAbiVersion, 5, 'dist core adapter reports ABI 5');
    assert.equal('renderPlanMode' in kernelHandle, false, 'legacy renderPlanMode key never reaches the handle');
    assert.equal('renderPlanFallback' in kernelHandle, false);
    assert.ok(kernelHandle.runtime.renderPlanCore, 'kernel mode resolved a render-plan core adapter');
    assert.equal(kernelHandle.runtime.renderPlanCore, kernelHandle.runtime.renderPlanKernel, 'adapter exposed through both accessors');
    assert.equal(kernelHandle.runtime.renderPlanCore.coreAbiVersion, 5, 'dist core adapter reports ABI 5');

    const defaultFrame = defaultHandle.renderFrame(16);
    const kernelFrame = kernelHandle.renderFrame(16);
    assert.equal(defaultFrame.rendered, true, `default kernel frame rendered: ${defaultFrame.error}`);
    assert.equal(kernelFrame.rendered, true, `kernel frame rendered: ${kernelFrame.error}`);
    assert.deepEqual(frameFingerprint(defaultFrame), frameFingerprint(kernelFrame), 'default vs explicit kernel frame parity');
    assert.equal(defaultFrame.instanceCount, 1, 'single box instance');
    assert.equal(defaultFrame.drawnBoxes, 1, 'one drawn box');
    for (const [label, handle] of [['default', defaultHandle], ['explicit kernel', kernelHandle]]) {
      const stats = handle.getStats();
      assert.equal(stats.kernelPlanBuilds, 1, `${label}: frame built through the kernel adapter`);
      assert.equal(stats.kernelFallbacks, 0, `${label}: no silent JS fallback`);
      assert.equal(stats.renderPlan.planBuilds, 1, `${label}: plan build counted once`);
    }
  } finally {
    disposeQuietly(defaultHandle);
    disposeQuietly(kernelHandle);
  }
});

test('M266 kernel mode: explicit renderPlanCore binding renders and a missing render core fails closed at frame time', async () => {
  const core = freshCoreBinding();
  const kernelHandle = buildAssembly({
    extra: {
      renderPlanMode: 'kernel',
      renderPlanCore: { exports: core.exports, memory: core.memory },
    },
  });
  const noRenderCoreHandle = buildAssembly({
    extra: { unifiedCore: coreBindingWithoutRender(), renderPlanMode: 'kernel' },
  });
  try {
    await Promise.all([kernelHandle.ready, noRenderCoreHandle.ready]);
    assert.ok(kernelHandle.runtime.renderPlanCore, 'explicit renderPlanCore binding resolved');
    const frame = kernelHandle.renderFrame(16);
    assert.equal(frame.rendered, true, `explicit renderPlanCore frame rendered: ${frame.error}`);
    assert.equal(frame.instanceCount, 1);
    assert.equal(kernelHandle.getStats().kernelPlanBuilds, 1);

    assert.equal(noRenderCoreHandle.runtime.renderPlanCore, null, 'no render-plan core resolved from non-RENDER binding');
    const failed = noRenderCoreHandle.renderFrame(16);
    assert.equal(failed.rendered, false, 'kernel mode without a render-plan core fails closed');
    assert.equal(failed.code, RUNTIME_KERNEL_ERROR_CODES.KERNEL_UNAVAILABLE);
    assert.match(String(failed.error), /render-plan core adapter/);
    const stats = noRenderCoreHandle.getStats();
    assert.equal(stats.kernelPlanBuilds, 0);
    assert.equal(stats.kernelFallbacks, 0);
    assert.equal(stats.failedFrames, 1);
  } finally {
    disposeQuietly(kernelHandle);
    disposeQuietly(noRenderCoreHandle);
  }
});

test('M413 renderPlanFallback removal: unsupported kernel feature fails closed and cannot be rescued', async () => {
  const core = freshCoreBinding();
  const failingExports = {};
  for (const key of Object.keys(core.exports)) {
    Object.defineProperty(failingExports, key, {
      enumerable: true,
      value: key === 'air_render_build'
        ? () => RENDER_PLAN_CORE_STATUS.UNSUPPORTED_FEATURE
        : key === 'air_render_unsupported_feature'
          ? () => 17
          : core.exports[key],
    });
  }
  const failingAdapter = createRenderPlanCoreAdapter({ exports: failingExports, memory: core.memory });
  const kernelHandle = buildAssembly({
    extra: { renderPlanMode: 'kernel', renderPlanCore: failingAdapter },
  });
  const staleFallbackHandle = buildAssembly({
    extra: {
      renderPlanMode: 'kernel',
      renderPlanFallback: 'js',
      renderPlanCore: failingAdapter,
    },
  });
  try {
    await Promise.all([kernelHandle.ready, staleFallbackHandle.ready]);
    for (const [label, handle] of [['kernel', kernelHandle], ['stale fallback option', staleFallbackHandle]]) {
      assert.equal('renderPlanFallback' in handle, false, `${label}: handle exposes no renderPlanFallback`);
      assert.equal('renderPlanMode' in handle, false, `${label}: handle exposes no legacy render-plan mode knob`);
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, false, `${label}: unsupported feature fails closed`);
      assert.equal(frame.code, RENDER_PLAN_CORE_ERROR.KERNEL_UNSUPPORTED_FEATURE);
      assert.match(String(frame.error), /unsupported feature 17/);
      const stats = handle.getStats();
      assert.equal(stats.kernelFallbacks, 0, `${label}: no JS rescue counted`);
      assert.equal(stats.kernelPlanBuilds, 0, `${label}: no kernel plan build`);
      assert.equal(stats.failedFrames, 1, `${label}: frame failed closed`);
      assert.equal(stats.renderPlan.kernelFailClosed, 1, `${label}: typed fail-closed counted`);
      assert.equal('fallback' in stats.renderPlan, false, `${label}: renderPlan aggregate has no fallback field`);
    }
  } finally {
    disposeQuietly(kernelHandle);
    disposeQuietly(staleFallbackHandle);
    failingAdapter.dispose();
  }
});
