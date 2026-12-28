// M387 tests: M2 formal window end-to-end runner (M378 lock protocol driver +
// M360 orchestrator + real M354/M346/M339 chain + CLI).
//
// Every fixture here is a SYNTHETIC test fixture (fake Playwright-shaped deps,
// fake M378 probe/fs/clock, synthetic outerMeta evidence): no Chrome/Playwright
// process is launched, no reports/ or out/ repo file is written (all lock/slot
// files and CLI outputs live in fresh os.tmpdir() directories removed in
// t.after), no real `.team/chrome.lock` or `.team/slots/` is touched, and no
// hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_RUN,
  M2_FORMAL_WINDOW_RUN_ALLOWED_TELEMETRY_KEYS,
  M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER,
  M2_FORMAL_WINDOW_RUN_DEFAULT_TASK,
  M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT,
  M2_FORMAL_WINDOW_RUN_EXIT_CODES,
  M2_FORMAL_WINDOW_RUN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS,
  M2_FORMAL_WINDOW_RUN_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS,
  M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS,
  buildM2FormalWindowRunPlan,
  parseArgs,
  runCli,
  runM2FormalWindowEndToEnd,
} from '../../tools/m2/formal-window-run.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import { CLEAN_WINDOW_DEFAULTS, computeWindowValid } from '../../tools/harness/clean-window.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../../tools/m1/formal-gate-schema.mjs';
import {
  M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_IN_WINDOW_PHASE_IDS,
  M2_WINDOW_PHASE_IDS,
  M2_WINDOW_PHASES,
  verifyWindowOuterMeta,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import { expectedColdDeckOrder } from '../../tools/m2/cold-deck-timing.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  M2_FORMAL_REQUIRED_REGION,
  M2_THRESHOLDS,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  M2_FORMAL_REQUIRED_GATE_COUNT,
  M2_FORMAL_VERDICT_SCHEMA_VERSION,
  evaluateM2FormalGateReport,
  renderM2FormalVerdictMarkdown,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  normalizeM2MeasurementBundle,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const RUNNER_PATH = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-run.mjs');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const NINE = [...M2_FORMAL_GAMES];
const TOKEN = 'm387-test-token-0123456789abcdef';
const SYNTHETIC_DISCLAIMER = 'synthetic m387 e2e fixture only (not real measured evidence)';
const VALID_TELEMETRY = Object.freeze({
  contextsOpenAtEnd: 0,
  openContextsAfterClose: 0,
  contextLeakMax: 0,
  contextTrackingValid: true,
});
const SIDE_CAR_COUNTS = Object.freeze({
  'cold-battle': 16,
  'steady-deck': 32,
  'steady-battle': 32,
});

const BUNDLE_FILES = Object.freeze({
  'compat/typora-compat.js': '/* synthetic compat fixture (m387 e2e) */ globalThis.__compat = 1;',
  'runtime/typora-runtime.js': '/* synthetic runtime fixture (m387 e2e) */ globalThis.__runtime = 1;',
});
const BUNDLE_ROLES = Object.freeze({ runtime: 'runtime/typora-runtime.js', compat: 'compat/typora-compat.js' });
const BUNDLE_INPUT = Object.freeze({ files: BUNDLE_FILES, roles: BUNDLE_ROLES });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function collectErrorCodes(result) {
  const codes = new Set();
  const visit = (list) => {
    if (!Array.isArray(list)) return;
    for (const e of list) {
      if (e && typeof e.code === 'string') codes.add(e.code);
      if (e && e.details && Array.isArray(e.details.errors)) visit(e.details.errors);
    }
  };
  visit(result.errors);
  if (result.outerMetaVerification && Array.isArray(result.outerMetaVerification.errors)) {
    visit(result.outerMetaVerification.errors);
  }
  return codes;
}

function assertDeepEqualJson(actual, expected, label) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), label);
}

function makeVirtualClock(start = 1_700_000_000_000) {
  let current = start;
  const sleeps = [];
  const nowCalls = [];
  return {
    now: () => {
      nowCalls.push(current);
      return current;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    advance: (ms) => { current += ms; },
    sleeps,
    nowCalls,
  };
}

function makeSpyFs() {
  const calls = {
    existsSync: 0,
    readFileSync: 0,
    openSync: [],
    writeFileSync: 0,
    writeSync: 0,
    renameSync: [],
    readdirSync: 0,
    unlinkSync: 0,
    rmSync: 0,
    mkdirSync: 0,
  };
  const spy = {
    existsSync: (target) => {
      calls.existsSync += 1;
      return fs.existsSync(target);
    },
    readFileSync: (target, enc) => {
      calls.readFileSync += 1;
      return fs.readFileSync(target, enc);
    },
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (...args) => {
      calls.writeFileSync += 1;
      return fs.writeFileSync(...args);
    },
    writeSync: (...args) => {
      calls.writeSync += 1;
      return fs.writeSync(...args);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      return fs.renameSync(from, to);
    },
    readdirSync: (...args) => {
      calls.readdirSync += 1;
      return fs.readdirSync(...args);
    },
    unlinkSync: (target) => {
      calls.unlinkSync += 1;
      throw new Error(`m387 runner must never unlink (${target})`);
    },
    rmSync: (target) => {
      calls.rmSync += 1;
      throw new Error(`m387 runner must never rm (${target})`);
    },
    mkdirSync: (...args) => {
      calls.mkdirSync += 1;
      return fs.mkdirSync(...args);
    },
  };
  return { fs: spy, calls };
}

function makeHarness(t, prefix = 'm387-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const teamDir = path.join(root, 'team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { root, teamDir, slotsDir, lockPath };
}

function releasedFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.startsWith('chrome.lock.released-'));
  } catch {
    return [];
  }
}

function wrapDrivers(driversRaw, hooks = {}) {
  const calls = {
    prepareWindow: 0,
    runColdDeckArm: 0,
    runOptinDual: 0,
    runPageErrorSweep: 0,
    runCircuitDrill: 0,
    readOuterMeta: 0,
  };
  const order = [];
  const contexts = {};
  const wrapped = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    wrapped[name] = async (ctx) => {
      calls[name] += 1;
      order.push(name);
      contexts[name] = ctx;
      if (typeof hooks[name] === 'function') return hooks[name](ctx, () => driversRaw[name](ctx));
      if (name === 'readOuterMeta') throw new Error('supplied readOuterMeta must never be invoked by M387');
      return driversRaw[name](ctx);
    };
  }
  return { drivers: wrapped, calls, order, contexts };
}

function withDriverOverride(driversRaw, name, overrideFn) {
  const out = {};
  for (const key of M2_WINDOW_DRIVER_NAMES) {
    out[key] = key === name ? overrideFn : driversRaw[key];
  }
  return out;
}

async function waitUntil(predicate, limit = 4000) {
  for (let i = 0; i < limit; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('waitUntil timed out');
}

// ---------------------------------------------------------------------------
// Synthetic fixtures (same contracts as M360 / M364)
// ---------------------------------------------------------------------------

function makeM343Traces(games = ['clash-royale', 'boxhead']) {
  const tap = {
    installed: true,
    version: 'm2-event-tap/1',
    order: 1,
    dropped: 0,
    events: [{ order: 1, kind: 'listener', type: 'click', target: 'div#app', currentTarget: 'div#app', defaultPrevented: false }],
    error: null,
  };
  const traces = [];
  for (const gameId of games) {
    for (const arm of ['native', 'opt-in', 'opt-in-again', 'native-again']) {
      const isOptIn = arm.startsWith('opt-in');
      traces.push({
        gameId,
        arm,
        steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', children: [] }, screens: {}, probes: {} } }],
        pageErrors: [],
        consoleErrors: [],
        flowError: null,
        completedArm: true,
        expectedSteps: 1,
        eventTap: tap,
        optInReadback: isOptIn
          ? { installed: true, tierCounts: { l1: 3 }, fallbackEventsByReason: { X: 0 }, stats: {} }
          : { installed: false, installError: null, tierCounts: null, fallbackEventsByReason: null, stats: null },
      });
    }
  }
  return traces;
}

function makeM343PartialReport() {
  const report = buildOptInP0Section({
    rawTraces: makeM343Traces(),
    games: ['clash-royale', 'boxhead'],
    environment: { platform: 'win32-x64', fake: true, fixture: SYNTHETIC_DISCLAIMER },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
  assert.equal(report.ok, true, 'M343 synthetic fixture must be green');
  assert.equal(report.p0Projection.formalSchemaCompliant, false);
  return cloneJson(report);
}

function makeM343FormalCompliantReport({ onlyReference = 0 } = {}) {
  const report = makeM343PartialReport();
  report.p0Projection.formalSchemaCompliant = true;
  report.p0Projection.snapshot.onlyReference = onlyReference;
  report.p0Projection.snapshot.onlyAdapted = 0;
  report.p0Projection.snapshot.onlyReferenceMeasured = true;
  report.p0Projection.snapshot.onlyAdaptedMeasured = true;
  return report;
}

function makeM343RunReport(p0Report) {
  return {
    schemaVersion: 'm2-optin-local-dual-run/1',
    mission: 'M343',
    status: 'completed',
    ok: p0Report && p0Report.ok === true,
    games: ['clash-royale', 'boxhead'],
    p0: p0Report,
  };
}

function makeColdDeckDeps(options = {}) {
  const state = { newContexts: 0, closed: 0, measures: 0 };
  const auditFrameMs = options.auditFrameMs ?? 12;
  const auditWall = options.auditWall ?? 35;
  const coldDeck = {
    newContext: async () => {
      state.newContexts += 1;
      const id = state.newContexts;
      return {
        id,
        async close() { state.closed += 1; },
      };
    },
    measure: async (_context, step) => {
      state.measures += 1;
      return {
        sampleId: `cd-${step.seq}`,
        peak: { frameMs: step.arm === 'audit' ? auditFrameMs : 9 },
        syncMs: 3,
        rowT: 80,
        wallToSettled: step.arm === 'audit' ? auditWall : 30,
        assertOk: true,
        targetVisibleEnd: true,
        settled: true,
        cappedOut: false,
        loadPct: 10,
        excluded: false,
      };
    },
  };
  return { coldDeck, state };
}

function notWhiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 42,
    rootTextLength: 42,
    contentElementCount: 3,
  };
}

class E2EPage extends EventEmitter {
  async addInitScript() {}
  async evaluate(fn) {
    if (fn === installUnhandledRejectionHookInPage) return { installed: true, already: false };
    if (fn === readUnhandledRejectionsInPage) return { installed: true, events: [] };
    if (fn === whiteScreenProbeInPage) return notWhiteProbe();
    throw new Error(`fake page: unexpected evaluate ${fn && fn.name}`);
  }
}

function makePageErrorDeps(options = {}) {
  const state = { newContexts: 0, closed: 0, pages: [], driveCalls: 0 };
  const browser = {
    async newContext(opts) {
      state.newContexts += 1;
      const context = new EventEmitter();
      context.opts = opts;
      context.closed = false;
      context.newPage = async () => {
        const page = new E2EPage();
        state.pages.push(page);
        return page;
      };
      context.close = async () => {
        if (context.closed) return;
        context.closed = true;
        context.emit('close');
        state.closed += 1;
      };
      return context;
    },
  };
  const drivePage = async ({ page, gameId }) => {
    state.driveCalls += 1;
    if (options.emitPageError === true && gameId === 'boxhead') {
      page.emit('pageerror', new Error('synthetic pageerror for mutation'));
    }
    return {
      steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
      flowError: null,
      completedArm: true,
      expectedSteps: 1,
    };
  };
  return { pageErrorSweep: { browser, drivePage }, state };
}

function makeRedBrowserDriver() {
  // F-6b: runner returns a nested circuit-drill/1 section, which the driver
  // rejects fail-closed (circuit-drill-schema-unsupported) at the
  // circuit-drill phase. A shape-valid but value-red flat node is honest red
  // evidence instead (assembled, then rejected by the evaluator).
  return async () => ({ schemaVersion: 'circuit-drill/1', summary: { ok: true } });
}

function makeHostEnvironment(overrides = {}) {
  return {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113' },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    git: { sha: '0123456789abcdef0123456789abcdef01234567' },
    wasm: {
      layoutKernelSha256: 'c'.repeat(64),
      fontSha256: 'd'.repeat(64),
    },
    fixture: SYNTHETIC_DISCLAIMER,
    ...overrides,
  };
}

function makeE2EDeps(overrides = {}) {
  const cold = makeColdDeckDeps(overrides.coldDeck);
  const pe = makePageErrorDeps(overrides.pageError);
  const dualSeen = { calls: 0 };
  const dualRunner = overrides.dualRunner ?? (async () => {
    dualSeen.calls += 1;
    return makeM343RunReport(makeM343FormalCompliantReport());
  });
  const prepare = { bundle: BUNDLE_INPUT, environment: makeHostEnvironment() };
  for (const key of Object.keys(overrides.prepare || {})) prepare[key] = overrides.prepare[key];
  const deps = {
    prepare,
    coldDeck: cold.coldDeck,
    dualRun: { runner: dualRunner, games: ['clash-royale', 'boxhead'] },
    pageErrorSweep: pe.pageErrorSweep,
    circuitDrill: overrides.circuitDrill || { runner: async () => ({
      windowMs: 1000,
      pinThreshold: 5,
      l3FallbackCount: 8,
      pinnedToL3: true,
      pinnedAtFallback: 6,
      irAttemptsWhilePinned: 0,
      offscreenUnpinVerified: true,
      pinnedAfterOffscreen: false,
      probeComplexity: {
        complexity: 'O(changed-slots)',
        wholeTreeSignaturePerFrame: false,
        changedSlotsCounts: [0, 100, 200, 400],
        probeIterations: [0, 100, 200, 400],
      },
    }) },
  };
  return { deps, coldState: cold.state, peState: pe.state, dualSeen };
}

function makeGreenDrivers(overrides = {}) {
  const e2e = makeE2EDeps(overrides);
  return { ...e2e, driversRaw: createM2FormalWindowDrivers(e2e.deps) };
}

function makeRunnerOptions(t, drivers, overrides = {}) {
  const h = makeHarness(t);
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  const probeCalls = [];
  const probePhases = [];
  const options = {
    dryRun: false,
    teamDir: h.teamDir,
    drivers,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    owner: 'm387-test',
    task: 'M387',
    probeBaseline: 100,
    probeChrome: async (ctx) => {
      probeCalls.push(ctx && ctx.phase === 'health' ? `health:${ctx.healthLabel}` : (ctx && ctx.phase));
      return 0;
    },
    runProbes: async (phase) => {
      probePhases.push(phase);
      return 100;
    },
    healthPollMs: 0,
    loadSamples: [12],
    generatedAt: FIXED_GENERATED_AT,
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: { ...VALID_TELEMETRY },
    ...overrides,
  };
  return {
    options, ...h, clock, spyFs, calls, probeCalls, probePhases,
  };
}

function makeCaptureIo(overrides = {}) {
  const out = [];
  const err = [];
  const stdout = { write: (chunk) => { out.push(String(chunk)); return true; } };
  const stderr = { write: (chunk) => { err.push(String(chunk)); return true; } };
  return {
    io: { stdout, stderr, ...overrides },
    out,
    err,
    stdoutText: () => out.join(''),
    stderrText: () => err.join(''),
  };
}

function extractJsonFromText(text) {
  const start = text.indexOf('{');
  assert.ok(start >= 0, 'expected JSON object in text');
  return JSON.parse(text.slice(start));
}

function assertFailClosedRefusal(result, label, expectedStage, expectedCode) {
  assert.equal(result.ok, false, `${label}: ok 必须 false`);
  assert.equal(result.dryRun, false, label);
  assert.equal(result.exitCode, 2, `${label}: exitCode 必须 2`);
  assert.equal(result.formalPass, false, label);
  assert.equal(result.bundle, null, `${label}: bundle 必须 null`);
  assert.equal(result.report, null, `${label}: report 必须 null`);
  assert.equal(result.verdict, null, `${label}: verdict 必须 null`);
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, `${label}: 必须给出结构化错误`);
  if (expectedStage !== undefined) assert.equal(result.stage, expectedStage, `${label}: stage`);
  if (expectedCode !== undefined) {
    const codes = collectErrorCodes(result);
    assert.ok(codes.has(expectedCode), `${label}: 期望错误代码 ${expectedCode}，实际 ${JSON.stringify([...codes])}`);
  }
}

// ---------------------------------------------------------------------------
// 1. Purity & locked constants
// ---------------------------------------------------------------------------

test('m387: module is pure Node/LF, delegates lock protocol to M378, never deletes lock files, exports locked constants', () => {
  const source = fs.readFileSync(RUNNER_PATH, 'utf8');
  assert.ok(!source.includes('\r'), 'formal-window-run.mjs 必须为纯 LF');
  assert.ok(!/\bfrom\s+['"]node:child_process['"]/.test(source), '不得导入 child_process');
  assert.ok(!/\bplaywright\b|\blaunchBrowser\b|\blaunch\s*\(/.test(source), '不得启动浏览器');
  assert.ok(!/\bnew Function\b|\beval\s*\(/.test(source), '不得动态求值');
  assert.ok(!/\bprocess\.exit\s*\(/.test(source), '不得调用 process.exit（设置 exitCode 即可）');
  assert.ok(!/\bopenSync\s*\(/.test(source), 'runner 不得自己 openSync 建锁（原子 wx 建锁只能经 M378）');
  assert.ok(!/\brmSync\s*\(|\brmdirSync\s*\(/.test(source), 'runner 不得删除文件/目录');
  const unlinkLines = source.split('\n').filter((line) => line.includes('unlinkSync'));
  assert.equal(unlinkLines.length, 1, 'unlinkSync 只允许出现一次（CLI 临时输出文件清理）');
  assert.ok(unlinkLines[0].includes('tmpPath'), '唯一的 unlinkSync 必须仅用于 CLI 临时输出文件清理（m387tmp）');
  assert.ok(source.includes('runFormalWindowLockDriver('), '必须委托 M378 runFormalWindowLockDriver 执行锁协议');
  assert.ok(source.includes('runM2FormalWindow('), '必须委托 M360 runM2FormalWindow 执行编排器');
  assert.ok(source.includes('verifyWindowOuterMeta('), '必须用 M360 verifyWindowOuterMeta 直接对拍 outerMeta');

  assert.equal(M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION, 'audit-m2-formal-window-run/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_KIND, 'audit-m2-formal-window-run');
  assert.equal(M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION, 'audit-m2-formal-window-run-plan/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_PLAN_KIND, 'audit-m2-formal-window-run-plan');
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION, 'audit-m2-chrome-lock-protocol-plan/1');
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND, 'audit-m2-chrome-lock-protocol-plan');
  assert.deepEqual(M2_FORMAL_WINDOW_RUN_EXIT_CODES, { FORMAL_PASS: 0, EVALUATOR_REJECT: 1, ERROR: 2 });
  assert.equal(M2_FORMAL_WINDOW_RUN_DEFAULT_OWNER, 'audit');
  assert.equal(M2_FORMAL_WINDOW_RUN_DEFAULT_TASK, 'm2-formal-window');
  assert.equal(M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT, 'createFormalWindowRunDeps');
  assert.deepEqual(M2_FORMAL_WINDOW_RUN_SAMPLE_COUNT_BLOCKS, ['cold-deck', 'cold-battle', 'steady-deck', 'steady-battle']);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS], ['contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid', 'loadSamples']);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN_ALLOWED_TELEMETRY_KEYS], [...M2_FORMAL_WINDOW_RUN_TELEMETRY_KEYS]);
  assert.equal(M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields.length, 27);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields, M1_FORMAL_REQUIRED_OUTER_META_FIELDS);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields, FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS);
  assert.equal(Object.isFrozen(M2_FORMAL_WINDOW_RUN), true);

  // Clean-window / M2 hard gates are inherited unchanged (never relaxed here).
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs, CLEAN_WINDOW_DEFAULTS.drainPollMs);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.drainMaxMs, 1500000);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.windowProbeMaxDeviation, 0.25);
  assert.equal(FORMAL_WINDOW_LOCK_DEFAULTS.loadMaxPct, 60);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.DRAIN_TIMEOUT, 99);
  assert.equal(M2_THRESHOLDS.frameMs.target, 20);
  assert.equal(M2_THRESHOLDS.frameMs.upper, 25);
  assert.equal(M2_THRESHOLDS.wallToSettled.target, 40);
  assert.equal(M2_THRESHOLDS.wallToSettled.upper, 50);

  assert.deepEqual(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((s) => s.id), [
    'pre-lock-prep',
    'outer-pre-probe',
    'pre-lock-probe',
    'drain',
    'atomic-lock-create',
    'post-lock-recheck',
    'pre-window-probe',
    'in-window-orchestrator-phases',
    'post-window-probe',
    'load-aggregation',
    'post-chrome-wait',
    'release-by-ownership-rename',
    'outer-post-probe',
    'outer-meta-finalize',
    'post-window-orchestrator-phases',
  ]);
  assert.equal(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.length, 15);
  assertDeepFrozen(M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS);
});

// ---------------------------------------------------------------------------
// 2. Dry-run default: plan only, zero side effects
// ---------------------------------------------------------------------------

test('m387: dry-run default returns M360 phases + chrome.lock protocol plan and touches nothing (drivers/probes/clock/fs/lock)', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(driversRaw);
  const h = makeHarness(t, 'm387-dry-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  let probeChromeCalls = 0;
  let probeCalls = 0;
  const options = {
    teamDir: h.teamDir,
    drivers,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    probeChrome: async () => { probeChromeCalls += 1; return 0; },
    runProbes: async () => { probeCalls += 1; return 100; },
    probeBaseline: 100,
    token: TOKEN,
  };
  const result = await runM2FormalWindowEndToEnd(options);

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.executed, false);
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.stage, 'dry-run');
  assert.equal(result.exitCode, 0);
  assert.equal(result.formalPass, false);
  assert.equal(result.windowValid, false);
  assert.equal(result.lock, null);
  assert.equal(result.outerMeta, null);
  assert.equal(result.outerMetaVerification, null);
  assert.equal(result.orchestrator, null);
  assert.equal(result.bundle, null);
  assert.equal(result.report, null);
  assert.equal(result.verdict, null);
  assertDeepFrozen(result);

  // ---- zero side effects: no driver, probe, clock, fs, lock or slot touched
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(calls[name], 0, `dry-run 不得调用驱动 ${name}`);
  assert.equal(probeChromeCalls, 0, 'dry-run 不得调用 probeChrome');
  assert.equal(probeCalls, 0, 'dry-run 不得调用 runProbes');
  assert.equal(clock.nowCalls.length, 0, 'dry-run 不得读取时钟');
  assert.equal(clock.sleeps.length, 0);
  assert.equal(fsCalls.existsSync, 0);
  assert.equal(fsCalls.readFileSync, 0);
  assert.equal(fsCalls.openSync.length, 0);
  assert.equal(fsCalls.writeFileSync, 0);
  assert.equal(fsCalls.writeSync, 0);
  assert.equal(fsCalls.renameSync.length, 0);
  assert.equal(fsCalls.readdirSync, 0);
  assert.equal(fsCalls.unlinkSync, 0);
  assert.equal(fsCalls.mkdirSync, 0);
  assert.equal(fs.existsSync(h.lockPath), false, 'dry-run 不得创建 chrome.lock');
  assert.deepEqual(fs.readdirSync(h.slotsDir), [], 'dry-run 不得写 slots');
  assert.deepEqual(releasedFiles(h.teamDir), []);

  // ---- plan content: M360 10 phases + chrome.lock protocol precheck plan
  const plan = result.plan;
  assert.equal(plan.ok, true);
  assert.equal(plan.ready, true);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.schemaVersion, M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION);
  assert.equal(plan.kind, M2_FORMAL_WINDOW_RUN_PLAN_KIND);
  assert.equal(plan.windowId, 'm2-formal-window');
  assert.equal(plan.phaseTimeoutMs, M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(plan.phases.length, 10);
  assert.deepEqual(plan.phases.map((p) => p.id), M2_WINDOW_PHASE_IDS);
  assert.ok(plan.phases.every((p) => p.status === 'pending' && p.failure === null));
  assert.deepEqual(plan.phases.map((p) => p.inWindow), M2_WINDOW_PHASES.map((p) => p.inWindow));
  assert.deepEqual(plan.inWindowPhaseIds, M2_WINDOW_IN_WINDOW_PHASE_IDS);
  assert.deepEqual(plan.postWindowPhaseIds, ['outer-meta', 'cold-deck-binding', 'bundle-assembly', 'producer', 'evaluator']);
  assert.equal(plan.drivers.ready, true);
  assert.deepEqual(plan.drivers.required, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(plan.drivers.missing, []);
  assert.deepEqual(plan.games.preferred, ['clash-royale', 'boxhead']);
  assert.deepEqual(plan.games.sweep, NINE);
  assert.deepEqual(plan.lockedThresholds, {
    frameMs: { target: 20, upper: 25 },
    wallToSettled: { target: 40, upper: 50 },
  });
  assert.deepEqual(plan.guards, {
    browserLaunchedByRunner: false,
    lockTouchedInDryRun: false,
    lockCreatedByRunner: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    telemetryFabricated: false,
  });

  const lp = plan.lockProtocol;
  assert.equal(lp.schemaVersion, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION);
  assert.equal(lp.kind, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND);
  assert.equal(lp.requiredOuterMetaFieldCount, 27);
  assert.deepEqual(lp.requiredOuterMetaFields, FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS);
  assert.equal(lp.steps.length, 15);
  assert.deepEqual(lp.steps.map((s) => s.id), M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((s) => s.id));
  assert.deepEqual(lp.steps.map((s) => s.order), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.equal(lp.lockTarget.explicit, true);
  assert.equal(lp.lockTarget.lockPath, path.resolve(h.lockPath));
  assert.equal(lp.lockTarget.slotsDir, path.resolve(h.slotsDir));
  assert.equal(lp.probeBaseline, 100);
  assert.equal(lp.configured.drainPollMs, FORMAL_WINDOW_LOCK_DEFAULTS.drainPollMs);
  assert.equal(lp.configured.drainMaxMs, FORMAL_WINDOW_LOCK_DEFAULTS.drainMaxMs);
  assert.equal(lp.configured.windowProbeMaxDeviation, 0.25);
  assert.equal(lp.configured.loadMaxPct, 60);
  assert.equal(lp.configured.postChromeWaitMs, 15000);
  assert.equal(lp.preconditions.length, 7);
  assert.ok(lp.preconditions.every((c) => c.satisfied === true), JSON.stringify(lp.preconditions));
  assert.deepEqual(lp.releasePolicy, {
    mode: 'rename',
    neverDelete: true,
    ownershipProof: 'pid+token',
    releasedNamePattern: 'chrome.lock.released-<ts>',
    foreignLockUntouched: true,
  });
  assert.deepEqual(plan.errors, []);
});

test('m387: buildM2FormalWindowRunPlan is deterministic and reports missing drivers/readiness without throwing', () => {
  const planA = buildM2FormalWindowRunPlan({ teamDir: 'C:/tmp/m387-plan', probeBaseline: 88 });
  const planB = buildM2FormalWindowRunPlan({ teamDir: 'C:/tmp/m387-plan', probeBaseline: 88 });
  assertDeepEqualJson(planA, planB, 'plan 必须确定性（同输入同输出）');
  assertDeepFrozen(planA);
  assert.equal(planA.ok, true);
  assert.equal(planA.ready, false);
  assert.deepEqual(planA.drivers.missing, [...M2_WINDOW_DRIVER_NAMES]);
  assert.equal(planA.drivers.ready, false);
  const missingCodes = planA.readiness.missing.map((item) => item.code);
  assert.ok(missingCodes.includes('missing-injectable'));
  assert.equal(missingCodes.filter((c) => c === 'missing-driver').length, 6);
  assert.equal(missingCodes.includes('missing-lock-target'), false, 'teamDir 已提供');
  assert.equal(missingCodes.includes('missing-probe-baseline'), false, 'probeBaseline 已提供');

  const empty = buildM2FormalWindowRunPlan();
  assert.equal(empty.ok, true);
  assert.equal(empty.ready, false);
  const emptyCodes = empty.readiness.missing.map((item) => item.code);
  assert.ok(emptyCodes.includes('missing-lock-target'));
  assert.ok(emptyCodes.includes('missing-probe-baseline'));
  assert.equal(empty.lockProtocol.lockTarget.explicit, false);
  assert.equal(empty.lockProtocol.lockTarget.lockPath, null);
  assert.equal(empty.lockProtocol.lockTarget.slotsDir, null);

  // Explicit lockPath + slotsDir satisfies the lock target without teamDir.
  const split = buildM2FormalWindowRunPlan({
    lockPath: 'C:/tmp/team/chrome.lock',
    slotsDir: 'C:/tmp/team/slots',
    probeBaseline: 50,
  });
  assert.equal(split.lockProtocol.lockTarget.explicit, true);
  assert.equal(split.ready, false); // drivers/probeChrome still missing
  assert.equal(split.readiness.missing.some((m) => m.code === 'missing-lock-target'), false);
});

// ---------------------------------------------------------------------------
// 3. Option validation & forbidden threshold overrides before any side effect
// ---------------------------------------------------------------------------

test('m387: forbidden threshold/window-policy overrides and unknown keys are rejected before any driver/probe/fs side effect', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(driversRaw);
  const forbidden = ['thresholds', 'thresholdsOverride', 'thresholdsOverrideInput', 'windowPolicy', 'policy', 'maxLoadPct', 'minSampleCounts'];
  for (const key of forbidden) {
    const plan = buildM2FormalWindowRunPlan({ [key]: { frameMs: 999 }, dryRun: false });
    assert.equal(plan.ok, false, `${key} 必须被拒绝`);
    assert.ok(plan.errors.some((e) => e.code === 'threshold-override-rejected' && e.path === key), `${key}: ${JSON.stringify(plan.errors)}`);
  }

  const dry = await runM2FormalWindowEndToEnd({ thresholds: { frameMs: 999 } });
  assert.equal(dry.ok, false);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.exitCode, 2);
  assert.ok(dry.errors.some((e) => e.code === 'threshold-override-rejected'));

  const { options, spyFs, calls: fsCalls, clock } = makeRunnerOptions(t, drivers, {
    thresholds: { frameMs: 999 },
  });
  let probeChromeCalls = 0;
  options.probeChrome = async () => { probeChromeCalls += 1; return 0; };
  const result = await runM2FormalWindowEndToEnd(options);
  assertFailClosedRefusal(result, 'threshold override execute', 'preflight', 'threshold-override-rejected');
  assert.equal(result.executed, false);
  assert.equal(drivers && calls.prepareWindow, 0);
  assert.equal(probeChromeCalls, 0);
  assert.equal(fsCalls.openSync.length, 0);
  assert.equal(fsCalls.existsSync, 0, 'preflight refusal 不得触碰 fs');
  assert.equal(fs.existsSync(options.teamDir + '/chrome.lock'), false);
  assert.equal(clock.nowCalls.length, 0, 'preflight refusal 应在读时钟前终止');
});

test('m387: option validation rejects unknown keys, invalid types, conflicting aliases, non-plain/hostile options (table)', () => {
  const cases = [
    ['non-plain options array', [], 'invalid-options'],
    ['hostile getter options', Object.defineProperty({}, 'teamDir', { enumerable: true, get() { throw new Error('boom'); } }), 'unreadable-field'],
    ['unknown option', { foo: 1 }, 'unexpected-option'],
    ['snake_case option', { probe_baseline: 100 }, 'unexpected-option'],
    ['teamDir empty', { teamDir: '' }, 'invalid-option'],
    ['teamDir wrong type', { teamDir: 123 }, 'invalid-option'],
    ['teamDir + lockPath conflict', { teamDir: 'a', lockPath: 'b', slotsDir: 'c' }, 'lock-target-conflict'],
    ['probeChrome wrong type', { probeChrome: 'x' }, 'invalid-option'],
    ['probeBaseline zero', { probeBaseline: 0 }, 'invalid-option'],
    ['probeBaseline negative', { probeBaseline: -1 }, 'invalid-option'],
    ['probeBaseline NaN', { probeBaseline: NaN }, 'invalid-option'],
    ['conflicting probe baseline aliases', { probeBaseline: 100, baselineProbe: 90 }, 'conflicting-probe-baseline'],
    ['probeAggregate unknown', { probeAggregate: 'median-ish' }, 'invalid-option'],
    ['token empty', { token: '' }, 'invalid-option'],
    ['token wrong type', { token: 42 }, 'invalid-option'],
    ['pid zero', { pid: 0 }, 'invalid-option'],
    ['rootPid negative', { rootPid: -5 }, 'invalid-option'],
    ['owner empty', { owner: '' }, 'invalid-option'],
    ['quiet wrong type', { quiet: 'loud' }, 'invalid-option'],
    ['runProbes wrong type', { runProbes: 5 }, 'invalid-option'],
    ['fs wrong type', { fs: 7 }, 'invalid-option'],
    ['fs missing method', { fs: { existsSync() {}, readFileSync() {} } }, 'invalid-option'],
    ['drainPollMs NaN', { drainPollMs: NaN }, 'invalid-option'],
    ['windowProbeMaxDeviation zero', { windowProbeMaxDeviation: 0 }, 'invalid-option'],
    ['drainConsecutiveClean zero', { drainConsecutiveClean: 0 }, 'invalid-option'],
    ['drainMaxRounds 1.5', { drainMaxRounds: 1.5 }, 'invalid-option'],
    ['conflicting in-window timeout aliases', { inWindowTimeoutMs: 1000, runInWindowTimeoutMs: 2000 }, 'conflicting-in-window-timeout'],
    ['sampleCounts unknown block', { sampleCounts: { 'cold-frame': 3 } }, 'invalid-option'],
    ['sampleCounts non-integer', { sampleCounts: { 'cold-deck': 1.5 } }, 'invalid-option'],
    ['sampleCounts negative', { sampleCounts: { 'steady-deck': -1 } }, 'invalid-option'],
    ['windowTelemetry unknown key', { windowTelemetry: { openContexts: 0 } }, 'unexpected-option'],
    ['windowTelemetry wrong field type', { windowTelemetry: { contextTrackingValid: 'yes' } }, 'invalid-option'],
    ['windowTelemetry bad object', { windowTelemetry: 'nope' }, 'invalid-option'],
    ['signal wrong shape', { signal: { aborted: false } }, 'invalid-option'],
    ['drivers unexpected key', { drivers: { prepareWindow() {}, runColdDeckArm() {}, runOptinDual() {}, runPageErrorSweep() {}, runCircuitDrill() {}, readOuterMeta() {}, extraDriver() {} } }, 'unexpected-driver'],
    ['drivers non-function', { drivers: { prepareWindow: 'x' } }, 'invalid-driver'],
  ];
  for (const [label, input, expectedCode] of cases) {
    const plan = buildM2FormalWindowRunPlan(input);
    assert.equal(plan.ok, false, `${label}: plan 必须 ok=false`);
    assert.ok(plan.errors.some((e) => e.code === expectedCode), `${label}: 期望 ${expectedCode}，实际 ${JSON.stringify(plan.errors)}`);
  }
  // Valid split lock target + sampleCounts + telemetry shape stays ok.
  const goodPlan = buildM2FormalWindowRunPlan({
    lockPath: 'C:/tmp/team/chrome.lock',
    slotsDir: 'C:/tmp/team/slots',
    probeBaseline: 100,
    sampleCounts: { 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 },
    windowTelemetry: { contextsOpenAtEnd: 0, openContextsAfterClose: 0, contextLeakMax: 0, contextTrackingValid: true, loadSamples: [10, 12] },
    probeAggregate: 'median',
    inWindowTimeoutMs: 0,
    healthPollMs: 0,
  });
  assert.equal(goodPlan.ok, true, JSON.stringify(goodPlan.errors));
  assert.deepEqual(goodPlan.errors, []);
});

// ---------------------------------------------------------------------------
// 4. Full green end-to-end path (real M378 + M360 + M364 default drivers +
//    real M344 / M343 / M349 / M340 / M354 / M346 / M339) — synthetic fixture
// ---------------------------------------------------------------------------

test('m387: full green end-to-end run through real M378 + M360 + M354/M346/M339 (M364 default drivers, synthetic non-measured fixture)', async (t) => {
  const { driversRaw, coldState, peState, dualSeen } = makeGreenDrivers();
  const lockPathRef = { current: null };
  let lockDuringPrep = null;
  let lockDuringArms = null;
  let abortedDuringArms = null;
  const driverSignals = [];
  const { drivers, calls, order, contexts } = wrapDrivers(driversRaw, {
    prepareWindow: async (ctx, run) => {
      lockDuringPrep = fs.existsSync(lockPathRef.current);
      return run();
    },
    runColdDeckArm: async (ctx, run) => {
      lockDuringArms = fs.existsSync(lockPathRef.current);
      abortedDuringArms = ctx.signal.aborted;
      driverSignals.push(ctx.signal);
      return run();
    },
  });
  const runner = makeRunnerOptions(t, drivers, {
    windowId: 'win-m387-green',
    phaseTimeoutMs: 30000,
  });
  lockPathRef.current = runner.lockPath;

  const result = await runM2FormalWindowEndToEnd(runner.options);

  // ---- top-level verdict
  assert.equal(result.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(result.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.dryRun, false);
  assert.equal(result.executed, true);
  assert.equal(result.mode, 'execute');
  assert.equal(result.stage, 'complete');
  assert.equal(result.exitCode, 0);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict && result.verdict.rejectedReasons));
  assert.equal(result.windowValid, true);
  assert.equal(result.windowId, 'win-m387-green');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(result.errors, []);
  assertDeepFrozen(result);

  // ---- lock protocol ordering: prep outside lock, arms inside lock, lock released by rename
  assert.equal(lockDuringPrep, false, 'prepareWindow 必须在锁外执行');
  assert.equal(lockDuringArms, true, '窗内臂驱动必须在持锁期间执行');
  assert.equal(abortedDuringArms, false);
  assert.equal(driverSignals.length, 1);
  assert.equal(typeof driverSignals[0].aborted, 'boolean');
  assert.equal(driverSignals[0].aborted, true, '运行结束后 runAbort 信号应已中止（清理）');
  assert.deepEqual(order, ['prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill']);
  assert.equal(calls.prepareWindow, 1, 'prepareWindow 只调用一次（锁外预准备）');
  assert.equal(calls.runColdDeckArm, 1);
  assert.equal(calls.runOptinDual, 1);
  assert.equal(calls.runPageErrorSweep, 1);
  assert.equal(calls.runCircuitDrill, 1);
  assert.equal(calls.readOuterMeta, 0, '传入的 readOuterMeta 驱动绝不能被调用（M378 outerMeta 是唯一来源）');
  assert.equal(Object.isFrozen(contexts.runColdDeckArm), true);
  assert.equal(contexts.runColdDeckArm.phaseId, 'timing-abba');
  assert.equal(contexts.runColdDeckArm.inWindow, true);
  assert.equal(contexts.runColdDeckArm.timeoutMs, 30000);
  assert.equal(contexts.runColdDeckArm.windowId, 'win-m387-green');
  assert.equal(contexts.prepareWindow.phaseId, 'pre-lock-prep');
  assert.equal(contexts.prepareWindow.inWindow, false);
  assert.equal(contexts.prepareWindow.signal instanceof AbortSignal, true);

  // driver side effects (real M364 driver bindings)
  assert.equal(coldState.newContexts, 16);
  assert.equal(coldState.measures, 16);
  assert.equal(coldState.closed, 16);
  assert.equal(peState.newContexts, NINE.length);
  assert.equal(peState.driveCalls, NINE.length);
  assert.equal(peState.closed, NINE.length);
  assert.equal(dualSeen.calls, 1);

  // ---- fs side effects: exactly one atomic wx lock create + one ownership rename; never unlink/rm/mkdir
  assert.equal(runner.calls.openSync.length, 1, '只允许一次原子建锁 openSync');
  assert.equal(runner.calls.openSync[0].path, runner.lockPath);
  assert.equal(runner.calls.openSync[0].flags, 'wx');
  assert.ok(runner.calls.writeFileSync >= 1, '锁内容必须写入');
  assert.equal(runner.calls.renameSync.length, 1, '只允许一次归属释放 rename');
  assert.equal(runner.calls.renameSync[0][0], runner.lockPath);
  assert.ok(runner.calls.renameSync[0][1].startsWith(`${runner.lockPath}.released-`));
  assert.equal(runner.calls.unlinkSync, 0);
  assert.equal(runner.calls.rmSync, 0);
  assert.equal(runner.calls.mkdirSync, 0, '库模式不得创建目录/写任何其它文件');
  assert.equal(fs.existsSync(runner.lockPath), false, '释放后 chrome.lock 不得存在');
  const released = releasedFiles(runner.teamDir);
  assert.equal(released.length, 1);
  const releasedContent = fs.readFileSync(path.join(runner.teamDir, released[0]), 'utf8');
  assert.match(releasedContent, /owner=m387-test/);
  assert.match(releasedContent, /task=M387/);
  assert.match(releasedContent, /pid=4321/);
  assert.match(releasedContent, new RegExp(`token=${TOKEN}`));
  assert.match(releasedContent, /quiet=1/);

  // ---- lock summary (M378 result)
  assert.equal(result.lock.ok, true);
  assert.equal(result.lock.windowValid, true);
  assert.equal(result.lock.aborted, null);
  assert.equal(result.lock.abortedMessage, null);
  assert.equal(result.lock.release.released, true);
  assert.equal(result.lock.release.code, 'RELEASED');
  assert.equal(result.lock.release.lockExistsAfterRelease, false);
  assert.equal(result.lock.release.foreignLock, false);
  assert.equal(result.lock.release.mode, 'rename');
  assert.equal(result.lock.drain.ok, true);
  assert.equal(result.lock.drain.code, 'DRAINED');
  assert.equal(result.lock.drain.rounds, 2);
  assert.equal(result.lock.drain.drainTimedOut, false);
  assert.equal(result.lock.inWindow.ran, true);
  assert.equal(result.lock.inWindow.timedOut, false);
  assert.equal(result.lock.inWindow.threw, false);
  assert.equal(result.lock.inWindow.exitCode, 0);
  assert.deepEqual(runner.probePhases, ['preLock', 'preWindow', 'postWindow']);
  assert.ok(runner.probeCalls.filter((p) => p === 'drain').length >= 2);
  assert.ok(runner.probeCalls.includes('pre-lock-chrome'));
  assert.ok(runner.probeCalls.includes('health:post-lock'));
  assert.ok(runner.probeCalls.includes('health:child-start'));
  assert.ok(runner.probeCalls.indexOf('health:post-lock') < runner.probeCalls.indexOf('health:child-start'), 'post-lock 复核必须先于窗内子任务');

  // ---- 27-field outerMeta from M378
  const meta = result.outerMeta;
  assert.ok(meta && typeof meta === 'object');
  for (const field of FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS) {
    assert.equal(Object.prototype.hasOwnProperty.call(meta, field), true, `outerMeta 缺少 27 字段之一：${field}`);
  }
  assert.equal(FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(meta.windowValid, true);
  assert.equal(meta.exclusiveWindow, true);
  assert.deepEqual(meta.windowValidFailedChecks, []);
  assert.equal(meta.perfGateRecheckDivergence, false);
  assert.equal(meta.drainTimedOut, false);
  assert.equal(meta.slotsBeforeLock, 0);
  assert.equal(meta.preSlotsBeforeLock, 0);
  assert.equal(meta.postSlotsBeforeRelease, 0);
  assert.equal(meta.preChromeCount, 0);
  assert.equal(meta.postChromeCount, 0);
  assert.equal(meta.foreignChromeMax, 0);
  assert.equal(meta.foreignAccountingConsistent, true);
  assert.equal(meta.lockCreatedByWrapper, true);
  assert.equal(meta.lockHeldThroughout, true);
  assert.equal(meta.lockHeldThroughoutOuterRun, true);
  assert.equal(meta.lockMissingDuringRunCount, 0);
  assert.equal(meta.outerLockMissingCount, 0);
  assert.equal(meta.lockReleased, true);
  assert.equal(meta.lockExistsAfterRelease, false);
  assert.equal(meta.scriptExitCode, 0);
  assert.equal(meta.pageErrorsTotal, 0);
  assert.equal(meta.contextsOpenAtEnd, 0);
  assert.equal(meta.openContextsAfterClose, 0);
  assert.equal(meta.contextLeakMax, 0);
  assert.equal(meta.contextTrackingValid, true);
  assert.equal(meta.functionalPass, true);
  assert.equal(meta.fatalError, false);
  assert.equal(meta.probesPass, true);
  assert.equal(meta.preLockProbeRequired, true);
  assert.equal(meta.preLockProbePass, true);
  assert.equal(meta.allLoadsOk, true);
  assert.equal(meta.maxLoadPctObserved, 12);
  assert.deepEqual(meta.sampleCounts, {
    'cold-deck': 16,
    'cold-battle': 16,
    'steady-deck': 32,
    'steady-battle': 32,
  });
  assert.equal(meta.probes.preLock.pass, true);
  assert.equal(meta.probes.preWindow.pass, true);
  assert.equal(meta.probes.postWindow.pass, true);
  assert.equal(meta.inLockPostDriftRatio, 1);
  assert.equal(meta.postDriftRatio, 1);
  assert.equal('outerPostDriftRatio' in meta, false, '未配置 outer 探针时不得伪造 outerPostDriftRatio');
  // runner must not fabricate or leave windowValidFailedChecks non-empty
  const directValid = computeWindowValid(meta);
  assert.equal(directValid.windowValid, true, JSON.stringify(directValid.failed));

  assert.deepEqual(result.sampleCounts, meta.sampleCounts);
  assert.deepEqual(result.sampleCountsProvenance, {
    'cold-deck': 'measured:cold-deck-samples',
    'cold-battle': 'injected-sidecar',
    'steady-deck': 'injected-sidecar',
    'steady-battle': 'injected-sidecar',
  });
  assert.deepEqual(result.sampleCountsMissingBlocks, []);

  // ---- M360 verifyWindowOuterMeta agreement + direct cross-check
  const directVerify = verifyWindowOuterMeta(meta, { expectedColdSamples: 16 });
  assert.equal(result.outerMetaVerification.ok, true);
  assert.equal(result.outerMetaVerification.windowValid, true);
  assert.equal(result.outerMetaVerification.exclusiveWindow, true);
  assert.equal(result.outerMetaVerification.structureOk, true);
  assert.equal(result.outerMetaVerification.expectedColdSamples, 16);
  assert.deepEqual(result.outerMetaVerification.errors, []);
  assert.deepEqual(result.outerMetaVerification.failedChecks, []);
  assert.deepEqual(result.outerMetaVerification, directVerify, 'summary 的 outerMetaVerification 必须等于直接 verifyWindowOuterMeta(M378 outerMeta)');
  assert.deepEqual(result.outerMetaConsistency, {
    consistent: true,
    reasons: [],
    requiredFieldCount: 27,
    missingFields: [],
    lockWindowValid: true,
    m360VerifyOk: true,
    m360VerifyWindowValid: true,
    directVerifyOk: true,
    directVerifyWindowValid: true,
    expectedColdSamples: 16,
  });

  // ---- M360 10 phases all passed
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.formalPass, true);
  assert.equal(result.orchestrator.overallPass, true);
  assert.equal(result.orchestrator.state.status, 'passed');
  assert.equal(result.orchestrator.state.passedCount, 10);
  assert.deepEqual(result.orchestrator.phases.map((p) => p.id), M2_WINDOW_PHASE_IDS);
  assert.ok(result.orchestrator.phases.every((p) => p.status === 'passed' && p.failure === null));
  assert.deepEqual(result.orchestrator.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assert.deepEqual(result.orchestrator.artifactsSummary, {
    hasPrep: true,
    hasColdDeckReport: true,
    hasP0Report: true,
    hasPageErrors: true,
    hasCircuitDrill: true,
  });

  // ---- M354 bundle / M346 report / M339 verdict
  assert.equal(result.bundle.schemaVersion, 'audit-m2-measurement-bundle/1');
  assert.equal(result.bundle.kind, 'audit-m2-measurement-bundle');
  assert.equal(result.bundle.generatedAt, FIXED_GENERATED_AT);
  assert.equal('outerMeta' in result.bundle, false);
  assert.equal('windowValid' in result.bundle, false);

  assert.equal(result.report.schemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(result.report.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.equal(result.report.env.fixture, SYNTHETIC_DISCLAIMER, '报告必须保留 non-measured 合成夹具披露');
  assert.equal(result.report.evidenceLayers.measured.some((s) => typeof s === 'string' && s.includes('audit-bundle-binding')), true);
  assert.ok(result.report.evidenceLayers.unverified.length >= 1);
  assert.deepEqual(result.report.outerMeta, meta);
  assert.equal(result.report.intervalRuling.frameMs.zone, 'target-pass');
  assert.equal(result.report.intervalRuling.wallToSettled.zone, 'target-pass');
  assert.deepEqual(result.report.disclosure.regions, [{
    gameId: M2_FORMAL_REQUIRED_REGION.gameId,
    selector: M2_FORMAL_REQUIRED_REGION.selector,
    scope: M2_FORMAL_REQUIRED_REGION.scope,
  }]);
  assert.deepEqual(result.report.disclosure.liveFields, M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => ({ probe: f.probe, field: f.field })));

  assert.equal(result.verdict.verdictSchemaVersion, M2_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(result.verdict.formalPass, true, JSON.stringify(result.verdict.rejectedReasons));
  assert.equal(result.verdict.accepted, true);
  assert.equal(result.verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.passedCount, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.notMeasuredCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.window.windowValid, true);
  assert.equal(result.verdict.window.exclusiveWindow, true);
  assert.equal(result.verdict.window.outerMetaPresent, true);
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assertDeepFrozen(meta);
  assertDeepFrozen(result.report);
  assertDeepFrozen(result.verdict);

  // ---- independent re-verification of bundle/report through the real modules
  const normalized = normalizeM2MeasurementBundle(result.bundle);
  assert.equal(normalized.ok, true, JSON.stringify(normalized.errors));
  const produced = produceM2FormalGateReport({
    outerMeta: result.outerMeta,
    bundle: result.bundle,
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  const directVerdict = evaluateM2FormalGateReport(result.report);
  assert.equal(directVerdict.formalPass, true);
  assert.equal(directVerdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
});

test('m387: optional lock-outside runOuterProbe pass-through feeds outerPostDriftRatio and still passes M360 verifyWindowOuterMeta', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers } = wrapDrivers(driversRaw);
  const outerProbeCalls = [];
  const runner = makeRunnerOptions(t, drivers, {
    runOuterProbe: async (phase) => {
      outerProbeCalls.push(phase);
      return phase === 'outerPre' ? 100 : 99;
    },
  });
  const result = await runM2FormalWindowEndToEnd(runner.options);

  assert.equal(result.exitCode, 0, JSON.stringify(result.errors));
  assert.equal(result.ok, true);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict && result.verdict.rejectedReasons));
  assert.deepEqual(outerProbeCalls, ['outerPre', 'outerPost'], 'outerPre 在锁外前探，outerPost 在释放后探');
  assert.equal(result.outerMeta.outerProbeProvided, true);
  assert.equal(result.outerMeta.outerProbeFailed, false);
  assert.equal(result.outerMeta.outerPostDriftRatio, 0.99);
  assert.equal(result.outerMeta.windowValid, true);
  assert.equal(result.outerMetaVerification.ok, true);
  assert.deepEqual(result.outerMetaVerification, verifyWindowOuterMeta(result.outerMeta, { expectedColdSamples: 16 }));
  assert.equal(result.outerMetaConsistency.consistent, true);
  assert.equal(result.lock.release.released, true);
  assert.equal(fs.existsSync(runner.lockPath), false);
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 5. Report produced + evaluator REJECT -> exit 1
// ---------------------------------------------------------------------------

test('m387: report produced but evaluator REJECT (p0 onlyReference>0) -> ok=true, formalPass=false, exit 1, window valid', async (t) => {
  const { driversRaw } = makeGreenDrivers({
    dualRunner: async () => makeM343RunReport(makeM343FormalCompliantReport({ onlyReference: 1 })),
  });
  const { drivers } = wrapDrivers(driversRaw);
  const runner = makeRunnerOptions(t, drivers, { windowId: 'win-m387-reject' });
  const result = await runM2FormalWindowEndToEnd(runner.options);

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.formalPass, false);
  assert.equal(result.exitCode, 1, '报告产出但 evaluator REJECT 必须 exit 1');
  assert.equal(result.stage, 'complete');
  assert.equal(result.windowValid, true);
  assert.equal(result.outerMeta.windowValid, true);
  assert.equal(result.outerMetaVerification.ok, true);
  assert.equal(result.outerMetaConsistency.consistent, true);
  assert.deepEqual(result.errors, []);
  assert.ok(result.bundle && result.report && result.verdict, 'exit 1 必须产出 bundle/report/verdict');
  assert.equal(result.orchestrator.ok, true);
  assert.equal(result.orchestrator.formalPass, false);

  const verdict = result.verdict;
  assert.equal(verdict.formalPass, false);
  assert.equal(verdict.accepted, false);
  assert.equal(verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  const p0Snapshot = verdict.gates.find((g) => g.gateId === 'p0-snapshot');
  assert.ok(p0Snapshot && p0Snapshot.status === 'fail' && p0Snapshot.reason === 'only-reference', JSON.stringify(p0Snapshot));
  const rejected = verdict.rejectedReasons.map((r) => r.code);
  assert.ok(rejected.includes('p0-not-full-pass'));
  assert.ok(rejected.includes('gate-failed'));
  assert.equal(verdict.summary.windowValid, true, '窗口有效但门未过');
  // lock protocol still fully released even though verdict is REJECT
  assert.equal(result.lock.release.released, true);
  assert.equal(result.lock.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(runner.lockPath), false);
  assert.equal(releasedFiles(runner.teamDir).length, 1);
  assert.equal(runner.calls.openSync.length, 1);
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 6. Lock-window refusals: drain not clean / slot busy / foreign lock / EEXIST
// ---------------------------------------------------------------------------

test('m387: drain not clean (chrome busy, active slot, pre-existing foreign chrome.lock) -> exit 2, no lock created, prep only outside lock, foreign lock untouched', async (t) => {
  const variants = [
    {
      label: 'chrome busy (probeChrome=1)',
      overrides: { probeChrome: async () => 1 },
      expectForeign: false,
    },
    {
      label: 'active slot file present',
      overrides: {},
      setup: (runner) => {
        fs.writeFileSync(path.join(runner.slotsDir, 'slot-other-task.lock'), 'owner=other; task=other\n', 'utf8');
      },
      expectForeign: false,
    },
    {
      label: 'pre-existing foreign chrome.lock',
      overrides: {},
      setup: (runner) => {
        fs.writeFileSync(runner.lockPath, 'owner=someone-else; task=other; pid=999; token=foreign-token\n', 'utf8');
      },
      expectForeign: true,
    },
  ];
  for (const variant of variants) {
    const { driversRaw } = makeGreenDrivers();
    const { drivers, calls } = wrapDrivers(driversRaw);
    const runner = makeRunnerOptions(t, drivers, {
      drainPollMs: 15000,
      drainMaxMs: 30000,
      ...variant.overrides,
    });
    if (variant.setup) variant.setup(runner);
    const result = await runM2FormalWindowEndToEnd(runner.options);

    assertFailClosedRefusal(result, variant.label, 'lock-window', 'lock-window-aborted');
    assert.equal(result.executed, true);
    assert.equal(result.windowValid, false);
    // M378 still returns its fail-closed skeleton outerMeta (no lock created, never verified by M360)
    assert.ok(result.outerMeta, `${variant.label}: M378 应返回 fail-closed skeleton outerMeta`);
    assert.equal(result.outerMeta.windowValid, false);
    assert.equal(result.outerMeta.lockCreatedByWrapper, false);
    assert.equal(result.outerMeta.lockReleased, false);
    assert.equal(result.outerMeta.aborted, 'drain-timeout');
    assert.equal(result.outerMeta.drainTimedOut, true);
    assert.equal(result.outerMeta.scriptExitCode, 99, 'drain 超时由 M378 记录协议退出码 99（DRAIN_TIMEOUT），不是伪造样本数字');
    assert.equal(result.orchestrator, null);
    assert.equal(result.outerMetaVerification, null);
    assert.equal(result.outerMetaConsistency, null);
    assert.equal(result.lock.aborted, 'drain-timeout', variant.label);
    assert.equal(result.lock.drain.ok, false);
    assert.equal(result.lock.drain.code, 'DRAIN_TIMEOUT');
    assert.equal(result.lock.drain.drainTimedOut, true);
    assert.equal(result.lock.drain.rounds, 3, variant.label);
    assert.equal(result.lock.drain.samples.length, 3);
    assert.equal(result.lock.release.code, 'NOT_ATTEMPTED');
    assert.equal(result.lock.release.released, false);
    assert.equal(result.lock.inWindow.ran, false);
    assert.equal(result.errors[0].aborted, 'drain-timeout');

    // prep ran exactly once outside the lock; arms never ran; no lock open attempted
    assert.equal(calls.prepareWindow, 1, `${variant.label}: 锁外 prep 应已执行`);
    assert.equal(calls.runColdDeckArm, 0);
    assert.equal(calls.runOptinDual, 0);
    assert.equal(calls.runPageErrorSweep, 0);
    assert.equal(calls.runCircuitDrill, 0);
    assert.deepEqual(runner.probePhases, ['preLock'], `${variant.label}: drain 前只跑了 preLock 探针`);
    assert.equal(runner.calls.openSync.length, 0, `${variant.label}: 不得尝试建锁`);
    assert.deepEqual(runner.calls.renameSync, [], `${variant.label}: 不得 rename 任何锁（含外来锁）`);
    assert.equal(releasedFiles(runner.teamDir).length, 0);
    if (variant.expectForeign) {
      assert.equal(fs.existsSync(runner.lockPath), true, '外来 chrome.lock 必须保持原样');
      assert.equal(
        fs.readFileSync(runner.lockPath, 'utf8'),
        'owner=someone-else; task=other; pid=999; token=foreign-token\n',
        '外来锁内容绝不能被改写',
      );
    } else {
      assert.equal(fs.existsSync(runner.lockPath), false);
    }
    assertDeepFrozen(result);
  }
});

test('m387: lock conflict EEXIST (foreign chrome.lock appears between drain and atomic create) -> abort, foreign lock untouched, exit 2', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(driversRaw);
  const runner = makeRunnerOptions(t, drivers, {
    probeChrome: async (ctx) => {
      if (ctx && ctx.phase === 'pre-lock-chrome') {
        fs.writeFileSync(runner.lockPath, 'owner=racer; task=race; pid=777; token=race-token\n', 'utf8');
      }
      return 0;
    },
  });
  const result = await runM2FormalWindowEndToEnd(runner.options);

  assertFailClosedRefusal(result, 'lock EEXIST', 'lock-window', 'lock-window-aborted');
  assert.equal(result.lock.aborted, 'lock-exists');
  assert.equal(result.lock.inWindow.ran, false);
  assert.equal(result.lock.release.code, 'NOT_ATTEMPTED');
  assert.ok(result.outerMeta);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.lockCreateCode, 'LOCK_EXISTS');
  assert.equal(result.outerMeta.foreignLockDetected, true);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMetaVerification, null);
  assert.equal(calls.prepareWindow, 1);
  assert.equal(calls.runColdDeckArm, 0, 'EEXIST 后不得启动任何窗内臂');
  assert.equal(runner.calls.openSync.length, 1);
  assert.equal(runner.calls.openSync[0].flags, 'wx');
  assert.deepEqual(runner.calls.renameSync, [], '绝不能 rename 外来锁');
  assert.equal(fs.existsSync(runner.lockPath), true);
  assert.equal(fs.readFileSync(runner.lockPath, 'utf8'), 'owner=racer; task=race; pid=777; token=race-token\n');
  assert.equal(releasedFiles(runner.teamDir).length, 0);
  assert.equal(result.errors[0].aborted, 'lock-exists');
});

// ---------------------------------------------------------------------------
// 7. In-window phase failures: fail closed, lock still released
// ---------------------------------------------------------------------------

test('m387: in-window phase failures fail closed but still release the lock by rename (pageerror red / circuit red / insufficient samples / p0 not ok)', async (t) => {
  const variants = [
    {
      label: 'pageerror sweep red (M356 collector emits pageerror)',
      build: () => makeGreenDrivers({ pageError: { emitPageError: true } }),
      failedPhase: 'pageerror-sweep',
      expectedCode: 'driver-threw',
      messageIncludes: '[m2-driver:pageerror-sweep-not-green]',
      expectPageErrorsNull: true,
      expectSampleCounts: true,
    },
    {
      label: 'circuit drill runner red flat node',
      build: () => makeGreenDrivers({ circuitDrill: { runner: makeRedBrowserDriver() } }),
      failedPhase: 'circuit-drill',
      expectedCode: 'driver-threw',
      messageIncludes: '[m2-driver:circuit-drill-schema-unsupported]',
      expectPageErrorsNull: false,
      expectSampleCounts: true,
    },
    {
      label: 'timing-abba insufficient samples (8 < 16)',
      build: () => {
        const green = makeGreenDrivers();
        const raw = withDriverOverride(green.driversRaw, 'runColdDeckArm', async () => {
          const order = expectedColdDeckOrder(8);
          return {
            samples: order.map((arm, seq) => ({
              arm,
              pairIndex: Math.floor(seq / 2),
              runOrder: seq,
              sampleId: `s${seq}`,
              block: 'cold-deck',
              peak: { frameMs: arm === 'audit' ? 12 : 9 },
              syncMs: 3,
              rowT: 80,
              wallToSettled: arm === 'audit' ? 35 : 30,
              assertOk: true,
              targetVisibleEnd: true,
              settled: true,
              cappedOut: false,
              loadPct: 10,
              excluded: false,
            })),
          };
        });
        return { ...green, driversRaw: raw };
      },
      failedPhase: 'timing-abba',
      expectedCode: 'timing-abba-insufficient-samples',
      messageIncludes: 'insufficient',
      expectPageErrorsNull: true,
      expectSampleCounts: false,
    },
    {
      label: 'p0 dual-run report ok=false',
      build: () => makeGreenDrivers({
        dualRunner: async () => ({ schemaVersion: 'm2-optin-local-dual-run/1', mission: 'M343', status: 'completed', ok: false, games: ['clash-royale', 'boxhead'], p0: { schemaVersion: 'm2-dom-p0-optin/1', ok: false } }),
      }),
      failedPhase: 'p0-dual-run',
      expectedCode: 'driver-threw',
      messageIncludes: '[m2-driver:optin-dual-not-ok]',
      expectPageErrorsNull: true,
      expectSampleCounts: true,
    },
  ];

  for (const variant of variants) {
    const green = variant.build();
    const { drivers, calls } = wrapDrivers(green.driversRaw);
    const runner = makeRunnerOptions(t, drivers, { windowId: `win-m387-fail-${variant.failedPhase}` });
    const result = await runM2FormalWindowEndToEnd(runner.options);

    assertFailClosedRefusal(result, variant.label, 'orchestrator');
    assert.equal(result.windowValid, false, variant.label);
    assert.equal(result.formalPass, false);
    assert.equal(result.lock.release.released, true, `${variant.label}: 窗内失败仍须释放锁`);
    assert.equal(result.lock.release.lockExistsAfterRelease, false);
    assert.equal(result.lock.release.code, 'RELEASED');
    assert.equal(fs.existsSync(runner.lockPath), false, `${variant.label}: 锁文件必须已 rename 释放`);
    assert.equal(releasedFiles(runner.teamDir).length, 1, `${variant.label}: 释放产物必须为 .released-<ts>`);
    assert.equal(runner.calls.openSync.length, 1);
    assert.equal(runner.calls.renameSync.length, 1);
    assert.equal(runner.calls.unlinkSync, 0);

    // outerMeta exists but is invalid; M360 never reached outer-meta verification
    assert.ok(result.outerMeta, `${variant.label}: M378 仍应产出 outerMeta`);
    assert.equal(result.outerMeta.windowValid, false);
    assert.equal(result.outerMeta.scriptExitCode, 1, variant.label);
    assert.equal(typeof result.outerMeta.fatalError, 'string', variant.label);
    assert.ok(result.outerMeta.fatalError.includes(variant.failedPhase) || result.outerMeta.fatalError.includes(variant.expectedCode), result.outerMeta.fatalError);
    assert.equal(result.outerMeta.functionalPass, null, '失败路径不得伪造 functionalPass');
    assert.equal(result.outerMetaVerification, null, 'M360 未到 outer-meta 阶段');
    assert.equal(result.outerMetaConsistency, null);
    assert.equal(result.orchestrator.ok, false);
    assert.equal(result.orchestrator.state.status, 'failed');
    assert.equal(result.orchestrator.state.failedPhaseId, variant.failedPhase);
    const failedRow = result.orchestrator.phases.find((p) => p.id === variant.failedPhase);
    assert.equal(failedRow.status, 'failed');
    const failedIndex = M2_WINDOW_PHASE_IDS.indexOf(variant.failedPhase);
    for (let i = failedIndex + 1; i < M2_WINDOW_PHASE_IDS.length; i += 1) {
      const row = result.orchestrator.phases.find((p) => p.id === M2_WINDOW_PHASE_IDS[i]);
      assert.equal(row.status, 'blocked', `${variant.label}: ${row.id} 必须 blocked`);
    }
    const codes = collectErrorCodes(result);
    assert.ok(codes.has(variant.expectedCode), `${variant.label}: 期望 ${variant.expectedCode}，实际 ${JSON.stringify([...codes])}`);
    assert.ok(JSON.stringify(result.errors).includes(variant.messageIncludes), `${variant.label}: 错误消息须含 ${variant.messageIncludes}`);
    assert.equal(calls.readOuterMeta, 0);
    if (variant.expectPageErrorsNull) {
      assert.equal(result.outerMeta.pageErrorsTotal, null, '失败的 pageerror 阶段不得伪造 0');
    } else {
      assert.equal(result.outerMeta.pageErrorsTotal, 0);
    }
    if (variant.expectSampleCounts) {
      assert.equal(result.sampleCounts['cold-deck'], 16);
    } else {
      assert.equal(result.outerMeta.sampleCounts, null, 'timing-abba 未通过时不得伪造 sampleCounts');
    }
    assertDeepFrozen(result);
  }
});

// ---------------------------------------------------------------------------
// 8. Post-window orchestrator failures after a valid verified window
// ---------------------------------------------------------------------------

test('m387: post-window orchestrator failure (bundle-assembly / cold-deck-binding) keeps verified window but emits no report (exit 2)', async (t) => {
  const variants = [
    {
      label: 'p0 partial projection (formalSchemaCompliant=false) rejected by M354 bundle assembly',
      build: () => makeGreenDrivers({ dualRunner: async () => makeM343RunReport(makeM343PartialReport()) }),
      failedPhase: 'bundle-assembly',
      expectedCode: 'bundle-assembly-rejected',
    },
    {
      label: 'timing overshoot (frameMs 30 / wall 60) rejected by M344 cold-deck binding',
      build: () => makeGreenDrivers({ coldDeck: { auditFrameMs: 30, auditWall: 60 } }),
      failedPhase: 'cold-deck-binding',
      expectedCode: 'cold-deck-report-not-accepted',
    },
  ];
  for (const variant of variants) {
    const green = variant.build();
    const { drivers } = wrapDrivers(green.driversRaw);
    const runner = makeRunnerOptions(t, drivers);
    const result = await runM2FormalWindowEndToEnd(runner.options);

    assertFailClosedRefusal(result, variant.label, 'orchestrator');
    assert.equal(result.windowValid, true, `${variant.label}: 干净窗本身有效（outerMeta 复核通过）`);
    assert.equal(result.outerMeta.windowValid, true);
    assert.equal(result.outerMetaVerification.ok, true, `${variant.label}: M360 phase 5 已通过 outerMeta 复核`);
    assert.equal(result.outerMetaVerification.windowValid, true);
    assert.equal(result.outerMetaConsistency.consistent, true);
    assert.equal(result.orchestrator.ok, false);
    assert.equal(result.orchestrator.state.failedPhaseId, variant.failedPhase);
    const codes = collectErrorCodes(result);
    assert.ok(codes.has(variant.expectedCode), `${variant.label}: 期望 ${variant.expectedCode}，实际 ${JSON.stringify([...codes])}`);
    // lock already released before the post-window phases ran
    assert.equal(result.lock.release.released, true);
    assert.equal(result.lock.release.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(runner.lockPath), false);
    assert.equal(releasedFiles(runner.teamDir).length, 1);
    assert.equal(result.bundle, null);
    assert.equal(result.report, null);
    assert.equal(result.verdict, null);
    assertDeepFrozen(result);
  }
});

// ---------------------------------------------------------------------------
// 9. outerMeta rejected by M360 verifyWindowOuterMeta -> fail closed, lock released
// ---------------------------------------------------------------------------

test('m387: outerMeta rejected by M360 verifyWindowOuterMeta (missing telemetry / missing sampleCounts blocks / postWindow drift / cold-deck sidecar conflict) -> exit 2, lock released, no fabricated data', async (t) => {
  const variants = [
    {
      label: 'missing windowTelemetry (context fields stay null, never fabricated)',
      overrides: { windowTelemetry: undefined },
      verifyFailedCheck: 'contextsClosedCleanly',
      expectedCode: 'outer-meta-window-declaration-conflict',
      extra: (result) => {
        assert.equal(result.outerMeta.contextsOpenAtEnd, null);
        assert.equal(result.outerMeta.openContextsAfterClose, null);
        assert.equal(result.outerMeta.contextLeakMax, null);
        assert.equal(result.outerMeta.contextTrackingValid, null);
        assert.equal(result.outerMeta.functionalPass, true, '功能臂本身仍为纯 Node 合成通过');
        assert.equal(result.outerMeta.error || result.outerMeta.fatalError, false);
      },
    },
    {
      label: 'missing sampleCounts sidecar blocks (zeros recorded honestly -> sampleCountsMeetMinimum fails)',
      overrides: { sampleCounts: undefined },
      verifyFailedCheck: 'sampleCountsMeetMinimum',
      expectedCode: 'outer-meta-window-declaration-conflict',
      extra: (result) => {
        assert.deepEqual(result.outerMeta.sampleCounts, {
          'cold-deck': 16,
          'cold-battle': 0,
          'steady-deck': 0,
          'steady-battle': 0,
        });
        assert.deepEqual(result.sampleCountsProvenance, {
          'cold-deck': 'measured:cold-deck-samples',
          'cold-battle': 'missing-recorded-as-0',
          'steady-deck': 'missing-recorded-as-0',
          'steady-battle': 'missing-recorded-as-0',
        });
        assert.deepEqual(result.sampleCountsMissingBlocks, ['cold-battle', 'steady-deck', 'steady-battle']);
      },
    },
    {
      label: 'postWindow probe drift 50% > 25%',
      overrides: { runProbes: async (phase) => (phase === 'postWindow' ? 150 : 100) },
      verifyFailedCheck: 'postWindowProbeWithin25Pct',
      expectedCode: 'outer-meta-window-declaration-conflict',
      extra: (result) => {
        assert.equal(result.outerMeta.probesPass, false);
        assert.equal(result.outerMeta.postWindowDriftPct, 50);
      },
    },
    {
      label: 'cold-deck sampleCounts sidecar conflict with measured samples',
      overrides: { sampleCounts: { 'cold-deck': 15, 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } },
      verifyFailedCheck: 'contextsClosedCleanly',
      expectedCode: 'outer-meta-window-declaration-conflict',
      expectedFatalErrorIncludes: '侧车=15',
      extra: (result) => {
        assert.equal(result.outerMeta.scriptExitCode, 2);
        assert.equal(result.outerMeta.sampleCounts, null, '冲突时不得产出 sampleCounts');
        assert.match(result.outerMeta.fatalError, /sampleCounts\.cold-deck/);
        assert.match(result.outerMeta.fatalError, /16/);
      },
    },
  ];

  for (const variant of variants) {
    const { driversRaw } = makeGreenDrivers();
    const { drivers } = wrapDrivers(driversRaw);
    const runner = makeRunnerOptions(t, drivers, variant.overrides);
    const result = await runM2FormalWindowEndToEnd(runner.options);

    assertFailClosedRefusal(result, variant.label, 'orchestrator');
    assert.equal(result.windowValid, false, variant.label);
    assert.equal(result.outerMeta.windowValid, false, variant.label);
    assert.equal(result.outerMetaVerification.ok, false, variant.label);
    assert.ok(
      result.outerMetaVerification.failedChecks.includes(variant.verifyFailedCheck),
      `${variant.label}: failedChecks 应包含 ${variant.verifyFailedCheck}，实际 ${JSON.stringify(result.outerMetaVerification.failedChecks)}`,
    );
    assert.equal(result.outerMetaConsistency.consistent, true, `${variant.label}: 直接复核应与 M360 一致（都拒绝）`);
    assert.equal(result.outerMetaConsistency.lockWindowValid, false);
    assert.equal(result.outerMetaConsistency.m360VerifyOk, false);
    assert.equal(result.outerMetaConsistency.directVerifyOk, false);
    assert.equal(result.outerMetaConsistency.missingFields.length, 0, '27 字段形状仍由 M378 完整产出');
    const codes = collectErrorCodes(result);
    assert.ok(codes.has(variant.expectedCode), `${variant.label}: 期望 ${variant.expectedCode}，实际 ${JSON.stringify([...codes])}`);
    assert.equal(result.orchestrator.ok, false);
    assert.equal(result.orchestrator.state.failedPhaseId, 'outer-meta');
    const outerMetaRow = result.orchestrator.phases.find((p) => p.id === 'outer-meta');
    assert.equal(outerMetaRow.status, 'failed');
    assert.equal(result.bundle, null);
    assert.equal(result.report, null);
    assert.equal(result.verdict, null);
    // lock must be released on every outerMeta rejection path
    assert.equal(result.lock.release.released, true, `${variant.label}: 仍须释放锁`);
    assert.equal(result.lock.release.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(runner.lockPath), false);
    assert.equal(releasedFiles(runner.teamDir).length, 1);
    assert.equal(runner.calls.renameSync.length, 1);
    if (variant.expectedFatalErrorIncludes) {
      assert.ok(result.outerMeta.fatalError.includes(variant.expectedFatalErrorIncludes), result.outerMeta.fatalError);
    }
    if (variant.extra) variant.extra(result);
    assertDeepFrozen(result);
  }
});

test('m387: preLock probe drift aborts before drain/lock (exit 2, no lock open, no released file)', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(driversRaw);
  const runnerProbePhases = [];
  const runner = makeRunnerOptions(t, drivers, {
    runProbes: async (phase) => {
      runnerProbePhases.push(phase);
      return phase === 'preLock' ? 150 : 100;
    },
  });
  const result = await runM2FormalWindowEndToEnd(runner.options);

  assertFailClosedRefusal(result, 'preLock probe drift', 'lock-window', 'lock-window-aborted');
  assert.equal(result.lock.aborted, 'pre-lock-probe-failed');
  assert.equal(result.lock.drain.code, 'NOT_RUN');
  assert.equal(result.lock.inWindow.ran, false);
  assert.ok(result.outerMeta);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.preLockProbePass, false);
  assert.equal(result.outerMeta.scriptExitCode, 95);
  assert.equal(result.outerMeta.lockCreatedByWrapper, false);
  assert.equal(result.outerMeta.lockReleased, false);
  assert.equal(result.outerMeta.aborted, 'pre-lock-probe-failed');
  assert.equal(result.outerMetaVerification, null);
  assert.equal(calls.prepareWindow, 1);
  assert.equal(calls.runColdDeckArm, 0);
  assert.deepEqual(runnerProbePhases, ['preLock'], 'preLock 失败后不得再跑排空/锁内探针');
  assert.equal(runner.calls.openSync.length, 0);
  assert.deepEqual(runner.calls.renameSync, []);
  assert.equal(fs.existsSync(runner.lockPath), false);
  assert.equal(releasedFiles(runner.teamDir).length, 0);
  assert.equal(result.errors[0].aborted, 'pre-lock-probe-failed');
});

test('m387: preWindow probe failure after lock creation still releases the lock by rename and never enters in-window (exit 2)', async (t) => {
  const { driversRaw } = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(driversRaw);
  const runnerProbePhases = [];
  const runner = makeRunnerOptions(t, drivers, {
    runProbes: async (phase) => {
      runnerProbePhases.push(phase);
      return phase === 'preWindow' ? 150 : 100;
    },
  });
  const result = await runM2FormalWindowEndToEnd(runner.options);

  assertFailClosedRefusal(result, 'preWindow probe drift', 'lock-window', 'lock-window-aborted');
  assert.equal(result.lock.aborted, 'pre-window-probe-failed');
  assert.equal(result.lock.inWindow.ran, false);
  assert.equal(result.lock.release.released, true, '建锁后 preWindow 失败仍必须按归属 rename 释放锁');
  assert.equal(result.lock.release.code, 'RELEASED');
  assert.equal(result.lock.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(runner.lockPath), false);
  assert.equal(releasedFiles(runner.teamDir).length, 1);
  assert.equal(runner.calls.openSync.length, 1);
  assert.equal(runner.calls.openSync[0].flags, 'wx');
  assert.equal(runner.calls.renameSync.length, 1);
  assert.equal(runner.calls.unlinkSync, 0);
  assert.equal(calls.prepareWindow, 1);
  assert.equal(calls.runColdDeckArm, 0, 'preWindow 探针失败不得进入窗内阶段');
  assert.deepEqual(runnerProbePhases, ['preLock', 'preWindow']);
  assert.ok(result.outerMeta);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMeta.lockCreatedByWrapper, true);
  assert.equal(result.outerMeta.lockReleased, true);
  assert.equal(result.outerMeta.preWindowProbeValue, 150);
  assert.equal(result.outerMeta.scriptExitCode, 93);
  assert.equal(result.orchestrator, null);
  assert.equal(result.outerMetaVerification, null);
  assert.equal(result.outerMetaConsistency, null);
  assert.equal(result.errors[0].aborted, 'pre-window-probe-failed');
  assertDeepFrozen(result);
});

// ---------------------------------------------------------------------------
// 10. In-window timeout & external AbortSignal (ctx.signal propagation)
// ---------------------------------------------------------------------------

function makeHangingDrivers() {
  const state = {
    signal: null,
    abortedInDriver: null,
    coldCalled: 0,
    laterDriverCalls: 0,
  };
  const drivers = {
    prepareWindow: async () => ({
      environment: { fixture: SYNTHETIC_DISCLAIMER },
      evidenceLayers: { measured: [], estimatedOrInference: [], unverified: [] },
      disclosure: { ignoreRects: false, regions: [], liveFields: [] },
    }),
    runColdDeckArm: (ctx) => {
      state.coldCalled += 1;
      state.signal = ctx.signal;
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          state.abortedInDriver = ctx.signal.aborted;
          reject(new Error('cold-deck aborted by ctx.signal'));
        });
      });
    },
    runOptinDual: async () => { state.laterDriverCalls += 1; throw new Error('must not be called after abort'); },
    runPageErrorSweep: async () => { state.laterDriverCalls += 1; throw new Error('must not be called after abort'); },
    runCircuitDrill: async () => { state.laterDriverCalls += 1; throw new Error('must not be called after abort'); },
    readOuterMeta: async () => { state.laterDriverCalls += 1; throw new Error('must never be called'); },
  };
  return { drivers, state };
}

test('m387: in-window timeout aborts ctx.signal, fails closed, still releases lock by rename and never verifies outerMeta', async (t) => {
  const { drivers, state } = makeHangingDrivers();
  const timers = [];
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const timer = timers.find((item) => item.id === id);
    if (timer) timer.cleared = true;
  };
  const runner = makeRunnerOptions(t, drivers, {
    inWindowTimeoutMs: 1000,
    phaseTimeoutMs: 5000,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
  });
  const pending = runM2FormalWindowEndToEnd(runner.options);
  await waitUntil(() => state.signal !== null, 4000);
  assert.equal(state.abortedInDriver, null, 'driver 在超时前不应被中止');
  assert.equal(state.signal.aborted, false);
  const timeoutTimer = timers.find((timer) => timer.ms === 1000 && !timer.cleared);
  assert.ok(timeoutTimer, `应存在 inWindowTimeout 定时器（${JSON.stringify(timers.map((x) => x.ms))}）`);
  timeoutTimer.fn();
  const result = await pending;

  assert.equal(state.abortedInDriver, true, '驱动必须感知 ctx.signal abort');
  assert.equal(state.signal.aborted, true);
  assert.equal(state.coldCalled, 1);
  assert.equal(state.laterDriverCalls, 0, '超时后不得调用后续驱动');
  assert.ok(timers.every((timer) => timer.cleared === true), '所有注入定时器必须被清理');

  assertFailClosedRefusal(result, 'in-window timeout', 'orchestrator', 'driver-threw');
  assert.equal(result.windowValid, false);
  assert.equal(result.lock.aborted, 'in-window-timeout');
  assert.equal(result.lock.inWindow.timedOut, true);
  assert.equal(result.outerMeta.scriptExitCode, 124);
  assert.equal(result.outerMeta.windowTask.timedOut, true);
  assert.equal(result.outerMeta.windowValid, false);
  assert.equal(result.outerMetaVerification, null);
  assert.equal(result.outerMetaConsistency, null);
  assert.equal(result.orchestrator.ok, false);
  const timingRow = result.orchestrator.phases.find((p) => p.id === 'timing-abba');
  assert.equal(timingRow.status, 'failed');
  const driverError = result.errors.find((e) => e.phase === 'timing-abba');
  assert.ok(driverError && driverError.code === 'driver-threw' && /aborted/i.test(driverError.message));

  // lock released by ownership rename despite timeout
  assert.equal(result.lock.release.released, true);
  assert.equal(result.lock.release.lockExistsAfterRelease, false);
  assert.equal(fs.existsSync(runner.lockPath), false);
  assert.equal(releasedFiles(runner.teamDir).length, 1);
  assert.equal(runner.calls.openSync.length, 1);
  assert.equal(runner.calls.renameSync.length, 1);
  assert.equal(runner.calls.unlinkSync, 0);
  assertDeepFrozen(result);
});

test('m387: external AbortSignal aborts in-window driver via ctx.signal and refuses green; pre-aborted signal refuses preflight with zero side effects', async (t) => {
  // --- mid-run external abort
  {
    const { drivers, state } = makeHangingDrivers();
    const controller = new AbortController();
    const runner = makeRunnerOptions(t, drivers, {
      signal: controller.signal,
      phaseTimeoutMs: 5000,
    });
    const pending = runM2FormalWindowEndToEnd(runner.options);
    await waitUntil(() => state.signal !== null, 4000);
    assert.equal(state.signal.aborted, false);
    controller.abort(new Error('operator cancelled synthetic window'));
    const result = await pending;

    assert.equal(state.abortedInDriver, true, '外部 abort 必须经 ctx.signal 传给窗内驱动');
    assert.equal(state.signal.aborted, true);
    assertFailClosedRefusal(result, 'external abort mid-run', 'orchestrator', 'driver-threw');
    assert.equal(result.windowValid, false);
    assert.equal(result.outerMeta.scriptExitCode, 2);
    assert.match(result.outerMeta.fatalError, /aborted/i);
    assert.equal(result.outerMeta.windowValid, false);
    assert.equal(result.lock.release.released, true, '外部 abort 后仍须释放锁');
    assert.equal(result.lock.release.lockExistsAfterRelease, false);
    assert.equal(fs.existsSync(runner.lockPath), false);
    assert.equal(releasedFiles(runner.teamDir).length, 1);
    assert.equal(runner.calls.unlinkSync, 0);
    assert.deepEqual(runner.probePhases, ['preLock', 'preWindow', 'postWindow'], '外部 abort 仍走完锁后探针并释放锁');
    assertDeepFrozen(result);
  }

  // --- pre-aborted signal: preflight refuses with zero side effects
  {
    const { driversRaw } = makeGreenDrivers();
    const { drivers, calls } = wrapDrivers(driversRaw);
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    const runner = makeRunnerOptions(t, drivers, { signal: controller.signal });
    const result = await runM2FormalWindowEndToEnd(runner.options);

    assertFailClosedRefusal(result, 'pre-aborted signal', 'preflight', 'runner-aborted');
    assert.equal(result.executed, false);
    assert.equal(calls.prepareWindow, 0, '预中止信号不得启动 prep');
    assert.equal(calls.runColdDeckArm, 0);
    assert.equal(runner.calls.openSync.length, 0);
    assert.equal(runner.calls.existsSync, 0, 'preflight 拒绝不得触碰 fs');
    assert.equal(fs.existsSync(runner.lockPath), false);
  }
});

// ---------------------------------------------------------------------------
// 11. Driver contract preflight: missing drivers / missing prep dependencies
// ---------------------------------------------------------------------------

test('m387: missing drivers and malformed prepareWindow fail closed before drain/lock (no lock created, no arms)', async (t) => {
  // missing driver (drop runCircuitDrill)
  {
    const { driversRaw } = makeGreenDrivers();
    const partial = { ...driversRaw };
    delete partial.runCircuitDrill;
    const runner = makeRunnerOptions(t, partial);
    const result = await runM2FormalWindowEndToEnd(runner.options);
    assertFailClosedRefusal(result, 'missing driver', 'preflight', 'missing-driver');
    assert.equal(result.executed, false);
    assert.equal(runner.calls.openSync.length, 0);
    assert.equal(fs.existsSync(runner.lockPath), false);
    assert.equal(runner.probePhases.length, 0, 'preflight 失败不得跑任何探针');
  }

  // prepareWindow returns forbidden field -> pre-lock-prep refusal, no lock/probe
  {
    const base = makeGreenDrivers();
    const badPrepDrivers = {
      ...base.driversRaw,
      prepareWindow: async () => ({
        environment: { fixture: SYNTHETIC_DISCLAIMER },
        evidenceLayers: { measured: [], estimatedOrInference: [], unverified: [] },
        disclosure: { ignoreRects: false, regions: [], liveFields: [] },
        outerMeta: { windowValid: true },
      }),
    };
    const runner = makeRunnerOptions(t, badPrepDrivers);
    const result = await runM2FormalWindowEndToEnd(runner.options);
    assertFailClosedRefusal(result, 'prep forbidden field', 'pre-lock-prep', 'pre-lock-prep-forbidden-field');
    assert.equal(result.executed, false);
    assert.equal(runner.calls.openSync.length, 0);
    assert.deepEqual(runner.probePhases, [], 'prep 失败不得 runProbes');
    assert.deepEqual(runner.probeCalls, [], 'prep 失败不得 probeChrome');
    assert.equal(fs.existsSync(runner.lockPath), false);
  }

  // prepareWindow throws -> pre-lock-prep-driver-threw; non-JSON output -> pre-lock-prep-invalid-json
  {
    const base = makeGreenDrivers();
    const throwingDrivers = {
      ...base.driversRaw,
      prepareWindow: async () => { throw new Error('synthetic prep failure'); },
    };
    const runner = makeRunnerOptions(t, throwingDrivers);
    const result = await runM2FormalWindowEndToEnd(runner.options);
    assertFailClosedRefusal(result, 'prep throw', 'pre-lock-prep', 'pre-lock-prep-driver-threw');
    assert.ok(result.errors[0].message.includes('synthetic prep failure'));
    assert.equal(runner.calls.openSync.length, 0);
  }
  {
    const base = makeGreenDrivers();
    const nonJsonDrivers = {
      ...base.driversRaw,
      prepareWindow: async () => ({
        environment: { bad: Number.NaN },
        evidenceLayers: { measured: [], estimatedOrInference: [], unverified: [] },
        disclosure: { ignoreRects: false, regions: [], liveFields: [] },
      }),
    };
    const runner = makeRunnerOptions(t, nonJsonDrivers);
    const result = await runM2FormalWindowEndToEnd(runner.options);
    assertFailClosedRefusal(result, 'prep non-JSON', 'pre-lock-prep', 'pre-lock-prep-invalid-json');
    assert.equal(runner.calls.openSync.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 12. CLI: args, dry-run, guards
// ---------------------------------------------------------------------------

test('m387 cli: --help, argument validation and default dry-run plan (zero side effects)', async (t) => {
  const help = makeCaptureIo();
  assert.equal(await runCli(['--help'], help.io), 0);
  assert.ok(help.stdoutText().includes('usage: node tools/m2/formal-window-run.mjs'));
  assert.ok(help.stdoutText().includes('--allow-reports-write'));
  assert.equal(help.stderrText(), '');

  const badCases = [
    [['--nope'], 'unknown argument'],
    [['--team-dir'], 'requires a value'],
    [['--run'], '--run 需要显式 --team-dir'],
    [['--run', '--team-dir', 'C:/tmp/team'], '--driver-module'],
    [['--run', '--team-dir', 'C:/tmp/team', '--driver-module', 'd.mjs'], '--probe-baseline'],
    [['--team-dir', 'a', '--lock-path', 'b', '--slots-dir', 'c'], '不能与 --lock-path/--slots-dir 同时提供'],
    [['--lock-path', 'b'], '必须同时提供'],
    [['--verdict-out', 'x.md'], '--verdict-out requires --run'],
    [['--run', '--team-dir', 'C:/tmp/team', '--driver-module', 'd.mjs', '--probe-baseline', '0'], 'positive finite number'],
    [['--phase-timeout-ms', '0'], 'positive'],
    [['--in-window-timeout-ms', '-1'], 'non-negative'],
    [['--probe-aggregate', 'average'], '--probe-aggregate must be one of'],
    [['--verdict-format', 'xml', '--verdict-out', 'x'], 'json or markdown'],
    [['--verdict-format', 'json'], 'requires --verdict-out'],
  ];
  for (const [argv, needle] of badCases) {
    const cap = makeCaptureIo();
    const code = await runCli(argv, cap.io);
    assert.equal(code, 2, `${argv.join(' ')} 必须 exit 2`);
    assert.ok(cap.stderrText().includes(needle), `${argv.join(' ')}: stderr 应包含 ${needle}，实际 ${cap.stderrText().slice(0, 300)}`);
    assert.equal(cap.stdoutText(), '');
  }

  // Default dry-run (no args): exit 0, plan JSON on stdout, no fs/loader touched.
  let loaderCalls = 0;
  const cap = makeCaptureIo({ loadDriverModule: async () => { loaderCalls += 1; throw new Error('loader must not be called in dry-run'); } });
  const code = await runCli([], cap.io);
  assert.equal(code, 0);
  const summary = JSON.parse(cap.stdoutText());
  assert.equal(summary.dryRun, true);
  assert.equal(summary.executed, false);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.ok, true);
  assert.equal(summary.plan.ok, true);
  assert.equal(summary.plan.ready, false);
  assert.equal(summary.plan.phases.length, 10);
  assert.equal(summary.plan.lockProtocol.steps.length, 15);
  assert.equal(summary.plan.lockProtocol.requiredOuterMetaFieldCount, 27);
  assert.equal(loaderCalls, 0, 'dry-run 不得加载 driver module');
  assert.ok(cap.stderrText().includes('plan: dryRun=true'));
  assert.deepEqual(parseArgs([]).run, false);
});

test('m387 cli: dry-run --out writes plan summary; --sample-counts sidecar read (wrapper accepted) and invalid JSON exits 2', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm387-cli-dry-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const outPath = path.join(root, 'out', 'plan.json');
  const cap = makeCaptureIo({ cwd: root });
  const code = await runCli([
    '--team-dir', path.join(root, 'team'),
    '--probe-baseline', '100',
    '--owner', 'cli-owner',
    '--task', 'M387-cli',
    '--window-id', 'win-m387-cli-plan',
    '--out', outPath,
  ], cap.io);
  assert.equal(code, 0, cap.stderrText());
  assert.equal(cap.stdoutText(), '');
  assert.equal(fs.existsSync(outPath), true);
  const summary = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(summary.dryRun, true);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.windowId, 'win-m387-cli-plan');
  assert.equal(summary.plan.mode, 'dry-run');
  assert.equal(summary.plan.lockProtocol.lockTarget.explicit, true);
  assert.equal(summary.plan.lockProtocol.lockTarget.teamDir, path.resolve(root, 'team'));
  assert.equal(summary.plan.lockProtocol.probeBaseline, 100);
  assert.equal(fs.existsSync(path.join(root, 'team', 'chrome.lock')), false, 'dry-run CLI 不得创建 chrome.lock');

  // --sample-counts sidecar: wrapper { sampleCounts: {...} } and direct object both accepted
  const sidecarPath = path.join(root, 'sc.json');
  fs.writeFileSync(sidecarPath, JSON.stringify({ sampleCounts: { 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 } }), 'utf8');
  const out2 = path.join(root, 'out', 'plan2.json');
  const cap2 = makeCaptureIo({ cwd: root });
  assert.equal(await runCli(['--team-dir', path.join(root, 'team'), '--sample-counts', sidecarPath, '--out', out2], cap2.io), 0, cap2.stderrText());
  const summary2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
  assert.equal(summary2.plan.ok, true);

  // invalid sidecar block rejects at plan level
  const badSidecar = path.join(root, 'bad-sc.json');
  fs.writeFileSync(badSidecar, JSON.stringify({ sampleCounts: { 'unknown-block': 1 } }), 'utf8');
  const capBad = makeCaptureIo({ cwd: root });
  assert.equal(await runCli(['--team-dir', path.join(root, 'team'), '--sample-counts', badSidecar], capBad.io), 2);
  assert.ok(capBad.stderrText().includes('invalid-option'));

  // invalid JSON sidecar exits 2 before anything else
  const brokenSidecar = path.join(root, 'broken.json');
  fs.writeFileSync(brokenSidecar, '{ not json', 'utf8');
  const capBroken = makeCaptureIo({ cwd: root });
  assert.equal(await runCli(['--team-dir', path.join(root, 'team'), '--sample-counts', brokenSidecar], capBroken.io), 2);
  assert.ok(capBroken.stderrText().includes('invalid JSON in --sample-counts'));
  assert.equal(capBroken.stdoutText(), '');

  // missing sidecar file
  const capMissing = makeCaptureIo({ cwd: root });
  assert.equal(await runCli(['--team-dir', path.join(root, 'team'), '--sample-counts', path.join(root, 'missing.json')], capMissing.io), 2);
  assert.ok(capMissing.stderrText().includes('cannot read --sample-counts'));
});

test('m387 cli: reports/ write refused by default (relative/absolute/case variants/verdict-out) before any execution; --allow-reports-write opt-in; input overwrite & duplicate target guards', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm387-cli-guard-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const teamDir = path.join(root, 'team');
  const teamOut = path.join(root, 'out');
  const refusedTargets = [
    ['relative reports path', path.join(root, 'reports', 'summary.json')],
    ['nested case-variant REPORTS', path.join(root, 'out', 'RePoRtS', 'summary.json')],
    ['absolute reports file', path.join(root, 'reports', 'deep', 'summary.json')],
    ['audit reports dir', path.join(AUDIT_DIR, 'reports', 'm387-must-never-exist.json')],
  ];
  for (const [label, target] of refusedTargets) {
    let loaderCalls = 0;
    const cap = makeCaptureIo({
      cwd: root,
      loadDriverModule: async () => { loaderCalls += 1; throw new Error('loader must not run when guard refuses'); },
    });
    const code = await runCli(['--team-dir', teamDir, '--out', target], cap.io);
    assert.equal(code, 2, `${label}: 必须 exit 2`);
    assert.ok(cap.stderrText().includes('refusing to write'), `${label}: stderr ${cap.stderrText().slice(0, 200)}`);
    assert.equal(cap.stdoutText(), '');
    assert.equal(fs.existsSync(target), false, `${label}: 不得落盘`);
    assert.equal(loaderCalls, 0);
  }
  // verdict-out under reports/ in --run mode is refused BEFORE loading driver module / touching lock
  {
    let loaderCalls = 0;
    const outOk = path.join(root, 'out', 'summary.json');
    const cap = makeCaptureIo({
      cwd: root,
      loadDriverModule: async () => { loaderCalls += 1; return {}; },
    });
    const code = await runCli([
      '--run', '--team-dir', teamDir, '--driver-module', 'driver.mjs', '--probe-baseline', '100',
      '--out', outOk, '--verdict-out', path.join(root, 'REPORTS', 'verdict.md'),
    ], cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('refusing to write --verdict-out'));
    assert.equal(loaderCalls, 0, 'guard 拒绝必须在加载 driver module 前终止');
    assert.equal(fs.existsSync(outOk), false);
    assert.equal(fs.existsSync(path.join(root, 'REPORTS', 'verdict.md')), false);
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  }
  // --allow-reports-write opt-in permits writing (dry-run into temp reports/ dir)
  {
    const allowedOut = path.join(root, 'reports', 'allowed-summary.json');
    const cap = makeCaptureIo({ cwd: root });
    const code = await runCli(['--team-dir', teamDir, '--out', allowedOut, '--allow-reports-write'], cap.io);
    assert.equal(code, 0, cap.stderrText());
    assert.equal(fs.existsSync(allowedOut), true);
    assert.equal(JSON.parse(fs.readFileSync(allowedOut, 'utf8')).dryRun, true);
  }
  // input overwrite guard: --out must not overwrite --sample-counts
  {
    const sidecar = path.join(root, 'sc.json');
    const original = JSON.stringify({ 'cold-battle': 16, 'steady-deck': 32, 'steady-battle': 32 });
    fs.writeFileSync(sidecar, original, 'utf8');
    const cap = makeCaptureIo({ cwd: root });
    const code = await runCli(['--team-dir', teamDir, '--sample-counts', sidecar, '--out', sidecar], cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('refusing to overwrite input file'));
    assert.equal(fs.readFileSync(sidecar, 'utf8'), original, '输入文件不得被覆盖');
  }
  // duplicate output targets refused before driver load
  {
    let loaderCalls = 0;
    const same = path.join(root, 'out', 'same.json');
    const cap = makeCaptureIo({
      cwd: root,
      loadDriverModule: async () => { loaderCalls += 1; return {}; },
    });
    const code = await runCli([
      '--run', '--team-dir', teamDir, '--driver-module', 'driver.mjs', '--probe-baseline', '100',
      '--out', same, '--verdict-out', same,
    ], cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('指向同一文件'));
    assert.equal(loaderCalls, 0);
    assert.equal(fs.existsSync(same), false);
  }
  // both outputs to stdout refused
  {
    const cap = makeCaptureIo({ cwd: root });
    const code = await runCli([
      '--run', '--team-dir', teamDir, '--driver-module', 'driver.mjs', '--probe-baseline', '100',
      '--out', '-', '--verdict-out', '-',
    ], cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('不能同时输出到 stdout'));
  }
});

// win32-only case-insensitive input-overwrite check (mirrors M370 CLI discipline)
test('m387 cli: Windows case-insensitive path guard cannot bypass input overwrite protection', { skip: process.platform !== 'win32' ? 'win32 case-insensitive filesystem test' : false }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm387-cli-case-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const sidecar = path.join(root, 'sc.json');
  const original = JSON.stringify({ 'cold-battle': 16 });
  fs.writeFileSync(sidecar, original, 'utf8');
  const variant = path.join(root, 'SC.JSON');
  const cap = makeCaptureIo({ cwd: root });
  const code = await runCli(['--team-dir', path.join(root, 'team'), '--sample-counts', sidecar, '--out', variant], cap.io);
  assert.equal(code, 2);
  assert.ok(cap.stderrText().includes('refusing to overwrite input file'), cap.stderrText().slice(0, 300));
  assert.equal(fs.readFileSync(sidecar, 'utf8'), original);
});

// ---------------------------------------------------------------------------
// 13. CLI --run: driver module contract, green exit 0, reject exit 1, refusal exit 2
// ---------------------------------------------------------------------------

function makeCliGreenModule(t, overrides = {}) {
  const green = makeGreenDrivers(overrides);
  const { drivers, calls } = wrapDrivers(green.driversRaw);
  const h = makeHarness(t, 'm387-cli-run-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  const deps = {
    drivers,
    probeChrome: async () => 0,
    runProbes: async () => 100,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    healthPollMs: 0,
    loadSamples: [12],
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: { ...VALID_TELEMETRY },
    ...(overrides.deps || {}),
  };
  return {
    ...green, h, clock, spyFs, fsCalls, drivers, driverCalls: calls, deps,
  };
}

test('m387 cli: --run with driver module end-to-end green -> exit 0, summary + markdown verdict written, lock released, lock never left behind', async (t) => {
  const cli = makeCliGreenModule(t);
  const outDir = path.join(cli.h.root, 'out');
  const summaryPath = path.join(outDir, 'summary.json');
  const verdictPath = path.join(outDir, 'verdict.md');
  let loadedWith = null;
  const cap = makeCaptureIo({
    cwd: cli.h.root,
    loadDriverModule: async (absPath, cliContext) => {
      loadedWith = { absPath, cliContext };
      return {
        [M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT]: (ctx) => {
          assert.equal(ctx.windowId, 'win-m387-cli');
          assert.deepEqual(ctx, cliContext);
          return cli.deps;
        },
      };
    },
  });
  const code = await runCli([
    '--run',
    '--team-dir', cli.h.teamDir,
    '--driver-module', './driver.mjs',
    '--probe-baseline', '100',
    '--window-id', 'win-m387-cli',
    '--owner', 'm387-cli-owner',
    '--task', 'M387-cli',
    '--generated-at', FIXED_GENERATED_AT,
    '--phase-timeout-ms', '30000',
    '--out', summaryPath,
    '--verdict-out', verdictPath,
    '--verdict-format', 'markdown',
  ], cap.io);

  assert.equal(code, 0, cap.stderrText());
  assert.equal(cap.stdoutText(), '');
  assert.ok(cap.stderrText().includes('window: windowValid=true formalPass=true gates=15/15 rejected=none'), cap.stderrText());
  assert.equal(loadedWith.absPath, path.resolve(cli.h.root, 'driver.mjs'));
  assert.equal(loadedWith.cliContext.windowId, 'win-m387-cli');
  assert.equal(loadedWith.cliContext.owner, 'm387-cli-owner');
  assert.equal(loadedWith.cliContext.task, 'M387-cli');
  assert.equal(loadedWith.cliContext.probeBaseline, 100);
  assert.equal(loadedWith.cliContext.phaseTimeoutMs, 30000);
  assert.equal(Object.isFrozen(loadedWith.cliContext), true);

  assert.equal(fs.existsSync(summaryPath), true);
  assert.equal(fs.existsSync(verdictPath), true);
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(summary.formalPass, true);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.windowValid, true);
  assert.equal(summary.windowId, 'win-m387-cli');
  assert.equal(summary.generatedAt, FIXED_GENERATED_AT);
  assert.equal(summary.report.schemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(summary.verdict.formalPass, true);
  assert.equal(summary.verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(summary.outerMetaVerification.ok, true);
  assert.equal(summary.outerMetaConsistency.consistent, true);
  const verdictMd = fs.readFileSync(verdictPath, 'utf8');
  assert.equal(verdictMd, renderM2FormalVerdictMarkdown(summary.verdict));
  assert.ok(verdictMd.includes('PASS（正式门通过）'));

  // lock protocol ran and released; CLI wrote only its two explicit outputs
  assert.equal(fs.existsSync(cli.h.lockPath), false);
  assert.equal(releasedFiles(cli.h.teamDir).length, 1);
  assert.equal(cli.fsCalls.openSync.length, 1);
  assert.equal(cli.fsCalls.openSync[0].flags, 'wx');
  assert.equal(cli.fsCalls.renameSync.length, 1);
  assert.equal(cli.fsCalls.unlinkSync, 0);
  assert.equal(cli.driverCalls.readOuterMeta, 0);
  assert.deepEqual(fs.readdirSync(outDir).sort(), ['summary.json', 'verdict.md']);
});

test('m387 cli: --run exit 1 on evaluator REJECT (report + verdict written); --verdict-format json works', async (t) => {
  const cli = makeCliGreenModule(t, {
    dualRunner: async () => makeM343RunReport(makeM343FormalCompliantReport({ onlyReference: 2 })),
  });
  const outDir = path.join(cli.h.root, 'out');
  const summaryPath = path.join(outDir, 'summary.json');
  const verdictPath = path.join(outDir, 'verdict.json');
  const cap = makeCaptureIo({
    cwd: cli.h.root,
    loadDriverModule: async () => ({ default: () => cli.deps }),
  });
  const code = await runCli([
    '--run',
    '--team-dir', cli.h.teamDir,
    '--driver-module', 'driver.mjs',
    '--probe-baseline', '100',
    '--out', summaryPath,
    '--verdict-out', verdictPath,
    '--verdict-format', 'json',
  ], cap.io);
  assert.equal(code, 1, cap.stderrText());
  assert.ok(cap.stderrText().includes('formalPass=false'), cap.stderrText());
  assert.ok(cap.stderrText().includes('p0-not-full-pass'));
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  assert.equal(summary.ok, true);
  assert.equal(summary.formalPass, false);
  assert.equal(summary.exitCode, 1);
  assert.equal(summary.windowValid, true);
  assert.equal(summary.verdict.formalPass, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(verdictPath, 'utf8')), summary.verdict);
  assert.equal(fs.existsSync(cli.h.lockPath), false);
  assert.equal(releasedFiles(cli.h.teamDir).length, 1);
});

test('m387 cli: --run refusal (drain not clean) exits 2 and writes NOTHING (stdout/out files), stderr carries structured refusal', async (t) => {
  const lop = makeGreenDrivers();
  const { drivers, calls } = wrapDrivers(lop.driversRaw);
  const h = makeHarness(t, 'm387-cli-refuse-');
  const clock = makeVirtualClock();
  const { fs: spyFs, calls: fsCalls } = makeSpyFs();
  const deps = {
    drivers,
    probeChrome: async () => 1, // chrome busy -> drain timeout (virtual clock)
    runProbes: async () => 100,
    fs: spyFs,
    now: clock.now,
    sleep: clock.sleep,
    token: TOKEN,
    pid: 4321,
    healthPollMs: 0,
    loadSamples: [12],
    sampleCounts: { ...SIDE_CAR_COUNTS },
    windowTelemetry: { ...VALID_TELEMETRY },
  };
  const outDir = path.join(h.root, 'out');
  const summaryPath = path.join(outDir, 'summary.json');
  const verdictPath = path.join(outDir, 'verdict.md');
  const cap = makeCaptureIo({
    cwd: h.root,
    loadDriverModule: async () => ({ [M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT]: () => deps }),
  });
  const code = await runCli([
    '--run',
    '--team-dir', h.teamDir,
    '--driver-module', 'driver.mjs',
    '--probe-baseline', '100',
    '--out', summaryPath,
    '--verdict-out', verdictPath,
  ], cap.io);
  assert.equal(code, 2);
  assert.equal(cap.stdoutText(), '', 'exit 2 不写 stdout 输出');
  assert.equal(fs.existsSync(summaryPath), false, 'exit 2 不写 --out 文件');
  assert.equal(fs.existsSync(verdictPath), false, 'exit 2 不写 --verdict-out 文件');
  assert.ok(cap.stderrText().includes('refused at stage=lock-window'));
  const refusal = extractJsonFromText(cap.stderrText());
  assert.equal(refusal.ok, false);
  assert.equal(refusal.exitCode, 2);
  assert.equal(refusal.stage, 'lock-window');
  assert.equal(refusal.errors[0].code, 'lock-window-aborted');
  assert.equal(refusal.errors[0].aborted, 'drain-timeout');
  assert.equal(fs.existsSync(h.lockPath), false);
  assert.equal(fsCalls.openSync.length, 0);
  assert.equal(calls.prepareWindow, 1, 'prep 仍只在锁外执行一次');
  assert.equal(calls.runColdDeckArm, 0);
});

test('m387 cli: --run driver module contract failures exit 2 with no output/lock; conflicting CLI vs module inputs rejected before execution', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm387-cli-err-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const teamDir = path.join(root, 'team');
  const outPath = path.join(root, 'out', 'summary.json');
  const baseArgs = ['--run', '--team-dir', teamDir, '--driver-module', 'driver.mjs', '--probe-baseline', '100', '--out', outPath];

  const failingLoaders = [
    ['loader throws', async () => { throw new Error('cannot import synthetic module'); }, 'cannot load --driver-module'],
    ['module without factory export', async () => ({ other: 1 }), '必须导出 createFormalWindowRunDeps(cli) 或 default 函数'],
    ['factory throws', async () => ({ [M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT]: () => { throw new Error('factory boom'); } }), 'driver module factory threw'],
    ['factory returns non-object', async () => ({ [M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT]: () => 'nope' }), 'driver module factory 必须返回普通对象'],
  ];
  for (const [label, loader, needle] of failingLoaders) {
    const cap = makeCaptureIo({ cwd: root, loadDriverModule: loader });
    const code = await runCli(baseArgs, cap.io);
    assert.equal(code, 2, label);
    assert.ok(cap.stderrText().includes(needle), `${label}: stderr ${cap.stderrText().slice(0, 300)}`);
    assert.equal(cap.stdoutText(), '');
    assert.equal(fs.existsSync(outPath), false, `${label}: exit 2 不得写输出`);
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  }

  // Factory returns {} -> preflight refusal (missing drivers/probeChrome), no side effects, structured JSON on stderr
  {
    const cap = makeCaptureIo({ cwd: root, loadDriverModule: async () => ({ [M2_FORMAL_WINDOW_RUN_DRIVER_MODULE_EXPORT]: () => ({}) }) });
    const code = await runCli(baseArgs, cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('refused at stage=preflight'));
    const refusal = extractJsonFromText(cap.stderrText());
    const codes = new Set(refusal.errors.map((e) => e.code));
    assert.ok(codes.has('missing-injectable'));
    assert.ok(codes.has('missing-driver'));
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  }

  // Conflicting CLI vs module windowId -> rejected before lock/fs side effects
  {
    const green = makeGreenDrivers();
    const { drivers } = wrapDrivers(green.driversRaw);
    let probeCalls = 0;
    const deps = {
      windowId: 'module-window-id',
      drivers,
      probeChrome: async () => { probeCalls += 1; return 0; },
      runProbes: async () => 100,
      token: TOKEN,
      pid: 4321,
      healthPollMs: 0,
    };
    const cap = makeCaptureIo({ cwd: root, loadDriverModule: async () => ({ default: () => deps }) });
    const code = await runCli([...baseArgs, '--window-id', 'cli-window-id'], cap.io);
    assert.equal(code, 2);
    assert.ok(cap.stderrText().includes('conflicting-input'));
    assert.equal(probeCalls, 0, '冲突输入必须在执行前拒绝');
    assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
    assert.equal(fs.existsSync(outPath), false);
  }
});

test('m387 cli entry: spawning the script directly runs help / dry-run / bad-args with real process exit codes and no side effects', (t) => {
  const help = spawnSync(process.execPath, [RUNNER_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes('usage: node tools/m2/formal-window-run.mjs'));
  assert.ok(help.stdout.includes('退出码：0=dry-run 计划成功'));

  const bad = spawnSync(process.execPath, [RUNNER_PATH, '--nope'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.ok(bad.stderr.includes('unknown argument --nope'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm387-cli-spawn-'));
  t.after(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
  const teamDir = path.join(root, 'team');
  const dry = spawnSync(process.execPath, [RUNNER_PATH, '--team-dir', teamDir, '--probe-baseline', '100'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const summary = JSON.parse(dry.stdout);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.executed, false);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.plan.ok, true);
  assert.equal(summary.plan.ready, false, '无驱动注入的 dry-run 计划 ready=false 但 exit 0');
  assert.equal(summary.plan.phases.length, 10);
  assert.equal(summary.plan.lockProtocol.steps.length, 15);
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 真实进程不得创建 teamDir 或 chrome.lock');
});
