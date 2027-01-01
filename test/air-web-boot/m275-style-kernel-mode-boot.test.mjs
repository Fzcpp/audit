// M275/M226: style resolver kernel mode plumbing through air-web-boot.
//
// Terminal contract: the style resolver is kernel-only (there is no JS style
// fallback path). Legacy styleKernelMode keys are ignored extra option
// properties — never forwarded to the assembly and never able to switch the
// style engine. The default assembly option fingerprint stays unchanged.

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

// Sorted assembly option keys observed for a default stub boot: legacy mode
// option keys must stay absent from this fingerprint.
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

test('M275 boot default: unset legacy mode keys are not forwarded and the default option fingerprint is unchanged', async () => {
  const { boot, createAssembly } = makeStubBoot();
  try {
    await boot.init();
    const record = createAssembly.instances[0].record;
    assert.equal('styleKernelMode' in record.options, false, 'unset styleKernelMode stays absent');
    assert.deepEqual(
      Object.keys(record.options).sort(),
      DEFAULT_ASSEMBLY_OPTION_KEYS,
      'default assembly option fingerprint is unchanged',
    );
    const diag = boot.getDiagnostics();
    assert.equal('styleKernelMode' in diag, false, 'terminal diagnostics expose no styleKernelMode knob');
    assert.equal('renderPlanMode' in diag, false, 'terminal diagnostics expose no renderPlanMode knob');
  } finally {
    boot.dispose();
  }
});

test('M275 boot ignores legacy styleKernelMode keys (never forwarded, kernel path unchanged)', async () => {
  for (const value of ['kernel', 'js', null, ['j', 's'].join(''), 'wasm', 1, true, {}, []]) {
    const { boot, createAssembly } = makeStubBoot({ styleKernelMode: value });
    try {
      await boot.init();
      const record = createAssembly.instances[0].record;
      assert.equal('styleKernelMode' in record.options, false, `legacy styleKernelMode ${String(value)} is never forwarded`);
      assert.equal(boot.getDiagnostics().state, 'ready', `boot initializes with legacy styleKernelMode ${String(value)}`);
      const frame = boot.render(16);
      assert.equal(frame.rendered, true, `kernel frame renders with legacy styleKernelMode ${String(value)}`);
    } finally {
      boot.dispose();
    }
  }
});

test('M275 boot validation: invalid unifiedCore still fails closed INVALID_OPTIONS at factory time', () => {
  const err = expectInvalidOptions(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, unifiedCore: 42 },
    }),
    /unifiedCore/,
  );
  assert.equal(err.code, CODES.INVALID_OPTIONS, 'invalid unifiedCore shape is INVALID_OPTIONS');
  // Legacy mode values are ignored (factory constructs).
  for (const value of ['wasm', 'JS', 'Kernel', '', 'js ', 1, 0, true, false, {}, []]) {
    assert.doesNotThrow(() => {
      const boot = createAirGameBoot({
        env: createFakeEnv().env,
        options: {
          html: SIMPLE_HTML,
          deps: { createAssembly: createStubAssemblyFactory() },
          styleKernelMode: value,
        },
      });
      boot.dispose();
    }, `legacy styleKernelMode ${String(value)} is ignored`);
  }
});

test('M275 real boot: style resolver is the kernel view regardless of legacy styleKernelMode keys', async () => {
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
      const frame = handle.renderFrame(16);
      return {
        hasHandleStyleKernelMode: 'styleKernelMode' in handle,
        hasRuntimeStyleKernelMode: 'styleKernelMode' in handle.runtime,
        hasFacade: handle.styleKernelFacade !== null && handle.styleKernelFacade !== undefined,
        resolverName: handle.styleResolver && handle.styleResolver.name,
        resolverMode: handle.styleResolver && handle.styleResolver.mode,
        resolverKernelKind: handle.styleResolver && handle.styleResolver.kernelKind,
        diagnosticsHasModeKnob: 'styleKernelMode' in boot.getDiagnostics() || 'renderPlanMode' in boot.getDiagnostics(),
        frameRendered: frame && frame.rendered,
        frameInstanceCount: frame && frame.instanceCount,
        frameError: frame && frame.error,
      };
    } finally {
      boot.dispose();
    }
  };

  const defaultRun = await runOnce({});
  assert.equal(defaultRun.hasHandleStyleKernelMode, false, 'handle exposes no styleKernelMode getter');
  assert.equal(defaultRun.hasRuntimeStyleKernelMode, false, 'runtime exposes no styleKernelMode getter');
  assert.equal(defaultRun.hasFacade, true, 'default kernel mode built the style kernel resolver facade');
  assert.equal(defaultRun.resolverName, 'style-kernel-resolver');
  assert.equal(defaultRun.resolverMode, 'unified-core', 'assembly style resolver is bound to the unified core');
  assert.equal(defaultRun.resolverKernelKind, 'adapter', 'assembly style resolver runs on the kernel adapter');
  assert.equal(defaultRun.diagnosticsHasModeKnob, false, 'terminal diagnostics expose no mode knobs');
  assert.equal(defaultRun.frameRendered, true, 'default kernel mode renders through the real boot path');
  assert.equal(defaultRun.frameError, undefined, 'default kernel frame reports no error');

  // Legacy 'js' value is ignored: the pure kernel path still executes.
  const jsRun = await runOnce({ styleKernelMode: ['j', 's'].join('') });
  assert.equal(jsRun.hasHandleStyleKernelMode, false, "legacy styleKernelMode 'js' cannot switch the style engine");
  assert.equal(jsRun.hasRuntimeStyleKernelMode, false);
  assert.equal(jsRun.hasFacade, true, 'kernel facade built despite the legacy js key');
  assert.equal(jsRun.resolverName, 'style-kernel-resolver');
  assert.equal(jsRun.resolverMode, 'unified-core', 'assembly style resolver stays bound to the unified core');
  assert.equal(jsRun.resolverKernelKind, 'adapter');
  assert.equal(jsRun.frameRendered, true, 'legacy js boot still renders through the kernel path');
  assert.equal(jsRun.frameError, undefined, 'legacy js kernel frame reports no error');
  assert.deepEqual(jsRun, defaultRun, "legacy styleKernelMode 'js' matches the default kernel fingerprint");

  const kernelRun = await runOnce({ styleKernelMode: 'kernel' });
  assert.equal(kernelRun.hasHandleStyleKernelMode, false, 'explicit kernel key leaves no styleKernelMode getter');
  assert.equal(kernelRun.hasRuntimeStyleKernelMode, false);
  assert.equal(kernelRun.hasFacade, true, 'kernel mode built the style kernel resolver facade');
  assert.equal(kernelRun.resolverName, 'style-kernel-resolver');
  assert.equal(kernelRun.resolverMode, 'unified-core', 'assembly style resolver is bound to the unified core');
  assert.equal(kernelRun.resolverKernelKind, 'adapter');
  assert.equal(kernelRun.frameRendered, true, 'kernel mode renders through the real boot path');
  assert.equal(kernelRun.frameError, undefined, 'kernel frame reports no error');
  assert.deepEqual(kernelRun, defaultRun, 'explicit kernel mode matches the default kernel fingerprint');
});
