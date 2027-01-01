import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GATE_SCHEMA,
  DEFAULT_GATE_THRESHOLDS,
  buildGateSummary,
} from '../../tools/visual-regression/checks.mjs';
import {
  parseArgs,
  parseViewports,
  isAuditReportsPath,
  resolveOutDir,
  resolveOriginalEntryRel,
  resolveAuditEntryRel,
} from '../../tools/visual-regression/main-screen-gate.mjs';

test('M494 K1 parseArgs 默认值：9 款游戏、双视口、--ci/--strict 默认关', () => {
  const args = parseArgs([]);
  assert.equal(args.games.length, 9);
  assert.deepEqual(args.games, [
    'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road',
    'clash-royale', 'flippy-knife', 'sheep-sheep', 'random-dice',
  ]);
  assert.deepEqual(args.viewports.map((v) => v.label), ['1280x800', '390x844']);
  assert.equal(args.ci, false);
  assert.equal(args.strict, false);
  assert.equal(args.allowDegradedSnapshot, false);
  assert.equal(args.siteRoot, null);
});

test('M494 K1b parseArgs：--key=value 与 --key value 双形式；未知参数/缺值 exit2 风格抛错', () => {
  const a = parseArgs(['--site-root=/tmp/site', '--games', 'boxhead,metro-dash', '--ci', '--strict']);
  assert.equal(a.siteRoot, '/tmp/site');
  assert.deepEqual(a.games, ['boxhead', 'metro-dash']);
  assert.equal(a.ci, true);
  assert.equal(a.strict, true);
  assert.throws(() => parseArgs(['--unknown-flag']), /未知参数/);
  assert.throws(() => parseArgs(['--site-root']), /缺少值/);
  assert.throws(() => parseArgs(['--games', 'box head']), /条目非法/);
});

test('M494 K1c parseViewports：格式错误抛错、重复去重', () => {
  assert.throws(() => parseViewports('1280*800'), /格式非法/);
  assert.throws(() => parseViewports(''), /不能为空/);
  assert.throws(() => parseViewports('0x800'), /尺寸非法/);
  const list = parseViewports('1280x800,390x844,1280x800');
  assert.deepEqual(list.map((v) => v.label), ['1280x800', '390x844']);
  assert.deepEqual(list[0], { width: 1280, height: 800, label: '1280x800' });
});

test('M494 K2 reports 路径守卫大小写不敏感（Reports/REPORTS 变体全拦，out 不误拦）', () => {
  const root = path.resolve(os.tmpdir(), 'audit-vr-test-root');
  assert.equal(isAuditReportsPath(path.join(root, 'reports', 'x'), root), true);
  assert.equal(isAuditReportsPath(path.join(root, 'Reports', 'x'), root), true);
  assert.equal(isAuditReportsPath(path.join(root, 'REPORTS', 'x'), root), true);
  assert.equal(isAuditReportsPath(path.join(root, 'out', 'visual-regression'), root), false);
  assert.equal(isAuditReportsPath(path.join(root, 'src', 'reports-allow'), root), false);
  assert.equal(isAuditReportsPath(path.resolve(os.tmpdir(), 'elsewhere'), root), false);
});

test('M494 K2b resolveOutDir：显式相对 --out 以 cwd 为基；默认落 audit/out/visual-regression', () => {
  const cwd = path.resolve(os.tmpdir(), 'audit-vr-cwd');
  assert.equal(resolveOutDir('rel-out', cwd), path.resolve(cwd, 'rel-out'));
  const def = resolveOutDir(null, cwd);
  const expectedDefault = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'out', 'visual-regression');
  assert.equal(def, expectedDefault, `默认 out 应为仓库根/out/visual-regression，实得 ${def}`);
  assert.equal(isAuditReportsPath(def), false);
});

test('M494 K3 原版入口解析：lowpoly.json entry 优先，缺失依次试 game.html/index.html', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-vr-site-'));
  try {
    const gameDir = path.join(tmp, 'games', 'demo-game');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryRel(tmp, 'demo-game'), 'games/demo-game/index.html');
    fs.writeFileSync(path.join(gameDir, 'game.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryRel(tmp, 'demo-game'), 'games/demo-game/game.html');
    fs.writeFileSync(path.join(gameDir, 'lowpoly.json'), JSON.stringify({ entry: 'main.html' }), 'utf8');
    assert.equal(resolveOriginalEntryRel(tmp, 'demo-game'), 'games/demo-game/main.html');
    assert.equal(resolveOriginalEntryRel(tmp, 'missing-game'), null);
    assert.equal(resolveAuditEntryRel('demo-game'), 'audit/demo-game/index.html');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M155 K4 deriveAir1TextEvidence：只认 renderedText，DOM/drawnTexts 不进入证据', async () => {
  const { deriveAir1TextEvidence } = await import('../../tools/visual-regression/air1.mjs');
  const strict = deriveAir1TextEvidence({
    renderedText: [{ text: '开始游戏', rect: [1, 2, 3, 4], source: 'webgl' }],
    drawnTexts: [{ text: '不应出现', rect: [0, 0, 1, 1] }],
    domTexts: [{ text: '不应出现2', rect: [0, 0, 1, 1], source: 'dom' }],
  });
  assert.equal(strict.snapshotLevel, 'renderedText');
  assert.equal(strict.degraded, false);
  assert.deepEqual(strict.renderedTexts.map((t) => t.text), ['开始游戏']);
  assert.equal(strict.webglTexts.length, 1);

  const fallback = deriveAir1TextEvidence({
    renderedText: null, drawnTexts: null,
    domTexts: [{ text: '皇室战争', rect: [0, 0, 100, 30], source: 'dom' }],
  });
  assert.equal(fallback.snapshotLevel, 'air1-renderedText-missing');
  assert.equal(fallback.degraded, true);
  assert.equal(fallback.emptyRenderedText, true);
  assert.equal(fallback.webglTexts.length, 0, 'DOM 文本不进入 AIR1 证据（无降级通道）');
});

test('M155 K4b deriveAir1TextEvidence：契约外 source 强制 webgl 并计入 unknownSourceCount', async () => {
  const { deriveAir1TextEvidence } = await import('../../tools/visual-regression/air1.mjs');
  const r = deriveAir1TextEvidence({
    renderedText: [{ text: '未知通道', rect: [0, 0, 10, 10], source: 'weird' }],
  });
  assert.equal(r.unknownSourceCount, 1);
  assert.equal(r.webglTexts.length, 1);
  assert.equal(r.renderedTexts[0].source, 'webgl');
});

test('M155 K5 浮标/掩码助手已退役：整页对拍恒无掩码（pixelMaskRects=[]）', async () => {
  const gate = await import('../../tools/visual-regression/main-screen-gate.mjs');
  assert.equal(gate.buildMaskRects, undefined);
  assert.equal(gate.buildUiPixelMaskRects, undefined);
  assert.equal(gate.AUDIT_BADGE_SIZE, undefined);
  assert.equal(gate.buildDiffMaskPng, undefined);
});

test('M494 K6 schema 与阈值导出常量钉住（报告 schema、初始阈值口径）', () => {
  assert.equal(GATE_SCHEMA, 'audit-main-screen-visual-gate/1');
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1Tolerance, 24);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1DiffRatioMax, 0.02);
  assert.equal(DEFAULT_GATE_THRESHOLDS.air1MeanAbsMax, 4);
  assert.equal(DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio, 1);
  assert.equal(DEFAULT_GATE_THRESHOLDS.overlapRatioMin, 0.25);
  assert.equal(Object.isFrozen(DEFAULT_GATE_THRESHOLDS), true, '阈值常量须冻结，防运行时篡改放宽');
});

test('M494 K7 报告汇总纯函数与 CLI summary 口径一致（空/degraded/全过三态）', () => {
  assert.equal(buildGateSummary([]).pass, false);
  const ok = buildGateSummary([{ pass: true, metrics: {} }]);
  assert.equal(ok.pass, true);
  assert.equal(ok.totalCases, 1);
  const degraded = buildGateSummary([{ pass: true, metrics: { degradedSnapshot: true } }]);
  assert.equal(degraded.pass, false);
  assert.equal(degraded.degradedCases, 1);
});
