// M266/M413/M226: render-plan option plumbing through air-web-boot is
// kernel-only (no JS render-plan fallback path).
//
// Terminal contract: the engine always renders through the kernel render-plan
// adapter. M346 retired the legacy render-plan mode keys (renderPlanMode,
// renderPlanFallback): any non-null value fails closed with INVALID_OPTIONS,
// and they are never forwarded to the assembly. Invalid unifiedCore inputs
// still fail closed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createAirGameBoot,
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readCoreWasm,
} from './helpers.mjs';

const SIMPLE_HTML = '<html><body><p>render-plan mode</p></body></html>';
const STYLED_HTML = '<html><head><style>.box{width:120px;height:40px;background:#ff0000}</style></head><body><div class="box"></div></body></html>';
const STYLED_CSS = '.box{width:120px;height:40px;background:#ff0000}';
const BAKED = bakeCssTextsToPrecompiledTable([STYLED_CSS]);

function makeStubBoot(extraOptions = {}) {
  const createAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
      ...extraOptions,
    },
  });
  return { boot, createAssembly };
}

function expectInvalidOptions(fn, messagePattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected createAirGameBoot to throw');
  assert.equal(caught.name, 'AirWebBootError', `expected AirWebBootError, got ${caught && caught.name}`);
  assert.equal(caught.code, CODES.INVALID_OPTIONS, `expected ${CODES.INVALID_OPTIONS}, got ${caught && caught.code}: ${caught && caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

test('M266 boot default: unset legacy render-plan mode keys are not forwarded to the assembly', async () => {
  const { boot, createAssembly } = makeStubBoot();
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'unset legacy render-plan mode key stays absent');
    assert.equal('renderPlanFallback' in record.options, false, 'removed render-plan fallback key is not a boot option');
  } finally {
    boot.dispose();
  }
});

test('M266 boot: retired render-plan mode keys fail closed and render-plan core sources are still forwarded', async () => {
  expectInvalidOptions(() => makeStubBoot({ renderPlanMode: 'kernel' }), /renderPlanMode/);
  expectInvalidOptions(() => makeStubBoot({ renderPlanFallback: 'js' }), /renderPlanFallback/);

  const fakeCore = { __m266RenderPlanCore: true };
  const { boot, createAssembly } = makeStubBoot({ renderPlanCore: fakeCore });
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'render-plan mode key is never forwarded');
    assert.equal(record.options.renderPlanCore, fakeCore, 'existing render-plan source forwarding unchanged');
    assert.equal('renderPlanFallback' in record.options, false, 'removed render-plan fallback key is not forwarded');
  } finally {
    boot.dispose();
  }
});

test('M266 boot validation: legacy render-plan mode keys fail closed; invalid unifiedCore still fails closed', () => {
  for (const value of ['wasm', ['j', 's'].join(''), 'JS', '', 1, 0, true, false, {}, []]) {
    expectInvalidOptions(() => makeStubBoot({ renderPlanMode: value }), /renderPlanMode/);
  }
  // null matches the legacy option null tolerance.
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ renderPlanMode: null });
    boot.dispose();
  });
  // The retired render-plan fallback option fails closed too.
  expectInvalidOptions(() => makeStubBoot({ renderPlanFallback: 'kernel' }), /renderPlanFallback/);
  // Negative fail-closed teeth: an invalid unifiedCore shape is still rejected.
  const err = expectInvalidOptions(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, unifiedCore: 'not-a-core' },
    }),
    /unifiedCore/,
  );
  assert.equal(err.name, 'AirWebBootError');
});

test('M266/M387 real boot: render-plan runs through the kernel adapter and retired render-plan mode keys fail closed', async () => {
  const renderOnce = async (extraOptions) => {
    const gl = createMockGL2({});
    const envBundle = createFakeEnv({ gl });
    const boot = createAirGameBoot({
      env: envBundle.env,
      options: {
        html: STYLED_HTML,
        precompiledRules: BAKED.bytes,
        keyframes: BAKED.keyframes,
        coreWasm: readCoreWasm(),
        ...extraOptions,
      },
    });
    try {
      await boot.init();
      const handle = boot.runtimeHandle;
      assert.ok(handle, 'real assembly handle exposed');
      const frame = boot.render(16);
      const renderPlanCore = handle.runtime.renderPlanCore;
      return {
        hasHandleRenderPlanMode: 'renderPlanMode' in handle,
        hasRuntimeRenderPlanMode: 'renderPlanMode' in handle.runtime,
        hasRenderPlanFallback: 'renderPlanFallback' in handle,
        renderPlanCoreMode: renderPlanCore ? renderPlanCore.mode : null,
        renderPlanCoreAbi: renderPlanCore ? renderPlanCore.coreAbiVersion : null,
        frame,
        draws: gl.state.draws.length,
        stats: handle.getStats(),
      };
    } finally {
      boot.dispose();
    }
  };

  const defaultRun = await renderOnce({});
  assert.equal(defaultRun.hasHandleRenderPlanMode, false, 'handle exposes no renderPlanMode getter');
  assert.equal(defaultRun.hasRuntimeRenderPlanMode, false, 'runtime exposes no renderPlanMode getter');
  assert.equal(defaultRun.renderPlanCoreMode, 'core', 'kernel render-plan core adapter bound by default');
  assert.equal(defaultRun.renderPlanCoreAbi, 5, 'kernel render-plan core adapter bound to the ABI 5 core');
  assert.equal(defaultRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(defaultRun.frame.rendered, true, `default boot renders: ${defaultRun.frame.error}`);
  assert.ok(defaultRun.frame.assembly.instanceCount > 0, 'default boot drew instances');
  assert.ok(defaultRun.draws >= 1, 'WebGL2 draw calls submitted in default kernel-only boot');
  assert.equal(defaultRun.stats.kernelPlanBuilds, 1, 'default frame built through the kernel adapter');
  assert.equal(defaultRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(defaultRun.stats.planBuilds, 1);
  assert.equal(defaultRun.stats.renderPlan.mode, 'kernel', 'render-plan telemetry reports kernel mode');

  // Retired mode keys fail closed before any real boot init.
  await assert.rejects(
    renderOnce({ renderPlanMode: ['j', 's'].join('') }),
    (err) => err && err.name === 'AirWebBootError'
      && err.code === CODES.INVALID_OPTIONS
      && /renderPlanMode/.test(err.message),
    "retired renderPlanMode 'js' is rejected with INVALID_OPTIONS",
  );

  const kernelRun = await renderOnce({});
  assert.equal(kernelRun.hasHandleRenderPlanMode, false);
  assert.equal(kernelRun.hasRuntimeRenderPlanMode, false);
  assert.equal(kernelRun.renderPlanCoreMode, 'core');
  assert.equal(kernelRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(kernelRun.frame.rendered, true, `repeated kernel boot renders: ${kernelRun.frame.error}`);
  assert.equal(kernelRun.frame.assembly.instanceCount, defaultRun.frame.assembly.instanceCount, 'instance count parity vs default kernel boot');
  assert.ok(kernelRun.draws >= 1, 'WebGL2 draw calls submitted on the kernel path');
  assert.equal(kernelRun.stats.kernelPlanBuilds, 1, 'frame built through the kernel adapter');
  assert.equal(kernelRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(kernelRun.stats.planBuilds, 1);
  assert.equal(kernelRun.stats.renderPlan.mode, 'kernel');

  await assert.rejects(
    renderOnce({ renderPlanFallback: 'js' }),
    (err) => err && err.name === 'AirWebBootError'
      && err.code === CODES.INVALID_OPTIONS
      && /renderPlanFallback/.test(err.message),
    "retired renderPlanFallback 'js' is rejected with INVALID_OPTIONS",
  );
});
