// M266/M413: render-plan mode plumbing through air-web-boot
// (`options.renderPlanMode` -> assembly).
//
// Covers: unset options are not forwarded (assembly default kernel applies
// since M387), explicit values forward verbatim alongside the existing
// render-plan kernel sources, invalid values fail closed INVALID_OPTIONS at
// factory time, and the real assembly path renders through the kernel adapter
// with the dist-v3 core by default (and explicit `renderPlanMode: 'js'` keeps
// the JS oracle). M413: the removed `renderPlanFallback` option is no longer
// validated or forwarded and the handle exposes no `renderPlanFallback` getter.

import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import {
  createAirGameBoot,
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from './helpers.mjs';

const SIMPLE_HTML = '<html><body><p>render-plan mode</p></body></html>';
const STYLED_HTML = '<html><head><style>.box{width:120px;height:40px;background:#ff0000}</style></head><body><div class="box"></div></body></html>';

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

test('M266 boot forwards renderPlanMode verbatim to the assembly', async () => {
  const fakeCore = { __m266RenderPlanCore: true };
  const { boot, createAssembly } = makeStubBoot({
    renderPlanMode: 'kernel',
    renderPlanCore: fakeCore,
  });
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal(record.options.renderPlanMode, 'kernel', 'kernel mode forwarded verbatim');
    assert.equal(record.options.renderPlanCore, fakeCore, 'existing render-plan source forwarding unchanged');
    assert.equal('renderPlanFallback' in record.options, false, 'removed renderPlanFallback is not forwarded');
  } finally {
    boot.dispose();
  }

  const jsBoot = makeStubBoot({ renderPlanMode: 'js' });
  try {
    await jsBoot.boot.init();
    const record = jsBoot.createAssembly.instances[0].record;
    assert.equal(record.options.renderPlanMode, 'js', "explicit 'js' mode forwarded verbatim");
    assert.equal('renderPlanFallback' in record.options, false, 'removed renderPlanFallback is not forwarded');
  } finally {
    jsBoot.boot.dispose();
  }

  const staleFallbackBoot = makeStubBoot({ renderPlanMode: 'kernel', renderPlanFallback: 'js' });
  try {
    await staleFallbackBoot.boot.init();
    const record = staleFallbackBoot.createAssembly.instances[0].record;
    assert.equal('renderPlanFallback' in record.options, false, 'stale renderPlanFallback option is dropped at boot');
  } finally {
    staleFallbackBoot.boot.dispose();
  }
});

test('M266 boot validation: invalid renderPlanMode fails closed INVALID_OPTIONS at factory time', () => {
  for (const value of ['wasm', 'JS', '', 1, 0, true, false, {}, []]) {
    const createAssembly = createStubAssemblyFactory();
    expectInvalidOptions(
      () => createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly },
          renderPlanMode: value,
        },
      }),
      /options\.renderPlanMode must be 'js' or 'kernel'/,
    );
    assert.equal(createAssembly.instances.length, 0, `invalid renderPlanMode ${String(value)} never reaches the assembly`);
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
});

test('M266/M387 real boot: default renderPlanMode renders through the dist-v3 kernel adapter; explicit js keeps the oracle', async () => {
  const renderOnce = async (extraOptions) => {
    const gl = createMockGL2({});
    const envBundle = createFakeEnv({ gl });
    const boot = createAirGameBoot({
      env: envBundle.env,
      options: { html: STYLED_HTML, ...extraOptions },
    });
    try {
      await boot.init();
      const handle = boot.runtimeHandle;
      assert.ok(handle, 'real assembly handle exposed');
      const frame = boot.render(16);
      return {
        renderPlanMode: handle.renderPlanMode,
        runtimeMode: handle.runtime.renderPlanMode,
        hasRenderPlanFallback: 'renderPlanFallback' in handle,
        frame,
        draws: gl.state.draws.length,
        stats: handle.getStats(),
      };
    } finally {
      boot.dispose();
    }
  };

  const defaultRun = await renderOnce({});
  assert.equal(defaultRun.renderPlanMode, 'kernel');
  assert.equal(defaultRun.runtimeMode, 'kernel');
  assert.equal(defaultRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(defaultRun.frame.rendered, true, `default boot renders: ${defaultRun.frame.error}`);
  assert.ok(defaultRun.frame.assembly.instanceCount > 0, 'default boot drew instances');
  assert.ok(defaultRun.draws >= 1, 'WebGL2 draw calls submitted in default kernel mode');
  assert.equal(defaultRun.stats.kernelPlanBuilds, 1, 'default frame built through the kernel adapter');
  assert.equal(defaultRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(defaultRun.stats.planBuilds, 1);

  const jsRun = await renderOnce({ renderPlanMode: 'js' });
  assert.equal(jsRun.renderPlanMode, 'js');
  assert.equal(jsRun.runtimeMode, 'js');
  assert.equal(jsRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(jsRun.frame.rendered, true, `explicit js boot renders: ${jsRun.frame.error}`);
  assert.equal(jsRun.stats.kernelPlanBuilds, 0);
  assert.equal(jsRun.stats.planBuilds, 1);

  const kernelRun = await renderOnce({ renderPlanMode: 'kernel' });
  assert.equal(kernelRun.renderPlanMode, 'kernel');
  assert.equal(kernelRun.runtimeMode, 'kernel');
  assert.equal(kernelRun.hasRenderPlanFallback, false, 'handle exposes no renderPlanFallback');
  assert.equal(kernelRun.frame.rendered, true, `kernel boot renders: ${kernelRun.frame.error}`);
  assert.equal(kernelRun.frame.assembly.instanceCount, jsRun.frame.assembly.instanceCount, 'instance count parity vs js boot');
  assert.equal(kernelRun.frame.assembly.instanceCount, defaultRun.frame.assembly.instanceCount, 'instance count parity vs default kernel boot');
  assert.ok(kernelRun.draws >= 1, 'WebGL2 draw calls submitted in kernel mode');
  assert.equal(kernelRun.stats.kernelPlanBuilds, 1, 'frame built through the kernel adapter');
  assert.equal(kernelRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(kernelRun.stats.planBuilds, 1);

  const staleFallbackRun = await renderOnce({ renderPlanMode: 'kernel', renderPlanFallback: 'js' });
  assert.equal(staleFallbackRun.renderPlanMode, 'kernel');
  assert.equal(staleFallbackRun.hasRenderPlanFallback, false, 'removed fallback option never reaches the runtime');
  assert.equal(staleFallbackRun.frame.rendered, true);
  assert.equal(staleFallbackRun.stats.kernelPlanBuilds, 1, 'stale fallback option does not change the kernel build path');
  assert.equal(staleFallbackRun.stats.kernelFallbacks, 0);
  assert.equal('fallback' in staleFallbackRun.stats.renderPlan, false, 'renderPlan aggregate has no fallback field');
});
