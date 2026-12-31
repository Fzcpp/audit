// Phase F (R-1/R-3/R-4b): wx-build prebaked APR1 rules + @keyframes sidecar
// into game subpackages, manifest sha256/bytes parity, main-package zero
// increment, real site baking, CLI parse and bootGame consumption.
// Pure Node (L1-static-file-bytes-only / L1-static-host-shim).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WX_BUILD_AIR_KEYFRAMES_FORMAT,
  WX_BUILD_AIR_KEYFRAMES_PATH,
  WX_BUILD_AIR_RULES_PATH,
  WxBuildError,
  buildWxPackage,
  parseBuildWxArgs,
} from '../../tools/wx-build/build-wx.mjs';
import {
  bakeCssTextsToPrecompiledTable,
  bakeGameSiteRulesSync,
} from '../../tools/air-compiler/bake-rules.mjs';
import { decodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { inspectWxPackageDir } from '../../tools/wx-package-gate/package-gate.mjs';
import {
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_KEYFRAMES_FORMAT,
  createWxEntry,
} from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

// The wx-build prebake path parses @keyframes through the bound value core
// adapter (no JS fallback after VALCUT); bind the real dist-v5 core like the
// production boot does.
const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm'),
  ))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function collectPackageFiles(dir) {
  const files = {};
  const walk = (abs, relBase) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, rel);
      else if (entry.isFile()) files[rel] = new Uint8Array(fs.readFileSync(childAbs));
    }
  };
  walk(dir, '');
  return files;
}

test('Phase F R-1/R-3: synthetic build bakes deterministic rules.apr1 + keyframes.json into the game subpackage with manifest sha256/bytes and zero main-package increment', () => {
  assert.equal(WX_BUILD_AIR_RULES_PATH, WX_ENTRY_DEFAULT_RULES_PATH);
  assert.equal(WX_BUILD_AIR_RULES_PATH, 'rules.apr1');
  assert.equal(WX_BUILD_AIR_KEYFRAMES_PATH, WX_ENTRY_DEFAULT_KEYFRAMES_PATH);
  assert.equal(WX_BUILD_AIR_KEYFRAMES_PATH, 'keyframes.json');
  assert.equal(WX_BUILD_AIR_KEYFRAMES_FORMAT, WX_ENTRY_KEYFRAMES_FORMAT);

  withTempDir('phasef-wx-synth-', (tmp) => {
    const first = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/a',
    });
    const outDir = first.outDir;
    assert.equal(first.gate.pass, true, JSON.stringify(first.gate.failures));

    const rulesRel = 'games/audit-smoke/rules.apr1';
    const keyframesRel = 'games/audit-smoke/keyframes.json';
    const rulesPath = path.join(outDir, rulesRel);
    const keyframesPath = path.join(outDir, keyframesRel);
    assert.ok(fs.existsSync(rulesPath), 'rules.apr1 must ship in games/<id>/');
    assert.ok(fs.existsSync(keyframesPath), 'keyframes.json sidecar must ship in games/<id>/');

    const rulesBytes = fs.readFileSync(rulesPath);
    const keyframesBytes = fs.readFileSync(keyframesPath);
    assert.equal(rulesBytes.subarray(0, 4).toString('latin1'), 'APR1');
    const decoded = decodePrecompiledRules(new Uint8Array(rulesBytes));
    assert.ok(decoded.rules.length > 0, 'synthetic template CSS must bake real rules');
    const keyframesDoc = JSON.parse(keyframesBytes.toString('utf8'));
    assert.equal(keyframesDoc.format, WX_BUILD_AIR_KEYFRAMES_FORMAT);
    assert.equal(keyframesDoc.version, 1);
    assert.match(keyframesDoc.sourceCssSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(keyframesDoc.keyframes, []);

    const air1 = first.buildInfo.air1[0];
    const manifest = air1.precompiledRules;
    assert.ok(manifest, 'air1 manifest must record precompiledRules');
    assert.equal(manifest.format, 'APR1');
    assert.equal(manifest.formatVersion, 1);
    assert.equal(manifest.relPath, rulesRel);
    assert.equal(manifest.bytes, rulesBytes.byteLength);
    assert.equal(manifest.sha256, sha256Hex(rulesBytes));
    assert.equal(manifest.ruleCount, decoded.rules.length);
    assert.equal(manifest.source, '(generated:synthetic)');
    assert.equal(manifest.sourceCssSha256, keyframesDoc.sourceCssSha256);
    assert.equal(manifest.keyframes.relPath, keyframesRel);
    assert.equal(manifest.keyframes.format, WX_BUILD_AIR_KEYFRAMES_FORMAT);
    assert.equal(manifest.keyframes.version, 1);
    assert.equal(manifest.keyframes.bytes, keyframesBytes.byteLength);
    assert.equal(manifest.keyframes.sha256, sha256Hex(keyframesBytes));
    assert.equal(manifest.keyframes.keyframesCount, 0);
    assert.equal(first.buildInfo.precompiledRules.sha256, manifest.sha256);
    assert.equal(first.buildInfo.precompiledRules.keyframes.sha256, manifest.keyframes.sha256);
    assert.deepEqual(first.buildInfo.precompiledRules.paths, [rulesRel]);
    assert.deepEqual(first.buildInfo.precompiledRules.keyframes.paths, [keyframesRel]);
    assert.equal(first.buildInfo.packageBudgets.mainBytes, first.gate.actual.mainBytes);

    // Main package zero increment: rules/keyframes belong to the game subpackage only.
    const inspection = inspectWxPackageDir(outDir);
    const mainFiles = inspection.stats.packageFiles
      .filter((f) => f.ownerType === 'main')
      .map((f) => f.path)
      .sort();
    assert.deepEqual(mainFiles, ['game.js', 'game.json', 'project.config.json', 'wx-build.marker.json']);
    assert.equal(mainFiles.includes(rulesRel), false);
    assert.equal(mainFiles.includes(keyframesRel), false);
    const rulesEntry = inspection.stats.packageFiles.find((f) => f.path === rulesRel);
    assert.equal(rulesEntry.ownerType, 'subpackage');
    assert.equal(rulesEntry.subpackageRoot, 'games/audit-smoke');
    const mainBytesOnDisk = mainFiles.reduce((sum, rel) => sum + fs.statSync(path.join(outDir, rel)).size, 0);
    assert.equal(first.gate.actual.mainBytes, mainBytesOnDisk, 'main package bytes exclude subpackage rules');

    // Deterministic rebuild: identical bytes and manifest sha.
    const second = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/b',
    });
    assert.equal(second.buildInfo.air1[0].precompiledRules.sha256, manifest.sha256);
    assert.equal(second.buildInfo.air1[0].precompiledRules.keyframes.sha256, manifest.keyframes.sha256);
    assert.deepEqual(
      fs.readFileSync(path.join(second.outDir, rulesRel)),
      rulesBytes,
    );
    assert.deepEqual(
      fs.readFileSync(path.join(second.outDir, keyframesRel)),
      keyframesBytes,
    );
  });
});

test('Phase F R-1/R-4b: real siteDir bake ships rules/keyframes, matches bakeGameSiteRulesSync, records diagnostics and preserves @keyframes parity with text compile', () => {
  withTempDir('phasef-wx-site-', (tmp) => {
    const siteDir = path.join(tmp, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    const inlineCss = '#card { width: 100px; height: 50px; color: rgb(1, 2, 3); }';
    const externalCss = [
      '@import url("theme.css");',
      '@font-face { font-family: X; src: url(x.ttf); }',
      '@keyframes pulse { from { opacity: 0.25; transform: translateX(0px); } to { opacity: 1; transform: translateX(10px); } }',
      '#anim { width: 20px; height: 10px; animation: pulse 1s linear infinite; }',
    ].join('\n');
    fs.writeFileSync(path.join(siteDir, 'game.html'), [
      '<html><head>',
      `<style>${inlineCss}</style>`,
      '<link rel="stylesheet" href="styles.css">',
      '<link rel="stylesheet" href="https://cdn.example.com/remote.css">',
      '</head><body><div id="card"></div><div id="anim"></div></body></html>',
    ].join('\n'));
    fs.writeFileSync(path.join(siteDir, 'styles.css'), externalCss);

    const siteBaked = bakeGameSiteRulesSync({ siteDir });
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'site-game',
      outDir: 'out/site',
      siteDir: 'site',
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));

    const air1 = built.buildInfo.air1[0];
    const manifest = air1.precompiledRules;
    const rulesRel = 'games/site-game/rules.apr1';
    const keyframesRel = 'games/site-game/keyframes.json';
    const rulesBytes = fs.readFileSync(path.join(built.outDir, rulesRel));
    const keyframesBytes = fs.readFileSync(path.join(built.outDir, keyframesRel));
    assert.deepEqual(new Uint8Array(rulesBytes), siteBaked.bytes, 'siteDir rules bytes equal bakeGameSiteRulesSync output');
    assert.equal(manifest.sha256, sha256Hex(rulesBytes));
    assert.equal(manifest.bytes, rulesBytes.byteLength);
    assert.equal(manifest.ruleCount, siteBaked.ruleCount);
    assert.equal(manifest.sourceCssSha256, siteBaked.manifest.sourceCssSha256);
    assert.match(manifest.source, /^site:site$/);

    // Diagnostics: remote link skip, @keyframes, @import, unsupported @font-face.
    assert.equal(manifest.diagnosticsCount, siteBaked.diagnostics.length);
    assert.equal(built.buildInfo.precompiledRules.diagnosticsCount, siteBaked.diagnostics.length);
    const reasons = built.buildInfo.precompiledRules.diagnostics.map((d) => String(d.reason));
    assert.ok(reasons.some((r) => r.includes('@keyframes')), 'keyframes diagnosed');
    assert.ok(reasons.some((r) => r.includes('@import')), '@import diagnosed');
    assert.ok(reasons.some((r) => r.includes('external stylesheet')), 'remote link diagnosed');
    assert.ok(reasons.some((r) => r.includes('skipped')), 'unsupported at-rule diagnosed');

    // Keyframes sidecar equals the runtime text-compiler output (same source order).
    const keyframesDoc = JSON.parse(keyframesBytes.toString('utf8'));
    const compiled = compileCssTextsToRules([inlineCss, externalCss]);
    assert.deepEqual(keyframesDoc.keyframes, compiled.keyframes);
    assert.equal(keyframesDoc.keyframes.length, 1);
    assert.equal(keyframesDoc.keyframes[0].name, 'pulse');
    assert.deepEqual(keyframesDoc.keyframes[0].frames.map((f) => f.offset), [0, 1]);
    assert.equal(manifest.keyframes.keyframesCount, 1);
    assert.equal(manifest.keyframes.sha256, sha256Hex(keyframesBytes));
  });
});

test('Phase F R-1/R-3: explicit options/CLI parse/conflicts/invalid inputs fail closed or record source', () => {
  withTempDir('phasef-wx-options-', (tmp) => {
    const parsed = parseBuildWxArgs(['--ir', 'x.air1', '--site', 'site', '--out', 'out']);
    assert.equal(parsed.siteDir, 'site');
    assert.throws(
      () => parseBuildWxArgs(['--ir', 'x.air1', '--site', 'a', '--site', 'b']),
      /--site may be specified only once/,
    );

    const baked = bakeCssTextsToPrecompiledTable(['.a { width: 10px; }']);
    const blocks = [{ name: 'fade', frames: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] }];
    const explicit = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'g',
      outDir: 'out/explicit',
      precompiledRules: baked.bytes,
      keyframes: blocks,
    });
    const manifest = explicit.buildInfo.air1[0].precompiledRules;
    assert.equal(manifest.source, '(options.precompiledRules)');
    assert.equal(manifest.sha256, sha256Hex(baked.bytes));
    assert.equal(manifest.ruleCount, baked.ruleCount);
    assert.equal(manifest.sourceCssSha256, null);
    assert.equal(manifest.keyframes.keyframesCount, 1);
    const explicitKf = JSON.parse(fs.readFileSync(path.join(explicit.outDir, 'games/g/keyframes.json'), 'utf8'));
    assert.deepEqual(explicitKf.keyframes, blocks);

    const make = (extra) => () => buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'g',
      outDir: 'out/bad',
      ...extra,
    });
    for (const [label, fn, pattern] of [
      ['site + precompiled conflict', make({ siteDir: 'site', precompiledRules: baked.bytes }), /cannot be combined/],
      ['missing site dir', make({ siteDir: 'missing-site' }), /failed to bake precompiled rules/],
      ['invalid bytes shape', make({ precompiledRules: 'not-bytes' }), /Uint8Array/],
      ['corrupt APR1 bytes', make({ precompiledRules: new Uint8Array(16).fill(1) }), /not a valid APR1 table/],
      ['invalid keyframes shape', make({ precompiledRules: baked.bytes, keyframes: [{ name: 'x', frames: [] }] }), /options\.keyframes/],
      ['inline template external link', make({ templateHtml: '<html><head><link rel="stylesheet" href="a.css"></head><body></body></html>' }), /external stylesheet/],
    ]) {
      assert.throws(fn, (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_PRECOMPILED_RULES' && pattern.test(e.message), label);
    }
    assert.equal(fs.existsSync(path.join(tmp, 'out/bad')), false, 'failed bakes never create the out dir');

    // Legacy probe-only (no template/site/rules) keeps precompiledRules null.
    const air1Path = path.join(tmp, 'probe.air1');
    fs.writeFileSync(air1Path, buildMinimalAir1Probe());
    const probe = buildWxPackage({ cwd: tmp, ir: [air1Path], gameId: 'probe', outDir: 'out/probe' });
    assert.equal(probe.buildInfo.precompiledRules, null);
    assert.equal(fs.existsSync(path.join(probe.outDir, 'games/probe/rules.apr1')), false);
  });
});

function buildMinimalAir1Probe() {
  // Smallest valid AIR1 container bytes (matches buildMinimalAir1 fixture).
  const envBind = new Uint32Array(8);
  envBind[0] = 1;
  envBind[1] = 390;
  envBind[2] = 844;
  const strings = ['audit-wx-build-template'];
  const unitCount = strings.reduce((sum, s) => sum + s.length, 0);
  const poolLen = 12 + (strings.length + 1) * 4 + unitCount * 2;
  const stringsSection = Buffer.alloc(poolLen);
  stringsSection.writeUInt32LE(strings.length, 0);
  stringsSection.writeUInt32LE(unitCount, 4);
  stringsSection.writeUInt32LE(0, 8);
  let unitOff = 0;
  for (let i = 0; i < strings.length; i += 1) {
    stringsSection.writeUInt32LE(unitOff, 12 + i * 4);
    for (let c = 0; c < strings[i].length; c += 1) {
      stringsSection.writeUInt16LE(strings[i].charCodeAt(c), 12 + (strings.length + 1) * 4 + unitOff * 2);
      unitOff += 1;
    }
  }
  stringsSection.writeUInt32LE(unitOff, 12 + strings.length * 4);
  const envBytes = Buffer.from(envBind.buffer);
  const headerSize = 28 + 2 * 20;
  const dataOffset = headerSize;
  const total = headerSize + envBytes.length + poolLen;
  const out = Buffer.alloc(total);
  out.write('AIR1', 0, 'latin1');
  out.writeUInt16LE(1, 4);
  out.writeUInt16LE(headerSize, 6);
  out.writeUInt16LE(2, 24);
  out.writeUInt16LE(0x0001, 28 + 0);
  out.writeUInt32LE(32, 28 + 4);
  out.writeUInt32LE(1, 28 + 8);
  out.writeUInt32LE(dataOffset, 28 + 12);
  out.writeUInt32LE(envBytes.length, 28 + 16);
  out.writeUInt16LE(0x0002, 28 + 20);
  out.writeUInt32LE(0, 28 + 24);
  out.writeUInt32LE(strings.length, 28 + 28);
  out.writeUInt32LE(dataOffset + envBytes.length, 28 + 32);
  out.writeUInt32LE(poolLen, 28 + 36);
  envBytes.copy(out, dataOffset);
  stringsSection.copy(out, dataOffset + envBytes.length);
  return out;
}

test('Phase F R-3: generated engine launcher emits RULES_PATHS/KEYFRAMES_PATHS and forwards both paths to bootGame', () => {
  withTempDir('phasef-wx-launcher-', (tmp) => {
    fs.writeFileSync(
      path.join(tmp, 'engine.mjs'),
      'export function createWxEntry() { return {}; }\nexport function bootWxAuditEngine() { return { ok: true }; }\n',
    );
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/eng',
      engineEntry: 'engine.mjs',
    });
    const launcher = fs.readFileSync(path.join(built.outDir, 'game.js'), 'utf8');
    assert.match(launcher, /var RULES_PATHS = \{"audit-smoke":"rules\.apr1"\};/);
    assert.match(launcher, /var KEYFRAMES_PATHS = \{"audit-smoke":"keyframes\.json"\};/);
    assert.match(launcher, /precompiledRulesPath: RULES_PATHS\[name\] \|\| null,/);
    assert.match(launcher, /keyframesPath: KEYFRAMES_PATHS\[name\] \|\| null,/);
  });
});

test('Phase F R-2/R-3: bootGame on a built package injects packaged rules.apr1 bytes and parsed keyframes sidecar; missing artifacts fail closed', async () => {
  await withTempDirAsync('phasef-wx-boot-', async (tmp) => {
    const siteDir = path.join(tmp, 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'game.html'), [
      '<html><head><style>',
      '@keyframes pop { from { opacity: 0; } to { opacity: 1; } }',
      '#card { width: 120px; height: 60px; animation: pop 1s linear; }',
      '</style></head><body><div id="card"></div></body></html>',
    ].join('\n'));
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/boot',
      siteDir: 'site',
    });
    const files = collectPackageFiles(built.outDir);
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
    files['games/audit-smoke/font.faf1'] = faf1;
    const rulesBytes = files['games/audit-smoke/rules.apr1'];
    const keyframesDoc = JSON.parse(Buffer.from(files['games/audit-smoke/keyframes.json']).toString('utf8'));
    assert.equal(keyframesDoc.keyframes.length, 1);

    const makeEntry = (customFiles = files) => {
      const { wx } = createWxEnv({
        subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
        files: customFiles,
      });
      const captured = [];
      const entry = createWxEntry({
        wx,
        subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
        createAirBoot: async (options) => {
          captured.push(options);
          return { dispose() { return { disposed: true }; } };
        },
      });
      return { entry, captured };
    };

    const { entry, captured } = makeEntry();
    await entry.loadSubpackage('audit-smoke');
    await entry.bootGame('audit-smoke', {});
    assert.equal(captured.length, 1);
    assert.deepEqual(new Uint8Array(captured[0].precompiledRules), new Uint8Array(rulesBytes));
    assert.deepEqual(captured[0].keyframes, keyframesDoc.keyframes);
    assert.deepEqual(new Uint8Array(captured[0].fontAsset), faf1, 'packaged font.faf1 injected fail-closed');
    assert.equal(captured[0].fontAssetFamily, 'audit-wx-font');
    assert.equal(captured[0].html.includes('data:') || captured[0].html.includes('audit-card'), true);
    for (const stripped of ['precompiledRulesPath', 'keyframesPath', 'rulesPath', 'allowCssTextCompile']) {
      assert.equal(Object.prototype.hasOwnProperty.call(captured[0], stripped), false, `${stripped} must not leak`);
    }

    // Missing rules / missing keyframes fail closed with distinct codes.
    const noRules = { ...files };
    delete noRules['games/audit-smoke/rules.apr1'];
    const missingRules = makeEntry(noRules);
    await missingRules.entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      missingRules.entry.bootGame('audit-smoke', {}),
      (e) => e.code === 'WX_ENTRY_PRECOMPILED_RULES_REQUIRED',
    );

    const noKeyframes = { ...files };
    delete noKeyframes['games/audit-smoke/keyframes.json'];
    const missingKeyframes = makeEntry(noKeyframes);
    await missingKeyframes.entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      missingKeyframes.entry.bootGame('audit-smoke', {}),
      (e) => e.code === 'WX_ENTRY_KEYFRAMES_REQUIRED',
    );
  });
});

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
