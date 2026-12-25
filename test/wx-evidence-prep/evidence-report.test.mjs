import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  buildEvidenceChecklist,
  buildEvidenceGapChecklist,
  formatEvidenceChecklistMarkdown,
  summarizeEvidenceGaps,
} from '../../tools/wx-evidence-prep/evidence-report.mjs';
import {
  enumerateWxApiSurface,
  auditWxStubCompleteness,
} from '../../tools/wx-evidence-prep/wx-env-audit.mjs';
import { auditGameCapsuleOverlap } from '../../tools/wx-evidence-prep/capsule-audit.mjs';
import { GAME_IDS, parseCheckWxEvidenceArgs, resolveGamesRoot } from '../../tools/wx-evidence-prep/check-wx-evidence.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(new URL('../../tools/wx-evidence-prep/check-wx-evidence.mjs', import.meta.url)));
const AUDIT_ROOT = path.resolve(TOOL_DIR, '../..');

test('证据缺口清单：12 项，四层（L1/L3/L4）覆盖，状态枚举合法', () => {
  const gaps = buildEvidenceGapChecklist();
  assert.equal(gaps.length, 12);
  const summary = summarizeEvidenceGaps(gaps);
  assert.equal(summary.total, 12);
  assert.ok(summary.realDevicePendingCount >= 5);
  assert.ok(summary.simulatorPendingCount >= 3);
  assert.ok(summary.coveredCount >= 2);
  const ids = new Set(gaps.map((g) => g.id));
  assert.equal(ids.size, gaps.length, '缺口编号不得重复');
  for (const g of gaps) {
    assert.ok(['L1-mock-verifiable', 'L3-simulator-needed', 'L4-real-device-only'].includes(g.layer), `${g.id} layer`);
    assert.ok(['covered-by-existing-tool', 'pending-real-device-verify', 'pending-simulator-verify'].includes(g.status), `${g.id} status`);
    assert.ok(g.detail.length > 30, `${g.id} detail 非空`);
    assert.ok(g.refs.length >= 1, `${g.id} refs 非空`);
  }
  // 关键主题必须出现（mission 点名的四类真机证据）
  const topics = gaps.map((g) => g.topic).join(' ');
  assert.match(topics, /getSystemInfoSync/);
  assert.match(topics, /胶囊/);
  assert.match(topics, /WebGL2/);
  assert.match(topics, /字体加载时序/);
});

test('报告组装：counts 与各分项一致，Markdown 确定性（同输入同输出）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-evidence-report-'));
  try {
    const srcDir = path.join(root, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'game.mjs'), 'wx.createCanvas();\nwx.customUnstubbedApi();\n', 'utf8');
    const enumeration = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: srcDir }]);
    const completeness = auditWxStubCompleteness(enumeration);
    const capsuleAudits = [
      auditGameCapsuleOverlap('demo-game', path.join(root, 'missing-site')),
    ];
    const report = buildEvidenceChecklist({
      enumeration,
      completeness,
      capsuleAudits,
      gamesRootLabel: 'games',
      generatedAt: '2026-12-25T00:00:00.000Z',
    });
    assert.equal(report.schemaVersion, 'wx-evidence-prep/2');
    assert.equal(report.counts.apiEntries, enumeration.apiCount);
    assert.equal(report.counts.stubMissingCount, completeness.missingCount);
    assert.ok(report.counts.stubMissingCount >= 2, '桩缺失计数应非零（audit 无真 stub 时）');
    assert.equal(report.counts.capsulePendingGames, 1);
    assert.equal(report.gapSummary.realDevicePendingCount + report.gapSummary.simulatorPendingCount + report.gapSummary.coveredCount, report.counts.evidenceGapItems);

    const md1 = formatEvidenceChecklistMarkdown(report);
    const md2 = formatEvidenceChecklistMarkdown(report);
    assert.equal(md1, md2);
    assert.match(md1, /pending-real-device-verify/);
    assert.match(md1, /四层证据缺口清单/);
    assert.match(md1, /胶囊避让静态审计/);
    assert.doesNotMatch(md1, /真机已通过|真机 PASS|真机流畅/, '离线报告不得冒称真机结论');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 参数解析：未知参数拒绝，--out/--games-root 支持 = 与空格两种写法', () => {
  assert.deepEqual(parseCheckWxEvidenceArgs([]), { out: null, gamesRoot: null, realCollectionDir: null, help: false });
  assert.deepEqual(
    parseCheckWxEvidenceArgs(['--out', 'out-dir', '--games-root=D:/games']),
    { out: 'out-dir', gamesRoot: 'D:/games', realCollectionDir: null, help: false },
  );
  assert.throws(() => parseCheckWxEvidenceArgs(['--bogus']), /未知参数/);
  assert.throws(() => parseCheckWxEvidenceArgs(['--out']), /缺少有效取值/);
  assert.equal(parseCheckWxEvidenceArgs(['--help']).help, true);
});

test('games root 解析优先级：CLI > AUDIT_GAMES_ROOT > sibling（worktree sibling 无产物时回退主检出 games）', () => {
  assert.equal(resolveGamesRoot('D:/explicit', { AUDIT_GAMES_ROOT: 'D:/env' }).source, 'cli');
  assert.equal(resolveGamesRoot('D:/explicit', {}).dir, path.resolve('D:/explicit'));
  assert.equal(resolveGamesRoot(null, { AUDIT_GAMES_ROOT: 'D:/env-games' }).source, 'env AUDIT_GAMES_ROOT');
  const resolved = resolveGamesRoot(null, {});
  // Tower worktree 下 sibling ../games 的子模块目录为空时，M215 起回退 git-common-dir 主检出 games（只读）；
  // 主检出缺产物时仍保留 sibling ../games 并标 pending（不伪造产物）。
  assert.ok(resolved.source === 'sibling ../games' || resolved.source.includes('git-common-dir'), resolved.source);
  assert.ok(path.basename(resolved.dir) === 'games' || resolved.dir.endsWith('games'));
});

test('GAME_IDS 为 9 款游戏（与总站 games/ 子模块一一对应）', () => {
  assert.deepEqual([...GAME_IDS].sort(), [
    'boxhead', 'brick-breaker', 'clash-royale', 'crossy-road', 'flippy-knife',
    'fruit-ninja', 'metro-dash', 'random-dice', 'sheep-sheep',
  ]);
});

test('CLI 端到端：临时 out 目录落盘 JSON+MD，JSON 可解析且 counts 一致', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-evidence-cli-'));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(TOOL_DIR, 'check-wx-evidence.mjs'), '--out', outDir],
      { cwd: AUDIT_ROOT, encoding: 'utf8' },
    );
    assert.equal(result.status, 0, `CLI 应成功，stderr: ${result.stderr}`);
    const jsonPath = path.join(outDir, 'wx-evidence-checklist.json');
    const mdPath = path.join(outDir, 'wx-evidence-checklist.md');
    assert.ok(fs.existsSync(jsonPath));
    assert.ok(fs.existsSync(mdPath));
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.schemaVersion, 'wx-evidence-prep/2');
    assert.equal(report.counts.evidenceGapItems, 12);
    assert.equal(report.capsuleAudits.length, 9);
    assert.equal(report.wxApiAudit.scannedFileCount > 0, true, '应扫到 audit/src+crates 文件');
    const md = fs.readFileSync(mdPath, 'utf8');
    assert.match(md, /WX 胶囊与渲染层证据准备清单/);
    assert.doesNotMatch(md, /真机已通过|真机 PASS/, '报告不得冒称真机结论');
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
