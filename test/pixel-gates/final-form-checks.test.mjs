import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OFFICIAL_GATE_THRESHOLDS, IR_VS_OLD_THRESHOLDS } from '../../tools/pixel-gates/metrics.mjs';
import {
  FINAL_FORM_PIXEL_GATE_SCHEMA,
  FINAL_FORM_PIXEL_GATE_SCHEMA_VERSION,
  FINAL_FORM_GOLDEN_KIND,
  FINAL_FORM_GOLDEN_PROVENANCE,
  FINAL_FORM_THRESHOLDS,
  FINAL_FORM_CHECK_IDS,
  evaluatePixelGatesFinalForm,
  default as defaultEvaluate,
} from '../../tools/pixel-gates/final-form-checks.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CHECKS_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-checks.mjs');
const CORPUS_MODULE_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-corpus.mjs');
const CORPUS_JSON_PATH = path.join(AUDIT_ROOT, 'tools', 'pixel-gates', 'final-form-corpus.json');
const M47_REPORT_PATH = path.join(AUDIT_ROOT, 'reports', 'pixel-gates', 'pixel-gates-results.json');

function makeArm() {
  return {
    vsChrome: {
      paint: 0,
      blob: 0,
      blobDelta: 32,
      ink: 0.1,
      inkMass: 0.02,
      textEnabled: true,
      textRectsCount: 12,
      textMismatches: 0,
      passFlags: { paint: true, blob: true, ink: true, inkMass: true, box: true, pixelsAndText: true },
      boxVsChrome: {
        pass: true,
        maxBoxDelta: 0,
        maxBoxDeltaAt: null,
        rectDiffCount: 0,
        comparedCount: 32,
        onlyReference: [],
        onlyAdapted: [],
      },
      maxBoxDeltaVsChrome: 0,
      pass: true,
    },
    irVsOld: {
      deltaGt4Pixels: 0,
      maxDelta: 0,
      diffPixels: 0,
      pass: true,
      pixelPass: true,
      boxVsDom: { pass: true, maxBoxDelta: 0, maxBoxDeltaAt: null, rectDiffCount: 0, comparedCount: 32 },
    },
  };
}

function makeEntry(dpr, viewport = { width: 390, height: 844 }) {
  return {
    dpr,
    gameId: 'boxhead',
    screen: 'menu',
    viewport: { ...viewport },
    windowDevicePixelRatio: dpr,
    expectedPngSize: { width: viewport.width * dpr, height: viewport.height * dpr },
    canvasInfo: {
      width: viewport.width,
      height: viewport.height,
      renderScale: dpr,
      drawingBufferWidth: viewport.width * dpr,
      drawingBufferHeight: viewport.height * dpr,
    },
    pageErrors: [],
    consoleErrors: [],
    domBoxesSampleCount: 32,
    arms: { irAlignedTemplate: makeArm() },
    negativeControls: {
      slotShift2px: { gateToothVerified: true, passGateAfterInjection: false, deltaGt4Pixels: 100, maxDelta: 200 },
      colorInvert: { gateToothVerified: true, passGateAfterInjection: false, deltaGt4Pixels: 1500, maxDelta: 200 },
      boxPlus1px: { gateToothVerified: true, passGateAfterInjection: false, detectedMaxBoxDelta: 1 },
      restoredCleanAfterNegativeControls: { pass: true, deltaGt4Pixels: 0, maxDelta: 0 },
    },
    wrapperSelfCheck: {
      oldPipeline: { pass: true, deltaGt4Pixels: 0, maxDelta: 0 },
      irOriginal: { pass: true, deltaGt4Pixels: 0, maxDelta: 0 },
      irAlignedTemplate: { pass: true, deltaGt4Pixels: 0, maxDelta: 0 },
    },
  };
}

function makeValidReport() {
  return {
    schemaVersion: 1,
    state: 'base',
    environment: { browserVersion: 'Chrome/159.0.0.0', os: 'test-os' },
    pipelineMode: 'webgl2',
    zeroDomUi: true,
    domUiCount: 0,
    golden: {
      goldenKind: FINAL_FORM_GOLDEN_KIND,
      goldenProvenance: FINAL_FORM_GOLDEN_PROVENANCE,
      goldenLocalOnly: true,
      evidence: ['original-Chrome capture fixture (mocked unit-test provenance, not a real measurement)'],
    },
    config: {
      dprList: [1, 2],
      officialThresholds: { ...OFFICIAL_GATE_THRESHOLDS },
      irVsOldThresholds: { deltaGt4: 0, maxDelta: 2 },
    },
    perDpr: { dpr1: makeEntry(1), dpr2: makeEntry(2) },
    summary: {
      dpr1: {
        negativeControlsPass: true,
        wrapperSelfCheckPass: true,
        'irAlignedTemplate.vsChrome': { pass: true, paint: 0, blob: 0, maxBoxDelta: 0 },
      },
      dpr2: {
        negativeControlsPass: true,
        wrapperSelfCheckPass: true,
        'irAlignedTemplate.vsChrome': { pass: true, paint: 0, blob: 0, maxBoxDelta: 0 },
      },
    },
  };
}

function expectPass(report, options) {
  const before = JSON.stringify(report);
  const out = evaluatePixelGatesFinalForm(report, options);
  assert.equal(out.pass, true, `expected pass, got: ${out.reasons.join(' | ')}`);
  assert.equal(out.ok, true);
  assert.equal(out.status, 'pass');
  assert.deepEqual(out.failedChecks, []);
  assert.deepEqual(out.reasons, []);
  for (const id of FINAL_FORM_CHECK_IDS) {
    assert.equal(out.checks[id].pass, true, `${id} should pass`);
    assert.deepEqual(out.checks[id].reasons, []);
  }
  assert.equal(JSON.stringify(report), before, 'report must not be mutated');
  return out;
}

function expectFail(report, checkId, pattern, options) {
  const before = JSON.stringify(report);
  const out = evaluatePixelGatesFinalForm(report, options);
  assert.equal(out.pass, false, `expected fail on ${checkId}`);
  assert.equal(out.ok, false);
  assert.equal(out.checks[checkId].pass, false, `expected ${checkId} failed; reasons: ${out.reasons.join(' | ')}`);
  assert.ok(out.failedChecks.includes(checkId), `failedChecks missing ${checkId}: ${out.failedChecks.join(',')}`);
  if (pattern) assert.match(out.checks[checkId].reasons.join('\n'), pattern);
  assert.equal(out.windowValid, false);
  assert.equal(out.perfClaim, false);
  assert.equal(JSON.stringify(report), before, 'report must not be mutated');
  return out;
}

test('final-form checks: modules stay pure (LF, no node:, no eval, no browser globals) with frozen exported API', () => {
  for (const file of [CHECKS_PATH, CORPUS_MODULE_PATH, CORPUS_JSON_PATH]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('\r'), false, `${path.basename(file)} must use LF line endings`);
  }
  for (const file of [CHECKS_PATH, CORPUS_MODULE_PATH]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/from\s+['"]node:/.test(text), false, `${path.basename(file)} must not import node: builtins`);
    assert.equal(/import\s*\(\s*['"]node:/.test(text), false, `${path.basename(file)} must not dynamically import node: builtins`);
    assert.equal(/\beval\s*\(/.test(text), false, `${path.basename(file)} must not contain eval(`);
    assert.equal(/\bnew\s+Function\b/.test(text), false, `${path.basename(file)} must not contain new Function`);
    assert.equal(/\bwindow\b/.test(text), false, `${path.basename(file)} must not reference a browser window global`);
    assert.equal(/\bdocument\b/.test(text), false, `${path.basename(file)} must not reference a browser document global`);
  }
  assert.equal(defaultEvaluate, evaluatePixelGatesFinalForm);
  assert.equal(FINAL_FORM_PIXEL_GATE_SCHEMA, 'pixel-gates-final-form-gate/1');
  assert.equal(FINAL_FORM_PIXEL_GATE_SCHEMA_VERSION, 1);
  assert.equal(FINAL_FORM_GOLDEN_KIND, 'official-golden');
  assert.equal(FINAL_FORM_GOLDEN_PROVENANCE, 'official-chrome');
  assert.deepEqual([...FINAL_FORM_CHECK_IDS], [
    'config', 'thresholds', 'golden-provenance', 'coverage-dpr-viewport', 'arms', 'pixel-vs-chrome',
    'text-ink', 'ir-vs-old', 'box-delta', 'negative-controls', 'wrapper-self-check', 'evidence-hygiene',
  ]);
  assert.equal(Object.isFrozen(FINAL_FORM_CHECK_IDS), true);
  assert.equal(Object.isFrozen(FINAL_FORM_THRESHOLDS), true);
  assert.deepEqual(FINAL_FORM_THRESHOLDS, {
    paintMax: OFFICIAL_GATE_THRESHOLDS.paintMax,
    blobMax: OFFICIAL_GATE_THRESHOLDS.blobMax,
    blobDelta: OFFICIAL_GATE_THRESHOLDS.blobDelta,
    inkMax: OFFICIAL_GATE_THRESHOLDS.inkMax,
    inkMassMax: OFFICIAL_GATE_THRESHOLDS.inkMassMax,
    boxMaxDelta: OFFICIAL_GATE_THRESHOLDS.boxMaxDelta,
    pixelmatchThreshold: OFFICIAL_GATE_THRESHOLDS.pixelmatchThreshold,
    edgeGradientThreshold: OFFICIAL_GATE_THRESHOLDS.edgeGradientThreshold,
    deltaGt4Max: IR_VS_OLD_THRESHOLDS.deltaGt4Max,
    maxDeltaMax: IR_VS_OLD_THRESHOLDS.maxDeltaMax,
  });
  assert.equal(FINAL_FORM_THRESHOLDS.paintMax, 0.005);
  assert.equal(FINAL_FORM_THRESHOLDS.blobMax, 16);
  assert.equal(FINAL_FORM_THRESHOLDS.blobDelta, 32);
  assert.equal(FINAL_FORM_THRESHOLDS.inkMax, 0.5);
  assert.equal(FINAL_FORM_THRESHOLDS.inkMassMax, 0.15);
  assert.equal(FINAL_FORM_THRESHOLDS.boxMaxDelta, 0.5);
  assert.equal(FINAL_FORM_THRESHOLDS.pixelmatchThreshold, 0.12);
  assert.equal(FINAL_FORM_THRESHOLDS.edgeGradientThreshold, 8);
  assert.equal(FINAL_FORM_THRESHOLDS.deltaGt4Max, 0);
  assert.equal(FINAL_FORM_THRESHOLDS.maxDeltaMax, 2);
  assert.throws(() => { FINAL_FORM_THRESHOLDS.paintMax = 0.05; }, TypeError);
  assert.equal(FINAL_FORM_THRESHOLDS.paintMax, 0.005);
});

test('final-form checks: valid mocked report passes all 12 checks with deterministic, honest output', () => {
  const report = makeValidReport();
  const out = expectPass(report);
  assert.equal(out.schema, FINAL_FORM_PIXEL_GATE_SCHEMA);
  assert.equal(out.schemaVersion, FINAL_FORM_PIXEL_GATE_SCHEMA_VERSION);
  assert.equal(out.gate, 'pixel-gates-final-form');
  assert.deepEqual(out.checkIds, [...FINAL_FORM_CHECK_IDS]);
  assert.equal(out.windowValid, false);
  assert.equal(out.perfClaim, false);
  assert.deepEqual(out.thresholds, { ...FINAL_FORM_THRESHOLDS });
  assert.deepEqual(out.resolvedThresholds, { ...FINAL_FORM_THRESHOLDS });
  assert.notEqual(out.thresholds, FINAL_FORM_THRESHOLDS);
  assert.notEqual(out.resolvedThresholds, out.thresholds);
  assert.deepEqual(out.dprsChecked, [1, 2]);
  assert.equal(out.cellsChecked, 2);
  assert.equal(out.armsChecked, 2);
  assert.deepEqual(out.cells, [
    { cellId: 'boxhead|menu|390x844@dpr1', dpr: 1, gameId: 'boxhead', screen: 'menu', viewport: { width: 390, height: 844 } },
    { cellId: 'boxhead|menu|390x844@dpr2', dpr: 2, gameId: 'boxhead', screen: 'menu', viewport: { width: 390, height: 844 } },
  ]);
  const again = evaluatePixelGatesFinalForm(makeValidReport());
  assert.deepEqual(again, out, 'identical inputs must yield deep-equal deterministic output');
  out.resolvedThresholds.paintMax = 0.9;
  assert.equal(FINAL_FORM_THRESHOLDS.paintMax, 0.005, 'returned thresholds must not alias the module constant');
});

test('final-form checks: valid updated/webgl2-3d 1280x800 report with textRects arrays and tightened thresholds passes', () => {
  const report = makeValidReport();
  report.state = 'updated';
  report.pipelineMode = 'webgl2-3d';
  const viewport = { width: 1280, height: 800 };
  report.perDpr.dpr1 = makeEntry(1, viewport);
  report.perDpr.dpr2 = makeEntry(2, viewport);
  report.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRects = [{ id: 't1' }, { id: 't2' }];
  delete report.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRectsCount;
  report.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textRectsCount = 2;
  report.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textRects = [{ id: 't1' }, { id: 't2' }];
  const out = expectPass(report, {
    expectedDprs: [2, 1],
    expectedGames: ['boxhead'],
    expectedScreens: ['menu'],
    expectedArms: ['irAlignedTemplate'],
    requireTextGate: true,
    requireNegativeControls: true,
    thresholds: {
      paintMax: 0.004,
      blobMax: 8,
      boxMaxDelta: 0.25,
      inkMax: 0.4,
      inkMassMax: 0.1,
      pixelmatchThreshold: 0.1,
      edgeGradientThreshold: 9,
      deltaGt4Max: 0,
      maxDeltaMax: 1,
    },
  });
  assert.equal(out.resolvedThresholds.paintMax, 0.004);
  assert.equal(out.resolvedThresholds.blobMax, 8);
  assert.equal(out.resolvedThresholds.inkMassMax, 0.1);
  assert.equal(out.resolvedThresholds.edgeGradientThreshold, 9);
  assert.equal(out.resolvedThresholds.maxDeltaMax, 1);
  assert.equal(out.cells[0].cellId, 'boxhead|menu|1280x800@dpr1');
  assert.equal(out.cells[1].cellId, 'boxhead|menu|1280x800@dpr2');
  assert.equal(FINAL_FORM_THRESHOLDS.paintMax, 0.005);
});

test('final-form checks: real M47 pixel-gates report is rejected fail-closed (non-text legacy fixture is not final-form evidence)', () => {
  const report = JSON.parse(fs.readFileSync(M47_REPORT_PATH, 'utf8'));
  const before = JSON.stringify(report);
  const out = evaluatePixelGatesFinalForm(report);
  assert.equal(out.pass, false);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'invalid');
  assert.equal(out.windowValid, false);
  assert.equal(out.perfClaim, false);
  for (const id of ['config', 'golden-provenance', 'coverage-dpr-viewport', 'text-ink', 'evidence-hygiene']) {
    assert.equal(out.checks[id].pass, false, id);
    assert.ok(out.failedChecks.includes(id), id);
  }
  assert.match(out.checks.config.reasons.join('\n'), /pipelineMode missing/);
  assert.match(out.checks['golden-provenance'].reasons.join('\n'), /report\.golden missing/);
  assert.match(out.checks['text-ink'].reasons.join('\n'), /textEnabled/);
  assert.match(out.checks['coverage-dpr-viewport'].reasons.join('\n'), /dpr1\.gameId missing/);
  assert.match(out.checks['coverage-dpr-viewport'].reasons.join('\n'), /dpr1\.viewport must be/);
  assert.match(out.checks['evidence-hygiene'].reasons.join('\n'), /valid viewport/);
  assert.equal(JSON.stringify(report), before, 'committed report must not be mutated');
});

test('final-form checks: hostile and non-object inputs never throw and fail closed', () => {
  for (const input of [null, undefined, [], 'x', 42, true, new Date(), () => {}]) {
    const out = evaluatePixelGatesFinalForm(input);
    assert.equal(out.pass, false);
    assert.equal(out.status, 'invalid');
    assert.equal(out.windowValid, false);
    assert.equal(out.perfClaim, false);
    assert.equal(out.checks.config.pass, false);
    assert.match(out.checks.config.reasons.join('\n'), /report must be a plain object/);
    assert.deepEqual(out.dprsChecked, []);
    assert.equal(out.cellsChecked, 0);
    assert.equal(out.armsChecked, 0);
    for (const id of FINAL_FORM_CHECK_IDS) assert.equal(out.checks[id].pass, false, id);
  }
  const empty = evaluatePixelGatesFinalForm({});
  assert.equal(empty.pass, false);
  assert.equal(empty.status, 'invalid');
  assert.match(empty.checks.config.reasons.join('\n'), /pipelineMode missing/);

  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'schemaVersion', { enumerable: true, get() { throw new Error('boom'); } });
  const getterOut = evaluatePixelGatesFinalForm(throwingGetter);
  assert.equal(getterOut.pass, false);
  assert.equal(getterOut.status, 'invalid');
  assert.match(getterOut.reasons.join('\n'), /evaluation failed closed: boom/);
  for (const id of FINAL_FORM_CHECK_IDS) assert.equal(getterOut.checks[id].pass, false);

  const hostileOptions = {};
  Object.defineProperty(hostileOptions, 'thresholds', { enumerable: true, get() { throw new Error('opt boom'); } });
  const optOut = evaluatePixelGatesFinalForm(makeValidReport(), hostileOptions);
  assert.equal(optOut.pass, false);
  assert.match(optOut.reasons.join('\n'), /evaluation failed closed: opt boom/);
});

test('final-form checks: unknown or malformed options fail config closed (no relaxation)', () => {
  for (const options of [null, 'x', 42, [], { bogus: true }]) {
    const out = evaluatePixelGatesFinalForm(makeValidReport(), options);
    assert.equal(out.pass, false);
    assert.equal(out.status, 'invalid');
    assert.equal(out.checks.config.pass, false);
  }
  expectFail(makeValidReport(), 'config', /unknown option: bogus/, { bogus: true });
  for (const flag of ['requireTextGate', 'requireNegativeControls']) {
    const off = expectFail(makeValidReport(), 'config', new RegExp(`${flag} cannot be false`), { [flag]: false });
    assert.equal(off.checks.config.status, 'invalid');
    expectFail(makeValidReport(), 'config', /must be boolean/, { [flag]: 'true' });
  }
  for (const value of [[1], [1, 2, 3], [1, 1, 2], [0, 1], [1, 2.5], '1,2', [], [1, '2']]) {
    const out = evaluatePixelGatesFinalForm(makeValidReport(), { expectedDprs: value });
    assert.equal(out.pass, false, JSON.stringify(value));
    assert.equal(out.checks.config.pass, false, JSON.stringify(value));
  }
  expectFail(makeValidReport(), 'config', /expectedDprs must be exactly 1,2/, { expectedDprs: [1] });
  for (const key of ['expectedGames', 'expectedScreens', 'expectedArms']) {
    for (const value of ['boxhead', [], [''], [1], ['boxhead', 'boxhead']]) {
      const out = evaluatePixelGatesFinalForm(makeValidReport(), { [key]: value });
      assert.equal(out.pass, false, `${key}=${JSON.stringify(value)}`);
      assert.equal(out.checks.config.pass, false, `${key}=${JSON.stringify(value)}`);
    }
  }
  expectFail(makeValidReport(), 'config', /expectedGames contains unregistered game bogus/, { expectedGames: ['bogus'] });
});

test('final-form checks: thresholds may be tightened, never loosened or malformed', () => {
  const tightened = expectPass(makeValidReport(), {
    thresholds: {
      paintMax: 0.004,
      blobMax: 8,
      boxMaxDelta: 0.25,
      inkMax: 0.4,
      inkMassMax: 0.1,
      pixelmatchThreshold: 0.1,
      edgeGradientThreshold: 9,
      deltaGt4Max: 0,
      maxDeltaMax: 1,
    },
  });
  assert.deepEqual(tightened.resolvedThresholds, {
    ...FINAL_FORM_THRESHOLDS,
    paintMax: 0.004,
    blobMax: 8,
    boxMaxDelta: 0.25,
    inkMax: 0.4,
    inkMassMax: 0.1,
    pixelmatchThreshold: 0.1,
    edgeGradientThreshold: 9,
    deltaGt4Max: 0,
    maxDeltaMax: 1,
  });
  assert.deepEqual(tightened.thresholds, { ...FINAL_FORM_THRESHOLDS });

  // Near-threshold report passes defaults but fails the tightened gates.
  const near = makeValidReport();
  for (const entry of Object.values(near.perDpr)) {
    const arm = entry.arms.irAlignedTemplate;
    arm.vsChrome.paint = 0.004;
    arm.vsChrome.blob = 8;
    arm.vsChrome.ink = 0.45;
    arm.vsChrome.inkMass = 0.12;
    arm.vsChrome.boxVsChrome.maxBoxDelta = 0.3;
    arm.vsChrome.maxBoxDeltaVsChrome = 0.3;
    arm.irVsOld.maxDelta = 1.5;
  }
  near.summary.dpr1['irAlignedTemplate.vsChrome'] = { pass: true, paint: 0.004, blob: 8, maxBoxDelta: 0.3 };
  near.summary.dpr2['irAlignedTemplate.vsChrome'] = { pass: true, paint: 0.004, blob: 8, maxBoxDelta: 0.3 };
  expectPass(near);
  const tightOut = evaluatePixelGatesFinalForm(near, {
    thresholds: {
      paintMax: 0.003, blobMax: 7, boxMaxDelta: 0.25, inkMax: 0.4, inkMassMax: 0.1, maxDeltaMax: 1, edgeGradientThreshold: 12,
    },
  });
  assert.equal(tightOut.pass, false);
  for (const id of ['pixel-vs-chrome', 'text-ink', 'box-delta', 'ir-vs-old']) {
    assert.equal(tightOut.checks[id].pass, false, id);
  }

  const loosening = [
    ['paintMax', 0.006], ['blobMax', 17], ['blobDelta', 33], ['boxMaxDelta', 0.51],
    ['inkMax', 0.51], ['inkMassMax', 0.151], ['pixelmatchThreshold', 0.13],
    ['deltaGt4Max', 1], ['maxDeltaMax', 3], ['edgeGradientThreshold', 7],
  ];
  for (const [key, value] of loosening) {
    const out = evaluatePixelGatesFinalForm(makeValidReport(), { thresholds: { [key]: value } });
    assert.equal(out.pass, false, key);
    assert.equal(out.checks.thresholds.pass, false, key);
    assert.equal(out.checks.thresholds.status, 'invalid', key);
    assert.ok(out.checks.thresholds.reasons.some((reason) => reason.includes('relaxation refused')), `${key}: ${out.checks.thresholds.reasons.join(' ')}`);
    assert.deepEqual(out.failedChecks, ['thresholds']);
    assert.deepEqual(out.resolvedThresholds, { ...FINAL_FORM_THRESHOLDS });
  }

  const malformed = [
    ['paintMax', -0.01, /non-negative finite/],
    ['inkMax', NaN, /non-negative finite/],
    ['blobMax', Infinity, /non-negative finite/],
    ['inkMassMax', '0.1', /non-negative finite/],
    ['blobMax', 8.5, /must be an integer/],
    ['blobDelta', 16.5, /must be an integer/],
    ['deltaGt4Max', 0.5, /exceeds frozen maximum 0/],
    ['bogus', 1, /unknown threshold key: bogus/],
  ];
  for (const [key, value, pattern] of malformed) {
    const out = evaluatePixelGatesFinalForm(makeValidReport(), { thresholds: { [key]: value } });
    assert.equal(out.pass, false, key);
    assert.equal(out.checks.thresholds.pass, false, key);
    assert.match(out.checks.thresholds.reasons.join('\n'), pattern, key);
  }
  for (const raw of [null, [], 'x', 42]) {
    const out = evaluatePixelGatesFinalForm(makeValidReport(), { thresholds: raw });
    assert.equal(out.pass, false);
    assert.equal(out.checks.thresholds.pass, false);
    assert.match(out.checks.thresholds.reasons.join('\n'), /thresholds must be a plain object when provided/);
  }

  const blobTight = makeValidReport();
  for (const entry of Object.values(blobTight.perDpr)) entry.arms.irAlignedTemplate.vsChrome.blobDelta = 16;
  expectPass(blobTight, { thresholds: { blobDelta: 16 } });
  expectFail(makeValidReport(), 'pixel-vs-chrome', /blobDelta=32 must equal frozen 16/, { thresholds: { blobDelta: 16 } });
});

test('final-form checks: report-declared thresholds must match frozen values', () => {
  const good = makeValidReport();
  good.thresholds = { ...FINAL_FORM_THRESHOLDS };
  expectPass(good);
  const goodTight = makeValidReport();
  goodTight.thresholds = { ...FINAL_FORM_THRESHOLDS, paintMax: 0.004 };
  expectPass(goodTight, { thresholds: { paintMax: 0.004 } });
  const tampered = makeValidReport();
  tampered.thresholds = { ...FINAL_FORM_THRESHOLDS, paintMax: 0.01 };
  expectFail(tampered, 'thresholds', /report\.thresholds\.paintMax=0\.01 conflicts with frozen 0\.005/);
  const unknown = makeValidReport();
  unknown.thresholds = { ...FINAL_FORM_THRESHOLDS, bogus: 1 };
  expectFail(unknown, 'thresholds', /report\.thresholds has unknown key bogus/);
  const notObject = makeValidReport();
  notObject.thresholds = null;
  expectFail(notObject, 'thresholds', /report\.thresholds must be a plain object/);
  const cfgTamper = makeValidReport();
  cfgTamper.config.officialThresholds.paintMax = 0.5;
  expectFail(cfgTamper, 'thresholds', /officialThresholds\.paintMax=0\.5 conflicts with frozen 0\.005/);
  const cfgMissing = makeValidReport();
  delete cfgMissing.config.officialThresholds.edgeGradientThreshold;
  expectFail(cfgMissing, 'thresholds', /officialThresholds missing edgeGradientThreshold/);
  const cfgUnknown = makeValidReport();
  cfgUnknown.config.officialThresholds.bogus = 1;
  expectFail(cfgUnknown, 'thresholds', /officialThresholds has unknown key bogus/);
  const cfgNotObj = makeValidReport();
  cfgNotObj.config.officialThresholds = 'x';
  expectFail(cfgNotObj, 'thresholds', /officialThresholds must be a plain object/);
  const irTamper = makeValidReport();
  irTamper.config.irVsOldThresholds.maxDelta = 3;
  expectFail(irTamper, 'thresholds', /irVsOldThresholds\.maxDelta=3 conflicts with frozen 2/);
  const irUnknown = makeValidReport();
  irUnknown.config.irVsOldThresholds.bogus = 1;
  expectFail(irUnknown, 'thresholds', /irVsOldThresholds has unknown key bogus/);
  const irNotObj = makeValidReport();
  irNotObj.config.irVsOldThresholds = null;
  expectFail(irNotObj, 'thresholds', /irVsOldThresholds must be a plain object/);
});

test('final-form checks: golden provenance fails closed for missing, synthetic or empty evidence', () => {
  const cases = [
    ['missing golden', (r) => { delete r.golden; }, /report\.golden missing/],
    ['null golden', (r) => { r.golden = null; }, /report\.golden missing/],
    ['dom-mirror kind', (r) => { r.golden.goldenKind = 'dom-mirror'; }, /goldenKind must be official-golden/],
    ['ir kind', (r) => { r.golden.goldenKind = 'ir'; }, /goldenKind must be official-golden/],
    ['synthetic provenance', (r) => { r.golden.goldenProvenance = 'synthetic'; }, /goldenProvenance must be official-chrome/],
    ['sample provenance', (r) => { r.golden.goldenProvenance = 'sample'; }, /must be official-chrome/],
    ['non-local', (r) => { r.golden.goldenLocalOnly = false; }, /goldenLocalOnly must be true/],
    ['evidence missing', (r) => { delete r.golden.evidence; }, /golden\.evidence must be a non-empty array/],
    ['evidence empty', (r) => { r.golden.evidence = []; }, /golden\.evidence must be a non-empty array/],
    ['evidence empty string', (r) => { r.golden.evidence = ['']; }, /golden\.evidence entries/],
    ['evidence empty object', (r) => { r.golden.evidence = [{}]; }, /golden\.evidence entries/],
    ['evidence number', (r) => { r.golden.evidence = [42]; }, /golden\.evidence entries/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    const out = expectFail(report, 'golden-provenance', pattern);
    assert.equal(out.status, 'invalid', name);
    assert.equal(out.checks['golden-provenance'].status, 'invalid', name);
  }
  const objectEvidence = makeValidReport();
  objectEvidence.golden.evidence = [{ command: 'original-chrome capture', sha256: 'abc' }];
  expectPass(objectEvidence);
});

test('final-form checks: configuration and mode checks fail closed', () => {
  const cases = [
    ['missing pipelineMode', (r) => { delete r.pipelineMode; }, /pipelineMode missing/],
    ['canvas2d', (r) => { r.pipelineMode = 'canvas2d'; }, /pipelineMode canvas2d is forbidden/],
    ['overlay', (r) => { r.pipelineMode = 'overlay'; }, /overlay is forbidden/],
    ['dom', (r) => { r.pipelineMode = 'dom'; }, /dom is forbidden/],
    ['not webgl2', (r) => { r.pipelineMode = 'software'; }, /must start with webgl2/],
    ['webgl2 prefix trick', (r) => { r.pipelineMode = 'webgl2dom'; }, /must start with webgl2/],
    ['webgl2 empty suffix', (r) => { r.pipelineMode = 'webgl2-'; }, /must start with webgl2/],
    ['wrong case', (r) => { r.pipelineMode = 'WebGL2'; }, /must start with webgl2/],
    ['zeroDomUi false', (r) => { r.zeroDomUi = false; }, /zeroDomUi must not be false/],
    ['zeroDomUi missing', (r) => { delete r.zeroDomUi; }, /zeroDomUi must be true/],
    ['domUiCount 1', (r) => { r.domUiCount = 1; }, /domUiCount must be 0/],
    ['domUiCount missing', (r) => { delete r.domUiCount; }, /domUiCount must be 0/],
    ['domUiCount string', (r) => { r.domUiCount = '0'; }, /domUiCount must be 0/],
    ['schemaVersion 2', (r) => { r.schemaVersion = 2; }, /schemaVersion must be 1/],
    ['bad state', (r) => { r.state = 'paused'; }, /state must be base or updated/],
    ['config non-object', (r) => { r.config = 'x'; }, /report\.config must be a plain object/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    const out = expectFail(report, 'config', pattern);
    assert.equal(out.status, 'invalid', name);
  }
});

test('final-form checks: coverage checks require both DPRs, valid viewport, gameId/screen and bounded expected lists', () => {
  const noPerDpr = makeValidReport();
  delete noPerDpr.perDpr;
  const noPerDprOut = expectFail(noPerDpr, 'coverage-dpr-viewport', /perDpr missing/);
  assert.deepEqual(noPerDprOut.dprsChecked, []);
  assert.equal(noPerDprOut.cellsChecked, 0);

  const onlyDpr1 = makeValidReport();
  delete onlyDpr1.perDpr.dpr2;
  const onlyDpr1Out = expectFail(onlyDpr1, 'coverage-dpr-viewport', /perDpr\.dpr2 missing/);
  assert.deepEqual(onlyDpr1Out.dprsChecked, [1]);
  assert.equal(onlyDpr1Out.cellsChecked, 1);

  const extraDpr = makeValidReport();
  extraDpr.perDpr.dpr3 = makeEntry(3);
  expectFail(extraDpr, 'coverage-dpr-viewport', /perDpr has unexpected key dpr3/);

  const cases = [
    ['gameId missing', (r) => { delete r.perDpr.dpr1.gameId; }, /dpr1\.gameId missing/],
    ['screen missing', (r) => { delete r.perDpr.dpr2.screen; }, /dpr2\.screen missing/],
    ['viewport missing', (r) => { delete r.perDpr.dpr1.viewport; }, /dpr1\.viewport must be/],
    ['viewport width zero', (r) => { r.perDpr.dpr1.viewport.width = 0; }, /dpr1\.viewport must be/],
    ['viewport float', (r) => { r.perDpr.dpr2.viewport.height = 844.5; }, /dpr2\.viewport must be/],
    ['viewport string', (r) => { r.perDpr.dpr1.viewport = { width: '390', height: 844 }; }, /dpr1\.viewport must be/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'coverage-dpr-viewport', pattern);
  }
  expectFail(makeValidReport(), 'coverage-dpr-viewport', /gameId boxhead is not in expectedGames/, { expectedGames: ['clash-royale'] });
  expectFail(makeValidReport(), 'coverage-dpr-viewport', /screen menu is not in expectedScreens/, { expectedScreens: ['gameplay'] });

  const noEnv = makeValidReport();
  delete noEnv.environment;
  expectFail(noEnv, 'coverage-dpr-viewport', /environment missing/);
  const badEnv = makeValidReport();
  badEnv.environment.browserVersion = '';
  expectFail(badEnv, 'coverage-dpr-viewport', /environment\.browserVersion must be a non-empty string/);
  const numEnv = makeValidReport();
  numEnv.environment.browserVersion = 159;
  expectFail(numEnv, 'coverage-dpr-viewport', /browserVersion must be a non-empty string/);

  const badDprList = makeValidReport();
  badDprList.config.dprList = [1];
  expectFail(badDprList, 'coverage-dpr-viewport', /config\.dprList missing dpr 2/);
  const nonArrayDprList = makeValidReport();
  nonArrayDprList.config.dprList = '1,2';
  expectFail(nonArrayDprList, 'coverage-dpr-viewport', /config\.dprList must be an array/);
  const noDprList = makeValidReport();
  delete noDprList.config.dprList;
  expectPass(noDprList);
});

test('final-form checks: arms checks require candidate arm, allow reference context-only, and gate other candidate arms', () => {
  const noArms = makeValidReport();
  delete noArms.perDpr.dpr1.arms;
  expectFail(noArms, 'arms', /dpr1\.arms block missing/);
  const noPrimary = makeValidReport();
  delete noPrimary.perDpr.dpr2.arms.irAlignedTemplate;
  expectFail(noPrimary, 'arms', /required arm irAlignedTemplate missing/);
  const badPrimary = makeValidReport();
  badPrimary.perDpr.dpr1.arms.irAlignedTemplate = 'x';
  expectFail(badPrimary, 'arms', /required arm irAlignedTemplate missing/);

  // Reference arms (oldPipeline) are context-only: failing metrics must not gate the candidate.
  const withReference = makeValidReport();
  for (const entry of Object.values(withReference.perDpr)) {
    entry.arms.oldPipeline = {
      vsChrome: { paint: 0.9, blob: 999, pass: false },
      irVsOld: { deltaGt4Pixels: 1000, maxDelta: 200, pass: false, pixelPass: false },
    };
  }
  expectPass(withReference);

  const extraBad = makeValidReport();
  extraBad.perDpr.dpr1.arms.irOriginal = makeArm();
  extraBad.perDpr.dpr1.arms.irOriginal.irVsOld.deltaGt4Pixels = 5;
  expectFail(extraBad, 'ir-vs-old', /irOriginal\.irVsOld\.deltaGt4Pixels=5/);
  const extraNonObj = makeValidReport();
  extraNonObj.perDpr.dpr1.arms.irOriginal = 'x';
  expectFail(extraNonObj, 'arms', /arms\.irOriginal must be an object/);
  const extraBadChrome = makeValidReport();
  extraBadChrome.perDpr.dpr1.arms.irOriginal = makeArm();
  extraBadChrome.perDpr.dpr1.arms.irOriginal.vsChrome.paint = 0.5;
  expectFail(extraBadChrome, 'pixel-vs-chrome', /irOriginal\.vsChrome\.paint=0\.5 exceeds paintMax=0\.005/);

  const declared = makeValidReport();
  declared.perDpr.dpr1.requiredArms = ['irAlignedTemplate'];
  expectPass(declared);
  const declaredMissing = makeValidReport();
  declaredMissing.perDpr.dpr1.requiredArms = ['oldPipeline'];
  expectFail(declaredMissing, 'arms', /declared required arm oldPipeline missing/);
  const declaredBad = makeValidReport();
  declaredBad.perDpr.dpr1.requiredArms = 'irAlignedTemplate';
  expectFail(declaredBad, 'arms', /requiredArms must be an array/);
  expectFail(makeValidReport(), 'arms', /expected arm oldPipeline missing/, { expectedArms: ['oldPipeline'] });
  expectPass(makeValidReport(), { expectedArms: ['irAlignedTemplate'] });
});

test('final-form checks: box gate violations are routed to box-delta and fail closed at 0.5px', () => {
  const cases = [
    ['vsChrome box missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome; }, /boxVsChrome missing/],
    ['vsChrome box pass false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome.pass = false; }, /boxVsChrome\.pass is not true/],
    ['vsChrome box > 0.5', (r) => {
      r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome.maxBoxDelta = 0.51;
      r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.maxBoxDeltaVsChrome = 0.51;
    }, /exceeds boxMaxDelta=0\.5/],
    ['maxBoxDeltaVsChrome missing', (r) => { delete r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.maxBoxDeltaVsChrome; }, /maxBoxDeltaVsChrome must be numeric/],
    ['maxBoxDeltaVsChrome conflict', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.maxBoxDeltaVsChrome = 0.2; }, /conflicts with/],
    ['rectDiffCount 1', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.boxVsChrome.rectDiffCount = 1; }, /rectDiffCount must be 0/],
    ['comparedCount 0', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome.comparedCount = 0; }, /comparedCount must be a positive integer/],
    ['onlyReference nonempty', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome.onlyReference = ['x']; }, /onlyReference must be an empty array/],
    ['onlyAdapted missing', (r) => { delete r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.boxVsChrome.onlyAdapted; }, /onlyAdapted must be an empty array/],
    ['irVsOld box missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.boxVsDom; }, /boxVsDom missing/],
    ['irVsOld box > 0.5', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld.boxVsDom.maxBoxDelta = 0.6; }, /boxVsDom\.maxBoxDelta=0\.6 exceeds/],
    ['irVsOld box pass false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.boxVsDom.pass = false; }, /boxVsDom\.pass is not true/],
    ['irVsOld box rectDiff', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld.boxVsDom.rectDiffCount = 2; }, /boxVsDom\.rectDiffCount must be 0/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    const out = expectFail(report, 'box-delta', pattern);
    assert.equal(out.checks['box-delta'].status, 'fail', name);
  }

  const boundary = makeValidReport();
  for (const entry of Object.values(boundary.perDpr)) {
    const arm = entry.arms.irAlignedTemplate;
    arm.vsChrome.boxVsChrome.maxBoxDelta = 0.5;
    arm.vsChrome.maxBoxDeltaVsChrome = 0.5;
    arm.irVsOld.boxVsDom.maxBoxDelta = 0.5;
  }
  boundary.summary.dpr1['irAlignedTemplate.vsChrome'].maxBoxDelta = 0.5;
  boundary.summary.dpr2['irAlignedTemplate.vsChrome'].maxBoxDelta = 0.5;
  expectPass(boundary);

  const armBox = makeValidReport();
  armBox.perDpr.dpr1.arms.irAlignedTemplate.boxVsDom = { pass: true, maxBoxDelta: 0.6, maxBoxDeltaAt: null, rectDiffCount: 0, comparedCount: 4 };
  expectFail(armBox, 'box-delta', /arms\.irAlignedTemplate\.boxVsDom\.maxBoxDelta=0\.6 exceeds/);

  const noVs = makeValidReport();
  delete noVs.perDpr.dpr1.arms.irAlignedTemplate.vsChrome;
  const noVsOut = expectFail(noVs, 'pixel-vs-chrome', /vsChrome missing/);
  assert.equal(noVsOut.checks['box-delta'].pass, false);
  assert.equal(noVsOut.checks['text-ink'].pass, false);
});

test('final-form checks: vsChrome pixel gate fails closed on missing/tampered metrics and pass flags', () => {
  const cases = [
    ['missing vsChrome', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome; }, /vsChrome missing/],
    ['null vsChrome', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome = null; }, /vsChrome missing/],
    ['paint over', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.paint = 0.0051; }, /paint=0\.0051 exceeds paintMax=0\.005/],
    ['paint negative', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.paint = -0.001; }, /paint must be a non-negative finite number/],
    ['paint NaN', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.paint = NaN; }, /paint must be a non-negative finite number/],
    ['paint string', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.paint = '0'; }, /paint must be a non-negative finite number/],
    ['blob over', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.blob = 17; }, /blob=17 exceeds blobMax=16/],
    ['blob float', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.blob = 1.5; }, /blob must be a non-negative integer/],
    ['blob negative', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.blob = -1; }, /blob must be a non-negative integer/],
    ['blobDelta wrong', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.blobDelta = 31; }, /blobDelta=31 must equal frozen 32/],
    ['pass false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.pass = false; }, /vsChrome\.pass must be true/],
    ['pass missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.pass; }, /vsChrome\.pass must be true/],
    ['passFlags missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags; }, /passFlags missing/],
    ['paint flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.paint = false; }, /passFlags\.paint is false/],
    ['blob flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.blob = false; }, /passFlags\.blob is false/],
    ['ink flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.ink = false; }, /passFlags\.ink is false/],
    ['inkMass flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.inkMass = false; }, /passFlags\.inkMass is false/],
    ['box flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.box = false; }, /passFlags\.box is false/],
    ['pixelsAndText flag false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.pixelsAndText = false; }, /passFlags\.pixelsAndText is false/],
    ['flag non-boolean', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.passFlags.box = 'true'; }, /passFlags\.box must be boolean/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'pixel-vs-chrome', pattern);
  }
  const boundary = makeValidReport();
  for (const entry of Object.values(boundary.perDpr)) {
    entry.arms.irAlignedTemplate.vsChrome.paint = 0.005;
    entry.arms.irAlignedTemplate.vsChrome.blob = 16;
  }
  boundary.summary.dpr1['irAlignedTemplate.vsChrome'].paint = 0.005;
  boundary.summary.dpr1['irAlignedTemplate.vsChrome'].blob = 16;
  boundary.summary.dpr2['irAlignedTemplate.vsChrome'].paint = 0.005;
  boundary.summary.dpr2['irAlignedTemplate.vsChrome'].blob = 16;
  expectPass(boundary);
});

test('final-form checks: text/ink gate is mandatory, rejects empty textRects and nonzero textMismatches', () => {
  const cases = [
    ['textEnabled missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textEnabled; }, /textEnabled must be an explicit boolean/],
    ['textEnabled false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textEnabled = false; }, /textEnabled must be true/],
    ['textEnabled string', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textEnabled = 'true'; }, /textEnabled must be an explicit boolean/],
    ['ink missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.ink; }, /ink must be a finite number/],
    ['ink notApplicable', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.ink = 'notApplicable'; }, /ink must be a finite number/],
    ['ink NaN', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.ink = NaN; }, /ink must be a finite number/],
    ['ink negative', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.ink = -0.01; }, /ink=-0\.01 exceeds inkMax=0\.5/],
    ['ink over', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.ink = 0.5001; }, /ink=0\.5001 exceeds inkMax=0\.5/],
    ['inkMass missing', (r) => { delete r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.inkMass; }, /inkMass must be a finite number/],
    ['inkMass NaN', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.inkMass = NaN; }, /inkMass must be a finite number/],
    ['inkMass over', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.inkMass = 0.1501; }, /inkMass=0\.1501 exceeds inkMassMax=0\.15/],
    ['textRectsCount missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRectsCount; }, /textRectsCount must be a positive integer/],
    ['textRectsCount zero', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRectsCount = 0; }, /textRectsCount must be a positive integer/],
    ['textRectsCount float', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRectsCount = 1.5; }, /textRectsCount must be a positive integer/],
    ['textRects empty array', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRects = []; }, /textRects must be a non-empty array/],
    ['textRects non-array', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textRects = 'x'; }, /textRects must be a non-empty array/],
    ['textRectsCount conflict', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRects = [{ id: 'a' }]; }, /textRectsCount conflicts with vsChrome\.textRects length/],
    ['textMismatches missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textMismatches; }, /textMismatches must be 0/],
    ['textMismatches nonzero', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textMismatches = 1; }, /textMismatches=1 must be 0/],
    ['textMismatches negative', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textMismatches = -1; }, /textMismatches must be a non-negative integer/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'text-ink', pattern);
  }
  const boundary = makeValidReport();
  for (const entry of Object.values(boundary.perDpr)) {
    const vs = entry.arms.irAlignedTemplate.vsChrome;
    vs.ink = 0.5;
    vs.inkMass = 0.15;
    vs.textRects = [{ id: 'a' }, { id: 'b' }];
    delete vs.textRectsCount;
  }
  expectPass(boundary);
});

test('final-form checks: ink=0 with missing/empty textRects does not silently pass (M57 trap)', () => {
  const missing = makeValidReport();
  for (const entry of Object.values(missing.perDpr)) {
    entry.arms.irAlignedTemplate.vsChrome.ink = 0;
    delete entry.arms.irAlignedTemplate.vsChrome.textRectsCount;
  }
  expectFail(missing, 'text-ink', /textRectsCount must be a positive integer/);
  const emptyArr = makeValidReport();
  for (const entry of Object.values(emptyArr.perDpr)) {
    entry.arms.irAlignedTemplate.vsChrome.ink = 0;
    delete entry.arms.irAlignedTemplate.vsChrome.textRectsCount;
    entry.arms.irAlignedTemplate.vsChrome.textRects = [];
  }
  expectFail(emptyArr, 'text-ink', /textRects must be a non-empty array/);
});

test('final-form checks: irVsOld internal gate fails closed (delta>4=0, maxDelta<=2, pixelPass, boxVsDom routed to box-delta)', () => {
  const cases = [
    ['irVsOld missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld; }, /irVsOld missing/],
    ['irVsOld null', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld = null; }, /irVsOld missing/],
    ['deltaGt4 1', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.deltaGt4Pixels = 1; }, /deltaGt4Pixels=1 exceeds deltaGt4Max=0/],
    ['deltaGt4 negative', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.deltaGt4Pixels = -1; }, /deltaGt4Pixels must be a non-negative integer/],
    ['deltaGt4 float', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.deltaGt4Pixels = 0.5; }, /deltaGt4Pixels must be a non-negative integer/],
    ['maxDelta 2.1', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.maxDelta = 2.1; }, /maxDelta=2\.1 exceeds maxDeltaMax=2/],
    ['maxDelta NaN', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld.maxDelta = NaN; }, /maxDelta must be a non-negative finite number/],
    ['maxDelta string', (r) => { r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld.maxDelta = '0'; }, /maxDelta must be a non-negative finite number/],
    ['pass false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.pass = false; }, /irVsOld\.pass is not true/],
    ['pass missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.pass; }, /irVsOld\.pass is not true/],
    ['pixelPass false', (r) => { r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.pixelPass = false; }, /irVsOld\.pixelPass is not true/],
    ['pixelPass missing', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.pixelPass; }, /pixelPass is not true/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'ir-vs-old', pattern);
  }
  const boundary = makeValidReport();
  for (const entry of Object.values(boundary.perDpr)) entry.arms.irAlignedTemplate.irVsOld.maxDelta = 2;
  expectPass(boundary);

  const noBox = makeValidReport();
  delete noBox.perDpr.dpr1.arms.irAlignedTemplate.irVsOld.boxVsDom;
  const out = expectFail(noBox, 'box-delta', /boxVsDom missing/);
  assert.equal(out.checks['ir-vs-old'].pass, true);
});

test('final-form checks: negative controls must be present and must have proven gate teeth', () => {
  const noNc = makeValidReport();
  delete noNc.perDpr.dpr1.negativeControls;
  expectFail(noNc, 'negative-controls', /dpr1\.negativeControls missing/);
  const cases = [
    ['slotShift missing', (r) => { delete r.perDpr.dpr1.negativeControls.slotShift2px; }, /dpr1\.negativeControls\.slotShift2px missing/],
    ['colorInvert missing', (r) => { delete r.perDpr.dpr2.negativeControls.colorInvert; }, /dpr2\.negativeControls\.colorInvert missing/],
    ['boxPlus1px missing', (r) => { delete r.perDpr.dpr1.negativeControls.boxPlus1px; }, /boxPlus1px missing/],
    ['restored missing', (r) => { delete r.perDpr.dpr1.negativeControls.restoredCleanAfterNegativeControls; }, /restoredCleanAfterNegativeControls missing/],
    ['slot tooth false', (r) => { r.perDpr.dpr1.negativeControls.slotShift2px.gateToothVerified = false; }, /slotShift2px\.gateToothVerified must be true/],
    ['slot pass after injection', (r) => { r.perDpr.dpr1.negativeControls.slotShift2px.passGateAfterInjection = true; }, /slotShift2px\.passGateAfterInjection must be false/],
    ['slot delta 0', (r) => { r.perDpr.dpr1.negativeControls.slotShift2px.deltaGt4Pixels = 0; }, /slotShift2px\.deltaGt4Pixels must be a positive integer/],
    ['color tooth false', (r) => { r.perDpr.dpr2.negativeControls.colorInvert.gateToothVerified = false; }, /colorInvert\.gateToothVerified must be true/],
    ['color pass after injection', (r) => { r.perDpr.dpr2.negativeControls.colorInvert.passGateAfterInjection = true; }, /colorInvert\.passGateAfterInjection must be false/],
    ['color delta negative', (r) => { r.perDpr.dpr2.negativeControls.colorInvert.deltaGt4Pixels = -1; }, /colorInvert\.deltaGt4Pixels must be a positive integer/],
    ['box tooth false', (r) => { r.perDpr.dpr1.negativeControls.boxPlus1px.gateToothVerified = false; }, /boxPlus1px\.gateToothVerified must be true/],
    ['box pass after injection', (r) => { r.perDpr.dpr1.negativeControls.boxPlus1px.passGateAfterInjection = true; }, /boxPlus1px\.passGateAfterInjection must be false/],
    ['box detected at boundary', (r) => { r.perDpr.dpr1.negativeControls.boxPlus1px.detectedMaxBoxDelta = 0.5; }, /detectedMaxBoxDelta must exceed boxMaxDelta=0\.5/],
    ['box detected NaN', (r) => { r.perDpr.dpr1.negativeControls.boxPlus1px.detectedMaxBoxDelta = NaN; }, /detectedMaxBoxDelta must exceed/],
    ['restored pass false', (r) => { r.perDpr.dpr1.negativeControls.restoredCleanAfterNegativeControls.pass = false; }, /restoredCleanAfterNegativeControls\.pass must be true/],
    ['restored delta 1', (r) => { r.perDpr.dpr1.negativeControls.restoredCleanAfterNegativeControls.deltaGt4Pixels = 1; }, /restoredCleanAfterNegativeControls\.deltaGt4Pixels must be 0/],
    ['restored maxDelta 3', (r) => { r.perDpr.dpr1.negativeControls.restoredCleanAfterNegativeControls.maxDelta = 3; }, /restoredCleanAfterNegativeControls\.maxDelta exceeds/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'negative-controls', pattern);
  }
});

test('final-form checks: wrapper self-check must be present and clean for all three arms', () => {
  const missingBlock = makeValidReport();
  delete missingBlock.perDpr.dpr1.wrapperSelfCheck;
  expectFail(missingBlock, 'wrapper-self-check', /dpr1\.wrapperSelfCheck missing/);
  for (const arm of ['oldPipeline', 'irOriginal', 'irAlignedTemplate']) {
    const missing = makeValidReport();
    delete missing.perDpr.dpr2.wrapperSelfCheck[arm];
    expectFail(missing, 'wrapper-self-check', new RegExp(`wrapperSelfCheck\\.${arm} missing`));
    const passFalse = makeValidReport();
    passFalse.perDpr.dpr1.wrapperSelfCheck[arm].pass = false;
    expectFail(passFalse, 'wrapper-self-check', new RegExp(`wrapperSelfCheck\\.${arm}\\.pass is not true`));
    const delta = makeValidReport();
    delta.perDpr.dpr1.wrapperSelfCheck[arm].deltaGt4Pixels = 1;
    expectFail(delta, 'wrapper-self-check', new RegExp(`wrapperSelfCheck\\.${arm}\\.deltaGt4Pixels must be 0`));
    const maxD = makeValidReport();
    maxD.perDpr.dpr2.wrapperSelfCheck[arm].maxDelta = 3;
    expectFail(maxD, 'wrapper-self-check', new RegExp(`wrapperSelfCheck\\.${arm}\\.maxDelta exceeds`));
  }
  const nan = makeValidReport();
  nan.perDpr.dpr1.wrapperSelfCheck.oldPipeline.maxDelta = NaN;
  expectFail(nan, 'wrapper-self-check', /oldPipeline\.maxDelta exceeds/);
});

test('final-form checks: evidence hygiene requires exact PNG size, DPR/canvas readback, zero errors and consistent summary', () => {
  const cases = [
    ['dpr mismatch', (r) => { r.perDpr.dpr1.dpr = 2; }, /dpr1\.dpr must equal 1/],
    ['pageErrors nonempty', (r) => { r.perDpr.dpr1.pageErrors = ['boom']; }, /dpr1\.pageErrors must be an empty array/],
    ['pageErrors not array', (r) => { r.perDpr.dpr2.pageErrors = 'none'; }, /dpr2\.pageErrors must be an empty array/],
    ['consoleErrors nonempty', (r) => { r.perDpr.dpr2.consoleErrors = ['err']; }, /dpr2\.consoleErrors must be an empty array/],
    ['expectedPngSize missing', (r) => { delete r.perDpr.dpr1.expectedPngSize; }, /expectedPngSize missing/],
    ['expectedPngSize wrong', (r) => { r.perDpr.dpr2.expectedPngSize = { width: 390, height: 844 }; }, /expectedPngSize must be 780x1688/],
    ['windowDevicePixelRatio wrong', (r) => { r.perDpr.dpr1.windowDevicePixelRatio = 2; }, /windowDevicePixelRatio=2 must equal dpr 1/],
    ['windowDevicePixelRatio missing', (r) => { delete r.perDpr.dpr2.windowDevicePixelRatio; }, /windowDevicePixelRatio=undefined must equal dpr 2/],
    ['domBoxesSampleCount zero', (r) => { r.perDpr.dpr1.domBoxesSampleCount = 0; }, /domBoxesSampleCount must be a positive integer/],
    ['domBoxesSampleCount missing', (r) => { delete r.perDpr.dpr2.domBoxesSampleCount; }, /domBoxesSampleCount must be a positive integer/],
    ['canvasInfo missing', (r) => { delete r.perDpr.dpr1.canvasInfo; }, /dpr1\.canvasInfo missing/],
    ['canvasInfo width wrong', (r) => { r.perDpr.dpr1.canvasInfo.width = 391; }, /canvasInfo\.width must be 390 CSS px, got 391/],
    ['canvasInfo height wrong', (r) => { r.perDpr.dpr2.canvasInfo.height = 800; }, /canvasInfo\.height must be 844 CSS px, got 800/],
    ['drawingBufferWidth wrong', (r) => { r.perDpr.dpr2.canvasInfo.drawingBufferWidth = 390; }, /drawingBufferWidth must be 780, got 390/],
    ['drawingBufferHeight wrong', (r) => { r.perDpr.dpr1.canvasInfo.drawingBufferHeight = 900; }, /drawingBufferHeight must be 844, got 900/],
    ['cssWidth wrong', (r) => { r.perDpr.dpr1.canvasInfo.cssWidth = 391; }, /cssWidth must be 390, got 391/],
    ['renderScale wrong', (r) => { r.perDpr.dpr2.canvasInfo.renderScale = 1; }, /renderScale=1 must equal dpr 2/],
    ['renderScale missing', (r) => { delete r.perDpr.dpr1.canvasInfo.renderScale; }, /renderScale=undefined must equal dpr 1/],
    ['summary missing', (r) => { delete r.summary; }, /summary missing/],
    ['summary dpr2 missing', (r) => { delete r.summary.dpr2; }, /summary\.dpr2 missing/],
    ['summary negativeControlsPass false', (r) => { r.summary.dpr1.negativeControlsPass = false; }, /summary\.dpr1\.negativeControlsPass must be true/],
    ['summary wrapperSelfCheckPass false', (r) => { r.summary.dpr2.wrapperSelfCheckPass = false; }, /summary\.dpr2\.wrapperSelfCheckPass must be true/],
    ['summary vsChrome missing', (r) => { delete r.summary.dpr1['irAlignedTemplate.vsChrome']; }, /summary\.dpr1\.irAlignedTemplate\.vsChrome missing/],
    ['summary pass conflict', (r) => { r.summary.dpr1['irAlignedTemplate.vsChrome'].pass = false; }, /vsChrome\.pass conflicts with perDpr/],
    ['summary paint conflict', (r) => { r.summary.dpr2['irAlignedTemplate.vsChrome'].paint = 0.001; }, /vsChrome\.paint conflicts with perDpr/],
    ['summary blob conflict', (r) => { r.summary.dpr1['irAlignedTemplate.vsChrome'].blob = 1; }, /vsChrome\.blob conflicts with perDpr/],
    ['summary maxBoxDelta conflict', (r) => { r.summary.dpr2['irAlignedTemplate.vsChrome'].maxBoxDelta = 0.1; }, /vsChrome\.maxBoxDelta conflicts with perDpr/],
    ['summary unexpected key', (r) => { r.summary.dpr3 = {}; }, /summary has unexpected key dpr3/],
  ];
  for (const [name, mutate, pattern] of cases) {
    const report = makeValidReport();
    mutate(report);
    expectFail(report, 'evidence-hygiene', pattern);
  }
  // Legacy M47-style oldPipeline.renderScale also satisfies the renderScale readback.
  const legacyScale = makeValidReport();
  for (const [key, entry] of Object.entries(legacyScale.perDpr)) {
    delete entry.canvasInfo.renderScale;
    entry.oldPipeline = { renderScale: key === 'dpr1' ? 1 : 2 };
  }
  expectPass(legacyScale);
});

test('final-form checks: mutation teeth — deleting required evidence flips pass to fail', () => {
  const mutations = [
    ['golden', (r) => { delete r.golden; }, 'golden-provenance'],
    ['pipelineMode', (r) => { delete r.pipelineMode; }, 'config'],
    ['zeroDomUi', (r) => { delete r.zeroDomUi; }, 'config'],
    ['gameId', (r) => { delete r.perDpr.dpr1.gameId; }, 'coverage-dpr-viewport'],
    ['screen', (r) => { delete r.perDpr.dpr2.screen; }, 'coverage-dpr-viewport'],
    ['viewport', (r) => { delete r.perDpr.dpr1.viewport; }, 'coverage-dpr-viewport'],
    ['arms', (r) => { delete r.perDpr.dpr1.arms; }, 'arms'],
    ['vsChrome', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome; }, 'pixel-vs-chrome'],
    ['textEnabled', (r) => { delete r.perDpr.dpr2.arms.irAlignedTemplate.vsChrome.textEnabled; }, 'text-ink'],
    ['textRectsCount', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textRectsCount; }, 'text-ink'],
    ['textMismatches', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.textMismatches; }, 'text-ink'],
    ['irVsOld', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.irVsOld; }, 'ir-vs-old'],
    ['boxVsDom', (r) => { delete r.perDpr.dpr2.arms.irAlignedTemplate.irVsOld.boxVsDom; }, 'box-delta'],
    ['boxVsChrome', (r) => { delete r.perDpr.dpr1.arms.irAlignedTemplate.vsChrome.boxVsChrome; }, 'box-delta'],
    ['negativeControls', (r) => { delete r.perDpr.dpr2.negativeControls; }, 'negative-controls'],
    ['wrapperSelfCheck', (r) => { delete r.perDpr.dpr1.wrapperSelfCheck; }, 'wrapper-self-check'],
    ['expectedPngSize', (r) => { delete r.perDpr.dpr1.expectedPngSize; }, 'evidence-hygiene'],
    ['pageErrors', (r) => { delete r.perDpr.dpr2.pageErrors; }, 'evidence-hygiene'],
    ['summary', (r) => { delete r.summary; }, 'evidence-hygiene'],
  ];
  for (const [name, mutate, checkId] of mutations) {
    const report = makeValidReport();
    mutate(report);
    const out = evaluatePixelGatesFinalForm(report);
    assert.equal(out.pass, false, `deleting ${name} must fail`);
    assert.equal(out.checks[checkId].pass, false, `deleting ${name} must fail ${checkId}`);
  }
});
