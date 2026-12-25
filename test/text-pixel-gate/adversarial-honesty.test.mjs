import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateTextPixelGateResult,
  summarizeGateMetrics,
  scaleRectToDevice,
  buildDeviceGoldenTable,
  formatFixedTimer,
  formatFixedElixir,
  l1StepTexts,
  computeGlyphQuadFromCrop,
  computeBaselineFromSlot,
  summarizeSlotAdmission,
  collectSceneCodePoints,
} from '../../tools/text-pixel-gate/slot-geometry.mjs';

const TH = { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 };
const baseEval = () => ({
  pass: true,
  reasons: [],
  warnings: [],
  textEnabled: true,
  thresholds: { ...TH },
  metrics: {
    ink: 0.05, inkMass: 0.01, paint: 0.001, blob: 3,
    maxBoxDeltaPx: 0, rects: 0, text: 0, onlyReference: 0, onlyAdapted: 0,
    centroidWorst: 0, shiftTotal: 0, inkMassWorstAt: '',
  },
  boxes: { mismatches: 0, textMismatches: 0, onlyReference: 0, onlyAdapted: 0, pass: true },
  inkMassDetail: { evaluatedBands: 2, skippedLowMassBands: 0 },
  inkDetail: { samples: [{ dx: 0, dy: 0 }], shiftWorstAt: '' },
});

test('M186 A1 evaluateTextPixelGateResult honors upstream pass=false even with empty reasons (no false green)', () => {
  const e = baseEval();
  e.pass = false;
  const r = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
  assert.equal(r.pass, false);
  assert.ok(r.reasons.length > 0, 'must synthesize a rejection reason, not silently pass');
});

test('M186 A2 evaluateTextPixelGateResult cross-checks metrics against locked thresholds (ink/inkMass/paint/blob)', () => {
  for (const [k, v] of [['ink', 0.51], ['inkMass', 0.16], ['paint', 0.006], ['blob', 17]]) {
    const e = baseEval();
    e.metrics[k] = v;
    const r = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
    assert.equal(r.pass, false, `${k}=${v} over limit must fail even if reasons=[]`);
  }
  // Boundary: exactly at limit passes (locked gates are <=).
  const e = baseEval();
  Object.assign(e.metrics, { ink: 0.5, inkMass: 0.15, paint: 0.005, blob: 16 });
  assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2 }).pass, true);
});

test('M186 A3 null/NaN metrics fail closed instead of passing', () => {
  for (const k of ['ink', 'inkMass', 'paint', 'blob']) {
    const e = baseEval();
    e.metrics[k] = null;
    assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2 }).pass, false, `${k}=null must fail`);
    const e2 = baseEval();
    e2.metrics[k] = NaN;
    assert.equal(evaluateTextPixelGateResult(e2, { textRectsCount: 2 }).pass, false, `${k}=NaN must fail`);
  }
});

test('M186 A4 boxes cross-check: textMismatches/mismatches/structure/maxBoxDeltaPx reject even if reasons empty', () => {
  const withTextMismatch = baseEval();
  withTextMismatch.boxes = { textMismatches: 1, mismatches: 0, onlyReference: 0, onlyAdapted: 0, pass: false };
  assert.equal(evaluateTextPixelGateResult(withTextMismatch, { textRectsCount: 2 }).pass, false);

  const withRectMismatch = baseEval();
  withRectMismatch.boxes = { textMismatches: 0, mismatches: 1, onlyReference: 0, onlyAdapted: 0, pass: false };
  assert.equal(evaluateTextPixelGateResult(withRectMismatch, { textRectsCount: 2 }).pass, false);

  const withStructure = baseEval();
  withStructure.boxes = { textMismatches: 0, mismatches: 0, onlyReference: 1, onlyAdapted: 0, pass: false };
  assert.equal(evaluateTextPixelGateResult(withStructure, { textRectsCount: 2 }).pass, false);

  const withBoxDelta = baseEval();
  withBoxDelta.metrics.maxBoxDeltaPx = 99;
  assert.equal(evaluateTextPixelGateResult(withBoxDelta, { textRectsCount: 2 }).pass, false, 'maxBoxDeltaPx=99 must fail box<=0.5 gate');

  const okDelta = baseEval();
  okDelta.metrics.maxBoxDeltaPx = 0.5;
  assert.equal(evaluateTextPixelGateResult(okDelta, { textRectsCount: 2 }).pass, true, 'maxBoxDeltaPx==0.5 boundary passes');
});

test('M186 A5 maxBoxDelta option: negative or non-finite handled honestly', () => {
  assert.equal(evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, maxBoxDelta: -1 }).pass, false);
  assert.equal(evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, maxBoxDelta: NaN }).pass, false);
  assert.equal(evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, maxBoxDelta: 0.51 }).pass, false);
  assert.equal(evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, maxBoxDelta: 0.5 }).pass, true);
});

test('M186 A6 textRectsCount must be a non-negative integer; invalid counts fail closed', () => {
  for (const v of [-1, 0.5, NaN, Infinity, '2']) {
    const r = evaluateTextPixelGateResult(baseEval(), { textRectsCount: v });
    assert.equal(r.pass, false, `textRectsCount=${String(v)} must fail`);
  }
});

test('M186 A7 require* opt-out flags cannot disable the M57 anti-blindness gates', () => {
  const empty = evaluateTextPixelGateResult(baseEval(), { textRectsCount: 0, requireNonEmptyTextRects: false });
  assert.equal(empty.pass, false);
  const e0 = baseEval();
  e0.inkMassDetail = { evaluatedBands: 0 };
  const noBands = evaluateTextPixelGateResult(e0, { textRectsCount: 2, requireEvaluatedInkMassBands: false });
  assert.equal(noBands.pass, false);
});

test('M186 A8 invalid evaled shapes fail closed without throwing misleading pass', () => {
  for (const bad of [null, undefined, 42, 'x', {}, { metrics: null }, { metrics: {} }]) {
    const r = evaluateTextPixelGateResult(bad, { textRectsCount: 2 });
    assert.equal(r.pass, false, `evaled=${JSON.stringify(bad)} must fail`);
  }
});

test('M186 A9 summarizeGateMetrics: extra cannot override pass/verdict fields; missing evaled.thresholds falls back to locked values', () => {
  const e = baseEval();
  const gate = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
  const s = summarizeGateMetrics(e, gate, { pass: true, inkPass: true, pixelPassFour: true, ink: 0 });
  // extra.ink is a payload field and may ride along, but verdict fields must reflect the gate.
  const failing = baseEval();
  failing.metrics.ink = 9;
  const gate2 = evaluateTextPixelGateResult(failing, { textRectsCount: 2 });
  assert.equal(gate2.pass, false);
  const s2 = summarizeGateMetrics(failing, gate2, { pass: true, pixelPassFour: true });
  assert.equal(s2.pass, false, 'extra.pass=true must not flip a failing gate to pass');
  assert.equal(s2.pixelPassFour, false, 'extra.pixelPassFour must not flip fail to pass');
  assert.equal(s2.inkPass, false);

  const noTh = baseEval();
  delete noTh.thresholds;
  const s3 = summarizeGateMetrics(noTh, evaluateTextPixelGateResult(noTh, { textRectsCount: 2 }));
  assert.equal(s3.inkMax, 0.5);
  assert.equal(s3.inkMassMax, 0.15);
  assert.equal(s3.paintMax, 0.005);
  assert.equal(s3.blobMax, 16);
  assert.equal(typeof s3.pass, 'boolean');
  void s;
});

test('M186 A10 fixed-width formatters reject non-finite input instead of emitting NaN text', () => {
  assert.throws(() => formatFixedTimer(NaN), RangeError);
  assert.throws(() => formatFixedTimer(Infinity), RangeError);
  assert.throws(() => formatFixedTimer('abc'), RangeError);
  assert.throws(() => formatFixedElixir(NaN), RangeError);
  assert.throws(() => formatFixedElixir(Infinity), RangeError);
  assert.throws(() => l1StepTexts(NaN), RangeError);
  assert.throws(() => l1StepTexts(0, { timerSeconds: NaN }), RangeError);
  // Defined behavior retained: finite out-of-range clamps/wraps as documented.
  assert.equal(formatFixedTimer(-5), '0:00');
  assert.equal(formatFixedTimer(6000), '99:59');
  assert.equal(formatFixedElixir(-1), '9.9/10');
  assert.equal(formatFixedElixir(100), '0.0/10');
});

test('M186 A11 scaleRectToDevice validates rect shape and dpr; buildDeviceGoldenTable validates node fields', () => {
  assert.throws(() => scaleRectToDevice([1, 2], 2), RangeError);
  assert.throws(() => scaleRectToDevice(null, 2), TypeError);
  assert.throws(() => scaleRectToDevice([1, 2, 3, NaN], 2), RangeError);
  assert.throws(() => scaleRectToDevice([1, 2, 3, 4], NaN), RangeError);
  assert.throws(() => scaleRectToDevice([1, 2, 3, 4], 0), RangeError);
  assert.throws(() => scaleRectToDevice([1, 2, 3, 4], -2), RangeError);
  assert.deepEqual(scaleRectToDevice([1.5, 2.25, 3, 4], 2), [3, 4.5, 6, 8]);

  const noRect = { nodes: [{ path: 'x', layout: [0, 0, 10, 10], lines: [], style: { fontSize: '20px' } }] };
  assert.throws(() => buildDeviceGoldenTable(noRect, 2), TypeError);
  const noLayout = { nodes: [{ path: 'x', rect: [0, 0, 10, 10], lines: [], style: { fontSize: '20px' } }] };
  assert.throws(() => buildDeviceGoldenTable(noLayout, 2), TypeError);
  const badLine = { nodes: [{ path: 'x', rect: [0, 0, 10, 10], layout: [0, 0, 10, 10], lines: [{ text: 'a' }], style: {} }] };
  assert.throws(() => buildDeviceGoldenTable(badLine, 2), RangeError);
});

test('M186 A12 computeGlyphQuadFromCrop / computeBaselineFromSlot reject inverted or non-finite geometry', () => {
  assert.throws(() => computeGlyphQuadFromCrop({ cropX0: 30, cropY0: 20, cropX1: 10, cropY1: 52, penDevX: 12, penDevY: 50 }, 2), RangeError);
  assert.throws(() => computeGlyphQuadFromCrop({}, 2), RangeError);
  assert.throws(() => computeGlyphQuadFromCrop(null, 2), TypeError);
  assert.throws(() => computeGlyphQuadFromCrop({ cropX0: 0, cropY0: 0, cropX1: 10, cropY1: 10, penDevX: NaN, penDevY: 0 }, 2), RangeError);

  assert.throws(() => computeBaselineFromSlot({ y: 10, fontPx: NaN }, null), RangeError);
  assert.throws(() => computeBaselineFromSlot(null, null), TypeError);
  // metrics with NaN ascent/descent fall back to fontPx heuristics (finite result), do not emit NaN.
  const b = computeBaselineFromSlot({ y: 10, fontPx: 20, lineHeight: 24 }, { ascent: NaN, descent: 5 });
  assert.ok(Number.isFinite(b), `baseline must be finite, got ${b}`);
});

test('M186 A13 summarizeSlotAdmission / collectSceneCodePoints tolerate null entries honestly', () => {
  // null slot entry must fail admission, not crash.
  const r = summarizeSlotAdmission({ slots: [null, { tier: 1, needsLayout: false }] });
  assert.equal(r.allPureL1Admitted, false);
  const r2 = summarizeSlotAdmission(null);
  assert.equal(r2.allPureL1Admitted, false);
  assert.equal(r2.slotCount, 0);
  // empty slots array must not shadow a non-empty results array (alias trap)
  const r3 = summarizeSlotAdmission({ slots: [], results: [{ tier: 1, needsLayout: false }] });
  assert.equal(r3.slotCount, 1);
  assert.equal(r3.allPureL1Admitted, true);

  assert.deepEqual(collectSceneCodePoints([null, { initial: ['A'], target: [] }]), [65]);
  assert.deepEqual(collectSceneCodePoints(null), []);
});

test('M186 A14 thresholds option still refuses any loosening (zero relaxation guard)', () => {
  assert.throws(() => evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, thresholds: { inkMax: 0.5001 } }), RangeError);
  assert.throws(() => evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, thresholds: { blobMax: 17 } }), RangeError);
  assert.throws(() => evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, thresholds: { boxTolerancePx: 3 } }), RangeError);
  // Stricter thresholds are honored and can turn a pass into a fail.
  const e = baseEval();
  e.metrics.ink = 0.4;
  assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2 }).pass, true);
  assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2, thresholds: { inkMax: 0.3 } }).pass, false);
});

test('M186 A15 claimed box evidence without a valid maxBoxDeltaPx fails closed (review P2-1)', () => {
  const cases = [];
  cases.push(['maxBoxDeltaPx=null with boxes', (e) => { e.metrics.maxBoxDeltaPx = null; }]);
  cases.push(['maxBoxDeltaPx deleted with boxes', (e) => { delete e.metrics.maxBoxDeltaPx; }]);
  cases.push(['no boxes object, no maxBoxDeltaPx', (e) => { delete e.metrics.maxBoxDeltaPx; delete e.boxes; }]);
  cases.push(['maxBoxDeltaPx=NaN', (e) => { e.metrics.maxBoxDeltaPx = NaN; }]);
  cases.push(['maxBoxDeltaPx=string', (e) => { e.metrics.maxBoxDeltaPx = '0'; }]);
  cases.push(['maxBoxDeltaPx=-0.1', (e) => { e.metrics.maxBoxDeltaPx = -0.1; }]);
  cases.push(['maxBoxDeltaPx=0.51', (e) => { e.metrics.maxBoxDeltaPx = 0.51; }]);
  for (const [label, mutate] of cases) {
    const e = baseEval();
    mutate(e);
    const r = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
    assert.equal(r.pass, false, `${label} must fail closed`);
    assert.ok(r.reasons.includes('box-tolerance'), `${label} must carry box-tolerance, got ${r.reasons}`);
  }
  const okDelta = baseEval();
  okDelta.metrics.maxBoxDeltaPx = 0.5;
  assert.equal(evaluateTextPixelGateResult(okDelta, { textRectsCount: 2 }).pass, true, 'maxBoxDeltaPx==0.5 boundary still passes');
});

test('M186 A16 metrics box-count aliases are cross-checked even when the boxes object is absent or zero (review P2-1)', () => {
  const aliasCases = [
    ['metrics.text=1, no boxes', (e) => { delete e.boxes; e.metrics.text = 1; }, 'text'],
    ['metrics.text=1, boxes zero', (e) => { e.metrics.text = 1; }, 'text'],
    ['metrics.rects=1, no boxes', (e) => { delete e.boxes; e.metrics.rects = 1; }, 'rects'],
    ['metrics.rects=1, boxes zero', (e) => { e.metrics.rects = 1; }, 'rects'],
    ['metrics.onlyReference=1, no boxes', (e) => { delete e.boxes; e.metrics.onlyReference = 1; }, 'structure'],
    ['metrics.onlyReference=1, boxes zero', (e) => { e.metrics.onlyReference = 1; }, 'structure'],
    ['metrics.onlyAdapted=1, no boxes', (e) => { delete e.boxes; e.metrics.onlyAdapted = 1; }, 'structure'],
    ['metrics.onlyAdapted=1, boxes zero', (e) => { e.metrics.onlyAdapted = 1; }, 'structure'],
    ['metrics.text=-1', (e) => { e.metrics.text = -1; }, 'text'],
    ['metrics.text=0.5', (e) => { e.metrics.text = 0.5; }, 'text'],
    ['metrics.text="1"', (e) => { e.metrics.text = '1'; }, 'text'],
    ['boxes.textMismatches="1"', (e) => { e.boxes.textMismatches = '1'; }, 'text'],
    ['boxes.mismatches=-1', (e) => { e.boxes.mismatches = -1; }, 'rects'],
  ];
  for (const [label, mutate, reason] of aliasCases) {
    const e = baseEval();
    mutate(e);
    const r = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
    assert.equal(r.pass, false, `${label} must fail`);
    assert.ok(r.reasons.includes(reason), `${label} must carry ${reason}, got ${r.reasons}`);
  }
  const noBoxesButClean = baseEval();
  delete noBoxesButClean.boxes;
  assert.equal(evaluateTextPixelGateResult(noBoxesButClean, { textRectsCount: 2 }).pass, true, 'absent boxes object with clean numeric aliases and delta still passes');
});

test('M186 A17 negative metrics fail closed (review P2-1)', () => {
  for (const [k, v] of [['ink', -1], ['inkMass', -0.1], ['paint', -0.1], ['blob', -5]]) {
    const e = baseEval();
    e.metrics[k] = v;
    const r = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
    assert.equal(r.pass, false, `${k}=${v} must fail`);
  }
  const disabledNeg = baseEval();
  disabledNeg.textEnabled = false;
  disabledNeg.metrics.ink = -1;
  disabledNeg.metrics.inkMass = -0.1;
  assert.equal(evaluateTextPixelGateResult(disabledNeg, { textRectsCount: 2 }).pass, false, 'negative ink/inkMass must fail even when text is disabled');
  const disabledNull = baseEval();
  disabledNull.textEnabled = false;
  disabledNull.metrics.ink = null;
  disabledNull.metrics.inkMass = null;
  assert.equal(evaluateTextPixelGateResult(disabledNull, { textRectsCount: 2 }).pass, true, 'null ink/inkMass passes only in the documented text-disabled shape');
});

test('M186 A18 buildDeviceGoldenTable validates starts entries and viewport dims (review P2-2)', () => {
  const goldenWith = (mutate) => {
    const g = {
      nodes: [{
        path: 'x', rect: [0, 0, 10, 10], layout: [0, 0, 10, 10], textRects: [],
        lines: [{ text: 'a', x: 1, width: 5, baseline: 9, starts: [0, 4] }],
        style: { fontSize: '20px' },
      }],
    };
    mutate(g);
    return g;
  };
  assert.throws(() => buildDeviceGoldenTable(goldenWith((g) => { g.nodes[0].lines[0].starts = [0, NaN]; }), 2), RangeError);
  assert.throws(() => buildDeviceGoldenTable(goldenWith((g) => { g.nodes[0].lines[0].starts = [0, '4']; }), 2), RangeError);
  assert.throws(() => buildDeviceGoldenTable(goldenWith((g) => { g.nodes[0].lines[0].starts = 4; }), 2), TypeError);
  assert.throws(() => buildDeviceGoldenTable(goldenWith((g) => { g.viewport = { width: NaN, height: 100 }; }), 2), RangeError);
  assert.throws(() => buildDeviceGoldenTable(goldenWith((g) => { g.viewport = { width: 50, height: undefined }; }), 2), RangeError);
  const noStarts = buildDeviceGoldenTable(goldenWith((g) => { delete g.nodes[0].lines[0].starts; }), 2);
  assert.equal(noStarts.nodes[0].lines[0].starts, undefined);
  const okTable = buildDeviceGoldenTable(goldenWith((g) => { g.viewport = { width: 100, height: 50 }; }), 2);
  assert.deepEqual(okTable.viewport, { width: 200, height: 100 });
  assert.deepEqual(okTable.nodes[0].lines[0].starts, [0, 8]);
});

test('M186 A19 null options and non-array extraTexts are tolerated honestly (review P2-2)', () => {
  assert.equal(evaluateTextPixelGateResult(baseEval(), null).pass, true, 'options=null must behave like omitted options for a valid evaled');
  assert.equal(evaluateTextPixelGateResult(null, null).pass, false, 'options=null with invalid evaled must fail closed, not throw');
  assert.equal(evaluateTextPixelGateResult(baseEval(), undefined).pass, true);
  assert.deepEqual(collectSceneCodePoints([], null), []);
  assert.deepEqual(collectSceneCodePoints([], 42), []);
  assert.deepEqual(collectSceneCodePoints([], 'AB'), [], 'a string is not an extraTexts array and must not be iterated as texts');
  assert.deepEqual(collectSceneCodePoints([], ['A']), [65]);
});
