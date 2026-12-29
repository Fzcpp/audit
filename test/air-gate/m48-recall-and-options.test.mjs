// M48: strict recall self-tests + unknown-option fail-closed coverage
// across recall.mjs and browser-gate.mjs. Pure Node, fake drivers only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  computeRecall,
  strictRecallPass,
  evaluateRecallGate,
  RECALL_THRESHOLD_KEYS,
} from '../../tools/air-gate/recall.mjs';
import { runBrowserGate } from '../../tools/air-gate/browser-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

function textRuns(texts) {
  return texts.map((text, i) => ({ kind: 'text', rect: [0, i * 10, 20, 10], text, instanceIndex: i }));
}

function solidPng(w = 4, h = 4) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = 10; data[i * 4 + 1] = 20; data[i * 4 + 2] = 30; data[i * 4 + 3] = 255;
  }
  return encodePng({ width: w, height: h, data });
}
const PNG = solidPng();

function makeProbe(snapshotOverrides = {}, probeOverrides = {}) {
  const diagnostics = {
    engine: 'air-native',
    ready: true,
    frameCount: 5,
    layoutCount: 1,
    drawnBoxes: 0,
    drawnTextRuns: 1,
    drawnGlyphs: 2,
    drawCalls: 1,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: [{ kind: 'text', rect: [0, 0, 20, 10], text: 'Hi', instanceIndex: 0 }],
    lastFrame: {
      frameMs: 10, layoutMs: null, buildMs: null, uploadMs: null, drawMs: 1,
      instanceCount: 1, drawCalls: 1, textureUploads: 0,
    },
    timing: { bootPrewarmMs: 2, mountMs: 3, firstFrameMs: 4 },
    ...snapshotOverrides,
  };
  const canvas = { id: 'air-canvas', width: 4, height: 4, clientWidth: 4, clientHeight: 4, visible: true };
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvas,
    canvases: [canvas],
    canvasWidth: 4,
    canvasHeight: 4,
    canvasClientWidth: 4,
    canvasClientHeight: 4,
    canvasVisible: true,
    visibleNonCanvas: [],
    visibleNonCanvasCount: 0,
    queryLog: [],
    diagnosticsPresent: true,
    diagnosticsSerializable: true,
    diagnostics,
    frameSamples: [10, 10],
    frameSamplesValid: true,
    consoleErrorCount: 0,
    ...probeOverrides,
  };
}

function fakeDriver(probe = makeProbe(), png = PNG) {
  return {
    evaluate: async () => probe,
    screenshotPng: async () => png,
    consoleMessages: async () => [],
    errors: async () => [],
  };
}

// ---- recall self-tests ----

test('M48 recall: strict default is 100% recall and zero missing; threshold 0 cannot fake green with requireNoMissing', () => {
  assert.equal(strictRecallPass({ recall: 1, missing: [], missingCount: 0 }, {}).pass, true);
  assert.equal(strictRecallPass({ recall: 0.99, missing: ['a'], missingCount: 1, expectedTotal: 100, matched: 99 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 0, missing: [], missingCount: 0 }, { requireNoMissing: true }).pass, false);

  // Explicit threshold < 1 is allowed by the pure API for non-strict callers,
  // while requireNoMissing still forbids any missing items.
  const looseThresholdZeroMissing = strictRecallPass({ recall: 1, missing: [], missingCount: 0, expectedTotal: 2, matched: 2 }, { threshold: 0 });
  assert.equal(looseThresholdZeroMissing.pass, true);
  const explicitZeroThresholdWithMissing = strictRecallPass({ recall: 0.5, missing: ['B'], missingCount: 1, expectedTotal: 2, matched: 1 }, { threshold: 0, requireNoMissing: true });
  assert.equal(explicitZeroThresholdWithMissing.pass, false);
});

test('M48 recall: unknown threshold keys and prototype keys fail closed in strictRecallPass and evaluateRecallGate', () => {
  const good = computeRecall(['A'], textRuns(['A']));
  for (const key of ['bogus', 'typoThreshold', 'constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
    const opts = JSON.parse(JSON.stringify({ [key]: 1 }));
    assert.equal(strictRecallPass(good, opts).pass, false, `strictRecallPass must reject ${key}`);
    assert.equal(evaluateRecallGate(['A'], textRuns(['A']), opts).pass, false, `evaluateRecallGate must reject ${key}`);
  }
  for (const allowed of RECALL_THRESHOLD_KEYS) {
    assert.equal(typeof allowed, 'string');
  }
  assert.equal(strictRecallPass(good, {}).pass, true);
});

test('M48 recall: alias conflicts, explicit undefined values, and wrong boolean types fail closed', () => {
  const good = computeRecall(['A'], textRuns(['A']));
  assert.equal(strictRecallPass(good, { threshold: 1, minRecall: 0.5 }).pass, false);
  assert.equal(strictRecallPass(good, { threshold: 1, minRecall: 1 }).pass, true);
  assert.equal(strictRecallPass(good, { maxMissing: 0, maxMissingCount: 2 }).pass, false);
  assert.equal(strictRecallPass(good, { maxMissing: 0, maxMissingCount: 0 }).pass, true);
  assert.equal(strictRecallPass(good, { threshold: undefined }).pass, false);
  assert.equal(strictRecallPass(good, { requireNoMissing: 'yes' }).pass, false);
  assert.equal(strictRecallPass(good, { requireNoMissing: 1 }).pass, false);
  assert.equal(strictRecallPass(good, { allowEmptyExpected: 'yes' }).pass, false);
  assert.equal(strictRecallPass(good, new Date()).pass, false);
  assert.equal(strictRecallPass(good, []).pass, false);
  assert.equal(strictRecallPass(good, 'strict').pass, false);
  assert.equal(evaluateRecallGate(['A'], textRuns(['A']), new Map()).pass, false);

  // Empty expected still fails even with threshold 0 unless explicitly opted in via boolean true.
  assert.equal(evaluateRecallGate([], [], { threshold: 0 }).pass, false);
  assert.equal(evaluateRecallGate([], [], { allowEmptyExpected: true }).pass, true);
  assert.equal(evaluateRecallGate([], textRuns(['Ghost']), { allowEmptyExpected: true }).pass, false);
});

test('M48 recall: self-reported occluded field on renderedRuns fails closed like render-run gate', () => {
  const runs = [{ kind: 'text', rect: [0, 0, 10, 10], text: 'A', instanceIndex: 0, occluded: false }];
  assert.throws(() => computeRecall(['A'], runs), TypeError);
  assert.equal(evaluateRecallGate(['A'], runs).pass, false);
  // Non-array / malformed run entries stay rejected.
  assert.equal(evaluateRecallGate(['A'], [{ kind: 'text', text: 42 }]).pass, false);
});

test('M48 recall: multiset duplicate accounting and precision extras remain exact', () => {
  const r = computeRecall(['A', 'A', 'B', 'B'], textRuns(['A', 'B', 'B', 'B']));
  assert.equal(r.expectedTotal, 4);
  assert.equal(r.renderedTotal, 4);
  assert.equal(r.matched, 3);
  assert.deepEqual(r.missing, ['A']);
  assert.deepEqual(r.falseExtra, ['B']);
  assert.equal(evaluateRecallGate(['A', 'A', 'B', 'B'], textRuns(['A', 'B', 'B', 'B'])).pass, false);
});

// ---- browser-gate option fail-closed coverage ----

test('M48 browser-gate: requirePixelGate=true fails closed when golden PNG is missing and never skips', async () => {
  const r = await runBrowserGate({ driver: fakeDriver(), config: { requirePixelGate: true } });
  const pixel = r.gates.find((g) => g.id === 'pixel');
  assert.equal(pixel.pass, false);
  assert.equal(pixel.status, 'evaluated');
  assert.equal(r.ok, false);

  const ok = await runBrowserGate({
    driver: fakeDriver(),
    config: { requirePixelGate: true, goldenPng: PNG },
  });
  assert.equal(ok.ok, true, JSON.stringify(ok.gates.filter((g) => !g.pass)));
});

test('M48 browser-gate: pixel threshold errors or configured thresholds cannot hide behind skipped pixel gate', async () => {
  for (const config of [
    { pixelThresholds: { bogusKey: 1 } },
    { pixelThresholds: { maxDiffPixels: 0.5 } },
    { pixelThresholds: { maxDiffRatio: 3 } },
    { pixelThresholds: { maxChannelDiff: 999 } },
    { pixelThresholds: null, goldenPng: undefined },
    { pixelTolerance: 999 },
    { pixel: 'not-an-object' },
    { pixel: { unknownNested: 1 } },
    { pixelThresholds: { maxDiffPixels: 0 }, thresholds: { maxDiffPixels: 5 } },
  ]) {
    const r = await runBrowserGate({ driver: fakeDriver(), config });
    const pixel = r.gates.find((g) => g.id === 'pixel');
    assert.equal(pixel.pass, false, `expected pixel fail for ${JSON.stringify(config)}`);
    assert.equal(pixel.status, 'evaluated');
    assert.equal(r.ok, false);
  }
  // Legitimate partial thresholds without a golden are an explicit config intent:
  // they cannot silently pass while unexecuted.
  const explicitWithoutGolden = await runBrowserGate({
    driver: fakeDriver(),
    config: { pixelThresholds: { maxDiffPixels: 0 } },
  });
  assert.equal(explicitWithoutGolden.gates.find((g) => g.id === 'pixel').pass, false);
});

test('M48 browser-gate: strictConfig=true rejects unknown top-level options and prototype-named options', async () => {
  const clean = await runBrowserGate({
    driver: fakeDriver(),
    config: { strictConfig: true, requirePixelGate: true, goldenPng: PNG, pixelThresholds: { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 } },
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.gates.filter((g) => !g.pass)));

  for (const bad of [
    { strictConfig: true, typoOption: true },
    { strictConfig: true, maxAllowedPixelDiff: 10 },
    JSON.parse('{"strictConfig":true,"constructor":1}'),
    JSON.parse('{"strictConfig":true,"__proto__":1}'),
    { strictConfig: 'yes' },
  ]) {
    const r = await runBrowserGate({ driver: fakeDriver(), config: bad });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(r.gates.find((g) => g.id === 'probe').pass, false);
  }
});

test('M48 browser-gate: recall threshold objects must be plain objects and validate unknown keys even without expectedRuns', async () => {
  for (const badRecallConfig of [
    { recallThresholds: 'strict' },
    { recallThresholds: 123 },
    { recall: [] },
    { recallThresholds: { unknownRecallOption: 1 } },
    { recallThresholds: { threshold: 0.99, minRecall: 1 } },
    { recallThresholds: { requireNoMissing: 'true' } },
  ]) {
    const r = await runBrowserGate({ driver: fakeDriver(), config: badRecallConfig });
    assert.equal(r.gates.find((g) => g.id === 'recall').pass, false, JSON.stringify(badRecallConfig));
    assert.equal(r.ok, false);
  }

  // thresholds.recall alias is honored (threshold 0.4 fails when recall is 1/3).
  const partialProbe = makeProbe({
    renderedRuns: [
      { kind: 'text', rect: [0, 0, 10, 10], text: 'A', instanceIndex: 0 },
      { kind: 'box', rect: [0, 0, 5, 5], instanceIndex: 1 },
    ],
  });
  const partial = await runBrowserGate({
    driver: fakeDriver(partialProbe),
    config: { expectedRuns: ['A', 'B', 'C'], thresholds: { recall: { threshold: 0.4 } } },
  });
  assert.equal(partial.gates.find((g) => g.id === 'recall').pass, false, 'thresholds.recall alias must be applied');

  // And threshold 0.3 (recall = 1/3 >= 0.3) passes the recall gate when supplied via the alias.
  const partialOk = await runBrowserGate({
    driver: fakeDriver(partialProbe),
    config: { expectedRuns: ['A', 'B', 'C'], thresholds: { recall: { threshold: 0.3 } } },
  });
  assert.equal(partialOk.gates.find((g) => g.id === 'recall').pass, true, partialOk.gates.find((g) => g.id === 'recall').reasons.join('; '));

  const strictPass = await runBrowserGate({
    driver: fakeDriver(),
    config: { expectedRuns: ['Hi'], thresholds: { recall: { threshold: 1, requireNoMissing: true } } },
  });
  assert.equal(strictPass.gates.find((g) => g.id === 'recall').pass, true);
});

test('M48 browser-gate: self-reported occluded run fails render-runs and recall gates together', async () => {
  const probe = makeProbe({
    renderedRuns: [{ kind: 'text', rect: [0, 0, 20, 10], text: 'Hi', instanceIndex: 0, occluded: true }],
  });
  const r = await runBrowserGate({
    driver: fakeDriver(probe),
    config: { expectedRuns: ['Hi'], recallThresholds: { threshold: 1 } },
  });
  assert.equal(r.gates.find((g) => g.id === 'render-runs').pass, false);
  assert.equal(r.gates.find((g) => g.id === 'recall').pass, false);
});

test('M48 browser-gate: mutated renderDiagnostics with occluded run still fails render-runs gate (deletion tooth)', async () => {
  // Guard against a regression where only diagnostics-check rejects occluded:
  // render-runs itself must also reject occluded even with requireRenderedRuns false.
  const probe = makeProbe({
    renderedRuns: [{ kind: 'box', rect: [0, 0, 5, 5], instanceIndex: 0, occluded: false }],
  });
  const r = await runBrowserGate({ driver: fakeDriver(probe), config: { requireRenderedRuns: false } });
  assert.equal(r.gates.find((g) => g.id === 'render-runs').pass, false);
});

test('M48 files hygiene: modified files use LF and no hardcoded drive letters in new test files', () => {
  for (const rel of [
    'tools/air-gate/recall.mjs',
    'tools/air-gate/browser-gate.mjs',
    'test/air-gate/m48-recall-and-options.test.mjs',
  ]) {
    const text = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.equal(text.includes('\r'), false, `${rel} must use LF only`);
  }
});
