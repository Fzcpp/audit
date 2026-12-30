import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LIMITS,  PACKAGE_GATE_SCHEMA_VERSION,
  PackageGateError,
  classifyFileExtension,
  classifyFileKind,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  loadPackageManifest,
  matchSubpackageForFile,
  normalizeSubpackageRoot,
  parseSubpackages,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { crc32 as crc32Of, parseZipArchive, readZipEntryData } from '../../tools/wx-package-gate/zip-reader.mjs';

const MiB = 1024 * 1024;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeSizedFile(filePath, byteLength, fill = 0x61) {
  byteLength = Math.round(byteLength);
  assert.ok(Number.isSafeInteger(byteLength) && byteLength >= 0, `invalid byteLength ${byteLength}`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  try {
    if (byteLength > 0) {
      const chunkSize = Math.min(byteLength, 1024 * 1024);
      const chunk = Buffer.alloc(chunkSize, fill);
      let written = 0;
      while (written < byteLength) {
        const n = Math.min(chunkSize, byteLength - written);
        fs.writeSync(fd, chunk, 0, n, written);
        written += n;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  const stat = fs.statSync(filePath);
  assert.equal(stat.size, byteLength, `fixture size mismatch for ${filePath}`);
  return stat.size;
}

function writeFileSyncUtf8(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

test('docs thresholds are exact binary MiB values', () => {
  assert.equal(DEFAULT_LIMITS.mainBytes, 4194304);
  assert.equal(DEFAULT_LIMITS.totalBytes, 31457280);
  assert.equal(Object.hasOwn(DEFAULT_LIMITS, 'subpackageBytes'), false);
  assert.equal(DEFAULT_LIMITS.independentSubpackageBytes, 4194304);
});

test('① exact boundary: main 4,194,304 B passes and 4,194,305 B fails on real files', () => {
  withTempDir('m85-main-boundary-', (dir) => {
    writeJson(path.join(dir, 'game.json'), { subpackages: [] });
    writeSizedFile(path.join(dir, 'game.js'), 4194304 - fs.statSync(path.join(dir, 'game.json')).size);
    const exact = inspectWxPackageDir(dir);
    assert.equal(exact.stats.mainBytes, 4194304);
    const r1 = evaluateWxPackageSizes(exact);
    assert.equal(r1.pass, true);
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.failures.length, 0);
    assert.equal(r1.actual.mainBytes, 4194304);
    assert.equal(r1.actual.main.pass, true);
    assert.equal(r1.actual.main.overBy, 0);

    writeSizedFile(path.join(dir, 'extra.js'), 1);
    const over = inspectWxPackageDir(dir);
    assert.equal(over.stats.mainBytes, 4194305);
    const r2 = evaluateWxPackageSizes(over);
    assert.equal(r2.pass, false);
    assert.equal(r2.exitCode, 1);
    assert.equal(r2.failures.length, 1);
    assert.equal(r2.failures[0].code, 'MAIN_PACKAGE_OVER_LIMIT');
    assert.equal(r2.failures[0].bytes, 4194305);
    assert.equal(r2.failures[0].limitBytes, 4194304);
    assert.equal(r2.failures[0].overBy, 1);
  });
});

test('① exact boundary: total 31,457,280 B passes and 31,457,281 B fails on real files', () => {
  withTempDir('m85-total-boundary-', (dir) => {
    writeJson(path.join(dir, 'game.json'), {
      subpackages: [
        { root: 'games/a', name: 'a' },
        { root: 'games/b/', name: 'b' },
        { root: 'games/c', name: 'c' },
        { root: 'games/d', name: 'd' },
        { root: 'games/e', name: 'e' },
        { root: 'games/f', name: 'f' },
        { root: 'games/g', name: 'g' },
      ],
    });
    // 7 个普通分包 × 4 MiB = 28 MiB（普通分包无单包上限），主包 ≈2 MiB，总包精确凑到 30 MiB = 31,457,280 B
    const manifestStat = fs.statSync(path.join(dir, 'game.json')).size;
    const roots = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    for (const r of roots) {
      writeSizedFile(path.join(dir, 'games', r, 'part.air1'), 4 * MiB);
    }
    const subTotal = roots.length * 4 * MiB;
    const mainTarget = 30 * MiB - subTotal; // 2 MiB (2,097,152 B) > manifestStat
    writeSizedFile(path.join(dir, 'game.js'), mainTarget - manifestStat);

    let r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.totalBytes, 31457280);
    assert.equal(r.actual.mainBytes, 2 * MiB);
    assert.equal(r.pass, true, JSON.stringify(r.failures));

    writeSizedFile(path.join(dir, 'games', 'g', 'tail.js'), 1);
    r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.totalBytes, 31457281);
    assert.equal(r.pass, false);
    assert.equal(r.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT' && f.overBy === 1), true);
  });
});

test('① exact boundary: independent subpackage 4,194,304 B passes and +1 B fails even when main/total pass', () => {
  withTempDir('m85-indep-boundary-', (dir) => {
    writeJson(path.join(dir, 'game.json'), { subpackages: [{ root: 'indie', name: 'indie', independent: true }] });
    writeSizedFile(path.join(dir, 'game.js'), 100);
    writeSizedFile(path.join(dir, 'indie', 'bundle.air1'), 4194304);
    let r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.independentSubpackages.length, 1);
    assert.equal(r.actual.independentSubpackages[0].bytes, 4194304);
    assert.equal(r.actual.independentSubpackages[0].pass, true);
    assert.equal(r.actual.totalBytes, 4194304 + 100 + fs.statSync(path.join(dir, 'game.json')).size);
    assert.equal(r.pass, true);

    writeSizedFile(path.join(dir, 'indie', 'one-more.js'), 1);
    r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.independentSubpackages[0].bytes, 4194305);
    assert.equal(r.actual.independentSubpackages[0].pass, false);
    assert.equal(r.actual.independentSubpackages[0].overBy, 1);
    assert.equal(r.actual.total.pass, true);
    assert.equal(r.actual.main.pass, true);
    assert.equal(r.pass, false);
    assert.equal(r.failures[0].code, 'INDEPENDENT_SUBPACKAGE_OVER_LIMIT');
  });
});

test('② normal vs independent subpackage separation (mission scenario A, B, C)', () => {
  withTempDir('m85-separation-', (dir) => {
    const manifest = {
      subpackages: [
        { root: 'pkgNormal/', name: 'normal-game' },
        { root: 'pkgIndep', name: 'indep-game', independent: true },
      ],
    };
    writeJson(path.join(dir, 'game.json'), manifest);
    writeSizedFile(path.join(dir, 'game.js'), 3 * MiB);

    // 独立分包内 JS 自包含性扫描（docs/07:27,51）：独立分包 JS 静态 require 主包/兄弟分包即 fail，普通分包 require 主包合法
    writeFileSyncUtf8(path.join(dir, 'pkgIndep', 'main.js'), "const shared = require('../shared/runtime.js');\nmodule.exports = shared;\n");
    writeSizedFile(path.join(dir, 'shared', 'runtime.js'), 2048);
    let refCheck = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(refCheck.pass, false);
    assert.equal(refCheck.independentReferences.performed, true);
    assert.equal(refCheck.failures.some((f) => f.code === 'INDEPENDENT_SUBPACKAGE_EXTERNAL_REF'), true);
    assert.equal(refCheck.actual.independentSubpackages[0].pass, false);

    // 改为引用本分包内文件 → 通过；普通分包 require 主包 shared 不触发独立分包约束
    writeFileSyncUtf8(path.join(dir, 'pkgIndep', 'main.js'), "const local = require('./main.air1');\nmodule.exports = local;\n");
    writeFileSyncUtf8(path.join(dir, 'pkgNormal', 'entry.js'), "const shared = require('../../shared/runtime.js');\nmodule.exports = shared;\n");
    refCheck = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(refCheck.pass, true, JSON.stringify(refCheck.failures));
    fs.rmSync(path.join(dir, 'pkgIndep', 'main.js'));
    fs.rmSync(path.join(dir, 'pkgNormal', 'entry.js'));
    fs.rmSync(path.join(dir, 'shared', 'runtime.js'));

    // Scenario A: 主包 ~3MB + 普通分包 3MB + 独立分包 ~3.9MB → 全过
    const indep39 = Math.round(3.9 * MiB);
    const indep42 = Math.round(4.2 * MiB);
    writeSizedFile(path.join(dir, 'pkgNormal', 'game.air1'), 3 * MiB);
    writeSizedFile(path.join(dir, 'pkgIndep', 'main.air1'), indep39);
    let r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.equal(r.actual.mainBytes, 3 * MiB + fs.statSync(path.join(dir, 'game.json')).size);
    assert.equal(r.actual.subpackages.length, 1);
    assert.equal(r.actual.subpackages[0].bytes, 3 * MiB);
    assert.equal(r.actual.subpackages[0].independent, false);
    assert.equal(r.actual.subpackages[0].pass, true);
    assert.equal(r.actual.independentSubpackages.length, 1);
    assert.equal(r.actual.independentSubpackages[0].bytes, indep39);
    assert.equal(r.actual.independentSubpackages[0].independent, true);
    assert.equal(r.actual.independentSubpackages[0].pass, true);
    assert.equal(r.actual.totalBytes, r.actual.mainBytes + 3 * MiB + indep39);
    assert.equal(r.actual.totalBytes < 31457280, true);

    // Scenario B: 独立分包加到 ~4.2 MiB → 独立分包 fail，即便 main 与 total 都未超平台限也照样 fail
    writeSizedFile(path.join(dir, 'pkgIndep', 'main.air1'), indep42);
    r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.main.pass, true);
    assert.equal(r.actual.totalBytes < 30 * MiB, true);
    assert.equal(r.actual.total.pass, true);
    assert.equal(r.actual.independentSubpackages[0].pass, false);
    assert.equal(r.pass, false);
    assert.equal(r.failures.some((f) => f.code === 'INDEPENDENT_SUBPACKAGE_OVER_LIMIT'), true);

    // Scenario C: 普通分包加到 27.5 MiB → 主包+分包超 30 MiB → 仅官方 TOTAL_PACKAGE_OVER_LIMIT fail（普通分包本身无单包上限）
    writeSizedFile(path.join(dir, 'pkgNormal', 'game.air1'), 27.5 * MiB);
    r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.totalBytes > 30 * MiB, true);
    assert.equal(r.actual.total.pass, false);
    assert.equal(r.pass, false);
    assert.equal(r.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT'), true);
    assert.equal(r.failures.some((f) => f.code === 'SUBPACKAGE_BUDGET_OVER_LIMIT'), false);
    assert.equal(r.actual.subpackages.find((s) => s.root === 'pkgNormal').pass, true);
  });
});

test('② normal subpackage has no per-package cap (official uncapped; ADR-029)', () => {
  // 单普通分包 4 MiB 整：通过
  let r = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 1024 },
    { path: 'games/boxhead/game.air1', bytes: 4194304 },
  ], { manifest: { subpackages: [{ root: 'games/boxhead', name: 'boxhead' }] } }));
  assert.equal(r.pass, true);
  assert.equal(r.actual.subpackages[0].pass, true);
  assert.equal(r.actual.subpackages[0].limitBytes, null);
  assert.equal(r.actual.subpackages[0].overBy, 0);

  // 单普通分包 12 MiB：仍通过（总包 <30 MiB），4 MiB 工程预算已按 ADR-029 移除
  r = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 1024 },
    { path: 'games/boxhead/game.air1', bytes: 12 * 1024 * 1024 },
  ], { manifest: { subpackages: [{ root: 'games/boxhead', name: 'boxhead' }] } }));
  assert.equal(r.pass, true);
  assert.equal(r.actual.total.pass, true);
  assert.equal(r.failures.length, 0);
  assert.equal(r.actual.subpackages[0].pass, true);
  assert.equal(r.actual.subpackages[0].limitBytes, null);
  assert.equal(r.actual.subpackages[0].ruleKind, 'normal-subpackage-uncapped');
});

test('③ directory boundary pitfalls: root without slash, trailing slash, prefix sibling not captured', () => {
  assert.equal(normalizeSubpackageRoot('game'), 'game');
  assert.equal(normalizeSubpackageRoot('game/'), 'game');
  assert.equal(normalizeSubpackageRoot('sub/pkg/'), 'sub/pkg');
  assert.equal(normalizeSubpackageRoot('sub\\pkg\\'), 'sub/pkg');
  assert.equal(normalizeSubpackageRoot('  games/clash-royale/  '), 'games/clash-royale');

  const subs = parseSubpackages({ subpackages: [{ root: 'game', name: 'g' }, { root: 'sub/pkg/', name: 'sp' }] });
  assert.equal(subs[0].root, 'game');
  assert.equal(subs[1].root, 'sub/pkg');

  assert.equal(matchSubpackageForFile('game2/a.js', subs), null, 'game2/a.js 绝不能归给 root=game');
  assert.equal(matchSubpackageForFile('game-extra/x.js', subs), null);
  assert.equal(matchSubpackageForFile('game/a.js', subs)?.root, 'game');
  assert.equal(matchSubpackageForFile('sub/pkg/a.js', subs)?.root, 'sub/pkg');
  assert.equal(matchSubpackageForFile('sub/pkg2/a.js', subs), null);
  assert.equal(matchSubpackageForFile('sub/other/a.js', subs), null);

  const result = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'game2/a.js', bytes: 5000 },
    { path: 'game/a.js', bytes: 200 },
    { path: 'sub/pkg/x.js', bytes: 300 },
    { path: 'sub/pkg2/x.js', bytes: 7000 },
  ], { manifest: { subpackages: [{ root: 'game/', name: 'g' }, { root: 'sub/pkg', name: 'sp' }] } }));
  assert.equal(result.actual.mainBytes, 100 + 5000 + 7000);
  assert.equal(result.actual.subpackages[0].bytes, 200);
  assert.equal(result.actual.subpackages[0].root, 'game');
  assert.equal(result.actual.subpackages[1].bytes, 300);
  assert.equal(result.actual.subpackages[1].root, 'sub/pkg');
  assert.equal(result.actual.totalBytes, 100 + 5000 + 200 + 300 + 7000);
});

test('③ subPackages camelCase alias accepted; both keys simultaneously rejected; manifest auto-discovery and --manifest override', () => {
  const camel = parseSubpackages({ subPackages: [{ root: 'pkgA/' }] });
  assert.equal(camel.length, 1);
  assert.equal(camel[0].root, 'pkgA');
  assert.equal(camel[0].name, 'pkgA');
  assert.equal(camel[0].independent, false);

  assert.throws(
    () => parseSubpackages({ subpackages: [{ root: 'a' }], subPackages: [{ root: 'b' }] }),
    (err) => err instanceof PackageGateError && err.code === 'INVALID_MANIFEST',
  );

  withTempDir('m85-manifest-', (dir) => {
    writeJson(path.join(dir, 'game.json'), { subpackages: [{ root: 'autoSub', name: 'auto' }] });
    writeJson(path.join(dir, 'custom.json'), { subpackages: [{ root: 'manualSub/', name: 'manual', independent: true }] });
    writeSizedFile(path.join(dir, 'autoSub', 'a.js'), 100);
    writeSizedFile(path.join(dir, 'manualSub', 'b.js'), 200);

    const auto = inspectWxPackageDir(dir);
    assert.equal(auto.manifest.path, path.join(dir, 'game.json'));
    assert.equal(auto.stats.subpackages[0].root, 'autoSub');
    assert.equal(auto.stats.subpackages[0].bytes, 100);
    assert.equal(auto.stats.mainBytes, 200 + fs.statSync(path.join(dir, 'game.json')).size + fs.statSync(path.join(dir, 'custom.json')).size);

    const manual = inspectWxPackageDir(dir, { manifest: path.join(dir, 'custom.json') });
    assert.equal(manual.stats.subpackages.length, 1);
    assert.equal(manual.stats.subpackages[0].root, 'manualSub');
    assert.equal(manual.stats.subpackages[0].independent, true);
    assert.equal(manual.stats.subpackages[0].bytes, 200);
    assert.equal(manual.stats.mainBytes, 100 + fs.statSync(path.join(dir, 'game.json')).size + fs.statSync(path.join(dir, 'custom.json')).size);

    const loaded = loadPackageManifest(path.join(dir, 'custom.json'));
    assert.equal(loaded.field, 'subpackages');
    assert.equal(loaded.subpackages[0].independent, true);

    // 外部 manifest 文件本身若位于包目录内，也按其所在目录计入对应包字节（所有文件精确统计）
    const extDir = path.join(dir, 'with-ext');
    fs.mkdirSync(extDir, { recursive: true });
    const externalManifestPath = path.join(extDir, 'manifest.json');
    writeJson(externalManifestPath, { subpackages: [] });
    const withExternalManifest = inspectWxPackageDir(dir, { manifest: externalManifestPath });
    assert.ok(withExternalManifest.stats.mainBytes >= fs.statSync(externalManifestPath).size);
  });
});

test('manifest root and structure validation rejects traversal, absolute paths, overlaps, duplicates, and wrong types', () => {
  const badRoots = [
    '../outside',
    'sub/../../outside',
    '/absolute/root',
    'C:/abs/root',
    'C:\\abs\\root',
    '\\\\server\\share',
    './',
    '.',
    '',
    '   ',
    '/',
    'sub/./pkg',
    'games/..',
    'https://evil.example/pkg',
  ];
  for (const root of badRoots) {
    assert.throws(
      () => parseSubpackages({ subpackages: [{ root }] }),
      (err) => err instanceof PackageGateError,
      `expected rejection for root=${JSON.stringify(root)}`,
    );
  }

  assert.throws(() => parseSubpackages({ subpackages: {} }), /必须是数组/);
  assert.throws(() => parseSubpackages({ subpackages: 'pkgA' }), /必须是数组/);
  assert.throws(() => parseSubpackages({ subpackages: null }), /必须是数组/);
  assert.throws(() => parseSubpackages({ subpackages: [null] }), /必须是对象/);
  assert.throws(() => parseSubpackages({ subpackages: ['pkgA'] }), /必须是对象/);
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'a', independent: 'yes' }] }), /independent 必须是布尔值/);
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'a', name: 123 }] }), /name 必须是字符串/);

  // docs/07:71 凡被多个分包 root 前缀重叠包含的报错（配置非法）
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'games/a' }, { root: 'games/a/sub' }] }), (err) => err.code === 'OVERLAPPING_SUBPACKAGE_ROOT');
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'games/a/b' }, { root: 'games/a' }] }), (err) => err.code === 'OVERLAPPING_SUBPACKAGE_ROOT');
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'games/a/' }, { root: 'games/a' }] }), (err) => err.code === 'DUPLICATE_SUBPACKAGE_ROOT');
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'a', name: 'same' }, { root: 'b', name: 'same' }] }), (err) => err.code === 'DUPLICATE_SUBPACKAGE_NAME');

  // 兄弟目录前缀相同但不是父子目录 → 合法，不重叠
  const siblings = parseSubpackages({ subpackages: [{ root: 'games/clash' }, { root: 'games/clash-royale' }] });
  assert.equal(siblings.length, 2);
});

test('main package counts hidden dotfiles and root config files (fixing build-collection.mjs:638 omission), excluding .git', () => {
  withTempDir('m85-hidden-', (dir) => {
    writeJson(path.join(dir, 'game.json'), { subpackages: [{ root: 'sub' }] });
    writeSizedFile(path.join(dir, '.nojekyll'), 11);
    writeSizedFile(path.join(dir, '.well-known', 'assetlinks.json'), 22);
    writeSizedFile(path.join(dir, 'shared', 'extra.js'), 33);
    writeSizedFile(path.join(dir, 'project.config.json'), 44);
    writeSizedFile(path.join(dir, '.git', 'objects', 'pack', 'big.pack'), 99 * MiB);
    writeSizedFile(path.join(dir, 'sub', '.hidden-inside-sub'), 55);

    const inspection = inspectWxPackageDir(dir);
    const manifestBytes = fs.statSync(path.join(dir, 'game.json')).size;
    assert.equal(inspection.stats.mainBytes, manifestBytes + 11 + 22 + 33 + 44);
    assert.equal(inspection.stats.subpackages[0].bytes, 55);
    assert.equal(inspection.stats.totalBytes, manifestBytes + 11 + 22 + 33 + 44 + 55);
  });
});

test('extension grouping, top-N files, and .air1 / wasm / font / image / JS attribution reporting', () => {
  withTempDir('m85-breakdown-', (dir) => {
    writeJson(path.join(dir, 'game.json'), {
      subpackages: [
        { root: 'games/sheep', name: 'sheep' },
        { root: 'games/indep', name: 'indep', independent: true },
      ],
    });
    writeSizedFile(path.join(dir, 'game.js'), 50000);
    writeSizedFile(path.join(dir, 'audit-wasm', 'audit_core.wasm'), 733959);
    writeSizedFile(path.join(dir, 'fonts', 'ui.ttf'), 200000);
    writeSizedFile(path.join(dir, 'games', 'sheep', 'ui.air1'), 180000);
    writeSizedFile(path.join(dir, 'games', 'sheep', 'logic.js'), 40000);
    writeSizedFile(path.join(dir, 'games', 'sheep', 'icon.png'), 12000);
    writeSizedFile(path.join(dir, 'games', 'indep', 'boot.js'), 30000);
    writeSizedFile(path.join(dir, 'games', 'indep', 'bundle.air1'), 60000);

    assert.equal(classifyFileExtension('a/b/game.air1'), '.air1');
    assert.equal(classifyFileExtension('x/layout_kernel.wasm.br'), '.wasm.br');
    assert.equal(classifyFileKind('x/ui.air1'), 'air1');
    assert.equal(classifyFileKind('x/layout_kernel.wasm'), 'wasm');
    assert.equal(classifyFileKind('x/ui.ttf'), 'font');
    assert.equal(classifyFileKind('x/icon.png'), 'image');
    assert.equal(classifyFileKind('x/logic.js'), 'js');

    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.pass, true);
    assert.equal(r.schemaVersion, PACKAGE_GATE_SCHEMA_VERSION);

    assert.equal(r.breakdown.air1.fileCount, 2);
    assert.equal(r.breakdown.air1.totalBytes, 180000 + 60000);
    assert.equal(r.breakdown.air1.inMainCount, 0);
    const sheepAir1 = r.breakdown.air1.files.find((f) => f.path === 'games/sheep/ui.air1');
    assert.equal(sheepAir1.ownerType, 'subpackage');
    assert.equal(sheepAir1.subpackageRoot, 'games/sheep');
    const indepAir1 = r.breakdown.air1.files.find((f) => f.path === 'games/indep/bundle.air1');
    assert.equal(indepAir1.ownerType, 'independent-subpackage');

    assert.equal(r.breakdown.js.fileCount, 3);
    assert.equal(r.breakdown.js.inMainCount, 1);
    assert.equal(r.breakdown.js.files.find((f) => f.path === 'game.js').bytes, 50000);

    const wasmKind = r.breakdown.kindSummary.find((k) => k.kind === 'wasm');
    assert.equal(wasmKind.bytes, 733959);
    const fontKind = r.breakdown.kindSummary.find((k) => k.kind === 'font');
    assert.equal(fontKind.bytes, 200000);
    const extAir1 = r.breakdown.extensionSummary.find((e) => e.ext === '.air1');
    assert.equal(extAir1.bytes, 240000);
    assert.equal(extAir1.fileCount, 2);

    assert.equal(r.breakdown.topFiles.length, 9);
    assert.equal(r.breakdown.topFiles[0].path, 'audit-wasm/audit_core.wasm');
    assert.equal(r.breakdown.topFiles[0].bytes, 733959);
    for (let i = 1; i < r.breakdown.topFiles.length; i += 1) {
      assert.ok(r.breakdown.topFiles[i - 1].bytes >= r.breakdown.topFiles[i].bytes);
    }
  });
});

test('main headroom advisory warning triggers above 3.8 MiB without failing before 4 MiB', () => {
  const warnCase = evaluateWxPackageSizes(inspectWxPackageFiles([{ path: 'game.js', bytes: Math.floor(3.8 * MiB) + 1 }]));
  assert.equal(warnCase.pass, true);
  assert.equal(warnCase.exitCode, 0);
  assert.equal(warnCase.failures.length, 0);
  assert.equal(warnCase.warnings.length, 1);
  assert.equal(warnCase.warnings[0].code, 'MAIN_PACKAGE_HEADROOM_WARNING');

  const quietCase = evaluateWxPackageSizes(inspectWxPackageFiles([{ path: 'game.js', bytes: Math.floor(3.8 * MiB) }]));
  assert.equal(quietCase.warnings.length, 0);
});

test('programmatic limits override works only via API (for unit isolation), never via invalid negative values', () => {
  const r = evaluateWxPackageSizes(inspectWxPackageFiles([{ path: 'a.js', bytes: 1000 }]), { limits: { mainBytes: 999 } });
  assert.equal(r.pass, false);
  assert.equal(r.failures[0].overBy, 1);
  assert.throws(() => evaluateWxPackageSizes(inspectWxPackageFiles([]), { limits: { mainBytes: -1 } }), (err) => err.code === 'INVALID_LIMITS');
});

test('source hygiene: scope files are pure LF and contain no dynamic code execution or abrupt exit', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dirs = [
    path.resolve(here, '..', '..', 'tools', 'wx-package-gate'),
    here,
  ];
  const evalRe = new RegExp(`\\be${'val'}\\s*\\(`);
  const fnCtorRe = new RegExp(`\\bnew\\s+${'Function'}\\b`);
  const abruptExitRe = new RegExp(`\\bprocess\\.${'exit'}\\s*\\(`);
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.mjs')) continue;
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      assert.equal(raw.includes('\r'), false, `${name} must use LF`);
      assert.equal(evalRe.test(raw), false, `${name} must not contain dynamic eval`);
      assert.equal(fnCtorRe.test(raw), false, `${name} must not use Function constructor`);
      assert.equal(abruptExitRe.test(raw), false, `${name} must not call abrupt exit()`);
    }
  }
});

test('app.json fallback is auto-discovered when game.json is absent; .air1 in main is surfaced in report', () => {
  withTempDir('m85-app-json-', (dir) => {
    writeJson(path.join(dir, 'app.json'), { subPackages: [{ root: 'mini/', independent: true }] });
    writeSizedFile(path.join(dir, 'main.air1'), 128 * 1024);
    writeSizedFile(path.join(dir, 'mini', 'local.air1'), 64 * 1024);

    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.pass, true);
    assert.equal(r.manifestInfo.subpackagesField, 'subPackages');
    assert.equal(r.breakdown.air1.fileCount, 2);
    assert.equal(r.breakdown.air1.inMainCount, 1);
    assert.equal(r.breakdown.air1.inMainBytes, 128 * 1024);
    assert.equal(r.breakdown.air1.files.find((f) => f.path === 'main.air1').ownerType, 'main');
    assert.equal(r.independentReferences.performed, true);
    assert.equal(r.independentReferences.checkedJsFiles, 0);
  });
});

test('declared subpackage root matching 0 files emits explicit warning (catches wrong/case-mismatched root)', () => {
  withTempDir('m85-empty-root-', (dir) => {
    writeJson(path.join(dir, 'game.json'), { subpackages: [{ root: 'Games/BoxHead', name: 'box' }] });
    writeSizedFile(path.join(dir, 'games', 'boxhead', 'game.js'), 1024);

    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.subpackages[0].bytes, 0);
    assert.equal(r.actual.mainBytes, 1024 + fs.statSync(path.join(dir, 'game.json')).size);
    assert.equal(r.warnings.some((w) => w.code === 'SUBPACKAGE_ROOT_NO_MATCHING_FILES' && w.root === 'Games/BoxHead'), true);
    assert.equal(r.pass, true);
  });
});

test('ZIP EOCD signature spoofed inside archive comment cannot hijack central directory', () => {
  withTempDir('m85-eocd-spoof-', (dir) => {
    // 构造含合法条目 + comment 内嵌伪造 EOCD 的 zip
    const raw = (() => {
      const data = Buffer.from('hello');
      const name = Buffer.from('a.js');
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0, 6);
      lh.writeUInt16LE(0, 8);
      lh.writeUInt32LE(crc32Of(data), 14);
      lh.writeUInt32LE(data.length, 18);
      lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt32LE(crc32Of(data), 16);
      cd.writeUInt32LE(data.length, 20);
      cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(0, 42);
      const cdLen = 46 + name.length;
      const fakeEocd = Buffer.alloc(22);
      fakeEocd.writeUInt32LE(0x06054b50, 0);
      fakeEocd.writeUInt16LE(0, 8);
      fakeEocd.writeUInt16LE(0, 10);
      fakeEocd.writeUInt32LE(0, 12);
      fakeEocd.writeUInt32LE(0, 16);
      fakeEocd.writeUInt16LE(0, 20);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cdLen, 12);
      eocd.writeUInt32LE(30 + name.length + data.length, 16);
      eocd.writeUInt16LE(fakeEocd.length, 20);
      return Buffer.concat([lh, name, data, cd, name, eocd, fakeEocd]);
    })();
    fs.writeFileSync(path.join(dir, 'spoof.zip'), raw);
    const archive = parseZipArchive(path.join(dir, 'spoof.zip'));
    assert.equal(archive.fileCount, 1);
    assert.equal(archive.files[0].path, 'a.js');
    assert.equal(readZipEntryData(archive, 'a.js').toString('utf8'), 'hello');
  });
});
