import test from 'node:test';
import assert from 'node:assert/strict';

import { compareTraces, compareStepSnapshots, normalizeSnapshot } from '../../tools/m2/trace-normalize.mjs';
import {
  buildDualRunReport,
  compareGameTraces,
  firstStepDiff,
  renderMarkdownReport,
} from '../../tools/m2/compare.mjs';
import { bridgeArmVerdict } from '../../tools/m2/bridge-verdict.mjs';

function mkTrace(gameId, arm, opts = {}) {
  const cls = opts.cls ?? 'a';
  const rectY = opts.rectY ?? 10;
  const snapshot = {
    root: {
      node: 'element',
      tag: 'div',
      id: '',
      attrs: { class: cls },
      rect: { x: 0, y: rectY, width: 100, height: 50 },
      children: [{ node: 'text', text: 'hi' }],
    },
    screens: {},
  };
  if (opts.snapshotError) snapshot.error = opts.snapshotError;
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: opts.stepName ?? 's0', action: 'waitMs', ok: opts.ok !== false, snapshot }],
    pageErrors: opts.pageErrors || [],
    consoleErrors: opts.consoleErrors || [],
    flowError: opts.flowError ?? null,
    bridgeStats: opts.bridgeStats !== undefined
      ? opts.bridgeStats
      : (arm === 'bridge-guard' ? { setAttribute: { calls: 1, changed: 1, sameValue: 0 } } : null),
    installStatus: opts.installStatus,
    bridgeArmOk: opts.bridgeArmOk,
    installError: opts.installError ?? null,
  };
}

test('P1-1 teeth: bridge verdict — missing stats fails the bridge arm', () => {
  assert.deepEqual(
    bridgeArmVerdict('bridge-guard', { installError: null, bridgeStats: null }),
    { installStatus: 'missing-stats', ok: false, installError: null, bridgeStats: null },
  );
  assert.equal(bridgeArmVerdict('bridge-guard', null).ok, false);
  assert.equal(bridgeArmVerdict('bridge-guard', undefined).installStatus, 'missing-stats');
  const err = bridgeArmVerdict('bridge-guard', { installError: 'boom', bridgeStats: null });
  assert.equal(err.ok, false);
  assert.equal(err.installStatus, 'install-error');
  assert.equal(err.installError, 'boom');
  const good = bridgeArmVerdict('bridge-guard', { installError: null, bridgeStats: { setAttribute: { calls: 0 } } });
  assert.equal(good.ok, true);
  assert.equal(good.installStatus, 'installed');
  // Non-bridge arms are never gated by the bridge verdict.
  assert.equal(bridgeArmVerdict('native', { installError: null, bridgeStats: null }).ok, true);
  assert.equal(bridgeArmVerdict('native', null).installStatus, 'not-applicable');
});

test('P1-1 teeth: compare — bridge arm without stats never counts as matching (round-1 raw shape)', () => {
  const native = mkTrace('boxhead', 'native');
  const nativeAgain = mkTrace('boxhead', 'native-again');
  // Exactly the round-1 live shape: identical snapshots, bridgeStats null.
  const bridgeDead = mkTrace('boxhead', 'bridge-guard', { bridgeStats: null });
  const r = compareGameTraces({ gameId: 'boxhead', native, nativeAgain, bridge: bridgeDead });
  assert.equal(r.bridgeMatchesNative, false, 'native-vs-native self-agreement must not pass as bridge agreement');
  assert.equal(r.bridgeInstall.status, 'missing-stats');
  assert.equal(r.bridgeInstall.ok, false);
  assert.equal(r.nativeDeterministic, true);

  const bridgeAlive = mkTrace('boxhead', 'bridge-guard');
  const r2 = compareGameTraces({ gameId: 'boxhead', native, nativeAgain, bridge: bridgeAlive });
  assert.equal(r2.bridgeMatchesNative, true);
  assert.equal(r2.bridgeInstall.status, 'installed');

  const bridgeErr = mkTrace('boxhead', 'bridge-guard', { bridgeStats: null, installError: 'RangeError stack' });
  const r3 = compareGameTraces({ gameId: 'boxhead', native, nativeAgain, bridge: bridgeErr });
  assert.equal(r3.bridgeMatchesNative, false);
  assert.equal(r3.bridgeInstall.status, 'install-error');
});

test('P2-1 teeth: firstStepDiff honors ignoreRects — matched means null', () => {
  const native = mkTrace('clash-royale', 'native', { rectY: 252.59 });
  const bridge = mkTrace('clash-royale', 'bridge-guard', { rectY: 252.69 });
  const strict = firstStepDiff(native, bridge);
  assert.ok(strict, 'strict caliber must report the geometry-only divergence');
  assert.equal(strict.stepIndex, 0);
  const relaxed = firstStepDiff(native, bridge, { ignoreRects: true });
  assert.equal(relaxed, null, 'geometry-only diff must vanish under ignoreRects');

  const r = compareGameTraces({
    gameId: 'clash-royale',
    native,
    nativeAgain: mkTrace('clash-royale', 'native-again', { rectY: 252.59 }),
    bridge,
    ignoreRects: true,
  });
  assert.equal(r.bridgeMatchesNative, true);
  assert.equal(r.firstDivergentStep, null, 'report must not list a divergent step when matched');

  const md = renderMarkdownReport(buildDualRunReport({
    rawTraces: [native, mkTrace('clash-royale', 'native-again', { rectY: 252.59 }), bridge],
    games: ['clash-royale'],
    environment: { fake: true },
    ignoreRects: true,
  }));
  assert.ok(md.includes('ignoreRects=true'));
  assert.ok(!md.includes('首个桥臂分歧步骤'), 'no divergent-step section when matched under ignoreRects');
});

test('P2-3 teeth: snapshot error survives normalization and participates in matching', () => {
  const e1 = normalizeSnapshot({ error: 'snapshot timeout A' });
  const e2 = normalizeSnapshot({ error: 'snapshot timeout B' });
  assert.deepEqual(e1, { error: 'snapshot timeout A' });
  assert.equal(compareStepSnapshots({ error: 'x' }, { error: 'x' }).matched, true);
  assert.equal(compareStepSnapshots({ error: 'x' }, { error: 'y' }).matched, false);
  assert.equal(e2.error, 'snapshot timeout B');

  const a = mkTrace('boxhead', 'native', { snapshotError: 'fail-A' });
  const b = mkTrace('boxhead', 'bridge-guard', { snapshotError: 'fail-B' });
  assert.equal(compareTraces(a, b).matched, false, 'different snapshot errors must mismatch');
  const c = mkTrace('boxhead', 'bridge-guard', { snapshotError: 'fail-A' });
  assert.equal(compareTraces(a, c).matched, true, 'identical snapshot errors still match');
});

test('P2-3 teeth: flowError participates in determinism and agreement', () => {
  const native = mkTrace('boxhead', 'native');
  const againErr = mkTrace('boxhead', 'native-again', { flowError: 'goto crashed' });
  const bridge = mkTrace('boxhead', 'bridge-guard');
  const r = compareGameTraces({ gameId: 'boxhead', native, nativeAgain: againErr, bridge });
  assert.equal(r.nativeDeterministic, false, 'flowError mismatch breaks determinism even with equal steps');
  assert.equal(r.bridgeMatchesNative, true, 'bridge still matches native when native itself is clean');

  const bridgeErr = mkTrace('boxhead', 'bridge-guard', { flowError: 'evaluate died' });
  const r2 = compareGameTraces({
    gameId: 'boxhead',
    native,
    nativeAgain: mkTrace('boxhead', 'native-again'),
    bridge: bridgeErr,
  });
  assert.equal(r2.bridgeMatchesNative, false);
  assert.equal(r2.firstDivergentStep.stepIndex, -1);
  assert.equal(r2.firstDivergentStep.stepName, '(flowError)');
});

test('P2-2 teeth: markdown discloses failed steps, install status, ignoreRects and consoleErrors', () => {
  const native = mkTrace('clash-royale', 'native', {
    ok: false,
    stepName: 'pause-battle',
    consoleErrors: [{ message: 'boom' }],
  });
  const raw = [
    native,
    mkTrace('clash-royale', 'native-again', { ok: false, stepName: 'pause-battle' }),
    mkTrace('clash-royale', 'bridge-guard', { ok: false, stepName: 'pause-battle', bridgeStats: null }),
  ];
  const report = buildDualRunReport({ rawTraces: raw, games: ['clash-royale'], environment: { fake: true } });
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('pause-battle'), 'md must name the failed step');
  assert.ok(md.includes('失败步骤'), 'md must disclose failed steps section');
  assert.ok(md.includes('missing-stats'), 'md must disclose bridge install status');
  assert.ok(md.includes('ignoreRects=false'), 'md must disclose the caliber');
  assert.ok(md.includes('consoleErrors'), 'md must disclose consoleErrors');
  assert.equal(report.stats.allBridgeInstalled, false);
  assert.equal(report.stats.bridgeInstalledGames, 0);
  assert.equal(report.gameResults[0].bridgeMatchesNative, false);
  assert.deepEqual(report.gameResults[0].failedSteps.native, ['pause-battle']);
  assert.equal(report.gameResults[0].consoleErrors.native, 1);
});
