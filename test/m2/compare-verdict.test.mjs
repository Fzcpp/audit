import test from 'node:test';
import assert from 'node:assert/strict';

import { compareTraces, compareStepSnapshots, normalizeSnapshot } from '../../tools/m2/trace-normalize.mjs';
import {
  buildDualRunReport,
  compareGameTraces,
  firstStepDiff,
  renderMarkdownReport,
} from '../../tools/m2/compare.mjs';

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
  };
}

test('F-5b teeth: flowError mismatch breaks determinism even with equal steps', () => {
  const native = mkTrace('boxhead', 'native');
  const againErr = mkTrace('boxhead', 'native-again', { flowError: 'goto crashed' });
  const r = compareGameTraces({ gameId: 'boxhead', native, nativeAgain: againErr });
  assert.equal(r.nativeDeterministic, false, 'flowError mismatch breaks determinism');
  assert.equal(r.flowDeterministic, false);
  assert.equal(r.firstNativeDivergentStep.stepIndex, -1);
  assert.equal(r.firstNativeDivergentStep.stepName, '(flowError)');
});

test('P2-1 teeth: firstStepDiff honors ignoreRects — matched means null', () => {
  const native = mkTrace('clash-royale', 'native', { rectY: 252.59 });
  const again = mkTrace('clash-royale', 'native-again', { rectY: 252.69 });
  const strict = firstStepDiff(native, again);
  assert.ok(strict, 'strict caliber must report the geometry-only divergence');
  assert.equal(strict.stepIndex, 0);
  const relaxed = firstStepDiff(native, again, { ignoreRects: true });
  assert.equal(relaxed, null, 'geometry-only diff must vanish under ignoreRects');

  const r = compareGameTraces({
    gameId: 'clash-royale',
    native,
    nativeAgain: again,
    ignoreRects: true,
  });
  assert.equal(r.nativeDeterministic, true);
  assert.equal(r.firstNativeDivergentStep, null, 'report must not list a divergent step when matched');

  const md = renderMarkdownReport(buildDualRunReport({
    rawTraces: [native, again],
    games: ['clash-royale'],
    environment: { fake: true },
    ignoreRects: true,
  }));
  assert.ok(md.includes('ignoreRects=true'));
  assert.ok(!md.includes('native 确定性首个分歧步骤'), 'no divergent-step section when matched under ignoreRects');
});

test('P2-3 teeth: snapshot error survives normalization and participates in matching', () => {
  const e1 = normalizeSnapshot({ error: 'snapshot timeout A' });
  const e2 = normalizeSnapshot({ error: 'snapshot timeout B' });
  assert.deepEqual(e1, { error: 'snapshot timeout A' });
  assert.equal(compareStepSnapshots({ error: 'x' }, { error: 'x' }).matched, true);
  assert.equal(compareStepSnapshots({ error: 'x' }, { error: 'y' }).matched, false);
  assert.equal(e2.error, 'snapshot timeout B');

  const a = mkTrace('boxhead', 'native', { snapshotError: 'fail-A' });
  const b = mkTrace('boxhead', 'native-again', { snapshotError: 'fail-B' });
  assert.equal(compareTraces(a, b).matched, false, 'different snapshot errors must mismatch');
  const c = mkTrace('boxhead', 'native-again', { snapshotError: 'fail-A' });
  assert.equal(compareTraces(a, c).matched, true, 'identical snapshot errors still match');
});

test('P2-3 teeth: flowError diverges determinism verdict and firstStepDiff', () => {
  const native = mkTrace('boxhead', 'native');
  const againErr = mkTrace('boxhead', 'native-again', { flowError: 'goto crashed' });
  const r = compareGameTraces({ gameId: 'boxhead', native, nativeAgain: againErr });
  assert.equal(r.nativeDeterministic, false, 'flowError mismatch breaks determinism even with equal steps');
  assert.equal(r.firstNativeDivergentStep.stepIndex, -1);
  assert.equal(r.firstNativeDivergentStep.stepName, '(flowError)');
});

test('P2-2 teeth: markdown discloses failed steps, ignoreRects and consoleErrors', () => {
  const native = mkTrace('clash-royale', 'native', {
    ok: false,
    stepName: 'pause-battle',
    consoleErrors: [{ message: 'boom' }],
  });
  const raw = [
    native,
    mkTrace('clash-royale', 'native-again', { ok: false, stepName: 'pause-battle' }),
    mkTrace('clash-royale', 'native-again', { ok: false, stepName: 'pause-battle' }),
  ];
  const report = buildDualRunReport({ rawTraces: raw, games: ['clash-royale'], environment: { fake: true } });
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('pause-battle'), 'md must name the failed step');
  assert.ok(md.includes('失败步骤'), 'md must disclose failed steps section');
  assert.ok(md.includes('ignoreRects=false'), 'md must disclose the caliber');
  assert.ok(md.includes('consoleErrors'), 'md must disclose consoleErrors');
  assert.deepEqual(report.gameResults[0].failedSteps.native, ['pause-battle']);
  assert.equal(report.gameResults[0].consoleErrors.native, 1);
});
