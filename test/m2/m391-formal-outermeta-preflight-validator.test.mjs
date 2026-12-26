// M391: pure-Node toothy tests for the formal outerMeta preflight validator CLI
// (tools/harness/check-outermeta.mjs).
//
// Fixtures: the passing outerMeta is produced by the real M378 lock driver
// (tools/harness/formal-window-lock-driver.mjs) with injected fake probes/clock
// and a fresh os.tmpdir() team directory (removed in after hooks). No Chrome /
// Playwright is launched, nothing is written under audit/reports/, and the real
// repository .team/chrome.lock is never touched. All numbers are synthetic test
// fixtures, not measured evidence.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CHECK_OUTERMETA_EXIT_CODES,
  MILESTONES,
  USAGE,
  checkOuterMeta,
  parseArgs,
  renderHumanResult,
  runCli,
} from '../../tools/harness/check-outermeta.mjs';
import { runFormalWindowLockDriver } from '../../tools/harness/formal-window-lock-driver.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import { M2_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m2/formal-gate-schema.mjs';
import { COLD_DECK_REQUIRED_OUTER_META_FIELDS } from '../../tools/m2/cold-deck-timing.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'harness', 'check-outermeta.mjs');
const EXPECTED_COLD_SAMPLES = 16;
const TOKEN = 'm391-test-token-0123456789abcdef';
const SYNTHETIC_SAMPLE_COUNTS = Object.freeze({
  'cold-deck': 16,
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

const EXPECTED_M2_CHECK_IDS = Object.freeze([
  'input.snapshot',
  'm2.requiredFields27',
  'm2.verifyWindowOuterMeta',
  'm2.m344ValidateColdDeckOuterMeta',
  'm2.m339ValidateOuterMeta',
  'm2.m346VerifyOuterMeta',
]);

let sharedRoot = null;
let sharedMeta = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

function writeJson(dir, name, value) {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value), 'utf8');
  return target;
}

function writeRaw(dir, name, text) {
  const target = path.join(dir, name);
  fs.writeFileSync(target, text, 'utf8');
  return target;
}

function listTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(full);
      } else {
        out.push(rel);
      }
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort();
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function checkById(result, id) {
  const found = result.checks.find((check) => check.id === id);
  assert.ok(found, `结果缺少检查项 ${id}（实际：${result.checks.map((c) => c.id).join(', ')}）`);
  return found;
}

function runCliProcess(args, options = {}) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd || AUDIT_DIR,
    encoding: 'utf8',
    input: options.input,
    timeout: 60000,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  return res;
}

async function buildDriverOuterMeta(root) {
  const teamDir = path.join(root, 'team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  let now = 1_700_000_000_000;
  const result = await runFormalWindowLockDriver({
    teamDir,
    slotsDir,
    lockPath,
    now: () => now,
    sleep: async (ms) => { now += ms; },
    token: TOKEN,
    owner: 'm391-test',
    task: 'M391',
    pid: 4321,
    probeBaseline: 100,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runInWindow: async () => ({
      exitCode: 0,
      pageErrorsTotal: 0,
      contextsOpenAtEnd: 0,
      openContextsAfterClose: 0,
      contextLeakMax: 0,
      contextTrackingValid: true,
      functionalPass: true,
      sampleCounts: { ...SYNTHETIC_SAMPLE_COUNTS },
      loadSamples: [12.5, 14],
      lockMissingDuringRunCount: 0,
    }),
    healthPollMs: 0,
  });
  assert.equal(result.ok, true, JSON.stringify(result.outerMeta.windowValidFailedChecks));
  assert.equal(result.windowValid, true);
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(result.outerMeta, field), true, `M378 outerMeta 缺少 ${field}`);
  }
  return result.outerMeta;
}

before(async () => {
  sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm391-shared-'));
  sharedMeta = await buildDriverOuterMeta(sharedRoot);
});

after(() => {
  if (sharedRoot) {
    try { fs.rmSync(sharedRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// 1. Purity / constants / parseArgs
// ---------------------------------------------------------------------------

test('m391: 模块纯 Node（仅 fs.readFileSync、无浏览器/子进程/写盘、纯 LF）、27 字段单源一致、USAGE 覆盖参数与退出码', () => {
  const source = fs.readFileSync(CLI_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'check-outermeta.mjs 必须为纯 LF');
  assert.equal(
    /\bfrom\s+['"]node:child_process['"]|child_process|playwright|puppeteer|chromium|webdriver|spawnSync/i.test(source),
    false,
    '不得含浏览器/子进程调用',
  );
  const stripped = source.replace(/from 'node:(?:fs|path|url)'/g, '');
  assert.equal(/\bfrom\s+['"]node:/.test(stripped), false, 'node: 导入仅限 fs/path/url');
  assert.ok(/from 'node:fs'/.test(source));
  const fsCalls = [...source.matchAll(/\bfs\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(fsCalls)].sort(), ['readFileSync'], '仅允许 fs.readFileSync（只读输入与 stdin）');
  for (const forbidden of [
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync',
    'createWriteStream', 'copyFileSync', 'truncateSync',
  ]) {
    assert.equal(source.includes(forbidden), false, `源码不得含写盘/删除 API：${forbidden}`);
  }
  for (const needle of ['verifyM1WindowOuterMeta', 'verifyWindowOuterMeta', 'validateColdDeckOuterMeta', 'validateM2ReportSchema', 'produceM2FormalGateReport']) {
    assert.ok(source.includes(needle), `源码必须调用校验器 ${needle}`);
  }

  assert.deepEqual([...MILESTONES], ['m1', 'm2', 'both']);
  assert.deepEqual({ ...CHECK_OUTERMETA_EXIT_CODES }, { OK: 0, REJECTED: 1, ERROR: 2 });
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual([...M2_FORMAL_REQUIRED_OUTER_META_FIELDS], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...COLD_DECK_REQUIRED_OUTER_META_FIELDS], [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);

  for (const needle of [
    '--outer-meta', '--milestone', '--expected-cold-samples', '--json', '--help', 'm1|m2|both',
    '退出码', '0=预检通过', '1=校验拒绝', '2=用法错误', '不写 reports/', 'chrome.lock',
  ]) {
    assert.ok(USAGE.includes(needle), `USAGE 必须包含 ${needle}`);
  }
  assert.equal(typeof checkOuterMeta, 'function');
  assert.equal(typeof parseArgs, 'function');
  assert.equal(typeof runCli, 'function');
  assert.equal(typeof renderHumanResult, 'function');
});

test('m391: parseArgs 解析默认值/全参数与帮助，未知参数/缺值/重复/坏 milestone/坏 expected 抛错', () => {
  assert.deepEqual(parseArgs(['--outer-meta', 'outer.json']), {
    outerMetaPath: 'outer.json',
    milestone: 'm1',
    expectedColdSamples: null,
    json: false,
    help: false,
  });
  assert.deepEqual(parseArgs(['--outer-meta', '-', '--milestone', 'm2', '--expected-cold-samples', '16', '--json']), {
    outerMetaPath: '-',
    milestone: 'm2',
    expectedColdSamples: 16,
    json: true,
    help: false,
  });
  assert.deepEqual(parseArgs(['--outer-meta', 'outer.json', '--milestone', 'both', '--expected-cold-samples', '0']), {
    outerMetaPath: 'outer.json',
    milestone: 'both',
    expectedColdSamples: 0,
    json: false,
    help: false,
  });
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);

  const throwsWith = (argv, pattern) => {
    assert.throws(() => parseArgs(argv), pattern, `argv=${JSON.stringify(argv)}`);
  };
  throwsWith([], /missing --outer-meta/);
  throwsWith(['--milestone', 'm1'], /missing --outer-meta/);
  throwsWith(['--outer-meta'], /requires a value/);
  throwsWith(['--outer-meta', '--json'], /requires a value/);
  throwsWith(['--outer-meta', ''], /requires a value/);
  throwsWith(['--outer-meta', 'x', '--outer-meta', 'y'], /重复/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm1', '--milestone', 'm2'], /重复/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples', '1', '--expected-cold-samples', '1'], /重复/);
  throwsWith(['--outer-meta', 'x', '--bogus'], /unknown argument --bogus/);
  throwsWith(['--outer-meta', 'x', 'positional'], /unknown argument positional/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm3'], /--milestone must be one of m1\|m2\|both/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'M1'], /--milestone must be one of/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm1', '--expected-cold-samples', '16'], /仅适用于 --milestone m2 或 both/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples', '-1'], /non-negative integer/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples', '1.5'], /non-negative integer/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples', 'abc'], /non-negative integer/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples', '0x10'], /non-negative integer/);
  throwsWith(['--outer-meta', 'x', '--milestone', 'm2', '--expected-cold-samples'], /requires a value/);
});

// ---------------------------------------------------------------------------
// 2. Green path: real M378 driver outerMeta passes M1 / M2 / both (CLI exit 0)
// ---------------------------------------------------------------------------

test('m391: 真实 M378 驱动 outerMeta 默认 m1 预检 exit 0（文件/相对路径/stdin/人读输出），仅读输入不改文件', (t) => {
  const dir = makeTempDir(t, 'm391-cli-m1-');
  const metaPath = writeJson(dir, 'outerMeta.json', sharedMeta);
  const beforeText = fs.readFileSync(metaPath, 'utf8');

  const res = runCliProcess(['--outer-meta', metaPath, '--json'], { cwd: dir });
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.equal(res.stderr, '');
  const json = JSON.parse(res.stdout);
  assert.deepEqual(Object.keys(json), ['ok', 'milestone', 'checks', 'problems']);
  assert.equal(json.ok, true);
  assert.equal(json.milestone, 'm1');
  assert.deepEqual(json.checks.map((c) => c.id), ['input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta']);
  assert.equal(json.checks.every((c) => c.ok === true && Array.isArray(c.problems) && c.problems.length === 0), true);
  assert.deepEqual(json.problems, []);

  const relRes = runCliProcess(['--outer-meta', 'outerMeta.json', '--milestone', 'm1', '--json'], { cwd: dir });
  assert.equal(relRes.status, 0, relRes.stderr);
  assert.deepEqual(JSON.parse(relRes.stdout), json);

  const stdinRes = runCliProcess(['--outer-meta', '-', '--milestone', 'm1', '--json'], { input: beforeText });
  assert.equal(stdinRes.status, 0, stdinRes.stderr);
  assert.deepEqual(JSON.parse(stdinRes.stdout), json);

  const human = runCliProcess(['--outer-meta', metaPath], { cwd: dir });
  assert.equal(human.status, 0, human.stderr);
  assert.equal(human.stderr, '');
  assert.match(human.stdout, /outerMeta 预检: 通过 \(PASS\)/);
  assert.match(human.stdout, /里程碑: m1/);
  assert.match(human.stdout, /\[通过\] m1\.verifyM1WindowOuterMeta/);
  assert.match(human.stdout, /问题汇总: 0 项/);

  assert.equal(fs.readFileSync(metaPath, 'utf8'), beforeText, 'CLI 必须只读输入文件');
});

test('m391: 真实 M378 outerMeta 通过 M2 预检（m2 不绑定与 expected-cold-samples 16 绑定）与 both 全检查', (t) => {
  const dir = makeTempDir(t, 'm391-cli-m2-');
  const metaPath = writeJson(dir, 'outerMeta.json', sharedMeta);

  for (const extra of [[], ['--expected-cold-samples', '16']]) {
    const res = runCliProcess(['--outer-meta', metaPath, '--milestone', 'm2', ...extra, '--json'], { cwd: dir });
    assert.equal(res.status, 0, `${extra.join(' ')}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.milestone, 'm2');
    assert.deepEqual(json.checks.map((c) => c.id), [...EXPECTED_M2_CHECK_IDS]);
    assert.equal(json.checks.every((c) => c.ok === true && c.problems.length === 0), true);
    assert.deepEqual(json.problems, []);
  }

  const both = runCliProcess(
    ['--outer-meta', metaPath, '--milestone', 'both', '--expected-cold-samples', '16', '--json'],
    { cwd: dir },
  );
  assert.equal(both.status, 0, both.stderr);
  const bothJson = JSON.parse(both.stdout);
  assert.equal(bothJson.ok, true);
  assert.equal(bothJson.milestone, 'both');
  assert.deepEqual(bothJson.checks.map((c) => c.id), [
    'input.snapshot',
    'm1.requiredFields27',
    'm1.verifyM1WindowOuterMeta',
    ...EXPECTED_M2_CHECK_IDS.slice(1),
  ]);
  assert.deepEqual(bothJson.problems, []);
});

// ---------------------------------------------------------------------------
// 3. Missing fields (all 27, M1 + M2) and type/value counterexamples
// ---------------------------------------------------------------------------

test('m391: 删除 27 个必需字段任意一个，M1/M2 均拒绝且 requiredFields27 指出字段；CLI 抽样 exit 1', (t) => {
  for (const field of M1_FORMAL_REQUIRED_OUTER_META_FIELDS) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(m1.ok, false, `M1 删 ${field} 必须拒绝`);
    const req1 = checkById(m1, 'm1.requiredFields27');
    assert.equal(req1.ok, false, `M1 删 ${field}: requiredFields27 必须失败`);
    assert.ok(req1.problems.some((p) => p.includes(`outerMeta.${field}`)), `M1 删 ${field}: ${JSON.stringify(req1.problems)}`);
    assert.ok(m1.problems.some((p) => p.startsWith('[m1.requiredFields27]')));

    const m2 = checkOuterMeta(meta, { milestone: 'm2' });
    assert.equal(m2.ok, false, `M2 删 ${field} 必须拒绝`);
    const req2 = checkById(m2, 'm2.requiredFields27');
    assert.equal(req2.ok, false, `M2 删 ${field}: requiredFields27 必须失败`);
    assert.ok(req2.problems.some((p) => p.includes(`outerMeta.${field}`)), `M2 删 ${field}: ${JSON.stringify(req2.problems)}`);
  }

  const dir = makeTempDir(t, 'm391-del-');
  for (const field of ['pageErrorsTotal', 'lockHeldThroughout', 'sampleCounts']) {
    const meta = cloneJson(sharedMeta);
    delete meta[field];
    const metaPath = writeJson(dir, `del-${field}.json`, meta);
    const res = runCliProcess(['--outer-meta', metaPath, '--milestone', 'both', '--json'], { cwd: dir });
    assert.equal(res.status, 1, `${field}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false);
    assert.ok(json.problems.some((p) => p.includes(`outerMeta.${field}`)), `${field}: ${JSON.stringify(json.problems.slice(0, 4))}`);
  }
});

test('m391: 类型错/计数越界/门值异常 fail-closed（纯函数矩阵 M1+M2 拒绝，CLI 抽样 exit 1）', (t) => {
  const cases = [
    ['drainTimedOut-number', (m) => { m.drainTimedOut = 0; }],
    ['lockCreatedByWrapper-string', (m) => { m.lockCreatedByWrapper = 'true'; }],
    ['preChromeCount-string', (m) => { m.preChromeCount = '0'; }],
    ['preSlotsBeforeLock-fraction', (m) => { m.preSlotsBeforeLock = 0.5; }],
    ['postSlotsBeforeRelease-one', (m) => { m.postSlotsBeforeRelease = 1; }],
    ['outerLockMissingCount-one', (m) => { m.outerLockMissingCount = 1; }],
    ['foreignAccountingConsistent-false', (m) => { m.foreignAccountingConsistent = false; }],
    ['preLockProbeRequired-false', (m) => { m.preLockProbeRequired = false; }],
    ['probesPass-string', (m) => { m.probesPass = 'true'; }],
    ['maxLoadPctObserved-negative', (m) => { m.maxLoadPctObserved = -1; }],
    ['maxLoadPctObserved-at-threshold-60', (m) => { m.maxLoadPctObserved = 60; }],
    ['scriptExitCode-one', (m) => { m.scriptExitCode = 1; }],
    ['pageErrorsTotal-one', (m) => { m.pageErrorsTotal = 1; }],
    ['contextLeakMax-one', (m) => { m.contextLeakMax = 1; }],
    ['lockExistsAfterRelease-true', (m) => { m.lockExistsAfterRelease = true; }],
    ['foreignChromeMax-one', (m) => { m.foreignChromeMax = 1; }],
    ['lockMissingDuringRunCount-one', (m) => { m.lockMissingDuringRunCount = 1; }],
    ['sampleCounts-cold-deck-string', (m) => { m.sampleCounts['cold-deck'] = '16'; }],
    ['sampleCounts-missing-block', (m) => { delete m.sampleCounts['steady-battle']; }],
    ['probes-preLock-missing', (m) => { delete m.probes.preLock; }],
    ['probes-preWindow-pass-missing', (m) => { delete m.probes.preWindow.pass; }],
    ['postDriftRatio-2', (m) => { m.postDriftRatio = 2; m.inLockPostDriftRatio = 2; }],
  ];
  for (const [name, mutate] of cases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(m1.ok, false, `${name}: M1 必须拒绝`);
    assert.ok(m1.problems.length > 0, `${name}: M1 必须给出问题`);
    const m2 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m2.ok, false, `${name}: M2 必须拒绝`);
    const failed = m2.checks.filter((c) => !c.ok).map((c) => c.id);
    assert.ok(failed.length >= 2, `${name}: M2 应有多个校验器同时拒绝（实际失败：${failed.join(',')}）`);
    assert.ok(m2.problems.length > 0, `${name}: M2 必须给出问题`);
  }

  const dir = makeTempDir(t, 'm391-type-');
  for (const [name, mutate] of cases.slice(0, 3)) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const metaPath = writeJson(dir, `type-${name}.json`, meta);
    const res = runCliProcess(['--outer-meta', metaPath, '--milestone', 'both', '--json'], { cwd: dir });
    assert.equal(res.status, 1, `${name}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, name);
    assert.ok(json.problems.length > 0, name);
  }
});

// ---------------------------------------------------------------------------
// 4. Self-report conflicts and per-validator teeth
// ---------------------------------------------------------------------------

test('m391: 自报冲突/fatalError/windowValidChecks 矛盾 fail-closed（M1 与 M2 均拒绝，CLI 抽样 exit 1）', (t) => {
  const cases = [
    ['windowValid-false', (m) => { m.windowValid = false; }, 'declaration-conflict'],
    ['windowValid-string', (m) => { m.windowValid = 'true'; }, 'self-report-invalid'],
    ['exclusiveWindow-false', (m) => { m.exclusiveWindow = false; }, 'declaration-conflict'],
    ['windowValidFailedChecks-nonempty', (m) => { m.windowValidFailedChecks = ['sync']; }, 'failed-checks-conflict'],
    ['windowValidChecks-false-entry', (m) => { m.windowValidChecks = { ...m.windowValidChecks, slotsBeforeLockZero: false }; }, 'failed-checks-conflict'],
    ['fatalError-nonempty', (m) => { m.fatalError = 'boom'; }, 'fatal-error'],
    ['slotsBeforeLock-one-with-self-true', (m) => { m.slotsBeforeLock = 1; }, 'self-report-conflict'],
    ['probesPass-true-but-probe-invalid', (m) => { m.probes.preWindow.ratioValues = [1.3]; }, 'self-report-conflict'],
  ];
  for (const [name, mutate, needle] of cases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(m1.ok, false, `${name}: M1 必须拒绝`);
    assert.ok(m1.problems.some((p) => p.includes(needle)), `${name}: M1 问题应含 ${needle}\n${JSON.stringify(m1.problems)}`);
    const m2 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m2.ok, false, `${name}: M2 必须拒绝`);
    const m360 = checkById(m2, 'm2.verifyWindowOuterMeta');
    assert.equal(m360.ok, false, `${name}: M360 必须拒绝`);
    assert.ok(m360.problems.some((p) => p.includes(needle)), `${name}: M360 问题应含 ${needle}\n${JSON.stringify(m360.problems)}`);
  }

  const dir = makeTempDir(t, 'm391-self-');
  for (const [name, mutate] of cases.slice(0, 2).concat([cases[6]])) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const metaPath = writeJson(dir, `self-${name}.json`, meta);
    const res = runCliProcess(['--outer-meta', metaPath, '--milestone', 'both', '--json'], { cwd: dir });
    assert.equal(res.status, 1, `${name}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, name);
    assert.ok(json.problems.length > 0, name);
  }
});

test('m391: 各校验器独立有牙（M339 形状路径 / M346 producer 路径 / M344+M360 / M1 编排器分别拒绝对应缺陷）', () => {
  // Self-reported windowValid=false: M339 shape validator accepts (not its
  // scope), while M360/M344/M346 reject the declaration conflict.
  const selfFalse = cloneJson(sharedMeta);
  selfFalse.windowValid = false;
  const r1 = checkOuterMeta(selfFalse, { milestone: 'm2' });
  assert.equal(r1.ok, false);
  assert.equal(checkById(r1, 'm2.m339ValidateOuterMeta').ok, true, 'M339 形状校验不负责任自报冲突，应由 M360/M344/M346 拒绝');
  for (const id of ['m2.verifyWindowOuterMeta', 'm2.m344ValidateColdDeckOuterMeta', 'm2.m346VerifyOuterMeta']) {
    assert.equal(checkById(r1, id).ok, false, `${id} 必须拒绝自报 windowValid=false`);
  }
  const m1Self = checkOuterMeta(selfFalse, { milestone: 'm1' });
  assert.equal(checkById(m1Self, 'm1.requiredFields27').ok, true, '字段仍在时 requiredFields27 不负责自报冲突');
  assert.equal(checkById(m1Self, 'm1.verifyM1WindowOuterMeta').ok, false, 'M369 必须拒绝自报 windowValid=false');

  // Type error: all four M2 validators reject, and M339 keeps structured path+code.
  const badType = cloneJson(sharedMeta);
  badType.drainTimedOut = 0;
  const r2 = checkOuterMeta(badType, { milestone: 'm2' });
  for (const id of ['m2.verifyWindowOuterMeta', 'm2.m344ValidateColdDeckOuterMeta', 'm2.m339ValidateOuterMeta', 'm2.m346VerifyOuterMeta']) {
    assert.equal(checkById(r2, id).ok, false, `${id} 必须拒绝类型错 drainTimedOut=0`);
  }
  const m339 = checkById(r2, 'm2.m339ValidateOuterMeta');
  assert.ok(
    m339.problems.some((p) => p.includes('invalid-type@outerMeta.drainTimedOut')),
    `M339 应保留结构化路径 outerMeta.drainTimedOut：${JSON.stringify(m339.problems)}`,
  );
  const m346 = checkById(r2, 'm2.m346VerifyOuterMeta');
  assert.ok(
    m346.problems.some((p) => p.includes('outer-meta-window-invalid@outerMeta') && p.includes('drainTimedOutFalse')),
    `M346 verifyOuterMeta 应复核窗口重算并拒绝 drainTimedOut=0：${JSON.stringify(m346.problems)}`,
  );

  // Missing lockHeldThroughout with alias present: requiredFields27 catches
  // what M339/M346 shape/compute paths accept (alias allowed there).
  const aliasOnly = cloneJson(sharedMeta);
  delete aliasOnly.lockHeldThroughout;
  const r3 = checkOuterMeta(aliasOnly, { milestone: 'm2' });
  assert.equal(r3.ok, false);
  assert.equal(checkById(r3, 'm2.requiredFields27').ok, false);
  assert.equal(checkById(r3, 'm2.m344ValidateColdDeckOuterMeta').ok, false);
});

// ---------------------------------------------------------------------------
// 5. Probe boundary / over-limit cases
// ---------------------------------------------------------------------------

test('m391: 探针超限与畸形（±25% 超限、preLock 25% 严格边界、空 ratioValues、缺 pass）均拒绝，边界 1.25 通过', (t) => {
  const boundary = cloneJson(sharedMeta);
  boundary.probes.preWindow.ratioValues = [1.25];
  boundary.probes.postWindow.ratioValues = [0.75];
  const boundaryM1 = checkOuterMeta(boundary, { milestone: 'm1' });
  assert.equal(boundaryM1.ok, true, `±25% 闭区间边界应通过：${JSON.stringify(boundaryM1.problems)}`);
  const boundaryM2 = checkOuterMeta(boundary, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(boundaryM2.ok, true, `±25% 闭区间边界应通过 M2：${JSON.stringify(boundaryM2.problems)}`);

  const cases = [
    ['preWindow-ratio-1.3', (m) => { m.probes.preWindow.ratioValues = [1.3]; }, 'preWindowProbeWithin25Pct'],
    ['postWindow-ratio-0.7', (m) => { m.probes.postWindow.ratioValues = [0.7]; }, 'postWindowProbeWithin25Pct'],
    ['preLock-maxDeviationPct-25', (m) => { m.probes.preLock.maxDeviationPct = 25; }, 'preLockProbeWithinThreshold'],
    ['preLock-ratioValues-empty', (m) => { m.probes.preLock.ratioValues = []; }, 'preLock'],
    ['postWindow-ratioValues-empty', (m) => { m.probes.postWindow.ratioValues = []; }, 'ratioValues'],
    ['preWindow-pass-false', (m) => { m.probes.preWindow.pass = false; }, 'preWindow'],
    ['postWindow-ratioValues-string', (m) => { m.probes.postWindow.ratioValues = [1.01, '1.02']; }, 'ratioValues'],
    ['preLock-maxDeviationPct-missing', (m) => { delete m.probes.preLock.maxDeviationPct; }, 'maxDeviationPct'],
  ];
  for (const [name, mutate, needle] of cases) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const m1 = checkOuterMeta(meta, { milestone: 'm1' });
    assert.equal(m1.ok, false, `${name}: M1 必须拒绝`);
    assert.ok(m1.problems.some((p) => p.includes(needle)), `${name}: M1 问题应含 ${needle}\n${JSON.stringify(m1.problems)}`);
    const m2 = checkOuterMeta(meta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
    assert.equal(m2.ok, false, `${name}: M2 必须拒绝`);
    assert.ok(m2.problems.some((p) => p.includes(needle)), `${name}: M2 问题应含 ${needle}\n${JSON.stringify(m2.problems)}`);
  }

  const dir = makeTempDir(t, 'm391-probe-');
  for (const [name, mutate] of [cases[0], cases[2]]) {
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const metaPath = writeJson(dir, `probe-${name}.json`, meta);
    const res = runCliProcess(['--outer-meta', metaPath, '--milestone', 'both', '--json'], { cwd: dir });
    assert.equal(res.status, 1, `${name}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, name);
    assert.ok(json.problems.length > 0, name);
  }
});

// ---------------------------------------------------------------------------
// 6. M2 cold-deck sampleCounts / expected alignment
// ---------------------------------------------------------------------------

test('m391: M2 冷卡组 sampleCounts/expected 对齐路径（匹配通过 / 不匹配 M360+M344 拒绝 / 缺省不绑定 / 非法用法 exit 2）', (t) => {
  const dir = makeTempDir(t, 'm391-align-');
  const metaPath = writeJson(dir, 'outerMeta.json', sharedMeta);

  assert.equal(sharedMeta.sampleCounts['cold-deck'], EXPECTED_COLD_SAMPLES);
  const boundOk = checkOuterMeta(sharedMeta, { milestone: 'm2', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(boundOk.ok, true, JSON.stringify(boundOk.problems));

  const mismatch = checkOuterMeta(sharedMeta, { milestone: 'm2', expectedColdSamples: 15 });
  assert.equal(mismatch.ok, false);
  const m360 = checkById(mismatch, 'm2.verifyWindowOuterMeta');
  const m344 = checkById(mismatch, 'm2.m344ValidateColdDeckOuterMeta');
  assert.equal(m360.ok, false, 'expectedColdSamples 不匹配时 M360 必须拒绝');
  assert.equal(m344.ok, false, 'expectedColdSamples 不匹配时 M344 必须拒绝');
  for (const check of [m360, m344]) {
    assert.ok(
      check.problems.some((p) => p.includes('sampleCounts.cold-deck=16 != expectedColdSamples=15')),
      `${check.id} 问题应含对齐不匹配明细：${JSON.stringify(check.problems)}`,
    );
  }
  assert.equal(checkById(mismatch, 'm2.m339ValidateOuterMeta').ok, true, 'M339 形状校验不绑定 expectedColdSamples');
  assert.equal(checkById(mismatch, 'm2.m346VerifyOuterMeta').ok, true, 'M346 producer 路径不绑定 expectedColdSamples');

  const cliOk = runCliProcess(['--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', '16', '--json'], { cwd: dir });
  assert.equal(cliOk.status, 0, cliOk.stderr);
  assert.equal(JSON.parse(cliOk.stdout).ok, true);

  const cliBad = runCliProcess(['--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', '15', '--json'], { cwd: dir });
  assert.equal(cliBad.status, 1, cliBad.stderr);
  assert.equal(cliBad.stderr, '');
  const cliBadJson = JSON.parse(cliBad.stdout);
  assert.equal(cliBadJson.ok, false);
  assert.equal(checkById(cliBadJson, 'm2.verifyWindowOuterMeta').ok, false);
  assert.equal(checkById(cliBadJson, 'm2.m344ValidateColdDeckOuterMeta').ok, false);
  assert.ok(cliBadJson.problems.some((p) => p.includes('expectedColdSamples=15')));

  const cliBothBad = runCliProcess(['--outer-meta', metaPath, '--milestone', 'both', '--expected-cold-samples', '15', '--json'], { cwd: dir });
  assert.equal(cliBothBad.status, 1, cliBothBad.stderr);
  const cliBothJson = JSON.parse(cliBothBad.stdout);
  assert.equal(cliBothJson.ok, false);
  assert.equal(checkById(cliBothJson, 'm1.verifyM1WindowOuterMeta').ok, true, 'M1 不消费 expectedColdSamples');
  assert.equal(checkById(cliBothJson, 'm2.m344ValidateColdDeckOuterMeta').ok, false);

  for (const [args, needle] of [
    [['--outer-meta', metaPath, '--milestone', 'm1', '--expected-cold-samples', '16'], '仅适用于 --milestone m2 或 both'],
    [['--outer-meta', metaPath, '--expected-cold-samples', '16'], '仅适用于 --milestone m2 或 both'],
    [['--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', '-1'], 'non-negative integer'],
    [['--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', '1.5'], 'non-negative integer'],
    [['--outer-meta', metaPath, '--milestone', 'm2', '--expected-cold-samples', 'abc'], 'non-negative integer'],
  ]) {
    const res = runCliProcess([...args, '--json'], { cwd: dir });
    assert.equal(res.status, 2, `${args.join(' ')}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '', `${args.join(' ')}: exit 2 不得写 stdout`);
    assert.ok(res.stderr.includes(needle), `${args.join(' ')}: stderr 应含 ${needle}\n${res.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// 7. Usage / IO / bad JSON / unknown args -> exit 2, zero writes; help -> 0
// ---------------------------------------------------------------------------

test('m391: 用法/IO/坏 JSON/未知参数 exit 2 且 stdout 为空、零落盘；--help/-h 退出 0；合法 JSON 非对象 exit 1', (t) => {
  const dir = makeTempDir(t, 'm391-err-');
  const goodPath = writeJson(dir, 'outerMeta.json', sharedMeta);
  const badJsonPath = writeRaw(dir, 'bad.json', '{"broken": ');
  const nullPath = writeJson(dir, 'null.json', null);
  const arrayPath = writeJson(dir, 'array.json', []);
  const infPath = writeRaw(dir, 'inf.json', '{"slotsBeforeLock": 1e999}');
  const treeBeforeRun = listTree(dir);

  const usageCases = [
    [[], undefined, 'missing --outer-meta'],
    [['--outer-meta'], undefined, 'requires a value'],
    [['--outer-meta', '--json'], undefined, 'requires a value'],
    [['--outer-meta', goodPath, '--bogus'], undefined, 'unknown argument --bogus'],
    [['--outer-meta', goodPath, '--milestone', 'm3'], undefined, '--milestone'],
    [['--outer-meta', goodPath, '--milestone'], undefined, 'requires a value'],
    [['--outer-meta', goodPath, '--outer-meta', goodPath], undefined, '重复'],
    [['--outer-meta', path.join(dir, 'missing.json')], undefined, 'cannot read'],
    [['--outer-meta', dir], undefined, 'cannot read'],
    [['--outer-meta', badJsonPath], undefined, 'invalid JSON'],
    [['--outer-meta', '-'], '{"broken": ', 'invalid JSON'],
  ];
  for (const [args, input, needle] of usageCases) {
    const res = runCliProcess(args, { cwd: dir, input });
    assert.equal(res.status, 2, `${JSON.stringify(args)}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stdout, '', `${JSON.stringify(args)}: exit 2 不得写 stdout`);
    assert.ok(res.stderr.includes(needle), `${JSON.stringify(args)}: stderr 应含 ${needle}\n${res.stderr}`);
  }

  for (const flag of ['--help', '-h']) {
    const res = runCliProcess([flag], { cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
    assert.ok(res.stdout.includes('usage: node tools/harness/check-outermeta.mjs'));
    assert.ok(res.stdout.includes('--expected-cold-samples'));
    assert.ok(res.stdout.includes('退出码'));
  }

  for (const target of [nullPath, arrayPath, infPath]) {
    const res = runCliProcess(['--outer-meta', target, '--milestone', 'both', '--json'], { cwd: dir });
    assert.equal(res.status, 1, `${target}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '');
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false);
    assert.ok(json.problems.length > 0, target);
  }
  const infRes = runCliProcess(['--outer-meta', infPath, '--json'], { cwd: dir });
  const infJson = JSON.parse(infRes.stdout);
  assert.equal(infJson.checks[0].id, 'input.snapshot');
  assert.equal(infJson.checks[0].ok, false);
  assert.ok(infJson.problems.some((p) => p.includes('invalid-number')), JSON.stringify(infJson.problems));

  // Zero writes: the directory tree is unchanged and no reports/ or .team/
  // side effects were created; the input file is untouched.
  assert.deepEqual(listTree(dir), treeBeforeRun);
  assert.equal(fs.existsSync(path.join(dir, 'reports')), false);
  assert.equal(fs.existsSync(path.join(dir, '.team')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(goodPath, 'utf8')), cloneJson(sharedMeta));
});

// ---------------------------------------------------------------------------
// 8. Read-only input, deep-frozen output, hostile object injection
// ---------------------------------------------------------------------------

test('m391: checkOuterMeta 只读输入、深冻结返回、单次读快照（getter 只读一次），畸形对象注入 fail-closed 不抛错', () => {
  const before = cloneJson(sharedMeta);
  const m1 = checkOuterMeta(sharedMeta);
  assert.equal(m1.ok, true, JSON.stringify(m1.problems));
  assert.deepEqual(sharedMeta, before, 'M1 检查不得修改输入对象');
  assertDeepFrozen(m1);
  const both = checkOuterMeta(sharedMeta, { milestone: 'both', expectedColdSamples: EXPECTED_COLD_SAMPLES });
  assert.equal(both.ok, true, JSON.stringify(both.problems));
  assert.deepEqual(sharedMeta, before, 'both 检查不得修改输入对象');
  assertDeepFrozen(both);
  assert.throws(() => { m1.checks.push({ id: 'x', ok: true, problems: [] }); }, TypeError, '返回 checks 必须深冻结');
  assert.throws(() => { both.problems.push('x'); }, TypeError, '返回 problems 必须深冻结');

  // Stateful getter: read exactly once; validators see the first read only.
  let reads = 0;
  const stateful = { ...sharedMeta };
  delete stateful.probesPass;
  Object.defineProperty(stateful, 'probesPass', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads === 1 ? true : false;
    },
  });
  const statefulResult = checkOuterMeta(stateful, { milestone: 'm1' });
  assert.equal(reads, 1, 'outerMeta 每个 own 键只能读取一次（单次读快照）');
  assert.equal(statefulResult.ok, true, JSON.stringify(statefulResult.problems));

  // Throwing getter -> structured snapshot failure, never an exception.
  const throwing = { ...sharedMeta };
  delete throwing.scriptExitCode;
  Object.defineProperty(throwing, 'scriptExitCode', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  const throwingResult = checkOuterMeta(throwing, { milestone: 'm2' });
  assert.equal(throwingResult.ok, false);
  assert.deepEqual(throwingResult.checks.map((c) => c.id), ['input.snapshot']);
  assert.equal(throwingResult.checks[0].ok, false);
  assert.ok(throwingResult.problems.some((p) => p.includes('unreadable-field@scriptExitCode')), JSON.stringify(throwingResult.problems));

  // Inherited fields / null-prototype / class instance -> non-plain-object.
  for (const [label, value] of [
    ['prototype-inheritance', Object.create(sharedMeta)],
    ['null-prototype', Object.assign(Object.create(null), cloneJson(sharedMeta))],
    ['class-instance', new (class MetaLike { constructor(src) { Object.assign(this, src); } })(cloneJson(sharedMeta))],
  ]) {
    const res = checkOuterMeta(value);
    assert.equal(res.ok, false, `${label}: 必须拒绝`);
    assert.ok(res.problems.some((p) => p.includes('non-plain-object')), `${label}: ${JSON.stringify(res.problems)}`);
  }

  // Circular reference / nesting deeper than 64 / non-finite numbers /
  // undefined values / dangerous own key.
  const cyclic = { ...sharedMeta };
  cyclic.extraCycle = cyclic;
  const cyclicResult = checkOuterMeta(cyclic);
  assert.equal(cyclicResult.ok, false);
  assert.ok(cyclicResult.problems.some((p) => p.includes('cyclic-input')), JSON.stringify(cyclicResult.problems));

  const deep = { ...sharedMeta };
  let cursor = deep;
  for (let i = 0; i < 70; i += 1) {
    cursor.next = {};
    cursor = cursor.next;
  }
  const deepResult = checkOuterMeta(deep);
  assert.equal(deepResult.ok, false);
  assert.ok(deepResult.problems.some((p) => p.includes('too-deep')), JSON.stringify(deepResult.problems));

  const inf = { ...sharedMeta, maxLoadPctObserved: Infinity };
  const infResult = checkOuterMeta(inf);
  assert.equal(infResult.ok, false);
  assert.ok(infResult.problems.some((p) => p.includes('invalid-number')));

  const undef = { ...sharedMeta, scriptExitCode: undefined };
  const undefResult = checkOuterMeta(undef);
  assert.equal(undefResult.ok, false);
  assert.ok(undefResult.problems.some((p) => p.includes('undefined')));

  const dangerous = { ...sharedMeta };
  Object.defineProperty(dangerous, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
  const dangerousResult = checkOuterMeta(dangerous);
  assert.equal(dangerousResult.ok, false);
  assert.ok(dangerousResult.problems.some((p) => p.includes('forbidden-key')));
  assert.equal(({}).polluted, undefined, '快照不得污染 Object.prototype');

  // Root non-objects: validation rejection, never throw.
  for (const rootValue of [null, [], 'str', 42, true]) {
    const res = checkOuterMeta(rootValue, { milestone: 'both' });
    assert.equal(res.ok, false, `root=${JSON.stringify(rootValue)}`);
    assert.ok(res.problems.length > 0);
    assertDeepFrozen(res);
  }

  // Options are validated fail-closed (no threshold/policy override options).
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm3' }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm1', expectedColdSamples: 16 }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm2', expectedColdSamples: -1 }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm2', expectedColdSamples: 1.5 }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm2', thresholds: { maxLoadPct: 99 } }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, { milestone: 'm2', policy: { maxLoadPct: 99 } }), RangeError);
  assert.throws(() => checkOuterMeta(sharedMeta, 'm1'), TypeError);
});

// ---------------------------------------------------------------------------
// 9. Mutation teeth: control PASS flips to exit 1 for every tampered fixture
// ---------------------------------------------------------------------------

test('m391: 变异验牙——基线 exit 0 对照下，逐类篡改 JSON 全部翻转 exit 1 且与基线分叉', (t) => {
  const dir = makeTempDir(t, 'm391-teeth-');
  const controlPath = writeJson(dir, 'control.json', sharedMeta);
  const control = runCliProcess(
    ['--outer-meta', controlPath, '--milestone', 'both', '--expected-cold-samples', '16', '--json'],
    { cwd: dir },
  );
  assert.equal(control.status, 0, `stdout=${control.stdout}\nstderr=${control.stderr}`);
  const controlJson = JSON.parse(control.stdout);
  assert.equal(controlJson.ok, true);

  const mutants = [
    ['drop-slotsBeforeLock', (m) => { delete m.slotsBeforeLock; }],
    ['drop-probes', (m) => { delete m.probes; }],
    ['type-lockReleased', (m) => { m.lockReleased = 1; }],
    ['self-report-windowValid-false', (m) => { m.windowValid = false; }],
    ['self-report-windowValidChecks-false', (m) => { m.windowValidChecks = { ...m.windowValidChecks, slotsBeforeLockZero: false }; }],
    ['recompute-slotsBeforeLock-1', (m) => { m.slotsBeforeLock = 1; }],
    ['probe-preWindow-1.3', (m) => { m.probes.preWindow.ratioValues = [1.3]; }],
    ['probe-preLock-dev-25', (m) => { m.probes.preLock.maxDeviationPct = 25; }],
    ['load-60', (m) => { m.maxLoadPctObserved = 60; }],
    ['exit-code-1', (m) => { m.scriptExitCode = 1; }],
    ['drift-ratio-2', (m) => { m.inLockPostDriftRatio = 2; m.postDriftRatio = 2; }],
    ['fatal-error', (m) => { m.fatalError = 'boom'; }],
    ['cold-deck-sample-expected-mismatch', (m) => { m.sampleCounts['cold-deck'] = 15; }],
  ];
  let index = 0;
  for (const [label, mutate] of mutants) {
    index += 1;
    const meta = cloneJson(sharedMeta);
    mutate(meta);
    const target = writeJson(dir, `mutant-${index}.json`, meta);
    const res = runCliProcess(
      ['--outer-meta', target, '--milestone', 'both', '--expected-cold-samples', '16', '--json'],
      { cwd: dir },
    );
    assert.equal(res.status, 1, `${label}: stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.equal(res.stderr, '', label);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, false, label);
    assert.notDeepEqual(json, controlJson, `${label}: 篡改后结论必须与基线分叉（否则断言无牙）`);
    assert.ok(json.problems.length > 0, label);
    assert.ok(json.checks.some((c) => c.ok === false), `${label}: 至少一项检查必须转红`);
  }
});

// ---------------------------------------------------------------------------
// 10. Exported runCli / renderHumanResult (in-process real return codes)
// ---------------------------------------------------------------------------

test('m391: runCli 直接调用返回真实退出码（0/1/2/help）与 stdin 注入，renderHumanResult 输出中文结论', (t) => {
  const dir = makeTempDir(t, 'm391-inproc-');
  const metaPath = writeJson(dir, 'outerMeta.json', sharedMeta);
  const makeIo = (extra = {}) => {
    const io = { out: '', err: '', cwd: dir, ...extra };
    io.stdout = { write(chunk) { io.out += chunk; } };
    io.stderr = { write(chunk) { io.err += chunk; } };
    return io;
  };

  const ioOk = makeIo();
  assert.equal(runCli(['--outer-meta', metaPath, '--milestone', 'both', '--expected-cold-samples', '16', '--json'], ioOk), 0, ioOk.err);
  assert.equal(ioOk.err, '');
  assert.equal(JSON.parse(ioOk.out).ok, true);

  const ioStdin = makeIo({ readStdin: () => JSON.stringify(sharedMeta) });
  assert.equal(runCli(['--outer-meta', '-', '--json'], ioStdin), 0, ioStdin.err);
  assert.equal(JSON.parse(ioStdin.out).ok, true);

  const badMeta = cloneJson(sharedMeta);
  badMeta.windowValid = false;
  const badPath = writeJson(dir, 'bad-meta.json', badMeta);
  const ioReject = makeIo();
  assert.equal(runCli(['--outer-meta', badPath, '--milestone', 'm1'], ioReject), 1, ioReject.err);
  assert.equal(ioReject.err, '');
  assert.match(ioReject.out, /outerMeta 预检: 拒绝 \(REJECT\)/);
  assert.match(ioReject.out, /\[拒绝\] m1\.verifyM1WindowOuterMeta/);
  assert.match(ioReject.out, /问题汇总: [1-9]/);

  const ioBad = makeIo();
  assert.equal(runCli(['--nope'], ioBad), 2);
  assert.equal(ioBad.out, '');
  assert.ok(ioBad.err.includes('unknown argument --nope'));

  const ioHelp = makeIo();
  assert.equal(runCli(['--help'], ioHelp), 0);
  assert.equal(ioHelp.err, '');
  assert.ok(ioHelp.out.includes('usage: node tools/harness/check-outermeta.mjs'));

  const rendered = renderHumanResult(checkOuterMeta(badMeta));
  assert.match(rendered, /拒绝 \(REJECT\)/);
  assert.match(rendered, /m1\.verifyM1WindowOuterMeta/);
});
