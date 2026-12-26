import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  OFFICIAL_TEXT_GATE_THRESHOLDS,
  SCENE_DEFINITIONS,
  FIXED_DIGIT_ALPHABET,
  formatFixedTimer,
  formatFixedElixir,
  l1StepTexts,
  extractSfntFace,
  computeSfntChecksum,
  glyphIdForCodePoint,
  verifyCodePointCoverage,
  scaleRectToDevice,
  buildDeviceGoldenTable,
  toCssGoldenTable,
  computeBaselineFromSlot,
  computeGlyphQuadFromCrop,
  evaluateTextPixelGateResult,
} from '../../tools/text-pixel-gate/slot-geometry.mjs';
import {
  GOLDEN_THRESHOLDS,
  resolveThresholds,
  computePaintBlob,
  computeInkShift,
  computeInkMass,
} from '../../tools/golden-compare/compare-metrics.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function makePng(width, height, fill = [255, 255, 255, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

function drawVerticalBars(png, originX, originY, pattern) {
  for (let c = 0; c < pattern.length; c += 1) {
    if (!pattern[c]) continue;
    for (let y = originY; y < originY + 18; y += 1) {
      const at = (y * png.width + (originX + c)) * 4;
      png.data[at] = 20;
      png.data[at + 1] = 30;
      png.data[at + 2] = 50;
      png.data[at + 3] = 255;
    }
  }
}

function shiftPng(src, dx, dy) {
  const out = makePng(src.width, src.height);
  for (let y = 0; y < src.height; y += 1) {
    for (let x = 0; x < src.width; x += 1) {
      const sx = x - dx;
      const sy = y - dy;
      if (sx < 0 || sy < 0 || sx >= src.width || sy >= src.height) continue;
      const sAt = (sy * src.width + sx) * 4;
      const dAt = (y * src.width + x) * 4;
      out.data[dAt] = src.data[sAt];
      out.data[dAt + 1] = src.data[sAt + 1];
      out.data[dAt + 2] = src.data[sAt + 2];
      out.data[dAt + 3] = 255;
    }
  }
  return out;
}

test('official thresholds match GOLDEN_THRESHOLDS and refuse looser overrides', () => {
  assert.deepEqual(OFFICIAL_TEXT_GATE_THRESHOLDS, GOLDEN_THRESHOLDS);
  assert.equal(GOLDEN_THRESHOLDS.inkMax, 0.5);
  assert.equal(GOLDEN_THRESHOLDS.inkMassMax, 0.15);
  assert.equal(GOLDEN_THRESHOLDS.paintMax, 0.005);
  assert.equal(GOLDEN_THRESHOLDS.blobMax, 16);
  assert.throws(() => resolveThresholds({ inkMax: 0.6 }), RangeError);
  assert.throws(() => resolveThresholds({ inkMassMax: 0.2 }), RangeError);
  assert.throws(() => resolveThresholds({ paintMax: 0.01 }), RangeError);
  assert.throws(() => resolveThresholds({ blobMax: 17 }), RangeError);
});

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

function loadRealPixelmatchOrNull() {
  const auditDir = path.resolve(__dirname, '..', '..');
  const mainCheckoutRoot = getMainCheckoutRoot(auditDir);
  const bases = [
    process.env.AUDIT_TYPORA_ROOT,
    path.resolve(__dirname, '..', '..', '..', '..', 'typora-wt-audit'),
    mainCheckoutRoot && path.join(mainCheckoutRoot, 'typora-wt-audit'),
  ].filter(Boolean);
  for (const base of bases) {
    const pkg = path.join(base, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    try {
      const mod = createRequire(pkg)('pixelmatch');
      return typeof mod === 'function' ? mod : mod.default;
    } catch { /* next */ }
  }
  return null;
}

test('official compare-metrics ink/inkMass/paint/blob on synthetic bitmaps are NOT identically zero', () => {
  const realPixelmatch = loadRealPixelmatchOrNull();
  // Fallback pure pixel-delta matcher only when typora node_modules are absent (clean standalone clone).
  const simplePixelmatch = realPixelmatch || ((a, b, out, w, h, opts = {}) => {
    const th = (opts.threshold ?? 0.12) * 255;
    let changed = 0;
    for (let i = 0; i < w * h; i += 1) {
      const p = i * 4;
      const dr = Math.abs(a[p] - b[p]);
      const dg = Math.abs(a[p + 1] - b[p + 1]);
      const db = Math.abs(a[p + 2] - b[p + 2]);
      if (Math.max(dr, dg, db) > th) {
        changed += 1;
        out[p] = 255; out[p + 1] = 0; out[p + 2] = 0; out[p + 3] = 255;
      } else {
        out[p] = 255; out[p + 1] = 255; out[p + 2] = 255; out[p + 3] = 255;
      }
    }
    return changed;
  });

  const ref = makePng(120, 60);
  drawVerticalBars(ref, 30, 20, [1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 0, 1]);
  const golden = {
    nodes: [{
      path: 'synthetic/text',
      textRects: [[26, 16, 24, 26]],
      style: { fontSize: '20px', opacity: '1' },
      lines: [{ text: 'demo', x: 30, width: 12, baseline: 38 }],
    }],
  };

  // 1. Identical -> ink = 0, inkMass = 0, paint = 0
  const sameInk = computeInkShift(golden, ref, { referencePng: ref, text: true });
  assert.equal(sameInk.ink, 0);
  assert.equal(sameInk.samples.length, 1);
  const sameMass = computeInkMass(golden, ref, ref, { text: true });
  assert.equal(sameMass.inkMassWorst, 0);
  assert.ok(sameMass.evaluatedBands >= 1, `expected band evaluated (>2000 mass), got ${sameMass.evaluatedBands}`);

  // 2. Shift by 2px -> computeInkShift must be > 0 (and > 0.5, failing ink gate), proving NOT identically 0!
  const shifted = shiftPng(ref, 2, 0);
  const shiftInk = computeInkShift(golden, shifted, { referencePng: ref, text: true });
  assert.ok(shiftInk.samples.length === 1);
  assert.ok(shiftInk.ink > 1.5, `expected shiftInk ~ 2.0 for 2px shift, got ${shiftInk.ink}`);
  assert.equal(shiftInk.pass, false);

  // 2b. M57 trap: when golden table has empty textRects, the EXACT same shifted image gives ink = 0 with samples=[]
  const emptyRectsGolden = { nodes: [{ ...golden.nodes[0], textRects: [] }] };
  const blindInk = computeInkShift(emptyRectsGolden, shifted, { referencePng: ref, text: true });
  assert.equal(blindInk.ink, 0);
  assert.equal(blindInk.samples.length, 0);

  // 3. Add ink blob -> computeInkMass increases and inkMass delta > 0
  const larger = makePng(200, 80);
  drawVerticalBars(larger, 40, 25, [1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1]);
  const bigGolden = {
    nodes: [{
      path: 'synthetic/large',
      textRects: [[36, 20, 44, 30]],
      style: { fontSize: '24px', opacity: '1' },
      lines: [{ text: 'large-line-text', x: 40, width: 34, baseline: 43 }],
    }],
  };
  const extraInk = { width: larger.width, height: larger.height, data: new Uint8Array(larger.data) };
  for (let y = 28; y < 40; y += 1) {
    for (let x = 66; x < 74; x += 1) {
      const at = (y * extraInk.width + x) * 4;
      extraInk.data[at] = 20; extraInk.data[at + 1] = 30; extraInk.data[at + 2] = 50;
    }
  }
  const baseMass = computeInkMass(bigGolden, larger, larger, { text: true });
  const extraMass = computeInkMass(bigGolden, extraInk, larger, { text: true });
  assert.ok(baseMass.evaluatedBands >= 1, `expected >=1 evaluated band, got ${baseMass.evaluatedBands}`);
  assert.equal(baseMass.inkMassWorst, 0);
  assert.ok(extraMass.inkMassWorst > 0, `expected inkMassWorst > 0 when ink blob added, got ${extraMass.inkMassWorst}`);

  // 4. computePaintBlob via real computePaintBlob: shift creates non-edge differences; extra blob > blobDelta creates blob > 0
  // Use a real YIQ-free exact pixelmatch stand-in is NOT used here: verify computePaintBlob requires pixelmatch and works with injected fn.
  const pbSame = computePaintBlob(ref, ref, { pixelmatch: simplePixelmatch });
  assert.equal(pbSame.paint, 0);
  assert.equal(pbSame.largest, 0);
  assert.equal(pbSame.textMaskedPixels, 0);

  // Non-text masked difference outside edges: both blob and paint must react with real computePaintBlob.
  const blobA = makePng(80, 80);
  const blobB = makePng(80, 80);
  for (let y = 50; y < 60; y += 1) {
    for (let x = 50; x < 60; x += 1) {
      const at = (y * 80 + x) * 4;
      blobB.data[at] = 0; blobB.data[at + 1] = 0; blobB.data[at + 2] = 0;
    }
  }
  const pbBlob = computePaintBlob(blobB, blobA, { pixelmatch: simplePixelmatch });
  assert.ok(pbBlob.largest >= 100, `expected blob >= 100, got ${pbBlob.largest}`);
  assert.ok(pbBlob.paint > 0);
  assert.equal(pbBlob.pass, false);

  // Official design property: passing textRects causes computePaintBlob to whiten textRects by design
  // (text placement is judged by ink/inkMass instead of paint). A non-text-region perturbation outside
  // textRects and away from strong gradients IS caught by paint & blob:
  const pbPerturbOutsideText = computePaintBlob(blobB, blobA, { pixelmatch: simplePixelmatch, textRects: [[5, 5, 20, 20]] });
  assert.ok(pbPerturbOutsideText.textMaskedCount === 1 && pbPerturbOutsideText.paint > 0);
});

test('scene definitions meet the four required text scenarios and fixed L1 formatting', () => {
  assert.ok(SCENE_DEFINITIONS.length >= 4, 'default matrix covers at least the four baseline pure-L1 scenes');
  const baselineFour = SCENE_DEFINITIONS.slice(0, 4);
  assert.deepEqual(baselineFour.map((s) => s.id), ['hud-large-digits', 'mixed-cn-en-label', 'continuous-multichar', 'timer-l1-step']);
  assert.ok(SCENE_DEFINITIONS[0].initial.some((t) => t.includes('3:00') || t.includes('圣水 8/10')));
  assert.ok(SCENE_DEFINITIONS[0].initial.includes('3:00'));
  assert.ok(SCENE_DEFINITIONS[0].initial.includes('圣水 8/10'));
  assert.ok(SCENE_DEFINITIONS[1].initial.some((t) => t.includes('经典卡组 圣水消耗')));
  assert.ok(SCENE_DEFINITIONS[2].initial.some((t) => t.includes('EPIC 传奇卡牌 12')));
  assert.deepEqual(SCENE_DEFINITIONS[3].initial[0], '2:59');
  assert.deepEqual(SCENE_DEFINITIONS[3].target[0], '2:58');

  assert.equal(formatFixedTimer(179), '2:59');
  assert.equal(formatFixedTimer(178), '2:58');
  assert.equal(formatFixedTimer(60), '1:00');
  assert.equal(formatFixedTimer(5), '0:05');
  assert.equal(formatFixedElixir(0), '0.0/10');
  assert.equal(formatFixedElixir(89), '8.9/10');
  assert.equal(l1StepTexts(0)[0].length, l1StepTexts(59)[0].length);

  // Fixed-width numeric L1 characters are a subset of prebaked alphabet.
  for (let s = 0; s < 180; s += 1) {
    for (const ch of l1StepTexts(s, { shortTimer: true })[0]) {
      assert.ok(FIXED_DIGIT_ALPHABET.includes(ch));
    }
  }
});

test('extractSfntFace produces valid standalone TTF from a synthetic TTC wrapper and keeps checksums consistent', () => {
  const ttf = buildMinimalTtf();
  // Wrap as TTC with 2 faces pointing to the same sfnt offset (and a second at a shifted aligned position).
  const headerSize = 12 + 8;
  const paddedFirst = headerSize + ttf.byteLength + ((4 - (ttf.byteLength % 4)) % 4);
  const total = paddedFirst + ttf.byteLength + 4;
  const ttc = new Uint8Array(total);
  ttc[0] = 0x74; ttc[1] = 0x74; ttc[2] = 0x63; ttc[3] = 0x66;
  ttc[4] = 0; ttc[5] = 1; ttc[6] = 0; ttc[7] = 0;
  ttc[8] = 0; ttc[9] = 0; ttc[10] = 0; ttc[11] = 2;
  const dv = new DataView(ttc.buffer);
  dv.setUint32(12, headerSize);
  dv.setUint32(16, paddedFirst);
  ttc.set(ttf, headerSize);
  ttc.set(ttf, paddedFirst);

  // Note: sfnt table offsets inside TTC are relative to TTC start per OpenType spec; buildMinimalTtf writes offsets relative to 0.
  // extractSfntFace copies tables by source offsets; test with a TTC where offsets match real file positions by adjusting table records.
  const adjustTableOffsets = (base) => {
    const num = (ttc[base + 4] << 8) | ttc[base + 5];
    for (let i = 0; i < num; i += 1) {
      const p = base + 12 + i * 16;
      const oldOff = dv.getUint32(p + 8);
      dv.setUint32(p + 8, base + oldOff);
    }
  };
  adjustTableOffsets(headerSize);
  // Rebuild second face with adjusted offsets at paddedFirst.
  ttc.set(ttf, paddedFirst);
  adjustTableOffsets(paddedFirst);

  const face0 = extractSfntFace(ttc, 0);
  assert.equal(face0.faceIndex, 0);
  assert.equal(computeSfntChecksum(face0.bytes) >>> 0, 0xb1b0afba);
  const reExtract = extractSfntFace(face0.bytes, 0);
  assert.equal(reExtract.numTables, face0.numTables);

  assert.throws(() => extractSfntFace(ttc, 99), RangeError);
  assert.throws(() => extractSfntFace(new Uint8Array([0, 1, 2, 3]), 0), RangeError);

  // glyphIdForCodePoint on minimal TTF (fixture maps 'A' -> gid 1? check against return shape).
  const gidA = glyphIdForCodePoint(face0.bytes, 65);
  assert.equal(typeof gidA, 'number');
  const cov = verifyCodePointCoverage(face0.bytes, [65, 66, 67, 86]);
  assert.equal(typeof cov.ok, 'boolean');
  assert.ok(Array.isArray(cov.missing));
});

test('golden table device-pixel scaling preserves textRects and converts fontSize/lines proportionally', () => {
  const css = toCssGoldenTable([
    {
      path: 's/a',
      layout: [10, 20, 100, 40],
      textRects: [[12, 22, 80, 30]],
      lines: [{ text: 'abc', x: 12, width: 80, baseline: 48, starts: [0, 10, 20] }],
      style: { fontSize: '20px', lineHeight: '28px', opacity: '1' },
    },
  ], 200, 100);
  assert.deepEqual(css.nodes[0].textRects, [[12, 22, 80, 30]]);
  const dev2 = buildDeviceGoldenTable(css, 2);
  assert.deepEqual(dev2.nodes[0].layout, [10, 20, 100, 40]);
  assert.deepEqual(dev2.nodes[0].textRects, [[24, 44, 160, 60]]);
  assert.deepEqual(dev2.nodes[0].lines[0].starts, [0, 20, 40]);
  assert.equal(dev2.nodes[0].style.fontSize, '40px');
  assert.equal(dev2.nodes[0].lines[0].baseline, 96);
  assert.deepEqual(scaleRectToDevice([1.5, 2.25, 3, 4], 2), [3, 4.5, 6, 8]);
  assert.throws(() => buildDeviceGoldenTable(css, 0), RangeError);
});

test('baseline and crop-to-quad geometry pure functions preserve pen and baseline anchors', () => {
  const baseline = computeBaselineFromSlot({ y: 100, fontPx: 36, lineHeight: 48 }, { ascent: 33, descent: 8 });
  // halfLeading = (48 - 41)/2 = 3.5 -> baseline = 100 + 3.5 + 33 = 136.5
  assert.equal(baseline, 136.5);
  assert.equal(computeBaselineFromSlot({ y: 10, fontPx: 20, lineHeight: 20 }, { ascent: 15, descent: 5 }), 10 + 0 + 15);

  const quad = computeGlyphQuadFromCrop({
    cropX0: 10, cropY0: 20, cropX1: 30, cropY1: 52,
    penDevX: 12, penDevY: 50,
  }, 2);
  assert.equal(quad.widthPx, 10);
  assert.equal(quad.heightPx, 16);
  assert.equal(quad.bearingX, -1);
  assert.equal(quad.bearingY, -15);
  assert.deepEqual(quad.screenRect, [-1, -15, 9, 1]);
});

test('evaluateTextPixelGateResult refuses empty textRects and zero evaluated inkMass bands (anti-M57)', () => {
  const baseEval = {
    pass: true,
    reasons: [],
    warnings: [],
    textEnabled: true,
    thresholds: { inkMax: 0.5, inkMassMax: 0.15, paintMax: 0.005, blobMax: 16 },
    metrics: { ink: 0.05, inkMass: 0.01, paint: 0.001, blob: 3, maxBoxDeltaPx: 0, rects: 0, text: 0, onlyReference: 0, onlyAdapted: 0 },
    boxes: { mismatches: 0, textMismatches: 0, onlyReference: 0, onlyAdapted: 0, pass: true },
    inkMassDetail: { evaluatedBands: 2, skippedLowMassBands: 0 },
    inkDetail: { samples: [{ dx: 0, dy: 0, worst: 0 }] },
  };
  const okCheck = evaluateTextPixelGateResult(baseEval, { textRectsCount: 2 });
  assert.equal(okCheck.pass, true);

  const emptyRectsCheck = evaluateTextPixelGateResult(baseEval, { textRectsCount: 0 });
  assert.equal(emptyRectsCheck.pass, false);
  assert.ok(emptyRectsCheck.reasons.includes('ink-textrects-empty'));

  const zeroBandsEval = { ...baseEval, inkMassDetail: { evaluatedBands: 0 } };
  const zeroBandsCheck = evaluateTextPixelGateResult(zeroBandsEval, { textRectsCount: 2 });
  assert.equal(zeroBandsCheck.pass, false);
  assert.ok(zeroBandsCheck.reasons.includes('inkmass-no-evaluated-bands'));
});

test('source hygiene of tools/text-pixel-gate: no eval/new Function, pure LF, browser entry has no node: imports', () => {
  const toolDir = path.resolve(__dirname, '../../tools/text-pixel-gate');
  const files = fs.readdirSync(toolDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 6);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(toolDir, f), 'utf8');
    assert.ok(!raw.includes('\r'), `${f} contains CR (not pure LF)`);
    assert.ok(!raw.includes('eval('), `${f} contains eval(`);
    assert.ok(!raw.includes('new Function'), `${f} contains new Function`);
    if (f === 'browser-entry.mjs') {
      assert.ok(!raw.includes('node:'), 'browser-entry.mjs must not import node:*');
    }
  }
});
