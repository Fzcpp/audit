import {
  encodeFontMetricsBinary,
  decodeFontMetricsBinary,
  createFontMetricsAdvanceCache,
  measureTextWidthOffline,
} from './format-fbm.mjs';
import { computeFontProfileHash, nextF32After } from '../../src/text-l1/font-generation.mjs';

function applyBakeStyle(canvas, ctx, task) {
  const numeric = task.fontVariantNumeric && task.fontVariantNumeric !== 'normal' ? String(task.fontVariantNumeric) : '';
  const features = task.fontFeatureSettings && task.fontFeatureSettings !== 'normal' ? String(task.fontFeatureSettings) : '';
  canvas.style.fontVariantNumeric = numeric;
  canvas.style.fontFeatureSettings = features;
  ctx.font = task.fontString;
  ctx.fontKerning = task.fontKerning || 'auto';
  if ('fontVariantNumeric' in ctx) {
    try { ctx.fontVariantNumeric = task.fontVariantNumeric || 'normal'; } catch { /* older canvas */ }
  }
  ctx.letterSpacing = task.letterSpacingCss || '0px';
}

function measureDomLineBox(task) {
  if (typeof document === 'undefined' || !document.body) {
    return { strutAscent: 0, normalLineHeight: 0, lineAscent: 0, lineBoxHeight: 0 };
  }
  const wrapper = document.createElement('div');
  wrapper.style.cssText = `position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;text-transform:none;display:block;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;box-sizing:content-box;font:${task.fontString}`;
  wrapper.style.lineHeight = 'normal';
  wrapper.textContent = '中Hg';
  document.body.appendChild(wrapper);
  const normalRect = wrapper.getBoundingClientRect();
  const marker = document.createElement('span');
  marker.style.cssText = 'display:inline-block;width:0;height:0;min-width:0;min-height:0;max-width:none;max-height:none;line-height:0;font-size:0;vertical-align:baseline;margin:0;padding:0;border:0;background:transparent;border-radius:0;box-sizing:content-box';
  wrapper.appendChild(marker);
  const strutAscent = marker.getBoundingClientRect().top - normalRect.top;
  const normalLineHeight = normalRect.height;
  marker.remove();
  wrapper.style.lineHeight = task.lineHeight || 'normal';
  const lineRect = wrapper.getBoundingClientRect();
  wrapper.appendChild(marker);
  const lineAscent = marker.getBoundingClientRect().top - lineRect.top;
  const lineBoxHeight = lineRect.height;
  wrapper.remove();
  return { strutAscent, normalLineHeight, lineAscent, lineBoxHeight };
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.floor(p * (sortedValues.length - 1))));
  return sortedValues[index];
}

function summarizeErrors(errors) {
  const sorted = errors.slice().sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted.length ? sorted[0] : 0,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted.length ? sorted[sorted.length - 1] : 0,
    mean: sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : 0,
  };
}

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    parts.push(String.fromCharCode.apply(null, sub));
  }
  return btoa(parts.join(''));
}

function makeSeededPrng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randStringsFromCodePoints(cps, count, seed, minLength = 1, maxLength = 30) {
  const rand = makeSeededPrng(seed);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const len = minLength + Math.floor(rand() * (maxLength - minLength + 1));
    let s = '';
    for (let j = 0; j < len; j += 1) s += String.fromCodePoint(cps[Math.floor(rand() * cps.length)]);
    out.push(s);
  }
  return out;
}

function screenContextStableCodePoints(ctx, candidateCodePoints, adv, kern, options = {}) {
  const isProtected = (cp) => (cp >= 0x20 && cp <= 0x7e) || (cp >= 0x4e00 && cp <= 0x9fff);
  const kOf = (l, r) => kern.get(l * 0x110000 + r) || 0;
  const excluded = new Set();
  const thresholdPx = options.stabilityThresholdPx !== undefined ? options.stabilityThresholdPx : 0.001;

  const ctxPairs = [['中', '国'], ['A', 'V'], ['中', 'A'], ['A', '中'], ['0', '9'], ['（', '）'], ['、', '。'], ['あ', 'カ']];
  for (const cp of candidateCodePoints) {
    if (isProtected(cp)) continue;
    const ch = String.fromCodePoint(cp);
    const a = adv.get(cp);
    if (Math.abs(ctx.measureText(ch + ch).width - 2 * a) > thresholdPx) {
      excluded.add(cp);
      continue;
    }
    for (const [l, r] of ctxPairs) {
      const lcp = l.codePointAt(0);
      const rcp = r.codePointAt(0);
      if (!adv.has(lcp) || !adv.has(rcp)) continue;
      const wL = ctx.measureText(l).width;
      const wLC = ctx.measureText(l + ch).width;
      const wLCR = ctx.measureText(l + ch + r).width;
      const expectedIn = a + kOf(lcp, cp);
      const expectedExit = adv.get(rcp) + kOf(cp, rcp);
      if (Math.abs((wLC - wL) - expectedIn) > thresholdPx || Math.abs((wLCR - wLC) - expectedExit) > thresholdPx) {
        excluded.add(cp);
        break;
      }
    }
  }

  const modelWidth = (str) => {
    let sum = 0;
    let prev = -1;
    for (let i = 0; i < str.length; ) {
      const cp = str.codePointAt(i);
      sum += adv.get(cp) + (prev >= 0 ? kOf(prev, cp) : 0);
      prev = cp;
      i += cp > 0xffff ? 2 : 1;
    }
    return sum;
  };

  const maxRounds = options.maxRounds !== undefined ? options.maxRounds : 40;
  let rounds = 0;
  for (; rounds < maxRounds; rounds += 1) {
    const currentCps = candidateCodePoints.filter((cp) => !excluded.has(cp));
    const pools = [
      randStringsFromCodePoints(currentCps, 2500, 5000 + rounds * 17, 1, 30),
      randStringsFromCodePoints(currentCps, 2500, 9000 + rounds * 23, 1, 30),
      randStringsFromCodePoints(currentCps, 2500, 13000 + rounds * 29, 1, 30),
    ];
    let foundBad = false;
    for (const pool of pools) {
      for (const str of pool) {
        if (Math.abs(modelWidth(str) - ctx.measureText(str).width) <= 0.05) continue;
        foundBad = true;
        const chars = Array.from(str);
        const cps = chars.map((ch) => ch.codePointAt(0));
        let win = null;
        outer:
        for (let wlen = 1; wlen <= Math.min(10, cps.length); wlen += 1) {
          for (let start = 0; start + wlen <= cps.length; start += 1) {
            const subCps = cps.slice(start, start + wlen);
            const subStr = chars.slice(start, start + wlen).join('');
            if (Math.abs(modelWidth(subStr) - ctx.measureText(subStr).width) > 0.01) {
              win = subCps;
              break outer;
            }
          }
        }
        const targets = (win || cps).filter((cp) => !isProtected(cp));
        for (const cp of targets) excluded.add(cp);
      }
    }
    if (!foundBad) break;
  }

  const codePoints = candidateCodePoints.filter((cp) => !excluded.has(cp));
  const excludedCodePoints = candidateCodePoints.filter((cp) => excluded.has(cp));
  return { codePoints, excludedCodePoints, rounds };
}

function sumKernModel(advMap, kernMap, text, letterSpacingPx = 0) {
  let sum = 0;
  let prev = -1;
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    sum += advMap.get(cp) + (prev >= 0 ? (kernMap.get(prev * 0x110000 + cp) || 0) : 0) + letterSpacingPx;
    prev = cp;
    count += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return count === 0 ? 0 : sum;
}

export async function runFontBakeInPage(payload) {
  const candidateCodePoints = payload.codePoints || [];
  const targetStrings = payload.targetStrings || [];
  const referenceProbeStrings = payload.referenceProbeStrings || [];
  const metricsRevInitial = payload.metricsRevInitial !== undefined ? payload.metricsRevInitial : 1;
  const sampleCount = payload.sampleCount !== undefined ? payload.sampleCount : 200;
  const seed = payload.seed !== undefined ? payload.seed : 20261224;
  const thresholdPx = payload.thresholdPx !== undefined ? payload.thresholdPx : 0.5;

  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  canvas.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden';
  (document.documentElement || document.body).appendChild(canvas);
  const ctx = canvas.getContext('2d');

  const results = [];
  try {
    for (const task of payload.tasks || []) {
      const started = performance.now();
      applyBakeStyle(canvas, ctx, task);

      const sampleMetrics = ctx.measureText('中Hg');
      const domLine = measureDomLineBox(task);
      const ascent = Number.isFinite(sampleMetrics.fontBoundingBoxAscent) ? sampleMetrics.fontBoundingBoxAscent : (sampleMetrics.actualBoundingBoxAscent || 0);
      const descent = Number.isFinite(sampleMetrics.fontBoundingBoxDescent) ? sampleMetrics.fontBoundingBoxDescent : (sampleMetrics.actualBoundingBoxDescent || 0);
      const fontMetrics = {
        ascent,
        descent,
        strutAscent: domLine.strutAscent > 0 ? domLine.strutAscent : ascent,
        normalLineHeight: domLine.normalLineHeight > 0 ? domLine.normalLineHeight : (ascent + descent),
        lineAscent: domLine.lineAscent || ascent,
        lineBoxHeight: domLine.lineBoxHeight || (ascent + descent),
        xHeight: Number(ctx.measureText('x').actualBoundingBoxAscent) || 0,
        chWidth: Number(ctx.measureText('0').width) || 0,
        spaceWidth: Number(ctx.measureText(' ').width) || 0,
      };

      const candidateAdvMap = new Map();
      const candidateKernMap = new Map();
      for (const cp of candidateCodePoints) {
        candidateAdvMap.set(cp, Math.fround(ctx.measureText(String.fromCodePoint(cp)).width));
      }
      for (const l of candidateCodePoints) {
        const leftCh = String.fromCodePoint(l);
        const leftAdv = candidateAdvMap.get(l);
        for (const r of candidateCodePoints) {
          const pairWidth = ctx.measureText(leftCh + String.fromCodePoint(r)).width;
          const k = Math.fround(pairWidth - leftAdv - candidateAdvMap.get(r));
          if (k !== 0) candidateKernMap.set(l * 0x110000 + r, k);
        }
      }

      applyBakeStyle(canvas, ctx, task);
      const screen = screenContextStableCodePoints(ctx, candidateCodePoints, candidateAdvMap, candidateKernMap, payload.screeningOptions);
      const selectedCodePoints = screen.codePoints;
      const selectedSet = new Set(selectedCodePoints);

      const selectedAdvMap = new Map();
      for (const cp of selectedCodePoints) selectedAdvMap.set(cp, candidateAdvMap.get(cp));
      const selectedKernMap = new Map();
      const kernPairs = [];
      for (let i = 0; i < selectedCodePoints.length; i += 1) {
        const l = selectedCodePoints[i];
        for (let j = 0; j < selectedCodePoints.length; j += 1) {
          const r = selectedCodePoints[j];
          const v = candidateKernMap.get(l * 0x110000 + r);
          if (v !== undefined) {
            selectedKernMap.set(l * 0x110000 + r, v);
            kernPairs.push([l, r, v]);
          }
        }
      }

      const referenceProbes = [];
      for (const probeString of referenceProbeStrings) {
        referenceProbes.push({ probeString, advance: Math.fround(ctx.measureText(probeString).width) });
      }

      const finalRandomStrings = randStringsFromCodePoints(selectedCodePoints, sampleCount, seed, 1, 30);
      const stressStrings = randStringsFromCodePoints(selectedCodePoints, 5000, (seed ^ 0x5bd1e995) >>> 0, 1, 30);

      const pkgInput = {
        style: task.style,
        fontFamily: task.fontFamily,
        fontString: task.fontString,
        fontSizePx: task.fontSizePx,
        unitsPerEm: 0,
        metricsRev: metricsRevInitial,
        epoch: task.epoch !== undefined ? task.epoch : 1,
        revision: 1,
        referenceProbes,
        letterSpacingCss: task.letterSpacingCss || '0px',
        fontKerning: task.fontKerning || 'auto',
        fontVariantNumeric: task.fontVariantNumeric || 'normal',
        fontFeatureSettings: task.fontFeatureSettings || 'normal',
        fontWeight: task.fontWeight || '400',
        fontStyle: task.fontStyle || 'normal',
        environmentTag: task.environmentTag || '',
        measureRule: 'glyph0+kern-v1',
        fontMetrics,
        codePoints: selectedCodePoints,
        advances: selectedCodePoints.map((cp) => selectedAdvMap.get(cp)),
        kernPairs,
        metadata: {
          platform: 'linux',
          os: payload.environment && payload.environment.os ? payload.environment.os : 'linux',
          browser: payload.environment && payload.environment.browser ? payload.environment.browser : '',
          environmentTag: task.environmentTag || '',
          candidateCodePointCount: candidateCodePoints.length,
          charsetCodePointCount: selectedCodePoints.length,
          excludedCodePointCount: screen.excludedCodePoints.length,
          excludedCodePoints: screen.excludedCodePoints,
          screeningRounds: screen.rounds,
          screeningRule: 'context-additivity-screen-v1: exclude non-ASCII/non-Han code points whose advance differs between isolated and contextual neighbors or cause prefix-step non-additivity',
          kernPairsScanned: selectedCodePoints.length * selectedCodePoints.length,
          unitsPerEmNote: 'system fonts expose no sfnt head.unitsPerEm via Web canvas; advances are baked in absolute px',
          glyphAdvanceLetterSpacingPx: 0,
        },
      };

      const binary = encodeFontMetricsBinary(pkgInput, { quantizeKern: Boolean(payload.quantizeKern) });
      const decoded1 = decodeFontMetricsBinary(binary);
      const decoded2 = decodeFontMetricsBinary(binary);

      applyBakeStyle(canvas, ctx, task);
      const cache = createFontMetricsAdvanceCache(decoded1);
      const maxLen = 64;
      const stepOut = new Float64Array(maxLen);

      const randomErrors = [];
      const advanceCacheErrors = [];
      const naiveSumErrors = [];
      for (const s of finalRandomStrings) {
        const offlineWidth = measureTextWidthOffline(decoded1, s, { letterSpacingPx: 0 });
        const measuredWidth = ctx.measureText(s).width;
        randomErrors.push(Math.abs(offlineWidth - measuredWidth));

        const filled = cache.fillAdvances(decoded1.fontKeyId, s, stepOut, { letterSpacing: 0 });
        let sumFilled = 0;
        for (let i = 0; i < filled; i += 1) sumFilled += stepOut[i];
        advanceCacheErrors.push(Math.abs(sumFilled - measuredWidth));

        naiveSumErrors.push(Math.abs(sumKernModel(selectedAdvMap, new Map(), s, 0) - measuredWidth));
      }

      const stressErrors = [];
      for (const s of stressStrings) {
        const offlineWidth = measureTextWidthOffline(decoded2, s, { letterSpacingPx: 0 });
        const measuredWidth = ctx.measureText(s).width;
        stressErrors.push(Math.abs(offlineWidth - measuredWidth));
      }

      const targetErrors = [];
      let targetWorst = null;
      for (const s of targetStrings) {
        const cps = Array.from(s).map((ch) => ch.codePointAt(0));
        if (!cps.every((cp) => selectedSet.has(cp))) continue;
        const offlineWidth = measureTextWidthOffline(decoded2, s, { letterSpacingPx: 0 });
        const measuredWidth = ctx.measureText(s).width;
        const absErr = Math.abs(offlineWidth - measuredWidth);
        targetErrors.push(absErr);
        if (!targetWorst || absErr > targetWorst.absErrorPx) {
          targetWorst = { text: s, absErrorPx: absErr, measuredWidthPx: measuredWidth, offlineWidthPx: offlineWidth };
        }
      }

      const letterSpacingCheckPx = task.letterSpacingCheckPx !== undefined ? task.letterSpacingCheckPx : 2;
      let letterSpacingErrorMax = 0;
      if (letterSpacingCheckPx !== 0) {
        ctx.letterSpacing = `${letterSpacingCheckPx}px`;
        for (let i = 0; i < Math.min(finalRandomStrings.length, 50); i += 1) {
          const s = finalRandomStrings[i];
          const offlineW = measureTextWidthOffline(decoded1, s, { letterSpacingPx: letterSpacingCheckPx });
          const measuredW = ctx.measureText(s).width;
          letterSpacingErrorMax = Math.max(letterSpacingErrorMax, Math.abs(offlineW - measuredW));
        }
        applyBakeStyle(canvas, ctx, task);
      }

      const hashFromDecoded1 = computeFontProfileHash(decoded1.referenceProbes);
      const hashFromDecoded2 = computeFontProfileHash(decoded2.referenceProbes);
      const mutatedProbes = decoded1.referenceProbes.map((p) => ({ ...p }));
      mutatedProbes[0].advance = nextF32After(mutatedProbes[0].advance);
      const mutatedInput = { ...decoded1, referenceProbes: mutatedProbes };
      delete mutatedInput.fontProfileHash;
      const mutatedBinary = encodeFontMetricsBinary(mutatedInput);
      const mutatedDecoded = decodeFontMetricsBinary(mutatedBinary);

      const randomSummary = summarizeErrors(randomErrors);
      const advanceCacheSummary = summarizeErrors(advanceCacheErrors);
      const naiveSummary = summarizeErrors(naiveSumErrors);
      const stressSummary = summarizeErrors(stressErrors);
      const targetSummary = summarizeErrors(targetErrors);
      const elapsedMs = performance.now() - started;

      results.push({
        id: task.id,
        fontKeyId: decoded1.fontKeyId,
        fontFamily: decoded1.fontFamily,
        fontString: decoded1.fontString,
        fontKey: decoded1.fontKey,
        fontSizePx: decoded1.fontSizePx,
        fontKerning: decoded1.fontKerning,
        letterSpacingCss: decoded1.letterSpacingCss,
        fontVariantNumeric: decoded1.fontVariantNumeric,
        fontFeatureSettings: decoded1.fontFeatureSettings,
        fontWeight: decoded1.fontWeight,
        fontStyle: decoded1.fontStyle,
        unitsPerEm: decoded1.unitsPerEm,
        metricsRev: decoded1.metricsRev,
        epoch: decoded1.epoch,
        fontProfileHash: decoded1.fontProfileHash,
        referenceProbes: decoded1.referenceProbes,
        fontMetrics: decoded1.fontMetrics,
        advanceCount: selectedCodePoints.length,
        advanceRunCount: decoded1.advanceRuns.length,
        kernPairCount: kernPairs.length,
        kernPairsScanned: selectedCodePoints.length * selectedCodePoints.length,
        kernEncoding: decoded1.kernEncoding,
        bytes: binary.byteLength,
        fbmBase64: bytesToBase64(binary),
        candidateCodePointCount: candidateCodePoints.length,
        selectedCodePoints,
        excludedCodePoints: screen.excludedCodePoints,
        screeningRounds: screen.rounds,
        widthError: {
          ...randomSummary,
          unit: 'px',
          thresholdPx,
          pass: randomSummary.max <= thresholdPx,
          seed,
        },
        advanceCacheWidthError: advanceCacheSummary,
        naiveAdvanceOnlyError: naiveSummary,
        stressWidthError5000: stressSummary,
        targetWidthError: { ...targetSummary, worst: targetWorst },
        letterSpacingProbe: { letterSpacingPx: letterSpacingCheckPx, maxErrorPx: letterSpacingErrorMax },
        generationCheck: {
          twoDecodeHashStable: hashFromDecoded1 === decoded1.fontProfileHash && hashFromDecoded2 === decoded1.fontProfileHash && decoded1.fontProfileHash === decoded2.fontProfileHash,
          twoDecodeMetricsRevStable: decoded1.metricsRev === decoded2.metricsRev && decoded1.metricsRev === metricsRevInitial,
          referenceProbeMutationChangesHash: mutatedDecoded.fontProfileHash !== decoded1.fontProfileHash,
          hashFromProbesMatchesHeader: hashFromDecoded1 === decoded1.fontProfileHash,
          originalHash: decoded1.fontProfileHash,
          mutatedProbeHash: mutatedDecoded.fontProfileHash,
          metricsRevInitial: decoded1.metricsRev,
        },
        elapsedMs,
      });
    }
  } finally {
    canvas.remove();
  }

  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency || 0,
    devicePixelRatio: window.devicePixelRatio || 1,
    results,
  };
}
