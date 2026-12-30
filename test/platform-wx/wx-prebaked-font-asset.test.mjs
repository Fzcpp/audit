// Phase F F-4/F-5/F-3: wx-build auto-bakes a FontAsset (FAF1) into
// games/<id>/font.faf1 with the real shaper wasm (site charset + host TTF),
// bootGame injects it by default (fontAsset/fontAssetFamily; retired
// strictFontAsset is rejected fail-closed)
// and keeps the explicit .ttf path mutually exclusive. Pure Node
// (L1-static-file-bytes-only / L1-static-host-shim).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  WX_BUILD_AIR_FONT_ASSET_PATH,
  WxBuildError,
  buildWxPackage,
  parseBuildWxArgs,
  runCli,
  usageText,
} from '../../tools/wx-build/build-wx.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { bakeFontAsset } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { decodeFontAsset, encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { extractCharsetFromSite } from '../../tools/air-font-bake/charset.mjs';
import { inspectWxPackageDir } from '../../tools/wx-package-gate/package-gate.mjs';
import {
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_KEYFRAMES_FORMAT,
  createWxEntry,
} from '../../src/platform/wx/wx-entry.mjs';
import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';
import { buildTestTtf } from '../air-assembly/helpers.mjs';

const PRINTABLE_ASCII = Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i);
const SITE_TEXT_CPS = [0x4e2d, 0x6587]; // 中文
const STAR_CP = 0x2605; // ★

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  let result;
  try {
    result = fn(dir);
  } catch (e) {
    cleanup();
    throw e;
  }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(cleanup);
  cleanup();
  return result;
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function makeCoveringTtf({ extra = [] } = {}) {
  const cps = [...PRINTABLE_ASCII, ...SITE_TEXT_CPS, ...extra];
  const unique = Array.from(new Set(cps)).sort((a, b) => a - b);
  return buildTestTtf({
    unitsPerEm: 1000,
    codePoints: unique,
    // Keep every advance distinct from the notdef advance (500) so coverage
    // probing never misclassifies a real glyph as .notdef.
    advances: unique.map((_, index) => 600 + (index % 5) * 10),
  });
}

function writeSiteFixture(tmp, { includeCjk = true } = {}) {
  const siteDir = path.join(tmp, 'site');
  fs.mkdirSync(siteDir, { recursive: true });
  const text = includeCjk ? '中文 AV' : 'AV 123';
  fs.writeFileSync(path.join(siteDir, 'game.html'), [
    '<html><head><link rel="stylesheet" href="style.css"></head>',
    `<body><div id="t">${text}</div></body></html>`,
  ].join('\n'));
  fs.writeFileSync(path.join(siteDir, 'style.css'), '#t { color: red; }');
  fs.writeFileSync(path.join(siteDir, 'app.js'), `const label = "${text}";`);
  return siteDir;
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

function makeBakedRules() {
  const baked = bakeCssTextsToPrecompiledTable(['#t { width: 80px; height: 20px; }']);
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

function makeEntryWithFiles(files) {
  const { wx } = createWxEnv({
    subpackages: [{ name: 'audit-smoke', root: 'games/audit-smoke' }],
    files,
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
}

function bootFiles({ fontAssetBytes, template = '<html><body><div id="t">AV</div></body></html>' } = {}) {
  const { baked, keyframesBytes } = makeBakedRules();
  const files = {
    'games/audit-smoke/package.bin': buildMinimalAir1BytesForTest(),
    [`games/audit-smoke/${WX_ENTRY_DEFAULT_TEMPLATE_PATH}`]: new Uint8Array(Buffer.from(template, 'utf8')),
    [`games/audit-smoke/${WX_ENTRY_DEFAULT_RULES_PATH}`]: baked.bytes,
    [`games/audit-smoke/${WX_ENTRY_DEFAULT_KEYFRAMES_PATH}`]: keyframesBytes,
    'games/audit-smoke/fonts/ui.ttf': new Uint8Array([0, 1, 0, 0, 42]),
  };
  if (fontAssetBytes !== undefined && fontAssetBytes !== null) {
    files[`games/audit-smoke/${WX_ENTRY_DEFAULT_FONT_ASSET_PATH}`] = fontAssetBytes;
  }
  return files;
}

async function bakeFixtureFont(fontBytes) {
  const cps = [...PRINTABLE_ASCII, ...SITE_TEXT_CPS];
  const result = await bakeFontAsset({
    fontBytes,
    codePoints: cps,
    kernScope: 'ascii+common',
    kernTopN: 512,
  });
  return new Uint8Array(result.bytes);
}

test('Phase F F-4/F-5: siteDir + host font auto-bakes deterministic games/<id>/font.faf1 via the real shaper; manifest records sha/bytes/codepoints/glyphCount/coverage; main package carries zero font asset bytes', async () => {
  assert.equal(WX_BUILD_AIR_FONT_ASSET_PATH, 'font.faf1');
  assert.equal(WX_ENTRY_DEFAULT_FONT_ASSET_PATH, 'font.faf1');

  await withTempDir('phasef-wx-f4-', async (tmp) => {
    const siteDir = writeSiteFixture(tmp);
    const ttf = makeCoveringTtf();
    const fontPath = path.join(tmp, 'font.ttf');
    fs.writeFileSync(fontPath, ttf);

    const baseline = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/base',
      siteDir: 'site',
      fontSource: 'font.ttf',
      fontAssetBake: false,
    });
    assert.equal(baseline.gate.pass, true, JSON.stringify(baseline.gate.failures));
    assert.equal(baseline.buildInfo.fontAsset, null);

    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/a',
      siteDir: 'site',
      fontSource: 'font.ttf',
    });
    assert.equal(built.gate.pass, true, JSON.stringify(built.gate.failures));

    const fontRel = 'games/audit-smoke/font.faf1';
    const fafBytes = fs.readFileSync(path.join(built.outDir, fontRel));
    assert.equal(fafBytes.subarray(0, 4).toString('latin1'), 'FAF1');
    const decoded = decodeFontAsset(new Uint8Array(fafBytes));
    const siteCharset = extractCharsetFromSite(siteDir, { excludeControlChars: true });
    const expectedCps = siteCharset.codePoints;
    assert.ok(expectedCps.includes(0x4e2d) && expectedCps.includes(0x6587), 'site static text CJK chars are in the charset');
    assert.ok(PRINTABLE_ASCII.every((cp) => expectedCps.includes(cp)), 'printable ASCII is always included');
    assert.deepEqual(decoded.codePoints, expectedCps, 'baked FAF1 code points equal the site charset');
    assert.equal(decoded.glyphCount, expectedCps.length);
    assert.equal(decoded.fontSizePx, 16);
    assert.equal(decoded.unitsPerEm, 1000);
    assert.ok(decoded.coverageIntervals.length > 0);
    for (const cp of expectedCps) {
      assert.ok(decoded.codePoints.includes(cp), `U+${cp.toString(16)} advance entry baked`);
    }

    // Real-shaper oracle: identical bytes to a direct bakeFontAsset call.
    const oracle = await bakeFontAsset({
      fontPath,
      codePoints: expectedCps,
      kernScope: 'ascii+common',
      kernTopN: 512,
    });
    assert.deepEqual(new Uint8Array(fafBytes), new Uint8Array(oracle.bytes), 'build bake equals direct real-shaper bakeFontAsset');

    const manifest = built.buildInfo.air1[0].fontAsset;
    assert.ok(manifest, 'air1 manifest records fontAsset');
    assert.equal(manifest.format, 'FAF1');
    assert.equal(manifest.formatVersion, 2);
    assert.equal(manifest.baked, true);
    assert.equal(manifest.relPath, fontRel);
    assert.equal(manifest.bytes, fafBytes.byteLength);
    assert.equal(manifest.sha256, sha256Hex(fafBytes));
    assert.deepEqual(manifest.codePoints, expectedCps);
    assert.equal(manifest.codePointCount, expectedCps.length);
    assert.equal(manifest.glyphCount, decoded.glyphCount);
    assert.equal(manifest.coverageIntervalCount, decoded.coverageIntervals.length);
    assert.equal(manifest.coverageProbedCount, expectedCps.length);
    assert.equal(manifest.kernScope, 'ascii+common');
    assert.equal(manifest.kernPairCount, decoded.kernPairs.length);
    assert.equal(manifest.source, 'baked:site:site+fontSource:font.ttf');
    assert.equal(manifest.charsetSource, 'site:site');
    assert.equal(manifest.fontSource, 'font.ttf');

    const cont = built.buildInfo.fontAssets.find((a) => a.packagePath === fontRel);
    assert.ok(cont);
    assert.equal(cont.bytes, fafBytes.byteLength);
    assert.equal(cont.sha256, manifest.sha256);
    assert.deepEqual(cont.codePoints, expectedCps);
    assert.equal(built.buildInfo.fontAsset.sha256, manifest.sha256);
    assert.deepEqual(built.buildInfo.fontAsset.paths, [fontRel]);
    assert.equal(built.buildInfo.packageBudgets.fontAssetBytes, fafBytes.byteLength);

    // Main package zero font-asset bytes: no .faf1 anywhere in main.
    const inspection = inspectWxPackageDir(built.outDir);
    const mainFiles = inspection.stats.packageFiles
      .filter((f) => f.ownerType === 'main')
      .map((f) => f.path)
      .sort();
    assert.deepEqual(mainFiles, ['fonts/font.ttf', 'game.js', 'game.json', 'project.config.json', 'wx-build.marker.json']);
    assert.equal(mainFiles.some((p) => p.endsWith('.faf1')), false);
    const fontEntry = inspection.stats.packageFiles.find((f) => f.path === fontRel);
    assert.equal(fontEntry.ownerType, 'subpackage');
    assert.equal(fontEntry.subpackageRoot, 'games/audit-smoke');
    const mainBytesOnDisk = mainFiles.reduce((sum, rel) => sum + fs.statSync(path.join(built.outDir, rel)).size, 0);
    assert.equal(built.gate.actual.mainBytes, mainBytesOnDisk);
    const mainDelta = built.gate.actual.mainBytes - baseline.gate.actual.mainBytes;
    assert.ok(mainDelta >= 0 && mainDelta < 1024, `main only grows by launcher wiring (${mainDelta} B), not font bytes`);
    const gameSubBuilt = built.gate.actual.subpackages.find((s) => s.root === 'games/audit-smoke');
    const gameSubBase = baseline.gate.actual.subpackages.find((s) => s.root === 'games/audit-smoke');
    assert.equal(gameSubBuilt.bytes - gameSubBase.bytes, fafBytes.byteLength, 'subpackage grows exactly by font.faf1 bytes');

    // Determinism: rebuild produces byte-identical font.faf1 + manifest sha.
    const again = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/b',
      siteDir: 'site',
      fontSource: 'font.ttf',
    });
    assert.equal(again.buildInfo.air1[0].fontAsset.sha256, manifest.sha256);
    assert.deepEqual(fs.readFileSync(path.join(again.outDir, fontRel)), fafBytes);

    // Generated engine launcher binds fontAssetPath to games/<id>/font.faf1.
    const engineStub = path.join(tmp, 'engine.mjs');
    fs.writeFileSync(engineStub, 'export function createWxEntry() { return {}; }\n');
    const withEngine = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/eng',
      siteDir: 'site',
      fontSource: 'font.ttf',
      engineEntry: 'engine.mjs',
    });
    const launcher = fs.readFileSync(path.join(withEngine.outDir, 'game.js'), 'utf8');
    assert.match(launcher, /var FONT_ASSET_PATHS = \{"audit-smoke":"font\.faf1"\};/);
    assert.match(launcher, /fontAssetPath: FONT_ASSET_PATHS\[name\] \|\| null,/);
  });
});

test('Phase F F-4: subpackageFontSource preference, extra conservative charset, template-charset fallback, CLI parse/run and disable switch', async () => {
  await withTempDir('phasef-wx-f4b-', async (tmp) => {
    const siteDir = writeSiteFixture(tmp);
    const ttf = makeCoveringTtf({ extra: [STAR_CP] });
    fs.writeFileSync(path.join(tmp, 'font.ttf'), ttf);

    // Subpackage font source wins over main --font; extra chars union into charset.
    const sub = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/sub',
      siteDir: 'site',
      fontSource: 'font.ttf',
      subpackageFontPath: 'games/audit-smoke/fonts/ui.ttf',
      subpackageFontSource: 'font.ttf',
      fontAssetExtraChars: '★',
    });
    assert.equal(sub.gate.pass, true, JSON.stringify(sub.gate.failures));
    const manifest = sub.buildInfo.air1[0].fontAsset;
    assert.equal(manifest.fontSource, 'font.ttf');
    assert.match(manifest.source, /subpackageFontSource:font\.ttf$/);
    assert.ok(manifest.codePoints.includes(STAR_CP), 'extra conservative charset character is baked');
    const decoded = decodeFontAsset(new Uint8Array(fs.readFileSync(path.join(sub.outDir, 'games/audit-smoke/font.faf1'))));
    assert.ok(decoded.codePoints.includes(STAR_CP));
    assert.equal(sub.buildInfo.subpackageFont.dest, 'games/audit-smoke/fonts/ui.ttf');

    // fontAssetBake:true without siteDir derives the charset from the template HTML.
    const tpl = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/tpl',
      fontSource: 'font.ttf',
      fontAssetBake: true,
    });
    assert.equal(tpl.gate.pass, true, JSON.stringify(tpl.gate.failures));
    const tplManifest = tpl.buildInfo.air1[0].fontAsset;
    assert.match(tplManifest.charsetSource, /^template:\(generated:synthetic\)/);
    assert.ok(tplManifest.codePoints.includes(0x41) && tplManifest.codePoints.includes(0x7e));
    const tplAgain = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/tpl2',
      fontSource: 'font.ttf',
      fontAssetBake: true,
    });
    assert.equal(tplAgain.buildInfo.air1[0].fontAsset.sha256, tplManifest.sha256);

    // Explicit disable keeps legacy byte-copy behavior (no font.faf1).
    const off = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/off',
      siteDir: 'site',
      fontSource: 'font.ttf',
      fontAssetBake: false,
    });
    assert.equal(off.gate.pass, true);
    assert.equal(off.buildInfo.fontAsset, null);
    assert.equal(fs.existsSync(path.join(off.outDir, 'games/audit-smoke/font.faf1')), false);

    // CLI parse + usage + actual run.
    const def = parseBuildWxArgs(['--synthetic']);
    assert.equal(def.fontAssetBake, null);
    assert.equal(def.fontAssetExtraChars, null);
    assert.equal(parseBuildWxArgs(['--synthetic', '--font-asset-bake']).fontAssetBake, true);
    assert.equal(parseBuildWxArgs(['--synthetic', '--no-font-asset-bake']).fontAssetBake, false);
    assert.equal(parseBuildWxArgs(['--synthetic', '--font-asset-extra-chars', '★']).fontAssetExtraChars, '★');
    assert.throws(() => parseBuildWxArgs(['--synthetic', '--font-asset-bake', '--no-font-asset-bake']), /cannot be combined/);
    assert.throws(() => parseBuildWxArgs(['--synthetic', '--no-font-asset-bake', '--font-asset-bake']), /cannot be combined/);
    for (const needle of ['--font-asset-bake', '--no-font-asset-bake', '--font-asset-extra-chars', 'font.faf1', 'games/<id>/font.faf1']) {
      assert.ok(usageText().includes(needle), `usageText documents ${needle}`);
    }
    const cliStreams = { stdout: { write: () => {} }, stderr: { write: () => {} } };
    const exit = runCli([
      '--synthetic',
      '--game', 'audit-smoke',
      '--site', 'site',
      '--font', 'font.ttf',
      '--out', 'out/cli',
    ], { ...cliStreams, cwd: tmp });
    assert.equal(exit, 0);
    assert.ok(fs.existsSync(path.join(tmp, 'out/cli/games/audit-smoke/font.faf1')));
  });
});

test('Phase F F-4: missing glyph coverage, invalid font bytes, option conflicts and explicit fontAssets collision fail closed before any write', () => {
  withTempDir('phasef-wx-f4neg-', (tmp) => {
    const siteDir = writeSiteFixture(tmp);
    assert.ok(fs.existsSync(siteDir));
    const asciiOnlyTtf = buildTestTtf({
      codePoints: PRINTABLE_ASCII,
      advances: PRINTABLE_ASCII.map(() => 600),
    });
    fs.writeFileSync(path.join(tmp, 'ascii.ttf'), asciiOnlyTtf);
    fs.writeFileSync(path.join(tmp, 'font.ttf'), makeCoveringTtf());
    fs.writeFileSync(path.join(tmp, 'bad.ttf'), Uint8Array.from([0, 1, 0, 0, 0x42]));
    const make = (extra) => () => buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/bad', ...extra,
    });

    assert.throws(
      make({ siteDir: 'site', fontSource: 'ascii.ttf' }),
      (e) => e instanceof WxBuildError
        && e.code === 'WX_BUILD_FONT_ASSET_MISSING_GLYPHS'
        && /U\+4E2D/.test(e.message)
        && /site:site/.test(e.message),
    );
    assert.throws(
      make({ siteDir: 'site', fontSource: 'bad.ttf' }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_FONT_ASSET_BAKE_FAILED',
    );
    assert.throws(
      make({ fontAssetBake: true }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_FONT_ASSET' && /host font source/.test(e.message),
    );
    assert.throws(
      make({ siteDir: 'site', fontSource: 'ascii.ttf', fontAssetExtraChars: 42 }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_FONT_ASSET',
    );
    assert.throws(
      make({ siteDir: 'site', fontSource: 'ascii.ttf', fontAssetKernScope: 'bogus' }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_FONT_ASSET_BAKE_FAILED',
    );
    assert.throws(
      make({
        siteDir: 'site',
        fontSource: 'font.ttf',
        fontAssets: [{ bytes: new Uint8Array([1, 2, 3]), fileName: 'font.faf1', subpackage: 'audit-smoke' }],
      }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_FONT_ASSET' && /already declares/.test(e.message),
    );

    // fontAssetBake:true requires a charset source (probe build with no template).
    const probeAir1 = path.join(tmp, 'probe.air1');
    fs.writeFileSync(probeAir1, buildMinimalAir1BytesForTest());
    assert.throws(
      () => buildWxPackage({
        cwd: tmp,
        ir: [probeAir1],
        outDir: 'out/bad',
        fontSource: 'ascii.ttf',
        fontAssetBake: true,
      }),
      (e) => e instanceof WxBuildError && e.code === 'WX_BUILD_INVALID_FONT_ASSET' && /siteDir/.test(e.message),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out/bad')), false, 'failed bakes never create the out dir');
  });
});

test('Phase F F-3: bootGame requires packaged font.faf1 fail-closed (fontAsset/fontAssetFamily; strictFontAsset rejected by the M323 strict allowlist), supports explicit paths, rejects corrupt/missing and removed legacy .ttf options', async () => {
  const ttf = makeCoveringTtf();
  const faf1 = await bakeFixtureFont(ttf);

  // Default injection from games/<id>/font.faf1.
  {
    const { entry, captured } = makeEntryWithFiles(bootFiles({ fontAssetBytes: faf1 }));
    await entry.loadSubpackage('audit-smoke');
    await entry.bootGame('audit-smoke', {});
    assert.equal(captured.length, 1);
    const opts = captured[0];
    assert.deepEqual(new Uint8Array(opts.fontAsset), faf1);
    assert.equal(opts.fontAssetFamily, 'audit-wx-font');
    assert.equal(Object.prototype.hasOwnProperty.call(opts, 'strictFontAsset'), false, 'retired strictFontAsset is not injected');
    assert.equal(Object.prototype.hasOwnProperty.call(opts, 'fontFaces'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(opts, 'fontAssetPath'), false, 'entry-only fontAssetPath must not leak');
  }

  // Caller overrides: fontFamily binds asset family; explicit family wins;
  // retired strictFontAsset is rejected fail-closed by the M323 strict
  // bootGame option allowlist and never forwarded.
  {
    const { entry, captured } = makeEntryWithFiles(bootFiles({ fontAssetBytes: faf1 }));
    await entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      entry.bootGame('audit-smoke', { fontFamily: 'GameSans', strictFontAsset: false }),
      (e) => e.code === 'WX_ENTRY_INVALID_OPTIONS' && /strictFontAsset/.test(e.message),
    );
    assert.equal(captured.length, 0, 'retired strictFontAsset must never call createAirBoot');
    await entry.bootGame('audit-smoke', { fontFamily: 'GameSans' });
    assert.equal(captured[0].fontAssetFamily, 'GameSans');
    assert.equal(Object.prototype.hasOwnProperty.call(captured[0], 'strictFontAsset'), false);
    await entry.bootGame('audit-smoke', { fontFamily: 'GameSans', fontAssetFamily: 'BoundFamily' });
    assert.equal(captured[1].fontAssetFamily, 'BoundFamily');
    assert.equal(Object.prototype.hasOwnProperty.call(captured[1], 'strictFontAsset'), false);
  }

  // Explicit fontAssetPath reads the named subpackage file; missing/invalid fail closed.
  {
    const files = bootFiles({ fontAssetBytes: faf1 });
    files['games/audit-smoke/alt.faf1'] = faf1;
    const { entry, captured } = makeEntryWithFiles(files);
    await entry.loadSubpackage('audit-smoke');
    await entry.bootGame('audit-smoke', { fontAssetPath: 'alt.faf1' });
    assert.deepEqual(new Uint8Array(captured[0].fontAsset), faf1);
    await assert.rejects(
      entry.bootGame('audit-smoke', { fontAssetPath: 'missing.faf1' }),
      (e) => e.code === 'WX_ENTRY_FONT_ASSET_REQUIRED' && /missing\.faf1/.test(e.message),
    );
    await assert.rejects(
      entry.bootGame('audit-smoke', { fontAssetPath: '../x.faf1' }),
      (e) => e.code === 'WX_ENTRY_INVALID_PATH',
    );
  }

  // Missing default font.faf1 fails closed (legacy no-font boot path removed).
  {
    const { entry, captured } = makeEntryWithFiles(bootFiles());
    await entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      entry.bootGame('audit-smoke', {}),
      (e) => e.code === 'WX_ENTRY_FONT_ASSET_REQUIRED' && /font\.faf1/.test(e.message),
    );
    assert.equal(captured.length, 0, 'missing font.faf1 must never call createAirBoot');
  }

  // Corrupt/truncated FAF1 fails closed at the entry (default discovery and explicit path).
  {
    const corrupt = new Uint8Array(faf1);
    corrupt[corrupt.length - 1] ^= 0xff;
    const variants = [
      ['checksum flip', corrupt],
      ['truncated', faf1.slice(0, 40)],
      ['bad magic', Uint8Array.from([0x41, 0x46, 0x41, 0x46, ...faf1.slice(4)])],
    ];
    for (const [label, bytes] of variants) {
      const { entry } = makeEntryWithFiles(bootFiles({ fontAssetBytes: bytes }));
      await entry.loadSubpackage('audit-smoke');
      await assert.rejects(
        entry.bootGame('audit-smoke', {}),
        (e) => e.code === 'WX_ENTRY_FONT_ASSET_INVALID',
        label,
      );
      await assert.rejects(
        entry.bootGame('audit-smoke', { fontAssetPath: 'font.faf1' }),
        (e) => e.code === 'WX_ENTRY_FONT_ASSET_INVALID',
        `${label} explicit path`,
      );
    }
  }

  // Legacy .ttf font source options are rejected fail-closed by the M323
  // strict allowlist (never a metrics source, never forwarded).
  {
    const { entry, captured } = makeEntryWithFiles(bootFiles({ fontAssetBytes: faf1 }));
    await entry.loadSubpackage('audit-smoke');
    for (const bootOptions of [
      { fontPath: 'games/audit-smoke/fonts/ui.ttf' },
      { fontFaces: [{ family: 'X', bytes: new Uint8Array([1, 2, 3]) }] },
      { fontBytes: new Uint8Array([1, 2, 3]) },
    ]) {
      const key = Object.keys(bootOptions)[0];
      await assert.rejects(
        entry.bootGame('audit-smoke', bootOptions),
        (e) => e.code === 'WX_ENTRY_INVALID_OPTIONS' && e.message.includes(`unknown option ${JSON.stringify(key)}`),
        JSON.stringify(Object.keys(bootOptions)),
      );
    }
    assert.equal(captured.length, 0, 'legacy .ttf options must never call createAirBoot');
    // Explicit FontAsset options remain mutually exclusive with each other.
    await assert.rejects(
      entry.bootGame('audit-smoke', { fontAssetPath: 'font.faf1', fontAsset: faf1 }),
      (e) => e.code === 'WX_ENTRY_FONT_ASSET_CONFLICT',
    );
    assert.equal(captured.length, 0);
  }

  // Explicit caller fontAsset bypasses package discovery (even if packaged bytes are corrupt).
  {
    const corrupt = new Uint8Array(faf1);
    corrupt[corrupt.length - 1] ^= 0xff;
    const { entry, captured } = makeEntryWithFiles(bootFiles({ fontAssetBytes: corrupt }));
    await entry.loadSubpackage('audit-smoke');
    await entry.bootGame('audit-smoke', { fontAsset: faf1 });
    assert.deepEqual(new Uint8Array(captured[0].fontAsset), faf1);
  }
});

test('M160/M323 wx-entry isValidFaf1 accepts FAF1 v2 packaged assets and rejects retired v1 / unknown versions fail-closed', async () => {
  // Smallest valid assets, hand-built for both codec versions.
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
  assert.equal(versionOf(v2), 2, 'bare-default asset carries version 2');

  // M323: only FAF1 v2 passes the entry gate and reaches createAirBoot unchanged.
  {
    const { entry, captured } = makeEntryWithFiles(bootFiles({ fontAssetBytes: v2 }));
    await entry.loadSubpackage('audit-smoke');
    await entry.bootGame('audit-smoke', {});
    assert.equal(captured.length, 1, 'v2 packaged FAF1 is accepted at the entry');
    assert.deepEqual(new Uint8Array(captured[0].fontAsset), v2, 'v2 bytes forwarded unchanged');
  }

  // M323 FAF1 v2-only: the retired v1 format fails closed at the entry gate,
  // as do unknown versions and per-version checksum corruption.
  const unknownVersion = new Uint8Array(v2);
  new DataView(unknownVersion.buffer, unknownVersion.byteOffset, unknownVersion.byteLength)
    .setUint32(4, 3, true);
  const v1ChecksumFlip = new Uint8Array(v1);
  v1ChecksumFlip[v1ChecksumFlip.length - 1] ^= 0xff;
  const v2ChecksumFlip = new Uint8Array(v2);
  v2ChecksumFlip[v2ChecksumFlip.length - 1] ^= 0xff;
  for (const [label, bytes] of [
    ['retired v1 format', v1],
    ['unknown version 3', unknownVersion],
    ['v1 payload checksum flip', v1ChecksumFlip],
    ['v2 whole-buffer checksum flip', v2ChecksumFlip],
  ]) {
    const { entry } = makeEntryWithFiles(bootFiles({ fontAssetBytes: bytes }));
    await entry.loadSubpackage('audit-smoke');
    await assert.rejects(
      entry.bootGame('audit-smoke', {}),
      (e) => e.code === 'WX_ENTRY_FONT_ASSET_INVALID',
      label,
    );
  }
});
