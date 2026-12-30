// M266: render-plan mode / fallback plumbing through air-web-boot
// (`options.renderPlanMode` / `options.renderPlanFallback` -> assembly).
//
// Covers: unset options are not forwarded (assembly default kernel applies
// since M387), explicit values forward verbatim alongside the existing
// render-plan kernel sources, invalid values fail closed INVALID_OPTIONS at
// factory time, and the real assembly path renders through the kernel adapter
// with the dist-v3 core by default (and explicit `renderPlanMode: 'js'` keeps
// the JS oracle).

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

test('M266 boot default: unset renderPlanMode / renderPlanFallback are not forwarded to the assembly', async () => {
  const { boot, createAssembly } = makeStubBoot();
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('renderPlanMode' in record.options, false, 'unset renderPlanMode stays absent');
    assert.equal('renderPlanFallback' in record.options, false, 'unset renderPlanFallback stays absent');
  } finally {
    boot.dispose();
  }
});

test('M266 boot forwards renderPlanMode / renderPlanFallback verbatim to the assembly', async () => {
  const fakeCore = { __m266RenderPlanCore: true };
  const { boot, createAssembly } = makeStubBoot({
    renderPlanMode: 'kernel',
    renderPlanFallback: 'js',
    renderPlanCore: fakeCore,
  });
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal(record.options.renderPlanMode, 'kernel', 'kernel mode forwarded verbatim');
    assert.equal(record.options.renderPlanFallback, 'js', 'fallback forwarded verbatim');
    assert.equal(record.options.renderPlanCore, fakeCore, 'existing render-plan source forwarding unchanged');
  } finally {
    boot.dispose();
  }

  const jsBoot = makeStubBoot({ renderPlanMode: 'js', renderPlanFallback: null });
  try {
    await jsBoot.boot.init();
    const record = jsBoot.createAssembly.instances[0].record;
    assert.equal(record.options.renderPlanMode, 'js', "explicit 'js' mode forwarded verbatim");
    assert.equal(record.options.renderPlanFallback, null, 'explicit null fallback forwarded verbatim and normalized by the assembly');
  } finally {
    jsBoot.boot.dispose();
  }
});

test('M266 boot validation: invalid renderPlanMode / renderPlanFallback fail closed INVALID_OPTIONS at factory time', () => {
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
  for (const value of ['kernel', 'JS', '', 1, 0, true, false, {}, []]) {
    const createAssembly = createStubAssemblyFactory();
    expectInvalidOptions(
      () => createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly },
          renderPlanFallback: value,
        },
      }),
      /options\.renderPlanFallback only accepts 'js'/,
    );
    assert.equal(createAssembly.instances.length, 0, `invalid renderPlanFallback ${String(value)} never reaches the assembly`);
  }
  // Valid default-compatible values are accepted.
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ renderPlanMode: null, renderPlanFallback: null });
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
        renderPlanFallback: handle.renderPlanFallback,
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
  assert.equal(defaultRun.renderPlanFallback, null);
  assert.equal(defaultRun.frame.rendered, true, `default boot renders: ${defaultRun.frame.error}`);
  assert.ok(defaultRun.frame.assembly.instanceCount > 0, 'default boot drew instances');
  assert.ok(defaultRun.draws >= 1, 'WebGL2 draw calls submitted in default kernel mode');
  assert.equal(defaultRun.stats.kernelPlanBuilds, 1, 'default frame built through the kernel adapter');
  assert.equal(defaultRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(defaultRun.stats.planBuilds, 1);

  const jsRun = await renderOnce({ renderPlanMode: 'js' });
  assert.equal(jsRun.renderPlanMode, 'js');
  assert.equal(jsRun.runtimeMode, 'js');
  assert.equal(jsRun.renderPlanFallback, null);
  assert.equal(jsRun.frame.rendered, true, `explicit js boot renders: ${jsRun.frame.error}`);
  assert.equal(jsRun.stats.kernelPlanBuilds, 0);
  assert.equal(jsRun.stats.planBuilds, 1);

  const kernelRun = await renderOnce({ renderPlanMode: 'kernel' });
  assert.equal(kernelRun.renderPlanMode, 'kernel');
  assert.equal(kernelRun.runtimeMode, 'kernel');
  assert.equal(kernelRun.renderPlanFallback, null);
  assert.equal(kernelRun.frame.rendered, true, `kernel boot renders: ${kernelRun.frame.error}`);
  assert.equal(kernelRun.frame.assembly.instanceCount, jsRun.frame.assembly.instanceCount, 'instance count parity vs js boot');
  assert.equal(kernelRun.frame.assembly.instanceCount, defaultRun.frame.assembly.instanceCount, 'instance count parity vs default kernel boot');
  assert.ok(kernelRun.draws >= 1, 'WebGL2 draw calls submitted in kernel mode');
  assert.equal(kernelRun.stats.kernelPlanBuilds, 1, 'frame built through the kernel adapter');
  assert.equal(kernelRun.stats.kernelFallbacks, 0, 'no silent JS fallback');
  assert.equal(kernelRun.stats.planBuilds, 1);

  const fallbackRun = await renderOnce({ renderPlanMode: 'kernel', renderPlanFallback: 'js' });
  assert.equal(fallbackRun.renderPlanMode, 'kernel');
  assert.equal(fallbackRun.renderPlanFallback, 'js', 'fallback option reaches the runtime through boot');
  assert.equal(fallbackRun.frame.rendered, true);
  assert.equal(fallbackRun.stats.kernelPlanBuilds, 1, 'fallback option does not change the kernel build path when the kernel succeeds');
  assert.equal(fallbackRun.stats.kernelFallbacks, 0);
});
