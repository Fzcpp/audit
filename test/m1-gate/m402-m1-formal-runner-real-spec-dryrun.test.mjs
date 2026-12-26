// M402 tests: M1 formal runner real-spec dry-run integration (pure Node, temp
// directories only, no browser, no lock acquisition, no reports/ writes).
//
// Every case drives the REAL committed repository specs:
//   - M1 target preset (prototypes/mountir/presets.mjs: 390x844, 1 deckShell +
//     22 cardTile + 1 battleHud + 5 handCard),
//   - M1 official-golden spec (tools/m1/official-golden-capture.mjs),
//   - M2 formal trajectory spec (tools/m2/formal-trajectories.mjs),
//   - M1 arm binding (tools/m1/formal-window-drivers.mjs, M373),
//   - M1 12-phase orchestrator + locked thresholds + 27-field outerMeta schema,
//   - M378 lock-protocol defaults/exit codes,
//   - typora-baseline.json lock manifest.
// The runner CLI is invoked in its default dry-run mode (never --run): no
// driver is invoked, no lock/slot is touched, no reports/ file is written, and
// only explicit --out targets inside os.tmpdir() may be created. The M391
// check-outermeta CLI consumes the dry-run plan (which carries no outerMeta)
// and must fail closed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  M1_FORMAL_WINDOW_RUN,
  M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION,
  M1_FORMAL_WINDOW_RUN_KIND,
  M1_FORMAL_WINDOW_RUN_TOOL,
  M1_FORMAL_WINDOW_RUN_DEFAULTS,
  M1_FORMAL_WINDOW_RUN_EXIT_CODES,
  M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS,
  M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS,
  M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS,
  M1_FORMAL_WINDOW_RUN_LOCK_STEPS,
  buildM1FormalWindowRunPlan,
  runM1FormalWindowRunner,
  runCli as runRunnerCli,
} from '../../tools/m1/formal-window-run.mjs';
import {
  FORMAL_WINDOW_LOCK_DEFAULTS,
  FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
  FORMAL_WINDOW_LOCK_DRIVER_TOOL,
  FORMAL_WINDOW_LOCK_EXIT_CODES,
  FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS,
} from '../../tools/harness/formal-window-lock-driver.mjs';
import {
  M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
  M1_WINDOW_DEFAULT_WINDOW_ID,
  M1_WINDOW_DRIVER_NAMES,
  M1_WINDOW_DRIVER_PHASE_MAP,
  M1_WINDOW_IN_WINDOW_PHASE_IDS,
  M1_WINDOW_ORCHESTRATOR_KIND,
  M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
  M1_WINDOW_PHASE_IDS,
  M1_WINDOW_PHASES,
  M1_WINDOW_PLAN_KIND,
  M1_WINDOW_PLAN_SCHEMA_VERSION,
} from '../../tools/m1/formal-window-orchestrator.mjs';
import {
  M1_FORMAL_GATE_FIELDS,
  M1_FORMAL_GOLDEN_KIND,
  M1_FORMAL_MILESTONE,
  M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M1_FORMAL_SCHEMA_VERSION,
} from '../../tools/m1/formal-gate-schema.mjs';
import {
  M1_FORMAL_WINDOW_DRIVERS,
  M1_FORMAL_WINDOW_DRIVERS_KIND,
  M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION,
  createM1FormalWindowDrivers,
} from '../../tools/m1/formal-window-drivers.mjs';
import { M1_GATE_IDS, M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import {
  DECK_CARD_COUNT,
  PROTOTYPE_VIEWPORT,
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import {
  OFFICIAL_GOLDEN_DEFAULT_SEED,
  OFFICIAL_GOLDEN_DPRS,
  OFFICIAL_GOLDEN_KIND,
  OFFICIAL_GOLDEN_VIEWPORT,
} from '../../tools/m1/official-golden-capture.mjs';
import {
  FORMAL_TRAJECTORIES,
  M2_FORMAL_JS_SCROLL_TOLERANCE_PX,
  M2_FORMAL_MIN_TOUCH_TRAVEL_PX,
  M2_FORMAL_SEED,
  M2_FORMAL_TRAJECTORY_IDS,
  M2_FORMAL_TRAVEL_RATIO_RANGE,
  assertFormalTrajectorySuite,
} from '../../tools/m2/formal-trajectories.mjs';
import {
  CHECK_OUTERMETA_EXIT_CODES,
  checkOuterMeta,
  runCli as runOuterMetaCli,
} from '../../tools/harness/check-outermeta.mjs';
import { makeValidOuterMeta } from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const REPO_ROOT = path.resolve(AUDIT_DIR, '..');
const RUNNER_PATH = path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-run.mjs');
const PREFLIGHT_CLI_PATH = path.join(AUDIT_DIR, 'tools', 'harness', 'check-outermeta.mjs');
const FACTORY_URL = pathToFileURL(path.join(AUDIT_DIR, 'tools', 'm1', 'formal-window-drivers.mjs')).href;
const AUDIT_REPORTS_DIR = path.join(AUDIT_DIR, 'reports');
const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';

const RUNNER_DRIVER_NAMES_LITERAL = Object.freeze([
  'prepareWindow',
  'runColdMountArm',
  'runHudL1Arm',
  'runBoxArm',
  'runVsChromeArm',
  'runIrVsOldArm',
  'runGlDrawArm',
  'runScrollArm',
  'readOuterMeta',
]);
const RUNNER_CALLER_DRIVERS_LITERAL = Object.freeze(RUNNER_DRIVER_NAMES_LITERAL.slice(0, 8));
const RUNNER_IN_WINDOW_DRIVERS_LITERAL = Object.freeze(RUNNER_DRIVER_NAMES_LITERAL.slice(1, 8));
const M1_PHASE_IDS_LITERAL = Object.freeze([
  'pre-lock-prep',
  'cold-mount',
  'hud-l1',
  'box',
  'vs-chrome',
  'ir-vs-old',
  'gl-draw',
  'scroll',
  'outer-meta',
  'bundle-assembly',
  'producer',
  'evaluator',
]);
const M1_IN_WINDOW_PHASE_IDS_LITERAL = Object.freeze([
  'cold-mount',
  'hud-l1',
  'box',
  'vs-chrome',
  'ir-vs-old',
  'gl-draw',
  'scroll',
]);
const LOCK_STEPS_LITERAL = Object.freeze([
  'preLock-probe',
  'drain',
  'atomic-lock(wx)',
  'post-lock-recheck',
  'preWindow-probe',
  'runInWindow(m1-window-arms)',
  'postWindow-probe',
  'host-load-aggregate',
  'postChromeCount-wait',
  'release-lock-by-ownership-rename',
  'outerMeta-finalize(27-fields+dual-recompute)',
]);
const M1_OUTER_META_FIELDS_LITERAL = Object.freeze([
  'drainTimedOut',
  'slotsBeforeLock',
  'preSlotsBeforeLock',
  'postSlotsBeforeRelease',
  'preChromeCount',
  'postChromeCount',
  'foreignChromeMax',
  'foreignAccountingConsistent',
  'lockCreatedByWrapper',
  'lockHeldThroughout',
  'lockMissingDuringRunCount',
  'outerLockMissingCount',
  'lockReleased',
  'lockExistsAfterRelease',
  'scriptExitCode',
  'pageErrorsTotal',
  'contextsOpenAtEnd',
  'openContextsAfterClose',
  'contextLeakMax',
  'contextTrackingValid',
  'probesPass',
  'preLockProbeRequired',
  'allLoadsOk',
  'maxLoadPctObserved',
  'functionalPass',
  'sampleCounts',
  'probes',
]);
const LOCK_DEFAULTS_LITERAL = Object.freeze({
  drainPollMs: 15000,
  drainMaxMs: 1500000,
  drainConsecutiveClean: 2,
  drainMinCleanIntervalMs: 5000,
  preLockProbeMaxDeviation: 0.2,
  windowProbeMaxDeviation: 0.25,
  prePostDriftThreshold: 0.25,
  loadMaxPct: 60,
  healthPollMs: 350,
  postChromeWaitMs: 15000,
  postChromePollMs: 250,
  inWindowTimeoutMs: 0,
});
const LOCK_EXIT_CODES_LITERAL = Object.freeze({
  SUCCESS: 0,
  IN_WINDOW_ERROR: 1,
  OUTER_PROBE_FAILED: 94,
  PRE_LOCK_PROBE_FAILED: 95,
  DRIVER_ERROR: 96,
  POST_LOCK_NOT_CLEAN: 97,
  LOCK_CREATE_FAILED: 98,
  DRAIN_TIMEOUT: 99,
  INTERRUPTED: 130,
  IN_WINDOW_TIMEOUT: 124,
  WINDOW_PROBE_FAILED: 93,
});
const LOCKED_THRESHOLDS_LITERAL = Object.freeze({
  coldMountFrameMs: 20,
  hudL1: { kernelStep: 0, measureText: 0, slotJsMs: 0.05 },
  box: 0.5,
  vsChrome: { paint: 0.005, blob: 16, inkMass: 0.15, ink: 0.5 },
  irVsOld: { deltaGt4: 0, maxDelta: 2 },
  glDraw: {
    battleNoBackdrop: 40,
    battleTwoBackdrops: 120,
    scrollPrebakedBackdrop: 45,
    scrollLiveBackdrop: 100,
  },
  scrollDrawMsMean: { liveBackdrop: 2.2, prebakedBackdrop: 1 },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function expectedLockedThresholds() {
  return {
    coldMountFrameMs: M1_THRESHOLDS.coldMountFrameMs,
    hudL1: {
      kernelStep: M1_THRESHOLDS.hudL1.kernelStep,
      measureText: M1_THRESHOLDS.hudL1.measureText,
      slotJsMs: M1_THRESHOLDS.hudL1.slotJsMs,
    },
    box: M1_THRESHOLDS.box,
    vsChrome: {
      paint: M1_THRESHOLDS.vsChrome.paint,
      blob: M1_THRESHOLDS.vsChrome.blob,
      inkMass: M1_THRESHOLDS.vsChrome.inkMass,
      ink: M1_THRESHOLDS.vsChrome.ink,
    },
    irVsOld: {
      deltaGt4: M1_THRESHOLDS.irVsOld.deltaGt4,
      maxDelta: M1_THRESHOLDS.irVsOld.maxDelta,
    },
    glDraw: {
      battleNoBackdrop: M1_THRESHOLDS.glDraw.battleNoBackdrop,
      battleTwoBackdrops: M1_THRESHOLDS.glDraw.battleTwoBackdrops,
      scrollPrebakedBackdrop: M1_THRESHOLDS.glDraw.scrollPrebakedBackdrop,
      scrollLiveBackdrop: M1_THRESHOLDS.glDraw.scrollLiveBackdrop,
    },
    scrollDrawMsMean: {
      liveBackdrop: M1_THRESHOLDS.scrollDrawMsMean.liveBackdrop,
      prebakedBackdrop: M1_THRESHOLDS.scrollDrawMsMean.prebakedBackdrop,
    },
  };
}

function makeTempRoot(t, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return root;
}

function captureIo() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (chunk) => { out.push(String(chunk)); return true; } },
    stderr: { write: (chunk) => { err.push(String(chunk)); return true; } },
    out: () => out.join(''),
    err: () => err.join(''),
  };
}

function parseStdoutJson(stdout, label) {
  assert.ok(stdout.trim().length > 0, `${label}: stdout 必须非空`);
  return JSON.parse(stdout);
}

async function runRunnerCliInProcess(argv, { cwd, auditDir = AUDIT_DIR, lock } = {}) {
  const io = captureIo();
  const code = await runRunnerCli(argv, {
    cwd,
    auditDir,
    stdout: io.stdout,
    stderr: io.stderr,
    ...(lock === undefined ? {} : { lock }),
  });
  return { code, stdout: io.out(), stderr: io.err() };
}

function runOuterMetaCliInProcess(argv, { cwd, readStdin } = {}) {
  const io = captureIo();
  const code = runOuterMetaCli(argv, {
    cwd,
    stdout: io.stdout,
    stderr: io.stderr,
    ...(readStdin === undefined ? {} : { readStdin }),
  });
  return { code, stdout: io.out(), stderr: io.err() };
}

function spawnNode(scriptPath, argv, { cwd, input } = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...argv], {
    cwd,
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return { status: res.status, signal: res.signal, stdout: res.stdout, stderr: res.stderr };
}

function writeTempFile(dir, name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function writeRealDepsModule(dir, name = 'drivers-deps.mjs') {
  return writeTempFile(
    dir,
    name,
    `import { createM1FormalWindowDrivers } from ${JSON.stringify(FACTORY_URL)};\nexport const driverDeps = {};\n`,
  );
}

function writeRealDriversModule(dir, name = 'drivers-full.mjs') {
  return writeTempFile(
    dir,
    name,
    `import { createM1FormalWindowDrivers } from ${JSON.stringify(FACTORY_URL)};\nexport const drivers = createM1FormalWindowDrivers({});\n`,
  );
}

function snapshotTree(rootDir) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      out.push({ rel, kind: 'unreadable', code: error && error.code ? error.code : 'ERR' });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push({ rel: childRel, kind: 'dir' });
        walk(abs, childRel);
      } else {
        const st = fs.statSync(abs);
        out.push({ rel: childRel, kind: 'file', size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  walk(rootDir, '');
  return out;
}

function repoLockState() {
  const teamDir = path.join(REPO_ROOT, '.team');
  return {
    teamDirExists: fs.existsSync(teamDir),
    chromeLockExists: fs.existsSync(path.join(teamDir, 'chrome.lock')),
  };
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

// Assert the dry-run plan output against the real committed M1/M378/M373 specs.
function assertRealSpecPlan(plan, opts) {
  const {
    driverSource,
    windowId = M1_WINDOW_DEFAULT_WINDOW_ID,
    generatedAt = FIXED_GENERATED_AT,
    teamDir,
    lockPath,
    slotsDir,
    callerProvided,
    callerReadOuterMetaProvided,
    expectedMissingLockIds,
    probeBaselineProvided = true,
    probeChromeProvided = false,
  } = opts;

  // ---- shape + real spec pins
  assert.equal(plan.ok, true);
  assert.equal(plan.schemaVersion, M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(plan.schemaVersion, 'audit-m1-formal-window-run/1');
  assert.equal(plan.kind, M1_FORMAL_WINDOW_RUN_KIND);
  assert.equal(plan.tool, M1_FORMAL_WINDOW_RUN_TOOL);
  assert.equal(plan.dryRun, true);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.windowId, windowId);
  assert.equal(plan.generatedAt, generatedAt);
  assert.equal(plan.phaseTimeoutMs, M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(plan.phaseTimeoutMs, 300000);
  assert.deepEqual(plan.windowOutcome, { provided: false, kind: 'none' });

  // ---- arm bindings (M373 real driver names + runner-bound readOuterMeta)
  assert.deepEqual(RUNNER_DRIVER_NAMES_LITERAL, [...M1_WINDOW_DRIVER_NAMES]);
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVERS.driverNames], RUNNER_DRIVER_NAMES_LITERAL);
  assert.equal(plan.drivers.source, driverSource);
  assert.deepEqual(plan.drivers.required, RUNNER_DRIVER_NAMES_LITERAL);
  assert.deepEqual(plan.drivers.callerRequired, RUNNER_CALLER_DRIVERS_LITERAL);
  assert.deepEqual(plan.drivers.callerRequired, [...M1_FORMAL_WINDOW_RUN_CALLER_DRIVERS]);
  assert.deepEqual(plan.drivers.boundByRunner, ['readOuterMeta']);
  assert.deepEqual(plan.drivers.boundByRunner, [...M1_FORMAL_WINDOW_RUN_BOUND_DRIVERS]);
  assert.deepEqual(Object.keys(plan.drivers.callerProvided).sort(), [...RUNNER_DRIVER_NAMES_LITERAL].sort());
  for (const name of RUNNER_DRIVER_NAMES_LITERAL) {
    assert.equal(plan.drivers.callerProvided[name], callerProvided[name], `callerProvided.${name}`);
  }
  assert.equal(plan.drivers.callerReadOuterMetaProvided, callerReadOuterMetaProvided);
  assert.deepEqual(plan.drivers.missing, []);
  assert.equal(plan.drivers.ready, true);

  // ---- M378 lock protocol plan (explicit paths only, no defaults from .team)
  assert.equal(plan.lockProtocol.tool, FORMAL_WINDOW_LOCK_DRIVER_TOOL);
  assert.equal(plan.lockProtocol.tool, 'audit-formal-window-lock-driver');
  assert.equal(plan.lockProtocol.schemaVersion, FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION);
  assert.equal(plan.lockProtocol.schemaVersion, 1);
  assert.equal(plan.lockProtocol.explicitPathsRequired, true);
  assert.deepEqual(plan.lockProtocol.paths, {
    explicit: true,
    teamDir: path.resolve(teamDir),
    lockPath: path.resolve(lockPath),
    slotsDir: path.resolve(slotsDir),
  });
  assert.equal(plan.lockProtocol.probeBaselineProvided, probeBaselineProvided);
  assert.equal(plan.lockProtocol.probeChromeProvided, probeChromeProvided);
  assert.equal(plan.lockProtocol.lockedOuterMetaFieldCount, 27);
  assert.equal(plan.lockProtocol.lockedOuterMetaFieldCount, M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length);
  assert.deepEqual(plan.lockProtocol.defaults, LOCK_DEFAULTS_LITERAL);
  assert.deepEqual(plan.lockProtocol.defaults, FORMAL_WINDOW_LOCK_DEFAULTS);
  assert.deepEqual(plan.lockProtocol.exitCodes, LOCK_EXIT_CODES_LITERAL);
  assert.deepEqual(plan.lockProtocol.exitCodes, FORMAL_WINDOW_LOCK_EXIT_CODES);
  assert.equal(plan.lockProtocol.lockDriverInjected, false);

  // ---- M369 orchestrator envelope + window inventory
  assert.equal(plan.orchestrator.schemaVersion, M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION);
  assert.equal(plan.orchestrator.schemaVersion, 'audit-m1-window-orchestrator/1');
  assert.equal(plan.orchestrator.kind, M1_WINDOW_ORCHESTRATOR_KIND);
  assert.deepEqual(plan.orchestrator.phases, M1_PHASE_IDS_LITERAL);
  assert.deepEqual(plan.orchestrator.phases, [...M1_WINDOW_PHASE_IDS]);
  assert.deepEqual(plan.orchestrator.inWindowPhaseIds, M1_IN_WINDOW_PHASE_IDS_LITERAL);
  assert.deepEqual(plan.orchestrator.inWindowPhaseIds, [...M1_WINDOW_IN_WINDOW_PHASE_IDS]);
  assert.equal(plan.orchestrator.lockedOuterMetaFieldCount, 27);

  const inner = plan.orchestrator.plan;
  assert.equal(inner.ok, true);
  assert.equal(inner.schemaVersion, M1_WINDOW_PLAN_SCHEMA_VERSION);
  assert.equal(inner.schemaVersion, 'audit-m1-window-plan/1');
  assert.equal(inner.kind, M1_WINDOW_PLAN_KIND);
  assert.equal(inner.dryRun, true);
  assert.equal(inner.mode, 'dry-run');
  assert.equal(inner.windowId, windowId);
  assert.equal(inner.generatedAt, generatedAt);
  assert.equal(inner.phaseTimeoutMs, M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(inner.phases.length, M1_PHASE_IDS_LITERAL.length);
  assert.equal(inner.phases.length, M1_WINDOW_PHASES.length);
  for (let i = 0; i < M1_WINDOW_PHASES.length; i += 1) {
    const expected = M1_WINDOW_PHASES[i];
    const got = inner.phases[i];
    assert.equal(got.id, expected.id, `phases[${i}].id`);
    assert.equal(got.order, expected.order, `phases[${i}].order`);
    assert.equal(got.group, expected.group, `phases[${i}].group`);
    assert.equal(got.inWindow, expected.inWindow, `phases[${i}].inWindow`);
    assert.equal(got.driver, expected.driver, `phases[${i}].driver`);
    assert.deepEqual(got.dependsOn, [...expected.dependsOn], `phases[${i}].dependsOn`);
    assert.equal(got.output, expected.output, `phases[${i}].output`);
    assert.equal(got.description, expected.description, `phases[${i}].description`);
    assert.equal(got.status, 'pending');
    assert.equal(got.failure, null);
  }
  assert.deepEqual(inner.phases.map((phase) => phase.id), M1_PHASE_IDS_LITERAL);
  assert.deepEqual(
    inner.phases.filter((phase) => phase.inWindow === true).map((phase) => phase.id),
    M1_IN_WINDOW_PHASE_IDS_LITERAL,
  );
  assert.deepEqual(inner.inWindowPhaseIds, M1_IN_WINDOW_PHASE_IDS_LITERAL);
  assert.deepEqual(inner.drivers.required, RUNNER_DRIVER_NAMES_LITERAL);
  for (const name of RUNNER_DRIVER_NAMES_LITERAL) {
    assert.equal(inner.drivers.provided[name], true, `inner.drivers.provided.${name}`);
  }
  assert.deepEqual(inner.drivers.missing, []);
  assert.equal(inner.drivers.ready, true);
  assert.equal(inner.ready, true);
  assert.deepEqual(inner.lockedThresholds, LOCKED_THRESHOLDS_LITERAL);
  assert.deepEqual(inner.lockedThresholds, expectedLockedThresholds());
  assert.equal(inner.goldenKind, M1_FORMAL_GOLDEN_KIND);
  assert.equal(inner.goldenKind, 'official-golden');
  assert.deepEqual(inner.requiredOuterMetaFields, M1_OUTER_META_FIELDS_LITERAL);
  assert.deepEqual(inner.requiredOuterMetaFields, [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual(inner.guards, {
    browserLaunchedByOrchestrator: false,
    reportsWrite: false,
    hardGateOverridesAccepted: false,
    strictPhaseOrder: true,
  });
  assert.deepEqual(inner.errors, []);
  assert.deepEqual(inner.warnings, []);
  assert.ok(Array.isArray(inner.notes) && inner.notes.some((note) => note.includes('dry-run')));

  // ---- arm → phase binding equals the real M373 driverPhaseMap and M369 map
  const driverPhaseMap = {};
  for (const phase of inner.phases) {
    if (typeof phase.driver === 'string') driverPhaseMap[phase.driver] = phase.id;
  }
  assert.deepEqual(driverPhaseMap, M1_WINDOW_DRIVER_PHASE_MAP);
  assert.deepEqual(driverPhaseMap, M1_FORMAL_WINDOW_DRIVERS.driverPhaseMap);
  assert.deepEqual(
    M1_FORMAL_WINDOW_DRIVERS.driverPhaseMap,
    {
      prepareWindow: 'pre-lock-prep',
      runColdMountArm: 'cold-mount',
      runHudL1Arm: 'hud-l1',
      runBoxArm: 'box',
      runVsChromeArm: 'vs-chrome',
      runIrVsOldArm: 'ir-vs-old',
      runGlDrawArm: 'gl-draw',
      runScrollArm: 'scroll',
      readOuterMeta: 'outer-meta',
    },
  );
  assert.deepEqual([...M1_FORMAL_WINDOW_RUN_IN_WINDOW_DRIVERS], RUNNER_IN_WINDOW_DRIVERS_LITERAL);
  assert.deepEqual(
    RUNNER_IN_WINDOW_DRIVERS_LITERAL.map((name) => driverPhaseMap[name]),
    M1_IN_WINDOW_PHASE_IDS_LITERAL,
  );
  assert.equal(plan.orchestrator.inWindowPhaseIds.length, 7);

  // ---- window checklist / flow inventory (M378 lock steps + M369 phases)
  assert.equal(plan.flow.length, 3);
  assert.deepEqual(plan.flow.map((stage) => stage.stage), ['pre-lock-prep', 'lock-protocol', 'm1-orchestrator']);
  assert.equal(plan.flow[0].owner, 'm1-orchestrator-driver');
  assert.equal(plan.flow[0].driver, 'prepareWindow');
  assert.equal(plan.flow[0].inWindow, false);
  assert.equal(plan.flow[0].outsideLock, true);
  assert.equal(plan.flow[0].description.includes('锁外预锁准备'), true);
  assert.equal(plan.flow[1].owner, 'm378-lock-driver');
  assert.equal(plan.flow[1].inWindow, true);
  assert.deepEqual(plan.flow[1].steps, LOCK_STEPS_LITERAL);
  assert.deepEqual(plan.flow[1].steps, [...M1_FORMAL_WINDOW_RUN_LOCK_STEPS]);
  assert.equal(plan.flow[1].steps.includes('runInWindow(m1-window-arms)'), true);
  assert.equal(plan.flow[1].steps.indexOf('atomic-lock(wx)') < plan.flow[1].steps.indexOf('runInWindow(m1-window-arms)'), true);
  assert.equal(plan.flow[1].steps.indexOf('runInWindow(m1-window-arms)') < plan.flow[1].steps.indexOf('release-lock-by-ownership-rename'), true);
  assert.equal(plan.flow[2].owner, 'm369-orchestrator');
  assert.deepEqual(plan.flow[2].phases, M1_PHASE_IDS_LITERAL);

  // ---- locked guards / exit codes / outerMeta field list (no plan outerMeta)
  assert.deepEqual(plan.exitCodes, { PASS: 0, FAIL: 1, USAGE_ERROR: 2 });
  assert.deepEqual(plan.exitCodes, M1_FORMAL_WINDOW_RUN_EXIT_CODES);
  assert.deepEqual(plan.lockedOuterMetaFields, M1_OUTER_META_FIELDS_LITERAL);
  assert.deepEqual(plan.lockedOuterMetaFields, [...M1_FORMAL_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual(plan.lockedOuterMetaFields, [...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS]);
  assert.deepEqual(plan.guards, {
    browserLaunchedByRunner: false,
    reportsWrite: false,
    reportsWriteDefaultRefused: true,
    actualTeamPathDefault: false,
    hardGateOverridesAccepted: false,
    signalPropagatedToWindowTask: true,
    lockReleasedOnFailureOrTimeout: true,
    outerMetaVerifiedByM369: true,
    readOuterMetaBoundByLockOuterMeta: true,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(plan, 'outerMeta'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(inner, 'outerMeta'), false);

  // ---- missing checklist (CLI cannot inject probeChrome; real drivers cover the rest)
  assert.deepEqual(plan.missing.drivers, []);
  assert.deepEqual(plan.missing.lock.map((item) => item.id), expectedMissingLockIds);
  assert.equal(plan.ready, plan.missing.lock.length === 0 && plan.missing.drivers.length === 0);
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, []);
  assert.ok(Array.isArray(plan.notes) && plan.notes.length === 1);
  assert.ok(plan.notes[0].includes('dry-run 计划'));
}

function assertDryRunResultEnvelope(res, { windowId = M1_WINDOW_DEFAULT_WINDOW_ID, generatedAt = FIXED_GENERATED_AT } = {}) {
  assert.deepEqual(Object.keys(res), [
    'schemaVersion', 'kind', 'tool', 'dryRun', 'executed', 'stage', 'ok', 'windowValid',
    'formalPass', 'overallPass', 'exitCode', 'windowId', 'generatedAt', 'plan', 'preLockPrep',
    'lockProtocol', 'outerMeta', 'outerMetaVerification', 'orchestrator', 'bundle', 'report',
    'verdict', 'verdictCrossCheck', 'errors', 'warnings', 'notes',
  ]);
  assert.equal(res.schemaVersion, M1_FORMAL_WINDOW_RUN_SCHEMA_VERSION);
  assert.equal(res.kind, M1_FORMAL_WINDOW_RUN_KIND);
  assert.equal(res.tool, M1_FORMAL_WINDOW_RUN_TOOL);
  assert.equal(res.dryRun, true);
  assert.equal(res.executed, false);
  assert.equal(res.stage, 'dry-run');
  assert.equal(res.ok, true);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalPass, false);
  assert.equal(res.overallPass, false);
  assert.equal(res.exitCode, 0);
  assert.equal(res.windowId, windowId);
  assert.equal(res.generatedAt, generatedAt);
  assert.equal(res.preLockPrep, false);
  for (const key of ['lockProtocol', 'outerMeta', 'outerMetaVerification', 'orchestrator', 'bundle', 'report', 'verdict', 'verdictCrossCheck']) {
    assert.equal(res[key], null, `${key} 必须为 null`);
  }
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.ok(Array.isArray(res.notes) && res.notes.length === 1);
  assert.ok(res.notes[0].includes('dry-run'));
  assert.equal(Object.prototype.hasOwnProperty.call(res.plan, 'outerMeta'), false);
}

// ---------------------------------------------------------------------------
// 1. Real repo spec baseline (M1 target preset + golden + trajectories + pins)
// ---------------------------------------------------------------------------

test('m402: 真实仓库 M1 靶子/轨迹/硬门规格基线内部一致（presets、official-golden、formal trajectories、typora-baseline）', () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'typora-baseline.json'), 'utf8'));
  assert.equal(baseline.commit, 'c8b2f0486828f30492b4a9345bcd1f486a4a868e');
  assert.equal(baseline.shortCommit, 'c8b2f04');
  assert.deepEqual(baseline.games.m0aGames, ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']);
  assert.deepEqual(baseline.games.m2FirstOptInGames, ['clash-royale', 'boxhead']);

  // Frozen M1 target preset composition (mountIR prototype target page).
  assert.deepEqual({ ...PROTOTYPE_VIEWPORT }, { width: 390, height: 844 });
  assert.equal(DECK_CARD_COUNT, 22);
  const shellInstances = buildDeckShellInstances();
  const cardInstances = buildDeckCardInstances();
  const hudInstances = buildHudInstances();
  assert.equal(shellInstances.length, 1);
  assert.equal(shellInstances[0].template, 'deckShell');
  assert.equal(cardInstances.length, 22);
  assert.ok(cardInstances.every((item) => item.template === 'cardTile'));
  assert.equal(hudInstances.length, 6);
  const battleHudCount = hudInstances.filter((item) => item.template === 'battleHud').length;
  const handCardCount = hudInstances.filter((item) => item.template === 'handCard').length;
  assert.equal(battleHudCount, 1);
  assert.equal(handCardCount, 5);
  assert.deepEqual(
    createFullSceneBundle().templates.map((template) => template.name),
    ['deckShell', 'cardTile', 'battleHud', 'handCard'],
  );
  assert.deepEqual(
    createFullSceneBundle().templates.map((template) => template.templateId),
    ['mountir.cr.deck-shell', 'mountir.cr.card-tile', 'mountir.cr.battle-hud', 'mountir.cr.hand-card'],
  );
  // The M369 cold-mount phase spec must describe the real preset composition.
  const composition = `${shellInstances.length} deckShell + ${cardInstances.length} cardTile + ${battleHudCount} battleHud + ${handCardCount} handCard`;
  assert.equal(composition, '1 deckShell + 22 cardTile + 1 battleHud + 5 handCard');
  const coldMountPhase = M1_WINDOW_PHASES.find((phase) => phase.id === 'cold-mount');
  assert.equal(coldMountPhase.description.includes(composition), true, coldMountPhase.description);
  assert.equal(coldMountPhase.description.includes('DPR1+DPR2'), true);

  // Official golden spec shares viewport / DPR / seed with the formal suite.
  assert.deepEqual({ ...OFFICIAL_GOLDEN_VIEWPORT }, { ...PROTOTYPE_VIEWPORT });
  assert.deepEqual([...OFFICIAL_GOLDEN_DPRS], [1, 2]);
  assert.equal(OFFICIAL_GOLDEN_KIND, M1_FORMAL_GOLDEN_KIND);
  assert.equal(OFFICIAL_GOLDEN_DEFAULT_SEED, 1592594996);

  // Real M2 formal trajectory suite validates and shares the frozen seed/viewport.
  const suite = assertFormalTrajectorySuite();
  assert.equal(suite.ok, true);
  assert.equal(suite.seed, M2_FORMAL_SEED);
  assert.equal(suite.browserVerified, false);
  assert.deepEqual({ ...M2_FORMAL_TRAJECTORY_IDS }, { 'clash-royale': 'cr-60s-full-flow', boxhead: 'boxhead-menu-and-hud' });
  assert.deepEqual(Object.keys(FORMAL_TRAJECTORIES).sort(), [...baseline.games.m2FirstOptInGames].sort());
  for (const game of baseline.games.m2FirstOptInGames) {
    const trajectory = FORMAL_TRAJECTORIES[game];
    assert.equal(trajectory.id, M2_FORMAL_TRAJECTORY_IDS[game]);
    assert.equal(trajectory.gameId, game);
    assert.equal(trajectory.viewport.width, PROTOTYPE_VIEWPORT.width);
    assert.equal(trajectory.viewport.height, PROTOTYPE_VIEWPORT.height);
    assert.equal(trajectory.seed, M2_FORMAL_SEED);
  }
  assert.equal(M2_FORMAL_SEED, OFFICIAL_GOLDEN_DEFAULT_SEED);
  assert.deepEqual([...M2_FORMAL_TRAVEL_RATIO_RANGE], [0.9, 1.11]);
  assert.equal(M2_FORMAL_MIN_TOUCH_TRAVEL_PX, 200);
  assert.equal(M2_FORMAL_JS_SCROLL_TOLERANCE_PX, 0.2);

  // Real hard-gate constants (pinned; thresholds are never relaxed).
  assert.deepEqual(LOCKED_THRESHOLDS_LITERAL, expectedLockedThresholds());
  assert.equal(Object.keys(M1_FORMAL_GATE_FIELDS).length, 17);
  assert.equal(Object.keys(M1_GATE_IDS).length, 17);
  assert.equal(M1_FORMAL_MILESTONE, 'M1');
  assert.equal(M1_FORMAL_SCHEMA_VERSION, 'audit-m1-formal-gate-report/1');
  assert.deepEqual(M1_FORMAL_GATE_FIELDS.coldMountFrameMs, {
    gateId: M1_GATE_IDS.coldMountFrameMs,
    path: 'coldMount.frameMs',
    op: '<=',
    limit: 20,
  });
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawScrollLiveBackdrop.limit, 100);
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromePaint.limit, 0.005);
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeBlob.limit, 16);
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeInkMass.limit, 0.15);
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeInk.limit, 0.5);
  assert.equal(M1_FORMAL_GATE_FIELDS.hudL1SlotJsMs.limit, 0.05);
  assert.equal(M1_FORMAL_GATE_FIELDS.scrollDrawMsLiveBackdrop.limit, 2.2);
  assert.equal(M1_FORMAL_GATE_FIELDS.scrollDrawMsPrebakedBackdrop.limit, 1);

  // 27-field outerMeta schema is single-sourced across M1 schema and M378 lock driver.
  assert.equal(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.length, 27);
  assert.equal(new Set(M1_FORMAL_REQUIRED_OUTER_META_FIELDS).size, 27);
  assert.deepEqual([...M1_FORMAL_REQUIRED_OUTER_META_FIELDS], M1_OUTER_META_FIELDS_LITERAL);
  assert.deepEqual([...FORMAL_WINDOW_LOCK_REQUIRED_OUTER_META_FIELDS], M1_OUTER_META_FIELDS_LITERAL);
  assert.deepEqual(LOCK_DEFAULTS_LITERAL, FORMAL_WINDOW_LOCK_DEFAULTS);
  assert.deepEqual(LOCK_EXIT_CODES_LITERAL, FORMAL_WINDOW_LOCK_EXIT_CODES);
  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_TOOL, 'audit-formal-window-lock-driver');
  assert.equal(FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION, 1);

  // Real M373 arm binding map + constants.
  assert.equal(M1_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION, 'audit-m1-formal-window-drivers/1');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS_KIND, 'audit-m1-formal-window-drivers');
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVERS.driverNames], RUNNER_DRIVER_NAMES_LITERAL);
  assert.deepEqual([...M1_WINDOW_DRIVER_NAMES], RUNNER_DRIVER_NAMES_LITERAL);
  assert.deepEqual(M1_FORMAL_WINDOW_DRIVERS.driverPhaseMap, M1_WINDOW_DRIVER_PHASE_MAP);
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.goldenKind, M1_FORMAL_GOLDEN_KIND);
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.goldenProvenance, 'official-chrome');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.boxSource, 'chrome-dom-boxes');
  assert.equal(M1_FORMAL_WINDOW_DRIVERS.irVsOldArm, 'old-pipeline');
  assert.deepEqual([...M1_FORMAL_WINDOW_DRIVERS.mountirSections], ['coldMount', 'hudL1', 'glDraw', 'scroll']);
  const created = createM1FormalWindowDrivers({});
  assert.deepEqual(Object.keys(created), RUNNER_DRIVER_NAMES_LITERAL);
  assert.equal(Object.isFrozen(created), true);
  for (const name of RUNNER_DRIVER_NAMES_LITERAL) assert.equal(typeof created[name], 'function', name);
  assert.deepEqual([...M1_WINDOW_PHASE_IDS], M1_PHASE_IDS_LITERAL);
  assert.deepEqual([...M1_WINDOW_IN_WINDOW_PHASE_IDS], M1_IN_WINDOW_PHASE_IDS_LITERAL);
});

// ---------------------------------------------------------------------------
// 2. CLI default dry-run against real specs (real process, zero side effects)
// ---------------------------------------------------------------------------

test('m402: runner CLI 默认 dry-run 确保真实 M373 驱动 + 真实 M1 规格：计划结构/窗口清单/arm 绑定一致、确定性、零落盘', (t) => {
  const root = makeTempRoot(t, 'm402-cli-dryrun-');
  const teamDir = path.join(root, 'team');
  const driverModule = writeRealDepsModule(root);
  const reportsBefore = snapshotTree(AUDIT_REPORTS_DIR);
  const lockBefore = repoLockState();

  const argv = [
    '--team-dir', teamDir,
    '--probe-baseline', '100',
    '--drivers-module', driverModule,
    '--generated-at', FIXED_GENERATED_AT,
  ];
  const first = spawnNode(RUNNER_PATH, argv, { cwd: root });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(
    first.stderr,
    'result: dryRun=true stage=dry-run ok=true windowValid=false formalPass=false exit=0\n',
  );
  const res = parseStdoutJson(first.stdout, 'runner dry-run');
  assertDryRunResultEnvelope(res);
  assertRealSpecPlan(res.plan, {
    driverSource: 'driverDeps',
    teamDir,
    lockPath: path.join(teamDir, 'chrome.lock'),
    slotsDir: path.join(teamDir, 'slots'),
    callerProvided: Object.fromEntries(RUNNER_DRIVER_NAMES_LITERAL.map((name) => [name, name !== 'readOuterMeta'])),
    callerReadOuterMetaProvided: false,
    expectedMissingLockIds: ['probe-chrome'],
  });
  // The exported frozen constant mirrors the plan exactly.
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.exitCodes, res.plan.exitCodes);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.lockSteps, res.plan.flow[1].steps);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.lockedOuterMetaFields, res.plan.lockedOuterMetaFields);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.phases, res.plan.orchestrator.phases);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.driverNames, res.plan.drivers.required);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.callerDrivers, res.plan.drivers.callerRequired);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.boundDrivers, res.plan.drivers.boundByRunner);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.inWindowDrivers, RUNNER_IN_WINDOW_DRIVERS_LITERAL);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.inWindowPhaseIds, M1_IN_WINDOW_PHASE_IDS_LITERAL);
  assert.deepEqual(M1_FORMAL_WINDOW_RUN_DEFAULTS, {
    dryRun: true,
    windowId: M1_WINDOW_DEFAULT_WINDOW_ID,
    phaseTimeoutMs: M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS,
    allowReportsWrite: false,
  });
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.lockDriver, {
    tool: FORMAL_WINDOW_LOCK_DRIVER_TOOL,
    schemaVersion: FORMAL_WINDOW_LOCK_DRIVER_SCHEMA_VERSION,
    exitCodes: FORMAL_WINDOW_LOCK_EXIT_CODES,
    defaults: FORMAL_WINDOW_LOCK_DEFAULTS,
  });
  assert.deepEqual(M1_FORMAL_WINDOW_RUN.orchestrator, {
    schemaVersion: M1_WINDOW_ORCHESTRATOR_SCHEMA_VERSION,
    kind: M1_WINDOW_ORCHESTRATOR_KIND,
  });

  // Deterministic: same argv -> byte-identical stdout.
  const second = spawnNode(RUNNER_PATH, argv, { cwd: root });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, first.stdout);

  // Zero side effects: no team dir, no chrome.lock, no reports/ writes, temp only.
  assert.equal(fs.existsSync(teamDir), false, 'dry-run 不得创建 teamDir');
  assert.equal(fs.existsSync(path.join(teamDir, 'chrome.lock')), false);
  assert.deepEqual(fs.readdirSync(root), ['drivers-deps.mjs']);
  assert.deepEqual(snapshotTree(AUDIT_REPORTS_DIR), reportsBefore, 'dry-run 不得改 reports/');
  assert.deepEqual(repoLockState(), lockBefore, 'dry-run 不得触碰仓库 .team/chrome.lock');
});

test('m402: runner CLI 默认 dry-run 接受真实 M373 九驱动映射与 lockPath+slotsDir 拆分锁目标', (t) => {
  const root = makeTempRoot(t, 'm402-cli-split-');
  const lockPath = path.join(root, 'split-team', 'chrome.lock');
  const slotsDir = path.join(root, 'split-team', 'slots');
  const driverModule = writeRealDriversModule(root);

  const result = spawnNode(RUNNER_PATH, [
    '--lock-path', lockPath,
    '--slots-dir', slotsDir,
    '--probe-baseline', '64',
    '--drivers-module', driverModule,
    '--window-id', 'm1-real-spec-window',
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: root });
  assert.equal(result.status, 0, result.stderr);
  const res = parseStdoutJson(result.stdout, 'runner split dry-run');
  assertDryRunResultEnvelope(res, { windowId: 'm1-real-spec-window' });
  assertRealSpecPlan(res.plan, {
    driverSource: 'drivers',
    windowId: 'm1-real-spec-window',
    teamDir: path.dirname(lockPath),
    lockPath,
    slotsDir,
    callerProvided: Object.fromEntries(RUNNER_DRIVER_NAMES_LITERAL.map((name) => [name, true])),
    callerReadOuterMetaProvided: true,
    expectedMissingLockIds: ['probe-chrome'],
  });
  // Supplying readOuterMeta through the drivers module is accepted for parity
  // but the runner still binds the lock-protocol outerMeta itself.
  assert.deepEqual(res.plan.drivers.boundByRunner, ['readOuterMeta']);
  assert.equal(res.plan.drivers.callerProvided.readOuterMeta, true);
  assert.equal(res.plan.drivers.callerReadOuterMetaProvided, true);
  assert.equal(res.plan.guards.readOuterMetaBoundByLockOuterMeta, true);
  assert.equal(fs.existsSync(path.dirname(lockPath)), false, 'dry-run 不得创建锁目标目录');
  assert.deepEqual(fs.readdirSync(root), ['drivers-full.mjs']);
});

// ---------------------------------------------------------------------------
// 3. In-process real factory + injected probeChrome: ready=true, zero calls
// ---------------------------------------------------------------------------

test('m402: 真实 M373 驱动工厂 + 注入 probeChrome 的 dry-run 计划 ready=true、零驱动/probe 调用、深冻结、result 全 null 字段', async (t) => {
  const root = makeTempRoot(t, 'm402-inproc-');
  const teamDir = path.join(root, 'team');
  let probeCalls = 0;
  const probeChrome = () => {
    probeCalls += 1;
    throw new Error('probeChrome 不得在 dry-run 中调用');
  };
  const drivers = createM1FormalWindowDrivers({});
  const options = {
    teamDir,
    drivers,
    lock: { probeChrome, probeBaseline: 100 },
    generatedAt: FIXED_GENERATED_AT,
  };

  const plan = buildM1FormalWindowRunPlan(options);
  assertDeepFrozen(plan);
  assert.equal(plan.ok, true);
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.missing, { drivers: [], lock: [] });
  assert.equal(plan.lockProtocol.probeChromeProvided, true);
  assert.equal(plan.lockProtocol.probeBaselineProvided, true);
  assert.equal(plan.lockProtocol.paths.explicit, true);
  assert.deepEqual(plan.lockProtocol.paths, {
    explicit: true,
    teamDir: path.resolve(teamDir),
    lockPath: path.join(path.resolve(teamDir), 'chrome.lock'),
    slotsDir: path.join(path.resolve(teamDir), 'slots'),
  });
  assertRealSpecPlan(plan, {
    driverSource: 'drivers',
    teamDir,
    lockPath: path.join(teamDir, 'chrome.lock'),
    slotsDir: path.join(teamDir, 'slots'),
    callerProvided: Object.fromEntries(RUNNER_DRIVER_NAMES_LITERAL.map((name) => [name, true])),
    callerReadOuterMetaProvided: true,
    expectedMissingLockIds: [],
    probeChromeProvided: true,
  });

  // driverDeps (M373 factory) yields identical arm binding and window checklist.
  const planViaDeps = buildM1FormalWindowRunPlan({
    teamDir,
    driverDeps: {},
    lock: { probeChrome, probeBaseline: 100 },
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(planViaDeps.ok, true);
  assert.equal(planViaDeps.ready, true);
  assert.equal(planViaDeps.drivers.source, 'driverDeps');
  assert.equal(planViaDeps.drivers.callerReadOuterMetaProvided, false);
  assert.equal(planViaDeps.drivers.callerProvided.readOuterMeta, false);
  for (const name of RUNNER_CALLER_DRIVERS_LITERAL) {
    assert.equal(planViaDeps.drivers.callerProvided[name], true, name);
  }
  assert.deepEqual(planViaDeps.orchestrator.plan.drivers, plan.orchestrator.plan.drivers);
  assert.deepEqual(planViaDeps.orchestrator.plan.phases, plan.orchestrator.plan.phases);
  assert.deepEqual(planViaDeps.lockedOuterMetaFields, plan.lockedOuterMetaFields);

  // Runner dry-run: no probe/driver invoked, frozen result, null report artifacts.
  const res = await runM1FormalWindowRunner(options);
  assertDeepFrozen(res);
  assertDryRunResultEnvelope(res);
  assert.equal(res.plan.ready, true);
  assert.deepEqual(res.plan.missing, { drivers: [], lock: [] });
  assert.equal(probeCalls, 0, 'dry-run 不得调用 probeChrome');
  assert.equal(fs.existsSync(teamDir), false);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.PASS);

  const resAgain = await runM1FormalWindowRunner(options);
  assert.deepEqual(resAgain, res, '两次 dry-run 结果必须一致');
  assert.equal(probeCalls, 0);
});

// ---------------------------------------------------------------------------
// 4. Explicit lock target missing / partial: error paths, run-mode preflight
// ---------------------------------------------------------------------------

test('m402: 显式锁目标缺失/半缺（teamDir 或 lockPath+slotsDir）的错误路径：plan.missing.lock lock-paths 与 run 模式 preflight exit 2', async (t) => {
  const root = makeTempRoot(t, 'm402-lock-missing-');
  const lockPath = path.join(root, 'team', 'chrome.lock');
  const slotsDir = path.join(root, 'team', 'slots');
  const teamDir = path.join(root, 'team');

  // Empty options: ok plan but not ready; lock-paths/probe-chrome/probe-baseline all listed.
  const empty = buildM1FormalWindowRunPlan({});
  assert.equal(empty.ok, true);
  assert.equal(empty.ready, false);
  assert.equal(empty.lockProtocol.paths.explicit, false);
  assert.deepEqual(empty.lockProtocol.paths, { explicit: false, teamDir: null, lockPath: null, slotsDir: null });
  assert.deepEqual(empty.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome', 'probe-baseline']);
  assert.equal(empty.missing.lock[0].message.includes('teamDir 或 lockPath + slotsDir'), true);
  assert.deepEqual(empty.missing.drivers, RUNNER_CALLER_DRIVERS_LITERAL);
  // readOuterMeta is always bound by the runner, so the M369 plan lists only
  // the missing caller drivers (never readOuterMeta).
  assert.deepEqual(empty.orchestrator.plan.drivers.missing, RUNNER_CALLER_DRIVERS_LITERAL);
  assert.deepEqual(empty.errors, []);

  // Partial lock targets are still not explicit.
  const onlyLockPath = buildM1FormalWindowRunPlan({ lockPath });
  assert.equal(onlyLockPath.lockProtocol.paths.explicit, false);
  assert.equal(onlyLockPath.lockProtocol.paths.teamDir, null);
  assert.equal(onlyLockPath.lockProtocol.paths.slotsDir, null);
  assert.equal(onlyLockPath.missing.lock.some((item) => item.id === 'lock-paths'), true);

  const onlySlotsDir = buildM1FormalWindowRunPlan({ slotsDir });
  assert.equal(onlySlotsDir.lockProtocol.paths.explicit, false);
  assert.equal(onlySlotsDir.lockProtocol.paths.lockPath, null);
  assert.equal(onlySlotsDir.missing.lock.some((item) => item.id === 'lock-paths'), true);

  // Full teamDir or lockPath+slotsDir satisfies lock-paths; probe-chrome/baseline remain.
  const withTeam = buildM1FormalWindowRunPlan({ teamDir });
  assert.deepEqual(withTeam.lockProtocol.paths, {
    explicit: true,
    teamDir: path.resolve(teamDir),
    lockPath: path.join(path.resolve(teamDir), 'chrome.lock'),
    slotsDir: path.join(path.resolve(teamDir), 'slots'),
  });
  assert.deepEqual(withTeam.missing.lock.map((item) => item.id), ['probe-chrome', 'probe-baseline']);

  const withSplit = buildM1FormalWindowRunPlan({ lockPath, slotsDir });
  assert.deepEqual(withSplit.lockProtocol.paths, {
    explicit: true,
    teamDir: path.dirname(path.resolve(lockPath)),
    lockPath: path.resolve(lockPath),
    slotsDir: path.resolve(slotsDir),
  });
  assert.deepEqual(withSplit.missing.lock.map((item) => item.id), ['probe-chrome', 'probe-baseline']);

  // CLI dry-run without lock flags: plan valid (exit 0) but missing lock-paths.
  const driverModule = writeRealDepsModule(root);
  const cliNoLock = await runRunnerCliInProcess([
    '--probe-baseline', '100',
    '--drivers-module', driverModule,
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: root });
  assert.equal(cliNoLock.code, 0, cliNoLock.stderr);
  const cliNoLockJson = parseStdoutJson(cliNoLock.stdout, 'cli no lock');
  assert.equal(cliNoLockJson.plan.ok, true);
  assert.equal(cliNoLockJson.plan.ready, false);
  assert.deepEqual(cliNoLockJson.plan.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome']);
  assert.equal(cliNoLockJson.plan.lockProtocol.paths.explicit, false);
  assert.deepEqual(cliNoLockJson.plan.missing.drivers, []);

  // CLI dry-run with only --lock-path (slots-dir missing): still lock-paths.
  const cliOnlyLockPath = await runRunnerCliInProcess([
    '--lock-path', lockPath,
    '--probe-baseline', '100',
    '--drivers-module', driverModule,
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: root });
  assert.equal(cliOnlyLockPath.code, 0, cliOnlyLockPath.stderr);
  const cliOnlyLockPathJson = parseStdoutJson(cliOnlyLockPath.stdout, 'cli only lockPath');
  assert.equal(cliOnlyLockPathJson.plan.lockProtocol.paths.explicit, false);
  assert.deepEqual(cliOnlyLockPathJson.plan.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome']);

  // In-process run-mode preflight (dryRun:false) with real drivers + injected
  // probeChrome/baseline but NO lock target: exit 2, missing-lock-config@lock,
  // zero probe calls, zero files/locks created.
  let probeCalls = 0;
  const preflight = await runM1FormalWindowRunner({
    dryRun: false,
    drivers: createM1FormalWindowDrivers({}),
    lock: { probeChrome: () => { probeCalls += 1; return 0; }, probeBaseline: 100 },
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(preflight.dryRun, false);
  assert.equal(preflight.executed, false);
  assert.equal(preflight.stage, 'preflight');
  assert.equal(preflight.ok, false);
  assert.equal(preflight.windowValid, false);
  assert.equal(preflight.formalPass, false);
  assert.equal(preflight.overallPass, false);
  assert.equal(preflight.exitCode, M1_FORMAL_WINDOW_RUN_EXIT_CODES.USAGE_ERROR);
  for (const key of ['lockProtocol', 'outerMeta', 'outerMetaVerification', 'orchestrator', 'bundle', 'report', 'verdict']) {
    assert.equal(preflight[key], null, key);
  }
  assert.deepEqual(preflight.errors.map((err) => `${err.code}@${err.path}`), ['missing-lock-config@lock']);
  assert.equal(preflight.errors[0].stage, 'preflight');
  assert.equal(preflight.errors[0].message.includes('teamDir 或 lockPath + slotsDir'), true);
  assert.equal(probeCalls, 0, 'preflight 失败不得调用 probeChrome');
  assert.equal(fs.existsSync(teamDir), false);
  assert.equal(fs.existsSync(lockPath), false);

  // Spawned CLI --run with real drivers module but no lock target: real exit 2.
  const cliRunNoLock = spawnNode(RUNNER_PATH, [
    '--run',
    '--probe-baseline', '100',
    '--drivers-module', driverModule,
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: root });
  assert.equal(cliRunNoLock.status, 2, cliRunNoLock.stderr);
  const cliRunNoLockJson = parseStdoutJson(cliRunNoLock.stdout, 'cli run no lock');
  assert.equal(cliRunNoLockJson.stage, 'preflight');
  assert.equal(cliRunNoLockJson.dryRun, false);
  assert.equal(cliRunNoLockJson.executed, false);
  assert.equal(cliRunNoLockJson.exitCode, 2);
  assert.equal(cliRunNoLockJson.ok, false);
  const runNoLockCodes = cliRunNoLockJson.errors.map((err) => `${err.code}@${err.path}`);
  assert.equal(runNoLockCodes.includes('missing-lock-config@lock'), true, JSON.stringify(runNoLockCodes));
  assert.equal(runNoLockCodes.includes('missing-probe-chrome@lock'), true, JSON.stringify(runNoLockCodes));
  assert.equal(runNoLockCodes.some((entry) => entry.startsWith('missing-driver@')), false, JSON.stringify(runNoLockCodes));
  assert.equal(cliRunNoLock.stderr.includes('result: dryRun=false stage=preflight'), true);

  // Spawned CLI --run with only --lock-path (missing slots-dir): still exit 2.
  const cliRunPartial = spawnNode(RUNNER_PATH, [
    '--run',
    '--lock-path', lockPath,
    '--probe-baseline', '100',
    '--drivers-module', driverModule,
    '--generated-at', FIXED_GENERATED_AT,
  ], { cwd: root });
  assert.equal(cliRunPartial.status, 2, cliRunPartial.stderr);
  const cliRunPartialJson = parseStdoutJson(cliRunPartial.stdout, 'cli run partial lock');
  assert.equal(cliRunPartialJson.stage, 'preflight');
  assert.equal(cliRunPartialJson.errors.some((err) => err.code === 'missing-lock-config' && err.path === 'lock'), true);

  assert.equal(fs.existsSync(teamDir), false, '缺失锁目标的 dry-run/preflight 均不得创建 teamDir');
  assert.equal(fs.existsSync(lockPath), false);
  assert.deepEqual(fs.readdirSync(root), ['drivers-deps.mjs']);
});

// ---------------------------------------------------------------------------
// 5. Contradictory lock targets (pinned current M1 runner behavior) + other
//    contradictory / forbidden option inputs that do fail closed
// ---------------------------------------------------------------------------

test('m402: 锁目标矛盾行为钉死（M1 runner 仅校验缺项 lock-paths，不判 lock-target-conflict；重复/空白路径仍报错）', () => {
  const a = path.resolve('C:/tmp/m402-a');
  const bLock = path.resolve('C:/tmp/m402-b/chrome.lock');
  const cSlots = path.resolve('C:/tmp/m402-c/slots');

  // Current M1 runner behavior (documented gap vs M2 runner's lock-target-conflict):
  // teamDir + lockPath + slotsDir are all preserved as explicit targets and the
  // plan stays ok/ready — no conflict error is raised. Pin so a future fix that
  // introduces lock-target-conflict is a visible test change.
  const conflict = buildM1FormalWindowRunPlan({
    teamDir: a,
    lockPath: bLock,
    slotsDir: cSlots,
    drivers: createM1FormalWindowDrivers({}),
    lock: { probeChrome() {}, probeBaseline: 100 },
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(conflict.ok, true);
  assert.equal(conflict.ready, true);
  assert.deepEqual(conflict.errors, []);
  assert.equal(conflict.errors.some((err) => err.code === 'lock-target-conflict'), false);
  assert.deepEqual(conflict.lockProtocol.paths, {
    explicit: true,
    teamDir: a,
    lockPath: bLock,
    slotsDir: cSlots,
  });

  // teamDir + lockPath (slotsDir omitted): lockPath stays as given, slotsDir
  // defaults under teamDir — also no conflict error in the M1 runner.
  const halfConflict = buildM1FormalWindowRunPlan({ teamDir: 'C:/tmp/m402-a', lockPath: 'C:/tmp/m402-b/chrome.lock' });
  assert.equal(halfConflict.ok, true);
  assert.deepEqual(halfConflict.lockProtocol.paths, {
    explicit: true,
    teamDir: a,
    lockPath: bLock,
    slotsDir: path.join(a, 'slots'),
  });

  // Contradictory duplicates that DO fail closed: same key at top level and in lock.
  for (const [label, input, pathKey] of [
    ['teamDir top + lock', { teamDir: 'C:/tmp/m402-a', lock: { teamDir: 'C:/tmp/m402-a' } }, 'teamDir'],
    ['lockPath top + lock', { lockPath: 'C:/tmp/m402/x/chrome.lock', lock: { lockPath: 'C:/tmp/m402/x/chrome.lock' } }, 'lockPath'],
    ['slotsDir top + lock', { slotsDir: 'C:/tmp/m402/x/slots', lock: { slotsDir: 'C:/tmp/m402/x/slots' } }, 'slotsDir'],
  ]) {
    const plan = buildM1FormalWindowRunPlan(input);
    assert.equal(plan.ok, false, label);
    assert.equal(plan.errors.some((err) => err.code === 'duplicate-option' && err.path === pathKey), true, `${label}: ${JSON.stringify(plan.errors)}`);
  }

  // Blank/whitespace/non-string lock path values are rejected as invalid-option.
  for (const key of ['teamDir', 'lockPath', 'slotsDir']) {
    for (const value of ['', '   ', 42, null]) {
      const plan = buildM1FormalWindowRunPlan({ [key]: value });
      assert.equal(plan.ok, false, `${key}=${JSON.stringify(value)}`);
      assert.equal(plan.errors.some((err) => err.code === 'invalid-option' && err.path === key), true, JSON.stringify(plan.errors));
    }
  }

  // Other contradictory / forbidden value channels fail closed.
  const duplicateDrivers = buildM1FormalWindowRunPlan({ drivers: createM1FormalWindowDrivers({}), driverDeps: {} });
  assert.equal(duplicateDrivers.ok, false);
  assert.equal(duplicateDrivers.errors.some((err) => err.code === 'duplicate-driver-source' && err.path === 'drivers'), true);

  const depsOuterMeta = buildM1FormalWindowRunPlan({ driverDeps: { outerMeta: {} } });
  assert.equal(depsOuterMeta.ok, false);
  assert.equal(depsOuterMeta.errors.some((err) => err.code === 'driver-deps-outer-meta-forbidden' && err.path === 'driverDeps.outerMeta'), true);

  for (const key of ['outerMeta', 'outerMetaPath', 'windowValid', 'exclusiveWindow', 'thresholds', 'windowPolicy', 'policy', 'maxLoadPct']) {
    const plan = buildM1FormalWindowRunPlan({ [key]: { any: true } });
    assert.equal(plan.ok, false, key);
    assert.equal(plan.errors.some((err) => err.code === 'threshold-override-rejected' && err.path === key), true, `${key}: ${JSON.stringify(plan.errors)}`);
  }
  for (const key of ['outerMeta', 'outerMetaPath', 'windowValid', 'thresholds', 'bundle', 'report', 'verdict', 'runInWindow']) {
    const plan = buildM1FormalWindowRunPlan({ lock: { [key]: { any: true } } });
    assert.equal(plan.ok, false, `lock.${key}`);
    assert.equal(plan.errors.some((err) => err.path === `lock.${key}` && (err.code === 'lock-option-forbidden' || err.code === 'threshold-override-rejected')), true, `lock.${key}: ${JSON.stringify(plan.errors)}`);
  }

  const unknownOption = buildM1FormalWindowRunPlan({ foo: 1 });
  assert.equal(unknownOption.ok, false);
  assert.equal(unknownOption.errors.some((err) => err.code === 'unexpected-option' && err.path === 'foo'), true);
});

// ---------------------------------------------------------------------------
// 6. reports/ write refusal + zero writes outside the temp directory
// ---------------------------------------------------------------------------

test('m402: reports/ 写入默认拒绝（大小写/嵌套/真实 audit reports）、--allow-reports-write 仅临时目录放行、临时目录外零落盘', async (t) => {
  const root = makeTempRoot(t, 'm402-reports-');
  const driverModule = writeRealDepsModule(root, 'drivers.mjs');
  const reportsBefore = snapshotTree(AUDIT_REPORTS_DIR);
  const lockBefore = repoLockState();
  const generatedAtArg = ['--generated-at', FIXED_GENERATED_AT];

  // Refused reports targets (case-insensitive, nested, and the real audit/reports dir).
  const refusedTargets = [
    ['relative reports', path.join(root, 'reports', 'plan.json')],
    ['capital REPORTS', path.join(root, 'Reports', 'PLAN.JSON')],
    ['nested REPORTS', path.join(root, 'nested', 'REPORTS', 'out.json')],
    ['mixed REPORTs', path.join(root, 'REPORTs', 'deep', 'out.json')],
    ['real audit reports', path.join(AUDIT_REPORTS_DIR, 'm402-must-never-exist.json')],
  ];
  for (const [label, target] of refusedTargets) {
    const result = await runRunnerCliInProcess(['--out', target, ...generatedAtArg], { cwd: root });
    assert.equal(result.code, 2, label);
    assert.equal(result.stdout, '', label);
    assert.equal(result.stderr.includes('拒绝写入 reports/'), true, `${label}: ${result.stderr}`);
    assert.equal(fs.existsSync(target), false, label);
  }
  // --report-out / --verdict-out are dry-run forbidden before any write attempt.
  for (const flag of ['--report-out', '--verdict-out']) {
    const target = path.join(root, `${flag.slice(2)}.json`);
    const result = await runRunnerCliInProcess([flag, target, ...generatedAtArg], { cwd: root });
    assert.equal(result.code, 2, flag);
    assert.equal(result.stderr.includes('仅在 --run 模式有效'), true, result.stderr);
    assert.equal(fs.existsSync(target), false, flag);
  }
  // Nothing was created in the temp root besides the drivers module.
  assert.deepEqual(fs.readdirSync(root), ['drivers.mjs']);

  // Explicit --allow-reports-write opts in, but only inside the temp directory.
  const allowedTarget = path.join(root, 'reports', 'plan.json');
  const allowed = await runRunnerCliInProcess(['--out', allowedTarget, '--allow-reports-write', ...generatedAtArg], { cwd: root });
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(allowed.stdout, '');
  assert.equal(allowed.stderr.includes('result: dryRun=true stage=dry-run ok=true'), true);
  assert.equal(fs.existsSync(allowedTarget), true);
  assert.equal(path.resolve(allowedTarget).startsWith(`${path.resolve(root)}${path.sep}`), true);
  const allowedJson = JSON.parse(fs.readFileSync(allowedTarget, 'utf8'));
  assert.equal(allowedJson.dryRun, true);
  assert.equal(allowedJson.stage, 'dry-run');
  assert.equal(allowedJson.exitCode, 0);
  assert.equal(allowedJson.formalPass, false);
  // --report-out still refused in dry-run even with --allow-reports-write.
  const reportOutAllowed = await runRunnerCliInProcess([
    '--report-out', path.join(root, 'reports', 'report.json'), '--allow-reports-write', ...generatedAtArg,
  ], { cwd: root });
  assert.equal(reportOutAllowed.code, 2);
  assert.equal(fs.existsSync(path.join(root, 'reports', 'report.json')), false);

  // Default no --out writes stdout only; no new files anywhere in the temp root.
  const entriesBeforeDefault = snapshotTree(root);
  const defaultRun = await runRunnerCliInProcess([...generatedAtArg], { cwd: root });
  assert.equal(defaultRun.code, 0, defaultRun.stderr);
  assert.equal(parseStdoutJson(defaultRun.stdout, 'default dry-run').dryRun, true);
  assert.deepEqual(snapshotTree(root), entriesBeforeDefault);

  // Spawned real process: reports refusal exit 2 and allow exit 0 (real exit codes).
  const spawnRefusedTarget = path.join(root, 'reports', 'spawn-refused.json');
  const spawnRefused = spawnNode(RUNNER_PATH, ['--out', spawnRefusedTarget, ...generatedAtArg], { cwd: root });
  assert.equal(spawnRefused.status, 2, spawnRefused.stderr);
  assert.equal(spawnRefused.stdout, '');
  assert.equal(spawnRefused.stderr.includes('reports/'), true);
  assert.equal(fs.existsSync(spawnRefusedTarget), false);
  const spawnAllowedTarget = path.join(root, 'reports', 'spawn-allowed.json');
  const spawnAllowed = spawnNode(RUNNER_PATH, ['--out', spawnAllowedTarget, '--allow-reports-write', ...generatedAtArg], { cwd: root });
  assert.equal(spawnAllowed.status, 0, spawnAllowed.stderr);
  assert.equal(fs.existsSync(spawnAllowedTarget), true);

  // Zero writes outside temp: real audit/reports untouched, no repo .team/chrome.lock.
  assert.deepEqual(snapshotTree(AUDIT_REPORTS_DIR), reportsBefore, 'audit/reports 必须零变化');
  assert.deepEqual(repoLockState(), lockBefore, '仓库 .team/chrome.lock 必须零变化');
  const rootFiles = snapshotTree(root).filter((entry) => entry.kind === 'file').map((entry) => entry.rel).sort();
  assert.deepEqual(rootFiles, ['drivers.mjs', 'reports/plan.json', 'reports/spawn-allowed.json']);
});

// ---------------------------------------------------------------------------
// 7. M391 check-outermeta CLI consumes the runner plan → fail-closed
// ---------------------------------------------------------------------------

test('m402: outerMeta 预检 CLI 消费 runner 计划（计划不含 outerMeta）→ fail-closed 拒绝；27 字段与计划清单逐一对应', async (t) => {
  const root = makeTempRoot(t, 'm402-preflight-plan-');
  const planPath = path.join(root, 'plan.json');
  const runnerCli = await runRunnerCliInProcess([
    '--generated-at', FIXED_GENERATED_AT,
    '--team-dir', path.join(root, 'team'),
    '--probe-baseline', '100',
    '--out', planPath,
  ], { cwd: root });
  assert.equal(runnerCli.code, 0, runnerCli.stderr);
  assert.equal(fs.existsSync(planPath), true);
  const runnerResult = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  assert.equal(runnerResult.dryRun, true);
  assert.equal(runnerResult.outerMeta, null);
  assert.equal(Object.prototype.hasOwnProperty.call(runnerResult.plan, 'outerMeta'), false);
  assert.deepEqual(runnerResult.plan.lockedOuterMetaFields, M1_OUTER_META_FIELDS_LITERAL);

  // M391 CLI on the runner plan (milestone m1): exit 1 rejection, every one of
  // the plan's lockedOuterMetaFields is reported missing by the preflight.
  const m1 = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', planPath, '--milestone', 'm1', '--json'], { cwd: root });
  assert.equal(m1.status, CHECK_OUTERMETA_EXIT_CODES.REJECTED, m1.stderr);
  assert.equal(m1.stderr, '');
  const m1Json = parseStdoutJson(m1.stdout, 'preflight m1 plan');
  assert.equal(m1Json.ok, false);
  assert.equal(m1Json.milestone, 'm1');
  assert.deepEqual(m1Json.checks.map((check) => check.id), ['input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta']);
  assert.equal(m1Json.checks[0].ok, true, 'plan JSON 是合法 JSON 快照');
  const requiredCheck = m1Json.checks[1];
  assert.equal(requiredCheck.ok, false);
  assert.equal(requiredCheck.problems.length, 27);
  const reportedFields = requiredCheck.problems.map((problem) => {
    const match = /^缺少必需字段 outerMeta\.([A-Za-z0-9_]+)/.exec(problem);
    assert.ok(match, `unexpected problem format: ${problem}`);
    return match[1];
  });
  assert.deepEqual(reportedFields, [...runnerResult.plan.lockedOuterMetaFields]);
  const verifyCheck = m1Json.checks[2];
  assert.equal(verifyCheck.ok, false);
  assert.equal(verifyCheck.problems.length >= 27, true);
  assert.equal(m1Json.problems.length >= 54, true);
  assert.equal(m1Json.problems.some((problem) => problem.includes('缺少必需字段 outerMeta.drainTimedOut')), true);

  // Same plan under --milestone both: m1 + m2 checks all reject.
  const both = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', planPath, '--milestone', 'both', '--json'], { cwd: root });
  assert.equal(both.status, CHECK_OUTERMETA_EXIT_CODES.REJECTED, both.stderr);
  const bothJson = parseStdoutJson(both.stdout, 'preflight both plan');
  assert.equal(bothJson.ok, false);
  assert.equal(bothJson.milestone, 'both');
  assert.deepEqual(bothJson.checks.map((check) => check.id), [
    'input.snapshot',
    'm1.requiredFields27',
    'm1.verifyM1WindowOuterMeta',
    'm2.requiredFields27',
    'm2.verifyWindowOuterMeta',
    'm2.m344ValidateColdDeckOuterMeta',
    'm2.m339ValidateOuterMeta',
    'm2.m346VerifyOuterMeta',
  ]);
  for (const check of bothJson.checks) {
    assert.equal(check.ok, check.id === 'input.snapshot', `${check.id} 必须拒绝`);
  }

  // Human mode renders Chinese REJECT verdict.
  const human = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', planPath, '--milestone', 'm1'], { cwd: root });
  assert.equal(human.status, 1, human.stderr);
  assert.equal(human.stderr, '');
  assert.equal(human.stdout.includes('outerMeta 预检: 拒绝 (REJECT)'), true);
  assert.equal(human.stdout.includes('里程碑: m1'), true);
  assert.equal(human.stdout.includes('缺少必需字段 outerMeta.drainTimedOut'), true);

  // Wrapped plan / blank object inputs also fail closed (exit 1, 27 missing).
  for (const [label, value] of [
    ['wrapped plan', { outerMeta: runnerResult.plan }],
    ['blank object', {}],
  ]) {
    const file = writeTempFile(root, `preflight-${label.replace(/\s+/g, '-')}.json`, JSON.stringify(value));
    const res = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', file, '--milestone', 'm1', '--json'], { cwd: root });
    assert.equal(res.status, 1, `${label}: ${res.stderr}`);
    const json = parseStdoutJson(res.stdout, label);
    assert.equal(json.ok, false, label);
    assert.equal(json.checks[1].id, 'm1.requiredFields27');
    assert.equal(json.checks[1].ok, false, label);
    assert.equal(json.checks[1].problems.length, 27, label);
  }

  // In-process parity: checkOuterMeta/runCli return the same rejection.
  const inProc = checkOuterMeta(runnerResult.plan, { milestone: 'm1' });
  assert.equal(inProc.ok, false);
  assert.deepEqual(inProc.checks.map((check) => check.id), ['input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta']);
  assert.equal(inProc.checks[1].problems.length, 27);
  const inProcCli = runOuterMetaCliInProcess(['--outer-meta', planPath, '--milestone', 'm1', '--json'], { cwd: root });
  assert.equal(inProcCli.code, CHECK_OUTERMETA_EXIT_CODES.REJECTED);
  assert.deepEqual(JSON.parse(inProcCli.stdout), m1Json);
});

// ---------------------------------------------------------------------------
// 8. M391 preflight CLI positive control + blank/missing input teeth
// ---------------------------------------------------------------------------

test('m402: outerMeta 预检 CLI 正控（真实合法 outerMeta exit 0）与空白/缺文件输入报错有牙（exit 2、stdout 空）', (t) => {
  const root = makeTempRoot(t, 'm402-preflight-io-');

  // Positive control: a valid 27-field outerMeta passes m1 preflight (exit 0).
  const validMetaPath = writeTempFile(root, 'valid-outermeta.json', JSON.stringify(makeValidOuterMeta()));
  const ok = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', validMetaPath, '--milestone', 'm1', '--json'], { cwd: root });
  assert.equal(ok.status, CHECK_OUTERMETA_EXIT_CODES.OK, ok.stderr);
  assert.equal(ok.stderr, '');
  const okJson = parseStdoutJson(ok.stdout, 'preflight valid meta');
  assert.equal(okJson.ok, true);
  assert.equal(okJson.milestone, 'm1');
  assert.deepEqual(okJson.checks.map((check) => check.id), ['input.snapshot', 'm1.requiredFields27', 'm1.verifyM1WindowOuterMeta']);
  assert.equal(okJson.checks.every((check) => check.ok === true && check.problems.length === 0), true);
  assert.deepEqual(okJson.problems, []);

  const inProcOk = runOuterMetaCliInProcess(['--outer-meta', validMetaPath, '--milestone', 'm1', '--json'], { cwd: root });
  assert.equal(inProcOk.code, CHECK_OUTERMETA_EXIT_CODES.OK, inProcOk.stderr);
  assert.equal(inProcOk.stderr, '');
  assert.deepEqual(JSON.parse(inProcOk.stdout), okJson);

  // Blank / missing / malformed inputs all fail with exit 2 and empty stdout.
  const emptyFile = writeTempFile(root, 'empty.json', '');
  const blankFile = writeTempFile(root, 'blank.json', '  \n\t\r\n  ');
  const bomValidPath = writeTempFile(root, 'bom-valid.json', `\uFEFF${JSON.stringify(makeValidOuterMeta())}`);
  const cases = [
    ['missing file', ['--outer-meta', path.join(root, 'does-not-exist.json')], undefined, 'cannot read --outer-meta'],
    ['directory input', ['--outer-meta', root], undefined, 'cannot read --outer-meta'],
    ['empty file', ['--outer-meta', emptyFile], undefined, 'invalid JSON'],
    ['whitespace-only file', ['--outer-meta', blankFile], undefined, 'invalid JSON'],
    ['empty stdin', ['--outer-meta', '-'], '', 'invalid JSON'],
    ['whitespace-only stdin', ['--outer-meta', '-'], '   \n\t\n', 'invalid JSON'],
    ['empty --outer-meta value', ['--outer-meta', ''], undefined, 'requires a value'],
    ['missing --outer-meta', [], undefined, 'missing --outer-meta'],
    ['unknown flag', ['--outer-meta', validMetaPath, '--bogus'], undefined, 'unknown argument --bogus'],
    ['milestone blank', ['--outer-meta', validMetaPath, '--milestone', ''], undefined, '--milestone'],
    ['m1 cold samples rejected', ['--outer-meta', validMetaPath, '--milestone', 'm1', '--expected-cold-samples', '16'], undefined, '仅适用于 --milestone m2 或 both'],
  ];
  for (const [label, argv, input, needle] of cases) {
    const res = spawnNode(PREFLIGHT_CLI_PATH, argv, { cwd: root, input });
    assert.equal(res.status, CHECK_OUTERMETA_EXIT_CODES.ERROR, `${label}: ${res.stderr}`);
    assert.equal(res.stdout, '', `${label}: stdout 必须为空`);
    assert.equal(res.stderr.includes(needle), true, `${label}: ${res.stderr}`);
    assert.equal(res.stderr.includes('error:'), true, `${label}: ${res.stderr}`);
  }
  // In-process parity for blank stdin / missing file.
  const inProcMissing = runOuterMetaCliInProcess(['--outer-meta', path.join(root, 'nope.json')], { cwd: root });
  assert.equal(inProcMissing.code, CHECK_OUTERMETA_EXIT_CODES.ERROR);
  assert.equal(inProcMissing.stdout, '');
  const inProcBlankStdin = runOuterMetaCliInProcess(['--outer-meta', '-'], { cwd: root, readStdin: () => '   \n' });
  assert.equal(inProcBlankStdin.code, CHECK_OUTERMETA_EXIT_CODES.ERROR);
  assert.equal(inProcBlankStdin.stdout, '');
  assert.equal(inProcBlankStdin.stderr.includes('invalid JSON'), true);

  // UTF-8 BOM is tolerated for a valid document (read robustness, not a bypass).
  const bom = spawnNode(PREFLIGHT_CLI_PATH, ['--outer-meta', bomValidPath, '--milestone', 'm1', '--json'], { cwd: root });
  assert.equal(bom.status, CHECK_OUTERMETA_EXIT_CODES.OK, bom.stderr);
  assert.equal(parseStdoutJson(bom.stdout, 'bom valid').ok, true);

  // Preflight CLI is read-only: only fixture files exist in the temp root.
  assert.deepEqual(
    fs.readdirSync(root).sort(),
    ['blank.json', 'bom-valid.json', 'empty.json', 'valid-outermeta.json'],
  );
});

// ---------------------------------------------------------------------------
// 9. Runner CLI blank / missing / bad driver-module inputs have teeth
// ---------------------------------------------------------------------------

test('m402: runner CLI 空白参数/缺文件/坏驱动模块报错有牙（exit 2；结构化 errors 或 stderr；零落盘）', async (t) => {
  const root = makeTempRoot(t, 'm402-runner-io-');
  const missingModule = path.join(root, 'missing-drivers.mjs');
  const emptyModule = writeTempFile(root, 'empty-drivers.mjs', '');
  const whitespaceModule = writeTempFile(root, 'whitespace-drivers.mjs', '  \n\t\n');
  const nonObjectModule = writeTempFile(root, 'nonobject-drivers.mjs', 'export const runnerInput = 5;\n');
  const syntaxModule = writeTempFile(root, 'syntax-drivers.mjs', 'export const = ;\n');
  const unknownKeyModule = writeTempFile(root, 'unknown-drivers.mjs', 'export const runnerInput = { bogus: 1 };\n');
  const outerMetaDepsModule = writeTempFile(root, 'outermeta-drivers.mjs', 'export const driverDeps = { outerMeta: {} };\n');
  const expectedRootEntries = [
    'empty-drivers.mjs',
    'nonobject-drivers.mjs',
    'outermeta-drivers.mjs',
    'syntax-drivers.mjs',
    'unknown-drivers.mjs',
    'whitespace-drivers.mjs',
  ];

  // Structured plan errors (stdout JSON, exit 2) for blank/whitespace path values.
  for (const [label, argv, expectedPath] of [
    ['teamDir empty', ['--team-dir', ''], 'teamDir'],
    ['teamDir whitespace', ['--team-dir', '   '], 'teamDir'],
    ['lockPath empty', ['--lock-path', ''], 'lockPath'],
    ['lockPath whitespace', ['--lock-path', '\t'], 'lockPath'],
    ['slotsDir empty', ['--slots-dir', ''], 'slotsDir'],
    ['windowId empty', ['--window-id', ''], 'windowId'],
    ['windowId whitespace', ['--window-id', '  '], 'windowId'],
    ['generatedAt empty', ['--generated-at', ''], 'generatedAt'],
    ['generatedAt invalid date', ['--generated-at', 'not-a-date'], 'generatedAt'],
  ]) {
    const result = await runRunnerCliInProcess(argv, { cwd: root });
    assert.equal(result.code, 2, label);
    const json = parseStdoutJson(result.stdout, label);
    assert.equal(json.plan.ok, false, label);
    assert.equal(json.ok, false, label);
    assert.equal(json.stage, 'dry-run', label);
    assert.equal(json.exitCode, 2, label);
    assert.equal(json.errors.some((err) => err.code === 'invalid-option' && err.path === expectedPath && err.stage === 'preflight'), true, `${label}: ${JSON.stringify(json.errors)}`);
  }

  // Plain stdout/stderr parse & module errors (no JSON on stdout).
  const plainErrorCases = [
    ['--out empty', ['--out', ''], '路径不能为空'],
    ['--out missing value', ['--out'], 'requires a value'],
    ['--drivers-module empty', ['--drivers-module', ''], '无法加载驱动模块'],
    ['--drivers-module missing file', ['--drivers-module', missingModule], '无法加载驱动模块'],
    ['--drivers-module empty file', ['--drivers-module', emptyModule], '驱动模块输出非法'],
    ['--drivers-module whitespace file', ['--drivers-module', whitespaceModule], '驱动模块输出非法'],
    ['--drivers-module non-object runnerInput', ['--drivers-module', nonObjectModule], '驱动模块输出非法'],
    ['--drivers-module syntax error', ['--drivers-module', syntaxModule], '无法加载驱动模块'],
    ['--drivers-module unknown runnerInput key', ['--drivers-module', unknownKeyModule], '驱动模块输出非法'],
    ['--phase-timeout-ms 0', ['--phase-timeout-ms', '0'], '必须 > 0'],
    ['--phase-timeout-ms -5', ['--phase-timeout-ms', '-5'], '必须 > 0'],
    ['--phase-timeout-ms 1.5', ['--phase-timeout-ms', '1.5'], '必须为整数'],
    ['--phase-timeout-ms abc', ['--phase-timeout-ms', 'abc'], '必须为数值'],
    ['--probe-baseline 0', ['--probe-baseline', '0'], '必须 > 0'],
    ['--probe-baseline -3', ['--probe-baseline', '-3'], '必须 > 0'],
    ['--probe-baseline abc', ['--probe-baseline', 'abc'], '必须为数值'],
    ['--in-window-timeout-ms -1', ['--in-window-timeout-ms', '-1'], '必须 >= 0'],
    ['--run --dry-run conflict', ['--run', '--dry-run'], '互斥'],
    ['duplicate flag', ['--phase-timeout-ms', '10', '--phase-timeout-ms', '20'], '重复提供'],
    ['unknown argument', ['--nope'], 'unknown argument --nope'],
  ];
  for (const [label, argv, needle] of plainErrorCases) {
    const result = await runRunnerCliInProcess(argv, { cwd: root });
    assert.equal(result.code, 2, label);
    assert.equal(result.stdout, '', `${label}: stdout 必须为空`);
    assert.equal(result.stderr.includes(needle), true, `${label}: ${result.stderr}`);
  }

  // driverDeps carrying outerMeta is a structured plan rejection (exit 2).
  const outerMetaDeps = await runRunnerCliInProcess(['--drivers-module', outerMetaDepsModule, '--generated-at', FIXED_GENERATED_AT], { cwd: root });
  assert.equal(outerMetaDeps.code, 2, outerMetaDeps.stderr);
  const outerMetaDepsJson = parseStdoutJson(outerMetaDeps.stdout, 'outerMeta driverDeps');
  assert.equal(outerMetaDepsJson.plan.ok, false);
  assert.equal(outerMetaDepsJson.exitCode, 2);
  assert.equal(outerMetaDepsJson.errors.some((err) => err.code === 'driver-deps-outer-meta-forbidden' && err.path === 'driverDeps.outerMeta'), true, JSON.stringify(outerMetaDepsJson.errors));
  assert.equal(outerMetaDepsJson.plan.drivers.source, 'driverDeps');
  for (const name of RUNNER_CALLER_DRIVERS_LITERAL) {
    assert.equal(outerMetaDepsJson.plan.drivers.callerProvided[name], false, name);
  }
  assert.equal(outerMetaDepsJson.plan.drivers.callerProvided.readOuterMeta, false);

  // Default no-arg dry-run: valid plan (exit 0) but not ready — missing drivers
  // and all three lock checklist entries including lock-paths.
  const bare = await runRunnerCliInProcess([], { cwd: root });
  assert.equal(bare.code, 0, bare.stderr);
  const bareJson = parseStdoutJson(bare.stdout, 'bare dry-run');
  assertDryRunResultEnvelope(bareJson, { generatedAt: null });
  assert.equal(bareJson.plan.ok, true);
  assert.equal(bareJson.plan.ready, false);
  assert.equal(bareJson.plan.windowId, M1_WINDOW_DEFAULT_WINDOW_ID);
  assert.equal(bareJson.plan.phaseTimeoutMs, M1_WINDOW_DEFAULT_PHASE_TIMEOUT_MS);
  assert.equal(bareJson.plan.generatedAt, null);
  assert.equal(bareJson.generatedAt, null);
  assert.deepEqual(bareJson.plan.drivers.missing, RUNNER_CALLER_DRIVERS_LITERAL);
  assert.deepEqual(bareJson.plan.orchestrator.plan.drivers.missing, RUNNER_CALLER_DRIVERS_LITERAL);
  assert.deepEqual(bareJson.plan.missing.lock.map((item) => item.id), ['lock-paths', 'probe-chrome', 'probe-baseline']);
  assert.equal(bareJson.plan.lockProtocol.paths.explicit, false);
  assert.deepEqual(bareJson.plan.lockProtocol.paths, { explicit: false, teamDir: null, lockPath: null, slotsDir: null });

  // --help returns 0, prints usage only, writes nothing.
  const help = await runRunnerCliInProcess(['--help'], { cwd: root });
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.equal(help.stdout.includes('usage: node tools/m1/formal-window-run.mjs'), true);
  assert.equal(help.stdout.includes('--allow-reports-write'), true);
  assert.equal(help.stdout.includes('退出码：0=dry-run 计划有效'), true);

  // Spawned real process exit codes for missing / empty driver modules.
  const spawnMissing = spawnNode(RUNNER_PATH, ['--drivers-module', missingModule], { cwd: root });
  assert.equal(spawnMissing.status, 2, spawnMissing.stderr);
  assert.equal(spawnMissing.stdout, '');
  assert.equal(spawnMissing.stderr.includes('无法加载驱动模块'), true);
  const spawnEmpty = spawnNode(RUNNER_PATH, ['--drivers-module', emptyModule], { cwd: root });
  assert.equal(spawnEmpty.status, 2, spawnEmpty.stderr);
  assert.equal(spawnEmpty.stdout, '');
  assert.equal(spawnEmpty.stderr.includes('驱动模块输出非法'), true);
  const spawnBlankTeam = spawnNode(RUNNER_PATH, ['--team-dir', ''], { cwd: root });
  assert.equal(spawnBlankTeam.status, 2, spawnBlankTeam.stderr);
  assert.equal(parseStdoutJson(spawnBlankTeam.stdout, 'spawn blank teamDir').plan.ok, false);

  // Zero writes: temp root only holds the fixture modules; no team dir/lock.
  assert.deepEqual(fs.readdirSync(root).sort(), expectedRootEntries);
  assert.equal(fs.existsSync(path.join(root, 'team')), false);
  assert.equal(fs.existsSync(path.join(root, 'chrome.lock')), false);
});

// ---------------------------------------------------------------------------
// 10. Static pure-Node / LF constraints (runner + preflight CLI + this file)
// ---------------------------------------------------------------------------

test('m402: runner 与 outerMeta 预检 CLI 纯 Node 静态约束（无浏览器/无子进程/预检只读）且新测试文件单文件 LF', () => {
  const runnerSource = fs.readFileSync(RUNNER_PATH, 'utf8');
  const preflightSource = fs.readFileSync(PREFLIGHT_CLI_PATH, 'utf8');
  const runnerCode = runnerSource.replace(/^\s*\/\/.*$/gm, '');
  const preflightCode = preflightSource.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

  for (const [label, code] of [['runner', runnerCode], ['preflight CLI', preflightCode]]) {
    assert.equal(/\bfrom\s+['"]node:child_process['"]/.test(code), false, `${label}: 不得 import node:child_process`);
    assert.equal(/\b(child_process|playwright|puppeteer|chromium|webdriver)\b/.test(code), false, `${label}: 不得引用浏览器自动化`);
    assert.equal(/\beval\s*\(|\bnew\s+Function\s*\(/.test(code), false, `${label}: 不得使用 eval/new Function`);
  }
  // check-outermeta is a read-only validator: no filesystem writes/mutations.
  assert.equal(/\.(writeFileSync|writeFile|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync|createWriteStream)\s*\(/.test(preflightCode), false);
  assert.equal(preflightSource.includes('禁止') || preflightSource.includes('never writes files'), true);

  // This test file itself must be LF-only and newline-terminated.
  const selfPath = fileURLToPath(import.meta.url);
  const selfSource = fs.readFileSync(selfPath, 'utf8');
  assert.equal(selfSource.includes('\r'), false, '新测试文件必须为 LF（禁止 CRLF）');
  assert.equal(selfSource.endsWith('\n'), true);
  assert.equal(runnerSource.includes('\r'), false, 'runner 源文件必须为 LF');
  assert.equal(preflightSource.includes('\r'), false, 'check-outermeta 源文件必须为 LF');
});
