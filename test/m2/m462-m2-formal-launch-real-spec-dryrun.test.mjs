// M462 tests: M2 formal window launcher real-spec dry-run integration
// (tools/m2/formal-window-launch.mjs, M427; pure Node, temp directories only,
// no browser, no lock acquisition, no reports/ writes).
//
// Every case drives the REAL committed M2 specs and the REAL launcher/runner
// modules:
//   - typora-baseline.json (locked baseline commit + m2FirstOptInGames),
//   - tools/m2/formal-trajectories.mjs (boxhead/clash-royale formal trajectories,
//     seed/travel contract, consumer game specs + runner compatibility),
//   - tools/m2/trajectories.mjs + tools/m2/local-dual-run.mjs (real target/sweep
//     game specs: entry/readySelector/probes/steps),
//   - tools/m2/formal-gate-schema.mjs + tools/m2/formal-window-orchestrator.mjs
//     (M360 10-phase table, 6 drivers, locked thresholds view, preferred/sweep
//     game tables, 27-field outerMeta contract),
//   - tools/harness/formal-window-lock-driver.mjs (M378 defaults/exit codes),
//   - tools/m2/formal-window-run.mjs (M387 plan schema/kind, lock protocol
//     steps, runCli exit codes and dry-run plan output),
//   - tools/m2/formal-window-launch.mjs (M427 buildM2FormalWindowLaunchPlan /
//     runM2FormalWindowLaunch defaults to dry-run).
//
// Fixture numbers (synthetic env facts, synthetic driver deps, synthetic probe
// baseline) are NOT measured evidence and must never be published as an M2
// formal window result. Hard-gate thresholds are never inlined here: locked
// thresholds are compared field-by-field against the exported module sources.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_LAUNCH,
  M2_FORMAL_WINDOW_LAUNCH_DEFAULTS,
  M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES,
  M2_FORMAL_WINDOW_LAUNCH_KIND,
  M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_LAUNCH_TOOL,
  buildM2FormalWindowLaunchPlan,
  runM2FormalWindowLaunch,
} from '../../tools/m2/formal-window-launch.mjs';
import {
  M2_FORMAL_WINDOW_RUN,
  M2_FORMAL_WINDOW_RUN_EXIT_CODES,
  M2_FORMAL_WINDOW_RUN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS,
  M2_FORMAL_WINDOW_RUN_PLAN_KIND,
  M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  buildM2FormalWindowRunPlan,
  runM2FormalWindowEndToEnd,
} from '../../tools/m2/formal-window-run.mjs';
import {
  M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M2_WINDOW_DEFAULT_WINDOW_ID,
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_DRIVER_PHASE_MAP,
  M2_WINDOW_IN_WINDOW_PHASE_IDS,
  M2_WINDOW_ORCHESTRATOR,
  M2_WINDOW_ORCHESTRATOR_KIND,
  M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M2_WINDOW_PHASE_IDS,
  M2_WINDOW_PHASES,
  M2_WINDOW_PLAN_KIND,
  M2_WINDOW_PLAN_SCHEMA_VERSION,
  buildM2WindowPlan,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M2_FORMAL_SCHEMA_VERSION,
  M2_THRESHOLDS,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  GAME_ENTRY,
  M2_GAMES,
  M2_VIEWPORT,
  assertValidSteps,
  getGameSteps,
  getSweepSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  FORMAL_TRAJECTORIES,
  M2_FORMAL_BROWSER_VERIFICATION,
  M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  M2_FORMAL_MIN_TOUCH_TRAVEL_PX,
  M2_FORMAL_SEED,
  M2_FORMAL_TRAJECTORY_IDS,
  M2_FORMAL_TRAVEL_RATIO_RANGE,
  assertFormalTrajectorySuite,
  getFormalSteps,
  getRunnerCompatibility,
  toConsumerGameSpec,
} from '../../tools/m2/formal-trajectories.mjs';
import { DEFAULT_GAMES, buildGameSpec, buildSweepGameSpec } from '../../tools/m2/local-dual-run.mjs';
import { M2_FORMAL_PROBE_BASELINE_FIELD } from '../../tools/m2/formal-window-lock-callbacks.mjs';
import {
  M2_FORMAL_WINDOW_DRIVERS,
  createM2FormalWindowDrivers,
} from '../../tools/m2/formal-window-drivers.mjs';
import {
  FIXED_GENERATED_AT,
  assertDeepFrozen,
  listTree,
  makeDriverDeps,
  makeFakeCallbacks,
  makeInputConfig,
  makeLockRuntime,
  makeOutcomeFacts,
  makeTempDir,
  makeTrackedDrivers,
} from './m427-helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const TEST_FILE = fileURLToPath(import.meta.url);
const RUNNER_CLI = path.join(AUDIT_DIR, 'tools', 'm2', 'formal-window-run.mjs');
const AUDIT_REPORTS_ROOT = path.join(AUDIT_DIR, 'reports');
const REPORTS_TREE_AT_LOAD = listTree(AUDIT_REPORTS_ROOT);
const REPO_TEAM_DIR = path.join(AUDIT_DIR, '..', '.team');
const REPO_LOCK_STATE_AT_LOAD = readRepoLockState();
// Synthetic probe-baseline fixture value only (probe throughput input, not a
// hard-gate threshold).
const FIXTURE_PROBE_BASELINE = 1000;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readRepoLockState() {
  return {
    teamDirExists: fs.existsSync(REPO_TEAM_DIR),
    chromeLockExists: fs.existsSync(path.join(REPO_TEAM_DIR, 'chrome.lock')),
  };
}

function assertReportsUntouched(label) {
  assert.deepEqual(listTree(AUDIT_REPORTS_ROOT), REPORTS_TREE_AT_LOAD, `${label}: 不得写 audit/reports`);
  assert.deepEqual(readRepoLockState(), REPO_LOCK_STATE_AT_LOAD, `${label}: 不得触碰仓库 .team/chrome.lock`);
}

function writeFile(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function makeBaselineDoc(value) {
  const parts = M2_FORMAL_PROBE_BASELINE_FIELD.split('.');
  assert.equal(parts.length, 2, 'M2 冻结基线字段必须是 <root>.<field> 形式');
  return { [parts[0]]: { [parts[1]]: value } };
}

function expectedLockedThresholds() {
  return {
    frameMs: { target: M2_THRESHOLDS.frameMs.target, upper: M2_THRESHOLDS.frameMs.upper },
    wallToSettled: { target: M2_THRESHOLDS.wallToSettled.target, upper: M2_THRESHOLDS.wallToSettled.upper },
  };
}

function expectedPostWindowPhaseIds() {
  return ['outer-meta', 'cold-deck-binding', 'bundle-assembly', 'producer', 'evaluator'];
}

function expectedPhases() {
  return M2_WINDOW_PHASES.map((phase) => ({
    id: phase.id,
    order: phase.order,
    group: phase.group,
    inWindow: phase.inWindow,
    driver: phase.driver,
    dependsOn: [...phase.dependsOn],
    output: phase.output,
    description: phase.description,
    status: 'pending',
    failure: null,
  }));
}

function expectedLockProtocolSteps() {
  return M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.map((step) => ({
    id: step.id,
    order: step.order,
    lock: step.lock,
    optional: step.optional === true,
    orchestratorPhase: step.orchestratorPhase ?? null,
    phases: Array.isArray(step.phases) ? [...step.phases] : [],
    description: step.description,
  }));
}

function makeCountingCallbacks() {
  const calls = { probeChrome: 0, runProbes: [], runHostLoad: [], runOuterProbe: [] };
  const callbacks = {
    probeChrome: async () => {
      calls.probeChrome += 1;
      throw new Error('dry-run 不得调用 probeChrome');
    },
    runProbes: async (phase) => {
      calls.runProbes.push(phase);
      throw new Error('dry-run 不得调用 runProbes');
    },
    runHostLoad: async (phase) => {
      calls.runHostLoad.push(phase);
      throw new Error('dry-run 不得调用 runHostLoad');
    },
    runOuterProbe: async (phase) => {
      calls.runOuterProbe.push(phase);
      throw new Error('dry-run 不得调用 runOuterProbe');
    },
    probeBaseline: makeFakeCallbacks().probeBaseline,
  };
  return { callbacks, calls };
}

function assertNoCalls(calls, label) {
  assert.equal(calls.probeChrome, 0, `${label}: probeChrome`);
  assert.deepEqual(calls.runProbes, [], `${label}: runProbes`);
  assert.deepEqual(calls.runHostLoad, [], `${label}: runHostLoad`);
  assert.deepEqual(calls.runOuterProbe, [], `${label}: runOuterProbe`);
}

function makeDryRunLockSpies() {
  const runtime = makeLockRuntime();
  const counters = { now: 0, sleep: 0 };
  const lock = {
    fs: runtime.spyFs,
    now: () => {
      counters.now += 1;
      throw new Error('dry-run 不得读取时钟');
    },
    sleep: async () => {
      counters.sleep += 1;
      throw new Error('dry-run 不得 sleep');
    },
  };
  const assertNoFsTouched = (label) => {
    const c = runtime.fsCalls;
    assert.equal(c.existsSync, 0, `${label}: fs.existsSync`);
    assert.equal(c.readFileSync, 0, `${label}: fs.readFileSync`);
    assert.deepEqual(c.openSync, [], `${label}: fs.openSync`);
    assert.deepEqual(c.writeFileSync, [], `${label}: fs.writeFileSync`);
    assert.equal(c.writeSync, 0, `${label}: fs.writeSync`);
    assert.equal(c.closeSync, 0, `${label}: fs.closeSync`);
    assert.deepEqual(c.renameSync, [], `${label}: fs.renameSync`);
    assert.equal(c.readdirSync, 0, `${label}: fs.readdirSync`);
    assert.equal(c.mkdirSync, 0, `${label}: fs.mkdirSync`);
    assert.equal(c.unlinkSync, 0, `${label}: fs.unlinkSync`);
    assert.equal(c.rmSync, 0, `${label}: fs.rmSync`);
    assert.equal(counters.now, 0, `${label}: now`);
    assert.equal(counters.sleep, 0, `${label}: sleep`);
  };
  return { runtime, lock, counters, assertNoFsTouched };
}

function spawnNode(scriptPath, argv, { cwd } = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...argv], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(res.error, undefined, `spawn ${path.basename(scriptPath)} 不得出错: ${res.error && res.error.message}`);
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr };
}

function expectedEnvelopeKeys() {
  return [
    'schemaVersion', 'kind', 'tool', 'dryRun', 'executed', 'stage', 'ok', 'windowValid',
    'formalPass', 'exitCode', 'inProcess', 'wrapperNested', 'lock', 'drivers', 'windowOutcome',
    'runnerPlan', 'runner', 'errors', 'warnings', 'notes',
  ];
}

// Assert the M387 dry-run plan against the real M360/M378/M2 schema specs.
function assertRealSpecRunnerPlan(plan, opts) {
  const {
    drivers,
    probeBaseline,
    teamDir,
    lockPath,
    slotsDir,
    lockTargetTeamDir = teamDir,
    windowId = M2_WINDOW_DEFAULT_WINDOW_ID,
    generatedAt = FIXED_GENERATED_AT,
    phaseTimeoutMs = M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  } = opts;

  assert.equal(plan.schemaVersion, M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION);
  assert.equal(plan.schemaVersion, 'audit-m2-formal-window-run-plan/1');
  assert.equal(plan.kind, M2_FORMAL_WINDOW_RUN_PLAN_KIND);
  assert.equal(plan.kind, 'audit-m2-formal-window-run-plan');
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.windowId, windowId);
  assert.equal(plan.generatedAt, generatedAt);
  assert.equal(plan.phaseTimeoutMs, phaseTimeoutMs);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.deepEqual(plan.readiness, {
    ok: true,
    missing: [],
    checks: {
      lockTargetExplicit: true,
      probeChromeInjected: true,
      probeBaselinePositive: true,
      driversReady: true,
      signalNotAborted: true,
      reportsWriteByDefault: false,
      hardGateOverridesAccepted: false,
    },
  });

  // ---- runtime phases (M360 10-phase table) ----
  assert.equal(plan.phases.length, 10);
  assert.equal(plan.phases.length, M2_WINDOW_PHASES.length);
  assert.deepEqual(plan.phases, expectedPhases());
  assert.deepEqual(plan.phases.map((phase) => phase.id), [...M2_WINDOW_PHASE_IDS]);
  assert.equal(plan.phases.every((phase) => phase.status === 'pending' && phase.failure === null), true);
  assert.deepEqual(plan.inWindowPhaseIds, [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  const derivedPostWindowIds = M2_WINDOW_PHASES.filter((phase) => phase.order >= 5).map((phase) => phase.id);
  assert.deepEqual(derivedPostWindowIds, expectedPostWindowPhaseIds());
  assert.deepEqual(plan.postWindowPhaseIds, derivedPostWindowIds);

  // ---- driver list + driver -> phase binding ----
  assert.deepEqual(plan.drivers.required, [...M2_WINDOW_DRIVER_NAMES]);
  assert.equal(plan.drivers.required.length, 6);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], true, name);
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.drivers.ready, true);
  const driverPhaseMap = {};
  for (const phase of plan.phases) {
    if (typeof phase.driver === 'string') driverPhaseMap[phase.driver] = phase.id;
  }
  assert.deepEqual(driverPhaseMap, M2_WINDOW_DRIVER_PHASE_MAP);
  assert.deepEqual(driverPhaseMap, M2_FORMAL_WINDOW_DRIVERS.driverPhaseMap);

  // ---- embedded orchestrator plan equals direct M360 buildM2WindowPlan ----
  const directOrchestratorPlan = buildM2WindowPlan({
    drivers,
    windowId,
    phaseTimeoutMs,
    generatedAt,
    dryRun: true,
  });
  assert.deepEqual(plan.orchestratorPlan, directOrchestratorPlan);
  assert.equal(plan.orchestratorPlan.schemaVersion, M2_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(plan.orchestratorPlan.kind, M2_WINDOW_PLAN_KIND);
  assert.equal(plan.orchestratorPlan.dryRun, true);
  assert.equal(plan.orchestratorPlan.mode, 'dry-run');
  assert.equal(plan.orchestratorPlan.ready, true);
  assert.deepEqual(plan.orchestratorPlan.drivers.missing, []);
  assert.deepEqual(plan.orchestratorPlan.lockedThresholds, expectedLockedThresholds());
  assert.deepEqual(plan.orchestratorPlan.lockedThresholds, M2_WINDOW_ORCHESTRATOR.lockedThresholds);
  assert.deepEqual(plan.orchestratorPlan.games, {
    preferred: [...M2_FORMAL_PREFERRED_GAMES],
    sweep: [...M2_FORMAL_GAMES],
  });
  assert.deepEqual(
    plan.orchestratorPlan.phases.map((phase) => ({ id: phase.id, driver: phase.driver, status: phase.status })),
    M2_WINDOW_PHASES.map((phase) => ({ id: phase.id, driver: phase.driver, status: 'pending' })),
  );

  // ---- lock target + chrome.lock protocol plan (M378) ----
  const lockProtocol = plan.lockProtocol;
  assert.equal(lockProtocol.schemaVersion, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION);
  assert.equal(lockProtocol.schemaVersion, 'audit-m2-chrome-lock-protocol-plan/1');
  assert.equal(lockProtocol.kind, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND);
  assert.equal(lockProtocol.kind, 'audit-m2-chrome-lock-protocol-plan');
  assert.equal(lockProtocol.requiredOuterMetaFieldCount, 27);
  assert.equal(lockProtocol.requiredOuterMetaFieldCount, M2_FORMAL_REQUIRED_OUTER_META_FIELDS.length);
  assert.equal(lockProtocol.requiredOuterMetaFieldCount, FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length);
  assert.equal(lockProtocol.requiredOuterMetaFieldCount, M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields.length);
  assert.deepEqual([...lockProtocol.requiredOuterMetaFields], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...lockProtocol.requiredOuterMetaFields], [...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...lockProtocol.requiredOuterMetaFields], [...M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields]);
  assert.equal(new Set(lockProtocol.requiredOuterMetaFields).size, 27);
  assert.deepEqual({ ...lockProtocol.exitCodes }, { ...FORMAL_WINDOW_LOCK_EXIT_CODES });
  assert.deepEqual({ ...lockProtocol.defaults }, { ...FORMAL_WINDOW_LOCK_DEFAULTS });
  assert.equal(lockProtocol.probeBaseline, probeBaseline);
  assert.deepEqual(lockProtocol.lockTarget, {
    explicit: true,
    teamDir: lockTargetTeamDir === null ? null : path.resolve(lockTargetTeamDir),
    lockPath: path.resolve(lockPath),
    slotsDir: path.resolve(slotsDir),
  });
  assert.deepEqual(lockProtocol.releasePolicy, {
    mode: 'rename',
    neverDelete: true,
    ownershipProof: 'pid+token',
    releasedNamePattern: 'chrome.lock.released-<ts>',
    foreignLockUntouched: true,
  });
  assert.deepEqual(lockProtocol.preconditions.map((item) => item.id), [
    'explicit-lock-target', 'probe-chrome-injected', 'probe-baseline-positive', 'drivers-ready',
    'signal-not-aborted', 'hard-gate-thresholds-locked', 'reports-write-disabled',
  ]);
  for (const precondition of lockProtocol.preconditions) {
    assert.equal(precondition.satisfied, true, precondition.id);
  }
  assert.equal(lockProtocol.steps.length, 15);
  assert.equal(lockProtocol.steps.length, M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS.length);
  assert.deepEqual(lockProtocol.steps, expectedLockProtocolSteps());
  assert.deepEqual(
    lockProtocol.steps.map((step) => step.id),
    M2_FORMAL_WINDOW_RUN.lockProtocolSteps.map((step) => step.id),
  );
  const stepById = Object.fromEntries(lockProtocol.steps.map((step) => [step.id, step]));
  assert.deepEqual(stepById['in-window-orchestrator-phases'].phases, [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(stepById['post-window-orchestrator-phases'].phases, expectedPostWindowPhaseIds());
  assert.equal(stepById['atomic-lock-create'].lock, 'acquire');
  assert.equal(stepById['release-by-ownership-rename'].lock, 'release');
  assert.equal(stepById['outer-meta-finalize'].lock, 'released');

  // ---- locked thresholds + real game tables + guards ----
  assert.deepEqual(plan.lockedThresholds, expectedLockedThresholds());
  assert.deepEqual(plan.lockedThresholds, M2_WINDOW_ORCHESTRATOR.lockedThresholds);
  assert.deepEqual(plan.games, {
    preferred: [...M2_FORMAL_PREFERRED_GAMES],
    sweep: [...M2_FORMAL_GAMES],
  });
  assert.equal(plan.games.preferred.length, 2);
  assert.equal(plan.games.sweep.length, 9);
  assert.deepEqual(plan.guards, {
    browserLaunchedByRunner: false,
    lockTouchedInDryRun: false,
    lockCreatedByRunner: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    telemetryFabricated: false,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'outerMeta'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.lockProtocol, 'outerMeta'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plan.orchestratorPlan, 'outerMeta'), false);
}

// Assert the M427 launcher dry-run envelope (schema, lock/drivers outcome
// summaries, mirrored M387 dry-run result and zero-fabrication fields).
function assertLauncherDryRunEnvelope(res, opts) {
  const {
    teamDir,
    lockPath,
    slotsDir,
    callbacksSource,
    probeBaselineSource,
    windowOutcome,
    driversSummary,
  } = opts;

  assertDeepFrozen(res);
  assert.deepEqual(Object.keys(res), expectedEnvelopeKeys());
  assert.equal(res.schemaVersion, M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION);
  assert.equal(res.schemaVersion, 'audit-m2-formal-window-launch/1');
  assert.equal(res.kind, M2_FORMAL_WINDOW_LAUNCH_KIND);
  assert.equal(res.kind, 'audit-m2-formal-window-launch');
  assert.equal(res.tool, M2_FORMAL_WINDOW_LAUNCH_TOOL);
  assert.equal(res.tool, 'audit-m2-formal-window-launch');
  assert.equal(res.dryRun, true);
  assert.equal(res.executed, false);
  assert.equal(res.stage, 'dry-run');
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.exitCode, M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.PASS);
  assert.equal(res.exitCode, 0);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.inProcess, true);
  assert.equal(res.wrapperNested, false);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.ok(Array.isArray(res.notes));
  assert.ok(res.notes.some((note) => note.includes('in-process launcher')));
  assert.ok(res.notes.some((note) => note.includes('dry-run')));

  assert.equal(res.lock.conflict, false);
  assert.equal(res.lock.target.explicit, true);
  assert.equal(res.lock.target.teamDir, path.resolve(teamDir));
  assert.equal(res.lock.target.lockPath, path.resolve(lockPath));
  assert.equal(res.lock.target.slotsDir, path.resolve(slotsDir));
  assert.deepEqual(res.lock.callbacksSource, callbacksSource);
  assert.equal(res.lock.probeBaselineProvided, true);
  assert.equal(res.lock.probeBaselineSource, probeBaselineSource);

  assert.equal(res.drivers.source, driversSummary.source);
  assert.equal(res.drivers.provided, true);
  if (driversSummary.deps !== undefined) assert.deepEqual(res.drivers.deps, driversSummary.deps);

  assert.equal(res.windowOutcome.source, windowOutcome.source);
  assert.equal(res.windowOutcome.provided, windowOutcome.provided);
  assert.equal(res.windowOutcome.kind, windowOutcome.kind);
  assert.equal(res.windowOutcome.complete, windowOutcome.complete);
  assert.deepEqual(res.windowOutcome.missing, windowOutcome.missing);
  assert.deepEqual(res.windowOutcome.errors, []);
  if (windowOutcome.source === 'none') {
    assert.deepEqual(res.windowOutcome.fields, []);
    assert.deepEqual(res.windowOutcome, {
      source: 'none', provided: false, kind: 'none', fields: [], missing: [], complete: null, errors: [],
    });
  }

  assert.deepEqual(res.runnerPlan, {
    ok: true,
    ready: true,
    mode: 'dry-run',
    phaseTimeoutMs: M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
    missingDrivers: [],
    missing: [],
  });

  const runner = res.runner;
  assert.ok(runner && typeof runner === 'object');
  assert.equal(runner.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(runner.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(runner.dryRun, true);
  assert.equal(runner.executed, false);
  assert.equal(runner.mode, 'dry-run');
  assert.equal(runner.stage, 'dry-run');
  assert.equal(runner.ok, true, JSON.stringify(runner.errors));
  assert.equal(runner.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS);
  assert.equal(runner.exitCode, res.exitCode);
  assert.equal(runner.formalPass, false);
  assert.equal(runner.windowValid, false);
  assert.equal(runner.windowId, M2_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(runner.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(runner.errors, []);
  assert.deepEqual(runner.warnings, []);
  for (const key of [
    'lock', 'outerMeta', 'outerMetaVerification', 'outerMetaConsistency', 'orchestrator',
    'bundle', 'report', 'verdict', 'sampleCounts', 'sampleCountsProvenance', 'sampleCountsMissingBlocks',
  ]) {
    assert.equal(runner[key], null, `runner.${key} 必须为 null`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(runner.plan, 'outerMeta'), false);
  assert.deepEqual(runner.guards, {
    browserLaunchedByRunner: false,
    lockTouchedInDryRun: false,
    lockCreatedByRunner: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    telemetryFabricated: false,
  });
  assert.ok(Array.isArray(runner.notes) && runner.notes.some((note) => note.includes('dry-run')));
}

// ---------------------------------------------------------------------------
// 1. Real repo M2 target/trajectory/hard-gate spec baseline consistency
// ---------------------------------------------------------------------------

test('m462: 真实仓库 M2 靶子/轨迹/硬门规格基线内部一致（typora-baseline、boxhead/clash-royale 轨迹、M360/M378/M364）', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'typora-baseline.json'), 'utf8'));
  assert.equal(baseline.commit, 'c8b2f0486828f30492b4a9345bcd1f486a4a868e');
  assert.equal(baseline.shortCommit, 'c8b2f04');
  assert.deepEqual(baseline.games.m2FirstOptInGames, ['clash-royale', 'boxhead']);
  assert.deepEqual(baseline.games.m2FirstOptInGames, [...M2_FORMAL_PREFERRED_GAMES]);
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    assert.equal(baseline.games.markerFiles.includes(`${gameId}/lowpoly.json`), true, `baseline markerFiles 缺 ${gameId}`);
  }

  // Preferred (boxhead/clash-royale) and 9-game sweep tables are single-sourced.
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], ['clash-royale', 'boxhead']);
  assert.deepEqual([...DEFAULT_GAMES], [...M2_FORMAL_PREFERRED_GAMES], 'M343 默认靶子游戏必须等于 M2 首选两款');
  assert.equal(M2_FORMAL_GAMES.length, 9);
  assert.deepEqual([...M2_FORMAL_GAMES], [...M2_GAMES]);
  assert.equal(new Set(M2_FORMAL_GAMES).size, 9);
  for (const gameId of M2_FORMAL_GAMES) {
    assert.equal(typeof GAME_ENTRY[gameId], 'string', `GAME_ENTRY.${gameId}`);
    assert.equal(GAME_ENTRY[gameId].length > 0, true);
  }
  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    assert.equal(M2_FORMAL_GAMES.includes(gameId), true);
    assert.equal(GAME_ENTRY[gameId], 'game.html');
  }

  // Real trajectory suite self-check + frozen seed/viewport/travel contract.
  const suite = assertFormalTrajectorySuite();
  assert.equal(suite.ok, true);
  assert.equal(suite.schemaVersion, 'm2-formal-trajectory/1');
  assert.deepEqual([...suite.games], [...M2_FORMAL_PREFERRED_GAMES]);
  assert.equal(suite.seed, M2_FORMAL_SEED);
  assert.equal(suite.seed, 1592594996);
  assert.equal(suite.browserVerified, false);
  assert.equal(M2_FORMAL_BROWSER_VERIFICATION.performed, false);
  assert.deepEqual(Object.keys(FORMAL_TRAJECTORIES).sort(), [...M2_FORMAL_PREFERRED_GAMES].sort());
  assert.deepEqual({ ...M2_FORMAL_TRAJECTORY_IDS }, { 'clash-royale': 'cr-60s-full-flow', boxhead: 'boxhead-menu-and-hud' });
  assert.deepEqual([...M2_FORMAL_TRAVEL_RATIO_RANGE], [0.9, 1.11]);
  assert.equal(M2_FORMAL_MIN_TOUCH_TRAVEL_PX, 200);
  assert.equal(M2_FORMAL_JS_SCROLL_TOLERANCE_PX, 0.2);

  for (const gameId of M2_FORMAL_PREFERRED_GAMES) {
    const trajectory = FORMAL_TRAJECTORIES[gameId];
    assert.equal(trajectory.id, M2_FORMAL_TRAJECTORY_IDS[gameId]);
    assert.equal(trajectory.gameId, gameId);
    assert.equal(trajectory.seed, M2_FORMAL_SEED);
    assert.deepEqual({ ...trajectory.viewport }, { ...M2_VIEWPORT });
    assert.equal(suite.stepCounts[gameId], trajectory.steps.length);
    assert.equal(suite.assertionCounts[gameId], trajectory.assertions.length + trajectory.travelAssertions.length);
    assert.equal(suite.stepCounts[gameId] > 0, true);
    assert.equal(suite.assertionCounts[gameId] > 0, true);

    // Real consumer spec (M310/M343 shape).
    const formalSteps = getFormalSteps(gameId);
    assert.deepEqual(formalSteps, trajectory.steps);
    const consumerSpec = toConsumerGameSpec(gameId);
    assert.equal(consumerSpec.id, gameId);
    assert.equal(consumerSpec.entry, GAME_ENTRY[gameId]);
    assert.equal(typeof consumerSpec.readySelector, 'string');
    assert.equal(consumerSpec.readySelector.startsWith('#'), true);
    assert.equal(consumerSpec.screenSelectors.includes(consumerSpec.readySelector), true);
    assert.equal(consumerSpec.probes.length > 0, true);
    assert.deepEqual(consumerSpec.steps, formalSteps);

    // Real target/sweep game spec (M343/M385 entry/readySelector + M372 sweep steps).
    const builtSpec = buildGameSpec(gameId);
    assert.equal(builtSpec.id, consumerSpec.id);
    assert.equal(builtSpec.entry, consumerSpec.entry);
    assert.equal(builtSpec.readySelector, consumerSpec.readySelector);
    assert.deepEqual(builtSpec.probes, consumerSpec.probes);
    assert.deepEqual(builtSpec.steps, getGameSteps(gameId));
    assert.doesNotThrow(() => assertValidSteps(gameId, getGameSteps(gameId)));
    const sweepSpec = buildSweepGameSpec(gameId);
    assert.equal(sweepSpec.id, builtSpec.id);
    assert.equal(sweepSpec.entry, builtSpec.entry);
    assert.equal(sweepSpec.readySelector, builtSpec.readySelector);
    assert.deepEqual(sweepSpec.steps, getSweepSteps(gameId));
    assert.doesNotThrow(() => assertValidSteps(gameId, getSweepSteps(gameId)));
    assert.doesNotThrow(() => assertValidSteps(gameId, formalSteps));

    const compat = getRunnerCompatibility(gameId);
    assert.equal(compat.trajectoryId, M2_FORMAL_TRAJECTORY_IDS[gameId]);
    assert.equal(compat.directRunnableByM310Worker, true);
    assert.deepEqual([...compat.unsupportedActionsUsed], []);
    assert.equal(compat.directRunnableByM343OptInArm, true);
    assert.equal(compat.requiresSeedInitScript, true);
    assert.equal(compat.requiresSeedReadbackEvaluation, true);
  }

  // M360 locked phase table + 6-driver contract.
  assert.equal([...M2_WINDOW_PHASE_IDS].length, 10);
  assert.deepEqual([...M2_WINDOW_DRIVER_NAMES], [
    'prepareWindow', 'runColdDeckArm', 'runOptinDual', 'runPageErrorSweep', 'runCircuitDrill', 'readOuterMeta',
  ]);
  assert.deepEqual(M2_WINDOW_DRIVER_PHASE_MAP, {
    prepareWindow: 'pre-lock-prep',
    runColdDeckArm: 'timing-abba',
    runOptinDual: 'p0-dual-run',
    runPageErrorSweep: 'pageerror-sweep',
    runCircuitDrill: 'circuit-drill',
    readOuterMeta: 'outer-meta',
  });
  assert.deepEqual([...M2_WINDOW_IN_WINDOW_PHASE_IDS], ['timing-abba', 'p0-dual-run', 'pageerror-sweep', 'circuit-drill']);
  assert.deepEqual(M2_WINDOW_PHASES.slice(5).map((phase) => phase.id), expectedPostWindowPhaseIds());
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.lockedThresholds, expectedLockedThresholds());
  assert.equal(M2_WINDOW_ORCHESTRATOR.defaultWindowId, M2_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(M2_WINDOW_ORCHESTRATOR.defaultPhaseTimeoutMs, M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(M2_WINDOW_ORCHESTRATOR_SCHEMA_VERSION, 'audit-m2-window-orchestrator/1');
  assert.equal(M2_WINDOW_ORCHESTRATOR_KIND, 'audit-m2-window-orchestrator');
  assert.equal(M2_WINDOW_PLAN_SCHEMA_VERSION, 'audit-m2-window-plan/1');
  assert.equal(M2_WINDOW_PLAN_KIND, 'audit-m2-window-plan');

  // 27-field outerMeta + M378 defaults/exit codes + M2 schema constants.
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.deepEqual([...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.equal(new Set(M2_FORMAL_REQUIRED_OUTER_META_FIELDS).size, 27);
  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_TOOL, 'audit-formal-window-lock-driver');
  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION, 1);
  assert.equal(Object.keys(FORMAL_WINDOW_LOCK_DEFAULTS).length > 0, true);
  assert.equal(Object.keys(FORMAL_WINDOW_LOCK_EXIT_CODES).length, 11);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.SUCCESS, 0);
  assert.equal(FORMAL_WINDOW_LOCK_EXIT_CODES.IN_WINDOW_ERROR, 1);
  assert.deepEqual({ ...M2_FORMAL_WINDOW_RUN.exitCodes }, { ...M2_FORMAL_WINDOW_RUN_EXIT_CODES });
  assert.equal(M2_FORMAL_SCHEMA_VERSION, 'audit-m2-formal-gate-report/1');
  assert.equal(M2_FORMAL_REPORT_KIND, 'audit-m2-formal-gate-report');
  assert.equal(M2_FORMAL_WINDOW_RUN.lockProtocolSteps.length, 15);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.lockProtocolSteps, M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.driverNames, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.orchestratorPhases, M2_WINDOW_PHASE_IDS);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.inWindowPhaseIds, M2_WINDOW_IN_WINDOW_PHASE_IDS);

  // M364 real driver factory metadata (no deps invoked here).
  assert.equal(M2_FORMAL_WINDOW_DRIVERS.schemaVersion, 'audit-m2-formal-window-drivers/1');
  assert.equal(M2_FORMAL_WINDOW_DRIVERS.kind, 'audit-m2-formal-window-drivers');
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.driverNames, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.driverPhaseMap, M2_WINDOW_DRIVER_PHASE_MAP);
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.preferredGames, M2_FORMAL_PREFERRED_GAMES);
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.games, M2_FORMAL_GAMES);
  const createdDrivers = createM2FormalWindowDrivers(makeDriverDeps());
  assert.deepEqual(Object.keys(createdDrivers).sort(), [...M2_WINDOW_DRIVER_NAMES].sort());
  assert.equal(Object.isFrozen(createdDrivers), true);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(typeof createdDrivers[name], 'function', name);
});

// ---------------------------------------------------------------------------
// 2. Launcher default dry-run against real boxhead/clash-royale specs
// ---------------------------------------------------------------------------

test('m462: launcher 默认 dry-run 针对真实 boxhead/clash-royale 规格输出 M360 阶段/六驱动/lock 目标/27 字段 outerMeta 合同，零调用零落盘', async (t) => {
  const root = makeTempDir(t, 'm462-launch-dry-');
  const teamDir = path.join(root, 'team');
  const lockPath = path.join(teamDir, 'chrome.lock');
  const slotsDir = path.join(teamDir, 'slots');
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();
  const lockSpies = makeDryRunLockSpies();
  const initialRootEntries = fs.readdirSync(root);
  const options = {
    teamDir,
    drivers: tracked.drivers,
    callbacks,
    lock: lockSpies.lock,
    generatedAt: FIXED_GENERATED_AT,
  };

  // Plan entry (no runner call).
  let runnerCalls = 0;
  const spyRunnerFn = async () => {
    runnerCalls += 1;
    throw new Error('buildM2FormalWindowLaunchPlan 不得调用 runnerFn');
  };
  const spyPlan = await buildM2FormalWindowLaunchPlan({ ...options, runnerFn: spyRunnerFn });
  assert.equal(runnerCalls, 0, 'buildM2FormalWindowLaunchPlan 不得调用 runnerFn');
  assert.equal(spyPlan.ok, true, JSON.stringify(spyPlan.errors));
  assert.equal(spyPlan.runnerFn, spyRunnerFn, '显式 runnerFn 必须原样透传');
  assert.deepEqual(spyPlan.errors, []);
  assert.deepEqual(spyPlan.warnings, []);
  assert.equal(spyPlan.notes.length, 2);
  assert.ok(spyPlan.notes.some((note) => note.includes('in-process launcher')));
  assert.ok(spyPlan.notes.some((note) => note.includes('dry-run')));
  assert.equal(spyPlan.summary.inProcess, true);
  assert.equal(spyPlan.summary.wrapperNested, false);
  assert.equal(spyPlan.summary.dryRun, true);
  assert.equal(spyPlan.summary.lock.conflict, false);
  assert.deepEqual(spyPlan.summary.lock.target, {
    teamDir: path.resolve(teamDir),
    lockPath: path.resolve(lockPath),
    slotsDir: path.resolve(slotsDir),
    explicit: true,
  });
  assert.deepEqual(spyPlan.summary.lock.callbacksSource, {
    probeChrome: 'injected',
    runProbes: 'injected',
    runHostLoad: 'injected',
    runOuterProbe: 'injected',
    probeBaseline: 'explicit',
  });
  assert.equal(spyPlan.summary.lock.probeBaselineProvided, true);
  assert.equal(spyPlan.summary.lock.probeBaselineSource, 'explicit');
  assert.deepEqual(spyPlan.summary.drivers, { source: 'drivers', provided: true });
  assert.deepEqual(spyPlan.summary.windowOutcome, {
    source: 'none', provided: false, kind: 'none', fields: [], missing: [], complete: null, errors: [],
  });
  assert.deepEqual(spyPlan.summary.runnerPlan, {
    ok: true,
    ready: true,
    mode: 'dry-run',
    phaseTimeoutMs: M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
    missingDrivers: [],
    missing: [],
  });
  const defaultPlan = await buildM2FormalWindowLaunchPlan(options);
  assert.equal(defaultPlan.ok, true, JSON.stringify(defaultPlan.errors));
  assert.equal(defaultPlan.runnerFn, runM2FormalWindowEndToEnd, '默认 runnerFn 必须是 M387 runM2FormalWindowEndToEnd');
  const ro = defaultPlan.runnerOptions;
  assert.equal(ro.dryRun, true);
  assert.equal(ro.teamDir, teamDir);
  assert.equal(ro.drivers, tracked.drivers);
  assert.equal(ro.probeChrome, callbacks.probeChrome);
  assert.equal(ro.runProbes, callbacks.runProbes);
  assert.equal(ro.runHostLoad, callbacks.runHostLoad);
  assert.equal(ro.runOuterProbe, callbacks.runOuterProbe);
  assert.equal(ro.probeBaseline, callbacks.probeBaseline);
  assert.equal(ro.generatedAt, FIXED_GENERATED_AT);
  assert.equal(ro.fs, lockSpies.runtime.spyFs);
  assert.equal(ro.now, lockSpies.lock.now);
  assert.equal(ro.sleep, lockSpies.lock.sleep);
  assert.equal(ro.owner, M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.owner);
  assert.equal(ro.task, M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.task);
  assert.match(ro.token, /^[0-9a-f]{32}$/, '缺省 token 必须是随机 16 字节 hex');
  for (const absent of [
    'lock', 'callbacks', 'driverDeps', 'runnerInput', 'input', 'windowOutcome', 'outcomeFacts',
    'outerMeta', 'outerMetaPath', 'baselineJsonPath', 'windowId', 'phaseTimeoutMs',
  ]) {
    assert.equal(absent in ro, false, `runnerOptions 不得含 ${absent}`);
  }
  lockSpies.assertNoFsTouched('buildPlan dry-run');
  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'buildPlan dry-run');

  // Default dry-run entry (real M387 runner).
  const res = await runM2FormalWindowLaunch(options);
  assertLauncherDryRunEnvelope(res, {
    teamDir,
    lockPath,
    slotsDir,
    callbacksSource: {
      probeChrome: 'injected',
      runProbes: 'injected',
      runHostLoad: 'injected',
      runOuterProbe: 'injected',
      probeBaseline: 'explicit',
    },
    probeBaselineSource: 'explicit',
    windowOutcome: { source: 'none', provided: false, kind: 'none', complete: null, missing: [] },
    driversSummary: { source: 'drivers' },
  });
  assertRealSpecRunnerPlan(res.runner.plan, {
    drivers: tracked.drivers,
    probeBaseline: callbacks.probeBaseline,
    teamDir,
    lockPath,
    slotsDir,
  });
  assert.equal(res.runner.plan.windowId, M2_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(res.runner.plan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(res.runner.plan.phaseTimeoutMs, M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.deepEqual(res.runner.guards, res.runner.plan.guards);
  assert.deepEqual(res.runner.plan.games.preferred, [...M2_FORMAL_PREFERRED_GAMES]);
  assert.deepEqual(res.runner.plan.games.sweep, [...M2_FORMAL_GAMES]);

  // Zero invocation / zero writes.
  assert.equal(tracked.calls.length, 0, 'dry-run 不得调用六驱动');
  assertNoCalls(calls, 'dry-run');
  lockSpies.assertNoFsTouched('dry-run');
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建 teamDir');
  assert.equal(fs.existsSync(lockPath), false, 'dry-run 不得创建 chrome.lock');
  assert.equal(fs.existsSync(slotsDir), false, 'dry-run 不得创建 slots');
  assert.deepEqual(fs.readdirSync(root), initialRootEntries);
  assertReportsUntouched('launcher dry-run');

  // Deterministic: same options -> deep-equal envelope, still zero calls/writes.
  const resAgain = await runM2FormalWindowLaunch(options);
  assert.deepEqual(resAgain, res, '同参数两次 default dry-run 结果必须一致');
  assert.equal(JSON.stringify(resAgain), JSON.stringify(res));
  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'dry-run repeat');
  lockSpies.assertNoFsTouched('dry-run repeat');
  assert.deepEqual(fs.readdirSync(root), initialRootEntries);
  assert.equal(fs.existsSync(teamDir), false);
  assertReportsUntouched('launcher dry-run repeat');
});

// ---------------------------------------------------------------------------
// 3. Default wrapper-tooling callbacks via temp baseline JSON + split target +
//    driverDeps / input binding
// ---------------------------------------------------------------------------

test('m462: 默认 wrapper-tooling 锁回调（仅 temp baselineJsonPath）、拆分锁目标与 driverDeps/input 绑定产出 real-spec 计划且零锁零写', async (t) => {
  // A. Default callbacks: only a temp baselineJsonPath (no injected callbacks).
  {
    const root = makeTempDir(t, 'm462-default-callbacks-');
    const teamDir = path.join(root, 'team');
    const lockPath = path.join(teamDir, 'chrome.lock');
    const slotsDir = path.join(teamDir, 'slots');
    const baselinePath = writeFile(root, 'baseline.json', JSON.stringify(makeBaselineDoc(FIXTURE_PROBE_BASELINE)));
    const tracked = makeTrackedDrivers(makeDriverDeps());
    const lockSpies = makeDryRunLockSpies();
    const options = {
      teamDir,
      drivers: tracked.drivers,
      baselineJsonPath: baselinePath,
      lock: lockSpies.lock,
      generatedAt: FIXED_GENERATED_AT,
    };

    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.summary.lock.callbacksSource.probeChrome, 'wrapper-tooling');
    assert.equal(plan.summary.lock.callbacksSource.runProbes, 'wrapper-tooling');
    assert.equal(plan.summary.lock.callbacksSource.runHostLoad, 'wrapper-tooling');
    assert.equal(plan.summary.lock.callbacksSource.runOuterProbe, 'wrapper-tooling');
    assert.equal(plan.summary.lock.callbacksSource.probeBaseline, 'baseline-json');
    assert.equal(plan.summary.lock.callbacksSource.probeBaselinePath, path.resolve(baselinePath));
    assert.equal(plan.summary.lock.probeBaselineProvided, true);
    assert.equal(plan.summary.lock.probeBaselineSource, 'baseline-json');
    assert.equal(plan.summary.runnerPlan.ready, true);
    assert.equal(plan.runnerOptions.probeBaseline, FIXTURE_PROBE_BASELINE);
    for (const key of ['probeChrome', 'runProbes', 'runHostLoad', 'runOuterProbe']) {
      assert.equal(typeof plan.runnerOptions[key], 'function', `runnerOptions.${key}`);
    }
    assert.equal('baselineJsonPath' in plan.runnerOptions, false);

    const res = await runM2FormalWindowLaunch(options);
    assertLauncherDryRunEnvelope(res, {
      teamDir,
      lockPath,
      slotsDir,
      callbacksSource: {
        probeChrome: 'wrapper-tooling',
        runProbes: 'wrapper-tooling',
        runHostLoad: 'wrapper-tooling',
        runOuterProbe: 'wrapper-tooling',
        probeBaseline: 'baseline-json',
        probeBaselinePath: path.resolve(baselinePath),
      },
      probeBaselineSource: 'baseline-json',
      windowOutcome: { source: 'none', provided: false, kind: 'none', complete: null, missing: [] },
      driversSummary: { source: 'drivers' },
    });
    assertRealSpecRunnerPlan(res.runner.plan, {
      drivers: tracked.drivers,
      probeBaseline: FIXTURE_PROBE_BASELINE,
      teamDir,
      lockPath,
      slotsDir,
    });
    assert.equal(tracked.calls.length, 0);
    lockSpies.assertNoFsTouched('default callbacks dry-run');
    assert.equal(fs.existsSync(teamDir), false);
    assert.deepEqual(fs.readdirSync(root), ['baseline.json']);
    assertReportsUntouched('default callbacks dry-run');
  }

  // B. Split lock target (lockPath + slotsDir) + driverDeps real M364 factory.
  {
    const root = makeTempDir(t, 'm462-split-deps-');
    const lockPath = path.join(root, 'split-team', 'chrome.lock');
    const slotsDir = path.join(root, 'split-slots');
    const teamDir = path.dirname(lockPath);
    const baselinePath = writeFile(root, 'baseline.json', JSON.stringify(makeBaselineDoc(FIXTURE_PROBE_BASELINE)));
    const options = {
      lockPath,
      slotsDir,
      driverDeps: makeDriverDeps(),
      baselineJsonPath: baselinePath,
      generatedAt: FIXED_GENERATED_AT,
    };

    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.deepEqual(plan.summary.lock.target, {
      teamDir: path.resolve(teamDir),
      lockPath: path.resolve(lockPath),
      slotsDir: path.resolve(slotsDir),
      explicit: true,
    });
    assert.deepEqual(plan.summary.drivers, { source: 'driverDeps', provided: true });
    assert.equal(plan.summary.runnerPlan.ready, true);
    assert.deepEqual(Object.keys(plan.runnerOptions.drivers).sort(), [...M2_WINDOW_DRIVER_NAMES].sort());
    for (const name of M2_WINDOW_DRIVER_NAMES) {
      assert.equal(typeof plan.runnerOptions.drivers[name], 'function', `driverDeps drivers.${name}`);
    }

    const res = await runM2FormalWindowLaunch(options);
    assertLauncherDryRunEnvelope(res, {
      teamDir,
      lockPath,
      slotsDir,
      callbacksSource: plan.summary.lock.callbacksSource,
      probeBaselineSource: 'baseline-json',
      windowOutcome: { source: 'none', provided: false, kind: 'none', complete: null, missing: [] },
      driversSummary: { source: 'driverDeps' },
    });
    assertRealSpecRunnerPlan(res.runner.plan, {
      drivers: plan.runnerOptions.drivers,
      probeBaseline: FIXTURE_PROBE_BASELINE,
      teamDir,
      lockPath,
      slotsDir,
      lockTargetTeamDir: null,
    });
    assert.equal(fs.existsSync(teamDir), false, '拆分锁目标 dry-run 不得创建 teamDir');
    assert.equal(fs.existsSync(slotsDir), false, '拆分锁目标 dry-run 不得创建 slotsDir');
    assert.deepEqual(fs.readdirSync(root), ['baseline.json']);
    assertReportsUntouched('split + driverDeps dry-run');
  }

  // C. input binding: real games list + outcomeFacts -> windowTelemetry/sampleCounts.
  {
    const root = makeTempDir(t, 'm462-input-binding-');
    const teamDir = path.join(root, 'team');
    const lockPath = path.join(teamDir, 'chrome.lock');
    const slotsDir = path.join(teamDir, 'slots');
    const baseInput = makeInputConfig();
    const outcome = makeOutcomeFacts();
    const input = {
      ...baseInput,
      dualRun: { ...baseInput.dualRun, games: [...M2_FORMAL_PREFERRED_GAMES] },
      outcomeFacts: outcome,
    };
    const { callbacks, calls } = makeCountingCallbacks();
    const options = { teamDir, input, callbacks, generatedAt: FIXED_GENERATED_AT };

    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, true, JSON.stringify(plan.errors));
    assert.equal(plan.summary.drivers.source, 'input');
    assert.equal(plan.summary.drivers.provided, true);
    assert.equal(plan.summary.drivers.deps.prepareManifestSource, 'envFacts');
    assert.deepEqual(plan.summary.drivers.deps.arms, ['prepare', 'coldDeck', 'dualRun', 'pageErrorSweep', 'circuitDrill']);
    assert.equal(plan.summary.windowOutcome.source, 'input');
    assert.equal(plan.summary.windowOutcome.provided, true);
    assert.equal(plan.summary.windowOutcome.kind, 'facts');
    assert.equal(plan.summary.windowOutcome.complete, true);
    assert.deepEqual(plan.summary.windowOutcome.missing, []);
    for (const field of [
      'contextsOpenAtEnd', 'openContextsAfterClose', 'contextLeakMax', 'contextTrackingValid',
      'sampleCounts.cold-deck', 'sampleCounts.cold-battle', 'sampleCounts.steady-deck',
      'sampleCounts.steady-battle', 'loadSamples',
    ]) {
      assert.equal(plan.summary.windowOutcome.fields.includes(field), true, `windowOutcome fields 缺 ${field}`);
    }
    assert.deepEqual(plan.runnerOptions.windowTelemetry, {
      contextsOpenAtEnd: outcome.contextsOpenAtEnd,
      openContextsAfterClose: outcome.openContextsAfterClose,
      contextLeakMax: outcome.contextLeakMax,
      contextTrackingValid: outcome.contextTrackingValid,
      loadSamples: outcome.loadSamples,
    });
    assert.deepEqual(plan.runnerOptions.sampleCounts, outcome.sampleCounts);
    assert.equal(plan.summary.runnerPlan.ready, true);
    assert.deepEqual(Object.keys(plan.runnerOptions.drivers).sort(), [...M2_WINDOW_DRIVER_NAMES].sort());

    const res = await runM2FormalWindowLaunch(options);
    assertLauncherDryRunEnvelope(res, {
      teamDir,
      lockPath,
      slotsDir,
      callbacksSource: {
        probeChrome: 'injected',
        runProbes: 'injected',
        runHostLoad: 'injected',
        runOuterProbe: 'injected',
        probeBaseline: 'explicit',
      },
      probeBaselineSource: 'explicit',
      windowOutcome: { source: 'input', provided: true, kind: 'facts', complete: true, missing: [] },
      driversSummary: { source: 'input', deps: plan.summary.drivers.deps },
    });
    assertRealSpecRunnerPlan(res.runner.plan, {
      drivers: plan.runnerOptions.drivers,
      probeBaseline: callbacks.probeBaseline,
      teamDir,
      lockPath,
      slotsDir,
    });
    assert.deepEqual(res.windowOutcome.fields, plan.summary.windowOutcome.fields);
    assertNoCalls(calls, 'input dry-run');
    assert.equal(fs.existsSync(teamDir), false);
    assert.deepEqual(fs.readdirSync(root), []);
    assertReportsUntouched('input dry-run');
  }
});

// ---------------------------------------------------------------------------
// 4. Explicit lock target missing / incomplete / conflict preflight
// ---------------------------------------------------------------------------

test('m462: 显式锁目标缺失/不完整/冲突预检 fail-closed（冲突 exit 2 runner=null；缺失/不完整 execute preflight exit 2 零副作用）', async (t) => {
  const root = makeTempDir(t, 'm462-lock-targets-');
  const teamDir = path.join(root, 'team');
  const otherLock = path.join(root, 'other', 'chrome.lock');
  const otherSlots = path.join(root, 'other', 'slots');
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();
  const base = { drivers: tracked.drivers, callbacks, generatedAt: FIXED_GENERATED_AT };
  const initialEntries = fs.readdirSync(root);

  // 1. Conflicting targets: launcher preflight rejects before any runner call.
  for (const [label, extra, expectedPath] of [
    ['teamDir+lockPath', { teamDir, lockPath: otherLock }, 'lockPath'],
    ['teamDir+slotsDir', { teamDir, slotsDir: otherSlots }, 'slotsDir'],
    ['teamDir+lockPath+slotsDir', { teamDir, lockPath: otherLock, slotsDir: otherSlots }, 'lockPath'],
  ]) {
    let runnerCalls = 0;
    const options = {
      ...base,
      ...extra,
      runnerFn: async () => {
        runnerCalls += 1;
        throw new Error(`${label}: lock-target-conflict 不得调用 runner`);
      },
    };
    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, false, label);
    assert.equal(plan.summary.lock.conflict, true, label);
    assert.ok(
      plan.errors.some((e) => e.code === 'lock-target-conflict' && e.path === expectedPath),
      `${label}: ${JSON.stringify(plan.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
    assert.equal(plan.runnerOptions, null, label);
    assert.equal(plan.runnerFn, null, label);

    const res = await runM2FormalWindowLaunch(options);
    assertDeepFrozen(res);
    assert.equal(res.ok, false, label);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.exitCode, M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR, label);
    assert.equal(res.exitCode, 2, label);
    assert.equal(res.runner, null, label);
    assert.equal(res.dryRun, true, label);
    assert.equal(res.executed, false, label);
    assert.equal(res.windowValid, false, label);
    assert.equal(res.formalPass, false, label);
    assert.equal(res.inProcess, true, label);
    assert.equal(res.wrapperNested, false, label);
    assert.equal(res.lock.conflict, true, label);
    assert.ok(res.errors.some((e) => e.code === 'lock-target-conflict'), label);
    assert.ok(res.notes.some((note) => note.includes('preflight 失败')), label);
    assert.equal(runnerCalls, 0, label);
    assert.equal(tracked.calls.length, 0, label);
    assert.equal(calls.probeChrome, 0, label);
    assert.equal(fs.existsSync(teamDir), false, `${label}: 不得创建 teamDir`);
    assert.equal(fs.existsSync(path.join(root, 'other')), false, `${label}: 不得创建冲突目标目录`);
    assert.deepEqual(fs.readdirSync(root), initialEntries, label);
  }

  // 2. Missing lock target: dry-run plan inspectable but not ready; execute
  //    fails at M387 preflight with exit 2 and zero side effects.
  const noLockPlan = await buildM2FormalWindowLaunchPlan(base);
  assert.equal(noLockPlan.ok, true, JSON.stringify(noLockPlan.errors));
  assert.deepEqual(noLockPlan.errors, []);
  assert.deepEqual(noLockPlan.summary.lock.target, {
    teamDir: null, lockPath: null, slotsDir: null, explicit: false,
  });
  assert.equal(noLockPlan.summary.lock.conflict, false);
  assert.deepEqual(noLockPlan.summary.runnerPlan, {
    ok: true,
    ready: false,
    mode: 'dry-run',
    phaseTimeoutMs: M2_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
    missingDrivers: [],
    missing: [{ code: 'missing-lock-target', path: 'teamDir' }],
  });

  const dryNoLock = await runM2FormalWindowLaunch(base);
  assertDeepFrozen(dryNoLock);
  assert.equal(dryNoLock.ok, true, JSON.stringify(dryNoLock.errors));
  assert.equal(dryNoLock.stage, 'dry-run');
  assert.equal(dryNoLock.exitCode, 0);
  assert.equal(dryNoLock.dryRun, true);
  assert.equal(dryNoLock.executed, false);
  assert.equal(dryNoLock.windowValid, false);
  assert.equal(dryNoLock.formalPass, false);
  assert.equal(dryNoLock.runner.plan.ready, false);
  assert.ok(dryNoLock.runner.plan.readiness.missing.some((m) => m.code === 'missing-lock-target' && m.path === 'teamDir'));
  assert.deepEqual(dryNoLock.runner.plan.lockProtocol.lockTarget, {
    explicit: false, teamDir: null, lockPath: null, slotsDir: null,
  });
  assert.equal(dryNoLock.runner.plan.lockProtocol.requiredOuterMetaFieldCount, 27);
  assert.deepEqual(dryNoLock.runner.plan.phases.map((p) => p.id), [...M2_WINDOW_PHASE_IDS]);
  assert.deepEqual(dryNoLock.runner.plan.drivers.required, [...M2_WINDOW_DRIVER_NAMES]);
  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'no-lock dry-run');
  assert.deepEqual(fs.readdirSync(root), initialEntries);

  const execNoLock = await runM2FormalWindowLaunch({ ...base, dryRun: false });
  assertDeepFrozen(execNoLock);
  assert.equal(execNoLock.ok, false);
  assert.equal(execNoLock.dryRun, false);
  assert.equal(execNoLock.executed, false);
  assert.equal(execNoLock.stage, 'preflight');
  assert.equal(execNoLock.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR);
  assert.equal(execNoLock.exitCode, 2);
  assert.equal(execNoLock.windowValid, false);
  assert.equal(execNoLock.formalPass, false);
  assert.ok(execNoLock.runner && execNoLock.runner.stage === 'preflight');
  assert.equal(execNoLock.runner.ok, false);
  assert.equal(execNoLock.runner.exitCode, 2);
  assert.ok(
    execNoLock.errors.some((e) => e.code === 'missing-lock-target' && e.path === 'teamDir'),
    JSON.stringify(execNoLock.errors.map((e) => `${e.code}@${e.path}`)),
  );
  for (const key of ['lock', 'outerMeta', 'outerMetaVerification', 'outerMetaConsistency', 'orchestrator', 'bundle', 'report', 'verdict']) {
    assert.equal(execNoLock.runner[key], null, `runner.${key}`);
  }
  assert.equal(tracked.calls.length, 0, 'execute preflight 失败不得调用驱动');
  assertNoCalls(calls, 'execute no-lock preflight');
  assert.equal(fs.existsSync(teamDir), false);
  assert.equal(fs.existsSync(otherLock), false);
  assert.deepEqual(fs.readdirSync(root), initialEntries);
  assertReportsUntouched('missing lock target preflight');

  // 3. Partial split targets: lockPath only (missing slotsDir) / slotsDir only (missing lockPath).
  const onlyLockPath = path.join(root, 'split', 'chrome.lock');
  const splitPlan = await buildM2FormalWindowLaunchPlan({ ...base, lockPath: onlyLockPath });
  assert.equal(splitPlan.ok, true, JSON.stringify(splitPlan.errors));
  assert.deepEqual(splitPlan.summary.lock.target, {
    teamDir: path.dirname(path.resolve(onlyLockPath)),
    lockPath: path.resolve(onlyLockPath),
    slotsDir: null,
    explicit: false,
  });
  assert.equal(splitPlan.summary.lock.conflict, false);
  assert.equal(splitPlan.summary.runnerPlan.ready, false);
  assert.deepEqual(splitPlan.summary.runnerPlan.missing, [{ code: 'missing-lock-target', path: 'slotsDir' }]);

  const drySplit = await runM2FormalWindowLaunch({ ...base, lockPath: onlyLockPath });
  assert.deepEqual([drySplit.stage, drySplit.exitCode, drySplit.ok], ['dry-run', 0, true]);
  assert.equal(drySplit.runner.plan.ready, false);
  assert.ok(drySplit.runner.plan.readiness.missing.some((m) => m.code === 'missing-lock-target' && m.path === 'slotsDir'));

  const execSplit = await runM2FormalWindowLaunch({ ...base, lockPath: onlyLockPath, dryRun: false });
  assert.equal(execSplit.ok, false);
  assert.equal(execSplit.stage, 'preflight');
  assert.equal(execSplit.exitCode, 2);
  assert.equal(execSplit.executed, false);
  assert.ok(
    execSplit.errors.some((e) => e.code === 'missing-lock-target' && e.path === 'slotsDir'),
    JSON.stringify(execSplit.errors.map((e) => `${e.code}@${e.path}`)),
  );
  assert.equal(fs.existsSync(path.dirname(onlyLockPath)), false, '不得创建拆分锁目标目录');
  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'split preflight');

  const onlySlots = path.join(root, 'split-slots');
  const slotsOnlyPlan = await buildM2FormalWindowLaunchPlan({ ...base, slotsDir: onlySlots });
  assert.equal(slotsOnlyPlan.ok, true);
  assert.equal(slotsOnlyPlan.summary.lock.target.explicit, false);
  assert.equal(slotsOnlyPlan.summary.runnerPlan.ready, false);
  assert.deepEqual(slotsOnlyPlan.summary.runnerPlan.missing, [{ code: 'missing-lock-target', path: 'lockPath' }]);
  assert.equal(fs.existsSync(onlySlots), false);

  // 4. Blank/non-string lock target paths fail closed at launcher preflight.
  for (const [key, value] of [['teamDir', ''], ['teamDir', '   '], ['lockPath', 42], ['slotsDir', null], ['teamDir', ['x']]]) {
    let runnerCalls = 0;
    const options = {
      ...base,
      [key]: value,
      runnerFn: async () => {
        runnerCalls += 1;
        return {};
      },
    };
    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, false, `${key}=${JSON.stringify(value)}`);
    assert.ok(
      plan.errors.some((e) => e.code === 'invalid-option' && e.path === key),
      `${key}=${JSON.stringify(value)}: ${JSON.stringify(plan.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
    const res = await runM2FormalWindowLaunch(options);
    assert.equal(res.ok, false);
    assert.equal(res.stage, 'preflight');
    assert.equal(res.exitCode, 2);
    assert.equal(res.runner, null);
    assert.equal(runnerCalls, 0);
    assert.ok(res.errors.some((e) => e.code === 'invalid-option' && e.path === key));
  }
  assert.equal(tracked.calls.length, 0);
  assert.deepEqual(fs.readdirSync(root), initialEntries);
  assertReportsUntouched('lock-target invalid paths');
});

// ---------------------------------------------------------------------------
// 5. Threshold / window-policy / outerMeta override rejection matrix
// ---------------------------------------------------------------------------

test('m462: 拒绝阈值/窗口策略/outerMeta 覆盖键（顶层/lock/callbacks/driverDeps/runnerInput/input/outcome）exit 2 runner=null', async (t) => {
  const root = makeTempDir(t, 'm462-overrides-');
  const teamDir = path.join(root, 'team');
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();
  const base = { teamDir, drivers: tracked.drivers, callbacks, generatedAt: FIXED_GENERATED_AT };
  const inputBase = makeInputConfig();
  const cases = [];

  const forbiddenSet = new Set(M2_FORMAL_WINDOW_LAUNCH.forbiddenKeys);
  for (const key of M2_FORMAL_WINDOW_LAUNCH.forbiddenKeys) {
    cases.push([`top.${key}`, { [key]: { any: true } }, 'threshold-override-rejected', key]);
    cases.push([`lock.${key}`, { lock: { [key]: { any: true } } }, 'threshold-override-rejected', `lock.${key}`]);
  }
  cases.push(['lock.runInWindow', { lock: { runInWindow: async () => ({}) } }, 'threshold-override-rejected', 'lock.runInWindow']);
  cases.push(['top.unknown', { surprise: true }, 'unexpected-option', 'surprise']);
  for (const key of M2_FORMAL_WINDOW_LAUNCH.lockReservedKeys) {
    if (forbiddenSet.has(key)) continue;
    cases.push([`lock.reserved.${key}`, { lock: { [key]: { any: true } } }, 'reserved-lock-option', `lock.${key}`]);
  }
  cases.push(['lock.unknown', { lock: { surprise: true } }, 'unexpected-lock-option', 'lock.surprise']);
  cases.push(['lock.invalid-container', { lock: [] }, 'invalid-option', 'lock']);

  cases.push(['callbacks.thresholds', { callbacks: { ...callbacks, thresholds: {} } }, 'unexpected-callback-option', 'callbacks.thresholds']);
  cases.push(['callbacks.outerMeta', { callbacks: { ...callbacks, outerMeta: {} } }, 'unexpected-callback-option', 'callbacks.outerMeta']);
  cases.push(['callbacks.probeChrome-type', { callbacks: { ...callbacks, probeChrome: 42 } }, 'invalid-option', 'callbacks.probeChrome']);
  cases.push(['callbacks.runOuterProbe-type', { callbacks: { ...callbacks, runOuterProbe: 5 } }, 'invalid-option', 'callbacks.runOuterProbe']);
  cases.push(['callbacks.probeBaseline-nonpositive', { callbacks: { ...callbacks, probeBaseline: 0 } }, 'invalid-option', 'callbacks.probeBaseline']);
  cases.push(['callbacks.invalid-container', { callbacks: [] }, 'invalid-option', 'callbacks']);
  cases.push(['callbacks.duplicate-probeBaseline', {
    probeBaseline: callbacks.probeBaseline,
    callbacks: { ...callbacks, probeBaseline: callbacks.probeBaseline },
  }, 'duplicate-option', 'probeBaseline']);

  cases.push(['drivers.duplicate', { drivers: tracked.drivers, driverDeps: makeDriverDeps() }, 'duplicate-driver-source', 'driverDeps']);
  cases.push(['driverDeps.outerMeta', { drivers: undefined, driverDeps: { ...makeDriverDeps(), outerMeta: {} } }, 'outermeta-injection-rejected', 'driverDeps.outerMeta']);
  cases.push(['driverDeps.outerMetaPath', { drivers: undefined, driverDeps: { ...makeDriverDeps(), outerMetaPath: 'x' } }, 'outermeta-injection-rejected', 'driverDeps.outerMetaPath']);
  cases.push(['driverDeps.thresholds', { drivers: undefined, driverDeps: { ...makeDriverDeps(), thresholds: {} } }, 'invalid-driver-deps', 'driverDeps']);
  cases.push(['runnerInput.outerMeta', { drivers: undefined, runnerInput: { drivers: tracked.drivers, outerMeta: {} } }, 'outermeta-injection-rejected', 'runnerInput.outerMeta']);
  cases.push(['runnerInput.unknown', { drivers: undefined, runnerInput: { drivers: tracked.drivers, surprise: 1 } }, 'unexpected-field', 'runnerInput.surprise']);
  cases.push(['runnerInput.duplicate', { drivers: undefined, runnerInput: { drivers: tracked.drivers, driverDeps: makeDriverDeps() } }, 'duplicate-driver-source', 'runnerInput']);
  cases.push(['input.outerMeta', { drivers: undefined, input: { ...inputBase, outerMeta: {} } }, 'outermeta-injection-rejected', 'input.outerMeta']);
  cases.push(['input.thresholds', { drivers: undefined, input: { ...inputBase, thresholds: {} } }, 'invalid-runner-input', 'input.thresholds']);

  cases.push(['outcomeFacts.thresholds', { outcomeFacts: { ...makeOutcomeFacts(), thresholds: {} } }, 'invalid-outcome-facts', 'outcomeFacts']);
  cases.push(['outcomeFacts.outerMeta', { outcomeFacts: { ...makeOutcomeFacts(), outerMeta: {} } }, 'invalid-outcome-facts', 'outcomeFacts']);
  cases.push(['outcomeFacts.windowPolicy', { outcomeFacts: { ...makeOutcomeFacts(), windowPolicy: {} } }, 'invalid-outcome-facts', 'outcomeFacts']);
  cases.push(['windowOutcome.thresholds', { windowOutcome: { ...makeOutcomeFacts(), thresholds: {} } }, 'invalid-outcome-facts', 'windowOutcome']);
  cases.push(['windowOutcome.outerMeta', { windowOutcome: { ...makeOutcomeFacts(), outerMeta: {} } }, 'invalid-outcome-facts', 'windowOutcome']);
  cases.push(['outcome-duplicate', { windowOutcome: makeOutcomeFacts(), outcomeFacts: makeOutcomeFacts() }, 'duplicate-outcome-source', 'windowOutcome']);

  for (const [label, extra, expectedCode, expectedPath] of cases) {
    let runnerCalls = 0;
    const options = {
      ...base,
      ...extra,
      runnerFn: async () => {
        runnerCalls += 1;
        throw new Error(`${label}: 预检失败不得调用 runner`);
      },
    };
    const res = await runM2FormalWindowLaunch(options);
    assertDeepFrozen(res);
    assert.equal(res.ok, false, `${label}: ok 必须 false`);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.exitCode, M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR, label);
    assert.equal(res.exitCode, 2, label);
    assert.equal(res.runner, null, label);
    assert.equal(res.dryRun, true, label);
    assert.equal(res.executed, false, label);
    assert.equal(res.windowValid, false, label);
    assert.equal(res.formalPass, false, label);
    assert.equal(runnerCalls, 0, `${label}: 预检失败不得调用 runner`);
    assert.ok(
      res.errors.some((e) => e.code === expectedCode && e.path === expectedPath),
      `${label}: 期望 ${expectedCode}@${expectedPath}，实际 ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
  }

  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'override matrix');
  assert.equal(fs.existsSync(teamDir), false);
  assert.deepEqual(fs.readdirSync(root), []);
  assertReportsUntouched('override matrix');
});

// ---------------------------------------------------------------------------
// 6. Empty / missing / corrupt input errors with teeth + missing drivers
// ---------------------------------------------------------------------------

test('m462: 空/缺文件与坏基线输入报错有牙（preflight exit 2 runner=null 零副作用）；缺驱动 execute 预检 fail-closed', async (t) => {
  const root = makeTempDir(t, 'm462-bad-inputs-');
  const teamDir = path.join(root, 'team');
  const validBaseline = writeFile(root, 'baseline-valid.json', JSON.stringify(makeBaselineDoc(FIXTURE_PROBE_BASELINE)));
  const emptyBaseline = writeFile(root, 'baseline-empty.json', '');
  const whitespaceBaseline = writeFile(root, 'baseline-whitespace.json', '\n   \n');
  const malformedBaseline = writeFile(root, 'baseline-malformed.json', '{not json');
  const noFieldBaseline = writeFile(root, 'baseline-nofield.json', JSON.stringify({ newBaseline: {} }));
  const zeroBaseline = writeFile(root, 'baseline-zero.json', JSON.stringify(makeBaselineDoc(0)));
  const negativeBaseline = writeFile(root, 'baseline-negative.json', JSON.stringify(makeBaselineDoc(-5)));
  const stringBaseline = writeFile(root, 'baseline-string.json', JSON.stringify(makeBaselineDoc('100')));
  const nullBaseline = writeFile(root, 'baseline-null.json', JSON.stringify({ newBaseline: { aggregate18Us: null } }));
  const arrayBaseline = writeFile(root, 'baseline-array.json', JSON.stringify({ newBaseline: [] }));
  const baselineDir = path.join(root, 'baseline-dir');
  fs.mkdirSync(baselineDir);
  const missingBaseline = path.join(root, 'baseline-missing.json');
  const rootEntriesBefore = fs.readdirSync(root).sort();
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();

  const badFileCases = [
    ['missing-file', missingBaseline],
    ['empty-file', emptyBaseline],
    ['whitespace-file', whitespaceBaseline],
    ['malformed-json', malformedBaseline],
    ['missing-newBaseline-field', noFieldBaseline],
    ['zero-baseline', zeroBaseline],
    ['negative-baseline', negativeBaseline],
    ['string-baseline', stringBaseline],
    ['null-baseline', nullBaseline],
    ['array-newBaseline', arrayBaseline],
    ['directory-as-baseline', baselineDir],
    ['blank-baseline-json-path', '   '],
    ['empty-baseline-json-path', ''],
    ['null-baseline-json-path', null],
    ['non-string-baseline-json-path', 42],
  ];
  for (const [label, baselineJsonPath] of badFileCases) {
    let runnerCalls = 0;
    const options = {
      teamDir,
      drivers: tracked.drivers,
      baselineJsonPath,
      generatedAt: FIXED_GENERATED_AT,
      runnerFn: async () => {
        runnerCalls += 1;
        throw new Error(`${label}: preflight 失败不得调用 runner`);
      },
    };
    const plan = await buildM2FormalWindowLaunchPlan(options);
    assert.equal(plan.ok, false, label);
    assert.ok(plan.errors.length > 0, label);
    assert.ok(
      plan.errors.every((e) => typeof e.code === 'string' && e.code.length > 0
        && typeof e.path === 'string' && e.path.length > 0
        && typeof e.message === 'string' && e.message.length > 0),
      `${label}: 结构化错误不得为空`,
    );
    assert.ok(
      plan.errors.some((e) => e.code === 'lock-callbacks-invalid' && e.path === 'callbacks.baselineJsonPath'),
      `${label}: ${JSON.stringify(plan.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
    assert.equal(plan.runnerOptions, null, label);
    assert.equal(plan.runnerFn, null, label);

    const res = await runM2FormalWindowLaunch(options);
    assertDeepFrozen(res);
    assert.equal(res.ok, false, label);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.exitCode, 2, label);
    assert.equal(res.runner, null, label);
    assert.equal(res.dryRun, true, label);
    assert.equal(res.executed, false, label);
    assert.equal(res.windowValid, false, label);
    assert.equal(res.formalPass, false, label);
    assert.equal(runnerCalls, 0, label);
    assert.ok(
      res.errors.some((e) => e.code === 'lock-callbacks-invalid' && e.path === 'callbacks.baselineJsonPath'),
      `${label}: ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
    assert.ok(res.notes.some((note) => note.includes('preflight 失败')), label);
    assert.equal(fs.existsSync(teamDir), false, `${label}: 不得创建 teamDir`);
    assert.deepEqual(fs.readdirSync(root).sort(), rootEntriesBefore, label);
  }

  const badReaderCases = [
    ['baselineReader-throws', { baselineReader: () => { throw new Error('reader boom'); } }, 'callbacks.baselineReader'],
    ['baselineReader-invalid-value', { baselineReader: () => ({ nope: true }) }, 'callbacks.baselineReader'],
    ['readFile-throws', { baselineJsonPath: validBaseline, readFile: () => { throw new Error('readFile boom'); } }, 'callbacks.baselineJsonPath'],
    ['readFile-empty-content', { baselineJsonPath: validBaseline, readFile: () => '' }, 'callbacks.baselineJsonPath'],
    ['readFile-malformed-content', { baselineJsonPath: validBaseline, readFile: () => '{oops' }, 'callbacks.baselineJsonPath'],
  ];
  for (const [label, extra, expectedPath] of badReaderCases) {
    let runnerCalls = 0;
    const options = {
      teamDir,
      drivers: tracked.drivers,
      generatedAt: FIXED_GENERATED_AT,
      ...extra,
      runnerFn: async () => {
        runnerCalls += 1;
        throw new Error(`${label}: preflight 失败不得调用 runner`);
      },
    };
    const res = await runM2FormalWindowLaunch(options);
    assertDeepFrozen(res);
    assert.equal(res.ok, false, label);
    assert.equal(res.stage, 'preflight', label);
    assert.equal(res.exitCode, 2, label);
    assert.equal(res.runner, null, label);
    assert.equal(runnerCalls, 0, label);
    assert.ok(
      res.errors.some((e) => e.code === 'lock-callbacks-invalid' && e.path === expectedPath),
      `${label}: ${JSON.stringify(res.errors.map((e) => `${e.code}@${e.path}`))}`,
    );
    assert.equal(fs.existsSync(teamDir), false, label);
    assert.deepEqual(fs.readdirSync(root).sort(), rootEntriesBefore, label);
  }

  // Non-plain launcher options fail closed without throwing.
  for (const badOptions of [null, 'text', 42, [], true]) {
    const plan = await buildM2FormalWindowLaunchPlan(badOptions);
    assert.equal(plan.ok, false);
    assert.ok(plan.errors.some((e) => e.code === 'invalid-options' && e.path === '$'));
    const res = await runM2FormalWindowLaunch(badOptions);
    assertDeepFrozen(res);
    assert.equal(res.ok, false);
    assert.equal(res.stage, 'preflight');
    assert.equal(res.exitCode, 2);
    assert.equal(res.runner, null);
    assert.ok(res.errors.some((e) => e.code === 'invalid-options' && e.path === '$'));
  }

  // Missing drivers: dry-run plan inspectable (ready=false), execute preflight
  // fails closed before drain/lock with exit 2 and zero side effects.
  let runnerCalls = 0;
  const noDriversBase = { teamDir, baselineJsonPath: validBaseline, generatedAt: FIXED_GENERATED_AT };
  const noDriversSpyPlan = await buildM2FormalWindowLaunchPlan({
    ...noDriversBase,
    runnerFn: async () => {
      runnerCalls += 1;
      return {};
    },
  });
  assert.equal(runnerCalls, 0);
  assert.equal(noDriversSpyPlan.ok, true, JSON.stringify(noDriversSpyPlan.errors));
  assert.equal(noDriversSpyPlan.summary.drivers.source, 'none');
  assert.equal(noDriversSpyPlan.summary.drivers.provided, false);
  assert.equal(noDriversSpyPlan.summary.lock.callbacksSource.probeBaseline, 'baseline-json');
  assert.equal(noDriversSpyPlan.summary.runnerPlan.ready, false);
  assert.deepEqual(noDriversSpyPlan.summary.runnerPlan.missingDrivers, [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual(
    noDriversSpyPlan.summary.runnerPlan.missing.map((m) => `${m.code}@${m.path}`),
    M2_WINDOW_DRIVER_NAMES.map((name) => `missing-driver@drivers.${name}`),
  );

  const dryNoDrivers = await runM2FormalWindowLaunch(noDriversBase);
  assertDeepFrozen(dryNoDrivers);
  assert.equal(dryNoDrivers.ok, true, JSON.stringify(dryNoDrivers.errors));
  assert.equal(dryNoDrivers.stage, 'dry-run');
  assert.equal(dryNoDrivers.exitCode, 0);
  assert.equal(dryNoDrivers.dryRun, true);
  assert.equal(dryNoDrivers.executed, false);
  assert.equal(dryNoDrivers.runner.plan.ready, false);
  assert.deepEqual(dryNoDrivers.runner.plan.drivers.missing, [...M2_WINDOW_DRIVER_NAMES]);
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    assert.equal(dryNoDrivers.runner.plan.drivers.provided[name], false, name);
  }
  assert.equal(fs.existsSync(teamDir), false);

  const execNoDrivers = await runM2FormalWindowLaunch({ ...noDriversBase, dryRun: false });
  assertDeepFrozen(execNoDrivers);
  assert.equal(execNoDrivers.ok, false);
  assert.equal(execNoDrivers.dryRun, false);
  assert.equal(execNoDrivers.executed, false);
  assert.equal(execNoDrivers.stage, 'preflight');
  assert.equal(execNoDrivers.exitCode, 2);
  assert.equal(execNoDrivers.windowValid, false);
  assert.equal(execNoDrivers.formalPass, false);
  assert.ok(execNoDrivers.runner && execNoDrivers.runner.stage === 'preflight');
  assert.equal(execNoDrivers.runner.ok, false);
  assert.equal(execNoDrivers.runner.exitCode, 2);
  assert.deepEqual(
    execNoDrivers.errors.map((e) => `${e.code}@${e.path}`).sort(),
    M2_WINDOW_DRIVER_NAMES.map((name) => `missing-driver@drivers.${name}`).sort(),
  );
  assert.equal(fs.existsSync(teamDir), false, 'execute preflight 失败不得创建 teamDir/chrome.lock');

  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'bad input suite');
  assert.deepEqual(fs.readdirSync(root).sort(), rootEntriesBefore);
  assertReportsUntouched('bad input suite');
});

// ---------------------------------------------------------------------------
// 7. M387 runner / M409 conformance contract + real CLI parity
// ---------------------------------------------------------------------------

test('m462: 与 M387 runner/M409 conformance 的 CLI/契约口径一致（直接 API 逐字段对拍 + 真实 CLI dry-run/--run preflight）', async (t) => {
  // 1. Cross-tool constants / metadata.
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION, 'audit-m2-formal-window-launch/1');
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_KIND, 'audit-m2-formal-window-launch');
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_TOOL, 'audit-m2-formal-window-launch');
  assert.deepEqual({ ...M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES }, { PASS: 0, EVALUATOR_REJECT: 1, USAGE_ERROR: 2 });
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.PASS, M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS);
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.EVALUATOR_REJECT, M2_FORMAL_WINDOW_RUN_EXIT_CODES.EVALUATOR_REJECT);
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_EXIT_CODES.USAGE_ERROR, M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR);
  assert.deepEqual({ ...M2_FORMAL_WINDOW_RUN_EXIT_CODES }, { FORMAL_PASS: 0, EVALUATOR_REJECT: 1, ERROR: 2 });
  assert.equal(M2_FORMAL_WINDOW_LAUNCH_DEFAULTS.dryRun, true);
  assert.deepEqual({ ...M2_FORMAL_WINDOW_LAUNCH_DEFAULTS }, { dryRun: true, owner: 'audit-m2-formal-launcher', task: 'M2' });
  assert.deepEqual({ ...M2_FORMAL_WINDOW_LAUNCH.defaults }, { ...M2_FORMAL_WINDOW_LAUNCH_DEFAULTS });
  assert.equal(M2_FORMAL_WINDOW_LAUNCH.schemaVersion, M2_FORMAL_WINDOW_LAUNCH_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(M2_FORMAL_WINDOW_RUN.planSchemaVersion, M2_FORMAL_WINDOW_RUN_PLAN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.planKind, M2_FORMAL_WINDOW_RUN_PLAN_KIND);
  assert.equal(M2_FORMAL_WINDOW_RUN.lockPlanSchemaVersion, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_WINDOW_RUN.lockPlanKind, M2_FORMAL_WINDOW_RUN_LOCK_PLAN_KIND);
  assert.deepEqual({ ...M2_FORMAL_WINDOW_RUN.exitCodes }, { ...M2_FORMAL_WINDOW_RUN_EXIT_CODES });
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.requiredOuterMetaFields], [...M2_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.driverNames], [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.orchestratorPhases], [...M2_WINDOW_PHASE_IDS]);
  assert.deepEqual([...M2_FORMAL_WINDOW_RUN.inWindowPhaseIds], [...M2_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.deepEqual(M2_FORMAL_WINDOW_RUN.lockProtocolSteps, M2_FORMAL_WINDOW_RUN_LOCK_PROTOCOL_STEPS);
  assert.equal(M2_FORMAL_SCHEMA_VERSION, 'audit-m2-formal-gate-report/1');
  assert.equal(M2_FORMAL_REPORT_KIND, 'audit-m2-formal-gate-report');
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.driverNames, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.planSchemaVersion, M2_WINDOW_PLAN_SCHEMA_VERSION);
  assert.deepEqual(M2_WINDOW_ORCHESTRATOR.inWindowPhaseIds, M2_WINDOW_IN_WINDOW_PHASE_IDS);

  // 2. Launcher dry-run result equals direct M387 buildPlan/runEndToEnd on the
  //    same real options (no unit-test duplication: only the assembled plan
  //    and mirrored runner result are compared).
  const root = makeTempDir(t, 'm462-m387-parity-');
  const teamDir = path.join(root, 'team');
  const tracked = makeTrackedDrivers(makeDriverDeps());
  const { callbacks, calls } = makeCountingCallbacks();
  const launcherRes = await runM2FormalWindowLaunch({
    teamDir,
    drivers: tracked.drivers,
    callbacks,
    generatedAt: FIXED_GENERATED_AT,
  });
  assertLauncherDryRunEnvelope(launcherRes, {
    teamDir,
    lockPath: path.join(teamDir, 'chrome.lock'),
    slotsDir: path.join(teamDir, 'slots'),
    callbacksSource: {
      probeChrome: 'injected',
      runProbes: 'injected',
      runHostLoad: 'injected',
      runOuterProbe: 'injected',
      probeBaseline: 'explicit',
    },
    probeBaselineSource: 'explicit',
    windowOutcome: { source: 'none', provided: false, kind: 'none', complete: null, missing: [] },
    driversSummary: { source: 'drivers' },
  });
  const directOptions = {
    dryRun: true,
    teamDir,
    drivers: tracked.drivers,
    probeChrome: callbacks.probeChrome,
    runProbes: callbacks.runProbes,
    runHostLoad: callbacks.runHostLoad,
    runOuterProbe: callbacks.runOuterProbe,
    probeBaseline: callbacks.probeBaseline,
    generatedAt: FIXED_GENERATED_AT,
  };
  const directPlan = buildM2FormalWindowRunPlan(directOptions);
  assert.deepEqual(launcherRes.runner.plan, directPlan, 'launcher 装配选项的 M387 plan 必须与直接 buildM2FormalWindowRunPlan 逐字段相等');
  const directRes = await runM2FormalWindowEndToEnd(directOptions);
  assert.deepEqual(launcherRes.runner, directRes, 'launcher default dry-run 的 runner 字段必须与直接 runM2FormalWindowEndToEnd 一致');
  assert.equal(directRes.dryRun, true);
  assert.equal(directRes.stage, 'dry-run');
  assert.equal(directRes.exitCode, 0);
  assert.equal(tracked.calls.length, 0);
  assertNoCalls(calls, 'm387 parity');
  assert.equal(fs.existsSync(teamDir), false);
  assert.deepEqual(fs.readdirSync(root), []);

  // 3. Real M387 CLI default dry-run: real exit 0, shared contract fields match.
  const cliRoot = makeTempDir(t, 'm462-cli-parity-');
  const cliTeam = path.join(cliRoot, 'team');
  const cliWindowId = 'm462-cli-real-spec';
  const cliDry = spawnNode(RUNNER_CLI, [
    '--team-dir', cliTeam,
    '--probe-baseline', String(callbacks.probeBaseline),
    '--window-id', cliWindowId,
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: cliRoot });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  assert.equal(cliDry.stderr, 'plan: dryRun=true mode=dry-run ready=false driversReady=false phases=10 lockSteps=15\n');
  const cliJson = JSON.parse(cliDry.stdout);
  assert.equal(cliJson.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(cliJson.kind, M2_FORMAL_WINDOW_RUN_KIND);
  assert.equal(cliJson.dryRun, true);
  assert.equal(cliJson.executed, false);
  assert.equal(cliJson.mode, 'dry-run');
  assert.equal(cliJson.stage, 'dry-run');
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.exitCode, M2_FORMAL_WINDOW_RUN_EXIT_CODES.FORMAL_PASS);
  assert.equal(cliJson.formalPass, false);
  assert.equal(cliJson.windowValid, false);
  assert.equal(cliJson.windowId, cliWindowId);
  assert.equal(cliJson.generatedAt, FIXED_GENERATED_AT);
  assert.deepEqual(cliJson.errors, []);
  assert.deepEqual(cliJson.warnings, []);

  const cliPlan = cliJson.plan;
  const launcherPlan = launcherRes.runner.plan;
  assert.equal(cliPlan.schemaVersion, launcherPlan.schemaVersion);
  assert.equal(cliPlan.kind, launcherPlan.kind);
  assert.equal(cliPlan.dryRun, true);
  assert.equal(cliPlan.mode, 'dry-run');
  assert.equal(cliPlan.windowId, cliWindowId);
  assert.equal(cliPlan.generatedAt, FIXED_GENERATED_AT);
  assert.equal(cliPlan.phaseTimeoutMs, launcherPlan.phaseTimeoutMs);
  assert.equal(cliPlan.ok, true);
  assert.equal(cliPlan.ready, false);
  assert.deepEqual(cliPlan.phases, launcherPlan.phases);
  assert.deepEqual(cliPlan.inWindowPhaseIds, launcherPlan.inWindowPhaseIds);
  assert.deepEqual(cliPlan.postWindowPhaseIds, launcherPlan.postWindowPhaseIds);
  assert.deepEqual(cliPlan.drivers.required, launcherPlan.drivers.required);
  assert.deepEqual(cliPlan.drivers.required, [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual(cliPlan.drivers.missing, [...M2_WINDOW_DRIVER_NAMES]);
  assert.equal(cliPlan.drivers.ready, false);
  assert.equal(cliPlan.readiness.ok, false);
  assert.equal(cliPlan.readiness.checks.lockTargetExplicit, true);
  assert.equal(cliPlan.readiness.checks.probeChromeInjected, false);
  assert.equal(cliPlan.readiness.checks.probeBaselinePositive, true);
  assert.ok(cliPlan.readiness.missing.some((m) => m.code === 'missing-injectable' && m.path === 'probeChrome'));
  assert.deepEqual(cliPlan.lockProtocol.requiredOuterMetaFields, launcherPlan.lockProtocol.requiredOuterMetaFields);
  assert.deepEqual({ ...cliPlan.lockProtocol.exitCodes }, { ...FORMAL_WINDOW_LOCK_EXIT_CODES });
  assert.deepEqual({ ...cliPlan.lockProtocol.defaults }, { ...FORMAL_WINDOW_LOCK_DEFAULTS });
  assert.deepEqual(cliPlan.lockProtocol.steps, launcherPlan.lockProtocol.steps);
  assert.deepEqual(cliPlan.lockProtocol.releasePolicy, launcherPlan.lockProtocol.releasePolicy);
  assert.equal(cliPlan.lockProtocol.probeBaseline, callbacks.probeBaseline);
  assert.deepEqual(cliPlan.lockProtocol.lockTarget, {
    explicit: true,
    teamDir: path.resolve(cliTeam),
    lockPath: path.join(path.resolve(cliTeam), 'chrome.lock'),
    slotsDir: path.join(path.resolve(cliTeam), 'slots'),
  });
  assert.deepEqual(cliPlan.lockedThresholds, launcherPlan.lockedThresholds);
  assert.deepEqual(cliPlan.games, launcherPlan.games);
  assert.deepEqual(cliPlan.guards, launcherPlan.guards);
  assert.equal(fs.existsSync(cliTeam), false, 'CLI dry-run 不得创建 teamDir');
  assert.deepEqual(fs.readdirSync(cliRoot), []);

  // 4. CLI dry-run without lock target: exit 0, plan not ready, no default .team.
  const cliNoLock = spawnNode(RUNNER_CLI, [
    '--probe-baseline', String(callbacks.probeBaseline),
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: cliRoot });
  assert.equal(cliNoLock.status, 0, cliNoLock.stderr);
  const cliNoLockJson = JSON.parse(cliNoLock.stdout);
  assert.equal(cliNoLockJson.plan.ok, true);
  assert.equal(cliNoLockJson.plan.ready, false);
  assert.ok(cliNoLockJson.plan.readiness.missing.some((m) => m.code === 'missing-lock-target' && m.path === 'teamDir'));
  assert.deepEqual(cliNoLockJson.plan.lockProtocol.lockTarget, {
    explicit: false, teamDir: null, lockPath: null, slotsDir: null,
  });
  assert.equal(cliNoLockJson.exitCode, 0);
  assert.deepEqual(fs.readdirSync(cliRoot), []);

  // 5. Real CLI --run preflight (empty driver module): exit 2, stdout empty,
  //    structured refusal; aligns with launcher execute preflight exit 2.
  const modPath = writeFile(cliRoot, 'deps-mod.mjs', 'export function createFormalWindowRunDeps() { return {}; }\n');
  const cliRunTeam = path.join(cliRoot, 'run-team');
  const cliRun = spawnNode(RUNNER_CLI, [
    '--run',
    '--team-dir', cliRunTeam,
    '--driver-module', modPath,
    '--probe-baseline', String(callbacks.probeBaseline),
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: cliRoot });
  assert.equal(cliRun.status, M2_FORMAL_WINDOW_RUN_EXIT_CODES.ERROR, cliRun.stderr);
  assert.equal(cliRun.status, 2);
  assert.equal(cliRun.stdout, '', 'preflight 拒绝不得写 stdout');
  assert.ok(cliRun.stderr.includes('stage=preflight'), cliRun.stderr.slice(0, 300));
  const refusalStart = cliRun.stderr.indexOf('{');
  assert.notEqual(refusalStart, -1, 'CLI refusal 必须带结构化 JSON');
  const refusal = JSON.parse(cliRun.stderr.slice(refusalStart));
  assert.equal(refusal.ok, false);
  assert.equal(refusal.schemaVersion, M2_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(refusal.dryRun, false);
  assert.equal(refusal.executed, false);
  assert.equal(refusal.stage, 'preflight');
  assert.equal(refusal.exitCode, 2);
  const refusalCodes = refusal.errors.map((e) => `${e.code}@${e.path}`);
  assert.equal(refusalCodes.includes('missing-injectable@probeChrome'), true, JSON.stringify(refusalCodes));
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    assert.equal(refusalCodes.includes(`missing-driver@drivers.${name}`), true, `CLI refusal 缺 missing-driver@drivers.${name}`);
  }
  assert.equal(fs.existsSync(cliRunTeam), false, 'CLI --run preflight 不得创建 teamDir');
  assert.deepEqual(fs.readdirSync(cliRoot).sort(), ['deps-mod.mjs']);

  const launcherExec = await runM2FormalWindowLaunch({
    dryRun: false,
    teamDir: cliRunTeam,
    callbacks,
    generatedAt: FIXED_GENERATED_AT,
  });
  assertDeepFrozen(launcherExec);
  assert.equal(launcherExec.ok, false);
  assert.equal(launcherExec.stage, 'preflight');
  assert.equal(launcherExec.exitCode, refusal.exitCode);
  assert.equal(launcherExec.dryRun, false);
  assert.equal(launcherExec.executed, false);
  assert.ok(launcherExec.runner && launcherExec.runner.stage === 'preflight');
  assert.equal(launcherExec.runner.exitCode, refusal.exitCode);
  const launcherCodes = launcherExec.errors.map((e) => `${e.code}@${e.path}`);
  for (const name of M2_WINDOW_DRIVER_NAMES) {
    assert.equal(launcherCodes.includes(`missing-driver@drivers.${name}`), true, `launcher 缺 missing-driver@drivers.${name}`);
  }
  assert.equal(fs.existsSync(cliRunTeam), false, 'launcher execute preflight 不得创建 teamDir');
  assertNoCalls(calls, 'launcher execute preflight');
  assert.equal(tracked.calls.length, 0);
  assertReportsUntouched('m387 cli parity');
});

// ---------------------------------------------------------------------------
// 8. Test file source discipline (pure Node / LF / no inlined hard gates)
// ---------------------------------------------------------------------------

test('m462: 测试文件纯 Node/单文件 LF/不内联硬门阈值，全程不写 reports/.team', () => {
  const source = fs.readFileSync(TEST_FILE, 'utf8');
  assert.equal(source.includes('\r'), false, 'm462 测试文件必须为纯 LF');
  assert.equal(source.endsWith('\n'), true, 'm462 测试文件以 LF 结尾');
  assert.equal(/\bfrom\s+['"][^'"]*(playwright|puppeteer|chrome-remote|webdriver)/i.test(source), false, '不得导入浏览器自动化');
  assert.equal(/\bfrom\s+['"](?!node:|\.)/.test(source), false, '只允许 node: 内置模块与相对路径导入');
  assert.equal(source.includes('D:\\Projects2027') || source.includes('C:\\Users'), false, '不得硬编码本机绝对路径');
  assert.equal(/\b(?:frameMs|wallToSettled)\s*:\s*\{\s*target:\s*\d+/.test(source), false, '不得内联硬门阈值对象');
  assert.equal(/\btarget:\s*(?:20|40)\b/.test(source), false, '不得内联 M2 帧时 target 阈值');
  assert.equal(/\bupper:\s*(?:25|50)\b/.test(source), false, '不得内联 M2 帧时 upper 阈值');
  assert.equal(/\bmaxLoadPct:\s*60\b/.test(source), false, '不得内联负载硬门');
  assert.equal(/\bprobeRatioMin:\s*0\.75\b/.test(source), false, '不得内联探针比值硬门');
  assert.equal(source.includes('M2_THRESHOLDS'), true, '锁定的硬门口径必须引用 M2_THRESHOLDS 导出常量');
  assert.equal(source.includes('FORMAL_WINDOW_LOCK_DEFAULTS'), true, 'M378 默认口径必须引用导出常量');
  assert.equal(/\bwriteFileSync\([^)]*reports/i.test(source), false, '不得写 reports/');
  assert.equal(/\b(?:unlinkSync|rmSync)\(/.test(source), false, '测试文件本身不得删文件（临时目录由 t.after 清理）');
  assert.deepEqual(readRepoLockState(), REPO_LOCK_STATE_AT_LOAD);
  assertReportsUntouched('source discipline');
});
