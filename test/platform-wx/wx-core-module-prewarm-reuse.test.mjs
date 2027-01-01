import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_BOOT_OPTION_KEYS,
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
  WX_ENTRY_KEYFRAMES_FORMAT,
  WxEntryError,
  createWxEntry,
} from '../../src/platform/wx/wx-entry.mjs';
import {
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_MASK,
  compileWxCoreWasmModule,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import { bootWxAuditEngine } from '../../tools/wx-build/engine-entry.mjs';
import { launcherGameJs } from '../../tools/wx-build/build-wx.mjs';
import {
  WX_AIR_BOOT_ERROR_CODES,
  createWxAirBoot,
} from '../../src/platform/wx/wx-air-boot.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const CORE_WASM_BYTES = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const TEMPLATE_HTML = '<html><head><style>#t { width: 80px; height: 20px; }</style></head><body><div id="t">中文 AV</div></body></html>';

function makeBootEnv() {
  const air1 = buildMinimalAir1BytesForTest();
  const faf1 = encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 16,
    faceIndex: 0,
    fontHash: 0x5eedfa11,
    codePoints: [0x41, 0x56],
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    advancesUnits: [500, 1000],
    kernPairsUnits: [[0x41, 0x56, -125]],
  });
  const baked = bakeCssTextsToPrecompiledTable(['#t { width: 80px; height: 20px; }']);
  const keyframesBytes = new Uint8Array(Buffer.from(JSON.stringify({
    format: WX_ENTRY_KEYFRAMES_FORMAT,
    version: 1,
    sourceCssSha256: baked.sourceCssSha256,
    keyframes: baked.keyframes,
  }), 'utf8'));
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_TEMPLATE_PATH}`]: new Uint8Array(Buffer.from(TEMPLATE_HTML, 'utf8')),
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_RULES_PATH}`]: baked.bytes,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_KEYFRAMES_PATH}`]: keyframesBytes,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_FONT_ASSET_PATH}`]: faf1,
    },
  });
  return { wx };
}

test('M274 wx-entry allowlist includes coreWasmModule and rejects unknown/retired core keys', () => {
  assert.equal(Object.isFrozen(WX_ENTRY_BOOT_OPTION_KEYS), true);
  assert.ok(WX_ENTRY_BOOT_OPTION_KEYS.includes('coreWasmModule'), 'coreWasmModule must be allowlisted');
  for (const retired of ['legacyModeInvalidKeyXYZ', 'coreWasmBytes', 'coreExports', 'host']) {
    assert.equal(WX_ENTRY_BOOT_OPTION_KEYS.includes(retired), false, `${retired} must not be allowlisted`);
  }
});

test('M274 one compiled core module serves two boots with distinct instances, memories and ABI 5', async () => {
  const compileCalls = [];
  const compile = async (bytes) => {
    compileCalls.push(bytes);
    return WebAssembly.compile(bytes);
  };
  const module = await compileWxCoreWasmModule({ bytes: CORE_WASM_BYTES, compile });
  assert.equal(compileCalls.length, 1, 'compileWxCoreWasmModule must compile exactly once');
  assert.equal(module instanceof WebAssembly.Module, true);

  const boots = [];
  for (let i = 0; i < 2; i += 1) {
    boots.push(await WebAssembly.instantiate(module, {}));
  }
  assert.equal(compileCalls.length, 1, 'two boots must reuse the single compiled module without recompiling');
  assert.notEqual(boots[0], boots[1], 'each boot must get a fresh instance');
  assert.notEqual(boots[0].exports.memory, boots[1].exports.memory, 'each boot must own its linear memory');
  assert.notEqual(boots[0].exports.memory.buffer, boots[1].exports.memory.buffer, 'linear memory buffers must be distinct');
  for (const boot of boots) {
    assert.equal(boot.exports.air_core_abi_version(), WX_WASM_CORE_ABI_VERSION);
    assert.equal(boot.exports.air_core_capabilities() >>> 0, WX_WASM_CORE_CAPABILITY_MASK);
  }

  await assert.rejects(
    compileWxCoreWasmModule({ bytes: new Uint8Array(0) }),
    (e) => e.code === 'WX_WASM_INVALID_OPTIONS',
  );
  await assert.rejects(
    compileWxCoreWasmModule({ bytes: new Uint8Array([1, 2, 3, 4]) }),
    (e) => e.code === 'WX_WASM_INSTANTIATE_FAILED',
  );
});

test('M274 engine prewarm returns the shared compiled coreWasmModule (host module or coreWasmBytes fallback)', async () => {
  const module = await compileWxCoreWasmModule({ bytes: CORE_WASM_BYTES });
  const instance = new WebAssembly.Instance(module, {});
  let tick = 0;
  const clock = { now: () => { const v = tick; tick += 1; return v; }, source: 'injected' };

  const fromHost = await bootWxAuditEngine({
    host: { instantiate: () => Promise.resolve({ instance, exports: instance.exports, module }) },
    clock,
    moduleLoadStartMs: 0,
    log: () => undefined,
  });
  assert.equal(fromHost.ok, true);
  assert.equal(fromHost.coreWasmModule, module, 'prewarm must expose the host-supplied compiled module');

  const fromBytes = await bootWxAuditEngine({
    host: { instantiate: () => Promise.resolve({ instance, exports: instance.exports }) },
    coreWasmBytes: new Uint8Array(CORE_WASM_BYTES),
    clock,
    moduleLoadStartMs: 0,
    log: () => undefined,
  });
  assert.equal(fromBytes.ok, true);
  assert.equal(fromBytes.coreWasmModule instanceof WebAssembly.Module, true, 'fallback must compile coreWasmBytes once');

  // Production wx path: no injected host module, no explicit coreWasmBytes —
  // prewarm reads the canonical packaged wasm once via wx.getFileSystemManager()
  // and compiles it into the shared WebAssembly.Module.
  const readPaths = [];
  const fromWxPackage = await bootWxAuditEngine({
    host: { instantiate: () => Promise.resolve({ instance, exports: instance.exports }) },
    wx: {
      getFileSystemManager: () => ({
        readFileSync(p) { readPaths.push(p); return new Uint8Array(CORE_WASM_BYTES); },
      }),
    },
    clock,
    moduleLoadStartMs: 0,
    log: () => undefined,
  });
  assert.equal(fromWxPackage.ok, true);
  assert.deepEqual(readPaths, ['audit-wasm/audit_core.wasm']);
  assert.equal(fromWxPackage.coreWasmModule instanceof WebAssembly.Module, true, 'wx package bytes must compile once into the shared module');

  // P2-3: a host-supplied module whose static export surface does not match the
  // validated ABI 5 profile must fail closed instead of being published.
  const emptyModule = await WebAssembly.compile(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  await assert.rejects(
    bootWxAuditEngine({
      host: { instantiate: () => Promise.resolve({ instance, exports: instance.exports, module: emptyModule }) },
      clock,
      moduleLoadStartMs: 0,
      log: () => undefined,
    }),
    (e) => e.code === 'WX_ENGINE_BOOT_WASM_CORE_FAILED',
  );
});

test('M274 wx-entry bootGame forwards coreWasmModule to createWxAirBoot and rejects unknown keys', async () => {
  const module = await compileWxCoreWasmModule({ bytes: CORE_WASM_BYTES });
  const { wx } = makeBootEnv();
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => {
      calls.push(options);
      return { dispose() { return { disposed: true }; } };
    },
  });
  await entry.loadSubpackage('audit-smoke');

  await assert.rejects(
    entry.bootGame('audit-smoke', { legacyModeInvalidKeyXYZ: true }),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_INVALID_OPTIONS'
      && e.message.includes('"legacyModeInvalidKeyXYZ"'),
  );
  assert.equal(calls.length, 0, 'unknown options must never reach createWxAirBoot');

  await entry.bootGame('audit-smoke', { coreWasmModule: module });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].coreWasmModule, module, 'coreWasmModule must be forwarded verbatim into airOptions');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'legacyModeInvalidKeyXYZ'), false);

  // P2-2: a non-WebAssembly.Module coreWasmModule fails closed at the entry
  // gate before createWxAirBoot is ever invoked.
  await assert.rejects(
    entry.bootGame('audit-smoke', { coreWasmModule: { exports: {} } }),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_INVALID_OPTIONS',
  );
  assert.equal(calls.length, 1, 'invalid coreWasmModule must never reach createWxAirBoot');
});

test('M274 wx-air-boot rejects a non-module coreWasmModule with WX_AIR_BOOT_INVALID_OPTIONS', async () => {
  await assert.rejects(
    createWxAirBoot({ wx: {}, coreWasmModule: { exports: {} } }),
    (e) => e && e.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
  await assert.rejects(
    createWxAirBoot({ wx: {}, coreWasmModule: 'audit-wasm/audit_core.wasm' }),
    (e) => e && e.code === WX_AIR_BOOT_ERROR_CODES.INVALID_OPTIONS,
  );
});

test('M274 generated launcher forwards the prewarmed coreWasmModule into bootGame options', async () => {
  const module = await compileWxCoreWasmModule({ bytes: CORE_WASM_BYTES });
  const src = launcherGameJs({
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
    fontPath: null,
    templateHtmlAsset: { bytes: Buffer.from('<html></html>', 'utf8') },
    subpackages: [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ],
    engineBundle: { dest: 'audit-engine/game.js', subpackage: { name: 'audit-engine', root: 'audit-engine' } },
  });
  const bootOptionsSeen = [];
  const pending = [];
  const engine = {
    bootWxAuditEngine: () => Promise.resolve({ ok: true, coreWasmModule: module }),
    createWxEntry: () => ({
      start: () => ({ stopped: false }),
      bootGame: (name, options) => {
        bootOptionsSeen.push(options);
        return Promise.resolve({
          renderFrame: () => ({ rendered: true, drawCalls: 1, instanceCount: 1, drawnGlyphs: 1 }),
          dispose: () => ({ disposed: true }),
        });
      },
    }),
  };
  const sandbox = {
    console: { log() {}, error() {} },
    module: { exports: {} },
    exports: {},
    GameGlobal: { [WX_ENTRY_ENGINE_GLOBAL_KEY]: engine },
    wx: {
      loadSubpackage(opts) { pending.push(opts); },
      getFileSystemManager: () => ({ readFileSync() { throw new Error('missing'); } }),
      loadFont: () => null,
      createCanvas: () => ({ getContext: () => null }),
    },
  };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(src, ctx, { filename: 'game.js' });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && bootOptionsSeen.length === 0) {
    while (pending.length > 0) {
      const req = pending.shift();
      if (typeof req.success === 'function') req.success({});
    }
    if (bootOptionsSeen.length > 0) break;
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  assert.equal(bootOptionsSeen.length, 1, 'launcher must call entry.bootGame once');
  assert.equal(
    bootOptionsSeen[0].coreWasmModule,
    module,
    'launcher must forward ENGINE_BOOT_RESULT.coreWasmModule into bootGame options',
  );
});
