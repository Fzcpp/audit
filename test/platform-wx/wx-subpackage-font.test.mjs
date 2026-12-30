// M482: build-wx 分包字体资产支持（--subpackage-font + --subpackage-font-source /
// --subpackage-probe-font minimal；docs/07 §7.1 布局 games/<id>/fonts/<name>.ttf）。
// 纯 Node（L1-static-file-bytes-only / L1-static-host-shim）：
// - 路径守卫只接受受控形态 games/<id>/fonts/<name>.ttf（<id> 必须是已声明分包，
//   <name> 为 [A-Za-z0-9][A-Za-z0-9._-]*.ttf），traversal/绝对前缀/盘符/保留设备名/
//   大小写变体/非 .ttf/未声明分包/生成条目碰撞均在 planWxBuild 写盘前 fail-closed，
//   不创建输出目录、不触碰旧产物；
// - 宿主来源拷入与构建期生成 400 B 最小 TTF 两条路径，copiedAssets 与
//   buildInfo.subpackageFont 记录来源/字节/sha256，重复构建逐字节确定；
// - launcher 只在匹配分包的 loadSubpackage success 回调末调用
//   wx.loadFont("games/<id>/fonts/<name>.ttf")（fail/未加载/无 loadFont 不调用），
//   日志行 "probe subpackage loadFont family=... path=... name=<id>" 与主包
//   "probe loadFont family=..." 形状隔离，主包 --font / --probe-font minimal /
//   --font-out games/** 拒绝语义保持不变；
// - vm 沙箱验证多分包回调时序、主包+分包字体共存、engine bundle 分支与失败路径。
// 边界：vm 假宿主只证明启动器接线/时序与日志格式；微信 wx.loadFont 对分包代码包
// 路径的支持形态（L3 模拟器 / L4 真机）未证实，不在本测试断言范围内。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

import { parse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { scanSourceText } from '../../tools/wx-ir-audit/check-wx-sources.mjs';
import { buildMinimalTtf } from '../../tools/wx-build/minimal-font.mjs';
import { ENGINE_BUNDLE_GLOBAL_KEY } from '../../tools/wx-build/engine-bundle.mjs';
import { WX_ENTRY_AUDIT_CORE_WASM_PATHS } from '../../src/platform/wx/wx-entry.mjs';
import {
  WX_BUILD_MARKER_FILE,
  WxBuildError,
  buildWxPackage,
  launcherGameJs,
  parseBuildWxArgs,
  runCli,
  usageText,
  validateSubpackageFontPath,
  validateSubpackageProbeFontOption,
} from '../../tools/wx-build/build-wx.mjs';
import { buildMinimalAir1BytesForTest } from './helpers.mjs';

const VALID_SUB_DEST = 'games/audit-smoke/fonts/ui.ttf';
const HOST_FONT_BYTES = Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x42]);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isCode = (code) => (e) => e instanceof WxBuildError && e.code === code;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeTemplates(root, ids) {
  const dir = path.join(root, 'templates');
  fs.mkdirSync(dir, { recursive: true });
  const air1 = buildMinimalAir1BytesForTest();
  for (const id of ids) fs.writeFileSync(path.join(dir, `${id}.air1`), air1);
  return dir;
}

function readAir1Map(outDir, ids) {
  const map = {};
  for (const id of ids) {
    map[`games/${id}/package.bin`] = fs.readFileSync(path.join(outDir, 'games', id, 'package.bin'));
  }
  return map;
}

function assertLauncherEs5AndScanned(src, label) {
  assert.doesNotThrow(() => parse(src, { ecmaVersion: 2018, sourceType: 'script' }), `${label}: must parse as ES2018`);
  assert.doesNotThrow(() => parse(src, { ecmaVersion: 5, sourceType: 'script' }), `${label}: launcher must stay ES5-compatible`);
  assert.deepEqual(scanSourceText(src, label), [], `${label}: must satisfy wx source scan`);
}

function makeLauncherSandbox(src, opts = {}) {
  const logs = [];
  const fontCalls = [];
  const subpackageRequests = [];
  const requireCalls = [];
  const air1Files = opts.air1Files || {};
  const loadFontImpl = opts.loadFontImpl || (() => 'sub-family');
  const wx = {
    loadSubpackage(request) {
      subpackageRequests.push(request);
      if (opts.autoSuccess && request && typeof request.success === 'function') request.success({});
      if (opts.autoFail && request && typeof request.fail === 'function') request.fail(new Error('forced fail'));
      return undefined;
    },
    getFileSystemManager() {
      return {
        readFileSync(p) {
          if (Object.prototype.hasOwnProperty.call(air1Files, p)) return new Uint8Array(air1Files[p]);
          throw new Error(`no such file ${p}`);
        },
      };
    },
    createCanvas() {
      return { getContext: () => ({ measureText: (t) => ({ width: String(t).length * 8 }) }) };
    },
  };
  if (opts.hasLoadFont !== false) {
    wx.loadFont = (fontPath) => {
      fontCalls.push(fontPath);
      return loadFontImpl(fontPath);
    };
  }
  if (opts.omitLoadSubpackage) delete wx.loadSubpackage;
  const sandbox = {
    console: {
      log: (...args) => logs.push(args.map(String).join(' ')),
      error: (...args) => logs.push(`ERR ${args.map(String).join(' ')}`),
    },
    module: { exports: {} },
    exports: {},
    wx,
    ...(opts.globals && typeof opts.globals === 'object' ? opts.globals : {}),
  };
  if (opts.require) {
    sandbox.require = (id) => {
      requireCalls.push(id);
      return opts.require(id);
    };
  }
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'game.js' });
  return {
    logs,
    fontCalls,
    subpackageRequests,
    requireCalls,
    trigger(name, callback, arg) {
      const request = subpackageRequests.find((r) => r && r.name === name);
      assert.ok(request, `loadSubpackage request for ${name} not found`);
      assert.equal(typeof request[callback], 'function', `request ${name} has no ${callback} callback`);
      request[callback](arg);
    },
  };
}

test('M482 validators: subpackage font path accepts only declared games/<id>/fonts/<name>.ttf shapes', () => {
  assert.equal(validateSubpackageFontPath(undefined, ['audit-smoke']), null, 'default off');
  assert.equal(validateSubpackageFontPath(null, ['audit-smoke']), null, 'default off');
  assert.equal(validateSubpackageFontPath(VALID_SUB_DEST, ['audit-smoke']), VALID_SUB_DEST);
  assert.equal(validateSubpackageFontPath('./games/audit-smoke/fonts/ui.ttf', ['audit-smoke']), VALID_SUB_DEST, 'one leading ./ is normalized like --font-out');
  assert.equal(validateSubpackageFontPath('games\\audit-smoke\\fonts\\ui.ttf', ['audit-smoke']), VALID_SUB_DEST, 'backslashes normalize to /');
  assert.equal(validateSubpackageFontPath('games/audit-smoke/fonts/noto-sc_1.2.ttf', ['audit-smoke']), 'games/audit-smoke/fonts/noto-sc_1.2.ttf');
  assert.equal(validateSubpackageFontPath('games/game-b/fonts/ui.ttf', ['game-a', 'game-b']), 'games/game-b/fonts/ui.ttf');

  const pathCases = [
    '', 42, {}, ['games/audit-smoke/fonts/ui.ttf'],
    // wrong shape / extension
    'fonts/ui.ttf',
    'games/audit-smoke/ui.ttf',
    'games/audit-smoke/fonts/sub/ui.ttf',
    'games/audit-smoke/fonts',
    'games/audit-smoke/fonts/',
    'games/audit-smoke/fonts/ui.otf',
    'games/audit-smoke/fonts/ui.woff',
    'games/audit-smoke/fonts/ui.ttf.txt',
    'games/audit-smoke/fonts/ui.TTF',
    'games/audit-smoke/fonts/.hidden.ttf',
    'games/audit-smoke/fonts/-ui.ttf',
    'games/audit-smoke/fonts/ui ttf.ttf',
    'games/audit-smoke/fonts/ui.ttf:evil',
    // generated-entry collisions / reserved entries
    'game.js',
    'game.json',
    'project.config.json',
    WX_BUILD_MARKER_FILE,
    'games/audit-smoke/package.bin',
    'games/audit-smoke/game.js',
    'games/audit-smoke/fonts/package.bin',
    'games/audit-smoke/fonts/game.js',
    'games/audit-smoke/package.bin.ttf',
    'shared/audit-engine.js',
    'shared/ui.ttf',
    // unknown / case-variant subpackage ids
    'games/other/fonts/ui.ttf',
    'games/Audit-Smoke/fonts/ui.ttf',
    'games/AUDIT-SMOKE/fonts/ui.ttf',
    'GAMES/audit-smoke/fonts/ui.ttf',
    'games/audit-smoke/FONTS/ui.ttf',
    // traversal / absolute / drive / scheme
    '../secret.ttf',
    'games/../secret.ttf',
    'games/audit-smoke/fonts/../fonts/ui.ttf',
    'games/audit-smoke/fonts/../../wu.ttf',
    'games/audit-smoke/fonts/.. /ui.ttf',
    'games/audit-smoke/fonts/./ui.ttf',
    'games//audit-smoke/fonts/ui.ttf',
    'games/audit-smoke/fonts/ui.ttf/',
    '/games/audit-smoke/fonts/ui.ttf',
    '//games/audit-smoke/fonts/ui.ttf',
    'C:/games/audit-smoke/fonts/ui.ttf',
    'https://games/audit-smoke/fonts/ui.ttf',
    // trailing space / dot segments, control & illegal chars
    'games/audit-smoke/fonts/ui.ttf ',
    'games/audit-smoke/fonts/ui.ttf.',
    'games /audit-smoke/fonts/ui.ttf',
    'games/audit-smoke /fonts/ui.ttf',
    'games/audit-smoke/fonts/ui.ttf\0x',
    'games/audit-smoke/fonts/a\nb.ttf',
    'games/audit-smoke/fonts/a\tb.ttf',
    'games/audit-smoke/fonts/a<b.ttf',
    'games/audit-smoke/fonts/a|b.ttf',
    'games/audit-smoke/fonts/a?b.ttf',
    // Windows reserved device name segments (case-insensitive)
    'games/audit-smoke/fonts/con.ttf',
    'games/audit-smoke/fonts/CON.ttf',
    'games/audit-smoke/fonts/nul.ttf',
    'games/audit-smoke/fonts/nul',
    'games/audit-smoke/fonts/aux.ttf',
    'games/audit-smoke/fonts/prn.ttf',
    'games/audit-smoke/fonts/COM1.ttf',
    'games/audit-smoke/fonts/lpt9.ttf',
  ];
  for (const bad of pathCases) {
    assert.throws(
      () => validateSubpackageFontPath(bad, ['audit-smoke']),
      isCode('WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'),
      `expected WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH for ${JSON.stringify(bad)}`,
    );
  }
  // No declared subpackages -> every id is undeclared (fail-closed).
  assert.throws(
    () => validateSubpackageFontPath(VALID_SUB_DEST, []),
    isCode('WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'),
  );

  assert.equal(validateSubpackageProbeFontOption(undefined), null, 'default off');
  assert.equal(validateSubpackageProbeFontOption(null), null, 'default off');
  assert.equal(validateSubpackageProbeFontOption('minimal'), 'minimal');
  for (const bad of ['huge', '', 42, {}, ['minimal']]) {
    assert.throws(
      () => validateSubpackageProbeFontOption(bad),
      isCode('WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT'),
      `expected WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT for ${JSON.stringify(bad)}`,
    );
  }
});

test('M482 CLI parse: subpackage font flags default off, accept = forms, reject duplicates/conflicts before build', () => {
  const def = parseBuildWxArgs(['--synthetic']);
  assert.equal(def.subpackageFontPath, null, 'default off');
  assert.equal(def.subpackageFontSource, null, 'default off');
  assert.equal(def.subpackageProbeFont, null, 'default off');

  const hostParsed = parseBuildWxArgs([
    '--synthetic',
    '--subpackage-font', VALID_SUB_DEST,
    '--subpackage-font-source', 'host.ttf',
  ]);
  assert.equal(hostParsed.subpackageFontPath, VALID_SUB_DEST);
  assert.equal(hostParsed.subpackageFontSource, 'host.ttf');
  assert.equal(hostParsed.subpackageProbeFont, null);

  const genParsed = parseBuildWxArgs([
    '--synthetic',
    `--subpackage-font=${VALID_SUB_DEST}`,
    '--subpackage-probe-font=minimal',
  ]);
  assert.equal(genParsed.subpackageFontPath, VALID_SUB_DEST);
  assert.equal(genParsed.subpackageFontSource, null);
  assert.equal(genParsed.subpackageProbeFont, 'minimal');

  for (const [argv, re] of [
    [['--synthetic', '--subpackage-font', VALID_SUB_DEST, '--subpackage-font', VALID_SUB_DEST], /only once/],
    [['--synthetic', '--subpackage-font-source', 'a.ttf', '--subpackage-font-source', 'b.ttf'], /only once/],
    [['--synthetic', '--subpackage-probe-font', 'minimal', '--subpackage-probe-font', 'minimal'], /only once/],
    [['--synthetic', '--subpackage-font', VALID_SUB_DEST], /requires --subpackage-font-source/],
    [['--synthetic', '--subpackage-font-source', 'a.ttf'], /requires --subpackage-font/],
    [['--synthetic', '--subpackage-probe-font', 'minimal'], /requires --subpackage-font/],
    [['--synthetic', '--subpackage-font', VALID_SUB_DEST, '--subpackage-font-source', 'a.ttf', '--subpackage-probe-font', 'minimal'], /cannot be combined with --subpackage-font-source/],
    [['--synthetic', '--subpackage-font-source', 'a.ttf', '--subpackage-probe-font', 'minimal', '--subpackage-font', VALID_SUB_DEST], /cannot be combined with --subpackage-font-source/],
    [['--synthetic', '--subpackage-font'], /requires a value/],
    [['--synthetic', '--subpackage-font='], /requires a value/],
  ]) {
    assert.throws(() => parseBuildWxArgs(argv), re, `expected parse error for ${JSON.stringify(argv)}`);
  }

  const usage = usageText();
  for (const needle of ['--subpackage-font', '--subpackage-font-source', '--subpackage-probe-font minimal', 'games/<id>/fonts/<name>.ttf', 'subpackage loadFont family=<family> path=<package-path> name=<id>']) {
    assert.ok(usage.includes(needle), `usageText must document "${needle}"`);
  }
});

test('M482 positive host source: copies font into games/<id>/fonts/<name>.ttf, records source/bytes/sha, keeps main package bytes free of it', () => {
  withTempDir('audit-wx-subpkg-font-host-', (tmp) => {
    const host = path.join(tmp, 'host.ttf');
    fs.writeFileSync(host, HOST_FONT_BYTES);

    const baseline = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/base', probeOnly: true });
    assert.equal(baseline.gate.pass, true);
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/host-sub',
      probeOnly: true,
      subpackageFontPath: VALID_SUB_DEST,
      subpackageFontSource: host,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const outDir = path.join(tmp, 'out', 'host-sub');
    const written = fs.readFileSync(path.join(outDir, 'games', 'audit-smoke', 'fonts', 'ui.ttf'));
    assert.deepEqual(written, Buffer.from(HOST_FONT_BYTES), 'packaged font bytes must equal the host source');
    assert.ok(built.buildInfo.files.includes(VALID_SUB_DEST), 'buildInfo.files must list the subpackage font');
    assert.deepEqual(built.buildInfo.assets, [{
      kind: 'font',
      source: 'host.ttf',
      dest: VALID_SUB_DEST,
      bytes: HOST_FONT_BYTES.byteLength,
    }]);
    assert.deepEqual(built.buildInfo.subpackageFont, {
      gameId: 'audit-smoke',
      dest: VALID_SUB_DEST,
      source: 'host.ttf',
      bytes: HOST_FONT_BYTES.byteLength,
      sha256: sha256(HOST_FONT_BYTES),
    });
    assert.equal(built.buildInfo.probeFont, undefined, 'main probeFont record stays absent');
    assert.equal(built.buildInfo.fontPath, undefined, 'main FONT_PATH record stays absent');

    // The font is attributed to the subpackage, never to main.
    assert.ok(
      built.gate.actual.mainBytes - baseline.gate.actual.mainBytes < 4096,
      `main must not absorb the 5 B font; delta=${built.gate.actual.mainBytes - baseline.gate.actual.mainBytes}`,
    );
    assert.ok(
      built.gate.actual.mainBytes > baseline.gate.actual.mainBytes,
      'launcher grew slightly for the subpackage font wiring',
    );
    assert.equal(built.gate.actual.subpackages[0].bytes - baseline.gate.actual.subpackages[0].bytes, HOST_FONT_BYTES.byteLength,
      'subpackage byte count grows exactly by the font bytes');
    assert.equal(built.gate.actual.totalBytes - baseline.gate.actual.totalBytes - (built.gate.actual.mainBytes - baseline.gate.actual.mainBytes), HOST_FONT_BYTES.byteLength);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'game.json'), 'utf8'));
    assert.deepEqual(manifest.subpackages, [{ name: 'audit-smoke', root: 'games/audit-smoke' }], 'game.json manifest unchanged');

    const launcher = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(launcher.includes(`  var SUBPACKAGE_FONTS = {"audit-smoke":"${VALID_SUB_DEST}"};`));
    assert.ok(launcher.includes('var FONT_PATH = null;'), 'main FONT_PATH stays null');
    assert.ok(launcher.includes('function probeSubpackageFont(name) {'));
    const successBlock = launcher.slice(launcher.indexOf('success: function () {'), launcher.indexOf('fail: function (error) {'));
    assert.ok(successBlock.includes('runProbe(name);'));
    assert.ok(successBlock.includes('probeSubpackageFont(name);'));
    assert.ok(successBlock.indexOf('runProbe(name);') < successBlock.indexOf('probeSubpackageFont(name);'),
      'subpackage font probe runs after the legacy runProbe sequence inside success');
    const failBlock = launcher.slice(launcher.indexOf('fail: function (error) {'));
    assert.ok(!failBlock.slice(0, failBlock.indexOf('});')).includes('probeSubpackageFont'),
      'fail callback must never call probeSubpackageFont');
    assertLauncherEs5AndScanned(launcher, 'M482 host-source launcher');
  });
});

test('M482 positive generated minimal font: deterministic 400 B TTF written into subpackage path; coexists with main --font/--probe-font', () => {
  withTempDir('audit-wx-subpkg-font-gen-', (tmp) => {
    const expected = buildMinimalTtf();
    assert.equal(expected.byteLength, 400);
    const dest = 'games/audit-smoke/fonts/noto-sc.ttf';
    const a = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/gen-a',
      probeOnly: true,
      subpackageFontPath: dest, subpackageProbeFont: 'minimal',
    });
    const b = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/gen-b',
      probeOnly: true,
      subpackageFontPath: dest, subpackageProbeFont: 'minimal',
    });
    assert.equal(a.gate.pass, true, `gate must pass: ${JSON.stringify(a.gate.failures)}`);
    assert.equal(b.gate.pass, true);
    const bytesA = fs.readFileSync(path.join(tmp, 'out', 'gen-a', dest));
    const bytesB = fs.readFileSync(path.join(tmp, 'out', 'gen-b', dest));
    assert.deepEqual(bytesA, Buffer.from(expected), 'generated subpackage TTF must equal the M478 minimal TTF bytes');
    assert.deepEqual(bytesA, bytesB, 'two builds must be byte-identical');
    assert.equal(bytesA.byteLength, 400);
    assert.deepEqual(a.buildInfo.assets, [{
      kind: 'font',
      source: '(generated:minimal)',
      dest,
      bytes: 400,
    }]);
    assert.deepEqual(a.buildInfo.subpackageFont, {
      gameId: 'audit-smoke',
      dest,
      source: '(generated:minimal)',
      bytes: 400,
      sha256: sha256(expected),
      variant: 'minimal',
    });
    assert.deepEqual(a.buildInfo.subpackageFont, b.buildInfo.subpackageFont, 'generated buildInfo must be deterministic');
    assert.equal(fs.readFileSync(path.join(tmp, 'out', 'gen-a', 'game.js'), 'utf8'), fs.readFileSync(path.join(tmp, 'out', 'gen-b', 'game.js'), 'utf8'), 'launcher must be deterministic');

    // 主包 --probe-font minimal 与分包生成字体共存：两条资产互不覆盖、launcher 同时接线。
    const both = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/both',
      probeOnly: true,
      probeFont: 'minimal', subpackageFontPath: dest, subpackageProbeFont: 'minimal',
    });
    assert.equal(both.gate.pass, true, `gate must pass: ${JSON.stringify(both.gate.failures)}`);
    assert.deepEqual(both.buildInfo.assets.map((asset) => [asset.kind, asset.source, asset.dest, asset.bytes]), [
      ['font', '(generated:minimal)', 'fonts/minimal.ttf', 400],
      ['font', '(generated:minimal)', dest, 400],
    ]);
    assert.equal(both.buildInfo.probeFont.dest, 'fonts/minimal.ttf');
    assert.equal(both.buildInfo.subpackageFont.dest, dest);
    const bothLauncher = fs.readFileSync(path.join(tmp, 'out', 'both', 'game.js'), 'utf8');
    assert.ok(bothLauncher.includes('  var FONT_PATH = "fonts/minimal.ttf";'));
    assert.ok(bothLauncher.includes(`  var SUBPACKAGE_FONTS = {"audit-smoke":"${dest}"};`));
    assert.ok(bothLauncher.includes("probeLog('probe loadFont family='"), 'main probe line format stays intact');
    assert.ok(bothLauncher.includes("probeLog('probe subpackage loadFont family='"), 'subpackage probe line format stays distinct');

    // 主包 --font 宿主字体与分包宿主字体共存：各自 source/dest/bytes 分记。
    const mainHost = path.join(tmp, 'main.ttf');
    fs.writeFileSync(mainHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x11]));
    const subHost = path.join(tmp, 'sub.ttf');
    fs.writeFileSync(subHost, HOST_FONT_BYTES);
    const combo = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: 'out/combo',
      probeOnly: true,
      fontSource: mainHost, fontPath: 'fonts/main.ttf',
      subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: subHost,
    });
    assert.equal(combo.gate.pass, true, `gate must pass: ${JSON.stringify(combo.gate.failures)}`);
    assert.deepEqual(combo.buildInfo.assets.map((asset) => [asset.source, asset.dest, asset.bytes]), [
      ['main.ttf', 'fonts/main.ttf', 5],
      ['sub.ttf', VALID_SUB_DEST, 5],
    ]);
    assert.equal(combo.buildInfo.probeFont, undefined);
    assert.deepEqual(combo.buildInfo.subpackageFont.source, 'sub.ttf');
    const comboLauncher = fs.readFileSync(path.join(tmp, 'out', 'combo', 'game.js'), 'utf8');
    assert.ok(comboLauncher.includes('  var FONT_PATH = "fonts/main.ttf";'));
    assert.ok(comboLauncher.includes(`  var SUBPACKAGE_FONTS = {"audit-smoke":"${VALID_SUB_DEST}"};`));
    assertLauncherEs5AndScanned(comboLauncher, 'M482 combined launcher');
  });
});

test('M482 negative matrix: invalid paths/sources/conflicts fail closed in plan before any write; main games/** rejection unchanged', () => {
  withTempDir('audit-wx-subpkg-font-neg-', (tmp) => {
    const host = path.join(tmp, 'host.ttf');
    fs.writeFileSync(host, HOST_FONT_BYTES);
    const sourceDir = path.join(tmp, 'dir.ttf');
    fs.mkdirSync(sourceDir, { recursive: true });
    writeTemplates(tmp, ['game-a', 'game-b']);

    const outRel = 'out/keep';
    const outAbs = path.join(tmp, outRel);
    const baseline = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(baseline.gate.pass, true);
    const snap = new Map();
    for (const rel of ['game.js', 'game.json', 'project.config.json', WX_BUILD_MARKER_FILE, 'games/audit-smoke/package.bin', 'games/audit-smoke/game.js']) {
      snap.set(rel, fs.readFileSync(path.join(outAbs, rel)));
    }
    const assertUnchanged = (label) => {
      for (const [rel, bytes] of snap.entries()) {
        assert.deepEqual(fs.readFileSync(path.join(outAbs, rel)), bytes, `${rel} changed after rejected ${label}`);
      }
      assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke', 'fonts')), false, `subpackage font leaked into previous build after ${label}`);
    };

    const cases = [
      // path guard (not a declared / valid shape) -> WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH
      [{ subpackageFontPath: '../secret.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: '/games/audit-smoke/fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/sub/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/ui.otf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/UI.TTF', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/ui.ttf ', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/ui.ttf.', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/con.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/nul.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/a b.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/other/fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/Audit-Smoke/fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'GAMES/audit-smoke/fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/FONTS/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/../fonts/ui.ttf', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/package.bin', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/game.js', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'games/audit-smoke/fonts/package.bin', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'game.js', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: WX_BUILD_MARKER_FILE, subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 'shared/audit-engine.js', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: '', subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      [{ subpackageFontPath: 42, subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'],
      // source / option combination errors
      [{ subpackageFontPath: VALID_SUB_DEST }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE'],
      [{ subpackageFontSource: host }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE'],
      [{ subpackageProbeFont: 'minimal' }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: '' }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: '   ' }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: host, subpackageProbeFont: 'minimal' }, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_CONFLICT'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageProbeFont: 'huge' }, 'WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageProbeFont: '' }, 'WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT'],
      // missing / non-file host source
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: path.join(tmp, 'missing.ttf') }, 'WX_BUILD_ASSET_NOT_FOUND'],
      [{ subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: sourceDir }, 'WX_BUILD_ASSET_NOT_FOUND'],
      // existing main-package --font-out games/** rejection stays intact
      [{ fontSource: host, fontPath: VALID_SUB_DEST }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontSource: host, fontPath: 'GAMES/audit-smoke/fonts/ui.ttf' }, 'WX_BUILD_INVALID_FONT_PATH'],
      [{ fontPath: VALID_SUB_DEST }, 'WX_BUILD_INVALID_FONT_PATH'],
    ];
    let freshIndex = 0;
    for (const [extra, code] of cases) {
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, ...extra }),
        isCode(code),
        `expected ${code} for ${JSON.stringify(extra)}`,
      );
      const label = `${code}:${JSON.stringify(extra)}`;
      assertUnchanged(label);
      assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke', 'fonts')), false, `rejected ${label} must not create fonts dir`);

      // Fresh outDir: invalid options must not create the output directory at all.
      freshIndex += 1;
      const freshRel = `out/fresh-${freshIndex}`;
      assert.throws(
        () => buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: freshRel, ...extra }),
        isCode(code),
        `fresh: expected ${code} for ${JSON.stringify(extra)}`,
      );
      assert.equal(fs.existsSync(path.join(tmp, freshRel)), false, `fresh outDir must not be created after rejected ${label}`);
    }

    // Multi-subpackage build: the declared <id> must belong to the templates actually built.
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, templatesDir: 'templates', outDir: 'out/multi-bad',
        subpackageFontPath: 'games/audit-smoke/fonts/ui.ttf', subpackageFontSource: host,
      }),
      isCode('WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'),
    );
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'multi-bad')), false);

    // A host source placed inside the output directory is rejected by the
    // existing out-dir guard (subpackage font sources are wired into
    // assertSafeOutDir inputPaths like --font/--wasm sources).
    const preseed = path.join(outAbs, 'preseed.ttf');
    fs.writeFileSync(preseed, HOST_FONT_BYTES);
    assert.throws(
      () => buildWxPackage({
        cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel,
        subpackageFontPath: VALID_SUB_DEST, subpackageFontSource: preseed,
      }),
      isCode('WX_BUILD_INVALID_OUT_DIR'),
    );
    assertUnchanged('source-inside-outdir');
  });
});

test('M482 CLI: valid host/generated builds exit 0 and write font; invalid options/sources exit 2/1 without creating out dir', () => {
  withTempDir('audit-wx-subpkg-font-cli-', (tmp) => {
    const host = path.join(tmp, 'host.ttf');
    fs.writeFileSync(host, HOST_FONT_BYTES);
    const run = (argv) => {
      const chunks = [];
      const code = runCli(argv, {
        cwd: tmp,
        stdout: { write: (s) => chunks.push(String(s)) },
        stderr: { write: (s) => chunks.push(String(s)) },
      });
      return { code, output: chunks.join('') };
    };

    const okHost = run([
      '--synthetic', '--game', 'audit-smoke', '--probe-only', '--out', 'out/cli-host',
      '--subpackage-font', VALID_SUB_DEST, '--subpackage-font-source', host,
    ]);
    assert.equal(okHost.code, 0, okHost.output);
    assert.match(okHost.output, /\[wx-build\] package gate: PASS \(exitCode=0\)/);
    assert.deepEqual(fs.readFileSync(path.join(tmp, 'out', 'cli-host', 'games', 'audit-smoke', 'fonts', 'ui.ttf')), Buffer.from(HOST_FONT_BYTES));

    const okGen = run([
      '--synthetic', '--game', 'audit-smoke', '--probe-only', '--out', 'out/cli-gen',
      '--subpackage-font', VALID_SUB_DEST, '--subpackage-probe-font', 'minimal',
    ]);
    assert.equal(okGen.code, 0, okGen.output);
    assert.deepEqual(
      fs.readFileSync(path.join(tmp, 'out', 'cli-gen', 'games', 'audit-smoke', 'fonts', 'ui.ttf')),
      Buffer.from(buildMinimalTtf()),
    );

    // Plan-level path/source errors are usage errors (exit 2) and create no out dir.
    for (const [argv, codePart, label] of [
      [['--synthetic', '--subpackage-font', 'games/other/fonts/ui.ttf', '--subpackage-font-source', host], 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH', 'unknown-subpackage'],
      [['--synthetic', '--subpackage-font', 'games/audit-smoke/fonts/../ui.ttf', '--subpackage-font-source', host], 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH', 'traversal'],
      [['--synthetic', '--subpackage-font', 'games/audit-smoke/fonts/UI.TTF', '--subpackage-font-source', host], 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH', 'bad-ext'],
      [['--synthetic', '--subpackage-font', 'games/audit-smoke/fonts/con.ttf', '--subpackage-font-source', host], 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH', 'reserved'],
      [['--synthetic', '--subpackage-font', VALID_SUB_DEST, '--subpackage-probe-font', 'huge'], 'WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT', 'bad-variant'],
    ]) {
      const outRel = `out/cli-bad-${label}`;
      const res = run([...argv, '--out', outRel]);
      assert.equal(res.code, 2, `${label}: ${res.output}`);
      assert.ok(res.output.includes(codePart), `${label}: output must mention ${codePart}: ${res.output}`);
      assert.equal(fs.existsSync(path.join(tmp, outRel)), false, `${label}: out dir must not be created`);
    }

    // CLI parse-level conflicts are exit 2 with a CLI error and no out dir.
    for (const [argv, re, label] of [
      [['--synthetic', '--subpackage-font', VALID_SUB_DEST], /requires --subpackage-font-source/, 'missing-source'],
      [['--synthetic', '--subpackage-font-source', host], /requires --subpackage-font/, 'source-no-dest'],
      [['--synthetic', '--subpackage-probe-font', 'minimal'], /requires --subpackage-font/, 'probe-no-dest'],
      [['--synthetic', '--subpackage-font', VALID_SUB_DEST, '--subpackage-font-source', host, '--subpackage-probe-font', 'minimal'], /cannot be combined with --subpackage-font-source/, 'both-sources'],
    ]) {
      const outRel = `out/cli-parse-${label}`;
      const res = run([...argv, '--out', outRel]);
      assert.equal(res.code, 2, `${label}: ${res.output}`);
      assert.match(res.output, re);
      assert.equal(fs.existsSync(path.join(tmp, outRel)), false, `${label}: out dir must not be created`);
    }

    // Missing host asset uses the existing WX_BUILD_ASSET_NOT_FOUND semantics (exit 1, no out dir).
    const missing = run([
      '--synthetic', '--out', 'out/cli-missing',
      '--subpackage-font', VALID_SUB_DEST, '--subpackage-font-source', path.join(tmp, 'nope.ttf'),
    ]);
    assert.equal(missing.code, 1, missing.output);
    assert.ok(missing.output.includes('WX_BUILD_ASSET_NOT_FOUND'), missing.output);
    assert.equal(fs.existsSync(path.join(tmp, 'out', 'cli-missing')), false);
  });
});

test('M482 launcher timing: wx.loadFont(subpackage path) runs only after the matching loadSubpackage success; fail/other subpackage never call it', () => {
  withTempDir('audit-wx-subpkg-font-timing-', (tmp) => {
    writeTemplates(tmp, ['game-a', 'game-b']);
    const host = path.join(tmp, 'host.ttf');
    fs.writeFileSync(host, HOST_FONT_BYTES);
    const fontDest = 'games/game-b/fonts/ui.ttf';
    const built = buildWxPackage({
      cwd: tmp,
      templatesDir: 'templates',
      outDir: 'out/timing',
      probeOnly: true,
      subpackageFontPath: fontDest,
      subpackageFontSource: host,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const outDir = path.join(tmp, 'out', 'timing');
    assert.deepEqual(built.buildInfo.subpackages, [
      { name: 'game-a', root: 'games/game-a' },
      { name: 'game-b', root: 'games/game-b' },
    ]);
    assert.ok(fs.existsSync(path.join(outDir, 'games', 'game-b', 'fonts', 'ui.ttf')));
    assert.equal(fs.existsSync(path.join(outDir, 'games', 'game-a', 'fonts')), false);
    assert.deepEqual(built.buildInfo.assets.map((asset) => [asset.source, asset.dest, asset.bytes]), [['host.ttf', fontDest, 5]]);
    assert.equal(built.buildInfo.subpackageFont.gameId, 'game-b');

    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(src.includes('  var SUBPACKAGE_FONTS = {"game-b":"games/game-b/fonts/ui.ttf"};'));
    const sandbox = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['game-a', 'game-b']),
      loadFontImpl: (p) => (p === fontDest ? 'sub-b-family' : 'unexpected-family'),
    });
    assert.deepEqual(sandbox.subpackageRequests.map((r) => r.name), ['game-a', 'game-b']);
    assert.deepEqual(sandbox.fontCalls, [], 'no wx.loadFont before any loadSubpackage success callback');
    assert.equal(sandbox.logs.some((l) => l.includes('probe subpackage loadFont')), false);

    // Success for the subpackage WITHOUT a font: legacy probe sequence, no loadFont.
    sandbox.trigger('game-a', 'success', {});
    assert.deepEqual(sandbox.fontCalls, [], 'unmatched subpackage success must not load game-b font');
    const joinedA = sandbox.logs.join('\n');
    assert.ok(joinedA.includes('[audit-wx-build] subpackage loaded: game-a'));
    assert.match(joinedA, /\[audit-wx-build\] air1 sections=\d+ bytes=\d+ pool=ok poolCount=\d+ name=game-a/);
    assert.ok(joinedA.includes('probe loadFont skipped: no font asset in package'));
    assert.equal(joinedA.includes('probe subpackage loadFont'), false);
    assert.equal(sandbox.logs.some((l) => l.includes('game-b')), false, 'game-a success must not emit game-b lines');

    // Fail callback for the subpackage WITH a font: never calls wx.loadFont.
    const logsBeforeFail = sandbox.logs.length;
    sandbox.trigger('game-b', 'fail', new Error('network boom'));
    assert.deepEqual(sandbox.fontCalls, [], 'loadSubpackage fail must not call wx.loadFont for the subpackage font');
    const failLogs = sandbox.logs.slice(logsBeforeFail).join('\n');
    assert.ok(failLogs.includes('subpackage load failed: game-b'), `fail log missing: ${failLogs}`);
    assert.ok(failLogs.includes('network boom'));
    assert.equal(failLogs.includes('subpackage loaded: game-b'), false);
    assert.equal(failLogs.includes('probe subpackage loadFont'), false);

    // Success callback for game-b: font is loaded exactly once with the package path.
    const logsBeforeSuccess = sandbox.logs.length;
    sandbox.trigger('game-b', 'success', {});
    assert.deepEqual(sandbox.fontCalls, [fontDest], 'matching success must call wx.loadFont once with the subpackage package path');
    const successLogs = sandbox.logs.slice(logsBeforeSuccess);
    const joinedSuccess = successLogs.join('\n');
    assert.ok(joinedSuccess.includes('[audit-wx-build] subpackage loaded: game-b'));
    assert.match(joinedSuccess, /\[audit-wx-build\] air1 sections=\d+ bytes=\d+ pool=ok poolCount=\d+ name=game-b/);
    const subLine = successLogs.find((l) => l.includes('probe subpackage loadFont'));
    assert.equal(subLine, '[audit-wx-build] probe subpackage loadFont family=sub-b-family path=games/game-b/fonts/ui.ttf name=game-b');
    const idxLoaded = successLogs.findIndex((l) => l.includes('subpackage loaded: game-b'));
    const idxMainProbe = successLogs.findIndex((l) => l.includes('probe loadFont skipped: no font asset in package'));
    const idxMainCanvas = successLogs.findIndex((l) => l.includes('probe canvas2d ok'));
    const idxSubFont = successLogs.findIndex((l) => l.includes('probe subpackage loadFont family='));
    assert.ok(idxLoaded >= 0 && idxMainProbe > idxLoaded, 'legacy main probe must still run after subpackage loaded');
    assert.ok(idxMainCanvas > idxMainProbe);
    assert.ok(idxSubFont > idxMainCanvas, 'subpackage font probe runs after the legacy runProbe sequence, still inside success');
    // Main probe regex/negative-signal shape must not match the subpackage line.
    assert.equal(/probe loadFont family=(.*)$/i.test(subLine), false, 'subpackage line must not satisfy the main probe loadFont regex');
    assert.equal(/probe loadFont (?:skipped|invalid|unavailable|error)\b/i.test(subLine), false);

    // Host without wx.loadFont: success logs unavailable, never throws, no call.
    const noLoadFont = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['game-a', 'game-b']),
      hasLoadFont: false,
    });
    assert.doesNotThrow(() => noLoadFont.trigger('game-b', 'success', {}));
    assert.ok(noLoadFont.logs.some((l) => l === '[audit-wx-build] probe subpackage loadFont unavailable: game-b path=games/game-b/fonts/ui.ttf'),
      `unavailable line missing: ${noLoadFont.logs.join(' | ')}`);

    // Host where loadFont returns null: line records family=null.
    const nullFamily = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['game-a', 'game-b']),
      loadFontImpl: () => null,
    });
    nullFamily.trigger('game-b', 'success', {});
    assert.ok(nullFamily.logs.includes('[audit-wx-build] probe subpackage loadFont family=null path=games/game-b/fonts/ui.ttf name=game-b'));

    // Host where loadFont throws: caught, logged, launcher keeps running.
    const throwing = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['game-a', 'game-b']),
      loadFontImpl: () => { throw new Error('loadFont exploded'); },
    });
    assert.doesNotThrow(() => throwing.trigger('game-b', 'success', {}));
    assert.ok(throwing.logs.some((l) => l === '[audit-wx-build] probe subpackage loadFont error: game-b loadFont exploded'),
      `error line missing: ${throwing.logs.join(' | ')}`);

    // Host without wx.loadSubpackage: never calls the subpackage font either.
    const noSubpackage = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['game-a', 'game-b']),
      omitLoadSubpackage: true,
    });
    assert.deepEqual(noSubpackage.fontCalls, []);
    assert.ok(noSubpackage.logs.includes('[audit-wx-build] launcher: wx.loadSubpackage unavailable in this host'));
    assert.equal(noSubpackage.logs.some((l) => l.includes('probe subpackage loadFont')), false);
  });
});

test('M482 launcher main+subpackage fonts coexist: main FONT_PATH probe keeps its line, subpackage font loads after success', () => {
  withTempDir('audit-wx-subpkg-font-main-coexist-', (tmp) => {
    const mainHost = path.join(tmp, 'main.ttf');
    fs.writeFileSync(mainHost, Uint8Array.from([0x00, 0x01, 0x00, 0x00, 0x11]));
    const subHost = path.join(tmp, 'sub.ttf');
    fs.writeFileSync(subHost, HOST_FONT_BYTES);
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/coexist',
      probeOnly: true,
      fontSource: mainHost,
      fontPath: 'fonts/main.ttf',
      subpackageFontPath: VALID_SUB_DEST,
      subpackageFontSource: subHost,
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    const outDir = path.join(tmp, 'out', 'coexist');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    const sandbox = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['audit-smoke']),
      loadFontImpl: (p) => (p === 'fonts/main.ttf' ? 'main-family' : 'sub-family'),
      autoSuccess: true,
    });
    assert.deepEqual(sandbox.fontCalls, ['fonts/main.ttf', VALID_SUB_DEST], 'main probe loads first inside runProbe, then subpackage font after success sequence');
    assert.ok(sandbox.logs.includes('[audit-wx-build] probe loadFont family=main-family'), 'main probe line format unchanged');
    const subLine = sandbox.logs.find((l) => l.includes('probe subpackage loadFont'));
    assert.equal(subLine, `[audit-wx-build] probe subpackage loadFont family=sub-family path=${VALID_SUB_DEST} name=audit-smoke`);
    const idxMain = sandbox.logs.indexOf('[audit-wx-build] probe loadFont family=main-family');
    const idxSub = sandbox.logs.indexOf(subLine);
    assert.ok(idxMain >= 0 && idxSub > idxMain, 'subpackage font line follows the main probe line');
  });
});

test('M482/M1491 engine-bundle launcher: audit-engine + audit-wasm load -> AIR1 prewarm -> game subpackage success -> subpackage loadFont; failures never load font', () => {
  withTempDir('audit-wx-subpkg-font-engine-', (tmp) => {
    fs.mkdirSync(path.join(tmp, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'engine', 'main.mjs'), 'export function bootWxAuditEngine() { return { ok: true }; }\n');
    const built = buildWxPackage({
      cwd: tmp,
      synthetic: true,
      gameId: 'audit-smoke',
      outDir: 'out/engine-sub',
      subpackageFontPath: VALID_SUB_DEST,
      subpackageProbeFont: 'minimal',
      engineEntry: 'engine/main.mjs',
    });
    assert.equal(built.gate.pass, true, `gate must pass: ${JSON.stringify(built.gate.failures)}`);
    // M341: default engine-bundle build stages audit-engine + the canonical
    // unified core pair in audit-wasm alongside the game subpackage.
    assert.equal(built.buildInfo.buildMode, 'engine-bundle');
    assert.deepEqual(built.buildInfo.subpackages.map((s) => s.name), ['audit-smoke', 'audit-engine', 'audit-wasm']);
    assert.deepEqual(built.buildInfo.assets.map((a) => a.dest), [
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
      WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
      VALID_SUB_DEST,
    ]);
    const outDir = path.join(tmp, 'out', 'engine-sub');
    const src = fs.readFileSync(path.join(outDir, 'game.js'), 'utf8');
    assert.ok(src.includes('  var SUBPACKAGE_FONTS = {"audit-smoke":"games/audit-smoke/fonts/ui.ttf"};'));
    assertLauncherEs5AndScanned(src, 'M482 engine-bundle launcher');
    // Phase E M1491: the AIR1 launcher loads audit-engine + audit-wasm subpackages
    // and reaches the engine namespace through the documented global slot.
    assert.ok(src.includes('"audit-engine"'));
    assert.ok(src.includes('"audit-wasm"'));
    assert.ok(src.includes(ENGINE_BUNDLE_GLOBAL_KEY));
    assert.equal(src.includes('require('), false, 'AIR1 launcher no longer requires shared/audit-engine.js');
    assert.equal(src.includes('shared/audit-engine.js'), false);

    // Contract: audit-engine (auto-executed bundle -> global slot) and audit-wasm
    // load BEFORE prewarm; bootWxAuditEngine only runs after both subpackages.
    const bootCalls = [];
    const engine = {
      bootWxAuditEngine(opts) {
        bootCalls.push(opts);
        return { ok: true };
      },
    };
    const sandbox = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['audit-smoke']),
      loadFontImpl: () => 'engine-sub-family',
      globals: { GameGlobal: { [ENGINE_BUNDLE_GLOBAL_KEY]: engine } },
    });
    assert.deepEqual(sandbox.subpackageRequests.map((r) => r.name), ['audit-engine']);
    assert.equal(bootCalls.length, 0, 'prewarm must wait for audit-engine + audit-wasm load success');
    sandbox.trigger('audit-engine', 'success', {});
    assert.deepEqual(sandbox.subpackageRequests.map((r) => r.name), ['audit-engine', 'audit-wasm']);
    assert.equal(bootCalls.length, 0, 'prewarm must wait for audit-wasm load success');
    sandbox.trigger('audit-wasm', 'success', {});
    assert.equal(bootCalls.length, 1);
    assert.equal(typeof bootCalls[0].log, 'function');
    assert.deepEqual(sandbox.subpackageRequests.map((r) => r.name), ['audit-engine', 'audit-wasm', 'audit-smoke']);
    assert.deepEqual(sandbox.fontCalls, [], 'no subpackage font load before game subpackage success');
    sandbox.trigger('audit-smoke', 'success', {});
    assert.deepEqual(sandbox.fontCalls, [VALID_SUB_DEST]);
    const lines = sandbox.logs;
    const idxLoaded = lines.findIndex((l) => l.includes('[audit-wx-build] subpackage loaded: audit-smoke'));
    const idxSubFont = lines.findIndex((l) => l === '[audit-wx-build] probe subpackage loadFont family=engine-sub-family path=games/audit-smoke/fonts/ui.ttf name=audit-smoke');
    assert.ok(idxLoaded >= 0 && idxSubFont > idxLoaded, `subpackage font probe must follow subpackage loaded: ${lines.join(' | ')}`);
    assert.ok(lines.some((l) => l.includes('probe loadFont skipped: no font asset in package')), 'main probe skipped line preserved in engine mode');

    // Game subpackage fail callback never loads the subpackage font and logs the failure.
    const failSandbox = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['audit-smoke']),
      loadFontImpl: () => 'should-not-happen',
      globals: { GameGlobal: { [ENGINE_BUNDLE_GLOBAL_KEY]: engine } },
    });
    failSandbox.trigger('audit-engine', 'success', {});
    failSandbox.trigger('audit-wasm', 'success', {});
    failSandbox.trigger('audit-smoke', 'fail', new Error('subpackage fail'));
    assert.deepEqual(failSandbox.fontCalls, [], 'fail callback must not load the subpackage font');
    assert.ok(failSandbox.logs.some((l) => l.includes('subpackage load failed: audit-smoke')));

    // Prewarm failure fail-closed: game subpackages never load, therefore no subpackage font call.
    const bootFailEngine = { bootWxAuditEngine: () => ({ ok: false }) };
    const bootFail = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['audit-smoke']),
      loadFontImpl: () => 'never',
      globals: { GameGlobal: { [ENGINE_BUNDLE_GLOBAL_KEY]: bootFailEngine } },
    });
    bootFail.trigger('audit-engine', 'success', {});
    bootFail.trigger('audit-wasm', 'success', {});
    assert.deepEqual(bootFail.subpackageRequests.map((r) => r.name), ['audit-engine', 'audit-wasm'], 'failed prewarm must not load game subpackages');
    assert.deepEqual(bootFail.fontCalls, [], 'failed prewarm must not load the subpackage font');
    assert.ok(!bootFail.logs.some((l) => l.includes('probe subpackage loadFont')));
    assert.ok(bootFail.logs.some((l) => l.includes('boot prewarm failed')));

    const bootThrowEngine = { bootWxAuditEngine: () => { throw new Error('boot boom'); } };
    const bootThrow = makeLauncherSandbox(src, {
      air1Files: readAir1Map(outDir, ['audit-smoke']),
      loadFontImpl: () => 'never',
      globals: { GameGlobal: { [ENGINE_BUNDLE_GLOBAL_KEY]: bootThrowEngine } },
    });
    bootThrow.trigger('audit-engine', 'success', {});
    bootThrow.trigger('audit-wasm', 'success', {});
    assert.deepEqual(bootThrow.subpackageRequests.map((r) => r.name), ['audit-engine', 'audit-wasm']);
    assert.deepEqual(bootThrow.fontCalls, []);
    assert.ok(bootThrow.logs.some((l) => l.includes('boot prewarm failed')));
  });
});

test('M482 lifecycle: rebuild cleans stale subpackage font; no-subpackage-font launcher stays byte-identical and free of subpackage wiring', () => {
  withTempDir('audit-wx-subpkg-font-lifecycle-', (tmp) => {
    const outRel = 'out/life';
    const outAbs = path.join(tmp, outRel);
    const built = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel,
      probeOnly: true,
      subpackageFontPath: VALID_SUB_DEST, subpackageProbeFont: 'minimal',
    });
    assert.equal(built.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, VALID_SUB_DEST)));

    // Rebuild with no subpackage font: stale font (and fonts dir) must be removed.
    const rebuilt = buildWxPackage({ cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel, probeOnly: true });
    assert.equal(rebuilt.gate.pass, true);
    assert.equal(fs.existsSync(path.join(outAbs, 'games', 'audit-smoke', 'fonts')), false, 'stale subpackage fonts dir must be cleaned on rebuild');
    assert.equal(rebuilt.buildInfo.subpackageFont, undefined);
    assert.deepEqual(rebuilt.buildInfo.assets, []);
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-wx-subpkg-font-fresh-'));
    try {
      buildWxPackage({ cwd: fresh, synthetic: true, gameId: 'audit-smoke', outDir: 'out/default', probeOnly: true });
      const freshLauncher = fs.readFileSync(path.join(fresh, 'out', 'default', 'game.js'), 'utf8');
      const rebuiltLauncher = fs.readFileSync(path.join(outAbs, 'game.js'), 'utf8');
      assert.equal(rebuiltLauncher, freshLauncher, 'default launcher must be byte-identical to a fresh default build');
      assert.equal(rebuiltLauncher.includes('SUBPACKAGE_FONTS'), false, 'default launcher must not mention subpackage font wiring');
      assert.equal(rebuiltLauncher.includes('probeSubpackageFont'), false);
      assert.equal(rebuiltLauncher.includes('probe subpackage loadFont'), false);
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }

    // Rebuild with a different font destination: only the new font remains.
    const host = path.join(tmp, 'alt.ttf');
    fs.writeFileSync(host, HOST_FONT_BYTES);
    const altDest = 'games/audit-smoke/fonts/alt.ttf';
    const alt = buildWxPackage({
      cwd: tmp, synthetic: true, gameId: 'audit-smoke', outDir: outRel,
      probeOnly: true,
      subpackageFontPath: altDest, subpackageFontSource: host,
    });
    assert.equal(alt.gate.pass, true);
    assert.ok(fs.existsSync(path.join(outAbs, altDest)));
    assert.equal(fs.existsSync(path.join(outAbs, VALID_SUB_DEST)), false, 'previous font destination must not survive rebuild');
    assert.deepEqual(alt.buildInfo.assets.map((a) => a.dest), [altDest]);
  });
});

test('M482 launcherGameJs defensive validation: malformed plan.subpackageFont fails closed; absent stays legacy', () => {
  const legacy = launcherGameJs({ templates: [{ gameId: 'audit-smoke' }] });
  assert.equal(legacy.includes('SUBPACKAGE_FONTS'), false);
  assert.equal(legacy.includes('probeSubpackageFont'), false);
  assert.equal(legacy.includes('probe subpackage loadFont'), false);

  const valid = launcherGameJs({
    templates: [{ gameId: 'audit-smoke' }],
    subpackageFont: { gameId: 'audit-smoke', dest: VALID_SUB_DEST },
  });
  assert.ok(valid.includes(`  var SUBPACKAGE_FONTS = {"audit-smoke":"${VALID_SUB_DEST}"};`));
  assert.ok(valid.includes('probeSubpackageFont(name);'));
  assertLauncherEs5AndScanned(valid, 'M482 direct launcher');

  const badPlans = [
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'audit-smoke' } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { dest: VALID_SUB_DEST } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: {} },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: 'games/audit-smoke/fonts/ui.ttf' },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'other', dest: 'games/other/fonts/ui.ttf' } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'audit-smoke', dest: 'games/other/fonts/ui.ttf' } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'audit-smoke', dest: 'games/audit-smoke/fonts/../ui.ttf' } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'audit-smoke', dest: 'fonts/ui.ttf' } },
    { templates: [{ gameId: 'audit-smoke' }], subpackageFont: { gameId: 'audit-smoke', dest: 'games/audit-smoke/fonts/UI.TTF' } },
    { templates: [], subpackageFont: { gameId: 'audit-smoke', dest: VALID_SUB_DEST } },
  ];
  for (const plan of badPlans) {
    assert.throws(
      () => launcherGameJs(plan),
      isCode('WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH'),
      `expected WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH for ${JSON.stringify(plan.subpackageFont)}`,
    );
  }
});
