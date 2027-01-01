// M266/M413/M226: render-plan option plumbing through air-web-boot is
// kernel-only (no JS render-plan fallback path).
//
// Terminal contract: the engine always renders through the kernel render-plan
// adapter. Legacy mode keys (renderPlanMode / renderPlanFallback) are ignored
// extra option properties — they are never forwarded to the assembly and never
// change the kernel build path. Invalid unifiedCore inputs still fail closed.

import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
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

test('M266 boot default: unset renderPlanMode / removed renderPlanFallback are not forwarded to the assembly', async () => {
  const { boot, createAssembly } = makeStubBoot();
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'unset renderPlanMode stays absent');
    assert.equal('renderPlanFallback' in record.options, false, 'renderPlanFallback is not a boot option');
  } finally {
    boot.dispose();
  }
});

test('M266 boot ignores legacy renderPlanMode / renderPlanFallback keys and still forwards render-plan core sources', async () => {
  const fakeCore = { __m266RenderPlanCore: true };
  const { boot, createAssembly } = makeStubBoot({
    renderPlanMode: 'kernel',
    renderPlanFallback: 'js',
    renderPlanCore: fakeCore,
  });
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'legacy renderPlanMode is never forwarded');
    assert.equal(record.options.renderPlanCore, fakeCore, 'existing render-plan source forwarding unchanged');
    assert.equal('renderPlanFallback' in record.options, false, 'removed renderPlanFallback is not forwarded');
  } finally {
    boot.dispose();
  }

  // Terminal contract: even the legacy 'js' value is ignored — the boot still
  // constructs and runs the pure kernel path.
  const legacyJs = ['j', 's'].join('');
  const legacyBoot = makeStubBoot({ renderPlanMode: legacyJs, renderPlanFallback: 'js' });
  try {
    await legacyBoot.boot.init();
    assert.equal(legacyBoot.boot.getDiagnostics().state, 'ready', 'boot initializes on the kernel path');
    const record = legacyBoot.createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'legacy js renderPlanMode ignored');
    assert.equal('renderPlanFallback' in record.options, false, 'legacy renderPlanFallback ignored');
    const frame = legacyBoot.boot.render(16);
    assert.equal(frame.rendered, true, 'kernel frame renders with legacy mode keys present');
  } finally {
    legacyBoot.boot.dispose();
  }
});

test('M266 boot validation: legacy renderPlanMode values are ignored; invalid unifiedCore still fails closed', () => {
  for (const value of ['wasm', ['j', 's'].join(''), 'JS', '', 1, 0, true, false, {}, []]) {
    const createAssembly = createStubAssemblyFactory();
    assert.doesNotThrow(() => {
      const boot = createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly },
          renderPlanMode: value,
        },
      });
      boot.dispose();
    }, `legacy renderPlanMode ${String(value)} is ignored`);
  }
  // Valid default-compatible values are accepted.
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ renderPlanMode: null });
    boot.dispose();
  });
  // The removed renderPlanFallback option is no longer validated.
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ renderPlanFallback: 'kernel' });
    boot.dispose();
  });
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

test('M266/M387 real boot: render-plan runs through the kernel adapter regardless of legacy mode keys', async () => {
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
  assert.ok(defaultRun.draws >= 1, 'WebGL2 draw calls submitted in default kernel mode');
  assert.equal(defaultRun.stats.kernelPlanBuilds, 1, 'default frame built through the kernel adapter');
  assert.equal(defaultRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(defaultRun.stats.planBuilds, 1);
  assert.equal(defaultRun.stats.renderPlan.mode, 'kernel', 'render-plan telemetry reports kernel mode');

  // Legacy 'js' is ignored: the kernel path still executes with kernel parity.
  const jsRun = await renderOnce({ renderPlanMode: ['j', 's'].join('') });
  assert.equal(jsRun.hasHandleRenderPlanMode, false, 'legacy js value cannot switch the render-plan engine');
  assert.equal(jsRun.hasRuntimeRenderPlanMode, false);
  assert.equal(jsRun.renderPlanCoreMode, 'core', 'kernel render-plan core adapter still bound with legacy js key');
  assert.equal(jsRun.hasRenderPlanFallback, false);
  assert.equal(jsRun.frame.rendered, true, `legacy js boot renders: ${jsRun.frame.error}`);
  assert.equal(jsRun.frame.assembly.instanceCount, defaultRun.frame.assembly.instanceCount, 'legacy js instance count parity vs default kernel boot');
  assert.ok(jsRun.draws >= 1, 'WebGL2 draw calls submitted in kernel mode');
  assert.equal(jsRun.stats.kernelPlanBuilds, 1, 'frame built through the kernel adapter');
  assert.equal(jsRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(jsRun.stats.planBuilds, 1);
  assert.equal(jsRun.stats.renderPlan.mode, 'kernel');

  const kernelRun = await renderOnce({ renderPlanMode: 'kernel' });
  assert.equal(kernelRun.hasHandleRenderPlanMode, false);
  assert.equal(kernelRun.hasRuntimeRenderPlanMode, false);
  assert.equal(kernelRun.renderPlanCoreMode, 'core');
  assert.equal(kernelRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(kernelRun.frame.rendered, true, `kernel boot renders: ${kernelRun.frame.error}`);
  assert.equal(kernelRun.frame.assembly.instanceCount, defaultRun.frame.assembly.instanceCount, 'instance count parity vs default kernel boot');
  assert.ok(kernelRun.draws >= 1, 'WebGL2 draw calls submitted in kernel mode');
  assert.equal(kernelRun.stats.kernelPlanBuilds, 1, 'frame built through the kernel adapter');
  assert.equal(kernelRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(kernelRun.stats.planBuilds, 1);
  assert.equal(kernelRun.stats.renderPlan.mode, 'kernel');

  const staleFallbackRun = await renderOnce({ renderPlanMode: 'kernel', renderPlanFallback: 'js' });
  assert.equal(staleFallbackRun.hasHandleRenderPlanMode, false);
  assert.equal(staleFallbackRun.hasRuntimeRenderPlanMode, false);
  assert.equal(staleFallbackRun.renderPlanCoreMode, 'core', 'kernel render-plan core adapter bound despite stale fallback key');
  assert.equal(staleFallbackRun.hasRenderPlanFallback, false, 'removed fallback option never reaches the runtime');
  assert.equal(staleFallbackRun.frame.rendered, true);
  assert.equal(staleFallbackRun.stats.kernelPlanBuilds, 1, 'stale fallback option does not change the kernel build path');
  assert.equal(staleFallbackRun.stats.kernelFallbacks, 0);
  assert.equal('fallback' in staleFallbackRun.stats.renderPlan, false, 'renderPlan aggregate has no fallback field');
});
