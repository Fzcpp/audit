// Shared synthetic fixtures for the M427 test files (M2 in-process launcher,
// lock callbacks, drivers-module, windowOutcome aggregator, env manifest
// builder). Every value here is SYNTHETIC (no real browser/lock/reports
// evidence) and lives in os.tmpdir(); nothing here starts a browser, takes a
// real lock or writes under audit/reports/.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { buildM2FormalEnvManifest } from '../../tools/m2/formal-env-manifest-builder.mjs';
import { createM2FormalWindowDrivers } from '../../tools/m2/formal-window-drivers.mjs';
import { M2_WINDOW_DRIVER_NAMES } from '../../tools/m2/formal-window-orchestrator.mjs';
import { buildOptInP0Section } from '../../tools/m2/optin-arm.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';

export const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (m427 non-measured evidence)';
export const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
export const M427_TOKEN = 'm427-test-token-0123456789abcdef0123';

export const BUNDLE_FILES = Object.freeze({
  'compat/typora-compat.js': '/* synthetic compat fixture (m427) */ globalThis.__compat = 1;',
  'runtime/typora-runtime.js': '/* synthetic runtime fixture (m427) */ globalThis.__runtime = 1;',
});
export const BUNDLE_ROLES = Object.freeze({ runtime: 'runtime/typora-runtime.js', compat: 'compat/typora-compat.js' });
export const BUNDLE_INPUT = Object.freeze({ files: BUNDLE_FILES, roles: BUNDLE_ROLES });

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

export function makeEnvFacts(overrides = {}) {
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

export function makeEnvManifest(mutator) {
  const facts = makeEnvFacts();
  if (typeof mutator === 'function') mutator(facts);
  const built = buildM2FormalEnvManifest(facts);
  assert.equal(built.ok, true, `fixture env manifest must build: ${JSON.stringify(built.errors)}`);
  return built.manifest;
}

export function makeOutcomeFacts(overrides = {}) {
  return {
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    loadSamples: [12.5, 14],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Synthetic M2 arm fixtures (same contracts as M360 / M364 / M387)
// ---------------------------------------------------------------------------

export function makeM343Traces(games = ['clash-royale', 'boxhead']) {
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

export function makeM343FormalCompliantReport({ onlyReference = 0 } = {}) {
  const report = buildOptInP0Section({
    rawTraces: makeM343Traces(),
    games: ['clash-royale', 'boxhead'],
    environment: { platform: 'win32-x64', fake: true, fixture: SYNTHETIC_DISCLAIMER },
    generatedAt: FIXED_GENERATED_AT,
    bundleInjection: { status: 'injected', ok: true, sha256: 'a'.repeat(64) },
  });
  assert.equal(report.ok, true, 'M343 synthetic fixture must be green');
  const cloned = cloneJson(report);
  cloned.p0Projection.formalSchemaCompliant = true;
  cloned.p0Projection.snapshot.onlyReference = onlyReference;
  cloned.p0Projection.snapshot.onlyAdapted = 0;
  cloned.p0Projection.snapshot.onlyReferenceMeasured = true;
  cloned.p0Projection.snapshot.onlyAdaptedMeasured = true;
  return cloned;
}

export function makeM343RunReport(p0Report) {
  return {
    schemaVersion: 'm2-optin-local-dual-run/1',
    mission: 'M343',
    status: 'completed',
    ok: p0Report && p0Report.ok === true,
    games: ['clash-royale', 'boxhead'],
    p0: p0Report,
  };
}

export function makeColdDeckDeps(options = {}) {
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

export function makePageErrorDeps() {
  const state = { newContexts: 0, closed: 0, pages: [], driveCalls: 0 };
  const browser = {
    async newContext() {
      state.newContexts += 1;
      const context = new EventEmitter();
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
  const drivePage = async () => {
    state.driveCalls += 1;
    return {
      steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
      flowError: null,
      completedArm: true,
      expectedSteps: 1,
    };
  };
  return { pageErrorSweep: { browser, drivePage }, state };
}

// Declarative M427 drivers-module input (envFacts -> M2 env manifest; real
// M364 driver bindings delegate to M343/M344/M349/M352/M359).
export function makeInputConfig(overrides = {}) {
  const cold = makeColdDeckDeps();
  const pe = makePageErrorDeps();
  const dualRunner = async () => makeM343RunReport(makeM343FormalCompliantReport());
  const base = {
    prepare: { bundle: BUNDLE_INPUT, envFacts: makeEnvFacts() },
    coldDeck: cold.coldDeck,
    dualRun: { runner: dualRunner, games: ['clash-royale', 'boxhead'] },
    pageErrorSweep: pe.pageErrorSweep,
    circuitDrill: { runner: async () => ({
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
  return { ...base, ...overrides };
}

// M364 deps object (for driverDeps / direct drivers paths).
export function makeDriverDeps(overrides = {}) {
  const cold = makeColdDeckDeps();
  const pe = makePageErrorDeps();
  const dualRunner = async () => makeM343RunReport(makeM343FormalCompliantReport());
  const base = {
    prepare: { bundle: BUNDLE_INPUT, environment: makeEnvManifest() },
    coldDeck: cold.coldDeck,
    dualRun: { runner: dualRunner, games: ['clash-royale', 'boxhead'] },
    pageErrorSweep: pe.pageErrorSweep,
    circuitDrill: { runner: async () => ({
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
  return { ...base, ...overrides };
}

export function makeTrackedDrivers(deps) {
  const base = createM2FormalWindowDrivers(deps);
  const calls = [];
  const drivers = {};
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    drivers[name] = async (ctx) => {
      calls.push({
        name,
        phaseId: ctx && ctx.phaseId !== undefined ? ctx.phaseId : null,
        inWindow: ctx && ctx.inWindow !== undefined ? ctx.inWindow : null,
        frozen: Object.isFrozen(ctx),
      });
      return base[name](ctx);
    };
  }
  return { drivers, calls };
}

export function makeFakeCallbacks(overrides = {}) {
  return {
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runHostLoad: async () => 12,
    runOuterProbe: async () => 1000,
    probeBaseline: 100,
    ...overrides,
  };
}

export function makeTempTeam(t, prefix = 'm427-') {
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

export function makeTempDir(t, prefix = 'm427-tmp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return dir;
}

export function makeVirtualClock(start = 1_700_000_000_000) {
  let current = start;
  const sleeps = [];
  return {
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    advance: (ms) => { current += ms; },
    sleeps,
  };
}

export function makeSpyFs() {
  const calls = {
    existsSync: 0,
    readFileSync: 0,
    openSync: [],
    writeFileSync: [],
    writeSync: 0,
    closeSync: 0,
    renameSync: [],
    readdirSync: 0,
    mkdirSync: 0,
    unlinkSync: 0,
    rmSync: 0,
  };
  const base = {
    existsSync: (...args) => {
      calls.existsSync += 1;
      return fs.existsSync(...args);
    },
    readFileSync: (...args) => {
      calls.readFileSync += 1;
      return fs.readFileSync(...args);
    },
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (target, data, ...rest) => {
      calls.writeFileSync.push(typeof target === 'number' ? 'fd' : String(target));
      return fs.writeFileSync(target, data, ...rest);
    },
    writeSync: (...args) => {
      calls.writeSync += 1;
      return fs.writeSync(...args);
    },
    closeSync: (...args) => {
      calls.closeSync += 1;
      return fs.closeSync(...args);
    },
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      return fs.renameSync(from, to);
    },
    readdirSync: (...args) => {
      calls.readdirSync += 1;
      return fs.readdirSync(...args);
    },
    mkdirSync: (...args) => {
      calls.mkdirSync += 1;
      return fs.mkdirSync(...args);
    },
    unlinkSync: () => {
      calls.unlinkSync += 1;
      throw new Error('M427 launcher/lock driver must never call unlinkSync');
    },
    rmSync: () => {
      calls.rmSync += 1;
      throw new Error('M427 launcher/lock driver must never call rmSync');
    },
  };
  return { fs: base, calls };
}

export function makeLockRuntime(overrides = {}) {
  const clock = makeVirtualClock();
  const { fs: spyFs, calls } = makeSpyFs();
  return {
    clock,
    spyFs,
    fsCalls: calls,
    lock: {
      fs: spyFs,
      now: clock.now,
      sleep: clock.sleep,
      token: M427_TOKEN,
      pid: 4321,
      owner: 'm427-test',
      task: 'M427',
      healthPollMs: 0,
      drainPollMs: 10000,
      drainMaxMs: 20000,
      setTimeout: () => 1,
      clearTimeout: () => {},
      ...overrides,
    },
  };
}

export function releasedLockFiles(teamDir) {
  try {
    return fs.readdirSync(teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
  } catch {
    return [];
  }
}

export function listTree(root) {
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
