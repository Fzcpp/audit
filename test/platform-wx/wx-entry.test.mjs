import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_BOOT_OPTION_KEYS,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_FONT_FAMILY,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_KEYFRAMES_FORMAT,
  WxEntryError,
  assertTokenLive,
  createBootToken,
  createWxEntry,
  isTokenLive,
} from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import * as entryModule from '../../src/platform/wx/wx-entry.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

function makeEntry(extraFiles = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const { wx, env } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      ...extraFiles,
    },
  });
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
  });
  return { entry, wx, env, air1 };
}

test('entry loads subpackage then reads AIR1 package with string pool', async () => {
  const { entry } = makeEntry();
  assert.equal(entry.isLoaded('audit-smoke'), false);
  assert.throws(
    () => entry.readPackageFile('audit-smoke', 'package.bin'),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_SUBPACKAGE_NOT_LOADED',
  );
  const decl = await entry.loadSubpackage('audit-smoke');
  assert.equal(decl.name, 'audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), true);

  const { container, strings } = entry.readAir1Package('audit-smoke', 'package.bin');
  assert.ok(container && container.magic === 'AIR1');
  assert.ok(strings, 'string pool reader must be present for SEC_STRINGS');
  assert.ok(strings.size >= 1);
  assert.equal(strings.materializeString(0), 'audit-wx-build-template');
  // Phase E (M1491): wx-entry decodes the AIR1 header/directory/string pool
  // itself (zero imports, no legacy pool runtime); directory count matches pool header.
  assert.ok(strings.sectionInfo, 'read-only AIR1 reader must expose sectionInfo');
  assert.equal(strings.sectionInfo.elementCount, strings.size);
  assert.equal(container.sections.length, 2);
  assert.equal(container.formatVersion, 1);
  assert.equal(container.sectionCount, 2);
  assert.equal(container.sections.find((s) => s.sectionType === 0x0002).elementStride, 0);
});

test('readPackageFile rejects path traversal and unknown subpackages', async () => {
  const { entry } = makeEntry();
  await entry.loadSubpackage('audit-smoke');
  assert.throws(() => entry.readPackageFile('audit-smoke', '../secret.bin'), WxEntryError);
  assert.throws(() => entry.readPackageFile('nope', 'package.bin'), (e) => e.code === 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
  await assert.rejects(entry.loadSubpackage('nope'), (e) => e.code === 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
});

test('preDownload records download without marking loaded', async () => {
  const { entry } = makeEntry();
  await entry.preDownloadSubpackage('audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), false, 'preDownload must not count as loaded/executed');
  await entry.loadSubpackage('audit-smoke');
  assert.equal(entry.isLoaded('audit-smoke'), true);
});

test('bootToken: stop() drops guarded callbacks and scheduled work', async () => {
  const { entry } = makeEntry();
  const token = entry.start();
  assert.equal(entry.generation, 1);
  assert.equal(isTokenLive(token), true);
  let calls = 0;
  const guarded = entry.guard(token, () => { calls += 1; });
  guarded();
  assert.equal(calls, 1);
  entry.scheduleGuarded(token, () => { calls += 1; }, 0);
  entry.stop();
  assert.equal(token.stopped, true);
  guarded();
  assert.equal(calls, 1, 'guarded callback after stop must be dropped');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls, 1, 'scheduled work after stop must not run');
});

test('second start requires stop first', () => {
  const { entry } = makeEntry();
  entry.start();
  assert.throws(() => entry.start(), (e) => e.code === 'WX_ENTRY_ALREADY_STARTED');
  entry.stop();
  const t2 = entry.start();
  assert.equal(t2.generation, 2);
  entry.stop();
});

test('isTokenLive rejects tokens without a boolean stopped field', () => {
  assert.equal(isTokenLive({}), false);
  assert.equal(isTokenLive({ stopped: 'no' }), false);
  assert.equal(isTokenLive(null), false);
  assert.equal(isTokenLive(undefined), false);
  assert.equal(isTokenLive({ stopped: false }), true);
  assert.equal(isTokenLive({ stopped: true }), false);
  // assertTokenLive 与 isTokenLive 共用同一判定：无 stopped 字段同样拒绝。
  assert.throws(
    () => assertTokenLive({}, 'x'),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_BOOT_STOPPED',
  );
  assert.throws(() => assertTokenLive({ stopped: 'no' }, 'x'), WxEntryError);
  assert.doesNotThrow(() => assertTokenLive({ stopped: false }, 'x'));
});

test('createBootToken returns a fresh live token', () => {
  const t = createBootToken();
  assert.equal(t.stopped, false);
  assert.equal(isTokenLive(t), true);
  t.stopped = true;
  assert.equal(isTokenLive(t), false);
});

test('entry validates constructor options', () => {
  assert.throws(() => createWxEntry({}), TypeError);
  assert.throws(() => createWxEntry({ wx: {}, subpackages: [] }), TypeError);
  assert.throws(
    () => createWxEntry({ wx: {}, subpackages: [{ name: 'a', root: 'games/a' }, { name: 'a', root: 'games/b' }] }),
    TypeError,
  );
  assert.throws(
    () => createWxEntry({ wx: {}, subpackages: [{ name: 'a', root: 'games/a' }], createAirBoot: 'nope' }),
    TypeError,
  );
});

// ---------------------------------------------------------------------------
// M1491 Phase E AIR1 boot contract (bootGame -> injected createWxAirBoot)
// ---------------------------------------------------------------------------
const TEMPLATE_HTML = '<html><head><style>#t { width: 80px; height: 20px; }</style></head><body><div id="t">中文 AV</div></body></html>';

function makeBakedRules(cssTexts) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  return {
    baked,
    keyframesBytes: new Uint8Array(Buffer.from(JSON.stringify({
      format: WX_ENTRY_KEYFRAMES_FORMAT,
      version: 1,
      sourceCssSha256: baked.sourceCssSha256,
      keyframes: baked.keyframes,
    }), 'utf8')),
  };
}

function makeFaf1Bytes() {
  return encodeFontAsset({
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
}

function makeBootEnv(extraFiles = {}) {
  const air1 = buildMinimalAir1BytesForTest();
  const faf1 = makeFaf1Bytes();
  const { baked, keyframesBytes } = makeBakedRules(['#t { width: 80px; height: 20px; }']);
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: {
      'games/audit-smoke/package.bin': air1,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_TEMPLATE_PATH}`]: new Uint8Array(Buffer.from(TEMPLATE_HTML, 'utf8')),
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_RULES_PATH}`]: baked.bytes,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_KEYFRAMES_PATH}`]: keyframesBytes,
      [`games/audit-smoke/${WX_ENTRY_DEFAULT_FONT_ASSET_PATH}`]: faf1,
      'games/audit-smoke/alt.html': new Uint8Array(Buffer.from('<html><body><p>alt</p></body></html>', 'utf8')),
      ...extraFiles,
    },
  });
  return { wx, air1, baked, faf1 };
}

function makeFakeController() {
  const state = { disposed: 0 };
  const controller = {
    fake: true,
    dispose() {
      state.disposed += 1;
      return { disposed: true, alreadyDisposed: state.disposed > 1 };
    },
  };
  return { controller, state };
}

test('bootGame boots the injected createWxAirBoot with decoded template.html, packaged font.faf1/rules.apr1 and canonical core wasm path', async () => {
  const { wx, faf1 } = makeBootEnv();
  const { controller, state } = makeFakeController();
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => {
      calls.push(options);
      return controller;
    },
  });
  assert.equal(WX_ENTRY_DEFAULT_FONT_FAMILY, 'audit-wx-font');
  assert.equal(WX_ENTRY_DEFAULT_FONT_ASSET_PATH, 'font.faf1');
  // M186: unified persistent core is the default wasm boot source.
  assert.equal(WX_ENTRY_DEFAULT_CORE_WASM_PATH, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, 'audit-wasm/audit_core.wasm');
  assert.equal(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, 'audit-wasm/audit_core.wasm.br');
  // M223: the retired standalone two-wasm package paths are no longer exported.
  assert.equal(Object.prototype.hasOwnProperty.call(entryModule, 'WX_ENTRY_AUDIT_WASM_PATHS'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(entryModule, 'WX_ENTRY_DEFAULT_FONT_WASM_PATH'), false);
  await entry.loadSubpackage('audit-smoke');
  await entry.bootGame('audit-smoke', { connectInput: false });
  assert.equal(calls.length, 1);
  const opts = calls[0];
  assert.equal(opts.wx, wx);
  assert.equal(opts.html, TEMPLATE_HTML, 'UTF-8 template.html decoded without TextDecoder');
  assert.equal(opts.fontFamily, WX_ENTRY_DEFAULT_FONT_FAMILY);
  assert.equal(opts.coreWasmPackagePath, WX_ENTRY_DEFAULT_CORE_WASM_PATH);
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'fontWasmPackagePath'), false, 'legacy font path is not forced by default');
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'layoutWasmPackagePath'), false, 'legacy layout path is not forced by default');
  assert.equal(opts.connectInput, false);
  assert.deepEqual(new Uint8Array(opts.fontAsset), faf1, 'packaged font.faf1 bytes injected as FontAsset');
  assert.equal(opts.fontAssetFamily, WX_ENTRY_DEFAULT_FONT_FAMILY);
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'strictFontAsset'), false, 'retired strictFontAsset must not be injected');
  assert.equal(Object.prototype.hasOwnProperty.call(opts, 'fontFaces'), false, 'legacy .ttf fontFaces must not be produced');
  // Phase F: packaged rules.apr1 bytes + keyframes.json sidecar are injected
  // and forwarded to createWxAirBoot under precompiledRules / keyframes.
  assert.ok(opts.precompiledRules instanceof Uint8Array, 'packaged rules.apr1 bytes injected as precompiledRules');
  assert.equal(String.fromCharCode(...opts.precompiledRules.subarray(0, 4)), 'APR1');
  assert.deepEqual(opts.keyframes, [], 'empty keyframes sidecar injected as an explicit keyframes provider');
  for (const stripped of ['fontPath', 'templatePath', 'token', 'createAirBoot', 'precompiledRulesPath', 'keyframesPath', 'rulesPath', 'allowCssTextCompile', 'fontWasmPackagePath', 'layoutWasmPackagePath', 'fontAssetPath', 'fontBytes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(opts, stripped), false, `entry-only option ${stripped} must not leak into createWxAirBoot`);
  }
  assert.equal(entry.currentController, controller);

  // stop() disposes the active AIR1 controller and clears it.
  entry.start();
  await entry.bootGame('audit-smoke', {});
  assert.equal(calls.length, 2);
  entry.stop();
  assert.ok(state.disposed >= 1);
  assert.equal(entry.currentController, null);

  // M323: strict bootGame option allowlist — retired/unknown options fail
  // closed with WX_ENTRY_INVALID_OPTIONS and never reach createWxAirBoot.
  const retiredOptions = [
    { fontPath: 'fonts/ui.ttf' },
    { fontFaces: [{ family: 'X', bytes: new Uint8Array([1, 2, 3]) }] },
    { faces: [{ family: 'X', bytes: new Uint8Array([1, 2, 3]) }] },
    { fontBytes: new Uint8Array([1, 2, 3]) },
    { allowCssTextCompile: true },
    { allowCssTextCompile: false },
    { strictFontAsset: true },
    { strictFontAsset: false },
    { fontWasmPackagePath: 'audit-wasm/audit_font_shaper.wasm' },
    { layoutWasmPackagePath: 'audit-wasm/audit_layout_kernel.wasm' },
    { legacyTwoWasm: true },
    { fontWasmBytes: new Uint8Array([0, 97, 115, 109]) },
    { wasmBytes: new Uint8Array([0, 97, 115, 109]) },
    { packagePath: 'audit-wasm/audit_font_shaper.wasm' },
    { layoutWasmBytes: new Uint8Array([0, 97, 115, 109]) },
    { coreWasmBytes: new Uint8Array([0, 97, 115, 109]) },
    { coreExports: {} },
    { host: {} },
    { cssTexts: ['#t { width: 1px; }'] },
    { fontMetricsProvider: {} },
    { metricsProvider: {} },
    { subpackage: 'audit-smoke' },
    { subpackageName: 'audit-smoke' },
    { totallyUnknownKey: true },
  ];
  for (const legacy of retiredOptions) {
    const key = Object.keys(legacy)[0];
    await assert.rejects(
      entry.bootGame('audit-smoke', legacy),
      (e) => e instanceof WxEntryError
        && e.code === 'WX_ENTRY_INVALID_OPTIONS'
        && e.message.includes(`unknown option "${key}"`),
      key,
    );
  }
  // Multiple unknown keys are reported together (sorted) and still never call createWxAirBoot.
  await assert.rejects(
    entry.bootGame('audit-smoke', { zzzUnknown: 1, aaaUnknown: 2 }),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_INVALID_OPTIONS'
      && e.message.includes('"aaaUnknown", "zzzUnknown"'),
  );
  assert.equal(calls.length, 2, 'unknown/retired options must never call createWxAirBoot');

  // Explicit core path alone keeps the single-core default wiring.
  await entry.bootGame('audit-smoke', { coreWasmPackagePath: 'alt/audit_core.wasm' });
  assert.equal(calls[2].coreWasmPackagePath, 'alt/audit_core.wasm');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[2], 'fontWasmPackagePath'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[2], 'layoutWasmPackagePath'), false);
  assert.equal(calls.length, 3);
});

test('bootGame templatePath is subpackage-root relative; missing template / no boot factory fail closed', async () => {
  const { wx } = makeBootEnv();
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => {
      calls.push(options);
      return makeFakeController().controller;
    },
  });
  // Not loaded yet -> subpackage error before reading anything.
  await assert.rejects(
    entry.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_SUBPACKAGE_NOT_LOADED',
  );
  await entry.loadSubpackage('audit-smoke');
  await entry.bootGame('audit-smoke', { templatePath: 'alt.html' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].html, '<html><body><p>alt</p></body></html>');

  // Explicit html bypasses the packaged template file.
  await entry.bootGame('audit-smoke', { html: '<div>inline</div>' });
  assert.equal(calls[1].html, '<div>inline</div>');

  // Missing template fails closed and never calls createWxAirBoot.
  await assert.rejects(
    entry.bootGame('audit-smoke', { templatePath: 'nope.html' }),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_TEMPLATE_REQUIRED',
  );
  assert.equal(calls.length, 2);

  // Unknown subpackage / invalid paths.
  await assert.rejects(entry.bootGame('other', {}), (e) => e.code === 'WX_ENTRY_SUBPACKAGE_NOT_FOUND');
  await assert.rejects(entry.bootGame('audit-smoke', null), TypeError);
  await assert.rejects(
    entry.bootGame('audit-smoke', { fontAssetPath: '../escape.faf1' }),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_INVALID_PATH',
  );

  // No boot factory injected -> structured WX_ENTRY_AIR_BOOT_UNAVAILABLE.
  const noBoot = createWxEntry({ wx, subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }] });
  await noBoot.loadSubpackage('audit-smoke');
  await assert.rejects(
    noBoot.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_AIR_BOOT_UNAVAILABLE',
  );
  // Explicit per-call override still works.
  await noBoot.bootGame('audit-smoke', { html: '<div>x</div>', createAirBoot: async () => makeFakeController().controller });
});

test('bootGame token guard: stale token rejects before boot and disposes a controller that resolves after stop', async () => {
  const { wx } = makeBootEnv();
  const { controller, state } = makeFakeController();
  let resolveBoot = null;
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: () => new Promise((resolve) => { resolveBoot = resolve; }),
  });
  await entry.loadSubpackage('audit-smoke');

  // Already-stopped token -> rejected before createAirBoot.
  const dead = { stopped: true, generation: 99 };
  await assert.rejects(
    entry.bootGame('audit-smoke', { token: dead }),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_BOOT_STOPPED',
  );
  assert.equal(resolveBoot, null);

  // Token stops while boot is pending -> resolved controller is disposed and rejected.
  const token = entry.start();
  const pending = entry.bootGame('audit-smoke', { token });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(typeof resolveBoot, 'function');
  entry.stop();
  assert.equal(token.stopped, true);
  resolveBoot(controller);
  await assert.rejects(pending, (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_BOOT_STOPPED');
  assert.equal(state.disposed, 1, 'controller resolving after stop must be disposed');
  assert.equal(entry.currentController, null);
});

test('ADR-037 bootGame never swallows createAirBoot or teardown failures (typed error + cause, no fallback)', async () => {
  const { wx } = makeBootEnv();
  const bootCause = new Error('kernel boot failed');
  const failingBoot = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async () => { throw bootCause; },
  });
  await failingBoot.loadSubpackage('audit-smoke');
  await assert.rejects(
    failingBoot.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_AIR_BOOT_FAILED' && e.cause === bootCause,
  );
  assert.equal(failingBoot.currentController, null, 'failed boot never fabricates a controller');

  const disposeCause = new Error('teardown failed');
  const staleController = {
    dispose() { throw disposeCause; },
  };
  let resolveBoot = null;
  const teardownEntry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: () => new Promise((resolve) => { resolveBoot = resolve; }),
  });
  await teardownEntry.loadSubpackage('audit-smoke');
  const token = teardownEntry.start();
  const pending = teardownEntry.bootGame('audit-smoke', { token });
  await new Promise((r) => setTimeout(r, 5));
  teardownEntry.stop();
  resolveBoot(staleController);
  await assert.rejects(
    pending,
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_DISPOSE_FAILED' && e.cause === disposeCause,
  );
  assert.equal(teardownEntry.currentController, null);
});

// ---------------------------------------------------------------------------
// Phase F precompiled rules default (fail-closed) + keyframes sidecar
// ---------------------------------------------------------------------------
test('bootGame Phase F: missing/corrupt rules.apr1 fails closed (never silently text-compiles)', async () => {
  const air1 = buildMinimalAir1BytesForTest();
  const faf1 = makeFaf1Bytes();
  const files = {
    'games/audit-smoke/package.bin': air1,
    'games/audit-smoke/template.html': new Uint8Array(Buffer.from(TEMPLATE_HTML, 'utf8')),
    'games/audit-smoke/font.faf1': faf1,
  };
  const { wx } = createWxEnv({ subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }], files });
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
  });
  await entry.loadSubpackage('audit-smoke');

  await assert.rejects(
    entry.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_PRECOMPILED_RULES_REQUIRED'
      && /rules\.apr1/.test(e.message)
      && !/allowCssTextCompile/.test(e.message),
  );
  assert.equal(calls.length, 0, 'missing rules must never call createWxAirBoot');

  // The retired CSS-text fallback switch fails closed as an unknown option.
  await assert.rejects(
    entry.bootGame('audit-smoke', { allowCssTextCompile: true }),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_INVALID_OPTIONS'
      && e.message.includes('allowCssTextCompile'),
  );
  assert.equal(calls.length, 0, 'retired allowCssTextCompile must never call createWxAirBoot');

  // Corrupt rules bytes fail closed before the boot factory is invoked.
  wx.getFileSystemManager = () => ({
    readFileSync(filePath) {
      if (filePath === 'games/audit-smoke/rules.apr1') {
        return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
      }
      if (files[filePath]) return files[filePath];
      throw new Error(`missing file ${filePath}`);
    },
  });
  await assert.rejects(
    entry.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_PRECOMPILED_RULES_INVALID',
  );
  assert.equal(calls.length, 0, 'corrupt rules must never call createWxAirBoot');

  // Explicit caller precompiledRules + keyframes provider bypass package rules
  // without re-enabling any CSS text path.
  const { baked } = makeBakedRules(['#t { width: 80px; height: 20px; }']);
  const blocks = [{ name: 'pulse', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] }];
  await entry.bootGame('audit-smoke', { precompiledRules: baked.bytes, keyframesOf: blocks });
  assert.equal(calls.length, 1);
  assert.deepEqual(new Uint8Array(calls[0].precompiledRules), new Uint8Array(baked.bytes));
  assert.deepEqual(new Uint8Array(calls[0].fontAsset), faf1, 'packaged font.faf1 is still required with explicit rules');
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'allowCssTextCompile'), false);
});

test('bootGame Phase F: missing/invalid keyframes sidecar fails closed when rules ship', async () => {
  const { baked } = makeBakedRules(['#t { width: 80px; height: 20px; }']);
  const baseFiles = {
    'games/audit-smoke/package.bin': buildMinimalAir1BytesForTest(),
    'games/audit-smoke/template.html': new Uint8Array(Buffer.from(TEMPLATE_HTML, 'utf8')),
    'games/audit-smoke/rules.apr1': baked.bytes,
    'games/audit-smoke/font.faf1': makeFaf1Bytes(),
  };
  const makeEntry = (extraFiles) => {
    const { wx } = createWxEnv({
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
      files: { ...baseFiles, ...extraFiles },
    });
    return createWxEntry({
      wx,
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
      createAirBoot: async () => makeFakeController().controller,
    });
  };
  const copyOf = (bytes) => new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

  const missing = makeEntry({});
  await missing.loadSubpackage('audit-smoke');
  await assert.rejects(
    missing.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_KEYFRAMES_REQUIRED' && /keyframes\.json/.test(e.message),
  );

  for (const [label, bytes] of [
    ['bad-json', new Uint8Array(Buffer.from('{not json', 'utf8'))],
    ['bad-shape', new Uint8Array(Buffer.from(JSON.stringify({ version: 2, keyframes: [] }), 'utf8'))],
    ['bad-block', new Uint8Array(Buffer.from(JSON.stringify({
      version: 1,
      keyframes: [{ name: 'x', frames: [{ offset: 2, declarations: { opacity: '1' } }] }],
    }), 'utf8'))],
  ]) {
    const entry = makeEntry({ 'games/audit-smoke/keyframes.json': copyOf(bytes) });
    await entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      entry.bootGame('audit-smoke', {}),
      (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_KEYFRAMES_INVALID',
      label,
    );
  }

  const blocks = [{ name: 'pulse', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] }];
  let received = null;
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: baseFiles,
  });
  const probeEntry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { received = options; return makeFakeController().controller; },
  });
  await probeEntry.loadSubpackage('audit-smoke');
  await probeEntry.bootGame('audit-smoke', { keyframes: blocks });
  assert.deepEqual(received.keyframes, blocks, 'explicit keyframes provider bypasses the sidecar');

  const explicitBoth = makeEntry({});
  await explicitBoth.loadSubpackage('audit-smoke');
  await explicitBoth.bootGame('audit-smoke', {
    precompiledRules: baked.bytes,
    keyframesOf: blocks,
  });
});

// ---------------------------------------------------------------------------
// M269: removed legacy mode options (styleKernelMode / renderPlanMode; renderPlanFallback removed by M413 S4) fail closed
// ---------------------------------------------------------------------------
test('M269/M226 bootGame: removed mode options fail closed via the strict allowlist and valid options forward verbatim', async () => {
  const calls = [];
  const { wx } = makeBootEnv();
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
  });
  await entry.loadSubpackage('audit-smoke');

  // Defaults: none of the removed mode keys appear in the boot factory options.
  await entry.bootGame('audit-smoke', {});
  assert.equal(calls.length, 1);
  for (const key of ['styleKernelMode', 'renderPlanMode']) {
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0], key), false, `unset ${key} must not be forwarded`);
  }

  // Removed mode keys are unknown options: strict allowlist rejects them
  // generically before the boot factory is called.
  for (const [key, values] of [
    ['styleKernelMode', ['kernel', 'js', 'wasm', 'JS', '', 1, 0, true, false, {}, []]],
    ['renderPlanMode', ['kernel', 'js', 'wasm', 'JS', '', 1, 0, true, false, {}, []]],
  ]) {
    for (const value of values) {
      await assert.rejects(
        entry.bootGame('audit-smoke', { [key]: value }),
        (e) => e instanceof WxEntryError
          && e.code === 'WX_ENTRY_INVALID_OPTIONS'
          && /unknown option/.test(e.message)
          && e.message.includes(JSON.stringify(key))
          && !/is retired/.test(e.message),
        `${key}=${JSON.stringify(value)}`,
      );
    }
  }
  assert.equal(calls.length, 1, 'removed mode options must never reach createWxAirBoot');
});

test('M269/M226 bootGame: removed mode options fail closed before package asset reads', async () => {
  // No rules/font files at all: option validation must run before the
  // rules.apr1 / font.faf1 package reads (no PRECOMPILED_RULES_REQUIRED).
  const air1 = buildMinimalAir1BytesForTest();
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: { 'games/audit-smoke/package.bin': air1 },
  });
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
  });
  await entry.loadSubpackage('audit-smoke');
  await assert.rejects(
    entry.bootGame('audit-smoke', { renderPlanMode: 'bogus' }),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_INVALID_OPTIONS'
      && /unknown option/.test(e.message)
      && e.message.includes('"renderPlanMode"'),
  );
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// M323: strict bootGame option allowlist + FAF1 v2-only FontAsset gate
// ---------------------------------------------------------------------------
test('M323 bootGame option allowlist is explicit, frozen and rejects unknown keys before package asset reads', async () => {
  assert.equal(Object.isFrozen(WX_ENTRY_BOOT_OPTION_KEYS), true, 'allowlist must be frozen');
  assert.equal(new Set(WX_ENTRY_BOOT_OPTION_KEYS).size, WX_ENTRY_BOOT_OPTION_KEYS.length, 'allowlist must not contain duplicates');
  for (const key of [
    // entry-consumed keys
    'token', 'createAirBoot', 'templatePath', 'precompiledRulesPath', 'rulesPath',
    'keyframesPath', 'fontAssetPath', 'coreWasmPackagePath', 'html', 'fontFamily', 'wx',
    // forwarded airOptions keys
    'precompiledRules', 'keyframes', 'keyframesOf', 'getKeyframes',
    'fontAsset', 'fontAssets', 'fontAssetFamily',
    'screenCanvas', 'connectInput', 'viewport', 'doc', 'runGameScripts', 'window',
    'resourceMap', 'images', 'rendererOptions', 'env', 'defaultScroll',
  ]) {
    assert.ok(WX_ENTRY_BOOT_OPTION_KEYS.includes(key), `allowlist must include ${key}`);
  }
  for (const retired of [
    'allowCssTextCompile', 'strictFontAsset', 'fontPath', 'fontFaces', 'faces', 'fontBytes',
    'fontWasmPackagePath', 'layoutWasmPackagePath', 'legacyTwoWasm', 'fontWasmBytes', 'wasmBytes',
    'packagePath', 'cssTexts', 'fontMetricsProvider', 'metricsProvider', 'subpackage',
    'subpackageName', 'coreExports', 'coreWasmBytes', 'host', 'renderPlanFallback',
    'styleKernelMode', 'renderPlanMode', 'legacyWasm', 'shaperWasmBytes', 'layoutWasmUrl',
  ]) {
    assert.equal(WX_ENTRY_BOOT_OPTION_KEYS.includes(retired), false, `retired option ${retired} must not be allowlisted`);
  }

  // Unknown option fails closed before any package asset read (no rules/font
  // files exist here, so PRECOMPILED_RULES_REQUIRED would otherwise fire).
  const air1 = buildMinimalAir1BytesForTest();
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files: { 'games/audit-smoke/package.bin': air1 },
  });
  const calls = [];
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
  });
  await entry.loadSubpackage('audit-smoke');
  await assert.rejects(
    entry.bootGame('audit-smoke', { bogusOption: true }),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_INVALID_OPTIONS'
      && e.errCode === 'WX_ENTRY_INVALID_OPTIONS'
      && e.message.includes('"bogusOption"')
      && !/rules\.apr1/.test(e.message),
  );
  assert.equal(calls.length, 0);
});

test('M323 bootGame allowlist still forwards airOptions keys verbatim (keyframes providers, wx host binding)', async () => {
  const calls = [];
  const { wx } = makeBootEnv();
  const entry = createWxEntry({
    wx,
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
  });
  await entry.loadSubpackage('audit-smoke');
  const provider = () => [];
  const canvas = { marker: 'canvas' };
  await entry.bootGame('audit-smoke', {
    wx: { marker: 'factory-wx' },
    getKeyframes: provider,
    screenCanvas: canvas,
    connectInput: false,
    fontAssetFamily: 'BoundFamily',
  });
  assert.equal(calls.length, 1);
  const opts = calls[0];
  assert.equal(opts.wx, wx, 'entry binds airOptions.wx to its own host (factory-passed wx is consumed, not forwarded)');
  assert.equal(opts.getKeyframes, provider);
  assert.equal(opts.screenCanvas, canvas);
  assert.equal(opts.connectInput, false);
  assert.equal(opts.fontAssetFamily, 'BoundFamily');
  for (const entryOnly of ['token', 'createAirBoot', 'templatePath', 'precompiledRulesPath', 'rulesPath', 'keyframesPath', 'fontAssetPath']) {
    assert.equal(Object.prototype.hasOwnProperty.call(opts, entryOnly), false, `entry-only option ${entryOnly} must not leak into createWxAirBoot`);
  }
});

test('M323 bootGame FontAsset gate: FAF1 v2 accepted, retired FAF1 v1 rejected fail-closed', async () => {
  const shared = {
    unitsPerEm: 1000,
    fontSizePx: 16,
    faceIndex: 0,
    fontHash: 0x5eedfa11,
    codePoints: [0x41, 0x56],
  };
  const v1 = encodeFontAsset({
    ...shared,
    version: 1,
    ascent: 12.8,
    descent: 3.2,
    lineGap: 0,
    xHeight: null,
    advances: [8, 16],
    kernPairs: [[0x41, 0x56, -2]],
  });
  const v2 = encodeFontAsset({
    ...shared,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    advancesUnits: [500, 1000],
    kernPairsUnits: [[0x41, 0x56, -125]],
  });
  const versionOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  assert.equal(versionOf(v1), 1, 'pinned v1 asset carries version 1');
  assert.equal(versionOf(v2), 2, 'default encode output carries version 2');

  const calls = [];
  const makeEntryWithFont = (bytes) => {
    const { wx } = makeBootEnv({ [`games/audit-smoke/${WX_ENTRY_DEFAULT_FONT_ASSET_PATH}`]: bytes });
    return createWxEntry({
      wx,
      subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
      createAirBoot: async (options) => { calls.push(options); return makeFakeController().controller; },
    });
  };

  // v2 is accepted and forwarded unchanged.
  const v2Entry = makeEntryWithFont(v2);
  await v2Entry.loadSubpackage('audit-smoke');
  await v2Entry.bootGame('audit-smoke', {});
  assert.equal(calls.length, 1);
  assert.deepEqual(new Uint8Array(calls[0].fontAsset), v2);

  // v1 is retired: rejected fail-closed at the entry gate before createAirBoot.
  const v1Entry = makeEntryWithFont(v1);
  await v1Entry.loadSubpackage('audit-smoke');
  await assert.rejects(
    v1Entry.bootGame('audit-smoke', {}),
    (e) => e instanceof WxEntryError
      && e.code === 'WX_ENTRY_FONT_ASSET_INVALID'
      && /FAF1 v2/.test(e.message),
  );

  // Unknown version and checksum corruption still fail closed.
  const unknownVersion = new Uint8Array(v2);
  new DataView(unknownVersion.buffer, unknownVersion.byteOffset, unknownVersion.byteLength).setUint32(4, 3, true);
  const checksumFlip = new Uint8Array(v2);
  checksumFlip[checksumFlip.length - 1] ^= 0xff;
  for (const [label, bytes] of [
    ['v1', v1],
    ['unknown version 3', unknownVersion],
    ['v2 checksum flip', checksumFlip],
  ]) {
    const entry = makeEntryWithFont(bytes);
    await entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      entry.bootGame('audit-smoke', {}),
      (e) => e instanceof WxEntryError && e.code === 'WX_ENTRY_FONT_ASSET_INVALID',
      label,
    );
  }
  assert.equal(calls.length, 1, 'rejected FontAsset bytes must never call createWxAirBoot');
});
