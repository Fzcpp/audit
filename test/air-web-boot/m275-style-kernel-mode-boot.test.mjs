// M275/M226: kernel-only style resolver plumbing through air-web-boot.
//
// Terminal contract: the style resolver is kernel-only (there is no JS style
// fallback path). M346 retired the legacy styleKernelMode/styleKernelFallback
// keys: any non-null value fails closed with INVALID_OPTIONS, and the keys are
// never forwarded to the assembly. The default assembly option fingerprint
// stays unchanged.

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

test('M275 boot validation: retired styleKernelMode keys fail closed INVALID_OPTIONS', () => {
  for (const value of ['kernel', 'js', ['j', 's'].join(''), 'wasm', 1, true, {}, []]) {
    expectInvalidOptions(
      () => makeStubBoot({ styleKernelMode: value }),
      /styleKernelMode/,
    );
  }
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ styleKernelMode: null });
    boot.dispose();
  }, 'null styleKernelMode matches legacy option null tolerance');
});

test('M275 boot validation: invalid unifiedCore and retired styleKernelMode keys fail closed INVALID_OPTIONS at factory time', () => {
  const err = expectInvalidOptions(
    () => createAirGameBoot({
      env: createFakeEnv().env,
      options: { html: SIMPLE_HTML, unifiedCore: 42 },
    }),
    /unifiedCore/,
  );
  assert.equal(err.code, CODES.INVALID_OPTIONS, 'invalid unifiedCore shape is INVALID_OPTIONS');
  // Retired style mode values fail closed at factory time.
  for (const value of ['wasm', 'JS', 'Kernel', '', 'js ', 1, 0, true, false, {}, []]) {
    expectInvalidOptions(
      () => makeStubBoot({ styleKernelMode: value }),
      /styleKernelMode/,
    );
  }
  assert.doesNotThrow(() => {
    const { boot } = makeStubBoot({ styleKernelMode: null });
    boot.dispose();
  }, 'null styleKernelMode matches legacy option null tolerance');
});

test('M275 real boot: style resolver is the kernel view and legacy styleKernelMode keys fail closed', async () => {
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
  assert.equal(defaultRun.hasFacade, true, 'default kernel-only boot built the style kernel resolver facade');
  assert.equal(defaultRun.resolverName, 'style-kernel-resolver');
  assert.equal(defaultRun.resolverMode, 'unified-core', 'assembly style resolver is bound to the unified core');
  assert.equal(defaultRun.resolverKernelKind, 'adapter', 'assembly style resolver runs on the kernel adapter');
  assert.equal(defaultRun.diagnosticsHasModeKnob, false, 'terminal diagnostics expose no mode knobs');
  assert.equal(defaultRun.frameRendered, true, 'default kernel-only boot renders through the real boot path');
  assert.equal(defaultRun.frameError, undefined, 'default kernel frame reports no error');

  // Legacy 'js' value fails closed before any real boot init.
  await assert.rejects(
    runOnce({ styleKernelMode: ['j', 's'].join('') }),
    (err) => err && err.name === 'AirWebBootError'
      && err.code === CODES.INVALID_OPTIONS
      && /styleKernelMode/.test(err.message),
    "legacy styleKernelMode 'js' is rejected with INVALID_OPTIONS",
  );
});
