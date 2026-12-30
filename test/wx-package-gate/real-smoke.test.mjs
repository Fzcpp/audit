import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  evaluateWxPackageSizes,
  inspectWxPackageDir,
} from '../../tools/wx-package-gate/package-gate.mjs';

const MiB = 1024 * 1024;
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

function resolveGamesRoot() {
  if (process.env.AUDIT_GAMES_ROOT && fs.existsSync(process.env.AUDIT_GAMES_ROOT)) {
    return process.env.AUDIT_GAMES_ROOT;
  }
  const candidates = [];
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    candidates.push(path.resolve(path.dirname(commonDir), 'games'));
  } catch {
    // ignore git fallback failure
  }
  candidates.push(path.resolve(AUDIT_DIR, '..', 'games'));
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(path.join(candidate, 'clash-royale', 'lowpoly.json'))) return candidate;
  }
  return null;
}

function sumDirBytesAndCount(dir) {
  let bytes = 0;
  let count = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = sumDirBytesAndCount(full);
      bytes += sub.bytes;
      count += sub.count;
    } else if (e.isFile()) {
      bytes += fs.statSync(full).size;
      count += 1;
    }
  }
  return { bytes, count };
}

test('⑦ read-only smoke on real games/<id>/site build outputs: exact file byte sums and main-size verdicts', (t) => {
  const gamesRoot = resolveGamesRoot();
  if (!gamesRoot) {
    t.skip('未找到 AUDIT_GAMES_ROOT / sibling games 目录，跳过真实游戏只读 smoke（核心测试均不 skip）');
    return;
  }

  const gameIds = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep', 'switch-lab'];
  const measured = [];
  for (const id of gameIds) {
    const siteDir = path.join(gamesRoot, id, 'site');
    if (!fs.existsSync(siteDir)) continue;
    const independentSum = sumDirBytesAndCount(siteDir);
    const inspection = inspectWxPackageDir(siteDir);
    const result = evaluateWxPackageSizes(inspection);

    assert.equal(inspection.stats.totalBytes, independentSum.bytes, `${id} totalBytes 必须与独立遍历求和完全一致`);
    assert.equal(inspection.stats.totalFileCount, independentSum.count, `${id} 文件数必须与独立遍历计数完全一致`);
    assert.equal(inspection.stats.mainBytes, independentSum.bytes, `${id} 无 subpackages 时 mainBytes 应等于全部文件总和`);

    // 超过 4 MiB 主包的真实站点目录（如 switch-lab）必须 fail；未超过的必须 pass —— 绝不把超限 warn 放过
    const expectedPass = independentSum.bytes <= 4194304;
    assert.equal(result.pass, expectedPass, `${id} (${independentSum.bytes} B) pass 判定不符`);
    assert.equal(result.exitCode, expectedPass ? 0 : 1);

    // 统计扩展名汇总之和与总字节守恒
    const extSum = result.breakdown.extensionSummary.reduce((s, e) => s + e.bytes, 0);
    assert.equal(extSum, independentSum.bytes);
    const top20Sum = result.breakdown.topFiles.reduce((s, f) => s + f.bytes, 0);
    assert.ok(top20Sum <= independentSum.bytes);

    measured.push({
      gameId: id,
      siteDir,
      bytes: independentSum.bytes,
      fileCount: independentSum.count,
      pass: result.pass,
      mainOverBy: result.actual.main.overBy,
      topFile: result.breakdown.topFiles[0] ? { path: result.breakdown.topFiles[0].path, bytes: result.breakdown.topFiles[0].bytes } : null,
      topExtensions: result.breakdown.extensionSummary.slice(0, 3).map((e) => ({ ext: e.ext, bytes: e.bytes, fileCount: e.fileCount })),
    });
  }

  assert.ok(measured.length >= 3, `expected at least 3 real game site directories under ${gamesRoot}, got ${measured.length}`);
  // 留档实测读数（测试输出 TAP 诊断，方便报告引用；不写入 reports/ 污染仓库）
  t.diagnostic(`real games site read-only smoke (${gamesRoot}): ${JSON.stringify(measured)}`);
});

test('⑦ simulated multi-subpackage wx directory (mix of .air1 IR, wasm, fonts, images, JS) end-to-end', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm85-sim-multi-wx-'));
  try {
    const subpackages = [
      { name: 'boxhead', root: 'games/boxhead/' },
      { name: 'clash-royale', root: 'games/clash-royale' },
      { name: 'standalone-mini', root: 'standalone', independent: true },
    ];
    const manifestText = `${JSON.stringify({ deviceOrientation: 'portrait', subpackages }, null, 2)}\n`;
    fs.writeFileSync(path.join(tmp, 'game.json'), manifestText, 'utf8');

    const mk = (rel, size) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const buf = Buffer.alloc(size, rel.charCodeAt(0) & 0x7f);
      fs.writeFileSync(full, buf);
    };

    mk('game.js', 380 * 1024);
    mk('shared/ir-runtime.js', 720 * 1024);
    mk('audit-wasm/audit_core.wasm', 733959);
    mk('games/boxhead/templates.air1', 1024 * 1024);
    mk('games/boxhead/scene.js', 96 * 1024);
    mk('games/clash-royale/templates.air1', 1200 * 1024);
    mk('games/clash-royale/icon.png', 64 * 1024);
    mk('standalone/launcher.js', 80 * 1024);
    mk('standalone/standalone.air1', 512 * 1024);
    mk('games-extra/unclaimed.js', 4096);

    const r = evaluateWxPackageSizes(inspectWxPackageDir(tmp));
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    const manifestBytes = Buffer.byteLength(manifestText, 'utf8');
    assert.equal(r.actual.mainBytes, 380 * 1024 + 720 * 1024 + 733959 + 4096 + manifestBytes);
    assert.equal(r.actual.subpackages.length, 2);
    assert.equal(r.actual.subpackages[0].root, 'games/boxhead');
    assert.equal(r.actual.subpackages[0].bytes, 1024 * 1024 + 96 * 1024);
    assert.equal(r.actual.subpackages[1].root, 'games/clash-royale');
    assert.equal(r.actual.subpackages[1].bytes, 1200 * 1024 + 64 * 1024);
    assert.equal(r.actual.independentSubpackages.length, 1);
    assert.equal(r.actual.independentSubpackages[0].bytes, 80 * 1024 + 512 * 1024);
    assert.equal(r.breakdown.air1.fileCount, 3);
    assert.equal(r.breakdown.air1.inMainCount, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
