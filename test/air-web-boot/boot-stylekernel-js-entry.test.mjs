// M510: Web boot and wx-air-boot reject retired styleKernelMode/renderPlanMode
// 'js' at entry validation with typed option errors.
//
// Pins the kernel-only entry contract:
//   - createAirGameBoot fails closed at factory time with typed
//     AirWebBootError AIR_WEB_BOOT_INVALID_OPTIONS for styleKernelMode 'js'
//     and renderPlanMode 'js' (and any non-'kernel' value);
//   - omitted / null / explicit 'kernel' modes still boot the real dist-v5 core
//     and report effective diagnostics styleKernelMode / renderPlanMode 'kernel';
//   - createWxAirBoot fails closed with typed WxAirBootError
//     WX_AIR_BOOT_INVALID_OPTIONS for styleKernelMode 'js' / renderPlanMode 'js'
//     while omitted / 'kernel' option shapes pass option validation and only
//     fail later with a non-INVALID_OPTIONS downstream error.
// Pure Node with mocked fetch/GL; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createAirGameBoot, resolveCoreWasmUrl } from '../../src/air-web-boot/index.mjs';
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
const CORE_V5_BYTES = readDist('crates/audit-core/dist-v5/audit_core.wasm');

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

test('M510 web boot entry rejects styleKernelMode "js" and renderPlanMode "js" with typed INVALID_OPTIONS', () => {
  const env = createFakeEnv({ gl: createMockGL2({}) }).env;
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    const err = expectBootInvalidOptions(
      () => createAirGameBoot({ env, baseUrl: BASE, options: baseBootOptions({ [key]: 'js' }) }),
      `${key}="js"`,
    );
    assert.match(err.message, /is retired; only 'kernel' is accepted/, `${key}: retirement message`);
    assert.match(err.message, new RegExp(`options\\.${key}`), `${key}: names the option`);

    for (const bad of ['wasm', 'JS', '', 1, true, {}, []]) {
      expectBootInvalidOptions(
        () => createAirGameBoot({ env, baseUrl: BASE, options: baseBootOptions({ [key]: bad }) }),
        `${key}=${JSON.stringify(bad)}`,
      );
    }
  }
});

test('M510 web boot accepts omitted/null/kernel modes on the real dist-v5 path and reports kernel diagnostics', async () => {
  const cases = [
    ['omitted', {}],
    ['null', { styleKernelMode: null, renderPlanMode: null }],
    ['explicit kernel', { styleKernelMode: 'kernel', renderPlanMode: 'kernel' }],
  ];
  for (const [label, modes] of cases) {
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
      assert.ok(boot.core, `${label}: real dist-v5 core resolved`);
      const diag = boot.getDiagnostics();
      assert.equal(diag.styleKernelMode, 'kernel', `${label}: effective styleKernelMode stays kernel`);
      assert.equal(diag.renderPlanMode, 'kernel', `${label}: effective renderPlanMode stays kernel`);
      assert.deepEqual(calls, [CORE_V5_URL], `${label}: only dist-v5 core fetched`);
      const frame = boot.render(16);
      assert.equal(frame.rendered, true, `${label}: kernel-mode boot renders a frame`);
    } finally {
      if (boot) boot.dispose();
    }
  }
});

test('M510 wx-air-boot entry rejects styleKernelMode "js" and renderPlanMode "js" with typed WX_AIR_BOOT_INVALID_OPTIONS', async () => {
  const wx = {};
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    await assert.rejects(
      () => createWxAirBoot({ wx, [key]: 'js' }),
      (err) => {
        assert.equal(err instanceof WxAirBootError, true, `${key}: typed WxAirBootError`);
        assert.equal(err.name, 'WxAirBootError', `${key}: error name`);
        assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS, `${key}: INVALID_OPTIONS code`);
        assert.match(err.message, /is retired; only 'kernel' is accepted/, `${key}: retirement message`);
        assert.match(err.message, new RegExp(`options\\.${key}`), `${key}: names the option`);
        return true;
      },
      `${key}="js" must reject typed`,
    );
    for (const bad of ['wasm', 'JS', '', 1, true, {}, []]) {
      await assert.rejects(
        () => createWxAirBoot({ wx, [key]: bad }),
        (err) => {
          assert.equal(err instanceof WxAirBootError, true, `${key}=${JSON.stringify(bad)}: typed WxAirBootError`);
          assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS, `${key}=${JSON.stringify(bad)}: INVALID_OPTIONS code`);
          return true;
        },
      );
    }
  }
});

test('M510 wx-air-boot accepts omitted/null/kernel mode option shapes past synchronous option validation', async () => {
  const wx = {};
  const shapes = [
    ['omitted', {}],
    ['null', { styleKernelMode: null, renderPlanMode: null }],
    ['explicit kernel', { styleKernelMode: 'kernel', renderPlanMode: 'kernel' }],
  ];
  for (const [label, modes] of shapes) {
    // No html/precompiledRules/fontAsset: once kernel-mode option validation
    // passes, the boot fails closed on the next required option with a
    // distinct code (DOCUMENT_REQUIRED), never INVALID_OPTIONS.
    await assert.rejects(
      () => createWxAirBoot({ wx, ...modes }),
      (err) => {
        assert.equal(err instanceof WxAirBootError, true, `${label}: typed WxAirBootError`);
        assert.notEqual(err.code, WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS, `${label}: kernel-mode option shape is accepted (got ${err.code}: ${err.message})`);
        assert.equal(err.code, WX_AIR_BOOT_ERROR_CODES.DOCUMENT_REQUIRED, `${label}: fails later on the missing document`);
        return true;
      },
      `${label}: option shape accepted`,
    );
  }
});
