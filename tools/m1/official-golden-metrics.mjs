// M374 — official golden corpus -> vsChrome metrics bridge (pure Node, no browser, no disk IO).
//
// docs/06 §2.1/§2.4 + G1/G3: tools/m1/official-golden-capture.mjs (M335) captures
// the official golden corpus from the ORIGINAL clash-royale page
// (<scene>/dpr<d>/golden.png + metadata.json -> buildGoldenEvidenceForAdapter
// outputs { scene, dpr, scale, viewport, textNodes, goldenNodes, textContents,
// counts }) and assembles the official-golden vsChrome arm via
// buildOfficialGoldenVsChromeArm (which needs caller-measured per-DPR metrics).
// tools/m1/visual-evidence-capture.mjs only computes vsChrome metrics against
// the runner-authored DOM-mirror golden path (computeVsChromeMetrics reads
// PNG files with pngjs + pixelmatch and takes DOM boxes). This module is the
// missing bridge: official golden evidence + candidate/golden pixels ->
// per-DPR vsChrome metrics in the exact M255 adapter / M264 computeVsChromeMetrics
// formula, plus optional arm assembly through buildOfficialGoldenVsChromeArm.
//
// Metric semantics (identical to computeVsChromeMetrics, tools/m1/visual-evidence-capture.mjs:746-830):
//   - paint/blob: golden-compare computePaintBlob(candidate, golden,
//     { pixelmatch, golden: { nodes: evidence.textNodes } }). Official order:
//     textRects whitened (pad=1) on both images, then strong-gradient edge
//     whitening computed from expected (golden) only, then pixelmatch
//     (threshold 0.12, includeAA default false), paint = diffPixels/(W*H),
//     blob = largest 4-connected maxRGBDelta>32 block outside edges. Whitening
//     tight textRects keeps paint/blob blind to glyph interior differences
//     (official behavior; text differences are caught by ink/inkMass/textMismatches).
//   - ink: golden-compare computeInkShift({ nodes: evidence.textNodes },
//     candidate, { referencePng: golden, text: true }) — device-px profile
//     shift worst over every golden textRect (pad=1 masking does NOT apply;
//     ink is measured on raw pixels before masking).
//   - inkMass: golden-compare computeInkMass(evidence.goldenNodes, candidate,
//     golden, { text: true }) — golden line bands
//     [x-1, baseline-size*1.1, width+2, size*1.5] with the official
//     `want > 2000` low-mass skip and opacity/行宽差 skip rules;
//     evaluatedInkMassBands is the adapter's anti-fake guard (M57 empty-table trap).
//   - textRectsCount / evaluatedInkMassBands: measured counts (never defaults).
//     evaluatedInkMassBands=0 marks the result failing (inkMass unmeasured).
//   - textMismatches: optional; computed ONLY from an explicit candidate text
//     table (same id space as evidence.textContents) by comparing every golden
//     text id against the candidate text (missing / differing = mismatch, same
//     direction as M264 compareTextContents iterating DOM textBoxes). Extra
//     candidate ids are disclosed in details.text.extraCandidateIds but not
//     counted (candidate may carry slots with no golden DOM counterpart).
//     When no candidate text table is supplied, metrics omit textMismatches
//     entirely instead of fabricating 0 (buildOfficialGoldenVsChromeArm treats
//     it as optional).
//   - glyphExcluded: a M264 box-arm disclosure (glyph quads have no DOM
//     counterpart); not applicable to vsChrome, which compares pixels and masks
//     golden textRects (disclosed in result.disclosure).
//   - clippedTextBoxes: already excluded from textBoxes/textRects/bands by the
//     M335 capture (buildGoldenEvidenceForAdapter); evidence.counts.clippedTextBoxes
//     is disclosed as clippedTextBoxCount.
//
// Thresholds are the frozen official hard gates (GOLDEN_THRESHOLDS: paintMax
// 0.005, blobMax 16, inkMax 0.5, inkMassMax 0.15; same values as
// src/perf-gate/evaluator.mjs M1_THRESHOLDS.vsChrome). This module never
// accepts threshold overrides and never loosens them.
//
// Inputs / fail-closed:
//   - images are PNG-like RGBA { width, height, data: Uint8Array|Uint8ClampedArray }
//     (exact width*height*4 bytes; copied into an independent buffer) OR raw
//     PNG bytes (Buffer/Uint8Array) with an injected decodePng(bytes) ->
//     { width, height, data } decoder (pngjs is NOT a hard dependency).
//   - pixelmatch must be injected (compare-metrics.mjs stays zero-dependency;
//     official runs pass pixelmatch@5.3.0 from the locked environment).
//   - evidence must be buildGoldenEvidenceForAdapter output shape; malformed
//     evidence (missing/duplicate ids, bad rects/bands, style.opacity !== 1,
//     counts drift, throwing getters, prototype inheritance) fails closed.
//   - golden and candidate images must both equal viewport * scale for the
//     evidence' DPR (dimension mismatch throws; never scaled or resampled).
//   - missing golden/candidate image, missing metadata, wrong DPR in the
//     batch aggregator (needs DPR 1 and 2) and duplicate scene+DPR all throw.
//
// Every returned object is a deep-frozen independent copy; inputs are never
// mutated (pixel buffers are copied, compare-metrics clones internally).
//
// Exports:
//   OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION, OFFICIAL_GOLDEN_METRICS_DPRS,
//   OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS, OFFICIAL_GOLDEN_METRICS
//   normalizeOfficialGoldenImage(input, { decodePng, label })
//   compareOfficialGoldenTextContents(textContents, candidateTextContents)
//   computeOfficialGoldenSceneVsChromeMetrics({ evidence, goldenImage, candidateImage,
//     decodePng?, pixelmatch, candidateTextContents? })  -> frozen scene result
//   aggregateOfficialGoldenSceneMetrics(results)          -> frozen per-DPR metrics
//   computeOfficialGoldenVsChromeMetrics({ entries, decodePng?, pixelmatch })
//     -> frozen { results, perDpr, thresholds, verdicts, pass, disclosure }
//   buildOfficialGoldenVsChromeArmFromResults({ manifest, environment, results })
//     -> frozen official-golden vsChrome arm (M335 buildOfficialGoldenVsChromeArm)

import {
  buildOfficialGoldenVsChromeArm,
  OFFICIAL_GOLDEN_DPRS,
  OFFICIAL_GOLDEN_KIND,
  OFFICIAL_GOLDEN_PROVENANCE,
} from './official-golden-capture.mjs';
import {
  GOLDEN_THRESHOLDS,
  computeInkMass,
  computeInkShift,
  computePaintBlob,
} from '../golden-compare/compare-metrics.mjs';

export const OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION = 'audit-m1-official-golden-metrics/1';
export const OFFICIAL_GOLDEN_METRICS_DPRS = OFFICIAL_GOLDEN_DPRS;
export const OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS = Object.freeze({
  paintMax: GOLDEN_THRESHOLDS.paintMax,
  blobMax: GOLDEN_THRESHOLDS.blobMax,
  inkMax: GOLDEN_THRESHOLDS.inkMax,
  inkMassMax: GOLDEN_THRESHOLDS.inkMassMax,
});

const UNREADABLE = Symbol('official-golden-metrics-unreadable');
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DISCLOSURE = Object.freeze({
  goldenKind: OFFICIAL_GOLDEN_KIND,
  goldenProvenance: OFFICIAL_GOLDEN_PROVENANCE,
  source: 'official golden evidence (buildGoldenEvidenceForAdapter output) + caller pixels; metrics computed with golden-compare computePaintBlob/computeInkShift/computeInkMass in the M264 computeVsChromeMetrics formula',
  thresholds: 'frozen official GOLDEN_THRESHOLDS (paintMax 0.005, blobMax 16, inkMax 0.5, inkMassMax 0.15); no override path exists in this bridge',
  maskingNote: 'paint/blob whiten golden textRects (pad=1) on both images then strong-gradient edges from expected before pixelmatch; ink/inkMass are computed on raw pixels before masking',
  textRectFallbackCount: '0 by construction: official golden evidence always carries tight visibleTextRect * scale rects (buildGoldenEvidenceForAdapter), clipped text boxes are excluded at capture and disclosed via clippedTextBoxCount',
  glyphExcluded: 'not-applicable-in-vsChrome: glyph quads have no DOM counterpart and are excluded from the M264 box arm only; vsChrome compares pixels and masks golden textRects',
  aggregation: 'per-DPR aggregation takes the worst-case value across scenes (max paint/blob/ink/inkMass), sums measured counts (textRectsCount/evaluatedInkMassBands) and sums textMismatches only when every scene supplied candidateTextContents',
});

// --------------------------------------------------------------- basic safe helpers

function hasOwn(obj, key) {
  try {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return UNREADABLE;
  }
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegNumber(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegInt(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value > 0;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function describe(value) {
  if (value === UNREADABLE) return '[unreadable]';
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') return Number.isNaN(value) ? 'NaN' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function failType(message) {
  throw new TypeError(`official-golden-metrics: ${message}`);
}

function fail(message) {
  throw new Error(`official-golden-metrics: ${message}`);
}

function readOwn(obj, key, path) {
  if (!isPlainObject(obj)) failType(`${path} must be a plain object (got ${describe(obj)})`);
  if (!hasOwn(obj, key)) failType(`missing field ${path}.${key}`);
  const value = safeGet(obj, key);
  if (value === UNREADABLE) failType(`${path}.${key} is unreadable (getter threw)`);
  if (value === undefined) failType(`${path}.${key} is undefined`);
  return value;
}

function readOptionalOwn(obj, key, path) {
  if (!isPlainObject(obj)) failType(`${path} must be a plain object (got ${describe(obj)})`);
  if (!hasOwn(obj, key)) return undefined;
  const value = safeGet(obj, key);
  if (value === UNREADABLE) failType(`${path}.${key} is unreadable (getter threw)`);
  return value;
}

function arrayElement(arr, index, path) {
  let value;
  try {
    value = arr[index];
  } catch {
    failType(`${path}[${index}] is unreadable (getter threw)`);
  }
  return value;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneJsonValue(value[key]);
    return out;
  }
  return value;
}

function copyThresholds() {
  return {
    paintMax: OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.paintMax,
    blobMax: OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.blobMax,
    inkMax: OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMax,
    inkMassMax: OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS.inkMassMax,
  };
}

export const OFFICIAL_GOLDEN_METRICS = Object.freeze({
  schemaVersion: OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION,
  dprs: OFFICIAL_GOLDEN_METRICS_DPRS,
  goldenKind: OFFICIAL_GOLDEN_KIND,
  goldenProvenance: OFFICIAL_GOLDEN_PROVENANCE,
  thresholds: OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS,
});

// --------------------------------------------------------------- image inputs

function validateRgbaObject(image, label) {
  if (!isPlainObject(image)) {
    failType(`${label}: image must be an RGBA object { width, height, data } or PNG bytes (got ${describe(image)})`);
  }
  const width = safeGet(image, 'width');
  const height = safeGet(image, 'height');
  const data = safeGet(image, 'data');
  if (width === UNREADABLE || height === UNREADABLE || data === UNREADABLE) {
    failType(`${label}: image fields unreadable (getter threw)`);
  }
  if (!isPositiveInt(width) || !isPositiveInt(height)) {
    failType(`${label}: width/height must be positive integers (got ${describe(width)}x${describe(height)})`);
  }
  const expectedBytes = width * height * 4;
  if (!Number.isSafeInteger(expectedBytes)) {
    failType(`${label}: image dimensions too large (${width}x${height})`);
  }
  const isTyped = data instanceof Uint8Array || data instanceof Uint8ClampedArray;
  if (!isTyped) {
    failType(`${label}: data must be Uint8Array|Uint8ClampedArray RGBA bytes (got ${describe(data)})`);
  }
  if (data.length !== expectedBytes) {
    failType(`${label}: data length ${data.length} != width*height*4 ${expectedBytes} (${width}x${height})`);
  }
  // Independent copy: the bridge never mutates caller pixels and compare-metrics
  // clones internally, so copying here guarantees isolation both directions.
  const copy = new Uint8ClampedArray(expectedBytes);
  copy.set(data);
  return { width, height, data: copy };
}

// Normalize one image input: RGBA PNG-like { width, height, data } or raw PNG
// bytes (Buffer/Uint8Array) decoded through the injected decodePng(bytes).
// Rejects missing/malformed images fail-closed and returns an independent copy.
export function normalizeOfficialGoldenImage(input, { decodePng, label = 'image' } = {}) {
  if (!isNonEmptyString(label)) failType('image label must be a non-empty string');
  if (decodePng !== undefined && typeof decodePng !== 'function') {
    failType(`${label}: decodePng must be a function when provided (got ${describe(decodePng)})`);
  }
  if (input === undefined || input === null) {
    failType(`${label}: missing image (expected RGBA { width, height, data } or PNG bytes with injected decodePng)`);
  }
  let candidate = input;
  if (input instanceof Uint8Array || input instanceof Uint8ClampedArray) {
    if (typeof decodePng !== 'function') {
      failType(`${label}: raw PNG bytes require an injected decodePng(bytes) decoder (pngjs is not a hard dependency)`);
    }
    try {
      candidate = decodePng(input);
    } catch (err) {
      fail(`${label}: decodePng failed: ${err && err.message ? err.message : String(err)}`);
    }
    if (candidate === undefined || candidate === null) {
      failType(`${label}: decodePng returned ${describe(candidate)} (expected RGBA { width, height, data })`);
    }
  }
  return validateRgbaObject(candidate, label);
}

// --------------------------------------------------------------- evidence validation

function readRect4(value, path) {
  if (!Array.isArray(value) || value.length !== 4) {
    failType(`${path} must be [x,y,w,h] (length 4, got ${describe(value)})`);
  }
  const out = [];
  for (let i = 0; i < 4; i += 1) {
    const v = arrayElement(value, i, path);
    if (!isFiniteNumber(v)) failType(`${path}[${i}] must be a finite number (got ${describe(v)})`);
    out.push(v === 0 ? 0 : v);
  }
  if (!(out[2] > 0 && out[3] > 0)) {
    failType(`${path} width/height must be > 0 (got ${out[2]}x${out[3]})`);
  }
  return { x: out[0], y: out[1], width: out[2], height: out[3], rect: out };
}

function validateSceneEvidence(evidence, label) {
  if (!isPlainObject(evidence)) {
    failType(`${label} must be a plain object (buildGoldenEvidenceForAdapter output), got ${describe(evidence)}`);
  }
  const scene = readOwn(evidence, 'scene', label);
  if (!isNonEmptyString(scene)) failType(`${label}.scene must be a non-empty string`);
  const dpr = readOwn(evidence, 'dpr', label);
  if (!isPositiveInt(dpr)) failType(`${label}.dpr must be a positive integer (got ${describe(dpr)})`);
  const scale = readOwn(evidence, 'scale', label);
  if (!(isFiniteNumber(scale) && scale > 0)) failType(`${label}.scale must be a positive finite number (got ${describe(scale)})`);
  const viewportRaw = readOwn(evidence, 'viewport', label);
  if (!isPlainObject(viewportRaw)) failType(`${label}.viewport must be an object`);
  const vw = readOwn(viewportRaw, 'width', `${label}.viewport`);
  const vh = readOwn(viewportRaw, 'height', `${label}.viewport`);
  if (!isPositiveInt(vw) || !isPositiveInt(vh)) {
    failType(`${label}.viewport width/height must be positive integers (got ${describe(vw)}x${describe(vh)})`);
  }
  const expectedWidth = vw * scale;
  const expectedHeight = vh * scale;
  if (!Number.isSafeInteger(expectedWidth) || !Number.isSafeInteger(expectedHeight) || expectedWidth <= 0 || expectedHeight <= 0) {
    failType(`${label}.scale=${scale} produces non-integer expected image dimensions ${expectedWidth}x${expectedHeight} for viewport ${vw}x${vh}`);
  }

  const textNodesRaw = readOwn(evidence, 'textNodes', label);
  if (!Array.isArray(textNodesRaw) || textNodesRaw.length === 0) {
    failType(`${label}.textNodes must be a non-empty array of { path, textRects } (ink/inkMass need measured text rects; M57 empty-table trap)`);
  }
  const textNodes = [];
  const textPaths = new Set();
  let totalRects = 0;
  for (let i = 0; i < textNodesRaw.length; i += 1) {
    const p = `${label}.textNodes[${i}]`;
    const node = arrayElement(textNodesRaw, i, `${label}.textNodes`);
    if (!isPlainObject(node)) failType(`${p} must be an object (got ${describe(node)})`);
    const path = readOwn(node, 'path', p);
    if (!isNonEmptyString(path)) failType(`${p}.path must be a non-empty string`);
    if (textPaths.has(path)) failType(`${p}.path duplicate text node path ${JSON.stringify(path)}`);
    textPaths.add(path);
    const rectsRaw = readOwn(node, 'textRects', p);
    if (!Array.isArray(rectsRaw) || rectsRaw.length === 0) {
      failType(`${p}.textRects must be a non-empty array of [x,y,w,h] rects`);
    }
    const textRects = [];
    for (let j = 0; j < rectsRaw.length; j += 1) {
      const rectRaw = arrayElement(rectsRaw, j, `${p}.textRects`);
      textRects.push(readRect4(rectRaw, `${p}.textRects[${j}]`).rect);
    }
    totalRects += textRects.length;
    textNodes.push({ path, textRects });
  }

  const goldenNodesRaw = readOwn(evidence, 'goldenNodes', label);
  if (!Array.isArray(goldenNodesRaw) || goldenNodesRaw.length === 0) {
    failType(`${label}.goldenNodes must be a non-empty array of { path, style, lines }`);
  }
  if (goldenNodesRaw.length !== textNodes.length) {
    failType(`${label}.goldenNodes length ${goldenNodesRaw.length} != textNodes length ${textNodes.length}`);
  }
  const goldenNodes = [];
  const goldenPaths = new Set();
  for (let i = 0; i < goldenNodesRaw.length; i += 1) {
    const p = `${label}.goldenNodes[${i}]`;
    const node = arrayElement(goldenNodesRaw, i, `${label}.goldenNodes`);
    if (!isPlainObject(node)) failType(`${p} must be an object (got ${describe(node)})`);
    const path = readOwn(node, 'path', p);
    if (!isNonEmptyString(path)) failType(`${p}.path must be a non-empty string`);
    if (goldenPaths.has(path)) failType(`${p}.path duplicate golden node path ${JSON.stringify(path)}`);
    if (!textPaths.has(path)) failType(`${p}.path ${JSON.stringify(path)} has no matching textNode`);
    goldenPaths.add(path);
    const styleRaw = readOwn(node, 'style', p);
    if (!isPlainObject(styleRaw)) failType(`${p}.style must be an object`);
    const fontSizeRaw = readOwn(styleRaw, 'fontSize', `${p}.style`);
    let fontSize;
    if (typeof fontSizeRaw === 'number') {
      if (!(isFiniteNumber(fontSizeRaw) && fontSizeRaw > 0)) failType(`${p}.style.fontSize must be positive (got ${describe(fontSizeRaw)})`);
      fontSize = `${fontSizeRaw}px`;
    } else if (typeof fontSizeRaw === 'string') {
      const parsed = Number.parseFloat(fontSizeRaw);
      if (!(Number.isFinite(parsed) && parsed > 0)) failType(`${p}.style.fontSize must parse to a positive px size (got ${JSON.stringify(fontSizeRaw)})`);
      fontSize = fontSizeRaw;
    } else {
      failType(`${p}.style.fontSize must be a positive px string or number (got ${describe(fontSizeRaw)})`);
    }
    const opacity = readOwn(styleRaw, 'opacity', `${p}.style`);
    if (opacity !== 1) {
      failType(`${p}.style.opacity must be 1 (official golden evidence is fully opaque; opacity<1 would skip inkMass bands and hide ink mass)`);
    }
    const linesRaw = readOwn(node, 'lines', p);
    if (!Array.isArray(linesRaw) || linesRaw.length === 0) failType(`${p}.lines must be a non-empty array`);
    const lines = [];
    for (let j = 0; j < linesRaw.length; j += 1) {
      const lp = `${p}.lines[${j}]`;
      const line = arrayElement(linesRaw, j, `${p}.lines`);
      if (!isPlainObject(line)) failType(`${lp} must be an object (got ${describe(line)})`);
      const x = readOwn(line, 'x', lp);
      const baseline = readOwn(line, 'baseline', lp);
      const width = readOwn(line, 'width', lp);
      const text = readOwn(line, 'text', lp);
      if (!isFiniteNumber(x)) failType(`${lp}.x must be a finite number (got ${describe(x)})`);
      if (!isFiniteNumber(baseline)) failType(`${lp}.baseline must be a finite number (got ${describe(baseline)})`);
      if (!(isFiniteNumber(width) && width > 0)) failType(`${lp}.width must be a positive finite number (got ${describe(width)})`);
      if (!isNonEmptyString(text)) failType(`${lp}.text must be a non-empty string`);
      lines.push({
        x: x === 0 ? 0 : x,
        baseline: baseline === 0 ? 0 : baseline,
        width,
        text,
      });
    }
    goldenNodes.push({ path, style: { fontSize, opacity: 1 }, lines });
  }

  const textContentsRaw = readOwn(evidence, 'textContents', label);
  if (!Array.isArray(textContentsRaw) || textContentsRaw.length === 0) {
    failType(`${label}.textContents must be a non-empty array of { id, text }`);
  }
  if (textContentsRaw.length !== textNodes.length) {
    failType(`${label}.textContents length ${textContentsRaw.length} != textNodes length ${textNodes.length}`);
  }
  const textContents = [];
  const textIds = new Set();
  for (let i = 0; i < textContentsRaw.length; i += 1) {
    const p = `${label}.textContents[${i}]`;
    const entry = arrayElement(textContentsRaw, i, `${label}.textContents`);
    if (!isPlainObject(entry)) failType(`${p} must be an object (got ${describe(entry)})`);
    const id = readOwn(entry, 'id', p);
    const text = readOwn(entry, 'text', p);
    if (!isNonEmptyString(id)) failType(`${p}.id must be a non-empty string`);
    if (!isNonEmptyString(text)) failType(`${p}.text must be a non-empty string`);
    if (textIds.has(id)) failType(`${p}.id duplicate text content id ${JSON.stringify(id)}`);
    if (!textPaths.has(id)) failType(`${p}.id ${JSON.stringify(id)} has no matching textNode`);
    textIds.add(id);
    textContents.push({ id, text });
  }

  const countsRaw = readOwn(evidence, 'counts', label);
  if (!isPlainObject(countsRaw)) failType(`${label}.counts must be an object`);
  const textRectsCount = readOwn(countsRaw, 'textRectsCount', `${label}.counts`);
  const evaluatedInkMassBands = readOwn(countsRaw, 'evaluatedInkMassBands', `${label}.counts`);
  const clippedTextBoxes = readOwn(countsRaw, 'clippedTextBoxes', `${label}.counts`);
  if (!isNonNegInt(textRectsCount)) failType(`${label}.counts.textRectsCount must be a non-negative integer`);
  if (textRectsCount !== totalRects) {
    failType(`${label}.counts.textRectsCount=${textRectsCount} does not match measured textRects total ${totalRects}`);
  }
  if (!isNonNegInt(evaluatedInkMassBands)) failType(`${label}.counts.evaluatedInkMassBands must be a non-negative integer`);
  if (evaluatedInkMassBands !== goldenNodes.length) {
    failType(`${label}.counts.evaluatedInkMassBands=${evaluatedInkMassBands} does not match goldenNodes length ${goldenNodes.length}`);
  }
  if (!isNonNegInt(clippedTextBoxes)) failType(`${label}.counts.clippedTextBoxes must be a non-negative integer`);

  return {
    scene,
    dpr,
    scale,
    viewport: { width: vw, height: vh },
    expectedWidth,
    expectedHeight,
    textNodes,
    goldenNodes,
    textContents,
    totalRects,
    counts: { textRectsCount, evaluatedInkMassBands, clippedTextBoxes },
  };
}

// --------------------------------------------------------------- text comparison

// Compare the official golden textContents against an explicit candidate text
// table in the same id space ({ id, text }[] or plain object id -> text).
// Counts golden ids whose candidate text is missing or not strictly equal
// (same direction as M264 compareTextContents iterating DOM text boxes).
// Extra candidate ids are disclosed (extraCandidateIds) but not counted.
export function compareOfficialGoldenTextContents(textContents, candidateTextContents) {
  if (!Array.isArray(textContents) || textContents.length === 0) {
    failType('textContents must be a non-empty array of { id, text }');
  }
  const golden = [];
  const goldenIds = new Set();
  for (let i = 0; i < textContents.length; i += 1) {
    const p = `textContents[${i}]`;
    const entry = arrayElement(textContents, i, 'textContents');
    if (!isPlainObject(entry)) failType(`${p} must be an object (got ${describe(entry)})`);
    const id = readOwn(entry, 'id', p);
    const text = readOwn(entry, 'text', p);
    if (!isNonEmptyString(id)) failType(`${p}.id must be a non-empty string`);
    if (!isNonEmptyString(text)) failType(`${p}.text must be a non-empty string`);
    if (goldenIds.has(id)) failType(`${p}.id duplicate golden text id ${JSON.stringify(id)}`);
    goldenIds.add(id);
    golden.push({ id, text });
  }
  const candidate = new Map();
  const addCandidate = (id, text, p) => {
    if (!isNonEmptyString(id)) failType(`${p}.id must be a non-empty string`);
    if (typeof text !== 'string') failType(`${p}.text must be a string (got ${describe(text)})`);
    if (candidate.has(id)) failType(`${p} duplicate candidate text id ${JSON.stringify(id)}`);
    candidate.set(id, text);
  };
  if (Array.isArray(candidateTextContents)) {
    if (candidateTextContents.length === 0) failType('candidateTextContents must be non-empty when provided');
    for (let i = 0; i < candidateTextContents.length; i += 1) {
      const p = `candidateTextContents[${i}]`;
      const entry = arrayElement(candidateTextContents, i, 'candidateTextContents');
      if (!isPlainObject(entry)) failType(`${p} must be an object (got ${describe(entry)})`);
      addCandidate(readOwn(entry, 'id', p), readOwn(entry, 'text', p), p);
    }
  } else if (isPlainObject(candidateTextContents)) {
    let keys;
    try {
      keys = Object.keys(candidateTextContents);
    } catch {
      failType('candidateTextContents keys unreadable (getter/proxy threw)');
    }
    if (keys.length === 0) failType('candidateTextContents must be non-empty when provided');
    for (const id of keys) {
      if (UNSAFE_KEYS.has(id)) failType(`candidateTextContents has unsafe key ${JSON.stringify(id)}`);
      const value = safeGet(candidateTextContents, id);
      if (value === UNREADABLE) failType(`candidateTextContents.${id} is unreadable (getter threw)`);
      addCandidate(id, value, `candidateTextContents.${id}`);
    }
  } else {
    failType(`candidateTextContents must be an array of { id, text } or a plain object map id -> text (got ${describe(candidateTextContents)})`);
  }
  const mismatches = [];
  let textMismatches = 0;
  for (const entry of golden) {
    if (candidate.has(entry.id) && candidate.get(entry.id) === entry.text) continue;
    textMismatches += 1;
    mismatches.push({
      id: entry.id,
      goldenText: entry.text,
      candidateText: candidate.has(entry.id) ? candidate.get(entry.id) : null,
    });
  }
  const extraCandidateIds = [...candidate.keys()].filter((id) => !goldenIds.has(id)).sort();
  return deepFreeze({
    compared: golden.length,
    textMismatches,
    mismatches,
    extraCandidateIds,
    pass: textMismatches === 0,
  });
}

// --------------------------------------------------------------- single scene/DPR metrics

function computeFailingMetrics(metrics) {
  const thresholds = OFFICIAL_GOLDEN_VSCHROME_THRESHOLDS;
  const failing = [];
  if (!(metrics.paint <= thresholds.paintMax)) failing.push('paint');
  if (!(metrics.blob <= thresholds.blobMax)) failing.push('blob');
  if (!(metrics.ink <= thresholds.inkMax)) failing.push('ink');
  if (!(metrics.inkMass <= thresholds.inkMassMax)) failing.push('inkMass');
  if (metrics.evaluatedInkMassBands <= 0) failing.push('evaluatedInkMassBands');
  if (hasOwn(metrics, 'textMismatches') && metrics.textMismatches > 0) failing.push('text');
  return failing;
}

// Compute the M264 computeVsChromeMetrics formula for ONE official golden scene
// evidence document + one golden RGBA + one candidate RGBA (+ optional candidate
// text table for textMismatches). Returns a deep-frozen independent result.
export function computeOfficialGoldenSceneVsChromeMetrics(options = {}) {
  if (!isPlainObject(options)) {
    failType(`computeOfficialGoldenSceneVsChromeMetrics: options must be a plain object (got ${describe(options)})`);
  }
  const evidenceRaw = readOwn(options, 'evidence', 'options');
  const goldenImageRaw = readOwn(options, 'goldenImage', 'options');
  const candidateImageRaw = readOwn(options, 'candidateImage', 'options');
  const pixelmatch = readOwn(options, 'pixelmatch', 'options');
  if (typeof pixelmatch !== 'function') {
    failType(`options.pixelmatch must be an injected pixelmatch function (compare-metrics.mjs stays zero-dependency; official runs pass pixelmatch@5.3.0; got ${describe(pixelmatch)})`);
  }
  const decodePng = readOptionalOwn(options, 'decodePng', 'options');
  if (decodePng !== undefined && typeof decodePng !== 'function') {
    failType(`options.decodePng must be a function when provided (got ${describe(decodePng)})`);
  }
  const candidateTextContents = readOptionalOwn(options, 'candidateTextContents', 'options');

  const evidence = validateSceneEvidence(evidenceRaw, 'options.evidence');

  const golden = normalizeOfficialGoldenImage(goldenImageRaw, { decodePng, label: `options.goldenImage (scene ${JSON.stringify(evidence.scene)} DPR=${evidence.dpr})` });
  const candidate = normalizeOfficialGoldenImage(candidateImageRaw, { decodePng, label: `options.candidateImage (scene ${JSON.stringify(evidence.scene)} DPR=${evidence.dpr})` });
  if (golden.width !== evidence.expectedWidth || golden.height !== evidence.expectedHeight) {
    fail(`dimension mismatch for scene ${JSON.stringify(evidence.scene)} DPR=${evidence.dpr}: golden ${golden.width}x${golden.height} != expected ${evidence.expectedWidth}x${evidence.expectedHeight} (viewport ${evidence.viewport.width}x${evidence.viewport.height} * scale ${evidence.scale})`);
  }
  if (candidate.width !== evidence.expectedWidth || candidate.height !== evidence.expectedHeight) {
    fail(`dimension mismatch for scene ${JSON.stringify(evidence.scene)} DPR=${evidence.dpr}: candidate ${candidate.width}x${candidate.height} != expected ${evidence.expectedWidth}x${evidence.expectedHeight} (viewport ${evidence.viewport.width}x${evidence.viewport.height} * scale ${evidence.scale})`);
  }
  if (candidate.width !== golden.width || candidate.height !== golden.height) {
    fail(`dimension mismatch for scene ${JSON.stringify(evidence.scene)} DPR=${evidence.dpr}: candidate ${candidate.width}x${candidate.height} != golden ${golden.width}x${golden.height}`);
  }

  // Exact M264 computeVsChromeMetrics formula (visual-evidence-capture.mjs:792-807):
  // paint/blob = computePaintBlob(candidate, golden, { pixelmatch, golden: { nodes: textNodes } });
  // ink = computeInkShift({ nodes: textNodes }, candidate, { referencePng: golden, text: true });
  // inkMass = computeInkMass(goldenNodes, candidate, golden, { text: true }).
  const paintBlob = computePaintBlob(candidate, golden, {
    pixelmatch,
    golden: { nodes: evidence.textNodes },
  });
  const inkResult = computeInkShift({ nodes: evidence.textNodes }, candidate, {
    referencePng: golden,
    text: true,
  });
  const inkMassResult = computeInkMass(evidence.goldenNodes, candidate, golden, { text: true });

  const paint = paintBlob.paint;
  const blob = paintBlob.largest;
  const ink = inkResult.enabled ? inkResult.shiftWorst : NaN;
  const inkMass = inkMassResult.enabled ? inkMassResult.inkMassWorst : NaN;
  const evaluatedInkMassBands = inkMassResult.evaluatedBands;
  if (!(isFiniteNumber(paint) && paint >= 0)) fail('invariant: computePaintBlob returned invalid paint');
  if (!isNonNegInt(blob)) fail('invariant: computePaintBlob returned invalid largest blob');
  if (!(inkResult.enabled === true && isFiniteNumber(ink) && ink >= 0)) {
    fail('invariant: computeInkShift did not evaluate a finite ink shift');
  }
  if (!(inkMassResult.enabled === true && isFiniteNumber(inkMass) && inkMass >= 0)) {
    fail('invariant: computeInkMass did not evaluate a finite ink mass worst delta');
  }
  if (!isNonNegInt(evaluatedInkMassBands)) fail('invariant: computeInkMass returned invalid evaluatedBands');
  if (!Array.isArray(inkResult.samples) || inkResult.samples.length !== evidence.totalRects) {
    fail(`invariant: ink samples ${Array.isArray(inkResult.samples) ? inkResult.samples.length : 'n/a'} != textRects ${evidence.totalRects}`);
  }

  const textCheck = candidateTextContents !== undefined
    ? compareOfficialGoldenTextContents(evidence.textContents, candidateTextContents)
    : null;

  const metrics = {
    paint,
    blob,
    ink,
    inkMass,
    textRectsCount: evidence.totalRects,
    evaluatedInkMassBands,
  };
  if (textCheck !== null) metrics.textMismatches = textCheck.textMismatches;
  const failingMetrics = computeFailingMetrics(metrics);

  return deepFreeze({
    schemaVersion: OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION,
    scene: evidence.scene,
    dpr: evidence.dpr,
    scale: evidence.scale,
    viewport: { width: evidence.viewport.width, height: evidence.viewport.height },
    imageSize: { width: golden.width, height: golden.height },
    metrics,
    thresholds: copyThresholds(),
    failingMetrics,
    pass: failingMetrics.length === 0,
    details: {
      paintBlob: {
        paint: paintBlob.paint,
        ratio: paintBlob.ratio,
        largest: paintBlob.largest,
        paintPass: paintBlob.paintPass,
        blobPass: paintBlob.blobPass,
        diffPixels: paintBlob.diffPixels,
        edgeMaskedCount: paintBlob.edgeMaskedCount,
        textMaskedCount: paintBlob.textMaskedCount,
        textMaskedPixels: paintBlob.textMaskedPixels,
        thresholds: cloneJsonValue(paintBlob.thresholds),
      },
      ink: {
        enabled: inkResult.enabled,
        shiftWorst: inkResult.shiftWorst,
        shiftTotal: inkResult.shiftTotal,
        shiftWorstAt: inkResult.shiftWorstAt,
        centroidWorst: inkResult.centroidWorst,
        samples: cloneJsonValue(inkResult.samples),
      },
      inkMass: {
        enabled: inkMassResult.enabled,
        inkMassWorst: inkMassResult.inkMassWorst,
        inkMassWorstAt: inkMassResult.inkMassWorstAt,
        inkMassSkippedWorst: inkMassResult.inkMassSkippedWorst,
        inkMassSkippedAt: inkMassResult.inkMassSkippedAt,
        evaluatedBands: inkMassResult.evaluatedBands,
        skippedLowMassBands: inkMassResult.skippedLowMassBands,
        rows: cloneJsonValue(inkMassResult.rows),
      },
      text: textCheck === null ? null : cloneJsonValue(textCheck),
      textCompared: textCheck !== null,
      textRectFallbackCount: 0,
      clippedTextBoxCount: evidence.counts.clippedTextBoxes,
    },
    disclosure: cloneJsonValue(DISCLOSURE),
  });
}

// --------------------------------------------------------------- per-DPR aggregation

// Aggregate scene results into the M335 buildOfficialGoldenVsChromeArm
// perDprMetrics shape ({ "1": {...}, "2": {...} }). Worst-case across scenes
// for paint/blob/ink/inkMass (never averaged/clamped), measured counts summed,
// textMismatches summed only if every scene at that DPR supplied a candidate
// text table (mixed presence throws fail-closed). Requires DPR 1 and 2.
export function aggregateOfficialGoldenSceneMetrics(results) {
  if (!Array.isArray(results) || results.length === 0) {
    failType('results must be a non-empty array of computeOfficialGoldenSceneVsChromeMetrics results');
  }
  const groups = new Map();
  const seen = new Set();
  for (let i = 0; i < results.length; i += 1) {
    const p = `results[${i}]`;
    const result = arrayElement(results, i, 'results');
    if (!isPlainObject(result)) failType(`${p} must be an object (got ${describe(result)})`);
    const schemaVersion = readOwn(result, 'schemaVersion', p);
    if (schemaVersion !== OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION) {
      failType(`${p}.schemaVersion must be ${JSON.stringify(OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION)} (got ${describe(schemaVersion)})`);
    }
    const scene = readOwn(result, 'scene', p);
    if (!isNonEmptyString(scene)) failType(`${p}.scene must be a non-empty string`);
    const dpr = readOwn(result, 'dpr', p);
    if (!OFFICIAL_GOLDEN_METRICS_DPRS.includes(dpr)) {
      failType(`${p}.dpr must be one of ${OFFICIAL_GOLDEN_METRICS_DPRS.join(', ')} (got ${describe(dpr)})`);
    }
    const metricsRaw = readOwn(result, 'metrics', p);
    if (!isPlainObject(metricsRaw)) failType(`${p}.metrics must be an object`);
    const paint = readOwn(metricsRaw, 'paint', `${p}.metrics`);
    const blob = readOwn(metricsRaw, 'blob', `${p}.metrics`);
    const ink = readOwn(metricsRaw, 'ink', `${p}.metrics`);
    const inkMass = readOwn(metricsRaw, 'inkMass', `${p}.metrics`);
    const textRectsCount = readOwn(metricsRaw, 'textRectsCount', `${p}.metrics`);
    const evaluatedInkMassBands = readOwn(metricsRaw, 'evaluatedInkMassBands', `${p}.metrics`);
    if (!isNonNegNumber(paint)) failType(`${p}.metrics.paint must be a non-negative finite number`);
    if (!isNonNegInt(blob)) failType(`${p}.metrics.blob must be a non-negative integer`);
    if (!isNonNegNumber(ink)) failType(`${p}.metrics.ink must be a non-negative finite number`);
    if (!isNonNegNumber(inkMass)) failType(`${p}.metrics.inkMass must be a non-negative finite number`);
    if (!isPositiveInt(textRectsCount)) failType(`${p}.metrics.textRectsCount must be a positive integer`);
    if (!isNonNegInt(evaluatedInkMassBands)) failType(`${p}.metrics.evaluatedInkMassBands must be a non-negative integer`);
    if (evaluatedInkMassBands <= 0) {
      fail(`result for scene ${JSON.stringify(scene)} DPR=${dpr} has evaluatedInkMassBands=${evaluatedInkMassBands} (inkMass unmeasured; M57 empty-band trap; refusing to aggregate)`);
    }
    let hasTextMismatches = false;
    let textMismatches = 0;
    if (hasOwn(metricsRaw, 'textMismatches')) {
      const tm = safeGet(metricsRaw, 'textMismatches');
      if (tm === UNREADABLE) failType(`${p}.metrics.textMismatches is unreadable (getter threw)`);
      if (!isNonNegInt(tm)) failType(`${p}.metrics.textMismatches must be a non-negative integer (got ${describe(tm)})`);
      hasTextMismatches = true;
      textMismatches = tm;
    }
    const key = `${dpr}:${scene}`;
    if (seen.has(key)) fail(`duplicate result for scene ${JSON.stringify(scene)} DPR=${dpr}`);
    seen.add(key);
    if (!groups.has(dpr)) groups.set(dpr, []);
    groups.get(dpr).push({
      scene, paint, blob, ink, inkMass, textRectsCount, evaluatedInkMassBands, hasTextMismatches, textMismatches,
    });
  }
  const perDpr = {};
  for (const dpr of OFFICIAL_GOLDEN_METRICS_DPRS) {
    const entries = groups.get(dpr);
    if (!entries || entries.length === 0) {
      fail(`missing results for DPR=${dpr} (official golden vsChrome arm requires DPR=1 and DPR=2)`);
    }
    let paint = 0;
    let blob = 0;
    let ink = 0;
    let inkMass = 0;
    let textRectsCount = 0;
    let evaluatedInkMassBands = 0;
    let textProvided = 0;
    let textSum = 0;
    for (const entry of entries) {
      if (entry.paint > paint) paint = entry.paint;
      if (entry.blob > blob) blob = entry.blob;
      if (entry.ink > ink) ink = entry.ink;
      if (entry.inkMass > inkMass) inkMass = entry.inkMass;
      textRectsCount += entry.textRectsCount;
      evaluatedInkMassBands += entry.evaluatedInkMassBands;
      if (entry.hasTextMismatches) {
        textProvided += 1;
        textSum += entry.textMismatches;
      }
    }
    if (textProvided !== 0 && textProvided !== entries.length) {
      fail(`mixed textMismatches presence at DPR=${dpr}: every scene result must either supply candidateTextContents or none (${textProvided}/${entries.length} supplied)`);
    }
    const entry = { paint, blob, ink, inkMass, textRectsCount, evaluatedInkMassBands };
    if (textProvided === entries.length) entry.textMismatches = textSum;
    perDpr[String(dpr)] = entry;
  }
  return deepFreeze(perDpr);
}

// --------------------------------------------------------------- batch bridge

// Compute per-DPR vsChrome metrics from a set of scene+DPR entries
//   entries: [{ evidence, goldenImage, candidateImage, candidateTextContents? }]
// (one entry per scene/DPR; official corpus has battle/deck x DPR1/DPR2).
// All images are validated against evidence viewport * scale; results are
// aggregated into perDprMetrics (worst-case per DPR) and official-threshold
// verdicts. Deep-frozen result; inputs untouched.
export function computeOfficialGoldenVsChromeMetrics(options = {}) {
  if (!isPlainObject(options)) {
    failType(`computeOfficialGoldenVsChromeMetrics: options must be a plain object (got ${describe(options)})`);
  }
  const entries = readOwn(options, 'entries', 'options');
  if (!Array.isArray(entries) || entries.length === 0) {
    failType('options.entries must be a non-empty array of { evidence, goldenImage, candidateImage, candidateTextContents? } (one per scene+DPR)');
  }
  const pixelmatch = readOptionalOwn(options, 'pixelmatch', 'options');
  const decodePng = readOptionalOwn(options, 'decodePng', 'options');
  const results = [];
  for (let i = 0; i < entries.length; i += 1) {
    const p = `options.entries[${i}]`;
    const entry = arrayElement(entries, i, 'options.entries');
    if (!isPlainObject(entry)) failType(`${p} must be an object (got ${describe(entry)})`);
    try {
      const sceneOptions = {
        evidence: readOwn(entry, 'evidence', p),
        goldenImage: readOwn(entry, 'goldenImage', p),
        candidateImage: readOwn(entry, 'candidateImage', p),
        pixelmatch,
        decodePng,
      };
      const candidateTextContents = readOptionalOwn(entry, 'candidateTextContents', p);
      if (candidateTextContents !== undefined) sceneOptions.candidateTextContents = candidateTextContents;
      results.push(computeOfficialGoldenSceneVsChromeMetrics(sceneOptions));
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      throw new Error(`official-golden-metrics: entries[${i}] failed: ${message.replace(/^official-golden-metrics:\s*/, '')}`);
    }
  }
  const perDpr = aggregateOfficialGoldenSceneMetrics(results);
  const verdicts = {};
  let allPass = true;
  for (const dpr of OFFICIAL_GOLDEN_METRICS_DPRS) {
    const metrics = perDpr[String(dpr)];
    const failingMetrics = computeFailingMetrics(metrics);
    verdicts[String(dpr)] = { pass: failingMetrics.length === 0, failingMetrics };
    if (failingMetrics.length > 0) allPass = false;
  }
  return deepFreeze({
    schemaVersion: OFFICIAL_GOLDEN_METRICS_SCHEMA_VERSION,
    goldenKind: OFFICIAL_GOLDEN_KIND,
    goldenProvenance: OFFICIAL_GOLDEN_PROVENANCE,
    results,
    perDpr,
    thresholds: copyThresholds(),
    verdicts,
    pass: allPass,
    disclosure: cloneJsonValue(DISCLOSURE),
  });
}

// Assemble the M255-adapter vsChrome arm from bridge scene results via the M335
// buildOfficialGoldenVsChromeArm (enforces manifest.goldenKind === 'official-golden',
// provenance, formal-clean environment, DPR 1+2 metrics, positive measured
// counts). Returns a deep-frozen independent arm.
export function buildOfficialGoldenVsChromeArmFromResults(options = {}) {
  if (!isPlainObject(options)) {
    failType(`buildOfficialGoldenVsChromeArmFromResults: options must be a plain object (got ${describe(options)})`);
  }
  const manifest = readOwn(options, 'manifest', 'options');
  const environment = readOwn(options, 'environment', 'options');
  const results = readOwn(options, 'results', 'options');
  const perDprMetrics = aggregateOfficialGoldenSceneMetrics(results);
  const arm = buildOfficialGoldenVsChromeArm({ manifest, environment, perDprMetrics });
  return deepFreeze(arm);
}
