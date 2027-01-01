// M510/M226: terminal kernel-only option contract for Web boot and wx-air-boot.
//
// Pins the unified final-form semantics:
//   - M346 retired styleKernelMode/renderPlanMode (and the styleKernelFallback/
//     renderPlanFallback knobs): passing any non-null value fails closed typed
//     with AIR_WEB_BOOT_INVALID_OPTIONS at factory time — there is no JS path;
//   - a keyless createAirGameBoot runs the pure kernel path on the real dist
//     ABI 5 core (kernel render-plan builds, zero JS fallbacks, kernel resolver
//     view) and its diagnostics no longer expose mode knobs;
//   - an invalid unifiedCore (non-ABI 5) still fails closed typed;
//   - createWxAirBoot enforces the strict WX_AIR_BOOT_OPTION_KEYS schema
//     allowlist: the removed mode keys are unknown options and fail closed with
//     typed WX_AIR_BOOT_INVALID_OPTIONS before any host/wasm work, while the
//     omitted shape passes option validation and fails later on the missing
//     document.
// Pure Node with mocked fetch/GL; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { resolveCoreWasmUrl } from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import {
  WX_AIR_BOOT_ERROR_CODES,
  WxAirBootError,
  createWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakeEnv, createMockGL2 } from './helpers.mjs';

const BASE = 'https://games.test/m510/index.html';
const CORE_V5_URL = resolveCoreWasmUrl(BASE);
const CORE_V5_BYTES = readDist('crates/audit-core/dist/audit_core.wasm');

const CSS = '.box{width:120px;height:40px;background:#ff0000}';
const HTML = `<html><head><style>${CSS}</style></head><body><div class="box">A</div></body></html>`;
const BAKED = bakeCssTextsToPrecompiledTable([CSS]);

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints: [0x20, 0x41],
    advancesUnits: [500, 500],
  });
}

function baseBootOptions(extra = {}) {
  return {
    html: HTML,
    precompiledRules: BAKED.bytes,
    keyframes: BAKED.keyframes,
    fontAsset: testFontAsset(),
    ...extra,
  };
}

function expectBootInvalidOptions(fn, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected typed boot error to be thrown`);
  assert.equal(isAirWebBootError(caught), true, `${label}: typed AirWebBootError (got ${caught && caught.name}: ${caught && caught.message})`);
  assert.equal(caught.name, 'AirWebBootError', `${label}: error name`);
  assert.equal(caught.code, CODES.INVALID_OPTIONS, `${label}: INVALID_OPTIONS code`);
  return caught;
}

test('M510/M226/M341/M346 web boot rejects retired style/render-plan mode keys and keyless boot uses the kernel-only path', async () => {
  // M346 final form: the retired mode/fallback knobs are rejected at factory
  // time with the typed INVALID_OPTIONS code — no value (including 'js') can
  // select a JS path.
  const rejectedModeShapes = [
    ['retired js', { styleKernelMode: 'js', renderPlanMode: 'js' }],
    ['retired kernel', { styleKernelMode: 'kernel', renderPlanMode: 'kernel' }],
    ['retired arbitrary', { styleKernelMode: 'wasm', renderPlanMode: 42 }],
    ['retired styleKernelMode only', { styleKernelMode: 'js' }],
    ['retired renderPlanMode only', { renderPlanMode: 'kernel' }],
    ['retired fallbacks', { styleKernelFallback: 'js', renderPlanFallback: 'js' }],
  ];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  for (const [label, modes] of rejectedModeShapes) {
    const caught = expectBootInvalidOptions(
      () => createAirGameBoot({
        env: envBundle.env,
        baseUrl: BASE,
        options: baseBootOptions(modes),
      }),
      label,
    );
    assert.equal(caught.code, 'AIR_WEB_BOOT_INVALID_OPTIONS', `${label}: exact INVALID_OPTIONS code string`);
    for (const key of Object.keys(modes)) {
      assert.ok(caught.message.includes(key), `${label}: message names the rejected legacy key ${key}`);
    }
  }

  // Null legacy values count as omitted (the M346 guard only rejects non-null
  // values), and the keyless boot runs the pure kernel path on the real dist
  // ABI 5 core.
  const acceptedModeShapes = [
    ['keyless', {}],
    ['retired null', { styleKernelMode: null, renderPlanMode: null }],
  ];
  for (const [label, modes] of acceptedModeShapes) {
    const envBundle = createFakeEnv({ gl: createMockGL2({}) });
    const calls = [];
    let boot;
    try {
      boot = createAirGameBoot({
        env: envBundle.env,
        baseUrl: BASE,
        fetchBytes: (url) => {
          calls.push(String(url));
          if (url === CORE_V5_URL) return Promise.resolve(CORE_V5_BYTES);
          return Promise.reject(new Error(`404 ${url}`));
        },
        options: baseBootOptions(modes),
      });
      await boot.init();
      assert.equal(boot.state, 'ready', `${label}: boot reaches ready`);
      assert.ok(boot.core, `${label}: real dist core resolved`);
      assert.equal(boot.core.exports.air_core_abi_version(), 5, `${label}: ABI 5 core`);
      assert.deepEqual(calls, [CORE_V5_URL], `${label}: only dist core fetched`);
      const diag = boot.getDiagnostics();
      assert.equal('styleKernelMode' in diag, false, `${label}: terminal diagnostics expose no styleKernelMode knob`);
      assert.equal('renderPlanMode' in diag, false, `${label}: terminal diagnostics expose no renderPlanMode knob`);
      const handle = boot.runtimeHandle;
      assert.ok(handle, `${label}: real assembly handle exposed`);
      assert.equal('styleKernelMode' in handle, false, `${label}: handle exposes no styleKernelMode getter`);
      assert.equal('renderPlanMode' in handle, false, `${label}: handle exposes no renderPlanMode getter`);
      assert.equal('styleKernelMode' in handle.runtime, false, `${label}: runtime exposes no styleKernelMode getter`);
      assert.equal('renderPlanMode' in handle.runtime, false, `${label}: runtime exposes no renderPlanMode getter`);
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', `${label}: kernel resolver view active`);
      assert.equal(handle.styleResolver.mode, 'unified-core', `${label}: kernel resolver bound to the unified core`);
      assert.equal(handle.styleResolver.kernelKind, 'adapter', `${label}: kernel resolver runs on the core adapter`);
      assert.ok(handle.styleKernelFacade, `${label}: kernel style facade exposed`);
      const renderPlanCore = handle.runtime.renderPlanCore;
      assert.ok(renderPlanCore, `${label}: kernel render-plan core adapter bound`);
      assert.equal(renderPlanCore.mode, 'core', `${label}: render-plan adapter is the kernel core adapter`);
      assert.equal(renderPlanCore.coreAbiVersion, 5, `${label}: render-plan adapter bound to the ABI 5 core`);
      const frame = boot.render(16);
      assert.equal(frame.rendered, true, `${label}: kernel-only boot renders a frame`);
      const stats = handle.getStats();
      assert.equal(stats.kernelPlanBuilds, 1, `${label}: frame built through the kernel render-plan adapter`);
      assert.equal(stats.kernelFallbacks, 0, `${label}: no JS render-plan fallback`);
      assert.equal(stats.renderPlan.mode, 'kernel', `${label}: render-plan telemetry reports kernel mode`);
    } finally {
      if (boot) boot.dispose();
    }
  }
});

test('M510/M226 web boot still fails closed typed on an invalid unifiedCore', async () => {
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const badCore = { exports: { air_core_abi_version: () => 4, air_core_capabilities: () => 0x7ffffffe } };
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: baseBootOptions({ unifiedCore: badCore }),
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true, 'typed AirWebBootError');
      assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, 'non-ABI 5 unifiedCore fails closed at core load');
      assert.equal(boot.core, null, 'no core handle exposed on rejection');
      return true;
    });
  } finally {
    if (boot) boot.dispose();
  }
  // Wrong-shape unifiedCore fails closed at the factory with INVALID_OPTIONS.
  const wrongShape = expectBootInvalidOptions(
    () => createAirGameBoot({ env: envBundle.env, baseUrl: BASE, options: baseBootOptions({ unifiedCore: 'not-a-core' }) }),
    'unifiedCore wrong shape',
  );
  assert.match(wrongShape.message, /unifiedCore/, 'message names unifiedCore');
});

test('M510/M226 wx-air-boot strict allowlist: removed style/render-plan mode keys fail closed generic INVALID_OPTIONS', async () => {
  const wx = {};
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    for (const value of ['js', 'kernel', null, 'wasm', 'JS', '', 1, true, {}, []]) {
      await assert.rejects(
        () => createWxAirBoot({ wx, [key]: value }),
        (err) => {
          assert.equal(err instanceof WxAirBootError, true, `${key}=${JSON.stringify(value)}: typed WxAirBootError`);
          assert.equal(err.name, 'WxAirBootError', `${key}: error name`);
          assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS, `${key}=${JSON.stringify(value)}: INVALID_OPTIONS code`);
          assert.match(err.message, /unknown option/, `${key}: generic unknown-option schema message`);
          assert.match(err.message, /WX_AIR_BOOT_OPTION_KEYS/, `${key}: names the strict allowlist`);
          assert.ok(err.message.includes(JSON.stringify(key)), `${key}: message names the rejected key`);
          assert.doesNotMatch(err.message, /is retired/, `${key}: no per-legacy-name retirement branch`);
          return true;
        },
        `${key}=${JSON.stringify(value)} must reject via the strict allowlist`,
      );
    }
  }
});

test('M510/M226 wx-air-boot accepts the omitted option shape past synchronous option validation', async () => {
  const wx = {};
  // No html/precompiledRules/fontAsset: once option validation passes, the
  // boot fails closed on the next required option with a distinct code
  // (DOCUMENT_REQUIRED), never INVALID_OPTIONS.
  await assert.rejects(
    () => createWxAirBoot({ wx }),
    (err) => {
      assert.equal(err instanceof WxAirBootError, true, 'typed WxAirBootError');
      assert.notEqual(err.code, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS, `omitted shape is accepted (got ${err.code}: ${err.message})`);
      assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED, 'fails later on the missing document');
      return true;
    },
    'omitted option shape accepted',
  );
});
