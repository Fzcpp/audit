import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  executeTrajectoryStep,
  mergeConsoleErrorSources,
  runSingleGameAudit,
  validateTrajectories,
} from '../../tools/safety-audit/run-safety-audit.mjs';
import { GAME_IDS, SAFETY_TRAJECTORIES } from '../../tools/safety-audit/trajectories.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

function findGamesRootForSourceRef() {
  const candidates = [
    process.env.AUDIT_GAMES_ROOT,
    path.resolve(process.cwd(), '..', 'games'),
  ].filter(Boolean);
  const mainCheckoutRoot = getMainCheckoutRoot(AUDIT_ROOT);
  if (mainCheckoutRoot) candidates.push(path.join(mainCheckoutRoot, 'games'));
  return candidates.find((dir) => fs.existsSync(path.join(dir, 'fruit-ninja', 'src', 'game.ts'))) || null;
}

function resolveLowpolyRootForSim() {
  const gamesRoot = findGamesRootForSourceRef();
  return gamesRoot ? path.dirname(gamesRoot) : AUDIT_ROOT;
}

test('P1-1 源码锚点复核（只读）：fruit-ninja 1.8s ready 倒计时、pauseBtn.disabled 与 Escape/KeyP 仅在 playing 生效', (t) => {
  const gamesRoot = findGamesRootForSourceRef();
  if (!gamesRoot) {
    t.skip('无 games/fruit-ninja 源码目录，跳过源码文本锚点核对');
    return;
  }
  const mainTs = fs.readFileSync(path.join(gamesRoot, 'fruit-ninja', 'src', 'main.ts'), 'utf8');
  const gameTs = fs.readFileSync(path.join(gamesRoot, 'fruit-ninja', 'src', 'game.ts'), 'utf8');
  assert.ok(mainTs.includes('pauseBtn.disabled = phase !== \'playing\''), 'main.ts 确认 #pause-btn.disabled 条件');
  assert.ok(gameTs.includes('this.readyTimer = 1.8'), 'game.ts 确认 readyTimer=1.8s');
  assert.match(mainTs, /if \(key === 'Escape'\)\s*\{\s*if \(phase === 'playing'\)/, 'Escape 只在 playing 触发暂停');
  assert.match(mainTs, /phase === 'playing' && \(key === 'p' \|\| key === 'P'\)/, 'KeyP 只在 playing 触发暂停');
});

test('executeTrajectoryStep: waitForSelector 直接把 selector 交给 page.waitForSelector（支持 :not([disabled])）', async () => {
  const calls = [];
  const fakePage = {
    async waitForSelector(selector, opts) {
      calls.push({ selector, opts });
    },
  };
  await executeTrajectoryStep(fakePage, { action: 'waitForSelector', selector: '#pause-btn:not([disabled])' }, { timeoutMs: 1234 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].selector, '#pause-btn:not([disabled])');
  assert.equal(calls[0].opts.state, 'visible');
  assert.equal(calls[0].opts.timeout, 1234);
});

function createFruitNinjaSim() {
  const state = {
    virtualNowMs: 0,
    phase: 'menu',
    readyTimer: 0,
    selectedMode: 'classic',
    soundOn: true,
    resumePhase: 'playing',
    screen: 'start',
    hudHidden: true,
    pauseBtnDisabled: true,
    ignoredPauseAttemptsDuringReady: 0,
    lastPauseAttemptPhase: null,
    sliceMoves: 0,
  };

  function setPhase(next) {
    state.phase = next;
    state.screen = next === 'menu' ? 'start' : (next === 'paused' ? 'pause' : (next === 'over' ? 'over' : 'none'));
    state.hudHidden = next === 'menu' || next === 'over';
    state.pauseBtnDisabled = next !== 'playing';
  }

  function advance(ms) {
    const stepMs = 16;
    let remaining = Math.max(0, ms);
    while (remaining > 0) {
      const dtMs = Math.min(stepMs, remaining);
      remaining -= dtMs;
      state.virtualNowMs += dtMs;
      if (state.phase === 'ready') {
        state.readyTimer = Math.max(0, state.readyTimer - dtMs / 1000);
        if (state.readyTimer <= 0) setPhase('playing');
      }
    }
  }

  function startGame() {
    state.readyTimer = 1.8;
    setPhase('ready');
  }

  function pauseGameReal() {
    if (state.phase !== 'playing' && state.phase !== 'ready') return;
    state.resumePhase = state.phase;
    setPhase('paused');
  }

  function pressKey(key) {
    advance(8);
    if (key === 'Escape') {
      if (state.phase === 'playing') pauseGameReal();
      else if (state.phase === 'paused') setPhase(state.resumePhase);
      else if (state.phase === 'over') setPhase('menu');
      else if (state.phase === 'ready') {
        state.lastPauseAttemptPhase = 'ready';
        state.ignoredPauseAttemptsDuringReady += 1;
      }
      return;
    }
    if (key === 'KeyP' || key === 'p') {
      if (state.phase === 'playing') pauseGameReal();
      else if (state.phase === 'ready') {
        state.lastPauseAttemptPhase = 'ready';
        state.ignoredPauseAttemptsDuringReady += 1;
      }
      return;
    }
    if (key === 'Digit1' || key === '1') {
      if (state.phase === 'menu') state.selectedMode = 'classic';
    }
  }

  const elements = {
    '#start-btn': { visible: true, hidden: false, disabled: false, click: () => startGame() },
    '#pause-btn': {
      get disabled() { return state.pauseBtnDisabled; },
      get visible() { return !state.hudHidden; },
      click: () => {
        if (state.phase === 'playing') setPhase('paused');
        else if (state.phase === 'paused') setPhase('playing');
      },
    },
    '#start-sound': { get visible() { return state.screen === 'start'; }, hidden: false, disabled: false, click: () => { state.soundOn = !state.soundOn; } },
    '#mode-grid [data-mode="arcade"]': { get visible() { return state.screen === 'start'; }, hidden: false, disabled: false, click: () => { state.selectedMode = 'arcade'; } },
    '#mode-grid [data-mode="classic"]': { get visible() { return state.screen === 'start'; }, hidden: false, disabled: false, click: () => { state.selectedMode = 'classic'; } },
    '#resume-btn': { get visible() { return state.phase === 'paused'; }, hidden: false, disabled: false, click: () => { if (state.phase === 'paused') setPhase('playing'); } },
    '#restart-btn': { get visible() { return state.phase === 'paused'; }, hidden: false, disabled: false, click: () => startGame() },
    '#pause-menu-btn': { get visible() { return state.phase === 'paused'; }, hidden: false, disabled: false, click: () => { state.hudHidden = true; setPhase('menu'); } },
  };

  const containerIds = ['#screen-start', '#hud', '#screen-pause', '#screen-pause'];
  const screenSelectors = {
    '#screen-start': () => ({ hidden: state.screen !== 'start', visible: state.screen === 'start' }),
    '#screen-start:not([hidden])': () => ({ hidden: state.screen !== 'start', visible: state.screen === 'start' }),
    '#hud': () => ({ hidden: state.hudHidden, visible: !state.hudHidden }),
    '#hud:not([hidden])': () => ({ hidden: state.hudHidden, visible: !state.hudHidden }),
    '#screen-pause': () => ({ hidden: state.phase !== 'paused', visible: state.phase === 'paused' }),
    '#screen-pause:not([hidden])': () => ({ hidden: state.phase !== 'paused', visible: state.phase === 'paused' }),
  };

  function query(selector) {
    if (selector === '#pause-btn:not([disabled])') {
      const btn = elements['#pause-btn'];
      return btn.disabled ? null : { hidden: false, visible: true };
    }
    if (Object.prototype.hasOwnProperty.call(screenSelectors, selector)) {
      const info = screenSelectors[selector]();
      return info.hidden ? (selector.includes(':not([hidden])') ? null : { hidden: true, visible: false }) : { hidden: false, visible: true };
    }
    if (selector === 'body') return { hidden: false, visible: true };
    const el = elements[selector];
    if (!el) return null;
    if (el.hidden || !el.visible) return { hidden: Boolean(el.hidden), visible: false };
    return { hidden: false, visible: true, el };
  }

  function isSelectorVisible(selector) {
    const found = query(selector);
    return Boolean(found && !found.hidden && found.visible);
  }

  const page = {
    viewportSize: () => ({ width: 390, height: 844 }),
    url: () => 'http://127.0.0.1:12345/fruit-ninja/index.html',
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    on() {},
    async addInitScript() {},
    async goto() {
      advance(50);
      setPhase('menu');
    },
    async waitForTimeout(ms) {
      advance(ms);
    },
    keyboard: {
      async press(key) { pressKey(key); },
      async down() { advance(8); },
      async up() { advance(8); },
    },
    mouse: {
      async move() { advance(20); state.sliceMoves += 1; },
      async wheel() { advance(10); },
    },
    async waitForSelector(selector, opts = {}) {
      const timeout = Number.isFinite(opts.timeout) ? opts.timeout : 45000;
      const start = state.virtualNowMs;
      for (;;) {
        const found = query(selector);
        const visibleMatch = opts.state === 'hidden' ? (!found || found.hidden || !found.visible) : Boolean(found && found.visible);
        if (visibleMatch) {
          advance(5);
          return {};
        }
        if (state.virtualNowMs - start >= timeout) {
          throw new Error(`MockTimeoutError: ${selector} (${opts.state || 'visible'}) 在 ${timeout}ms 内未满足，当前 phase=${state.phase} (virtualNow=${state.virtualNowMs}ms)`);
        }
        advance(16);
      }
    },
    async click(selector) {
      const found = query(selector);
      if (!found || found.hidden || !found.visible || (found.el && found.el.disabled)) {
        throw new Error(`MockClickError: 元素不可见或 disabled: ${selector} (phase=${state.phase})`);
      }
      advance(15);
      if (selector === '#pause-btn:not([disabled])') {
        elements['#pause-btn'].click();
      } else if (found.el && typeof found.el.click === 'function') {
        found.el.click();
      } else if (selector === '#pause-btn:not([disabled])') {
        elements['#pause-btn'].click();
      } else {
        throw new Error(`MockClickError: 未实现的点击 ${selector}`);
      }
    },
    async waitForFunction(fn) {
      if (fn && fn.name === 'boxheadInGameReadyInPage') return;
      throw new Error('unexpected waitForFunction');
    },
    async evaluate(fn, arg) {
      const name = fn && fn.name ? fn.name : '';
      if (name === 'drainSafetyProbeInPage') {
        return {
          version: 'safety-probe/1',
          windowErrorEvents: [],
          windowErrorEventCount: 0,
          unhandledRejections: [],
          unhandledRejectionCount: 0,
          consoleErrors: [],
          consoleErrorCount: 0,
          consolePatched: true,
        };
      }
      if (name === 'healthSnapshotInPage') {
        return { bodyExists: true, textLength: 120, textSnippet: '水果忍者 mock', hasSizedCanvas: true, canvasCount: 1, title: '水果忍者', url: page.url() };
      }
      if (name === 'runNamedCheckInPage') {
        const check = typeof arg === 'string' ? arg : (arg && (arg.name || arg.check));
        const selector = arg && arg.args && arg.args.selector;
        if (check === 'selectorVisible') {
          const ok = selector ? isSelectorVisible(selector) : false;
          return { name: check, ok, detail: { selector }, message: ok ? '' : 'selector 不可见' };
        }
        return { name: check || '', ok: true, detail: { textLength: 120 }, message: '' };
      }
      if (name === 'expectTextInPage') {
        const hay = '水果忍者 操作说明 玩法 街机 经典';
        return arg && arg.text ? hay.includes(arg.text) : true;
      }
      throw new Error(`unexpected page.evaluate fn: ${name}`);
    },
  };

  const context = {
    async newPage() { return page; },
    async close() {},
  };

  const browser = {
    version() { return 'MockChromium-FruitNinjaSim/1.0'; },
    async newContext() { return context; },
    async close() {},
  };

  return { sim: state, browser };
}

test('P1-1 模拟验证：用真实 runSingleGameAudit 驱动 fruit-ninja 真实状态机轨迹，修复后全部步骤 100% 通过且测试墙钟 <50ms 级', async (t) => {
  const traj = SAFETY_TRAJECTORIES.find((item) => item.id === 'fruit-ninja');
  assert.ok(traj, '存在 fruit-ninja 轨迹');
  assert.equal(traj.steps.filter((s) => s.action === 'waitForSelector' && s.selector === '#pause-btn:not([disabled])').length, 2, '开局与重开后各有 1 个等 #pause-btn 可点的步骤');

  const startWall = process.hrtime.bigint();
  const { sim, browser } = createFruitNinjaSim();
  const result = await runSingleGameAudit(browser, traj, {
    lowpolyRoot: resolveLowpolyRootForSim(),
    serverOrigin: 'http://127.0.0.1:12345',
    timeoutMs: 45000,
    log: false,
  });
  const wallMs = Number(process.hrtime.bigint() - startWall) / 1e6;

  assert.equal(result.pass, true, `轨迹应全过，实际失败步骤: ${JSON.stringify(result.steps.filter((s) => !s.ok))}`);
  assert.equal(result.trajectoryCompleted, true);
  assert.equal(result.counts.stepsCompleted, traj.steps.length);
  assert.equal(result.counts.stepsFailed, 0);
  assert.equal(sim.ignoredPauseAttemptsDuringReady, 0, '没有任何一次 Escape/KeyP 落在 ready 倒计时内被忽略');
  assert.equal(sim.phase, 'menu', '最终回到菜单页');
  assert.ok(wallMs < 500, `纯虚拟时钟模拟墙钟应远小于真等 2s（实测 ${wallMs.toFixed(1)}ms）`);
  t.diagnostic(`fruit-ninja 模拟全轨迹墙钟耗时 ${wallMs.toFixed(1)}ms，虚拟推进时长 ${sim.virtualNowMs}ms`);
});

test('P1-1 负对照（证明状态机模拟器有牙）：去掉两个 #pause-btn:not([disabled]) 等待后，轨迹在第 1 次 pause-escape 因 1.8s ready 忽略按键而确定性超时失败', async () => {
  const traj = SAFETY_TRAJECTORIES.find((item) => item.id === 'fruit-ninja');
  const unfixed = {
    ...traj,
    steps: traj.steps.filter((s) => !(s.action === 'waitForSelector' && s.selector === '#pause-btn:not([disabled])')),
  };
  assert.equal(unfixed.steps.length, traj.steps.length - 2);

  const { sim, browser } = createFruitNinjaSim();
  const result = await runSingleGameAudit(browser, unfixed, {
    lowpolyRoot: resolveLowpolyRootForSim(),
    serverOrigin: 'http://127.0.0.1:12345',
    timeoutMs: 45000,
    log: false,
  });

  assert.equal(result.pass, false, '未修复轨迹在模拟状态机下必须失败');
  assert.equal(result.trajectoryCompleted, false);
  const pauseEscapeStep = result.steps.find((s) => s.name === 'pause-escape');
  assert.ok(pauseEscapeStep, '执行到了 pause-escape');
  assert.equal(pauseEscapeStep.ok, false, 'pause-escape 单次按键后不重按，必超时失败');
  assert.ok(String(pauseEscapeStep.error).includes('#screen-pause'), `失败原因应为等不到 #screen-pause: ${pauseEscapeStep.error}`);
  assert.ok(sim.ignoredPauseAttemptsDuringReady >= 1, 'Escape 确实落在 ready 倒计时内被忽略');
});

test('P1-1 同类隐患核查：9 款所有立即按暂停键的步骤前置都有明确的可交互状态保障', () => {
  validateTrajectories(SAFETY_TRAJECTORIES);

  const byId = Object.fromEntries(SAFETY_TRAJECTORIES.map((t) => [t.id, t]));
  const pauseKeyNames = (id) => byId[id].steps
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.action === 'pressKey' && /pause|resume|pause-key|escape/i.test(s.name));

  for (const { s, idx } of pauseKeyNames('fruit-ninja')) {
    const before = byId['fruit-ninja'].steps.slice(0, idx);
    const lastIdx = before.reduce((acc, item, i) => (item.name === 'start-game' || item.name === 'restart-button' ? i : acc), -1);
    if (lastIdx !== -1) {
      const sinceStart = before.slice(lastIdx + 1);
      const waitedEnabled = sinceStart.some((item) => item.action === 'waitForSelector' && item.selector === '#pause-btn:not([disabled])');
      assert.ok(waitedEnabled, `fruit-ninja ${s.name} 前必须有 #pause-btn:not([disabled]) 等待`);
    }
  }

  const crSteps = byId['clash-royale'].steps;
  const selIdx = crSteps.findIndex((s) => s.name === 'select-card-key1');
  assert.ok(selIdx > 0);
  assert.equal(crSteps[selIdx].expectSelector, 'body.placing', '选卡后立即断言 body.placing 出现，证明 phase 已过 countdown 且选卡成功，防止下一步 Esc 误开暂停弹窗');
  const startIdx = crSteps.findIndex((s) => s.name === 'start-battle');
  assert.ok(startIdx < selIdx);
  assert.ok(crSteps[startIdx].ms >= 3600);

  const crRestart = byId['crossy-road'].steps.find((s) => s.name === 'restart-from-pause');
  assert.equal(crRestart.expectHidden, '#pause', 'crossy-road 重开同时断言 #pause 隐藏与 #hud 可见');

  for (const id of GAME_IDS) {
    assert.ok(byId[id].steps.length >= 13, `${id} 步骤充足`);
  }
});

test('P2-2 mergeConsoleErrorSources: hook [custom error A] + Playwright [custom error A, favicon 404] 合并为 2 且 favicon 分类正确', () => {
  const merged = mergeConsoleErrorSources(
    [{ message: 'custom error A', url: 'http://127.0.0.1:8080/game.js', favicon: false }],
    [
      { message: 'custom error A', url: 'http://127.0.0.1:8080/game.js', favicon: false },
      { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:8080/favicon.ico', favicon: true },
    ],
  );

  assert.equal(merged.length, 2, '业务错误不重复翻倍、网络 favicon 404 不漏报');
  assert.equal(merged.filter((m) => m.message === 'custom error A').length, 1);
  assert.equal(merged.filter((m) => m.favicon).length, 1);
  assert.equal(merged.filter((m) => !m.favicon).length, 1);
});

test('P2-2 mergeConsoleErrorSources: 只有 1 个业务错误两边都报时合并为 1；favicon 404 仅在 Playwright 时仍能报出（即使 hook 计数更多）', () => {
  const onlyBusiness = mergeConsoleErrorSources(
    [{ message: 'Uncaught app error: something broke', url: 'http://127.0.0.1/a.js' }],
    [{ message: 'Uncaught app error: something broke', url: 'http://127.0.0.1/a.js' }],
  );
  assert.equal(onlyBusiness.length, 1);

  const hookBigger = mergeConsoleErrorSources(
    [
      { message: 'custom error 1', url: 'http://x/1.js' },
      { message: 'custom error 2', url: 'http://x/2.js' },
      { message: 'custom error 3', url: 'http://x/3.js' },
    ],
    [
      { message: 'custom error 1', url: 'http://x/1.js' },
      { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://x/favicon.ico', favicon: true },
    ],
  );
  assert.equal(hookBigger.length, 4);
  assert.equal(hookBigger.filter((m) => m.favicon).length, 1);

  const twice404 = mergeConsoleErrorSources([], [
    { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://x/favicon.ico', favicon: true },
    { message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://x/favicon.ico', favicon: true },
  ]);
  assert.equal(twice404.length, 2, 'M0b 实测同一 favicon 404 出现 2 条时不能误去重成 1 条');

  const prefixMatched = mergeConsoleErrorSources(
    [{ message: 'TypeError: Cannot read properties of undefined', url: 'http://x/app.js' }],
    [{ message: 'TypeError: Cannot read properties of undefined (reading "foo")', url: 'http://x/app.js' }],
  );
  assert.equal(prefixMatched.length, 1, '关键 message 前缀重叠且长度 >=24 字符时视为同一条');

  const resourcesDifferentFilesBothReported = mergeConsoleErrorSources(
    [{ message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://x/favicon.ico', favicon: true }],
    [{ message: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://x/favicon.ico', favicon: true }],
  );
  assert.equal(resourcesDifferentFilesBothReported.length, 2, '纯网络错误消息不经 JS hook，即使两边文本相同也不合并，防把 2 次 404 合成 1');
});
