// M459 -> M1491 Phase E cutover: generated subpackage factory wiring.
// The M459 mountEntries / withMountTiming factory integration was retired with
// the mountPipeline chain (blueprint §6.5). The generated `games/<id>/game.js`
// factory is now the thin AIR1 subpackage entry: it resolves the shared
// `audit-engine` subpackage namespace from the documented global slot
// (__AUDIT_WX_AIR_ENGINE__) lazily, never requires across subpackages, never
// touches wx/GL at module top level, and boots the shared AIR1 single-tree
// stack through engine.createWxEntry(...).bootGame(id, options).
// Pure Node (L1-static-host-shim); no Chrome, no WeChat DevTools.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse as acornParse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { ENGINE_BUNDLE_GLOBAL_KEY, ENGINE_BUNDLE_PACKAGE_PATH } from '../../tools/wx-build/engine-bundle.mjs';
import { buildWxPackage } from '../../tools/wx-build/build-wx.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildFactoryFixture(tmp, options = {}) {
  const engineSource = options.engineSource || 'export const marker = 1;\n';
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'engine-fixture.mjs'), engineSource);
  const built = buildWxPackage({
    cwd: tmp,
    synthetic: true,
    gameId: 'audit-smoke',
    outDir: options.outDir || 'out/factory',
    // M341: the engine-bundle + canonical core build is the only real build;
    // the engine-less M288 stub factory only comes from explicit probeOnly.
    ...(options.noEngine
      ? { probeOnly: true }
      : { engineEntry: path.join(tmp, 'engine-fixture.mjs') }),
  });
  const subSrc = fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
  const subCtx = { module: { exports: {} }, exports: {} };
  const ctx = vm.createContext(subCtx, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(subSrc, ctx, { filename: 'games/audit-smoke/game.js' });
  return { built, subSrc, ctx, sandbox: subCtx, factory: subCtx.module.exports };
}

function makeFakeEngine(options = {}) {
  const calls = { entries: [], loads: [], boots: [] };
  const controller = options.controller || {
    renderFrame: () => ({ rendered: true, drawCalls: 1, instanceCount: 1 }),
    dispose: () => ({ disposed: true }),
  };
  const engine = {
    marker: 'fake-air1-engine',
    createWxEntry(entryOptions) {
      calls.entries.push(entryOptions);
      return {
        start: () => ({ stopped: false, generation: 1 }),
        loadSubpackage(name) {
          calls.loads.push(name);
          if (options.failLoad) return Promise.reject(options.failLoad);
          return Promise.resolve({ name });
        },
        bootGame(name, bootOptions) {
          calls.boots.push({ name, options: bootOptions });
          if (options.failBoot) return Promise.reject(options.failBoot);
          return Promise.resolve(controller);
        },
      };
    },
  };
  return { engine, calls, controller };
}

test('M1491 generated subpackage factory: AIR1 shape only (no mount/mountEntries), ES5 + scan clean, no cross-subpackage require, no-engine unchanged', () => {
  withTempDir('audit-wx-air-factory-', (tmp) => {
    const engine = buildFactoryFixture(tmp, { outDir: 'out/engine' });
    assert.equal(engine.built.gate.pass, true, JSON.stringify(engine.built.gate.failures));
    assert.equal(engine.built.buildInfo.engineBundle.dest, ENGINE_BUNDLE_PACKAGE_PATH);
    assert.ok(engine.built.buildInfo.files.includes(ENGINE_BUNDLE_PACKAGE_PATH));
    assert.ok(engine.built.buildInfo.files.includes('games/audit-smoke/game.js'));

    // ES5 + wx scan clean; no lazy require literal (engine lives in another subpackage global slot).
    assert.doesNotThrow(() => acornParse(engine.subSrc, { ecmaVersion: 5, sourceType: 'script' }), 'subpackage factory must parse as ES5');
    assert.deepEqual(scanSourceText(engine.subSrc, 'games/audit-smoke/game.js'), []);
    for (const forbidden of [
      'require(',
      'shared/audit-engine.js',
      'mountEntries',
      'mountPipeline',
      'createWxMountPipeline',
      'withMountTiming',
      'syncMs',
      'frameMs',
      'frameMsStatus',
      'kernelSession',
      'kernelExports',
    ]) {
      assert.equal(engine.subSrc.includes(forbidden), false, `subpackage factory must not contain legacy wiring token ${forbidden}`);
    }
    assert.ok(engine.subSrc.includes(ENGINE_BUNDLE_GLOBAL_KEY));
    assert.ok(engine.subSrc.includes('createWxEntry'));
    assert.ok(engine.subSrc.includes('bootGame'));
    assert.ok(engine.subSrc.includes('loadSubpackage'));

    // Factory surface: AIR1 boot contract only.
    assert.equal(typeof engine.factory, 'function');
    const started = engine.factory({});
    assert.equal(started.gameId, 'audit-smoke');
    assert.equal(started.root, 'games/audit-smoke');
    assert.equal(started.engine, null);
    assert.equal(typeof started.createEntry, 'function');
    assert.equal(typeof started.loadSubpackage, 'function');
    assert.equal(typeof started.boot, 'function');
    assert.equal(typeof started.createGame, 'function');
    for (const legacyKey of ['mount', 'mountEntries']) {
      assert.equal(legacyKey in started, false, `factory must not expose legacy ${legacyKey}`);
    }
    const created = started.createGame({});
    assert.equal(created.gameId, 'audit-smoke');
    assert.equal(created.root, 'games/audit-smoke');
    assert.equal(created.engine, null);
    assert.equal(typeof created.createEntry, 'function');
    assert.equal(typeof created.boot, 'function');
    for (const legacyKey of ['mount', 'mountEntries']) {
      assert.equal(legacyKey in created, false, `createGame must not expose legacy ${legacyKey}`);
    }

    // No engine bundle (explicit probe-only build): generated subpackage entry stays the M288 stub (byte-stable contract).
    const noEngine = buildFactoryFixture(tmp, { outDir: 'out/no-engine', noEngine: true });
    assert.equal(noEngine.subSrc, [
      "'use strict';",
      '// audit wx-build subpackage entry for audit-smoke (generated).',
      '// Exports a factory; module top level must not create canvas/GL/rAF',
      '// (docs/07 §3.2: subpackage modules are cached and never unloaded).',
      'module.exports = function startAuditWxSubpackage() {',
      '  return { gameId: "audit-smoke" };',
      '};',
      '',
    ].join('\n'));
    assert.equal(noEngine.subSrc.includes(ENGINE_BUNDLE_GLOBAL_KEY), false);
  });
});

test('M1491 factory without engine: createEntry/loadSubpackage/boot/createGame.boot fail closed with structured codes', async () => {
  await withTempDirAsync('audit-wx-air-factory-noengine-', async (tmp) => {
    const { factory } = buildFactoryFixture(tmp);
    const started = factory({});
    assert.equal(started.engine, null);
    assert.equal(typeof started.createEntry, 'function');
    const expectCode = (code) => (e) => e && e.code === code;
    assert.throws(() => started.createEntry({}), expectCode('WX_WX_SUBPACKAGE_AIR_ENGINE_UNAVAILABLE'));
    await assert.rejects(started.loadSubpackage(), expectCode('WX_WX_SUBPACKAGE_AIR_ENGINE_UNAVAILABLE'));
    // boot checks the wx host first, then the engine slot.
    await assert.rejects(started.boot({}), expectCode('WX_WX_SUBPACKAGE_WX_UNAVAILABLE'));
    await assert.rejects(started.boot({ wx: { marker: 'wx' } }), expectCode('WX_WX_SUBPACKAGE_AIR_ENGINE_UNAVAILABLE'));
    await assert.rejects(started.createGame({}).boot({}), expectCode('WX_WX_SUBPACKAGE_WX_UNAVAILABLE'));
    await assert.rejects(started.createGame({}).boot({ wx: { marker: 'wx' } }), expectCode('WX_WX_SUBPACKAGE_AIR_ENGINE_UNAVAILABLE'));

    // Engine present but no wx host / invalid options fail closed with distinct codes.
    const { engine } = makeFakeEngine();
    const withEngine = factory({ engine });
    await assert.rejects(withEngine.boot({}), expectCode('WX_WX_SUBPACKAGE_WX_UNAVAILABLE'));
    await assert.rejects(withEngine.createGame({}).boot({}), expectCode('WX_WX_SUBPACKAGE_WX_UNAVAILABLE'));
    await assert.rejects(withEngine.boot('not-options'), expectCode('WX_WX_SUBPACKAGE_BOOT_INVALID_OPTIONS'));
    await assert.rejects(withEngine.createGame({}).boot(42), expectCode('WX_WX_SUBPACKAGE_BOOT_INVALID_OPTIONS'));
    await assert.rejects(withEngine.boot(null), expectCode('WX_WX_SUBPACKAGE_WX_UNAVAILABLE'));
  });
});

test('M1491 factory boot: resolves engine from global slot lazily, injects wx host, merges base/game/call options, loads subpackage before bootGame', async () => {
  await withTempDirAsync('audit-wx-air-factory-boot-', async (tmp) => {
    const { factory, sandbox, ctx } = buildFactoryFixture(tmp);
    const { engine, calls, controller } = makeFakeEngine();
    const wxHost = { marker: 'wx-host' };
    // Global slot attach (M341: the factory reads the GameGlobal slot only, never globalThis).
    sandbox.GameGlobal = {};
    sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY] = engine;

    const started = factory({ wx: wxHost, fontFamily: 'BaseFamily' });
    assert.equal(started.engine, engine);

    const resolved = await started.createGame({ fontAssetPath: 'font.faf1' }).boot({ connectInput: false });
    assert.equal(resolved, controller);
    assert.equal(calls.entries.length >= 1, true);
    assert.equal(calls.entries[0].subpackages.length, 1);
    assert.equal(calls.entries[0].subpackages[0].name, 'audit-smoke');
    assert.equal(calls.entries[0].subpackages[0].root, 'games/audit-smoke');
    assert.equal(calls.entries[0].wx, wxHost);
    assert.deepEqual(calls.loads, ['audit-smoke'], 'boot must load the game subpackage first');
    assert.equal(calls.boots.length, 1);
    assert.equal(calls.boots[0].name, 'audit-smoke');
    assert.equal(calls.boots[0].options.wx, wxHost);
    assert.equal(calls.boots[0].options.fontFamily, 'BaseFamily');
    assert.equal(calls.boots[0].options.fontAssetPath, 'font.faf1');
    assert.equal(calls.boots[0].options.connectInput, false);

    // Per-call overrides win over createGame/factory options.
    await started.createGame({ fontAssetPath: 'font.faf1', fontFamily: 'GameFamily' }).boot({ fontFamily: 'CallFamily' });
    assert.equal(calls.boots[1].options.fontFamily, 'CallFamily');
    assert.equal(calls.boots[1].options.fontAssetPath, 'font.faf1');

    // Phase F: precompiled rules/keyframes paths travel through the layered factory boot options.
    await started.boot({
      precompiledRulesPath: 'rules.apr1',
      keyframesPath: 'keyframes.json',
      fontAssetPath: 'font.faf1',
    });
    assert.equal(calls.boots[2].options.precompiledRulesPath, 'rules.apr1');
    assert.equal(calls.boots[2].options.keyframesPath, 'keyframes.json');
    assert.equal(calls.boots[2].options.fontAssetPath, 'font.faf1');

    // Direct createEntry forwards extra entry options (minus wx, which is injected).
    const direct = started.createEntry({ wx: wxHost, fontFamily: 'EntryFamily', fontAssetPath: 'font.faf1' });
    assert.equal(direct.engine, engine);
    assert.equal(calls.entries[3].fontFamily, 'EntryFamily');
    assert.equal(calls.entries[3].fontAssetPath, 'font.faf1');
    assert.equal(calls.entries[3].wx, wxHost);

    // Direct loadSubpackage calls entry.loadSubpackage(GAME_ID).
    await started.loadSubpackage();
    assert.equal(calls.loads.length, 4, 'boot x3 + direct loadSubpackage x1 must load audit-smoke: ' + JSON.stringify(calls.loads));
    assert.equal(calls.loads.every((n) => n === 'audit-smoke'), true);

    // Engine injection without global / with GameGlobal slot also resolves.
    const injectedFixture = buildFactoryFixture(tmp, { outDir: 'out/injected' });
    const injectedStarted = injectedFixture.factory({ engine, wx: wxHost });
    assert.equal(injectedStarted.engine, engine);
    const gameGlobalFixture = buildFactoryFixture(tmp, { outDir: 'out/gameglobal' });
    const gameGlobal = {};
    gameGlobal[ENGINE_BUNDLE_GLOBAL_KEY] = engine;
    const ggSandbox = gameGlobalFixture.sandbox;
    ggSandbox.GameGlobal = gameGlobal;
    assert.equal(gameGlobalFixture.factory({}).engine, engine, 'GameGlobal slot must be honoured');
    assert.ok(ctx);
  });
});

test('M1491 factory boot failure propagation: loadSubpackage reject and bootGame reject propagate unchanged', async () => {
  await withTempDirAsync('audit-wx-air-factory-fail-', async (tmp) => {
    const { factory } = buildFactoryFixture(tmp);
    const wxHost = { marker: 'wx' };
    const loadErr = Object.assign(new Error('subpackage download failed'), { code: 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED' });
    const { engine: loadFailEngine } = makeFakeEngine({ failLoad: loadErr });
    const startedLoad = factory({ engine: loadFailEngine, wx: wxHost });
    await assert.rejects(startedLoad.boot({}), (e) => e === loadErr || e.code === 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED');
    await assert.rejects(startedLoad.loadSubpackage(), (e) => e === loadErr || e.code === 'WX_ENTRY_LOAD_SUBPACKAGE_FAILED');

    const bootErr = Object.assign(new Error('AIR1 boot rejected'), { code: 'WX_AIR_BOOT_FONT_REQUIRED' });
    const { engine: bootFailEngine, calls } = makeFakeEngine({ failBoot: bootErr });
    const startedBoot = factory({ engine: bootFailEngine, wx: wxHost });
    await assert.rejects(startedBoot.boot({}), (e) => e === bootErr);
    assert.deepEqual(calls.loads, ['audit-smoke'], 'subpackage load must still run before bootGame rejects');
    assert.equal(calls.boots.length, 1);
    await assert.rejects(startedBoot.createGame({}).boot({}), (e) => e === bootErr);
  });
});

test('M1491 module top level stays side-effect free (no canvas/GL/rAF/global reads at require time)', () => {
  withTempDir('audit-wx-air-factory-top-', (tmp) => {
    const { subSrc } = buildFactoryFixture(tmp);
    // Load in a locked vm with no wx / globalThis engine / GameGlobal: top-level
    // evaluation must neither throw nor touch any host global.
    const sandbox = { module: { exports: {} }, exports: {} };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    assert.doesNotThrow(() => vm.runInContext(subSrc, ctx, { filename: 'games/audit-smoke/game.js' }));
    assert.equal(typeof sandbox.module.exports, 'function');
    assert.equal(Object.keys(sandbox).filter((k) => k === 'wx' || k === 'GameGlobal').length, 0);
    // No module-level require/import of the engine bundle or canvas creation code in the source text.
    assert.equal(/\bnew\s+Function\s*\(/.test(subSrc), false);
    assert.equal(/\beval\s*\(/.test(subSrc), false);
    assert.equal(subSrc.includes('createCanvas'), false);
    assert.equal(subSrc.includes('requestAnimationFrame'), false);
  });
});
