import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseArgs,
  mainCli,
  buildChiefCliExamples,
  renderMarkdownReport,
  summarizeSuiteResults,
  summarizeSafetyResult,
  HELP_TEXT,
  ACTION_WHITELIST,
  DEFAULT_OUT_DIR,
} from '../../tools/safety-audit/run-safety-audit.mjs';
import { GAME_IDS } from '../../tools/safety-audit/trajectories.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(AUDIT_ROOT, 'tools', 'safety-audit', 'run-safety-audit.mjs');

test('parseArgs([]) 默认值完整且覆盖全部 9 款', () => {
  const cfg = parseArgs([]);
  assert.deepEqual(cfg.games, GAME_IDS);
  assert.equal(cfg.gamesExplicit, false);
  assert.equal(cfg.headless, true);
  assert.equal(cfg.help, false);
  assert.equal(cfg.out, DEFAULT_OUT_DIR);
  assert.ok(cfg.timeoutMs > 0);
  assert.equal(cfg.width, null);
  assert.equal(cfg.height, null);
});

test('parseArgs 参数齐全时正确解析（支持 --flag value 与 --flag=value）', () => {
  const cfg = parseArgs([
    '--games', 'boxhead,clash-royale, brick-breaker',
    '--root=D:/proj/lowpoly-game',
    '--url-base', 'http://127.0.0.1:8765',
    '--out', 'D:/proj/out/safety-check',
    '--executable-path', 'C:/Chrome/chrome.exe',
    '--typora-root', 'D:/proj/typora-wt-audit',
    '--playwright-root', 'D:/proj/typora-wt-audit',
    '--width', '1000',
    '--height=700',
    '--timeout', '30000',
    '--headed',
  ]);
  assert.deepEqual(cfg.games, ['boxhead', 'clash-royale', 'brick-breaker']);
  assert.equal(cfg.gamesExplicit, true);
  assert.equal(cfg.root, 'D:/proj/lowpoly-game');
  assert.equal(cfg.urlBase, 'http://127.0.0.1:8765');
  assert.equal(cfg.out, 'D:/proj/out/safety-check');
  assert.equal(cfg.executablePath, 'C:/Chrome/chrome.exe');
  assert.equal(cfg.typoraRoot, 'D:/proj/typora-wt-audit');
  assert.equal(cfg.playwrightRoot, 'D:/proj/typora-wt-audit');
  assert.equal(cfg.width, 1000);
  assert.equal(cfg.height, 700);
  assert.equal(cfg.timeoutMs, 30000);
  assert.equal(cfg.headless, false);
});

test('parseArgs: --games 校验未知游戏、去重保序，--games 子集模式保留 gamesExplicit=true', () => {
  const cfg = parseArgs(['--games', 'crossy-road,boxhead,crossy-road']);
  assert.deepEqual(cfg.games, ['crossy-road', 'boxhead']);
  assert.equal(cfg.gamesExplicit, true);
  assert.throws(() => parseArgs(['--games', 'boxhead,unknown-game']), /未知游戏 ID/);
  assert.throws(() => parseArgs(['--games', 'switch-lab']), /未知游戏 ID/);
  assert.throws(() => parseArgs(['--games', '']), /缺少取值|不能为空/);
});

test('parseArgs 负例：未知参数、缺值、非法数值一律抛错', () => {
  const badArgs = [
    ['--unknown-flag'],
    ['--unknown-flag=1'],
    ['positional-arg'],
    ['--games'],
    ['--root'],
    ['--out'],
    ['--url-base'],
    ['--url-base', 'ftp://127.0.0.1:21'],
    ['--url-base', 'not a url'],
    ['--timeout'],
    ['--timeout', '-1'],
    ['--timeout', '0'],
    ['--timeout', 'abc'],
    ['--width', '0'],
    ['--width', '-10'],
    ['--height', '99999'],
    ['--out', '--games'],
    ['--executable-path', '--help'],
    ['--games=--bad'],
  ];
  for (const argv of badArgs) {
    assert.throws(() => parseArgs(argv), undefined, `应抛错: ${JSON.stringify(argv)}`);
  }
});

test('parseArgs: --help / --help 混合参数返回帮助文本且 mainCli 返回 exit 0（不启动浏览器）', async () => {
  const cfg = parseArgs(['--help']);
  assert.equal(cfg.help, true);
  assert.ok(typeof HELP_TEXT === 'string' && HELP_TEXT.includes('9 款游戏'));
  assert.equal(cfg.helpText, HELP_TEXT);

  const cfg2 = parseArgs(['--games', 'boxhead', '--help']);
  assert.equal(cfg2.help, true);

  const code = await mainCli(['--help']);
  assert.equal(code, 0);
});

test('CLI 子进程冒烟：--help exit 0；未知参数 exit 1 且不启动浏览器/不写报告目录', () => {
  const helpRun = spawnSync(process.execPath, [CLI_PATH, '--help'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.ok(helpRun.stdout.includes('9 款游戏'));

  const badRun = spawnSync(process.execPath, [CLI_PATH, '--not-exist-flag'], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(badRun.status, 1);
  assert.ok(badRun.stderr.includes('参数错误'));
});

test('renderMarkdownReport 中文报告包含硬门口径、favicon console 单列、四源计数与 Chief 复跑命令', () => {
  const okBox = summarizeSafetyResult({
    id: 'boxhead',
    title: '盒子头 3D',
    pageErrors: [],
    crashes: [],
    windowErrorEvents: [],
    unhandledRejections: [],
    consoleErrors: [
      { message: 'Failed to load resource: 404', url: 'http://127.0.0.1/favicon.ico', favicon: true },
      { message: 'Failed to load resource: 404', url: 'http://127.0.0.1/favicon.ico', favicon: true },
    ],
    steps: [
      { name: 'goto', action: 'goto', ok: true, durationMs: 10, health: { textLength: 100, hasSizedCanvas: true } },
      { name: 'start', action: 'click', ok: true, durationMs: 20 },
    ],
    expectedSteps: 2,
    stepsCompleted: 2,
    durationMs: 200,
  });
  okBox.entryUrl = 'http://127.0.0.1:12345/boxhead/index.html';
  okBox.entryPath = 'site/index.html';
  okBox.viewport = { width: 390, height: 844 };

  const games = [okBox];
  const summary = summarizeSuiteResults(games, { expectedGameIds: ['boxhead'] });
  const md = renderMarkdownReport({
    schemaVersion: 'safety-audit/1',
    generatedAt: '2026-12-25T00:00:00.000Z',
    partialSelection: true,
    selectedGameIds: ['boxhead'],
    missingNineIds: GAME_IDS.filter((g) => g !== 'boxhead'),
    durationMs: 200,
    urlMode: 'builtin',
    serverOrigin: 'http://127.0.0.1:12345',
    environment: { playwrightVersion: '1.65.2', playwrightEntry: 'fake-path', browserVersion: 'Chrome/123' },
    summary,
    games,
    cliExamples: buildChiefCliExamples({ root: 'D:/lowpoly-game', outDir: 'D:/lowpoly-game/audit/out/safety-audit' }),
  });

  assert.ok(md.includes('9 款游戏 pageerror 安全巡检报告'));
  assert.ok(md.includes('consoleErrors'));
  assert.ok(md.includes('favicon'));
  assert.ok(md.includes('windowErrorEvents'));
  assert.ok(md.includes('unhandledRejections'));
  assert.ok(md.includes('AUDIT_PLAYWRIGHT_ROOT'));
  assert.ok(md.includes('D:/lowpoly-game/audit/out/safety-audit'));
  assert.ok(md.includes('N/A —— 本次为 --games 子集运行'));
  assert.equal(md.includes('\r'), false, 'renderMarkdownReport 输出纯 LF');
});

test('ACTION_WHITELIST 与任务书白名单精确一致', () => {
  assert.deepEqual([...ACTION_WHITELIST].sort(), [
    'click',
    'evaluateCheck',
    'goto',
    'keyDownUp',
    'mouseMove',
    'pressKey',
    'waitForSelector',
    'waitMs',
    'wheel',
  ]);
});

test('runSafetyAudit 支持注入假 chromium（不启动任何真实浏览器）端到端验证报告落盘与退出码语义', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-run-mock-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const lowpolyRoot = path.join(tmp, 'lowpoly');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(path.join(lowpolyRoot, 'games', 'boxhead', 'site'), { recursive: true });
  fs.writeFileSync(path.join(lowpolyRoot, 'games', 'boxhead', 'lowpoly.json'), JSON.stringify({ id: 'boxhead', title: '盒子头 3D', entry: 'game.html' }));
  fs.writeFileSync(path.join(lowpolyRoot, 'games', 'boxhead', 'site', 'index.html'), '<html><body>mock</body></html>');

  const { runSafetyAudit } = await import('../../tools/safety-audit/run-safety-audit.mjs');

  function makeMockBrowser(scenario) {
    return {
      version: () => 'MockChrome/0.0',
      async close() {},
      async newContext() {
        let initFn = null;
        let initArg = null;
        const listeners = {};
        const page = {
          viewportSize: () => ({ width: 390, height: 844 }),
          setDefaultTimeout() {},
          setDefaultNavigationTimeout() {},
          on(event, fn) { (listeners[event] || (listeners[event] = [])).push(fn); },
          async addInitScript(fn, arg) { initFn = fn; initArg = arg; },
          async goto() {},
          async waitForSelector() {},
          async click() {},
          async press() {},
          async waitForTimeout() {},
          keyboard: { async press() {}, async down() {}, async up() {} },
          mouse: { async move() {}, async wheel() {} },
          async waitForFunction() {},
          async evaluate(fn, arg) {
            if (fn === initFn) return { installed: true };
            if (fn.name === 'drainSafetyProbeInPage') {
              return {
                version: 'safety-probe/1',
                windowErrorEvents: scenario.windowErrors || [],
                windowErrorEventCount: (scenario.windowErrors || []).length,
                unhandledRejections: [],
                unhandledRejectionCount: 0,
                consoleErrors: scenario.pageConsole || [],
                consoleErrorCount: (scenario.pageConsole || []).length,
                consolePatched: true,
              };
            }
            if (fn.name === 'expectTextInPage') {
              return arg && arg.text ? String(scenario.bodyText || 'mock 操作说明 FLIPPY KNIFE Esc 暂停 玩法说明 选择难度 随机骰子 3D 皇室战争 打砖 水果').includes(arg.text) : true;
            }
            if (fn.name === 'healthSnapshotInPage') {
              return { bodyExists: true, textLength: 50, hasSizedCanvas: true, textSnippet: 'mock', canvasCount: 1 };
            }
            if (fn.name === 'boxheadInGameReadyInPage') return true;
            if (fn.name === 'runNamedCheckInPage') {
              const checkName = typeof arg === 'string' ? arg : (arg && (arg.name || arg.check));
              return { name: checkName || '', ok: true, detail: { mock: true }, message: '' };
            }
            throw new Error('mock page.evaluate 收到未预期函数: ' + (fn && fn.name));
          },
          url: () => 'http://127.0.0.1:1/boxhead/index.html',
        };
        return {
          async newPage() { return page; },
          async close() {},
        };
      },
    };
  }

  const passReport = await runSafetyAudit({
    games: ['boxhead'],
    root: lowpolyRoot,
    out: outDir,
    skipLockCheck: true,
    launchBrowser: async () => makeMockBrowser({}),
    log: false,
  });
  assert.equal(passReport.pass, true);
  assert.equal(passReport.m2m3HardGatePass, false, '--games 子集通过不能冒充 9 款 M2/M3 硬门达标');
  assert.equal(passReport.partialSelection, true);
  assert.equal(passReport.exitCode, 0);
  assert.equal(fs.existsSync(path.join(outDir, 'safety-audit-results.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'SAFETY-AUDIT-REPORT.md')), true);

  const fakeBody = { textLength: 50, hasSizedCanvas: true };
  assert.ok(fakeBody);

  // 非法 --out 指向 games 目录会被拒绝
  await assert.rejects(
    runSafetyAudit({
      games: ['boxhead'],
      root: lowpolyRoot,
      out: path.join(lowpolyRoot, 'games', 'boxhead', 'site', 'report'),
      skipLockCheck: true,
      launchBrowser: async () => makeMockBrowser({}),
      log: false,
    }),
    /拒绝把 --out 指向/,
  );
});
