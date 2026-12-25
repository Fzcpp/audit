import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  GAME_IDS,
  M3_MATRIX_CHECKS,
  buildM3GoNoGoTemplate,
  buildMatrix,
  renderMarkdownReport,
} from '../../tools/wx-package-gate/run-matrix.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('M276 M3 Go/No-Go 空矩阵模板：9 款逐款 × 10 检查项全部 pending/unverified，不填假结论', () => {
  const tpl = buildM3GoNoGoTemplate();
  assert.equal(tpl.schemaVersion, 'wx-m3-gonogo-template/1');
  assert.equal(tpl.overallVerdict, 'pending');
  assert.deepEqual(tpl.rows.map((r) => r.gameId).sort(), [...GAME_IDS].sort());
  assert.equal(tpl.checks.length, 10);
  assert.equal(M3_MATRIX_CHECKS.length, 10);
  // 检查项覆盖 docs/07 §8.3 必验清单的关键层级分工
  const byId = Object.fromEntries(tpl.checks.map((c) => [c.id, c]));
  assert.equal(byId['pkg-static-bytes'].requiredLayer, 'L1-static-bytes');
  assert.equal(byId['pkg-simulator-load'].requiredLayer, 'L3-simulator');
  assert.equal(byId['jsvm-globals'].requiredLayer, 'L4-real-device');
  assert.equal(byId['wasm-instantiate'].requiredLayer, 'L3-simulator');
  assert.equal(byId['webgl-matrix'].requiredLayer, 'L4-real-device');
  assert.equal(byId['font-text'].requiredLayer, 'L4-real-device');
  assert.equal(byId['capsule-avoidance'].requiredLayer, 'L4-real-device');

  for (const row of tpl.rows) {
    assert.equal(row.verdict, 'pending', `${row.gameId} 不得预填 Go/No-Go 结论`);
    assert.equal(row.checks.length, 10);
    for (const c of row.checks) {
      assert.equal(c.status, 'unverified', `${row.gameId}/${c.id} 必须恒为 unverified`);
      assert.equal(c.verdict, 'pending', `${row.gameId}/${c.id} 必须恒为 pending`);
      assert.equal(c.evidence, null, `${row.gameId}/${c.id} 不得预填证据`);
    }
  }
  assert.deepEqual(tpl.summary, { gamesRequested: 9, go: 0, noGo: 0, pending: 9 });

  // 子集构建：只渲染传入的游戏（工具页 switch-lab 不进逐款矩阵）
  const sub = buildM3GoNoGoTemplate(['sheep-sheep']);
  assert.equal(sub.rows.length, 1);
  assert.equal(sub.summary.pending, 1);
});

test('M276 run-matrix 输出 schema v2：rows 恒标 web 试算 kind，m3GoNoGoTemplate 内嵌且全 pending', () => {
  withTempDir('m276-matrix-v2-', (dir) => {
    const gamesRoot = path.join(dir, 'games');
    writeFile(path.join(gamesRoot, 'sheep-sheep', 'site', 'game.html'), '<!doctype html><title>s</title>');
    writeFile(path.join(gamesRoot, 'sheep-sheep', 'site', 'game.js'), Buffer.alloc(1024, 0x61));
    writeFile(path.join(gamesRoot, 'switch-lab', 'site', 'index.html'), '<!doctype html><title>lab</title>');

    const matrix = buildMatrix(gamesRoot);
    assert.equal(matrix.schemaVersion, 'wx-package-matrix/2');
    assert.match(matrix.scopeNote, /L1-static-bytes/);
    assert.match(matrix.scopeNote, /realCollectionStaticGate/);
    assert.equal(matrix.evidenceLayer, 'L1-static-web-site-trial');

    const sheep = matrix.rows.find((r) => r.gameId === 'sheep-sheep');
    assert.equal(sheep.kind, 'web-site-trial');
    assert.equal(sheep.status, 'measured');
    const lab = matrix.rows.find((r) => r.gameId === 'switch-lab');
    assert.equal(lab.kind, 'extra-tool-page-web-trial');

    assert.ok(matrix.m3GoNoGoTemplate, '矩阵必须内嵌 M3 空模板');
    assert.equal(matrix.m3GoNoGoTemplate.rows.length, 9);
    assert.equal(matrix.m3GoNoGoTemplate.rows.some((r) => r.gameId === 'switch-lab'), false);
    for (const row of matrix.m3GoNoGoTemplate.rows) {
      assert.equal(row.verdict, 'pending');
      assert.ok(row.checks.every((c) => c.status === 'unverified' && c.verdict === 'pending'));
    }

    const md = renderMarkdownReport(matrix);
    assert.match(md, /Web site 试算/);
    assert.match(md, /realCollectionStaticGate/);
    assert.match(md, /M3 逐款 Go\/No-Go 空矩阵模板/);
    assert.match(md, /pending/);
    assert.doesNotMatch(md, /真机已通过|真机 PASS|真机流畅/);
  });
});

test('M276 run-matrix CLI 端到端（临时 out）：落盘 JSON 含 M3 模板且 MD 含模板章节', () => {
  const auditDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  withTempDir('m276-matrix-cli-', (dir) => {
    const gamesRoot = path.join(dir, 'games');
    writeFile(path.join(gamesRoot, 'boxhead', 'site', 'game.html'), '<!doctype html><title>b</title>');
    const outDir = path.join(dir, 'out');
    const res = spawnSync(process.execPath, [
      path.join(auditDir, 'tools', 'wx-package-gate', 'run-matrix.mjs'),
      '--out', outDir,
    ], {
      cwd: auditDir,
      encoding: 'utf8',
      env: { ...process.env, AUDIT_GAMES_ROOT: gamesRoot },
    });
    assert.equal(res.status, 0, res.stderr);
    const matrix = JSON.parse(fs.readFileSync(path.join(outDir, 'wx-package-matrix.json'), 'utf8'));
    assert.equal(matrix.schemaVersion, 'wx-package-matrix/2');
    assert.equal(matrix.m3GoNoGoTemplate.rows.length, 9);
    const md = fs.readFileSync(path.join(outDir, 'WX-PACKAGE-MATRIX-REPORT.md'), 'utf8');
    assert.match(md, /M3 逐款 Go\/No-Go 空矩阵模板/);
  });
});
