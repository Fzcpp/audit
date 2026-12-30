// M468 -> M1491 Phase E cutover (M341: probe-only retired as production default):
// The M468 mount probe (mountPipeline.createWxMountPipeline in the main-package
// launcher) was retired with the mountPipeline chain. The generated launcher
// of the default real build (engine bundle + canonical core) wires:
// audit-engine subpackage (auto-executed bundle attaches the global slot) ->
// audit-wasm subpackage (canonical audit wasm paths) -> AIR1 zero-template boot
// prewarm -> game subpackages -> AIR1 bootGame (baked template.html + packaged
// font) -> legacy [audit-wx-build] probe lines. Explicit --probe-only
// evidence/test builds emit the probe-only launcher (stub factory, no engine
// boot wiring). Failures stay fail-closed (structured [audit-wx-engine] error
// line, never a forged ok) and never block the legacy probe lines that follow.
// Pure Node (L1-static-file-bytes-only / L1-static-host-shim); no Chrome, no
// WeChat DevTools.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { ENGINE_BUNDLE_GLOBAL_KEY, ENGINE_BUNDLE_PACKAGE_PATH } from '../../tools/wx-build/engine-bundle.mjs';
import { buildWxPackage, launcherGameJs } from '../../tools/wx-build/build-wx.mjs';
import { WX_AIR_BOOT_ERROR_CODES, WxAirBootError } from '../../src/platform/wx/wx-air-boot.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const LAYOUT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
const FONT_WASM_PATH = path.join(AUDIT_ROOT, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');
const BOOT_OK_RE = /^\[audit-wx-engine\] boot prewarm ok bootPrewarmMs=\d+(?:\.\d+)? wasmCoreMs=\d+(?:\.\d+)? moduleLoadMs=\d+(?:\.\d+)? clock=(?:performance|date|injected)$/;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseScriptKinds(code, label) {
  assert.doesNotThrow(() => acornParse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: ES2018 parse`);
  assert.doesNotThrow(() => acornParse(code, { ecmaVersion: 5, sourceType: 'script' }), `${label}: ES5 parse`);
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? tokens`);
  assert.equal(questionDot, 0, `${label}: no ?. tokens`);
  assert.deepEqual(scanSourceText(code, label), [], `${label}: wx source scan`);
}

function collectPackageFiles(outDir) {
  const map = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) map.set(path.relative(outDir, abs).split(path.sep).join('/'), new Uint8Array(fs.readFileSync(abs)));
    }
  };
  walk(outDir);
  return map;
}

function makeWxEnv(files) {
  const state = { pending: [], wasmCalls: [], loaded: [], loadFontCalls: [] };
  const wx = {
    loadSubpackage(opts) { state.pending.push(opts); },
    getFileSystemManager() {
      return {
        mkdirSync() {},
        writeFileSync(filePath, bytes) { files.set(filePath, bytes); },
        readFileSync(filePath) {
          if (!files.has(filePath)) throw new Error(`missing file ${filePath}`);
          return files.get(filePath);
        },
      };
    },
    loadFont(filePath) { state.loadFontCalls.push(filePath); return null; },
    createCanvas() { return { getContext: () => null }; },
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 2 }),
    WXWebAssembly: {
      instantiate(packagePath, imports) {
        state.wasmCalls.push(packagePath);
        const bytes = files.get(packagePath);
        if (!bytes) return Promise.reject(new Error(`missing wasm ${packagePath}`));
        // WXWebAssembly natively accepts .wasm.br package paths; the Node mock
        // decompresses the brotli twin before compiling.
        const raw = /\.wasm\.br$/i.test(packagePath)
          ? new Uint8Array(brotliDecompressSync(new Uint8Array(bytes)))
          : new Uint8Array(bytes);
        return Promise.resolve(WebAssembly.instantiate(raw, imports || {}));
      },
    },
    onTouchStart() {}, onTouchMove() {}, onTouchEnd() {}, onTouchCancel() {},
    offTouchStart() {}, offTouchMove() {}, offTouchEnd() {}, offTouchCancel() {},
    onWindowResize() {}, offWindowResize() {},
  };
  return { wx, state };
}

async function runLauncher({
  launcherSrc,
  bundleSrc = null,
  files,
  engineGlobal = undefined,
  failSubpackage = null,
  stopWhen,
  timeoutMs = 10000,
}) {
  const { wx, state } = makeWxEnv(files);
  const logs = [];
  const sandbox = {
    console: {
      log: (...args) => logs.push({ level: 'log', text: args.map(String).join(' ') }),
      error: (...args) => logs.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    module: { exports: {} },
    exports: {},
    wx,
    WXWebAssembly: wx.WXWebAssembly,
    GameGlobal: {},
  };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(launcherSrc, ctx, { filename: 'game.js' });
  let engineLoaded = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    while (state.pending.length > 0) {
      const req = state.pending.shift();
      state.loaded.push(req.name);
      if (failSubpackage && failSubpackage(req)) {
        if (typeof req.fail === 'function') req.fail({ errMsg: `${req.name} load failed` });
        continue;
      }
      if (req.name === 'audit-engine' && !engineLoaded) {
        if (bundleSrc !== null) {
          vm.runInContext(bundleSrc, ctx, { filename: ENGINE_BUNDLE_PACKAGE_PATH });
          engineLoaded = true;
        } else if (typeof engineGlobal === 'string') {
          vm.runInContext(engineGlobal, ctx, { filename: 'audit-engine/game.js' });
          engineLoaded = true;
        } else if (engineGlobal !== undefined && engineGlobal !== null) {
          sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY] = engineGlobal;
          engineLoaded = true;
        }
      }
      if (typeof req.success === 'function') req.success({});
    }
    if (stopWhen(logs, state)) break;
    await tick(5);
  }
  const text = logs.map((l) => l.text).join('\n');
  return { logs, text, state, sandbox };
}

function loosePlan() {
  return {
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: [],
    fontPath: null,
    templateHtmlAsset: { bytes: Buffer.from('<html></html>', 'utf8') },
    subpackages: [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ],
    engineBundle: { dest: 'audit-engine/game.js', subpackage: { name: 'audit-engine', root: 'audit-engine' } },
  };
}

function looseFiles() {
  const files = new Map();
  files.set('games/audit-smoke/package.bin', new Uint8Array(buildMinimalAir1BytesForTest()));
  files.set('games/audit-smoke/template.html', new TextEncoder().encode('<html><body><div id="x">L3</div></body></html>'));
  files.set('audit-wasm/audit_core.wasm', new Uint8Array([0, 0x61, 0x73, 0x6d]));
  files.set('audit-wasm/audit_core.wasm.br', new Uint8Array([0, 0x61, 0x73, 0x6d]));
  files.set('fonts/minimal.ttf', new Uint8Array([0, 1, 0, 0]));
  return files;
}

// ---------------------------------------------------------------------------
// 1. Static launcher wiring
// ---------------------------------------------------------------------------
test('M1491/M341 launcher hygiene: ES5/ES2018/scan clean, no globalThis/WebAssembly fallback; engine wiring only with engine bundle, probe-only plan stays probe-only', () => {
  const withEngine = launcherGameJs(loosePlan());
  parseScriptKinds(withEngine, 'engine launcher');
  assert.ok(withEngine.includes('audit-engine'));
  assert.ok(withEngine.includes('audit-wasm'));
  assert.ok(withEngine.includes(ENGINE_BUNDLE_GLOBAL_KEY));
  assert.ok(withEngine.includes('bootWxAuditEngine'));
  assert.ok(withEngine.includes('createWxEntry'));
  assert.ok(withEngine.includes('air boot ok'));
  assert.ok(withEngine.includes('air boot failed'));
  assert.equal(withEngine.includes('globalThis'), false, 'engine launcher must not reference ES2020 globalThis');
  assert.equal(/\bWebAssembly\b/.test(withEngine), false, 'engine launcher probe must use WXWebAssembly only');
  for (const forbidden of ['require(', 'shared/audit-engine.js', 'mountPipeline', 'mount game=', 'mount failed', 'syncMs=', 'frameMsStatus', 'kernelEmptyStepMs']) {
    assert.equal(withEngine.includes(forbidden), false, `engine launcher must not contain legacy token ${forbidden}`);
  }

  const noEnginePlan = { templates: [{ gameId: 'audit-smoke' }], wasmUrls: [], fontPath: null };
  const noEngine = launcherGameJs(noEnginePlan);
  parseScriptKinds(noEngine, 'no-engine launcher');
  assert.equal(noEngine.includes('globalThis'), false, 'probe-only launcher must not reference ES2020 globalThis');
  for (const forbidden of ['audit-engine', 'audit-wasm', ENGINE_BUNDLE_GLOBAL_KEY, 'bootWxAuditEngine', 'createWxEntry', 'air boot', 'require(', 'mountPipeline']) {
    assert.equal(noEngine.includes(forbidden), false, `no-engine launcher must stay probe-only (found ${forbidden})`);
  }
  assert.ok(noEngine.includes('loadSubpackage'));
  assert.ok(noEngine.includes('runProbe'));
});

// ---------------------------------------------------------------------------
// 2. Real engine bundle + launcher probe flow (locked vm strings:false)
// ---------------------------------------------------------------------------
test('M1491 real default bundle launcher: prewarm ok, game subpackage loads, AIR1 boot reads packaged font and fails closed at WebGL2, legacy probes continue', async () => {
  await withTempDir('audit-wx-air-l3-probe-', async (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/l3',
      probeFont: 'minimal',
      fontAssetBake: false,
      fontAssets: [{
        bytes: encodeFontAsset({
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
        }),
        fileName: 'font.faf1',
        subpackage: 'audit-smoke',
      }],
      engineBundle: true,
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    const outDir = built.outDir;
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const bundleSrc = fs.readFileSync(path.join(outDir, ENGINE_BUNDLE_PACKAGE_PATH), 'utf8');
    parseScriptKinds(launcherSrc, 'generated game.js');
    const modulePaths = built.buildInfo.engineBundle.modules.map((m) => m.path);
    assert.ok(modulePaths.includes('src/platform/wx/wx-air-boot.mjs'));
    assert.equal(modulePaths.includes('src/platform/wx/wx-mount-pipeline.mjs'), false);
    assert.equal(modulePaths.includes('prototypes/mountir/draw-plan.mjs'), false);

    const files = collectPackageFiles(outDir);
    const harness = await runLauncher({
      launcherSrc,
      bundleSrc,
      files,
      stopWhen: (logs) => logs.some((l) => l.text.includes('air boot failed game=audit-smoke'))
        && logs.some((l) => l.text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm'))
        && logs.some((l) => l.text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm.br'))
        && logs.some((l) => l.text.includes('probe canvas2d')),
    });
    const { logs, text, state, sandbox } = harness;
    assert.equal(sandbox.GameGlobal[ENGINE_BUNDLE_GLOBAL_KEY], sandbox.module.exports);
    assert.deepEqual(state.loaded.slice(0, 3), ['audit-engine', 'audit-wasm', 'audit-smoke']);
    assert.equal(text.includes('boot prewarm failed'), false);
    assert.ok(logs.some((l) => BOOT_OK_RE.test(l.text)), `prewarm ok line missing: ${text}`);
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-engine'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-wasm'));
    assert.ok(text.includes('[audit-wx-build] subpackage loaded: audit-smoke'));

    // Packaged probe font (fonts/minimal.ttf) is read by bootGame, the canonical
    // font shaper wasm is loaded, and assembly creation fails closed because
    // this mock host has no WebGL2 context (no forged AIR1 ok line).
    const airErrors = logs.filter((l) => l.level === 'error' && l.text.includes('air boot failed game=audit-smoke'));
    assert.equal(airErrors.length, 1, `expected one air boot failed line: ${text}`);
    assert.ok(
      airErrors[0].text.includes(`code=${WX_AIR_BOOT_ERROR_CODES.ASSEMBLY_FAILED}`),
      `expected WebGL2 assembly failure, got: ${airErrors[0].text}`,
    );
    assert.match(airErrors[0].text, /WebGL2/, 'assembly failure must explain missing WebGL2');
    assert.equal(text.includes('air boot ok'), false, 'failure must never forge an air boot ok line');

    // Legacy [audit-wx-build] probe lines continue after the AIR1 boot attempt.
    assert.match(text, /\[audit-wx-build\] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke/);
    assert.ok(text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm'));
    assert.ok(text.includes('probe wasm instantiate ok: audit-wasm/audit_core.wasm.br'));
    assert.ok(text.includes('probe loadFont family=null'), 'packaged probe font path is passed to wx.loadFont');
    assert.ok(text.includes('probe canvas2d unavailable'));
    assert.deepEqual(state.loadFontCalls, ['fonts/minimal.ttf']);

    // Canonical single-core subpackage wasm paths only (prewarm + AIR1 boot + probe).
    assert.ok(state.wasmCalls.includes(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core));
    assert.equal(
      state.wasmCalls.every((p) => p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core || p === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr),
      true,
      `unexpected wasm calls: ${JSON.stringify(state.wasmCalls)}`,
    );

    // Ordering: prewarm ok -> game subpackage loaded -> air boot failed; probes afterwards.
    const iPrewarm = text.indexOf('boot prewarm ok');
    const iGame = text.indexOf('subpackage loaded: audit-smoke');
    const iAir = text.indexOf('air boot failed game=audit-smoke');
    assert.ok(iPrewarm >= 0 && iGame > iPrewarm && iAir > iGame, `order violation (${iPrewarm}/${iGame}/${iAir})`);
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-closed stub-engine matrices never block legacy probes
// ---------------------------------------------------------------------------
test('M1491 launcher stub engines: missing global / boot-only engine / boot failure keep probes and never forge ok', async () => {
  const plan = loosePlan();
  const launcherSrc = launcherGameJs(plan);

  // (a) Engine global missing entirely: prewarm fails closed before any game subpackage loads.
  const missingGlobal = await runLauncher({
    launcherSrc,
    files: looseFiles(),
    stopWhen: (logs) => logs.some((l) => l.level === 'error'),
  });
  assert.deepEqual(missingGlobal.state.loaded, ['audit-engine', 'audit-wasm']);
  assert.match(missingGlobal.text, /^\[audit-wx-engine\] boot prewarm failed code=WX_ENGINE_BUNDLE_INVALID message=/m);
  assert.equal(missingGlobal.text.includes('boot prewarm ok'), false);
  assert.equal(missingGlobal.text.includes('air boot'), false);
  assert.equal(missingGlobal.text.includes('[audit-wx-build] air1 sections='), false);

  // (b) Boot-only stub engine (no createWxEntry): prewarm ok, game loads, probes run,
  // AIR1 entry missing is structured and never blocks legacy probes.
  const bootOnly = await runLauncher({
    launcherSrc,
    files: looseFiles(),
    engineGlobal: { bootWxAuditEngine: () => ({ ok: true }) },
    stopWhen: (logs) => logs.some((l) => l.text.includes('air boot failed game=audit-smoke'))
      && logs.some((l) => l.text.includes('[audit-wx-build] air1 sections=')),
  });
  assert.deepEqual(bootOnly.state.loaded, ['audit-engine', 'audit-wasm', 'audit-smoke']);
  assert.ok(bootOnly.text.includes('[audit-wx-engine] air boot failed game=audit-smoke code=WX_ENGINE_AIR_ENTRY_MISSING'));
  assert.match(bootOnly.text, /\[audit-wx-build\] air1 sections=2 bytes=\d+ pool=ok poolCount=1 name=audit-smoke/);
  assert.ok(bootOnly.text.includes('probe wasm skipped: no wasm asset in package'));
  assert.ok(bootOnly.text.includes('probe loadFont skipped: no font asset in package'));
  assert.ok(bootOnly.text.includes('probe canvas2d unavailable'));
  assert.equal(bootOnly.text.includes('air boot ok'), false);

  // (c) Stub engine with createWxEntry whose bootGame rejects (WxAirBootError):
  // structured FONT_REQUIRED line; legacy probes still emitted afterwards.
  const stubEntry = {
    start: () => ({ stopped: false, generation: 1 }),
    loadSubpackage: (name) => Promise.resolve({ name }),
    bootGame: () => Promise.reject(new WxAirBootError('no font faces', WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED)),
  };
  const bootReject = await runLauncher({
    launcherSrc,
    files: looseFiles(),
    engineGlobal: { bootWxAuditEngine: () => ({ ok: true }), createWxEntry: () => stubEntry },
    stopWhen: (logs) => logs.some((l) => l.text.includes('air boot failed game=audit-smoke'))
      && logs.some((l) => l.text.includes('[audit-wx-build] air1 sections=')),
  });
  assert.ok(bootReject.text.includes(`[audit-wx-engine] air boot failed game=audit-smoke code=${WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED} message="no font faces"`));
  assert.match(bootReject.text, /\[audit-wx-build\] air1 sections=2 bytes=\d+ pool=ok poolCount=1 name=audit-smoke/);
  assert.equal(bootReject.text.includes('air boot ok'), false);

  // (d) Graphically present old minimal AIR1 package shape: sections=2 pool=ok poolCount=1 probe line.
  const air1Logs = bootOnly.logs.filter((l) => l.text.includes('[audit-wx-build] air1'));
  assert.equal(air1Logs.length, 1);
  assert.match(air1Logs[0].text, /air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke/);
});

test('M1491 launcher: game subpackage load failure after prewarm ok logs structured failure and never air-boots or forges ok', async () => {
  const launcherSrc = launcherGameJs(loosePlan());
  const harness = await runLauncher({
    launcherSrc,
    files: looseFiles(),
    engineGlobal: {
      bootWxAuditEngine: (opts) => {
        opts.log('[audit-wx-engine] boot prewarm ok bootPrewarmMs=1 wasmLayoutMs=0 wasmFontMs=0 moduleLoadMs=0 clock=injected');
        return { ok: true };
      },
    },
    failSubpackage: (req) => req.name === 'audit-smoke',
    stopWhen: (logs) => logs.some((l) => l.text.includes('subpackage load failed: audit-smoke')),
  });
  assert.ok(harness.text.includes('boot prewarm ok'));
  assert.ok(harness.text.includes('[audit-wx-build] subpackage load failed: audit-smoke'));
  assert.equal(harness.text.includes('subpackage loaded: audit-smoke'), false);
  assert.equal(harness.text.includes('air boot'), false, 'failed game subpackage load must not trigger an AIR1 boot attempt');
  assert.equal(harness.text.includes('boot prewarm failed'), false);
});

test('M1491/M341 no-engine explicit probe-only build launcher: probe-only flow unchanged (loadSubpackage + air1/wasm/font/canvas2d probes, no AIR1 lines)', async () => {
  await withTempDir('audit-wx-air-l3-noengine-', async (tmp) => {
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/noengine',
      probeOnly: true,
    });
    assert.equal(built.gate.pass, true);
    assert.equal(built.buildInfo.buildMode, 'probe-only');
    assert.equal(built.buildInfo.probeOnly, true);
    assert.equal(built.buildInfo.engineBundle, undefined);
    const outDir = built.outDir;
    const launcherSrc = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    parseScriptKinds(launcherSrc, 'no-engine game.js');
    const files = collectPackageFiles(outDir);
    const harness = await runLauncher({
      launcherSrc,
      files,
      stopWhen: (logs) => logs.some((l) => l.text.includes('probe canvas2d')),
    });
    assert.deepEqual(harness.state.loaded, ['audit-smoke']);
    assert.match(harness.text, /\[audit-wx-build\] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke/);
    assert.ok(harness.text.includes('probe wasm skipped: no wasm asset in package'));
    assert.ok(harness.text.includes('probe loadFont skipped: no font asset in package'));
    assert.ok(harness.text.includes('probe canvas2d unavailable'));
    assert.equal(harness.text.includes('audit-engine'), false);
    assert.equal(harness.text.includes('air boot'), false);
    assert.deepEqual(harness.logs.filter((l) => l.level === 'error'), []);
  });
});
