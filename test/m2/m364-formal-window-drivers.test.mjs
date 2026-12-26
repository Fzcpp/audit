// M364 tests: M2 formal window default driver bindings (pure Node, fake arm deps).
//
// Every fixture here is a SYNTHETIC test fixture: no Chrome/Playwright process
// is launched, no reports/ or out/ file is written (except a temp outerMeta
// JSON under os.tmpdir() that is removed in t.after), no lock/slot is touched
// and no hard-gate threshold is relaxed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION,
  M2_FORMAL_WINDOW_DRIVERS_KIND,
  M2_FORMAL_WINDOW_DRIVER_NAMES,
  M2_FORMAL_WINDOW_DRIVERS,
  M2FormalWindowDriverError,
  createM2FormalWindowDrivers,
} from '../../tools/m2/formal-window-drivers.mjs';
import {
  M2_WINDOW_DRIVER_NAMES,
  M2_WINDOW_DRIVER_PHASE_MAP,
  buildM2WindowPlan,
  runM2FormalWindow,
} from '../../tools/m2/formal-window-orchestrator.mjs';
import {
  buildAuditBundleBinding,
  sha256Hex,
} from '../../tools/m2/audit-bundle-binding.mjs';
import {
  COLD_DECK_MIN_PER_ARM,
  expectedColdDeckOrder,
} from '../../tools/m2/cold-deck-timing.mjs';
import {
  M2_FORMAL_GAMES,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  M2_FORMAL_REQUIRED_REGION,
  toM2FormalCircuitSection,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  M2_PAGEERROR_ALLOWED_ARMS,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  installUnhandledRejectionHookInPage,
  readUnhandledRejectionsInPage,
  whiteScreenProbeInPage,
} from '../../tools/m2/pageerror-collect.mjs';
import {
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
} from '../../src/runtime/fallback.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import {
  CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
  runCircuitDrillCore,
  readCircuitDrillReadbackRaw,
  invokeCircuitDrillInPage,
  readCircuitDrillReadbackInPage,
} from '../../tools/m2/circuit-drill-browser.mjs';
import {
  getSweepSteps,
} from '../../tools/m2/trajectories.mjs';
import * as fallbackModule from '../../src/runtime/fallback.mjs';
import * as metricsModule from '../../src/runtime/metrics.mjs';
import * as slotsUpdateModule from '../../src/runtime/slots-update.mjs';
import * as deltaProbeModule from '../../src/fallback-policy/circuit/delta-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const NINE = [...M2_FORMAL_GAMES];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(t, prefix = 'm364-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

async function expectDriverError(fn, code, driver) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof M2FormalWindowDriverError, `expected M2FormalWindowDriverError, got ${error && error.stack ? error.stack : String(error)}`);
  assert.equal(error.code, code, `error code mismatch: ${error.message}`);
  if (driver !== undefined) assert.equal(error.driver, driver, `error driver mismatch: ${error.message}`);
  assert.ok(error.message.startsWith(`[m2-driver:${code}]`), `message must carry structured prefix: ${error.message}`);
  return error;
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

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function sha256HexLocal(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// 1. Purity, exports and factory mapping
// ---------------------------------------------------------------------------

test('m364: module is pure Node binding (read-only fs only, no writes/browser/launch), LF-only, exports locked names', () => {
  const source = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'formal-window-drivers.mjs'), 'utf8');
  assert.equal(source.includes('\r'), false, 'must be LF-only');
  assert.equal(/\bwriteFile|\bappendFile|\bmkdir|\bcreateWriteStream|\brenameSync|\bunlinkSync|\bcopyFileSync/.test(source), false, 'must not write to disk');
  assert.equal(/\bchild_process\b|\bnode:http\b|\bnode:https\b|\bprocess\.exit\b|\bprocess\.env\b/.test(source), false, 'must not spawn/exit/read env');
  assert.equal(/\.launch\s*\(/.test(source), false, 'must not call chromium.launch directly');
  assert.equal(/chrome\.lock/.test(source), false, 'must not touch chrome.lock');
  const nodeImports = [...source.matchAll(/from\s+['"](node:[^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(nodeImports, ['node:fs'], 'only read-only node:fs import allowed');
  assert.ok(/import\s*\{\s*readFileSync\s*\}\s*from\s*'node:fs'/.test(source), 'node:fs import must be readFileSync only');

  assert.equal(M2_FORMAL_WINDOW_DRIVERS_SCHEMA_VERSION, 'audit-m2-formal-window-drivers/1');
  assert.equal(M2_FORMAL_WINDOW_DRIVERS_KIND, 'audit-m2-formal-window-drivers');
  assert.deepEqual([...M2_FORMAL_WINDOW_DRIVER_NAMES], [...M2_WINDOW_DRIVER_NAMES]);
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.driverNames, M2_WINDOW_DRIVER_NAMES);
  assert.deepEqual(M2_FORMAL_WINDOW_DRIVERS.driverPhaseMap, M2_WINDOW_DRIVER_PHASE_MAP);
  assert.deepEqual([...M2_FORMAL_WINDOW_DRIVERS.games], NINE);
});

test('m364: createM2FormalWindowDrivers() returns EXACTLY the six M360 drivers and M360 plan reports ready without invoking anything', () => {
  const drivers = createM2FormalWindowDrivers({});
  assert.equal(Object.isFrozen(drivers), true);
  assert.deepEqual(Object.keys(drivers), [...M2_WINDOW_DRIVER_NAMES]);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(typeof drivers[name], 'function');
  assert.equal(Array.isArray(drivers), false);
  const plan = buildM2WindowPlan({ drivers, windowId: 'win-m364-dry' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.drivers.missing, []);
  for (const name of M2_WINDOW_DRIVER_NAMES) assert.equal(plan.drivers.provided[name], true);
  assert.deepEqual(plan.drivers.required, [...M2_WINDOW_DRIVER_NAMES]);
  assert.equal(plan.errors.some((e) => e.code === 'unexpected-driver'), false);
});

test('m364: factory does not touch the filesystem or arm modules at creation time (outerMeta path is read only when invoked)', async () => {
  const missingPath = path.join(os.tmpdir(), `m364-does-not-exist-${process.pid}-${Date.now()}.json`);
  const drivers = createM2FormalWindowDrivers({ outerMetaPath: missingPath });
  assert.equal(Object.keys(drivers).length, 6);
  const err = await expectDriverError(() => drivers.readOuterMeta({}), 'outer-meta-read-failed', 'readOuterMeta');
  assert.match(err.message, /does-not-exist/);
  // dry-run via runM2FormalWindow never calls drivers (even with a broken source path)
  const dry = await runM2FormalWindow({ drivers });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.executed, false);
  assert.equal(dry.ok, true);
  assert.equal(dry.overallPass, false);
});

test('m364: factory rejects malformed deps fail-closed (unknown/snake keys, bad section types, conflicting outerMeta sources)', async () => {
  const cases = [
    [null, /普通对象/],
    [[], /普通对象/],
    ['deps', /普通对象/],
    [new Map(), /普通对象/],
    [{ unknown: {} }, /未知 deps 字段 unknown/],
    [{ prepare_window: {} }, /未知 deps 字段 prepare_window/],
    [{ prepare: 'nope' }, /deps\.prepare 必须为普通对象/],
    [{ coldDeck: [] }, /deps\.coldDeck 必须为普通对象/],
    [{ dualRun: null }, /deps\.dualRun 必须为普通对象/],
    [{ pageErrorSweep: 1 }, /deps\.pageErrorSweep 必须为普通对象/],
    [{ circuitDrill: 'x' }, /deps\.circuitDrill 必须为普通对象/],
    [{ outerMeta: 42 }, /deps\.outerMeta 必须为 raw outerMeta 普通对象或 JSON 文件路径字符串/],
    [{ outerMeta: '' }, /deps\.outerMeta 路径字符串不能为空/],
    [{ outerMeta: () => ({}) }, /deps\.outerMeta 必须为/],
    [{ outerMetaPath: '' }, /deps\.outerMetaPath 必须为非空 JSON 文件路径字符串/],
    [{ outerMeta: { a: 1 }, outerMetaPath: 'x.json' }, /只能提供其一/],
    [{ outerMeta: [] }, /deps\.outerMeta 必须为/],
  ];
  for (const [deps, re] of cases) {
    const err = await expectDriverError(() => createM2FormalWindowDrivers(deps), 'invalid-deps', 'createM2FormalWindowDrivers');
    assert.match(err.message, re, `deps=${JSON.stringify(deps)}`);
  }
  // throwing getter on deps key and symbol key reject structurally
  const hostile = {};
  Object.defineProperty(hostile, 'prepare', { enumerable: true, configurable: true, get() { throw new Error('deps getter boom'); } });
  const errGetter = await expectDriverError(() => createM2FormalWindowDrivers(hostile), 'invalid-deps', 'createM2FormalWindowDrivers');
  assert.match(errGetter.message, /deps getter boom/);
  const withSymbol = {};
  withSymbol[Symbol('x')] = 1;
  await expectDriverError(() => createM2FormalWindowDrivers(withSymbol), 'invalid-deps', 'createM2FormalWindowDrivers');
});

test('m364: every driver fails closed with structured missing-dependency when its deps section is absent; creation stays safe', async () => {
  const drivers = createM2FormalWindowDrivers({});
  await expectDriverError(() => drivers.prepareWindow({}), 'missing-dependency', 'prepareWindow');
  await expectDriverError(() => drivers.runColdDeckArm({}), 'missing-dependency', 'runColdDeckArm');
  await expectDriverError(() => drivers.runOptinDual({}), 'missing-dependency', 'runOptinDual');
  await expectDriverError(() => drivers.runPageErrorSweep({}), 'missing-dependency', 'runPageErrorSweep');
  await expectDriverError(() => drivers.runCircuitDrill({}), 'missing-dependency', 'runCircuitDrill');
  await expectDriverError(() => drivers.readOuterMeta({}), 'missing-dependency', 'readOuterMeta');
});

// ---------------------------------------------------------------------------
// 2. prepareWindow -> M359 audit-bundle-binding + disclosure schema constants
// ---------------------------------------------------------------------------

const BUNDLE_FILES = Object.freeze({
  'compat/typora-compat.js': '/* synthetic compat fixture (m364) */ globalThis.__compat = 1;',
  'runtime/typora-runtime.js': '/* synthetic runtime fixture (m364) */ globalThis.__runtime = 1;',
});
const BUNDLE_ROLES = Object.freeze({ runtime: 'runtime/typora-runtime.js', compat: 'compat/typora-compat.js' });
const BUNDLE_INPUT = Object.freeze({ files: BUNDLE_FILES, roles: BUNDLE_ROLES });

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
    ...overrides,
  };
}

function expectedBundleBindingHashes() {
  const files = Object.keys(BUNDLE_FILES).sort().map((p) => [
    p,
    Buffer.byteLength(BUNDLE_FILES[p], 'utf8'),
    sha256HexLocal(BUNDLE_FILES[p]),
  ]);
  const canonical = JSON.stringify({
    schemaVersion: 'm2-audit-bundle-binding/1',
    algorithm: 'sha256',
    files,
  });
  const bundleSha256 = sha256HexLocal(canonical);
  const runtimeSha256 = sha256HexLocal(BUNDLE_FILES[BUNDLE_ROLES.runtime]);
  const compatSha256 = sha256HexLocal(BUNDLE_FILES[BUNDLE_ROLES.compat]);
  return { bundleSha256, runtimeSha256, compatSha256 };
}

test('m364: prepareWindow delegates to real M359 hashing and binds env.bundles + evidenceLayers + schema disclosure', async () => {
  const host = makeHostEnvironment();
  const drivers = createM2FormalWindowDrivers({
    prepare: {
      bundle: BUNDLE_INPUT,
      environment: host,
      tierCounts: { slotPatch: 1, componentLocal: 2, domFallback: 3, pinnedL3: 4 },
    },
  });
  const result = await drivers.prepareWindow({ windowId: 'win-m364' });
  assertDeepFrozen(result);
  assert.deepEqual(Object.keys(result).sort(), ['disclosure', 'environment', 'evidenceLayers', 'tierCounts']);

  const expected = expectedBundleBindingHashes();
  assert.equal(result.environment.bundles.runtimeSha256, expected.runtimeSha256);
  assert.equal(result.environment.bundles.compatSha256, expected.compatSha256);
  assert.equal(Object.keys(result.environment.bundles).length, 2);
  assert.equal(sha256Hex(BUNDLE_FILES[BUNDLE_ROLES.runtime]), expected.runtimeSha256);

  // Evidence layers come from the real M359 binding (measured entry embeds the
  // independently recomputed bundle fingerprint; pending readback is disclosed
  // as unverified, never silently dropped).
  assert.deepEqual(Object.keys(result.evidenceLayers).sort(), ['estimatedOrInference', 'measured', 'unverified']);
  assert.equal(result.evidenceLayers.measured.length, 1);
  assert.ok(result.evidenceLayers.measured[0].includes(`bundleSha256=${expected.bundleSha256}`));
  assert.ok(result.evidenceLayers.measured[0].includes(`runtimeSha256=${expected.runtimeSha256}`));
  assert.ok(result.evidenceLayers.measured[0].includes('markerReadback=pending-readback'));
  assert.equal(result.evidenceLayers.estimatedOrInference.length, 0);
  assert.equal(result.evidenceLayers.unverified.length, 1);

  // Canonical ruled disclosure is derived from the schema single source.
  assert.equal(result.disclosure.ignoreRects, false);
  assert.deepEqual(result.disclosure.regions, [{
    gameId: M2_FORMAL_REQUIRED_REGION.gameId,
    selector: M2_FORMAL_REQUIRED_REGION.selector,
    scope: M2_FORMAL_REQUIRED_REGION.scope,
  }]);
  assert.deepEqual(result.disclosure.liveFields, M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => ({ probe: f.probe, field: f.field })));
  assert.deepEqual(result.tierCounts, { slotPatch: 1, componentLocal: 2, domFallback: 3, pinnedL3: 4 });

  // Host input is not mutated and the result holds independent copies.
  assert.equal(Object.prototype.hasOwnProperty.call(host, 'bundles'), false);
  assert.notEqual(result.environment, host);
  // Calling again yields the same deterministic values (fresh objects).
  const again = await drivers.prepareWindow({});
  assert.deepEqual(again.environment, result.environment);
  assert.notEqual(again.environment, result.environment);
  // Mutating the caller's host object after the calls cannot alter returned copies.
  host.chrome.version = '140.0.7339.16';
  assert.equal(result.environment.chrome.version, '159.0.8154.113');
  assert.equal(again.environment.chrome.version, '159.0.8154.113');
});

test('m364: prepareWindow accepts a host environment provider and matching pre-bound bundles', async () => {
  let calls = 0;
  const expected = expectedBundleBindingHashes();
  const hostWithBundles = makeHostEnvironment({
    bundles: { runtimeSha256: expected.runtimeSha256, compatSha256: expected.compatSha256 },
  });
  const drivers = createM2FormalWindowDrivers({
    prepare: {
      bundle: BUNDLE_INPUT,
      environment: async (ctx) => { calls += 1; assert.equal(ctx.windowId, 'win-provider'); return hostWithBundles; },
    },
  });
  const result = await drivers.prepareWindow({ windowId: 'win-provider' });
  assert.equal(calls, 1);
  assert.deepEqual(result.environment.bundles, { runtimeSha256: expected.runtimeSha256, compatSha256: expected.compatSha256 });
  assert.deepEqual(Object.keys(result).sort(), ['disclosure', 'environment', 'evidenceLayers']);
});

test('m364: prepareWindow verifies an injected in-page marker readback via M359 composeAuditBundleEvidence (mismatch rejects)', async () => {
  const built = buildAuditBundleBinding(BUNDLE_INPUT);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  const marker = cloneJson(built.binding.marker);
  const drivers = createM2FormalWindowDrivers({
    prepare: {
      bundle: BUNDLE_INPUT,
      readback: { present: true, error: null, marker },
      environment: makeHostEnvironment(),
    },
  });
  const verified = await drivers.prepareWindow({});
  assert.equal(verified.evidenceLayers.unverified.length, 0);
  assert.ok(verified.evidenceLayers.measured[0].includes('markerReadback=ok'));

  // Mutation: stale/mismatched marker must fail closed, not be silently accepted.
  const staleMarker = cloneJson(marker);
  staleMarker.bundleSha256 = 'f'.repeat(64);
  const staleDrivers = createM2FormalWindowDrivers({
    prepare: {
      bundle: BUNDLE_INPUT,
      readback: { present: true, error: null, marker: staleMarker },
      environment: makeHostEnvironment(),
    },
  });
  const err = await expectDriverError(() => staleDrivers.prepareWindow({}), 'prepare-bundle-marker-rejected', 'prepareWindow');
  assert.equal(err.details.status, 'mismatch');
  assert.ok(err.details.problems.includes('bundleSha256-mismatch'));
});

test('m364: prepareWindow fails closed on missing/invalid bundle, roles, environment, disclosure, tierCounts and hostile getters', async () => {
  await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { environment: makeHostEnvironment() } }).prepareWindow({}),
    'missing-dependency',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { bundle: { files: {} }, environment: makeHostEnvironment() } }).prepareWindow({}),
    'prepare-bundle-binding-failed',
    'prepareWindow',
  );
  // roles absent -> env.bundles cannot be bound; reject instead of fabricating null
  const noRoles = await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { bundle: { files: BUNDLE_FILES }, environment: makeHostEnvironment() } }).prepareWindow({}),
    'prepare-bundle-roles-missing',
    'prepareWindow',
  );
  assert.match(noRoles.message, /roles/);
  await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { bundle: BUNDLE_INPUT } }).prepareWindow({}),
    'missing-dependency',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { bundle: BUNDLE_INPUT, environment: { ...makeHostEnvironment(), gpu: undefined } } }).prepareWindow({}),
    'prepare-environment-invalid',
    'prepareWindow',
  );
  const incomplete = await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: (() => { const e = makeHostEnvironment(); delete e.gpu; return e; })() },
    }).prepareWindow({}),
    'prepare-environment-incomplete',
    'prepareWindow',
  );
  assert.deepEqual(incomplete.details.missing, ['gpu']);
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: makeHostEnvironment({ windowValid: true }) },
    }).prepareWindow({}),
    'prepare-environment-forbidden-field',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: makeHostEnvironment({ bundles: { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) } }) },
    }).prepareWindow({}),
    'prepare-environment-bundle-conflict',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: async () => { throw new Error('host probe exploded'); } },
    }).prepareWindow({}),
    'prepare-environment-provider-threw',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: makeHostEnvironment(), disclosure: { ignoreRects: false } },
    }).prepareWindow({}),
    'prepare-disclosure-incomplete',
    'prepareWindow',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      prepare: { bundle: BUNDLE_INPUT, environment: makeHostEnvironment(), tierCounts: new Map() },
    }).prepareWindow({}),
    'prepare-tier-counts-invalid',
    'prepareWindow',
  );
  // hostile getter on environment field becomes structured failure (never thrown raw)
  const hostileEnv = makeHostEnvironment();
  Object.defineProperty(hostileEnv, 'chrome', { enumerable: true, configurable: true, get() { throw new Error('env getter boom'); } });
  const errGetter = await expectDriverError(
    () => createM2FormalWindowDrivers({ prepare: { bundle: BUNDLE_INPUT, environment: hostileEnv } }).prepareWindow({}),
    'prepare-environment-invalid',
    'prepareWindow',
  );
  assert.ok(errGetter.details.errors.some((e) => e.code === 'unreadable-field' && e.path === '$.chrome'));
  // custom disclosure is snapshotted as an independent frozen copy
  const customDisclosure = {
    ignoreRects: false,
    regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree', label: 'floater pool', reason: 'ADR-024' }],
    liveFields: [{ probe: 'battleState', field: 'timerText' }, { probe: 'hudState', field: 'timeText' }],
  };
  const customDrivers = createM2FormalWindowDrivers({
    prepare: { bundle: BUNDLE_INPUT, environment: makeHostEnvironment(), disclosure: customDisclosure },
  });
  const withCustom = await customDrivers.prepareWindow({});
  assert.deepEqual(withCustom.disclosure, customDisclosure);
  customDisclosure.regions[0].scope = 'tampered';
  assert.equal(withCustom.disclosure.regions[0].scope, 'child-subtree');
  assertDeepFrozen(withCustom);
});

// ---------------------------------------------------------------------------
// 3. runColdDeckArm -> M344 buildColdDeckRunPlan + createColdDeckBrowserDriver
// ---------------------------------------------------------------------------

test('m364: runColdDeckArm delegates to real M344 plan + browser driver, forwards steps to newContext/measure and closes contexts', async () => {
  const calls = { steps: [], measures: [], closed: [], newContextOpts: [] };
  const newContext = async (step) => {
    calls.steps.push(cloneJson(step));
    const id = calls.steps.length;
    return {
      id,
      async close() { calls.closed.push(id); },
    };
  };
  const measure = async (context, step) => {
    calls.measures.push({ contextId: context.id, step: cloneJson(step) });
    return {
      sampleId: `sample-${step.seq}`,
      peak: { frameMs: step.arm === 'audit' ? 12 : 9 },
      syncMs: 3,
      rowT: 80,
      wallToSettled: step.arm === 'audit' ? 35 : 30,
      assertOk: true,
      targetVisibleEnd: true,
      settled: true,
      cappedOut: false,
      loadPct: 10,
      excluded: false,
    };
  };
  const approvals = { frameMs: { approvedBy: 'chief', decisionRef: 'DECISIONS#1' } };
  const drivers = createM2FormalWindowDrivers({ coldDeck: { newContext, measure, approvals } });
  const result = await drivers.runColdDeckArm({ windowId: 'win-m364' });
  assertDeepFrozen(result);
  assert.deepEqual(Object.keys(result).sort(), ['approvals', 'samples']);
  assert.deepEqual(result.approvals, approvals);

  const expectedOrder = expectedColdDeckOrder(COLD_DECK_MIN_PER_ARM * 2);
  assert.equal(calls.steps.length, COLD_DECK_MIN_PER_ARM * 2);
  assert.deepEqual(calls.steps.map((s) => s.arm), expectedOrder);
  assert.deepEqual(calls.steps.map((s) => s.seq), expectedOrder.map((_, i) => i));
  assert.deepEqual(calls.steps.map((s) => s.pairIndex), expectedOrder.map((_, i) => Math.floor(i / 2)));
  for (const step of calls.steps) {
    assert.equal(step.block, 'cold-deck');
    assert.equal(step.clickSel, '[data-action="play"]');
    assert.equal(step.targetSel, '#screen-deck');
    assert.equal(step.freshContext, true);
  }
  assert.equal(calls.closed.length, COLD_DECK_MIN_PER_ARM * 2, 'every context must be closed by M344 driver');
  assert.equal(calls.measures.length, COLD_DECK_MIN_PER_ARM * 2);
  assert.deepEqual(calls.measures.map((m) => m.step.arm), expectedOrder);
  assert.equal(result.samples.length, COLD_DECK_MIN_PER_ARM * 2);
  for (let i = 0; i < result.samples.length; i += 1) {
    assert.equal(result.samples[i].arm, expectedOrder[i]);
    assert.equal(result.samples[i].pairIndex, Math.floor(i / 2));
    assert.equal(result.samples[i].runOrder, i);
    assert.equal(result.samples[i].block, 'cold-deck');
  }
  assert.equal(result.samples[0].peak.frameMs, 12);
});

test('m364: runColdDeckArm respects a larger pairs option and computes ABBA order through M344', async () => {
  let contexts = 0;
  const stepsSeen = [];
  const drivers = createM2FormalWindowDrivers({
    coldDeck: {
      pairs: COLD_DECK_MIN_PER_ARM + 2,
      newContext: async (step) => { contexts += 1; stepsSeen.push(step.arm); return { async close() {} }; },
      measure: async (_ctx, step) => ({ sampleId: `s-${step.seq}`, peak: { frameMs: 10 }, syncMs: 1, rowT: 50, wallToSettled: 22, assertOk: true, targetVisibleEnd: true, settled: true, cappedOut: false, loadPct: 5, excluded: false }),
    },
  });
  const result = await drivers.runColdDeckArm({});
  assert.equal(contexts, (COLD_DECK_MIN_PER_ARM + 2) * 2);
  assert.deepEqual(stepsSeen, expectedColdDeckOrder((COLD_DECK_MIN_PER_ARM + 2) * 2));
  assert.equal(result.samples.length, (COLD_DECK_MIN_PER_ARM + 2) * 2);
  assert.equal(Object.prototype.hasOwnProperty.call(result, 'approvals'), false);
});

test('m364: runColdDeckArm fails closed on missing deps, invalid pairs/approvals, thrown measure and non-JSON records', async () => {
  await expectDriverError(
    () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}) } }).runColdDeckArm({}),
    'missing-dependency',
    'runColdDeckArm',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}), measure: async () => ({}), pairs: COLD_DECK_MIN_PER_ARM - 1 } }).runColdDeckArm({}),
    'invalid-option',
    'runColdDeckArm',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}), measure: async () => ({}), pairs: 8.5 } }).runColdDeckArm({}),
    'invalid-option',
    'runColdDeckArm',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}), measure: async () => ({}), approvals: [] } }).runColdDeckArm({}),
    'invalid-option',
    'runColdDeckArm',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}), measure: async () => ({}), thresholds: { frameMs: { target: 99 } } } }).runColdDeckArm({}),
    'threshold-override-rejected',
    'runColdDeckArm',
  );
  // measure throws: context still closed, structured error
  let closed = 0;
  const throwingMeasure = await expectDriverError(
    () => createM2FormalWindowDrivers({
      coldDeck: {
        newContext: async () => ({ async close() { closed += 1; } }),
        measure: async () => { throw new Error('measure boom'); },
      },
    }).runColdDeckArm({}),
    'cold-deck-driver-threw',
    'runColdDeckArm',
  );
  assert.match(throwingMeasure.message, /measure boom/);
  assert.equal(closed, 1, 'M344 driver closes the context in finally even when measure throws');

  // non-JSON record (NaN frameMs) must fail closed, not leak NaN to M360
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      coldDeck: {
        newContext: async () => ({ async close() {} }),
        measure: async (_ctx, step) => ({ sampleId: step.seq, peak: { frameMs: Number.NaN } }),
      },
    }).runColdDeckArm({}),
    'invalid-output',
    'runColdDeckArm',
  );
  // undefined field in record also rejects (strict JSON snapshot)
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      coldDeck: {
        newContext: async () => ({ async close() {} }),
        measure: async (_ctx, step) => ({ sampleId: step.seq, wallToSettled: undefined }),
      },
    }).runColdDeckArm({}),
    'invalid-output',
    'runColdDeckArm',
  );
  // getter that throws on a record field rejects structurally (M344 spreads the
  // record inside runPlan, so the throw surfaces as cold-deck-driver-threw)
  const getterErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      coldDeck: {
        newContext: async () => ({ async close() {} }),
        measure: async () => {
          const rec = { sampleId: 'x' };
          Object.defineProperty(rec, 'peak', { enumerable: true, configurable: true, get() { throw new Error('record getter boom'); } });
          return rec;
        },
      },
    }).runColdDeckArm({}),
    'cold-deck-driver-threw',
    'runColdDeckArm',
  );
  assert.match(getterErr.message, /record getter boom/);
});

// ---------------------------------------------------------------------------
// 4. runOptinDual -> M343 runLocalDualRun
// ---------------------------------------------------------------------------

function makeRunReport(overrides = {}) {
  return {
    schemaVersion: 'm2-optin-local-dual-run/1',
    mission: 'M343',
    status: 'completed',
    ok: true,
    games: ['clash-royale', 'boxhead'],
    p0: {
      schemaVersion: 'm2-dom-p0-optin/1',
      ok: true,
      games: ['clash-royale', 'boxhead'],
    },
    ...overrides,
  };
}

test('m364: runOptinDual forwards options/context to the injected runner and returns a frozen independent report copy', async () => {
  const seen = { calls: 0, options: null, ctx: null };
  const fakeBrowser = { newContext: async () => ({}) };
  const buildBundle = async () => '/*bundle*/';
  const report = makeRunReport();
  const runner = async (options, ctx) => {
    seen.calls += 1;
    seen.options = options;
    seen.ctx = ctx;
    return report;
  };
  const ctx = { windowId: 'win-m364', games: { preferred: ['clash-royale', 'boxhead'], sweep: NINE } };
  const drivers = createM2FormalWindowDrivers({
    dualRun: {
      runner,
      outDir: 'out/m364-test',
      bundleScript: BUNDLE_FILES['runtime/typora-runtime.js'],
      buildBundle,
      browser: fakeBrowser,
      seed: 1592594996,
      stepTimeoutMs: 12345,
    },
  });
  const result = await drivers.runOptinDual(ctx);
  assertDeepFrozen(result);
  assert.equal(seen.calls, 1);
  assert.equal(seen.ctx, ctx);
  assert.equal(seen.options.browser, fakeBrowser);
  assert.equal(seen.options.buildBundle, buildBundle);
  assert.equal(seen.options.outDir, 'out/m364-test');
  assert.equal(seen.options.seed, 1592594996);
  assert.equal(seen.options.stepTimeoutMs, 12345);
  assert.deepEqual(seen.options.games, ['clash-royale', 'boxhead'], 'games default from M360 ctx.games.preferred');
  assert.equal(Object.prototype.hasOwnProperty.call(seen.options, 'runner'), false);
  assert.deepEqual(result, report);
  assert.notEqual(result, report);
  report.p0.ok = false;
  assert.equal(result.p0.ok, true, 'returned report is an independent snapshot');
});

test('m364: runOptinDual explicit games override is forwarded; real M343 pending-integration fails closed without launching Chrome', async () => {
  let seenOptions = null;
  const drivers = createM2FormalWindowDrivers({
    dualRun: {
      runner: async (options) => { seenOptions = options; return makeRunReport(); },
      games: ['boxhead'],
    },
  });
  await drivers.runOptinDual({ games: { preferred: ['clash-royale', 'boxhead'] } });
  assert.deepEqual(seenOptions.games, ['boxhead']);

  // Default runner is the REAL M343 runLocalDualRun: without a bundle it returns
  // status 'pending-integration', ok=false and never launches Chrome/slot.
  const realDrivers = createM2FormalWindowDrivers({ dualRun: { games: ['clash-royale', 'boxhead'] } });
  const err = await expectDriverError(() => realDrivers.runOptinDual({}), 'optin-dual-not-completed', 'runOptinDual');
  assert.equal(err.details.status, 'pending-integration');
  assert.match(err.message, /pending-integration/);
});

test('m364: runOptinDual fails closed on schema/status/ok/p0 shape violations, runner throws and option violations', async () => {
  const withRunner = (runner) => createM2FormalWindowDrivers({ dualRun: { runner } });
  await expectDriverError(() => withRunner(async () => makeRunReport({ schemaVersion: 'wrong/1' })).runOptinDual({}), 'optin-dual-schema-unsupported', 'runOptinDual');
  const pending = await expectDriverError(
    () => withRunner(async () => makeRunReport({ status: 'pending-integration', ok: false, reason: 'no audit bundle supplied' })).runOptinDual({}),
    'optin-dual-not-completed',
    'runOptinDual',
  );
  assert.equal(pending.details.status, 'pending-integration');
  assert.match(pending.message, /no audit bundle supplied/);
  await expectDriverError(
    () => withRunner(async () => makeRunReport({ status: 'slot-unavailable', ok: false })).runOptinDual({}),
    'optin-dual-not-completed',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => makeRunReport({ ok: false })).runOptinDual({}),
    'optin-dual-not-ok',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => makeRunReport({ p0: null })).runOptinDual({}),
    'invalid-output',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => makeRunReport({ p0: { schemaVersion: 'other/1', ok: true } })).runOptinDual({}),
    'invalid-output',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => makeRunReport({ p0: { schemaVersion: 'm2-dom-p0-optin/1', ok: false } })).runOptinDual({}),
    'optin-dual-p0-not-ok',
    'runOptinDual',
  );
  const thrown = await expectDriverError(
    () => withRunner(async () => { throw new Error('M343 exploded'); }).runOptinDual({}),
    'optin-dual-driver-threw',
    'runOptinDual',
  );
  assert.match(thrown.message, /M343 exploded/);
  await expectDriverError(
    () => withRunner(async () => ({ ...makeRunReport(), extra: Number.NaN })).runOptinDual({}),
    'invalid-output',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => new (class RunReport {})()).runOptinDual({}),
    'invalid-output',
    'runOptinDual',
  );
  await expectDriverError(
    () => withRunner(async () => { const r = makeRunReport(); r.p0 = new Map(); return r; }).runOptinDual({}),
    'invalid-output',
    'runOptinDual',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ dualRun: { runner: 'not-a-function' } }).runOptinDual({}),
    'invalid-option',
    'runOptinDual',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ dualRun: { thresholds: { frameMs: 1 } } }).runOptinDual({}),
    'threshold-override-rejected',
    'runOptinDual',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ dualRun: { unknownOption: true } }).runOptinDual({}),
    'unexpected-option',
    'runOptinDual',
  );
});

// ---------------------------------------------------------------------------
// 5. runPageErrorSweep -> M356 collector + M349 builder pre-check
// ---------------------------------------------------------------------------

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

function whiteProbe() {
  return {
    readyState: 'complete',
    hasRoot: true,
    hasBody: true,
    bodyTextLength: 0,
    rootTextLength: 0,
    contentElementCount: 0,
  };
}

class FakeCollectorPage extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = config;
    this.evaluateCalls = [];
    this.addInitScriptCalls = [];
    this.rejections = [];
    this.probe = config.probe;
    this.gotos = [];
    this.waitForTimeouts = [];
    this.waitForSelectors = [];
    this.clicks = [];
    this.miniKeys = [];
    this.mouseMoves = [];
  }

  async addInitScript(fn) {
    this.addInitScriptCalls.push(fn);
  }

  async evaluate(fn) {
    this.evaluateCalls.push(fn && fn.name);
    if (fn === installUnhandledRejectionHookInPage) return { installed: true, already: false };
    if (fn === readUnhandledRejectionsInPage) {
      return { installed: true, events: this.rejections.map((item) => ({ ...item })) };
    }
    if (fn === whiteScreenProbeInPage) {
      if (typeof this.probe === 'function') return this.probe();
      return this.probe === undefined ? notWhiteProbe() : this.probe;
    }
    throw new Error(`fake page: unexpected evaluate ${fn && fn.name}`);
  }

  async goto(url, opts) {
    this.gotos.push({ url, opts });
    if (this.config.gotoThrows) throw new Error(this.config.gotoThrows);
  }

  async waitForTimeout(ms) {
    this.waitForTimeouts.push(ms);
  }

  async waitForSelector(selector, opts) {
    this.waitForSelectors.push({ selector, opts });
    if (this.config.waitForSelectorThrows) throw new Error(this.config.waitForSelectorThrows);
    return {};
  }

  locator(selector) {
    const page = this;
    const api = {
      selector,
      first() { return api; },
      async click(opts) {
        page.clicks.push({ selector, opts });
        if (page.config.clickThrows) throw new Error(page.config.clickThrows);
      },
      async hover(opts) {
        page.clicks.push({ selector, opts, hover: true });
      },
    };
    return api;
  }

  get keyboard() {
    const page = this;
    return {
      async press(key) {
        page.miniKeys.push(key);
      },
    };
  }

  get mouse() {
    const page = this;
    return {
      async move(x, y) {
        page.mouseMoves.push([x, y]);
      },
    };
  }
}

function createFakePageErrorWorld(config = {}) {
  const state = {
    config,
    contexts: [],
    pages: [],
    newContextCalls: [],
    closed: [],
  };
  const browser = {
    async newContext(opts) {
      state.newContextCalls.push(opts);
      if (config.newContextThrows) throw new Error(config.newContextThrows);
      const context = new EventEmitter();
      context.opts = opts;
      context.closed = false;
      context.pageConfig = typeof config.pageConfig === 'function'
        ? config.pageConfig(context, state)
        : (config.pageConfig || {});
      context.newPage = async () => {
        if (config.newPageThrows) throw new Error(config.newPageThrows);
        const page = new FakeCollectorPage(context.pageConfig);
        state.pages.push(page);
        if (typeof config.onPage === 'function') config.onPage(page, context, state);
        return page;
      };
      context.close = async () => {
        if (context.closed) return;
        context.closed = true;
        context.emit('close');
        state.closed.push(context);
        if (config.contextCloseThrows) throw new Error(config.contextCloseThrows);
      };
      state.contexts.push(context);
      return context;
    },
  };
  return { browser, state };
}

function makeCleanDriveResult() {
  return {
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    flowError: null,
    completedArm: true,
    expectedSteps: 1,
  };
}

function makeRawCleanTrace(gameId, arm, overrides = {}) {
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    flowError: null,
    completedArm: true,
    expectedSteps: 1,
    pageErrors: [],
    http404s: [],
    unhandledRejections: [],
    whiteScreens: [],
    crashes: [],
    ...overrides,
  };
}

test('m364: runPageErrorSweep drives all 9 games through M356 collector + real M349 pre-check and detaches/closes cleanly', async () => {
  const { browser, state } = createFakePageErrorWorld();
  const driveCalls = [];
  const drivePage = async (args) => {
    driveCalls.push({
      gameId: args.gameId,
      arm: args.arm,
      contextId: args.context && args.options ? args.context.opts.viewport.width : null,
      hasCollector: typeof args.collector.collect === 'function',
      optionGames: args.options.games.slice(),
      optionArms: args.options.arms.slice(),
      ctx: args.ctx,
    });
    return makeCleanDriveResult();
  };
  const ctx = { windowId: 'win-m364', games: { preferred: ['clash-royale', 'boxhead'], sweep: NINE } };
  const drivers = createM2FormalWindowDrivers({ pageErrorSweep: { browser, drivePage, log: () => {} } });
  const result = await drivers.runPageErrorSweep(ctx);
  assertDeepFrozen(result);
  assert.equal(result.schemaVersion, 'm2-pageerror-sweep/1');
  assert.equal(result.traces.length, NINE.length, 'default arms=[native] -> one native sweep per game');
  assert.deepEqual(result.traces.map((tr) => tr.gameId), NINE);
  assert.deepEqual(result.traces.map((tr) => tr.arm), NINE.map(() => 'native'));
  for (const trace of result.traces) {
    assert.deepEqual(trace.steps, makeCleanDriveResult().steps);
    assert.equal(trace.flowError, null);
    assert.equal(trace.completedArm, true);
    assert.equal(trace.expectedSteps, 1);
    assert.deepEqual(trace.pageErrors, []);
    assert.deepEqual(trace.http404s, []);
    assert.deepEqual(trace.unhandledRejections, []);
    assert.deepEqual(trace.whiteScreens, []);
    assert.deepEqual(trace.crashes, []);
  }
  assert.equal(state.newContextCalls.length, NINE.length);
  for (const opts of state.newContextCalls) {
    assert.deepEqual(opts, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  }
  assert.equal(state.contexts.length, NINE.length);
  assert.equal(state.contexts.every((c) => c.closed === true), true);
  assert.equal(state.pages.every((p) => p.listenerCount('pageerror') === 0 && p.listenerCount('response') === 0 && p.listenerCount('requestfailed') === 0 && p.listenerCount('crash') === 0), true, 'M356 collector must detach every listener');
  assert.equal(state.contexts.every((c) => c.listenerCount('close') === 0), true);
  assert.equal(driveCalls.length, NINE.length);
  assert.deepEqual(driveCalls.map((c) => c.gameId), NINE);
  assert.equal(driveCalls.every((c) => c.arm === 'native' && c.hasCollector && c.ctx === ctx), true);
  assert.equal(driveCalls.every((c) => c.optionGames.length === NINE.length && c.optionArms.join(',') === 'native'), true);
  // Real M349 builder accepts the returned envelope as-is.
  const built = buildM2PageErrorSection(result);
  assert.equal(built.ok, true, JSON.stringify(built.errors));
  assert.equal(built.section.allZero, true);
  assert.deepEqual(built.section.missingGames, []);
});

test('m364: runPageErrorSweep honors injected arms/drivePage, validates shape and fails closed on page errors / white screen / rejection', async () => {
  // Two arms via injected drivePage -> 18 traces, M349 still allZero.
  const worldTwo = createFakePageErrorWorld();
  const twoDrivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser: worldTwo.browser, drivePage: async () => makeCleanDriveResult(), arms: ['native', 'native-again'] },
  });
  const two = await twoDrivers.runPageErrorSweep({});
  assert.equal(two.traces.length, NINE.length * 2);
  assert.equal(worldTwo.state.newContextCalls.length, NINE.length * 2);
  assert.equal(buildM2PageErrorSection(two).section.allZero, true);
  assert.deepEqual([...M2_PAGEERROR_ALLOWED_ARMS].includes('bridge-guard'), true);

  // With injected drivePage a caller-selected allowed arm label is forwarded
  // (the caller owns the arm implementation); verify that path explicitly.
  const bgWorld = createFakePageErrorWorld();
  const bg = await createM2FormalWindowDrivers({
    pageErrorSweep: { browser: bgWorld.browser, drivePage: async () => makeCleanDriveResult(), arms: ['bridge-guard'] },
  }).runPageErrorSweep({});
  assert.equal(bg.traces.length, NINE.length);
  assert.equal(bg.traces.every((tr) => tr.gameId && tr.arm === 'bridge-guard'), true);
  assert.equal(buildM2PageErrorSection(bg).section.allZero, true);

  // Without drivePage, non-native arms are rejected before any context is created.
  const noDriveWorld = createFakePageErrorWorld();
  const armErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: noDriveWorld.browser, arms: ['native', 'bridge-guard'], serverUrl: 'http://127.0.0.1:1' },
    }).runPageErrorSweep({}),
    'pageerror-sweep-arm-unsupported-by-default',
    'runPageErrorSweep',
  );
  assert.match(armErr.message, /bridge-guard/);
  assert.equal(noDriveWorld.state.newContextCalls.length, 0);

  // pageerror event -> M349 sees non-zero -> structured not-green error
  const peWorld = createFakePageErrorWorld();
  const peErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: {
        browser: peWorld.browser,
        drivePage: async ({ page, gameId }) => {
          if (gameId === 'boxhead') page.emit('pageerror', new Error('boom'));
          return makeCleanDriveResult();
        },
      },
    }).runPageErrorSweep({}),
    'pageerror-sweep-not-green',
    'runPageErrorSweep',
  );
  assert.equal(peErr.details.pageErrorsTotal, 1);
  assert.equal(peWorld.state.contexts.every((c) => c.closed === true), true);
  assert.equal(peWorld.state.pages.every((p) => p.listenerCount('pageerror') === 0), true);

  // white screen probe -> whiteScreens event -> not-green
  const wsWorld = createFakePageErrorWorld({ pageConfig: () => ({ probe: whiteProbe() }) });
  const wsErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: wsWorld.browser, drivePage: async () => makeCleanDriveResult() },
    }).runPageErrorSweep({}),
    'pageerror-sweep-not-green',
    'runPageErrorSweep',
  );
  assert.equal(wsErr.details.whiteScreenCount, NINE.length);

  // unhandled rejection readout -> not-green
  const rejWorld = createFakePageErrorWorld();
  const rejErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: {
        browser: rejWorld.browser,
        drivePage: async ({ page }) => { page.rejections.push({ message: 'rejected!', name: 'Error' }); return makeCleanDriveResult(); },
      },
    }).runPageErrorSweep({}),
    'pageerror-sweep-not-green',
    'runPageErrorSweep',
  );
  assert.equal(rejErr.details.unhandledRejectionsTotal, NINE.length);

  // non-favicon 404 response event -> not-green
  const f404World = createFakePageErrorWorld();
  const f404Err = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: {
        browser: f404World.browser,
        drivePage: async ({ page }) => {
          page.emit('response', { status: () => 404, url: () => 'http://127.0.0.1/games/boxhead/missing.js' });
          return makeCleanDriveResult();
        },
      },
    }).runPageErrorSweep({}),
    'pageerror-sweep-not-green',
    'runPageErrorSweep',
  );
  assert.equal(f404Err.details.nonFavicon404Total, NINE.length);
});

test('m364: runPageErrorSweep fails closed on missing browser, bad games/arms, drivePage failures and malformed drive results', async () => {
  await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { drivePage: async () => makeCleanDriveResult() } }).runPageErrorSweep({}),
    'missing-dependency',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { browser: {}, drivePage: async () => makeCleanDriveResult() } }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
  // games missing one of nine -> reject before creating any context
  const missingWorld = createFakePageErrorWorld();
  const missingGamesErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: missingWorld.browser, drivePage: async () => makeCleanDriveResult(), games: NINE.slice(0, 8) },
    }).runPageErrorSweep({}),
    'pageerror-sweep-games-incomplete',
    'runPageErrorSweep',
  );
  assert.deepEqual(missingGamesErr.details.missing, [NINE[8]]);
  assert.equal(missingWorld.state.newContextCalls.length, 0);
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: createFakePageErrorWorld().browser, drivePage: async () => makeCleanDriveResult(), games: [...NINE.slice(0, 8), 'not-a-game'] },
    }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: createFakePageErrorWorld().browser, drivePage: async () => makeCleanDriveResult(), arms: ['nope'] },
    }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: createFakePageErrorWorld().browser, drivePage: async () => makeCleanDriveResult(), arms: [] },
    }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
  // default trajectory driver needs serverUrl unless drivePage is injected
  await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { browser: createFakePageErrorWorld().browser } }).runPageErrorSweep({}),
    'missing-dependency',
    'runPageErrorSweep',
  );
  // drivePage throws -> cleanup still runs
  const throwWorld = createFakePageErrorWorld();
  const throwErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: throwWorld.browser, drivePage: async () => { throw new Error('drivePage exploded'); } },
    }).runPageErrorSweep({}),
    'pageerror-sweep-driver-threw',
    'runPageErrorSweep',
  );
  assert.match(throwErr.message, /drivePage exploded/);
  assert.equal(throwWorld.state.contexts.every((c) => c.closed === true), true);
  assert.equal(throwWorld.state.pages.every((p) => p.listenerCount('pageerror') === 0), true);

  // malformed drive results
  const badResults = [
    [{ steps: [], flowError: null, completedArm: true }],
    [{ ...makeCleanDriveResult(), extra: 1 }],
    [{ ...makeCleanDriveResult(), completedArm: 'yes' }],
    [{ ...makeCleanDriveResult(), expectedSteps: -1 }],
    [{ ...makeCleanDriveResult(), steps: [{ index: 0, ok: Number.NaN }] }],
    [{ ...makeCleanDriveResult(), flowError: 7 }],
  ];
  for (const [bad] of badResults) {
    await expectDriverError(
      () => createM2FormalWindowDrivers({
        pageErrorSweep: { browser: createFakePageErrorWorld().browser, drivePage: async () => bad },
      }).runPageErrorSweep({}),
      'invalid-output',
      'runPageErrorSweep',
    );
  }
  // empty steps / failed step / flowError -> M349 marks game unmeasured -> incomplete
  const emptyWorld = createFakePageErrorWorld();
  const emptyErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: {
        browser: emptyWorld.browser,
        drivePage: async () => ({ steps: [], flowError: 'goto died', completedArm: false, expectedSteps: 5 }),
      },
    }).runPageErrorSweep({}),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.equal(emptyErr.details.missingGames.length, NINE.length);
  assert.equal(emptyWorld.state.contexts.every((c) => c.closed === true), true);
  // failed step (ok:false) -> incomplete
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: {
        browser: createFakePageErrorWorld().browser,
        drivePage: async () => ({ steps: [{ index: 0, name: 's0', action: 'click', ok: false }], flowError: null, completedArm: true, expectedSteps: 1 }),
      },
    }).runPageErrorSweep({}),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  // malformed context/page creation
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: createFakePageErrorWorld({ newContextThrows: 'ctx boom' }).browser, drivePage: async () => makeCleanDriveResult() },
    }).runPageErrorSweep({}),
    'pageerror-sweep-context-threw',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: { newContext: null }, drivePage: async () => makeCleanDriveResult() },
    }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
  // forbidden threshold option key rejects
  await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { browser: createFakePageErrorWorld().browser, thresholds: {} } }).runPageErrorSweep({}),
    'threshold-override-rejected',
    'runPageErrorSweep',
  );
});

test('m364: runPageErrorSweep runner override is delegated with resolved games/arms + ctx and still M349-validated', async () => {
  const seen = { calls: 0, input: null, ctx: null };
  const rawTraces = [];
  for (const gameId of NINE) rawTraces.push(makeRawCleanTrace(gameId, 'native'));
  const runner = async (input, ctx) => {
    seen.calls += 1;
    seen.input = input;
    seen.ctx = ctx;
    return rawTraces;
  };
  const ctx = { windowId: 'win-m364' };
  const drivers = createM2FormalWindowDrivers({ pageErrorSweep: { runner, maxEvents: 123, whiteScreen: { minTextChars: 2, minElementCount: 1 } } });
  const result = await drivers.runPageErrorSweep(ctx);
  assert.equal(seen.calls, 1);
  assert.equal(seen.ctx, ctx);
  assert.equal(seen.input.maxEvents, 123);
  assert.deepEqual(seen.input.games, NINE);
  assert.deepEqual(seen.input.arms, ['native']);
  assert.equal(seen.input.whiteScreen.minTextChars, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(seen.input, 'runner'), false);
  assert.equal(result.schemaVersion, 'm2-pageerror-sweep/1');
  assert.equal(result.traces.length, NINE.length);
  assertDeepFrozen(result);
  assert.equal(buildM2PageErrorSection(result).section.allZero, true);

  // partial M343-style traces (missing 4 channels) are honestly rejected as incomplete
  const partialRunner = async () => rawTraces.map((tr) => ({
    gameId: tr.gameId,
    arm: tr.arm,
    steps: tr.steps,
    pageErrors: tr.pageErrors,
  }));
  const partialErr = await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { runner: partialRunner } }).runPageErrorSweep({}),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.equal(partialErr.details.missingGames.length, NINE.length);
  // unsupported envelope schema and malformed envelopes reject
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { runner: async () => ({ schemaVersion: 'other/1', traces: rawTraces }) },
    }).runPageErrorSweep({}),
    'pageerror-sweep-invalid',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { runner: async () => ({ schemaVersion: 'm2-pageerror-sweep/1' }) },
    }).runPageErrorSweep({}),
    'invalid-output',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { runner: async () => 'nope' },
    }).runPageErrorSweep({}),
    'invalid-output',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { runner: async () => { throw new Error('runner boom'); } },
    }).runPageErrorSweep({}),
    'pageerror-sweep-driver-threw',
    'runPageErrorSweep',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ pageErrorSweep: { runner: 'nope' } }).runPageErrorSweep({}),
    'invalid-option',
    'runPageErrorSweep',
  );
});

test('m364: runPageErrorSweep default trajectory driver runs the real 9-game sweep-safe steps through a fake Playwright page without Chrome', async () => {
  const { browser, state } = createFakePageErrorWorld();
  const drivers = createM2FormalWindowDrivers({
    pageErrorSweep: { browser, serverUrl: 'http://127.0.0.1:4567', readyWaitMs: 0, stepTimeoutMs: 5000 },
  });
  const result = await drivers.runPageErrorSweep({ games: { sweep: NINE } });
  assert.equal(result.traces.length, NINE.length);
  assert.equal(state.contexts.every((c) => c.closed === true), true);
  for (let i = 0; i < NINE.length; i += 1) {
    const gameId = NINE[i];
    const trace = result.traces[i];
    // M385: default sweep driver now follows the M372 sweep-safe trajectories
    // (getSweepSteps). Expectations are not relaxed: all 9 games must still run
    // their full trajectory cleanly and pass the M349 allZero pre-check.
    const expectedSteps = getSweepSteps(gameId).length;
    assert.equal(trace.gameId, gameId);
    assert.equal(trace.arm, 'native');
    assert.equal(trace.flowError, null);
    assert.equal(trace.completedArm, true);
    assert.equal(trace.expectedSteps, expectedSteps);
    assert.equal(trace.steps.length, expectedSteps);
    assert.equal(trace.steps.every((s) => s.ok === true), true);
    assert.deepEqual(trace.steps.map((s) => s.name), getSweepSteps(gameId).map((s) => s.name));
    assert.equal(state.pages[i].gotos.length, 1);
    assert.match(state.pages[i].gotos[0].url, new RegExp(`^http://127\\.0\\.0\\.1:4567/${gameId}/[^/]+$`));
  }
  assert.equal(buildM2PageErrorSection(result).section.allZero, true);
  // goto throw -> flowError / unmeasured -> structured incomplete (fail-closed)
  const failWorld = createFakePageErrorWorld({ pageConfig: { gotoThrows: 'navigation timeout' } });
  const gotoErr = await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: failWorld.browser, serverUrl: 'http://127.0.0.1:4567', readyWaitMs: 0 },
    }).runPageErrorSweep({}),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
  assert.equal(gotoErr.details.missingGames.length, NINE.length);
  assert.equal(failWorld.state.contexts.every((c) => c.closed === true), true);
  // a failed click step is recorded honestly and fails closed as incomplete
  const clickWorld = createFakePageErrorWorld({ pageConfig: { clickThrows: 'element not found' } });
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      pageErrorSweep: { browser: clickWorld.browser, serverUrl: 'http://127.0.0.1:4567', readyWaitMs: 0 },
    }).runPageErrorSweep({}),
    'pageerror-sweep-incomplete',
    'runPageErrorSweep',
  );
});

// ---------------------------------------------------------------------------
// 6. runCircuitDrill -> M340 node/window + M352 browser + M339 adapter
// ---------------------------------------------------------------------------

function makeBrowserArmResult(overrides = {}) {
  return {
    schemaVersion: 'circuit-drill/1',
    mode: 'browser',
    requested: true,
    status: 'driven',
    ok: true,
    reason: null,
    checks: [{ id: 'browser-driven', ok: true, detail: 'synthetic stub' }],
    ...overrides,
  };
}

test('m364: runCircuitDrill defaults to real M340 node+window drills with browser arm not-run (no Chrome launch) and M339 adapter accepts', async () => {
  const drivers = createM2FormalWindowDrivers({ circuitDrill: {} });
  const section = await drivers.runCircuitDrill({ windowId: 'win-m364' });
  assertDeepFrozen(section);
  assert.equal(section.schemaVersion, 'circuit-drill/1');
  assert.equal(section.summary.nodeOk, true);
  assert.equal(section.summary.windowOk, true);
  assert.equal(section.summary.browserRequested, false);
  assert.equal(section.summary.browserStatus, 'not-run');
  assert.equal(section.summary.browserOk, false);
  assert.equal(section.summary.overallOk, true);
  assert.equal(section.config.windowMs, L3_WINDOW_MS);
  assert.equal(section.config.pinThreshold, L3_PIN_THRESHOLD);
  assert.equal(section.browser.status, 'not-run');
  assert.equal(section.browser.requested, false);
  assert.ok(Array.isArray(section.checks) && section.checks.length > 0 && section.checks.every((c) => c.ok === true));
  const flat = toM2FormalCircuitSection(section);
  assert.ok(flat !== null, 'M339 adapter must accept the returned section');
  assert.equal(flat.windowMs, L3_WINDOW_MS);
  assert.equal(flat.pinThreshold, L3_PIN_THRESHOLD);
});

test('m364: runCircuitDrill browserDriver override receives forwarded options/ctx and its green result makes browserOk/overallOk true', async () => {
  const seen = { calls: 0, options: null, ctx: null };
  const ctx = { windowId: 'win-m364' };
  const browserDriver = async (options, passedCtx) => {
    seen.calls += 1;
    seen.options = options;
    seen.ctx = passedCtx;
    return makeBrowserArmResult();
  };
  const drivers = createM2FormalWindowDrivers({
    circuitDrill: {
      browserDriver,
      drillOptions: { forcedReasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT },
      timeoutMs: 12345,
      log: () => {},
    },
  });
  const section = await drivers.runCircuitDrill(ctx);
  assert.equal(seen.calls, 1);
  assert.equal(seen.ctx, ctx);
  assert.equal(Object.prototype.hasOwnProperty.call(seen.options, 'browserDriver'), false);
  assert.equal(seen.options.timeoutMs, 12345);
  assert.deepEqual(seen.options.drillOptions, { forcedReasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT });
  assert.equal(section.summary.browserRequested, true);
  assert.equal(section.summary.browserStatus, 'driven');
  assert.equal(section.summary.browserOk, true);
  assert.equal(section.summary.overallOk, true);
  assert.equal(section.browser.ok, true);
  assert.deepEqual(section.browser.checks, [{ id: 'browser-driven', ok: true, detail: 'synthetic stub' }]);
  assert.ok(toM2FormalCircuitSection(section) !== null);
  assertDeepFrozen(section);
});

test('m364: runCircuitDrill drivePage injection delegates to M340 runBrowserCircuitDrill and fails closed on red/not-requested/malformed browser results', async () => {
  let driveCalls = 0;
  const drivePage = async (args) => {
    driveCalls += 1;
    assert.equal(typeof args.TierController, 'object');
    assert.equal(typeof args.TierController.recordTier, 'function');
    assert.equal(typeof args.metrics.snapshot, 'function');
    assert.equal(typeof args.clock, 'function');
    assert.equal(typeof args.clockCtl.advance, 'function');
    return { checks: [{ id: 'browser-driven', ok: true, detail: 'synthetic drivePage' }] };
  };
  const driven = await createM2FormalWindowDrivers({ circuitDrill: { drivePage } }).runCircuitDrill({});
  assert.equal(driveCalls, 1);
  assert.equal(driven.summary.browserStatus, 'driven');
  assert.equal(driven.summary.browserOk, true);
  assert.equal(driven.summary.overallOk, true);

  // browserDriver returns requested=false -> explicit rejection (never treated as green)
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { browserDriver: async () => makeBrowserArmResult({ requested: false, status: 'not-run', ok: false }) },
    }).runCircuitDrill({}),
    'circuit-drill-browser-not-requested',
    'runCircuitDrill',
  );
  // browserDriver returns requested but red/not-run -> not-green
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { browserDriver: async () => makeBrowserArmResult({ status: 'not-run', ok: false }) },
    }).runCircuitDrill({}),
    'circuit-drill-not-green',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { browserDriver: async () => makeBrowserArmResult({ ok: false, checks: [{ id: 'browser-x', ok: false, detail: 'red' }] }) },
    }).runCircuitDrill({}),
    'circuit-drill-not-green',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { browserDriver: async () => makeBrowserArmResult({ checks: [] }) },
    }).runCircuitDrill({}),
    'circuit-drill-not-green',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { browserDriver: async () => { throw new Error('browser driver boom'); } } }).runCircuitDrill({}),
    'circuit-drill-browser-threw',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { browserDriver: async () => ({ ...makeBrowserArmResult(), raw: Number.NaN }) } }).runCircuitDrill({}),
    'invalid-output',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drivePage: async () => ({ checks: [] }) } }).runCircuitDrill({}),
    'circuit-drill-not-green',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drivePage: async () => { throw new Error('drivePage boom'); } } }).runCircuitDrill({}),
    'circuit-drill-browser-threw',
    'runCircuitDrill',
  );
  // drivePage raw extra non-JSON values still fail closed (only the M340
  // wrapper's own raw.checks: undefined placeholder is cleaned)
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: true }], extraUndefined: undefined }) },
    }).runCircuitDrill({}),
    'invalid-output',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({
      circuitDrill: { drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: true }], extraNaN: Number.NaN }) },
    }).runCircuitDrill({}),
    'invalid-output',
    'runCircuitDrill',
  );
});

test('m364: runCircuitDrill delegates an injected fake browser through the real M352 browser driver (real in-page harness)', async () => {
  const MODULE_MAP = {
    'src/runtime/fallback.mjs': fallbackModule,
    'src/runtime/metrics.mjs': metricsModule,
    'src/runtime/slots-update.mjs': slotsUpdateModule,
    'src/fallback-policy/circuit/delta-probe.mjs': deltaProbeModule,
  };
  const has = (k) => Object.prototype.hasOwnProperty.call(globalThis, k);
  const saved = [
    ['__CircuitDrillModules', has('__CircuitDrillModules'), globalThis.__CircuitDrillModules],
    ['__auditCircuitDrill', has('__auditCircuitDrill'), globalThis.__auditCircuitDrill],
    ['__auditCircuitDrillState', has('__auditCircuitDrillState'), globalThis.__auditCircuitDrillState],
    ['__auditCircuitDrillInstallError', has('__auditCircuitDrillInstallError'), globalThis.__auditCircuitDrillInstallError],
  ];
  const state = { newContextCalls: [], contexts: [], evaluateCalls: [], setContentCalls: [], browserClosed: false };
  const page = {
    on() {},
    async setContent(html) { state.setContentCalls.push(html); },
    async evaluate(fn, arg) {
      state.evaluateCalls.push(fn && fn.name);
      if (fn === invokeCircuitDrillInPage) return fn(arg);
      if (fn === readCircuitDrillReadbackInPage) return fn();
      throw new Error(`unexpected evaluate ${fn && fn.name}`);
    },
  };
  const browser = {
    async newContext(opts) {
      state.newContextCalls.push(opts);
      const context = {
        closed: false,
        async newPage() { return page; },
        async close() { context.closed = true; state.contexts.push(context); },
      };
      return context;
    },
    async close() { state.browserClosed = true; },
  };
  try {
    globalThis.__CircuitDrillModules = {
      __load(id) {
        const mod = MODULE_MAP[id];
        if (!mod) throw new Error(`unknown module ${id}`);
        return mod;
      },
    };
    globalThis.__auditCircuitDrill = {
      installed: true,
      schemaVersion: CIRCUIT_DRILL_BROWSER_SCHEMA_VERSION,
      run: runCircuitDrillCore,
      readback: readCircuitDrillReadbackRaw,
    };
    delete globalThis.__auditCircuitDrillState;
    delete globalThis.__auditCircuitDrillInstallError;

    const drivers = createM2FormalWindowDrivers({ circuitDrill: { browser } });
    const section = await drivers.runCircuitDrill({});
    assert.equal(state.newContextCalls.length, 1);
    assert.equal(state.contexts.length, 1);
    assert.equal(state.contexts[0].closed, true);
    assert.equal(state.browserClosed, false, 'injected browser is caller-owned and must not be closed');
    assert.equal(state.setContentCalls.length, 1);
    assert.equal(state.evaluateCalls.join(','), 'invokeCircuitDrillInPage,readCircuitDrillReadbackInPage');
    assert.equal(section.summary.browserRequested, true);
    assert.equal(section.summary.browserStatus, 'driven');
    assert.equal(section.summary.browserOk, true);
    assert.equal(section.summary.overallOk, true);
    assert.equal(section.browser.driver, 'injected');
    assert.equal(section.browser.checks.length, 23);
    assert.equal(section.browser.checks.every((c) => c.ok === true), true);
    assert.equal(section.browser.environment.formalWindow, false);
    assert.equal(section.browser.pageErrors.length, 0);
    assert.ok(toM2FormalCircuitSection(section) !== null);
    assertDeepFrozen(section);
  } finally {
    for (const [key, had, value] of saved) {
      if (had) globalThis[key] = value; else delete globalThis[key];
    }
  }
});

test('m364: runCircuitDrill fails closed on drill option violations, skipProbe red node drill and invalid browser options', async () => {
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drillOptions: { skipProbe: true } } }).runCircuitDrill({}),
    'circuit-drill-not-green',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drillOptions: { forcedReasonCode: 0 } } }).runCircuitDrill({}),
    'circuit-drill-node-threw',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drillOptions: { windowMs: 5000 } } }).runCircuitDrill({}),
    'threshold-override-rejected',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drillOptions: { pinThreshold: 99 } } }).runCircuitDrill({}),
    'threshold-override-rejected',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { windowPolicy: {} } }).runCircuitDrill({}),
    'threshold-override-rejected',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drillOptions: { unknownDrillOption: 1 } } }).runCircuitDrill({}),
    'unexpected-option',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { browserDriver: 'nope' } }).runCircuitDrill({}),
    'invalid-option',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { drivePage: async () => ({ checks: [] }), browserDriver: async () => makeBrowserArmResult() } }).runCircuitDrill({}),
    'invalid-option',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { browser: null } }).runCircuitDrill({}),
    'invalid-option',
    'runCircuitDrill',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ circuitDrill: { chromium: null } }).runCircuitDrill({}),
    'invalid-option',
    'runCircuitDrill',
  );
});

// ---------------------------------------------------------------------------
// 7. readOuterMeta -> raw object / JSON path, strict single-read snapshot
// ---------------------------------------------------------------------------

function makeRawOuterMeta(overrides = {}) {
  return {
    schemaVersion: 1,
    mission: 'M2',
    runTag: 'attempt-1',
    windowValid: true,
    exclusiveWindow: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

test('m364: readOuterMeta reads an object exactly once (stateful getter), returns a frozen independent copy', async () => {
  let reads = 0;
  const raw = makeRawOuterMeta();
  Object.defineProperty(raw, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return true; },
  });
  const drivers = createM2FormalWindowDrivers({ outerMeta: raw });
  const result = await drivers.readOuterMeta({});
  assert.equal(reads, 1, 'each outerMeta field must be read exactly once');
  assert.deepEqual(result, { schemaVersion: 1, mission: 'M2', runTag: 'attempt-1', windowValid: true, exclusiveWindow: true, windowValidFailedChecks: [] });
  assertDeepFrozen(result);
  assert.notEqual(result, raw);
  // Later getter flip cannot alter the snapshot already returned; a second
  // call performs a fresh single read (reads = 2).
  Object.defineProperty(raw, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return false; },
  });
  assert.equal(result.windowValid, true);
  const second = await drivers.readOuterMeta({});
  assert.equal(reads, 2);
  assert.equal(second.windowValid, false);
});

test('m364: readOuterMeta reads a JSON file path once via readFileSync (outerMeta or outerMetaPath), tolerates BOM', async (t) => {
  const dir = tmpDir(t, 'm364-outer-');
  const file = path.join(dir, 'outerMeta.json');
  const meta = makeRawOuterMeta({ preChromeCount: 0, windowValid: false });
  fs.writeFileSync(file, JSON.stringify(meta, null, 2), 'utf8');
  const byPathAlias = createM2FormalWindowDrivers({ outerMetaPath: file });
  const r1 = await byPathAlias.readOuterMeta({});
  assert.deepEqual(r1, meta);
  assertDeepFrozen(r1);
  const byString = createM2FormalWindowDrivers({ outerMeta: file });
  const r2 = await byString.readOuterMeta({});
  assert.deepEqual(r2, meta);

  const bomFile = path.join(dir, 'bom.json');
  fs.writeFileSync(bomFile, `\uFEFF${JSON.stringify(makeRawOuterMeta())}`, 'utf8');
  const r3 = await createM2FormalWindowDrivers({ outerMetaPath: bomFile }).readOuterMeta({});
  assert.equal(r3.windowValid, true);

  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{ not json', 'utf8');
  await expectDriverError(
    () => createM2FormalWindowDrivers({ outerMetaPath: badJson }).readOuterMeta({}),
    'outer-meta-parse-failed',
    'readOuterMeta',
  );
  const missing = path.join(dir, 'missing.json');
  await expectDriverError(
    () => createM2FormalWindowDrivers({ outerMetaPath: missing }).readOuterMeta({}),
    'outer-meta-read-failed',
    'readOuterMeta',
  );
});

test('m364: readOuterMeta rejects non-plain / non-JSON / hostile outerMeta fail-closed (no fabrication, no raw throw)', async (t) => {
  const dir = tmpDir(t, 'm364-outer-hostile-');
  fs.writeFileSync(path.join(dir, 'array.json'), '[1,2,3]', 'utf8');
  fs.writeFileSync(path.join(dir, 'null.json'), 'null', 'utf8');
  await expectDriverError(
    () => createM2FormalWindowDrivers({ outerMetaPath: path.join(dir, 'array.json') }).readOuterMeta({}),
    'outer-meta-invalid',
    'readOuterMeta',
  );
  await expectDriverError(
    () => createM2FormalWindowDrivers({ outerMetaPath: path.join(dir, 'null.json') }).readOuterMeta({}),
    'outer-meta-invalid',
    'readOuterMeta',
  );

  const hostileCases = [
    (() => { const o = makeRawOuterMeta(); Object.defineProperty(o, 'probes', { enumerable: true, configurable: true, get() { throw new Error('getter boom'); } }); return o; })(),
    (() => { const o = makeRawOuterMeta(); o.bad = Number.NaN; return o; })(),
    (() => { const o = makeRawOuterMeta(); o.bad = Infinity; return o; })(),
    (() => { const o = makeRawOuterMeta(); o.bad = undefined; return o; })(),
    (() => { const o = makeRawOuterMeta(); o.fn = () => 1; return o; })(),
    (() => { const o = makeRawOuterMeta(); const c = {}; c.self = c; o.cycle = c; return o; })(),
    (() => { const o = makeRawOuterMeta(); o.date = new Date(); return o; })(),
    (() => { const o = makeRawOuterMeta(); o.nullProto = Object.create(null); return o; })(),
    (() => { const o = makeRawOuterMeta(); Object.defineProperty(o, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true }); return o; })(),
    (() => { const o = makeRawOuterMeta(); o[Symbol('s')] = 1; return o; })(),
    (() => { const o = makeRawOuterMeta(); o.arr = [1, , 3]; return o; })(),
  ];
  for (const raw of hostileCases) {
    const err = await expectDriverError(
      () => createM2FormalWindowDrivers({ outerMeta: raw }).readOuterMeta({}),
      'outer-meta-invalid',
      'readOuterMeta',
    );
    assert.ok(Array.isArray(err.details.errors) && err.details.errors.length > 0);
  }
});

test('m364: 变异表——每个驱动对关键缺陷注入均 fail-closed 且错误带 structured code/message', async () => {
  const mutations = [
    ['prepareWindow', () => createM2FormalWindowDrivers({ prepare: { bundle: { files: {} }, environment: makeHostEnvironment() } }).prepareWindow({}), 'prepare-bundle-binding-failed'],
    ['runColdDeckArm', () => createM2FormalWindowDrivers({ coldDeck: { newContext: async () => ({}), measure: async () => ({ peak: { frameMs: Number.POSITIVE_INFINITY } }) } }).runColdDeckArm({}), 'invalid-output'],
    ['runOptinDual', () => createM2FormalWindowDrivers({ dualRun: { runner: async () => ({ ...makeRunReport(), status: 'pending-integration', ok: false }) } }).runOptinDual({}), 'optin-dual-not-completed'],
    ['runPageErrorSweep', () => createM2FormalWindowDrivers({ pageErrorSweep: { browser: createFakePageErrorWorld({ pageConfig: { probe: whiteProbe() } }).browser, drivePage: async () => makeCleanDriveResult() } }).runPageErrorSweep({}), 'pageerror-sweep-not-green'],
    ['runCircuitDrill', () => createM2FormalWindowDrivers({ circuitDrill: { browserDriver: async () => makeBrowserArmResult({ ok: false }) } }).runCircuitDrill({}), 'circuit-drill-not-green'],
    ['readOuterMeta', () => createM2FormalWindowDrivers({ outerMetaPath: path.join(os.tmpdir(), `m364-mut-missing-${process.pid}.json`) }).readOuterMeta({}), 'outer-meta-read-failed'],
  ];
  for (const [driverName, invoke, code] of mutations) {
    const err = await expectDriverError(invoke, code, driverName);
    assert.ok(err.message.includes(`[m2-driver:${code}] ${driverName}:`));
  }
});
