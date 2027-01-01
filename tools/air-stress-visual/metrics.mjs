/**
 * Deterministic visual stress pixel + box gate metrics and detector-sensitivity mutation self-test.
 *
 * Reuses read-only repo modules:
 *  - tools/air-gate/png-diff.mjs (computeDiffStats, diffPixels, inkMass, diffBoundingBox, perRegionStats)
 *  - tools/golden-compare/compare-metrics.mjs (GOLDEN_THRESHOLDS, computePaintBlob, computeInkMass,
 *    computeInkShift, inkMassOf, compareBoxTree, evaluateGolden types/threshold rules)
 *
 * Thresholds: GOLDEN_THRESHOLDS in compare-metrics.mjs is { paintMax: 0.005, blobMax: 16, inkMax: 0.5,
 * inkMassMax: 0.15, boxTolerancePx: 0.5 }, identical to docs/00-VISION-AND-BOUNDARIES.md §3 H4
 * (`inkMax=0.5, inkMassMax=0.15, paintMax=0.005, blobMax=16`, box tolerance `<= 0.5px`). Hard limits never relax.
 *
 * Anti-false-green invariants (AGENTS.md M57 / §2B):
 *  - ink (`computeInkShift` shiftWorst) is ONLY computed from non-empty textRects; empty textRects
 *    fail closed (`gatePass: false`) and report metrics as null/unmeasured, never a fake ink=0 pass.
 *  - Missing box channel / missing box ids report `boxDeltaPxMax: null` and `boxMeasured: false`, never 0.
 *  - Image dimension mismatch fails closed with `reason: 'dimension-mismatch'` without resampling.
 *  - windowValid is always false (development reference measurement window, not an M1 formal gate).
 */

import { computeDiffStats, diffBoundingBox, perRegionStats } from '../air-gate/png-diff.mjs';
import {
  GOLDEN_THRESHOLDS,
  GOLDEN_PIXEL_OPTIONS,
  computePaintBlob,
  computeInkMass,
  computeInkShift,
  inkMassOf,
  compareBoxTree,
  evaluateGolden,
} from '../golden-compare/compare-metrics.mjs';
import { pixelmatch } from './pixelmatch-local.mjs';

export { GOLDEN_THRESHOLDS, GOLDEN_PIXEL_OPTIONS, evaluateGolden };
export { computeDiffStats, diffBoundingBox, perRegionStats };
export { pixelmatch };

export const GATE_THRESHOLDS = Object.freeze({
  inkMax: GOLDEN_THRESHOLDS.inkMax,
  inkMassMax: GOLDEN_THRESHOLDS.inkMassMax,
  paintMax: GOLDEN_THRESHOLDS.paintMax,
  blobMax: GOLDEN_THRESHOLDS.blobMax,
  boxTolerancePx: GOLDEN_THRESHOLDS.boxTolerancePx,
});

export const METRIC_FORMULAS = Object.freeze({
  ink: 'compare-metrics.computeInkShift({ nodes: [{ textRects }] }, candidate, { referencePng: reference, text: true }).ink (ink shiftWorst: max(|dx|,|dy|) of 1D ink profile shift per non-empty textRect, search [-4,4] px + parabolic refine; <= 0.5 px)',
  inkMass: 'max over ALL textRects of |inkMassOf(candidate, band) / inkMassOf(reference, band) - 1| using compare-metrics.inkMassOf on the official render-golden band rect [x, y, w+2, h] (line x-1, baseline=rect.y+size*1.1 with size=rect.h/1.5, so band top = rect.y, height = size*1.5); unskipped variant of compareInkMass so 10-11px small-text bands with want <= 2000 are never skipped into fake 0',
  officialInkMassWorst: 'compare-metrics.computeInkMass(bandNodes, candidate, reference, { text: true }).inkMassWorst (official low-mass-skipped reference value, reported alongside; official skipped bands would otherwise hide small-text loss)',
  paint: 'compare-metrics.computePaintBlob(candidate, reference, { pixelmatch: local pixelmatch@5.3.0 ESM port, textRects }).paint: official textRects (pad=1px) whitened on both images, then expected strong-gradient edges (maxRGBDelta > 8) whitened on both, then pixelmatch(threshold=0.12, includeAA=false) changed / totalPixels; <= 0.005',
  blob: 'computePaintBlob(...).largest: largest 4-connected component of non-edge pixels with maxRGBDelta > 32 after textRects whitening; <= 16',
  maxBoxDeltaPx: 'compareBoxTree(origMapped, auditMapped, 0.5).maxDeltaExact over matching data-box-id boxes ({ path: id, layout: [x, y, w, h] }); null when box channel unmeasured',
  pngDiffDiagnostics: 'tools/air-gate/png-diff.mjs computeDiffStats(candidate, reference, { tolerance: 0 }) -> diffPixels, diffRatio, maxChannelDiff, global inkMass (sumMaxDiff/(255*totalPixels), diagnostic only, distinct from GOLDEN inkMass)',
  textMaskCaveat: 'Per official render-golden, paint and blob whiten textRects (pad 1px) on both images to avoid glyph AA noise: glyph-interior changes are caught by ink and inkMass, while extra occluding blocks placed over textRects can be masked in paint/blob (caught by ink/inkMass if ink inside rects changes, or by blob when outside rects).',
});

function isPngLike(img) {
  return Boolean(
    img && typeof img === 'object'
    && Number.isInteger(img.width) && img.width > 0
    && Number.isInteger(img.height) && img.height > 0
    && (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray)
    && img.data.length === img.width * img.height * 4,
  );
}

function assertPng(img, label) {
  if (!isPngLike(img)) {
    throw new TypeError(`${label} must be { width, height, data: Uint8Array|Uint8ClampedArray(width*height*4) }`);
  }
}

export function normalizeTextRect(rect) {
  let x;
  let y;
  let w;
  let h;
  if (Array.isArray(rect)) {
    [x, y, w, h] = rect;
  } else if (rect && typeof rect === 'object') {
    x = rect.x;
    y = rect.y;
    w = rect.w !== undefined ? rect.w : rect.width;
    h = rect.h !== undefined ? rect.h : rect.height;
  } else {
    return null;
  }
  x = Number(x);
  y = Number(y);
  w = Number(w);
  h = Number(h);
  if (![x, y, w, h].every((v) => Number.isFinite(v)) || w <= 0 || h <= 0) return null;
  return [x, y, w, h];
}

export function normalizeTextRects(rects) {
  if (!Array.isArray(rects)) return [];
  const out = [];
  for (const r of rects) {
    const n = normalizeTextRect(r);
    if (n) out.push(n);
  }
  return out;
}

export function bandRectFor(textRect) {
  const [x, y, w, h] = textRect;
  const size = Math.max(1, h / 1.5);
  const lineX = x + 1;
  const lineWidth = Math.max(1, w - 2);
  const baseline = y + size * 1.1;
  return {
    bandRect: [lineX - 1, baseline - size * 1.1, lineWidth + 2, size * 1.5],
    node: {
      path: `text-band-${x.toFixed(1)}-${y.toFixed(1)}`,
      textRects: [[x, y, w, h]],
      style: { fontSize: `${size}px`, opacity: 1 },
      lines: [{ text: `band`, x: lineX, baseline, width: lineWidth }],
    },
  };
}

function resolveGateThresholds(overrides, options = {}) {
  const base = { ...GATE_THRESHOLDS };
  if (!overrides) return base;
  const allowLoose = options.allowLooseThresholds === true;
  for (const key of Object.keys(base)) {
    if (overrides[key] === undefined) continue;
    const v = overrides[key];
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new RangeError(`threshold ${key} must be a non-negative number (or Infinity only with allowLooseThresholds), got ${String(v)}`);
    }
    if (!Number.isFinite(v)) {
      if (!allowLoose) throw new RangeError(`threshold ${key} must be finite (refusing loose gate)`);
      base[key] = v;
      continue;
    }
    if (!allowLoose && v > base[key]) {
      throw new RangeError(`threshold ${key}=${v} exceeds hard gate maximum ${base[key]} (refusing loose thresholds)`);
    }
    base[key] = v;
  }
  return base;
}

/**
 * Compute GOLDEN pixel metrics + png-diff diagnostics on same-size images with non-empty textRects.
 * Throws RangeError on dimension mismatch; returns measured:false with null metrics when textRects is empty.
 */
export function measurePixelMetrics(referencePng, candidatePng, textRects, options = {}) {
  assertPng(referencePng, 'referencePng');
  assertPng(candidatePng, 'candidatePng');
  if (referencePng.width !== candidatePng.width || referencePng.height !== candidatePng.height) {
    throw new RangeError(`image size mismatch: ${referencePng.width}x${referencePng.height} vs ${candidatePng.width}x${candidatePng.height}`);
  }
  const rects = normalizeTextRects(textRects);
  if (rects.length === 0) {
    return {
      measured: false,
      textRectCount: 0,
      ink: null,
      inkMass: null,
      officialInkMassWorst: null,
      paint: null,
      blob: null,
      diffPixels: null,
      diffRatio: null,
      maxChannelDiff: null,
      globalInkMass: null,
      reasons: ['empty-textRects (refusing ink/pixel gate pass)'],
    };
  }

  const inkRes = computeInkShift(
    { nodes: [{ path: 'stress-textRects', textRects: rects }] },
    candidatePng,
    { referencePng, text: true },
  );
  const ink = inkRes.ink;

  const bandNodes = [];
  const bandRects = [];
  for (const r of rects) {
    const b = bandRectFor(r);
    bandNodes.push(b.node);
    bandRects.push(b.bandRect);
  }
  const officialIm = computeInkMass({ golden: bandNodes, actualPng: candidatePng, referencePng, text: true });
  let localInkMassWorst = 0;
  let worstIdx = -1;
  for (let i = 0; i < bandRects.length; i++) {
    const want = inkMassOf(referencePng, bandRects[i]);
    const have = inkMassOf(candidatePng, bandRects[i]);
    const delta = want > 0 ? Math.abs(have / want - 1) : (have > 0 ? 1 : 0);
    if (delta > localInkMassWorst) {
      localInkMassWorst = delta;
      worstIdx = i;
    }
  }
  const inkMass = Math.max(localInkMassWorst, officialIm.inkMassWorst);

  // Never pass loose threshold overrides into compare-metrics (which rejects loose values by design).
  // We pass our hard pixel options only when tighter; default GOLDEN thresholds apply inside computePaintBlob.
  const paintOpts = { pixelmatch, textRects: rects };
  if (options.tighterPaintThresholds) {
    for (const k of ['paintMax', 'blobMax', 'blobDelta', 'edgeGradientDelta', 'pixelmatchThreshold']) {
      if (options.tighterPaintThresholds[k] !== undefined) paintOpts[k] = options.tighterPaintThresholds[k];
    }
  }
  const pb = computePaintBlob(candidatePng, referencePng, paintOpts);
  const ds = computeDiffStats(candidatePng, referencePng, { tolerance: 0 });

  return {
    measured: true,
    textRectCount: rects.length,
    ink,
    inkWorstAt: inkRes.shiftWorstAt || '',
    inkMass,
    inkMassWorstIndex: worstIdx,
    officialInkMassWorst: officialIm.inkMassWorst,
    officialInkMassEvaluatedBands: officialIm.evaluatedBands,
    officialInkMassSkippedLowMassBands: officialIm.skippedLowMassBands,
    paint: pb.paint,
    blob: pb.largest,
    paintRawPass: pb.paintPass && pb.blobPass,
    inkRawPass: inkRes.pass,
    diffPixels: ds.diffPixels,
    diffRatio: ds.diffRatio,
    maxChannelDiff: ds.maxChannelDiff,
    globalInkMass: ds.inkMass,
  };
}

/**
 * Compare box trees via compareBoxTree (tolerance 0.5px). Missing/unmatched channel -> boxMeasured:false,
 * boxDeltaPxMax:null (never 0), pass:false, boxGatePass:null (unmeasured).
 */
export function compareStressBoxes(origBoxes, auditBoxes, options = {}) {
  const boxChannelOk = options.boxChannelOk !== false;
  const tol = options.boxTolerancePx !== undefined ? options.boxTolerancePx : GATE_THRESHOLDS.boxTolerancePx;
  if (typeof tol !== 'number' || !Number.isFinite(tol) || tol < 0 || tol > GOLDEN_THRESHOLDS.boxTolerancePx) {
    throw new RangeError(`boxTolerancePx must be in [0, ${GOLDEN_THRESHOLDS.boxTolerancePx}], got ${String(tol)}`);
  }
  const origOk = Array.isArray(origBoxes) && origBoxes.length > 0;
  const auditOk = Array.isArray(auditBoxes) && auditBoxes.length > 0;
  if (!boxChannelOk || !origOk || !auditOk) {
    const why = [];
    if (!boxChannelOk) why.push('boxChannelOk=false');
    if (!origOk) why.push('origBoxes empty/missing');
    if (!auditOk) why.push('auditBoxes empty/missing');
    return {
      boxMeasured: false,
      boxGatePass: null,
      boxDeltaPxMax: null,
      boxesOverTolerance: null,
      comparedBoxes: 0,
      pass: false,
      unmeasured: ['boxChannel'],
      reason: `box channel unmeasured: ${why.join('; ')}`,
    };
  }

  const toNodes = (arr) => arr.map((b) => ({
    path: String(b.id !== undefined ? b.id : b.path),
    layout: [
      Number(b.x !== undefined ? b.x : b.layout?.[0]),
      Number(b.y !== undefined ? b.y : b.layout?.[1]),
      Number(b.w !== undefined ? b.w : b.layout?.[2]),
      Number(b.h !== undefined ? b.h : b.layout?.[3]),
    ],
    lines: [],
  }));
  const origNodes = toNodes(origBoxes);
  const auditNodes = toNodes(auditBoxes);
  const origIds = new Set(origNodes.map((n) => n.path));
  const auditIds = new Set(auditNodes.map((n) => n.path));
  const idsMatch = origIds.size === origNodes.length
    && auditIds.size === auditNodes.length
    && origIds.size === auditIds.size
    && [...origIds].every((id) => auditIds.has(id));

  if (!idsMatch) {
    const onlyOrig = [...origIds].filter((id) => !auditIds.has(id));
    const onlyAudit = [...auditIds].filter((id) => !origIds.has(id));
    return {
      boxMeasured: false,
      boxGatePass: null,
      boxDeltaPxMax: null,
      boxesOverTolerance: null,
      comparedBoxes: 0,
      pass: false,
      unmeasured: ['boxChannel-id-set-mismatch'],
      missingBoxIds: onlyOrig.slice(0, 50),
      extraBoxIds: onlyAudit.slice(0, 50),
      reason: `box id sets differ (onlyOrig=${onlyOrig.length}, onlyAudit=${onlyAudit.length}, dupIds=${origIds.size !== origNodes.length || auditIds.size !== auditNodes.length})`,
    };
  }

  const res = compareBoxTree(origNodes, auditNodes, tol);
  const maxBoxDeltaPx = Number.isFinite(res.maxDeltaExact) ? res.maxDeltaExact : res.maxDeltaExact;
  const boxGatePass = res.pass === true && maxBoxDeltaPx <= tol;
  return {
    boxMeasured: true,
    boxGatePass,
    boxDeltaPxMax: maxBoxDeltaPx,
    boxesOverTolerance: res.mismatches,
    comparedBoxes: res.compared,
    withinTolerancePositive: res.withinTolerancePositive,
    legacy3pxWouldPassCount: res.legacy3pxWouldPassCount,
    pass: boxGatePass,
    mismatchDetails: res.mismatchDetails.slice(0, 40),
    unmeasured: [],
    reason: boxGatePass ? null : `box tree mismatch: ${res.mismatches} boxes > ${tol}px, maxDelta=${String(maxBoxDeltaPx)}px`,
  };
}

/**
 * Pure pixel/box gate evaluator. Used by the runner AND verifyDetectorSensitivity so detector
 * sensitivity tests exercise the exact production gate verdict function.
 *
 * Input: { referencePng, candidatePng, textRects, pageErrors, origBoxes, auditBoxes, boxChannelOk }
 * Options: { thresholds, requireBoxChannel = false, allowLooseThresholds = false }
 */
export function evaluateStressGate(input, options = {}) {
  const opts = options || {};
  const thresholds = resolveGateThresholds(opts.thresholds, opts);
  const reasons = [];
  const failures = [];
  const unmeasured = [];

  const ref = input ? (input.referencePng || input.expectedPng || input.origImage || null) : null;
  const cand = input ? (input.candidatePng || input.actualPng || input.auditImage || null) : null;
  const textRects = input ? (input.textRects !== undefined ? input.textRects : input.rects) : null;

  const dimensionOk = isPngLike(ref) && isPngLike(cand)
    && ref.width === cand.width && ref.height === cand.height;

  let pageErrorsOk = false;
  let pageErrorCount = null;
  if (input && Array.isArray(input.pageErrors)) {
    pageErrorCount = input.pageErrors.length;
    pageErrorsOk = pageErrorCount === 0;
    if (!pageErrorsOk) {
      reasons.push(`pageErrors=${pageErrorCount} > 0`);
      failures.push({ metric: 'pageErrors', value: pageErrorCount, limit: 0 });
    }
  } else if (input && typeof input.pageErrors === 'number' && Number.isFinite(input.pageErrors) && input.pageErrors >= 0) {
    pageErrorCount = input.pageErrors;
    pageErrorsOk = pageErrorCount === 0;
    if (!pageErrorsOk) {
      reasons.push(`pageErrors=${pageErrorCount} > 0`);
      failures.push({ metric: 'pageErrors', value: pageErrorCount, limit: 0 });
    }
  } else {
    reasons.push('pageErrors unmeasured/missing (fail-closed)');
    failures.push({ metric: 'pageErrors', value: null, limit: 0 });
  }

  const boxRes = compareStressBoxes(
    input ? input.origBoxes : null,
    input ? input.auditBoxes : null,
    { boxChannelOk: input ? input.boxChannelOk !== false : false },
  );
  const requireBoxChannel = opts.requireBoxChannel === true;
  if (!boxRes.boxMeasured) {
    for (const u of boxRes.unmeasured) if (!unmeasured.includes(u)) unmeasured.push(u);
  }
  if (requireBoxChannel && !boxRes.boxMeasured) {
    reasons.push(`box channel required but unmeasured: ${boxRes.reason}`);
    failures.push({ metric: 'boxChannel', value: null, limit: 0.5 });
  }

  const rects = normalizeTextRects(textRects);
  const textRectsNonEmpty = rects.length > 0;

  if (!dimensionOk) {
    reasons.unshift('dimension-mismatch');
    failures.push({
      metric: 'dimensions',
      value: ref && cand ? `${ref.width}x${ref.height} vs ${cand.width}x${cand.height}` : 'missing/invalid image',
      limit: 'equal dimensions',
    });
    unmeasured.push('pixel-metrics');
    return {
      gatePass: false,
      pixelGatePass: false,
      boxGatePass: boxRes.boxGatePass,
      boxMeasured: boxRes.boxMeasured,
      boxDeltaPxMax: boxRes.boxDeltaPxMax,
      boxesOverTolerance: boxRes.boxesOverTolerance,
      boxCompared: boxRes.comparedBoxes,
      boxReason: boxRes.reason,
      ink: null,
      inkMass: null,
      officialInkMassWorst: null,
      paint: null,
      blob: null,
      textRectCount: rects.length,
      textRectsNonEmpty,
      pageErrors: pageErrorCount,
      dimensionMismatch: true,
      reason: 'dimension-mismatch',
      reasons,
      failures,
      unmeasured,
      thresholds,
    };
  }

  let m = null;
  if (!textRectsNonEmpty) {
    reasons.push('empty-textRects (textRects.length === 0; refusing ink/pixel gate pass)');
    failures.push({ metric: 'textRects', value: 0, limit: '> 0' });
    unmeasured.push('ink', 'inkMass', 'paint', 'blob');
  } else {
    m = measurePixelMetrics(ref, cand, rects, opts);
    for (const [key, limit] of [
      ['ink', thresholds.inkMax],
      ['inkMass', thresholds.inkMassMax],
      ['paint', thresholds.paintMax],
      ['blob', thresholds.blobMax],
    ]) {
      const v = m[key];
      if (typeof v !== 'number' || Number.isNaN(v)) {
        reasons.push(`${key} unmeasured (null/non-numeric)`);
        failures.push({ metric: key, value: null, limit });
        unmeasured.push(key);
      } else if (!(v <= limit)) {
        reasons.push(`${key} ${Number(v.toFixed(6))} > ${limit}`);
        failures.push({ metric: key, value: v, limit });
      }
    }
  }

  if (boxRes.boxMeasured && boxRes.boxGatePass === false) {
    reasons.push(boxRes.reason || 'boxGatePass=false');
    failures.push({ metric: 'boxDeltaPxMax', value: boxRes.boxDeltaPxMax, limit: thresholds.boxTolerancePx });
  }

  const pixelGatePass = pageErrorsOk && dimensionOk && textRectsNonEmpty && failures.every((f) => !['ink', 'inkMass', 'paint', 'blob', 'textRects', 'dimensions'].includes(f.metric));
  const boxContributesPass = !boxRes.boxMeasured || boxRes.boxGatePass === true;
  const gatePass = pixelGatePass && boxContributesPass && (requireBoxChannel ? boxRes.boxMeasured : true);

  return {
    gatePass,
    pixelGatePass,
    boxGatePass: boxRes.boxGatePass,
    boxMeasured: boxRes.boxMeasured,
    boxDeltaPxMax: boxRes.boxDeltaPxMax,
    boxesOverTolerance: boxRes.boxesOverTolerance,
    boxCompared: boxRes.comparedBoxes,
    boxReason: boxRes.reason,
    mismatchDetails: Array.isArray(boxRes.mismatchDetails) ? boxRes.mismatchDetails : null,
    ink: m ? m.ink : null,
    inkMass: m ? m.inkMass : null,
    officialInkMassWorst: m ? m.officialInkMassWorst : null,
    paint: m ? m.paint : null,
    blob: m ? m.blob : null,
    diffPixels: m ? m.diffPixels : null,
    diffRatio: m ? m.diffRatio : null,
    maxChannelDiff: m ? m.maxChannelDiff : null,
    globalInkMass: m ? m.globalInkMass : null,
    textRectCount: rects.length,
    textRectsNonEmpty,
    pageErrors: pageErrorCount,
    dimensionMismatch: false,
    reason: reasons.length ? reasons[0] : null,
    reasons,
    failures,
    unmeasured,
    thresholds,
  };
}

function verdictPassed(m) {
  if (!m || typeof m !== 'object') return false;
  if (typeof m.gatePass === 'boolean') return m.gatePass === true;
  if (typeof m.pass === 'boolean') return m.pass === true;
  return false;
}

function cloneImage(img) {
  const data = new Uint8Array(img.width * img.height * 4);
  data.set(img.data.subarray ? img.data.subarray(0, data.length) : Array.from(img.data).slice(0, data.length));
  return { width: img.width, height: img.height, data };
}

function estimateLocalBackground(png, rect) {
  // Reuse compare-metrics' ring-based modal background estimator via a tiny inline import-free adapter:
  // inkMassOf's background is the modal ring RGB; compute the same ring mode directly for exact fill color.
  const [rx, ry, rw, rh] = rect.map((v) => Math.round(v));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  const ring = Math.max(2, Math.min(8, Math.round(Math.min(rw, rh) / 4)));
  const ox0 = Math.max(0, x0 - ring);
  const oy0 = Math.max(0, y0 - ring);
  const ox1 = Math.min(png.width, x1 + ring);
  const oy1 = Math.min(png.height, y1 + ring);
  const tally = new Map();
  const W = png.width;
  for (let y = oy0; y < oy1; y++) {
    for (let x = ox0; x < ox1; x++) {
      const insideBox = x >= x0 && x < x1 && y >= y0 && y < y1;
      const ringAvailable = ox0 < x0 || oy0 < y0 || ox1 > x1 || oy1 > y1;
      if (insideBox && ringAvailable) continue;
      const at = (y * W + x) * 4;
      const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
      tally.set(key, (tally.get(key) || 0) + 1);
    }
  }
  let bestKey = 0;
  let bestCount = -1;
  for (const [k, c] of tally) {
    if (c > bestCount || (c === bestCount && k < bestKey)) {
      bestCount = c;
      bestKey = k;
    }
  }
  return [(bestKey >> 16) & 255, (bestKey >> 8) & 255, bestKey & 255, 255];
}

function fillRectSolid(png, x0, y0, w, h, rgba) {
  const xEnd = Math.min(png.width, Math.round(x0 + w));
  const yEnd = Math.min(png.height, Math.round(y0 + h));
  for (let y = Math.max(0, Math.round(y0)); y < yEnd; y++) {
    for (let x = Math.max(0, Math.round(x0)); x < xEnd; x++) {
      const at = (y * png.width + x) * 4;
      png.data[at] = rgba[0];
      png.data[at + 1] = rgba[1];
      png.data[at + 2] = rgba[2];
      png.data[at + 3] = rgba[3] !== undefined ? rgba[3] : 255;
    }
  }
}

function overlapArea(a, x0, y0, w, h) {
  const ax0 = a[0];
  const ay0 = a[1];
  const ax1 = ax0 + a[2];
  const ay1 = ay0 + a[3];
  const iw = Math.min(ax1, x0 + w) - Math.max(ax0, x0);
  const ih = Math.min(ay1, y0 + h) - Math.max(ay0, y0);
  return iw > 0 && ih > 0 ? iw * ih : 0;
}

/**
 * Detector sensitivity mutation self-test (pure, no I/O, no browser).
 *
 * measureFn(candidateImage, referenceImage, rects) must return a gate verdict object with
 * `gatePass` boolean (and optionally ink/inkMass/paint/blob/reasons). Production passes
 * `(candidate, reference, rects) => evaluateStressGate({ referencePng: reference, candidatePng: candidate, textRects: rects, pageErrors: 0, boxChannelOk: false })`
 * so sensitivity runs the exact same pixel gate as formal dual-arm captures.
 */
export function verifyDetectorSensitivity(baseImage, width, height, rects, measureFn) {
  if (typeof measureFn !== 'function') {
    throw new TypeError('verifyDetectorSensitivity requires measureFn(candidateImage, referenceImage, rects)');
  }
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`width/height must be positive integers, got ${width}x${height}`);
  }
  const srcData = baseImage && baseImage.data ? baseImage.data : baseImage;
  if (!srcData || typeof srcData.length !== 'number' || srcData.length !== width * height * 4) {
    throw new TypeError(`baseImage data length must be width*height*4 (${width * height * 4})`);
  }
  const base = { width, height, data: new Uint8Array(width * height * 4) };
  base.data.set(srcData.subarray ? srcData.subarray(0, base.data.length) : Array.from(srcData).slice(0, base.data.length));

  const normRects = normalizeTextRects(rects).map((r) => ({
    x: Math.max(0, Math.min(width - 1, Math.round(r[0]))),
    y: Math.max(0, Math.min(height - 1, Math.round(r[1]))),
    w: Math.max(1, Math.min(width, Math.round(r[2]))),
    h: Math.max(1, Math.min(height, Math.round(r[3]))),
  })).filter((r) => r.x + r.w <= width + 1 && r.y + r.h <= height + 1).map((r) => ({
    ...r,
    w: Math.max(1, Math.min(r.w, width - r.x)),
    h: Math.max(1, Math.min(r.h, height - r.y)),
  }));

  if (normRects.length === 0) {
    return {
      allDetected: false,
      baselineSelfPass: false,
      pass: false,
      detectedCount: 0,
      totalCases: 5,
      cases: [],
      error: 'empty-textRects: detector sensitivity refuses to run with empty rects (fail-closed)',
    };
  }

  const rectsArr = normRects.map((r) => [r.x, r.y, r.w, r.h]);

  // Baseline self-comparison (must PASS; proves the gate is not a constant-fail gate).
  const selfMeasure = measureFn(cloneImage(base), base, rectsArr);
  const baselineSelfPass = verdictPassed(selfMeasure);

  // Candidate rects for shift: bottom-most textRect that fits a 6px downward shift within canvas.
  const shiftCandidates = normRects.filter((r) => r.y + r.h + 6 <= height);
  const shiftPool = shiftCandidates.length ? shiftCandidates : normRects;
  const shiftRect = [...shiftPool].sort((a, b) => (b.y + b.h) - (a.y + a.h) || (b.w * b.h) - (a.w * a.h) || b.x - a.x)[0];

  // Candidate rects for erase: most ink-heavy rect (distinct from shiftRect when possible).
  const inkWeight = (r) => {
    const key = r.x + r.y * width;
    let sum = 0;
    const x1 = Math.min(width, r.x + r.w);
    const y1 = Math.min(height, r.y + r.h);
    for (let y = r.y; y < y1; y++) {
      for (let x = r.x; x < x1; x++) {
        const at = (y * width + x) * 4;
        // darkness/brightness deviation proxy from local bg (22,28,42) is avoided: sum of max channel contrast
        sum += Math.abs(base.data[at] - base.data[key]) + Math.abs(base.data[at + 1] - base.data[key + 1]) + Math.abs(base.data[at + 2] - base.data[key + 2]);
      }
    }
    return sum;
  };
  const byInkDesc = [...normRects].sort((a, b) => inkWeight(b) - inkWeight(a));
  const eraseRect = (byInkDesc.find((r) => r !== shiftRect) || byInkDesc[0]);

  // Extra occluding block placement (~120x24): prefer horizontal/vertical gaps between textRects,
  // scored to minimize overlap with textRects (computePaintBlob masks textRects in paint/blob).
  const bwBlock = Math.min(120, width);
  const bhBlock = Math.min(24, height);
  const anchorCandidates = [];
  const sortedByY = [...normRects].sort((a, b) => a.y - b.y || a.x - b.x);
  for (let i = 0; i < sortedByY.length; i++) {
    for (let j = i + 1; j < sortedByY.length; j++) {
      const a = sortedByY[i];
      const b = sortedByY[j];
      if (Math.abs(a.y - b.y) < Math.max(12, a.h)) {
        const gx = a.x <= b.x ? a.x + a.w : b.x + b.w;
        const gy = Math.max(a.y, b.y);
        anchorCandidates.push([gx + 3, gy]);
        anchorCandidates.push([gx - bwBlock - 3, gy]);
      }
      // Vertical gap center between stacked rows
      if (Math.abs(a.x - b.x) < Math.max(40, a.w / 2) && b.y > a.y + a.h) {
        const midY = Math.round((a.y + a.h + b.y - bhBlock) / 2);
        const midX = Math.round((Math.min(a.x, b.x) + Math.max(a.x + a.w, b.x + b.w) - bwBlock) / 2);
        anchorCandidates.push([midX, midY]);
      }
    }
  }
  // Also add deterministic grid fallback anchors
  for (let gy = 0; gy <= Math.max(0, height - bhBlock); gy += Math.max(10, Math.floor(bhBlock / 2))) {
    for (let gx = 0; gx <= Math.max(0, width - bwBlock); gx += Math.max(20, Math.floor(bwBlock / 2))) {
      anchorCandidates.push([gx, gy]);
    }
  }
  let blockPos = [0, 0];
  let bestScore = Infinity;
  for (let k = 0; k < anchorCandidates.length; k++) {
    const bx = Math.max(0, Math.min(width - bwBlock, Math.round(anchorCandidates[k][0])));
    const by = Math.max(0, Math.min(height - bhBlock, Math.round(anchorCandidates[k][1])));
    let overlap = 0;
    for (const r of rectsArr) overlap += overlapArea(r, bx - 1, by - 1, bwBlock + 2, bhBlock + 2);
    if (overlap < bestScore) {
      bestScore = overlap;
      blockPos = [bx, by];
      if (overlap === 0) break;
    }
  }

  // Button/capsule color region for R+90: pick an 80x36 window maximizing non-saturated-R pixels
  // near text rects (capsule/button background) so clamp(255) does not nullify the +90 shift.
  const cbw = Math.min(80, width);
  const cbh = Math.min(36, height);
  const colorAnchors = [];
  for (const r of normRects) {
    colorAnchors.push([r.x - 8, r.y - 6], [r.x, r.y - 12], [r.x + r.w - cbw + 8, r.y - 6]);
  }
  for (let gy = 0; gy <= height - cbh; gy += Math.max(16, Math.floor(cbh))) {
    for (let gx = 0; gx <= width - cbw; gx += Math.max(24, Math.floor(cbw))) {
      colorAnchors.push([gx, gy]);
    }
  }
  if (!colorAnchors.length) colorAnchors.push([0, 0]);
  let colorPos = [0, 0];
  let bestMutable = -1;
  for (const a of colorAnchors) {
    const cx0 = Math.max(0, Math.min(width - cbw, Math.round(a[0])));
    const cy0 = Math.max(0, Math.min(height - cbh, Math.round(a[1])));
    let mutable = 0;
    for (let y = cy0; y < cy0 + cbh; y++) {
      for (let x = cx0; x < cx0 + cbw; x++) {
        if (base.data[(y * width + x) * 4] <= 165) mutable++;
      }
    }
    if (mutable > bestMutable) {
      bestMutable = mutable;
      colorPos = [cx0, cy0];
    }
  }

  // Mirror region (160x60): scan candidate windows anchored at each textRect's left/top edge and
  // at a global grid, then pick the window containing the most bright text/icon pixels so the
  // horizontal flip actually rearranges glyph strokes (mirroring empty background is a no-op).
  const mww = Math.min(160, width);
  const mhh = Math.min(60, height);
  let mirrorPos = [Math.max(0, Math.floor((width - mww) / 2)), Math.max(0, Math.floor((height - mhh) / 2))];
  let bestMirrorInk = -1;
  const mirrorAnchors = [];
  for (const r of normRects) {
    mirrorAnchors.push([r.x, r.y - Math.floor((mhh - r.h) / 2)]);
    mirrorAnchors.push([r.x, r.y]);
    mirrorAnchors.push([r.x + r.w - mww, r.y]);
    for (let dy = 0; dy < r.h; dy += Math.max(4, Math.floor(r.h / 2))) mirrorAnchors.push([r.x, r.y + dy - 2]);
  }
  for (let gy = 0; gy <= Math.max(0, height - mhh); gy += Math.max(20, Math.floor(mhh / 3))) {
    for (let gx = 0; gx <= Math.max(0, width - mww); gx += Math.max(24, Math.floor(mww / 4))) {
      mirrorAnchors.push([gx, gy]);
    }
  }
  for (const a of mirrorAnchors) {
    const mx = Math.max(0, Math.min(width - mww, Math.round(a[0])));
    const my = Math.max(0, Math.min(height - mhh, Math.round(a[1])));
    let sum = 0;
    for (let y = my; y < my + mhh; y++) {
      for (let x = mx; x < mx + mww; x++) {
        const at = (y * width + x) * 4;
        const lum = base.data[at] + base.data[at + 1] + base.data[at + 2];
        // Weight pixels above the dark background (background ~92) so bright glyph strokes dominate.
        if (lum > 200) sum += lum;
      }
    }
    if (sum > bestMirrorInk) {
      bestMirrorInk = sum;
      mirrorPos = [mx, my];
    }
  }

  const buildShift = () => {
    const img = cloneImage(base);
    const { x, y, w, h } = shiftRect;
    const bg = estimateLocalBackground(base, [x, y, w, h]);
    // Shift block down by 6px first (copy source pixels into destination rows y+6..y+h+6)
    const dy = Math.min(6, height - (y + h));
    for (let row = h - 1; row >= 0; row--) {
      for (let col = 0; col < w; col++) {
        const s = ((y + row) * width + (x + col)) * 4;
        const d = ((y + row + dy) * width + (x + col)) * 4;
        img.data[d] = base.data[s];
        img.data[d + 1] = base.data[s + 1];
        img.data[d + 2] = base.data[s + 2];
        img.data[d + 3] = base.data[s + 3];
      }
    }
    fillRectSolid(img, x, y, w, dy, bg);
    return img;
  };

  const buildErase = () => {
    const img = cloneImage(base);
    const bg = estimateLocalBackground(base, [eraseRect.x, eraseRect.y, eraseRect.w, eraseRect.h]);
    fillRectSolid(img, eraseRect.x, eraseRect.y, eraseRect.w, eraseRect.h, bg);
    return img;
  };

  const buildBlock = () => {
    const img = cloneImage(base);
    fillRectSolid(img, blockPos[0], blockPos[1], bwBlock, bhBlock, [255, 32, 24, 255]);
    return img;
  };

  const buildColor = () => {
    const img = cloneImage(base);
    const [cx0, cy0] = colorPos;
    for (let y = cy0; y < cy0 + cbh; y++) {
      for (let x = cx0; x < cx0 + cbw; x++) {
        const at = (y * width + x) * 4;
        img.data[at] = Math.min(255, img.data[at] + 90);
      }
    }
    return img;
  };

  const buildMirror = () => {
    const img = cloneImage(base);
    const [mx, my] = mirrorPos;
    for (let y = 0; y < mhh; y++) {
      for (let x = 0; x < mww; x++) {
        const s = ((my + y) * width + (mx + x)) * 4;
        const d = ((my + y) * width + (mx + (mww - 1 - x))) * 4;
        img.data[d] = base.data[s];
        img.data[d + 1] = base.data[s + 1];
        img.data[d + 2] = base.data[s + 2];
        img.data[d + 3] = base.data[s + 3];
      }
    }
    return img;
  };

  const builders = [
    { kind: 'shift-down-6px', description: '底部一个 textRect 条带整体向下平移 6px（源区填局部背景色）——模拟文字基线错位/重叠', build: buildShift },
    { kind: 'erase-text', description: '将一块高墨迹 textRect 区域整块填成背景色——模拟文字丢失未画', build: buildErase },
    { kind: 'extra-color-block', description: `在相邻文本间隙绘制实心亮红不透明矩形（${bwBlock}x${bhBlock} px）——模拟多余色块遮挡/乱排`, build: buildBlock },
    { kind: 'button-r-plus-90', description: `按钮/胶囊区域（${cbw}x${cbh} px）R 通道加 90（clamp 255）——模拟配色串色`, build: buildColor },
    { kind: 'h-mirror-160x60', description: `${mww}x${mhh} px 文字密集区域水平镜像翻转——模拟结构翻转错位`, build: buildMirror },
  ];

  const cases = builders.map((spec) => {
    const candidate = spec.build();
    let m;
    try {
      m = measureFn(candidate, base, rectsArr);
    } catch (err) {
      return {
        kind: spec.kind,
        description: spec.description,
        detected: true,
        measureThrew: true,
        metrics: { gatePass: false, error: err && err.message ? err.message : String(err) },
      };
    }
    const passed = verdictPassed(m);
    const numOrNull = (v) => (typeof v === 'number' && !Number.isNaN(v) ? v : null);
    return {
      kind: spec.kind,
      description: spec.description,
      detected: !passed,
      metrics: {
        gatePass: passed,
        ink: numOrNull(m && m.ink),
        inkMass: numOrNull(m && m.inkMass),
        officialInkMassWorst: numOrNull(m && m.officialInkMassWorst),
        paint: numOrNull(m && m.paint),
        blob: numOrNull(m && m.blob),
        reason: (m && (m.reason || null)) || null,
        reasons: m && Array.isArray(m.reasons) ? m.reasons.slice(0, 8) : undefined,
      },
    };
  });

  const detectedCount = cases.filter((c) => c.detected).length;
  const allDetected = detectedCount === cases.length && cases.length === 5;
  return {
    allDetected,
    baselineSelfPass,
    pass: allDetected && baselineSelfPass,
    detectedCount,
    totalCases: cases.length,
    baselineMetrics: {
      gatePass: baselineSelfPass,
      ink: selfMeasure && typeof selfMeasure.ink === 'number' ? selfMeasure.ink : null,
      inkMass: selfMeasure && typeof selfMeasure.inkMass === 'number' ? selfMeasure.inkMass : null,
      paint: selfMeasure && typeof selfMeasure.paint === 'number' ? selfMeasure.paint : null,
      blob: selfMeasure && typeof selfMeasure.blob === 'number' ? selfMeasure.blob : null,
    },
    cases,
  };
}
