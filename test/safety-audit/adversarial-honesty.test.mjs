import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseArgs,
  validateOutDir,
  summarizeSafetyResult,
  summarizeSuiteResults,
  runSafetyAudit,
  renderMarkdownReport,
  AUDIT_ROOT,
  DEFAULT_REPO_ROOT,
} from '../../tools/safety-audit/run-safety-audit.mjs';
import { GAME_IDS, SAFETY_TRAJECTORIES } from '../../tools/safety-audit/trajectories.mjs';

function passingSteps(count = 6) {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    name: `s${i}`,
    action: i === 0 ? 'goto' : 'click',
    ok: true,
    durationMs: 12,
  }));
}

function genuinePass(id) {
  return summarizeSafetyResult({
    id,
    title: id,
    pageErrors: [],
    crashes: [],
    consoleErrors: [],
    steps: passingSteps(6),
    expectedSteps: 6,
    stepsCompleted: 6,
    durationMs: 100,
  });
}

test('对抗回归 A1：--help 文档别名 -h 必须可用且与帮助文本一致', () => {
  const cfg = parseArgs(['-h']);
  assert.equal(cfg.help, true, '-h 应等价于 --help（HELP_TEXT 已声明 --help, -h）');
});

test('对抗回归 A2：summarizeSuiteResults 不信任自报 pass=true（伪造对象与缺 counts 必须判 fail）', () => {
  const forgedWithCounts = GAME_IDS.map((id) => ({ id, pass: true, counts: {}, reasons: [] }));
  const s1 = summarizeSuiteResults(forgedWithCounts);
  assert.equal(s1.pass, false, '仅自报 pass=true 的对象不能冒充整套真通过');
  assert.equal(s1.exitCode, 1);

  const forgedNoCounts = GAME_IDS.map((id) => ({ id, pass: true }));
  const s2 = summarizeSuiteResults(forgedNoCounts);
  assert.equal(s2.pass, false, '缺 counts 的自报通过必须判 fail');
  assert.equal(s2.exitCode, 1);
});

test('对抗回归 A2b：summarizeSuiteResults totals 对缺失/非数值 counts 输出有限数值（不出现 NaN）', () => {
  const incomplete = [{ id: 'boxhead', pass: true, counts: { pageErrors: 2 } }];
  const s = summarizeSuiteResults(incomplete, { expectedGameIds: ['boxhead'] });
  for (const [key, value] of Object.entries(s.totals)) {
    assert.equal(Number.isFinite(value), true, `totals.${key} 必须为有限数值，收到 ${value}`);
  }
  assert.equal(s.totals.pageErrors, 2);
  assert.equal(s.pass, false, 'counts 缺失关键字段不得判整套通过');
});

test('对抗回归 A3：summarizeSuiteResults 交叉复核 counts 与 pass 的一致性（counts 有 pageErrors 但自报 pass）', () => {
  const lying = GAME_IDS.map((id) => ({
    id,
    pass: true,
    status: 'pass',
    reasons: [],
    counts: {
      pageErrors: 1,
      crashes: 0,
      windowErrorEvents: 0,
      unhandledRejections: 0,
      consoleErrors: 0,
      faviconConsoleErrors: 0,
      nonFaviconConsoleErrors: 0,
      blankScreenEvents: 0,
      expectedSteps: 6,
      stepsCompleted: 6,
    },
  }));
  const s = summarizeSuiteResults(lying);
  assert.equal(s.pass, false, 'counts.pageErrors=1 时自报 pass=true 应被交叉复核判 fail');
  assert.equal(s.exitCode, 1);
});

test('对抗回归 A4：validateOutDir 拒绝经符号链接/目录联接指向受保护目录的 --out', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-out-junction-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const linkPath = path.join(tmp, 'sneaky-out');
  try {
    fs.symlinkSync(path.join(AUDIT_ROOT, 'reports'), linkPath, 'junction');
  } catch {
    t.skip('当前环境不允许创建 junction（权限不足），跳过符号链接绕过回归');
    return;
  }
  assert.throws(
    () => validateOutDir(linkPath, { cwd: tmp }),
    /拒绝把 --out 指向/,
    '经 symlink 指向 audit/reports 的 --out 必须被拒绝（真实路径复核）',
  );

  const innerLink = path.join(tmp, 'inner-link');
  fs.symlinkSync(path.join(AUDIT_ROOT, 'reports'), innerLink, 'junction');
  const nested = path.join(innerLink, 'safety-audit');
  assert.throws(
    () => validateOutDir(nested, { cwd: tmp }),
    /拒绝把 --out 指向/,
    '经 symlink 子目录指向 audit/reports/safety-audit 也必须被拒绝',
  );
});

test('对抗回归 A5：runSafetyAudit 未知游戏 ID 必须在任何重逻辑前诚实拒绝（不静默当作全九款/空集继续）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-unknown-game-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await assert.rejects(
    runSafetyAudit({
      games: ['bogus-game'],
      root: DEFAULT_REPO_ROOT,
      out: path.join(tmp, 'out'),
      skipLockCheck: true,
      log: false,
      launchBrowser: async () => {
        throw new Error('未知游戏应在启动浏览器前就拒绝');
      },
    }),
    /未知游戏 ID/,
  );

  await assert.rejects(
    runSafetyAudit({
      games: ['boxhead', 'not-a-game'],
      root: DEFAULT_REPO_ROOT,
      out: path.join(tmp, 'out2'),
      skipLockCheck: true,
      log: false,
      launchBrowser: async () => {
        throw new Error('未知游戏应在启动浏览器前就拒绝');
      },
    }),
    /未知游戏 ID/,
  );
});

test('对抗回归 A6：SAFETY_TRAJECTORIES 深冻结（viewport 与步骤对象不可变，防运行期别名篡改）', () => {
  const traj = SAFETY_TRAJECTORIES[0];
  assert.equal(Object.isFrozen(traj), true, '轨迹对象应冻结');
  assert.equal(Object.isFrozen(traj.viewport), true, 'viewport 应冻结');
  assert.equal(Object.isFrozen(traj.steps), true, 'steps 数组应冻结');
  assert.equal(Object.isFrozen(traj.steps[0]), true, '单个 step 应冻结');
  const before = traj.viewport.width;
  try {
    traj.viewport.width = 99999;
  } catch {
    /* strict mode 下赋值抛错亦可接受，关键是值不变 */
  }
  assert.equal(traj.viewport.width, before, '冻结后篡改 viewport.width 不得生效');
});

test('对抗回归 A7：renderMarkdownReport 不得把顶层 pass=false / m2m3HardGatePass=false 写成子集 PASS（口径诚实）', () => {
  const games = [genuinePass('boxhead')];
  const summary = summarizeSuiteResults(games, { expectedGameIds: ['boxhead'] });
  const md = renderMarkdownReport({
    schemaVersion: 'safety-audit/1',
    generatedAt: '2026-12-25T00:00:00.000Z',
    pass: false,
    m2m3HardGatePass: false,
    partialSelection: true,
    selectedGameIds: ['boxhead'],
    missingNineIds: GAME_IDS.filter((g) => g !== 'boxhead'),
    durationMs: 100,
    urlMode: 'builtin',
    serverOrigin: 'http://127.0.0.1:12345',
    environment: { playwrightVersion: 'x', playwrightEntry: 'y', browserVersion: 'z' },
    summary,
    games,
  });
  assert.equal(
    md.includes('本轮子集是否全过：**PASS**'),
    false,
    '顶层 pass=false 时报告不得宣称子集 PASS（重算 summary 不得覆盖顶层硬门结论）',
  );
  assert.ok(md.includes('FAIL'), '报告应如实标注 FAIL');
});

test('对抗回归 A8：重复调用确定性——同一合法输入两次 summarize 结果逐字段一致；parseArgs 不污染默认数组', () => {
  const input = {
    id: 'boxhead',
    pageErrors: [{ message: 'x', stack: 'stack' }],
    crashes: [],
    consoleErrors: [{ message: 'y' }],
    steps: passingSteps(6),
    expectedSteps: 6,
    stepsCompleted: 6,
  };
  const r1 = summarizeSafetyResult(JSON.parse(JSON.stringify(input)));
  const r2 = summarizeSafetyResult(JSON.parse(JSON.stringify(input)));
  assert.deepEqual(r1, r2, '重复调用同一输入必须确定性一致');

  const a = parseArgs([]);
  const b = parseArgs([]);
  assert.deepEqual(a.games, b.games);
  a.games.push('mutated');
  const c = parseArgs([]);
  assert.equal(c.games.includes('mutated'), false, 'parseArgs 返回的 games 数组不得与内部默认共享别名');
  assert.equal(GAME_IDS.includes('mutated'), false);
});

test('对抗回归 A9：genuinePass 正控——合法真通过对象经交叉复核仍判整套 pass（防过度收紧误伤）', () => {
  const all = GAME_IDS.map((id) => genuinePass(id));
  for (const g of all) assert.equal(g.pass, true, `${g.id} 正控应真通过`);
  const s = summarizeSuiteResults(all);
  assert.equal(s.pass, true, '9 款真实 summarizeSafetyResult 通过对象应整套 pass');
  assert.equal(s.exitCode, 0);
});
