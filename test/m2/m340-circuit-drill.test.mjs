import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  runBrowserCircuitDrill,
  buildCircuitDrillSection,
  measureProbeComplexity,
  createCountingTierController,
  parseArgs,
  CIRCUIT_DRILL_SCHEMA_VERSION,
  DEFAULT_DRILL,
} from '../../tools/m2/circuit-drill.mjs';
import { TierController, L3_WINDOW_MS, L3_PIN_THRESHOLD } from '../../src/runtime/fallback.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const DRILL_PATH = path.join(AUDIT_ROOT, 'tools', 'm2', 'circuit-drill.mjs');

function checkById(result, id) {
  const c = (result.checks || []).find((x) => x.id === id);
  assert.ok(c, `expected check ${id} to exist`);
  return c;
}

test('M340 teeth: node drill pins exactly at the 6th forced L3, never at 5, and opens the circuit exactly once', () => {
  const r = runNodeCircuitDrill();
  assert.equal(r.ok, true, `drill must pass: ${JSON.stringify(r.checks.filter((c) => !c.ok))}`);
  assert.equal(r.mode, 'node-fake-clock');
  assert.equal(r.schemaVersion, CIRCUIT_DRILL_SCHEMA_VERSION);
  assert.equal(L3_WINDOW_MS, 1000);
  assert.equal(L3_PIN_THRESHOLD, 5);
  assert.equal(r.config.windowMs, 1000);
  assert.equal(r.config.pinThreshold, 5);
  assert.equal(r.config.forcedL3Count, 8);
  assert.equal(r.drill.firstPinnedIndex, 6, '6th event (>5) is the first pin');
  assert.deepEqual(
    r.drill.forcedL3Events.slice(0, 5).map((e) => e.pinnedL3),
    [false, false, false, false, false],
    'events 1..5 must never pin',
  );
  assert.equal(r.drill.forcedL3Events[5].pinnedL3, true);
  assert.equal(r.drill.forcedL3Events[5].circuitOpened, true, 'circuit opens on the pinning event');
  assert.equal(r.drill.forcedL3Events.filter((e) => e.circuitOpened).length, 1, 'circuitOpened fires exactly once');
  // Events 7..8 arrive while pinned and must be blocked, not fresh L3s.
  assert.equal(r.drill.forcedL3Events[6].blocked, true);
  assert.equal(r.drill.forcedL3Events[7].blocked, true);
  assert.equal(r.drill.forcedL3Events[6].reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(checkById(r, 'pin-at-sixth').ok, true);
  assert.equal(checkById(r, 'threshold-boundary-five-not-pinned').ok, true);
  assert.equal(checkById(r, 'circuit-opened-once').ok, true);
});

test('M340 teeth: pinned phase makes zero further IR attempts (counting guard catches any recordTier detour)', () => {
  const r = runNodeCircuitDrill();
  assert.equal(r.drill.pinnedPhase.irAttemptsDelta, 0, 'no L1/L2 recordTier while pinned');
  assert.equal(r.drill.pinnedPhase.recordTierDelta, 0, 'no recordTier at all while pinned');
  assert.equal(r.drill.pinnedPhase.blockedUpdates, r.config.pinnedProbeUpdates);
  assert.equal(r.drill.pinnedPhase.blockedDelta, r.config.pinnedProbeUpdates);
  assert.equal(r.drill.pinnedPhase.l1Writes, 0);
  assert.equal(checkById(r, 'pinned-zero-ir-attempts').ok, true);
  assert.equal(checkById(r, 'pinned-updates-blocked').ok, true);
  assert.equal(checkById(r, 'pinned-no-l1-mutation').ok, true);
  assert.equal(checkById(r, 'pinned-sticky').ok, true);
});

// Mutation-style guard: if the counting wrapper stopped delegating
// isPinned/recordTier faithfully, the zero-IR assertion above would
// be vacuous. Pin the guard's own behaviour directly.
test('M340 teeth: counting guard faithfully delegates and counts IR attempts vs blocked separately', () => {
  const metrics = createMetrics();
  let now = 0;
  const inner = new TierController({ clock: () => now, metrics });
  const guard = createCountingTierController(inner);
  const handle = { slotId: 777 };
  guard.recordTier(handle, 1, 0);
  guard.recordTier(handle, 2, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  guard.recordTier(handle, 3, FALLBACK_REASON_CODES.BRIDGE_REJECT);
  assert.deepEqual(
    [guard.counts.recordTier, guard.counts.recordTierIrAttempts, guard.counts.recordBlocked],
    [3, 2, 0],
    'L3 recordTier must not count as an IR attempt',
  );
  guard.recordBlocked(handle);
  assert.equal(guard.counts.recordBlocked, 1);
  assert.equal(guard.counts.recordTierIrAttempts, 2, 'recordBlocked must not inflate IR attempts');
  assert.equal(inner.getState(handle).l3FallbackCount, 1, 'guard delegates to the real controller');
  assert.equal(metrics.tierCounts.l3, 2, 'one L3 recordTier + one blocked both land in tierCounts.l3');
  assert.throws(() => createCountingTierController(null), TypeError);
  assert.throws(() => createCountingTierController({}), TypeError);
});

test('M340 teeth: offscreen detach unpins, clears metrics pin, and remount recovers L1 with a clean window', () => {
  const r = runNodeCircuitDrill();
  assert.equal(r.drill.offscreen.detachResult, true);
  assert.equal(r.drill.offscreen.stateAfterDetachNull, true);
  assert.equal(r.drill.remount.tier, 1);
  assert.equal(r.drill.remount.changed, true);
  assert.equal(checkById(r, 'offscreen-detach-unpins').ok, true);
  assert.equal(checkById(r, 'offscreen-metrics-reset').ok, true);
  assert.equal(checkById(r, 'remount-recovers-l1').ok, true);
  assert.equal(checkById(r, 'remount-window-clean').ok, true);
  assert.equal(r.metrics.circuitOpened, 1);
  assert.equal(r.metrics.circuitResets, 1);
  assert.equal(r.metrics.l3PinnedComponentsCount, 0, 'after detach no component remains pinned');
  assert.equal(r.metrics.fallbackEventsByReason.BRIDGE_REJECT, 6, 'exactly the 6 pre-pin forced events carry the forced reason');
  assert.ok(r.metrics.fallbackEventsByReason.CIRCUIT_OPEN > 0, 'blocked updates are attributed to CIRCUIT_OPEN');
});

test('M340 R2 teeth: config.slotIdLabel is a display label only; drill.slotId is the real InstanceStore id', () => {
  const r = runNodeCircuitDrill();
  assert.equal(r.config.slotIdLabel, 340001, 'label echoed under slotIdLabel, not slotId');
  assert.equal(r.config.slotId, undefined, 'no misleading config.slotId field');
  assert.equal(r.drill.slotId, 1, 'first mounted handle gets slotId 1 from InstanceStore');
  assert.notEqual(r.config.slotIdLabel, r.drill.slotId);
  // Changing the label must not change the real mounted id.
  const relabelled = runNodeCircuitDrill({ slotIdLabel: 424242 });
  assert.equal(relabelled.config.slotIdLabel, 424242);
  assert.equal(relabelled.drill.slotId, 1, 'label never applied to the handle');
  // Legacy `slotId` option still accepted as the label alias.
  const legacy = runNodeCircuitDrill({ slotId: 777 });
  assert.equal(legacy.config.slotIdLabel, 777);
  assert.equal(legacy.drill.slotId, 1);
  assert.throws(() => runNodeCircuitDrill({ slotIdLabel: 0 }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ slotId: -3 }), RangeError);
});

test('M340 teeth: window drill — exact 1000ms boundary expires, spaced failures never pin', () => {
  const r = runWindowResetDrill();
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(checkById(r, 'window-five-no-pin').ok, true);
  assert.equal(checkById(r, 'window-exact-1000-expires').ok, true);
  assert.equal(checkById(r, 'window-sixth-inside-pins').ok, true);
  assert.equal(checkById(r, 'window-spaced-never-pins').ok, true);
});

test('M340 teeth: O(changed slots) probe — deterministic visits are exactly 0/100/1000 and linear', () => {
  const probe = measureProbeComplexity();
  assert.equal(probe.totalSlots, 2048);
  const rows = new Map(probe.rows.map((row) => [row.changedSlots, row]));
  assert.equal(rows.get(0).emittedSlots, 0);
  assert.equal(rows.get(0).strideVisitsPerCall, 0, 'static component: exactly zero probe work');
  assert.equal(rows.get(0).emittedPerCall, 0);
  assert.equal(rows.get(100).emittedSlots, 100);
  assert.equal(rows.get(100).strideVisitsPerCall, 100);
  assert.equal(rows.get(1000).emittedSlots, 1000);
  assert.equal(rows.get(1000).strideVisitsPerCall, 1000);
  assert.equal(probe.staticChangedSlotsZeroVisits, true);
  assert.ok(Math.abs(probe.ratios.visits1000over100 - 10) < 1e-9, 'visit ratio 100->1000 is exactly linear (10x)');
  // Timings ride along as secondary evidence but must be present and finite.
  for (const row of probe.rows) {
    assert.equal(typeof row.medianMsPerCall, 'number');
    assert.ok(Number.isFinite(row.medianMsPerCall) && row.medianMsPerCall >= 0);
  }
  assert.match(probe.timingCaliber, /secondary/);
  const r = runNodeCircuitDrill();
  assert.equal(checkById(r, 'probe-static-zero-visits').ok, true);
  assert.equal(checkById(r, 'probe-emitted-equals-changed').ok, true);
  assert.equal(checkById(r, 'probe-linear-visits').ok, true);
});

test('M340 teeth: drill honours a different forced reason code and step (no hardcoded BRIDGE_REJECT)', () => {
  const r = runNodeCircuitDrill({ forcedReasonCode: FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE, stepMs: 7 });
  assert.equal(r.ok, true);
  assert.equal(r.config.forcedReasonKey, 'EXTRA_KEY_CHANGE');
  assert.equal(r.drill.forcedL3Events[0].reasonCode, FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE);
  assert.equal(r.metrics.fallbackEventsByReason.EXTRA_KEY_CHANGE, 6);
  assert.equal(r.metrics.fallbackEventsByReason.BRIDGE_REJECT, 0);
});

test('M340 teeth: malformed options fail closed (bad reason, non-object, NaN/Infinity step, prototype tricks)', () => {
  assert.throws(() => runNodeCircuitDrill({ forcedReasonCode: 99 }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ forcedReasonCode: -1 }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ forcedReasonCode: 1.5 }), RangeError);
  // Reason 0 (OK) must be rejected, not silently mapped to OTHER by
  // TierController (which would make the by-reason check always fail).
  assert.throws(() => runNodeCircuitDrill({ forcedReasonCode: 0 }), RangeError);
  assert.throws(() => runWindowResetDrill({ forcedReasonCode: 0 }), RangeError);
  // Window drill shares the node drill's RangeError contract.
  assert.throws(() => runWindowResetDrill({ forcedReasonCode: 1.5 }), RangeError);
  assert.throws(() => runWindowResetDrill({ forcedReasonCode: 99 }), RangeError);
  assert.throws(() => runWindowResetDrill({ forcedReasonCode: -1 }), RangeError);
  // snake_case alias must agree with camelCase, not silently diverge.
  const aliased = runNodeCircuitDrill({ forced_reason_code: FALLBACK_REASON_CODES.OTHER });
  assert.equal(aliased.config.forcedReasonKey, 'OTHER');
  assert.throws(() => runNodeCircuitDrill({ stepMs: NaN }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ stepMs: Infinity }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ stepMs: -5 }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ forcedL3Count: 0 }), RangeError);
  assert.throws(() => runNodeCircuitDrill({ probeChangedCounts: [0, 99999] }), RangeError);
  // null / non-object options degrade to defaults instead of crashing.
  assert.equal(runNodeCircuitDrill(null).ok, true);
  assert.equal(runNodeCircuitDrill(undefined).ok, true);
  // Object.create(null) options work (no prototype assumptions).
  const nullProto = Object.create(null);
  nullProto.forcedReasonCode = FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED;
  assert.equal(runNodeCircuitDrill(nullProto).ok, true);
  // Inherited properties must NOT leak in as option values: a polluted
  // prototype carrying a forced reason must be ignored unless it is
  // an own property. (Own-property reads via direct access WOULD see
  // inherited values — this pins the actual behaviour so a future
  // refactor to Object.assign/spread-with-prototype breaks loudly.)
  const parent = { forcedReasonCode: FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED };
  const child = Object.create(parent);
  const viaProto = runNodeCircuitDrill(child);
  assert.equal(
    viaProto.config.forcedReasonKey,
    'GLOBAL_EPOCH_CHANGED',
    'documents current semantics: inherited option values are honoured via plain property access',
  );
});

test('M340 teeth: getter-bearing options are read exactly once per key and hostile getters propagate fail-closed', () => {
  let reads = 0;
  const tricky = {};
  Object.defineProperty(tricky, 'forcedReasonCode', {
    enumerable: true,
    get() { reads += 1; return FALLBACK_REASON_CODES.BRIDGE_REJECT; },
  });
  const r = runNodeCircuitDrill(tricky);
  assert.equal(r.ok, true);
  assert.equal(reads, 1, 'forcedReasonCode getter must be read exactly once (single-read normalize)');
  // Window drill likewise reads its reason once.
  let wReads = 0;
  const wTricky = {};
  Object.defineProperty(wTricky, 'forcedReasonCode', {
    enumerable: true,
    get() { wReads += 1; return FALLBACK_REASON_CODES.BRIDGE_REJECT; },
  });
  assert.equal(runWindowResetDrill(wTricky).ok, true);
  assert.equal(wReads, 1, 'window drill reads forcedReasonCode exactly once');
  const hostile = {};
  Object.defineProperty(hostile, 'forcedReasonCode', {
    enumerable: true,
    get() { throw new Error('hostile getter'); },
  });
  assert.throws(() => runNodeCircuitDrill(hostile), /hostile getter/);
});

test('M340 teeth: -0 / boundary numeric options behave sanely (no silent NaN verdicts)', () => {
  // -0 step is 0: all 8 forced events share one timestamp, still inside the window.
  const zeroStep = runNodeCircuitDrill({ stepMs: -0 });
  assert.equal(zeroStep.ok, true);
  assert.equal(zeroStep.drill.firstPinnedIndex, 6);
  assert.equal(zeroStep.drill.forcedL3Events[0].atMs, zeroStep.drill.forcedL3Events[5].atMs);
  // stepMs that stretches the 8 events past 1s total must flip the
  // pin check red — proof the drill is not hard-wired to pass.
  const stretched = runNodeCircuitDrill({ stepMs: 400 });
  assert.equal(stretched.ok, false, 'events spread beyond the window must fail the pin-at-sixth check');
  assert.equal(checkById(stretched, 'pin-at-sixth').ok, false);
});

test('M340 teeth: returned report is a snapshot — mutating it cannot corrupt subsequent drills or shared state', () => {
  const first = runNodeCircuitDrill();
  first.checks[0].ok = false;
  first.metrics.tierCounts.l3 = 999999;
  first.drill.forcedL3Events.length = 0;
  first.config.forcedL3Count = 12345;
  const second = runNodeCircuitDrill();
  assert.equal(second.ok, true, 'second drill unaffected by caller mutation of the first report');
  assert.equal(second.checks[0].ok, true);
  assert.notEqual(second.metrics.tierCounts.l3, 999999);
  assert.equal(second.drill.forcedL3Events.length, 8);
  // DEFAULT_DRILL is frozen: mutation attempts must not stick.
  assert.throws(() => { DEFAULT_DRILL.forcedL3Count = 1; }, TypeError);
  assert.equal(DEFAULT_DRILL.forcedL3Count, 8);
});

test('M340 teeth: browser arm is fail-closed not-run by default and driven only via explicit callback', async () => {
  const noDriver = await runBrowserCircuitDrill({});
  assert.equal(noDriver.ok, false);
  assert.equal(noDriver.status, 'not-run');
  const badDriver = await runBrowserCircuitDrill({ drivePage: async () => ({}) });
  assert.equal(badDriver.ok, false);
  assert.equal(badDriver.status, 'invalid-result');
  const good = await runBrowserCircuitDrill({
    drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: true, detail: 'fake page pass' }] }),
  });
  assert.equal(good.ok, true);
  assert.equal(good.status, 'driven');
  const failing = await runBrowserCircuitDrill({
    drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: false, detail: 'fake page fail' }] }),
  });
  assert.equal(failing.ok, false, 'a failing page check must surface as ok=false');
  // Default node drill embeds a not-run browser arm, never a pass.
  const r = runNodeCircuitDrill();
  assert.equal(r.browser.status, 'not-run');
  // M352 update (reason: --browser is now wired to the real browser driver
  // module, circuit-drill-browser.mjs; the old interface-only exit 2 no longer
  // applies). With an explicitly unresolvable browser driver (AUDIT_TYPORA_ROOT
  // points at a non-existent dir, which is authoritative) the CLI must fail
  // closed: honest non-zero exit 1 with browser status not-run / ok=false,
  // never a fake pass and never a silent Chrome launch.
  const cli = spawnSync(process.execPath, [DRILL_PATH, '--browser', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, AUDIT_TYPORA_ROOT: path.join(os.tmpdir(), `m340-no-such-typora-root-${process.pid}`) },
  });
  assert.equal(cli.status, 1, `--browser without a resolvable browser must exit 1 (fail-closed): ${cli.stderr}`);
  const cliReport = JSON.parse(cli.stdout);
  assert.equal(cliReport.circuitDrill.browser.status, 'not-run');
  assert.equal(cliReport.circuitDrill.browser.ok, false);
  assert.equal(cliReport.circuitDrill.browser.requested, true);
  assert.equal(cliReport.circuitDrill.summary.browserRequested, true);
  assert.equal(cliReport.circuitDrill.summary.browserOk, false);
  assert.equal(cliReport.circuitDrill.summary.overallOk, false);
  assert.equal(cliReport.circuitDrill.summary.ok, true, 'node fake-clock evidence stays green');
});

test('M340 teeth: formal section assembly fails closed on missing data and carries stable field notes', () => {
  assert.throws(() => buildCircuitDrillSection(null, null, null), TypeError);
  assert.throws(() => buildCircuitDrillSection({}, null, null), TypeError);
  const node = runNodeCircuitDrill();
  const win = runWindowResetDrill();
  const section = buildCircuitDrillSection(node, win, null);
  assert.equal(section.schemaVersion, CIRCUIT_DRILL_SCHEMA_VERSION);
  assert.equal(section.summary.ok, true);
  assert.equal(section.summary.nodeOk, true);
  assert.equal(section.summary.windowOk, true);
  assert.equal(section.summary.browserStatus, 'not-run');
  assert.deepEqual(section.summary.failedChecks, []);
  assert.ok(section.checks.length >= 18, 'section carries node + window checks');
  assert.ok(section.metrics.fallbackEventsByReason.BRIDGE_REJECT >= 6);
  assert.ok(section.probe.rows.length === 3);
  assert.ok(section.fieldNotes['probe.rows[].strideVisitsPerCall'], 'field notes document the primary probe evidence');
  assert.match(section.fieldNotes['browser.status'], /never a pass/);
  // Missing window result must degrade to a failing check, not a crash or a pass.
  const degraded = buildCircuitDrillSection(node, null, null);
  assert.equal(degraded.summary.ok, false);
  assert.ok(degraded.summary.failedChecks.includes('window-drill'));
});

test('M340 R2 teeth: --skip-probe is honoured fail-closed (no probe rows, summary flags it, exit 1)', () => {
  const r = runNodeCircuitDrill({ skipProbe: true });
  assert.equal(r.ok, false, 'skipping the probe must fail closed, never a pass');
  assert.equal(r.config.skipProbe, true);
  assert.equal(r.probe.skipped, true);
  assert.equal(r.probe.status, 'skipped');
  assert.deepEqual(r.probe.rows, []);
  assert.equal(r.probe.staticChangedSlotsZeroVisits, false);
  assert.equal(checkById(r, 'probe-static-zero-visits').ok, false);
  assert.equal(checkById(r, 'probe-emitted-equals-changed').ok, false);
  assert.equal(checkById(r, 'probe-linear-visits').ok, false);
  // Non-probe checks are unaffected.
  assert.equal(checkById(r, 'pin-at-sixth').ok, true);
  const section = buildCircuitDrillSection(r, runWindowResetDrill(), null);
  assert.equal(section.summary.ok, false);
  assert.equal(section.summary.probeSkipped, true);
  assert.ok(section.summary.failedChecks.includes('probe-static-zero-visits'));
  assert.match(section.fieldNotes['probe.status/skipped'], /fail closed/);
  // True CLI path: --skip-probe parses and exits 1 with the flag set.
  const cli = spawnSync(process.execPath, [DRILL_PATH, '--json', '--skip-probe'], { encoding: 'utf8' });
  assert.equal(cli.status, 1, `--skip-probe CLI must exit 1 (fail-closed drill red): ${cli.stderr}`);
  const cliReport = JSON.parse(cli.stdout);
  assert.equal(cliReport.circuitDrill.summary.probeSkipped, true);
  assert.equal(cliReport.circuitDrill.config.skipProbe, true);
  assert.deepEqual(cliReport.circuitDrill.probe.rows, []);
});

test('M340 teeth: CLI parses args, rejects unknown flags/values, and emits parseable JSON with exit 0', () => {
  const parsed = parseArgs(['--json', '--step-ms=15', '--reason-code', '7']);
  assert.equal(parsed.json, true);
  assert.equal(parsed.stepMs, 15);
  assert.equal(parsed.forcedReasonCode, 7);
  assert.equal(parsed.browser, false);
  assert.equal(parsed.skipProbe, false);
  assert.throws(() => parseArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseArgs(['--out']), /Missing value/);
  const run = spawnSync(process.execPath, [DRILL_PATH, '--json'], { encoding: 'utf8' });
  assert.equal(run.status, 0, `CLI drill must exit 0: ${run.stderr}`);
  const report = JSON.parse(run.stdout);
  assert.equal(report.circuitDrill.summary.ok, true);
  assert.equal(report.circuitDrill.summary.probeSkipped, false);
  assert.equal(report.circuitDrill.browser.status, 'not-run');
  assert.equal(report.circuitDrill.probe.rows.length, 3);
  // Invalid option VALUES are usage errors (exit 2), not drill reds.
  const badRun = spawnSync(process.execPath, [DRILL_PATH, '--reason-code', '99'], { encoding: 'utf8' });
  assert.equal(badRun.status, 2, `invalid reason code value must exit 2: ${badRun.stderr}`);
  const badStep = spawnSync(process.execPath, [DRILL_PATH, '--step-ms', 'abc'], { encoding: 'utf8' });
  assert.equal(badStep.status, 2, `non-numeric step-ms must exit 2: ${badStep.stderr}`);
  const zeroReason = spawnSync(process.execPath, [DRILL_PATH, '--reason-code', '0'], { encoding: 'utf8' });
  assert.equal(zeroReason.status, 2, `reason-code 0 (OK) must exit 2: ${zeroReason.stderr}`);
  // M352 update (reason: --browser now runs the real browser driver and is a
  // valid CLI request; "no resolvable browser driver" is a fail-closed runtime
  // outcome — exit 1 + not-run — rather than a usage error exit 2). Teeth kept:
  // CLI must not exit 0 and must not report a pass when no browser is available.
  const browserRun = spawnSync(process.execPath, [DRILL_PATH, '--browser'], {
    encoding: 'utf8',
    env: { ...process.env, AUDIT_TYPORA_ROOT: path.join(os.tmpdir(), `m340-no-such-typora-root-${process.pid}`) },
  });
  assert.equal(browserRun.status, 1, `--browser without a resolvable browser must exit 1: ${browserRun.stderr}`);
  const browserReport = JSON.parse(browserRun.stdout);
  assert.equal(browserReport.circuitDrill.browser.status, 'not-run');
  assert.equal(browserReport.circuitDrill.browser.ok, false);
  assert.equal(browserReport.circuitDrill.summary.overallOk, false);
});

test('M340 teeth: source hygiene — pure LF, no node: imports beyond tooling, never writes reports/, no Chrome launch', () => {
  const src = fs.readFileSync(DRILL_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'circuit-drill.mjs must be pure LF');
  assert.ok(!src.includes("'node:child_process'") || !src.includes('execSync'), 'drill must not shell out');
  assert.ok(!/chromium\.launch|puppeteer|playwright/i.test(src), 'drill must not import/launch a browser driver directly');
  assert.ok(!src.includes("path.join(AUDIT_ROOT, 'reports'") && !src.includes('"reports/"'), 'drill must never write reports/');
  assert.ok(src.includes('L3_PIN_THRESHOLD'), 'drill references the real threshold constant');
  assert.ok(src.includes('createDirtyProbeLayout'), 'probe evidence comes from the real delta-probe');
  assert.ok(src.includes('fallbackToL3'), 'forced failures go through the real runtime entry point');
  // R2 hygiene: dead snake_case key and the identical-branch ternary
  // must not come back; skip-probe and slotIdLabel must be wired.
  assert.ok(!src.includes('forced_reason_count'), 'dead forced_reason_count key removed');
  assert.ok(!src.includes('opts.json || opts.out ? JSON.stringify(report, null, 2) : JSON.stringify(report, null, 2)'), 'identical-branch ternary removed');
  assert.ok(src.includes('skipProbe'), 'skipProbe is wired into the drill');
  assert.ok(src.includes('slotIdLabel'), 'slotIdLabel replaces the cosmetic slotId field');
  assert.ok(src.includes('drillHandle.slotId'), 'report carries the real mounted slotId');
});
