import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import * as entryModule from '../../src/platform/wx/wx-entry.mjs';
import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WxEntryError,
  createWxEntry,
} from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const MODULE_REL = 'src/platform/wx/wx-entry.mjs';

const EXPECTED_EXPORTS = [
  'PROBE_LOG_PREFIX',
  'WASM_URL_RE',
  'WX_ENTRY_AUDIT_CORE_WASM_PATHS',
  'WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE',
  'WX_ENTRY_AUDIT_WASM_SUBPACKAGE',
  'WX_ENTRY_BOOT_OPTION_KEYS',
  'WX_ENTRY_DEFAULT_CORE_WASM_PATH',
  'WX_ENTRY_DEFAULT_FONT_ASSET_PATH',
  'WX_ENTRY_DEFAULT_FONT_FAMILY',
  'WX_ENTRY_DEFAULT_KEYFRAMES_PATH',
  'WX_ENTRY_DEFAULT_RULES_PATH',
  'WX_ENTRY_DEFAULT_TEMPLATE_PATH',
  'WX_ENTRY_ENGINE_GLOBAL_KEY',
  'WX_ENTRY_EVIDENCE_LAYER',
  'WX_ENTRY_KEYFRAMES_FORMAT',
  'WX_ENTRY_SCHEMA_VERSION',
  'WxEntryError',
  'assertTokenLive',
  'createBootToken',
  'createBootTokenEntry',
  'createWxEntry',
  'isTokenLive',
  'openAir1Container',
];

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature present: ${signature}`);
  let parenDepth = 0;
  let idx = source.indexOf('(', start);
  for (; idx < source.length; idx += 1) {
    if (source[idx] === '(') parenDepth += 1;
    else if (source[idx] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { idx += 1; break; }
    }
  }
  const open = source.indexOf('{', idx);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function: ${signature}`);
}

function hasTypedCause(code) {
  return (err) => err instanceof WxEntryError
    && err.name === 'WxEntryError'
    && err.code === code
    && err.errCode === code
    && err.cause !== undefined
    && err.cause !== null;
}

function makeEnv(files = {}, extraWx = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      ...files,
    },
  });
  Object.assign(wx, extraWx);
  return { wx, air1 };
}

const APR1_STUB = Uint8Array.from([
  0x41, 0x50, 0x52, 0x31, 1, 0, 0, 0, 16, 0, 0, 0, 0, 0, 0, 0,
]);
const FAF1_VALID = encodeFontAsset({
  unitsPerEm: 1000,
  fontSizePx: 16,
  faceIndex: 0,
  fontHash: 0x1234,
  codePoints: [65],
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  advancesUnits: [500],
  kernPairsUnits: [],
});
const BOOT_FIXTURE = {
  precompiledRules: APR1_STUB,
  keyframes: [],
  html: '<html><body></body></html>',
  fontAsset: FAF1_VALID,
};

test('ADR-037 BASE_SHA integrity, export key/arity parity, LF, zero node:/globalThis, and changed catch slices rethrow', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);

  const baseSource = execFileSync('git', ['show', `${BASE_SHA}:${MODULE_REL}`], { encoding: 'utf8' });
  const currentSource = readFileSync(new URL(`../../${MODULE_REL}`, import.meta.url), 'utf8');
  assert.equal(currentSource.includes('\r'), false, 'pure LF line endings');
  assert.equal(/(?:from|import)\s*\(?\s*['"]node:/.test(currentSource), false, 'zero node: imports');
  assert.equal(/\bglobalThis\b/.test(currentSource), false, 'no globalThis (ES2018 wx runtime)');
  assert.deepEqual(Object.keys(entryModule).sort(), EXPECTED_EXPORTS, 'export keys unchanged');
  assert.equal(entryModule.createWxEntry.length, 0);
  assert.equal(entryModule.createBootTokenEntry.length, 0);
  assert.equal(entryModule.createBootToken.length, 0);
  assert.equal(entryModule.openAir1Container.length, 1);
  assert.equal(entryModule.WxEntryError.length, 2, 'WxEntryError.length unchanged (2)');

  for (const sig of ['function runL3Probe(', 'function stop(', 'function requestFrame(', 'function cancelFrame(', 'function scheduleGuarded(']) {
    const cur = extractFunction(currentSource, sig);
    const base = extractFunction(baseSource, sig);
    assert.notEqual(sha256Hex(cur), sha256Hex(base), `${sig} changed vs BASE_SHA`);
    assert.notEqual(sha256Hex(cur), sha256Hex(`${cur} `), `${sig} 1-char mutation changes sha256`);
    assert.equal(/catch\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/.test(cur), false, `${sig} has no swallow catch`);
    assert.equal(/status:\s*'error'/.test(cur), false, `${sig} never returns status:error fallback report`);
  }
  const scheduleBody = extractFunction(currentSource, 'function scheduleGuarded(');
  assert.equal(scheduleBody.includes('schedule('), false, 'scheduleGuarded never falls back to schedule()');
  const rafBody = extractFunction(currentSource, 'function requestFrame(');
  assert.equal(rafBody.includes('schedule('), false, 'requestFrame never falls back to schedule()');

  assert.equal(WX_ENTRY_DEFAULT_CORE_WASM_PATH, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');
  assert.equal(WX_ENTRY_DEFAULT_TEMPLATE_PATH, 'template.html');
});

test('ADR-037 runL3Probe fail-closed mutation negatives: typed WxEntryError with cause and downstream fallbacks never called', async () => {
  const { wx } = makeEnv();
  const entry = createWxEntry({ wx, subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] });

  let loadFontCalled = 0;
  let canvasCreated = 0;
  wx.loadFont = () => { loadFontCalled += 1; return 'family'; };
  wx.createCanvas = () => { canvasCreated += 1; return { getContext: () => ({ measureText: () => ({ width: 10 }) }) }; };

  assert.throws(
    () => entry.runL3Probe('audit-smoke', { log: () => undefined }),
    (err) => err instanceof WxEntryError && err.code === 'WX_ENTRY_PROBE_AIR1_FAILED' && err.cause instanceof WxEntryError,
  );
  assert.equal(loadFontCalled, 0, 'loadFont fallback never called after AIR1 failure');
  assert.equal(canvasCreated, 0, 'canvas fallback never called after AIR1 failure');

  await entry.loadSubpackage('audit-smoke');

  const logBoom = new Error('probe log boom');
  assert.throws(
    () => entry.runL3Probe('audit-smoke', { log: () => { throw logBoom; } }),
    hasTypedCause('WX_ENTRY_PROBE_LOG_FAILED'),
  );
  try {
    entry.runL3Probe('audit-smoke', { log: () => { throw logBoom; } });
  } catch (err) {
    assert.equal(err.cause, logBoom, 'exact log cause preserved');
  }

  const fontBoom = new Error('loadFont native boom');
  let canvasAfterFontFailure = 0;
  wx.loadFont = () => { throw fontBoom; };
  wx.createCanvas = () => { canvasAfterFontFailure += 1; return { getContext: () => ({ measureText: () => ({ width: 10 }) }) }; };
  assert.throws(
    () => entry.runL3Probe('audit-smoke', { log: () => undefined, fontPath: 'fonts/ui.ttf' }),
    (err) => {
      assert.ok(hasTypedCause('WX_ENTRY_PROBE_LOAD_FONT_FAILED')(err));
      assert.equal(err.cause, fontBoom);
      return true;
    },
  );
  assert.equal(canvasAfterFontFailure, 0, 'canvas fallback never called after loadFont throw');

  wx.loadFont = () => null;
  const canvasBoom = new Error('measureText boom');
  wx.createCanvas = () => ({
    getContext: () => ({
      measureText() { throw canvasBoom; },
    }),
  });
  assert.throws(
    () => entry.runL3Probe('audit-smoke', { log: () => undefined }),
    (err) => hasTypedCause('WX_ENTRY_PROBE_CANVAS_FAILED')(err) && err.cause === canvasBoom,
  );

  let instantiateCalled = 0;
  wx.loadFont = () => { instantiateCalled += 100; return null; };
  assert.throws(
    () => entry.runL3Probe('audit-smoke', {
      log: () => undefined,
      wasmUrl: '../evil.wasm',
      wxWebAssembly: { instantiate() { instantiateCalled += 1; return { instance: { exports: {} } }; } },
    }),
    (err) => err instanceof WxEntryError && err.code === 'WX_ENTRY_PROBE_WASM_INVALID',
  );
  assert.equal(instantiateCalled, 0, 'wasm instantiate never called for traversal path');

  const wasmBoom = new Error('wasm instantiate boom');
  assert.throws(
    () => entry.runL3Probe('audit-smoke', {
      log: () => undefined,
      wasmUrl: 'audit-wasm/audit_core.wasm',
      wxWebAssembly: { instantiate() { throw wasmBoom; } },
    }),
    (err) => hasTypedCause('WX_ENTRY_PROBE_WASM_FAILED')(err) && err.cause === wasmBoom,
  );
  assert.equal(instantiateCalled, 0, 'loadFont fallback never called after wasm instantiate throw');

  assert.throws(
    () => entry.runL3Probe('audit-smoke', { log: () => undefined, fontPath: '../evil.ttf' }),
    (err) => err instanceof WxEntryError && err.code === 'WX_ENTRY_PROBE_FONT_INVALID',
  );

  wx.loadFont = () => 'ui-family';
  wx.createCanvas = () => ({ getContext: () => ({ measureText: () => ({ width: 12.5 }) }) });
  const lines = [];
  const ok = entry.runL3Probe('audit-smoke', { log: (l) => lines.push(l), fontPath: 'fonts/ui.ttf' });
  assert.equal(ok.air1.status, 'ok');
  assert.equal(ok.wasm.status, 'skipped');
  assert.equal(ok.loadFont.status, 'ok');
  assert.equal(ok.canvas2d.status, 'ok');
  assert.equal(ok.canvas2d.measureWidth, 12.5);
  assert.equal(ok.lines.length, lines.length);

});

test('ADR-037 bootGame createAirBoot / dispose and stop cleanup errors surface typed causes, never swallowed', async () => {
  const { wx } = makeEnv();
  const bootBoom = new Error('air boot native boom');
  const airBoot = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async () => { throw bootBoom; },
  });
  await airBoot.loadSubpackage('audit-smoke');
  await assert.rejects(
    airBoot.bootGame('audit-smoke', BOOT_FIXTURE),
    (err) => {
      assert.ok(err instanceof WxEntryError, `expected WxEntryError, got ${err && err.name}`);
      assert.equal(err.code, 'WX_ENTRY_AIR_BOOT_FAILED');
      assert.equal(err.cause, bootBoom);
      return true;
    },
  );

  const disposeBoom = new Error('dispose boom');
  const badDisposeController = { dispose() { throw disposeBoom; } };
  const stopEntry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async () => badDisposeController,
  });
  await stopEntry.loadSubpackage('audit-smoke');
  const token = stopEntry.start();
  await stopEntry.bootGame('audit-smoke', { ...BOOT_FIXTURE, token });
  assert.throws(
    () => stopEntry.stop(),
    (err) => {
      assert.ok(hasTypedCause('WX_ENTRY_DISPOSE_FAILED')(err));
      assert.equal(err.cause, disposeBoom);
      return true;
    },
  );
  assert.equal(token.stopped, true, 'token still marked stopped during deterministic cleanup');
  assert.equal(stopEntry.currentController, null, 'currentController still cleared during deterministic cleanup');
});

test('ADR-037 scheduler / rAF / subpackage host failures never fall back to alternate paths and carry cause', async () => {
  const { wx } = makeEnv();
  let scheduleFallbackCalls = 0;
  const noRafEntry = createWxEntry({
    wx: { loadSubpackage: wx.loadSubpackage.bind(wx), getFileSystemManager: wx.getFileSystemManager.bind(wx) },
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    schedule: () => { scheduleFallbackCalls += 1; },
  });
  const token = noRafEntry.start();
  assert.throws(
    () => noRafEntry.requestFrame(token, () => undefined),
    (err) => err instanceof WxEntryError && err.code === 'WX_ENTRY_RAF_UNAVAILABLE',
  );
  assert.throws(
    () => noRafEntry.cancelFrame(7),
    (err) => err instanceof WxEntryError && err.code === 'WX_ENTRY_RAF_UNAVAILABLE',
  );
  assert.equal(scheduleFallbackCalls, 0, 'schedule fallback never called when rAF is missing');
  noRafEntry.stop();

  const cancelBoom = new Error('cancelAnimationFrame boom');
  const cancelEntry = createWxEntry({
    wx: {
      requestAnimationFrame: () => 99,
      cancelAnimationFrame: () => { throw cancelBoom; },
    },
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
  });
  let cancelErr = null;
  try {
    cancelEntry.cancelFrame(99);
  } catch (e) {
    cancelErr = e;
  }
  assert.ok(cancelErr && hasTypedCause('WX_ENTRY_RAF_CANCEL_FAILED')(cancelErr));
  assert.equal(cancelErr.cause, cancelBoom);

  const preBoom = { errMsg: 'preDownload denied', errCode: 12345 };
  const subBoom = { errMsg: 'load denied', errCode: 54321 };
  const syncThrow = new Error('host sync loadSubpackage throw');
  const hostWx = {
    getFileSystemManager: wx.getFileSystemManager.bind(wx),
    preDownloadSubpackage(opts) { opts.fail(preBoom); },
    loadSubpackage(arg) {
      if (arg.name === 'sync-throw') throw syncThrow;
      arg.fail(subBoom);
    },
  };
  const subEntry = createWxEntry({
    wx: hostWx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }, { name: 'sync-throw', root: 'games/sync' }],
  });
  await assert.rejects(
    subEntry.preDownloadSubpackage('audit-smoke'),
    (err) => hasTypedCause('WX_ENTRY_PREDOWNLOAD_FAILED')(err) && err.cause === preBoom,
  );
  await assert.rejects(
    subEntry.loadSubpackage('audit-smoke'),
    (err) => hasTypedCause('WX_ENTRY_LOAD_SUBPACKAGE_FAILED')(err) && err.cause === subBoom,
  );
  await assert.rejects(
    subEntry.loadSubpackage('sync-throw'),
    (err) => hasTypedCause('WX_ENTRY_LOAD_SUBPACKAGE_FAILED')(err) && err.cause === syncThrow,
  );
});
