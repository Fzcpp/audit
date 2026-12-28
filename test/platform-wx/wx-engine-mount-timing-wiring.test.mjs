// M1491 Phase E cutover of the M444/M450 wiring assertions.
// The M431 mount timing / M442 mount renderer wiring belonged to the retired
// mountPipeline entry surface: engine-entry.mjs no longer re-exports
// withMountTiming / mountRenderer / mountTiming (blueprint §6.5), and the
// generated subpackage factory no longer wraps a mount callback.
// Surviving capabilities are asserted on the new AIR1 path instead:
// - engine-entry exports the AIR1 surface and must NOT expose legacy timing /
//   mount exports (fail-closed architecture pin);
// - the real AIR1 engine bundle carries wx-air-boot / wx-air-host /
//   wx-air-font / wx-entry / air-assembly instead of mount timing modules;
// - honest timing fields are reported by the shared AIR1 runtime frame result
//   (frameMs / layoutMs / drawMs — measured by air-runtime and surfaced through
//   wx-air-boot renderFrame/stats.lastFrame; no mountTiming facade is faked);
// - the launcher wires AIR1 prewarm + air boot (no `mount game=` / syncMs /
//   withMountTiming lines) and stays ES5 + scan-clean;
// - the generated subpackage factory exposes the AIR1 boot contract without
//   mount/withMountTiming/renderer timing options.
// Pure Node (L1-static-host-shim / L1-static-file-bytes-only); no Chrome, no
// WeChat DevTools.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { parse as acornParse, tokenizer, tokTypes } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { bundleEngine } from '../../tools/wx-build/engine-bundle.mjs';
import { buildWxPackage, launcherGameJs } from '../../tools/wx-build/build-wx.mjs';
import * as engineEntry from '../../tools/wx-build/engine-entry.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const ENGINE_ENTRY_PATH = path.join(AUDIT_ROOT, 'tools', 'wx-build', 'engine-entry.mjs');
const WX_AIR_BOOT_PATH = path.join(AUDIT_ROOT, 'src', 'platform', 'wx', 'wx-air-boot.mjs');
const AIR_RUNTIME_PATH = path.join(AUDIT_ROOT, 'src', 'air-runtime', 'runtime.mjs');
const ENGINE_ENTRY_REL = 'tools/wx-build/engine-entry.mjs';

const LEGACY_TIMING_EXPORT_NAMES = [
  'withMountTiming',
  'wrapMount',
  'mountTiming',
  'mountRenderer',
  'WX_ENGINE_MOUNT_TIMING_SCHEMA_VERSION',
  'WX_ENGINE_MOUNT_TIMING_EVIDENCE_LAYER',
  'MOUNT_TIMING_LOG_PREFIX',
  'FRAME_MS_STATUS',
  'RENDERER_STATUS',
  'WX_MOUNT_TIMING_ERROR_CODES',
  'WxEngineMountTimingError',
  'WX_MOUNT_RENDERER_SCHEMA_VERSION',
  'WX_MOUNT_RENDERER_EVIDENCE_LAYER',
  'WX_MOUNT_RENDERER_BACKEND',
  'WX_MOUNT_RENDERER_ERROR_CODES',
  'WxMountRendererError',
  'createWxMountRenderer',
  'inspectWxDrawPlan',
  'freshWxFrameRecord',
];

const AIR1_EXPORT_NAMES = [
  'createWxEntry',
  'createWxAirBoot',
  'createWxAirHost',
  'createWxFontShaper',
  'createWxFontMetricsProvider',
  'bootWxAuditEngine',
  'createWxAuditEngineBoot',
  'instantiateWxWasm',
  'validateWasmExports',
];

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function staticImportSpecifiers(src) {
  return [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

function parseScriptKinds(code, label) {
  assert.doesNotThrow(() => acornParse(code, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: ES2018 parse`);
  let coalesce = 0;
  let questionDot = 0;
  for (const token of tokenizer(code, { ecmaVersion: 'latest', sourceType: 'script' })) {
    if (token.type === tokTypes.coalesce) coalesce += 1;
    if (token.type === tokTypes.questionDot) questionDot += 1;
  }
  assert.equal(coalesce, 0, `${label}: no ?? tokens`);
  assert.equal(questionDot, 0, `${label}: no ?. tokens`);
}

let realBundleCache = null;
function getRealBundle() {
  if (!realBundleCache) {
    realBundleCache = bundleEngine({ cwd: AUDIT_ROOT, entry: ENGINE_ENTRY_REL, rootDir: AUDIT_ROOT });
  }
  return realBundleCache;
}

test('M1491 engine-entry: AIR1 exports present, legacy mount timing / renderer exports retired (fail-closed pin)', () => {
  for (const name of AIR1_EXPORT_NAMES) {
    assert.equal(typeof engineEntry[name], 'function', `engine-entry must export AIR1 ${name}`);
  }
  for (const name of LEGACY_TIMING_EXPORT_NAMES) {
    assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, name), false, `engine-entry must not export legacy ${name}`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, 'mountPipeline'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(engineEntry, 'createWxMountPipeline'), false);

  const entrySrc = fs.readFileSync(ENGINE_ENTRY_PATH, 'utf8');
  const imports = staticImportSpecifiers(entrySrc);
  assert.ok(imports.includes('../../src/platform/wx/wx-air-boot.mjs'), 'engine-entry must import wx-air-boot');
  assert.equal(imports.includes('../../src/platform/wx/wx-engine-mount-timing.mjs'), false, 'engine-entry must not import the retired mount timing module');
  assert.equal(imports.includes('../../src/platform/wx/wx-mount-renderer.mjs'), false, 'engine-entry must not import the retired mount renderer module');
  assert.ok(imports.every((s) => s.startsWith('./') || s.startsWith('../')), 'engine-entry imports stay relative');
  assert.equal(imports.some((s) => s.startsWith('node:')), false, 'engine-entry has zero node: imports');
  for (const token of ['withMountTiming', 'wrapMount', 'renderer: pipeline.renderer', 'frameMsStatus', 'syncMs', 'mountPipeline', 'mountRenderer']) {
    assert.equal(entrySrc.includes(token), false, `engine-entry source must not wire legacy timing token ${token}`);
  }
  assert.deepEqual(scanSourceText(entrySrc, 'tools/wx-build/engine-entry.mjs'), [], 'engine-entry must satisfy wx source scan');
});

test('M1491 real AIR1 engine bundle: no legacy timing modules, ES2018/scan clean, locked-vm exports', () => {
  const bundle = getRealBundle();
  const modulePaths = bundle.modules.map((m) => m.path);
  for (const rel of [
    'src/platform/wx/wx-air-boot.mjs',
    'src/platform/wx/wx-air-host.mjs',
    'src/platform/wx/wx-air-font.mjs',
    'src/platform/wx/wx-entry.mjs',
    'src/air-assembly/assembly.mjs',
    'src/air-runtime/runtime.mjs',
  ]) {
    assert.ok(modulePaths.includes(rel), `real AIR1 engine bundle must include ${rel}`);
  }
  for (const rel of [
    'src/platform/wx/wx-engine-mount-timing.mjs',
    'src/platform/wx/wx-mount-renderer.mjs',
    'src/platform/wx/wx-mount-pipeline.mjs',
    'src/platform/wx/wx-engine-boot.mjs',
    'src/font-shaper-rs/index.mjs',
    'kernel/session.mjs',
  ]) {
    assert.equal(modulePaths.includes(rel), false, `real AIR1 engine bundle must not include legacy ${rel}`);
  }
  parseScriptKinds(bundle.code, 'real AIR1 engine bundle');
  assert.deepEqual(scanSourceText(bundle.code, 'audit-engine/game.js'), []);
  for (const token of ['withMountTiming', 'mountPipeline', 'mount game=', 'frameMsStatus', 'syncMs=', 'mountTiming']) {
    assert.equal(bundle.code.includes(token), false, `bundle must not contain legacy timing token ${token}`);
  }
  const sandbox = { module: { exports: {} }, exports: {} };
  const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
  vm.runInContext(bundle.code, ctx, { filename: 'audit-engine/game.js' });
  const ex = sandbox.module.exports;
  for (const name of AIR1_EXPORT_NAMES) {
    assert.equal(typeof ex[name], 'function', `bundle must export AIR1 ${name}`);
  }
  for (const name of LEGACY_TIMING_EXPORT_NAMES) {
    assert.equal(Object.prototype.hasOwnProperty.call(ex, name), false, `bundle must not export legacy ${name}`);
  }
  assert.equal(ex.WX_AIR_BOOT_SCHEMA_VERSION, 'audit-wx-air-boot/1');
  assert.equal(typeof ex.WX_AIR_BOOT_ERROR_CODES.FONT_REQUIRED, 'string');
});

test('M1491 honest timing surface: AIR1 runtime frame reports measured frameMs/layoutMs/drawMs and wx-air-boot forwards the frame as lastFrame', () => {
  // Static contract anchors: air-runtime builds the frame record with
  // measured timing fields and wx-air-boot exposes the assembly frame result
  // through controller.renderFrame -> stats.lastFrame (no self-reported
  // frameMs from a legacy renderer facade).
  const runtimeSrc = fs.readFileSync(AIR_RUNTIME_PATH, 'utf8');
  assert.ok(runtimeSrc.includes('const frameMs = elapsed(frameStart);'), 'runtime must measure frameMs on the frame clock');
  assert.ok(runtimeSrc.includes('const layoutMs = layoutNeeded ? elapsed(layoutT0) : null;'), 'runtime measures layoutMs only when layout ran');
  assert.ok(/drawMs/.test(runtimeSrc), 'runtime must report drawMs');
  const bootSrc = fs.readFileSync(WX_AIR_BOOT_PATH, 'utf8');
  assert.ok(bootSrc.includes('frameCount += 1;'));
  assert.ok(bootSrc.includes('lastFrame = result;'), 'wx-air-boot must surface the assembly frame result as lastFrame');
  assert.ok(bootSrc.includes('lastFrame,'));
  assert.equal(bootSrc.includes('frameMsStatus'), false, 'wx-air-boot must not fake legacy frameMsStatus fields');
  assert.equal(bootSrc.includes('withMountTiming'), false, 'wx-air-boot must not use legacy timing wrappers');
  // Dynamic measurement of frameMs/layoutMs/drawMs through a real AIR1 boot is
  // asserted in wx-entry-air1-cutover.test.mjs (locked vm strings:false E2E).
});

test('M1491 generated subpackage factory: AIR1 boot contract only, no mount/mountEntries/timing wiring, ES5 + scan clean', () => {
  withTempDir('audit-wx-air-factory-', (tmp) => {
    fs.writeFileSync(path.join(tmp, 'engine-fixture.mjs'), 'export const marker = 1;\n');
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/factory',
      engineEntry: path.join(tmp, 'engine-fixture.mjs'),
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));
    const subSrc = fs.readFileSync(path.join(built.outDir, 'games', 'audit-smoke', 'game.js'), 'utf8');
    // Subpackage factory entry must stay ES5 compatible and scan clean.
    assert.doesNotThrow(() => acornParse(subSrc, { ecmaVersion: 5, sourceType: 'script' }), 'subpackage factory must parse as ES5');
    assert.deepEqual(scanSourceText(subSrc, 'games/audit-smoke/game.js'), []);
    for (const forbidden of [
      'require(',
      'shared/audit-engine.js',
      'withMountTiming',
      'wrapMount',
      'syncMs',
      'frameMs',
      'frameMsStatus',
      'renderer',
      'mountEntries',
      'mountPipeline',
      'compileTrace',
    ]) {
      assert.equal(subSrc.includes(forbidden), false, `subpackage factory must not contain legacy wiring token ${forbidden}`);
    }
    assert.ok(subSrc.includes('__AUDIT_WX_AIR_ENGINE__'));
    assert.ok(subSrc.includes('createWxEntry'));
    assert.ok(subSrc.includes('bootGame'));
    assert.ok(subSrc.includes('loadSubpackage'));

    // Runtime contract in locked vm: legacy timing options are rejected as
    // unknown plain-option pass-through is not exposed; only AIR1 boot exists.
    const sandbox = { module: { exports: {} }, exports: {} };
    const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: true } });
    vm.runInContext(subSrc, ctx, { filename: 'games/audit-smoke/game.js' });
    const started = sandbox.module.exports({});
    assert.equal(started.gameId, 'audit-smoke');
    assert.equal(started.root, 'games/audit-smoke');
    assert.equal(started.engine, null);
    for (const legacyKey of ['mount', 'mountEntries']) {
      assert.equal(legacyKey in started, false, `factory must not expose ${legacyKey}`);
    }
    const created = started.createGame({});
    for (const legacyKey of ['mount', 'mountEntries']) {
      assert.equal(legacyKey in created, false, `createGame must not expose ${legacyKey}`);
    }
    assert.equal(typeof started.boot, 'function');
    assert.equal(typeof created.boot, 'function');
    assert.equal(typeof started.createEntry, 'function');
    assert.equal(typeof started.loadSubpackage, 'function');
  });
});

test('M1491 launcher: AIR1 wiring only (no mount probe / mount timing lines), ES5 + scan clean; no-engine path unchanged', () => {
  const enginePlan = {
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: ['audit-wasm/audit_layout_kernel.wasm', 'audit-wasm/audit_font_shaper.wasm'],
    fontPath: null,
    subpackages: [
      { name: 'audit-smoke', root: 'games/audit-smoke' },
      { name: 'audit-engine', root: 'audit-engine' },
      { name: 'audit-wasm', root: 'audit-wasm' },
    ],
    engineBundle: { dest: 'audit-engine/game.js', subpackage: { name: 'audit-engine', root: 'audit-engine' } },
  };
  const launcher = launcherGameJs(enginePlan);
  assert.doesNotThrow(() => acornParse(launcher, { ecmaVersion: 5, sourceType: 'script' }), 'launcher must parse as ES5');
  parseScriptKinds(launcher, 'engine launcher');
  assert.deepEqual(scanSourceText(launcher, 'game.js'), []);
  assert.ok(launcher.includes('bootWxAuditEngine'));
  assert.ok(launcher.includes('createWxEntry'));
  assert.ok(launcher.includes('__AUDIT_WX_AIR_ENGINE__'));
  assert.ok(launcher.includes('air boot ok'));
  assert.ok(launcher.includes('air boot failed'));
  for (const forbidden of [
    'require(',
    'shared/audit-engine.js',
    'mountPipeline',
    'withMountTiming',
    'mount game=',
    'mount failed',
    'syncMs=',
    'frameMsStatus',
    'kernelEmptyStepMs',
  ]) {
    assert.equal(launcher.includes(forbidden), false, `engine launcher must not contain legacy token ${forbidden}`);
  }

  const noEnginePlan = {
    templates: [{ gameId: 'audit-smoke' }],
    wasmUrls: [],
    fontPath: null,
  };
  const legacyLauncher = launcherGameJs(noEnginePlan);
  assert.doesNotThrow(() => acornParse(legacyLauncher, { ecmaVersion: 5, sourceType: 'script' }));
  assert.deepEqual(scanSourceText(legacyLauncher, 'game.js'), []);
  for (const forbidden of ['audit-engine', 'audit-wasm', '__AUDIT_WX_AIR_ENGINE__', 'bootWxAuditEngine', 'createWxEntry', 'air boot', 'require(']) {
    assert.equal(legacyLauncher.includes(forbidden), false, `no-engine launcher must stay M288 probe-only (found ${forbidden})`);
  }
  assert.ok(legacyLauncher.includes('loadSubpackage'));
  assert.ok(legacyLauncher.includes('runProbe'));
});
