// Phase 0 golden manifest tests (M1419): pure Node, no Chrome, no local golden
// PNG access. The suite.json manifest points at gitignored local-only golden
// artifacts under .team/ref-artifacts/phase0-goldens/ and pins byte integrity
// with sha256; this test validates manifest schema, dual-viewport pair
// coverage, non-regression budget arithmetic, pass flags and suite-gate entry
// compatibility using suite-gate's own pure helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveSuiteEntries,
  evaluateExpectEval,
  evaluateEntryResult,
} from '../../tools/air-visual-diff/suite-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(HERE, '..', '..', 'cases', 'phase0-golden', 'suite.json');
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const VIEWPORT_KEYS = ['1000x900@1', '800x997@1'];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const GOLDEN_TEMPLATE = '.team/ref-artifacts/phase0-goldens/{gameId}/{viewportKey}/{screenKey}/orig.png';

const measureEntries = () => manifest.entries.filter((e) => e.status === 'measured');
const harnessErrorEntries = () => manifest.entries.filter((e) => e.status === 'harness-error');
const vpKeyOf = (vp) => `${vp.width}x${vp.height}@${vp.dpr}`;

test('manifest schema, version and frozen-clock rules', () => {
  assert.equal(manifest.schema, 'audit-phase0-suite/1');
  assert.equal(manifest.version, 1);
  assert.match(manifest.commitSha, HEX40);
  assert.equal(Number.isNaN(Date.parse(manifest.createdAt)), false);
  assert.equal(typeof manifest.chromeVersion, 'string');
  assert.ok(manifest.chromeVersion.length > 0, 'chromeVersion must be recorded');
  assert.equal(manifest.windowValid, false);
  assert.equal(manifest.perfClaim, false);
  assert.equal(manifest.goldensLocalOnly, true);
  assert.equal(manifest.goldenStoreRoot, '.team/ref-artifacts/phase0-goldens');

  assert.equal(manifest.rules.standalone, true);
  assert.equal(manifest.rules.frozenClockMs, 1000);
  assert.equal(manifest.rules.virtualStepMs, 16);
  assert.equal(manifest.rules.defaultVirtualStepMs, 16);
  assert.equal(manifest.rules.systemFontsAir, true);
  assert.ok(Array.isArray(manifest.rules.viewports));
  const vpKeys = manifest.rules.viewports.map(vpKeyOf).sort();
  assert.deepEqual(vpKeys, [...VIEWPORT_KEYS].sort());
  assert.ok(manifest.captureConfig && typeof manifest.captureConfig === 'object');
  assert.equal(manifest.captureConfig.airArm && manifest.captureConfig.airArm.systemFonts, true);
  assert.equal(manifest.captureConfig.airArm && manifest.captureConfig.airArm.standalone, true);
  assert.equal(manifest.captureConfig.airArm && manifest.captureConfig.airArm.embedded, false);
});

test('entries cover >= 8 distinct (game, screen) pairs with both viewports', () => {
  assert.ok(Array.isArray(manifest.entries));
  assert.ok(manifest.entries.length >= 16, `expected >= 16 entries, got ${manifest.entries.length}`);
  const ids = new Set();
  const pairMap = new Map();
  for (const entry of manifest.entries) {
    assert.equal(typeof entry.id, 'string');
    assert.equal(ids.has(entry.id), false, `duplicate entry id ${entry.id}`);
    ids.add(entry.id);
    const vpKey = vpKeyOf(entry.viewport);
    assert.ok(VIEWPORT_KEYS.includes(vpKey), `unexpected viewport ${vpKey}`);
    assert.equal(entry.id, `${entry.gameId}|${entry.screenKey}|${vpKey}`);
    const pairKey = `${entry.gameId}|${entry.screenKey}`;
    if (!pairMap.has(pairKey)) pairMap.set(pairKey, new Set());
    pairMap.get(pairKey).add(vpKey);
  }
  assert.ok(pairMap.size >= 8, `expected >= 8 distinct (game, screen) pairs, got ${pairMap.size}`);
  for (const [pairKey, vpSet] of pairMap.entries()) {
    assert.deepEqual([...vpSet].sort(), [...VIEWPORT_KEYS].sort(), `pair ${pairKey} must have both viewports`);
  }
});

test('every entry carries measured baseline and finite non-regression budget', () => {
  const entries = measureEntries();
  assert.ok(entries.length > 0, 'at least one measured entry required');
  for (const entry of entries) {
    const vpKey = vpKeyOf(entry.viewport);
    assert.equal(typeof entry.screenKey, 'string');
    assert.ok(entry.screenKey.length > 0);
    assert.equal(typeof entry.modeExpect, 'string');
    assert.ok(entry.modeExpect.length > 0, `modeExpect missing for ${entry.id}`);
    assert.ok(Array.isArray(entry.steps));
    assert.equal(entry.frozenClockMs, 1000);
    assert.ok(Number.isInteger(entry.advanceMs) && entry.advanceMs > 0);
    assert.ok([16, 100].includes(entry.virtualStepMs), `unexpected virtualStepMs ${entry.virtualStepMs} for ${entry.id}`);
    assert.equal(entry.goldenLocalOnly, true);
    assert.equal(entry.goldenDir, `.team/ref-artifacts/phase0-goldens/${entry.gameId}/${vpKey}/${entry.screenKey}`);
    assert.equal(entry.goldenDir.startsWith('.team/ref-artifacts/'), true);
    assert.equal(entry.goldenDir.startsWith('audit/'), false);
    assert.equal(path.isAbsolute(entry.goldenDir), false);
    assert.equal(typeof entry.notes, 'string');

    assert.match(entry.origSha256, HEX64);
    assert.match(entry.airSha256, HEX64);

    const b = entry.baseline;
    assert.equal(typeof b.tol24Ratio, 'number');
    assert.equal(Number.isFinite(b.tol24Ratio), true);
    assert.ok(b.tol24Ratio >= 0 && b.tol24Ratio <= 1, `tol24Ratio out of range for ${entry.id}`);
    assert.equal(typeof b.tol24Pct, 'number');
    assert.equal(Number.isFinite(b.tol24Pct), true);
    assert.ok(Math.abs(b.tol24Pct - b.tol24Ratio * 100) < 1e-4, `tol24Pct mismatch for ${entry.id}`);
    assert.equal(typeof b.meanAbs, 'number');
    assert.equal(Number.isFinite(b.meanAbs), true);
    assert.ok(b.meanAbs >= 0);
    assert.equal(b.stepsPass, true, `stepsPass must be true for measured entry ${entry.id}`);
    assert.equal(typeof b.pass, 'boolean');

    const obs = entry.observed;
    assert.ok(obs && typeof obs === 'object');
    assert.equal(obs.embeddedObserved, false, `AIR must be standalone (embedded=false) for ${entry.id}`);
    assert.equal(obs.frozenClockObservedAir, 1000, `AIR frozen seed mismatch for ${entry.id}`);
    assert.equal(obs.statsConsistent, true, `diff stats inconsistent for ${entry.id}`);
    assert.equal(obs.systemFontsAir, true, `AIR must use systemFonts for ${entry.id}`);

    const vt = entry.virtualTime;
    assert.ok(vt && typeof vt === 'object', `virtualTime accounting missing for ${entry.id}`);
    assert.equal(vt.seedMs, 1000);
    assert.equal(vt.virtualStepMs, entry.virtualStepMs);
    assert.equal(vt.advanceMs, entry.advanceMs);
    const expectedOrigVirtual = 1000 + vt.stepVirtualPumpMs + entry.advanceMs;
    assert.equal(vt.origFinalVirtualMs, expectedOrigVirtual, `orig final virtual time mismatch for ${entry.id}`);
    assert.equal(vt.airConfiguredMinGameAgeMs, entry.advanceMs + vt.stepVirtualPumpMs, `AIR minGameAgeMs must equal advanceMs + step wait sum for ${entry.id}`);
    assert.equal(entry.minGameAgeMs, vt.airConfiguredMinGameAgeMs);
    assert.equal(typeof vt.airFinalVirtualMs, 'number');
    assert.equal(vt.airFinalVirtualMs, 1000 + vt.airObservedGameAgeMs);
    assert.equal(vt.deltaMs, vt.airFinalVirtualMs - vt.origFinalVirtualMs);
    assert.ok(Math.abs(vt.deltaMs) <= 64, `virtual time delta ${vt.deltaMs}ms exceeds 2x16ms+margin for ${entry.id}`);
    assert.equal(obs.virtualTimeDeltaMs, vt.deltaMs);
    assert.equal(obs.origFinalVirtualMs, vt.origFinalVirtualMs);
    assert.equal(obs.airFinalVirtualMs, vt.airFinalVirtualMs);

    const budget = entry.budget;
    assert.equal(typeof budget.tol24MaxRatio, 'number');
    assert.equal(Number.isFinite(budget.tol24MaxRatio), true);
    assert.ok(budget.tol24MaxRatio > 0 && budget.tol24MaxRatio <= 1, `tol24MaxRatio out of range for ${entry.id}`);
    assert.ok(budget.tol24MaxRatio >= b.tol24Ratio, `budget below baseline for ${entry.id}`);
    assert.ok(budget.tol24MaxRatio < b.tol24Ratio + 0.01, `budget must stay under baseline + 1pp for ${entry.id}`);
    assert.ok(Math.abs(budget.tol24MaxRatio - Math.min(1, b.tol24Ratio + 0.0025)) < 1e-12, `tol24MaxRatio must equal baseline + 0.25pp for ${entry.id}`);
    assert.ok(Math.abs(budget.tol24MaxPct - budget.tol24MaxRatio * 100) < 1e-4);

    assert.equal(typeof budget.meanAbsMax, 'number');
    assert.equal(Number.isFinite(budget.meanAbsMax), true);
    assert.ok(budget.meanAbsMax >= b.meanAbs, `meanAbsMax below baseline for ${entry.id}`);
    assert.ok(budget.meanAbsMax < b.meanAbs + 1, `meanAbsMax must stay under baseline + 1 for ${entry.id}`);
    assert.ok(Math.abs(budget.meanAbsMax - (b.meanAbs + 0.5)) < 1e-9, `meanAbsMax must equal baseline + 0.5 for ${entry.id}`);

    assert.equal(budget.modeMustMatch, true);
    assert.equal(budget.requireZeroErrors, true);
    assert.equal(budget.requireStepsPass, true);
  }
});

test('baseline.pass=false entries are flagged clearly and counted', (t) => {
  const allEntries = manifest.entries;
  const failures = allEntries.filter((e) => e && e.baseline && e.baseline.pass === false);
  const measuredFails = measureEntries().filter((e) => e.baseline.pass === false);
  assert.equal(manifest.baselineFailCount, measuredFails.length, 'baselineFailCount must match measured baseline.pass=false entries');
  assert.equal(manifest.harnessErrorCount, harnessErrorEntries().length, 'harnessErrorCount must match harness-error entries');
  assert.equal((manifest.harnessErrors || []).length, harnessErrorEntries().length);
  for (const entry of failures) {
    assert.ok(Array.isArray(entry.baseline.passReasons), `baseline.passReasons required for ${entry.id}`);
    assert.ok(entry.baseline.passReasons.length > 0, `baseline.passReasons must be non-empty for ${entry.id}`);
    if (entry.status === 'harness-error') {
      assert.ok(typeof entry.error === 'string' && entry.error.length > 0);
      assert.ok(entry.notes.includes('[harness-error]'), `harness-error note flag missing for ${entry.id}`);
    } else {
      assert.ok(entry.notes.includes('[baseline-fail]'), `[baseline-fail] note flag missing for ${entry.id}`);
    }
  }
  for (const entry of harnessErrorEntries()) {
    assert.equal(entry.baseline.pass, false);
    assert.ok(entry.notes.includes('[harness-error]'));
  }
  t.diagnostic(`baseline.pass=false entries: ${failures.length} (measured failures: ${measuredFails.length}, harness errors: ${harnessErrorEntries().length})`);
});

test('suiteGateEntries match runSuiteGate entry/screen fields and stay standalone/frozen', () => {
  const gateEntries = manifest.suiteGateEntries;
  assert.ok(Array.isArray(gateEntries));
  const measured = measureEntries();
  assert.equal(gateEntries.length, measured.length, 'suiteGateEntries must cover every measured entry');
  const byId = new Map(measured.map((e) => [e.id, e]));

  for (const gate of gateEntries) {
    const entry = byId.get(gate.id);
    assert.ok(entry, `suiteGateEntries id ${gate.id} has no measured manifest entry`);
    const vpKey = vpKeyOf(entry.viewport);
    assert.equal(gate.gameId, entry.gameId);
    assert.equal(gate.screenKey, entry.screenKey);
    assert.equal(gate.goldenId, entry.id);
    assert.equal(gate.width, entry.viewport.width);
    assert.equal(gate.height, entry.viewport.height);
    assert.equal(gate.dpr, entry.viewport.dpr);
    assert.equal(gate.modeExpect, entry.modeExpect);
    assert.equal(gate.stepsPath, null);
    assert.deepEqual(gate.steps, entry.steps);
    assert.equal(gate.frozenClockMs, 1000);
    assert.equal(gate.advanceMs, entry.advanceMs);
    assert.equal(gate.minGameAgeMs, entry.minGameAgeMs);
    assert.equal(gate.minGameAgeMs, entry.advanceMs + entry.virtualTime.stepVirtualPumpMs);
    assert.equal(gate.virtualStepMs, entry.virtualStepMs);
    assert.equal(gate.standalone, true);
    assert.equal(gate.embedded, false);
    assert.equal(gate.systemFonts, true);
    assert.ok(Number.isInteger(gate.timeoutMs) && gate.timeoutMs > 0);
    assert.equal(typeof gate.expectEval, 'object');
    assert.deepEqual(gate.expectEval, { screen: entry.screenKey, visible: true });
    assert.equal(typeof gate.expectEvalExpr, 'string');
    assert.ok(gate.expectEvalExpr.includes('querySelector'));
    assert.equal(gate.expectEvalExpr, entry.expectEval.expr);
    assert.equal(gate.expectedGoldenPathResolver, GOLDEN_TEMPLATE);

    assert.ok(Array.isArray(gate.screens));
    assert.equal(gate.screens.length, 1);
    const screen = gate.screens[0];
    assert.equal(screen.name, entry.screenKey);
    assert.equal(screen.goldenId, entry.id);
    assert.equal(screen.tol24Max, entry.budget.tol24MaxRatio);
    assert.equal(screen.meanAbsMax, entry.budget.meanAbsMax);
    assert.equal(typeof screen.originalPng, 'string');
    const normalized = screen.originalPng.replace(/\\/g, '/');
    assert.ok(normalized.endsWith(`${entry.goldenDir}/orig.png`), `originalPng must resolve to local golden dir for ${entry.id}`);
    assert.equal(normalized.includes(`/${entry.gameId}/${vpKey}/${entry.screenKey}/orig.png`), true);
  }

  // resolveSuiteEntries (suite-gate's own resolver) keeps the explicit originalPng.
  const resolved = resolveSuiteEntries(gateEntries, {});
  assert.equal(resolved.length, gateEntries.length);
  for (let i = 0; i < resolved.length; i += 1) {
    assert.equal(resolved[i].screens[0].originalPng, gateEntries[i].screens[0].originalPng);
  }

  assert.ok(manifest.suiteGateMapping && typeof manifest.suiteGateMapping === 'object');
  assert.equal(manifest.suiteGateMapping.runner, 'audit/tools/air-visual-diff/suite-gate.mjs#runSuiteGate');
  assert.equal(manifest.suiteGateMapping.runSuiteGateOptions.entries, 'manifest.suiteGateEntries');
  assert.equal(manifest.suiteGateMapping.expectedGoldenPathResolver.template, GOLDEN_TEMPLATE);
});

test('suiteGateEntries evaluate cleanly with suite-gate pure helpers (expectEval + entry verdict)', () => {
  for (const gate of manifest.suiteGateEntries) {
    const stepsList = [
      ...gate.steps.map((s, i) => ({ index: i, type: s.type, ok: true, detail: 'fake' })),
      {
        index: gate.steps.length,
        type: 'eval',
        ok: true,
        result: JSON.stringify({ screen: gate.screenKey, visible: true }),
      },
    ];
    const run = {
      exitCode: 0,
      report: {
        pass: true,
        ok: true,
        stepsPass: true,
        console: { consoleErrorCount: 0, pageErrorCount: 0 },
        diagnostics: { mode: gate.modeExpect },
        steps: { list: stepsList },
      },
      steps: stepsList,
    };
    const expectVerdict = evaluateExpectEval(gate, run);
    assert.equal(expectVerdict.checked, true);
    assert.equal(expectVerdict.pass, true, `expectEval failed for ${gate.id}: ${expectVerdict.reasons.join('; ')}`);

    const entryVerdict = evaluateEntryResult(gate, run, []);
    assert.equal(entryVerdict.pass, true, `entry verdict failed for ${gate.id}: ${entryVerdict.reasons.join('; ')}`);

    const hiddenRun = {
      ...run,
      report: {
        ...run.report,
        steps: {
          list: [
            ...gate.steps.map((s, i) => ({ index: i, type: s.type, ok: true, detail: 'fake' })),
            {
              index: gate.steps.length,
              type: 'eval',
              ok: true,
              result: JSON.stringify({ screen: gate.screenKey, visible: false }),
            },
          ],
        },
      },
    };
    const hiddenVerdict = evaluateExpectEval(gate, hiddenRun);
    assert.equal(hiddenVerdict.checked, true);
    assert.equal(hiddenVerdict.pass, false, `visible=false evidence must fail expectEval for ${gate.id}`);
  }
});
