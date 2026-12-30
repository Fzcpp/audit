// M266/M413: render-plan mode plumbing through the runtime assembly
// (`options.renderPlanMode` -> runtime deps).
//
// Covers: default kernel mode (M387; unset/null resolves to kernel and forwards
// to runtime deps), explicit 'js' oracle mode, option validation fail-closed
// INVALID_OPTIONS, kernel mode via a dist-v3 unified-core binding (no resolver
// needed) and via an explicit renderPlanCore binding with frame parity vs the js
// oracle, no-core fail-closed at frame time, and M413 fail-closed semantics:
// the removed `renderPlanFallback` escape hatch is no longer exposed and cannot
// rescue a typed kernel error.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  RENDER_PLAN_MODE_JS,
  RENDER_PLAN_MODE_KERNEL,
  createAir1RuntimeAssembly,
} from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { RENDER_PLAN_CORE_ERROR } from '../../src/air-runtime/render-plan-core.mjs';
import { RENDER_PLAN_KERNEL_ERROR } from '../../src/air-runtime/render-plan-kernel.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, readFontShaperWasm } from './helpers.mjs';

const FONT_WASM = readFontShaperWasm();
const CORE_V3_WASM = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)),
);
const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BOX_HTML = '<div id="box"></div>';
const BOX_RULES = ['#box { width: 120px; height: 40px; background-color: #090909; border: 2px solid #ff0000; }'];
const FILTER_RULES = [
  '#box { width: 120px; height: 40px; background-color: #090909; filter: drop-shadow(1px 2px 3px rgb(10, 20, 30)); }',
];

function freshCoreBinding() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_V3_WASM), {});
  return {
    exports: instance.exports,
    memory: instance.exports.memory,
    capabilities: 0x1ffe,
  };
}

function buildAssembly({ html = BOX_HTML, rules = BOX_RULES, extra = {} } = {}) {
  const baked = bakeCssTextsToPrecompiledTable(rules);
  return createAir1RuntimeAssembly({
    platform: createFakePlatform({}),
    shaperWasmBytes: FONT_WASM,
    html,
    precompiledRules: baked.table,
    viewport: VIEWPORT,
    ...extra,
  });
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

test('M387 default: unset renderPlanMode resolves to kernel and fails closed without a core; explicit js stays the oracle', () => {
  const unset = buildAssembly();
  const explicitJs = buildAssembly({ extra: { renderPlanMode: 'js' } });
  const nullDefaults = buildAssembly({ extra: { renderPlanMode: null } });
  try {
    assert.equal(RENDER_PLAN_MODE_JS, 'js');
    assert.equal(RENDER_PLAN_MODE_KERNEL, 'kernel');
    for (const [label, handle] of [['unset', unset], ['null defaults', nullDefaults]]) {
      assert.equal(handle.renderPlanMode, RENDER_PLAN_MODE_KERNEL, `${label}: handle.renderPlanMode`);
      assert.equal(handle.runtime.renderPlanMode, RENDER_PLAN_MODE_KERNEL, `${label}: runtime.renderPlanMode`);
      assert.equal('renderPlanFallback' in handle, false, `${label}: handle exposes no renderPlanFallback`);
      assert.equal('renderPlanFallback' in handle.runtime, false, `${label}: runtime exposes no renderPlanFallback`);
      assert.equal(handle.runtime.renderPlanCore, null, `${label}: no kernel adapter without a core`);
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, false, `${label}: kernel default without a core fails closed`);
      assert.equal(frame.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE, `${label}: KERNEL_UNAVAILABLE`);
      assert.match(String(frame.error), /render-plan core adapter/);
      assert.equal(handle.getStats().kernelPlanBuilds, 0, `${label}: kernel plan builds stay 0`);
      assert.equal(handle.getStats().kernelFallbacks, 0, `${label}: kernel fallbacks stay 0`);
      assert.equal(handle.getStats().failedFrames, 1, `${label}: frame failed closed`);
    }

    assert.equal(explicitJs.renderPlanMode, RENDER_PLAN_MODE_JS, 'explicit js: handle.renderPlanMode');
    assert.equal(explicitJs.runtime.renderPlanMode, RENDER_PLAN_MODE_JS, 'explicit js: runtime.renderPlanMode');
    assert.equal('renderPlanFallback' in explicitJs, false, 'explicit js: handle exposes no renderPlanFallback');
    assert.equal('renderPlanFallback' in explicitJs.runtime, false, 'explicit js: runtime exposes no renderPlanFallback');
    assert.equal(explicitJs.runtime.renderPlanCore, null, 'explicit js: no kernel adapter');
    const jsFrame = explicitJs.renderFrame(16);
    assert.equal(jsFrame.rendered, true, 'explicit js: frame renders');
    assert.equal(jsFrame.instanceCount, 1, 'explicit js: single box instance');
    assert.equal(jsFrame.drawnBoxes, 1, 'explicit js: one drawn box');
    const jsStats = explicitJs.getStats();
    assert.equal(jsStats.kernelPlanBuilds, 0, 'explicit js: kernel plan builds stay 0');
    assert.equal(jsStats.kernelFallbacks, 0, 'explicit js: kernel fallbacks stay 0');
    assert.equal(jsStats.planBuilds, 1, 'explicit js: JS plan built once');
  } finally {
    disposeQuietly(unset);
    disposeQuietly(explicitJs);
    disposeQuietly(nullDefaults);
  }
});

test('M266 validation: invalid renderPlanMode fails closed INVALID_OPTIONS', () => {
  const platform = createFakePlatform({});
  for (const value of ['wasm', 'JS', '', 1, 0, true, false, {}, []]) {
    expectInvalidOptions(
      () => createAir1RuntimeAssembly({ platform, renderPlanMode: value }),
      /renderPlanMode must be 'js' or 'kernel'/,
    );
  }
  // Invalid values also fail closed on a fully valid option set.
  const baked = bakeCssTextsToPrecompiledTable(BOX_RULES);
  expectInvalidOptions(
    () => createAir1RuntimeAssembly({
      platform,
      shaperWasmBytes: FONT_WASM,
      html: BOX_HTML,
      precompiledRules: baked.table,
      viewport: VIEWPORT,
      renderPlanMode: 'bogus',
    }),
    /renderPlanMode/,
  );
  // Valid null/undefined values keep defaults.
  const handle = buildAssembly({ extra: { renderPlanMode: null } });
  try {
    assert.equal(handle.renderPlanMode, 'kernel');
    assert.equal('renderPlanFallback' in handle, false, 'removed renderPlanFallback option is not exposed');
  } finally {
    disposeQuietly(handle);
  }
});

test('M266/M387 kernel mode: dist-v3 unifiedCore forwards to runtime kernel adapter without a resolver (default and explicit kernel)', () => {
  const jsHandle = buildAssembly({ extra: { renderPlanMode: 'js' } });
  const defaultHandle = buildAssembly({ extra: { unifiedCore: freshCoreBinding() } });
  const kernelHandle = buildAssembly({
    extra: { unifiedCore: freshCoreBinding(), renderPlanMode: 'kernel' },
  });
  // Regression guard: explicit js mode without a resolver still keeps the raw
  // unifiedCore binding out of the runtime render-plan sources (M132 contract unchanged).
  const jsWithCore = buildAssembly({ extra: { unifiedCore: freshCoreBinding(), renderPlanMode: 'js' } });
  try {
    assert.equal(jsHandle.renderPlanMode, 'js');
    assert.equal(defaultHandle.renderPlanMode, 'kernel');
    assert.equal(defaultHandle.runtime.renderPlanMode, 'kernel');
    assert.equal('renderPlanFallback' in defaultHandle, false);
    assert.ok(defaultHandle.runtime.renderPlanCore, 'default kernel mode resolved a render-plan core adapter');
    assert.equal(defaultHandle.runtime.renderPlanCore.coreAbiVersion, 3, 'dist-v3 core adapter reports ABI 3');
    assert.equal(kernelHandle.renderPlanMode, 'kernel');
    assert.equal(kernelHandle.runtime.renderPlanMode, 'kernel');
    assert.equal('renderPlanFallback' in kernelHandle, false);
    assert.ok(kernelHandle.runtime.renderPlanCore, 'kernel mode resolved a render-plan core adapter');
    assert.equal(kernelHandle.runtime.renderPlanCore, kernelHandle.runtime.renderPlanKernel, 'adapter exposed through both accessors');
    assert.equal(kernelHandle.runtime.renderPlanCore.coreAbiVersion, 3, 'dist-v3 core adapter reports ABI 3');

    const jsFrame = jsHandle.renderFrame(16);
    const defaultFrame = defaultHandle.renderFrame(16);
    const kernelFrame = kernelHandle.renderFrame(16);
    assert.equal(jsFrame.rendered, true);
    assert.equal(defaultFrame.rendered, true, `default kernel frame rendered: ${defaultFrame.error}`);
    assert.equal(kernelFrame.rendered, true, `kernel frame rendered: ${kernelFrame.error}`);
    assert.deepEqual(frameFingerprint(defaultFrame), frameFingerprint(jsFrame), 'default kernel frame parity vs js oracle');
    assert.deepEqual(frameFingerprint(kernelFrame), frameFingerprint(jsFrame), 'kernel frame parity vs js oracle');
    for (const [label, handle] of [['default', defaultHandle], ['explicit kernel', kernelHandle]]) {
      const stats = handle.getStats();
      assert.equal(stats.kernelPlanBuilds, 1, `${label}: frame built through the kernel adapter`);
      assert.equal(stats.kernelFallbacks, 0, `${label}: no silent JS fallback`);
      assert.equal(stats.planBuilds, 1, `${label}: plan build counted once`);
    }

    assert.equal(jsWithCore.renderPlanMode, 'js');
    assert.equal(jsWithCore.runtime.renderPlanCore, null, 'js mode keeps renderPlanCore null without a resolver');
    assert.equal(jsWithCore.runtime.renderPlanKernel, null, 'js mode keeps renderPlanKernel null without a resolver');
    const jsCoreFrame = jsWithCore.renderFrame(16);
    assert.equal(jsCoreFrame.rendered, true);
    assert.equal(jsWithCore.getStats().kernelPlanBuilds, 0, 'js mode never touches the kernel adapter');
  } finally {
    disposeQuietly(jsHandle);
    disposeQuietly(defaultHandle);
    disposeQuietly(kernelHandle);
    disposeQuietly(jsWithCore);
  }
});

test('M266 kernel mode: explicit renderPlanCore binding renders and a missing core fails closed at frame time', () => {
  const core = freshCoreBinding();
  const kernelHandle = buildAssembly({
    extra: {
      renderPlanMode: 'kernel',
      renderPlanCore: { exports: core.exports, memory: core.memory },
    },
  });
  const noCoreHandle = buildAssembly({ extra: { renderPlanMode: 'kernel' } });
  try {
    assert.equal(kernelHandle.renderPlanMode, 'kernel');
    const frame = kernelHandle.renderFrame(16);
    assert.equal(frame.rendered, true, `explicit renderPlanCore frame rendered: ${frame.error}`);
    assert.equal(frame.instanceCount, 1);
    assert.equal(kernelHandle.getStats().kernelPlanBuilds, 1);
    assert.equal(kernelHandle.getStats().kernelFallbacks, 0);

    assert.equal(noCoreHandle.renderPlanMode, 'kernel');
    assert.equal(noCoreHandle.runtime.renderPlanCore, null, 'no core source resolved');
    const failed = noCoreHandle.renderFrame(16);
    assert.equal(failed.rendered, false, 'kernel mode without a core fails closed');
    assert.equal(failed.code, RENDER_PLAN_KERNEL_ERROR.KERNEL_UNAVAILABLE);
    assert.match(String(failed.error), /render-plan core adapter/);
    const stats = noCoreHandle.getStats();
    assert.equal(stats.kernelPlanBuilds, 0);
    assert.equal(stats.failedFrames, 1);
  } finally {
    disposeQuietly(kernelHandle);
    disposeQuietly(noCoreHandle);
  }
});

test('M413 renderPlanFallback removal: unsupported kernel feature fails closed and cannot be rescued', () => {
  const composite = { composite() {} };
  const jsHandle = buildAssembly({ rules: FILTER_RULES, extra: { composite, renderPlanMode: 'js' } });
  const kernelHandle = buildAssembly({
    rules: FILTER_RULES,
    extra: { composite, renderPlanMode: 'kernel', renderPlanCore: freshCoreBinding() },
  });
  // A stale renderPlanFallback option is no longer recognized: it is ignored
  // and cannot route a typed kernel error back to the JS oracle.
  const staleFallbackHandle = buildAssembly({
    rules: FILTER_RULES,
    extra: {
      composite,
      renderPlanMode: 'kernel',
      renderPlanFallback: 'js',
      renderPlanCore: freshCoreBinding(),
    },
  });
  try {
    const jsFrame = jsHandle.renderFrame(16);
    assert.equal(jsFrame.rendered, true, `js filter frame rendered: ${jsFrame.error}`);

    for (const [label, handle] of [['kernel', kernelHandle], ['stale fallback option', staleFallbackHandle]]) {
      assert.equal('renderPlanFallback' in handle, false, `${label}: handle exposes no renderPlanFallback`);
      assert.equal('renderPlanFallback' in handle.runtime, false, `${label}: runtime exposes no renderPlanFallback`);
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
    disposeQuietly(jsHandle);
    disposeQuietly(kernelHandle);
    disposeQuietly(staleFallbackHandle);
  }
});
