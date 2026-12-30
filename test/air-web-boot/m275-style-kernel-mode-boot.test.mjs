// M275: style kernel mode plumbing through air-web-boot
// (`options.styleKernelMode` -> assembly `styleKernelMode`, M260 opt-in).
//
// Covers: unset option is not forwarded and the default assembly option
// fingerprint is unchanged, explicit values forward verbatim alongside the
// existing style/rules options, invalid values fail closed INVALID_OPTIONS at
// factory time before the assembly is created, diagnostics report the
// effective mode, and the real assembly path exposes `handle.styleKernelMode`
// / the kernel resolver view when boot selects `styleKernelMode: 'kernel'`.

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

const SIMPLE_HTML = '<html><body><p>style kernel mode</p></body></html>';
const STYLED_HTML = '<html><head><style>.box{width:120px;height:40px;background:#ff0000}</style></head><body><div class="box"></div></body></html>';
const STYLED_CSS = '.box{width:120px;height:40px;background:#ff0000}';

// Sorted assembly option keys observed for a default stub boot (no
// styleKernelMode): the new option must stay absent from this fingerprint.
const DEFAULT_ASSEMBLY_OPTION_KEYS = [
  'baseUrl',
  'cancelFrame',
  'composite',
  'cssTexts',
  'doc',
  'env',
  'now',
  'platform',
  'precompiledRules',
  'publishDiagnostics',
  'requestFrame',
  'resourceMap',
];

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

test('M275 boot default: unset styleKernelMode is not forwarded and the default option fingerprint is unchanged', async () => {
  const { boot, createAssembly } = makeStubBoot();
  try {
    assert.equal(boot.getDiagnostics().styleKernelMode, 'kernel', 'pre-init diagnostics report the kernel default');
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('styleKernelMode' in record.options, false, 'unset styleKernelMode stays absent');
    assert.deepEqual(
      Object.keys(record.options).sort(),
      DEFAULT_ASSEMBLY_OPTION_KEYS,
      'default assembly option fingerprint is unchanged',
    );
    assert.equal(boot.getDiagnostics().styleKernelMode, 'kernel', 'default diagnostics report kernel mode');
  } finally {
    boot.dispose();
  }
});

test('M275 boot forwards styleKernelMode verbatim to the assembly', async () => {
  const kernelBoot = makeStubBoot({ styleKernelMode: 'kernel' });
  try {
    assert.equal(kernelBoot.boot.getDiagnostics().styleKernelMode, 'kernel', 'pre-init diagnostics report the validated option');
    await kernelBoot.boot.init();
    const record = kernelBoot.createAssembly.instances[0].record;
    assert.equal(record.options.styleKernelMode, 'kernel', 'kernel mode forwarded verbatim');
    assert.equal(kernelBoot.boot.getDiagnostics().styleKernelMode, 'kernel', 'diagnostics report kernel mode');
  } finally {
    kernelBoot.boot.dispose();
  }

  const jsBoot = makeStubBoot({ styleKernelMode: 'js' });
  try {
    await jsBoot.boot.init();
    const record = jsBoot.createAssembly.instances[0].record;
    assert.equal(record.options.styleKernelMode, 'js', "explicit 'js' mode forwarded verbatim");
    assert.equal(jsBoot.boot.getDiagnostics().styleKernelMode, 'js');
  } finally {
    jsBoot.boot.dispose();
  }

  const nullBoot = makeStubBoot({ styleKernelMode: null });
  try {
    await nullBoot.boot.init();
    const record = nullBoot.createAssembly.instances[0].record;
    assert.equal(record.options.styleKernelMode, null, 'explicit null forwarded verbatim and normalized by the assembly');
    assert.equal(nullBoot.boot.getDiagnostics().styleKernelMode, 'kernel', 'null option keeps the kernel default in diagnostics');
  } finally {
    nullBoot.boot.dispose();
  }
});

test('M275 boot validation: invalid styleKernelMode fails closed INVALID_OPTIONS at factory time', () => {
  const invalidValues = ['wasm', 'JS', 'Kernel', '', 'js ', 1, 0, true, false, {}, []];
  for (const value of invalidValues) {
    const createAssembly = createStubAssemblyFactory();
    expectInvalidOptions(
      () => createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly },
          styleKernelMode: value,
        },
      }),
      /options\.styleKernelMode must be 'js' or 'kernel'/,
    );
    assert.equal(createAssembly.instances.length, 0, `invalid styleKernelMode ${String(value)} never reaches the assembly`);
  }
  // Valid default-compatible values are accepted.
  for (const value of [undefined, null, 'js', 'kernel']) {
    assert.doesNotThrow(() => {
      const options = { html: SIMPLE_HTML, deps: { createAssembly: createStubAssemblyFactory() } };
      if (value !== undefined) options.styleKernelMode = value;
      const boot = createAirGameBoot({ env: createFakeEnv().env, options });
      boot.dispose();
    }, `styleKernelMode ${String(value)} is accepted`);
  }
});

test('M275 real boot: styleKernelMode=kernel reaches the real assembly and diagnostics report it', async () => {
  const baked = bakeCssTextsToPrecompiledTable([STYLED_CSS]);

  const runOnce = async (extraOptions) => {
    const gl = createMockGL2({});
    const envBundle = createFakeEnv({ gl });
    const boot = createAirGameBoot({
      env: envBundle.env,
      options: {
        html: STYLED_HTML,
        precompiledRules: baked.bytes,
        keyframes: baked.keyframes,
        coreWasm: readCoreWasm(),
        ...extraOptions,
      },
    });
    try {
      await boot.init();
      const handle = boot.runtimeHandle;
      assert.ok(handle, 'real assembly handle exposed');
      // M347 (W3.5 S3): kernel style mode renders; the frame result and the
      // diagnostics still report the kernel mode from the handle.
      const frame = handle.renderFrame(16);
      return {
        styleKernelMode: handle.styleKernelMode,
        hasFacade: handle.styleKernelFacade !== null && handle.styleKernelFacade !== undefined,
        resolverMode: handle.styleResolver && handle.styleResolver.styleKernelMode,
        resolverName: handle.styleResolver && handle.styleResolver.name,
        diagnosticsMode: boot.getDiagnostics().styleKernelMode,
        renderPlanMode: boot.getDiagnostics().renderPlanMode,
        frameRendered: frame && frame.rendered,
        frameInstanceCount: frame && frame.instanceCount,
        frameError: frame && frame.error,
      };
    } finally {
      boot.dispose();
    }
  };

  const jsRun = await runOnce({ styleKernelMode: 'js' });
  assert.equal(jsRun.styleKernelMode, 'js');
  assert.equal(jsRun.hasFacade, false);
  assert.equal(jsRun.resolverMode, undefined);
  assert.equal(jsRun.diagnosticsMode, 'js');
  assert.equal(jsRun.frameRendered, true, 'JS mode renders the fixture');
  assert.equal(jsRun.frameError, undefined);

  const defaultRun = await runOnce({});
  assert.equal(defaultRun.styleKernelMode, 'kernel', 'unset styleKernelMode defaults to kernel (M453)');
  assert.equal(defaultRun.hasFacade, true, 'default kernel mode built the style kernel resolver facade');
  assert.equal(defaultRun.resolverMode, 'kernel', 'assembly style resolver is the kernel view');
  assert.equal(defaultRun.resolverName, 'style-kernel-resolver');
  assert.equal(defaultRun.diagnosticsMode, 'kernel', 'diagnostics report the kernel default from the handle');
  assert.equal(defaultRun.renderPlanMode, 'kernel', 'render plan mode defaults to kernel (M387)');
  assert.equal(defaultRun.frameRendered, true, 'default kernel mode renders through the real boot path');
  assert.equal(defaultRun.frameError, undefined, 'default kernel frame reports no error');
  assert.equal(
    defaultRun.frameInstanceCount,
    jsRun.frameInstanceCount,
    'default kernel frame instance count matches JS mode',
  );

  const kernelRun = await runOnce({ styleKernelMode: 'kernel' });
  assert.equal(kernelRun.styleKernelMode, 'kernel', 'boot forwards styleKernelMode into the real assembly');
  assert.equal(kernelRun.hasFacade, true, 'kernel mode built the style kernel resolver facade');
  assert.equal(kernelRun.resolverMode, 'kernel', 'assembly style resolver is the kernel view');
  assert.equal(kernelRun.resolverName, 'style-kernel-resolver');
  assert.equal(kernelRun.diagnosticsMode, 'kernel', 'diagnostics report the kernel mode from the handle');
  assert.equal(kernelRun.renderPlanMode, 'kernel', 'render plan mode defaults to kernel (M387)');
  assert.equal(kernelRun.frameRendered, true, 'kernel mode renders through the real boot path');
  assert.equal(kernelRun.frameError, undefined, 'kernel frame reports no error');
  assert.deepEqual(kernelRun, defaultRun, 'explicit kernel mode matches the default kernel fingerprint');
});
