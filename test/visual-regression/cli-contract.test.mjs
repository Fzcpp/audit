import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  mergeAuditSnapshot,
  buildMaskRects,
  AUDIT_BADGE_SIZE,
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
  const expectedDefault = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '')), '..', '..', 'out', 'visual-regression');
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

test('M494 K4 mergeAuditSnapshot 级序：renderedText > drawnTexts > DOM 降级', () => {
  const strict = mergeAuditSnapshot({
    renderedText: [{ text: '开始游戏', rect: [1, 2, 3, 4], source: 'webgl' }],
    drawnTexts: [{ text: '不应出现', rect: [0, 0, 1, 1] }],
    domTexts: [{ text: '不应出现2', rect: [0, 0, 1, 1], source: 'dom' }],
  });
  assert.equal(strict.level, 'renderedText');
  assert.equal(strict.degraded, false);
  assert.deepEqual(strict.renderedTexts.map((t) => t.text), ['开始游戏']);
  assert.equal(strict.webglTexts.length, 1);

  const drawn = mergeAuditSnapshot({
    renderedText: null,
    drawnTexts: [{ text: 'label', rect: [0, 0, 10, 10] }],
  });
  assert.equal(drawn.level, 'drawnTexts');
  assert.equal(drawn.degraded, false);
  assert.equal(drawn.webglTexts[0].source, 'webgl', 'drawnTexts 缺省按 webgl 进编造拦截');

  const fallback = mergeAuditSnapshot({
    renderedText: null,
    drawnTexts: null,
    domTexts: [{ text: '皇室战争', rect: [0, 0, 100, 30], source: 'dom' }],
  });
  assert.equal(fallback.level, 'dom-fallback');
  assert.equal(fallback.degraded, true);
  assert.equal(fallback.webglTexts.length, 0, 'DOM 回退文本不进编造拦截（无 WebGL 证据不猜）');
});

test('M494 K4b mergeAuditSnapshot：契约外 source 标 unknown 并计入 webgl 拦截面（fail-closed 方向）', () => {
  const r = mergeAuditSnapshot({
    renderedText: [{ text: '未知通道', rect: [0, 0, 10, 10], source: 'weird' }],
  });
  assert.equal(r.unknownSourceCount, 1);
  assert.equal(r.webglTexts.length, 1);
});

test('M494 K5 浮标掩码恒在右下角 220x36，且 canvas rect 两式归一', () => {
  const rects = buildMaskRects([{ x: 10, y: 20, w: 300, h: 200 }, [50, 50, 60, 60]], 1280, 800);
  assert.equal(rects.length, 3);
  assert.deepEqual(rects[0], { x: 10, y: 20, w: 300, h: 200 });
  assert.deepEqual(rects[1], { x: 50, y: 50, w: 60, h: 60 });
  assert.deepEqual(rects[2], {
    x: 1280 - AUDIT_BADGE_SIZE.width,
    y: 800 - AUDIT_BADGE_SIZE.height,
    w: AUDIT_BADGE_SIZE.width,
    h: AUDIT_BADGE_SIZE.height,
  });
});

test('M494 K6 schema 与阈值导出常量钉住（报告 schema、初始阈值口径）', () => {
  assert.equal(GATE_SCHEMA, 'audit-main-screen-visual-gate/1');
  assert.equal(DEFAULT_GATE_THRESHOLDS.recallMin, 0.98);
  assert.equal(DEFAULT_GATE_THRESHOLDS.paintRatioMax, 0.08);
  assert.equal(DEFAULT_GATE_THRESHOLDS.blobMaxPixels, 2500);
  assert.equal(DEFAULT_GATE_THRESHOLDS.pixelAbsDiffThreshold, 16);
  assert.equal(DEFAULT_GATE_THRESHOLDS.comparableAreaMinRatio, 0.15);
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
