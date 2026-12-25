import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_TEXT_GATE_THRESHOLDS,
  SCENE_DEFINITIONS,
  NON_PURE_L1_SCENE_FIXTURES,
  evaluateTextPixelGateResult,
  summarizeGateMetrics,
  validateSceneDefinition,
  normalizeSceneDefinitions,
  resolveSceneDefinitions,
  resolveDprList,
  summarizeSceneCoverage,
  decodeL1SlotDrawnText,
  buildCandidateBoxesFromDrawn,
  isTextPixelGateResultPassing,
  gateExitCode,
  admissionMatchesSceneExpectation,
  analyzeSceneCoverageClaims,
} from '../../tools/text-pixel-gate/slot-geometry.mjs';
import {
  evaluateGolden,
  computeInkShift,
  computeInkMass,
} from '../../tools/golden-compare/compare-metrics.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { GlyphAtlasTable } from '../../src/text-pack/glyph-atlas-index.mjs';
import {
  parseArgs,
  buildBundleTarBuffer,
  planRepresentativePngs,
  runOrchestrated,
} from '../../tools/text-pixel-gate/run-text-pixel-gate.mjs';
import { renderMarkdownReport } from '../../tools/text-pixel-gate/report-markdown.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');

const TH = { paintMax: 0.005, blobMax: 16, inkMax: 0.5, inkMassMax: 0.15, boxTolerancePx: 0.5 };

function baseEval() {
  return {
    pass: true,
    reasons: [],
    warnings: [],
    textEnabled: true,
    textRectsSource: 'golden',
    thresholds: { ...TH },
    metrics: {
      ink: 0.05, inkMass: 0.01, paint: 0.001, blob: 3,
      maxBoxDeltaPx: 0, rects: 0, text: 0, onlyReference: 0, onlyAdapted: 0,
      centroidWorst: 0.1, shiftTotal: 0.1, inkMassWorstAt: '',
    },
    boxes: {
      mismatches: 0, textMismatches: 0, onlyReference: 0, onlyAdapted: 0,
      pass: true, textMismatchDetails: [], mismatchDetails: [],
    },
    inkMassDetail: { evaluatedBands: 2, skippedLowMassBands: 0, rows: [] },
    inkDetail: { samples: [{ path: 's/a', dx: 0, dy: 0, worst: 0 }, { path: 's/b', dx: 0, dy: 0, worst: 0 }], shiftWorstAt: '' },
  };
}

function simplePixelmatch(a, b, out, w, h, opts = {}) {
  const th = (opts.threshold ?? 0.12) * 255;
  let changed = 0;
  for (let i = 0; i < w * h; i += 1) {
    const p = i * 4;
    const d = Math.max(Math.abs(a[p] - b[p]), Math.abs(a[p + 1] - b[p + 1]), Math.abs(a[p + 2] - b[p + 2]));
    if (d > th) {
      changed += 1;
      out[p] = 255; out[p + 1] = 0; out[p + 2] = 0; out[p + 3] = 255;
    } else {
      out[p] = 255; out[p + 1] = 255; out[p + 2] = 255; out[p + 3] = 255;
    }
  }
  return changed;
}

function makePng(width, height, fill = [255, 255, 255, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

test('M214 T1 evaluateTextPixelGateResult fails closed on missing/null textMismatches evidence even with maxBoxDelta option', () => {
  // 1. metrics.text=null must fail even when opts.maxBoxDelta=0 is supplied (previously bypassed hasBoxEvidence branch).
  const e1 = baseEval();
  delete e1.boxes;
  e1.metrics.text = null;
  const r1 = evaluateTextPixelGateResult(e1, { textRectsCount: 2, maxBoxDelta: 0 });
  assert.equal(r1.pass, false, 'metrics.text=null with maxBoxDelta option must fail closed');
  assert.ok(r1.reasons.includes('text'), `expected text reason, got ${r1.reasons}`);

  // 2. metrics.text absent and boxes absent -> textMismatches unknown -> fail closed.
  const e2 = baseEval();
  delete e2.boxes;
  delete e2.metrics.text;
  assert.equal(evaluateTextPixelGateResult(e2, { textRectsCount: 2 }).pass, false, 'missing textMismatches count must fail closed');

  // 3. boxes present with textMismatches=null while metrics.text=0 must fail closed (conflicting/null primary field).
  const e3 = baseEval();
  e3.boxes.textMismatches = null;
  assert.equal(evaluateTextPixelGateResult(e3, { textRectsCount: 2 }).pass, false, 'boxes.textMismatches=null must fail closed');

  // 4. structure counts explicitly null must fail closed even when metrics aliases are 0.
  for (const k of ['onlyReference', 'onlyAdapted']) {
    const e = baseEval();
    e.boxes[k] = null;
    assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2 }).pass, false, `boxes.${k}=null must fail closed`);
  }
  for (const k of ['mismatches', 'rects']) {
    const e = baseEval();
    e.metrics.rects = 0;
    e.boxes[k] = null;
    assert.equal(evaluateTextPixelGateResult(e, { textRectsCount: 2 }).pass, false, `boxes.${k}=null must fail closed`);
  }

  // 5. Pure pixel-only metrics object with zero box/text/structure fields cannot claim text-pixel PASS.
  const pixelOnly = {
    pass: true, reasons: [], warnings: [], textEnabled: true,
    metrics: { ink: 0.05, inkMass: 0.01, paint: 0.001, blob: 3 },
    inkMassDetail: { evaluatedBands: 2 },
    inkDetail: { samples: [{ dx: 0 }] },
  };
  const rPixelOnly = evaluateTextPixelGateResult(pixelOnly, { textRectsCount: 1 });
  assert.equal(rPixelOnly.pass, false, 'pure pixel-only result without textMismatches/box counts must fail closed');

  // 6. Non-empty duplicate paths reported by compareBoxTree fail structure even if counts are 0.
  const dup = baseEval();
  dup.boxes.duplicateCandidatePaths = ['s/a', 's/a'];
  assert.equal(evaluateTextPixelGateResult(dup, { textRectsCount: 2 }).pass, false, 'duplicate candidate paths must fail structure');

  // Documented text-disabled behavior is preserved for ink/inkMass nulls only when text/rect/structure evidence is valid.
  const disabled = baseEval();
  disabled.textEnabled = false;
  disabled.metrics.ink = null;
  disabled.metrics.inkMass = null;
  disabled.inkMassDetail = { evaluatedBands: 0 };
  assert.equal(evaluateTextPixelGateResult(disabled, { textRectsCount: 2 }).pass, true, 'documented text-disabled shape still passes');
});

test('M214 T2 summarizeGateMetrics reports textMismatches alongside ink/inkMass/paint/blob/box and recomputes from evaled', () => {
  // Same-density character swap: all four pixel metrics pass, only textMismatches > 0.
  const e = baseEval();
  e.metrics.ink = 0.44;
  e.metrics.inkMass = 0.04;
  e.metrics.paint = 0;
  e.metrics.blob = 0;
  e.metrics.text = 1;
  e.boxes.textMismatches = 1;
  e.boxes.pass = false;
  e.boxes.textMismatchDetails = [{ path: 'timer-l1-step/countdown', want: ['2:58'], got: ['8:58'] }];
  e.pass = false;
  e.reasons = ['text'];
  const gate = evaluateTextPixelGateResult(e, { textRectsCount: 2 });
  assert.equal(gate.pass, false);

  const s = summarizeGateMetrics(e, gate);
  assert.equal(s.inkPass, true);
  assert.equal(s.inkMassPass, true);
  assert.equal(s.paintPass, true);
  assert.equal(s.blobPass, true);
  assert.equal(s.pixelPassFour, true, 'pixelPassFour honestly reports that the four pixel/ink metrics alone pass');
  assert.equal(s.textMismatches, 1, 'textMismatches count must be in summary');
  assert.equal(s.textMismatchesPass, false, 'textMismatchesPass must be false when textMismatches=1');
  assert.equal(s.textMismatchesMax, 0, 'textMismatches limit is locked to 0');
  assert.equal(s.pass, false, 'overall pass must be false when textMismatches fails even if pixel four pass');
  assert.equal(s.boxPass, false, 'boxPass must be false when textMismatches fails');
  assert.ok(s.reasons.includes('text'), `summary reasons must include text, got ${s.reasons}`);
  assert.equal(s.rectsMismatch, 0);
  assert.equal(s.rectsMismatchPass, true);
  assert.equal(s.maxBoxDeltaPx, 0);

  // Clean case reports textMismatches=0 and textMismatchesPass=true.
  const clean = summarizeGateMetrics(baseEval(), evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2 }));
  assert.equal(clean.textMismatches, 0);
  assert.equal(clean.textMismatchesPass, true);
  assert.equal(clean.pass, true);

  // Forged gateCheck claiming pass=true with empty reasons must NOT turn failing evaled green.
  const forgedGate = { pass: true, reasons: [], warnings: [], textRectsCount: 2, evaluatedBands: 2, thresholds: { ...TH } };
  const sForged = summarizeGateMetrics(e, forgedGate, { pass: true, textMismatchesPass: true, textMismatches: 0 });
  assert.equal(sForged.pass, false, 'forged gateCheck.pass=true must not override failing evaled metrics');
  assert.equal(sForged.textMismatches, 1, 'extra.textMismatches=0 must not override real metrics.text');
  assert.equal(sForged.textMismatchesPass, false);

  // Forged evaled.pass=true and evaled.reasons=[] must also be caught.
  e.pass = true;
  e.reasons = [];
  assert.equal(summarizeGateMetrics(e, forgedGate).pass, false, 'evaled.pass=true with reasons=[] still fails cross-check');

  // Stricter thresholds passed into evaluateTextPixelGateResult must propagate to summary limits and per-metric pass flags.
  const strictEvaled = baseEval();
  strictEvaled.metrics.ink = 0.4;
  const strictGate = evaluateTextPixelGateResult(strictEvaled, { textRectsCount: 2, thresholds: { inkMax: 0.3 } });
  assert.equal(strictGate.pass, false);
  const strictSummary = summarizeGateMetrics(strictEvaled, strictGate);
  assert.equal(strictSummary.inkMax, 0.3, 'summary inkMax must reflect the threshold the gate actually used');
  assert.equal(strictSummary.inkPass, false, 'summary inkPass must use the same threshold as the gate (0.4 <= 0.3 is false)');
  assert.equal(strictSummary.pass, false);

  // Loose thresholds inside evaled.thresholds or forged gateCheck.thresholds are never accepted for summary.
  const looseEvaled = baseEval();
  looseEvaled.thresholds = { ...TH, inkMax: 99 };
  const looseSummary = summarizeGateMetrics(looseEvaled, evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2 }));
  assert.equal(looseSummary.inkMax, 0.5, 'summary thresholds must stay locked to official max, never evaled self-declared loose limits');
});

test('M214 T3 real evaluateGolden on identical-ink bitmaps: only textMismatches rejects wrong string when boxes use drawn text', () => {
  // Two bitmaps with IDENTICAL ink pixels (so ink=0, inkMass=0, paint=0, blob=0) representing two states,
  // and golden target text '2:58' vs candidate actually drawing '8:58'.
  const w = 120;
  const h = 60;
  const ref = makePng(w, h);
  for (let y = 20; y < 38; y += 1) {
    for (const x of [30, 33, 38, 41, 44]) {
      const at = (y * w + x) * 4;
      ref.data[at] = 20; ref.data[at + 1] = 30; ref.data[at + 2] = 50;
    }
  }
  // Draw candidate with the exact same pixel pattern inside textRects (simulating same-footprint swap outside ink reach).
  const act = { width: w, height: h, data: new Uint8ClampedArray(ref.data) };
  const golden = {
    viewport: { width: w, height: h },
    nodes: [{
      path: 'timer/countdown',
      rect: [40, 18, 80, 26],
      layout: [40, 18, 80, 26],
      textRects: [[28, 18, 24, 22]],
      lines: [{ text: '2:58', x: 30, width: 18, baseline: 38 }],
      style: { fontSize: '24px', opacity: '1' },
    }],
  };
  // Note: layout [40,18,80,26] vs candidate layout must match within 0.5px.
  const candidateFromIntent = { nodes: [{ path: 'timer/countdown', layout: [40, 18, 80, 26], lines: [{ text: '2:58' }] }] };
  const candidateFromDrawn = { nodes: [{ path: 'timer/countdown', layout: [40, 18, 80, 26], lines: [{ text: '8:58' }] }] };

  const evIntent = evaluateGolden({
    golden, referencePng: ref, actualPng: act, candidateBoxes: candidateFromIntent,
    pixelmatch: simplePixelmatch, text: true, mode: 'golden', requireBoxes: true,
  });
  assert.equal(evIntent.pass, true, 'sanity: intent-labelled boxes match golden text and pixels');
  assert.equal(evaluateTextPixelGateResult(evIntent, { textRectsCount: 1 }).pass, true);

  const evDrawn = evaluateGolden({
    golden, referencePng: ref, actualPng: act, candidateBoxes: candidateFromDrawn,
    pixelmatch: simplePixelmatch, text: true, mode: 'golden', requireBoxes: true,
  });
  assert.equal(evDrawn.metrics.ink, 0);
  assert.equal(evDrawn.metrics.inkMass, 0);
  assert.equal(evDrawn.metrics.paint, 0);
  assert.equal(evDrawn.metrics.blob, 0);
  assert.equal(evDrawn.metrics.maxBoxDeltaPx, 0);
  assert.equal(evDrawn.boxes.textMismatches, 1, 'compareBoxTree must flag 1 text mismatch when candidate boxes carry drawn string');
  assert.equal(evDrawn.pass, false);

  const gate = evaluateTextPixelGateResult(evDrawn, { textRectsCount: 1 });
  assert.equal(gate.pass, false);
  const summary = summarizeGateMetrics(evDrawn, gate);
  assert.equal(summary.pixelPassFour, true, 'all four pixel/ink metrics are 0 and pass');
  assert.equal(summary.textMismatches, 1);
  assert.equal(summary.textMismatchesPass, false);
  assert.equal(summary.pass, false, 'textMismatches alone rejects the same-ink wrong-string case');
});

function makeStubAtlasAndPacker(texts, slotSpec = {}, options = {}) {
  const chars = new Set(Array.from(texts.join('')));
  const extra = options.extraChars || '0123456789:/.%+- abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ经典卡组圣水回复消耗骑士护甲护盾';
  for (const ch of Array.from(extra)) chars.add(ch);
  const arr = Array.from(chars);
  const pageSize = 1024;
  const table = new GlyphAtlasTable({ capacity: 4096, atlasWidth: pageSize, atlasHeight: pageSize, pageCapacity: 64, maxPages: 64 });
  arr.forEach((ch, i) => {
    const page = Math.floor(i / 64);
    const cell = i % 64;
    const cellPx = 64;
    const cx = (cell % 8) * cellPx;
    const cy = Math.floor(cell / 8) * cellPx;
    table.register({
      fontKeyId: options.fontKeyId ?? 1,
      codePoint: ch.codePointAt(0),
      sizeBucketPx: 0,
      u0: (cx + 1) / pageSize,
      v0: (cy + 1) / pageSize,
      spanU: 20 / pageSize,
      spanV: 20 / pageSize,
      widthPx: 20,
      heightPx: 20,
      bearingX: 0,
      bearingY: -15,
      advance: 20,
      atlasPage: page,
      texWidth: pageSize,
      texHeight: pageSize,
      texMode: 1,
    });
  });
  table.registerAdvances(options.fontKeyId ?? 1, new Map(arr.map((ch) => [ch.codePointAt(0), ch === ' ' ? 8 : 20])));
  const poolF32 = new Float32Array(4096 * 32);
  const packer = createTextSlotPacker({
    slotByteOffsetInPool: 0,
    target: { f32: poolF32, poolByteOffset: 0 },
    glyphProvider: table,
    fontKeyId: options.fontKeyId ?? 1,
    fontSizePx: slotSpec.fontPx || 24,
    lineHeightPx: slotSpec.lineHeight || 32,
    align: slotSpec.textAlign || 'left',
    alignWidthPx: slotSpec.width || 400,
    x: slotSpec.x || 40,
    baselineY: slotSpec.y ? slotSpec.y + 24 : 60,
    yIsBaseline: true,
    fixedWidthPx: slotSpec.width || 400,
    fixedHeightPx: slotSpec.height || 40,
    strictWidth: false,
    texMode: 1,
    maxGlyphs: 128,
  });
  return { table, packer, poolF32 };
}

test('M214 T4 default scene matrix extends beyond 4 pure-L1 scenes while keeping original 4 scenes and admitting in real packer', () => {
  assert.ok(SCENE_DEFINITIONS.length >= 8, `expected expanded default scene matrix (>=8 scenes), got ${SCENE_DEFINITIONS.length}`);
  assert.deepEqual(SCENE_DEFINITIONS.slice(0, 4).map((s) => s.id), [
    'hud-large-digits', 'mixed-cn-en-label', 'continuous-multichar', 'timer-l1-step',
  ]);
  // Original four scenes keep their exact initial/target strings.
  assert.deepEqual(SCENE_DEFINITIONS[0].target, ['3:01', '圣水 9/10']);
  assert.deepEqual(SCENE_DEFINITIONS[3].target, ['2:58', '圣水 8/10']);

  for (const sc of SCENE_DEFINITIONS) {
    const v = validateSceneDefinition(sc);
    assert.equal(v.ok, true, `default scene ${sc.id} must pass validation`);
    assert.equal(sc.pureL1Expected !== false, true, `default scene ${sc.id} should be expected pure-L1`);
  }
  // New scenes must bring genuinely wider coverage: >2 slots in at least one scene, right/center align, multiple fontPx/weights.
  assert.ok(SCENE_DEFINITIONS.some((sc) => sc.slots.length > 2), 'extended matrix includes scenes with !=2 slots (dynamic slot count support)');
  const aligns = new Set(SCENE_DEFINITIONS.flatMap((sc) => sc.slots.map((s) => s.textAlign)));
  assert.ok(aligns.has('right') || aligns.has('center'), 'extended matrix includes non-left textAlign');
  const fontPxs = new Set(SCENE_DEFINITIONS.flatMap((sc) => sc.slots.map((s) => s.fontPx)));
  assert.ok(fontPxs.size >= 6, `mixed font sizes covered, got ${Array.from(fontPxs).join(',')}`);

  // Run REAL L1TextSlotPacker in pure Node (CPU pack admission only, not browser pixel evidence).
  for (const sc of SCENE_DEFINITIONS) {
    sc.slots.forEach((slotSpec, idx) => {
      const fk = slotSpec.fontWeight === 700 ? 2 : 1;
      const { packer } = makeStubAtlasAndPacker([sc.initial[idx], sc.target[idx]], slotSpec, { fontKeyId: fk });
      packer.update(sc.initial[idx]);
      const r = packer.update(sc.target[idx]);
      assert.equal(r.tier, 1, `${sc.id}[${idx}] target expected tier=1 in packer, got tier=${r.tier} reason=${r.reason}`);
      assert.equal(r.needsLayout, false, `${sc.id}[${idx}] target expected needsLayout=false, reason=${r.reason}`);
      assert.equal(r.measureTextCalls, 0);
      assert.equal(r.kernelSteps, 0);
    });
  }

  // Non-pure-L1 fixtures must be real L2 fallbacks in the packer (proving boundary classification is not faked).
  assert.ok(Array.isArray(NON_PURE_L1_SCENE_FIXTURES) && NON_PURE_L1_SCENE_FIXTURES.length >= 3, 'boundary fixtures exported');
  for (const sc of NON_PURE_L1_SCENE_FIXTURES) {
    assert.equal(sc.pureL1Expected, false);
    const v = validateSceneDefinition(sc, { allowNonPureL1: true });
    assert.equal(v.ok, true, `boundary fixture ${sc.id} validates structurally`);
    sc.slots.forEach((slotSpec, idx) => {
      if (sc.expectedTierPerSlot && sc.expectedTierPerSlot[idx] !== 2) return;
      const fk = slotSpec.fontWeight === 700 ? 2 : 1;
      const { packer } = makeStubAtlasAndPacker([sc.initial[idx], sc.target[idx]], slotSpec, { fontKeyId: fk });
      packer.update(sc.initial[idx]);
      const r = packer.update(sc.target[idx]);
      assert.equal(r.tier, 2, `boundary fixture ${sc.id}[${idx}] expected tier=2, got tier=${r.tier} (${r.reason})`);
      assert.equal(r.needsLayout, true);
    });
  }
});

test('M214 T5 validateSceneDefinition and resolveSceneDefinitions reject malformed configs without browser', () => {
  const good = SCENE_DEFINITIONS[0];
  assert.throws(() => validateSceneDefinition(null), TypeError);
  assert.throws(() => validateSceneDefinition({ ...good, id: 'Bad ID!' }), /id/);
  assert.throws(() => validateSceneDefinition({ ...good, initial: ['only-one'] }), /initial|target|slot/i);
  assert.throws(() => validateSceneDefinition({ ...good, target: ['2:58', '圣水 8/10', 'extra'] }), /target|slot/i);
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [good.slots[0], { ...good.slots[1], id: good.slots[0].id, x: 700 }],
  }), /duplicate|id/i);
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], width: 0 }, good.slots[1]],
  }), /width/i);
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], color: '#fff' }, good.slots[1]],
  }), /color/i);
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], textAlign: 'justify-all' }, good.slots[1]],
  }), /textAlign/i);
  assert.throws(() => validateSceneDefinition({
    ...good,
    target: ['3:0\n1', '圣水 9/10'],
  }), /newline|control|\\n/i);
  // Overlapping slot boxes by default rejected (prevents textRects cross-contamination).
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], x: 100 }, { ...good.slots[1], x: 120 }],
  }), /overlap/i);
  assert.ok(validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], x: 100 }, { ...good.slots[1], x: 120 }],
  }, { allowOverlap: true }).ok);
  // Slot extending beyond stage bounds rejected.
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], x: 900, width: 200 }, good.slots[1]],
  }), /stage|bounds|width/i);

  // Mixed font weights/fonts consistency: fontWeight 700 with font 'noto-regular' mismatch rejected unless explicit.
  assert.throws(() => validateSceneDefinition({
    ...good,
    slots: [{ ...good.slots[0], fontWeight: 700, font: 'noto-regular' }, good.slots[1]],
  }), /font/i);

  // normalizeSceneDefinitions / resolveSceneDefinitions handle custom scenes, duplicate ids and selection.
  const customScene = {
    id: 'custom-dpr-probe',
    title: '自定义字号与槽数验证',
    initial: ['Alpha 10', '贝塔 20', 'Gamma 30'],
    target: ['Alpha 11', '贝塔 21', 'Gamma 31'],
    slots: [
      { id: 's0', textAlign: 'left', x: 20, y: 20, width: 260, height: 40, fontPx: 20, fontWeight: 400, lineHeight: 28, color: '#112233' },
      { id: 's1', textAlign: 'center', x: 300, y: 20, width: 260, height: 40, fontPx: 28, fontWeight: 700, lineHeight: 36, color: '#445566' },
      { id: 's2', textAlign: 'right', x: 580, y: 20, width: 300, height: 40, fontPx: 32, fontWeight: 400, lineHeight: 40, color: '#778899' },
    ],
  };
  const normCustom = normalizeSceneDefinitions([customScene]);
  assert.equal(normCustom.length, 1);
  assert.equal(normCustom[0].slots[0].font, 'noto-regular', 'font defaults from fontWeight when omitted');
  assert.equal(normCustom[0].slots[1].font, 'noto-bold');

  assert.throws(() => normalizeSceneDefinitions([customScene, { ...customScene }]), /duplicate/i);
  assert.throws(() => resolveSceneDefinitions({ extraScenes: [customScene], sceneIds: ['missing-id-xyz'] }), /missing-id-xyz/);

  const appended = resolveSceneDefinitions({ extraScenes: [customScene] });
  assert.equal(appended.length, SCENE_DEFINITIONS.length + 1);
  const selected = resolveSceneDefinitions({ extraScenes: [customScene], sceneIds: [customScene.id, 'timer-l1-step'] });
  assert.deepEqual(selected.map((s) => s.id), ['timer-l1-step', customScene.id]);

  assert.deepEqual(resolveDprList('1,2,3'), [1, 2, 3]);
  assert.deepEqual(resolveDprList([1, 2, 2, 3]), [1, 2, 3]);
  assert.deepEqual(resolveDprList('1.5'), [1.5]);
  assert.throws(() => resolveDprList(''), RangeError);
  assert.throws(() => resolveDprList('1,0'), RangeError);
  assert.throws(() => resolveDprList('-1'), RangeError);
  assert.throws(() => resolveDprList('abc'), RangeError);
  assert.throws(() => resolveDprList([]), RangeError);
});

test('M214 T6 summarizeSceneCoverage reports scene/DPR/slot/font matrix honestly without fabricating browser runs', () => {
  const cov = summarizeSceneCoverage({ scenes: SCENE_DEFINITIONS, dprs: [1, 2, 3], boundaryScenes: NON_PURE_L1_SCENE_FIXTURES });
  assert.equal(cov.pureNodeStaticAnalysis, true);
  assert.equal(cov.browserRunVerified, false, 'pure Node coverage summary must never claim browser verification');
  assert.equal(cov.sceneCount, SCENE_DEFINITIONS.length);
  assert.equal(cov.defaultSceneCount, SCENE_DEFINITIONS.length);
  assert.equal(cov.boundarySceneCount, NON_PURE_L1_SCENE_FIXTURES.length);
  assert.deepEqual(cov.dprs, [1, 2, 3]);
  assert.equal(cov.officialDpr1AndDpr2Included, true);
  assert.equal(cov.supportsCustomDpr, true);
  assert.ok(cov.maxSlotsPerScene >= 3);
  assert.ok(cov.fontPxValues.length >= 6);
  assert.ok(cov.textAligns.includes('right') || cov.textAligns.includes('center'));
  assert.equal(typeof cov.notes, 'string');

  const cov15 = summarizeSceneCoverage({ scenes: SCENE_DEFINITIONS, dprs: [1.5] });
  assert.equal(cov15.officialDpr1AndDpr2Included, false, 'custom DPR-only run must not claim DPR1+DPR2 dual coverage');
});

test('M214 T7 decodeL1SlotDrawnText reads actual packed pool instances (catches UV corruption, spaces, stale tails)', () => {
  const { table, packer, poolF32 } = makeStubAtlasAndPacker(['经典卡组 圣水消耗', '经典卡组 圣水回复'], { width: 560, fontPx: 24, lineHeight: 32 });
  packer.update('经典卡组 圣水消耗');
  const dec1 = decodeL1SlotDrawnText(poolF32, 0, packer._lastCount, table, 1, 0);
  assert.equal(dec1.text, '经典卡组 圣水消耗', 'decoded text from pool UVs includes spaces and exact glyphs');
  assert.equal(dec1.unknownGlyphCount, 0);
  assert.equal(dec1.codePoints.length, Array.from(dec1.text).length);

  // Same-footprint swap via corrupting the UV of the '3' glyph in pool to point to '8' glyph record:
  // packer._lastText still says '3:00' but the instances written to the pool now encode '8:00'.
  const t2 = makeStubAtlasAndPacker(['3:00', '8:00', '2:58', '8:58'], { width: 240, fontPx: 40, lineHeight: 52 }, { fontKeyId: 2 });
  t2.packer.update('2:58');
  const glyph3 = t2.table.lookup(2, '2'.codePointAt(0), 0);
  const glyph8 = t2.table.lookup(2, '8'.codePointAt(0), 0);
  // Instance 0 is '2', instances 1,2 are ':' and '5'; also mutate instance 2 to '8' to change last char from '8'... pick '3:00' -> '8:00' swap:
  t2.packer.update('3:00');
  const glyph0 = t2.table.lookup(2, '0'.codePointAt(0), 0);
  void glyph3;
  void glyph0;
  // Replace first glyph ('3') UV with glyph '8' UV (same width/advance, different codePoint -> classic same-mass digit swap).
  const g3 = t2.table.lookup(2, '3'.codePointAt(0), 0);
  assert.ok(g3 && glyph8);
  for (const off of [4, 5, 6, 7]) {
    const uvField = [g3.u0, g3.v0, g3.spanU, g3.spanV][off - 4];
    assert.ok(Number.isFinite(uvField));
  }
  poolF32WriteInstanceUv(t2.poolF32, 0, glyph8);
  const decCorrupt = decodeL1SlotDrawnText(t2.poolF32, 0, t2.packer._lastCount, t2.table, 2, 0);
  assert.equal(t2.packer._lastText, '3:00', 'packer requested-text field still claims 3:00');
  assert.equal(decCorrupt.text, '8:00', 'pool instance decode reveals actual glyph UV content 8:00');
  assert.equal(decCorrupt.matchesRequestedText, undefined, 'decoder reports instances only unless requestedText supplied');

  const decWithReq = decodeL1SlotDrawnText(t2.poolF32, 0, t2.packer._lastCount, t2.table, 2, 0, { requestedText: t2.packer._lastText });
  assert.equal(decWithReq.matchesRequestedText, false, 'flags divergence between requested text and drawn glyph instances');

  // Build candidate boxes from DRAWN texts -> compareBoxTree catches textMismatches=1 while layout delta=0.
  const sc = SCENE_DEFINITIONS.find((s) => s.id === 'timer-l1-step');
  const candidate = buildCandidateBoxesFromDrawn(sc, [decCorrupt.text, sc.target[1]]);
  assert.equal(candidate.nodes.length, 2);
  assert.equal(candidate.nodes[0].lines[0].text, '8:00');
  assert.equal(candidate.nodes[1].lines[0].text, sc.target[1]);
});

function poolF32WriteInstanceUv(poolF32, instanceIndex, glyphRec) {
  const base = instanceIndex * 32;
  poolF32[base + 4] = glyphRec.u0;
  poolF32[base + 5] = glyphRec.v0;
  poolF32[base + 6] = glyphRec.spanU;
  poolF32[base + 7] = glyphRec.spanV;
  poolF32[base + 24] = glyphRec.atlasPage;
}

test('M214 T8 browser-entry and runner use pool-decoded drawn texts for candidate boxes and dynamic slot counts', () => {
  const entrySrc = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'text-pixel-gate', 'browser-entry.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(entrySrc.includes('decodeL1SlotDrawnText'), 'browser-entry must decode drawn text from pool instances via shared helper');
  assert.ok(entrySrc.includes('setupForDpr'), 'browser-entry exposes setupForDpr');
  assert.ok(!/for \(let i = 0; i < 2; i \+= 1\)/.test(entrySrc), 'browser-entry must not hardcode 2-slot loops for DOM slots or Chrome rendering');
  assert.ok(!entrySrc.includes('node:'), 'browser-entry must not import node: modules');
  assert.ok(!entrySrc.includes('\r'), 'browser-entry pure LF');

  const runnerSrc = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'text-pixel-gate', 'browser-runner.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(runnerSrc.includes('isTextPixelGateResultPassing') || runnerSrc.includes('gateExitCode'), 'browser-runner gates CLI exit code on text pixel gate verdict');
});

test('M214 T9 isTextPixelGateResultPassing and gateExitCode enforce textMismatches, teeth, pageErrors and configured DPRs', () => {
  const mkGood = () => ({
    summary: {
      configuredDprs: [1, 2],
      dualDpr12Covered: true,
      allVsChromeTextGatesPassBothDpr: true,
      allVsChromeTextGatesPassConfiguredDprs: true,
      negativeControlsAllTeethVerified: true,
      allIrVsOldPassConfiguredDprs: true,
      rows: [{
        id: 'timer-l1-step',
        byDpr: {
          dpr1: { l1UpdatedVsChromeUpdated: { pass: true, textMismatches: 0, textMismatchesPass: true } },
          dpr2: { l1UpdatedVsChromeUpdated: { pass: true, textMismatches: 0, textMismatchesPass: true } },
        },
      }],
    },
    negativeControls: { dpr1: { teethVerified: true }, dpr2: { teethVerified: true } },
    perDpr: {
      dpr1: {
        pageErrors: [],
        scenarios: {
          'timer-l1-step': {
            id: 'timer-l1-step',
            pureL1Expected: true,
            pureL1Pass: true,
            comparisons: { l1UpdatedVsChromeUpdated: { summary: { pass: true, textMismatches: 0, textMismatchesPass: true } } },
          },
        },
      },
      dpr2: {
        pageErrors: [],
        scenarios: {
          'timer-l1-step': {
            id: 'timer-l1-step',
            pureL1Expected: true,
            pureL1Pass: true,
            comparisons: { l1UpdatedVsChromeUpdated: { summary: { pass: true, textMismatches: 0, textMismatchesPass: true } } },
          },
        },
      },
    },
    pageErrors: [],
  });

  const good = mkGood();
  assert.equal(isTextPixelGateResultPassing(good), true);
  assert.equal(gateExitCode(good), 0);

  // Even if summary.allVsChromeTextGatesPassBothDpr is forged true, a failing textMismatches in a comparison row fails overall.
  const badText = mkGood();
  badText.summary.rows[0].byDpr.dpr1.l1UpdatedVsChromeUpdated = { pass: true, textMismatches: 1, textMismatchesPass: false };
  assert.equal(isTextPixelGateResultPassing(badText), false, 'summary flag cannot greenwash textMismatches failure in row detail');
  assert.equal(gateExitCode(badText), 1);

  // pageErrors non-empty fails overall even when summary flags are true.
  const withPageErr = mkGood();
  withPageErr.perDpr.dpr1.pageErrors = ['Uncaught Error: boom'];
  assert.equal(isTextPixelGateResultPassing(withPageErr), false, 'pageErrors must fail gate');

  // Missing teeth verification fails overall.
  const noTeeth = mkGood();
  noTeeth.negativeControls.dpr2.teethVerified = false;
  assert.equal(isTextPixelGateResultPassing(noTeeth), false);

  // Custom DPR-only run: passes configured DPRs, but allVsChromeTextGatesPassBothDpr remains false honestly.
  const customDpr = {
    summary: {
      configuredDprs: [3],
      dualDpr12Covered: false,
      allVsChromeTextGatesPassBothDpr: false,
      allVsChromeTextGatesPassConfiguredDprs: true,
      negativeControlsAllTeethVerified: true,
      allIrVsOldPassConfiguredDprs: true,
      rows: [{ id: 'a', byDpr: { dpr3: { l1UpdatedVsChromeUpdated: { pass: true, textMismatches: 0, textMismatchesPass: true } } } }],
    },
    perDpr: { dpr3: { pageErrors: [], scenarios: { a: { pureL1Expected: true, pureL1Pass: true, comparisons: { l1UpdatedVsChromeUpdated: { summary: { pass: true, textMismatches: 0, textMismatchesPass: true } } } } } } },
    negativeControls: { dpr3: { teethVerified: true } },
  };
  assert.equal(customDpr.summary.allVsChromeTextGatesPassBothDpr, false);
  assert.equal(isTextPixelGateResultPassing(customDpr), true, 'custom DPR3 run can pass its configured-DPR gate without claiming DPR1+2 dual pass');
  assert.equal(isTextPixelGateResultPassing(customDpr, { requireBothDprs: true }), false);
});

test('M214 T10 parseArgs supports --dprs, --scenes, --scene-file, --append-scenes with strict validation', () => {
  const def = parseArgs([]);
  assert.deepEqual(def.dprs, [1, 2]);
  assert.deepEqual(def.scenes, null);
  assert.equal(def.sceneFile, null);
  assert.equal(def.appendScenes, false);
  assert.equal(def.includeBoundaryFixtures, false);
  assert.equal(parseArgs(['--include-boundary-fixtures']).includeBoundaryFixtures, true);

  const p = parseArgs(['--dprs', '1,2,3', '--scenes', 'timer-l1-step,hud-large-digits', '--scene-file', '/tmp/extra-scenes.json', '--append-scenes']);
  assert.deepEqual(p.dprs, [1, 2, 3]);
  assert.deepEqual(p.scenes, ['timer-l1-step', 'hud-large-digits']);
  assert.equal(p.sceneFile, path.resolve('/tmp/extra-scenes.json'));
  assert.equal(p.appendScenes, true);

  assert.throws(() => parseArgs(['--dprs', '0,2']), RangeError);
  assert.throws(() => parseArgs(['--dprs', 'abc']), RangeError);
  assert.throws(() => parseArgs(['--dprs']), Error);
  assert.throws(() => parseArgs(['--scenes', '']), Error);
  assert.throws(() => parseArgs(['--clone-timeout', '0']), RangeError);
});

test('M214 T11 buildBundleTarBuffer is self-contained for all relative ESM imports and writes tar only into bundleDir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm214-bundle-self-'));
  try {
    const bundleDir = path.join(tmp, 'bundle');
    const { tarPath } = buildBundleTarBuffer(AUDIT_DIR, bundleDir);
    assert.ok(tarPath.startsWith(bundleDir + path.sep), `tarPath must be inside bundleDir, got ${tarPath}`);
    assert.ok(fs.existsSync(tarPath));
    assert.ok(!fs.existsSync(path.join(AUDIT_DIR, 'm90-bundle.tar')), 'must not leave m90-bundle.tar inside auditRoot');

    const extractDir = path.join(tmp, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    const untar = spawnSync('tar', ['--force-local', '-xf', tarPath, '-C', extractDir], { encoding: 'utf8' });
    assert.equal(untar.status, 0, untar.stderr);

    // Walk every .mjs in extracted bundle and verify all relative static imports resolve inside extracted bundle.
    const mjsFiles = [];
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.endsWith('.mjs')) mjsFiles.push(full);
      }
    };
    walk(extractDir);
    assert.ok(mjsFiles.length > 15, `expected substantial bundled module set, got ${mjsFiles.length}`);

    const missing = [];
    for (const file of mjsFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const re = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const spec = m[1];
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), spec);
        if (!fs.existsSync(target)) missing.push(`${path.relative(extractDir, file)} -> ${spec}`);
      }
    }
    assert.deepEqual(missing, [], `bundle missing transitive relative imports: ${missing.join('; ')}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M214 T12 planRepresentativePngs handles arbitrary DPR keys (dpr3, dpr1.5) and prioritizes l1Updated PNGs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm214-png-plan-'));
  try {
    const mk = (name, bytes) => fs.writeFileSync(path.join(tmp, name), Buffer.alloc(bytes, 7));
    mk('dpr3-s1-l1-updated.png', 500);
    mk('dpr3-s1-diff.png', 500);
    mk('dpr3-s1-chrome-target.png', 500);
    mk('dpr3-negative-shift2px-diff.png', 500);
    mk('dpr1.5-s1-l1-updated.png', 500);
    const result = {
      perDpr: {
        dpr3: {
          scenarioImageFiles: {
            s1: {
              chromeTarget: { path: 'screenshots/dpr3-s1-chrome-target.png' },
              l1Updated: { path: 'screenshots/dpr3-s1-l1-updated.png' },
              diff: { path: 'screenshots/dpr3-s1-diff.png' },
            },
          },
        },
        'dpr1.5': {
          scenarioImageFiles: {
            s1: { l1Updated: { path: 'screenshots/dpr1.5-s1-l1-updated.png' } },
          },
        },
      },
    };
    const plan = planRepresentativePngs(result, tmp, { maxTotalBytes: 1600, maxSingleBytes: 200 * 1024 });
    assert.ok(plan.keepFiles.includes('dpr3-s1-l1-updated.png'));
    assert.ok(plan.keepFiles.includes('dpr1.5-s1-l1-updated.png'));
    assert.ok(plan.keepFiles.includes('dpr3-s1-diff.png'));
    assert.ok(!plan.keepFiles.includes('dpr3-s1-chrome-target.png'), 'chromeTarget yields budget priority to l1Updated/diff');
    assert.ok(!plan.keepFiles.includes('dpr3-negative-shift2px-diff.png'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M214 T13 runOrchestrated honors skipClone, forwards dprs/scenes/scene-file via injected transport without real ssh/browser', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm214-orch-'));
  const reportDir = path.join(tmp, 'report');
  const origReports = fs.existsSync(path.join(AUDIT_DIR, 'reports', 'text-pixel-gate', 'text-pixel-gate-results.json'))
    ? fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'text-pixel-gate', 'text-pixel-gate-results.json'))
    : null;
  try {
    const sshCalls = [];
    const scpCalls = [];
    let remoteCmd = '';
    const fakeResult = {
      mission: 'M90',
      environmentLabel: 'synthetic transport fixture (no browser)',
      startedAt: '2026-12-25T00:00:00Z',
      finishedAt: '2026-12-25T00:00:01Z',
      runtime: { chromiumVersion: '140', versions: { playwright: '1.55', pixelmatch: '5.3', pngjs: '7' }, nodeVersion: 'v22' },
      fonts: [],
      thresholds: { ...TH },
      perDpr: {
        dpr1: {
          pageErrors: [],
          scenarios: {
            'timer-l1-step': {
              id: 'timer-l1-step',
              updateInfo: { tierCounts: { tier1: 2, tier2: 0, tier3: 0 }, needsLayoutCount: 0, slots: [{ tier: 1, needsLayout: false, reason: 'ok' }] },
              pureL1Pass: true,
              comparisons: {
                l1UpdatedVsChromeUpdated: {
                  summary: { pass: true, ink: 0.1, inkPass: true, inkMass: 0.01, inkMassPass: true, paint: 0, paintPass: true, blob: 0, blobPass: true, textMismatches: 0, textMismatchesPass: true, maxBoxDeltaPx: 0, textRectsCount: 2, evaluatedInkMassBands: 2, reasons: [] },
                  raw: { inkSamples: [] },
                },
              },
            },
          },
          scenarioImageFiles: {
            'timer-l1-step': {
              chromeTarget: { path: 'screenshots/dpr1-timer-l1-step-chrome-target.png' },
              l1Updated: { path: 'screenshots/dpr1-timer-l1-step-l1-updated.png' },
              diff: { path: 'screenshots/dpr1-timer-l1-step-diff.png' },
            },
          },
          l1MeasureTextBurst: null,
          shaperVsDomWidthChecks: [],
        },
      },
      negativeControls: {
        dpr1: {
          shift2px: { summary: { ink: 2, inkMass: 0, paint: 0, blob: 0, pass: false }, passGateAfterInjection: false, rejected: true, inkExceeds05: true },
          wrongChar: { textUsed: '2:5', summary: { ink: 0.3, inkMass: 0.3, paint: 0, blob: 0, pass: false, textMismatches: 1 }, passGateAfterInjection: false, rejected: true, textMismatches: 1 },
          m57EmptyTextRectsBlindnessProof: { samplesWithEmptyTable: 0, inkWithEmptyRuntimeStyleTable: 0, samplesWithRealTable: 2, inkWithRealGoldenTextRects: 2 },
          nodeDirectCrossCheck: { shift2pxInk: 2, shift2pxInkPass: false, shift2pxSamplesCount: 2, wrongCharInkMassWorst: 0.3, wrongCharInkMassPass: false },
          teethVerified: true,
        },
      },
      summary: {
        configuredDprs: [1],
        scenarioCount: 1,
        allVsChromeTextGatesPassConfiguredDprs: true,
        allVsChromeTextGatesPassBothDpr: false,
        rows: [{
          id: 'timer-l1-step',
          byDpr: {
            dpr1: {
              l1UpdatedVsChromeUpdated: { pass: true, ink: 0.1, inkPass: true, inkMass: 0.01, inkMassPass: true, paint: 0, paintPass: true, blob: 0, blobPass: true, textMismatches: 0, textMismatchesPass: true, maxBoxDeltaPx: 0, textRectsCount: 2, evaluatedInkMassBands: 2, reasons: [] },
              irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
            },
          },
        }],
      },
      pageErrors: [],
    };

    // Build a valid tar buffer of fake screenshot files locally to return from fake remote tar pull.
    const shotDir = path.join(tmp, 'fake-shots');
    fs.mkdirSync(shotDir, { recursive: true });
    for (const f of ['dpr1-timer-l1-step-chrome-target.png', 'dpr1-timer-l1-step-l1-updated.png', 'dpr1-timer-l1-step-diff.png']) {
      fs.writeFileSync(path.join(shotDir, f), Buffer.from(`FAKE-PNG-${f}`));
    }
    const shotsTar = path.join(tmp, 'shots.tar');
    const mkTar = spawnSync('tar', ['--force-local', '-cf', shotsTar, '-C', shotDir, '.'], { encoding: 'utf8' });
    assert.equal(mkTar.status, 0);
    const shotsTarBuf = fs.readFileSync(shotsTar);

    const fakeIo = {
      ssh: async (host, command, options = {}) => {
        sshCalls.push({ host, command, input: options.input });
        if (command.includes('git -c http.version=HTTP/1.1 clone')) throw new Error('clone should not run when skipClone=true');
        if (command.includes('text-pixel-gate-results.json') && command.trim().startsWith('cat ')) return JSON.stringify(fakeResult);
        if (command.includes('browser-runner.mjs')) {
          remoteCmd = command;
          return 'remote-ok\n';
        }
        if (command.includes('ls -d /home/ubuntu/audit-work/')) return '---\n';
        return '';
      },
      scpUpload: async (host, localPath, remotePath) => { scpCalls.push({ host, localPath, remotePath }); },
      run: async (cmd, args, options = {}) => {
        if (cmd === 'ssh' && args.some((a) => String(a).includes('tar -cf -'))) {
          return { status: 0, stdout: shotsTarBuf, stderr: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      sleep: async () => {},
      buildBundle: (auditRoot, bundleDir) => buildBundleTarBuffer(auditRoot, bundleDir),
    };

    const extraScene = {
      id: 'orch-extra-scene',
      title: '编排透传测试场景',
      initial: ['HP 100', '蓝 50'],
      target: ['HP 90', '蓝 45'],
      slots: [
        { id: 'hp', textAlign: 'left', x: 30, y: 20, width: 220, height: 40, fontPx: 24, fontWeight: 700, lineHeight: 32, color: '#102030' },
        { id: 'mp', textAlign: 'left', x: 300, y: 20, width: 220, height: 40, fontPx: 24, fontWeight: 400, lineHeight: 32, color: '#304050' },
      ],
    };

    const res = await runOrchestrated({
      host: 'fake-host',
      reportDir,
      skipClone: true,
      dprs: [1],
      scenes: ['timer-l1-step', 'orch-extra-scene'],
      extraScenes: [extraScene],
      skipPngCleanupCheck: false,
      io: fakeIo,
    });

    assert.equal(res.summary.allVsChromeTextGatesPassBothDpr, false, 'DPR1-only custom run never claims DPR1+DPR2 dual pass');
    assert.ok(remoteCmd.includes('--dprs 1'), `remote command must forward --dprs 1, got: ${remoteCmd}`);
    assert.ok(remoteCmd.includes('--scenes '), `remote command must forward --scenes, got: ${remoteCmd}`);
    assert.ok(remoteCmd.includes('timer-l1-step') && remoteCmd.includes('orch-extra-scene'));
    assert.ok(remoteCmd.includes('--scene-file'), `custom extra scenes must be passed via --scene-file, got: ${remoteCmd}`);
    assert.ok(!sshCalls.some((c) => c.command.includes('git -c http.version=HTTP/1.1 clone')), 'skipClone must skip remote git clone');
    assert.ok(sshCalls.some((c) => c.command.includes('rm -rf') && c.command.includes('/home/ubuntu/audit-work/')), 'remote dir cleanup still runs');

    // Report written ONLY to our temp reportDir, with textMismatches in MD and MD == renderMarkdownReport(JSON).
    const diskJsonPath = path.join(reportDir, 'text-pixel-gate-results.json');
    assert.ok(fs.existsSync(diskJsonPath));
    const diskJsonText = fs.readFileSync(diskJsonPath, 'utf8');
    const diskMd = fs.readFileSync(path.join(reportDir, 'TEXT-PIXEL-GATE-REPORT.md'), 'utf8');
    assert.equal(diskMd, renderMarkdownReport(JSON.parse(diskJsonText)).replace(/\r\n?/g, '\n'));
    assert.ok(diskMd.includes('textMismatches'));
    assert.ok(fs.existsSync(path.join(reportDir, 'dpr1-timer-l1-step-l1-updated.png')), 'kept PNGs flattened into reportDir');

    // skipClone=false: remote clone attempted; if clone fails and archive fallback fails, runOrchestrated rejects rather than silently passing.
    let cloneAttempted = 0;
    await assert.rejects(() => runOrchestrated({
      host: 'fake-host-2',
      reportDir: path.join(tmp, 'report-should-not-commit'),
      skipClone: false,
      cloneTimeoutSec: 2,
      io: {
        ...fakeIo,
        ssh: async (host, command) => {
          if (command.includes('git -c http.version=HTTP/1.1 clone')) { cloneAttempted += 1; throw new Error('clone network timeout'); }
          if (command.includes('ls -d /home/ubuntu/audit-work/')) return '---\n';
          return '';
        },
        run: async (cmd, args) => {
          if (cmd === 'git') return { status: 128, stdout: Buffer.alloc(0), stderr: 'fatal: not a git repo' };
          return { status: 1, stdout: '', stderr: 'forced failure' };
        },
      },
    }), /clone|archive|failed|tar/i);
    assert.equal(cloneAttempted, 1, 'skipClone=false attempts remote git clone exactly once before fallback');

    if (origReports) {
      const current = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'text-pixel-gate', 'text-pixel-gate-results.json'));
      assert.ok(current.equals(origReports), 'committed M90 report JSON must never be touched by tests');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('M214 T14 renderMarkdownReport renders textMismatches column alongside pixel/box metrics across custom DPRs and scenes', () => {
  const mkSummary = (pass, textMismatches) => ({
    pass,
    ink: 0.12, inkMax: 0.5, inkPass: true,
    inkMass: 0.03, inkMassMax: 0.15, inkMassPass: true,
    paint: 0.001, paintMax: 0.005, paintPass: true,
    blob: 2, blobMax: 16, blobPass: true,
    textMismatches, textMismatchesMax: 0, textMismatchesPass: textMismatches === 0,
    rectsMismatch: 0, rectsMismatchPass: true,
    maxBoxDeltaPx: 0, maxBoxDeltaPass: true, boxPass: textMismatches === 0,
    pixelPassFour: true,
    textRectsCount: 3, evaluatedInkMassBands: 3,
    reasons: textMismatches === 0 ? [] : ['text'],
  });

  const rowByDpr = (dprLabel, pass, tm) => ({
    pureL1Pass: pass,
    allSlotsTier1AndNoNeedsLayout: true,
    tierCounts: { tier1: 3, tier2: 0, tier3: 0 },
    needsLayoutCount: 0,
    l1UpdatedVsChromeUpdated: mkSummary(pass, tm),
    initialL1VsChromeInitial: mkSummary(true, 0),
    coldTargetVsChromeUpdated: mkSummary(true, 0),
    irVsOldUpdateVsColdTarget: { deltaGt4Pixels: 0, maxDelta: 0, diffAnyPixels: 0, pass: true },
  });

  const mkScenario = (id) => ({
    id,
    pureL1Pass: true,
    updateInfo: { tierCounts: { tier1: 3, tier2: 0, tier3: 0 }, needsLayoutCount: 0, slots: [{ tier: 1, needsLayout: false, reason: 'ok' }] },
    comparisons: {
      l1UpdatedVsChromeUpdated: { summary: { ...mkSummary(true, 0), centroidWorst: 0.2, inkMassWorstAt: ' @s' }, raw: { inkSamples: [{ dx: 0.05, dy: 0.1 }] } },
    },
  });

  const burst = {
    l1ProtoMeasureDelta: 0, l1ProtoFillDelta: 0, glDrawCallsTotal: 600,
    glDrawCallsPerStep: { min: 1, max: 1, mean: 1 }, glTexSubImage2DDuringBurst: 0,
    vboUploadBufferSubDataCalls: 1200, vboBytesUploadedPerStepMean: 256,
    jsMsPerStepWithRenderSubmit: { p50: 0.2, p95: 0.4 },
    negativeControls: { nativeMeasureTextOnce: { delta: 1 }, nonFixedWidthMeasureLoop: { calls: 580 } },
    l1MeasureTextZeroPass: true,
  };
  const neg = () => ({
    shift2px: { summary: { ink: 2.1, inkMass: 0.02, paint: 0, blob: 1, pass: false }, passGateAfterInjection: false, rejected: true, inkExceeds05: true },
    wrongChar: { textUsed: '2:5', summary: { ink: 0.3, inkMass: 0.3, paint: 0, blob: 0, pass: false, textMismatches: 1, textMismatchesPass: false }, passGateAfterInjection: false, rejected: true, textMismatches: 1 },
    sameDensityDigitSwapDisclosure: {
      textUsed: '8:58',
      summary: { ink: 0.44, inkMass: 0.04, paint: 0, blob: 0, pass: false, textMismatches: 1, textMismatchesPass: false, pixelPassFour: true, reasons: ['text'] },
      passGateAfterInjection: false,
      pixelFourPass: true,
      rejected: true,
      rejectedByTextMismatches: true,
      officialMaskingExplanation: 'textRects whitened for paint/blob',
    },
    m57EmptyTextRectsBlindnessProof: { samplesWithEmptyTable: 0, inkWithEmptyRuntimeStyleTable: 0, samplesWithRealTable: 2, inkWithRealGoldenTextRects: 2.1 },
    nodeDirectCrossCheck: { shift2pxInk: 2.1, shift2pxInkPass: false, shift2pxSamplesCount: 2, wrongCharInkMassWorst: 0.3, wrongCharInkMassPass: false },
    teethVerified: true,
  });

  const result = {
    environmentLabel: '腾讯云固定参考环境（非 M1 正式窗）',
    startedAt: '2026-12-25T00:00:00Z',
    finishedAt: '2026-12-25T00:01:00Z',
    runtime: { chromiumVersion: '140', versions: { playwright: '1.55', pixelmatch: '5.3.0', pngjs: '7.0.0' }, nodeVersion: 'v22' },
    fonts: [{ fontKey: 'noto-bold', sourceSystemFile: '/sys/Noto.ttc', sourceTtcFaceIndex: 2, sourceTtcFaceFamily: 'Noto Sans CJK SC', fontWeight: 700, bytesInMemoryOnly: 100, license: 'SIL OFL 1.1', cmapCoverageOk: true }],
    thresholds: { ...TH },
    sceneCoverage: summarizeSceneCoverage({ scenes: SCENE_DEFINITIONS, dprs: [1, 3] }),
    perDpr: {
      dpr1: { scenarios: { sA: mkScenario('sA') }, l1MeasureTextBurst: burst, shaperVsDomWidthChecks: [] },
      dpr3: { scenarios: { sA: mkScenario('sA') }, l1MeasureTextBurst: burst, shaperVsDomWidthChecks: [] },
    },
    negativeControls: { dpr1: neg(), dpr3: neg() },
    summary: {
      scenarioCount: 2,
      configuredDprs: [1, 3],
      allVsChromeTextGatesPassBothDpr: false,
      allVsChromeTextGatesPassConfiguredDprs: false,
      negativeControlsAllTeethVerified: true,
      rows: [
        { id: 'sA', byDpr: { dpr1: rowByDpr('dpr1', true, 0), dpr3: rowByDpr('dpr3', true, 0) } },
        { id: 'sB', byDpr: { dpr1: rowByDpr('dpr1', false, 2), dpr3: rowByDpr('dpr3', true, 0) } },
      ],
    },
  };

  const md = renderMarkdownReport(result);
  assert.ok(!md.includes('\r'));
  const headerLine = md.split('\n').find((l) => l.startsWith('| 场景 | DPR |'));
  assert.ok(headerLine, 'main table header exists');
  for (const col of ['ink', 'inkMass', 'paint', 'blob', 'textMismatches', 'maxBoxDeltaPx']) {
    assert.ok(headerLine.includes(col), `header must include ${col}, got: ${headerLine}`);
  }
  assert.ok(md.includes('sB | 1'), 'DPR1 row for sB present');
  assert.ok(md.includes('sB | 3'), 'custom DPR3 row for sB present (not dropped by dpr1/dpr2-only loop)');
  assert.ok(md.includes('2（**未达标 FAIL**）') || /2.*FAIL/.test(md), 'textMismatches=2 cell shows value and FAIL');
  assert.ok(md.includes('textMismatches'), 'textMismatches named explicitly in prose');
  assert.ok(md.includes('官方四件套') || md.includes('四项像素') || md.includes('pixel'), 'explains pixel-only vs textMismatches distinction');
  assert.ok(!md.includes('undefined（'), `markdown must not render literal undefined values: ${md.split('\n').find((l) => l.includes('undefined（'))}`);

  // Legacy summary stub without textMismatches field renders without throwing and without literal 'undefined'.
  const legacy = JSON.parse(JSON.stringify(result));
  for (const r of legacy.summary.rows) {
    for (const dk of Object.keys(r.byDpr)) {
      for (const ck of ['l1UpdatedVsChromeUpdated', 'initialL1VsChromeInitial', 'coldTargetVsChromeUpdated']) {
        delete r.byDpr[dk][ck].textMismatches;
        delete r.byDpr[dk][ck].textMismatchesPass;
      }
    }
  }
  const mdLegacy = renderMarkdownReport(legacy);
  assert.ok(!mdLegacy.includes('undefined（'), 'missing textMismatches renders n/a placeholder instead of undefined');
});

test('M214 T15 end-to-end pure Node proof: intent-based boxes miss UV-glyph corruption that pool-readback boxes catch via textMismatches', () => {
  // Build a shared pool identical to browser-entry.mjs createL1SlotPackerForSpec:
  // slotByteOffsetInPool = alloc.start * 128 bytes, target = { f32: poolF32, poolByteOffset: 0 }.
  const sc = SCENE_DEFINITIONS.find((s) => s.id === 'timer-l1-step');
  const T_FLOATS = 32;
  const poolF32 = new Float32Array(4096 * T_FLOATS);
  const fontKeyId = 2;
  const allChars = Array.from('2:5898圣水 /10');
  const table = new GlyphAtlasTable({ capacity: 512, atlasWidth: 2048, atlasHeight: 2048, pageCapacity: 128, maxPages: 8 });
  // Place half glyphs on page 0 and half on page 1 to verify multi-page UV decode.
  allChars.forEach((ch, i) => {
    const page = i < 6 ? 0 : 1;
    const localIdx = page === 0 ? i : i - 6;
    const cx = (localIdx % 8) * 128;
    const cy = Math.floor(localIdx / 8) * 128;
    table.register({
      fontKeyId,
      codePoint: ch.codePointAt(0),
      sizeBucketPx: 0,
      u0: (cx + 2) / 2048,
      v0: (cy + 2) / 2048,
      spanU: 40 / 2048,
      spanV: 40 / 2048,
      widthPx: 40,
      heightPx: 40,
      bearingX: 0,
      bearingY: -30,
      advance: ch === ' ' ? 12 : 40,
      atlasPage: page,
      texLayer: page,
      texWidth: 2048,
      texHeight: 2048,
      texMode: 1,
    });
  });
  table.registerAdvances(fontKeyId, new Map(allChars.map((ch) => [ch.codePointAt(0), ch === ' ' ? 12 : 40])));

  const entries = sc.slots.map((spec, i) => {
    const capacity = 32;
    const allocStart = i * 64;
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: allocStart * 128,
      target: { f32: poolF32, poolByteOffset: 0 },
      glyphProvider: table,
      fontKeyId,
      fontSizePx: spec.fontPx,
      lineHeightPx: spec.lineHeight,
      align: 'left',
      alignWidthPx: spec.width,
      x: spec.x,
      baselineY: spec.y + spec.fontPx * 1.1,
      yIsBaseline: true,
      fixedWidthPx: spec.width,
      maxGlyphs: capacity,
      texMode: 1,
      strictWidth: false,
    });
    packer.update(sc.initial[i]);
    return { packer, allocStart, capacity, spec };
  });

  // L1 update with initial -> target: packer reports tier=1.
  for (let i = 0; i < entries.length; i += 1) {
    const r = entries[i].packer.update(sc.target[i]);
    assert.equal(r.tier, 1);
    assert.equal(r.needsLayout, false);
  }

  const intentBoxes = buildCandidateBoxesFromDrawn(sc, sc.target);

  // Now simulate a real packer/atlas UV bug: slot 0's first glyph instance UV is silently overwritten with glyph '8'
  // (same footprint, different codePoint), while packer._lastText still claims '2:58'.
  const rec8 = table.lookup(fontKeyId, '8'.codePointAt(0), 0);
  poolF32WriteInstanceUv(poolF32, entries[0].allocStart, rec8);

  // 1. Old intent-based candidate boxes: all gates green (this was the M90 blind spot).
  const fakeIdenticalBitmap = makePng(240, 120);
  // Draw high-contrast vertical strokes so computeInkMass evaluatedBands > 0 (ink mass of band exceeds 2000).
  for (let y = 20; y < 90; y += 1) {
    for (let x = 10; x < 200; x += 3) {
      const at = (y * 240 + x) * 4;
      fakeIdenticalBitmap.data[at] = 15; fakeIdenticalBitmap.data[at + 1] = 25; fakeIdenticalBitmap.data[at + 2] = 40;
    }
  }
  const goldenFromTarget = {
    viewport: { width: 240, height: 120 },
    nodes: sc.slots.map((sl, i) => ({
      path: `${sc.id}/${sl.id}`,
      layout: [sl.x, sl.y, sl.width, sl.height],
      textRects: [[20, 10 + i * 55, 120, 40]],
      lines: [{ text: sc.target[i], x: 20, width: 120, baseline: 40 + i * 55 }],
      style: { fontSize: `${sl.fontPx}px`, opacity: '1' },
    })),
  };
  const evIntent = evaluateGolden({
    golden: goldenFromTarget, referencePng: fakeIdenticalBitmap, actualPng: fakeIdenticalBitmap,
    candidateBoxes: intentBoxes, pixelmatch: simplePixelmatch, text: true, mode: 'golden', requireBoxes: true,
  });
  assert.equal(evIntent.metrics.ink, 0);
  assert.equal(evIntent.metrics.inkMass, 0);
  assert.equal(evIntent.metrics.paint, 0);
  assert.equal(evIntent.metrics.blob, 0);
  assert.equal(evIntent.boxes.textMismatches, 0);
  assert.equal(evaluateTextPixelGateResult(evIntent, { textRectsCount: 2 }).pass, true, 'demonstrates why intent-based boxes let same-pixel wrong glyph pass');

  // 2. Pool-readback candidate boxes: recover drawn strings from pool UVs (including multi-page glyphs and spaces).
  const decs = entries.map((e) => decodeL1SlotDrawnText(poolF32, e.allocStart, e.capacity, table, fontKeyId, 0, { requestedText: e.packer._lastText }));
  assert.equal(decs[0].matchesRequestedText, false, 'corrupted slot mismatches requestedText');
  assert.equal(decs[1].matchesRequestedText, true, 'healthy multi-page + space slot 1 matches requestedText');
  assert.equal(decs[1].text, '圣水 8/10', 'multi-page + space decode is exact');
  assert.equal(decs[0].text, '8:58', 'corrupted slot 0 decodes to 8:58 from pool UVs');
  const drawnTexts = decs.map((d) => d.text);

  const poolBoxes = buildCandidateBoxesFromDrawn(sc, drawnTexts);
  const evPool = evaluateGolden({
    golden: goldenFromTarget, referencePng: fakeIdenticalBitmap, actualPng: fakeIdenticalBitmap,
    candidateBoxes: poolBoxes, pixelmatch: simplePixelmatch, text: true, mode: 'golden', requireBoxes: true,
  });
  assert.equal(evPool.metrics.ink, 0);
  assert.equal(evPool.metrics.paint, 0);
  assert.equal(evPool.boxes.textMismatches, 1, 'pool readback boxes flag textMismatches=1');
  const gPool = evaluateTextPixelGateResult(evPool, { textRectsCount: 2 });
  assert.equal(gPool.pass, false);
  const sPool = summarizeGateMetrics(evPool, gPool);
  assert.equal(sPool.pixelPassFour, true);
  assert.equal(sPool.textMismatches, 1);
  assert.equal(sPool.textMismatchesPass, false);
  assert.equal(sPool.pass, false);

  // 3. Shortening string clears stale tail instances so pool decode does not resurrect dropped tail glyphs.
  entries[1].packer.update('圣水 8');
  const shortened = decodeL1SlotDrawnText(poolF32, entries[1].allocStart, entries[1].capacity, table, fontKeyId, 0, { requestedText: entries[1].packer._lastText });
  assert.equal(shortened.text, '圣水 8', 'cleared tail instances are not decoded as leftover glyphs');
});

test('M214 T16 summarizeGateMetrics on saved M90 real JSON shape recomputes honestly (read-only inspection of committed JSON)', () => {
  const p = path.join(AUDIT_DIR, 'reports', 'text-pixel-gate', 'text-pixel-gate-results.json');
  const raw = fs.readFileSync(p, 'utf8');
  const before = Buffer.from(raw);
  const j = JSON.parse(raw);
  assert.equal(j.summary.scenarioCount, 4, 'committed M90 report remains the historical 4-scene snapshot (unmodified)');
  assert.equal(j.summary.allVsChromeTextGatesPassBothDpr, true);

  // Historical M90 JSON: 8:58 swap had all four pixel/ink pass flags TRUE (ink=0.449<=0.5, inkMass=0.044<=0.15, paint=0, blob=0),
  // yet legacy pixelPassFour was written as false because old summarizeGateMetrics set pixelPassFour=gatePass.
  // Verify our new summarizeGateMetrics distinguishes pixelFour (true) from textMismatches/pass (false), and renderMarkdownReport
  // recomputes pixelFour from the four *Pass flags rather than the legacy mislabeled pixelPassFour field.
  const swapNc = j.negativeControls.dpr1.sameDensityDigitSwapDisclosure;
  assert.equal(swapNc.summary.inkPass, true);
  assert.equal(swapNc.summary.inkMassPass, true);
  assert.equal(swapNc.summary.paintPass, true);
  assert.equal(swapNc.summary.blobPass, true);
  assert.equal(swapNc.summary.pixelPassFour, false, 'legacy M90 field had pixelPassFour=gatePass (false); we document this explicitly');
  assert.equal(swapNc.summary.textMismatches, 1);
  assert.equal(swapNc.passGateAfterInjection, false);
  assert.ok(swapNc.summary.reasons.includes('text'));

  const rebuilt = summarizeGateMetrics({
    pass: swapNc.summary.pass, reasons: swapNc.summary.reasons, warnings: [], textEnabled: true,
    metrics: {
      ink: swapNc.summary.ink, inkMass: swapNc.summary.inkMass, paint: swapNc.summary.paint, blob: swapNc.summary.blob,
      maxBoxDeltaPx: 0, rects: 0, text: swapNc.summary.textMismatches, onlyReference: 0, onlyAdapted: 0,
    },
    boxes: { mismatches: 0, textMismatches: swapNc.summary.textMismatches, onlyReference: 0, onlyAdapted: 0, pass: false },
    inkMassDetail: { evaluatedBands: 2 }, inkDetail: { samples: [{}, {}] },
  }, evaluateTextPixelGateResult({
    pass: false, reasons: ['text'], textEnabled: true,
    metrics: {
      ink: swapNc.summary.ink, inkMass: swapNc.summary.inkMass, paint: swapNc.summary.paint, blob: swapNc.summary.blob,
      maxBoxDeltaPx: 0, rects: 0, text: swapNc.summary.textMismatches, onlyReference: 0, onlyAdapted: 0,
    },
    boxes: { mismatches: 0, textMismatches: swapNc.summary.textMismatches, onlyReference: 0, onlyAdapted: 0, pass: false },
    inkMassDetail: { evaluatedBands: 2 }, inkDetail: { samples: [{}, {}] },
  }, { textRectsCount: 2 }));
  assert.equal(rebuilt.pixelPassFour, true, 'recomputed pixelPassFour is genuinely the four pixel/ink metrics (all pass)');
  assert.equal(rebuilt.textMismatches, 1);
  assert.equal(rebuilt.pass, false);
  // Reconstruct a M90-shaped summary via summarizeGateMetrics-like input and check Markdown renders it cleanly:
  // historical saved MD is NOT modified; renderMarkdownReport on historical JSON works and includes textMismatches header.
  const mdFromOld = renderMarkdownReport(j);
  assert.ok(mdFromOld.includes('textMismatches (=0)'));
  assert.ok(mdFromOld.includes('`pixelFour = true`'), 'renderMarkdownReport recomputes pixelFour=true for historical 8:58 swap from per-metric flags');
  assert.ok(mdFromOld.includes('被 `textMismatches` 单独拒绝：true'), 'markdown explicitly states swap rejected solely by textMismatches');
  assert.ok(!mdFromOld.includes('undefined（'), 'no undefined rendered in table cells');
  assert.ok(fs.readFileSync(p).equals(before), 'committed JSON byte-identical after test');
});

test('M214 T17 fontWeight/font consistency and boundary fixture flags validated without relaxing thresholds', () => {
  const base = SCENE_DEFINITIONS[0];
  // fontWeight 500 with no explicit font defaults to noto-regular (no false conflict).
  const w500 = validateSceneDefinition({
    ...base,
    slots: [{ ...base.slots[0], font: undefined, fontWeight: 500 }, { ...base.slots[1] }],
  });
  assert.equal(w500.scene.slots[0].font, 'noto-regular');

  // Thresholds never loosened by scene config or gate calls.
  assert.throws(() => evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, thresholds: { boxTolerancePx: 1 } }), RangeError);
  assert.throws(() => evaluateTextPixelGateResult(baseEval(), { textRectsCount: 2, thresholds: { inkMassMax: 0.2 } }), RangeError);
  assert.equal(OFFICIAL_TEXT_GATE_THRESHOLDS.inkMax, 0.5);
  assert.equal(OFFICIAL_TEXT_GATE_THRESHOLDS.inkMassMax, 0.15);
  assert.equal(OFFICIAL_TEXT_GATE_THRESHOLDS.paintMax, 0.005);
  assert.equal(OFFICIAL_TEXT_GATE_THRESHOLDS.blobMax, 16);
  assert.equal(OFFICIAL_TEXT_GATE_THRESHOLDS.boxTolerancePx, 0.5);
});

test('M214 T18 verifier fails closed on missing negativeControls, empty comparisons and pureL1Pass=false', () => {
  const mkComp = () => ({ summary: { pass: true, textMismatches: 0, textMismatchesPass: true } });
  const mkRow = () => ({ pass: true, textMismatches: 0, textMismatchesPass: true });
  const mkScenario = () => ({
    id: 'timer-l1-step',
    pureL1Expected: true,
    pureL1Pass: true,
    comparisons: {
      initialL1VsChromeInitial: mkComp(),
      l1UpdatedVsChromeUpdated: mkComp(),
      coldTargetVsChromeUpdated: mkComp(),
    },
  });
  const mkResult = () => ({
    summary: {
      configuredDprs: [1],
      dualDpr12Covered: false,
      allVsChromeTextGatesPassBothDpr: false,
      allVsChromeTextGatesPassConfiguredDprs: true,
      negativeControlsAllTeethVerified: true,
      allIrVsOldPassConfiguredDprs: true,
      rows: [{ id: 'timer-l1-step', byDpr: { dpr1: { l1UpdatedVsChromeUpdated: mkRow() } } }],
    },
    negativeControls: { dpr1: { teethVerified: true } },
    perDpr: { dpr1: { pageErrors: [], scenarios: { 'timer-l1-step': mkScenario() } } },
    pageErrors: [],
  });

  const base = mkResult();
  assert.equal(isTextPixelGateResultPassing(base), true);
  assert.equal(gateExitCode(base), 0);

  // 1. negativeControls object entirely absent must fail (previously `if (nc && ...)` silently skipped).
  const noNc = mkResult();
  delete noNc.negativeControls;
  assert.equal(isTextPixelGateResultPassing(noNc), false, 'missing negativeControls must fail closed');
  assert.equal(gateExitCode(noNc), 1);
  const noNcDpr = mkResult();
  delete noNcDpr.negativeControls.dpr1;
  assert.equal(isTextPixelGateResultPassing(noNcDpr), false, 'missing negativeControls for configured DPR must fail closed');
  const nonBoolTeeth = mkResult();
  nonBoolTeeth.negativeControls.dpr1.teethVerified = 'yes';
  assert.equal(isTextPixelGateResultPassing(nonBoolTeeth), false, 'teethVerified must be boolean true');

  // 2. Scenario with empty comparisons must fail (previously zero VsChrome keys -> zero failures).
  const emptyComps = mkResult();
  emptyComps.perDpr.dpr1.scenarios['timer-l1-step'].comparisons = {};
  assert.equal(isTextPixelGateResultPassing(emptyComps), false, 'scenario with empty comparisons must fail closed');

  // 3. Scenario missing comparisons + pureL1Pass=false must fail (previously pureL1 check was nested inside comparison loop).
  const emptyCompsPureFail = mkResult();
  delete emptyCompsPureFail.perDpr.dpr1.scenarios['timer-l1-step'].comparisons;
  emptyCompsPureFail.perDpr.dpr1.scenarios['timer-l1-step'].pureL1Pass = false;
  assert.equal(isTextPixelGateResultPassing(emptyCompsPureFail), false, 'missing comparisons + pureL1Pass=false must fail closed');

  // 4. Scenario with green comparisons but pureL1Pass=false must fail.
  const pureFail = mkResult();
  pureFail.perDpr.dpr1.scenarios['timer-l1-step'].pureL1Pass = false;
  assert.equal(isTextPixelGateResultPassing(pureFail), false, 'pureL1Pass=false must fail even with green comparisons');

  // 5. Scenario missing pureL1Pass on a pure-L1-expected scene must fail closed.
  const pureMissing = mkResult();
  delete pureMissing.perDpr.dpr1.scenarios['timer-l1-step'].pureL1Pass;
  assert.equal(isTextPixelGateResultPassing(pureMissing), false, 'missing pureL1Pass on pure-L1 scene must fail closed');

  // 6. Non-pure boundary scenario is exempt from pureL1Pass but still needs a VsChrome comparison.
  const boundaryOk = mkResult();
  Object.assign(boundaryOk.perDpr.dpr1.scenarios['timer-l1-step'], { pureL1Expected: false, pureL1Pass: null });
  assert.equal(isTextPixelGateResultPassing(boundaryOk), true, 'non-pure scenario exempt from pureL1Pass but still compared VsChrome');
  const boundaryNoCmp = mkResult();
  Object.assign(boundaryNoCmp.perDpr.dpr1.scenarios['timer-l1-step'], { pureL1Expected: false, pureL1Pass: null, comparisons: {} });
  assert.equal(isTextPixelGateResultPassing(boundaryNoCmp), false, 'non-pure scenario without VsChrome comparison must fail closed');

  // 7. perDpr with zero scenarios must fail closed.
  const noScenarios = mkResult();
  noScenarios.perDpr.dpr1.scenarios = {};
  assert.equal(isTextPixelGateResultPassing(noScenarios), false, 'missing perDpr scenarios must fail closed');

  // 8. Nonzero textMismatches must fail even when pass/textMismatchesPass flags are forged true.
  const forgedZero = mkResult();
  forgedZero.perDpr.dpr1.scenarios['timer-l1-step'].comparisons.l1UpdatedVsChromeUpdated = {
    summary: { pass: true, textMismatches: 1, textMismatchesPass: true },
  };
  assert.equal(isTextPixelGateResultPassing(forgedZero), false, 'nonzero textMismatches must fail closed');
});

test('M214 T19 admissionMatchesSceneExpectation distinguishes expected L2 fallback from accidental pure-L1 admission', () => {
  const pureScene = SCENE_DEFINITIONS[0];
  const boundaryScene = NON_PURE_L1_SCENE_FIXTURES.find((s) => s.id === 'boundary-non-whitelist-middle-dot');
  assert.ok(boundaryScene && boundaryScene.pureL1Expected === false);
  const pureAdmitted = {
    results: [
      { tier: 1, needsLayout: false, kernelSteps: 0, measureTextCalls: 0 },
      { tier: 1, needsLayout: false, kernelSteps: 0, measureTextCalls: 0 },
    ],
    pureL1SlotsPass: true,
  };
  assert.equal(admissionMatchesSceneExpectation(pureScene, pureAdmitted), true);
  assert.equal(admissionMatchesSceneExpectation(pureScene, {
    results: [{ tier: 2, needsLayout: true }, { tier: 1, needsLayout: false }],
    pureL1SlotsPass: false,
  }), false);

  const l2Fallback = {
    results: [{ tier: 2, needsLayout: true }, { tier: 2, needsLayout: true }],
    pureL1SlotsPass: false,
  };
  assert.equal(admissionMatchesSceneExpectation(boundaryScene, l2Fallback), true, 'expected tier=2/needsLayout=true matches non-pure expectation');
  const accidentalPure = {
    results: [{ tier: 1, needsLayout: false }, { tier: 1, needsLayout: false }],
    pureL1SlotsPass: true,
  };
  assert.equal(admissionMatchesSceneExpectation(boundaryScene, accidentalPure), false, 'accidental pure-L1 admission must not match non-pure expectation');
  const partial = {
    results: [{ tier: 2, needsLayout: true }, { tier: 1, needsLayout: false }],
    pureL1SlotsPass: false,
  };
  assert.equal(admissionMatchesSceneExpectation(boundaryScene, partial), false, 'mixed admission != expected [2,2]');
  const noExpectedTiers = { ...boundaryScene };
  delete noExpectedTiers.expectedTierPerSlot;
  assert.equal(admissionMatchesSceneExpectation(noExpectedTiers, l2Fallback), true, 'fallback: non-pure scene matches when not all pure-L1 admitted');
  assert.equal(admissionMatchesSceneExpectation(noExpectedTiers, accidentalPure), false, 'fallback: non-pure scene rejects accidental all-pure admission');

  const runnerSrc = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'text-pixel-gate', 'browser-runner.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(!/admission\.allPureL1Admitted \|\| true/.test(runnerSrc), 'browser-runner must not contain the || true always-true fallback');
  assert.ok(runnerSrc.includes('admissionMatchesSceneExpectation'), 'browser-runner must use the extracted pure-Node expectation helper');
});

test('M214 T20 fullwidth punctuation scene content matches its coverageTags and is admitted by real L1 packer', () => {
  const scene = SCENE_DEFINITIONS.find((s) => s.id === 'mixed-width-cjk-latin-punct');
  assert.ok(scene);
  assert.ok(scene.coverageTags.includes('fullwidth-punct'));
  const allTexts = [...scene.initial, ...scene.target].join('');
  assert.ok(/[\u3000-\u303f\uff01-\uff60\uffe0-\uffe5]/u.test(allTexts), 'scene must actually contain fullwidth punctuation code points');
  assert.ok(allTexts.includes('\uff0c') && allTexts.includes('\u3002'), 'scene covers both fullwidth comma U+FF0C and ideographic full stop U+3002');

  for (const sc of [...SCENE_DEFINITIONS, ...NON_PURE_L1_SCENE_FIXTURES]) {
    const claims = analyzeSceneCoverageClaims(sc);
    assert.equal(claims.ok, true, `${sc.id} coverageTags contradict content: ${claims.violations.join('; ')}`);
  }

  // Negative control: claiming fullwidth-punct without any fullwidth char is rejected by analyzer and validator.
  const bogus = { ...scene, id: 'bogus-fullwidth-claim', initial: ['技能 火球术 Lv.3', '冷却 12.5s'], target: ['技能 烈焰风暴 Lv.4', '冷却 09.8s'] };
  const bogusCheck = analyzeSceneCoverageClaims(bogus);
  assert.equal(bogusCheck.ok, false);
  assert.ok(bogusCheck.violations.some((v) => v.startsWith('fullwidth-punct')));
  assert.throws(() => validateSceneDefinition(bogus), /fullwidth-punct|coverageTags/i);

  // Real packer admission in pure Node for the fullwidth punctuation scene (same stub atlas pattern as T4).
  scene.slots.forEach((slotSpec, idx) => {
    const fk = slotSpec.fontWeight === 700 ? 2 : 1;
    const { packer } = makeStubAtlasAndPacker([scene.initial[idx], scene.target[idx]], slotSpec, { fontKeyId: fk });
    packer.update(scene.initial[idx]);
    const r = packer.update(scene.target[idx]);
    assert.equal(r.tier, 1, `${scene.id}[${idx}] fullwidth target expected tier=1, got ${r.tier} reason=${r.reason}`);
    assert.equal(r.needsLayout, false);
    assert.equal(r.measureTextCalls, 0);
  });
});
